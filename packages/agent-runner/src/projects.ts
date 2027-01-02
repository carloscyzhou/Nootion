import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { repositoryKey, type RunnerWorkspaceConfig } from "@nootion/shared";
import { say } from "./say.js";

/** Where agents work: a project for all spaces ("*"), or one of its own for a space. */
type Projects = Record<string, string>;

const storePath = (home: string, dataDir?: string) => path.join(workStoreDir(home, dataDir), "projects.json");
/** Account folders isolate CLI logins only; their work files share the machine directory. */
const isAccountDataDir = (home: string, dataDir?: string) => {
  if (!dataDir) return false;
  const accounts = path.resolve(home, ".nootion", "accounts");
  const resolved = path.resolve(dataDir);
  return resolved === accounts || resolved.startsWith(`${accounts}${path.sep}`);
};
const isIsolatedDataDir = (home: string, dataDir?: string) =>
  Boolean(dataDir && path.resolve(dataDir) !== path.resolve(path.join(home, ".nootion")) && !isAccountDataDir(home, dataDir));
/** Where the single working-directory setting is stored: machine-wide, except a separate Nootion user profile. */
const workStoreDir = (home: string, dataDir?: string) =>
  isIsolatedDataDir(home, dataDir) ? dataDir! : path.join(home, ".nootion");
const reposDirStorePath = (home: string, dataDir?: string) => path.join(workStoreDir(home, dataDir), "repos-dir.json");
const workDirStorePath = (home: string, dataDir?: string) => path.join(workStoreDir(home, dataDir), "workdir.json");

/** Root directory where GitHub repositories live (machine-wide for default profile, per-dataDir for isolated users). */
export function savedReposDir(home: string, dataDir?: string): string | null {
  const isolated = isIsolatedDataDir(home, dataDir);
  if (!isolated) {
    const fromEnv = process.env.NOOTION_REPOS_DIR?.trim();
    if (fromEnv) return path.resolve(fromEnv);
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(reposDirStorePath(home, dataDir), "utf8")) as { dir?: unknown };
    return typeof parsed.dir === "string" && parsed.dir.trim() ? path.resolve(parsed.dir.trim()) : null;
  } catch {
    return null;
  }
}

/** Saves (or clears when null) the GitHub repositories root directory for default or isolated user profile. */
export function saveReposDir(home: string, dir: string | null, dataDir?: string): string | null {
  const file = reposDirStorePath(home, dataDir);
  if (!dir || !dir.trim()) {
    fs.rmSync(file, { force: true });
    return null;
  }
  const resolved = path.resolve(dir.trim());
  fs.mkdirSync(resolved, { recursive: true });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ dir: resolved }, null, 2)}\n`);
  return resolved;
}

/** The one working directory: saved path, otherwise ~/GitHub (or the profile data dir for another Nootion user). */
export function currentWorkDir(home: string, dataDir?: string): string {
  return savedWorkDir(home, dataDir) ?? defaultCloneRoot(home, dataDir);
}

export const chatWorkspaceRoot = (home: string, dataDir?: string) => path.join(currentWorkDir(home, dataDir), "Nootion-Chats");

export const defaultCloneRoot = (home: string, dataDir?: string) =>
  isIsolatedDataDir(home, dataDir) ? path.join(dataDir!, "repos") : path.join(home, "GitHub");

/** Reads the single working directory, falling back to the older repos-dir / projects["*"] settings. */
export function savedWorkDir(home: string, dataDir?: string): string | null {
  const isolated = isIsolatedDataDir(home, dataDir);
  if (!isolated) {
    const fromEnv = process.env.NOOTION_WORK_DIR?.trim() || process.env.NOOTION_REPOS_DIR?.trim();
    if (fromEnv) return path.resolve(fromEnv);
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(workDirStorePath(home, dataDir), "utf8")) as { dir?: unknown };
    if (typeof parsed.dir === "string" && parsed.dir.trim()) return path.resolve(parsed.dir.trim());
  } catch {
    // Fall through to older settings.
  }
  const repos = savedReposDir(home, dataDir);
  if (repos) return repos;
  const project = savedProjects(home, dataDir)["*"]?.trim();
  return project ? path.resolve(project) : null;
}

/** Saves the single working directory and keeps the older repos/projects files in sync. */
export function saveWorkDir(home: string, dir: string | null, dataDir?: string): string | null {
  const file = workDirStorePath(home, dataDir);
  if (!dir || !dir.trim()) {
    fs.rmSync(file, { force: true });
    saveReposDir(home, null, dataDir);
    return null;
  }
  const resolved = path.resolve(dir.trim());
  fs.mkdirSync(resolved, { recursive: true });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ dir: resolved }, null, 2)}\n`);
  saveReposDir(home, resolved, dataDir);
  saveProject(home, "*", resolved, dataDir);
  return resolved;
}

/** Clones a GitHub repository into the user's isolated repos dir (or ~/GitHub for default profile) without writing tokens to .git/config. */
export function cloneRepository(
  home: string,
  info: { owner: string; repo: string; cloneUrl: string; token?: string | null },
  dataDir?: string,
): string {
  const baseDir = currentWorkDir(home, dataDir);
  fs.mkdirSync(baseDir, { recursive: true });
  // The working directory may already be this repository's checkout. Do not join the repo name again.
  if (repositoryMatches(baseDir, info.cloneUrl)) return path.resolve(baseDir);
  const safeName = info.repo.replace(/[^A-Za-z0-9._-]/g, "_") || "repo";
  const safeOwner = info.owner.replace(/[^A-Za-z0-9._-]/g, "_") || "owner";
  let target = path.join(baseDir, safeName);
  if (fs.existsSync(target)) {
    const existing = repositoryOf(target);
    if (existing) {
      try {
        const remotes = execFileSync("git", ["remote", "-v"], { cwd: existing, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
        const wanted = repositoryKey(info.cloneUrl);
        if (wanted && remotes.split("\n").some((line) => repositoryKey(line.split(/\s+/)[1] ?? "") === wanted)) {
          return existing;
        }
      } catch {
        // Fall through to owner-prefixed directory name.
      }
    }
    target = path.join(baseDir, `${safeOwner}-${safeName}`);
  }
  const args: string[] = [];
  if (info.token) {
    const basic = Buffer.from(`x-access-token:${info.token}`, "utf8").toString("base64");
    args.push("-c", `http.extraheader=Authorization: Basic ${basic}`);
  }
  args.push("clone", info.cloneUrl, target);
  execFileSync("git", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" },
  });
  return target;
}

export function savedProjects(home: string, dataDir?: string): Projects {
  try {
    return JSON.parse(fs.readFileSync(storePath(home, dataDir), "utf8")) as Projects;
  } catch {
    return {};
  }
}

export function saveProject(home: string, space: string, dir: string, dataDir?: string) {
  const file = storePath(home, dataDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ ...savedProjects(home, dataDir), [space]: dir }, null, 2)}\n`);
}

const FORBIDDEN_UNIX_ROOTS = [
  "/",
  "/etc",
  "/private/etc",
  "/System",
  "/Library",
  "/usr",
  "/bin",
  "/sbin",
  "/dev",
  "/proc",
  "/sys",
  "/var/db",
  "/private/var/db",
  "/var/root",
  "/private/var/root",
  "/var/run",
  "/private/var/run",
  "/var/protected",
  "/private/var/protected",
];

/** Sensitive user directories & CLI credential directories under $HOME that must never be used as agent workspaces. */
const SENSITIVE_HOME_REL_DIRS = [
  ".ssh",
  ".gnupg",
  ".aws",
  ".nootion",
  ".claude",
  ".codex",
  ".gemini",
  ".copilot",
  ".grok",
  ".qwen",
  ".antigravity",
  ".config/opencode",
  ".local/share/opencode",
  ".config/gh",
  ".config/grok",
  ".config/claude",
  ".config/codex",
];

const CASE_INSENSITIVE_FS = process.platform === "darwin" || process.platform === "win32";

/** Resolves symlinks on the nearest existing ancestor (including dangling symlinks) without creating directories. */
function canonicalizePath(target: string, depth = 0): string {
  const abs = path.resolve(target);
  if (depth > 16) return abs;
  const tail: string[] = [];
  let cur = abs;
  while (true) {
    try {
      const real = fs.realpathSync(cur);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch {
      try {
        const lstat = fs.lstatSync(cur);
        if (lstat.isSymbolicLink()) {
          const linkTarget = path.resolve(path.dirname(cur), fs.readlinkSync(cur));
          const resolvedLink = canonicalizePath(linkTarget, depth + 1);
          return tail.length ? path.join(resolvedLink, ...tail.reverse()) : resolvedLink;
        }
      } catch {
        // Entry does not exist yet; continue walking up to the nearest existing ancestor.
      }
      const parent = path.dirname(cur);
      if (parent === cur) return abs;
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

function normalizeForCompare(p: string): string {
  const abs = path.resolve(p);
  const root = path.parse(abs).root;
  const trimmed = abs === root ? abs : abs.replace(/[\\/]+$/, "");
  return CASE_INSENSITIVE_FS ? trimmed.toLowerCase() : trimmed;
}

function isSameOrInside(candidateNorm: string, forbiddenNorm: string): boolean {
  if (candidateNorm === forbiddenNorm) return true;
  const rootNorm = normalizeForCompare(path.parse(forbiddenNorm).root || "/");
  if (forbiddenNorm === rootNorm) return false;
  return candidateNorm.startsWith(`${forbiddenNorm}${path.sep}`) || candidateNorm.startsWith(`${forbiddenNorm}/`);
}

/** Expands leading `~` and validates that a user-provided workspace path is safe, non-system, and non-sensitive. */
export function resolveSafeWorkDir(
  rawPath: string,
  home: string,
  dataDir?: string,
): { ok: true; resolved: string } | { ok: false; error: string } {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes("\0")) return { ok: false, error: "Invalid directory path." };
  const expanded =
    trimmed === "~" ? home : trimmed.startsWith("~/") || trimmed.startsWith("~\\") ? path.join(home, trimmed.slice(2)) : trimmed;
  if (!path.isAbsolute(expanded)) {
    return { ok: false, error: "Directory path must be absolute (or start with ~/)." };
  }
  const resolved = path.resolve(expanded);
  const canonical = canonicalizePath(resolved);
  const candidateNorms = [normalizeForCompare(resolved), normalizeForCompare(canonical)];

  for (const p of [resolved, canonical]) {
    if (p === path.parse(p).root) {
      return { ok: false, error: "Filesystem root cannot be used as a working directory." };
    }
  }

  if (process.platform !== "win32") {
    for (const forbidden of FORBIDDEN_UNIX_ROOTS) {
      const forbiddenNorms = [normalizeForCompare(forbidden), normalizeForCompare(canonicalizePath(forbidden))];
      if (candidateNorms.some((cand) => forbiddenNorms.some((f) => isSameOrInside(cand, f)))) {
        return { ok: false, error: `System directory "${resolved}" cannot be used as a working directory.` };
      }
    }
  } else {
    for (const cand of candidateNorms) {
      if (/^[a-z]:\\(windows|program files|program files \(x86\)|programdata)(\\|$)/.test(cand)) {
        return { ok: false, error: `System directory "${resolved}" cannot be used as a working directory.` };
      }
    }
  }

  // Reject home directory itself (subdirectories like ~/Nootion are allowed, except sensitive dirs below).
  const homeNorms = [normalizeForCompare(home), normalizeForCompare(canonicalizePath(home))];
  if (candidateNorms.some((cand) => homeNorms.includes(cand))) {
    return { ok: false, error: "Home directory itself cannot be used as a working directory; choose a subdirectory instead." };
  }

  const sensitiveDirs = SENSITIVE_HOME_REL_DIRS.map((rel) => path.join(home, rel));
  if (dataDir && dataDir.trim()) sensitiveDirs.push(path.resolve(dataDir));
  for (const dir of sensitiveDirs) {
    const forbiddenNorms = [normalizeForCompare(dir), normalizeForCompare(canonicalizePath(dir))];
    if (candidateNorms.some((cand) => forbiddenNorms.some((f) => isSameOrInside(cand, f)))) {
      return { ok: false, error: `Sensitive or credential directory "${resolved}" cannot be used as a working directory.` };
    }
  }

  if (isICloudSyncedPath(resolved, home) || isICloudSyncedPath(canonical, home)) {
    return { ok: false, error: `iCloud sync directory "${resolved}" cannot be used as a working directory.` };
  }

  return { ok: true, resolved };
}

/**
 * Whether a path sits in an iCloud or other cloud-sync folder that should not hold the working directory.
 *
 * @param target Absolute path to check.
 * @param home User home directory.
 */
export function isICloudSyncedPath(target: string, home: string): boolean {
  const norms = [normalizeForCompare(target), normalizeForCompare(canonicalizePath(target))];
  const roots = [
    path.join(home, "Library", "Mobile Documents"),
    path.join(home, "Library", "CloudStorage"),
    path.join(home, "iCloud Drive"),
  ];
  for (const root of roots) {
    const forbidden = [normalizeForCompare(root), normalizeForCompare(canonicalizePath(root))];
    if (norms.some((cand) => forbidden.some((f) => isSameOrInside(cand, f)))) return true;
  }
  return norms.some((cand) => cand.includes(`${path.sep}com~apple~clouddocs`) || cand.includes("/com~apple~clouddocs") || cand.includes(`${path.sep}icloud drive`) || cand.includes("/icloud drive"));
}

/** Nearest existing ancestor of a path, used to check create permission before the folder exists. */
function nearestExistingDir(target: string): string | null {
  let cur = path.resolve(target);
  while (true) {
    const stat = fs.statSync(cur, { throwIfNoEntry: false });
    if (stat?.isDirectory()) return cur;
    const parent = path.dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

function canAccessDir(dir: string): boolean {
  try {
    fs.accessSync(dir, fs.constants.R_OK | fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** Confirms the runner can actually create a file in the directory, not only that permission bits look writable. */
function isWritableDir(dir: string): boolean {
  if (!canAccessDir(dir)) return false;
  const probe = path.join(dir, `.nootion-write-${process.pid}-${Date.now()}`);
  try {
    fs.writeFileSync(probe, "");
    fs.rmSync(probe, { force: true });
    return true;
  } catch {
    try {
      fs.rmSync(probe, { force: true });
    } catch {
      // Leave cleanup to the next inspect if the probe cannot be removed.
    }
    return false;
  }
}

export interface WorkDirInspection {
  ok: boolean;
  resolvedPath: string | null;
  exists: boolean;
  isDirectory: boolean;
  writable: boolean;
  isGitRepo: boolean;
  error?: string;
}

/** Validates a candidate working directory path on this machine without creating it. Missing folders are allowed when the parent is writable. */
export function inspectWorkDir(rawPath: string, home: string, dataDir?: string): WorkDirInspection {
  const check = resolveSafeWorkDir(rawPath, home, dataDir);
  if (!check.ok) {
    return { ok: false, resolvedPath: null, exists: false, isDirectory: false, writable: false, isGitRepo: false, error: check.error };
  }
  const { resolved } = check;
  const stat = fs.statSync(resolved, { throwIfNoEntry: false });
  if (!stat) {
    const parent = nearestExistingDir(path.dirname(resolved));
    const writable = Boolean(parent && canAccessDir(parent));
    return {
      ok: writable,
      resolvedPath: resolved,
      exists: false,
      isDirectory: false,
      writable,
      isGitRepo: false,
      ...(!writable ? { error: "Parent directory is not writable, so this folder cannot be created." } : {}),
    };
  }
  if (!stat.isDirectory()) {
    return {
      ok: false,
      resolvedPath: resolved,
      exists: true,
      isDirectory: false,
      writable: false,
      isGitRepo: false,
      error: "Path exists but is not a directory.",
    };
  }
  const writable = canAccessDir(resolved);
  const isGitRepo = Boolean(repositoryOf(resolved));
  return {
    ok: writable,
    resolvedPath: resolved,
    exists: true,
    isDirectory: true,
    writable,
    isGitRepo,
    ...(!writable ? { error: "Directory is not readable/writable by the runner process." } : {}),
  };
}

/** Byte size of a directory tree. Uses `du` when available so a large checkout stays fast. */
export function directoryBytes(dir: string): number {
  if (!dir || !fs.existsSync(dir)) return 0;
  try {
    const out = execFileSync("du", ["-sk", dir], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 20_000 });
    const kb = Number(out.trim().split(/\s+/)[0]);
    if (Number.isFinite(kb) && kb >= 0) return Math.round(kb * 1024);
  } catch {
    // Fall through to a bounded walk.
  }
  let total = 0;
  const walk = (current: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const child = path.join(current, entry.name);
      try {
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) walk(child);
        else total += fs.statSync(child).size;
      } catch {
        // Skip unreadable entries.
      }
    }
  };
  walk(dir);
  return total;
}

/** Roots that currently hold work files and should be merged into the single working directory. */
export function scatteredWorkRoots(home: string, dataDir?: string): string[] {
  const roots = new Set<string>();
  const add = (dir?: string | null) => {
    if (dir && fs.existsSync(dir)) roots.add(path.resolve(dir));
  };
  add(savedWorkDir(home, dataDir));
  add(savedReposDir(home, dataDir));
  add(savedProjects(home, dataDir)["*"]);
  add(defaultCloneRoot(home, dataDir));
  add(path.join(workStoreDir(home, dataDir), "chat-workspaces"));
  const accountsRoot = path.join(home, ".nootion", "accounts");
  if (!isIsolatedDataDir(home, dataDir) && fs.existsSync(accountsRoot)) {
    for (const name of fs.readdirSync(accountsRoot)) {
      const accountDir = path.join(accountsRoot, name);
      add(path.join(accountDir, "repos"));
      add(path.join(accountDir, "worktrees"));
      add(path.join(accountDir, "chat-workspaces"));
    }
  }
  if (dataDir && isAccountDataDir(home, dataDir)) {
    add(path.join(dataDir, "repos"));
    add(path.join(dataDir, "worktrees"));
    add(path.join(dataDir, "chat-workspaces"));
  }
  return [...roots];
}

/** Combined size of the current working directory and any leftover per-account copies. */
export function currentWorkBytes(home: string, dataDir?: string): number {
  const work = path.resolve(currentWorkDir(home, dataDir));
  let total = directoryBytes(work);
  for (const root of scatteredWorkRoots(home, dataDir)) {
    if (path.resolve(root) === work) continue;
    if (isSameOrInside(normalizeForCompare(root), normalizeForCompare(work))) continue;
    total += directoryBytes(root);
  }
  return total;
}

function gitAt(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function isGitDir(dir: string): boolean {
  return Boolean(repositoryOf(dir));
}

function dirtyPatch(repo: string): string {
  try {
    return execFileSync("git", ["diff", "--binary", "HEAD"], { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return "";
  }
}

function movePath(src: string, dest: string) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  try {
    fs.renameSync(src, dest);
  } catch {
    fs.cpSync(src, dest, { recursive: true, force: false, errorOnExist: false });
    fs.rmSync(src, { recursive: true, force: true });
  }
}

/**
 * Moves one leftover folder into the working directory.
 * Existing git checkouts are kept; unique branches and dirty files from the leftover copy are preserved, then the copy is removed.
 */
function absorbPath(src: string, destDir: string, backupRoot: string) {
  const resolvedSrc = path.resolve(src);
  const resolvedDestDir = path.resolve(destDir);
  if (resolvedSrc === resolvedDestDir) return;
  if (isSameOrInside(normalizeForCompare(resolvedSrc), normalizeForCompare(resolvedDestDir))) return;
  if (!fs.existsSync(resolvedSrc)) return;
  const name = path.basename(resolvedSrc);
  const dest = path.join(resolvedDestDir, name);
  if (!fs.existsSync(dest)) {
    movePath(resolvedSrc, dest);
    return;
  }
  if (isGitDir(resolvedSrc) && isGitDir(dest)) {
    try {
      gitAt(dest, ["fetch", resolvedSrc, "+refs/heads/*:refs/heads/merged/*"]);
    } catch {
      // Keep going: the leftover copy may have no unique commits.
    }
    const patch = dirtyPatch(resolvedSrc);
    if (patch.trim()) {
      const backup = path.join(backupRoot, `${name}-${Date.now()}.patch`);
      fs.mkdirSync(backupRoot, { recursive: true });
      fs.writeFileSync(backup, patch);
    }
    fs.rmSync(resolvedSrc, { recursive: true, force: true });
    return;
  }
  const stamp = path.join(resolvedDestDir, `${name}-merged-${Date.now()}`);
  movePath(resolvedSrc, stamp);
}

function absorbWorktrees(root: string, workDir: string, backupRoot: string) {
  if (!fs.existsSync(root)) return;
  for (const name of fs.readdirSync(root)) {
    const wt = path.join(root, name);
    if (!fs.statSync(wt, { throwIfNoEntry: false })?.isDirectory()) continue;
    let repoName = "repo";
    try {
      const common = gitAt(wt, ["rev-parse", "--git-common-dir"]);
      const main = path.resolve(wt, common, "..");
      repoName = path.basename(main);
      const destRepo = path.join(workDir, repoName);
      if (fs.existsSync(destRepo) && isGitDir(destRepo)) {
        gitAt(destRepo, ["fetch", wt, "+HEAD:refs/heads/merged-worktree/" + name]);
      }
    } catch {
      // Keep the worktree files if git metadata is incomplete.
    }
    const patch = isGitDir(wt) ? dirtyPatch(wt) : "";
    if (patch.trim()) {
      fs.mkdirSync(backupRoot, { recursive: true });
      fs.writeFileSync(path.join(backupRoot, `${name}-${Date.now()}.patch`), patch);
    }
    fs.rmSync(wt, { recursive: true, force: true });
  }
  try {
    if (fs.readdirSync(root).length === 0) fs.rmSync(root, { recursive: true, force: true });
  } catch {
    // Leave a non-empty leftover in place.
  }
}

/** Progress text while leftover folders or a working directory are moved. */
export type WorkDirProgress = (progress: string) => void;

/** Merges leftover per-account clones, worktrees and chat folders into the single working directory. */
export function mergeScatteredWorkDirs(home: string, dataDir?: string, onProgress?: WorkDirProgress): { workDir: string; bytes: number } {
  const workDir = currentWorkDir(home, dataDir);
  fs.mkdirSync(workDir, { recursive: true });
  const backupRoot = path.join(workStoreDir(home, dataDir), "workdir-merge-backup");
  const roots = scatteredWorkRoots(home, dataDir);
  const pending = roots.filter((dir) => path.resolve(dir) !== path.resolve(workDir) && fs.existsSync(dir));
  let done = 0;
  for (const root of pending.filter((dir) => path.basename(dir) !== "worktrees")) {
    done += 1;
    onProgress?.(`Merging leftover folders ${done}/${pending.length}: ${path.basename(root)}`);
    const stat = fs.statSync(root, { throwIfNoEntry: false });
    if (!stat?.isDirectory()) continue;
    if (path.basename(root) === "chat-workspaces") {
      const dest = chatWorkspaceRoot(home, dataDir);
      fs.mkdirSync(dest, { recursive: true });
      for (const name of fs.readdirSync(root)) {
        let target = path.join(dest, name);
        for (let i = 1; fs.lstatSync(target, { throwIfNoEntry: false }); i++) target = path.join(dest, `${name}-merged-${i}`);
        movePath(path.join(root, name), target);
      }
      continue;
    }
    if (isGitDir(root)) {
      absorbPath(root, workDir, backupRoot);
      continue;
    }
    for (const name of fs.readdirSync(root)) {
      absorbPath(path.join(root, name), workDir, backupRoot);
    }
    try {
      if (fs.readdirSync(root).length === 0) fs.rmSync(root, { recursive: true, force: true });
    } catch {
      // Leave a non-empty leftover in place.
    }
  }
  for (const root of pending.filter((dir) => path.basename(dir) === "worktrees")) {
    done += 1;
    onProgress?.(`Merging leftover worktrees ${done}/${pending.length}`);
    absorbWorktrees(root, workDir, backupRoot);
  }
  saveWorkDir(home, workDir, dataDir);
  return { workDir, bytes: directoryBytes(workDir) };
}

/** Moves every file of the current working directory into `nextDir`. */
export function migrateWorkDir(home: string, nextDir: string, dataDir?: string, onProgress?: WorkDirProgress): { from: string; to: string; bytes: number } {
  onProgress?.("Merging leftover working folders...");
  mergeScatteredWorkDirs(home, dataDir, onProgress);
  const from = currentWorkDir(home, dataDir);
  const to = path.resolve(nextDir);
  fs.mkdirSync(to, { recursive: true });
  const bytes = directoryBytes(from);
  if (path.resolve(from) !== to && fs.existsSync(from)) {
    const backupRoot = path.join(workStoreDir(home, dataDir), "workdir-merge-backup");
    const names = fs.readdirSync(from);
    names.forEach((name, index) => {
      onProgress?.(`Migrating ${index + 1}/${names.length}: ${name}`);
      absorbPath(path.join(from, name), to, backupRoot);
    });
  }
  return { from, to, bytes };
}

/** The top of a checkout (a worktree has a `.git` file). Read on every heartbeat, so no git is started. */
const isCheckout = (dir: string) => fs.existsSync(path.join(dir, ".git"));

/** As many as the server takes: one more and it would refuse the whole heartbeat. */
const MAX_CHECKOUTS = 50;

/**
 * Git checkouts of a working directory: the directory itself when it is a checkout,
 * otherwise each immediate child that is a checkout.
 * @param workDir Working directory to inspect.
 * @returns Absolute checkout paths, sorted, at most 50.
 */
export function checkoutDirsOf(workDir: string): string[] {
  const resolved = path.resolve(workDir);
  if (isCheckout(resolved)) return [resolved];
  try {
    return fs
      .readdirSync(resolved, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith(".") && isCheckout(path.join(resolved, entry.name)))
      .map((entry) => path.resolve(resolved, entry.name))
      .sort((a, b) => a.localeCompare(b))
      .slice(0, MAX_CHECKOUTS);
  } catch {
    return [];
  }
}

/** Returns the current sanitized workspace directory configuration and validation status for this runner. */
export function currentWorkspaceConfig(home: string, dataDir?: string): RunnerWorkspaceConfig {
  const workDir = savedWorkDir(home, dataDir);
  const fallback = defaultCloneRoot(home, dataDir);
  const shown = workDir || fallback;
  const check = inspectWorkDir(shown, home, dataDir);
  const checkoutDirs = checkoutDirsOf(shown);
  return {
    chatRoot: chatWorkspaceRoot(home, dataDir),
    cloneRoot: shown,
    defaultDir: workDir,
    reposDir: workDir,
    defaultDirExists: Boolean(check.exists && check.isDirectory),
    defaultDirWritable: Boolean(check.writable),
    defaultDirIsGit: Boolean(check.isGitRepo),
    checkoutDir: checkoutDirs.length === 1 ? checkoutDirs[0]! : null,
    checkoutDirs,
    reposDirExists: Boolean(check.exists && check.isDirectory),
    reposDirWritable: Boolean(check.writable),
    sizeBytes: currentWorkBytes(home, dataDir),
    checkedAt: new Date().toISOString(),
  };
}

/** Validates, optionally creates, migrates, and saves the single working directory for this runner. */
export function setWorkDir(opts: {
  rawPath: string;
  target?: "default" | "repos";
  home: string;
  dataDir?: string;
  createIfMissing?: boolean;
  confirmMigrate?: boolean;
  onProgress?: WorkDirProgress;
}):
  | { ok: true; resolvedPath: string; created: boolean; migrated: boolean; bytes: number; workspaceConfig: RunnerWorkspaceConfig }
  | { ok: false; error: string; code: string; bytes?: number; workspaceConfig: RunnerWorkspaceConfig } {
  const safe = resolveSafeWorkDir(opts.rawPath, opts.home, opts.dataDir);
  if (!safe.ok) {
    return { ok: false, error: safe.error, code: "invalid_path", workspaceConfig: currentWorkspaceConfig(opts.home, opts.dataDir) };
  }
  const { resolved } = safe;
  const inspection = inspectWorkDir(opts.rawPath, opts.home, opts.dataDir);
  if (!inspection.ok) {
    return {
      ok: false,
      error: inspection.error ?? `Directory "${resolved}" is not usable.`,
      code: inspection.exists && !inspection.isDirectory ? "not_a_directory" : "permission_denied",
      workspaceConfig: currentWorkspaceConfig(opts.home, opts.dataDir),
    };
  }
  let created = false;
  const stat = fs.statSync(resolved, { throwIfNoEntry: false });
  if (!stat) {
    try {
      opts.onProgress?.(`Creating directory ${resolved}`);
      fs.mkdirSync(resolved, { recursive: true });
      created = true;
    } catch (err) {
      return {
        ok: false,
        error: `Failed to create directory "${resolved}": ${err instanceof Error ? err.message : String(err)}`,
        code: "permission_denied",
        workspaceConfig: currentWorkspaceConfig(opts.home, opts.dataDir),
      };
    }
  } else if (!stat.isDirectory()) {
    return {
      ok: false,
      error: `"${resolved}" exists but is not a directory.`,
      code: "not_a_directory",
      workspaceConfig: currentWorkspaceConfig(opts.home, opts.dataDir),
    };
  }
  if (!isWritableDir(resolved)) {
    return {
      ok: false,
      error: `Directory "${resolved}" is not readable/writable by the runner process.`,
      code: "permission_denied",
      workspaceConfig: currentWorkspaceConfig(opts.home, opts.dataDir),
    };
  }
  const current = currentWorkDir(opts.home, opts.dataDir);
  const bytes = currentWorkBytes(opts.home, opts.dataDir);
  const changing = path.resolve(current) !== resolved;
  if (changing && bytes > 0 && !opts.confirmMigrate) {
    return {
      ok: false,
      error: `Current working directory is ${bytes} bytes. Confirm migration to move everything.`,
      code: "confirm_migrate",
      bytes,
      workspaceConfig: currentWorkspaceConfig(opts.home, opts.dataDir),
    };
  }
  let migrated = false;
  if (changing) {
    migrateWorkDir(opts.home, resolved, opts.dataDir, opts.onProgress);
    migrated = true;
  } else {
    mergeScatteredWorkDirs(opts.home, opts.dataDir, opts.onProgress);
  }
  saveWorkDir(opts.home, resolved, opts.dataDir);
  return { ok: true, resolvedPath: resolved, created, migrated, bytes, workspaceConfig: currentWorkspaceConfig(opts.home, opts.dataDir) };
}

/**
 * Returns an explicitly configured working directory for `spaceId`, or null when none was set.
 * Used so space-level chats without an explicit directory get their own isolated persistent workspace.
 */
export function explicitSpaceProject(home: string, spaceId: string, dataDir?: string, fallbackDataDir?: string): string | null {
  const check = (dir?: string) => {
    const saved = savedProjects(home, dir);
    const chosen = saved[spaceId];
    if (chosen && fs.statSync(chosen, { throwIfNoEntry: false })?.isDirectory()) return chosen;
    return null;
  };
  return check(dataDir) ?? (fallbackDataDir && fallbackDataDir !== dataDir ? check(fallbackDataDir) : null);
}

/** Whether `dir` is a checkout whose remote matches `cloneUrl`. */
function repositoryMatches(dir: string, cloneUrl: string): boolean {
  const wanted = repositoryKey(cloneUrl);
  if (!wanted || !isCheckout(dir)) return false;
  try {
    const remotes = execFileSync("git", ["remote", "-v"], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    return remotes.split("\n").some((line) => repositoryKey(line.split(/\s+/)[1] ?? "") === wanted);
  } catch {
    return false;
  }
}

/** The git repository a folder is in, if any. */
export function repositoryOf(dir: string): string | null {
  try {
    return path.resolve(execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim());
  } catch {
    return null;
  }
}

/** Finds the repository with an address among those of this computer, prioritizing the configured reposDir. */
export function repositoryFinder(home: string, also: string[] = [], dataDir?: string): (address: string) => string | null {
  const known = new Map<string, string>();
  let lookedAt = 0;
  let lastReposDir: string | null | undefined;
  const isolated = isIsolatedDataDir(home, dataDir);
  const scanRoot = isolated ? dataDir! : home;
  const add = (dir: string) => {
    try {
      const remotes = execFileSync("git", ["remote", "-v"], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
      for (const line of remotes.split("\n")) {
        const key = repositoryKey(line.split(/\s+/)[1] ?? "");
        if (key && !known.has(key)) known.set(key, dir);
      }
    } catch {
      // Not a repository any more.
    }
  };
  for (const dir of also) add(dir);
  return (address) => {
    const key = repositoryKey(address);
    if (!key) return null;
    const reposDir = currentWorkDir(home, dataDir);
    if (reposDir !== lastReposDir) {
      known.clear();
      for (const dir of also) add(dir);
      lookedAt = 0;
      lastReposDir = reposDir;
    }
    if (!known.has(key) && Date.now() - lookedAt > 10 * 60_000) {
      if (reposDir && fs.existsSync(reposDir)) {
        add(reposDir);
        for (const dir of findRepositories(reposDir, 200)) add(dir);
      }
      for (const dir of findRepositories(scanRoot, 200)) add(dir);
      lookedAt = Date.now();
    }
    return known.get(key) ?? null;
  };
}

const SKIPPED = new Set(["Library", "Applications", "Movies", "Music", "Pictures", "Public", "AppData", "node_modules", "go", "miniconda3", "anaconda3"]);

/** The git repositories near someone's home, the ones worked on last first. Looks for a moment, not everywhere. */
export function findRepositories(home: string, limit = 15): string[] {
  const until = Date.now() + 3000;
  const found: { dir: string; at: number }[] = [];
  const isolatedRoots = new Set([path.resolve(home, "Nootion", "users"), path.resolve(home, "Nootion", "accounts")]);
  let level = [home];
  for (let depth = 0; depth < 5 && level.length; depth++) {
    const next: string[] = [];
    for (const dir of level) {
      if (Date.now() > until) break;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      if (dir !== home && entries.some((e) => e.name === ".git")) {
        const git = path.join(dir, ".git");
        const at = ["index", "HEAD"].map((f) => fs.statSync(path.join(git, f), { throwIfNoEntry: false })?.mtimeMs ?? 0);
        found.push({ dir, at: Math.max(...at) });
        continue;
      }
      for (const e of entries) {
        if (!e.isDirectory() || e.name.startsWith(".") || SKIPPED.has(e.name)) continue;
        const child = path.join(dir, e.name);
        if (!isolatedRoots.has(path.resolve(child))) next.push(child);
      }
    }
    level = next;
  }
  return found
    .sort((a, b) => b.at - a.at)
    .slice(0, limit)
    .map((f) => f.dir);
}

/** A folder for work that isn't in any project: a repository too, so that each task still has its own copy. */
function emptyProject(home: string, defaultRepoDir?: string): string {
  const dir = defaultRepoDir ?? path.join(home, "Nootion");
  fs.mkdirSync(dir, { recursive: true });
  if (!fs.existsSync(path.join(dir, ".git"))) {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
    git("init");
    git("-c", "user.name=Nootion", "-c", "user.email=agents@localhost", "commit", "--allow-empty", "-m", "Start");
  }
  return dir;
}

/**
 * The repository agents work in for tasks whose project has none: the one given, the one chosen before, or a folder of
 * their own. Nothing is asked. A space can have its own.
 */
export function chooseProject(opts: { home: string; dataDir?: string; defaultRepoDir?: string; repo?: string; space?: string }): (spaceId: string) => string {
  const { home, dataDir, defaultRepoDir } = opts;
  if (opts.repo) {
    const given = path.resolve(opts.repo);
    const repository = fs.existsSync(given) ? repositoryOf(given) : null;
    if (!repository) throw new Error(say(`${given} 不是 git 仓库。`, `${given} is not a git repository.`));
    // Kept: the runner in the background works there too.
    saveProject(home, opts.space ?? "*", repository, dataDir);
    if (!opts.space) return () => repository;
  }
  // Re-read projects.json dynamically so web-configured working directories take effect without manual restart.
  return (spaceId) => {
    const saved = Object.fromEntries(Object.entries(savedProjects(home, dataDir)).filter(([, dir]) => fs.existsSync(dir)));
    const root = currentWorkDir(home, dataDir);
    const chosen = saved["*"];
    const fallback = isIsolatedDataDir(home, dataDir) ? defaultRepoDir : undefined;
    return saved[spaceId] ?? (chosen && path.resolve(chosen) !== root ? chosen : emptyProject(home, fallback ?? path.join(root, "Nootion-Tasks")));
  };
}
