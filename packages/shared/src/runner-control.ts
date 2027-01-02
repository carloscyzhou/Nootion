import { z } from "zod";
import { runnerAccountProxyInput } from "./account-proxy.js";
import { AGENT_CLI_KINDS, type AgentCliKind } from "./agents.js";

/** Dedicated token prefix for a user's personal local runner daemon (never accepted by user/agent APIs). */
export const RUNNER_CONTROL_TOKEN_PREFIX = "ntr_";

export const KEY_LOGIN_TYPES: RunnerCommandType[] = ["account_login_key", "account_login_gateway"];
export const KEY_PICKUP_MS = 45_000;
export const RUNNER_CONFIRM_MS = 180_000;

export function runnerCommandTimeout(type: RunnerCommandType, status: string) {
  if (KEY_LOGIN_TYPES.includes(type)) return status === "pending" ? KEY_PICKUP_MS : RUNNER_CONFIRM_MS;
  return type === "runner_update" || type === "runner_restart" ? RUNNER_CONFIRM_MS : Infinity;
}

/** Strict whitelist of remote control commands a personal runner daemon will execute. */
export const RUNNER_COMMAND_TYPES = [
  "cli_check",
  "cli_install",
  "cli_upgrade",
  "host_accounts_scan",
  "host_account_adopt",
  "workdir_inspect",
  "workdir_set",
  "account_login_start",
  "account_login_callback",
  "account_login_cancel",
  "account_login_key",
  "account_login_gateway",
  "account_start",
  "account_stop",
  "account_restart",
  "account_delete",
  "account_proxy",
  "runner_restart",
  "runner_update",
  "runner_unbind",
  "workspace_file_read",
] as const;
export type RunnerCommandType = (typeof RUNNER_COMMAND_TYPES)[number];

/** CLIs that can sign in with a pasted API key, besides the official account login. */
export const CLI_KEY_LOGIN_KINDS = ["codex", "claude-code", "antigravity", "gemini-cli", "grok-build"] as const;
export const cliSupportsKeyLogin = (kind: string): boolean => (CLI_KEY_LOGIN_KINDS as readonly string[]).includes(kind);

export const gatewayKinds = ["codex", "claude-code", "gemini-cli"] as const;
export function supportsGateway(kind: string): kind is (typeof gatewayKinds)[number] {
  return gatewayKinds.some((k) => k === kind);
}

/**
 * True when a masked handle or display name belongs to an API-key login.
 * Those accounts have no ChatGPT / Claude subscription windows.
 */
export function isApiKeyAccountLabel(...parts: Array<string | null | undefined>): boolean {
  return parts.some((part) => typeof part === "string" && /(?:^| · )key · /i.test(part));
}

/**
 * Drops subscription windows from an API-key account plan, keeping the timestamp and account label.
 * @param plan Plan reported by the runner or stored on the account.
 * @param labels Masked handle, agent name, or plan account label.
 */
export function planWithoutApiKeyWindows<T extends { windows?: Array<{ usedCents?: number; limitCents?: number }> } | null | undefined>(
  plan: T,
  ...labels: Array<string | null | undefined>
): T {
  if (!plan || !isApiKeyAccountLabel(...labels)) return plan;
  return {
    ...plan,
    windows: (plan.windows ?? []).filter((window) => typeof window.usedCents === "number" && typeof window.limitCents === "number" && window.limitCents > 0),
  };
}

/** Keep credentials out of URLs. */
export function gatewayBaseUrl(kind: string, raw: unknown): string | null {
  if (!supportsGateway(kind) || typeof raw !== "string" || raw.length > 500 || /[?#\\\s]/.test(raw)) return null;
  try {
    const url = new URL(raw);
    if (!/^https?:\/\//i.test(raw) || url.username || url.password || !["https:", "http:"].includes(url.protocol)) return null;
    const base = url.href.replace(/\/+$/, "");
    if (kind === "codex") return url.pathname === "/" ? base + "/v1" : base;
    return base.replace(kind === "claude-code" ? /\/v1$/ : /\/v1beta$/, "");
  } catch {
    return null;
  }
}

export const RUNNER_COMMAND_STATUSES = [
  "pending",
  "running",
  "waiting_callback",
  "succeeded",
  "failed",
  "canceled",
] as const;
export type RunnerCommandStatus = (typeof RUNNER_COMMAND_STATUSES)[number];

export const RUNNER_ONLINE_STATES = ["online", "offline"] as const;
export type RunnerOnlineState = (typeof RUNNER_ONLINE_STATES)[number];

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/**
 * Strictly validates an OAuth loopback callback URL (`http://localhost:<port>/...`,
 * `http://127.0.0.1:<port>/...`, or `http://[::1]:<port>/...`) to prevent SSRF.
 */
export function parseLoopbackCallbackUrl(raw: string): URL | null {
  const cleaned = raw.trim().replace(/^['"`<\s]+|['"`>\s]+$/g, "");
  if (!cleaned || !/^http:\/\//i.test(cleaned)) return null;
  let parsed: URL;
  try {
    parsed = new URL(cleaned);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:") return null;
  if (parsed.username || parsed.password) return null;
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) return null;
  const port = Number(parsed.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return parsed;
}

const cliKindSchema = z.enum(AGENT_CLI_KINDS);
const isoDateOpt = z.string().datetime({ offset: true }).nullable().optional();

/** Sanitized status of one whitelisted CLI tool on a user's machine (never exposes local filesystem paths). */
export const runnerCliToolSchema = z.object({
  kind: cliKindSchema,
  installed: z.boolean(),
  currentVersion: z.string().trim().max(80).nullable().default(null),
  latestVersion: z.string().trim().max(80).nullable().default(null),
  updateAvailable: z.boolean().default(false),
  installSupported: z.boolean().default(false),
  upgradeSupported: z.boolean().default(false),
  installMethod: z.enum(["npm", "script", "native"]).nullable().optional(),
  installReason: z.string().trim().max(300).nullable().optional(),
  upgradeReason: z.string().trim().max(300).nullable().optional(),
  errorCode: z.string().trim().max(64).nullable().optional(),
  checkedAt: isoDateOpt.transform((v) => v ?? null),
  error: z.string().trim().max(1500).nullable().optional(),
});
export type RunnerCliToolInfo = z.infer<typeof runnerCliToolSchema>;

/** Sanitized workspace directory configuration for an owner's personal runner (strictly owner-private). */
export const runnerWorkspaceConfigSchema = z.object({
  accountRoots: z.array(z.object({
    account: z.string().max(120),
    chat: z.string().max(500),
    repos: z.string().max(500),
  })).max(100).optional(),
  chatRoot: z.string().trim().max(500).optional(),
  cloneRoot: z.string().trim().max(500).optional(),
  defaultDir: z.string().trim().max(500).nullable().default(null),
  reposDir: z.string().trim().max(500).nullable().default(null),
  defaultDirExists: z.boolean().default(false),
  defaultDirWritable: z.boolean().default(false),
  defaultDirIsGit: z.boolean().default(false),
  checkoutDir: z.string().trim().max(500).nullable().optional(),
  checkoutDirs: z.array(z.string().trim().max(500)).max(50).optional(),
  reposDirExists: z.boolean().default(false),
  reposDirWritable: z.boolean().default(false),
  sizeBytes: z.number().nonnegative().optional(),
  checkedAt: isoDateOpt.transform((v) => v ?? null),
});
export type RunnerWorkspaceConfig = z.infer<typeof runnerWorkspaceConfigSchema>;

/** Sanitized existing terminal CLI login detected on-demand on the owner's machine (never contains credentials). */
export interface HostDetectedAccount {
  kind: AgentCliKind;
  fingerprint: string;
  maskedHandle: string;
  alreadyConnected: boolean;
  existingAccountId?: string | null;
}

export interface PersonalRunnerInfo {
  id: string;
  ownerUserId: string;
  machine: string;
  name: string;
  platform: string;
  arch: string;
  runnerVersion: string;
  status: RunnerOnlineState;
  cliTools: RunnerCliToolInfo[];
  workspaceConfig?: RunnerWorkspaceConfig | null;
  lastSeenAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Pending local CLI session cleanup delivered to a runner after a conversation is deleted. */
export interface CliSessionCleanupInfo {
  id: string;
  accountId: string | null;
  agentId: string | null;
  kind: string;
  cliSessionId: string | null;
  chatId: string | null;
}

export interface RunnerCommandInfo {
  id: string;
  runnerId: string;
  type: RunnerCommandType;
  status: RunnerCommandStatus;
  payload: Record<string, unknown>;
  progress: string;
  logs: string;
  authUrl: string | null;
  result: Record<string, unknown> | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
}

export interface RunnerBindCodeInfo {
  id: string;
  status: "waiting" | "bound" | "expired";
  expiresAt: string;
  command: string;
  windowsCommand: string;
  runner: PersonalRunnerInfo | null;
}

export const runnerBindCreateInput = z.object({
  name: z.string().trim().max(60).optional(),
  spaceIds: z.array(z.string().trim().min(1).max(64)).max(50).optional(),
  newSpaces: z.boolean().optional(),
});
export type RunnerBindCreateInput = z.infer<typeof runnerBindCreateInput>;

export const runnerBindRedeemInput = z.object({
  code: z.string().trim().min(16).max(32),
  machine: z.string().trim().min(1).max(120),
  name: z.string().trim().max(60).optional(),
  platform: z.string().trim().max(32).default(""),
  arch: z.string().trim().max(32).default(""),
  runnerVersion: z.string().trim().max(64).default(""),
  cliTools: z.array(runnerCliToolSchema).max(20).optional(),
  workspaceConfig: runnerWorkspaceConfigSchema.nullable().optional(),
});
export type RunnerBindRedeemInput = z.infer<typeof runnerBindRedeemInput>;

export const runnerClaimInput = z.object({
  machine: z.string().trim().min(1).max(120),
  name: z.string().trim().max(60).optional(),
  platform: z.string().trim().max(32).default(""),
  arch: z.string().trim().max(32).default(""),
  runnerVersion: z.string().trim().max(64).default(""),
  cliTools: z.array(runnerCliToolSchema).max(20).optional(),
  workspaceConfig: runnerWorkspaceConfigSchema.nullable().optional(),
  ownerUserId: z.string().trim().min(1).max(64).optional(),
});
export type RunnerClaimInput = z.infer<typeof runnerClaimInput>;

export interface RunnerBindRedeemResponse {
  baseUrl: string;
  runnerId: string;
  runnerToken: string;
  ownerUserId: string;
  ownerName: string;
  machine: string;
  name: string;
}

export const runnerHeartbeatInput = z.object({
  machine: z.string().trim().max(120).optional(),
  platform: z.string().trim().max(32).optional(),
  arch: z.string().trim().max(32).optional(),
  runnerVersion: z.string().trim().max(64).optional(),
  cliTools: z.array(runnerCliToolSchema).max(20).optional(),
  workspaceConfig: runnerWorkspaceConfigSchema.nullable().optional(),
  /** Process start time, so a restart can close a command the old process left running. */
  bootedAt: z.string().trim().max(40).optional(),
});
export type RunnerHeartbeatInput = z.infer<typeof runnerHeartbeatInput>;

const safeAccountId = z.string().trim().min(1).max(80).regex(/^[a-zA-Z0-9._-]+$/);
const safeWorkdirPath = z
  .string()
  .trim()
  .min(1)
  .max(500)
  .refine((v) => !v.includes("\0"), { message: "Path must not contain NUL bytes." });

/** Strictly validated whitelisted command payloads dispatched from web UI to a personal runner. */
export const runnerCommandCreateInput = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("cli_check"),
    kind: cliKindSchema.optional(),
  }),
  z.object({
    type: z.literal("cli_install"),
    kind: cliKindSchema,
  }),
  z.object({
    type: z.literal("cli_upgrade"),
    kind: cliKindSchema,
    /** Upgrades must never run silently: the owner must explicitly confirm in the UI. */
    confirmed: z.literal(true),
  }),
  z.object({
    type: z.literal("host_accounts_scan"),
    kind: cliKindSchema.optional(),
  }),
  z.object({
    type: z.literal("host_account_adopt"),
    kind: cliKindSchema,
    fingerprint: z.string().trim().max(64).optional(),
    label: z.string().trim().max(60).optional(),
    spaceIds: z.array(z.string().trim().min(1).max(64)).max(50).optional(),
    newSpaces: z.boolean().optional(),
  }),
  z.object({
    type: z.literal("workdir_inspect"),
    path: safeWorkdirPath.optional(),
  }),
  z.object({
    type: z.literal("workdir_set"),
    path: safeWorkdirPath,
    target: z.enum(["default", "repos"]).optional().default("default"),
    createIfMissing: z.boolean().optional(),
    confirmMigrate: z.boolean().optional(),
  }),
  z.object({
    type: z.literal("account_login_start"),
    kind: cliKindSchema,
    label: z.string().trim().max(60).optional(),
    spaceIds: z.array(z.string().trim().min(1).max(64)).max(50).optional(),
    newSpaces: z.boolean().optional(),
    /** A disconnected or removed agent this login brings back, with its history. */
    restoreIdentityId: z.string().trim().min(1).max(64).optional(),
    proxy: runnerAccountProxyInput,
  }),
  z.object({
    type: z.literal("account_login_callback"),
    loginCommandId: z.string().trim().min(1).max(64),
    callbackUrl: z
      .string()
      .trim()
      .min(1)
      .max(4000)
      .refine((v) => parseLoopbackCallbackUrl(v) !== null, {
        message: "Callback URL must be an HTTP loopback address (http://localhost:<port>/... or http://127.0.0.1:<port>/...).",
      }),
  }),
  z.object({
    type: z.literal("account_login_cancel"),
    loginCommandId: z.string().trim().min(1).max(64),
  }),
  z.object({
    type: z.literal("account_login_gateway"),
    kind: z.enum(gatewayKinds),
    baseUrl: z.string().trim().refine((url) => Boolean(gatewayBaseUrl("codex", url))),
    apiKey: z.string().trim().min(8).max(400),
    label: z.string().trim().max(60).optional(),
    spaceIds: z.array(z.string().trim().min(1).max(64)).max(50).optional(),
    newSpaces: z.boolean().optional(),
    /** A disconnected or removed agent this login brings back, with its history. */
    restoreIdentityId: z.string().trim().min(1).max(64).optional(),
    proxy: runnerAccountProxyInput,
  }),
  z.object({
    type: z.literal("account_login_key"),
    kind: cliKindSchema,
    apiKey: z.string().trim().min(8).max(400),
    label: z.string().trim().max(60).optional(),
    spaceIds: z.array(z.string().trim().min(1).max(64)).max(50).optional(),
    newSpaces: z.boolean().optional(),
    /** A disconnected or removed agent this login brings back, with its history. */
    restoreIdentityId: z.string().trim().min(1).max(64).optional(),
    proxy: runnerAccountProxyInput,
  }),
  z.object({
    type: z.literal("account_start"),
    accountId: safeAccountId,
  }),
  z.object({
    type: z.literal("account_stop"),
    accountId: safeAccountId,
  }),
  z.object({
    type: z.literal("account_restart"),
    accountId: safeAccountId,
  }),
  z.object({
    type: z.literal("account_delete"),
    accountId: safeAccountId,
    clearLocalConfig: z.boolean().optional(),
  }),
  z.object({
    type: z.literal("account_proxy"),
    accountId: safeAccountId,
    proxy: runnerAccountProxyInput,
  }),
  z.object({
    type: z.literal("runner_restart"),
  }),
  z.object({
    type: z.literal("runner_update"),
    /** Force updates must never run silently: the owner must explicitly confirm in the UI. */
    confirmed: z.literal(true),
  }),
  z.object({
    type: z.literal("runner_unbind"),
  }),
]);

export const runnerRenameInput = z.object({
  name: z.string().trim().min(1).max(60),
});
export type RunnerRenameInput = z.infer<typeof runnerRenameInput>;
export type RunnerCommandCreateInput = z.infer<typeof runnerCommandCreateInput>;

export const runnerCommandUpdateInput = z.object({
  status: z.enum(RUNNER_COMMAND_STATUSES),
  progress: z.string().max(400).optional(),
  appendLogs: z.string().max(8000).optional(),
  authUrl: z
    .string()
    .trim()
    .max(2000)
    .refine((v) => /^https:\/\//i.test(v), { message: "Auth URL must use HTTPS." })
    .nullable()
    .optional(),
  result: z.record(z.string(), z.unknown()).nullable().optional(),
  error: z.string().max(1500).nullable().optional(),
  cliTools: z.array(runnerCliToolSchema).max(20).optional(),
  workspaceConfig: runnerWorkspaceConfigSchema.nullable().optional(),
});
export type RunnerCommandUpdateInput = z.infer<typeof runnerCommandUpdateInput>;

export const runnerAccountConnectInput = z.object({
  kind: cliKindSchema,
  accountId: safeAccountId,
  label: z.string().trim().min(1).max(80),
  environment: z.enum(["isolated", "host"]).optional(),
  fingerprint: z.string().trim().max(64).optional(),
  maskedHandle: z.string().trim().max(120).optional(),
  previousTokens: z.array(z.string().max(200)).max(10).default([]),
  spaceIds: z.array(z.string().trim().min(1).max(64)).max(50).optional(),
  newSpaces: z.boolean().optional(),
  /** The login command this account comes from: the server reads from it which agent to bring back. */
  loginCommandId: z.string().trim().min(1).max(64).optional(),
});
export type RunnerAccountConnectInput = z.infer<typeof runnerAccountConnectInput>;

export type WhitelistedCliKind = AgentCliKind;
