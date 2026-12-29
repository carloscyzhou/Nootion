import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { SkillInfo, SkillResponse, SkillsResponse } from "@nootion/shared";
import { getInstanceSettings, saveInstanceSettings } from "../src/settings.js";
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

    // Changed, turned off and on, deleted; two of one name there can't be.
    const call = async (name: string, args: object) => {
      const text = ((await mcp.callTool({ name, arguments: args as Record<string, unknown> })).content as { text: string }[])[0]!.text;
      return /^\[?\s*\{/.test(text) ? JSON.parse(text) : text;
    };
    expect(await call("skill_add", { name: "deploy check", instructions: "x" })).toContain("[skill_exists]");
    expect(await call("skill_update", { skill: "Deploy Check", instructions: "See references/steps.md", tags: ["ops"] })).toMatchObject({ version: 2, tags: ["ops"], description: "Verify build before deploy" });
    expect(await call("skill_get", { skill: "Deploy Check" })).toMatchObject({ version: 2, enabled: true, chars: 23, localFiles: ["references/steps.md"] });
    expect(await call("skill_update", { skill: "Deploy Check", enabled: false })).toMatchObject({ enabled: false, version: 3 });
    expect(await call("skill_get", { skill: "Deploy Check" })).toContain("[unknown_skill]");
    expect((await call("skill_list", { disabled: true })).map((s: { name: string }) => s.name)).toContain("Deploy Check");
    // For good: a conversation with the person only, never an agent run by itself.
    const gone = (await call("skill_add", { name: "Gone", instructions: "x" })) as { id: string };
    expect(tools.tools.map((t) => t.name)).not.toContain("skill_delete");
    const refused = await app.inject({ method: "DELETE", url: `/api/skills/${gone.id}`, headers: { authorization: `Bearer ${token}` } });
    expect(refused.statusCode).toBe(403);
    const own = (await admin.post("/api/tokens", { name: "Mine", workspaceIds: [personal], readOnly: false, expiresInDays: null })).json().token as string;
    const person = new McpClient({ name: "talk", version: "1.0.0" });
    await person.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), { requestInit: { headers: { authorization: `Bearer ${own}` } } }));
    expect(((await person.callTool({ name: "skill_delete", arguments: { skill: "Gone" } })).content as { text: string }[])[0]!.text).toContain("Gone");
    await person.close();
    expect((await call("skill_list", { disabled: true })).map((s: { name: string }) => s.name)).not.toContain("Gone");

    // What each is for goes to every task, whole, also when the room is used up.
    const description = "x".repeat(299) + "!";
    await admin.patch(`/api/skills/${created.skill.id}`, { description });
    const { task } = (await admin.post(`/api/spaces/${personal}/agents/tasks`, { title: "T", description: "y".repeat(15_000), acceptanceCriteria: "z" })).json();
    const { contextPack } = (await admin.get(`/api/spaces/${personal}/agents/tasks/${task.id}/context`)).json();
    expect(contextPack.skills).toEqual([{ name: "Code Review", description, tags: ["review", "quality"] }]);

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

  it("takes a skill from an address whole, or says that it doesn't fit", async () => {
    let text = "---\nname: Drawn\ndescription: Figures\n---\nRead references/a.md first.";
    const site = createServer((_req, res) => void res.end(text));
    await new Promise<void>((r) => void site.listen(0, "127.0.0.1", () => r()));
    const at = `http://127.0.0.1:${(site.address() as AddressInfo).port}/drawn/`;
    saveInstanceSettings(app.db, { ...getInstanceSettings(app.db), webhookPrivateNetworks: true });
    const bring = (body: object = {}) => admin.post("/api/skills/import", { url: `${at}SKILL.md`, ...body });
    try {
      // The files it names stay where they are: it says where.
      expect((await bring()).json().skill).toMatchObject({ name: "Drawn", version: 1, instructions: expect.stringContaining(`are read from ${at}\n`) });
      expect((await bring()).json().error).toBe("skill_exists");
      text = `---\nname: Drawn\n---\n${"a".repeat(40_000)}`;
      const again = (await bring({ replace: true })).json().skill as SkillInfo;
      expect([again.version, again.description, again.instructions.length]).toEqual([2, "Figures", 40_000]);
      text = `---\nname: Drawn\n---\n${"长".repeat(90_000)}`;
      expect((await bring({ replace: true })).json().error).toBe("skill_too_long");
    } finally {
      site.close();
    }
  });
});
