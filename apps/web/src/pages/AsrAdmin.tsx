import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Loader2, Mic } from "lucide-react";
import {
  DASHSCOPE_ASR_MODELS,
  DEFAULT_ASR_MODEL,
  DEFAULT_ASR_PROVIDER,
  t,
  type AsrModel,
  type AsrProvider,
  type AsrSettings,
  type AsrSettingsInput,
  type AsrTestResult,
} from "@nootion/shared";
import { api } from "../lib/api";

const ADMIN_KEY = ["admin", "asr"];
const STATUS_KEY = ["asr", "status"];

const CONTROL =
  "h-9 w-full min-w-0 rounded-lg border border-line bg-card px-3 text-sm text-ink outline-none transition-colors focus:border-accent focus-visible:ring-2 focus-visible:ring-accent/30";
const BTN_PRIMARY =
  "inline-flex h-9 shrink-0 items-center justify-center gap-1.5 rounded-lg bg-accent px-3.5 text-sm font-medium whitespace-nowrap text-white transition-colors outline-none hover:bg-accent-hover focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-50";
const BTN_SECONDARY =
  "inline-flex h-9 shrink-0 items-center justify-center gap-1.5 rounded-lg border border-line bg-card px-3 text-sm font-medium whitespace-nowrap text-ink transition-colors outline-none hover:bg-fill focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-50";
const BTN_GHOST =
  "inline-flex h-9 shrink-0 items-center justify-center gap-1.5 rounded-lg px-2.5 text-sm font-medium whitespace-nowrap text-dim transition-colors outline-none hover:bg-fill hover:text-ink focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-50";

/** Speech recognition settings (Alibaba Cloud Bailian DashScope): API key, model, toggle, and connectivity test. */
export function AsrAdmin() {
  const qc = useQueryClient();
  const query = useQuery({
    queryKey: ADMIN_KEY,
    queryFn: async () => (await api<{ settings: AsrSettings }>("/admin/asr")).settings,
  });
  const s = query.data;

  const [enabled, setEnabled] = useState(false);
  const [provider, setProvider] = useState<AsrProvider>(DEFAULT_ASR_PROVIDER);
  const [model, setModel] = useState<AsrModel>(DEFAULT_ASR_MODEL);
  const [apiKey, setApiKey] = useState("");
  const [busy, setBusy] = useState<"save" | "test" | "remove" | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!s) return;
    setEnabled(s.enabled);
    setProvider(s.provider);
    setModel(s.model);
  }, [s]);

  async function save(patch: Partial<AsrSettingsInput>, action: "save" | "remove" = "save") {
    setBusy(action);
    setError(null);
    setNotice(null);
    try {
      const body: AsrSettingsInput = {
        enabled: patch.enabled ?? enabled,
        provider: patch.provider ?? provider,
        model: patch.model ?? model,
        ...(patch.apiKey !== undefined ? { apiKey: patch.apiKey } : apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
      };
      const res = await api<{ settings: AsrSettings }>("/admin/asr", { method: "PUT", body });
      qc.setQueryData(ADMIN_KEY, res.settings);
      await qc.invalidateQueries({ queryKey: STATUS_KEY });
      if (action === "save") setApiKey("");
      setNotice(action === "remove" ? t("asrAdmin.keyRemoved") : t("asrAdmin.saved"));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }

  async function runTest() {
    setBusy("test");
    setError(null);
    setNotice(null);
    try {
      const res = await api<AsrTestResult>("/admin/asr/test", {
        method: "POST",
        body: {
          provider,
          model,
          ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
        },
      });
      setNotice(t("asrAdmin.testOk", { ms: res.latencyMs, model: res.model }));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }

  if (query.isPending && !s) {
    return (
      <section data-asr-admin className="space-y-4">
        <div className="h-6 w-40 rounded-md bg-fill" />
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="h-14 rounded-lg bg-fill" />
          <div className="h-14 rounded-lg bg-fill" />
        </div>
        <div className="h-14 rounded-lg bg-fill" />
      </section>
    );
  }

  if (query.isError && !s) {
    return (
      <section data-asr-admin className="space-y-3">
        <h2 className="text-lg font-semibold text-ink">{t("asrAdmin.title")}</h2>
        <p role="alert" className="text-sm text-bad">
          {query.error instanceof Error ? query.error.message : t("asrAdmin.loadFailed")}
        </p>
        <button type="button" className={BTN_SECONDARY} onClick={() => void query.refetch()}>
          {t("connectors.retry")}
        </button>
      </section>
    );
  }

  if (!s) return null;
  const active = s.enabled && s.hasKey;

  return (
    <section data-asr-admin className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <Mic size={16} className="shrink-0 text-dim" aria-hidden />
            <h2 className="truncate text-lg font-semibold text-ink">{t("asrAdmin.title")}</h2>
            <span
              className={`inline-flex h-5 shrink-0 items-center gap-1 rounded-full px-2 text-xs font-medium whitespace-nowrap ${
                active ? "bg-fill text-good" : "bg-fill text-dim"
              }`}
              data-asr-status={active ? "active" : "inactive"}
            >
              {active && <Check size={12} aria-hidden />}
              {active ? t("asrAdmin.statusActive") : s.hasKey ? t("asrAdmin.statusDisabled") : t("asrAdmin.statusUnconfigured")}
            </span>
          </div>
          <p className="mt-1 text-sm text-dim">{t("asrAdmin.help")}</p>
        </div>

        <label className="inline-flex h-9 shrink-0 cursor-pointer items-center gap-2 rounded-lg border border-line bg-fill px-3 text-sm font-medium text-ink">
          <input
            type="checkbox"
            role="switch"
            aria-checked={enabled}
            checked={enabled}
            disabled={busy !== null}
            onChange={(e) => {
              const next = e.target.checked;
              setEnabled(next);
              void save({ enabled: next });
            }}
          />
          <span className="whitespace-nowrap">{t("asrAdmin.enabled")}</span>
        </label>
      </div>

      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          void save({});
        }}
      >
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className="block min-w-0 text-sm">
            <span className="mb-1 block font-medium text-ink">{t("asrAdmin.provider")}</span>
            <select
              className={CONTROL}
              value={provider}
              onChange={(e) => setProvider(e.target.value as AsrProvider)}
              disabled={busy !== null}
              aria-label={t("asrAdmin.provider")}
            >
              <option value="dashscope">{t("asrAdmin.provider.dashscope")}</option>
            </select>
          </label>

          <label className="block min-w-0 text-sm">
            <span className="mb-1 block font-medium text-ink">{t("asrAdmin.model")}</span>
            <select
              className={CONTROL}
              value={model}
              onChange={(e) => setModel(e.target.value as AsrModel)}
              disabled={busy !== null}
              aria-label={t("asrAdmin.model")}
            >
              {DASHSCOPE_ASR_MODELS.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>
          </label>
        </div>

        <div className="space-y-1.5 text-sm">
          <div className="flex flex-wrap items-center gap-2">
            <label htmlFor="asr-api-key" className="font-medium text-ink">
              {t("asrAdmin.apiKey")}
            </label>
            <span className="inline-flex h-5 shrink-0 items-center gap-1 rounded-full bg-fill px-2 text-xs text-dim">
              {s.hasKey ? t("asrAdmin.keySet") : t("asrAdmin.keyMissing")}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <input
              id="asr-api-key"
              type="password"
              autoComplete="off"
              className={`${CONTROL} flex-1`}
              value={apiKey}
              disabled={busy !== null}
              placeholder={s.hasKey ? t("asrAdmin.keyKeep") : t("asrAdmin.keyPlaceholder")}
              onChange={(e) => setApiKey(e.target.value)}
            />
            <button type="submit" className={BTN_PRIMARY} disabled={busy !== null}>
              {busy === "save" && <Loader2 size={14} className="animate-spin" aria-hidden />}
              {t("common.save")}
            </button>
            <button
              type="button"
              className={BTN_SECONDARY}
              disabled={busy !== null || (!s.hasKey && !apiKey.trim())}
              onClick={() => void runTest()}
              data-asr-test
            >
              {busy === "test" && <Loader2 size={14} className="animate-spin" aria-hidden />}
              {t("asrAdmin.test")}
            </button>
            {s.hasKey && (
              <button
                type="button"
                className={BTN_GHOST}
                disabled={busy !== null}
                onClick={() => void save({ apiKey: null }, "remove")}
                data-asr-remove-key
              >
                {t("asrAdmin.removeKey")}
              </button>
            )}
          </div>
        </div>
      </form>

      <div className="min-h-6 text-sm" aria-live="polite">
        {error ? (
          <p role="alert" className="text-bad">
            {error}
          </p>
        ) : notice ? (
          <p className="flex items-center gap-1.5 text-good tabular-nums">
            <Check size={14} className="shrink-0" aria-hidden />
            <span>{notice}</span>
          </p>
        ) : null}
      </div>
    </section>
  );
}
