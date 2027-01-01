import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const src = path.join(import.meta.dirname, "../src/agents");
const read = (file: string) => fs.readFileSync(path.join(src, file), "utf8");

describe("project header layout", () => {
  it("uses the conversation bar height and puts the tabs between the project name and settings", () => {
    const page = read("AgentsPage.tsx");
    expect(page).toContain('const HEADER = "flex h-10 shrink-0 items-center gap-2 border-b border-line bg-card px-3 @3xl:px-4"');
    expect(page).not.toContain("HEADER_CHAT");
    expect(page).not.toContain("h-14 shrink-0 items-center gap-2 border-b border-line bg-card");
    const header = page.slice(page.indexOf("data-agents-detail"));
    const tabsAt = header.indexOf("viewSegments()");
    const titleAt = header.indexOf("{place}</h1>");
    expect(titleAt).toBeGreaterThan(-1);
    expect(tabsAt).toBeGreaterThan(titleAt);
    expect(header.indexOf("data-edit-project")).toBeGreaterThan(tabsAt);
  });

  it("puts tab counts next to the label and leaves the conversation clear", () => {
    const page = read("AgentsPage.tsx");
    expect(page).toContain("boardCounts.inProgress > 0");
    expect(page).toContain("boardCounts.blocked > 0");
    expect(page).not.toContain('className="inline-block w-6 shrink-0 text-right"');
    expect(page).not.toContain("w-10 shrink-0 items-center justify-end");
    expect(page).not.toContain('className="inline-block w-8 shrink-0 text-right"');
    const chat = read("ChatView.tsx");
    expect(chat).toContain("convTasks.length > 0 && <span className=\"tabular-nums\">{convTasks.length}</span>");
    expect(chat).not.toContain('className="inline-block w-5 shrink-0 text-right tabular-nums"');
    expect(chat).not.toContain("<ChatTasksOverlay");
    expect(chat).toContain('data-chat-files=""');
    expect(chat).toContain('data-chat-memory=""');
    expect(read("ChatTransfer.tsx")).not.toContain("data-chat-files-menu");
    expect(read("ChatTransfer.tsx")).not.toContain("data-chat-memory-menu");
    expect(read("ChatOutputs.tsx")).not.toContain("outputsOlder");
    expect(read("ChatOutputs.tsx")).not.toContain("loadOlderOutputs");
  });
});
