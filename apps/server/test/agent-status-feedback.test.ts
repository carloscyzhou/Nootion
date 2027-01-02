import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentRunner, type AgentAnswerer, type AgentExecutor } from "@nootion/agent-runner";
import type { AgentChatInfo, AgentInfo, AgentMessageInfo, AgentTaskInfo, AgentToolUse } from "@nootion/shared";
import { Client, makeApp, setupAdmin } from "./helpers.js";

vi.setConfig({ testTimeout: 20_000 });

let app: FastifyInstance;
let admin: Client;
let space: string;
let baseUrl: string;
let root: string;
const runners: AgentRunner[] = [];

const url = (rest = "") => `/api/spaces/${space}/agents${rest}`;
const soon = <T>(check: () => Promise<T>) => vi.waitFor(check, { timeout: 8000, interval: 50 });

function makeRepo(name: string) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  fs.writeFileSync(path.join(dir, "README.md"), "init\n");
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-qm", "init"], { cwd: dir });
  return dir;
}

async function createAgent(name: string, kind = "antigravity") {
  const { token, agent } = (await admin.post(url("/tokens"), { name, kind })).json() as { token: string; agent: AgentInfo };
  const api = async (method: "GET" | "POST" | "PATCH", apiPath: string, payload?: object) =>
    (await app.inject({ method, url: apiPath, headers: { authorization: `Bearer ${token}` }, ...(payload ? { payload } : {}) })).json();
  await api("POST", "/api/agents/heartbeat", { status: "idle" });
  return { token, agent, api };
}

async function startRunner(opts: {
  token: string;
  kind?: string;
  repoDir: string;
  executor?: AgentExecutor;
  answerer?: AgentAnswerer;
  heartbeatIntervalMs?: number;
  fallbackPollIntervalMs?: number;
  activityIntervalMs?: number;
}) {
  const runner = new AgentRunner({
    baseUrl,
    agentToken: opts.token,
    kind: opts.kind ?? "antigravity",
    repoDir: opts.repoDir,
    dataDir: opts.repoDir,
    disableQuotaProbe: true,
    heartbeatIntervalMs: opts.heartbeatIntervalMs ?? 60_000,
    fallbackPollIntervalMs: opts.fallbackPollIntervalMs ?? 60_000,
    activityIntervalMs: opts.activityIntervalMs ?? 100,
    log: () => {},
    ...(opts.executor ? { executor: opts.executor } : {}),
    ...(opts.answerer ? { answerer: opts.answerer } : {}),
  });
  runners.push(runner);
  await runner.start();
  return runner;
}

beforeEach(async () => {
  app = await makeApp();
  admin = await setupAdmin(app);
  space = (await admin.post("/api/workspaces", { name: "FeedbackSpace" })).json().workspace.id;
  baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nootion-feedback-")));
});

afterEach(async () => {
  await Promise.all(runners.splice(0).map((r) => r.stop()));
  await app.close();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("task cancellation feedback and execution stop", () => {
  it("stops worker immediately on cancel, never misreports success, and wakes originating chat with cancelled context", async () => {
    const lead = await createAgent("lead", "claude-code");
    const worker = await createAgent("worker", "antigravity");

    let workerStarted!: () => void;
    const startedPromise = new Promise<void>((r) => (workerStarted = r));
    let workerAbortReason: unknown = null;
    let workerAborted = false;

    await startRunner({
      token: worker.token,
      kind: "antigravity",
      repoDir: makeRepo("worker-cancel"),
      executor: async ({ signal, onActivity }) => {
        onActivity?.({ id: "tool-long", name: "Bash", what: "long build", status: "running" });
        workerStarted();
        await new Promise<void>((resolve) => {
          signal?.addEventListener("abort", () => {
            workerAborted = true;
            workerAbortReason = signal.reason;
            // Even if a stubborn CLI exits cleanly instead of throwing after SIGTERM, runner must never report success.
            resolve();
          });
        });
        return { summary: "SHOULD NEVER BE SUBMITTED", tokensUsed: 50, costCentsUsed: 0 };
      },
    });

    let chatTurn = 0;
    const chatPrompts: string[] = [];
    await startRunner({
      token: lead.token,
      kind: "claude-code",
      repoDir: makeRepo("lead-cancel"),
      answerer: async ({ prompt }) => {
        if (prompt?.includes("Name the conversation")) return { text: "取消测试", tokensUsed: 0, costCentsUsed: 0 };
        chatTurn++;
        chatPrompts.push(prompt ?? "");
        if (chatTurn === 1) {
          return {
            text: '已派给 worker 执行。\n```json\n{"tasks":[{"title":"Long migration","description":"Migrate data","acceptance":"- [ ] Done","independentDelivery":"Migrated data","splitBenefit":"Can review the migration separately","agents":["worker"],"why":"available"}]}\n```',
            tokensUsed: 0,
            costCentsUsed: 0,
          };
        }
        return { text: "已确认「Long migration」已取消并停止执行，未继续提交。", tokensUsed: 0, costCentsUsed: 0 };
      },
    });

    const chat = (await admin.post(url("/chats"), { agentId: lead.agent.id })).json().chat as AgentChatInfo;
    await admin.post(url(`/chats/${chat.id}/messages`), { body: "请派 worker 做 Long migration" });

    await startedPromise;
    const task = await soon(async () => {
      const list = (await admin.get(url("/tasks"))).json().tasks as AgentTaskInfo[];
      const found = list.find((t) => t.title === "Long migration");
      expect(found?.status).toBe("in_progress");
      return found!;
    });

    // Wait for the asynchronous progress batch before testing interruption of a recorded tool.
    await soon(async () => {
      const tools = (await admin.get(url(`/tasks/${task.id}/tools`))).json().tools as AgentToolUse[];
      expect(tools.find((t) => t.id === "tool-long" || t.id?.startsWith("tool-long-"))?.status).toBe("running");
    });

    // Human cancels the running task.
    const cancelRes = await admin.patch(url(`/tasks/${task.id}`), { status: "cancelled" });
    expect(cancelRes.statusCode).toBe(200);

    // Worker aborts promptly with task_cancelled and never submits.
    await soon(async () => {
      expect(workerAborted).toBe(true);
      expect(workerAbortReason).toBe("task_cancelled");
    });
    await new Promise((r) => setTimeout(r, 150));

    const afterCancel = (await admin.get(url(`/tasks/${task.id}`))).json().task as AgentTaskInfo;
    expect(afterCancel.status).toBe("cancelled");
    expect(afterCancel.resultSummary).toBeNull();

    // Running tools were finalized as interrupted (not left spinning).
    const tools = (await admin.get(url(`/tasks/${task.id}/tools`))).json().tools as AgentToolUse[];
    expect(tools.find((t) => t.id === "tool-long" || t.id?.startsWith("tool-long-"))).toMatchObject({ status: "interrupted", statusReason: "task_cancelled" });

    // Task thread includes cancellation system notice.
    const thread = (await admin.get(url(`/messages/thread?taskId=${task.id}`))).json().messages as AgentMessageInfo[];
    expect(thread.some((m) => m.fromType === "system" && m.body.includes("Long migration"))).toBe(true);

    // Originating chat receives cancellation wakeup, sees recentCancelledTasks in context, and replies confirming cancellation.
    await soon(async () => {
      const state = (await admin.get(url(`/chats/${chat.id}`))).json() as { chat: AgentChatInfo; messages: AgentMessageInfo[] };
      expect(state.chat.waiting).toBe(false);
      expect(state.messages.some((m) => m.id.startsWith("wake-c-") && m.body.includes("Long migration"))).toBe(true);
      expect(state.messages.some((m) => m.fromType === "agent" && m.body.includes("已取消并停止执行"))).toBe(true);
    });

    const ctx = app.agentChats.context(
      { type: "agent", agentId: lead.agent.id, userId: lead.agent.ownerUserId, spaceId: space, name: lead.agent.name },
      space,
      chat.id,
    );
    expect(ctx.recentCancelledTasks).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: task.id, title: "Long migration" })]),
    );
    expect(chatPrompts.at(-1)).toContain("Long migration");
    expect(chatPrompts.at(-1)).toContain("Recent cancelled tasks");
  });

  it("does not self-wake when the chat agent itself cancels a task", async () => {
    const lead = await createAgent("lead-self", "claude-code");
    await createAgent("worker-self", "antigravity");
    const chat = (await admin.post(url("/chats"), { agentId: lead.agent.id })).json().chat as AgentChatInfo;
    const asked = (await admin.post(url(`/chats/${chat.id}/messages`), { body: "做个任务" })).json().message as AgentMessageInfo;

    const { tasks } = await lead.api("POST", url(`/chats/${chat.id}/actions`), {
      messageId: asked.id,
      tasks: [{ title: "Self cancel task", description: "d", acceptance: "- ok", independentDelivery: "A cancelled self-run", splitBenefit: "Can review the cancel separately", agents: ["worker-self"], why: "ok" }],
    });
    const taskId = tasks[0].id as string;
    await lead.api("POST", url("/messages"), { replyToId: asked.id, body: "已派单" });

    // Chat agent itself cancels the task.
    await lead.api("PATCH", url(`/tasks/${taskId}`), { status: "cancelled" });
    const state = (await admin.get(url(`/chats/${chat.id}`))).json() as { chat: AgentChatInfo; messages: AgentMessageInfo[] };
    expect(state.chat.waiting).toBe(false);
    expect(state.messages.some((m) => m.id.startsWith("rcpt-") && m.body.includes("Self cancel task"))).toBe(true);
    expect(state.messages.some((m) => m.id.startsWith("wake-c-"))).toBe(false);
  });
});

describe("unresponsive detection, heartbeat separation, and recovery", () => {
  it("distinguishes real task progress from ordinary heartbeats, alerts once with last progress & actions, and clears on recovery", async () => {
    const lead = await createAgent("lead-stall", "claude-code");
    const worker = await createAgent("worker-stall", "antigravity");
    const chat = (await admin.post(url("/chats"), { agentId: lead.agent.id })).json().chat as AgentChatInfo;
    const asked = (await admin.post(url(`/chats/${chat.id}/messages`), { body: "派任务检查无响应" })).json().message as AgentMessageInfo;

    const { tasks } = await lead.api("POST", url(`/chats/${chat.id}/actions`), {
      messageId: asked.id,
      tasks: [{ title: "Slow indexing", description: "Index files", acceptance: "- ok", independentDelivery: "Indexed files", splitBenefit: "Can review indexing separately", agents: ["worker-stall"], why: "ok" }],
    });
    const taskId = tasks[0].id as string;
    await lead.api("POST", url("/messages"), { replyToId: asked.id, body: "已派给 worker-stall" });

    const t0 = new Date("2026-12-31T00:00:00.000Z");
    const caller = { type: "agent" as const, agentId: worker.agent.id, userId: worker.agent.ownerUserId, spaceId: space, name: worker.agent.name };

    // Claim and report initial substantive progress at T0.
    app.agentCollab.claimTask(caller, space, taskId, {}, t0);
    app.agentCollab.updateTaskProgress(caller, space, taskId, { progressNote: "开始扫描仓库" }, t0);
    app.agentCollab.reportActivity(
      caller,
      space,
      taskId,
      {
        at: t0.toISOString(),
        progressAt: t0.toISOString(),
        substantive: true,
        toolCalls: 1,
        filesChanged: 0,
        tools: [{ id: "step-1", at: t0.toISOString(), name: "Bash", what: "pnpm test", status: "running" }],
        last: false,
      },
      t0,
    );

    // At T0 + 3m: normal heartbeat & duplicate progress note — still under 5m threshold, NOT flagged.
    const t3 = new Date(t0.getTime() + 3 * 60_000);
    app.agentCollab.heartbeatAgent(caller, { status: "busy", runningTaskIds: [taskId], currentTaskId: taskId }, t3);
    app.agentCollab.updateTaskProgress(caller, space, taskId, { progressNote: "开始扫描仓库" }, t3);
    app.agentCollab.reportActivity(
      caller,
      space,
      taskId,
      { at: t3.toISOString(), substantive: false, toolCalls: 0, filesChanged: 0, tools: [], last: false },
      t3,
    );
    expect(app.agentCollab.sweepTimeouts(t3).unresponsiveTasks).toEqual([]);

    // A task activity ping can arrive late. Its receipt resets the report timer, not the progress timer.
    const t4 = new Date(t0.getTime() + 4 * 60_000);
    app.agentCollab.reportActivity(
      caller,
      space,
      taskId,
      { at: t0.toISOString(), substantive: false, toolCalls: 0, filesChanged: 0, tools: [], last: false },
      t4,
    );
    const t8 = new Date(t0.getTime() + 8 * 60_000);
    app.agentCollab.heartbeatAgent(caller, { status: "busy", runningTaskIds: [taskId], currentTaskId: taskId }, t8);
    expect(app.agentCollab.sweepTimeouts(t8).unresponsiveTasks).toEqual([]);

    // The ordinary Agent heartbeat keeps it online but does not count as a task execution report.
    const t9 = new Date(t0.getTime() + 9 * 60_000);
    app.agentCollab.heartbeatAgent(caller, { status: "busy", runningTaskIds: [taskId], currentTaskId: taskId }, t9);
    const firstSweep = app.agentCollab.sweepTimeouts(t9);
    expect(firstSweep.timedOutAgents).toEqual([]);
    expect(firstSweep.unresponsiveTasks).toEqual([taskId]);

    const stalledTask = (await admin.get(url(`/tasks/${taskId}`))).json().task as AgentTaskInfo;
    expect(stalledTask.activity?.progressAt).toBe(t0.toISOString());
    expect(stalledTask.activity?.heartbeatAt).toBe(t4.toISOString());
    expect(stalledTask.activity?.unresponsive).toMatchObject({
      since: t9.toISOString(),
      lastProgressAt: t0.toISOString(),
      lastProgress: "Bash: pnpm test",
      actions: expect.arrayContaining(["steer", "pause", "reassign", "cancel"]),
    });

    // Task thread and originating chat both received proactive alerts mentioning last progress and actions.
    const threadBefore = (await admin.get(url(`/messages/thread?taskId=${taskId}`))).json().messages as AgentMessageInfo[];
    const stallAlerts = threadBefore.filter((m) => m.id.startsWith("task-stall-"));
    expect(stallAlerts).toHaveLength(1);
    expect(stallAlerts[0]!.body).toContain("Bash: pnpm test");

    const chatBefore = (await admin.get(url(`/chats/${chat.id}`))).json() as { messages: AgentMessageInfo[] };
    const chatStallWakeups = chatBefore.messages.filter((m) => m.id.startsWith("wake-u-"));
    expect(chatStallWakeups).toHaveLength(1);
    expect(chatStallWakeups[0]!.body).toContain("Bash: pnpm test");

    // Chat context exposes unresponsiveSince and lastProgress on open tasks.
    const chatCtx = await lead.api("GET", url(`/chats/${chat.id}/context`));
    expect(chatCtx.context.tasks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: taskId, lastProgress: "Bash: pnpm test", unresponsiveSince: t9.toISOString() }),
      ]),
    );

    // At T0 + 10m: another sweep must NOT duplicate the alert!
    const t10 = new Date(t0.getTime() + 10 * 60_000);
    app.agentCollab.heartbeatAgent(caller, { status: "busy", runningTaskIds: [taskId], currentTaskId: taskId }, t10);
    expect(app.agentCollab.sweepTimeouts(t10).unresponsiveTasks).toEqual([]);
    const threadAgain = (await admin.get(url(`/messages/thread?taskId=${taskId}`))).json().messages as AgentMessageInfo[];
    expect(threadAgain.filter((m) => m.id.startsWith("task-stall-"))).toHaveLength(1);

    // At T0 + 11m: worker resumes real progress -> unresponsive clears and recovery notice is posted once.
    const t11 = new Date(t0.getTime() + 11 * 60_000);
    app.agentCollab.reportActivity(
      caller,
      space,
      taskId,
      {
        at: t11.toISOString(),
        progressAt: t11.toISOString(),
        substantive: true,
        toolCalls: 1,
        filesChanged: 1,
        tools: [
          { id: "step-1", at: t0.toISOString(), name: "Bash", what: "pnpm test", status: "success", finishedAt: t11.toISOString() },
          { id: "step-2", at: t11.toISOString(), name: "Edit", what: "index.ts", status: "running" },
        ],
        last: false,
      },
      t11,
    );

    const recoveredTask = (await admin.get(url(`/tasks/${taskId}`))).json().task as AgentTaskInfo;
    expect(recoveredTask.activity?.unresponsive).toBeUndefined();
    expect(recoveredTask.activity?.progressAt).toBe(t11.toISOString());

    const threadAfter = (await admin.get(url(`/messages/thread?taskId=${taskId}`))).json().messages as AgentMessageInfo[];
    expect(threadAfter.filter((m) => m.id.startsWith("task-rec-"))).toHaveLength(1);

    const chatAfter = (await admin.get(url(`/chats/${chat.id}`))).json() as { messages: AgentMessageInfo[] };
    expect(chatAfter.messages.some((m) => m.id.startsWith("rcpt-") && m.body.includes("Edit: index.ts"))).toBe(true);

    // Normal progress continues at T0 + 13m -> no false alert!
    const t13 = new Date(t0.getTime() + 13 * 60_000);
    app.agentCollab.heartbeatAgent(caller, { status: "busy", runningTaskIds: [taskId], currentTaskId: taskId }, t13);
    expect(app.agentCollab.sweepTimeouts(t13).unresponsiveTasks).toEqual([]);
  });

  it("detects unresponsive waiting chats despite ordinary heartbeats, avoids duplicates, and recovers on substantive progress", async () => {
    const lead = await createAgent("lead-chat-stall", "antigravity");
    const chat = (await admin.post(url("/chats"), { agentId: lead.agent.id })).json().chat as AgentChatInfo;
    const t0 = new Date("2026-12-31T01:00:00.000Z");
    const ownerCaller = { type: "human" as const, userId: lead.agent.ownerUserId, userName: "Admin", spaceRole: "owner" as const };
    const agentCaller = { type: "agent" as const, agentId: lead.agent.id, userId: lead.agent.ownerUserId, spaceId: space, name: lead.agent.name };

    const asked = app.agentChats.send(ownerCaller, space, chat.id, { body: "分析一下性能瓶颈", fileIds: [], mode: "queue" }, t0);

    // At T0 + 1m: agent starts Thinking (substantive progress).
    const t1 = new Date(t0.getTime() + 60_000);
    app.agentChats.reportActivity(
      agentCaller,
      space,
      chat.id,
      {
        at: t1.toISOString(),
        progressAt: t1.toISOString(),
        substantive: true,
        replyToId: asked.id,
        last: false,
        tools: [{ id: "think-1", at: t1.toISOString(), name: "Thinking", what: "Profiling query latency", status: "running" }],
      },
      t1,
    );

    // At T0 + 4m: normal progress within 5m window -> NOT flagged.
    const t4 = new Date(t0.getTime() + 4 * 60_000);
    app.agentCollab.heartbeatAgent(agentCaller, { status: "busy", runningTaskIds: [`chat:${chat.id}`] }, t4);
    expect(app.agentCollab.sweepTimeouts(t4).unresponsiveChats).toEqual([]);

    // At T0 + 7m (6m after last real progress at T1): heartbeat-only ping does NOT clear stall.
    const t7 = new Date(t0.getTime() + 7 * 60_000);
    app.agentCollab.heartbeatAgent(agentCaller, { status: "busy", runningTaskIds: [`chat:${chat.id}`] }, t7);
    app.agentChats.reportActivity(
      agentCaller,
      space,
      chat.id,
      { at: t7.toISOString(), substantive: false, replyToId: asked.id, last: false, tools: [] },
      t7,
    );

    const sweep1 = app.agentCollab.sweepTimeouts(t7);
    expect(sweep1.unresponsiveChats).toEqual([chat.id]);

    const stalledChat = (await admin.get(url(`/chats/${chat.id}`))).json() as { chat: AgentChatInfo; messages: AgentMessageInfo[] };
    expect(stalledChat.chat.waiting).toBe(true);
    expect(stalledChat.chat.unresponsive).toMatchObject({
      since: t7.toISOString(),
      lastProgressAt: t1.toISOString(),
      lastProgress: "Thinking: Profiling query latency",
      actions: expect.arrayContaining(["pause", "recall", "interrupt", "switch_agent"]),
    });
    const stallMsgs = stalledChat.messages.filter((m) => m.id.startsWith("chat-stall-"));
    expect(stallMsgs).toHaveLength(1);
    expect(stallMsgs[0]!.body).toContain("Profiling query latency");

    // Repeated sweep at T0 + 8m does NOT duplicate the alert.
    const t8 = new Date(t0.getTime() + 8 * 60_000);
    app.agentCollab.heartbeatAgent(agentCaller, { status: "busy", runningTaskIds: [`chat:${chat.id}`] }, t8);
    expect(app.agentCollab.sweepTimeouts(t8).unresponsiveChats).toEqual([]);

    // At T0 + 9m: substantive tool progress arrives -> unresponsive clears and recovery message is posted.
    const t9 = new Date(t0.getTime() + 9 * 60_000);
    app.agentChats.reportActivity(
      agentCaller,
      space,
      chat.id,
      {
        at: t9.toISOString(),
        progressAt: t9.toISOString(),
        substantive: true,
        replyToId: asked.id,
        last: false,
        tools: [
          { id: "think-1", at: t1.toISOString(), name: "Thinking", what: "Profiling query latency", status: "success", finishedAt: t9.toISOString() },
          { id: "tool-2", at: t9.toISOString(), name: "Read", what: "apps/server/src/agents.ts", status: "running" },
        ],
      },
      t9,
    );

    const recoveredChat = (await admin.get(url(`/chats/${chat.id}`))).json() as { chat: AgentChatInfo; messages: AgentMessageInfo[] };
    expect(recoveredChat.chat.unresponsive).toBeNull();
    expect(recoveredChat.messages.filter((m) => m.id.startsWith("chat-rec-"))).toHaveLength(1);
    expect(recoveredChat.messages.find((m) => m.id.startsWith("chat-rec-"))!.body).toContain("Read: apps/server/src/agents.ts");
  });
});

describe("disconnect and reconnect reconciliation", () => {
  it("reconciles a task cancelled during SSE disconnect immediately upon reconnect without submitting", async () => {
    const worker = await createAgent("worker-reconnect", "antigravity");
    const task = (
      await admin.post(url("/tasks"), {
        title: "Reconnect cancel test",
        acceptanceCriteria: "- ok",
        assigneeAgentIds: [worker.agent.id],
      })
    ).json().task as AgentTaskInfo;

    let started!: () => void;
    const startedPromise = new Promise<void>((r) => (started = r));
    let aborted = false;

    const runner = await startRunner({
      token: worker.token,
      kind: "antigravity",
      repoDir: makeRepo("worker-reconnect"),
      executor: async ({ signal }) => {
        started();
        await new Promise<void>((_, reject) => {
          signal?.addEventListener("abort", () => {
            aborted = true;
            reject(new Error("aborted"));
          });
        });
        return { summary: "should not submit", tokensUsed: 10, costCentsUsed: 0 };
      },
    });

    await startedPromise;
    await soon(async () => expect((await admin.get(url(`/tasks/${task.id}`))).json().task.status).toBe("in_progress"));

    // Simulate SSE disconnect by aborting the runner's active stream controller while cancelling on the server.
    const internal = runner as unknown as { streamAbort: AbortController | null };
    internal.streamAbort?.abort();

    // Cancel task while SSE stream is interrupted; runner reconnects and reconciles via workIn/heartbeat.
    await admin.patch(url(`/tasks/${task.id}`), { status: "cancelled" });

    // Trigger immediate reconnect cycle (simulating SSE re-establishing right after network blip).
    await runner.reconcileAndWork();

    await soon(async () => expect(aborted).toBe(true));
    const finalTask = (await admin.get(url(`/tasks/${task.id}`))).json().task as AgentTaskInfo;
    expect(finalTask.status).toBe("cancelled");
    expect(finalTask.resultSummary).toBeNull();
  });
});
