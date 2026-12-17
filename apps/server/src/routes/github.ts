import fs from "node:fs";
import https from "node:https";
import path from "node:path";
import type { Agent } from "node:http";
import type { FastifyPluginAsync } from "fastify";
import { HttpsProxyAgent } from "https-proxy-agent";
import { SocksProxyAgent } from "socks-proxy-agent";
import { HttpError, requireAdmin, requireUser } from "../http.js";
import { parseMarkdown } from "../markdown-in.js";
import { decryptSecret, encryptSecret, secretKey } from "../secrets.js";

/**
 * GitHub repositories read in pages (the "GitHub repository" block): their files, their README and other documents
 * shown as a page, their code highlighted. Asked through the server, not by the browser:
 * - each person's own access tokens, kept encrypted, one per repository and used again for it on every page (a private
 *   repository, or more requests allowed); GITHUB_TOKEN of the server otherwise, or none;
 * - a proxy the administrator may set (HTTP or SOCKS5, with a user name and a password), for servers that can't reach
 *   GitHub directly.
 */
const API = "https://api.github.com";
const RAW = "https://raw.githubusercontent.com";
const NAME = /^[A-Za-z0-9_.-]{1,100}$/;
/** An account's name: letters, digits and dashes (never a dot: "github.com/a" is not the repository "a" of github.com). */
const OWNER = /^[A-Za-z0-9-]{1,39}$/;
const REF = /^[A-Za-z0-9_./-]{1,200}$/;
const MAX_FILE = 1024 * 1024;
const MAX_IMAGE = 10 * 1024 * 1024;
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

/** A proxy's address: http(s)://host:port or socks5(h)://host:port (socks4 too); its user name and password apart. */
export function parseProxy(url: string): URL | null {
  try {
    const u = new URL(url.trim());
    return /^(https?|socks5h?|socks4a?):$/.test(u.protocol) && !!u.hostname && !u.username && !u.password ? u : null;
  } catch {
    return null;
  }
}

const safePath = (p: string) => p.length <= 1000 && !p.split("/").some((s) => !s || s === "." || s === "..");
const repoKey = (owner: string, repo: string) => `${owner}/${repo}`.toLowerCase();

interface Stored {
  proxy?: { url: string; username?: string; password?: string | null } | null;
  /** By user, by "owner/repo": tokens, encrypted. */
  tokens?: Record<string, Record<string, string>>;
}

export interface GithubSettings {
  proxy: { url: string; username: string; hasPassword: boolean } | null;
  serverToken: boolean;
}

export function createGithub(opts: { dataDir: string; appSecret: string }) {
  const file = path.join(opts.dataDir, "github.json");
  const key = secretKey(opts.appSecret, "nootion-github");
  let stored: Stored | null = null;
  const read = (): Stored => {
    if (stored) return stored;
    try {
      stored = JSON.parse(fs.readFileSync(file, "utf8")) as Stored;
    } catch {
      stored = {};
    }
    return stored;
  };
  const write = (next: Stored) => {
    stored = next;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(next), { mode: 0o600 });
    fs.renameSync(`${file}.tmp`, file);
  };

  const cache = new Map<string, { at: number; value: unknown }>();
  async function cached<T>(k: string, load: () => Promise<T>): Promise<T> {
    const hit = cache.get(k);
    if (hit && Date.now() - hit.at < TTL) return hit.value as T;
    const value = await load();
    if (cache.size >= MAX_CACHED) cache.delete(cache.keys().next().value!);
    cache.set(k, { at: Date.now(), value });
    return value;
  }

  let agent: { for: string; agent: Agent } | null = null;
  /** The proxy's agent, made again when its settings change. */
  function proxyAgent(): Agent | undefined {
    const p = read().proxy;
    if (!p?.url) return undefined;
    const u = parseProxy(p.url);
    if (!u) return undefined;
    const password = p.password ? (decryptSecret(key, p.password) ?? "") : "";
    if (p.username) {
      u.username = encodeURIComponent(p.username);
      u.password = encodeURIComponent(password);
    }
    const id = u.href;
    if (agent?.for !== id) agent = { for: id, agent: u.protocol.startsWith("socks") ? new SocksProxyAgent(u) : new HttpsProxyAgent(u) };
    return agent.agent;
  }

  /** A GET to GitHub (through the proxy when there is one), following its redirects; the body cut past `max`. */
  function get(
    url: string,
    token: string | null,
    max: number,
    accept = "application/vnd.github+json",
    hops = 0,
  ): Promise<{ status: number; body: Buffer; large: boolean }> {
    return new Promise((resolve, reject) => {
      const req = https.get(
        url,
        {
          agent: proxyAgent(),
          headers: { "user-agent": "Nootion", accept, ...(token ? { authorization: `Bearer ${token}` } : {}) },
          timeout: 20_000,
        },
        (res) => {
          const status = res.statusCode ?? 0;
          if (status >= 300 && status < 400 && res.headers.location && hops < 3) {
            res.resume();
            // A token goes to GitHub's own addresses only.
            const next = new URL(res.headers.location, url);
            const own = /(^|\.)github(usercontent)?\.com$/.test(next.hostname);
            return void get(next.href, own ? token : null, max, accept, hops + 1).then(resolve, reject);
          }
          const parts: Buffer[] = [];
          let size = 0;
          let large = false;
          let settled = false;
          const done = () => {
            if (settled) return;
            settled = true;
            resolve({ status, body: Buffer.concat(parts), large });
          };
          res.on("data", (c: Buffer) => {
            size += c.length;
            if (size > max) {
              large = true;
              res.destroy();
              return;
            }
            parts.push(c);
          });
          res.on("end", done);
          res.on("close", done);
          res.on("error", () => done());
        },
      );
      req.on("timeout", () => req.destroy(new Error("no answer in time")));
      req.on("error", (e) => reject(new HttpError(502, "github_unreachable", `GitHub can't be reached: ${e.message}`)));
    });
  }

  async function api<T>(apiPath: string, token: string | null): Promise<T> {
    const res = await get(`${API}${apiPath}`, token, 20 * 1024 * 1024);
    if (res.status === 401) throw new HttpError(403, "github_bad_token", "GitHub refuses this access token.");
    if (res.status === 404) throw new HttpError(404, "github_not_found", "Repository not found: a private one needs an access token.");
    if (res.status === 403 || res.status === 429)
      throw new HttpError(429, "github_limited", "GitHub's limit of requests is reached for now: add an access token, or try again later.");
    if (res.status < 200 || res.status >= 300) throw new HttpError(502, "github_failed", `GitHub answered ${res.status}.`);
    return JSON.parse(res.body.toString("utf8")) as T;
  }

  /** The token used for a repository: the person's own for it, else one of theirs for the same account, else the server's. */
  function tokenFor(userId: string, owner: string, repo: string): { token: string | null; own: boolean } {
    const mine = read().tokens?.[userId] ?? {};
    const saved = mine[repoKey(owner, repo)] ?? Object.entries(mine).find(([k]) => k.startsWith(`${owner.toLowerCase()}/`))?.[1];
    const token = saved ? decryptSecret(key, saved) : null;
    if (token) return { token, own: true };
    return { token: process.env.GITHUB_TOKEN?.trim() || null, own: false };
  }

  function settings(): GithubSettings {
    const p = read().proxy;
    return { proxy: p?.url ? { url: p.url, username: p.username ?? "", hasPassword: !!p.password } : null, serverToken: !!process.env.GITHUB_TOKEN?.trim() };
  }

  return {
    api,
    get,
    tokenFor,
    cached,
    settings,
    hasOwnToken: (userId: string, owner: string, repo: string) => !!read().tokens?.[userId]?.[repoKey(owner, repo)],
    setToken(userId: string, owner: string, repo: string, token: string | null) {
      const s = read();
      const mine = { ...(s.tokens?.[userId] ?? {}) };
      if (token) mine[repoKey(owner, repo)] = encryptSecret(key, token);
      else delete mine[repoKey(owner, repo)];
      write({ ...s, tokens: { ...(s.tokens ?? {}), [userId]: mine } });
      // What was read with the old token is read again.
      for (const k of cache.keys()) if (k.startsWith(`${userId}:`)) cache.delete(k);
    },
    /** A password left out keeps the saved one; null or "" removes it. */
    saveProxy(input: { url: string; username?: string; password?: string | null } | null): GithubSettings {
      const s = read();
      if (!input?.url.trim()) write({ ...s, proxy: null });
      else {
        if (!parseProxy(input.url)) throw new HttpError(400, "github_bad_proxy", "A proxy's address is http://host:port or socks5://host:port.");
        const password = input.password === undefined ? (s.proxy?.password ?? null) : input.password ? encryptSecret(key, input.password) : null;
        write({ ...s, proxy: { url: input.url.trim(), username: input.username?.trim() ?? "", password } });
      }
      agent = null;
      cache.clear();
      return settings();
    },
  };
}

const MARKDOWN = /\.(md|markdown|mdx)$/i;
const IMAGE_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  svg: "image/svg+xml",
  ico: "image/x-icon",
  bmp: "image/bmp",
};
const extOf = (p: string) => (p.includes(".") ? p.slice(p.lastIndexOf(".") + 1).toLowerCase() : "");

/** A file of a repository through the server (with the reader's token, through the proxy). */
const rawUrl = (owner: string, repo: string, ref: string, p: string) => `/api/github/raw?${new URLSearchParams({ owner, repo, ref, path: p }).toString()}`;
/** Markdown takes images by web addresses only: the server's ones are written so, then put back (see ownImages). */
const STAND_IN = "https://github-raw.invalid/?";
const ownImages = (nodes: JSONNode[]): JSONNode[] =>
  nodes.map((n) => ({
    ...n,
    ...(n.type === "image" && typeof n.attrs?.src === "string" && n.attrs.src.startsWith(STAND_IN)
      ? { attrs: { ...n.attrs, src: `/api/github/raw?${n.attrs.src.slice(STAND_IN.length)}` } }
      : {}),
    ...(n.content ? { content: ownImages(n.content) } : {}),
  }));
type JSONNode = { type: string; attrs?: Record<string, unknown>; content?: JSONNode[] };

/** Relative links and images of a document made absolute: images through the server, links to GitHub. */
function absolutize(md: string, owner: string, repo: string, ref: string, file: string): string {
  const dir = file.includes("/") ? file.slice(0, file.lastIndexOf("/") + 1) : "";
  const resolve = (target: string) => {
    const parts = (target.startsWith("/") ? target.slice(1) : dir + target).split(/[?#]/)[0].split("/");
    const out: string[] = [];
    for (const p of parts) p === ".." ? out.pop() : p !== "." && out.push(p);
    return out
      .map((p) => {
        try {
          return decodeURIComponent(p);
        } catch {
          return p;
        }
      })
      .join("/");
  };
  const relative = (t: string) => !/^([a-z][a-z0-9+.-]*:|#|\/\/)/i.test(t);
  // The repository's own images by their full address too (raw.githubusercontent.com, github.com/…/raw/…).
  const own = new RegExp(`^https://(?:raw\\.githubusercontent\\.com/${owner}/${repo}/[^/]+|github\\.com/${owner}/${repo}/(?:raw|blob)/[^/]+)/([^?#]+)`, "i");
  const stand = (p: string) => rawUrl(owner, repo, ref, p).replace("/api/github/raw?", STAND_IN);
  const image = (t: string) => {
    if (relative(t)) return stand(resolve(t));
    const m = own.exec(t);
    return m ? stand(resolve(`/${m[1]}`)) : t;
  };
  return md
    .replace(/(!\[[^\]]*\]\()([^)\s]+)/g, (_all, start: string, t: string) => `${start}${image(t)}`)
    .replace(/((?:^|[^!])\[[^\]]*\]\()([^)\s]+)/g, (all, start: string, t: string) =>
      relative(t) ? `${start}https://github.com/${owner}/${repo}/blob/${ref}/${resolve(t)}` : all,
    )
    .replace(/<img([^>]*?)src="([^"]+)"/gi, (_all, attrs: string, t: string) => `<img${attrs}src="${image(t)}"`);
}

/**
 * What GitHub shows of a README's HTML, as Markdown pages can show: its images (<img src="…">) on their own lines, its
 * layout tags (<div align="center">, <br>, <p>…) dropped, badges ([![build](…svg)](link)) as their links.
 */
export const readmeHtml = (md: string) =>
  md
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<img\b[^>]*?src="([^"]+)"[^>]*>/gi, (_all, src: string) => `\n\n![](${src})\n\n`)
    .replace(/<\/?(div|p|br|a|span|picture|source|center|sup|sub|b|strong|em|i|h[1-6])\b[^>]*>/gi, (_all, tag: string) =>
      /^(br|div|p|center|h[1-6])$/i.test(tag) ? "\n" : "",
    )
    .replace(
      /\[!\[([^\]]*)\]\([^)\s]+\)\]\(([^)\s]+)\)/g,
      (_all, alt: string, link: string) => `[${alt || link.replace(/^https?:\/\/(www\.)?/, "").split("/")[0]}](${link})`,
    )
    .replace(/\n{3,}/g, "\n\n");

type FileQuery = { Querystring: { owner?: string; repo?: string; ref?: string; path?: string } };
function fileOf(q: FileQuery["Querystring"]) {
  const { owner = "", repo = "", ref = "", path: p = "" } = q;
  if (!OWNER.test(owner) || !NAME.test(repo) || !REF.test(ref) || !safePath(p)) throw new HttpError(400, "github_bad_file", "Not a file of a repository.");
  return { owner, repo, ref, path: p, raw: `${RAW}/${owner}/${repo}/${ref}/${p.split("/").map(encodeURIComponent).join("/")}` };
}

export const githubRoutes: FastifyPluginAsync = async (app) => {
  const gh = createGithub({ dataDir: app.config.dataDir, appSecret: app.config.appSecret });
  // Answers read with a person's own token are theirs only.
  const scope = (userId: string, own: boolean) => (own ? `${userId}:` : "");

  // The repository: its description, the branch shown, and all its files and folders.
  app.get<{ Querystring: { url?: string } }>("/repo", async (req) => {
    const user = requireUser(req);
    const parsed = parseRepo(String(req.query.url ?? ""));
    if (!parsed) throw new HttpError(400, "github_bad_url", "Not a GitHub repository address.");
    const { owner, repo } = parsed;
    const { token, own } = gh.tokenFor(user.id, owner, repo);
    const data = await gh.cached(`${scope(user.id, own)}repo:${repoKey(owner, repo)}:${parsed.ref ?? ""}`, async () => {
      const info = await gh.api<{
        full_name: string;
        description: string | null;
        default_branch: string;
        stargazers_count: number;
        html_url: string;
        private: boolean;
      }>(`/repos/${owner}/${repo}`, token);
      const ref = parsed.ref ?? info.default_branch;
      const tree = await gh.api<{ tree: { path: string; type: string; size?: number }[]; truncated: boolean }>(
        `/repos/${owner}/${repo}/git/trees/${encodeURIComponent(ref)}?recursive=1`,
        token,
      );
      return {
        owner,
        repo,
        name: info.full_name,
        description: info.description,
        stars: info.stargazers_count,
        url: info.html_url,
        private: info.private,
        ref,
        truncated: tree.truncated,
        entries: tree.tree
          .filter((e) => e.type === "blob" || e.type === "tree")
          .map((e): RepoEntry => ({ path: e.path, type: e.type as RepoEntry["type"], ...(e.size !== undefined ? { size: e.size } : {}) })),
      };
    });
    return { ...data, ownToken: gh.hasOwnToken(user.id, owner, repo) };
  });

  // One file: a document as blocks of a page, an image by its address, code (or other text) as text.
  app.get<FileQuery>("/file", async (req) => {
    const user = requireUser(req);
    const f = fileOf(req.query);
    if (IMAGE_TYPES[extOf(f.path)]) return { kind: "image", url: rawUrl(f.owner, f.repo, f.ref, f.path) };
    const { token, own } = gh.tokenFor(user.id, f.owner, f.repo);
    return gh.cached(`${scope(user.id, own)}file:${repoKey(f.owner, f.repo)}:${f.ref}:${f.path}`, async () => {
      const res = await gh.get(f.raw, token, MAX_FILE, "*/*");
      if (res.status < 200 || res.status >= 300) throw new HttpError(res.status === 404 ? 404 : 502, "github_file_failed", `GitHub answered ${res.status}.`);
      if (res.large) return { kind: "large", size: MAX_FILE };
      // A NUL byte in its beginning: not text.
      if (res.body.subarray(0, 8000).includes(0)) return { kind: "binary", size: res.body.length };
      const text = res.body.toString("utf8");
      if (MARKDOWN.test(f.path))
        return {
          kind: "markdown",
          content: ownImages((parseMarkdown(readmeHtml(absolutize(text, f.owner, f.repo, f.ref, f.path))).content ?? []) as JSONNode[]),
        };
      return { kind: "text", text };
    });
  });

  // An image of a repository, through the server: private ones, and readers who can't reach GitHub themselves.
  app.get<FileQuery>("/raw", async (req, reply) => {
    const user = requireUser(req);
    const f = fileOf(req.query);
    const type = IMAGE_TYPES[extOf(f.path)];
    if (!type) throw new HttpError(400, "github_not_image", "Only images are served.");
    const { token } = gh.tokenFor(user.id, f.owner, f.repo);
    const res = await gh.get(f.raw, token, MAX_IMAGE, "*/*");
    if (res.status < 200 || res.status >= 300 || res.large) throw new HttpError(res.large ? 413 : 404, "github_file_failed", `GitHub answered ${res.status}.`);
    return (
      reply
        .header("content-type", type)
        .header("cache-control", "private, max-age=600")
        // An SVG opened on its own runs nothing.
        .header("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'; sandbox")
        .header("x-content-type-options", "nosniff")
        .send(res.body)
    );
  });

  // A person's access token for a repository (checked with GitHub first), or none (token: null).
  app.put<{ Body: { url?: string; token?: string | null } }>("/token", async (req) => {
    const user = requireUser(req);
    const parsed = parseRepo(String(req.body?.url ?? ""));
    if (!parsed) throw new HttpError(400, "github_bad_url", "Not a GitHub repository address.");
    const token = typeof req.body?.token === "string" ? req.body.token.trim() : null;
    if (token) {
      if (token.length > 400 || /\s/.test(token)) throw new HttpError(400, "github_bad_token", "Not an access token.");
      await gh.api(`/repos/${parsed.owner}/${parsed.repo}`, token);
    }
    gh.setToken(user.id, parsed.owner, parsed.repo, token);
    return { ok: true };
  });

  // The administrator's proxy to reach GitHub.
  app.get("/settings", async (req) => {
    requireAdmin(req);
    return { settings: gh.settings() };
  });
  app.put<{ Body: { proxy?: { url?: string; username?: string; password?: string | null } | null } }>("/settings", async (req) => {
    requireAdmin(req);
    const p = req.body?.proxy;
    const settings = gh.saveProxy(
      p && typeof p.url === "string"
        ? {
            url: p.url.slice(0, 500),
            username: typeof p.username === "string" ? p.username.slice(0, 200) : "",
            ...(p.password === undefined ? {} : { password: typeof p.password === "string" ? p.password.slice(0, 500) : null }),
          }
        : null,
    );
    return { settings };
  });
  // Whether GitHub answers, through the proxy saved.
  app.post("/settings/test", async (req) => {
    requireAdmin(req);
    try {
      const r = await gh.get(`${API}/zen`, null, 10_000);
      return { ok: r.status >= 200 && r.status < 300, status: r.status };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  });
};
