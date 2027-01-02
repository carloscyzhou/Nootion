import { z } from "zod";

/**
 * LaTeX projects: pages of kind "latex", which hold a tree of files (sources as text, pictures and the like as they
 * are) in place of a text of their own, and compile to a PDF on the server.
 */
export const LATEX_COMPILERS = ["pdflatex", "xelatex", "lualatex"] as const;
export type LatexCompiler = (typeof LATEX_COMPILERS)[number];

export const LATEX_LIMITS = {
  /** Files and folders of a project. */
  maxEntries: 2000,
  /** Characters of a text file. */
  maxTextChars: 2_000_000,
  /** All the files of a project, in bytes. */
  maxTotalBytes: 200 * 1024 * 1024,
  /** Compilations kept in the list; only the latest PDF is kept. */
  keptCompiles: 20,
} as const;

/** Files edited as text; any other is kept as it is. */
export const LATEX_TEXT_FILE = /\.(tex|ltx|latex|bib|cls|sty|bst|bbx|cbx|lbx|def|cfg|clo|fd|ldf|dtx|ins|tikz|pgf|txt|md|csv|dat|lua|asy|gnuplot|bbl|ist|gst)$/i;

const unsafeSegment = (s: string) => !s || s === "." || s === ".." || s.startsWith("-") || /[. ]$/.test(s) || s.length > 200;

/**
 * A path inside a project ("chapters/intro.tex"), or null when it isn't one: absolute, going up, or with characters
 * that a shell, TeX or some file system gives a meaning to. Every path of a project goes through here.
 */
export function latexPath(raw: string): string | null {
  const path = raw.normalize("NFC");
  if (!path || path.length > 500 || /[\u0000-\u001f\u007f\\:*?"'`<>|$%&;~^#{}!]/.test(path)) return null;
  return path.split("/").some(unsafeSegment) ? null : path;
}

const path = z.string().transform((value, ctx) => {
  const ok = latexPath(value);
  if (ok === null) {
    ctx.addIssue({ code: "custom", message: "Not a path of the project" });
    return z.NEVER;
  }
  return ok;
});
const mainFile = path.refine((p) => /\.(tex|ltx|latex)$/i.test(p), "The main file is a .tex file");
const text = z.string().max(LATEX_LIMITS.maxTextChars);

export const latexPathQuery = z.object({ path });
export const updateLatexProjectInput = z
  .object({ mainFile, compiler: z.enum(LATEX_COMPILERS), autoCompile: z.boolean() })
  .partial();
export const writeLatexFileInput = z.object({
  path,
  content: text,
  /** The version it was read at: refused (409) when the file changed since. 0: only when there is no such file. */
  baseVersion: z.number().int().nonnegative().optional(),
});
export const moveLatexFileInput = z.object({ from: path, to: path });
/** For this compilation only; the project's own otherwise. */
export const compileLatexInput = z.object({ mainFile, compiler: z.enum(LATEX_COMPILERS) }).partial();
export const latexForwardQuery = z.object({ file: path, line: z.coerce.number().int().positive() });
export const latexReverseQuery = z.object({
  page: z.coerce.number().int().positive(),
  x: z.coerce.number().finite(),
  y: z.coerce.number().finite(),
});

export interface LatexProject {
  pageId: string;
  mainFile: string;
  compiler: LatexCompiler;
  /** The interface compiles by itself after changes. */
  autoCompile: boolean;
}

export interface LatexFile {
  path: string;
  kind: "text" | "binary" | "folder";
  /** In bytes. */
  size: number;
  mimeType: string | null;
  /** Goes up with each change of the content. */
  version: number;
  updatedAt: string;
}

export interface LatexProblem {
  /** A file of the project, when the log tells. */
  file: string | null;
  line: number | null;
  message: string;
}

export interface LatexCompile {
  id: string;
  /** "error": with a PDF all the same when TeX went past the errors (`pdf`). */
  status: "success" | "error" | "timeout";
  compiler: LatexCompiler;
  mainFile: string;
  durationMs: number;
  errors: LatexProblem[];
  warnings: LatexProblem[];
  /** Its PDF, as long as it is the latest. */
  pdf: { url: string; size: number } | null;
  createdAt: string;
}

export interface LatexProjectResponse {
  project: LatexProject;
  files: LatexFile[];
  lastCompile: LatexCompile | null;
  /** The latest PDF, which an older compilation may have made. */
  pdf: { url: string; size: number; compileId: string } | null;
  compiling: boolean;
}

export const LATEX_CHANGES = ["edit", "move", "delete", "import", "restore"] as const;
/** The project as it was before a change. */
export interface LatexVersion {
  id: string;
  createdAt: string;
  /** What was done next, and by whom. */
  change: (typeof LATEX_CHANGES)[number];
  author: { id: string; name: string } | null;
  agent: string | null;
  files: number;
}

export interface LatexFileDiff {
  path: string;
  status: "added" | "deleted" | "modified";
  binary: boolean;
  added: number;
  removed: number;
  /** Unified diff hunks; null for a binary file. */
  diff: string | null;
}

/** A place in the PDF, in points (1/72 in) from the top left corner of the page. */
export interface LatexPdfPlace {
  page: number;
  x: number;
  y: number;
  width: number;
  height: number;
}
