import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { FastifyPluginAsync, FastifyReply } from "fastify";
import { eq } from "drizzle-orm";
import { atLeast, isLocale, tIn, type Locale } from "@nootion/shared";
import { users, pages } from "./db/schema.js";
import { editContent, readContent } from "./collab.js";
import { getPageRole } from "./permissions.js";
import { findTaskByKey, findTasks, noteTaskChecked, setTaskChecked, setTaskDate } from "./tasks.js";
import { localTime } from "./digest.js";
import { secretKey } from "./secrets.js";

/**
 * The "Done" and "Tomorrow" links of the daily digest's to-dos. A link is signed for one person, one to-do and one
 * action, and works for a few days without signing in. Opening it only asks; the button does it, so that mail
 * scanners following links change nothing.
 */

export type DigestAction = "done" | "tomorrow";
interface Claim {
  /** User, page, to-do key, hash of its text, action, time zone, end (ms). */
  u: string;
  p: string;
  k: string;
  h: string;
  a: DigestAction;
  z: string;
  e: number;
}

const VALID_DAYS = 3;
const textHash = (text: string) => createHash("sha256").update(text).digest("base64url").slice(0, 16);
const signature = (secret: string, body: string) => createHmac("sha256", secretKey(secret, "digest-action")).update(body).digest("base64url");

export function digestActionUrl(
  appUrl: string,
  secret: string,
  task: { userId: string; pageId: string; key: string; text: string; tz: string },
  action: DigestAction,
  now = new Date(),
): string {
  const claim: Claim = {
    u: task.userId,
    p: task.pageId,
    k: task.key,
    h: textHash(task.text),
    a: action,
    z: task.tz,
    e: now.getTime() + VALID_DAYS * 86_400_000,
  };
  const body = Buffer.from(JSON.stringify(claim)).toString("base64url");
  return `${appUrl}/api/digest/act?t=${body}.${signature(secret, body)}`;
}

/** The claim of a valid, unexpired link, or null. */
export function readDigestAction(secret: string, token: unknown, now = Date.now()): Claim | null {
  if (typeof token !== "string" || token.length > 2000) return null;
  const [body, sig] = token.split(".");
  if (!body || !sig) return null;
  const expected = Buffer.from(signature(secret, body));
  const given = Buffer.from(sig);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  try {
    const claim = JSON.parse(Buffer.from(body, "base64url").toString()) as Claim;
    return claim.e > now && (claim.a === "done" || claim.a === "tomorrow") ? claim : null;
  } catch {
    return null;
  }
}

const escape = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const addDay = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
const longDay = (day: string, locale: Locale) =>
  new Intl.DateTimeFormat(locale, { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" }).format(new Date(`${day}T00:00:00Z`));

export const digestActionRoutes: FastifyPluginAsync = async (app) => {
  const { db } = app;
  const secret = app.config.appSecret;
  const appUrl = app.config.appUrl;

  app.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string" }, (_req, body, done) => {
    done(null, Object.fromEntries(new URLSearchParams(String(body))));
  });

  const page = (reply: FastifyReply, locale: Locale, body: string, status = 200) =>
    reply
      .status(status)
      .header("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'")
      .type("text/html; charset=utf-8")
      .send(
        `<!doctype html><html lang="${locale}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Nootion</title></head>` +
          `<body style="margin:0;background:#f6f6f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#262626;font-size:16px">` +
          `<div style="max-width:480px;margin:12vh auto;background:#fff;border:1px solid #e5e5e5;border-radius:10px;padding:28px;line-height:1.5">${body}</div></body></html>`,
      );

  /** The to-do a link names, with what is needed to act on it; or why it can't be. */
  const resolve = (token: unknown) => {
    const claim = readDigestAction(secret, token);
    if (!claim) return { error: "digest.actExpired" as const, locale: "en" as Locale };
    const user = db.select().from(users).where(eq(users.id, claim.u)).get();
    const locale: Locale = user && isLocale(user.locale) ? user.locale : "en";
    if (!user || user.disabled) return { error: "digest.actExpired" as const, locale };
    const row = db.select({ locked: pages.locked, kind: pages.kind }).from(pages).where(eq(pages.id, claim.p)).get();
    if (!row || row.locked || !atLeast(getPageRole(db, user.id, claim.p), "editor")) return { error: "digest.actChanged" as const, locale };
    const task = findTaskByKey(findTasks(readContent(app.collab, db, claim.p)), claim.k);
    if (!task || textHash(task.text) !== claim.h) return { error: "digest.actChanged" as const, locale };
    const today = localTime(new Date(), claim.z).day;
    return { claim, task, locale, today, tomorrow: addDay(today) };
  };
  const failure = (locale: Locale, key: "digest.actExpired" | "digest.actChanged") =>
    `<p style="margin:0 0 18px">${escape(tIn(locale, key))}</p><a href="${escape(appUrl)}/tasks" style="color:#2383e2;text-decoration:none">${escape(tIn(locale, "digest.actOpenTasks"))}</a>`;
  const quote = (s: string) => `<strong>${escape(s)}</strong>`;

  app.get("/digest/act", { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } }, async (req, reply) => {
    const token = (req.query as Record<string, unknown>).t;
    const r = resolve(token);
    if ("error" in r) return page(reply, r.locale, failure(r.locale, r.error!), 410);
    const done = r.claim.a === "done";
    const question = done ? tIn(r.locale, "digest.actConfirmDone") : tIn(r.locale, "digest.actConfirmTomorrow", { day: longDay(r.tomorrow, r.locale) });
    const button = done ? tIn(r.locale, "digest.actButtonDone") : tIn(r.locale, "digest.actButtonTomorrow");
    return page(
      reply,
      r.locale,
      `<p style="margin:0 0 6px;color:#6b6b6b">${escape(question)}</p><p style="margin:0 0 22px;font-size:18px">${quote(r.task.text)}</p>` +
        `<form method="post" action="${escape(appUrl)}/api/digest/act"><input type="hidden" name="t" value="${escape(String(token))}">` +
        `<button type="submit" style="background:#2383e2;color:#fff;border:0;border-radius:6px;padding:10px 18px;font-size:15px;font-weight:600;cursor:pointer">${escape(button)}</button></form>`,
    );
  });

  app.post("/digest/act", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (req, reply) => {
    const r = resolve((req.body as Record<string, unknown> | undefined)?.t);
    if ("error" in r) return page(reply, r.locale, failure(r.locale, r.error!), 410);
    const { claim, task } = r;
    let ok = true;
    await editContent(app.collab, db, claim.p, (doc) => {
      ok = claim.a === "done" ? setTaskChecked(doc, task, true, r.today) : setTaskDate(doc, task, r.tomorrow);
    });
    if (!ok) return page(reply, r.locale, failure(r.locale, "digest.actChanged"), 409);
    if (claim.a === "done") noteTaskChecked(db, claim.p, task.position, true);
    const said = claim.a === "done" ? tIn(r.locale, "digest.actDoneOk") : tIn(r.locale, "digest.actTomorrowOk", { day: longDay(r.tomorrow, r.locale) });
    return page(
      reply,
      r.locale,
      `<p style="margin:0 0 6px;color:#6b6b6b">${escape(said)}</p><p style="margin:0 0 22px;font-size:18px">${quote(task.text)}</p>` +
        `<a href="${escape(appUrl)}/page/${escape(claim.p)}" style="color:#2383e2;text-decoration:none">${escape(tIn(r.locale, "digest.actOpenPage"))}</a>`,
    );
  });
};
