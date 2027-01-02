import { createContext, Fragment, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { AlertCircle, ChevronRight, FileDiff, FileText, FolderTree, GitBranch, GitCommitHorizontal, Search, TextQuote, X } from "lucide-react";
import { t, type WorkspaceChangedFile, type WorkspaceChangesResponse, type WorkspaceFileDetail, type WorkspaceTreeResponse } from "@nootion/shared";
import { SkeletonLines } from "../components/Skeleton";
import { highlightLines, isLoaded, languageForPath, loadLanguage } from "../editor/codeLanguages";
import { api } from "../lib/api";
import { useShown } from "../lib/shown";
import { Badge } from "../ui/badge";
import { Empty } from "../ui/empty";
import { spacePath } from "./data";
import { matchFiles, wholePath, type FileLinkTarget } from "./fileLinks";
import { Button, IconButton, Picker, Segments } from "./parts";
import { PaneResizeHandle, usePaneState } from "./pane";
import { FileTypeIcon, RichText } from "./RichText";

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

/** Whose workspace: that of a task or a conversation; of one not begun yet ("new"), that of its project. */
export type FileScope = { kind: "task"; id: string; repository?: string } | { kind: "chat"; id: string; projectId?: string | null; repository?: string; projectHistory?: boolean };

const pathIn = (spaceId: string, scope: FileScope, what: string, query: Record<string, string | null | undefined> = {}) => {
  const all = Object.entries({
    ...query,
    ...(scope.kind === "chat" && scope.id === "new" ? { projectId: scope.projectId, repository: scope.repository, history: scope.projectHistory ? "1" : undefined } : {}),
    ...(query.repo || (scope.kind === "chat" && scope.id !== "new" && scope.repository) ? { repo: query.repo ?? (scope.kind === "chat" ? scope.repository : undefined) } : {}),
  }).filter(([, v]) => v) as [string, string][];
  return spacePath(spaceId, `/${scope.kind}s/${scope.id}/${what}${all.length ? `?${new URLSearchParams(all)}` : ""}`);
};
const scopeKey = (scope: FileScope) => `${scope.kind}:${scope.id}:${(scope.kind === "chat" && scope.projectId) || ""}:${scope.repository || ""}:${scope.kind === "chat" && !!scope.projectHistory}`;

/** All files of the workspace. */
export const useWorkspaceTree = (spaceId: string, scope: FileScope, enabled = true) =>
  useQuery({
    queryKey: ["agents", spaceId, "workspace-tree", scopeKey(scope)],
    queryFn: () => api<WorkspaceTreeResponse>(pathIn(spaceId, scope, "tree")),
    enabled,
    staleTime: 30_000,
    retry: false,
  });

const ROW =
  "flex h-8 w-full items-center gap-1.5 rounded-lg pr-2 text-left text-sm text-ink outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset";
const NO_FILES: string[] = [];
const MAX_FOUND = 200;

interface Folder {
  folders: Map<string, Folder>;
  files: string[];
}
function foldersOf(files: string[]): Folder {
  const root: Folder = { folders: new Map(), files: [] };
  for (const file of files) {
    let at = root;
    for (const name of file.split("/").slice(0, -1)) {
      let next = at.folders.get(name);
      if (!next) at.folders.set(name, (next = { folders: new Map(), files: [] }));
      at = next;
    }
    at.files.push(file);
  }
  return root;
}
const above = (file: string | null) =>
  (file ?? "")
    .split("/")
    .slice(0, -1)
    .map((_, i, all) => all.slice(0, i + 1).join("/"));

/** The files of a workspace as an editor shows them, folders closed until opened; what is typed narrows them down to a list. */
function FileTree({
  files,
  changed,
  active,
  typed,
  onPick,
}: {
  files: string[];
  changed: Map<string, WorkspaceChangedFile>;
  active: string | null;
  typed: string;
  onPick: (path: string) => void;
}) {
  const root = useMemo(() => foldersOf(files), [files]);
  const [open, setOpen] = useState<Set<string>>(() => new Set(above(active)));
  useEffect(() => setOpen((now) => new Set([...now, ...above(active)])), [active]);
  const found = useMemo(() => (typed.trim() ? matchFiles(files, typed, MAX_FOUND) : null), [files, typed]);

  const fileRow = (path: string, depth: number, whole?: boolean) => {
    const status = changed.get(path)?.status;
    const name = path.split("/").pop();
    return (
      <li key={path}>
        <button
          type="button"
          onClick={() => onPick(path)}
          aria-current={path === active || undefined}
          title={path}
          style={{ paddingLeft: 10 + depth * 12 }}
          className={`${ROW} ${path === active ? "bg-fill" : "hover:bg-fill"}`}
          data-tree-file={path}
        >
          <FileTypeIcon path={path} className="w-7" />
          <span className={`truncate ${whole ? "max-w-3/4 shrink-0" : "min-w-0 flex-1"}`}>{name}</span>
          {whole && <span className="min-w-0 flex-1 truncate text-xs text-dim">{path.split("/").slice(0, -1).join("/")}</span>}
          {status && <span className={`shrink-0 font-mono text-xs font-semibold ${STATUS_META[status].tone}`}>{STATUS_META[status].code}</span>}
        </button>
      </li>
    );
  };
  const folderRows = (folder: Folder, at: string, depth: number): ReactNode[] => [
    ...[...folder.folders].map(([name, inner]) => {
      const path = at ? `${at}/${name}` : name;
      const shown = open.has(path);
      return (
        <li key={`${path}/`}>
          <button
            type="button"
            onClick={() =>
              setOpen((now) => {
                const next = new Set(now);
                if (!next.delete(path)) next.add(path);
                return next;
              })
            }
            aria-expanded={shown}
            title={path}
            style={{ paddingLeft: 10 + depth * 12 }}
            className={`${ROW} hover:bg-fill`}
            data-tree-folder={path}
          >
            <span className="flex w-7 shrink-0 justify-center text-dim">
              <ChevronRight size={14} className={`transition-transform ${shown ? "rotate-90" : ""}`} aria-hidden />
            </span>
            <span className="min-w-0 flex-1 truncate">{name}</span>
          </button>
          {shown && <ul>{folderRows(inner, path, depth + 1)}</ul>}
        </li>
      );
    }),
    ...folder.files.map((path) => fileRow(path, depth)),
  ];
  if (found)
    return found.length ? <ul>{found.map((path) => fileRow(path, 0, true))}</ul> : <p className="px-2 py-3 text-xs text-dim">{t("agents.files.noMatch")}</p>;
  return <ul>{folderRows(root, "", 0)}</ul>;
}

/** The lines of the open file that are selected. */
function selectedLines(within: HTMLElement | null): { line: number; endLine: number } | null {
  const selection = window.getSelection();
  if (!within || !selection || selection.isCollapsed || !selection.rangeCount) return null;
  const lineOf = (node: Node | null) => {
    const row = (node instanceof Element ? node : node?.parentElement)?.closest<HTMLElement>("[data-line]");
    return row && within.contains(row) ? Number(row.dataset.line) : null;
  };
  const [a, b] = [lineOf(selection.anchorNode), lineOf(selection.focusNode)];
  return a && b ? { line: Math.min(a, b), endLine: Math.max(a, b) } : null;
}

/** Longer than this, a quote is only its place: the agent reads the lines itself. */
const MAX_QUOTE = 4000;

/** Whether a file path is a Markdown document that supports rendered preview. */
export const isMarkdownPath = (path: string | null | undefined): boolean => /\.mdx?$/i.test(path ?? "");

/** What goes into a message for some lines of a file, or for all of it. */
export function quoteOf(path: string, content: string | null, lines: { line: number; endLine: number } | null): string {
  if (!lines) return `\`${path}\` `;
  const place = `\`${path}:${lines.line}${lines.endLine > lines.line ? `-${lines.endLine}` : ""}\``;
  const code = (content ?? "")
    .split("\n")
    .slice(lines.line - 1, lines.endLine)
    .join("\n");
  return code.trim() && code.length <= MAX_QUOTE && !code.includes("```") ? `${place}\n\`\`\`\n${code}\n\`\`\`\n` : `${place} `;
}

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
  onQuote,
  repositoryPicker,
  repositories = [],
}: {
  spaceId: string;
  scope: FileScope;
  open: boolean;
  target: FileLinkTarget | null;
  onSelectTarget: (next: FileLinkTarget | null) => void;
  onClose: () => void;
  /** Puts the file, or the lines selected in it, into the message being written. */
  onQuote?: (text: string) => void;
  repositoryPicker?: ReactNode;
  /** Project repositories; the switcher appears only when there is more than one. */
  repositories?: string[];
}) {
  const shown = useShown();
  const [viewport, setViewport] = useState(() => globalThis.innerWidth || 1024);
  useEffect(() => {
    if (!open || !shown) return;
    const resize = () => setViewport(window.innerWidth);
    resize();
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, [open, shown]);
  const pane = usePaneState("nootion-workspace-files", { min: 640, max: Number.MAX_SAFE_INTEGER, defaultWidth: 1024 });
  const drawer = { ...pane, min: Math.min(640, viewport), max: viewport, width: Math.min(pane.width, viewport) };
  const [commit, setCommit] = useState("");
  /** What was chosen by hand, for the file it was chosen for. */
  const [chosen, setChosen] = useState<{ of: string; mode: "diff" | "content" } | null>(null);
  const [mdView, setMdView] = useState<{ of: string; view: "preview" | "source" } | null>(null);
  const [listed, setListed] = useState<"changed" | "all" | null>(null);
  const [typed, setTyped] = useState("");
  const [lines, setLines] = useState<{ line: number; endLine: number } | null>(null);
  const code = useRef<HTMLDivElement>(null);
  const fallbackRepo = scope.repository || repositories[0] || "";
  const [repo, setRepo] = useState(fallbackRepo);

  const baseScopeKey = scopeKey(scope);
  const currentScopeKey = `${baseScopeKey}:${repo}`;
  useEffect(() => {
    setCommit("");
    setChosen(null);
    setListed(null);
    setRepo(fallbackRepo);
  }, [baseScopeKey, fallbackRepo]);

  const projectHistory = scope.kind === "chat" && scope.projectHistory;
  const history = useInfiniteQuery({
    queryKey: ["agents", spaceId, "workspace-history", currentScopeKey],
    queryFn: ({ pageParam }) => api<WorkspaceChangesResponse>(pathIn(spaceId, scope, "files", { historyOffset: String(pageParam), repo })),
    initialPageParam: 0,
    getNextPageParam: (page) => page.nextHistoryOffset,
    enabled: open && !!projectHistory,
  });
  const selectedChanges = useQuery({
    queryKey: ["agents", spaceId, scope.kind, scope.id, "workspace-files", currentScopeKey, commit],
    queryFn: () => api<WorkspaceChangesResponse>(pathIn(spaceId, scope, "files", { commit, repo })),
    enabled: open && (!projectHistory || !!commit),
  });
  const changesQuery = projectHistory && !commit
    ? { ...history, data: history.data?.pages[0], error: history.isFetchNextPageError ? null : history.error }
    : selectedChanges;
  const historyPicker = {
    // Always there for a history: without it the picker goes back to its own short window, and the scroll position is lost.
    onReachEnd: projectHistory
      ? () => {
          if (history.hasNextPage && !history.isFetching && !history.isFetchNextPageError) void history.fetchNextPage({ cancelRefetch: false });
        }
      : undefined,
    endStatus: history.isFetchNextPageError
      ? <Button onClick={() => void history.fetchNextPage()}>{t("agents.chat.outputsRetry")}</Button>
      : history.isFetchingNextPage ? <div role="status" className="flex h-8 items-center px-2.5 text-xs text-dim">{t("common.loading")}</div> : undefined,
  };
  const treeScope = scope.kind === "chat" ? { ...scope, repository: repo || scope.repository } : scope;
  const treeQuery = useQuery({
    queryKey: ["agents", spaceId, "workspace-tree", currentScopeKey],
    queryFn: () => api<WorkspaceTreeResponse>(pathIn(spaceId, treeScope, "tree", { repo })),
    enabled: open,
    staleTime: 30_000,
    retry: false,
  });
  const tree = treeQuery.data?.files ?? NO_FILES;

  const files = changesQuery.data?.files ?? [];
  const changed = useMemo(() => new Map((changesQuery.data?.files ?? []).map((f) => [f.path, f])), [changesQuery.data]);
  const commits = projectHistory
    ? [...new Map(history.data?.pages.flatMap((page) => page.commits.map((item) => [item.id, item] as const))).values()]
    : changesQuery.data?.commits ?? [];
  const diffMode = changesQuery.data?.diffMode;
  const resolvedCommit = changesQuery.data?.resolvedCommit ?? null;
  const hasUncommitted = changesQuery.data?.hasUncommitted;
  const targetPath = useMemo(() => target && wholePath(tree, target.path), [tree, target]);
  const activePath = targetPath ?? files[0]?.path ?? null;
  const effectiveCommit = commit || (diffMode === "commit" && activePath && changed.has(activePath) ? (resolvedCommit?.id ?? "") : "");

  // Close on Escape.
  useEffect(() => {
    if (!open || !shown) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, shown, onClose]);

  const fileQuery = useQuery({
    queryKey: ["agents", spaceId, scope.kind, scope.id, "workspace-file", currentScopeKey, activePath, effectiveCommit],
    queryFn: async () => (await api<{ file: WorkspaceFileDetail }>(pathIn(spaceId, scope, "file", { path: activePath, commit: effectiveCommit, repo }))).file,
    enabled: open && Boolean(activePath) && (changesQuery.data?.available !== false || Boolean(target)),
  });

  const file = fileQuery.data;
  // A line is found in the file; else what changed is shown, where something did. What one chooses then holds for this file.
  const shownFile = `${activePath}:${target?.line ?? ""}:${effectiveCommit}`;
  // A file that did not change here opens on its text: its diff is only of the last commit that touched it.
  const unchanged = !!activePath && !!changesQuery.data && !changed.has(activePath);
  const mode =
    chosen?.of === shownFile
      ? chosen.mode
      : target?.line || (activePath ? file && (!file.diff || unchanged) : !changesQuery.isLoading && tree.length > 0)
        ? "content"
        : "diff";
  const isMarkdown = mode === "content" && isMarkdownPath(activePath);
  const markdownView = mdView?.of === shownFile ? mdView.view : target?.line ? "source" : "preview";
  const list = listed ?? (changesQuery.data && !files.length ? "all" : "changed");
  const noDiff = t(commit || diffMode === "commit" ? "agents.files.noDiff" : "agents.files.noUncommitted");
  const shownDiffCommit = file?.diffCommit ?? (diffMode === "commit" ? resolvedCommit : null);

  const quotes = !!onQuote;
  // Lines selected in one file or view say nothing of the next.
  useEffect(() => {
    setLines(null);
    if (!open || !shown || !quotes || (isMarkdown && markdownView === "preview")) return;
    const look = () => setLines(selectedLines(code.current));
    document.addEventListener("selectionchange", look);
    return () => document.removeEventListener("selectionchange", look);
  }, [open, shown, activePath, quotes, isMarkdown, markdownView]);

  if (!open) return null;

  const defaultCommitLabel =
    hasUncommitted === false && diffMode === "commit" && resolvedCommit
      ? t("agents.files.latestCommit", { commit: resolvedCommit.id.slice(0, 7) })
      : t("agents.files.allChanges");
  const commitOptions = [{ value: "", label: defaultCommitLabel }, ...commits.map((c) => ({ value: c.id, label: `${c.id.slice(0, 7)} ${c.title}` }))];

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-ink/25" onClick={onClose} data-file-viewer>
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t("agents.files.workspace")}
        onClick={(e) => e.stopPropagation()}
        style={{ width: drawer.width }}
        className={`@container relative flex h-full max-w-full flex-col border-l border-line bg-canvas ${drawer.resizing ? "select-none" : ""}`}
      >
        <PaneResizeHandle edge="left" pane={drawer} label={t("panel.resize")} data-workspace-resize="" />
        {/* Fixed-height drawer header */}
        <div className="flex h-12 shrink-0 items-center gap-2 border-b border-line bg-card px-3">
          <FolderTree size={16} className="shrink-0 text-dim" aria-hidden />
          <h2 className="min-w-0 truncate text-sm font-semibold text-ink">{t("agents.files.workspace")}</h2>
          {repositoryPicker}
          {repositories.length > 1 && (
            <div className="hidden max-w-44 min-w-0 @xl:flex">
              <Picker
                label={t("agents.project.repository")}
                className="mx-0 h-8 max-w-full min-w-0"
                options={repositories.map((value) => ({ value, label: value }))}
                value={repo}
                onChange={([value]) => {
                  if (!value) return;
                  setRepo(value);
                  setCommit("");
                  setChosen(null);
                  setListed(null);
                  onSelectTarget(null);
                }}
              />
            </div>
          )}
          {changesQuery.data?.branch && (
            <Badge className="hidden shrink-0 font-mono @xl:inline-flex">
              <GitBranch size={12} className="mr-1" aria-hidden />
              {changesQuery.data.branch.replace(/^agent\//, "")}
            </Badge>
          )}
          {commits.length > 0 && (
            <div className="hidden max-w-56 min-w-0 @xl:flex">
              <Picker
                bare
                arrow
                className="mx-0 h-8 max-w-full min-w-0"
                label={defaultCommitLabel}
                options={commitOptions}
                {...historyPicker}
                value={commit}
                onChange={([v = ""]) => {
                  setCommit(v);
                  setChosen(null);
                  setListed("changed");
                  onSelectTarget(null);
                }}
              />
            </div>
          )}
          <div className="min-w-0 flex-1" />
          <Segments
            label={t("agents.files.diff")}
            options={[
              { value: "diff", label: t("agents.files.diff") },
              { value: "content", label: t("agents.files.content") },
            ]}
            value={mode}
            onChange={(next) => setChosen({ of: shownFile, mode: next })}
          />
          <IconButton label={t("agents.files.close")} onClick={onClose} className="size-8 rounded-lg" data-file-viewer-close="">
            <X size={16} />
          </IconButton>
        </div>

        {repositories.length > 1 && (
          <div className="flex h-10 shrink-0 items-center border-b border-line bg-card px-3 @xl:hidden">
            <Picker
              label={t("agents.project.repository")}
              className="mx-0 h-8 w-full min-w-0"
              options={repositories.map((value) => ({ value, label: value }))}
              value={repo}
              onChange={([value]) => {
                if (!value) return;
                setRepo(value);
                setCommit("");
                setChosen(null);
                setListed(null);
                onSelectTarget(null);
              }}
            />
          </div>
        )}

        {/* Narrow: commit selector when commits exist */}
        {commits.length > 0 && (
          <div className="flex h-10 shrink-0 items-center border-b border-line bg-card px-3 @xl:hidden">
            <Picker
              bare
              arrow
              className="mx-0 h-8 w-full min-w-0"
              label={defaultCommitLabel}
              options={commitOptions}
              {...historyPicker}
              value={commit}
              onChange={([v = ""]) => {
                setCommit(v);
                setChosen(null);
                setListed("changed");
                onSelectTarget(null);
              }}
            />
          </div>
        )}

        {/* Narrow: the files in a list to search */}
        {(tree.length > 0 || files.length > 0) && (
          <div className="flex h-10 shrink-0 items-center border-b border-line bg-card px-3 @3xl:hidden">
            <Picker
              bare
              arrow
              search
              className="mx-0 h-8 w-full min-w-0"
              label={t("agents.files.workspace")}
              placeholder={t("agents.files.pick")}
              options={[
                ...files.map((f) => ({ value: f.path, label: f.path, group: t("agents.files.changes") })),
                ...tree.filter((p) => !changed.has(p)).map((p) => ({ value: p, label: p, group: t("agents.files.all") })),
              ]}
              value={activePath ?? ""}
              onChange={([p]) => p && onSelectTarget({ path: p })}
            />
          </div>
        )}

        {/* Main split body */}
        <div className="flex min-h-0 flex-1 overflow-hidden">
          {/* What changed, or all files; what is typed narrows both down */}
          <aside className="hidden w-72 shrink-0 flex-col border-r border-line bg-card @3xl:flex" data-file-viewer-list={list}>
            <div className="shrink-0 space-y-2 border-b border-line px-3 py-2">
              <Segments
                className="w-full"
                label={t("agents.files.workspace")}
                options={[
                  { value: "changed", label: t("agents.files.changes") },
                  { value: "all", label: t("agents.files.all") },
                ]}
                value={list}
                onChange={setListed}
              />
              <label className="flex h-8 items-center gap-2 rounded-lg bg-fill px-2.5 text-dim focus-within:ring-2 focus-within:ring-accent">
                <Search size={14} className="shrink-0" aria-hidden />
                <input
                  value={typed}
                  onChange={(e) => setTyped(e.target.value)}
                  placeholder={t("agents.files.filter")}
                  aria-label={t("agents.files.filter")}
                  className="min-w-0 flex-1 bg-transparent text-sm text-ink outline-none placeholder:text-dim"
                  data-tree-filter
                />
              </label>
            </div>
            <div className="ag-scroll min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain px-3 py-2">
              {(list === "all" ? treeQuery : changesQuery).isLoading ? (
                <SkeletonLines count={5} className="p-2" />
              ) : list === "all" ? (
                treeQuery.error ? (
                  <p className="px-2 py-3 text-xs text-dim">{treeQuery.error.message}</p>
                ) : (
                  <>
                    <FileTree files={tree} changed={changed} active={activePath} typed={typed} onPick={(path) => onSelectTarget({ path })} />
                    {treeQuery.data?.truncated && <p className="px-2 py-3 text-xs text-dim">{t("agents.files.partial", { count: tree.length })}</p>}
                  </>
                )
              ) : files.length === 0 ? (
                <p className="px-2 py-3 text-xs text-dim">{noDiff}</p>
              ) : (
                <>
                  {diffMode === "commit" && resolvedCommit && (
                    <div
                      className="mb-1.5 flex h-7 items-center gap-1.5 rounded-lg bg-fill px-2 text-xs text-dim"
                      title={`${resolvedCommit.id} ${resolvedCommit.title}`}
                      data-diff-commit-banner
                    >
                      <GitCommitHorizontal size={13} className="shrink-0" aria-hidden />
                      <span className="shrink-0 font-mono text-ink">{resolvedCommit.id.slice(0, 7)}</span>
                      {resolvedCommit.title && <span className="min-w-0 flex-1 truncate">{resolvedCommit.title}</span>}
                    </div>
                  )}
                  <ul className="space-y-0.5">
                    {matchFiles(
                      files.map((f) => f.path),
                      typed,
                      files.length,
                    ).map((path) => {
                      const f = changed.get(path)!;
                      const meta = STATUS_META[f.status];
                      const dirName = path.split("/").slice(0, -1).join("/");
                      return (
                        <li key={path}>
                          <button
                            type="button"
                            onClick={() => onSelectTarget({ path })}
                            aria-current={path === activePath || undefined}
                            title={path}
                            className={`flex h-11 w-full items-center gap-2 rounded-lg px-2 text-left text-ink outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset ${
                              path === activePath ? "bg-fill" : "hover:bg-fill"
                            }`}
                            data-file-item={path}
                          >
                            <FileTypeIcon path={path} className="w-7" />
                            <span className="min-w-0 flex-1">
                              <span className="block truncate text-sm">{path.split("/").pop()}</span>
                              <span className="block h-4 truncate text-xs text-dim">{dirName}</span>
                            </span>
                            <span className="flex shrink-0 items-center gap-1 font-mono text-xs tabular-nums">
                              {f.additions != null ? <span className="text-good">+{f.additions}</span> : null}
                              {f.deletions != null ? <span className="text-bad">-{f.deletions}</span> : null}
                              <span className={`font-semibold ${meta.tone}`}>{meta.code}</span>
                            </span>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                </>
              )}
            </div>
          </aside>

          {/* Code / Diff pane */}
          <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
            {activePath && (
              <div className="flex min-h-10 shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-line bg-card px-3 py-1.5 text-xs @xl:h-10 @xl:flex-nowrap @xl:px-4 @xl:py-0">
                <FileTypeIcon path={activePath} />
                <span className="min-w-0 flex-1 truncate font-mono text-ink" title={activePath}>
                  {activePath}
                  {target?.line ? `:${target.line}${target.endLine && target.endLine > target.line ? `-${target.endLine}` : ""}` : ""}
                </span>
                {mode === "diff" && shownDiffCommit && (
                  <Badge
                    className="hidden shrink-0 font-mono @md:inline-flex"
                    title={`${shownDiffCommit.id} ${shownDiffCommit.title}`}
                    data-file-diff-commit={shownDiffCommit.id}
                  >
                    <GitCommitHorizontal size={12} className="mr-1" aria-hidden />
                    {shownDiffCommit.id.slice(0, 7)}
                  </Badge>
                )}
                {(file?.truncated || (mode === "diff" && file?.diffTruncated)) && (
                  <Badge variant="warn" className="shrink-0">
                    {t("agents.files.truncated")}
                  </Badge>
                )}
                {isMarkdown && file && file.exists && !file.binary && (
                  <Segments
                    label={t("agents.files.preview")}
                    options={[
                      { value: "preview", label: t("agents.files.preview"), data: "md-preview" },
                      { value: "source", label: t("agents.files.source"), data: "md-source" },
                    ]}
                    value={markdownView}
                    onChange={(next) => setMdView({ of: shownFile, view: next })}
                  />
                )}
                {onQuote && (
                  <button
                    type="button"
                    // The selection stays while it is pressed.
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => onQuote(quoteOf(activePath, file?.content ?? null, lines))}
                    aria-label={t("agents.files.quote")}
                    title={t("agents.files.quote")}
                    className="flex h-7 shrink-0 items-center gap-1.5 rounded-lg px-2 text-xs font-medium whitespace-nowrap text-link outline-none hover:bg-fill focus-visible:ring-2 focus-visible:ring-accent"
                    data-file-quote
                  >
                    <TextQuote size={14} aria-hidden />
                    <span className="@max-sm:hidden">{t("agents.files.quote")}</span>
                    {lines && <span className="tabular-nums">{lines.endLine > lines.line ? `L${lines.line}–${lines.endLine}` : `L${lines.line}`}</span>}
                  </button>
                )}
              </div>
            )}

            <div ref={code} className="ag-scroll min-h-0 flex-1 overflow-auto overscroll-contain bg-canvas">
              {changesQuery.error ? (
                <Empty
                  icon={AlertCircle}
                  title={t("agents.loadFailed")}
                  text={changesQuery.error.message}
                  action={<Button onClick={() => void changesQuery.refetch()}>{t("connectors.retry")}</Button>}
                />
              ) : changesQuery.data?.available === false && !target ? (
                <Empty icon={FileText} title={t(repo && repositories.length > 1 ? "agents.files.repoMissing" : "agents.files.unavailable")} />
              ) : !activePath ? (
                <Empty icon={mode === "diff" ? FileDiff : FileText} title={mode === "diff" ? noDiff : t("agents.files.pick")} />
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
              ) : mode === "diff" ? (
                file.diff ? (
                  <UnifiedDiffView diff={file.diff} />
                ) : (
                  <Empty icon={FileDiff} title={noDiff} />
                )
              ) : isMarkdown && markdownView === "preview" ? (
                <MarkdownPreviewView content={file.content ?? ""} onOpenFile={(next) => onSelectTarget(next)} />
              ) : (
                <CodeContentView path={activePath} content={file.content ?? ""} highlightStart={target?.line} highlightEnd={target?.endLine ?? target?.line} />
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
    <div className="w-max min-w-full py-2 font-mono text-xs leading-5" data-diff-content>
      {lines.map((line, i) => {
        const isHunk = line.startsWith("@@");
        const isMeta =
          line.startsWith("diff --git") || line.startsWith("index ") || line.startsWith("--- ") || line.startsWith("+++ ") || line.startsWith("new file mode");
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
          <div key={i} className={`flex px-2.5 whitespace-pre @xl:px-4 ${rowClass}`}>
            <span className="w-8 shrink-0 pr-2 text-right text-dim/60 select-none tabular-nums @xl:w-10 @xl:pr-3">{i + 1}</span>
            <span className="flex-1">{line || " "}</span>
          </div>
        );
      })}
    </div>
  );
}

export function MarkdownPreviewView({ content, onOpenFile }: { content: string; onOpenFile?: (target: FileLinkTarget) => void }) {
  return (
    <div className="mx-auto max-w-3xl px-4 py-4 text-ink @xl:px-6 @xl:py-6" data-markdown-preview>
      <RichText text={content} onOpenFile={onOpenFile} />
    </div>
  );
}

export function CodeContentView({
  path,
  content,
  highlightStart,
  highlightEnd,
}: {
  path?: string;
  content: string;
  highlightStart?: number;
  highlightEnd?: number;
}) {
  const targetRef = useRef<HTMLDivElement>(null);
  const lang = useMemo(() => languageForPath(path), [path]);
  const [loadedLang, setLoadedLang] = useState<string | null>(() => (lang && isLoaded(lang) ? lang : null));

  useEffect(() => {
    if (!lang) {
      setLoadedLang(null);
      return;
    }
    if (isLoaded(lang)) {
      setLoadedLang(lang);
      return;
    }
    let cancelled = false;
    void loadLanguage(lang).then(() => {
      if (!cancelled && isLoaded(lang)) setLoadedLang(lang);
    });
    return () => {
      cancelled = true;
    };
  }, [lang]);

  const lines = useMemo(() => content.split("\n"), [content]);
  const highlighted = useMemo(() => (loadedLang === lang ? highlightLines(content, lang) : null), [content, lang, loadedLang]);

  useEffect(() => {
    if (highlightStart && targetRef.current) {
      targetRef.current.scrollIntoView({ block: "center", behavior: "smooth" });
    }
  }, [highlightStart, content]);

  return (
    <div className="ag-code w-max min-w-full py-2 font-mono text-xs leading-5" data-file-content data-language={lang ?? undefined}>
      {lines.map((line, i) => {
        const num = i + 1;
        const active = Boolean(highlightStart && num >= highlightStart && num <= (highlightEnd ?? highlightStart));
        const tokens = highlighted?.[i];
        return (
          <div
            key={num}
            ref={num === highlightStart ? targetRef : undefined}
            data-line={num}
            data-line-active={active || undefined}
            className={`flex px-2.5 whitespace-pre text-ink @xl:px-4 ${active ? "bg-accent/10" : ""}`}
          >
            <span className="w-9 shrink-0 pr-2.5 text-right text-dim/60 select-none tabular-nums @xl:w-12 @xl:pr-4">{num}</span>
            <span className="flex-1">
              {tokens && tokens.length > 0
                ? tokens.map((tok, j) =>
                    tok.className ? (
                      <span key={j} className={tok.className}>
                        {tok.text}
                      </span>
                    ) : (
                      <Fragment key={j}>{tok.text}</Fragment>
                    ),
                  )
                : line || " "}
            </span>
          </div>
        );
      })}
    </div>
  );
}
