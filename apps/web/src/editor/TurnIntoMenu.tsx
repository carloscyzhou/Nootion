import { useEffect, useRef, useState } from "react";
import { useEditorState, type Editor } from "@tiptap/react";
import type { EditorState } from "@tiptap/pm/state";
import { Check, ChevronDown } from "lucide-react";
import { t } from "@nootion/shared";
import { KINDS } from "./BlockHandle";
import { canTurnInto, currentKind, turnInto, type Block, type TurnInto } from "./blockActions";

const WRAPPERS = ["listItem", "taskItem", "blockquote", "callout"];

/** The block holding the start of the selection, as the menu of its handle would take it (a list item, a quote…). */
export function selectionBlock(state: EditorState): Block | null {
  const $from = state.selection.$from;
  for (let d = $from.depth; d > 0; d--) {
    const node = $from.node(d);
    if (WRAPPERS.includes(node.type.name) || d === 1) {
      const block = { node, pos: $from.before(d) };
      return canTurnInto(block) ? block : null;
    }
  }
  return null;
}

function kindOf(state: EditorState, block: Block): TurnInto | null {
  const kind = currentKind(block);
  if (kind) return kind;
  // A list item: the kind of its list.
  const list = state.doc.resolve(block.pos).parent.type.name;
  return list === "bulletList" || list === "orderedList" || list === "taskList" ? list : null;
}

/** "Text ▾" in the selection toolbar: turns the block of the selection into a heading, a list, a quote… */
export function TurnIntoButton({ editor }: { editor: Editor }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const current = useEditorState({
    editor,
    selector: ({ editor: e }) => {
      const block = selectionBlock(e.state);
      // Plain values: the state is compared at each change of the editor.
      return block ? { pos: block.pos, kind: kindOf(e.state, block) } : null;
    },
  });
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    const onBlur = () => setOpen(false);
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", onKey);
    editor.on("blur", onBlur);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", onKey);
      editor.off("blur", onBlur);
    };
  }, [open, editor]);
  if (!current) return null;
  // "Text" rather than the menu's longer "Plain paragraph": the toolbar stays narrow.
  const label = current.kind === "paragraph" ? t("type.text") : (KINDS.find((k) => k.kind === current.kind)?.label() ?? t("block.turnInto"));
  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        title={t("block.turnInto")}
        aria-haspopup="menu"
        aria-expanded={open}
        data-testid="turn-into-button"
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => setOpen((o) => !o)}
        className={`flex max-w-28 items-center gap-0.5 rounded px-1.5 py-1 text-sm whitespace-nowrap ${open ? "bg-neutral-200 dark:bg-neutral-700" : "hover:bg-neutral-100 dark:hover:bg-neutral-800"}`}
      >
        <span className="truncate">{label}</span>
        <ChevronDown size={11} className="shrink-0 text-neutral-500" />
      </button>
      {open && (
        <div
          role="menu"
          aria-label={t("block.turnInto")}
          className="nt-pop absolute top-full left-0 z-50 mt-1.5 max-h-80 w-56 overflow-y-auto rounded-lg border border-neutral-200 bg-white p-1 shadow-lg dark:border-neutral-700 dark:bg-neutral-900"
        >
          <div className="px-2 pt-1 pb-1 text-xs font-medium text-neutral-500">{t("block.turnInto")}</div>
          {KINDS.map((k) => (
            <button
              key={k.kind}
              type="button"
              role="menuitemradio"
              aria-checked={k.kind === current.kind}
              data-testid={`turn-into-${k.kind}`}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                setOpen(false);
                const block = selectionBlock(editor.state);
                if (block && k.kind !== current.kind) turnInto(editor, block, k.kind);
              }}
              className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-sm hover:bg-neutral-100 dark:hover:bg-neutral-800"
            >
              <span className="text-neutral-500">{k.icon}</span>
              <span className="flex-1">{k.label()}</span>
              {k.kind === current.kind && <Check size={14} className="text-neutral-500" />}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
