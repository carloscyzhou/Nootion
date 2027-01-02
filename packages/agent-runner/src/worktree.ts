import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface PreparedWorktree {
  branch: string;
  worktreePath: string;
  baseCommit: string;
  /** Work begun earlier, while the branch it goes into went on. */
  moved?: BranchMoved;
}

/** What the branch a task goes into got since the task was last worked on. */
export interface BranchMoved {
  target: string;
  /** The commit it is at. */
  to: string;
  /** Merged into the task's branch by now, or why not yet. */
  state: "merged" | "conflict" | "uncommitted";
  /** Files that conflict. */
  files: string[];
  /** Commits that weren't here, those on the task's own files first, latest first. */
  commits: string[];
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

const git = (cwd: string, args: string[], env?: NodeJS.ProcessEnv) => gitRaw(cwd, args, env).trim();

function gitRaw(cwd: string, args: string[], env?: NodeJS.ProcessEnv): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    // Nobody is there to type a password, nor to wait for a server that doesn't answer.
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...env },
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

/** The branch tasks go into: the one chosen, else the one the repository itself is on, when `origin` has it. */
function targetOf(repoDir: string): string | null {
  const chosen = mergeTarget(repoDir);
  if (chosen) return chosen;
  try {
    const branch = git(repoDir, ["rev-parse", "--abbrev-ref", "HEAD"]);
    // Others are somebody's own work in progress, which tasks don't follow.
    return PROTECTED_BRANCHES.includes(branch) && git(repoDir, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}`]) ? branch : null;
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

/** What was done on a task can't be reached from here: starting over from the main branch would lose it without a word. */
export class WorkMissingError extends Error {}

const isAncestor = (dir: string, commit: string, of: string) => {
  try {
    git(dir, ["merge-base", "--is-ancestor", commit, of]);
    return true;
  } catch {
    return false;
  }
};

/** A commit of all that is in a worktree, also what isn't committed (but not what is ignored), leaving its branch and index as they are. */
function snapshot(dir: string, head: string): string {
  if (!git(dir, ["status", "--porcelain"])) return head;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nootion-index-"));
  try {
    const env = { GIT_INDEX_FILE: path.join(tmp, "index") };
    git(dir, ["read-tree", head], env);
    git(dir, ["add", "-A"], env);
    const tree = git(dir, ["write-tree"], env);
    return git(dir, ["-c", "user.name=Nootion", "-c", "user.email=runner@nootion.invalid", "commit-tree", tree, "-p", head, "-m", "Handed over, not committed"]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** Fetches the work of another account's clone on this computer: its commits, and what it left uncommitted. */
function fetchWork(repoDir: string, from: string, taskId: string): { head: string; all: string } {
  const ref = `refs/nootion/handoff/${sanitizeSlug(taskId)}`;
  const head = git(from, ["rev-parse", "HEAD"]);
  const all = snapshot(from, head);
  git(from, ["update-ref", ref, all]);
  git(repoDir, ["fetch", "--quiet", "--no-tags", from, `+${ref}:${ref}`]);
  return { head, all };
}

/** Brings fetched work into a worktree: its commits as commits, the rest left uncommitted. Nothing done there is overwritten. */
function bringIn(dir: string, work: { head: string; all: string }, start: string): void {
  const clean = !git(dir, ["status", "--porcelain"]);
  if (!isAncestor(dir, work.head, "HEAD")) {
    // Begun anew from the main branch, with nothing of its own yet: it goes on from the work instead.
    if (clean && isAncestor(dir, "HEAD", start)) git(dir, ["reset", "--quiet", "--keep", work.head]);
    else {
      try {
        git(dir, ["merge", "--quiet", "--ff-only", work.head]);
      } catch {
        throw new WorkMissingError(`${dir} has other changes than the work handed over (${work.head.slice(0, 7)}): merge them there first.`);
      }
    }
  }
  if (work.all === work.head || !clean) return;
  try {
    git(dir, ["cherry-pick", "--no-commit", work.all]);
  } catch {
    git(dir, ["reset", "--quiet", "--merge"]);
    throw new WorkMissingError(`What was left uncommitted conflicts with ${dir}: it is kept in ${work.all.slice(0, 7)}.`);
  }
  git(dir, ["reset", "--quiet"]);
}

/** Reuse pnpm's external packages, but point workspace imports at this task's own source.
 * A real node_modules directory per importer keeps caches and later installs local. */
export function reuseDependencies(repo: string, tree: string) {
  repo = fs.realpathSync(repo);
  tree = fs.realpathSync(tree);
  const store = path.join(repo, "node_modules", ".pnpm");
  const installed = path.join(store, "lock.yaml");
  const lock = path.join(repo, "pnpm-lock.yaml");
  if (!fs.existsSync(lock) || !fs.existsSync(installed) || !fs.readFileSync(installed).equals(fs.readFileSync(lock))) return;
  const manifests = (dir: string) => gitRaw(dir, ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--",
    "package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", ".npmrc", ":(glob)**/package.json", ":(glob)**/*.patch"])
    .split("\0").filter(Boolean).sort();
  const files = manifests(repo);
  if (JSON.stringify(files) !== JSON.stringify(manifests(tree))) return;
  if (files.some((file) => !fs.readFileSync(path.join(repo, file)).equals(fs.readFileSync(path.join(tree, file))))) return;
  const packages = new Map(files.filter((f) => path.basename(f) === "package.json")
    .map((f) => [fs.realpathSync(path.dirname(path.join(repo, f))), path.dirname(path.join(tree, f))]));
  for (const [src, dest] of packages) {
    const modules = path.join(src, "node_modules");
    const target = path.join(dest, "node_modules");
    if (!fs.existsSync(modules) || fs.lstatSync(target, { throwIfNoEntry: false })) continue;
    if (!git(tree, ["check-ignore", "--", path.relative(tree, path.join(target, "probe"))])) continue;
    // Build out of sight, then publish the entire set together.
    const staging = fs.mkdtempSync(path.join(dest, ".nootion-deps-"));
    try {
      const link = (name: string) => {
        const real = fs.realpathSync(path.join(modules, name));
        const local = packages.get(real);
        if (!local && !real.startsWith(store + path.sep)) return;
        const file = path.join(staging, name);
        const source = local ?? real;
        fs.symlinkSync(process.platform === "win32" ? source : path.relative(path.dirname(file), source), file, process.platform === "win32" ? "junction" : "dir");
      };
      for (const name of fs.readdirSync(modules)) {
        if (name === ".bin") {
          fs.cpSync(path.join(modules, name), path.join(staging, name), { recursive: true, verbatimSymlinks: true });
        } else if (name.startsWith("@")) {
          fs.mkdirSync(path.join(staging, name));
          for (const child of fs.readdirSync(path.join(modules, name))) link(path.join(name, child));
        } else if (!name.startsWith(".")) link(name);
      }
      fs.renameSync(staging, target);
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }
  }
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
  /** Something was done on it: not finding that is an error, not a reason to start over. */
  hasWork?: boolean;
  /** The files changed in the earlier rounds, also those merged since. */
  touched?: string[];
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
  const follows = targetOf(repoDir);
  const latest = () => {
    if (!follows || follows === target) return start;
    try {
      return fetchBranch(repoDir, follows);
    } catch {
      // Offline: as it was when last fetched.
      return git(repoDir, ["rev-parse", `refs/remotes/origin/${follows}`]);
    }
  };
  /** Gone on with, not begun just now. */
  const again = (): PreparedWorktree => {
    const moved = follows ? catchUp(worktreePath, follows, latest(), opts.touched ?? []) : undefined;
    const tree = prepared();
    // Measured from where it meets the branch now: what others did meanwhile isn't a change of this task.
    return { ...tree, ...(moved && { moved, baseCommit: git(worktreePath, ["merge-base", moved.to, "HEAD"]) }) };
  };
  // Others' work merged meanwhile isn't a change of this task.
  const prepared = (): PreparedWorktree => {
    try {
      reuseDependencies(repoDir, worktreePath);
    } catch {
      // Missing files, unignored modules or no symlink support: leave installation to the task.
    }
    return { branch, worktreePath, baseCommit: target ? git(worktreePath, ["merge-base", start, "HEAD"]) : start };
  };

  // Each account has a clone of its own: the branch of the one before is in theirs only.
  const theirs =
    before && !goesOn && before !== worktreePath && opts.existingBranch && fs.existsSync(path.join(before, ".git")) && git(before, ["rev-parse", "--abbrev-ref", "HEAD"]) === branch
      ? fetchWork(repoDir, before, opts.taskId)
      : null;

  if (fs.existsSync(path.join(worktreePath, ".git"))) {
    // Re-entering existing worktree (e.g. after review request_changes).
    if (theirs) bringIn(worktreePath, theirs, start);
    return again();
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
    let from = theirs?.head ?? start;
    if (!theirs && opts.existingBranch && opts.hasWork) {
      try {
        from = fetchBranch(repoDir, branch);
      } catch {
        throw new WorkMissingError(`The work on branch "${branch}" isn't on this computer (${before || "no worktree"}), nor pushed to origin.`);
      }
    }
    git(repoDir, ["worktree", "add", "-b", branch, worktreePath, from]);
  }
  if (theirs) bringIn(worktreePath, theirs, start);

  return branchExists || opts.hasWork ? again() : prepared();
}

/**
 * Brings the latest of the branch a task goes into under work begun earlier, before it goes on: done on the files as they
 * were then, it would put back what was changed since. What can't be merged is left as it is, for the command line to settle.
 */
function catchUp(dir: string, target: string, to: string, touched: string[]): BranchMoved | undefined {
  if (isAncestor(dir, to, "HEAD")) return undefined;
  const base = git(dir, ["merge-base", to, "HEAD"]);
  const own = [...new Set([...gitRaw(dir, ["diff", "--name-only", "-z", base]).split("\0"), ...touched])].filter(Boolean);
  const log = (...args: string[]) => git(dir, ["log", "--no-merges", "--format=%h %s", "-30", `HEAD..${to}`, ...args]).split("\n").filter(Boolean);
  const commits = [...new Set([...(own.length ? log("--", ...own.map((file) => `:(top,literal)${file}`)) : []), ...log()])].slice(0, 30);
  const moved = { target, to, files: [], commits };
  if (git(dir, ["status", "--porcelain", "--untracked-files=no"])) return { ...moved, state: "uncommitted" };
  try {
    mergeInto(dir, to, target);
    return { ...moved, state: "merged" };
  } catch (err) {
    if (err instanceof MergeConflictError) return { ...moved, state: "conflict", files: err.files };
    // A new file that isn't committed is in the way, or git knows no name to commit with.
    try {
      git(dir, ["merge", "--abort"]);
    } catch {
      // It hadn't begun.
    }
    return { ...moved, state: "uncommitted" };
  }
}

/** What a fast-forward to the main branch brought in is not the task's own; merges are left out by following the first parent. */
const broughtIn = (worktreePath: string): string[] =>
  git(worktreePath, ["reflog", "--format=%H%x09%gs", "HEAD"])
    .split("\n")
    .flatMap((l) => (/^\w+\tmerge (origin\/)?(develop|main|master): Fast-forward/.test(l) ? [`^${l.split("\t")[0]}`] : []));

/** Summarizes modified/committed files in a worktree relative to baseCommit without dumping huge raw diffs (§7.8). */
/** How many files are changed since a commit, and what tells one state of them from the next. */
export function filesTouched(worktreePath: string, baseCommit: string): { count: number; state: string; files: string[]; commits: { id: string; title: string }[] } | null {
  try {
    const list = (args: string[]) => gitRaw(worktreePath, ["-c", "core.quotepath=off", ...args]).split("\0").filter(Boolean);
    const files = [...new Set([...list(["diff", "--name-only", "-z", baseCommit]), ...list(["ls-files", "--others", "--exclude-standard", "-z"])])];
    const changedAt = (file: string) => fs.statSync(path.join(worktreePath, file), { throwIfNoEntry: false })?.mtimeMs ?? 0;
    const commits = git(worktreePath, ["log", "--no-merges", "--first-parent", "--format=%h%x09%s", "-20", `${baseCommit}..HEAD`, ...broughtIn(worktreePath)])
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
