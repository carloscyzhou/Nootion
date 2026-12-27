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

/**
 * Where a link of a repository's document leads inside that repository, on the branch shown: a file or a folder's path
 * ("" for its root) and a section (#…). Null: elsewhere.
 */
export function linkInRepo(href: string, r: { owner: string; repo: string; ref: string }): { path: string; section: string } | null {
  const m = /^https?:\/\/(?:www\.)?github\.com\/([^/?#]+)\/([^/?#]+)(?:\/(?:blob|tree)\/([^?#]*))?\/?(?:\?[^#]*)?(?:#(.*))?$/i.exec(href);
  if (!m || m[1]!.toLowerCase() !== r.owner.toLowerCase() || m[2]!.replace(/\.git$/i, "").toLowerCase() !== r.repo.toLowerCase()) return null;
  try {
    const at = decodeURIComponent(m[3] ?? r.ref);
    // A branch's name may hold "/": it is compared whole.
    const ref = [r.ref, "HEAD"].find((x) => at === x || at.startsWith(`${x}/`));
    if (ref === undefined) return null;
    return { path: at.slice(ref.length).replace(/^\/+|\/+$/g, ""), section: decodeURIComponent(m[4] ?? "") };
  } catch {
    return null;
  }
}

/** The anchors GitHub gives to titles, in order ("Getting started!" → "getting-started", then "getting-started-1"). */
export function headingAnchors(titles: string[]): string[] {
  const seen = new Map<string, number>();
  return titles.map((title) => {
    const slug = title
      .trim()
      .toLowerCase()
      .replace(/[^\p{L}\p{M}\p{N}\p{Pc}\- ]/gu, "")
      .replace(/ /g, "-");
    const n = seen.get(slug) ?? 0;
    seen.set(slug, n + 1);
    return n ? `${slug}-${n}` : slug;
  });
}
