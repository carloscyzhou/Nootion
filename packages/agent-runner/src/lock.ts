import { execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { say } from "./say.js";

/** Lock file record ensuring at most one runner process runs per Nootion user on a machine. */
export interface RunnerLockRecord {
  version: 1;
  userId: string;
  userName: string;
  profileId: string;
  baseUrl: string;
  pid: number;
  /** OS process start timestamp (guards against OS PID reuse after crash/reboot). */
  processStarted: string;
  /** Ephemeral loopback TCP port owned by this runner instance (0 when disabled). */
  port: number;
  startedAt: string;
  heartbeatAt: string;
  hostname: string;
}

export interface AcquiredInstanceLock {
  acquired: true;
  lockPath: string;
  record: RunnerLockRecord;
  /** Reclaimed a stale/dead previous lock if non-null. */
  reclaimedFrom?: RunnerLockRecord | null;
  release: () => Promise<void>;
}

export interface RejectedInstanceLock {
  acquired: false;
  lockPath: string;
  existing: RunnerLockRecord;
  message: string;
}

export type InstanceLockResult = AcquiredInstanceLock | RejectedInstanceLock;

export interface AcquireLockOptions {
  dataDir: string;
  userId: string;
  userName?: string;
  profileId?: string;
  baseUrl?: string;
  /** When true, sends SIGTERM to a live conflicting runner and takes over once it exits. */
  takeover?: boolean;
  /** Max wait in ms after SIGTERM during takeover before escalating to SIGKILL (default 3_000). */
  takeoverTimeoutMs?: number;
  /** Lock heartbeat freshness threshold in ms (default 90_000). */
  staleMs?: number;
  /** How often the live runner refreshes heartbeatAt in runner.lock (default 15_000). */
  heartbeatMs?: number;
  /** Bind a loopback TCP port for OS-level liveness verification (default true). */
  bindPort?: boolean;
  /** Injectable helpers for deterministic unit tests. */
  pid?: number;
  now?: () => number;
  isPidAlive?: (pid: number) => boolean;
  startOfPid?: (pid: number) => string;
  signalPid?: (pid: number, signal: NodeJS.Signals) => void;
}

export function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function defaultStartOfPid(pid: number): string {
  if (!Number.isInteger(pid) || pid <= 0) return "";
  try {
    return (
      process.platform === "win32"
        ? execFileSync("powershell", ["-NoProfile", "-Command", `(Get-Process -Id ${pid}).StartTime.Ticks`], {
            encoding: "utf8",
            stdio: ["ignore", "pipe", "ignore"],
          })
        : execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
            encoding: "utf8",
            env: { ...process.env, LC_ALL: "C" },
            stdio: ["ignore", "pipe", "ignore"],
          })
    ).trim();
  } catch {
    return "";
  }
}

export const lockFilePath = (dataDir: string) => path.join(dataDir, "runner.lock");

export function readInstanceLock(dataDir: string): RunnerLockRecord | null {
  try {
    const raw = JSON.parse(fs.readFileSync(lockFilePath(dataDir), "utf8")) as Partial<RunnerLockRecord>;
    if (!raw || typeof raw.pid !== "number" || typeof raw.userId !== "string") return null;
    return raw as RunnerLockRecord;
  } catch {
    return null;
  }
}

export function isInstanceLockLive(
  dataDir: string,
  opts?: {
    staleMs?: number;
    now?: () => number;
    isPidAlive?: (pid: number) => boolean;
    startOfPid?: (pid: number) => string;
  },
): RunnerLockRecord | null {
  const existing = readInstanceLock(dataDir);
  if (!existing) return null;
  const alive = isLockAlive(
    existing,
    (opts?.now ?? Date.now)(),
    opts?.staleMs ?? 90_000,
    opts?.isPidAlive ?? defaultIsPidAlive,
    opts?.startOfPid ?? defaultStartOfPid,
  );
  return alive ? existing : null;
}

export function formatLockConflictMessage(existing: RunnerLockRecord, profileFlag?: string): string {
  const who = existing.userName || existing.userId;
  const portText = existing.port ? `, port ${existing.port}` : "";
  const portTextZh = existing.port ? `，端口 ${existing.port}` : "";
  const suffix = profileFlag ? ` ${profileFlag}` : "";
  return say(
    `用户 ${who} 已在本机运行 runner（PID ${existing.pid}${portTextZh}），跳过重复启动。如需接管请加 --takeover，或先运行 stop${suffix}。`,
    `Runner for user "${who}" is already running on this computer (PID ${existing.pid}${portText}). Pass --takeover to replace it, or run stop${suffix} first.`,
  );
}

function isLockAlive(
  existing: RunnerLockRecord,
  nowMs: number,
  staleMs: number,
  isPidAlive: (pid: number) => boolean,
  startOfPid: (pid: number) => string,
): boolean {
  if (!isPidAlive(existing.pid)) return false;
  if (existing.processStarted) {
    const actual = startOfPid(existing.pid);
    if (actual && actual !== existing.processStarted) return false;
  }
  const hb = Date.parse(existing.heartbeatAt || existing.startedAt || "");
  if (!Number.isFinite(hb) || nowMs - hb > staleMs) return false;
  return true;
}

async function bindLoopback(): Promise<{ server: net.Server; port: number }> {
  return new Promise((resolve, reject) => {
    const server = net.createServer((socket) => socket.end());
    server.unref();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      resolve({ server, port });
    });
  });
}

function writeAtomic(file: string, content: string): void {
  const tmp = `${file}.hb-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, content, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/**
 * Acquires an exclusive per-Nootion-user single-instance lock (`<dataDir>/runner.lock`).
 * - Prevents duplicate runners for the same Nootion user on the same machine (no duplicate registration / task claims).
 * - Automatically reclaims stale locks when the previous PID is dead or its heartbeat expired.
 * - Supports explicit `--takeover` to gracefully stop a live conflicting runner and take over.
 */
export async function acquireInstanceLock(opts: AcquireLockOptions): Promise<InstanceLockResult> {
  const lockPath = lockFilePath(opts.dataDir);
  fs.mkdirSync(opts.dataDir, { recursive: true });

  const pid = opts.pid ?? process.pid;
  const nowFn = opts.now ?? Date.now;
  const staleMs = opts.staleMs ?? 90_000;
  const heartbeatMs = opts.heartbeatMs ?? 15_000;
  const isPidAlive = opts.isPidAlive ?? defaultIsPidAlive;
  const startOfPid = opts.startOfPid ?? defaultStartOfPid;
  const signalPid = opts.signalPid ?? ((p, sig) => process.kill(p, sig));

  let server: net.Server | null = null;
  let port = 0;
  if (opts.bindPort !== false) {
    try {
      const bound = await bindLoopback();
      server = bound.server;
      port = bound.port;
    } catch {
      // Fall back to PID + heartbeat lock if loopback binding is restricted.
    }
  }

  const closeServer = () =>
    new Promise<void>((resolve) => {
      if (!server) return resolve();
      const s = server;
      server = null;
      s.close(() => resolve());
    });

  const processStarted = startOfPid(pid);
  const startedAt = new Date(nowFn()).toISOString();
  const record: RunnerLockRecord = {
    version: 1,
    userId: opts.userId,
    userName: opts.userName ?? "",
    profileId: opts.profileId ?? opts.userId,
    baseUrl: opts.baseUrl ?? "",
    pid,
    processStarted,
    port,
    startedAt,
    heartbeatAt: startedAt,
    hostname: os.hostname(),
  };

  let reclaimedFrom: RunnerLockRecord | null = null;

  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      try {
        fs.writeFileSync(fd, `${JSON.stringify(record, null, 2)}\n`, "utf8");
      } finally {
        fs.closeSync(fd);
      }

      const timer = setInterval(() => {
        try {
          const current = readInstanceLock(opts.dataDir);
          if (!current || current.pid !== record.pid || current.startedAt !== record.startedAt) return;
          record.heartbeatAt = new Date(nowFn()).toISOString();
          writeAtomic(lockPath, `${JSON.stringify(record, null, 2)}\n`);
        } catch {
          // Best-effort heartbeat refresh.
        }
      }, heartbeatMs);
      timer.unref?.();

      let released = false;
      const release = async () => {
        if (released) return;
        released = true;
        clearInterval(timer);
        await closeServer();
        try {
          const current = readInstanceLock(opts.dataDir);
          if (current && current.pid === record.pid && current.startedAt === record.startedAt) {
            fs.rmSync(lockPath, { force: true });
          }
        } catch {
          // Already removed.
        }
      };

      return { acquired: true, lockPath, record, ...(reclaimedFrom ? { reclaimedFrom } : {}), release };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
        await closeServer();
        throw err;
      }
      const existing = readInstanceLock(opts.dataDir);
      if (!existing) {
        // Corrupt or partially written lock file: clean up and retry.
        fs.rmSync(lockPath, { force: true });
        continue;
      }

      const alive = isLockAlive(existing, nowFn(), staleMs, isPidAlive, startOfPid);
      if (!alive) {
        reclaimedFrom = existing;
        fs.rmSync(lockPath, { force: true });
        continue;
      }

      if (opts.takeover && existing.pid !== pid) {
        const waitMs = opts.takeoverTimeoutMs ?? 3000;
        const pollMs = Math.min(100, Math.max(10, Math.floor(waitMs / 10)));
        try {
          signalPid(existing.pid, "SIGTERM");
        } catch {
          // Process already exited.
        }
        const deadline = Date.now() + waitMs;
        while (Date.now() < deadline && isPidAlive(existing.pid)) {
          await new Promise((r) => setTimeout(r, pollMs));
        }
        if (isPidAlive(existing.pid)) {
          try {
            signalPid(existing.pid, "SIGKILL");
          } catch {
            // Process already exited.
          }
          const killDeadline = Date.now() + Math.min(1000, waitMs);
          while (Date.now() < killDeadline && isPidAlive(existing.pid)) {
            await new Promise((r) => setTimeout(r, pollMs));
          }
        }
        if (isPidAlive(existing.pid)) {
          await closeServer();
          return {
            acquired: false,
            lockPath,
            existing,
            message: formatLockConflictMessage(existing),
          };
        }
        reclaimedFrom = existing;
        fs.rmSync(lockPath, { force: true });
        continue;
      }

      await closeServer();
      return {
        acquired: false,
        lockPath,
        existing,
        message: formatLockConflictMessage(existing),
      };
    }
  }

  await closeServer();
  throw new Error(`Could not acquire runner instance lock at ${lockPath}`);
}
