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
  getCompileStaleState,
  hasDocumentClass,
  isBibFile,
  isImageFile,
  isTexFile,
  joinLatexPath,
  parentDir,
  resolveCompileTarget,
  resolveProblemFile,
} from "../src/latex/tree";
import { latexExportUrl, latexPdfDownloadUrl, latexPdfUrl, latexRawUrl } from "../src/latex/api";
import { createYCollabExtension, listOnlinePeers, peerColorIndex, type CollabAwareness } from "../src/latex/yCollab";
import { PageGlyph } from "../src/lib/icons";
import { LatexCompilerMenu } from "../src/latex/LatexCompilerMenu";
import { LatexFileTree } from "../src/latex/LatexFileTree";
import { LatexOutline } from "../src/latex/LatexOutline";
import { LatexPreview } from "../src/latex/LatexPreview";
import { LatexCommentsPanel } from "../src/latex/LatexCommentsPanel";
import { LatexHistoryDialog } from "../src/latex/LatexHistoryDialog";
import { LatexVisualEditor } from "../src/latex/LatexVisualEditor";
import { buildOutlineTree, findActiveOutlineId, parseLatexOutline } from "../src/latex/outline";
import {
  parseInlineLatex,
  parseLatexVisualBlocks,
  serializeBlockEdit,
  serializeListItemEdit,
  type ListBlock,
} from "../src/latex/visual";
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

  it("builds API resource URLs with proper encoding for auth and public links", () => {
    expect(latexRawUrl("p1", "figures/a b.png")).toBe("/api/latex/p1/raw?path=figures%2Fa%20b.png");
    expect(latexExportUrl("p1")).toBe("/api/latex/p1/export");
    expect(latexPdfUrl("p1", "c1")).toBe("/api/latex/p1/pdf?v=c1");
    expect(latexPdfDownloadUrl("p1")).toBe("/api/latex/p1/pdf?download=1");

    expect(latexRawUrl("p1", "figures/a b.png", "tok 1")).toBe("/api/public/tok%201/latex/p1/raw?path=figures%2Fa%20b.png");
    expect(latexExportUrl("p1", "tok1")).toBe("/api/public/tok1/latex/p1/export");
    expect(latexPdfUrl("p1", "c1", "tok1")).toBe("/api/public/tok1/latex/p1/pdf?v=c1");
    expect(latexPdfDownloadUrl("p1", "tok1")).toBe("/api/public/tok1/latex/p1/pdf?download=1");
  });
});

describe("latex sidebar & workbench components", () => {
  it("renders a dedicated Lucide icon for latex pages in PageGlyph", () => {
    const html = renderToStaticMarkup(createElement(PageGlyph, { icon: null, kind: "latex" }));
    expect(html).toContain("data-latex-mark");
  });

  it("renders the file tree with CRUD toolbar actions and no main-file badge", () => {
    const files: LatexFile[] = [
      makeFile({ path: "main.tex" }),
      makeFile({ path: "refs.bib" }),
    ];
    const html = renderToStaticMarkup(
      createElement(LatexFileTree, {
        pageId: "p1",
        files,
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
    expect(html).not.toContain("主文件");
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

describe("latex overleaf experience upgrades", () => {
  it("rejects non-main files instead of silently falling back to another file", () => {
    expect(hasDocumentClass("\\documentclass{article}\n\\begin{document}")).toBe(true);
    expect(hasDocumentClass("% \\documentclass{article}\n\\section{Intro}")).toBe(false);
    expect(hasDocumentClass(null)).toBe(false);

    // Active file is a .tex document with \documentclass -> compile it directly
    expect(
      resolveCompileTarget({
        activeFile: makeFile({ path: "main_v2.tex" }),
        activeContent: "\\documentclass[11pt]{article}\n\\begin{document}\nHi\n\\end{document}",
      }),
    ).toEqual({ ok: true, mainFile: "main_v2.tex" });

    // Active file is a child .tex without \documentclass -> explicit error, never fallback
    expect(
      resolveCompileTarget({
        activeFile: makeFile({ path: "chapters/intro.tex" }),
        activeContent: "\\section{Intro}\nHello world.",
      }),
    ).toEqual({ ok: false, reason: "missingDocumentClass", filePath: "chapters/intro.tex" });

    // Active file is .bib or .sty -> explicit notTex error
    expect(
      resolveCompileTarget({
        activeFile: makeFile({ path: "references.bib" }),
        activeContent: "@article{a, title={A}}",
      }),
    ).toEqual({ ok: false, reason: "notTex", filePath: "references.bib" });

    expect(
      resolveCompileTarget({
        activeFile: makeFile({ path: "acl.sty" }),
        activeContent: "% style file",
      }),
    ).toEqual({ ok: false, reason: "notTex", filePath: "acl.sty" });

    // Active file is a binary image -> explicit notTex error
    expect(
      resolveCompileTarget({
        activeFile: makeFile({ path: "figures/arch.png", kind: "binary", mimeType: "image/png" }),
        activeContent: null,
      }),
    ).toEqual({ ok: false, reason: "notTex", filePath: "figures/arch.png" });

    // No active file -> explicit noFile error
    expect(
      resolveCompileTarget({
        activeFile: null,
        activeContent: null,
      }),
    ).toEqual({ ok: false, reason: "noFile", filePath: null });
  });

  it("renders read-only file tree and preview for public links while allowing compilation", () => {
    const files: LatexFile[] = [makeFile({ path: "main.tex" }), makeFile({ path: "refs.bib" })];
    const treeHtml = renderToStaticMarkup(
      createElement(LatexFileTree, {
        pageId: "p1",
        publicToken: "pub-tok",
        files,
        selectedPath: "main.tex",
        dirtyPaths: new Set<string>(),
        canEdit: false,
        onSelect: vi.fn(),
        onCreateFile: vi.fn().mockResolvedValue(undefined),
        onCreateFolder: vi.fn().mockResolvedValue(undefined),
        onRenameOrMove: vi.fn().mockResolvedValue(undefined),
        onDelete: vi.fn().mockResolvedValue(undefined),
        onUploadFiles: vi.fn().mockResolvedValue(undefined),
        onImportZip: vi.fn().mockResolvedValue(undefined),
      }),
    );
    expect(treeHtml).not.toContain("data-latex-new-file");
    expect(treeHtml).not.toContain("data-latex-upload");
    expect(treeHtml).not.toContain("data-latex-import-zip");
    expect(treeHtml).toContain("/api/public/pub-tok/latex/p1/export");

    const qc = new QueryClient();
    const previewHtml = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(LatexPreview, {
          pageId: "p1",
          publicToken: "pub-tok",
          pdf: { url: "/api/public/pub-tok/latex/p1/pdf?compile=c1", size: 1024, compileId: "c1" },
          lastCompile: {
            id: "c1",
            status: "success",
            compiler: "pdflatex",
            mainFile: "main.tex",
            durationMs: 1200,
            errors: [],
            warnings: [],
            pdf: { url: "/api/public/pub-tok/latex/p1/pdf?compile=c1", size: 1024 },
            createdAt: "2027-01-03T01:00:00.000Z",
          },
          compiling: false,
          stale: { reason: "mainFile", compiledFrom: "other.tex" },
          canEdit: false,
          canCompile: true,
          onCompile: vi.fn(),
          onJumpToProblem: vi.fn(),
        }),
      ),
    );
    expect(previewHtml).toContain("/api/public/pub-tok/latex/p1/pdf?download=1");
    expect(previewHtml).toContain("data-latex-stale-recompile");
  });

  it("renders custom compiler menu trigger without native select", () => {
    const html = renderToStaticMarkup(
      createElement(LatexCompilerMenu, {
        value: "xelatex",
        onChange: vi.fn(),
      }),
    );
    expect(html).toContain("data-latex-compiler");
    expect(html).toContain("xelatex");
    expect(html).not.toContain("<select");
  });

  it("parses and builds hierarchical LaTeX outline and tracks active cursor section", () => {
    const tex = [
      "\\documentclass{article}",
      "% \\section{Commented Out}",
      "\\begin{document}",
      "\\section{Introduction}",
      "Some text.",
      "\\subsection[Short]{Background and \\textbf{Context}}",
      "More text.",
      "\\subsubsection*{Details}",
      "\\section{Experiments}",
      "\\paragraph{Setup.}",
      "\\end{document}",
    ].join("\n");

    const items = parseLatexOutline(tex);
    expect(items.map((it) => `${it.command}:${it.title}@${it.line}`)).toEqual([
      "section:Introduction@4",
      "subsection:Background and Context@6",
      "subsubsection:Details@8",
      "section:Experiments@9",
      "paragraph:Setup.@10",
    ]);

    const tree = buildOutlineTree(items);
    expect(tree).toHaveLength(2);
    expect(tree[0]!.children).toHaveLength(1);
    expect(tree[0]!.children[0]!.children).toHaveLength(1);
    expect(tree[1]!.children).toHaveLength(1);

    expect(findActiveOutlineId(items, 2)).toBeNull();
    expect(findActiveOutlineId(items, 5)).toBe(items[0]!.id);
    expect(findActiveOutlineId(items, 7)).toBe(items[1]!.id);
    expect(findActiveOutlineId(items, 10)).toBe(items[4]!.id);

    const html = renderToStaticMarkup(
      createElement(LatexOutline, {
        content: tex,
        isTex: true,
        cursorLine: 7,
        collapsed: false,
        onToggleCollapse: vi.fn(),
        onSelectLine: vi.fn(),
      }),
    );
    expect(html).toContain("data-latex-outline");
    expect(html).toContain('data-latex-outline-item="6"');
    expect(html).toContain('data-active="true"');
  });

  it("parses LaTeX into lossless visual blocks and serializes edits without corrupting surrounding TeX", () => {
    const tex = [
      "\\documentclass{article}",
      "\\title{Role-Conditioned Memory}",
      "\\author{Anonymous ACL Submission}",
      "\\begin{document}",
      "\\maketitle",
      "\\begin{abstract}",
      "We propose \\textbf{RCM} with $O(n)$ cost.",
      "\\end{abstract}",
      "\\section{Method}",
      "A paragraph with \\textit{italic} and \\texttt{code}.",
      "\\begin{itemize}",
      "  \\item First point",
      "  \\item Second point",
      "\\end{itemize}",
      "\\begin{equation}",
      "E = mc^2",
      "\\end{equation}",
      "\\end{document}",
      "",
    ].join("\n");

    const blocks = parseLatexVisualBlocks(tex);
    // Strict lossless round-trip guarantee
    expect(blocks.map((b) => b.raw).join("")).toBe(tex);

    const kinds = blocks.filter((b) => !(b.kind === "raw" && b.raw.trim() === "")).map((b) => b.kind);
    expect(kinds).toEqual([
      "preamble",
      "title",
      "author",
      "preamble",
      "raw",
      "abstract",
      "heading",
      "paragraph",
      "list",
      "math",
      "raw",
    ]);

    const heading = blocks.find((b) => b.kind === "heading")!;
    expect(serializeBlockEdit(heading, "Our Method")).toBe("\\section{Our Method}\n");

    const list = blocks.find((b): b is ListBlock => b.kind === "list")!;
    expect(serializeListItemEdit(list, 1, "Updated second")).toContain("\\item Updated second");

    const inline = parseInlineLatex("We propose \\textbf{RCM} with $O(n)$ and \\cite{vaswani}.");
    expect(inline.map((tok) => tok.kind)).toEqual(["text", "bold", "text", "math", "text", "cite", "text"]);

    const visualHtml = renderToStaticMarkup(
      createElement(LatexVisualEditor, {
        content: tex,
        readOnly: false,
        onApplyEdit: vi.fn(),
      }),
    );
    expect(visualHtml).toContain("data-latex-visual-editor");
    expect(visualHtml).toContain("Role-Conditioned Memory");
    expect(visualHtml).toContain("Anonymous ACL Submission");
    expect(visualHtml).toContain('data-visual-kind="abstract"');
    expect(visualHtml).toContain('data-visual-kind="math"');
    expect(visualHtml).toContain('data-visual-kind="list"');
  });

  it("detects stale PDF state when switching main .tex files or editing project files", () => {
    const lastCompile: Pick<LatexCompile, "mainFile" | "compiler" | "createdAt"> = {
      mainFile: "main_v1.tex",
      compiler: "pdflatex",
      createdAt: "2027-01-03T01:00:00.000Z",
    };
    const files: LatexFile[] = [
      makeFile({ path: "main_v1.tex", updatedAt: "2027-01-03T00:50:00.000Z" }),
      makeFile({ path: "main_v2.tex", updatedAt: "2027-01-03T00:50:00.000Z" }),
      makeFile({ path: "refs.bib", updatedAt: "2027-01-03T00:50:00.000Z" }),
    ];

    // No PDF yet -> never stale
    expect(
      getCompileStaleState({
        hasPdf: false,
        lastCompile,
        activeFilePath: "main_v2.tex",
        activeContent: "\\documentclass{article}",
        projectCompiler: "pdflatex",
        dirtyCount: 1,
        collabUnsynced: 0,
        editedSinceCompile: true,
        files,
      }),
    ).toBeNull();

    // Up-to-date main file -> not stale
    expect(
      getCompileStaleState({
        hasPdf: true,
        lastCompile,
        activeFilePath: "main_v1.tex",
        activeContent: "\\documentclass{article}",
        projectCompiler: "pdflatex",
        dirtyCount: 0,
        collabUnsynced: 0,
        editedSinceCompile: false,
        files,
      }),
    ).toBeNull();

    // Non-main file (.bib) without edits -> not stale
    expect(
      getCompileStaleState({
        hasPdf: true,
        lastCompile,
        activeFilePath: "refs.bib",
        activeContent: "@article{a, title={A}}",
        projectCompiler: "pdflatex",
        dirtyCount: 0,
        collabUnsynced: 0,
        editedSinceCompile: false,
        files,
      }),
    ).toBeNull();

    // Switched to another .tex file with \documentclass -> stale (mainFile)
    expect(
      getCompileStaleState({
        hasPdf: true,
        lastCompile,
        activeFilePath: "main_v2.tex",
        activeContent: "\\documentclass[11pt]{article}\n\\begin{document}",
        projectCompiler: "pdflatex",
        dirtyCount: 0,
        collabUnsynced: 0,
        editedSinceCompile: false,
        files,
      }),
    ).toEqual({ reason: "mainFile", compiledFrom: "main_v1.tex" });

    // Local edit / dirty buffer -> stale (modified)
    expect(
      getCompileStaleState({
        hasPdf: true,
        lastCompile,
        activeFilePath: "main_v1.tex",
        activeContent: "\\documentclass{article}",
        projectCompiler: "pdflatex",
        dirtyCount: 1,
        collabUnsynced: 0,
        editedSinceCompile: false,
        files,
      }),
    ).toEqual({ reason: "modified" });

    // File saved after lastCompile -> stale (modified)
    expect(
      getCompileStaleState({
        hasPdf: true,
        lastCompile,
        activeFilePath: "main_v1.tex",
        activeContent: "\\documentclass{article}",
        projectCompiler: "pdflatex",
        dirtyCount: 0,
        collabUnsynced: 0,
        editedSinceCompile: false,
        files: [makeFile({ path: "main_v1.tex", updatedAt: "2027-01-03T01:05:00.000Z" })],
      }),
    ).toEqual({ reason: "modified" });
  });

  it("shows live elapsed timer during compilation and compact stale banner when PDF is outdated", () => {
    const lastCompile: LatexCompile = {
      id: "c1",
      status: "success",
      compiler: "pdflatex",
      mainFile: "main_v1.tex",
      durationMs: 20300,
      errors: [],
      warnings: [],
      pdf: { url: "/api/latex/p1/pdf?compile=c1", size: 1024 },
      createdAt: "2027-01-03T01:00:00.000Z",
    };
    const pdf = { url: "/api/latex/p1/pdf?compile=c1", size: 1024, compileId: "c1" };
    const qc = new QueryClient();

    // While compiling: displays live elapsed timer (0.0s) instead of previous 20.3s, and hides stale banner.
    const compilingHtml = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(LatexPreview, {
          pageId: "p1",
          pdf,
          lastCompile,
          compiling: true,
          stale: { reason: "mainFile", compiledFrom: "main_v1.tex" },
          canEdit: true,
          onCompile: vi.fn(),
          onJumpToProblem: vi.fn(),
        }),
      ),
    );
    expect(compilingHtml).toContain("data-latex-compile-elapsed");
    expect(compilingHtml).toContain("0.0s");
    expect(compilingHtml).not.toContain("20.3s");
    expect(compilingHtml).not.toContain("data-latex-stale-banner");

    // Idle + stale: shows previous duration (20.3s) and compact stale banner with recompile button.
    const staleHtml = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(LatexPreview, {
          pageId: "p1",
          pdf,
          lastCompile,
          compiling: false,
          stale: { reason: "mainFile", compiledFrom: "chapters/main_v1.tex" },
          canEdit: true,
          onCompile: vi.fn(),
          onJumpToProblem: vi.fn(),
        }),
      ),
    );
    expect(staleHtml).toContain("data-latex-compile-duration");
    expect(staleHtml).toContain("20.3s");
    expect(staleHtml).toContain("data-latex-stale-banner");
    expect(staleHtml).toContain("main_v1.tex");
    expect(staleHtml).toContain("data-latex-stale-recompile");
  });
});
