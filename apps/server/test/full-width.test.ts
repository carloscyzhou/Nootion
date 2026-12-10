import { describe, expect, it } from "vitest";
import { makeApp, setupAdmin } from "./helpers.js";

describe("full width pages", () => {
  it("makes new pages, databases and rows full width, unless the person turned it off", async () => {
    const app = await makeApp();
    const boris = await setupAdmin(app);
    const ws = await boris.personalWorkspace();
    const width = async (id: string) => (await boris.get(`/api/pages/${id}`)).json().page.fullWidth;

    expect((await boris.get("/api/auth/me")).json().user.fullWidthPages).toBe(true);
    expect(await width(await boris.createPage(ws, "A"))).toBe(true);
    const db = (await boris.post("/api/databases", { workspaceId: ws, parentId: null, title: "D" })).json().database.id;
    expect(await width(db)).toBe(true);
    const row = (await boris.post(`/api/databases/${db}/rows`, { title: "R" })).json().row.id;
    expect(await width(row)).toBe(true);

    expect((await boris.patch("/api/auth/me", { fullWidthPages: false })).json().user.fullWidthPages).toBe(false);
    expect(await width(await boris.createPage(ws, "B"))).toBe(false);
  });
});
