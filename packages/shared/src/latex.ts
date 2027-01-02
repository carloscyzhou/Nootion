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
/** The project's own when left out. A main file given becomes the project's; a compiler is for this compilation only. */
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

export const LATEX_CHANGES = ["edit", "move", "delete", "import", "restore", "manual"] as const;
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

/** Name of the Y.Text field holding a LaTeX text file inside its collaborative Y.Doc. */
export const LATEX_COLLAB_FIELD = "content";

const LATEX_COLLAB_PREFIX = "latex:";

/** Hocuspocus document name for a text file inside a LaTeX project. */
export function latexCollabDocName(pageId: string, filePath: string): string {
  return `${LATEX_COLLAB_PREFIX}${pageId}:${filePath}`;
}

/** Parses a LaTeX collaborative document name back into `{ pageId, path }`, or null for non-LaTeX docs. */
export function parseLatexCollabDocName(name: string): { pageId: string; path: string } | null {
  if (!name.startsWith(LATEX_COLLAB_PREFIX)) return null;
  const rest = name.slice(LATEX_COLLAB_PREFIX.length);
  const sep = rest.indexOf(":");
  if (sep <= 0) return null;
  const pageId = rest.slice(0, sep);
  const filePath = latexPath(rest.slice(sep + 1));
  if (!filePath) return null;
  return { pageId, path: filePath };
}

const LATEX_ANCHOR_PREFIX = "latex:";

/** Encodes a `.tex` file line range into the generic page comment anchor format. */
export function latexCommentAnchor(filePath: string, startLine: number, endLine = startLine): { start: string; end: string } {
  const from = Math.max(1, Math.floor(startLine));
  const to = Math.max(from, Math.floor(endLine));
  return {
    start: `${LATEX_ANCHOR_PREFIX}${filePath}:${from}`,
    end: `${LATEX_ANCHOR_PREFIX}${filePath}:${to}`,
  };
}

/** Parses a LaTeX line comment anchor, or returns null for non-LaTeX anchors. */
export function parseLatexCommentAnchor(
  anchor: { start: string; end: string } | null | undefined,
): { path: string; startLine: number; endLine: number } | null {
  if (!anchor?.start.startsWith(LATEX_ANCHOR_PREFIX) || !anchor.end.startsWith(LATEX_ANCHOR_PREFIX)) return null;
  const parseSide = (raw: string) => {
    const body = raw.slice(LATEX_ANCHOR_PREFIX.length);
    const lastColon = body.lastIndexOf(":");
    if (lastColon <= 0) return null;
    const p = latexPath(body.slice(0, lastColon));
    const line = Number(body.slice(lastColon + 1));
    if (!p || !Number.isInteger(line) || line < 1) return null;
    return { path: p, line };
  };
  const a = parseSide(anchor.start);
  const b = parseSide(anchor.end);
  if (!a || !b || a.path !== b.path) return null;
  return { path: a.path, startLine: Math.min(a.line, b.line), endLine: Math.max(a.line, b.line) };
}
