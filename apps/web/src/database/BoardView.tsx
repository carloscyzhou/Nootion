import { useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Clock, Plus, SquareCheck, X } from "lucide-react";
import {
  canGroupBy,
  canMoveBetweenGroups,
  groupRows,
  hasOptions,
  initialValues,
  orderedOptions,
  statusGroupOf,
  type DateValue,
  type SelectOption,
  moveToGroup,
  type CellValue,
  type DatabaseData,
  type DatabaseProperty,
  type DatabaseRow,
  type DatabaseViewInfo,
  type ViewContext,
} from "@nootion/shared";
import { Cell } from "./Cell";
import { OptionChip } from "./OptionPicker";
import { orderedColumns } from "./DatabaseTable";
import type { useDatabaseActions } from "./hooks";
import { pageTitle } from "../lib/tree";
import { t } from "@nootion/shared";
import { pageIcon } from "../lib/icons";
import { ShowMoreRows } from "./progressive";
import { usePrinting } from "../lib/print";
import { randomId } from "../lib/browser";
import { Avatar } from "../components/Avatar";
import { formatDate } from "./format";

/** Cards shown at first in each column, and added each time it is scrolled to the bottom. */
const CARDS_BATCH = 50;

export const isEmpty = (v: CellValue | undefined) => v === null || v === undefined || v === "" || v === false || (Array.isArray(v) && !v.length);

/** Picks the column a board is split by: the chosen one, or else the first select / checkbox / person column. */
export function boardGroupProp(data: DatabaseData, view: DatabaseViewInfo): DatabaseProperty | undefined {
  const chosen = data.properties.find((p) => p.id === view.config.groupBy && canGroupBy(p.type));
  return (
    chosen ?? data.properties.find((p) => p.type === "status") ?? data.properties.find((p) => p.type === "select") ?? data.properties.find((p) => ["multi_select", "person", "checkbox"].includes(p.type))
  );
}

/** The people of a card: their photo, or their initials when they have none. */
function CardAvatar({ id, name }: { id: string; name: string }) {
  const [failed, setFailed] = useState(false);
  if (failed) return <Avatar name={name} url={null} size={24} />;
  return (
    <img
      src={`/api/users/${id}/avatar`}
      alt=""
      title={name}
      onError={() => setFailed(true)}
      className="size-6 shrink-0 rounded-full object-cover ring-2 ring-white dark:ring-neutral-800"
    />
  );
}

/** When a card is due: late (red), within a day (yellow), done (green), or later (plain). */
export function DueChip({ value, done }: { value: DateValue; done: boolean }) {
  const due = new Date(value.start.length > 10 ? value.start : `${value.start}T23:59:59`);
  const left = due.getTime() - Date.now();
  const state = done ? "done" : left < 0 ? "late" : left < 86_400_000 ? "soon" : "later";
  const classes = {
    done: "bg-green-600 text-white",
    late: "bg-red-600 text-white",
    soon: "bg-yellow-400 text-yellow-950",
    later: "text-neutral-500 dark:text-neutral-400",
  }[state];
  const label = state === "late" ? t("board.overdue") : state === "soon" ? t("board.dueSoon") : undefined;
  return (
    <span title={label} className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-xs ${classes}`}>
      <Clock size={12} aria-hidden />
      {formatDate(value)}
    </span>
  );
}

const NEW_COLUMN_COLORS: SelectOption["color"][] = ["blue", "orange", "purple", "pink", "yellow", "green", "red", "brown", "gray"];

/** Kanban, as in Trello: one column per value of a property; cards move between columns by drag and drop. */
export function BoardView({
  data,
  actions,
  rowHref,
  fileUrl,
  view,
  ctx,
  rows,
  editable,
}: {
  data: DatabaseData;
  actions?: ReturnType<typeof useDatabaseActions>;
  rowHref: (row: DatabaseRow) => string;
  fileUrl?: (id: string) => string;
  view: DatabaseViewInfo;
  ctx: ViewContext;
  rows: DatabaseRow[];
  editable: boolean;
}) {
  const navigate = useNavigate();
  const prop = boardGroupProp(data, view);
  const groups = useMemo(() => (prop ? groupRows(prop, rows, ctx) : []), [prop, rows, ctx]);
  const [dragging, setDragging] = useState<{ rowId: string; from: string } | null>(null);
  const [over, setOver] = useState<string | null>(null);
  // A column dragged by its header, to put it elsewhere.
  const [movingColumn, setMovingColumn] = useState<string | null>(null);
  const [adding, setAdding] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [newColumn, setNewColumn] = useState<string | null>(null);
  // Cards shown per column (by group key), so that a column of thousands of rows stays light.
  const [shown, setShown] = useState<{ view: string; counts: Record<string, number> }>({ view: view.id, counts: {} });
  const counts = shown.view === view.id ? shown.counts : {};
  const printing = usePrinting();
  const limitOf = (key: string) => (printing ? Infinity : (counts[key] ?? CARDS_BATCH));
  const showMore = (key: string) => setShown({ view: view.id, counts: { ...counts, [key]: limitOf(key) + CARDS_BATCH } });
  const cardProps = orderedColumns(data.properties, view.config.columns).filter(
    (c) => !c.col.hidden && c.prop.type !== "title" && c.prop.id !== prop?.id,
  );
  // Shown as on a Trello card: labels as colored bars, the first date as a due chip, people as photos.
  const labelProps = cardProps.filter((c) => c.prop.type === "multi_select").map((c) => c.prop);
  const dueProp = cardProps.find((c) => c.prop.type === "date")?.prop;
  const peopleProps = cardProps.filter((c) => c.prop.type === "person").map((c) => c.prop);
  const otherProps = cardProps.filter((c) => !labelProps.includes(c.prop) && c.prop !== dueProp && !peopleProps.includes(c.prop));
  const titleProp = data.properties.find((p) => p.type === "title");
  const movable = editable && !!prop && canMoveBetweenGroups(prop.type);
  // Columns are the options of the property: added, renamed and moved here.
  const columnsEditable = editable && !!actions && !!prop && hasOptions(prop.type) && !data.locked;

  if (!prop) {
    return (
      <p className="rounded border border-dashed border-neutral-300 px-3 py-4 text-sm text-neutral-500 dark:border-neutral-700">
        {t("board.noGroup")}
      </p>
    );
  }

  const options = orderedOptions(prop);
  const saveOptions = (next: SelectOption[]) => actions?.updateProperty.mutate({ propId: prop.id, config: { ...prop.config, options: next } });
  const renameColumn = (id: string, name: string) => {
    setRenaming(null);
    const clean = name.trim();
    if (clean && clean !== options.find((o) => o.id === id)?.name) saveOptions(options.map((o) => (o.id === id ? { ...o, name: clean } : o)));
  };
  const addColumn = (name: string) => {
    const clean = name.trim();
    if (!clean) return setNewColumn(null);
    const color = NEW_COLUMN_COLORS[options.length % NEW_COLUMN_COLORS.length]!;
    // A status column's new list goes with the work in progress, before what is done.
    saveOptions([...options, { id: randomId(), name: clean, color, ...(prop.type === "status" ? { group: "in_progress" as const } : {}) }]);
    setNewColumn("");
  };
  const moveColumn = (id: string, before: string) => {
    if (id === before) return;
    const moved = options.find((o) => o.id === id);
    const target = options.find((o) => o.id === before);
    if (!moved || !target) return;
    const rest = options.filter((o) => o.id !== id);
    const at = rest.findIndex((o) => o.id === before);
    // Among statuses, it takes the category of the place it lands in.
    rest.splice(at, 0, prop.type === "status" ? { ...moved, group: target.group } : moved);
    saveOptions(rest);
  };

  const drop = (to: string) => {
    setOver(null);
    if (movingColumn) {
      moveColumn(movingColumn, to);
      setMovingColumn(null);
      return;
    }
    if (!dragging || dragging.from === to || !actions) return;
    const row = data.rows.find((r) => r.id === dragging.rowId);
    if (row) actions.updateCell.mutate({ rowId: row.id, propId: prop.id, value: moveToGroup(prop, row.values[prop.id] ?? null, dragging.from, to) });
    setDragging(null);
  };
  const addCard = (key: string, title: string) => {
    if (!actions || !title.trim()) return;
    actions.addRow.mutate({ ...initialValues(ctx, view.config, { prop, key }), ...(titleProp ? { [titleProp.id]: title.trim() } : {}) });
  };
  const isDone = (row: DatabaseRow) => prop.type === "status" && statusGroupOf(options.find((o) => o.id === row.values[prop.id])) === "done";

  return (
    <div className="thin-scroll flex items-start gap-3 overflow-x-auto pb-2 text-sm">
      {groups
        // The column of cards without a value only when it holds some.
        .filter((g) => g.key !== "" || g.rows.length > 0 || !hasOptions(prop.type))
        .map((g) => (
          <section
            key={g.key}
            aria-label={t("board.column", { name: g.label })}
            onDragOver={(e) => {
              if (!dragging && !(movingColumn && g.option)) return;
              e.preventDefault();
              setOver(g.key);
            }}
            onDragLeave={() => setOver((o) => (o === g.key ? null : o))}
            onDrop={() => drop(g.key)}
            className={`flex max-h-[75vh] w-72 shrink-0 flex-col gap-2 rounded-xl p-2 ${over === g.key ? "bg-blue-50 ring-2 ring-blue-300 dark:bg-blue-950/40" : "bg-neutral-100 dark:bg-neutral-900"} ${movingColumn === g.key ? "opacity-50" : ""}`}
          >
            <header
              draggable={columnsEditable && !!g.option && renaming !== g.key}
              onDragStart={(e) => {
                e.dataTransfer.effectAllowed = "move";
                e.dataTransfer.setData("text/plain", g.label);
                setMovingColumn(g.key);
              }}
              onDragEnd={() => {
                setMovingColumn(null);
                setOver(null);
              }}
              onDoubleClick={() => columnsEditable && g.option && setRenaming(g.key)}
              title={columnsEditable && g.option ? t("board.rename") : undefined}
              className={`flex items-center gap-1.5 px-1 py-0.5 ${columnsEditable && g.option ? "cursor-grab" : ""}`}
            >
              {renaming === g.key && g.option ? (
                <input
                  autoFocus
                  onFocus={(e) => e.currentTarget.select()}
                  defaultValue={g.option.name}
                  aria-label={t("board.columnName")}
                  onBlur={(e) => renameColumn(g.key, e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.nativeEvent.isComposing) renameColumn(g.key, e.currentTarget.value);
                    if (e.key === "Escape") setRenaming(null);
                  }}
                  className="min-w-0 flex-1 rounded border border-blue-400 bg-white px-1.5 py-0.5 text-sm font-medium outline-none dark:bg-neutral-800"
                />
              ) : g.option ? (
                <OptionChip option={g.option} status={prop?.type === "status"} />
              ) : (
                <span className="font-medium">{g.label}</span>
              )}
              <span className="text-xs text-neutral-400">{g.rows.length}</span>
            </header>
            <div className="thin-scroll -mx-1 flex min-h-1 flex-col gap-2 overflow-y-auto px-1">
              {(g.rows.length > limitOf(g.key) ? g.rows.slice(0, limitOf(g.key)) : g.rows).map((row) => {
                const labels = labelProps.flatMap((p) => {
                  const ids = (row.values[p.id] as string[] | null) ?? [];
                  return (p.config.options ?? []).filter((o) => ids.includes(o.id));
                });
                const due = dueProp ? (row.values[dueProp.id] as DateValue | null) : null;
                const people = [...new Set(peopleProps.flatMap((p) => (row.values[p.id] as string[] | null) ?? []))];
                return (
                  <article
                    key={row.id}
                    draggable={movable}
                    onDragStart={(e) => {
                      e.dataTransfer.effectAllowed = "move";
                      // Safari starts no drag without data.
                      e.dataTransfer.setData("text/plain", row.title);
                      setDragging({ rowId: row.id, from: g.key });
                    }}
                    onDragEnd={() => {
                      setDragging(null);
                      setOver(null);
                    }}
                    onClick={(e) => {
                      // Links inside the card (relations, files) keep their own behaviour.
                      if (!(e.target as HTMLElement).closest("a")) navigate(rowHref(row));
                    }}
                    aria-label={row.title || t("common.untitled")}
                    className={`cursor-pointer overflow-hidden rounded-lg border border-neutral-200 bg-white shadow-sm transition hover:border-neutral-300 hover:shadow dark:border-neutral-700 dark:bg-neutral-800 dark:hover:border-neutral-600 ${dragging?.rowId === row.id ? "opacity-50" : ""}`}
                  >
                    {row.cover && (
                      <img
                        src={row.cover}
                        alt=""
                        loading="lazy"
                        className="h-32 w-full object-cover"
                        style={{ objectPosition: `50% ${row.coverPosition ?? 50}%` }}
                      />
                    )}
                    <div className="flex flex-col gap-1.5 p-2">
                      {labels.length > 0 && (
                        <div className="flex flex-wrap gap-1">
                          {labels.map((o) => (
                            <span key={o.id} title={o.name} className={`h-2 w-10 rounded-full ${LABEL_BARS[o.color]}`} />
                          ))}
                        </div>
                      )}
                      <div className="font-medium break-words">
                        {row.icon && <span className="mr-1">{pageIcon(row.icon)}</span>}
                        {row.title ? row.title : <span className="text-neutral-400">{pageTitle("")}</span>}
                      </div>
                      {otherProps
                        .filter((c) => !isEmpty(row.values[c.prop.id]))
                        .map((c) => (
                          <div
                            key={c.prop.id}
                            className="-mx-2 text-xs [&_[role=gridcell]]:min-h-0 [&_[role=gridcell]]:py-0.5 [&_[role=gridcell]]:hover:bg-transparent"
                            title={c.prop.name}
                          >
                            <Cell
                              prop={c.prop}
                              value={row.values[c.prop.id] ?? null}
                              rowId={row.id}
                              databaseId={data.id}
                              people={data.people}
                              editable={false}
                              variant="panel"
                              fileUrl={fileUrl}
                              related={data.related}
                              rollupTarget={data.rollupTargets[c.prop.id]}
                              rowHref={(id) => rowHref({ id } as DatabaseRow)}
                              onChange={() => {}}
                              onCreateOption={() => Promise.reject(new Error("read-only"))}
                            />
                          </div>
                        ))}
                      {(due?.start || row.tasks || people.length > 0) && (
                        <div className="flex flex-wrap items-center gap-1.5">
                          {due?.start && <DueChip value={due} done={isDone(row)} />}
                          {row.tasks && (
                            <span
                              title={t("board.checklist", row.tasks)}
                              className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-xs ${row.tasks.done === row.tasks.total ? "bg-green-600 text-white" : "text-neutral-500 dark:text-neutral-400"}`}
                            >
                              <SquareCheck size={12} aria-hidden />
                              {row.tasks.done}/{row.tasks.total}
                            </span>
                          )}
                          {people.length > 0 && (
                            <span className="ml-auto flex -space-x-1.5">
                              {people.slice(0, 4).map((id) => (
                                <CardAvatar key={id} id={id} name={data.people[id] ?? ""} />
                              ))}
                            </span>
                          )}
                        </div>
                      )}
                    </div>
                  </article>
                );
              })}
              <ShowMoreRows shown={Math.min(limitOf(g.key), g.rows.length)} total={g.rows.length} onMore={() => showMore(g.key)} />
            </div>
            {movable &&
              actions &&
              (adding === g.key ? (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    const box = e.currentTarget.elements.namedItem("title") as HTMLTextAreaElement;
                    addCard(g.key, box.value);
                    box.value = "";
                    box.focus();
                  }}
                  className="flex flex-col gap-1.5"
                >
                  <textarea
                    name="title"
                    autoFocus
                    rows={2}
                    placeholder={t("board.cardTitle")}
                    aria-label={t("board.cardTitle")}
                    onKeyDown={(e) => {
                      // Enter adds the card and stays open for the next one, as in Trello.
                      if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                        e.preventDefault();
                        e.currentTarget.form?.requestSubmit();
                      }
                      if (e.key === "Escape") setAdding(null);
                    }}
                    onBlur={(e) => {
                      if (!e.currentTarget.value.trim() && !e.relatedTarget?.closest("form")) setAdding(null);
                    }}
                    className="w-full resize-none rounded-lg border border-neutral-200 bg-white p-2 text-sm shadow-sm outline-none focus:border-blue-400 dark:border-neutral-700 dark:bg-neutral-800"
                  />
                  <div className="flex items-center gap-1">
                    <button type="submit" className="rounded-md bg-blue-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-blue-700">
                      {t("board.addCard")}
                    </button>
                    <button
                      type="button"
                      onClick={() => setAdding(null)}
                      aria-label={t("common.close")}
                      className="rounded p-1.5 text-neutral-500 hover:bg-neutral-200 dark:hover:bg-neutral-800"
                    >
                      <X size={16} />
                    </button>
                  </div>
                </form>
              ) : (
                <button
                  onClick={() => setAdding(g.key)}
                  className="flex items-center gap-1 rounded-md px-1.5 py-1.5 text-neutral-500 hover:bg-neutral-200 hover:text-neutral-800 dark:hover:bg-neutral-800 dark:hover:text-neutral-200"
                >
                  <Plus size={15} /> {t("board.addCard")}
                </button>
              ))}
          </section>
        ))}
      {columnsEditable &&
        (newColumn !== null ? (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              addColumn(newColumn);
            }}
            className="flex w-72 shrink-0 flex-col gap-1.5 rounded-xl bg-neutral-100 p-2 dark:bg-neutral-900"
          >
            <input
              autoFocus
              value={newColumn}
              onChange={(e) => setNewColumn(e.target.value)}
              onKeyDown={(e) => e.key === "Escape" && setNewColumn(null)}
              placeholder={t("board.columnName")}
              aria-label={t("board.columnName")}
              className="w-full rounded-md border border-blue-400 bg-white px-2 py-1.5 text-sm outline-none dark:bg-neutral-800"
            />
            <div className="flex items-center gap-1">
              <button type="submit" className="rounded-md bg-blue-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-blue-700">
                {t("board.addColumn")}
              </button>
              <button
                type="button"
                onClick={() => setNewColumn(null)}
                aria-label={t("common.close")}
                className="rounded p-1.5 text-neutral-500 hover:bg-neutral-200 dark:hover:bg-neutral-800"
              >
                <X size={16} />
              </button>
            </div>
          </form>
        ) : (
          <button
            onClick={() => setNewColumn("")}
            className="flex w-72 shrink-0 items-center gap-1 rounded-xl bg-neutral-100/70 px-3 py-2.5 text-neutral-500 hover:bg-neutral-200 hover:text-neutral-800 dark:bg-neutral-900/60 dark:hover:bg-neutral-800 dark:hover:text-neutral-200"
          >
            <Plus size={15} /> {t("board.addColumn")}
          </button>
        ))}
    </div>
  );
}

/** Labels as bars, in their option's color (stronger than the chips, as on Trello cards). */
export const LABEL_BARS: Record<SelectOption["color"], string> = {
  gray: "bg-neutral-400",
  brown: "bg-amber-700",
  orange: "bg-orange-400",
  yellow: "bg-yellow-400",
  green: "bg-green-500",
  blue: "bg-blue-500",
  purple: "bg-purple-500",
  pink: "bg-pink-400",
  red: "bg-red-500",
};
