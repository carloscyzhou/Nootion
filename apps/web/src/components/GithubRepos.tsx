import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ExternalLink, FolderGit2, Lock, RefreshCw } from "lucide-react";
import { t } from "@nootion/shared";
import { api } from "../lib/api";
import { githubError } from "../editor/githubErrors";

interface ReachableRepo {
  name: string;
  description: string | null;
  private: boolean;
  url: string;
}
interface Answer {
  token: boolean;
  repos: ReachableRepo[];
}
export const githubReposKey = ["github", "repos"];

/**
 * The repositories the person's access tokens reach, private ones included: to choose one (`onPick`), or to see what
 * the tokens open. Nothing without a token. Not a <ul>: it is shown in pages too, whose lists have bullets.
 */
export function GithubRepos({ onPick, disabled }: { onPick?: (url: string) => void; disabled?: boolean }) {
  const qc = useQueryClient();
  const [filter, setFilter] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<unknown>(null);
  const list = useQuery({ queryKey: githubReposKey, queryFn: () => api<Answer>("/github/repos"), retry: false });
  const refresh = async () => {
    setBusy(true);
    setFailed(null);
    try {
      qc.setQueryData(githubReposKey, await api<Answer>("/github/repos?fresh=1"));
    } catch (e) {
      setFailed(e);
    } finally {
      setBusy(false);
    }
  };
  const error = failed ?? list.error;
  if (!error && !list.data?.token) return null;
  const q = filter.trim().toLowerCase();
  const repos = (list.data?.repos ?? []).filter((r) => !q || `${r.name} ${r.description ?? ""}`.toLowerCase().includes(q));
  const row = "flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-neutral-50 disabled:opacity-50 dark:hover:bg-neutral-800";
  const content = (r: ReachableRepo) => (
    <>
      <FolderGit2 size={14} className="shrink-0 text-neutral-400" />
      <span className="shrink-0">{r.name}</span>
      {r.private && <Lock size={12} className="shrink-0 text-neutral-400" aria-label={t("github.private")} />}
      <span className="min-w-0 flex-1 truncate text-xs text-neutral-500">{r.description}</span>
    </>
  );
  return (
    <div className="text-sm" data-github-repos>
      <div className="mb-1.5 flex items-center gap-2">
        <span className="font-medium">{t("github.mine")}</span>
        <button
          type="button"
          onClick={() => void refresh()}
          disabled={busy}
          title={t("github.reload")}
          aria-label={t("github.reload")}
          className="rounded p-1 text-neutral-500 hover:bg-neutral-100 disabled:opacity-50 dark:hover:bg-neutral-800"
        >
          <RefreshCw size={12} className={busy ? "animate-spin" : ""} />
        </button>
        {(list.data?.repos.length ?? 0) > 8 && (
          <input
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && e.preventDefault()}
            placeholder={t("github.filter")}
            aria-label={t("github.filter")}
            className="ml-auto w-48 min-w-0 rounded-md border border-neutral-300 bg-white px-2 py-1 text-xs outline-none focus:border-blue-500 dark:border-neutral-700 dark:bg-neutral-900"
          />
        )}
      </div>
      {error ? (
        <p className="text-red-600">{githubError(error)}</p>
      ) : !repos.length ? (
        <p className="text-neutral-500">{t("github.mineNone")}</p>
      ) : (
        <div
          role="list"
          className="max-h-64 divide-y divide-neutral-200 overflow-auto rounded-md border border-neutral-200 dark:divide-neutral-800 dark:border-neutral-800"
        >
          {repos.map((r) => (
            <div role="listitem" key={r.name}>
              {onPick ? (
                <button type="button" disabled={disabled} onClick={() => onPick(r.url)} className={row}>
                  {content(r)}
                </button>
              ) : (
                <a href={r.url} target="_blank" rel="noopener noreferrer nofollow" className={row}>
                  {content(r)}
                  <ExternalLink size={12} className="shrink-0 text-neutral-400" />
                </a>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
