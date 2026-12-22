import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { FolderGit2, KeyRound } from "lucide-react";
import { t } from "@nootion/shared";
import { api } from "../lib/api";
import { ask } from "../lib/confirm";
import { Button } from "./ui";
import { githubError } from "../editor/githubErrors";
import { GithubRepos, githubReposKey } from "./GithubRepos";

interface TokenCheck {
  repo: string | null;
  login: string | null;
  repos: number;
  private: number;
  problem: "unreadable" | "refused" | "scope" | "no_private" | "no_contents" | null;
}
interface Tokens {
  all: boolean;
  repos: string[];
}

/** What each saved token opens, as GitHub says it now, and what to change when private repositories stay closed. */
function TokenChecks() {
  const checks = useQuery({
    queryKey: [...githubReposKey, "check"],
    queryFn: async () => (await api<{ checks: TokenCheck[] }>("/github/tokens/check")).checks,
    retry: false,
  });
  if (checks.error) return <p className="text-red-600">{githubError(checks.error)}</p>;
  return (
    <ul className="space-y-1" data-github-checks>
      {checks.data?.map((c) => (
        <li key={c.repo ?? "*"} className={c.problem ? "text-amber-700 dark:text-amber-400" : "text-green-700 dark:text-green-400"}>
          <span className="font-medium">{c.repo ?? t("githubTokens.all")}</span>
          {c.login && ` · ${t("githubTokens.check.seen", { login: c.login, repos: c.repos, private: c.private })}`}
          {c.problem && ` · ${t(`githubTokens.check.${c.problem}`)}`}
        </li>
      ))}
    </ul>
  );
}

/**
 * A person's GitHub access tokens: one for every repository they read in pages (a repository it can't open asks for
 * its own there), and those given for one repository, to remove.
 */
export function GithubTokens() {
  const qc = useQueryClient();
  const [tokens, setTokens] = useState<Tokens | null>(null);
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api<Tokens>("/github/tokens").then(setTokens, (e: Error) => setError(githubError(e)));
  }, []);
  const saveAll = async (token: string | null) => {
    setBusy(true);
    setError(null);
    try {
      setTokens(await api<Tokens>("/github/tokens/all", { method: "PUT", body: { token } }));
      setValue("");
      void qc.resetQueries({ queryKey: githubReposKey });
    } catch (e) {
      setError(githubError(e));
    } finally {
      setBusy(false);
    }
  };
  const removeRepo = async (repo: string) => {
    if (!(await ask(t("githubTokens.removeConfirm", { repo })))) return;
    try {
      await api("/github/token", { method: "PUT", body: { url: repo, token: null } });
      setTokens((s) => s && { ...s, repos: s.repos.filter((r) => r !== repo) });
      void qc.resetQueries({ queryKey: githubReposKey });
    } catch (e) {
      setError(githubError(e));
    }
  };
  return (
    <div className="space-y-4 text-sm">
      <p className="text-neutral-500">{t("githubTokens.help")}</p>
      <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (value.trim()) void saveAll(value.trim());
        }}
      >
        <KeyRound size={15} className="shrink-0 text-neutral-400" />
        <input
          type="password"
          autoComplete="off"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          placeholder={tokens?.all ? t("githubTokens.replace") : t("githubTokens.placeholder")}
          aria-label={t("githubTokens.all")}
          className="min-w-0 flex-1 rounded-md border border-neutral-300 bg-white px-2.5 py-1.5 outline-none focus:border-blue-500 dark:border-neutral-700 dark:bg-neutral-900"
        />
        <Button type="submit" disabled={busy || !value.trim()}>
          {t("common.save")}
        </Button>
        {tokens?.all && (
          <Button type="button" variant="danger" disabled={busy} onClick={() => void saveAll(null)}>
            {t("github.tokenRemove")}
          </Button>
        )}
      </form>
      <p className="text-xs text-neutral-500">
        {tokens?.all ? t("githubTokens.allSet") : t("githubTokens.allNone")}{" "}
        <a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noopener noreferrer" className="underline">
          {t("github.tokenCreate")}
        </a>
      </p>
      {!!tokens?.repos.length && (
        <div>
          <h3 className="mb-1.5 font-medium">{t("githubTokens.repos")}</h3>
          <ul className="divide-y divide-neutral-200 rounded-md border border-neutral-200 dark:divide-neutral-800 dark:border-neutral-800">
            {tokens.repos.map((repo) => (
              <li key={repo} className="flex items-center gap-2 px-3 py-2">
                <FolderGit2 size={14} className="shrink-0 text-neutral-400" />
                <span className="min-w-0 flex-1 truncate">{repo}</span>
                <Button type="button" variant="danger" onClick={() => void removeRepo(repo)}>
                  {t("githubTokens.remove")}
                </Button>
              </li>
            ))}
          </ul>
        </div>
      )}
      <TokenChecks />
      <GithubRepos />
      {error && <p className="text-red-600">{error}</p>}
    </div>
  );
}
