import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgentRunner, type AgentRunnerConfig } from "@nootion/agent-runner";
import type { AgentChatInfo, AgentInfo, AgentMessageInfo, AgentProject, AgentTaskInfo } from "@nootion/shared";
import { buildAgentPrompt, buildResumePrompt, type CliExecutionInput } from "../../../packages/agent-runner/src/adapters.js";
import { makeApp, setupAdmin, type Client } from "./helpers.js";

let app: FastifyInstance;
let admin: Client;
let space: string;
let base: string;
const running: AgentRunner[] = [];

beforeEach(async () => {
  app = await makeApp();
  await app.listen({ port: 0, host: "127.0.0.1" });
  base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
  admin = await setupAdmin(app);
  space = (await admin.post("/api/workspaces", { name: "Team" })).json().workspace.id;
});
afterEach(async () => {
  await Promise.all(running.splice(0).map((r) => r.stop()));
  app.server.closeAllConnections();
  await app.close();
});

const url = (rest: string) => `/api/spaces/${space}/agents${rest}`;
async function agent(name: string, kind = "claude-code") {
  const { token, agent } = (await admin.post(url("/tokens"), { name, kind })).json() as { token: string; agent: AgentInfo };
  const api = async (method: "GET" | "POST", path: string, payload?: object) => {
    const res = await app.inject({ method, url: path, headers: { authorization: `Bearer ${token}` }, ...(payload ? { payload } : {}) });
    return { status: res.statusCode, ...(res.json() as Record<string, unknown>) } as { status: number; error?: string; task: AgentTaskInfo; [k: string]: any };
  };
  await api("POST", "/api/agents/heartbeat", { status: "idle" });
  return { id: agent.id, token, api, on: (id: string, what: string, body = {}) => api("POST", url(`/tasks/${id}/${what}`), body) };
}
const newTask = async (more: object = {}) => (await admin.post(url("/tasks"), { title: "T", acceptanceCriteria: "- ok", ...more })).json().task as AgentTaskInfo;
const taskOf = async (id: string) => (await admin.get(url(`/tasks/${id}`))).json().task as AgentTaskInfo;
const eventsOf = async (id: string) => ((await admin.get(url("/events"))).json().events as { eventType: string; taskId: string }[]).filter((e) => e.taskId === id);
const steps = (done: number) => ["Read the code", "Write it", "Test it", "Say so"].map((title, i) => ({ title, done: i < done }));

async function runner(token: string, config: Partial<AgentRunnerConfig>) {
  const r = new AgentRunner({
    baseUrl: base,
    agentToken: token,
    kind: "claude-code",
    repoDir: fs.mkdtempSync(path.join(os.tmpdir(), "nootion-handoff-")),
    heartbeatIntervalMs: 60_000,
    fallbackPollIntervalMs: 60_000,
    log: () => {},
    detectSession: () => ({ guiAvailable: true, reason: "", hint: "" }) as never,
    ...config,
  });
  running.push(r);
  await r.start();
  return r;
}

describe("a task that goes to another agent", () => {
  it("keeps one checklist per reporting agent and excludes internal records", async () => {
    const [a, b] = [await agent("A"), await agent("B")];
    const task = await newTask({ assigneeAgentIds: [a.id] });
    await a.on(task.id, "claim", { branch: "agent/a/task-1", worktree: "/tmp/w" });
    await a.on(task.id, "progress", { progressNote: "Starting", steps: steps(1) });
    await a.on(task.id, "progress", { progressNote: "Written", steps: steps(2) });
    const at = new Date().toISOString();
    expect((await a.on(task.id, "activity", { at, toolCalls: 1, filesChanged: 0, tools: [
      { id: "think-old", name: "Thinking", what: "internal", at },
      { id: "said-old", name: "Thinking", what: "public", at },
    ] })).status).toBe(200);
    expect((await taskOf(task.id)).activity?.tools.map((u) => u.id)).toEqual(["said-old"]);
    const read = async () => (await admin.get(url(`/tasks/${task.id}/tools`))).json().tools;
    expect(await read()).toMatchObject([{ name: "Plan", what: "2/4", agentId: a.id }, { id: "said-old" }]);
    expect((await a.on(task.id, "handoff", { toAgentId: b.id, handoffNote: "Continue" })).status).toBe(200);
    expect((await b.on(task.id, "claim")).task.assigneeAgentId).toBe(b.id);
    await b.on(task.id, "progress", { progressNote: "Tested", steps: steps(3) });
    expect(await read()).toMatchObject([{ agentId: a.id }, { id: "said-old" }, { agentId: b.id, what: "3/4" }]);
  });

  it("keeps its progress, steps, commits and tokens, over a chain of handoffs, and the first one can't go on with it", async () => {
    const [a, b] = [await agent("A"), await agent("B")];
    const task = await newTask({ assigneeAgentIds: [a.id] });
    await a.on(task.id, "claim", { branch: "agent/a/task-1", worktree: "/tmp/w" });
    await a.on(task.id, "progress", { progressNote: "Written", steps: steps(2), tokensDelta: 5000 });
    await a.on(task.id, "activity", { at: new Date().toISOString(), toolCalls: 3, filesChanged: 1, tools: [], commits: [{ id: "abc1234", title: "Write it" }], files: ["src/a.ts"] });

    // A person names another agent.
    const moved = (await admin.patch(url(`/tasks/${task.id}`), { assigneeAgentIds: [b.id] })).json().task as AgentTaskInfo;
    expect(moved).toMatchObject({ status: "handoff_pending", assigneeAgentId: a.id, pendingHandoffToAgentId: b.id, progressPercent: 50, tokensUsed: 5000, steps: steps(2) });
    expect(moved.handoff).toMatchObject({
      why: "reassigned", fromName: "A", toName: "B", percent: 50, number: 1, tokensUsed: 5000,
      done: ["Read the code", "Write it"], left: ["Test it", "Say so"], next: "Test it",
      branch: "agent/a/task-1", commits: [{ id: "abc1234", title: "Write it" }], files: ["src/a.ts"], acceptedAt: null,
    });
    // Whoever had it is told to stop.
    expect(await a.on(task.id, "progress", { progressNote: "More" })).toMatchObject({ status: 409, error: "task_handed_on" });
    expect(await a.on(task.id, "submit", { resultSummary: "Done" })).toMatchObject({ status: 409, error: "task_handed_on" });
    // A change of the card meanwhile moves nothing.
    expect((await admin.patch(url(`/tasks/${task.id}`), { priority: "high" })).json().task).toMatchObject({ status: "handoff_pending", assigneeAgentId: a.id, pendingHandoffToAgentId: b.id });

    expect((await b.on(task.id, "claim")).task).toMatchObject({ status: "in_progress", assigneeAgentId: b.id, progressPercent: 50, tokensUsed: 5000, steps: steps(2), branch: "agent/a/task-1" });
    await b.on(task.id, "progress", { progressNote: "Tested", steps: steps(3), tokensDelta: 700 });
    // Back to the first one, by the agent itself this time.
    await b.on(task.id, "handoff", { toAgentId: a.id, handoffNote: "Only the report is left." });
    const back = (await a.on(task.id, "claim")).task;
    expect(back).toMatchObject({ status: "in_progress", assigneeAgentId: a.id, progressPercent: 75, tokensUsed: 5700 });
    // The total goes on, and stays apart by agent.
    expect(back.usageBy.map((u) => [u.name, u.totalTokens]).sort()).toEqual([["A", 5000], ["B", 700]]);
    expect(back.handoff).toMatchObject({ why: "asked", number: 2, fromName: "B", toName: "A", left: ["Say so"], note: "Only the report is left.", tokensUsed: 5700 });
    expect((await eventsOf(task.id)).filter((e) => e.eventType.startsWith("task_handoff")).map((e) => e.eventType).sort()).toEqual([
      "task_handoff_accepted", "task_handoff_accepted", "task_handoff_requested", "task_handoff_requested",
    ]);
  });

  it("hands a running task on when its model or effort changes, and leaves the card when the next agent cannot take it", async () => {
    const [a, b] = [await agent("A"), await agent("B")];
    const task = await newTask({ assigneeAgentIds: [a.id], effort: "low" });
    await a.on(task.id, "claim");
    await a.on(task.id, "progress", { progressNote: "Half", steps: steps(2) });
    const retuned = (await admin.patch(url(`/tasks/${task.id}`), { effort: "high" })).json().task as AgentTaskInfo;
    expect(retuned).toMatchObject({ status: "handoff_pending", assigneeAgentId: a.id, pendingHandoffToAgentId: a.id, effort: "high", progressPercent: 50 });
    expect((await a.on(task.id, "claim")).task).toMatchObject({ status: "in_progress", effort: "high", assigneeAgentId: a.id });

    await admin.patch(url(`/${b.id}`), { paused: true });
    const refused = await admin.patch(url(`/tasks/${task.id}`), { assigneeAgentIds: [b.id] });
    expect(refused.statusCode).toBe(409);
    expect(await taskOf(task.id)).toMatchObject({ status: "in_progress", assigneeAgentId: a.id, pendingHandoffToAgentId: null, effort: "high" });
  });

  it("drops a model the next agent lacks, refuses one named that it lacks, and lets a nearly used up agent finish its run", async () => {
    const [a, b] = [await agent("A"), await agent("B")];
    await a.api("POST", "/api/agents/heartbeat", { tuning: { model: true, models: [{ id: "grok-4.7" }], efforts: ["low", "high"] } });
    await b.api("POST", "/api/agents/heartbeat", { tuning: { model: true, models: [{ id: "claude-opus-5-6" }], efforts: ["low", "high"] } });
    const task = await newTask({ assigneeAgentIds: [a.id], model: "grok-4.7" });
    await a.on(task.id, "claim");
    await a.on(task.id, "progress", { progressNote: "Half" });
    expect((await admin.patch(url(`/tasks/${task.id}`), { model: "no-such-model" })).statusCode).toBe(400);
    expect(await taskOf(task.id)).toMatchObject({ status: "in_progress", model: "grok-4.7" });

    await a.api("POST", "/api/agents/heartbeat", { quota: { state: "low", reason: "limit", resetsAt: null } });
    expect((await admin.patch(url(`/tasks/${task.id}`), { effort: "high" })).json().task).toMatchObject({ status: "in_progress", effort: "high", pendingHandoffToAgentId: null });

    const moved = await admin.patch(url(`/tasks/${task.id}`), { assigneeAgentIds: [b.id] });
    expect(moved.statusCode).toBe(200);
    expect(moved.json().task).toMatchObject({ status: "handoff_pending", pendingHandoffToAgentId: b.id, model: "" });
  });

  it("whose plan is used up goes on elsewhere; there again, the first one hears that, and gets nothing to do", async () => {
    const [a, b] = [await agent("A"), await agent("B")];
    const task = await newTask({ assigneeAgentIds: [a.id] });
    await a.on(task.id, "claim");
    await a.on(task.id, "progress", { progressNote: "Half", steps: steps(2), tokensDelta: 100 });
    await a.api("POST", "/api/agents/heartbeat", { quota: { state: "exhausted", reason: "limit", resetsAt: null } });
    expect(await taskOf(task.id)).toMatchObject({ status: "blocked", waitsFor: "quota" });
    const moved = (await admin.patch(url(`/tasks/${task.id}`), { assigneeAgentIds: [b.id] })).json().task as AgentTaskInfo;
    expect(moved).toMatchObject({ status: "handoff_pending", handoff: { why: "quota", stoppedBy: "Quota exhausted: A" } });
    await b.on(task.id, "claim");
    await b.on(task.id, "submit", { resultSummary: "Done" });
    expect((await taskOf(task.id)).status).toBe("done");

    await a.api("POST", "/api/agents/heartbeat", { quota: null });
    expect(await taskOf(task.id)).toMatchObject({ status: "done", assigneeAgentId: b.id });
    const { messages } = (await a.api("GET", url("/messages/inbox"))) as unknown as { messages: AgentMessageInfo[] };
    expect(messages.map((m) => m.body).join()).toMatch(/leave it to them[\s\S]*"T"[\s\S]*done by B/);
    expect(await a.on(task.id, "claim")).toMatchObject({ status: 409 });
  });

  it("is read from where it stands: measured against starting anew", async () => {
    const [a, b] = [await agent("A"), await agent("B")];
    const page = (await admin.post("/api/pages", { workspaceId: space, title: "Spec" })).json().page.id as string;
    const task = await newTask({ assigneeAgentIds: [a.id], relatedPageIds: [page], description: "Build the export. ".repeat(20) });
    await a.on(task.id, "claim", { branch: "agent/a/t", worktree: "/tmp/w" });
    for (let i = 0; i < 12; i++) await admin.post(url("/messages"), { taskId: task.id, body: `Note ${i}: ${"what was found out about the export and its formats ".repeat(12)}` });
    const packFor = async (who: typeof a) => ((await who.api("GET", url(`/tasks/${task.id}/context`))) as any).contextPack;
    const input = (contextPack: unknown) => ({ kind: "claude-code", mode: "implement", worktreePath: "/tmp/w", branch: "agent/a/t", mcpUrl: "", agentToken: "", contextPack }) as CliExecutionInput;
    await a.on(task.id, "progress", { progressNote: "Written", steps: steps(2), tokensDelta: 60_000 });
    await admin.patch(url(`/tasks/${task.id}`), { assigneeAgentIds: [b.id] });
    await b.on(task.id, "claim");
    await admin.post(url("/messages"), { taskId: task.id, body: "Also as CSV, please." });

    const pack = await packFor(b);
    const prompt = buildAgentPrompt(input(pack));
    expect(prompt).toContain("Where It Stands (handoff 1, from A)");
    expect(prompt).toContain("Next step: Test it");
    expect(prompt).toContain("Also as CSV, please.");
    // What was said before is in what its person added, in short, and not once more as a discussion.
    expect(pack.discussionSummary.recentMessages.filter((m: AgentMessageInfo) => m.body.startsWith("Note"))).toHaveLength(0);
    // What starting anew would have cost is what the first one used; what is read twice is this prompt.
    const again = Math.round(prompt.length / 4);
    if (process.env.MEASURE) fs.writeFileSync(process.env.MEASURE, prompt);
    expect(again).toBeLessThan(60_000 * 0.2);
    expect(buildResumePrompt(input(pack))).toContain("Don't do again what is done");
  });
});

describe("pausing a task", () => {
  it("ends the run at once, keeps what it used and its session, and goes on in it when resumed", async () => {
    const a = await agent("A");
    const seen: { sessionId?: string; resumed: boolean }[] = [];
    let ended = 0;
    await runner(a.token, {
      executor: async ({ signal, onProgress, sessionId, contextPack }) => {
        seen.push({ sessionId, resumed: !!contextPack.task.handoff });
        if (seen.length > 1) return { summary: "Done", tokensUsed: 50, costCentsUsed: 0 };
        onProgress!({ sessionId: "session-12345" });
        onProgress!({ tokens: 1234 });
        await new Promise<void>((_, no) => signal!.addEventListener("abort", () => (ended++, no(new Error("ended")))));
        throw new Error("never");
      },
    });
    const task = await newTask({ assigneeAgentIds: [a.id] });
    await expect.poll(() => seen.length, { timeout: 5000 }).toBe(1);
    const at = Date.now();
    const paused = (await admin.post(url(`/tasks/${task.id}/pause`))).json().task as AgentTaskInfo;
    expect(paused).toMatchObject({ status: "paused", paused: { from: "in_progress", byName: expect.any(String), at: expect.any(String) } });
    await expect.poll(() => ended, { timeout: 5000 }).toBe(1);
    // Told by the push, not with the next heartbeat (a minute here).
    expect(Date.now() - at).toBeLessThan(2000);
    await expect.poll(async () => (await taskOf(task.id)).tokensUsed, { timeout: 5000 }).toBe(1234);
    expect(seen).toHaveLength(1);

    expect((await admin.post(url(`/tasks/${task.id}/resume`))).json().task).toMatchObject({ status: "in_progress", paused: null, tokensUsed: 1234 });
    await expect.poll(async () => (await taskOf(task.id)).status, { timeout: 5000 }).toBe("done");
    expect(seen).toEqual([{ sessionId: undefined, resumed: false }, { sessionId: "session-12345", resumed: true }]);
    expect((await taskOf(task.id)).tokensUsed).toBe(1284);
    expect((await eventsOf(task.id)).map((e) => e.eventType)).toEqual(expect.arrayContaining(["task_paused", "task_resumed"]));
  });

  it("keeps one that waits its turn from being taken, and a handoff to be taken until it is resumed", async () => {
    const [a, b] = [await agent("A"), await agent("B")];
    const task = await newTask({ assigneeAgentIds: [a.id] });
    await admin.post(url(`/tasks/${task.id}/pause`));
    expect(await a.on(task.id, "claim")).toMatchObject({ status: 409, error: "task_paused" });
    expect((await admin.post(url(`/tasks/${task.id}/resume`))).json().task.status).toBe("todo");
    await a.on(task.id, "claim");
    await a.on(task.id, "progress", { progressNote: "Half", steps: steps(1) });
    await admin.post(url(`/tasks/${task.id}/pause`));
    expect((await admin.patch(url(`/tasks/${task.id}`), { assigneeAgentIds: [b.id] })).json().task).toMatchObject({ status: "paused", pendingHandoffToAgentId: b.id });
    expect(await b.on(task.id, "claim")).toMatchObject({ status: 409, error: "task_paused" });
    expect((await admin.post(url(`/tasks/${task.id}/resume`))).json().task.status).toBe("handoff_pending");
    expect((await b.on(task.id, "claim")).task).toMatchObject({ status: "in_progress", progressPercent: 25 });
    // The agent at work doesn't stop its own task.
    expect(await b.on(task.id, "pause")).toMatchObject({ status: 403 });
  });
});

describe("tasks nobody has to review", () => {
  it("are those a person makes themselves, unless the project, the task or a named reviewer says otherwise", async () => {
    const [a, b] = [await agent("A"), await agent("B")];
    expect((await newTask()).skipReview).toBe(true);
    expect((await newTask({ skipReview: false })).skipReview).toBe(false);
    expect((await newTask({ reviewerAgentId: b.id })).skipReview).toBe(false);
    const project = (await admin.post(url("/projects"), { name: "P" })).json().project as AgentProject;
    expect(project.skipReview).toBe(true);
    await admin.patch(url(`/projects/${project.id}`), { skipReview: false });
    expect((await newTask({ projectId: project.id })).skipReview).toBe(false);

    // Made by an agent, or by an app through a person's token: whoever gave it reviews it.
    const given = (await a.api("POST", url("/tasks"), { independentDelivery: "A separately testable fixture", splitBenefit: "Independently review the fixture", title: "T", acceptanceCriteria: "- ok", assigneeAgentIds: [b.id] })).task;
    expect(given.skipReview).toBe(false);
    // The agent that gives it may say that nobody has to, but not against a project whose work a person wants reviewed.
    const gives = async (more: object) => (await a.api("POST", url("/tasks"), { independentDelivery: "A separately testable fixture", splitBenefit: "Independently review the fixture", title: "T", acceptanceCriteria: "- ok", ...more })).task;
    expect((await gives({ skipReview: true })).skipReview).toBe(true);
    expect((await gives({ skipReview: true, projectId: project.id })).skipReview).toBe(false);

    // Given and done by the same agent, it is still reviewed, by whoever gave it; done for someone else, it isn't its to accept.
    const own = await gives({ assigneeAgentIds: [a.id] });
    await a.on(own.id, "claim");
    expect((await a.on(own.id, "submit", { resultSummary: "Done" })).task).toMatchObject({ status: "in_review", reviewerAgentId: a.id });
    expect((await a.on(own.id, "review", { verdict: "approve", comment: "ok" })).task.status).toBe("done");
    const others = (await b.api("POST", url("/tasks"), { independentDelivery: "A separately testable fixture", splitBenefit: "Independently review the fixture", title: "T", acceptanceCriteria: "- ok", assigneeAgentIds: [a.id] })).task;
    await a.on(others.id, "claim");
    expect((await a.on(others.id, "submit", { resultSummary: "Done" })).task).toMatchObject({ status: "in_review", reviewerAgentId: b.id });
    expect(await a.on(others.id, "review", { verdict: "approve", comment: "ok" })).toMatchObject({ status: 403, error: "self_review_forbidden" });
    await b.on(given.id, "claim");
    expect((await b.on(given.id, "submit", { resultSummary: "Done" })).task).toMatchObject({ status: "in_review", reviewerAgentId: a.id });

    // Done at once, and what waited for it can begin.
    const first = await newTask({ assigneeAgentIds: [a.id] });
    const second = await newTask({ assigneeAgentIds: [a.id], dependsOn: [first.id] });
    await a.on(first.id, "claim");
    expect((await a.on(first.id, "submit", { resultSummary: "Done" })).task).toMatchObject({ status: "done", reviewerAgentId: null });
    expect((await a.on(second.id, "claim")).status).toBe(200);
  });

  it("are merged and pushed by the runner as soon as they are submitted", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nootion-merge-"));
    const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
    git(root, "init", "-q", "--bare", "origin.git");
    git(root, "clone", "-q", "origin.git", "repo");
    const repo = path.join(root, "repo");
    for (const [k, v] of [["user.name", "T"], ["user.email", "t@example.com"], ["nootion.mergeInto", "develop"]]) git(repo, "config", k!, v!);
    git(repo, "checkout", "-q", "-b", "develop");
    git(repo, "commit", "-q", "--allow-empty", "-m", "Start");
    git(repo, "push", "-q", "origin", "develop");
    const a = await agent("A");
    await runner(a.token, {
      repoDir: repo,
      isolateWorktree: true,
      executor: async ({ worktreePath }) => {
        fs.writeFileSync(path.join(worktreePath, "new.txt"), "x");
        git(worktreePath, "add", "new.txt");
        git(worktreePath, "commit", "-q", "-m", "Add new.txt");
        return { summary: "Done", tokensUsed: 1, costCentsUsed: 0 };
      },
    });
    const task = await newTask({ assigneeAgentIds: [a.id] });
    await expect.poll(async () => (await taskOf(task.id)).status, { timeout: 8000 }).toBe("done");
    await expect.poll(() => git(path.join(root, "origin.git"), "log", "--format=%s", "develop"), { timeout: 8000 }).toContain("Add new.txt");
    // What it committed is known, for whoever would have gone on.
    expect((await taskOf(task.id)).activity?.commits).toMatchObject([{ title: "Add new.txt" }]);
  }, 20_000);
});

describe("the plans of agents", () => {
  it("are looked at when a person asks for it", async () => {
    const a = await agent("A");
    let asked = 0;
    let heard = false;
    await runner(a.token, { askPlan: async () => void asked++, plan: () => null, log: (_, text) => void (heard ||= text.startsWith("Listening")) });
    await expect.poll(() => heard).toBe(true);
    expect(asked).toBe(1);
    const shown = async () => ((await admin.get(url(""))).json().agents as AgentInfo[]).find((x) => x.id === a.id)!;
    const before = (await shown()).planCheckedAt;
    expect((await admin.post(url("/refresh-plans"))).json()).toEqual({ asked: 1 });
    await expect.poll(() => asked).toBe(2);
    await expect.poll(async () => (await shown()).planCheckedAt).not.toBe(before);
    expect(new Date((await shown()).planCheckedAt!).getTime()).toBeGreaterThan(Date.now() - 5000);
  });

  it("come with what the command line takes by itself, as that changes", async () => {
    const a = await agent("A");
    const tuning = { model: true, models: [{ id: "claude-opus-5-6" }], efforts: ["low", "medium"] };
    const r = await runner(a.token, { tuning: async () => tuning, defaults: () => ({ model: "claude-opus-5-6", effort: "medium" }) });
    const shown = async () => ((await admin.get(url(""))).json().agents as AgentInfo[]).find((x) => x.id === a.id)!.tuning?.defaults;
    await expect.poll(shown).toEqual({ model: "claude-opus-5-6", effort: "medium" });
    expect(r.id).toBe(a.id);
  });
});

describe("conversations with agents", () => {
  /** After its first answer, an agent is asked for a name for the conversation as well. */
  const naming = (prompt?: string) => !!prompt?.startsWith("Name the conversation");
  const unnamed = { text: "", tokensUsed: 0, costCentsUsed: 0 };
  const chat = async (body: object) => (await admin.post(url("/chats"), body)).json().chat as AgentChatInfo;
  const say = async (id: string, body: string, more = {}) => (await admin.post(url(`/chats/${id}/messages`), { body, ...more })).json().message as AgentMessageInfo;
  const read = async (id: string) => (await admin.get(url(`/chats/${id}`))).json() as { chat: AgentChatInfo; messages: AgentMessageInfo[]; tasks: Record<string, AgentTaskInfo[]> };
  const answers = async (id: string, count: number) => {
    await expect.poll(async () => (await read(id)).messages.filter((m) => m.fromType === "agent").length, { timeout: 5000 }).toBe(count);
    return read(id);
  };

  it("go on with another agent and model, know what was said, and say it over again", async () => {
    const [a, b] = [await agent("A"), await agent("B")];
    const project = (await admin.post(url("/projects"), { name: "Shop", rules: "Codex stays out." })).json().project as AgentProject;
    await admin.post("/api/memory", { scope: "project", projectId: project.id, kind: "decision", title: "Prices in euro", body: "Always." });
    const prompts: { by: string; prompt: string; model?: string }[] = [];
    for (const [by, x] of [["A", a], ["B", b]] as const) {
      await runner(x.token, { answerer: async ({ prompt, tune }) => naming(prompt) ? unnamed : (prompts.push({ by, prompt: prompt!, model: tune?.model }), { text: `Answer ${prompts.length} by ${by}`, tokensUsed: 3, costCentsUsed: 0 }) });
    }
    const { id } = await chat({ projectId: project.id, agentId: a.id });
    const first = await say(id, "Which currency?");
    expect((await answers(id, 1)).chat).toMatchObject({ title: "Which currency", waiting: false });
    expect(prompts[0]!.prompt).toMatch(/project "Shop"[\s\S]*Codex stays out[\s\S]*Prices in euro[\s\S]*Which currency\?/);

    await admin.patch(url(`/chats/${id}`), { agentId: b.id, model: "claude-haiku-5-5" });
    await say(id, "And with tax?");
    await answers(id, 2);
    expect(prompts[1]).toMatchObject({ by: "B", model: "claude-haiku-5-5" });
    expect(prompts[1]!.prompt).toMatch(/Which currency\?[\s\S]*Answer 1 by A[\s\S]*And with tax\?/);

    // Said over again from the first message: what came after it is gone, for the next answer too.
    await say(id, "Which language?", { replaceId: first.id });
    const now = await answers(id, 1);
    expect(now.messages.map((m) => m.body)).toEqual(["Which language?", "Answer 3 by B"]);
    expect(prompts[2]!.prompt).not.toContain("And with tax?");
    // Beside the talk of the tasks, and only for whose it is.
    expect(((await admin.get(url("/messages/thread?projectId=" + project.id))).json().messages as unknown[]).length).toBe(0);
    expect(await a.api("GET", url(`/chats/${id}`))).toMatchObject({ status: 403 });
  });

  it("tell what was used by each agent with each model, never mixed", async () => {
    const [a, b] = [await agent("A"), await agent("B")];
    for (const x of [a, b]) await runner(x.token, { answerer: async ({ prompt }) => naming(prompt) ? unnamed : ({ text: "Fine.", tokensUsed: 3, inputTokens: 2, outputTokens: 1, costCentsUsed: 0 }) });
    const { id } = await chat({ agentId: a.id, model: "claude-opus-5-6" });
    const usage = async () => (await admin.get(url(`/chats/${id}`))).json().usageBy;
    expect(await usage()).toEqual([]);
    const turns = [{}, { agentId: b.id, model: "claude-haiku-5-5" }, {}, { model: "claude-opus-5-6" }];
    for (const [i, change] of turns.entries()) {
      if (Object.keys(change).length) await admin.patch(url(`/chats/${id}`), change);
      await say(id, `Part ${i}`);
      await answers(id, i + 1);
    }
    expect(await usage()).toEqual([
      { agentId: a.id, name: "A", model: "claude-opus-5-6", inputTokens: 2, outputTokens: 1, totalTokens: 3 },
      { agentId: b.id, name: "B", model: "claude-haiku-5-5", inputTokens: 4, outputTokens: 2, totalTokens: 6 },
      { agentId: b.id, name: "B", model: "claude-opus-5-6", inputTokens: 2, outputTokens: 1, totalTokens: 3 },
    ]);
    // The same for what the agent used today.
    const today = (await admin.get(url(""))).json().agents.find((x: AgentInfo) => x.id === b.id).budget;
    expect(today).toMatchObject({ tokensUsedToday: 9, byModel: { "claude-haiku-5-5": { inputTokens: 4, outputTokens: 2, totalTokens: 6 } } });
  });

  it("are summed up when they get long, with what was decided", async () => {
    const a = await agent("A");
    const prompts: string[] = [];
    await runner(a.token, {
      answerer: async ({ prompt }) => {
        prompts.push(prompt!);
        return { text: prompt!.startsWith("Sum up") ? "Decided: SQLite, since it is one file." : "Fine.", tokensUsed: 1, costCentsUsed: 0 };
      },
    });
    const { id } = await chat({ agentId: a.id });
    for (let i = 0; i < 5; i++) {
      await say(id, `Part ${i} ${"x".repeat(6000)}`);
      await answers(id, i + 1);
    }
    const first = await read(id);
    expect(first.chat.summary).toBe("");
    for (let i = 5; i < 7; i++) {
      await say(id, `Part ${i} ${"x".repeat(6000)}`);
      await answers(id, i + 1);
    }
    const { chat: now, messages } = await read(id);
    expect(now.summary).toContain("Decided: SQLite");
    expect(now.summary).toContain(first.messages[0]!.id);
    expect(messages).toHaveLength(14);
    const last = prompts.at(-1)!;
    expect(last).toContain("Decided: SQLite");
    expect(last).not.toContain("Part 0");
    expect(last).toContain("Part 1");
    expect(last).toContain("Part 6");
  });

  it("make tasks for whoever has enough of their plan left, and say why", async () => {
    const [a, b, c] = [await agent("A"), await agent("B"), await agent("C")];
    const plan = (usedPercent: number) => ({ plan: { at: new Date().toISOString(), windows: [{ name: "", minutes: 300, usedPercent, resetsAt: null }] } });
    const tuning = { model: true, models: [{ id: "claude-opus-5-6" }, { id: "claude-haiku-5-5" }], efforts: ["low", "medium", "high"] };
    await b.api("POST", "/api/agents/heartbeat", { ...plan(96), tuning });
    await c.api("POST", "/api/agents/heartbeat", { ...plan(80), tuning });
    await runner(a.token, {
      answerer: async () => ({
        text: `I split it.\n\`\`\`json\n${JSON.stringify({
          tasks: [
            { title: "Build it", description: "The form", acceptance: "- [ ] ok", independentDelivery: "A working form", splitBenefit: "Can verify the form without the check", agents: ["B", "C"], why: "Knows forms." },
            { title: "Check it", independentDelivery: "A checked form", splitBenefit: "Can review the check separately", agents: ["C"], after: [1], model: "claude-opus-5-6" },
          ],
          memory: [{ kind: "decision", title: "One form for all", body: "Less to keep." }],
        })}\n\`\`\``,
        tokensUsed: 1,
        costCentsUsed: 0,
      }),
    });
    const { id } = await chat({ agentId: a.id });
    const asked = await say(id, "Build the form and check it.");
    const { messages, tasks } = await answers(id, 1);
    expect(messages.at(-1)!.body).toBe("I split it.");
    const [build, check] = tasks[asked.id]!;
    // B has 4 % left: it goes to C, which has 20 %, and saves.
    expect(build).toMatchObject({ title: "Build it", assigneeAgentId: c.id, model: "claude-haiku-5-5", createdById: a.id });
    expect(build!.dispatchNote).toMatch(/^Knows forms\. B .*C.*20%/);
    expect(check).toMatchObject({ assigneeAgentId: c.id, model: "claude-opus-5-6", dependsOn: [build!.id] });
    const { entries } = (await admin.get(`/api/memory?spaceId=${space}`)).json() as { entries: { title: string }[] };
    expect(entries.map((e) => e.title)).toContain("One form for all");
  });

  it("reuses the CLI session across turns with incremental prompts, and runs new tasks with updated agent presets", async () => {
    const a = await agent("A");
    const project = (await admin.post(url("/projects"), { name: "Shop", rules: "Follow DESIGN.md strictly.\n".repeat(20) })).json().project as AgentProject;
    await admin.post("/api/memory", { scope: "project", projectId: project.id, kind: "decision", title: "Flat UI", body: "Zero gradients, CLS near zero." });

    const tuning = {
      model: true,
      models: [
        { id: "claude-opus-5-6", efforts: ["low", "medium", "high"] },
        { id: "claude-sonnet-4-6", efforts: ["low", "medium", "high"] },
        { id: "claude-haiku-4-5", efforts: ["low", "medium"] },
      ],
      efforts: ["low", "medium", "high"],
    };
    const chatCalls: { prompt: string; sessionId?: string }[] = [];
    const execTunes: { title: string; model?: string; effort?: string }[] = [];
    await runner(a.token, {
      tuning: async () => tuning,
      answerer: async ({ prompt, sessionId }) => {
        if (naming(prompt)) return unnamed;
        chatCalls.push({ prompt: prompt!, sessionId });
        return { text: `Reply ${chatCalls.length}`, tokensUsed: 10, costCentsUsed: 0, sessionId: "sess-chat-12345678" };
      },
      executor: async ({ contextPack, tune }) => {
        execTunes.push({ title: contextPack.task.title, model: tune?.model, effort: tune?.effort });
        return { summary: "Done.\n测试：已跑相关测试；未跑全量。", tokensUsed: 50, costCentsUsed: 0, testResult: "已跑相关测试；未跑全量。" };
      },
    });

    // Turn 1: fresh session with full rules + memory; Turn 2: reuses session with incremental prompt only.
    const { id } = await chat({ projectId: project.id, agentId: a.id });
    await say(id, "What are the UI rules?");
    await answers(id, 1);
    await say(id, "And how about dark mode?");
    await answers(id, 2);

    expect(chatCalls[0]!.sessionId).toBeUndefined();
    expect(chatCalls[0]!.prompt).toContain("Follow DESIGN.md strictly.");
    expect(chatCalls[1]!.sessionId).toBe("sess-chat-12345678");
    expect(chatCalls[1]!.prompt).toContain("And how about dark mode?");
    expect(chatCalls[1]!.prompt).not.toContain("Follow DESIGN.md strictly.");
    expect(chatCalls[1]!.prompt.length).toBeLessThan(chatCalls[0]!.prompt.length * 0.4);

    // Update agent default + simple preset and verify a new task actually executes with the new preset.
    await admin.patch(url(`/${a.id}`), {
      model: "claude-sonnet-4-6",
      effort: "medium",
      presets: { simple: { model: "claude-haiku-4-5", effort: "low" } },
    });
    const tSimple = await newTask({ title: "翻译按钮文案", assigneeAgentIds: [a.id] });
    await expect.poll(() => execTunes.find((e) => e.title === tSimple.title), { timeout: 5000 }).toEqual({
      title: "翻译按钮文案",
      model: "claude-haiku-4-5",
      effort: "low",
    });
  }, 15_000);

  it("posts deduplicated status receipts back to the originating chat on blocked, in_review, and done without triggering loops", async () => {
    const [a, b] = [await agent("A"), await agent("B")];
    let chatAnswers = 0;
    await runner(a.token, {
      answerer: async ({ prompt }) => {
        if (naming(prompt)) return unnamed;
        chatAnswers++;
        return {
          text: `Dispatched to B.\n\`\`\`json\n${JSON.stringify({
            tasks: [{ title: "Ship feature", description: "Implement it", acceptance: "- [ ] works", independentDelivery: "A shipped feature", splitBenefit: "Can review the feature on its own", agents: ["B"], why: "Owns it." }],
            memory: [],
          })}\n\`\`\``,
          tokensUsed: 1,
          costCentsUsed: 0,
        };
      },
    });

    const { id } = await chat({ agentId: a.id });
    const asked = await say(id, "Please ship the feature.");
    const afterAsk = await answers(id, 1);
    const task = afterAsk.tasks[asked.id]![0]!;
    expect(task).toMatchObject({ title: "Ship feature", assigneeAgentId: b.id });
    expect(chatAnswers).toBe(1);

    // A live agent gets a wake-up instead of a static receipt.
    await admin.patch(url("/" + a.id), { paused: true });
    // Claim and block -> receipt written once; duplicate block with same reason is deduplicated.
    await b.api("POST", url(`/tasks/${task.id}/claim`), {});
    await b.api("POST", url(`/tasks/${task.id}/block`), { reason: "Waiting on API schema" });
    await b.api("POST", url(`/tasks/${task.id}/block`), { reason: "Waiting on API schema" });

    const afterBlock = await read(id);
    const blockReceipts = afterBlock.messages.filter((m) => m.id.startsWith("rcpt-"));
    expect(blockReceipts).toHaveLength(1);
    expect(blockReceipts[0]!.body).toContain("Ship feature");
    expect(blockReceipts[0]!.body).toContain("Waiting on API schema");
    expect(afterBlock.tasks[asked.id]![0]!.status).toBe("blocked");
    // Receipt must not leak into the task's own thread.
    const taskThread = (await admin.get(url(`/messages/thread?taskId=${task.id}`))).json().messages as AgentMessageInfo[];
    expect(taskThread.some((m) => m.id.startsWith("rcpt-"))).toBe(false);

    // Unblock, claim, and submit for review -> in_review receipt written.
    await admin.post(url(`/tasks/${task.id}/unblock`), { note: "Schema ready" });
    await b.api("POST", url(`/tasks/${task.id}/claim`), {});
    await b.api("POST", url(`/tasks/${task.id}/submit`), {
      resultSummary: "Implemented feature and added unit tests.",
      branch: "develop",
      testResult: "3 passed",
    });

    const afterSubmit = await read(id);
    const submitReceipts = afterSubmit.messages.filter((m) => m.id.startsWith("rcpt-"));
    expect(submitReceipts).toHaveLength(2);
    expect(submitReceipts[1]!.body).toContain("Ship feature");
    expect(submitReceipts[1]!.body).toContain("Implemented feature and added unit tests.");
    expect(submitReceipts[1]!.body).toContain("develop");
    expect(afterSubmit.tasks[asked.id]![0]!.status).toBe("in_review");

    // Approve -> done receipt written; patching status=done again does not duplicate.
    await admin.post(url(`/tasks/${task.id}/review`), { verdict: "approve", comment: "LGTM, merged." });
    await admin.patch(url(`/tasks/${task.id}`), { status: "done" });

    const afterDone = await read(id);
    const doneReceipts = afterDone.messages.filter((m) => m.id.startsWith("rcpt-"));
    expect(doneReceipts).toHaveLength(3);
    expect(doneReceipts[2]!.body).toContain("Ship feature");
    expect(doneReceipts[2]!.body).toContain("LGTM, merged.");
    expect(afterDone.tasks[asked.id]![0]!.status).toBe("done");
    expect(afterDone.chat.waiting).toBe(false);

    // Ensure no receipt triggered the chat agent runner to answer again.
    await new Promise((r) => setTimeout(r, 250));
    expect(chatAnswers).toBe(1);
  });

  it("writes only a single done receipt when a chat-dispatched skipReview task is submitted", async () => {
    const [a, b] = [await agent("A"), await agent("B")];
    await runner(a.token, {
      answerer: async () => ({
        text: `On it.\n\`\`\`json\n${JSON.stringify({
          tasks: [{ title: "Quick fix", description: "Fix typo", acceptance: "- [ ] fixed", independentDelivery: "A typo fix", splitBenefit: "Can accept the fix separately", agents: ["B"], why: "Fast." }],
          memory: [],
        })}\n\`\`\``,
        tokensUsed: 1,
        costCentsUsed: 0,
      }),
    });

    const { id } = await chat({ agentId: a.id });
    const asked = await say(id, "Fix the typo.");
    const afterAsk = await answers(id, 1);
    const task = afterAsk.tasks[asked.id]![0]!;

    await admin.patch(url("/" + a.id), { paused: true });
    await admin.patch(url(`/tasks/${task.id}`), { skipReview: true });
    await b.api("POST", url(`/tasks/${task.id}/claim`), {});
    await b.api("POST", url(`/tasks/${task.id}/submit`), { resultSummary: "Fixed typo in header." });

    const afterSubmit = await read(id);
    const receipts = afterSubmit.messages.filter((m) => m.id.startsWith("rcpt-"));
    expect(receipts).toHaveLength(1);
    expect(receipts[0]!.body).toContain("Quick fix");
    expect(receipts[0]!.body).toContain("Fixed typo in header.");
    expect(afterSubmit.tasks[asked.id]![0]!.status).toBe("done");
  });
});
