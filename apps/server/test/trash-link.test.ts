import { beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { readContent } from "../src/collab.js";
import { Client, makeApp, setupAdmin } from "./helpers.js";

let app: FastifyInstance;
let boris: Client;

beforeEach(async () => {
  app = await makeApp();
  boris = await setupAdmin(app);
});

const linkIds = (pageId: string) =>
  (readContent(app.collab, app.db, pageId).content ?? []).flatMap((n) => (n.content ?? []).filter((c) => c.type === "pageLink").map((c) => c.attrs?.pageId));

describe("a subpage's link line in its parent", () => {
  it("goes with the subpage to the trash and comes back with it", async () => {
    const ws = await boris.personalWorkspace();
    const parent = await boris.createPage(ws, "Projet");
    const res = await boris.post("/api/pages", { workspaceId: ws, parentId: parent, title: "Notes", linkInParent: true });
    const child = res.json().page.id as string;
    expect(linkIds(parent)).toEqual([child]);

    expect((await boris.delete(`/api/pages/${child}`)).statusCode).toBe(200);
    expect(linkIds(parent)).toEqual([]);

    expect((await boris.post(`/api/pages/${child}/restore`, {})).statusCode).toBe(200);
    expect(linkIds(parent)).toEqual([child]);
  });

  it("is added on restore to a page, as for a new subpage", async () => {
    const ws = await boris.personalWorkspace();
    const parent = await boris.createPage(ws, "Dossier");
    const res = await boris.post("/api/pages", { workspaceId: ws, parentId: parent, title: "Sans lien", linkInParent: false });
    const child = res.json().page.id as string;
    await boris.delete(`/api/pages/${child}`);
    await boris.post(`/api/pages/${child}/restore`, {});
    expect(linkIds(parent)).toEqual([child]);
  });
});
