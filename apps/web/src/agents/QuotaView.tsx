import { useEffect, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { ChevronRight, KeyRound, MessageSquare, Pause, Play, Plus, RefreshCw, RotateCcw, RotateCw, Trash2 } from "lucide-react";
import {
  dateTimeFormat,
  isApiKeyAccountLabel,
  LOW,
  type MessageKey,
  planWithoutApiKeyWindows,
  sortPlanWindows,
  TASKS_AT_ONCE,
  t,
  type AgentCliKind,
  type AgentDispatchQuotaThreshold,
  type AgentInfo,
  type AgentKind,
  type AgentPlanWindow,
  type AgentTaskInfo,
  type PersonalRunnerInfo,
  type RunnerAccountInfo,
} from "@nootion/shared";
import { SkeletonBar } from "../components/Skeleton";
import { ErrorText, Modal } from "../components/ui";
import { api } from "../lib/api";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Empty } from "../ui/empty";
import { Progress } from "../ui/progress";
import { spacePath, type AgentInSpaces, type AgentSpace } from "./data";
import {
  AgentMark,
  Ago,
  cardClass,
  clock,
  IconButton,
  kindName,
  limitingWindow,
  Picker,
  quotaText,
  quotaWindowDetails,
  quotaWindowKind,
  quotaWindowPeriod,
  quotaWindowScopeLabel,
} from "./parts";
import { leftText, Limit, whyNoPlan } from "./PlanUsage";
import {
  BindRunnerModal,
  groupAccountsByRunnerAndCli,
  healthOfAgent,
  RemoteLoginModal,
  RunnerAccountBlock,
  RunnerControlSection,
  RunnerControlSkeleton,
  ThresholdModal,
  usePersonalRunners,
  type QuotaHealth,
  type UnifiedAccountRow,
} from "./RunnerControlSection";
import { fmtTokens, UsageTable, usageToday } from "./Usage";
import { McpAccessRow } from "./ConnectAgents";
import { canChooseEffort, canChooseModel, EffortPicker, ModelPicker } from "./ModelPicker";
import { visibleCli } from "./cliOrder";

export const healthOf = healthOfAgent;

type BadgeStyle = { variant: "neutral" | "good" | "warn" | "bad"; label: MessageKey };

const HEALTH: Record<QuotaHealth, BadgeStyle> = {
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
const pausedOf = (r: Pick<Row, "shown" | "account">) => !!r.shown?.paused || (!!r.account && !r.account.enabled);

/**
 * Unified Accounts & Quota page organized strictly as `Runner -> CLI Type -> Account -> Quota`.
 * Removes duplicate standalone quota/account tables and legacy terminal pairing entries.
 */
export function QuotaView({
  team,
  spaces,
  onOpenAgent,
  onOpenChat,
}: {
  team: AgentInSpaces[];
  tasks?: AgentTaskInfo[];
  spaces: AgentSpace[];
  onOpenAgent: (identityId: string) => void;
  onOpenChat?: () => void;
  /** Kept optional for caller compatibility; Runner binding is handled directly here. */
  onConnect?: (() => void) | null;
}) {
  const qc = useQueryClient();
  const spaceId = spaces[0]?.spaceId ?? null;
  const userId = spaces[0]?.userId ?? null;
  const [showBind, setShowBind] = useState(false);
  const [deleting, setDeleting] = useState<RunnerAccountInfo | null>(null);
  const [clearConfig, setClearConfig] = useState(false);
  const [removing, setRemoving] = useState<AgentInfo | null>(null);
  const [thresholdTarget, setThresholdTarget] = useState<UnifiedAccountRow | null>(null);
  const [disconnectedOpen, setDisconnectedOpen] = useState(false);
  const [restoring, setRestoring] = useState<{ account: RunnerAccountInfo; runner: PersonalRunnerInfo } | null>(null);
  const [purging, setPurging] = useState<RunnerAccountInfo | null>(null);
  const [terminalOpen, setTerminalOpen] = useState(false);
  const [editingCliId, setEditingCliId] = useState<string | null>(null);
  const [archivedOpen, setArchivedOpen] = useState(false);

  const runnersQuery = usePersonalRunners();
  const personalRunners = runnersQuery.data?.runners ?? [];
  const onlineRunners = personalRunners.filter((r) => r.status === "online").length;

  const accountsQuery = useQuery({
    queryKey: ["runner-accounts", spaceId],
    queryFn: () => api<{ accounts: RunnerAccountInfo[] }>(spacePath(spaceId!, "/runner-accounts")),
    enabled: !!spaceId,
  });
  /** Hidden CLI kinds stay in storage; this page only lists the four visible CLIs. */
  const accounts = (accountsQuery.data?.accounts ?? []).filter((account) => visibleCli(account.kind));

  const invalidateAccounts = () => {
    void qc.invalidateQueries({ queryKey: ["runner-accounts", spaceId] });
    void qc.invalidateQueries({ queryKey: ["personal-runners"] });
    void qc.invalidateQueries({ predicate: ({ queryKey: k }) => k[0] === "agents" });
  };

  const act = useMutation({
    mutationFn: (vars: { id: string; action: "start" | "stop" | "restart" | "delete" | "purge"; clearLocalConfig?: boolean }) =>
      api<{ account: RunnerAccountInfo }>(spacePath(spaceId!, `/runner-accounts/${vars.id}/action`), {
        method: "POST",
        body: { action: vars.action, ...(vars.clearLocalConfig !== undefined ? { clearLocalConfig: vars.clearLocalConfig } : {}) },
      }),
    onSuccess: () => {
      setDeleting(null);
      setPurging(null);
      setClearConfig(false);
      invalidateAccounts();
    },
  });

  const saveThreshold = useMutation({
    mutationFn: async (vars: { row: UnifiedAccountRow; value: AgentDispatchQuotaThreshold }) => {
      if (vars.row.account && spaceId) {
        return api<{ account: RunnerAccountInfo }>(spacePath(spaceId, `/runner-accounts/${vars.row.account.id}/threshold`), {
          method: "PUT",
          body: vars.value,
        });
      }
      if (vars.row.shown) {
        return api<{ agent: AgentInfo }>(spacePath(vars.row.shown.spaceId, `/${vars.row.shown.id}`), {
          method: "PATCH",
          body: { dispatchQuotaThreshold: vars.value },
        });
      }
      throw new Error("No target account or agent to update.");
    },
    onSuccess: () => {
      setThresholdTarget(null);
      invalidateAccounts();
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

  const renameAccount = useMutation({
    mutationFn: (vars: { row: UnifiedAccountRow; name: string }) => {
      if (!vars.row.shown) throw new Error("No agent to rename.");
      return api(spacePath(vars.row.shown.spaceId, `/${vars.row.shown.id}`), { method: "PATCH", body: { name: vars.name } });
    },
    onSuccess: () => {
      void qc.invalidateQueries({ predicate: ({ queryKey: k }) => k[0] === "agents" });
      invalidateAccounts();
    },
  });

  const visibleTeam = team.filter((entry) => visibleCli(entry.agent.kind));
  const grouped = groupAccountsByRunnerAndCli(personalRunners, visibleTeam, accounts);
  const rows = grouped.allRows;
  const editingCli =
    (editingCliId &&
      (team.find((entry) => entry.id === editingCliId || entry.agent.identityId === editingCliId)?.agent ??
        rows.find((row) => row.shown && (row.shown.identityId === editingCliId || row.shown.id === editingCliId))?.shown ??
        grouped.removed.find((row) => row.shown && (row.shown.identityId === editingCliId || row.shown.id === editingCliId))?.shown)) ||
    null;

  /** Saves the CLI model, effort, presets, concurrency, or duty and keeps the dialog on the live agent record. */
  const saveCli = useMutation({
    mutationFn: (change: { model?: string; effort?: string; presets?: AgentInfo["presets"]; tasksAtOnce?: number; duty?: string }) => {
      if (!editingCli) throw new Error("No CLI to update.");
      return api(spacePath(editingCli.spaceId, `/${editingCli.id}`), { method: "PATCH", body: change });
    },
    onSuccess: () => {
      void qc.invalidateQueries({ predicate: ({ queryKey: k }) => k[0] === "agents" });
    },
  });

  /** Saves a new agent name and keeps the editor open when the server refuses it. */
  const saveRename = (row: UnifiedAccountRow, name: string) => renameAccount.mutateAsync({ row, name });

  /** Disconnected agents and removed accounts; the server leaves out those that never signed in nor worked. */
  const disconnected = accounts.filter((account) => account.deletedAt);
  /** Where such an agent signs in again: its own runner when that is online, else any other. */
  const runnerToRestore = (account: RunnerAccountInfo) => {
    const online = personalRunners.filter((r) => r.status === "online");
    return online.find((r) => r.id === account.runnerId) ?? online.find((r) => r.machine === account.machine) ?? online[0];
  };
  const chatAgents = team.filter((a) => a.agent.scope === "conversation" && visibleCli(a.agent.kind));
  const archivedCli = grouped.removed;

  const totalTokens = rows.reduce((s, r) => s + r.tokens, 0);
  // Only what is online, not paused, not limited, and not held by its own threshold counts as available.
  const availableCount = rows.filter((r) => r.health === "ok" && !pausedOf(r) && !r.thresholdReached).length;
  const limitedCount = rows.filter((r) => r.health === "low" || r.health === "out" || r.thresholdReached).length;

  const global = team.filter((a) => a.agent.scope !== "conversation");
  const [agentsCount, tasksCount] = [rows.length, 0];
  useEffect(() => {
    try {
      localStorage.setItem(ROWS_KEY, JSON.stringify({ plans: 0, bare: 0, agents: agentsCount, tasks: tasksCount }));
    } catch {}
  }, [agentsCount, tasksCount]);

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
              {global.length > 0 && <RefreshPlans agents={global} />}
              {personalRunners.length > 0 && (
                <Button size="sm" aria-label={t("agents.runner.bind")} title={t("agents.runner.bind")} onClick={() => setShowBind(true)} data-bind-runner-btn>
                  <Plus size={15} />
                  <span className="@max-sm:hidden">{t("agents.runner.bind")}</span>
                </Button>
              )}
            </div>
          }
        >
          <RunnerControlSection
            runnersQuery={runnersQuery}
            byRunner={grouped.byRunner}
            onOpenBind={() => setShowBind(true)}
            spaceId={spaceId}
            userId={userId}
            accountsLoaded={accountsQuery.isSuccess}
            busyAccount={act.isPending || remove.isPending || saveThreshold.isPending}
            onOpenAgent={onOpenAgent}
            onStartStop={(a) => act.mutate({ id: a.id, action: a.enabled ? "stop" : "start" })}
            onRestartAccount={(a) => act.mutate({ id: a.id, action: "restart" })}
            onDeleteAccount={(a) => {
              setClearConfig(a.environment === "isolated");
              setDeleting(a);
            }}
            onRemoveAgent={(a) => {
              remove.reset();
              setRemoving(a);
            }}
            onEditThreshold={(row) => {
              saveThreshold.reset();
              setThresholdTarget(row);
            }}
            onRenameAccount={(row, name) => saveRename(row, name)}
            onEditCli={(row) => {
              if (!row.shown) return;
              saveCli.reset();
              setEditingCliId(row.shown.identityId);
            }}
          />
        </Section>

        <Section
          title={t("agents.quota.access")}
          action={
            <Button asChild size="sm" variant="plain">
              <Link to="/account#api" data-manage-keys>
                <KeyRound size={16} />
                {t("agents.quota.manageKeys")}
              </Link>
            </Button>
          }
        >
          <div className={`${cardClass} divide-y divide-line overflow-hidden`}>
            <McpAccessRow projectId={null} />
            <div data-terminal-access>
              <button
                type="button"
                className="flex h-12 w-full items-center gap-2 px-4 text-left text-sm text-ink outline-none hover:bg-fill focus-visible:ring-2 focus-visible:ring-accent"
                aria-expanded={terminalOpen}
                onClick={() => setTerminalOpen((open) => !open)}
                data-terminal-toggle
              >
                <ChevronRight size={16} className={`shrink-0 text-dim transition-transform motion-reduce:transition-none ${terminalOpen ? "rotate-90" : ""}`} />
                <span className="min-w-0 flex-1 truncate">{t("agents.quota.terminal")}</span>
              </button>
              {terminalOpen && (
                <div className="border-t border-line px-4 py-3">
                  <BindRunnerModal embedded onClose={() => setTerminalOpen(false)} />
                </div>
              )}
            </div>
          </div>
        </Section>

        <Section title={t("agents.quota.chatAgents")}>
          {chatAgents.length ? (
            <ul className={`${cardClass} min-h-14 divide-y divide-line overflow-hidden`} data-chat-agents>
              {chatAgents.map((a) => (
                <li key={a.id} className="flex h-14 min-w-0 items-center gap-3 px-4" data-chat-agent={a.id}>
                  <AgentMark kind={a.agent.kind} size={24} agent={a.agent} />
                  <button
                    type="button"
                    className="min-w-0 flex-1 truncate text-left text-sm font-medium text-ink outline-none hover:text-link focus-visible:ring-2 focus-visible:ring-accent"
                    title={a.agent.name}
                    onClick={() => onOpenAgent(a.id)}
                  >
                    {a.agent.name}
                  </button>
                  {a.agent.ownerUserId === userId && (
                    <IconButton
                      label={t("agents.accounts.removeAgent")}
                      className="size-8"
                      onClick={() => {
                        remove.reset();
                        setRemoving(a.agent);
                      }}
                      data-chat-agent-remove={a.id}
                    >
                      <Trash2 size={15} />
                    </IconButton>
                  )}
                </li>
              ))}
            </ul>
          ) : (
            <div className={`${cardClass} overflow-hidden`} data-chat-agents-empty>
              <Empty
                icon={MessageSquare}
                title={t("agents.quota.chatAgentsEmpty")}
                action={
                  onOpenChat ? (
                    <Button onClick={onOpenChat} data-chat-agents-go>
                      {t("agents.quota.chatAgentsGo")}
                    </Button>
                  ) : null
                }
              />
            </div>
          )}
        </Section>

        {/* Legacy / unattached accounts compatibility section (shown only when unmatched accounts exist) */}
        {grouped.unattached.length > 0 && (
          <Section title={t("agents.quota.unattached")}>
            <ul className={`${cardClass} divide-y divide-line overflow-hidden`} data-unattached-accounts>
              {grouped.unattached.map((row) => (
                <RunnerAccountBlock
                  key={row.key}
                  row={row}
                  busy={act.isPending || remove.isPending || saveThreshold.isPending}
                  onOpenAgent={onOpenAgent}
                  onStartStop={(a) => act.mutate({ id: a.id, action: a.enabled ? "stop" : "start" })}
                  onRestart={(a) => act.mutate({ id: a.id, action: "restart" })}
                  onDelete={(a) => {
                    setClearConfig(a.environment === "isolated");
                    setDeleting(a);
                  }}
                  onRemove={
                    accountsQuery.isSuccess && !row.account && row.shown?.ownerUserId === userId
                      ? () => {
                          remove.reset();
                          setRemoving(row.shown);
                        }
                      : null
                  }
                  onEditThreshold={() => {
                    saveThreshold.reset();
                    setThresholdTarget(row);
                  }}
                  onRename={row.shown ? (name) => saveRename(row, name) : undefined}
                />
              ))}
            </ul>
          </Section>
        )}

        {archivedCli.length > 0 && (
          <Section title={t("agents.quota.archivedCli")}>
            <div className={`${cardClass} overflow-hidden`} data-archived-cli>
              <button
                type="button"
                className="flex h-12 w-full items-center gap-2 px-4 text-left text-sm text-ink outline-none hover:bg-fill focus-visible:ring-2 focus-visible:ring-accent"
                aria-expanded={archivedOpen}
                onClick={() => setArchivedOpen((open) => !open)}
                data-archived-cli-toggle
              >
                <ChevronRight size={16} className={`shrink-0 text-dim transition-transform motion-reduce:transition-none ${archivedOpen ? "rotate-90" : ""}`} />
                <span className="min-w-0 flex-1 truncate">{t("agents.quota.archivedCli")}</span>
                <span className="shrink-0 text-xs text-dim tabular-nums">{archivedCli.length}</span>
              </button>
              {archivedOpen && (
                <ul className="divide-y divide-line border-t border-line">
                  {archivedCli.map((row) => (
                    <li key={row.key} className="flex h-14 min-w-0 items-center gap-3 px-4" data-archived-cli-row={row.key}>
                      <AgentMark kind={row.kind} size={24} agent={row.shown ?? undefined} />
                      <button
                        type="button"
                        className="min-w-0 flex-1 truncate text-left text-sm font-medium text-ink outline-none hover:text-link focus-visible:ring-2 focus-visible:ring-accent"
                        title={row.name}
                        onClick={() => onOpenAgent(row.key)}
                      >
                        {row.name}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </Section>
        )}

        <Section title={t("agents.quota.disconnected")}>
          <div className={`${cardClass} overflow-hidden`} data-disconnected-accounts>
              <button
                type="button"
                className="flex h-12 w-full items-center gap-2 px-4 text-left text-sm text-ink outline-none hover:bg-fill focus-visible:ring-2 focus-visible:ring-accent"
                aria-expanded={disconnectedOpen}
                onClick={() => setDisconnectedOpen((open) => !open)}
                data-disconnected-toggle
              >
                <ChevronRight size={16} className={`shrink-0 text-dim transition-transform motion-reduce:transition-none ${disconnectedOpen ? "rotate-90" : ""}`} />
                <span className="min-w-0 flex-1 truncate">{t("agents.quota.disconnected")}</span>
                <span className="shrink-0 text-xs text-dim tabular-nums">{disconnected.length}</span>
              </button>
              {disconnectedOpen && !disconnected.length && (
                <p className="flex h-14 items-center border-t border-line px-4 text-sm text-dim">{t("agents.quota.disconnectedEmpty")}</p>
              )}
              {disconnectedOpen && disconnected.length > 0 && (
                <ul className="divide-y divide-line border-t border-line">
                  {disconnected.map((account) => {
                    const agent = account.agentId ? spaces.flatMap((space) => space.allAgents).find((item) => item.id === account.agentId) : null;
                    const shownName = agent?.name || account.agentName || account.label;
                    // Deleting also takes the account off its computer; disconnecting only ends the agent's access.
                    const deleted = account.desiredAction === "delete";
                    const restoreOn = account.identityId ? runnerToRestore(account) : undefined;
                    const lastUsed = account.lastHeartbeatAt || account.deletedAt || account.updatedAt;
                    const renameRow = agent
                      ? {
                          key: agent.identityId,
                          name: agent.name,
                          kind: agent.kind,
                          shown: agent,
                          entry: null,
                          account,
                          runnerId: account.runnerId ?? null,
                          machine: account.machine,
                          tokens: 0,
                          health: "offline" as const,
                          threshold: agent.dispatchQuotaThreshold ?? { enabled: false, minRemainingPercent: 15 },
                          thresholdReached: false,
                        }
                      : null;
                    return (
                      <li key={account.id} className="flex h-14 min-w-0 items-center gap-3 px-4" data-disconnected-account={account.id}>
                        <div className="min-w-0 flex-1">
                          {renameRow && agent?.ownerUserId === userId ? (
                            <RemovedRename
                              name={shownName}
                              busy={renameAccount.isPending}
                              onRename={(name) => saveRename(renameRow, name)}
                            />
                          ) : (
                            <p className="truncate text-sm font-medium text-ink" title={shownName}>
                              {shownName}
                            </p>
                          )}
                          <p className="flex min-w-0 items-center gap-2 truncate text-xs text-dim" title={account.maskedHandle ?? kindName(account.kind)}>
                            <span className="truncate">{account.maskedHandle || kindName(account.kind)}</span>
                            {lastUsed && (
                              <span className="shrink-0 tabular-nums">
                                {t("agents.quota.lastUsed", { date: dateTimeFormat({ dateStyle: "medium" }).format(new Date(lastUsed)) })}
                              </span>
                            )}
                          </p>
                        </div>
                        <Badge variant="neutral" data-disconnected-state={deleted ? "removed" : "disconnected"}>
                          {t(deleted ? "agents.quota.stateRemoved" : "agents.quota.stateDisconnected")}
                        </Badge>
                        {account.ownerUserId === userId && (
                          <IconButton
                            label={t(restoreOn ? "agents.quota.restore" : "agents.quota.restoreOffline")}
                            disabled={!restoreOn}
                            className="size-8"
                            onClick={() => restoreOn && setRestoring({ account, runner: restoreOn })}
                            data-removed-restore={account.id}
                          >
                            <RotateCcw size={16} />
                          </IconButton>
                        )}
                        {account.ownerUserId === userId && (
                          <IconButton
                            label={t("agents.quota.purge")}
                            disabled={act.isPending}
                            className="size-8"
                            onClick={() => {
                              act.reset();
                              setPurging(account);
                            }}
                            data-removed-purge={account.id}
                          >
                            <Trash2 size={15} />
                          </IconButton>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
              <ErrorText error={renameAccount.error || act.error} />
          </div>
        </Section>
      </div>

      {restoring && (
        <RemoteLoginModal
          runner={restoring.runner}
          kind={restoring.account.kind as AgentCliKind}
          spaceId={spaceId}
          restore={{ identityId: restoring.account.identityId!, name: restoring.account.agentName || restoring.account.label }}
          onClose={() => {
            setRestoring(null);
            invalidateAccounts();
          }}
        />
      )}

      {showBind && <BindRunnerModal onClose={() => setShowBind(false)} />}

      {editingCli && (
        <Modal title={t("agents.quota.cliEdit")} onClose={() => setEditingCliId(null)}>
          <div className="space-y-3" data-cli-edit-modal={editingCli.identityId}>
            {canChooseModel(editingCli) && (
              <ModelPicker
                setsDefault
                agent={editingCli}
                disabled={saveCli.isPending}
                onChange={(change) => saveCli.mutate(change)}
              />
            )}
            {canChooseEffort(editingCli) && (
              <EffortPicker
                agent={editingCli}
                disabled={saveCli.isPending}
                onChange={(change) => saveCli.mutate(change)}
              />
            )}
            {editingCli.tuning && (canChooseModel(editingCli) || canChooseEffort(editingCli)) && (
              <div className="space-y-2" data-cli-edit-presets="">
                <p className="text-xs font-medium text-ink">{t("agents.presets")}</p>
                {(
                  [
                    ["simple", "agents.presets.simple"],
                    ["complex", "agents.presets.complex"],
                  ] as const
                ).map(([tier, labelKey]) => {
                  const preset = editingCli.presets?.[tier] ?? { model: "", effort: "" };
                  const presetAgent = { ...editingCli, model: preset.model, effort: preset.effort };
                  return (
                    <div key={tier} className="flex min-h-11 flex-wrap items-center gap-2" data-cli-edit-preset={tier}>
                      <span className="shrink-0 text-sm text-ink">{t(labelKey)}</span>
                      <span className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-2">
                        {canChooseModel(presetAgent) && (
                          <ModelPicker
                            agent={presetAgent}
                            usual={editingCli.model}
                            disabled={saveCli.isPending}
                            onChange={(change) => saveCli.mutate({ presets: { [tier]: { model: change.model ?? preset.model, effort: change.effort ?? preset.effort } } })}
                          />
                        )}
                        {canChooseEffort(presetAgent) && (
                          <EffortPicker
                            agent={presetAgent}
                            disabled={saveCli.isPending}
                            onChange={(change) => saveCli.mutate({ presets: { [tier]: { model: change.model ?? preset.model, effort: change.effort ?? preset.effort } } })}
                          />
                        )}
                      </span>
                    </div>
                  );
                })}
              </div>
            )}
            <label className="flex min-h-11 items-center justify-between gap-3 text-sm text-ink">
              <span>{t("agents.atOnce")}</span>
              <Picker
                bare
                arrow
                disabled={saveCli.isPending}
                label={t("agents.atOnce")}
                options={Array.from({ length: TASKS_AT_ONCE.max }, (_, i) => ({ value: `${i + 1}`, label: i ? `${i + 1}` : t("agents.atOnce.one") }))}
                value={`${editingCli.tasksAtOnce || 1}`}
                onChange={([n]) => saveCli.mutate({ tasksAtOnce: Number(n) })}
              />
            </label>
            <label className="block space-y-1 text-sm text-ink">
              <span>{t("agents.team.duty")}</span>
              <textarea
                key={editingCli.identityId}
                defaultValue={editingCli.duty}
                maxLength={500}
                rows={3}
                disabled={saveCli.isPending}
                className="w-full rounded-lg border border-line bg-card px-3 py-2 text-sm text-ink outline-none focus-visible:ring-2 focus-visible:ring-accent"
                data-cli-edit-duty=""
                onBlur={(event) => {
                  const duty = event.currentTarget.value.trim();
                  if (duty !== editingCli.duty) saveCli.mutate({ duty });
                }}
              />
            </label>
            <ErrorText error={saveCli.error} />
            {saveCli.isError && saveCli.variables && (
              <div className="flex justify-end">
                <Button size="sm" disabled={saveCli.isPending} onClick={() => saveCli.mutate(saveCli.variables!)} data-cli-edit-retry>
                  {t("connectors.retry")}
                </Button>
              </div>
            )}
          </div>
        </Modal>
      )}

      {thresholdTarget && (
        <ThresholdModal
          row={thresholdTarget}
          saving={saveThreshold.isPending}
          error={saveThreshold.error}
          onSave={(value) => saveThreshold.mutate({ row: thresholdTarget, value })}
          onClose={() => setThresholdTarget(null)}
        />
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

      {purging && (
        <Modal title={t("agents.quota.purge")} onClose={() => setPurging(null)}>
          <div className="space-y-4">
            <p className="text-sm text-ink [overflow-wrap:anywhere]">
              {t("agents.quota.purgeConfirm", { name: purging.agentName || purging.label })}
            </p>
            <ErrorText error={act.error} />
            <div className="flex justify-end gap-2">
              <Button variant="plain" onClick={() => setPurging(null)}>
                {t("common.cancel")}
              </Button>
              <Button
                variant="danger"
                disabled={act.isPending}
                onClick={() => act.mutate({ id: purging.id, action: "purge" })}
                data-removed-purge-confirm
              >
                {t("agents.quota.purge")}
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

/** Exported standalone account row preserved for compatibility with existing unit tests. */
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
  onRemove: (() => void) | null;
}) {
  const shown = r.shown;
  const paused = pausedOf(r);
  const badge: BadgeStyle =
    r.account?.conflictReason === "account_conflict"
      ? { variant: "bad", label: "agents.accounts.conflict" }
      : r.health === "offline"
        ? { variant: "neutral", label: "agents.offline" }
        : paused
          ? { variant: "warn", label: "agents.accounts.state.paused" }
          : shown?.quota?.state === "signed_out"
            ? { variant: "neutral", label: "agents.quota.signedOut" }
            : shown?.quota?.state === "unknown"
              ? { variant: "neutral", label: "agents.quota.unknown" }
              : HEALTH[r.health];
  const keyAccount = isApiKeyAccountLabel(r.account?.maskedHandle, r.account?.label, r.name, shown?.name, shown?.plan?.account?.label);
  const shownPlan = keyAccount
    ? planWithoutApiKeyWindows(shown?.plan ?? r.account?.plan ?? null, r.account?.maskedHandle, r.account?.label, r.name, shown?.name, shown?.plan?.account?.label)
    : (shown?.plan ?? null);
  const keyWindows = keyAccount ? (shownPlan?.windows ?? []) : [];
  const limiting = shown && r.health !== "out" && (!keyAccount || keyWindows.length) ? limitingWindow(shownPlan, shown.kind) : null;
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
  const why = keyAccount ? (keyWindows.length ? "" : t("agents.plan.empty")) : shown ? whyNoPlan(shown) : "";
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
            {onRestart && r.account.environment === "isolated" ? (
              <IconButton label={t("agents.accounts.restart")} disabled={busy} onClick={() => onRestart(r.account!)} className="size-8 @3xl:size-9">
                <RotateCw size={16} />
              </IconButton>
            ) : (
              <span className="size-8 @3xl:size-9" aria-hidden />
            )}
            <IconButton label={t("agents.accounts.delete")} disabled={busy} onClick={() => onDelete(r.account!)} className="size-8 @3xl:size-9">
              <Trash2 size={16} />
            </IconButton>
          </div>
        )}
        {onRemove && (
          <div className="flex shrink-0 items-center gap-1">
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
              {sortPlanWindows(shownPlan?.windows ?? [], shown!.kind).map((w, i) => (
                <Limit key={`${w.name}-${w.minutes ?? i}`} window={w} plan={shownPlan} quota={shown?.quota} />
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
  badge: BadgeStyle;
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
      <span className="hidden w-40 shrink-0 @3xl:block" title={leftDetails || undefined} data-left-cell>
        {left !== null && (
          <>
            <span className="flex items-center justify-between gap-2 text-xs tabular-nums">
              <span className="truncate font-medium text-ink" data-left>
                {leftText(left)}
              </span>
              {leftBadge && (
                <span
                  data-left-window={leftKind ?? undefined}
                  className={`shrink-0 rounded px-1.5 text-xs leading-4 ${
                    leftKind === "weekly" || leftKind === "monthly" ? "border border-line bg-card font-medium text-ink" : "bg-fill text-dim"
                  }`}
                >
                  {leftBadge}
                </span>
              )}
            </span>
            <Progress value={left} low={left <= LOW} aria-hidden className="mt-2" />
          </>
        )}
      </span>
      <span className="hidden w-56 shrink-0 flex-col items-end gap-1 text-xs text-dim tabular-nums @3xl:flex" data-today-cell>
        {r.entry && (
          <>
            <span className="truncate">{spent}</span>
            {(input > 0 || output > 0) && (
              <span className="flex gap-2">
                <Badge variant="neutral">{`${t("agents.usage.input")} ${fmtTokens(input)}`}</Badge>
                <Badge variant="neutral">{`${t("agents.usage.output")} ${fmtTokens(output)}`}</Badge>
              </span>
            )}
          </>
        )}
      </span>
    </>
  );
}

/** Click the removed agent's name to rename it, so a later login can reuse the old name. */
function RemovedRename({ name, busy, onRename }: { name: string; busy: boolean; onRename: (name: string) => void | Promise<unknown> }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(name);
  if (!editing) {
    return (
      <button
        type="button"
        disabled={busy}
        className="block max-w-full truncate text-left text-sm font-medium text-ink outline-none hover:text-link focus-visible:ring-2 focus-visible:ring-accent"
        title={t("agents.accounts.rename")}
        onClick={() => {
          setDraft(name);
          setEditing(true);
        }}
        data-removed-rename
      >
        {name}
      </button>
    );
  }
  return (
    <form
      className="flex h-8 shrink-0 items-center gap-1"
      onSubmit={(event) => {
        event.preventDefault();
        const next = draft.trim();
        if (!next || next === name) {
          setEditing(false);
          return;
        }
        void Promise.resolve(onRename(next)).then(
          () => setEditing(false),
          () => undefined,
        );
      }}
    >
      <input
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            setEditing(false);
          }
        }}
        className="h-8 w-28 rounded-lg border border-line bg-canvas px-2 text-xs text-ink outline-none focus-visible:ring-2 focus-visible:ring-accent"
        maxLength={80}
        autoFocus
        data-removed-rename-input
      />
      <Button size="sm" type="submit" disabled={busy || !draft.trim()} className="h-8 px-2">
        {t("common.save")}
      </Button>
    </form>
  );
}

function Section({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section>
      <div className="flex h-9 min-w-0 items-center justify-between gap-2 @3xl:gap-4">
        <h2 title={title} className="min-w-0 truncate text-base font-semibold tracking-tight text-ink @2xl:text-xl">{title}</h2>
        {action}
      </div>
      <div className="mt-3">{children}</div>
    </section>
  );
}

const ASKED_MS = 20_000;

function RefreshPlans({ agents }: { agents: AgentInSpaces[] }) {
  const qc = useQueryClient();
  const checkedAt = (a: AgentInSpaces) => a.agent.planCheckedAt ?? a.agent.plan?.at ?? "";
  const latest = agents.map(checkedAt).sort().at(-1);
  const [before, setBefore] = useState<Record<string, string> | null>(null);
  const [says, setSays] = useState("");
  const asked = useMutation({
    mutationFn: async (of: AgentInSpaces[]) => {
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
      <p className="hidden w-28 truncate text-right text-xs text-dim tabular-nums @2xl:block @3xl:w-40" role="status" title={text || undefined}>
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
      </div>
    </div>
  );
}
