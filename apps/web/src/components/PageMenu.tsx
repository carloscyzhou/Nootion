import { useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useNavigate } from "react-router-dom";
import {
  AppWindow,
  Copy,
  CornerUpRight,
  Database,
  ExternalLink,
  FileCode2,
  FileText,
  FileUp,
  Folder,
  FolderPlus,
  Link2,
  Pencil,
  Star,
  Trash2,
  Waypoints,
  PanelRight,
} from "lucide-react";
import { localGraphPath, useLocalGraph } from "../lib/localGraph";
import { useTabs } from "../lib/tabs";
import { openInTab } from "./TabBar";
import { canSplit, openOther } from "../lib/split";
import { FileImportDialog } from "./FileImport";
import { t, type PageSummary } from "@nootion/shared";
import { api } from "../lib/api";
import { usePageActions } from "../lib/pageActions";
import { useRefreshPages, useWorkspacePages, useWorkspaces } from "../lib/queries";
import { workspaceName } from "../lib/labels";
import { pageTitle } from "../lib/tree";
import { Popover } from "../database/Popover";
import { Modal, Select } from "./ui";
import { canOrganise, moveToSpace, SpaceMoveConfirm } from "./SpaceMove";
import { pageIcon } from "../lib/icons";
import { tell } from "../lib/confirm";
import { markNewPage } from "../lib/newPage";
import { renameWhenShown } from "./PageTree";
import { confirmTrash, moveBack, offerUndo, placeOf, restore, trashAgain } from "../lib/undo";

/** Where a menu opens: under a button, or where the mouse was right-clicked. */
export type MenuAnchor = HTMLElement | { x: number; y: number };

export const toElement = (a: MenuAnchor): HTMLElement =>
  a instanceof HTMLElement ? a : ({ getBoundingClientRect: () => new DOMRect(a.x, a.y, 0, 0), contains: () => false } as unknown as HTMLElement);

function Item({ icon, children, onClick, danger }: { icon: ReactNode; children: ReactNode; onClick: () => void; danger?: boolean }) {
  return (
    <button
      type="button"
      role="menuitem"
      onClick={onClick}
      className={`flex w-full items-center gap-2 whitespace-nowrap rounded px-2 py-1.5 text-left hover:bg-neutral-100 dark:hover:bg-neutral-800 ${danger ? "text-red-600 dark:text-red-400" : ""}`}
    >
      <span className="flex w-4 shrink-0 justify-center text-neutral-500">{icon}</span>
      {children}
    </button>
  );
}

const Separator = () => <div className="my-1 h-px bg-neutral-200 dark:bg-neutral-800" />;

/**
 * The menu of a page of the sidebar (right click, or its "…" button): favorites, link, duplicate, rename, move,
 * trash, new tab.
 */
export function PageMenu({
  page,
  all,
  anchor,
  editable,
  onClose,
  onRename,
  onOpenChildren,
}: {
  page: PageSummary;
  /** Pages of the page's space, to choose where to move it. */
  all: PageSummary[];
  anchor: MenuAnchor;
  editable: boolean;
  onClose: () => void;
  onRename: () => void;
  /** Opens the page's row in the tree, to show what was just put inside it. */
  onOpenChildren?: () => void;
}) {
  const navigate = useNavigate();
  const refresh = useRefreshPages();
  const actions = usePageActions(page);
  const { starred } = actions;
  const [moving, setMoving] = useState(false);
  const [importing, setImporting] = useState(false);
  const element = useMemo(() => toElement(anchor), [anchor]);
  const tabs = useTabs().enabled;
  const localGraph = useLocalGraph().enabled;

  const run = (action: () => Promise<unknown> | void) => () => {
    onClose();
    void Promise.resolve(action()).catch((e: Error) => tell(e.message));
  };

  /** A folder inside this page (or folder), named at once in the tree. */
  async function addFolder() {
    const res = await api<{ page: PageSummary }>("/pages", {
      method: "POST",
      body: { workspaceId: page.workspaceId, parentId: page.id, title: t("tree.newFolder"), folder: true },
    });
    renameWhenShown(res.page.id);
    onOpenChildren?.();
    await refresh();
    offerUndo(t("undo.created", { title: res.page.title }), trashAgain(res.page.id));
  }

  async function addLatexProject() {
    const res = await api<{ page: PageSummary }>("/pages", {
      method: "POST",
      body: { workspaceId: page.workspaceId, parentId: page.id, title: "", kind: "latex" },
    });
    onOpenChildren?.();
    await refresh();
    markNewPage(res.page.id);
    navigate(`/page/${res.page.id}`);
    offerUndo(t("undo.created", { title: pageTitle("") }), trashAgain(res.page.id), { leave: res.page.id });
  }

  async function trash() {
    if (!(await confirmTrash(page, all))) return;
    await api(`/pages/${page.id}`, { method: "DELETE" });
    await refresh();
    if (location.pathname.startsWith(`/page/${page.id}`)) navigate("/");
    offerUndo(t(page.kind === "row" ? "undo.rowDeleted" : "undo.trashed", { title: pageTitle(page.title) }), restore(page.id));
  }

  // Out of the sidebar, whose drawer would hold a fixed dialog inside it.
  if (moving) return createPortal(<MoveDialog page={page} all={all} onClose={onClose} />, document.body);
  if (importing)
    return createPortal(<FileImportDialog workspaceId={page.workspaceId} parent={{ id: page.id, title: page.title }} onClose={onClose} />, document.body);
  return (
    <Popover anchor={element} onClose={onClose} width={260}>
      <div role="menu" aria-label={t("page.options")} data-page-menu>
        <Item icon={<Star size={15} className={starred ? "fill-amber-400 text-amber-400" : ""} />} onClick={run(actions.toggleFavorite)}>
          {starred ? t("favorites.remove") : t("favorites.add")}
        </Item>
        <Separator />
        <Item icon={<Link2 size={15} />} onClick={run(actions.copyLink)}>
          {t("page.copyLink")}
        </Item>
        {localGraph && (
          <Item icon={<Waypoints size={15} />} onClick={run(() => navigate(localGraphPath(page.id)))}>
            {t("graph.local")}
          </Item>
        )}
        {editable && (
          <>
            <Item icon={<Copy size={15} />} onClick={run(actions.duplicate)}>
              {t("page.duplicate")}
            </Item>
            <Item icon={<Pencil size={15} />} onClick={run(onRename)}>
              {t("common.rename")}
            </Item>
            <Item icon={<CornerUpRight size={15} />} onClick={() => setMoving(true)}>
              {t("page.moveTo")}
            </Item>
            {page.kind === "page" && (
              <Item icon={<FolderPlus size={15} />} onClick={run(addFolder)}>
                {t("tree.newFolder")}
              </Item>
            )}
            {page.kind === "page" && (
              <Item icon={<FileCode2 size={15} />} onClick={run(addLatexProject)}>
                {t("latex.newProject")}
              </Item>
            )}
            {page.kind === "page" && (
              <Item icon={<FileUp size={15} />} onClick={() => setImporting(true)}>
                {t("fileImport.menu")}
              </Item>
            )}
            <Item icon={<Trash2 size={15} />} onClick={run(trash)} danger>
              {t(page.kind === "row" ? "rowMenu.deleteRow" : "page.trash")}
            </Item>
          </>
        )}
        <Separator />
        {/* With the tab bar on, "new tab" is one of its tabs, and the browser's is a new window. */}
        {tabs && (
          <Item icon={<AppWindow size={15} />} onClick={run(() => openInTab(`/page/${page.id}`))}>
            {t("tabs.open")}
          </Item>
        )}
        {canSplit() && !page.folder && (
          <Item icon={<PanelRight size={15} />} onClick={run(() => openOther(`/page/${page.id}`))}>
            {t("split.openOther")}
          </Item>
        )}
        <Item icon={<ExternalLink size={15} />} onClick={run(actions.openInNewTab)}>
          {tabs ? t("page.openNewWindow") : t("page.openNewTab")}
        </Item>
      </div>
    </Popover>
  );
}

/**
 * Chooses where to move a page: a page of its space, or the top of it; or, for those who organise its space,
 * another space where they can add pages (asked to confirm, since who can see it changes).
 */
export function MoveDialog({ page, all, onClose }: { page: PageSummary; all: PageSummary[]; onClose: () => void }) {
  const refresh = useRefreshPages();
  const spaces = useWorkspaces().data ?? [];
  const from = spaces.find((w) => w.id === page.workspaceId);
  const targets = canOrganise(from) ? spaces.filter(canOrganise) : [];
  const [space, setSpace] = useState(page.workspaceId);
  const crossing = space !== page.workspaceId;
  const otherPages = useWorkspacePages(space);
  const [query, setQuery] = useState("");
  const [error, setError] = useState<string | null>(null);
  // Another space's parent waiting for the confirmation (null: its top level).
  const [confirming, setConfirming] = useState<{ parentId: string | null } | null>(null);
  const done = useRef(false);
  // Not into itself, its subpages, its current parent, or a database.
  const choices = useMemo(() => {
    const below = new Set([page.id]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const p of all) if (p.parentId && below.has(p.parentId) && !below.has(p.id)) (below.add(p.id), (grew = true));
    }
    const q = query.trim().toLocaleLowerCase();
    const pagesThere = crossing ? (otherPages.data ?? []) : all;
    return pagesThere
      .filter((p) => !below.has(p.id) && p.id !== page.parentId && p.kind === "page" && pageTitle(p.title).toLocaleLowerCase().includes(q))
      .slice(0, 50);
  }, [all, crossing, otherPages.data, page, query]);

  async function move(parentId: string | null) {
    if (crossing) return setConfirming({ parentId });
    try {
      const place = placeOf(page, all);
      await api(`/pages/${page.id}/move`, { method: "POST", body: { parentId } });
      await refresh();
      onClose();
      offerUndo(t("undo.moved", { title: pageTitle(page.title) }), moveBack(page.id, place));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  const target = spaces.find((w) => w.id === space);
  if (confirming && target) {
    return (
      <SpaceMoveConfirm
        title={page.title}
        from={from}
        to={target}
        onConfirm={async () => {
          await moveToSpace(page.id, space, confirming.parentId);
          done.current = true;
          await refresh();
        }}
        onClose={() => (done.current ? onClose() : setConfirming(null))}
      />
    );
  }

  const row = "flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-sm hover:bg-neutral-100 dark:hover:bg-neutral-800";
  return (
    <Modal title={t("page.moveTitle", { title: pageTitle(page.title) })} onClose={onClose}>
      {targets.length > 1 && (
        <label className="mb-2 flex items-center gap-2 text-sm">
          <span className="shrink-0 text-neutral-500">{t("page.moveSpace")}</span>
          <Select value={space} onChange={(e) => setSpace(e.target.value)} className="w-full" data-move-space>
            {targets.map((w) => (
              <option key={w.id} value={w.id}>
                {workspaceName(w)}
              </option>
            ))}
          </Select>
        </label>
      )}
      <input
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder={t("page.moveSearch")}
        aria-label={t("page.moveSearch")}
        className="mb-2 w-full rounded-md border border-neutral-300 bg-white px-3 py-2 text-sm outline-none focus:border-blue-500 dark:border-neutral-700 dark:bg-neutral-900"
      />
      <div className="max-h-72 overflow-y-auto" data-move-choices>
        {(page.parentId || crossing) && !query && (
          <button type="button" className={row} onClick={() => void move(null)}>
            <CornerUpRight size={14} className="shrink-0 text-neutral-400" /> {t("page.moveRoot")}
          </button>
        )}
        {choices.map((p) => (
          <button key={p.id} type="button" className={row} onClick={() => void move(p.id)}>
            <span className="w-4 shrink-0 text-center">
              {pageIcon(p.icon) ??
                (p.folder ? (
                  <Folder size={14} className="inline text-neutral-400" />
                ) : p.kind === "database" ? (
                  <Database size={14} className="inline text-neutral-400" />
                ) : (
                  <FileText size={14} className="inline text-neutral-400" />
                ))}
            </span>
            <span className="truncate">{pageTitle(p.title)}</span>
          </button>
        ))}
        {choices.length === 0 && !crossing && <p className="px-2 py-1.5 text-sm text-neutral-500">{t("page.moveNone")}</p>}
      </div>
      {error && <p className="mt-2 text-sm text-red-600 dark:text-red-400">{error}</p>}
    </Modal>
  );
}
