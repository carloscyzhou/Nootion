import { createElement } from "react";
import { MemoryRouter } from "react-router-dom";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MoreMenu } from "../src/components/MoreMenu";
import { sidebarMoreEntries, workspaceMoreEntries } from "../src/lib/sidebar";
import { foldedSpaces, keepSpaceFolded, visibleWorkspaces } from "../src/lib/spaces";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

const stubStorage = () => {
  const data: Record<string, string> = {};
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => data[key] ?? null,
    setItem: (key: string, value: string) => { data[key] = String(value); },
    removeItem: (key: string) => { delete data[key]; },
  });
  return data;
};

describe("space sections folded across reloads", () => {
  it("remembers which spaces are folded, and unfolds one again", () => {
    stubStorage();
    expect(foldedSpaces()).toEqual([]);
    keepSpaceFolded("w1", true);
    keepSpaceFolded("w2", true);
    expect(foldedSpaces()).toEqual(["w1", "w2"]);
    keepSpaceFolded("w1", false);
    expect(foldedSpaces()).toEqual(["w2"]);
  });

  it("reads nothing from a broken storage", () => {
    stubStorage();
    localStorage.setItem("nootion.foldedSpaces", "{oops");
    expect(foldedSpaces()).toEqual([]);
  });
});

describe("the sidebar's spaces", () => {
  it("hides the ones this person put away, and keeps the rest in place", () => {
    const list = [
      { id: "personal", kind: "personal", archivedByMe: false },
      { id: "shared", kind: "shared", archivedByMe: true },
      { id: "other", kind: "shared" },
    ] as never[];
    expect(visibleWorkspaces(list).map((ws) => ws.id)).toEqual(["personal", "other"]);
    expect(visibleWorkspaces(undefined)).toEqual([]);
  });
});

describe("what the sidebar keeps outside versus behind “more”", () => {
  it("tucks the low-frequency entries away, with reminders' due count", () => {
    const entries = sidebarMoreEntries({ guest: false, dailyNotes: true, due: 3 });
    expect(entries.map((e) => e.key)).toEqual(["capture", "daily", "reminders", "tasks", "pages", "graph"]);
    expect(entries.find((e) => e.key === "reminders")).toMatchObject({ to: "/reminders", badge: 3 });
  });

  it("only has reminders for a guest, and no daily note when it is off", () => {
    // A guest has no quick note, tasks, all pages or the graph; a daily note shows when it is on, as before.
    expect(sidebarMoreEntries({ guest: true, dailyNotes: true, due: 0 }).map((e) => e.key)).toEqual(["daily", "reminders"]);
    expect(sidebarMoreEntries({ guest: true, dailyNotes: false, due: 0 }).map((e) => e.key)).toEqual(["reminders"]);
    expect(sidebarMoreEntries({ guest: false, dailyNotes: false, due: 0 }).map((e) => e.key)).toEqual(["capture", "reminders", "tasks", "pages", "graph"]);
  });

  it("never tucks away search, the home page or Agent — they stay in plain sight", () => {
    const keys = sidebarMoreEntries({ guest: false, dailyNotes: true, due: 0 }).map((e) => e.key);
    const routes = sidebarMoreEntries({ guest: false, dailyNotes: true, due: 0 }).map((e) => e.to);
    expect(keys).not.toContain("search");
    expect(keys).not.toContain("home");
    expect(keys).not.toContain("agents");
    expect(routes).not.toContain("/");
    expect(routes).not.toContain("/agents");
  });
});

describe("a space row's ⋯", () => {
  it("holds the row's low-frequency actions; creating a page stays on the row", () => {
    const entries = workspaceMoreEntries({ shared: true, canEdit: true, id: "w1" });
    expect(entries.map((e) => e.key)).toEqual(["settings", "archive", "export", "import", "folder"]);
    expect(entries.find((e) => e.key === "export")?.href).toBe("/api/workspaces/w1/export");
    expect(entries.some((e) => /page|newPage/i.test(e.key) && e.key !== "pages")).toBe(false);
  });

  it("a personal space has no settings or archive", () => {
    expect(workspaceMoreEntries({ shared: false, canEdit: true, id: "w1" }).map((e) => e.key)).toEqual(["export", "import", "folder"]);
  });
});

describe("the more pop-up", () => {
  const items = [
    { key: "reminders", label: "提醒", to: "/reminders", badge: 2 },
    { key: "export", label: "导出", href: "/api/workspaces/w1/export" },
    { key: "capture", label: "快速记录", onClick: () => {} },
  ];

  it("holds every entry, hidden until opened; the trigger is a menu button", () => {
    const html = renderToStaticMarkup(createElement(MemoryRouter, null, createElement(MoreMenu, { label: "更多", items })));
    expect(html).toContain("data-more-trigger");
    expect(html).toContain('aria-haspopup="menu"');
    expect(html).toContain('aria-expanded="false"');
    for (const key of ["reminders", "export", "capture"]) expect(html).toContain(`data-more-item="${key}"`);
    expect(html).toContain("快速记录");
    // the badge travels with its entry
    expect(html).toMatch(/data-more-badge="reminders"[^>]*>2</);
    // closed: the pop-up is in the markup but hidden
    const popup = html.slice(html.indexOf("data-more-popup"));
    expect(popup).toContain("hidden");
  });

  it("the sidebar's own more opens to the right of the button", () => {
    const html = renderToStaticMarkup(
      createElement(MemoryRouter, null, createElement(MoreMenu, { label: "更多", items, placement: "right" })),
    );
    expect(html).toContain("left-full");
  });

  it("a route entry is a link to it", () => {
    const html = renderToStaticMarkup(createElement(MemoryRouter, null, createElement(MoreMenu, { label: "更多", items })));
    expect(html).toContain('href="/reminders"');
  });
});
