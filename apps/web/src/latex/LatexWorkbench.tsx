import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { useNavigate } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  History,
  Loader2,
  Lock,
  LockOpen,
  MessageSquare,
  MoreHorizontal,
  PanelLeft,
  PanelRight,
  Play,
  Share2,
  Trash2,
  X,
} from "lucide-react";
import {
  atLeast,
  parseLatexCommentAnchor,
  t,
  type LatexCompile,
  type LatexCompiler,
  type LatexProblem,
  type PageDetail,
  type PageSummary,
} from "@nootion/shared";
import { api } from "../lib/api";
import { useSession } from "../lib/session";
import { keys, useRefreshPages, useWorkspacePages } from "../lib/queries";
import { PageGlyph } from "../lib/icons";
import { focusTitle, takeNewPage, useNameNewPages } from "../lib/newPage";
import { pageTitle } from "../lib/tree";
import { confirmTrash, offerUndo, restore } from "../lib/undo";
import { MenuButton } from "../components/SidebarLayout";
import { MoreMenu } from "../components/MoreMenu";
import { ShareDialog } from "../components/ShareDialog";
import { isMac } from "../components/QuickCapture";
import { Button } from "../ui/button";
import { Empty } from "../ui/empty";
import {
  compileLatexProject,
  createLatexFolder,
  deleteLatexFile,
  importLatexZip,
  latexKeys,
  moveLatexFile,
  saveLatexFile,
  synctexForward,
  synctexReverse,
  updateLatexSettings,
  uploadLatexFile,
  useLatexFile,
  useLatexProject,
} from "./api";
import { useComments } from "../comments/queries";
import { LatexCommentsPanel } from "./LatexCommentsPanel";
import { LatexCompilerMenu } from "./LatexCompilerMenu";
import { LatexEditor, type EditorLineComment, type InlineCommentDraft, type JumpTarget, type LatexEditorHandle } from "./LatexEditor";
import { LatexFileTree } from "./LatexFileTree";
import { LatexHistoryDialog } from "./LatexHistoryDialog";
import { LatexOutline } from "./LatexOutline";
import { LatexPreview, type LatexPreviewHandle, type PdfSyncTarget } from "./LatexPreview";
import { baseName, getCompileStaleState, isTexFile, joinLatexPath, resolveCompileTarget, resolveProblemFile } from "./tree";

const TREE_WIDTH_KEY = "nootion.latex.treeWidth";
const PREVIEW_RATIO_KEY = "nootion.latex.previewRatio";
const OUTLINE_HEIGHT_KEY = "nootion.latex.outlineHeight";
const OUTLINE_COLLAPSED_KEY = "nootion.latex.outlineCollapsed";

function readNumber(key: string, fallback: number, min: number, max: number): number {
  try {
    const raw = Number(localStorage.getItem(key));
    if (Number.isFinite(raw) && raw >= min && raw <= max) return raw;
  } catch {
    // ignore storage errors
  }
  return fallback;
}

type MobileTab = "files" | "editor" | "preview";

export function LatexWorkbench({ page, publicToken }: { page: PageDetail | PageSummary; publicToken?: string }) {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { user } = useSession();
  const refreshPages = useRefreshPages();
  const isPublic = !!publicToken;
  const pageDetail = !isPublic && "role" in page ? page : null;
  const workspacePages = useWorkspacePages(pageDetail?.workspaceId ?? "", !isPublic);
  const nameNewPages = useNameNewPages().enabled;

  const canWrite = !!pageDetail && atLeast(pageDetail.role, "editor");
  const canEdit = canWrite && !pageDetail.locked;
  const canCompile = isPublic || canEdit;
  const canComment = !!pageDetail && atLeast(pageDetail.role, "commenter");
  const canManage = pageDetail?.role === "full";

  const projectQuery = useLatexProject(page.id, true, publicToken);
  const commentsQuery = useComments(page.id, !isPublic);
  const data = projectQuery.data;

  const [title, setTitle] = useState(page.title);
  const titleRef = useRef<HTMLInputElement>(null);
  const [sharing, setSharing] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [commentsOpen, setCommentsOpen] = useState(false);
  const [activeCommentId, setActiveCommentId] = useState<string | null>(null);
  const [commentDraft, setCommentDraft] = useState<InlineCommentDraft | null>(null);
  const [pdfSyncTarget, setPdfSyncTarget] = useState<PdfSyncTarget | null>(null);
  const [collabUnsynced, setCollabUnsynced] = useState(0);

  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [liveContent, setLiveContent] = useState<string | null>(null);
  const [cursorLine, setCursorLine] = useState(1);
  const [saving, setSaving] = useState(false);
  const [compiling, setCompiling] = useState(false);
  const [editedSinceCompile, setEditedSinceCompile] = useState(false);
  const [bannerError, setBannerError] = useState<string | null>(null);
  const [jumpTarget, setJumpTarget] = useState<JumpTarget | null>(null);
  const [mobileTab, setMobileTab] = useState<MobileTab>("editor");

  const [showTree, setShowTree] = useState(true);
  const [showPreview, setShowPreview] = useState(true);
  const [treeWidth, setTreeWidth] = useState(() => readNumber(TREE_WIDTH_KEY, 240, 180, 420));
  const [previewRatio, setPreviewRatio] = useState(() => readNumber(PREVIEW_RATIO_KEY, 46, 26, 68));
  const [outlineHeight, setOutlineHeight] = useState(() => readNumber(OUTLINE_HEIGHT_KEY, 220, 120, 460));
  const [outlineCollapsed, setOutlineCollapsed] = useState(() => {
    try {
      return localStorage.getItem(OUTLINE_COLLAPSED_KEY) === "1";
    } catch {
      return false;
    }
  });
  const [isDesktop, setIsDesktop] = useState(() =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(min-width: 768px)").matches
      : true,
  );
  const workspaceRef = useRef<HTMLDivElement>(null);
  const leftPaneRef = useRef<HTMLDivElement>(null);
  const previewRef = useRef<LatexPreviewHandle>(null);
  const editorRef = useRef<LatexEditorHandle>(null);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(min-width: 768px)");
    const onChange = () => setIsDesktop(mq.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  useEffect(() => {
    setTitle(page.title);
  }, [page.title]);

  useEffect(() => {
    if (takeNewPage(page.id) && nameNewPages && canEdit) {
      focusTitle(titleRef.current);
    }
  }, [page.id, nameNewPages, canEdit]);

  // Select mainFile (or first non-folder file) once project loads.
  useEffect(() => {
    if (!data) return;
    setSelectedPath((current) => {
      if (current && data.files.some((f) => f.path === current && f.kind !== "folder")) return current;
      const main = data.files.find((f) => f.path === data.project.mainFile && f.kind !== "folder");
      if (main) return main.path;
      return data.files.find((f) => f.kind !== "folder")?.path ?? null;
    });
  }, [data]);

  const activeFile = useMemo(
    () => data?.files.find((f) => f.path === selectedPath && f.kind !== "folder") ?? null,
    [data?.files, selectedPath],
  );

  const fileQuery = useLatexFile(page.id, activeFile?.kind === "text" ? activeFile.path : null, activeFile?.kind === "text", publicToken);

  const activeContent = useMemo(() => {
    if (!activeFile || activeFile.kind !== "text") return null;
    if (Object.prototype.hasOwnProperty.call(drafts, activeFile.path)) return drafts[activeFile.path]!;
    return fileQuery.data?.content ?? null;
  }, [activeFile, drafts, fileQuery.data?.content]);

  const effectiveActiveContent = liveContent ?? activeContent;

  // Reset live content, cursor line & transient banner error when switching files.
  useEffect(() => {
    setLiveContent(null);
    setCursorLine(1);
    setBannerError(null);
  }, [selectedPath]);

  const dirtyPaths = useMemo(() => new Set(Object.keys(drafts)), [drafts]);

  // Filter diagnostics matching the currently open file.
  const activeErrors = useMemo(() => {
    if (!activeFile || !data?.lastCompile) return [];
    return data.lastCompile.errors.filter(
      (p) => resolveProblemFile(p.file, data.files, data.project.mainFile) === activeFile.path,
    );
  }, [activeFile, data]);

  const activeWarnings = useMemo(() => {
    if (!activeFile || !data?.lastCompile) return [];
    return data.lastCompile.warnings.filter(
      (p) => resolveProblemFile(p.file, data.files, data.project.mainFile) === activeFile.path,
    );
  }, [activeFile, data]);

  const openCommentCount = useMemo(
    () => (commentsQuery.data ?? []).filter((th) => !th.resolvedAt).length,
    [commentsQuery.data],
  );

  const activeFileComments = useMemo<EditorLineComment[]>(() => {
    if (!activeFile || activeFile.kind !== "text") return [];
    const list: EditorLineComment[] = [];
    for (const th of commentsQuery.data ?? []) {
      const parsed = parseLatexCommentAnchor(th.anchor);
      if (!parsed || parsed.path !== activeFile.path) continue;
      list.push({
        id: th.id,
        startLine: parsed.startLine,
        endLine: parsed.endLine,
        resolved: !!th.resolvedAt,
      });
    }
    return list;
  }, [activeFile, commentsQuery.data]);

  const refreshProject = useCallback(async () => {
    await qc.invalidateQueries({ queryKey: latexKeys.project(page.id, publicToken) });
  }, [qc, page.id, publicToken]);

  const saveTitle = async () => {
    const next = title.trim();
    if (!canEdit || next === page.title) return;
    try {
      await api(`/pages/${page.id}`, { method: "PATCH", body: { title: next } });
      await Promise.all([qc.invalidateQueries({ queryKey: keys.page(page.id) }), refreshPages()]);
    } catch (e) {
      setBannerError(e instanceof Error ? e.message : String(e));
    }
  };

  const flushDrafts = useCallback(async (): Promise<boolean> => {
    const entries = Object.entries(drafts);
    if (!entries.length) return true;
    setSaving(true);
    try {
      for (const [filePath, content] of entries) {
        const saved = await saveLatexFile(page.id, filePath, content);
        qc.setQueryData(latexKeys.file(page.id, filePath), { ...saved, content });
      }
      setDrafts({});
      await refreshProject();
      return true;
    } catch (e) {
      setBannerError(e instanceof Error ? e.message : String(e));
      return false;
    } finally {
      setSaving(false);
    }
  }, [drafts, page.id, qc, refreshProject]);

  const handleCompile = useCallback(async () => {
    if (!canCompile || compiling) return;
    setBannerError(null);
    if (canEdit) {
      const savedOk = await flushDrafts();
      if (!savedOk) return;
    }
    if (activeFile?.kind === "text" && fileQuery.isLoading && effectiveActiveContent === null) return;
    const target = resolveCompileTarget({
      activeFile,
      activeContent: effectiveActiveContent,
    });
    if (!target.ok) {
      if (target.reason === "notTex" && target.filePath) {
        setBannerError(t("latex.compileNotTex", { file: baseName(target.filePath) }));
      } else if (target.reason === "missingDocumentClass" && target.filePath) {
        setBannerError(t("latex.compileMissingDocClass", { file: baseName(target.filePath) }));
      } else {
        setBannerError(t("latex.compileNoFile"));
      }
      return;
    }
    setCompiling(true);
    try {
      const result: LatexCompile = await compileLatexProject(page.id, { mainFile: target.mainFile }, publicToken);
      setEditedSinceCompile(false);
      qc.setQueryData(latexKeys.project(page.id, publicToken), (prev: typeof data) => {
        if (!prev) return prev;
        return {
          ...prev,
          project: !isPublic ? { ...prev.project, mainFile: target.mainFile } : prev.project,
          lastCompile: result,
          pdf: result.pdf ? { ...result.pdf, compileId: result.id } : prev.pdf,
          compiling: false,
        };
      });
      await refreshProject();
    } catch (e) {
      setBannerError(e instanceof Error ? e.message : String(e));
    } finally {
      setCompiling(false);
    }
  }, [activeFile, canCompile, canEdit, compiling, effectiveActiveContent, fileQuery.isLoading, flushDrafts, isPublic, page.id, publicToken, qc, refreshProject]);

  // Global Cmd/Ctrl+S shortcut when focus is outside CodeMirror.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        void handleCompile();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [handleCompile]);

  const handleChangeCompiler = async (compiler: LatexCompiler) => {
    if (!canEdit) return;
    setBannerError(null);
    try {
      const updated = await updateLatexSettings(page.id, { compiler });
      qc.setQueryData(latexKeys.project(page.id), (prev: typeof data) =>
        prev ? { ...prev, project: updated } : prev,
      );
    } catch (e) {
      setBannerError(e instanceof Error ? e.message : String(e));
    }
  };

  const handleCreateFile = async (filePath: string) => {
    setBannerError(null);
    try {
      const created = await saveLatexFile(page.id, filePath, "", 0);
      setEditedSinceCompile(true);
      qc.setQueryData(latexKeys.file(page.id, filePath), { ...created, content: "" });
      await refreshProject();
      setSelectedPath(filePath);
      setMobileTab("editor");
    } catch (e) {
      setBannerError(e instanceof Error ? e.message : String(e));
    }
  };

  const handleCreateFolder = async (folderPath: string) => {
    setBannerError(null);
    try {
      await createLatexFolder(page.id, folderPath);
      await refreshProject();
    } catch (e) {
      setBannerError(e instanceof Error ? e.message : String(e));
    }
  };

  const handleRenameOrMove = async (from: string, to: string) => {
    setBannerError(null);
    try {
      if (drafts[from] !== undefined) await flushDrafts();
      const res = await moveLatexFile(page.id, from, to);
      setEditedSinceCompile(true);
      qc.setQueryData(latexKeys.project(page.id), (prev: typeof data) =>
        prev ? { ...prev, project: res.project, files: res.files } : prev,
      );
      if (selectedPath === from) setSelectedPath(to);
      else if (selectedPath?.startsWith(`${from}/`)) setSelectedPath(`${to}${selectedPath.slice(from.length)}`);
    } catch (e) {
      setBannerError(e instanceof Error ? e.message : String(e));
    }
  };

  const handleDelete = async (targetPath: string) => {
    setBannerError(null);
    try {
      await deleteLatexFile(page.id, targetPath);
      setEditedSinceCompile(true);
      setDrafts((prev) => {
        const next = { ...prev };
        for (const k of Object.keys(next)) {
          if (k === targetPath || k.startsWith(`${targetPath}/`)) delete next[k];
        }
        return next;
      });
      await refreshProject();
    } catch (e) {
      setBannerError(e instanceof Error ? e.message : String(e));
    }
  };

  const handleUploadFiles = async (picked: File[], targetDir: string) => {
    setBannerError(null);
    try {
      let lastUploaded: string | null = null;
      for (const f of picked) {
        const target = joinLatexPath(targetDir, f.name);
        await uploadLatexFile(page.id, target, f);
        lastUploaded = target;
      }
      await refreshProject();
      if (lastUploaded) {
        setEditedSinceCompile(true);
        setSelectedPath(lastUploaded);
        setMobileTab("editor");
      }
    } catch (e) {
      setBannerError(e instanceof Error ? e.message : String(e));
    }
  };

  const handleImportZip = async (zipFile: File, replace: boolean) => {
    setBannerError(null);
    try {
      const res = await importLatexZip(page.id, zipFile, replace);
      setEditedSinceCompile(true);
      setDrafts({});
      qc.setQueryData(latexKeys.project(page.id), (prev: typeof data) =>
        prev ? { ...prev, project: res.project, files: res.files } : prev,
      );
      await qc.invalidateQueries({ queryKey: ["latex", "file", page.id] });
    } catch (e) {
      setBannerError(e instanceof Error ? e.message : String(e));
    }
  };

  const handleJumpToProblem = (problem: LatexProblem) => {
    if (!data) return;
    const resolved = resolveProblemFile(problem.file, data.files, data.project.mainFile);
    if (resolved) setSelectedPath(resolved);
    setJumpTarget((prev) => ({ file: resolved ?? undefined, line: problem.line ?? 1, seq: (prev?.seq ?? 0) + 1 }));
    setMobileTab("editor");
  };

  const handleForwardSync = useCallback(
    async (filePath: string, line: number) => {
      if (!data?.pdf) return;
      setBannerError(null);
      try {
        const places = await synctexForward(page.id, filePath, line, publicToken);
        if (!places.length) {
          setBannerError(t("latex.synctexNoMatch"));
          return;
        }
        setShowPreview(true);
        setMobileTab("preview");
        setPdfSyncTarget((prev) => ({ places, seq: (prev?.seq ?? 0) + 1 }));
      } catch (e) {
        setBannerError(e instanceof Error ? e.message : t("latex.synctexUnavailable"));
      }
    },
    [data?.pdf, page.id, publicToken],
  );

  const handleReverseSync = useCallback(
    async (pdfPage: number, xPt: number, yPt: number) => {
      if (!data) return;
      setBannerError(null);
      try {
        const source = await synctexReverse(page.id, pdfPage, xPt, yPt, publicToken);
        if (!source) {
          setBannerError(t("latex.synctexNoMatch"));
          return;
        }
        const resolved = resolveProblemFile(source.file, data.files, data.project.mainFile) ?? source.file;
        setSelectedPath(resolved);
        setJumpTarget((prev) => ({
          file: resolved,
          line: source.line,
          seq: (prev?.seq ?? 0) + 1,
          highlight: true,
        }));
        setMobileTab("editor");
      } catch (e) {
        setBannerError(e instanceof Error ? e.message : t("latex.synctexUnavailable"));
      }
    },
    [data, page.id, publicToken],
  );

  const handleJumpToCommentLine = useCallback((filePath: string, line: number) => {
    setSelectedPath(filePath);
    setJumpTarget((prev) => ({
      file: filePath,
      line,
      seq: (prev?.seq ?? 0) + 1,
      highlight: true,
    }));
    setMobileTab("editor");
  }, []);

  const handleToggleLock = async () => {
    if (!canWrite || !pageDetail) return;
    try {
      await api(`/pages/${page.id}`, { method: "PATCH", body: { locked: !pageDetail.locked } });
      await qc.invalidateQueries({ queryKey: keys.page(page.id) });
    } catch (e) {
      setBannerError(e instanceof Error ? e.message : String(e));
    }
  };

  const handleTrashProject = async () => {
    if (!pageDetail || !(await confirmTrash(pageDetail, workspacePages.data ?? []))) return;
    await api(`/pages/${page.id}`, { method: "DELETE" });
    await refreshPages();
    navigate("/");
    offerUndo(t("undo.trashed", { title: pageTitle(page.title) }), restore(page.id));
  };

  // Drag resize handlers for desktop panes.
  const startTreeResize = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const startX = e.clientX;
    const startWidth = treeWidth;
    const onMove = (ev: PointerEvent) => {
      const next = Math.min(420, Math.max(180, startWidth + (ev.clientX - startX)));
      setTreeWidth(next);
      try {
        localStorage.setItem(TREE_WIDTH_KEY, String(Math.round(next)));
      } catch {
        // ignore
      }
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  const startOutlineResize = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const pane = leftPaneRef.current;
    const maxH = pane ? Math.max(160, Math.floor(pane.clientHeight * 0.65)) : 460;
    const startY = e.clientY;
    const startH = outlineHeight;
    const onMove = (ev: PointerEvent) => {
      const next = Math.min(maxH, Math.max(120, startH + (startY - ev.clientY)));
      setOutlineHeight(next);
      try {
        localStorage.setItem(OUTLINE_HEIGHT_KEY, String(Math.round(next)));
      } catch {
        // ignore
      }
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  const toggleOutlineCollapsed = () => {
    setOutlineCollapsed((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(OUTLINE_COLLAPSED_KEY, next ? "1" : "0");
      } catch {
        // ignore
      }
      return next;
    });
  };

  const handleSeamReverseSync = () => {
    const pt = previewRef.current?.getCenterPdfPoint();
    if (!pt) return;
    void handleReverseSync(pt.page, pt.xPt, pt.yPt);
  };

  const startPreviewResize = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const container = workspaceRef.current;
    if (!container) return;
    const totalW = container.clientWidth || 1;
    const startX = e.clientX;
    const startRatio = previewRatio;
    const onMove = (ev: PointerEvent) => {
      const deltaPct = ((startX - ev.clientX) / totalW) * 100;
      const next = Math.min(68, Math.max(26, startRatio + deltaPct));
      setPreviewRatio(next);
      try {
        localStorage.setItem(PREVIEW_RATIO_KEY, String(Math.round(next)));
      } catch {
        // ignore
      }
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  const errorCount = data?.lastCompile?.errors.length ?? 0;
  const isCompiling = compiling || !!data?.compiling;
  const staleState = useMemo(
    () =>
      getCompileStaleState({
        hasPdf: !!data?.pdf,
        lastCompile: data?.lastCompile,
        activeFilePath: activeFile?.kind === "text" ? activeFile.path : null,
        activeContent: effectiveActiveContent,
        projectCompiler: data?.project.compiler,
        dirtyCount: dirtyPaths.size,
        collabUnsynced,
        editedSinceCompile,
        files: data?.files ?? [],
      }),
    [
      activeFile,
      collabUnsynced,
      data?.files,
      data?.lastCompile,
      data?.pdf,
      data?.project.compiler,
      dirtyPaths.size,
      editedSinceCompile,
      effectiveActiveContent,
    ],
  );
  const compileButtonLabel = isCompiling
    ? t("latex.compiling")
    : staleState
      ? t("latex.recompile")
      : t("latex.compile");

  if (projectQuery.isLoading) {
    return (
      <div className="flex h-full flex-col bg-canvas" data-latex-workbench-loading>
        <div className="flex h-12 shrink-0 items-center justify-between border-b border-line bg-card px-3">
          <div className="h-5 w-44 animate-pulse rounded bg-fill" />
          <div className="flex items-center gap-2">
            <div className="h-8 w-24 animate-pulse rounded-lg bg-fill" />
            <div className="h-8 w-28 animate-pulse rounded-lg bg-fill" />
            <div className="h-8 w-20 animate-pulse rounded-lg bg-fill" />
          </div>
        </div>
        <div className="flex flex-1 gap-px bg-line">
          <div className="hidden w-60 bg-card p-3 md:block">
            <div className="space-y-2">
              <div className="h-6 w-full animate-pulse rounded bg-fill" />
              <div className="h-6 w-3/4 animate-pulse rounded bg-fill" />
              <div className="h-6 w-5/6 animate-pulse rounded bg-fill" />
            </div>
          </div>
          <div className="flex-1 bg-card p-4">
            <div className="space-y-2">
              <div className="h-4 w-2/3 animate-pulse rounded bg-fill" />
              <div className="h-4 w-1/2 animate-pulse rounded bg-fill" />
              <div className="h-4 w-3/4 animate-pulse rounded bg-fill" />
            </div>
          </div>
          <div className="hidden w-1/2 bg-canvas p-4 md:block">
            <div className="mx-auto aspect-3/4 max-w-md animate-pulse rounded-lg bg-card" />
          </div>
        </div>
      </div>
    );
  }

  if (projectQuery.isError || !data) {
    return (
      <div className="flex h-full flex-col bg-canvas">
        <div className="flex h-12 shrink-0 items-center gap-2 border-b border-line bg-card px-3">
          <MenuButton />
          <span className="truncate text-sm font-semibold text-ink">{pageTitle(page.title)}</span>
        </div>
        <Empty
          icon={AlertCircle}
          title={t("latex.loadError")}
          text={projectQuery.error instanceof Error ? projectQuery.error.message : undefined}
          action={
            <Button size="sm" variant="plain" onClick={() => void projectQuery.refetch()}>
              {t("errorBoundary.retry")}
            </Button>
          }
        />
      </div>
    );
  }

  const shortcutHint = isMac() ? "⌘S" : "Ctrl+S";

  return (
    <div className="relative flex h-full min-w-0 flex-col overflow-hidden bg-canvas" data-latex-workbench>
      {/* Top toolbar */}
      <header className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-line bg-card px-3">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <MenuButton />
          <PageGlyph icon={page.icon} kind={page.kind} size={16} />
          <input
            ref={titleRef}
            value={title}
            readOnly={!canEdit}
            onChange={(e) => setTitle(e.target.value)}
            onBlur={() => void saveTitle()}
            onKeyDown={(e) => {
              if (e.key === "Enter") e.currentTarget.blur();
            }}
            placeholder={pageTitle("")}
            aria-label={t("latex.projectTitle")}
            className="h-8 min-w-0 flex-1 truncate rounded-md bg-transparent px-1.5 text-sm font-semibold text-ink outline-none focus:bg-fill"
            data-latex-title
          />
          {isPublic ? (
            <span
              className="hidden shrink-0 rounded-md bg-fill px-2 py-0.5 text-xs text-dim sm:inline"
              data-latex-public-badge
            >
              {t("latex.publicReadOnly")}
            </span>
          ) : (
            <span className="hidden shrink-0 text-xs text-dim sm:inline" data-latex-save-state>
              {saving || collabUnsynced > 0
                ? t("latex.saving")
                : dirtyPaths.size > 0
                  ? t("latex.unsaved")
                  : t("latex.saved")}
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <LatexCompilerMenu
            value={data.project.compiler}
            disabled={!canEdit}
            onChange={(c) => void handleChangeCompiler(c)}
            className="hidden sm:inline-flex"
          />

          <Button
            size="sm"
            variant="primary"
            className="w-32"
            disabled={!canCompile || isCompiling}
            onClick={() => void handleCompile()}
            title={`${staleState ? t("latex.recompile") : t("latex.compile")} (${shortcutHint})`}
            data-latex-compile
            data-latex-stale={staleState ? "true" : "false"}
          >
            {isCompiling ? <Loader2 className="size-4 animate-spin" /> : <Play className="size-4" />}
            <span className="truncate">{compileButtonLabel}</span>
          </Button>

          {!isPublic && (
            <>
              <button
                type="button"
                onClick={() => setCommentsOpen((v) => !v)}
                className={`relative inline-flex h-8 shrink-0 items-center justify-center gap-1 rounded-lg px-2 text-xs text-dim transition-colors hover:bg-fill hover:text-ink ${
                  commentsOpen ? "bg-fill text-ink" : ""
                }`}
                title={t("latex.commentsTitle")}
                aria-label={t("latex.commentsTitle")}
                data-latex-comments-open
              >
                <MessageSquare className="size-4" />
                {openCommentCount > 0 && (
                  <span className="text-xs font-medium text-ink tabular-nums">{openCommentCount}</span>
                )}
              </button>

              <button
                type="button"
                onClick={() => setHistoryOpen(true)}
                className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-dim transition-colors hover:bg-fill hover:text-ink"
                title={t("latex.historyTitle")}
                aria-label={t("latex.historyTitle")}
                data-latex-history-open
              >
                <History className="size-4" />
              </button>
            </>
          )}

          <button
            type="button"
            onClick={() => setShowTree((v) => !v)}
            className={`hidden h-8 w-8 shrink-0 items-center justify-center rounded-lg text-dim transition-colors hover:bg-fill hover:text-ink md:inline-flex ${
              showTree ? "bg-fill text-ink" : ""
            }`}
            title={t("latex.toggleFiles")}
            aria-label={t("latex.toggleFiles")}
            data-latex-toggle-tree
          >
            <PanelLeft className="size-4" />
          </button>

          <button
            type="button"
            onClick={() => setShowPreview((v) => !v)}
            className={`hidden h-8 w-8 shrink-0 items-center justify-center rounded-lg text-dim transition-colors hover:bg-fill hover:text-ink md:inline-flex ${
              showPreview ? "bg-fill text-ink" : ""
            }`}
            title={t("latex.togglePreview")}
            aria-label={t("latex.togglePreview")}
            data-latex-toggle-preview
          >
            <PanelRight className="size-4" />
          </button>

          {!isPublic && pageDetail && (
            <MoreMenu
              label={t("page.options")}
              placement="below"
              icon={<MoreHorizontal className="size-4" />}
              buttonClass="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-dim transition-colors hover:bg-fill hover:text-ink"
              items={[
                ...(canManage
                  ? [{ key: "share", label: t("share.button"), icon: <Share2 className="size-4" />, onClick: () => setSharing(true) }]
                  : []),
                ...(canWrite
                  ? [
                      {
                        key: "lock",
                        label: pageDetail.locked ? t("lock.unlockPage") : t("lock.lockPage"),
                        icon: pageDetail.locked ? <LockOpen className="size-4" /> : <Lock className="size-4" />,
                        onClick: () => void handleToggleLock(),
                      },
                    ]
                  : []),
                ...(canManage
                  ? [{ key: "trash", label: t("page.trash"), icon: <Trash2 className="size-4 text-bad" />, onClick: () => void handleTrashProject() }]
                  : []),
              ]}
            />
          )}
        </div>
      </header>

      {/* Mobile controls bar: compiler + main file + 3-pane switcher */}
      <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-line bg-card px-2 md:hidden" data-latex-mobile-tabs>
        <div className="flex min-w-0 flex-1 items-center gap-1">
          {(
            [
              ["files", t("latex.tabFiles")],
              ["editor", t("latex.tabEditor")],
              ["preview", t("latex.tabPreview")],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              onClick={() => setMobileTab(key)}
              className={`inline-flex h-7 min-w-0 flex-1 items-center justify-center gap-1 rounded-md px-2 text-xs font-medium whitespace-nowrap transition-colors ${
                mobileTab === key ? "bg-fill text-ink" : "text-dim hover:text-ink"
              }`}
              data-latex-mobile-tab={key}
            >
              <span className="truncate">{label}</span>
              {key === "preview" && errorCount > 0 && (
                <span className="rounded-full bg-bad px-1.5 text-xs font-semibold text-white tabular-nums">
                  {errorCount}
                </span>
              )}
            </button>
          ))}
        </div>
      </div>

      {/* Floating error banner (overlay, zero layout shift) */}
      {bannerError && (
        <div
          role="alert"
          className="absolute top-14 right-3 z-30 flex max-w-md items-center gap-2 rounded-lg border border-line bg-card px-3 py-2 text-xs text-bad"
          data-latex-error-banner
        >
          <AlertCircle className="size-4 shrink-0" />
          <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{bannerError}</span>
          <button
            type="button"
            onClick={() => setBannerError(null)}
            className="rounded p-0.5 text-dim hover:bg-fill hover:text-ink"
            aria-label={t("common.close")}
          >
            <X className="size-3.5" />
          </button>
        </div>
      )}

      {/* Three-pane workspace */}
      <div ref={workspaceRef} className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
        {/* Left pane: File tree */}
        <aside
          className={`${mobileTab === "files" ? "flex w-full" : "hidden"} ${
            showTree ? "md:flex md:w-auto" : "md:hidden"
          } min-h-0 shrink-0 flex-col border-r border-line`}
          style={showTree ? { width: undefined, minWidth: undefined } : undefined}
        >
          <div className="flex h-full w-full flex-col md:hidden">
            <div className="flex shrink-0 items-center gap-2 border-b border-line bg-canvas px-2 py-1.5">
              <LatexCompilerMenu
                value={data.project.compiler}
                disabled={!canEdit}
                onChange={(c) => void handleChangeCompiler(c)}
                className="w-full"
              />
            </div>
            <div className="min-h-0 flex-1">
              <LatexFileTree
                pageId={page.id}
                publicToken={publicToken}
                files={data.files}
                selectedPath={selectedPath}
                dirtyPaths={dirtyPaths}
                canEdit={canEdit}
                onSelect={(p) => {
                  setSelectedPath(p);
                  setMobileTab("editor");
                }}
                onCreateFile={handleCreateFile}
                onCreateFolder={handleCreateFolder}
                onRenameOrMove={handleRenameOrMove}
                onDelete={handleDelete}
                onUploadFiles={handleUploadFiles}
                onImportZip={handleImportZip}
              />
            </div>
            <div className={`shrink-0 border-t border-line ${outlineCollapsed ? "" : "h-52"}`}>
              <LatexOutline
                content={effectiveActiveContent}
                isTex={!!activeFile && isTexFile(activeFile.path)}
                cursorLine={cursorLine}
                collapsed={outlineCollapsed}
                onToggleCollapse={toggleOutlineCollapsed}
                onSelectLine={(line) => {
                  if (!activeFile) return;
                  setJumpTarget((prev) => ({ file: activeFile.path, line, seq: (prev?.seq ?? 0) + 1 }));
                  setMobileTab("editor");
                }}
              />
            </div>
          </div>
          <div ref={leftPaneRef} className="hidden h-full flex-col md:flex" style={{ width: `${treeWidth}px` }}>
            <div className="min-h-0 flex-1 overflow-hidden">
              <LatexFileTree
                pageId={page.id}
                publicToken={publicToken}
                files={data.files}
                selectedPath={selectedPath}
                dirtyPaths={dirtyPaths}
                canEdit={canEdit}
                onSelect={setSelectedPath}
                onCreateFile={handleCreateFile}
                onCreateFolder={handleCreateFolder}
                onRenameOrMove={handleRenameOrMove}
                onDelete={handleDelete}
                onUploadFiles={handleUploadFiles}
                onImportZip={handleImportZip}
              />
            </div>
            {!outlineCollapsed && (
              <div
                role="separator"
                aria-orientation="horizontal"
                aria-label={t("latex.resizeOutline")}
                onPointerDown={startOutlineResize}
                className="group flex h-2 shrink-0 cursor-row-resize items-center justify-center border-t border-line bg-canvas transition-colors hover:bg-fill"
                data-latex-resize-outline
              >
                <span className="h-0.5 w-6 rounded-full bg-dim/30 transition-colors group-hover:bg-accent" />
              </div>
            )}
            <div
              className={`shrink-0 overflow-hidden ${outlineCollapsed ? "border-t border-line" : ""}`}
              style={outlineCollapsed ? undefined : { height: `${outlineHeight}px` }}
            >
              <LatexOutline
                content={effectiveActiveContent}
                isTex={!!activeFile && isTexFile(activeFile.path)}
                cursorLine={cursorLine}
                collapsed={outlineCollapsed}
                onToggleCollapse={toggleOutlineCollapsed}
                onSelectLine={(line) => {
                  if (!activeFile) return;
                  setJumpTarget((prev) => ({ file: activeFile.path, line, seq: (prev?.seq ?? 0) + 1 }));
                }}
              />
            </div>
          </div>
        </aside>

        {/* Left resize handle */}
        {showTree && (
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label={t("latex.resizeFiles")}
            onPointerDown={startTreeResize}
            className="hidden w-1 shrink-0 cursor-col-resize bg-transparent transition-colors hover:bg-accent md:block"
            data-latex-resize-left
          />
        )}

        {/* Center pane: CodeMirror 6 editor / image preview */}
        <section
          className={`${mobileTab === "editor" ? "flex" : "hidden"} min-h-0 min-w-0 flex-1 flex-col md:flex`}
        >
          <LatexEditor
            ref={editorRef}
            pageId={page.id}
            publicToken={publicToken}
            file={activeFile}
            content={activeContent}
            loading={activeFile?.kind === "text" && fileQuery.isLoading && activeContent === null}
            readOnly={!canEdit}
            canComment={canComment}
            canSyncPdf={!!data.pdf}
            errors={activeErrors}
            warnings={activeWarnings}
            comments={activeFileComments}
            activeCommentId={activeCommentId}
            jumpTarget={jumpTarget}
            onChange={(val, collaborative) => {
              if (!activeFile) return;
              setEditedSinceCompile(true);
              if (!collaborative) {
                setDrafts((prev) => ({ ...prev, [activeFile.path]: val }));
              }
            }}
            onLiveContentChange={setLiveContent}
            onCursorLineChange={setCursorLine}
            onSaveAndCompile={() => void handleCompile()}
            onSyncToPdf={(fp, ln) => void handleForwardSync(fp, ln)}
            onAddComment={(draft) => {
              setCommentDraft(draft);
              setCommentsOpen(true);
            }}
            onSelectComment={(threadId) => {
              setActiveCommentId(threadId);
              setCommentsOpen(true);
            }}
            onCollabState={(st) => setCollabUnsynced(st.unsynced)}
          />
        </section>

        {/* Right resize handle + floating bidirectional SyncTeX capsule */}
        {showPreview && (
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label={t("latex.resizePreview")}
            onPointerDown={startPreviewResize}
            className="relative hidden w-1.5 shrink-0 cursor-col-resize bg-transparent transition-colors hover:bg-accent/50 md:block"
            data-latex-resize-right
          >
            <div
              onPointerDown={(e) => e.stopPropagation()}
              className="absolute top-1/2 left-1/2 z-20 flex -translate-x-1/2 -translate-y-1/2 flex-col items-center gap-0.5 rounded-full border border-line bg-card p-0.5"
              data-latex-sync-seam
            >
              <button
                type="button"
                disabled={!data.pdf || !activeFile || !isTexFile(activeFile.path)}
                onClick={() => activeFile && void handleForwardSync(activeFile.path, editorRef.current?.getVisibleLine() ?? cursorLine)}
                title={t("latex.syncToPdfHint")}
                aria-label={t("latex.syncToPdf")}
                data-latex-sync-forward
                className="inline-flex h-6 w-6 items-center justify-center rounded-full text-dim transition-colors hover:bg-fill hover:text-ink disabled:cursor-not-allowed disabled:opacity-40"
              >
                <ArrowRight className="size-3.5" />
              </button>
              <button
                type="button"
                disabled={!data.pdf}
                onClick={handleSeamReverseSync}
                title={t("latex.syncToCodeHint")}
                aria-label={t("latex.syncToCode")}
                data-latex-sync-reverse
                className="inline-flex h-6 w-6 items-center justify-center rounded-full text-dim transition-colors hover:bg-fill hover:text-ink disabled:cursor-not-allowed disabled:opacity-40"
              >
                <ArrowLeft className="size-3.5" />
              </button>
            </div>
          </div>
        )}

        {/* Right pane: PDF preview + collapsible compile log */}
        <aside
          className={`${mobileTab === "preview" ? "flex w-full flex-1" : "hidden"} ${
            showPreview ? "md:flex md:flex-none" : "md:hidden"
          } min-h-0 min-w-0 shrink-0 flex-col border-l border-line`}
          style={isDesktop && showPreview ? { flexBasis: `${previewRatio}%` } : undefined}
        >
          <LatexPreview
            ref={previewRef}
            pageId={page.id}
            publicToken={publicToken}
            pdf={data.pdf}
            lastCompile={data.lastCompile}
            compiling={isCompiling}
            stale={staleState}
            canEdit={canEdit}
            canCompile={canCompile}
            syncTarget={pdfSyncTarget}
            onCompile={() => void handleCompile()}
            onJumpToProblem={handleJumpToProblem}
            onReverseSync={(p, x, y) => void handleReverseSync(p, x, y)}
          />
        </aside>

        {/* Inline comments slide-over / side panel */}
        {!isPublic && commentsOpen && (
          <div className="fixed inset-y-0 right-0 z-40 flex w-full max-w-sm md:static md:z-auto md:w-auto md:max-w-none">
            <LatexCommentsPanel
              pageId={page.id}
              activePath={activeFile?.path ?? null}
              currentUserId={user?.id ?? null}
              canComment={canComment}
              activeThreadId={activeCommentId}
              draft={commentDraft}
              onSelectThread={setActiveCommentId}
              onJumpToLine={handleJumpToCommentLine}
              onClearDraft={() => setCommentDraft(null)}
              onClose={() => setCommentsOpen(false)}
            />
          </div>
        )}
      </div>

      {!isPublic && historyOpen && (
        <LatexHistoryDialog
          pageId={page.id}
          pageTitle={pageTitle(page.title)}
          canEdit={canEdit}
          onRestored={async () => {
            setEditedSinceCompile(true);
            setDrafts({});
            await Promise.all([
              refreshProject(),
              qc.invalidateQueries({ queryKey: ["latex", "file", page.id] }),
            ]);
          }}
          onClose={() => setHistoryOpen(false)}
        />
      )}

      {!isPublic && pageDetail && sharing && <ShareDialog page={pageDetail} onClose={() => setSharing(false)} />}
    </div>
  );
}
