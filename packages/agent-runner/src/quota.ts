/** The plan of the command line's account is used up: nothing is wrong with the work, it goes on later. */
export class QuotaError extends Error {
  constructor(
    /** What the command line said. */
    message: string,
    /** When the plan is there again, if it said so. */
    readonly resetsAt: Date | null = null,
    /** Nobody is signed in to it: it goes on once someone is. */
    readonly signedOut = false,
  ) {
    super(message);
  }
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
  if (month) {
    there = Date.UTC(today.getUTCFullYear(), MONTHS.indexOf(month.toLowerCase()), Number(day), h, Number(minute));
    if (there < here - DAY) there = Date.UTC(today.getUTCFullYear() + 1, MONTHS.indexOf(month.toLowerCase()), Number(day), h, Number(minute));
  } else if (weekday) {
    there += ((DAYS.indexOf(weekday.toLowerCase()) - today.getUTCDay() + 7) % 7) * DAY;
    if (there <= here) there += 7 * DAY;
  } else if (there <= here) there += DAY;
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
  /not (?:logged|signed) in\b|please (?:run|use) [`'"]?\/?login|run [`'"]?(?:codex|claude|grok|gemini|kimi) (?:auth )?login|please set an auth method|no auth type is selected|to authenticate, you can use any|oauth token (?:has )?(?:expired|been revoked)|refresh token (?:was |has been |has )?(?:already used|expired|revoked)|login (?:is )?required/i;

/** Whether what a failed command line printed last says that nobody is signed in to it. */
export function signedOutIn(output: string): QuotaError | null {
  const tail = output.slice(-1500);
  const said = SIGNED_OUT.exec(tail);
  if (!said) return null;
  const line = tail.slice(tail.lastIndexOf("\n", said.index) + 1).split("\n")[0]!;
  return new QuotaError(line.trim().slice(0, 300), null, true);
}

/** What a command line that still worked warned about its plan, if anything. */
export const nearlyUsedUp = (stderr: string): string | null => NEARLY.exec(stderr.slice(-1500))?.[0] ?? null;

/** How long to wait before the plan is tried again: until it is said to be there, or longer each time. Never all at once. */
export function nextTry(tries: number, resetsAt: Date | null, now = new Date(), random = Math.random): number {
  // A time may be read wrongly, or the plan be extended: it is looked at now and then all the same.
  if (resetsAt && resetsAt > now) return Math.min(resetsAt.getTime() - now.getTime() + (5 + random() * 55) * SEC, 6 * HOUR);
  return Math.min(5 * MIN * 2 ** tries, HOUR) * (0.8 + random() * 0.4);
}
