// @vitest-environment jsdom
import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { WorkspaceFilesDrawer } from "../src/agents/FileViewer";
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

  it("keeps every loaded commit in the list while the next page loads and after the last one", async () => {
    HTMLElement.prototype.scrollIntoView = () => {};
    let reach: IntersectionObserverCallback = () => {};
    vi.stubGlobal("IntersectionObserver", class {
      constructor(cb: IntersectionObserverCallback) { reach = cb; }
      observe() {}
      disconnect() {}
    });
    let sendNext: () => void = () => {};
    const page = (from: number, count: number, nextHistoryOffset?: number) =>
      new Response(JSON.stringify({ available: true, rootLabel: "app", branch: "main", files: [], nextHistoryOffset, commits: commits(count, from).map((c) => ({ id: c.value, title: c.label })) }), { headers: { "content-type": "application/json" } });
    vi.stubGlobal("fetch", vi.fn((input: string) => {
      const at = String(input);
      if (at.includes("/tree")) return Promise.resolve(new Response(JSON.stringify({ available: true, files: [] }), { headers: { "content-type": "application/json" } }));
      if (at.includes("historyOffset=100")) return new Promise<Response>((done) => { sendNext = () => done(page(101, 1)); });
      return Promise.resolve(page(1, 100, 100));
    }));
    const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    act(() => root!.render(createElement(QueryClientProvider, { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) },
      createElement(WorkspaceFilesDrawer, { spaceId: "s", scope: { kind: "chat", id: "new", projectId: "p", projectHistory: true }, open: true, target: null, onSelectTarget: () => {}, onClose: () => {} }))));
    await settle();
    act(() => host.querySelector<HTMLButtonElement>('button[aria-haspopup="listbox"]')!.click());
    await settle();
    const rows = () => document.querySelectorAll('[role="option"]').length;
    expect(rows()).toBe(101); // all changes + 100 commits
    act(() => reach([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver));
    await settle();
    expect(rows()).toBe(101);
    sendNext();
    await settle();
    expect(rows()).toBe(102);
  });
});
