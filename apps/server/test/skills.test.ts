import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { SkillResponse, SkillsResponse } from "@nootion/shared";
import { Client, makeApp, setupAdmin } from "./helpers.js";

describe("platform reusable skills", () => {
  let app: FastifyInstance;
  let admin: Client;
  let personal: string;
  let baseUrl: string;

  beforeEach(async () => {
    app = await makeApp();
    admin = await setupAdmin(app);
    personal = (await admin.get("/api/workspaces")).json().workspaces[0].id;
    baseUrl = await app.listen({ host: "127.0.0.1", port: 0 });
  });

  afterEach(async () => {
    await app.close();
  });

  it("supports CRUD and exposes enabled skills to all agents via MCP skill_list and skill_get", async () => {
    const created = (
      await admin.post("/api/skills", {
        name: "Code Review",
        description: "Review diffs carefully",
        tags: ["review", "quality"],
        instructions: "1. Check correctness\n2. Check tests",
      })
    ).json() as SkillResponse;
    expect(created.skill.name).toBe("Code Review");
    expect(created.skill.enabled).toBe(true);
    expect(created.skill.tags).toEqual(["review", "quality"]);

    const disabled = (
      await admin.post("/api/skills", {
        name: "Draft Skill",
        description: "Not active yet",
        instructions: "WIP",
        enabled: false,
      })
    ).json() as SkillResponse;
    expect(disabled.skill.enabled).toBe(false);

    const listed = (await admin.get("/api/skills")).json() as SkillsResponse;
    expect(listed.skills).toHaveLength(2);

    // Create an agent token and verify MCP skill_list / skill_get
    const { token } = (
      await admin.post(`/api/spaces/${personal}/agents/tokens`, {
        name: "codex",
        kind: "codex",
      })
    ).json() as { token: string };

    const mcp = new McpClient({ name: "test-agent", version: "1.0.0" });
    await mcp.connect(
      new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${token}` } },
      }),
    );

    const tools = await mcp.listTools();
    expect(tools.tools.map((t) => t.name)).toContain("skill_list");
    expect(tools.tools.map((t) => t.name)).toContain("skill_get");

    const listRes = await mcp.callTool({ name: "skill_list", arguments: {} });
    const listText = (listRes.content as { type: string; text: string }[])[0]!.text;
    const listData = JSON.parse(listText) as { name: string }[];
    // Only enabled skills are exposed to agents
    expect(listData.map((s) => s.name)).toEqual(["Code Review"]);

    const getRes = await mcp.callTool({ name: "skill_get", arguments: { skill: "Code Review" } });
    const getText = (getRes.content as { type: string; text: string }[])[0]!.text;
    const getData = JSON.parse(getText) as { name: string; instructions: string };
    expect(getData.instructions).toBe("1. Check correctness\n2. Check tests");

    // Agent can create a skill via MCP skill_add
    const addedRes = await mcp.callTool({
      name: "skill_add",
      arguments: {
        name: "Deploy Check",
        description: "Verify build before deploy",
        instructions: "Run pnpm build and pnpm test",
        tags: ["deploy"],
      },
    });
    const addedData = JSON.parse((addedRes.content as { type: string; text: string }[])[0]!.text) as { id: string; name: string };
    expect(addedData.name).toBe("Deploy Check");

    await mcp.close();

    // Update and delete
    const updated = (
      await admin.patch(`/api/skills/${created.skill.id}`, {
        instructions: "1. Check correctness\n2. Check security",
      })
    ).json() as SkillResponse;
    expect(updated.skill.instructions).toContain("security");

    await admin.delete(`/api/skills/${created.skill.id}`);
    await admin.delete(`/api/skills/${addedData.id}`);
    const afterDelete = (await admin.get("/api/skills")).json() as SkillsResponse;
    expect(afterDelete.skills.map((s) => s.id)).toEqual([disabled.skill.id]);
  });
});
