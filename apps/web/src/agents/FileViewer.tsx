import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { AlertCircle, FileCode2, FileDiff, FileText, GitBranch, X } from "lucide-react";
import { t, type WorkspaceChangedFile, type WorkspaceChangesResponse, type WorkspaceFileDetail } from "@nootion/shared";
import { SkeletonLines } from "../components/Skeleton";
import { api } from "../lib/api";
import { Badge } from "../ui/badge";
import { Empty } from "../ui/empty";
import { spacePath } from "./data";
import type { FileLinkTarget } from "./fileLinks";
import { Button, IconButton, Picker, Segments } from "./parts";

const FilePreviewContext = createContext<((target: FileLinkTarget) => void) | null>(null);

export function FilePreviewProvider({ onOpenFile, children }: { onOpenFile: (target: FileLinkTarget) => void; children: ReactNode }) {
  return <FilePreviewContext.Provider value={onOpenFile}>{children}</FilePreviewContext.Provider>;
}

export function useFilePreview(): ((target: FileLinkTarget) => void) | null {
  return useContext(FilePreviewContext);
}

const STATUS_META: Record<WorkspaceChangedFile["status"], { code: string; tone: string }> = {
  added: { code: "A", tone: "text-good" },
  modified: { code: "M", tone: "text-warn" },
  deleted: { code: "D", tone: "text-bad" },
  renamed: { code: "R", tone: "text-link" },
  untracked: { code: "U", tone: "text-dim" },
};

/**
 * Slide-over workspace file & unified diff viewer for tasks and project chats.
 * Follows DESIGN.md: flat neutral surfaces, single accent, standard scale, fixed heights, zero CLS.
 */
export function WorkspaceFilesDrawer({
  spaceId,
  scope,
  open,
  target,
  onSelectTarget,
  onClose,
}: {
  spaceId: string;
  scope: { kind: "task"; id: string } | { kind: "chat"; id: string };
  open: boolean;
  target: FileLinkTarget | null;
  onSelectTarget: (next: FileLinkTarget | null) => void;
  onClose: () => void;
}) {
  const [commit, setCommit] = useState("");
  const [mode, setMode] = useState<"diff" | "content">("diff");
  const basePath = scope.kind === "task" ? `/tasks/${scope.id}` : `/chats/${scope.id}`;

  const changesQuery = useQuery({
    queryKey: ["agents", spaceId, scope.kind, scope.id, "workspace-files", commit],
    queryFn: () =>
      api<WorkspaceChangesResponse>(
        spacePath(spaceId, `${basePath}/files${commit ? `?commit=${encodeURIComponent(commit)}` : ""}`),
      ),
    enabled: open,
  });

  const files = changesQuery.data?.files ?? [];
  const commits = changesQuery.data?.commits ?? [];
  const activePath = target?.path ?? files[0]?.path ?? null;

  // Switch to content view when jumping to a specific line number; otherwise default to diff if file is in changes.
  useEffect(() => {
    if (!open) return;
    if (target?.line) setMode("content");
    else if (target?.path && files.length > 0 && !files.some((f) => f.path === target.path)) setMode("content");
  }, [open, target?.path, target?.line, files]);

  // Close on Escape.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  const fileQuery = useQuery({
    queryKey: ["agents", spaceId, scope.kind, scope.id, "workspace-file", activePath, commit],
    queryFn: async () =>
      (
        await api<{ file: WorkspaceFileDetail }>(
          spacePath(
            spaceId,
            `${basePath}/file?path=${encodeURIComponent(activePath!)}${commit ? `&commit=${encodeURIComponent(commit)}` : ""}`,
          ),
        )
      ).file,
    enabled: open && Boolean(activePath) && changesQuery.data?.available !== false,
  });

  const file = fileQuery.data;
  // If user is in diff mode but the opened file has no diff (e.g. clicked an unchanged file link), fall back cleanly to content.
  const effectiveMode = mode === "diff" && file && !file.diff && file.content !== null ? "content" : mode;

  if (!open) return null;

  const commitOptions = [
    { value: "", label: t("agents.files.allChanges") },
    ...commits.map((c) => ({ value: c.id, label: `${c.id.slice(0, 7)} ${c.title}` })),
  ];

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-ink/25" onClick={onClose} data-file-viewer>
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t("agents.files.changes")}
        onClick={(e) => e.stopPropagation()}
        className="@container flex h-full w-full max-w-5xl flex-col border-l border-line bg-canvas"
      >
        {/* Fixed-height drawer header */}
        <div className="flex h-12 shrink-0 items-center gap-2 border-b border-line bg-card px-3">
          <FileDiff size={16} className="shrink-0 text-dim" aria-hidden />
          <h2 className="shrink-0 text-sm font-semibold text-ink">{t("agents.files.changes")}</h2>
          {changesQuery.data?.branch && (
            <Badge className="hidden shrink-0 font-mono @xl:inline-flex">
              <GitBranch size={12} className="mr-1" aria-hidden />
              {changesQuery.data.branch.replace(/^agent\//, "")}
            </Badge>
          )}
          {commits.length > 0 && (
            <Picker
              bare
              arrow
              className="mx-0 h-8 max-w-56 min-w-0"
              label={t("agents.files.allChanges")}
              options={commitOptions}
              value={commit}
              onChange={([v = ""]) => setCommit(v)}
            />
          )}
          <div className="min-w-0 flex-1" />
          <Segments
            label={t("agents.files.diff")}
            options={[
              { value: "diff", label: t("agents.files.diff") },
              { value: "content", label: t("agents.files.content") },
            ]}
            value={effectiveMode}
            onChange={setMode}
          />
          <IconButton label={t("agents.files.close")} onClick={onClose} className="size-8 rounded-lg" data-file-viewer-close="">
            <X size={16} />
          </IconButton>
        </div>

        {/* Mobile file selector */}
        {files.length > 0 && (
          <div className="flex h-10 shrink-0 items-center border-b border-line bg-card px-3 @3xl:hidden">
            <Picker
              bare
              arrow
              className="mx-0 h-8 w-full min-w-0"
              label={t("agents.files.changes")}
              options={files.map((f) => ({ value: f.path, label: f.path }))}
              value={activePath ?? ""}
              onChange={([p]) => p && onSelectTarget({ path: p })}
            />
          </div>
        )}

        {/* Main split body */}
        <div className="flex min-h-0 flex-1 overflow-hidden">
          {/* File list sidebar */}
          <aside className="ag-scroll hidden w-64 shrink-0 overflow-y-auto overscroll-contain border-r border-line bg-card p-2 @3xl:block" data-file-viewer-list>
            {changesQuery.isLoading ? (
              <SkeletonLines count={5} className="p-2" />
            ) : files.length === 0 ? (
              <p className="px-2 py-3 text-xs text-dim">{t("agents.files.noChanges")}</p>
            ) : (
              <ul className="space-y-0.5">
                {files.map((f) => {
                  const meta = STATUS_META[f.status];
                  const selected = f.path === activePath;
                  const baseName = f.path.split("/").pop() ?? f.path;
                  const dirName = f.path.includes("/") ? f.path.slice(0, f.path.lastIndexOf("/")) : "";
                  return (
                    <li key={f.path}>
                      <button
                        type="button"
                        onClick={() => onSelectTarget({ path: f.path })}
                        aria-current={selected || undefined}
                        title={f.path}
                        className={`flex h-11 w-full items-center gap-2 rounded-lg px-2.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset ${
                          selected ? "bg-fill text-ink" : "text-ink hover:bg-fill"
                        }`}
                        data-file-item={f.path}
                      >
                        <span className={`w-3.5 shrink-0 font-mono text-xs font-semibold ${meta.tone}`}>{meta.code}</span>
                        <span className="min-w-0 flex-1">
                          <span className="block truncate font-mono text-xs font-medium">{baseName}</span>
                          {dirName && <span className="block truncate font-mono text-xs text-dim">{dirName}</span>}
                        </span>
                        {(f.additions !== null || f.deletions !== null) && (
                          <span className="flex shrink-0 items-center gap-1 font-mono text-xs tabular-nums">
                            {f.additions ? <span className="text-good">+{f.additions}</span> : null}
                            {f.deletions ? <span className="text-bad">-{f.deletions}</span> : null}
                          </span>
                        )}
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </aside>

          {/* Code / Diff pane */}
          <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
            {activePath && (
              <div className="flex h-10 shrink-0 items-center gap-2 border-b border-line bg-card px-4 text-xs">
                <FileCode2 size={14} className="shrink-0 text-dim" aria-hidden />
                <span className="min-w-0 flex-1 truncate font-mono text-ink" title={activePath}>
                  {activePath}
                  {target?.line ? `:${target.line}${target.endLine && target.endLine > target.line ? `-${target.endLine}` : ""}` : ""}
                </span>
                {(file?.truncated || (effectiveMode === "diff" && file?.diffTruncated)) && (
                  <Badge variant="warn" className="shrink-0">
                    {t("agents.files.truncated")}
                  </Badge>
                )}
              </div>
            )}

            <div className="ag-scroll min-h-0 flex-1 overflow-auto overscroll-contain bg-canvas">
              {changesQuery.error ? (
                <Empty
                  icon={AlertCircle}
                  title={t("agents.loadFailed")}
                  text={changesQuery.error.message}
                  action={<Button onClick={() => void changesQuery.refetch()}>{t("connectors.retry")}</Button>}
                />
              ) : changesQuery.data?.available === false ? (
                <Empty icon={FileText} title={t("agents.files.unavailable")} />
              ) : !activePath ? (
                <Empty icon={FileDiff} title={t("agents.files.noChanges")} />
              ) : fileQuery.isLoading ? (
                <SkeletonLines count={8} className="p-6" />
              ) : fileQuery.error ? (
                <Empty
                  icon={AlertCircle}
                  title={t("agents.loadFailed")}
                  text={fileQuery.error.message}
                  action={<Button onClick={() => void fileQuery.refetch()}>{t("connectors.retry")}</Button>}
                />
              ) : !file || (!file.exists && !file.diff) ? (
                <Empty icon={FileText} title={t("agents.files.notFound")} />
              ) : file.binary ? (
                <Empty icon={FileText} title={t("agents.files.binary")} />
              ) : effectiveMode === "diff" ? (
                file.diff ? (
                  <UnifiedDiffView diff={file.diff} />
                ) : (
                  <Empty icon={FileDiff} title={t("agents.files.noDiff")} />
                )
              ) : (
                <CodeContentView content={file.content ?? ""} highlightStart={target?.line} highlightEnd={target?.endLine ?? target?.line} />
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

function UnifiedDiffView({ diff }: { diff: string }) {
  const lines = diff.split("\n");
  return (
    <div className="min-w-full py-2 font-mono text-xs leading-5" data-diff-content>
      {lines.map((line, i) => {
        const isHunk = line.startsWith("@@");
        const isMeta = line.startsWith("diff --git") || line.startsWith("index ") || line.startsWith("--- ") || line.startsWith("+++ ") || line.startsWith("new file mode");
        const isAdd = !isMeta && line.startsWith("+");
        const isDel = !isMeta && line.startsWith("-");
        const rowClass = isAdd
          ? "bg-good/10 text-ink"
          : isDel
            ? "bg-bad/10 text-ink"
            : isHunk
              ? "bg-fill text-dim font-medium"
              : isMeta
                ? "text-dim"
                : "text-ink";
        return (
          <div key={i} className={`flex px-4 whitespace-pre ${rowClass}`}>
            <span className="w-10 shrink-0 pr-3 text-right text-dim/60 select-none tabular-nums">{i + 1}</span>
            <span className="min-w-0 flex-1">{line || " "}</span>
          </div>
        );
      })}
    </div>
  );
}

function CodeContentView({ content, highlightStart, highlightEnd }: { content: string; highlightStart?: number; highlightEnd?: number }) {
  const targetRef = useRef<HTMLDivElement>(null);
  const lines = content.split("\n");

  useEffect(() => {
    if (highlightStart && targetRef.current) {
      targetRef.current.scrollIntoView({ block: "center", behavior: "smooth" });
    }
  }, [highlightStart, content]);

  return (
    <div className="min-w-full py-2 font-mono text-xs leading-5" data-file-content>
      {lines.map((line, i) => {
        const num = i + 1;
        const active = Boolean(highlightStart && num >= highlightStart && num <= (highlightEnd ?? highlightStart));
        return (
          <div
            key={num}
            ref={num === highlightStart ? targetRef : undefined}
            data-line={num}
            data-line-active={active || undefined}
            className={`flex px-4 whitespace-pre ${active ? "border-l-2 border-accent bg-accent/10 text-ink" : "text-ink"}`}
          >
            <span className="w-12 shrink-0 pr-4 text-right text-dim/60 select-none tabular-nums">{num}</span>
            <span className="min-w-0 flex-1">{line || " "}</span>
          </div>
        );
      })}
    </div>
  );
}
