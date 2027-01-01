import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { say } from "./say.js";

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

/** Why a headless turn stopped, in words a person can act on. */
export function classifyTurnFailure(detail: string): string {
  const text = detail.trim();
  if (/nobody could approve|non-interactive session|ask-every-time|CLI reported failure \(cancelled\)/i.test(text)) {
    return "approval";
  }
  if (/was stopped by the runner after|timeout, exit|SIGTERM, exit 143/i.test(text)) return "timeout";
  if (/not signed in|not logged in|please run \/login|grok login/i.test(text)) return "signed_out";
  if (/stream-json|output-format|unexpected token|JSON/i.test(text) && /parse|unexpected|invalid/i.test(text)) return "output";
  return "cli";
}

/**
 * Failure card posted into the conversation: classified reason, last tool, and a clickable log path.
 */
export function formatFailureCard(opts: {
  kind: string;
  detail: string;
  logFile: string;
  lastTool?: string;
}): string {
  const html = opts.detail.search(/<!DOCTYPE\s+html\b|<html[\s>]/i);
  const httpStatus = html < 0 ? undefined : (
    opts.detail.slice(0, html).match(/\b(?:HTTP(?:\/\d(?:\.\d)?)?\s+|status(?: code)?[ :]+)([45]\d{2})\b/i)?.[1] ??
    opts.detail.slice(html).match(/<title[^>]*>\s*([45]\d{2})\b/i)?.[1]
  );
  const detail = html < 0 ? opts.detail : httpStatus
    ? say(`服务返回 HTTP ${httpStatus}`, `The service returned HTTP ${httpStatus}`)
    : say("服务返回了 HTML 错误页", "The service returned an HTML error page");
  const reason = html < 0 ? classifyTurnFailure(detail) : "http";
  const reasonText = {
    approval: say("无人值守时工具在等审批，整轮被取消", "A tool asked for approval and nobody could approve, so the turn was cancelled"),
    timeout: say("Runner 等到上限后停止了这一轮", "The runner stopped the turn after its time limit"),
    signed_out: say("这个 CLI 账号没有登录", "This CLI account is not signed in"),
    output: say("CLI 输出格式和 Runner 解析对不上", "The CLI output format did not match what the runner parses"),
    http: say("请求收到上游服务错误", "The request received an upstream service error"),
    cli: say("命令行没有正常结束", "The command line did not finish normally"),
  }[reason];
  const logLink = `[${opts.logFile}](${opts.logFile})`;
  const toolLine = opts.lastTool ? say(`最后工具：${opts.lastTool}`, `Last tool: ${opts.lastTool}`) : "";
  const lines = [
    say(`执行失败：${detail || "命令行没有正常运行"}`, `Execution failed: ${detail || "the command line did not run properly"}`),
    say(`CLI：${opts.kind}`, `CLI: ${opts.kind}`),
    say(`原因：${reasonText}`, `Reason: ${reasonText}`),
    toolLine,
    say(`完整日志：${logLink}`, `Full log: ${logLink}`),
  ];
  return lines.filter(Boolean).join("\n");
}
