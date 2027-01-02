import { useEffect, useImperativeHandle, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type Ref } from "react";
import {
  AlertCircle,
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Clock,
  Copy,
  Download,
  FileText,
  Loader2,
  Maximize2,
  Play,
  RefreshCw,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { t, type LatexCompile, type LatexPdfPlace, type LatexProblem } from "@nootion/shared";
import { Button } from "../ui/button";
import { Empty } from "../ui/empty";
import { openPdf, type PDFDocumentProxy } from "../pdf/pdfjs";
import { PdfPage } from "../pdf/PdfPage";
import { latexPdfDownloadUrl, latexPdfUrl, useLatexCompileLog } from "./api";
import { baseName, type LatexStaleState } from "./tree";

const MIN_ZOOM = 0.5;
const MAX_ZOOM = 2.5;
const ZOOM_STEP = 0.15;

export interface PdfSyncTarget {
  places: LatexPdfPlace[];
  seq: number;
}

export interface LatexPreviewHandle {
  getCenterPdfPoint: () => { page: number; xPt: number; yPt: number } | null;
}

interface LatexPreviewProps {
  ref?: Ref<LatexPreviewHandle>;
  pageId: string;
  publicToken?: string;
  pdf: { url: string; size: number; compileId: string } | null;
  lastCompile: LatexCompile | null;
  compiling: boolean;
  stale?: LatexStaleState;
  canEdit: boolean;
  canCompile?: boolean;
  syncTarget?: PdfSyncTarget | null;
  onCompile: () => void;
  onJumpToProblem: (problem: LatexProblem) => void;
  onReverseSync?: (page: number, xPt: number, yPt: number) => void;
}

export function LatexPreview({
  ref,
  pageId,
  publicToken,
  pdf,
  lastCompile,
  compiling,
  stale = null,
  canEdit,
  canCompile = canEdit,
  syncTarget,
  onCompile,
  onJumpToProblem,
  onReverseSync,
}: LatexPreviewProps) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null);
  const [pdfLoading, setPdfLoading] = useState(false);
  const [pdfError, setPdfError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [currentPage, setCurrentPage] = useState(1);
  const [zoom, setZoom] = useState(1);
  const [fitWidth, setFitWidth] = useState(true);
  const [containerWidth, setContainerWidth] = useState(640);
  const [logsOpen, setLogsOpen] = useState(false);
  const [logTab, setLogTab] = useState<"problems" | "log">("problems");
  const [logsHeight, setLogsHeight] = useState(208);
  const [copiedLog, setCopiedLog] = useState(false);
  const [activeSyncPlaces, setActiveSyncPlaces] = useState<LatexPdfPlace[]>([]);
  const [elapsedMs, setElapsedMs] = useState(0);

  // Live elapsed timer during active compilation (updates every 100ms).
  useEffect(() => {
    if (!compiling) {
      setElapsedMs(0);
      return;
    }
    const startedAt = Date.now();
    setElapsedMs(0);
    const timer = window.setInterval(() => {
      setElapsedMs(Date.now() - startedAt);
    }, 100);
    return () => window.clearInterval(timer);
  }, [compiling]);

  const compileId = pdf?.compileId ?? null;
  const pdfSrc = useMemo(
    () => (pdf ? `${latexPdfUrl(pageId, compileId, publicToken)}${reloadNonce ? `&r=${reloadNonce}` : ""}` : null),
    [pageId, publicToken, pdf, compileId, reloadNonce],
  );

  // Auto-open logs panel when a compilation finishes with errors.
  const prevCompileId = useRef<string | null>(lastCompile?.id ?? null);
  useEffect(() => {
    if (!lastCompile) return;
    if (lastCompile.id !== prevCompileId.current) {
      prevCompileId.current = lastCompile.id;
      if (lastCompile.status !== "success" || lastCompile.errors.length > 0) {
        setLogsOpen(true);
        setLogTab("problems");
      }
    }
  }, [lastCompile]);

  // Observe container width for fit-width rendering.
  useEffect(() => {
    const el = viewportRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const update = () => {
      const w = Math.max(240, Math.floor(el.clientWidth - 32));
      setContainerWidth(w);
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Load PDF document via pdf.js when pdfSrc changes.
  useEffect(() => {
    if (!pdfSrc) {
      setDoc(null);
      setPdfError(null);
      setPdfLoading(false);
      return;
    }
    let live = true;
    setPdfLoading(true);
    setPdfError(null);
    const handle = openPdf(pdfSrc);
    handle.doc.then(
      (loaded) => {
        if (!live) return;
        setDoc(loaded);
        setPdfLoading(false);
        setCurrentPage((prev) => Math.min(Math.max(1, prev), loaded.numPages));
      },
      (err: unknown) => {
        if (!live) return;
        setPdfLoading(false);
        setPdfError(err instanceof Error ? err.message : t("latex.pdfLoadError"));
      },
    );
    return () => {
      live = false;
      handle.release();
    };
  }, [pdfSrc]);

  const numPages = doc?.numPages ?? 0;
  const pageNumbers = useMemo(() => Array.from({ length: numPages }, (_, i) => i + 1), [numPages]);

  useImperativeHandle(
    ref,
    () => ({
      getCenterPdfPoint() {
        const root = viewportRef.current;
        if (!root || !numPages) return null;
        const rootRect = root.getBoundingClientRect();
        const anchorY = rootRect.top + rootRect.height * 0.35;
        const nodes = root.querySelectorAll<HTMLElement>("[data-pdf-page]");
        let chosen: HTMLElement | null = null;
        let bestDist = Infinity;
        nodes.forEach((node) => {
          const r = node.getBoundingClientRect();
          if (anchorY >= r.top && anchorY <= r.bottom) {
            chosen = node;
            bestDist = 0;
          } else {
            const dist = Math.min(Math.abs(anchorY - r.top), Math.abs(anchorY - r.bottom));
            if (dist < bestDist) {
              bestDist = dist;
              chosen = node;
            }
          }
        });
        if (!chosen) return { page: currentPage, xPt: 160, yPt: 300 };
        const el = chosen as HTMLElement;
        const pageNum = Number(el.dataset.pdfPage) || currentPage;
        const scale = Number(el.dataset.pdfScale) || 1;
        const rect = el.getBoundingClientRect();
        // Sample at 28% of page width so two-column papers (ACL/IEEE) hit left-column text instead of the center gutter.
        const targetX = rect.left + rect.width * 0.28;
        const clampedX = Math.min(Math.max(targetX, rect.left + 12), rect.right - 12);
        const clampedY = Math.min(Math.max(anchorY, rect.top + 12), rect.bottom - 12);
        const xPt = Number(((clampedX - rect.left) / scale).toFixed(2));
        const yPt = Number(((clampedY - rect.top) / scale).toFixed(2));
        return { page: pageNum, xPt, yPt };
      },
    }),
    [numPages, currentPage],
  );

  const pageWidth = useMemo(() => {
    const base = fitWidth ? containerWidth : 640;
    return Math.max(200, Math.round(base * zoom));
  }, [containerWidth, fitWidth, zoom]);

  const scrollToPage = (target: number) => {
    if (!numPages) return;
    const clamped = Math.min(Math.max(1, target), numPages);
    setCurrentPage(clamped);
    const el = viewportRef.current?.querySelector<HTMLElement>(`[data-pdf-page="${clamped}"]`);
    el?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  // Scroll to target page and briefly highlight target regions on forward SyncTeX jump.
  useEffect(() => {
    if (!syncTarget || !syncTarget.places.length) return;
    const targetPage = syncTarget.places[0]!.page;
    setActiveSyncPlaces(syncTarget.places);
    if (numPages > 0) {
      const clamped = Math.min(Math.max(1, targetPage), numPages);
      setCurrentPage(clamped);
      const root = viewportRef.current;
      const el = root?.querySelector<HTMLElement>(`[data-pdf-page="${clamped}"]`);
      if (root && el) {
        const scale = Number(el.dataset.pdfScale) || 1;
        const firstPlace = syncTarget.places[0]!;
        const targetTop = Math.max(0, el.offsetTop + firstPlace.y * scale - root.clientHeight * 0.35);
        root.scrollTo({ top: targetTop, behavior: "smooth" });
      }
    }
    const timer = window.setTimeout(() => setActiveSyncPlaces([]), 2600);
    return () => window.clearTimeout(timer);
  }, [syncTarget, numPages]);

  const handleViewportScroll = () => {
    const root = viewportRef.current;
    if (!root || !numPages) return;
    const top = root.getBoundingClientRect().top;
    const nodes = root.querySelectorAll<HTMLElement>("[data-pdf-page]");
    let bestPage = currentPage;
    let bestDist = Infinity;
    nodes.forEach((node) => {
      const dist = Math.abs(node.getBoundingClientRect().top - top - 16);
      if (dist < bestDist) {
        bestDist = dist;
        bestPage = Number(node.dataset.pdfPage) || 1;
      }
    });
    if (bestPage !== currentPage) setCurrentPage(bestPage);
  };

  const compileLog = useLatexCompileLog(pageId, lastCompile?.id ?? null, logsOpen && logTab === "log", publicToken);

  const errors = lastCompile?.errors ?? [];
  const warnings = lastCompile?.warnings ?? [];
  const problemCount = errors.length + warnings.length;

  const startLogsResize = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const startY = e.clientY;
    const startH = logsHeight;
    const onMove = (ev: PointerEvent) => {
      const maxH = Math.max(240, Math.floor(window.innerHeight * 0.65));
      setLogsHeight(Math.min(maxH, Math.max(120, startH + (startY - ev.clientY))));
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  const handleCopyLogs = async () => {
    const text =
      logTab === "problems"
        ? [
            ...errors.map((p) => `[Error] ${p.file ?? ""}${p.line ? `:${p.line}` : ""} ${p.message}`.trim()),
            ...warnings.map((p) => `[Warning] ${p.file ?? ""}${p.line ? `:${p.line}` : ""} ${p.message}`.trim()),
          ].join("\n")
        : (compileLog.data?.log ?? "");
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopiedLog(true);
      window.setTimeout(() => setCopiedLog(false), 1800);
    } catch {
      // ignore clipboard errors
    }
  };
  const staleMessage = stale
    ? stale.reason === "mainFile"
      ? t("latex.staleBannerFrom", { file: baseName(stale.compiledFrom) })
      : t("latex.staleBanner")
    : null;

  const toolBtn =
    "inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-dim transition-colors hover:bg-fill hover:text-ink disabled:opacity-40";

  return (
    <div className="flex h-full min-w-0 flex-1 flex-col bg-canvas" data-latex-preview>
      <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-line bg-card px-2">
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            className={toolBtn}
            disabled={!numPages || currentPage <= 1}
            onClick={() => scrollToPage(currentPage - 1)}
            title={t("latex.prevPage")}
            aria-label={t("latex.prevPage")}
            data-latex-prev-page
          >
            <ChevronLeft className="size-4" />
          </button>
          <span className="min-w-14 text-center text-xs text-ink tabular-nums" data-latex-page-indicator>
            {numPages > 0 ? `${currentPage} / ${numPages}` : "— / —"}
          </span>
          <button
            type="button"
            className={toolBtn}
            disabled={!numPages || currentPage >= numPages}
            onClick={() => scrollToPage(currentPage + 1)}
            title={t("latex.nextPage")}
            aria-label={t("latex.nextPage")}
            data-latex-next-page
          >
            <ChevronRight className="size-4" />
          </button>
        </div>

        {lastCompile?.mainFile && (
          <span
            className="min-w-0 flex-1 truncate text-center text-xs text-dim"
            title={lastCompile.mainFile}
            data-latex-compiled-file
          >
            {baseName(lastCompile.mainFile)}
          </span>
        )}

        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            className={toolBtn}
            disabled={!doc || zoom <= MIN_ZOOM}
            onClick={() => {
              setFitWidth(false);
              setZoom((z) => Math.max(MIN_ZOOM, Number((z - ZOOM_STEP).toFixed(2))));
            }}
            title={t("latex.zoomOut")}
            aria-label={t("latex.zoomOut")}
            data-latex-zoom-out
          >
            <ZoomOut className="size-4" />
          </button>
          <span className="w-11 text-center text-xs text-dim tabular-nums" data-latex-zoom-value>
            {Math.round(zoom * 100)}%
          </span>
          <button
            type="button"
            className={toolBtn}
            disabled={!doc || zoom >= MAX_ZOOM}
            onClick={() => {
              setFitWidth(false);
              setZoom((z) => Math.min(MAX_ZOOM, Number((z + ZOOM_STEP).toFixed(2))));
            }}
            title={t("latex.zoomIn")}
            aria-label={t("latex.zoomIn")}
            data-latex-zoom-in
          >
            <ZoomIn className="size-4" />
          </button>
          <button
            type="button"
            className={`${toolBtn} ${fitWidth ? "bg-fill text-ink" : ""}`}
            disabled={!doc}
            onClick={() => {
              setFitWidth(true);
              setZoom(1);
            }}
            title={t("latex.fitWidth")}
            aria-label={t("latex.fitWidth")}
            data-latex-fit-width
          >
            <Maximize2 className="size-4" />
          </button>
          {pdf && (
            <a
              href={latexPdfDownloadUrl(pageId, publicToken)}
              download
              className={toolBtn}
              title={t("latex.downloadPdf")}
              aria-label={t("latex.downloadPdf")}
              data-latex-download-pdf
            >
              <Download className="size-4" />
            </a>
          )}
        </div>
      </div>

      {pdf && staleMessage && !compiling && (
        <div
          className="flex h-8 shrink-0 items-center justify-between gap-2 border-b border-line bg-fill px-3 text-xs"
          data-latex-stale-banner
        >
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            <AlertTriangle className="size-3.5 shrink-0 text-warn" />
            <span className="truncate text-ink" title={staleMessage}>
              {staleMessage}
            </span>
          </div>
          {canCompile && (
            <button
              type="button"
              onClick={onCompile}
              className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md border border-line bg-card px-2 text-xs font-medium whitespace-nowrap text-ink transition-colors hover:bg-canvas"
              data-latex-stale-recompile
            >
              <RefreshCw className="size-3 shrink-0" />
              <span>{t("latex.recompile")}</span>
            </button>
          )}
        </div>
      )}

      <div
        ref={viewportRef}
        onScroll={handleViewportScroll}
        className="ag-scroll min-h-0 flex-1 overflow-auto p-4"
        data-latex-pdf-viewport
      >
        {pdfLoading && !doc ? (
          <div className="mx-auto flex max-w-xl flex-col gap-4" data-latex-pdf-loading>
            <div className="aspect-3/4 w-full animate-pulse rounded-lg border border-line bg-card" />
          </div>
        ) : pdfError ? (
          <Empty
            icon={AlertCircle}
            title={t("latex.pdfLoadError")}
            text={pdfError}
            action={
              <Button size="sm" variant="plain" onClick={() => setReloadNonce((n) => n + 1)}>
                <RefreshCw className="size-4" />
                {t("errorBoundary.retry")}
              </Button>
            }
          />
        ) : !pdf || !doc ? (
          <Empty
            icon={FileText}
            title={t("latex.noPdfTitle")}
            text={t("latex.noPdfHelp")}
            action={
              canCompile ? (
                <Button size="sm" variant="primary" disabled={compiling} onClick={onCompile}>
                  <Play className="size-4" />
                  {t("latex.compile")}
                </Button>
              ) : undefined
            }
          />
        ) : (
          <div className="flex flex-col items-center gap-4">
            {pageNumbers.map((num) => (
              <PdfPage
                key={`${compileId}-${num}`}
                doc={doc}
                number={num}
                width={pageWidth}
                eager={num <= 2}
                syncPlaces={activeSyncPlaces.filter((p) => p.page === num)}
                onDoubleClickPage={onReverseSync}
              />
            ))}
          </div>
        )}
      </div>

      <div className="shrink-0 border-t border-line bg-card" data-latex-logs-panel>
        {logsOpen && (
          <div
            role="separator"
            aria-orientation="horizontal"
            onPointerDown={startLogsResize}
            className="h-1.5 w-full cursor-row-resize bg-transparent transition-colors hover:bg-accent/50"
            data-latex-logs-resize
          />
        )}
        <button
          type="button"
          onClick={() => setLogsOpen((o) => !o)}
          className="flex h-9 w-full items-center justify-between gap-2 px-3 text-left text-xs transition-colors hover:bg-fill"
          aria-expanded={logsOpen}
          data-latex-logs-toggle
        >
          <div className="flex min-w-0 items-center gap-2">
            {compiling ? (
              <Loader2 className="size-4 shrink-0 animate-spin text-accent" />
            ) : !lastCompile ? (
              <Clock className="size-4 shrink-0 text-dim" />
            ) : lastCompile.status === "success" ? (
              <CheckCircle2 className="size-4 shrink-0 text-good" />
            ) : lastCompile.status === "timeout" ? (
              <Clock className="size-4 shrink-0 text-warn" />
            ) : (
              <AlertCircle className="size-4 shrink-0 text-bad" />
            )}
            <span className="truncate font-medium text-ink">
              {compiling
                ? t("latex.compiling")
                : !lastCompile
                  ? t("latex.notCompiled")
                  : lastCompile.status === "success"
                    ? t("latex.statusSuccess")
                    : lastCompile.status === "timeout"
                      ? t("latex.statusTimeout")
                      : t("latex.statusError")}
            </span>
            {compiling ? (
              <span className="shrink-0 text-dim tabular-nums" data-latex-compile-elapsed>
                {(elapsedMs / 1000).toFixed(1)}s
              </span>
            ) : (
              lastCompile && (
                <span className="shrink-0 text-dim tabular-nums" data-latex-compile-duration>
                  {(lastCompile.durationMs / 1000).toFixed(1)}s
                </span>
              )
            )}
          </div>

          <div className="flex shrink-0 items-center gap-2">
            {errors.length > 0 && (
              <span className="inline-flex items-center gap-1 font-medium text-bad tabular-nums" data-latex-error-count>
                <AlertCircle className="size-3.5" />
                {errors.length}
              </span>
            )}
            {warnings.length > 0 && (
              <span className="inline-flex items-center gap-1 font-medium text-warn tabular-nums" data-latex-warning-count>
                <AlertTriangle className="size-3.5" />
                {warnings.length}
              </span>
            )}
            {logsOpen ? <ChevronDown className="size-4 text-dim" /> : <ChevronUp className="size-4 text-dim" />}
          </div>
        </button>

        {logsOpen && (
          <div className="flex flex-col border-t border-line" style={{ height: logsHeight }}>
            <div className="flex h-8 shrink-0 items-center justify-between gap-1 border-b border-line px-2">
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => setLogTab("problems")}
                  className={`rounded-md px-2 py-1 text-xs font-medium transition-colors ${
                    logTab === "problems" ? "bg-fill text-ink" : "text-dim hover:text-ink"
                  }`}
                  data-latex-tab-problems
                >
                  {t("latex.problems")} ({problemCount})
                </button>
                <button
                  type="button"
                  onClick={() => setLogTab("log")}
                  className={`rounded-md px-2 py-1 text-xs font-medium transition-colors ${
                    logTab === "log" ? "bg-fill text-ink" : "text-dim hover:text-ink"
                  }`}
                  data-latex-tab-log
                >
                  {t("latex.rawLog")}
                </button>
              </div>
              <button
                type="button"
                onClick={() => void handleCopyLogs()}
                disabled={logTab === "problems" ? problemCount === 0 : !compileLog.data?.log}
                className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-2 text-xs text-dim transition-colors hover:bg-fill hover:text-ink disabled:opacity-40"
                title={t("common.copy")}
                data-latex-copy-logs
              >
                {copiedLog ? <Check className="size-3.5 text-good" /> : <Copy className="size-3.5" />}
                <span>{copiedLog ? t("common.copied") : t("common.copy")}</span>
              </button>
            </div>

            {logTab === "problems" ? (
              <div className="ag-scroll flex-1 overflow-y-auto divide-y divide-line" data-latex-problems-list>
                {problemCount === 0 ? (
                  <p className="px-3 py-6 text-center text-xs text-dim">{t("latex.noProblems")}</p>
                ) : (
                  <>
                    {errors.map((err, i) => (
                      <ProblemRow key={`err-${i}`} problem={err} severity="error" onClick={() => onJumpToProblem(err)} />
                    ))}
                    {warnings.map((warn, i) => (
                      <ProblemRow key={`warn-${i}`} problem={warn} severity="warning" onClick={() => onJumpToProblem(warn)} />
                    ))}
                  </>
                )}
              </div>
            ) : (
              <div className="ag-scroll flex-1 overflow-auto bg-canvas p-3" data-latex-raw-log>
                {!lastCompile ? (
                  <p className="text-xs text-dim">{t("latex.notCompiled")}</p>
                ) : compileLog.isLoading ? (
                  <p className="text-xs text-dim">{t("common.loading")}</p>
                ) : compileLog.isError ? (
                  <p className="text-xs text-bad">{t("latex.logLoadError")}</p>
                ) : (
                  <pre className="font-mono text-xs whitespace-pre-wrap text-ink [overflow-wrap:anywhere]">
                    {compileLog.data?.log || t("latex.emptyLog")}
                  </pre>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function ProblemRow({
  problem,
  severity,
  onClick,
}: {
  problem: LatexProblem;
  severity: "error" | "warning";
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex w-full items-start gap-2 px-3 py-2 text-left text-xs transition-colors hover:bg-fill"
      data-latex-problem={severity}
    >
      {severity === "error" ? (
        <AlertCircle className="mt-0.5 size-3.5 shrink-0 text-bad" />
      ) : (
        <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-warn" />
      )}
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="truncate font-medium text-ink">
            {problem.file ?? t("latex.mainFileLabel")}
          </span>
          {problem.line !== null && (
            <span className="shrink-0 text-dim tabular-nums">
              :{problem.line}
            </span>
          )}
        </div>
        <p className="mt-0.5 text-dim [overflow-wrap:anywhere]">{problem.message}</p>
      </div>
    </button>
  );
}
