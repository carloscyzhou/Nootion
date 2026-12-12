import { and, eq, gte, inArray, isNotNull, isNull, like, ne } from "drizzle-orm";
import { atLeast, calendarSources, tIn, type CalendarSource, type DigestSetting, type Locale } from "@nootion/shared";
import type { Db } from "./db/index.js";
import { pageSnapshots, pages, users } from "./db/schema.js";
import { SNAPSHOT_INTERVAL } from "./history.js";
import type { ProseMirrorNode } from "./collab.js";
import { homePageOf } from "./home.js";
import { sourceEvents } from "./ical.js";
import { getPageRole } from "./permissions.js";
import { listReminders } from "./reminders.js";
import { listTasks } from "./tasks.js";
import { digestActionUrl } from "./digest-actions.js";
import { listNotifications } from "./routes/comments.js";
import { listPageMentions } from "./mentions.js";
import type { MailItem, MailSection, Mailer } from "./mail.js";

/** How far ahead events and to-dos are listed. */
const AHEAD_DAYS = 7;

/** The note of the AI: its first lines open the e-mail; its "- [page title] …" lines are suggestions, linked to those pages. */
export function splitNote(note: string | null, pages: { title: string; url: string }[]): { intro: string; suggestions: MailItem[] } {
  const lines = (note ?? "").split("\n").map((l) => l.trim());
  const suggestions = lines
    .filter((l) => /^[-•*]\s+/.test(l))
    .slice(0, 3)
    .map((l) => {
      const m = /^[-•*]\s+(?:\[([^\]]+)\]|【([^】]+)】)\s*[:：-]?\s*(.+)$/.exec(l);
      const text = (m ? m[3]! : l.replace(/^[-•*]\s+/, "")).replace(/\*\*/g, "");
      const named = m && (m[1] ?? m[2])!.trim();
      const found = named ? pages.find((p) => p.title === named) : undefined;
      return found ? { text, url: found.url, sub: found.title } : { text, ...(named ? { sub: named } : {}) };
    });
  const intro = lines
    .filter((l) => l && !/^[-•*]\s+/.test(l))
    .join(" ")
    .trim();
  return { intro, suggestions };
}

/** The day ("YYYY-MM-DD"), hour and minute it is in a time zone. */
export function localTime(now: Date, tz: string): { day: string; hour: number; minute: number } {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  })
    .formatToParts(now)
    .reduce<Record<string, string>>((o, p) => ({ ...o, [p.type]: p.value }), {});
  return { day: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour), minute: Number(parts.minute) };
}

const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/** "Fri 11 Dec" (and "09:00") of a stored date, as written (dates are kept in the person's own time). */
/** The English name of a language tag ("zh-Hans" → "Simplified Chinese"), as models read it best; undefined for none. */
export function languageName(tag: string | null | undefined): string | undefined {
  if (!tag) return undefined;
  try {
    return new Intl.DisplayNames(["en"], { type: "language" }).of(tag) ?? undefined;
  } catch {
    return undefined;
  }
}

function when(date: string, locale: Locale): string {
  const day = new Intl.DateTimeFormat(locale, { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" }).format(
    new Date(`${date.slice(0, 10)}T00:00:00Z`),
  );
  return date.length > 10 ? `${day} ${date.slice(11, 16)}` : day;
}

const DAY = 86_400_000;
/** Pages worked on lately: those edited in the last week. */
const RECENT_DAYS = 7;
/** Work left aside: a page worked on over several days, untouched since this many days (and up to LOOK_BACK). */
const ASIDE_DAYS = 14;
const LOOK_BACK_DAYS = 60;
/** A heavy day: about this long spent writing (each version of a page stands for up to ten minutes), or this many pages. */
const HEAVY_MINUTES = 6 * 60;
const HEAVY_PAGES = 15;
/** The pages worked on whose text goes to the note's writer (the AI), and how much of each. */
const READ_PAGES = 3;
const READ_CHARS = 1500;

export interface Activity {
  /** Pages the person edited in the last week: on how many days, and when last. */
  recent: { id: string; title: string; days: number; last: Date }[];
  /** Pages they worked on over several days, then left. */
  aside: { id: string; title: string; daysAgo: number }[];
  /** Their last day, when it was a long one: about how many minutes of writing, over how many pages. */
  heavy: { minutes: number; pages: number } | null;
}

/** What the person has been doing, from the versions of pages they wrote (the history of each page). */
export function activityOf(db: Db, userId: string, now: Date, tz: string): Activity {
  const rows = db
    .select({ pageId: pageSnapshots.pageId, authors: pageSnapshots.authors, at: pageSnapshots.createdAt, title: pages.title })
    .from(pageSnapshots)
    .innerJoin(pages, eq(pages.id, pageSnapshots.pageId))
    .where(
      and(
        gte(pageSnapshots.createdAt, new Date(now.getTime() - LOOK_BACK_DAYS * DAY)),
        like(pageSnapshots.authors, `%"${userId}"%`),
        isNull(pages.deletedAt),
        eq(pages.template, false),
        ne(pages.kind, "block"),
      ),
    )
    .all()
    .filter((r) => r.authors.includes(userId));
  const byPage = new Map<string, { title: string; days: Set<string>; last: Date }>();
  for (const r of rows) {
    const p = byPage.get(r.pageId) ?? { title: r.title, days: new Set<string>(), last: r.at };
    p.days.add(localTime(r.at, tz).day);
    if (r.at > p.last) p.last = r.at;
    byPage.set(r.pageId, p);
  }
  const all = [...byPage.entries()].map(([id, p]) => ({ id, title: p.title, days: p.days.size, last: p.last }));
  const recent = all.filter((p) => now.getTime() - p.last.getTime() <= RECENT_DAYS * DAY).sort((a, b) => b.days - a.days || +b.last - +a.last);
  const aside = all
    .filter((p) => p.days >= 2 && now.getTime() - p.last.getTime() > ASIDE_DAYS * DAY)
    .map((p) => ({ id: p.id, title: p.title, daysAgo: Math.floor((now.getTime() - p.last.getTime()) / DAY) }))
    .sort((a, b) => a.daysAgo - b.daysAgo);
  const lastDay = rows.filter((r) => now.getTime() - r.at.getTime() <= DAY);
  const minutes = Math.round((lastDay.length * SNAPSHOT_INTERVAL) / 60_000);
  const pagesTouched = new Set(lastDay.map((r) => r.pageId)).size;
  const heavy = minutes >= HEAVY_MINUTES || pagesTouched >= HEAVY_PAGES ? { minutes, pages: pagesTouched } : null;
  return { recent, aside, heavy };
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
export function buildDigest(
  db: Db,
  userId: string,
  /** `always`: a digest even with nothing to tell (a test). */
  /** `secret`: APP_SECRET, to sign the "Done" and "Tomorrow" links of the to-dos (none without it). */
  /** `weekly`: a look back at last week too (sent on Mondays to those who want it). */
  opts: { locale: Locale; tz: string; now: Date; appUrl: string; always?: boolean; secret?: string; weekly?: boolean },
): { subject: string; text: string; sections: MailSection[]; facts: string; pages: { title: string; url: string }[] } | null {
  const { locale, now } = opts;
  const today = localTime(now, opts.tz).day;
  const last = addDays(today, AHEAD_DAYS - 1);
  const inRange = (date: string) => date.slice(0, 10) >= today && date.slice(0, 10) <= last;
  const page = (id: string) => `${opts.appUrl}/page/${id}`;

  const events = [
    ...sourceEvents(db, userId, homeSources(db, userId), opts.appUrl)
      .filter((e) => inRange(e.start) || (e.end && e.start.slice(0, 10) < today && e.end.slice(0, 10) >= today))
      .map((e) => ({ date: e.start < today ? today : e.start, text: e.title || tIn(locale, "common.untitled"), url: e.url, sub: e.calendar })),
    ...listReminders(db, userId, now)
      .filter((r) => inRange(r.date))
      .map((r) => ({ date: r.date, text: r.text || r.pageTitle || tIn(locale, "common.untitled"), url: page(r.pageId), sub: r.pageTitle })),
  ].sort((a, b) => a.date.localeCompare(b.date));

  const listed = listTasks(db, userId, { dated: true }, now);
  const tasks = listed.tasks.filter((x) => !x.checked && x.date && x.date.slice(0, 10) <= last).sort((a, b) => a.date!.localeCompare(b.date!));
  const yesterday = addDays(today, -1);
  const activity = activityOf(db, userId, now, opts.tz);
  // To-dos checked yesterday that were theirs: mentioning them, or on a page they wrote in that week.
  // shortcut: who checked a to-do isn't kept, so one checked by someone else on such a page counts too.
  const worked = new Set(activity.recent.map((p) => p.id));
  const doneYesterday = listTasks(db, userId, {}, now).done.filter(
    (x) => x.checkedAt && localTime(new Date(x.checkedAt), opts.tz).day === yesterday && (x.mentionsMe || worked.has(x.pageId)),
  );

  // The weekly look back: their to-dos checked over the last seven days.
  const weekStart = addDays(today, -7);
  const doneWeek = opts.weekly
    ? listTasks(db, userId, {}, now).done.filter((x) => {
        const day = x.checkedAt ? localTime(new Date(x.checkedAt), opts.tz).day : "";
        return day >= weekStart && day < today && (x.mentionsMe || worked.has(x.pageId));
      })
    : [];

  // Mentions and replies they haven't read yet, newest first.
  const waiting = [...listNotifications(db, userId), ...listPageMentions(db, userId, locale)]
    .filter((n) => !n.read)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

  // Pages others changed in the last day, that the person can read (their own work is told below).
  const changed = db
    .select({ id: pages.id, title: pages.title, kind: pages.kind, by: users.name })
    .from(pages)
    .leftJoin(users, eq(users.id, pages.updatedBy))
    .where(and(gte(pages.updatedAt, new Date(now.getTime() - DAY)), eq(pages.template, false), isNotNull(pages.updatedBy), ne(pages.updatedBy, userId)))
    .all()
    .filter((p) => p.kind !== "block" && atLeast(getPageRole(db, userId, p.id), "viewer"));

  const longLate = tasks.filter((x) => x.date!.slice(0, 10) <= addDays(today, -7));
  if (
    !events.length &&
    !tasks.length &&
    !waiting.length &&
    !doneYesterday.length &&
    !doneWeek.length &&
    !changed.length &&
    !activity.recent.length &&
    !activity.aside.length &&
    !opts.always
  )
    return null;
  const title = (s: string) => s || tIn(locale, "common.untitled");

  // "today", "yesterday", "3 days ago".
  const relative = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
  const daysAgo = (d: Date) => (Date.parse(`${today}T00:00:00Z`) - Date.parse(`${localTime(d, opts.tz).day}T00:00:00Z`)) / DAY;
  const lastEdit = (d: Date) => relative.format(-daysAgo(d), "day");
  /** At most `max` rows, then a link to the rest. */
  const section = (icon: string, title: string, items: MailItem[], max: number, rest: string): MailSection => ({
    icon,
    title,
    items: items.slice(0, max),
    ...(items.length > max ? { more: { label: tIn(locale, "digest.more", { n: items.length - max }), url: `${opts.appUrl}${rest}` } } : {}),
  });
  const isLate = (date: string) => date.slice(0, 10) < today;
  const sections = [
    ...(opts.weekly
      ? [
          section(
            "🏁",
            tIn(locale, "digest.lastWeek"),
            doneWeek.map((x) => ({ text: x.text || title(""), url: page(x.pageId), sub: title(x.pageTitle) })),
            5,
            "/tasks",
          ),
        ]
      : []),
    section(
      "☑️",
      tIn(locale, "digest.tasks"),
      tasks.map((x) => ({
        text: x.text || title(""),
        url: page(x.pageId),
        sub: title(x.pageTitle),
        meta: `${isLate(x.date!) ? `${tIn(locale, "digest.overdue")} · ` : ""}${when(x.date!, locale)}`,
        warn: isLate(x.date!),
        ...(opts.secret && x.canEdit
          ? {
              actions: (["done", "tomorrow"] as const).map((a) => ({
                label: tIn(locale, a === "done" ? "digest.actDone" : "digest.actTomorrow"),
                url: digestActionUrl(opts.appUrl, opts.secret!, { userId, pageId: x.pageId, key: x.key, text: x.text, tz: opts.tz }, a, now),
              })),
            }
          : {}),
      })),
      5,
      "/tasks",
    ),
    section(
      "💬",
      tIn(locale, "digest.waiting"),
      waiting.map((n) => ({
        text: tIn(locale, n.kind === "reply" ? "digest.replied" : "digest.mentioned", { name: n.actorName }),
        url: page(n.pageId),
        sub: [title(n.pageTitle), n.excerpt].filter(Boolean).join(" — "),
        meta: lastEdit(new Date(n.createdAt)),
      })),
      3,
      "/reminders",
    ),
    section(
      "📅",
      tIn(locale, "digest.events"),
      events.map((e) => ({ text: e.text, url: e.url, sub: e.sub, meta: when(e.date, locale) })),
      5,
      "/",
    ),
    // The pages worked on: every day the AI's suggestions speak of them; listed whole in the weekly review.
    ...(opts.weekly
      ? [
          section(
            "✍️",
            tIn(locale, "digest.working"),
            activity.recent.map((p) => ({
              text: title(p.title),
              url: page(p.id),
              meta: `${tIn(locale, "digest.days", { count: p.days })} · ${lastEdit(p.last)}`,
            })),
            5,
            "/pages",
          ),
        ]
      : []),
    section(
      "⏸️",
      tIn(locale, "digest.aside"),
      activity.aside.map((p) => ({ text: title(p.title), url: page(p.id), meta: tIn(locale, "digest.asideSince", { n: p.daysAgo }) })),
      2,
      "/pages",
    ),
    section(
      "✅",
      tIn(locale, "digest.doneYesterday"),
      doneYesterday.map((x) => ({ text: x.text || title(""), url: page(x.pageId), sub: title(x.pageTitle) })),
      3,
      "/tasks",
    ),
    section(
      "👥",
      tIn(locale, "digest.changes"),
      changed.map((p) => ({ text: title(p.title), url: page(p.id), meta: p.by ?? "" })),
      4,
      "/pages",
    ),
  ];
  // What the pages worked on say, for the AI to suggest from their content (not only from what was done).
  const reading = activity.recent.slice(0, READ_PAGES);
  const contents = reading.length
    ? new Map(
        db
          .select({ id: pages.id, text: pages.contentText })
          .from(pages)
          .where(
            inArray(
              pages.id,
              reading.map((p) => p.id),
            ),
          )
          .all()
          .map((r) => [r.id, (r.text ?? "").replace(/\s+/g, " ").trim().slice(0, READ_CHARS)]),
      )
    : new Map<string, string>();
  // One line of figures, then a word: a rest after a long day, the to-dos late for over a week.
  const stats = [
    tasks.length ? tIn(locale, "digest.statTasks", { count: tasks.length }) : "",
    waiting.length ? tIn(locale, "digest.statWaiting", { count: waiting.length }) : "",
    doneYesterday.length ? tIn(locale, "digest.statDone", { count: doneYesterday.length }) : "",
    events.length ? tIn(locale, "digest.statEvents", { count: events.length }) : "",
    activity.recent.length ? tIn(locale, "digest.statPages", { count: activity.recent.length }) : "",
  ].filter(Boolean);
  const text = [
    ...(opts.weekly ? [tIn(locale, "digest.weekStats", { done: doneWeek.length, pages: activity.recent.length })] : []),
    stats.join(" · "),
    ...(activity.heavy ? [tIn(locale, "digest.rest", { hours: Math.round(activity.heavy.minutes / 6) / 10, pages: activity.heavy.pages })] : []),
    ...(longLate.length ? [tIn(locale, "digest.longLate", { n: longLate.length })] : []),
  ]
    .filter(Boolean)
    .join("\n\n");
  // For a plugin that writes a note on top (the AI assistant): the same, in plain words, in English.
  const facts = [
    `Today is ${today}.`,
    opts.weekly
      ? `This is the weekly review: also look back on last week. To-dos they finished in the last 7 days (${doneWeek.length}): ${
          doneWeek
            .slice(0, 15)
            .map((x) => `"${x.text}"`)
            .join(", ") || "none"
        }.`
      : "",
    activity.recent.length
      ? `Pages they edited in the last 7 days (days with edits): ${activity.recent
          .slice(0, 20)
          .map((p) => `"${title(p.title)}" (${p.days})`)
          .join(", ")}.`
      : "They edited no page in the last 7 days.",
    activity.aside.length
      ? `Pages they worked on for several days, then left: ${activity.aside
          .slice(0, 10)
          .map((p) => `"${title(p.title)}" (${p.daysAgo} days ago)`)
          .join(", ")}.`
      : "",
    doneYesterday.length
      ? `To-dos they finished yesterday: ${doneYesterday
          .slice(0, 10)
          .map((x) => `"${x.text}"`)
          .join(", ")}.`
      : "",
    waiting.length
      ? `${waiting.length} unread mentions or replies wait for them (${waiting
          .slice(0, 5)
          .map((n) => `${n.actorName} on "${title(n.pageTitle)}"`)
          .join(", ")}).`
      : "",
    activity.heavy ? `In the last 24 hours they wrote for about ${Math.round(activity.heavy.minutes / 60)} hours, over ${activity.heavy.pages} pages.` : "",
    tasks.length
      ? `To-dos with a date: ${tasks
          .slice(0, 20)
          .map((x) => `"${x.text}" (${x.date!.slice(0, 10)}${x.date!.slice(0, 10) < today ? ", late" : ""})`)
          .join(", ")}.`
      : "",
    ...reading.filter((p) => contents.get(p.id)).map((p) => `<page title="${title(p.title).replace(/"/g, "'")}">\n${contents.get(p.id)}\n</page>`),
    events.length
      ? `Coming up: ${events
          .slice(0, 20)
          .map((e) => `"${e.text}" (${e.date.slice(0, 16)})`)
          .join(", ")}.`
      : "",
  ]
    .filter(Boolean)
    .join("\n");
  return {
    subject: tIn(locale, opts.weekly ? "digest.subjectWeek" : "digest.subject", { day: when(today, locale) }),
    text,
    sections,
    facts,
    pages: activity.recent.map((p) => ({ title: title(p.title), url: page(p.id) })),
  };
}

/** Sends each digest once a day, at the hour its person chose, in their time zone. */
export function createDigests(
  db: Db,
  mailer: Mailer,
  opts: {
    appUrl: string;
    /** APP_SECRET, to sign the links of the to-dos. */
    secret?: string;
    log: { warn: (o: unknown, msg: string) => void };
    /** A note written for the top of the digest (by the AI assistant), or null. */
    note?: (input: { userId: string; locale: Locale; language?: string; facts: string }) => Promise<string | null>;
  },
) {
  async function tick(now = new Date()) {
    if (!mailer.enabled()) return;
    const due = db
      .select({ id: users.id, email: users.email, locale: users.locale, aiLanguage: users.aiLanguage, digest: users.digest })
      .from(users)
      .where(and(isNotNull(users.digest), eq(users.disabled, false)))
      .all();
    for (const u of due) {
      const d = u.digest as (DigestSetting & { sentOn?: string }) | null;
      if (!d) continue;
      const { day, hour, minute } = localTime(now, d.tz);
      if (hour * 60 + minute < d.hour * 60 + (d.minute ?? 0) || d.sentOn === day) continue;
      // Marked first: a failure isn't retried every minute.
      db.update(users)
        .set({ digest: { ...d, sentOn: day } })
        .where(eq(users.id, u.id))
        .run();
      try {
        await send(u, d.tz, now, false, d.weekly === true && new Date(`${day}T12:00:00Z`).getUTCDay() === 1);
      } catch (err) {
        opts.log.warn({ err }, "Couldn't send a daily digest");
      }
    }
  }
  /** One person's digest, now; with `always`, even with nothing to tell. False when there was nothing. */
  async function send(u: { id: string; email: string; locale: string; aiLanguage: string | null }, tz: string, now: Date, always: boolean, weekly: boolean) {
    const locale = u.locale as Locale;
    const digest = buildDigest(db, u.id, { locale, tz, now, appUrl: opts.appUrl, always, secret: opts.secret, weekly });
    if (!digest) return false;
    let note: string | null = null;
    try {
      note = (await opts.note?.({ userId: u.id, locale, language: languageName(u.aiLanguage), facts: digest.facts })) ?? null;
    } catch (err) {
      opts.log.warn({ err }, "Couldn't write the note of a daily digest");
    }
    const { intro, suggestions } = splitNote(note, digest.pages);
    await mailer.send({
      to: u.email,
      subject: digest.subject,
      // The note opens the e-mail as its first paragraph, in the same voice as the rest; its suggestions come first.
      text: [intro, digest.text || (digest.sections.some((s) => s.items.length) ? "" : tIn(locale, "digest.nothing"))].filter(Boolean).join("\n\n"),
      sections: suggestions.length
        ? [{ icon: "💡", title: tIn(locale, "digest.suggestions"), items: suggestions, accent: true }, ...digest.sections]
        : digest.sections,
      wide: true,
      action: { label: tIn(locale, "mail.openNootion"), url: opts.appUrl },
      footer: tIn(locale, "mail.footer", { url: `${opts.appUrl}/account#email` }),
    });
    return true;
  }
  /** The digest sent now to a person, to see what it looks like (whether or not it is on). */
  async function test(userId: string, tz: string) {
    const u = db
      .select({ id: users.id, email: users.email, locale: users.locale, aiLanguage: users.aiLanguage, digest: users.digest })
      .from(users)
      .where(eq(users.id, userId))
      .get();
    // The test shows the weekly look back whatever the day, for those who chose it.
    if (u) await send(u, tz, new Date(), true, u.digest?.weekly === true);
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
  return { tick, test, stop: () => clearInterval(timer) };
}

export type Digests = ReturnType<typeof createDigests>;
