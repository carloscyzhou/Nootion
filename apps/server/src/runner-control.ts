import { randomBytes, randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { and, desc, eq, inArray, isNull, lte, or } from "drizzle-orm";
import {
  KEY_LOGIN_TYPES, KEY_PICKUP_MS, RUNNER_CONFIRM_MS, runnerCommandTimeout,
  AGENT_TOKEN_PREFIX,
  parseLoopbackCallbackUrl,
  parseRunnerAccountProxy,
  publicRunnerAccountProxy,
  type RunnerAccountProxyConfig,
  redactSecrets,
  RUNNER_CONTROL_TOKEN_PREFIX,
  type PersonalRunnerInfo,
  type RunnerAccountConnectInput,
  type RunnerBindCodeInfo,
  type RunnerBindCreateInput,
  type RunnerBindRedeemInput,
  type RunnerBindRedeemResponse,
  type RunnerClaimInput,
  type RunnerCliToolInfo,
  type RunnerCommandCreateInput,
  type RunnerCommandInfo,
  type RunnerCommandUpdateInput,
  type RunnerHeartbeatInput,
  type RunnerWorkspaceConfig,
} from "@nootion/shared";
import { hashToken } from "./auth/tokens.js";
import { agentIdentities, agents, personalRunners, runnerAccounts, runnerCommands, users, workspaces } from "./db/schema.js";
import { HttpError, notFound } from "./http.js";
import { pendingCleanupsForRunner } from "./cli-session-cleanups.js";
import { decryptSecret, encryptSecret, secretKey } from "./secrets.js";
import { getWorkspaceRole, memberWorkspaceIds } from "./permissions.js";

const BIND_TTL_MS = 15 * 60_000;
const RUNNER_ONLINE_WINDOW_MS = 90_000;
const MAX_LOGS_CHARS = 16_000;
const MAX_RECENT_COMMANDS = 40;
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export const RUNNER_BIND_CODE = /^[A-Z2-9]{20}$/;

interface PendingBind {
  id: string;
  codeHash: string;
  userId: string;
  name: string;
  expiresAt: number;
  runnerId: string | null;
}

const TERMINAL_STATUSES = new Set(["succeeded", "failed", "canceled"]);

function sanitizeCliTools(tools: RunnerCliToolInfo[] | undefined): RunnerCliToolInfo[] {
  if (!tools) return [];
  return tools.map((t) => ({
    kind: t.kind,
    installed: Boolean(t.installed),
    currentVersion: t.currentVersion ? redactSecrets(t.currentVersion).slice(0, 80) : null,
    latestVersion: t.latestVersion ? redactSecrets(t.latestVersion).slice(0, 80) : null,
    updateAvailable: Boolean(t.updateAvailable),
    installSupported: Boolean(t.installSupported),
    upgradeSupported: Boolean(t.upgradeSupported),
    ...(t.installMethod ? { installMethod: t.installMethod } : {}),
    ...(t.installReason ? { installReason: redactSecrets(t.installReason).slice(0, 300) } : {}),
    ...(t.upgradeReason ? { upgradeReason: redactSecrets(t.upgradeReason).slice(0, 300) } : {}),
    ...(t.errorCode ? { errorCode: t.errorCode.slice(0, 64) } : {}),
    checkedAt: t.checkedAt ?? null,
    ...(t.error ? { error: redactSecrets(t.error).slice(0, 1500) } : {}),
  }));
}

function sanitizeWorkspaceConfig(cfg: RunnerWorkspaceConfig | null | undefined): RunnerWorkspaceConfig | null {
  if (!cfg) return null;
  return {
    ...(cfg.accountRoots ? { accountRoots: cfg.accountRoots.map(({ account, chat, repos }) => ({
      account: redactSecrets(account), chat: redactSecrets(chat), repos: redactSecrets(repos),
    })) } : {}),
    ...(cfg.chatRoot ? { chatRoot: redactSecrets(cfg.chatRoot).slice(0, 500) } : {}),
    ...(cfg.cloneRoot ? { cloneRoot: redactSecrets(cfg.cloneRoot).slice(0, 500) } : {}),
    defaultDir: cfg.defaultDir ? redactSecrets(cfg.defaultDir).slice(0, 500) : null,
    reposDir: cfg.reposDir ? redactSecrets(cfg.reposDir).slice(0, 500) : null,
    defaultDirExists: Boolean(cfg.defaultDirExists),
    defaultDirWritable: Boolean(cfg.defaultDirWritable),
    defaultDirIsGit: Boolean(cfg.defaultDirIsGit),
    checkoutDir: cfg.checkoutDir ? redactSecrets(cfg.checkoutDir).slice(0, 500) : cfg.defaultDirIsGit && cfg.defaultDir ? redactSecrets(cfg.defaultDir).slice(0, 500) : null,
    ...(cfg.checkoutDirs ? { checkoutDirs: cfg.checkoutDirs.map((dir) => redactSecrets(dir).slice(0, 500)).slice(0, 50) } : {}),
    reposDirExists: Boolean(cfg.reposDirExists),
    reposDirWritable: Boolean(cfg.reposDirWritable),
    ...(typeof cfg.sizeBytes === "number" ? { sizeBytes: cfg.sizeBytes } : {}),
    checkedAt: cfg.checkedAt ?? null,
  };
}

/** Strips sensitive loopback callback query strings when showing command history to the web UI. */
function publicCommandPayload(type: string, payload: Record<string, unknown>): Record<string, unknown> {
  if (type === "account_login_callback" && typeof payload.callbackUrl === "string") {
    const parsed = parseLoopbackCallbackUrl(payload.callbackUrl);
    return {
      loginCommandId: payload.loginCommandId,
      target: parsed ? `${parsed.hostname}:${parsed.port}` : "localhost",
    };
  }
  if (type === "account_login_key" || type === "account_login_gateway") {
    const { apiKey: _apiKey, ...rest } = payload;
    return stripProxyPassword(rest);
  }
  return stripProxyPassword(payload);
}

/** Keeps proxy host and protocol on public command views, never the password. */
function stripProxyPassword(payload: Record<string, unknown>): Record<string, unknown> {
  if (!payload.proxy || typeof payload.proxy !== "object") return payload;
  const pub = publicRunnerAccountProxy(payload.proxy);
  return { ...payload, proxy: pub };
}

/** File bodies stay off the runner command history shown in the web UI. */
function publicCommandResult(type: string, result: Record<string, unknown> | null): Record<string, unknown> | null {
  if (!result || type !== "workspace_file_read") return result;
  return {
    path: result.path ?? null,
    exists: result.exists ?? null,
    sizeBytes: result.sizeBytes ?? null,
    truncated: result.truncated ?? null,
  };
}

export function createRunnerControl(app: FastifyInstance) {
  const { db } = app;
  const proxyKey = secretKey(app.config.appSecret, "nootion-runner-proxy");

  /** Writes validated proxy fields onto a runner account. Password is encrypted; omitted password keeps the saved one. */
  function persistAccountProxy(
    accountRowId: string,
    raw: unknown,
    existing?: { proxyPassword: string | null; proxyUsername: string | null } | null,
  ) {
    if (raw === undefined) return;
    const proxy = parseRunnerAccountProxy(raw);
    if (!proxy) {
      db.update(runnerAccounts)
        .set({ proxyProtocol: null, proxyHost: null, proxyPort: null, proxyUsername: null, proxyPassword: null })
        .where(eq(runnerAccounts.id, accountRowId))
        .run();
      return;
    }
    const password =
      proxy.password !== undefined
        ? proxy.password
          ? encryptSecret(proxyKey, proxy.password)
          : null
        : (existing?.proxyPassword ?? null);
    db.update(runnerAccounts)
      .set({
        proxyProtocol: proxy.protocol,
        proxyHost: proxy.host,
        proxyPort: proxy.port,
        proxyUsername: proxy.username ?? existing?.proxyUsername ?? null,
        proxyPassword: password,
      })
      .where(eq(runnerAccounts.id, accountRowId))
      .run();
  }

  /**
   * Full proxy for the owning runner, including the decrypted password. Never returned to the web UI or MCP.
   * @param row Stored runner account proxy columns.
   */
  function runnerProxyOf(row: {
    proxyProtocol: string | null;
    proxyHost: string | null;
    proxyPort: number | null;
    proxyUsername: string | null;
    proxyPassword: string | null;
  }): RunnerAccountProxyConfig | null {
    if (!row.proxyProtocol || !row.proxyHost || !row.proxyPort) return null;
    const password = row.proxyPassword ? decryptSecret(proxyKey, row.proxyPassword) : null;
    return {
      protocol: row.proxyProtocol as RunnerAccountProxyConfig["protocol"],
      host: row.proxyHost,
      port: row.proxyPort,
      ...(row.proxyUsername ? { username: row.proxyUsername } : {}),
      ...(password ? { password } : {}),
    };
  }
  const binds = new Map<string, PendingBind>();
  const waiters = new Map<string, Set<() => void>>();
  const runnerBoots = new Map<string, string>();
  let stopped = false;

  const forgetOldBinds = (now: number) => {
    for (const [id, b] of binds) if (now - b.expiresAt > BIND_TTL_MS) binds.delete(id);
  };

  const wake = (runnerId: string) => {
    const set = waiters.get(runnerId);
    if (!set) return;
    for (const fn of [...set]) fn();
  };

  const toRunnerInfo = (row: typeof personalRunners.$inferSelect, now = Date.now()): PersonalRunnerInfo => {
    const seenMs = row.lastSeenAt ? row.lastSeenAt.getTime() : 0;
    const online = !row.revokedAt && seenMs > 0 && now - seenMs < RUNNER_ONLINE_WINDOW_MS;
    return {
      id: row.id,
      ownerUserId: row.ownerUserId,
      machine: row.machine,
      name: row.name || row.machine,
      platform: row.platform,
      arch: row.arch,
      runnerVersion: row.runnerVersion,
      status: online ? "online" : "offline",
      cliTools: sanitizeCliTools(row.cliTools),
      workspaceConfig: sanitizeWorkspaceConfig(row.workspaceConfig),
      lastSeenAt: row.lastSeenAt ? row.lastSeenAt.toISOString() : null,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  };

  const toCommandInfo = (
    row: typeof runnerCommands.$inferSelect,
    opts?: { includeSensitivePayload?: boolean },
  ): RunnerCommandInfo => ({
    id: row.id,
    runnerId: row.runnerId,
    type: row.type,
    status: row.status,
    payload: opts?.includeSensitivePayload ? row.payload : publicCommandPayload(row.type, row.payload),
    progress: row.progress,
    logs: row.logs,
    authUrl: row.authUrl ?? null,
    result: publicCommandResult(row.type, row.result ?? null),
    error: row.error ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    finishedAt: row.finishedAt ? row.finishedAt.toISOString() : null,
  });

  const bindView = (b: PendingBind, now: number): RunnerBindCodeInfo => {
    const runner = b.runnerId
      ? db
          .select()
          .from(personalRunners)
          .where(and(eq(personalRunners.id, b.runnerId), eq(personalRunners.ownerUserId, b.userId), isNull(personalRunners.revokedAt)))
          .get()
      : null;
    return {
      id: b.id,
      status: runner ? "bound" : now >= b.expiresAt ? "expired" : "waiting",
      expiresAt: new Date(b.expiresAt).toISOString(),
      command: "",
      windowsCommand: "",
      runner: runner ? toRunnerInfo(runner, now) : null,
    };
  };

  /** Creates a one-time bind code strictly for the signed-in user. */
  function createBindCode(userId: string, input: RunnerBindCreateInput = {}, now = Date.now()): RunnerBindCodeInfo {
    forgetOldBinds(now);
    const code = [...randomBytes(20)].map((b) => ALPHABET[b % 32]).join("");
    const bind: PendingBind = {
      id: randomUUID(),
      codeHash: hashToken(code),
      userId,
      name: input.name?.trim() ?? "",
      expiresAt: now + BIND_TTL_MS,
      runnerId: null,
    };
    binds.set(bind.id, bind);
    const url = `${app.config.appUrl}/api/runner/bind/${code}`;
    return {
      ...bindView(bind, now),
      command: `curl -fsSL ${url} | sh`,
      windowsCommand: `irm ${url}.ps1 | iex`,
    };
  }

  function getBindCode(userId: string, bindId: string, now = Date.now()): RunnerBindCodeInfo {
    const bind = binds.get(bindId);
    if (!bind || bind.userId !== userId) throw notFound();
    return bindView(bind, now);
  }

  /** Issues (or reuses per owner+machine) a personal runner record and fresh `ntr_...` control token. */
  function issueRunnerForUser(
    user: { id: string; name: string },
    input: {
      machine: string;
      name?: string;
      platform: string;
      arch: string;
      runnerVersion: string;
      cliTools?: RunnerCliToolInfo[];
      workspaceConfig?: RunnerWorkspaceConfig | null;
    },
    now = Date.now(),
  ): RunnerBindRedeemResponse {
    const token = `${RUNNER_CONTROL_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
    const tokenHash = hashToken(token);
    const machine = input.machine.trim();
    const cliTools = sanitizeCliTools(input.cliTools);
    const workspaceConfig = input.workspaceConfig !== undefined ? sanitizeWorkspaceConfig(input.workspaceConfig) : undefined;
    const nowDate = new Date(now);

    // Reuse an existing non-revoked personal runner on the same (ownerUserId, machine) so re-binding or claiming doesn't create duplicates.
    const existing = db
      .select()
      .from(personalRunners)
      .where(and(eq(personalRunners.ownerUserId, user.id), eq(personalRunners.machine, machine), isNull(personalRunners.revokedAt)))
      .get();

    const displayName = input.name?.trim() || existing?.name || machine;
    let runnerId: string;
    if (existing) {
      runnerId = existing.id;
      db.update(personalRunners)
        .set({
          tokenHash,
          name: displayName,
          platform: input.platform,
          arch: input.arch,
          runnerVersion: input.runnerVersion,
          status: "online",
          cliTools: cliTools.length ? cliTools : existing.cliTools,
          ...(workspaceConfig !== undefined ? { workspaceConfig } : {}),
          lastSeenAt: nowDate,
          updatedAt: nowDate,
        })
        .where(eq(personalRunners.id, existing.id))
        .run();
    } else {
      runnerId = randomUUID();
      db.insert(personalRunners)
        .values({
          id: runnerId,
          ownerUserId: user.id,
          tokenHash,
          machine,
          name: displayName,
          platform: input.platform,
          arch: input.arch,
          runnerVersion: input.runnerVersion,
          status: "online",
          cliTools,
          workspaceConfig: workspaceConfig ?? null,
          lastSeenAt: nowDate,
          revokedAt: null,
          createdAt: nowDate,
          updatedAt: nowDate,
        })
        .run();
    }

    return {
      baseUrl: app.config.appUrl,
      runnerId,
      runnerToken: token,
      ownerUserId: user.id,
      ownerName: user.name,
      machine,
      name: displayName,
    };
  }

  /** Exchanges a one-time bind code from the user's terminal for a personal runner control token (`ntr_...`). */
  function redeemBindCode(input: RunnerBindRedeemInput, now = Date.now()): RunnerBindRedeemResponse {
    const hash = hashToken(input.code);
    const bind = [...binds.values()].find((x) => x.codeHash === hash);
    if (!bind) {
      throw new HttpError(410, "bind_not_found", "This bind code is no longer valid: generate a new one in Nootion.");
    }
    if (now >= bind.expiresAt) {
      throw new HttpError(410, "bind_expired", "This bind code has expired: generate a new one in Nootion.");
    }
    if (bind.runnerId) {
      throw new HttpError(410, "bind_used", "This bind code was already used: generate a new one in Nootion.");
    }
    const user = db.select({ id: users.id, name: users.name, disabled: users.disabled }).from(users).where(eq(users.id, bind.userId)).get();
    if (!user || user.disabled) throw new HttpError(403, "forbidden", "User account is unavailable.");

    const issued = issueRunnerForUser(
      user,
      {
        machine: input.machine,
        name: bind.name || input.name,
        platform: input.platform,
        arch: input.arch,
        runnerVersion: input.runnerVersion,
        cliTools: input.cliTools,
        workspaceConfig: input.workspaceConfig,
      },
      now,
    );
    bind.runnerId = issued.runnerId;
    return issued;
  }

  /**
   * Lets an already-paired local runner auto-claim its personal control channel using an existing global agent token (`nta_...`).
   * Strictly bound to the token's own `ownerUserId`; cross-user or invalid/revoked tokens are rejected.
   */
  function claimWithAgentToken(
    bearerToken: string | undefined,
    input: RunnerClaimInput,
    now = Date.now(),
  ): RunnerBindRedeemResponse {
    if (!bearerToken || !bearerToken.startsWith(AGENT_TOKEN_PREFIX)) {
      throw new HttpError(401, "bad_agent_token", "Valid agent token required to claim personal runner.");
    }
    const row = db
      .select({
        identityId: agentIdentities.id,
        ownerUserId: agentIdentities.ownerUserId,
        userId: users.id,
        userName: users.name,
        disabled: users.disabled,
      })
      .from(agentIdentities)
      .innerJoin(users, eq(users.id, agentIdentities.ownerUserId))
      .where(
        and(
          eq(agentIdentities.tokenHash, hashToken(bearerToken)),
          isNull(agentIdentities.revokedAt),
          eq(agentIdentities.scope, "global"),
          isNull(agentIdentities.parentAgentId),
        ),
      )
      .get();
    if (!row || row.disabled) {
      throw new HttpError(401, "bad_agent_token", "Agent token is invalid, revoked, or unavailable.");
    }
    const activeMembership = db
      .select({ id: agents.id })
      .from(agents)
      .where(and(eq(agents.identityId, row.identityId), isNull(agents.revokedAt)))
      .get();
    if (!activeMembership) {
      throw new HttpError(401, "bad_agent_token", "Agent token has no active space membership.");
    }
    if (input.ownerUserId && input.ownerUserId !== row.ownerUserId) {
      throw new HttpError(403, "cross_user_claim_forbidden", "Cannot claim a personal runner for another user.");
    }
    return issueRunnerForUser({ id: row.userId, name: row.userName }, input, now);
  }

  /** Authenticates a personal runner daemon strictly by its `ntr_...` token. */
  function authenticateRunner(bearerToken: string | undefined): typeof personalRunners.$inferSelect {
    if (!bearerToken || !bearerToken.startsWith(RUNNER_CONTROL_TOKEN_PREFIX)) {
      throw new HttpError(401, "bad_runner_token", "Valid personal runner token required.");
    }
    const row = db
      .select()
      .from(personalRunners)
      .where(and(eq(personalRunners.tokenHash, hashToken(bearerToken)), isNull(personalRunners.revokedAt)))
      .get();
    if (!row) throw new HttpError(401, "bad_runner_token", "Personal runner token is invalid or unbound.");
    const owner = db.select({ disabled: users.disabled }).from(users).where(eq(users.id, row.ownerUserId)).get();
    if (!owner || owner.disabled) throw new HttpError(401, "bad_runner_token", "Owner account is disabled.");
    return row;
  }

  function expireCommands(runnerId: string, now: number) {
    for (const status of ["pending", "running"] as const) {
      db.update(runnerCommands)
        .set({ status: "failed", payload: {}, error: "Key login confirmation timed out", updatedAt: new Date(now), finishedAt: new Date(now) })
        .where(and(
          eq(runnerCommands.runnerId, runnerId),
          inArray(runnerCommands.type, KEY_LOGIN_TYPES),
          eq(runnerCommands.status, status),
          lte(runnerCommands.createdAt, new Date(now - (status === "pending" ? KEY_PICKUP_MS : RUNNER_CONFIRM_MS))),
        )).run();
    }
    db.update(runnerCommands)
      .set({ status: "failed", error: "Runner confirmation timed out", updatedAt: new Date(now), finishedAt: new Date(now) })
      .where(and(
        eq(runnerCommands.runnerId, runnerId),
        inArray(runnerCommands.type, ["runner_update", "runner_restart"]),
        inArray(runnerCommands.status, ["pending", "running"]),
        lte(runnerCommands.createdAt, new Date(now - RUNNER_CONFIRM_MS)),
      )).run();
  }

  function pendingForRunner(runnerId: string, now = Date.now()): RunnerCommandInfo[] {
    expireCommands(runnerId, now);
    const rows = db
      .select()
      .from(runnerCommands)
      .where(and(eq(runnerCommands.runnerId, runnerId), eq(runnerCommands.status, "pending")))
      .orderBy(runnerCommands.createdAt)
      .limit(20)
      .all();
    return rows.map((r) => toCommandInfo(r, { includeSensitivePayload: true }));
  }

  function heartbeat(
    runner: typeof personalRunners.$inferSelect,
    input: RunnerHeartbeatInput,
    now = Date.now(),
  ): { runner: PersonalRunnerInfo; commands: RunnerCommandInfo[]; cliSessionCleanups: import("@nootion/shared").CliSessionCleanupInfo[] } {
    const nowDate = new Date(now);
    const patch: Partial<typeof personalRunners.$inferInsert> = {
      status: "online",
      lastSeenAt: nowDate,
      updatedAt: nowDate,
    };
    if (input.machine?.trim()) patch.machine = input.machine.trim();
    if (input.platform !== undefined) patch.platform = input.platform;
    if (input.arch !== undefined) patch.arch = input.arch;
    if (input.runnerVersion !== undefined) patch.runnerVersion = input.runnerVersion;
    if (input.cliTools) patch.cliTools = sanitizeCliTools(input.cliTools);
    if (input.workspaceConfig !== undefined) patch.workspaceConfig = sanitizeWorkspaceConfig(input.workspaceConfig);
    db.update(personalRunners).set(patch).where(eq(personalRunners.id, runner.id)).run();
    const boot = input.bootedAt?.trim() || "";
    const previousBoot = runnerBoots.get(runner.id);
    if (boot) runnerBoots.set(runner.id, boot);
    const commands = pendingForRunner(runner.id, now);
    if (boot) settleRestartCommands(runner.id, nowDate, boot, previousBoot, input.runnerVersion);
    const fresh = db.select().from(personalRunners).where(eq(personalRunners.id, runner.id)).get()!;
    return { runner: toRunnerInfo(fresh, now), commands, cliSessionCleanups: pendingCleanupsForRunner(app, runner.id) };
  }

  /** Marks a restart or update finished once the runner is back, so the page does not keep a spinner. */
  function settleRestartCommands(runnerId: string, nowDate: Date, boot: string, previousBoot?: string, version?: string | null) {
    const open = db
      .select()
      .from(runnerCommands)
      .where(
        and(
          eq(runnerCommands.runnerId, runnerId),
          inArray(runnerCommands.type, ["runner_update", "runner_restart"]),
          or(
            eq(runnerCommands.status, "running"),
            and(eq(runnerCommands.status, "failed"),
              eq(runnerCommands.error, "Runner confirmation timed out")),
          ),
        ),
      )
      .all();
    for (const row of open) {
      const origin = row.result?.bootedAt ?? previousBoot;
      if (typeof origin !== "string" || !(Date.parse(boot) > Date.parse(origin))) continue;
      const expected = row.result?.nextHash;
      // A delayed heartbeat can still prove that the exact staged build started.
      if (row.status === "failed" && (!row.result?.bootedAt ||
        (row.type === "runner_update" && (typeof expected !== "string" || !expected)))) continue;
      if (row.type === "runner_update" && typeof expected === "string" && expected && expected.slice(0, 12) !== version) continue;
      if (row.result?.staging === true) continue;
      db.update(runnerCommands)
        .set({
          status: "succeeded",
          error: null,
          progress: row.type === "runner_update" ? "Runner is back after update" : "Runner is back after restart",
          finishedAt: nowDate,
          updatedAt: nowDate,
        })
        .where(eq(runnerCommands.id, row.id))
        .run();
    }
  }

  async function pollCommands(
    runner: typeof personalRunners.$inferSelect,
    timeoutMs = 20_000,
    signal?: AbortSignal,
  ): Promise<{ commands: RunnerCommandInfo[]; cliSessionCleanups: import("@nootion/shared").CliSessionCleanupInfo[] }> {
    const nowDate = new Date();
    db.update(personalRunners)
      .set({ status: "online", lastSeenAt: nowDate, updatedAt: nowDate })
      .where(eq(personalRunners.id, runner.id))
      .run();
    const immediate = pendingForRunner(runner.id);
    const cleanups = pendingCleanupsForRunner(app, runner.id);
    if (immediate.length > 0 || cleanups.length > 0 || stopped || timeoutMs <= 0) return { commands: immediate, cliSessionCleanups: cleanups };

    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", finish);
        const set = waiters.get(runner.id);
        set?.delete(finish);
        if (set && set.size === 0) waiters.delete(runner.id);
        resolve();
      };
      const timer = setTimeout(finish, Math.min(timeoutMs, 25_000));
      timer.unref?.();
      signal?.addEventListener("abort", finish, { once: true });
      let set = waiters.get(runner.id);
      if (!set) {
        set = new Set();
        waiters.set(runner.id, set);
      }
      set.add(finish);
    });

    // Re-check runner wasn't revoked while waiting.
    const stillActive = db
      .select({ id: personalRunners.id })
      .from(personalRunners)
      .where(and(eq(personalRunners.id, runner.id), isNull(personalRunners.revokedAt)))
      .get();
    return {
      commands: stillActive ? pendingForRunner(runner.id) : [],
      cliSessionCleanups: stillActive ? pendingCleanupsForRunner(app, runner.id) : [],
    };
  }

  function updateCommandFromRunner(
    runner: typeof personalRunners.$inferSelect,
    commandId: string,
    input: RunnerCommandUpdateInput,
    now = Date.now(),
  ): { command: RunnerCommandInfo } {
    const row = db
      .select()
      .from(runnerCommands)
      .where(and(eq(runnerCommands.id, commandId), eq(runnerCommands.runnerId, runner.id)))
      .get();
    if (!row) throw notFound();

    if (Number.isFinite(runnerCommandTimeout(row.type, row.status))) {
      if (TERMINAL_STATUSES.has(row.status)) return { command: toCommandInfo(row) };
      if (now - row.createdAt.getTime() >= runnerCommandTimeout(row.type, row.status)) {
        expireCommands(runner.id, now);
        return { command: getCommandForOwner(runner.ownerUserId, commandId) };
      }
    }
    const nowDate = new Date(now);
    const nextLogs = input.appendLogs
      ? `${row.logs}${redactSecrets(input.appendLogs)}`.slice(-MAX_LOGS_CHARS)
      : row.logs;
    const isTerminal = TERMINAL_STATUSES.has(input.status);
    // Once a callback replay finishes, clear the raw callbackUrl from DB payload so OAuth codes are not retained at rest.
    const nextPayload =
      (isTerminal && row.type === "account_login_callback") ||
      row.type === "account_login_key" ||
      row.type === "account_login_gateway" ||
      (isTerminal && row.type === "account_login_start")
        ? publicCommandPayload(row.type, row.payload)
        : row.payload;

    db.update(runnerCommands)
      .set({
        status: input.status,
        payload: nextPayload,
        ...(input.progress !== undefined ? { progress: redactSecrets(input.progress).slice(0, 400) } : {}),
        logs: nextLogs,
        ...(input.authUrl !== undefined ? { authUrl: input.authUrl } : {}),
        ...(input.result !== undefined ? { result: input.result } : {}),
        ...(input.error !== undefined ? { error: input.error ? redactSecrets(input.error).slice(0, 1500) : null } : {}),
        updatedAt: nowDate,
        ...(isTerminal ? { finishedAt: nowDate } : {}),
      })
      .where(eq(runnerCommands.id, row.id))
      .run();

    const runnerPatch: Partial<typeof personalRunners.$inferInsert> = {
      status: "online",
      lastSeenAt: nowDate,
      updatedAt: nowDate,
    };
    if (input.cliTools) runnerPatch.cliTools = sanitizeCliTools(input.cliTools);
    if (input.workspaceConfig !== undefined) runnerPatch.workspaceConfig = sanitizeWorkspaceConfig(input.workspaceConfig);
    db.update(personalRunners).set(runnerPatch).where(eq(personalRunners.id, runner.id)).run();

    const updated = db.select().from(runnerCommands).where(eq(runnerCommands.id, row.id)).get()!;
    return { command: toCommandInfo(updated) };
  }

  /** The owner's disconnected or removed CLI agent, when it can be brought back by a login of this kind. */
  function revokedIdentity(userId: string, kind: string, identityId: unknown) {
    if (typeof identityId !== "string") return undefined;
    const row = db.select().from(agentIdentities).where(and(eq(agentIdentities.id, identityId), eq(agentIdentities.ownerUserId, userId))).get();
    return row?.revokedAt && !row.purgedAt && row.scope === "global" && row.kind === kind ? row : undefined;
  }

  /** The agent a login was started for. None when another account signed in, or that account already has a live agent. */
  function identityToRestore(runner: typeof personalRunners.$inferSelect, input: RunnerAccountConnectInput) {
    if (!input.loginCommandId) return undefined;
    const command = db
      .select({ payload: runnerCommands.payload })
      .from(runnerCommands)
      .where(and(eq(runnerCommands.id, input.loginCommandId), eq(runnerCommands.runnerId, runner.id), eq(runnerCommands.ownerUserId, runner.ownerUserId)))
      .get();
    const identity = revokedIdentity(runner.ownerUserId, input.kind, command?.payload.restoreIdentityId);
    if (!identity) return undefined;
    const fingerprintOf = (row: typeof identity) => row.accountFingerprint ?? row.plan?.account?.fingerprint ?? null;
    const signedIn = input.fingerprint?.trim() || null;
    const before = fingerprintOf(identity);
    if (before && before !== signedIn) return undefined;
    const live = db
      .select()
      .from(agentIdentities)
      .where(and(eq(agentIdentities.ownerUserId, runner.ownerUserId), eq(agentIdentities.kind, identity.kind), isNull(agentIdentities.revokedAt)))
      .all();
    return signedIn && live.some((row) => fingerprintOf(row) === signedIn) ? undefined : identity;
  }

  /** Connects a newly logged-in isolated CLI account on behalf of the runner's owner without requiring another pairing code. */
  function connectRunnerAccount(runner: typeof personalRunners.$inferSelect, input: RunnerAccountConnectInput) {
    const ownerSpaces = memberWorkspaceIds(db, runner.ownerUserId);
    const chosenSpaces = input.spaceIds?.length
      ? [...new Set(input.spaceIds)].filter((id) => Boolean(getWorkspaceRole(db, runner.ownerUserId, id)))
      : ownerSpaces;
    if (!chosenSpaces.length) throw new HttpError(403, "forbidden", "Owner has no accessible spaces.");

    const restored = identityToRestore(runner, input);
    // Back to the spaces it was in when it was disconnected, and running: the pause came with the removal.
    const restoredRows = restored
      ? db
          .select()
          .from(agents)
          .where(eq(agents.identityId, restored.id))
          .all()
          .filter((row) => row.revokedAt && row.revokedAt >= restored.revokedAt! && ownerSpaces.includes(row.spaceId))
      : [];
    if (restoredRows.length)
      db.update(agents).set({ paused: false, pausedReason: null }).where(inArray(agents.id, restoredRows.map((row) => row.id))).run();

    const nameOf = new Map(
      db
        .select({ id: workspaces.id, name: workspaces.name })
        .from(workspaces)
        .all()
        .map((w) => [w.id, w.name]),
    );

    const { token, memberships } = app.agentCollab.connectAgent(restoredRows.length ? restoredRows.map((row) => row.spaceId) : chosenSpaces, runner.ownerUserId, {
      kind: input.kind,
      name: input.label,
      chosenName: !restored,
      restoreIdentityId: restored?.id,
      previousTokens: input.previousTokens,
      newSpaces: restored?.newSpaces ?? input.newSpaces ?? true,
      accountFingerprint: input.fingerprint?.trim() || undefined,
    });
    const primaryAgent = memberships[0]!;
    // Bind this identity and runner account record explicitly to the personal runner so accounts stay grouped under their Runner.
    db.update(agentIdentities).set({ runnerId: runner.id }).where(eq(agentIdentities.id, primaryAgent.identityId)).run();
    const nowDate = new Date();
    const existingAcct = db
      .select()
      .from(runnerAccounts)
      .where(
        and(
          eq(runnerAccounts.ownerUserId, runner.ownerUserId),
          eq(runnerAccounts.machine, runner.machine),
          eq(runnerAccounts.accountId, input.accountId),
        ),
      )
      .get();
    const environment = input.environment ?? "isolated";
    const sanitizedLabel = redactSecrets(input.label).slice(0, 120);
    const sanitizedHandle = input.maskedHandle ? redactSecrets(input.maskedHandle).slice(0, 120) : null;
    if (existingAcct) {
      db.update(runnerAccounts)
        .set({
          runnerId: runner.id,
          label: sanitizedLabel,
          kind: input.kind,
          environment,
          agentId: primaryAgent.id,
          enabled: true,
          state: "offline",
          desiredAction: null,
          deletedAt: null,
          purgedAt: null,
          clearOnDelete: false,
          maskedHandle: sanitizedHandle ?? existingAcct.maskedHandle,
          fingerprint: input.fingerprint?.trim() || existingAcct.fingerprint,
          lastHeartbeatAt: existingAcct.lastHeartbeatAt,
          updatedAt: nowDate,
        })
        .where(eq(runnerAccounts.id, existingAcct.id))
        .run();
      if (input.loginCommandId) {
        const login = db.select({ payload: runnerCommands.payload }).from(runnerCommands).where(eq(runnerCommands.id, input.loginCommandId)).get();
        persistAccountProxy(existingAcct.id, login?.payload.proxy, existingAcct);
      }
    } else {
      const id = randomUUID();
      db.insert(runnerAccounts)
        .values({
          id,
          ownerUserId: runner.ownerUserId,
          accountId: input.accountId,
          label: sanitizedLabel,
          kind: input.kind,
          environment,
          machine: runner.machine,
          runnerId: runner.id,
          agentId: primaryAgent.id,
          enabled: true,
          state: "offline",
          desiredAction: null,
          clearOnDelete: false,
          maskedHandle: sanitizedHandle,
          fingerprint: input.fingerprint?.trim() || null,
          quota: null,
          plan: null,
          lastHeartbeatAt: null,
          deletedAt: null,
          createdAt: nowDate,
          updatedAt: nowDate,
        })
        .run();
      if (input.loginCommandId) {
        const login = db.select({ payload: runnerCommands.payload }).from(runnerCommands).where(eq(runnerCommands.id, input.loginCommandId)).get();
        persistAccountProxy(id, login?.payload.proxy, null);
      }
    }
    for (const id of chosenSpaces) app.liveEvents.notifyAgentsChanged(id);
    return {
      baseUrl: app.config.appUrl,
      token,
      agent: primaryAgent,
      spaces: memberships.map((m) => ({ id: m.spaceId, name: nameOf.get(m.spaceId) ?? "" })),
    };
  }

  /** Lists ONLY the signed-in owner's personal runners and recent commands (strictly private, never shared). */
  function listForOwner(userId: string, now = Date.now()): { runners: PersonalRunnerInfo[]; commands: RunnerCommandInfo[] } {
    const rows = db
      .select()
      .from(personalRunners)
      .where(and(eq(personalRunners.ownerUserId, userId), isNull(personalRunners.revokedAt)))
      .orderBy(desc(personalRunners.lastSeenAt), desc(personalRunners.createdAt))
      .all();
    const runnerIds = rows.map((r) => r.id);
    for (const id of runnerIds) expireCommands(id, now);
    const cmds = runnerIds.length
      ? db
          .select()
          .from(runnerCommands)
          .where(and(eq(runnerCommands.ownerUserId, userId), inArray(runnerCommands.runnerId, runnerIds)))
          .orderBy(desc(runnerCommands.createdAt))
          .limit(MAX_RECENT_COMMANDS)
          .all()
      : [];
    return {
      runners: rows.map((r) => toRunnerInfo(r, now)),
      commands: cmds.map((c) => toCommandInfo(c)),
    };
  }

  function getCommandForOwner(userId: string, commandId: string): RunnerCommandInfo {
    const row = db
      .select()
      .from(runnerCommands)
      .where(and(eq(runnerCommands.id, commandId), eq(runnerCommands.ownerUserId, userId)))
      .get();
    if (!row) throw notFound();
    if (Number.isFinite(runnerCommandTimeout(row.type, row.status)) && !TERMINAL_STATUSES.has(row.status)) {
      const now = Date.now();
      if (now - row.createdAt.getTime() >= runnerCommandTimeout(row.type, row.status)) {
        expireCommands(row.runnerId, now);
        return toCommandInfo(db.select().from(runnerCommands).where(eq(runnerCommands.id, row.id)).get()!);
      }
    }
    return toCommandInfo(row);
  }

  /** Renames one of the owner's personal runners. Heartbeats do not overwrite this name. */
  function renameRunner(userId: string, runnerId: string, name: string, now = Date.now()): PersonalRunnerInfo {
    const runner = db
      .select()
      .from(personalRunners)
      .where(and(eq(personalRunners.id, runnerId), eq(personalRunners.ownerUserId, userId), isNull(personalRunners.revokedAt)))
      .get();
    if (!runner) throw notFound();
    const next = name.trim().slice(0, 60);
    if (!next) throw new HttpError(400, "bad_name", "Runner name is required.");
    db.update(personalRunners).set({ name: next, updatedAt: new Date(now) }).where(eq(personalRunners.id, runner.id)).run();
    return toRunnerInfo({ ...runner, name: next, updatedAt: new Date(now) }, now);
  }

  /** Enqueues a whitelisted control command for one of the owner's personal runners. */
  function enqueueCommand(userId: string, runnerId: string, input: RunnerCommandCreateInput, now = Date.now()): RunnerCommandInfo {
    const runner = db
      .select()
      .from(personalRunners)
      .where(and(eq(personalRunners.id, runnerId), eq(personalRunners.ownerUserId, userId), isNull(personalRunners.revokedAt)))
      .get();
    if (!runner) throw notFound();

    if (input.type === "runner_update" || input.type === "runner_restart") {
      expireCommands(runnerId, now);
      const active = db.select().from(runnerCommands).where(and(
        eq(runnerCommands.runnerId, runnerId),
        inArray(runnerCommands.type, ["runner_update", "runner_restart"]),
        inArray(runnerCommands.status, ["pending", "running"]),
      )).get();
      if (active?.type === input.type) return toCommandInfo(active);
      if (active) throw new HttpError(409, "runner_busy", "Runner maintenance in progress");
    }

    // Extra validation for callback/cancel: target loginCommandId must belong to the same owner & runner.
    if (input.type === "account_login_callback" || input.type === "account_login_cancel") {
      const loginCmd = db
        .select()
        .from(runnerCommands)
        .where(
          and(
            eq(runnerCommands.id, input.loginCommandId),
            eq(runnerCommands.ownerUserId, userId),
            eq(runnerCommands.runnerId, runner.id),
            input.type === "account_login_cancel"
              ? inArray(runnerCommands.type, ["account_login_start", ...KEY_LOGIN_TYPES])
              : eq(runnerCommands.type, "account_login_start"),
          ),
        )
        .get();
      if (!loginCmd) throw new HttpError(404, "login_session_not_found", "Active remote login session not found.");
      if (KEY_LOGIN_TYPES.includes(loginCmd.type)) {
        // A claimed key has already left the queue. Never send an OAuth cancel for it.
        if (loginCmd.status === "pending") {
          db.update(runnerCommands).set({
            status: "canceled", payload: {}, updatedAt: new Date(now), finishedAt: new Date(now),
          }).where(and(eq(runnerCommands.id, loginCmd.id), eq(runnerCommands.status, "pending"))).run();
        }
        return getCommandForOwner(userId, loginCmd.id);
      }
      if (input.type === "account_login_callback") {
        // Double-check strict loopback validation against SSRF.
        if (!parseLoopbackCallbackUrl(input.callbackUrl)) {
          throw new HttpError(400, "invalid_callback_url", "Callback URL must be an HTTP loopback address.");
        }
      }
    }

    if ("restoreIdentityId" in input && input.restoreIdentityId && !revokedIdentity(userId, input.kind, input.restoreIdentityId))
      throw new HttpError(404, "agent_not_restorable", "This agent is not among your disconnected agents of this CLI.");

    const { type, ...rest } = input;
    const nowDate = new Date(now);
    const id = randomUUID();
    db.insert(runnerCommands)
      .values({
        id,
        runnerId: runner.id,
        ownerUserId: userId,
        type,
        payload: rest as Record<string, unknown>,
        status: "pending",
        progress: "",
        logs: "",
        authUrl: null,
        result: null,
        error: null,
        createdAt: nowDate,
        updatedAt: nowDate,
        finishedAt: null,
      })
      .run();

    wake(runner.id);
    const created = db.select().from(runnerCommands).where(eq(runnerCommands.id, id)).get()!;
    return toCommandInfo(created);
  }

  /** Unbinds a personal runner (only by its owner) and wakes it so it stops cleanly. */
  function unbindRunner(userId: string, runnerId: string, now = Date.now()): { ok: true } {
    const runner = db
      .select()
      .from(personalRunners)
      .where(and(eq(personalRunners.id, runnerId), eq(personalRunners.ownerUserId, userId), isNull(personalRunners.revokedAt)))
      .get();
    if (!runner) throw notFound();
    const nowDate = new Date(now);
    db.insert(runnerCommands)
      .values({
        id: randomUUID(),
        runnerId: runner.id,
        ownerUserId: userId,
        type: "runner_unbind",
        payload: {},
        status: "pending",
        progress: "",
        logs: "",
        authUrl: null,
        result: null,
        error: null,
        createdAt: nowDate,
        updatedAt: nowDate,
        finishedAt: null,
      })
      .run();
    db.update(personalRunners)
      .set({ status: "offline", revokedAt: nowDate, updatedAt: nowDate })
      .where(eq(personalRunners.id, runner.id))
      .run();
    wake(runner.id);
    return { ok: true };
  }

  /**
   * Asks the owner's runner to read one allowed file. Not offered on the public command API:
   * only the file viewer uses it, and the body is returned to that viewer alone.
   */
  function enqueueFileRead(userId: string, runnerId: string, filePath: string, now = Date.now(), repo?: string | null): RunnerCommandInfo {
    const runner = db
      .select()
      .from(personalRunners)
      .where(and(eq(personalRunners.id, runnerId), eq(personalRunners.ownerUserId, userId), isNull(personalRunners.revokedAt)))
      .get();
    if (!runner) throw notFound();
    const pathValue = filePath.trim();
    if (!pathValue || pathValue.length > 500 || pathValue.includes("\0")) {
      throw new HttpError(400, "invalid_path", "Invalid file path.");
    }
    const nowDate = new Date(now);
    const id = randomUUID();
    db.insert(runnerCommands)
      .values({
        id,
        runnerId: runner.id,
        ownerUserId: userId,
        type: "workspace_file_read",
        payload: { path: pathValue, ...(repo?.trim() ? { repo: repo.trim() } : {}) },
        status: "pending",
        progress: "",
        logs: "",
        authUrl: null,
        result: null,
        error: null,
        createdAt: nowDate,
        updatedAt: nowDate,
        finishedAt: null,
      })
      .run();
    wake(runner.id);
    return toCommandInfo(db.select().from(runnerCommands).where(eq(runnerCommands.id, id)).get()!);
  }

  /** Waits until a command finishes, returning the stored result including a file body. */
  async function waitForCommand(userId: string, commandId: string, timeoutMs: number): Promise<RunnerCommandInfo> {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      const row = db
        .select()
        .from(runnerCommands)
        .where(and(eq(runnerCommands.id, commandId), eq(runnerCommands.ownerUserId, userId)))
        .get();
      if (!row) throw notFound();
      if (TERMINAL_STATUSES.has(row.status)) {
        return { ...toCommandInfo(row), result: row.result ?? null };
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    throw new HttpError(504, "runner_timeout", "The runner did not return the file in time.");
  }

  /** Dispatches an account lifecycle command to the owner's online personal runner on that machine (best-effort acceleration). */
  function dispatchAccountLifecycleIfOnline(
    userId: string,
    machine: string,
    accountId: string,
    action: "start" | "stop" | "restart" | "delete",
    opts?: { clearLocalConfig?: boolean },
    now = Date.now(),
  ): RunnerCommandInfo | null {
    const candidates = db
      .select()
      .from(personalRunners)
      .where(and(eq(personalRunners.ownerUserId, userId), isNull(personalRunners.revokedAt)))
      .all();
    const target =
      candidates.find((r) => machine && r.machine === machine && toRunnerInfo(r, now).status === "online") ??
      (candidates.length === 1 && toRunnerInfo(candidates[0]!, now).status === "online" ? candidates[0]! : null);
    if (!target) return null;
    const cmdInput: RunnerCommandCreateInput =
      action === "start"
        ? { type: "account_start", accountId }
        : action === "stop"
          ? { type: "account_stop", accountId }
          : action === "restart"
            ? { type: "account_restart", accountId }
            : { type: "account_delete", accountId, ...(opts?.clearLocalConfig !== undefined ? { clearLocalConfig: opts.clearLocalConfig } : {}) };
    return enqueueCommand(userId, target.id, cmdInput, now);
  }

  /**
   * Pushes the latest account proxy to the owner's online runner so a running account can pick it up.
   * @param proxy Full proxy including password, or null to clear.
   */
  function dispatchAccountProxyIfOnline(
    userId: string,
    machine: string,
    accountId: string,
    proxy: RunnerAccountProxyConfig | null,
    now = Date.now(),
  ): RunnerCommandInfo | null {
    const candidates = db
      .select()
      .from(personalRunners)
      .where(and(eq(personalRunners.ownerUserId, userId), isNull(personalRunners.revokedAt)))
      .all();
    const target =
      candidates.find((r) => machine && r.machine === machine && toRunnerInfo(r, now).status === "online") ??
      (candidates.length === 1 && toRunnerInfo(candidates[0]!, now).status === "online" ? candidates[0]! : null);
    if (!target) return null;
    return enqueueCommand(userId, target.id, { type: "account_proxy", accountId, proxy: proxy ?? { protocol: "none" } }, now);
  }

  function stop() {
    stopped = true;
    for (const set of waiters.values()) {
      for (const fn of [...set]) fn();
    }
    waiters.clear();
  }

  return {
    createBindCode,
    getBindCode,
    redeemBindCode,
    claimWithAgentToken,
    authenticateRunner,
    heartbeat,
    pollCommands,
    updateCommandFromRunner,
    connectRunnerAccount,
    listForOwner,
    getCommandForOwner,
    enqueueCommand,
    enqueueFileRead,
    waitForCommand,
    renameRunner,
    unbindRunner,
    dispatchAccountLifecycleIfOnline,
    persistAccountProxy,
    runnerProxyOf,
    dispatchAccountProxyIfOnline,
    wakeRunner: wake,
    stop,
  };
}

export type RunnerControlService = ReturnType<typeof createRunnerControl>;

/** Bootstrap shell script for one-time personal runner binding (works even when 0 CLIs are installed yet). */
export function runnerBindScript(appUrl: string, code: string, shell: "sh" | "ps1"): string {
  if (shell === "ps1") {
    return `$ErrorActionPreference = "Stop"
if (-not (Get-Command node -ErrorAction SilentlyContinue)) { Write-Host "Node.js 20+ is required: https://nodejs.org"; return }
$dir = Join-Path $HOME ".nootion"
New-Item -ItemType Directory -Force -Path $dir | Out-Null
$runner = Join-Path $dir "runner.mjs"
Invoke-WebRequest -UseBasicParsing -Uri "${appUrl}/api/agents/runner.mjs" -OutFile $runner
node $runner bind --url "${appUrl}" --code "${code}"
`;
  }
  return `#!/bin/sh
set -eu
command -v node >/dev/null 2>&1 || { echo "Node.js 20+ is required: https://nodejs.org" >&2; exit 1; }
umask 077
dir="$HOME/.nootion"
mkdir -p "$dir"
curl -fsSL "${appUrl}/api/agents/runner.mjs" -o "$dir/runner.mjs.new"
mv "$dir/runner.mjs.new" "$dir/runner.mjs"
node "$dir/runner.mjs" bind --url "${appUrl}" --code "${code}" "$@"
`;
}
