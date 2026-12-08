import { describe, expect, it } from "vitest";
import { checkContent } from "../src/markdown-in.js";
import { toMarkdown } from "../src/markdown.js";

const links = { file: (id: string) => `files/${id}.html`, page: () => null };
const embed = (attrs: Record<string, unknown>) => ({ type: "doc", content: [{ type: "htmlEmbed", attrs }] });

describe("HTML embed blocks", () => {
  it("are accepted in content sent through the API", () => {
    expect(() => checkContent(embed({ src: "https://example.org/", height: 300 }), "u1")).not.toThrow();
  });

  it("export as a link to the file or the page", () => {
    expect(toMarkdown(embed({ src: "/api/attachments/0876eee0-3fd6-4115-a250-71523fba5af8", name: "demo.html" }), links)).toBe(
      "[</> demo.html](files/0876eee0-3fd6-4115-a250-71523fba5af8.html)",
    );
    expect(toMarkdown(embed({ src: "https://example.org/" }), links)).toBe("[</> HTML](https://example.org/)");
    expect(toMarkdown(embed({ src: null }), links)).toBe("");
  });
});
