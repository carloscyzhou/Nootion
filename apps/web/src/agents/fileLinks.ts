/** Target file and optional 1-based line range parsed from chat/task text or a file:// link. */
export interface FileLinkTarget {
  path: string;
  line?: number;
  endLine?: number;
}

const KNOWN_EXTENSIONS = new Set([
  "ts",
  "tsx",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "mts",
  "cts",
  "json",
  "jsonc",
  "md",
  "mdx",
  "css",
  "scss",
  "less",
  "html",
  "htm",
  "xml",
  "svg",
  "sql",
  "yml",
  "yaml",
  "toml",
  "ini",
  "sh",
  "bash",
  "zsh",
  "ps1",
  "py",
  "rb",
  "go",
  "rs",
  "java",
  "kt",
  "swift",
  "c",
  "cc",
  "cpp",
  "h",
  "hpp",
  "cs",
  "php",
  "vue",
  "svelte",
  "astro",
  "graphql",
  "gql",
  "proto",
  "txt",
  "log",
  "diff",
  "patch",
  "csv",
  "prisma",
  "lock",
]);

const KNOWN_ROOT_FILES = new Set([
  "DESIGN.md",
  "README.md",
  "AGENTS.md",
  "CONTRIBUTING.md",
  "CHANGELOG.md",
  "LICENSE",
  "Dockerfile",
  "Makefile",
  "package.json",
  "pnpm-workspace.yaml",
  "tsconfig.json",
]);

/** Extracts a repo-relative suffix when a file:// URL points into a local checkout (e.g. /Users/.../apps/web/...). */
function normalizeFileUrlPath(raw: string): string {
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    // Keep raw if malformed percent-encoding.
  }
  const clean = decoded.replace(/^file:\/\//i, "").replaceAll("\\", "/");
  // Windows drive letter (/C:/...) -> C:/...
  const normalized = /^\/[A-Za-z]:\//.test(clean) ? clean.slice(1) : clean;
  return normalized;
}

/**
 * Parses a file path or `file://` URL with optional line/range suffix:
 * - `apps/web/src/agents/ChatView.tsx:10-20`
 * - `packages/shared/src/agents.ts#L42-L58`
 * - `file:///Users/carlos/Nootion/DESIGN.md#L12`
 * - `DESIGN.md`
 * Returns null for web URLs, dates, ratios, or non-file tokens.
 */
export function parseFileLink(raw: string): FileLinkTarget | null {
  const text = raw.trim();
  if (!text || text.length > 400 || /\s/.test(text)) return null;
  if (/^https?:\/\//i.test(text) || /^mailto:/i.test(text)) return null;

  const isFileUrl = /^file:\/\//i.test(text);
  let body = isFileUrl ? normalizeFileUrlPath(text) : text.replace(/^\.\//, "");

  let line: number | undefined;
  let endLine: number | undefined;

  // Match #L10 or #L10-L20 or #L10-20
  const hashMatch = /#L(\d+)(?:-L?(\d+))?$/i.exec(body);
  if (hashMatch) {
    line = Number.parseInt(hashMatch[1]!, 10);
    if (hashMatch[2]) endLine = Number.parseInt(hashMatch[2], 10);
    body = body.slice(0, hashMatch.index);
  } else {
    // Match :10 or :10-20 or :10:5 (line:col)
    const colonMatch = /:(\d+)(?:-(\d+)|:\d+)?$/.exec(body);
    if (colonMatch) {
      line = Number.parseInt(colonMatch[1]!, 10);
      if (colonMatch[2]) endLine = Number.parseInt(colonMatch[2], 10);
      body = body.slice(0, colonMatch.index);
    }
  }

  if (!body || body.includes("..") || body.includes("\0")) return null;
  if (line !== undefined && (!Number.isFinite(line) || line < 1)) return null;
  if (endLine !== undefined && (!Number.isFinite(endLine) || endLine < (line ?? 1))) endLine = undefined;

  if (isFileUrl) {
    if (!body.includes("/")) return null;
    return { path: body, ...(line ? { line } : {}), ...(endLine ? { endLine } : {}) };
  }

  // Must not look like a date (2026/12/30) or version (1.2.3) or scoped package (@nootion/shared).
  if (body.startsWith("@") || /^\d+[/.]\d+/.test(body)) return null;

  const base = body.split("/").pop() ?? "";
  if (KNOWN_ROOT_FILES.has(body) || KNOWN_ROOT_FILES.has(base)) {
    return { path: body, ...(line ? { line } : {}), ...(endLine ? { endLine } : {}) };
  }

  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return null;
  const ext = base.slice(dot + 1).toLowerCase();
  if (!KNOWN_EXTENSIONS.has(ext)) return null;

  // Bare filename without slash requires an explicit line number (e.g. `ChatView.tsx:42`) or known root file,
  // unless it contains a directory slash (e.g. `src/index.ts`).
  if (!body.includes("/") && !line) return null;

  return { path: body, ...(line ? { line } : {}), ...(endLine ? { endLine } : {}) };
}

/** The files whose path fits what is typed, best first: by the name's start, anywhere in the name, in the path, then its letters in this order. */
export function matchFiles(files: string[], typed: string, max: number): string[] {
  const q = typed.trim().toLowerCase();
  if (!q) return files.slice(0, max);
  const letters = [...q];
  const found: { path: string; rank: number }[] = [];
  for (const path of files) {
    const low = path.toLowerCase();
    const at = low.lastIndexOf("/") + 1;
    const rank = low.startsWith(q, at) ? 0 : low.includes(q, at) ? 1 : low.includes(q) ? 2 : 3;
    if (rank === 3) {
      let from = 0;
      if (!letters.every((c) => (from = low.indexOf(c, from) + 1) > 0)) continue;
    }
    found.push({ path, rank });
  }
  return found
    .sort((a, b) => a.rank - b.rank || a.path.length - b.path.length || a.path.localeCompare(b.path))
    .slice(0, max)
    .map((f) => f.path);
}

/** A path said from inside a package ("test/a.test.ts"), as it is from the root: when only one file ends so. */
export function wholePath(files: string[], path: string): string {
  if (files.includes(path)) return path;
  const ending = files.filter((f) => f.endsWith(`/${path}`));
  if (ending.length === 1) return ending[0]!;
  const normalized = path.replaceAll("\\", "/");
  if (normalized.startsWith("/") || /^[A-Za-z]:\//.test(normalized) || normalized.startsWith("~/")) {
    const hits = files.filter((file) => normalized === file || normalized.endsWith(`/${file}`)).sort((a, b) => b.length - a.length);
    if (hits[0]) return hits[0];
  }
  return path;
}
