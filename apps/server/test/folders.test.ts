import { describe, expect, it } from "vitest";
import { makeApp, setupAdmin } from "./helpers.js";

describe("folders", () => {
  it("are pages flagged as folders, listed as such in the tree", async () => {
    const app = await makeApp();
    const boris = await setupAdmin(app);
    const ws = await boris.personalWorkspace();
    const res = await boris.post("/api/pages", { workspaceId: ws, parentId: null, title: "Projects", folder: true });
    expect(res.json().page.folder).toBe(true);
    const page = await boris.createPage(ws, "Plain");
    const tree = (await boris.get(`/api/workspaces/${ws}/pages`)).json().pages as { id: string; folder?: boolean }[];
    expect(tree.find((p) => p.id === res.json().page.id)?.folder).toBe(true);
    expect(tree.find((p) => p.id === page)?.folder).toBeUndefined();
  });
});
