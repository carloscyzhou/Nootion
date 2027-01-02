import { redactSecrets } from "@nootion/shared";
import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertCircle,
  ArrowUpCircle,
  Bot,
  CheckCircle2,
  ChevronRight,
  Copy,
  CircleAlert,
  Download,
  Ellipsis,
  ExternalLink,
  FolderOpen,
  Globe,
  GripVertical,
  Laptop,
  LoaderCircle,
  LogIn,
  Pause,
  Play,
  RefreshCw,
  RotateCw,
  ScanSearch,
  SlidersHorizontal,
  SquarePen,
  Terminal,
  Trash2,
  Unlink,
} from "lucide-react";
import {
  KEY_LOGIN_TYPES, runnerCommandTimeout,
  AGENT_CLI_KINDS,
  DEFAULT_DISPATCH_QUOTA_THRESHOLD,
  isApiKeyAccountLabel,
  isQuotaThresholdReached,
  planWithoutApiKeyWindows,
  cliSupportsKeyLogin,
  gatewayBaseUrl,
  supportsGateway,
  parseLoopbackCallbackUrl,
  parseRunnerAccountProxy,
  quotaLow,
  quotaOut,
  sortPlanWindows,
  t,
  type AgentCliKind,
  type AgentDispatchQuotaThreshold,
  type AgentInfo,
  type AgentKind,
  type HostDetectedAccount,
  type MessageKey,
  type PersonalRunnerInfo,
  type RunnerAccountInfo,
  type RunnerAccountProxyInfo,
  type RunnerBindCodeInfo,
  type RunnerCliToolInfo,
  type RunnerCommandCreateInput,
  type RunnerCommandInfo,
  type RunnerWorkspaceConfig,
} from "@nootion/shared";
import { Popover } from "../database/Popover";
import { SkeletonBar } from "../components/Skeleton";
import { ErrorText, Modal } from "../components/ui";
import { api } from "../lib/api";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Empty } from "../ui/empty";
import { mostTelling } from "./AgentView";
import type { AgentInSpaces } from "./data";
import { AgentMark, Ago, aggregateCliPlan, cardClass, clock, CopyLine, IconButton, inputClass, kindName, QuotaRing, quotaModelLayer, quotaText, Segments } from "./parts";
import { Limit, whyNoPlan, windowName } from "./PlanUsage";
import { ProbeDetails } from "./ProbeDetails";
import { detectWindows } from "./RunnerGuide";
import { fmtTokens, UsageTable, usageToday } from "./Usage";
import { visibleCli, cliOrderIndex, hasSavedCliOrder, readCliOrder, reorderDisplayedCliKinds, rowQuotaLeft, shiftDisplayedCliKind, writeCliOrder } from "./cliOrder";

export type QuotaHealth = "ok" | "low" | "out" | "offline";

export function healthOfAgent(agent: AgentInfo): QuotaHealth {
  if (agent.status === "offline") return "offline";
  if (quotaOut(agent.quota)) return "out";
  if (quotaLow(agent.quota)) return "low";
  return "ok";
}

function accountHealth(a: RunnerAccountInfo): QuotaHealth {
  if (a.state === "offline" || a.state === "stopped") return "offline";
  if (quotaOut(a.quota)) return "out";
  if (quotaLow(a.quota)) return "low";
  return "ok";
}

export interface UnifiedAccountRow {
  key: string;
  name: string;
  kind: AgentKind;
  shown: AgentInfo | null;
  entry: AgentInSpaces | null;
  account: RunnerAccountInfo | null;
  runnerId: string | null;
  machine: string;
  tokens: number;
  health: QuotaHealth;
  threshold: AgentDispatchQuotaThreshold;
  thresholdReached: boolean;
}

export interface RunnerGroupedView {
  byRunner: Map<string, Map<AgentKind, UnifiedAccountRow[]>>;
  unattached: UnifiedAccountRow[];
  /** Conversation agents and other records that have no CLI account but took part in work. */
  removed: UnifiedAccountRow[];
  allRows: UnifiedAccountRow[];
}

/**
 * Pure deterministic grouping of accounts strictly by `Runner -> CLI kind -> Account`.
 * - Deduplicates `team` and `accounts` so no account appears twice.
 * - Attaches strictly by explicit `runnerId`, or unique `machine` match when `runnerId` is absent (legacy runners).
 * - Never cross-talks between multiple runners; unmatched legacy or conversation agents go into `unattached`.
 */
export function groupAccountsByRunnerAndCli(
  runners: readonly PersonalRunnerInfo[],
  team: readonly AgentInSpaces[],
  accounts: readonly RunnerAccountInfo[],
  now = new Date(),
): RunnerGroupedView {
  const matched = new Set<string>();
  const allRows: UnifiedAccountRow[] = [];

  for (const entry of team) {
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
    const threshold: AgentDispatchQuotaThreshold = shown.dispatchQuotaThreshold ??
      account?.dispatchQuotaThreshold ?? {
        enabled: false,
        minRemainingPercent: DEFAULT_DISPATCH_QUOTA_THRESHOLD,
      };
    const thresholdReached = isQuotaThresholdReached({
      plan: planWithoutApiKeyWindows(shown.plan ?? account?.plan ?? null, account?.maskedHandle, account?.label, shown.name, shown.plan?.account?.label),
      dispatchQuotaThreshold: threshold,
    }, now).blocked;
    allRows.push({
      key: entry.id,
      name: shown.name,
      kind: shown.kind,
      shown,
      entry,
      account,
      runnerId: account?.runnerId ?? shown.runnerId ?? null,
      machine: (account?.machine || shown.machine || "").trim(),
      tokens: entry.members.reduce((sum, m) => sum + m.budget.tokensUsedToday, 0),
      health: healthOfAgent(shown),
      threshold,
      thresholdReached,
    });
  }

  for (const a of accounts) {
    if (matched.has(a.id) || a.deletedAt) continue;
    if (a.fingerprint && allRows.some((row) => row.kind === a.kind && row.account?.fingerprint === a.fingerprint)) continue;
    const threshold: AgentDispatchQuotaThreshold = a.dispatchQuotaThreshold ?? {
      enabled: false,
      minRemainingPercent: DEFAULT_DISPATCH_QUOTA_THRESHOLD,
    };
    const thresholdReached = isQuotaThresholdReached({ plan: a.plan, dispatchQuotaThreshold: threshold }, now).blocked;
    allRows.push({
      key: `account:${a.id}`,
      name: a.label,
      kind: a.kind,
      shown: null,
      entry: null,
      account: a,
      runnerId: a.runnerId ?? null,
      machine: (a.machine || "").trim(),
      tokens: 0,
      health: accountHealth(a),
      threshold,
      thresholdReached,
    });
  }

  const runnerIds = new Set(runners.map((r) => r.id));
  const runnersByMachine = new Map<string, string[]>();
  for (const r of runners) {
    const m = r.machine.trim();
    if (!m) continue;
    const list = runnersByMachine.get(m) ?? [];
    list.push(r.id);
    runnersByMachine.set(m, list);
  }

  const byRunner = new Map<string, Map<AgentKind, UnifiedAccountRow[]>>();
  for (const r of runners) byRunner.set(r.id, new Map());
  const unattached: UnifiedAccountRow[] = [];
  const removed: UnifiedAccountRow[] = [];
  const kept: UnifiedAccountRow[] = [];

  for (const row of allRows) {
    const conversation = row.shown?.scope === "conversation";
    if (conversation) continue;
    // Archived or revoked global CLIs stay findable, including those without an account record.
    if (row.shown?.scope === "global" && (row.shown.archived || row.shown.revokedAt)) {
      removed.push(row);
      continue;
    }
    kept.push(row);
    let targetRunnerId: string | null = null;
    if (row.runnerId && runnerIds.has(row.runnerId)) {
      targetRunnerId = row.runnerId;
    } else if (row.machine) {
      const sameMachine = runnersByMachine.get(row.machine);
      if (sameMachine && sameMachine.length === 1) targetRunnerId = sameMachine[0]!;
    }
    if (!targetRunnerId) {
      unattached.push(row);
      continue;
    }
    const cliMap = byRunner.get(targetRunnerId)!;
    const list = cliMap.get(row.kind) ?? [];
    list.push(row);
    cliMap.set(row.kind, list);
  }

  const sortRows = (list: UnifiedAccountRow[]) => {
    list.sort((a, b) => rowQuotaLeft(b) - rowQuotaLeft(a) || a.name.localeCompare(b.name));
  };
  for (const cliMap of byRunner.values()) {
    for (const list of cliMap.values()) sortRows(list);
  }
  sortRows(unattached);
  sortRows(removed);
  sortRows(kept);

  return { byRunner, unattached, removed, allRows: kept };
}

/** True when the server is serving a different runner build than this computer is running. */
export function runnerNeedsUpdate(serverVersion: string, localVersion: string | null | undefined): boolean {
  return Boolean(serverVersion && localVersion && serverVersion !== localVersion);
}

const FAILURE_DISPLAY_MS = 10_000;

function failureExpiry(cmd: RunnerCommandInfo) {
  const at = Date.parse(cmd.finishedAt ?? cmd.updatedAt);
  return Number.isFinite(at) ? at + FAILURE_DISPLAY_MS : Infinity;
}

/** The command the runner card should show: one still in flight, or a failure. Finished work stays off the card. */
export function visibleRunnerCommand(commands: readonly RunnerCommandInfo[], lastSeenAt?: string | null): RunnerCommandInfo | null {
  return (
    commands.find((command) => command.status === "waiting_callback" || command.status === "running" || command.status === "pending") ??
    commands.find((command, index) => command.status === "failed" && failureExpiry(command) > Date.now() &&
      // Keep the failure in history, but stop pinning it after fresh heartbeats.
      !(lastSeenAt && command.error === "Runner confirmation timed out" &&
        Date.parse(lastSeenAt) - Date.parse(command.createdAt) > 2 * runnerCommandTimeout(command.type, "running")) &&
      !commands.slice(0, index).some((newer) => newer.status === "succeeded" &&
        (newer.type === command.type || (command.error === "Runner confirmation timed out" &&
          (newer.type === "runner_update" || newer.type === "runner_restart"))))) ??
    null
  );
}

const RUNNER_HEADER = "flex h-20 min-w-0 items-center gap-3 px-4 @2xl:px-5";
const RUNNER_TOOLBAR = "flex h-12 min-w-0 items-center gap-2 px-4 @2xl:px-5";
const CLI_ROW = "flex min-h-20 min-w-0 flex-wrap items-center gap-x-1 px-3 py-2 @2xl:min-h-16 @2xl:flex-nowrap @2xl:gap-x-3 @2xl:px-4";
const MENU_ITEM = "flex h-10 w-full min-w-0 items-center gap-3 rounded-lg px-3 text-sm whitespace-nowrap hover:bg-fill focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50";
const LIMITS = "grid grid-cols-2 gap-x-4 gap-y-2 @3xl:grid-cols-4 @3xl:gap-x-6";

function maintenanceInFlight(cmd: RunnerCommandInfo) {
  return (cmd.type === "runner_update" || cmd.type === "runner_restart") && (cmd.status === "pending" || cmd.status === "running");
}

function commandDeadline(cmd: RunnerCommandInfo) {
  return cmd.status === "pending" || cmd.status === "running"
    ? Date.parse(cmd.createdAt) + runnerCommandTimeout(cmd.type, cmd.status)
    : Infinity;
}

export function keyLoginText(cmd: RunnerCommandInfo) {
  if (cmd.error === "Key login confirmation timed out") return t("agents.runner.timeout");
  if (cmd.status === "pending") return t("agents.runner.cli.keyWaiting");
  if (cmd.status === "running") return t("agents.runner.cli.keyBinding");
  return cmd.error || cmd.progress || t("agents.runner.cli.loginKey");
}

// A failed refetch can leave the last successful response in the query cache indefinitely.
function useRunnerCommands(commands: RunnerCommandInfo[] | undefined) {
  const [now, setNow] = useState(() => Date.now());
  const list = (commands ?? []).filter((cmd): cmd is RunnerCommandInfo => Boolean(cmd));
  const deadline = Math.min(...list.flatMap((cmd) => {
    if (cmd.status === "failed") return [failureExpiry(cmd)];
    const at = commandDeadline(cmd);
    return [at, at + FAILURE_DISPLAY_MS];
  }).filter((at) => at > now));
  useEffect(() => {
    if (!Number.isFinite(deadline)) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.max(0, deadline - Date.now()));
    return () => clearTimeout(timer);
  }, [deadline]);
  return list.map((cmd) => commandDeadline(cmd) <= now
    ? { ...cmd, finishedAt: new Date(commandDeadline(cmd)).toISOString(), status: "failed" as const, error: KEY_LOGIN_TYPES.includes(cmd.type) ? "Key login confirmation timed out" : "Runner confirmation timed out" }
    : cmd);
}

export function usePersonalRunners() {
  return useQuery({
    queryKey: ["personal-runners"],
    queryFn: () => api<{ runners: PersonalRunnerInfo[]; commands: RunnerCommandInfo[]; servedRunnerVersion?: string }>("/runner-control/runners"),
    refetchInterval: (q) => {
      const cmds = q.state.data?.commands ?? [];
      const active = cmds.some((c) => c.status === "pending" || c.status === "running" || c.status === "waiting_callback");
      return active ? 2000 : 15_000;
    },
  });
}

function normalizedTools(runner: PersonalRunnerInfo): RunnerCliToolInfo[] {
  const byKind = new Map(runner.cliTools.map((tool) => [tool.kind, tool]));
  return AGENT_CLI_KINDS.map(
    (kind) =>
      byKind.get(kind) ?? {
        kind,
        installed: false,
        currentVersion: null,
        latestVersion: null,
        updateAvailable: false,
        installSupported: false,
        upgradeSupported: false,
        checkedAt: null,
      },
  );
}

const HEALTH_BADGE: Record<QuotaHealth, { variant: "neutral" | "good" | "warn" | "bad"; label: MessageKey }> = {
  ok: { variant: "good", label: "agents.quota.health.ok" },
  low: { variant: "warn", label: "agents.quota.low" },
  out: { variant: "bad", label: "agents.quota.exhausted" },
  offline: { variant: "neutral", label: "agents.offline" },
};

/**
 * Unified Runner -> CLI Type -> Account -> Quota control section (strictly owner-private).
 * Eliminates duplicate quota tables and legacy CLI pairing guides.
 */
export function RunnerControlSection({
  runnersQuery,
  byRunner,
  onOpenBind,
  spaceId,
  userId,
  accountsLoaded,
  busyAccount,
  onOpenAgent,
  onStartStop,
  onRestartAccount,
  onDeleteAccount,
  onRemoveAgent,
  onEditThreshold,
  onEditProxy,
  onRenameAccount,
}: {
  runnersQuery: ReturnType<typeof usePersonalRunners>;
  byRunner: Map<string, Map<AgentKind, UnifiedAccountRow[]>>;
  onOpenBind: () => void;
  spaceId: string | null;
  userId: string | null;
  accountsLoaded: boolean;
  busyAccount: boolean;
  onOpenAgent: (identityId: string) => void;
  onStartStop: (a: RunnerAccountInfo) => void;
  onRestartAccount: (a: RunnerAccountInfo) => void;
  onDeleteAccount: (a: RunnerAccountInfo) => void;
  onRemoveAgent: (a: AgentInfo) => void;
  onEditThreshold: (row: UnifiedAccountRow) => void;
  onEditProxy: (row: UnifiedAccountRow) => void;
  onRenameAccount: (row: UnifiedAccountRow, name: string) => void | Promise<unknown>;
}) {
  const qc = useQueryClient();
  const [unbinding, setUnbinding] = useState<PersonalRunnerInfo | null>(null);
  const [cliError, setCliError] = useState<{ title: string; message: string } | null>(null);
  const [upgrading, setUpgrading] = useState<{ runner: PersonalRunnerInfo; tool: RunnerCliToolInfo } | null>(null);
  const [menu, setMenu] = useState<{ id: string; anchor: HTMLElement } | null>(null);
  const [loginTarget, setLoginTarget] = useState<{ runner: PersonalRunnerInfo; kind: AgentCliKind; existingCommandId?: string } | null>(null);
  const [workdirRunner, setWorkdirRunner] = useState<PersonalRunnerInfo | null>(null);
  const [scanRunner, setScanRunner] = useState<PersonalRunnerInfo | null>(null);
  const [renaming, setRenaming] = useState<PersonalRunnerInfo | null>(null);
  const [updating, setUpdating] = useState<PersonalRunnerInfo | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  // Command logs stay collapsed by default and preserve user selection across refreshes (DESIGN.md §5).
  const [showLogsFor, setShowLogsFor] = useState<Record<string, boolean>>({});
  const [openCli, setOpenCli] = useState<Record<string, boolean>>({});
  const [cliOrder, setCliOrder] = useState(() => readCliOrder());
  const [cliOrderSaved, setCliOrderSaved] = useState(() => hasSavedCliOrder());
  const [cliDrag, setCliDrag] = useState<AgentCliKind | null>(null);
  const [cliOver, setCliOver] = useState<AgentCliKind | null>(null);
  const cliDragRef = useRef<{ kind: AgentCliKind; displayed: AgentCliKind[] } | null>(null);
  const cliOverRef = useRef<AgentCliKind | null>(null);

  /** Saves a new vendor order used by Accounts & Quota and the model picker. */
  const saveCliOrder = (next: AgentCliKind[]) => {
    writeCliOrder(next);
    setCliOrder(next);
    setCliOrderSaved(true);
  };

  /** Starts dragging one CLI row by its grip. */
  const startCliDrag = (kind: AgentCliKind, displayed: AgentCliKind[]) => {
    cliDragRef.current = { kind, displayed };
    cliOverRef.current = kind;
    setCliDrag(kind);
    setCliOver(kind);
  };

  /** Tracks the CLI row under the pointer while a grip is being dragged. */
  const moveCliDrag = (clientX: number, clientY: number) => {
    if (!cliDragRef.current) return;
    const group = document.elementFromPoint(clientX, clientY)?.closest("[data-runner-cli-group]");
    const kind = group?.getAttribute("data-runner-cli-group");
    if (!kind || !(AGENT_CLI_KINDS as readonly string[]).includes(kind)) return;
    cliOverRef.current = kind as AgentCliKind;
    setCliOver(kind as AgentCliKind);
  };

  /** Drops the dragged CLI onto the row under the pointer and saves the new order. */
  const endCliDrag = () => {
    const drag = cliDragRef.current;
    const target = cliOverRef.current;
    cliDragRef.current = null;
    cliOverRef.current = null;
    setCliDrag(null);
    setCliOver(null);
    if (!drag || !target || drag.kind === target) return;
    saveCliOrder(reorderDisplayedCliKinds(cliOrder, drag.displayed, drag.kind, target));
  };

  /** Keyboard fallback on the grip: move the focused CLI among the rows currently shown. */
  const nudgeCli = (kind: AgentCliKind, displayed: AgentCliKind[], direction: "up" | "down") => {
    saveCliOrder(shiftDisplayedCliKind(cliOrder, displayed, kind, direction));
  };

  const invalidateAll = () => {
    void qc.invalidateQueries({ queryKey: ["personal-runners"] });
    if (spaceId) void qc.invalidateQueries({ queryKey: ["runner-accounts", spaceId] });
    void qc.invalidateQueries({ predicate: ({ queryKey: k }) => k[0] === "agents" });
  };

  const dispatch = useMutation({
    mutationFn: (vars: { runnerId: string; input: RunnerCommandCreateInput }) =>
      api<{ command: RunnerCommandInfo }>(`/runner-control/runners/${vars.runnerId}/commands`, {
        method: "POST",
        body: vars.input,
      }),
    onSuccess: () => {
      setUpgrading(null);
      invalidateAll();
    },
  });

  const unbind = useMutation({
    mutationFn: (runnerId: string) => api<{ ok: true }>(`/runner-control/runners/${runnerId}`, { method: "DELETE" }),
    onSuccess: () => {
      setUnbinding(null);
      invalidateAll();
    },
  });

  const rename = useMutation({
    mutationFn: (vars: { runnerId: string; name: string }) =>
      api<{ runner: PersonalRunnerInfo }>(`/runner-control/runners/${vars.runnerId}`, { method: "PATCH", body: { name: vars.name } }),
    onSuccess: () => {
      setRenaming(null);
      invalidateAll();
    },
  });

  const commands = useRunnerCommands(runnersQuery.data?.commands);
  if (runnersQuery.isLoading) return <RunnerControlSkeleton />;
  if (runnersQuery.isError && !runnersQuery.data) {
    return (
      <div className={cardClass} data-runner-error>
        <Empty
          icon={CircleAlert}
          title={t("agents.runner.loadFailed")}
          text={runnersQuery.error instanceof Error ? runnersQuery.error.message : undefined}
          action={
            <Button variant="plain" size="sm" onClick={() => void runnersQuery.refetch()}>
              {t("connectors.retry")}
            </Button>
          }
        />
      </div>
    );
  }

  const runners = runnersQuery.data?.runners ?? [];
  const servedRunnerVersion = runnersQuery.data?.servedRunnerVersion ?? "";

  if (!runners.length) {
    return (
      <div className={`${cardClass} flex flex-col items-center justify-center px-5 py-8 text-center`} data-runner-empty>
        <Terminal size={24} className="text-dim" aria-hidden />
        <p className="mt-3 text-base font-semibold text-ink">{t("agents.runner.empty")}</p>
        <p className="mt-1 line-clamp-2 max-w-md text-sm text-pretty text-dim">{t("agents.runner.emptyHint")}</p>
        <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
          <Button onClick={onOpenBind} data-bind-runner-cta>
            {t("agents.runner.bind")}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="relative flex min-w-0 flex-col gap-6" data-personal-runners>
      {runnersQuery.isError && (
        <div role="alert" className="absolute inset-x-0 top-0 z-10 flex h-12 min-w-0 items-center gap-2 rounded-xl border border-line bg-card px-4">
          <span className="min-w-0 flex-1 truncate text-sm text-bad" title={runnersQuery.error.message}>{runnersQuery.error.message}</span>
          <Button variant="plain" size="sm" onClick={() => void runnersQuery.refetch()}>{t("connectors.retry")}</Button>
        </div>
      )}
      {runners.map((runner) => {
        const online = runner.status === "online";
        const tools = normalizedTools(runner).filter((tool) => visibleCli(tool.kind));
        const runnerCmds = commands.filter((c) => c.runnerId === runner.id);
        const activeCmd = visibleRunnerCommand(runnerCmds, online ? runner.lastSeenAt : null);
        const updateAvailable = runnerNeedsUpdate(servedRunnerVersion, runner.runnerVersion);
        const maintenance = runnerCmds.find(maintenanceInFlight);
        const maintenanceTimeout = !maintenance && activeCmd?.status === "failed" && activeCmd.error === "Runner confirmation timed out";
        const busy = dispatch.isPending && dispatch.variables.runnerId === runner.id;
        const maintenanceBusy = busy || Boolean(maintenance);
        const logsOpen = activeCmd ? Boolean(showLogsFor[activeCmd.id]) : false;
        const cliAccountsMap = byRunner.get(runner.id) ?? new Map<AgentKind, UnifiedAccountRow[]>();
        const ws = runner.workspaceConfig;
        const workdirPath = ws?.defaultDir || ws?.cloneRoot || ws?.chatRoot || "";
        const workdirSummary = workdirPath || t("agents.runner.workdirMissing");

        // Extra non-built-in CLI accounts (if any custom CLI exists on this runner)
        const extraKinds = [...cliAccountsMap.keys()].filter((k) => visibleCli(k) && !(AGENT_CLI_KINDS as readonly string[]).includes(k));
        const byVendor = (a: RunnerCliToolInfo, b: RunnerCliToolInfo) => cliOrderIndex(a.kind, cliOrder) - cliOrderIndex(b.kind, cliOrder);
        const connectedTools = tools.filter((tool) => (cliAccountsMap.get(tool.kind) ?? []).some((row) => !row.account?.deletedAt)).sort(byVendor);
        const idleTools = tools.filter((tool) => !connectedTools.includes(tool)).sort(byVendor);
        const orderedTools = cliOrderSaved ? [...tools].sort(byVendor) : [...connectedTools, ...idleTools];
        const displayedKinds = orderedTools.map((tool) => tool.kind);

        const retryInputFor = (cmd: RunnerCommandInfo): RunnerCommandCreateInput | null => {
          if (cmd.status !== "failed") return null;
          if (cmd.type === "cli_install" && typeof cmd.payload.kind === "string") {
            return { type: "cli_install", kind: cmd.payload.kind as AgentCliKind };
          }
          if (cmd.type === "cli_upgrade" && typeof cmd.payload.kind === "string") {
            return { type: "cli_upgrade", kind: cmd.payload.kind as AgentCliKind, confirmed: true };
          }
          if (cmd.type === "cli_check") return { type: "cli_check" };
          return null;
        };
        const commandText = activeCmd && KEY_LOGIN_TYPES.includes(activeCmd.type) ? keyLoginText(activeCmd) : activeCmd?.error === "Runner confirmation timed out"
          ? t("agents.runner.timeout")
          : activeCmd?.error || activeCmd?.progress || activeCmd?.type;
        const activeRetry = activeCmd ? retryInputFor(activeCmd) : null;

        return (
          <div key={runner.id} className={`${cardClass} @container divide-y divide-line overflow-hidden`} data-runner-card={runner.id}>
            {/* Runner Layer: Identity + Lifecycle Actions */}
            <div className={RUNNER_HEADER}>
              <Laptop size={16} className="shrink-0 text-dim" aria-hidden />
              <div className="min-w-0 flex-1">
                <div className="flex h-6 min-w-0 items-center gap-2">
                  <span className="truncate text-base font-semibold text-ink" title={runner.name}>{runner.name}</span>
                  <Badge variant={online ? "good" : "neutral"}>{t(online ? "agents.runner.online" : "agents.runner.offline")}</Badge>
                  {runner.lastSeenAt && <span className="shrink-0 text-xs text-dim tabular-nums @max-2xl:hidden"><Ago at={runner.lastSeenAt} /></span>}
                </div>
                <div className="mt-1 flex h-5 min-w-0 items-center gap-2 text-xs whitespace-nowrap text-dim tabular-nums" role="status">
                  {maintenanceTimeout ? (
                    <span className="truncate text-bad" data-runner-command="failed" title={commandText}>{commandText}</span>
                  ) : maintenance ? (
                    <span className="flex min-w-0 items-center gap-2" data-runner-command={maintenance.status}>
                      <LoaderCircle size={16} className="shrink-0 animate-spin motion-reduce:animate-none" />
                      {t(maintenance.type === "runner_update" ? "agents.runner.updating" : "agents.runner.restarting")}
                    </span>
                  ) : (
                    <>
                      <span className="truncate @max-2xl:hidden">{[runner.platform, runner.arch].filter(Boolean).join("/")}</span>
                      {runner.runnerVersion && (
                        <span className="truncate" title={runner.runnerVersion} data-runner-local-version={runner.id}>
                          {t("agents.runner.versionLocal", { version: runner.runnerVersion })}
                        </span>
                      )}
                      {updateAvailable && <span className="shrink-0 text-link" data-runner-update-hint={runner.id}>{t("agents.runner.updateAvailable")}</span>}
                    </>
                  )}
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                <IconButton
                  label={updateAvailable ? t("agents.runner.updateAvailable") : t("agents.runner.update")}
                  disabled={!online || maintenanceBusy}
                  onClick={() => setUpdating(runner)}
                  data-runner-update={runner.id}
                  data-runner-update-available={updateAvailable ? runner.id : undefined}
                >
                  <ArrowUpCircle size={16} />
                </IconButton>
                <IconButton label={t("filter.more")} aria-expanded={menu?.id === runner.id}
                  onClick={(event) => setMenu(menu?.id === runner.id ? null : { id: runner.id, anchor: event.currentTarget })}>
                  <Ellipsis size={16} />
                </IconButton>
                {menu?.id === runner.id && (
                  <Popover anchor={menu.anchor} onClose={() => setMenu(null)} width={248}>
                    <div className="min-w-0 p-2 text-ink">
                      <div className="mb-1 space-y-1 border-b border-line px-3 py-2 text-xs text-dim tabular-nums">
                        <div className="flex h-4 items-center justify-between">
                          <span>{[runner.platform, runner.arch].filter(Boolean).join("/")}</span>
                          {runner.lastSeenAt && <Ago at={runner.lastSeenAt} />}
                        </div>
                        {runner.runnerVersion && <p className="h-4 truncate" title={runner.runnerVersion}>{t("agents.runner.versionLocal", { version: runner.runnerVersion })}</p>}
                        {servedRunnerVersion && <p className="h-4 truncate" title={servedRunnerVersion} data-runner-server-version={runner.id}>{t("agents.runner.versionServer", { version: servedRunnerVersion })}</p>}
                      </div>
                      <button type="button" className={MENU_ITEM} disabled={rename.isPending} data-runner-rename={runner.id}
                        onClick={() => { setMenu(null); setRenameDraft(runner.name); setRenaming(runner); }}>
                        <SquarePen size={16} />{t("agents.runner.rename")}
                      </button>
                      <button type="button" className={MENU_ITEM} disabled={!online || busy} data-runner-check-cli={runner.id}
                        onClick={() => { setMenu(null); dispatch.mutate({ runnerId: runner.id, input: { type: "cli_check" } }); }}>
                        <RefreshCw size={16} />{t("agents.runner.checkCli")}
                      </button>
                      <button type="button" className={MENU_ITEM} disabled={!online || maintenanceBusy} data-runner-restart={runner.id}
                        onClick={() => { setMenu(null); dispatch.mutate({ runnerId: runner.id, input: { type: "runner_restart" } }); }}>
                        <RotateCw size={16} />{t("agents.runner.restart")}
                      </button>
                      <button type="button" className={MENU_ITEM} disabled={unbind.isPending || maintenanceBusy} data-runner-unbind={runner.id}
                        onClick={() => { setMenu(null); setUnbinding(runner); }}>
                        <Unlink size={16} />{t("agents.runner.unbind")}
                      </button>
                    </div>
                  </Popover>
                )}
              </div>
            </div>

            {/* Runner Workspace & Local Login Detection Bar */}
            <div className={RUNNER_TOOLBAR} data-runner-toolbar={runner.id}>
              <FolderOpen size={15} className="shrink-0 text-dim" aria-hidden />
              <span className="min-w-0 flex-1 truncate text-xs text-dim" title={workdirSummary} data-workdir-summary={runner.id}>
                {workdirSummary}
              </span>
              <IconButton
                label={t("common.copy")}
                disabled={!workdirPath}
                onClick={() => {
                  if (!workdirPath) return;
                  void navigator.clipboard.writeText(workdirPath);
                }}
                className="size-8 disabled:opacity-50"
                data-workdir-copy={runner.id}
              >
                <Copy size={15} />
              </IconButton>
              <div className="flex shrink-0 items-center gap-1">
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={!online}
                  onClick={() => setWorkdirRunner(runner)}
                  data-runner-workdir-btn={runner.id}
                >
                  <span>{t("agents.runner.workdir")}</span>
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={!online || busy}
                  onClick={() => setScanRunner(runner)}
                  data-runner-detect-host-btn={runner.id}
                >
                  <ScanSearch size={14} />
                  <span>{t("agents.runner.detectHost")}</span>
                </Button>
              </div>
            </div>

            {/* Reserved command row: present with or without logs so the card height does not jump. */}
            <div className="min-h-12 min-w-0 px-4 @3xl:px-5" data-runner-log-slot={runner.id}>
            {activeCmd && activeCmd !== maintenance && !maintenanceTimeout ? (
              <div className="flex min-h-12 min-w-0 flex-col justify-center" data-runner-command={activeCmd.status}>
                <div className="flex min-h-7 min-w-0 items-center gap-2">
                  {activeCmd.status === "pending" || activeCmd.status === "running" || activeCmd.status === "waiting_callback" ? (
                    <LoaderCircle size={15} className="shrink-0 animate-spin text-link motion-reduce:animate-none" />
                  ) : activeCmd.status === "succeeded" ? (
                    <CheckCircle2 size={15} className="shrink-0 text-good" />
                  ) : (
                    <AlertCircle size={15} className="shrink-0 text-bad" />
                  )}
                  <span
                    className="min-w-0 flex-1 truncate text-xs text-ink"
                    title={commandText}
                  >
                    {commandText}
                  </span>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {activeRetry && (
                      <Button
                        size="sm"
                        variant="plain"
                        disabled={!online || busy}
                        onClick={() => dispatch.mutate({ runnerId: runner.id, input: activeRetry })}
                        data-runner-command-retry
                      >
                        {t("agents.runner.cli.retry")}
                      </Button>
                    )}
                    {activeCmd.type === "account_login_start" &&
                      (activeCmd.status === "waiting_callback" || activeCmd.status === "running") &&
                      typeof activeCmd.payload.kind === "string" && (
                        <Button
                          size="sm"
                          variant="plain"
                          onClick={() =>
                            setLoginTarget({
                              runner,
                              kind: activeCmd.payload.kind as AgentCliKind,
                              existingCommandId: activeCmd.id,
                            })
                          }
                          data-resume-login-callback
                        >
                          {t("agents.runner.cli.resumeCallback")}
                        </Button>
                      )}
                    {activeCmd.logs && (
                      <Button
                        size="sm"
                        variant="plain"
                        onClick={() => setShowLogsFor((prev) => ({ ...prev, [activeCmd.id]: !prev[activeCmd.id] }))}
                        data-runner-command-logs-toggle
                      >
                        {t("agents.runner.cli.logs")}
                      </Button>
                    )}
                  </div>
                </div>
                {logsOpen && activeCmd.logs && (
                  <pre className="ag-scroll mt-2 h-32 overflow-y-auto rounded-lg bg-canvas p-2.5 font-mono text-xs text-dim [overflow-wrap:anywhere] whitespace-pre-wrap">
                    {activeCmd.logs}
                  </pre>
                )}
              </div>
            ) : (
              <div className="h-12" aria-hidden />
            )}
            </div>

            {/* CLI Type Layer (one merged group per CLI kind -> nested Account + Quota rows) */}
            <ul className={`divide-y divide-line ${cliDrag ? "select-none" : ""}`} data-runner-cli-list={runner.id}>
              {orderedTools.map((tool) => {
                const cliAccounts = cliAccountsMap.get(tool.kind) ?? [];
                const cliKey = `${runner.id}:${tool.kind}`;
                const cliOpen = Boolean(openCli[cliKey]);
                const lastCliFail = runnerCmds.find(
                  (c) => (c.type === "cli_install" || c.type === "cli_upgrade") && c.payload.kind === tool.kind && c.status === "failed" && failureExpiry(c) > Date.now(),
                );
                const versionText = tool.installed
                  ? tool.updateAvailable && tool.latestVersion
                    ? `${tool.currentVersion ?? t("agents.runner.cli.installed")} → ${tool.latestVersion}`
                    : tool.currentVersion || t("agents.runner.cli.installed")
                  : tool.installSupported
                    ? t("agents.runner.cli.notInstalled")
                    : tool.installReason || t("agents.runner.cli.unsupported");
                const rawFailure = tool.error || lastCliFail?.error || "";
                // A failed latest-version probe is not a broken install when this CLI already runs.
                const failure = redactSecrets(tool.installed && tool.currentVersion && /npm registry|Failed to reach npm/i.test(rawFailure) ? "" : rawFailure);
                return (
                  <li
                    key={tool.kind}
                    data-runner-cli-group={tool.kind}
                    className={cliDrag === tool.kind ? "opacity-40" : cliOver === tool.kind && cliDrag && cliDrag !== tool.kind ? "bg-fill" : undefined}
                  >
                    <div className={CLI_ROW} data-runner-cli={tool.kind}>
                      <button
                        type="button"
                        className="flex size-8 shrink-0 cursor-grab @max-2xl:w-6 touch-none items-center justify-center rounded-lg text-dim outline-none hover:bg-fill focus-visible:ring-2 focus-visible:ring-accent active:cursor-grabbing"
                        aria-label={t("agents.runner.cli.drag", { cli: kindName(tool.kind) })}
                        title={t("agents.runner.cli.drag", { cli: kindName(tool.kind) })}
                        data-cli-drag={tool.kind}
                        onPointerDown={(e) => {
                          if (e.button !== 0) return;
                          e.preventDefault();
                          e.currentTarget.setPointerCapture(e.pointerId);
                          startCliDrag(tool.kind, displayedKinds);
                        }}
                        onPointerMove={(e) => moveCliDrag(e.clientX, e.clientY)}
                        onPointerUp={endCliDrag}
                        onPointerCancel={endCliDrag}
                        onKeyDown={(e) => {
                          if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
                          e.preventDefault();
                          nudgeCli(tool.kind, displayedKinds, e.key === "ArrowUp" ? "up" : "down");
                        }}
                      >
                        <GripVertical size={16} aria-hidden />
                      </button>
                      <button
                        type="button"
                        className="flex size-8 shrink-0 items-center justify-center rounded-lg text-dim outline-none hover:bg-fill focus-visible:ring-2 focus-visible:ring-accent @max-2xl:w-6"
                        aria-expanded={cliOpen}
                        aria-label={t(cliOpen ? "agents.runner.cli.collapse" : "agents.runner.cli.expand", { cli: kindName(tool.kind) })}
                        onClick={() => setOpenCli((prev) => ({ ...prev, [cliKey]: !prev[cliKey] }))}
                        data-cli-toggle={tool.kind}
                      >
                        <ChevronRight size={16} className={`transition-transform motion-reduce:transition-none ${cliOpen ? "rotate-90" : ""}`} />
                      </button>
                      <span className="flex w-6 shrink-0 items-center justify-center"><AgentMark kind={tool.kind} size={20} /></span>
                      <div className="min-w-0 flex-1">
                        <div className="flex min-w-0 items-center gap-2">
                          <span className="truncate text-sm font-semibold text-ink" title={kindName(tool.kind)}>
                            {kindName(tool.kind)}
                          </span>
                          {cliAccounts.length > 0 && (
                            <Badge variant="neutral" className="tabular-nums">
                              {cliAccounts.length}
                            </Badge>
                          )}
                          {tool.installed && tool.updateAvailable && (
                            <Badge variant="warn" className="@max-sm:hidden">
                              {t("agents.runner.cli.updateAvailable")}
                            </Badge>
                          )}
                        </div>
                        {failure ? (
                          <button type="button" title={failure}
                            onClick={() => setCliError({ title: kindName(tool.kind) + " " + versionText, message: failure })}
                            className="flex h-5 w-full min-w-0 items-center gap-1 rounded-lg text-left text-xs text-bad focus-visible:ring-2 focus-visible:ring-accent">
                            <span className="truncate">{failure.startsWith("Failed to reach npm registry") ? t("update.checkFailed", { error: "npm" }) : failure}</span>
                            <ChevronRight size={16} className="shrink-0" />
                          </button>
                        ) : (
                          <p className={`truncate text-xs tabular-nums ${tool.updateAvailable ? "text-warn" : "text-dim"}`} title={versionText}>{versionText}</p>
                        )}
                      </div>
                      <div className="flex min-w-0 items-center @2xl:shrink-0 @max-2xl:order-last @max-2xl:min-h-5 @max-2xl:basis-full @max-2xl:overflow-x-auto @max-2xl:pl-21 @2xl:empty:hidden">
                        {(() => {
                          const planEntries = cliAccounts
                            .map((row) => ({
                              row,
                              plan: planWithoutApiKeyWindows(row.shown?.plan ?? row.account?.plan ?? null, row.account?.maskedHandle, row.account?.label, row.name, row.shown?.name, row.shown?.plan?.account?.label),
                            }))
                            .filter((entry) => (entry.plan?.windows?.length ?? 0) > 0);
                          return (
                            <QuotaRing
                              alignPeriods
                              plan={aggregateCliPlan(planEntries.map((entry) => entry.plan))}
                              quota={planEntries.length > 0 && planEntries.every((entry) => quotaOut(entry.row.shown?.quota)) ? { state: "exhausted" } : null}
                              kind={tool.kind}
                            />
                          );
                        })()}
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5">
                        {tool.installed && tool.updateAvailable && tool.upgradeSupported && (
                          <Button
                            size="sm"
                            variant="plain"
                            disabled={!online || busy}
                            onClick={() => setUpgrading({ runner, tool })}
                            className="@max-2xl:w-8 @max-2xl:px-0"
                            title={t("agents.runner.cli.upgrade")}
                            aria-label={t("agents.runner.cli.upgrade")}
                            data-cli-upgrade={tool.kind}
                          >
                            <ArrowUpCircle size={14} />
                            <span className="@max-2xl:hidden">{t("agents.runner.cli.upgrade")}</span>
                          </Button>
                        )}
                        {tool.installed ? (
                          <Button
                            size="sm"
                            variant="plain"
                            disabled={!online}
                            onClick={() => setLoginTarget({ runner, kind: tool.kind })}
                            className="@max-2xl:w-8 @max-2xl:px-0"
                            title={t("agents.runner.cli.login")}
                            aria-label={t("agents.runner.cli.login")}
                            data-cli-login={tool.kind}
                          >
                            <LogIn size={14} />
                            <span className="@max-2xl:hidden">{t("agents.runner.cli.login")}</span>
                          </Button>
                        ) : tool.installSupported ? (
                          <Button
                            size="sm"
                            variant="plain"
                            disabled={!online || busy}
                            onClick={() =>
                              dispatch.mutate({
                                runnerId: runner.id,
                                input: { type: "cli_install", kind: tool.kind },
                              })
                            }
                            className="@max-2xl:w-8 @max-2xl:px-0"
                            title={lastCliFail ? t("agents.runner.cli.retry") : t("agents.runner.cli.install")}
                            aria-label={lastCliFail ? t("agents.runner.cli.retry") : t("agents.runner.cli.install")}
                            data-cli-install={tool.kind}
                          >
                            <Download size={14} />
                            <span className="@max-2xl:hidden">{lastCliFail ? t("agents.runner.cli.retry") : t("agents.runner.cli.install")}</span>
                          </Button>
                        ) : null}
                      </div>
                    </div>

                    {/* Account + Quota Layer directly under this CLI type */}
                    {cliOpen && cliAccounts.length > 0 && (
                      <ul className="divide-y divide-line border-t border-line bg-fill" data-cli-accounts={tool.kind}>
                        {cliAccounts.map((row) => (
                          <RunnerAccountBlock
                            key={row.key}
                            row={row}
                            indented
                            busy={busyAccount}
                            onOpenAgent={onOpenAgent}
                            onStartStop={onStartStop}
                            onRestart={onRestartAccount}
                            onDelete={onDeleteAccount}
                            onRemove={
                              accountsLoaded && !row.account && row.shown?.ownerUserId === userId
                                ? () => onRemoveAgent(row.shown!)
                                : null
                            }
                            onEditThreshold={() => onEditThreshold(row)}
                            onEditProxy={() => onEditProxy(row)}
                            onRename={row.shown ? (name) => onRenameAccount(row, name) : undefined}
                          />
                        ))}
                      </ul>
                    )}
                  </li>
                );
              })}

              {extraKinds.map((kind) => {
                const cliAccounts = cliAccountsMap.get(kind) ?? [];
                return (
                  <li key={kind} data-runner-cli-group={kind}>
                    <div className={CLI_ROW} data-runner-cli={kind}>
                      <AgentMark kind={kind} size={24} />
                      <div className="min-w-0 flex-1">
                        <span className="truncate text-sm font-semibold text-ink">{kindName(kind)}</span>
                      </div>
                      <div className="flex min-w-0 items-center @2xl:shrink-0 @max-2xl:order-last @max-2xl:min-h-5 @max-2xl:basis-full @max-2xl:overflow-x-auto @max-2xl:pl-21 @2xl:empty:hidden">
                        <QuotaRing
                          alignPeriods
                          plan={aggregateCliPlan(cliAccounts.map((row) => planWithoutApiKeyWindows(row.shown?.plan ?? row.account?.plan ?? null, row.account?.maskedHandle, row.account?.label, row.name, row.shown?.name, row.shown?.plan?.account?.label)))}
                          quota={cliAccounts.length > 0 && cliAccounts.every((row) => quotaOut(row.shown?.quota)) ? { state: "exhausted" } : null}
                          kind={kind}
                        />
                      </div>
                    </div>
                    <ul className="divide-y divide-line border-t border-line bg-fill" data-cli-accounts={kind}>
                      {cliAccounts.map((row) => (
                        <RunnerAccountBlock
                          key={row.key}
                          row={row}
                          indented
                          busy={busyAccount}
                          onOpenAgent={onOpenAgent}
                          onStartStop={onStartStop}
                          onRestart={onRestartAccount}
                          onDelete={onDeleteAccount}
                          onRemove={
                            accountsLoaded && !row.account && row.shown?.ownerUserId === userId
                              ? () => onRemoveAgent(row.shown!)
                              : null
                          }
                          onEditThreshold={() => onEditThreshold(row)}
                          onEditProxy={() => onEditProxy(row)}
                          onRename={row.shown ? (name) => onRenameAccount(row, name) : undefined}
                        />
                      ))}
                    </ul>
                  </li>
                );
              })}
            </ul>
          </div>
        );
      })}

      <ErrorText error={dispatch.error ?? unbind.error} />

      {cliError && (
        <Modal title={cliError.title} onClose={() => setCliError(null)}>
          <p className="max-h-64 min-h-0 overflow-y-auto text-sm whitespace-pre-wrap text-ink [overflow-wrap:anywhere]">{cliError.message}</p>
        </Modal>
      )}
      {upgrading && (
        <Modal title={t("agents.runner.cli.upgradeTitle", { cli: kindName(upgrading.tool.kind) })} onClose={() => setUpgrading(null)}>
          <div className="flex min-h-0 flex-1 flex-col gap-4">
            <p className="text-sm text-ink">
              {t("agents.runner.cli.upgradeConfirm", {
                cli: kindName(upgrading.tool.kind),
                current: upgrading.tool.currentVersion ?? "current",
                latest: upgrading.tool.latestVersion ?? "latest",
              })}
            </p>
            <ErrorText error={dispatch.error} />
            <div className="flex shrink-0 justify-end gap-2">
              <Button variant="plain" onClick={() => setUpgrading(null)}>
                {t("common.cancel")}
              </Button>
              <Button
                disabled={dispatch.isPending}
                onClick={() =>
                  dispatch.mutate({
                    runnerId: upgrading.runner.id,
                    input: { type: "cli_upgrade", kind: upgrading.tool.kind, confirmed: true },
                  })
                }
                data-cli-upgrade-confirm
              >
                {t("agents.runner.cli.upgrade")}
              </Button>
            </div>
          </div>
        </Modal>
      )}

      {renaming && (
        <Modal title={t("agents.runner.renameTitle")} onClose={() => setRenaming(null)}>
          <div className="flex min-h-0 flex-1 flex-col gap-4">
            <input
              value={renameDraft}
              onChange={(e) => setRenameDraft(e.target.value)}
              maxLength={60}
              className={inputClass}
              data-runner-rename-input
            />
            <ErrorText error={rename.error} />
            <div className="flex shrink-0 justify-end gap-2">
              <Button variant="plain" onClick={() => setRenaming(null)}>
                {t("common.cancel")}
              </Button>
              <Button
                disabled={rename.isPending || !renameDraft.trim()}
                onClick={() => rename.mutate({ runnerId: renaming.id, name: renameDraft.trim() })}
                data-runner-rename-confirm
              >
                {t("common.save")}
              </Button>
            </div>
          </div>
        </Modal>
      )}

      {updating && (
        <Modal title={t("agents.runner.updateTitle")} onClose={() => setUpdating(null)}>
          <div className="flex min-h-0 flex-1 flex-col gap-4">
            <p className="text-sm text-ink [overflow-wrap:anywhere]">{t("agents.runner.updateConfirm", { name: updating.name })}</p>
            <div className="flex shrink-0 justify-end gap-2">
              <Button variant="plain" onClick={() => setUpdating(null)}>
                {t("common.cancel")}
              </Button>
              <Button
                disabled={dispatch.isPending}
                onClick={() => {
                  dispatch.mutate({ runnerId: updating.id, input: { type: "runner_update", confirmed: true } });
                  setUpdating(null);
                }}
                data-runner-update-confirm
              >
                {t("agents.runner.update")}
              </Button>
            </div>
          </div>
        </Modal>
      )}

      {unbinding && (
        <Modal title={t("agents.runner.unbind")} onClose={() => setUnbinding(null)}>
          <div className="flex min-h-0 flex-1 flex-col gap-4">
            <p className="text-sm text-ink [overflow-wrap:anywhere]">{t("agents.runner.unbindConfirm", { name: unbinding.name })}</p>
            <ErrorText error={unbind.error} />
            <div className="flex shrink-0 justify-end gap-2">
              <Button variant="plain" onClick={() => setUnbinding(null)}>
                {t("common.cancel")}
              </Button>
              <Button variant="danger" disabled={unbind.isPending} onClick={() => unbind.mutate(unbinding.id)} data-runner-unbind-confirm>
                {t("agents.runner.unbind")}
              </Button>
            </div>
          </div>
        </Modal>
      )}

      {loginTarget && (
        <RemoteLoginModal
          runner={loginTarget.runner}
          kind={loginTarget.kind}
          initialCommandId={loginTarget.existingCommandId}
          spaceId={spaceId}
          onClose={() => {
            setLoginTarget(null);
            invalidateAll();
          }}
        />
      )}

      {workdirRunner && (
        <WorkDirModal
          runner={workdirRunner}
          onClose={() => {
            setWorkdirRunner(null);
            invalidateAll();
          }}
        />
      )}

      {scanRunner && (
        <HostAccountsModal
          runner={scanRunner}
          spaceId={spaceId}
          onClose={() => {
            setScanRunner(null);
            invalidateAll();
          }}
        />
      )}
    </div>
  );
}

/** Account + inline multi-pool/short/long Quota + collapsed ProbeDetails + Usage + Threshold + Lifecycle controls. */
export function RunnerAccountBlock({
  row: r,
  indented = false,
  busy,
  onOpenAgent,
  onStartStop,
  onRestart,
  onDelete,
  onRemove,
  onEditThreshold,
  onEditProxy,
  onRename,
}: {
  row: UnifiedAccountRow;
  indented?: boolean;
  busy: boolean;
  onOpenAgent: (identityId: string) => void;
  onStartStop: (a: RunnerAccountInfo) => void;
  onRestart?: (a: RunnerAccountInfo) => void;
  onDelete: (a: RunnerAccountInfo) => void;
  onRemove: (() => void) | null;
  onEditThreshold: () => void;
  onEditProxy?: () => void;
  onRename?: (name: string) => void | Promise<unknown>;
}) {
  const [usageOpen, setUsageOpen] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [nameDraft, setNameDraft] = useState(r.name);
  const shown = r.shown;
  const paused = !!shown?.paused || (!!r.account && !r.account.enabled);
  const badge: { variant: "neutral" | "good" | "warn" | "bad"; label: MessageKey } =
    r.account?.conflictReason === "account_conflict"
      ? { variant: "bad", label: "agents.accounts.conflict" }
      : r.health === "offline"
        ? { variant: "neutral", label: "agents.offline" }
        : paused
          ? { variant: "warn", label: "agents.accounts.state.paused" }
          : r.thresholdReached
            ? { variant: "warn", label: "agents.quota.threshold.reached" }
            : shown?.quota?.state === "signed_out"
              ? { variant: "neutral", label: "agents.quota.signedOut" }
              : shown?.quota?.state === "unknown"
                ? { variant: "neutral", label: "agents.quota.unknown" }
                : HEALTH_BADGE[r.health];

  const env: MessageKey | null = r.account
    ? r.account.environment === "host"
      ? "agents.accounts.env.host"
      : "agents.accounts.env.isolated"
    : null;
  const keyAccount = isApiKeyAccountLabel(r.account?.maskedHandle, r.account?.label, r.name, shown?.name, shown?.plan?.account?.label);
  const rawPlan = shown?.plan ?? r.account?.plan ?? null;
  const plan = keyAccount ? planWithoutApiKeyWindows(rawPlan, r.account?.maskedHandle, r.account?.label, r.name, shown?.name, shown?.plan?.account?.label) : rawPlan;
  const windows = plan?.windows?.length ? sortPlanWindows(plan.windows, r.kind) : [];
  const why = windows.length || (keyAccount && r.tokens > 0) ? "" : shown && !keyAccount ? whyNoPlan(shown) : t("agents.plan.empty");
  const usage = r.entry ? usageToday(r.entry) : [];
  const shared = shown?.sharedAccount?.isShared ? shown.sharedAccount : null;
  const qText = shown ? quotaText(shown.quota, shown.scope === "conversation") : "";
  const thresholdLabel = r.threshold.enabled
    ? t("agents.quota.threshold.on", { percent: r.threshold.minRemainingPercent })
    : t("agents.quota.threshold.label");
  const canThreshold = Boolean(r.account || shown);

  return (
    <li
      className={`space-y-3 py-3.5 ${indented ? "px-4 @3xl:pr-5 @3xl:pl-12" : "px-4 @3xl:px-5"}`}
      data-account-block={r.key}
      data-row-health={r.health}
    >
      {/* Account header + same-row actions */}
      <div className="flex min-h-9 min-w-0 flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-40 flex-1 items-center gap-2">
          {!indented && <AgentMark kind={r.kind} size={24} agent={shown ?? undefined} />}
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 items-center gap-1.5 @3xl:gap-2">
              {onRename && shown && !renaming ? (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setNameDraft(r.name);
                    setRenaming(true);
                  }}
                  className="min-w-0 truncate text-sm font-semibold text-ink outline-none hover:text-link focus-visible:ring-2 focus-visible:ring-accent"
                  title={t("agents.accounts.rename")}
                  data-account-rename={r.key}
                >
                  {r.name}
                </button>
              ) : r.entry ? (
                <button
                  type="button"
                  onClick={() => onOpenAgent(r.key)}
                  className="min-w-0 truncate text-sm font-semibold text-ink outline-none hover:text-link focus-visible:ring-2 focus-visible:ring-accent"
                  title={r.name}
                >
                  {r.name}
                </button>
              ) : (
                <span className="min-w-0 truncate text-sm font-semibold text-ink" title={r.name}>
                  {r.name}
                </span>
              )}
              <Badge variant={badge.variant}>{t(badge.label)}</Badge>
              {env && <Badge variant="neutral" className="@max-sm:hidden">{t(env)}</Badge>}
              {shared && (
                <Badge variant="neutral" className="@max-xl:hidden">
                  {t("agents.quota.sharedAccount.badge", { count: shared.sharedWith.length })}
                </Badge>
              )}
            </div>
            <div className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-0.5 text-xs text-dim tabular-nums">
              {env && <span className="@sm:hidden">{t(env)}</span>}
              {r.account?.maskedHandle && (
                <span className="truncate" title={r.account.maskedHandle}>
                  {r.account.maskedHandle}
                </span>
              )}
              {qText && <span className="truncate">{qText}</span>}
              {shown?.quota?.resetsAt && (
                <span className="shrink-0">{t("agents.quota.until", { time: clock(shown.quota.resetsAt) })}</span>
              )}
              {plan?.at && (
                <span className="shrink-0">
                  <Ago at={plan.at} />
                </span>
              )}
            </div>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {r.entry && (
            <IconButton label={t("agents.quota.manageAgent")} onClick={() => onOpenAgent(r.key)} className="size-8" data-agent-manage={r.key}>
              <Bot size={16} />
            </IconButton>
          )}
          {canThreshold && (
            <Button
              size="sm"
              variant="plain"
              disabled={busy}
              onClick={onEditThreshold}
              aria-label={t("agents.quota.threshold.label")}
              title={t("agents.quota.threshold.label")}
              className="w-8 px-0 @sm:w-auto @sm:px-3"
              data-account-threshold-btn={r.key}
            >
              <SlidersHorizontal size={13} />
              <span className="@max-sm:hidden tabular-nums">{thresholdLabel}</span>
            </Button>
          )}
          {r.account && onEditProxy ? (
            <Button
              size="sm"
              variant="plain"
              disabled={busy}
              onClick={onEditProxy}
              aria-label={t("agents.accounts.proxy")}
              title={r.account.proxy ? `${r.account.proxy.protocol.toUpperCase()} ${r.account.proxy.hostPort}` : t("agents.runner.cli.proxyNone")}
              className="w-8 px-0 @sm:w-auto @sm:px-3"
              data-account-proxy-btn={r.key}
            >
              <Globe size={13} />
              <span className="@max-sm:hidden">{t("agents.accounts.proxy")}</span>
            </Button>
          ) : canThreshold ? (
            <span className="inline-flex h-8 w-8 shrink-0 items-center justify-center @sm:w-16" aria-hidden />
          ) : null}
          {r.account && (
            <>
              <IconButton
                label={r.account.enabled ? t("agents.accounts.stop") : t("agents.accounts.start")}
                disabled={busy}
                onClick={() => onStartStop(r.account!)}
                className="size-8"
                data-account-start-stop={r.key}
              >
                {r.account.enabled ? <Pause size={15} /> : <Play size={15} />}
              </IconButton>
              {onRestart && r.account.environment === "isolated" ? (
                <IconButton
                  label={t("agents.accounts.restart")}
                  disabled={busy}
                  onClick={() => onRestart(r.account!)}
                  className="size-8"
                  data-account-restart={r.key}
                >
                  <RotateCw size={16} />
                </IconButton>
              ) : (
                <span className="size-9 shrink-0" aria-hidden />
              )}
              {r.account.deletedAt || (r.account.enabled && (r.account.state === "online" || r.account.state === "busy" || (!r.shown?.paused && (r.shown?.status === "online" || r.shown?.status === "busy")))) ? (
                <span className="size-9 shrink-0" aria-hidden />
              ) : (
                <IconButton
                  label={t("agents.accounts.delete")}
                  disabled={busy}
                  onClick={() => onDelete(r.account!)}
                  className="size-8"
                  data-account-delete={r.key}
                >
                  <Trash2 size={15} />
                </IconButton>
              )}
            </>
          )}
          {onRemove && (
            <IconButton
              label={t("agents.accounts.removeAgent")}
              disabled={busy}
              onClick={onRemove}
              className="size-8"
              data-remove-agent
            >
              <Trash2 size={15} />
            </IconButton>
          )}
        </div>
      </div>

      {renaming && onRename && (
        <form
          className="flex h-9 min-w-0 items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            const next = nameDraft.trim();
            if (!next || next === r.name) {
              setRenaming(false);
              return;
            }
            void Promise.resolve(onRename(next)).then(
              () => setRenaming(false),
              () => undefined,
            );
          }}
        >
          <input
            value={nameDraft}
            onChange={(event) => setNameDraft(event.target.value)}
            className={`${inputClass} h-9 min-w-0 flex-1`}
            maxLength={80}
            autoFocus
            data-account-rename-input={r.key}
          />
          <Button size="sm" type="submit" disabled={busy || !nameDraft.trim()}>
            {t("common.save")}
          </Button>
          <Button size="sm" variant="plain" type="button" onClick={() => setRenaming(false)}>
            {t("common.cancel")}
          </Button>
        </form>
      )}

      {/* Account layer, then one row per model pool so an exhausted pool is named. */}
      {windows.length > 0 ? (
        <div className="space-y-3" data-account-limits={r.key}>
          {[...new Set(windows.map((w) => quotaModelLayer(w.name)))].map((layer) => {
            const group = windows.filter((w) => quotaModelLayer(w.name) === layer);
            return (
              <div key={layer || "account"} className="space-y-2" data-quota-model={layer || "account"}>
                {layer ? <p className="h-5 truncate text-xs font-medium text-ink" title={layer}>{layer}</p> : null}
                <ul className={LIMITS}>
                  {group.map((w, i) => (
                    <Limit key={`${w.name}-${w.minutes ?? i}`} window={w} plan={plan} quota={shown?.quota} />
                  ))}
                </ul>
              </div>
            );
          })}
        </div>
      ) : why && (
        <p className="text-xs text-dim" data-no-plan>
          {why}
        </p>
      )}

      {/* Token Usage Summary + Collapsible Usage Table */}
      <div className="flex h-7 min-w-0 items-center justify-between gap-2 text-xs text-dim tabular-nums">
        <span className="truncate" title={r.tokens.toLocaleString()}>{t("agents.quota.panel.spentToday", { tokens: fmtTokens(r.tokens) })}</span>
        {usage.length > 0 && (
          <button
            type="button"
            aria-expanded={usageOpen}
            onClick={() => setUsageOpen((v) => !v)}
            className="inline-flex h-7 shrink-0 items-center gap-1 rounded-lg px-2 text-xs font-medium text-link outline-none hover:bg-fill-hover focus-visible:ring-2 focus-visible:ring-accent"
            data-account-usage-toggle={r.key}
          >
            <span>{t("agents.quota.usageDetail")}</span>
            <ChevronRight size={14} className={`transition-transform motion-reduce:transition-none ${usageOpen ? "rotate-90" : ""}`} />
          </button>
        )}
      </div>

      {usageOpen && usage.length > 0 && (
        <div className="border-t border-line pt-3">
          <UsageTable list={usage} />
        </div>
      )}

      {/* Probe Details strictly collapsed by default (DESIGN.md §5) */}
      {shown?.quota?.probe && <ProbeDetails probe={shown.quota.probe} collapsible defaultOpen={false} />}
    </li>
  );
}

/** Fixed-height skeleton matching RunnerControlSection rows so CLS stays near 0. */
export function RunnerControlSkeleton() {
  return (
    <div className={`${cardClass} @container divide-y divide-line overflow-hidden`}>
      <div className={RUNNER_HEADER}>
        <SkeletonBar className="size-5 shrink-0" />
        <div className="min-w-0 flex-1 space-y-2">
          <SkeletonBar className="h-3.5 w-36" />
          <SkeletonBar className="h-3 w-24" />
        </div>
        <SkeletonBar className="h-8 w-24 shrink-0" />
      </div>
      <div className={RUNNER_TOOLBAR}>
        <SkeletonBar className="h-3 w-40" />
        <SkeletonBar className="ml-auto h-7 w-28 shrink-0" />
      </div>
      <div className="h-12" aria-hidden />
      {[0, 1, 2].map((i) => (
        <div key={i} className={CLI_ROW}>
          <SkeletonBar className="size-8 shrink-0" />
          <SkeletonBar className="size-8 shrink-0" />
          <SkeletonBar className="size-6 shrink-0" />
          <div className="min-w-0 flex-1 space-y-1.5">
            <SkeletonBar className="h-3.5 w-28" />
            <SkeletonBar className="h-3 w-20" />
          </div>
          <SkeletonBar className="h-8 w-16 shrink-0" />
        </div>
      ))}
    </div>
  );
}

/** One-time terminal bind modal: copy once, runner connects cleanly with zero accounts to ownerUserId. */
export function BindRunnerModal({ onClose, embedded = false }: { onClose: () => void; embedded?: boolean }) {
  const qc = useQueryClient();
  const [windows, setWindows] = useState(detectWindows);
  const [deviceName, setDeviceName] = useState("");
  const [binding, setBinding] = useState<RunnerBindCodeInfo | null>(null);

  const create = useMutation({
    mutationFn: (name: string) =>
      api<{ binding: RunnerBindCodeInfo }>("/runner-control/bind-codes", {
        method: "POST",
        body: name.trim() ? { name: name.trim() } : {},
      }),
    onSuccess: (res) => setBinding(res.binding),
  });

  useEffect(() => {
    if (!binding && !create.isPending && !create.isError) create.mutate("");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const live = useQuery({
    queryKey: ["personal-runner-bind", binding?.id],
    queryFn: () => api<{ binding: RunnerBindCodeInfo }>(`/runner-control/bind-codes/${binding!.id}`),
    enabled: Boolean(binding?.id),
    refetchInterval: (q) => (q.state.data?.binding.status === "bound" || q.state.data?.binding.status === "expired" ? false : 2500),
  });

  const status = live.data?.binding.status ?? binding?.status ?? "waiting";
  const boundRunner = live.data?.binding.runner ?? null;

  useEffect(() => {
    if (status === "bound") {
      void qc.invalidateQueries({ queryKey: ["personal-runners"] });
    }
  }, [status, qc]);

  const commandText = windows ? binding?.windowsCommand ?? "" : binding?.command ?? "";

  const panel = (
      <div className="flex min-h-0 flex-1 flex-col gap-4" data-bind-runner-modal={status}>
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-1 -m-1">
          {status !== "bound" && (
            <div className="flex flex-wrap items-end gap-3">
              <label className="min-w-0 flex-1 space-y-1.5">
                <span className="block text-xs font-medium text-dim">{t("agents.runner.bindName")}</span>
                <input
                  value={deviceName}
                  maxLength={60}
                  placeholder={t("agents.connect.name.auto")}
                  onChange={(e) => setDeviceName(e.target.value)}
                  onBlur={() => {
                    if (deviceName.trim()) create.mutate(deviceName);
                  }}
                  className={inputClass}
                  data-bind-runner-name
                />
              </label>
              <Segments
                label={t("agents.connect.paste")}
                options={[
                  { value: "unix" as const, label: "macOS / Linux" },
                  { value: "windows" as const, label: "Windows" },
                ]}
                value={windows ? "windows" : "unix"}
                onChange={(v) => setWindows(v === "windows")}
              />
            </div>
          )}

          {status === "bound" ? (
            <div className="flex items-center gap-3 rounded-2xl bg-fill p-4">
              <CheckCircle2 size={20} className="shrink-0 text-good" />
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-semibold text-ink">{boundRunner?.name ?? t("agents.runner.bindDone")}</p>
                <p className="text-xs text-good">{t("agents.runner.bindDone")}</p>
              </div>
            </div>
          ) : commandText ? (
            <div className="space-y-3">
              <CopyLine label={t("agents.connect.paste")} text={commandText} />
              <div className="flex items-center justify-between gap-2 text-xs text-dim">
                <span className="flex items-center gap-2">
                  <LoaderCircle size={14} className="shrink-0 animate-spin motion-reduce:animate-none" />
                  {t("agents.runner.bindWaiting")}
                </span>
                <Button variant="ghost" size="sm" disabled={create.isPending} onClick={() => create.mutate(deviceName)}>
                  <RefreshCw size={14} />
                  {t("agents.guide.refreshCode")}
                </Button>
              </div>
            </div>
          ) : (
            <div className="flex h-12 items-center gap-2 rounded-2xl bg-fill px-4 text-sm text-dim">
              <LoaderCircle size={15} className="animate-spin motion-reduce:animate-none" />
              {t("common.loading")}
            </div>
          )}
          <ErrorText error={create.error ?? live.error} />
        </div>

        {!embedded && (
        <div className="flex shrink-0 justify-end gap-2">
          <Button variant={status === "bound" ? "primary" : "plain"} onClick={onClose}>
            {t(status === "bound" ? "common.close" : "common.cancel")}
          </Button>
        </div>
        )}
      </div>
  );
  if (embedded) return panel;
  return (
    <Modal title={t("agents.runner.bindTitle")} onClose={onClose}>
      {panel}
    </Modal>
  );
}

/** Formats a byte size, switching to GB once the value reaches 1024 MB. */
export const formatWorkDirBytes = (bytes: number): string => {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  const mb = bytes / (1024 * 1024);
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  return `${(mb / 1024).toFixed(1)} GB`;
};

/** Web-managed single working directory: measure automatically, then migrate everything after confirmation. */
export function WorkDirModal({ runner, onClose }: { runner: PersonalRunnerInfo; onClose: () => void }) {
  const ws: RunnerWorkspaceConfig | null | undefined = runner.workspaceConfig;
  const current = ws?.defaultDir || ws?.cloneRoot || ws?.chatRoot;
  const [dirPath, setDirPath] = useState(ws?.defaultDir ?? current ?? "");
  const [commandId, setCommandId] = useState<string | null>(null);
  const [pendingBytes, setPendingBytes] = useState<number | null>(null);
  const inspectTimer = useRef<number | null>(null);

  useEffect(() => {
    setDirPath(ws?.defaultDir ?? current ?? "");
  }, [ws?.defaultDir, current]);

  const send = useMutation({
    mutationFn: (input: RunnerCommandCreateInput) =>
      api<{ command: RunnerCommandInfo }>(`/runner-control/runners/${runner.id}/commands`, {
        method: "POST",
        body: input,
      }),
    onSuccess: (res) => setCommandId(res.command.id),
  });

  const cmdQuery = useQuery({
    queryKey: ["personal-runner-cmd", commandId],
    queryFn: () => api<{ command: RunnerCommandInfo }>(`/runner-control/commands/${commandId!}`),
    enabled: Boolean(commandId),
    refetchInterval: (q) => {
      const s = q.state.data?.command.status;
      return s === "succeeded" || s === "failed" || s === "canceled" ? false : 1200;
    },
  });

  const cmd = cmdQuery.data?.command ?? null;
  const running = Boolean(cmd && (cmd.status === "pending" || cmd.status === "running"));
  const confirmNeeded = cmd?.result && typeof cmd.result === "object" && (cmd.result as { code?: string }).code === "confirm_migrate";
  const measuredBytes =
    pendingBytes ??
    (typeof (cmd?.result as { bytes?: unknown } | null)?.bytes === "number" ? ((cmd?.result as { bytes: number }).bytes) : null) ??
    ws?.sizeBytes ??
    null;

  useEffect(() => {
    if (confirmNeeded && typeof (cmd?.result as { bytes?: unknown }).bytes === "number") {
      setPendingBytes((cmd?.result as { bytes: number }).bytes);
    }
    if (cmd?.status === "succeeded" && !confirmNeeded) setPendingBytes(null);
  }, [cmd, confirmNeeded]);

  const inspectPath = (path: string) => {
    if (!path.trim() || send.isPending || running) return;
    send.mutate({ type: "workdir_inspect", path: path.trim() });
  };

  useEffect(() => {
    inspectPath(dirPath || current || "");
    return () => {
      if (inspectTimer.current) window.clearTimeout(inspectTimer.current);
    };
    // Measure once when the dialog opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runner.id]);

  const inspection = (cmd?.result as { inspection?: { ok?: boolean; error?: string; writable?: boolean } } | null)?.inspection;
  const inspectFailed = inspection?.ok === false;

  return (
    <Modal title={t("agents.runner.workdirTitle")} onClose={onClose}>
      <div className="flex min-h-0 flex-1 flex-col gap-4" data-workdir-modal>
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-1 -m-1">
          <div className="flex h-14 min-w-0 items-center justify-between gap-2 text-xs">
            <span className="min-w-0 flex-1 select-text overflow-y-auto font-mono text-ink [overflow-wrap:anywhere] max-h-14" title={current ?? undefined}>
              {current || t("agents.runner.workdirMissing")}
            </span>
            {(ws?.defaultDir || current) && (
              <Badge variant={ws?.defaultDirExists && ws?.defaultDirWritable ? "good" : "warn"}>
                {t(ws?.defaultDirExists && ws?.defaultDirWritable ? "agents.runner.workdirValid" : "agents.runner.workdirInvalid")}
              </Badge>
            )}
          </div>

          <div className="space-y-2" data-workdir-paths>
            {[
              [t("agents.runner.workdirRepos"), ws?.cloneRoot],
              ...((ws?.checkoutDirs?.length ? ws.checkoutDirs : [ws?.checkoutDir || (ws?.defaultDirIsGit ? ws.defaultDir : null)]).map(
                (dir) => [t("agents.runner.workdirCheckout"), dir] as [string, string | null | undefined],
              )),
              [t("agents.runner.workdirDefault"), ws?.chatRoot],
            ]
              .filter((entry): entry is [string, string] => Boolean(entry[1]))
              .map(([label, dir]) => (
                <CopyLine key={`${label}:${dir}`} label={label} text={dir} />
              ))}
          </div>
          <div className="flex h-8 items-center text-xs text-dim" data-workdir-size>
            <span className="tabular-nums">{t("agents.runner.workdirSize", { size: measuredBytes == null ? "—" : formatWorkDirBytes(measuredBytes) })}</span>
          </div>

          <label className="block space-y-1.5">
            <span className="block text-xs font-medium text-dim">{t("agents.runner.workdirPath")}</span>
            <input
              value={dirPath}
              placeholder={current ?? "~/GitHub"}
              onChange={(e) => {
                const next = e.target.value;
                setDirPath(next);
                setPendingBytes(null);
                if (inspectTimer.current) window.clearTimeout(inspectTimer.current);
                inspectTimer.current = window.setTimeout(() => inspectPath(next), 400);
              }}
              className={`${inputClass} font-mono text-xs`}
              data-workdir-path-input
            />
          </label>

          {cmd && (
            <div className="flex items-center gap-2 rounded-xl bg-fill px-3.5 py-2.5 text-xs" data-workdir-status={cmd.status}>
              {running ? (
                <LoaderCircle size={14} className="shrink-0 animate-spin text-link motion-reduce:animate-none" />
              ) : cmd.status === "succeeded" && !inspectFailed ? (
                <CheckCircle2 size={14} className="shrink-0 text-good" />
              ) : (
                <AlertCircle size={14} className="shrink-0 text-bad" />
              )}
              <span className="min-w-0 flex-1 [overflow-wrap:anywhere] text-ink">
                {confirmNeeded
                  ? t("agents.runner.workdirConfirm", { size: formatWorkDirBytes(measuredBytes ?? 0) })
                  : inspection?.error || cmd.error || cmd.progress}
              </span>
            </div>
          )}

          <ErrorText error={send.error ?? cmdQuery.error} />
        </div>

        <div className="flex shrink-0 flex-wrap justify-end gap-2">
          <Button variant="plain" onClick={onClose}>
            {t("common.close")}
          </Button>
          {confirmNeeded || pendingBytes != null ? (
            <Button
              disabled={!dirPath.trim() || send.isPending || running || inspection?.ok === false}
              onClick={() => send.mutate({ type: "workdir_set", path: dirPath.trim(), target: "default", confirmMigrate: true })}
              data-workdir-confirm-btn
            >
              {t("agents.runner.workdirMigrate")}
            </Button>
          ) : (
            <Button
              disabled={!dirPath.trim() || send.isPending || running || inspection?.ok === false}
              onClick={() => send.mutate({ type: "workdir_set", path: dirPath.trim(), target: "default" })}
              data-workdir-save-btn
            >
              {t("agents.runner.workdirSave")}
            </Button>
          )}
        </div>
      </div>
    </Modal>
  );
}

/** On-demand scan of existing local terminal CLI accounts with explicit opt-in adoption (credentials stay on machine). */
export function HostAccountsModal({
  runner,
  spaceId,
  onClose,
}: {
  runner: PersonalRunnerInfo;
  spaceId: string | null;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const [scanCmdId, setScanCmdId] = useState<string | null>(null);
  const [adoptCmdId, setAdoptCmdId] = useState<string | null>(null);
  const [retryCmdId, setRetryCmdId] = useState<string | null>(null);

  const startScan = useMutation({
    mutationFn: () =>
      api<{ command: RunnerCommandInfo }>(`/runner-control/runners/${runner.id}/commands`, {
        method: "POST",
        body: { type: "host_accounts_scan" },
      }),
    onSuccess: (res) => setScanCmdId(res.command.id),
  });

  const adopt = useMutation({
    mutationFn: (acct: HostDetectedAccount) =>
      api<{ command: RunnerCommandInfo }>(`/runner-control/runners/${runner.id}/commands`, {
        method: "POST",
        body: {
          type: "host_account_adopt",
          kind: acct.kind,
          fingerprint: acct.fingerprint,
          ...(spaceId ? { spaceIds: [spaceId], newSpaces: true } : {}),
        },
      }),
    onSuccess: (res) => {
      setRetryCmdId(null);
      setAdoptCmdId(res.command.id);
    },
  });

  const retryStart = useMutation({
    mutationFn: (accountId: string) =>
      api<{ command: RunnerCommandInfo }>(`/runner-control/runners/${runner.id}/commands`, {
        method: "POST",
        body: { type: "account_start", accountId },
      }),
    onSuccess: (res) => setRetryCmdId(res.command.id),
  });

  useEffect(() => {
    if (!scanCmdId && !startScan.isPending && !startScan.isError) startScan.mutate();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const scanQuery = useQuery({
    queryKey: ["personal-runner-cmd", scanCmdId],
    queryFn: () => api<{ command: RunnerCommandInfo }>(`/runner-control/commands/${scanCmdId!}`),
    enabled: Boolean(scanCmdId),
    refetchInterval: (q) => {
      const s = q.state.data?.command.status;
      return s === "succeeded" || s === "failed" || s === "canceled" ? false : 1200;
    },
  });

  const adoptQuery = useQuery({
    queryKey: ["personal-runner-cmd", adoptCmdId],
    queryFn: () => api<{ command: RunnerCommandInfo }>(`/runner-control/commands/${adoptCmdId!}`),
    enabled: Boolean(adoptCmdId),
    refetchInterval: (q) => {
      const s = q.state.data?.command.status;
      return s === "succeeded" || s === "failed" || s === "canceled" ? false : 1200;
    },
  });

  const retryQuery = useQuery({
    queryKey: ["personal-runner-cmd", retryCmdId],
    queryFn: () => api<{ command: RunnerCommandInfo }>(`/runner-control/commands/${retryCmdId!}`),
    enabled: Boolean(retryCmdId),
    refetchInterval: (q) => {
      const s = q.state.data?.command.status;
      return s === "succeeded" || s === "failed" || s === "canceled" ? false : 1200;
    },
  });

  const scanCmd = scanQuery.data?.command ?? null;
  const adoptCmd = adoptQuery.data?.command ?? null;
  const retryCmd = retryQuery.data?.command ?? null;
  const scanning = startScan.isPending || scanCmd?.status === "pending" || scanCmd?.status === "running";
  const adopting = adopt.isPending || adoptCmd?.status === "pending" || adoptCmd?.status === "running";
  const retrying = retryStart.isPending || retryCmd?.status === "pending" || retryCmd?.status === "running";
  const detected: HostDetectedAccount[] = Array.isArray(scanCmd?.result?.accounts)
    ? (scanCmd.result.accounts as HostDetectedAccount[])
    : [];
  const adoptStartFailed = Boolean(adoptCmd?.status === "failed" && adoptCmd.result?.connected && adoptCmd.result?.startFailed);
  const failedAccountId = adoptStartFailed && typeof adoptCmd?.result?.accountId === "string" ? adoptCmd.result.accountId : null;
  const failedLabel = adoptStartFailed ? String(adoptCmd?.result?.label ?? adoptCmd?.result?.accountId ?? "") : "";
  const failedReason = adoptStartFailed ? String(adoptCmd?.result?.startError ?? adoptCmd?.error ?? "") : "";

  useEffect(() => {
    if (adoptCmd?.status === "succeeded" || adoptStartFailed || retryCmd?.status === "succeeded") {
      void qc.invalidateQueries({ queryKey: ["personal-runners"] });
      if (spaceId) void qc.invalidateQueries({ queryKey: ["runner-accounts", spaceId] });
      void qc.invalidateQueries({ predicate: ({ queryKey: k }) => k[0] === "agents" });
      if (adoptCmd?.status === "succeeded" || adoptStartFailed) startScan.mutate();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [adoptCmd?.status, adoptStartFailed, retryCmd?.status]);

  return (
    <Modal title={t("agents.runner.detectHostTitle")} onClose={onClose}>
      <div className="flex min-h-0 flex-1 flex-col gap-4" data-host-accounts-modal>
        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-1 -m-1">
          {scanning ? (
            <div className="flex h-16 items-center gap-2 rounded-xl bg-fill px-4 text-sm text-dim">
              <LoaderCircle size={15} className="shrink-0 animate-spin text-link motion-reduce:animate-none" />
              <span>{t("common.loading")}</span>
            </div>
          ) : detected.length === 0 ? (
            <div className="flex h-20 items-center justify-center rounded-xl bg-fill px-4 text-center text-sm text-dim">
              {t("agents.runner.detectHostEmpty")}
            </div>
          ) : (
            <ul className="divide-y divide-line overflow-hidden rounded-xl border border-line">
              {detected.map((acct) => (
                <li key={`${acct.kind}-${acct.fingerprint}`} className="flex h-14 min-w-0 items-center gap-3 bg-card px-4">
                  <AgentMark kind={acct.kind} size={24} />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium text-ink">{kindName(acct.kind)}</p>
                    <p className="truncate text-xs text-dim" title={acct.maskedHandle}>
                      {acct.maskedHandle}
                    </p>
                  </div>
                  {acct.alreadyConnected ? (
                    <Badge variant="good">{t("agents.runner.detectHostConnected")}</Badge>
                  ) : (
                    <Button
                      size="sm"
                      variant="plain"
                      disabled={adopting}
                      onClick={() => adopt.mutate(acct)}
                      data-adopt-host-account={acct.kind}
                    >
                      {t("agents.runner.detectHostAdopt")}
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          )}

          {adoptCmd && (
            <div className="space-y-2 rounded-xl bg-fill px-3.5 py-2.5 text-xs" data-connect-start-failed={adoptStartFailed ? "true" : undefined}>
              <div className="flex items-start gap-2">
                {adopting || retrying ? (
                  <LoaderCircle size={14} className="mt-0.5 shrink-0 animate-spin text-link motion-reduce:animate-none" />
                ) : adoptCmd.status === "succeeded" || retryCmd?.status === "succeeded" ? (
                  <CheckCircle2 size={14} className="mt-0.5 shrink-0 text-good" />
                ) : (
                  <AlertCircle size={14} className="mt-0.5 shrink-0 text-bad" />
                )}
                <div className="min-w-0 flex-1 space-y-1">
                  <p className="font-medium text-ink [overflow-wrap:anywhere]">
                    {retryCmd?.status === "succeeded"
                      ? t("agents.runner.cli.loginDone")
                      : adoptStartFailed
                        ? t("agents.runner.cli.connectedStartFailed", { label: failedLabel })
                        : adoptCmd.error || adoptCmd.progress}
                  </p>
                  {adoptStartFailed && retryCmd?.status !== "succeeded" && (
                    <p className="text-bad [overflow-wrap:anywhere]">{retryCmd?.error || failedReason}</p>
                  )}
                </div>
                {failedAccountId && retryCmd?.status !== "succeeded" && (
                  <Button
                    size="sm"
                    variant="plain"
                    disabled={retrying}
                    onClick={() => retryStart.mutate(failedAccountId)}
                    data-retry-start-account={failedAccountId}
                  >
                    <RotateCw size={13} />
                    <span>{t("agents.runner.cli.retryStart")}</span>
                  </Button>
                )}
              </div>
            </div>
          )}

          <ErrorText error={startScan.error ?? adopt.error ?? retryStart.error ?? scanQuery.error ?? adoptQuery.error ?? retryQuery.error} />
        </div>

        <div className="flex shrink-0 justify-end gap-2">
          <Button variant="plain" disabled={scanning} onClick={() => startScan.mutate()}>
            <RefreshCw size={14} />
            {t("agents.runner.detectHost")}
          </Button>
          <Button onClick={onClose}>{t("common.close")}</Button>
        </div>
      </div>
    </Modal>
  );
}

/** Per-account remaining-quota floors, one slider for each plan window the CLI reports. */
export function ThresholdModal({
  row,
  saving,
  error,
  onSave,
  onClose,
}: {
  row: UnifiedAccountRow;
  saving: boolean;
  error: unknown;
  onSave: (value: AgentDispatchQuotaThreshold) => void;
  onClose: () => void;
}) {
  const windows = sortPlanWindows(
    (isApiKeyAccountLabel(row.account?.maskedHandle, row.account?.label, row.name, row.shown?.name, row.shown?.plan?.account?.label)
      ? planWithoutApiKeyWindows(row.shown?.plan ?? row.account?.plan ?? null, row.account?.maskedHandle, row.account?.label, row.name, row.shown?.name, row.shown?.plan?.account?.label)?.windows
      : row.shown?.plan?.windows ?? row.account?.plan?.windows) ?? [],
    row.kind,
  );
  const fallback = row.threshold.minRemainingPercent || DEFAULT_DISPATCH_QUOTA_THRESHOLD;
  const [floors, setFloors] = useState(() =>
    (windows.length ? windows : [{ name: "", minutes: null, usedPercent: null, resetsAt: null }]).map((window) => {
      const saved = row.threshold.floors?.find((floor) => floor.name === window.name && floor.minutes === window.minutes);
      return {
        name: window.name,
        minutes: window.minutes,
        minRemainingPercent: row.threshold.enabled ? (saved?.minRemainingPercent ?? fallback) : 0,
      };
    }),
  );

  /** Keeps a slider value inside 0..95. 0 means that window does not limit dispatch. */
  const clamp = (value: number) => Math.max(0, Math.min(95, Math.round(Number.isFinite(value) ? value : 0)));

  return (
    <Modal title={t("agents.quota.threshold.label")} onClose={onClose}>
      <div className="flex min-h-0 flex-1 flex-col gap-4" data-threshold-modal>
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-1 -m-1">
          <div className="flex items-center gap-3 rounded-xl bg-fill px-3.5 py-2.5">
            <AgentMark kind={row.kind} size={24} />
            <span className="min-w-0 flex-1 truncate text-sm font-semibold text-ink">{row.name}</span>
          </div>

          {floors.map((floor, index) => {
            const clamped = clamp(floor.minRemainingPercent);
            const label = windows.length ? windowName(floor) : t("agents.quota.threshold.percent");
            return (
              <label key={`${floor.name}|${floor.minutes ?? ""}|${index}`} className="block space-y-1.5">
                <span className="block truncate text-xs font-medium text-dim" title={label}>
                  {label}
                </span>
                <div className="flex h-9 items-center gap-3">
                  <input
                    type="range"
                    min={0}
                    max={95}
                    step={1}
                    value={clamped}
                    onChange={(event) =>
                      setFloors((current) =>
                        current.map((item, itemIndex) => (itemIndex === index ? { ...item, minRemainingPercent: Number(event.target.value) } : item)),
                      )
                    }
                    className="h-9 min-w-0 flex-1 accent-accent"
                    data-threshold-percent-slider={index}
                  />
                  <span className="w-12 shrink-0 text-right text-sm font-medium text-ink tabular-nums">{clamped}%</span>
                </div>
              </label>
            );
          })}

          <ErrorText error={error} />
        </div>

        <div className="flex shrink-0 justify-end gap-2">
          <Button
            variant="plain"
            disabled={saving}
            onClick={() => setFloors((current) => current.map((floor) => ({ ...floor, minRemainingPercent: 0 })))}
            data-threshold-clear-btn
          >
            {t("agents.quota.threshold.clear")}
          </Button>
          <Button variant="plain" onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button
            disabled={saving}
            onClick={() => {
              const next = floors.map((floor) => ({ ...floor, minRemainingPercent: clamp(floor.minRemainingPercent) }));
              const limited = next.filter((floor) => floor.minRemainingPercent > 0);
              onSave(
                limited.length
                  ? {
                      enabled: true,
                      minRemainingPercent: Math.min(...limited.map((floor) => floor.minRemainingPercent)),
                      floors: next,
                    }
                  : { enabled: false, minRemainingPercent: fallback, floors: [] },
              );
            }}
            data-threshold-save-btn
          >
            {t("common.confirm")}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

type ProxyProtocolChoice = "none" | "http" | "https" | "socks5";

/** Compact proxy fields: four protocol segments, then host/port and optional auth. */
function AccountProxyFields({
  protocol,
  host,
  port,
  user,
  password,
  invalid,
  onProtocol,
  onHost,
  onPort,
  onUser,
  onPassword,
}: {
  protocol: ProxyProtocolChoice;
  host: string;
  port: string;
  user: string;
  password: string;
  invalid: boolean;
  onProtocol: (value: ProxyProtocolChoice) => void;
  onHost: (value: string) => void;
  onPort: (value: string) => void;
  onUser: (value: string) => void;
  onPassword: (value: string) => void;
}) {
  return (
    <div className="space-y-2" data-remote-login-proxy={protocol} data-account-proxy-fields>
      <div className="min-w-0 space-y-1.5">
        <span className="block text-xs font-medium text-dim">{t("agents.runner.cli.proxy")}</span>
        <Segments
          className="flex w-full"
          label={t("agents.runner.cli.proxy")}
          value={protocol}
          onChange={onProtocol}
          options={[
            { value: "none", label: t("agents.runner.cli.proxyNone"), data: "proxy-none" },
            { value: "http", label: t("agents.runner.cli.proxyHttp"), data: "proxy-http" },
            { value: "https", label: t("agents.runner.cli.proxyHttps"), data: "proxy-https" },
            { value: "socks5", label: t("agents.runner.cli.proxySocks5"), data: "proxy-socks5" },
          ]}
        />
      </div>
      {protocol !== "none" && (
        <>
          <div className="grid grid-cols-[minmax(0,1fr)_5.5rem] gap-2">
            <label className="block min-w-0 space-y-1.5">
              <span className="block text-xs font-medium text-dim">{t("agents.runner.cli.proxyHost")}</span>
              <input
                value={host}
                maxLength={253}
                autoComplete="off"
                spellCheck={false}
                onChange={(e) => onHost(e.target.value)}
                aria-invalid={invalid}
                className={`${inputClass} h-9 py-0 font-mono text-xs`}
                data-remote-login-proxy-host
              />
            </label>
            <label className="block min-w-0 space-y-1.5">
              <span className="block text-xs font-medium text-dim">{t("agents.runner.cli.proxyPort")}</span>
              <input
                value={port}
                inputMode="numeric"
                maxLength={5}
                onChange={(e) => onPort(e.target.value.replace(/[^\d]/g, ""))}
                aria-invalid={invalid}
                className={`${inputClass} h-9 py-0 tabular-nums`}
                data-remote-login-proxy-port
              />
            </label>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <label className="block min-w-0 space-y-1.5">
              <span className="block text-xs font-medium text-dim">{t("agents.runner.cli.proxyUser")}</span>
              <input
                value={user}
                maxLength={120}
                autoComplete="off"
                onChange={(e) => onUser(e.target.value)}
                className={`${inputClass} h-9 py-0`}
                data-remote-login-proxy-user
              />
            </label>
            <label className="block min-w-0 space-y-1.5">
              <span className="block text-xs font-medium text-dim">{t("agents.runner.cli.proxyPassword")}</span>
              <input
                type="password"
                value={password}
                maxLength={200}
                autoComplete="new-password"
                onChange={(e) => onPassword(e.target.value)}
                className={`${inputClass} h-9 py-0`}
                data-remote-login-proxy-password
              />
            </label>
          </div>
        </>
      )}
    </div>
  );
}

/** Edits or clears the proxy of an account that is already added. */
export function ProxyModal({
  row,
  saving,
  error,
  onSave,
  onClose,
}: {
  row: UnifiedAccountRow;
  saving: boolean;
  error: unknown;
  onSave: (proxy: { protocol: "none" | "http" | "https" | "socks5"; host?: string; port?: number; username?: string; password?: string } | null) => void;
  onClose: () => void;
}) {
  const saved = row.account?.proxy ?? null;
  const hostPort = saved?.hostPort ?? "";
  const split = hostPort.lastIndexOf(":");
  const [protocol, setProtocol] = useState<ProxyProtocolChoice>(saved?.protocol === "socks5h" ? "socks5" : (saved?.protocol ?? "none"));
  const [host, setHost] = useState(split > 0 ? hostPort.slice(0, split) : "");
  const [port, setPort] = useState(split > 0 ? hostPort.slice(split + 1) : "");
  const [user, setUser] = useState("");
  const [password, setPassword] = useState("");
  const payload =
    protocol === "none"
      ? ({ protocol: "none" } as const)
      : {
          protocol,
          host: host.trim(),
          port: Number(port),
          ...(user.trim() ? { username: user.trim() } : {}),
          ...(password ? { password } : {}),
        };
  const invalid = protocol !== "none" && !parseRunnerAccountProxy(payload);

  return (
    <Modal title={t("agents.runner.cli.proxy")} onClose={onClose}>
      <div className="flex min-h-0 flex-1 flex-col gap-4" data-proxy-modal>
        <div className="flex h-10 items-center gap-3 rounded-xl bg-fill px-3.5">
          <AgentMark kind={row.kind} size={24} />
          <span className="min-w-0 flex-1 truncate text-sm font-semibold text-ink">{row.name}</span>
        </div>
        <AccountProxyFields
          protocol={protocol}
          host={host}
          port={port}
          user={user}
          password={password}
          invalid={invalid}
          onProtocol={setProtocol}
          onHost={setHost}
          onPort={setPort}
          onUser={setUser}
          onPassword={setPassword}
        />
        <ErrorText error={error} />
        <div className="flex h-9 justify-end gap-2">
          <Button variant="plain" onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button
            disabled={saving || invalid}
            onClick={() => onSave(protocol === "none" ? null : payload)}
            data-proxy-save-btn
          >
            {t("common.save")}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

/** Remote CLI official OAuth login & strict loopback callback replay modal. */
export function RemoteLoginModal({
  runner,
  kind,
  initialCommandId,
  spaceId,
  restore,
  onClose,
}: {
  runner: PersonalRunnerInfo;
  kind: AgentCliKind;
  initialCommandId?: string;
  spaceId: string | null;
  /** The disconnected agent this login brings back. */
  restore?: { identityId: string; name: string; proxy?: RunnerAccountProxyInfo | null };
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const [label, setLabel] = useState("");
  const restoredHostPort = restore?.proxy?.hostPort ?? "";
  const restoredSplit = restoredHostPort.lastIndexOf(":");
  const [proxyProtocol, setProxyProtocol] = useState<ProxyProtocolChoice>(
    restore?.proxy?.protocol === "socks5h" ? "socks5" : (restore?.proxy?.protocol ?? "none"),
  );
  const [proxyHost, setProxyHost] = useState(restoredSplit > 0 ? restoredHostPort.slice(0, restoredSplit) : "");
  const [proxyPort, setProxyPort] = useState(restoredSplit > 0 ? restoredHostPort.slice(restoredSplit + 1) : "");
  const [proxyUser, setProxyUser] = useState("");
  const [proxyPassword, setProxyPassword] = useState("");
  const proxyPayload =
    proxyProtocol === "none"
      ? undefined
      : {
          protocol: proxyProtocol,
          host: proxyHost.trim(),
          port: Number(proxyPort),
          ...(proxyUser.trim() ? { username: proxyUser.trim() } : {}),
          ...(proxyPassword ? { password: proxyPassword } : {}),
        };
  const proxyInvalid = proxyProtocol !== "none" && !parseRunnerAccountProxy(proxyPayload);
  const [commandId, setCommandId] = useState<string | null>(initialCommandId ?? null);
  const [retryCmdId, setRetryCmdId] = useState<string | null>(null);
  const [callbackUrl, setCallbackUrl] = useState("");
  const [mode, setMode] = useState<"account" | "key">("account");
  const [apiKey, setApiKey] = useState("");
  const keyLogin = cliSupportsKeyLogin(kind);
  const [baseUrl, setBaseUrl] = useState("");
  const custom = supportsGateway(kind) && Boolean(baseUrl.trim());
  const insecureHttp = custom && /^http:/i.test(baseUrl.trim());
  const invalidUrl = custom && !gatewayBaseUrl(kind, baseUrl.trim());

  const startLogin = useMutation({
    mutationFn: () =>
      api<{ command: RunnerCommandInfo }>(`/runner-control/runners/${runner.id}/commands`, {
        method: "POST",
        body: {
          type: "account_login_start",
          kind,
          ...(label.trim() ? { label: label.trim() } : {}),
          ...(spaceId ? { spaceIds: [spaceId], newSpaces: true } : {}),
          ...(restore ? { restoreIdentityId: restore.identityId } : {}),
          proxy: proxyPayload ?? null,
        },
      }),
    onSuccess: (res) => {
      setRetryCmdId(null);
      setCommandId(res.command.id);
    },
  });

  const startKeyLogin = useMutation({
    mutationFn: () =>
      api<{ command: RunnerCommandInfo }>(`/runner-control/runners/${runner.id}/commands`, {
        method: "POST",
        body: {
          ...(custom ? { type: "account_login_gateway", baseUrl: baseUrl.trim() } : { type: "account_login_key" }),
          kind,
          apiKey: apiKey.trim(),
          ...(label.trim() ? { label: label.trim() } : {}),
          ...(spaceId ? { spaceIds: [spaceId], newSpaces: true } : {}),
          ...(restore ? { restoreIdentityId: restore.identityId } : {}),
          proxy: proxyPayload ?? null,
        },
      }),
    onSuccess: (res) => {
      qc.setQueryData(["personal-runner-cmd", res.command.id], res);
      void qc.invalidateQueries({ queryKey: ["personal-runners"] });
      setApiKey("");
      setRetryCmdId(null);
      setCommandId(res.command.id);
    },
  });

  const retryStart = useMutation({
    mutationFn: (accountId: string) =>
      api<{ command: RunnerCommandInfo }>(`/runner-control/runners/${runner.id}/commands`, {
        method: "POST",
        body: { type: "account_start", accountId },
      }),
    onSuccess: (res) => setRetryCmdId(res.command.id),
  });

  const cmdQuery = useQuery({
    queryKey: ["personal-runner-cmd", commandId],
    queryFn: () => api<{ command: RunnerCommandInfo }>(`/runner-control/commands/${commandId!}`),
    enabled: Boolean(commandId),
    refetchInterval: (q) => {
      const s = q.state.data?.command.status;
      return s === "succeeded" || s === "failed" || s === "canceled" ? false : 1500;
    },
  });

  const retryQuery = useQuery({
    queryKey: ["personal-runner-cmd", retryCmdId],
    queryFn: () => api<{ command: RunnerCommandInfo }>(`/runner-control/commands/${retryCmdId!}`),
    enabled: Boolean(retryCmdId),
    refetchInterval: (q) => {
      const s = q.state.data?.command.status;
      return s === "succeeded" || s === "failed" || s === "canceled" ? false : 1200;
    },
  });

  const command = useRunnerCommands(cmdQuery.data ? [cmdQuery.data.command] : [])[0] ?? null;
  const isKey = command && KEY_LOGIN_TYPES.includes(command.type);
  const retryCmd = retryQuery.data?.command ?? null;
  const retrying = retryStart.isPending || retryCmd?.status === "pending" || retryCmd?.status === "running";
  const startFailed = Boolean(command?.status === "failed" && command.result?.connected && command.result?.startFailed);
  const failedKeyId = isKey && command.status === "failed" && !startFailed ? command.id : null;
  useEffect(() => {
    if (!failedKeyId) return;
    const timer = setTimeout(() => setCommandId(null), FAILURE_DISPLAY_MS);
    return () => clearTimeout(timer);
  }, [failedKeyId]);
  const failedAccountId = startFailed && typeof command?.result?.accountId === "string" ? command.result.accountId : null;
  const failedLabel = startFailed ? String(command?.result?.label ?? command?.result?.accountId ?? kindName(kind)) : "";
  const failedReason = startFailed ? String(command?.result?.startError ?? command?.error ?? "") : "";

  useEffect(() => {
    if (command?.status === "succeeded" || startFailed || retryCmd?.status === "succeeded") {
      void qc.invalidateQueries({ queryKey: ["personal-runners"] });
      if (spaceId) void qc.invalidateQueries({ queryKey: ["runner-accounts", spaceId] });
      void qc.invalidateQueries({ predicate: ({ queryKey: k }) => k[0] === "agents" });
    }
  }, [command?.status, startFailed, retryCmd?.status, qc, spaceId]);

  const callbackValid = useMemo(() => {
    if (!callbackUrl.trim()) return true;
    return parseLoopbackCallbackUrl(callbackUrl) !== null;
  }, [callbackUrl]);

  const sendCallback = useMutation({
    mutationFn: () =>
      api<{ command: RunnerCommandInfo }>(`/runner-control/runners/${runner.id}/commands`, {
        method: "POST",
        body: {
          type: "account_login_callback",
          loginCommandId: commandId!,
          callbackUrl: callbackUrl.trim(),
        },
      }),
    onSuccess: () => {
      setCallbackUrl("");
      void cmdQuery.refetch();
    },
  });

  const cancelLogin = useMutation({
    mutationFn: () =>
      api<{ command: RunnerCommandInfo }>(`/runner-control/runners/${runner.id}/commands`, {
        method: "POST",
        body: {
          type: "account_login_cancel",
          loginCommandId: commandId!,
        },
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["personal-runners"] });
      onClose();
    },
  });

  const isRunning = command && (command.status === "pending" || command.status === "running" || command.status === "waiting_callback");

  return (
    <Modal title={t("agents.runner.cli.loginTitle", { cli: kindName(kind) })} onClose={onClose} wide="full">
      <div className="flex min-h-0 flex-1 flex-col gap-4" data-remote-login-modal={command?.status ?? "idle"}>
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-1 -m-1">
          {!commandId ? (
            <div className="space-y-4">
              <div className="flex items-center gap-3 rounded-2xl bg-fill px-4 py-3">
                <AgentMark kind={kind} size={28} />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-semibold text-ink">{restore ? t("agents.quota.restoreOf", { name: restore.name }) : kindName(kind)}</p>
                  <p className="truncate text-xs text-dim">{runner.name}</p>
                </div>
              </div>
              {keyLogin && (
                <div className="flex h-9 items-center gap-1 rounded-xl bg-fill p-1" data-remote-login-mode={mode}>
                  <button
                    type="button"
                    className={`h-7 flex-1 rounded-lg text-xs font-medium ${mode === "account" ? "bg-card text-ink" : "text-dim"}`}
                    onClick={() => setMode("account")}
                  >
                    {t("agents.runner.cli.loginAccount")}
                  </button>
                  <button
                    type="button"
                    className={`h-7 flex-1 rounded-lg text-xs font-medium ${mode === "key" ? "bg-card text-ink" : "text-dim"}`}
                    onClick={() => setMode("key")}
                  >
                    {t("agents.runner.cli.loginKey")}
                  </button>
                </div>
              )}
              <label className="block space-y-1.5">
                <span className="block text-xs font-medium text-dim">{t("agents.runner.cli.accountLabel")}</span>
                <input
                  value={label}
                  maxLength={60}
                  placeholder={`${kindName(kind)} · ${runner.name}`}
                  onChange={(e) => setLabel(e.target.value)}
                  className={inputClass}
                  data-remote-login-label
                />
              </label>
              {mode === "key" && supportsGateway(kind) && (
                <label className="block min-w-0 space-y-1.5">
                  <span className="block text-xs font-medium text-dim">{t("agents.runner.cli.gateway")}</span>
                  <input
                    type="url"
                    autoComplete="off"
                    spellCheck={false}
                    value={baseUrl}
                    maxLength={500}
                    placeholder={kind === "codex" ? "https://api.openai.com/v1" : kind === "claude-code" ? "https://api.anthropic.com" : "https://generativelanguage.googleapis.com"}
                    onChange={(e) => setBaseUrl(e.target.value)}
                    aria-invalid={invalidUrl}
                    className={`${inputClass} font-mono text-xs`}
                    data-remote-login-base-url
                  />
                  <span className={`block h-8 text-xs ${invalidUrl ? "text-bad" : insecureHttp ? "text-warn" : "text-dim"}`}>
                    {t(invalidUrl ? "agents.runner.cli.gatewayInvalid" : insecureHttp ? "agents.runner.cli.gatewayHttp" : "agents.runner.cli.gatewayHint")}
                  </span>
                </label>
              )}
              {mode === "key" && keyLogin && (
                <label className="block space-y-1.5">
                  <span className="block text-xs font-medium text-dim">{t("agents.runner.cli.keyLabel")}</span>
                  <input
                    type="password"
                    autoComplete="off"
                    value={apiKey}
                    maxLength={400}
                    placeholder={t("agents.runner.cli.keyPlaceholder")}
                    onChange={(e) => setApiKey(e.target.value)}
                    className={`${inputClass} font-mono text-xs`}
                    data-remote-login-key
                  />
                </label>
              )}
              <AccountProxyFields
                protocol={proxyProtocol}
                host={proxyHost}
                port={proxyPort}
                user={proxyUser}
                password={proxyPassword}
                invalid={proxyInvalid}
                onProtocol={setProxyProtocol}
                onHost={setProxyHost}
                onPort={setProxyPort}
                onUser={setProxyUser}
                onPassword={setProxyPassword}
              />
            </div>
          ) : command?.status === "succeeded" || retryCmd?.status === "succeeded" ? (
            <div className="flex items-center gap-3 rounded-2xl bg-fill p-4">
              <CheckCircle2 size={20} className="shrink-0 text-good" />
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-semibold text-ink">
                  {String(command?.result?.label ?? command?.result?.accountId ?? kindName(kind))}
                </p>
                <p className="truncate text-xs text-good">{t("agents.runner.cli.loginDone")}</p>
              </div>
            </div>
          ) : startFailed ? (
            <div className="space-y-3 rounded-2xl bg-fill p-4" data-connect-start-failed="true">
              <div className="flex items-start gap-3">
                {retrying ? (
                  <LoaderCircle size={20} className="mt-0.5 shrink-0 animate-spin text-link motion-reduce:animate-none" />
                ) : (
                  <AlertCircle size={20} className="mt-0.5 shrink-0 text-bad" />
                )}
                <div className="min-w-0 flex-1 space-y-1">
                  <p className="text-sm font-semibold text-ink [overflow-wrap:anywhere]">
                    {t("agents.runner.cli.connectedStartFailed", { label: failedLabel })}
                  </p>
                  <p className="text-xs text-bad [overflow-wrap:anywhere]">{retryCmd?.error || failedReason}</p>
                </div>
              </div>
            </div>
          ) : (
            <div className="space-y-4">
              <div className="flex items-center gap-2 text-sm text-dim">
                {command?.status === "failed" || command?.status === "canceled" ? (
                  <AlertCircle size={16} className="shrink-0 text-bad" />
                ) : (
                  <LoaderCircle size={16} className="shrink-0 animate-spin text-link motion-reduce:animate-none" />
                )}
                <span className="min-w-0 flex-1 max-h-24 overflow-y-auto [overflow-wrap:anywhere]">{isKey ? keyLoginText(command) : command?.error || command?.progress || t("common.loading")}</span>
              </div>

              {command?.authUrl && (
                <div className="space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium text-dim">{t("agents.runner.cli.authLink")}</span>
                    <Button asChild size="sm">
                      <a href={command.authUrl} target="_blank" rel="noopener noreferrer" data-remote-login-auth-link>
                        <ExternalLink size={14} />
                        {t("agents.runner.cli.openAuth")}
                      </a>
                    </Button>
                  </div>
                  <CopyLine label={t("agents.runner.cli.authLink")} text={command.authUrl} />

                  <div className="space-y-2 pt-1">
                    <label className="block space-y-1.5">
                      <span className="block text-xs font-medium text-dim">{t("agents.runner.cli.callbackLabel")}</span>
                      <div className="flex flex-col gap-2 sm:flex-row">
                        <input
                          value={callbackUrl}
                          placeholder="http://localhost:1455/auth/callback?code=..."
                          onChange={(e) => setCallbackUrl(e.target.value)}
                          className={`${inputClass} min-w-0 flex-1 font-mono text-xs`}
                          data-remote-login-callback-input
                        />
                        <Button
                          variant="plain"
                          disabled={!callbackUrl.trim() || !callbackValid || sendCallback.isPending}
                          onClick={() => sendCallback.mutate()}
                          data-remote-login-callback-submit
                        >
                          {t("agents.runner.cli.submitCallback")}
                        </Button>
                      </div>
                    </label>
                    {!callbackValid && (
                      <p className="text-xs text-bad" role="alert">
                        {t("agents.runner.cli.callbackInvalid")}
                      </p>
                    )}
                  </div>
                </div>
              )}

              {command?.logs && (
                <pre className="ag-scroll h-32 overflow-y-auto rounded-lg bg-fill p-2.5 font-mono text-xs text-dim [overflow-wrap:anywhere] whitespace-pre-wrap">
                  {command.logs}
                </pre>
              )}
            </div>
          )}
          <ErrorText error={startLogin.error ?? startKeyLogin.error ?? sendCallback.error ?? cancelLogin.error ?? retryStart.error ?? cmdQuery.error ?? retryQuery.error} />
        </div>

        <div className="flex shrink-0 justify-end gap-2">
          {!commandId ? (
            <>
              <Button variant="plain" onClick={onClose}>
                {t("common.cancel")}
              </Button>
              {mode === "key" && keyLogin ? (
                <Button disabled={invalidUrl || proxyInvalid || startKeyLogin.isPending || apiKey.trim().length < 8} onClick={() => startKeyLogin.mutate()} data-remote-login-key-start>
                  {t("agents.runner.cli.startKey")}
                </Button>
              ) : (
                <Button disabled={startLogin.isPending || proxyInvalid} onClick={() => startLogin.mutate()} data-remote-login-start>
                  {t("agents.runner.cli.startLogin")}
                </Button>
              )}
            </>
          ) : startFailed && failedAccountId && retryCmd?.status !== "succeeded" ? (
            <>
              <Button variant="plain" onClick={onClose}>
                {t("common.close")}
              </Button>
              <Button disabled={retrying} onClick={() => retryStart.mutate(failedAccountId)} data-retry-start-account={failedAccountId}>
                <RotateCw size={14} />
                <span>{t("agents.runner.cli.retryStart")}</span>
              </Button>
            </>
          ) : isKey && command.status === "failed" ? (
            <>
              <Button variant="plain" onClick={onClose}>{t("common.close")}</Button>
              <Button onClick={() => { cancelLogin.reset(); setCommandId(null); }}>{t("agents.runner.cli.retry")}</Button>
            </>
          ) : (isKey && command.status === "running") || command?.status === "succeeded" || command?.status === "failed" || command?.status === "canceled" || retryCmd?.status === "succeeded" ? (
            <Button onClick={onClose}>{t("common.close")}</Button>
          ) : (
            <Button variant="plain" disabled={cancelLogin.isPending} onClick={() => (isRunning ? cancelLogin.mutate() : onClose())}>
              {t("common.cancel")}
            </Button>
          )}
        </div>
      </div>
    </Modal>
  );
}
