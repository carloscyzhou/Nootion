import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Absolute path of this runner's log file.
 * Isolated accounts write under `~/.nootion/accounts/<id>/runner.log`, not the host `~/.nootion/runner.log`.
 */
export function runnerLogPath(dataDir?: string, home = os.homedir()): string {
  return path.join(dataDir ?? path.join(home, ".nootion"), "runner.log");
}

/**
 * Writes one line to a stdio fd immediately.
 * Node fully buffers stdout/stderr when they are files (launchd `StandardOutPath`), so `console.log` can lag or vanish until exit.
 */
export function writeFdLine(fd: number, text: string): void {
  const line = text.endsWith("\n") ? text : `${text}\n`;
  try {
    fs.writeSync(fd, line);
  } catch {
    (fd === 2 ? process.stderr : process.stdout).write(line);
  }
}

let immediateLogs = false;

/**
 * Makes `console.log` / `info` / `warn` / `error` hit the log file on every line.
 * Safe for `git-credential`, which writes the credential with `process.stdout.write`, not `console`.
 */
export function enableImmediateLogs(): void {
  if (immediateLogs) return;
  immediateLogs = true;
  const format = (args: unknown[]) =>
    args
      .map((a) => {
        if (typeof a === "string") return a;
        if (a instanceof Error) return a.stack ?? a.message;
        try {
          return JSON.stringify(a);
        } catch {
          return String(a);
        }
      })
      .join(" ");
  console.log = (...args: unknown[]) => writeFdLine(1, format(args));
  console.info = (...args: unknown[]) => writeFdLine(1, format(args));
  console.warn = (...args: unknown[]) => writeFdLine(2, format(args));
  console.error = (...args: unknown[]) => writeFdLine(2, format(args));
}

/**
 * Human-readable hint for a CLI exit that left no stderr, especially Grok's cancelled / SIGTERM cases.
 */
export function cliExitHint(binary: string, exitCode: number | null, detail: string): string {
  const text = detail.trim();
  if (exitCode === 143) {
    return `${binary} was stopped (SIGTERM, exit 143)${text ? `: ${text}` : ""}. This usually means the runner restarted or the turn was interrupted.`;
  }
  if (text.includes("nobody could approve")) return text;
  if (/CLI reported failure \(cancelled\)/i.test(text) || /\bcancelled\b/i.test(text)) {
    const base = /[.!?]$/.test(text) ? text : `${text}.`;
    return `${base} The headless command line cancelled the turn. A common cause is a tool that asked for approval when nobody could approve.`;
  }
  return text;
}
