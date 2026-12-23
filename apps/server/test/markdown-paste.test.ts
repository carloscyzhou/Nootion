import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { type Client, makeApp, setupAdmin } from "./helpers.js";

describe("Markdown pasted in a page", () => {
  let app: FastifyInstance;
  let boris: Client;
  beforeEach(async () => {
    app = await makeApp();
    boris = await setupAdmin(app);
  });
  afterEach(() => app.close());

  it("is read as blocks", async () => {
    const markdown = "## 结论\n\n这是**重点**\n\n- a\n- b\n\n| x | y |\n|---|---|\n| 1 | 2 |";
    const { content } = (await boris.post("/api/pages/markdown", { markdown })).json();
    expect(content.map((b: any) => b.type)).toEqual(["heading", "paragraph", "bulletList", "table"]);
    expect(content[1].content[1]).toEqual({ type: "text", text: "重点", marks: [{ type: "bold" }] });
    expect((await app.inject({ method: "POST", url: "/api/pages/markdown", payload: { markdown } })).statusCode).toBe(401);
  });
});
