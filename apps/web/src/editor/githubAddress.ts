/** One file's address on GitHub ("github.com/o/r/blob/main/src/a.ts#L10-L20", a raw address) → its parts. */
export function parseFileUrl(v: string): { owner: string; repo: string; ref: string; path: string; lines: [number, number] | null } | null {
  const m =
    /^(?:https?:\/\/)?(?:www\.)?github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9_.-]+)\/blob\/([^/\s]+)\/([^?#\s]+)(?:\?[^#\s]*)?(?:#L(\d+)(?:-L(\d+))?)?$/.exec(
      v.trim(),
    ) ?? /^https:\/\/raw\.githubusercontent\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9_.-]+)\/([^/\s]+)\/([^?#\s]+)()()$/.exec(v.trim());
  if (!m) return null;
  let path: string;
  try {
    path = decodeURIComponent(m[4]);
  } catch {
    return null;
  }
  const from = m[5] ? Number(m[5]) : 0;
  return { owner: m[1], repo: m[2], ref: m[3], path, lines: from ? [from, m[6] ? Math.max(from, Number(m[6])) : from] : null };
}

/** A GitHub address alone that a page can show: a file (the GitHub file block) or a repository (the repository block). */
export function githubBlockFor(text: string): { type: "githubFile" | "githubRepo"; attrs: { url: string } } | null {
  const v = text.trim();
  if (parseFileUrl(v)) return { type: "githubFile", attrs: { url: v } };
  if (/^(?:https?:\/\/)?(?:www\.)?github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+\/?$/.test(v)) return { type: "githubRepo", attrs: { url: v } };
  return null;
}
