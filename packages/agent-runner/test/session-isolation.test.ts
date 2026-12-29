import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  acquireInstanceLock,
  buildCliInvocation,
  defaultCliProbe,
  detectGuiSession,
  FairCliQueue,
  guiSessionUnknownProbe,
  launchAgent,
  ProbeUnknownError,
  QuotaError,
  readInstanceLock,
  registerProfile,
  resolveUserProfile,
  systemdUnit,
  writeUserMcpConfig,
} from "../src/index.js";

const tmpDirs: string[] = [];
const mkTmp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nootion-iso-test-"));
  tmpDirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("GUI login session & Keychain detection", () => {
  it("reports guiAvailable=true on macOS Aqua session with reachable Keychain", () => {
    const check = detectGuiSession({
      platform: "darwin",
      env: { HOME: "/Users/test" },
      home: "/Users/test",
      exec: (bin) =>
        bin === "launchctl"
          ? { ok: true, stdout: "Aqua", stderr: "", exitCode: 0 }
          : { ok: true, stdout: 'Keychain "login.keychain-db" no-timeout', stderr: "", exitCode: 0 },
    });
    expect(check.guiAvailable).toBe(true);
    expect(check.isSsh).toBe(false);
    expect(check.managerName).toBe("Aqua");
    expect(check.keychainReachable).toBe(true);
    expect(check.sessionType).toBe("aqua");
  });

  it("downgrades SSH session on macOS to non-blocking unknown with GUI session hint", async () => {
    const check = detectGuiSession({
      platform: "darwin",
      env: { HOME: "/Users/test", SSH_CONNECTION: "10.0.0.1 54321 10.0.0.2 22" },
      home: "/Users/test",
      exec: (bin) =>
        bin === "launchctl"
          ? { ok: true, stdout: "Background", stderr: "", exitCode: 0 }
          : { ok: false, stdout: "", stderr: "User interaction is not allowed.", exitCode: 36 },
    });
    expect(check.guiAvailable).toBe(false);
    expect(check.isSsh).toBe(true);
    expect(check.sessionType).toBe("ssh");
    expect(check.reason).toContain("SSH");
    expect(check.reason).toContain("Background");
    expect(check.hint.length).toBeGreaterThan(10);

    const probe = guiSessionUnknownProbe(check);
    expect(probe.outcome).toBe("unknown");
    expect(probe.sessionType).toBe("ssh");
    expect(probe.sessionHint).toBe(check.hint);

    // defaultCliProbe immediately throws ProbeUnknownError (never QuotaError) when GUI session is unavailable.
    await expect(defaultCliProbe("claude-code", "/tmp", undefined, check)).rejects.toBeInstanceOf(ProbeUnknownError);
    await expect(defaultCliProbe("claude-code", "/tmp", undefined, check)).rejects.not.toBeInstanceOf(QuotaError);
  });

  it("treats locked/unreachable macOS Keychain as non-GUI even without SSH vars", () => {
    const check = detectGuiSession({
      platform: "darwin",
      env: { HOME: "/Users/test" },
      home: "/Users/test",
      exec: (bin) =>
        bin === "launchctl"
          ? { ok: true, stdout: "Aqua", stderr: "", exitCode: 0 }
          : { ok: false, stdout: "", stderr: "security: SecKeychainGetSettings: User interaction is not allowed.", exitCode: 36 },
    });
    expect(check.guiAvailable).toBe(false);
    expect(check.sessionType).toBe("keychain_locked");
    expect(check.keychainReachable).toBe(false);
  });

  it("allows Linux SSH sessions where macOS Keychain does not apply", () => {
    const check = detectGuiSession({
      platform: "linux",
      env: { HOME: "/home/dev", SSH_CONNECTION: "1.2.3.4 111 5.6.7.8 22" },
    });
    expect(check.guiAvailable).toBe(true);
  });
});

describe("per-Nootion-user single-instance lock", () => {
  it("prevents duplicate runner starts for the same user, reclaims dead locks, and supports --takeover", async () => {
    const dataDir = mkTmp();
    let fakeNow = 1_700_000_000_000;
    const alivePids = new Set<number>([1001]);
    const signaled: [number, string][] = [];

    const first = await acquireInstanceLock({
      dataDir,
      userId: "user-carlos",
      userName: "carlos",
      profileId: "carlos-11111111",
      baseUrl: "https://nootion.example.com",
      pid: 1001,
      now: () => fakeNow,
      isPidAlive: (p) => alivePids.has(p),
      startOfPid: (p) => `started-${p}`,
      bindPort: true,
    });
    expect(first.acquired).toBe(true);
    if (!first.acquired) throw new Error("expected acquired");
    expect(first.record.pid).toBe(1001);
    expect(first.record.port).toBeGreaterThan(0);
    expect(readInstanceLock(dataDir)?.userId).toBe("user-carlos");

    // Second start for the same user sees live PID + fresh heartbeat and exits cleanly.
    const dup = await acquireInstanceLock({
      dataDir,
      userId: "user-carlos",
      userName: "carlos",
      pid: 1002,
      now: () => fakeNow + 5_000,
      isPidAlive: (p) => alivePids.has(p),
      startOfPid: (p) => `started-${p}`,
      bindPort: false,
    });
    expect(dup.acquired).toBe(false);
    if (dup.acquired) throw new Error("expected rejected");
    expect(dup.existing.pid).toBe(1001);
    expect(dup.message).toContain("1001");

    // Explicit --takeover signals live PID and takes over once it exits.
    const taken = await acquireInstanceLock({
      dataDir,
      userId: "user-carlos",
      userName: "carlos",
      takeover: true,
      pid: 1003,
      now: () => fakeNow + 6_000,
      isPidAlive: (p) => alivePids.has(p),
      startOfPid: (p) => `started-${p}`,
      signalPid: (p, sig) => {
        signaled.push([p, sig]);
        alivePids.delete(p);
      },
      bindPort: false,
    });
    expect(signaled).toEqual([[1001, "SIGTERM"]]);
    expect(taken.acquired).toBe(true);
    if (!taken.acquired) throw new Error("expected takeover");
    expect(taken.reclaimedFrom?.pid).toBe(1001);
    alivePids.add(1003);

    // Simulate dead process (heartbeat expired / PID gone) -> next launch cleans stale lock & acquires.
    alivePids.delete(1003);
    fakeNow += 200_000;
    const recovered = await acquireInstanceLock({
      dataDir,
      userId: "user-carlos",
      userName: "carlos",
      pid: 1004,
      now: () => fakeNow,
      isPidAlive: (p) => alivePids.has(p),
      startOfPid: (p) => `started-${p}`,
      bindPort: false,
    });
    expect(recovered.acquired).toBe(true);
    if (!recovered.acquired) throw new Error("expected recovery");
    expect(recovered.reclaimedFrom?.pid).toBe(1003);

    await first.release();
    // Releasing the old handle must NOT delete the newer owner's lock file.
    expect(readInstanceLock(dataDir)?.pid).toBe(1004);
    await taken.release();
    expect(readInstanceLock(dataDir)?.pid).toBe(1004);
    await recovered.release();
    expect(readInstanceLock(dataDir)).toBeNull();
  });
});

describe("multi-user runner profile & service isolation", () => {
  it("isolates second Nootion user into ~/.nootion/users/<profileId> with separate MCP config and LaunchAgent", () => {
    const home = mkTmp();
    const p1 = resolveUserProfile(home, { baseUrl: "https://nootion.example.com", ownerUserId: "u-alice", ownerName: "Alice" });
    registerProfile(home, p1);
    expect(p1.dataDir).toBe(path.join(home, ".nootion"));
    expect(p1.serviceId).toBe("");

    const p2 = resolveUserProfile(home, { baseUrl: "https://nootion.example.com", ownerUserId: "u-bob", ownerName: "Bob" });
    registerProfile(home, p2);
    expect(p2.dataDir).toBe(path.join(home, ".nootion", "users", p2.profileId));
    expect(p2.defaultRepoDir).toBe(path.join(home, "Nootion", "users", p2.profileId));
    expect(p2.serviceId).toBe(p2.profileId);

    // Re-resolving Alice keeps her own profile untouched.
    const p1Again = resolveUserProfile(home, { baseUrl: "https://nootion.example.com", ownerUserId: "u-alice", ownerName: "Alice" });
    expect(p1Again.dataDir).toBe(p1.dataDir);

    // Isolated per-user MCP config for Claude Code is injected via --mcp-config without touching global config.
    const mcpAlice = writeUserMcpConfig(p1.dataDir, "claude-code", "https://nootion.example.com", "nta_alice_token")!;
    const mcpBob = writeUserMcpConfig(p2.dataDir, "claude-code", "https://nootion.example.com", "nta_bob_token")!;
    expect(mcpAlice).not.toBe(mcpBob);
    expect(fs.readFileSync(mcpAlice, "utf8")).toContain("nta_alice_token");
    expect(fs.readFileSync(mcpBob, "utf8")).toContain("nta_bob_token");

    const inv = buildCliInvocation(
      {
        kind: "claude-code",
        mode: "implement",
        worktreePath: "/tmp/wt",
        branch: "develop",
        mcpUrl: "https://nootion.example.com/mcp",
        agentToken: "nta_bob_token",
        mcpConfigPath: mcpBob,
        contextPack: {} as never,
      },
      "do work",
    );
    expect(inv.args.slice(0, 2)).toEqual(["--mcp-config", mcpBob]);

    // LaunchAgent & systemd unit use distinct labels, logs, and --profile args.
    const plistBob = launchAgent(home, "/usr/local/bin/node", "/usr/bin", { USER: "carlos" }, { dataDir: p2.dataDir, serviceId: p2.serviceId });
    expect(plistBob).toContain(`<string>com.nootion.runner.${p2.serviceId}</string>`);
    expect(plistBob).toContain("<key>LimitLoadToSessionType</key><string>Aqua</string>");
    expect(plistBob).toContain(`<string>--profile</string><string>${p2.serviceId}</string>`);
    expect(plistBob).toContain(path.join(p2.dataDir, "runner.log"));

    const unitBob = systemdUnit(home, "/usr/local/bin/node", "/usr/bin", false, { dataDir: p2.dataDir, serviceId: p2.serviceId });
    expect(unitBob).toContain(`--profile "${p2.serviceId}"`);
    expect(unitBob).toContain(path.join(p2.dataDir, "runner.log"));
  });
});

describe("cross-user fair concurrency queue", () => {
  it("alternates fairly between users under contention so one user cannot starve another", async () => {
    const queueDir = mkTmp();
    const queue = new FairCliQueue({ queueDir, maxConcurrent: 1, pollMs: 10 });
    const order: string[] = [];

    // User A acquires the single slot first.
    const releaseFirst = await queue.acquire("alice");
    order.push("alice-1");

    // While Alice holds the slot, Alice queues 2 more tasks and Bob queues 2 tasks.
    const pA2 = queue.acquire("alice").then((rel) => {
      order.push("alice-2");
      return rel;
    });
    const pA3 = queue.acquire("alice").then((rel) => {
      order.push("alice-3");
      return rel;
    });
    // Ensure Alice's waiters are registered first, then Bob arrives.
    await new Promise((r) => setTimeout(r, 25));
    const pB1 = queue.acquire("bob").then((rel) => {
      order.push("bob-1");
      return rel;
    });
    const pB2 = queue.acquire("bob").then((rel) => {
      order.push("bob-2");
      return rel;
    });
    await new Promise((r) => setTimeout(r, 25));

    // Release slots one by one: Bob must get the very next slot (not starved behind Alice's queue).
    releaseFirst();
    const rB1 = await pB1;
    expect(order).toEqual(["alice-1", "bob-1"]);

    rB1();
    const rA2 = await pA2;
    expect(order).toEqual(["alice-1", "bob-1", "alice-2"]);

    rA2();
    const rB2 = await pB2;
    expect(order).toEqual(["alice-1", "bob-1", "alice-2", "bob-2"]);

    rB2();
    const rA3 = await pA3;
    rA3();
    expect(order).toEqual(["alice-1", "bob-1", "alice-2", "bob-2", "alice-3"]);
  });

  it("reclaims slots abandoned by crashed processes", async () => {
    const queueDir = mkTmp();
    const alive = new Set<number>([2001, 2002]);
    const q1 = new FairCliQueue({ queueDir, maxConcurrent: 1, pollMs: 10, pid: 2001, isPidAlive: (p) => alive.has(p) });
    const q2 = new FairCliQueue({ queueDir, maxConcurrent: 1, pollMs: 10, pid: 2002, isPidAlive: (p) => alive.has(p) });

    await q1.acquire("alice");
    // Simulate process 2001 crashing without calling release().
    alive.delete(2001);
    const rel2 = await q2.acquire("bob");
    rel2();
  });
});
