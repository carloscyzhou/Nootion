import { Extension, type Editor, type JSONContent } from "@tiptap/core";
import { Plugin, PluginKey, type EditorState } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { Fragment, type Node as PMNode } from "@tiptap/pm/model";
import { t } from "@nootion/shared";

/** A part of the page rewritten at once: the blocks put in (from..to now), and those they replaced. */
export interface Change {
  from: number;
  to: number;
  old: JSONContent[];
}

const key = new PluginKey<Change[]>("reviewChanges");

/** Who last edited a block, and when, changes with any edit: blocks are compared without it. */
const STAMPS = new Set(["editedBy", "editedByName", "editedAt"]);
const sameness = (b: JSONContent) => JSON.stringify(b, (k, v) => (STAMPS.has(k) ? undefined : v));

/** Past this many block pairs, the page is compared as one change (the comparison grows with their product). */
const MAX_PAIRS = 2_000_000;

/**
 * The parts that differ between two lists of blocks, as runs of indexes: [start, end) in the new list and the old
 * blocks they replaced. The blocks kept in common are found by their longest common run (LCS).
 */
export function diffBlocks(before: JSONContent[], after: JSONContent[]): { start: number; end: number; old: JSONContent[] }[] {
  const a = before.map(sameness);
  const b = after.map(sameness);
  const n = a.length;
  const m = b.length;
  if (n * m > MAX_PAIRS) return [{ start: 0, end: m, old: before }];
  // lcs[i][j]: length of the longest common run of a[i..] and b[j..].
  const lcs = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--) lcs[i]![j] = a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
  const out: { start: number; end: number; old: JSONContent[] }[] = [];
  let i = 0;
  let j = 0;
  let open: { start: number; end: number; old: JSONContent[] } | null = null;
  const close = () => {
    if (open && (open.end > open.start || open.old.length)) out.push(open);
    open = null;
  };
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) {
      close();
      i++;
      j++;
    } else {
      open ??= { start: j, end: j, old: [] };
      if (j < m && (i >= n || lcs[i]![j + 1]! >= lcs[i + 1]![j]!)) open.end = ++j;
      else open.old.push(before[i++]!);
    }
  }
  close();
  return out;
}

/** The changes shown in the page, or none. */
export function changesOf(state: EditorState): Change[] {
  return key.getState(state) ?? [];
}

/**
 * Shows what replacing the page's blocks `before` by those it has now changed: the new blocks on a light background,
 * the removed ones struck through, each part with "Keep" and "Undo". Ctrl+Z still takes back the whole edit.
 */
export function showChanges(editor: Editor, before: JSONContent[]): { text: string; removed: boolean }[] {
  if (editor.isDestroyed) return [];
  const { doc } = editor.state;
  const after: JSONContent[] = (editor.getJSON().content ?? []).slice(0, doc.childCount);
  // The empty line a page keeps at its end, added by the editor, isn't a change.
  const last = after.at(-1);
  const trailing = last?.type === "paragraph" && !last.content?.length && !(before.at(-1)?.type === "paragraph" && !before.at(-1)?.content?.length) ? 1 : 0;
  const starts: number[] = [];
  doc.forEach((_n, offset) => starts.push(offset));
  starts.push(doc.content.size);
  const changes = diffBlocks(before, after.slice(0, after.length - trailing)).map((d) => ({ from: starts[d.start]!, to: starts[d.end]!, old: d.old }));
  editor.view.dispatch(editor.state.tr.setMeta(key, changes).setMeta("addToHistory", false));
  // Each part, by the text it starts with (to find it again), or the text it removed.
  const textOf = (b: JSONContent): string => (b.text ?? "") + (b.content ?? []).map(textOf).join(b.type === "text" ? "" : " ");
  return changes.map((c) => {
    const added = editor.state.doc.textBetween(c.from, c.to, "\n", " ").trim();
    const line = (added || c.old.map(textOf).join(" ")).split("\n").find((l) => l.trim()) ?? "";
    return { text: line.trim().slice(0, 80), removed: !added };
  });
}

/** Forgets the changes shown (all of them, or the one at `index`), keeping the page as it is. */
export function keepChange(editor: Editor, index?: number) {
  const now = changesOf(editor.state);
  editor.view.dispatch(editor.state.tr.setMeta(key, index === undefined ? [] : now.filter((_, i) => i !== index)));
}

/** Puts back what the change at `index` replaced. */
export function undoChange(editor: Editor, index: number) {
  const change = changesOf(editor.state)[index];
  if (!change) return;
  const { schema } = editor.state;
  let nodes: PMNode[];
  try {
    nodes = change.old.map((b) => schema.nodeFromJSON(b));
  } catch {
    return;
  }
  const tr = editor.state.tr.replaceWith(change.from, change.to, Fragment.from(nodes));
  tr.setMeta(
    key,
    changesOf(editor.state)
      .filter((_, i) => i !== index)
      .map((c) => ({ ...c, from: tr.mapping.map(c.from, -1), to: tr.mapping.map(c.to, 1) })),
  );
  editor.view.dispatch(tr);
}

/** Puts back what every change replaced, last first so the positions of the others hold. */
export function undoAllChanges(editor: Editor) {
  for (let i = changesOf(editor.state).length - 1; i >= 0; i--) undoChange(editor, i);
}

/** The text of removed blocks, struck through where they were. */
function removedWidget(old: JSONContent[], schema: EditorState["schema"]) {
  const box = document.createElement("div");
  box.className = "nt-change-removed";
  box.contentEditable = "false";
  for (const b of old.slice(0, 6)) {
    let text = "";
    try {
      const node = schema.nodeFromJSON(b);
      text = node.textBetween(0, node.content.size, " ", " ").trim();
    } catch {
      // Not a block of this page: nothing to show.
    }
    const line = document.createElement("div");
    line.textContent = text || "…";
    box.append(line);
  }
  if (old.length > 6) box.append(Object.assign(document.createElement("div"), { textContent: `+${old.length - 6}` }));
  return box;
}

function button(label: string, run: () => void, className = "") {
  const b = document.createElement("button");
  b.type = "button";
  b.textContent = label;
  if (className) b.className = className;
  // The editor keeps its selection.
  b.addEventListener("mousedown", (e) => e.preventDefault());
  b.addEventListener("click", run);
  return b;
}

/** At the top of the page while changes are shown: how many, and keep or undo them all at once. */
function summaryWidget(editor: Editor, count: number) {
  const bar = document.createElement("div");
  bar.className = "nt-change-summary";
  bar.contentEditable = "false";
  bar.dataset.changeSummary = "";
  const label = document.createElement("span");
  label.textContent = t("review.count", { count });
  bar.append(
    label,
    button(`✓ ${t("review.keepAll")}`, () => keepChange(editor), "nt-change-keep"),
    button(`↶ ${t("review.undoAll")}`, () => undoAllChanges(editor)),
  );
  return bar;
}

/** "Keep" and "Undo" of a change. */
function buttonsWidget(editor: Editor, index: number) {
  const bar = document.createElement("div");
  bar.className = "nt-change-bar";
  bar.contentEditable = "false";
  bar.append(
    button(`✓ ${t("review.keep")}`, () => keepChange(editor, index)),
    button(`↶ ${t("review.undo")}`, () => undoChange(editor, index)),
  );
  return bar;
}

export const ReviewChanges = Extension.create({
  name: "reviewChanges",
  addProseMirrorPlugins() {
    const editor = this.editor;
    return [
      new Plugin<Change[]>({
        key,
        state: {
          init: () => [],
          apply(tr, changes) {
            const set = tr.getMeta(key) as Change[] | undefined;
            if (set) return set;
            if (!tr.docChanged || !changes.length) return changes;
            // The parts follow the edits around them; one whose blocks were all deleted, with nothing removed, goes.
            return changes
              .map((c) => ({ ...c, from: tr.mapping.map(c.from, 1), to: tr.mapping.map(c.to, -1) }))
              .map((c) => (c.to < c.from ? { ...c, to: c.from } : c))
              .filter((c) => c.to > c.from || c.old.length);
          },
        },
        props: {
          decorations(state) {
            const changes = key.getState(state) ?? [];
            if (!changes.length) return null;
            const decos: Decoration[] = [
              Decoration.widget(0, () => summaryWidget(editor, changes.length), { side: -1, key: `summary-${changes.length}`, ignoreSelection: true }),
            ];
            changes.forEach((c, index) => {
              state.doc.nodesBetween(c.from, c.to, (node, pos) => {
                if (pos >= c.from && pos + node.nodeSize <= c.to)
                  decos.push(Decoration.node(pos, pos + node.nodeSize, { class: c.old.length ? "nt-change-changed" : "nt-change-added" }));
                return false;
              });
              if (c.old.length)
                decos.push(
                  Decoration.widget(c.from, () => removedWidget(c.old, state.schema), { side: -1, key: `removed-${index}-${c.from}`, ignoreSelection: true }),
                );
              decos.push(Decoration.widget(c.to, () => buttonsWidget(editor, index), { side: 1, key: `bar-${index}-${c.to}`, ignoreSelection: true }));
            });
            return DecorationSet.create(state.doc, decos);
          },
        },
      }),
    ];
  },
});
