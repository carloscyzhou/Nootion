import { useEffect, useSyncExternalStore } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { t, type PageSummary } from "@nootion/shared";
import { api } from "./api";
import { ask, tell } from "./confirm";
import { pageTitle } from "./tree";
import { useRefreshPages } from "./queries";

/* Page operations (move, trash, create) can be taken back for a few seconds: a bar at the bottom with "Undo",
   and Ctrl/Cmd+Z while no text field or editor has the focus (there, Ctrl+Z undoes typing). */

type Offer = { message: string; undo: () => Promise<unknown>; id: number; leave?: string };
let current: Offer | null = null;
let timer: number | undefined;
let nextId = 1;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());
const UNDO_MS = 8000;

function clear() {
  window.clearTimeout(timer);
  current = null;
  emit();
}

/** Shows "message · Undo"; `undo` runs if it's taken up before the bar goes. */
export function offerUndo(message: string, undo: () => Promise<unknown>, opts: { leave?: string } = {}) {
  window.clearTimeout(timer);
  current = { message, undo, id: nextId++, leave: opts.leave };
  timer = window.setTimeout(clear, UNDO_MS);
  emit();
}

/** Where a page is now among its siblings, to put it back there after a move. */
export function placeOf(page: Pick<PageSummary, "id" | "parentId" | "workspaceId">, all: PageSummary[]) {
  const siblings = all.filter((p) => p.parentId === page.parentId && p.id !== page.id).sort((a, b) => a.position - b.position);
  const before = all.find((p) => p.id === page.id);
  const index = before ? siblings.filter((p) => p.position < before.position).length : siblings.length;
  return { workspaceId: page.workspaceId, parentId: page.parentId, index };
}

/** Undo for a move: back to where it was (`placeOf`, taken before the move). */
export const moveBack = (pageId: string, place: ReturnType<typeof placeOf>) => () => api(`/pages/${pageId}/move`, { method: "POST", body: place });
/** Undo for the trash: out of it again. */
export const restore = (pageId: string) => () => api(`/pages/${pageId}/restore`, { method: "POST", body: {} });
/** Asks before the trash takes subpages along, naming them; a page alone goes at once (it can be undone). */
export async function confirmTrash(page: Pick<PageSummary, "id" | "title">, all: PageSummary[]): Promise<boolean> {
  const inside: PageSummary[] = [];
  const add = (id: string) => {
    for (const p of all) if (p.parentId === id && p.id !== page.id && !inside.includes(p)) (inside.push(p), add(p.id));
  };
  add(page.id);
  if (!inside.length) return true;
  const names = inside.slice(0, 8).map((p) => `• ${pageTitle(p.title)}`);
  if (inside.length > names.length) names.push("…");
  return ask(`${t("page.trashSubpages", { title: pageTitle(page.title), count: inside.length })}\n\n${names.join("\n")}`);
}

/** Undo for a new page: to the trash (from where it can still come back). */
export const trashAgain = (pageId: string) => () => api(`/pages/${pageId}`, { method: "DELETE" });

const editable = (el: Element | null) =>
  !!el && (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement || (el as HTMLElement).isContentEditable);

const emptyField = (el: Element | null) =>
  el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement ? el.value === "" : !(el?.textContent ?? "").trim();

export function UndoHost() {
  const offer = useSyncExternalStore(
    (l) => (listeners.add(l), () => void listeners.delete(l)),
    () => current,
  );
  const refresh = useRefreshPages();
  const navigate = useNavigate();
  const location = useLocation();

  async function run(o: Offer) {
    if (current?.id !== o.id) return;
    clear();
    try {
      await o.undo();
    } catch (e) {
      tell(e instanceof Error ? e.message : String(e));
    }
    await refresh();
    // A page made and then taken back: not left open on it.
    if (o.leave && location.pathname.startsWith(`/page/${o.leave}`)) navigate("/");
  }

  useEffect(() => {
    if (!offer) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key.toLowerCase() !== "z" || !(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey) return;
      const el = document.activeElement;
      // In a field Ctrl+Z undoes typing; on a page just made, once its fields are empty again it takes the page back.
      if (editable(el) && !(offer.leave && location.pathname.startsWith(`/page/${offer.leave}`) && emptyField(el))) return;
      e.preventDefault();
      e.stopPropagation();
      void run(offer);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  });

  if (!offer) return null;
  return (
    <div
      role="status"
      data-undo-bar
      className="fixed bottom-4 left-1/2 z-[60] flex -translate-x-1/2 items-center gap-3 rounded-lg bg-neutral-900 px-4 py-2 text-sm text-white shadow-lg dark:bg-neutral-100 dark:text-neutral-900"
    >
      <span>{offer.message}</span>
      <button type="button" className="font-semibold text-blue-300 hover:underline dark:text-blue-700" onClick={() => void run(offer)}>
        {t("undo.action")}
      </button>
      <button type="button" className="text-neutral-400 hover:text-white dark:hover:text-neutral-900" onClick={clear} aria-label={t("common.close")}>
        ×
      </button>
    </div>
  );
}
