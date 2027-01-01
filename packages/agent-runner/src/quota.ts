import { sanitizeSensitiveText, sortPlanWindows, type AgentPlan, type AgentPlanWindow, type AgentQuotaProbe } from "@nootion/shared";

/** The plan of the command line's account is used up: nothing is wrong with the work, it goes on later. */
export class QuotaError extends Error {
  constructor(
    /** What the command line said. */
    message: string,
    /** When the plan is there again, if it said so. */
    readonly resetsAt: Date | null = null,
    /** Nobody is signed in to it: it goes on once someone is. */
    readonly signedOut = false,
    /** Structured sanitized probe/execution evidence for diagnostics. */
    readonly probe: AgentQuotaProbe | null = null,
  ) {
    super(message);
  }
}

/** A probe failed without explicit auth/quota evidence: treated as unknown and never blocks tasks. */
export class ProbeUnknownError extends Error {
  constructor(readonly probe: AgentQuotaProbe) {
    super(probe.basis || "Probe outcome unknown");
  }
}

/** Strips tokens, OAuth URLs, cookies, and credentials from CLI stdout/stderr before storing or displaying. */
export function sanitizeProbeOutput(text: string, maxLen = 800): string {
  return sanitizeSensitiveText(text, maxLen);
}

/** Formats a CLI command for diagnostics while redacting the prompt body. */
export function formatProbeCommand(binary: string, args: string[]): string {
  const out: string[] = [binary];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "-p" || arg === "--prompt" || arg === "--message") {
      out.push(arg, "<prompt>");
      i++;
      continue;
    }
    if (arg.length > 120) {
      out.push("<prompt>");
      continue;
    }
    out.push(arg);
  }
  return out.join(" ").slice(0, 300);
}

const USED_UP =
  /usage limit (?:has been )?reached|(?:hit|reached) your [^\n]{0,40}?limit|limit reached\b[^\n]{0,20}\bresets|insufficient_quota|exceeded your current quota|resource_exhausted|(?:quota|rate limit) (?:has been )?(?:exceeded|exhausted|reached)|exhausted your (?:capacity|quota)|too many requests|(?:status|error|http|code)[^\n]{0,12}\b429\b|credit balance is too low|out of (?:extra )?(?:usage|credits)/i;
const NEARLY = /(?:approaching|nearing|close to) (?:your |the )?[^\n]{0,20}(?:usage|rate) limit|\b(?:[89]\d|100)% of your [^\n]{0,30}limit/i;

const [SEC, MIN, HOUR, DAY] = [1000, 60_000, 3_600_000, 86_400_000];
const UNITS: Record<string, number> = { d: DAY, h: HOUR, m: MIN, s: SEC };
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

/** The clock on the wall in a time zone, as if it were UTC; that of this computer when the zone is unknown. */
function wall(now: Date, zone: string | undefined): number {
  const read = (timeZone?: string) => {
    const parts = new Intl.DateTimeFormat("en-US", {
      ...(timeZone ? { timeZone } : {}),
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    }).formatToParts(now);
    const n = (type: string) => Number(parts.find((p) => p.type === type)!.value);
    return Date.UTC(n("year"), n("month") - 1, n("day"), n("hour"), n("minute"), n("second"));
  };
  try {
    return read(zone);
  } catch {
    return read();
  }
}

/** When a message says that the plan is there again: a time stamp, after a while, or at an hour, maybe of some day. */
function resetTime(text: string, now: Date): Date | null {
  const later = (ms: number) => (ms > now.getTime() && ms < now.getTime() + 40 * DAY ? new Date(ms) : null);

  const epoch = /\|\s*(\d{10})(\d{3})?\b/.exec(text) ?? /reset\w*["']?\s*[:=]\s*["']?(\d{10})(\d{3})?\b/i.exec(text);
  if (epoch) return later(Number(epoch[1]) * 1000);
  const stamp = /(\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:?\d\d))/.exec(text);
  if (stamp && later(Date.parse(stamp[1]!))) return later(Date.parse(stamp[1]!));

  const span =
    /(?:\b(?:in|after)\s+|retry-?_?(?:delay|after)["']?\s*[:=]\s*["']?)((?:\d+(?:\.\d+)?\s*(?:days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-z])[\s,]*(?:and\s+)?)+)/i.exec(
      text,
    );
  if (span) {
    let ms = 0;
    for (const [, n, unit] of span[1]!.matchAll(/(\d+(?:\.\d+)?)\s*([dhms])/gi)) ms += Number(n) * UNITS[unit!.toLowerCase()]!;
    if (ms > 0) return later(now.getTime() + ms);
  }

  const at =
    /\b(?:resets?|again|until|available)\b[^\n\d]{0,15}?(?:(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+\d{4})?,?\s+(?:at\s+)?|\b(sun|mon|tue|wed|thu|fri|sat)[a-z]*,?\s+(?:at\s+)?)?(\d{1,2})(?::(\d\d))?\s*(am|pm)?(?:\s*\(([\w/+-]+)\))?/i.exec(
      text,
    );
  if (!at || (!at[5] && !at[6])) return null;
  const [, month, day, weekday, hour, minute = "0", half, zone] = at;
  const h = half ? (Number(hour) % 12) + (half.toLowerCase() === "pm" ? 12 : 0) : Number(hour);
  const here = wall(now, zone);
  const today = new Date(here);
  let there = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate(), h, Number(minute));
  const sameMinuteRetry = () => new Date(now.getTime() + Math.max(15 * SEC, MIN - (here - there) + 5 * SEC));
  if (month) {
    there = Date.UTC(today.getUTCFullYear(), MONTHS.indexOf(month.toLowerCase()), Number(day), h, Number(minute));
    if (there <= here && here - there < 2 * MIN) return sameMinuteRetry();
    if (there < here - DAY) there = Date.UTC(today.getUTCFullYear() + 1, MONTHS.indexOf(month.toLowerCase()), Number(day), h, Number(minute));
  } else if (weekday) {
    there += ((DAYS.indexOf(weekday.toLowerCase()) - today.getUTCDay() + 7) % 7) * DAY;
    if (there <= here && here - there < 2 * MIN) return sameMinuteRetry();
    if (there <= here) there += 7 * DAY;
  } else if (there <= here) {
    // CLI messages like "try again at 12:02 AM" drop seconds (:38 -> :00); probing inside that same minute must retry
    // after the minute boundary rather than wrapping forward by 24 hours.
    if (here - there < 2 * MIN) return sameMinuteRetry();
    there += DAY;
  }
  return later(now.getTime() + there - here);
}

/** Whether what a failed command line printed last says that its plan is used up. */
export function quotaIn(output: string, now = new Date()): QuotaError | null {
  const tail = output.slice(-1500);
  const said = USED_UP.exec(tail);
  if (!said) return null;
  const line = tail.slice(tail.lastIndexOf("\n", said.index) + 1).split("\n")[0]!;
  return new QuotaError(
    line
      .replace(/\|\s*\d{10,13}/, "")
      .trim()
      .slice(0, 300),
    resetTime(tail.slice(Math.max(0, said.index - 200)), now),
  );
}

const SIGNED_OUT =
  /not (?:logged|signed) in\b|please (?:run|use) [`'"]?\/?login|run [`'"]?(?:codex|claude|grok|gemini|kimi) (?:auth )?login|please set an auth method|no auth type is selected|to authenticate, you can use any|oauth token (?:has )?(?:expired|been revoked)|refresh token (?:was |has been |has )?(?:already used|expired|revoked)|login (?:is )?required|authentication required[^\n]{0,120}(?:log in|sign in|oauth|visit the url)|please sign in to (?:view|continue|use)/i;

/** Whether what a failed command line printed last says that nobody is signed in to it. */
export function signedOutIn(output: string): QuotaError | null {
  const tail = output.slice(-1500);
  const said = SIGNED_OUT.exec(tail);
  if (!said) return null;
  const line = tail.slice(tail.lastIndexOf("\n", said.index) + 1).split("\n")[0]!;
  return new QuotaError(sanitizeProbeOutput(line, 300), null, true);
}

/**
 * Classifies a CLI failure strictly: only explicit non-empty auth or quota errors paired with a non-zero exit code
 * (or explicit JSON error) produce `signed_out` or `exhausted`. Empty output, timeouts, spawn failures, or ambiguous
 * errors always resolve to `unknown` so tasks are never falsely blocked.
 */
export function classifyCliFailure(opts: {
  command: string;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  parsedError?: string | null;
  source: "probe" | "execution" | "usage_log";
  now?: Date;
}): { outcome: "signed_out" | "exhausted" | "unknown"; error: QuotaError | null; probe: AgentQuotaProbe } {
  const now = opts.now ?? new Date();
  const at = now.toISOString();
  const rawCombined = [opts.parsedError, opts.stderr, opts.stdout].filter((s) => typeof s === "string" && s.trim()).join("\n");
  const sanitized = sanitizeProbeOutput(rawCombined, 800);
  const exitText = opts.exitCode === null ? "exit null" : `exit ${opts.exitCode}`;

  // Exit 0 with no structured error never constitutes a quota/auth failure.
  if (opts.exitCode === 0 && !opts.parsedError) {
    return {
      outcome: "unknown",
      error: null,
      probe: {
        outcome: "unknown",
        command: opts.command,
        exitCode: 0,
        output: sanitized,
        basis: "Command exited 0 without explicit error — treated as unknown (non-blocking)",
        at,
        source: opts.source,
      },
    };
  }

  if (!rawCombined.trim()) {
    return {
      outcome: "unknown",
      error: null,
      probe: {
        outcome: "unknown",
        command: opts.command,
        exitCode: opts.exitCode,
        output: "",
        basis: `Empty output (${exitText}) — treated as unknown (non-blocking)`,
        at,
        source: opts.source,
      },
    };
  }

  const quota = opts.parsedError ? quotaIn(opts.parsedError, now) : (quotaIn(opts.stderr, now) ?? quotaIn(opts.stdout, now));
  if (quota) {
    const probe: AgentQuotaProbe = {
      outcome: "exhausted",
      command: opts.command,
      exitCode: opts.exitCode,
      output: sanitized,
      basis: `Matched quota exhaustion (${exitText}): ${sanitizeProbeOutput(quota.message, 200)}`,
      at,
      source: opts.source,
    };
    return {
      outcome: "exhausted",
      error: new QuotaError(sanitizeProbeOutput(quota.message, 300), quota.resetsAt, false, probe),
      probe,
    };
  }

  const signedOut = signedOutIn(opts.parsedError ?? `${opts.stdout}\n${opts.stderr}`);
  if (signedOut) {
    const probe: AgentQuotaProbe = {
      outcome: "signed_out",
      command: opts.command,
      exitCode: opts.exitCode,
      output: sanitized,
      basis: `Matched sign-out error (${exitText}): ${sanitizeProbeOutput(signedOut.message, 200)}`,
      at,
      source: opts.source,
    };
    return {
      outcome: "signed_out",
      error: new QuotaError(sanitizeProbeOutput(signedOut.message, 300), null, true, probe),
      probe,
    };
  }

  return {
    outcome: "unknown",
    error: null,
    probe: {
      outcome: "unknown",
      command: opts.command,
      exitCode: opts.exitCode,
      output: sanitized,
      basis: `No explicit auth/quota error (${exitText}) — treated as unknown (non-blocking)`,
      at,
      source: opts.source,
    },
  };
}

/** What a command line that still worked warned about its plan, if anything. */
export const nearlyUsedUp = (stderr: string): string | null => NEARLY.exec(stderr.slice(-1500))?.[0] ?? null;

/** What the limits Claude Code tells of last, in minutes. */
const CLAUDE_WINDOWS: Record<string, number> = { five_hour: 300, seven_day: 10_080 };

interface ClaudeLimit {
  /** A share of 1, as the descriptions in Claude Code 2.1.358 say; often left out as long as the limit is far. */
  utilization?: unknown;
  /** In seconds. */
  resetsAt?: unknown;
}
/** In that version too, though not all of it is in its public documentation: the limit that counts now, and each of them by name. */
type ClaudeLimits = ClaudeLimit & { rateLimitType?: unknown; unifiedWindows?: unknown };

/** Extract Claude Code rate-limit windows (5-hour, 7-day, etc.) from a sequence of `rate_limit_event` objects. */
export function claudeRateLimitWindows(events: unknown[]): AgentPlanWindow[] {
  const windows = new Map<string, AgentPlanWindow>();
  const hear = (type: string, limit: ClaudeLimit | null) => {
    // "seven_day_opus": the week of one model. What is paid beyond the plan ("overage") is no window of it.
    const length = Object.keys(CLAUDE_WINDOWS).find((k) => type.startsWith(k));
    if (!limit || typeof limit !== "object" || (type && !length)) return;
    const { resetsAt, utilization } = limit;
    // Beyond 2 it would be told in another unit than the one known here: better nothing than a wrong number.
    const used = typeof utilization === "number" && utilization >= 0 && utilization <= 2 ? Math.round(utilization * 1000) / 10 : null;
    const until = typeof resetsAt === "number" && resetsAt > 0 ? new Date(resetsAt * 1000).toISOString() : null;
    if (used === null && until === null) return;
    const before = windows.get(type);
    windows.set(type, {
      name: length ? type.slice(length.length + 1) : "",
      minutes: length ? CLAUDE_WINDOWS[length]! : null,
      usedPercent: used ?? (before?.resetsAt === until ? before.usedPercent : null),
      resetsAt: until,
    });
  };
  for (const event of events) {
    const said = event as { type?: string; rate_limit_info?: ClaudeLimits } | null;
    const info = said?.type === "rate_limit_event" ? said.rate_limit_info : undefined;
    if (!info || typeof info !== "object") continue;
    for (const [type, limit] of Object.entries(info.unifiedWindows ?? {})) if (type) hear(type, limit as ClaudeLimit | null);
    hear(typeof info.rateLimitType === "string" ? info.rateLimitType : "", info);
  }
  return sortPlanWindows([...windows.values()], "claude-code").slice(0, 8);
}

/**
 * The limits Antigravity tells with `agy usage --json`: a group of models each, for 5 hours and for a week. Null when it
 * doesn't, as when it is signed in with an API key.
 */
export function antigravityPlan(stdout: string, now = new Date()): AgentPlan | null {
  let groups: unknown;
  try {
    groups = (JSON.parse(stdout) as { command?: { data?: { groups?: unknown } } }).command?.data?.groups;
  } catch {
    return null;
  }
  if (!Array.isArray(groups)) return null;
  const windows = (groups as { name?: unknown; buckets?: unknown }[]).flatMap(({ name, buckets }) =>
    (Array.isArray(buckets) ? (buckets as Record<string, unknown>[]) : []).map((b): AgentPlanWindow => {
      const kind = String(b.window ?? b.id ?? "");
      const hours = /(\d+)h$/.exec(kind)?.[1];
      const left = b.remaining_fraction;
      // For an unused 5h bucket agy can report the poll time plus five hours.
      const idle = Number(hours) === 5 && left === 1;
      const resetsAt = new Date(String(b.reset_time ?? ""));
      return {
        name: String(name ?? "").trim().slice(0, 40),
        minutes: kind.endsWith("weekly") ? 7 * 24 * 60 : Number(hours) > 0 ? Number(hours) * 60 : null,
        usedPercent: typeof left === "number" ? Math.min(100, Math.max(0, Math.round((1 - left) * 1000) / 10)) : null,
        // What is left was told just now: a time gone by is of the window before, unused since.
        resetsAt: !idle && resetsAt > now ? resetsAt.toISOString() : null,
      };
    }),
  );
  return windows.length ? { at: now.toISOString(), windows: sortPlanWindows(windows, "antigravity").slice(0, 8) } : null;
}

const PERIOD_MINUTES: Record<string, number> = {
  hourly: 60,
  daily: 24 * 60,
  weekly: 7 * 24 * 60,
  monthly: 30 * 24 * 60,
};

/**
 * Reads a plan from a CLI `usage --json` payload. Understands Grok's monthly window and pay-as-you-go
 * cap, and any other object that already names `windows` or a `usedPercent`.
 */
export function usageJsonPlan(stdout: string, now = new Date()): AgentPlan | null {
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(stdout) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!data || typeof data !== "object") return null;
  const windows: AgentPlanWindow[] = [];
  if (Array.isArray(data.windows)) {
    for (const raw of data.windows as Record<string, unknown>[]) {
      if (!raw || typeof raw !== "object") continue;
      const used = typeof raw.usedPercent === "number" ? raw.usedPercent : typeof raw.used_percent === "number" ? raw.used_percent : null;
      const resets = typeof raw.resetsAt === "string" ? raw.resetsAt : typeof raw.reset_time === "string" ? raw.reset_time : null;
      const resetAt = resets ? new Date(resets) : null;
      windows.push({
        name: String(raw.name ?? "").trim().slice(0, 40),
        minutes: typeof raw.minutes === "number" ? raw.minutes : null,
        usedPercent: used == null ? null : Math.min(100, Math.max(0, Math.round(used * 10) / 10)),
        resetsAt: resetAt && resetAt > now ? resetAt.toISOString() : null,
      });
    }
  }
  if (typeof data.usedPercent === "number") {
    const period = typeof data.period === "string" ? data.period : "";
    const resets = typeof data.resetsAt === "string" ? new Date(data.resetsAt) : null;
    windows.push({
      name: typeof data.plan === "string" ? data.plan.slice(0, 40) : "",
      minutes: PERIOD_MINUTES[period] ?? null,
      usedPercent: Math.min(100, Math.max(0, Math.round(data.usedPercent * 10) / 10)),
      resetsAt: resets && resets > now ? resets.toISOString() : null,
    });
  }
  const pay = data.payAsYouGo;
  if (pay && typeof pay === "object") {
    const row = pay as { mode?: unknown; usedCents?: unknown; limitCents?: unknown };
    if (row.mode === "limited" && typeof row.usedCents === "number" && typeof row.limitCents === "number" && row.limitCents > 0) {
      windows.push({
        name: "pay-as-you-go",
        minutes: null,
        usedPercent: Math.min(100, Math.max(0, Math.round((row.usedCents / row.limitCents) * 1000) / 10)),
        resetsAt: null,
        usedCents: Math.max(0, Math.round(row.usedCents)),
        limitCents: Math.max(0, Math.round(row.limitCents)),
      });
    }
  }
  return windows.length ? { at: now.toISOString(), windows: sortPlanWindows(windows).slice(0, 8) } : null;
}

/** The limits of the plan among all that Claude Code printed while it worked (`rate_limit_event`), each as told last. */
export function planIn(stdout: string, now = new Date()): AgentPlan | null {
  if (!stdout.includes('"rate_limit_event"')) return null;
  let events: unknown;
  try {
    events = JSON.parse(stdout);
  } catch {
    return null;
  }
  const windows = Array.isArray(events) ? claudeRateLimitWindows(events) : [];
  return windows.length ? { at: now.toISOString(), windows } : null;
}

/** How long to wait before the plan is tried again: until it is said to be there, or longer each time. Never all at once. */
export function nextTry(tries: number, resetsAt: Date | null, now = new Date(), random = Math.random): number {
  // A time may be read wrongly, or the plan be extended: it is looked at now and then all the same.
  if (resetsAt && resetsAt > now) return Math.min(resetsAt.getTime() - now.getTime() + (5 + random() * 55) * SEC, 6 * HOUR);
  return Math.min(5 * MIN * 2 ** tries, HOUR) * (0.8 + random() * 0.4);
}
