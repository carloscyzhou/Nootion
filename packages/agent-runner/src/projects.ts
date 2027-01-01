import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { repositoryKey, type RunnerWorkspaceConfig } from "@nootion/shared";
import { say } from "./say.js";

/** Where agents work: a project for all spaces ("*"), or one of its own for a space. */
type Projects = Record<string, string>;

const storePath = (home: string, dataDir?: string) => path.join(dataDir ?? path.join(home, ".nootion"), "projects.json");
const isIsolatedDataDir = (home: string, dataDir?: string) =>
  Boolean(dataDir && path.resolve(dataDir) !== path.resolve(path.join(home, ".nootion")));
const reposDirStorePath = (home: string, dataDir?: string) =>
  path.join(isIsolatedDataDir(home, dataDir) ? dataDir! : path.join(home, ".nootion"), "repos-dir.json");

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

export const chatWorkspaceRoot = (home: string, dataDir?: string) =>
  path.join(dataDir ?? path.join(home, ".nootion"), "chat-workspaces");

export const defaultCloneRoot = (home: string, dataDir?: string) =>
  isIsolatedDataDir(home, dataDir) ? path.join(dataDir!, "repos") : path.join(home, "GitHub");

/** Clones a GitHub repository into the user's isolated repos dir (or ~/GitHub for default profile) without writing tokens to .git/config. */
export function cloneRepository(
  home: string,
  info: { owner: string; repo: string; cloneUrl: string; token?: string | null },
  dataDir?: string,
): string {
  const baseDir = savedReposDir(home, dataDir) ?? defaultCloneRoot(home, dataDir);
  fs.mkdirSync(baseDir, { recursive: true });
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

  return { ok: true, resolved };
}

function isWritableDir(dir: string): boolean {
  try {
    fs.accessSync(dir, fs.constants.R_OK | fs.constants.W_OK);
    return true;
  } catch {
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

/** Validates a candidate working directory path on this machine without mutating the filesystem. */
export function inspectWorkDir(rawPath: string, home: string, dataDir?: string): WorkDirInspection {
  const check = resolveSafeWorkDir(rawPath, home, dataDir);
  if (!check.ok) {
    return { ok: false, resolvedPath: null, exists: false, isDirectory: false, writable: false, isGitRepo: false, error: check.error };
  }
  const { resolved } = check;
  const stat = fs.statSync(resolved, { throwIfNoEntry: false });
  if (!stat) {
    return {
      ok: false,
      resolvedPath: resolved,
      exists: false,
      isDirectory: false,
      writable: false,
      isGitRepo: false,
      error: "Directory does not exist yet.",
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
  const writable = isWritableDir(resolved);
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

/** Returns the current sanitized workspace directory configuration and validation status for this runner. */
export function currentWorkspaceConfig(home: string, dataDir?: string): RunnerWorkspaceConfig {
  const projects = savedProjects(home, dataDir);
  const defaultDir = projects["*"]?.trim() || null;
  const reposDir = savedReposDir(home, dataDir);
  const defCheck = defaultDir ? inspectWorkDir(defaultDir, home, dataDir) : null;
  const repoCheck = reposDir ? inspectWorkDir(reposDir, home, dataDir) : null;
  return {
    chatRoot: chatWorkspaceRoot(home, dataDir),
    cloneRoot: defaultCloneRoot(home, dataDir),
    defaultDir,
    reposDir,
    defaultDirExists: Boolean(defCheck?.exists && defCheck.isDirectory),
    defaultDirWritable: Boolean(defCheck?.writable),
    defaultDirIsGit: Boolean(defCheck?.isGitRepo),
    reposDirExists: Boolean(repoCheck?.exists && repoCheck.isDirectory),
    reposDirWritable: Boolean(repoCheck?.writable),
    checkedAt: new Date().toISOString(),
  };
}

/** Validates, optionally creates, and saves the default working directory or GitHub repos root for this runner. */
export function setWorkDir(opts: {
  rawPath: string;
  target: "default" | "repos";
  home: string;
  dataDir?: string;
  createIfMissing?: boolean;
}): { ok: true; resolvedPath: string; created: boolean; workspaceConfig: RunnerWorkspaceConfig } | { ok: false; error: string; code: string; workspaceConfig: RunnerWorkspaceConfig } {
  const safe = resolveSafeWorkDir(opts.rawPath, opts.home, opts.dataDir);
  if (!safe.ok) {
    return { ok: false, error: safe.error, code: "invalid_path", workspaceConfig: currentWorkspaceConfig(opts.home, opts.dataDir) };
  }
  const { resolved } = safe;
  let created = false;
  const stat = fs.statSync(resolved, { throwIfNoEntry: false });
  if (!stat) {
    if (!opts.createIfMissing) {
      return {
        ok: false,
        error: `Directory "${resolved}" does not exist. Enable "Create if missing" to create it.`,
        code: "directory_not_found",
        workspaceConfig: currentWorkspaceConfig(opts.home, opts.dataDir),
      };
    }
    try {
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
  if (opts.target === "repos") {
    saveReposDir(opts.home, resolved, opts.dataDir);
  } else {
    saveProject(opts.home, "*", resolved, opts.dataDir);
  }
  return { ok: true, resolvedPath: resolved, created, workspaceConfig: currentWorkspaceConfig(opts.home, opts.dataDir) };
}

/**
 * Returns an explicitly configured working directory for `spaceId` (or runner-wide `*`), or null when none was set.
 * Used so space-level chats without an explicit directory get their own isolated persistent workspace.
 */
export function explicitSpaceProject(home: string, spaceId: string, dataDir?: string, fallbackDataDir?: string): string | null {
  const check = (dir?: string) => {
    const saved = savedProjects(home, dir);
    const chosen = saved[spaceId] ?? saved["*"];
    if (chosen && fs.statSync(chosen, { throwIfNoEntry: false })?.isDirectory()) return chosen;
    return null;
  };
  return check(dataDir) ?? (fallbackDataDir && fallbackDataDir !== dataDir ? check(fallbackDataDir) : null);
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
    const reposDir = savedReposDir(home, dataDir);
    if (reposDir !== lastReposDir) {
      known.clear();
      for (const dir of also) add(dir);
      lookedAt = 0;
      lastReposDir = reposDir;
    }
    if (!known.has(key) && Date.now() - lookedAt > 10 * 60_000) {
      if (reposDir && fs.existsSync(reposDir)) {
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
    return saved[spaceId] ?? saved["*"] ?? emptyProject(home, defaultRepoDir);
  };
}
