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
  /** Starts the update; false when one is running already, the checkout has changes, or there is nothing to pull. */
  start(): Promise<boolean>;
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
  const install = opts.install ?? ["pnpm", ["install", "--frozen-lockfile"]];
  const build = opts.build ?? ["pnpm", ["build"]];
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
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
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
    const branch = await git("rev-parse", "--abbrev-ref", "HEAD");
    if (state !== "running" && (refresh || Date.now() - fetchedAt > FETCH_EVERY_MS)) {
      fetchedAt = Date.now();
      fetchError = await git("fetch", "--quiet", "origin", branch).then(
        () => null,
        (e: Error) => e.message,
      );
    }
    const upstream = `origin/${branch}`;
    const behind = Number(await git("rev-list", "--count", `HEAD..${upstream}`).catch(() => "0"));
    const lines = behind ? await git("log", "--format=%h %s", "-n", "20", `HEAD..${upstream}`) : "";
    return {
      branch,
      commit: await git("rev-parse", "--short", "HEAD"),
      behind,
      commits: lines ? lines.split("\n").map((l) => ({ hash: l.slice(0, l.indexOf(" ")), subject: l.slice(l.indexOf(" ") + 1) })) : [],
      dirty: (await git("status", "--porcelain", "--untracked-files=no")) !== "",
      fetchError,
      state,
      error,
      log,
    };
  }

  async function start(): Promise<boolean> {
    if (state === "running" || state === "restarting") return false;
    const s = await status();
    if (!s || s.dirty || !s.behind) return false;
    state = "running";
    error = null;
    log = [];
    void (async () => {
      const before = await git("rev-parse", "HEAD");
      try {
        await run("git", ["-c", `safe.directory=${root}`, "pull", "--ff-only", "origin", s.branch], true);
        await run(install[0], install[1], true);
        await run(build[0], build[1], true);
        state = "restarting";
        write("Built. Restarting…");
        // The answer saying so leaves before the server stops.
        setTimeout(exit, 1500);
      } catch (e) {
        error = e instanceof Error ? e.message : String(e);
        write(`Failed: ${error}. Going back to ${before.slice(0, 7)}…`);
        try {
          await run("git", ["-c", `safe.directory=${root}`, "reset", "--hard", before], true);
          await run(install[0], install[1], true);
          await run(build[0], build[1], true);
          write("Back to the previous version.");
        } catch (e2) {
          error = `${error}; going back failed too: ${e2 instanceof Error ? e2.message : String(e2)}`;
        }
        state = "failed";
      }
    })();
    return true;
  }

  return { status, start };
}
