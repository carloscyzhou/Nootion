// @vitest-environment jsdom
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  latexCollabDocName,
  latexCommentAnchor,
  parseLatexCollabDocName,
  parseLatexCommentAnchor,
  type LatexCompile,
  type LatexFile,
} from "@nootion/shared";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import * as Y from "yjs";
import {
  baseName,
  buildLatexTree,
  formatBytes,
  isBibFile,
  isImageFile,
  isTexFile,
  joinLatexPath,
  parentDir,
  resolveProblemFile,
} from "../src/latex/tree";
import { latexExportUrl, latexPdfDownloadUrl, latexPdfUrl, latexRawUrl } from "../src/latex/api";
import { createYCollabExtension, listOnlinePeers, peerColorIndex, type CollabAwareness } from "../src/latex/yCollab";
import { PageGlyph } from "../src/lib/icons";
import { LatexFileTree } from "../src/latex/LatexFileTree";
import { LatexPreview } from "../src/latex/LatexPreview";
import { LatexCommentsPanel } from "../src/latex/LatexCommentsPanel";
import { LatexHistoryDialog } from "../src/latex/LatexHistoryDialog";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const makeFile = (partial: Partial<LatexFile> & Pick<LatexFile, "path">): LatexFile => ({
  kind: "text",
  size: 120,
  mimeType: "text/plain",
  version: 1,
  updatedAt: "2027-01-03T00:00:00.000Z",
  ...partial,
});

describe("latex tree helpers", () => {
  it("builds a sorted tree with folders before files and inferred parent folders", () => {
    const files: LatexFile[] = [
      makeFile({ path: "main.tex" }),
      makeFile({ path: "refs.bib" }),
      makeFile({ path: "chapters/intro.tex" }),
      makeFile({ path: "chapters/method.tex" }),
      makeFile({ path: "figures", kind: "folder", size: 0, mimeType: null }),
      makeFile({ path: "figures/arch.png", kind: "binary", size: 2048, mimeType: "image/png" }),
    ];

    const tree = buildLatexTree(files);
    expect(tree.map((n) => `${n.kind}:${n.name}`)).toEqual([
      "folder:chapters",
      "folder:figures",
      "text:main.tex",
      "text:refs.bib",
    ]);
    expect(tree[0]!.children.map((n) => n.path)).toEqual(["chapters/intro.tex", "chapters/method.tex"]);
    expect(tree[1]!.children.map((n) => n.path)).toEqual(["figures/arch.png"]);
  });

  it("classifies file types and joins/splits paths accurately", () => {
    expect(isTexFile("main.tex")).toBe(true);
    expect(isTexFile("paper.ltx")).toBe(true);
    expect(isTexFile("refs.bib")).toBe(false);
    expect(isBibFile("refs.bib")).toBe(true);
    expect(isImageFile(makeFile({ path: "fig/a.png", kind: "binary", mimeType: "image/png" }))).toBe(true);
    expect(isImageFile(makeFile({ path: "fig/a.pdf", kind: "binary", mimeType: "application/pdf" }))).toBe(false);
    expect(isImageFile(makeFile({ path: "figures", kind: "folder", mimeType: null }))).toBe(false);

    expect(parentDir("chapters/intro.tex")).toBe("chapters");
    expect(parentDir("main.tex")).toBe("");
    expect(baseName("chapters/intro.tex")).toBe("intro.tex");
    expect(joinLatexPath("chapters/", "/intro.tex")).toBe("chapters/intro.tex");
    expect(joinLatexPath("", "main.tex")).toBe("main.tex");
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(2048)).toBe("2.0 KB");
    expect(formatBytes(2 * 1024 * 1024)).toBe("2.00 MB");
  });

  it("resolves problem file paths from TeX logs against project files", () => {
    const files: LatexFile[] = [
      makeFile({ path: "main.tex" }),
      makeFile({ path: "chapters/intro.tex" }),
    ];
    expect(resolveProblemFile(null, files, "main.tex")).toBe("main.tex");
    expect(resolveProblemFile("./main.tex", files, "main.tex")).toBe("main.tex");
    expect(resolveProblemFile("./chapters/intro.tex", files, "main.tex")).toBe("chapters/intro.tex");
    expect(resolveProblemFile("intro.tex", files, "main.tex")).toBe("chapters/intro.tex");
    expect(resolveProblemFile("missing.tex", files, "main.tex")).toBeNull();
  });

  it("builds API resource URLs with proper encoding", () => {
    expect(latexRawUrl("p1", "figures/a b.png")).toBe("/api/latex/p1/raw?path=figures%2Fa%20b.png");
    expect(latexExportUrl("p1")).toBe("/api/latex/p1/export");
    expect(latexPdfUrl("p1", "c1")).toBe("/api/latex/p1/pdf?v=c1");
    expect(latexPdfDownloadUrl("p1")).toBe("/api/latex/p1/pdf?download=1");
  });
});

describe("latex sidebar & workbench components", () => {
  it("renders a dedicated Lucide icon for latex pages in PageGlyph", () => {
    const html = renderToStaticMarkup(createElement(PageGlyph, { icon: null, kind: "latex" }));
    expect(html).toContain("data-latex-mark");
  });

  it("renders the file tree with CRUD toolbar actions and main-file badge", () => {
    const files: LatexFile[] = [
      makeFile({ path: "main.tex" }),
      makeFile({ path: "refs.bib" }),
    ];
    const html = renderToStaticMarkup(
      createElement(LatexFileTree, {
        pageId: "p1",
        files,
        mainFile: "main.tex",
        selectedPath: "main.tex",
        dirtyPaths: new Set(["main.tex"]),
        canEdit: true,
        onSelect: vi.fn(),
        onCreateFile: vi.fn().mockResolvedValue(undefined),
        onCreateFolder: vi.fn().mockResolvedValue(undefined),
        onRenameOrMove: vi.fn().mockResolvedValue(undefined),
        onDelete: vi.fn().mockResolvedValue(undefined),
        onUploadFiles: vi.fn().mockResolvedValue(undefined),
        onImportZip: vi.fn().mockResolvedValue(undefined),
      }),
    );
    expect(html).toContain("data-latex-new-file");
    expect(html).toContain("data-latex-new-folder");
    expect(html).toContain("data-latex-upload");
    expect(html).toContain("data-latex-import-zip");
    expect(html).toContain("data-latex-export-zip");
    expect(html).toContain('data-latex-file-row="main.tex"');
    expect(html).toContain('data-latex-file-row="refs.bib"');
  });

  it("renders preview toolbar, empty PDF state, and compile error/warning counters", () => {
    const lastCompile: LatexCompile = {
      id: "c1",
      status: "error",
      compiler: "xelatex",
      mainFile: "main.tex",
      durationMs: 1500,
      errors: [{ file: "main.tex", line: 12, message: "Undefined control sequence" }],
      warnings: [{ file: "main.tex", line: 4, message: "Overfull hbox" }],
      pdf: null,
      createdAt: "2027-01-03T00:00:00.000Z",
    };
    const qc = new QueryClient();
    const html = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(LatexPreview, {
          pageId: "p1",
          pdf: null,
          lastCompile,
          compiling: false,
          canEdit: true,
          onCompile: vi.fn(),
          onJumpToProblem: vi.fn(),
        }),
      ),
    );
    expect(html).toContain("data-latex-preview");
    expect(html).toContain("data-latex-zoom-in");
    expect(html).toContain("data-latex-zoom-out");
    expect(html).toContain("data-latex-fit-width");
    expect(html).toContain("data-latex-error-count");
    expect(html).toContain("data-latex-warning-count");
    expect(html).toContain("1.5s");
  });
});

function createMockAwareness(clientID: number): CollabAwareness & { emit(): void; states: Map<number, Record<string, unknown>> } {
  const states = new Map<number, Record<string, unknown>>();
  const listeners = new Set<() => void>();
  return {
    clientID,
    states,
    getStates: () => states,
    setLocalStateField(field, value) {
      const cur = states.get(clientID) ?? {};
      states.set(clientID, { ...cur, [field]: value });
      for (const fn of listeners) fn();
    },
    on(_event, fn) {
      listeners.add(fn);
    },
    off(_event, fn) {
      listeners.delete(fn);
    },
    emit() {
      for (const fn of listeners) fn();
    },
  };
}

describe("latex stage 3: collab, comments, history & protocol helpers", () => {
  it("encodes and parses collab document names and line comment anchors", () => {
    const docName = latexCollabDocName("page-123", "chapters/intro.tex");
    expect(docName).toBe("latex:page-123:chapters/intro.tex");
    expect(parseLatexCollabDocName(docName)).toEqual({ pageId: "page-123", path: "chapters/intro.tex" });
    expect(parseLatexCollabDocName("page-123")).toBeNull();
    expect(parseLatexCollabDocName("latex:page-123:../escape.tex")).toBeNull();

    const anchor = latexCommentAnchor("main.tex", 5, 8);
    expect(parseLatexCommentAnchor(anchor)).toEqual({ path: "main.tex", startLine: 5, endLine: 8 });
    expect(parseLatexCommentAnchor({ start: "abc", end: "def" })).toBeNull();
    expect(parseLatexCommentAnchor(null)).toBeNull();
  });

  it("synchronizes edits and remote collaborator awareness between two CodeMirror 6 Yjs instances", () => {
    const docA = new Y.Doc();
    const docB = new Y.Doc();
    const textA = docA.getText("content");
    const textB = docB.getText("content");
    textA.insert(0, "\\section{Title}\n");
    Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA));

    docA.on("update", (u) => Y.applyUpdate(docB, u));
    docB.on("update", (u) => Y.applyUpdate(docA, u));

    const awarenessA = createMockAwareness(1);
    const awarenessB = createMockAwareness(2);

    const hostA = document.createElement("div");
    const hostB = document.createElement("div");
    const viewA = new EditorView({
      state: EditorState.create({
        doc: textA.toString(),
        extensions: [createYCollabExtension(textA, awarenessA, { name: "Alice", colorIndex: peerColorIndex("a") })],
      }),
      parent: hostA,
    });
    const viewB = new EditorView({
      state: EditorState.create({
        doc: textB.toString(),
        extensions: [createYCollabExtension(textB, awarenessB, { name: "Bob", colorIndex: peerColorIndex("b") })],
      }),
      parent: hostB,
    });

    // Local edit in A propagates to B via Yjs.
    viewA.dispatch({ changes: { from: viewA.state.doc.length, insert: "Hello from A\n" } });
    expect(viewB.state.doc.toString()).toBe("\\section{Title}\nHello from A\n");

    // Remote edit in B propagates to A via Yjs.
    viewB.dispatch({ changes: { from: 0, to: 0, insert: "% comment\n" } });
    expect(viewA.state.doc.toString()).toBe("% comment\n\\section{Title}\nHello from A\n");

    // Awareness lists remote peers excluding self.
    awarenessA.states.set(2, awarenessB.states.get(2)!);
    awarenessA.emit();
    expect(listOnlinePeers(awarenessA).map((p) => p.name)).toEqual(["Bob"]);

    viewA.destroy();
    viewB.destroy();
    docA.destroy();
    docB.destroy();
  });

  it("renders inline comments panel and history dialog with expected controls", () => {
    const qc = new QueryClient();
    const commentsHtml = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(LatexCommentsPanel, {
          pageId: "p1",
          activePath: "main.tex",
          canComment: true,
          activeThreadId: null,
          draft: { path: "main.tex", startLine: 3, endLine: 4, quote: "\\section{Intro}" },
          onSelectThread: vi.fn(),
          onJumpToLine: vi.fn(),
          onClearDraft: vi.fn(),
          onClose: vi.fn(),
        }),
      ),
    );
    expect(commentsHtml).toContain("data-latex-comments-panel");
    expect(commentsHtml).toContain("data-latex-comment-draft");
    expect(commentsHtml).toContain("L3-4");

    const historyHtml = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(LatexHistoryDialog, {
          pageId: "p1",
          pageTitle: "Paper",
          canEdit: true,
          onRestored: vi.fn().mockResolvedValue(undefined),
          onClose: vi.fn(),
        }),
      ),
    );
    expect(historyHtml).toContain("data-latex-history-dialog");
    expect(historyHtml).toContain("data-latex-save-snapshot");
  });
});
