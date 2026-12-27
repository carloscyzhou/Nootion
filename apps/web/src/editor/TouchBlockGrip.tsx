import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import type { Editor } from "@tiptap/react";
import { NodeSelection } from "@tiptap/pm/state";
import { GripVertical } from "lucide-react";
import { t } from "@nootion/shared";

/** The block of the page (not one inside it) that holds the selection: its position, or null. */
function blockAt(editor: Editor): number | null {
  const sel = editor.state.selection;
  if (sel instanceof NodeSelection && sel.$from.depth === 0) return sel.from;
  return sel.$from.depth >= 1 ? sel.$from.before(1) : null;
}

/** Where a block dropped at height y goes: the position between two blocks of the page, and the height of that gap. */
function gapAt(editor: Editor, y: number): { pos: number; y: number } {
  const { doc } = editor.state;
  let found: { pos: number; y: number } | null = null;
  let last = { pos: doc.content.size, y: editor.view.dom.getBoundingClientRect().bottom };
  doc.forEach((_node, offset) => {
    if (found) return;
    const dom = editor.view.nodeDOM(offset);
    if (!(dom instanceof HTMLElement)) return;
    const r = dom.getBoundingClientRect();
    if (y < r.top + r.height / 2) found = { pos: offset, y: r.top };
    last = { pos: doc.content.size, y: r.bottom };
  });
  return found ?? last;
}

/** The element that scrolls the page. */
function scroller(el: HTMLElement): HTMLElement | null {
  for (let e = el.parentElement; e; e = e.parentElement) if (/(auto|scroll)/.test(getComputedStyle(e).overflowY) && e.scrollHeight > e.clientHeight) return e;
  return null;
}

/**
 * Touch screens have no hover, so no handle left of the block under the mouse: a grip shows left of the block being
 * edited instead, and dragging it with a finger moves the block up or down the page.
 * shortcut: only the page's own blocks move (not a list item or a block inside a column); nested ones would need the
 * desktop handle's drop logic.
 */
export function TouchBlockGrip({ editor }: { editor: Editor }) {
  // Placed in the page, not on the screen: it scrolls with its block, under the finger, with nothing to compute.
  const origin = useRef<HTMLDivElement>(null);
  const inPage = (x: number, y: number) => {
    const o = origin.current!.getBoundingClientRect();
    return { left: x - o.left, top: y - o.top };
  };
  const [at, setAt] = useState<{ pos: number; top: number; left: number } | null>(null);
  const [line, setLine] = useState<{ y: number; left: number; width: number } | null>(null);
  const drag = useRef<{ pos: number; dom: HTMLElement; target: number; moved: boolean } | null>(null);

  useEffect(() => {
    const place = () => {
      if (editor.isDestroyed || drag.current || !origin.current) return;
      const pos = editor.isFocused ? blockAt(editor) : null;
      const dom = pos === null ? null : editor.view.nodeDOM(pos);
      if (pos === null || !(dom instanceof HTMLElement)) return setAt(null);
      const r = dom.getBoundingClientRect();
      setAt({ pos, ...inPage(Math.max(1, r.left - 19), r.top) });
    };
    const hide = () => !drag.current && setAt(null);
    editor.on("selectionUpdate", place);
    editor.on("update", place);
    editor.on("focus", place);
    editor.on("blur", hide);
    window.addEventListener("resize", place);
    return () => {
      editor.off("selectionUpdate", place);
      editor.off("update", place);
      editor.off("focus", place);
      editor.off("blur", hide);
      window.removeEventListener("resize", place);
    };
  }, [editor]);

  function start(e: ReactPointerEvent<HTMLButtonElement>) {
    if (!at) return;
    const dom = editor.view.nodeDOM(at.pos);
    if (!(dom instanceof HTMLElement)) return;
    // The editor keeps its focus, and the page doesn't scroll under the finger.
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { pos: at.pos, dom, target: at.pos, moved: false };
    dom.classList.add("nt-touch-dragged");
    navigator.vibrate?.(10);
  }

  function move(e: ReactPointerEvent<HTMLButtonElement>) {
    const d = drag.current;
    if (!d) return;
    d.moved = true;
    const gap = gapAt(editor, e.clientY);
    d.target = gap.pos;
    const page = editor.view.dom.getBoundingClientRect();
    const lineAt = inPage(page.left, gap.y);
    setLine({ y: lineAt.top, left: lineAt.left, width: page.width });
    const top = inPage(0, e.clientY - 12).top;
    setAt((a) => a && { ...a, top });
    // Near the top or bottom of the screen, the page scrolls.
    const box = scroller(editor.view.dom);
    const edge = 70;
    if (box && e.clientY < edge) box.scrollBy(0, -12);
    else if (box && e.clientY > window.innerHeight - edge) box.scrollBy(0, 12);
  }

  function end() {
    const d = drag.current;
    drag.current = null;
    setLine(null);
    if (!d) return;
    d.dom.classList.remove("nt-touch-dragged");
    const node = editor.state.doc.nodeAt(d.pos);
    if (!d.moved || !node || d.target === d.pos || d.target === d.pos + node.nodeSize) return void editor.commands.setNodeSelection(d.pos);
    const tr = editor.state.tr.delete(d.pos, d.pos + node.nodeSize);
    const to = tr.mapping.map(d.target);
    tr.insert(to, node).setSelection(NodeSelection.create(tr.doc, to)).scrollIntoView();
    editor.view.dispatch(tr);
  }

  return (
    <div ref={origin} className="relative h-0">
      {at && (
        <button
          type="button"
          className="absolute z-20 flex h-7 w-4 items-center justify-center rounded bg-white/90 text-neutral-500 shadow-sm dark:bg-neutral-900/90"
          style={{ top: at.top, left: at.left, touchAction: "none" }}
          aria-label={t("editor.dragBlockTouch")}
          onPointerDown={start}
          onPointerMove={move}
          onPointerUp={end}
          onPointerCancel={end}
          onMouseDown={(e) => e.preventDefault()}
        >
          <GripVertical size={16} />
        </button>
      )}
      {line && <div className="pointer-events-none absolute z-20 h-0.5 rounded bg-blue-500" style={{ top: line.y - 1, left: line.left, width: line.width }} />}
    </div>
  );
}
