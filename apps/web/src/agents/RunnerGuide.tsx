import { useMemo, useState } from "react";
import { AGENT_CLI_KINDS, t, type AgentCliKind, type RunnerAccountInfo } from "@nootion/shared";
import { Check, LoaderCircle, RefreshCw } from "lucide-react";
import { AgentMark, CopyLine, inputClass, kindName, Segments, Switch } from "./parts";
import { Section } from "./Split";

export type RunnerGuideMode = "login" | "manage" | "runner";
export type AccountManageAction = "list" | "connect" | "start" | "stop" | "delete" | "restore";
export type RunnerControlAction = "status" | "start" | "stop" | "stopAll" | "repo";

export const detectWindows = () => typeof navigator !== "undefined" && /win/i.test(navigator.platform) && !/darwin/i.test(navigator.platform);

/** Extracts the 20-char pairing code from a pairing connect command URL. */
export function pairingCodeFromCommand(command?: string): string | null {
  if (!command) return null;
  const match = command.match(/\/api\/agents\/connect\/([A-Z2-9]{20})\b/);
  return match?.[1] ?? null;
}

/** Matches packages/agent-runner/src/accounts.ts accountIdFor(). */
export function slugifyAccount(text: string): string {
  return (
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 36)
      .replace(/-+$/, "") || "account"
  );
}

export function predictedAccountId(kind: AgentCliKind, label: string, customId: string): string {
  const raw = customId.trim() || label.trim();
  const base = raw ? slugifyAccount(raw) : slugifyAccount(kind);
  const k = slugifyAccount(kind);
  return base.startsWith(`${k}-`) || base === k ? base : `${k}-${base}`;
}

function quoteArg(value: string, windows: boolean): string {
  if (/^[a-zA-Z0-9._/:@~-]+$/.test(value)) return value;
  if (windows) return `'${value.replace(/'/g, "''")}'`;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function runnerBin(windows: boolean): string {
  return windows ? 'node "$HOME\\.nootion\\runner.mjs"' : "node ~/.nootion/runner.mjs";
}

export interface BuildRunnerCommandInput {
  mode: RunnerGuideMode;
  windows: boolean;
  /** Login mode fields. */
  kind: AgentCliKind;
  label: string;
  customId: string;
  connectNow: boolean;
  autoStart: boolean;
  origin: string;
  pairingCode: string | null;
  /** Manage mode fields. */
  manageAction: AccountManageAction;
  targetAccount: string;
  clearConfig: boolean;
  /** Runner control fields. */
  runnerAction: RunnerControlAction;
  repoPath: string;
}

export function buildRunnerCommand(input: BuildRunnerCommandInput): string {
  const bin = runnerBin(input.windows);
  const q = (v: string) => quoteArg(v, input.windows);

  if (input.mode === "login") {
    const label = input.label.trim() || "work";
    const parts = [bin, "accounts", "login", "--kind", input.kind, "--label", q(label)];
    if (input.customId.trim()) parts.push("--id", q(input.customId.trim()));
    if (input.connectNow && input.pairingCode && input.origin) {
      parts.push("--url", q(input.origin), "--code", input.pairingCode);
    }
    const loginCmd = parts.join(" ");
    if (!input.autoStart) return loginCmd;
    const id = predictedAccountId(input.kind, label, input.customId);
    const startCmd = `${bin} accounts start ${q(id)}`;
    return input.windows ? `${loginCmd}; if ($?) { ${startCmd} }` : `${loginCmd} && ${startCmd}`;
  }

  if (input.mode === "manage") {
    const target = input.targetAccount.trim() || "<account-id>";
    switch (input.manageAction) {
      case "list":
        return `${bin} accounts list`;
      case "connect": {
        const code = input.pairingCode || "<CODE>";
        const url = input.origin || "https://your-nootion.example.com";
        const connectCmd = `${bin} accounts connect ${q(target)} --url ${q(url)} --code ${code}`;
        const startCmd = `${bin} accounts start ${q(target)}`;
        return input.windows ? `${connectCmd}; if ($?) { ${startCmd} }` : `${connectCmd} && ${startCmd}`;
      }
      case "start":
        return `${bin} accounts start ${q(target)}`;
      case "stop":
        return `${bin} accounts stop ${q(target)}`;
      case "delete":
        return `${bin} accounts delete ${q(target)}${input.clearConfig ? " --clear-config" : ""}`;
      case "restore":
        return `${bin} accounts restore`;
    }
  }

  switch (input.runnerAction) {
    case "status":
      return `${bin} status`;
    case "start":
      return `${bin} start`;
    case "stop":
      return `${bin} stop`;
    case "stopAll":
      return `${bin} stop --all`;
    case "repo":
      return `${bin} --repo ${q(input.repoPath.trim() || "~/project")}`;
  }
}

/** Guided web builder for runner CLI commands (login/add accounts, manage accounts, runner controls). */
export function RunnerGuide({
  accounts = [],
  pairingCode = null,
  pairingLoading = false,
  onRefreshPairing,
  defaultMode = "login",
  windows: controlledWindows,
  onWindowsChange,
  compact = false,
}: {
  accounts?: RunnerAccountInfo[];
  pairingCode?: string | null;
  pairingLoading?: boolean;
  onRefreshPairing?: () => void;
  defaultMode?: RunnerGuideMode;
  windows?: boolean;
  onWindowsChange?: (windows: boolean) => void;
  compact?: boolean;
}) {
  const [mode, setMode] = useState<RunnerGuideMode>(defaultMode);
  const [internalWindows, setInternalWindows] = useState(detectWindows);
  const windows = controlledWindows ?? internalWindows;
  const setWindows = onWindowsChange ?? setInternalWindows;

  const [kind, setKind] = useState<AgentCliKind>("claude-code");
  const [label, setLabel] = useState("work");
  const [customId, setCustomId] = useState("");
  const [connectNow, setConnectNow] = useState(true);
  const [autoStart, setAutoStart] = useState(true);

  const [manageAction, setManageAction] = useState<AccountManageAction>("list");
  const [targetAccount, setTargetAccount] = useState(() => accounts[0]?.accountId ?? "");
  const [clearConfig, setClearConfig] = useState(false);

  const [runnerAction, setRunnerAction] = useState<RunnerControlAction>("status");
  const [repoPath, setRepoPath] = useState("");

  const effectiveTarget = targetAccount || accounts[0]?.accountId || "";
  const origin = typeof window !== "undefined" ? window.location.origin : "";

  const command = useMemo(
    () =>
      buildRunnerCommand({
        mode,
        windows,
        kind,
        label,
        customId,
        connectNow: connectNow && !!pairingCode,
        autoStart,
        origin,
        pairingCode,
        manageAction,
        targetAccount: effectiveTarget,
        clearConfig,
        runnerAction,
        repoPath,
      }),
    [mode, windows, kind, label, customId, connectNow, autoStart, origin, pairingCode, manageAction, effectiveTarget, clearConfig, runnerAction, repoPath],
  );

  const needsAccount = mode === "manage" && (manageAction === "connect" || manageAction === "start" || manageAction === "stop" || manageAction === "delete");
  const hasPairing = Boolean(pairingCode || pairingLoading);
  const usesPairing = (mode === "login" && connectNow) || (mode === "manage" && manageAction === "connect");
  const waitingForCode = usesPairing && pairingLoading && !pairingCode;

  return (
    <div className={compact ? "space-y-4" : "space-y-6"} data-runner-guide={mode}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Segments
          label={t("agents.guide.mode")}
          options={[
            { value: "login" as const, label: t("agents.guide.mode.login") },
            { value: "manage" as const, label: t("agents.guide.mode.manage") },
            { value: "runner" as const, label: t("agents.guide.mode.runner") },
          ]}
          value={mode}
          onChange={setMode}
        />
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

      {mode === "login" && (
        <div className="space-y-4">
          <Section title={t("agents.guide.cli")}>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3" role="radiogroup" aria-label={t("agents.guide.cli")}>
              {AGENT_CLI_KINDS.map((k) => {
                const active = kind === k;
                return (
                  <button
                    key={k}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    onClick={() => setKind(k)}
                    data-guide-cli={k}
                    className={`flex h-11 items-center gap-2 rounded-xl px-3 text-sm outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                      active ? "bg-accent/10 font-medium text-ink ring-2 ring-accent" : "bg-fill text-dim hover:bg-fill-hover"
                    }`}
                  >
                    <span className={`flex shrink-0 ${active ? "" : "opacity-60 grayscale"}`}>
                      <AgentMark kind={k} size={24} />
                    </span>
                    <span className="min-w-0 truncate">{kindName(k)}</span>
                    {active && <Check size={14} className="ml-auto shrink-0 text-link" />}
                  </button>
                );
              })}
            </div>
          </Section>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="block space-y-1.5">
              <span className="block text-xs font-medium text-dim">{t("agents.guide.label")}</span>
              <input
                value={label}
                maxLength={32}
                placeholder="work"
                onChange={(e) => setLabel(e.target.value)}
                className={inputClass}
                data-guide-label
              />
            </label>
            <label className="block space-y-1.5">
              <span className="block text-xs font-medium text-dim">{t("agents.guide.accountId")}</span>
              <input
                value={customId}
                maxLength={36}
                placeholder={predictedAccountId(kind, label || "work", "")}
                onChange={(e) => setCustomId(e.target.value)}
                className={inputClass}
                data-guide-account-id
              />
            </label>
          </div>

          <div className="space-y-2">
            {hasPairing && <Switch label={t("agents.guide.connectNow")} checked={connectNow} onChange={setConnectNow} />}
            <Switch label={t("agents.guide.autoStart")} checked={autoStart} onChange={setAutoStart} />
          </div>
        </div>
      )}

      {mode === "manage" && (
        <div className="space-y-4">
          <Section title={t("agents.guide.action")}>
            <Segments
              label={t("agents.guide.action")}
              options={[
                { value: "list" as const, label: t("agents.guide.action.list") },
                ...(hasPairing ? [{ value: "connect" as const, label: t("agents.guide.action.connect") }] : []),
                { value: "start" as const, label: t("agents.guide.action.start") },
                { value: "stop" as const, label: t("agents.guide.action.stop") },
                { value: "delete" as const, label: t("agents.guide.action.delete") },
                { value: "restore" as const, label: t("agents.guide.action.restore") },
              ]}
              value={manageAction}
              onChange={setManageAction}
            />
          </Section>

          {needsAccount && (
            <div className="space-y-3">
              {accounts.length > 0 && (
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  {accounts.map((a) => {
                    const active = effectiveTarget === a.accountId;
                    return (
                      <button
                        key={a.id}
                        type="button"
                        onClick={() => setTargetAccount(a.accountId)}
                        className={`flex h-11 items-center gap-2 rounded-xl px-3 text-left text-sm outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                          active ? "bg-accent/10 font-medium text-ink ring-2 ring-accent" : "bg-fill text-dim hover:bg-fill-hover"
                        }`}
                      >
                        <AgentMark kind={a.kind} size={22} />
                        <span className="min-w-0 flex-1 truncate">{a.label}</span>
                        <span className="shrink-0 font-mono text-xs text-dim">{a.accountId}</span>
                      </button>
                    );
                  })}
                </div>
              )}
              <label className="block space-y-1.5">
                <span className="block text-xs font-medium text-dim">{t("agents.guide.targetAccount")}</span>
                <input
                  value={targetAccount}
                  placeholder={accounts[0]?.accountId ?? "claude-code-work"}
                  onChange={(e) => setTargetAccount(e.target.value)}
                  className={inputClass}
                  data-guide-target-account
                />
              </label>
              {manageAction === "delete" && (
                <Switch label={t("agents.accounts.clearConfig")} checked={clearConfig} onChange={setClearConfig} />
              )}
            </div>
          )}
        </div>
      )}

      {mode === "runner" && (
        <div className="space-y-4">
          <Section title={t("agents.guide.action")}>
            <Segments
              label={t("agents.guide.action")}
              options={[
                { value: "status" as const, label: t("agents.guide.runner.status") },
                { value: "start" as const, label: t("agents.guide.runner.start") },
                { value: "stop" as const, label: t("agents.guide.runner.stop") },
                { value: "stopAll" as const, label: t("agents.guide.runner.stopAll") },
                { value: "repo" as const, label: t("agents.guide.runner.repo") },
              ]}
              value={runnerAction}
              onChange={setRunnerAction}
            />
          </Section>

          {runnerAction === "repo" && (
            <label className="block space-y-1.5">
              <span className="block text-xs font-medium text-dim">{t("agents.guide.repoPath")}</span>
              <input
                value={repoPath}
                placeholder="~/GitHub/my-project"
                onChange={(e) => setRepoPath(e.target.value)}
                className={inputClass}
                data-guide-repo-path
              />
            </label>
          )}
        </div>
      )}

      <Section
        title={t("agents.connect.paste")}
        aside={
          onRefreshPairing && usesPairing ? (
            <button
              type="button"
              disabled={pairingLoading}
              onClick={onRefreshPairing}
              className="inline-flex h-7 items-center gap-1.5 rounded-lg px-2 text-xs font-medium text-dim transition-colors hover:bg-fill hover:text-ink disabled:opacity-50"
              data-guide-refresh-code
            >
              <RefreshCw size={13} className={pairingLoading ? "animate-spin" : ""} />
              {t("agents.guide.refreshCode")}
            </button>
          ) : undefined
        }
      >
        {waitingForCode ? (
          <div className="flex h-12 items-center gap-2 rounded-2xl bg-fill px-4 text-sm text-dim" data-guide-code-loading>
            <LoaderCircle size={15} className="animate-spin" />
            {t("agents.guide.refreshingCode")}
          </div>
        ) : (
          <CopyLine label={t("agents.connect.paste")} text={command} />
        )}
      </Section>
    </div>
  );
}
