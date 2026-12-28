import { Activity, AlertCircle, CheckCircle2, ChevronRight, Coins, Cpu, Gauge } from "lucide-react";
import { quotaLow, quotaOut, t, type AgentInfo, type AgentTaskInfo } from "@nootion/shared";
import { mostTelling } from "./AgentView";
import { type AgentInSpaces, type AgentSpace } from "./data";
import { AgentMark, cardClass, clock, kindName, quotaText, StatusText } from "./parts";
import { leastLeft, leftText, PlanUsage } from "./PlanUsage";
import { usageText } from "./TaskView";

const fmtTokens = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(2)}M` : n >= 1_000 ? `${(n / 1_000).toFixed(1)}K` : String(n));
const fmtCost = (cents: number) => `$${(cents / 100).toFixed(2)}`;

type QuotaHealth = "ok" | "low" | "out" | "offline";

function healthOf(agent: AgentInfo): QuotaHealth {
  if (agent.status === "offline" && agent.scope !== "conversation") return "offline";
  if (quotaOut(agent.quota)) return "out";
  if (quotaLow(agent.quota)) return "low";
  return "ok";
}

const HEALTH_BADGE: Record<QuotaHealth, { bg: string; label: string }> = {
  ok: { bg: "bg-good/12 text-good", label: "agents.quota.health.ok" },
  low: { bg: "bg-warn/12 text-warn", label: "agents.quota.low" },
  out: { bg: "bg-bad/12 text-bad", label: "agents.quota.exhausted" },
  offline: { bg: "bg-fill text-dim", label: "agents.offline" },
};

/** What is left of the plans first, then the agents' quota health, reset timers, today's token/cost spend, and top-spending tasks. */
export function QuotaView({
  team,
  tasks,
  spaces,
  onOpenAgent,
}: {
  team: AgentInSpaces[];
  tasks: AgentTaskInfo[];
  spaces: AgentSpace[];
  onOpenAgent: (identityId: string) => void;
}) {
  const rows = team
    .map((entry) => {
      const shown = mostTelling(entry);
      const tokens = entry.members.reduce((sum, m) => sum + m.budget.tokensUsedToday, 0);
      const cents = entry.members.reduce((sum, m) => sum + m.budget.costCentsUsedToday, 0);
      const health = healthOf(shown);
      return { id: entry.id, shown, tokens, cents, health };
    })
    .sort((a, b) => {
      const rank: Record<QuotaHealth, number> = { out: 0, low: 1, ok: 2, offline: 3 };
      return rank[a.health] - rank[b.health] || b.cents - a.cents || b.tokens - a.tokens || a.shown.name.localeCompare(b.shown.name);
    });

  const totalTokens = rows.reduce((s, r) => s + r.tokens, 0);
  const totalCents = rows.reduce((s, r) => s + r.cents, 0);
  const healthyCount = rows.filter((r) => r.health === "ok").length;
  const limitedCount = rows.filter((r) => r.health === "low" || r.health === "out").length;

  const topTasks = [...tasks]
    .filter((x) => x.tokensUsed > 0 || x.costCentsUsed > 0)
    .sort((a, b) => b.costCentsUsed - a.costCentsUsed || b.tokensUsed - a.tokensUsed)
    .slice(0, 10);

  return (
    <div className="ag-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain p-4 @3xl:p-6" data-quota-view>
      <div className="mx-auto max-w-5xl space-y-6">
        {/* What is left of the plans, which only the agents of one's computers tell */}
        <section>
          <h2 className="mb-2.5 px-0.5 text-[13.5px] font-semibold text-dim">{t("agents.plan")}</h2>
          <PlanUsage agents={team.filter((a) => a.agent.scope !== "conversation")} />
        </section>

        {/* Top KPI Strip */}
        <dl className="grid grid-cols-2 gap-3 @3xl:grid-cols-4">
          <MetricCard
            icon={<CheckCircle2 size={16} className="text-good" />}
            label={t("agents.quota.panel.available")}
            value={`${healthyCount} / ${rows.length}`}
          />
          <MetricCard
            icon={<AlertCircle size={16} className={limitedCount ? "text-bad" : "text-dim"} />}
            label={t("agents.quota.panel.limited")}
            value={String(limitedCount)}
            tone={limitedCount ? "text-bad" : undefined}
          />
          <MetricCard icon={<Cpu size={16} className="text-link" />} label={t("agents.quota.panel.tokensToday")} value={fmtTokens(totalTokens)} />
          <MetricCard icon={<Coins size={16} className="text-warn" />} label={t("agents.quota.panel.costToday")} value={fmtCost(totalCents)} />
        </dl>

        {/* Per-Agent Quota & Usage List */}
        <section>
          <div className="mb-2.5 flex items-center justify-between px-0.5">
            <h2 className="text-[13.5px] font-semibold text-dim">{t("agents.quota.panel.agents")}</h2>
            <span className="text-[12px] text-dim tabular-nums">{rows.length}</span>
          </div>
          {rows.length > 0 ? (
            <ul className={`${cardClass} divide-y divide-line overflow-hidden`}>
              {rows.map(({ id, shown, tokens, cents, health }) => {
                const badge = HEALTH_BADGE[health];
                const qText = quotaText(shown.quota, shown.scope === "conversation");
                const reason = shown.quota?.reason?.trim();
                // Used up, what was told before that no longer holds.
                const left = health === "out" ? null : leastLeft(shown);
                return (
                  <li key={id}>
                    <button
                      type="button"
                      onClick={() => onOpenAgent(id)}
                      className="flex w-full flex-wrap items-center gap-x-4 gap-y-2.5 px-4 py-3.5 text-left transition-colors outline-none hover:bg-fill/55 focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset"
                    >
                      <AgentMark kind={shown.kind} size={32} agent={shown} />
                      <div className="min-w-40 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="truncate text-[14.5px] font-semibold text-ink">{shown.name}</span>
                          <span className={`inline-flex shrink-0 items-center rounded-md px-2 py-0.5 text-[11.5px] font-semibold ${badge.bg}`}>
                            {shown.quota?.state === "signed_out" ? t("agents.quota.signedOut") : t(badge.label as "agents.quota.low")}
                          </span>
                          {shown.model && (
                            <span className="rounded-md bg-fill px-1.5 py-0.5 font-mono text-[11.5px] text-dim">
                              {shown.model}
                              {shown.effort ? ` · ${shown.effort}` : ""}
                            </span>
                          )}
                        </div>
                        <p className="mt-0.5 truncate text-[12.5px] text-dim">
                          {qText || kindName(shown.kind)}
                          {reason && !qText.includes(reason) ? ` · ${reason}` : ""}
                          {shown.quota?.resetsAt && !qText.includes(clock(shown.quota.resetsAt))
                            ? ` · ${t("agents.quota.until", { time: clock(shown.quota.resetsAt) })}`
                            : ""}
                        </p>
                      </div>
                      <div className="flex shrink-0 items-center gap-4 max-sm:w-full max-sm:justify-between">
                        <div className="w-36 sm:w-44">
                          {left !== null && (
                            <>
                              <p className="text-[12.5px] font-medium text-ink tabular-nums" data-left>
                                {leftText(left)}
                              </p>
                              <div className="my-1.5 h-1.5 overflow-hidden rounded-full bg-fill" aria-hidden>
                                <div className={`h-full rounded-full ${left > 10 ? "bg-accent" : "bg-bad"}`} style={{ width: `${left}%` }} />
                              </div>
                            </>
                          )}
                          <p className="text-[12px] text-dim tabular-nums">
                            {t("agents.quota.panel.spentToday", { tokens: fmtTokens(tokens), cost: fmtCost(cents) })}
                          </p>
                        </div>
                        <ChevronRight size={15} className="shrink-0 text-dim/60 max-sm:hidden" />
                      </div>
                    </button>
                  </li>
                );
              })}
            </ul>
          ) : (
            <div className={`${cardClass} flex flex-col items-center justify-center gap-2 py-12 text-[13.5px] text-dim`}>
              <Gauge size={22} className="opacity-50" />
              <span>{t("agents.quota.panel.empty")}</span>
            </div>
          )}
        </section>

        {/* Top Tasks by Usage */}
        {topTasks.length > 0 && (
          <section>
            <div className="mb-2.5 flex items-center justify-between px-0.5">
              <h2 className="flex items-center gap-1.5 text-[13.5px] font-semibold text-dim">
                <Activity size={14} />
                {t("agents.quota.panel.topTasks")}
              </h2>
            </div>
            <ul className={`${cardClass} divide-y divide-line overflow-hidden`}>
              {topTasks.map((task) => {
                const space = spaces.find((s) => s.spaceId === task.spaceId);
                return (
                  <li key={task.id}>
                    <button
                      type="button"
                      onClick={() => space?.openTask(task.id)}
                      className="flex w-full items-center gap-3 px-4 py-3 text-left text-[13.5px] transition-colors outline-none hover:bg-fill/55 focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset"
                    >
                      <span className="min-w-0 flex-1 truncate font-medium text-ink">{task.title}</span>
                      <StatusText status={task.status} className="shrink-0 text-[12px]" />
                      <span className="shrink-0 font-mono text-[12px] text-dim tabular-nums">{usageText(task.tokensUsed, task.costCentsUsed)}</span>
                      <ChevronRight size={14} className="shrink-0 text-dim/60" />
                    </button>
                  </li>
                );
              })}
            </ul>
          </section>
        )}
      </div>
    </div>
  );
}

function MetricCard({ icon, label, value, tone }: { icon: React.ReactNode; label: string; value: string; tone?: string }) {
  return (
    <div className={`${cardClass} px-4 py-3.5`}>
      <dt className="flex items-center gap-1.5 text-[12px] font-medium text-dim">
        {icon}
        <span className="truncate">{label}</span>
      </dt>
      <dd className={`mt-1.5 text-[24px] leading-none font-semibold tracking-tight tabular-nums ${tone ?? "text-ink"}`}>{value}</dd>
    </div>
  );
}
