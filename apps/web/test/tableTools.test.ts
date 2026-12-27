import { describe, expect, it } from "vitest";
import { Fragment, Schema, type Node } from "@tiptap/pm/model";
import { tableNodes } from "@tiptap/pm/tables";
import { hiddenRows, restoredRows, sortedRows } from "../src/editor/tableTools";

// The table nodes as the editor names them.
const nodes = tableNodes({ tableGroup: "block", cellContent: "paragraph+", cellAttributes: {} });
const schema = new Schema({
  nodes: {
    doc: { content: "block+" },
    paragraph: { group: "block", content: "text*" },
    text: {},
    table: { ...nodes.table, content: "tableRow+" },
    tableRow: { ...nodes.table_row, content: "(tableCell | tableHeader)*" },
    tableCell: nodes.table_cell,
    tableHeader: nodes.table_header,
  },
});
const cell = (type: string, text: string) => ({ type, content: [{ type: "paragraph", content: text ? [{ type: "text", text }] : [] }] });
const table = (header: string[] | null, rows: string[][]) =>
  schema.nodeFromJSON({
    type: "table",
    content: [
      ...(header ? [{ type: "tableRow", content: header.map((h) => cell("tableHeader", h)) }] : []),
      ...rows.map((r) => ({ type: "tableRow", content: r.map((c) => cell("tableCell", c)) })),
    ],
  });
const texts = (rows: Node[] | null) => rows!.map((r) => r.textContent);
const rowsOf = (t: Node) => {
  const out: Node[] = [];
  t.forEach((r) => out.push(r));
  return out;
};

describe("simple table tools", () => {
  it("sorts the rows on a column, numbers as numbers, the header kept first and empty cells last", () => {
    const t = table(
      ["Name", "Qty"],
      [
        ["pear", "10"],
        ["", "1"],
        ["apple", "2"],
        ["Banana", "33"],
      ],
    );
    expect(texts(sortedRows(t, 0, 1))).toEqual(["NameQty", "apple2", "Banana33", "pear10", "1"]);
    expect(texts(sortedRows(t, 0, -1))).toEqual(["NameQty", "pear10", "Banana33", "apple2", "1"]);
    expect(texts(sortedRows(t, 1, 1))).toEqual(["NameQty", "1", "apple2", "pear10", "Banana33"]);
    // Without a header row, all rows are sorted.
    expect(texts(sortedRows(table(null, [["b"], ["a"]]), 0, 1))).toEqual(["a", "b"]);
  });

  it("puts the rows back as they were, rows added since after them", () => {
    const t = table(["Name"], [["pear"], ["apple"]]);
    const original = rowsOf(t);
    const sorted = t.copy(Fragment.from([...sortedRows(t, 0, 1)!, rowsOf(table(null, [["kiwi"]]))[0]!]));
    expect(texts(restoredRows(sorted, original))).toEqual(["Name", "pear", "apple", "kiwi"]);
  });

  it("hides the rows whose cell doesn't contain the filter, never the header", () => {
    const t = table(["Name"], [["pear"], ["Banana"], ["apple"]]);
    expect(hiddenRows(t, { col: 0, text: "AN" })).toEqual([1, 3]);
    expect(hiddenRows(t, { col: 0, text: "  " })).toEqual([]);
  });
});
