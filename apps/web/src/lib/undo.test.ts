import { describe, expect, it } from "vitest";
import type { PageSummary } from "@nootion/shared";
import { placeOf } from "./undo";

const p = (id: string, parentId: string | null, position: number) => ({ id, parentId, position, workspaceId: "w" }) as PageSummary;

describe("placeOf", () => {
  it("gives the page's index among its siblings, in tree order", () => {
    const all = [p("a", null, 1), p("b", null, 2), p("c", null, 3), p("x", "a", 1)];
    expect(placeOf(all[1]!, all)).toEqual({ workspaceId: "w", parentId: null, index: 1 });
    expect(placeOf(all[2]!, all)).toEqual({ workspaceId: "w", parentId: null, index: 2 });
    expect(placeOf(all[3]!, all)).toEqual({ workspaceId: "w", parentId: "a", index: 0 });
  });
});
