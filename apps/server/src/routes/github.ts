import type { FastifyPluginAsync } from "fastify";
import { HttpError, requireUser } from "../http.js";
import { parseMarkdown } from "../markdown-in.js";

/**
 * A GitHub repository read in a page (the "GitHub repository" block): its files, its README and other documents shown
 * as a page, its code highlighted. Asked through the server, not by the browser: GitHub's API counts its calls by
 * address, and a token (GITHUB_TOKEN, optional) also opens private repositories and gives a larger allowance.
 */
const API = "https://api.github.com";
const RAW = "https://raw.githubusercontent.com";
const NAME = /^[A-Za-z0-9_.-]{1,100}$/;
/** An account's name: letters, digits and dashes (never a dot: "github.com/a" is not the repository "a" of github.com). */
const OWNER = /^[A-Za-z0-9-]{1,39}$/;
const REF = /^[A-Za-z0-9_./-]{1,200}$/;
const MAX_FILE = 1024 * 1024;
const TTL = 10 * 60_000;
const MAX_CACHED = 300;

export interface RepoEntry {
  path: string;
  type: "blob" | "tree";
  size?: number;
}

/** "owner/repo", "https://github.com/owner/repo/tree/branch/…", "git@github.com:owner/repo.git"… → its parts. */
export function parseRepo(input: string): { owner: string; repo: string; ref: string | null } | null {
  const v = input.trim().replace(/^git@github\.com:/, "https://github.com/");
  const m = /^(?:https?:\/\/)?(?:www\.)?(?:github\.com\/)?([^/\s]+)\/([^/\s#?]+?)(?:\.git)?(?:\/(?:tree|blob)\/([^?#\s]+))?\/?(?:[?#].*)?$/.exec(v);
  if (!m || !OWNER.test(m[1]) || !NAME.test(m[2])) return null;
  // shortcut: a branch with "/" in its name is cut at its first "/" from a /tree/ link; the default branch otherwise.
  const ref = m[3] ? m[3].split("/")[0] : null;
  return { owner: m[1], repo: m[2], ref: ref && REF.test(ref) ? ref : null };
}

const safePath = (p: string) => p.length <= 1000 && !p.split("/").some((s) => !s || s === "." || s === "..");

const cache = new Map<string, { at: number; value: unknown }>();
async function cached<T>(key: string, load: () => Promise<T>): Promise<T> {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL) return hit.value as T;
  const value = await load();
  if (cache.size >= MAX_CACHED) cache.delete(cache.keys().next().value!);
  cache.set(key, { at: Date.now(), value });
  return value;
}

function headers(): Record<string, string> {
  const token = process.env.GITHUB_TOKEN?.trim();
  return { "user-agent": "Nootion", accept: "application/vnd.github+json", ...(token ? { authorization: `Bearer ${token}` } : {}) };
}

async function gh<T>(path: string): Promise<T> {
  const res = await fetch(`${API}${path}`, { headers: headers(), signal: AbortSignal.timeout(15_000) });
  if (res.status === 404) throw new HttpError(404, "github_not_found", "Repository or file not found (a private repository needs GITHUB_TOKEN on the server).");
  if (res.status === 403 || res.status === 429)
    throw new HttpError(429, "github_limited", "GitHub's limit of requests is reached for now; try again later, or set GITHUB_TOKEN on the server.");
  if (!res.ok) throw new HttpError(502, "github_failed", `GitHub answered ${res.status}.`);
  return (await res.json()) as T;
}

const MARKDOWN = /\.(md|markdown|mdx)$/i;
const IMAGE = /\.(png|jpe?g|gif|webp|avif|svg|ico|bmp)$/i;

/** Relative links and images of a document made absolute: images from the raw files, links to GitHub. */
function absolutize(md: string, owner: string, repo: string, ref: string, file: string): string {
  const dir = file.includes("/") ? file.slice(0, file.lastIndexOf("/") + 1) : "";
  const resolve = (target: string) => {
    const parts = (target.startsWith("/") ? target.slice(1) : dir + target).split("/");
    const out: string[] = [];
    for (const p of parts) p === ".." ? out.pop() : p !== "." && out.push(p);
    return out.join("/");
  };
  const relative = (t: string) => !/^([a-z][a-z0-9+.-]*:|#|\/\/)/i.test(t);
  return md
    .replace(/(!\[[^\]]*\]\()([^)\s]+)/g, (all, start: string, t: string) => (relative(t) ? `${start}${RAW}/${owner}/${repo}/${ref}/${resolve(t)}` : all))
    .replace(/((?:^|[^!])\[[^\]]*\]\()([^)\s]+)/g, (all, start: string, t: string) =>
      relative(t) ? `${start}https://github.com/${owner}/${repo}/blob/${ref}/${resolve(t)}` : all,
    )
    .replace(/<img([^>]*?)src="([^"]+)"/gi, (all, attrs: string, t: string) =>
      relative(t) ? `<img${attrs}src="${RAW}/${owner}/${repo}/${ref}/${resolve(t)}"` : all,
    );
}

/** HTML images of a README (<img src="…">, common in them) as Markdown images, which pages can show. */
const htmlImages = (md: string) => md.replace(/<img\b[^>]*?src="([^"]+)"[^>]*>/gi, (_all, src: string) => `\n\n![](${src})\n\n`);

export const githubRoutes: FastifyPluginAsync = async (app) => {
  // The repository: its description, the branch shown, and all its files and folders.
  app.get<{ Querystring: { url?: string } }>("/repo", async (req) => {
    requireUser(req);
    const parsed = parseRepo(String(req.query.url ?? ""));
    if (!parsed) throw new HttpError(400, "github_bad_url", "Not a GitHub repository address.");
    const { owner, repo } = parsed;
    return cached(`repo:${owner}/${repo}:${parsed.ref ?? ""}`, async () => {
      const info = await gh<{
        full_name: string;
        description: string | null;
        default_branch: string;
        stargazers_count: number;
        html_url: string;
        private: boolean;
      }>(`/repos/${owner}/${repo}`);
      const ref = parsed.ref ?? info.default_branch;
      const tree = await gh<{ tree: { path: string; type: string; size?: number }[]; truncated: boolean }>(
        `/repos/${owner}/${repo}/git/trees/${encodeURIComponent(ref)}?recursive=1`,
      );
      return {
        owner,
        repo,
        name: info.full_name,
        description: info.description,
        stars: info.stargazers_count,
        url: info.html_url,
        ref,
        truncated: tree.truncated,
        entries: tree.tree
          .filter((e) => e.type === "blob" || e.type === "tree")
          .map((e): RepoEntry => ({ path: e.path, type: e.type as RepoEntry["type"], ...(e.size !== undefined ? { size: e.size } : {}) })),
      };
    });
  });

  // One file: a document as blocks of a page, an image by its address, code (or other text) as text.
  app.get<{ Querystring: { owner?: string; repo?: string; ref?: string; path?: string } }>("/file", async (req) => {
    requireUser(req);
    const { owner = "", repo = "", ref = "", path = "" } = req.query;
    if (!OWNER.test(owner) || !NAME.test(repo) || !REF.test(ref) || !safePath(path)) throw new HttpError(400, "github_bad_file", "Not a file of a repository.");
    const raw = `${RAW}/${owner}/${repo}/${ref}/${path.split("/").map(encodeURIComponent).join("/")}`;
    if (IMAGE.test(path)) return { kind: "image", url: raw };
    return cached(`file:${owner}/${repo}:${ref}:${path}`, async () => {
      // Private repositories: their raw files are read with the token too.
      const res = await fetch(raw, { headers: headers(), signal: AbortSignal.timeout(15_000) });
      if (!res.ok) throw new HttpError(res.status === 404 ? 404 : 502, "github_file_failed", `GitHub answered ${res.status}.`);
      const size = Number(res.headers.get("content-length") ?? 0);
      if (size > MAX_FILE) return { kind: "large", size };
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > MAX_FILE) return { kind: "large", size: buf.length };
      // A NUL byte in its beginning: not text.
      if (buf.subarray(0, 8000).includes(0)) return { kind: "binary", size: buf.length };
      const text = buf.toString("utf8");
      if (MARKDOWN.test(path)) return { kind: "markdown", content: parseMarkdown(htmlImages(absolutize(text, owner, repo, ref, path))).content ?? [] };
      return { kind: "text", text };
    });
  });
};
