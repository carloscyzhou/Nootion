/** Addresses of GitHub repositories and of their files, as pages keep them. */
export const NAME = /^[A-Za-z0-9_.-]{1,100}$/;
/** An account's name: letters, digits and dashes (never a dot: "github.com/a" is not the repository "a" of github.com). */
export const OWNER = /^[A-Za-z0-9-]{1,39}$/;
export const REF = /^[A-Za-z0-9_./-]{1,200}$/;

/** "owner/repo", "https://github.com/owner/repo/tree/branch/…", "git@github.com:owner/repo.git"… → its parts. */
export function parseRepo(input: string): { owner: string; repo: string; ref: string | null } | null {
  const v = input.trim().replace(/^git@github\.com:/, "https://github.com/");
  const m = /^(?:https?:\/\/)?(?:www\.)?(?:github\.com\/)?([^/\s]+)\/([^/\s#?]+?)(?:\.git)?(?:\/(?:tree|blob)\/([^?#\s]+))?\/?(?:[?#].*)?$/.exec(v);
  if (!m || !OWNER.test(m[1]) || !NAME.test(m[2])) return null;
  // shortcut: a branch with "/" in its name is cut at its first "/" from a /tree/ link; the default branch otherwise.
  const ref = m[3] ? m[3].split("/")[0] : null;
  return { owner: m[1], repo: m[2], ref: ref && REF.test(ref) ? ref : null };
}

/** An address as typed ("owner/repo", "github.com/owner/repo") written in full. */
export function fullGithubUrl(input: string): string {
  const v = input.trim().replace(/^git@github\.com:/, "https://github.com/");
  if (/^https?:\/\//i.test(v)) return v;
  return `https://${/^(www\.)?github\.com\//i.test(v) ? "" : "github.com/"}${v}`;
}

/** The block showing a GitHub address in a page: a file, or a repository; null when it is neither. */
export function githubBlock(input: string): { type: "githubFile" | "githubRepo"; attrs: { url: string } } | null {
  const url = fullGithubUrl(input);
  const file =
    /^https?:\/\/(?:www\.)?github\.com\/([^/\s]+)\/([^/\s]+)\/blob\/[^/\s]+\/[^?#\s]+/i.exec(url) ??
    /^https:\/\/raw\.githubusercontent\.com\/([^/\s]+)\/([^/\s]+)\/[^/\s]+\/[^?#\s]+$/i.exec(url);
  if (file) return OWNER.test(file[1]!) && NAME.test(file[2]!) ? { type: "githubFile", attrs: { url } } : null;
  return parseRepo(url) ? { type: "githubRepo", attrs: { url } } : null;
}
