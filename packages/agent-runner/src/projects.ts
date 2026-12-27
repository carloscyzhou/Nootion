import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { repositoryKey } from "@nootion/shared";
import { say } from "./say.js";

/** Where agents work: a project for all spaces ("*"), or one of its own for a space. */
type Projects = Record<string, string>;

const storePath = (home: string) => path.join(home, ".nootion", "projects.json");

export function savedProjects(home: string): Projects {
  try {
    return JSON.parse(fs.readFileSync(storePath(home), "utf8")) as Projects;
  } catch {
    return {};
  }
}

export function saveProject(home: string, space: string, dir: string) {
  fs.mkdirSync(path.dirname(storePath(home)), { recursive: true });
  fs.writeFileSync(storePath(home), `${JSON.stringify({ ...savedProjects(home), [space]: dir }, null, 2)}\n`);
}

/** The git repository a folder is in, if any. */
export function repositoryOf(dir: string): string | null {
  try {
    return path.resolve(execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim());
  } catch {
    return null;
  }
}

/** Finds the repository with an address among those of this computer, looking again only for the ones not found yet. */
export function repositoryFinder(home: string, also: string[] = []): (address: string) => string | null {
  const known = new Map<string, string>();
  let lookedAt = 0;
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
    if (!known.has(key) && Date.now() - lookedAt > 10 * 60_000) {
      for (const dir of findRepositories(home, 200)) add(dir);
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
      for (const e of entries) if (e.isDirectory() && !e.name.startsWith(".") && !SKIPPED.has(e.name)) next.push(path.join(dir, e.name));
    }
    level = next;
  }
  return found
    .sort((a, b) => b.at - a.at)
    .slice(0, limit)
    .map((f) => f.dir);
}

/** A folder for work that isn't in any project: a repository too, so that each task still has its own copy. */
function emptyProject(home: string): string {
  const dir = path.join(home, "Nootion");
  fs.mkdirSync(dir, { recursive: true });
  if (!fs.existsSync(path.join(dir, ".git"))) {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
    git("init");
    git("-c", "user.name=Nootion", "-c", "user.email=agents@localhost", "commit", "--allow-empty", "-m", "Start");
  }
  return dir;
}

/** Asks which project to work in, among those found; anything else typed is a path. */
async function askProject(home: string): Promise<string> {
  const repositories = findRepositories(home);
  const short = (dir: string) => (dir.startsWith(home) ? `~${dir.slice(home.length)}` : dir);
  console.log(say("Agent 在哪个项目里干活？", "Which project should the agents work in?"));
  repositories.forEach((dir, i) => console.log(`  ${i + 1}. ${short(dir)}`));
  console.log(`  0. ${say("不针对某个项目，新建 ~/Nootion 文件夹", "None in particular: a new folder, ~/Nootion")}`);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    for (;;) {
      const answer = (await rl.question(say(`输入编号或路径 [${repositories.length ? 1 : 0}]：`, `Number or path [${repositories.length ? 1 : 0}]: `))).trim();
      const n = answer === "" ? (repositories.length ? 1 : 0) : Number(answer);
      if (n === 0) return emptyProject(home);
      if (repositories[n - 1]) return repositories[n - 1]!;
      const typed = path.resolve(answer.replace(/^~(?=\/|\\|$)/, home));
      const repository = fs.existsSync(typed) ? repositoryOf(typed) : null;
      if (repository) return repository;
      console.log(say(`${answer} 不是 git 仓库。`, `${answer} is not a git repository.`));
    }
  } finally {
    rl.close();
  }
}

/**
 * The project agents work in: the one given, the one the command is run in, the one chosen before, or the one picked now.
 * A space can have its own.
 */
export async function chooseProject(opts: {
  home: string;
  cwd: string;
  repo?: string;
  space?: string;
  interactive: boolean;
}): Promise<(spaceId: string) => string> {
  const { home } = opts;
  if (opts.repo) {
    const given = path.resolve(opts.repo);
    const repository = fs.existsSync(given) ? repositoryOf(given) : null;
    if (!repository) throw new Error(say(`${given} 不是 git 仓库。`, `${given} is not a git repository.`));
    if (!opts.space) return () => repository;
    saveProject(home, opts.space, repository);
  }
  const saved = Object.fromEntries(Object.entries(savedProjects(home)).filter(([, dir]) => fs.existsSync(dir)));
  const here = repositoryOf(opts.cwd);
  let main = (here !== home ? here : null) ?? saved["*"];
  if (!main) {
    // Nobody to ask: what belongs to a project still goes to its repository, the rest to a folder of its own.
    // Not kept, so that the question comes the next time someone is there to answer it.
    if (!opts.interactive) {
      const folder = emptyProject(home);
      return (spaceId) => saved[spaceId] ?? folder;
    }
    main = await askProject(home);
    saveProject(home, "*", main);
  }
  return (spaceId) => saved[spaceId] ?? main;
}
