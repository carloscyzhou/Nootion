// @vitest-environment jsdom
import { act, createElement, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MoreMenu, type MoreMenuItem } from "../src/components/MoreMenu";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLDivElement;

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  host?.remove();
  document.body.innerHTML = "";
});

const items: MoreMenuItem[] = [
  { key: "reminders", label: "提醒", to: "/reminders", badge: 2 },
  { key: "capture", label: "快速记录", onClick: () => {} },
];

const renderMenu = (props: Partial<ComponentProps<typeof MoreMenu>> = {}) => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => {
    root!.render(createElement(MemoryRouter, null, createElement(MoreMenu, { label: "更多", items, ...props })));
  });
  return host;
};

const click = (el: Element) => act(() => el.dispatchEvent(new MouseEvent("click", { bubbles: true })));

describe("the more pop-up, opened", () => {
  it("draws its pop-up in a portal on the body, outside any scrolling container", () => {
    const el = renderMenu();
    click(el.querySelector("[data-more-trigger]")!);
    // The pop-up is on the body, not inside the button's own wrapper — a sidebar that scrolls cannot clip it.
    const popup = document.body.querySelector("[data-more-popup]");
    expect(popup).not.toBeNull();
    expect(el.contains(popup)).toBe(false);
    expect(popup!.parentElement).toBe(document.body);
    // Its entries are there, each with its key.
    expect(popup!.querySelector('[data-more-item="reminders"]')).not.toBeNull();
    expect(popup!.querySelector('[data-more-item="capture"]')).not.toBeNull();
  });

  it("closes on another click of the button, on Escape, and on picking an entry", () => {
    const el = renderMenu();
    const trigger = el.querySelector("[data-more-trigger]")!;
    click(trigger);
    expect(document.body.querySelector("[data-more-popup]")).not.toBeNull();
    click(trigger);
    expect(document.body.querySelector("[data-more-popup]")).toBeNull();

    click(trigger);
    act(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(document.body.querySelector("[data-more-popup]")).toBeNull();

    click(trigger);
    const onPick = vi.fn();
    act(() => {
      root!.render(
        createElement(MemoryRouter, null, createElement(MoreMenu, { label: "更多", items: [{ key: "x", label: "做", onClick: onPick }] })),
      );
    });
    // It was left open above; the re-render kept it open with the new entries.
    click(document.body.querySelector('[data-more-item="x"]')!);
    expect(onPick).toHaveBeenCalledOnce();
    expect(document.body.querySelector("[data-more-popup]")).toBeNull();
  });

  it("a click inside the pop-up is not “away”", () => {
    const el = renderMenu();
    click(el.querySelector("[data-more-trigger]")!);
    act(() => document.body.querySelector('[data-more-item="capture"]')!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })));
    expect(document.body.querySelector("[data-more-popup]")).not.toBeNull();
  });
});
