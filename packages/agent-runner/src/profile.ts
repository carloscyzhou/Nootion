import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentKind } from "@nootion/shared";
import { say } from "./say.js";
import type { ServiceProfile } from "./service.js";

/** Isolated local runner profile for one Nootion user on this machine. */
export interface RunnerProfile {
  profileId: string;
  ownerUserId: string;
  ownerName: string;
  baseUrl: string;
  /** Directory storing agents.json, projects.json, config.json, runner.lock, runner.pid, runner.log, .sessions.json, mcp/. */
  dataDir: string;
  /** Isolated CLI home/config directory for multi-user profiles (omitted for legacy single-user `~/.nootion`). */
  cliConfigDir?: string;
  /** Default workspace repository folder for tasks without a project repo. */
  defaultRepoDir: string;
  /** Service label suffix: "" for legacy single-user default profile, profileId for multi-user isolated profiles. */
  serviceId: string;
  updatedAt: string;
}

interface ProfileIndex {
  profiles: Record<string, RunnerProfile>;
}

const slugify = (text: string): string =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24)
    .replace(/-+$/, "") || "user";

const normalizeBaseUrl = (url: string) => url.trim().replace(/\/+$/, "").toLowerCase();

/** Deterministic, filesystem-safe profile identifier scoped to (baseUrl, ownerUserId). */
export function profileIdFor(baseUrl: string, ownerUserId: string, ownerName = ""): string {
  const hash = createHash("sha256").update(`${normalizeBaseUrl(baseUrl)}::${ownerUserId}`).digest("hex").slice(0, 8);
  return `${slugify(ownerName || "user")}-${hash}`;
}

export const defaultDataDir = (home = os.homedir()) => path.join(home, ".nootion");
const indexPath = (home: string) => path.join(defaultDataDir(home), "profiles.json");

function writePrivateAtomic(file: string, content: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, content, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function readIndex(home: string): ProfileIndex {
  try {
    const raw = JSON.parse(fs.readFileSync(indexPath(home), "utf8")) as Partial<ProfileIndex>;
    return { profiles: raw.profiles && typeof raw.profiles === "object" ? raw.profiles : {} };
  } catch {
    return { profiles: {} };
  }
}

/** True when a profile entry actually belongs to an isolated CLI sub-account (`~/.nootion/accounts/*`). */
export function isManagedAccountProfile(profile: Pick<RunnerProfile, "profileId" | "serviceId" | "dataDir">, home = os.homedir()): boolean {
  if (profile.profileId.startsWith("acct-") || profile.serviceId.startsWith("acct-")) return true;
  const accountsRoot = path.resolve(defaultDataDir(home), "accounts");
  const resolved = path.resolve(profile.dataDir);
  return resolved === accountsRoot || resolved.startsWith(`${accountsRoot}${path.sep}`);
}

/** Removes any polluted sub-account entries (`acct-*`) from `profiles.json`. */
export function pruneAccountProfiles(home = os.homedir()): string[] {
  const index = readIndex(home);
  const removed: string[] = [];
  for (const [id, profile] of Object.entries(index.profiles)) {
    if (isManagedAccountProfile(profile, home)) {
      delete index.profiles[id];
      removed.push(id);
    }
  }
  if (removed.length > 0) writePrivateAtomic(indexPath(home), `${JSON.stringify(index, null, 2)}\n`);
  return removed;
}

export function listProfiles(home = os.homedir()): RunnerProfile[] {
  return Object.values(readIndex(home).profiles)
    .filter((p) => !isManagedAccountProfile(p, home))
    .sort((a, b) => a.profileId.localeCompare(b.profileId));
}

export function registerProfile(home: string, profile: RunnerProfile): void {
  if (isManagedAccountProfile(profile, home)) return;
  const index = readIndex(home);
  for (const [id, existing] of Object.entries(index.profiles)) {
    if (isManagedAccountProfile(existing, home)) delete index.profiles[id];
  }
  index.profiles[profile.profileId] = { ...profile, updatedAt: new Date().toISOString() };
  writePrivateAtomic(indexPath(home), `${JSON.stringify(index, null, 2)}\n`);
}

export function findProfile(home: string, query: string): RunnerProfile | null {
  const needle = query.trim().toLowerCase();
  if (!needle) return null;
  const all = listProfiles(home);
  return (
    all.find((p) => p.profileId.toLowerCase() === needle) ??
    all.find((p) => p.ownerUserId.toLowerCase() === needle) ??
    all.find((p) => p.ownerName.toLowerCase() === needle) ??
    null
  );
}

function legacyOwnerIds(home: string): string[] {
  const file = path.join(defaultDataDir(home), "agents.json");
  if (!fs.existsSync(file)) return [];
  try {
    const store = JSON.parse(fs.readFileSync(file, "utf8")) as { connections?: { ownerUserId?: string; baseUrl?: string }[] };
    return [...new Set((store.connections ?? []).map((c) => c.ownerUserId).filter((v): v is string => Boolean(v)))];
  } catch {
    return [];
  }
}

/**
 * Resolves the isolated data directory for a Nootion user on this machine:
 * - Single-user installs (or reconnecting the same user) keep `~/.nootion/` for backwards compatibility.
 * - Connecting a second distinct Nootion user (or passing `explicitProfile`) automatically allocates
 *   `~/.nootion/users/<profileId>/` with separate credentials, config, lock, logs, sessions, default repo, and OS service.
 */
export function resolveUserProfile(
  home: string,
  opts: { baseUrl: string; ownerUserId: string; ownerName?: string; explicitProfile?: string },
): RunnerProfile {
  const baseUrl = normalizeBaseUrl(opts.baseUrl);
  const existing = listProfiles(home);
  const legacyDir = defaultDataDir(home);
  const withCliDir = (p: RunnerProfile): RunnerProfile =>
    p.serviceId && !p.cliConfigDir ? { ...p, cliConfigDir: path.join(p.dataDir, "cli-home") } : p;

  const matchedList = existing.filter((p) => p.ownerUserId === opts.ownerUserId && normalizeBaseUrl(p.baseUrl) === baseUrl);
  const matched =
    matchedList.find((p) => !p.serviceId || path.resolve(p.dataDir) === path.resolve(legacyDir)) ??
    matchedList[0];

  if (opts.explicitProfile) {
    const explicitId = slugify(opts.explicitProfile);
    const byId = existing.find((p) => p.profileId === explicitId);
    if (byId) {
      if (byId.ownerUserId && opts.ownerUserId && (byId.ownerUserId !== opts.ownerUserId || normalizeBaseUrl(byId.baseUrl) !== baseUrl)) {
        throw new Error(
          say(
            `隔离配置「${explicitId}」已属于另一位 Nootion 用户（${byId.ownerName || byId.ownerUserId}），禁止覆盖。请更换 --profile 名称或不指定 --profile 自动隔离。`,
            `Profile "${explicitId}" already belongs to another Nootion user (${byId.ownerName || byId.ownerUserId}). Choose a different --profile name or omit --profile for automatic isolation.`,
          ),
        );
      }
      return withCliDir({ ...byId, ownerName: opts.ownerName || byId.ownerName });
    }
    // Keep 1:1 mapping per (baseUrl, ownerUserId) so the same user cannot create duplicate profiles/locks.
    if (matched) return withCliDir({ ...matched, ownerName: opts.ownerName || matched.ownerName });
    const dataDir = path.join(legacyDir, "users", explicitId);
    return {
      profileId: explicitId,
      ownerUserId: opts.ownerUserId,
      ownerName: opts.ownerName ?? "",
      baseUrl,
      dataDir,
      cliConfigDir: path.join(dataDir, "cli-home"),
      defaultRepoDir: path.join(home, "Nootion", "users", explicitId),
      serviceId: explicitId,
      updatedAt: new Date().toISOString(),
    };
  }

  if (matched) return withCliDir({ ...matched, ownerName: opts.ownerName || matched.ownerName });

  const profileId = profileIdFor(baseUrl, opts.ownerUserId, opts.ownerName);
  const legacyFile = path.join(legacyDir, "agents.json");
  const legacyOwners = legacyOwnerIds(home);
  const legacyClaimedByOther =
    existing.some((p) => path.resolve(p.dataDir) === path.resolve(legacyDir) && (p.ownerUserId !== opts.ownerUserId || normalizeBaseUrl(p.baseUrl) !== baseUrl)) ||
    (fs.existsSync(legacyFile) && legacyOwners.length > 0 && !legacyOwners.includes(opts.ownerUserId));

  if (!legacyClaimedByOther) {
    return {
      profileId,
      ownerUserId: opts.ownerUserId,
      ownerName: opts.ownerName ?? "",
      baseUrl,
      dataDir: legacyDir,
      defaultRepoDir: path.join(home, "Nootion"),
      serviceId: "",
      updatedAt: new Date().toISOString(),
    };
  }

  const dataDir = path.join(legacyDir, "users", profileId);
  return {
    profileId,
    ownerUserId: opts.ownerUserId,
    ownerName: opts.ownerName ?? "",
    baseUrl,
    dataDir,
    cliConfigDir: path.join(dataDir, "cli-home"),
    defaultRepoDir: path.join(home, "Nootion", "users", profileId),
    serviceId: profileId,
    updatedAt: new Date().toISOString(),
  };
}

/** Isolated CLI & temp environment variables for a multi-user profile (empty for legacy single-user `~/.nootion`). */
export function cliEnvForProfile(
  profile: Pick<RunnerProfile, "profileId" | "serviceId" | "dataDir" | "cliConfigDir">,
): Record<string, string> {
  if (!profile.serviceId) return {};
  const cliConfigDir = profile.cliConfigDir ?? path.join(profile.dataDir, "cli-home");
  const defaultPnpmStore =
    process.platform === "darwin"
      ? path.join(os.homedir(), "Library", "pnpm", "store")
      : path.join(os.homedir(), ".local", "share", "pnpm", "store");
  const sharedPnpmStore = process.env.PNPM_STORE_DIR?.trim() || process.env.npm_config_store_dir?.trim() || defaultPnpmStore;
  return {
    NOOTION_PROFILE: profile.profileId,
    NOOTION_DATA_DIR: profile.dataDir,
    NOOTION_CLI_CONFIG_DIR: cliConfigDir,
    CLAUDE_CONFIG_DIR: path.join(cliConfigDir, ".claude"),
    CODEX_HOME: path.join(cliConfigDir, ".codex"),
    GEMINI_CLI_HOME: cliConfigDir,
    COPILOT_HOME: path.join(cliConfigDir, ".copilot"),
    XDG_CONFIG_HOME: path.join(cliConfigDir, ".config"),
    XDG_DATA_HOME: path.join(cliConfigDir, ".local", "share"),
    XDG_CACHE_HOME: path.join(cliConfigDir, ".cache"),
    XDG_STATE_HOME: path.join(cliConfigDir, ".local", "state"),
    PNPM_STORE_DIR: sharedPnpmStore,
    npm_config_store_dir: process.env.npm_config_store_dir || sharedPnpmStore,
    TMPDIR: path.join(profile.dataDir, "tmp"),
  };
}

/** Pre-creates isolated data, CLI config, and temp directories for a multi-user profile. */
export function ensureProfileDirs(
  profile: Pick<RunnerProfile, "profileId" | "serviceId" | "dataDir" | "cliConfigDir">,
): Record<string, string> {
  fs.mkdirSync(profile.dataDir, { recursive: true, mode: 0o700 });
  const env = cliEnvForProfile(profile);
  if (!profile.serviceId) return env;
  for (const key of [
    "NOOTION_CLI_CONFIG_DIR",
    "CLAUDE_CONFIG_DIR",
    "CODEX_HOME",
    "COPILOT_HOME",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_CACHE_HOME",
    "XDG_STATE_HOME",
    "TMPDIR",
  ] as const) {
    const dir = env[key];
    if (dir) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const cliDir = env.NOOTION_CLI_CONFIG_DIR!;
  fs.mkdirSync(path.join(cliDir, ".gemini"), { recursive: true, mode: 0o700 });
  return env;
}

/** ServiceProfile for running a Nootion user's isolated runner via LaunchAgent / systemd / cron / Windows login. */
export function serviceProfileForUser(
  profile: Pick<RunnerProfile, "profileId" | "serviceId" | "dataDir" | "cliConfigDir">,
): ServiceProfile | undefined {
  if (!profile.serviceId) return undefined;
  return {
    dataDir: profile.dataDir,
    serviceId: profile.serviceId,
    env: cliEnvForProfile(profile),
  };
}

/**
 * Writes an isolated per-user MCP server configuration file inside `dataDir/mcp/` so multiple Nootion users
 * sharing the same CLI binary (e.g. Claude Code) never overwrite each other's `nootion-agent` auth token.
 */
export function writeUserMcpConfig(dataDir: string, kind: AgentKind, baseUrl: string, token: string): string | null {
  const url = `${baseUrl.replace(/\/+$/, "")}/mcp`;
  if (kind === "claude-code") {
    const file = path.join(dataDir, "mcp", "claude.json");
    const content = JSON.stringify(
      {
        mcpServers: {
          "nootion-agent": {
            type: "http",
            url,
            headers: { Authorization: `Bearer ${token}` },
          },
        },
      },
      null,
      2,
    );
    writePrivateAtomic(file, `${content}\n`);
    return file;
  }
  return null;
}

/** Returns true when more than one Nootion user profile is configured on this machine. */
export const isMultiUserHost = (home = os.homedir()): boolean => listProfiles(home).length > 1;
