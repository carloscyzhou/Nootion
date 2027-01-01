import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { ChatOutputs, chatOutputs } from "../src/agents/ChatOutputs";

// LazyScroll normally restores this browser-only store on mount.
vi.mock("../src/lib/kept", () => ({ useKept: (_key: string, initial: unknown) => [initial, vi.fn()] }));

const file = { id: "a", name: "报告.pdf", size: 10, mimeType: "application/pdf", url: "/api/attachments/a" };
const message = { fromType: "agent", kind: "message", body: "[报告](/api/attachments/a) [说明](/page/p#section)", files: [file] } satisfies Parameters<typeof chatOutputs>[0][number];

const props = { chatId: "c", more: false, loading: false, failed: false, load: () => {} };

it("keeps the latest page title and merges attachments with task results", () => {
  const items = chatOutputs([{ ...message, body: "[旧](/page/p)" }, message], [
    { resultFiles: [file], resultSummary: "![图](/api/attachments/b)" },
  ]);
  expect(items.map(x => x.label)).toEqual(["报告.pdf", "说明", "图"]);
  const html = renderToStaticMarkup(createElement(ChatOutputs, { ...props, items }));
  expect(html).toContain('aria-expanded="false"');
  expect(html).not.toContain('href="/page/p#section"');
});

it("keeps another conversation's task files out of this chat", () => {
  expect(chatOutputs([], [
    { resultFiles: [file], resultSummary: null, sourceChatId: "other" },
  ], "c")).toEqual([]);
  expect(chatOutputs([{ ...message, threadId: "chat:other" }], [], "c")).toEqual([]);
  expect(chatOutputs([{ ...message, threadId: "chat:c" }], [], "c").map((x) => x.label)).toEqual(["报告.pdf", "说明"]);
});

it("excludes user inputs, status, examples and external links", () => {
  expect(chatOutputs([
    { ...message, fromType: "human" },
    { ...message, kind: "status_update" },
    { ...message, files: [], body: "`[x](/page/example)` [x](https://example.org/page/x)\n```md\n[x](/page/demo)\n```" },
  ], [])).toEqual([]);
});

it("keeps task outputs without messages and hides empty completed lists", () => {
  expect(chatOutputs([], [{ resultFiles: [file], resultSummary: null }])).toHaveLength(1);
  expect(renderToStaticMarkup(createElement(ChatOutputs, { ...props, items: [] }))).toBe("");
  expect(renderToStaticMarkup(createElement(ChatOutputs, { ...props, more: true, items: [] }))).toContain('aria-expanded="false"');
  expect(renderToStaticMarkup(createElement(ChatOutputs, { ...props, more: true, items: [] }))).not.toContain("outputsOlder");
});
