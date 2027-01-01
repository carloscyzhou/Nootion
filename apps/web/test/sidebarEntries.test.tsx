// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SidebarEntries } from "../src/components/AppShell";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLDivElement;

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  host?.remove();
  document.body.innerHTML = "";
});

const renderEntries = (props: Partial<React.ComponentProps<typeof SidebarEntries>> = {}) => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const onCapture = vi.fn();
  const onDaily = vi.fn();
  act(() => {
    root!.render(
      createElement(
        MemoryRouter,
        null,
        createElement(SidebarEntries, { guest: false, dailyNotes: true, due: 3, touch: false, onCapture, onDaily, ...props }),
      ),
    );
  });
  return { onCapture, onDaily };
};

const click = (el: Element) => act(() => el.dispatchEvent(new MouseEvent("click", { bubbles: true })));

describe("the sidebar's entries on a wide screen", () => {
  it("keeps the everyday entries in plain sight and tucks the rest behind “more”", () => {
    renderEntries();
    // Agent stays outside — the everyday one.
    expect(host.querySelector('a[href="/agents"]')).not.toBeNull();
    // The rest wait behind the button, in a pop-up that opens beside it.
    const more = host.querySelector("[data-more-menu]");
    expect(more).not.toBeNull();
    click(more!.querySelector("[data-more-trigger]")!);
    const popup = document.body.querySelector("[data-more-popup]")!;
    for (const key of ["capture", "daily", "reminders", "tasks", "pages", "graph"]) {
      expect(popup.querySelector(`[data-more-item="${key}"]`), key).not.toBeNull();
    }
  });

  it("counts what is due on the “more” button itself, unread without opening it", () => {
    renderEntries({ due: 3 });
    expect(host.querySelector("[data-more-trigger]")!.querySelector("[data-more-count]")?.textContent).toBe("3");
    renderEntries({ due: 0 });
    expect(host.querySelector("[data-more-count]")).toBeNull();
  });

  it("opens the quick note and today's note from the pop-up", () => {
    const { onCapture, onDaily } = renderEntries();
    const more = host.querySelector("[data-more-menu]")!;
    click(more.querySelector("[data-more-trigger]")!);
    click(document.body.querySelector('[data-more-item="capture"]')!);
    expect(onCapture).toHaveBeenCalledOnce();
    click(more.querySelector("[data-more-trigger]")!);
    click(document.body.querySelector('[data-more-item="daily"]')!);
    expect(onDaily).toHaveBeenCalledOnce();
  });
});

describe("the sidebar's entries on a phone", () => {
  it("keeps every entry on the row itself, the folded ones only hidden by CSS on wide screens", () => {
    renderEntries();
    // The phone rows exist and work…
    click(host.querySelector("[data-quick-capture-button]")!);
    click(host.querySelector("[data-daily-note-button]")!);
    // …and the wide-screen-only “more” wrapper is hidden below md, the phone rows hidden at md and up.
    expect(host.querySelector("[data-more-menu]")!.className).toContain("hidden");
    expect(host.querySelector("[data-more-menu]")!.className).toContain("md:block");
    expect(host.querySelector("[data-quick-capture-button]")!.className).toContain("md:hidden");
    expect(host.querySelector('a[href="/tasks"]')!.className).toContain("md:hidden");
    // Agent is visible at every width.
    expect(host.querySelector('a[href="/agents"]')!.className).not.toContain("md:hidden");
  });
});
