import { gatewayBaseUrl } from "@nootion/shared";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  accountOf,
  accountSummary,
  acquireInstanceLock,
  antigravityIsolationArgs,
  apiKeyEnv,
  cliEnvForAccount,
  createAccount,
  loginAccountWithApiKey,
  prepareApiKeyLogin,
  readAccountApiKey,
  storeAccountApiKey,
  deleteAccount,
  detectGuiSession,
  getAccount,
  isolatedCliSpawnEnv,
  launchAgent,
  listAccounts,
  loginAccount,
  parseLoopbackCallbackUrl,
  reconcileServerAccountAction,
  replayLoopbackCallback,
  restoreEnabledAccounts,
  serviceProfileForAccount,
  startAccount,
  stopAccount,
  applyServerAccountProxy,
  syncLocalAccounts,
  systemdUnit,
  toSanitizedSyncPayload,
  updateAccount,
} from "../src/index.js";

const tmpDirs: string[] = [];
const mkTmp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nootion-acct-test-"));
  tmpDirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("Runner multi-account isolation & parallel execution", () => {
  it("isolates two accounts of the same CLI with separate config dirs, identities, locks, and LaunchAgent plists", async () => {
    const home = mkTmp();
    const work = createAccount(home, { kind: "claude-code", label: "Work" });
    const personal = createAccount(home, { kind: "claude-code", label: "Personal" });

    expect(work.accountId).not.toBe(personal.accountId);
    expect(work.dataDir).not.toBe(personal.dataDir);
    expect(work.cliConfigDir).not.toBe(personal.cliConfigDir);
    expect(work.serviceId).not.toBe(personal.serviceId);

    const envWork = cliEnvForAccount(work);
    const envPersonal = cliEnvForAccount(personal);
    expect(envWork.CLAUDE_CONFIG_DIR).not.toBe(envPersonal.CLAUDE_CONFIG_DIR);

    // Seed distinct official CLI OAuth metadata in each account's isolated CLAUDE_CONFIG_DIR.
    fs.mkdirSync(envWork.CLAUDE_CONFIG_DIR!, { recursive: true });
    fs.writeFileSync(
      path.join(envWork.CLAUDE_CONFIG_DIR!, ".claude.json"),
      JSON.stringify({ oauthAccount: { accountUuid: "uuid-work-1", organizationUuid: "org-work", emailAddress: "work@company.com" } }),
    );
    fs.mkdirSync(envPersonal.CLAUDE_CONFIG_DIR!, { recursive: true });
    fs.writeFileSync(
      path.join(envPersonal.CLAUDE_CONFIG_DIR!, ".claude.json"),
      JSON.stringify({ oauthAccount: { accountUuid: "uuid-personal-2", organizationUuid: "org-personal", emailAddress: "me@home.io" } }),
    );

    const fpWork = accountOf("claude-code", home, envWork);
    const fpPersonal = accountOf("claude-code", home, envPersonal);
    expect(fpWork).toBeTruthy();
    expect(fpPersonal).toBeTruthy();
    expect(fpWork).not.toBe(fpPersonal);

    const sumWork = accountSummary("claude-code", home, envWork)!;
    const sumPersonal = accountSummary("claude-code", home, envPersonal)!;
    expect(sumWork.label).toContain("wo***k@company.com");
    expect(sumPersonal.label).toContain("m***@home.io");
    expect(sumWork.label).not.toContain("work@company.com");

    // Both accounts can acquire their own single-instance lock simultaneously on the same machine.
    const alive = new Set<number>([4101, 4102]);
    const lockWork = await acquireInstanceLock({
      dataDir: work.dataDir,
      userId: work.accountId,
      profileId: work.serviceId,
      pid: 4101,
      isPidAlive: (p) => alive.has(p),
      startOfPid: (p) => `s-${p}`,
      bindPort: false,
    });
    const lockPersonal = await acquireInstanceLock({
      dataDir: personal.dataDir,
      userId: personal.accountId,
      profileId: personal.serviceId,
      pid: 4102,
      isPidAlive: (p) => alive.has(p),
      startOfPid: (p) => `s-${p}`,
      bindPort: false,
    });
    expect(lockWork.acquired).toBe(true);
    expect(lockPersonal.acquired).toBe(true);
    if (lockWork.acquired) await lockWork.release();
    if (lockPersonal.acquired) await lockPersonal.release();

    // LaunchAgent & systemd unit isolate label, --account flag, log path, and CLAUDE_CONFIG_DIR.
    const plistWork = launchAgent(home, "/usr/local/bin/node", "/usr/bin", { USER: "carlos" }, serviceProfileForAccount(work));
    const plistPersonal = launchAgent(home, "/usr/local/bin/node", "/usr/bin", { USER: "carlos" }, serviceProfileForAccount(personal));
    expect(plistWork).toContain(`<string>com.nootion.runner.${work.serviceId}</string>`);
    expect(plistWork).toContain("<key>LimitLoadToSessionType</key><string>Aqua</string>");
    expect(plistWork).toContain(`<string>--account</string><string>${work.accountId}</string>`);
    expect(plistWork).toContain(`<key>CLAUDE_CONFIG_DIR</key><string>${envWork.CLAUDE_CONFIG_DIR}</string>`);
    expect(plistPersonal).toContain(`<string>--account</string><string>${personal.accountId}</string>`);
    expect(plistPersonal).toContain(`<key>CLAUDE_CONFIG_DIR</key><string>${envPersonal.CLAUDE_CONFIG_DIR}</string>`);

    const unitWork = systemdUnit(home, "/usr/local/bin/node", "/usr/bin", false, serviceProfileForAccount(work));
    expect(unitWork).toContain(`--account "${work.accountId}"`);
    expect(unitWork).toContain(`CLAUDE_CONFIG_DIR=${envWork.CLAUDE_CONFIG_DIR}`);
  });

  it("uses official CLI login flow without storing or echoing plaintext passwords", async () => {
    const home = mkTmp();
    const invoked: { binary: string; args: string[]; claudeDir?: string }[] = [];
    const res = await loginAccount(home, {
      kind: "claude-code",
      label: "Team",
      runLogin: (binary, args, env) => {
        invoked.push({ binary, args, claudeDir: env.CLAUDE_CONFIG_DIR });
        fs.mkdirSync(env.CLAUDE_CONFIG_DIR!, { recursive: true });
        fs.writeFileSync(
          path.join(env.CLAUDE_CONFIG_DIR!, ".claude.json"),
          JSON.stringify({ oauthAccount: { accountUuid: "u-team", emailAddress: "team@example.org" } }),
        );
        return { ok: true, status: 0 };
      },
    });
    expect(res.loginOk).toBe(true);
    expect(invoked).toHaveLength(1);
    expect(invoked[0]!.args).toEqual(["auth", "login"]);
    expect(invoked[0]!.claudeDir).toBe(path.join(res.account.cliConfigDir, ".claude"));
    expect(res.account.maskedHandle).toContain("te***m@example.org");
    const rawRegistry = fs.readFileSync(path.join(home, ".nootion", "accounts.json"), "utf8");
    expect(rawRegistry).not.toContain("team@example.org");
    expect(rawRegistry).not.toContain("password");
  });
});

describe("Runner account start/stop, delete safety, and restart recovery", () => {
  it("stops and deletes one account without affecting others, preserving local config & workspace by default", () => {
    const home = mkTmp();
    const a = createAccount(home, { kind: "claude-code", label: "Alpha" });
    const b = createAccount(home, { kind: "antigravity", label: "Beta" });

    // Create workspace files for account A that must NEVER be deleted by default.
    fs.mkdirSync(a.defaultRepoDir, { recursive: true });
    const workspaceFile = path.join(a.defaultRepoDir, "important.txt");
    fs.writeFileSync(workspaceFile, "keep me");
    const cfgMarker = path.join(a.dataDir, "config.json");
    fs.writeFileSync(cfgMarker, "{}");

    const actions: string[] = [];
    const stoppedA = stopAccount(home, a.accountId, { stop: (_h, p) => actions.push(`stop:${p.serviceId}`) });
    expect(stoppedA.enabled).toBe(false);
    expect(getAccount(home, b.accountId)?.enabled).toBe(true);

    // Delete A with default clearLocalConfig=false: stops A first, keeps local config & workspace, leaves B intact.
    const delA = deleteAccount(home, a.accountId, {
      stop: (_h, p) => actions.push(`delete-stop:${p.serviceId}`),
    });
    expect(delA.deleted).toBe(true);
    expect(delA.clearedLocalConfig).toBe(false);
    expect(delA.clearedWorkspace).toBe(false);
    expect(actions).toEqual([`stop:${a.serviceId}`, `delete-stop:${a.serviceId}`]);
    expect(getAccount(home, a.accountId)).toBeNull();
    expect(fs.existsSync(cfgMarker)).toBe(true);
    expect(fs.existsSync(workspaceFile)).toBe(true);
    expect(listAccounts(home).map((x) => x.accountId)).toEqual([b.accountId]);

    // Explicit clearLocalConfig=true clears dataDir/cliConfigDir while STILL keeping workspace files.
    fs.mkdirSync(b.defaultRepoDir, { recursive: true });
    const bWorkspace = path.join(b.defaultRepoDir, "repo-file.md");
    fs.writeFileSync(bWorkspace, "still here");
    const delB = deleteAccount(home, b.accountId, {
      clearLocalConfig: true,
      stop: () => {},
    });
    expect(delB.clearedLocalConfig).toBe(true);
    expect(delB.clearedWorkspace).toBe(false);
    expect(fs.existsSync(b.dataDir)).toBe(false);
    expect(fs.existsSync(bWorkspace)).toBe(true);
  });

  it("restores only enabled accounts after reboot/restart, skipping already-running and disabled accounts", () => {
    const home = mkTmp();
    const a = createAccount(home, { kind: "claude-code", label: "EnabledA", enabled: true, agentId: "agent-fixed-a" });
    const b = createAccount(home, { kind: "antigravity", label: "EnabledRunningB", enabled: true, agentId: "agent-fixed-b" });
    const c = createAccount(home, { kind: "gemini-cli", label: "DisabledC", enabled: false });

    const started: string[] = [];
    const sshSession = detectGuiSession({
      platform: "darwin",
      env: { HOME: home, SSH_CONNECTION: "10.0.0.1 2222 10.0.0.2 22" },
      home,
      exec: (bin) =>
        bin === "launchctl"
          ? { ok: true, stdout: "Background", stderr: "", exitCode: 0 }
          : { ok: false, stdout: "", stderr: "User interaction is not allowed.", exitCode: 36 },
    });

    const first = restoreEnabledAccounts(home, {
      guiSession: sshSession,
      isRunning: (_h, _p, acct) => acct.accountId === b.accountId,
      start: (_h, _p, acct) => {
        started.push(acct.accountId);
        return "login";
      },
    });
    expect(first.restored).toEqual([a.accountId]);
    expect(first.skippedRunning).toEqual([b.accountId]);
    expect(first.skippedDisabled).toEqual([c.accountId]);
    expect(first.guiSession.guiAvailable).toBe(false);
    expect(started).toEqual([a.accountId]);
    // Persisted agentId stays identical across restarts (no duplicate registration).
    expect(getAccount(home, a.accountId)?.agentId).toBe("agent-fixed-a");

    // Re-running restore once A is running is idempotent (no duplicate starts or double task claims).
    const second = restoreEnabledAccounts(home, {
      guiSession: sshSession,
      isRunning: (_h, _p, acct) => acct.accountId === a.accountId || acct.accountId === b.accountId,
      start: (_h, _p, acct) => {
        started.push(acct.accountId);
        return "login";
      },
    });
    expect(second.restored).toEqual([]);
    expect(second.skippedRunning.sort()).toEqual([a.accountId, b.accountId].sort());
    expect(started).toEqual([a.accountId]);
  });

  it("reconciles server-side pause/resume/delete actions and emits strictly sanitized sync payloads", () => {
    const home = mkTmp();
    const acct = createAccount(home, { kind: "claude-code", label: "SyncAcct", enabled: true });
    const payload = toSanitizedSyncPayload(acct, { state: "online", machine: "mac-mini" });
    expect(payload).toMatchObject({
      accountId: acct.accountId,
      label: "SyncAcct",
      kind: "claude-code",
      machine: "mac-mini",
      enabled: true,
      state: "online",
    });
    expect("token" in payload).toBe(false);
    expect("password" in payload).toBe(false);

    const events: string[] = [];
    reconcileServerAccountAction(home, acct.accountId, "pause", { stop: () => events.push("stopped") });
    expect(getAccount(home, acct.accountId)?.enabled).toBe(false);

    reconcileServerAccountAction(home, acct.accountId, "resume", {
      install: () => {
        events.push("started");
        return "login";
      },
    });
    expect(getAccount(home, acct.accountId)?.enabled).toBe(true);

    reconcileServerAccountAction(home, acct.accountId, "delete", { stop: () => events.push("deleted-stop") });
    expect(getAccount(home, acct.accountId)).toBeNull();
    expect(events).toEqual(["stopped", "started", "deleted-stop"]);
  });

  it("startAccount persists enabled=true", () => {
    const home = mkTmp();
    const acct = createAccount(home, { kind: "antigravity", label: "InitiallyOff", enabled: false });
    const res = startAccount(home, acct.accountId, { install: () => "login" });
    expect(res.kept).toBe("login");
    expect(res.account.enabled).toBe(true);
    expect(getAccount(home, acct.accountId)?.enabled).toBe(true);
  });

  it("hides pending logins, rolls back failed reservations and preserves existing accounts", async () => {
    const home = mkTmp();
    const failed = await loginAccount(home, {
      kind: "codex",
      runLogin: async () => {
        expect(listAccounts(home)).toEqual([]);
        expect((await syncLocalAccounts(home, { baseUrl: "https://example.invalid", token: "test" })).synced).toBe(0);
        return { ok: false, status: 1 };
      },
    });
    expect(failed.loginOk).toBe(false);
    expect(createAccount(home, { kind: "codex" }).accountId).toBe("codex");
    const fail = () => { throw new Error("cancelled"); };
    await expect(loginAccount(home, { kind: "codex", accountId: "codex", runLogin: fail })).rejects.toThrow("cancelled");
    await expect(loginAccount(home, { kind: "claude-code", runLogin: fail })).rejects.toThrow("cancelled");
    expect(listAccounts(home).map((a) => a.accountId)).toEqual(["codex"]);
    expect(createAccount(home, { kind: "claude-code" }).accountId).toBe("claude-code");
  });

  it("skips uninitialized duplicates and prunes legacy empty Codex registrations without removing files", async () => {
    const home = mkTmp();
    createAccount(home, { kind: "antigravity", label: "work", enabled: true });
    createAccount(home, { kind: "antigravity", label: "work", enabled: true }); // creates antigravity-work-2
    createAccount(home, { kind: "antigravity", label: "work", enabled: true }); // creates antigravity-work-3
    for (const a of listAccounts(home)) updateAccount(home, a.accountId, { fingerprint: "same-account", maskedHandle: "masked" });
    createAccount(home, { kind: "claude-code" });
    const empty = createAccount(home, { kind: "codex" });
    const valid = createAccount(home, { kind: "codex" });
    fs.writeFileSync(path.join(valid.cliConfigDir, ".codex", "auth.json"), JSON.stringify({ tokens: { account_id: "test" } }));
    expect(listAccounts(home)).toHaveLength(6);

    const sent: Record<string, unknown>[] = [];
    const res = await syncLocalAccounts(home, {
      baseUrl: "https://nootion.example.com",
      token: "nta_test",
      reconcile: false,
      isRunning: () => false,
      fetchFn: (async (_url: unknown, init?: RequestInit) => {
        sent.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return { ok: true, json: async () => ({ desiredAction: null }) } as Response;
      }) as typeof fetch,
    });
    expect(res).toEqual({ synced: 2, failed: 0, removedDuplicates: ["antigravity-work-2", "antigravity-work-3"] });
    expect(listAccounts(home).map((a) => a.accountId)).toEqual(["antigravity-work", "claude-code", "codex-2"]);
    expect(fs.existsSync(empty.dataDir)).toBe(true);
    expect(sent).toHaveLength(2);
    expect(sent[0]).toMatchObject({ accountId: "antigravity-work", agentId: null });
    expect(sent[1]).toMatchObject({
      accountId: "codex-2",
      kind: "codex",
      agentId: null,
      state: "stopped",
      enabled: true,
    });
  });

  it("loginAccount reuses existing kind+label and deduplicates when a different label signs into the same CLI fingerprint", async () => {
    const home = mkTmp();
    const first = await loginAccount(home, {
      kind: "antigravity",
      label: "work",
      runLogin: (_bin, _args, env) => {
        const gDir = path.join(env.GEMINI_CLI_HOME!, ".gemini");
        fs.mkdirSync(gDir, { recursive: true });
        fs.writeFileSync(path.join(gDir, "google_accounts.json"), JSON.stringify({ active: "same@gmail.com" }));
        return { ok: true, status: 0 };
      },
    });
    expect(first.account.accountId).toBe("antigravity-work");

    // Re-running with same label reuses antigravity-work instead of creating antigravity-work-2.
    const repeat = await loginAccount(home, {
      kind: "antigravity",
      label: "work",
      runLogin: () => ({ ok: true, status: 0 }),
    });
    expect(repeat.account.accountId).toBe("antigravity-work");
    expect(listAccounts(home)).toHaveLength(1);

    // Running with a different label but signing into the same Google account merges into antigravity-work.
    const dupLabel = await loginAccount(home, {
      kind: "antigravity",
      label: "another-label",
      runLogin: (_bin, _args, env) => {
        const gDir = path.join(env.GEMINI_CLI_HOME!, ".gemini");
        fs.mkdirSync(gDir, { recursive: true });
        fs.writeFileSync(path.join(gDir, "google_accounts.json"), JSON.stringify({ active: "same@gmail.com" }));
        return { ok: true, status: 0 };
      },
    });
    expect(dupLabel.deduplicated).toBe(true);
    expect(dupLabel.account.accountId).toBe("antigravity-work");
    expect(listAccounts(home)).toHaveLength(1);
  });

  it("isolates Antigravity HOME, adds --no-server, and reads cached non-secret account identity", () => {
    const home = mkTmp();
    fs.writeFileSync(path.join(home, ".gitconfig"), "[user]\n\tname = Test\n");
    const acct = createAccount(home, { kind: "antigravity", label: "alt" });
    const baseEnv = { HOME: home, ...cliEnvForAccount(acct) };
    const spawnEnv = isolatedCliSpawnEnv("antigravity", home, baseEnv);

    expect(spawnEnv.HOME).toBe(acct.cliConfigDir);
    expect(spawnEnv.GIT_CONFIG_GLOBAL).toBe(path.join(home, ".gitconfig"));
    expect(spawnEnv.npm_config_store_dir).toBe(path.join(home, process.platform === "darwin" ? "Library/pnpm/store" : ".local/share/pnpm/store"));
    expect(antigravityIsolationArgs(["usage", "--json"], spawnEnv)).toEqual(["--no-server", "usage", "--json"]);
    expect(antigravityIsolationArgs(["--no-server", "login"], spawnEnv)).toEqual(["--no-server", "login"]);

    fs.writeFileSync(path.join(acct.cliConfigDir, ".nootion-account.json"), JSON.stringify({ fingerprint: "0123456789abcdef", label: "antigravity · al***t@gmail.com" }));
    expect(accountSummary("antigravity", home, cliEnvForAccount(acct))).toEqual({
      fingerprint: "0123456789abcdef",
      label: "antigravity · al***t@gmail.com",
    });
  });

  it("pre-creates CODEX_HOME before codex login and supports label-less login without clobbering existing accounts", async () => {
    const home = mkTmp();
    let seenCodexHome = "";
    const first = await loginAccount(home, {
      kind: "codex",
      runLogin: (_bin, _args, env) => {
        seenCodexHome = env.CODEX_HOME ?? "";
        expect(fs.existsSync(seenCodexHome)).toBe(true);
        return { ok: true, status: 0 };
      },
    });
    expect(first.loginOk).toBe(true);
    expect(first.account.accountId).toBe("codex");
    expect(seenCodexHome).toBe(path.join(first.account.cliConfigDir, ".codex"));

    const second = await loginAccount(home, {
      kind: "codex",
      runLogin: (_bin, _args, env) => {
        expect(fs.existsSync(env.CODEX_HOME ?? "")).toBe(true);
        return { ok: true, status: 0 };
      },
    });
    expect(second.account.accountId).toBe("codex-2");
    expect(listAccounts(home)).toHaveLength(2);
  });

  it("pre-creates isolated config dirs and extracts account identity across all built-in CLIs", () => {
    const home = mkTmp();
    const kinds = ["claude-code", "codex", "antigravity", "gemini-cli", "copilot", "grok-build", "qwen-code", "opencode"] as const;
    for (const kind of kinds) {
      const acct = createAccount(home, { kind, label: "iso" });
      const env = cliEnvForAccount(acct);
      const spawnEnv = isolatedCliSpawnEnv(kind, home, { HOME: home, ...env });
      expect(fs.existsSync(acct.cliConfigDir)).toBe(true);
      if (kind === "claude-code") expect(fs.existsSync(env.CLAUDE_CONFIG_DIR!)).toBe(true);
      if (kind === "codex") expect(fs.existsSync(env.CODEX_HOME!)).toBe(true);
      if (kind === "gemini-cli") {
        expect(env.GEMINI_CLI_HOME).toBe(acct.cliConfigDir);
        expect(fs.existsSync(path.join(acct.cliConfigDir, ".gemini"))).toBe(true);
        fs.writeFileSync(path.join(acct.cliConfigDir, ".gemini", "google_accounts.json"), JSON.stringify({ active: "alice@gmail.com" }));
        expect(accountSummary("gemini-cli", home, env)?.label).toBe("gemini-cli · al***e@gmail.com");
      }
      if (kind === "copilot") {
        expect(fs.existsSync(env.COPILOT_HOME!)).toBe(true);
        expect(spawnEnv.HOME).toBe(acct.cliConfigDir);
      }
      if (kind === "grok-build") {
        expect(fs.existsSync(path.join(acct.cliConfigDir, ".grok"))).toBe(true);
        expect(spawnEnv.HOME).toBe(acct.cliConfigDir);
      }
      if (kind === "qwen-code") {
        expect(fs.existsSync(path.join(acct.cliConfigDir, ".qwen"))).toBe(true);
        expect(spawnEnv.HOME).toBe(acct.cliConfigDir);
      }
      if (kind === "opencode") {
        expect(fs.existsSync(path.join(acct.cliConfigDir, ".config", "opencode"))).toBe(true);
        expect(fs.existsSync(path.join(acct.cliConfigDir, ".local", "share", "opencode"))).toBe(true);
      }
    }

    // Codex JWT email extraction in accountSummary
    const codexAcct = createAccount(home, { kind: "codex", label: "jwt" });
    const codexEnv = cliEnvForAccount(codexAcct);
    const jwtPayload = Buffer.from(JSON.stringify({ sub: "user-123", email: "carlos@openai.com" })).toString("base64url");
    fs.writeFileSync(
      path.join(codexEnv.CODEX_HOME!, "auth.json"),
      JSON.stringify({ tokens: { account_id: "acct-1", id_token: `eyJ.${jwtPayload}.sig` } }),
    );
    expect(accountSummary("codex", home, codexEnv)?.label).toBe("codex · ca***s@openai.com");
  });

  it("validates and replays cross-machine localhost OAuth callbacks while rejecting non-loopback URLs", async () => {
    expect(parseLoopbackCallbackUrl("http://localhost:1455/auth/callback?code=abc&state=xyz")?.port).toBe("1455");
    expect(parseLoopbackCallbackUrl("'http://127.0.0.1:8085/callback?code=123'")?.hostname).toBe("127.0.0.1");
    expect(parseLoopbackCallbackUrl("http://[::1]:9000/cb")?.port).toBe("9000");
    // Reject non-loopback hosts, missing ports, and non-http schemes (SSRF guard)
    expect(parseLoopbackCallbackUrl("https://evil.example.com/callback?code=123")).toBeNull();
    expect(parseLoopbackCallbackUrl("http://192.168.1.10:1455/callback")).toBeNull();
    expect(parseLoopbackCallbackUrl("http://localhost/no-port")).toBeNull();
    expect(parseLoopbackCallbackUrl("not-a-url")).toBeNull();

    const tried: string[] = [];
    const res = await replayLoopbackCallback("http://localhost:1455/auth/callback?code=abc", (async (url: unknown) => {
      const u = String(url);
      tried.push(u);
      if (tried.length === 1) throw new Error("ECONNREFUSED");
      if (u.includes("/auth/callback")) {
        return { status: 302, headers: new Headers({ location: "http://localhost:1455/success?ok=1" }) } as Response;
      }
      return { status: 200, headers: new Headers() } as Response;
    }) as typeof fetch);
    expect(res).toEqual({
      ok: true,
      status: 200,
      url: "http://127.0.0.1:1455/success?ok=1",
    });
    expect(tried).toEqual([
      "http://localhost:1455/auth/callback?code=abc",
      "http://127.0.0.1:1455/auth/callback?code=abc",
      "http://127.0.0.1:1455/success?ok=1",
    ]);

    const rejected = await replayLoopbackCallback("https://example.com:1455/cb");
    expect(rejected.ok).toBe(false);
  });
});

describe("API key login", () => {
  it("rejects unsafe or unsupported gateways", () => {
    for (const url of ["ftp://host.test", "https://key@host.test", "https://host.test/?key=secret", "file:///tmp", "https://host.test/#data"]) {
      expect(gatewayBaseUrl("codex", url)).toBeNull();
    }
    expect(gatewayBaseUrl("grok-build", "https://host.test")).toBeNull();
    expect(gatewayBaseUrl("codex", "http://host.test/v1")).toBe("http://host.test/v1");
    expect(gatewayBaseUrl("codex", "http://localhost:8080")).toBe("http://localhost:8080/v1");
  });

  it.each([
    ["codex", "OPENAI_BASE_URL", "/v1", "/v1/models"],
    ["claude-code", "ANTHROPIC_BASE_URL", "", "/v1/models"],
    ["gemini-cli", "GOOGLE_GEMINI_BASE_URL", "", "/v1beta/models"],
  ] as const)("keeps %s verification and runtime on the bound gateway", async (kind, variable, suffix, route) => {
    const home = mkTmp();
    const account = createAccount(home, { kind, accountId: "relay" });
    const key = "test-gateway-key";
    const base = "https://relay.example";
    storeAccountApiKey(account.cliConfigDir, key);
    const original = accountSummary(kind, home, cliEnvForAccount(account));
    storeAccountApiKey(account.cliConfigDir, key, gatewayBaseUrl(kind, base));
    const env = cliEnvForAccount(account);
    expect(env[variable]).toBe(base + suffix);
    expect(accountSummary(kind, home, env)?.fingerprint).not.toBe(original?.fingerprint);
    const fetchMock = vi.fn(async () => new Response("{}", { status: 401 }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      const result = await loginAccountWithApiKey(kind, home, env, key, vi.fn(), "/bin/test");
      expect(result.ok).toBe(false);
      expect(fetchMock).toHaveBeenCalledExactlyOnceWith(base + route, expect.objectContaining({ redirect: "error" }));
      if (kind === "codex") expect(fs.readFileSync(path.join(env.CODEX_HOME!, "config.toml"), "utf8")).toContain('openai_base_url = "https://relay.example/v1"');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([
    [[404, 401, 400], true],
    [[405, 403, 422], true],
    [[404, 401, 401], false],
    [[404, 404], false],
    [[404, 400], false],
    [[403], false],
    [[429], false],
  ] as const)("checks gateway auth without falling back to OpenAI for %j", async (statuses, ok) => {
    const base = "http://relay.example/prefix/v1";
    const fetchMock = vi.fn();
    for (const status of statuses) fetchMock.mockResolvedValueOnce(new Response(null, { status }));
    vi.stubGlobal("fetch", fetchMock);
    const run = vi.fn(async () => ({ ok: true, status: 0 }));
    try {
      const result = await loginAccountWithApiKey("codex", mkTmp(), { OPENAI_BASE_URL: base }, "test-key", run, "/bin/test");
      expect(result.ok).toBe(ok);
      expect(run).toHaveBeenCalledTimes(ok ? 2 : 0);
      if (statuses[1] === 404) expect(result.error).toContain("HTTP 404: Check HTTPS");
      expect(result.error ?? "").not.toMatch(/OpenAI|test-key/);
      expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(statuses.map((_, i) => base + (i ? "/responses" : "/models")));
      if (statuses.length > 1) expect(fetchMock.mock.calls[1][1].headers.Authorization).toBeUndefined();
      if (statuses.length > 2) expect(fetchMock.mock.calls[2][1]).toMatchObject({
        headers: { Authorization: "Bearer test-key" }, redirect: "error", body: "{}", method: "POST",
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("stores the key privately, fingerprints the account, and injects CLI env", () => {
    const home = mkTmp();
    const account = createAccount(home, { kind: "claude-code", label: "Key", accountId: "claude-key" });
    storeAccountApiKey(account.cliConfigDir, "sk-ant-test-key-1234");
    expect(readAccountApiKey(account.cliConfigDir)).toBe("sk-ant-test-key-1234");
    expect(fs.statSync(path.join(account.cliConfigDir, ".nootion-api-key")).mode & 0o777).toBe(0o600);
    const env = cliEnvForAccount(account);
    expect(env.ANTHROPIC_API_KEY).toBe("sk-ant-test-key-1234");
    const summary = accountSummary("claude-code", home, { ...env, NOOTION_CLI_CONFIG_DIR: account.cliConfigDir });
    expect(summary?.label).toContain("****1234");
    expect(summary?.label).not.toContain("sk-ant-test-key-1234");
    expect(apiKeyEnv("grok-build", "xai-abc")).toEqual({ XAI_API_KEY: "xai-abc", GROK_CODE_XAI_API_KEY: "xai-abc" });
    expect(apiKeyEnv("grok-build", "cursor-test-key")).toEqual({ CURSOR_API_KEY: "cursor-test-key" });
    expect(apiKeyEnv("antigravity", "AIza-test")).toEqual({ GEMINI_API_KEY: "AIza-test" });
  });

  it("writes the CLI settings that make a pasted key take effect", () => {
    const home = mkTmp();
    prepareApiKeyLogin("grok-build", { HOME: home, NOOTION_CLI_CONFIG_DIR: home });
    expect(fs.readFileSync(path.join(home, ".grok", "config.toml"), "utf8")).toContain('preferred_method = "api_key"');
    prepareApiKeyLogin("antigravity", { HOME: home, NOOTION_CLI_CONFIG_DIR: home });
    expect(JSON.parse(fs.readFileSync(path.join(home, ".gemini", "antigravity-cli", "settings.json"), "utf8"))).toMatchObject({ modelProvider: "gemini" });
    prepareApiKeyLogin("gemini-cli", { HOME: home, GEMINI_CLI_HOME: home, NOOTION_CLI_CONFIG_DIR: home });
    expect(JSON.parse(fs.readFileSync(path.join(home, ".gemini", "settings.json"), "utf8"))).toMatchObject({
      security: { auth: { selectedType: "gemini-api-key" } },
    });
  });

  it("accepts a CLI that reports the key login, and rejects a signed-out status", async () => {
    const home = mkTmp();
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const run = vi.fn(async (_bin: string, args: string[]) => {
      if (args[0] === "auth") return {
        ok: true, status: 0, error: "CLI warning",
        output: JSON.stringify({ loggedIn: true, authMethod: "api_key", configDirectory: "a".repeat(500) }, null, 2),
      };
      return { ok: false, status: 1, error: "Not logged in" };
    });
    await expect(loginAccountWithApiKey("claude-code", home, { HOME: home, NOOTION_CLI_CONFIG_DIR: home }, "sk-ant-test", run, "/bin/claude")).resolves.toMatchObject({
      ok: true,
    });
    await expect(loginAccountWithApiKey("codex", home, { HOME: home, CODEX_HOME: path.join(home, ".codex") }, "sk-test-key", run, "/bin/codex")).resolves.toMatchObject({
      ok: false,
    });
    vi.unstubAllGlobals();
  });

  it("rejects an Antigravity status that only mentions an API key", async () => {
    const home = mkTmp();
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200 })));
    await expect(
      loginAccountWithApiKey(
        "antigravity",
        home,
        { HOME: home, NOOTION_CLI_CONFIG_DIR: home },
        "AIza-bad",
        async () => ({ ok: false, status: 1, error: "Invalid API key" }),
        "/bin/agy",
      ),
    ).resolves.toMatchObject({ ok: false });
    vi.unstubAllGlobals();
  });

  it("asks xAI whether a Grok key is real", async () => {
    const home = mkTmp();
    const fetchMock = vi.fn(async () => new Response("{}", { status: 401 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(
      loginAccountWithApiKey("grok-build", home, { HOME: home, NOOTION_CLI_CONFIG_DIR: home }, "xai-bad-key", async () => ({ ok: true, status: 0 }), "/bin/grok"),
    ).resolves.toMatchObject({ ok: false });
    expect(fetchMock).toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it("asks Google whether a Gemini key is real", async () => {
    const home = mkTmp();
    const fetchMock = vi.fn(async () => new Response("{}", { status: 401 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(
      loginAccountWithApiKey("gemini-cli", home, { HOME: home, GEMINI_CLI_HOME: home, NOOTION_CLI_CONFIG_DIR: home }, "AIza-bad", async () => ({ ok: true, status: 0 }), "/bin/gemini"),
    ).resolves.toMatchObject({ ok: false });
    expect(fetchMock).toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it("injects proxy env vars only when the account has a proxy", () => {
    const home = mkTmp();
    const plain = createAccount(home, { kind: "codex", label: "Plain" });
    expect(cliEnvForAccount(plain).HTTP_PROXY).toBeUndefined();
    expect(cliEnvForAccount(plain).ALL_PROXY).toBeUndefined();

    const proxied = createAccount(home, {
      kind: "codex",
      label: "Proxied",
      proxy: { protocol: "socks5", host: "proxy.lan", port: 1080, username: "u", password: "p" },
    });
    const env = cliEnvForAccount(proxied);
    expect(env.HTTP_PROXY).toBe("socks5h://u:p@proxy.lan:1080");
    expect(env.HTTPS_PROXY).toBe(env.HTTP_PROXY);
    expect(env.ALL_PROXY).toBe(env.HTTP_PROXY);
    expect(env.http_proxy).toBe(env.HTTP_PROXY);
    expect(env.https_proxy).toBe(env.HTTP_PROXY);
    expect(env.all_proxy).toBe(env.HTTP_PROXY);
  });

  it("applies a later proxy update and clears it without injecting env vars", () => {
    const home = mkTmp();
    const account = createAccount(home, { kind: "codex", label: "Switch" });
    expect(applyServerAccountProxy(home, account.accountId, { protocol: "http", host: "proxy.lan", port: 8080, username: "u", password: "p" })).toBe(true);
    expect(cliEnvForAccount(getAccount(home, account.accountId)!).HTTP_PROXY).toBe("http://u:p@proxy.lan:8080");
    expect(applyServerAccountProxy(home, account.accountId, { protocol: "http", host: "proxy.lan", port: 8080, username: "u", password: "p" })).toBe(false);
    expect(applyServerAccountProxy(home, account.accountId, null)).toBe(true);
    expect(cliEnvForAccount(getAccount(home, account.accountId)!).HTTP_PROXY).toBeUndefined();
  });
});
