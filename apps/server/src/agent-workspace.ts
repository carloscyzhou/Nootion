import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { and, desc, eq, isNotNull } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import {
  repositoryKey,
  type TaskCommit,
  type WorkspaceChangedFile,
  type WorkspaceChangesResponse,
  type WorkspaceFileDetail,
  type WorkspaceFileStatus,
  type WorkspaceTreeResponse,
} from "@nootion/shared";
import { agentTasks } from "./db/schema.js";
import { HttpError } from "./http.js";

/** Maximum bytes returned for a single file body or unified diff (200 KB). */
export const WORKSPACE_MAX_BYTES = 200 * 1024;
const COMMIT_RE = /^[0-9a-f]{6,40}$/i;
const MAX_FILES = 300;
const MAX_TREE_FILES = 20_000;
const TREE_TTL_MS = 10_000;

function runGit(cwd: string, args: string[], maxBuffer = 4 * 1024 * 1024): string {
  return execFileSync("git", ["-c", `safe.directory=${cwd}`, "-c", "core.quotepath=off", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    timeout: 10_000,
    maxBuffer,
  });
}

function tryGit(cwd: string, args: string[]): string | null {
  try {
    return runGit(cwd, args);
  } catch {
    return null;
  }
}

function isGitRepo(dir: string): boolean {
  if (!dir || !fs.existsSync(dir)) return false;
  return tryGit(dir, ["rev-parse", "--is-inside-work-tree"])?.trim() === "true";
}

function gitTopLevel(dir: string): string | null {
  if (!dir || !fs.existsSync(dir)) return null;
  const top = tryGit(dir, ["rev-parse", "--show-toplevel"])?.trim();
  return top ? path.resolve(top) : null;
}

function repoMatchesKey(dir: string, key: string): boolean {
  const remotes = tryGit(dir, ["remote", "-v"]);
  if (!remotes) return false;
  for (const line of remotes.split("\n")) {
    const remoteUrl = line.split(/\s+/)[1] ?? "";
    if (repositoryKey(remoteUrl) === key) return true;
  }
  return false;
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
  if (!segments.length || segments.some((s) => s === ".." || s === ".") || segments[0] === ".git") {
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

function findBaseRef(rootDir: string, branch: string | null): string | null {
  if (!branch || ["develop", "main", "master", "HEAD"].includes(branch)) return null;
  for (const candidate of ["origin/develop", "origin/main", "origin/master", "develop", "main", "master"]) {
    const base = tryGit(rootDir, ["merge-base", "HEAD", candidate])?.trim();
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

export function listWorkspaceChanges(
  rootDir: string | null,
  opts: {
    commit?: string;
    fallbackFiles?: string[];
    fallbackCommits?: TaskCommit[];
    fallbackBranch?: string | null;
  } = {},
): WorkspaceChangesResponse {
  const commit = validateCommit(opts.commit);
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
  if (!isGitRepo(resolvedRoot)) {
    return {
      available: true,
      rootLabel,
      branch: opts.fallbackBranch ?? null,
      commits: opts.fallbackCommits ?? [],
      files: (opts.fallbackFiles ?? []).slice(0, MAX_FILES).map((p) => ({ path: p, status: "modified", additions: null, deletions: null })),
    };
  }

  const branch = tryGit(resolvedRoot, ["rev-parse", "--abbrev-ref", "HEAD"])?.trim() || opts.fallbackBranch || null;
  const base = findBaseRef(resolvedRoot, branch);

  const logRange = base ? [`${base}..HEAD`, "-20"] : ["-15"];
  const logRaw = tryGit(resolvedRoot, ["log", "--no-merges", "--format=%h%x09%s", ...logRange]) ?? "";
  const gitCommits: TaskCommit[] = logRaw
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const tab = line.indexOf("\t");
      return { id: (tab >= 0 ? line.slice(0, tab) : line).trim(), title: (tab >= 0 ? line.slice(tab + 1) : "").trim().slice(0, 200) };
    });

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

  if (commit) {
    parseNameStatus(tryGit(resolvedRoot, ["show", "--format=", "--name-status", commit]) ?? "");
    parseNumstat(tryGit(resolvedRoot, ["show", "--format=", "--numstat", commit]) ?? "");
  } else {
    const diffTarget = base ?? "HEAD";
    parseNameStatus(tryGit(resolvedRoot, ["diff", "--name-status", diffTarget]) ?? "");
    parseNumstat(tryGit(resolvedRoot, ["diff", "--numstat", diffTarget]) ?? "");
    const untracked = tryGit(resolvedRoot, ["ls-files", "--others", "--exclude-standard"]) ?? "";
    for (const filePath of untracked.split("\n").map((s) => s.trim()).filter(Boolean)) {
      if (!fileMap.has(filePath)) {
        fileMap.set(filePath, { path: filePath, status: "untracked", additions: null, deletions: null });
      }
    }
  }

  return {
    available: true,
    rootLabel,
    branch,
    commits: gitCommits.length ? gitCommits : (opts.fallbackCommits ?? []),
    files: [...fileMap.values()].slice(0, MAX_FILES),
  };
}

const trees = new Map<string, { at: number; tree: WorkspaceTreeResponse }>();

/** All files of the repository, tracked or not, without those it ignores. Kept for a moment: it is asked for as one types. */
export function listWorkspaceTree(rootDir: string | null, now = Date.now()): WorkspaceTreeResponse {
  if (!rootDir || !isGitRepo(rootDir)) return { available: false, files: [], truncated: false };
  const root = path.resolve(rootDir);
  const kept = trees.get(root);
  if (kept && now - kept.at < TREE_TTL_MS) return kept.tree;
  // Worktrees come and go: none is remembered for longer than it counts.
  for (const [dir, { at }] of trees) if (now - at >= TREE_TTL_MS) trees.delete(dir);
  let listed: string;
  try {
    listed = runGit(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], 32 * 1024 * 1024);
  } catch {
    return { available: false, files: [], truncated: false };
  }
  const all = [...new Set(listed.split("\0").filter(Boolean))].sort();
  const tree = { available: true, files: all.slice(0, MAX_TREE_FILES), truncated: all.length > MAX_TREE_FILES };
  trees.set(root, { at: now, tree });
  return tree;
}

export function readWorkspaceFile(
  rootDir: string | null,
  rawPath: string,
  opts: { commit?: string } = {},
): WorkspaceFileDetail {
  if (!rootDir || !fs.existsSync(rootDir)) {
    throw new HttpError(404, "workspace_unavailable", "Workspace directory is not available on this server.");
  }
  const commit = validateCommit(opts.commit);
  const resolvedRoot = path.resolve(rootDir);
  const { relPath, fullPath } = resolveWorkspaceFilePath(resolvedRoot, rawPath);
  const gitRepo = isGitRepo(resolvedRoot);

  let exists = false;
  let binary = false;
  let truncated = false;
  let sizeBytes = 0;
  let content: string | null = null;
  let lineCount = 0;

  if (commit && gitRepo) {
    try {
      const buf = execFileSync("git", ["-c", `safe.directory=${resolvedRoot}`, "show", `${commit}:${relPath}`], {
        cwd: resolvedRoot,
        stdio: ["ignore", "pipe", "pipe"],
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

  if (gitRepo) {
    let rawDiff: string | null = null;
    if (commit) {
      rawDiff = tryGit(resolvedRoot, ["show", "--no-color", "--format=", "-U3", commit, "--", relPath]);
      const st = tryGit(resolvedRoot, ["show", "--format=", "--name-status", commit, "--", relPath])?.trim();
      if (st) status = statusFromCode(st.split("\t")[0] ?? "M");
    } else {
      const branch = tryGit(resolvedRoot, ["rev-parse", "--abbrev-ref", "HEAD"])?.trim() || null;
      const base = findBaseRef(resolvedRoot, branch);
      const diffTarget = base ?? "HEAD";
      rawDiff = tryGit(resolvedRoot, ["diff", "--no-color", "-U3", diffTarget, "--", relPath]);
      const st = tryGit(resolvedRoot, ["diff", "--name-status", diffTarget, "--", relPath])?.trim();
      if (st) status = statusFromCode(st.split("\t")[0] ?? "M");
      if (!rawDiff?.trim() && exists) {
        const untracked = tryGit(resolvedRoot, ["ls-files", "--others", "--exclude-standard", "--", relPath])?.trim();
        if (untracked) {
          status = "untracked";
          if (!binary && content !== null) rawDiff = syntheticAddedDiff(relPath, content);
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
  };
}

/** Resolves the best local workspace directory for a task or project chat, if present on this machine. */
export function resolveLocalWorkspace(
  app: FastifyInstance,
  opts: {
    spaceId: string;
    projectId: string | null;
    worktree?: string | null;
    handoffWorktree?: string | null;
    repository?: string | null;
  },
): string | null {
  for (const direct of [opts.worktree, opts.handoffWorktree]) {
    if (direct && fs.existsSync(direct)) return path.resolve(direct);
  }

  if (opts.repository) {
    if (fs.existsSync(opts.repository)) return path.resolve(opts.repository);
    const key = repositoryKey(opts.repository);
    if (key) {
      const candidates = new Set<string>();
      for (const dir of savedRunnerProjectDirs()) candidates.add(dir);
      const cwdTop = gitTopLevel(process.cwd());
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
        if (repoMatchesKey(dir, key)) return path.resolve(dir);
      }
    }
  }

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
    if (isGitRepo(dir)) return path.resolve(dir);
  }
  return gitTopLevel(process.cwd());
}
