import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { repositoryKey } from "@nootion/shared";
import { listAccounts } from "./accounts.js";

/** Maximum bytes returned for one remote file (same cap as the server workspace reader). */
export const REMOTE_FILE_MAX_BYTES = 200 * 1024;

/** A file the personal runner may hand back to its owner. */
export interface RemoteFileRead {
  path: string;
  exists: boolean;
  binary: boolean;
  truncated: boolean;
  sizeBytes: number;
  lineCount: number;
  content: string | null;
}

const SECRET_NAME =
  /(?:^|\/)(?:\.git|\.ssh|\.aws|\.env(?:\..*)?|\.npmrc|\.netrc|\.git-credentials|id_rsa|id_ed25519|agents\.json|control\.json|[^/]+\.(?:pem|p12|key))(?:\/|$)/i;

/**
 * Expands `~` and resolves the real path when the file exists.
 * @param raw Path from a chat link or a failure card.
 * @param home User home directory.
 */
export function expandHomePath(raw: string, home = os.homedir()): string {
  const trimmed = raw.trim();
  if (trimmed === "~") return home;
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) return path.join(home, trimmed.slice(2));
  return trimmed;
}

/**
 * Project checkouts this computer's runners work in: host and isolated accounts.
 * @param home User home directory.
 */
export function knownWorkspaceRoots(home = os.homedir()): string[] {
  const roots = new Set<string>();
  const addProjects = (file: string) => {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
      for (const value of Object.values(parsed)) {
        if (typeof value === "string" && value && fs.existsSync(value)) roots.add(fs.realpathSync(value));
      }
    } catch {
      // Missing or unreadable projects.json is not a workspace.
    }
  };
  addProjects(path.join(home, ".nootion", "projects.json"));
  for (const account of listAccounts(home)) {
    addProjects(path.join(account.dataDir, "projects.json"));
    if (account.defaultRepoDir && fs.existsSync(account.defaultRepoDir)) {
      try {
        roots.add(fs.realpathSync(account.defaultRepoDir));
      } catch {
        // Skip a broken default repo path.
      }
    }
    const repos = path.join(account.dataDir, "repos");
    if (fs.existsSync(repos)) {
      try {
        for (const name of fs.readdirSync(repos)) {
          const dir = path.join(repos, name);
          if (fs.existsSync(path.join(dir, ".git"))) roots.add(fs.realpathSync(dir));
        }
      } catch {
        // Skip an unreadable repos folder.
      }
    }
  }
  return [...roots];
}

/**
 * Whether `dir` is a checkout whose remote matches `repository`.
 * @param dir Local checkout.
 * @param repository Repository address or `owner/name`.
 */
export function checkoutMatchesRepo(dir: string, repository: string): boolean {
  const wanted = repositoryKey(repository);
  if (!wanted) return false;
  try {
    const remotes = execFileSync("git", ["remote", "-v"], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    return remotes.split("\n").some((line) => repositoryKey(line.split(/\s+/)[1] ?? "") === wanted);
  } catch {
    return false;
  }
}

/**
 * Checkouts of one repository on this computer. Empty when that repository is not here.
 * @param repository Repository address or `owner/name`.
 * @param home User home directory.
 */
export function workspaceRootsForRepo(repository: string, home = os.homedir()): string[] {
  return knownWorkspaceRoots(home).filter((root) => checkoutMatchesRepo(root, repository));
}

/**
 * True when `file` is a runner or CLI log under this user's `~/.nootion`.
 * Credentials and JSON state files stay closed.
 * @param file Absolute resolved path.
 * @param home User home directory.
 */
export function isAllowedLogFile(file: string, home = os.homedir()): boolean {
  const nootion = realOrResolve(path.join(home, ".nootion"));
  const resolved = realOrResolve(file);
  if (resolved !== nootion && !resolved.startsWith(nootion + path.sep)) return false;
  if (SECRET_NAME.test(resolved)) return false;
  const base = path.basename(resolved);
  return base === "runner.log" || base.endsWith(".log");
}

/**
 * True when `file` sits inside one of the known project checkouts and is not a secret.
 * @param file Absolute resolved path.
 * @param roots Real workspace roots.
 */
export function isAllowedWorkspaceFile(file: string, roots: string[]): boolean {
  const resolved = path.resolve(file);
  if (SECRET_NAME.test(resolved)) return false;
  return roots.some((root) => resolved === root || resolved.startsWith(root + path.sep));
}

/**
 * Re-anchors a cross-machine absolute path onto a local checkout of the same repository.
 * @param raw Requested path.
 * @param roots Real workspace roots.
 */
export function reanchorWorkspacePath(raw: string, roots: string[]): string | null {
  const normalized = raw.replaceAll("\\", "/");
  for (const root of roots) {
    const base = path.basename(root);
    const marker = `/${base}/`;
    const at = normalized.toLowerCase().lastIndexOf(marker.toLowerCase());
    if (at < 0) continue;
    const rel = normalized.slice(at + marker.length);
    if (!rel || rel.includes("..")) continue;
    const candidate = path.resolve(root, rel);
    if (isAllowedWorkspaceFile(candidate, [root])) return candidate;
  }
  const suffix = normalized.match(/\/((?:apps|packages|src|docs|scripts|test|tests|lib)\/.+)$/);
  if (suffix?.[1]) {
    for (const root of roots) {
      const candidate = path.resolve(root, suffix[1]);
      if (fs.existsSync(candidate) && isAllowedWorkspaceFile(candidate, [root])) return candidate;
    }
  }
  return null;
}

function isBinaryBuffer(buf: Buffer): boolean {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

/**
 * Reads one owner-visible file from this computer: a project file or a Nootion log.
 * @param raw Path from the chat, possibly absolute or `~/…`.
 * @param home User home directory.
 */
export function readRemoteFile(raw: string, home = os.homedir(), repo?: string): RemoteFileRead {
  if (!raw.trim() || raw.includes("\0") || raw.includes("..")) {
    throw new Error("Invalid file path.");
  }
  const expanded = expandHomePath(raw, home);
  const roots = repo?.trim() ? workspaceRootsForRepo(repo, home) : knownWorkspaceRoots(home);
  if (repo?.trim() && !roots.length && !isAllowedLogFile(path.isAbsolute(expanded) ? expanded : "", home)) {
    return { path: expanded, exists: false, binary: false, truncated: false, sizeBytes: 0, lineCount: 0, content: null };
  }
  let target = path.isAbsolute(expanded) ? path.resolve(expanded) : reanchorWorkspacePath(`/${expanded}`, roots) ?? path.resolve(expanded);
  if (path.isAbsolute(expanded) && !fs.existsSync(target)) {
    target = reanchorWorkspacePath(expanded, roots) ?? target;
  } else if (path.isAbsolute(expanded) && !isAllowedLogFile(target, home) && !isAllowedWorkspaceFile(safeReal(target), roots)) {
    target = reanchorWorkspacePath(expanded, roots) ?? target;
  }
  const real = fs.existsSync(target) ? safeReal(target) : target;
  if (!isAllowedLogFile(real, home) && !isAllowedWorkspaceFile(real, roots)) {
    throw new Error("File path is outside the allowed workspace and logs.");
  }
  if (!fs.existsSync(real) || !fs.statSync(real).isFile()) {
    return { path: real, exists: false, binary: false, truncated: false, sizeBytes: 0, lineCount: 0, content: null };
  }
  const stat = fs.statSync(real);
  const readLen = Math.min(stat.size, REMOTE_FILE_MAX_BYTES + 1);
  const fd = fs.openSync(real, "r");
  try {
    const buf = Buffer.alloc(readLen);
    const bytesRead = fs.readSync(fd, buf, 0, readLen, 0);
    const slice = buf.subarray(0, bytesRead);
    const binary = isBinaryBuffer(slice);
    const truncated = stat.size > REMOTE_FILE_MAX_BYTES;
    const content = binary ? null : (truncated ? slice.subarray(0, REMOTE_FILE_MAX_BYTES) : slice).toString("utf8");
    return {
      path: real,
      exists: true,
      binary,
      truncated,
      sizeBytes: stat.size,
      lineCount: content ? content.split("\n").length : 0,
      content,
    };
  } finally {
    fs.closeSync(fd);
  }
}

function safeReal(file: string): string {
  return realOrResolve(file);
}

function realOrResolve(file: string): string {
  try {
    return fs.realpathSync(file);
  } catch {
    return path.resolve(file);
  }
}
