import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentRunner } from "../src/runner.js";
import { markSubmitted, prepareTaskWorktree } from "../src/worktree.js";
import type { AgentInfo, AgentTaskInfo } from "@nootion/shared";

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

const commit = (cwd: string, file: string, text: string) => {
  fs.writeFileSync(path.join(cwd, file), text);
  git(cwd, "add", file);
  git(cwd, "commit", "-m", `${file}: ${text}`);
};

/** Minimal task card fields used by merge and cancel cleanup. */
const taskOf = (partial: Partial<AgentTaskInfo> & Pick<AgentTaskInfo, "id" | "status" | "worktree">): AgentTaskInfo =>
  ({
    spaceId: "space-1",
    title: partial.id,
    project: null,
    lastSubmittedByAgentId: "agent-1",
    assigneeAgentId: "agent-1",
    assigneeAgentIds: ["agent-1"],
    reviewerAgentId: null,
    pendingHandoffToAgentId: null,
    assignedUserId: null,
    ownerUserId: "user-1",
    invited: [],
    dependsOn: [],
    requiredCapabilities: [],
    version: 1,
    ...partial,
  }) as AgentTaskInfo;

const agent = { id: "agent-1", ownerUserId: "user-1", capabilities: [], plan: null } as unknown as AgentInfo;

describe("task worktree cleanup after merge or cancel", () => {
  const roots: string[] = [];
  afterEach(() => {
    vi.restoreAllMocks();
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  });

  /** Bare origin + clone with `nootion.mergeInto=develop`, as the runner merges accepted work. */
  const setup = () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nootion-wt-clean-")));
    roots.push(root);
    git(root, "init", "--bare", "-b", "develop", "origin.git");
    git(root, "init", "-b", "develop", "repo");
    const repoDir = path.join(root, "repo");
    git(repoDir, "config", "user.email", "test@example.com");
    git(repoDir, "config", "user.name", "Test");
    commit(repoDir, "a.txt", "one");
    git(repoDir, "remote", "add", "origin", path.join(root, "origin.git"));
    git(repoDir, "push", "-u", "origin", "develop");
    git(repoDir, "config", "nootion.mergeInto", "develop");
    const worktreesRoot = path.join(root, "worktrees");
    const logs: string[] = [];
    const runner = new AgentRunner({
      baseUrl: "http://127.0.0.1:9",
      agentToken: "nta_test",
      kind: "codex",
      repoDir,
      worktreesRoot,
      disableQuotaProbe: true,
      log: (_level, message) => logs.push(message),
    });
    (runner as unknown as { api: () => Promise<unknown> }).api = async () => ({});
    return { repoDir, worktreesRoot, runner, logs };
  };

  it("removes the task worktree after a successful merge and push, and leaves the repo and other worktrees", async () => {
    const { repoDir, worktreesRoot, runner } = setup();
    const one = prepareTaskWorktree({ repoDir, worktreesRoot, agentName: "a", taskId: "task-merge-1" });
    const two = prepareTaskWorktree({ repoDir, worktreesRoot, agentName: "a", taskId: "task-keep-2" });
    commit(one.worktreePath, "a.txt", "merged");
    markSubmitted(one.worktreePath, "task-merge-1");

    await Reflect.get(AgentRunner.prototype, "mergeAccepted").call(
      runner,
      taskOf({ id: "task-merge-1", status: "done", worktree: one.worktreePath }),
    );

    expect(fs.existsSync(one.worktreePath)).toBe(false);
    expect(fs.existsSync(two.worktreePath)).toBe(true);
    expect(fs.existsSync(path.join(repoDir, ".git"))).toBe(true);
    expect(git(repoDir, "rev-parse", "--abbrev-ref", "HEAD")).toBe("develop");
  });

  it("removes a cancelled task worktree without touching the main repo or a running task worktree", async () => {
    const { repoDir, worktreesRoot, runner } = setup();
    const cancelled = prepareTaskWorktree({ repoDir, worktreesRoot, agentName: "a", taskId: "task-cancel-1" });
    const running = prepareTaskWorktree({ repoDir, worktreesRoot, agentName: "a", taskId: "task-run-2" });
    const asRepo = prepareTaskWorktree({ repoDir, worktreesRoot, agentName: "a", taskId: "task-direct-3" });

    (runner as unknown as { slots: Map<string, { taskId: string; dir: string }> }).slots.set("task-run-2", {
      taskId: "task-run-2",
      dir: running.worktreePath,
    });
    (runner as unknown as { api: (method: string, apiPath: string) => Promise<unknown> }).api = async (_method, apiPath) => {
      if (apiPath.includes("/agents/tasks")) {
        return {
          tasks: [
            taskOf({ id: "task-cancel-1", status: "cancelled", worktree: cancelled.worktreePath }),
            taskOf({ id: "task-run-2", status: "in_progress", worktree: running.worktreePath }),
            taskOf({ id: "task-direct-3", status: "cancelled", worktree: repoDir }),
            taskOf({ id: "task-keep-other", status: "cancelled", worktree: running.worktreePath }),
          ],
        };
      }
      return {};
    };

    await Reflect.get(AgentRunner.prototype, "workIn").call(runner, "space-1", agent);

    expect(fs.existsSync(cancelled.worktreePath)).toBe(false);
    expect(fs.existsSync(running.worktreePath)).toBe(true);
    expect(fs.existsSync(asRepo.worktreePath)).toBe(true);
    expect(fs.existsSync(path.join(repoDir, "a.txt"))).toBe(true);
  });

  it("logs a cleanup failure and still reports a successful merge", async () => {
    const { repoDir, worktreesRoot, runner, logs } = setup();
    const one = prepareTaskWorktree({ repoDir, worktreesRoot, agentName: "a", taskId: "task-fail-1" });
    commit(one.worktreePath, "a.txt", "merged");
    markSubmitted(one.worktreePath, "task-fail-1");
    const posted: string[] = [];
    (runner as unknown as { api: (method: string, apiPath: string, body?: { body?: string }) => Promise<unknown> }).api = async (
      _method,
      _path,
      body,
    ) => {
      if (body?.body) posted.push(body.body);
      return {};
    };
    vi.spyOn(AgentRunner.prototype as unknown as { dropTaskWorktree: () => void }, "dropTaskWorktree").mockImplementation(() => {
      throw new Error("disk busy");
    });

    await expect(
      Reflect.get(AgentRunner.prototype, "mergeAccepted").call(
        runner,
        taskOf({ id: "task-fail-1", status: "done", worktree: one.worktreePath }),
      ),
    ).resolves.toBeUndefined();

    expect(git(path.dirname(repoDir), "--git-dir=origin.git", "show", "develop:a.txt")).toBe("merged");
    expect(posted.some((text) => text.includes("Merged into develop") || text.includes("已合入 develop"))).toBe(true);
    expect(logs.some((line) => line.includes("Couldn't remove worktree"))).toBe(true);
  });
});
