import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { AgentRunner, type AgentExecutor } from "@nootion/agent-runner";
import type { AgentEventInfo, AgentInfo, AgentProject, AgentTaskInfo, AgentToolUse } from "@nootion/shared";
import { Client, makeApp, setupAdmin } from "./helpers.js";

let app: FastifyInstance;
let admin: Client;
let team: string;
let base: string;
let root: string;
const runners: AgentRunner[] = [];

beforeEach(async () => {
  app = await makeApp();
  admin = await setupAdmin(app);
  team = (await admin.post("/api/workspaces", { name: "Team" })).json().workspace.id;
  base = await app.listen({ port: 0, host: "127.0.0.1" });
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nootion-progress-")));
});
afterEach(async () => {
  await Promise.all(runners.splice(0).map((r) => r.stop()));
  app.server.closeAllConnections();
  await app.close();
  fs.rmSync(root, { recursive: true, force: true });
});

const url = (rest = "") => `/api/spaces/${team}/agents${rest}`;
const taskOf = async (id: string) => (await admin.get(url(`/tasks/${id}`))).json().task as AgentTaskInfo;
const eventsOf = async (query: string) => (await admin.get(url(`/events?limit=50${query}`))).json().events as AgentEventInfo[];
const newTask = async (agentId: string, more = {}) =>
  (await admin.post(url("/tasks"), { title: "T", acceptanceCriteria: "- ok", skipReview: false, assigneeAgentIds: [agentId], ...more })).json().task as AgentTaskInfo;

async function globalAgent(name: string, kind = "codex") {
  const { token, agent } = (await admin.post(url("/tokens"), { name, kind })).json() as { token: string; agent: AgentInfo };
  const api = async (at: string, payload = {}) => (await app.inject({ method: "POST", url: at, headers: { authorization: `Bearer ${token}` }, payload })).json();
  await api("/api/agents/heartbeat", { status: "idle" });
  const on = (id: string, step: string, payload = {}) => api(url(`/tasks/${id}/${step}`), payload);
  return { token, id: agent.id, api, on };
}

function repository() {
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "ignore" });
  git("init", "-q");
  git("config", "user.name", "T");
  git("config", "user.email", "t@example.com");
  fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
  git("add", ".");
  git("commit", "-qm", "Start");
  return repo;
}

async function run(token: string, executor: AgentExecutor) {
  const runner = new AgentRunner({
    baseUrl: base,
    agentToken: token,
    kind: "codex",
    repoDir: repository(),
    heartbeatIntervalMs: 100,
    fallbackPollIntervalMs: 100,
    activityIntervalMs: 50,
    log: () => {},
    executor,
  });
  runners.push(runner);
  await runner.start();
}

describe("what a run is and uses", () => {
  it("shows while it goes on: its model, its tokens, and all a tool answered", async () => {
    const worker = await globalAgent("worker");
    const task = await newTask(worker.id, { model: "claude-opus-5-6", effort: "high" });
    let end = () => {};
    const until = new Promise<void>((r) => (end = r));
    const long = "l".repeat(9000);
    await run(worker.token, async ({ onProgress, onActivity }) => {
      onActivity!({ id: "t1", name: "Bash", what: "", status: "success", output: long });
      onProgress!({ tokens: 700 });
      await until;
      onProgress!({ tokens: 900 });
      return { summary: "done", tokensUsed: 1000, costCentsUsed: 0 };
    });
    await expect.poll(async () => (await taskOf(task.id)).tokensUsed, { timeout: 8000 }).toBe(700);
    expect(await taskOf(task.id)).toMatchObject({ status: "in_progress", ran: { model: "claude-opus-5-6", effort: "high", saves: false } });
    const tools = async (q = "") => (await admin.get(url(`/tasks/${task.id}/tools${q}`))).json().tools;
    await expect.poll(() => tools(), { timeout: 5000 }).toMatchObject([{ output: long.slice(-1400), truncated: true }]);
    const listed = (await tools()) as AgentToolUse[];
    const stored = listed.find((item) => item.id === "t1" || item.id?.startsWith("t1-"));
    expect(stored).toBeTruthy();
    expect(await tools(`?id=${stored!.id}`)).toMatchObject([{ id: stored!.id, output: long }]);
    end();
    // Each counted once.
    await expect.poll(async () => (await taskOf(task.id)).status, { timeout: 8000 }).toBe("in_review");
    expect((await taskOf(task.id)).tokensUsed).toBe(1000);
  });

  it("is kept apart by model, with input and output, when another one goes on", async () => {
    const worker = await globalAgent("worker");
    const task = await newTask(worker.id, { model: "opus" });
    await run(worker.token, async ({ onProgress }) => {
      onProgress!({ model: "claude-opus-5-6" });
      onProgress!({ tokens: 30, inputTokens: 20, outputTokens: 10 });
      return { summary: "done", tokensUsed: 50, inputTokens: 35, outputTokens: 15, model: "claude-opus-5-6", costCentsUsed: 0 };
    });
    await expect.poll(async () => (await taskOf(task.id)).status, { timeout: 8000 }).toBe("in_review");
    const opus = { agentId: worker.id, model: "claude-opus-5-6", inputTokens: 35, outputTokens: 15, totalTokens: 50 };
    expect((await taskOf(task.id)).usageBy).toMatchObject([opus]);
    // Told by hand: another model goes on, then an older runner that knows the sum only.
    const hand = await globalAgent("hand");
    const other = await newTask(hand.id);
    await hand.on(other.id, "claim");
    const beat = (body: object) => hand.api("/api/agents/heartbeat", { runningTaskIds: [other.id], currentTaskId: other.id, ...body });
    await beat({ model: "claude-opus-5-6", inputTokensDelta: 35, outputTokensDelta: 15 });
    await beat({ model: "claude-haiku-5-5", inputTokensDelta: 4, outputTokensDelta: 1 });
    await beat({ tokensDelta: 6 });
    const now = await taskOf(other.id);
    expect(now.tokensUsed).toBe(61);
    const by = Object.fromEntries(now.usageBy.map((u) => [u.model, [u.inputTokens, u.outputTokens, u.totalTokens]]));
    expect(by).toEqual({ "claude-opus-5-6": [35, 15, 50], "claude-haiku-5-5": [4, 1, 5], "": [0, 0, 6] });
  });
});

describe("who reviews a task", () => {
  it("is the person that gave it, with other agents there: from its creation to the end", async () => {
    const [worker, idle, third] = [await globalAgent("worker"), await globalAgent("agy", "antigravity"), await globalAgent("third")];
    const me = (await admin.get("/api/auth/me")).json().user.name as string;
    const task = await newTask(worker.id);
    expect(task).toMatchObject({ reviewerAgentId: null, reviewerName: me });
    // Those that could be picked are there, and would review at once.
    await run(idle.token, async () => ({ summary: "", tokensUsed: 0, costCentsUsed: 0, reviewVerdict: "approve", reviewComment: "ok" }));
    await worker.on(task.id, "claim");
    // The one that did the work doesn't choose who looks at it either.
    expect(await worker.on(task.id, "submit", { resultSummary: "done", reviewerAgentId: idle.id })).toMatchObject({ error: "reviewer_not_yours" });
    expect((await worker.on(task.id, "submit", { resultSummary: "done" })).task).toMatchObject({ status: "in_review", reviewerAgentId: null, reviewerName: me });
    expect(await third.on(task.id, "review", { verdict: "approve", comment: "ok" })).toMatchObject({ error: "reviewer_required" });
    await new Promise((r) => setTimeout(r, 400));
    expect(await taskOf(task.id)).toMatchObject({ status: "in_review", reviewerAgentId: null });
    expect((await admin.post(url(`/tasks/${task.id}/review`), { verdict: "approve", comment: "ok" })).json().task.status).toBe("done");
  });

  it("is the agent that gave it, also when it did the work itself", async () => {
    const [giver, worker] = [await globalAgent("giver"), await globalAgent("worker")];
    const give = async (to: string) => (await giver.api(url("/tasks"), { independentDelivery: "A separately testable fixture", splitBenefit: "Independently review the fixture", title: "T", acceptanceCriteria: "- ok", assigneeAgentIds: [to] })).task as AgentTaskInfo;
    const task = await give(worker.id);
    expect(task.reviewerName).toBe("giver");
    await worker.on(task.id, "claim");
    expect((await worker.on(task.id, "submit", { resultSummary: "done" })).task).toMatchObject({ reviewerAgentId: giver.id, reviewerName: "giver" });
    const own = await give(giver.id);
    await giver.on(own.id, "claim");
    expect((await giver.on(own.id, "submit", { resultSummary: "done" })).task.reviewerAgentId).toBe(giver.id);
  });

  it("is the one named, when one is", async () => {
    const [worker, named] = [await globalAgent("worker"), await globalAgent("named")];
    const task = await newTask(worker.id, { reviewerAgentId: named.id });
    await worker.on(task.id, "claim");
    expect((await worker.on(task.id, "submit", { resultSummary: "done" })).task).toMatchObject({ reviewerAgentId: named.id, reviewerName: "named" });
    expect((await named.on(task.id, "review", { verdict: "approve", comment: "ok" })).task.status).toBe("done");
  });
});

describe("how far a task is", () => {
  it("follows the steps done, not a guess", async () => {
    const worker = await globalAgent("worker");
    const task = await newTask(worker.id);
    await worker.on(task.id, "claim");
    const step = (title: string, done = false) => ({ title, done });
    const say = async (more: object) => (await worker.on(task.id, "progress", { progressNote: "x", ...more })).task;
    expect(await say({ percent: 30 })).toMatchObject({ progressPercent: 30, steps: [] });
    expect((await say({ steps: [step("A", true), step("B"), step("C"), step("D")] })).progressPercent).toBe(25);
    expect(await say({ percent: 90 })).toMatchObject({ progressPercent: 25, steps: [{ title: "A", done: true }, {}, {}, {}] });
    await worker.on(task.id, "submit", { resultSummary: "done" });
    // Sent back, it is planned anew.
    const back = (await admin.post(url(`/tasks/${task.id}/review`), { verdict: "request_changes", comment: "More" })).json().task;
    expect(back).toMatchObject({ status: "in_progress", steps: [], progressPercent: null });
  });

  it("is told by the runner while the command line works, without a word of the agent", async () => {
    const worker = await globalAgent("worker");
    const task = await newTask(worker.id);
    const use = (id: string, name: string, what: string): AgentToolUse => ({ id, at: new Date().toISOString(), name, what, input: `${name} ${what}` });
    let go = () => {};
    const held = new Promise<void>((resolve) => (go = resolve));
    await run(worker.token, async ({ onActivity, worktreePath }) => {
      onActivity!(use("1", "Edit", "a.txt"));
      onActivity!(use("2", "Bash", "Run the tests"));
      fs.writeFileSync(path.join(worktreePath, "new.txt"), "x");
      await held;
      onActivity!({ ...use("2", "Bash", "Run the tests"), status: "error", durationMs: 9, output: "TOKEN=abc failed" });
      onActivity!(use("3", "Read", "b.txt"));
      return { summary: "done", tokensUsed: 1, costCentsUsed: 0 };
    });
    await expect.poll(async () => (await taskOf(task.id)).activity, { timeout: 8000 }).toMatchObject({ toolCalls: 2, filesChanged: 1 });
    const now = await taskOf(task.id);
    expect(now).toMatchObject({ status: "in_progress", progressPercent: null });
    // Nothing done since: nothing told, so that a halt can be seen.
    await new Promise((r) => setTimeout(r, 300));
    expect(await taskOf(task.id)).toMatchObject({ activity: now.activity, version: now.version });
    go();
    await expect.poll(async () => (await taskOf(task.id)).status, { timeout: 8000 }).toBe("in_review");
    const tools = (await admin.get(url(`/tasks/${task.id}/tools`))).json().tools as AgentToolUse[];
    expect(tools).toHaveLength(3);
    expect(tools.find((x) => x.id === "2" || x.id?.startsWith("2-"))).toMatchObject({ name: "Bash", ok: false, ms: 9, output: "TOKEN=[REDACTED] failed" });
    const events = await eventsOf(`&taskId=${task.id}`);
    expect(events.map((e) => e.eventType).reverse()).toEqual(["task_created", "task_claimed", "task_progress", "task_activity", "task_activity", "task_submitted"]);
    // The log is only added to: each entry has what is new since the one before, and the rest comes at the end.
    expect(events[2]!.payload).toMatchObject({ toolCalls: 2, tools: [{ name: "Edit", what: "a.txt" }, { name: "Bash" }] });
    expect(events[1]!.payload).toMatchObject({ toolCalls: 1, filesChanged: 1, tools: [{ name: "Read" }] });
    // The space isn't told of every tool.
    expect((await eventsOf("")).some((e) => e.eventType === "task_activity")).toBe(false);
  });

  it("is only told by the agent on it", async () => {
    const [worker, other] = [await globalAgent("worker"), await globalAgent("other")];
    const task = await newTask(worker.id);
    await worker.on(task.id, "claim");
    const seen = { at: new Date(Date.now() + 3600_000).toISOString(), toolCalls: 1, filesChanged: null };
    expect(await other.on(task.id, "activity", seen)).toMatchObject({ error: "not_task_assignee" });
    expect(await worker.on(task.id, "activity", seen)).toEqual({ ok: true });
    // A clock that is ahead doesn't hide a halt.
    expect(new Date((await taskOf(task.id)).activity!.at).getTime()).toBeLessThanOrEqual(Date.now());
  });

  it("keeps thought and tool order when a later update is replayed", async () => {
    const worker = await globalAgent("worker");
    const task = await newTask(worker.id);
    await worker.on(task.id, "claim");
    const t0 = "2026-12-31T01:00:00.000Z";
    const t1 = "2026-12-31T01:00:08.000Z";
    const row = (id: string, name: string, what: string, status: "running" | "success", output?: string) => ({
      id, at: t0, name, what, status, ...(output ? { output } : {}),
    });
    expect(await worker.on(task.id, "activity", {
      at: t0,
      toolCalls: 2,
      filesChanged: null,
      tools: [row("said-1", "Thinking", "进度A", "success", "进度A"), row("tool-a", "Read", "a.ts", "running"), row("said-2", "Thinking", "进度", "success", "进度"), row("tool-b", "Read", "b.ts", "running")],
    })).toEqual({ ok: true });
    expect(await worker.on(task.id, "activity", {
      at: t1,
      toolCalls: 0,
      filesChanged: null,
      tools: [row("tool-a", "Read", "a.ts", "success", "a"), { ...row("said-2", "Thinking", "进度B", "success", "进度B"), at: t1 }, row("tool-b", "Read", "b.ts", "success", "b")],
    })).toEqual({ ok: true });
    const listed = (await admin.get(url(`/tasks/${task.id}/tools`))).json().tools as AgentToolUse[];
    expect(listed.map((item) => item.id)).toEqual(["said-1", "tool-a", "said-2", "tool-b"]);
    expect(listed.find((item) => item.id === "said-2")).toMatchObject({ output: "进度B" });
    expect(listed.find((item) => item.id === "tool-a")?.at).toBe(t0);
  });

  it("upserts running -> success/error tool records in-place with duration, hierarchy, truncation, and redaction", async () => {
    const worker = await globalAgent("worker");
    const parent = await newTask(worker.id, { title: "Parent" });
    const child = await newTask(worker.id, { title: "Child", parentTaskId: parent.id, splitApproved: true });

    await run(worker.token, async ({ onActivity }) => {
      onActivity!({
        id: "call_01",
        name: "Bash",
        what: "Run auth check",
        status: "running",
        input: "$ curl -H 'Authorization: Bearer nta_secret999' https://accounts.google.com/o/oauth2/auth?code_challenge=abc&state=123",
      });
      await new Promise((r) => setTimeout(r, 80));
      onActivity!({
        id: "call_01",
        name: "",
        what: "",
        status: "success",
        output: `${"x".repeat(2500)}\nSet-Cookie: sid=supersecret`,
        truncated: true,
      });
      onActivity!({
        id: "call_02",
        name: "Read",
        what: "a.txt",
        status: "running",
      });
      // call_02 left running until executor returns -> auto-finalized to success on stop().
      return { summary: "done", tokensUsed: 2, costCentsUsed: 0 };
    });

    await expect.poll(async () => (await taskOf(child.id)).status, { timeout: 8000 }).toBe("in_review");
    const finalChild = await taskOf(child.id);
    const tools = finalChild.activity?.tools ?? [];
    // Exactly 2 records (call_01 updated in-place from running -> success, never duplicated).
    expect(tools).toHaveLength(2);
    expect(finalChild.activity?.toolCalls).toBe(2);

    const first = tools.find((t) => t.id === "call_01" || t.id?.startsWith("call_01-"))!;
    expect(first).toMatchObject({
      id: first.id,
      name: "Bash",
      what: "Run auth check",
      status: "success",
      truncated: true,
      taskId: child.id,
      parentTaskId: parent.id,
      agentId: worker.id,
      agentName: "worker",
      parentAgentId: null,
    });
    expect(first.startedAt).toBeTruthy();
    expect(first.finishedAt).toBeTruthy();
    expect(first.durationMs).toBeGreaterThanOrEqual(0);
    expect(first.input).toContain("Bearer [REDACTED]");
    expect(first.input).toContain("https://accounts.google.com/o/oauth2/auth?[REDACTED]");
    expect(first.input).not.toContain("nta_secret999");
    expect(first.input).not.toContain("code_challenge=abc");
    expect(first.output).toContain("Set-Cookie: [REDACTED]");
    expect(first.output).not.toContain("supersecret");
    expect(first.output!.length).toBeLessThanOrEqual(2000);

    const second = tools.find((t) => t.id === "call_02" || t.id?.startsWith("call_02-"))!;
    expect(second.status).toBe("interrupted");
    expect(second.statusReason).toBe("process_ended");
    expect(second.outputState).toBe("uncollected");
    expect(second.finishedAt).toBeTruthy();

    // Server converges running tools on pause and auto-repairs stuck historical running rows.
    const workerPause = await globalAgent("worker-pause");
    const pausedTask = await newTask(workerPause.id, { title: "Pause tool convergence" });
    expect(await workerPause.on(pausedTask.id, "claim")).toMatchObject({ task: { status: "claimed" } });
    expect(
      await workerPause.on(pausedTask.id, "activity", {
        at: new Date().toISOString(),
        toolCalls: 2,
        filesChanged: 0,
        tools: [
          { id: "t-ok", at: new Date().toISOString(), name: "Bash", what: "mkdir -p dist", status: "success", exitCode: 0, outputState: "empty", durationMs: 42 },
          { id: "t-hang", at: new Date(Date.now() - 33 * 60_000).toISOString(), name: "Bash", what: "Write shared message box", status: "running" },
        ],
      }),
    ).toEqual({ ok: true });
    await admin.post(url(`/tasks/${pausedTask.id}/pause`), {});
    const pausedTools = (await admin.get(url(`/tasks/${pausedTask.id}/tools`))).json().tools as AgentToolUse[];
    expect(pausedTools.find((t) => t.id === "t-ok")).toMatchObject({ status: "success", exitCode: 0, outputState: "empty", durationMs: 42 });
    expect(pausedTools.find((t) => t.id === "t-hang")).toMatchObject({ status: "interrupted", statusReason: "paused", outputState: "uncollected", ok: false });

    // Server also redacts OAuth URLs and tokens in blockedReason.
    const worker2 = await globalAgent("worker2");
    const blocked = await newTask(worker2.id, { title: "OAuth leak check" });
    await worker2.on(blocked.id, "claim");
    await worker2.on(blocked.id, "block", {
      reason: "Execution failed: visit https://accounts.google.com/o/oauth2/auth?client_secret=topsecret&code_challenge=xyz with Bearer sk-ant-secret123",
    });
    const blockedTask = await taskOf(blocked.id);
    expect(blockedTask.blockedReason).toContain("https://accounts.google.com/o/oauth2/auth?[REDACTED]");
    expect(blockedTask.blockedReason).toContain("Bearer [REDACTED]");
    expect(blockedTask.blockedReason).not.toContain("topsecret");
    expect(blockedTask.blockedReason).not.toContain("sk-ant-secret123");
  });
});

describe("persistent project members", () => {
  it("keeps agents on a project after tasks end, removes them with audit + eligibility revocation, and allows re-adding", async () => {
    const worker = await globalAgent("worker");
    const project = (await admin.post(url("/projects"), { name: "Alpha" })).json().project as AgentProject;
    const t1 = await newTask(worker.id, { projectId: project.id, title: "Done task" });
    await worker.on(t1.id, "claim");
    await worker.on(t1.id, "submit", { resultSummary: "ok" });
    await admin.post(url(`/tasks/${t1.id}/review`), { verdict: "approve", comment: "great" });

    // Still a persistent member after task is done.
    const projectsAfterDone = (await admin.get(url("/projects"))).json().projects as AgentProject[];
    expect(projectsAfterDone[0]!.memberAgentIds).toContain(worker.id);
    expect(projectsAfterDone[0]!.removedAgentIds).toEqual([]);

    // Also create a queued todo task before removing.
    const t2 = await newTask(worker.id, { projectId: project.id, title: "Queued task" });
    const removed = (await admin.delete(url(`/projects/${project.id}/members/${worker.id}`))).json().project as AgentProject;
    expect(removed.memberAgentIds).not.toContain(worker.id);
    expect(removed.removedAgentIds).toContain(worker.id);
    // Queued unstarted task was unassigned, historical task still belongs to worker.
    expect((await taskOf(t2.id)).assigneeAgentIds).toEqual([]);
    expect((await taskOf(t1.id)).assigneeAgentId).toBe(worker.id);
    // Cannot assign a new task to removed member.
    const refused = await admin.post(url("/tasks"), { title: "Blocked", acceptanceCriteria: "- ok", projectId: project.id, assigneeAgentIds: [worker.id] });
    expect(refused.statusCode).toBe(409);

    // Re-adding restores eligibility and logs audit event.
    const readded = (await admin.put(url(`/projects/${project.id}/members/${worker.id}`), {})).json().project as AgentProject;
    expect(readded.memberAgentIds).toContain(worker.id);
    expect(readded.removedAgentIds).toEqual([]);
    const t3 = await newTask(worker.id, { projectId: project.id, title: "After re-add" });
    expect(t3.assigneeAgentIds).toContain(worker.id);

    const ev = await eventsOf(`&project=${project.id}`);
    expect(ev.map((e) => e.eventType)).toEqual(expect.arrayContaining(["project_member_removed", "project_member_added"]));
  });
});
