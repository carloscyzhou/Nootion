import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ChildProcess } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runnerWorkspaceConfigSchema, type RunnerCommandInfo, type RunnerCommandUpdateInput } from "@nootion/shared";
import {
  clearCliVersionCache,
  classifyCliInstallFailure,
  compareSemver,
  detectCliTools,
  fetchNpmLatestInfo,
  parseSemver,
  preflightCliAction,
  resolveWhitelistedCliCommand,
  runWhitelistedCliAction,
  WHITELISTED_CLI_SPECS,
} from "../src/cli-tools.js";
import { bindPersonalRunner, claimPersonalRunner, extractAuthUrl, PersonalRunnerControl, readControlConfig, saveControlConfig, type PersonalRunnerControlConfig } from "../src/control.js";
import { Fleet } from "../src/fleet.js";
import { cliEnvForAccount, createAccount, deleteAccount, getAccount, listAccounts, updateAccount } from "../src/accounts.js";
import { savedConnections } from "../src/connect.js";
import { cloneRepository, currentWorkspaceConfig, explicitSpaceProject, inspectWorkDir, saveWorkDir, setWorkDir } from "../src/projects.js";
import { execFileSync } from "node:child_process";
import { chatDirectory } from "../src/runner.js";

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

it.each(["canceled", "running"])("checks the gateway login claim before writing credentials (%s)", async (status) => {
  const reports: RunnerCommandUpdateInput[] = [];
  const provider = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 401 }));
  try {
    const ctrl = new PersonalRunnerControl({
      home, dataDir: path.join(home, ".nootion"), config: makeConfig(), findBinary: () => "/mock/codex",
      fetchFn: (async (_url, init) => {
        reports.push(JSON.parse(String(init?.body)));
        return Response.json({ command: { status } });
      }) as typeof fetch,
    });
    await ctrl.dispatchCommand(makeCmd("account_login_gateway", {
      kind: "codex", baseUrl: "https://relay.example/v1", apiKey: "test-only-key",
    }));
    if (status === "canceled") expect(provider).not.toHaveBeenCalled();
    else {
      expect(provider.mock.calls[0]?.[0]).toBe("https://relay.example/v1/models");
      expect(reports.at(-1)?.error).toContain("401");
    }
    expect(JSON.stringify(reports)).not.toContain("test-only-key");
    expect(fs.existsSync(path.join(home, ".nootion/accounts/codex"))).toBe(false);
  } finally {
    provider.mockRestore();
  }
});

it.each([false, true])("uses the running bundle when checking updates (disk replaced: %s)", async (replaced) => {
  const onRestart = vi.fn();
  const reports: RunnerCommandUpdateInput[] = [];
  const dataDir = path.join(home, ".nootion");
  fs.mkdirSync(dataDir);
  const file = path.join(dataDir, "runner.mjs");
  fs.writeFileSync(file, "original");
  const ctrl = new PersonalRunnerControl({
    home, dataDir, config: makeConfig(), onRestart,
    fetchFn: (async (_url, init) => {
      if (init?.method === "GET") return new Response(null, { status: 304 });
      reports.push(JSON.parse(String(init?.body)));
      return Response.json({ command: { status: reports.at(-1)?.status } });
    }) as typeof fetch,
  });
  if (replaced) fs.writeFileSync(file, "new version");
  await ctrl.dispatchCommand(makeCmd("runner_update", {}));
  expect(reports.map((r) => r.status)).toEqual(["running", replaced ? "running" : "succeeded"]);
  expect(onRestart).toHaveBeenCalledTimes(replaced ? 1 : 0);
});

it.each([200, 503])("only restarts after acknowledgement (%i) and leaves completion to the next boot", async (status) => {
  const onRestart = vi.fn();
  const reports: RunnerCommandUpdateInput[] = [];
  const ctrl = new PersonalRunnerControl({
    home, dataDir: path.join(home, ".nootion"), config: makeConfig(), onRestart,
    fetchFn: (async (_url, init) => {
      reports.push(JSON.parse(String(init?.body)));
      return Response.json({ command: { status: "running" } }, { status });
    }) as typeof fetch,
  });
  await ctrl.dispatchCommand(makeCmd("runner_restart", {}));
  expect(reports[0]?.result?.bootedAt).toBeTruthy();
  expect(reports.map((r) => r.status)).toEqual(status === 200 ? ["running"] : ["running", "failed", "failed"]);
  expect(onRestart).toHaveBeenCalledTimes(status === 200 ? 1 : 0);
});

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
  it("uses a rotated control token from control.json for subsequent requests", async () => {
    const dataDir = path.join(home, ".nootion-rotated-control");
    const config = makeConfig();
    saveControlConfig(home, config, dataDir);
    const auth: string[] = [];
    const ctrl = new PersonalRunnerControl({
      home,
      dataDir,
      config,
      fetchFn: (async (_input, init) => {
        auth.push((init?.headers as Record<string, string>).authorization);
        return new Response(JSON.stringify({ commands: [] }), { status: 200 });
      }) as typeof fetch,
    });

    const next = { ...config, runnerToken: "ntr_rotated_token" };
    saveControlConfig(home, next, dataDir);
    await ctrl.sendHeartbeat([]);
    expect(auth).toEqual(["Bearer ntr_rotated_token"]);
  });

  it("does not delete a newly rotated control config when an old-token request gets 401", async () => {
    const dataDir = path.join(home, ".nootion-rotated-control-401");
    const config = makeConfig();
    saveControlConfig(home, config, dataDir);
    const ctrl = new PersonalRunnerControl({
      home,
      dataDir,
      config,
      fetchFn: (async () => {
        saveControlConfig(home, { ...config, runnerToken: "ntr_rotated_token" }, dataDir);
        return new Response("{}", { status: 401 });
      }) as typeof fetch,
    });
    await ctrl.sendHeartbeat([]);
    expect(readControlConfig(home, dataDir)?.runnerToken).toBe("ntr_rotated_token");
  });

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
    expect(updates.at(-1)?.body.status).toBe("failed");
    expect(updates.at(-1)?.body.error).toContain("not found");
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

describe("All 8 CLI specs, preflight checks, failure classification & post-install verification", () => {
  it("uses verified official sources for all 8 CLIs and never references broken @xai-org/grok-cli", () => {
    expect(WHITELISTED_CLI_SPECS["grok-build"].npmPackage).toBeUndefined();
    expect(WHITELISTED_CLI_SPECS["grok-build"].unixScriptUrl).toBe("https://x.ai/cli/unified/install.sh");
    expect(WHITELISTED_CLI_SPECS["grok-build"].windowsScriptUrl).toBe("https://x.ai/cli/unified/install.ps1");
    expect(WHITELISTED_CLI_SPECS["antigravity"].unixScriptUrl).toBe("https://antigravity.google/cli/install.sh");
    expect(WHITELISTED_CLI_SPECS["antigravity"].windowsScriptUrl).toBe("https://antigravity.google/cli/install.ps1");
    expect(WHITELISTED_CLI_SPECS["antigravity"].rejectLinuxMusl).toBe(true);
    expect(WHITELISTED_CLI_SPECS["opencode"].npmPackage).toBe("@opencode/cli");
    expect(WHITELISTED_CLI_SPECS["qwen-code"].minNodeMajor).toBe(22);
    expect(WHITELISTED_CLI_SPECS["gemini-cli"].minNodeMajor).toBe(20);
    expect(WHITELISTED_CLI_SPECS["claude-code"].npmPackage).toBe("@anthropic-ai/claude-code");
    expect(WHITELISTED_CLI_SPECS["codex"].npmPackage).toBe("@openai/codex");
    expect(WHITELISTED_CLI_SPECS["copilot"].npmPackage).toBe("@github/copilot");
  });

  it("detects legacy Grok updates from the unified feed, including its official fallback", async () => {
    const urls: string[] = [];
    const detected = await detectCliTools({
      home,
      kinds: ["grok-build"],
      checkLatest: true,
      platform: "darwin",
      arch: "arm64",
      hasBash: true,
      hasDownloader: true,
      findBinary: () => "/legacy/grok",
      runVersion: async () => "1.0.122",
      fetchFn: (async (input) => {
        urls.push(String(input));
        return urls.length === 1 ? new Response("unavailable", { status: 503 }) : new Response("2.0.31\n");
      }) as typeof fetch,
    });
    expect(urls).toEqual([
      "https://x.ai/cli/unified/latest",
      "https://storage.googleapis.com/grok-build-public-artifacts/cli/unified/latest",
    ]);
    expect(detected[0]).toMatchObject({ currentVersion: "1.0.122", latestVersion: "2.0.31", updateAvailable: true, upgradeSupported: true });
  });

  it.each(["install", "upgrade"] as const)("uses the unified stable installer for Grok %s even with an inherited alpha channel", async (action) => {
    vi.stubEnv("GROK_CHANNEL", "alpha");
    try {
      const fetchInstaller = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response("#!/bin/bash\nexit 0\n"));
      const result = await runWhitelistedCliAction(action, "grok-build", {
        home,
        platform: "darwin",
        arch: "arm64",
        hasBash: true,
        hasDownloader: true,
        findBinary: () => "/legacy/grok",
        fetchFn: fetchInstaller as typeof fetch,
        runSpawn: async (_binary, args, env) => {
          expect(env.GROK_CHANNEL).toBe("stable");
          expect(fs.readFileSync(args[0]!, "utf8")).toContain("exit 0");
          return { ok: true, code: 0 };
        },
      });
      expect(result.ok).toBe(true);
      expect(fetchInstaller.mock.calls[0]?.[0]).toBe("https://x.ai/cli/unified/install.sh");
      expect(preflightCliAction(action, "grok-build", {
        home, platform: "win32", arch: "x64", hasPowerShell: true, binaryPath: "C:\\grok.exe",
      }).command?.scriptUrl).toBe("https://x.ai/cli/unified/install.ps1");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("blocks unsupported platforms, musl Linux for Antigravity, low Node versions, missing deps, and HTTP 404 sources", async () => {
    // Unsupported OS/arch
    const badArch = preflightCliAction("install", "grok-build", { platform: "linux", arch: "ia32", hasBash: true, hasDownloader: true });
    expect(badArch.supported).toBe(false);
    expect(badArch.errorCode).toBe("unsupported_platform");
    expect(badArch.reason).toContain("linux/ia32");

    // Antigravity rejects musl Linux (Alpine)
    const muslAgy = preflightCliAction("install", "antigravity", {
      platform: "linux",
      arch: "x64",
      isLinuxMusl: true,
      hasBash: true,
      hasDownloader: true,
    });
    expect(muslAgy.supported).toBe(false);
    expect(muslAgy.errorCode).toBe("unsupported_platform");
    expect(muslAgy.reason).toContain("musl");

    // Qwen Code rejects Node < 22
    const oldNode = preflightCliAction("install", "qwen-code", {
      platform: "darwin",
      arch: "arm64",
      npmBinary: "/usr/local/bin/npm",
      nodeMajor: 20,
    });
    expect(oldNode.supported).toBe(false);
    expect(oldNode.errorCode).toBe("missing_dependency");
    expect(oldNode.reason).toContain("Node.js >= 22");

    // Grok Build rejects missing bash or downloader
    const noCurl = preflightCliAction("install", "grok-build", {
      platform: "darwin",
      arch: "arm64",
      hasBash: true,
      hasDownloader: false,
    });
    expect(noCurl.supported).toBe(false);
    expect(noCurl.errorCode).toBe("missing_dependency");

    // Live 404 preflight in detectCliTools forces installSupported = false
    const fetch404 = vi.fn(async () => new Response("Not Found", { status: 404 })) as unknown as typeof fetch;
    const tools = await detectCliTools({
      home,
      kinds: ["codex"],
      checkLatest: true,
      fetchFn: fetch404,
      npmBinary: "/usr/local/bin/npm",
      findBinary: () => null,
      platform: "darwin",
      arch: "arm64",
      nodeMajor: 24,
    });
    expect(tools[0]?.installSupported).toBe(false);
    expect(tools[0]?.errorCode).toBe("http_404");
    expect(tools[0]?.installReason).toContain("404");
  });

  it("keeps the CLI's own version-check error instead of dropping it", async () => {
    const binary = path.join(home, "broken-codex");
    fs.writeFileSync(binary, "#!/bin/sh\necho 'codex: missing runtime library libfoo' >&2\nexit 127\n");
    fs.chmodSync(binary, 0o755);
    const tools = await detectCliTools({
      home,
      kinds: ["codex"],
      checkLatest: false,
      findBinary: () => binary,
      platform: "darwin",
      arch: "arm64",
    });
    expect(tools[0]?.installed).toBe(true);
    expect(tools[0]?.currentVersion).toBeNull();
    expect(tools[0]?.error).toContain("missing runtime library libfoo");
  });

  it("does not treat a failed latest-version probe as a broken install", async () => {
    const fetchFail = vi.fn(async () => {
      throw new Error("offline");
    }) as unknown as typeof fetch;
    const tools = await detectCliTools({
      home,
      kinds: ["codex"],
      checkLatest: true,
      fetchFn: fetchFail,
      npmBinary: "/usr/local/bin/npm",
      findBinary: () => "/opt/homebrew/bin/codex",
      runVersion: async () => "0.180.0",
      platform: "darwin",
      arch: "arm64",
    });
    expect(tools[0]?.installed).toBe(true);
    expect(tools[0]?.currentVersion).toBe("0.180.0");
    expect(tools[0]?.error).toBeUndefined();
  });

  it("classifies 404, network, permission, dependency, platform, and post-install binary_not_found failures accurately", async () => {
    expect(classifyCliInstallFailure("install", "codex", 1, "npm error code E404 Not Found").errorCode).toBe("http_404");
    expect(classifyCliInstallFailure("install", "codex", 1, "npm error code EACCES permission denied").errorCode).toBe("permission");
    expect(classifyCliInstallFailure("install", "codex", 1, "getaddrinfo ENOTFOUND registry.npmjs.org").errorCode).toBe("network");
    expect(classifyCliInstallFailure("install", "qwen-code", 1, "EBADENGINE Unsupported engine requires Node.js >= 22").errorCode).toBe("missing_dependency");
    expect(classifyCliInstallFailure("install", "antigravity", 1, "Fatal: Unsupported architecture: s390x").errorCode).toBe("unsupported_platform");

    // Script installer HTTP 404 fails cleanly without spawning bash
    const spawnSpy = vi.fn();
    const res404 = await runWhitelistedCliAction("install", "grok-build", {
      home,
      platform: "darwin",
      arch: "arm64",
      hasBash: true,
      hasDownloader: true,
      findBinary: () => null,
      fetchFn: (async () => new Response("Not Found", { status: 404 })) as unknown as typeof fetch,
      runSpawn: spawnSpy,
    });
    expect(res404.ok).toBe(false);
    expect(res404.errorCode).toBe("http_404");
    expect(spawnSpy).not.toHaveBeenCalled();

    // Installer exits 0, but binary still missing afterwards -> NEVER falsely report success!
    const resMissing = await runWhitelistedCliAction("install", "grok-build", {
      home,
      platform: "darwin",
      arch: "arm64",
      hasBash: true,
      hasDownloader: true,
      findBinary: () => null,
      fetchFn: (async () => new Response("#!/bin/bash\necho ok\n", { status: 200 })) as unknown as typeof fetch,
      runSpawn: async () => ({ ok: true, code: 0 }),
    });
    expect(resMissing.ok).toBe(false);
    expect(resMissing.errorCode).toBe("binary_not_found");

    // When binary IS found after install, succeeds cleanly!
    let installed = false;
    const resOk = await runWhitelistedCliAction("install", "grok-build", {
      home,
      platform: "darwin",
      arch: "arm64",
      hasBash: true,
      hasDownloader: true,
      findBinary: () => (installed ? path.join(home, ".grok", "bin", "grok") : null),
      fetchFn: (async () => new Response("#!/bin/bash\necho ok\n", { status: 200 })) as unknown as typeof fetch,
      runSpawn: async () => {
        installed = true;
        return { ok: true, code: 0 };
      },
    });
    expect(resOk.ok).toBe(true);
  });
});

describe("Clean new bind, host account scan/adopt, web workdir & space chat isolated directory", () => {
  it("keeps a freshly bound runner completely clean with zero accounts and no auto-connected host CLI", async () => {
    const dataDir = path.join(home, ".nootion");
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/api/runner/bind")) {
        return new Response(
          JSON.stringify({
            baseUrl: "https://nootion.example.com",
            runnerId: "runner-clean-1",
            runnerToken: "ntr_clean_token",
            ownerUserId: "user-clean",
            ownerName: "CleanUser",
            machine: "fresh-mac",
            name: "Fresh Mac",
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({}), { status: 404 });
    }) as unknown as typeof fetch;

    const bound = await bindPersonalRunner({
      baseUrl: "https://nootion.example.com",
      code: "ABCDEFGHJKLMNPQRST23",
      home,
      dataDir,
      machine: "fresh-mac",
      fetchFn: fetchMock,
    });
    expect(bound.config.runnerId).toBe("runner-clean-1");
    expect(listAccounts(home)).toEqual([]);
    expect(savedConnections(home, dataDir)).toEqual([]);
  });

  it("scans local host accounts without exposing credentials and adopts explicitly chosen host login locally", async () => {
    const updates: { id: string; body: RunnerCommandUpdateInput }[] = [];
    const connectPayloads: Record<string, unknown>[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const m = url.match(/\/api\/runner\/commands\/([^/]+)\/update$/);
      if (m) {
        updates.push({ id: m[1]!, body: JSON.parse(String(init?.body)) as RunnerCommandUpdateInput });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.endsWith("/api/runner/accounts/connect")) {
        connectPayloads.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return new Response(
          JSON.stringify({
            baseUrl: "https://nootion.example.com",
            token: "nta_host_adopted_token",
            agent: { id: "agent-host-1", name: "ca***s@gmail.com", kind: "codex", ownerUserId: "user-1", ownerName: "Carlos" },
            spaces: [{ id: "space-1", name: "Main" }],
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as unknown as typeof fetch;

    const ctrl = new PersonalRunnerControl({
      home,
      dataDir: path.join(home, ".nootion"),
      config: makeConfig(),
      fetchFn: fetchMock,
      findBinary: (kind) => (kind === "codex" ? "/usr/local/bin/codex" : null),
      detectHostAccount: (kind) => (kind === "codex" ? { fingerprint: "fp_host_codex_01", label: "codex · ca***s@gmail.com" } : null),
      startAccountFn: (h, id) => ({ account: getAccount(h, id)!, kept: "login" }),
    });

    // 1. Scan detects host login cleanly without credentials
    await ctrl.executeCommand(makeCmd("host_accounts_scan", {}, "cmd-scan-1"));
    const scanOut = updates.filter((u) => u.id === "cmd-scan-1").at(-1)?.body;
    expect(scanOut?.status).toBe("succeeded");
    expect(scanOut?.result?.accounts).toEqual([
      {
        kind: "codex",
        fingerprint: "fp_host_codex_01",
        maskedHandle: "codex · ca***s@gmail.com",
        alreadyConnected: false,
        existingAccountId: null,
      },
    ]);

    // 2. Explicit opt-in adoption creates host-environment account without overriding host CLI config dirs
    await ctrl.executeCommand(makeCmd("host_account_adopt", { kind: "codex", fingerprint: "fp_host_codex_01" }, "cmd-adopt-1"));
    const adoptOut = updates.filter((u) => u.id === "cmd-adopt-1").at(-1)?.body;
    expect(adoptOut?.status).toBe("succeeded");
    expect(connectPayloads).toHaveLength(1);
    expect(connectPayloads[0]?.environment).toBe("host");
    const acct = listAccounts(home)[0]!;
    expect(acct.environment).toBe("host");
    expect(cliEnvForAccount(acct).CODEX_HOME).toBeUndefined();
    expect(cliEnvForAccount(acct).NOOTION_CLI_CONFIG_DIR).toBeUndefined();

    // 3. Deleting an adopted host account never touches host CLI credentials under $HOME/.codex
    const hostCodexDir = path.join(home, ".codex");
    fs.mkdirSync(hostCodexDir, { recursive: true });
    fs.writeFileSync(path.join(hostCodexDir, "auth.json"), '{"keep":true}');
    deleteAccount(home, acct.accountId, { clearLocalConfig: true, stop: () => {} });
    expect(fs.existsSync(path.join(hostCodexDir, "auth.json"))).toBe(true);
  });

  it("validates, creates, and persists working directories via workdir_inspect and workdir_set while rejecting system dirs", async () => {
    const dataDir = path.join(home, ".nootion");
    // System directory must be rejected
    expect(inspectWorkDir("/etc", home).ok).toBe(false);
    expect(setWorkDir({ rawPath: "/", target: "default", home, dataDir, createIfMissing: true }).ok).toBe(false);

    const newDir = path.join(home, "workspace-project");
    // Missing directories are created by default
    expect(inspectWorkDir(newDir, home, dataDir).ok).toBe(true);
    expect(inspectWorkDir(newDir, home, dataDir).exists).toBe(false);

    // Creating missing dir via web workdir_set succeeds and persists
    const updates: { id: string; body: RunnerCommandUpdateInput }[] = [];
    const ctrl = new PersonalRunnerControl({
      home,
      dataDir,
      config: makeConfig(),
      fetchFn: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const m = String(input).match(/\/api\/runner\/commands\/([^/]+)\/update$/);
        if (m) updates.push({ id: m[1]!, body: JSON.parse(String(init?.body)) as RunnerCommandUpdateInput });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as unknown as typeof fetch,
    });

    await ctrl.executeCommand(makeCmd("workdir_set", { path: newDir, target: "default" }, "cmd-wd-set"));
    const setOut = updates.filter((u) => u.id === "cmd-wd-set").at(-1)?.body;
    expect(setOut?.status).toBe("succeeded");
    expect(fs.statSync(newDir).isDirectory()).toBe(true);
    expect(setOut?.workspaceConfig?.defaultDir).toBe(newDir);
    expect(setOut?.workspaceConfig?.defaultDirWritable).toBe(true);
    expect(explicitSpaceProject(home, "space-1", dataDir)).toBeNull();
    expect(setOut?.workspaceConfig?.chatRoot).toBe(path.join(newDir, "Nootion-Chats"));
  });

  it("only reports account directories belonging to the bound server and owner", async () => {
    const config = makeConfig();
    for (const id of ["mine", "another", "elsewhere"]) {
      createAccount(home, { kind: "codex", accountId: id });
      updateAccount(home, id, {
        ownerUserId: id === "another" ? "other" : config.ownerUserId,
        baseUrl: id === "elsewhere" ? "https://elsewhere.example" : config.baseUrl,
      });
    }
    const dataDir = path.join(home, ".nootion");
    let roots;
    const ctrl = new PersonalRunnerControl({
      home, dataDir, config,
      fetchFn: async (_input, init) => {
        roots = JSON.parse(String(init?.body)).workspaceConfig.accountRoots;
        return Response.json({ commands: [] });
      },
    });
    await ctrl.sendHeartbeat([]);
    expect(roots).toEqual([{
      account: "mine",
      chat: path.join(home, "GitHub", "Nootion-Chats"),
      repos: path.join(home, "GitHub"),
    }]);
  });

  it("uses one working directory, measures it, and migrates everything after confirmation", () => {
    const dataDir = path.join(home, ".nootion", "accounts", "one");
    const ws = currentWorkspaceConfig(home, dataDir);
    expect(ws.defaultDir).toBeNull();
    expect(ws.cloneRoot).toBe(path.join(home, "GitHub"));
    expect(currentWorkspaceConfig(home).cloneRoot).toBe(path.join(home, "GitHub"));
    const oldChats = path.join(dataDir, "chat-workspaces");
    fs.mkdirSync(oldChats, { recursive: true });
    fs.writeFileSync(path.join(oldChats, "chat.md"), "conversation");
    const leftover = path.join(dataDir, "repos", "Nootion");
    fs.mkdirSync(leftover, { recursive: true });
    fs.writeFileSync(path.join(leftover, "note"), "original");
    const cfg = { home, dataDir, repoDir: home, explicitWorkDir: () => explicitSpaceProject(home, "s", dataDir) };
    const chat = { id: "a", spaceId: "s", projectId: null };
    const next = path.join(home, "next");
    const blocked = setWorkDir({ home, dataDir, rawPath: next, createIfMissing: true });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.code).toBe("confirm_migrate");
    expect(setWorkDir({ home, dataDir, rawPath: next, createIfMissing: true, confirmMigrate: true }).ok).toBe(true);
    expect(chatDirectory(cfg, chat)).toBe(path.join(next, "Nootion-Chats"));
    expect(fs.readFileSync(path.join(next, "Nootion", "note"), "utf8")).toBe("original");
    expect(fs.existsSync(leftover)).toBe(false);
    expect(fs.readFileSync(path.join(next, "Nootion-Chats", "chat.md"), "utf8")).toBe("conversation");
  });

  it("uses the working directory itself when it is already the project checkout", () => {
    const checkout = path.join(home, "Nootion");
    fs.mkdirSync(checkout, { recursive: true });
    execFileSync("git", ["init"], { cwd: checkout, stdio: "ignore" });
    execFileSync("git", ["remote", "add", "origin", "https://github.com/carloscyzhou/Nootion.git"], { cwd: checkout, stdio: "ignore" });
    saveWorkDir(home, checkout);
    const found = cloneRepository(home, { owner: "carloscyzhou", repo: "Nootion", cloneUrl: "https://github.com/carloscyzhou/Nootion.git" });
    expect(found).toBe(path.resolve(checkout));
    expect(fs.existsSync(path.join(checkout, "Nootion"))).toBe(false);
    expect(currentWorkspaceConfig(home).checkoutDir).toBe(path.resolve(checkout));
    expect(currentWorkspaceConfig(home).checkoutDirs).toEqual([path.resolve(checkout)]);
  });

  it("lists each project checkout under a parent working directory", () => {
    const root = path.join(home, "GitHub");
    const nootion = path.join(root, "Nootion");
    const other = path.join(root, "Other");
    for (const dir of [nootion, other]) {
      fs.mkdirSync(dir, { recursive: true });
      execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
    }
    saveWorkDir(home, root);
    const ws = currentWorkspaceConfig(home);
    expect(ws.cloneRoot).toBe(path.resolve(root));
    expect(ws.checkoutDir).toBeNull();
    expect(ws.checkoutDirs).toEqual([path.resolve(nootion), path.resolve(other)].sort((a, b) => a.localeCompare(b)));
    expect(ws.checkoutDirs?.some((dir) => dir.endsWith(`${path.sep}Nootion${path.sep}Nootion`))).toBe(false);
  });

  it("reports no more checkouts than the server takes in a heartbeat", () => {
    const root = path.join(home, "GitHub");
    for (let i = 0; i < 60; i++) fs.mkdirSync(path.join(root, `repo-${i}`, ".git"), { recursive: true });
    saveWorkDir(home, root);
    const ws = currentWorkspaceConfig(home);
    expect(ws.checkoutDirs).toHaveLength(50);
    expect(runnerWorkspaceConfigSchema.safeParse(ws).success).toBe(true);
  });

  it("shares one working directory across chats and still honours an explicit directory", () => {
    const dataDir = path.join(home, ".nootion");
    const cfg = {
      home,
      repoDir: path.join(home, "fallback-repo"),
      dataDir,
      explicitWorkDir: () => null,
    };

    const dirA1 = chatDirectory(cfg, { id: "chat-space-a", spaceId: "space-1", projectId: null }, null);
    const dirA2 = chatDirectory(cfg, { id: "chat-space-a", spaceId: "space-1", projectId: null }, null);
    const dirB = chatDirectory(cfg, { id: "chat-space-b", spaceId: "space-1", projectId: null }, null);

    expect(dirA1).toBe(dirA2);
    expect(dirA1).toBe(dirB);
    expect(dirA1).toBe(path.join(home, "GitHub", "Nootion-Chats"));

    const noteFile = path.join(dirA1, "notes.txt");
    fs.writeFileSync(noteFile, "turn-1-data\n", "utf8");
    expect(fs.readFileSync(path.join(dirA2, "notes.txt"), "utf8")).toBe("turn-1-data\n");
    fs.appendFileSync(path.join(dirA2, "notes.txt"), "turn-2-data\n", "utf8");
    expect(fs.readFileSync(noteFile, "utf8")).toBe("turn-1-data\nturn-2-data\n");

    const explicitDir = path.join(home, "explicit-space-dir");
    fs.mkdirSync(explicitDir, { recursive: true });
    const usedExplicit = chatDirectory(
      { ...cfg, explicitWorkDir: () => explicitDir },
      { id: "chat-space-a", spaceId: "space-1", projectId: null },
      null,
    );
    expect(usedExplicit).toBe(explicitDir);
  });

  it("blocks workdir bypasses via symlinks, case variants, system realpaths, home root, and sensitive/CLI credential dirs before creation", () => {
    const dataDir = path.join(home, ".nootion");
    const etcLink = path.join(home, "link-to-etc");
    fs.symlinkSync("/etc", etcLink);
    const sshDir = path.join(home, ".ssh");
    fs.mkdirSync(sshDir, { recursive: true });
    const sshLink = path.join(home, "link-to-ssh");
    fs.symlinkSync(sshDir, sshLink);
    const homeLink = path.join(home, "link-to-home");
    fs.symlinkSync(home, homeLink);

    const blockedPaths = [
      etcLink,
      path.join(etcLink, "new-child"),
      "/private/var/db",
      "/Library",
      "/Library/Application Support",
      "~",
      home,
      homeLink,
      "~/.ssh",
      path.join(home, ".ssh", "keys"),
      sshLink,
      "~/.nootion",
      path.join(home, ".nootion", "accounts"),
      "~/.claude",
      "~/.codex",
      "~/.gemini",
      "~/.copilot",
      "~/.grok",
      "~/.qwen",
      "~/.config/opencode",
      "~/.local/share/opencode",
    ];
    if (process.platform === "darwin") {
      blockedPaths.push("/ETC", "/eTc/sub", "/LIBRARY", "/Private/Var/Db");
    }

    for (const candidate of blockedPaths) {
      const inspect = inspectWorkDir(candidate, home, dataDir);
      expect(inspect.ok, `inspectWorkDir should reject ${candidate}`).toBe(false);
      const setRes = setWorkDir({ rawPath: candidate, target: "default", home, dataDir, createIfMissing: true });
      expect(setRes.ok, `setWorkDir should reject ${candidate}`).toBe(false);
    }

    // Rejecting ~/.codex/sub with createIfMissing=true must NOT create the directory first
    expect(fs.existsSync(path.join(home, ".codex", "sub"))).toBe(false);
    expect(setWorkDir({ rawPath: "~/.codex/sub", target: "default", home, dataDir, createIfMissing: true }).ok).toBe(false);
    expect(fs.existsSync(path.join(home, ".codex", "sub"))).toBe(false);

    // Normal subdirectories inside $HOME (even when $HOME lives under macOS /var/folders -> /private/var/folders) stay allowed
    const safeDir = path.join(home, "my-safe-workspace");
    const ok = setWorkDir({ rawPath: safeDir, target: "default", home, dataDir, createIfMissing: true });
    expect(ok.ok).toBe(true);
    expect(fs.statSync(safeDir).isDirectory()).toBe(true);

    const icloud = path.join(home, "Library", "Mobile Documents", "com~apple~CloudDocs", "Work");
    expect(inspectWorkDir(icloud, home, dataDir).ok).toBe(false);
    expect(setWorkDir({ rawPath: icloud, target: "default", home, dataDir }).ok).toBe(false);
    expect(fs.existsSync(icloud)).toBe(false);
  });

  it("preserves account and reports failure (not online/succeeded) when startAccount throws after login or host adoption, and allows retry start", async () => {
    const updates: { id: string; body: RunnerCommandUpdateInput }[] = [];
    const syncPayloads: { accountId: string; enabled: boolean; state: string }[] = [];
    let shouldFailStart = true;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const m = url.match(/\/api\/runner\/commands\/([^/]+)\/update$/);
      if (m) {
        updates.push({ id: m[1]!, body: JSON.parse(String(init?.body)) as RunnerCommandUpdateInput });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.endsWith("/api/runner/accounts/connect")) {
        const body = JSON.parse(String(init?.body)) as { kind: string; label: string };
        return new Response(
          JSON.stringify({
            baseUrl: "https://nootion.example.com",
            token: "nta_start_fail_token",
            agent: { id: `agent-${body.label}`, name: body.label, kind: body.kind, ownerUserId: "user-1", ownerName: "Carlos" },
            spaces: [{ id: "space-1", name: "Main" }],
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/api/agents/runner-accounts/sync")) {
        syncPayloads.push(JSON.parse(String(init?.body)) as { accountId: string; enabled: boolean; state: string });
        return new Response(JSON.stringify({ ok: true, desiredAction: null }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as unknown as typeof fetch;

    const fakeChild = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      kill: vi.fn(),
    }) as unknown as ChildProcess;

    const ctrl = new PersonalRunnerControl({
      home,
      dataDir: path.join(home, ".nootion"),
      config: makeConfig(),
      fetchFn: fetchMock,
      findBinary: (kind) => (kind === "codex" || kind === "claude-code" ? `/usr/local/bin/${kind}` : null),
      detectHostAccount: (kind) => (kind === "claude-code" ? { fingerprint: "fp_host_claude_fail", label: "claude-code · ca***s@gmail.com" } : null),
      spawnLogin: () => fakeChild,
      replayCallback: async (url) => {
        setImmediate(() => fakeChild.emit("close", 0));
        return { ok: true, status: 200, url };
      },
      startAccountFn: (h, id) => {
        if (shouldFailStart) throw new Error("launchctl bootstrap failed: EACCES");
        return { account: getAccount(h, id)!, kept: "login" };
      },
    });

    // 1. Remote login connects account, then startAccount throws -> must report failed with connected/startFailed, NOT succeeded/online.
    const loginPromise = ctrl.executeCommand(makeCmd("account_login_start", { kind: "codex", label: "Codex StartFail" }, "cmd-login-fail"));
    await new Promise((r) => setTimeout(r, 20));
    fakeChild.stdout!.emit("data", "Open https://auth.openai.com/oauth/authorize?state=failtest\n");
    await new Promise((r) => setTimeout(r, 20));
    await ctrl.executeCommand(
      makeCmd("account_login_callback", { loginCommandId: "cmd-login-fail", callbackUrl: "http://localhost:1455/callback?code=ok" }, "cmd-cb-fail"),
    );
    await loginPromise;

    const loginFinal = updates.filter((u) => u.id === "cmd-login-fail").at(-1)?.body;
    expect(loginFinal?.status).toBe("failed");
    expect(loginFinal?.error).toContain("launchctl bootstrap failed");
    expect(loginFinal?.result?.connected).toBe(true);
    expect(loginFinal?.result?.startFailed).toBe(true);
    const loginAcctId = String(loginFinal?.result?.accountId);
    const savedLoginAcct = getAccount(home, loginAcctId);
    expect(savedLoginAcct).toBeTruthy();
    expect(savedLoginAcct?.enabled).toBe(false);
    expect(syncPayloads.find((p) => p.accountId === loginAcctId)?.state).toBe("stopped");
    expect(syncPayloads.find((p) => p.accountId === loginAcctId)?.enabled).toBe(false);

    // 2. Host account adoption connects account, then startAccount throws -> same honest failure & preserved stopped account.
    await ctrl.executeCommand(makeCmd("host_account_adopt", { kind: "claude-code", fingerprint: "fp_host_claude_fail" }, "cmd-adopt-fail"));
    const adoptFinal = updates.filter((u) => u.id === "cmd-adopt-fail").at(-1)?.body;
    expect(adoptFinal?.status).toBe("failed");
    expect(adoptFinal?.error).toContain("launchctl bootstrap failed");
    expect(adoptFinal?.result?.connected).toBe(true);
    expect(adoptFinal?.result?.startFailed).toBe(true);
    const adoptAcctId = String(adoptFinal?.result?.accountId);
    expect(getAccount(home, adoptAcctId)?.enabled).toBe(false);
    expect(syncPayloads.find((p) => p.accountId === adoptAcctId)?.state).toBe("stopped");

    // 3. Retrying start via account_start succeeds once the local service issue is resolved.
    shouldFailStart = false;
    await ctrl.executeCommand(makeCmd("account_start", { accountId: loginAcctId }, "cmd-retry-start"));
    const retryFinal = updates.filter((u) => u.id === "cmd-retry-start").at(-1)?.body;
    expect(retryFinal?.status).toBe("succeeded");
  });
});

it("retries a timed-out npm lookup once with a fresh signal", async () => {
  const fetcher = vi.fn<typeof fetch>().mockRejectedValueOnce(new DOMException("slow", "TimeoutError"))
    .mockResolvedValueOnce(Response.json({ version: "1.2.3" }));
  expect((await fetchNpmLatestInfo("retry-test", fetcher)).version).toBe("1.2.3");
  expect(fetcher.mock.calls[0][1]?.signal).not.toBe(fetcher.mock.calls[1][1]?.signal);
});

it("reports persistent npm timeouts after two attempts", async () => {
  const fetcher = vi.fn<typeof fetch>().mockRejectedValue(new DOMException("slow", "TimeoutError"));
  expect(await fetchNpmLatestInfo("timeout-test", fetcher)).toMatchObject({ errorCode: "network", error: "Failed to reach npm registry: slow" });
  expect(fetcher).toHaveBeenCalledTimes(2);
});
