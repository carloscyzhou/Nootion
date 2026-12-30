import fs from "node:fs";
import https from "node:https";
import path from "node:path";
import type { Agent } from "node:http";
import { eq } from "drizzle-orm";
import type { FastifyPluginAsync } from "fastify";
import { atLeast } from "@nootion/shared";
import { HttpsProxyAgent } from "https-proxy-agent";
import { SocksProxyAgent } from "socks-proxy-agent";
import { users } from "../db/schema.js";
import { HttpError, requireAdmin, requireUser } from "../http.js";
import { getPageRole } from "../permissions.js";
import { NAME, OWNER, parseRepo, REF } from "../github-address.js";
import { parseMarkdown } from "../markdown-in.js";
import { decryptSecret, encryptSecret, secretKey } from "../secrets.js";

/**
 * GitHub repositories read in pages (the "GitHub repository" block): their files, their README and other documents
 * shown as a page, their code highlighted. Asked through the server, not by the browser:
 * - each person's own access tokens, kept encrypted, one per repository and used again for it on every page (a private
 *   repository, or more requests allowed); given to a page too, where everyone who can read the page reads that
 *   repository with the token of whoever added it (never writes); GITHUB_TOKEN of the server otherwise, or none;
 * - a proxy the administrator may set (HTTP or SOCKS5, with a user name and a password), for servers that can't reach
 *   GitHub directly.
 */
const API = "https://api.github.com";
const RAW = "https://raw.githubusercontent.com";
const MAX_FILE = 1024 * 1024;
const MAX_IMAGE = 10 * 1024 * 1024;
const TTL = 10 * 60_000;
const MAX_CACHED = 300;
/** Repositories listed: 100 a page. */
const MAX_REPO_PAGES = 10;

export { parseRepo };

export interface RepoEntry {
  path: string;
  type: "blob" | "tree";
  size?: number;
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
/** The key of a person's token for every repository. */
const ALL = "*";

interface Stored {
  proxy?: { url: string; username?: string; password?: string | null } | null;
  /** By user, by "owner/repo" (or "*": their token for every repository): tokens, encrypted. */
  tokens?: Record<string, Record<string, string>>;
  /** By page, by "owner/repo": whose token the page's readers use for it. */
  shared?: Record<string, Record<string, string>>;
}

export interface GithubSettings {
  proxy: { url: string; username: string; hasPassword: boolean } | null;
  serverToken: boolean;
}

/** A repository a person's tokens reach. */
export interface ReachableRepo {
  name: string;
  description: string | null;
  private: boolean;
  url: string;
  branch: string;
  pushedAt: string | null;
  /** Whether the account may write to it (the token may still lack the permission). */
  canPush: boolean;
}

/** What one of a person's saved tokens opens, and why it opens no private repository. */
export interface TokenCheck {
  /** "owner/repo", or null: the token for all repositories. */
  repo: string | null;
  login: string | null;
  repos: number;
  private: number;
  /**
   * unreadable: can't be decrypted any more (APP_SECRET changed); refused: GitHub doesn't take it; scope: a classic
   * token without "repo"; no_private: a fine-grained one that includes no private repository; no_contents: it sees
   * them, not their files.
   */
  problem: "unreadable" | "refused" | "scope" | "no_private" | "no_contents" | null;
}

/** What is saved, by file: the copy of a page (below) and the routes see the same. */
const saved = new Map<string, Stored>();
function readStore(file: string): Stored {
  let stored = saved.get(file);
  if (!stored) {
    try {
      stored = JSON.parse(fs.readFileSync(file, "utf8")) as Stored;
    } catch {
      stored = {};
    }
    saved.set(file, stored);
  }
  return stored;
}
function writeStore(file: string, next: Stored) {
  saved.set(file, next);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(next), { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
}
const storeOf = (dataDir: string) => path.join(dataDir, "github.json");

/**
 * Pages copied by someone who can read them (`pairs`: the page, its copy): the copy's readers read its repositories
 * as the page's do, with the token of whoever added them.
 */
export function copyGithubShares(dataDir: string, pairs: Iterable<readonly [string, string]>) {
  const s = readStore(storeOf(dataDir));
  const shared = { ...(s.shared ?? {}) };
  let changed = false;
  for (const [from, to] of pairs) {
    if (from === to || !shared[from] || !Object.keys(shared[from]).length) continue;
    // What the copy already had stays.
    shared[to] = { ...shared[from], ...(shared[to] ?? {}) };
    changed = true;
  }
  if (changed) writeStore(storeOf(dataDir), { ...s, shared });
}

/** Builds an HTTP/SOCKS5 proxy agent from the administrator's saved proxy setting, or undefined when none is configured. */
export function savedProxyAgent(dataDir: string, appSecret: string): Agent | undefined {
  const p = readStore(storeOf(dataDir)).proxy;
  if (!p?.url) return undefined;
  const u = parseProxy(p.url);
  if (!u) return undefined;
  const key = secretKey(appSecret, "nootion-github");
  const password = p.password ? (decryptSecret(key, p.password) ?? "") : "";
  if (p.username) {
    u.username = encodeURIComponent(p.username);
    u.password = encodeURIComponent(password);
  }
  return u.protocol.startsWith("socks") ? new SocksProxyAgent(u) : new HttpsProxyAgent(u);
}

/** Saved GitHub tokens usable by `userId` for `owner/repo` (repo-specific, owner-level, wildcard, then server GITHUB_TOKEN). */
export function savedGithubTokens(dataDir: string, appSecret: string, userId: string, owner: string, repo: string): (string | null)[] {
  const mine = readStore(storeOf(dataDir)).tokens?.[userId] ?? {};
  const key = secretKey(appSecret, "nootion-github");
  const rk = repoKey(owner, repo);
  const keys = [rk, ...Object.keys(mine).filter((k) => k !== rk && k.startsWith(`${owner.toLowerCase()}/`)), ALL];
  const own = keys.map((k) => (mine[k] ? decryptSecret(key, mine[k]) : null)).filter((t): t is string => !!t);
  const serverTok = process.env.GITHUB_TOKEN?.trim() || null;
  return [...new Set([...own, serverTok])];
}

export function createGithub(opts: {
  dataDir: string;
  appSecret: string;
  /** Whether a person's tokens may still be used for others (their account isn't closed). */
  active?: (userId: string) => boolean;
}) {
  const file = storeOf(opts.dataDir);
  const key = secretKey(opts.appSecret, "nootion-github");
  const read = (): Stored => readStore(file);
  const write = (next: Stored) => writeStore(file, next);

  const cache = new Map<string, { at: number; value: unknown }>();
  async function cached<T>(k: string, load: () => Promise<T>, fresh = false): Promise<T> {
    const hit = cache.get(k);
    if (hit && !fresh && Date.now() - hit.at < TTL) return hit.value as T;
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
    send?: { method: string; json: unknown },
  ): Promise<{ status: number; body: Buffer; large: boolean; limited: boolean; scopes: string | null }> {
    return new Promise((resolve, reject) => {
      const payload = send ? Buffer.from(JSON.stringify(send.json)) : null;
      const req = https.request(
        url,
        {
          method: send?.method ?? "GET",
          agent: proxyAgent(),
          headers: {
            "user-agent": "Nootion",
            accept,
            ...(token ? { authorization: `Bearer ${token}` } : {}),
            ...(payload ? { "content-type": "application/json", "content-length": payload.length } : {}),
          },
          timeout: 20_000,
        },
        (res) => {
          const status = res.statusCode ?? 0;
          if (!send && status >= 300 && status < 400 && res.headers.location && hops < 3) {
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
            // A 403 is GitHub's limit of requests only when it says none is left; otherwise the token may not read this.
            const scopes = res.headers["x-oauth-scopes"];
            resolve({
              status,
              body: Buffer.concat(parts),
              large,
              limited: status === 429 || res.headers["x-ratelimit-remaining"] === "0",
              scopes: typeof scopes === "string" ? scopes : null,
            });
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
      req.end(payload ?? undefined);
    });
  }

  async function api<T>(apiPath: string, token: string | null, send?: { method: string; json: unknown }): Promise<T> {
    const res = await get(`${API}${apiPath}`, token, 20 * 1024 * 1024, undefined, 0, send);
    if (res.status === 401) throw new HttpError(403, "github_bad_token", "GitHub refuses this access token.");
    if (res.status === 404) throw new HttpError(404, "github_not_found", "Repository not found: a private one needs an access token.");
    if (!send && res.status === 409) throw new HttpError(409, "github_empty", "This repository is empty.");
    if (send && (res.status === 409 || res.status === 422))
      throw new HttpError(409, "github_conflict", "The file was changed on GitHub meanwhile: open it again to edit the latest version.");
    if (send && res.status === 403)
      throw new HttpError(403, "github_read_only", "This access token can't write to the repository: give it the Contents permission (read and write).");
    check(res);
    return JSON.parse(res.body.toString("utf8")) as T;
  }

  /** GitHub's refusals, as errors a person can act on. */
  function check(res: { status: number; limited: boolean }) {
    if (res.status === 401) throw new HttpError(403, "github_bad_token", "GitHub refuses this access token.");
    if (res.status === 404) throw new HttpError(404, "github_not_found", "Repository not found: a private one needs an access token.");
    if (res.limited) throw new HttpError(429, "github_limited", "GitHub's limit of requests is reached for now: add an access token, or try again later.");
    if (res.status === 403)
      throw new HttpError(
        403,
        "github_forbidden",
        "This access token can't read this repository: on GitHub, include the repository in it and give it the Contents permission (read-only).",
      );
    if (res.status < 200 || res.status >= 300) throw new HttpError(502, "github_failed", `GitHub answered ${res.status}.`);
  }

  /** A person's own tokens that may open a repository, in order: its own, the same account's, their token for all. */
  function ownTokens(userId: string, owner: string, repo: string): string[] {
    const mine = read().tokens?.[userId] ?? {};
    const keys = [repoKey(owner, repo), ...Object.keys(mine).filter((k) => k !== repoKey(owner, repo) && k.startsWith(`${owner.toLowerCase()}/`)), ALL];
    return [...new Set(keys.map((k) => (mine[k] ? decryptSecret(key, mine[k]) : null)).filter((t): t is string => !!t))];
  }
  /** The first of a person's own tokens (to know whether they have one). */
  const ownToken = (userId: string, owner: string, repo: string): string | null => ownTokens(userId, owner, repo)[0] ?? null;

  interface Candidate {
    token: string | null;
    /** What was read with it is kept apart: the person's own, the page's, everyone's. */
    scope: string;
    shared: boolean;
  }
  /**
   * The tokens to read a repository with, in order: the person's own, then those given to the page they read it in
   * (`page`: a page they can read, checked by the caller), then the server's.
   */
  function tokensFor(userId: string, owner: string, repo: string, page?: string | null): Candidate[] {
    const given = page ? read().shared?.[page]?.[repoKey(owner, repo)] : undefined;
    const giver = given && (opts.active?.(given) ?? true) ? given : undefined;
    const list: Candidate[] = [
      ...ownTokens(userId, owner, repo).map((token) => ({ token, scope: `${userId}:`, shared: false })),
      ...(giver ? ownTokens(giver, owner, repo).map((token) => ({ token, scope: `page:${page}:`, shared: true })) : []),
      { token: process.env.GITHUB_TOKEN?.trim() || null, scope: "", shared: false },
    ];
    return list.filter((c, i) => list.findIndex((o) => o.token === c.token) === i);
  }
  const tokenFor = (userId: string, owner: string, repo: string, page?: string | null): Candidate => tokensFor(userId, owner, repo, page)[0]!;

  /** Refusals that another token may not meet. */
  const REFUSED = new Set(["github_bad_token", "github_not_found", "github_forbidden", "github_read_only", "github_limited"]);
  /**
   * `run` with each token in turn until one is let in (an old token for the repository no longer stands in the way of
   * a newer one for all). The refusal shown is the most telling: a token that can't read the files over "not found".
   */
  async function withTokens<T>(candidates: Candidate[], run: (c: Candidate) => Promise<T>): Promise<{ value: T; used: Candidate }> {
    let refusal: HttpError | null = null;
    for (const c of candidates) {
      try {
        return { value: await run(c), used: c };
      } catch (e) {
        if (!(e instanceof HttpError) || !REFUSED.has(e.code)) throw e;
        // The limit of requests without a token says nothing of the person's own token, refused before it.
        if (!refusal || (refusal.code === "github_not_found" && e.code !== "github_limited")) refusal = e;
      }
    }
    throw refusal ?? new HttpError(404, "github_not_found", "Repository not found: a private one needs an access token.");
  }

  /**
   * A file as GitHub keeps it. With a token, through GitHub's API: raw.githubusercontent.com is out of reach on some
   * networks, and doesn't take every kind of token for private repositories.
   */
  const readFile = (f: { owner: string; repo: string; ref: string; path: string }, token: string | null, max: number) => {
    const p = f.path.split("/").map(encodeURIComponent).join("/");
    return token
      ? get(`${API}/repos/${f.owner}/${f.repo}/contents/${p}?ref=${encodeURIComponent(f.ref)}`, token, max, "application/vnd.github.raw+json")
      : get(`${RAW}/${f.owner}/${f.repo}/${f.ref}/${p}`, null, max, "*/*");
  };

  /** The repositories a token reaches, last changed first. */
  async function listRepos(token: string): Promise<ReachableRepo[]> {
    type Item = {
      full_name: string;
      description: string | null;
      private: boolean;
      html_url: string;
      default_branch: string;
      pushed_at: string | null;
      permissions?: { push?: boolean };
    };
    const found: ReachableRepo[] = [];
    for (let page = 1; page <= MAX_REPO_PAGES; page++) {
      const items = await api<Item[]>(
        `/user/repos?per_page=100&sort=pushed&affiliation=owner,collaborator,organization_member&visibility=all&page=${page}`,
        token,
      );
      for (const i of items)
        found.push({
          name: i.full_name,
          description: i.description,
          private: i.private,
          url: i.html_url,
          branch: i.default_branch,
          pushedAt: i.pushed_at,
          canPush: !!i.permissions?.push,
        });
      if (items.length < 100) break;
    }
    return found;
  }

  /** The repositories a person's own tokens reach, private ones included, last changed first (never the server's token's). */
  async function reposOf(userId: string, fresh = false): Promise<{ token: boolean; repos: ReachableRepo[] }> {
    const mine = read().tokens?.[userId] ?? {};
    const tokens = [...new Set([ALL, ...Object.keys(mine)].map((k) => (mine[k] ? decryptSecret(key, mine[k]) : null)).filter((t): t is string => !!t))];
    if (!tokens.length) return { token: false, repos: [] };
    const repos = await cached(
      `${userId}:repos`,
      async () => {
        const all = new Map<string, ReachableRepo>();
        let refusal: unknown = null;
        let read = 0;
        for (const token of tokens) {
          try {
            for (const repo of await listRepos(token)) if (!all.has(repo.name)) all.set(repo.name, repo);
            read++;
          } catch (e) {
            // An old token doesn't hide what the others reach.
            if (!(e instanceof HttpError) || !REFUSED.has(e.code)) throw e;
            refusal ??= e;
          }
        }
        if (!read && refusal) throw refusal;
        return [...all.values()].sort((a, b) => (b.pushedAt ?? "").localeCompare(a.pushedAt ?? ""));
      },
      fresh,
    );
    return { token: true, repos };
  }

  /** Tries each of a person's saved tokens with GitHub (never answering the tokens themselves). */
  async function checkTokens(userId: string): Promise<TokenCheck[]> {
    const mine = read().tokens?.[userId] ?? {};
    return Promise.all(
      Object.keys(mine).map(async (k): Promise<TokenCheck> => {
        const out: TokenCheck = { repo: k === ALL ? null : k, login: null, repos: 0, private: 0, problem: null };
        const token = decryptSecret(key, mine[k]!);
        if (!token) return { ...out, problem: "unreadable" };
        const me = await get(`${API}/user`, token, 1024 * 1024);
        if (me.status === 401) return { ...out, problem: "refused" };
        check(me);
        out.login = (JSON.parse(me.body.toString("utf8")) as { login: string }).login;
        const repos = await listRepos(token);
        out.repos = repos.length;
        const closed = repos.filter((r) => r.private);
        out.private = closed.length;
        // Classic tokens name their scopes; fine-grained ones don't.
        if (me.scopes !== null && !me.scopes.split(/,\s*/).includes("repo")) return { ...out, problem: "scope" };
        if (!closed.length) return { ...out, problem: "no_private" };
        const files = await get(`${API}/repos/${closed[0]!.name}/contents/`, token, 1024 * 1024);
        return files.status === 403 && !files.limited ? { ...out, problem: "no_contents" } : out;
      }),
    );
  }

  function settings(): GithubSettings {
    const p = read().proxy;
    return { proxy: p?.url ? { url: p.url, username: p.username ?? "", hasPassword: !!p.password } : null, serverToken: !!process.env.GITHUB_TOKEN?.trim() };
  }

  return {
    api,
    get,
    check,
    tokenFor,
    tokensFor,
    ownToken,
    ownTokens,
    withTokens,
    readFile,
    reposOf,
    checkTokens,
    /** What was read of a repository is read again (after a change pushed to it). */
    forget(owner: string, repo: string) {
      for (const k of cache.keys()) if (k.includes(`:${repoKey(owner, repo)}:`)) cache.delete(k);
    },
    cached,
    settings,
    hasOwnToken: (userId: string, owner: string, repo: string) => !!read().tokens?.[userId]?.[repoKey(owner, repo)],
    /** Which tokens a person has saved: for all repositories, and for which ones (never the tokens themselves). */
    tokensOf(userId: string) {
      const keys = Object.keys(read().tokens?.[userId] ?? {});
      return { all: keys.includes(ALL), repos: keys.filter((k) => k !== ALL).sort() };
    },
    /** A person's token for every repository they read (null removes it). */
    setAllToken(userId: string, token: string | null) {
      const s = read();
      const mine = { ...(s.tokens?.[userId] ?? {}) };
      if (token) mine[ALL] = encryptSecret(key, token);
      else delete mine[ALL];
      write({ ...s, tokens: { ...(s.tokens ?? {}), [userId]: mine } });
      for (const c of cache.keys()) if (c.startsWith(`${userId}:`)) cache.delete(c);
    },
    /** Whose token the page's readers use for a repository, while that person still has one that may open it. */
    giverOf(page: string, owner: string, repo: string): string | null {
      const giver = read().shared?.[page]?.[repoKey(owner, repo)];
      return giver && (opts.active?.(giver) ?? true) && ownTokens(giver, owner, repo).length ? giver : null;
    },
    /** The page's readers read the repository with this person's tokens (null: with nobody's any more). */
    setGiver(page: string, owner: string, repo: string, giver: string | null) {
      const s = read();
      const k = repoKey(owner, repo);
      const repos = { ...(s.shared?.[page] ?? {}) };
      if ((repos[k] ?? null) === giver) return;
      if (giver) repos[k] = giver;
      else delete repos[k];
      write({ ...s, shared: { ...(s.shared ?? {}), [page]: repos } });
      for (const c of cache.keys()) if (c.startsWith(`page:${page}:`)) cache.delete(c);
    },
    /** Saved for the person; given to `page` too (its readers use it for this repository), or taken back from it. */
    setToken(userId: string, owner: string, repo: string, token: string | null, page?: string | null) {
      const s = read();
      const k = repoKey(owner, repo);
      const mine = { ...(s.tokens?.[userId] ?? {}) };
      if (token) mine[k] = encryptSecret(key, token);
      else delete mine[k];
      const shared = { ...(s.shared ?? {}) };
      if (page && token) shared[page] = { ...(shared[page] ?? {}), [k]: userId };
      // Removed: no page reads with it any more.
      if (!token)
        for (const [p, repos] of Object.entries(shared))
          if (repos[k] === userId) shared[p] = Object.fromEntries(Object.entries(repos).filter(([r]) => r !== k));
      write({ ...s, tokens: { ...(s.tokens ?? {}), [userId]: mine }, shared });
      // What was read with the old token is read again.
      for (const c of cache.keys()) if (c.startsWith(`${userId}:`) || c.includes(`:${k}:`)) cache.delete(c);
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
const rawUrl = (owner: string, repo: string, ref: string, p: string, page: string | null) =>
  `/api/github/raw?${new URLSearchParams({ owner, repo, ref, path: p, ...(page ? { page } : {}) }).toString()}`;
/** Markdown takes images by web addresses only: the server's ones are written so, then put back (see ownImages). */
const STAND_IN = "https://github-raw.invalid/?";
/** An image inside a text or a table is a link in pages: it leads to the image's file on GitHub. */
const imageFile = (standIn: string) => {
  const q = new URLSearchParams(standIn.slice(STAND_IN.length));
  return `https://github.com/${q.get("owner")}/${q.get("repo")}/blob/${q.get("ref")}/${(q.get("path") ?? "").split("/").map(encodeURIComponent).join("/")}`;
};
export const ownImages = (nodes: JSONNode[]): JSONNode[] =>
  nodes.map((n) => ({
    ...n,
    ...(n.type === "image" && typeof n.attrs?.src === "string" && n.attrs.src.startsWith(STAND_IN)
      ? { attrs: { ...n.attrs, src: `/api/github/raw?${n.attrs.src.slice(STAND_IN.length)}` } }
      : {}),
    ...(n.marks
      ? {
          marks: n.marks.map((m) =>
            typeof m.attrs?.href === "string" && m.attrs.href.startsWith(STAND_IN) ? { ...m, attrs: { ...m.attrs, href: imageFile(m.attrs.href) } } : m,
          ),
        }
      : {}),
    ...(n.content ? { content: ownImages(n.content) } : {}),
  }));
type JSONNode = {
  type: string;
  attrs?: Record<string, unknown>;
  marks?: { type: string; attrs?: Record<string, unknown> }[];
  content?: JSONNode[];
};

/** Relative links and images of a document made absolute: images through the server, links to GitHub. */
export function absolutize(md: string, owner: string, repo: string, ref: string, file: string, page: string | null): string {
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
  const stand = (p: string) => rawUrl(owner, repo, ref, p, page).replace("/api/github/raw?", STAND_IN);
  const image = (t: string) => {
    if (relative(t)) return stand(resolve(t));
    const m = own.exec(t);
    return m ? stand(resolve(`/${m[1]}`)) : t;
  };
  // Addresses are written encoded: a space or a ")" in a file's name would cut the link short.
  const link = (t: string) => {
    const section = t.includes("#") ? t.slice(t.indexOf("#")) : "";
    const target = t.startsWith("#") ? file : resolve(t);
    const at = target
      .split("/")
      .map((p) => encodeURIComponent(p).replace(/[()]/g, (c) => (c === "(" ? "%28" : "%29")))
      .join("/");
    return `https://github.com/${owner}/${repo}/blob/${ref}${at ? `/${at}` : ""}${section}`;
  };
  return (
    md
      .replace(/(!\[[^\]]*\]\()([^)\s]+)/g, (_all, start: string, t: string) => `${start}${image(t)}`)
      // Links, their title ([a](b.md "Title")) left out.
      .replace(/((?:^|[^!])\[[^\]]*\]\()(?:<([^>\n]+)>|([^)\s]+))(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\)/g, (_all, start: string, a?: string, b?: string) => {
        const t = (a ?? b)!;
        return `${start}${relative(t) || t.startsWith("#") ? link(t) : t})`;
      })
      .replace(/<img([^>]*?)src="([^"]+)"/gi, (_all, attrs: string, t: string) => `<img${attrs}src="${image(t)}"`)
  );
}

/**
 * What GitHub shows of a README's HTML, as Markdown pages can show: its images (<img src="…">) on their own lines, its
 * layout tags (<div align="center">, <br>, <p>…) dropped, badges ([![build](…svg)](link)) as their links.
 */
export const readmeHtml = (md: string) =>
  md
    .replace(/<!--[\s\S]*?-->/g, "")
    // Links written in HTML, as Markdown ones; around an image, the image alone.
    .replace(/<a\b[^>]*?\bhref=["']([^"'\s]+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_all, href: string, inner: string) => {
      if (/<img\b|!\[/i.test(inner)) return inner;
      const label = inner
        .replace(/<[^>]+>/g, "")
        .replace(/[[\]]/g, "")
        .replace(/\s+/g, " ")
        .trim();
      return label ? `[${label}](${href.replace(/[()]/g, (c) => (c === "(" ? "%28" : "%29"))})` : "";
    })
    .replace(/<img\b[^>]*?src="([^"]+)"[^>]*>/gi, (_all, src: string) => `\n\n![](${src})\n\n`)
    .replace(/<\/?(div|p|br|a|span|picture|source|center|sup|sub|b|strong|em|i|h[1-6])\b[^>]*>/gi, (_all, tag: string) =>
      /^(br|div|p|center|h[1-6])$/i.test(tag) ? "\n" : "",
    )
    .replace(
      /\[!\[([^\]]*)\]\([^)\s]+\)\]\(([^)\s]+)\)/g,
      (_all, alt: string, link: string) => `[${alt || link.replace(/^https?:\/\/(www\.)?/, "").split("/")[0]}](${link})`,
    )
    .replace(/\n{3,}/g, "\n\n");

type FileQuery = { Querystring: { owner?: string; repo?: string; ref?: string; path?: string; page?: string; fresh?: string; format?: string } };
function fileOf(q: FileQuery["Querystring"]) {
  const { owner = "", repo = "", ref = "", path: p = "" } = q;
  if (!OWNER.test(owner) || !NAME.test(repo) || !REF.test(ref) || !safePath(p)) throw new HttpError(400, "github_bad_file", "Not a file of a repository.");
  return { owner, repo, ref, path: p };
}

export const githubRoutes: FastifyPluginAsync = async (app) => {
  const gh = createGithub({
    dataDir: app.config.dataDir,
    appSecret: app.config.appSecret,
    active: (id) => app.db.select({ disabled: users.disabled }).from(users).where(eq(users.id, id)).get()?.disabled === false,
  });
  /** The page a repository is read in, when the person can read it: a token given to it is used. */
  const pageOf = (userId: string, page: unknown) => (typeof page === "string" && page && getPageRole(app.db, userId, page) ? page : null);

  /** "Not found" with a token of theirs: it is the token that can't see the repository. */
  const unseen = (e: unknown, hasToken: boolean) =>
    hasToken && e instanceof HttpError && e.code === "github_not_found"
      ? new HttpError(
          404,
          "github_token_no_repo",
          "Your access token can't see this repository: check its address, and on GitHub, that the token's resource owner is the repository's account and that it includes the repository.",
        )
      : e;

  // The repositories the person's own tokens reach, to choose one from.
  app.get<{ Querystring: { fresh?: string } }>("/repos", async (req) => gh.reposOf(requireUser(req).id, !!req.query.fresh));

  // Lightweight accessibility check for a pasted repository address (owner/name, HTTPS, or SSH).
  app.get<{ Querystring: { url?: string } }>("/repo-check", async (req) => {
    const user = requireUser(req);
    const raw = String(req.query.url ?? "").trim();
    const sshMatch = /^git@github\.com:([^/\s]+)\/([^/\s]+?)(?:\.git)?$/i.exec(raw);
    const shortMatch = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/.exec(raw);
    const parsed =
      parseRepo(raw) ??
      (sshMatch ? { owner: sshMatch[1]!, repo: sshMatch[2]! } : shortMatch ? { owner: shortMatch[1]!, repo: shortMatch[2]! } : null);
    if (!parsed || !OWNER.test(parsed.owner) || !NAME.test(parsed.repo)) {
      return { ok: false as const, code: "github_bad_url", message: "Not a GitHub repository address." };
    }
    const { owner, repo } = parsed;
    try {
      const { value: info } = await gh.withTokens(gh.tokensFor(user.id, owner, repo), ({ token }) =>
        gh.api<{
          full_name: string;
          private: boolean;
          html_url: string;
          default_branch: string;
          permissions?: { push?: boolean };
        }>(`/repos/${owner}/${repo}`, token),
      );
      return {
        ok: true as const,
        name: info.full_name,
        private: info.private,
        canPush: !!info.permissions?.push,
        url: info.html_url,
        branch: info.default_branch,
      };
    } catch (e) {
      const code = e instanceof HttpError ? e.code : "github_unreachable";
      const message = e instanceof Error ? e.message : "Unable to access repository.";
      return { ok: false as const, code, message };
    }
  });

  // The repository: its description, the branch shown, and all its files and folders.
  app.get<{ Querystring: { url?: string; ref?: string; page?: string; fresh?: string } }>("/repo", async (req) => {
    const user = requireUser(req);
    const parsed = parseRepo(String(req.query.url ?? ""));
    if (!parsed) throw new HttpError(400, "github_bad_url", "Not a GitHub repository address.");
    const { owner, repo } = parsed;
    if (req.query.ref) {
      if (!REF.test(req.query.ref)) throw new HttpError(400, "github_bad_url", "Not a branch's name.");
      parsed.ref = req.query.ref;
    }
    const { value: data, used } = await gh
      .withTokens(gh.tokensFor(user.id, owner, repo, pageOf(user.id, req.query.page)), ({ token, scope }) =>
        gh.cached(
          `${scope}repo:${repoKey(owner, repo)}:${parsed.ref ?? ""}`,
          async () => {
            const info = await gh.api<{
              full_name: string;
              description: string | null;
              default_branch: string;
              stargazers_count: number;
              html_url: string;
              private: boolean;
            }>(`/repos/${owner}/${repo}`, token);
            const ref = parsed.ref ?? info.default_branch;
            const tree = await gh
              .api<{ tree: { path: string; type: string; size?: number }[]; truncated: boolean }>(
                `/repos/${owner}/${repo}/git/trees/${encodeURIComponent(ref)}?recursive=1`,
                token,
              )
              .catch((e: unknown) => {
                // A new repository, without any file yet.
                if (e instanceof HttpError && e.code === "github_empty") return { tree: [], truncated: false };
                // It sees the repository, not its files: the token lacks the Contents permission.
                throw e instanceof HttpError && e.code === "github_not_found" && info.private
                  ? new HttpError(
                      403,
                      "github_forbidden",
                      "This access token can't read this repository's files: on GitHub, give it the Contents permission (read-only).",
                    )
                  : e;
              });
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
          },
          !!req.query.fresh,
        ),
      )
      .catch((e: unknown) => {
        throw unseen(e, !!gh.ownToken(user.id, owner, repo));
      });
    const ownToken = gh.hasOwnToken(user.id, owner, repo);
    // Read with another of theirs (for all repositories, or the same account's).
    const page = pageOf(user.id, req.query.page);
    return {
      ...data,
      ownToken,
      personalToken: !ownToken && used.scope === `${user.id}:`,
      sharedToken: used.shared,
      // Whether everyone who can read the page reads the repository there.
      pageShared: !!page && !!gh.giverOf(page, owner, repo),
    };
  });

  // One file: a document as blocks of a page (as its text with format=text), an image by its address, other text as text.
  app.get<FileQuery>("/file", async (req) => {
    const user = requireUser(req);
    const f = fileOf(req.query);
    const page = pageOf(user.id, req.query.page);
    if (IMAGE_TYPES[extOf(f.path)]) return { kind: "image", url: rawUrl(f.owner, f.repo, f.ref, f.path, page) };
    const asText = req.query.format === "text";
    const { value } = await gh.withTokens(gh.tokensFor(user.id, f.owner, f.repo, page), ({ token, scope }) =>
      gh.cached(
        `${scope}${asText ? "text" : "file"}:${repoKey(f.owner, f.repo)}:${f.ref}:${f.path}`,
        async () => {
          const res = await gh.readFile(f, token, MAX_FILE);
          gh.check(res);
          if (res.large) return { kind: "large", size: MAX_FILE };
          // A NUL byte in its beginning: not text.
          if (res.body.subarray(0, 8000).includes(0)) return { kind: "binary", size: res.body.length };
          const text = res.body.toString("utf8");
          if (!asText && MARKDOWN.test(f.path))
            return {
              kind: "markdown",
              content: ownImages((parseMarkdown(absolutize(readmeHtml(text), f.owner, f.repo, f.ref, f.path, page)).content ?? []) as JSONNode[]),
            };
          return { kind: "text", text };
        },
        !!req.query.fresh,
      ),
    );
    return value;
  });

  // A text file to edit: its text and its version (sha), read with the person's own token (the one that will push it).
  app.get<FileQuery>("/source", async (req) => {
    const user = requireUser(req);
    const f = fileOf(req.query);
    const own = gh.ownTokens(user.id, f.owner, f.repo).map((token) => ({ token, scope: "", shared: false }));
    if (!own.length) throw new HttpError(403, "github_no_token", "Add your own access token for this repository to edit it.");
    const { value: data } = await gh.withTokens(own, ({ token }) =>
      gh.api<{ type: string; sha: string; size: number; content?: string; encoding?: string }>(
        `/repos/${f.owner}/${f.repo}/contents/${f.path.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(f.ref)}`,
        token,
      ),
    );
    if (data.type !== "file" || data.encoding !== "base64" || data.content === undefined || data.size > MAX_FILE)
      throw new HttpError(400, "github_not_text", "Only text files under 1 MB can be edited here.");
    const body = Buffer.from(data.content, "base64");
    if (body.subarray(0, 8000).includes(0)) throw new HttpError(400, "github_not_text", "Only text files under 1 MB can be edited here.");
    return { text: body.toString("utf8"), sha: data.sha };
  });

  // A file edited: committed to its branch with the person's own token. `sha`: the version edited (refused if it changed).
  app.put<{ Body: { owner?: string; repo?: string; ref?: string; path?: string; sha?: string; text?: string; message?: string } }>("/source", async (req) => {
    const user = requireUser(req);
    const b = req.body ?? {};
    const f = fileOf({ owner: b.owner, repo: b.repo, ref: b.ref, path: b.path });
    if (typeof b.sha !== "string" || !/^[0-9a-f]{40}$/.test(b.sha) || typeof b.text !== "string")
      throw new HttpError(400, "github_bad_file", "Not a file of a repository.");
    if (Buffer.byteLength(b.text) > MAX_FILE) throw new HttpError(413, "github_too_large", "Files over 1 MB can't be saved here.");
    const own = gh.ownTokens(user.id, f.owner, f.repo).map((token) => ({ token, scope: "", shared: false }));
    if (!own.length) throw new HttpError(403, "github_no_token", "Add your own access token for this repository to edit it.");
    const message = (typeof b.message === "string" && b.message.trim().slice(0, 500)) || `Update ${f.path}`;
    const content = Buffer.from(b.text).toString("base64");
    const sha = b.sha;
    const { value: res } = await gh.withTokens(own, ({ token }) =>
      gh.api<{ commit: { sha: string; html_url: string }; content: { sha: string } }>(
        `/repos/${f.owner}/${f.repo}/contents/${f.path.split("/").map(encodeURIComponent).join("/")}`,
        token,
        { method: "PUT", json: { message, content, sha, branch: f.ref } },
      ),
    );
    gh.forget(f.owner, f.repo);
    return { sha: res.content.sha, commit: res.commit.html_url };
  });

  // An image of a repository, through the server: private ones, and readers who can't reach GitHub themselves.
  app.get<FileQuery>("/raw", async (req, reply) => {
    const user = requireUser(req);
    const f = fileOf(req.query);
    const type = IMAGE_TYPES[extOf(f.path)];
    if (!type) throw new HttpError(400, "github_not_image", "Only images are served.");
    const { value: res } = await gh.withTokens(gh.tokensFor(user.id, f.owner, f.repo, pageOf(user.id, req.query.page)), async ({ token }) => {
      const got = await gh.readFile(f, token, MAX_IMAGE);
      gh.check(got);
      return got;
    });
    if (res.large) throw new HttpError(413, "github_file_failed", "This image is too large.");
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
  // Given with `page` by someone who may edit it: everyone who can read that page reads the repository with it there.
  app.put<{ Body: { url?: string; token?: string | null; page?: string } }>("/token", async (req) => {
    const user = requireUser(req);
    const asked = pageOf(user.id, req.body?.page);
    // Someone who only reads the page keeps their token for themselves.
    const page = asked && atLeast(getPageRole(app.db, user.id, asked), "editor") ? asked : null;
    const parsed = parseRepo(String(req.body?.url ?? ""));
    if (!parsed) throw new HttpError(400, "github_bad_url", "Not a GitHub repository address.");
    const token = typeof req.body?.token === "string" ? req.body.token.trim() : null;
    if (token) {
      if (token.length > 400 || /\s/.test(token)) throw new HttpError(400, "github_bad_token", "Not an access token.");
      await gh.api(`/repos/${parsed.owner}/${parsed.repo}`, token).catch((e: unknown) => {
        throw unseen(e, true);
      });
    }
    gh.setToken(user.id, parsed.owner, parsed.repo, token, page);
    return { ok: true };
  });

  /**
   * A repository added to a page (the block put there, pasted from another page, or by the MCP): everyone who can read
   * the page reads it with the token of whoever added it, for reading only. `from`: the page it was copied from, whose
   * giver stays the same. Only on the word of someone who edits the page, with a token of their own or a page they can
   * read: naming someone else's repository in a page never opens it. `shared: false` stops it.
   */
  app.put<{ Body: { page?: string; url?: string; from?: string | null; shared?: boolean } }>("/page", async (req) => {
    const user = requireUser(req);
    const page = pageOf(user.id, req.body?.page);
    if (!page || !atLeast(getPageRole(app.db, user.id, page), "editor")) throw new HttpError(403, "forbidden", "You can't edit this page.");
    const parsed = parseRepo(String(req.body?.url ?? ""));
    if (!parsed) throw new HttpError(400, "github_bad_url", "Not a GitHub repository address.");
    const { owner, repo } = parsed;
    if (req.body?.shared === false) {
      gh.setGiver(page, owner, repo, null);
      return { shared: false };
    }
    // Added before by someone whose token still stands: theirs goes on being used.
    if (gh.giverOf(page, owner, repo)) return { shared: true };
    const from = pageOf(user.id, req.body?.from);
    const giver = from ? gh.giverOf(from, owner, repo) : null;
    if (giver) {
      gh.setGiver(page, owner, repo, giver);
      return { shared: true };
    }
    const own = gh.ownTokens(user.id, owner, repo).map((token) => ({ token, scope: "", shared: false }));
    if (!own.length) return { shared: false };
    try {
      await gh.withTokens(own, ({ token }) => gh.api(`/repos/${owner}/${repo}`, token));
    } catch {
      // Theirs doesn't open it: nothing to give.
      return { shared: false };
    }
    gh.setGiver(page, owner, repo, user.id);
    return { shared: true };
  });

  // A person's tokens (their names only), and their token for every repository (checked with GitHub first).
  app.get("/tokens", async (req) => gh.tokensOf(requireUser(req).id));
  // What each of them opens, asked to GitHub now.
  app.get("/tokens/check", async (req) => ({ checks: await gh.checkTokens(requireUser(req).id) }));
  // Clone URL and the calling user's GitHub token (if any) so a local runner can auto-clone a missing project repo.
  app.get<{ Querystring: { url?: string } }>("/clone-credential", async (req) => {
    const user = requireUser(req);
    const parsed = parseRepo(String(req.query.url ?? ""));
    if (!parsed) throw new HttpError(400, "github_bad_url", "Not a GitHub repository address.");
    const { owner, repo } = parsed;
    const token = gh.ownTokens(user.id, owner, repo)[0] ?? null;
    return { owner, repo, cloneUrl: `https://github.com/${owner}/${repo}.git`, token };
  });
  app.put<{ Body: { token?: string | null } }>("/tokens/all", async (req) => {
    const user = requireUser(req);
    const token = typeof req.body?.token === "string" ? req.body.token.trim() : null;
    if (token) {
      if (token.length > 400 || /\s/.test(token)) throw new HttpError(400, "github_bad_token", "Not an access token.");
      await gh.api("/user", token);
    }
    gh.setAllToken(user.id, token);
    return gh.tokensOf(user.id);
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
