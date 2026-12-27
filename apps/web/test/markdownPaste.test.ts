import { describe, expect, it } from "vitest";
import { looksLikeMarkdown, pastedMarkdown } from "../src/lib/markdownPaste";

const clip = (text: string, html = "") => ({ getData: (type: string) => (type === "text/plain" ? text : html) });

describe("pasted Markdown", () => {
  it("is told from its marks", () => {
    for (const md of [
      "## 结论\n正文",
      "# Title\n\nText",
      "# Title",
      "这是**重点**内容",
      "- a\n- b",
      "1. un\n2. deux",
      "| a | b |\n|---|---|\n| 1 | 2 |",
      "```js\nx\n```",
      "voir [le site](https://example.com)",
      "> cité",
    ])
      expect(looksLikeMarkdown(md), md).toBe(true);
  });

  it("isn't seen in plain text or code", () => {
    for (const text of [
      "Bonjour, une phrase.",
      "# install\nnpm install\nnpm start",
      "x = a**b**c",
      "- une seule ligne",
      "https://example.com/a_b_c",
      "2 * 3 * 4",
      "a | b",
      "#include <stdio.h>",
    ])
      expect(looksLikeMarkdown(text), text).toBe(false);
  });

  it("leaves formatted content as it is", () => {
    expect(pastedMarkdown(clip("- a\n- b", "<ul><li>a</li><li>b</li></ul>"))).toBeNull();
    expect(pastedMarkdown(clip("- a\n- b", "<meta charset=utf-8><div>- a</div><div>- b</div>"))).toBe("- a\n- b");
    expect(pastedMarkdown(null)).toBeNull();
  });
});
