import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { keepLive } from "../src/lib/liveStream";

class FakeSource extends EventTarget {
  static CLOSED = 2;
  static all: FakeSource[] = [];
  readyState = 0;
  onopen?: () => void;
  onmessage?: (e: { data: string }) => void;
  onerror?: () => void;
  constructor(readonly url: string) {
    super();
    FakeSource.all.push(this);
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  /** What a browser does on a 502: closed, for good. */
  refuse() {
    this.readyState = 2;
    this.onerror?.();
  }
  close() {
    this.readyState = 2;
  }
}
const last = () => FakeSource.all.at(-1)!;
const doc = Object.assign(new EventTarget(), { visibilityState: "visible" });
const see = (state: "visible" | "hidden") => {
  doc.visibilityState = state;
  doc.dispatchEvent(new Event("visibilitychange"));
};

let stop: () => void;
let caughtUp: number;
let up: boolean;
let events: string[];

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("EventSource", FakeSource);
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", new EventTarget());
  doc.visibilityState = "visible";
  FakeSource.all = [];
  caughtUp = 0;
  up = true;
  events = [];
  stop = keepLive("/api/events", { onEvent: (d) => events.push(d), onCatchUp: () => caughtUp++, reachable: async () => up });
});
afterEach(() => {
  stop();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("The live event stream", () => {
  it("is opened again after the proxy refused it, and what was missed is asked for", async () => {
    last().open();
    expect(caughtUp).toBe(0);
    last().refuse();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(FakeSource.all).toHaveLength(2);
    last().refuse();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(FakeSource.all).toHaveLength(3);
    last().open();
    expect(caughtUp).toBe(1);
    last().onmessage!({ data: "x" });
    expect(events).toEqual(["x"]);
  });

  it("stays while the server is heard, and is opened again once silent", async () => {
    last().open();
    for (let i = 0; i < 10; i++) {
      await vi.advanceTimersByTimeAsync(25_000);
      last().dispatchEvent(new Event("ping"));
    }
    expect(FakeSource.all).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(FakeSource.all).toHaveLength(2);
    expect(caughtUp).toBe(1);
  });

  it("asks for nothing while the server doesn't answer", async () => {
    up = false;
    await vi.advanceTimersByTimeAsync(200_000);
    expect(caughtUp).toBe(0);
  });

  it("catches up when the window is back after a while", async () => {
    last().open();
    see("hidden");
    await vi.advanceTimersByTimeAsync(5_000);
    see("visible");
    await vi.advanceTimersByTimeAsync(0);
    expect(caughtUp).toBe(0);
    see("hidden");
    await vi.advanceTimersByTimeAsync(40_000);
    see("visible");
    await vi.advanceTimersByTimeAsync(0);
    expect(caughtUp).toBe(1);
  });

  it("ends with the session", async () => {
    stop();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(FakeSource.all).toHaveLength(1);
    expect(last().readyState).toBe(2);
  });
});
