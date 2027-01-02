import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { setLocaleResolver, type ArchivedChatInfo } from "@nootion/shared";
import { filterArchivedChats, flattenArchivedRows, groupArchivedChats, groupCheckState } from "../src/agents/ArchivedChatsPage";

const chat = (id: string, extra: Partial<ArchivedChatInfo> = {}): ArchivedChatInfo =>
  ({
    id,
    spaceId: "s1",
    projectId: "p1",
    projectName: "Alpha",
    title: id,
    archived: true,
    waiting: false,
    model: "",
    effort: "",
    summary: "",
    summarizedSeq: 0,
    agentId: null,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    ...extra,
  }) as ArchivedChatInfo;

describe("archived chats page", () => {
  afterEach(() => setLocaleResolver(() => "en"));

  it("groups by project, puts chats without a project last, and filters by title or project", () => {
    setLocaleResolver(() => "zh");
    const list = [
      chat("a", { title: "Login bug" }),
      chat("b", { projectId: null, projectName: null, title: "Loose note" }),
      chat("c", { projectId: "p2", projectName: "Beta", title: "Docs" }),
    ];
    const groups = groupArchivedChats(list, () => "Team", false);
    expect(groups.map((g) => g.name)).toEqual(["Alpha", "Beta", "无项目对话"]);
    expect(filterArchivedChats(list, "beta").map((c) => c.id)).toEqual(["c"]);
    expect(filterArchivedChats(list, "loose").map((c) => c.id)).toEqual(["b"]);
    expect(filterArchivedChats(list, "无项目").map((c) => c.id)).toEqual(["b"]);
  });

  it("reports project select-all, some, and none, and flattens only open groups", () => {
    expect(groupCheckState(["a", "b"], new Set(["a"]))).toBe("some");
    expect(groupCheckState(["a", "b"], new Set(["a", "b"]))).toBe("all");
    expect(groupCheckState(["a", "b"], new Set())).toBe("none");
    const groups = groupArchivedChats([chat("a"), chat("b", { projectId: null, projectName: null })], () => "Team", false);
    const open = new Set(groups.filter((g) => g.projectId).map((g) => g.key));
    expect(flattenArchivedRows(groups, open).map((r) => (r.kind === "group" ? r.group.name : r.chat.id))).toEqual(["Alpha", "a", "Chats without a project"]);
  });

  it("adds a restrained archived-chats entry that opens the management page", () => {
    const page = readFileSync(path.join(import.meta.dirname, "../src/agents/AgentsPage.tsx"), "utf8");
    expect(page).toContain('data={{ "data-archived-chats": "" }}');
    expect(page).toContain("ArchivedChatsPage");
    expect(page).toContain('task: ARCHIVED');
    const view = readFileSync(path.join(import.meta.dirname, "../src/agents/ArchivedChatsPage.tsx"), "utf8");
    expect(view).toContain("indeterminate");
    expect(view).toContain("LazyScroll");
    expect(view).toContain("tabular-nums");
    expect(view).toContain("data-archived-search");
  });
});
