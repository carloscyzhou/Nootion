import { beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";

let app: FastifyInstance;
let boris: Client;
let alice: Client;
let carol: Client;
let team: string;

beforeEach(async () => {
  app = await makeApp();
  boris = await setupAdmin(app);
  alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "alice-password" });
  carol = await inviteUser(app, boris, { name: "Carol", email: "carol@example.com", password: "carol-password" });
  team = (await boris.post("/api/workspaces", { name: "Équipe" })).json().workspace.id;
  await boris.put(`/api/workspaces/${team}/members`, { userId: await alice.id(), role: "editor" });
});

const board = async (c: Client, id: string) => (await c.get(`/api/boards/${id}`)).json().board;
const titles = async (c: Client, id: string, stageId: string) =>
  (await board(c, id)).cards.filter((x: { stageId: string }) => x.stageId === stageId).map((x: { title: string }) => x.title);

describe("progress boards", () => {
  it("makes boards of a space with stages, and cards that move through them", async () => {
    const res = await boris.post("/api/boards", { workspaceId: team, title: "Lancement" });
    expect(res.statusCode).toBe(200);
    const id = res.json().board.id;
    expect((await boris.get(`/api/boards?workspaceId=${team}`)).json().boards.map((b: { title: string }) => b.title)).toEqual(["Lancement"]);

    const b = await board(alice, id);
    expect(b.stages.map((s: { id: string; category: string }) => [s.id, s.category])).toEqual([
      ["todo", "todo"],
      ["doing", "doing"],
      ["done", "done"],
    ]);
    expect(b.canEdit).toBe(true);
    // People of the space can be assigned; Carol isn't in it.
    expect(b.people.map((p: { name: string }) => p.name)).toEqual(["Alice", "Boris"]);

    const carolId = await carol.id();
    const aliceId = await alice.id();
    const a = (await alice.post(`/api/boards/${id}/cards`, { stageId: "todo", title: "A", assignees: [aliceId, carolId] })).json().card;
    expect(a.assignees).toEqual([aliceId]);
    const c = (await alice.post(`/api/boards/${id}/cards`, { stageId: "todo", title: "C" })).json().card;
    await alice.post(`/api/boards/${id}/cards`, { stageId: "todo", title: "B" });
    expect(await titles(alice, id, "todo")).toEqual(["A", "C", "B"]);

    // Dragged within its stage, then to the next one.
    await alice.patch(`/api/boards/${id}/cards/${c.id}`, { before: null });
    expect(await titles(alice, id, "todo")).toEqual(["A", "B", "C"]);
    await alice.patch(`/api/boards/${id}/cards/${a.id}`, { stageId: "doing" });
    expect(await titles(alice, id, "todo")).toEqual(["B", "C"]);
    expect(await titles(alice, id, "doing")).toEqual(["A"]);
    await alice.patch(`/api/boards/${id}/cards/${c.id}`, { stageId: "doing", before: a.id });
    expect(await titles(alice, id, "doing")).toEqual(["C", "A"]);
    expect((await alice.patch(`/api/boards/${id}/cards/${c.id}`, { stageId: "nowhere" })).statusCode).toBe(404);
  });

  it("renames, adds and removes stages, but not one with cards", async () => {
    const id = (await boris.post("/api/boards", { workspaceId: team, title: "" })).json().board.id;
    expect((await board(boris, id)).title).toBe("Tableau sans titre");
    await boris.post(`/api/boards/${id}/cards`, { stageId: "doing", title: "X" });
    const stages = [
      { id: "todo", name: "Idées", category: "todo" },
      { id: "review", name: "Relecture", category: "doing" },
      { id: "done", name: "Publié", category: "done" },
    ];
    expect((await boris.patch(`/api/boards/${id}`, { stages })).statusCode).toBe(409);
    expect((await boris.patch(`/api/boards/${id}`, { stages: [...stages, { id: "doing", name: "En cours", category: "doing" }] })).statusCode).toBe(200);
    expect((await board(boris, id)).stages.map((s: { name: string }) => s.name)).toEqual(["Idées", "Relecture", "Publié", "En cours"]);
    // Two stages with the same id are refused.
    expect((await boris.patch(`/api/boards/${id}`, { stages: [stages[0], stages[0]] })).statusCode).toBe(400);
  });

  it("keeps boards to the space: others can't see them, viewers can't change them", async () => {
    const id = (await boris.post("/api/boards", { workspaceId: team, title: "Équipe" })).json().board.id;
    expect((await carol.get(`/api/boards/${id}`)).statusCode).toBe(404);
    expect((await carol.post(`/api/boards/${id}/cards`, { stageId: "todo", title: "X" })).statusCode).toBe(404);
    expect((await carol.post("/api/boards", { workspaceId: team })).statusCode).toBe(404);

    await boris.put(`/api/workspaces/${team}/members`, { userId: await carol.id(), role: "viewer" });
    expect((await board(carol, id)).canEdit).toBe(false);
    expect((await carol.post(`/api/boards/${id}/cards`, { stageId: "todo", title: "X" })).statusCode).toBe(404);
    expect((await carol.delete(`/api/boards/${id}`)).statusCode).toBe(404);
    expect((await boris.delete(`/api/boards/${id}`)).statusCode).toBe(200);
    expect((await boris.get(`/api/boards/${id}`)).statusCode).toBe(404);
  });

  it("gathers the reader's cards from every space for their Home page", async () => {
    const aliceId = await alice.id();
    const shared = (await boris.post("/api/boards", { workspaceId: team, title: "Équipe" })).json().board.id;
    const own = (await alice.post("/api/boards", { workspaceId: await alice.personalWorkspace(), title: "Perso" })).json().board.id;
    await boris.post(`/api/boards/${shared}/cards`, { stageId: "doing", title: "Assignée", assignees: [aliceId] });
    await boris.post(`/api/boards/${shared}/cards`, { stageId: "todo", title: "Pour Boris", assignees: [await boris.id()] });
    await alice.post(`/api/boards/${own}/cards`, { stageId: "todo", title: "À moi" });

    const mine = (await alice.get("/api/boards/mine")).json().cards;
    expect(mine.map((c: { title: string; boardTitle: string; stage: { category: string } }) => [c.title, c.boardTitle, c.stage.category]).sort()).toEqual([
      ["Assignée", "Équipe", "doing"],
      ["À moi", "Perso", "todo"],
    ]);
    // Out of the space, its cards are gone from her Home.
    await boris.delete(`/api/workspaces/${team}/members/${aliceId}`);
    expect((await alice.get("/api/boards/mine")).json().cards.map((c: { title: string }) => c.title)).toEqual(["À moi"]);
  });
});
