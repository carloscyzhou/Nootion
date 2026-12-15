import { describe, expect, it } from "vitest";
import { parseMarkdown } from "../src/markdown-in.js";
import { toMarkdown } from "../src/markdown.js";
// @ts-expect-error plain JavaScript plugin
import { editableOf, pageEditOf, pageFrom } from "../plugins/assistant/server.js";

const markdown = (text: string) => parseMarkdown(text, {}).content ?? [];
const md = (content: unknown[]) => toMarkdown({ type: "doc", content } as never, { file: () => null, page: () => null });
const p = (text: string, attrs?: object) => ({ type: "paragraph", ...(attrs ? { attrs } : {}), content: [{ type: "text", text }] });

describe("assistant: editing the page", () => {
  it("writes the page as Markdown, colors and columns included, and keeps what Markdown can't say", () => {
    const db = { type: "databaseBlock", attrs: { pageId: "db1" } };
    const blocks = [
      { type: "heading", attrs: { level: 1, blockId: "x" }, content: [{ type: "text", text: "Plan" }] },
      p("Hello", { color: "blue-bg" }),
      { type: "paragraph" },
      db,
      {
        type: "columns",
        content: [
          { type: "column", content: [p("Left")] },
          { type: "column", content: [p("Right")] },
        ],
      },
    ];
    const { markdown: text, kept } = editableOf(blocks, md, markdown);
    expect(text).toBe("# Plan\n\nHello {color=blue-bg}\n\n⟦block 1⟧\n\n<columns>\n<column>\nLeft\n</column>\n<column>\nRight\n</column>\n</columns>");
    expect(kept).toEqual([db]);

    // The model moves things around, recolors, adds a callout and splits a column.
    const answer = "## Plan {color=red}\n\n<columns>\n<column>\n⟦block 1⟧\n</column>\n<column>\n> [!tip] Next\n> Ship it\n</column>\n</columns>\n\nBye";
    const out = pageFrom(answer, kept, markdown);
    expect(out[0]).toMatchObject({ type: "heading", attrs: { level: 2, color: "red" }, content: [{ type: "text", text: "Plan" }] });
    expect(out[1].type).toBe("columns");
    expect(out[1].content[0].content).toEqual([db]);
    expect(out[1].content[1].content[0].type).toBe("callout");
    expect(out[2]).toMatchObject({ type: "paragraph", content: [{ text: "Bye" }] });
  });

  it("drops a kept block written twice or unknown, and ignores colors that don't exist", () => {
    const out = pageFrom("⟦block 1⟧\n\n⟦block 1⟧\n\n⟦block 9⟧\n\nText {color=chartreuse}", [{ type: "horizontalRule" }], markdown);
    expect(out.map((b: { type: string }) => b.type)).toEqual(["horizontalRule", "paragraph"]);
    expect(out[1].attrs?.color).toBeUndefined();
  });

  it("never leaves a color written by the model as text, wherever it is", () => {
    const out = pageFrom("- one {color=red}\n- two {color=chartreuse} more\n\nText {Color: Blue-bg} \n\n**`code`** {color=green}", [], markdown);
    const json = JSON.stringify(out);
    expect(json).not.toMatch(/\{\s*colou?r/i);
    expect(out[0].content[0]).toMatchObject({ type: "listItem", attrs: { color: "red" } });
    expect(out[1]).toMatchObject({ type: "paragraph", attrs: { color: "blue-bg" }, content: [{ type: "text", text: "Text" }] });
    expect(out[2].content[0]).toEqual({ type: "text", text: "code", marks: [{ type: "code" }] });
  });

  it("finds the new page in an answer", () => {
    expect(pageEditOf("Done: shorter.\n<page-edit>\n# A\n</page-edit>")).toEqual({ page: "# A\n", said: "Done: shorter." });
    expect(pageEditOf("Just an answer")).toBeNull();
    // A title on the open page's block is ignored; a page attribute makes it another page's.
    expect(pageEditOf('Ok.\n<page-edit title="Notes">\n# A\n</page-edit>')).toEqual({ page: "# A\n", said: "Ok." });
    expect(pageEditOf('<page-edit page="x">\n# A\n</page-edit>')).toBeNull();
  });
});
