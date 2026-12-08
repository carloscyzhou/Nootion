import { Extension, type Editor } from "@tiptap/core";
import { Fragment, type Node as PMNode } from "@tiptap/pm/model";
import { Plugin, PluginKey, TextSelection, type EditorState, type Transaction } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { TableMap, isInTable, selectedRect } from "@tiptap/pm/tables";

/** A table's filter: the rows whose cell in column `col` contains `text` stay shown (this device, until reload). */
export type TableFilter = { col: number; text: string };
type FilterState = Map<number, TableFilter>; // by the table's position

export const tableFilterKey = new PluginKey<FilterState>("tableFilter");
/** The key of the table's menu (PageEditor.tsx). */
export const tableMenuKey = new PluginKey("tableMenu");

const textAt = (table: PMNode, map: TableMap, row: number, col: number) => {
  const pos = map.map[row * map.width + col];
  return pos === undefined ? "" : (table.nodeAt(pos)?.textContent ?? "");
};

/** The first row is a header when all its cells are header cells: it stays first, and shown. */
const hasHeader = (table: PMNode) => {
  const first = table.firstChild;
  return !!first && first.childCount > 0 && first.content.content.every((c) => c.type.name === "tableHeader");
};

/** The rows of a table that a filter hides (indexes). */
export function hiddenRows(table: PMNode, filter: TableFilter): number[] {
  const needle = filter.text.trim().toLocaleLowerCase();
  if (!needle) return [];
  const map = TableMap.get(table);
  const hidden: number[] = [];
  for (let r = hasHeader(table) ? 1 : 0; r < map.height; r++) if (!textAt(table, map, r, filter.col).toLocaleLowerCase().includes(needle)) hidden.push(r);
  return hidden;
}

/** The table's rows in the order of column `col` (numbers as numbers), its header row kept first. Null when cells span rows. */
export function sortedTable(table: PMNode, col: number, dir: 1 | -1): PMNode | null {
  const map = TableMap.get(table);
  let spans = false;
  table.descendants((n) => {
    if ((n.attrs.rowspan ?? 1) > 1) spans = true;
    return !spans && n.type.name === "tableRow";
  });
  if (spans) return null;
  const rows: { node: PMNode; key: string }[] = [];
  table.forEach((row, _o, i) => rows.push({ node: row, key: textAt(table, map, i, col).trim() }));
  const head = hasHeader(table) ? rows.splice(0, 1) : [];
  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
  // Empty cells go last, whichever the direction.
  rows.sort((a, b) => (!a.key || !b.key ? Number(!a.key) - Number(!b.key) : dir * collator.compare(a.key, b.key)));
  return table.copy(Fragment.from([...head, ...rows].map((r) => r.node)));
}

/** The table around the caret and the column it is in. */
function current(state: EditorState) {
  if (!isInTable(state)) return null;
  const rect = selectedRect(state);
  return { pos: rect.tableStart - 1, table: rect.table, col: rect.left };
}

export function sortTable(editor: Editor, dir: 1 | -1): boolean {
  const at = current(editor.state);
  if (!at) return false;
  const sorted = sortedTable(at.table, at.col, dir);
  if (!sorted) return false;
  const tr = editor.state.tr.replaceWith(at.pos, at.pos + at.table.nodeSize, sorted);
  // The caret stays in the table (on the sorted column's first cell), so its menu stays open.
  const cell = at.pos + 1 + TableMap.get(sorted).map[at.col];
  tr.setSelection(TextSelection.near(tr.doc.resolve(cell + 1)));
  editor.view.dispatch(tr);
  return true;
}

/** The filter of the table around the caret, with the column the caret is in. */
export function currentFilter(state: EditorState): { filter: TableFilter | null; col: number } | null {
  const at = current(state);
  if (!at) return null;
  return { filter: tableFilterKey.getState(state)?.get(at.pos) ?? null, col: at.col };
}

/** Filters the table around the caret on the caret's column; an empty text shows all its rows again. */
export function setTableFilter(editor: Editor, text: string): void {
  const at = current(editor.state);
  if (!at) return;
  // The table's menu (PageEditor.tsx) follows the table's new height.
  editor.view.dispatch(
    editor.state.tr.setMeta(tableFilterKey, { pos: at.pos, filter: text ? { col: at.col, text } : null }).setMeta(tableMenuKey, "updatePosition"),
  );
}

export const TableFilters = Extension.create({
  name: "tableFilters",
  addProseMirrorPlugins() {
    return [
      new Plugin<FilterState>({
        key: tableFilterKey,
        state: {
          init: () => new Map(),
          apply(tr: Transaction, value) {
            const meta = tr.getMeta(tableFilterKey) as { pos: number; filter: TableFilter | null } | undefined;
            let next = value;
            if (tr.docChanged && value.size) {
              next = new Map();
              for (const [pos, f] of value) {
                const r = tr.mapping.mapResult(pos, 1);
                if (!r.deleted && tr.doc.nodeAt(r.pos)?.type.name === "table") next.set(r.pos, f);
              }
            }
            if (meta) {
              next = new Map(next);
              if (meta.filter) next.set(meta.pos, meta.filter);
              else next.delete(meta.pos);
            }
            return next;
          },
        },
        props: {
          decorations(state) {
            const filters = tableFilterKey.getState(state);
            if (!filters?.size) return null;
            const decos: Decoration[] = [];
            for (const [pos, f] of filters) {
              const table = state.doc.nodeAt(pos);
              if (!table) continue;
              const hidden = new Set(hiddenRows(table, f));
              table.forEach((row, offset, i) => {
                const from = pos + 1 + offset;
                if (hidden.has(i)) decos.push(Decoration.node(from, from + row.nodeSize, { class: "nt-row-filtered" }));
              });
            }
            return DecorationSet.create(state.doc, decos);
          },
        },
      }),
    ];
  },
});
