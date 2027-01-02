import { useEffect, useMemo, useRef } from "react";
import { Download, File, FileCode2 } from "lucide-react";
import { EditorState, Compartment } from "@codemirror/state";
import {
  EditorView,
  drawSelection,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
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
import { t, type LatexFile, type LatexProblem } from "@nootion/shared";
import { Button } from "../ui/button";
import { Empty } from "../ui/empty";
import { latexRawUrl } from "./api";
import { formatBytes, isBibFile, isImageFile } from "./tree";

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
});

export interface JumpTarget {
  line: number;
  seq: number;
}

interface LatexEditorProps {
  pageId: string;
  file: LatexFile | null;
  content: string | null;
  loading: boolean;
  readOnly: boolean;
  errors: LatexProblem[];
  warnings: LatexProblem[];
  jumpTarget: JumpTarget | null;
  onChange: (value: string) => void;
  onSaveAndCompile: () => void;
}

export function LatexEditor({
  pageId,
  file,
  content,
  loading,
  readOnly,
  errors,
  warnings,
  jumpTarget,
  onChange,
  onSaveAndCompile,
}: LatexEditorProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const readOnlyComp = useRef(new Compartment());
  const langComp = useRef(new Compartment());
  const onChangeRef = useRef(onChange);
  const onSaveRef = useRef(onSaveAndCompile);
  onChangeRef.current = onChange;
  onSaveRef.current = onSaveAndCompile;

  const isText = file?.kind === "text";
  const filePath = file?.path ?? "";
  const fileIsBib = useMemo(() => isBibFile(filePath), [filePath]);

  // Mount CodeMirror 6 when editing a text file.
  useEffect(() => {
    if (!isText || loading || content === null || !hostRef.current) return;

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
    ]);

    const state = EditorState.create({
      doc: content,
      extensions: [
        lineNumbers(),
        highlightActiveLineGutter(),
        highlightActiveLine(),
        history(),
        drawSelection(),
        foldGutter(),
        indentOnInput(),
        bracketMatching(),
        search({ top: true }),
        lintGutter(),
        langComp.current.of(fileIsBib ? bibtexLanguage : texLanguage),
        readOnlyComp.current.of(EditorState.readOnly.of(readOnly)),
        syntaxHighlighting(semanticHighlight),
        editorTheme,
        EditorView.lineWrapping,
        saveKeymap,
        keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap, ...foldKeymap, indentWithTab]),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) onChangeRef.current(update.state.doc.toString());
        }),
      ],
    });

    const view = new EditorView({ state, parent: hostRef.current });
    viewRef.current = view;
    return () => {
      view.destroy();
      viewRef.current = null;
    };
    // Re-create editor only when switching files or finishing initial load.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filePath, isText, loading]);

  // Sync external content changes (e.g. after reload or restore) without clobbering cursor.
  useEffect(() => {
    const view = viewRef.current;
    if (!view || content === null) return;
    if (view.state.doc.toString() !== content) {
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: content } });
    }
  }, [content]);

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
  }, [errors, warnings, isText, filePath]);

  // Jump to target line when clicking an error or warning.
  useEffect(() => {
    const view = viewRef.current;
    if (!view || !jumpTarget) return;
    const lineNum = Math.min(Math.max(1, jumpTarget.line), view.state.doc.lines);
    const line = view.state.doc.line(lineNum);
    view.dispatch({
      selection: { anchor: line.from, head: line.to },
      effects: EditorView.scrollIntoView(line.from, { y: "center" }),
    });
    view.focus();
  }, [jumpTarget]);

  if (!file) {
    return (
      <div className="flex h-full min-w-0 flex-1 flex-col bg-card" data-latex-editor-empty>
        <Empty icon={FileCode2} title={t("latex.selectFileTitle")} text={t("latex.selectFileHelp")} />
      </div>
    );
  }

  if (file.kind === "binary") {
    const url = latexRawUrl(pageId, file.path);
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

  return (
    <div className="flex h-full min-w-0 flex-1 flex-col bg-card" data-latex-editor>
      <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-line px-3">
        <span className="min-w-0 truncate text-xs font-medium text-ink" title={file.path}>
          {file.path}
        </span>
        <span className="shrink-0 text-xs text-dim tabular-nums">{formatBytes(file.size)}</span>
      </div>
      {loading ? (
        <div className="flex flex-1 flex-col gap-2 p-4" data-latex-editor-loading>
          <div className="h-4 w-2/3 animate-pulse rounded bg-fill" />
          <div className="h-4 w-1/2 animate-pulse rounded bg-fill" />
          <div className="h-4 w-3/4 animate-pulse rounded bg-fill" />
          <div className="h-4 w-1/3 animate-pulse rounded bg-fill" />
        </div>
      ) : (
        <div ref={hostRef} className="min-h-0 flex-1 overflow-hidden" data-latex-codemirror />
      )}
    </div>
  );
}
