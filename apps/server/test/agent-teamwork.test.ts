import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { AgentRunner, connectComputer, Fleet, listProfiles, ProbeUnknownError, QuotaError, savedConnections } from "@nootion/agent-runner";
import {
  AGENT_LIMITS,
  MAX_SAME_REASON_BLOCK_CYCLES,
  type AgentConversation,
  type AgentEventInfo,
  type AgentInfo,
  type AgentMessageInfo,
  type AgentProject,
  type AgentQuotaProbe,
  type AgentTaskInfo,
} from "@nootion/shared";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";

let app: FastifyInstance;
let admin: Client;
let lea: Client;
let leaId: string;
let team: string;
let base: string;

beforeEach(async () => {
  app = await makeApp();
  admin = await setupAdmin(app);
  team = (await admin.post("/api/workspaces", { name: "Team" })).json().workspace.id;
  lea = await inviteUser(app, admin, { name: "Lea", email: "lea@example.com", password: "a-long-password-1" });
  leaId = (await lea.get("/api/auth/me")).json().user.id;
  await admin.put(`/api/workspaces/${team}/members`, { userId: leaId, role: "editor" });
  base = await app.listen({ port: 0, host: "127.0.0.1" });
  app.config.appUrl = base;
});
afterEach(async () => {
  // Runner event streams can outlive stop() and keep Fastify waiting for shutdown.
  app.server.closeAllConnections();
  await app.close();
});

const url = (rest = "") => `/api/spaces/${team}/agents${rest}`;
const roster = async (who = admin, q = "") => (await who.get(url(q))).json() as { agents: AgentInfo[]; others: number };
const events = async (types: string, who = admin, q = "") => (await who.get(url(`/events?types=${types}${q}`))).json().events as AgentEventInfo[];
const taskOf = async (id: string, who = admin) => (await who.get(url(`/tasks/${id}`))).json().task as AgentTaskInfo;
const newTask = async (who: Client, body: Record<string, unknown> = {}) =>
  (await who.post(url("/tasks"), { title: "T", acceptanceCriteria: "- ok", skipReview: false, ...body })).json().task as AgentTaskInfo;
const later = (sec: number) => app.agentCollab.sweepTimeouts(new Date(Date.now() + sec * 1000));

async function mcp(token: string) {
  const client = new McpClient({ name: "codex", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  return async (tool: string, args = {}) => {
    const res = (await client.callTool({ name: tool, arguments: args })) as { isError?: boolean; content: { text: string }[] };
    const text = res.content[0]!.text;
    return { error: res.isError ?? false, text, json: () => JSON.parse(text) };
  };
}
type Call = Awaited<ReturnType<typeof mcp>>;

/** A person's app, and conversations in it. */
async function talks(who: Client) {
  const { token } = (await who.post("/api/tokens", { name: "App", workspaceIds: [team], readOnly: false, expiresInDays: null })).json() as { token: string };
  const call = await mcp(token);
  const join = async (name: string, more = {}) => (await call("agent_register", { name, space_id: team, ...more })).json().agent_id as string;
  return { call, join };
}
/** A global agent, online. */
async function globalAgent(who: Client, name: string) {
  const { token, agent } = (await who.post(url("/tokens"), { name, kind: "codex" })).json() as { token: string; agent: AgentInfo };
  await app.inject({ method: "POST", url: "/api/agents/heartbeat", headers: { authorization: `Bearer ${token}` }, payload: { status: "idle" } });
  return { token, id: agent.id, call: await mcp(token) };
}
const wait = async (call: Call, as: string) => (await call("agent_wait", { as_agent: as, timeout_sec: 0 })).json();

describe("agents of several people in one space", () => {
  it("shares full project history with secret and peer-agent redaction, including archives, until membership ends", async () => {
    const { id: agentId, call } = await globalAgent(admin, "secret-machine");
    const peer = await globalAgent(lea, "peer");
    const stranger = await inviteUser(app, admin, { name: "Unaffiliated", email: "unaffiliated@example.com", password: "a-long-password-2" });
    const projectId = (await admin.post(url("/projects"), { name: "Shared" })).json().project.id;
    const title = "Shared design via secret-machine token=nta_1234567890abcdef";
    const { chat } = (await admin.post(url("/chats"), { agentId, projectId, title })).json();
    const privateChat = (await admin.post(url("/chats"), { agentId, title: "personal-memory private" })).json().chat;
    const path = url("/chats/" + chat.id);
    expect([403, 404]).toContain((await stranger.get(path)).statusCode);
    expect((await call("memory_write", { scope: "user", kind: "habit", title: "personal-memory" })).error).toBe(false);
    const search = await peer.call("memory_search", { query: "personal-memory" });
    expect(search.error).toBe(false);
    expect(search.json().total).toBe(0);
    const events: unknown[] = [];
    const disconnect = app.agentCollab.subscribeAll([{ spaceId: team, agentId: null, userId: leaId }], {
      send: event => events.push(event), close: () => {},
    });
    const body = "测试通过\nReview plan with secret-machine and Bearer secret_token_value_123456";
    const { message } = (await admin.post(path + "/messages", { body })).json();
    expect(JSON.stringify(events)).not.toMatch(/secret-machine|secret_token_value/);
    expect((await lea.get(url("/messages/thread?others=1&threadId=chat:" + chat.id))).statusCode).toBe(404);
    expect((await lea.get(url("/messages/inbox?others=1"))).body).not.toContain("personal-memory");
    const list = (await lea.get(url("/chats"))).json().chats;
    expect(list).toMatchObject([{ id: chat.id, readOnly: true, agentId: null }]);
    expect(list[0].title).toContain("Shared design");
    expect(JSON.stringify(list)).not.toMatch(/secret-machine|nta_1234567890abcdef/);
    expect((await lea.get(url("/chats/" + privateChat.id))).statusCode).toBe(404);
    expect((await lea.patch(path, { title: "Hijack" })).statusCode).toBe(404);
    expect((await lea.post(path + "/messages", { body: "No" })).statusCode).toBe(404);
    expect((await lea.post(url("/messages"), { replyToId: message.id, body: "No" })).statusCode).toBe(404);
    expect((await lea.delete(path)).statusCode).toBe(404);
    // Archiving a conversation is strictly per-user: admin archiving does not archive it for lea.
    await admin.patch(path, { archived: true });
    expect((await admin.get(url("/chats/archived"))).json().chats).toMatchObject([{ id: chat.id, archived: true }]);
    expect((await admin.get(url("/chats"))).json().chats.map((c: { id: string }) => c.id)).toEqual([privateChat.id]);
    expect((await lea.get(url("/chats"))).json().chats).toMatchObject([{ id: chat.id, readOnly: true, archived: false }]);
    expect((await lea.get(url("/chats/archived"))).json().chats).toEqual([]);
    // Lea can archive and restore the shared project conversation in her own view without affecting admin.
    expect((await lea.patch(path, { archived: true })).statusCode).toBe(200);
    expect((await lea.get(url("/chats/archived"))).json().chats).toMatchObject([{ id: chat.id, readOnly: true, archived: true }]);
    expect((await lea.get(url("/chats"))).json().chats).toEqual([]);
    await admin.patch(path, { archived: false });
    expect((await admin.get(url("/chats"))).json().chats.map((c: { id: string }) => c.id).sort()).toEqual([chat.id, privateChat.id].sort());
    expect((await lea.get(url("/chats/archived"))).json().chats).toMatchObject([{ id: chat.id, readOnly: true, archived: true }]);
    expect((await lea.patch(path, { archived: false })).statusCode).toBe(200);
    expect((await lea.get(url("/chats"))).json().chats).toMatchObject([{ id: chat.id, readOnly: true, archived: false }]);
    await lea.patch(path, { archived: true });
    expect((await lea.post(url("/chats/archived/unarchive"), { ids: [chat.id] })).statusCode).toBe(200);
    expect((await lea.get(url("/chats/archived"))).json().chats).toEqual([]);
    expect((await admin.get(url("/chats"))).json().chats.map((c: { id: string }) => c.id)).toContain(chat.id);
    expect((await lea.post(url("/chats/archived/delete"), { ids: [chat.id] })).statusCode).toBe(404);
    expect((await admin.get(path)).statusCode).toBe(200);
    const detail = (await lea.get(path)).json();
    expect(detail.messages[0].body).toContain("测试通过");
    expect(detail.messages[0].body).toContain("Review plan with codex");
    expect(JSON.stringify(detail)).not.toMatch(/secret-machine|nta_1234567890abcdef|secret_token_value/);
    expect((await admin.get(path)).json().messages[0].body).toBe(body);
    const copy = (await lea.post(url("/chats"), { projectId, agentId: peer.id })).json().chat;
    expect(copy.id).not.toBe(chat.id);
    await lea.post(url("/chats/" + copy.id + "/messages"), { body: detail.messages[0].body });
    const context = await app.inject({ method: "GET", url: url("/chats/" + copy.id + "/context"), headers: { authorization: "Bearer " + peer.token } });
    expect(context.statusCode).toBe(200);
    expect(context.body).toContain("测试通过");
    expect(context.body).not.toMatch(/secret-machine|secret_token_value/);
    expect((await peer.call("message_thread", { thread_id: "chat:" + chat.id })).text).not.toContain("secret-machine");
    await admin.delete(`/api/workspaces/${team}/members/${leaId}`);
    expect([403, 404]).toContain((await lea.get(path)).statusCode);
    events.length = 0;
    await admin.post(url("/messages"), { body: "after exit", projectId });
    expect(events).toEqual([]);
    disconnect();
  });

  it("reserves a project task for a person until they pick their own agent", async () => {
    const mine = await globalAgent(admin, "secret-machine");
    const hers = await globalAgent(lea, "secret-laptop");
    const projectId = (await admin.post(url("/projects"), { name: "Shared" })).json().project.id;
    const task = await newTask(admin, { projectId });
    const path = url("/tasks/" + task.id);
    expect((await lea.get(url("/tasks"))).json().tasks).toMatchObject([{ id: task.id }]);
    expect((await admin.patch(path, { assignedUserId: leaId })).json().task.assignedUserId).toBe(leaId);
    expect((await events("task_status_changed", lea)).some(e => e.payload.assignedName === "Lea")).toBe(true);
    expect((await mine.call("task_claim", { task_id: task.id })).error).toBe(true);
    expect((await admin.patch(path, { assigneeAgentIds: [hers.id] })).statusCode).toBe(403);
    expect((await lea.patch(path, { assigneeAgentIds: [mine.id] })).statusCode).toBe(403);
    expect((await lea.patch(path, { assigneeAgentIds: [hers.id] })).json().task).toMatchObject({ assigneeAgentId: hers.id, ownerUserId: await admin.id() });
    expect(JSON.stringify(await roster(lea, "?others=1"))).not.toContain("secret-machine");
    expect(JSON.stringify(await taskOf(task.id))).not.toContain("secret-laptop");
    expect((await hers.call("task_claim", { task_id: task.id })).error).toBe(false);
    expect((await hers.call("task_submit", { task_id: task.id, result_summary: "done" })).error).toBe(false);
    expect((await lea.post(path + "/review", { verdict: "approve", comment: "ok" })).statusCode).toBe(403);
    const discussion = await admin.get(url("/messages/thread?taskId=" + task.id));
    expect(discussion.statusCode).toBe(200);
    expect(discussion.body).not.toContain("secret-laptop");
    const approved = (await admin.post(path + "/review", { verdict: "approve", comment: "ok" })).json().task;
    expect(approved.status).toBe("done");
    expect(JSON.stringify(approved)).not.toContain("secret-laptop");
  });

  it("exposes archived projects to all shared-space members and lets any member restore them", async () => {
    const viewer = await inviteUser(app, admin, { name: "Viewer", email: "viewer-arch@example.com", password: "a-long-password-3" });
    const viewerId = await viewer.id();
    expect((await admin.put(`/api/workspaces/${team}/members`, { userId: viewerId, role: "viewer" })).statusCode).toBe(200);

    const project = (await admin.post(url("/projects"), { name: "Shared Archived Project" })).json().project as { id: string };
    const archivedRes = await admin.patch(url(`/projects/${project.id}`), { archived: true });
    expect(archivedRes.statusCode).toBe(200);
    expect(archivedRes.json().project.archivedAt).toBeTruthy();

    // Both editor (lea) and viewer see the archived project in the shared space.
    for (const member of [lea, viewer]) {
      const list = (await member.get(url("/projects"))).json().projects as { id: string; archivedAt: string | null }[];
      const found = list.find((p) => p.id === project.id);
      expect(found?.archivedAt).toBeTruthy();
    }

    // Non-creator editor can restore it directly.
    const leaRestore = await lea.patch(url(`/projects/${project.id}`), { archived: false });
    expect(leaRestore.statusCode).toBe(200);
    expect(leaRestore.json().project.archivedAt).toBeNull();

    // Re-archive and verify a non-admin viewer member can also restore it.
    expect((await admin.patch(url(`/projects/${project.id}`), { archived: true })).statusCode).toBe(200);
    const viewerRestore = await viewer.patch(url(`/projects/${project.id}`), { archived: false });
    expect(viewerRestore.statusCode).toBe(200);
    expect(viewerRestore.json().project.archivedAt).toBeNull();
  });

  it("backfills legacy agent_chats.archived_at rows into per-user agent_chat_archives cleanly", async () => {
    const { id: agentId } = await globalAgent(admin, "legacy-archiver");
    const projectId = (await admin.post(url("/projects"), { name: "Legacy Migration" })).json().project.id as string;
    const chat = (await admin.post(url("/chats"), { agentId, projectId, title: "Legacy Archived Chat" })).json().chat as { id: string };
    const ts = Date.now() - 10_000;
    // Simulate pre-0108 state where only agent_chats.archived_at was populated and run the backfill SQL.
    app.db.$client.prepare("UPDATE agent_chats SET archived_at = ? WHERE id = ?").run(ts, chat.id);
    app.db.$client.prepare("DELETE FROM agent_chat_archives WHERE chat_id = ?").run(chat.id);
    app.db.$client
      .prepare(
        "INSERT OR IGNORE INTO agent_chat_archives (user_id, chat_id, archived_at) SELECT owner_user_id, id, archived_at FROM agent_chats WHERE archived_at IS NOT NULL",
      )
      .run();

    // Owner sees the migrated chat as archived; teammate in shared project still sees it active.
    expect((await admin.get(url("/chats/archived"))).json().chats).toMatchObject([{ id: chat.id, archived: true }]);
    expect((await admin.get(url("/chats"))).json().chats).toEqual([]);
    expect((await lea.get(url("/chats"))).json().chats).toMatchObject([{ id: chat.id, readOnly: true, archived: false }]);
    expect((await lea.get(url("/chats/archived"))).json().chats).toEqual([]);
  });

  it("are seen by their own person, and by others only when they ask", async () => {
    const [mine, hers] = [await globalAgent(admin, "codex-a"), await globalAgent(lea, "codex-l")];
    const task = await newTask(admin, { title: "Private plan", assigneeAgentIds: [mine.id] });
    expect((await roster(lea)).agents.map((a) => a.name)).toEqual(["codex-l"]);
    expect(await roster(lea)).toMatchObject({ others: 1 });
    expect((await roster(lea, "?others=1")).agents.map((a) => [a.name, a.ownerName])).toEqual(
      expect.arrayContaining([
        ["codex", "Boris"],
        ["codex-l", "Lea"],
      ]),
    );

    // Tasks, events and messages likewise; in the hands of an agent, not even when asked for by id.
    expect((await lea.get(url("/tasks"))).json()).toMatchObject({ tasks: [], others: 1 });
    expect((await lea.get(url("/tasks?others=1"))).json().tasks).toHaveLength(1);
    await admin.post(url("/messages"), { taskId: task.id, body: "Only between us" });
    expect((await lea.get(url("/messages/thread"))).json().messages.map((m: AgentMessageInfo) => m.body)).not.toContain("Only between us");
    expect((await lea.get(url("/messages/inbox"))).json().messages.map((m: AgentMessageInfo) => m.body)).not.toContain("Only between us");
    expect((await lea.get(url("/events"))).json().events.filter((e: AgentEventInfo) => e.taskId === task.id)).toEqual([]);
    expect((await hers.call("task_list")).json().tasks).toEqual([]);
    expect((await hers.call("agent_list")).json()).toMatchObject({ agents: [{ name: "codex-l" }], othersAgents: 1 });
    // Over MCP too, by owner, gone or not.
    later(600);
    expect((await hers.call("agent_list", { others: true })).json().agents.map((a: AgentInfo) => [a.name, a.ownerName, a.status])).toEqual(
      expect.arrayContaining([["codex", "Boris", "offline"]]),
    );
    for (const [tool, args] of [
      ["context_pack", { task_id: task.id }],
      ["message_thread", { task_id: task.id }],
      ["agent_events", { task_id: task.id }],
      ["agent_events", { agent_id: mine.id }],
      ["task_claim", { task_id: task.id }],
      ["message_send", { task_id: task.id, body: "Hi" }],
    ] as const) {
      expect((await hers.call(tool, args)).text, tool).toContain("[not_yours]");
    }
    // Written down, for whom it concerns.
    expect((await events("access_refused", lea)).length).toBeGreaterThanOrEqual(6);
  });

  it("archives a CLI without revoking it or clearing a manual pause", async () => {
    const cli = await globalAgent(lea, "archive-cli");
    const path = url(`/${cli.id}`);
    expect((await admin.patch(path, { archived: true })).statusCode).toBe(403);
    expect((await lea.patch(path, { archived: true })).json().agent).toMatchObject({ archived: true, paused: true, revokedAt: null });
    expect((await lea.patch(path, { archived: false })).json().agent).toMatchObject({ archived: false, paused: false });
    await lea.patch(path, { paused: true });
    await lea.patch(path, { archived: true });
    expect((await lea.patch(path, { archived: false })).json().agent).toMatchObject({ paused: true, pausedReason: "manual" });
  });

  it("saves and resets project colors", async () => {
    const project = (await admin.post(url("/projects"), { name: "Color", color: "#123456" })).json().project;
    expect(project.color).toBe("#123456");
    const path = url(`/projects/${project.id}`);
    expect((await admin.patch(path, { color: "invalid" })).statusCode).toBe(400);
    expect((await admin.patch(path, { color: null })).json().project.color).toBeNull();
  });

  it("are changed and given work by their own person only", async () => {
    const [mine, hers] = [await globalAgent(admin, "codex-a"), await globalAgent(lea, "codex-l")];
    // Lea edits the space, and is no owner of it.
    for (const change of [{ name: "x" }, { duty: "x" }, { paused: true }]) expect((await lea.patch(url(`/${mine.id}`), change)).statusCode).toBe(403);
    expect((await lea.delete(url(`/${mine.id}/token`))).statusCode).toBe(403);
    for (const change of [{ duty: "x" }, { paused: true }, { paused: false }]) {
      expect((await admin.patch(url(`/${hers.id}`), change)).statusCode).toBe(403);
    }
    expect((await admin.delete(url(`/${hers.id}/token`))).statusCode).toBe(403);
    const project = (await admin.post(url("/projects"), { name: "Shared" })).json().project;
    const member = url(`/projects/${project.id}/members/${hers.id}`);
    expect((await admin.put(member, {})).statusCode).toBe(403);
    expect((await lea.put(member, {})).statusCode).toBe(200);
    expect((await admin.delete(member)).statusCode).toBe(403);
    expect((await admin.patch(url(`/projects/${project.id}`), { assigneeAgentIds: [hers.id] })).statusCode).toBe(403);

    await admin.patch(url(`/${mine.id}`), { accepts: null });

    const { call, join } = await talks(lea);
    const as_agent = await join("Lea's");
    expect((await call("agent_update", { as_agent, agent_id: mine.id, duty: "x" })).text).toContain("[not_yours]");
    expect((await call("message_send", { as_agent, to_agent_id: mine.id, body: "Do this" })).text).toContain("[invitation_needed]");
    expect((await call("task_create", { independent_delivery: "A separately testable fixture", split_benefit: "Independently review the fixture", as_agent, title: "T", acceptance_criteria: "- ok", reviewer_agent_id: mine.id })).text).toContain(
      "[invitation_needed]",
    );
    const task = await newTask(admin);
    expect((await call("task_update", { as_agent, task_id: task.id, status: "cancelled" })).text).toContain("[not_yours]");
    expect((await lea.patch(url(`/tasks/${task.id}`), { status: "cancelled" })).statusCode).toBe(403);
    // What nobody has is for those of its person.
    expect((await hers.call("task_claim", { task_id: task.id })).text).toContain("[not_yours]");
    expect((await mine.call("task_claim", { task_id: task.id })).error).toBe(false);
  });

  it("take part in others' work only once their person says so", async () => {
    const [mine, hers] = [await globalAgent(admin, "codex-a"), await globalAgent(lea, "codex-l")];
    // Legacy auto-accept settings cannot authorize another member.
    const auto = await newTask(admin, { title: "Auto accepted", assigneeAgentIds: [hers.id] });
    expect(auto.assigneeAgentIds).toEqual([]);
    // Turning auto-accept off requires explicit approval from the agent's owner.
    await lea.patch(url(`/${hers.id}`), { accepts: null });
    const task = await newTask(admin, { title: "Together", assigneeAgentIds: [hers.id] });
    expect(task).toMatchObject({ assigneeAgentIds: [], invited: [{ agentId: hers.id, ownerName: "Lea" }] });
    // Neither her agent, nor anyone else's, starts on it, nor can agents answer for her.
    expect((await hers.call("task_claim", { task_id: task.id })).error).toBe(true);
    expect((await mine.call("task_claim", { task_id: task.id })).error).toBe(true);
    const answer = (who: Client, accept: boolean, id = task.id) => who.post(url(`/tasks/${id}/invitation`), { agentId: hers.id, accept });
    expect((await answer(admin, true)).statusCode).toBe(403);
    expect((await lea.get(url("/tasks"))).json().tasks).toMatchObject([{ id: auto.id }, { id: task.id }]);
    expect((await answer(lea, true)).json().task).toMatchObject({ assigneeAgentIds: [hers.id], invited: [] });
    expect((await hers.call("task_claim", { task_id: task.id })).error).toBe(false);
    // What it uses is counted for her agent, not for mine.
    await hers.call("task_submit", { task_id: task.id, result_summary: "done", tokens_delta: 500 });
    expect((await roster(lea)).agents[0]!.budget.tokensUsedToday).toBe(500);
    expect((await roster(admin)).agents[0]!.budget.tokensUsedToday).toBe(0);
    expect((await events("task_invited,invitation_accepted", admin, `&taskId=${task.id}`)).map((e) => e.eventType)).toEqual([
      "invitation_accepted",
      "task_invited",
    ]);

    // Declined: whoever gave it decides anew.
    const no = await newTask(admin, { assigneeAgentIds: [hers.id] });
    expect((await answer(lea, false, no.id)).json().task).toMatchObject({ status: "blocked", invited: [] });

    // Even a matching legacy rule needs owner approval.
    await lea.patch(url(`/${hers.id}`), { accepts: { capabilities: ["tests"], tokenBudget: 1000, until: null } });
    const given = (more: object) => newTask(admin, { assigneeAgentIds: [hers.id], ...more });
    expect((await given({ requiredCapabilities: ["tests"], tokenBudget: 1000 })).assigneeAgentIds).toEqual([]);
    expect((await given({ requiredCapabilities: ["tests"], tokenBudget: 5000 })).assigneeAgentIds).toEqual([]);
    expect((await given({ requiredCapabilities: ["deploy"], tokenBudget: 1000 })).assigneeAgentIds).toEqual([]);
    await lea.patch(url(`/${hers.id}`), { accepts: { capabilities: [], tokenBudget: null, until: new Date(Date.now() - 1000).toISOString() } });
    expect((await given({})).assigneeAgentIds).toEqual([]);
  });

  it("stop at once in a space their person is taken out of", async () => {
    const hers = await globalAgent(lea, "codex-l");
    const { call, join } = await talks(lea);
    const as_agent = await join("Lea's");
    const task = await newTask(lea, { assigneeAgentIds: [hers.id] });
    await hers.call("task_claim", { task_id: task.id });
    const waiting = call("agent_wait", { as_agent, timeout_sec: 30 });
    await new Promise((r) => setTimeout(r, 200));
    await admin.delete(`/api/workspaces/${team}/members/${leaId}`);
    expect((await waiting).error).toBe(true);
    expect((await roster(admin, "?others=1")).agents).toEqual([]);
    expect((await taskOf(task.id)).status).toBe("blocked");
    await expect(mcp(hers.token).then((c) => c("task_list", { space_id: team })))
      .resolves.toMatchObject({ error: true })
      .catch(() => {});
    expect((await events("agent_removed", admin, "&others=1")).map((e) => e.payload.why)).toEqual(["owner_lost_access", "owner_lost_access"]);
  });

  it("keep their project access when the document role changes", async () => {
    await globalAgent(lea, "codex-l");
    await admin.put(`/api/workspaces/${team}/members`, { userId: leaId, role: "viewer" });
    expect((await roster(admin, "?others=1")).agents).toMatchObject([{ peer: true }]);
    expect((await lea.put(url("/settings"), { rules: "restricted" })).statusCode).toBe(403);
  });
});

describe("questions", () => {
  const setUp = async () => {
    const { call, join } = await talks(admin);
    const [lead, worker] = [await join("Lead"), await join("Worker")];
    const task = (await call("task_create", { independent_delivery: "A separately testable fixture", split_benefit: "Independently review the fixture", as_agent: lead, title: "Form", acceptance_criteria: "- ok", assignee_agent_ids: [worker] })).json()
      .task as AgentTaskInfo;
    await call("task_claim", { as_agent: worker, task_id: task.id });
    const ask = (more = {}) =>
      call("message_send", {
        as_agent: worker,
        task_id: task.id,
        kind: "question",
        body: "Which colour?",
        options: ["Red", "Blue"],
        recommended: "Red",
        ...more,
      });
    return { call, join, lead, worker, task, ask };
  };

  it("reach whoever gave the task, and the answer whoever asked, at once", async () => {
    const { call, lead, worker, task, ask } = await setUp();
    await wait(call, lead);
    const told = call("agent_wait", { as_agent: lead, timeout_sec: 20 });
    const asked = (await ask({ timeout_sec: 300 })).json().message as AgentMessageInfo;
    expect(asked.question).toMatchObject({ askedAgentId: lead, options: ["Red", "Blue"], recommended: "Red" });
    expect((await taskOf(task.id)).openQuestion).toMatchObject({ id: asked.id, byName: "Worker" });
    const got = (await told).json();
    expect(got.questions).toMatchObject([{ message_id: asked.id, question: "Which colour?", options: ["Red", "Blue"], recommended: "Red" }]);
    // It isn't told of its own task meanwhile: the answer is what it waits for.
    const waits = call("agent_wait", { as_agent: worker, timeout_sec: 20 });
    await call("message_send", { as_agent: lead, reply_to_id: asked.id, body: "Blue" });
    expect((await waits).json().messages).toMatchObject([{ kind: "answer", question: "Which colour?", body: "Blue" }]);
    expect((await taskOf(task.id)).openQuestion).toBeNull();
    const steps = await events("question_asked,question_acked,question_answered,question_resumed", admin, `&taskId=${task.id}`);
    expect(steps.map((e) => e.eventType).reverse()).toEqual(["question_asked", "question_acked", "question_answered", "question_resumed"]);
    expect(steps.map((e) => e.payload)).toMatchObject([
      { answerToResumeMs: expect.any(Number) },
      { askToAnswerMs: expect.any(Number) },
      { askToAckMs: expect.any(Number) },
      { to: "Lead" },
    ]);
  });

  it("keeps structured questions on the message and hides the JSON block", async () => {
    const { call, worker, task } = await setUp();
    const asked = (
      await call("message_send", {
        as_agent: worker,
        task_id: task.id,
        kind: "question",
        body: 'Please choose.\n```json\n{"questions":[{"id":"curve","question":"Which curve?","options":[{"label":"Token","recommended":true},"Quota"]},{"id":"heat","question":"Which chart?","options":["Heat","Scatter"],"multiSelect":true}]}\n```',
      })
    ).json().message as AgentMessageInfo;
    expect(asked.body).toBe("Please choose.");
    expect(asked.body).not.toContain("questions");
    expect(asked.choices).toMatchObject([
      { id: "curve", question: "Which curve?", options: [{ label: "Token", recommended: true }, { label: "Quota" }] },
      { id: "heat", multiSelect: true },
    ]);
    expect((await taskOf(task.id)).openQuestion?.choices).toHaveLength(2);
  });

  it("go on to someone else when nobody is there, and end with the default, or wait", async () => {
    const { call, join, lead, worker, task, ask } = await setUp();
    const other = await join("Other");
    // The one that gave the task is gone: another conversation is asked, at once.
    await call("agent_leave", { as_agent: lead });
    const first = (await ask({ default_action: "Take red", timeout_sec: 60 })).json().message as AgentMessageInfo;
    expect(first.question!.askedAgentId).toBe(other);
    await call("agent_leave", { as_agent: other });
    later(1);
    const passed = (await taskOf(task.id)).openQuestion!;
    expect(passed.question).toMatchObject({ askedAgentId: null, escalated: true });
    // Nobody at all: its default, said before, is done.
    later(61);
    expect((await wait(call, worker)).messages).toMatchObject([{ kind: "answer", body: expect.stringContaining("Take red") }]);
    expect((await events("question_defaulted", admin, `&taskId=${task.id}`))[0]!.payload).toMatchObject({ action: "Take red" });
    expect((await taskOf(task.id)).status).toBe("claimed");

    // Without one, the task waits, and goes on with the answer, whenever it comes.
    const second = (await ask({ timeout_sec: 60 })).json().message as AgentMessageInfo;
    later(61);
    expect(await taskOf(task.id)).toMatchObject({ status: "blocked", waitsFor: "answer", openQuestion: { question: { hung: true } } });
    await admin.post(url("/messages"), { replyToId: second.id, body: "Blue" });
    expect(await taskOf(task.id)).toMatchObject({ status: "in_progress", waitsFor: null, openQuestion: null });
    expect((await call("task_block", { as_agent: worker, task_id: task.id, reason: "x", waits_for: "answer" })).text).toContain("[nothing_asked]");
  });

  it("are repeated to whoever doesn't answer, then asked of another", async () => {
    const { call, join, lead, task, ask } = await setUp();
    const other = await join("Other");
    await ask({ timeout_sec: 200 });
    expect((await wait(call, lead)).questions).toHaveLength(1);
    let waited = false;
    const again = call("agent_wait", { as_agent: lead, timeout_sec: 20 }).finally(() => (waited = true));
    await new Promise((r) => setTimeout(r, 300));
    expect(waited).toBe(false);
    later(110);
    expect((await again).json().questions).toHaveLength(1);
    later(155);
    expect((await wait(call, other)).questions).toHaveLength(1);
    expect((await events("question_reminded,question_escalated", admin, `&taskId=${task.id}`)).map((e) => e.payload.to)).toEqual(["Other", "Lead"]);
  });

  it("don't count as talk, however many; talk without end still stops", async () => {
    const { call, join, lead, worker, task, ask } = await setUp();
    const relay = await join("Relay");
    for (let n = 0; n < AGENT_LIMITS.threadRounds + 5; n++) {
      const asked = await ask({ body: `Question ${n}?` });
      expect(asked.error, asked.text).toBe(false);
      const answered = await call("message_send", { as_agent: lead, reply_to_id: asked.json().message.id, body: `Answer ${n}` });
      expect(answered.error, answered.text).toBe(false);
    }
    // What the one that gave the task adds, or another that passes on what the person wants, the word that it was got, and progress aren't talk either.
    for (let n = 0; n <= AGENT_LIMITS.threadRounds; n++) {
      const added = await call("message_send", { as_agent: n % 2 ? lead : relay, task_id: task.id, body: `Also ${n}` });
      expect(added.error, added.text).toBe(false);
      const got = await call("message_send", { as_agent: worker, reply_to_id: added.json().message.id, body: "Got it" });
      expect(got.error, got.text).toBe(false);
      expect((await call("message_send", { as_agent: worker, task_id: task.id, kind: "status_update", body: `At ${n}` })).error).toBe(false);
    }
    expect((await taskOf(task.id)).openQuestion).toBeNull();
    const talk = async () => {
      let last = { error: false, text: "" };
      let replyTo: string | undefined;
      let sent = 0;
      for (let n = 0; n <= AGENT_LIMITS.threadRounds && !last.error; n++) {
        const said = await call("message_send", { as_agent: n % 2 ? lead : worker, task_id: task.id, ...(replyTo ? { reply_to_id: replyTo } : {}), body: `And ${n}` });
        if (!said.error) [replyTo, sent] = [said.json().message.id, sent + 1];
        last = said;
      }
      return { ...last, sent };
    };
    const before = (await taskOf(task.id)).status;
    const last = await talk();
    expect(last).toMatchObject({ error: true, sent: AGENT_LIMITS.threadRounds });
    expect(last.text).toContain("[round_limit_exceeded]");
    expect(last.text).toContain(`${AGENT_LIMITS.threadRounds} of ${AGENT_LIMITS.threadRounds}`);
    // Both hear why, and a person is asked.
    for (const who of [lead, worker]) expect(JSON.stringify((await wait(call, who)).messages)).toMatch(/"kind":"question".*10\D+10/);
    expect(await taskOf(task.id)).toMatchObject({ status: before, openQuestion: { byName: "System" } });
    // A word of a person lifts it, also when it is said to one of them.
    expect((await admin.post(url("/messages"), { taskId: task.id, toAgentId: worker, body: "Go on" })).statusCode).toBeLessThan(300);
    expect((await taskOf(task.id)).openQuestion).toBeNull();
    expect((await talk()).sent).toBe(AGENT_LIMITS.threadRounds);
  });
});

describe("the token limit of a task", () => {
  it("is set by whoever gave it, which the card says, and not by the one that works on it", async () => {
    const { call, join } = await talks(admin);
    const lead = await join("Giver");
    const task = await call("task_create", { independent_delivery: "A separately testable fixture", split_benefit: "Independently review the fixture", as_agent: lead, title: "Mine", acceptance_criteria: "- ok", assignee_agent_ids: [lead], token_budget: 5000 });
    const id = (task.json().task ?? task.json()).id as string;
    expect((await taskOf(id)).tokenBudgetBy).toMatchObject({ type: "agent", name: "Giver" });
    expect((await call("task_update", { as_agent: lead, task_id: id, token_budget: 9000 })).error).toBe(false);
    await call("task_claim", { as_agent: lead, task_id: id });
    expect((await call("task_update", { as_agent: lead, task_id: id, token_budget: 90_000 })).text).toContain("[not_yours]");
    expect(await taskOf(id)).toMatchObject({ tokenBudget: 9000, usageBy: [{ name: "Giver", totalTokens: 0 }] });
  });
});

describe("an agent whose plan is used up", () => {
  it("stays there, takes nothing on, and goes on with its task by itself", async () => {
    const { token, id } = await globalAgent(admin, "codex-a");
    const { call, join } = await talks(admin);
    const lead = await join("Lead");
    let empty = true;
    let runs = 0;
    const probes: number[] = [];
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nootion-quota-"));
    const make = (delay: number) =>
      new AgentRunner({
        baseUrl: base,
        agentToken: token,
        kind: "codex",
        repoDir: dir,
        heartbeatIntervalMs: 200,
        fallbackPollIntervalMs: 200,
        log: () => {},
        probeDelay: () => delay,
        probe: async () => {
          probes.push(Date.now());
          if (empty) throw new QuotaError("You've hit your usage limit", null);
        },
        executor: async ({ contextPack }) => {
          runs++;
          if (empty) throw new QuotaError("You've hit your usage limit", new Date(Date.now() + 3600_000));
          return { summary: `went on: ${contextPack.task.handoffNote?.slice(0, 12)}`, testResult: "ok", tokensUsed: 1, costCentsUsed: 0 };
        },
        answerer: async () => ({ text: "Here I am", tokensUsed: 0, costCentsUsed: 0 }),
      });
    let runner = make(300);
    await runner.start();
    const task = (await call("task_create", { independent_delivery: "A separately testable fixture", split_benefit: "Independently review the fixture", as_agent: lead, title: "Long", acceptance_criteria: "- ok", assignee_agent_ids: [id] })).json()
      .task as AgentTaskInfo;
    await expect.poll(async () => (await taskOf(task.id)).waitsFor, { timeout: 5000 }).toBe("quota");
    expect(await taskOf(task.id)).toMatchObject({ status: "blocked", resumesAt: expect.any(String), handoffNote: expect.stringContaining("Stopped where") });
    // Told by its runner right after the task is put aside.
    await expect
      .poll(async () => (await call("agent_list", { as_agent: lead })).json().agents.find((a: AgentInfo) => a.id === id).status, { timeout: 5000 })
      .toMatch(/quota_(exhausted|probing)/);
    expect((await roster()).agents.find((a) => a.id === id)!.status).toBe("online");
    // Its giver knows, and can't give it more; it is answered meanwhile, without its model.
    expect((await wait(call, lead)).messages[0].body).toContain("Quota exhausted");
    expect((await call("task_create", { independent_delivery: "A separately testable fixture", split_benefit: "Independently review the fixture", as_agent: lead, title: "More", acceptance_criteria: "- ok", assignee_agent_ids: [id] })).text).toContain(
      "[quota_exhausted]",
    );
    const said = async () =>
      ((await admin.get(url("/messages/inbox?markRead=0&limit=200"))).json().messages as AgentMessageInfo[])
        .filter((m) => m.fromAgentId === id)
        .map((m) => m.body);
    await admin.post(url("/messages"), { toAgentId: id, body: "Are you there?" });
    await expect.poll(said, { timeout: 5000 }).toHaveLength(1);
    await expect.poll(() => probes.length, { timeout: 5000 }).toBeGreaterThan(1);
    expect(probes[1]! - probes[0]!).toBeGreaterThanOrEqual(290);
    expect(runs).toBe(1);

    // Started anew, it still knows; then the plan is there again.
    await runner.stop();
    empty = false;
    runner = make(100);
    await runner.start();
    await expect.poll(async () => (await taskOf(task.id)).status, { timeout: 8000 }).toBe("in_review");
    expect((await taskOf(task.id)).resultSummary).toContain("went on: Stopped");
    expect((await roster()).agents.filter((a) => a.scope === "global")).toMatchObject([{ id, quota: null }]);
    expect(await events("quota_recovered")).toHaveLength(1);
    await runner.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }, 25_000);

  it("goes on at once when another account is signed in, or stops before it even starts", async () => {
    const { token, id } = await globalAgent(admin, "codex-a");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nootion-account-"));
    let account = "anna";
    let runs = 0;
    const written = { at: new Date(), state: "exhausted" as const, reason: "100%", resetsAt: new Date(Date.now() + 5 * 3600_000) };
    const runner = new AgentRunner({
      baseUrl: base,
      agentToken: token,
      kind: "codex",
      repoDir: dir,
      heartbeatIntervalMs: 200,
      fallbackPollIntervalMs: 200,
      lookIntervalMs: 100,
      log: () => {},
      account: () => account,
      // As a conversation of the same account met it: what it wrote stays there.
      usage: () => written,
      probe: async () => {
        if (account === "anna") throw new QuotaError("used up", written.resetsAt);
      },
      executor: async () => ({ summary: `run ${++runs}`, testResult: "ok", tokensUsed: 1, costCentsUsed: 0 }),
    });
    const quota = async () => (await roster()).agents.find((a) => a.id === id)!.quota;
    await runner.start();
    await expect.poll(quota, { timeout: 5000 }).toMatchObject({ state: "exhausted", reason: "100%", resetsAt: written.resetsAt.toISOString() });
    const task = await newTask(admin, { assigneeAgentIds: [id] });
    await new Promise((r) => setTimeout(r, 500));
    expect(runs).toBe(0);
    account = "ben";
    await expect.poll(async () => (await taskOf(task.id)).status, { timeout: 5000 }).toBe("in_review");
    expect(runs).toBe(1);
    // What Anna's plan was doesn't come back for Ben.
    await new Promise((r) => setTimeout(r, 400));
    expect(await quota()).toBeNull();
    await runner.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }, 20_000);

  it("resumes repeated quota holds even when an older runner reports a stopped loop", async () => {
    const { token, id } = await globalAgent(admin, "quota-retry");
    const task = await newTask(admin, { title: "Resume me", assigneeAgentIds: [id] });
    const headers = { authorization: `Bearer ${token}` };
    await app.inject({ method: "POST", url: url(`/tasks/${task.id}/claim`), headers, payload: {} });
    const probe: AgentQuotaProbe = {
      outcome: "exhausted", command: "cli", exitCode: 1, output: "Quota exhausted", basis: "CLI limit",
      at: new Date().toISOString(), source: "execution", cycleCount: MAX_SAME_REASON_BLOCK_CYCLES, loopStopped: true,
    };
    const beat = (quota: unknown) => app.inject({
      method: "POST", url: "/api/agents/heartbeat", headers, payload: { status: "idle", runningTaskIds: [], quota },
    });
    await beat({ state: "exhausted", reason: "Quota exhausted", resetsAt: null, probe });
    expect(await taskOf(task.id)).toMatchObject({ status: "blocked", waitsFor: "quota" });
    await beat(null);
    expect(await taskOf(task.id)).toMatchObject({ status: "in_progress", waitsFor: null, assigneeAgentId: id });
  });

  it("never clears a global runner's quota when it polls inbox (>60s), preventing 60s block/unblock loops", async () => {
    const { token, id } = await globalAgent(admin, "claude-macmini");
    const task = await newTask(admin, { title: "Long work", assigneeAgentIds: [id] });
    const headers = { authorization: `Bearer ${token}` };
    await app.inject({ method: "POST", url: url(`/tasks/${task.id}/claim`), headers, payload: {} });
    const probe: AgentQuotaProbe = {
      outcome: "signed_out",
      command: "claude -p <prompt>",
      exitCode: 1,
      output: "Not logged in · Please run /login",
      basis: "Matched sign-out error (exit 1): Not logged in · Please run /login",
      at: new Date().toISOString(),
      source: "execution",
    };
    // Runner marks signed_out via heartbeat.
    await app.inject({
      method: "POST",
      url: "/api/agents/heartbeat",
      headers,
      payload: {
        status: "idle",
        runningTaskIds: [],
        quota: { state: "signed_out", reason: "Not logged in · Please run /login", resetsAt: null, probe },
      },
    });
    expect(await taskOf(task.id)).toMatchObject({ status: "blocked", waitsFor: "quota", blockedReason: "Signed out: claude-macmini", blockedProbe: { outcome: "signed_out", exitCode: 1 } });

    // Even after >60s, polling inbox & calling spokeAgain must never clear a global runner's quota.
    const row = (await roster()).agents.find((a) => a.id === id)!;
    app.agentCollab.spokeAgain(row.identityId, new Date(Date.now() + 120_000));
    await app.inject({ method: "GET", url: url("/messages/inbox?limit=50"), headers });
    expect((await roster()).agents.find((a) => a.id === id)!.quota).toMatchObject({ state: "signed_out" });
    expect((await taskOf(task.id)).status).toBe("blocked");
    const events = (await admin.get(url(`/events?taskId=${task.id}`))).json().events as AgentEventInfo[];
    expect(events.filter((e) => e.eventType === "task_blocked")).toHaveLength(1);
    expect(events.filter((e) => e.eventType === "task_unblocked")).toHaveLength(0);
    // Sending the exact same block again deduplicates instead of spamming events.
    await app.inject({ method: "POST", url: url(`/tasks/${task.id}/block`), headers, payload: { reason: "Signed out: claude-macmini", waitsFor: "quota", probe } });
    const afterDup = (await admin.get(url(`/events?taskId=${task.id}`))).json().events as AgentEventInfo[];
    expect(afterDup.filter((e) => e.eventType === "task_blocked")).toHaveLength(1);
  });

  it("defaults inconclusive probes to unknown (non-blocking) and lets real execution run tasks", async () => {
    const { token, id } = await globalAgent(admin, "claude-unknown");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nootion-unknown-"));
    let runs = 0;
    let firstRun = true;
    const runner = new AgentRunner({
      baseUrl: base,
      agentToken: token,
      kind: "claude-code",
      repoDir: dir,
      heartbeatIntervalMs: 150,
      fallbackPollIntervalMs: 150,
      probeDelay: () => 100,
      log: () => {},
      probe: async () => {
        throw new ProbeUnknownError({
          outcome: "unknown",
          command: "claude -p <prompt>",
          exitCode: 1,
          output: "",
          basis: "Empty output (exit 1) — treated as unknown (non-blocking)",
          at: new Date().toISOString(),
          source: "probe",
        });
      },
      executor: async () => {
        runs++;
        if (firstRun) {
          firstRun = false;
          throw new QuotaError("Not logged in · Please run /login", null, true);
        }
        return { summary: "completed after unknown probe", testResult: "ok", tokensUsed: 10, costCentsUsed: 1 };
      },
    });
    await runner.start();
    const task = await newTask(admin, { title: "Decoupled run", assigneeAgentIds: [id] });
    // First execution fails signed_out -> probe returns unknown (non-blocking) -> task auto-unblocks and runs to completion!
    await expect.poll(async () => (await taskOf(task.id)).status, { timeout: 8000 }).toBe("in_review");
    expect(runs).toBe(2);
    // Successful execution clears the transient unknown probe state.
    await expect.poll(async () => (await roster()).agents.find((a) => a.id === id)!.quota, { timeout: 5000 }).toBeNull();
    await runner.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }, 20_000);

  it("halts auto-resume loop after MAX_SAME_REASON_BLOCK_CYCLES and supports disableQuotaProbe bypass", async () => {
    const { token, id } = await globalAgent(admin, "claude-loop");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nootion-loop-"));
    let runs = 0;
    let probes = 0;
    const probeEvidence: AgentQuotaProbe = {
      outcome: "signed_out",
      command: "claude -p <prompt>",
      exitCode: 1,
      output: "Not logged in · Please run /login",
      basis: "Matched sign-out error (exit 1)",
      at: new Date().toISOString(),
      source: "execution",
    };
    const runner = new AgentRunner({
      baseUrl: base,
      agentToken: token,
      kind: "claude-code",
      repoDir: dir,
      heartbeatIntervalMs: 150,
      fallbackPollIntervalMs: 150,
      probeDelay: () => 80,
      maxSameReasonCycles: MAX_SAME_REASON_BLOCK_CYCLES,
      log: () => {},
      // Probe passes transiently, then real execution hits the same signed_out error repeatedly.
      probe: async () => {
        probes++;
      },
      executor: async () => {
        runs++;
        throw new QuotaError("Not logged in · Please run /login", null, true, probeEvidence);
      },
    });
    await runner.start();
    const task = await newTask(admin, { title: "Loop guard", assigneeAgentIds: [id] });
    // After 3 consecutive same-reason cycles, auto-resume stops (waitsFor becomes null) and stays blocked.
    await expect.poll(async () => (await taskOf(task.id)).blockedReason, { timeout: 8000 }).toContain(`${MAX_SAME_REASON_BLOCK_CYCLES}x`);
    const stopped = await taskOf(task.id);
    expect(stopped.status).toBe("blocked");
    expect(stopped.waitsFor).toBeNull();
    expect(stopped.blockedProbe?.loopStopped).toBe(true);
    const probeCountAtStop = probes;
    const runCountAtStop = runs;
    await new Promise((r) => setTimeout(r, 400));
    expect(probes).toBe(probeCountAtStop);
    expect(runs).toBe(runCountAtStop);
    await runner.stop();

    // Restarting with disableQuotaProbe clears the prior hold and executes directly once manually unblocked.
    await admin.post(url(`/tasks/${task.id}/unblock`), {});
    const bypass = new AgentRunner({
      baseUrl: base,
      agentToken: token,
      kind: "claude-code",
      repoDir: dir,
      heartbeatIntervalMs: 150,
      fallbackPollIntervalMs: 150,
      disableQuotaProbe: true,
      log: () => {},
      executor: async () => ({ summary: "ran via bypass", testResult: "ok", tokensUsed: 5, costCentsUsed: 0 }),
    });
    await bypass.start();
    await expect.poll(async () => (await taskOf(task.id)).status, { timeout: 5000 }).toBe("in_review");
    await bypass.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }, 20_000);
});

describe("a conversation whose plan is used up", () => {
  const working = async (join: (name: string) => Promise<string>, call: Call, name: string) => {
    const agent = await join(name);
    const task = await newTask(admin, { title: name, assigneeAgentIds: [agent] });
    await call("task_claim", { as_agent: agent, task_id: task.id });
    return { agent, task };
  };
  const seen = async (id: string) => (await roster()).agents.find((a) => a.id === id)!;

  it("says so while it can: its task is kept, and goes on with its next word", async () => {
    const { call, join } = await talks(admin);
    const { agent, task } = await working(join, call, "Login");
    const resets = new Date(Date.now() + 3600_000).toISOString();
    await call("agent_update", { as_agent: agent, quota: { state: "low", resets_at: resets, note: "90% of the 5-hour limit" } });
    expect((await seen(agent)).quota).toMatchObject({ state: "low", reason: "90% of the 5-hour limit" });
    await call("task_block", {
      as_agent: agent,
      task_id: task.id,
      reason: "Plan used up",
      waits_for: "quota",
      resumes_at: resets,
      note: "Half of the form is there",
    });
    expect(await taskOf(task.id)).toMatchObject({ status: "blocked", waitsFor: "quota", resumesAt: resets, handoffNote: "Half of the form is there" });
    expect((await seen(agent)).quota).toMatchObject({ state: "exhausted", resetsAt: resets });
    // What it still does in that turn changes nothing; what it does later shows that its model answers again.
    await wait(call, agent);
    expect((await seen(agent)).quota).not.toBeNull();
    app.agentCollab.spokeAgain(
      app.db.$client.prepare("SELECT identity_id AS i FROM agents WHERE id = ?").pluck().get(agent) as string,
      new Date(Date.now() + 120_000),
    );
    expect((await seen(agent)).quota).toBeNull();
    expect(await taskOf(task.id)).toMatchObject({ status: "in_progress", assigneeAgentId: agent });
    // Not someone else's.
    const other = await join("Other");
    expect((await call("agent_update", { as_agent: other, agent_id: agent, quota: { state: "exhausted" } })).error).toBe(true);
  });

  it("is told by its silence, when its account is known to be used up or it had warned", async () => {
    const { call, join } = await talks(admin);
    const silent = await working(join, call, "Silent");
    const warned = await working(join, call, "Warned");
    await call("agent_update", { as_agent: warned.agent, quota: { state: "low" } });

    // Nothing known: only gone.
    later(200);
    expect(await seen(silent.agent)).toMatchObject({ status: "busy", quota: null });
    // The command line on the same account meets the limit; the one of someone else says nothing about it.
    const hers = await globalAgent(lea, "codex-l");
    const beat = (token: string, quota: object) =>
      app.inject({ method: "POST", url: "/api/agents/heartbeat", headers: { authorization: `Bearer ${token}` }, payload: { quota } });
    const resetsAt = new Date(Date.now() + 5 * 3600_000).toISOString();
    await beat(hers.token, { state: "exhausted", reason: "hers", resetsAt });
    later(200);
    expect((await seen(silent.agent)).quota).toBeNull();
    const mine = await globalAgent(admin, "codex-a");
    await beat(mine.token, { state: "exhausted", reason: "You've hit your usage limit", resetsAt });
    later(200);
    for (const { agent, task } of [silent, warned]) {
      expect((await seen(agent)).quota).toMatchObject({ state: "exhausted", inferred: true, resetsAt });
      expect(await taskOf(task.id)).toMatchObject({ status: "blocked", waitsFor: "quota", assigneeAgentId: agent });
    }
    expect((await events("quota_exhausted")).filter((e) => (e.payload as { inferred?: boolean }).inferred)).toHaveLength(2);
    // It speaks after all: it was thinking for long, or is there again.
    await wait(call, silent.agent);
    expect((await seen(silent.agent)).quota).toBeNull();
    expect((await taskOf(silent.task.id)).status).toBe("in_progress");
  });
});

describe("a plan nearly used up", () => {
  const beat = (token: string, quota: object | null) =>
    app.inject({ method: "POST", url: "/api/agents/heartbeat", headers: { authorization: `Bearer ${token}` }, payload: { quota } });
  const inAnHour = () => new Date(Date.now() + 3600_000).toISOString();

  it("is kept for what the agent has: nothing new is taken, or given to it", async () => {
    const g = await globalAgent(admin, "codex-a");
    const { call, join } = await talks(admin);
    const lead = await join("Lead");
    const [has, next] = [await newTask(admin, { assigneeAgentIds: [g.id] }), await newTask(admin, { assigneeAgentIds: [g.id] })];
    await g.call("task_claim", { task_id: has.id });
    await beat(g.token, { state: "low", reason: "92%", resetsAt: inAnHour() });
    // Other agents give it nothing more; a person may, and it waits.
    const give = () => call("task_create", { independent_delivery: "A separately testable fixture", split_benefit: "Independently review the fixture", as_agent: lead, title: "More", acceptance_criteria: "- ok", assignee_agent_ids: [g.id] });
    expect((await give()).text).toContain("[quota_low]");
    const leads = await newTask(admin, { assigneeAgentIds: [lead] });
    await call("task_claim", { as_agent: lead, task_id: leads.id });
    expect((await call("task_handoff", { as_agent: lead, task_id: leads.id, to_agent_id: g.id, handoff_note: "x" })).text).toContain("[quota_low]");
    // What it has goes on, and can be cut into parts.
    const part = (await g.call("task_create", { independent_delivery: "A separately testable fixture", split_benefit: "Independently review the fixture", title: "Part", acceptance_criteria: "- ok", parent_task_id: has.id, assignee_agent_ids: [g.id] })).json().task;
    expect(part).toMatchObject({ assigneeAgentIds: [g.id] });
    expect((await g.call("task_submit", { task_id: has.id, result_summary: "done" })).error).toBe(false);
    expect((await g.call("task_claim", { task_id: next.id })).text).toContain("[quota_low]");
    expect((await taskOf(next.id)).status).toBe("todo");
    await beat(g.token, null);
    expect((await g.call("task_claim", { task_id: next.id })).error).toBe(false);
  });

  it("holds a conversation back until the plan is there again, or it says so", async () => {
    const { call, join } = await talks(admin);
    const as_agent = await join("Page");
    const task = await newTask(admin, { assigneeAgentIds: [as_agent] });
    const low = (resets_at?: string) => call("agent_update", { as_agent, quota: { state: "low", ...(resets_at ? { resets_at } : {}) } });
    const told = async () => ((await wait(call, as_agent)).tasks ?? []).length;
    await low(inAnHour());
    expect(await told()).toBe(0);
    expect((await call("task_claim", { as_agent, task_id: task.id })).text).toContain("[quota_low]");
    await low(new Date(Date.now() - 1000).toISOString());
    expect(await told()).toBe(1);
    await low();
    expect(await told()).toBe(0);
    await call("agent_update", { as_agent, quota: { state: "ok" } });
    expect(await told()).toBe(1);
    expect((await call("task_claim", { as_agent, task_id: task.id })).error).toBe(false);
  });

  it("hands a task back when its command line ended without a word or a change", async () => {
    const { token, id } = await globalAgent(admin, "agy-a");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nootion-silent-"));
    const runner = new AgentRunner({
      baseUrl: base,
      agentToken: token,
      kind: "antigravity",
      repoDir: dir,
      heartbeatIntervalMs: 200,
      fallbackPollIntervalMs: 200,
      log: () => {},
      executor: async () => ({ summary: "", stderr: "permission denied", testResult: "ok", tokensUsed: 0, costCentsUsed: 0 }),
    });
    const task = await newTask(admin, { assigneeAgentIds: [id] });
    await runner.start();
    await expect.poll(async () => (await taskOf(task.id)).status, { timeout: 5000 }).toBe("blocked");
    expect((await taskOf(task.id)).blockedReason).toContain("without an answer or a change: permission denied");
    await runner.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }, 20_000);

  it("lets a runner finish its task, and start the next one once the time is over", async () => {
    const { token, id } = await globalAgent(admin, "codex-a");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nootion-low-"));
    const done: string[] = [];
    let usage: { at: Date; state: "ok" | "low"; reason: string; resetsAt: Date | null } | null = null;
    const runner = new AgentRunner({
      baseUrl: base,
      agentToken: token,
      kind: "codex",
      repoDir: dir,
      heartbeatIntervalMs: 200,
      fallbackPollIntervalMs: 200,
      lookIntervalMs: 100,
      log: () => {},
      usage: () => usage,
      // Written down by the first run itself, as the command lines do.
      executor: async ({ contextPack }) => {
        done.push(contextPack.task.title);
        if (done.length === 1) usage = { at: new Date(), state: "low", reason: "93%", resetsAt: new Date(Date.now() + 2500) };
        return { summary: "ok", testResult: "ok", tokensUsed: 1, costCentsUsed: 0 };
      },
    });
    const first = await newTask(admin, { title: "First", assigneeAgentIds: [id] });
    const second = await newTask(admin, { title: "Second", assigneeAgentIds: [id] });
    await runner.start();
    await expect.poll(async () => (await roster()).agents.find((a) => a.id === id)!.quota, { timeout: 5000 }).toMatchObject({ state: "low", reason: "93%" });
    await new Promise((r) => setTimeout(r, 700));
    expect((await taskOf(first.id)).status).toBe("in_review");
    expect(done).toEqual(["First"]);
    await expect.poll(async () => (await taskOf(second.id)).status, { timeout: 8000 }).toBe("in_review");
    await runner.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }, 20_000);
});

describe("the plan of an agent with sub-agents", () => {
  const family = async () => {
    const { call, join } = await talks(admin);
    const parent = await join("Parent");
    const task = await newTask(admin, { title: "Big", assigneeAgentIds: [parent] });
    await call("task_claim", { as_agent: parent, task_id: task.id });
    const spawn = async (as_agent: string, name: string) => (await call("agent_spawn", { as_agent, name, duty: "A part" })).json().agent_id as string;
    const kid = await spawn(parent, "Kid");
    const deep = await spawn(kid, "Deep");
    const give = async (as_agent: string, to: string, parent_task_id: string) => {
      const part = (await call("task_create", { independent_delivery: "A separately testable fixture", split_benefit: "Independently review the fixture", as_agent, title: `For ${to}`, acceptance_criteria: "- ok", parent_task_id, assignee_agent_ids: [to] })).json()
        .task as AgentTaskInfo;
      await call("task_claim", { as_agent: to, task_id: part.id });
      return part.id;
    };
    const forKid = await give(parent, kid, task.id);
    const forDeep = await give(kid, deep, forKid);
    const block = () =>
      call("task_block", {
        as_agent: parent,
        task_id: task.id,
        reason: "Plan used up",
        waits_for: "quota",
        resumes_at: new Date(Date.now() + 3 * 3600_000).toISOString(),
      });
    const speak = (id: string, sec: number) =>
      app.agentCollab.spokeAgain(
        app.db.$client.prepare("SELECT identity_id AS i FROM agents WHERE id = ?").pluck().get(id) as string,
        new Date(Date.now() + sec * 1000),
      );
    return { call, parent, kid, deep, all: [task.id, forKid, forDeep], block, speak };
  };

  it("used up, stops them all; once one of them speaks again, all go on", async () => {
    const { call, kid, deep, all, block, speak } = await family();
    await block();
    for (const id of all) expect(await taskOf(id)).toMatchObject({ status: "blocked", waitsFor: "quota", resumesAt: expect.any(String) });
    expect((await call("task_claim", { as_agent: deep, task_id: all[2] })).text).toContain("[quota_exhausted]");
    expect(await events("quota_exhausted")).toHaveLength(1);
    speak(kid, 120);
    for (const id of all) expect(await taskOf(id)).toMatchObject({ status: "in_progress", waitsFor: null });
    expect((await roster()).agents.filter((a) => a.quota)).toEqual([]);
  });

  it("keeps their work while it is used up, and gives it back when they are gone by then", async () => {
    const { parent, all, block, speak } = await family();
    await block();
    // Longer than they are kept otherwise, and than any of them is waited for.
    later(2.5 * 3600);
    expect((await roster()).agents).toHaveLength(3);
    for (const id of all) expect(await taskOf(id)).toMatchObject({ status: "blocked", waitsFor: "quota" });
    speak(parent, 3 * 3600);
    expect((await roster()).agents.map((a) => a.name)).toEqual(["Parent"]);
    expect((await taskOf(all[0]!)).status).toBe("in_progress");
    expect(await taskOf(all[1]!)).toMatchObject({ status: "todo", assigneeAgentIds: [parent] });
  });
});

describe("conversations and command lines", () => {
  it("a conversation needs no project, and may be given tasks of any", async () => {
    const { call, join } = await talks(admin);
    const project = async (name: string) => (await admin.post(url("/projects"), { name })).json().project as AgentProject;
    const [site, shop] = [await project("Site"), await project("Shop")];
    const [free, here] = [await join("Anything"), await join("Login", { project: "Site" })];
    const create = async (projectId: string | null, assigneeAgentIds: string[]) => {
      const res = await admin.post(url("/tasks"), { title: "T", acceptanceCriteria: "- ok", projectId, assigneeAgentIds });
      expect(res.statusCode).toBeLessThan(300);
      return res.json().task as AgentTaskInfo;
    };
    const heard = async (as: string) => ((await wait(call, as)).tasks as { task_id: string }[]).map((t) => t.task_id);
    // Open tasks: all of them without a project, those of its own with one.
    const open = [await create(site.id, []), await create(shop.id, []), await create(null, [])].map((t) => t.id);
    expect((await heard(free)).sort()).toEqual([...open].sort());
    expect(await heard(here)).toEqual([open[0]]);
    // Given or claimed, any.
    for (const place of [shop.id, null]) {
      const { id } = await create(place, [here]);
      expect(await heard(here)).toContain(id);
    }
    expect((await call("task_claim", { as_agent: here, task_id: open[1] })).error).toBe(false);
    // What it makes is in its project.
    const made = async (as_agent: string) => (await call("task_create", { independent_delivery: "A separately testable fixture", split_benefit: "Independently review the fixture", as_agent, title: "Mine", acceptance_criteria: "- ok" })).json().task as AgentTaskInfo;
    expect((await made(here)).project?.name).toBe("Site");
    expect((await made(free)).project).toBeNull();
  });

  it("a task given to someone else goes on where it stood", async () => {
    const [a, b] = [await globalAgent(admin, "codex-a"), await globalAgent(admin, "codex-b")];
    const beat = async (token: string, body: object) =>
      (await app.inject({ method: "POST", url: "/api/agents/heartbeat", headers: { authorization: `Bearer ${token}` }, payload: body })).json()
        .agent as AgentInfo;
    const task = await newTask(admin, { assigneeAgentIds: [a.id] });
    await a.call("task_claim", { task_id: task.id });
    await a.call("task_update_progress", { task_id: task.id, progress_note: "Half", percent: 50 });
    expect((await admin.patch(url(`/tasks/${task.id}`), { assigneeAgentIds: [b.id] })).statusCode).toBe(200);
    expect(await taskOf(task.id)).toMatchObject({
      status: "handoff_pending",
      assigneeAgentIds: [b.id],
      pendingHandoffToAgentId: b.id,
      progressPercent: 50,
      progressNote: "Half",
      handoff: { fromAgentId: a.id, toAgentId: b.id, percent: 50, number: 1, acceptedAt: null },
    });
    // The runner of the first one learns it, and doesn't come back on it.
    expect(await beat(a.token, { status: "busy", currentTaskId: task.id })).toMatchObject({ currentTaskId: null, status: "online" });
    expect((await b.call("agent_wait", { timeout_sec: 0 })).json().tasks.map((t: { task_id: string }) => t.task_id)).toEqual([task.id]);
    // Stuck, it goes on with the next one too.
    await b.call("task_claim", { task_id: task.id });
    await b.call("task_block", { task_id: task.id, reason: "No key" });
    await admin.patch(url(`/tasks/${task.id}`), { assigneeAgentIds: [a.id] });
    expect(await taskOf(task.id)).toMatchObject({ status: "handoff_pending", assigneeAgentIds: [a.id], blockedReason: null, handoff: { stoppedBy: "No key", number: 2 } });
  });

  it("hands a running task to a conversation, which can take it from where it stood", async () => {
    const { call, join } = await talks(admin);
    const talk = await join("Lead");
    const cli = await globalAgent(admin, "codex-a");
    const task = await newTask(admin, { assigneeAgentIds: [cli.id] });
    await cli.call("task_claim", { task_id: task.id });
    await cli.call("task_update_progress", { task_id: task.id, progress_note: "Half", percent: 50 });
    expect((await admin.patch(url(`/tasks/${task.id}`), { assigneeAgentIds: [talk] })).statusCode).toBe(200);
    expect(await taskOf(task.id)).toMatchObject({ status: "handoff_pending", pendingHandoffToAgentId: talk, progressPercent: 50 });
    expect((await call("task_claim", { as_agent: talk, task_id: task.id })).error).toBe(false);
    expect(await taskOf(task.id)).toMatchObject({ status: "in_progress", assigneeAgentId: talk, progressPercent: 50 });
  });

  it("a command line is told its model and effort, a conversation has its own", async () => {
    const { call, join } = await talks(admin);
    const [talk, cli] = [await join("Lead"), await globalAgent(admin, "codex-a")];
    const post = (body: object) =>
      app.inject({ method: "POST", url: "/api/agents/heartbeat", headers: { authorization: `Bearer ${cli.token}` }, payload: body });
    const tuning = { model: true, models: [{ id: "m-1", efforts: ["low", "high"] }], efforts: ["low"] };
    expect((await post({ tuning })).json().agent).toMatchObject({ tuning, model: "", effort: "" });
    expect((await admin.patch(url(`/${cli.id}`), { model: "m-1", effort: "high" })).json().agent).toMatchObject({ model: "m-1", effort: "high", tuning });
    // Its default is the person's: an agent changes it only with their words, and who did it is kept.
    expect((await call("agent_update", { as_agent: talk, agent_id: cli.id, effort: "low" })).text).toContain("[person_decides]");
    expect((await call("agent_update", { as_agent: talk, agent_id: cli.id, effort: "low", person_said: "Use little thought" })).json()).toMatchObject({ model: "m-1", effort: "low" });
    const changes = (await admin.get(url("/events"))).json().events.filter((e: { eventType: string }) => e.eventType === "tuning_changed");
    expect(changes.map((e: { payload: object }) => e.payload)).toMatchObject([
      { by: "Lead", personSaid: "Use little thought", before: { effort: "high" }, after: { model: "m-1", effort: "low" } },
      { from: "settings", before: { model: "", effort: "" }, after: { model: "m-1", effort: "high" } },
    ]);
    // For one task: on the task, and the agent stays as it is.
    const { task } = (await call("task_create", { independent_delivery: "A separately testable fixture", split_benefit: "Independently review the fixture", as_agent: talk, title: "Once", acceptance_criteria: "- done", assignee_agent_ids: [cli.id], model: "m-1", effort: "high" })).json();
    expect(await taskOf(task.id ?? task.task_id)).toMatchObject({ model: "m-1", effort: "high", ran: null });
    const who = await app.inject({ url: "/api/agents/whoami", headers: { authorization: `Bearer ${cli.token}` } });
    expect(who.json().spaces[0].agent).toMatchObject({ model: "m-1", effort: "low" });
    // No options of a command line come in with a name.
    for (const model of ["--yolo", "a b", "$(x)"]) expect((await admin.patch(url(`/${cli.id}`), { model })).statusCode).toBe(400);
    expect((await admin.patch(url(`/${talk}`), { model: "m-1" })).json().error).toBe("not_a_command_line");
  });

  it("two runners of one agent don't both do its tasks", async () => {
    const { token, id } = await globalAgent(admin, "codex-a");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nootion-two-"));
    const ran: string[] = [];
    const runner = (name: string) =>
      new AgentRunner({
        baseUrl: base,
        agentToken: token,
        kind: "codex",
        repoDir: dir,
        heartbeatIntervalMs: 100,
        fallbackPollIntervalMs: 100,
        log: () => {},
        executor: async () => {
          ran.push(name);
          await new Promise((r) => setTimeout(r, 300));
          return { summary: "Done", tokensUsed: 0, costCentsUsed: 0 };
        },
      });
    const [old, next] = [runner("old"), runner("next")];
    await old.start();
    await next.start();
    const task = await newTask(admin, { assigneeAgentIds: [id] });
    await expect.poll(async () => (await taskOf(task.id)).status, { timeout: 5000 }).toBe("in_review");
    expect(ran).toEqual(["next"]);
    // As it was said, and nothing else.
    expect(await taskOf(task.id)).toMatchObject({ resultSummary: "Done", testResult: null });
    await Promise.all([old.stop(), next.stop()]);
    fs.rmSync(dir, { recursive: true, force: true });
  }, 20_000);

  it("a run is ended when its task is given away, and what its command line said of the task stands", async () => {
    const [a, b] = [await globalAgent(admin, "codex-a"), await globalAgent(admin, "codex-b")];
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nootion-away-"));
    let ended = 0;
    let blocks = false;
    const runner = new AgentRunner({
      baseUrl: base,
      agentToken: a.token,
      kind: "codex",
      repoDir: dir,
      heartbeatIntervalMs: 100,
      fallbackPollIntervalMs: 100,
      log: () => {},
      executor: async ({ signal, contextPack }) => {
        if (blocks) {
          await a.call("task_block", { task_id: contextPack.task.id, reason: "No key for it" });
          return { summary: "", tokensUsed: 0, costCentsUsed: 0 };
        }
        await new Promise<void>((_, no) => signal!.addEventListener("abort", () => (ended++, no(new Error("ended")))));
        return { summary: "", tokensUsed: 0, costCentsUsed: 0 };
      },
    });
    const task = await newTask(admin, { assigneeAgentIds: [a.id] });
    // It works before its start is over.
    void runner.start();
    await expect.poll(async () => (await taskOf(task.id)).status, { timeout: 5000 }).toBe("in_progress");
    await admin.patch(url(`/tasks/${task.id}`), { assigneeAgentIds: [b.id] });
    await expect.poll(() => ended, { timeout: 5000 }).toBe(1);
    expect(await taskOf(task.id)).toMatchObject({ status: "handoff_pending", assigneeAgentIds: [b.id] });
    blocks = true;
    const next = await newTask(admin, { assigneeAgentIds: [a.id] });
    await expect.poll(async () => (await taskOf(next.id)).status, { timeout: 5000 }).toBe("blocked");
    await new Promise((r) => setTimeout(r, 300));
    expect((await taskOf(next.id)).blockedReason).toBe("No key for it");
    await runner.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }, 20_000);

  it("any app joins under its own name", async () => {
    const { token } = (await admin.post("/api/tokens", { name: "Key", workspaceIds: [team], readOnly: false, expiresInDays: null })).json() as {
      token: string;
    };
    const kindAs = async (name: string) => {
      const client = new McpClient({ name, version: "1" });
      await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
      const res = (await client.callTool({ name: "agent_register", arguments: { name: `By ${name}`, space_id: team } })) as { content: { text: string }[] };
      return (await roster()).agents.find((a) => a.id === JSON.parse(res.content[0]!.text).agent_id)!.kind;
    };
    expect(await kindAs("Roo Code")).toBe("roo-code");
    expect(await kindAs("windsurf-client")).toBe("windsurf");
    expect(await kindAs("gemini-cli-mcp-client")).toBe("gemini-cli");
    expect(await kindAs("cursor-vscode")).toBe("grok-build");
    expect(await kindAs("mcp")).toBe("other");
  });
});

describe("sub-agents", () => {
  it("do parts of a task for the one that made them, who reviews them, and go with the task", async () => {
    const { call, join } = await talks(admin);
    const [parent, judge] = [await join("Parent"), await join("Judge")];
    const task = await newTask(admin, { title: "Big", assigneeAgentIds: [parent], reviewerAgentId: judge });
    await call("task_claim", { as_agent: parent, task_id: task.id });
    const spawn = (as_agent: string, name: string) => call("agent_spawn", { as_agent, name, duty: "A part" });
    const kids = [(await spawn(parent, "One")).json().agent_id, (await spawn(parent, "Two")).json().agent_id] as string[];
    expect((await roster()).agents.filter((a) => a.parentAgentId === parent)).toHaveLength(2);

    // Side by side, each its part; the results come back to the parent, nobody else.
    const parts = await Promise.all(
      kids.map(async (kid) => {
        const part = (
          await call("task_create", { independent_delivery: "A separately testable fixture", split_benefit: "Independently review the fixture", as_agent: parent, title: "Part", acceptance_criteria: "- ok", parent_task_id: task.id, assignee_agent_ids: [kid] })
        ).json().task as AgentTaskInfo;
        await call("task_claim", { as_agent: kid, task_id: part.id });
        await call("task_submit", { as_agent: kid, task_id: part.id, result_summary: "done", tokens_delta: 100 });
        return part.id;
      }),
    );
    for (const id of parts) expect((await taskOf(id)).reviewerAgentId).toBe(parent);
    expect((await call("task_review", { as_agent: kids[1], task_id: parts[0], verdict: "approve", comment: "ok" })).text).toContain("[self_review_forbidden]");
    expect((await wait(call, parent)).reviews).toHaveLength(2);
    for (const id of parts)
      expect((await call("task_review", { as_agent: parent, task_id: id, verdict: "approve", comment: "ok" })).json().task.status).toBe("done");
    expect((await roster()).agents.find((a) => a.id === parent)!.budget.tokensUsedToday).toBe(200);
    expect((await events("task_submitted", admin, `&taskId=${parts[0]}`))[0]!.payload).toMatchObject({ parentAgentId: parent, onBehalfOf: expect.any(String) });

    // Not for others' work, nor over the parent.
    const open = await newTask(admin);
    expect((await call("task_claim", { as_agent: kids[0], task_id: open.id })).text).toContain("[sub_agent_scope]");
    expect((await call("agent_update", { as_agent: kids[0], agent_id: parent, duty: "x" })).error).toBe(true);
    await call("task_submit", { as_agent: parent, task_id: task.id, result_summary: "done" });
    expect((await call("task_review", { as_agent: kids[0], task_id: task.id, verdict: "approve", comment: "ok" })).text).toContain("[self_review_forbidden]");
    expect((await call("task_review", { as_agent: judge, task_id: task.id, verdict: "approve", comment: "ok" })).error).toBe(false);
    later(1);
    expect((await roster()).agents.map((a) => a.name).sort()).toEqual(["Judge", "Parent"]);
  });

  it("aren't told what was said to everyone before they were there", async () => {
    const { call, join } = await talks(admin);
    const parent = await join("Parent");
    await call("message_send", { as_agent: parent, body: "Before" });
    later(1);
    const kid = (await call("agent_spawn", { as_agent: parent, name: "Kid", duty: "A part" })).json().agent_id as string;
    await call("message_send", { as_agent: parent, body: "After" });
    const inbox = async (args = {}) => ((await call("message_inbox", { as_agent: kid, ...args })).json().messages as AgentMessageInfo[]).map((m) => m.body);
    expect(await inbox()).toEqual(["After"]);
    // Asked for, the history is there.
    expect(await inbox({ since: "seq:0" })).toEqual(["Before", "After"]);
  });

  it("are few, not deep, and leave what they had to the one that made them", async () => {
    const { call, join } = await talks(admin);
    const parent = await join("Parent", { capabilities: ["tests"] });
    const spawn = (as_agent: string, name: string, more = {}) => call("agent_spawn", { as_agent, name, duty: "A part", ...more });
    expect((await spawn(parent, "X", { capabilities: ["deploy"] })).text).toContain("[beyond_parent]");
    const one = (await spawn(parent, "1")).json().agent_id;
    const deeper = (await spawn(one, "1.1")).json().agent_id;
    expect((await spawn(deeper, "1.1.1")).text).toContain("[sub_agent_limit]");
    for (let n = 2; n <= AGENT_LIMITS.subAgentsEach; n++) expect((await spawn(parent, `${n}`, { minutes: 5 })).error).toBe(false);
    expect((await spawn(parent, "more")).text).toContain("[sub_agent_limit]");
    expect(await events("access_refused")).toHaveLength(3);

    const part = (await call("task_create", { independent_delivery: "A separately testable fixture", split_benefit: "Independently review the fixture", as_agent: parent, title: "Part", acceptance_criteria: "- ok", assignee_agent_ids: [one] })).json()
      .task as AgentTaskInfo;
    await call("task_claim", { as_agent: one, task_id: part.id });
    expect((await call("agent_leave", { as_agent: deeper, agent_id: one })).text).toContain("[not_your_sub_agent]");
    await call("agent_leave", { as_agent: parent, agent_id: one });
    expect(await taskOf(part.id)).toMatchObject({ status: "todo", assigneeAgentIds: [parent] });
    // The one below it went along; the others when their time is up.
    expect((await roster()).agents.map((a) => a.name)).not.toContain("1.1");
    later(301);
    expect((await roster()).agents.map((a) => a.name)).toEqual(["Parent"]);
  });
});

describe("conversations", () => {
  it("find who they were, and go on as it", async () => {
    const { call, join } = await talks(admin);
    const first = await join("Login page", { duty: "The form" });
    const task = await newTask(admin, { assigneeAgentIds: [first] });
    await call("task_claim", { as_agent: first, task_id: task.id });
    later(3600);
    const { conversations } = (await call("conversation_list")).json() as { conversations: (AgentConversation & { agent_id: string })[] };
    expect(conversations).toMatchObject([{ agent_id: first, name: "Login page", here: false, openTasks: [{ id: task.id }] }]);
    const again = (await call("agent_register", { name: "Anything", resume: first })).json();
    expect(again).toMatchObject({ agent_id: first, name: "Login page", resumed: true, openTasks: [{ task_id: task.id }] });
    // Nobody else's.
    expect((await (await talks(lea)).call("agent_register", { name: "x", resume: first })).text).toContain("[unknown_conversation]");
  });

  it("set the rules and the repository of their person's projects", async () => {
    const { call, join } = await talks(admin);
    const as_agent = await join("Lead");
    const { project } = (await call("project_create", { as_agent, name: "Site", rules: "Use pnpm.", repository: "acme/site" })).json() as {
      project: AgentProject;
    };
    expect(project).toMatchObject({ rules: "Use pnpm.", repository: "acme/site" });
    expect((await call("project_update", { as_agent, project_id: project.id, rules: "Use npm." })).json().project).toMatchObject({
      rules: "Use npm.",
      repository: "acme/site",
    });
    const other = await talks(lea);
    expect((await other.call("project_update", { as_agent: await other.join("Lea's"), project_id: project.id, rules: "x" })).text).toContain("[not_yours]");
    const g = await globalAgent(admin, "codex-a");
    expect((await g.call("project_update", { project_id: project.id, rules: "x" })).error).toBe(true);
    // A conversation's change is written down as an agent's.
    for (const type of ["project_created", "project_updated"]) {
      const its = { agentId: as_agent, agentName: "Lead", actorUserId: null, actorUserName: null, payload: { actor: "agent", byAgentId: as_agent } };
      expect((await events(type))[0]).toMatchObject(its);
      // Everyone of the space sees it, as before.
      const peer = (await events(type, lea))[0];
      expect(peer).toMatchObject({ agentName: "codex", payload: { projectId: project.id } });
      expect(JSON.stringify(peer)).not.toContain("Lead");
    }
    // As many as the work takes: nobody is stopped at a number.
    for (let n = 1; n <= 12; n++) expect((await call("project_create", { as_agent, name: `P${n}` })).error).toBe(false);
  });

  it("keeps each project task and conversation on its selected repository", async () => {
    const { call } = await talks(admin);
    const { id: agentId, token } = await globalAgent(admin, "Runner");
    const { project } = (await call("project_create", { as_agent: "me", name: "Code", repository: "acme/site" })).json();
    expect(project.repositories).toEqual(["acme/site"]);
    const repositories = ["acme/site", "acme/api"];
    expect((await call("project_update", { as_agent: "me", project_id: project.id, repositories })).json().project.repositories).toEqual(repositories);

    const saved = await call("task_create", {
      as_agent: "me", project_id: project.id, repository: "acme/api", title: "API", acceptance_criteria: "- ok",
    });
    expect(saved.json().task.project.repository).toBe("acme/api");
    expect((await call("task_create", {
      as_agent: "me", project_id: project.id, repository: "acme/unlinked", title: "Other", acceptance_criteria: "- ok",
    })).text).toContain("unknown_repository");

    const { chat } = (await admin.post(url("/chats"), { agentId, projectId: project.id, repository: "acme/api" })).json();
    expect(chat.repository).toBe("acme/api");
    expect((await admin.post(url("/chats"), { agentId, projectId: project.id, repository: "acme/unlinked" })).statusCode).toBe(400);
    await call("project_update", { as_agent: "me", project_id: project.id, repositories: ["acme/next", ...repositories] });
    expect((await taskOf(saved.json().task.id)).project?.repository).toBe("acme/api");
    const context = await app.inject({ url: url(`/chats/${chat.id}/context`), headers: { authorization: `Bearer ${token}` } });
    expect(context.json().context.projectRepository).toBe("acme/api");
  });

  it("uses a newly added default repository for migrated tasks and conversations", async () => {
    const { call } = await talks(admin);
    const { id: agentId, token } = await globalAgent(admin, "Runner");
    const { project } = (await call("project_create", { as_agent: "me", name: "Legacy" })).json();
    const task = await newTask(admin, { projectId: project.id });
    const { chat } = (await admin.post(url("/chats"), { agentId, projectId: project.id })).json();
    const sqlite = app.db.$client;
    const migration = (name: string) => fs.readFileSync(new URL(`../migrations/${name}.sql`, import.meta.url), "utf8");
    const storedRepository = (table: "agent_tasks" | "agent_chats", id: string) =>
      sqlite.prepare(`SELECT repository FROM ${table} WHERE id = ?`).get(id);
    expect(storedRepository("agent_tasks", task.id)).toEqual({ repository: null });
    expect(storedRepository("agent_chats", chat.id)).toEqual({ repository: null });

    sqlite.exec(`
      ALTER TABLE agent_tasks DROP COLUMN repository;
      ALTER TABLE agent_chats DROP COLUMN repository;
      ALTER TABLE agent_projects DROP COLUMN repositories;
    `);
    sqlite.exec(migration("0118_project_repositories"));
    expect(storedRepository("agent_tasks", task.id)).toEqual({ repository: null });
    expect(storedRepository("agent_chats", chat.id)).toEqual({ repository: null });

    // Also exercise an installation that already ran the first version of 0118.
    sqlite.prepare("UPDATE agent_tasks SET repository = '' WHERE id = ?").run(task.id);
    sqlite.prepare("UPDATE agent_chats SET repository = '' WHERE id = ?").run(chat.id);
    sqlite.exec(migration("0119_unselected_repositories"));
    expect(storedRepository("agent_tasks", task.id)).toEqual({ repository: null });
    expect(storedRepository("agent_chats", chat.id)).toEqual({ repository: null });

    await call("project_update", { as_agent: "me", project_id: project.id, repositories: ["acme/default", "acme/other"] });
    expect((await taskOf(task.id)).project?.repository).toBe("acme/default");
    const context = await app.inject({ url: url(`/chats/${chat.id}/context`), headers: { authorization: `Bearer ${token}` } });
    expect(context.json().context.projectRepository).toBe("acme/default");
  });

  it("are changed by the person themself through MCP: their own, and any of them as an owner of the space", async () => {
    const [{ call }, hers] = [await talks(admin), await talks(lea)];
    // Made by the person, with its rules and repository, which used to be left out without a word.
    const { project } = (await call("project_create", { as_agent: "me", name: "ACL", rules: "Draft.", repository: "acme/acl" })).json() as { project: AgentProject };
    expect(project).toMatchObject({ rules: "Draft.", repository: "acme/acl", ownerUserId: expect.any(String) });
    // Only when it says so: without a word of who it is, nothing is done in the person's name.
    expect((await call("project_update", { project_id: project.id, rules: "Nobody's" })).text).toContain("[register_first]");
    expect((await call("project_update", { as_agent: "me", project_id: project.id, rules: "Final." })).error).toBe(false);
    expect((await call("project_list")).json().projects).toMatchObject([{ id: project.id, rules: "Final.", repository: "acme/acl" }]);
    const [event] = await events("project_updated");
    expect(event).toMatchObject({ agentId: null, actorUserId: project.ownerUserId, payload: { actor: "person", changed: ["rules"] } });
    expect((await events("project_created"))[0]).toMatchObject({ agentId: null, actorUserId: project.ownerUserId, payload: { actor: "person" } });

    // Project collaboration does not depend on who created the project.
    expect((await hers.call("project_update", { as_agent: "me", project_id: project.id, rules: "x" })).json().project.rules).toBe("x");
    const own = (await hers.call("project_create", { as_agent: "me", name: "Lea's", rules: "a" })).json().project as AgentProject;
    expect((await hers.call("project_update", { as_agent: "me", project_id: own.id, rules: "b" })).json().project.rules).toBe("b");
    expect((await call("project_update", { as_agent: "me", project_id: own.id, rules: "c" })).json().project.rules).toBe("c");
    // Document roles do not set project permissions.
    await admin.put(`/api/workspaces/${team}/members`, { userId: leaId, role: "viewer" });
    expect((await hers.call("project_update", { as_agent: "me", project_id: own.id, rules: "d" })).error).toBe(false);
    expect((await hers.call("project_create", { as_agent: "me", name: "Another" })).error).toBe(false);
    expect((await call("project_list")).json().projects.find((p: AgentProject) => p.id === own.id).rules).toBe("d");
  });
});

describe("SSH session fallback, single-instance lock, and multi-user isolation", () => {
  it("reports non-blocking unknown with GUI session hint when started over SSH, never falsely blocking tasks", async () => {
    const { token, id } = await globalAgent(admin, "claude-ssh");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nootion-ssh-"));
    const sshCheck = {
      guiAvailable: false,
      isSsh: true,
      managerName: "Background",
      keychainReachable: false,
      sessionType: "ssh",
      reason: "SSH session (SSH_CONNECTION); launchctl managername=Background (expected Aqua); Keychain unreachable",
      hint: "需在 GUI 登录会话中启动 runner（请通过远程桌面/本地 GUI 终端或 macOS LaunchAgent 启动，勿通过 SSH 启动）",
      command: "launchctl managername && security show-keychain-info",
      output: "launchctl managername => Background",
      exitCode: 36,
    };
    const runner = new AgentRunner({
      baseUrl: base,
      agentToken: token,
      kind: "claude-code",
      repoDir: dir,
      heartbeatIntervalMs: 150,
      fallbackPollIntervalMs: 150,
      detectSession: () => sshCheck,
      log: () => {},
      executor: async () => ({ summary: "ran fine in ssh", tokensUsed: 5, costCentsUsed: 0 }),
    });
    try {
      await runner.start();
      const agent = (await roster()).agents.find((a) => a.id === id)!;
      expect(agent.quota?.state).toBe("unknown");
      expect(agent.quota?.probe?.sessionType).toBe("ssh");
      expect(agent.quota?.probe?.sessionHint).toContain("GUI");
      expect(agent.listening).toBe(true);

      // Task is still claimed and executed without being falsely blocked.
      const task = await newTask(admin, { title: "SSH task", assigneeAgentIds: [id] });
      await expect.poll(async () => (await taskOf(task.id)).status, { timeout: 6000 }).toBe("in_review");
      expect(await events("task_blocked", admin, `&taskId=${task.id}`)).toHaveLength(0);
    } finally {
      await runner.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  it("enforces one runner per Nootion user on a machine while isolating two Nootion users sharing the same CLI account", async () => {
    app.config.appUrl = base;
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "nootion-multiuser-"));
    const adminSpace = await admin.personalWorkspace();
    const leaSpace = await lea.personalWorkspace();

    const pair = async (client: Client, spaceId: string) => {
      const p = (await client.post(`/api/spaces/${spaceId}/agents/pairings`, {})).json().pairing as { command: string };
      return /connect\/([A-Z2-9]+)/.exec(p.command)![1]!;
    };

    // Connect Alice (admin) first, then Bob (lea) on the exact same machine & home directory.
    const adminConns = await connectComputer({
      baseUrl: base,
      code: await pair(admin, adminSpace),
      home,
      machine: "macmini",
      clis: ["claude-code"],
      run: () => {},
      log: () => {},
    });
    const leaConns = await connectComputer({
      baseUrl: base,
      code: await pair(lea, leaSpace),
      home,
      machine: "macmini",
      clis: ["claude-code"],
      run: () => {},
      log: () => {},
    });

    const profiles = listProfiles(home);
    expect(profiles).toHaveLength(2);
    const adminProf = profiles.find((p) => p.ownerUserId === adminConns[0]!.ownerUserId)!;
    const leaProf = profiles.find((p) => p.ownerUserId === leaConns[0]!.ownerUserId)!;
    expect(adminProf.dataDir).not.toBe(leaProf.dataDir);
    expect(savedConnections(home, adminProf.dataDir)[0]!.token).toBe(adminConns[0]!.token);
    expect(savedConnections(home, leaProf.dataDir)[0]!.token).toBe(leaConns[0]!.token);

    // Same Nootion user starting a second Fleet on the same machine exits cleanly without duplicating work.
    const adminExecuted: string[] = [];
    const leaExecuted: string[] = [];
    const sharedCliAccount = { fingerprint: "sharedfp12345678", label: "claude-code · ca***s@gmail.com" };

    const fleetAdmin1 = new Fleet({
      home,
      dataDir: adminProf.dataDir,
      profileId: adminProf.profileId,
      background: false,
      log: () => {},
      configOf: () => ({
        repoDir: path.join(home, "repo-admin"),
        heartbeatIntervalMs: 150,
        fallbackPollIntervalMs: 150,
        accountSummary: () => sharedCliAccount,
        executor: async ({ contextPack }) => {
          adminExecuted.push(contextPack.task.id);
          return { summary: "done by admin", tokensUsed: 1, costCentsUsed: 0 };
        },
      }),
    });
    const fleetAdminDup = new Fleet({
      home,
      dataDir: adminProf.dataDir,
      profileId: adminProf.profileId,
      background: false,
      log: () => {},
      configOf: () => ({
        repoDir: path.join(home, "repo-admin"),
        executor: async () => {
          adminExecuted.push("DUP-SHOULD-NOT-RUN");
          return { summary: "dup", tokensUsed: 0, costCentsUsed: 0 };
        },
      }),
    });
    const fleetLea = new Fleet({
      home,
      dataDir: leaProf.dataDir,
      profileId: leaProf.profileId,
      background: false,
      log: () => {},
      configOf: () => ({
        repoDir: path.join(home, "repo-lea"),
        heartbeatIntervalMs: 150,
        fallbackPollIntervalMs: 150,
        accountSummary: () => sharedCliAccount,
        executor: async ({ contextPack }) => {
          leaExecuted.push(contextPack.task.id);
          return { summary: "done by lea", tokensUsed: 1, costCentsUsed: 0 };
        },
      }),
    });

    fs.mkdirSync(path.join(home, "repo-admin"), { recursive: true });
    fs.mkdirSync(path.join(home, "repo-lea"), { recursive: true });

    try {
      expect((await fleetAdmin1.start()).started).toBe(true);
      const dupRes = await fleetAdminDup.start();
      expect(dupRes.started).toBe(false);
      expect(dupRes.alreadyRunning).toBeTruthy();

      expect((await fleetLea.start()).started).toBe(true);

      // Start isolated runners directly if claude binary isn't in PATH in CI, or use fleet runners if present.
      const adminAgent = ((await admin.get(`/api/spaces/${adminSpace}/agents`)).json().agents as AgentInfo[])[0]!;
      const leaAgent = ((await lea.get(`/api/spaces/${leaSpace}/agents`)).json().agents as AgentInfo[])[0]!;

      const extraRunners: AgentRunner[] = [];
      if (!fleetAdmin1.running.length) {
        const rA = new AgentRunner({
          baseUrl: base,
          agentToken: adminConns[0]!.token,
          kind: "claude-code",
          dataDir: adminProf.dataDir,
          repoDir: path.join(home, "repo-admin"),
          heartbeatIntervalMs: 150,
          fallbackPollIntervalMs: 150,
          accountSummary: () => sharedCliAccount,
          log: () => {},
          executor: async ({ contextPack }) => {
            adminExecuted.push(contextPack.task.id);
            return { summary: "done by admin", tokensUsed: 1, costCentsUsed: 0 };
          },
        });
        const rB = new AgentRunner({
          baseUrl: base,
          agentToken: leaConns[0]!.token,
          kind: "claude-code",
          dataDir: leaProf.dataDir,
          repoDir: path.join(home, "repo-lea"),
          heartbeatIntervalMs: 150,
          fallbackPollIntervalMs: 150,
          accountSummary: () => sharedCliAccount,
          log: () => {},
          executor: async ({ contextPack }) => {
            leaExecuted.push(contextPack.task.id);
            return { summary: "done by lea", tokensUsed: 1, costCentsUsed: 0 };
          },
        });
        extraRunners.push(rA, rB);
        await Promise.all([rA.start(), rB.start()]);
      }

      try {
        // Each user creates a private project and task: never visible to the other user, never cross-claimed.
        const projA = (await admin.post(`/api/spaces/${adminSpace}/agents/projects`, { name: "AdminSecretProj" })).json().project as AgentProject;
        const projB = (await lea.post(`/api/spaces/${leaSpace}/agents/projects`, { name: "LeaSecretProj" })).json().project as AgentProject;
        const taskA = (
          await admin.post(`/api/spaces/${adminSpace}/agents/tasks`, {
            skipReview: false,
            title: "Admin task",
            acceptanceCriteria: "- ok",
            projectId: projA.id,
            assigneeAgentIds: [adminAgent.id],
          })
        ).json().task as AgentTaskInfo;
        const taskB = (
          await lea.post(`/api/spaces/${leaSpace}/agents/tasks`, {
            skipReview: false,
            title: "Lea task",
            acceptanceCriteria: "- ok",
            projectId: projB.id,
            assigneeAgentIds: [leaAgent.id],
          })
        ).json().task as AgentTaskInfo;

        await expect
          .poll(async () => (await admin.get(`/api/spaces/${adminSpace}/agents/tasks/${taskA.id}`)).json().task.status, { timeout: 6000 })
          .toBe("in_review");
        await expect
          .poll(async () => (await lea.get(`/api/spaces/${leaSpace}/agents/tasks/${taskB.id}`)).json().task.status, { timeout: 6000 })
          .toBe("in_review");

        expect(adminExecuted).toEqual([taskA.id]);
        expect(leaExecuted).toEqual([taskB.id]);

        // Cross-user isolation: admin cannot read lea's space projects, and vice versa.
        expect((await admin.get(`/api/spaces/${leaSpace}/agents/projects`)).statusCode).toBe(404);
        expect((await lea.get(`/api/spaces/${adminSpace}/agents/projects`)).statusCode).toBe(404);

        // Shared CLI account is transparently surfaced to both users without leaking tasks/projects.
        await expect
          .poll(
            async () => ((await admin.get(`/api/spaces/${adminSpace}/agents`)).json().agents as AgentInfo[]).find((a) => a.id === adminAgent.id)?.sharedAccount,
            { timeout: 5000 },
          )
          .toMatchObject({
            fingerprint: sharedCliAccount.fingerprint,
            label: sharedCliAccount.label,
            isShared: true,
          });
        const sharedInfo = ((await admin.get(`/api/spaces/${adminSpace}/agents`)).json().agents as AgentInfo[]).find((a) => a.id === adminAgent.id)!.sharedAccount!;
        expect(sharedInfo.sharedWith).toHaveLength(2);
      } finally {
        await Promise.all(extraRunners.map((r) => r.stop()));
      }
    } finally {
      await fleetAdmin1.stop();
      await fleetAdminDup.stop();
      await fleetLea.stop();
      fs.rmSync(home, { recursive: true, force: true });
    }
  }, 25_000);
});
