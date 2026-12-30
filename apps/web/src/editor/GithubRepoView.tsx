import { useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { NodeViewWrapper, type NodeViewProps } from "@tiptap/react";
import type { JSONContent } from "@tiptap/core";
import {
  Check,
  ChevronRight,
  CornerDownLeft,
  ExternalLink,
  FileCode2,
  FileText,
  Folder,
  FolderGit2,
  FolderOpen,
  GitBranch,
  KeyRound,
  Link2,
  Lock,
  Pencil,
  RefreshCw,
  Star,
} from "lucide-react";
import { t } from "@nootion/shared";
import { api, ApiError } from "../lib/api";
import { SwapLabel } from "../ui/swap";
import { ask } from "../lib/confirm";
import { RichText } from "../plugins/RichText";
import { resolveLanguage } from "./codeLanguages";
import { GithubRepos } from "../components/GithubRepos";
import { headingAnchors, linkInRepo, parseFileUrl } from "./githubAddress";
import { githubError } from "./githubErrors";
import { SHARED, setRepoShared, shareRepo } from "./githubShare";

interface Entry {
  path: string;
  type: "blob" | "tree";
  size?: number;
}
interface Repo {
  owner: string;
  repo: string;
  name: string;
  description: string | null;
  stars: number;
  url: string;
  private: boolean;
  ref: string;
  truncated: boolean;
  entries: Entry[];
  ownToken: boolean;
  personalToken: boolean;
  sharedToken: boolean;
  /** Everyone who can read the page reads the repository there. */
  pageShared: boolean;
}
type File =
  { kind: "markdown"; content: JSONContent[] } | { kind: "text"; text: string } | { kind: "image"; url: string } | { kind: "binary" | "large"; size: number };

/** Whether a string is a GitHub repository's address ("github.com/owner/repo", "owner/repo"…). */
export const isRepoAddress = (v: string) =>
  /^(?:https?:\/\/)?(?:www\.)?github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+/.test(v.trim()) || /^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/.test(v.trim());

/**
 * A person's access token for a repository, kept on the server and used again for it on every page (null removes it);
 * given to `page` too: everyone who can read that page reads the repository with it there.
 */
export const saveRepoToken = (url: string, token: string | null, page?: string | null) =>
  api("/github/token", { method: "PUT", body: { url, token, ...(page ? { page } : {}) } });
/** The query of a file's address on the server: read in `page` (its token), again from GitHub when `fresh`. */
const fileQuery = (f: { owner: string; repo: string; ref: string; path: string }, page: string | null, fresh: boolean) =>
  new URLSearchParams({ owner: f.owner, repo: f.repo, ref: f.ref, path: f.path, ...(page ? { page } : {}), ...(fresh ? { fresh: "1" } : {}) });

const nameOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const parentOf = (path: string) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");
const isDoc = (path: string) => /\.(md|markdown|mdx)$/i.test(path);
const size = (n: number) => (n > 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.ceil(n / 1024)} KB`);
/** The language a file is written in, by its extension (or its name: Dockerfile, Makefile). */
function languageOf(path: string): string | null {
  const name = nameOf(path).toLowerCase();
  if (name === "dockerfile") return "dockerfile";
  if (name === "makefile") return "makefile";
  const ext = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1) : "";
  const byExt: Record<string, string> = {
    tsx: "typescript",
    jsx: "javascript",
    mjs: "javascript",
    cjs: "javascript",
    h: "c",
    hpp: "cpp",
    cc: "cpp",
    toml: "ini",
    vue: "xml",
    svg: "xml",
    kt: "kotlin",
    m: "objectivec",
  };
  return resolveLanguage(byExt[ext] ?? ext);
}
/** A folder's README; the repository's own at its top, shown first. */
const readmeOf = (entries: Entry[], folder = "") =>
  entries.find((e) => e.type === "blob" && parentOf(e.path) === folder && /^readme(\.(md|markdown|txt|rst))?$/i.test(nameOf(e.path)))?.path ?? null;
/** Brings a document's section (#getting-started) into view, once the document is drawn. */
function showSection(root: HTMLElement | null, section: string, tries = 20) {
  const titles = [...(root?.querySelectorAll<HTMLElement>(".nootion-content :is(h1, h2, h3, h4, h5, h6)") ?? [])];
  const at = headingAnchors(titles.map((h) => h.textContent ?? "")).indexOf(section.toLowerCase());
  if (at >= 0) titles[at]!.scrollIntoView({ block: "start" });
  else if (tries > 0) setTimeout(() => showSection(root, section, tries - 1), 50);
}
/** The link a plain click follows; with a key held, it is left to the browser (a new tab). */
const clickedLink = (e: MouseEvent) =>
  e.button || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey ? null : ((e.target as Element).closest<HTMLAnchorElement>("a[href]")?.href ?? null);

/** GitHub needs a token here: a private repository, a token refused or lacking a permission, or too many requests. */
const needsToken = (e: unknown) =>
  e instanceof ApiError && ["github_not_found", "github_token_no_repo", "github_bad_token", "github_forbidden", "github_limited"].includes(e.code);
const field =
  "min-w-0 flex-1 rounded-md border border-neutral-300 bg-white px-2.5 py-1.5 text-sm outline-none focus:border-blue-500 dark:border-neutral-700 dark:bg-neutral-900";
const primary = "rounded-md bg-blue-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50";
const ghost =
  "flex items-center gap-1 rounded-md px-2 py-1 text-xs text-neutral-500 hover:bg-neutral-100 hover:text-neutral-800 dark:hover:bg-neutral-800 dark:hover:text-neutral-200";

/** A file of a repository as the page shows it: a document as part of the page, code highlighted, an image. */
function FileBody({
  file,
  error,
  path,
  onGithub,
  lines,
}: {
  file: File | null;
  error: string | null;
  path: string;
  onGithub: string;
  lines?: [number, number] | null;
}) {
  if (error) return <p className="text-sm text-red-600">{error}</p>;
  if (!file) return <div className="h-40 animate-pulse rounded bg-neutral-100 dark:bg-neutral-900" />;
  if (file.kind === "markdown") return <RichText content={file.content} />;
  if (file.kind === "image") return <img src={file.url} alt={nameOf(path)} className="max-w-full rounded" />;
  if (file.kind === "text") {
    const text = lines
      ? file.text
          .split("\n")
          .slice(lines[0] - 1, lines[1])
          .join("\n")
      : file.text;
    return <RichText content={[{ type: "codeBlock", attrs: { language: languageOf(path) }, content: text ? [{ type: "text", text }] : [] }]} />;
  }
  return (
    <p className="text-sm text-neutral-500">
      {file.kind === "large" ? t("github.large", { size: size(file.size) }) : t("github.binary")}{" "}
      <a href={onGithub} target="_blank" rel="noopener noreferrer nofollow" className="text-blue-600 underline">
        {t("github.openOnGithub")}
      </a>
    </p>
  );
}

/**
 * One file of a repository in the page, anywhere: a document reads as part of the page, code (or the lines of it the
 * address names) as a code block, under a quiet line telling where it comes from.
 */
export function GithubFileView({ node, extension }: NodeViewProps) {
  const pageId = (extension.options as { pageId: string | null }).pageId;
  const url = (node.attrs.url as string | null) ?? "";
  const [editing, setEditing] = useState(false);
  const f = parseFileUrl(url);
  const [file, setFile] = useState<File | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [reload, setReload] = useState(0);
  const [tokenOpen, setTokenOpen] = useState(false);
  const body = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!f) return;
    let live = true;
    setFile(null);
    setError(null);
    api<File>(`/github/file?${fileQuery(f, pageId, reload > 0)}`)
      .then((r) => live && setFile(r))
      .catch((e: unknown) => live && setError(e));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url, reload]);
  useSharedRetry(pageId, !!error, () => setReload((n) => n + 1));
  if (!f) return <NodeViewWrapper className="my-2 text-sm text-red-600">{t("github.invalid")}</NodeViewWrapper>;
  const message = githubError(error);
  const repoUrl = `https://github.com/${f.owner}/${f.repo}`;
  return (
    <NodeViewWrapper className="github-file my-3" contentEditable={false} data-github-file="">
      <div className="group/gh mb-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-neutral-500">
        {isDoc(f.path) ? <FileText size={13} /> : <FileCode2 size={13} />}
        <a href={repoUrl} target="_blank" rel="noopener noreferrer nofollow" className="hover:underline">
          {f.owner}/{f.repo}
        </a>
        <ChevronRight size={11} />
        <a href={url} target="_blank" rel="noopener noreferrer nofollow" className="font-medium text-neutral-700 hover:underline dark:text-neutral-300">
          {f.path}
        </a>
        {f.lines && <span>{t("github.lines", { from: f.lines[0], to: f.lines[1] })}</span>}
        <span className="flex items-center gap-0.5">
          <GitBranch size={11} /> {f.ref}
        </span>
        <span className="ml-auto flex items-center gap-0.5 opacity-0 transition-opacity group-hover/gh:opacity-100 focus-within:opacity-100">
          <button type="button" onClick={() => setReload((n) => n + 1)} title={t("github.reload")} aria-label={t("github.reload")} className={ghost}>
            <RefreshCw size={12} />
          </button>
          {(file?.kind === "text" || file?.kind === "markdown") && (
            <button type="button" onClick={() => setEditing(true)} className={ghost}>
              <Pencil size={12} /> {t("github.edit")}
            </button>
          )}
          <button type="button" onClick={() => setTokenOpen((o) => !o)} className={ghost}>
            <KeyRound size={12} /> {t("github.token")}
          </button>
        </span>
        {editing && (
          <EditFile
            file={f}
            onClose={(saved) => {
              setEditing(false);
              if (saved) setReload((n) => n + 1);
            }}
          />
        )}
      </div>
      {(tokenOpen || needsToken(error)) && (
        <div className="mb-2">
          <TokenForm
            url={repoUrl}
            page={pageId}
            has={false}
            note={needsToken(error) ? message : undefined}
            onSaved={() => {
              setTokenOpen(false);
              setReload((n) => n + 1);
            }}
          />
        </div>
      )}
      {!needsToken(error) && (
        <div
          ref={body}
          onClickCapture={(e) => {
            // A section of this very document; its other links open on GitHub.
            const href = clickedLink(e);
            const to = href ? linkInRepo(href, f) : null;
            if (to?.path !== f.path || !to.section) return;
            e.preventDefault();
            e.stopPropagation();
            showSection(body.current, to.section);
          }}
        >
          <FileBody file={file} error={message} path={f.path} onGithub={url} lines={f.lines} />
        </div>
      )}
    </NodeViewWrapper>
  );
}

const CreateToken = () => (
  <a
    href="https://github.com/settings/personal-access-tokens/new"
    target="_blank"
    rel="noopener noreferrer"
    className="inline-flex items-center gap-1 text-xs text-neutral-500 underline-offset-2 hover:text-neutral-800 hover:underline dark:hover:text-neutral-200"
  >
    {t("github.tokenCreate")} <ExternalLink size={11} />
  </a>
);

/** Reads a block again when it failed, once its repository is given to the page (pasted from another one). */
function useSharedRetry(pageId: string | null, failed: boolean, retry: () => void) {
  useEffect(() => {
    if (!failed || !pageId) return;
    const onShared = (e: Event) => (e as CustomEvent<string>).detail === pageId && retry();
    window.addEventListener(SHARED, onShared);
    return () => window.removeEventListener(SHARED, onShared);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [failed, pageId]);
}

/** Where a person gives their access token for a repository: saved on the server for them, used again for it. */
function TokenForm({
  url,
  page,
  has,
  note,
  share,
  onSaved,
}: {
  url: string;
  page: string | null;
  has: boolean;
  note?: ReactNode;
  /** Whether the page's readers read the repository there, for someone who may change it. */
  share?: { on: boolean; onChange: () => void };
  onSaved: () => void;
}) {
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (send: () => Promise<unknown>, done: () => void) => {
    setBusy(true);
    setError(null);
    try {
      await send();
      done();
    } catch (e) {
      setError(githubError(e));
    } finally {
      setBusy(false);
    }
  };
  const save = (value: string | null) =>
    run(
      () => saveRepoToken(url, value, page),
      () => {
        setToken("");
        onSaved();
      },
    );
  return (
    <div className="rounded-lg bg-neutral-50 p-3 text-sm dark:bg-neutral-900" data-github-token>
      {note && <p className="mb-2 text-neutral-600 dark:text-neutral-300">{note}</p>}
      <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (token.trim()) void save(token.trim());
        }}
      >
        <KeyRound size={15} className="shrink-0 text-neutral-400" />
        <input
          type="password"
          autoComplete="off"
          value={token}
          onChange={(e) => setToken(e.target.value)}
          placeholder={has ? t("github.tokenReplace") : t("github.tokenPlaceholder")}
          aria-label={t("github.token")}
          className={field}
        />
        <button type="submit" disabled={busy || !token.trim()} className={primary}>
          {t("common.save")}
        </button>
        {has && (
          <button type="button" disabled={busy} onClick={() => void save(null)} className={ghost}>
            {t("github.tokenRemove")}
          </button>
        )}
      </form>
      <div className="mt-2 flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5 pl-6">
        {share ? (
          <label className="flex cursor-pointer items-center gap-1.5 text-xs text-neutral-600 dark:text-neutral-300">
            <input type="checkbox" checked={share.on} disabled={busy} onChange={(e) => void run(() => setRepoShared(page!, url, e.target.checked), share.onChange)} />
            {t("github.sharePage")}
          </label>
        ) : (
          <span />
        )}
        <CreateToken />
      </div>
      {error && <p className="mt-1 text-xs text-red-600">{error}</p>}
    </div>
  );
}

/**
 * A GitHub repository read in the page, as part of it: its name and description at the top, its files in a column
 * that stays in view, the file chosen in the page's own flow (a document as a page, code highlighted, an image), its
 * README first. Which file is shown is each reader's own: it isn't written in the page.
 */
export function GithubRepoView({ node, updateAttributes, deleteNode, editor, getPos, extension }: NodeViewProps) {
  const pageId = (extension.options as { pageId: string | null }).pageId;
  const [copied, setCopied] = useState(false);
  const [editing, setEditing] = useState(false);
  const [fileReload, setFileReload] = useState(0);
  const url = (node.attrs.url as string | null) ?? "";
  const editable = editor.isEditable;
  const [value, setValue] = useState("");
  const [newToken, setNewToken] = useState("");
  const [withToken, setWithToken] = useState(false);
  const [repo, setRepo] = useState<Repo | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [reload, setReload] = useState(0);
  const [tokenOpen, setTokenOpen] = useState(false);
  const [path, setPath] = useState<string | null>(null);
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [file, setFile] = useState<File | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const article = useRef<HTMLElement>(null);
  /** The section to show once the file a link led to is read. */
  const section = useRef("");

  useEffect(() => {
    if (!url) return;
    let live = true;
    setRepo(null);
    setError(null);
    api<Repo>(`/github/repo?${new URLSearchParams({ url, ...(pageId ? { page: pageId } : {}), ...(reload > 0 ? { fresh: "1" } : {}) })}`)
      .then((r) => {
        if (!live) return;
        setRepo(r);
        setPath((p) => (p && r.entries.some((e) => e.path === p) ? p : readmeOf(r.entries)));
      })
      .catch((e: unknown) => live && setError(e));
    return () => {
      live = false;
    };
  }, [url, reload, pageId]);

  useEffect(() => {
    if (!repo || !path) return setFile(null);
    let live = true;
    setFile(null);
    setFileError(null);
    // The folders above the file shown are open.
    setOpen((o) => {
      const next = new Set(o);
      for (let p = parentOf(path); p; p = parentOf(p)) next.add(p);
      return next;
    });
    api<File>(`/github/file?${fileQuery({ owner: repo.owner, repo: repo.repo, ref: repo.ref, path }, pageId, reload + fileReload > 0)}`)
      .then((f) => live && setFile(f))
      .catch((e: Error) => live && setFileError(githubError(e)));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [repo, path, fileReload]);

  useEffect(() => {
    if (!file || !section.current) return;
    showSection(article.current, section.current);
    section.current = "";
  }, [file]);

  /** Shows a file from its top, or from one of its sections. */
  function show(to: string, at = "") {
    if (to === path) {
      if (at) showSection(article.current, at);
      else article.current?.scrollTo({ top: 0 });
      return;
    }
    section.current = at;
    article.current?.scrollTo({ top: 0 });
    setPath(to);
  }

  /** A document's link to another file of the repository is followed here (a folder: its README), not on GitHub. */
  function followLink(e: MouseEvent) {
    const href = clickedLink(e);
    const to = href && repo ? linkInRepo(href, repo) : null;
    if (!to || !repo) return;
    const folder = !to.path || repo.entries.some((x) => x.type === "tree" && x.path === to.path);
    const target = folder ? readmeOf(repo.entries, to.path) : repo.entries.some((x) => x.path === to.path) || repo.truncated ? to.path : null;
    // Not a file of this branch: GitHub tells what became of it.
    if (!target && !folder) return;
    e.preventDefault();
    e.stopPropagation();
    if (target) return show(target, to.section);
    // A folder without a README: opened in the list of files.
    setOpen((o) => {
      const next = new Set(o);
      for (let p = to.path; p; p = parentOf(p)) next.add(p);
      return next;
    });
  }

  // Each folder's content, folders first then files, by name.
  const children = useMemo(() => {
    const by = new Map<string, Entry[]>();
    for (const e of repo?.entries ?? []) {
      const p = parentOf(e.path);
      by.set(p, [...(by.get(p) ?? []), e]);
    }
    for (const list of by.values()) list.sort((a, b) => (a.type === b.type ? nameOf(a.path).localeCompare(nameOf(b.path)) : a.type === "tree" ? -1 : 1));
    return by;
  }, [repo]);

  async function start(picked?: string) {
    const address = picked ?? value.trim();
    if (!isRepoAddress(address)) return setError(new Error(t("github.invalid")));
    setBusy(true);
    setError(null);
    try {
      // The token first: the repository is then read with it.
      if (!picked && newToken.trim()) await saveRepoToken(address, newToken.trim(), pageId);
      // Then everyone who can read the page reads it there, with the token of whoever adds it.
      await shareRepo(pageId, address);
      updateAttributes({ url: address });
      const name = address
        .replace(/^(https?:\/\/)?(www\.)?github\.com\//, "")
        .replace(/\.git$/, "")
        .split("/")
        .slice(0, 2)
        .join("/");
      editor.storage.githubRepo?.named?.(name);
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }

  useSharedRetry(pageId, !!error, () => setReload((n) => n + 1));

  const message = githubError(error);

  if (!url)
    return (
      <NodeViewWrapper className="github-repo my-3" contentEditable={false} data-github-repo="">
        <div className="rounded-lg border border-dashed border-neutral-300 p-4 dark:border-neutral-700">
          <div className="mb-2 flex items-center gap-2 font-medium">
            <FolderGit2 size={18} className="text-neutral-500" /> {t("github.title")}
          </div>
          {!editable ? (
            <p className="text-sm text-neutral-500">{t("github.help")}</p>
          ) : (
            <form
              className="space-y-2"
              onSubmit={(e) => {
                e.preventDefault();
                void start();
              }}
            >
              <p className="text-sm text-neutral-500">{t("github.help")}</p>
              <div className="flex flex-wrap gap-2">
                <input
                  autoFocus
                  value={value}
                  onChange={(e) => {
                    setValue(e.target.value);
                    setError(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Escape" && !value) deleteNode();
                  }}
                  placeholder={t("github.placeholder")}
                  aria-label={t("github.placeholder")}
                  className={field}
                />
                <button type="submit" disabled={busy} className={primary}>
                  {t("github.show")}
                </button>
              </div>
              {withToken ? (
                <div className="flex items-center gap-2">
                  <KeyRound size={15} className="shrink-0 text-neutral-400" />
                  <input
                    type="password"
                    autoComplete="off"
                    value={newToken}
                    onChange={(e) => setNewToken(e.target.value)}
                    placeholder={t("github.tokenPlaceholder")}
                    aria-label={t("github.token")}
                    className={field}
                  />
                  <CreateToken />
                </div>
              ) : (
                <button type="button" onClick={() => setWithToken(true)} className={`${ghost} -ml-2`}>
                  <Lock size={12} /> {t("github.addToken")}
                </button>
              )}
              <GithubRepos disabled={busy} onPick={(address) => void start(address)} />
            </form>
          )}
          {message && <p className="mt-2 text-sm text-red-600">{message}</p>}
        </div>
      </NodeViewWrapper>
    );

  const tree = (dir: string, depth: number): ReactNode =>
    (children.get(dir) ?? []).map((e) => {
      const folder = e.type === "tree";
      const isOpen = open.has(e.path);
      const active = e.path === path;
      return (
        <div key={e.path}>
          <button
            type="button"
            title={e.path}
            onClick={() =>
              folder
                ? setOpen((o) => {
                    const next = new Set(o);
                    if (isOpen) next.delete(e.path);
                    else next.add(e.path);
                    return next;
                  })
                : show(e.path)
            }
            style={{ paddingLeft: 4 + depth * 12 }}
            className={`flex w-full items-center gap-1.5 rounded-md py-[3px] pr-2 text-left text-[13px] ${active ? "bg-neutral-200/70 font-medium dark:bg-neutral-800" : "text-neutral-700 hover:bg-neutral-100 dark:text-neutral-300 dark:hover:bg-neutral-800/60"}`}
          >
            {folder ? (
              <ChevronRight size={12} className={`shrink-0 text-neutral-400 transition-transform ${isOpen ? "rotate-90" : ""}`} />
            ) : (
              <span className="w-3 shrink-0" />
            )}
            {folder ? (
              isOpen ? (
                <FolderOpen size={14} className="shrink-0 text-neutral-400" />
              ) : (
                <Folder size={14} className="shrink-0 text-neutral-400" />
              )
            ) : isDoc(e.path) ? (
              <FileText size={14} className="shrink-0 text-neutral-400" />
            ) : (
              <FileCode2 size={14} className="shrink-0 text-neutral-400" />
            )}
            <span className="truncate">{nameOf(e.path)}</span>
          </button>
          {folder && isOpen && tree(e.path, depth + 1)}
        </div>
      );
    });

  const onGithub = repo && path ? `${repo.url}/blob/${repo.ref}/${path}` : (repo?.url ?? url);
  const crumbs = path ? path.split("/") : [];
  return (
    <NodeViewWrapper className="github-repo my-4" contentEditable={false} data-github-repo="">
      <div>
        {/* The repository, as the top of the page's content. */}
        <div className="mb-4 flex flex-wrap items-start gap-x-3 gap-y-1 border-b border-neutral-200 pb-3 dark:border-neutral-800">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <FolderGit2 size={18} className="shrink-0 text-neutral-500" />
              <a href={repo?.url ?? undefined} target="_blank" rel="noopener noreferrer nofollow" className="truncate font-semibold hover:underline">
                {repo?.name ?? url.replace(/^https?:\/\/(www\.)?github\.com\//, "")}
              </a>
              {repo?.private && <Lock size={13} className="text-neutral-400" aria-label={t("github.private")} />}
              {repo && (
                <>
                  <span className="flex items-center gap-1 rounded-full bg-neutral-100 px-2 py-0.5 text-xs text-neutral-600 dark:bg-neutral-800 dark:text-neutral-300">
                    <GitBranch size={11} /> {repo.ref}
                  </span>
                  <span className="flex items-center gap-1 text-xs text-neutral-500">
                    <Star size={12} /> {repo.stars.toLocaleString()}
                  </span>
                </>
              )}
            </div>
            {repo?.description && <p className="mt-1 text-sm text-neutral-500">{repo.description}</p>}
          </div>
          <div className="flex items-center gap-0.5">
            <button type="button" onClick={() => setReload((n) => n + 1)} title={t("github.reload")} aria-label={t("github.reload")} className={ghost}>
              <RefreshCw size={13} />
            </button>
            <button type="button" onClick={() => setTokenOpen((o) => !o)} className={ghost} aria-expanded={tokenOpen}>
              <KeyRound size={13} />{" "}
              {repo?.ownToken
                ? t("github.tokenSet")
                : repo?.personalToken
                  ? t("github.tokenPersonal")
                  : repo?.sharedToken
                    ? t("github.tokenShared")
                    : t("github.token")}
            </button>
            {editable && (
              <button type="button" onClick={() => updateAttributes({ url: null })} className={ghost}>
                {t("github.change")}
              </button>
            )}
            <a href={onGithub} target="_blank" rel="noopener noreferrer nofollow" className={ghost} title={t("github.openOnGithub")}>
              <ExternalLink size={13} /> GitHub
            </a>
          </div>
        </div>
        {(tokenOpen || needsToken(error)) && (
          <div className="mb-4">
            <TokenForm
              url={url}
              page={pageId}
              has={!!repo?.ownToken}
              note={needsToken(error) ? message : undefined}
              // Taken back by any of the page's editors; given by one whose own token reads the repository.
              share={
                repo && pageId && editable && (repo.pageShared || repo.ownToken || repo.personalToken)
                  ? { on: repo.pageShared, onChange: () => setReload((n) => n + 1) }
                  : undefined
              }
              onSaved={() => {
                setTokenOpen(false);
                setReload((n) => n + 1);
              }}
            />
          </div>
        )}
        {error && !needsToken(error) ? (
          <p className="text-sm text-red-600">{message}</p>
        ) : error ? null : !repo ? (
          <div className="h-64 animate-pulse rounded-lg bg-neutral-100 dark:bg-neutral-900" />
        ) : (
          // The files and the file each scroll on their own, inside a height the window holds.
          <div className="flex flex-col gap-6 md:h-[min(75vh,56rem)] md:flex-row">
            <nav
              aria-label={t("github.files")}
              className="max-h-56 shrink-0 overflow-auto overscroll-contain md:max-h-none md:w-56 md:border-r md:border-neutral-200 md:pr-3 md:dark:border-neutral-800"
            >
              {tree("", 0)}
              {repo.truncated && <p className="px-2 py-1 text-xs text-neutral-500">{t("github.truncated")}</p>}
            </nav>
            <article ref={article} className="min-w-0 flex-1 overflow-auto overscroll-contain md:pr-1">
              {path && (
                <div className="mb-2 flex flex-wrap items-center gap-1 text-xs text-neutral-500">
                  {crumbs.map((c, i) => (
                    <span key={i} className="flex items-center gap-1">
                      {i > 0 && <ChevronRight size={11} />}
                      <span className={i === crumbs.length - 1 ? "font-medium text-neutral-700 dark:text-neutral-300" : ""}>{c}</span>
                    </span>
                  ))}
                  <span className="ml-auto flex items-center gap-0.5">
                    {(file?.kind === "text" || file?.kind === "markdown") && (
                      <button type="button" className={ghost} onClick={() => setEditing(true)}>
                        <Pencil size={12} /> {t("github.edit")}
                      </button>
                    )}
                    {editable && (
                      <button
                        type="button"
                        className={ghost}
                        title={t("github.insertHelp")}
                        onClick={() => {
                          // Under the repository: from there it can be dragged anywhere, or copied to another page.
                          const at = getPos();
                          if (typeof at === "number")
                            editor
                              .chain()
                              .insertContentAt(at + node.nodeSize, { type: "githubFile", attrs: { url: onGithub } })
                              .run();
                        }}
                      >
                        <CornerDownLeft size={12} /> {t("github.insert")}
                      </button>
                    )}
                    <button
                      type="button"
                      className={ghost}
                      title={t("github.copyHelp")}
                      onClick={() => {
                        void navigator.clipboard.writeText(onGithub).then(() => {
                          setCopied(true);
                          setTimeout(() => setCopied(false), 1500);
                        });
                      }}
                    >
                      <SwapLabel
                        swapped={copied}
                        idle={
                          <>
                            <Link2 size={12} />
                            {t("github.copy")}
                          </>
                        }
                        done={
                          <>
                            <Check size={12} />
                            {t("github.copied")}
                          </>
                        }
                      />
                    </button>
                  </span>
                </div>
              )}
              {!path ? (
                <p className="text-sm text-neutral-500">{repo.entries.length ? t("github.pick") : t("github.empty")}</p>
              ) : (
                <div onClickCapture={followLink}>
                  <FileBody file={file} error={fileError} path={path} onGithub={onGithub} />
                </div>
              )}
              {editing && repo && path && (
                <EditFile
                  file={{ owner: repo.owner, repo: repo.repo, ref: repo.ref, path }}
                  onClose={(saved) => {
                    setEditing(false);
                    if (saved) setFileReload((n) => n + 1);
                  }}
                />
              )}
            </article>
          </div>
        )}
      </div>
    </NodeViewWrapper>
  );
}

/**
 * A file of a repository edited in a window of its own: its text as on GitHub, saved as a commit to its branch with
 * the person's own access token. Refused if the file changed on GitHub since it was opened here.
 */
function EditFile({ file, onClose }: { file: { owner: string; repo: string; ref: string; path: string }; onClose: (saved: boolean) => void }) {
  const [source, setSource] = useState<{ text: string; sha: string } | null>(null);
  const [text, setText] = useState("");
  const [message, setMessage] = useState("");
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [tokenOpen, setTokenOpen] = useState(false);
  const [reload, setReload] = useState(0);
  useEffect(() => {
    let live = true;
    setError(null);
    api<{ text: string; sha: string }>(`/github/source?${fileQuery(file, null, false)}`)
      .then((r) => {
        if (!live) return;
        setSource(r);
        setText(r.text);
      })
      .catch((e: unknown) => live && setError(e));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reload]);
  const changed = !!source && text !== source.text;
  const close = async () => {
    if (changed && !(await ask(t("github.discard")))) return;
    onClose(false);
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && void close();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });
  async function save() {
    if (!source) return;
    setBusy(true);
    setError(null);
    try {
      await api("/github/source", {
        method: "PUT",
        body: { ...file, sha: source.sha, text, message: message.trim() || t("github.commitDefault", { path: file.path }) },
      });
      onClose(true);
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }
  const noToken =
    error instanceof ApiError && ["github_no_token", "github_read_only", "github_bad_token", "github_forbidden", "github_not_found"].includes(error.code);
  const msg = githubError(error);
  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-stretch justify-center bg-black/30 p-4 md:p-8"
      onMouseDown={(e) => e.target === e.currentTarget && void close()}
    >
      <div
        role="dialog"
        aria-label={file.path}
        className="flex w-full max-w-5xl flex-col rounded-xl border border-neutral-200 bg-white shadow-xl dark:border-neutral-800 dark:bg-neutral-900"
      >
        <div className="flex items-center gap-2 border-b border-neutral-200 px-4 py-2.5 text-sm dark:border-neutral-800">
          {isDoc(file.path) ? <FileText size={15} className="text-neutral-400" /> : <FileCode2 size={15} className="text-neutral-400" />}
          <span className="text-neutral-500">
            {file.owner}/{file.repo}
          </span>
          <ChevronRight size={12} className="text-neutral-400" />
          <span className="truncate font-medium">{file.path}</span>
          <span className="flex items-center gap-0.5 text-xs text-neutral-500">
            <GitBranch size={11} /> {file.ref}
          </span>
        </div>
        {(noToken || tokenOpen) && (
          <div className="border-b border-neutral-200 p-3 dark:border-neutral-800">
            <TokenForm
              url={`https://github.com/${file.owner}/${file.repo}`}
              page={null}
              has={false}
              note={t("github.editNeedsToken")}
              onSaved={() => {
                setTokenOpen(false);
                setReload((n) => n + 1);
              }}
            />
          </div>
        )}
        {!source && !error ? (
          <div className="m-4 flex-1 animate-pulse rounded bg-neutral-100 dark:bg-neutral-800" />
        ) : (
          <textarea
            value={text}
            onChange={(e) => setText(e.target.value)}
            disabled={!source}
            spellCheck={false}
            aria-label={file.path}
            className="min-h-0 flex-1 resize-none bg-transparent p-4 font-mono text-[13px] leading-relaxed outline-none"
            onKeyDown={(e) => {
              // Tab writes a tab, as in a code editor; Cmd/Ctrl+S saves.
              if (e.key === "Tab" && !e.shiftKey) {
                e.preventDefault();
                const el = e.currentTarget;
                const { selectionStart: a, selectionEnd: b } = el;
                setText(text.slice(0, a) + "\t" + text.slice(b));
                requestAnimationFrame(() => el.setSelectionRange(a + 1, a + 1));
              }
              if (e.key === "s" && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                if (changed && !busy) void save();
              }
            }}
          />
        )}
        <form
          className="flex flex-wrap items-center gap-2 border-t border-neutral-200 px-4 py-3 dark:border-neutral-800"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          <input
            value={message}
            onChange={(e) => setMessage(e.target.value)}
            placeholder={t("github.commitDefault", { path: file.path })}
            aria-label={t("github.commitMessage")}
            className={field}
          />
          <button type="button" onClick={() => void close()} className={ghost}>
            {t("common.cancel")}
          </button>
          <button type="submit" disabled={!changed || busy} className={primary}>
            {busy ? t("github.pushing") : t("github.push", { ref: file.ref })}
          </button>
          {msg && !noToken && <p className="w-full text-xs text-red-600">{msg}</p>}
        </form>
      </div>
    </div>,
    document.body,
  );
}
