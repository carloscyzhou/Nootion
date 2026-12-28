import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { AgentFile } from "@nootion/shared";
import { FileList } from "../src/agents/Files";

const file = (name: string, mimeType: string): AgentFile => ({ id: name, name, mimeType, size: 2048, url: `/api/attachments/${name}` });
const shown = (files: AgentFile[]) => renderToStaticMarkup(createElement(FileList, { files }));

describe("the files of agents' messages and tasks", () => {
  it("are pictures to look at, or files to open", () => {
    const html = shown([file("a.png", "image/png"), file("build.log", "text/plain")]);
    expect(html).toContain('<img src="/api/attachments/a.png" alt="a.png"');
    expect(html).toContain('<a href="/api/attachments/build.log" target="_blank" rel="noopener"');
    expect(html).not.toContain('<img src="/api/attachments/build.log"');
  });

  it("never show an SVG in the page: it can hold scripts", () => {
    expect(shown([file("a.svg", "image/svg+xml")])).not.toContain("<img");
  });

  it("take no place when there are none", () => {
    expect(shown([])).toBe("");
  });
});
