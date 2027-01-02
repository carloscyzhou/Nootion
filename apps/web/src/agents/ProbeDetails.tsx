import { useState } from "react";
import { ChevronRight } from "lucide-react";
import { t, type AgentQuotaProbe, type MessageKey } from "@nootion/shared";
import { Badge } from "../ui/badge";
import { Ago, clock } from "./parts";

const OUTCOME_BADGE: Record<AgentQuotaProbe["outcome"], { variant: "neutral" | "good" | "warn" | "bad"; label: MessageKey }> = {
  ok: { variant: "good", label: "agents.quota.probe.outcome.ok" },
  unknown: { variant: "neutral", label: "agents.quota.probe.outcome.unknown" },
  exhausted: { variant: "warn", label: "agents.quota.probe.outcome.exhausted" },
  signed_out: { variant: "bad", label: "agents.quota.probe.outcome.signed_out" },
};

/** Flat, token-only probe diagnostic view showing command, time, exit code, decision basis, and sanitized raw output. */
export function ProbeDetails({
  probe,
  collapsible = true,
  defaultOpen = false,
}: {
  probe: AgentQuotaProbe;
  collapsible?: boolean;
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const { variant, label } = OUTCOME_BADGE[probe.outcome];
  const exitText = probe.exitCode === null ? "—" : String(probe.exitCode);

  const body = (
    <div className="space-y-3" data-probe-details={probe.outcome}>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <Badge variant={variant}>{t(label)}</Badge>
        <span className="text-xs text-dim tabular-nums">
          {t("agents.quota.probe.exitCode")}: {exitText}
        </span>
        <span className="text-xs text-dim tabular-nums">
          {t("agents.quota.probe.time")}: {clock(probe.at)} (<Ago at={probe.at} />)
        </span>
      </div>

      {probe.loopStopped && (
        <p className="text-xs font-medium text-bad">{t("agents.quota.probe.loopStopped", { count: probe.cycleCount ?? 3 })}</p>
      )}

      {(probe.sessionHint || (probe.sessionType && probe.sessionType !== "aqua" && probe.sessionType !== "ok")) && (
        <p className="text-xs font-medium text-pretty text-warn" data-probe-session-hint>
          {t("agents.quota.probe.guiSessionHint")}
        </p>
      )}

      <dl className="grid grid-cols-1 gap-2 text-xs">
        {probe.command && (
          <div className="min-w-0">
            <dt className="text-dim">{t("agents.quota.probe.command")}</dt>
            <dd className="mt-1 rounded-lg bg-fill px-3 py-2 font-mono text-xs text-ink [overflow-wrap:anywhere]">{probe.command}</dd>
          </div>
        )}
        <div className="min-w-0">
          <dt className="text-dim">{t("agents.quota.probe.basis")}</dt>
          <dd className="mt-1 text-xs text-pretty text-ink [overflow-wrap:anywhere]">{probe.basis}</dd>
        </div>
        <div className="min-w-0">
          <dt className="text-dim">{t("agents.quota.probe.output")}</dt>
          <dd className="mt-1">
            <pre className="max-h-40 overflow-auto rounded-lg bg-fill px-3 py-2 font-mono text-xs whitespace-pre-wrap text-ink [overflow-wrap:anywhere]">
              {probe.output || t("agents.quota.probe.emptyOutput")}
            </pre>
          </dd>
        </div>
      </dl>
    </div>
  );

  if (!collapsible) return body;

  return (
    <div className="mt-2" data-probe-collapsible data-probe-open={open ? "true" : "false"}>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="inline-flex h-8 cursor-pointer items-center gap-1 rounded-lg text-xs font-medium text-link outline-none focus-visible:ring-2 focus-visible:ring-accent"
        data-probe-toggle=""
      >
        <span>{t("agents.quota.probe.show")}</span>
        <ChevronRight size={16} className={`shrink-0 text-dim transition-transform ${open ? "rotate-90" : ""}`} />
      </button>
      {open && <div className="mt-2 rounded-xl border border-line bg-canvas p-4">{body}</div>}
    </div>
  );
}
