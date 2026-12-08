import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { useEditorState, type Editor } from "@tiptap/react";
import type { JSONContent } from "@tiptap/core";
import { X } from "lucide-react";
import { t } from "@nootion/shared";
import { OPEN_PAGE_PANEL, pagePanels, type InsertTarget, type OpenPagePanel, type PagePanelContext, type PagePanelRequest } from "./registry";
import { blockEnd, blocksOf, inlineIfOne, insertIntoPage, replacePage, selectedText } from "../editor/selectionPanel";

const WIDTH_KEY = "nootion-page-panel-width";
/** Never narrower than a chat needs, never more than 70 % of the window. */
const clampWidth = (w: number) => Math.round(Math.max(320, Math.min(w, window.innerWidth * 0.7)));

/**
 * Round buttons at the bottom right of a page, one per plugin page panel (the AI assistant's chat…), and the panel
 * the open one shows beside the page: a column the page makes room for on wide screens (its width dragged at its
 * edge), a sheet over the page on phones. A plugin's view of the page (a translation…) is drawn here too, in place of
 * the page's content, which `onView` hides meanwhile.
 */
export function PagePanels({
  editor,
  pageId,
  title,
  canEdit,
  touch,
  onView,
}: {
  editor: Editor;
  pageId: string;
  title: string;
  canEdit: boolean;
  touch: boolean;
  onView: (shown: boolean) => void;
}) {
  const [open, setOpen] = useState<string | null>(null);
  // On a phone, the editing bar takes the bottom of the screen while typing: the buttons step aside.
  const typing = useEditorState({ editor, selector: ({ editor: e }) => e.isFocused });
  const hidden = touch && canEdit && typing;
  const [request, setRequest] = useState<PagePanelRequest | null>(null);
  const [view, setView] = useState<{ id: string; label: string; icon?: string; request: PagePanelRequest } | null>(null);
  const [original, setOriginal] = useState(false);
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
    editor.on("transaction", follow);
    return () => void editor.off("transaction", follow);
  }, [editor]);
  // Another page: the panel and the view close (what they said was about the page left).
  useEffect(() => {
    setOpen(null);
    setRequest(null);
    setView(null);
    quote.current = null;
  }, [pageId]);
  useEffect(() => onView(!!view && !original), [view, original, onView]);
  // An entry of the page's "…" menu, or a plugin, opens a panel (or a view) for something.
  useEffect(() => {
    let n = 0;
    const onOpen = (e: Event) => {
      const { id, action, data, quote: quoted, view: asView } = (e as CustomEvent<OpenPagePanel>).detail;
      const { from, to } = editor.state.selection;
      quote.current = quoted && to > from ? { from, to } : null;
      const next: PagePanelRequest = { action, n: ++n, data, ...(quote.current ? { quote: selectedText(editor) } : {}) };
      // The selection's menus go away; the passage is the panel's quote now.
      if (quote.current) editor.commands.setTextSelection(to);
      if (asView) {
        const entry = pagePanels()
          .find((p) => p.id === id)
          ?.panel.menu?.find((m) => m.action === action);
        setView({ id, label: entry?.label ?? action, icon: entry?.icon, request: next });
        setOriginal(false);
        return;
      }
      setOpen(id);
      setRequest(next);
    };
    window.addEventListener(OPEN_PAGE_PANEL, onOpen);
    return () => window.removeEventListener(OPEN_PAGE_PANEL, onOpen);
  }, [editor]);
  const panels = pagePanels();
  const current = panels.find((p) => p.id === open);
  const viewPanel = view ? panels.find((p) => p.id === view.id)?.panel : undefined;

  // Docked beside the page on wide screens: the page gives it its width (--nt-page-panel, SidebarLayout.tsx).
  const [width, setWidth] = useState(() => clampWidth(Number(localStorage.getItem(WIDTH_KEY)) || 420));
  const drag = useRef<{ x: number; w: number } | null>(null);
  const docked = !!current;
  useEffect(() => {
    if (!docked) return;
    document.documentElement.style.setProperty("--nt-page-panel", `${width}px`);
    return () => void document.documentElement.style.removeProperty("--nt-page-panel");
  }, [docked, width]);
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
    if (!canEdit || editor.isDestroyed) return;
    const blocks = blocksOf(content);
    if (!blocks.length) return;
    const q = quote.current;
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
    text: () => editor.state.doc.textBetween(0, editor.state.doc.content.size, "\n\n", " ").trim(),
    content: () => editor.getJSON().content ?? [],
    selection: () => selectedText(editor),
    canEdit,
    insert: (content) => {
      if (canEdit) insertIntoPage(editor, content);
    },
    replaceAll: (content) => {
      if (canEdit) replacePage(editor, content);
    },
    close,
    request: req,
    quote: () => (quote.current ? editor.state.doc.textBetween(quote.current.from, quote.current.to, "\n\n", " ").trim() || null : null),
    insertAt,
  });
  const ctx = current ? contextOf(request, () => (setOpen(null), setRequest(null))) : null;

  return (
    <>
      {view && viewPanel?.renderView && (
        <div className="mb-4 print:hidden" data-page-view={view.request.action}>
          <div className="sticky top-0 z-10 mb-3 flex items-center gap-2 rounded-lg border border-neutral-200 bg-neutral-50/95 px-3 py-1.5 text-sm backdrop-blur dark:border-neutral-800 dark:bg-neutral-900/95">
            <span className="min-w-0 flex-1 truncate text-neutral-600 dark:text-neutral-300">
              {view.icon ?? viewPanel.icon} {view.label}
            </span>
            <button
              type="button"
              onClick={() => setOriginal((o) => !o)}
              aria-pressed={original}
              className="rounded px-2 py-0.5 text-blue-600 hover:bg-neutral-200 dark:text-blue-400 dark:hover:bg-neutral-800"
            >
              {original ? t("pageView.showView") : t("pageView.showOriginal")}
            </button>
            <button
              type="button"
              aria-label={t("common.close")}
              title={t("common.close")}
              onClick={() => setView(null)}
              className="rounded p-1 text-neutral-500 hover:bg-neutral-200 dark:hover:bg-neutral-800"
            >
              <X size={15} />
            </button>
          </div>
          {/* Kept while the page is shown, so that coming back to it is immediate. */}
          <div hidden={original}>{viewPanel.renderView(contextOf(view.request, () => setView(null)))}</div>
        </div>
      )}
      {!current && !hidden && (
        <div className="fixed right-5 bottom-5 z-30 flex flex-col gap-2 pb-[env(safe-area-inset-bottom)] print:hidden">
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
          aria-label={current.panel.label}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.stopPropagation();
              setOpen(null);
            }
          }}
          style={{ "--panel-w": `${width}px` } as React.CSSProperties}
          className="nt-dialog fixed z-40 flex flex-col border-neutral-200 bg-white max-md:inset-x-0 max-md:bottom-0 max-md:h-[85dvh] max-md:overflow-hidden max-md:rounded-t-2xl max-md:border-t max-md:shadow-2xl md:top-0 md:right-0 md:bottom-0 md:w-(--panel-w) md:border-l dark:border-neutral-700 dark:bg-neutral-900 print:hidden"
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
              <span className="text-lg">{current.panel.icon}</span>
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
    </>
  );
}
