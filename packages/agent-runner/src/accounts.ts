import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import {
  gatewayBaseUrl,
  parseLoopbackCallbackUrl,
  parseRunnerAccountProxy,
  runnerAccountProxyEnv,
  type AgentCliAccount,
  type AgentKind,
  type AgentPlan,
  type RunnerAccountDesiredAction,
  type RunnerAccountProxyConfig,
  type RunnerAccountState,
  type RunnerAccountSyncInput,
} from "@nootion/shared";
export { parseLoopbackCallbackUrl };
import { accountSummary, maskAccountHandle, maskApiKey } from "./account.js";
import { cliEnv, findCli, isolatedCliSpawnEnv } from "./clis.js";
import { savedConnections } from "./connect.js";
import { readInstanceLock } from "./lock.js";
import { defaultDataDir } from "./profile.js";
import { installService, runningInBackground, stopService, type Kept, type ServiceProfile } from "./service.js";
import { detectGuiSession, type GuiSessionCheck } from "./session.js";

/** A locally managed CLI/runner account with isolated config, identity, runner instance, and persisted enabled state. */
export interface LocalRunnerAccount {
  accountId: string;
  label: string;
  kind: AgentKind;
  /** "isolated" (default web OAuth login in cli-home) or "host" (explicitly adopted host terminal login; credentials never uploaded or copied). */
  environment?: "isolated" | "host";
  enabled: boolean;
  /** Isolated runner state directory (agents.json, projects.json, runner.lock, runner.pid, runner.log, .sessions.json, mcp/). */
  dataDir: string;
  /** Isolated CLI configuration & official login session directory (credentials managed strictly by each official CLI). */
  cliConfigDir: string;
  /** Default workspace directory for tasks without an explicit repo; never deleted by default when removing an account. */
  defaultRepoDir: string;
  /** OS background service identifier suffix (`acct-<accountId>`). */
  serviceId: string;
  baseUrl?: string;
  /** Persisted Nootion agent ID so restart restores the same identity without re-registering duplicates. */
  agentId?: string;
  ownerUserId?: string;
  ownerName?: string;
  /** Sanitized non-secret account handle (e.g. "ca***s@gmail.com"). */
  maskedHandle?: string;
  /** Non-secret hash fingerprint of the signed-in CLI account. */
  fingerprint?: string;
  createdAt: string;
  updatedAt: string;
  loginPending?: boolean;
  lastStartedAt?: string;
  lastStoppedAt?: string;
  /** Optional outbound proxy for this account's CLI, login, and quota probes. Password stays on this computer. */
  proxy?: RunnerAccountProxyConfig | null;
}

interface AccountRegistryFile {
  version: 1;
  accounts: Record<string, LocalRunnerAccount>;
}

const slugify = (text: string): string =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 36)
    .replace(/-+$/, "") || "account";

export const accountsRegistryPath = (home = os.homedir()) => path.join(defaultDataDir(home), "accounts.json");

function writePrivateAtomic(file: string, content: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  fs.writeFileSync(tmp, content, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function readRegistry(home: string): AccountRegistryFile {
  try {
    const raw = JSON.parse(fs.readFileSync(accountsRegistryPath(home), "utf8")) as Partial<AccountRegistryFile>;
    return {
      version: 1,
      accounts: raw.accounts && typeof raw.accounts === "object" ? raw.accounts : {},
    };
  } catch {
    return { version: 1, accounts: {} };
  }
}

function writeRegistry(home: string, registry: AccountRegistryFile): void {
  writePrivateAtomic(accountsRegistryPath(home), `${JSON.stringify(registry, null, 2)}\n`);
}

export function accountIdFor(kind: AgentKind, labelOrSlug?: string): string {
  const base = labelOrSlug?.trim() ? slugify(labelOrSlug) : slugify(kind);
  return base.startsWith(`${slugify(kind)}-`) || base === slugify(kind) ? base : `${slugify(kind)}-${base}`;
}

export function listAccounts(home = os.homedir()): LocalRunnerAccount[] {
  return Object.values(readRegistry(home).accounts).filter((a) => !a.loginPending).sort((a, b) => a.accountId.localeCompare(b.accountId));
}

export function getAccount(home: string, query: string): LocalRunnerAccount | null {
  const needle = query.trim().toLowerCase();
  if (!needle) return null;
  const all = listAccounts(home);
  return (
    all.find((a) => a.accountId.toLowerCase() === needle) ??
    all.find((a) => a.label.toLowerCase() === needle) ??
    null
  );
}

/**
 * Isolated CLI environment variables for a managed runner account.
 * Keeps each account's CLI auth session, settings, and quota logs separated without polluting other accounts or global defaults.
 */
export function cliEnvForAccount(account: Pick<LocalRunnerAccount, "accountId" | "kind" | "dataDir" | "cliConfigDir" | "environment" | "proxy">): Record<string, string> {
  const env: Record<string, string> = {
    NOOTION_ACCOUNT_ID: account.accountId,
    NOOTION_DATA_DIR: account.dataDir,
    ...runnerAccountProxyEnv(account.proxy),
  };
  // Explicitly adopted host accounts use the local machine's native CLI credentials without copying or uploading them.
  if (account.environment === "host") return env;
  env.NOOTION_CLI_CONFIG_DIR = account.cliConfigDir;
  if (account.kind === "claude-code") {
    env.CLAUDE_CONFIG_DIR = path.join(account.cliConfigDir, ".claude");
  } else if (account.kind === "codex") {
    env.CODEX_HOME = path.join(account.cliConfigDir, ".codex");
  } else if (account.kind === "gemini-cli" || account.kind === "antigravity") {
    env.XDG_CONFIG_HOME = path.join(account.cliConfigDir, ".config");
    env.XDG_DATA_HOME = path.join(account.cliConfigDir, ".local", "share");
    env.XDG_CACHE_HOME = path.join(account.cliConfigDir, ".cache");
    // Gemini CLI resolves `$GEMINI_CLI_HOME/.gemini`, so GEMINI_CLI_HOME must be the simulated home dir, not `.gemini`.
    env.GEMINI_CLI_HOME = account.cliConfigDir;
  } else if (account.kind === "copilot") {
    env.COPILOT_HOME = path.join(account.cliConfigDir, ".copilot");
    env.XDG_CONFIG_HOME = path.join(account.cliConfigDir, ".config");
    env.XDG_DATA_HOME = path.join(account.cliConfigDir, ".local", "share");
  } else {
    env.XDG_CONFIG_HOME = path.join(account.cliConfigDir, ".config");
    env.XDG_DATA_HOME = path.join(account.cliConfigDir, ".local", "share");
    env.XDG_CACHE_HOME = path.join(account.cliConfigDir, ".cache");
    env.XDG_STATE_HOME = path.join(account.cliConfigDir, ".local", "state");
  }
  const apiKey = readAccountApiKey(account.cliConfigDir);
  if (apiKey) {
    Object.assign(env, apiKeyEnv(account.kind, apiKey));
    const file = path.join(account.cliConfigDir, ".nootion-api-base");
    // A key bound without a URL must not inherit a relay from the host shell.
    if (account.kind === "codex") env.OPENAI_BASE_URL = "https://api.openai.com/v1";
    if (account.kind === "claude-code") env.ANTHROPIC_BASE_URL = "https://api.anthropic.com";
    if (account.kind === "gemini-cli") env.GOOGLE_GEMINI_BASE_URL = "https://generativelanguage.googleapis.com";
    if (fs.existsSync(file)) {
      const base = gatewayBaseUrl(account.kind, fs.readFileSync(file, "utf8").trim());
      if (!base) throw new Error("Invalid account gateway URL.");
      if (account.kind === "codex") env.OPENAI_BASE_URL = base;
      if (account.kind === "claude-code") env.ANTHROPIC_BASE_URL = base;
      if (account.kind === "gemini-cli") env.GOOGLE_GEMINI_BASE_URL = base;
    }
  }
  return env;
}

/** File that holds a bound API key for one isolated CLI home. Mode 0600; never copied into Nootion. */
export const accountApiKeyPath = (cliConfigDir: string) => path.join(cliConfigDir, ".nootion-api-key");

/** Reads the bound API key, or null when this account uses the official login. */
export function readAccountApiKey(cliConfigDir: string): string | null {
  try {
    const text = fs.readFileSync(accountApiKeyPath(cliConfigDir), "utf8").trim();
    return text || null;
  } catch {
    return null;
  }
}

/**
 * Writes a bound API key into the isolated CLI home.
 * @param cliConfigDir Isolated CLI configuration directory.
 * @param apiKey Secret pasted by the person; stored only on this computer.
 */
export function storeAccountApiKey(cliConfigDir: string, apiKey: string, baseUrl?: string | null): void {
  const file = path.join(cliConfigDir, ".nootion-api-base");
  if (baseUrl) writePrivateAtomic(file, baseUrl);
  else fs.rmSync(file, { force: true });
  writePrivateAtomic(accountApiKeyPath(cliConfigDir), `${apiKey.trim()}\n`);
}

/**
 * Environment variables each CLI reads for API-key authentication.
 * @param kind CLI that will read the key.
 * @param apiKey Secret pasted by the person.
 */
export function apiKeyEnv(kind: AgentKind, apiKey: string): Record<string, string> {
  if (kind === "codex") return { OPENAI_API_KEY: apiKey };
  if (kind === "claude-code") return { ANTHROPIC_API_KEY: apiKey };
  if (kind === "grok-build") {
    return /^(?:xai-|sk-)/i.test(apiKey)
      ? { XAI_API_KEY: apiKey, GROK_CODE_XAI_API_KEY: apiKey }
      : { CURSOR_API_KEY: apiKey };
  }
  if (kind === "gemini-cli" || kind === "antigravity") return { GEMINI_API_KEY: apiKey };
  return {};
}

/**
 * Writes the non-secret CLI settings that make a pasted key take effect.
 * The key itself stays in `.nootion-api-key` and in the process environment.
 * @param kind CLI being signed in.
 * @param env Isolated spawn environment, including HOME / config dirs.
 */
export function prepareApiKeyLogin(kind: AgentKind, env: NodeJS.ProcessEnv): void {
  const home = env.NOOTION_CLI_CONFIG_DIR || env.HOME;
  if (!home) return;
  if (kind === "grok-build") {
    const file = path.join(home, ".grok", "config.toml");
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const prev = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
    if (!/preferred_method\s*=\s*"api_key"/.test(prev)) {
      const next = `${prev.trim()}${prev.trim() ? "\n\n" : ""}[auth]\npreferred_method = "api_key"\n`;
      writePrivateAtomic(file, next);
    }
    return;
  }
  if (kind === "antigravity") {
    mergeJsonFile(path.join(home, ".gemini", "antigravity-cli", "settings.json"), { modelProvider: "gemini" });
    return;
  }
  if (kind === "gemini-cli") {
    const geminiHome = env.GEMINI_CLI_HOME || home;
    mergeJsonFile(path.join(geminiHome, ".gemini", "settings.json"), { security: { auth: { selectedType: "gemini-api-key" } } });
  }
}

/**
 * Merges a patch into a JSON settings file, keeping unrelated keys.
 * @param file Settings path.
 * @param patch Keys to write.
 */
function mergeJsonFile(file: string, patch: Record<string, unknown>): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  let current: Record<string, unknown> = {};
  try {
    current = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
  } catch {
    current = {};
  }
  const next = { ...current, ...patch };
  if (patch.security && typeof current.security === "object" && current.security) {
    const prevSecurity = current.security as Record<string, unknown>;
    const patchSecurity = patch.security as Record<string, unknown>;
    next.security = {
      ...prevSecurity,
      ...patchSecurity,
      auth: { ...(typeof prevSecurity.auth === "object" && prevSecurity.auth ? (prevSecurity.auth as object) : {}), ...(typeof patchSecurity.auth === "object" && patchSecurity.auth ? (patchSecurity.auth as object) : {}) },
    };
  }
  writePrivateAtomic(file, `${JSON.stringify(next, null, 2)}\n`);
}

/** Public label for a key-bound account: never includes the key itself. */
export function apiKeyAccountLabel(kind: AgentKind, apiKey: string): string {
  return `${kind} · key · ${maskApiKey(apiKey)}`;
}

/** ServiceProfile for running one isolated account via LaunchAgent / systemd / cron / Windows login. */
export function serviceProfileForAccount(account: LocalRunnerAccount): ServiceProfile {
  return {
    dataDir: account.dataDir,
    serviceId: account.serviceId,
    cliFlag: "--account",
    cliValue: account.accountId,
    env: cliEnvForAccount(account),
  };
}

/** Ensures the isolated CLI config directory and all CLI-specific subdirectories (e.g. `.codex`, `.claude`, `.gemini`, `.copilot`, `.grok`, `.qwen`, `opencode`) exist. */
export function ensureAccountCliDirs(account: Pick<LocalRunnerAccount, "accountId" | "kind" | "dataDir" | "cliConfigDir">): Record<string, string> {
  fs.mkdirSync(account.dataDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(account.cliConfigDir, { recursive: true, mode: 0o700 });
  const env = cliEnvForAccount(account);
  for (const key of ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "COPILOT_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "GEMINI_CLI_HOME"] as const) {
    const dir = env[key];
    if (dir) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  if (account.kind === "gemini-cli" || account.kind === "antigravity") {
    fs.mkdirSync(path.join(account.cliConfigDir, ".gemini"), { recursive: true, mode: 0o700 });
  } else if (account.kind === "grok-build") {
    fs.mkdirSync(path.join(account.cliConfigDir, ".grok"), { recursive: true, mode: 0o700 });
  } else if (account.kind === "qwen-code") {
    fs.mkdirSync(path.join(account.cliConfigDir, ".qwen"), { recursive: true, mode: 0o700 });
  } else if (account.kind === "opencode") {
    fs.mkdirSync(path.join(account.cliConfigDir, ".config", "opencode"), { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(account.cliConfigDir, ".local", "share", "opencode"), { recursive: true, mode: 0o700 });
  }
  return env;
}

/** Creates and persists a new isolated runner account in `~/.nootion/accounts.json`. */
export function createAccount(
  home: string,
  opts: {
    kind: AgentKind;
    accountId?: string;
    label?: string;
    environment?: "isolated" | "host";
    loginPending?: boolean;
    enabled?: boolean;
    baseUrl?: string;
    agentId?: string;
    ownerUserId?: string;
    ownerName?: string;
    proxy?: RunnerAccountProxyConfig | null;
  },
): LocalRunnerAccount {
  const registry = readRegistry(home);
  const rawId = opts.accountId ? slugify(opts.accountId) : accountIdFor(opts.kind, opts.label);
  let accountId = rawId;
  if (registry.accounts[accountId] && !opts.accountId) {
    let n = 2;
    while (registry.accounts[`${rawId}-${n}`]) n += 1;
    accountId = `${rawId}-${n}`;
  }
  const now = new Date().toISOString();
  const existing = registry.accounts[accountId];
  if (existing?.loginPending) throw new Error("Account login already in progress.");
  const environment = opts.environment ?? existing?.environment ?? "isolated";
  const baseDir = path.join(defaultDataDir(home), "accounts", accountId);
  const cliConfigDir = path.join(baseDir, "cli-home");
  const defaultRepoDir = path.join(home, "Nootion", "accounts", accountId);
  const env =
    environment === "host"
      ? (fs.mkdirSync(baseDir, { recursive: true, mode: 0o700 }), cliEnvForAccount({ accountId, kind: opts.kind, dataDir: baseDir, cliConfigDir, environment }))
      : ensureAccountCliDirs({ accountId, kind: opts.kind, dataDir: baseDir, cliConfigDir });
  const summary = accountSummary(opts.kind, home, env);

  const account: LocalRunnerAccount = {
    ...(existing ?? {}),
    ...(opts.loginPending ? { loginPending: true } : {}),
    accountId,
    label: opts.label?.trim() || existing?.label || accountId,
    kind: opts.kind,
    environment,
    enabled: opts.enabled ?? existing?.enabled ?? true,
    dataDir: existing?.dataDir ?? baseDir,
    cliConfigDir: existing?.cliConfigDir ?? cliConfigDir,
    defaultRepoDir: existing?.defaultRepoDir ?? defaultRepoDir,
    serviceId: existing?.serviceId ?? `acct-${accountId}`,
    ...(opts.baseUrl ? { baseUrl: opts.baseUrl } : {}),
    ...(opts.agentId ? { agentId: opts.agentId } : {}),
    ...(opts.ownerUserId ? { ownerUserId: opts.ownerUserId } : {}),
    ...(opts.ownerName ? { ownerName: opts.ownerName } : {}),
    ...(opts.proxy !== undefined ? { proxy: opts.proxy } : existing?.proxy ? { proxy: existing.proxy } : {}),
    ...(summary ? { maskedHandle: summary.label, fingerprint: summary.fingerprint } : {}),
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
  registry.accounts[accountId] = account;
  writeRegistry(home, registry);
  return account;
}

export function updateAccount(
  home: string,
  accountId: string,
  patch: Partial<
    Pick<
      LocalRunnerAccount,
      "loginPending" | "label" | "enabled" | "baseUrl" | "agentId" | "ownerUserId" | "ownerName" | "maskedHandle" | "fingerprint" | "lastStartedAt" | "lastStoppedAt" | "proxy"
    >
  >,
): LocalRunnerAccount {
  const registry = readRegistry(home);
  const current = registry.accounts[accountId];
  if (!current) throw new Error(`Runner account "${accountId}" not found.`);
  const next: LocalRunnerAccount = {
    ...current,
    ...patch,
    updatedAt: new Date().toISOString(),
  };
  registry.accounts[accountId] = next;
  writeRegistry(home, registry);
  return next;
}

/** True when two proxy configs describe the same outbound proxy. */
function sameAccountProxy(a?: RunnerAccountProxyConfig | null, b?: RunnerAccountProxyConfig | null): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return (
    a.protocol === b.protocol &&
    a.host === b.host &&
    a.port === b.port &&
    (a.username ?? "") === (b.username ?? "") &&
    (a.password ?? "") === (b.password ?? "")
  );
}

/**
 * Writes the server's proxy onto a local account. `undefined` leaves the saved proxy alone.
 * @returns whether the saved proxy changed.
 */
export function applyServerAccountProxy(home: string, accountId: string, raw: unknown): boolean {
  if (raw === undefined) return false;
  const account = getAccount(home, accountId);
  if (!account) return false;
  const next =
    raw == null || (typeof raw === "object" && (raw as { protocol?: string }).protocol === "none")
      ? null
      : parseRunnerAccountProxy(raw);
  if (raw != null && typeof raw === "object" && (raw as { protocol?: string }).protocol && (raw as { protocol?: string }).protocol !== "none" && !next) {
    return false;
  }
  if (sameAccountProxy(account.proxy, next)) return false;
  updateAccount(home, account.accountId, { proxy: next });
  return true;
}

/** Official interactive CLI login command for each supported CLI. Never accepts or stores plaintext passwords. */
export function officialLoginCommand(kind: AgentKind, home = os.homedir()): { binary: string; args: string[] } {
  const bin = findCli(kind, home) ?? kind;
  if (kind === "claude-code") return { binary: bin, args: ["auth", "login"] };
  if (kind === "codex") return { binary: bin, args: ["login"] };
  if (kind === "antigravity") return { binary: bin, args: ["--no-server", "login"] };
  if (kind === "gemini-cli") return { binary: bin, args: [] };
  if (kind === "qwen-code") return { binary: bin, args: [] };
  if (kind === "copilot") return { binary: bin, args: ["login"] };
  if (kind === "grok-build") return { binary: bin, args: ["login"] };
  if (kind === "opencode") return { binary: bin, args: ["auth", "login"] };
  return { binary: bin, args: ["login"] };
}

export type LoginRunnerResult = { ok: boolean; status: number | null; error?: string };
export type LoginRunner = (
  binary: string,
  args: string[],
  env: NodeJS.ProcessEnv,
) => LoginRunnerResult | Promise<LoginRunnerResult>;

/**
 * Signs a CLI in with an API key inside its isolated home, then checks that the CLI accepted it.
 * @param kind CLI being signed in.
 * @param home Real user home, used only to find the binary.
 * @param env Isolated spawn environment with the key already set.
 * @param apiKey Secret pasted by the person.
 * @param run Command runner; tests replace it.
 * @param binary CLI path when already resolved.
 */
export async function loginAccountWithApiKey(
  kind: AgentKind,
  home: string,
  env: NodeJS.ProcessEnv,
  apiKey: string,
  run: (binary: string, args: string[], env: NodeJS.ProcessEnv, stdin?: string) => Promise<LoginRunnerResult> = runCliLogin,
  binary?: string | null,
): Promise<LoginRunnerResult> {
  const bin = binary ?? findCli(kind, home);
  if (!bin) return { ok: false, status: null, error: `CLI "${kind}" is not installed on this machine.` };
  prepareApiKeyLogin(kind, env);
  if (kind === "codex" && env.CODEX_HOME && env.OPENAI_BASE_URL && env.OPENAI_BASE_URL !== "https://api.openai.com/v1") {
    const file = path.join(env.CODEX_HOME, "config.toml");
    const prev = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
    writePrivateAtomic(file, `openai_base_url = ${JSON.stringify(env.OPENAI_BASE_URL)}\n${prev.replace(/^openai_base_url *=.*\n?/m, "")}`);
  }
  if (kind === "codex") {
    const base = env.OPENAI_BASE_URL || "https://api.openai.com/v1";
    const gateway = base !== "https://api.openai.com/v1";
    const headers = { Authorization: `Bearer ${apiKey}` };
    let accepted = await checkProviderApiKey(`${base}/models`, headers, gateway ? "Custom gateway" : "OpenAI");
    if (gateway && (accepted.status === 404 || accepted.status === 405)) {
      accepted = await checkGatewayResponses(base, headers);
    }
    if (!accepted.ok) return accepted;
    const logged = await run(bin, ["login", "--with-api-key"], env, apiKey);
    if (!logged.ok) return logged;
    return checkApiKeyLogin(kind, await run(bin, ["login", "status"], env));
  }
  if (kind === "claude-code") {
    const accepted = await checkProviderApiKey(
      `${env.ANTHROPIC_BASE_URL || "https://api.anthropic.com"}/v1/models`,
      { "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
      "Anthropic",
    );
    if (!accepted.ok) return accepted;
    return checkApiKeyLogin(kind, await run(bin, ["auth", "status", "--json"], env));
  }
  if (kind === "grok-build") {
    if (/^(?:xai-|sk-)/i.test(apiKey)) return checkXaiApiKey(apiKey);
    return checkApiKeyLogin(kind, await run(bin, ["whoami"], env));
  }
  if (kind === "antigravity" || kind === "gemini-cli") {
    const accepted = await checkProviderApiKey(`${kind === "gemini-cli" && env.GOOGLE_GEMINI_BASE_URL || "https://generativelanguage.googleapis.com"}/v1beta/models`, { "x-goog-api-key": apiKey }, "Google");
    if (!accepted.ok) return accepted;
    if (kind === "gemini-cli") return { ok: true, status: 0 };
    return checkApiKeyLogin(kind, await run(bin, ["--no-server", "login", "--status"], env));
  }
  return { ok: false, status: null, error: `CLI "${kind}" does not support API key login.` };
}

/** Responses-only gateways may omit /models. Require evidence of auth before accepting a validation error. */
async function checkGatewayResponses(base: string, headers: Record<string, string>): Promise<LoginRunnerResult> {
  const signal = AbortSignal.timeout(15000);
  const probe = async (auth: Record<string, string>) => {
    const response = await fetch(`${base}/responses`, {
      method: "POST", headers: { "Content-Type": "application/json", ...auth },
      body: "{}", redirect: "error", signal,
    });
    await response.body?.cancel();
    return response.status;
  };
  try {
    const anonymous = await probe({});
    if (anonymous === 401 || anonymous === 403) {
      const status = await probe(headers);
      if (status === 400 || status === 422) return { ok: true, status: 0 };
      if (status === 401 || status === 403) return providerFailure("Custom gateway", status);
      return { ok: false, status, error: `Custom gateway: /responses verification inconclusive (HTTP ${status}).` };
    }
    if (anonymous === 404 && base.startsWith("http://")) {
      return { ok: false, status: anonymous, error: "HTTP 404: Check HTTPS, domain and /v1 path. Gateway routes unavailable." };
    }
    return { ok: false, status: anonymous, error: `Custom gateway: /models unavailable and /responses cannot confirm authentication (HTTP ${anonymous}). Check the Base URL including any /v1 prefix.` };
  } catch {
    return { ok: false, status: null, error: "Custom gateway: /responses verification failed. Check the Base URL and connection." };
  }
}

function providerFailure(provider: string, status: number): LoginRunnerResult {
  const reason = status === 401 ? "rejected the API key" : status === 403 ? "denied access" : "model list request failed";
  return { ok: false, status, error: `${provider} ${reason} (HTTP ${status}).` };
}

/**
 * Asks xAI whether this API key is accepted. The key is sent only to xAI and is never logged.
 * @param apiKey xAI API key pasted by the person.
 */
async function checkXaiApiKey(apiKey: string): Promise<LoginRunnerResult> {
  return checkProviderApiKey("https://api.x.ai/v1/models", { Authorization: `Bearer ${apiKey}` }, "xAI");
}

/**
 * Asks the provider whether this API key is accepted. The key is sent only to that provider and is never logged.
 * @param url Provider models endpoint used only to test the key.
 * @param headers Auth headers for that provider.
 * @param provider Name shown when the key is rejected.
 */
async function checkProviderApiKey(url: string, headers: Record<string, string>, provider: string): Promise<LoginRunnerResult> {
  try {
    const res = await fetch(url, { headers, redirect: "error", signal: AbortSignal.timeout(15000) });
    if (res.ok) return { ok: true, status: res.status };
    return providerFailure(provider, res.status);
  } catch (err) {
    return { ok: false, status: null, error: (err as Error).message.slice(0, 1500) };
  }
}

/**
 * Turns a CLI status command into a login result. A dummy or rejected key must fail here.
 * @param kind CLI that was checked.
 * @param result Raw command output. `error` holds combined stdout/stderr even on success.
 */
function checkApiKeyLogin(kind: AgentKind, result: LoginRunnerResult & { output?: string }): LoginRunnerResult {
  const text = `${result.output ?? ""} ${result.error ?? ""}`;
  if (kind === "claude-code") {
    try {
      const parsed = JSON.parse(result.output ?? result.error ?? "") as { loggedIn?: boolean };
      if (result.ok && parsed.loggedIn === true) return { ok: true, status: 0 };
    } catch {
      // Fall through to the shared failure.
    }
  }
  if (kind === "codex" && result.ok && !/not logged in/i.test(text)) return { ok: true, status: result.status };
  if (kind === "grok-build" && result.ok && !/not authenticated|not logged in|not signed in|rejected|incorrect api key|set cursor_api_key/i.test(text)) {
    return { ok: true, status: result.status };
  }
  if (kind === "antigravity" && result.ok && /api key|signed in/i.test(text) && !/not signed in|not logged in|invalid|rejected|incorrect/i.test(text)) {
    return { ok: true, status: result.status ?? 0 };
  }
  if (kind === "gemini-cli" && !/auth|login|api key/i.test(text) && result.ok) return { ok: true, status: result.status };
  return { ok: false, status: result.status, error: (result.error || text || `API key login failed for ${kind}.`).trim().slice(0, 1500) };
}

/**
 * Runs a short CLI login/status command without printing secrets.
 * Keep stdout separate for JSON status commands and bound the combined text used for diagnostics.
 */
function runCliLogin(binary: string, args: string[], env: NodeJS.ProcessEnv, stdin?: string): Promise<LoginRunnerResult & { output?: string }> {
  return new Promise((resolve) => {
    const child = spawn(binary, args, { env, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let stdout = "";
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // The process may already have exited.
      }
      resolve({ ok: false, status: null, error: "CLI login timed out." });
    }, 30_000);
    timer.unref?.();
    child.stderr?.on("data", (buf) => {
      out = (out + String(buf)).slice(0, 400);
    });
    child.stdout?.on("data", (buf) => {
      stdout = (stdout + String(buf)).slice(0, 16_384);
      out = (out + String(buf)).slice(0, 400);
    });
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ ok: false, status: null, error: e.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, status: code, error: out.trim(), output: stdout.trim() });
    });
    child.stdin?.on("error", () => {
      clearTimeout(timer);
      resolve({ ok: false, status: null, error: "CLI closed the login input." });
    });
    if (stdin) child.stdin?.write(`${stdin}\n`);
    child.stdin?.end();
  });
}

const TUI_LOGIN_KINDS = new Set<AgentKind>(["gemini-cli", "qwen-code"]);

/**
 * Replays an OAuth loopback callback URL (copied from another machine's browser) to the local CLI callback server.
 * Automatically retries IPv4 (`127.0.0.1`) and IPv6 (`[::1]`) when the pasted host is `localhost`.
 */
export async function replayLoopbackCallback(
  raw: string,
  fetchFn: typeof fetch = fetch,
): Promise<{ ok: boolean; status?: number; url?: string; error?: string }> {
  const parsed = parseLoopbackCallbackUrl(raw);
  if (!parsed) {
    return { ok: false, error: "Invalid callback URL: must be http://localhost:<port>/... or http://127.0.0.1:<port>/..." };
  }
  const candidates: string[] = [parsed.toString()];
  if (parsed.hostname.toLowerCase() === "localhost") {
    const v4 = new URL(parsed.toString());
    v4.hostname = "127.0.0.1";
    const v6 = new URL(parsed.toString());
    v6.hostname = "[::1]";
    candidates.push(v4.toString(), v6.toString());
  }
  let lastError = "Connection failed";
  for (const target of candidates) {
    try {
      let currentUrl = target;
      let res = await fetchFn(currentUrl, {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
      });
      // Follow loopback-only 3xx redirects (e.g. Codex redirects /auth/callback -> /success and waits for /success before exiting).
      for (let hops = 0; hops < 5 && res.status >= 300 && res.status < 400; hops += 1) {
        const location = res.headers?.get?.("location");
        if (!location) break;
        let resolved: string;
        try {
          resolved = new URL(location, currentUrl).toString();
        } catch {
          break;
        }
        const nextParsed = parseLoopbackCallbackUrl(resolved);
        if (!nextParsed) break;
        currentUrl = nextParsed.toString();
        if (nextParsed.hostname.toLowerCase() === "localhost") {
          const currentHost = new URL(target).hostname;
          if (currentHost !== "localhost") {
            const rewritten = new URL(currentUrl);
            rewritten.hostname = currentHost;
            currentUrl = rewritten.toString();
          }
        }
        res = await fetchFn(currentUrl, {
          method: "GET",
          redirect: "manual",
          signal: AbortSignal.timeout(10_000),
        });
      }
      return { ok: true, status: res.status, url: currentUrl };
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }
  return { ok: false, error: lastError };
}

function createInteractiveLoginRunner(kind: AgentKind): LoginRunner {
  return (binary, args, env) => {
    if (TUI_LOGIN_KINDS.has(kind)) {
      const res = spawnSync(binary, args, { stdio: "inherit", env, shell: process.platform === "win32" });
      return { ok: res.status === 0, status: res.status, error: res.error?.message };
    }
    return new Promise<LoginRunnerResult>((resolve) => {
      console.error(
        "提示：如需在别的电脑/浏览器完成登录，请复制上方登录链接打开；完成后把浏览器地址栏的 http://localhost:... 回调链接粘贴回此处并按回车即可。",
      );
      const child = spawn(binary, args, {
        stdio: ["pipe", "inherit", "inherit"],
        env,
        shell: process.platform === "win32",
      });
      let rl: readline.Interface | null = null;
      const onSigInt = () => child.kill("SIGINT");
      const onSigTerm = () => child.kill("SIGTERM");
      process.on("SIGINT", onSigInt);
      process.on("SIGTERM", onSigTerm);

      const cleanup = () => {
        process.off("SIGINT", onSigInt);
        process.off("SIGTERM", onSigTerm);
        if (rl) {
          rl.close();
          rl = null;
        }
        try {
          child.stdin?.end();
        } catch {}
      };

      if (process.stdin && !process.stdin.destroyed) {
        rl = readline.createInterface({ input: process.stdin, terminal: false });
        rl.on("line", (line) => {
          if (parseLoopbackCallbackUrl(line)) {
            void replayLoopbackCallback(line).then((r) => {
              if (r.ok) {
                console.error(`✓ 已将回调转发到本机登录服务（HTTP ${r.status}），等待 CLI 完成登录...`);
              } else {
                console.error(`✗ 本机回调转发失败：${r.error}（请确认登录窗口尚未关闭或链接未过期）`);
              }
            });
            return;
          }
          try {
            if (child.stdin?.writable) child.stdin.write(`${line}\n`);
          } catch {}
        });
      }

      child.on("error", (err) => {
        cleanup();
        resolve({ ok: false, status: null, error: err.message });
      });
      child.on("close", (code) => {
        cleanup();
        resolve({ ok: code === 0, status: code });
      });
    });
  };
}

/** Parses `Signed in as <email> (...)` from `agy --no-server login --status` and caches non-secret fingerprint/maskedHandle. */
export function probeAntigravityAccount(home: string, cliConfigDir: string, spawnEnv: NodeJS.ProcessEnv): AgentCliAccount | null {
  const bin = findCli("antigravity", home);
  if (!bin) return null;
  try {
    const res = spawnSync(bin, ["--no-server", "login", "--status"], {
      env: spawnEnv,
      encoding: "utf8",
      timeout: 5000,
      shell: process.platform === "win32",
    });
    const out = `${res.stdout ?? ""}\n${res.stderr ?? ""}`;
    const match = out.match(/Signed in as\s+([^\s(]+)/i);
    if (!match?.[1]) return null;
    const raw = match[1].trim();
    const fingerprint = createHash("sha256").update(`antigravity:${raw.toLowerCase()}`).digest("hex").slice(0, 16);
    const label = `antigravity · ${maskAccountHandle(raw)}`.slice(0, 120);
    writePrivateAtomic(path.join(cliConfigDir, ".nootion-account.json"), `${JSON.stringify({ fingerprint, label })}\n`);
    return { fingerprint, label };
  } catch {
    return null;
  }
}

/**
 * Runs the CLI's official interactive login flow inside the account's isolated `cliConfigDir`.
 * Plaintext passwords are never requested, echoed, or persisted by Nootion; credentials stay in the CLI's own secure store/session.
 * Reuses an existing account with the same accountId / derived kind+label, and deduplicates if the signed-in
 * fingerprint or masked handle matches another existing account of the same CLI.
 */
export async function loginAccount(
  home: string,
  opts: {
    kind: AgentKind;
    accountId?: string;
    label?: string;
    runLogin?: LoginRunner;
  },
): Promise<{ account: LocalRunnerAccount; loginOk: boolean; status: number | null; error?: string; deduplicated?: boolean }> {
  const hasExplicitTarget = Boolean(opts.accountId?.trim() || opts.label?.trim());
  const derivedId = accountIdFor(opts.kind, opts.label);
  const existing = hasExplicitTarget
    ? ((opts.accountId ? getAccount(home, opts.accountId) : null) ??
        (!opts.accountId ? listAccounts(home).find((a) => a.kind === opts.kind && a.accountId === derivedId) : null) ??
        null)
    : null;
  const wasCreated = !existing;
  const account =
    existing ??
    createAccount(home, {
      kind: opts.kind,
      accountId: opts.accountId,
      label: opts.label,
      enabled: true,
      loginPending: true,
    });
  let result: LoginRunnerResult | undefined;
  const isolatedEnv = cliEnvForAccount(account);
  let fullEnv: NodeJS.ProcessEnv;
  try {
    const cmd = officialLoginCommand(account.kind, home);
    ensureAccountCliDirs(account);
    fullEnv = isolatedCliSpawnEnv(account.kind, home, cliEnv(home, isolatedEnv));
    result = await (opts.runLogin ?? createInteractiveLoginRunner(account.kind))(cmd.binary, cmd.args, fullEnv);
    if (!result.ok) return { account, loginOk: false, status: result.status, error: result.error };
  } finally {
    // Release only our reservation. A failed retry must never remove an existing login or workspace.
    if (wasCreated && !result?.ok) {
      const registry = readRegistry(home);
      const pending = registry.accounts[account.accountId];
      if (pending?.loginPending && pending.createdAt === account.createdAt) {
        delete registry.accounts[account.accountId];
        writeRegistry(home, registry);
      }
    }
  }
  let summary = accountSummary(account.kind, home, isolatedEnv);
  if (!summary && result.ok && account.kind === "antigravity" && !opts.runLogin) {
    summary = probeAntigravityAccount(home, account.cliConfigDir, fullEnv);
  }

  // If the signed-in identity matches another existing account of the same CLI, merge into it instead of keeping duplicates.
  if (summary && wasCreated) {
    const duplicate = listAccounts(home).find(
      (a) =>
        a.accountId !== account.accountId &&
        a.kind === account.kind &&
        ((summary.fingerprint && a.fingerprint === summary.fingerprint) ||
          (summary.label && a.maskedHandle && a.maskedHandle.toLowerCase() === summary.label.toLowerCase())),
    );
    if (duplicate) {
      if (fs.existsSync(account.cliConfigDir)) {
        fs.mkdirSync(duplicate.cliConfigDir, { recursive: true, mode: 0o700 });
        try {
          fs.cpSync(account.cliConfigDir, duplicate.cliConfigDir, {
            recursive: true,
            force: true,
            filter: (src) => {
              const rel = path.relative(account.cliConfigDir, src);
              return rel !== ".ssh" && !rel.startsWith(`.ssh${path.sep}`) && rel !== "Library" && !rel.startsWith(`Library${path.sep}`);
            },
          });
        } catch {
          // Best-effort credential merge.
        }
      }
      const merged = updateAccount(home, duplicate.accountId, {
        enabled: true,
        maskedHandle: summary.label,
        fingerprint: summary.fingerprint,
      });
      const registry = readRegistry(home);
      delete registry.accounts[account.accountId];
      writeRegistry(home, registry);
      fs.rmSync(account.dataDir, { recursive: true, force: true });
      return { account: merged, loginOk: result.ok, status: result.status, error: result.error, deduplicated: true };
    }
  }

  const autoLabel =
    !opts.label?.trim() && wasCreated && summary?.label
      ? summary.label.replace(/^[^·]+·\s*/, "").trim() || account.label
      : undefined;
  const updated = updateAccount(home, account.accountId, {
    loginPending: false,
    ...(autoLabel ? { label: autoLabel } : {}),
    ...(summary ? { maskedHandle: summary.label, fingerprint: summary.fingerprint } : {}),
  });
  return { account: updated, loginOk: result.ok, status: result.status, error: result.error };
}

/** Enables and starts a single account's isolated runner service without affecting other accounts. */
export function startAccount(
  home: string,
  query: string,
  opts?: {
    install?: (home: string, profile: ServiceProfile) => Kept;
    requireConnected?: boolean;
  },
): { account: LocalRunnerAccount; kept: Kept } {
  const found = getAccount(home, query);
  if (!found) throw new Error(`Runner account "${query}" not found.`);
  if (opts?.requireConnected && savedConnections(home, found.dataDir).length === 0) {
    throw new Error(
      `Account "${found.accountId}" is not connected to Nootion yet (no agents.json). Run \`accounts connect ${found.accountId} --url <url> --code <code>\` first.`,
    );
  }
  const kept = (opts?.install ?? installService)(home, serviceProfileForAccount(found));
  const account = updateAccount(home, found.accountId, {
    enabled: true,
    lastStartedAt: new Date().toISOString(),
  });
  return { account, kept };
}

/** Disables and stops a single account's isolated runner service without affecting other accounts. */
export function stopAccount(
  home: string,
  query: string,
  opts?: {
    stop?: (home: string, profile: ServiceProfile) => void;
  },
): LocalRunnerAccount {
  const found = getAccount(home, query);
  if (!found) throw new Error(`Runner account "${query}" not found.`);
  (opts?.stop ?? stopService)(home, serviceProfileForAccount(found));
  return updateAccount(home, found.accountId, {
    enabled: false,
    lastStoppedAt: new Date().toISOString(),
  });
}

/**
 * Deletes an account from the local registry:
 * 1. Always stops that account's runner first.
 * 2. Removes only that account's registry entry (other accounts remain untouched).
 * 3. Clears local config/data directory ONLY when `clearLocalConfig` is explicitly true.
 * 4. Never deletes workspace/repository files unless `clearWorkspace` is explicitly true (defaults to false).
 */
export function deleteAccount(
  home: string,
  query: string,
  opts?: {
    clearLocalConfig?: boolean;
    clearWorkspace?: boolean;
    stop?: (home: string, profile: ServiceProfile) => void;
  },
): {
  deleted: true;
  account: LocalRunnerAccount;
  clearedLocalConfig: boolean;
  clearedWorkspace: boolean;
} {
  const found = getAccount(home, query);
  if (!found) throw new Error(`Runner account "${query}" not found.`);
  // 1. Always stop the runner before removing.
  (opts?.stop ?? stopService)(home, serviceProfileForAccount(found));

  // 2. Remove from registry without touching other accounts.
  const registry = readRegistry(home);
  delete registry.accounts[found.accountId];
  writeRegistry(home, registry);

  // 3. Only clear local config when explicitly requested by the user (and never delete host CLI credentials).
  let clearedLocalConfig = false;
  if (opts?.clearLocalConfig === true && found.environment !== "host") {
    fs.rmSync(found.dataDir, { recursive: true, force: true });
    if (path.resolve(found.cliConfigDir) !== path.resolve(found.dataDir)) {
      fs.rmSync(found.cliConfigDir, { recursive: true, force: true });
    }
    clearedLocalConfig = true;
  } else if (found.environment === "host") {
    // Only remove Nootion's own runner metadata directory, leaving host CLI credentials untouched.
    fs.rmSync(found.dataDir, { recursive: true, force: true });
  }

  // 4. Never delete workspace files by default.
  let clearedWorkspace = false;
  if (opts?.clearWorkspace === true) {
    fs.rmSync(found.defaultRepoDir, { recursive: true, force: true });
    clearedWorkspace = true;
  }

  return { deleted: true, account: found, clearedLocalConfig, clearedWorkspace };
}

/**
 * Restores all enabled accounts after computer reboot or runner restart.
 * - Uses GUI session detection so SSH sessions never misclassify accounts as signed out.
 * - Skips accounts already running (live OS service or lock) so restarts never duplicate identities or double-claim tasks.
 */
export function restoreEnabledAccounts(
  home: string,
  opts?: {
    guiSession?: GuiSessionCheck;
    isRunning?: (home: string, profile: ServiceProfile, account: LocalRunnerAccount) => boolean;
    start?: (home: string, profile: ServiceProfile, account: LocalRunnerAccount) => Kept;
    requireConnected?: boolean;
  },
): {
  restored: string[];
  skippedRunning: string[];
  skippedDisabled: string[];
  skippedUnconnected: string[];
  guiSession: GuiSessionCheck;
} {
  const guiSession = opts?.guiSession ?? detectGuiSession({ home });
  const restored: string[] = [];
  const skippedRunning: string[] = [];
  const skippedDisabled: string[] = [];
  const skippedUnconnected: string[] = [];
  const checkRunning =
    opts?.isRunning ??
    ((h: string, profile: ServiceProfile, account: LocalRunnerAccount) => {
      if (runningInBackground(h, profile)) return true;
      const lock = readInstanceLock(account.dataDir);
      if (!lock) return false;
      try {
        process.kill(lock.pid, 0);
        return true;
      } catch {
        return false;
      }
    });
  const starter = opts?.start ?? ((h: string, profile: ServiceProfile) => installService(h, profile));

  for (const account of listAccounts(home)) {
    if (!account.enabled) {
      skippedDisabled.push(account.accountId);
      continue;
    }
    if (opts?.requireConnected && savedConnections(home, account.dataDir).length === 0) {
      skippedUnconnected.push(account.accountId);
      continue;
    }
    const profile = serviceProfileForAccount(account);
    if (checkRunning(home, profile, account)) {
      skippedRunning.push(account.accountId);
      continue;
    }
    starter(home, profile, account);
    updateAccount(home, account.accountId, { lastStartedAt: new Date().toISOString() });
    restored.push(account.accountId);
  }

  return { restored, skippedRunning, skippedDisabled, skippedUnconnected, guiSession };
}

/** Reconciles a server-requested action ("pause" | "resume" | "delete") with the local registry & service state. */
export function reconcileServerAccountAction(
  home: string,
  accountId: string,
  action: RunnerAccountDesiredAction,
  opts?: {
    clearLocalConfig?: boolean;
    install?: (home: string, profile: ServiceProfile) => Kept;
    stop?: (home: string, profile: ServiceProfile) => void;
  },
): { applied: boolean; action: RunnerAccountDesiredAction } {
  const existing = getAccount(home, accountId);
  if (!existing) return { applied: false, action };
  if (action === "pause") {
    stopAccount(home, existing.accountId, { stop: opts?.stop });
    return { applied: true, action };
  }
  if (action === "resume") {
    startAccount(home, existing.accountId, { install: opts?.install });
    return { applied: true, action };
  }
  if (action === "restart") {
    stopAccount(home, existing.accountId, { stop: opts?.stop });
    startAccount(home, existing.accountId, { install: opts?.install });
    return { applied: true, action };
  }
  deleteAccount(home, existing.accountId, {
    clearLocalConfig: opts?.clearLocalConfig ?? false,
    clearWorkspace: opts?.clearLocalConfig ?? false,
    stop: opts?.stop,
  });
  return { applied: true, action };
}

/** Builds a strictly sanitized payload for syncing account status to Nootion (never includes tokens, passwords, or raw paths). */
export function toSanitizedSyncPayload(
  account: LocalRunnerAccount,
  runtime: {
    state: RunnerAccountState;
    machine?: string;
    agentId?: string | null;
    quota?: RunnerAccountSyncInput["quota"];
    plan?: AgentPlan | null;
    lastHeartbeatAt?: string | null;
  },
): RunnerAccountSyncInput {
  return {
    accountId: account.accountId,
    label: account.label,
    kind: account.kind,
    environment: account.environment ?? "isolated",
    machine: runtime.machine ?? os.hostname(),
    agentId: runtime.agentId ?? account.agentId ?? null,
    enabled: account.enabled,
    state: runtime.state,
    maskedHandle: account.maskedHandle ?? null,
    fingerprint: account.fingerprint ?? null,
    quota: runtime.quota ?? null,
    plan: runtime.plan ?? null,
    lastHeartbeatAt: runtime.lastHeartbeatAt ?? new Date().toISOString(),
  };
}

/** Deduplicates local accounts that represent the same CLI identity (same fingerprint/handle). */
export function dedupeAccountsForSync(
  accounts: { account: LocalRunnerAccount; running: boolean }[],
): { account: LocalRunnerAccount; running: boolean }[] {
  const rank = (x: { account: LocalRunnerAccount; running: boolean }) =>
    (x.running ? 8 : 0) + (x.account.agentId ? 4 : 0) + (x.account.fingerprint ? 2 : 0) + (x.account.maskedHandle ? 1 : 0);

  const byKey = new Map<string, { account: LocalRunnerAccount; running: boolean }>();
  for (const item of accounts) {
    const a = item.account;
    const key = a.fingerprint
      ? `${a.kind}:fp:${a.fingerprint}`
      : a.maskedHandle
        ? `${a.kind}:h:${a.maskedHandle.toLowerCase()}`
        : `${a.kind}:id:${a.accountId}`;
    const prev = byKey.get(key);
    if (!prev) {
      byKey.set(key, item);
      continue;
    }
    const rNew = rank(item);
    const rPrev = rank(prev);
    if (rNew > rPrev || (rNew === rPrev && a.createdAt < prev.account.createdAt)) {
      byKey.set(key, item);
    }
  }
  return [...byKey.values()];
}

/** Stops and removes duplicate local account entries from `~/.nootion/accounts.json`, keeping the best canonical entry per identity. */
export function cleanupDuplicateLocalAccounts(
  home: string,
  opts?: {
    isRunning?: (home: string, profile: ServiceProfile, account: LocalRunnerAccount) => boolean;
    stop?: (home: string, profile: ServiceProfile) => void;
  },
): { removed: string[]; kept: LocalRunnerAccount[] } {
  const accounts = listAccounts(home);
  if (accounts.length <= 1) return { removed: [], kept: accounts };
  const checkRunning = opts?.isRunning ?? ((h: string, profile: ServiceProfile) => runningInBackground(h, profile));
  const items = accounts.map((account) => ({
    account,
    running: checkRunning(home, serviceProfileForAccount(account), account),
  }));
  const kept = dedupeAccountsForSync(items).map((x) => x.account);
  const keptIds = new Set(kept.map((a) => a.accountId));
  const removed: string[] = [];
  for (const account of accounts) {
    if (keptIds.has(account.accountId)) continue;
    deleteAccount(home, account.accountId, { clearLocalConfig: savedConnections(home, account.dataDir).length === 0, stop: opts?.stop });
    removed.push(account.accountId);
  }
  return { removed, kept };
}

/**
 * Syncs all locally registered accounts in `~/.nootion/accounts.json` to Nootion using an existing runner token.
 * Deduplicates accounts sharing the same CLI identity (and cleans local duplicates) so duplicates are never imported.
 */
export async function syncLocalAccounts(
  home: string,
  opts: {
    baseUrl: string;
    token: string;
    fetchFn?: typeof fetch;
    reconcile?: boolean;
    isRunning?: (home: string, profile: ServiceProfile, account: LocalRunnerAccount) => boolean;
  },
): Promise<{ synced: number; failed: number; removedDuplicates: string[] }> {
  const { removed: removedDuplicates } = cleanupDuplicateLocalAccounts(home, { isRunning: opts.isRunning });
  const accounts = listAccounts(home);
  if (!accounts.length) return { synced: 0, failed: 0, removedDuplicates };
  const doFetch = opts.fetchFn ?? fetch;
  const url = `${opts.baseUrl.replace(/\/$/, "")}/api/agents/runner-accounts/sync`;
  const checkRunning =
    opts.isRunning ??
    ((h: string, profile: ServiceProfile, account: LocalRunnerAccount) => {
      if (runningInBackground(h, profile)) return true;
      const lock = readInstanceLock(account.dataDir);
      if (!lock) return false;
      try {
        process.kill(lock.pid, 0);
        return true;
      } catch {
        return false;
      }
    });

  const enriched = accounts.map((raw) => {
    let account = raw;
    if (!account.maskedHandle || !account.fingerprint) {
      const isoEnv = cliEnvForAccount(account);
      let summary = accountSummary(account.kind, home, isoEnv);
      if (!summary && account.kind === "antigravity" && fs.existsSync(path.join(account.cliConfigDir, ".gemini", "antigravity-cli"))) {
        summary = probeAntigravityAccount(home, account.cliConfigDir, isolatedCliSpawnEnv("antigravity", home, cliEnv(home, isoEnv)));
      }
      if (summary) {
        account = updateAccount(home, account.accountId, { maskedHandle: summary.label, fingerprint: summary.fingerprint });
      }
    }
    return { account, running: checkRunning(home, serviceProfileForAccount(account), account) };
  });

  const unique = dedupeAccountsForSync(enriched.filter(({ account, running }) => {
    if (running || account.agentId || account.fingerprint || account.maskedHandle || savedConnections(home, account.dataDir).length) return true;
    // Older Codex login failures left bare registrations. Keep any files and all linked accounts.
    if (account.kind === "codex" && !account.baseUrl && !account.ownerUserId && !account.lastStartedAt &&
        !fs.existsSync(path.join(account.cliConfigDir, ".codex", "auth.json")) &&
        !fs.existsSync(path.join(account.dataDir, "agents.json"))) {
      const registry = readRegistry(home);
      if (registry.accounts[account.accountId]?.updatedAt === account.updatedAt) {
        delete registry.accounts[account.accountId];
        writeRegistry(home, registry);
      }
    }
    return false;
  }));

  let synced = 0;
  let failed = 0;
  const signal = AbortSignal.timeout(15_000);
  for (const { account, running } of unique) {
    const payload = toSanitizedSyncPayload(account, {
      state: running ? "online" : "stopped",
      agentId: account.agentId ?? null,
    });
    try {
      const res = await doFetch(url, {
        signal,
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${opts.token}`,
        },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        failed += 1;
        continue;
      }
      synced += 1;
      const body = (await res.json().catch(() => null)) as {
        desiredAction?: RunnerAccountDesiredAction | null;
        clearLocalConfig?: boolean;
        runnerProxy?: RunnerAccountProxyConfig | null;
      } | null;
      if (body && "runnerProxy" in body) {
        const changed = applyServerAccountProxy(home, account.accountId, body.runnerProxy ?? null);
        if (changed && running && opts.reconcile !== false) reconcileServerAccountAction(home, account.accountId, "restart");
      }
      if (opts.reconcile !== false && body?.desiredAction) {
        reconcileServerAccountAction(home, account.accountId, body.desiredAction, {
          clearLocalConfig: body.clearLocalConfig,
        });
      }
    } catch {
      failed += 1;
    }
  }
  return { synced, failed, removedDuplicates };
}
