import { describe, expect, it } from "vitest";
import { parseMarkdown } from "../src/markdown-in.js";
import { toMarkdown } from "../src/markdown.js";
// @ts-expect-error plain JavaScript plugin
import { blocksSeen, editableOf, joinRows, messagesFor, pageEditOf, pageFrom } from "../plugins/assistant/server.js";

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

  // Markdown pasted as text: the page shows its marks as they are. It used to reach the model as ⟦block n⟧, unread.
  const code = (text: string) => ({ type: "text", text, marks: [{ type: "code" }] });
  const pasted = [
    p("---"),
    p("### 二、延迟和 Token"),
    { type: "paragraph", content: [{ type: "text", text: "| 维度 | 实测 |" }, { type: "hardBreak" }, { type: "text", text: "|:---|:---:|" }] },
    { type: "paragraph", content: [{ type: "text", text: "| **1. 延迟** | " }, code("Ours_RCM"), { type: "text", text: "：**" }, code("35 ms"), { type: "text", text: "**<br>✅ |" }] },
    p("| **2. 成本** | a_b_c |"),
    p("  - 只是 **K=4** ==x== ~~y~~ "),
    p("1. abc"),
  ];

  it("shows the model Markdown pasted as text, and leaves it alone when the model does", () => {
    const { markdown: text, kept } = editableOf(pasted, md, markdown);
    expect(kept).toEqual([]);
    expect(text).toContain("\\### 二、延迟和 Token");
    expect(text).toContain("\\| \\*\\*1. 延迟\\*\\* | `Ours_RCM`");
    expect(pageFrom(text, kept, markdown, pasted)).toEqual(pasted);
  });

  it("makes one table of rows the model left apart", () => {
    const answer = "| 维度 | 实测 |\n\n|:---|:---:|\n\n| **1. 延迟** | `35 ms`<br>✅ |\n\n| **2. 成本** | a |\n\nText\n\n| c |\n|---|\n| d |\n\n| e | f |\n|---|---|\n| g | h |";
    const out = pageFrom(answer, [], markdown, pasted);
    expect(out.map((b: { type: string; content: unknown[] }) => [b.type, b.content.length])).toEqual([["table", 3], ["paragraph", 1], ["table", 2], ["table", 2]]);
    expect(JSON.stringify(out[0])).not.toMatch(/\*\*|<br>/);
    // The table made is seen whole the next time, its cells' line breaks too.
    const again = editableOf([out[0]], md, markdown);
    expect(again.kept).toEqual([]);
    expect(again.markdown).toContain("`35 ms`<br>✅");
    const fenced = "```\n| a |\n\n|---|\n```";
    expect(joinRows(fenced)).toBe(fenced);
  });

  it("gives back untouched blocks as they were, and describes those it can't write", () => {
    const heading = { type: "heading", attrs: { level: 2, blockId: "h1" }, content: [{ type: "text", text: "Same" }] };
    const chip = { type: "paragraph", content: [{ type: "text", text: "Ask " }, { type: "userMention", attrs: { id: "m", name: "Ana" } }] };
    const before = [heading, p("Red", { color: "red", blockId: "r" }), chip];
    const { kept } = editableOf(before, md, markdown);
    expect(blocksSeen(kept)).toBe("<blocks>\n⟦block 1⟧ paragraph: Ask Ana\n</blocks>\n\n");
    const out = pageFrom("## Same\n\nRed\n\n⟦block 1⟧", kept, markdown, before);
    expect(out[0]).toBe(heading);
    expect(out[1].attrs?.color).toBeUndefined();
    expect(out[2]).toBe(chip);
  });

  it("writes pictures as each service takes them", () => {
    const messages = [{ role: "user", content: "Q", images: [{ type: "image/png", data: "AAAA" }] }, { role: "assistant", content: "A" }];
    expect(messagesFor("anthropic", messages)[0].content[0]).toEqual({ type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } });
    expect(messagesFor("openai", messages)[0].content).toEqual([{ type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }, { type: "text", text: "Q" }]);
    expect(messagesFor("ollama", messages)).toEqual([{ role: "user", content: "Q", images: ["AAAA"] }, { role: "assistant", content: "A" }]);
  });

  const image = { type: "image", attrs: { src: "/api/attachments/x", width: 300 } };
  const toggle = (title: unknown[], content: unknown[]) => ({
    type: "details",
    content: [{ type: "detailsSummary", content: title }, { type: "detailsContent", content }],
  });

  it("reads a toggle however its tags are laid out, and puts blocks and columns back inside it", () => {
    const bold = [{ type: "text", text: "我的疑问", marks: [{ type: "bold" }] }];
    for (const answer of [
      "<details><summary><strong>我的疑问</strong></summary>\n\nQ\n\n⟦block 1⟧\n⟦block 2⟧\n\n- a\n\n</details>\n\nAfter",
      "<details open>\n<summary>**我的疑问**</summary>\nQ\n⟦block 1⟧\n⟦block 2⟧\n- a</details>After",
    ]) {
      const out = pageFrom(answer, [image, { type: "horizontalRule" }], markdown);
      expect(out).toHaveLength(2);
      expect(out[0].content[0].content).toEqual(bold);
      const inside = out[0].content[1].content;
      expect(inside.map((b: { type: string }) => b.type)).toEqual(["paragraph", "image", "horizontalRule", "bulletList"]);
      expect(inside[1]).toBe(image);
      expect(out[1].content[0].text).toBe("After");
    }
    const cols = pageFrom("<details>\n<summary>T</summary>\n\n<columns>\n<column>\n⟦block 1⟧\n</column>\n<column>\nR\n</column>\n</columns>\n\n</details>", [image], markdown);
    expect(cols).toHaveLength(1);
    expect(cols[0].content[1].content[0].content[0].content).toEqual([image]);
    // Nested, and its tags in code, which are not tags.
    const nested = pageFrom("<details><summary>A</summary>\n<details><summary>B</summary>\n`</details>`\n</details>\nend\n</details>", [], markdown);
    expect(nested).toHaveLength(1);
    expect(nested[0].content[1].content.map((b: { type: string }) => b.type)).toEqual(["details", "paragraph"]);
  });

  it("shows the model what a toggle holds, around the blocks it can't write", () => {
    const page = [{ ...toggle([{ type: "text", text: "T" }], [p("In"), { type: "paragraph" }, image]), attrs: { color: "red" } }];
    const { markdown: text, kept } = editableOf(page, md, markdown);
    expect(text).toBe("<details>\n<summary>T {color=red}</summary>\n\nIn\n\n⟦block 1⟧\n\n</details>");
    expect(kept).toEqual([image]);
    expect(pageFrom(text, kept, markdown, page)[0]).toBe(page[0]);
  });

  it("keeps the empty lines around what the model left as it was", () => {
    const empty = { type: "paragraph" };
    const page = [empty, image, empty, p("A"), p("B"), empty, empty, p("C"), empty];
    const { markdown: text, kept } = editableOf(page, md, markdown);
    expect(pageFrom(text, kept, markdown, page)).toEqual(page);
    expect(pageFrom(text.replace("B", "B2"), kept, markdown, page)).toEqual([empty, image, empty, p("A"), p("B2"), empty, empty, p("C"), empty]);
  });

  it("drops the anchors a model puts after titles, not braces the page already had", () => {
    const answer = "### 我的疑问 {id=my-questions}\n\n## **B** {#b} {color=red}\n\n<details>\n<summary>T {id=\"t\"}</summary>\n\nIn {id=x}\n\n</details>\n\nUse {#name}\n\n`{id=1}`";
    const out = pageFrom(answer, [], markdown);
    expect(JSON.stringify(out.slice(0, 3))).not.toMatch(/[{ ](id=|#)/);
    expect(out[0].content).toEqual([{ type: "text", text: "我的疑问" }]);
    expect(out[1]).toMatchObject({ attrs: { color: "red" }, content: [{ type: "text", text: "B", marks: [{ type: "bold" }] }] });
    expect(out[3].content[0].text).toBe("Use {#name}");
    expect(out[4].content[0].text).toBe("{id=1}");
    const own = [p("Path /users/{id: number}")];
    expect(pageFrom("Path /users/{id: number}", [], markdown, own)).toEqual(own);
  });
});
