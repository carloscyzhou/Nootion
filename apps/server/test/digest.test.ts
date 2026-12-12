import { describe, expect, it, vi } from "vitest";
import { writeContent, type ProseMirrorNode } from "../src/collab.js";
import { languageName, localTime } from "../src/digest.js";
import { makeApp, setupAdmin } from "./helpers.js";

const text = (t: string): ProseMirrorNode => ({ type: "text", text: t });
const todo = (inline: ProseMirrorNode[]): ProseMirrorNode => ({
  type: "taskItem",
  attrs: { checked: false },
  content: [{ type: "paragraph", content: inline }],
});
const date = (d: string): ProseMirrorNode => ({ type: "dateMention", attrs: { date: d } });

describe("daily digest", () => {
  it("knows the day and hour of a time zone", () => {
    expect(localTime(new Date("2026-12-10T23:30:00Z"), "Asia/Shanghai")).toEqual({ day: "2026-12-11", hour: 7, minute: 30 });
    expect(localTime(new Date("2026-12-10T23:30:00Z"), "UTC")).toEqual({ day: "2026-12-10", hour: 23, minute: 30 });
  });

  it("writes its note in the language chosen for the AI", async () => {
    expect(languageName("zh-Hans")).toBe("Simplified Chinese");
    expect(languageName(null)).toBeUndefined();
    const app = await makeApp();
    const boris = await setupAdmin(app);
    expect((await boris.patch("/api/auth/me", { aiLanguage: "not a tag!" })).statusCode).toBe(400);
    expect((await boris.patch("/api/auth/me", { aiLanguage: "zh-Hans" })).json().user.aiLanguage).toBe("zh-Hans");
    expect((await boris.get("/api/auth/me")).json().user.aiLanguage).toBe("zh-Hans");
    expect((await boris.patch("/api/auth/me", { aiLanguage: null })).json().user.aiLanguage).toBeNull();
  });

  it("sends once a day, at the chosen hour, what's coming and what changed", async () => {
    const mails: { to: string; subject: string; text: string }[] = [];
    const app = await makeApp(undefined, {}, { mailSender: async (m) => void mails.push(m) });
    const boris = await setupAdmin(app);
    await boris.put("/api/admin/mail", {
      provider: "smtp",
      from: "Nootion <nootion@example.com>",
      smtp: { host: "smtp.example.com", port: 587, security: "starttls", user: "", password: "" },
    });
    const ws = await boris.personalWorkspace();
    const page = await boris.createPage(ws, "Travail");
    await writeContent(app.collab, app.db, page, {
      type: "doc",
      content: [{ type: "taskList", content: [todo([text("Rendre le rapport "), date("2026-12-12")])] }],
    });

    expect((await boris.put("/api/account/digest", { digest: { hour: 25, tz: "UTC" } })).statusCode).toBe(400);
    expect((await boris.put("/api/account/digest", { digest: { hour: 8, tz: "Nowhere/City" } })).statusCode).toBe(400);
    // Turned on the day before, at noon (the hour it is turned on decides when the first one goes).
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-10T11:00:00Z") });
    const res = await boris.put("/api/account/digest", { digest: { hour: 8, minute: 10, tz: "Europe/Paris" } });
    vi.useRealTimers();
    expect(res.json().digest).toEqual({ hour: 8, minute: 10, tz: "Europe/Paris", weekly: false });
    expect((await boris.get("/api/account/email")).json().digest).toEqual({ hour: 8, minute: 10, tz: "Europe/Paris", weekly: false });

    // Turned on after 8:00: it starts the next morning.
    const before = mails.length;
    await app.digests.tick(new Date("2026-12-11T06:30:00Z")); // 7:30 in Paris
    expect(mails.length).toBe(before);
    await app.digests.tick(new Date("2026-12-11T07:05:00Z")); // 8:05, before 8:10
    expect(mails.length).toBe(before);
    await app.digests.tick(new Date("2026-12-11T07:10:00Z")); // 8:10
    await app.digests.tick(new Date("2026-12-11T09:00:00Z"));
    const sent = mails.slice(before);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toContain("Rendre le rapport");
    expect(sent[0]!.text).toContain("Travail");

    await boris.put("/api/account/digest", { digest: null });
    await app.digests.tick(new Date("2026-12-12T07:15:00Z"));
    expect(mails.length).toBe(before + 1);

    // A test goes at once, even turned off.
    expect((await boris.post("/api/account/digest/test", { tz: "Europe/Paris" })).statusCode).toBe(200);
    expect(mails.length).toBe(before + 2);
  });
});

describe("what the digest tells of the person's work", () => {
  it("finds the pages worked on lately, those left aside, and a long day", async () => {
    const { randomUUID } = await import("node:crypto");
    const { pageSnapshots } = await import("../src/db/schema.js");
    const { activityOf } = await import("../src/digest.js");
    const app = await makeApp();
    const boris = await setupAdmin(app);
    const ws = await boris.personalWorkspace();
    const me = (await boris.get("/api/auth/me")).json().user.id as string;
    const now = new Date("2026-12-11T09:00:00Z");
    const version = (pageId: string, at: number, authors = [me]) =>
      app.db
        .insert(pageSnapshots)
        .values({ id: randomUUID(), pageId, title: "", content: {}, authors, createdAt: new Date(at) })
        .run();
    const day = 86_400_000;
    const thesis = await boris.createPage(ws, "Thèse");
    const garden = await boris.createPage(ws, "Jardin");
    const other = await boris.createPage(ws, "Someone else's");
    version(thesis, now.getTime() - 2 * day);
    version(thesis, now.getTime() - 3 * day);
    version(garden, now.getTime() - 30 * day);
    version(garden, now.getTime() - 32 * day);
    version(other, now.getTime() - day / 2, ["someone"]);
    // About seven hours of writing in the last day.
    for (let i = 0; i < 42; i++) version(thesis, now.getTime() - i * 10 * 60_000);

    const a = activityOf(app.db, me, now, "UTC");
    expect(a.recent.map((p) => [p.title, p.days])).toEqual([["Thèse", 3]]);
    expect(a.aside).toEqual([{ id: garden, title: "Jardin", daysAgo: 30 }]);
    expect(a.heavy).toEqual({ minutes: 420, pages: 1 });

    // The note's writer reads what the pages worked on say, to suggest from it.
    const { buildDigest } = await import("../src/digest.js");
    const { pages } = await import("../src/db/schema.js");
    const { eq } = await import("drizzle-orm");
    app.db.update(pages).set({ contentText: "Chapitre 3 : TODO relire la méthode" }).where(eq(pages.id, thesis)).run();
    const d = buildDigest(app.db, me, { locale: "en", tz: "UTC", now, appUrl: "https://n.test" })!;
    expect(d.facts).toContain('<page title="Thèse">\nChapitre 3 : TODO relire la méthode\n</page>');
    expect(d.pages).toEqual([{ title: "Thèse", url: `https://n.test/page/${thesis}` }]);
  });

  it("opens with the note's first line and lists its suggestions, linked to their pages", async () => {
    const { splitNote } = await import("../src/digest.js");
    const pages = [{ title: "Thèse", url: "https://n.test/page/1" }];
    expect(splitNote("你在推进论文。\n- [Thèse] 补完第三章的方法部分\n- 【报价】：确认价格\n- a\n- b", pages)).toEqual({
      intro: "你在推进论文。",
      suggestions: [{ text: "补完第三章的方法部分", url: "https://n.test/page/1", sub: "Thèse" }, { text: "确认价格", sub: "报价" }, { text: "a" }],
    });
    expect(splitNote(null, pages)).toEqual({ intro: "", suggestions: [] });
  });
});

describe("acting from the digest", () => {
  it("checks a to-do or moves it to tomorrow, after asking, with a signed link only", async () => {
    const { buildDigest } = await import("../src/digest.js");
    const { readContent } = await import("../src/collab.js");
    const { findTasks } = await import("../src/tasks.js");
    const app = await makeApp();
    const boris = await setupAdmin(app);
    const me = (await boris.get("/api/auth/me")).json().user.id as string;
    const ws = await boris.personalWorkspace();
    const page = await boris.createPage(ws, "Travail");
    await writeContent(app.collab, app.db, page, {
      type: "doc",
      content: [
        {
          type: "taskList",
          content: [todo([text("Rendre le rapport "), date("2026-12-12")]), todo([text("Appeler Anna "), date("2026-12-12T09:30")])],
        },
      ],
    });
    const now = new Date();
    const digest = buildDigest(app.db, me, { locale: "en", tz: "UTC", now, appUrl: "http://localhost:3000", always: true, secret: "test-secret-0123456789" })!;
    const rows = digest.sections[0]!.items;
    const link = (row: number, label: string) => rows[row]!.actions!.find((a) => a.label === label)!.url.replace("http://localhost:3000", "");
    const token = (url: string) => new URL(url, "http://x").searchParams.get("t")!;
    const anon = (method: "GET" | "POST", url: string, t?: string) =>
      app.inject({
        method,
        url,
        ...(t
          ? { payload: `t=${encodeURIComponent(t)}`, headers: { "content-type": "application/x-www-form-urlencoded", origin: "http://localhost:3000" } }
          : {}),
      });

    // Opening the link only asks.
    const done = link(0, "Done");
    const ask = await anon("GET", done);
    expect(ask.statusCode).toBe(200);
    expect(ask.body).toContain("Rendre le rapport");
    expect(findTasks(readContent(app.collab, app.db, page))[0]!.checked).toBe(false);
    // The button does it.
    expect((await anon("POST", "/api/digest/act", token(done))).statusCode).toBe(200);
    expect(findTasks(readContent(app.collab, app.db, page))[0]!.checked).toBe(true);

    const tomorrow = new Date(now.getTime() + 86_400_000).toISOString().slice(0, 10);
    expect((await anon("POST", "/api/digest/act", token(link(1, "Tomorrow")))).statusCode).toBe(200);
    expect(findTasks(readContent(app.collab, app.db, page))[1]!.date).toBe(`${tomorrow}T09:30`);

    // A link changed by hand, or whose to-do changed, does nothing.
    const forged = token(link(1, "Done")).replace(/.$/, (c) => (c === "A" ? "B" : "A"));
    expect((await anon("POST", "/api/digest/act", forged)).statusCode).toBe(410);
    await writeContent(app.collab, app.db, page, { type: "doc", content: [{ type: "taskList", content: [todo([text("Autre chose")])] }] });
    expect((await anon("GET", link(1, "Done"))).statusCode).toBe(410);
  });

  it("tells what they finished yesterday", async () => {
    const { buildDigest } = await import("../src/digest.js");
    const { pageTasks } = await import("../src/db/schema.js");
    const { refreshPageTasks } = await import("../src/tasks.js");
    const app = await makeApp();
    const boris = await setupAdmin(app);
    const me = (await boris.get("/api/auth/me")).json().user.id as string;
    const ws = await boris.personalWorkspace();
    const page = await boris.createPage(ws, "Travail");
    await writeContent(app.collab, app.db, page, {
      type: "doc",
      content: [{ type: "taskList", content: [{ ...todo([text("Fini hier "), { type: "userMention", attrs: { userId: me } }]), attrs: { checked: true } }] }],
    });
    const now = new Date("2026-12-12T08:00:00Z");
    refreshPageTasks(app.db);
    app.db
      .update(pageTasks)
      .set({ checked: true, checkedAt: new Date("2026-12-11T15:00:00Z") })
      .run();
    const digest = buildDigest(app.db, me, { locale: "en", tz: "UTC", now, appUrl: "http://x" })!;
    const titles = digest.sections.filter((s) => s.items.length).map((s) => s.title);
    expect(titles).toContain("Done yesterday");
    expect(digest.sections.find((s) => s.title === "Done yesterday")!.items[0]!.text).toMatch(/^Fini hier/);
    expect(digest.text).toContain("1 done yesterday");
  });

  it("looks back at last week on Mondays, for those who want it", async () => {
    const { buildDigest, createDigests } = await import("../src/digest.js");
    const { pageTasks, users } = await import("../src/db/schema.js");
    const { refreshPageTasks } = await import("../src/tasks.js");
    const app = await makeApp();
    const boris = await setupAdmin(app);
    const me = (await boris.get("/api/auth/me")).json().user.id as string;
    const page = await boris.createPage(await boris.personalWorkspace(), "Travail");
    await writeContent(app.collab, app.db, page, {
      type: "doc",
      content: [
        { type: "taskList", content: [{ ...todo([text("Devis envoyé "), { type: "userMention", attrs: { userId: me } }]), attrs: { checked: true } }] },
      ],
    });
    refreshPageTasks(app.db);
    // Checked on Wednesday; Monday 14 December 2026 looks back.
    app.db
      .update(pageTasks)
      .set({ checked: true, checkedAt: new Date("2026-12-09T15:00:00Z") })
      .run();
    const now = new Date("2026-12-14T08:00:00Z");
    const weekly = buildDigest(app.db, me, { locale: "en", tz: "UTC", now, appUrl: "http://x", weekly: true })!;
    expect(weekly.subject).toMatch(/^Your week and your day/);
    expect(weekly.sections[0]).toMatchObject({ title: "Done last week", items: [{ text: expect.stringMatching(/^Devis envoyé/) }] });
    expect(weekly.text).toMatch(/^Last week: to-dos done 1 · pages worked on 0$/);
    expect(weekly.facts).toContain("This is the weekly review");
    // Without it, nothing else to tell: no digest.
    expect(buildDigest(app.db, me, { locale: "en", tz: "UTC", now, appUrl: "http://x" })).toBeNull();

    // Sent with it on Mondays only.
    const sent: { subject: string }[] = [];
    const digests = createDigests(app.db, { enabled: () => true, send: async (m: { subject: string }) => void sent.push(m) } as never, {
      appUrl: "http://x",
      log: { warn: () => {} },
    });
    digests.stop();
    app.db
      .update(users)
      .set({ digest: { hour: 7, tz: "UTC", weekly: true } })
      .run();
    await digests.tick(new Date("2026-12-15T08:00:00Z"));
    await digests.tick(now);
    expect(sent.map((m) => m.subject)).toEqual([expect.stringMatching(/^Votre semaine/)]);
  });
});
