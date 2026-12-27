import { QueryClient } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";

const other: { window: unknown } = { window: null };
vi.mock("../src/lib/split", () => ({ IN_SPLIT: false, otherHalf: () => other.window }));

/** A half of the window: its own copy of the module, with its own data. */
async function half() {
  vi.resetModules();
  const win = {};
  vi.stubGlobal("window", win);
  const handoff = await import("../src/lib/handoff");
  const client = new QueryClient();
  handoff.startHandoff(client);
  return { win, handoff, client };
}

it("hands a page over with its data, its text and its place", async () => {
  const left = await half();
  const right = await half();
  left.client.setQueryData(["page", "a"], { title: "new" }, { updatedAt: 2000 });
  left.client.setQueryData(["page", "b"], { title: "old" }, { updatedAt: 1000 });
  left.client.setQueryData(["plugins"], [{ id: "x" }]);
  right.client.setQueryData(["page", "b"], { title: "newer" }, { updatedAt: 3000 });
  left.handoff.offerDoc("a", () => new Uint8Array([1, 2]));
  left.handoff.offerPlaces((path) => (path === "/page/a" ? { top: 900, block: 4, part: 0.5 } : null));

  other.window = left.win;
  right.handoff.takeOver(["/page/a"]);
  expect(right.client.getQueryData(["page", "a"])).toEqual({ title: "new" });
  expect(right.client.getQueryData(["page", "b"])).toEqual({ title: "newer" });
  // Each half loads the plugins' code itself.
  expect(right.client.getQueryData(["plugins"])).toBeUndefined();
  expect([...right.handoff.handedDoc("a")!]).toEqual([1, 2]);
  expect(right.handoff.handedPlace("/page/a")).toEqual({ top: 900, block: 4, part: 0.5 });
  expect(right.handoff.handedPlace("/page/a")).toBeNull();
  expect(right.handoff.handedDoc("b")).toBeNull();
});
