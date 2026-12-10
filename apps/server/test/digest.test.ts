import { describe, expect, it } from "vitest";
import { writeContent, type ProseMirrorNode } from "../src/collab.js";
import { localTime } from "../src/digest.js";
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
    expect(localTime(new Date("2026-12-10T23:30:00Z"), "Asia/Shanghai")).toEqual({ day: "2026-12-11", hour: 7 });
    expect(localTime(new Date("2026-12-10T23:30:00Z"), "UTC")).toEqual({ day: "2026-12-10", hour: 23 });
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
    const res = await boris.put("/api/account/digest", { digest: { hour: 8, tz: "Europe/Paris" } });
    expect(res.json().digest).toEqual({ hour: 8, tz: "Europe/Paris" });
    expect((await boris.get("/api/account/email")).json().digest).toEqual({ hour: 8, tz: "Europe/Paris" });

    // Turned on after 8:00 today: it starts the next morning.
    const before = mails.length;
    await app.digests.tick(new Date("2026-12-11T06:30:00Z")); // 7:30 in Paris
    expect(mails.length).toBe(before);
    await app.digests.tick(new Date("2026-12-11T07:05:00Z")); // 8:05
    await app.digests.tick(new Date("2026-12-11T09:00:00Z"));
    const sent = mails.slice(before);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toContain("Rendre le rapport");
    expect(sent[0]!.text).toContain("Travail");

    await boris.put("/api/account/digest", { digest: null });
    await app.digests.tick(new Date("2026-12-12T07:05:00Z"));
    expect(mails.length).toBe(before + 1);
  });
});
