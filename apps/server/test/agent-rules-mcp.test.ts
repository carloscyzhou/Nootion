import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { AgentChatInfo, AgentInfo, AgentRuleVersionInfo, AgentRulesSnapshot } from "@nootion/shared";
import { inviteUser, makeApp, setupAdmin, type Client } from "./helpers.js";

let app: FastifyInstance;
let alice: Client;
let bobViewer: Client;
let carolEditor: Client;
let spaceS: string;
let base: string;

beforeEach(async () => {
  app = await makeApp();
  alice = await setupAdmin(app);
  spaceS = (await alice.post("/api/workspaces", { name: "Space S" })).json().workspace.id as string;

  bobViewer = await inviteUser(app, alice, { name: "Bob Viewer", email: "bob@example.com", password: "a-long-password-1" });
  const bobId = (await bobViewer.get("/api/auth/me")).json().user.id as string;
  await alice.put(`/api/workspaces/${spaceS}/members`, { userId: bobId, role: "viewer" });

  carolEditor = await inviteUser(app, alice, { name: "Carol Editor", email: "carol@example.com", password: "a-long-password-2" });
  const carolId = (await carolEditor.get("/api/auth/me")).json().user.id as string;
  await alice.put(`/api/workspaces/${spaceS}/members`, { userId: carolId, role: "editor" });

  base = await app.listen({ port: 0, host: "127.0.0.1" });
});

afterEach(async () => {
  await app.close();
});

const url = (spaceId: string, rest: string) => `/api/spaces/${spaceId}/agents${rest}`;

async function makeAgent(client: Client, spaceId: string, name: string, kind = "claude-code") {
  const { token, agent } = (await client.post(url(spaceId, "/tokens"), { name, kind })).json() as { token: string; agent: AgentInfo };
  const api = async (method: "GET" | "POST" | "PATCH" | "PUT", reqPath: string, payload?: object) => {
    const res = await app.inject({ method, url: reqPath, headers: { authorization: `Bearer ${token}` }, ...(payload ? { payload } : {}) });
    return { status: res.statusCode, ...(res.json() as Record<string, unknown>) } as { status: number; [k: string]: any };
  };
  await api("POST", "/api/agents/heartbeat", { status: "idle" });
  return { id: agent.id, name: agent.name, token, api };
}

async function connectMcp(bearer: string, query = "") {
  const client = new McpClient({ name: "rules-mcp-test", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${base}/mcp${query}`), {
      requestInit: { headers: { authorization: `Bearer ${bearer}` } },
    }),
  );
  return client;
}

async function callTool(client: McpClient, name: string, args: Record<string, unknown> = {}) {
  const res = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
  const text = res.content[0]?.text ?? "";
  return { error: res.isError ?? false, text, json: () => JSON.parse(text) };
}

describe("rules written by a person's agents", () => {
  it("adds, edits, rewrites and restores rules as asked, whatever the words, and keeps every version", async () => {
    const project = (await alice.post(url(spaceS, "/projects"), { name: "App", rules: "- Old." })).json().project as { id: string };
    const agent = await makeAgent(alice, spaceS, "alice-main");
    const chat = (await alice.post(url(spaceS, "/chats"), { agentId: agent.id })).json().chat as AgentChatInfo;
    const asked = (await alice.post(url(spaceS, `/chats/${chat.id}/messages`), { body: "帮我整理一下规则吧" })).json().message as { id: string };
    const mcp = await connectMcp(agent.token, "?tools=rules");
    const source = { source_kind: "chat", chat_id: chat.id, message_id: asked.id };
    try {
      for (const scope of [{ scope: "global" }, { scope: "project", project_id: project.id }]) {
        const at = { ...scope, space_id: spaceS };
        const read = async () => (await callTool(mcp, "rules_read", at)).json() as AgentRulesSnapshot;
        const before = await read();
        const write = async (args: object) => {
          const res = await callTool(mcp, "rules_update", { ...at, ...args });
          expect(res.error, res.text).toBe(false);
          return (res.json() as { snapshot: AgentRulesSnapshot }).snapshot.rules;
        };
        // One message may ask for several changes, and none has to be named.
        expect(await write({ mode: "replace", content: "- A\n- B", expected_version: before.version, ...source })).toBe("- A\n- B");
        expect(await write({ mode: "patch", match: "- B", content: "- C", ...source })).toBe("- A\n- C");
        expect(await write({ content: "- D" })).toBe("- A\n- C\n\n- D");

        const stale = await callTool(mcp, "rules_update", { ...at, mode: "replace", content: "- Lost", expected_version: before.version });
        expect(stale.text).toContain("[version_conflict]");
        expect((await callTool(mcp, "rules_restore", { ...at, target_version: before.version + 1 })).error).toBe(false);
        expect((await read()).rules).toBe("- A\n- B");

        const { versions } = (await callTool(mcp, "rules_history", at)).json() as { versions: AgentRuleVersionInfo[] };
        expect(versions.map((v) => [v.mode, v.sourceKind, v.sourceMessageId])).toEqual([
          ["restore", "mcp", null],
          ["append", "mcp", null],
          ["patch", "chat", asked.id],
          ["replace", "chat", asked.id],
        ]);
        expect(versions.every((v) => v.actorName === agent.name)).toBe(true);
      }
    } finally {
      await mcp.close();
    }
  });

  it("leaves other people's rules alone: viewers, read-only tokens and agents of someone else can't write them", async () => {
    const project = (await alice.post(url(spaceS, "/projects"), { name: "Alice Project", rules: "- Alice only." })).json().project as { id: string };
    const edit = { scope: "global", mode: "append", content: "- No" };
    const token = async (client: Client, readOnly: boolean) =>
      (await client.post("/api/tokens", { name: "T", workspaceIds: [spaceS], readOnly, expiresInDays: null })).json().token as string;
    for (const bearer of [await token(bobViewer, false), await token(alice, true)]) {
      const res = await app.inject({ method: "POST", url: url(spaceS, "/rules"), headers: { authorization: `Bearer ${bearer}` }, payload: edit });
      expect(res.statusCode).toBe(403);
    }

    const carol = await makeAgent(carolEditor, spaceS, "carol-agent");
    expect((await carol.api("POST", url(spaceS, "/rules"), { ...edit, scope: "project", projectId: project.id })).status).toBe(403);
    // Her global rules are her own.
    expect((await carol.api("POST", url(spaceS, "/rules"), edit)).status).toBe(200);
    expect(((await alice.get(url(spaceS, "/rules?scope=global"))).json() as AgentRulesSnapshot).rules).toBe("");
    expect((await carol.api("PUT", url(spaceS, "/settings"), { rules: "hack" })).status).toBe(403);
  });
});
