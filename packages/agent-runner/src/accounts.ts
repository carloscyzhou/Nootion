import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import {
  parseLoopbackCallbackUrl,
  type AgentCliAccount,
  type AgentKind,
  type AgentPlan,
  type RunnerAccountDesiredAction,
  type RunnerAccountState,
  type RunnerAccountSyncInput,
} from "@nootion/shared";
export { parseLoopbackCallbackUrl };
import { accountSummary, maskAccountHandle } from "./account.js";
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
export function cliEnvForAccount(account: Pick<LocalRunnerAccount, "accountId" | "kind" | "dataDir" | "cliConfigDir" | "environment">): Record<string, string> {
  const env: Record<string, string> = {
    NOOTION_ACCOUNT_ID: account.accountId,
    NOOTION_DATA_DIR: account.dataDir,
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
  return env;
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
      "loginPending" | "label" | "enabled" | "baseUrl" | "agentId" | "ownerUserId" | "ownerName" | "maskedHandle" | "fingerprint" | "lastStartedAt" | "lastStoppedAt"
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
  for (const { account, running } of unique) {
    const payload = toSanitizedSyncPayload(account, {
      state: running ? "online" : "stopped",
      agentId: account.agentId ?? null,
    });
    try {
      const res = await doFetch(url, {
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
      if (opts.reconcile !== false) {
        const body = (await res.json().catch(() => null)) as {
          desiredAction?: RunnerAccountDesiredAction | null;
          clearLocalConfig?: boolean;
        } | null;
        if (body?.desiredAction) {
          reconcileServerAccountAction(home, account.accountId, body.desiredAction, {
            clearLocalConfig: body.clearLocalConfig,
          });
        }
      }
    } catch {
      failed += 1;
    }
  }
  return { synced, failed, removedDuplicates };
}
