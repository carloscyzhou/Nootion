import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { SourceUpdate } from "@nootion/shared";

/**
 * Updating a server that runs from a git checkout (a clone built with pnpm), from Administration: pull the branch,
 * install, build, then stop so the service manager (nssm, systemd, pm2…) starts the new version. A step that fails puts
 * the previous commit back and builds it again, so the server restarts as it was.
 */
export interface SourceUpdater {
  /** Null when this server doesn't run from a git checkout (a Docker image, a release archive). */
  status(refresh?: boolean): Promise<SourceUpdate | null>;
  /**
   * Starts the update; false when one is running already, there is nothing to pull, or the checkout has changes (put
   * aside first with `stash`: "git stash pop" brings them back).
   */
  start(opts?: { stash?: boolean }): Promise<boolean>;
  /** Whether this server runs from a git checkout. */
  checkout: boolean;
}

type Step = [string, string[]];

interface Options {
  /** The checkout's folder; found from this file by default. */
  root?: string | null;
  /** How the server stops once built (tests replace it). */
  exit?: () => void;
  install?: Step;
  build?: Step;
}

/** A stash is a commit: the service's account often has no name for git. */
const STASHER = ["-c", "user.name=Nootion", "-c", "user.email=nootion@localhost"];
const MAX_LOG = 400;
const FETCH_EVERY_MS = 5 * 60_000;

/** The folder of the workspace (where pnpm-workspace.yaml is), when it is a git checkout. */
function findRoot(): string | null {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i++) {
    if (fs.existsSync(path.join(dir, "pnpm-workspace.yaml"))) return fs.existsSync(path.join(dir, ".git")) ? dir : null;
    dir = path.dirname(dir);
  }
  return null;
}

export function createSourceUpdater(opts: Options = {}): SourceUpdater {
  const root = opts.root === undefined ? findRoot() : opts.root;
  const exit = opts.exit ?? (() => process.exit(0));
  let state: SourceUpdate["state"] = "idle";
  let error: string | null = null;
  let log: string[] = [];
  let fetchedAt = 0;
  let fetchError: string | null = null;

  const write = (line: string) => {
    log.push(line);
    if (log.length > MAX_LOG) log = log.slice(-MAX_LOG);
  };

  // The commands' own environment: a service often runs with NODE_ENV=production (pnpm then leaves out what builds the
  // app), without a terminal (pnpm refuses to replace node_modules unless told CI), and without node's folder in PATH.
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", CI: "true" };
  delete env.NODE_ENV;
  const pathKey = Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
  env[pathKey] = [env[pathKey], path.dirname(process.execPath)].filter(Boolean).join(path.delimiter);

  /** pnpm as it can be started here: by itself, through corepack, or fetched by npx at the version package.json names. */
  let pnpm: Promise<Step> | null = null;
  const findPnpm = () =>
    (pnpm ??= (async () => {
      let named = "pnpm@10";
      try {
        const pm = (JSON.parse(fs.readFileSync(path.join(root!, "package.json"), "utf8")) as { packageManager?: string }).packageManager;
        if (/^pnpm@[\w.-]+/.test(pm ?? "")) named = /^pnpm@[\w.-]+/.exec(pm!)![0];
      } catch {
        // No package.json: any pnpm 10.
      }
      for (const [cmd, args] of [
        ["pnpm", []],
        ["corepack", ["pnpm"]],
        ["npx", ["--yes", named]],
      ] as Step[]) {
        const found = await run(cmd, [...args, "--version"]).then(
          () => true,
          () => false,
        );
        if (found) return [cmd, args];
      }
      pnpm = null;
      throw new Error("pnpm isn't installed for the account the server runs as (npm install -g pnpm)");
    })());
  const step = async (given: Step | undefined, args: string[]) => {
    const [cmd, before] = given ?? (await findPnpm());
    await run(cmd, given ? before : [...before, ...args], true);
  };
  const install = () => step(opts.install, ["install", "--frozen-lockfile"]);
  const build = () => step(opts.build, ["build"]);

  /** Runs a command in the checkout; its output goes to the log when `logged`. */
  const run = (cmd: string, args: string[], logged = false): Promise<string> =>
    new Promise((resolve, reject) => {
      if (logged) write(`$ ${cmd} ${args.join(" ")}`);
      // pnpm is a .cmd script on Windows, which only a shell starts.
      // No optional locks: "git status", asked while an update runs, would lock the index and make its pull, or its way
      // back to the previous commit, fail.
      const child = spawn(cmd, args, {
        cwd: root!,
        shell: process.platform === "win32",
        env,
      });
      let out = "";
      const take = (chunk: Buffer) => {
        const text = chunk.toString();
        out += text;
        if (logged) for (const line of text.split(/\r?\n/)) if (line.trim()) write(line);
      };
      child.stdout.on("data", take);
      child.stderr.on("data", take);
      child.on("error", reject);
      child.on("close", (code) => {
        if (code === 0) return resolve(out.trim());
        // What the command said last tells why (no network, no access to the repository, a folder git won't trust…).
        const said = out
          .trim()
          .split(/\r?\n/)
          .filter((l) => l.trim())
          .slice(-2)
          .join(" ")
          .slice(0, 300);
        reject(new Error(`${cmd} ${args[0]}: exit code ${code}${said ? ` (${said})` : ""}`));
      });
    });

  // A service runs as another account than the one owning the checkout (nssm as LocalSystem): git then refuses the
  // folder ("dubious ownership") unless told it is safe.
  const git = (...args: string[]) => run("git", ["-c", `safe.directory=${root}`, ...args]);

  async function status(refresh = false): Promise<SourceUpdate | null> {
    if (!root) return null;
    let branch = await git("rev-parse", "--abbrev-ref", "HEAD");
    // On no branch (a commit or a tag checked out): the one updates come from.
    if (branch === "HEAD") branch = "develop";
    if (state !== "running" && (refresh || Date.now() - fetchedAt > FETCH_EVERY_MS)) {
      fetchedAt = Date.now();
      fetchError = await git("fetch", "--quiet", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`).then(
        () => null,
        (e: Error) => e.message,
      );
    }
    const upstream = `origin/${branch}`;
    const behind = Number(await git("rev-list", "--count", `HEAD..${upstream}`).catch(() => "0"));
    const lines = behind ? await git("log", "--format=%h %s", "-n", "20", `HEAD..${upstream}`) : "";
    const changed = (await git("status", "--porcelain", "--untracked-files=no"))
      .split("\n")
      .filter(Boolean)
      .map((l) => l.trim().replace(/^\S+\s+/, ""));
    return {
      branch,
      commit: await git("rev-parse", "--short", "HEAD"),
      behind,
      commits: lines ? lines.split("\n").map((l) => ({ hash: l.slice(0, l.indexOf(" ")), subject: l.slice(l.indexOf(" ") + 1) })) : [],
      dirty: changed.length > 0,
      changed: changed.slice(0, 20),
      fetchError,
      state,
      error,
      log,
    };
  }

  async function start({ stash = false }: { stash?: boolean } = {}): Promise<boolean> {
    if (state === "running" || state === "restarting") return false;
    const s = await status();
    if (!s || (s.dirty && !stash) || !s.behind) return false;
    // Asked twice while git answered: one update.
    if ((state as string) === "running") return false;
    state = "running";
    error = null;
    log = [];
    void (async () => {
      const before = await git("rev-parse", "HEAD");
      let stashed = false;
      try {
        if (s.dirty) {
          await run("git", ["-c", `safe.directory=${root}`, ...STASHER, "stash", "push", "-m", "Before Nootion's update"], true);
          stashed = true;
        }
        await run("git", ["-c", `safe.directory=${root}`, "pull", "--ff-only", "origin", s.branch], true);
        await install();
        await build();
        state = "restarting";
        write("Built. Restarting…");
        // The answer saying so leaves before the server stops.
        setTimeout(exit, 1500);
      } catch (e) {
        error = e instanceof Error ? e.message : String(e);
        write(`Failed: ${error}. Going back to ${before.slice(0, 7)}…`);
        try {
          await run("git", ["-c", `safe.directory=${root}`, "reset", "--hard", before], true);
          if (stashed) await run("git", ["-c", `safe.directory=${root}`, ...STASHER, "stash", "pop"], true);
          await install();
          await build();
          write("Back to the previous version.");
        } catch (e2) {
          error = `${error}; going back failed too: ${e2 instanceof Error ? e2.message : String(e2)}`;
        }
        state = "failed";
      }
    })();
    return true;
  }

  return { status, start, checkout: root !== null };
}
