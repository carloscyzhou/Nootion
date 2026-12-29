import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sanitizeSensitiveText, type AgentQuotaProbe } from "@nootion/shared";
import { say } from "./say.js";

export interface SessionExecResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  exitCode: number | null;
}

export type SessionExec = (binary: string, args: string[]) => SessionExecResult;

export interface GuiSessionCheck {
  /** True when the runner has GUI / Keychain access (or runs on a platform without GUI keychain dependency). */
  guiAvailable: boolean;
  /** True when SSH environment variables (SSH_CONNECTION / SSH_CLIENT / SSH_TTY) are set. */
  isSsh: boolean;
  /** macOS `launchctl managername` value (e.g. "Aqua", "Background", "StandardIO"); null on non-macOS or error. */
  managerName: string | null;
  /** macOS login keychain accessibility (`security show-keychain-info`); null on non-macOS. */
  keychainReachable: boolean | null;
  /** Short machine-level session classification ("aqua", "ssh", "background", "keychain_locked", "headless", "ok"). */
  sessionType: string;
  /** Diagnostic summary explaining why GUI session is unavailable (empty when guiAvailable is true). */
  reason: string;
  /** Actionable human hint telling operators to launch the runner from a GUI login session / LaunchAgent. */
  hint: string;
  /** Diagnostic command executed. */
  command: string;
  /** Sanitized raw diagnostic output. */
  output: string;
  /** Exit code of the failing diagnostic check, if any. */
  exitCode: number | null;
}

const GUI_HINT_ZH = "需在 GUI 登录会话中启动 runner（请通过远程桌面/本地 GUI 终端或 macOS LaunchAgent 启动，勿通过 SSH 启动）";
const GUI_HINT_EN = "Start runner in a GUI login session (use Remote Desktop, local GUI Terminal, or a macOS LaunchAgent — do not start via SSH).";

export const guiSessionHint = () => say(GUI_HINT_ZH, GUI_HINT_EN);

const defaultExec: SessionExec = (binary, args) => {
  try {
    const stdout = execFileSync(binary, args, { encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "pipe"] });
    return { ok: true, stdout: stdout.trim(), stderr: "", exitCode: 0 };
  } catch (err) {
    const e = err as { status?: number | null; stdout?: Buffer | string; stderr?: Buffer | string; message?: string };
    return {
      ok: false,
      stdout: String(e.stdout ?? "").trim(),
      stderr: String(e.stderr ?? e.message ?? "").trim(),
      exitCode: typeof e.status === "number" ? e.status : null,
    };
  }
};

/**
 * Detects whether the runner process has macOS GUI login session & Keychain access.
 * On macOS, SSH sessions (SSH_CONNECTION/SSH_CLIENT/SSH_TTY), non-Aqua launchd sessions (Background/StandardIO/System),
 * or an unreachable/locked login.keychain-db cannot read Claude Code / Antigravity Keychain credentials.
 */
export function detectGuiSession(opts?: {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  home?: string;
  exec?: SessionExec;
}): GuiSessionCheck {
  const platform = opts?.platform ?? process.platform;
  const env = opts?.env ?? process.env;
  const home = opts?.home ?? os.homedir();
  const exec = opts?.exec ?? defaultExec;
  const isSsh = Boolean(env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY);

  if (platform !== "darwin") {
    return {
      guiAvailable: true,
      isSsh,
      managerName: null,
      keychainReachable: null,
      sessionType: isSsh ? "ssh" : "ok",
      reason: "",
      hint: "",
      command: "",
      output: "",
      exitCode: 0,
    };
  }

  const mgrRes = exec("launchctl", ["managername"]);
  const managerName = mgrRes.ok && mgrRes.stdout ? mgrRes.stdout.split(/\s+/)[0]! : null;

  const loginKeychain = path.join(home, "Library", "Keychains", "login.keychain-db");
  const keychainArgs = fs.existsSync(loginKeychain) ? ["show-keychain-info", loginKeychain] : ["show-keychain-info"];
  const kcRes = exec("security", keychainArgs);
  const keychainReachable = kcRes.ok;

  const issues: string[] = [];
  if (isSsh) {
    const sshVars = ["SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY"].filter((k) => env[k]);
    issues.push(`SSH session (${sshVars.join(", ")})`);
  }
  if (managerName && managerName !== "Aqua") {
    issues.push(`launchctl managername=${managerName} (expected Aqua)`);
  }
  if (!keychainReachable) {
    const kcErr = sanitizeSensitiveText(kcRes.stderr || kcRes.stdout || "keychain inaccessible", 200);
    issues.push(`Keychain unreachable (${kcErr})`);
  }

  const guiAvailable = issues.length === 0;
  const sessionType = isSsh
    ? "ssh"
    : !keychainReachable
      ? "keychain_locked"
      : managerName && managerName !== "Aqua"
        ? managerName.toLowerCase()
        : "aqua";

  const outputLines = [
    `launchctl managername => ${managerName ?? (mgrRes.stderr || "unavailable")} (exit ${mgrRes.exitCode ?? "null"})`,
    `security ${keychainArgs.join(" ")} => ${kcRes.ok ? kcRes.stdout || "ok" : kcRes.stderr || "error"} (exit ${kcRes.exitCode ?? "null"})`,
    ...(isSsh ? [`SSH env => ${["SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY"].filter((k) => env[k]).join(", ")}`] : []),
  ];

  return {
    guiAvailable,
    isSsh,
    managerName,
    keychainReachable,
    sessionType,
    reason: issues.join("; "),
    hint: guiAvailable ? "" : guiSessionHint(),
    command: `launchctl managername && security ${keychainArgs[0]}`,
    output: sanitizeSensitiveText(outputLines.join("\n"), 800),
    exitCode: !kcRes.ok ? kcRes.exitCode : !mgrRes.ok ? mgrRes.exitCode : 0,
  };
}

/** Builds a non-blocking `unknown` probe payload explaining that the runner must run in a GUI login session. */
export function guiSessionUnknownProbe(check: GuiSessionCheck, at = new Date().toISOString()): AgentQuotaProbe {
  const hint = check.hint || guiSessionHint();
  return {
    outcome: "unknown",
    command: check.command || "launchctl managername",
    exitCode: check.exitCode,
    output: sanitizeSensitiveText(check.output || check.reason, 800),
    basis: check.reason ? `${hint} — ${check.reason}` : hint,
    at,
    source: "probe",
    sessionHint: hint,
    sessionType: check.sessionType,
  };
}
