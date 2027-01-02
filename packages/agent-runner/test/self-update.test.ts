import { restartAfterCleanup } from "../src/self-update.js";
import { launchState, recoverLaunchJob } from "../src/service.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { saveControlConfig } from "../src/control.js";
import { Fleet } from "../src/fleet.js";
import { checkAndStageRunnerUpdate, isRunningInstalledRunner, sha256Text } from "../src/index.js";

const tmpDirs: string[] = [];
const mkTmp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nootion-self-update-"));
  tmpDirs.push(dir);
  return dir;
};

afterEach(() => {
  while (tmpDirs.length) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

describe("Runner automatic self-update", () => {
  it("only enables auto-update when running the installed ~/.nootion/runner.mjs", () => {
    const home = mkTmp();
    const installed = path.join(home, ".nootion", "runner.mjs");
    expect(isRunningInstalledRunner(home, ["node", installed], {})).toBe(true);
    expect(isRunningInstalledRunner(home, ["node", installed], { NOOTION_DISABLE_AUTO_UPDATE: "1" })).toBe(false);
    expect(isRunningInstalledRunner(home, ["node", "/tmp/dev-runner.ts"], {})).toBe(false);
  });

  it("sends If-None-Match ETag and skips download on 304 Not Modified", async () => {
    const home = mkTmp();
    const runnerPath = path.join(home, ".nootion", "runner.mjs");
    const v1 = `// runner v1\n${"a".repeat(2048)}`;
    fs.mkdirSync(path.dirname(runnerPath), { recursive: true });
    fs.writeFileSync(runnerPath, v1, "utf8");
    const h1 = sha256Text(v1);

    let seenIfNoneMatch = "";
    const res = await checkAndStageRunnerUpdate({
      baseUrl: "https://nootion.example.com",
      runnerPath,
      startedHash: h1,
      fetchFn: (async (_url: unknown, init?: RequestInit) => {
        seenIfNoneMatch = (init?.headers as Record<string, string>)["if-none-match"] ?? "";
        return { status: 304, ok: false, headers: new Headers() } as Response;
      }) as typeof fetch,
    });
    expect(seenIfNoneMatch).toBe(`"${h1}"`);
    expect(res).toEqual({ updated: false, downloaded: false });
  });

  it("downloads and atomically replaces runner.mjs on 200 OK when SHA-256 matches, and rejects corrupted payload", async () => {
    const home = mkTmp();
    const runnerPath = path.join(home, ".nootion", "runner.mjs");
    const v1 = `// runner v1\n${"a".repeat(2048)}`;
    const v2 = `// runner v2\n${"b".repeat(2048)}`;
    fs.mkdirSync(path.dirname(runnerPath), { recursive: true });
    fs.writeFileSync(runnerPath, v1, "utf8");
    const h1 = sha256Text(v1);
    const h2 = sha256Text(v2);

    // Corrupted checksum is rejected without touching runner.mjs.
    const bad = await checkAndStageRunnerUpdate({
      baseUrl: "https://nootion.example.com",
      runnerPath,
      startedHash: h1,
      fetchFn: (async () =>
        ({
          status: 200,
          ok: true,
          headers: new Headers({ "x-runner-sha256": "deadbeef" }),
          text: async () => v2,
        }) as Response) as typeof fetch,
    });
    expect(bad.updated).toBe(false);
    expect(fs.readFileSync(runnerPath, "utf8")).toBe(v1);

    // Valid checksum stages the new runner atomically.
    const good = await checkAndStageRunnerUpdate({
      baseUrl: "https://nootion.example.com",
      runnerPath,
      startedHash: h1,
      fetchFn: (async () =>
        ({
          status: 200,
          ok: true,
          headers: new Headers({ "x-runner-sha256": h2 }),
          text: async () => v2,
        }) as Response) as typeof fetch,
    });
    expect(good).toEqual({ updated: true, downloaded: true, nextHash: h2 });
    expect(fs.readFileSync(runnerPath, "utf8")).toBe(v2);

    // A sibling runner process that started with h1 immediately sees the staged file without re-downloading.
    const sibling = await checkAndStageRunnerUpdate({
      baseUrl: "https://nootion.example.com",
      runnerPath,
      startedHash: h1,
      fetchFn: (async () => {
        throw new Error("should not fetch when already staged on disk");
      }) as typeof fetch,
    });
    expect(sibling).toEqual({ updated: true, downloaded: false, nextHash: h2 });
  });

  it("updates a host whose agents all run as isolated accounts, once its commands are done", async () => {
    const home = mkTmp();
    const runnerPath = path.join(home, ".nootion", "runner.mjs");
    const v1 = `// runner v1\n${"a".repeat(2048)}`;
    const v2 = `// runner v2\n${"b".repeat(2048)}`;
    fs.mkdirSync(path.dirname(runnerPath), { recursive: true });
    fs.writeFileSync(runnerPath, v1, "utf8");
    saveControlConfig(home, { baseUrl: "https://nootion.example.com", runnerId: "r1", runnerToken: "t1" } as never);
    const asked: string[] = [];
    const fleet = new Fleet({
      home,
      background: true,
      configOf: () => ({ repoDir: home }),
      log: () => {},
      fetchFn: (async (url: unknown) => {
        asked.push(String(url));
        return new Response(v2, { headers: { "x-runner-sha256": sha256Text(v2) } });
      }) as typeof fetch,
    });
    const control = { isBusy: true, stop: async () => {} };
    const inner = fleet as unknown as { startedRunnerHash: string; control: typeof control; maybeAutoUpdate(): Promise<void> };
    inner.startedRunnerHash = sha256Text(v1);
    inner.control = control;
    vi.stubEnv("XPC_SERVICE_NAME", "com.nootion.runner");
    vi.stubEnv("INVOCATION_ID", "test");
    const exit = vi.spyOn(process, "exit").mockImplementation((code) => {
      throw new Error(`exit ${code}`);
    });
    try {
      await inner.maybeAutoUpdate();
      expect(asked).toEqual(["https://nootion.example.com/api/agents/runner.mjs"]);
      expect(fs.readFileSync(runnerPath, "utf8")).toBe(v2);
      expect(exit).not.toHaveBeenCalled();
      control.isBusy = false;
      await expect(inner.maybeAutoUpdate()).rejects.toThrow("exit 75");
    } finally {
      exit.mockRestore();
      vi.unstubAllEnvs();
    }
  });
});

describe("restart handoff", () => {
  it("retries only a persistently inactive registered job, without restarting a replacement", () => {
    const missed = new Set<string>();
    const start = vi.fn(() => true);
    const check = (state: "inactive" | "unknown" | "running") => recoverLaunchJob("acct-grok", missed, state, start);
    expect(launchState("state = not running\n  state = active")).toBe("inactive");
    expect(launchState("state = running")).toBe("running");
    check("inactive");
    check("unknown");
    check("inactive");
    check("running");
    check("inactive");
    expect(start).not.toHaveBeenCalled();
    expect(check("inactive")).toBe("requested");
    check("running");
    expect(start).toHaveBeenCalledTimes(1);
  });

  it("still hands off once if cleanup stalls", async () => {
    vi.useFakeTimers();
    try {
      const restart = vi.fn();
      const pending = restartAfterCleanup(() => new Promise<void>(() => {}), vi.fn(), restart);
      await vi.advanceTimersByTimeAsync(10_000);
      await pending;
      expect(restart).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
