import { useEffect, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, ChevronRight, Copy, Gauge, Pause, Play, Plus, RefreshCw, Trash2 } from "lucide-react";
import {
  estimateTaskTokens,
  leastLeft,
  LOW,
  quotaLow,
  quotaOut,
  t,
  type AgentInfo,
  type AgentTaskInfo,
  type MessageKey,
  type RunnerAccountInfo,
  type RunnerAccountState,
} from "@nootion/shared";
import { SkeletonBar } from "../components/Skeleton";
import { Modal } from "../components/ui";
import { api } from "../lib/api";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Empty } from "../ui/empty";
import { Progress } from "../ui/progress";
import { mostTelling } from "./AgentView";
import { spacePath, type AgentInSpaces, type AgentSpace } from "./data";
import { AgentMark, Ago, cardClass, clock, IconButton, kindName, quotaText, StatusText } from "./parts";
import { hasPlan, leftText, PlanSkeleton, PlanUsage } from "./PlanUsage";
import { ProbeDetails } from "./ProbeDetails";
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

const HEALTH: Record<QuotaHealth, { variant: "neutral" | "good" | "warn" | "bad"; label: MessageKey }> = {
  ok: { variant: "good", label: "agents.quota.health.ok" },
  low: { variant: "warn", label: "agents.quota.low" },
  out: { variant: "bad", label: "agents.quota.exhausted" },
  offline: { variant: "neutral", label: "agents.offline" },
};

const BODY = "ag-scroll h-full min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-6 @3xl:p-6";
const COLUMN = "mx-auto max-w-5xl space-y-10";
const METRICS = "grid grid-cols-2 gap-px overflow-hidden rounded-2xl bg-line ring-1 ring-line @3xl:grid-cols-4";
const METRIC = "flex h-24 min-w-0 flex-col justify-center gap-1 bg-card px-4 @3xl:px-5";
const AGENT_ROW = "grid h-18 w-full grid-cols-[2rem_minmax(0,1fr)] items-center gap-x-4 px-4 @3xl:grid-cols-[2rem_minmax(0,1fr)_9rem_13rem_1rem] @3xl:px-5";
const TASK_ROW = "flex h-12 w-full items-center gap-4 px-4 @3xl:px-5";
const HOVER = "text-left transition-colors outline-none hover:bg-fill focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset";

/** How many rows there were last time, so that what stands there while it loads is as tall as what comes. */
const ROWS_KEY = "nootion-quota-rows";
type Rows = { plans: number; bare: number; agents: number; tasks: number };
export function lastRows(): Rows {
  const rows = { plans: 2, bare: 0, agents: 3, tasks: 0 };
  try {
    const kept = JSON.parse(localStorage.getItem(ROWS_KEY) ?? "{}") as Partial<Rows>;
    for (const key of ["plans", "bare", "agents", "tasks"] as const) {
      const n = kept[key];
      if (Number.isInteger(n) && n! >= 0) rows[key] = Math.min(n!, 20);
    }
  } catch {}
  return rows;
}

/** What is left of the plans first, then the agents' quota health, reset timers, today's token/cost spend, and top-spending tasks. */
export function QuotaView({
  team,
  tasks,
  spaces,
  onOpenAgent,
  onConnect,
}: {
  team: AgentInSpaces[];
  tasks: AgentTaskInfo[];
  spaces: AgentSpace[];
  onOpenAgent: (identityId: string) => void;
  /** Null for who may only read. */
  onConnect: (() => void) | null;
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
    .filter((x) => x.tokensUsed > 0 || x.costCentsUsed > 0 || x.status === "in_progress" || x.status === "claimed")
    .sort((a, b) => b.costCentsUsed - a.costCentsUsed || b.tokensUsed - a.tokensUsed || (a.status === "in_progress" ? -1 : 1))
    .slice(0, 10);

  const probeRows = rows.flatMap((r) => (r.shown.quota?.probe ? [{ id: r.id, shown: r.shown, probe: r.shown.quota.probe }] : []));

  const global = team.filter((a) => a.agent.scope !== "conversation");
  const plans = global.filter(hasPlan).length;
  const bare = global.length - plans;
  const [agents, count] = [rows.length, topTasks.length];
  useEffect(() => {
    try {
      localStorage.setItem(ROWS_KEY, JSON.stringify({ plans, bare, agents, tasks: count }));
    } catch {}
  }, [plans, bare, agents, count]);

  if (!rows.length) {
    return (
      <div className={BODY} data-quota-view>
        <Empty icon={Gauge} title={t("agents.quota.panel.empty")} action={onConnect && <Button onClick={onConnect}>{t("agents.connect.title")}</Button>} />
      </div>
    );
  }
  return (
    <div className={BODY} data-quota-view>
      <div className={COLUMN}>
        {/* What is left of the plans, which only the agents of one's computers tell */}
        <Section title={t("agents.plan")} action={<RefreshPlans agents={global} />}>
          <PlanUsage agents={global} />
        </Section>

        <RunnerAccountsSection spaceId={spaces[0]?.spaceId ?? null} />

        <dl className={METRICS}>
          <Metric label={t("agents.quota.panel.available")} value={`${healthyCount} / ${rows.length}`} />
          <Metric label={t("agents.quota.panel.limited")} value={String(limitedCount)} bad={limitedCount > 0} />
          <Metric label={t("agents.quota.panel.tokensToday")} value={fmtTokens(totalTokens)} />
          <Metric label={t("agents.quota.panel.costToday")} value={fmtCost(totalCents)} />
        </dl>

        <Section title={t("agents.quota.panel.agents")}>
          <ul className={`${cardClass} divide-y divide-line overflow-hidden`}>
            {rows.map(({ id, shown, tokens, cents, health }) => {
              const { variant, label } = HEALTH[health];
              const qText = quotaText(shown.quota, shown.scope === "conversation");
              const reason = shown.quota?.reason?.trim();
              // Used up, what was told before that no longer holds.
              const left = health === "out" ? null : leastLeft(shown);
              const spent = t("agents.quota.panel.spentToday", { tokens: fmtTokens(tokens), cost: fmtCost(cents) });
              const shared = shown.sharedAccount?.isShared ? shown.sharedAccount : null;
              const sharedDetail = shared
                ? t("agents.quota.sharedAccount.detail", { label: shared.label, users: shared.sharedWith.map((u) => u.userName).join(", ") })
                : "";
              const about = [
                shown.model ? [shown.model, shown.effort].filter(Boolean).join(" ") : kindName(shown.kind),
                qText,
                reason && !qText.includes(reason) && reason,
                shown.quota?.resetsAt && !qText.includes(clock(shown.quota.resetsAt)) && t("agents.quota.until", { time: clock(shown.quota.resetsAt) }),
                sharedDetail,
              ]
                .filter(Boolean)
                .join(" · ");
              return (
                <li key={id}>
                  <button type="button" onClick={() => onOpenAgent(id)} className={`${AGENT_ROW} ${HOVER}`}>
                    <AgentMark kind={shown.kind} size={32} agent={shown} />
                    <span className="min-w-0">
                      <span className="flex items-center gap-2">
                        <span className="truncate text-sm font-semibold text-ink" title={shown.name}>
                          {shown.name}
                        </span>
                        <Badge variant={shown.quota?.state === "unknown" ? "neutral" : variant}>
                          {shown.quota?.state === "signed_out"
                            ? t("agents.quota.signedOut")
                            : shown.quota?.state === "unknown"
                              ? t("agents.quota.unknown")
                              : t(label)}
                        </Badge>
                        {shared && (
                          <Badge variant="neutral" title={sharedDetail}>
                            {t("agents.quota.sharedAccount.badge", { count: shared.sharedWith.length })}
                          </Badge>
                        )}
                      </span>
                      <span className="mt-1 block truncate text-xs text-dim @max-3xl:hidden" title={about}>
                        {about}
                      </span>
                      <span className="mt-1 block truncate text-xs text-dim tabular-nums @3xl:hidden">{spent}</span>
                    </span>
                    <span className="@max-3xl:hidden">
                      {left !== null && (
                        <>
                          <span className="block text-xs font-medium text-ink tabular-nums" data-left>
                            {leftText(left)}
                          </span>
                          <Progress value={left} low={left <= LOW} aria-hidden className="mt-2" />
                        </>
                      )}
                    </span>
                    <span className="truncate text-right text-xs text-dim tabular-nums @max-3xl:hidden">{spent}</span>
                    <ChevronRight size={16} className="text-dim @max-3xl:hidden" />
                  </button>
                </li>
              );
            })}
          </ul>
        </Section>

        {probeRows.length > 0 && (
          <Section title={t("agents.quota.probe.title")}>
            <ul className={`${cardClass} divide-y divide-line overflow-hidden`} data-quota-probes>
              {probeRows.map(({ id, shown, probe }) => (
                <li key={id} className="space-y-3 p-4 @3xl:p-5">
                  <div className="flex h-8 min-w-0 items-center gap-3">
                    <AgentMark kind={shown.kind} size={24} agent={shown} />
                    <button
                      type="button"
                      onClick={() => onOpenAgent(id)}
                      className="min-w-0 truncate text-sm font-semibold text-ink outline-none hover:text-link focus-visible:ring-2 focus-visible:ring-accent"
                      title={shown.name}
                    >
                      {shown.name}
                    </button>
                    <span className="truncate text-xs text-dim">{kindName(shown.kind)}</span>
                  </div>
                  <ProbeDetails probe={probe} />
                </li>
              ))}
            </ul>
          </Section>
        )}

        {topTasks.length > 0 && (
          <Section title={t("agents.quota.panel.topTasks")}>
            <ul className={`${cardClass} divide-y divide-line overflow-hidden`} data-quota-tasks>
              {topTasks.map((task) => {
                const est = estimateTaskTokens(task);
                const over = !!(task.tokenBudget && (est ?? task.tokensUsed) > task.tokenBudget);
                const estText = est !== null ? t("agents.quota.panel.estimated", { tokens: fmtTokens(est) }) : "";
                const limitTip = [
                  usageText(task.tokensUsed, task.costCentsUsed),
                  estText,
                  task.tokenBudget ? `${t("agents.task.budget")}: ${fmtTokens(task.tokenBudget)}` : "",
                ]
                  .filter(Boolean)
                  .join(" · ");
                return (
                  <li key={task.id}>
                    <button type="button" onClick={() => spaces.find((s) => s.spaceId === task.spaceId)?.openTask(task.id)} className={`${TASK_ROW} ${HOVER}`}>
                      <span className="min-w-0 flex-1 truncate text-sm font-medium text-ink" title={task.title}>
                        {task.title}
                      </span>
                      <StatusText status={task.status} className="shrink-0 text-xs @max-3xl:hidden" />
                      {over && (
                        <Badge variant="warn" className="shrink-0 @max-3xl:hidden">
                          {t("agents.quota.panel.overBudget")}
                        </Badge>
                      )}
                      <span className="shrink-0 text-right text-xs whitespace-nowrap text-dim tabular-nums @3xl:w-28 @max-3xl:hidden" title={limitTip} data-task-estimate>
                        {estText}
                      </span>
                      <span className="shrink-0 text-right text-xs whitespace-nowrap text-dim tabular-nums @3xl:w-36" title={limitTip}>
                        {usageText(task.tokensUsed, task.costCentsUsed)}
                      </span>
                      <ChevronRight size={16} className="shrink-0 text-dim @max-3xl:hidden" />
                    </button>
                  </li>
                );
              })}
            </ul>
          </Section>
        )}
      </div>
    </div>
  );
}

function Section({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section>
      <div className="flex h-9 items-center justify-between gap-4">
        <h2 className="truncate text-xl font-semibold tracking-tight text-ink">{title}</h2>
        {action}
      </div>
      <div className="mt-3">{children}</div>
    </section>
  );
}

/** How long one waits for the runners to have looked. */
const ASKED_MS = 20_000;

/** Has the runners look at the plans now, besides their own rounds; says when they last did. As wide whatever it says. */
function RefreshPlans({ agents }: { agents: AgentInSpaces[] }) {
  const qc = useQueryClient();
  const checkedAt = (a: AgentInSpaces) => a.agent.planCheckedAt ?? a.agent.plan?.at ?? "";
  const latest = agents.map(checkedAt).sort().at(-1);
  /** When each had last looked as one asked. */
  const [before, setBefore] = useState<Record<string, string> | null>(null);
  const [says, setSays] = useState("");
  const asked = useMutation({
    mutationFn: async (of: AgentInSpaces[]) => {
      // Each runner once, wherever its agent is.
      const spaceIds = [...new Set(of.map((a) => a.agent.spaceId))];
      const all = await Promise.all(spaceIds.map((id) => api<{ asked: number }>(spacePath(id, "/refresh-plans"), { method: "POST", body: {} })));
      return all.reduce((n, a) => n + a.asked, 0);
    },
  });
  const waitsFor = before ? agents.filter((a) => a.id in before && before[a.id] === checkedAt(a)) : [];
  const done = !!before && !waitsFor.length;
  useEffect(() => {
    if (done) setBefore(null);
  }, [done]);
  useEffect(() => {
    if (!before) return;
    const look = window.setInterval(() => void qc.invalidateQueries({ predicate: ({ queryKey: k }) => k[0] === "agents" && k.length === 2 }), 2000);
    const end = window.setTimeout(() => {
      setBefore(null);
      setSays(t("agents.plan.notAnswered"));
    }, ASKED_MS);
    return () => {
      window.clearInterval(look);
      window.clearTimeout(end);
    };
  }, [before, qc]);
  const refresh = () => {
    const there = agents.filter((a) => a.agent.status !== "offline");
    setSays(there.length ? "" : t("agents.plan.nobody"));
    if (!there.length) return;
    setBefore(Object.fromEntries(there.map((a) => [a.id, checkedAt(a)])));
    asked.mutate(there, {
      onError: (err) => {
        setBefore(null);
        setSays(err.message);
      },
    });
  };
  const text = before ? t("agents.plan.refreshing") : says;
  return (
    <div className="flex shrink-0 items-center gap-1" data-plan-refresh={before ? "refreshing" : "idle"}>
      <p className="w-40 truncate text-right text-xs text-dim tabular-nums" role="status" title={text || undefined}>
        {text ||
          (latest && (
            <>
              {t("agents.plan.checked")} <Ago at={latest} />
            </>
          ))}
      </p>
      <IconButton label={t("agents.plan.refresh")} onClick={refresh} disabled={!!before} className="rounded-lg disabled:opacity-60">
        <RefreshCw size={16} className={before ? "animate-spin motion-reduce:animate-none" : ""} />
      </IconButton>
    </div>
  );
}

function Metric({ label, value, bad }: { label: string; value: string; bad?: boolean }) {
  return (
    <div className={METRIC}>
      <dt className="truncate text-xs text-dim">{label}</dt>
      <dd className={`truncate text-3xl font-semibold tracking-tight tabular-nums ${bad ? "text-bad" : "text-ink"}`}>{value}</dd>
    </div>
  );
}

const ACCOUNT_STATE: Record<RunnerAccountState, { variant: "neutral" | "good" | "warn" | "bad"; label: MessageKey }> = {
  online: { variant: "good", label: "agents.accounts.state.online" },
  busy: { variant: "good", label: "agents.accounts.state.busy" },
  paused: { variant: "warn", label: "agents.accounts.state.paused" },
  stopped: { variant: "neutral", label: "agents.accounts.state.stopped" },
  offline: { variant: "neutral", label: "agents.accounts.state.offline" },
};

const LOGIN_CMD = "node ~/.nootion/runner.mjs accounts login --kind claude-code --label work";

function RunnerAccountsSection({ spaceId }: { spaceId: string | null }) {
  const qc = useQueryClient();
  const [showAdd, setShowAdd] = useState(false);
  const [copied, setCopied] = useState(false);
  const [deleting, setDeleting] = useState<RunnerAccountInfo | null>(null);
  const [clearConfig, setClearConfig] = useState(false);

  const query = useQuery({
    queryKey: ["runner-accounts", spaceId],
    queryFn: () => api<{ accounts: RunnerAccountInfo[] }>(spacePath(spaceId!, "/runner-accounts")),
    enabled: !!spaceId,
  });

  const act = useMutation({
    mutationFn: (vars: { id: string; action: "start" | "stop" | "delete"; clearLocalConfig?: boolean }) =>
      api<{ account: RunnerAccountInfo }>(spacePath(spaceId!, `/runner-accounts/${vars.id}/action`), {
        method: "POST",
        body: { action: vars.action, ...(vars.clearLocalConfig !== undefined ? { clearLocalConfig: vars.clearLocalConfig } : {}) },
      }),
    onSuccess: () => {
      setDeleting(null);
      setClearConfig(false);
      void qc.invalidateQueries({ queryKey: ["runner-accounts", spaceId] });
      void qc.invalidateQueries({ predicate: ({ queryKey: k }) => k[0] === "agents" });
    },
  });

  const accounts = query.data?.accounts ?? [];
  if (!spaceId || (!accounts.length && !showAdd)) return null;

  const copyCmd = () => {
    void navigator.clipboard?.writeText(LOGIN_CMD);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1800);
  };

  return (
    <Section
      title={t("agents.accounts.title")}
      action={
        <Button variant="plain" size="sm" onClick={() => setShowAdd((v) => !v)}>
          <Plus size={16} />
          {t("agents.accounts.add")}
        </Button>
      }
    >
      <div className="space-y-3" data-runner-accounts>
        {showAdd && (
          <div className={`${cardClass} flex h-12 items-center gap-3 px-4`}>
            <code className="min-w-0 flex-1 truncate font-mono text-xs text-ink" title={LOGIN_CMD}>
              {LOGIN_CMD}
            </code>
            <IconButton label={copied ? t("agents.accounts.copied") : t("agents.accounts.copyCommand")} onClick={copyCmd}>
              {copied ? <Check size={16} /> : <Copy size={16} />}
            </IconButton>
          </div>
        )}
        {accounts.length > 0 && (
          <ul className={`${cardClass} divide-y divide-line overflow-hidden`}>
            {accounts.map((a) => {
              const badge = ACCOUNT_STATE[a.state] ?? ACCOUNT_STATE.offline;
              const meta = [
                kindName(a.kind),
                a.maskedHandle,
                a.machine,
                a.quota?.resetsAt && t("agents.quota.until", { time: clock(a.quota.resetsAt) }),
              ]
                .filter(Boolean)
                .join(" · ");
              return (
                <li key={a.id} className="flex h-16 items-center gap-4 px-4 @3xl:px-5" data-runner-account={a.accountId}>
                  <AgentMark kind={a.kind} size={32} />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="truncate text-sm font-semibold text-ink" title={a.label}>
                        {a.label}
                      </span>
                      <Badge variant={badge.variant}>{t(badge.label)}</Badge>
                    </div>
                    <p className="mt-1 truncate text-xs text-dim" title={meta}>
                      {meta}
                    </p>
                  </div>
                  <div className="shrink-0 text-right text-xs text-dim tabular-nums @max-3xl:hidden">
                    {a.lastHeartbeatAt && <Ago at={a.lastHeartbeatAt} />}
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <IconButton
                      label={a.enabled ? t("agents.accounts.stop") : t("agents.accounts.start")}
                      disabled={act.isPending}
                      onClick={() => act.mutate({ id: a.id, action: a.enabled ? "stop" : "start" })}
                    >
                      {a.enabled ? <Pause size={16} /> : <Play size={16} />}
                    </IconButton>
                    <IconButton
                      label={t("agents.accounts.delete")}
                      disabled={act.isPending}
                      onClick={() => {
                        setClearConfig(false);
                        setDeleting(a);
                      }}
                    >
                      <Trash2 size={16} />
                    </IconButton>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {deleting && (
        <Modal title={t("agents.accounts.delete")} onClose={() => setDeleting(null)}>
          <div className="space-y-4">
            <p className="text-sm text-ink">{t("agents.accounts.deleteConfirm", { label: deleting.label })}</p>
            <label className="flex items-center gap-2 text-sm text-dim">
              <input
                type="checkbox"
                checked={clearConfig}
                onChange={(e) => setClearConfig(e.target.checked)}
                className="size-4 accent-accent"
              />
              <span>{t("agents.accounts.clearConfig")}</span>
            </label>
            <div className="flex justify-end gap-2">
              <Button variant="plain" onClick={() => setDeleting(null)}>
                {t("common.cancel")}
              </Button>
              <Button
                variant="danger"
                disabled={act.isPending}
                onClick={() => act.mutate({ id: deleting.id, action: "delete", clearLocalConfig: clearConfig })}
              >
                {t("agents.accounts.delete")}
              </Button>
            </div>
          </div>
        </Modal>
      )}
    </Section>
  );
}

/** The panel while it loads: its titles as they will be, grey bars for what isn't known yet. */
export function QuotaSkeleton() {
  const [rows] = useState(lastRows);
  return (
    <div className={BODY}>
      <div className={COLUMN}>
        <Section title={t("agents.plan")} action={<SkeletonBar className="h-3 w-28" />}>
          <PlanSkeleton rows={rows.plans} bare={rows.bare} />
        </Section>
        <dl className={METRICS}>
          {(["available", "limited", "tokensToday", "costToday"] as const).map((key) => (
            <div key={key} className={METRIC}>
              <dt className="truncate text-xs text-dim">{t(`agents.quota.panel.${key}`)}</dt>
              <dd className="flex h-9 items-center">
                <SkeletonBar className="h-6 w-20" />
              </dd>
            </div>
          ))}
        </dl>
        <Section title={t("agents.quota.panel.agents")}>
          <div className={`${cardClass} divide-y divide-line`}>
            {Array.from({ length: rows.agents }, (_, i) => (
              <div key={i}>
                <div className={AGENT_ROW}>
                  <SkeletonBar className="size-8" />
                  <div className="space-y-2">
                    <SkeletonBar className="h-3 w-40" />
                    <SkeletonBar className="h-3 w-28" />
                  </div>
                  <SkeletonBar className="h-1 @max-3xl:hidden" />
                  <SkeletonBar className="ml-auto h-3 w-36 @max-3xl:hidden" />
                </div>
              </div>
            ))}
          </div>
        </Section>
        {rows.tasks > 0 && (
          <Section title={t("agents.quota.panel.topTasks")}>
            <div className={`${cardClass} divide-y divide-line`}>
              {Array.from({ length: rows.tasks }, (_, i) => (
                <div key={i}>
                  <div className={TASK_ROW}>
                    <SkeletonBar className="h-3 w-1/2" />
                    <SkeletonBar className="ml-auto h-3 w-24" />
                  </div>
                </div>
              ))}
            </div>
          </Section>
        )}
      </div>
    </div>
  );
}
