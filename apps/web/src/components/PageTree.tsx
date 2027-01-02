import { createContext, useContext, useEffect, useRef, useState, type DragEvent, type MouseEvent } from "react";
import { NavLink, useNavigate } from "react-router-dom";
import { ChevronRight, Folder, FolderOpen, MoreHorizontal, Plus } from "lucide-react";
import { hasNoText, t, type PageSummary } from "@nootion/shared";
import { api } from "../lib/api";
import { useRefreshPages } from "../lib/queries";
import { pageTitle, type TreeNode } from "../lib/tree";
import { PageMenu, type MenuAnchor } from "./PageMenu";
import { PageGlyph } from "../lib/icons";
import { moveBack, offerUndo, placeOf, trashAgain } from "../lib/undo";
import { useIsTouch } from "../lib/mobile";
import { DRAG_SPACE_TYPE, PendingSpaceMoveDialog, readDraggedSpace, type PendingSpaceMove } from "./SpaceMove";
import { tell } from "../lib/confirm";
import { dragEnded, dragMayGoAway, openWindow } from "../lib/dragAway";
import { markNewPage } from "../lib/newPage";

export const DRAG_TYPE = "application/x-nootion-page";
/** Several pages selected in a tree and dragged together (their ids, as JSON). */
const DRAG_MANY_TYPE = "application/x-nootion-pages";

/** A folder just made: its name is edited as soon as it shows in the tree. */
let renameNext: string | null = null;
export const renameWhenShown = (pageId: string) => void (renameNext = pageId);

/** Folders open across reloads. */
const FOLDER_OPEN = "nootion.openFolders";
const openFolders = (): string[] => {
  try {
    return JSON.parse(localStorage.getItem(FOLDER_OPEN) ?? "[]") as string[];
  } catch {
    return [];
  }
};
const keepFolderOpen = (id: string, open: boolean) => {
  const ids = openFolders().filter((x) => x !== id);
  localStorage.setItem(FOLDER_OPEN, JSON.stringify(open ? [...ids, id] : ids));
};

/** Pages picked with Ctrl/Cmd (one by one) or Shift (a run) and a click, to be dragged together. */
interface TreeSelection {
  ids: Set<string>;
  toggle: (id: string) => void;
  /** From the page clicked last to this one, as the tree shows them. */
  extend: (id: string, row: HTMLElement) => void;
  /** A plain click: no selection, and this page is where a Shift click starts from. */
  reset: (id: string) => void;
  clear: () => void;
}
const Selection = createContext<TreeSelection>({ ids: new Set(), toggle: () => {}, extend: () => {}, reset: () => {}, clear: () => {} });
/** A starred page dragged from the favorites. */
export const FAVORITE_TYPE = "application/x-nootion-favorite";

/** How long a dragged page rests on another one before it goes inside. */
const REST_MS = 600;
type DropZone = "before" | "inside" | "after";

interface TreeProps {
  nodes: TreeNode[];
  workspaceId: string;
  /** False for read-only trees (no add, trash or drag). */
  editable: boolean;
  /** Pages of the whole tree, used to forbid dropping a page into its own subtree. */
  all: PageSummary[];
}

export function PageTree(props: TreeProps) {
  const [ids, setIds] = useState<Set<string>>(new Set());
  const anchor = useRef<string | null>(null);
  const clear = () => setIds((s) => (s.size ? new Set() : s));
  const toggle = (id: string) => {
    anchor.current = id;
    setIds((s) => {
      const next = new Set(s);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  };
  const reset = (id: string) => {
    anchor.current = id;
    clear();
  };
  const extend = (id: string, row: HTMLElement) => {
    // The rows shown, in order: those of closed pages aren't in the page.
    const shown = [...(row.closest("[data-page-tree]")?.querySelectorAll<HTMLElement>("[data-tree-page]") ?? [])].map((r) => r.dataset.treePage!);
    // Nothing clicked yet: from the page open.
    const open = row.closest("[data-page-tree]")?.querySelector('a[aria-current="page"]')?.closest<HTMLElement>("[data-tree-page]")?.dataset.treePage;
    const from = shown.indexOf(anchor.current ?? open ?? "");
    const to = shown.indexOf(id);
    if (from < 0 || to < 0) return toggle(id);
    setIds(new Set(shown.slice(Math.min(from, to), Math.max(from, to) + 1)));
  };
  useEffect(() => {
    if (!ids.size) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && clear();
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [ids]);
  if (props.nodes.length === 0) return <p className="px-2 py-1 text-xs text-neutral-400">{t("tree.empty")}</p>;
  return (
    <Selection.Provider value={{ ids, toggle, extend, reset, clear }}>
      <ul data-page-tree>
        {props.nodes.map((n) => (
          <PageTreeItem key={n.page.id} node={n} depth={0} {...props} />
        ))}
      </ul>
    </Selection.Provider>
  );
}

function readMany(raw: string): string[] | null {
  try {
    const ids = raw ? (JSON.parse(raw) as unknown) : null;
    return Array.isArray(ids) && ids.every((x) => typeof x === "string") ? ids : null;
  } catch {
    return null;
  }
}

function isInside(all: PageSummary[], pageId: string, ancestorId: string): boolean {
  const byId = new Map(all.map((p) => [p.id, p]));
  let cur = byId.get(pageId);
  while (cur) {
    if (cur.id === ancestorId) return true;
    cur = cur.parentId ? byId.get(cur.parentId) : undefined;
  }
  return false;
}

function PageTreeItem({ node, depth, workspaceId, editable, all }: TreeProps & { node: TreeNode; depth: number }) {
  const folder = !!node.page.folder;
  const [open, setOpenState] = useState(() => folder && openFolders().includes(node.page.id));
  const setOpen = (value: boolean) => {
    setOpenState(value);
    if (folder) keepFolderOpen(node.page.id, value);
  };
  const [drop, setDrop] = useState<DropZone | null>(null);
  const [menu, setMenu] = useState<MenuAnchor | null>(null);
  const [renaming, setRenaming] = useState(false);
  useEffect(() => {
    if (renameNext !== node.page.id) return;
    renameNext = null;
    setRenaming(true);
  }, [node.page.id]);
  const selection = useContext(Selection);
  const selected = selection.ids.has(node.page.id);
  const [pending, setPending] = useState<PendingSpaceMove | null>(null);
  // On touch screens a row is not dragged: a tap that moves a little would start a drag instead of opening the page.
  const touch = useIsTouch();
  const navigate = useNavigate();
  const refresh = useRefreshPages();
  const { page, children } = node;

  async function addChild() {
    const res = await api<{ page: PageSummary }>("/pages", { method: "POST", body: { workspaceId, parentId: page.id, title: "" } });
    setOpen(true);
    await refresh();
    markNewPage(res.page.id);
    navigate(`/page/${res.page.id}`);
    offerUndo(t("undo.created", { title: pageTitle("") }), trashAgain(res.page.id), { leave: res.page.id });
  }

  async function rename(title: string) {
    setRenaming(false);
    if (title === page.title) return;
    await api(`/pages/${page.id}`, { method: "PATCH", body: { title } }).catch((err) => tell(err.message));
    await refresh();
  }

  // Since when the pointer rests on the middle of the row.
  const resting = useRef(0);
  /**
   * Where the drop would go. Into a page only once the pointer has rested on it: a short slip while clicking, or a page
   * let go while it is put in order, must not hide it in its neighbour (and go to the trash with it later).
   */
  function zoneFor(e: DragEvent<HTMLElement>): DropZone {
    const rect = e.currentTarget.getBoundingClientRect();
    const y = (e.clientY - rect.top) / rect.height;
    const middle = y >= 0.25 && y <= 0.75;
    if (!middle) resting.current = 0;
    else if (!resting.current) resting.current = performance.now();
    if (middle && (folder || performance.now() - resting.current >= REST_MS)) return "inside";
    return y < 0.5 ? "before" : "after";
  }

  async function onDrop(e: DragEvent<HTMLElement>) {
    e.preventDefault();
    // As it was shown.
    const zone = drop ?? zoneFor(e);
    resting.current = 0;
    setDrop(null);
    const draggedId = e.dataTransfer.getData(DRAG_TYPE);
    if (!draggedId) return;
    const many = readMany(e.dataTransfer.getData(DRAG_MANY_TYPE));
    // Not onto one of themselves, nor into their own subpages.
    const moved = (many ?? [draggedId]).filter((id) => id !== page.id && !isInside(all, page.id, id));
    if (!moved.length) return;
    // From another space's tree: asked first, since who can see it changes.
    const source = readDraggedSpace(e.dataTransfer);
    const crossing = !!source && source.workspaceId !== workspaceId;
    let body: { parentId: string | null; index?: number };
    if (zone === "inside") {
      body = { parentId: page.id };
      setOpen(true);
    } else {
      const siblings = all
        .filter((p) => p.parentId === page.parentId && !moved.includes(p.id))
        .sort((a, b) => a.position - b.position);
      const idx = siblings.findIndex((p) => p.id === page.id);
      body = { parentId: page.parentId, index: zone === "before" ? idx : idx + 1 };
    }
    if (crossing) {
      if (moved.length > 1) return tell(t("tree.moveManyOtherSpace"));
      setPending({ page: { id: moved[0]!, title: source.title, workspaceId: source.workspaceId }, to: workspaceId, ...body });
      return;
    }
    // Where they were, to put them back (in tree order, so each index holds as the others return).
    const places = moved.map((id) => ({ id, place: placeOf(all.find((p) => p.id === id) ?? { id, parentId: null, workspaceId }, all) }));
    let done = 0;
    // One after the other, in the order of the tree.
    for (const [i, id] of moved.entries()) {
      const at = body.index === undefined ? body : { ...body, index: body.index + i };
      const ok = await api(`/pages/${id}/move`, { method: "POST", body: at }).then(
        () => true,
        (err: Error) => (tell(err.message), false),
      );
      if (!ok) break;
      done++;
    }
    selection.clear();
    await refresh();
    if (done) {
      const back = places.slice(0, done).sort((a, b) => a.place.index - b.place.index);
      const title = pageTitle(all.find((p) => p.id === moved[0])?.title ?? "");
      offerUndo(done > 1 ? t("undo.movedMany", { count: done }) : t("undo.moved", { title }), async () => {
        for (const b of back) await moveBack(b.id, b.place)();
      });
    }
  }

  /** Ctrl/Cmd and a click: the page joins (or leaves) the selection; Shift and a click: the run up to it. A plain click ends it. */
  function pick(e: MouseEvent<HTMLElement>): boolean {
    if (!editable || !(e.metaKey || e.ctrlKey || e.shiftKey)) {
      selection.reset(page.id);
      return false;
    }
    if (e.shiftKey) selection.extend(page.id, e.currentTarget);
    else selection.toggle(page.id);
    return true;
  }

  const dropStyle =
    drop === "inside" || (selected && !drop) ? "bg-blue-100 dark:bg-blue-950" : drop === "before" ? "shadow-[inset_0_2px_0_#3b82f6]" : drop === "after" ? "shadow-[inset_0_-2px_0_#3b82f6]" : "";

  return (
    <li>
      <div
        className={`group flex items-center rounded-md pr-1 ${dropStyle}`}
        data-tree-page={page.id}
        // Shift and a click would also select the text of the rows in between.
        onMouseDown={(e) => {
          if (e.shiftKey) e.preventDefault();
        }}
        style={{ paddingLeft: depth * 12 }}
        draggable={editable && !touch}
        onDragStart={(e) => {
          e.dataTransfer.setData(DRAG_TYPE, page.id);
          // A selected page takes the others along (those inside a selected one go with it anyway).
          if (selected && selection.ids.size > 1) {
            const ids = all.filter((p) => selection.ids.has(p.id) && !all.some((a) => a.id !== p.id && selection.ids.has(a.id) && isInside(all, p.id, a.id)));
            e.dataTransfer.setData(DRAG_MANY_TYPE, JSON.stringify(ids.map((p) => p.id)));
          } else selection.clear();
          e.dataTransfer.setData(DRAG_SPACE_TYPE, JSON.stringify({ workspaceId: page.workspaceId, title: page.title }));
          e.dataTransfer.effectAllowed = "move";
          // Out of the window, the page opens in a window of its own (a page, not a folder).
          if (!page.folder) dragMayGoAway((at) => openWindow(`/page/${page.id}`, at));
        }}
        onDragEnd={(e) => dragEnded(e.nativeEvent)}
        onDragOver={(e) => {
          if (!editable || !e.dataTransfer.types.includes(DRAG_TYPE)) return;
          e.preventDefault();
          setDrop(zoneFor(e));
        }}
        onDragLeave={(e) => {
          if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
          resting.current = 0;
          setDrop(null);
        }}
        onDrop={onDrop}
        onContextMenu={(e) => {
          e.preventDefault();
          setMenu({ x: e.clientX, y: e.clientY });
        }}
      >
        <button
          className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-neutral-400 touch:h-8 touch:w-8 hover:bg-neutral-200 dark:hover:bg-neutral-800"
          onClick={() => setOpen(!open)}
          aria-label={open ? t("tree.collapse") : t("tree.expand")}
        >
          <ChevronRight size={14} className={`transition-transform duration-(--nt-dur-base) ease-(--nt-ease-out) ${open ? "rotate-90" : ""} ${children.length ? "" : "opacity-30"}`} />
        </button>
        {renaming ? (
          <input
            autoFocus
            defaultValue={page.title}
            aria-label={t("common.rename")}
            className="min-w-0 flex-1 rounded border border-blue-500 bg-white px-1 py-0.5 text-sm outline-none dark:bg-neutral-900"
            onFocus={(e) => e.currentTarget.select()}
            onBlur={(e) => void rename(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") e.currentTarget.blur();
              if (e.key === "Escape") setRenaming(false);
            }}
          />
        ) : folder ? (
          // A folder opens and closes; it isn't a page to read.
          <button
            type="button"
            className="flex min-w-0 flex-1 items-center gap-1.5 rounded px-1 py-1 text-left text-sm touch:py-2 hover:bg-neutral-200/50 dark:hover:bg-neutral-800/60"
            onClick={(e) => (pick(e) ? undefined : setOpen(!open))}
            aria-expanded={open}
            data-folder
          >
            <span className="w-4 shrink-0 text-center text-neutral-500">
              {page.icon ? <PageGlyph icon={page.icon} kind={page.kind} /> : open ? <FolderOpen size={14} /> : <Folder size={14} />}
            </span>
            <span className="truncate">{pageTitle(page.title)}</span>
          </button>
        ) : (
        <NavLink
          to={`/page/${page.id}`}
          onClick={(e) => {
            if (pick(e)) e.preventDefault();
          }}
          // The row is what is dragged (as a tab is): WebKit drags a link as a link, without what the row puts in its drag.
          draggable={false}
          className={({ isActive }) =>
            `flex min-w-0 flex-1 items-center gap-1.5 rounded px-1 py-1 text-sm touch:py-2 ${isActive ? "bg-neutral-200/80 font-medium dark:bg-neutral-800" : "hover:bg-neutral-200/50 dark:hover:bg-neutral-800/60"}`
          }
        >
          <span className="w-4 shrink-0 text-center">
            <PageGlyph icon={page.icon} kind={page.kind} />
          </span>
          <span className="truncate">{pageTitle(page.title)}</span>
        </NavLink>
        )}
        <span className={`shrink-0 items-center group-hover:flex touch:flex ${menu ? "flex" : "hidden"}`}>
          <button
            className="rounded p-1 text-neutral-500 hover:bg-neutral-200 dark:hover:bg-neutral-800"
            onClick={(e) => setMenu(e.currentTarget)}
            title={t("page.options")}
            aria-label={t("page.options")}
            aria-haspopup="menu"
          >
            <MoreHorizontal size={14} />
          </button>
          {editable && !hasNoText(page.kind) && (
            <button className="rounded p-1 text-neutral-500 hover:bg-neutral-200 dark:hover:bg-neutral-800" onClick={addChild} title={t("tree.addSubpage")}>
              <Plus size={14} />
            </button>
          )}
        </span>
      </div>
      {pending && <PendingSpaceMoveDialog move={pending} onClose={() => setPending(null)} />}
      {menu && <PageMenu page={page} all={all} anchor={menu} editable={editable} onClose={() => setMenu(null)} onRename={() => setRenaming(true)} onOpenChildren={() => setOpen(true)} />}
      {open && folder && children.length === 0 && (
        <p className="py-1 text-xs text-neutral-400" style={{ paddingLeft: depth * 12 + 32 }}>
          {t("tree.emptyFolder")}
        </p>
      )}
      {open && children.length > 0 && (
        <ul className="nt-unfold">
          {children.map((c) => (
            <PageTreeItem key={c.page.id} node={c} depth={depth + 1} workspaceId={workspaceId} editable={editable} all={all} nodes={[]} />
          ))}
        </ul>
      )}
    </li>
  );
}
