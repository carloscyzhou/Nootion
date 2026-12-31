import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ChildProcess } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RunnerCommandInfo, RunnerCommandUpdateInput } from "@nootion/shared";
import {
  clearCliVersionCache,
  compareSemver,
  detectCliTools,
  parseSemver,
  resolveWhitelistedCliCommand,
  runWhitelistedCliAction,
} from "../src/cli-tools.js";
import { claimPersonalRunner, extractAuthUrl, PersonalRunnerControl, readControlConfig, type PersonalRunnerControlConfig } from "../src/control.js";
import { Fleet } from "../src/fleet.js";
import { createAccount, getAccount, listAccounts } from "../src/accounts.js";

let home: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "nootion-ctrl-test-"));
  clearCliVersionCache();
});

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

function makeConfig(): PersonalRunnerControlConfig {
  return {
    baseUrl: "https://nootion.example.com",
    runnerId: "runner-1",
    runnerToken: "ntr_test_token_123",
    ownerUserId: "user-1",
    ownerName: "Carlos",
    machine: "mac-mini",
    name: "Mac Mini",
    boundAt: new Date().toISOString(),
  };
}

function makeCmd(type: RunnerCommandInfo["type"], payload: Record<string, unknown>, id = "cmd-1"): RunnerCommandInfo {
  const now = new Date().toISOString();
  return {
    id,
    runnerId: "runner-1",
    type,
    status: "pending",
    payload,
    progress: "",
    logs: "",
    authUrl: null,
    result: null,
    error: null,
    createdAt: now,
    updatedAt: now,
    finishedAt: null,
  };
}

describe("CLI version detection & whitelisted install/upgrade", () => {
  it("parses and compares semantic versions from official CLI output formats", () => {
    expect(parseSemver("1.6.7")).toBe("1.6.7");
    expect(parseSemver("2.1.358 (Claude Code)")).toBe("2.1.358");
    expect(parseSemver("codex-cli 0.180.0")).toBe("0.180.0");
    expect(compareSemver("2.2.0", "2.1.358")).toBeGreaterThan(0);
    expect(compareSemver("0.180.0", "0.180.0")).toBe(0);
    expect(compareSemver("1.6.6", "1.6.7")).toBeLessThan(0);
  });

  it("rejects non-whitelisted CLI kinds and shell injection attempts", async () => {
    expect(resolveWhitelistedCliCommand("install", "claude-code; rm -rf /", { npmBinary: "/usr/bin/npm" })).toBeNull();
    expect(resolveWhitelistedCliCommand("upgrade", "bash", { npmBinary: "/usr/bin/npm" })).toBeNull();

    const res = await runWhitelistedCliAction("install", "evil && whoami", { home });
    expect(res.ok).toBe(false);
    expect(res.error).toContain("whitelist");
  });

  it("detects CLI versions and available updates without exposing local binary paths", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("%40openai%2Fcodex")) {
        return new Response(JSON.stringify({ version: "0.200.0" }), { status: 200 });
      }
      return new Response(JSON.stringify({ version: "1.0.0" }), { status: 200 });
    }) as unknown as typeof fetch;

    const tools = await detectCliTools({
      home,
      kinds: ["codex", "gemini-cli"],
      checkLatest: true,
      fetchFn: fetchMock,
      npmBinary: "/usr/local/bin/npm",
      findBinary: (kind) => (kind === "codex" ? "/opt/homebrew/bin/codex" : null),
      runVersion: async () => "0.180.0",
    });

    const codex = tools.find((t) => t.kind === "codex")!;
    const gemini = tools.find((t) => t.kind === "gemini-cli")!;
    expect(codex.installed).toBe(true);
    expect(codex.currentVersion).toBe("0.180.0");
    expect(codex.latestVersion).toBe("0.200.0");
    expect(codex.updateAvailable).toBe(true);
    expect(codex.upgradeSupported).toBe(true);
    expect(gemini.installed).toBe(false);
    expect(gemini.installSupported).toBe(true);
    // Must never leak local filesystem path.
    expect(JSON.stringify(tools)).not.toContain("/opt/homebrew/bin/codex");
  });
});

describe("PersonalRunnerControl remote login, loopback callback & lifecycle commands", () => {
  it("extracts HTTPS OAuth URL from ANSI output while ignoring localhost URLs", () => {
    const raw =
      "Listening on http://localhost:1455/callback\n\u001b[34mhttps://auth.openai.com/oauth/authorize?client_id=abc&state=xyz.\u001b[0m\n";
    expect(extractAuthUrl(raw)).toBe("https://auth.openai.com/oauth/authorize?client_id=abc&state=xyz");
    expect(extractAuthUrl("Listening on http://127.0.0.1:8888/cb")).toBeNull();
  });

  it("refuses unconfirmed cli_upgrade and executes confirmed whitelisted upgrade & install", async () => {
    const updates: { id: string; body: RunnerCommandUpdateInput }[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const m = url.match(/\/api\/runner\/commands\/([^/]+)\/update$/);
      if (m) {
        updates.push({ id: m[1]!, body: JSON.parse(String(init?.body)) as RunnerCommandUpdateInput });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ version: "0.200.0" }), { status: 200 });
    }) as unknown as typeof fetch;

    const spawned: { binary: string; args: string[] }[] = [];
    const ctrl = new PersonalRunnerControl({
      home,
      dataDir: path.join(home, ".nootion"),
      config: makeConfig(),
      fetchFn: fetchMock,
      npmBinary: "/usr/local/bin/npm",
      findBinary: (kind) => (kind === "codex" ? "/usr/local/bin/codex" : null),
      runVersion: async () => "0.200.0",
      runCliAction: async (binary, args, _env, onOutput) => {
        spawned.push({ binary, args });
        onOutput("added 1 package\n");
        return { ok: true, code: 0 };
      },
    });

    await ctrl.executeCommand(makeCmd("cli_upgrade", { kind: "codex", confirmed: false }, "cmd-unconfirmed"));
    expect(updates.at(-1)?.body.status).toBe("failed");
    expect(spawned).toHaveLength(0);

    await ctrl.executeCommand(makeCmd("cli_upgrade", { kind: "codex", confirmed: true }, "cmd-upgrade"));
    expect(spawned).toEqual([{ binary: "/usr/local/bin/npm", args: ["install", "-g", "@openai/codex@latest"] }]);
    expect(updates.at(-1)?.body.status).toBe("succeeded");

    await ctrl.executeCommand(makeCmd("cli_install", { kind: "gemini-cli" }, "cmd-install"));
    expect(spawned.at(-1)).toEqual({ binary: "/usr/local/bin/npm", args: ["install", "-g", "@google/gemini-cli@latest"] });
    expect(updates.at(-1)?.body.status).toBe("succeeded");
  });

  it("runs remote OAuth login, extracts authUrl, enforces loopback-only callback replay, and auto-connects online", async () => {
    const updates: { id: string; body: RunnerCommandUpdateInput }[] = [];
    const connectCalls: unknown[] = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const m = url.match(/\/api\/runner\/commands\/([^/]+)\/update$/);
      if (m) {
        updates.push({ id: m[1]!, body: JSON.parse(String(init?.body)) as RunnerCommandUpdateInput });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.endsWith("/api/runner/accounts/connect")) {
        connectCalls.push(JSON.parse(String(init?.body)));
        return new Response(
          JSON.stringify({
            baseUrl: "https://nootion.example.com",
            token: "nta_fresh_agent_token",
            agent: {
              id: "agent-new-1",
              name: "Codex Work",
              kind: "codex",
              ownerUserId: "user-1",
              ownerName: "Carlos",
            },
            spaces: [{ id: "space-1", name: "Personal" }],
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/api/agents/runner-accounts/sync")) {
        return new Response(JSON.stringify({ ok: true, desiredAction: null }), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }) as unknown as typeof fetch;

    const fakeChild = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      kill: vi.fn(),
    }) as unknown as ChildProcess;

    const replayedUrls: string[] = [];
    const startedAccounts: string[] = [];
    const ctrl = new PersonalRunnerControl({
      home,
      dataDir: path.join(home, ".nootion"),
      config: makeConfig(),
      fetchFn: fetchMock,
      findBinary: (kind) => (kind === "codex" ? "/usr/local/bin/codex" : null),
      spawnLogin: () => fakeChild,
      replayCallback: async (url) => {
        replayedUrls.push(url);
        // Simulate local CLI finishing login after callback hits loopback server.
        setImmediate(() => fakeChild.emit("close", 0));
        return { ok: true, status: 200, url };
      },
      startAccountFn: (h, id) => {
        startedAccounts.push(id);
        return { account: getAccount(h, id)!, kept: "login" };
      },
    });

    const loginPromise = ctrl.executeCommand(makeCmd("account_login_start", { kind: "codex", label: "Codex Work" }, "cmd-login"));
    await new Promise((r) => setTimeout(r, 20));
    fakeChild.stdout!.emit("data", "Open https://auth.openai.com/oauth/authorize?code_challenge=xyz in your browser\n");
    await new Promise((r) => setTimeout(r, 20));

    // Must report waiting_callback with extracted authUrl.
    const waitUpdate = updates.find((u) => u.id === "cmd-login" && u.body.status === "waiting_callback");
    expect(waitUpdate?.body.authUrl).toBe("https://auth.openai.com/oauth/authorize?code_challenge=xyz");

    // Non-loopback callback SSRF attempt must fail locally even if sent directly.
    await ctrl.executeCommand(
      makeCmd(
        "account_login_callback",
        { loginCommandId: "cmd-login", callbackUrl: "http://169.254.169.254/latest/meta-data" },
        "cmd-cb-bad",
      ),
    );
    expect(updates.find((u) => u.id === "cmd-cb-bad")?.body.status).toBe("failed");
    expect(replayedUrls).toHaveLength(0);

    // Valid loopback callback replays & finishes login + auto-connects.
    await ctrl.executeCommand(
      makeCmd(
        "account_login_callback",
        { loginCommandId: "cmd-login", callbackUrl: "http://localhost:1455/auth/callback?code=ok" },
        "cmd-cb-ok",
      ),
    );
    await loginPromise;

    expect(replayedUrls).toEqual(["http://localhost:1455/auth/callback?code=ok"]);
    expect(connectCalls).toHaveLength(1);
    expect(startedAccounts).toHaveLength(1);
    const finalLogin = updates.filter((u) => u.id === "cmd-login").at(-1);
    expect(finalLogin?.body.status).toBe("succeeded");
    expect(finalLogin?.body.result?.agentId).toBe("agent-new-1");
    expect(listAccounts(home)).toHaveLength(1);
  });

  it("handles remote account start, stop, restart, delete, and runner unbind", async () => {
    createAccount(home, { kind: "claude-code", label: "Work", accountId: "claude-code-work" });
    const actions: string[] = [];
    let unbound = false;

    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 })) as unknown as typeof fetch;
    const ctrl = new PersonalRunnerControl({
      home,
      dataDir: path.join(home, ".nootion"),
      config: makeConfig(),
      fetchFn: fetchMock,
      startAccountFn: (h, id) => {
        actions.push(`start:${id}`);
        return { account: getAccount(h, id)!, kept: "login" };
      },
      stopAccountFn: (h, id) => {
        actions.push(`stop:${id}`);
        return getAccount(h, id)!;
      },
      deleteAccountFn: (h, id, opts) => {
        actions.push(`delete:${id}:${Boolean(opts?.clearLocalConfig)}`);
        return { deleted: true, account: getAccount(h, id)!, clearedLocalConfig: Boolean(opts?.clearLocalConfig), clearedWorkspace: false };
      },
      onUnbind: () => {
        unbound = true;
      },
    });

    await ctrl.executeCommand(makeCmd("account_stop", { accountId: "claude-code-work" }, "c1"));
    await ctrl.executeCommand(makeCmd("account_start", { accountId: "claude-code-work" }, "c2"));
    await ctrl.executeCommand(makeCmd("account_restart", { accountId: "claude-code-work" }, "c3"));
    await ctrl.executeCommand(makeCmd("account_delete", { accountId: "claude-code-work", clearLocalConfig: true }, "c4"));
    await ctrl.executeCommand(makeCmd("runner_unbind", {}, "c5"));

    expect(actions).toEqual([
      "stop:claude-code-work",
      "start:claude-code-work",
      "stop:claude-code-work",
      "start:claude-code-work",
      "delete:claude-code-work:true",
    ]);
    expect(unbound).toBe(true);
  });
});

describe("Existing Runner auto-claim from agents.json without re-binding", () => {
  function writeAgentsJson(dataDir: string, connections: Record<string, unknown>[]) {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, "agents.json"), JSON.stringify({ connections }, null, 2), { mode: 0o600 });
  }

  it("auto-claims control.json on first run, stays idempotent on repeat startup, and handles revoked/cross-user tokens safely", async () => {
    const dataDir = path.join(home, ".nootion");
    writeAgentsJson(dataDir, [
      {
        baseUrl: "https://nootion.example.com",
        spaces: [{ id: "s1", name: "Main" }],
        kind: "claude-code",
        name: "claude-old",
        token: "nta_revoked_first",
        ownerUserId: "user-1",
      },
      {
        baseUrl: "https://nootion.example.com",
        spaces: [{ id: "s1", name: "Main" }],
        kind: "codex",
        name: "codex-live",
        token: "nta_valid_second",
        ownerUserId: "user-1",
      },
    ]);

    const seenAuth: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "https://nootion.example.com/api/runner/claim") {
        const auth = String((init?.headers as Record<string, string>)?.authorization ?? "");
        seenAuth.push(auth);
        if (auth === "Bearer nta_revoked_first") {
          return new Response(JSON.stringify({ message: "Agent token revoked" }), { status: 401 });
        }
        const body = JSON.parse(String(init?.body)) as { machine: string; ownerUserId?: string };
        expect(body.ownerUserId).toBe("user-1");
        return new Response(
          JSON.stringify({
            baseUrl: "https://nootion.example.com",
            runnerId: "runner-auto-1",
            runnerToken: "ntr_claimed_secret",
            ownerUserId: "user-1",
            ownerName: "Carlos",
            machine: body.machine,
            name: "Mac Mini",
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({}), { status: 404 });
    }) as unknown as typeof fetch;

    // First claim: falls back past revoked token to valid token and writes control.json with 0600 permissions.
    const first = await claimPersonalRunner({
      home,
      dataDir,
      machine: "mac-mini",
      fetchFn: fetchMock,
      findBinary: () => null,
    });
    expect(first.claimed).toBe(true);
    expect(first.config?.runnerId).toBe("runner-auto-1");
    expect(first.config?.runnerToken).toBe("ntr_claimed_secret");
    expect(seenAuth).toEqual(["Bearer nta_revoked_first", "Bearer nta_valid_second"]);
    expect(readControlConfig(home, dataDir)?.runnerId).toBe("runner-auto-1");

    // Second startup is strictly idempotent: existing control.json is reused without hitting /api/runner/claim again.
    const callsBefore = seenAuth.length;
    const second = await claimPersonalRunner({
      home,
      dataDir,
      machine: "mac-mini",
      fetchFn: fetchMock,
      findBinary: () => null,
    });
    expect(second.claimed).toBe(false);
    expect(second.config?.runnerId).toBe("runner-auto-1");
    expect(seenAuth).toHaveLength(callsBefore);

    // Cross-user 403 refusal writes no control.json and stops immediately.
    const otherDir = path.join(home, ".nootion-cross");
    writeAgentsJson(otherDir, [
      {
        baseUrl: "https://nootion.example.com",
        spaces: [{ id: "s1", name: "Main" }],
        kind: "claude-code",
        name: "cross-1",
        token: "nta_wrong_owner",
        ownerUserId: "user-other",
      },
      {
        baseUrl: "https://nootion.example.com",
        spaces: [{ id: "s1", name: "Main" }],
        kind: "codex",
        name: "cross-2",
        token: "nta_should_not_retry",
        ownerUserId: "user-other",
      },
    ]);
    let crossAttempts = 0;
    const crossFetch = vi.fn(async () => {
      crossAttempts++;
      return new Response(JSON.stringify({ message: "Cross-user claim forbidden" }), { status: 403 });
    }) as unknown as typeof fetch;
    const rejected = await claimPersonalRunner({
      home,
      dataDir: otherDir,
      machine: "mac-mini",
      fetchFn: crossFetch,
      findBinary: () => null,
    });
    expect(rejected.config).toBeNull();
    expect(rejected.claimed).toBe(false);
    expect(rejected.status).toBe(403);
    expect(crossAttempts).toBe(1);
    expect(readControlConfig(home, otherDir)).toBeNull();
  });

  it("Fleet.start auto-claims control.json and starts heartbeat without disrupting startup when agents.json exists", async () => {
    const dataDir = path.join(home, ".nootion-fleet");
    writeAgentsJson(dataDir, [
      {
        baseUrl: "https://nootion.example.com",
        spaces: [{ id: "s1", name: "Main" }],
        kind: "claude-code",
        name: "claude-existing",
        token: "nta_existing_agent",
        ownerUserId: "user-1",
        ownerName: "Carlos",
      },
    ]);

    const hits: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      hits.push(url);
      if (url.endsWith("/api/runner/claim")) {
        expect((init?.headers as Record<string, string>)?.authorization).toBe("Bearer nta_existing_agent");
        return new Response(
          JSON.stringify({
            baseUrl: "https://nootion.example.com",
            runnerId: "runner-fleet-1",
            runnerToken: "ntr_fleet_token",
            ownerUserId: "user-1",
            ownerName: "Carlos",
            machine: "mac-mini",
            name: "Mac Mini",
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/api/runner/heartbeat")) {
        expect((init?.headers as Record<string, string>)?.authorization).toBe("Bearer ntr_fleet_token");
        return new Response(JSON.stringify({ runner: { id: "runner-fleet-1", status: "online" }, commands: [] }), { status: 200 });
      }
      if (url.endsWith("/api/runner/poll")) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      }
      return new Response(JSON.stringify({ version: "1.0.0" }), { status: 200 });
    }) as unknown as typeof fetch;

    const fleet = new Fleet({
      home,
      dataDir,
      background: false,
      useLock: false,
      machine: "mac-mini",
      fetchFn: fetchMock,
      only: () => false, // Avoid spawning real CLI runners in unit test while verifying control plane auto-claim.
      configOf: () => ({ repoDir: home }),
      log: () => {},
    });

    const res = await fleet.start();
    expect(res.started).toBe(true);
    expect(readControlConfig(home, dataDir)?.runnerId).toBe("runner-fleet-1");
    expect(hits).toContain("https://nootion.example.com/api/runner/claim");
    expect(hits).toContain("https://nootion.example.com/api/runner/heartbeat");
    await fleet.stop();
  });
});
