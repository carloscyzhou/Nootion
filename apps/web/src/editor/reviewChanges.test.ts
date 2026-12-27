import { describe, expect, it } from "vitest";
import { diffBlocks } from "./reviewChanges";

const p = (text: string) => ({ type: "paragraph", content: [{ type: "text", text }] });

describe("diffBlocks", () => {
  it("finds the blocks added, changed and removed", () => {
    const before = [p("a"), p("b"), p("c"), p("d")];
    const after = [p("a"), p("B"), p("c"), p("new"), p("d")];
    expect(diffBlocks(before, after)).toEqual([
      { start: 1, end: 2, old: [p("b")] },
      { start: 3, end: 4, old: [] },
    ]);
    expect(diffBlocks(before, [p("a"), p("d")])).toEqual([{ start: 1, end: 1, old: [p("b"), p("c")] }]);
    expect(diffBlocks(before, before)).toEqual([]);
  });

  it("leaves aside who edited a block last", () => {
    const stamped = { ...p("a"), attrs: { editedAt: 1, editedBy: "x" } };
    expect(diffBlocks([{ ...p("a"), attrs: { editedAt: null } }], [stamped])).toEqual([]);
  });
});
