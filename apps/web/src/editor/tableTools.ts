import { Extension } from "@tiptap/core";
import { Fragment, type Node as PMNode } from "@tiptap/pm/model";
import { Plugin, PluginKey, type EditorState, type Transaction } from "@tiptap/pm/state";
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view";
import { TableMap } from "@tiptap/pm/tables";
import { t } from "@nootion/shared";

/** A table's filter: the rows whose cell in column `col` contains `text` stay shown (this device, until reload). */
export type TableFilter = { col: number; text: string };
/** A table's sort, with its rows as they were before, to put them back when the sort is removed. */
export type TableSort = { col: number; dir: 1 | -1; original: PMNode[] };
type TableState = { filter?: TableFilter; sort?: TableSort };
type State = { tables: Map<number, TableState>; decos: DecorationSet };
type Meta = { pos: number; patch: { filter?: TableFilter | null; sort?: TableSort | null } };

export const tableToolsKey = new PluginKey<State>("tableTools");
/** The key of the table's menu (PageEditor.tsx). */
export const tableMenuKey = new PluginKey("tableMenu");
/** Asked by a header's filter button: PageEditor.tsx shows the field. */
export const TABLE_FILTER_EVENT = "nootion-table-filter";
export type TableFilterRequest = { pos: number; col: number; anchor: HTMLElement };

const textAt = (table: PMNode, map: TableMap, row: number, col: number) => {
  const pos = map.map[row * map.width + col];
  return pos === undefined ? "" : (table.nodeAt(pos)?.textContent ?? "");
};

/** The first row is a header when all its cells are header cells: it stays first, and shown. */
export const hasHeader = (table: PMNode) => {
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

const spansRows = (table: PMNode) => {
  let spans = false;
  table.descendants((n) => {
    if ((n.attrs.rowspan ?? 1) > 1) spans = true;
    return !spans && n.type.name === "tableRow";
  });
  return spans;
};

const rowsOf = (table: PMNode) => {
  const rows: PMNode[] = [];
  table.forEach((r) => rows.push(r));
  return rows;
};

/** The table's rows in the order of column `col` (numbers as numbers), its header row kept first. Null when cells span rows. */
export function sortedRows(table: PMNode, col: number, dir: 1 | -1): PMNode[] | null {
  if (spansRows(table)) return null;
  const map = TableMap.get(table);
  const rows = rowsOf(table).map((node, i) => ({ node, key: textAt(table, map, i, col).trim() }));
  const head = hasHeader(table) ? rows.splice(0, 1) : [];
  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
  // Empty cells go last, whichever the direction.
  rows.sort((a, b) => (!a.key || !b.key ? Number(!a.key) - Number(!b.key) : dir * collator.compare(a.key, b.key)));
  return [...head, ...rows].map((r) => r.node);
}

/** The table's rows back in the order of `original`; rows changed or added since stay after them. */
export function restoredRows(table: PMNode, original: PMNode[]): PMNode[] {
  const now: (PMNode | null)[] = rowsOf(table);
  const head = hasHeader(table) ? [now.shift()!] : [];
  const out: PMNode[] = [];
  for (const row of original) {
    const i = now.findIndex((r) => r?.eq(row));
    if (i < 0) continue;
    out.push(now[i]!);
    now[i] = null;
  }
  return [...head, ...out, ...now.filter((r): r is PMNode => !!r)];
}

const stateOf = (state: EditorState, pos: number): TableState => tableToolsKey.getState(state)?.tables.get(pos) ?? {};

/** Sorts the table at `pos` on `col`: ascending, then descending, then back as it was. */
export function cycleSort(view: EditorView, pos: number, col: number): boolean {
  const table = view.state.doc.nodeAt(pos);
  if (!table || table.type.name !== "table") return false;
  const sort = stateOf(view.state, pos).sort;
  const original = sort?.original ?? rowsOf(table);
  const dir: 1 | -1 | 0 = sort?.col !== col ? 1 : sort.dir === 1 ? -1 : 0;
  const rows = dir ? sortedRows(table, col, dir) : restoredRows(table, original);
  if (!rows) return false;
  // The rows are replaced inside the table, which keeps its position.
  const tr = view.state.tr.replaceWith(pos + 1, pos + table.nodeSize - 1, Fragment.from(rows));
  const meta: Meta = { pos, patch: { sort: dir ? { col, dir, original } : null } };
  view.dispatch(tr.setMeta(tableToolsKey, meta).setMeta(tableMenuKey, "updatePosition"));
  return true;
}

export function tableFilter(state: EditorState, pos: number): TableFilter | null {
  return stateOf(state, pos).filter ?? null;
}

/** Filters the table at `pos` on `col`; an empty text shows all its rows again. */
export function setTableFilter(view: EditorView, pos: number, col: number, text: string): void {
  const meta: Meta = { pos, patch: { filter: text ? { col, text } : null } };
  // The table's menu (PageEditor.tsx) follows the table's new height.
  view.dispatch(view.state.tr.setMeta(tableToolsKey, meta).setMeta(tableMenuKey, "updatePosition"));
}

const svg = (path: string) =>
  `<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="${path}"/></svg>`;
const ICON = {
  sort: svg("M5 3v10M2.5 10.5 5 13l2.5-2.5M11 13V3M8.5 5.5 11 3l2.5 2.5"),
  up: svg("M8 13V3M4 7l4-4 4 4"),
  down: svg("M8 3v10M4 9l4 4 4-4"),
  filter: svg("M2.5 3h11l-4.2 5v4.5l-2.6-1.3V8z"),
};

/** The two small buttons at the bottom right of a header cell: sort (A→Z, Z→A, as it was) and filter. */
function headerTools(at: number, pos: number, col: number, table: TableState): Decoration {
  const dir = table.sort?.col === col ? table.sort.dir : 0;
  const filtered = table.filter?.col === col && !!table.filter.text;
  const toDOM = (view: EditorView) => {
    const box = document.createElement("span");
    box.className = `nt-th-tools${dir || filtered ? " nt-on" : ""}`;
    box.contentEditable = "false";
    const button = (html: string, label: string, active: boolean, run: (el: HTMLElement) => void) => {
      const b = document.createElement("button");
      b.type = "button";
      b.innerHTML = html;
      b.title = label;
      b.setAttribute("aria-label", label);
      if (active) b.className = "nt-active";
      // The caret stays where it is.
      b.addEventListener("mousedown", (e) => e.preventDefault());
      b.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        run(b);
      });
      box.append(b);
    };
    const sortLabel = dir === 1 ? t("table.sortDesc") : dir === -1 ? t("table.sortOff") : t("table.sortAsc");
    button(dir === 1 ? ICON.up : dir === -1 ? ICON.down : ICON.sort, sortLabel, !!dir, () => cycleSort(view, pos, col));
    button(ICON.filter, t("table.filter"), filtered, (el) => {
      // Where the button was: it is drawn again once the rows are filtered.
      const rect = el.getBoundingClientRect();
      const anchor = { getBoundingClientRect: () => rect, contains: () => false } as unknown as HTMLElement;
      window.dispatchEvent(new CustomEvent<TableFilterRequest>(TABLE_FILTER_EVENT, { detail: { pos, col, anchor } }));
    });
    return box;
  };
  return Decoration.widget(at, toDOM, { key: `th-${pos}-${col}-${dir}-${filtered ? 1 : 0}`, side: 1, ignoreSelection: true });
}

function decorate(doc: PMNode, tables: Map<number, TableState>): DecorationSet {
  const decos: Decoration[] = [];
  doc.descendants((node, pos) => {
    if (node.type.name !== "table") return node.isBlock && !node.isTextblock;
    const own = tables.get(pos) ?? {};
    if (own.filter) {
      const hidden = new Set(hiddenRows(node, own.filter));
      node.forEach((row, offset, i) => {
        const from = pos + 1 + offset;
        if (hidden.has(i)) decos.push(Decoration.node(from, from + row.nodeSize, { class: "nt-row-filtered" }));
      });
    }
    if (hasHeader(node)) {
      const map = TableMap.get(node);
      const seen = new Set<number>();
      for (let col = 0; col < map.width; col++) {
        const cell = map.map[col]!;
        if (seen.has(cell)) continue;
        seen.add(cell);
        // At the end of the header cell's content.
        decos.push(headerTools(pos + 1 + cell + node.nodeAt(cell)!.nodeSize - 1, pos, col, own));
      }
    }
    return false;
  });
  return DecorationSet.create(doc, decos);
}

export const TableFilters = Extension.create({
  name: "tableFilters",
  addProseMirrorPlugins() {
    return [
      new Plugin<State>({
        key: tableToolsKey,
        state: {
          init: (_config, state) => ({ tables: new Map(), decos: decorate(state.doc, new Map()) }),
          apply(tr: Transaction, value, _old, state) {
            const meta = tr.getMeta(tableToolsKey) as Meta | undefined;
            if (!tr.docChanged && !meta) return value;
            let tables = value.tables;
            if (tr.docChanged && tables.size) {
              tables = new Map();
              for (const [pos, s] of value.tables) {
                const r = tr.mapping.mapResult(pos, 1);
                if (!r.deleted && tr.doc.nodeAt(r.pos)?.type.name === "table") tables.set(r.pos, s);
              }
            }
            if (meta) {
              tables = new Map(tables);
              const next: TableState = { ...tables.get(meta.pos) };
              if (meta.patch.filter !== undefined) next.filter = meta.patch.filter ?? undefined;
              if (meta.patch.sort !== undefined) next.sort = meta.patch.sort ?? undefined;
              if (next.filter || next.sort) tables.set(meta.pos, next);
              else tables.delete(meta.pos);
            }
            return { tables, decos: decorate(state.doc, tables) };
          },
        },
        props: {
          decorations: (state) => tableToolsKey.getState(state)?.decos,
        },
      }),
    ];
  },
});
