// @vitest-environment jsdom
import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PickerList, type PickerOption } from "../src/agents/parts";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLDivElement;

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  host?.remove();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

/** Builds numbered commit options for the history list. */
function commits(count: number, from = 1): PickerOption[] {
  return Array.from({ length: count }, (_, i) => {
    const n = from + i;
    return { value: `c${n}`, label: `commit ${n}` };
  });
}

describe("project commit history picker", () => {
  it("shows the 101st commit after the list reaches its end, without a load-more control", async () => {
    const observers: IntersectionObserverCallback[] = [];
    HTMLElement.prototype.scrollIntoView = () => {};
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(cb: IntersectionObserverCallback) {
          observers.push(cb);
        }
        observe() {
          observers.at(-1)?.([{ isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
        }
        disconnect() {}
        unobserve() {}
        takeRecords() {
          return [];
        }
      },
    );

    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);

    function History() {
      const [options, setOptions] = useState(() => commits(100));
      return createElement(PickerList, {
        options,
        chosen: [""],
        label: "commits",
        search: true,
        onPick: () => {},
        onReachEnd: () => setOptions((now) => (now.length >= 101 ? now : [...now, ...commits(1, 101)])),
      });
    }

    await act(async () => {
      root!.render(createElement(History));
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(host.querySelector('[data-value="c1"]')).not.toBeNull();
    expect(host.querySelector('[data-value="c100"]')).not.toBeNull();
    expect(host.querySelector('[data-value="c101"]')).not.toBeNull();
    expect(host.textContent).not.toMatch(/加载更多|Load more|上一页|下一页/);
  });
});
