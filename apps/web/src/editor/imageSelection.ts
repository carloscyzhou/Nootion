/**
 * What clicking an image does to the page's text selection.
 *
 * The bug: clicking the image left a text selection behind that covered the words around (and under) it,
 * next to the image's own bar and handles. The old guard only took the selection away when its anchor or
 * focus landed *inside the image frame* — a selection reaching from text before the image to text after it
 * has neither end inside the frame, so it survived the click. Now any selection with an end anywhere in
 * the editor goes away when the image is picked: the click selects the image, and only the image.
 */
export function clearSelectionOverImage(
  selection: { isCollapsed: boolean; anchorNode: Node | null; focusNode: Node | null; removeAllRanges(): void } | null,
  editorDom: Node,
  frame: Node | null,
): boolean {
  if (!selection || selection.isCollapsed) return false;
  const touches = (node: Node | null) => !!node && (editorDom.contains(node) || !!frame?.contains(node));
  if (!touches(selection.anchorNode) && !touches(selection.focusNode)) return false;
  selection.removeAllRanges();
  return true;
}
