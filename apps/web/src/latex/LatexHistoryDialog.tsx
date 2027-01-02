import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Bot, Camera, FileDiff, History, Loader2, RotateCcw, X } from "lucide-react";
import { intlLocale, t, type LatexFileDiff, type LatexVersion } from "@nootion/shared";
import { ask } from "../lib/confirm";
import { Button } from "../ui/button";
import { Empty } from "../ui/empty";
import {
  createLatexSnapshot,
  latexKeys,
  restoreLatexVersionApi,
  useLatexVersionDiff,
  useLatexVersions,
} from "./api";

interface LatexHistoryDialogProps {
  pageId: string;
  pageTitle: string;
  canEdit: boolean;
  onRestored: () => Promise<void>;
  onClose: () => void;
}

function formatDateTime(iso: string): string {
  return new Date(iso).toLocaleString(intlLocale(), { dateStyle: "medium", timeStyle: "short" });
}

function changeLabel(change: LatexVersion["change"]): string {
  switch (change) {
    case "manual":
      return t("latex.historyChangeManual");
    case "move":
      return t("latex.historyChangeMove");
    case "delete":
      return t("latex.historyChangeDelete");
    case "import":
      return t("latex.historyChangeImport");
    case "restore":
      return t("latex.historyChangeRestore");
    default:
      return t("latex.historyChangeEdit");
  }
}

export function LatexHistoryDialog({
  pageId,
  pageTitle,
  canEdit,
  onRestored,
  onClose,
}: LatexHistoryDialogProps) {
  const qc = useQueryClient();
  const versionsQuery = useLatexVersions(pageId, true);
  const versions = versionsQuery.data ?? [];

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [compareMode, setCompareMode] = useState<"current" | "previous">("current");
  const [savingSnapshot, setSavingSnapshot] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const selected = versions.find((v) => v.id === selectedId) ?? versions[0] ?? null;
  const selectedIdx = selected ? versions.indexOf(selected) : -1;
  const newer = selectedIdx > 0 ? versions[selectedIdx - 1] : null;
  const compareToId = compareMode === "previous" && newer ? newer.id : null;

  const diffQuery = useLatexVersionDiff(pageId, selected?.id ?? null, compareToId, !!selected);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const handleSaveSnapshot = async () => {
    if (!canEdit || savingSnapshot) return;
    setSavingSnapshot(true);
    setError(null);
    try {
      const res = await createLatexSnapshot(pageId);
      qc.setQueryData(latexKeys.history(pageId), res.versions);
      setSelectedId(res.version.id);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSavingSnapshot(false);
    }
  };

  const handleRestore = async () => {
    if (!canEdit || !selected || restoring) return;
    const confirmed = await ask(t("history.confirmRestore", { date: formatDateTime(selected.createdAt) }));
    if (!confirmed) return;
    setRestoring(true);
    setError(null);
    try {
      await restoreLatexVersionApi(pageId, selected.id);
      await Promise.all([
        qc.invalidateQueries({ queryKey: latexKeys.history(pageId) }),
        onRestored(),
      ]);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setRestoring(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex flex-col bg-canvas"
      role="dialog"
      aria-modal="true"
      aria-label={t("latex.historyTitle")}
      data-latex-history-dialog
    >
      <header className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-line bg-card px-4">
        <div className="flex min-w-0 items-center gap-2">
          <History className="size-4 shrink-0 text-dim" />
          <h2 className="min-w-0 truncate text-sm font-semibold text-ink">
            {t("latex.historyTitle")} · {pageTitle}
          </h2>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {canEdit && (
            <Button
              size="sm"
              variant="plain"
              disabled={savingSnapshot}
              onClick={() => void handleSaveSnapshot()}
              data-latex-save-snapshot
            >
              {savingSnapshot ? <Loader2 className="size-3.5 animate-spin" /> : <Camera className="size-3.5" />}
              <span>{t("latex.saveSnapshot")}</span>
            </Button>
          )}
          <button
            type="button"
            onClick={onClose}
            className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-dim hover:bg-fill hover:text-ink"
            aria-label={t("common.close")}
          >
            <X className="size-4" />
          </button>
        </div>
      </header>

      {error && (
        <div className="border-b border-line bg-bad/10 px-4 py-2 text-xs text-bad" role="alert">
          {error}
        </div>
      )}

      <div className="flex min-h-0 flex-1 flex-col-reverse md:flex-row">
        {/* Main Diff View */}
        <section className="ag-scroll min-h-0 min-w-0 flex-1 overflow-y-auto p-4 sm:p-6">
          {versionsQuery.isLoading ? (
            <div className="space-y-3">
              <div className="h-8 w-48 animate-pulse rounded bg-fill" />
              <div className="h-40 animate-pulse rounded-lg bg-card" />
            </div>
          ) : !selected ? (
            <Empty icon={History} title={t("history.empty")} text={t("latex.historyEmptyHelp")} />
          ) : (
            <div className="mx-auto max-w-4xl space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line bg-card px-3 py-2">
                <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs">
                  <span className="font-semibold text-ink tabular-nums">{formatDateTime(selected.createdAt)}</span>
                  <span className="rounded bg-fill px-1.5 py-0.5 text-dim">{changeLabel(selected.change)}</span>
                  <span className="text-dim tabular-nums">
                    {t("latex.historyFileCount", { count: selected.files })}
                  </span>
                </div>

                <div className="flex shrink-0 items-center gap-2">
                  <div className="inline-flex rounded-md border border-line bg-canvas p-0.5 text-xs">
                    <button
                      type="button"
                      onClick={() => setCompareMode("current")}
                      className={`rounded px-2 py-1 whitespace-nowrap transition-colors ${
                        compareMode === "current" ? "bg-card font-medium text-ink" : "text-dim hover:text-ink"
                      }`}
                    >
                      {t("latex.diffVsCurrent")}
                    </button>
                    {newer && (
                      <button
                        type="button"
                        onClick={() => setCompareMode("previous")}
                        className={`rounded px-2 py-1 whitespace-nowrap transition-colors ${
                          compareMode === "previous" ? "bg-card font-medium text-ink" : "text-dim hover:text-ink"
                        }`}
                      >
                        {t("latex.diffVsNext")}
                      </button>
                    )}
                  </div>

                  {canEdit && (
                    <Button
                      size="sm"
                      variant="primary"
                      disabled={restoring}
                      onClick={() => void handleRestore()}
                      data-latex-restore-version
                    >
                      {restoring ? <Loader2 className="size-3.5 animate-spin" /> : <RotateCcw className="size-3.5" />}
                      <span>{t("history.restore")}</span>
                    </Button>
                  )}
                </div>
              </div>

              {diffQuery.isLoading ? (
                <div className="space-y-3">
                  <div className="h-32 animate-pulse rounded-lg bg-card" />
                  <div className="h-32 animate-pulse rounded-lg bg-card" />
                </div>
              ) : diffQuery.isError ? (
                <p className="text-xs text-bad">{t("latex.diffLoadError")}</p>
              ) : (diffQuery.data ?? []).length === 0 ? (
                <Empty icon={FileDiff} title={t("history.noChange")} />
              ) : (
                <div className="space-y-3" data-latex-diff-list>
                  {(diffQuery.data ?? []).map((fileDiff) => (
                    <FileDiffCard key={fileDiff.path} diff={fileDiff} />
                  ))}
                </div>
              )}
            </div>
          )}
        </section>

        {/* Version List Sidebar */}
        <aside className="ag-scroll max-h-56 shrink-0 overflow-y-auto border-b border-line bg-card p-2 md:max-h-none md:w-72 md:border-b-0 md:border-l">
          {versions.length === 0 && versionsQuery.isSuccess ? (
            <p className="px-2 py-4 text-center text-xs text-dim">{t("history.empty")}</p>
          ) : (
            <div className="space-y-1">
              {versions.map((v) => {
                const isSelected = selected?.id === v.id;
                return (
                  <button
                    key={v.id}
                    type="button"
                    onClick={() => setSelectedId(v.id)}
                    aria-current={isSelected || undefined}
                    data-latex-version-row={v.id}
                    className={`block w-full rounded-lg px-3 py-2 text-left text-xs transition-colors ${
                      isSelected ? "bg-fill font-medium text-ink" : "text-ink hover:bg-fill"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate font-medium tabular-nums">{formatDateTime(v.createdAt)}</span>
                      <span className="shrink-0 rounded bg-canvas px-1.5 py-0.5 text-xs text-dim">
                        {changeLabel(v.change)}
                      </span>
                    </div>
                    <div className="mt-1 flex items-center justify-between gap-2 text-xs text-dim">
                      <span className="min-w-0 truncate">
                        {v.agent ? (
                          <span className="inline-flex items-center gap-1">
                            <Bot className="size-3 shrink-0" />
                            {v.agent}
                          </span>
                        ) : (
                          (v.author?.name ?? t("latex.unknownAuthor"))
                        )}
                      </span>
                      <span className="shrink-0 tabular-nums">
                        {t("latex.historyFileCount", { count: v.files })}
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </aside>
      </div>
    </div>
  );
}

function FileDiffCard({ diff }: { diff: LatexFileDiff }) {
  const statusColor =
    diff.status === "added" ? "text-good" : diff.status === "deleted" ? "text-bad" : "text-accent";
  const lines = diff.diff ? diff.diff.split("\n") : [];

  return (
    <div className="overflow-hidden rounded-lg border border-line bg-card" data-latex-diff-file={diff.path}>
      <div className="flex h-9 items-center justify-between gap-2 border-b border-line bg-canvas px-3 text-xs">
        <div className="flex min-w-0 items-center gap-2">
          <span className={`shrink-0 font-medium ${statusColor}`}>{diff.status}</span>
          <span className="min-w-0 truncate font-mono text-ink" title={diff.path}>
            {diff.path}
          </span>
        </div>
        {!diff.binary && (
          <div className="flex shrink-0 items-center gap-2 font-mono tabular-nums">
            <span className="text-good">+{diff.added}</span>
            <span className="text-bad">-{diff.removed}</span>
          </div>
        )}
      </div>

      {diff.binary ? (
        <p className="px-3 py-2 text-xs text-dim">{t("latex.binaryChanged")}</p>
      ) : (
        <pre className="ag-scroll max-h-96 overflow-auto font-mono text-xs leading-5">
          {lines.map((line, i) => {
            const cls = line.startsWith("@@")
              ? "bg-canvas text-dim"
              : line.startsWith("+")
                ? "bg-good/10 text-good"
                : line.startsWith("-")
                  ? "bg-bad/10 text-bad"
                  : "text-ink";
            return (
              <div key={i} className={`whitespace-pre-wrap px-3 ${cls} [overflow-wrap:anywhere]`}>
                {line || " "}
              </div>
            );
          })}
        </pre>
      )}
    </div>
  );
}
