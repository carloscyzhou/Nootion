import { beforeEach, expect, it, vi } from "vitest";

const ORIGIN = "https://notes.example";
let frame: { postMessage: ReturnType<typeof vi.fn> };
let receive: (e: { origin: string; source: unknown; data: unknown }) => void;

// The few things of a browser that split.ts uses.
beforeEach(() => {
  vi.resetModules();
  const storage = () => {
    const kept = new Map<string, string>();
    return { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v), removeItem: (k: string) => void kept.delete(k) };
  };
  frame = { postMessage: vi.fn() };
  const win = {
    name: "",
    innerWidth: 1500,
    matchMedia: () => ({ matches: true }),
    addEventListener: (type: string, fn: typeof receive) => type === "message" && (receive = fn),
    removeEventListener: () => {},
  };
  vi.stubGlobal("window", Object.assign(win, { parent: win }));
  vi.stubGlobal("location", { origin: ORIGIN });
  vi.stubGlobal("localStorage", storage());
  vi.stubGlobal("sessionStorage", storage());
  vi.stubGlobal("document", { documentElement: { style: { setProperty: () => {}, removeProperty: () => {} } }, querySelector: () => null });
});

it("opens the sidebar's links in the half used last, and only listens to its own frame", async () => {
  const split = await import("../src/lib/split");
  const opened: string[] = [];
  const took: string[] = [];
  const closed = vi.fn();
  split.listenToSplit({ open: (path) => opened.push(path), took: (id) => took.push(id), opening: () => {}, closing: () => {}, closed });

  expect(split.openInUsed("/page/a")).toBe(false);
  split.openOther("/page/a");
  split.setSplitFrame({ contentWindow: frame } as unknown as HTMLIFrameElement);
  expect(split.openInUsed("/page/b")).toBe(true);
  expect(frame.postMessage).toHaveBeenLastCalledWith({ nootion: "split-open", path: "/page/b", tab: false }, ORIGIN);
  split.usedLeft();
  expect(split.openInUsed("/page/b")).toBe(false);

  const ask = (path: string, source: unknown = frame, origin = ORIGIN) => receive({ origin, source, data: { nootion: "split-open", path, tab: true } });
  ask("/page/c");
  ask("//evil.example");
  ask("/page/d", window);
  ask("/page/e", frame, "https://evil.example");
  expect(opened).toEqual(["/page/c"]);

  receive({ origin: ORIGIN, source: frame, data: { nootion: "split-took", tab: "t1" } });
  receive({ origin: ORIGIN, source: window, data: { nootion: "split-took", tab: "t2" } });
  expect(took).toEqual(["t1"]);
  receive({ origin: ORIGIN, source: frame, data: { nootion: "split-close" } });
  split.closeSplit();
  expect(closed).toHaveBeenCalledTimes(1);
});
