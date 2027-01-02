// @vitest-environment jsdom
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { MobileHeaderProvider, useMobileHeader } from "../src/agents/mobileHeader";
import { api } from "../src/lib/api";
import { followAgents } from "../src/lib/live";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("shows news after a request that never got an answer", async () => {
  let asked = 0;
  vi.stubGlobal("fetch", (_url: string, init: RequestInit) => {
    asked++;
    if (asked !== 2) return Promise.resolve(new Response(JSON.stringify({ n: asked }), { headers: { "content-type": "application/json" } }));
    return new Promise((_, lost) => init.signal?.addEventListener("abort", () => lost(init.signal!.reason)));
  });
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let shown = 0;
  const stop = new QueryObserver(qc, { queryKey: ["agents", "s", "chat", "c"], queryFn: () => api<{ n: number }>("/x", { timeoutMs: 50 }) })
    .subscribe((r) => void (shown = r.data?.n ?? shown));
  await vi.waitFor(() => expect(shown).toBe(1));
  followAgents(qc, "s"); // The one that hangs.
  followAgents(qc, "s"); // News that wait for it.
  await vi.waitFor(() => expect(shown).toBe(3));
  stop();
  qc.clear();
});

it("keeps the phone header away when the end of a list springs back", () => {
  vi.stubGlobal("innerWidth", 390);
  vi.useFakeTimers();
  let header!: ReturnType<typeof useMobileHeader>;
  const Probe = () => ((header = useMobileHeader()), null);
  const root = createRoot(document.createElement("div"));
  act(() => root.render(createElement(MobileHeaderProvider, { resetKey: "a", children: createElement(Probe) })));
  const scroll = (top: number) => act(() => {
    vi.advanceTimersByTime(200);
    header.reportScroll(top, { scrollHeight: 2000, clientHeight: 600 });
  });
  for (const top of [100, 600, 1400]) scroll(top);
  expect(header.compact).toBe(true);
  for (const top of [1480, 1450, 1400]) scroll(top); // Past the end (1400) and back.
  expect(header.compact).toBe(true);
  scroll(1340); // A real swipe up.
  expect(header.compact).toBe(false);
  act(() => root.unmount());
});

it("locks mobile viewport and collapses header on virtual keyboard open, then restores when keyboard closes", () => {
  vi.stubGlobal("innerWidth", 390);
  vi.stubGlobal("innerHeight", 844);
  const listeners = new Map<string, Set<() => void>>();
  const vv = {
    height: 844,
    offsetTop: 0,
    scale: 1,
    addEventListener: (type: string, fn: () => void) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener: (type: string, fn: () => void) => {
      listeners.get(type)?.delete(fn);
    },
  };
  vi.stubGlobal("visualViewport", vv);
  const emit = (type: string) => act(() => listeners.get(type)?.forEach((fn) => fn()));

  let header!: ReturnType<typeof useMobileHeader>;
  const Probe = () => ((header = useMobileHeader()), null);
  const root = createRoot(document.createElement("div"));
  act(() => root.render(createElement(MobileHeaderProvider, { resetKey: "chat", children: createElement(Probe) })));

  expect(header.compact).toBe(false);
  expect(header.viewport.locked).toBe(false);

  // iOS Safari opens soft keyboard and pans visualViewport
  vv.height = 440;
  vv.offsetTop = 240;
  emit("resize");
  emit("scroll");
  expect(header.compact).toBe(true);
  expect(header.keyboardOpen).toBe(true);
  expect(header.viewport).toMatchObject({ locked: true, height: 440, top: 240 });
  expect(document.documentElement.dataset.mobileHeaderCompact).toBe("true");

  // Keyboard dismisses -> header and viewport lock restore cleanly
  vv.height = 844;
  vv.offsetTop = 0;
  emit("resize");
  expect(header.compact).toBe(false);
  expect(header.keyboardOpen).toBe(false);
  expect(header.viewport.locked).toBe(false);
  expect(document.documentElement.dataset.mobileHeaderCompact).toBeUndefined();

  act(() => root.unmount());
});
