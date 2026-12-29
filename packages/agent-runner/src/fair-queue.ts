import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { defaultIsPidAlive } from "./lock.js";

interface QueueEntry {
  ticketId: string;
  userId: string;
  pid: number;
  enqueuedAt: number;
  heartbeatAt: number;
}

interface QueueState {
  seq: number;
  active: QueueEntry[];
  waiters: QueueEntry[];
  /** Monotonic grant sequence number per userId, ensuring round-robin fairness with zero starvation. */
  lastGrantedByUser: Record<string, number>;
}

export interface FairCliQueueOptions {
  /** Directory shared by all Nootion user runners using the same CLI account (e.g. ~/.nootion/cli-queue/<kind>-<fp>). */
  queueDir: string;
  /** Maximum concurrent executions allowed across all users for this shared CLI account (default 3). */
  maxConcurrent?: number;
  /** Stale heartbeat threshold in ms before a crashed holder/waiter is pruned (default 120_000). */
  staleMs?: number;
  /** Polling interval while waiting for a turn in ms (default 150). */
  pollMs?: number;
  /** Injectable PID liveness checker & clock for deterministic tests. */
  isPidAlive?: (pid: number) => boolean;
  now?: () => number;
  pid?: number;
}

/**
 * Cross-process, starvation-free fair concurrency queue for multiple Nootion users sharing one local CLI account.
 * Scheduling priority:
 *  1. User with the fewest currently active slots (prevents one busy user from occupying all slots).
 *  2. User with the oldest `lastGrantedByUser` sequence (strict round-robin across users when tied).
 *  3. Earliest `enqueuedAt` (FIFO within the same user).
 */
export class FairCliQueue {
  private readonly statePath: string;
  private readonly lockPath: string;
  private readonly maxConcurrent: number;
  private readonly staleMs: number;
  private readonly pollMs: number;
  private readonly isPidAlive: (pid: number) => boolean;
  private readonly now: () => number;
  private readonly pid: number;

  constructor(opts: FairCliQueueOptions) {
    fs.mkdirSync(opts.queueDir, { recursive: true });
    this.statePath = path.join(opts.queueDir, "state.json");
    this.lockPath = path.join(opts.queueDir, "state.lock");
    this.maxConcurrent = Math.max(1, opts.maxConcurrent ?? 3);
    this.staleMs = opts.staleMs ?? 120_000;
    this.pollMs = opts.pollMs ?? 150;
    this.isPidAlive = opts.isPidAlive ?? defaultIsPidAlive;
    this.now = opts.now ?? Date.now;
    this.pid = opts.pid ?? process.pid;
  }

  private withFileLock<T>(fn: (state: QueueState) => T): T {
    const deadline = Date.now() + 5000;
    let locked = false;
    while (!locked) {
      try {
        const fd = fs.openSync(this.lockPath, "wx", 0o600);
        fs.writeFileSync(fd, String(this.pid));
        fs.closeSync(fd);
        locked = true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
        try {
          const stat = fs.statSync(this.lockPath);
          if (Date.now() - stat.mtimeMs > 10_000) fs.rmSync(this.lockPath, { force: true });
        } catch {
          // Removed concurrently.
        }
        if (Date.now() > deadline) {
          fs.rmSync(this.lockPath, { force: true });
        } else {
          try {
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
          } catch {
            // Busy retry fallback.
          }
        }
      }
    }

    try {
      const state = this.readState();
      this.pruneStale(state);
      const result = fn(state);
      this.writeState(state);
      return result;
    } finally {
      fs.rmSync(this.lockPath, { force: true });
    }
  }

  private readState(): QueueState {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.statePath, "utf8")) as Partial<QueueState>;
      return {
        seq: typeof parsed.seq === "number" ? parsed.seq : 0,
        active: Array.isArray(parsed.active) ? parsed.active : [],
        waiters: Array.isArray(parsed.waiters) ? parsed.waiters : [],
        lastGrantedByUser: parsed.lastGrantedByUser && typeof parsed.lastGrantedByUser === "object" ? parsed.lastGrantedByUser : {},
      };
    } catch {
      return { seq: 0, active: [], waiters: [], lastGrantedByUser: {} };
    }
  }

  private writeState(state: QueueState): void {
    const tmp = `${this.statePath}.tmp-${this.pid}-${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
    fs.renameSync(tmp, this.statePath);
  }

  private pruneStale(state: QueueState): void {
    const now = this.now();
    const alive = (e: QueueEntry) => now - e.heartbeatAt <= this.staleMs && this.isPidAlive(e.pid);
    state.active = state.active.filter(alive);
    state.waiters = state.waiters.filter(alive);
  }

  /** Picks the highest-priority waiter according to active-slot balance + least-recently-served round-robin + FIFO. */
  private pickNextWaiter(state: QueueState): QueueEntry | null {
    if (!state.waiters.length || state.active.length >= this.maxConcurrent) return null;
    const activeCount = new Map<string, number>();
    for (const a of state.active) activeCount.set(a.userId, (activeCount.get(a.userId) ?? 0) + 1);
    const ranked = [...state.waiters].sort((a, b) => {
      const activeDiff = (activeCount.get(a.userId) ?? 0) - (activeCount.get(b.userId) ?? 0);
      if (activeDiff !== 0) return activeDiff;
      const grantDiff = (state.lastGrantedByUser[a.userId] ?? 0) - (state.lastGrantedByUser[b.userId] ?? 0);
      if (grantDiff !== 0) return grantDiff;
      return a.enqueuedAt - b.enqueuedAt;
    });
    return ranked[0] ?? null;
  }

  /** Acquires a fair execution slot for `userId`, waiting cleanly if all slots are busy. */
  async acquire(userId: string, signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) throw new Error("Aborted while waiting for CLI slot");
    const ticketId = randomUUID();
    const enqueuedAt = this.now();

    const tryEnter = (): boolean =>
      this.withFileLock((state) => {
        const now = this.now();
        let mine = state.waiters.find((w) => w.ticketId === ticketId);
        if (!mine) {
          mine = { ticketId, userId, pid: this.pid, enqueuedAt, heartbeatAt: now };
          state.waiters.push(mine);
        } else {
          mine.heartbeatAt = now;
        }
        const winner = this.pickNextWaiter(state);
        if (winner?.ticketId !== ticketId) return false;
        state.waiters = state.waiters.filter((w) => w.ticketId !== ticketId);
        state.seq += 1;
        state.lastGrantedByUser[userId] = state.seq;
        state.active.push({ ticketId, userId, pid: this.pid, enqueuedAt, heartbeatAt: now });
        return true;
      });

    const removeWaiter = () => {
      try {
        this.withFileLock((state) => {
          state.waiters = state.waiters.filter((w) => w.ticketId !== ticketId);
        });
      } catch {
        // Best-effort cleanup.
      }
    };

    while (!tryEnter()) {
      if (signal?.aborted) {
        removeWaiter();
        throw new Error("Aborted while waiting for CLI slot");
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        }, this.pollMs);
        timer.unref?.();
        const onAbort = () => {
          clearTimeout(timer);
          resolve();
        };
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    }

    const hbTimer = setInterval(() => {
      try {
        this.withFileLock((state) => {
          const entry = state.active.find((a) => a.ticketId === ticketId);
          if (entry) entry.heartbeatAt = this.now();
        });
      } catch {
        // Best-effort heartbeat.
      }
    }, Math.max(1000, Math.floor(this.staleMs / 4)));
    hbTimer.unref?.();

    let released = false;
    return () => {
      if (released) return;
      released = true;
      clearInterval(hbTimer);
      try {
        this.withFileLock((state) => {
          state.active = state.active.filter((a) => a.ticketId !== ticketId);
        });
      } catch {
        // Best-effort release.
      }
    };
  }
}
