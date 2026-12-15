import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, ExternalLink, RefreshCw } from "lucide-react";
import { intlLocale, t, type SourceUpdate, type UpdateStatus } from "@nootion/shared";
import { api } from "../lib/api";
import { Button } from "./ui";
import { ask, tell } from "../lib/confirm";

const key = ["admin", "update"];

/** Whether a newer Nootion is out (administrators only; null for others). */
export function useUpdateStatus(admin: boolean) {
  return useQuery({
    queryKey: key,
    queryFn: () => api<UpdateStatus>("/admin/update"),
    enabled: admin,
    staleTime: 3600_000,
  });
}

/** The running version, for everyone. */
const useHealth = () =>
  useQuery({
    queryKey: ["health"],
    queryFn: () => api<{ version: string; desktop?: boolean }>("/health"),
    staleTime: Infinity,
  });

export function useVersion(): string | null {
  return useHealth().data?.version ?? null;
}

/** Whether this is the desktop app's own Nootion, on the computer. */
export function useIsDesktopLocal(): boolean {
  return useHealth().data?.desktop === true;
}

/** "Update available" warning at the top of the administration page, which can be hidden for that version. */
export function UpdateBanner() {
  const status = useUpdateStatus(true).data;
  const qc = useQueryClient();
  if (!status?.available || status.dismissed || !status.latest) return null;
  const { latest } = status;
  // A fork's build ("5.0.0-fork.4") is updated from its own branch, once upstream is merged into it.
  const fork = /-fork\./.test(status.current);
  const dismiss = async () =>
    qc.setQueryData(
      key,
      await api<UpdateStatus>("/admin/update/dismiss", {
        method: "POST",
        body: { version: latest.version },
      }),
    );
  return (
    <div
      className="flex flex-wrap items-start gap-3 rounded-lg border border-amber-300 bg-amber-50 p-4 text-sm dark:border-amber-800 dark:bg-amber-950/60"
      data-update-banner
      role="status"
    >
      <AlertTriangle size={18} className="mt-0.5 shrink-0 text-amber-600 dark:text-amber-400" />
      <div className="min-w-0 flex-1">
        <p className="font-medium">{t(fork ? "update.upstreamAvailable" : "update.available", { version: latest.version })}</p>
        <p className="mt-0.5 text-neutral-600 dark:text-neutral-300">
          {fork ? t("update.upstreamHint", { current: status.current }) : t("update.current", { version: status.current })}
        </p>
        <p className="mt-2 flex flex-wrap gap-x-4 gap-y-1">
          {latest.url && (
            <a href={latest.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-amber-800 underline dark:text-amber-300">
              {t("update.whatsNew")} <ExternalLink size={12} />
            </a>
          )}
          {!fork && (
            <a
              href="https://github.com/btronquo/Nootion/blob/main/docs/DEPLOYMENT.md#updating"
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 text-amber-800 underline dark:text-amber-300"
            >
              {t("update.how")} <ExternalLink size={12} />
            </a>
          )}
        </p>
      </div>
      <Button variant="ghost" onClick={() => void dismiss()} data-update-dismiss>
        {t("update.dismiss")}
      </Button>
    </div>
  );
}

/** The version line at the bottom of the administration page, with "Check now". */
export function VersionLine() {
  const status = useUpdateStatus(true);
  const version = useVersion();
  const qc = useQueryClient();
  const [checking, setChecking] = useState(false);
  const s = status.data;
  const check = async () => {
    setChecking(true);
    try {
      qc.setQueryData(
        key,
        await api<UpdateStatus>("/admin/update/check", {
          method: "POST",
          body: {},
        }),
      );
    } finally {
      setChecking(false);
    }
  };
  const when = s?.checkedAt
    ? new Intl.DateTimeFormat(intlLocale(), {
        dateStyle: "medium",
        timeStyle: "short",
      }).format(new Date(s.checkedAt))
    : null;
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-neutral-500" data-version-line>
      <span>{t("admin.version", { version: s?.current ?? version ?? "…" })}</span>
      {s?.checking && (
        <>
          <span>
            {s.available && s.latest ? (
              <a href={s.latest.url} target="_blank" rel="noreferrer" className="text-amber-700 underline dark:text-amber-400">
                {t("update.available", { version: s.latest.version })}
              </a>
            ) : s.latest ? (
              t("update.upToDate")
            ) : null}
            {when && <> · {t("update.checkedAt", { date: when })}</>}
          </span>
          <button type="button" onClick={() => void check()} disabled={checking} className="inline-flex items-center gap-1 hover:underline">
            <RefreshCw size={11} className={checking ? "animate-spin" : ""} /> {t("update.checkNow")}
          </button>
          {s.dismissed && (
            <button
              type="button"
              className="hover:underline"
              onClick={() =>
                void api<UpdateStatus>("/admin/update/dismiss", {
                  method: "POST",
                  body: { version: null },
                }).then((d) => qc.setQueryData(key, d))
              }
            >
              {t("update.showAgain")}
            </button>
          )}
        </>
      )}
      {s && !s.checking && <span>{t("update.off")}</span>}
    </div>
  );
}

const sourceKey = ["admin", "update", "source"];

/**
 * "Update now", when the server runs from a git checkout and its branch has new commits: pull, install, build, restart.
 * Follows the update while it runs, and reloads the page once the server is back.
 */
export function SourceUpdateCard() {
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const query = useQuery({
    queryKey: sourceKey,
    queryFn: () => api<{ source: SourceUpdate | null }>("/admin/update/source"),
    refetchInterval: (q) => (q.state.data?.source?.state === "running" ? 2000 : q.state.data?.source?.state === "restarting" ? false : 600_000),
  });
  const s = query.data?.source;
  // Restarting: waits for the server to answer again, then loads the new version.
  useEffect(() => {
    if (s?.state !== "restarting") return;
    const timer = setInterval(() => {
      void fetch("/api/health")
        .then((r) => r.ok && location.reload())
        .catch(() => undefined);
    }, 3000);
    return () => clearInterval(timer);
  }, [s?.state]);
  // Shown whenever the server runs from a git checkout, up to date or not, so that one can check at once.
  if (!s) return null;
  const check = async () => {
    setBusy(true);
    try {
      qc.setQueryData(sourceKey, await api<{ source: SourceUpdate | null }>("/admin/update/source/check", { method: "POST", body: {} }));
    } catch (e) {
      tell(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const run = async () => {
    if (!(await ask(t("update.sourceConfirm", { branch: s.branch })))) return;
    setBusy(true);
    try {
      qc.setQueryData(sourceKey, await api<{ source: SourceUpdate | null }>("/admin/update/source/run", { method: "POST", body: {} }));
    } catch (e) {
      tell(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="mb-4 rounded-lg border border-neutral-200 p-4 text-sm dark:border-neutral-700" data-source-update role="status">
      <div className="flex flex-wrap items-start gap-3">
        <div className="min-w-0 flex-1">
          <p className="font-medium">
            {t("update.sourceTitle", { branch: s.branch })}
            {s.behind > 0 && <> · {t("update.sourceBehind", { count: s.behind })}</>}
          </p>
          {s.commits.length > 0 && s.state === "idle" && (
            <ul className="mt-1 list-disc pl-5 text-neutral-600 dark:text-neutral-300">
              {s.commits.slice(0, 8).map((c) => (
                <li key={c.hash}>{c.subject}</li>
              ))}
            </ul>
          )}
          {s.behind === 0 && s.state === "idle" && !s.fetchError && (
            <p className="mt-1 text-neutral-600 dark:text-neutral-400" data-source-up-to-date>
              {t("update.sourceUpToDate", { branch: s.branch, commit: s.commit })}
            </p>
          )}
          {s.state === "running" && <p className="mt-1">{t("update.sourceRunning")}</p>}
          {s.state === "restarting" && <p className="mt-1">{t("update.sourceRestarting")}</p>}
          {s.state === "failed" && s.error && <p className="mt-1 text-red-600 dark:text-red-400">{t("update.sourceFailed", { error: s.error })}</p>}
          {s.fetchError && <p className="mt-1 text-amber-700 dark:text-amber-400">{t("update.sourceFetchFailed", { error: s.fetchError })}</p>}
          {s.dirty && s.behind > 0 && <p className="mt-1 text-amber-700 dark:text-amber-400">{t("update.sourceDirty")}</p>}
          {s.behind > 0 && s.state !== "running" && s.state !== "restarting" && <p className="mt-1 text-xs text-neutral-500">{t("update.sourceHelp")}</p>}
        </div>
        {(s.state === "idle" || s.state === "failed") && (
          <Button variant="ghost" className="border border-neutral-300 dark:border-neutral-700" onClick={() => void check()} disabled={busy} data-source-check>
            {t("update.checkNow")}
          </Button>
        )}
        {s.behind > 0 && !s.dirty && (s.state === "idle" || s.state === "failed") && (
          <Button onClick={() => void run()} disabled={busy} data-source-update-run>
            {t("update.sourceNow")}
          </Button>
        )}
      </div>
      {s.log.length > 0 && (
        <details className="mt-2" open={s.state === "running"}>
          <summary className="cursor-pointer text-xs text-neutral-500">{t("update.sourceLog")}</summary>
          <pre className="mt-1 max-h-64 overflow-auto rounded bg-neutral-100 p-2 text-xs dark:bg-neutral-900">{s.log.join("\n")}</pre>
        </details>
      )}
    </div>
  );
}
