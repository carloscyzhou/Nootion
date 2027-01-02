import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { and, desc, eq, isNotNull } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import {
  repositoryKey,
  type TaskCommit,
  type WorkspaceChangedFile,
  type WorkspaceChangesResponse,
  type WorkspaceDiffMode,
  type WorkspaceFileDetail,
  type WorkspaceFileStatus,
  type WorkspaceTreeResponse,
} from "@nootion/shared";
import { agentTasks, agents, effectiveWorkspaceMembers } from "./db/schema.js";
import { HttpError } from "./http.js";

/** Maximum bytes returned for a single file body or unified diff (200 KB). */
const privatePath = (name: string) => /(?:^|\/)(?:\.git|\.ssh|\.aws|\.nootion|\.nootion-worktrees|\.env(?:\..*)?|\.npmrc|\.netrc|\.git-credentials|id_rsa|id_ed25519|[^/]+\.(?:pem|p12|key))(?:\/|$)/i.test(name);

export const WORKSPACE_MAX_BYTES = 200 * 1024;
const COMMIT_RE = /^[0-9a-f]{6,40}$/i;
const MAX_FILES = 300;
const PROJECT_COMMIT_PAGE_SIZE = 100;
const MAX_TREE_FILES = 20_000;
const TREE_TTL_MS = 10_000;

const run = promisify(execFile);

/** The folder git asks about: the root of the checkout `dir` is in, which may belong to another account than the server's. */
function checkoutRoot(dir: string): string {
  const start = fs.realpathSync(dir);
  for (let at = start; ; at = path.dirname(at)) {
    if (fs.existsSync(path.join(at, ".git"))) return at;
    if (at === path.dirname(at)) return start;
  }
}
/** Git compares with forward slashes, on Windows too. */
const safeDirectory = (dir: string) => `safe.directory=${checkoutRoot(dir).replaceAll(path.sep, "/")}`;

/** Never the sync kind: the whole server would stand still while git looks through a repository. */
async function runGit(cwd: string, args: string[], maxBuffer = 4 * 1024 * 1024): Promise<string> {
  const { stdout } = await run("git", ["-c", safeDirectory(cwd), "-c", "core.quotepath=off", ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    timeout: 10_000,
    maxBuffer,
  });
  return stdout;
}

async function tryGit(cwd: string, args: string[]): Promise<string | null> {
  try {
    return await runGit(cwd, args);
  } catch {
    return null;
  }
}

async function isGitRepo(dir: string): Promise<boolean> {
  if (!dir || !fs.existsSync(dir)) return false;
  return (await tryGit(dir, ["rev-parse", "--is-inside-work-tree"]))?.trim() === "true";
}

async function gitTopLevel(dir: string): Promise<string | null> {
  if (!dir || !fs.existsSync(dir)) return null;
  const top = (await tryGit(dir, ["rev-parse", "--show-toplevel"]))?.trim();
  return top ? path.resolve(top) : null;
}

/** The addresses of its remotes, as they were written: `git remote -v` shows them with the mirrors of `insteadOf`. */
async function remotesOf(dir: string): Promise<string[]> {
  const listed = (await tryGit(dir, ["config", "--get-regexp", "^remote\\..*\\.url$"])) ?? "";
  return listed.split("\n").flatMap((line) => line.trim().split(/\s+/).slice(1));
}

async function repoMatchesKey(dir: string, key: string): Promise<boolean> {
  return (await remotesOf(dir)).some((url) => repositoryKey(url) === key);
}

/**
 * Whether `dir` is the checkout of `repository`. An empty repository matches any folder.
 * @param dir Local checkout.
 * @param repository Repository address, `owner/name`, or a local path.
 */
async function dirMatchesRepo(dir: string, repository?: string | null): Promise<boolean> {
  if (!repository) return true;
  if (fs.existsSync(repository) && path.resolve(dir) === path.resolve(repository)) return true;
  const key = repositoryKey(repository);
  return !!key && (await repoMatchesKey(dir, key));
}

const repoName = (address: string) =>
  address
    .replace(/[\\/]+$/, "")
    .replace(/\.git$/i, "")
    .split(/[\\/:]/)
    .pop()!
    .toLowerCase();

/**
 * Whether the server's own checkout is the project's repository though its remote has another address (a mirror, an SSH
 * alias): one of the same name, that holds a commit the project's tasks made. Never by one of the two alone.
 */
async function isProjectCheckout(app: FastifyInstance, dir: string, key: string, spaceId: string, projectId: string): Promise<boolean> {
  if (!(await remotesOf(dir)).some((url) => repoName(url) === repoName(key))) return false;
  const made = app.db
    .select({ activity: agentTasks.activity, repository: agentTasks.repository })
    .from(agentTasks)
    .where(and(eq(agentTasks.spaceId, spaceId), eq(agentTasks.projectId, projectId), isNotNull(agentTasks.activity)))
    .orderBy(desc(agentTasks.updatedAt))
    .limit(100)
    .all()
    .filter((r) => r.repository === null || repositoryKey(r.repository) === key)
    .flatMap((r) => r.activity?.commits ?? [])
    .filter((c) => COMMIT_RE.test(c.id) && c.title);
  if (!made.length) return false;
  const held = await tryGit(dir, ["log", "--no-walk", "--ignore-missing", "--format=%H%x09%s", ...made.map((c) => c.id), "--"]);
  return (held ?? "").split("\n").some((line) => {
    const [id = "", title = ""] = line.split("\t");
    return made.some((c) => id.startsWith(c.id.toLowerCase()) && title.trim().slice(0, 200) === c.title.trim());
  });
}

function savedRunnerProjectDirs(): string[] {
  try {
    const file = path.join(os.homedir(), ".nootion", "projects.json");
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    return Object.values(parsed).filter((v): v is string => typeof v === "string" && v.length > 0 && fs.existsSync(v));
  } catch {
    return [];
  }
}

/**
 * Validates and resolves a workspace-relative (or root-contained) path safely inside `rootDir`.
 * Rejects path traversal (`..`), NUL bytes, `.git` internals, and symlink escapes.
 */
export function resolveWorkspaceFilePath(rootDir: string, rawPath: string): { relPath: string; fullPath: string } {
  const resolvedRoot = path.resolve(rootDir);
  let realRoot = resolvedRoot;
  try {
    realRoot = fs.realpathSync(resolvedRoot);
  } catch {
    throw new HttpError(404, "workspace_unavailable", "Workspace directory is not available on this server.");
  }

  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes("\0")) {
    throw new HttpError(400, "invalid_path", "Invalid file path.");
  }

  let candidate = trimmed.replaceAll("\\", "/");
  // Allow an absolute path inside rootDir, or re-anchor a cross-machine absolute path (e.g. from file:// links)
  // that references the same repository into realRoot while strictly enforcing containment.
  if (path.isAbsolute(trimmed)) {
    const abs = path.resolve(trimmed);
    const prefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : `${resolvedRoot}${path.sep}`;
    const realPrefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
    if (abs.startsWith(prefix)) candidate = abs.slice(prefix.length).replaceAll("\\", "/");
    else if (abs.startsWith(realPrefix)) candidate = abs.slice(realPrefix.length).replaceAll("\\", "/");
    else {
      const normalized = candidate;
      const base = path.basename(realRoot);
      const baseIdx = base ? normalized.toLowerCase().lastIndexOf(`/${base.toLowerCase()}/`) : -1;
      if (baseIdx >= 0) {
        candidate = normalized.slice(baseIdx + base.length + 2);
      } else {
        const marker = normalized.match(/\/((?:apps|packages|src|docs|scripts|test|tests|lib)\/.+)$/);
        if (marker?.[1] && fs.existsSync(path.resolve(realRoot, marker[1]))) {
          candidate = marker[1];
        } else {
          throw new HttpError(400, "path_outside_workspace", "File path is outside the workspace.");
        }
      }
    }
  }

  candidate = candidate.replace(/^\.\//, "").replace(/^\/+/, "");
  const segments = candidate.split("/").filter(Boolean);
  if (!segments.length || segments.some((s) => s === ".." || s === ".") || privatePath(segments.join("/"))) {
    throw new HttpError(400, "invalid_path", "File path escapes or targets a restricted directory.");
  }

  const relPath = segments.join("/");
  const fullPath = path.resolve(realRoot, relPath);
  const rootPrefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
  if (!fullPath.startsWith(rootPrefix)) {
    throw new HttpError(400, "path_outside_workspace", "File path is outside the workspace.");
  }

  if (fs.existsSync(fullPath)) {
    const realTarget = fs.realpathSync(fullPath);
    if (!realTarget.startsWith(rootPrefix)) {
      throw new HttpError(400, "path_outside_workspace", "Symlink target is outside the workspace.");
    }
  }

  return { relPath, fullPath };
}

function validateCommit(commit?: string): string | null {
  const c = commit?.trim();
  if (!c) return null;
  if (!COMMIT_RE.test(c)) throw new HttpError(400, "invalid_commit", "Invalid commit hash.");
  return c;
}

function statusFromCode(code: string): WorkspaceFileStatus {
  const c = code.trim().charAt(0).toUpperCase();
  if (c === "A") return "added";
  if (c === "D") return "deleted";
  if (c === "R" || c === "C") return "renamed";
  if (c === "?") return "untracked";
  return "modified";
}

async function findBaseRef(rootDir: string, branch: string | null): Promise<string | null> {
  if (!branch || ["develop", "main", "master", "HEAD"].includes(branch)) return null;
  for (const candidate of ["origin/develop", "origin/main", "origin/master", "develop", "main", "master"]) {
    const base = (await tryGit(rootDir, ["merge-base", "HEAD", candidate]))?.trim();
    if (base) return base;
  }
  return null;
}

function isBinaryBuffer(buf: Buffer): boolean {
  const checkLen = Math.min(buf.length, 8192);
  for (let i = 0; i < checkLen; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return { text, truncated: false };
  return { text: buf.subarray(0, maxBytes).toString("utf8"), truncated: true };
}

function syntheticAddedDiff(relPath: string, content: string): string {
  const lines = content.split("\n");
  const header = `diff --git a/${relPath} b/${relPath}\nnew file mode 100644\n--- /dev/null\n+++ b/${relPath}\n@@ -0,0 +1,${lines.length} @@\n`;
  return header + lines.map((l) => `+${l}`).join("\n");
}

function parseCommitLine(line: string): TaskCommit | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  const tab = trimmed.indexOf("\t");
  const id = (tab >= 0 ? trimmed.slice(0, tab) : trimmed).trim();
  if (!id || !COMMIT_RE.test(id)) return null;
  const title = (tab >= 0 ? trimmed.slice(tab + 1) : "").trim().slice(0, 200);
  return { id, title };
}

async function resolveCommitInfo(rootDir: string, ref: string): Promise<TaskCommit | null> {
  if (!COMMIT_RE.test(ref)) return null;
  const raw = await tryGit(rootDir, ["show", "-s", "--format=%h%x09%s", `${ref}^{commit}`]);
  return raw ? parseCommitLine(raw.split("\n")[0] ?? "") : null;
}

/**
 * Line counts of an untracked file, when it is text.
 * @param rootDir Repository root.
 * @param relPath Path relative to the root.
 */
function untrackedCounts(rootDir: string, relPath: string): { additions: number | null; deletions: number | null } {
  try {
    const full = path.join(rootDir, relPath);
    const stat = fs.lstatSync(full, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size > 1_000_000) return { additions: null, deletions: null };
    const text = fs.readFileSync(full, "utf8");
    if (text.includes("\0")) return { additions: null, deletions: null };
    const additions = text.length === 0 ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
    return { additions, deletions: 0 };
  } catch {
    return { additions: null, deletions: null };
  }
}

function sameCommitId(a: string, b: string): boolean {
  const la = a.toLowerCase();
  const lb = b.toLowerCase();
  return la === lb || la.startsWith(lb) || lb.startsWith(la);
}

export async function listWorkspaceChanges(
  rootDir: string | null,
  opts: {
    commit?: string;
    fallbackFiles?: string[];
    fallbackCommits?: TaskCommit[];
    fallbackBranch?: string | null;
    linkedOnly?: boolean;
    chatId?: string;
    preferFallbackCommit?: boolean;
    /** Only the commits this task recorded: unrelated repository history stays off the list. */
    taskCommitsOnly?: boolean;
    projectHistory?: boolean;
    historyOffset?: number;
  } = {},
): Promise<WorkspaceChangesResponse> {
  let commit = validateCommit(opts.commit);
  if (!rootDir || !fs.existsSync(rootDir)) {
    return {
      available: false,
      rootLabel: null,
      branch: opts.fallbackBranch ?? null,
      commits: opts.fallbackCommits ?? [],
      files: (opts.fallbackFiles ?? []).slice(0, MAX_FILES).map((p) => ({ path: p, status: "modified", additions: null, deletions: null })),
      reason: "workspace_unavailable",
    };
  }

  const resolvedRoot = path.resolve(rootDir);
  const rootLabel = path.basename(resolvedRoot);
  if (!(await isGitRepo(resolvedRoot))) {
    return {
      available: true,
      rootLabel,
      branch: opts.fallbackBranch ?? null,
      commits: opts.fallbackCommits ?? [],
      files: (opts.fallbackFiles ?? []).slice(0, MAX_FILES).map((p) => ({ path: p, status: "modified", additions: null, deletions: null })),
    };
  }

  const branch = (await tryGit(resolvedRoot, ["rev-parse", "--abbrev-ref", "HEAD"]))?.trim() || opts.fallbackBranch || null;
  const offset = opts.historyOffset ?? 0;
  const base = offset || opts.linkedOnly ? null : await findBaseRef(resolvedRoot, branch);

  let gitCommits: TaskCommit[];
  let nextHistoryOffset: number | undefined;
  if (opts.linkedOnly) {
    const raw = opts.chatId ? await tryGit(resolvedRoot, [
      "log", "--all", "HEAD", "-30", "--fixed-strings", `--grep=Nootion-Chat: ${opts.chatId}`,
      "--format=%h%x09%s%x09%(trailers:key=Nootion-Chat,valueonly,separator=%x2C)",
    ]) : null;
    gitCommits = (raw ?? "").split("\n").flatMap((line) => {
      const trailerAt = line.lastIndexOf("\t");
      if (trailerAt < 0 || !line.slice(trailerAt + 1).split(",").includes(opts.chatId!)) return [];
      const info = parseCommitLine(line.slice(0, trailerAt));
      return info ? [info] : [];
    });
  } else {
    const logArgs = opts.projectHistory
      ? ["--all", `--skip=${offset}`, `-${PROJECT_COMMIT_PAGE_SIZE + 1}`]
      : ["--no-merges", ...(base ? [`${base}..HEAD`] : []), "-20"];
    let raw = (await tryGit(resolvedRoot, ["log", "--format=%h%x09%s", ...logArgs])) ?? "";
    if (!raw.trim() && base && !opts.projectHistory) {
      // Branch has no commits ahead of base (e.g. just merged or freshly branched): still expose recent branch history.
      raw = (await tryGit(resolvedRoot, ["log", "--no-merges", "--format=%h%x09%s", "-20"])) ?? "";
    }
    gitCommits = raw.split("\n").map(parseCommitLine).filter((item): item is TaskCommit => item !== null);
    if (gitCommits.length > PROJECT_COMMIT_PAGE_SIZE) {
      nextHistoryOffset = offset + PROJECT_COMMIT_PAGE_SIZE;
      gitCommits.pop();
    }
    if (opts.projectHistory && offset > 0 && !commit) {
      return { available: true, rootLabel, branch, commits: gitCommits, files: [], nextHistoryOffset };
    }
  }

  const validFallbackCommits: TaskCommit[] = [];
  for (const fc of (opts.fallbackCommits ?? []).slice(0, 10)) {
    const resolved = await resolveCommitInfo(resolvedRoot, fc.id);
    if (resolved && !validFallbackCommits.some((c) => sameCommitId(c.id, resolved.id))) {
      validFallbackCommits.push(resolved);
    }
  }
  const mergedCommits: TaskCommit[] = [...gitCommits];
  for (const fc of validFallbackCommits) {
    if (!mergedCommits.some((c) => sameCommitId(c.id, fc.id))) mergedCommits.push(fc);
  }

  // An answer cannot claim another turn's working tree or the repository HEAD.
  if (opts.linkedOnly) {
    const selected = commit;
    const linked = selected ? mergedCommits.find((entry) => sameCommitId(entry.id, selected)) : mergedCommits[0];
    if (!linked) {
      if (commit) throw new HttpError(404, "commit_not_found", "This commit is not linked to the conversation.");
      return { available: true, rootLabel, branch, commits: [], files: [] };
    }
    commit = linked.id;
  }
  // A task lists only the commits it recorded; a commit outside that list is ignored.
  const asked = commit;
  if (opts.taskCommitsOnly && asked && !validFallbackCommits.some((c) => sameCommitId(c.id, asked))) {
    commit = null;
  }

  const fileMap = new Map<string, WorkspaceChangedFile>();

  const parseNameStatus = (raw: string) => {
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      const parts = line.split("\t");
      const code = parts[0] ?? "M";
      const filePath = (code.startsWith("R") || code.startsWith("C") ? parts[2] : parts[1])?.trim();
      if (!filePath) continue;
      fileMap.set(filePath, { path: filePath, status: statusFromCode(code), additions: null, deletions: null });
    }
  };

  const parseNumstat = (raw: string) => {
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      const parts = line.split("\t");
      if (parts.length < 3) continue;
      const add = parts[0] === "-" ? null : Number.parseInt(parts[0]!, 10);
      const del = parts[1] === "-" ? null : Number.parseInt(parts[1]!, 10);
      const filePath = parts[parts.length - 1]!.trim();
      if (!filePath) continue;
      const existing = fileMap.get(filePath);
      if (existing) {
        existing.additions = Number.isFinite(add) ? add : null;
        existing.deletions = Number.isFinite(del) ? del : null;
      } else {
        fileMap.set(filePath, {
          path: filePath,
          status: "modified",
          additions: Number.isFinite(add) ? add : null,
          deletions: Number.isFinite(del) ? del : null,
        });
      }
    }
  };

  const loadCommitFiles = async (commitId: string) => {
    parseNameStatus((await tryGit(resolvedRoot, ["show", "--first-parent", "--format=", "--name-status", commitId])) ?? "");
    parseNumstat((await tryGit(resolvedRoot, ["show", "--first-parent", "--format=", "--numstat", commitId])) ?? "");
  };

  const porcelain = opts.linkedOnly ? "" : (await tryGit(resolvedRoot, ["status", "--porcelain"])) ?? "";
  const hasUncommitted = porcelain.trim().length > 0;
  let diffMode: WorkspaceDiffMode = "working";
  let resolvedCommit: TaskCommit | null = null;

  if (commit) {
    await loadCommitFiles(commit);
    diffMode = "commit";
    resolvedCommit =
      mergedCommits.find((c) => sameCommitId(c.id, commit)) ??
      (await resolveCommitInfo(resolvedRoot, commit)) ?? { id: commit, title: "" };
  } else {
    const diffTarget = base ?? "HEAD";
    const nameStatus = (await tryGit(resolvedRoot, ["diff", "--name-status", diffTarget])) ?? (await tryGit(resolvedRoot, ["diff", "--cached", "--name-status"])) ?? "";
    const numstat = (await tryGit(resolvedRoot, ["diff", "--numstat", diffTarget])) ?? (await tryGit(resolvedRoot, ["diff", "--cached", "--numstat"])) ?? "";
    parseNameStatus(nameStatus);
    parseNumstat(numstat);
    const untracked = (await tryGit(resolvedRoot, ["ls-files", "--others", "--exclude-standard"])) ?? "";
    for (const filePath of untracked
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean)) {
      if (!fileMap.has(filePath)) {
        fileMap.set(filePath, { path: filePath, status: "untracked", ...untrackedCounts(resolvedRoot, filePath) });
      }
    }
    if (fileMap.size > 0) {
      diffMode = base && !hasUncommitted ? "branch" : "working";
    } else {
      // Working tree is clean and branch is even with base: fall back to the associated task commit or latest HEAD commit.
      const fallback = opts.taskCommitsOnly
        ? (validFallbackCommits[0] ?? null)
        : (opts.preferFallbackCommit ? validFallbackCommits[0] : null) ?? gitCommits[0] ?? validFallbackCommits[0] ?? null;
      if (fallback) {
        await loadCommitFiles(fallback.id);
        if (fileMap.size > 0) {
          diffMode = "commit";
          resolvedCommit = fallback;
        }
      }
    }
  }

  return {
    available: true,
    rootLabel,
    branch,
    commits: opts.taskCommitsOnly ? validFallbackCommits : mergedCommits.length ? mergedCommits : (opts.fallbackCommits ?? []),
    nextHistoryOffset,
    files: [...fileMap.values()].slice(0, MAX_FILES),
    diffMode,
    resolvedCommit,
    hasUncommitted,
  };
}

const trees = new Map<string, { at: number; tree: WorkspaceTreeResponse }>();

/** All files of the repository, tracked or not, without those it ignores. Kept for a moment: it is asked for as one types. */
export async function listWorkspaceTree(rootDir: string | null, now = Date.now()): Promise<WorkspaceTreeResponse> {
  if (!rootDir || !(await isGitRepo(rootDir))) return { available: false, files: [], truncated: false };
  const root = path.resolve(rootDir);
  const kept = trees.get(root);
  if (kept && now - kept.at < TREE_TTL_MS) return kept.tree;
  // Worktrees come and go: none is remembered for longer than it counts.
  for (const [dir, { at }] of trees) if (now - at >= TREE_TTL_MS) trees.delete(dir);
  let listed: string;
  try {
    listed = await runGit(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], 32 * 1024 * 1024);
  } catch {
    return { available: false, files: [], truncated: false };
  }
  const all = [...new Set(listed.split("\0").filter(file => file && !privatePath(file)))].sort();
  const tree = { available: true, files: all.slice(0, MAX_TREE_FILES), truncated: all.length > MAX_TREE_FILES };
  trees.set(root, { at: now, tree });
  return tree;
}

export async function readWorkspaceFile(rootDir: string | null, rawPath: string, opts: { commit?: string } = {}): Promise<WorkspaceFileDetail> {
  if (!rootDir || !fs.existsSync(rootDir)) {
    throw new HttpError(404, "workspace_unavailable", "Workspace directory is not available on this server.");
  }
  const commit = validateCommit(opts.commit);
  const resolvedRoot = path.resolve(rootDir);
  const { relPath, fullPath } = resolveWorkspaceFilePath(resolvedRoot, rawPath);
  const gitRepo = await isGitRepo(resolvedRoot);

  let exists = false;
  let binary = false;
  let truncated = false;
  let sizeBytes = 0;
  let content: string | null = null;
  let lineCount = 0;

  if (commit && gitRepo) {
    try {
      const { stdout: buf } = await run("git", ["-c", safeDirectory(resolvedRoot), "show", `${commit}:${relPath}`], {
        cwd: resolvedRoot,
        encoding: "buffer",
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
        timeout: 10_000,
        maxBuffer: WORKSPACE_MAX_BYTES * 4,
      });
      exists = true;
      sizeBytes = buf.length;
      binary = isBinaryBuffer(buf);
      if (!binary) {
        truncated = buf.length > WORKSPACE_MAX_BYTES;
        content = (truncated ? buf.subarray(0, WORKSPACE_MAX_BYTES) : buf).toString("utf8");
        lineCount = content ? content.split("\n").length : 0;
      }
    } catch {
      exists = false;
    }
  } else if (fs.existsSync(fullPath)) {
    const stat = fs.statSync(fullPath);
    if (!stat.isFile()) throw new HttpError(400, "not_a_file", "Target path is not a regular file.");
    exists = true;
    sizeBytes = stat.size;
    const readLen = Math.min(stat.size, WORKSPACE_MAX_BYTES + 1);
    const fd = fs.openSync(fullPath, "r");
    try {
      const buf = Buffer.alloc(readLen);
      const bytesRead = fs.readSync(fd, buf, 0, readLen, 0);
      const slice = buf.subarray(0, bytesRead);
      binary = isBinaryBuffer(slice);
      if (!binary) {
        truncated = stat.size > WORKSPACE_MAX_BYTES;
        content = (truncated ? slice.subarray(0, WORKSPACE_MAX_BYTES) : slice).toString("utf8");
        lineCount = content ? content.split("\n").length : 0;
      }
    } finally {
      fs.closeSync(fd);
    }
  }

  let diff: string | null = null;
  let diffTruncated = false;
  let status: WorkspaceFileStatus | null = null;
  let diffCommit: TaskCommit | null = null;

  if (gitRepo) {
    let rawDiff: string | null = null;
    if (commit) {
      rawDiff = await tryGit(resolvedRoot, ["show", "--first-parent", "--no-color", "--format=", "-U3", commit, "--", relPath]);
      const st = (await tryGit(resolvedRoot, ["show", "--first-parent", "--format=", "--name-status", commit, "--", relPath]))?.trim();
      if (st) status = statusFromCode(st.split("\t")[0] ?? "M");
      if (rawDiff?.trim()) {
        diffCommit = (await resolveCommitInfo(resolvedRoot, commit)) ?? { id: commit, title: "" };
      }
    } else {
      const branch = (await tryGit(resolvedRoot, ["rev-parse", "--abbrev-ref", "HEAD"]))?.trim() || null;
      const base = await findBaseRef(resolvedRoot, branch);
      const diffTarget = base ?? "HEAD";
      rawDiff =
        (await tryGit(resolvedRoot, ["diff", "--no-color", "-U3", diffTarget, "--", relPath])) ??
        (await tryGit(resolvedRoot, ["diff", "--cached", "--no-color", "-U3", "--", relPath]));
      const st = (
        (await tryGit(resolvedRoot, ["diff", "--name-status", diffTarget, "--", relPath])) ??
        (await tryGit(resolvedRoot, ["diff", "--cached", "--name-status", "--", relPath]))
      )?.trim();
      if (st) status = statusFromCode(st.split("\t")[0] ?? "M");
      if (!rawDiff?.trim() && exists) {
        const untracked = (await tryGit(resolvedRoot, ["ls-files", "--others", "--exclude-standard", "--", relPath]))?.trim();
        if (untracked) {
          status = "untracked";
          if (!binary && content !== null) rawDiff = syntheticAddedDiff(relPath, content);
        }
      }
      if (!rawDiff?.trim()) {
        // Working tree is clean for this file: show the most recent commit that touched it so "Diff" isn't blank.
        const lastLog =
          (await tryGit(resolvedRoot, ["log", "-n", "1", "--no-merges", "--format=%h%x09%s", "--", relPath]))?.trim() ||
          (await tryGit(resolvedRoot, ["log", "-n", "1", "--format=%h%x09%s", "--", relPath]))?.trim() ||
          "";
        const lastCommit = parseCommitLine(lastLog.split("\n")[0] ?? "");
        if (lastCommit) {
          const committedDiff = await tryGit(resolvedRoot, ["show", "--first-parent", "--no-color", "--format=", "-U3", lastCommit.id, "--", relPath]);
          if (committedDiff?.trim()) {
            rawDiff = committedDiff;
            diffCommit = lastCommit;
            const cst = (await tryGit(resolvedRoot, ["show", "--first-parent", "--format=", "--name-status", lastCommit.id, "--", relPath]))?.trim();
            if (cst) status = statusFromCode(cst.split("\t")[0] ?? "M");
          }
        }
      }
    }
    if (rawDiff && rawDiff.trim()) {
      const capped = truncateUtf8(rawDiff, WORKSPACE_MAX_BYTES);
      diff = capped.text;
      diffTruncated = capped.truncated;
    }
  }

  return {
    path: relPath,
    exists,
    binary,
    truncated,
    sizeBytes,
    lineCount,
    content,
    diff,
    diffTruncated,
    status,
    diffCommit,
  };
}

/** Resolves the best local workspace directory for a task or project chat, if present on this machine. */
export async function resolveLocalWorkspace(
  app: FastifyInstance,
  opts: {
    spaceId: string;
    projectId: string | null;
    worktree?: string | null;
    chat?: boolean;
    viewerId?: string;
    handoffWorktree?: string | null;
    repository?: string | null;
  },
): Promise<string | null> {
  // A repository match alone does not prove ownership of a local checkout.
  if (opts.viewerId) {
    const members = app.db.select({ id: effectiveWorkspaceMembers.userId }).from(effectiveWorkspaceMembers)
      .where(eq(effectiveWorkspaceMembers.workspaceId, opts.spaceId)).all();
    if (!members.some(m => m.id === opts.viewerId)) return null;
    const foreign = app.db.select({ owner: agents.ownerUserId }).from(agents).where(eq(agents.spaceId, opts.spaceId)).all();
    if (members.some(m => m.id !== opts.viewerId) || foreign.some(m => m.owner !== opts.viewerId)) {
      if (!opts.projectId) return null;
      const own = app.db.select({ dir: agentTasks.worktree }).from(agentTasks)
        .innerJoin(agents, eq(agentTasks.assigneeAgentId, agents.id))
        .where(and(eq(agentTasks.spaceId, opts.spaceId), eq(agentTasks.projectId, opts.projectId),
          eq(agents.ownerUserId, opts.viewerId), eq(agentTasks.ownerUserId, opts.viewerId), isNotNull(agentTasks.worktree)))
        .orderBy(desc(agentTasks.updatedAt)).all();
      for (const { dir } of own) {
        if (!dir || !(opts.chat || opts.worktree === dir) || !(await isGitRepo(dir))) continue;
        if (await dirMatchesRepo(dir, opts.repository)) return path.resolve(dir);
      }
      return null;
    }
  }
  for (const direct of [opts.worktree, opts.handoffWorktree]) {
    if (direct && fs.existsSync(direct) && (await dirMatchesRepo(direct, opts.repository))) return path.resolve(direct);
  }

  if (opts.repository) {
    if (!opts.chat && fs.existsSync(opts.repository)) return path.resolve(opts.repository);
    const key = repositoryKey(opts.repository);
    if (key) {
      const candidates = new Set<string>();
      for (const dir of savedRunnerProjectDirs()) candidates.add(dir);
      const cwdTop = await gitTopLevel(process.cwd());
      if (cwdTop) candidates.add(cwdTop);
      if (opts.projectId) {
        const recent = app.db
          .select({ worktree: agentTasks.worktree })
          .from(agentTasks)
          .where(and(eq(agentTasks.spaceId, opts.spaceId), eq(agentTasks.projectId, opts.projectId), isNotNull(agentTasks.worktree)))
          .orderBy(desc(agentTasks.updatedAt))
          .limit(10)
          .all();
        for (const r of recent) {
          if (r.worktree && fs.existsSync(r.worktree)) candidates.add(path.resolve(r.worktree));
        }
      }
      for (const dir of candidates) {
        if (await repoMatchesKey(dir, key)) return path.resolve(dir);
      }
      if (cwdTop && opts.projectId && (await isProjectCheckout(app, cwdTop, key, opts.spaceId, opts.projectId))) return cwdTop;
    }
  }

  if (opts.chat || opts.repository) return null;

  if (opts.projectId) {
    const recent = app.db
      .select({ worktree: agentTasks.worktree })
      .from(agentTasks)
      .where(and(eq(agentTasks.spaceId, opts.spaceId), eq(agentTasks.projectId, opts.projectId), isNotNull(agentTasks.worktree)))
      .orderBy(desc(agentTasks.updatedAt))
      .limit(5)
      .all();
    for (const r of recent) {
      if (r.worktree && fs.existsSync(r.worktree)) return path.resolve(r.worktree);
    }
  }

  for (const dir of savedRunnerProjectDirs()) {
    if (await isGitRepo(dir)) return path.resolve(dir);
  }
  return await gitTopLevel(process.cwd());
}
