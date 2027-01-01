import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const sha256Text = (content: string) => createHash("sha256").update(content, "utf8").digest("hex");

export function sha256File(filePath: string): string | null {
  try {
    return createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
  } catch {
    return null;
  }
}

export function installedRunnerPath(home: string): string {
  return path.join(home, ".nootion", "runner.mjs");
}

/** True only when executing the installed `~/.nootion/runner.mjs` bundle (never in dev/vitest or when disabled). */
export function isRunningInstalledRunner(
  home: string,
  argv: string[] = process.argv,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (env.NOOTION_DISABLE_AUTO_UPDATE === "1" || env.NOOTION_DISABLE_AUTO_UPDATE === "true") return false;
  const entry = argv[1];
  if (!entry) return false;
  try {
    return path.resolve(entry) === path.resolve(installedRunnerPath(home));
  } catch {
    return false;
  }
}

export interface RunnerUpdateCheckResult {
  /** Whether the on-disk runner.mjs is newer than `startedHash` and a restart is needed. */
  updated: boolean;
  /** Whether this call actually downloaded and wrote a new bundle. */
  downloaded: boolean;
  nextHash?: string;
}

/**
 * Checks `${baseUrl}/api/agents/runner.mjs` using `If-None-Match` (ETag).
 * - If another runner process on this machine already updated `runnerPath` on disk, reports `updated: true` immediately.
 * - If the server returns 304 Not Modified, does nothing.
 * - If the server returns 200 OK, validates SHA-256 (when header provided) and atomically replaces `runnerPath`.
 */
export async function checkAndStageRunnerUpdate(opts: {
  baseUrl: string;
  runnerPath: string;
  startedHash: string;
  strict?: boolean;
  fetchFn?: typeof fetch;
}): Promise<RunnerUpdateCheckResult> {
  const diskHash = sha256File(opts.runnerPath);
  if (diskHash && diskHash !== opts.startedHash) {
    return { updated: true, downloaded: false, nextHash: diskHash };
  }

  const doFetch = opts.fetchFn ?? fetch;
  const url = `${opts.baseUrl.replace(/\/+$/, "")}/api/agents/runner.mjs`;
  const headers: Record<string, string> = {};
  if (diskHash) headers["if-none-match"] = `"${diskHash}"`;

  const res = await doFetch(url, {
    method: "GET",
    headers,
    signal: AbortSignal.timeout(15_000),
  });
  if (res.status === 304) return { updated: false, downloaded: false };
  if (!res.ok) {
    if (opts.strict) throw new Error("Runner download failed");
    return { updated: false, downloaded: false };
  }

  const body = await res.text();
  if (!body || body.length < 1024) {
    if (opts.strict) throw new Error("Incomplete Runner download");
    return { updated: false, downloaded: false };
  }
  const nextHash = sha256Text(body);
  const expected = res.headers.get("x-runner-sha256")?.trim().toLowerCase();
  if (expected && expected !== nextHash) {
    if (opts.strict) throw new Error("Runner checksum mismatch");
    return { updated: false, downloaded: false };
  }
  if (nextHash === opts.startedHash && nextHash === diskHash) return { updated: false, downloaded: false };

  fs.mkdirSync(path.dirname(opts.runnerPath), { recursive: true });
  const tmp = `${opts.runnerPath}.new-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, body, { encoding: "utf8", mode: 0o644 });
  fs.renameSync(tmp, opts.runnerPath);
  return { updated: true, downloaded: true, nextHash };
}

/**
 * Restarts the current runner process cleanly so it loads the newly staged `runner.mjs`.
 * - Under macOS LaunchAgent (`KeepAlive: { SuccessfulExit: false }`) or Linux systemd (`Restart=on-failure`),
 *   exits with code 75 so the OS supervisor restarts the service cleanly under the same session.
 * - Otherwise respawns a detached child with the same arguments and exits 0.
 */
export function restartRunnerProcess(env: NodeJS.ProcessEnv = process.env): never {
  const underLaunchd = process.platform === "darwin" && Boolean(env.XPC_SERVICE_NAME?.startsWith("com.nootion.runner"));
  const underSystemd = process.platform === "linux" && Boolean(env.INVOCATION_ID);
  if (underLaunchd || underSystemd) {
    process.exit(75);
  }
  try {
    const child = spawn(process.execPath, process.argv.slice(1), {
      detached: true,
      stdio: "ignore",
      env,
    });
    child.unref();
  } catch {
    process.exit(75);
  }
  process.exit(0);
}

/** Keep the event loop alive through cleanup, even if the last socket was unref'd. */
export async function restartAfterCleanup(stop: () => Promise<void>, log: (message: string) => void, restart: () => void = restartRunnerProcess) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      stop(),
      new Promise<void>((_, reject) => {
        timer = setTimeout(() => reject(new Error("cleanup timed out")), 10_000);
      }),
    ]);
  } catch (err) {
    log(`Runner restart cleanup failed: ${(err as Error).message}`);
  } finally {
    clearTimeout(timer);
    log("Handing off runner restart after cleanup.");
    restart();
  }
}
