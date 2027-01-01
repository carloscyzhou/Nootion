import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const src = path.join(import.meta.dirname, "../src/agents");
const read = (file: string) => fs.readFileSync(path.join(src, file), "utf8");

describe("project header layout", () => {
  it("uses the conversation bar height on every project view and puts the tabs on the left", () => {
    const page = read("AgentsPage.tsx");
    expect(page).toContain('const HEADER = "flex h-10 shrink-0 items-center gap-2 border-b border-line bg-card px-3 @3xl:px-4"');
    expect(page).not.toContain("HEADER_CHAT");
    expect(page).not.toContain("h-14 shrink-0 items-center gap-2 border-b border-line bg-card");
    const header = page.slice(page.indexOf("data-agents-detail"));
    const tabsAt = header.indexOf("viewSegments()");
    const titleAt = header.indexOf("{place}</h1>");
    expect(tabsAt).toBeGreaterThan(-1);
    expect(titleAt).toBeGreaterThan(tabsAt);
  });

  it("keeps tab counts and alerts from changing the button width", () => {
    const page = read("AgentsPage.tsx");
    expect(page).toContain('className="inline-block w-6 shrink-0 text-right"');
    expect(page).toContain("w-10 shrink-0 items-center justify-end");
    expect(page).toContain('className="inline-block w-8 shrink-0 text-right"');
    const chat = read("ChatView.tsx");
    expect(chat).toContain('className="inline-block w-5 shrink-0 text-right tabular-nums"');
    expect(chat).toContain('data-chat-files=""');
    expect(chat).toContain('data-chat-memory=""');
    expect(read("ChatTransfer.tsx")).not.toContain("data-chat-files-menu");
    expect(read("ChatTransfer.tsx")).not.toContain("data-chat-memory-menu");
  });
});
