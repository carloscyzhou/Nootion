import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AgentCliAccount, AgentKind, AgentPlanWindow } from "@nootion/shared";
import { readContextLimit, readContextTokens } from "./activity.js";
import { claudeRateLimitWindows, nearlyUsedUp, quotaIn } from "./quota.js";

// What the command lines keep on this computer about their account and its plan. It is read here and stays here: only
// how much of the plan is used, and when it is there again, is told to Nootion.

const HOUR = 3_600_000;
const readText = (file: string) => {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
};
const readJson = (file: string): Record<string, unknown> | null => {
  try {
    return JSON.parse(readText(file) ?? "") as Record<string, unknown>;
  } catch {
    return null;
  }
};
const within = (value: unknown, ...keys: string[]): unknown =>
  keys.reduce<unknown>((v, k) => (v && typeof v === "object" ? (v as Record<string, unknown>)[k] : undefined), value);

/** Decodes the payload of a JSON web token without verifying its signature (for non-secret sub/email display). */
function jwtPayload(token: unknown): Record<string, unknown> | null {
  if (typeof token !== "string") return null;
  try {
    return JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** Whose a JSON web token is. */
function subject(token: unknown): unknown {
  return jwtPayload(token)?.sub;
}

const claudeFolder = (home: string, env: Record<string, string | undefined> = process.env) =>
  env.CLAUDE_CONFIG_DIR || path.join(env.NOOTION_CLI_CONFIG_DIR || home, ".claude");
const codexFolder = (home: string, env: Record<string, string | undefined> = process.env) =>
  env.CODEX_HOME || path.join(env.NOOTION_CLI_CONFIG_DIR || home, ".codex");
const geminiFolder = (home: string, env: Record<string, string | undefined> = process.env) => {
  if (env.GEMINI_CLI_HOME) {
    // Gemini CLI uses `$GEMINI_CLI_HOME/.gemini`; also tolerate legacy values ending in `.gemini`.
    return path.basename(env.GEMINI_CLI_HOME) === ".gemini" ? env.GEMINI_CLI_HOME : path.join(env.GEMINI_CLI_HOME, ".gemini");
  }
  return path.join(env.NOOTION_CLI_CONFIG_DIR || home, ".gemini");
};
const copilotFolder = (home: string, env: Record<string, string | undefined> = process.env) =>
  env.COPILOT_HOME || path.join(env.NOOTION_CLI_CONFIG_DIR || home, ".copilot");
const cliHomeOf = (home: string, env: Record<string, string | undefined> = process.env) =>
  env.NOOTION_CLI_CONFIG_DIR || home;

/** The API key bound to this isolated CLI home, if the person signed in with a key. */
function storedApiKey(cliHome: string): string | null {
  const text = readText(path.join(cliHome, ".nootion-api-key"));
  return text?.trim() || null;
}

/**
 * Whether this CLI home is signed in with a pasted API key rather than a subscription login.
 * @param home Real user home, used when the account is not isolated.
 * @param env Isolated CLI environment, including `NOOTION_CLI_CONFIG_DIR`.
 */
export function accountHasBoundApiKey(home: string, env: Record<string, string | undefined> = process.env): boolean {
  return Boolean(storedApiKey(cliHomeOf(home, env)));
}

/** Last four characters of a key, for a label that never shows the key itself. */
export function maskApiKey(key: string): string {
  const trimmed = key.trim();
  return trimmed.length <= 4 ? "****" : `****${trimmed.slice(-4)}`;
}

/** What says who is signed in, so far as it is written in a file: not what changes each time a token is renewed. */
function signedIn(kind: AgentKind, home: string, env: Record<string, string | undefined> = process.env): unknown {
  const cliHome = cliHomeOf(home, env);
  const key = storedApiKey(cliHome);
  if (key) {
    const base = readText(path.join(cliHome, ".nootion-api-base"))?.trim();
    return ["api-key", createHash("sha256").update(key).digest("hex"), ...(base ? [base] : [])];
  }
  if (kind === "codex") {
    const auth = readJson(path.join(codexFolder(home, env), "auth.json"));
    return auth && [within(auth, "OPENAI_API_KEY"), within(auth, "tokens", "account_id"), subject(within(auth, "tokens", "id_token"))];
  }
  if (kind === "claude-code") {
    const file = env.CLAUDE_CONFIG_DIR ? path.join(env.CLAUDE_CONFIG_DIR, ".claude.json") : path.join(cliHome, ".claude.json");
    const account = within(readJson(file), "oauthAccount");
    return account && [within(account, "accountUuid"), within(account, "organizationUuid")];
  }
  if (kind === "gemini-cli" || kind === "antigravity") {
    if (kind === "antigravity") {
      const cached = readJson(path.join(cliHome, ".nootion-account.json"));
      const fp = within(cached, "fingerprint");
      if (typeof fp === "string" && fp.trim()) return fp.trim();
    }
    const gDir = geminiFolder(home, env);
    return (
      within(readJson(path.join(gDir, "google_accounts.json")), "active") ??
      within(readJson(path.join(gDir, "settings.json")), "security", "auth")
    );
  }
  if (kind === "copilot") {
    const cfg = readJson(path.join(copilotFolder(home, env), "config.json"));
    return within(cfg, "lastLoggedInUser") ?? within(cfg, "last_logged_in_user");
  }
  if (kind === "grok-build") return readText(path.join(cliHome, ".grok", "auth.json"));
  if (kind === "qwen-code")
    return within(readJson(path.join(cliHome, ".qwen", "settings.json")), "security", "auth") ?? readText(path.join(cliHome, ".qwen", "oauth_creds.json"));
  if (kind === "opencode") return readText(path.join(env.XDG_DATA_HOME || path.join(cliHome, ".local", "share"), "opencode", "auth.json"));
  return null;
}

/** Tells one account from another, without telling which: null when nobody is signed in, or it isn't known. */
export function accountOf(kind: AgentKind, home: string, env: Record<string, string | undefined> = process.env): string | null {
  const who = signedIn(kind, home, env);
  if (!who || (Array.isArray(who) && !who.some(Boolean))) return null;
  return createHash("sha256").update(JSON.stringify(who)).digest("hex").slice(0, 16);
}

/** Masks an email address (e.g. "carlos@gmail.com" -> "ca***s@gmail.com") so operators recognize the account without exposing PII. */
export function maskAccountHandle(raw: string): string {
  const text = raw.trim();
  if (!text) return "";
  const at = text.indexOf("@");
  if (at > 0) {
    const local = text.slice(0, at);
    const domain = text.slice(at + 1);
    const shown = local.length <= 2 ? `${local[0] ?? "*"}***` : `${local.slice(0, 2)}***${local.slice(-1)}`;
    return `${shown}@${domain}`;
  }
  return text.length <= 4 ? `${text[0] ?? "*"}***` : `${text.slice(0, 2)}***${text.slice(-2)}`;
}

/**
 * Returns non-secret CLI account identity (fingerprint + masked human-readable label) so Nootion can show
 * which CLI account backs an agent and which Nootion users share its quota pool.
 */
export function accountSummary(kind: AgentKind, home: string, env: Record<string, string | undefined> = process.env): AgentCliAccount | null {
  const cliHome = cliHomeOf(home, env);
  if (kind === "antigravity" && !storedApiKey(cliHome)) {
    const cached = readJson(path.join(cliHome, ".nootion-account.json"));
    const fp = within(cached, "fingerprint");
    const lbl = within(cached, "label");
    if (typeof fp === "string" && fp.trim() && typeof lbl === "string" && lbl.trim()) {
      return { fingerprint: fp.trim(), label: lbl.trim().slice(0, 120) };
    }
  }
  const fingerprint = accountOf(kind, home, env);
  if (!fingerprint) return null;
  const boundKey = storedApiKey(cliHome);
  if (boundKey) return { fingerprint, label: `${kind} · key · ${maskApiKey(boundKey)}`.slice(0, 120) };
  let handle = "";
  if (kind === "codex") {
    const auth = readJson(path.join(codexFolder(home, env), "auth.json"));
    const payload = jwtPayload(within(auth, "tokens", "id_token"));
    const email = payload?.email;
    if (typeof email === "string" && email.trim()) handle = maskAccountHandle(email);
  } else if (kind === "claude-code") {
    const file = env.CLAUDE_CONFIG_DIR ? path.join(env.CLAUDE_CONFIG_DIR, ".claude.json") : path.join(cliHome, ".claude.json");
    const account = within(readJson(file), "oauthAccount");
    const email = within(account, "emailAddress");
    const org = within(account, "organizationName");
    if (typeof email === "string" && email.trim()) handle = maskAccountHandle(email);
    else if (typeof org === "string" && org.trim()) handle = org.trim().slice(0, 40);
  } else if (kind === "gemini-cli" || kind === "antigravity") {
    const active = within(readJson(path.join(geminiFolder(home, env), "google_accounts.json")), "active");
    if (typeof active === "string" && active.trim()) handle = maskAccountHandle(active);
  } else if (kind === "copilot") {
    const cfg = readJson(path.join(copilotFolder(home, env), "config.json"));
    const user = within(cfg, "lastLoggedInUser") ?? within(cfg, "last_logged_in_user");
    if (typeof user === "string" && user.trim()) handle = maskAccountHandle(user);
  }
  const label = handle ? `${kind} · ${handle}` : `${kind} · #${fingerprint.slice(0, 6)}`;
  return { fingerprint, label: label.slice(0, 120) };
}

/** How the plan stood at a moment, as the command line wrote it down itself. */
export interface PlanUsage {
  at: Date;
  state: "ok" | "low" | "exhausted";
  reason: string;
  resetsAt: Date | null;
  /** How much of each of its limits is used, when that is written down. */
  windows?: AgentPlanWindow[];
}

/** The files under a folder that changed since, the latest first. */
function recentFiles(folder: string, depth: number, since: number): string[] {
  const found: { file: string; at: number }[] = [];
  const look = (dir: string, left: number) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const file = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (left > 0) look(file, left - 1);
      } else if (e.name.endsWith(".jsonl")) {
        const at = fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0;
        if (at >= since) found.push({ file, at });
      }
    }
  };
  look(folder, depth);
  return found
    .sort((a, b) => b.at - a.at)
    .slice(0, 5)
    .map((f) => f.file);
}

/** The last lines of a file, latest first. */
function lastLines(file: string, bytes = 256_000): string[] {
  const fd = fs.openSync(file, "r");
  try {
    const { size } = fs.fstatSync(fd);
    const buffer = Buffer.alloc(Math.min(size, bytes));
    fs.readSync(fd, buffer, 0, buffer.length, size - buffer.length);
    return buffer.toString("utf8").split("\n").reverse();
  } finally {
    fs.closeSync(fd);
  }
}

const parsed = (line: string): Record<string, unknown> | null => {
  try {
    return JSON.parse(line) as Record<string, unknown>;
  } catch {
    return null;
  }
};

/** Codex writes with each answer how much of its windows is used: also the one of the desktop app, on the same account. */
function codexUsage(home: string, now: Date, env: Record<string, string | undefined> = process.env): PlanUsage | null {
  let latest: PlanUsage | null = null;
  for (const file of recentFiles(path.join(codexFolder(home, env), "sessions"), 3, now.getTime() - 7 * 24 * HOUR)) {
    for (const line of lastLines(file)) {
      if (!line.includes('"rate_limits"')) continue;
      const entry = parsed(line);
      const limits = within(entry, "payload", "rate_limits");
      const at = new Date(String(entry?.timestamp));
      if (!limits || Number.isNaN(at.getTime())) continue;
      if (latest && latest.at >= at) break;
      const windows = ["primary", "secondary"].flatMap((name) => {
        const w = within(limits, name);
        const used = Number(within(w, "used_percent"));
        if (!w || !Number.isFinite(used)) return [];
        const until = Number(within(w, "resets_at"));
        const inSeconds = Number(within(w, "resets_in_seconds"));
        const resetsAt = until > 0 ? new Date(until * 1000) : inSeconds > 0 ? new Date(at.getTime() + inSeconds * 1000) : null;
        const minutes = Math.round(Number(within(w, "window_minutes")));
        // Codex names the short window first and the week second; older logs sometimes leave the length out.
        const fallback = name === "primary" ? 300 : 10_080;
        return [{ used, resetsAt, minutes: minutes > 0 ? minutes : fallback }];
      });
      // A window that began anew is kept for display, but it no longer decides whether the plan is used up.
      const live = windows.filter((w) => !w.resetsAt || w.resetsAt > now);
      // Of several that are used up, the one that is there again last.
      const worst = [...live].sort((a, b) => Math.min(b.used, 100) - Math.min(a.used, 100) || (b.resetsAt?.getTime() ?? 0) - (a.resetsAt?.getTime() ?? 0))[0];
      latest = {
        at,
        state: !worst || worst.used < 90 ? "ok" : worst.used >= 100 ? "exhausted" : "low",
        reason: worst ? `${Math.round(worst.used)}%` : "",
        resetsAt: worst?.resetsAt ?? null,
        windows: windows.map((w) => ({ name: "", minutes: w.minutes, usedPercent: Math.max(0, w.used), resetsAt: w.resetsAt?.toISOString() ?? null })),
      };
      break;
    }
  }
  return latest;
}

/** Claude Code writes an answer of its own when the plan is used up, and may record rate_limit_event windows in session logs. */
function claudeUsage(home: string, now: Date, env: Record<string, string | undefined> = process.env): PlanUsage | null {
  let latest: PlanUsage | null = null;
  let latestWindows: { at: Date; windows: AgentPlanWindow[] } | null = null;
  for (const file of recentFiles(path.join(claudeFolder(home, env), "projects"), 2, now.getTime() - 7 * 24 * HOUR)) {
    const lines = lastLines(file);
    const rateEvents: unknown[] = [];
    let rateAt: Date | null = null;
    for (const line of lines) {
      if (line.includes('"rate_limit_event"')) {
        const entry = parsed(line);
        if (entry?.type === "rate_limit_event") {
          rateEvents.unshift(entry);
          const ts = new Date(String(entry.timestamp ?? ""));
          if (!rateAt && !Number.isNaN(ts.getTime())) rateAt = ts;
        }
        continue;
      }
      if (!line.includes('"assistant"')) continue;
      const entry = parsed(line);
      if (entry?.type !== "assistant") continue;
      const at = new Date(String(entry.timestamp));
      if (Number.isNaN(at.getTime())) continue;
      if (latest && latest.at >= at) continue;
      latest = { at, state: "ok", reason: "", resetsAt: null };
      if (entry.isApiErrorMessage) {
        const content = within(entry, "message", "content");
        const text = Array.isArray(content) ? content.map((c) => String(within(c, "text") ?? "")).join("\n") : "";
        const quota = quotaIn(text, at);
        // Too many requests at once are over in a moment: only a plan that says when it is there again counts.
        if (quota?.resetsAt && quota.resetsAt > now) latest = { at, state: "exhausted", reason: quota.message, resetsAt: quota.resetsAt };
        else if (nearlyUsedUp(text)) latest = { at, state: "low", reason: nearlyUsedUp(text)!, resetsAt: null };
      }
    }
    if (rateEvents.length) {
      // Keep a window after it begins anew, so the page can say it has reset until a new reading arrives.
      const windows = claudeRateLimitWindows(rateEvents);
      const at = rateAt ?? new Date(fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? now.getTime());
      if (windows.length && (!latestWindows || at > latestWindows.at)) latestWindows = { at, windows };
    }
  }
  if (latestWindows) {
    if (!latest) latest = { at: latestWindows.at, state: "ok", reason: "", resetsAt: null };
    latest = { ...latest, at: latestWindows.at > latest.at ? latestWindows.at : latest.at, windows: latestWindows.windows };
  }
  return latest;
}

/** How the plan stands by what was written last on this computer, by any conversation of the account; null when it isn't known. */
export function planUsage(kind: AgentKind, home: string, now = new Date(), env: Record<string, string | undefined> = process.env): PlanUsage | null {
  try {
    return kind === "codex" ? codexUsage(home, now, env) : kind === "claude-code" ? claudeUsage(home, now, env) : null;
  } catch {
    return null;
  }
}

/**
 * Reads the latest single-turn context occupancy (`last_token_usage`), effective window (`model_context_window`),
 * and active model from a specific Codex session rollout `.jsonl` matching `threadId`.
 * Returns `null` if no matching rollout or token_count event is found — never fabricates values.
 */
export function readCodexSessionContext(
  threadId: string | null | undefined,
  home: string,
  env: Record<string, string | undefined> = process.env,
): { contextTokens?: number; contextLimit?: number; model?: string } | null {
  const safeId = threadId?.trim();
  if (!safeId || safeId.length < 6 || /[/\\]/.test(safeId)) return null;
  try {
    const sessionsDir = path.join(codexFolder(home, env), "sessions");
    const files = recentFiles(sessionsDir, 3, Date.now() - 24 * HOUR);
    const target = files.find((f) => path.basename(f).includes(safeId));
    if (!target) return null;
    let contextTokens: number | undefined;
    let contextLimit: number | undefined;
    let model: string | undefined;
    for (const line of lastLines(target)) {
      if (!line.includes('"token_count"') && !line.includes('"turn_context"') && !line.includes('"session_meta"')) continue;
      const entry = parsed(line);
      if (!entry) continue;
      if (entry.type === "event_msg" && within(entry, "payload", "type") === "token_count") {
        if (contextTokens === undefined) {
          const ctx = readContextTokens(entry);
          if (ctx > 0) contextTokens = ctx;
        }
        if (contextLimit === undefined) {
          const lim = readContextLimit(entry);
          if (lim) contextLimit = lim;
        }
      } else if (entry.type === "turn_context" || entry.type === "session_meta") {
        if (model === undefined) {
          const m = within(entry, "payload", "model") ?? within(entry, "payload", "collaboration_mode", "settings", "model");
          if (typeof m === "string" && m.trim()) model = m.trim();
        }
        if (contextLimit === undefined) {
          const lim = readContextLimit(entry);
          if (lim) contextLimit = lim;
        }
        // `turn_context` / `session_meta` marks the start of the latest turn: never stitch usage or limits from earlier turns.
        break;
      }
      if (contextTokens !== undefined && contextLimit !== undefined && model !== undefined) break;
    }
    return contextTokens !== undefined || contextLimit !== undefined || model !== undefined
      ? {
          ...(contextTokens !== undefined ? { contextTokens } : {}),
          ...(contextLimit !== undefined ? { contextLimit } : {}),
          ...(model !== undefined ? { model } : {}),
        }
      : null;
  } catch {
    return null;
  }
}
