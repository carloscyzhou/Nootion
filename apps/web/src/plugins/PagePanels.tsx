import { useMemo, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, useSyncExternalStore } from "react";
import { useEditorState, type Editor } from "@tiptap/react";
import type { JSONContent } from "@tiptap/core";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { useNavigate } from "react-router-dom";
import { t } from "@nootion/shared";
import { usePlugins, OPEN_PAGE_PANEL, pagePanels, type InsertTarget, type OpenPagePanel, type PagePanelContext, type PagePanelRequest } from "./registry";
import { changesOf, diffBlocks, forgetUndone, keepChange, showChanges } from "../editor/reviewChanges";
import { IN_SPLIT, useSplit } from "../lib/split";
import { blockEnd, blocksOf, inlineIfOne, insertIntoPage, replacePage, selectedText } from "../editor/selectionPanel";

const WIDTH_KEY = "nootion-page-panel-width";
/** A title a view shows in place of the page's own (its translation…), read by the page (PagePage.tsx). */
let viewTitle: string | null = null;
const titleWatchers = new Set<() => void>();
const setViewTitle = (title: string | null) => {
  if (viewTitle === title) return;
  viewTitle = title;
  titleWatchers.forEach((w) => w());
};
export function useViewTitle(): string | null {
  return useSyncExternalStore(
    (w) => (titleWatchers.add(w), () => void titleWatchers.delete(w)),
    () => viewTitle,
  );
}
/** The panel open, kept from page to page (the chat follows the person around). */
let openPanel: string | null = null;
/**
 * The pages on screen that can show it, the front one last (a row opened beside its database): only that one does, so
 * that the panel is about what the person looks at, and is never there twice.
 */
let hosts: symbol[] = [];
/** Until when it was last drawn (by any page): passing from one page to another, it stays put instead of coming in again. */
let drawnUntil = 0;
const panelWatchers = new Set<() => void>();
const watchPanels = (w: () => void) => (panelWatchers.add(w), () => void panelWatchers.delete(w));
const setPanels = (next: { open?: string | null; hosts?: symbol[] }) => {
  if (next.open !== undefined) openPanel = next.open;
  if (next.hosts) hosts = next.hosts;
  panelWatchers.forEach((w) => w());
};
/** The view open on each page (a translation, which goes on meanwhile), shown again on coming back to it. */
const viewOf = new Map<string, { id: string; request: PagePanelRequest }>();
/** A passage to show once the page asked for is open (a quote's link in a panel). */
let pendingReveal: string | null = null;
/**
 * The assistant's changes not yet kept or undone, by page: the page as it was before them, to show them again on
 * coming back to the page (the editor of another page doesn't keep them).
 * shortcut: kept in this window only, until reloaded; on the server if reviews must follow to other devices.
 */
const reviewOf = new Map<string, JSONContent[]>();

/** Text as the page shows it: without the Markdown marks a model copies along (**, `, |, "# ", "- "…), one space apart. */
const plain = (text: string) =>
  text
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[*_`~|]+/g, " ")
    .replace(/^\s*(#{1,6}|>|[-+]|\d+\.)\s+/, "")
    .replace(/\s+/g, " ")
    .trim();

/** Where the page holds `text` (its first line, at most 60 characters), or null. */
function findText(editor: Editor, text: string): { from: number; to: number } | null {
  const line = text.split("\n")[0]!.trim().replace(/…$/, "");
  const bare = plain(line);
  // The whole line first; then its beginning, or its longest pieces between mentions, links, punctuation… (the text
  // may have changed a little since, or not be written the same way: a model's words with Markdown marks).
  const pieces = bare
    .split(/\s{2,}|\uFFFC|[，。、；：！？,.;:!?()（）「」“”"'【】]/)
    .map((p) => p.trim())
    .filter((p) => p.length >= 4)
    .sort((a, b) => b.length - a.length)
    .slice(0, 4)
    .map((p) => p.slice(0, 40));
  const needles = [...new Set([line.slice(0, 60), bare.slice(0, 60), line.slice(0, 20), bare.slice(0, 20), ...pieces])].filter((n) => n.length >= 2);
  for (const needle of needles) {
    let found: { from: number; to: number } | null = null;
    editor.state.doc.descendants((node, pos) => {
      if (found) return false;
      if (!node.isTextblock) return true;
      const at = node.textContent.indexOf(needle);
      if (at >= 0) found = { from: pos + 1 + at, to: pos + 1 + at + needle.length };
      return false;
    });
    if (found) return found;
  }
  return null;
}

/** Selects the first passage of the page holding `text`, and shows it. */
function revealText(editor: Editor, text: string): boolean {
  const found = findText(editor, text);
  if (found) editor.chain().focus().setTextSelection(found).scrollIntoView().run();
  return !!found;
}
/** Never narrower than a chat needs, never more than 70 % of the window. */
const clampWidth = (w: number) => Math.round(Math.max(320, Math.min(w, window.innerWidth * 0.7)));

/**
 * Round buttons at the bottom right of a page, one per plugin page panel (the AI assistant's chat…), and the panel
 * the open one shows beside the page: a column the page makes room for on wide screens (its width dragged at its
 * edge), a sheet over the page on phones. A plugin's view of the page (a translation…) is drawn here too, above the
 * page's content, which `onView` hides while the view asks for it. A database has no text of its own (`editor` null).
 */
export function PagePanels({
  editor,
  pageId,
  title,
  canEdit,
  touch,
  ready,
  onView,
}: {
  editor: Editor | null;
  pageId: string;
  title: string;
  canEdit: boolean;
  touch: boolean;
  /** Whether the page's content is there (not still coming from the server). */
  ready: boolean;
  onView: (shown: boolean) => void;
}) {
  // Drawn again once the plugins are loaded (a database shows without waiting for them).
  usePlugins();
  const [host] = useState(() => Symbol("page"));
  useEffect(() => {
    setPanels({ hosts: [...hosts, host] });
    return () => setPanels({ hosts: hosts.filter((h) => h !== host) });
  }, [host]);
  const front = useSyncExternalStore(watchPanels, () => hosts.at(-1) === host);
  const opened = useSyncExternalStore(watchPanels, () => openPanel);
  const open = front ? opened : null;
  const setOpen = (id: string | null) => setPanels({ open: id });
  const navigate = useNavigate();
  // On a phone, the editing bar takes the bottom of the screen while typing: the buttons step aside.
  const typing = useEditorState({ editor, selector: ({ editor: e }) => !!e?.isFocused });
  const hidden = touch && canEdit && typing;
  const [request, setRequest] = useState<PagePanelRequest | null>(null);
  const [view, setView] = useState<{ id: string; request: PagePanelRequest } | null>(() => viewOf.get(pageId) ?? null);
  const pageRef = useRef(pageId);
  // The view says when the page itself is shown (its original, while it isn't working…).
  const [pageShown, setPageShown] = useState(true);
  // The passage a request quoted, following the page's edits (null once it is deleted).
  const quote = useRef<{ from: number; to: number } | null>(null);
  useEffect(() => {
    const follow = ({
      transaction: tr,
    }: {
      transaction: { docChanged: boolean; mapping: { mapResult: (p: number, a: number) => { pos: number; deleted: boolean } } };
    }) => {
      if (!quote.current || !tr.docChanged) return;
      const from = tr.mapping.mapResult(quote.current.from, 1);
      const to = tr.mapping.mapResult(quote.current.to, -1);
      quote.current = from.deleted && to.deleted ? null : { from: from.pos, to: Math.max(from.pos, to.pos) };
    };
    editor?.on("transaction", follow);
    return () => void editor?.off("transaction", follow);
  }, [editor]);
  // Another page: its own view if it had one, and the request of the panel is done (the panel itself stays open).
  useEffect(() => {
    pageRef.current = pageId;
    setRequest(null);
    setView(viewOf.get(pageId) ?? null);
    quote.current = null;
  }, [pageId]);
  // No view, no title of its own.
  useEffect(() => {
    if (!view) setViewTitle(null);
  }, [view]);
  useEffect(() => () => setViewTitle(null), []);
  useEffect(() => onView(!!view && !pageShown), [view, pageShown, onView]);
  // A passage asked for from another page: shown once this page's content is there.
  useEffect(() => {
    if (!pendingReveal || !editor) return;
    const tryNow = () => {
      const text = pendingReveal;
      if (!text || !findText(editor, text)) return;
      stop();
      // Not while the page's content is being put in (this runs during its transactions).
      setTimeout(() => !editor.isDestroyed && revealText(editor, text));
    };
    const detach = () => {
      editor.off("transaction", tryNow);
      clearTimeout(timer);
    };
    const stop = () => {
      pendingReveal = null;
      detach();
    };
    const timer = setTimeout(stop, 10_000);
    editor.on("transaction", tryNow);
    tryNow();
    return detach;
  }, [editor]);
  // The assistant's changes still to review on this page, shown again on coming back to it; forgotten once each is kept
  // or undone.
  const reviewing = useRef(false);
  useEffect(() => {
    reviewing.current = false;
    if (!ready || !editor || editor.isDestroyed) return;
    const before = reviewOf.get(pageId);
    if (before && !changesOf(editor.state).length && !showChanges(editor, before).length) reviewOf.delete(pageId);
    reviewing.current = true;
  }, [ready, pageId, editor]);
  useEffect(() => {
    if (!editor) return;
    const done = () => {
      if (reviewing.current && reviewOf.has(pageRef.current) && !changesOf(editor.state).length) reviewOf.delete(pageRef.current);
    };
    editor.on("transaction", done);
    return () => void editor.off("transaction", done);
  }, [editor]);
  // An entry of the page's "…" menu, or a plugin, opens a panel (or a view) for something.
  useEffect(() => {
    let n = 0;
    const onOpen = (e: Event) => {
      if (hosts.at(-1) !== host) return;
      const { id, action, data, quote: quoted, view: asView } = (e as CustomEvent<OpenPagePanel>).detail;
      const { from, to } = editor?.state.selection ?? { from: 0, to: 0 };
      quote.current = quoted && to > from ? { from, to } : null;
      const next: PagePanelRequest = { action, n: ++n, data, ...(editor && quote.current ? { quote: selectedText(editor) } : {}) };
      // The selection's menus go away; the passage is the panel's quote now.
      if (quote.current) editor?.commands.setTextSelection(to);
      if (asView) {
        const opened = { id, request: next };
        viewOf.set(pageRef.current, opened);
        setView(opened);
        setPageShown(true);
        return;
      }
      setOpen(id);
      setRequest(next);
    };
    window.addEventListener(OPEN_PAGE_PANEL, onOpen);
    return () => window.removeEventListener(OPEN_PAGE_PANEL, onOpen);
  }, [editor, host]);
  const panels = pagePanels();
  const current = panels.find((p) => p.id === open);
  const viewPanel = view ? panels.find((p) => p.id === view.id)?.panel : undefined;

  // On phones the panel fills the screen above the keyboard (which 100dvh doesn't leave out on iOS).
  const [viewport, setViewport] = useState<{ h: number; top: number } | null>(null);
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv || !open) return;
    const fit = () => setViewport({ h: vv.height, top: vv.offsetTop });
    fit();
    vv.addEventListener("resize", fit);
    vv.addEventListener("scroll", fit);
    return () => {
      vv.removeEventListener("resize", fit);
      vv.removeEventListener("scroll", fit);
    };
  }, [open]);

  // Docked beside the page on wide screens: the page gives it its width (--nt-page-panel, SidebarLayout.tsx).
  const [width, setWidth] = useState(() => clampWidth(Number(localStorage.getItem(WIDTH_KEY)) || 420));
  const drag = useRef<{ x: number; w: number } | null>(null);
  const docked = !!current;
  const comesIn = useMemo(() => docked && performance.now() > drawnUntil + 400, [docked]);
  useEffect(() => {
    if (!docked) return;
    drawnUntil = Infinity;
    return () => void (drawnUntil = performance.now());
  }, [docked]);
  // Beside another half (split.ts), at most half of what this one has: the page stays readable.
  const split = useSplit();
  const [room, setRoom] = useState(Infinity);
  useEffect(() => {
    if (!docked || (split.src === null && !IN_SPLIT)) return setRoom(Infinity);
    const main = document.querySelector("main");
    if (!main) return;
    const fit = () => {
      const left = main.getBoundingClientRect().left;
      setRoom(Math.max(260, Math.round((window.innerWidth * (1 - split.width) - left) / 2)));
    };
    fit();
    const watch = new ResizeObserver(fit);
    watch.observe(main);
    return () => watch.disconnect();
  }, [docked, split]);
  const shownWidth = Math.min(width, room);
  useEffect(() => {
    if (!docked) return;
    document.documentElement.style.setProperty("--nt-page-panel", `${shownWidth}px`);
    return () => void document.documentElement.style.removeProperty("--nt-page-panel");
  }, [docked, shownWidth]);
  const onEdgeDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { x: e.clientX, w: width };
  };
  const onEdgeMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (drag.current) setWidth(clampWidth(drag.current.w + drag.current.x - e.clientX));
  };
  const onEdgeUp = () => {
    if (!drag.current) return;
    drag.current = null;
    localStorage.setItem(WIDTH_KEY, String(width));
  };

  if (!panels.length) return null;

  const insertAt = (content: string | JSONContent[], where: InsertTarget) => {
    if (!canEdit || !editor || editor.isDestroyed) return;
    const blocks = blocksOf(content);
    if (!blocks.length) return;
    const q = quote.current;
    // At the cursor itself (inside its line for a single paragraph); never placed yet: at the end of the page.
    const at = editor.state.selection.to;
    if (where === "cursor" && at > 1) return void editor.chain().focus().insertContentAt(at, inlineIfOne(blocks)).scrollIntoView().run();
    if (where === "cursor" || ((where === "replace" || where === "below") && !q)) return insertIntoPage(editor, blocks);
    const chain = editor.chain().focus();
    if (where === "end") chain.insertContentAt(editor.state.doc.content.size, blocks);
    else if (where === "replace") chain.insertContentAt(q!, inlineIfOne(blocks));
    else chain.insertContentAt(blockEnd(editor.state.doc, q!.to), blocks);
    chain.scrollIntoView().run();
  };
  const contextOf = (req: PagePanelRequest | null, close: () => void): PagePanelContext => ({
    pageId,
    title: () => title,
    hasText: !!editor,
    text: () => (editor ? editor.state.doc.textBetween(0, editor.state.doc.content.size, "\n\n", " ").trim() : ""),
    content: () => editor?.getJSON().content ?? [],
    ready: () => ready && !editor?.isDestroyed,
    selection: () => (editor ? selectedText(editor) : ""),
    where: () => (editor ? whereAt(editor) : ""),
    canEdit: canEdit && !!editor,
    insert: (content) => {
      if (canEdit && editor) insertIntoPage(editor, content);
    },
    replaceAll: (content) => {
      if (!canEdit || !editor) return;
      keepChange(editor);
      forgetUndone(editor);
      replacePage(editor, content);
    },
    reviewEdit: (content) => {
      if (!canEdit || !editor) return [];
      const before = editor.getJSON().content ?? [];
      // The same blocks (who edited them, and empty lines, aside): the page, its cursor and its focus are left as they are.
      try {
        const filled = (list: JSONContent[]) => list.filter((b) => !(b.type === "paragraph" && !b.content?.length));
        const next = blocksOf(content).map((b) => editor.schema.nodeFromJSON(b).toJSON() as JSONContent);
        if (!diffBlocks(filled(before), filled(next)).length) return [];
      } catch {
        // Not blocks of this page: put in as below.
      }
      keepChange(editor);
      replacePage(editor, content);
      const changes = showChanges(editor, before);
      if (changes.length) reviewOf.set(pageId, before);
      return changes;
    },
    close,
    request: req,
    showPage: setPageShown,
    showTitle: setViewTitle,
    reveal: (id, text) => {
      if (id === pageId) return !text || (!!editor && revealText(editor, text));
      pendingReveal = text ?? null;
      navigate(`/page/${id}`);
      return true;
    },
    quote: () => (editor && quote.current ? editor.state.doc.textBetween(quote.current.from, quote.current.to, "\n\n", " ").trim() || null : null),
    insertAt,
  });
  const ctx = current ? contextOf(request, () => (setOpen(null), setRequest(null))) : null;

  return (
    <>
      {view && viewPanel?.renderView && (
        <div className="mb-4 print:hidden" data-page-view={view.request.action}>
          {viewPanel.renderView(contextOf(view.request, () => (viewOf.delete(pageId), setView(null), setPageShown(true))))}
        </div>
      )}
      {createPortal(<>
      {front && !current && !hidden && (
        <div data-peek-keep className="fixed right-5 bottom-5 z-40 md:right-[calc(1.25rem+var(--nt-split))] flex flex-col gap-2 pb-[env(safe-area-inset-bottom)] print:hidden">
          {panels.map(({ id, panel }) => (
            <button
              key={id}
              type="button"
              title={panel.label}
              aria-label={panel.label}
              data-page-panel={id}
              onClick={() => (setOpen(id), setRequest(null))}
              className="flex h-12 w-12 items-center justify-center rounded-full border border-neutral-200 bg-white text-xl shadow-lg transition hover:scale-105 hover:shadow-xl dark:border-neutral-700 dark:bg-neutral-800"
            >
              {panel.icon ?? "🧩"}
            </button>
          ))}
        </div>
      )}
      {current && ctx && (
        <aside
          role="complementary"
          data-peek-keep
          aria-label={current.panel.label}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.stopPropagation();
              setOpen(null);
            }
          }}
          style={{ "--panel-w": `${shownWidth}px`, "--vv-h": viewport ? `${viewport.h}px` : "100dvh", "--vv-top": `${viewport?.top ?? 0}px` } as React.CSSProperties}
          className={`${comesIn ? "nt-dialog " : ""}fixed z-40 flex flex-col border-neutral-200 bg-white max-md:inset-x-0 max-md:top-(--vv-top) max-md:h-(--vv-h) max-md:overflow-hidden max-md:pt-[env(safe-area-inset-top)] md:top-0 md:right-(--nt-split) md:bottom-0 md:w-(--panel-w) md:border-l dark:border-neutral-700 dark:bg-neutral-900 print:hidden`}
        >
          {/* The left edge: dragged, it resizes the panel (wide screens). */}
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label={t("panel.resize")}
            title={t("panel.resize")}
            onPointerDown={onEdgeDown}
            onPointerMove={onEdgeMove}
            onPointerUp={onEdgeUp}
            onPointerCancel={onEdgeUp}
            className="absolute top-0 bottom-0 -left-1.5 z-10 hidden w-3 cursor-col-resize hover:bg-blue-400/30 md:block"
          />
          {!current.panel.ownHeader && (
            <div className="flex items-center gap-2 border-b border-neutral-200 px-4 py-2.5 dark:border-neutral-800">
              <span className="flex text-lg">{current.panel.icon}</span>
              <span className="flex-1 truncate font-semibold">{current.panel.label}</span>
              <button
                type="button"
                aria-label={t("common.close")}
                title={t("common.close")}
                onClick={() => setOpen(null)}
                className="rounded p-1 text-neutral-500 hover:bg-neutral-200 dark:hover:bg-neutral-800"
              >
                <X size={18} />
              </button>
            </div>
          )}
          <div className="min-h-0 flex-1">{current.panel.render(ctx)}</div>
        </aside>
      )}
      </>, document.body)}
    </>
  );
}

/** The block holding the cursor when it was put in the page, else the first one on screen, as plain text. */
function whereAt(editor: Editor): string {
  if (editor.isDestroyed) return "";
  const { doc, selection } = editor.state;
  const textOf = (pos: number) => {
    const node = doc.nodeAt(pos);
    return node ? node.textBetween(0, node.content.size, "\n", " ").trim().slice(0, 600) : "";
  };
  if (selection.from > 1 && selection.$from.depth >= 1) {
    const text = textOf(selection.$from.before(1));
    if (text) return text;
  }
  // Below the page's bar at the top.
  const top = 80;
  let found = "";
  doc.forEach((_node, offset) => {
    if (found) return;
    const dom = editor.view.nodeDOM(offset);
    if (dom instanceof HTMLElement && dom.getBoundingClientRect().bottom > top) found = textOf(offset);
  });
  return found;
}
