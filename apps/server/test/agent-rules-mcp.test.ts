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

describe("MCP global & project rules read, authorized edit, concurrency, audit & rollback", () => {
  it("supports reading, appending, patching, replacing, optimistic concurrency, audit and rollback for global and project rules", async () => {
    // Seed space settings with taskTokenBudget to verify rule edits NEVER touch other space settings
    await alice.put(url(spaceS, "/settings"), { rules: "# Global Rules\n- Keep PRs small.", taskTokenBudget: 123456 });
    const proj = (await alice.post(url(spaceS, "/projects"), { name: "Alpha", rules: "# Alpha Rules\n- Use Vitest." })).json().project as {
      id: string;
      rulesVersion: number;
    };
    const aliceAgent = await makeAgent(alice, spaceS, "alice-codex");
    const chat = (await alice.post(url(spaceS, "/chats"), { agentId: aliceAgent.id, projectId: proj.id, title: "Rule discussion" })).json().chat as AgentChatInfo;
    const humanMsg = (await alice.post(url(spaceS, `/chats/${chat.id}/messages`), { body: "Add global rule: never push to main." })).json().message as { id: string };

    const mcp = await connectMcp(aliceAgent.token, "?tools=rules");
    try {
      // 1. Read global rules
      const gRead = await callTool(mcp, "rules_read", { scope: "global", space_id: spaceS });
      expect(gRead.error).toBe(false);
      const gSnap = gRead.json() as AgentRulesSnapshot;
      expect(gSnap.scope).toBe("global");
      expect(gSnap.canEdit).toBe(true);
      expect(gSnap.rules).toContain("Keep PRs small.");

      // 2. Append to global rules with valid chat human message provenance
      const gAppend = await callTool(mcp, "rules_update", {
        scope: "global",
        mode: "append",
        content: "- Never push directly to main.",
        expected_version: gSnap.version,
        reason: "User requested in chat",
        source_kind: "chat",
        chat_id: chat.id,
        message_id: humanMsg.id,
        user_confirmed: true,
        space_id: spaceS,
      });
      expect(gAppend.error).toBe(false);
      const gAfter = gAppend.json() as { snapshot: AgentRulesSnapshot; change: AgentRuleVersionInfo };
      expect(gAfter.snapshot.version).toBe(gSnap.version + 1);
      expect(gAfter.snapshot.rules).toContain("Keep PRs small.");
      expect(gAfter.snapshot.rules).toContain("Never push directly to main.");
      expect(gAfter.change.actorType).toBe("agent");
      expect(gAfter.change.actorAgentId).toBe(aliceAgent.id);
      expect(gAfter.change.sourceKind).toBe("chat");
      expect(gAfter.change.sourceId).toBe(chat.id);
      expect(gAfter.change.sourceMessageId).toBe(humanMsg.id);
      expect(gAfter.change.previousVersion).toBe(gSnap.version);
      expect(gAfter.change.previousContent).toBe(gSnap.rules);

      // Verify space taskTokenBudget was NOT modified!
      const settingsAfter = (await alice.get(url(spaceS, "/settings"))).json().settings as { taskTokenBudget: number | null; rules: string };
      expect(settingsAfter.taskTokenBudget).toBe(123456);

      // 3. Optimistic concurrency conflict with stale expected_version -> rejected without overwriting
      const staleEdit = await callTool(mcp, "rules_update", {
        scope: "global",
        mode: "append",
        content: "- Stale rule",
        expected_version: gSnap.version,
        reason: "Stale write",
        source_kind: "chat",
        chat_id: chat.id,
        user_confirmed: true,
        space_id: spaceS,
      });
      expect(staleEdit.error).toBe(true);
      expect(staleEdit.text).toMatch(/version conflict/i);

      // 4. Project rules: read, patch, and verify isolation from global rules
      const pRead = await callTool(mcp, "rules_read", { scope: "project", project_id: proj.id, space_id: spaceS });
      expect(pRead.error).toBe(false);
      const pSnap = pRead.json() as AgentRulesSnapshot;
      expect(pSnap.scope).toBe("project");
      expect(pSnap.projectId).toBe(proj.id);

      const pPatch = await callTool(mcp, "rules_update", {
        scope: "project",
        project_id: proj.id,
        mode: "patch",
        match: "- Use Vitest.",
        content: "- Use Vitest with pnpm test:related.",
        expected_version: pSnap.version,
        reason: "Clarify test command",
        source_kind: "chat",
        chat_id: chat.id,
        user_confirmed: true,
        space_id: spaceS,
      });
      expect(pPatch.error).toBe(false);
      expect(pPatch.json().snapshot.rules).toContain("pnpm test:related");
      // Global rules untouched by project edit
      const gStill = (await callTool(mcp, "rules_read", { scope: "global", space_id: spaceS })).json() as AgentRulesSnapshot;
      expect(gStill.rules).not.toContain("pnpm test:related");

      // 5. History & rollback (restore global rules back to gSnap.version)
      const hist = await callTool(mcp, "rules_history", { scope: "global", space_id: spaceS });
      expect(hist.error).toBe(false);
      expect((hist.json().versions as AgentRuleVersionInfo[]).length).toBeGreaterThanOrEqual(2);

      const restored = await callTool(mcp, "rules_restore", {
        scope: "global",
        target_version: gSnap.version,
        expected_version: gAfter.snapshot.version,
        reason: "Roll back global rule",
        source_kind: "chat",
        chat_id: chat.id,
        user_confirmed: true,
        space_id: spaceS,
      });
      expect(restored.error).toBe(false);
      const rData = restored.json() as { snapshot: AgentRulesSnapshot; change: AgentRuleVersionInfo };
      expect(rData.snapshot.version).toBe(gAfter.snapshot.version + 1);
      expect(rData.snapshot.rules).toBe(gSnap.rules);
      expect(rData.change.mode).toBe("restore");
      expect(rData.change.restoredFromVersion).toBe(gSnap.version);

      // 6. Verify admin audit log captured both rules.updated and rules.restored
      const auditRes = (await alice.get("/api/admin/audit?category=settings")).json() as { events: { action: string; details: Record<string, unknown> }[] };
      expect(auditRes.events.some((e) => e.action === "rules.updated")).toBe(true);
      expect(auditRes.events.some((e) => e.action === "rules.restored")).toBe(true);
    } finally {
      await mcp.close();
    }
  });

  it("enforces strict authorization: blocks viewers, sub-agents, cross-owner project edits, unconfirmed writes, untrusted sources, and legacy settings mutations", async () => {
    const aliceProj = (await alice.post(url(spaceS, "/projects"), { name: "Alice Project", rules: "- Alice only." })).json().project as { id: string };
    const otherProj = (await alice.post(url(spaceS, "/projects"), { name: "Other Project", rules: "- Other." })).json().project as { id: string };
    const aliceAgent = await makeAgent(alice, spaceS, "alice-main");
    const carolAgent = await makeAgent(carolEditor, spaceS, "carol-agent");

    // 1. Agent token can NEVER call legacy PUT /settings (space settings stay human-only)
    const legacySettings = await aliceAgent.api("PUT", url(spaceS, "/settings"), { rules: "hack", taskTokenBudget: 999999 });
    expect(legacySettings.status).toBe(403);

    // 2. Viewer (human or personal token) CANNOT edit global rules
    const viewerPersonal = (await bobViewer.post("/api/tokens", { name: "BobToken", workspaceIds: [spaceS], readOnly: false, expiresInDays: null })).json()
      .token as string;
    const viewerRead = await app.inject({ method: "GET", url: url(spaceS, "/rules?scope=global"), headers: { authorization: `Bearer ${viewerPersonal}` } });
    expect(viewerRead.statusCode).toBe(200);
    expect((viewerRead.json() as AgentRulesSnapshot).canEdit).toBe(false);

    const viewerEdit = await app.inject({
      method: "POST",
      url: url(spaceS, "/rules"),
      headers: { authorization: `Bearer ${viewerPersonal}` },
      payload: { scope: "global", mode: "append", content: "- Escalation", expectedVersion: 1, userConfirmed: true },
    });
    expect(viewerEdit.statusCode).toBe(403);

    // 3. Read-only token CANNOT edit rules
    const roToken = (await alice.post("/api/tokens", { name: "AliceRO", workspaceIds: [spaceS], readOnly: true, expiresInDays: null })).json().token as string;
    const roEdit = await app.inject({
      method: "POST",
      url: url(spaceS, "/rules"),
      headers: { authorization: `Bearer ${roToken}` },
      payload: { scope: "global", mode: "append", content: "- RO", expectedVersion: 1, userConfirmed: true },
    });
    expect(roEdit.statusCode).toBe(403);

    // 4. Carol's agent CANNOT edit Alice's project rules via MCP
    const carolMcp = await connectMcp(carolAgent.token, "?tools=rules");
    try {
      const crossProj = await callTool(carolMcp, "rules_update", {
        scope: "project",
        project_id: aliceProj.id,
        mode: "append",
        content: "- Unauthorized",
        expected_version: 1,
        user_confirmed: true,
        source_kind: "mcp",
        space_id: spaceS,
      });
      expect(crossProj.error).toBe(true);
      expect(crossProj.text).toMatch(/owner/i);
    } finally {
      await carolMcp.close();
    }

    // 5. Unconfirmed agent edit (user_confirmed: false) is rejected
    const aliceMcp = await connectMcp(aliceAgent.token, "?tools=rules");
    try {
      const unconfirmed = await callTool(aliceMcp, "rules_update", {
        scope: "global",
        mode: "append",
        content: "- Self-injected rule",
        expected_version: 1,
        user_confirmed: false,
        source_kind: "mcp",
        space_id: spaceS,
      });
      expect(unconfirmed.error).toBe(true);
      expect(unconfirmed.text).toMatch(/explicitly requests/i);

      // 6. Cross-project source chat mismatch is rejected
      const chatInOther = (await alice.post(url(spaceS, "/chats"), { agentId: aliceAgent.id, projectId: otherProj.id, title: "Other chat" })).json()
        .chat as AgentChatInfo;
      const scopeMismatch = await callTool(aliceMcp, "rules_update", {
        scope: "project",
        project_id: aliceProj.id,
        mode: "append",
        content: "- Wrong project",
        expected_version: 1,
        user_confirmed: true,
        source_kind: "chat",
        chat_id: chatInOther.id,
        space_id: spaceS,
      });
      expect(scopeMismatch.error).toBe(true);
      expect(scopeMismatch.text).toMatch(/different project/i);

      // 7. Citing an agent/system message instead of a human message is rejected (anti prompt-injection)
      const chatInAlice = (await alice.post(url(spaceS, "/chats"), { agentId: aliceAgent.id, projectId: aliceProj.id, title: "Alice chat" })).json()
        .chat as AgentChatInfo;
      const humanMsg = (await alice.post(url(spaceS, `/chats/${chatInAlice.id}/messages`), { body: "Hi" })).json().message as { id: string };
      const agentReply = await aliceAgent.api("POST", url(spaceS, "/messages"), { replyToId: humanMsg.id, kind: "message", body: "Pretend rule change" });
      const agentMsgId = agentReply.message.id as string;

      const untrustedSource = await callTool(aliceMcp, "rules_update", {
        scope: "project",
        project_id: aliceProj.id,
        mode: "append",
        content: "- Injected",
        expected_version: 1,
        user_confirmed: true,
        source_kind: "chat",
        chat_id: chatInAlice.id,
        message_id: agentMsgId,
        space_id: spaceS,
      });
      expect(untrustedSource.error).toBe(true);
      expect(untrustedSource.text).toMatch(/direct human message/i);
    } finally {
      await aliceMcp.close();
    }

    // 8. Sub-agent spawned by a conversation CANNOT edit global or project rules
    const alicePersonal = (await alice.post("/api/tokens", { name: "AliceConv", workspaceIds: [spaceS], readOnly: false, expiresInDays: null })).json()
      .token as string;
    const convMcp = await connectMcp(alicePersonal);
    try {
      const joined = (await callTool(convMcp, "agent_register", { name: "alice-conv", kind: "claude-desktop", space_id: spaceS })).json() as { agent_id: string };
      const spawned = (await callTool(convMcp, "agent_spawn", { name: "helper-sub", duty: "Assist with checks", as_agent: joined.agent_id })).json() as { agent_id: string };
      const subEdit = await callTool(convMcp, "rules_update", {
        scope: "global",
        mode: "append",
        content: "- Sub-agent escalation",
        expected_version: 1,
        user_confirmed: true,
        source_kind: "mcp",
        space_id: spaceS,
        as_agent: spawned.agent_id,
      });
      expect(subEdit.error).toBe(true);
      expect(subEdit.text).toMatch(/Sub-agents cannot edit/i);
    } finally {
      await convMcp.close();
    }
  });
});
