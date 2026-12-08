import { beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import type { DatabaseData, MyCard } from "@nootion/shared";
import { eq } from "drizzle-orm";
import { pages } from "../src/db/schema.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";

let app: FastifyInstance;
let boris: Client;
let alice: Client;

beforeEach(async () => {
  app = await makeApp();
  boris = await setupAdmin(app);
  alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "alice-password" });
});

const task = (checked: boolean) => ({ type: "taskItem", attrs: { checked }, content: [{ type: "paragraph", content: [{ type: "text", text: "x" }] }] });

describe("boards", () => {
  it("makes a board of cards, with each card's checklist counted", async () => {
    const res = await boris.post("/api/databases", { workspaceId: await boris.personalWorkspace(), title: "Launch", preset: "board" });
    expect(res.statusCode, res.body).toBe(200);
    const d: DatabaseData = res.json().database;
    expect(d.properties.map((p) => p.type)).toEqual(["title", "status", "multi_select", "date", "person"]);
    const status = d.properties[1]!;
    expect(status.config.options?.map((o) => o.group)).toEqual(["todo", "in_progress", "in_progress", "done"]);
    expect(d.views.map((v) => [v.type, v.config.groupBy ?? null])).toEqual([
      ["board", status.id],
      ["table", null],
    ]);

    const row = (await boris.post(`/api/databases/${d.id}/rows`, { values: { [d.properties[0]!.id]: "Slides" } })).json().row;
    app.db
      .update(pages)
      .set({ contentJson: { type: "doc", content: [{ type: "taskList", content: [task(true), task(false), task(true)] }] } })
      .where(eq(pages.id, row.id))
      .run();
    const again: DatabaseData = (await boris.get(`/api/databases/${d.id}`)).json().database;
    expect(again.rows[0]!.tasks).toEqual({ done: 2, total: 3 });
  });

  it("gathers the cards assigned to someone from every board they can read", async () => {
    const res = await boris.post("/api/databases", { workspaceId: await boris.personalWorkspace(), title: "Mine", preset: "board" });
    const d: DatabaseData = res.json().database;
    const [title, status, labels, due, people] = d.properties;
    const me = await boris.id();
    const doing = status!.config.options![1]!;
    const urgent = labels!.config.options![0]!;
    await boris.post(`/api/databases/${d.id}/rows`, {
      values: { [title!.id]: "Mine", [status!.id]: doing.id, [labels!.id]: [urgent.id], [due!.id]: { start: "2026-12-24" }, [people!.id]: [me] },
    });
    await boris.post(`/api/databases/${d.id}/rows`, { values: { [title!.id]: "Not mine" } });

    const mine = (await boris.get("/api/databases/cards/mine")).json();
    expect(mine.cards.map((c: MyCard) => c.title)).toEqual(["Mine"]);
    expect(mine.cards[0]).toMatchObject({ databaseId: d.id, due: "2026-12-24", status: { propId: status!.id, option: { id: doing.id } }, editable: true });
    expect(mine.cards[0].labels.map((l: { id: string }) => l.id)).toEqual([urgent.id]);
    expect(mine.statuses[d.id].propId).toBe(status!.id);
    // Someone who can't read the board sees none of its cards.
    expect((await alice.get("/api/databases/cards/mine")).json().cards).toEqual([]);
  });
});
