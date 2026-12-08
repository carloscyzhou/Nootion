import { useEffect, useMemo, useState } from "react";
import { NavLink, useNavigate, useParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, ArrowRight, AtSign, CalendarDays, Ellipsis, Plus, SquareKanban, Trash2, X } from "lucide-react";
import {
  BOARD_CATEGORIES,
  t,
  type BoardCard,
  type BoardCategory,
  type BoardData,
  type BoardPerson,
  type BoardStage,
  type BoardSummary,
  type MyBoardCard,
} from "@nootion/shared";
import { api } from "../lib/api";
import { formatMentionDate } from "../lib/reminders";
import { workspaceName } from "../lib/labels";
import { useWorkspaces } from "../lib/queries";
import { Avatar } from "../components/Avatar";
import { Button, ErrorText, Modal, Select } from "../components/ui";

const CARD_TYPE = "application/x-nootion-card";
const boardsKey = ["boards"] as const;
const boardKey = (id: string) => ["board", id] as const;
const mineKey = ["boards", "mine"] as const;
// Others change boards too: kept fresh while open.
const POLL = 10_000;

export function useBoards() {
  return useQuery({ queryKey: boardsKey, queryFn: async () => (await api<{ boards: BoardSummary[] }>("/boards")).boards });
}

/** Makes a board in a space and opens it. */
export function useNewBoard() {
  const qc = useQueryClient();
  const navigate = useNavigate();
  return async (workspaceId: string) => {
    const { board } = await api<{ board: BoardSummary }>("/boards", { method: "POST", body: { workspaceId, title: "" } });
    await qc.invalidateQueries({ queryKey: boardsKey });
    navigate(`/board/${board.id}`);
  };
}

/** A space's boards, in the sidebar above its pages. */
export function SpaceBoards({ workspaceId }: { workspaceId: string }) {
  const boards = useBoards().data?.filter((b) => b.workspaceId === workspaceId) ?? [];
  return boards.map((b) => (
    <NavLink
      key={b.id}
      to={`/board/${b.id}`}
      data-board-link={b.id}
      className={({ isActive }) =>
        `ml-6 mr-1 flex min-w-0 items-center gap-1.5 rounded px-1 py-1 text-sm touch:py-2 ${isActive ? "bg-neutral-200/80 font-medium dark:bg-neutral-800" : "hover:bg-neutral-200/50 dark:hover:bg-neutral-800/60"}`
      }
    >
      <SquareKanban size={14} className="shrink-0 text-neutral-500" />
      <span className="truncate">{b.title}</span>
    </NavLink>
  ));
}

const dueLabel = (due: string) => formatMentionDate(due).split(",")[0];
const overdue = (due: string | null) => !!due && due < new Date().toISOString().slice(0, 10);

function People({ ids, people }: { ids: string[]; people: BoardPerson[] }) {
  const shown = ids.flatMap((id) => people.find((p) => p.id === id) ?? []);
  if (!shown.length) return null;
  return (
    <span className="flex -space-x-1.5" title={shown.map((p) => p.name).join(", ")}>
      {shown.slice(0, 4).map((p) => (
        <span key={p.id} className="rounded-full ring-2 ring-white dark:ring-neutral-900">
          <Avatar name={p.name} url={p.avatarUrl} size={20} />
        </span>
      ))}
    </span>
  );
}

/** One card: its title, who it is for, when it is due, and an arrow to the next stage (also for touch screens). */
function CardTile({
  card,
  people,
  next,
  editable,
  onOpen,
  onNext,
  sub,
}: {
  card: BoardCard;
  people: BoardPerson[];
  next: BoardStage | undefined;
  editable: boolean;
  onOpen: () => void;
  onNext: () => void;
  sub?: string;
}) {
  return (
    <div
      draggable={editable}
      onDragStart={(e) => {
        e.dataTransfer.setData(CARD_TYPE, card.id);
        e.dataTransfer.effectAllowed = "move";
      }}
      onClick={onOpen}
      data-card={card.id}
      className="group relative cursor-pointer rounded-lg border border-neutral-200 bg-white p-2.5 text-sm shadow-xs hover:border-neutral-300 dark:border-neutral-700 dark:bg-neutral-900 dark:hover:border-neutral-600"
    >
      {sub && <div className="mb-1 truncate text-xs text-neutral-500">{sub}</div>}
      <div className="pr-6 break-words whitespace-pre-wrap">{card.title}</div>
      {(card.due || card.assignees.length > 0 || card.notes) && (
        <div className="mt-2 flex items-center gap-2 text-xs text-neutral-500">
          {card.due && (
            <span className={`flex items-center gap-1 ${overdue(card.due) ? "text-red-600 dark:text-red-400" : ""}`}>
              <CalendarDays size={12} /> {dueLabel(card.due)}
            </span>
          )}
          <span className="flex-1" />
          <People ids={card.assignees} people={people} />
        </div>
      )}
      {editable && next && (
        <button
          type="button"
          onClick={(e) => (e.stopPropagation(), onNext())}
          title={t("boards.nextStage", { stage: next.name })}
          aria-label={t("boards.nextStage", { stage: next.name })}
          data-card-next
          className="absolute top-1.5 right-1.5 hidden rounded p-1 text-neutral-400 group-hover:block touch:block hover:bg-neutral-100 hover:text-neutral-700 dark:hover:bg-neutral-800"
        >
          <ArrowRight size={14} />
        </button>
      )}
    </div>
  );
}

/** "@" in a text: the word being typed after it, to pick a person. */
const mentionAt = (text: string) => /(?:^|\s)@(\S*)$/.exec(text);

/** People to pick, matching the name typed after "@". */
function PeoplePicker({ people, query, chosen, onPick }: { people: BoardPerson[]; query: string; chosen: string[]; onPick: (p: BoardPerson) => void }) {
  const q = query.toLowerCase();
  const list = people.filter((p) => p.name.toLowerCase().includes(q));
  if (!list.length) return null;
  return (
    <div
      className="mt-1 max-h-48 overflow-y-auto rounded-md border border-neutral-200 bg-white py-1 shadow-lg dark:border-neutral-700 dark:bg-neutral-900"
      role="listbox"
    >
      {list.map((p) => (
        <button
          key={p.id}
          type="button"
          role="option"
          aria-selected={chosen.includes(p.id)}
          onMouseDown={(e) => (e.preventDefault(), onPick(p))}
          className="flex w-full items-center gap-2 px-2 py-1.5 text-left text-sm hover:bg-neutral-100 dark:hover:bg-neutral-800"
        >
          <Avatar name={p.name} url={p.avatarUrl} size={20} />
          <span className="flex-1 truncate">{p.name}</span>
          {chosen.includes(p.id) && <span className="text-blue-600">✓</span>}
        </button>
      ))}
    </div>
  );
}

function Chips({ ids, people, onRemove }: { ids: string[]; people: BoardPerson[]; onRemove: (id: string) => void }) {
  return ids.flatMap((id) => {
    const p = people.find((x) => x.id === id);
    if (!p) return [];
    return (
      <span
        key={id}
        className="inline-flex items-center gap-1 rounded-full bg-blue-50 py-0.5 pr-1 pl-0.5 text-xs text-blue-800 dark:bg-blue-950 dark:text-blue-200"
      >
        <Avatar name={p.name} url={p.avatarUrl} size={18} />
        {p.name}
        <button
          type="button"
          onClick={() => onRemove(id)}
          aria-label={`${t("common.remove")} ${p.name}`}
          className="rounded-full p-0.5 hover:bg-blue-100 dark:hover:bg-blue-900"
        >
          <X size={11} />
        </button>
      </span>
    );
  });
}

/** Adds cards to a stage: Enter adds one and stays open for the next; "@name" assigns it. */
function QuickAdd({ people, onAdd }: { people: BoardPerson[]; onAdd: (title: string, assignees: string[]) => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [assignees, setAssignees] = useState<string[]>([]);
  const mention = mentionAt(text);
  const submit = async () => {
    const title = text.trim();
    if (!title) return setOpen(false);
    setText("");
    setAssignees([]);
    await onAdd(title, assignees);
  };
  if (!open)
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        data-add-card
        className="flex w-full items-center gap-1.5 rounded-md px-2 py-1.5 text-sm text-neutral-500 hover:bg-neutral-200/60 dark:hover:bg-neutral-800"
      >
        <Plus size={14} /> {t("boards.addCard")}
      </button>
    );
  return (
    <div>
      <textarea
        autoFocus
        rows={2}
        value={text}
        placeholder={t("boards.cardTitle")}
        onChange={(e) => setText(e.target.value)}
        onBlur={() => !text.trim() && setOpen(false)}
        onKeyDown={(e) => {
          if (e.key === "Escape") return (setText(""), setOpen(false));
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            void submit();
          }
        }}
        className="w-full resize-none rounded-lg border border-blue-500 bg-white p-2 text-sm outline-none dark:bg-neutral-900"
      />
      {assignees.length > 0 && (
        <div className="mt-1 flex flex-wrap gap-1">
          <Chips ids={assignees} people={people} onRemove={(id) => setAssignees(assignees.filter((x) => x !== id))} />
        </div>
      )}
      {mention && (
        <PeoplePicker
          people={people}
          query={mention[1]!}
          chosen={assignees}
          onPick={(p) => {
            setAssignees(assignees.includes(p.id) ? assignees : [...assignees, p.id]);
            setText(text.slice(0, text.length - mention[1]!.length - 1));
          }}
        />
      )}
      <div className="mt-1 flex items-center gap-2">
        <Button onMouseDown={(e) => e.preventDefault()} onClick={() => void submit()} className="!px-2.5 !py-1 text-sm">
          {t("boards.addCard")}
        </Button>
        <span className="text-xs text-neutral-400">
          <AtSign size={11} className="inline" /> {t("boards.assign").replace(/^@\s*/, "")}
        </span>
      </div>
    </div>
  );
}

/** A card's details: title, notes, who it is for (@), due day, stage. */
function CardDialog({
  card,
  stages,
  people,
  editable,
  onSave,
  onDelete,
  onClose,
  header,
}: {
  card: BoardCard;
  stages: BoardStage[];
  people: BoardPerson[];
  editable: boolean;
  onSave: (patch: Partial<BoardCard>) => Promise<void>;
  onDelete: () => Promise<void>;
  onClose: () => void;
  header?: React.ReactNode;
}) {
  const [title, setTitle] = useState(card.title);
  const [notes, setNotes] = useState(card.notes);
  const [picking, setPicking] = useState(false);
  const [query, setQuery] = useState("");
  const [error, setError] = useState<unknown>(null);
  const save = (patch: Partial<BoardCard>) => onSave(patch).catch(setError);
  const toggle = (id: string) => void save({ assignees: card.assignees.includes(id) ? card.assignees.filter((x) => x !== id) : [...card.assignees, id] });
  const label = "mb-1 block text-xs font-medium text-neutral-500";
  return (
    <Modal title={t("boards.card")} onClose={onClose}>
      <div className="space-y-4" data-card-dialog>
        {header}
        <textarea
          value={title}
          readOnly={!editable}
          rows={2}
          aria-label={t("boards.cardTitle")}
          onChange={(e) => setTitle(e.target.value)}
          onBlur={() => title.trim() && title.trim() !== card.title && void save({ title: title.trim() })}
          className="w-full resize-none bg-transparent text-lg font-semibold outline-none"
        />
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="block">
            <span className={label}>{t("boards.stage")}</span>
            <Select value={card.stageId} disabled={!editable} onChange={(e) => void save({ stageId: e.target.value })} className="w-full">
              {stages.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </Select>
          </label>
          <label className="block">
            <span className={label}>{t("boards.due")}</span>
            <input
              type="date"
              value={card.due ?? ""}
              readOnly={!editable}
              onChange={(e) => void save({ due: e.target.value || null })}
              className="w-full rounded-md border border-neutral-300 bg-white px-2 py-1.5 text-sm dark:border-neutral-700 dark:bg-neutral-900"
            />
          </label>
        </div>
        <div>
          <span className={label}>{t("boards.assignees")}</span>
          <div className="flex flex-wrap items-center gap-1">
            {editable ? <Chips ids={card.assignees} people={people} onRemove={toggle} /> : <People ids={card.assignees} people={people} />}
            {editable && (
              <button
                type="button"
                onClick={() => setPicking(!picking)}
                data-assign
                className="rounded-full px-2 py-0.5 text-xs text-neutral-500 hover:bg-neutral-100 dark:hover:bg-neutral-800"
              >
                {t("boards.assign")}
              </button>
            )}
          </div>
          {picking && (
            <div className="mt-2">
              <input
                autoFocus
                value={query}
                onChange={(e) => setQuery(e.target.value.replace(/^@/, ""))}
                placeholder="@"
                className="w-full rounded-md border border-neutral-300 bg-white px-2 py-1.5 text-sm dark:border-neutral-700 dark:bg-neutral-900"
              />
              <PeoplePicker people={people} query={query} chosen={card.assignees} onPick={(p) => toggle(p.id)} />
            </div>
          )}
        </div>
        <label className="block">
          <span className={label}>{t("boards.notes")}</span>
          <textarea
            value={notes}
            readOnly={!editable}
            rows={4}
            placeholder={editable ? t("boards.notesPlaceholder") : ""}
            onChange={(e) => setNotes(e.target.value)}
            onBlur={() => notes !== card.notes && void save({ notes })}
            className="w-full rounded-md border border-neutral-300 bg-white p-2 text-sm dark:border-neutral-700 dark:bg-neutral-900"
          />
        </label>
        <ErrorText error={error} />
        {editable && (
          <div className="flex justify-end">
            <Button variant="danger" onClick={() => void onDelete().then(onClose, setError)} className="flex items-center gap-1.5">
              <Trash2 size={14} /> {t("boards.deleteCard")}
            </Button>
          </div>
        )}
      </div>
    </Modal>
  );
}

/** A column's drop zone: where a dragged card lands (before the card under the pointer, or at the end). */
function useDrop(onDrop: (cardId: string, before: string | null) => void) {
  const [over, setOver] = useState(false);
  return {
    over,
    props: {
      onDragOver: (e: React.DragEvent) => {
        if (!e.dataTransfer.types.includes(CARD_TYPE)) return;
        e.preventDefault();
        setOver(true);
      },
      onDragLeave: (e: React.DragEvent) => !e.currentTarget.contains(e.relatedTarget as Node) && setOver(false),
      onDrop: (e: React.DragEvent) => {
        e.preventDefault();
        setOver(false);
        const id = e.dataTransfer.getData(CARD_TYPE);
        if (!id) return;
        const target = [...e.currentTarget.querySelectorAll<HTMLElement>("[data-card]")].find((el) => {
          const box = el.getBoundingClientRect();
          return e.clientY < box.top + box.height / 2;
        });
        onDrop(id, target?.dataset.card ?? null);
      },
    },
  };
}

function StageColumn({
  board,
  stage,
  index,
  cards,
  onMove,
  onOpen,
  onAdd,
  onStages,
}: {
  board: BoardData;
  stage: BoardStage;
  index: number;
  cards: BoardCard[];
  onMove: (cardId: string, stageId: string, before: string | null) => void;
  onOpen: (card: BoardCard) => void;
  onAdd: (title: string, assignees: string[]) => Promise<void>;
  onStages: (stages: BoardStage[]) => Promise<void>;
}) {
  const drop = useDrop((id, before) => onMove(id, stage.id, before));
  const [name, setName] = useState(stage.name);
  const [menu, setMenu] = useState(false);
  useEffect(() => setName(stage.name), [stage.name]);
  const next = board.stages[index + 1];
  const replace = (s: BoardStage) => onStages(board.stages.map((x) => (x.id === stage.id ? s : x)));
  const shift = (by: number) => {
    const list = board.stages.slice();
    list.splice(index, 1);
    list.splice(index + by, 0, stage);
    void onStages(list);
  };
  const rename = () => {
    const n = name.trim();
    if (n && n !== stage.name) void replace({ ...stage, name: n });
    else setName(stage.name);
  };
  const dot = { todo: "bg-neutral-400", doing: "bg-blue-500", done: "bg-green-500" }[stage.category];
  return (
    <section
      {...drop.props}
      data-stage={stage.id}
      className={`flex max-h-full w-72 shrink-0 flex-col rounded-xl bg-neutral-100 p-2 dark:bg-neutral-800/50 ${drop.over ? "ring-2 ring-blue-400" : ""}`}
    >
      <header className="mb-2 flex items-center gap-1.5 px-1">
        <span className={`h-2 w-2 shrink-0 rounded-full ${dot}`} />
        <input
          value={name}
          readOnly={!board.canEdit}
          aria-label={t("boards.stageName")}
          onChange={(e) => setName(e.target.value)}
          onBlur={rename}
          onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
          className="min-w-0 flex-1 rounded bg-transparent px-1 py-0.5 text-sm font-semibold outline-none focus:bg-white dark:focus:bg-neutral-900"
        />
        <span className="text-xs text-neutral-500">{cards.length}</span>
        {board.canEdit && (
          <button
            type="button"
            onClick={() => setMenu(!menu)}
            aria-label={t("boards.stageMenu")}
            aria-expanded={menu}
            className="rounded p-1 text-neutral-500 hover:bg-neutral-200 dark:hover:bg-neutral-700"
          >
            <Ellipsis size={14} />
          </button>
        )}
      </header>
      {menu && (
        <div className="mb-2 space-y-2 rounded-lg bg-white p-2 text-sm shadow dark:bg-neutral-900" data-stage-menu>
          <label className="flex items-center gap-2">
            <span className="text-neutral-500">{t("boards.countsAs")}</span>
            <Select value={stage.category} onChange={(e) => void replace({ ...stage, category: e.target.value as BoardCategory })} className="flex-1">
              {BOARD_CATEGORIES.map((c) => (
                <option key={c} value={c}>
                  {t(`boards.category.${c}`)}
                </option>
              ))}
            </Select>
          </label>
          <div className="flex gap-1">
            <Button variant="ghost" disabled={index === 0} onClick={() => shift(-1)} title={t("boards.moveLeft")} aria-label={t("boards.moveLeft")}>
              <ArrowLeft size={14} />
            </Button>
            <Button
              variant="ghost"
              disabled={index === board.stages.length - 1}
              onClick={() => shift(1)}
              title={t("boards.moveRight")}
              aria-label={t("boards.moveRight")}
            >
              <ArrowRight size={14} />
            </Button>
            <span className="flex-1" />
            <Button
              variant="ghost"
              disabled={board.stages.length === 1}
              onClick={() => void onStages(board.stages.filter((s) => s.id !== stage.id)).catch((e: Error) => alert(e.message))}
              className="flex items-center gap-1 text-red-600"
            >
              <Trash2 size={14} /> {t("boards.deleteStage")}
            </Button>
          </div>
        </div>
      )}
      <div className="min-h-8 flex-1 space-y-2 overflow-y-auto">
        {cards.map((card) => (
          <CardTile
            key={card.id}
            card={card}
            people={board.people}
            next={next}
            editable={board.canEdit}
            onOpen={() => onOpen(card)}
            onNext={() => next && onMove(card.id, next.id, null)}
          />
        ))}
      </div>
      {board.canEdit && (
        <div className="mt-2">
          <QuickAdd people={board.people} onAdd={onAdd} />
        </div>
      )}
    </section>
  );
}

/** A progress board: its stages side by side, cards dragged from one to the next. */
export function BoardPage() {
  const { id = "" } = useParams();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const query = useQuery({
    queryKey: boardKey(id),
    queryFn: async () => (await api<{ board: BoardData }>(`/boards/${id}`)).board,
    refetchInterval: POLL,
  });
  const workspaces = useWorkspaces();
  const [openId, setOpenId] = useState<string | null>(null);
  const [title, setTitle] = useState("");
  const board = query.data;
  useEffect(() => setTitle(board?.title ?? ""), [board?.title]);

  if (query.isError)
    return (
      <div className="p-8">
        <ErrorText error={query.error} />
      </div>
    );
  if (!board) return <div className="p-8 text-sm text-neutral-500">{t("common.loading")}</div>;

  const set = (b: BoardData) => qc.setQueryData(boardKey(id), b);
  const refresh = () =>
    Promise.all([qc.invalidateQueries({ queryKey: boardKey(id) }), qc.invalidateQueries({ queryKey: mineKey }), qc.invalidateQueries({ queryKey: boardsKey })]);
  const patchBoard = async (body: { title?: string; stages?: BoardStage[] }) => {
    try {
      set({ ...board, ...body });
      await api(`/boards/${id}`, { method: "PATCH", body });
    } finally {
      await refresh();
    }
  };
  const patchCard = async (cardId: string, body: Partial<BoardCard> & { before?: string | null }) => {
    const { before, ...fields } = body;
    // Shown at once where it goes; the server's order comes back after.
    let cards = board.cards.map((c) => (c.id === cardId ? { ...c, ...fields } : c));
    if (before !== undefined) {
      const moved = cards.find((c) => c.id === cardId)!;
      cards = cards.filter((c) => c.id !== cardId);
      const at = before ? cards.findIndex((c) => c.id === before) : -1;
      cards.splice(at < 0 ? cards.length : at, 0, moved);
    }
    set({ ...board, cards });
    try {
      await api(`/boards/${id}/cards/${cardId}`, { method: "PATCH", body });
    } finally {
      await refresh();
    }
  };
  const move = (cardId: string, stageId: string, before: string | null) => {
    if (before === cardId) return;
    void patchCard(cardId, { stageId, before }).catch((e: Error) => alert(e.message));
  };
  const addStage = () => {
    const stage: BoardStage = { id: crypto.randomUUID().slice(0, 8), name: t("boards.newStage"), category: "doing" };
    const doneAt = board.stages.findIndex((s) => s.category === "done");
    const stages = board.stages.slice();
    stages.splice(doneAt < 0 ? stages.length : doneAt, 0, stage);
    void patchBoard({ stages });
  };
  const remove = async () => {
    if (!confirm(t("boards.confirmDeleteBoard", { title: board.title }))) return;
    await api(`/boards/${id}`, { method: "DELETE" });
    await qc.invalidateQueries({ queryKey: boardsKey });
    navigate("/");
  };
  const open = board.cards.find((c) => c.id === openId);
  const space = workspaces.data?.find((w) => w.id === board.workspaceId);

  return (
    <div className="flex h-full min-h-0 flex-col" data-board-page={board.id}>
      <div className="flex items-center gap-2 px-5 pt-6 pb-3 sm:px-8">
        <SquareKanban size={26} className="shrink-0 text-neutral-500" />
        <input
          value={title}
          readOnly={!board.canEdit}
          aria-label={t("page.titleLabel")}
          onChange={(e) => setTitle(e.target.value)}
          onBlur={() => title.trim() !== board.title && void patchBoard({ title: title.trim() })}
          onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
          className="min-w-0 flex-1 bg-transparent text-2xl font-bold outline-none sm:text-3xl"
        />
        {board.canEdit && (
          <button
            type="button"
            onClick={() => void remove()}
            title={t("boards.deleteBoard")}
            aria-label={t("boards.deleteBoard")}
            className="rounded p-1.5 text-neutral-400 hover:bg-neutral-100 hover:text-red-600 dark:hover:bg-neutral-800"
          >
            <Trash2 size={16} />
          </button>
        )}
      </div>
      <p className="px-5 pb-3 text-xs text-neutral-500 sm:px-8">
        {space ? workspaceName(space) : ""}
        {!board.canEdit && ` · ${t("boards.readOnly")}`}
      </p>
      <div className="flex min-h-0 flex-1 items-start gap-3 overflow-x-auto px-5 pb-6 sm:px-8">
        {board.stages.map((stage, i) => (
          <StageColumn
            key={stage.id}
            board={board}
            stage={stage}
            index={i}
            cards={board.cards.filter((c) => c.stageId === stage.id)}
            onMove={move}
            onOpen={(c) => setOpenId(c.id)}
            onAdd={async (title, assignees) => {
              await api(`/boards/${id}/cards`, { method: "POST", body: { stageId: stage.id, title, assignees } }).catch((e: Error) => alert(e.message));
              await refresh();
            }}
            onStages={(stages) => patchBoard({ stages })}
          />
        ))}
        {board.canEdit && (
          <button
            type="button"
            onClick={addStage}
            data-add-stage
            className="flex w-60 shrink-0 items-center gap-1.5 rounded-xl border border-dashed border-neutral-300 px-3 py-2 text-sm text-neutral-500 hover:bg-neutral-100 dark:border-neutral-700 dark:hover:bg-neutral-800"
          >
            <Plus size={14} /> {t("boards.addStage")}
          </button>
        )}
      </div>
      {open && (
        <CardDialog
          key={open.id}
          card={open}
          stages={board.stages}
          people={board.people}
          editable={board.canEdit}
          onSave={(patch) => patchCard(open.id, patch)}
          onDelete={async () => {
            await api(`/boards/${id}/cards/${open.id}`, { method: "DELETE" });
            await refresh();
          }}
          onClose={() => setOpenId(null)}
        />
      )}
    </div>
  );
}

/** The reader's cards from the boards of all their spaces, on their Home page, in three columns. */
export function MyBoard() {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const workspaces = useWorkspaces();
  const query = useQuery({
    queryKey: mineKey,
    queryFn: async () => (await api<{ cards: MyBoardCard[] }>("/boards/mine")).cards,
    refetchInterval: POLL,
  });
  const [openId, setOpenId] = useState<string | null>(null);
  const cards = useMemo(() => query.data ?? [], [query.data]);
  const spaceName = (c: MyBoardCard) => {
    const ws = workspaces.data?.find((w) => w.id === c.workspaceId);
    return ws ? workspaceName(ws) : c.workspaceName;
  };
  const refresh = () => Promise.all([qc.invalidateQueries({ queryKey: mineKey }), qc.invalidateQueries({ queryKey: ["board"] })]);
  const patch = async (card: MyBoardCard, body: Partial<BoardCard>) => {
    const stage = body.stageId ? card.stages.find((s) => s.id === body.stageId) : undefined;
    qc.setQueryData<MyBoardCard[]>(mineKey, (old) => old?.map((c) => (c.id === card.id ? { ...c, ...body, ...(stage ? { stage } : {}) } : c)));
    try {
      await api(`/boards/${card.boardId}/cards/${card.id}`, { method: "PATCH", body: { ...body, ...(body.stageId ? { before: null } : {}) } });
    } finally {
      await refresh();
    }
  };
  // Dropped in a column: the first stage of its board in that category.
  const moveTo = (cardId: string, category: BoardCategory) => {
    const card = cards.find((c) => c.id === cardId);
    const stage = card?.stages.find((s) => s.category === category);
    if (!card || !stage || !card.canEdit || card.stage.category === category) return;
    void patch(card, { stageId: stage.id }).catch((e: Error) => alert(e.message));
  };
  const open = cards.find((c) => c.id === openId);

  return (
    <section className="mt-8" data-my-board>
      <h2 className="mb-3 flex items-center gap-2 text-lg font-semibold">
        <SquareKanban size={18} className="text-neutral-500" /> {t("boards.mine")}
      </h2>
      {query.data && !cards.length ? (
        <p className="rounded-lg border border-dashed border-neutral-300 p-4 text-sm text-neutral-500 dark:border-neutral-700">{t("boards.mineEmpty")}</p>
      ) : (
        <div className="grid gap-3 sm:grid-cols-3">
          {BOARD_CATEGORIES.map((category) => (
            <MyColumn
              key={category}
              category={category}
              cards={cards.filter((c) => c.stage.category === category)}
              onDrop={(id) => moveTo(id, category)}
              render={(card) => {
                const i = card.stages.findIndex((s) => s.id === card.stageId);
                return (
                  <CardTile
                    key={card.id}
                    card={card}
                    people={card.people}
                    next={card.stages[i + 1]}
                    editable={card.canEdit}
                    sub={`${spaceName(card)} · ${card.boardTitle} · ${card.stage.name}`}
                    onOpen={() => setOpenId(card.id)}
                    onNext={() => card.stages[i + 1] && void patch(card, { stageId: card.stages[i + 1]!.id })}
                  />
                );
              }}
            />
          ))}
        </div>
      )}
      {open && (
        <CardDialog
          key={open.id}
          card={open}
          stages={open.stages}
          people={open.people}
          editable={open.canEdit}
          header={
            <button type="button" onClick={() => navigate(`/board/${open.boardId}`)} className="text-xs text-blue-600 hover:underline">
              {spaceName(open)} · {open.boardTitle} — {t("boards.openBoard")} →
            </button>
          }
          onSave={(body) => patch(open, body)}
          onDelete={async () => {
            await api(`/boards/${open.boardId}/cards/${open.id}`, { method: "DELETE" });
            await refresh();
          }}
          onClose={() => setOpenId(null)}
        />
      )}
    </section>
  );
}

function MyColumn({
  category,
  cards,
  onDrop,
  render,
}: {
  category: BoardCategory;
  cards: MyBoardCard[];
  onDrop: (cardId: string) => void;
  render: (card: MyBoardCard) => React.ReactNode;
}) {
  const drop = useDrop((id) => onDrop(id));
  const dot = { todo: "bg-neutral-400", doing: "bg-blue-500", done: "bg-green-500" }[category];
  return (
    <div
      {...drop.props}
      data-my-column={category}
      className={`rounded-xl bg-neutral-100 p-2 dark:bg-neutral-800/50 ${drop.over ? "ring-2 ring-blue-400" : ""}`}
    >
      <div className="mb-2 flex items-center gap-1.5 px-1 text-sm font-semibold">
        <span className={`h-2 w-2 rounded-full ${dot}`} />
        {t(`boards.category.${category}`)}
        <span className="ml-auto text-xs font-normal text-neutral-500">{cards.length}</span>
      </div>
      <div className="min-h-10 space-y-2">{cards.map(render)}</div>
    </div>
  );
}
