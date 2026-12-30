import { mentionDraft } from "../src/agents/mentionDraft";
import { createElement, createRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { AgentFile, PageSummary } from "@nootion/shared";
import { ChosenFiles, FileList, refillDraft, removeChosen, undoRemoveChosen, type Files } from "../src/agents/Files";
import { formatPageMention, projectPages } from "../src/agents/Mentions";
import { MessageBox, SendButton } from "../src/agents/MessageBox";
import { RichText } from "../src/agents/RichText";
import { keep, takeKept } from "../src/lib/kept";

const file = (name: string, mimeType: string): AgentFile => ({ id: name, name, mimeType, size: 2048, url: `/api/attachments/${name}` });
const shown = (files: AgentFile[], align?: "start" | "end") => renderToStaticMarkup(createElement(FileList, { files, align }));

const draftFiles = (items: Files["items"], lastRemoved: Files["lastRemoved"] = null): Files => ({
  items,
  add: () => {},
  retry: () => {},
  remove: () => {},
  undoRemove: () => false,
  dismissUndo: () => {},
  lastRemoved,
  canUndo: !!lastRemoved,
  clear: () => {},
  ids: items.flatMap((x) => (x.file ? [x.file.id] : [])),
  pending: items.some((x) => !x.file),
  over: false,
  target: {
    onPaste: () => {},
    onDragOver: () => {},
    onDragLeave: () => {},
    onDrop: () => {},
  },
});

describe("the files of agents' messages and tasks", () => {
  it("are pictures to look at, or files to open", () => {
    const html = shown([file("a.png", "image/png"), file("build.log", "text/plain")]);
    expect(html).toContain('<img src="/api/attachments/a.png" alt="a.png"');
    expect(html).toContain('<a href="/api/attachments/build.log" target="_blank" rel="noopener"');
    expect(html).not.toContain('<img src="/api/attachments/build.log"');
  });

  it("lay out multiple pictures in a uniform fixed-size rounded thumbnail grid and align right for user messages", () => {
    const five = shown(
      [
        file("wide.png", "image/png"),
        file("tall-1.png", "image/png"),
        file("tall-2.png", "image/png"),
        file("strip.webp", "image/webp"),
        file("list.jpeg", "image/jpeg"),
      ],
      "end",
    );
    expect(five).toContain('data-align="end"');
    expect(five).toContain("items-end");
    expect(five).toContain('data-picture-grid="5"');
    expect(five).toContain("grid-cols-3");
    expect(five).toContain("size-24");
    expect(five).toContain("object-cover");

    const four = shown([file("1.png", "image/png"), file("2.png", "image/png"), file("3.png", "image/png"), file("4.png", "image/png")], "end");
    expect(four).toContain('data-picture-grid="4"');
    expect(four).toContain("grid-cols-2");
  });

  it("embed pending thumbnails and compact file pills inside the MessageBox container above the textarea", () => {
    const pending = draftFiles([
      { key: "k1", name: "shot.png", mimeType: "image/png", size: 452_000, url: "blob:shot", file: file("shot.png", "image/png"), error: null },
      { key: "k2", name: "spec.pdf", mimeType: "application/pdf", size: 12_800, url: "blob:spec", file: file("spec.pdf", "application/pdf"), error: null },
    ]);
    const html = renderToStaticMarkup(
      createElement(MessageBox, {
        box: createRef<HTMLTextAreaElement>(),
        body: "hello",
        mentions: { draft: mentionDraft("hello"), list: null, field: { onChange: () => {}, onSelect: () => {} }, onKeyDown: () => false },
        files: pending,
        placeholder: "Message",
        onSend: () => {},
        head: createElement("div", { "data-model-bar": "" }, "Model"),
        actions: createElement(SendButton, { label: "Send", disabled: false, onClick: () => {} }),
        "data-chat-composer": "",
      }),
    );
    const barAt = html.indexOf("data-model-bar");
    const chosenAt = html.indexOf("data-chosen-files");
    const textAt = html.indexOf("data-message-text");
    expect(barAt).toBeGreaterThan(-1);
    expect(chosenAt).toBeGreaterThan(barAt);
    expect(textAt).toBeGreaterThan(chosenAt);
    expect(html).toContain('data-chosen-kind="picture"');
    expect(html).toContain('data-chosen-kind="file"');
    expect(html).toContain("size-14");
    expect(html).toContain("object-cover");
  });

  it("say how far they are, what failed and can be sent again, and when all are there", () => {
    const at = (part: object) => ({ key: "k", name: "shot.png", mimeType: "image/png", size: 100, url: "blob:shot", file: null, error: null, ...part });
    const html = (...items: Files["items"]) => renderToStaticMarkup(createElement(ChosenFiles, { files: draftFiles(items) }));
    const sending = html(at({ percent: 42 }), at({ key: "l", name: "a.pdf", mimeType: "application/pdf", percent: 7 }));
    expect(sending).toContain('data-files-state="uploading"');
    expect(sending).toContain("42%");
    expect(sending).toContain("7%");
    expect(sending).not.toContain("data-file-retry");
    const failed = html(at({ error: "too large" }), at({ key: "l", file: file("ok.png", "image/png") }));
    expect(failed).toContain('data-files-state="failed"');
    expect(failed.match(/data-file-retry/g)).toHaveLength(1);
    expect(html(at({ file: file("ok.png", "image/png") }))).toContain('data-files-state="done"');
  });

  it("supports larger preview cards inside task descriptions", () => {
    const html = renderToStaticMarkup(
      createElement(ChosenFiles, {
        files: draftFiles([{ key: "p1", name: "mock.png", mimeType: "image/png", size: 1024, url: "/api/attachments/mock.png", file: null, error: null }]),
        preview: true,
      }),
    );
    expect(html).toContain('data-chosen-kind="preview"');
  });

  it("never show an SVG in the page: it can hold scripts", () => {
    expect(shown([file("a.svg", "image/svg+xml")])).not.toContain("<img");
  });

  it("take no place when there are none", () => {
    expect(shown([])).toBe("");
  });

  it("supports an undo stack for accidentally removed attachments and renders the inline undo bar in MessageBox", () => {
    const a = { key: "k1", name: "first.png", mimeType: "image/png", size: 100, url: "/api/attachments/1", file: file("1", "image/png"), error: null };
    const b = { key: "k2", name: "second.png", mimeType: "image/png", size: 200, url: "/api/attachments/2", file: file("2", "image/png"), error: null };
    const c = { key: "k3", name: "doc.pdf", mimeType: "application/pdf", size: 300, url: "/api/attachments/3", file: file("3", "application/pdf"), error: null };

    const afterRemoveB = removeChosen([a, b, c], [], "k2");
    expect(afterRemoveB.items.map((x) => x.key)).toEqual(["k1", "k3"]);
    expect(afterRemoveB.removed).toHaveLength(1);

    const afterRemoveA = removeChosen(afterRemoveB.items, afterRemoveB.removed, "k1");
    expect(afterRemoveA.items.map((x) => x.key)).toEqual(["k3"]);

    const undo1 = undoRemoveChosen(afterRemoveA.items, afterRemoveA.removed);
    expect(undo1.restored?.key).toBe("k1");
    expect(undo1.items.map((x) => x.key)).toEqual(["k1", "k3"]);

    const undo2 = undoRemoveChosen(undo1.items, undo1.removed);
    expect(undo2.restored?.key).toBe("k2");
    expect(undo2.items.map((x) => x.key)).toEqual(["k1", "k2", "k3"]);
    expect(undo2.removed).toHaveLength(0);

    const html = renderToStaticMarkup(
      createElement(MessageBox, {
        box: createRef<HTMLTextAreaElement>(),
        body: "",
        mentions: { draft: mentionDraft(""), list: null, field: { onChange: () => {}, onSelect: () => {} }, onKeyDown: () => false },
        files: draftFiles([a], b),
        placeholder: "Message",
        onSend: () => {},
        actions: createElement(SendButton, { label: "Send", disabled: false, onClick: () => {} }),
      }),
    );
    expect(html).toContain("data-files-undo-bar");
    expect(html).toContain("bottom-full");
    expect(html).toContain("data-files-undo");
    expect(html).toContain("second.png");
  });

  it("collects project linked pages with descendants and renders page mention links", () => {
    const mk = (id: string, title: string, parentId: string | null = null): PageSummary => ({
      id,
      kind: "page",
      workspaceId: "ws-1",
      parentId,
      title,
      icon: null,
      position: 0,
    });
    const all = [mk("root", "Nootion"), mk("child", "Roadmap", "root"), mk("grand", "Q1 [Draft]", "child"), mk("other", "Unrelated")];
    const linked = projectPages(all, ["root"]);
    expect(linked.map((p) => p.id)).toEqual(["root", "child", "grand"]);
    const ref = formatPageMention(linked[2]!);
    expect(ref).toBe("[Q1  Draft](/page/grand)");
    const html = renderToStaticMarkup(createElement(RichText, { text: `See ${ref}` }));
    expect(html).toContain('data-page-link="grand"');
    expect(html).toContain('href="/page/grand"');
    const deep = renderToStaticMarkup(createElement(RichText, { text: "[Draft](/page/grand?view=1#block)" }));
    expect(deep).toContain('data-page-link="grand"');
    expect(deep).toContain('href="/page/grand?view=1#block"');
  });

  it("come back with the words of a message that is taken back, after what is being written", () => {
    keep("d:text", "", () => "half a line");
    refillDraft("d", "queued words", [file("a.png", "image/png")]);
    refillDraft("d", "", [file("a.png", "image/png")]);
    expect(takeKept("d:text", "")).toBe("half a line\nqueued words");
    expect(takeKept<Files["items"]>("d:files", []).map((x) => x.file?.id)).toEqual(["a.png"]);
  });
});
