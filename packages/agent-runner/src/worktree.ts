import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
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

/** Never checked out for a task in a worktree. */
export const PROTECTED_BRANCHES = ["main", "master", "develop"];

function sanitizeSlug(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48) || "agent";
}

const git = (cwd: string, args: string[]) => gitRaw(cwd, args).trim();

function gitRaw(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    // Nobody is there to type a password, nor to wait for a server that doesn't answer.
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    timeout: 120_000,
  });
}

/** The branch of `origin` that accepted work goes into: chosen per repository, on the computer, with `git config nootion.mergeInto <branch>`. */
export function mergeTarget(repoDir: string): string | null {
  try {
    return git(repoDir, ["config", "--get", "nootion.mergeInto"]) || null;
  } catch {
    return null;
  }
}

/** The latest commit of a branch of `origin`. */
function fetchBranch(repoDir: string, target: string): string {
  const ref = `refs/remotes/origin/${target}`;
  git(repoDir, ["fetch", "--quiet", "origin", `+refs/heads/${target}:${ref}`]);
  return git(repoDir, ["rev-parse", ref]);
}

const submittedRef = (taskId: string) => `refs/nootion/submitted/${sanitizeSlug(taskId)}`;

/** Keeps which commit was submitted: once accepted, that one is merged, whatever the branch became since. */
export function markSubmitted(worktreePath: string, taskId: string): void {
  git(worktreePath, ["update-ref", submittedRef(taskId), "HEAD"]);
}

/** What a task changed was changed otherwise in the branch it goes into: someone must settle it. */
export class MergeConflictError extends Error {
  constructor(
    public target: string,
    public files: string[],
  ) {
    super(`Conflict with ${target} in ${files.join(", ")}`);
  }
}

/** Merges a commit into what is checked out in `dir`; a conflict leaves nothing behind. */
function mergeInto(dir: string, commit: string, target: string): void {
  try {
    git(dir, ["merge", "--quiet", "--no-edit", commit]);
  } catch (err) {
    const files = git(dir, ["-c", "core.quotepath=off", "diff", "--name-only", "--diff-filter=U"]).split("\n").filter(Boolean);
    if (!files.length) throw err;
    git(dir, ["merge", "--abort"]);
    throw new MergeConflictError(target, files);
  }
}

/** Brings what was merged into `target` meanwhile, by other tasks, into the branch of this one. Throws MergeConflictError. */
export function syncWithTarget(worktreePath: string, target: string): void {
  mergeInto(worktreePath, fetchBranch(worktreePath, target), target);
}

/**
 * Merges what was submitted for a task into `target` and pushes it, never by force. Null when nothing waits to be merged.
 * Throws when it can't (MergeConflictError, no access…): it still waits then. Someone else pushing meanwhile isn't a
 * reason: it is merged again, into what is there now.
 */
export function mergeSubmitted(repoDir: string, taskId: string, target: string, tries = 3): string | null {
  const ref = submittedRef(taskId);
  const submitted = git(repoDir, ["for-each-ref", "--format=%(objectname)", ref]);
  if (!submitted) return null;
  const base = fetchBranch(repoDir, target);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nootion-merge-"));
  try {
    git(repoDir, ["worktree", "add", "--quiet", "--detach", dir, base]);
    mergeInto(dir, submitted, target);
    const merged = git(dir, ["rev-parse", "HEAD"]);
    try {
      if (merged !== base) git(dir, ["push", "--quiet", "origin", `HEAD:refs/heads/${target}`]);
    } catch (err) {
      if (tries > 1 && fetchBranch(repoDir, target) !== base) return mergeSubmitted(repoDir, taskId, target, tries - 1);
      throw err;
    }
    git(repoDir, ["update-ref", "-d", ref]);
    return merged === base ? null : merged;
  } finally {
    removeTaskWorktree(repoDir, dir);
  }
}

/**
 * Uses the local repository directory and its current branch directly without creating an extra worktree or branch.
 */
export function prepareDirectRepo(repoDir: string): PreparedWorktree {
  const dir = path.resolve(repoDir);
  let branch = "HEAD";
  let baseCommit = "";
  try {
    branch = git(dir, ["rev-parse", "--abbrev-ref", "HEAD"]) || "HEAD";
  } catch {
    // Fallback for unborn HEAD.
  }
  try {
    baseCommit = git(dir, ["rev-parse", "HEAD"]);
  } catch {
    // Empty repository with no commits yet.
  }
  return { branch, worktreePath: dir, baseCommit };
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
  /** Where the task was worked on before, by this agent or the one that handed it over. */
  existingWorktree?: string | null;
}): PreparedWorktree {
  const repoDir = path.resolve(opts.repoDir);
  const root = path.resolve(opts.worktreesRoot ?? path.join(repoDir, ".nootion-worktrees"));
  fs.mkdirSync(root, { recursive: true });

  const agentSlug = sanitizeSlug(opts.agentName);
  const shortTask = sanitizeSlug(opts.taskId.slice(0, 12));
  const branch = opts.existingBranch?.trim() || `agent/${agentSlug}/task-${shortTask}`;
  if (PROTECTED_BRANCHES.includes(branch)) {
    throw new Error(`Refusing to run agent directly on protected branch "${branch}".`);
  }

  // A branch can't be checked out twice: work begun in another worktree of the runner goes on there.
  const before = opts.existingWorktree && path.resolve(opts.existingWorktree);
  const goesOn = !!before && path.dirname(before) === root && fs.existsSync(path.join(before, ".git")) && git(before, ["rev-parse", "--abbrev-ref", "HEAD"]) === branch;
  const worktreePath = goesOn ? before : path.join(root, `${agentSlug}-${shortTask}`);
  const target = mergeTarget(repoDir);
  const start = target ? fetchBranch(repoDir, target) : git(repoDir, ["rev-parse", "HEAD"]);
  // Others' work merged meanwhile isn't a change of this task.
  const prepared = (): PreparedWorktree => ({ branch, worktreePath, baseCommit: target ? git(worktreePath, ["merge-base", start, "HEAD"]) : start });

  if (fs.existsSync(path.join(worktreePath, ".git"))) {
    // Re-entering existing worktree (e.g. after review request_changes).
    return prepared();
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
    git(repoDir, ["worktree", "add", "-b", branch, worktreePath, start]);
  }

  return prepared();
}

/** Summarizes modified/committed files in a worktree relative to baseCommit without dumping huge raw diffs (§7.8). */
/** How many files are changed since a commit, and what tells one state of them from the next. */
export function filesTouched(worktreePath: string, baseCommit: string): { count: number; state: string; files: string[]; commits: { id: string; title: string }[] } | null {
  try {
    const list = (args: string[]) => gitRaw(worktreePath, ["-c", "core.quotepath=off", ...args]).split("\0").filter(Boolean);
    const files = [...new Set([...list(["diff", "--name-only", "-z", baseCommit]), ...list(["ls-files", "--others", "--exclude-standard", "-z"])])];
    const changedAt = (file: string) => fs.statSync(path.join(worktreePath, file), { throwIfNoEntry: false })?.mtimeMs ?? 0;
    const commits = git(worktreePath, ["log", "--no-merges", "--format=%h%x09%s", "-20", `${baseCommit}..HEAD`])
      .split("\n")
      .flatMap((l) => (l ? [{ id: l.split("\t")[0]!, title: l.split("\t").slice(1).join(" ").slice(0, 200) }] : []));
    return { count: files.length, state: [commits[0]?.id, ...files.map((f) => `${f}:${changedAt(f)}`)].join("\n"), files: files.filter((f) => f.length <= 300).slice(0, 60), commits };
  } catch {
    // Git is busy with it: next time.
    return null;
  }
}

export function inspectWorktreeChanges(worktreePath: string, baseCommit?: string): WorktreeInspection {
  const branch = git(worktreePath, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const headCommit = git(worktreePath, ["rev-parse", "HEAD"]);
  const changed = new Set<string>();

  if (baseCommit) {
    try {
      const committed = git(worktreePath, ["-c", "core.quotepath=off", "diff", "--name-only", `${baseCommit}..HEAD`]);
      for (const line of committed.split("\n")) if (line.trim()) changed.add(line.trim());
    } catch {
      // Ignore if baseCommit unreachable.
    }
  }

  // Nothing of it trimmed: a line may start with a blank. The names as they are, not quoted.
  const status = gitRaw(worktreePath, ["-c", "core.quotepath=off", "status", "--porcelain"]);
  for (const line of status.split("\n")) {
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
