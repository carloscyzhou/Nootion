import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { AgentRunner, type AgentExecutor } from "@nootion/agent-runner";
import { TASKS_AT_ONCE, type AgentInfo, type AgentTaskInfo } from "@nootion/shared";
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
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nootion-concurrency-")));
});
afterEach(async () => {
  await Promise.all(runners.splice(0).map((r) => r.stop()));
  await app.close();
  fs.rmSync(root, { recursive: true, force: true });
});

const url = (rest = "") => `/api/spaces/${team}/agents${rest}`;
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const agentOf = async (id: string) => ((await admin.get(url())).json().agents as AgentInfo[]).find((a) => a.id === id)!;
const taskOf = async (id: string) => (await admin.get(url(`/tasks/${id}`))).json().task as AgentTaskInfo;
const newTask = async (title: string, agentId: string, more = {}) =>
  (await admin.post(url("/tasks"), { title, acceptanceCriteria: "- ok", skipReview: false, assigneeAgentIds: [agentId], ...more })).json().task as AgentTaskInfo;
const status = (id: string, wanted: string) => expect.poll(async () => (await taskOf(id)).status, { timeout: 8000 }).toBe(wanted);

async function globalAgent(name: string) {
  const { token, agent } = (await admin.post(url("/tokens"), { name, kind: "codex" })).json() as { token: string; agent: AgentInfo };
  const api = async (at: string, payload = {}) => (await app.inject({ method: "POST", url: at, headers: { authorization: `Bearer ${token}` }, payload })).json();
  await api("/api/agents/heartbeat", { status: "idle" });
  return { token, id: agent.id, api, claim: (id: string) => api(url(`/tasks/${id}/claim`)) };
}

/** A repository whose accepted work goes into `develop` of its origin. */
function repository() {
  const [origin, repo] = [path.join(root, "origin.git"), path.join(root, "repo")];
  git(root, "init", "-q", "--bare", "-b", "develop", origin);
  git(root, "clone", "-q", origin, repo);
  for (const [k, v] of [["user.name", "T"], ["user.email", "t@example.com"], ["nootion.mergeInto", "develop"]]) git(repo, "config", k!, v!);
  git(repo, "checkout", "-q", "-B", "develop");
  fs.writeFileSync(path.join(repo, "shared.txt"), "base\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "Start");
  git(repo, "push", "-q", "origin", "develop");
  return { origin, repo };
}

async function run(token: string, repoDir: string, executor: AgentExecutor) {
  const runner = new AgentRunner({ baseUrl: base, agentToken: token, kind: "codex", repoDir, heartbeatIntervalMs: 100, fallbackPollIntervalMs: 100, log: () => {}, executor });
  runners.push(runner);
  await runner.start();
}
const done = (summary: string, more = {}) => ({ summary, tokensUsed: 5, costCentsUsed: 0, ...more });

describe("how many tasks a command line does at once", () => {
  it("is set for each agent, holds in all its spaces, and is one for a conversation", async () => {
    const { id, api, claim } = await globalAgent("codex-a");
    expect(await agentOf(id)).toMatchObject({ tasksAtOnce: TASKS_AT_ONCE.usual, runningTaskIds: [] });
    expect((await admin.patch(url(`/${id}`), { tasksAtOnce: 2 })).json().agent.tasksAtOnce).toBe(2);
    const [a, b, c] = [await newTask("A", id), await newTask("B", id), await newTask("C", id)];
    expect((await claim(a.id)).task.status).toBe("claimed");
    expect((await claim(b.id)).task.status).toBe("claimed");
    expect(await claim(c.id)).toMatchObject({ error: "concurrency_limit_reached", message: expect.stringContaining("limit: 2") });
    expect((await agentOf(id)).runningTaskIds.sort()).toEqual([a.id, b.id].sort());

    // One done, it is still at work on the other, and there is room for the next.
    await api(url(`/tasks/${b.id}/submit`), { resultSummary: "ok" });
    expect(await agentOf(id)).toMatchObject({ status: "busy", currentTaskId: a.id });
    expect((await claim(c.id)).task.status).toBe("claimed");

    // A review its runner does takes a place too.
    await admin.patch(url(`/tasks/${b.id}`), { reviewerAgentId: null });
    const [other, d] = [await globalAgent("codex-b"), await newTask("D", id)];
    const seen = await newTask("E", other.id, { reviewerAgentId: id });
    await other.claim(seen.id);
    await other.api(url(`/tasks/${seen.id}/submit`), { resultSummary: "ok" });
    await api(url(`/tasks/${c.id}/submit`), { resultSummary: "ok" });
    await api("/api/agents/heartbeat", { status: "busy", runningTaskIds: [a.id, seen.id] });
    expect((await claim(d.id)).error).toBe("concurrency_limit_reached");
    // What isn't its any more isn't in the answer.
    await admin.patch(url(`/tasks/${a.id}`), { status: "cancelled" });
    expect((await api("/api/agents/heartbeat", { status: "busy", runningTaskIds: [a.id, seen.id] })).agent.runningTaskIds).toEqual([seen.id]);

    // 0 is one after the other, like 1.
    expect((await admin.patch(url(`/${id}`), { tasksAtOnce: 0 })).json().agent.tasksAtOnce).toBe(1);
    expect((await admin.patch(url(`/${id}`), { tasksAtOnce: TASKS_AT_ONCE.max + 1 })).statusCode).toBe(400);
  });

  it("runs them side by side, each in a worktree and a session of its own; more wait their turn", async () => {
    const { token, id } = await globalAgent("codex-a");
    const { repo } = repository();
    const tasks: AgentTaskInfo[] = [];
    for (const title of ["A", "B", "C", "D"]) tasks.push(await newTask(title, id));
    const runs: { title: string; dir: string; branch: string; session?: string }[] = [];
    let [now, most] = [0, 0];
    let open = () => {};
    const gate = new Promise<void>((r) => (open = r));
    await run(token, repo, async ({ contextPack, worktreePath, branch, sessionId }) => {
      const { title } = contextPack.task;
      runs.push({ title, dir: worktreePath, branch, session: sessionId });
      most = Math.max(most, ++now);
      fs.writeFileSync(path.join(worktreePath, `${title}.txt`), title);
      await gate;
      git(worktreePath, "add", ".");
      // Nothing of the others is there.
      const changed = git(worktreePath, "diff", "--cached", "--name-only");
      git(worktreePath, "commit", "-qm", title);
      now--;
      return done(`changed ${changed}`, { sessionId: `session-of-${title}` });
    });
    await expect.poll(() => runs.length, { timeout: 5000 }).toBe(3);
    await expect.poll(async () => (await agentOf(id)).runningTaskIds.length, { timeout: 5000 }).toBe(3);
    await new Promise((r) => setTimeout(r, 300));
    expect((await Promise.all(tasks.map((t) => taskOf(t.id)))).filter((t) => t.status === "todo")).toHaveLength(1);
    open();
    for (const t of tasks) await status(t.id, "in_review");
    expect(most).toBe(3);
    expect(new Set(runs.map((r) => r.dir)).size).toBe(4);
    expect(new Set(runs.map((r) => r.branch)).size).toBe(4);
    expect(runs.some((r) => r.dir === repo)).toBe(false);
    for (const t of tasks) expect((await taskOf(t.id)).resultSummary).toContain(`changed ${t.title}.txt`);
    await expect.poll(async () => await agentOf(id), { timeout: 5000 }).toMatchObject({ status: "online", runningTaskIds: [] });

    // Sent back, each goes on in its own session and folder.
    for (const t of tasks.slice(0, 2)) await admin.post(url(`/tasks/${t.id}/review`), { verdict: "request_changes", comment: "More" });
    await expect.poll(() => runs.length, { timeout: 5000 }).toBe(6);
    for (const again of runs.slice(4)) expect(again).toEqual({ ...runs.find((r) => r.title === again.title)!, session: `session-of-${again.title}` });
  }, 25_000);

  it("one after the other when set so, in the repository itself", async () => {
    const { token, id } = await globalAgent("codex-a");
    await admin.patch(url(`/${id}`), { tasksAtOnce: 1 });
    const { repo } = repository();
    const tasks = [await newTask("A", id), await newTask("B", id)];
    let [now, most] = [0, 0];
    const dirs: string[] = [];
    await run(token, repo, async ({ worktreePath }) => {
      dirs.push(worktreePath);
      most = Math.max(most, ++now);
      await new Promise((r) => setTimeout(r, 150));
      now--;
      return done("ok");
    });
    for (const t of tasks) await status(t.id, "in_review");
    expect({ most, dirs }).toEqual({ most: 1, dirs: [repo, repo] });
  }, 15_000);

  it("counts a review, shows it, and ends it when it isn't this agent's any more", async () => {
    const [worker, reviewer] = [await globalAgent("codex-w"), await globalAgent("codex-r")];
    await admin.patch(url(`/${reviewer.id}`), { tasksAtOnce: 1 });
    const { repo } = repository();
    const task = await newTask("A", worker.id, { reviewerAgentId: reviewer.id });
    await worker.claim(task.id);
    let ended = 0;
    await run(reviewer.token, repo, async ({ mode, signal }) => {
      if (mode === "review") await new Promise<void>((_, no) => signal!.addEventListener("abort", () => (ended++, no(new Error("ended")))));
      return done("ok");
    });
    await worker.api(url(`/tasks/${task.id}/submit`), { resultSummary: "ok" });
    await expect.poll(async () => await agentOf(reviewer.id), { timeout: 5000 }).toMatchObject({ status: "busy", runningTaskIds: [task.id] });
    const next = await newTask("B", reviewer.id);
    await new Promise((r) => setTimeout(r, 300));
    expect((await taskOf(next.id)).status).toBe("todo");
    await admin.post(url(`/tasks/${task.id}/review`), { verdict: "approve", comment: "Seen myself" });
    await expect.poll(() => ended, { timeout: 5000 }).toBe(1);
    await status(next.id, "in_review");
  }, 15_000);
});

describe("work done side by side that conflicts", () => {
  it("is merged in turn; what conflicts stops, says where, is never forced, and goes in once settled", async () => {
    const { token, id } = await globalAgent("codex-a");
    const { origin, repo } = repository();
    const shared = () => git(root, "--git-dir", origin, "show", "develop:shared.txt");
    let openC = () => {};
    const gateC = new Promise<void>((r) => (openC = r));
    const settle = (dir: string, text: string) => {
      fs.writeFileSync(path.join(dir, "shared.txt"), text);
      git(dir, "add", ".");
      git(dir, "commit", "-qm", text);
    };
    const notes: Record<string, string | null> = {};
    await run(token, repo, async ({ contextPack: { task }, worktreePath }) => {
      if (task.handoffNote) {
        notes[task.title] = task.handoffNote;
        try {
          git(worktreePath, "merge", "origin/develop");
        } catch {
          settle(worktreePath, `${shared()}+${task.title}`);
        }
        return done("settled");
      }
      if (task.title === "C") await gateC;
      settle(worktreePath, task.title);
      return done("ok");
    });
    const [a, b, c] = [await newTask("A", id), await newTask("B", id), await newTask("C", id)];
    for (const t of [a, b]) await status(t.id, "in_review");
    const approve = (t: AgentTaskInfo) => admin.post(url(`/tasks/${t.id}/review`), { verdict: "approve", comment: "ok" });

    await approve(a);
    await expect.poll(shared, { timeout: 5000 }).toBe("A");
    const first = git(root, "--git-dir", origin, "rev-parse", "develop");

    // Accepted, but in conflict with what went in before it: back to blocked.
    await approve(b);
    await status(b.id, "blocked");
    expect(await taskOf(b.id)).toMatchObject({ blockedReason: expect.stringContaining("- shared.txt"), finishedAt: null });
    // In conflict before it is even submitted: nobody reviews it for nothing.
    openC();
    await status(c.id, "blocked");
    expect((await taskOf(c.id)).blockedReason).toContain("- shared.txt");
    expect(git((await taskOf(c.id)).worktree!, "status", "--porcelain")).not.toContain("UU");
    expect(git(root, "--git-dir", origin, "rev-parse", "develop")).toBe(first);

    await admin.post(url(`/tasks/${b.id}/unblock`), {});
    await status(b.id, "in_review");
    expect(notes.B).toContain("git merge origin/develop");
    await approve(b);
    await expect.poll(shared, { timeout: 5000 }).toBe("A+B");
    // What went in first is still in its history.
    git(root, "--git-dir", origin, "merge-base", "--is-ancestor", first, "develop");
  }, 25_000);
});
