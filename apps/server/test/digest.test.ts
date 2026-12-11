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
    expect(res.json().digest).toEqual({ hour: 8, minute: 10, tz: "Europe/Paris" });
    expect((await boris.get("/api/account/email")).json().digest).toEqual({ hour: 8, minute: 10, tz: "Europe/Paris" });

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
  });
});
