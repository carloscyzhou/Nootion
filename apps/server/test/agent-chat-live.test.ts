import { execFileSync } from "node:child_process";
import fs from "node:fs";
import type { ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AgentRunner, QuotaError, type AgentAnswerer } from "@nootion/agent-runner";
import {
  isAgentExcludedByRules,
  longLeft,
  selectAutoHandoff,
  type AgentChatInfo,
  type AgentInfo,
  type AgentMessageInfo,
  type AgentUsage,
  type AutoHandoffAgent,
} from "@nootion/shared";
import { eq } from "drizzle-orm";
import { agentMessages, users } from "../src/db/schema.js";
import { makeApp, setupAdmin, type Client } from "./helpers.js";

vi.setConfig({ testTimeout: 20_000 });
let app: FastifyInstance;
let admin: Client;
let space: string;
let repoDir: string;
let runner: AgentRunner | null = null;

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const url = (rest: string) => `/api/spaces/${space}/agents${rest}`;

beforeEach(async () => {
  app = await makeApp();
  admin = await setupAdmin(app);
  space = (await admin.post("/api/workspaces", { name: "Team" })).json().workspace.id;
  repoDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nootion-chat-")));
  execFileSync("git", ["init", "-q"], { cwd: repoDir });
});
afterEach(async () => {
  await runner?.stop();
  runner = null;
  app.server.closeAllConnections();
  await app.close();
  fs.rmSync(repoDir, { recursive: true, force: true });
});

/**
 * Starts a runner and opens one conversation.
 * @param answerer Simulated CLI answers, or null when the test talks without a runner.
 */
async function begin(answerer: AgentAnswerer | null) {
  const { token, agent } = (await admin.post(url("/tokens"), { name: "claude", kind: "claude-code" })).json() as { token: string; agent: AgentInfo };
  const baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
  if (answerer) runner = new AgentRunner({ baseUrl, agentToken: token, kind: "claude-code", repoDir, dataDir: repoDir, answerer, autoReview: false, disableQuotaProbe: true, fallbackPollIntervalMs: 200, log: () => {} });
  await runner?.start();
  const chat = (await admin.post(url("/chats"), { agentId: agent.id })).json().chat as AgentChatInfo;
  const say = async (body: string, more: object = {}) => (await admin.post(url(`/chats/${chat.id}/messages`), { body, ...more })).json().message as AgentMessageInfo;
  const read = async () => (await admin.get(url(`/chats/${chat.id}`))).json() as { chat: AgentChatInfo; messages: AgentMessageInfo[]; usageBy: AgentUsage[] };
  const me = async () => ((await admin.get(url(""))).json().agents as AgentInfo[]).find((a) => a.id === agent.id)!;
  return { token, agent, chat, say, read, me, baseUrl };
}

/**
 * Records live `agents` events the open page uses to refetch chat titles.
 * @param userId Signed-in person who owns the conversations.
 */
function liveTab(userId: string) {
  const got: { type: string; workspaceId?: string }[] = [];
  const res = { write: (chunk: string) => void got.push(JSON.parse(chunk.replace(/^data: /, ""))), end() {} } as unknown as ServerResponse;
  app.liveEvents.connect(userId, res);
  return got;
}

/**
 * Calls one MCP tool and parses the JSON text it returns.
 * @param client Connected MCP client.
 * @param name Tool name.
 * @param args Tool arguments.
 */
async function callMcp(client: McpClient, name: string, args: Record<string, unknown> = {}) {
  const res = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
  const text = res.content[0]?.text ?? "";
  return { error: res.isError ?? false, json: () => JSON.parse(text) as Record<string, unknown> };
}
const soon = <T>(check: () => Promise<T>) => vi.waitFor(check, { timeout: 8000, interval: 50 });
const result = (text: string) => ({ text, tokensUsed: 0, costCentsUsed: 0 });
const naming = (prompt = "") => prompt.includes("Name the conversation");

it("lists archived chats separately and restores the same conversation", async () => {
  const { chat } = await begin(null);
  const list = async (suffix = "") => (await admin.get(url("/chats" + suffix))).json().chats.map((c: AgentChatInfo) => c.id);
  await admin.patch(url("/chats/" + chat.id), { archived: true });
  expect(await list()).not.toContain(chat.id);
  expect(await list("/archived")).toContain(chat.id);
  await admin.patch(url("/chats/" + chat.id), { archived: false });
  expect(await list("/archived")).not.toContain(chat.id);
  expect(await list()).toContain(chat.id);
});

it("lists archived chats with project names and restores or deletes them in a batch, without crossing people", async () => {
  const { chat, agent } = await begin(null);
  const projectId = (await admin.post(url("/projects"), { name: "App" })).json().project.id as string;
  const inProject = (await admin.post(url("/chats"), { agentId: agent.id, projectId, title: "In App" })).json().chat as AgentChatInfo;
  await admin.patch(url("/chats/" + chat.id), { archived: true });
  await admin.patch(url("/chats/" + inProject.id), { archived: true });
  const listed = (await admin.get(url("/chats/archived"))).json().chats as { id: string; projectId: string | null; projectName: string | null }[];
  expect(listed).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: chat.id, projectId: null, projectName: null }),
      expect.objectContaining({ id: inProject.id, projectId, projectName: "App" }),
    ]),
  );
  expect((await admin.post(url("/chats/archived/unarchive"), { ids: [chat.id, inProject.id] })).statusCode).toBe(200);
  expect((await admin.get(url("/chats/archived"))).json().chats).toEqual([]);
  await admin.patch(url("/chats/" + chat.id), { archived: true });
  await admin.patch(url("/chats/" + inProject.id), { archived: true });
  expect((await admin.post(url("/chats/archived/delete"), { ids: [chat.id] })).statusCode).toBe(200);
  expect((await admin.get(url("/chats/" + chat.id))).statusCode).toBe(404);
  expect((await admin.get(url("/chats/archived"))).json().chats.map((c: { id: string }) => c.id)).toEqual([inProject.id]);
});

it("opens an archived chat with all that was said, and deletes it for good, by its owner only", async () => {
  const { chat, say, read, token } = await begin(null);
  await say("Keep this");
  await admin.patch(url("/chats/" + chat.id), { archived: true });
  expect((await admin.get(url("/chats/archived"))).json().chats).toMatchObject([{ id: chat.id, spaceId: space, archived: true }]);
  const shown = await read();
  expect(shown.chat.archived).toBe(true);
  expect(shown.messages.map((m) => m.body)).toEqual(["Keep this"]);
  const byAgent = await app.inject({ method: "DELETE", url: url(`/chats/${chat.id}`), headers: { authorization: `Bearer ${token}` } });
  expect(byAgent.statusCode).toBeGreaterThanOrEqual(400);
  expect((await admin.delete(url(`/chats/${chat.id}`))).statusCode).toBe(200);
  expect((await admin.get(url(`/chats/${chat.id}`))).statusCode).toBe(404);
  expect((await admin.get(url("/chats/archived"))).json().chats).toEqual([]);
  expect(app.db.select().from(agentMessages).where(eq(agentMessages.threadId, `chat:${chat.id}`)).all()).toEqual([]);
  expect((await admin.delete(url(`/chats/${chat.id}`))).statusCode).toBe(404);
});

it("gives the activity of all projects, with what belongs to none", async () => {
  const projectId = (await admin.post(url("/projects"), { name: "App" })).json().project.id as string;
  await begin(null);
  for (const path of ["/messages/talks?limit=50", "/messages/thread?limit=100&withTasks=1", "/events?limit=200"]) {
    for (const project of ["", "&project="]) expect((await admin.get(url(path + project))).statusCode, path + project).toBe(200);
  }
  const types = async (more = "") => (await admin.get(url(`/events?limit=200${more}`))).json().events.map((e: { eventType: string }) => e.eventType);
  expect(await types()).toContain("token_created");
  expect(await types(`&project=${projectId}`)).not.toContain("token_created");
});

it("shows a picture on the agent's computer in the answer, and names the conversation, unless a person did", async () => {
  fs.writeFileSync(path.join(repoDir, "fig 1.png"), PNG);
  const { chat, say, read } = await begin(async ({ prompt }) => result(naming(prompt) ? "「动机图与总览图」" : `图好了：\n![图1](${repoDir}/fig 1.png)\n\`![x](${repoDir}/fig 1.png)\``));
  await say("帮我画两张图，一张动机图一张总览图，放在论文里");
  const answer = await soon(async () => {
    const found = (await read()).messages.find((m) => m.fromType === "agent");
    expect(found).toBeTruthy();
    return found!;
  });
  expect(answer.files).toHaveLength(1);
  expect(answer.body).toContain(`![图1](${answer.files[0]!.url})`);
  // In code it is no picture.
  expect(answer.body).toContain(`\`![x](${repoDir}/fig 1.png)\``);
  expect((await admin.get(answer.files[0]!.url)).statusCode).toBe(200);
  expect(fs.existsSync(path.join(repoDir, "fig 1.png"))).toBe(true);
  await soon(async () => expect((await read()).chat.title).toBe("动机图与总览图"));
  expect(((await admin.get(url("/chats"))).json().chats as AgentChatInfo[]).find((c) => c.id === chat.id)?.title).toBe("动机图与总览图");

  await admin.patch(url(`/chats/${chat.id}`), { title: "Mine" });
  await say("再来一次");
  await soon(async () => expect((await read()).messages.filter((m) => m.fromType === "agent")).toHaveLength(2));
  expect((await read()).chat.title).toBe("Mine");
});

it("auto-names space and project chats after the first reply, notifies the page, and lets MCP read the title", async () => {
  const named = "动机图与总览图";
  const projectId = (await admin.post(url("/projects"), { name: "Paper" })).json().project.id as string;
  const { agent, chat: spaceChat, baseUrl } = await begin(async ({ prompt }) => result(naming(prompt) ? named : "图好了"));
  const projectChat = (await admin.post(url("/chats"), { agentId: agent.id, projectId })).json().chat as AgentChatInfo;
  const notes: string[] = [];
  const notify = app.liveEvents.notifyAgentsChanged.bind(app.liveEvents);
  app.liveEvents.notifyAgentsChanged = (workspaceId: string) => {
    notes.push(workspaceId);
    notify(workspaceId);
  };
  const tab = liveTab(await admin.id());
  const mcpToken = (await admin.post("/api/tokens", { name: "mcp", workspaceIds: [space], readOnly: false, expiresInDays: null })).json().token as string;
  const mcp = new McpClient({ name: "chat-title-mcp", version: "1.0.0" });
  await mcp.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), { requestInit: { headers: { authorization: `Bearer ${mcpToken}` } } }));

  /**
   * Sends the first message, waits until the reply is done and the generated title is stored, then reads it back.
   * @param chat Conversation under test.
   * @param asked First person message.
   */
  const namedAfterReply = async (chat: AgentChatInfo, asked: string) => {
    const read = async () => (await admin.get(url(`/chats/${chat.id}`))).json() as { chat: AgentChatInfo; messages: AgentMessageInfo[] };
    const notesBefore = notes.length;
    await admin.post(url(`/chats/${chat.id}/messages`), { body: asked });
    await soon(async () => {
      const shown = await read();
      expect(shown.messages.some((m) => m.fromType === "agent")).toBe(true);
      expect(shown.chat.waiting).toBe(false);
      expect(shown.chat.title).toBe(named);
    });
    expect(notes.length).toBeGreaterThan(notesBefore);
    app.liveEvents.flush();
    expect(tab).toContainEqual({ type: "agents", workspaceId: space });
    expect((await read()).chat.title).toBe(named);
    expect(((await admin.get(url("/chats"))).json().chats as AgentChatInfo[]).find((c) => c.id === chat.id)?.title).toBe(named);
    const listed = (await admin.get(url(`/chats/query${chat.projectId ? `?projectId=${chat.projectId}` : ""}`))).json().chats as AgentChatInfo[];
    expect(listed.find((c) => c.id === chat.id)?.title).toBe(named);
    expect(((await admin.get(url(`/chats/${chat.id}/messages?ref=summary`))).json() as { chat: AgentChatInfo }).chat.title).toBe(named);
    const mcpList = callMcp(mcp, "chat_list", chat.projectId ? { project_id: chat.projectId, space_id: space } : { space_id: space });
    expect((await mcpList).error).toBe(false);
    expect(((await mcpList).json().chats as AgentChatInfo[]).find((c) => c.id === chat.id)?.title).toBe(named);
    const mcpRead = await callMcp(mcp, "chat_read", { chat_id: chat.id, space_id: space, ref: "summary" });
    expect(mcpRead.error).toBe(false);
    expect((mcpRead.json().chat as AgentChatInfo).title).toBe(named);
  };

  try {
    await namedAfterReply(spaceChat, "帮我画一张动机图");
    await namedAfterReply(projectChat, "项目里也画一张动机图");
  } finally {
    await mcp.close();
  }
});

it("hides queued bodies from agent history even by ID while the person can still see them", async () => {
  const { chat, say, read, token } = await begin(null);
  await say("first");
  const queued = await say("waits");
  const path = url(`/chats/${chat.id}/messages`);
  for (const suffix of ["", "?ref=recent", `?ref=messages&messageIds=${queued.id}`]) {
    const page = (await app.inject({ method: "GET", url: path + suffix, headers: { authorization: `Bearer ${token}` } })).json();
    expect(page.messages, JSON.stringify(page)).toBeDefined();
    expect(page.messages.map((m: { id: string }) => m.id)).not.toContain(queued.id);
  }
  expect((await read()).messages.map((m) => m.id)).toContain(queued.id);
});

it("answers one after the other, or stops at once for a message that interrupts; meanwhile the agent is in conversation", async () => {
  const asked: string[] = [];
  let release = () => {};
  const { chat, say, read, me } = await begin(async ({ prompt, signal, onProgress }) => {
    if (naming(prompt)) return result("名字");
    onProgress?.({ tokens: 9, inputTokens: 7, outputTokens: 2, model: "claude-opus-5-6" });
    const turn = prompt!.split("## Current turn (address every request below)").at(-1) ?? prompt!;
    const last = ["slow one", "waits", "stop that"].filter((x) => turn.includes(x)).at(-1)!;
    if (last === "stop that") expect(prompt).not.toContain("waits");
    asked.push(last);
    if (last === "slow one") {
      await new Promise<void>((_done, fail) => {
        if (signal?.aborted) fail(new Error("aborted"));
        else signal?.addEventListener("abort", () => fail(new Error("aborted")), { once: true });
      });
    }
    if (last === "stop that") await new Promise<void>((done) => { release = done; });
    return result(`did: ${last}`);
  });
  const slow = await say("slow one");
  await soon(async () => {
    expect(asked).toEqual(["slow one"]);
    const now = await me();
    expect(now).toMatchObject({ status: "busy", runningTaskIds: [`chat:${chat.id}`] });
    expect(asked).toEqual(["slow one"]);
  });
  await say("waits");
  expect((await read()).chat.waiting).toBe(true);
  expect(asked).toEqual(["slow one"]);

  const last = await say("stop that", { mode: "interrupt" });
  expect(last.interrupt).toBe(true);
  expect(last.interruptAfterSeq).toBe(slow.seq);
  await soon(async () => expect(asked).toEqual(["slow one", "stop that"]));
  release();
  await soon(async () => expect((await read()).chat.waiting).toBe(false));
  const answers = (await read()).messages.filter((m) => m.fromType === "agent");
  // The interrupt is answered first; the queued message stays and is answered after.
  expect(answers.map((m) => [m.replyToId, m.body])).toEqual([
    [last.id, "did: stop that"],
    [expect.any(String), "did: waits"],
  ]);
  expect(answers.some((m) => m.replyToId === slow.id)).toBe(false);
  await soon(async () => expect(await me()).toMatchObject({ status: "online", runningTaskIds: [] }));
  // What the stopped one took counts too.
  expect((await admin.get(url(`/chats/${chat.id}`))).json().usageBy).toContainEqual(expect.objectContaining({ model: "claude-opus-5-6", inputTokens: 7, outputTokens: 2, totalTokens: 9 }));
});

it("lists the workspace for a person; an agent only names its own conversation", async () => {
  const { token, chat } = await begin(null);
  const other = (await admin.post(url("/tokens"), { name: "other", kind: "codex" })).json().token as string;
  const as = (bearer: string, payload: object) => app.inject({ method: "PATCH", url: url(`/chats/${chat.id}`), headers: { authorization: `Bearer ${bearer}` }, payload });
  expect((await as(token, { title: "A name" })).statusCode).toBe(200);
  expect((await as(token, { archived: true })).statusCode).toBe(400);
  expect((await as(other, { title: "Not mine" })).statusCode).toBeGreaterThanOrEqual(400);
  const tree = await admin.get(url(`/chats/${chat.id}/tree`));
  expect(tree.statusCode).toBe(200);
  expect(tree.json()).toMatchObject({ files: expect.any(Array), truncated: false });
  expect((await app.inject({ method: "GET", url: url(`/chats/${chat.id}/tree`) })).statusCode).toBe(401);
});

it("lets the agent its person talks with steer and hand on any task of theirs, only during that chat, and not review it", async () => {
  const make = async (name: string) => (await admin.post(url("/tokens"), { name, kind: "antigravity" })).json() as { token: string; agent: AgentInfo };
  const [giver, wzx, zxt] = [await make("giver"), await make("wzx"), await make("zxt")];
  const { token, chat, say } = await begin(null);
  const as = (bearer: string, method: "POST" | "PATCH", path: string, payload: object = {}) =>
    app.inject({ method, url: path.startsWith("/api") ? path : url(path), headers: { authorization: `Bearer ${bearer}` }, payload });
  const beat = (running: string[]) => as(token, "POST", "/api/agents/heartbeat", { status: "busy", runningTaskIds: running });
  for (const a of [giver, wzx, zxt]) await as(a.token, "POST", "/api/agents/heartbeat", { status: "idle" });

  const given = async () => (await as(giver.token, "POST", "/tasks", { independentDelivery: "A separately testable fixture", splitBenefit: "Independently review the fixture", title: "T", acceptanceCriteria: "- ok", assigneeAgentIds: [wzx.agent.id] })).json().task as { id: string };
  const task = await given();
  await as(wzx.token, "POST", `/tasks/${task.id}/claim`);
  await as(wzx.token, "POST", `/tasks/${task.id}/block`, { reason: "Quota exhausted", waitsFor: "quota" });
  const reassign = () => as(token, "PATCH", `/tasks/${task.id}`, { assigneeAgentIds: [zxt.agent.id] });

  // Not in a chat, nor by only saying so.
  expect((await reassign()).statusCode).toBe(403);
  await beat([`chat:${chat.id}`]);
  expect((await reassign()).statusCode).toBe(403);

  await say("Give it to zxt");
  await beat([`chat:${chat.id}`]);
  const moved = await reassign();
  expect(moved.statusCode, moved.body).toBe(200);
  expect(moved.json().task).toMatchObject({ status: "handoff_pending", pendingHandoffToAgentId: zxt.agent.id });
  for (const step of ["pause", "resume"]) expect((await as(token, "POST", `/tasks/${task.id}/${step}`)).statusCode, step).toBe(200);
  expect((await as(token, "PATCH", `/tasks/${task.id}`, { status: "done" })).statusCode).toBe(403);
  expect((await as(token, "PATCH", `/tasks/${task.id}`, { status: "cancelled" })).statusCode).toBe(200);

  const other = await given();
  await as(wzx.token, "POST", `/tasks/${other.id}/claim`);
  await as(wzx.token, "POST", `/tasks/${other.id}/submit`, { resultSummary: "done" });
  expect((await as(token, "POST", `/tasks/${other.id}/review`, { verdict: "approve", comment: "ok" })).json()).toMatchObject({ error: "reviewer_required" });
});

it("automatically wakes the live chat runner to summarize when a dispatched task reaches done", async () => {
  const worker = (await admin.post(url("/tokens"), { name: "worker", kind: "antigravity" })).json() as { token: string; agent: AgentInfo };
  await app.inject({ method: "POST", url: "/api/agents/heartbeat", headers: { authorization: `Bearer ${worker.token}` }, payload: { status: "idle" } });

  let replies = 0;
  const { say, read } = await begin(async ({ prompt }) => {
    if (naming(prompt)) return result("自动总结");
    replies++;
    if (replies === 1) {
      return result('已派给 worker。\n```json\n{"tasks":[{"title":"Build widget","description":"Do it","acceptance":"- [ ] Done","independentDelivery":"A built widget","splitBenefit":"Can review the widget separately","agents":["worker"],"why":"available"}]}\n```');
    }
    return result("最终总结：Build widget 已完成，下一步可以部署验证。");
  });

  await say("请帮我做 Build widget");
  await soon(async () => expect((await read()).chat.waiting).toBe(false));
  const tasks = (await admin.get(url("/tasks"))).json().tasks as { id: string; title: string }[];
  const dispatched = tasks.find((t) => t.title === "Build widget")!;
  expect(dispatched).toBeTruthy();

  await app.inject({ method: "POST", url: url(`/tasks/${dispatched.id}/claim`), headers: { authorization: `Bearer ${worker.token}` }, payload: {} });
  await app.inject({
    method: "POST",
    url: url(`/tasks/${dispatched.id}/submit`),
    headers: { authorization: `Bearer ${worker.token}` },
    payload: { resultSummary: "Widget implemented", skipReview: true },
  });
  await admin.patch(url(`/tasks/${dispatched.id}`), { status: "done" });

  await soon(async () => {
    const state = await read();
    expect(state.chat.waiting).toBe(false);
    expect(state.messages.some((m) => m.fromType === "agent" && m.body.includes("最终总结：Build widget 已完成"))).toBe(true);
  });
});

it("streams live thinking/tool activity with replyToId and persists it onto the final reply", async () => {
  let release = () => {};
  const { chat, say, read } = await begin(async ({ prompt, onActivity }) => {
    if (naming(prompt)) return result("思考过程");
    onActivity?.({ id: "said-1", name: "Thinking", what: "Inspecting chat pipeline", status: "success", output: "Inspecting chat pipeline" });
    onActivity?.({ id: "tool-1", name: "Read", what: "ChatView.tsx", status: "running" });
    await new Promise<void>((done) => {
      release = done;
    });
    onActivity?.({ id: "tool-1", name: "Read", what: "ChatView.tsx", status: "success", output: "ok" });
    onActivity?.({ id: "said-2", name: "Thinking", what: "Verifying the render", status: "success", output: "Verifying the render" });
    onActivity?.({ id: "tool-2", name: "Read", what: "ToolLog.tsx", status: "success" });
    return result("检查完毕");
  });

  const asked = await say("帮我看下对话链路");
  await soon(async () => {
    const state = (await admin.get(url(`/chats/${chat.id}`))).json() as {
      chat: AgentChatInfo;
      liveActivity: { replyToId?: string; tools: { name: string; what: string }[] } | null;
    };
    expect(state.chat.waiting).toBe(true);
    expect(state.liveActivity?.replyToId).toBe(asked.id);
    expect(state.liveActivity?.tools.map((t) => [t.name, t.what])).toEqual([
      ["Thinking", "Inspecting chat pipeline"], ["Read", "ChatView.tsx"],
    ]);
  });

  release();
  await soon(async () => {
    const state = await read();
    expect(state.chat.waiting).toBe(false);
    const reply = state.messages.find((m) => m.fromType === "agent" && m.replyToId === asked.id);
    expect(reply?.body).toBe("检查完毕");
    expect(reply?.activity?.map((t) => [t.name, t.what, t.status])).toEqual([
      ["Thinking", "Inspecting chat pipeline", "success"], ["Read", "ChatView.tsx", "success"],
      ["Thinking", "Verifying the render", "success"], ["Read", "ToolLog.tsx", "success"],
    ]);
  });
});

it("retains a multi-batch conversation trace on the finished reply and through MCP", async () => {
  const { chat, say, read, baseUrl } = await begin(async ({ prompt, onActivity }) => {
    if (naming(prompt)) return result("完整对话记录");
    onActivity?.({ id: "said-first", name: "Thinking", what: "First public thought" });
    for (let i = 0; i < 205; i++) onActivity?.({ id: `tool-${i}`, name: "Read", what: `file-${i}`, status: "running" });
    onActivity?.({ id: "tool-0", name: "Read", what: "file-0", status: "success" });
    onActivity?.({ id: "said-last", name: "Thinking", what: "Last public thought" });
    return result("检查完毕");
  });
  const asked = await say("保留完整记录");
  const reply = await soon(async () => {
    const state = await read();
    expect(state.chat.waiting).toBe(false);
    const message = state.messages.find((m) => m.replyToId === asked.id);
    expect(message?.activity).toHaveLength(207);
    return message!;
  });
  expect(reply.activity?.slice(0, 2)).toMatchObject([{ id: "said-first" }, { id: "tool-0", status: "success" }]);
  expect(reply.activity?.at(-1)?.id).toBe("said-last");
  const client = new McpClient({ name: "chat-trace", version: "1.0.0" });
  const mcpToken = (await admin.post("/api/tokens", { name: "mcp", workspaceIds: [space], readOnly: false, expiresInDays: null })).json().token as string;
  await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", baseUrl), {
    requestInit: { headers: { authorization: `Bearer ${mcpToken}` } },
  }));
  try {
    const mcp = await callMcp(client, "chat_read", { chat_id: chat.id, space_id: space, ref: "messages", message_ids: [reply.id] });
    expect(mcp.error).toBe(false);
    const messages = mcp.json().messages as AgentMessageInfo[];
    expect(messages[0]?.activity).toHaveLength(207);
  } finally {
    await client.close();
  }
});

it("defaults to asking, persists the owner's decision mode, and tells the runner and MCP", async () => {
  const prompts: string[] = [];
  const { chat, say, read, baseUrl } = await begin(async ({ prompt }) => {
    if (naming(prompt)) return result("协作决策方式");
    prompts.push(prompt ?? "");
    return result("已收到");
  });
  expect((await read()).chat.decisionMode).toBe("ask");
  await say("First question");
  await soon(async () => expect((await read()).chat.waiting).toBe(false));
  expect(prompts[0]).toContain("ask the person before acting");
  const changed = await admin.patch(url(`/chats/${chat.id}`), { decisionMode: "autonomous" });
  expect(changed.statusCode).toBe(200);
  expect((await read()).chat.decisionMode).toBe("autonomous");
  await say("Next question");
  await soon(async () => expect((await read()).chat.waiting).toBe(false));
  expect(prompts[1]).toContain("make reasonable choices");
  const client = new McpClient({ name: "chat-decision-mode", version: "1.0.0" });
  const mcpToken = (await admin.post("/api/tokens", { name: "mcp", workspaceIds: [space], readOnly: true, expiresInDays: null })).json().token as string;
  await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", baseUrl), { requestInit: { headers: { authorization: `Bearer ${mcpToken}` } } }));
  try {
    const mcp = await callMcp(client, "chat_read", { chat_id: chat.id, space_id: space, ref: "summary" });
    expect(mcp.error).toBe(false);
    expect(mcp.json().chat).toMatchObject({ decisionMode: "autonomous" });
  } finally {
    await client.close();
  }
});

it("keeps consecutive turns' thinking and tools on the message they belong to, live and after reload", async () => {
  const gates: Array<() => void> = [];
  const { chat, say } = await begin(async ({ prompt, onActivity }) => {
    if (naming(prompt)) return result("连续思考");
    const turn = prompt!.split("## Current turn (address every request below)").at(-1) ?? prompt!;
    const which = turn.includes("second ask") ? "second" : "first";
    onActivity?.({ id: `think-${which}`, name: "Thinking", what: `${which} thought`, status: "running", output: `${which} thought` });
    onActivity?.({ id: `tool-${which}`, name: "Read", what: `${which}.ts`, status: "running" });
    await new Promise<void>((done) => gates.push(done));
    onActivity?.({ id: `tool-${which}`, name: "Read", what: `${which}.ts`, status: "success", output: "ok" });
    return result(`did ${which}`);
  });
  const live = async () =>
    (await admin.get(url(`/chats/${chat.id}`))).json() as {
      chat: AgentChatInfo;
      liveActivity: { replyToId?: string; tools: { name: string; what: string }[] } | null;
      messages: AgentMessageInfo[];
    };

  const first = await say("first ask");
  await soon(async () => {
    const state = await live();
    expect(state.chat.waiting).toBe(true);
    expect(state.liveActivity?.replyToId).toBe(first.id);
    expect(state.liveActivity?.tools.some((t) => t.name === "Thinking" && t.what === "first thought")).toBe(true);
    expect(state.liveActivity?.tools.some((t) => t.name === "Read" && t.what === "first.ts")).toBe(true);
  });

  const second = await say("second ask");
  const queued = await live();
  expect(queued.liveActivity?.replyToId).toBe(first.id);
  expect(queued.messages.some((m) => m.id === second.id)).toBe(true);
  expect(queued.liveActivity?.tools.some((t) => t.what === "second thought")).toBe(false);

  gates[0]!();
  await soon(async () => {
    const state = await live();
    const reply = state.messages.find((m) => m.fromType === "agent" && m.replyToId === first.id);
    expect(reply?.activity?.some((t) => t.name === "Thinking" && t.what === "first thought")).toBe(true);
    expect(reply?.activity?.some((t) => t.name === "Read" && t.what === "first.ts")).toBe(true);
    expect(state.liveActivity?.replyToId).toBe(second.id);
    expect(state.liveActivity?.tools.some((t) => t.name === "Thinking" && t.what === "second thought")).toBe(true);
    expect(state.liveActivity?.tools.some((t) => t.name === "Read" && t.what === "second.ts")).toBe(true);
    expect(state.liveActivity?.tools.some((t) => t.what === "first thought")).toBe(false);
  });

  gates[1]!();
  await soon(async () => expect((await live()).chat.waiting).toBe(false));

  const reloaded = await live();
  const firstReply = reloaded.messages.find((m) => m.fromType === "agent" && m.replyToId === first.id);
  const secondReply = reloaded.messages.find((m) => m.fromType === "agent" && m.replyToId === second.id);
  expect(firstReply?.body).toBe("did first");
  expect(secondReply?.body).toBe("did second");
  expect(firstReply?.activity?.some((t) => t.what === "first thought")).toBe(true);
  expect(firstReply?.activity?.some((t) => t.what === "first.ts")).toBe(true);
  expect(firstReply?.activity?.some((t) => t.what === "second thought" || t.what === "second.ts")).toBe(false);
  expect(secondReply?.activity?.some((t) => t.what === "second thought")).toBe(true);
  expect(secondReply?.activity?.some((t) => t.what === "second.ts")).toBe(true);
  expect(secondReply?.activity?.some((t) => t.what === "first thought" || t.what === "first.ts")).toBe(false);
  expect(reloaded.liveActivity).toBeNull();
});

it("supports pausing an active chat turn and managing queued messages (reorder, remove, promote)", async () => {
  const { chat, say, read } = await begin(null);
  const m1 = await say("first active");
  const m2 = await say("queued A");
  const m3 = await say("queued B");
  expect((await read()).chat.waiting).toBe(true);

  // Reorder: move queued B up ahead of queued A
  const reordered = await admin.post(url(`/chats/${chat.id}/queue`), { action: "reorder", messageId: m3.id, direction: "up" });
  expect(reordered.statusCode).toBe(200);
  const afterReorder = (await read()).messages.filter((m) => m.fromType === "human").map((m) => m.body);
  expect(afterReorder).toEqual(["first active", "queued B", "queued A"]);

  // Remove queued A from queue
  const removed = await admin.post(url(`/chats/${chat.id}/queue`), { action: "remove", messageId: m2.id });
  expect(removed.statusCode).toBe(200);
  const afterRemove = (await read()).messages.filter((m) => m.fromType === "human").map((m) => m.body);
  expect(afterRemove).toEqual(["first active", "queued B"]);

  // Promote queued B to immediate send (interrupt: true)
  const promoted = await admin.post(url(`/chats/${chat.id}/queue`), { action: "promote", messageId: m3.id });
  expect(promoted.statusCode).toBe(200);
  const promotedMsg = promoted.json().message as AgentMessageInfo;
  expect(promotedMsg.interrupt).toBe(true);
  expect(promotedMsg.body).toBe("queued B");
  expect(m1.id).toBeTruthy();

  // Pause active chat: settles waiting state, leaves record in chat, creates no closed task
  const paused = await admin.post(url(`/chats/${chat.id}/pause`), {});
  expect(paused.statusCode).toBe(200);
  expect(paused.json().paused).toBe(true);
  expect((await read()).chat.waiting).toBe(false);
  const tasks = (await admin.get(url("/tasks"))).json().tasks as unknown[];
  expect(tasks).toHaveLength(0);
});

it("rejects a stale queue retract after the runner has taken the message", async () => {
  const releases: (() => void)[] = [];
  const { chat, say } = await begin(async ({ prompt }) => {
    if (naming(prompt)) return result("收回竞态");
    await new Promise<void>((done) => releases.push(done));
    return result("done");
  });
  await say("first");
  await soon(async () => expect(releases).toHaveLength(1));
  const queued = await say("second");
  expect((await admin.post(url(`/chats/${chat.id}/queue`), { action: "remove", messageId: queued.id })).statusCode).toBe(200);
  const again = await say("second again");
  expect((await admin.post(url(`/chats/${chat.id}/queue`), { action: "remove", messageId: again.id })).statusCode).toBe(200);
  const waiting = await say("now processing");
  releases[0]!();
  await soon(async () => expect(releases).toHaveLength(2));
  const conflict = await admin.post(url(`/chats/${chat.id}/queue`), { action: "remove", messageId: waiting.id });
  expect(conflict.statusCode).toBe(409);
  expect(conflict.json()).toMatchObject({ error: "already_processing" });
  releases[1]!();
});

it("answers all that waited in one turn, and neither what was taken back nor what is being answered can be taken back again", async () => {
  const prompts: string[] = [];
  const releases: (() => void)[] = [];
  const { chat, say, read } = await begin(async ({ prompt }) => {
    if (naming(prompt)) return result("名字");
    prompts.push(prompt!);
    await new Promise<void>((done) => releases.push(done));
    return prompts.length === 2
      ? result('did both\n```json\n{"tasks":[{"title":"Use the file","description":"Do it","acceptance":"- [ ] Done","independentDelivery":"A file-backed change","splitBenefit":"Can review the file change separately","agents":["claude"],"why":"x"},{"title":"Needs none","acceptance":"- [ ] Done","independentDelivery":"A change without files","splitBenefit":"Can review the empty-file change separately","agents":["claude"],"files":[]}]}\n```')
      : result(`answer ${prompts.length}`);
  });
  const form = new FormData();
  form.append("file", new Blob(["spec"]), "spec.txt");
  const uploaded = new Response(form);
  const file = (
    await admin.request("POST", url("/files"), Buffer.from(await uploaded.arrayBuffer()), { "content-type": uploaded.headers.get("content-type")! })
  ).json().file as { id: string };

  await say("slow one");
  await soon(async () => expect(prompts).toHaveLength(1));
  const a = await say("first waiting", { fileIds: [file.id] });
  const b = await say("changed my mind");
  const c = await say("last waiting");
  const queue = (messageId: string, action = "remove") => admin.post(url(`/chats/${chat.id}/queue`), { action, messageId });
  expect((await queue(b.id)).statusCode).toBe(200);
  releases[0]!();

  await soon(async () => expect(prompts).toHaveLength(2));
  expect(prompts[1]).toContain("first waiting");
  expect(prompts[1]).toContain("last waiting");
  expect(prompts[1]).toContain("spec.txt");
  expect(prompts[1]).not.toContain("changed my mind");
  expect((await queue(a.id)).statusCode).toBe(409);
  expect((await queue(c.id)).statusCode).toBe(409);
  expect((await queue(a.id)).json()).toMatchObject({ error: "already_processing" });
  // Said while they are answered: a turn of its own, that can still be taken back.
  const d = await say("one more");
  releases[1]!();
  await soon(async () => expect(prompts).toHaveLength(3));
  releases[2]!();
  await soon(async () => expect((await read()).chat.waiting).toBe(false));

  const answers = (await read()).messages.filter((m) => m.fromType === "agent" && m.kind === "message");
  expect(answers.map((m) => m.replyToId).slice(1)).toEqual([c.id, d.id]);
  expect(prompts).toHaveLength(3);
  const tasks = (await admin.get(url("/tasks"))).json().tasks as { title: string; files: { name: string }[] }[];
  expect(tasks.find((x) => x.title === "Use the file")!.files.map((f) => f.name)).toEqual(["spec.txt"]);
  // Only what it names goes with a task.
  expect(tasks.find((x) => x.title === "Needs none")!.files).toEqual([]);
});

it("lets go of messages it couldn't answer together, so that they can be taken back", async () => {
  let release = () => {};
  let turns = 0;
  const { chat, say, read } = await begin(async ({ prompt }) => {
    if (naming(prompt)) return result("名字");
    if (++turns > 1) throw new QuotaError("used up", new Date(Date.now() + 3_600_000));
    await new Promise<void>((done) => (release = done));
    return result("first");
  });
  await say("slow one");
  await soon(async () => expect(turns).toBe(1));
  await say("a");
  const b = await say("b");
  release();
  await soon(async () => expect((await read()).messages.filter((m) => m.kind === "status_update").length).toBeGreaterThan(0));
  expect((await admin.post(url(`/chats/${chat.id}/queue`), { action: "remove", messageId: b.id })).statusCode).toBe(200);
  expect(turns).toBe(2);
});

it("force-recalls an actively processing chat message, aborts the turn, and clears waiting state", async () => {
  let started = false;
  let aborted = false;
  const { chat, say, read, me } = await begin(async ({ prompt, signal }) => {
    if (naming(prompt)) return result("收回测试");
    await new Promise<void>((_, fail) => {
      signal?.addEventListener("abort", () => {
        aborted = true;
        fail(new Error("aborted"));
      });
      started = true;
    });
    return result("never");
  });

  const asked = await say("wrong wording while processing");
  await soon(async () => {
    expect(started).toBe(true);
    const now = await me();
    expect(now.runningTaskIds).toContain(`chat:${chat.id}`);
  });

  const recalled = await admin.post(url(`/chats/${chat.id}/recall`), { messageId: asked.id });
  expect(recalled.statusCode).toBe(200);
  expect(recalled.json().ok).toBe(true);
  expect(recalled.json().chat.waiting).toBe(false);
  expect((await read()).messages.some((m) => m.id === asked.id)).toBe(false);
  // Recalling the same message again returns 404
  expect((await admin.post(url(`/chats/${chat.id}/recall`), { messageId: asked.id })).statusCode).toBe(404);
  // Agent runningTaskIds cleared immediately, so runner aborts on next sync
  expect((await me()).runningTaskIds).not.toContain(`chat:${chat.id}`);
  await soon(async () => expect(aborted).toBe(true));
});

it("resumes a read but unanswered turn after runner restart with prior activity exactly once", async () => {
  const { token, chat, say, read, baseUrl } = await begin(null);
  const headers = { authorization: `Bearer ${token}` };
  const message = await say("finish remaining work");
  const inbox = () => app.inject({ method: "GET", url: url("/messages/inbox"), headers });
  expect((await inbox()).json().messages[0].id).toBe(message.id);
  expect((await inbox()).json().messages).toHaveLength(0);
  const at = new Date().toISOString();
  expect((await app.inject({ method: "POST", url: url(`/chats/${chat.id}/activity`), headers,
    payload: { at, replyToId: message.id, tools: [{ at, name: "git", what: "verified changes", status: "success" }] } })).statusCode).toBe(200);
  const prompts: string[] = [];
  const start = () => new AgentRunner({ baseUrl, agentToken: token,
    kind: "claude-code", repoDir, dataDir: repoDir, disableQuotaProbe: true, fallbackPollIntervalMs: 200, log: () => {},
    answerer: async ({ prompt }) => {
      if (!naming(prompt)) prompts.push(prompt ?? "");
      return result("finished");
    } });
  runner = start();
  await runner.start();
  await soon(async () => expect((await read()).chat.waiting).toBe(false));
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toContain("verified changes");
  await runner.stop();
  runner = start();
  await runner.start();
  expect(prompts).toHaveLength(1);
});

it("retries an unanswered chat once after quota recovery without a backup", async () => {
  const { token, baseUrl, say, read } = await begin(null);
  let turns = 0;
  runner = new AgentRunner({
    baseUrl, agentToken: token, kind: "claude-code", repoDir, dataDir: repoDir, autoReview: false,
    fallbackPollIntervalMs: 200, log: () => {}, probeDelay: () => 100, probe: async () => {},
    answerer: async ({ prompt }) => {
      if (naming(prompt)) return result("Resume");
      if (++turns === 1) throw new QuotaError("used up", null);
      return result("resumed reply");
    },
  });
  await runner.start();
  await say("continue please");
  await soon(async () => expect((await read()).messages.filter((m) => m.body === "resumed reply")).toHaveLength(1));
  expect(turns).toBe(2);
});

it("moves pending messages on quota exhaustion without replaying them on reset", async () => {
  const { token, chat, say, read } = await begin(null);
  const worker = (await admin.post(url("/tokens"), { name: "backup", kind: "gemini-cli" })).json();
  const call = async (key: string, path: string, payload?: object) => {
    const res = await app.inject({ method: payload ? "POST" : "GET", url: path,
      headers: { authorization: `Bearer ${key}` }, ...(payload ? { payload } : {}) });
    expect(res.statusCode, res.body).toBe(200);
    return res.json();
  };
  const beat = "/api/agents/heartbeat";
  await call(worker.token, beat, { status: "idle" });
  const first = await say("part one");
  const second = await say("part two");
  const inbox = url("/messages/inbox?recoverChats=1");
  await call(token, inbox);
  const path = url(`/chats/${chat.id}/quota-handoff`);
  expect((await call(token, path, { messageId: first.id })).moved).toBe(false);
  await call(token, beat, { status: "idle", quota: { state: "exhausted" } });
  expect((await call(token, path, { messageId: first.id })).moved).toBe(false);
  await admin.patch(url(`/chats/${chat.id}`), {
    backupAgentId: worker.agent.id,
    backupModel: "gemini-2.5-pro",
    backupEffort: "high",
  });
  const staged = (await read()).chat;
  expect(staged.backupMode).toBe("manual");
  expect(staged.backupAgentId).toBe(worker.agent.id);
  expect(staged.backupModel).toBe("gemini-2.5-pro");
  expect(staged.backupEffort).toBe("high");
  expect((await call(token, path, { messageId: first.id })).moved).toBe(true);
  const moved = (await read()).chat;
  expect(moved.agentId).toBe(worker.agent.id);
  expect(moved.model).toBe("gemini-2.5-pro");
  expect(moved.effort).toBe("high");
  expect(moved.backupMode).toBe("off");
  expect(moved.backupAgentId).toBeNull();
  expect(moved.backupModel).toBe("");
  expect(moved.backupEffort).toBe("");
  // Clearing backupAgentId also clears backupModel & backupEffort
  await admin.patch(url(`/chats/${chat.id}`), { backupAgentId: worker.agent.id, backupModel: "gemini-2.5-pro", backupEffort: "medium" });
  await admin.patch(url(`/chats/${chat.id}`), { backupAgentId: null });
  expect((await read()).chat).toMatchObject({ backupMode: "off", backupAgentId: null, backupModel: "", backupEffort: "" });
  await call(token, beat, { status: "idle", quota: null });
  expect((await call(token, inbox)).messages).toHaveLength(0);
  expect((await call(worker.token, inbox)).messages.map((m: AgentMessageInfo) => m.id)).toEqual([first.id, second.id]);
  expect((await call(worker.token, url(`/chats/${chat.id}/context`))).context.pendingIds).toEqual([first.id, second.id]);
});

it("redelivers a handed-off chat message the next agent already read as a mention", async () => {
  const projectId = (await admin.post(url("/projects"), { name: "Handoff" })).json().project.id as string;
  const { token, agent, baseUrl } = await begin(null);
  const chat = (await admin.post(url("/chats"), { agentId: agent.id, projectId })).json().chat as AgentChatInfo;
  const worker = (await admin.post(url("/tokens"), { name: "backup-read", kind: "gemini-cli" })).json();
  const call = async (key: string, path: string, payload?: object) => {
    const res = await app.inject({ method: payload ? "POST" : "GET", url: path,
      headers: { authorization: `Bearer ${key}` }, ...(payload ? { payload } : {}) });
    expect(res.statusCode, res.body).toBe(200);
    return res.json();
  };
  await call(worker.token, "/api/agents/heartbeat", { status: "idle" });
  const backup = new AgentRunner({
    baseUrl, agentToken: worker.token, kind: "gemini-cli", repoDir, dataDir: repoDir, autoReview: false,
    disableQuotaProbe: true, fallbackPollIntervalMs: 200, log: () => {},
    answerer: async ({ prompt }) => ({ text: prompt?.includes("Name the conversation") ? "交接" : "接手后已回答", tokensUsed: 1, costCentsUsed: 0 }),
  });
  try {
    await backup.start();
    const asked = (await admin.post(url(`/chats/${chat.id}/messages`), { body: "哪五项失败的测试？" })).json().message as AgentMessageInfo;
    expect(asked.mentions).toContain(worker.agent.id);
    await vi.waitFor(async () => {
      const state = (await admin.get(url(`/chats/${chat.id}`))).json() as { messages: AgentMessageInfo[] };
      expect(state.messages.find((m) => m.id === asked.id)?.readBy).toContain(worker.agent.id);
    }, { timeout: 8000 });
    expect(((await admin.get(url(`/chats/${chat.id}`))).json() as { messages: AgentMessageInfo[] }).messages.some((m) => m.body === "接手后已回答")).toBe(false);
    await call(token, "/api/agents/heartbeat", { status: "idle", quota: { state: "exhausted" } });
    await admin.patch(url(`/chats/${chat.id}`), { backupAgentId: worker.agent.id, backupModel: "gemini-2.5-pro", backupEffort: "high" });
    expect((await call(token, url(`/chats/${chat.id}/quota-handoff`), { messageId: asked.id })).moved).toBe(true);
    await vi.waitFor(async () => {
      const state = (await admin.get(url(`/chats/${chat.id}`))).json() as { messages: AgentMessageInfo[] };
      expect(state.messages.some((m) => m.body === "接手后已回答")).toBe(true);
    }, { timeout: 8000 });
  } finally {
    await backup.stop();
  }
});

it("recalls the active message without dropping an already queued follow-up", async () => {
  let started = false;
  const { chat, say, read } = await begin(async ({ prompt, signal }) => {
    if (naming(prompt)) return result("Recall");
    if (started) return result("next reply");
    started = true;
    await new Promise<void>((_, reject) => signal?.addEventListener("abort", () => reject(new Error("aborted"))));
    return result("never");
  });
  const first = await say("withdraw this");
  await soon(async () => expect(started).toBe(true));
  const next = await say("keep this", { mode: "queue" });
  await soon(async () => expect((await read()).messages.find((m) => m.id === next.id)?.readBy).toContain(chat.agentId));
  expect((await admin.post(url(`/chats/${chat.id}/recall`), { messageId: first.id })).statusCode).toBe(200);
  await soon(async () => {
    const state = await read();
    expect(state.messages.some((m) => m.id === first.id)).toBe(false);
    expect(state.messages.some((m) => m.replyToId === next.id && m.body === "next reply")).toBe(true);
    expect(state.chat.waiting).toBe(false);
  });
});

it("falls back to the agent's default tuning model when chat usage omits model", async () => {
  const { chat, read, token } = await begin(null);
  const post = async (payload: object) => {
    const res = await app.inject({ method: "POST", url: "/api/agents/heartbeat", headers: { authorization: `Bearer ${token}` }, payload });
    expect(res.statusCode, res.body).toBe(200);
  };
  await post({
    tuning: { model: true, models: [{ id: "gpt-6.3-astra" }], efforts: ["medium"], defaults: { model: "gpt-6.3-astra" } },
  });
  await post({
    runningTaskIds: [],
    chatId: chat.id,
    tokensDelta: 1200,
    inputTokensDelta: 1000,
    outputTokensDelta: 200,
  });
  const state = await read();
  expect(state.usageBy).toEqual([
    expect.objectContaining({ agentId: chat.agentId, model: "gpt-6.3-astra", inputTokens: 1000, outputTokens: 200, totalTokens: 1200 }),
  ]);
});

it("selectAutoHandoff filters unavailable/rule-excluded agents, balances 5h/7d quota, and adapts model & effort to complexity", () => {
  const now = new Date("2026-12-31T10:00:00Z");
  const resets = "2026-12-31T15:00:00Z";
  const claudeTuning = {
    model: true,
    efforts: ["low", "medium", "high"],
    models: [
      { id: "claude-opus-5-6", name: "Claude Opus 5.6", efforts: ["low", "medium", "high"] },
      { id: "claude-sonnet-5-6", name: "Claude Sonnet 5.6", efforts: ["low", "medium", "high"] },
      { id: "claude-haiku-5-5", name: "Claude Haiku 5.5", efforts: ["low", "medium", "high"] },
    ],
  };
  const makeAgent = (id: string, name: string, kind: string, left5h: number, left7d: number, extra: Partial<AutoHandoffAgent> = {}): AutoHandoffAgent => ({
    id,
    name,
    kind,
    status: "online",
    listening: true,
    paused: false,
    archived: false,
    scope: "global",
    ownerUserId: "u1",
    model: "",
    effort: "",
    tuning: claudeTuning,
    quota: null,
    plan: {
      at: now.toISOString(),
      windows: [
        { name: "", minutes: 300, usedPercent: 100 - left5h, resetsAt: resets },
        { name: "", minutes: 10080, usedPercent: 100 - left7d, resetsAt: "2027-01-07T00:00:00Z" },
      ],
    },
    runningTaskIds: [],
    tasksAtOnce: 3,
    ...extra,
  });

  const aCodex = makeAgent("codex-1", "codex-macmini", "codex", 95, 95);
  const aOffline = makeAgent("off-1", "claude-offline", "claude-code", 95, 95, { status: "offline", listening: false });
  const aPaused = makeAgent("paused-1", "claude-paused", "claude-code", 95, 95, { paused: true });
  const aLow7d = makeAgent("low7d-1", "claude-low7d", "claude-code", 90, 20);
  const aHealthy = makeAgent("healthy-1", "claude-healthy", "claude-code", 75, 80);
  const aSaving = makeAgent("saving-1", "claude-saving", "claude-code", 20, 85);

  expect(longLeft(aHealthy, now)).toBe(80);
  expect(isAgentExcludedByRules(aCodex, "- Codex 不碰：不派任务、不留言。")).toBe(true);
  expect(isAgentExcludedByRules(aHealthy, "- Codex 不碰：不派任务、不留言。")).toBe(false);

  const complexPick = selectAutoHandoff([aCodex, aOffline, aPaused, aLow7d, aHealthy, aSaving], {
    currentAgentId: "origin",
    ownerUserId: "u1",
    task: { title: "架构重构与并发性能优化", description: "涉及数据库 schema migration 与 multi-agent 并发架构设计" },
    rules: "- Codex 不碰：不派任务、不留言。",
    now,
  });
  expect(complexPick?.agent.id).toBe("healthy-1");
  expect(complexPick?.model).toBe("claude-opus-5-6");
  expect(complexPick?.effort).toBe("high");
  expect(complexPick?.tier).toBe("complex");
  expect(complexPick?.shortLeft).toBe(75);
  expect(complexPick?.longLeft).toBe(80);
  expect(complexPick?.reason).toContain("5h 75%");
  expect(complexPick?.reason).toContain("7d 80%");

  const simplePick = selectAutoHandoff([aHealthy], {
    currentAgentId: "origin",
    ownerUserId: "u1",
    task: { title: "修复文档错别字与翻译" },
    now,
  });
  expect(simplePick?.model).toBe("claude-haiku-5-5");
  expect(simplePick?.effort).toBe("low");
  expect(simplePick?.tier).toBe("simple");

  // When only a <=25% saving-zone candidate remains, auto handoff still picks it and downgrades tier to save quota.
  const savingPick = selectAutoHandoff([aSaving], {
    currentAgentId: "origin",
    ownerUserId: "u1",
    task: { title: "架构重构与并发性能优化", description: "复杂重构" },
    now,
  });
  expect(savingPick?.agent.id).toBe("saving-1");
  expect(savingPick?.saves).toBe(true);
  expect(savingPick?.tier).toBe("standard");
  expect(savingPick?.model).toBe("claude-sonnet-5-6");
  expect(savingPick?.effort).toBe("medium");
});

it("auto quota handoff selects the best online agent by 5h/7d quota & complexity, respects rules, and records reason & event", async () => {
  const { token, chat, say, read } = await begin(null);
  // New chats default to backupMode: "off"
  expect((await read()).chat).toMatchObject({ backupMode: "off", backupAgentId: null, backupModel: "", backupEffort: "" });

  // Space rule excludes codex
  expect((await admin.put(url("/settings"), { rules: "- Codex 不碰：不派任务、不交接。" })).statusCode).toBe(200);

  const codex = (await admin.post(url("/tokens"), { name: "codex-box", kind: "codex" })).json();
  const lowAgent = (await admin.post(url("/tokens"), { name: "claude-low", kind: "claude-code" })).json();
  const bestAgent = (await admin.post(url("/tokens"), { name: "claude-best", kind: "claude-code" })).json();
  const pausedAgent = (await admin.post(url("/tokens"), { name: "claude-paused", kind: "claude-code" })).json();

  const call = async (key: string, p: string, payload?: object) => {
    const res = await app.inject({
      method: payload ? "POST" : "GET",
      url: p,
      headers: { authorization: `Bearer ${key}` },
      ...(payload ? { payload } : {}),
    });
    expect(res.statusCode, res.body).toBe(200);
    return res.json();
  };
  const beat = "/api/agents/heartbeat";
  const future5h = new Date(Date.now() + 3 * 3600_000).toISOString();
  const future7d = new Date(Date.now() + 5 * 86400_000).toISOString();
  const tuning = {
    model: true,
    efforts: ["low", "medium", "high"],
    models: [
      { id: "claude-opus-5-6", efforts: ["low", "medium", "high"] },
      { id: "claude-sonnet-5-6", efforts: ["low", "medium", "high"] },
      { id: "claude-haiku-5-5", efforts: ["low", "medium", "high"] },
    ],
  };

  await call(codex.token, beat, {
    status: "idle",
    tuning,
    plan: { at: new Date().toISOString(), windows: [{ name: "", minutes: 300, usedPercent: 5, resetsAt: future5h }, { name: "", minutes: 10080, usedPercent: 5, resetsAt: future7d }] },
  });
  await call(lowAgent.token, beat, {
    status: "idle",
    tuning,
    plan: { at: new Date().toISOString(), windows: [{ name: "", minutes: 300, usedPercent: 70, resetsAt: future5h }, { name: "", minutes: 10080, usedPercent: 60, resetsAt: future7d }] },
  });
  await call(bestAgent.token, beat, {
    status: "idle",
    tuning,
    plan: { at: new Date().toISOString(), windows: [{ name: "", minutes: 300, usedPercent: 15, resetsAt: future5h }, { name: "", minutes: 10080, usedPercent: 20, resetsAt: future7d }] },
  });
  await call(pausedAgent.token, beat, {
    status: "idle",
    tuning,
    plan: { at: new Date().toISOString(), windows: [{ name: "", minutes: 300, usedPercent: 5, resetsAt: future5h }, { name: "", minutes: 10080, usedPercent: 5, resetsAt: future7d }] },
  });
  expect((await admin.patch(url(`/${pausedAgent.agent.id}`), { paused: true })).statusCode).toBe(200);

  // Switch chat to auto mode (clears any manual target)
  const autoRes = await admin.patch(url(`/chats/${chat.id}`), { backupMode: "auto" });
  expect(autoRes.statusCode).toBe(200);
  expect((await read()).chat).toMatchObject({ backupMode: "auto", backupAgentId: null, backupModel: "", backupEffort: "" });

  const msg = await say("请帮我做一次完整的架构重构和并发性能优化迁移方案");
  await call(token, url("/messages/inbox?recoverChats=1"));
  await call(token, beat, { status: "idle", quota: { state: "exhausted" } });

  const handoff = await call(token, url(`/chats/${chat.id}/quota-handoff`), { messageId: msg.id });
  expect(handoff).toMatchObject({
    moved: true,
    name: "claude-best",
    mode: "auto",
    model: "claude-opus-5-6",
    effort: "high",
    tier: "complex",
  });
  expect(handoff.reason).toContain("5h 85%");
  expect(handoff.reason).toContain("7d 80%");

  const after = await read();
  expect(after.chat).toMatchObject({
    agentId: bestAgent.agent.id,
    model: "claude-opus-5-6",
    effort: "high",
    backupMode: "auto",
    backupAgentId: null,
  });
  // Inline sw- notice recorded with auto-selection reason
  const notice = after.messages.find((m) => m.id.startsWith("sw-") && m.body.includes("自动交接"));
  expect(notice?.body).toContain("claude-best");
  expect(notice?.body).toContain("5h 85%");
  expect(notice?.body).toContain("7d 80%");

  // Pending message transferred to chosen agent inbox
  const inbox = await call(bestAgent.token, url("/messages/inbox?recoverChats=1"));
  expect(inbox.messages.map((m: AgentMessageInfo) => m.id)).toEqual([msg.id]);

  // Structured chat_handoff event recorded
  const eventsRes = await admin.get(url("/events?types=chat_handoff"));
  expect(eventsRes.statusCode).toBe(200);
  const ev = eventsRes.json().events.find((e: { eventType: string; payload: Record<string, unknown> }) => e.eventType === "chat_handoff" && e.payload.chatId === chat.id);
  expect(ev?.payload).toMatchObject({
    mode: "auto",
    toAgentId: bestAgent.agent.id,
    toName: "claude-best",
    model: "claude-opus-5-6",
    effort: "high",
    tier: "complex",
    shortLeft: 85,
    longLeft: 80,
  });
});

it("includes ownerName and ownerAvatar on conversation list, read, and archived responses", async () => {
  const { chat, read } = await begin(null);
  const me = (await admin.get("/api/auth/me")).json().user as { id: string; name: string };
  expect(chat.ownerName).toBe(me.name);
  expect(chat.ownerAvatar).toBeNull();
  app.db.update(users).set({ avatar: "abc.png" }).where(eq(users.id, me.id)).run();
  const expectedAvatar = `/api/users/${me.id}/avatar?v=abc.png`;

  const listed = (await admin.get(url("/chats"))).json().chats as AgentChatInfo[];
  expect(listed.find((c) => c.id === chat.id)).toMatchObject({ ownerName: me.name, ownerAvatar: expectedAvatar });
  expect((await read()).chat).toMatchObject({ ownerName: me.name, ownerAvatar: expectedAvatar });

  await admin.patch(url(`/chats/${chat.id}`), { archived: true });
  const archived = (await admin.get(url("/chats/archived"))).json().chats as AgentChatInfo[];
  expect(archived.find((c) => c.id === chat.id)).toMatchObject({ ownerName: me.name, ownerAvatar: expectedAvatar });
});

it("persists chat context window, model-switch refresh, configurable auto-compact (auto/custom/off), and unified web/MCP evaluation", async () => {
  const { chat, token, say, read } = await begin(null);
  const call = async (key: string, p: string, payload?: object) => {
    const res = await app.inject({
      method: payload ? "POST" : "GET",
      url: p,
      headers: { authorization: `Bearer ${key}` },
      ...(payload ? { payload } : {}),
    });
    expect(res.statusCode, res.body).toBe(200);
    return res.json();
  };

  const own = await call(token, url(`/chats/${chat.id}/messages?ref=summary`));
  expect(own.chat.compactionDriver).toBe("cli");
  // Initial state (backward-compatible default): mode="auto", no reported context yet, autoCompact at 0
  expect((await read()).chat).toMatchObject({
    contextTokens: null,
    contextLimit: null,
    autoCompactMode: "auto",
    autoCompactThreshold: null,
    autoCompactUnit: "tokens",
    autoCompact: {
      mode: "auto",
      enabled: true,
      unit: "chars",
      basis: "fallback_chars",
      current: 0,
      threshold: 24_000,
      thresholdChars: 24_000,
      chars: 0,
      messageCount: 0,
      eligible: false,
      ratio: 0,
      nearThreshold: false,
      shouldCompact: false,
    },
  });

  // Runner syncs local Codex model metadata (with real effective context windows) and reports GPT-6.3-Astra turn occupancy
  await call(token, "/api/agents/heartbeat", {
    status: "idle",
    chatId: chat.id,
    tokensDelta: 1200,
    inputTokensDelta: 900,
    outputTokensDelta: 300,
    model: "gpt-6.3-astra",
    contextTokens: 48_000,
    contextLimit: 258_400,
    tuning: {
      model: true,
      efforts: ["low", "medium", "high"],
      models: [
        { id: "gpt-6.3-astra", efforts: ["low", "high"], contextWindow: 258_400 },
        { id: "gpt-6.2-sol", efforts: ["medium"], contextWindow: 475_000 },
      ],
    },
  });

  // Send 7 messages totaling >24K chars (25.4K chars): on GPT-6.3-Astra (258.4K window, 48K tokens), auto mode uses tokens (193.8K threshold) -> NO false alert!
  for (let i = 0; i < 6; i++) await say(`msg${i}-` + "a".repeat(3000));
  const m7 = await say("msg6-" + "b".repeat(7400));

  const gpt6Read = (await read()).chat;
  await call(token, "/api/agents/heartbeat", { status: "idle", chatId: chat.id, contextTokens: 2_367_217, contextLimit: 500_000 });
  expect((await read()).chat.contextTokens).toBeNull();
  expect((await read()).chat.autoCompact?.shouldCompact).toBe(false);
  await call(token, "/api/agents/heartbeat", { status: "idle", chatId: chat.id, contextTokens: 48_000, contextLimit: 258_400 });

  expect(gpt6Read).toMatchObject({
    contextTokens: 48_000,
    contextLimit: 258_400,
    autoCompact: {
      mode: "auto",
      enabled: true,
      unit: "tokens",
      basis: "tokens",
      current: 48_000,
      threshold: 193_800,
      messageCount: 7,
      eligible: true,
      nearThreshold: false,
      shouldCompact: false,
    },
  });

  // Approaching 80% of 193.8K tokens (160K) with >6 messages triggers unified nearThreshold across web and MCP
  await call(token, "/api/agents/heartbeat", {
    status: "idle",
    chatId: chat.id,
    contextTokens: 160_000,
    contextLimit: 258_400,
  });
  const webNear = (await read()).chat;
  expect(webNear.autoCompact).toMatchObject({
    unit: "tokens",
    current: 160_000,
    threshold: 193_800,
    nearThreshold: true,
    shouldCompact: false,
  });
  const mcpQuery = (await admin.get(url("/chats/query"))).json() as { chats: AgentChatInfo[] };
  expect(mcpQuery.chats.find((c) => c.id === chat.id)?.autoCompact).toEqual(webNear.autoCompact);
  const mcpRead = (await admin.get(url(`/chats/${chat.id}/messages`))).json() as { chat: AgentChatInfo };
  expect(mcpRead.chat.autoCompact).toEqual(webNear.autoCompact);

  // Switching model clears stale contextTokens and refreshes contextLimit from trusted CLI metadata (258.4K -> 128K / 475K), never triggering false compaction from old 160K occupancy
  const switchedSmall = await admin.patch(url(`/chats/${chat.id}`), { model: "gpt-4o" });
  expect(switchedSmall.statusCode).toBe(200);
  expect(switchedSmall.json().chat).toMatchObject({
    contextTokens: null,
    contextLimit: 128_000,
    autoCompact: { unit: "chars", basis: "model_chars", threshold: 96_000, nearThreshold: false, shouldCompact: false },
  });

  const switchedSol = await admin.patch(url(`/chats/${chat.id}`), { model: "gpt-6.2-sol" });
  expect(switchedSol.statusCode).toBe(200);
  expect(switchedSol.json().chat).toMatchObject({
    contextTokens: null,
    contextLimit: 475_000,
    autoCompact: { unit: "chars", basis: "model_chars", threshold: 356_250, nearThreshold: false, shouldCompact: false },
  });

  // Switching to an unknown model sets contextLimit: null (never guesses) and falls back to 24K chars cleanly
  const switchedUnknown = await admin.patch(url(`/chats/${chat.id}`), { model: "custom-local-llm-v9" });
  expect(switchedUnknown.statusCode).toBe(200);
  expect(switchedUnknown.json().chat).toMatchObject({
    contextLimit: null,
    autoCompact: { unit: "chars", basis: "fallback_chars", threshold: 24_000, nearThreshold: true, shouldCompact: true },
  });

  // Legacy character settings return to automatic mode without changing units on a numeric value.
  const customChars = await admin.patch(url(`/chats/${chat.id}`), {
    autoCompactMode: "custom",
    autoCompactThreshold: 80_000,
    autoCompactUnit: "chars",
  });
  expect(customChars.statusCode).toBe(200);
  expect(customChars.json().chat).toMatchObject({
    autoCompactMode: "auto",
    autoCompactThreshold: null,
    autoCompactUnit: "tokens",
  });

  // Off mode disables Nootion auto-compact alert while preserving manual compaction (/summary)
  const turnedOff = await admin.patch(url(`/chats/${chat.id}`), { autoCompactMode: "off" });
  expect(turnedOff.statusCode).toBe(200);
  expect(turnedOff.json().chat).toMatchObject({
    autoCompactMode: "off",
    autoCompactThreshold: null,
    autoCompact: { mode: "off", enabled: false, nearThreshold: false, shouldCompact: false },
  });

  // Manual compact (/summary) STILL works when auto-compact is off, resets contextTokens to 0 & unsummarized count to 0
  const blocked = await app.inject({ method: "POST", url: url(`/chats/${chat.id}/summary`),
    headers: { authorization: `Bearer ${token}` }, payload: { summary: "Too early", seq: m7.seq } });
  expect(blocked.statusCode).toBe(409);
  const answer = async (replyToId: string) =>
    (await call(token, url("/messages"), { replyToId, body: "done" })).message.seq;
  const answerSeq = await answer(m7.id);
  await call(token, "/api/agents/heartbeat", { status: "idle", chatId: chat.id, contextTokens: 12_000, contextLimit: 200_000 });
  const handoff = await call(token, url(`/chats/${chat.id}/summary`), { summary: "Handoff", seq: m7.seq, handoff: true });
  expect(handoff.chat.contextTokens).toBe(12_000);
  const summaryRes = await call(token, url(`/chats/${chat.id}/summary`), { summary: "Compact summary", seq: answerSeq });
  expect(summaryRes.chat).toMatchObject({
    contextTokens: 0,
    contextLimit: null,
    autoCompactMode: "off",
    autoCompact: { mode: "off", enabled: false, chars: 0, messageCount: 0, nearThreshold: false },
  });

  // Message-count boundary (<= 6): switch back to auto mode, send 2 huge messages (20K chars) -> NO false alert!
  await admin.patch(url(`/chats/${chat.id}`), { autoCompactMode: "auto" });
  await say("x".repeat(10_000));
  const mSmall = await say("y".repeat(10_000));
  expect((await read()).chat.autoCompact).toMatchObject({
    mode: "auto",
    unit: "chars",
    chars: 20_000,
    messageCount: 2,
    eligible: false,
    nearThreshold: false,
    shouldCompact: false,
  });

  // Replacing a message (rewind) resets contextTokens to 0
  await call(token, "/api/agents/heartbeat", { status: "idle", chatId: chat.id, contextTokens: 12_000, contextLimit: 200_000 });
  expect((await read()).chat.contextTokens).toBe(12_000);
  const replaced = await admin.post(url(`/chats/${chat.id}/messages`), { body: "rewound turn", replaceId: mSmall.id });
  expect(replaced.statusCode).toBe(200);
  expect((await read()).chat.contextTokens).toBe(0);

  // Unicode code-point parity with Runner: 7 messages x 300 code points (299 emojis + 1 digit) = 2100 chars (not 4193 UTF-16 code units)
  await call(token, url(`/chats/${chat.id}/summary`), { summary: "Reset before emoji test", seq: await answer(replaced.json().message.id) });
  await admin.patch(url(`/chats/${chat.id}`), { autoCompactMode: "custom", autoCompactThreshold: 4_000, autoCompactUnit: "tokens" });
  for (let i = 0; i < 7; i++) await say(`${i}${"😀".repeat(299)}`);
  expect((await read()).chat.autoCompact).toMatchObject({
    mode: "custom",
    unit: "tokens",
    chars: 2100,
    current: null,
    threshold: 4_000,
    messageCount: 7,
    eligible: true,
    nearThreshold: false,
    shouldCompact: false,
  });
});

it("preserves rewound branches and switches between historical branches", async () => {
  const { token, agent, chat, say } = await begin(null);
  const reply = async (replyToId: string, body: string) => {
    const res = await app.inject({
      method: "POST",
      url: url("/messages"),
      headers: { authorization: `Bearer ${token}` },
      payload: { threadId: `chat:${chat.id}`, replyToId, body },
    });
    expect(res.statusCode).toBe(200);
    return res.json().message as AgentMessageInfo;
  };
  const read = async () =>
    (await admin.get(url(`/chats/${chat.id}`))).json() as {
      chat: AgentChatInfo;
      messages: AgentMessageInfo[];
      branches?: Record<string, { index: number; total: number; branchIds: string[] }>;
    };

  const m1 = await say("first question");
  const a1 = await reply(m1.id, "first answer");
  const m2a = await say("branch A question");
  await reply(m2a.id, "branch A answer");

  // Rewind m2a -> branch B, keeping current chat agent intact.
  const m2b = await say("branch B question", { replaceId: m2a.id });
  expect(m2b.toAgentId).toBe(agent.id);
  await reply(m2b.id, "branch B answer");

  let view = await read();
  expect(view.messages.map((m) => m.body)).toEqual(["first question", "first answer", "branch B question", "branch B answer"]);
  expect(view.branches?.[m2b.id]).toEqual({ index: 2, total: 2, branchIds: [m2a.id, m2b.id] });

  // Switch back to branch A (1 / 2)
  const sw1 = await admin.post(url(`/chats/${chat.id}/branches/switch`), { branchId: m2a.id });
  expect(sw1.statusCode).toBe(200);
  view = await read();
  expect(view.messages.map((m) => m.body)).toEqual(["first question", "first answer", "branch A question", "branch A answer"]);
  expect(view.branches?.[m2a.id]).toEqual({ index: 1, total: 2, branchIds: [m2a.id, m2b.id] });

  // Create a 3rd branch (branch C) from branch A -> 3 / 3
  const m2c = await say("branch C question", { replaceId: m2a.id });
  await reply(m2c.id, "branch C answer");
  view = await read();
  expect(view.messages.map((m) => m.body)).toEqual(["first question", "first answer", "branch C question", "branch C answer"]);
  expect(view.branches?.[m2c.id]).toEqual({ index: 3, total: 3, branchIds: [m2a.id, m2b.id, m2c.id] });

  // Switch to branch B (2 / 3)
  const sw2 = await admin.post(url(`/chats/${chat.id}/branches/switch`), { branchId: m2b.id });
  expect(sw2.statusCode).toBe(200);
  view = await read();
  expect(view.messages.map((m) => m.body)).toEqual(["first question", "first answer", "branch B question", "branch B answer"]);
  expect(view.branches?.[m2b.id]).toEqual({ index: 2, total: 3, branchIds: [m2a.id, m2b.id, m2c.id] });
  expect(a1.id).toBeTruthy();

  // Unknown branch returns 404
  const bad = await admin.post(url(`/chats/${chat.id}/branches/switch`), { branchId: "non-existent" });
  expect(bad.statusCode).toBe(404);
});
