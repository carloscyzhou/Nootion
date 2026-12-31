import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { repositoryKey } from "@nootion/shared";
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

/** Clones a GitHub repository into the user's isolated repos dir (or ~/GitHub for default profile) without writing tokens to .git/config. */
export function cloneRepository(
  home: string,
  info: { owner: string; repo: string; cloneUrl: string; token?: string | null },
  dataDir?: string,
): string {
  const isolated = isIsolatedDataDir(home, dataDir);
  const baseDir = savedReposDir(home, dataDir) ?? (isolated ? path.join(dataDir!, "repos") : path.join(home, "GitHub"));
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
  const saved = Object.fromEntries(Object.entries(savedProjects(home, dataDir)).filter(([, dir]) => fs.existsSync(dir)));
  const main = saved["*"] ?? emptyProject(home, defaultRepoDir);
  return (spaceId) => saved[spaceId] ?? main;
}
