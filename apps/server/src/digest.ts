import { and, eq, gte, isNotNull } from "drizzle-orm";
import { atLeast, calendarSources, tIn, type CalendarSource, type DigestSetting, type Locale } from "@nootion/shared";
import type { Db } from "./db/index.js";
import { pages, users } from "./db/schema.js";
import type { ProseMirrorNode } from "./collab.js";
import { homePageOf } from "./home.js";
import { sourceEvents } from "./ical.js";
import { getPageRole } from "./permissions.js";
import { listReminders } from "./reminders.js";
import { listTasks } from "./tasks.js";
import type { Mailer } from "./mail.js";

/** How far ahead events and to-dos are listed. */
const AHEAD_DAYS = 7;
const MAX_LINES = 15;

/** The day ("YYYY-MM-DD") and hour it is in a time zone. */
export function localTime(now: Date, tz: string): { day: string; hour: number } {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" })
    .formatToParts(now)
    .reduce<Record<string, string>>((o, p) => ({ ...o, [p.type]: p.value }), {});
  return { day: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour) };
}

const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/** "Fri 11 Dec" (and "09:00") of a stored date, as written (dates are kept in the person's own time). */
function when(date: string, locale: Locale): string {
  const day = new Intl.DateTimeFormat(locale, { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" }).format(
    new Date(`${date.slice(0, 10)}T00:00:00Z`),
  );
  return date.length > 10 ? `${day} ${date.slice(11, 16)}` : day;
}

/** Sources of the "Upcoming events" (and calendar) blocks of the person's Home page. */
function homeSources(db: Db, userId: string): CalendarSource[] {
  const home = homePageOf(db, userId);
  const content = home ? (db.select({ c: pages.contentJson }).from(pages).where(eq(pages.id, home)).get()?.c as ProseMirrorNode | null) : null;
  const out: CalendarSource[] = [];
  const walk = (n: ProseMirrorNode | undefined) => {
    if (!n) return;
    if (n.type === "upcomingEvents" || n.type === "calendarBlock") out.push(...calendarSources(n.attrs?.sources));
    n.content?.forEach(walk);
  };
  walk(content ?? undefined);
  return out;
}

/** The digest of one person for the day: null when there is nothing to tell. */
export function buildDigest(db: Db, userId: string, opts: { locale: Locale; tz: string; now: Date; appUrl: string }): { subject: string; text: string } | null {
  const { locale, now } = opts;
  const today = localTime(now, opts.tz).day;
  const last = addDays(today, AHEAD_DAYS - 1);
  const inRange = (date: string) => date.slice(0, 10) >= today && date.slice(0, 10) <= last;
  const line = (s: string) => `• ${s}`;

  const events = [
    ...sourceEvents(db, userId, homeSources(db, userId), opts.appUrl)
      .filter((e) => inRange(e.start) || (e.end && e.start.slice(0, 10) < today && e.end.slice(0, 10) >= today))
      .map((e) => ({ date: e.start < today ? today : e.start, text: e.title || tIn(locale, "common.untitled") })),
    ...listReminders(db, userId, now)
      .filter((r) => inRange(r.date))
      .map((r) => ({ date: r.date, text: r.text || r.pageTitle || tIn(locale, "common.untitled") })),
  ].sort((a, b) => a.date.localeCompare(b.date));

  const tasks = listTasks(db, userId, { dated: true }, now)
    .tasks.filter((x) => !x.checked && x.date && x.date.slice(0, 10) <= last)
    .sort((a, b) => a.date!.localeCompare(b.date!));

  // Pages changed in the last day, by anyone, that the person can read.
  const changed = db
    .select({ id: pages.id, title: pages.title, kind: pages.kind, by: users.name })
    .from(pages)
    .leftJoin(users, eq(users.id, pages.updatedBy))
    .where(and(gte(pages.updatedAt, new Date(now.getTime() - 86_400_000)), eq(pages.template, false), isNotNull(pages.updatedBy)))
    .all()
    .filter((p) => p.kind !== "block" && atLeast(getPageRole(db, userId, p.id), "viewer"));

  if (!events.length && !tasks.length && !changed.length) return null;

  const section = (title: string, lines: string[]) =>
    lines.length
      ? [
          `${title}\n${lines.slice(0, MAX_LINES).join("\n")}${lines.length > MAX_LINES ? `\n${tIn(locale, "digest.more", { n: lines.length - MAX_LINES })}` : ""}`,
        ]
      : [];
  const text = [
    tIn(locale, "digest.intro", { day: when(today, locale) }),
    ...section(
      tIn(locale, "digest.events"),
      events.map((e) => line(`${when(e.date, locale)} — ${e.text}`)),
    ),
    ...section(
      tIn(locale, "digest.tasks"),
      tasks.map((x) =>
        line(
          `${x.date!.slice(0, 10) < today ? `⚠ ${tIn(locale, "digest.overdue")} ` : ""}${when(x.date!, locale)} — ${x.text} (${x.pageTitle || tIn(locale, "common.untitled")})`,
        ),
      ),
    ),
    ...section(
      tIn(locale, "digest.changes", { n: changed.length }),
      changed.map((p) => line(`${p.title || tIn(locale, "common.untitled")}${p.by ? ` — ${p.by}` : ""}`)),
    ),
  ].join("\n\n");
  return { subject: tIn(locale, "digest.subject", { day: when(today, locale) }), text };
}

/** Sends each digest once a day, at the hour its person chose, in their time zone. */
export function createDigests(db: Db, mailer: Mailer, opts: { appUrl: string; log: { warn: (o: unknown, msg: string) => void } }) {
  async function tick(now = new Date()) {
    if (!mailer.enabled()) return;
    const due = db
      .select({ id: users.id, email: users.email, locale: users.locale, digest: users.digest })
      .from(users)
      .where(and(isNotNull(users.digest), eq(users.disabled, false)))
      .all();
    for (const u of due) {
      const d = u.digest as (DigestSetting & { sentOn?: string }) | null;
      if (!d) continue;
      const { day, hour } = localTime(now, d.tz);
      if (hour < d.hour || d.sentOn === day) continue;
      // Marked first: a failure isn't retried every minute.
      db.update(users)
        .set({ digest: { ...d, sentOn: day } })
        .where(eq(users.id, u.id))
        .run();
      const locale = u.locale as Locale;
      const digest = buildDigest(db, u.id, { locale, tz: d.tz, now, appUrl: opts.appUrl });
      if (!digest) continue;
      try {
        await mailer.send({
          to: u.email,
          subject: digest.subject,
          text: digest.text,
          action: { label: tIn(locale, "mail.openNootion"), url: opts.appUrl },
          footer: tIn(locale, "mail.footer", { url: `${opts.appUrl}/account#email` }),
        });
      } catch (err) {
        opts.log.warn({ err }, "Couldn't send a daily digest");
      }
    }
  }
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    void tick()
      .catch((err) => opts.log.warn({ err }, "Couldn't send the daily digests"))
      .finally(() => (running = false));
  }, 60_000);
  timer.unref();
  return { tick, stop: () => clearInterval(timer) };
}

export type Digests = ReturnType<typeof createDigests>;
