import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export interface PreparedWorktree {
  branch: string;
  worktreePath: string;
  baseCommit: string;
}

export interface WorktreeInspection {
  branch: string;
  headCommit: string;
  changedFiles: string[];
  diffStat: string;
}

function sanitizeSlug(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48) || "agent";
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

/**
 * Prepares an isolated git worktree and branch for a task (`agent/<agentName>/task-<shortId>`),
 * preventing concurrent agents from colliding on the same working tree or pushing to main (§2, §7.5).
 */
export function prepareTaskWorktree(opts: {
  repoDir: string;
  worktreesRoot?: string;
  agentName: string;
  taskId: string;
  existingBranch?: string | null;
}): PreparedWorktree {
  const repoDir = path.resolve(opts.repoDir);
  const root = path.resolve(opts.worktreesRoot ?? path.join(repoDir, ".nootion-worktrees"));
  fs.mkdirSync(root, { recursive: true });

  const agentSlug = sanitizeSlug(opts.agentName);
  const shortTask = sanitizeSlug(opts.taskId.slice(0, 12));
  const branch = opts.existingBranch?.trim() || `agent/${agentSlug}/task-${shortTask}`;
  if (["main", "master", "develop"].includes(branch)) {
    throw new Error(`Refusing to run agent directly on protected branch "${branch}".`);
  }

  const worktreePath = path.join(root, `${agentSlug}-${shortTask}`);
  const baseCommit = git(repoDir, ["rev-parse", "HEAD"]);

  if (fs.existsSync(path.join(worktreePath, ".git"))) {
    // Re-entering existing worktree (e.g. after review request_changes).
    return { branch, worktreePath, baseCommit };
  }

  if (fs.existsSync(worktreePath)) {
    fs.rmSync(worktreePath, { recursive: true, force: true });
  }
  try {
    git(repoDir, ["worktree", "prune"]);
  } catch {
    // Ignore prune warnings.
  }

  const branchExists = (() => {
    try {
      git(repoDir, ["rev-parse", "--verify", `refs/heads/${branch}`]);
      return true;
    } catch {
      return false;
    }
  })();

  if (branchExists) {
    git(repoDir, ["worktree", "add", worktreePath, branch]);
  } else {
    git(repoDir, ["worktree", "add", "-b", branch, worktreePath, "HEAD"]);
  }

  return { branch, worktreePath, baseCommit };
}

/** Summarizes modified/committed files in a worktree relative to baseCommit without dumping huge raw diffs (§7.8). */
export function inspectWorktreeChanges(worktreePath: string, baseCommit?: string): WorktreeInspection {
  const branch = git(worktreePath, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const headCommit = git(worktreePath, ["rev-parse", "HEAD"]);
  const changed = new Set<string>();

  if (baseCommit) {
    try {
      const committed = git(worktreePath, ["diff", "--name-only", `${baseCommit}..HEAD`]);
      for (const line of committed.split("\n")) if (line.trim()) changed.add(line.trim());
    } catch {
      // Ignore if baseCommit unreachable.
    }
  }

  const statusOut = git(worktreePath, ["status", "--porcelain"]);
  for (const line of statusOut.split("\n")) {
    const file = line.slice(3).trim();
    if (file) changed.add(file);
  }

  let diffStat = "";
  try {
    diffStat = baseCommit ? git(worktreePath, ["diff", "--stat", baseCommit]) : git(worktreePath, ["diff", "--stat"]);
  } catch {
    diffStat = "";
  }

  return {
    branch,
    headCommit,
    changedFiles: [...changed],
    diffStat: diffStat.slice(0, 2000),
  };
}

export function removeTaskWorktree(repoDir: string, worktreePath: string): void {
  try {
    git(repoDir, ["worktree", "remove", "--force", worktreePath]);
  } catch {
    if (fs.existsSync(worktreePath)) fs.rmSync(worktreePath, { recursive: true, force: true });
  }
}
