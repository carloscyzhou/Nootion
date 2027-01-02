import { Popover } from "radix-ui";
import { useEffect, useImperativeHandle, useMemo, useRef, useState, type Ref } from "react";
import { Download, File, FileCode2, MessageSquarePlus, Users } from "lucide-react";
import { Compartment, EditorState, RangeSetBuilder, StateEffect, StateField } from "@codemirror/state";
import {
  Decoration,
  EditorView,
  GutterMarker,
  drawSelection,
  gutter,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  type DecorationSet,
} from "@codemirror/view";
import {
  HighlightStyle,
  StreamLanguage,
  bracketMatching,
  foldGutter,
  foldKeymap,
  indentOnInput,
  syntaxHighlighting,
} from "@codemirror/language";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { search, searchKeymap } from "@codemirror/search";
import { lintGutter, setDiagnostics, type Diagnostic } from "@codemirror/lint";
import { stex } from "@codemirror/legacy-modes/mode/stex";
import { tags } from "@lezer/highlight";
import { HocuspocusProvider } from "@hocuspocus/provider";
import * as Y from "yjs";
import { LATEX_COLLAB_FIELD, latexCollabDocName, t, type LatexFile, type LatexProblem } from "@nootion/shared";
import { useSession } from "../lib/session";
import { Button } from "../ui/button";
import { Empty } from "../ui/empty";
import { latexRawUrl } from "./api";
import { formatBytes, isBibFile, isImageFile, isTexFile } from "./tree";
import { createYCollabExtension, listOnlinePeers, peerColorIndex, type CollabPeer } from "./yCollab";
import { LatexVisualEditor, type LatexVisualEditorHandle } from "./LatexVisualEditor";

/** Lightweight BibTeX syntax tokenizer for .bib files. */
const bibtexLanguage = StreamLanguage.define({
  token(stream) {
    if (stream.eatSpace()) return null;
    if (stream.match(/^%.*/)) return "comment";
    if (stream.match(/^@[a-zA-Z]+/)) return "keyword";
    if (stream.match(/^"(?:[^"\\]|\\.)*"/)) return "string";
    if (stream.match(/^[a-zA-Z_][\w-]*(?=\s*=)/)) return "propertyName";
    if (stream.match(/^\d+/)) return "number";
    if (stream.match(/^[{}(),=]/)) return "punctuation";
    stream.next();
    return null;
  },
});

const texLanguage = StreamLanguage.define(stex);

/** Semantic syntax highlighting that automatically follows light/dark CSS tokens. */
const semanticHighlight = HighlightStyle.define([
  { tag: [tags.keyword, tags.controlKeyword, tags.definitionKeyword], color: "var(--ag-accent)" },
  { tag: [tags.tagName, tags.propertyName, tags.attributeName], color: "var(--ag-link)" },
  { tag: [tags.string, tags.special(tags.string)], color: "var(--ag-good)" },
  { tag: [tags.number, tags.atom, tags.bool], color: "var(--ag-warn)" },
  { tag: [tags.comment, tags.lineComment, tags.blockComment], color: "var(--ag-dim)", fontStyle: "italic" },
  { tag: [tags.invalid], color: "var(--ag-bad)" },
]);

const editorTheme = EditorView.theme({
  "&": {
    height: "100%",
    backgroundColor: "var(--ag-card)",
    color: "var(--ag-ink)",
    fontSize: "13px",
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace',
  },
  ".cm-scroller": {
    overflow: "auto",
    lineHeight: "1.6",
  },
  ".cm-content": {
    padding: "12px 0",
    caretColor: "var(--ag-accent)",
  },
  ".cm-gutters": {
    backgroundColor: "var(--ag-canvas)",
    color: "var(--ag-dim)",
    borderRight: "1px solid var(--ag-line)",
    fontVariantNumeric: "tabular-nums",
  },
  ".cm-activeLineGutter": {
    backgroundColor: "var(--ag-fill)",
    color: "var(--ag-ink)",
  },
  ".cm-activeLine": {
    backgroundColor: "var(--ag-fill)",
  },
  ".cm-selectionBackground, ::selection": {
    backgroundColor: "color-mix(in srgb, var(--ag-accent) 22%, transparent)",
  },
  "&.cm-focused .cm-cursor": {
    borderLeftColor: "var(--ag-accent)",
  },
  ".cm-panels": {
    backgroundColor: "var(--ag-canvas)",
    color: "var(--ag-ink)",
    borderColor: "var(--ag-line)",
  },
  ".cm-searchMatch": {
    backgroundColor: "color-mix(in srgb, var(--ag-warn) 25%, transparent)",
  },
  ".cm-searchMatch.cm-searchMatch-selected": {
    backgroundColor: "color-mix(in srgb, var(--ag-accent) 30%, transparent)",
  },
  ".cm-tooltip": {
    backgroundColor: "var(--ag-card)",
    color: "var(--ag-ink)",
    border: "1px solid var(--ag-line)",
    borderRadius: "8px",
  },
  ".cm-lintRange-error": {
    backgroundImage: "none",
    textDecoration: "underline wavy var(--ag-bad)",
  },
  ".cm-lintRange-warning": {
    backgroundImage: "none",
    textDecoration: "underline wavy var(--ag-warn)",
  },
  ".cm-commentGutter": {
    width: "16px",
  },
});

function collabUrl(): string {
  return `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/collab`;
}

// Temporary SyncTeX line highlight effect/field.
const setSyncHighlight = StateEffect.define<number | null>();
const syncHighlightField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(decos, tr) {
    let next = decos.map(tr.changes);
    for (const e of tr.effects) {
      if (e.is(setSyncHighlight)) {
        if (e.value === null) {
          next = Decoration.none;
        } else {
          const lineNum = Math.min(Math.max(1, e.value), tr.state.doc.lines);
          const line = tr.state.doc.line(lineNum);
          next = Decoration.set([Decoration.line({ class: "cm-synctex-line" }).range(line.from)]);
        }
      }
    }
    return next;
  },
  provide: (f) => EditorView.decorations.from(f),
});

// Inline comment line highlights & gutter markers.
export interface EditorLineComment {
  id: string;
  startLine: number;
  endLine: number;
  resolved: boolean;
}

const setCommentLines = StateEffect.define<{ comments: EditorLineComment[]; activeId: string | null }>();

const commentLinesField = StateField.define<{ comments: EditorLineComment[]; activeId: string | null }>({
  create: () => ({ comments: [], activeId: null }),
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setCommentLines)) return e.value;
    return value;
  },
});

const commentDecorationsField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(decos, tr) {
    let changed = false;
    let payload: { comments: EditorLineComment[]; activeId: string | null } | null = null;
    for (const e of tr.effects) {
      if (e.is(setCommentLines)) {
        changed = true;
        payload = e.value;
      }
    }
    if (!changed && !tr.docChanged) return decos;
    const state = payload ?? tr.state.field(commentLinesField);
    const activeLines = new Set<number>();
    const openLines = new Set<number>();
    for (const c of state.comments) {
      if (c.resolved && c.id !== state.activeId) continue;
      for (let ln = c.startLine; ln <= c.endLine; ln++) {
        if (c.id === state.activeId) activeLines.add(ln);
        else openLines.add(ln);
      }
    }
    const allLines = [...new Set([...openLines, ...activeLines])].sort((a, b) => a - b);
    const builder = new RangeSetBuilder<Decoration>();
    for (const ln of allLines) {
      if (ln < 1 || ln > tr.state.doc.lines) continue;
      const line = tr.state.doc.line(ln);
      const cls = activeLines.has(ln) ? "cm-comment-line-active" : "cm-comment-line";
      builder.add(line.from, line.from, Decoration.line({ class: cls }));
    }
    return builder.finish();
  },
  provide: (f) => EditorView.decorations.from(f),
});

class CommentDotMarker extends GutterMarker {
  constructor(private readonly threadId: string) {
    super();
  }
  toDOM() {
    const dot = document.createElement("span");
    dot.className = "cm-comment-marker";
    dot.dataset.commentGutterThread = this.threadId;
    dot.title = t("latex.openCommentThread");
    return dot;
  }
}

export interface JumpTarget {
  file?: string;
  line: number;
  seq: number;
  highlight?: boolean;
}

export interface InlineCommentDraft {
  path: string;
  startLine: number;
  endLine: number;
  quote: string;
}

export interface LatexEditorHandle {
  getVisibleLine: () => number;
}

interface LatexEditorProps {
  ref?: Ref<LatexEditorHandle>;
  pageId: string;
  publicToken?: string;
  file: LatexFile | null;
  content: string | null;
  loading: boolean;
  readOnly: boolean;
  canComment?: boolean;
  canSyncPdf?: boolean;
  errors: LatexProblem[];
  warnings: LatexProblem[];
  comments?: EditorLineComment[];
  activeCommentId?: string | null;
  jumpTarget: JumpTarget | null;
  onChange: (value: string, collaborative: boolean) => void;
  onLiveContentChange?: (value: string) => void;
  onCursorLineChange?: (line: number) => void;
  onSaveAndCompile: () => void;
  onSyncToPdf?: (filePath: string, line: number) => void;
  onAddComment?: (draft: InlineCommentDraft) => void;
  onSelectComment?: (threadId: string) => void;
  onCollabState?: (state: { connected: boolean; synced: boolean; unsynced: number; peers: CollabPeer[] }) => void;
}

export function LatexEditor({
  ref,
  pageId,
  publicToken,
  file,
  content,
  loading,
  readOnly,
  canComment = false,
  errors,
  warnings,
  comments = [],
  activeCommentId = null,
  jumpTarget,
  onChange,
  onLiveContentChange,
  onCursorLineChange,
  onSaveAndCompile,
  onSyncToPdf,
  onAddComment,
  onSelectComment,
  onCollabState,
}: LatexEditorProps) {
  const { user } = useSession();
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const visualRef = useRef<LatexVisualEditorHandle>(null);
  const lastJumpSeqRef = useRef<number | null>(null);
  const readOnlyComp = useRef(new Compartment());
  const langComp = useRef(new Compartment());
  const onChangeRef = useRef(onChange);
  const onLiveContentRef = useRef(onLiveContentChange);
  const onCursorLineRef = useRef(onCursorLineChange);
  const onSaveRef = useRef(onSaveAndCompile);
  const onSyncRef = useRef(onSyncToPdf);
  const onSelectCommentRef = useRef(onSelectComment);
  const onCollabStateRef = useRef(onCollabState);
  onChangeRef.current = onChange;
  onLiveContentRef.current = onLiveContentChange;
  onCursorLineRef.current = onCursorLineChange;
  onSaveRef.current = onSaveAndCompile;
  onSyncRef.current = onSyncToPdf;
  onSelectCommentRef.current = onSelectComment;
  onCollabStateRef.current = onCollabState;

  const isText = file?.kind === "text";
  const filePath = file?.path ?? "";
  const fileIsBib = useMemo(() => isBibFile(filePath), [filePath]);
  const fileIsTex = useMemo(() => isTexFile(filePath), [filePath]);

  const [editorMode, setEditorMode] = useState<"code" | "visual">("code");
  const [liveDoc, setLiveDoc] = useState<string>(content ?? "");

  // Non-TeX files always stay in Code mode.
  useEffect(() => {
    if (!fileIsTex) setEditorMode("code");
  }, [fileIsTex, filePath]);

  useEffect(() => {
    if (content !== null) {
      setLiveDoc(content);
      onLiveContentRef.current?.(content);
    }
  }, [content, filePath]);

  const [collab, setCollab] = useState<{
    doc: Y.Doc;
    provider: HocuspocusProvider;
    synced: boolean;
    connected: boolean;
    unsynced: number;
    peers: CollabPeer[];
  } | null>(null);
  const [fallbackReady, setFallbackReady] = useState(false);
  const [reconnectNonce, setReconnectNonce] = useState(0);
  const [peersOpen, setPeersOpen] = useState(false);

  // Connect Hocuspocus Yjs document for the currently open text file (skipped for public read-only links).
  useEffect(() => {
    if (publicToken || !isText || !filePath || typeof window === "undefined" || typeof WebSocket === "undefined") {
      setCollab(null);
      setFallbackReady(true);
      return;
    }
    setFallbackReady(false);
    const doc = new Y.Doc();
    const provider = new HocuspocusProvider({
      url: collabUrl(),
      name: latexCollabDocName(pageId, filePath),
      document: doc,
      token: "session",
    });

    let connected = false;
    let wasSynced = false;
    const refresh = () => {
      const peers = provider.awareness ? listOnlinePeers(provider.awareness, user?.id) : [];
      const next = {
        doc,
        provider,
        synced: provider.isSynced,
        connected,
        unsynced: provider.unsyncedChanges,
        peers,
      };
      setCollab(next);
      onCollabStateRef.current?.({
        connected: next.connected,
        synced: next.synced,
        unsynced: next.unsynced,
        peers: next.peers,
      });
    };

    provider.on("synced", () => {
      wasSynced = true;
      refresh();
    });
    provider.on("close", () => {
      // After a server restart, the server seeds a fresh Y.Doc from plain text with a new clientID;
      // recreating the client Y.Doc prevents Yjs CRDT from duplicating the entire file on reconnect.
      if (wasSynced && provider.unsyncedChanges === 0) {
        setReconnectNonce((n) => n + 1);
      }
    });
    provider.on("status", ({ status }: { status: string }) => {
      connected = status === "connected";
      refresh();
    });
    provider.on("unsyncedChanges", refresh);
    provider.awareness?.on("change", refresh);
    refresh();

    // If WebSocket is unavailable (e.g. offline), allow falling back to REST content.
    const fallbackTimer = window.setTimeout(() => {
      if (!provider.isSynced) setFallbackReady(true);
    }, 1200);

    return () => {
      window.clearTimeout(fallbackTimer);
      provider.awareness?.off("change", refresh);
      provider.destroy();
      doc.destroy();
      setCollab(null);
      onCollabStateRef.current?.({ connected: false, synced: false, unsynced: 0, peers: [] });
    };
  }, [pageId, publicToken, filePath, isText, reconnectNonce]);

  const collabReady = !!collab?.synced;
  const canMountEditor = isText && (collabReady || (!loading && content !== null && fallbackReady));

  // Mount CodeMirror 6 when editing a text file (collaborative via Yjs when synced, else REST fallback).
  useEffect(() => {
    if (!canMountEditor || !hostRef.current) return;

    const useYjs = !!(collab && collab.synced);
    const ytext = useYjs ? collab.doc.getText(LATEX_COLLAB_FIELD) : null;
    const initialDoc = useYjs ? ytext!.toString() : (content ?? "");

    const saveKeymap = keymap.of([
      {
        key: "Mod-s",
        preventDefault: true,
        run: () => {
          onSaveRef.current();
          return true;
        },
      },
      {
        key: "Mod-Enter",
        preventDefault: true,
        run: () => {
          onSaveRef.current();
          return true;
        },
      },
      {
        key: "Mod-Shift-j",
        preventDefault: true,
        run: (view) => {
          if (!onSyncRef.current || !filePath) return false;
          const ln = view.state.doc.lineAt(view.state.selection.main.head).number;
          onSyncRef.current(filePath, ln);
          return true;
        },
      },
    ]);

    const commentGutter = gutter({
      class: "cm-commentGutter",
      lineMarker(view, line) {
        const state = view.state.field(commentLinesField, false);
        if (!state) return null;
        const lineNum = view.state.doc.lineAt(line.from).number;
        const match = state.comments.find((c) => (!c.resolved || c.id === state.activeId) && c.startLine === lineNum);
        return match ? new CommentDotMarker(match.id) : null;
      },
      domEventHandlers: {
        click(view, line) {
          const state = view.state.field(commentLinesField, false);
          if (!state) return false;
          const lineNum = view.state.doc.lineAt(line.from).number;
          const match = state.comments.find((c) => (!c.resolved || c.id === state.activeId) && c.startLine === lineNum);
          if (match) {
            onSelectCommentRef.current?.(match.id);
            return true;
          }
          return false;
        },
      },
    });

    const extensions = [
      lineNumbers(),
      commentGutter,
      highlightActiveLineGutter(),
      highlightActiveLine(),
      ...(useYjs
        ? [
            createYCollabExtension(ytext!, collab.provider.awareness, {
              id: user?.id,
              name: user?.name ?? t("latex.unknownAuthor"),
              colorIndex: peerColorIndex(user?.id ?? user?.name ?? "me"),
            }),
          ]
        : [history()]),
      drawSelection(),
      foldGutter(),
      indentOnInput(),
      bracketMatching(),
      search({ top: true }),
      lintGutter(),
      syncHighlightField,
      commentLinesField,
      commentDecorationsField,
      langComp.current.of(fileIsBib ? bibtexLanguage : texLanguage),
      readOnlyComp.current.of(EditorState.readOnly.of(readOnly)),
      syntaxHighlighting(semanticHighlight),
      editorTheme,
      EditorView.lineWrapping,
      saveKeymap,
      keymap.of([...defaultKeymap, ...(useYjs ? [] : historyKeymap), ...searchKeymap, ...foldKeymap, indentWithTab]),
      EditorView.updateListener.of((update) => {
        if (update.docChanged) {
          const text = update.state.doc.toString();
          setLiveDoc(text);
          onLiveContentRef.current?.(text);
          onChangeRef.current(text, useYjs);
        }
        if (update.selectionSet || update.docChanged) {
          const ln = update.state.doc.lineAt(update.state.selection.main.head).number;
          onCursorLineRef.current?.(ln);
        }
      }),
    ];

    const state = EditorState.create({ doc: initialDoc, extensions });
    const view = new EditorView({ state, parent: hostRef.current });
    viewRef.current = view;
    setLiveDoc(initialDoc);
    onLiveContentRef.current?.(initialDoc);
    onCursorLineRef.current?.(1);
    return () => {
      view.destroy();
      viewRef.current = null;
    };
    // Re-mount only when switching files or transitioning into collaborative sync mode.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filePath, isText, canMountEditor, collabReady]);

  // Sync external REST content changes when not in collaborative Yjs mode.
  useEffect(() => {
    const view = viewRef.current;
    if (!view || collabReady || content === null) return;
    if (view.state.doc.toString() !== content) {
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: content } });
    }
  }, [content, collabReady]);

  // Sync read-only state and language mode.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: [
        readOnlyComp.current.reconfigure(EditorState.readOnly.of(readOnly)),
        langComp.current.reconfigure(fileIsBib ? bibtexLanguage : texLanguage),
      ],
    });
  }, [readOnly, fileIsBib]);

  // Sync inline comment line markers into CodeMirror.
  useEffect(() => {
    const view = viewRef.current;
    if (!view || !isText) return;
    view.dispatch({ effects: setCommentLines.of({ comments, activeId: activeCommentId }) });
  }, [comments, activeCommentId, isText, filePath, collabReady]);

  // Push inline compile diagnostics into CodeMirror.
  useEffect(() => {
    const view = viewRef.current;
    if (!view || !isText) return;
    const doc = view.state.doc;
    const diags: Diagnostic[] = [];
    const pushProblem = (p: LatexProblem, severity: "error" | "warning") => {
      const lineNum = Math.min(Math.max(1, p.line ?? 1), doc.lines);
      const line = doc.line(lineNum);
      diags.push({
        from: line.from,
        to: Math.max(line.from, line.to),
        severity,
        message: p.message,
      });
    };
    for (const err of errors) pushProblem(err, "error");
    for (const warn of warnings) pushProblem(warn, "warning");
    view.dispatch(setDiagnostics(view.state, diags));
  }, [errors, warnings, isText, filePath, collabReady]);

  useImperativeHandle(
    ref,
    () => ({
      getVisibleLine() {
        if (editorMode === "visual" && fileIsTex) {
          return visualRef.current?.getVisibleLine() ?? 1;
        }
        const view = viewRef.current;
        if (!view) return 1;
        const scroller = view.scrollDOM;
        const anchorY = scroller.scrollTop + scroller.clientHeight * 0.35;
        const block = view.lineBlockAtHeight(Math.max(0, anchorY));
        return view.state.doc.lineAt(block.from).number;
      },
    }),
    [editorMode, fileIsTex],
  );

  // Jump to target line (from diagnostics, reverse SyncTeX, or comment click) and optionally highlight.
  useEffect(() => {
    const view = viewRef.current;
    if (!view || !jumpTarget) return;
    if (jumpTarget.file && jumpTarget.file !== filePath) return;
    if (lastJumpSeqRef.current === jumpTarget.seq) return;
    lastJumpSeqRef.current = jumpTarget.seq;
    const lineNum = Math.min(Math.max(1, jumpTarget.line), view.state.doc.lines);
    const line = view.state.doc.line(lineNum);
    view.dispatch({
      selection: { anchor: line.from, head: line.to },
      effects: [
        EditorView.scrollIntoView(line.from, { y: "center" }),
        ...(jumpTarget.highlight ? [setSyncHighlight.of(lineNum)] : []),
      ],
    });
    view.focus();
    if (!jumpTarget.highlight) return;
    const timer = window.setTimeout(() => {
      if (viewRef.current === view) view.dispatch({ effects: setSyncHighlight.of(null) });
    }, 2200);
    return () => window.clearTimeout(timer);
  }, [jumpTarget, filePath, collabReady]);

  const handleAddCommentClick = () => {
    if (!onAddComment || !filePath) return;
    const view = viewRef.current;
    if (!view) return;
    const sel = view.state.selection.main;
    const startLine = view.state.doc.lineAt(sel.from).number;
    const endLine = view.state.doc.lineAt(sel.to).number;
    const selectedText = sel.empty ? view.state.doc.line(startLine).text : view.state.doc.sliceString(sel.from, sel.to);
    onAddComment({
      path: filePath,
      startLine,
      endLine,
      quote: selectedText.trim().slice(0, 300),
    });
  };

  if (!file) {
    return (
      <div className="flex h-full min-w-0 flex-1 flex-col bg-card" data-latex-editor-empty>
        <Empty icon={FileCode2} title={t("latex.selectFileTitle")} text={t("latex.selectFileHelp")} />
      </div>
    );
  }

  if (file.kind === "binary") {
    const url = latexRawUrl(pageId, file.path, publicToken);
    if (isImageFile(file)) {
      return (
        <div className="flex h-full min-w-0 flex-1 flex-col bg-canvas" data-latex-image-preview>
          <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-line bg-card px-3">
            <span className="min-w-0 truncate text-xs font-medium text-ink" title={file.path}>
              {file.path}
            </span>
            <div className="flex shrink-0 items-center gap-2">
              <span className="text-xs text-dim tabular-nums">{formatBytes(file.size)}</span>
              <Button asChild size="sm" variant="plain" className="h-7 px-2 text-xs">
                <a href={url} download>
                  <Download className="size-3.5" />
                  {t("latex.downloadFile")}
                </a>
              </Button>
            </div>
          </div>
          <div className="ag-scroll flex flex-1 items-center justify-center overflow-auto p-6">
            <img
              src={url}
              alt={file.path}
              className="max-h-full max-w-full rounded-lg border border-line bg-card object-contain"
            />
          </div>
        </div>
      );
    }

    return (
      <div className="flex h-full min-w-0 flex-1 flex-col bg-card" data-latex-binary-preview>
        <Empty
          icon={File}
          title={file.path}
          text={`${file.mimeType ?? t("latex.binaryFile")} · ${formatBytes(file.size)}`}
          action={
            <Button asChild size="sm" variant="plain">
              <a href={url} download>
                <Download className="size-4" />
                {t("latex.downloadFile")}
              </a>
            </Button>
          }
        />
      </div>
    );
  }

  const handleApplyVisualEdit = (from: number, to: number, insert: string) => {
    const view = viewRef.current;
    if (view) {
      view.dispatch({ changes: { from, to, insert } });
      return;
    }
    const next = liveDoc.slice(0, from) + insert + liveDoc.slice(to);
    setLiveDoc(next);
    onLiveContentRef.current?.(next);
    onChangeRef.current(next, false);
  };

  const peers = collab?.peers ?? [];
  const headerBtn =
    "inline-flex h-7 shrink-0 items-center gap-1 rounded-md px-2 text-xs text-dim transition-colors hover:bg-fill hover:text-ink disabled:opacity-40 whitespace-nowrap";

  return (
    <div className="flex h-full min-w-0 flex-1 flex-col bg-card" data-latex-editor>
      <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-line px-3">
        <div className="flex min-w-0 items-center gap-2">
          <span className="min-w-0 truncate text-xs font-medium text-ink" title={file.path}>
            {file.path}
          </span>
          {peers.length > 0 && (
            <Popover.Root open={peersOpen} onOpenChange={setPeersOpen}>
              <Popover.Trigger asChild>
                <button
                  type="button"
                  onMouseEnter={() => setPeersOpen(true)}
                  onMouseLeave={() => setPeersOpen(false)}
                  className="inline-flex shrink-0 items-center gap-1 rounded-full bg-fill px-2 py-0.5 text-xs text-ink tabular-nums transition-colors hover:bg-fill/80"
                  title={peers.map((p) => p.name).join(", ")}
                  data-latex-online-peers
                >
                  <Users className="size-3 text-accent" />
                  {peers.length}
                </button>
              </Popover.Trigger>
              <Popover.Portal>
                <Popover.Content
                  side="bottom"
                  align="start"
                  sideOffset={6}
                  onMouseEnter={() => setPeersOpen(true)}
                  onMouseLeave={() => setPeersOpen(false)}
                  className="z-50 min-w-36 rounded-lg border border-line bg-card p-1.5 text-xs text-ink"
                  data-latex-online-peers-popover
                >
                  <div className="flex flex-col gap-1">
                    {peers.map((p) => (
                      <div key={p.userId ?? p.clientId} className="flex items-center gap-2 rounded-md px-1.5 py-1">
                        <span className="inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-accent/15 text-xs font-medium text-accent">
                          {p.name.slice(0, 1).toUpperCase()}
                        </span>
                        <span className="truncate text-ink">{p.name}</span>
                      </div>
                    ))}
                  </div>
                </Popover.Content>
              </Popover.Portal>
            </Popover.Root>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {fileIsTex && (
            <div
              role="tablist"
              aria-label={t("latex.editorMode")}
              className="inline-flex h-7 shrink-0 items-center rounded-md border border-line bg-fill p-0.5"
              data-latex-mode-switch
            >
              <button
                type="button"
                role="tab"
                aria-selected={editorMode === "code"}
                onClick={() => setEditorMode("code")}
                data-latex-mode-code
                className={`inline-flex h-6 items-center rounded px-2 text-xs whitespace-nowrap transition-colors ${
                  editorMode === "code" ? "bg-card font-medium text-ink" : "text-dim hover:text-ink"
                }`}
              >
                {t("latex.modeCode")}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={editorMode === "visual"}
                onClick={() => setEditorMode("visual")}
                data-latex-mode-visual
                className={`inline-flex h-6 items-center rounded px-2 text-xs whitespace-nowrap transition-colors ${
                  editorMode === "visual" ? "bg-card font-medium text-ink" : "text-dim hover:text-ink"
                }`}
              >
                {t("latex.modeVisual")}
              </button>
            </div>
          )}
          {canComment && onAddComment && (
            <button
              type="button"
              onClick={handleAddCommentClick}
              className={headerBtn}
              title={t("latex.addInlineComment")}
              aria-label={t("latex.addInlineComment")}
              data-latex-add-comment
            >
              <MessageSquarePlus className="size-3.5" />
              <span className="hidden sm:inline">{t("latex.comment")}</span>
            </button>
          )}
          <span className="hidden shrink-0 pl-1 text-xs text-dim tabular-nums sm:inline">
            {formatBytes(file.size)}
          </span>
        </div>
      </div>
      {!canMountEditor ? (
        <div className="flex flex-1 flex-col gap-2 p-4" data-latex-editor-loading>
          <div className="h-4 w-2/3 animate-pulse rounded bg-fill" />
          <div className="h-4 w-1/2 animate-pulse rounded bg-fill" />
          <div className="h-4 w-3/4 animate-pulse rounded bg-fill" />
          <div className="h-4 w-1/3 animate-pulse rounded bg-fill" />
        </div>
      ) : (
        <>
          <div
            ref={hostRef}
            className={editorMode === "code" ? "min-h-0 flex-1 overflow-hidden" : "hidden"}
            data-latex-codemirror
          />
          {editorMode === "visual" && fileIsTex && (
            <LatexVisualEditor
              ref={visualRef}
              content={liveDoc}
              readOnly={readOnly}
              jumpLine={jumpTarget && (!jumpTarget.file || jumpTarget.file === filePath) ? { line: jumpTarget.line, seq: jumpTarget.seq } : null}
              onCursorLineChange={(ln) => onCursorLineRef.current?.(ln)}
              onApplyEdit={handleApplyVisualEdit}
            />
          )}
        </>
      )}
    </div>
  );
}
