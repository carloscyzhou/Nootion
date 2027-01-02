import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CHAT_WAKEUP_PREFIX, skillCacheDirName, type AgentChatContext, type SkillBundlePayload, type SkillInfo, type SkillResponse, type SkillsResponse } from "@nootion/shared";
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
    expect(JSON.parse(((await mcp.callTool({ name: "skill_list", arguments: { query: "review" } })).content as { text: string }[])[0]!.text).map((s: { name: string }) => s.name)).toEqual(["Code Review"]);
    expect(JSON.parse(((await mcp.callTool({ name: "skill_list", arguments: { query: "deploy" } })).content as { text: string }[])[0]!.text)).toEqual([]);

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

    const named = (
      await admin.post(`/api/spaces/${personal}/agents/tasks`, {
        title: "Named skill",
        description: `Follow [Code Review](/skills/${created.skill.id})`,
        acceptanceCriteria: "z",
      })
    ).json().task as { id: string };
    const namedPack = (await admin.get(`/api/spaces/${personal}/agents/tasks/${named.id}/context`)).json().contextPack;
    expect(namedPack.requestedSkills).toEqual([
      expect.objectContaining({ id: created.skill.id, name: "Code Review", instructions: "1. Check correctness\n2. Check tests" }),
    ]);

    const chatAgent = (
      await admin.post(`/api/spaces/${personal}/agents/tokens`, { name: "chat-skill", kind: "codex" })
    ).json() as { token: string; agent: { id: string } };
    const chat = (await admin.post(`/api/spaces/${personal}/agents/chats`, { agentId: chatAgent.agent.id })).json().chat as { id: string };
    await admin.post(`/api/spaces/${personal}/agents/chats/${chat.id}/messages`, {
      body: `Use [Code Review](/skills/${created.skill.id})`,
    });
    const chatCtx = (
      await app.inject({
        method: "GET",
        url: `/api/spaces/${personal}/agents/chats/${chat.id}/context`,
        headers: { authorization: `Bearer ${chatAgent.token}` },
      })
    ).json().context;
    expect(chatCtx.requestedSkills).toEqual([
      expect.objectContaining({ id: created.skill.id, name: "Code Review", instructions: "1. Check correctness\n2. Check tests" }),
    ]);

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

  it("takes requested skills only from the messages answered this turn", async () => {
    const created = (
      await admin.post("/api/skills", {
        name: "Code Review",
        description: "Review diffs carefully",
        instructions: "1. Check correctness\n2. Check tests",
      })
    ).json() as SkillResponse;
    const mention = `[Code Review](/skills/${created.skill.id})`;
    const chatAgent = (
      await admin.post(`/api/spaces/${personal}/agents/tokens`, { name: "chat-skill-turn", kind: "codex" })
    ).json() as { token: string; agent: { id: string } };
    const asAgent = (method: "GET" | "POST", url: string, payload?: object) =>
      app.inject({
        method,
        url,
        headers: { authorization: `Bearer ${chatAgent.token}` },
        ...(payload ? { payload } : {}),
      });
    const chat = (await admin.post(`/api/spaces/${personal}/agents/chats`, { agentId: chatAgent.agent.id })).json().chat as { id: string };
    const context = async () => (await asAgent("GET", `/api/spaces/${personal}/agents/chats/${chat.id}/context`)).json().context as AgentChatContext;
    const say = async (body: string, more: object = {}) =>
      (await admin.post(`/api/spaces/${personal}/agents/chats/${chat.id}/messages`, { body, ...more })).json().message as { id: string; interrupt?: boolean };

    await say("start");
    const queued = await say(`Use ${mention}`, { mode: "queue" });
    const interrupt = await say("stop and answer this", { mode: "interrupt" });
    expect(interrupt.interrupt).toBe(true);

    const duringInterrupt = await context();
    expect(duringInterrupt.requestedSkills).toBeUndefined();
    expect(duringInterrupt.pendingIds).toEqual([interrupt.id, queued.id]);

    expect((await asAgent("POST", `/api/spaces/${personal}/agents/messages`, { replyToId: interrupt.id, body: "interrupted" })).statusCode).toBe(200);
    const afterInterrupt = await context();
    expect(afterInterrupt.pendingIds).toEqual([queued.id]);
    expect(afterInterrupt.requestedSkills).toEqual([
      expect.objectContaining({ id: created.skill.id, name: "Code Review", instructions: "1. Check correctness\n2. Check tests" }),
    ]);

    expect((await asAgent("POST", `/api/spaces/${personal}/agents/messages`, { replyToId: queued.id, body: "queued done" })).statusCode).toBe(200);

    const togetherA = await say("one");
    const togetherB = await say(`two ${mention}`);
    const together = await context();
    expect(together.pendingIds).toEqual([togetherA.id, togetherB.id]);
    expect(together.requestedSkills).toEqual([expect.objectContaining({ id: created.skill.id })]);
    expect((await asAgent("POST", `/api/spaces/${personal}/agents/messages`, { replyToId: togetherB.id, body: "both done" })).statusCode).toBe(200);

    const worker = (
      await admin.post(`/api/spaces/${personal}/agents/tokens`, { name: "chat-skill-worker", kind: "codex" })
    ).json() as { token: string; agent: { id: string; name: string } };
    const asked = await say("派个任务");
    expect(
      (
        await asAgent("POST", `/api/spaces/${personal}/agents/chats/${chat.id}/actions`, {
          messageId: asked.id,
          tasks: [{ title: "Flaky migration", description: "Run migration", acceptance: "- [ ] Passes", independentDelivery: "A passing migration", splitBenefit: "Can review the migration separately", agents: [worker.agent.name] }],
        })
      ).statusCode,
    ).toBe(200);
    expect((await asAgent("POST", `/api/spaces/${personal}/agents/messages`, { replyToId: asked.id, body: "已派出" })).statusCode).toBe(200);

    const listed = (await admin.get(`/api/spaces/${personal}/agents/tasks`)).json().tasks as { id: string; title: string }[];
    const taskId = listed.find((t) => t.title === "Flaky migration")!.id;
    expect((await app.inject({ method: "POST", url: `/api/spaces/${personal}/agents/tasks/${taskId}/claim`, headers: { authorization: `Bearer ${worker.token}` }, payload: {} })).statusCode).toBe(200);
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/spaces/${personal}/agents/tasks/${taskId}/block`,
          headers: { authorization: `Bearer ${worker.token}` },
          payload: { reason: "Missing env var A" },
        })
      ).statusCode,
    ).toBe(200);

    const afterBlock = (await admin.get(`/api/spaces/${personal}/agents/chats/${chat.id}`)).json() as { messages: { id: string }[] };
    const wake = afterBlock.messages.find((m) => m.id.startsWith(CHAT_WAKEUP_PREFIX));
    expect(wake).toBeTruthy();
    const later = await say(`later ${mention}`);
    const duringWake = await context();
    expect(duringWake.pendingIds).toEqual([wake!.id, later.id]);
    expect(duringWake.requestedSkills).toBeUndefined();

    expect((await asAgent("POST", `/api/spaces/${personal}/agents/messages`, { replyToId: wake!.id, body: "woke" })).statusCode).toBe(200);
    const afterWake = await context();
    expect(afterWake.pendingIds).toEqual([later.id]);
    expect(afterWake.requestedSkills).toEqual([expect.objectContaining({ id: created.skill.id })]);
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

  it("bundles GitHub directory companion files, serves /bundle to agent tokens, and returns cache hints in skill_get", async () => {
    const skillMd = "---\nname: My Skill\ndescription: Runs helper scripts\ntags: [ops, bundle]\n---\nRun scripts/build.sh with templates/config.json.";
    const buildSh = "#!/usr/bin/env bash\necho ok\n";
    const configJson = '{"mode":"fast"}\n';

    const ghApi = createServer((req, res) => {
      const u = new URL(req.url!, "http://127.0.0.1");
      res.setHeader("content-type", "application/json");
      if (u.pathname === "/repos/acme/skills/contents/my-skill/SKILL.md") {
        res.end(JSON.stringify({ type: "file", name: "SKILL.md", path: "my-skill/SKILL.md", encoding: "base64", content: Buffer.from(skillMd).toString("base64") }));
        return;
      }
      if (u.pathname === "/repos/acme/skills/contents/my-skill") {
        res.end(
          JSON.stringify([
            { type: "file", name: "SKILL.md", path: "my-skill/SKILL.md", size: skillMd.length },
            { type: "dir", name: "scripts", path: "my-skill/scripts" },
            { type: "dir", name: "templates", path: "my-skill/templates" },
            { type: "dir", name: ".git", path: "my-skill/.git" },
            { type: "dir", name: "node_modules", path: "my-skill/node_modules" },
            { type: "file", name: "huge.bin", path: "my-skill/huge.bin", size: 5 * 1024 * 1024 },
            { type: "file", name: "escape.txt", path: "my-skill/../escape.txt", size: 10 },
          ]),
        );
        return;
      }
      if (u.pathname === "/repos/acme/skills/contents/my-skill/scripts") {
        res.end(
          JSON.stringify([
            {
              type: "file",
              name: "build.sh",
              path: "my-skill/scripts/build.sh",
              size: Buffer.byteLength(buildSh),
              download_url: `${apiBase}/raw/build.sh`,
            },
          ]),
        );
        return;
      }
      if (u.pathname === "/repos/acme/skills/contents/my-skill/templates") {
        res.end(
          JSON.stringify([
            {
              type: "file",
              name: "config.json",
              path: "my-skill/templates/config.json",
              size: Buffer.byteLength(configJson),
              encoding: "base64",
              content: Buffer.from(configJson).toString("base64"),
            },
          ]),
        );
        return;
      }
      if (u.pathname === "/raw/build.sh") {
        res.setHeader("content-type", "text/plain");
        res.end(buildSh);
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ message: "Not Found" }));
    });
    await new Promise<void>((r) => void ghApi.listen(0, "127.0.0.1", () => r()));
    const apiBase = `http://127.0.0.1:${(ghApi.address() as AddressInfo).port}`;
    const prevBase = process.env.NOOTION_GITHUB_API_BASE;
    process.env.NOOTION_GITHUB_API_BASE = apiBase;
    saveInstanceSettings(app.db, { ...getInstanceSettings(app.db), webhookPrivateNetworks: true });

    try {
      const imported = (
        await admin.post("/api/skills/import", {
          url: "https://github.com/acme/skills/blob/main/my-skill/SKILL.md",
        })
      ).json() as SkillResponse;

      expect(imported.skill.name).toBe("My Skill");
      expect(imported.skill.bundleFiles.map((f) => f.path)).toEqual(["scripts/build.sh", "templates/config.json"]);
      expect(imported.skill.bundleFiles[0]!.executable).toBe(true);
      expect(imported.skill.bundleHash).toBeTruthy();
      expect(imported.skill.bundleSize).toBe(Buffer.byteLength(buildSh) + Buffer.byteLength(configJson));

      // Agent token can fetch GET /api/skills/:id/bundle and read cache hints via MCP skill_get.
      const { token } = (await admin.post(`/api/spaces/${personal}/agents/tokens`, { name: "codex", kind: "codex" })).json() as { token: string };
      const bundleRes = await app.inject({
        method: "GET",
        url: `/api/skills/${imported.skill.id}/bundle`,
        headers: { authorization: `Bearer ${token}` },
      });
      expect(bundleRes.statusCode).toBe(200);
      const payload = bundleRes.json() as SkillBundlePayload;
      expect(payload.version).toBe(1);
      expect(payload.hash).toBe(imported.skill.bundleHash);
      expect(payload.files).toHaveLength(2);
      expect(Buffer.from(payload.files.find((f) => f.path === "scripts/build.sh")!.contentBase64, "base64").toString("utf8")).toBe(buildSh);

      const mcp = new McpClient({ name: "bundle-agent", version: "1.0.0" });
      await mcp.connect(
        new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
          requestInit: { headers: { authorization: `Bearer ${token}` } },
        }),
      );
      try {
        const getRes = await mcp.callTool({ name: "skill_get", arguments: { skill: "My Skill" } });
        const data = JSON.parse((getRes.content as { text: string }[])[0]!.text) as {
          bundleFiles: string[];
          bundleSize: number;
          localCachePath: string;
          localCacheNote: string;
        };
        expect(data.bundleFiles).toEqual(["scripts/build.sh", "templates/config.json"]);
        expect(data.bundleSize).toBe(imported.skill.bundleSize);
        expect(data.localCachePath).toBe(`~/.nootion/skills/${skillCacheDirName(imported.skill)}/`);
        expect(data.localCacheNote).toContain("$NOOTION_SKILLS_DIR");
      } finally {
        await mcp.close();
      }

      // Editing metadata bumps version and carries bundle files forward.
      const edited = (await admin.patch(`/api/skills/${imported.skill.id}`, { description: "Updated desc" })).json() as SkillResponse;
      expect(edited.skill.version).toBe(2);
      const v2Bundle = await app.inject({
        method: "GET",
        url: `/api/skills/${imported.skill.id}/bundle`,
        headers: { authorization: `Bearer ${token}` },
      });
      expect(v2Bundle.statusCode).toBe(200);
      expect((v2Bundle.json() as SkillBundlePayload).version).toBe(2);
    } finally {
      if (prevBase === undefined) delete process.env.NOOTION_GITHUB_API_BASE;
      else process.env.NOOTION_GITHUB_API_BASE = prevBase;
      ghApi.close();
    }
  });
});
