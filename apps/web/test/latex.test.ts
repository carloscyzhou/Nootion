// @vitest-environment jsdom
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { LatexCompile, LatexFile } from "@nootion/shared";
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
import { PageGlyph } from "../src/lib/icons";
import { LatexFileTree } from "../src/latex/LatexFileTree";
import { LatexPreview } from "../src/latex/LatexPreview";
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
