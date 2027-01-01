import { execFile, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AGENT_CLI_KINDS, isBuiltInCli, redactSecrets, type AgentCliKind, type RunnerCliToolInfo } from "@nootion/shared";
import { cliEnv, enrichedPath, findCli } from "./clis.js";

export type CliFailureCode =
  | "http_404"
  | "network"
  | "permission"
  | "missing_dependency"
  | "unsupported_platform"
  | "binary_not_found"
  | "exit_failed";

export interface WhitelistedCliSpec {
  binary: string;
  officialSource: string;
  versionArgs: readonly string[];
  supportedPlatforms: readonly NodeJS.Platform[];
  supportedArchs: readonly string[];
  /** Rejects musl libc Linux distributions (e.g. Alpine) when native builds require glibc. */
  rejectLinuxMusl?: boolean;
  npmPackage?: string;
  minNodeMajor?: number;
  /** Built-in self-upgrade args when installed as a native standalone binary rather than global npm package. */
  nativeUpgradeArgs?: readonly string[];
  /** Fixed official HTTPS installer script URLs (never user-supplied). */
  unixScriptUrl?: string;
  windowsScriptUrl?: string;
  /** Whether re-running the official installer script cleanly upgrades an existing installation. */
  scriptSupportsUpgrade?: boolean;
  /** Official plain-text latest version pointer URLs (primary + fallback). */
  versionTextUrls?: readonly string[];
  /** Official Antigravity JSON manifest base URL (`<base>/<os>_<arch>.json`). */
  antigravityManifestBase?: string;
}

const STANDARD_PLATFORMS: readonly NodeJS.Platform[] = ["darwin", "linux", "win32"];
const STANDARD_ARCHS: readonly string[] = ["x64", "arm64"];

/**
 * Verified official install, upgrade, platform, dependency, and version-probe specs for all 8 built-in CLIs.
 * Strictly hardcoded — no arbitrary shell strings or unverified third-party packages.
 */
export const WHITELISTED_CLI_SPECS: Record<AgentCliKind, WhitelistedCliSpec> = {
  "claude-code": {
    binary: "claude",
    officialSource: "https://github.com/anthropics/claude-code",
    versionArgs: ["--version"],
    supportedPlatforms: STANDARD_PLATFORMS,
    supportedArchs: STANDARD_ARCHS,
    npmPackage: "@anthropic-ai/claude-code",
    minNodeMajor: 18,
    nativeUpgradeArgs: ["update"],
    unixScriptUrl: "https://claude.ai/install.sh",
    windowsScriptUrl: "https://claude.ai/install.ps1",
  },
  codex: {
    binary: "codex",
    officialSource: "https://github.com/openai/codex",
    versionArgs: ["--version"],
    supportedPlatforms: STANDARD_PLATFORMS,
    supportedArchs: STANDARD_ARCHS,
    npmPackage: "@openai/codex",
    minNodeMajor: 16,
  },
  antigravity: {
    binary: "agy",
    officialSource: "https://antigravity.google/cli/install.sh",
    versionArgs: ["--version"],
    supportedPlatforms: STANDARD_PLATFORMS,
    supportedArchs: STANDARD_ARCHS,
    rejectLinuxMusl: true,
    nativeUpgradeArgs: ["update"],
    unixScriptUrl: "https://antigravity.google/cli/install.sh",
    windowsScriptUrl: "https://antigravity.google/cli/install.ps1",
    antigravityManifestBase: "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests",
  },
  "gemini-cli": {
    binary: "gemini",
    officialSource: "https://github.com/google-gemini/gemini-cli",
    versionArgs: ["--version"],
    supportedPlatforms: STANDARD_PLATFORMS,
    supportedArchs: STANDARD_ARCHS,
    npmPackage: "@google/gemini-cli",
    minNodeMajor: 20,
  },
  "grok-build": {
    binary: "grok",
    officialSource: "https://x.ai/cli/unified/install.sh",
    versionArgs: ["--version"],
    supportedPlatforms: STANDARD_PLATFORMS,
    supportedArchs: STANDARD_ARCHS,
    unixScriptUrl: "https://x.ai/cli/unified/install.sh",
    windowsScriptUrl: "https://x.ai/cli/unified/install.ps1",
    scriptSupportsUpgrade: true,
    versionTextUrls: ["https://x.ai/cli/unified/latest", "https://storage.googleapis.com/grok-build-public-artifacts/cli/unified/latest"],
  },
  copilot: {
    binary: "copilot",
    officialSource: "https://github.com/github/copilot-cli",
    versionArgs: ["--version"],
    supportedPlatforms: STANDARD_PLATFORMS,
    supportedArchs: STANDARD_ARCHS,
    npmPackage: "@github/copilot",
    minNodeMajor: 18,
    nativeUpgradeArgs: ["update"],
  },
  "qwen-code": {
    binary: "qwen",
    officialSource: "https://github.com/QwenLM/qwen-code",
    versionArgs: ["--version"],
    supportedPlatforms: STANDARD_PLATFORMS,
    supportedArchs: STANDARD_ARCHS,
    npmPackage: "@qwen-code/qwen-code",
    minNodeMajor: 22,
  },
  opencode: {
    binary: "opencode",
    officialSource: "https://github.com/anomalyco/opencode",
    versionArgs: ["--version"],
    supportedPlatforms: STANDARD_PLATFORMS,
    supportedArchs: STANDARD_ARCHS,
    npmPackage: "@opencode/cli",
    minNodeMajor: 18,
    nativeUpgradeArgs: ["upgrade"],
    unixScriptUrl: "https://opencode.ai/install",
  },
};

const SEMVER_RE = /\bv?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/;

/** Extracts a semantic version string (e.g. `2.1.358`) from CLI `--version` output. */
export function parseSemver(text: string): string | null {
  const m = text.match(SEMVER_RE);
  return m?.[1] ?? null;
}

/** Compares two `major.minor.patch` versions; returns >0 if `a > b`, <0 if `a < b`, 0 if equal. */
export function compareSemver(a: string, b: string): number {
  const parse = (v: string) => {
    const core = v.split(/[-+]/)[0] ?? "";
    const parts = core.split(".").map((n) => Number.parseInt(n, 10) || 0);
    return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0] as const;
  };
  const [a0, a1, a2] = parse(a);
  const [b0, b1, b2] = parse(b);
  if (a0 !== b0) return a0 - b0;
  if (a1 !== b1) return a1 - b1;
  return a2 - b2;
}

function parseNodeMajor(version = process.versions.node): number {
  return Number.parseInt(version.split(".")[0] ?? "0", 10) || 0;
}

function findExecutable(names: readonly string[], home: string, platform: NodeJS.Platform = process.platform): string | null {
  const pathDirs = enrichedPath(process.env.PATH ?? "", home).split(path.delimiter).filter(Boolean);
  const unixFallbacks = platform === "win32" ? [] : ["/bin", "/usr/bin", "/usr/local/bin", "/opt/homebrew/bin"];
  for (const dir of [...new Set([...pathDirs, ...unixFallbacks])]) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      try {
        if (!fs.statSync(candidate).isFile()) continue;
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      } catch {
        // Keep searching.
      }
    }
  }
  return null;
}

function findNpmBinary(home: string, platform: NodeJS.Platform = process.platform): string | null {
  return findExecutable(platform === "win32" ? ["npm.cmd", "npm.exe"] : ["npm"], home, platform);
}

function detectLinuxMusl(platform: NodeJS.Platform): boolean {
  if (platform !== "linux") return false;
  if (fs.existsSync("/lib/libc.musl-x86_64.so.1") || fs.existsSync("/lib/libc.musl-aarch64.so.1")) return true;
  try {
    const res = spawnSync("ldd", ["--version"], { encoding: "utf8", timeout: 2_000 });
    return /musl/i.test(`${res.stdout ?? ""}\n${res.stderr ?? ""}`);
  } catch {
    return false;
  }
}

export interface CliCommandResolution {
  method: "npm" | "script" | "native";
  binary: string;
  args: string[];
  display: string;
  scriptUrl?: string;
}

export interface CliPreflightResult {
  supported: boolean;
  command: CliCommandResolution | null;
  reason?: string;
  errorCode?: CliFailureCode;
}

export interface CliResolveOptions {
  home?: string;
  binaryPath?: string | null;
  npmBinary?: string | null;
  platform?: NodeJS.Platform;
  arch?: string;
  nodeMajor?: number;
  isLinuxMusl?: boolean;
  hasBash?: boolean;
  hasDownloader?: boolean;
  hasPowerShell?: boolean;
}

/**
 * Performs platform, architecture, musl, Node/npm, and installer dependency preflight for a whitelisted CLI.
 * Never returns `supported: true` without verifying platform compatibility and required runtime tools.
 */
export function preflightCliAction(
  action: "install" | "upgrade",
  kind: string,
  opts?: CliResolveOptions,
): CliPreflightResult {
  if (!isBuiltInCli(kind)) {
    return { supported: false, command: null, errorCode: "unsupported_platform", reason: `CLI "${kind}" is not in the supported whitelist.` };
  }
  const spec = WHITELISTED_CLI_SPECS[kind];
  const platform = opts?.platform ?? process.platform;
  const arch = opts?.arch ?? process.arch;
  const home = opts?.home ?? os.homedir();
  const nodeMajor = opts?.nodeMajor ?? parseNodeMajor();
  const isMusl = opts?.isLinuxMusl ?? detectLinuxMusl(platform);

  if (!spec.supportedPlatforms.includes(platform) || !spec.supportedArchs.includes(arch)) {
    return {
      supported: false,
      command: null,
      errorCode: "unsupported_platform",
      reason: `${kind} does not support ${platform}/${arch} (supported: ${spec.supportedPlatforms.join("/")}, ${spec.supportedArchs.join("/")}).`,
    };
  }
  if (spec.rejectLinuxMusl && platform === "linux" && isMusl) {
    return {
      supported: false,
      command: null,
      errorCode: "unsupported_platform",
      reason: `${kind} requires glibc-based Linux; musl libc (e.g. Alpine) is not supported.`,
    };
  }

  const existingBinary = opts?.binaryPath !== undefined ? opts.binaryPath : findCli(kind, home);

  // 1. Native self-update for installed non-npm binaries (e.g. ~/.local/bin/claude, ~/.local/bin/agy, opencode).
  if (action === "upgrade" && existingBinary && spec.nativeUpgradeArgs) {
    let resolved = existingBinary;
    try {
      resolved = fs.realpathSync(existingBinary);
    } catch {
      // Keep original path if symlink cannot be resolved.
    }
    const isNpmInstall = resolved.includes(`${path.sep}node_modules${path.sep}`) || resolved.includes("/node_modules/");
    if (!isNpmInstall || !spec.npmPackage) {
      return {
        supported: true,
        command: {
          method: "native",
          binary: existingBinary,
          args: [...spec.nativeUpgradeArgs],
          display: `${path.basename(existingBinary)} ${spec.nativeUpgradeArgs.join(" ")}`,
        },
      };
    }
  }

  // 2. Official npm package (verified packages with Node engine floor check).
  let npmError: string | undefined;
  if (spec.npmPackage) {
    const npmBin = opts?.npmBinary !== undefined ? opts.npmBinary : findNpmBinary(home, platform);
    if (!npmBin) {
      npmError = `Missing npm in PATH (required to ${action} ${spec.npmPackage}).`;
    } else if (spec.minNodeMajor && nodeMajor < spec.minNodeMajor) {
      npmError = `${kind} requires Node.js >= ${spec.minNodeMajor} (current: v${nodeMajor}).`;
    } else {
      return {
        supported: true,
        command: {
          method: "npm",
          binary: npmBin,
          args: ["install", "-g", `${spec.npmPackage}@latest`],
          display: `npm install -g ${spec.npmPackage}@latest`,
        },
      };
    }
  }

  // 3. Official standalone installer script (Grok Build, Antigravity, or Unix/Windows fallback for Claude/OpenCode).
  const scriptUrl = platform === "win32" ? spec.windowsScriptUrl : spec.unixScriptUrl;
  const allowScript = Boolean(scriptUrl) && (action === "install" || Boolean(spec.scriptSupportsUpgrade) || !spec.npmPackage);
  if (allowScript && scriptUrl) {
    if (platform === "win32") {
      const ps = opts?.hasPowerShell === false ? null : opts?.hasPowerShell === true ? "powershell.exe" : findExecutable(["pwsh.exe", "powershell.exe"], home, platform);
      if (!ps) {
        return {
          supported: false,
          command: null,
          errorCode: "missing_dependency",
          reason: npmError ?? "Missing PowerShell (pwsh or powershell.exe) required to run the official installer.",
        };
      }
      return {
        supported: true,
        command: {
          method: "script",
          binary: ps,
          args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File"],
          scriptUrl,
          display: `irm ${scriptUrl} | iex`,
        },
      };
    }

    const bash = opts?.hasBash === false ? null : opts?.hasBash === true ? "/bin/bash" : findExecutable(["bash"], home, platform);
    const downloader =
      opts?.hasDownloader === false ? null : opts?.hasDownloader === true ? "/usr/bin/curl" : findExecutable(["curl", "wget"], home, platform);
    if (!bash) {
      return {
        supported: false,
        command: null,
        errorCode: "missing_dependency",
        reason: npmError ?? "Missing bash required to run the official installer.",
      };
    }
    if (!downloader) {
      return {
        supported: false,
        command: null,
        errorCode: "missing_dependency",
        reason: npmError ?? "Missing curl or wget required by the official installer.",
      };
    }
    return {
      supported: true,
      command: {
        method: "script",
        binary: bash,
        args: [],
        scriptUrl,
        display: `curl -fsSL ${scriptUrl} | bash`,
      },
    };
  }

  return {
    supported: false,
    command: null,
    errorCode: npmError ? "missing_dependency" : "unsupported_platform",
    reason: npmError ?? `Automatic ${action} is not supported for "${kind}" on ${platform}/${arch}.`,
  };
}

/** Backwards-compatible wrapper returning the resolved whitelisted command or null. */
export function resolveWhitelistedCliCommand(
  action: "install" | "upgrade",
  kind: string,
  opts?: CliResolveOptions,
): { binary: string; args: string[]; display: string; method?: "npm" | "script" | "native"; scriptUrl?: string } | null {
  const pre = preflightCliAction(action, kind, opts);
  return pre.command;
}

export interface RemoteVersionProbe {
  version: string | null;
  status?: number;
  errorCode?: CliFailureCode;
  error?: string;
}

const latestCache = new Map<string, { result: RemoteVersionProbe; at: number }>();
const LATEST_CACHE_TTL_MS = 10 * 60_000;

export async function fetchNpmLatestInfo(
  pkg: string,
  fetchFn: typeof fetch = fetch,
  now = Date.now(),
): Promise<RemoteVersionProbe> {
  const key = `npm:${pkg}`;
  const cached = latestCache.get(key);
  if (cached && now - cached.at < LATEST_CACHE_TTL_MS) return cached.result;
  const request = () => fetchFn(`https://registry.npmjs.org/${encodeURIComponent(pkg)}/latest`, {
    method: "GET",
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(5_000),
  });
  try {
    const res = await request().catch((err: unknown) => {
      if (err instanceof Error && err.name === "TimeoutError") return request();
      throw err;
    });
    if (res.status === 404) {
      const result: RemoteVersionProbe = {
        version: null,
        status: 404,
        errorCode: "http_404",
        error: `Package "${pkg}" not found on npm registry (HTTP 404).`,
      };
      latestCache.set(key, { result, at: now });
      return result;
    }
    if (!res.ok) {
      return { version: null, status: res.status, errorCode: "network", error: `npm registry returned HTTP ${res.status}.` };
    }
    const data = (await res.json()) as { version?: unknown };
    const version = typeof data.version === "string" ? parseSemver(data.version) : null;
    const result: RemoteVersionProbe = { version, status: 200 };
    latestCache.set(key, { result, at: now });
    return result;
  } catch (err) {
    return {
      version: null,
      errorCode: "network",
      error: `Failed to reach npm registry: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export async function fetchNpmLatestVersion(
  pkg: string,
  fetchFn: typeof fetch = fetch,
  now = Date.now(),
): Promise<string | null> {
  return (await fetchNpmLatestInfo(pkg, fetchFn, now)).version;
}

async function fetchLatestForSpec(
  kind: AgentCliKind,
  spec: WhitelistedCliSpec,
  opts: { fetchFn?: typeof fetch; platform: NodeJS.Platform; arch: string; now?: number },
): Promise<RemoteVersionProbe> {
  const doFetch = opts.fetchFn ?? fetch;
  const now = opts.now ?? Date.now();
  if (spec.npmPackage) {
    return fetchNpmLatestInfo(spec.npmPackage, doFetch, now);
  }
  if (spec.versionTextUrls?.length) {
    const key = `text:${kind}`;
    const cached = latestCache.get(key);
    if (cached && now - cached.at < LATEST_CACHE_TTL_MS) return cached.result;
    let lastProbe: RemoteVersionProbe = { version: null };
    for (const url of spec.versionTextUrls) {
      try {
        const res = await doFetch(url, { method: "GET", signal: AbortSignal.timeout(5_000) });
        if (res.status === 404) {
          lastProbe = { version: null, status: 404, errorCode: "http_404", error: `Official version feed returned HTTP 404 (${url}).` };
          continue;
        }
        if (!res.ok) {
          lastProbe = { version: null, status: res.status, errorCode: "network", error: `Official version feed returned HTTP ${res.status}.` };
          continue;
        }
        const version = parseSemver(await res.text());
        if (version) {
          const result: RemoteVersionProbe = { version, status: 200 };
          latestCache.set(key, { result, at: now });
          return result;
        }
      } catch (err) {
        lastProbe = { version: null, errorCode: "network", error: err instanceof Error ? err.message : String(err) };
      }
    }
    return lastProbe;
  }
  if (spec.antigravityManifestBase) {
    const osName = opts.platform === "win32" ? "windows" : opts.platform;
    const archName = opts.arch === "x64" ? "amd64" : opts.arch;
    const key = `agy:${osName}_${archName}`;
    const cached = latestCache.get(key);
    if (cached && now - cached.at < LATEST_CACHE_TTL_MS) return cached.result;
    const url = `${spec.antigravityManifestBase}/${osName}_${archName}.json`;
    try {
      const res = await doFetch(url, { method: "GET", headers: { accept: "application/json" }, signal: AbortSignal.timeout(5_000) });
      if (res.status === 404) {
        const result: RemoteVersionProbe = {
          version: null,
          status: 404,
          errorCode: "http_404",
          error: `No Antigravity release manifest for ${osName}_${archName} (HTTP 404).`,
        };
        latestCache.set(key, { result, at: now });
        return result;
      }
      if (!res.ok) return { version: null, status: res.status, errorCode: "network", error: `Release manifest returned HTTP ${res.status}.` };
      const data = (await res.json()) as { version?: unknown };
      const version = typeof data.version === "string" ? parseSemver(data.version) : null;
      const result: RemoteVersionProbe = { version, status: 200 };
      latestCache.set(key, { result, at: now });
      return result;
    } catch (err) {
      return { version: null, errorCode: "network", error: err instanceof Error ? err.message : String(err) };
    }
  }
  return { version: null };
}

export function clearCliVersionCache(): void {
  latestCache.clear();
}

export type VersionRunner = (binary: string, args: string[], env: NodeJS.ProcessEnv) => Promise<string | null>;

const defaultVersionRunner: VersionRunner = (binary, args, env) =>
  new Promise((resolve) => {
    execFile(binary, args, { env, timeout: 8_000, maxBuffer: 512 * 1024, shell: process.platform === "win32" }, (err, stdout, stderr) => {
      const out = `${stdout ?? ""}\n${stderr ?? ""}`.trim();
      if (err && !out) return resolve(null);
      resolve(parseSemver(out));
    });
  });

/**
 * Reads a CLI version and keeps the command's own error text when the check fails.
 *
 * @param binary CLI executable.
 * @param args Version arguments.
 * @param env Spawn environment.
 */
async function probeCliVersion(binary: string, args: string[], env: NodeJS.ProcessEnv): Promise<{ version: string | null; error: string | null }> {
  return new Promise((resolve) => {
    execFile(binary, args, { env, timeout: 8_000, maxBuffer: 512 * 1024, shell: process.platform === "win32" }, (err, stdout, stderr) => {
      const out = `${stdout ?? ""}\n${stderr ?? ""}`.trim();
      const version = parseSemver(out);
      if (version) return resolve({ version, error: null });
      const detail = (err?.message || out || "CLI version check failed").trim().slice(0, 1500);
      resolve({ version: null, error: detail });
    });
  });
}

/**
 * Probes installation status, current version, available updates, and preflight install/upgrade readiness
 * for all whitelisted CLIs. Strictly strips local filesystem paths before returning.
 */
export async function detectCliTools(opts?: {
  home?: string;
  kinds?: readonly AgentCliKind[];
  checkLatest?: boolean;
  fetchFn?: typeof fetch;
  findBinary?: (kind: AgentCliKind, home: string) => string | null;
  runVersion?: VersionRunner;
  npmBinary?: string | null;
  platform?: NodeJS.Platform;
  arch?: string;
  nodeMajor?: number;
  isLinuxMusl?: boolean;
  hasBash?: boolean;
  hasDownloader?: boolean;
  hasPowerShell?: boolean;
}): Promise<RunnerCliToolInfo[]> {
  const home = opts?.home ?? os.homedir();
  const platform = opts?.platform ?? process.platform;
  const arch = opts?.arch ?? process.arch;
  const kinds = opts?.kinds ?? AGENT_CLI_KINDS;
  const find = opts?.findBinary ?? ((kind: AgentCliKind, h: string) => findCli(kind, h));
  const runVersion = opts?.runVersion ?? defaultVersionRunner;
  const env = cliEnv(home);
  const npmBin = opts?.npmBinary !== undefined ? opts.npmBinary : findNpmBinary(home, platform);
  const isMusl = opts?.isLinuxMusl ?? detectLinuxMusl(platform);
  const checkedAt = new Date().toISOString();

  return Promise.all(
    kinds.map(async (kind): Promise<RunnerCliToolInfo> => {
      const spec = WHITELISTED_CLI_SPECS[kind];
      const binary = find(kind, home);
      const installed = Boolean(binary);
      const probed = binary
        ? opts?.runVersion
          ? { version: await runVersion(binary, [...spec.versionArgs], env), error: null as string | null }
          : await probeCliVersion(binary, [...spec.versionArgs], env)
        : { version: null as string | null, error: null as string | null };
      const currentVersion = probed.version;
      const resolveOpts: CliResolveOptions = {
        home,
        binaryPath: binary,
        npmBinary: npmBin,
        platform,
        arch,
        nodeMajor: opts?.nodeMajor,
        isLinuxMusl: isMusl,
        hasBash: opts?.hasBash,
        hasDownloader: opts?.hasDownloader,
        hasPowerShell: opts?.hasPowerShell,
      };
      const installPre = preflightCliAction("install", kind, resolveOpts);
      const upgradePre = preflightCliAction("upgrade", kind, resolveOpts);

      const remote = opts?.checkLatest ? await fetchLatestForSpec(kind, spec, { fetchFn: opts.fetchFn, platform, arch }) : null;
      const latestVersion = remote?.version ?? null;
      const updateAvailable = Boolean(installed && currentVersion && latestVersion && compareSemver(latestVersion, currentVersion) > 0);

      // If live source preflight got HTTP 404, never claim install/upgrade is supported!
      const source404 = remote?.errorCode === "http_404";
      const installSupported = installPre.supported && !source404;
      const upgradeSupported = upgradePre.supported && !(source404 && upgradePre.command?.method !== "native");
      const installReason = source404 ? remote?.error ?? "Installer source returned HTTP 404." : installPre.reason ?? null;
      const upgradeReason =
        source404 && upgradePre.command?.method !== "native"
          ? remote?.error ?? "Upgrade source returned HTTP 404."
          : upgradePre.reason ?? null;
      const errorCode = source404 ? "http_404" : installPre.errorCode ?? remote?.errorCode ?? null;
      // A failed latest-version probe is not a broken install when this CLI already runs.
      const error = source404
        ? remote?.error ?? null
        : remote?.errorCode === "network" && !(installed && currentVersion)
          ? remote.error ?? null
          : probed.error;

      return {
        kind,
        installed,
        currentVersion,
        latestVersion,
        updateAvailable,
        installSupported,
        upgradeSupported,
        installMethod: (installed ? upgradePre.command?.method : installPre.command?.method) ?? null,
        installReason,
        upgradeReason,
        errorCode,
        checkedAt,
        ...(error ? { error } : {}),
      };
    }),
  );
}

/** Classifies raw installer/npm error output into a clear, actionable failure code and human-readable message. */
export function classifyCliInstallFailure(
  action: "install" | "upgrade",
  kind: string,
  code: number | null,
  output: string,
  rawError?: string,
): { errorCode: CliFailureCode; message: string } {
  const combined = `${rawError ?? ""}\n${output}`;
  if (/\bE404\b|\b404\s+Not\s+Found\b|HTTP\s+404/i.test(combined)) {
    return {
      errorCode: "http_404",
      message: `${kind} ${action} failed: official package or installer returned 404 Not Found.`,
    };
  }
  if (/\bEACCES\b|\bEPERM\b|permission denied|access is denied/i.test(combined)) {
    return {
      errorCode: "permission",
      message: `${kind} ${action} failed due to insufficient filesystem permissions (EACCES/EPERM).`,
    };
  }
  if (/\bENOTFOUND\b|\bETIMEDOUT\b|\bECONNREFUSED\b|\bECONNRESET\b|\bEAI_AGAIN\b|\bEHOSTUNREACH\b|network|fetch failed|unable to verify the first certificate|TLS/i.test(combined)) {
    return {
      errorCode: "network",
      message: `${kind} ${action} failed due to a network error; check connectivity and retry.`,
    };
  }
  if (/\bEBADENGINE\b|requires?\s+Node\.js|command not found|\bENOENT\b|neither is installed/i.test(combined)) {
    return {
      errorCode: "missing_dependency",
      message: `${kind} ${action} failed due to a missing runtime or dependency.`,
    };
  }
  if (/unsupported\s+(?:os|operating system|arch|architecture|platform)|musl\s+libc/i.test(combined)) {
    return {
      errorCode: "unsupported_platform",
      message: `${kind} ${action} is not supported on this platform or architecture.`,
    };
  }
  return {
    errorCode: "exit_failed",
    message: rawError || `${kind} ${action} failed (exit ${code ?? "unknown"}).`,
  };
}

export type CliActionSpawn = (
  binary: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  onOutput: (chunk: string) => void,
) => Promise<{ ok: boolean; code: number | null; error?: string }>;

const defaultCliActionSpawn: CliActionSpawn = (binary, args, env, onOutput) =>
  new Promise((resolve) => {
    const child = spawn(binary, args, {
      env,
      stdio: ["ignore", "pipe", "pipe"],
      shell: process.platform === "win32" && /\.(?:cmd|bat)$/i.test(binary),
    });
    const timer = setTimeout(() => {
      try {
        child.kill("SIGTERM");
      } catch {}
    }, 5 * 60_000);
    timer.unref?.();

    const push = (buf: Buffer | string) => {
      const text = redactSecrets(String(buf));
      if (text) onOutput(text);
    };
    child.stdout?.on("data", push);
    child.stderr?.on("data", push);
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ ok: false, code: null, error: err.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, code });
    });
  });

/**
 * Runs a strictly whitelisted official install or upgrade action for a built-in CLI (zero shell injection).
 * Performs preflight validation, downloads fixed official script URLs in Node when script-based,
 * classifies all errors (404 / network / permission / dependency / platform), and verifies the binary exists after install.
 */
export async function runWhitelistedCliAction(
  action: "install" | "upgrade",
  kind: string,
  opts?: CliResolveOptions & {
    onOutput?: (chunk: string) => void;
    runSpawn?: CliActionSpawn;
    fetchFn?: typeof fetch;
    findBinary?: (kind: AgentCliKind, home: string) => string | null;
    /** Skip post-install binary check only when explicitly requested by low-level unit tests. */
    skipPostVerify?: boolean;
  },
): Promise<{ ok: boolean; display: string; code: number | null; errorCode?: CliFailureCode; error?: string }> {
  if (!isBuiltInCli(kind)) {
    return {
      ok: false,
      display: "",
      code: null,
      errorCode: "unsupported_platform",
      error: `CLI "${kind}" is not in the supported whitelist.`,
    };
  }
  const home = opts?.home ?? os.homedir();
  const platform = opts?.platform ?? process.platform;
  const find = opts?.findBinary ?? ((k: AgentCliKind, h: string) => findCli(k, h));
  const binaryPath = opts?.binaryPath !== undefined ? opts.binaryPath : find(kind, home);
  const pre = preflightCliAction(action, kind, { ...opts, home, binaryPath, platform });
  if (!pre.supported || !pre.command) {
    return {
      ok: false,
      display: "",
      code: null,
      errorCode: pre.errorCode ?? "unsupported_platform",
      error: pre.reason ?? `Automatic ${action} is not supported for "${kind}" on this machine.`,
    };
  }

  const cmd = pre.command;
  const doFetch = opts?.fetchFn ?? fetch;
  const doSpawn = opts?.runSpawn ?? defaultCliActionSpawn;
  const spec = WHITELISTED_CLI_SPECS[kind];

  // Live preflight for npm packages before spawning npm so 404s fail fast & deterministically.
  if (cmd.method === "npm" && spec.npmPackage && opts?.fetchFn) {
    const probe = await fetchNpmLatestInfo(spec.npmPackage, doFetch);
    if (probe.errorCode === "http_404") {
      return {
        ok: false,
        display: cmd.display,
        code: null,
        errorCode: "http_404",
        error: probe.error ?? `Package "${spec.npmPackage}" returned HTTP 404.`,
      };
    }
  }

  let tmpScript: string | null = null;
  const spawnBinary = cmd.binary;
  let spawnArgs = [...cmd.args];

  try {
    if (cmd.method === "script" && cmd.scriptUrl) {
      opts?.onOutput?.(`$ ${cmd.display}\n`);
      let res: Response;
      try {
        res = await doFetch(cmd.scriptUrl, { method: "GET", redirect: "follow", signal: AbortSignal.timeout(20_000) });
      } catch (err) {
        return {
          ok: false,
          display: cmd.display,
          code: null,
          errorCode: "network",
          error: `Failed to download official installer (${cmd.scriptUrl}): ${err instanceof Error ? err.message : String(err)}`,
        };
      }
      if (res.status === 404) {
        return {
          ok: false,
          display: cmd.display,
          code: null,
          errorCode: "http_404",
          error: `Official installer returned HTTP 404 (${cmd.scriptUrl}).`,
        };
      }
      if (!res.ok) {
        return {
          ok: false,
          display: cmd.display,
          code: null,
          errorCode: "network",
          error: `Official installer download failed with HTTP ${res.status} (${cmd.scriptUrl}).`,
        };
      }
      const scriptBody = await res.text();
      if (!scriptBody.trim()) {
        return {
          ok: false,
          display: cmd.display,
          code: null,
          errorCode: "network",
          error: `Official installer returned empty response (${cmd.scriptUrl}).`,
        };
      }
      const ext = platform === "win32" ? ".ps1" : ".sh";
      tmpScript = path.join(os.tmpdir(), `nootion-cli-${kind}-${process.pid}-${Date.now()}${ext}`);
      fs.writeFileSync(tmpScript, scriptBody, { mode: 0o600 });
      spawnArgs = [...cmd.args, tmpScript];
    } else {
      opts?.onOutput?.(`$ ${cmd.display}\n`);
    }

    // Keep installation on the same stable unified feed used by version detection.
    const env = cliEnv(home, kind === "grok-build" ? { GROK_CHANNEL: "stable" } : {});
    let capturedOutput = "";
    const res = await doSpawn(spawnBinary, spawnArgs, env, (chunk) => {
      capturedOutput = `${capturedOutput}${chunk}`.slice(-16_000);
      opts?.onOutput?.(chunk);
    });

    if (!res.ok) {
      const classified = classifyCliInstallFailure(action, kind, res.code, capturedOutput, res.error);
      return {
        ok: false,
        display: cmd.display,
        code: res.code,
        errorCode: classified.errorCode,
        error: classified.message,
      };
    }

    // Post-install verification: never report success if the CLI binary still cannot be located!
    if (!opts?.skipPostVerify) {
      const installedPath = find(kind, home);
      if (!installedPath) {
        return {
          ok: false,
          display: cmd.display,
          code: res.code,
          errorCode: "binary_not_found",
          error: `${kind} ${action} finished, but command "${spec.binary}" was not found in PATH or standard install directories. Check your PATH/permissions and retry.`,
        };
      }
    }

    return { ok: true, display: cmd.display, code: res.code };
  } finally {
    if (tmpScript) {
      try {
        fs.rmSync(tmpScript, { force: true });
      } catch {
        // Ignore cleanup failure.
      }
    }
  }
}
