import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertCircle,
  ArrowUpCircle,
  CheckCircle2,
  CircleAlert,
  Download,
  ExternalLink,
  Laptop,
  LoaderCircle,
  LogIn,
  RefreshCw,
  RotateCw,
  Terminal,
  Unlink,
} from "lucide-react";
import {
  AGENT_CLI_KINDS,
  parseLoopbackCallbackUrl,
  t,
  type AgentCliKind,
  type PersonalRunnerInfo,
  type RunnerBindCodeInfo,
  type RunnerCliToolInfo,
  type RunnerCommandCreateInput,
  type RunnerCommandInfo,
} from "@nootion/shared";
import { SkeletonBar } from "../components/Skeleton";
import { ErrorText, Modal } from "../components/ui";
import { api } from "../lib/api";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Empty } from "../ui/empty";
import { AgentMark, Ago, cardClass, CopyLine, IconButton, inputClass, kindName, Segments } from "./parts";
import { detectWindows } from "./RunnerGuide";

const RUNNER_HEADER = "flex h-16 min-w-0 items-center gap-3 px-4 @3xl:px-5";
const CLI_ROW = "flex h-14 min-w-0 items-center gap-3 px-4 @3xl:px-5";

export function usePersonalRunners() {
  return useQuery({
    queryKey: ["personal-runners"],
    queryFn: () => api<{ runners: PersonalRunnerInfo[]; commands: RunnerCommandInfo[] }>("/api/runner-control/runners"),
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

/** Personal runner daemon & whitelisted CLI tool management (strictly owner-private). */
export function RunnerControlSection({
  runnersQuery,
  onOpenBind,
  onOpenGuide,
  spaceId,
}: {
  runnersQuery: ReturnType<typeof usePersonalRunners>;
  onOpenBind: () => void;
  onOpenGuide?: (() => void) | null;
  spaceId: string | null;
}) {
  const qc = useQueryClient();
  const [unbinding, setUnbinding] = useState<PersonalRunnerInfo | null>(null);
  const [upgrading, setUpgrading] = useState<{ runner: PersonalRunnerInfo; tool: RunnerCliToolInfo } | null>(null);
  const [loginTarget, setLoginTarget] = useState<{ runner: PersonalRunnerInfo; kind: AgentCliKind; existingCommandId?: string } | null>(null);
  const [showLogsFor, setShowLogsFor] = useState<Record<string, boolean>>({});

  const invalidateAll = () => {
    void qc.invalidateQueries({ queryKey: ["personal-runners"] });
    if (spaceId) void qc.invalidateQueries({ queryKey: ["runner-accounts", spaceId] });
    void qc.invalidateQueries({ predicate: ({ queryKey: k }) => k[0] === "agents" });
  };

  const dispatch = useMutation({
    mutationFn: (vars: { runnerId: string; input: RunnerCommandCreateInput }) =>
      api<{ command: RunnerCommandInfo }>(`/api/runner-control/runners/${vars.runnerId}/commands`, {
        method: "POST",
        body: vars.input,
      }),
    onSuccess: () => {
      setUpgrading(null);
      invalidateAll();
    },
  });

  const unbind = useMutation({
    mutationFn: (runnerId: string) => api<{ ok: true }>(`/api/runner-control/runners/${runnerId}`, { method: "DELETE" }),
    onSuccess: () => {
      setUnbinding(null);
      invalidateAll();
    },
  });

  if (runnersQuery.isLoading) return <RunnerControlSkeleton />;
  if (runnersQuery.isError) {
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
  const commands = runnersQuery.data?.commands ?? [];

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
          {onOpenGuide && (
            <Button variant="plain" onClick={onOpenGuide}>
              {t("agents.runner.cli.commandGuide")}
            </Button>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-4" data-personal-runners>
      {runners.map((runner) => {
        const online = runner.status === "online";
        const tools = normalizedTools(runner);
        const runnerCmds = commands.filter((c) => c.runnerId === runner.id);
        const activeCmd =
          runnerCmds.find((c) => c.status === "waiting_callback" || c.status === "running" || c.status === "pending") ??
          runnerCmds[0] ??
          null;
        const busy = dispatch.isPending;
        const logsOpen = activeCmd ? Boolean(showLogsFor[activeCmd.id]) : false;

        return (
          <div key={runner.id} className={`${cardClass} divide-y divide-line overflow-hidden`} data-runner-card={runner.id}>
            <div className={RUNNER_HEADER}>
              <Laptop size={18} className="shrink-0 text-dim" aria-hidden />
              <div className="min-w-0 flex-1">
                <div className="flex min-w-0 items-center gap-2">
                  <span className="truncate text-sm font-semibold text-ink" title={runner.name}>
                    {runner.name}
                  </span>
                  <Badge variant={online ? "good" : "neutral"}>{t(online ? "agents.runner.online" : "agents.runner.offline")}</Badge>
                </div>
                <div className="mt-0.5 flex min-w-0 items-center gap-2 text-xs text-dim tabular-nums">
                  {[runner.platform, runner.arch].filter(Boolean).join("/") && (
                    <span className="truncate">{[runner.platform, runner.arch].filter(Boolean).join("/")}</span>
                  )}
                  {runner.lastSeenAt && <Ago at={runner.lastSeenAt} />}
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                <IconButton
                  label={t("agents.runner.checkCli")}
                  disabled={!online || busy}
                  onClick={() => dispatch.mutate({ runnerId: runner.id, input: { type: "cli_check" } })}
                  className="size-8"
                  data-runner-check-cli={runner.id}
                >
                  <RefreshCw size={16} />
                </IconButton>
                <IconButton
                  label={t("agents.runner.restart")}
                  disabled={!online || busy}
                  onClick={() => dispatch.mutate({ runnerId: runner.id, input: { type: "runner_restart" } })}
                  className="size-8"
                  data-runner-restart={runner.id}
                >
                  <RotateCw size={16} />
                </IconButton>
                <IconButton
                  label={t("agents.runner.unbind")}
                  disabled={unbind.isPending}
                  onClick={() => setUnbinding(runner)}
                  className="size-8"
                  data-runner-unbind={runner.id}
                >
                  <Unlink size={16} />
                </IconButton>
              </div>
            </div>

            {activeCmd && (
              <div className="bg-fill px-4 py-2.5 @3xl:px-5" data-runner-command={activeCmd.status}>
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
                    title={activeCmd.error || activeCmd.progress || activeCmd.type}
                  >
                    {activeCmd.error || activeCmd.progress || activeCmd.type}
                  </span>
                  <div className="flex shrink-0 items-center gap-1.5">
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
            )}

            <ul className="divide-y divide-line" data-runner-cli-list={runner.id}>
              {tools.map((tool) => {
                const versionText = tool.installed
                  ? tool.updateAvailable && tool.latestVersion
                    ? `${tool.currentVersion ?? t("agents.runner.cli.installed")} → ${tool.latestVersion}`
                    : tool.currentVersion || t("agents.runner.cli.installed")
                  : t("agents.runner.cli.notInstalled");
                return (
                  <li key={tool.kind} className={CLI_ROW} data-runner-cli={tool.kind}>
                    <AgentMark kind={tool.kind} size={24} />
                    <div className="min-w-0 flex-1">
                      <div className="flex min-w-0 items-center gap-2">
                        <span className="truncate text-sm font-medium text-ink" title={kindName(tool.kind)}>
                          {kindName(tool.kind)}
                        </span>
                        {tool.installed && tool.updateAvailable && (
                          <Badge variant="warn" className="@max-sm:hidden">
                            {t("agents.runner.cli.updateAvailable")}
                          </Badge>
                        )}
                      </div>
                      <p
                        className={`truncate text-xs tabular-nums ${tool.updateAvailable ? "text-warn" : "text-dim"}`}
                        title={versionText}
                      >
                        {versionText}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      {tool.installed && tool.updateAvailable && tool.upgradeSupported && (
                        <Button
                          size="sm"
                          variant="plain"
                          disabled={!online || busy}
                          onClick={() => setUpgrading({ runner, tool })}
                          data-cli-upgrade={tool.kind}
                        >
                          <ArrowUpCircle size={14} />
                          <span className="@max-sm:hidden">{t("agents.runner.cli.upgrade")}</span>
                        </Button>
                      )}
                      {tool.installed ? (
                        <Button
                          size="sm"
                          variant="plain"
                          disabled={!online || busy}
                          onClick={() => setLoginTarget({ runner, kind: tool.kind })}
                          data-cli-login={tool.kind}
                        >
                          <LogIn size={14} />
                          <span>{t("agents.runner.cli.login")}</span>
                        </Button>
                      ) : (
                        tool.installSupported && (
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
                            data-cli-install={tool.kind}
                          >
                            <Download size={14} />
                            <span>{t("agents.runner.cli.install")}</span>
                          </Button>
                        )
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          </div>
        );
      })}

      <ErrorText error={dispatch.error ?? unbind.error} />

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
    </div>
  );
}

/** Fixed-height skeleton matching RunnerControlSection rows so CLS stays near 0. */
export function RunnerControlSkeleton() {
  return (
    <div className={`${cardClass} divide-y divide-line overflow-hidden`}>
      <div className={RUNNER_HEADER}>
        <SkeletonBar className="size-5 shrink-0" />
        <div className="min-w-0 flex-1 space-y-2">
          <SkeletonBar className="h-3.5 w-36" />
          <SkeletonBar className="h-3 w-24" />
        </div>
        <SkeletonBar className="h-8 w-24 shrink-0" />
      </div>
      {[0, 1, 2].map((i) => (
        <div key={i} className={CLI_ROW}>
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

/** One-time terminal bind modal: copy once, runner connects privately to ownerUserId. */
export function BindRunnerModal({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient();
  const [windows, setWindows] = useState(detectWindows);
  const [deviceName, setDeviceName] = useState("");
  const [binding, setBinding] = useState<RunnerBindCodeInfo | null>(null);

  const create = useMutation({
    mutationFn: (name: string) =>
      api<{ binding: RunnerBindCodeInfo }>("/api/runner-control/bind-codes", {
        method: "POST",
        body: name.trim() ? { name: name.trim() } : {},
      }),
    onSuccess: (res) => setBinding(res.binding),
  });

  useEffect(() => {
    if (!binding && !create.isPending && !create.isError) create.mutate("");
    // Run once on mount to generate an immediate one-time bind command.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const live = useQuery({
    queryKey: ["personal-runner-bind", binding?.id],
    queryFn: () => api<{ binding: RunnerBindCodeInfo }>(`/api/runner-control/bind-codes/${binding!.id}`),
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

  return (
    <Modal title={t("agents.runner.bindTitle")} onClose={onClose}>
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

        <div className="flex shrink-0 justify-end gap-2">
          <Button variant={status === "bound" ? "primary" : "plain"} onClick={onClose}>
            {t(status === "bound" ? "common.close" : "common.cancel")}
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
  onClose,
}: {
  runner: PersonalRunnerInfo;
  kind: AgentCliKind;
  initialCommandId?: string;
  spaceId: string | null;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const [label, setLabel] = useState("");
  const [commandId, setCommandId] = useState<string | null>(initialCommandId ?? null);
  const [callbackUrl, setCallbackUrl] = useState("");

  const startLogin = useMutation({
    mutationFn: () =>
      api<{ command: RunnerCommandInfo }>(`/api/runner-control/runners/${runner.id}/commands`, {
        method: "POST",
        body: {
          type: "account_login_start",
          kind,
          ...(label.trim() ? { label: label.trim() } : {}),
          ...(spaceId ? { spaceIds: [spaceId], newSpaces: true } : {}),
        },
      }),
    onSuccess: (res) => setCommandId(res.command.id),
  });

  const cmdQuery = useQuery({
    queryKey: ["personal-runner-cmd", commandId],
    queryFn: () => api<{ command: RunnerCommandInfo }>(`/api/runner-control/commands/${commandId!}`),
    enabled: Boolean(commandId),
    refetchInterval: (q) => {
      const s = q.state.data?.command.status;
      return s === "succeeded" || s === "failed" || s === "canceled" ? false : 1500;
    },
  });

  const command = cmdQuery.data?.command ?? null;

  useEffect(() => {
    if (command?.status === "succeeded") {
      void qc.invalidateQueries({ queryKey: ["personal-runners"] });
      if (spaceId) void qc.invalidateQueries({ queryKey: ["runner-accounts", spaceId] });
      void qc.invalidateQueries({ predicate: ({ queryKey: k }) => k[0] === "agents" });
    }
  }, [command?.status, qc, spaceId]);

  const callbackValid = useMemo(() => {
    if (!callbackUrl.trim()) return true;
    return parseLoopbackCallbackUrl(callbackUrl) !== null;
  }, [callbackUrl]);

  const sendCallback = useMutation({
    mutationFn: () =>
      api<{ command: RunnerCommandInfo }>(`/api/runner-control/runners/${runner.id}/commands`, {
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
      api<{ command: RunnerCommandInfo }>(`/api/runner-control/runners/${runner.id}/commands`, {
        method: "POST",
        body: {
          type: "account_login_cancel",
          loginCommandId: commandId!,
        },
      }),
    onSuccess: onClose,
  });

  const isRunning = command && (command.status === "pending" || command.status === "running" || command.status === "waiting_callback");

  return (
    <Modal title={t("agents.runner.cli.loginTitle", { cli: kindName(kind) })} onClose={onClose}>
      <div className="flex min-h-0 flex-1 flex-col gap-4" data-remote-login-modal={command?.status ?? "idle"}>
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-1 -m-1">
          {!commandId ? (
            <div className="space-y-4">
              <div className="flex items-center gap-3 rounded-2xl bg-fill px-4 py-3">
                <AgentMark kind={kind} size={28} />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-semibold text-ink">{kindName(kind)}</p>
                  <p className="truncate text-xs text-dim">{runner.name}</p>
                </div>
              </div>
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
            </div>
          ) : command?.status === "succeeded" ? (
            <div className="flex items-center gap-3 rounded-2xl bg-fill p-4">
              <CheckCircle2 size={20} className="shrink-0 text-good" />
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-semibold text-ink">
                  {String(command.result?.label ?? command.result?.accountId ?? kindName(kind))}
                </p>
                <p className="truncate text-xs text-good">{t("agents.runner.cli.loginDone")}</p>
              </div>
            </div>
          ) : (
            <div className="space-y-4">
              <div className="flex items-center gap-2 text-sm text-dim">
                {command?.status === "failed" ? (
                  <AlertCircle size={16} className="shrink-0 text-bad" />
                ) : (
                  <LoaderCircle size={16} className="shrink-0 animate-spin text-link motion-reduce:animate-none" />
                )}
                <span className="min-w-0 flex-1 truncate">{command?.error || command?.progress || t("common.loading")}</span>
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
          <ErrorText error={startLogin.error ?? sendCallback.error ?? cancelLogin.error ?? cmdQuery.error} />
        </div>

        <div className="flex shrink-0 justify-end gap-2">
          {!commandId ? (
            <>
              <Button variant="plain" onClick={onClose}>
                {t("common.cancel")}
              </Button>
              <Button disabled={startLogin.isPending} onClick={() => startLogin.mutate()} data-remote-login-start>
                {t("agents.runner.cli.startLogin")}
              </Button>
            </>
          ) : command?.status === "succeeded" || command?.status === "failed" || command?.status === "canceled" ? (
            <Button onClick={onClose}>{t("common.close")}</Button>
          ) : (
            <>
              <Button variant="plain" disabled={cancelLogin.isPending} onClick={() => (isRunning ? cancelLogin.mutate() : onClose())}>
                {t("common.cancel")}
              </Button>
            </>
          )}
        </div>
      </div>
    </Modal>
  );
}
