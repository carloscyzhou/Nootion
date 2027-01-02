import type { LatexCompile, LatexCompiler, LatexFile } from "@nootion/shared";

export interface LatexTreeNode {
  /** Full path within the project, e.g. "chapters/intro.tex". */
  path: string;
  /** Display name (last path segment). */
  name: string;
  kind: "folder" | "text" | "binary";
  file: LatexFile | null;
  children: LatexTreeNode[];
}

const IMAGE_EXT = /\.(png|jpe?g|gif|webp|svg|bmp|ico|avif)$/i;
const TEX_EXT = /\.(tex|ltx|latex)$/i;
const BIB_EXT = /\.bib$/i;

export function isImageFile(file: Pick<LatexFile, "path" | "kind" | "mimeType">): boolean {
  if (file.kind === "folder") return false;
  if (file.mimeType?.startsWith("image/")) return true;
  return IMAGE_EXT.test(file.path);
}

export function isTexFile(path: string): boolean {
  return TEX_EXT.test(path);
}

export function isBibFile(path: string): boolean {
  return BIB_EXT.test(path);
}

/** Whether a TeX source contains a non-commented `\documentclass` declaration. */
export function hasDocumentClass(content: string | null | undefined): boolean {
  if (!content) return false;
  return /^[^%\n]*\\documentclass\b/m.test(content);
}

export type CompileTargetResult =
  | { ok: true; mainFile: string }
  | { ok: false; reason: "noFile" | "notTex" | "missingDocumentClass"; filePath: string | null };

/**
 * Validates whether the currently open file can be compiled directly.
 * Never silently falls back to another file: only a `.tex` text file containing `\documentclass` is compilable.
 */
export function resolveCompileTarget(opts: {
  activeFile: Pick<LatexFile, "path" | "kind"> | null;
  activeContent: string | null;
}): CompileTargetResult {
  const { activeFile, activeContent } = opts;
  if (!activeFile || activeFile.kind === "folder") {
    return { ok: false, reason: "noFile", filePath: null };
  }
  if (activeFile.kind !== "text" || !isTexFile(activeFile.path)) {
    return { ok: false, reason: "notTex", filePath: activeFile.path };
  }
  if (!hasDocumentClass(activeContent)) {
    return { ok: false, reason: "missingDocumentClass", filePath: activeFile.path };
  }
  return { ok: true, mainFile: activeFile.path };
}

export type LatexStaleState =
  | { reason: "mainFile"; compiledFrom: string }
  | { reason: "modified" }
  | null;

/**
 * Determines whether the currently displayed PDF is stale relative to the active file or recent edits.
 * Returns null if no PDF / compilation exists yet, or if the PDF is up to date.
 */
export function getCompileStaleState(opts: {
  hasPdf: boolean;
  lastCompile: Pick<LatexCompile, "mainFile" | "compiler" | "createdAt"> | null | undefined;
  activeFilePath: string | null;
  activeContent: string | null;
  projectCompiler: LatexCompiler | null | undefined;
  dirtyCount: number;
  collabUnsynced: number;
  editedSinceCompile: boolean;
  files: Pick<LatexFile, "kind" | "updatedAt">[];
}): LatexStaleState {
  const {
    hasPdf,
    lastCompile,
    activeFilePath,
    activeContent,
    projectCompiler,
    dirtyCount,
    collabUnsynced,
    editedSinceCompile,
    files,
  } = opts;
  if (!hasPdf || !lastCompile) return null;

  if (
    activeFilePath &&
    isTexFile(activeFilePath) &&
    hasDocumentClass(activeContent) &&
    lastCompile.mainFile &&
    activeFilePath !== lastCompile.mainFile
  ) {
    return { reason: "mainFile", compiledFrom: lastCompile.mainFile };
  }

  if (dirtyCount > 0 || collabUnsynced > 0 || editedSinceCompile) {
    return { reason: "modified" };
  }

  if (projectCompiler && lastCompile.compiler && projectCompiler !== lastCompile.compiler) {
    return { reason: "modified" };
  }

  const compiledAt = Date.parse(lastCompile.createdAt);
  if (Number.isFinite(compiledAt)) {
    for (const f of files) {
      if (f.kind === "folder") continue;
      const updatedAt = Date.parse(f.updatedAt);
      if (Number.isFinite(updatedAt) && updatedAt > compiledAt) {
        return { reason: "modified" };
      }
    }
  }

  return null;
}

export function parentDir(path: string): string {
  const idx = path.lastIndexOf("/");
  return idx < 0 ? "" : path.slice(0, idx);
}

export function baseName(path: string): string {
  const idx = path.lastIndexOf("/");
  return idx < 0 ? path : path.slice(idx + 1);
}

export function joinLatexPath(dir: string, name: string): string {
  const cleanDir = dir.replace(/^\/+|\/+$/g, "");
  const cleanName = name.replace(/^\/+|\/+$/g, "");
  return cleanDir ? `${cleanDir}/${cleanName}` : cleanName;
}

/**
 * Builds a sorted hierarchical tree from flat project entries.
 * Folders are placed before files; siblings are ordered case-insensitively.
 */
export function buildLatexTree(files: LatexFile[]): LatexTreeNode[] {
  const roots: LatexTreeNode[] = [];
  const folders = new Map<string, LatexTreeNode>();

  const ensureFolder = (folderPath: string, explicitFile: LatexFile | null = null): LatexTreeNode => {
    const existing = folders.get(folderPath);
    if (existing) {
      if (explicitFile && !existing.file) existing.file = explicitFile;
      return existing;
    }
    const node: LatexTreeNode = {
      path: folderPath,
      name: baseName(folderPath),
      kind: "folder",
      file: explicitFile,
      children: [],
    };
    folders.set(folderPath, node);
    const parent = parentDir(folderPath);
    if (parent) ensureFolder(parent).children.push(node);
    else roots.push(node);
    return node;
  };

  for (const f of files) {
    if (f.kind === "folder") {
      ensureFolder(f.path, f);
      continue;
    }
    const node: LatexTreeNode = {
      path: f.path,
      name: baseName(f.path),
      kind: f.kind,
      file: f,
      children: [],
    };
    const parent = parentDir(f.path);
    if (parent) ensureFolder(parent).children.push(node);
    else roots.push(node);
  }

  const sortNodes = (nodes: LatexTreeNode[]) => {
    nodes.sort((a, b) => {
      if (a.kind === "folder" && b.kind !== "folder") return -1;
      if (a.kind !== "folder" && b.kind === "folder") return 1;
      return a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true });
    });
    for (const n of nodes) if (n.children.length) sortNodes(n.children);
  };
  sortNodes(roots);
  return roots;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * Resolves a problem's file path against the project's file list.
 * TeX logs sometimes omit leading "./" or use a relative path.
 */
export function resolveProblemFile(problemFile: string | null, files: LatexFile[], mainFile: string): string | null {
  if (!problemFile) return mainFile;
  const cleaned = problemFile.replace(/^\.\//, "");
  const exact = files.find((f) => f.kind !== "folder" && f.path === cleaned);
  if (exact) return exact.path;
  const lower = cleaned.toLowerCase();
  const ci = files.find((f) => f.kind !== "folder" && f.path.toLowerCase() === lower);
  if (ci) return ci.path;
  const bySuffix = files.find((f) => f.kind !== "folder" && f.path.endsWith(`/${cleaned}`));
  return bySuffix ? bySuffix.path : null;
}
