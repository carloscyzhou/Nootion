import { useEffect, useRef, useState } from "react";
import type { LatexPdfPlace, PdfHighlight } from "@nootion/shared";
import { HIGHLIGHT_FILL } from "./open";
import { loadPdfJs, type PDFDocumentProxy } from "./pdfjs";

type PageProxy = Awaited<ReturnType<PDFDocumentProxy["getPage"]>>;

/**
 * One page of a PDF at a given width: drawn on a canvas once it comes near the screen, with its text laid over it
 * (invisible, to select and copy) and its highlights.
 */
export function PdfPage({
  doc,
  number,
  width,
  highlights = [],
  activeHighlight,
  onHighlight,
  syncPlaces = [],
  onDoubleClickPage,
  text = true,
  eager = false,
}: {
  doc: PDFDocumentProxy;
  number: number;
  /** Width on screen, in CSS pixels. */
  width: number;
  highlights?: PdfHighlight[];
  activeHighlight?: string | null;
  onHighlight?: (h: PdfHighlight, el: HTMLElement) => void;
  /** Temporary SyncTeX forward-jump highlight boxes on this page (PDF points from top-left). */
  syncPlaces?: LatexPdfPlace[];
  /** Double-click coordinates in PDF points (1/72 in) from the top-left corner of the page. */
  onDoubleClickPage?: (page: number, xPt: number, yPt: number) => void;
  /** With its text, to select. */
  text?: boolean;
  /** Drawn at once, not when scrolled to. */
  eager?: boolean;
}) {
  const box = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const textBox = useRef<HTMLDivElement>(null);
  const [page, setPage] = useState<PageProxy | null>(null);
  const [visible, setVisible] = useState(eager);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let live = true;
    doc.getPage(number).then(
      (p) => live && setPage(p),
      () => live && setFailed(true),
    );
    return () => {
      live = false;
    };
  }, [doc, number]);

  useEffect(() => {
    if (eager || visible || !box.current) return;
    const io = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && setVisible(true), { rootMargin: "600px 0px" });
    io.observe(box.current);
    return () => io.disconnect();
  }, [eager, visible]);

  const base = page?.getViewport({ scale: 1 });
  const scale = base ? width / base.width : 1;
  const height = base ? base.height * scale : width * 1.294;

  // The page itself, sharp on high-density screens.
  useEffect(() => {
    if (!page || !visible || !canvas.current) return;
    const viewport = page.getViewport({ scale });
    const ratio = Math.min(window.devicePixelRatio || 1, 3);
    const c = canvas.current;
    c.width = Math.floor(viewport.width * ratio);
    c.height = Math.floor(viewport.height * ratio);
    const task = page.render({ canvas: c, viewport, transform: ratio !== 1 ? [ratio, 0, 0, ratio, 0, 0] : undefined });
    task.promise.catch(() => {});
    return () => task.cancel();
  }, [page, visible, scale]);

  // Its text, where the words are on the page, to select.
  useEffect(() => {
    const el = textBox.current;
    if (!page || !visible || !text || !el) return;
    let layer: { cancel(): void } | null = null;
    let live = true;
    void loadPdfJs().then((lib) => {
      if (!live) return;
      el.replaceChildren();
      const tl = new lib.TextLayer({ textContentSource: page.streamTextContent(), container: el, viewport: page.getViewport({ scale }) });
      layer = tl;
      tl.render().catch(() => {});
    });
    return () => {
      live = false;
      layer?.cancel();
    };
  }, [page, visible, text, scale]);

  return (
    <div
      ref={box}
      className="nt-pdf-page relative mx-auto bg-white shadow-sm ring-1 ring-black/10"
      style={{ width, height, ["--total-scale-factor" as string]: scale }}
      data-pdf-page={number}
      data-pdf-scale={scale}
      onDoubleClick={(e) => {
        if (!onDoubleClickPage || !box.current || !scale) return;
        const rect = box.current.getBoundingClientRect();
        const xPt = (e.clientX - rect.left) / scale;
        const yPt = (e.clientY - rect.top) / scale;
        onDoubleClickPage(number, Number(xPt.toFixed(2)), Number(yPt.toFixed(2)));
      }}
    >
      {failed ? null : <canvas ref={canvas} className="absolute inset-0 h-full w-full" aria-hidden />}
      {text && <div ref={textBox} className="textLayer nt-pdf-text" />}
      <div className="pointer-events-none absolute inset-0 z-[3]" aria-hidden={!onHighlight}>
        {highlights.map((h) =>
          h.rects.map((r, i) => (
            <button
              key={`${h.id}-${i}`}
              type="button"
              tabIndex={i === 0 && onHighlight ? 0 : -1}
              aria-label={i === 0 ? h.text : undefined}
              className={`nt-pdf-mark absolute rounded-[2px] ${onHighlight ? "pointer-events-auto cursor-pointer" : ""} ${activeHighlight === h.id ? "nt-pdf-mark-active" : ""}`}
              style={{ left: `${r.x * 100}%`, top: `${r.y * 100}%`, width: `${r.w * 100}%`, height: `${r.h * 100}%`, background: HIGHLIGHT_FILL[h.color] }}
              onMouseDown={(e) => e.preventDefault()}
              onClick={(e) => onHighlight?.(h, e.currentTarget)}
              data-pdf-highlight={h.id}
            />
          )),
        )}
        {syncPlaces.map((p, i) => (
          <div
            key={`sync-${i}`}
            className="nt-synctex-spot pointer-events-none absolute rounded-xs border border-accent bg-accent/20"
            style={{
              left: `${Math.max(0, p.x * scale)}px`,
              top: `${Math.max(0, p.y * scale)}px`,
              width: `${Math.max(16, p.width * scale)}px`,
              height: `${Math.max(12, p.height * scale)}px`,
            }}
            data-synctex-spot
          />
        ))}
      </div>
    </div>
  );
}
