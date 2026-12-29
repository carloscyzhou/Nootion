import { createElement, createRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { AgentFile } from "@nootion/shared";
import { ChosenFiles, FileList, type Files } from "../src/agents/Files";
import { MessageBox, SendButton } from "../src/agents/MessageBox";

const file = (name: string, mimeType: string): AgentFile => ({ id: name, name, mimeType, size: 2048, url: `/api/attachments/${name}` });
const shown = (files: AgentFile[], align?: "start" | "end") => renderToStaticMarkup(createElement(FileList, { files, align }));

const draftFiles = (items: Files["items"]): Files => ({
  items,
  add: () => {},
  remove: () => {},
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
        mentions: { list: null, field: { onChange: () => {}, onSelect: () => {} }, onKeyDown: () => false },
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
});
