import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check } from "lucide-react";
import { t } from "@nootion/shared";
import { api } from "../lib/api";
import { Button, ErrorText } from "../components/ui";

interface Settings {
  proxy: { url: string; username: string; hasPassword: boolean } | null;
  serverToken: boolean;
}
const key = ["admin", "github"];
const input =
  "min-w-0 flex-1 rounded-md border border-neutral-300 bg-white px-3 py-2 text-sm outline-none focus:border-blue-500 dark:border-neutral-700 dark:bg-neutral-900";

/** The proxy the server reaches GitHub through (HTTP or SOCKS5, with a user name and a password), for GitHub repository pages. */
export function GithubAdmin() {
  const qc = useQueryClient();
  const settings = useQuery({ queryKey: key, queryFn: async () => (await api<{ settings: Settings }>("/github/settings")).settings });
  const [url, setUrl] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<unknown>(null);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const s = settings.data;
  useEffect(() => {
    setUrl(s?.proxy?.url ?? "");
    setUsername(s?.proxy?.username ?? "");
  }, [s]);
  if (!s) return null;

  async function save(proxy: { url: string; username: string; password?: string | null } | null) {
    setError(null);
    setNote(null);
    try {
      const res = await api<{ settings: Settings }>("/github/settings", { method: "PUT", body: { proxy } });
      qc.setQueryData(key, res.settings);
      setPassword("");
      setNote({ ok: true, text: t("githubAdmin.saved") });
    } catch (e) {
      setError(e);
    }
  }
  async function test() {
    setError(null);
    setNote(null);
    const r = await api<{ ok: boolean; status?: number; error?: string }>("/github/settings/test", { method: "POST" });
    setNote({ ok: r.ok, text: r.ok ? t("githubAdmin.reachable") : t("githubAdmin.unreachable", { error: r.error ?? `HTTP ${r.status}` }) });
  }

  return (
    <section data-github-admin>
      <h2 className="mb-1 text-lg font-semibold">{t("githubAdmin.title")}</h2>
      <p className="mb-4 text-sm text-neutral-500">{t("githubAdmin.help")}</p>
      <form
        className="space-y-2 text-sm"
        onSubmit={(e) => {
          e.preventDefault();
          void save(url.trim() ? { url: url.trim(), username: username.trim(), ...(password ? { password } : {}) } : null);
        }}
      >
        <label className="block">
          <span className="mb-1 block font-medium">{t("githubAdmin.proxy")}</span>
          <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="socks5://127.0.0.1:1080" className={`${input} w-full`} />
        </label>
        <div className="flex flex-wrap gap-2">
          <input
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            autoComplete="off"
            placeholder={t("githubAdmin.username")}
            aria-label={t("githubAdmin.username")}
            className={input}
          />
          <input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete="new-password"
            placeholder={s.proxy?.hasPassword ? t("githubAdmin.passwordKeep") : t("githubAdmin.password")}
            aria-label={t("githubAdmin.password")}
            className={input}
          />
        </div>
        <p className="text-xs text-neutral-500">{t("githubAdmin.proxyHelp")}</p>
        <div className="flex flex-wrap gap-2">
          <Button type="submit">{t("common.save")}</Button>
          <Button type="button" variant="ghost" onClick={() => void test()}>
            {t("githubAdmin.test")}
          </Button>
          {s.proxy?.hasPassword && (
            <Button type="button" variant="ghost" onClick={() => void save({ url: s.proxy!.url, username: s.proxy!.username, password: null })}>
              {t("githubAdmin.removePassword")}
            </Button>
          )}
        </div>
      </form>
      <p className="mt-3 text-xs text-neutral-500">{s.serverToken ? t("githubAdmin.serverToken") : t("githubAdmin.noServerToken")}</p>
      {note && (
        <p className={`mt-3 flex items-center gap-1 text-sm ${note.ok ? "text-green-600" : "text-red-600"}`}>
          {note.ok && <Check size={14} />} {note.text}
        </p>
      )}
      <ErrorText error={error} />
    </section>
  );
}
