import { useEffect, useMemo, useState, type FormEvent } from "react";
import { NodeViewWrapper, type NodeViewProps } from "@tiptap/react";
import type { JSONContent } from "@tiptap/core";
import { ChevronRight, ExternalLink, FileCode2, FileText, Folder, FolderGit2, FolderOpen, GitBranch, RefreshCw, Star } from "lucide-react";
import { t } from "@nootion/shared";
import { api } from "../lib/api";
import { RichText } from "../plugins/RichText";
import { resolveLanguage } from "./codeLanguages";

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
  ref: string;
  truncated: boolean;
  entries: Entry[];
}
type File =
  { kind: "markdown"; content: JSONContent[] } | { kind: "text"; text: string } | { kind: "image"; url: string } | { kind: "binary" | "large"; size: number };

/** Whether a string is a GitHub repository's address ("github.com/owner/repo", "owner/repo"…). */
export const isRepoAddress = (v: string) =>
  /^(?:https?:\/\/)?(?:www\.)?github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+/.test(v.trim()) || /^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/.test(v.trim());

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
/** The README shown first: the one at the top of the repository. */
const readmeOf = (entries: Entry[]) =>
  entries.find((e) => e.type === "blob" && !e.path.includes("/") && /^readme(\.(md|markdown|txt|rst))?$/i.test(e.path))?.path ?? null;

/**
 * A GitHub repository read in the page: its files on the left, the one chosen on the right (a document as a page, code
 * highlighted, an image), its README first. Which file is shown is each reader's own: it isn't written in the page.
 */
export function GithubRepoView({ node, updateAttributes, deleteNode, editor, selected }: NodeViewProps) {
  const url = (node.attrs.url as string | null) ?? "";
  const editable = editor.isEditable;
  const [value, setValue] = useState("");
  const [repo, setRepo] = useState<Repo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const [path, setPath] = useState<string | null>(null);
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [file, setFile] = useState<File | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);

  useEffect(() => {
    if (!url) return;
    let live = true;
    setRepo(null);
    setError(null);
    api<Repo>(`/github/repo?url=${encodeURIComponent(url)}`)
      .then((r) => {
        if (!live) return;
        setRepo(r);
        setPath((p) => (p && r.entries.some((e) => e.path === p) ? p : readmeOf(r.entries)));
      })
      .catch((e: Error) => live && setError(e.message));
    return () => {
      live = false;
    };
  }, [url, reload]);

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
    const q = new URLSearchParams({ owner: repo.owner, repo: repo.repo, ref: repo.ref, path });
    api<File>(`/github/file?${q}`)
      .then((f) => live && setFile(f))
      .catch((e: Error) => live && setFileError(e.message));
    return () => {
      live = false;
    };
  }, [repo, path]);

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

  function submit(e: FormEvent) {
    e.preventDefault();
    if (!isRepoAddress(value)) return setError(t("github.invalid"));
    setError(null);
    updateAttributes({ url: value.trim() });
  }

  const frame = `overflow-hidden rounded-lg border border-neutral-200 dark:border-neutral-800 ${selected ? "ring-2 ring-blue-400" : ""}`;

  if (!url)
    return (
      <NodeViewWrapper className="github-repo my-2" contentEditable={false} data-github-repo="">
        <div className={`${frame} bg-neutral-50 p-3 dark:bg-neutral-900`}>
          {!editable ? (
            <span className="flex items-center gap-2 text-sm text-neutral-500">
              <FolderGit2 size={16} /> {t("github.title")}
            </span>
          ) : (
            <form onSubmit={submit} className="flex flex-wrap items-center gap-2">
              <FolderGit2 size={16} className="shrink-0 text-neutral-500" />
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
                className="min-w-0 flex-1 rounded-md border border-neutral-300 bg-white px-2 py-1.5 text-sm outline-none focus:border-neutral-500 dark:border-neutral-700 dark:bg-neutral-800"
              />
              <button type="submit" className="rounded-md bg-blue-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-blue-700">
                {t("github.show")}
              </button>
              <p className="w-full text-xs text-neutral-500">{t("github.help")}</p>
            </form>
          )}
          {error && <p className="mt-2 text-sm text-red-600">{error}</p>}
        </div>
      </NodeViewWrapper>
    );

  const tree = (dir: string, depth: number): React.ReactNode =>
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
                : setPath(e.path)
            }
            style={{ paddingLeft: 6 + depth * 12 }}
            className={`flex w-full items-center gap-1.5 rounded py-1 pr-2 text-left text-[13px] ${active ? "bg-blue-50 font-medium text-blue-700 dark:bg-blue-950/50 dark:text-blue-300" : "hover:bg-neutral-100 dark:hover:bg-neutral-800"}`}
          >
            {folder ? (
              <ChevronRight size={12} className={`shrink-0 text-neutral-400 transition-transform ${isOpen ? "rotate-90" : ""}`} />
            ) : (
              <span className="w-3 shrink-0" />
            )}
            {folder ? (
              isOpen ? (
                <FolderOpen size={14} className="shrink-0 text-sky-500" />
              ) : (
                <Folder size={14} className="shrink-0 text-sky-500" />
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
  return (
    <NodeViewWrapper className="github-repo my-3" contentEditable={false} data-github-repo="">
      <div className={frame}>
        <div className="flex items-center gap-2 border-b border-neutral-200 bg-neutral-50 px-3 py-2 dark:border-neutral-800 dark:bg-neutral-900">
          <FolderGit2 size={16} className="shrink-0 text-neutral-500" />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 text-sm">
              <span className="truncate font-semibold">{repo?.name ?? url.replace(/^https?:\/\/(www\.)?github\.com\//, "")}</span>
              {repo && (
                <>
                  <span className="flex shrink-0 items-center gap-1 rounded-full border border-neutral-200 px-1.5 text-xs text-neutral-500 dark:border-neutral-700">
                    <GitBranch size={11} /> {repo.ref}
                  </span>
                  <span className="flex shrink-0 items-center gap-0.5 text-xs text-neutral-500">
                    <Star size={11} /> {repo.stars.toLocaleString()}
                  </span>
                </>
              )}
            </div>
            {repo?.description && <div className="truncate text-xs text-neutral-500">{repo.description}</div>}
          </div>
          <button
            type="button"
            onClick={() => setReload((n) => n + 1)}
            title={t("github.reload")}
            aria-label={t("github.reload")}
            className="rounded p-1 text-neutral-500 hover:bg-neutral-200 dark:hover:bg-neutral-800"
          >
            <RefreshCw size={14} />
          </button>
          {editable && (
            <button
              type="button"
              onClick={() => updateAttributes({ url: null })}
              className="rounded px-1.5 py-1 text-xs text-neutral-500 hover:bg-neutral-200 dark:hover:bg-neutral-800"
            >
              {t("github.change")}
            </button>
          )}
          <a
            href={onGithub}
            target="_blank"
            rel="noopener noreferrer nofollow"
            title={t("github.openOnGithub")}
            aria-label={t("github.openOnGithub")}
            className="rounded p-1 text-neutral-500 hover:bg-neutral-200 dark:hover:bg-neutral-800"
          >
            <ExternalLink size={14} />
          </a>
        </div>
        {error ? (
          <p className="p-3 text-sm text-red-600">{error}</p>
        ) : !repo ? (
          <div className="h-[560px] animate-pulse bg-neutral-100 dark:bg-neutral-900" />
        ) : (
          <div className="flex h-[min(640px,75vh)] flex-col sm:flex-row">
            <nav
              aria-label={t("github.files")}
              className="max-h-48 shrink-0 overflow-auto border-b border-neutral-200 p-1 sm:max-h-none sm:w-60 sm:border-r sm:border-b-0 dark:border-neutral-800"
            >
              {tree("", 0)}
              {repo.truncated && <p className="px-2 py-1 text-xs text-neutral-500">{t("github.truncated")}</p>}
            </nav>
            <div className="min-w-0 flex-1 overflow-auto">
              {path && (
                <div className="sticky top-0 z-10 border-b border-neutral-200 bg-white/90 px-4 py-1.5 text-xs text-neutral-500 backdrop-blur dark:border-neutral-800 dark:bg-neutral-950/90">
                  {path}
                </div>
              )}
              <div className="px-5 py-3">
                {!path ? (
                  <p className="text-sm text-neutral-500">{t("github.pick")}</p>
                ) : fileError ? (
                  <p className="text-sm text-red-600">{fileError}</p>
                ) : !file ? (
                  <div className="h-40 animate-pulse rounded bg-neutral-100 dark:bg-neutral-900" />
                ) : file.kind === "markdown" ? (
                  <RichText content={file.content} />
                ) : file.kind === "text" ? (
                  <RichText
                    content={[{ type: "codeBlock", attrs: { language: languageOf(path) }, content: file.text ? [{ type: "text", text: file.text }] : [] }]}
                  />
                ) : file.kind === "image" ? (
                  <img src={file.url} alt={nameOf(path)} className="max-w-full" />
                ) : (
                  <p className="text-sm text-neutral-500">
                    {file.kind === "large" ? t("github.large", { size: size(file.size) }) : t("github.binary")}{" "}
                    <a href={onGithub} target="_blank" rel="noopener noreferrer nofollow" className="text-blue-600 underline">
                      {t("github.openOnGithub")}
                    </a>
                  </p>
                )}
              </div>
            </div>
          </div>
        )}
      </div>
    </NodeViewWrapper>
  );
}
