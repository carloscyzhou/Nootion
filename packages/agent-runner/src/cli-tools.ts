import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AGENT_CLI_KINDS, isBuiltInCli, redactSecrets, type AgentCliKind, type RunnerCliToolInfo } from "@nootion/shared";
import { cliEnv, enrichedPath, findCli } from "./clis.js";

/** Fixed official metadata for each whitelisted CLI tool — no arbitrary shell strings or user-supplied commands. */
interface WhitelistedCliSpec {
  versionArgs: readonly string[];
  npmPackage?: string;
  /** Built-in self-upgrade args when installed as a native standalone binary rather than global npm package. */
  nativeUpgradeArgs?: readonly string[];
}

export const WHITELISTED_CLI_SPECS: Record<AgentCliKind, WhitelistedCliSpec> = {
  "claude-code": {
    versionArgs: ["--version"],
    npmPackage: "@anthropic-ai/claude-code",
    nativeUpgradeArgs: ["update"],
  },
  codex: {
    versionArgs: ["--version"],
    npmPackage: "@openai/codex",
  },
  antigravity: {
    versionArgs: ["--version"],
    nativeUpgradeArgs: ["update"],
  },
  "gemini-cli": {
    versionArgs: ["--version"],
    npmPackage: "@google/gemini-cli",
  },
  opencode: {
    versionArgs: ["--version"],
    npmPackage: "opencode-ai",
  },
  copilot: {
    versionArgs: ["--version"],
    npmPackage: "@github/copilot",
  },
  "qwen-code": {
    versionArgs: ["--version"],
    npmPackage: "@qwen-code/qwen-code",
  },
  "grok-build": {
    versionArgs: ["--version"],
    npmPackage: "@xai-org/grok-cli",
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

function findNpmBinary(home: string): string | null {
  const names = process.platform === "win32" ? ["npm.cmd", "npm.exe"] : ["npm"];
  const pathDirs = enrichedPath(process.env.PATH ?? "", home).split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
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

/** Returns the strictly whitelisted argv for installing or upgrading a built-in CLI, or null if unsupported. */
export function resolveWhitelistedCliCommand(
  action: "install" | "upgrade",
  kind: string,
  opts?: { home?: string; binaryPath?: string | null; npmBinary?: string | null },
): { binary: string; args: string[]; display: string } | null {
  if (!isBuiltInCli(kind)) return null;
  const spec = WHITELISTED_CLI_SPECS[kind];
  const home = opts?.home ?? os.homedir();
  const existingBinary = opts?.binaryPath !== undefined ? opts.binaryPath : findCli(kind, home);

  if (action === "upgrade" && existingBinary && spec.nativeUpgradeArgs) {
    // Prefer native self-update when the binary is not inside node_modules (e.g. ~/.local/bin/claude or agy).
    let resolved = existingBinary;
    try {
      resolved = fs.realpathSync(existingBinary);
    } catch {
      // Keep original path if symlink cannot be resolved.
    }
    const isNpmInstall = resolved.includes(`${path.sep}node_modules${path.sep}`) || resolved.includes("/node_modules/");
    if (!isNpmInstall || !spec.npmPackage) {
      return {
        binary: existingBinary,
        args: [...spec.nativeUpgradeArgs],
        display: `${path.basename(existingBinary)} ${spec.nativeUpgradeArgs.join(" ")}`,
      };
    }
  }

  if (spec.npmPackage) {
    const npmBin = opts?.npmBinary !== undefined ? opts.npmBinary : findNpmBinary(home);
    if (!npmBin) return null;
    const args = ["install", "-g", `${spec.npmPackage}@latest`];
    return {
      binary: npmBin,
      args,
      display: `npm install -g ${spec.npmPackage}@latest`,
    };
  }

  return null;
}

const latestCache = new Map<string, { version: string | null; at: number }>();
const LATEST_CACHE_TTL_MS = 10 * 60_000;

export async function fetchNpmLatestVersion(
  pkg: string,
  fetchFn: typeof fetch = fetch,
  now = Date.now(),
): Promise<string | null> {
  const cached = latestCache.get(pkg);
  if (cached && now - cached.at < LATEST_CACHE_TTL_MS) return cached.version;
  try {
    const res = await fetchFn(`https://registry.npmjs.org/${encodeURIComponent(pkg)}/latest`, {
      method: "GET",
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) {
      latestCache.set(pkg, { version: null, at: now });
      return null;
    }
    const data = (await res.json()) as { version?: unknown };
    const version = typeof data.version === "string" ? parseSemver(data.version) : null;
    latestCache.set(pkg, { version, at: now });
    return version;
  } catch {
    return null;
  }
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
 * Probes installation status, current version, and available updates for whitelisted CLIs.
 * Strictly strips local binary paths before returning so filesystem layout is never sent to the server.
 */
export async function detectCliTools(opts?: {
  home?: string;
  kinds?: readonly AgentCliKind[];
  checkLatest?: boolean;
  fetchFn?: typeof fetch;
  findBinary?: (kind: AgentCliKind, home: string) => string | null;
  runVersion?: VersionRunner;
  npmBinary?: string | null;
}): Promise<RunnerCliToolInfo[]> {
  const home = opts?.home ?? os.homedir();
  const kinds = opts?.kinds ?? AGENT_CLI_KINDS;
  const find = opts?.findBinary ?? ((kind: AgentCliKind, h: string) => findCli(kind, h));
  const runVersion = opts?.runVersion ?? defaultVersionRunner;
  const env = cliEnv(home);
  const npmBin = opts?.npmBinary !== undefined ? opts.npmBinary : findNpmBinary(home);
  const checkedAt = new Date().toISOString();

  return Promise.all(
    kinds.map(async (kind): Promise<RunnerCliToolInfo> => {
      const spec = WHITELISTED_CLI_SPECS[kind];
      const binary = find(kind, home);
      const installed = Boolean(binary);
      const currentVersion = binary ? await runVersion(binary, [...spec.versionArgs], env) : null;
      const latestVersion =
        opts?.checkLatest && spec.npmPackage ? await fetchNpmLatestVersion(spec.npmPackage, opts.fetchFn) : null;
      const updateAvailable = Boolean(installed && currentVersion && latestVersion && compareSemver(latestVersion, currentVersion) > 0);
      const installSupported = Boolean(resolveWhitelistedCliCommand("install", kind, { home, binaryPath: binary, npmBinary: npmBin }));
      const upgradeSupported = Boolean(resolveWhitelistedCliCommand("upgrade", kind, { home, binaryPath: binary, npmBinary: npmBin }));

      return {
        kind,
        installed,
        currentVersion,
        latestVersion,
        updateAvailable,
        installSupported,
        upgradeSupported,
        checkedAt,
      };
    }),
  );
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

/** Runs a strictly whitelisted official install or upgrade action for a built-in CLI (no shell injection). */
export async function runWhitelistedCliAction(
  action: "install" | "upgrade",
  kind: string,
  opts?: {
    home?: string;
    onOutput?: (chunk: string) => void;
    runSpawn?: CliActionSpawn;
    findBinary?: (kind: AgentCliKind, home: string) => string | null;
    npmBinary?: string | null;
  },
): Promise<{ ok: boolean; display: string; code: number | null; error?: string }> {
  if (!isBuiltInCli(kind)) {
    return { ok: false, display: "", code: null, error: `CLI "${kind}" is not in the supported whitelist.` };
  }
  const home = opts?.home ?? os.homedir();
  const binaryPath = opts?.findBinary ? opts.findBinary(kind, home) : findCli(kind, home);
  const spec = resolveWhitelistedCliCommand(action, kind, { home, binaryPath, npmBinary: opts?.npmBinary });
  if (!spec) {
    return {
      ok: false,
      display: "",
      code: null,
      error: `Automatic ${action} is not supported for "${kind}" on this machine (missing installer or npm).`,
    };
  }
  opts?.onOutput?.(`$ ${spec.display}\n`);
  const res = await (opts?.runSpawn ?? defaultCliActionSpawn)(spec.binary, spec.args, cliEnv(home), (chunk) => opts?.onOutput?.(chunk));
  return { ok: res.ok, display: spec.display, code: res.code, error: res.error };
}
