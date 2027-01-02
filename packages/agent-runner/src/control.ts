import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AGENT_CLI_KINDS,
  AGENT_TOKEN_PREFIX,
  cliSupportsKeyLogin,
  gatewayBaseUrl,
  isBuiltInCli,
  parseLoopbackCallbackUrl,
  parseRunnerAccountProxy,
  redactSecrets,
  type AgentCliKind,
  type AgentPairResponse,
  type HostDetectedAccount,
  type RunnerBindRedeemResponse,
  type RunnerCliToolInfo,
  type CliSessionCleanupInfo,
  type RunnerCommandInfo,
  type RunnerCommandUpdateInput,
} from "@nootion/shared";
import { cleanupAccountCliSession } from "./cli-session-files.js";
import { accountSummary } from "./account.js";
import {
  applyServerAccountProxy,
  cliEnvForAccount,
  createAccount,
  deleteAccount,
  ensureAccountCliDirs,
  getAccount,
  listAccounts,
  loginAccountWithApiKey,
  officialLoginCommand,
  probeAntigravityAccount,
  replayLoopbackCallback,
  startAccount,
  stopAccount,
  storeAccountApiKey,
  syncLocalAccounts,
  updateAccount,
  type LocalRunnerAccount,
} from "./accounts.js";
import { detectCliTools, runWhitelistedCliAction, type CliActionSpawn, type VersionRunner } from "./cli-tools.js";
import { cliEnv, findCli, isolatedCliSpawnEnv } from "./clis.js";
import { savedConnections, type SavedConnection } from "./connect.js";
import { defaultDataDir, ensureProfileDirs, registerProfile, resolveUserProfile, writeUserMcpConfig, type RunnerProfile } from "./profile.js";
import { chatWorkspaceRoot, currentWorkDir, currentWorkspaceConfig, inspectWorkDir, mergeScatteredWorkDirs, setWorkDir } from "./projects.js";
import { readRemoteFile } from "./remote-file.js";
import { checkAndStageRunnerUpdate, installedRunnerPath, restartRunnerProcess, sha256File } from "./self-update.js";
import { stopService } from "./service.js";

/** Persisted per-user personal runner control credentials stored at `<dataDir>/control.json` (mode 0o600). */
export interface PersonalRunnerControlConfig {
  baseUrl: string;
  runnerId: string;
  runnerToken: string;
  ownerUserId: string;
  ownerName: string;
  machine: string;
  name: string;
  boundAt: string;
}

export const controlConfigPath = (home = os.homedir(), dataDir?: string) => path.join(dataDir ?? defaultDataDir(home), "control.json");

function writePrivateAtomic(file: string, content: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  fs.writeFileSync(tmp, content, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function readControlConfig(home = os.homedir(), dataDir?: string): PersonalRunnerControlConfig | null {
  const file = controlConfigPath(home, dataDir);
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<PersonalRunnerControlConfig>;
    if (!raw.baseUrl || !raw.runnerId || !raw.runnerToken) return null;
    return raw as PersonalRunnerControlConfig;
  } catch {
    return null;
  }
}

export function saveControlConfig(home: string, config: PersonalRunnerControlConfig, dataDir?: string): void {
  writePrivateAtomic(controlConfigPath(home, dataDir), `${JSON.stringify(config, null, 2)}\n`);
}

export function clearControlConfig(home: string, dataDir?: string): void {
  try {
    fs.rmSync(controlConfigPath(home, dataDir), { force: true });
  } catch {
    // Already removed.
  }
}

const ANSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const HTTPS_URL_RE = /https:\/\/[^\s<>"'`)\]]+/gi;

/** Extracts the first official HTTPS OAuth/login URL from CLI stdout/stderr output. */
export function extractAuthUrl(raw: string): string | null {
  const clean = raw.replace(ANSI_RE, "");
  for (const match of clean.matchAll(HTTPS_URL_RE)) {
    const candidate = match[0]!.replace(/[.,;:!?]+$/, "");
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol !== "https:") continue;
      const host = parsed.hostname.toLowerCase();
      if (host === "localhost" || host === "127.0.0.1" || host === "::1") continue;
      return parsed.toString();
    } catch {
      continue;
    }
  }
  return null;
}

/** One-time terminal bind: exchanges a bind code for a personal runner control token (`ntr_...`) and resolves an isolated per-user profile. */
export async function bindPersonalRunner(opts: {
  baseUrl: string;
  code: string;
  home?: string;
  profile?: string;
  dataDir?: string;
  machine?: string;
  name?: string;
  fetchFn?: typeof fetch;
}): Promise<{ config: PersonalRunnerControlConfig; profile: RunnerProfile }> {
  const home = opts.home ?? os.homedir();
  const baseUrl = opts.baseUrl.replace(/\/+$/, "");
  const doFetch = opts.fetchFn ?? fetch;
  const cliTools = await detectCliTools({ home, checkLatest: false }).catch(() => [] as RunnerCliToolInfo[]);
  const workspaceConfig = currentWorkspaceConfig(home, opts.dataDir);
  const runnerVersion = sha256File(installedRunnerPath(home))?.slice(0, 12) ?? "dev";

  const res = await doFetch(`${baseUrl}/api/runner/bind`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      code: opts.code,
      machine: opts.machine ?? os.hostname(),
      ...(opts.name ? { name: opts.name } : {}),
      platform: process.platform,
      arch: process.arch,
      runnerVersion,
      cliTools,
      workspaceConfig,
    }),
  });
  const body = (await res.json().catch(() => ({}))) as RunnerBindRedeemResponse & { message?: string };
  if (!res.ok) {
    throw new Error(body.message ?? `Bind failed (HTTP ${res.status})`);
  }

  const profile: RunnerProfile = opts.dataDir
    ? {
        profileId: opts.profile ?? body.ownerUserId,
        ownerUserId: body.ownerUserId,
        ownerName: body.ownerName,
        baseUrl: body.baseUrl,
        dataDir: opts.dataDir,
        defaultRepoDir: path.join(home, "Nootion"),
        serviceId: opts.profile ?? "",
        updatedAt: new Date().toISOString(),
      }
    : resolveUserProfile(home, {
        baseUrl: body.baseUrl,
        ownerUserId: body.ownerUserId,
        ownerName: body.ownerName,
        explicitProfile: opts.profile,
      });

  if (!opts.dataDir && body.ownerUserId) {
    registerProfile(home, profile);
    if (profile.serviceId) ensureProfileDirs(profile);
  }

  const config: PersonalRunnerControlConfig = {
    baseUrl: body.baseUrl,
    runnerId: body.runnerId,
    runnerToken: body.runnerToken,
    ownerUserId: body.ownerUserId,
    ownerName: body.ownerName,
    machine: body.machine,
    name: body.name,
    boundAt: new Date().toISOString(),
  };
  saveControlConfig(home, config, profile.dataDir);
  return { config, profile };
}

/**
 * Auto-claims a personal runner control token (`ntr_...`) for an existing runner that has `agents.json`
 * but no `control.json` yet, using its saved `nta_...` agent token without disrupting existing agents.
 */
export async function claimPersonalRunner(opts: {
  home?: string;
  dataDir?: string;
  connections?: SavedConnection[];
  ownerUserId?: string;
  machine?: string;
  name?: string;
  fetchFn?: typeof fetch;
  findBinary?: (kind: AgentCliKind, home: string) => string | null;
  runVersion?: VersionRunner;
  npmBinary?: string | null;
}): Promise<{ config: PersonalRunnerControlConfig | null; claimed: boolean; status?: number; error?: string }> {
  const home = opts.home ?? os.homedir();
  const dataDir = opts.dataDir ?? defaultDataDir(home);
  const existing = readControlConfig(home, dataDir);
  if (existing) return { config: existing, claimed: false };

  const rawConnections = opts.connections ?? savedConnections(home, dataDir);
  const seen = new Set<string>();
  const candidates = rawConnections.filter((c) => {
    if (!c.baseUrl || !c.token?.startsWith(AGENT_TOKEN_PREFIX)) return false;
    const key = `${c.baseUrl.replace(/\/+$/, "")}|${c.token}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  if (!candidates.length) return { config: null, claimed: false };

  const doFetch = opts.fetchFn ?? fetch;
  const cliTools = await detectCliTools({
    home,
    checkLatest: false,
    fetchFn: doFetch,
    findBinary: opts.findBinary,
    runVersion: opts.runVersion,
    npmBinary: opts.npmBinary,
  }).catch(() => [] as RunnerCliToolInfo[]);
  const runnerVersion = sha256File(installedRunnerPath(home))?.slice(0, 12) ?? "dev";
  const workspaceConfig = currentWorkspaceConfig(home, dataDir);
  const machine = opts.machine ?? os.hostname();

  let lastStatus: number | undefined;
  let lastError: string | undefined;

  for (const conn of candidates) {
    const baseUrl = conn.baseUrl.replace(/\/+$/, "");
    const expectedOwner = opts.ownerUserId || conn.ownerUserId || undefined;
    try {
      const res = await doFetch(`${baseUrl}/api/runner/claim`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${conn.token}`,
        },
        body: JSON.stringify({
          machine,
          ...(opts.name ? { name: opts.name } : {}),
          platform: process.platform,
          arch: process.arch,
          runnerVersion,
          cliTools,
          workspaceConfig,
          ...(expectedOwner ? { ownerUserId: expectedOwner } : {}),
        }),
      });
      const body = (await res.json().catch(() => ({}))) as Partial<RunnerBindRedeemResponse> & { message?: string };
      if (res.ok && body.runnerId && body.runnerToken && body.ownerUserId) {
        const config: PersonalRunnerControlConfig = {
          baseUrl: body.baseUrl ?? baseUrl,
          runnerId: body.runnerId,
          runnerToken: body.runnerToken,
          ownerUserId: body.ownerUserId,
          ownerName: body.ownerName ?? "",
          machine: body.machine ?? machine,
          name: body.name ?? machine,
          boundAt: new Date().toISOString(),
        };
        saveControlConfig(home, config, dataDir);
        return { config, claimed: true };
      }
      lastStatus = res.status;
      lastError = body.message ?? `Claim failed (HTTP ${res.status})`;
      if (res.status === 403) {
        return { config: null, claimed: false, status: res.status, error: lastError };
      }
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }

  return { config: null, claimed: false, status: lastStatus, error: lastError };
}

interface ActiveLoginSession {
  commandId: string;
  kind: AgentCliKind;
  account: LocalRunnerAccount;
  child: ChildProcess;
  timer: NodeJS.Timeout;
  canceled: boolean;
}

export interface PersonalRunnerControlOptions {
  home: string;
  dataDir: string;
  config: PersonalRunnerControlConfig;
  fetchFn?: typeof fetch;
  log?: (msg: string) => void;
  heartbeatIntervalMs?: number;
  pollTimeoutMs?: number;
  cliCheckIntervalMs?: number;
  startedRunnerHash?: string | null;
  onRestart?: () => Promise<void> | void;
  onUnbind?: () => Promise<void> | void;
  /** Test hooks for mocking CLI detection, installation/upgrade, login spawn, and callback replay. */
  runVersion?: VersionRunner;
  findBinary?: (kind: AgentCliKind, home: string) => string | null;
  npmBinary?: string | null;
  runCliAction?: CliActionSpawn;
  spawnLogin?: (binary: string, args: string[], env: NodeJS.ProcessEnv) => ChildProcess;
  replayCallback?: typeof replayLoopbackCallback;
  startAccountFn?: typeof startAccount;
  stopAccountFn?: typeof stopAccount;
  deleteAccountFn?: typeof deleteAccount;
  /** Optional test hook for scanning host CLI accounts without touching real host home. */
  detectHostAccount?: (kind: AgentCliKind, home: string) => { fingerprint: string; label: string } | null;
}

/**
 * Maintains the personal runner's authenticated control channel with Nootion:
 * - Periodic heartbeats & CLI tool version/update reporting
 * - Instant long-poll command dispatch (CLI check/install/upgrade, remote OAuth login & loopback callback replay, account lifecycle)
 */
export class PersonalRunnerControl {
  private readonly handled = new Set<string>();
  private readonly activeLogins = new Map<string, ActiveLoginSession>();
  private executing = 0;
  private stopped = false;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private cliCheckTimer: NodeJS.Timeout | null = null;
  private pollAbort: AbortController | null = null;
  private lastCliTools: RunnerCliToolInfo[] = [];
  /** When this process started, sent on every heartbeat so the server can close a restart the old process left open. */
  private readonly bootedAt = new Date().toISOString();

  private readonly startedHash: string;

  constructor(private readonly opts: PersonalRunnerControlOptions) {
    // Another account can replace the shared bundle before this process restarts.
    this.startedHash = opts.startedRunnerHash ?? sha256File(installedRunnerPath(opts.home)) ?? "";
  }

  /** A sign-in or a command (such as a CLI install) is under way: a restart now would cut it off. */
  get isBusy(): boolean {
    return this.executing > 0;
  }

  private get fetchFn(): typeof fetch {
    return this.opts.fetchFn ?? fetch;
  }

  private get baseUrl(): string {
    return this.opts.config.baseUrl.replace(/\/+$/, "");
  }

  private log(msg: string) {
    (this.opts.log ?? ((m) => console.error(m)))(`${new Date().toISOString()} CTRL  ${msg}`);
  }

  private async request<T>(apiPath: string, body: unknown, signal?: AbortSignal): Promise<{ ok: boolean; status: number; data: T | null }> {
    const current = readControlConfig(this.opts.home, this.opts.dataDir);
    if (current && current.runnerId === this.opts.config.runnerId && current.baseUrl === this.opts.config.baseUrl) {
      this.opts.config.runnerToken = current.runnerToken;
    }
    const res = await this.fetchFn(`${this.baseUrl}${apiPath}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${this.opts.config.runnerToken}`,
      },
      body: JSON.stringify(body),
      signal: signal ?? AbortSignal.timeout(15_000),
    });
    const data = (await res.json().catch(() => null)) as T | null;
    return { ok: res.ok, status: res.status, data };
  }

  private async updateCommand(commandId: string, update: RunnerCommandUpdateInput): Promise<void> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await this.request(`/api/runner/commands/${commandId}/update`, update, AbortSignal.timeout(8000)).catch(() => null);
      if (res?.ok) return;
      if (update.appendLogs || (res && res.status < 500)) break;
    }
    this.log(`Command ${commandId} status ${update.status} was not acknowledged`);
  }

  private async reportMaintenance(id: string, progress: string, result: Record<string, unknown> = {}, status: "running" | "succeeded" = "running") {
    const response = await this.request<{ command: RunnerCommandInfo }>(
      `/api/runner/commands/${id}/update`,
      { status, progress, result: { bootedAt: this.bootedAt, ...result } },
      AbortSignal.timeout(10_000),
    );
    if (!response.ok || response.data?.command?.status !== status) {
      throw new Error("Runner maintenance was not acknowledged");
    }
  }

  async refreshCliTools(checkLatest: boolean): Promise<RunnerCliToolInfo[]> {
    const tools = await detectCliTools({
      home: this.opts.home,
      checkLatest,
      fetchFn: this.fetchFn,
      findBinary: this.opts.findBinary,
      runVersion: this.opts.runVersion,
      npmBinary: this.opts.npmBinary,
    });
    this.lastCliTools = tools;
    return tools;
  }

  async sendHeartbeat(cliTools?: RunnerCliToolInfo[]): Promise<RunnerCommandInfo[]> {
    const runnerVersion = this.startedHash.slice(0, 12) || "dev";
    const workspaceConfig = currentWorkspaceConfig(this.opts.home, this.opts.dataDir);
    const { home, config } = this.opts;
    workspaceConfig.accountRoots = listAccounts(home)
      .filter((a) => !a.loginPending && a.ownerUserId === config.ownerUserId && a.baseUrl?.replace(/\/+$/, "") === this.baseUrl)
      .slice(0, 100)
      .map((a) => ({
        account: a.accountId.slice(0, 120),
        chat: chatWorkspaceRoot(home, a.dataDir).slice(0, 500),
        repos: currentWorkDir(home, a.dataDir).slice(0, 500),
      }));
    const res = await this.request<{ commands?: RunnerCommandInfo[]; cliSessionCleanups?: CliSessionCleanupInfo[] }>("/api/runner/heartbeat", {
      machine: this.opts.config.machine || os.hostname(),
      platform: process.platform,
      arch: process.arch,
      runnerVersion,
      workspaceConfig,
      bootedAt: this.bootedAt,
      ...(cliTools ? { cliTools } : {}),
    });
    if (res.status === 401) {
      this.log("Personal runner token revoked on server; stopping control loop.");
      const current = readControlConfig(this.opts.home, this.opts.dataDir);
      if (current?.runnerToken === this.opts.config.runnerToken) clearControlConfig(this.opts.home, this.opts.dataDir);
      await this.stop();
      return [];
    }
    for (const cleanup of res.data?.cliSessionCleanups ?? []) void this.runCliSessionCleanup(cleanup);
    return res.data?.commands ?? [];
  }

  async start(): Promise<void> {
    this.stopped = false;
    try {
      mergeScatteredWorkDirs(this.opts.home, this.opts.dataDir);
    } catch (err) {
      this.log(`Working directory merge skipped: ${err instanceof Error ? err.message : String(err)}`);
    }
    const tools = await this.refreshCliTools(true).catch(() => [] as RunnerCliToolInfo[]);
    const initial = await this.sendHeartbeat(tools).catch(() => [] as RunnerCommandInfo[]);
    for (const cmd of initial) void this.dispatchCommand(cmd);

    const hbMs = this.opts.heartbeatIntervalMs ?? 30_000;
    this.heartbeatTimer = setInterval(() => {
      if (this.stopped) return;
      void this.sendHeartbeat()
        .then((cmds) => {
          for (const cmd of cmds) void this.dispatchCommand(cmd);
        })
        .catch(() => {});
    }, hbMs);
    this.heartbeatTimer.unref?.();

    const checkMs = this.opts.cliCheckIntervalMs ?? 30 * 60_000;
    this.cliCheckTimer = setInterval(() => {
      if (this.stopped) return;
      void this.refreshCliTools(true)
        .then((t) => this.sendHeartbeat(t))
        .catch(() => {});
    }, checkMs);
    this.cliCheckTimer.unref?.();

    void this.pollLoop();
  }

  private async pollLoop(): Promise<void> {
    let backoffMs = 1_000;
    while (!this.stopped) {
      this.pollAbort = new AbortController();
      try {
        const res = await this.request<{ commands?: RunnerCommandInfo[]; cliSessionCleanups?: CliSessionCleanupInfo[] }>(
          "/api/runner/poll",
          { timeoutMs: this.opts.pollTimeoutMs ?? 20_000 },
          this.pollAbort.signal,
        );
        if (res.status === 401) {
          this.log("Personal runner unbound/revoked; stopping control loop.");
          await this.stop();
          return;
        }
        if (res.ok) {
          backoffMs = 1_000;
          for (const cmd of res.data?.commands ?? []) void this.dispatchCommand(cmd);
          for (const cleanup of res.data?.cliSessionCleanups ?? []) void this.runCliSessionCleanup(cleanup);
          continue;
        }
      } catch {
        if (this.stopped) return;
      }
      await new Promise((r) => setTimeout(r, backoffMs));
      backoffMs = Math.min(backoffMs * 2, 15_000);
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.cliCheckTimer) clearInterval(this.cliCheckTimer);
    this.heartbeatTimer = null;
    this.cliCheckTimer = null;
    this.pollAbort?.abort();
    this.pollAbort = null;
    for (const session of this.activeLogins.values()) {
      clearTimeout(session.timer);
      try {
        session.child.kill("SIGTERM");
      } catch {}
    }
    this.activeLogins.clear();
  }

  /** Deletes queued local CLI session files for one account; missing files still ack as cleaned. */
  async runCliSessionCleanup(cleanup: CliSessionCleanupInfo): Promise<void> {
    const key = `cleanup:${cleanup.id}`;
    if (this.handled.has(key)) return;
    this.handled.add(key);
    this.executing++;
    try {
      const accounts = listAccounts(this.opts.home);
      const account =
        (cleanup.accountId ? accounts.find((a) => a.accountId === cleanup.accountId) : null) ??
        (cleanup.agentId ? accounts.find((a) => a.agentId === cleanup.agentId) : null) ??
        null;
      if (account && account.environment !== "host") {
        cleanupAccountCliSession({
          kind: cleanup.kind || account.kind,
          cliHome: account.cliConfigDir,
          dataDir: account.dataDir,
          cliSessionId: cleanup.cliSessionId,
          chatId: cleanup.chatId,
        });
      }
      await this.request(`/api/runner/cli-session-cleanups/${encodeURIComponent(cleanup.id)}/ack`, {});
    } catch (err) {
      this.handled.delete(key);
      this.log(`CLI session cleanup ${cleanup.id} failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.executing--;
    }
  }

  async dispatchCommand(cmd: RunnerCommandInfo): Promise<void> {
    if (this.handled.has(cmd.id)) return;
    this.handled.add(cmd.id);
    this.executing++;
    try {
      await this.executeCommand(cmd);
    } catch (err) {
      await this.updateCommand(cmd.id, {
        status: "failed",
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      this.executing--;
    }
  }

  async executeCommand(cmd: RunnerCommandInfo): Promise<void> {
    const payload = cmd.payload ?? {};

    if (cmd.type === "cli_check") {
      await this.updateCommand(cmd.id, { status: "running", progress: "Checking installed CLI versions..." });
      const tools = await this.refreshCliTools(true);
      await this.updateCommand(cmd.id, {
        status: "succeeded",
        progress: "CLI versions updated",
        cliTools: tools,
        result: { count: tools.length },
      });
      return;
    }

    if (cmd.type === "cli_install" || cmd.type === "cli_upgrade") {
      const kind = String(payload.kind ?? "");
      if (!isBuiltInCli(kind)) {
        await this.updateCommand(cmd.id, { status: "failed", error: `Unsupported CLI "${kind}".` });
        return;
      }
      if (cmd.type === "cli_upgrade" && payload.confirmed !== true) {
        await this.updateCommand(cmd.id, { status: "failed", error: "Upgrade requires explicit user confirmation." });
        return;
      }
      const action = cmd.type === "cli_install" ? "install" : "upgrade";
      await this.updateCommand(cmd.id, { status: "running", progress: `Running official ${action} for ${kind}...` });

      let logBuf = "";
      let flushTimer: NodeJS.Timeout | null = null;
      const flushLogs = async () => {
        if (!logBuf) return;
        const chunk = logBuf;
        logBuf = "";
        await this.updateCommand(cmd.id, { status: "running", appendLogs: chunk });
      };

      const res = await runWhitelistedCliAction(action, kind, {
        home: this.opts.home,
        findBinary: this.opts.findBinary,
        npmBinary: this.opts.npmBinary,
        fetchFn: this.fetchFn,
        runSpawn: this.opts.runCliAction,
        onOutput: (chunk) => {
          logBuf += chunk;
          if (!flushTimer) {
            flushTimer = setTimeout(() => {
              flushTimer = null;
              void flushLogs();
            }, 800);
          }
        },
      });
      if (flushTimer) clearTimeout(flushTimer);
      await flushLogs();

      const tools = await this.refreshCliTools(true).catch(() => this.lastCliTools);
      const updatedTool = tools.find((t) => t.kind === kind);
      if (res.ok && updatedTool?.installed) {
        await this.updateCommand(cmd.id, {
          status: "succeeded",
          progress: updatedTool.currentVersion ? `${kind} ${updatedTool.currentVersion}` : `${kind} ${action} complete`,
          cliTools: tools,
          result: { kind, version: updatedTool.currentVersion ?? null },
        });
      } else {
        const errorMsg =
          res.error ??
          (res.ok && !updatedTool?.installed
            ? `${kind} ${action} finished, but the CLI command was not found after installation.`
            : `${kind} ${action} failed (exit ${res.code ?? "unknown"}).`);
        await this.updateCommand(cmd.id, {
          status: "failed",
          cliTools: tools,
          result: { kind, errorCode: res.errorCode ?? (res.ok ? "binary_not_found" : "exit_failed") },
          error: errorMsg,
        });
      }
      return;
    }

    if (cmd.type === "host_accounts_scan") {
      const targetKind = typeof payload.kind === "string" && isBuiltInCli(payload.kind) ? payload.kind : null;
      await this.updateCommand(cmd.id, { status: "running", progress: "Scanning local terminal CLI accounts..." });
      const kinds = targetKind ? [targetKind] : [...AGENT_CLI_KINDS];
      const existingAccounts = listAccounts(this.opts.home);
      const hostConns = savedConnections(this.opts.home, this.opts.dataDir);
      const detected: HostDetectedAccount[] = [];
      const hostEnv = cliEnv(this.opts.home);

      for (const kind of kinds) {
        const bin = this.opts.findBinary ? this.opts.findBinary(kind, this.opts.home) : findCli(kind, this.opts.home);
        if (!bin) continue;
        let summary = this.opts.detectHostAccount
          ? this.opts.detectHostAccount(kind, this.opts.home)
          : accountSummary(kind, this.opts.home, hostEnv);
        if (!summary && kind === "antigravity" && !this.opts.detectHostAccount) {
          summary = probeAntigravityAccount(this.opts.home, this.opts.home, hostEnv);
        }
        if (!summary?.fingerprint) continue;
        const matchedAcct = existingAccounts.find(
          (a) =>
            a.kind === kind &&
            ((a.fingerprint && a.fingerprint === summary!.fingerprint) ||
              (a.maskedHandle && a.maskedHandle.toLowerCase() === summary!.label.toLowerCase())),
        );
        const matchedLegacy = hostConns.some((c) => c.kind === kind);
        detected.push({
          kind,
          fingerprint: summary.fingerprint,
          maskedHandle: summary.label,
          alreadyConnected: Boolean(matchedAcct || matchedLegacy),
          existingAccountId: matchedAcct?.accountId ?? null,
        });
      }

      await this.updateCommand(cmd.id, {
        status: "succeeded",
        progress: detected.length ? `Found ${detected.length} local CLI account(s)` : "No signed-in local CLI accounts found",
        result: { accounts: detected },
      });
      return;
    }

    if (cmd.type === "host_account_adopt") {
      await this.handleHostAccountAdopt(cmd);
      return;
    }

    if (cmd.type === "workdir_inspect") {
      const requestedPath = typeof payload.path === "string" && payload.path.trim() ? payload.path.trim() : null;
      const workspaceConfig = currentWorkspaceConfig(this.opts.home, this.opts.dataDir);
      const inspection = requestedPath ? inspectWorkDir(requestedPath, this.opts.home, this.opts.dataDir) : null;
      const sizeBytes = workspaceConfig.sizeBytes ?? 0;
      await this.updateCommand(cmd.id, {
        status: "succeeded",
        progress: inspection
          ? inspection.ok
            ? `Directory verified: ${inspection.resolvedPath}`
            : inspection.error ?? "Directory check completed"
          : `Working directory is ${sizeBytes} bytes`,
        workspaceConfig,
        result: { inspection, workspaceConfig, sizeBytes },
      });
      return;
    }

    if (cmd.type === "workdir_set") {
      const rawPath = String(payload.path ?? "");
      const target = payload.target === "repos" ? "repos" : "default";
      const confirmMigrate = Boolean(payload.confirmMigrate);
      await this.updateCommand(cmd.id, { status: "running", progress: "Checking directory permissions..." });
      const inspection = inspectWorkDir(rawPath, this.opts.home, this.opts.dataDir);
      if (!inspection.ok) {
        await this.updateCommand(cmd.id, {
          status: "failed",
          error: inspection.error ?? "Directory is not usable.",
          workspaceConfig: currentWorkspaceConfig(this.opts.home, this.opts.dataDir),
          result: { inspection, code: "invalid_path" },
        });
        return;
      }
      await this.updateCommand(cmd.id, { status: "running", progress: "Measuring working directory..." });
      const res = setWorkDir({
        rawPath,
        target,
        home: this.opts.home,
        dataDir: this.opts.dataDir,
        confirmMigrate,
        onProgress: (progress) => {
          void this.updateCommand(cmd.id, { status: "running", progress });
        },
      });
      if (!res.ok) {
        await this.updateCommand(cmd.id, {
          status: res.code === "confirm_migrate" ? "succeeded" : "failed",
          workspaceConfig: res.workspaceConfig,
          result: { code: res.code, target, bytes: res.bytes, workspaceConfig: res.workspaceConfig },
          progress: res.code === "confirm_migrate" ? `Current working directory is ${res.bytes ?? 0} bytes` : undefined,
          error: res.code === "confirm_migrate" ? undefined : res.error,
        });
        return;
      }
      await this.updateCommand(cmd.id, {
        status: "succeeded",
        progress: res.migrated
          ? `Migrated ${res.bytes} bytes to ${res.resolvedPath}`
          : res.created
            ? `Created and saved directory: ${res.resolvedPath}`
            : `Saved directory: ${res.resolvedPath}`,
        workspaceConfig: res.workspaceConfig,
        result: { resolvedPath: res.resolvedPath, created: res.created, migrated: res.migrated, bytes: res.bytes, target, workspaceConfig: res.workspaceConfig },
      });
      return;
    }

    if (cmd.type === "account_login_start") {
      await this.handleLoginStart(cmd);
      return;
    }

    if (cmd.type === "account_login_key" || cmd.type === "account_login_gateway") {
      await this.handleLoginKey(cmd);
      return;
    }

    if (cmd.type === "account_login_callback") {
      const loginCommandId = String(payload.loginCommandId ?? "");
      const callbackUrl = String(payload.callbackUrl ?? "");
      if (!parseLoopbackCallbackUrl(callbackUrl)) {
        await this.updateCommand(cmd.id, {
          status: "failed",
          error: "Rejected non-loopback callback URL (must be http://localhost:<port>/...).",
        });
        return;
      }
      await this.updateCommand(cmd.id, { status: "running", progress: "Replaying loopback OAuth callback..." });
      const replayed = await (this.opts.replayCallback ?? replayLoopbackCallback)(callbackUrl);
      if (!replayed.ok) {
        await this.updateCommand(cmd.id, { status: "failed", error: replayed.error ?? "Callback replay failed." });
        return;
      }
      await this.updateCommand(cmd.id, {
        status: "succeeded",
        progress: `Callback replayed (HTTP ${replayed.status ?? 200})`,
        result: { loginCommandId, status: replayed.status ?? 200 },
      });
      if (loginCommandId) {
        await this.updateCommand(loginCommandId, {
          status: "running",
          progress: "Callback received; finalizing CLI login...",
          appendLogs: `\n[Nootion] Loopback callback replayed (HTTP ${replayed.status ?? 200}). Waiting for CLI...\n`,
        });
      }
      return;
    }

    if (cmd.type === "account_login_cancel") {
      const loginCommandId = String(payload.loginCommandId ?? "");
      const active = this.activeLogins.get(loginCommandId);
      if (active) {
        active.canceled = true;
        clearTimeout(active.timer);
        try {
          active.child.kill("SIGTERM");
        } catch {}
        this.activeLogins.delete(loginCommandId);
      }
      await this.updateCommand(loginCommandId, { status: "canceled", progress: "Login canceled" });
      await this.updateCommand(cmd.id, { status: "succeeded", progress: "Canceled" });
      return;
    }

    if (cmd.type === "account_proxy") {
      const accountId = String(payload.accountId ?? "");
      if (!accountId) {
        await this.updateCommand(cmd.id, { status: "failed", error: "Missing accountId." });
        return;
      }
      await this.updateCommand(cmd.id, { status: "running", progress: `Updating proxy for ${accountId}...` });
      const changed = applyServerAccountProxy(this.opts.home, accountId, payload.proxy ?? null);
      const account = getAccount(this.opts.home, accountId);
      if (changed && account?.enabled) {
        (this.opts.stopAccountFn ?? stopAccount)(this.opts.home, accountId);
        (this.opts.startAccountFn ?? startAccount)(this.opts.home, accountId);
      }
      await this.updateCommand(cmd.id, { status: "succeeded", progress: "account_proxy completed", result: { accountId } });
      return;
    }

    if (cmd.type === "account_start" || cmd.type === "account_stop" || cmd.type === "account_restart" || cmd.type === "account_delete") {
      const accountId = String(payload.accountId ?? "");
      if (!accountId) {
        await this.updateCommand(cmd.id, { status: "failed", error: "Missing accountId." });
        return;
      }
      await this.updateCommand(cmd.id, { status: "running", progress: `Executing ${cmd.type} for ${accountId}...` });
      if (cmd.type === "account_start") {
        const started = (this.opts.startAccountFn ?? startAccount)(this.opts.home, accountId);
        const conn = savedConnections(this.opts.home, started.account.dataDir).find((c) => c.baseUrl === this.baseUrl);
        if (conn) {
          await syncLocalAccounts(this.opts.home, { baseUrl: conn.baseUrl, token: conn.token, fetchFn: this.fetchFn, reconcile: false }).catch(() => {});
        }
      } else if (cmd.type === "account_stop") {
        (this.opts.stopAccountFn ?? stopAccount)(this.opts.home, accountId);
      } else if (cmd.type === "account_restart") {
        (this.opts.stopAccountFn ?? stopAccount)(this.opts.home, accountId);
        (this.opts.startAccountFn ?? startAccount)(this.opts.home, accountId);
      } else {
        (this.opts.deleteAccountFn ?? deleteAccount)(this.opts.home, accountId, {
          clearLocalConfig: Boolean(payload.clearLocalConfig),
        });
      }
      await this.updateCommand(cmd.id, { status: "succeeded", progress: `${cmd.type} completed`, result: { accountId } });
      return;
    }

    if (cmd.type === "runner_restart") {
      await this.reportMaintenance(cmd.id, "Restarting personal runner...");
      if (this.opts.onRestart) await this.opts.onRestart();
      else restartRunnerProcess();
      return;
    }

    if (cmd.type === "runner_update") {
      await this.reportMaintenance(cmd.id, "Downloading the latest runner...", { staging: true });
      const runnerPath = installedRunnerPath(this.opts.home);
      const startedHash = this.startedHash;
      try {
        const res = await checkAndStageRunnerUpdate({
          baseUrl: this.baseUrl,
          runnerPath,
          startedHash,
          strict: true,
          fetchFn: this.fetchFn,
        });
        if (!res.updated) {
          await this.reportMaintenance(cmd.id, "Runner already up to date", { updated: false }, "succeeded");
          return;
        }
        await this.reportMaintenance(cmd.id, "Restarting personal runner...", {
          updated: res.updated, downloaded: res.downloaded, nextHash: res.nextHash ?? startedHash,
        });
      } catch (err) {
        await this.updateCommand(cmd.id, { status: "failed", error: (err as Error).message.slice(0, 300) });
        return;
      }
      if (this.opts.onRestart) await this.opts.onRestart();
      else restartRunnerProcess();
      return;
    }

    if (cmd.type === "workspace_file_read") {
      const filePath = typeof payload.path === "string" ? payload.path : "";
      const repo = typeof payload.repo === "string" ? payload.repo : "";
      try {
        const file = readRemoteFile(filePath, this.opts.home, repo || undefined);
        await this.updateCommand(cmd.id, {
          status: "succeeded",
          progress: file.exists ? "File read" : "File missing",
          result: { ...file },
        });
      } catch (err) {
        await this.updateCommand(cmd.id, { status: "failed", error: (err as Error).message.slice(0, 300) });
      }
      return;
    }

    if (cmd.type === "runner_unbind") {
      await this.updateCommand(cmd.id, { status: "succeeded", progress: "Unbinding personal runner..." });
      clearControlConfig(this.opts.home, this.opts.dataDir);
      await this.stop();
      if (this.opts.onUnbind) await this.opts.onUnbind();
      else stopService(this.opts.home);
      return;
    }

    await this.updateCommand(cmd.id, { status: "failed", error: `Unsupported command "${cmd.type}".` });
  }

  private async handleLoginStart(cmd: RunnerCommandInfo): Promise<void> {
    const payload = cmd.payload ?? {};
    const kind = String(payload.kind ?? "");
    if (!isBuiltInCli(kind)) {
      await this.updateCommand(cmd.id, { status: "failed", error: `Unsupported CLI "${kind}".` });
      return;
    }
    const binary = this.opts.findBinary ? this.opts.findBinary(kind, this.opts.home) : findCli(kind, this.opts.home);
    if (!binary) {
      await this.updateCommand(cmd.id, { status: "failed", error: `CLI "${kind}" is not installed on this machine.` });
      return;
    }

    const label = typeof payload.label === "string" && payload.label.trim() ? payload.label.trim() : undefined;
    const proxy = parseRunnerAccountProxy(payload.proxy);
    const account = createAccount(this.opts.home, {
      kind,
      label,
      enabled: true,
      loginPending: true,
      proxy,
    });

    const isolatedEnv = cliEnvForAccount(account);
    ensureAccountCliDirs(account);
    const fullEnv: NodeJS.ProcessEnv = {
      ...isolatedCliSpawnEnv(kind, this.opts.home, cliEnv(this.opts.home, isolatedEnv)),
      // Prevent headless/remote login from opening a local desktop browser automatically while still printing the OAuth URL.
      ...(process.platform !== "win32" ? { BROWSER: "/usr/bin/true" } : {}),
      NO_BROWSER: "1",
    };
    const loginCmd = officialLoginCommand(kind, this.opts.home);
    const spawnBinary = binary || loginCmd.binary;

    await this.updateCommand(cmd.id, {
      status: "running",
      progress: `Starting official ${kind} login...`,
    });

    const child = this.opts.spawnLogin
      ? this.opts.spawnLogin(spawnBinary, loginCmd.args, fullEnv)
      : spawn(spawnBinary, loginCmd.args, {
          stdio: ["pipe", "pipe", "pipe"],
          env: fullEnv,
          shell: process.platform === "win32",
        });

    let detectedUrl: string | null = null;
    let combinedOut = "";

    const timer = setTimeout(() => {
      try {
        child.kill("SIGTERM");
      } catch {}
    }, 10 * 60_000);
    timer.unref?.();

    const session: ActiveLoginSession = { commandId: cmd.id, kind, account, child, timer, canceled: false };
    this.activeLogins.set(cmd.id, session);

    const handleChunk = (buf: Buffer | string) => {
      const text = String(buf);
      combinedOut += text;
      const safe = redactSecrets(text);
      const url = !detectedUrl ? extractAuthUrl(combinedOut) : null;
      if (url) {
        detectedUrl = url;
        void this.updateCommand(cmd.id, {
          status: "waiting_callback",
          authUrl: url,
          progress: "Open the sign-in link in your browser, then paste the http://localhost callback URL.",
          appendLogs: safe,
        });
      } else if (safe) {
        void this.updateCommand(cmd.id, {
          status: detectedUrl ? "waiting_callback" : "running",
          appendLogs: safe,
        });
      }
    };

    child.stdout?.on("data", handleChunk);
    child.stderr?.on("data", handleChunk);

    const exitResult = await new Promise<{ ok: boolean; code: number | null; error?: string }>((resolve) => {
      child.on("error", (err) => resolve({ ok: false, code: null, error: err.message }));
      child.on("close", (code) => resolve({ ok: code === 0, code }));
    });

    clearTimeout(timer);
    this.activeLogins.delete(cmd.id);

    if (session.canceled) {
      this.cleanupPendingAccount(account);
      return;
    }

    if (!exitResult.ok) {
      this.cleanupPendingAccount(account);
      await this.updateCommand(cmd.id, {
        status: "failed",
        error: exitResult.error ?? `Official ${kind} login exited with code ${exitResult.code ?? "unknown"}.`,
      });
      return;
    }

    await this.completeCliLogin(cmd, account, kind, label, isolatedEnv, fullEnv, payload);
  }

  /**
   * Binds an API key into a new isolated CLI account, then connects it the same way as official login.
   * The key stays on this computer; command logs never include it.
   */
  private async handleLoginKey(cmd: RunnerCommandInfo): Promise<void> {
    const payload = cmd.payload ?? {};
    const kind = String(payload.kind ?? "");
    const apiKey = typeof payload.apiKey === "string" ? payload.apiKey.trim() : "";
    if (!isBuiltInCli(kind) || !cliSupportsKeyLogin(kind)) {
      await this.updateCommand(cmd.id, { status: "failed", error: `CLI "${kind}" does not support API key login.` });
      return;
    }
    const baseUrl = cmd.type === "account_login_gateway" ? gatewayBaseUrl(kind, payload.baseUrl) : null;
    if (cmd.type === "account_login_gateway" && !baseUrl) {
      await this.updateCommand(cmd.id, { status: "failed", error: "Invalid gateway URL or unsupported CLI." });
      return;
    }
    if (apiKey.length < 8) {
      await this.updateCommand(cmd.id, { status: "failed", error: "API key is missing." });
      return;
    }
    const binary = this.opts.findBinary ? this.opts.findBinary(kind, this.opts.home) : findCli(kind, this.opts.home);
    if (!binary) {
      await this.updateCommand(cmd.id, { status: "failed", error: `CLI "${kind}" is not installed on this machine.` });
      return;
    }

    const label = typeof payload.label === "string" && payload.label.trim() ? payload.label.trim() : undefined;
    const claim = await this.request<{ command: RunnerCommandInfo }>(
      `/api/runner/commands/${cmd.id}/update`, { status: "running" }, AbortSignal.timeout(8000),
    );
    if (!claim.ok || !claim.data?.command) throw new Error("Key login was not acknowledged by the server.");
    if (claim.data.command.status !== "running") return;
    const proxy = parseRunnerAccountProxy(payload.proxy);
    const account = createAccount(this.opts.home, {
      kind,
      label,
      enabled: true,
      loginPending: true,
      proxy,
    });
    try {
      ensureAccountCliDirs(account);
      storeAccountApiKey(account.cliConfigDir, apiKey, baseUrl);
      const isolatedEnv = cliEnvForAccount(account);
      const fullEnv: NodeJS.ProcessEnv = isolatedCliSpawnEnv(kind, this.opts.home, cliEnv(this.opts.home, isolatedEnv));

      const logged = await loginAccountWithApiKey(kind, this.opts.home, fullEnv, apiKey, undefined, binary);
      if (!logged.ok) {
        await this.updateCommand(cmd.id, {
          status: "failed",
          error: redactSecrets(logged.error ?? `API key login failed for ${kind}.`).slice(0, 1500),
        });
        return;
      }
      await this.completeCliLogin(cmd, account, kind, label, isolatedEnv, fullEnv, payload);
    } finally {
      this.cleanupPendingAccount(account);
    }
  }

  /** After a CLI is signed in, merge duplicate fingerprints, connect to Nootion, and start the account. */
  private async completeCliLogin(
    cmd: RunnerCommandInfo,
    account: LocalRunnerAccount,
    kind: AgentCliKind,
    label: string | undefined,
    isolatedEnv: Record<string, string>,
    fullEnv: NodeJS.ProcessEnv,
    payload: Record<string, unknown>,
  ): Promise<void> {
    // Finalize account identity, deduplicate if same CLI identity already exists, then auto-connect & start online.
    let summary = accountSummary(kind, this.opts.home, isolatedEnv);
    if (!summary && kind === "antigravity" && !this.opts.spawnLogin) {
      summary = probeAntigravityAccount(this.opts.home, account.cliConfigDir, fullEnv);
    }

    const existingDup = summary
      ? listAccounts(this.opts.home).find(
          (a) =>
            a.accountId !== account.accountId &&
            a.kind === kind &&
            ((summary.fingerprint && a.fingerprint === summary.fingerprint) ||
              (cmd.type !== "account_login_gateway" && cmd.type !== "account_login_key" &&
                summary.label && a.maskedHandle && a.maskedHandle.toLowerCase() === summary.label.toLowerCase())),
        )
      : undefined;

    let finalAccount = account;
    if (existingDup) {
      try {
        fs.mkdirSync(existingDup.cliConfigDir, { recursive: true, mode: 0o700 });
        fs.cpSync(account.cliConfigDir, existingDup.cliConfigDir, {
          recursive: true,
          force: true,
          filter: (src) => {
            const rel = path.relative(account.cliConfigDir, src);
            return rel !== ".ssh" && !rel.startsWith(`.ssh${path.sep}`) && rel !== "Library" && !rel.startsWith(`Library${path.sep}`);
          },
        });
      } catch {}
      finalAccount = updateAccount(this.opts.home, existingDup.accountId, {
        enabled: true,
        proxy: account.proxy ?? existingDup.proxy ?? null,
        ...(summary ? { maskedHandle: summary.label, fingerprint: summary.fingerprint } : {}),
      });
      this.cleanupPendingAccount(account);
    } else {
      const autoLabel =
        !label && summary?.label ? summary.label.replace(/^[^·]+·\s*/, "").trim() || account.label : undefined;
      finalAccount = updateAccount(this.opts.home, account.accountId, {
        loginPending: false,
        proxy: account.proxy ?? parseRunnerAccountProxy(payload.proxy),
        ...(autoLabel ? { label: autoLabel } : {}),
        ...(summary ? { maskedHandle: summary.label, fingerprint: summary.fingerprint } : {}),
      });
    }

    // Auto-connect account to Nootion using the personal runner control channel (no extra pairing code required).
    const previousTokens = savedConnections(this.opts.home, finalAccount.dataDir)
      .filter((c) => c.kind === kind && c.baseUrl === this.baseUrl)
      .map((c) => c.token);
    const connectRes = await this.request<{
      baseUrl: string;
      token: string;
      agent: AgentPairResponse["agents"][number]["agent"];
      spaces: { id: string; name: string }[];
    }>("/api/runner/accounts/connect", {
      kind,
      accountId: finalAccount.accountId,
      label: finalAccount.label,
      environment: "isolated",
      ...(finalAccount.fingerprint ? { fingerprint: finalAccount.fingerprint } : {}),
      ...(finalAccount.maskedHandle ? { maskedHandle: finalAccount.maskedHandle } : {}),
      previousTokens,
      loginCommandId: cmd.id,
      ...(Array.isArray(payload.spaceIds) ? { spaceIds: payload.spaceIds } : {}),
      ...(typeof payload.newSpaces === "boolean" ? { newSpaces: payload.newSpaces } : {}),
    });

    if (!connectRes.ok || !connectRes.data?.token) {
      await this.updateCommand(cmd.id, {
        status: "failed",
        error: `CLI signed in locally, but connecting to Nootion failed (HTTP ${connectRes.status}).`,
      });
      return;
    }

    const { token, agent, spaces, baseUrl } = connectRes.data;
    writePrivateAtomic(
      path.join(finalAccount.dataDir, "agents.json"),
      `${JSON.stringify(
        {
          connections: [
            {
              baseUrl,
              spaces,
              kind: agent.kind,
              name: agent.name,
              token,
              ownerUserId: agent.ownerUserId,
              ownerName: agent.ownerName,
              profileId: finalAccount.serviceId,
            },
          ],
        },
        null,
        2,
      )}\n`,
    );
    writeUserMcpConfig(finalAccount.dataDir, kind, baseUrl, token);
    finalAccount = updateAccount(this.opts.home, finalAccount.accountId, {
      baseUrl,
      agentId: agent.id,
      ownerUserId: agent.ownerUserId,
      ownerName: agent.ownerName,
    });

    await this.finishConnectedAccount(cmd.id, finalAccount, {
      baseUrl,
      token,
      agentId: agent.id,
      successProgress: `Connected ${finalAccount.label}`,
    });
  }

  /** Starts a newly connected account and reports honest status (never swallows startup failure as online/succeeded). */
  private async finishConnectedAccount(
    cmdId: string,
    account: LocalRunnerAccount,
    opts: { baseUrl: string; token: string; agentId: string; environment?: "host"; successProgress: string },
  ): Promise<void> {
    let startError: string | null = null;
    try {
      (this.opts.startAccountFn ?? startAccount)(this.opts.home, account.accountId, { requireConnected: true });
    } catch (err) {
      startError = redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 400) || "Failed to start local account service.";
    }

    if (startError) {
      const kept = updateAccount(this.opts.home, account.accountId, { enabled: false });
      await syncLocalAccounts(this.opts.home, {
        baseUrl: opts.baseUrl,
        token: opts.token,
        fetchFn: this.fetchFn,
        reconcile: false,
        isRunning: () => false,
      }).catch(() => {});
      await this.updateCommand(cmdId, {
        status: "failed",
        progress: `Connected ${kept.label}, but failed to start`,
        error: `Connected ${kept.label}, but failed to start: ${startError}`,
        result: {
          connected: true,
          startFailed: true,
          startError,
          accountId: kept.accountId,
          label: kept.label,
          ...(opts.environment ? { environment: opts.environment } : {}),
          maskedHandle: kept.maskedHandle ?? null,
          agentId: opts.agentId,
        },
      });
      return;
    }

    await syncLocalAccounts(this.opts.home, {
      baseUrl: opts.baseUrl,
      token: opts.token,
      fetchFn: this.fetchFn,
      reconcile: false,
    }).catch(() => {});

    await this.updateCommand(cmdId, {
      status: "succeeded",
      progress: opts.successProgress,
      result: {
        accountId: account.accountId,
        label: account.label,
        ...(opts.environment ? { environment: opts.environment } : {}),
        maskedHandle: account.maskedHandle ?? null,
        agentId: opts.agentId,
      },
    });
  }

  /** Explicitly connects an existing local terminal CLI login as a host-environment account (credentials stay on disk, never uploaded). */
  private async handleHostAccountAdopt(cmd: RunnerCommandInfo): Promise<void> {
    const payload = cmd.payload ?? {};
    const kind = String(payload.kind ?? "");
    if (!isBuiltInCli(kind)) {
      await this.updateCommand(cmd.id, { status: "failed", error: `Unsupported CLI "${kind}".` });
      return;
    }
    const binary = this.opts.findBinary ? this.opts.findBinary(kind, this.opts.home) : findCli(kind, this.opts.home);
    if (!binary) {
      await this.updateCommand(cmd.id, { status: "failed", error: `CLI "${kind}" is not installed on this machine.` });
      return;
    }
    await this.updateCommand(cmd.id, { status: "running", progress: `Checking existing terminal login for ${kind}...` });

    const hostEnv = cliEnv(this.opts.home);
    let summary = this.opts.detectHostAccount
      ? this.opts.detectHostAccount(kind, this.opts.home)
      : accountSummary(kind, this.opts.home, hostEnv);
    if (!summary && kind === "antigravity" && !this.opts.detectHostAccount) {
      summary = probeAntigravityAccount(this.opts.home, this.opts.home, hostEnv);
    }
    if (!summary?.fingerprint) {
      await this.updateCommand(cmd.id, {
        status: "failed",
        error: `No active terminal login found for "${kind}". Sign in via the web Login flow instead.`,
      });
      return;
    }
    if (typeof payload.fingerprint === "string" && payload.fingerprint.trim() && payload.fingerprint.trim() !== summary.fingerprint) {
      await this.updateCommand(cmd.id, {
        status: "failed",
        error: `Local terminal account for "${kind}" changed since last scan; re-scan and retry.`,
      });
      return;
    }

    const existing = listAccounts(this.opts.home).find(
      (a) =>
        a.kind === kind &&
        ((a.fingerprint && a.fingerprint === summary!.fingerprint) ||
          (a.maskedHandle && a.maskedHandle.toLowerCase() === summary!.label.toLowerCase())),
    );
    const requestedLabel = typeof payload.label === "string" && payload.label.trim() ? payload.label.trim() : undefined;
    const autoLabel = summary.label.replace(/^[^·]+·\s*/, "").trim() || `${kind}-host`;

    let finalAccount = existing
      ? updateAccount(this.opts.home, existing.accountId, {
          enabled: true,
          maskedHandle: summary.label,
          fingerprint: summary.fingerprint,
          ...(requestedLabel ? { label: requestedLabel } : {}),
        })
      : createAccount(this.opts.home, {
          kind,
          label: requestedLabel ?? autoLabel,
          environment: "host",
          enabled: true,
        });
    finalAccount = updateAccount(this.opts.home, finalAccount.accountId, {
      maskedHandle: summary.label,
      fingerprint: summary.fingerprint,
    });

    const previousTokens = savedConnections(this.opts.home, finalAccount.dataDir)
      .filter((c) => c.kind === kind && c.baseUrl === this.baseUrl)
      .map((c) => c.token);

    const connectRes = await this.request<{
      baseUrl: string;
      token: string;
      agent: AgentPairResponse["agents"][number]["agent"];
      spaces: { id: string; name: string }[];
    }>("/api/runner/accounts/connect", {
      kind,
      accountId: finalAccount.accountId,
      label: finalAccount.label,
      environment: "host",
      fingerprint: summary.fingerprint,
      maskedHandle: summary.label,
      previousTokens,
      ...(Array.isArray(payload.spaceIds) ? { spaceIds: payload.spaceIds } : {}),
      ...(typeof payload.newSpaces === "boolean" ? { newSpaces: payload.newSpaces } : {}),
    });

    if (!connectRes.ok || !connectRes.data?.token) {
      await this.updateCommand(cmd.id, {
        status: "failed",
        error: `Failed to connect local ${kind} account to Nootion (HTTP ${connectRes.status}).`,
      });
      return;
    }

    const { token, agent, spaces, baseUrl } = connectRes.data;
    writePrivateAtomic(
      path.join(finalAccount.dataDir, "agents.json"),
      `${JSON.stringify(
        {
          connections: [
            {
              baseUrl,
              spaces,
              kind: agent.kind,
              name: agent.name,
              token,
              ownerUserId: agent.ownerUserId,
              ownerName: agent.ownerName,
              profileId: finalAccount.serviceId,
            },
          ],
        },
        null,
        2,
      )}\n`,
    );
    writeUserMcpConfig(finalAccount.dataDir, kind, baseUrl, token);
    finalAccount = updateAccount(this.opts.home, finalAccount.accountId, {
      baseUrl,
      agentId: agent.id,
      ownerUserId: agent.ownerUserId,
      ownerName: agent.ownerName,
    });

    await this.finishConnectedAccount(cmd.id, finalAccount, {
      baseUrl,
      token,
      agentId: agent.id,
      environment: "host",
      successProgress: `Connected local account ${finalAccount.label}`,
    });
  }

  private cleanupPendingAccount(account: LocalRunnerAccount): void {
    const existing = getAccount(this.opts.home, account.accountId);
    if (existing) return;
    // Remove only unconfirmed pending reservation directly from accounts.json.
    const file = path.join(defaultDataDir(this.opts.home), "accounts.json");
    try {
      const reg = JSON.parse(fs.readFileSync(file, "utf8")) as { version?: number; accounts?: Record<string, LocalRunnerAccount> };
      const pending = reg.accounts?.[account.accountId];
      if (pending?.loginPending && pending.createdAt === account.createdAt) {
        delete reg.accounts![account.accountId];
        writePrivateAtomic(file, `${JSON.stringify({ version: 1, accounts: reg.accounts }, null, 2)}\n`);
        fs.rmSync(account.dataDir, { recursive: true, force: true });
      }
    } catch {
      // Best-effort cleanup.
    }
  }
}
