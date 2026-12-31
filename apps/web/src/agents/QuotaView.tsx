import { useEffect, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronRight, Pause, Play, Plus, RefreshCw, RotateCw, Terminal, Trash2 } from "lucide-react";
import {
  estimateTaskTokens,
  LOW,
  type MessageKey,
  quotaLow,
  quotaOut,
  sortPlanWindows,
  t,
  type AgentInfo,
  type AgentKind,
  type AgentPairing,
  type AgentPlanWindow,
  type AgentTaskInfo,
  type NewAgentPairing,
  type RunnerAccountInfo,
} from "@nootion/shared";
import { SkeletonBar } from "../components/Skeleton";
import { ErrorText, Modal } from "../components/ui";
import { api } from "../lib/api";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Progress } from "../ui/progress";
import { mostTelling } from "./AgentView";
import { spacePath, type AgentInSpaces, type AgentSpace } from "./data";
import {
  AgentMark,
  Ago,
  cardClass,
  clock,
  IconButton,
  kindName,
  limitingWindow,
  quotaText,
  quotaWindowDetails,
  quotaWindowKind,
  quotaWindowPeriod,
  quotaWindowScopeLabel,
  StatusText,
} from "./parts";
import { hasPlan, leftText, Limit, PlanSkeleton, PlanUsage, whyNoPlan } from "./PlanUsage";
import { ProbeDetails } from "./ProbeDetails";
import { pairingCodeFromCommand, RunnerGuide } from "./RunnerGuide";
import { BindRunnerModal, RunnerControlSection, RunnerControlSkeleton, usePersonalRunners } from "./RunnerControlSection";
import { fmtTokens, UsageTable, usageText, usageToday } from "./Usage";

type QuotaHealth = "ok" | "low" | "out" | "offline";

export function healthOf(agent: AgentInfo): QuotaHealth {
  if (agent.status === "offline") return "offline";
  if (quotaOut(agent.quota)) return "out";
  if (quotaLow(agent.quota)) return "low";
  return "ok";
}

/** An account nobody's agent is on yet: only what its runner last said. */
function accountHealth(a: RunnerAccountInfo): QuotaHealth {
  if (a.state === "offline" || a.state === "stopped") return "offline";
  if (quotaOut(a.quota)) return "out";
  if (quotaLow(a.quota)) return "low";
  return "ok";
}

type Badge = { variant: "neutral" | "good" | "warn" | "bad"; label: MessageKey };

const HEALTH: Record<QuotaHealth, Badge> = {
  ok: { variant: "good", label: "agents.quota.health.ok" },
  low: { variant: "warn", label: "agents.quota.low" },
  out: { variant: "bad", label: "agents.quota.exhausted" },
  offline: { variant: "neutral", label: "agents.offline" },
};

const BODY = "ag-scroll h-full min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-6 @3xl:p-6";
const COLUMN = "mx-auto max-w-5xl space-y-10";
const METRICS = "grid grid-cols-2 gap-px overflow-hidden rounded-2xl bg-line ring-1 ring-line @3xl:grid-cols-4";
const METRIC = "flex h-24 min-w-0 flex-col justify-center gap-1 bg-card px-4 @3xl:px-5";
const AGENT_ROW = "flex h-16 w-full items-center gap-2.5 px-3 @3xl:gap-4 @3xl:px-5";
const TASK_ROW =
  "grid h-12 w-full grid-cols-[minmax(0,1fr)_7.5rem] items-center gap-x-3 px-4 @3xl:grid-cols-[minmax(0,1fr)_4.5rem_5.5rem_7.5rem_8.5rem_1rem] @3xl:px-5";
const HOVER = "text-left transition-colors outline-none hover:bg-fill focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset";
const LIMITS = "grid grid-cols-2 gap-x-4 gap-y-4 @3xl:grid-cols-4 @3xl:gap-x-6";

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

type Row = {
  key: string;
  name: string;
  kind: AgentKind;
  shown: AgentInfo | null;
  entry: AgentInSpaces | null;
  account: RunnerAccountInfo | null;
  tokens: number;
  health: QuotaHealth;
};

/** A row is paused when its agent is, or its CLI account's runner is stopped. */
const pausedOf = (r: Row) => !!r.shown?.paused || (!!r.account && !r.account.enabled);

/** What is left of the plans first, then the agents and their CLI accounts as one list, then top-spending tasks. */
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
  const qc = useQueryClient();
  const spaceId = spaces[0]?.spaceId ?? null;
  const [showBind, setShowBind] = useState(false);
  const [showGuide, setShowGuide] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<RunnerAccountInfo | null>(null);
  const [clearConfig, setClearConfig] = useState(false);
  const [removing, setRemoving] = useState<AgentInfo | null>(null);

  const runnersQuery = usePersonalRunners();
  const personalRunners = runnersQuery.data?.runners ?? [];
  const onlineRunners = personalRunners.filter((r) => r.status === "online").length;

  const accountsQuery = useQuery({
    queryKey: ["runner-accounts", spaceId],
    queryFn: () => api<{ accounts: RunnerAccountInfo[] }>(spacePath(spaceId!, "/runner-accounts")),
    enabled: !!spaceId,
  });
  const accounts = accountsQuery.data?.accounts ?? [];

  const act = useMutation({
    mutationFn: (vars: { id: string; action: "start" | "stop" | "restart" | "delete"; clearLocalConfig?: boolean }) =>
      api<{ account: RunnerAccountInfo }>(spacePath(spaceId!, `/runner-accounts/${vars.id}/action`), {
        method: "POST",
        body: { action: vars.action, ...(vars.clearLocalConfig !== undefined ? { clearLocalConfig: vars.clearLocalConfig } : {}) },
      }),
    onSuccess: () => {
      setDeleting(null);
      setClearConfig(false);
      void qc.invalidateQueries({ queryKey: ["runner-accounts", spaceId] });
      void qc.invalidateQueries({ queryKey: ["personal-runners"] });
      void qc.invalidateQueries({ predicate: ({ queryKey: k }) => k[0] === "agents" });
    },
  });

  // Its owner's word ends it in all of its spaces; what it did stays under its name.
  const remove = useMutation({
    mutationFn: (a: AgentInfo) => api(spacePath(a.spaceId, `/${a.id}/token`), { method: "DELETE" }),
    onSuccess: () => {
      setRemoving(null);
      void qc.invalidateQueries({ predicate: ({ queryKey: k }) => k[0] === "agents" });
    },
  });

  const matched = new Set<string>();
  const rows: Row[] = team.map((entry) => {
    const shown = mostTelling(entry);
    const account =
      accounts.find(
        (a) =>
          !matched.has(a.id) &&
          ((a.identityId && a.identityId === entry.id) ||
            a.id === `host-identity:${entry.id}` ||
            (a.agentId && entry.members.some((m) => m.id === a.agentId)) ||
            (a.kind === shown.kind && !!a.agentName && a.agentName === shown.name)),
      ) ?? null;
    if (account) matched.add(account.id);
    return {
      key: entry.id,
      name: shown.name,
      kind: shown.kind,
      shown,
      entry,
      account,
      tokens: entry.members.reduce((sum, m) => sum + m.budget.tokensUsedToday, 0),
      health: healthOf(shown),
    };
  });
  for (const a of accounts) {
    if (matched.has(a.id)) continue;
    rows.push({ key: `account:${a.id}`, name: a.label, kind: a.kind, shown: null, entry: null, account: a, tokens: 0, health: accountHealth(a) });
  }
  rows.sort((a, b) => {
    const rank: Record<QuotaHealth, number> = { out: 0, low: 1, ok: 2, offline: 3 };
    return rank[a.health] - rank[b.health] || b.tokens - a.tokens || a.name.localeCompare(b.name);
  });

  const totalTokens = rows.reduce((s, r) => s + r.tokens, 0);
  // Only what is online, not paused, and not limited counts as available.
  const availableCount = rows.filter((r) => r.health === "ok" && !pausedOf(r)).length;
  const limitedCount = rows.filter((r) => r.health === "low" || r.health === "out").length;

  const topTasks = [...tasks]
    .filter((x) => x.tokensUsed > 0 || x.status === "in_progress" || x.status === "claimed")
    .sort((a, b) => b.tokensUsed - a.tokensUsed || (a.status === "in_progress" ? -1 : 1))
    .slice(0, 10);

  const probeRows = rows.flatMap((r) => (r.shown?.quota?.probe ? [{ id: r.key, shown: r.shown, probe: r.shown.quota.probe }] : []));

  const global = team.filter((a) => a.agent.scope !== "conversation");
  const plans = global.filter(hasPlan).length;
  const bare = global.length - plans;
  const [agents, count] = [rows.length, topTasks.length];
  useEffect(() => {
    try {
      localStorage.setItem(ROWS_KEY, JSON.stringify({ plans, bare, agents, tasks: count }));
    } catch {}
  }, [plans, bare, agents, count]);

  return (
    <div className={BODY} data-quota-view>
      <div className={COLUMN}>
        <dl className={METRICS}>
          <Metric label={t("agents.runner.metric")} value={`${onlineRunners} / ${personalRunners.length}`} />
          <Metric label={t("agents.quota.panel.available")} value={`${availableCount} / ${rows.length}`} />
          <Metric label={t("agents.quota.panel.limited")} value={String(limitedCount)} bad={limitedCount > 0} />
          <Metric label={t("agents.quota.panel.tokensToday")} value={fmtTokens(totalTokens)} />
        </dl>

        <Section
          title={t("agents.runner.section")}
          action={
            <div className="flex shrink-0 items-center gap-2">
              {spaceId && (
                <Button variant="plain" size="sm" onClick={() => setShowGuide(true)} data-open-cli-guide>
                  <Terminal size={15} />
                  <span className="@max-sm:hidden">{t("agents.runner.cli.commandGuide")}</span>
                </Button>
              )}
              {personalRunners.length > 0 && (
                <Button size="sm" onClick={() => setShowBind(true)} data-bind-runner-btn>
                  <Plus size={15} />
                  <span>{t("agents.runner.bind")}</span>
                </Button>
              )}
            </div>
          }
        >
          <RunnerControlSection
            runnersQuery={runnersQuery}
            onOpenBind={() => setShowBind(true)}
            onOpenGuide={spaceId ? () => setShowGuide(true) : onConnect}
            spaceId={spaceId}
          />
        </Section>

        {global.length > 0 && (
          <Section title={t("agents.plan")} action={<RefreshPlans agents={global} />}>
            <PlanUsage agents={global} />
          </Section>
        )}

        <Section
          title={t("agents.quota.panel.agents")}
          action={
            onConnect && (
              <Button variant="plain" size="sm" onClick={onConnect}>
                <Plus size={15} />
                {t("agents.accounts.add")}
              </Button>
            )
          }
        >
          {rows.length > 0 ? (
            <ul className={`${cardClass} divide-y divide-line overflow-hidden`} data-agent-accounts>
              {rows.map((r) => (
                <AgentRow
                  key={r.key}
                  row={r}
                  open={open === r.key}
                  onToggle={() => setOpen(open === r.key ? null : r.key)}
                  onOpenAgent={onOpenAgent}
                  busy={act.isPending || remove.isPending}
                  onStartStop={(a) => act.mutate({ id: a.id, action: a.enabled ? "stop" : "start" })}
                  onRestart={(a) => act.mutate({ id: a.id, action: "restart" })}
                  onDelete={(a) => {
                    setClearConfig(a.environment === "isolated");
                    setDeleting(a);
                  }}
                  onRemove={
                    // Not before the accounts are read: a CLI is deleted with its own.
                    accountsQuery.isSuccess && !r.account && r.shown?.ownerUserId === spaces[0]?.userId
                      ? () => {
                          remove.reset();
                          setRemoving(r.shown);
                        }
                      : null
                  }
                />
              ))}
            </ul>
          ) : (
            <div className={`${cardClass} flex h-20 items-center justify-between gap-3 px-4 @3xl:px-5`}>
              <span className="truncate text-sm text-dim">{t("agents.quota.panel.empty")}</span>
              {onConnect && (
                <Button variant="plain" size="sm" onClick={onConnect}>
                  {t("agents.connect.title")}
                </Button>
              )}
            </div>
          )}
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
                  usageText(task.tokensUsed),
                  estText,
                  task.tokenBudget ? `${t("agents.task.budget")}: ${fmtTokens(task.tokenBudget)}` : "",
                ]
                  .filter(Boolean)
                  .join("\n");
                return (
                  <li key={task.id}>
                    <button type="button" onClick={() => spaces.find((s) => s.spaceId === task.spaceId)?.openTask(task.id)} className={`${TASK_ROW} ${HOVER}`}>
                      <span className="min-w-0 truncate text-sm font-medium text-ink" title={task.title}>
                        {task.title}
                      </span>
                      <StatusText status={task.status} className="truncate text-xs @max-3xl:hidden" />
                      <span className="flex min-w-0 justify-end @max-3xl:hidden" data-task-over-slot>
                        {over && <Badge variant="warn">{t("agents.quota.panel.overBudget")}</Badge>}
                      </span>
                      <span className="min-w-0 truncate text-right text-xs whitespace-nowrap text-dim tabular-nums @max-3xl:hidden" title={limitTip} data-task-estimate>
                        {estText}
                      </span>
                      <span className="min-w-0 truncate text-right text-xs whitespace-nowrap text-dim tabular-nums" title={limitTip}>
                        {usageText(task.tokensUsed)}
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

      {showBind && <BindRunnerModal onClose={() => setShowBind(false)} />}

      {showGuide && spaceId && (
        <Modal title={t("agents.runner.cli.commandGuide")} onClose={() => setShowGuide(false)}>
          <div className="flex min-h-0 flex-1 flex-col gap-4">
            <div className="min-h-0 flex-1 overflow-y-auto p-1 -m-1">
              <AccountPairing spaceId={spaceId} accounts={accounts} />
            </div>
            <div className="flex shrink-0 justify-end">
              <Button variant="plain" onClick={() => setShowGuide(false)}>
                {t("common.close")}
              </Button>
            </div>
          </div>
        </Modal>
      )}

      {removing && (
        <Modal title={t("agents.accounts.removeAgent")} onClose={() => setRemoving(null)}>
          <div className="space-y-4">
            <p className="text-sm text-ink [overflow-wrap:anywhere]">{t("agents.accounts.removeAgentConfirm", { name: removing.name })}</p>
            <ErrorText error={remove.error} />
            <div className="flex justify-end gap-2">
              <Button variant="plain" onClick={() => setRemoving(null)}>
                {t("common.cancel")}
              </Button>
              <Button variant="danger" disabled={remove.isPending} onClick={() => remove.mutate(removing)} data-remove-agent-confirm>
                {t("agents.accounts.removeAgent")}
              </Button>
            </div>
          </div>
        </Modal>
      )}

      {deleting && (
        <Modal title={t("agents.accounts.delete")} onClose={() => setDeleting(null)}>
          <div className="space-y-4">
            <p className="text-sm text-ink">{t("agents.accounts.deleteConfirm", { label: deleting.label })}</p>
            {deleting.environment === "isolated" ? (
              <label className="flex items-center gap-2 text-sm text-dim">
                <input type="checkbox" checked={clearConfig} onChange={(e) => setClearConfig(e.target.checked)} className="size-4 accent-accent" />
                <span>{t("agents.accounts.clearConfig")}</span>
              </label>
            ) : (
              <p className="text-xs text-dim">{t("agents.accounts.deleteHostNote")}</p>
            )}
            <div className="flex justify-end gap-2">
              <Button variant="plain" onClick={() => setDeleting(null)}>
                {t("common.cancel")}
              </Button>
              <Button
                variant="danger"
                disabled={act.isPending}
                onClick={() =>
                  act.mutate({
                    id: deleting.id,
                    action: "delete",
                    clearLocalConfig: deleting.environment === "isolated" ? clearConfig : false,
                  })
                }
              >
                {t("agents.accounts.delete")}
              </Button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}

/** One agent with its CLI account, if it has one: the row shows the state, the left and today's tokens; a click shows each model. */
export function AgentRow({
  row: r,
  open,
  onToggle,
  onOpenAgent,
  busy,
  onStartStop,
  onRestart,
  onDelete,
  onRemove,
}: {
  row: Row;
  open: boolean;
  onToggle: () => void;
  onOpenAgent: (identityId: string) => void;
  busy: boolean;
  onStartStop: (a: RunnerAccountInfo) => void;
  onRestart?: (a: RunnerAccountInfo) => void;
  onDelete: (a: RunnerAccountInfo) => void;
  /** Of an agent without a CLI account (joined through MCP); null: not one's own. */
  onRemove: (() => void) | null;
}) {
  const shown = r.shown;
  const paused = pausedOf(r);
  const badge: Badge = r.account?.conflictReason === "account_conflict"
    ? { variant: "bad" as const, label: "agents.accounts.conflict" }
    : r.health === "offline"
      ? { variant: "neutral" as const, label: "agents.offline" }
      : paused
        ? { variant: "warn" as const, label: "agents.accounts.state.paused" }
        : shown?.quota?.state === "signed_out"
          ? { variant: "neutral" as const, label: "agents.quota.signedOut" }
          : shown?.quota?.state === "unknown"
            ? { variant: "neutral" as const, label: "agents.quota.unknown" }
            : { variant: HEALTH[r.health].variant, label: HEALTH[r.health].label };
  const limiting = shown && r.health !== "out" ? limitingWindow(shown.plan, shown.kind) : null;
  const left = limiting?.percent ?? null;
  const leftWindow = limiting?.lowest ?? null;
  const leftDetails = limiting ? quotaWindowDetails(limiting.windows, shown?.quota, left) : "";
  const qText = shown ? quotaText(shown.quota, shown.scope === "conversation") : "";
  const shared = shown?.sharedAccount?.isShared ? shown.sharedAccount : null;
  const env: MessageKey | null = r.account ? (r.account.environment === "host" ? "agents.accounts.env.host" : "agents.accounts.env.isolated") : null;
  const usage = r.entry ? usageToday(r.entry) : [];
  const spent = t("agents.quota.panel.spentToday", { tokens: fmtTokens(r.tokens) });
  const meta = [
    shown?.model ? [shown.model, shown.effort].filter(Boolean).join(" ") : r.account ? r.account.maskedHandle || r.account.machine : kindName(r.kind),
    qText,
    shown?.quota?.resetsAt && t("agents.quota.until", { time: clock(shown.quota.resetsAt) }),
  ].filter(Boolean) as string[];
  const why = shown ? whyNoPlan(shown) : "";
  const expandId = `quota-row-${r.key}`;

  return (
    <li data-agent-row={r.key} data-row-health={r.health}>
      <div className={AGENT_ROW}>
        <div className="flex min-w-0 flex-1">
          {r.entry ? (
            <button type="button" aria-expanded={open} aria-controls={expandId} onClick={onToggle} className="flex min-w-0 flex-1 items-center gap-3 text-left outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset @3xl:gap-4">
              <RowMain row={r} badge={badge} env={env} shared={shared} meta={meta} spent={spent} left={left} leftWindow={leftWindow} leftDetails={leftDetails} usage={usage} />
              <ChevronRight size={16} className={`shrink-0 text-dim transition-transform motion-reduce:transition-none ${open ? "rotate-90" : ""}`} />
            </button>
          ) : (
            <div className="flex min-w-0 flex-1 items-center gap-3 @3xl:gap-4">
              <RowMain row={r} badge={badge} env={env} shared={shared} meta={meta} spent={spent} left={left} leftWindow={leftWindow} leftDetails={leftDetails} usage={usage} />
            </div>
          )}
        </div>
        {r.account && (
          <div className="flex shrink-0 items-center gap-1">
            <IconButton label={r.account.enabled ? t("agents.accounts.stop") : t("agents.accounts.start")} disabled={busy} onClick={() => onStartStop(r.account!)} className="size-8 @3xl:size-9">
              {r.account.enabled ? <Pause size={16} /> : <Play size={16} />}
            </IconButton>
            {onRestart && r.account.environment === "isolated" && (
              <IconButton label={t("agents.accounts.restart")} disabled={busy} onClick={() => onRestart(r.account!)} className="size-8 @3xl:size-9 max-sm:hidden">
                <RotateCw size={15} />
              </IconButton>
            )}
            <IconButton label={t("agents.accounts.delete")} disabled={busy} onClick={() => onDelete(r.account!)} className="size-8 @3xl:size-9">
              <Trash2 size={16} />
            </IconButton>
          </div>
        )}
        {onRemove && (
          <div className="flex shrink-0 items-center gap-1">
            {/* In the place of the pause button of a CLI: the columns stay aligned */}
            <span className="size-8 @3xl:size-9" aria-hidden />
            <IconButton label={t("agents.accounts.removeAgent")} disabled={busy} onClick={onRemove} className="size-8 @3xl:size-9" data-remove-agent>
              <Trash2 size={16} />
            </IconButton>
          </div>
        )}
      </div>

      {open && r.entry && (
        <div id={expandId} className="space-y-5 border-t border-line px-4 py-4 @3xl:px-5">
          {shown && (
            <div className="flex items-center justify-between gap-4">
              <button
                type="button"
                onClick={() => onOpenAgent(r.key)}
                className="min-w-0 truncate text-sm font-semibold text-ink outline-none hover:text-link focus-visible:ring-2 focus-visible:ring-accent"
                title={shown.name}
              >
                {shown.name}
              </button>
            </div>
          )}
          {why ? (
            <p className="text-xs text-dim">{why}</p>
          ) : (
            <ul className={LIMITS} data-row-limits>
              {sortPlanWindows(shown!.plan!.windows, shown!.kind).map((w, i) => (
                <Limit key={`${w.name}-${w.minutes ?? i}`} window={w} />
              ))}
            </ul>
          )}
          <div>
            {usage.length ? <UsageTable list={usage} /> : <p className="text-sm text-dim">{t("agents.usage.none")}</p>}
          </div>
        </div>
      )}
    </li>
  );
}

/** Name, badges and meta on the left; on a wide screen the left and today's tokens, each as a column of its own. */
function RowMain({
  row: r,
  badge,
  env,
  shared,
  meta,
  spent,
  left,
  leftWindow,
  leftDetails,
  usage,
}: {
  row: Row;
  badge: Badge;
  env: MessageKey | null;
  shared: { sharedWith: { userName: string }[]; label: string } | null;
  meta: string[];
  spent: string;
  left: number | null;
  leftWindow: AgentPlanWindow | null;
  leftDetails: string;
  usage: { inputTokens: number; outputTokens: number }[];
}) {
  const input = usage.reduce((s, u) => s + u.inputTokens, 0);
  const output = usage.reduce((s, u) => s + u.outputTokens, 0);
  const leftKind = leftWindow ? quotaWindowKind(leftWindow.minutes) : null;
  const leftBadge = leftWindow ? [quotaWindowScopeLabel(leftWindow.minutes), quotaWindowPeriod(leftWindow.minutes)].filter(Boolean).join(" ") : "";
  return (
    <>
      <AgentMark kind={r.kind} size={32} agent={r.shown ?? undefined} />
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-center gap-1.5 @3xl:gap-2">
          <span className="truncate text-sm font-semibold text-ink" title={r.name}>
            {r.name}
          </span>
          {env && <Badge variant="neutral" className="@max-xl:hidden">{t(env)}</Badge>}
          <Badge variant={badge.variant}>{t(badge.label)}</Badge>
          {shared && <Badge variant="neutral" className="@max-xl:hidden">{t("agents.quota.sharedAccount.badge", { count: shared.sharedWith.length })}</Badge>}
        </span>
        <span className="mt-1 flex min-w-0 gap-2 text-xs text-dim @3xl:gap-3">
          {env && <span className="shrink-0 @xl:hidden">{t(env)}</span>}
          {meta.map((item) => (
            <span key={item} className="truncate">
              {item}
            </span>
          ))}
          <span className="truncate tabular-nums @3xl:hidden">{spent}</span>
        </span>
      </span>
      {left !== null && (
        <span className="hidden w-40 shrink-0 @3xl:block" title={leftDetails || undefined} data-left-cell>
          <span className="flex items-center justify-between gap-2 text-xs tabular-nums">
            <span className="truncate font-medium text-ink" data-left>
              {leftText(left)}
            </span>
            {leftBadge && (
              <span
                data-left-window={leftKind ?? undefined}
                className={`shrink-0 rounded px-1.5 text-xs leading-4 ${
                  leftKind === "weekly" ? "border border-line bg-card font-medium text-ink" : "bg-fill text-dim"
                }`}
              >
                {leftBadge}
              </span>
            )}
          </span>
          <Progress value={left} low={left <= LOW} aria-hidden className="mt-2" />
        </span>
      )}
      {r.entry && (
        <span className="hidden w-56 shrink-0 flex-col items-end gap-1 text-xs text-dim tabular-nums @3xl:flex" data-today-cell>
          <span className="truncate">{spent}</span>
          {(input > 0 || output > 0) && (
            <span className="flex gap-2">
              <Badge variant="neutral">{`${t("agents.usage.input")} ${fmtTokens(input)}`}</Badge>
              <Badge variant="neutral">{`${t("agents.usage.output")} ${fmtTokens(output)}`}</Badge>
            </span>
          )}
        </span>
      )}
    </>
  );
}

/** Tells a new CLI account how to sign in to this space; the pairing code is kept on the server side. */
function AccountPairing({ spaceId, accounts }: { spaceId: string; accounts: RunnerAccountInfo[] }) {
  const qc = useQueryClient();
  const pairing = useQuery({
    queryKey: ["agent-pairing", spaceId, "accounts"],
    queryFn: async () =>
      (
        await api<{ pairing: NewAgentPairing }>(spacePath(spaceId, "/pairings"), {
          method: "POST",
          body: { spaceIds: [spaceId], newSpaces: true, multiUse: true },
        })
      ).pairing,
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const pairingId = pairing.data?.id;
  const pairingLive = useQuery({
    queryKey: ["agents", spaceId, "pairing", pairingId],
    queryFn: async () => (await api<{ pairing: AgentPairing }>(spacePath(spaceId, `/pairings/${pairingId}`))).pairing,
    enabled: !!pairingId && !pairing.isFetching,
    gcTime: 0,
    refetchInterval: 3000,
  });
  const pairingStatus = pairingLive.data?.status ?? "waiting";
  useEffect(() => {
    if (pairingStatus === "expired" || pairingStatus === "connected" || pairingLive.isError) {
      void qc.invalidateQueries({ queryKey: ["agent-pairing", spaceId, "accounts"] });
    }
  }, [spaceId, pairingStatus, pairingLive.isError, qc]);
  const pairingCode =
    pairing.isFetching || pairingStatus === "expired" || pairingStatus === "connected" || pairingLive.isError
      ? null
      : pairingCodeFromCommand(pairing.data?.command);
  return (
    <RunnerGuide
      accounts={accounts}
      pairingCode={pairingCode}
      pairingLoading={pairing.isFetching}
      onRefreshPairing={() => void qc.invalidateQueries({ queryKey: ["agent-pairing", spaceId, "accounts"] })}
      compact
    />
  );
}

function Section({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section>
      <div className="flex h-9 items-center justify-between gap-2 @3xl:gap-4">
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
      <p className="w-28 truncate text-right text-xs text-dim tabular-nums @sm:w-40" role="status" title={text || undefined}>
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

/** The panel while it loads: its titles as they will be, grey bars for what isn't known yet. */
export function QuotaSkeleton() {
  const [rows] = useState(lastRows);
  return (
    <div className={BODY}>
      <div className={COLUMN}>
        <dl className={METRICS}>
          <div className={METRIC}>
            <dt className="truncate text-xs text-dim">{t("agents.runner.metric")}</dt>
            <dd className="flex h-9 items-center">
              <SkeletonBar className="h-6 w-16" />
            </dd>
          </div>
          {(["available", "limited", "tokensToday"] as const).map((key) => (
            <div key={key} className={METRIC}>
              <dt className="truncate text-xs text-dim">{t(`agents.quota.panel.${key}`)}</dt>
              <dd className="flex h-9 items-center">
                <SkeletonBar className="h-6 w-20" />
              </dd>
            </div>
          ))}
        </dl>
        <Section title={t("agents.runner.section")}>
          <RunnerControlSkeleton />
        </Section>
        {rows.plans + rows.bare > 0 && (
          <Section title={t("agents.plan")} action={<SkeletonBar className="h-3 w-28" />}>
            <PlanSkeleton rows={rows.plans} bare={rows.bare} />
          </Section>
        )}
        <Section title={t("agents.quota.panel.agents")}>
          <div className={`${cardClass} divide-y divide-line`}>
            {Array.from({ length: rows.agents }, (_, i) => (
              <div key={i} className={AGENT_ROW}>
                <SkeletonBar className="size-8" />
                <div className="min-w-0 flex-1 space-y-2">
                  <SkeletonBar className="h-3 w-40" />
                  <SkeletonBar className="h-3 w-28" />
                </div>
                <SkeletonBar className="h-1 w-40 @max-3xl:hidden" />
                <SkeletonBar className="h-3 w-36 @max-3xl:hidden" />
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
                    <SkeletonBar className="h-3 w-12 @max-3xl:hidden" />
                    <span className="@max-3xl:hidden" />
                    <SkeletonBar className="ml-auto h-3 w-16 @max-3xl:hidden" />
                    <SkeletonBar className="ml-auto h-3 w-20" />
                    <span className="@max-3xl:hidden" />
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
