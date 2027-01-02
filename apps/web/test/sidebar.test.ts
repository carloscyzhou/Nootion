import { createElement } from "react";
import { MemoryRouter } from "react-router-dom";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MoreMenu, morePopupPlacement, MORE_POPUP_GAP, MORE_POPUP_MARGIN } from "../src/components/MoreMenu";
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
    expect(entries.map((e) => e.key)).toEqual(["settings", "archive", "export", "import", "folder", "latex"]);
    expect(entries.find((e) => e.key === "export")?.href).toBe("/api/workspaces/w1/export");
    expect(entries.some((e) => /page|newPage/i.test(e.key) && e.key !== "pages")).toBe(false);
  });

  it("a personal space has no settings or archive", () => {
    expect(workspaceMoreEntries({ shared: false, canEdit: true, id: "w1" }).map((e) => e.key)).toEqual(["export", "import", "folder", "latex"]);
  });
});

describe("the more pop-up", () => {
  const items = [
    { key: "reminders", label: "提醒", to: "/reminders", badge: 2 },
    { key: "export", label: "导出", href: "/api/workspaces/w1/export" },
    { key: "capture", label: "快速记录", onClick: () => {} },
  ];

  it("holds nothing of the pop-up in the markup until opened; the trigger is a menu button", () => {
    const html = renderToStaticMarkup(createElement(MemoryRouter, null, createElement(MoreMenu, { label: "更多", items })));
    expect(html).toContain("data-more-trigger");
    expect(html).toContain('aria-haspopup="menu"');
    expect(html).toContain('aria-expanded="false"');
    // The pop-up is drawn in a portal on the body only while open: a closed menu has none of it here,
    // so no scrolling container can clip it.
    expect(html).not.toContain("data-more-popup");
  });

  it("shows the entries' badges counted on the button itself", () => {
    const html = renderToStaticMarkup(createElement(MemoryRouter, null, createElement(MoreMenu, { label: "更多", items })));
    expect(html).toMatch(/data-more-count="2"[^>]*>2</);
    const more = renderToStaticMarkup(
      createElement(MemoryRouter, null, createElement(MoreMenu, { label: "更多", items: [...items, { key: "mentions", label: "提及", badge: 1 }] })),
    );
    expect(more).toMatch(/data-more-count="3"[^>]*>3</);
  });

  it("with nothing due, the button carries no count", () => {
    const html = renderToStaticMarkup(createElement(MemoryRouter, null, createElement(MoreMenu, { label: "更多", items: [{ key: "export", label: "导出" }] })));
    expect(html).not.toContain("data-more-count");
  });
});

describe("where the pop-up goes", () => {
  const trigger = { top: 700, bottom: 732, left: 8, right: 232 };
  const popup = { width: 200, height: 220 };
  const viewport = { width: 390, height: 800 };

  it("opens below the button while it fits, against its right edge", () => {
    const high = { top: 100, bottom: 132, left: 8, right: 232 };
    expect(morePopupPlacement(high, popup, viewport, "below")).toEqual({ left: 32, top: 136 });
  });

  it("near the bottom it flips above the button, still fully inside the window", () => {
    // Below would end at 736+220=956, past the window: it opens above instead.
    expect(morePopupPlacement(trigger, popup, viewport, "below")).toEqual({ left: 32, top: 700 - MORE_POPUP_GAP - 220 });
  });

  it("beside the button on wide screens, flipping left when the window is too narrow", () => {
    const wide = { width: 1440, height: 900 };
    expect(morePopupPlacement(trigger, popup, wide, "right")).toEqual({ left: 236, top: 672 });
    // A 390 px window: right of the button would run past it, so it opens on the button's left.
    const placed = morePopupPlacement(trigger, popup, viewport, "right");
    expect(placed.left).toBeGreaterThanOrEqual(MORE_POPUP_MARGIN);
    expect(placed.top + popup.height).toBeLessThanOrEqual(viewport.height - MORE_POPUP_MARGIN);
  });

  it("never lets the pop-up leave the window", () => {
    const low = { top: 40, bottom: 72, left: 8, right: 232 };
    const placed = morePopupPlacement(low, { width: 400, height: 900 }, viewport, "below");
    expect(placed.top).toBeGreaterThanOrEqual(MORE_POPUP_MARGIN);
    expect(placed.left).toBeGreaterThanOrEqual(MORE_POPUP_MARGIN);
  });
});
