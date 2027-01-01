import { describe, expect, it, vi } from "vitest";
import { clearSelectionOverImage } from "../src/editor/imageSelection";

/** A stand-in DOM node: `contains` is true for itself and its descendants. */
const node = (name: string, children: unknown[] = []): Node => {
  const kids = children as Node[];
  return {
    name,
    contains(other: Node | null) {
      if (!other) return false;
      if (other === this) return true;
      return kids.some((k) => k.contains(other));
    },
  } as unknown as Node;
};

const selection = (anchor: Node | null, focus: Node | null, collapsed = false) => ({
  isCollapsed: collapsed,
  anchorNode: anchor,
  focusNode: focus,
  removeAllRanges: vi.fn(),
});

describe("clicking an image and the page's text selection", () => {
  it("takes a selection away when either end is in the editor — even one reaching past the image", () => {
    // The bug: text before the image through to text after it — neither end inside the image frame.
    const frame = node("frame", [node("img")]);
    const before = node("before");
    const after = node("after");
    const editor = node("editor", [before, frame, after]);
    const sel = selection(before, after);
    expect(clearSelectionOverImage(sel, editor, frame)).toBe(true);
    expect(sel.removeAllRanges).toHaveBeenCalledOnce();
  });

  it("takes a selection whose end sits inside the image frame away too", () => {
    const img = node("img");
    const frame = node("frame", [img]);
    const editor = node("editor", [frame]);
    const sel = selection(img, node("elsewhere"));
    expect(clearSelectionOverImage(sel, editor, frame)).toBe(true);
    expect(sel.removeAllRanges).toHaveBeenCalledOnce();
  });

  it("leaves a collapsed caret and a selection made elsewhere alone", () => {
    const editor = node("editor", [node("text")]);
    const caret = selection(node("text"), node("text"), true);
    expect(clearSelectionOverImage(caret, editor, null)).toBe(false);
    expect(caret.removeAllRanges).not.toHaveBeenCalled();
    const elsewhere = selection(node("otherPage"), node("otherPage2"));
    expect(clearSelectionOverImage(elsewhere, editor, null)).toBe(false);
    expect(elsewhere.removeAllRanges).not.toHaveBeenCalled();
    expect(clearSelectionOverImage(null, editor, null)).toBe(false);
  });
});
