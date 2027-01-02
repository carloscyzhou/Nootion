import { Avatar } from "../components/Avatar";
import { Fragment, useEffect, useId, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { AlertTriangle, Archive, ArchiveRestore, Bot, Check, ChevronDown, Copy, Loader2 } from "lucide-react";
import {
  agentKindTitle,
  extraUsageCents,
  intlLocale,
  isChatWork,
  tasksRunning,
  isKnownKind,
  leftOf,
  quotaLow,
  quotaOut,
  sortPlanWindows,
  t,
  type AgentInfo,
  type AgentKind,
  type AgentPlan,
  type AgentPlanWindow,
  type AgentProject,
  type AgentQuota,
  type KnownAgentKind,
  type AgentTaskInfo,
  type AgentTaskPriority,
  type AgentTaskStatus,
} from "@nootion/shared";
import { Popover } from "../database/Popover";
import { copyText } from "../lib/browser";
import { isStalled, lastSign, useAgentAction } from "./data";
import { Button as UiButton } from "../ui/button";
import { SwapLabel } from "../ui/swap";
import antigravityLogo from "./logos/antigravity.svg";
import claudeCodeLogo from "./logos/claude-code.svg";
import claudeLogo from "./logos/claude-desktop.svg";
import codexLogo from "./logos/codex.svg";
import copilotLogo from "./logos/copilot.svg";
import geminiCliLogo from "./logos/gemini-cli.svg";
import grokBuildLogo from "./logos/grok-build.svg";
import kimiCodeLogo from "./logos/kimi-code.svg";
import opencodeLogo from "./logos/opencode.svg";
import qwenCodeLogo from "./logos/qwen-code.svg";

/** Where one types: a soft field without a frame, ringed while it is used. */
export const inputClass =
  "w-full rounded-xl bg-fill px-3.5 py-2.5 text-sm text-ink outline-none placeholder:text-dim focus:ring-2 focus:ring-accent disabled:opacity-70";

/** The name of what is being written, as large as it will be read. */
export const titleClass = "w-full bg-transparent pr-8 text-xl font-semibold tracking-tight outline-none placeholder:text-dim/50";
export const areaClass = `${inputClass} resize-none leading-relaxed`;

const RING = "outline-none focus-visible:ring-2 focus-visible:ring-accent";

/** A flat surface with a hairline around it. */
export const cardClass = "rounded-2xl bg-card ring-1 ring-line";
/** The title of a part of a page. */
export const headingClass = "text-sm font-semibold tracking-tight text-dim";

export function Button({ small, ...props }: Omit<ComponentProps<typeof UiButton>, "size"> & { small?: boolean }) {
  return <UiButton size={small ? "sm" : "default"} {...props} />;
}

/** A round button with only a picture on it. */
export function IconButton({ label, className = "", ...props }: ComponentProps<"button"> & { label: string }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      {...props}
      className={`flex size-9 shrink-0 items-center justify-center rounded-full text-dim transition-colors hover:bg-fill hover:text-ink ${RING} ${className}`}
    />
  );
}

const LOGOS: Partial<Record<KnownAgentKind, string>> = {
  codex: codexLogo,
  "claude-code": claudeCodeLogo,
  "claude-desktop": claudeLogo,
  antigravity: antigravityLogo,
  "gemini-cli": geminiCliLogo,
  "grok-build": grokBuildLogo,
  copilot: copilotLogo,
  "qwen-code": qwenCodeLogo,
  opencode: opencodeLogo,
  "kimi-code": kimiCodeLogo,
};
/** Drawn in black only. */
const BLACK: AgentKind[] = ["grok-build", "copilot", "opencode", "kimi-code"];

/** The name of an agent's tool, one of those known here or any other. */
export const kindName = (kind: AgentKind) => (isKnownKind(kind) ? t(`agents.kind.${kind}`) : agentKindTitle(kind));

/** A time as people say it: only the hour when it is today. */
export function clock(at: string): string {
  const date = new Date(at);
  if (!Number.isFinite(date.getTime())) return "–";
  const today = date.toDateString() === new Date().toDateString();
  return new Intl.DateTimeFormat(intlLocale(), { ...(today ? {} : { month: "short", day: "numeric" }), hour: "2-digit", minute: "2-digit" }).format(date);
}

/** How the plan of an agent stands; empty as long as it answers as usual. */
export function quotaText(quota: AgentQuota | null, conversation = false): string {
  if (!quota) return "";
  if (quota.state === "unknown") return t("agents.quota.unknown");
  if (quota.state === "low") {
    return [t("agents.quota.low"), quota.resetsAt && t("agents.quota.until", { time: clock(quota.resetsAt) })].filter(Boolean).join(" ");
  }
  if (quota.state === "signed_out") return t("agents.quota.signedOut");
  // Nothing tries for a conversation: a person writes in it.
  const past = quota.resetsAt && new Date(quota.resetsAt) <= new Date();
  if (conversation && past) return t("agents.quota.back");
  const when = quota.resetsAt && !past ? t(quota.state === "probing" ? "agents.quota.retry" : "agents.quota.until", { time: clock(quota.resetsAt) }) : "";
  return [t(quota.inferred ? "agents.quota.maybe" : "agents.quota.exhausted"), when].filter(Boolean).join(" ");
}

/** Nearly used up: it finishes what it has, and takes nothing new on. */
const lowOf = (agent: AgentInfo) => agent.status !== "offline" && quotaLow(agent.quota);

/** Its plan is used up; a runner that isn't there says nothing about it. */
const outOf = (agent: AgentInfo) => quotaOut(agent.quota) && (agent.status !== "offline" || agent.scope === "conversation");

/** Whether new tasks wait for the plan of this agent. */
export const holdsBack = (agent: AgentInfo) => !agent.paused && (outOf(agent) || lowOf(agent));

/** How many of the tasks and reviews a command line does at once it does now, as "2/3"; empty for a conversation, and while it is away. */
export const loadOf = (agent: AgentInfo): string =>
  agent.scope === "global" && !agent.parentAgentId && agent.status !== "offline" ? `${tasksRunning(agent)}/${agent.tasksAtOnce}` : "";

/** It does as many as it may: more wait until one is over. */
export const isFull = (agent: AgentInfo) => agent.status !== "offline" && tasksRunning(agent) >= agent.tasksAtOnce;

/** It answers in a conversation now. */
export const isChatting = (agent: AgentInfo) => !agent.paused && agent.status !== "offline" && agent.runningTaskIds.some(isChatWork);

export const agentState = (agent: AgentInfo): string =>
  agent.paused
    ? t(`agents.pausedWhy.${agent.pausedReason ?? "manual"}`)
    : outOf(agent) || (lowOf(agent) && agent.status === "online")
      ? quotaText(agent.quota, agent.scope === "conversation")
      : isChatting(agent)
        ? t("agents.chatting")
        : agent.listening && agent.status === "online"
          ? t("agents.listening")
          : agent.scope === "conversation" && agent.status === "online"
            ? t("agents.onDemand")
            : t(`agents.${agent.status}`);

/** What an agent does now: that it answers someone, else in its own words, else the task it works on, else whether it is there. */
export const agentDoing = (agent: AgentInfo): string =>
  (!isChatting(agent) && !agent.paused && !outOf(agent) && agent.status !== "offline" && (agent.activity || agent.currentTaskTitle)) || agentState(agent);

/** An agent by the logo of its tool, with how it is; the larger ones stand on a tile. */
export function AgentMark({ kind, size = 22, agent, title }: { kind: AgentKind; size?: number; agent?: AgentInfo; title?: string }) {
  const dot =
    agent &&
    (agent.paused
      ? "bg-bad"
      : holdsBack(agent) && agent.status !== "busy"
        ? "bg-warn"
        : { online: "bg-good", busy: "bg-accent", offline: "bg-dim/60" }[agent.status]);
  const tile = size >= 32;
  const logo = isKnownKind(kind) ? LOGOS[kind] : undefined;
  const tooltip = (title ?? agent?.name ?? "").trim() || undefined;
  return (
    <span className="relative inline-flex shrink-0" style={{ width: size, height: size }} title={tooltip}>
      <span
        aria-hidden
        className={`flex h-full w-full items-center justify-center ${tile ? "rounded-[24%] border border-line bg-white p-[18%] dark:bg-[#2c2c2e]" : ""}`}
      >
        {logo ? (
          <img
            src={logo}
            alt=""
            draggable={false}
            className={`h-full w-full object-contain ${BLACK.includes(kind) ? "dark:hue-rotate-180 dark:invert" : ""}`}
          />
        ) : !isKnownKind(kind) ? (
          <span
            className="flex h-full w-full items-center justify-center rounded-[28%] bg-[#48484a] font-semibold text-white uppercase dark:bg-[#d1d1d6] dark:text-[#1d1d1f]"
            style={{ fontSize: size * (tile ? 0.36 : 0.58), lineHeight: 1 }}
          >
            {kind[0]}
          </span>
        ) : (
          <Bot className="h-full w-full text-dim" strokeWidth={1.75} />
        )}
      </span>
      {agent?.peer ? (
        <span className="absolute -right-1 -bottom-1 rounded-full ring-1 ring-canvas" title={agent.ownerName}>
          <Avatar name={agent.ownerName} url={agent.ownerAvatar} size={Math.max(12, Math.round(size / 2))} />
        </span>
      ) : dot && (
        <span
          className={`absolute rounded-full ring-2 ring-canvas ${size > 60 ? "-right-1 -bottom-1 size-4 ring-4" : tile ? "-right-0.5 -bottom-0.5 size-2.5" : "-right-0.5 -bottom-0.5 size-1.5"} ${dot}`}
        />
      )}
    </span>
  );
}

const STATUS_COLOR: Record<AgentTaskStatus, string> = {
  proposed: "text-bad",
  todo: "text-dim",
  claimed: "text-link",
  in_progress: "text-link",
  in_review: "text-warn",
  done: "text-good",
  blocked: "text-bad",
  failed: "text-bad",
  cancelled: "text-dim",
  paused: "text-warn",
  handoff_pending: "text-link",
};

/** Reserved width so task-list status stays in one column when neighbouring cells appear or vanish. */
export const TASK_STATUS_COL = "w-24 shrink-0 truncate text-right";

export function StatusText({ status, reviewing, className = "" }: { status: AgentTaskStatus; reviewing?: boolean; className?: string }) {
  if (reviewing && status === "in_review") {
    const label = t("agents.status.reviewing");
    return (
      <span className={`inline-flex items-center justify-end gap-1 font-medium whitespace-nowrap text-link ${className}`} title={label} data-status-reviewing="">
        <Loader2 size={12} className="shrink-0 animate-spin motion-reduce:animate-none" aria-hidden />
        {label}
      </span>
    );
  }
  const label = t(`agents.status.${status}`);
  return (
    <span className={`font-medium whitespace-nowrap ${STATUS_COLOR[status]} ${className}`} title={label}>
      {label}
    </span>
  );
}

/** Bars of a signal: more of them for a higher priority. */
export function PriorityMark({ priority }: { priority: AgentTaskPriority }) {
  const level = { low: 1, medium: 2, high: 3, urgent: 3 }[priority];
  return (
    <span
      className="inline-flex h-3 shrink-0 items-end gap-0.5"
      title={t(`agents.priority.${priority}`)}
      aria-label={t(`agents.priority.${priority}`)}
      role="img"
    >
      {[1, 2, 3].map((n) => (
        <span
          key={n}
          style={{ height: 2 + n * 3 }}
          className={`w-[3px] rounded-xs ${n > level ? "bg-ink/15" : priority === "urgent" ? "bg-bad" : priority === "high" ? "bg-warn" : "bg-dim"}`}
        />
      ))}
    </span>
  );
}

const UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
  ["day", 86_400],
  ["hour", 3600],
  ["minute", 60],
];

/** Draws again every now and then: what is said of the time stays true. */
function useClock() {
  const [, tick] = useState(0);
  useEffect(() => {
    const timer = window.setInterval(() => tick((n) => n + 1), 30_000);
    return () => window.clearInterval(timer);
  }, []);
}

function agoText(at: string): string {
  const date = new Date(at);
  const seconds = Math.min(0, Math.round((date.getTime() - Date.now()) / 1000));
  const [unit, size] = UNITS.find(([, s]) => -seconds >= s) ?? ["second", 1];
  return -seconds >= 7 * 86_400
    ? new Intl.DateTimeFormat(intlLocale(), { month: "short", day: "numeric" }).format(date)
    : new Intl.RelativeTimeFormat(intlLocale(), { numeric: "auto", style: "short" }).format(unit === "second" ? 0 : Math.ceil(seconds / size), unit);
}

/** "5 min ago", kept true while it stays on screen; the full date on hover. */
export function Ago({ at, className = "" }: { at: string; className?: string }) {
  useClock();
  const date = new Date(at);
  if (!Number.isFinite(date.getTime())) return <span className={className}>–</span>;
  return (
    <time
      dateTime={at}
      title={new Intl.DateTimeFormat(intlLocale(), { dateStyle: "medium", timeStyle: "medium" }).format(date)}
      className={`whitespace-nowrap ${className}`}
    >
      {agoText(at)}
    </time>
  );
}

/** When a task last gave a sign of itself, and what was done until then; in warning once nothing came for a while. */
export function LastSign({ task, className = "" }: { task: AgentTaskInfo; className?: string }) {
  useClock();
  const stalled = isStalled(task);
  const { activity } = task;
  const reportedAt = lastSign(task);
  const said = [
    reportedAt ? t("agents.lastUpdate", { time: agoText(reportedAt) }) : t("agents.noReport"),
    activity && t("agents.activity.tools", { count: activity.toolCalls }),
    activity?.filesChanged != null && t("agents.activity.files", { count: activity.filesChanged }),
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <span
      className={`flex min-w-0 items-center gap-1 text-xs ${stalled ? "font-medium text-warn" : "text-dim"} ${className}`}
      title={[stalled && t("agents.stalled"), said].filter(Boolean).join("\n")}
      data-last-sign={stalled ? "stalled" : "fresh"}
    >
      {stalled && <AlertTriangle size={12} className="shrink-0" aria-label={t("agents.stalled")} />}
      <span className="truncate">{said}</span>
    </span>
  );
}

const RING_RADIUS = 7;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

export type QuotaWindowKind = "short" | "daily" | "weekly" | "monthly";

export function quotaWindowKind(minutes: number | null): QuotaWindowKind | null {
  if (!minutes || minutes <= 0) return null;
  if (minutes < 1440) return "short";
  if (minutes >= 28 * 1440) return "monthly";
  if (minutes >= 7 * 1440) return "weekly";
  return "daily";
}

export function quotaWindowPeriod(minutes: number | null): string {
  if (!minutes || minutes <= 0) return "";
  if (minutes % 1440 === 0) return `${minutes / 1440}d`;
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  return `${minutes}m`;
}

/**
 * Model pool a plan window belongs to, so Gemini and Claude/GPT limits stay on separate rows.
 * @param name Window name reported by the CLI.
 * @returns Pool label, or an empty string when the window is not model-specific.
 */
export function quotaModelLayer(name: string | null | undefined): string {
  const n = (name ?? "").trim();
  if (!n) return "";
  if (/gemini/i.test(n)) return "Gemini";
  if (/claude/i.test(n) && /gpt/i.test(n)) return "Claude / GPT";
  if (/grok/i.test(n)) return "Grok";
  const family = n.match(/opus|sonnet|haiku|fable/i)?.[0].toLowerCase();
  if (family) return family[0]!.toUpperCase() + family.slice(1);
  return /claude|gpt/i.test(n) ? n : "";
}

export function quotaWindowScopeLabel(minutes: number | null): string {
  const k = quotaWindowKind(minutes);
  if (k === "short") return t("agents.quota.window.short");
  if (k === "monthly") return t("agents.quota.window.monthly");
  if (k === "weekly") return t("agents.quota.window.weekly");
  if (k === "daily") return t("agents.quota.window.daily");
  return "";
}

function matchingWindows(windows: readonly AgentPlanWindow[], model?: string, pool?: string): AgentPlanWindow[] {
  if (pool !== undefined) return windows.filter((w) => quotaModelLayer(w.name) === pool);
  if (!model) return [...windows];
  const m = model.toLowerCase();
  if (/gemini/.test(m)) {
    const matched = windows.filter((w) => /gemini/i.test(w.name));
    if (matched.length) return matched;
  } else if (/claude|gpt|opus|sonnet|haiku|o[134]/.test(m)) {
    const matched = windows.filter((w) => /claude|gpt/i.test(w.name));
    if (matched.length) return matched;
  }
  return [...windows];
}

/** Pick the limiting (lowest remaining) window from sorted windows, preferring shorter windows on ties. */
export function limitingWindow(
  plan?: AgentPlan | null,
  kind?: AgentKind,
  model?: string,
  pool?: string,
): { windows: AgentPlanWindow[]; lowest: AgentPlanWindow | null; percent: number | null } {
  const windows = plan?.windows?.length ? sortPlanWindows(matchingWindows(plan.windows, model, pool), kind) : [];
  let lowest: AgentPlanWindow | null = null;
  let percent: number | null = null;
  for (const w of windows) {
    const p = leftOf(w).percent;
    if (p === null) continue;
    if (percent === null || p < percent) {
      percent = p;
      lowest = w;
    }
  }
  return { windows, lowest, percent };
}

/**
 * Remaining percent shown for one plan window.
 * An exhausted account reports 0 on the window that ran out, even if the CLI still says a leftover percent.
 *
 * @param window Plan window being displayed.
 * @param plan Full plan, used to find the window that ran out.
 * @param quota Live quota state of the account.
 * @returns Remaining percent, or null when that window has no current reading.
 */
export function shownWindowLeft(
  window: AgentPlanWindow,
  plan?: AgentPlan | null,
  quota?: Pick<AgentQuota, "state"> | null,
): number | null {
  const left = leftOf(window).percent;
  if (left === null) return null;
  if (!quotaOut(quota ?? null) || extraUsageCents(window)) return left;
  const known = (plan?.windows ?? [window]).flatMap((item) => (extraUsageCents(item) ? [] : (leftOf(item).percent ?? [])));
  const least = known.length ? Math.min(...known) : left;
  return left <= least ? 0 : left;
}

export interface QuotaRingEntry {
  percent: number;
  kind: QuotaWindowKind | null;
  period: string;
  window: AgentPlanWindow | null;
}

/** Pick representative short (e.g. 5h) and long (e.g. 7d) remaining windows in short-before-long order. */
export function quotaRingWindows(
  plan?: AgentPlan | null,
  quota?: Pick<AgentQuota, "state"> | null,
  kind?: AgentKind,
  model?: string,
  pool?: string,
): { windows: AgentPlanWindow[]; entries: QuotaRingEntry[]; lowest: AgentPlanWindow | null; percent: number | null; exhausted: boolean } {
  const { windows, lowest, percent } = limitingWindow(plan, kind, model, pool);
  const least = limitingWindow(plan, kind).percent;
  // The account is out because of its lowest window: a pool with more left still works.
  const exhausted = quotaOut(quota ?? null) && (percent === null || least === null || percent <= least);
  const pickLowest = (list: AgentPlanWindow[]): QuotaRingEntry | null => {
    let best: QuotaRingEntry | null = null;
    for (const w of list) {
      const raw = leftOf(w).percent;
      if (raw === null) continue;
      const pct = Math.max(0, Math.min(100, Math.round(raw)));
      if (!best || pct < best.percent) {
        best = { percent: pct, kind: quotaWindowKind(w.minutes), period: quotaWindowPeriod(w.minutes), window: w };
      }
    }
    return best;
  };
  const shortEntry = pickLowest(windows.filter((w) => quotaWindowKind(w.minutes) === "short"));
  const monthlyEntry = pickLowest(windows.filter((w) => quotaWindowKind(w.minutes) === "monthly"));
  const weeklyEntry = pickLowest(windows.filter((w) => quotaWindowKind(w.minutes) === "weekly"));
  const longEntry = monthlyEntry ?? weeklyEntry ?? pickLowest(windows.filter((w) => quotaWindowKind(w.minutes) === "daily"));
  let entries = [shortEntry, longEntry].filter((e): e is QuotaRingEntry => e !== null);
  if (!entries.length && percent !== null) {
    entries = [
      {
        percent: Math.max(0, Math.min(100, Math.round(percent))),
        kind: lowest ? quotaWindowKind(lowest.minutes) : null,
        period: lowest ? quotaWindowPeriod(lowest.minutes) : "",
        window: lowest,
      },
    ];
  }
  if (exhausted) {
    if (!entries.length) {
      entries = [{ percent: 0, kind: lowest ? quotaWindowKind(lowest.minutes) : null, period: lowest ? quotaWindowPeriod(lowest.minutes) : "", window: lowest }];
    } else if (!entries.some((e) => e.percent === 0)) {
      const idx = Math.max(0, entries.findIndex((e) => e.window === lowest));
      entries = entries.map((e, i) => (i === idx ? { ...e, percent: 0 } : e));
    }
  }
  return { windows, entries, lowest, percent: exhausted ? 0 : percent, exhausted };
}

/** Multi-line localized breakdown of every plan window, clearly distinguishing short-term vs weekly quota. */
export function quotaWindowDetails(windows: readonly AgentPlanWindow[], quota?: (Pick<AgentQuota, "state"> & Partial<AgentQuota>) | null, fallbackPct?: number | null): string {
  const lines = windows
    .map((w) => {
      const left = shownWindowLeft(w, { windows: [...windows], at: "" }, quota);
      const { begun } = leftOf(w);
      const scope = quotaWindowScopeLabel(w.minutes);
      const period = quotaWindowPeriod(w.minutes);
      const scopeWithPeriod = scope && period ? `${scope} (${period})` : scope || period;
      const money = extraUsageCents(w);
      const label = [scopeWithPeriod, money ? t("agents.plan.payAsYouGo") : w.name.trim()].filter(Boolean).join(" ") || t("agents.quota.panel.title");
      const val = money
        ? new Intl.NumberFormat(intlLocale(), { style: "currency", currency: "USD" }).format(money.leftCents / 100)
        : left !== null
          ? `${Math.max(0, Math.min(100, Math.round(left)))}%`
          : "–";
      const reset = w.resetsAt
        ? ` (${t(begun ? "agents.plan.resetAt" : "agents.quota.until", { time: clock(w.resetsAt) })})`
        : "";
      return `${label}: ${val}${reset}`;
    })
    .filter(Boolean);
  return lines.length ? lines.join("\n") : (quota && quota.reason != null && quota.since != null ? quotaText(quota as AgentQuota, false) : quotaOut(quota) ? t("agents.quota.exhausted") : "") || (fallbackPct != null ? `${fallbackPct}%` : "");
}

/**
 * Remaining plan of several accounts of one CLI, as the average used share of each matching window.
 * Pay-as-you-go is left out: it is an extra cap, not the plan those accounts share.
 */
export function aggregateCliPlan(plans: readonly (AgentPlan | null | undefined)[]): AgentPlan | null {
  const buckets = new Map<string, { name: string; minutes: number | null; used: number[]; resetsAt: string | null }>();
  for (const plan of plans) {
    for (const window of plan?.windows ?? []) {
      if (window.usedPercent == null || /^pay-as-you-go$/i.test(window.name.trim())) continue;
      const key = `${window.name.trim().toLowerCase()}|${window.minutes ?? ""}`;
      const bucket = buckets.get(key) ?? { name: window.name, minutes: window.minutes, used: [], resetsAt: window.resetsAt };
      bucket.used.push(window.usedPercent);
      if (window.resetsAt && (!bucket.resetsAt || window.resetsAt < bucket.resetsAt)) bucket.resetsAt = window.resetsAt;
      buckets.set(key, bucket);
    }
  }
  const windows = [...buckets.values()].map((bucket) => ({
    name: bucket.name,
    minutes: bucket.minutes,
    usedPercent: Math.round((bucket.used.reduce((sum, value) => sum + value, 0) / bucket.used.length) * 10) / 10,
    resetsAt: bucket.resetsAt,
  }));
  return windows.length ? { at: new Date().toISOString(), windows } : null;
}

interface QuotaRingProps {
  plan?: AgentPlan | null;
  quota?: Pick<AgentQuota, "state"> | null;
  kind?: AgentKind;
  model?: string;
  /** Say so when nothing is known, in place of leaving it blank. */
  showEmpty?: boolean;
  /** Keeps a place for each period, so that rings of several agents line up. */
  alignPeriods?: boolean;
}

/** Remaining quota at a glance. Without a model, a plan with several model pools gets a row for each of them. */
export function QuotaRing({ showEmpty, ...props }: QuotaRingProps) {
  const pools = props.model ? [] : [...new Set(sortPlanWindows(props.plan?.windows ?? [], props.kind).map((w) => quotaModelLayer(w.name)))];
  if (showEmpty && !quotaRingWindows(props.plan, props.quota, props.kind, props.model).entries.length)
    return <span className="shrink-0 text-xs whitespace-nowrap text-dim" data-quota-empty>{t("agents.quota.noData")}</span>;
  if (pools.length < 2) return <PoolRing {...props} />;
  return (
    <span
      className="inline-grid shrink-0 gap-1 rounded-lg border border-line bg-canvas/60 px-2 py-1"
      data-quota-pools={pools.length}
    >
      {pools.map((pool) => {
        const label = pool || t("agents.quota.allModels");
        return (
          <span
            key={pool}
            className="grid h-5 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2.5 text-xs whitespace-nowrap text-dim"
            data-quota-pool={pool}
          >
            <span className="max-w-24 truncate font-medium text-dim" title={label}>{label}</span>
            {quotaRingWindows(props.plan, props.quota, props.kind, undefined, pool).entries.length ? <PoolRing {...props} pool={pool} /> : <span className="text-right">–</span>}
          </span>
        );
      })}
    </span>
  );
}

/** Compact circular remaining-quota indicator (short 5h + long 7d when available), color-coded by urgency with full details on hover. */
function PoolRing({ plan, quota, kind, model, pool, alignPeriods = false }: Omit<QuotaRingProps, "showEmpty"> & { pool?: string }) {
  const { windows, entries, lowest, percent, exhausted } = quotaRingWindows(plan, quota, kind, model, pool);
  if (!entries.length) return null;
  const primaryPct = percent !== null ? Math.max(0, Math.min(100, Math.round(percent))) : entries[0]!.percent;
  const details = quotaWindowDetails(windows, exhausted ? quota : null, primaryPct);
  const primaryKind = lowest ? quotaWindowKind(lowest.minutes) : entries[0]!.kind;

  return (
    <span
      className={`shrink-0 items-center gap-1.5 whitespace-nowrap text-xs font-medium tabular-nums ${alignPeriods ? "inline-grid grid-cols-2" : "inline-flex"}`}
      title={details}
      aria-label={details}
      data-quota-ring={String(primaryPct)}
      data-quota-window={primaryKind ?? undefined}
      data-quota-windows={entries.map((e) => `${e.period || e.kind || "limit"}:${e.percent}`).join(",")}
    >
      {entries.map((entry, idx) => {
        const tone = entry.percent <= 10 ? "text-bad" : entry.percent <= 25 ? "text-warn" : "text-good";
        return (
          <span
            key={entry.period || String(idx)}
            className={`inline-flex shrink-0 items-center gap-0.5 whitespace-nowrap ${tone} ${alignPeriods ? (entry.kind && entry.kind !== "short" ? "col-start-2 w-19" : "col-start-1 w-19") : ""}`}
            data-quota-item={entry.kind ?? "limit"}
          >
            <svg className="size-3.5 shrink-0 -rotate-90" viewBox="0 0 18 18" aria-hidden>
              <circle cx="9" cy="9" r={RING_RADIUS} fill="none" stroke="currentColor" strokeWidth="2.4" className="opacity-20" />
              <circle
                cx="9"
                cy="9"
                r={RING_RADIUS}
                fill="none"
                stroke="currentColor"
                strokeWidth="2.4"
                strokeLinecap="round"
                strokeDasharray={RING_CIRCUMFERENCE}
                strokeDashoffset={RING_CIRCUMFERENCE * (1 - entry.percent / 100)}
              />
            </svg>
            <span>{entry.percent}%</span>
            {entry.period && (
              <span
                className={`rounded px-1 text-xs leading-4 ${
                  entry.kind === "weekly" || entry.kind === "monthly" ? "border border-line bg-card font-medium text-ink" : "bg-fill font-normal text-dim"
                }`}
              >
                {entry.period}
              </span>
            )}
          </span>
        );
      })}
    </span>
  );
}

export interface PickerOption {
  value: string;
  label: string;
  icon?: ReactNode;
  hint?: string;
  /** Trailing content aligned on the right (e.g. circular quota indicator). */
  extra?: ReactNode;
  /** Found by these words too. */
  keywords?: string;
  /** Under this heading; those of one stand together. */
  group?: string;
}

/** A choice in a list that opens under its button; with `multiple`, several of them. */
export function Picker({
  options,
  value,
  onChange,
  multiple,
  search,
  placeholder,
  label,
  disabled,
  bare,
  pill,
  chip,
  arrow = !bare,
  onCustom,
  menuWidth,
  onReachEnd,
  endStatus,
  className = "",
}: {
  options: PickerOption[];
  value: string | string[];
  onChange: (value: string[]) => void;
  multiple?: boolean;
  /** With its search box, however short the list. */
  search?: boolean;
  placeholder?: string;
  /** What is chosen, for screen readers. */
  label: string;
  disabled?: boolean;
  /** Without its frame, for a row of properties. */
  bare?: boolean;
  /** A small rounded button that names what it sets, for a row of them. */
  pill?: boolean;
  /** A small light capsule, for the row under a message box. */
  chip?: boolean;
  /** Its arrow stays shown, not only under the pointer. */
  arrow?: boolean;
  /** What is typed may be taken too, when it isn't in the list. */
  onCustom?: (text: string) => void;
  /** Custom popover width in pixels; defaults to clamping the trigger button width between 240 and 480. */
  menuWidth?: number;
  onReachEnd?: () => void;
  endStatus?: ReactNode;
  className?: string;
}) {
  const button = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const chosen = Array.isArray(value) ? value : [value];
  const shown = options.filter((o) => chosen.includes(o.value));
  const close = () => {
    setOpen(false);
    button.current?.focus();
  };
  return (
    <>
      <button
        ref={button}
        type="button"
        disabled={disabled}
        aria-label={`${label}: ${shown.map((o) => o.label).join(", ") || placeholder || ""}`}
        title={shown.map((o) => o.label).join(", ") || undefined}
        aria-haspopup="listbox"
        aria-expanded={open}
        data-picker={label}
        onClick={() => setOpen((o) => !o)}
        onKeyDown={(e) => {
          if (e.key !== "ArrowDown" || open) return;
          e.preventDefault();
          setOpen(true);
        }}
        className={`group flex min-w-0 items-center text-left text-ink disabled:cursor-default ${chip ? "gap-1 text-xs" : "gap-2 text-sm"} ${RING} ${
          chip
            ? "h-7 rounded-full border border-line bg-card px-2.5 enabled:hover:bg-fill-hover"
            : pill
              ? "h-9 rounded-full bg-fill px-4 enabled:hover:bg-ink/10"
              : bare
                ? "-mx-2 rounded-lg px-2 py-1 enabled:hover:bg-fill"
                : "min-h-11 rounded-xl bg-fill px-3.5 py-2 enabled:hover:bg-ink/10"
        } ${className}`}
      >
        {pill && <span className="shrink-0 text-dim">{label}</span>}
        <span className={`flex min-w-0 flex-1 items-center gap-x-3 gap-y-1 ${pill || chip ? "" : "flex-wrap"}`}>
          {shown.length ? (
            shown.map((o) => (
              <span key={o.value} className="flex max-w-full min-w-0 items-center gap-2">
                {o.icon}
                <span className="truncate">{o.label}</span>
              </span>
            ))
          ) : (
            <span className="truncate text-dim">{placeholder}</span>
          )}
        </span>
        {!disabled && (
          <ChevronDown
            size={14}
            className={`shrink-0 text-dim ${!arrow ? "opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100 group-aria-expanded:opacity-100 touch:opacity-100" : ""}`}
          />
        )}
      </button>
      {open && (
        <Popover anchor={button.current} onClose={close} width={menuWidth ?? Math.max(240, Math.min(button.current?.offsetWidth ?? 0, 480))} className="overflow-hidden">
          <PickerList
            options={options}
            chosen={chosen}
            label={label}
            multiple={multiple}
            search={search}
            onReachEnd={onReachEnd}
            endStatus={endStatus}
            onCustom={
              onCustom &&
              ((text) => {
                onCustom(text);
                close();
              })
            }
            onPick={(v) => {
              if (multiple) onChange(chosen.includes(v) ? chosen.filter((c) => c !== v) : [...chosen, v]);
              else {
                onChange([v]);
                close();
              }
            }}
          />
        </Popover>
      )}
    </>
  );
}

const SEARCH_FROM = 8;
const LAZY_PAGE_SIZE = 40;

export function PickerList({
  options,
  chosen,
  label,
  multiple,
  search,
  onCustom,
  onPick,
  onReachEnd,
  endStatus,
}: {
  options: PickerOption[];
  chosen: string[];
  label: string;
  multiple?: boolean;
  search?: boolean;
  onCustom?: (text: string) => void;
  onPick: (value: string) => void;
  onReachEnd?: () => void;
  endStatus?: ReactNode;
}) {
  const id = useId();
  const [query, setQuery] = useState("");
  const needle = query.trim().toLocaleLowerCase();
  const found = options.filter((o) => !needle || `${o.label} ${o.keywords ?? ""}`.toLocaleLowerCase().includes(needle));
  const custom =
    onCustom && needle && !options.some((o) => [o.value, ...(o.keywords?.split(" ") ?? [])].some((v) => v.toLocaleLowerCase() === needle)) ? query.trim() : "";
  const list = custom ? [...found, { value: custom, label: t("agents.pick.use", { text: custom }) }] : found;
  const initialActive = Math.max(
    0,
    options.findIndex((o) => chosen.includes(o.value)),
  );
  const [active, setActive] = useState(initialActive);
  const [visibleCount, setVisibleCount] = useState(() => Math.max(LAZY_PAGE_SIZE, initialActive + LAZY_PAGE_SIZE));
  /** Server-paged lists already arrive in pages: show every loaded row so the next page is not trapped behind the client window. */
  const visibleList = onReachEnd ? list : list.slice(0, visibleCount);
  const box = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const end = useRef<HTMLDivElement>(null);
  const atEnd = !!onReachEnd || visibleCount >= list.length;
  useEffect(() => {
    if (!onReachEnd || !end.current) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry?.isIntersecting) onReachEnd();
    }, { root: listRef.current });
    observer.observe(end.current);
    return () => observer.disconnect();
  }, [onReachEnd, atEnd]);
  const searchable = search || options.length >= SEARCH_FROM || !!onCustom;
  const pick = (value: string) => (custom && value === custom ? onCustom!(custom) : onPick(value));
  const loadMoreIfNeeded = () => {
    const el = listRef.current;
    if (!el || visibleCount >= list.length) return;
    if (el.scrollTop + el.clientHeight >= el.scrollHeight - 64) {
      setVisibleCount((n) => Math.min(list.length, n + LAZY_PAGE_SIZE));
    }
  };
  useEffect(() => {
    // Once the popover is placed: focusing it off screen would scroll the page.
    const frame = requestAnimationFrame(() => box.current?.querySelector<HTMLElement>("[data-focus]")?.focus({ preventScroll: true }));
    return () => cancelAnimationFrame(frame);
  }, []);
  useEffect(() => {
    box.current?.querySelector(`[data-index="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active]);
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (e.key === "ArrowDown" && active === list.length - 1 && onReachEnd) {
        onReachEnd();
        return;
      }
      if (list.length) {
        setActive((i) => {
          const next = (i + (e.key === "ArrowDown" ? 1 : -1) + list.length) % list.length;
          if (next >= visibleCount - 5) setVisibleCount((n) => Math.min(list.length, Math.max(n, next + LAZY_PAGE_SIZE)));
          return next;
        });
      }
    } else if (e.key === "Enter" || (e.key === " " && !searchable)) {
      e.preventDefault();
      const option = list[active];
      if (option) pick(option.value);
    }
  };
  const focusable = {
    "data-focus": true,
    onKeyDown,
    "aria-activedescendant": list[active] ? `${id}-${active}` : undefined,
  };
  return (
    <div ref={box}>
      {searchable && (
        <input
          {...focusable}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setActive(0);
            setVisibleCount(LAZY_PAGE_SIZE);
            if (listRef.current) listRef.current.scrollTop = 0;
          }}
          placeholder={t(onCustom ? "agents.pick.search" : "agents.task.search")}
          aria-label={t("agents.task.search")}
          aria-controls={id}
          className="mb-1 w-full rounded-lg bg-fill px-3 py-2 text-sm outline-none placeholder:text-dim"
        />
      )}
      <div
        ref={listRef}
        id={id}
        role="listbox"
        aria-label={label}
        aria-multiselectable={multiple}
        onScroll={loadMoreIfNeeded}
        {...(searchable ? {} : { ...focusable, tabIndex: 0 })}
        className="ag-scroll max-h-72 overflow-y-auto overscroll-contain touch-pan-y outline-none"
      >
        {visibleList.map((o, i) => {
          const selected = chosen.includes(o.value);
          return (
            <Fragment key={o.value}>
              {o.group && o.group !== list[i - 1]?.group && (
                <div role="presentation" className="px-2.5 pt-2.5 pb-1 text-xs text-dim">
                  {o.group}
                </div>
              )}
              <div
                id={`${id}-${i}`}
                role="option"
                aria-selected={selected}
                data-index={i}
                data-value={o.value}
                onMouseMove={() => i !== active && setActive(i)}
                onClick={() => pick(o.value)}
                className={`flex cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm ${i === active ? "bg-fill" : ""}`}
              >
                {multiple && (
                  <input type="checkbox" checked={selected} readOnly tabIndex={-1} aria-hidden className="pointer-events-none size-4 shrink-0 accent-accent" />
                )}
                {o.icon}
                <span className="min-w-0 flex-1">
                  <span className="block truncate">{o.label}</span>
                  {o.hint && <span className="line-clamp-2 block text-xs text-dim">{o.hint}</span>}
                </span>
                {o.extra}
                {selected && !multiple && <Check size={14} className="shrink-0 text-link" />}
              </div>
            </Fragment>
          );
        })}
        {onReachEnd && atEnd && <div ref={end} role="presentation" className="h-px" />}
        {!list.length && <div className="px-2.5 py-2 text-dim">{t("agents.task.none")}</div>}
      </div>
      {endStatus}
    </div>
  );
}

export function Switch({
  checked,
  onChange,
  label,
  disabled,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: ReactNode;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={`flex w-full items-center justify-between gap-4 rounded-lg py-1 text-left text-sm disabled:opacity-60 ${RING}`}
    >
      {label}
      <span className={`relative h-[26px] w-[44px] shrink-0 rounded-full transition-colors ${checked ? "bg-accent" : "bg-ink/15"}`}>
        <span className={`absolute top-0.5 left-0.5 size-[22px] rounded-full bg-white shadow transition-transform ${checked ? "translate-x-[18px]" : ""}`} />
      </span>
    </button>
  );
}

/** One-click button to copy raw Markdown text with fixed-height transient feedback and clipboard fallback. */
export function CopyMarkdownButton({ text, className = "" }: { text: string; className?: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1500);
    return () => window.clearTimeout(timer);
  }, [copied]);
  if (!text.trim()) return null;
  const label = copied ? t("common.copied") : t("agents.chat.copyMarkdown");
  return (
    <button
      type="button"
      onClick={() => void copyText(text).then((ok) => { if (ok) setCopied(true); })}
      aria-label={label}
      title={label}
      data-copy-markdown=""
      data-copied={copied ? "true" : undefined}
      className={`inline-flex h-7 shrink-0 items-center rounded-lg px-2 text-xs text-dim transition-colors hover:bg-fill hover:text-ink ${RING} ${className}`}
    >
      <SwapLabel
        swapped={copied}
        idle={
          <>
            <Copy size={16} className="shrink-0" aria-hidden />
            <span>{t("common.copy")}</span>
          </>
        }
        done={
          <>
            <Check size={16} className="shrink-0 text-good" aria-hidden />
            <span className="text-good">{t("common.copied")}</span>
          </>
        }
      />
    </button>
  );
}

/** A command or a value to paste elsewhere, with its copy button. */
export function CopyLine({ text, label, prose }: { text: string; label: string; /** Words rather than a command. */ prose?: boolean }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1500);
    return () => window.clearTimeout(timer);
  }, [copied]);
  return (
    <div className="flex items-start gap-3 rounded-2xl bg-fill p-2.5 pl-4" data-copy-line={label}>
      <code className={`min-w-0 flex-1 py-1 leading-relaxed ${prose ? "font-sans text-[15px] [overflow-wrap:anywhere] select-text" : "text-[13px] break-all"}`}>
        {text}
      </code>
      <Button small onClick={() => void copyText(text).then(setCopied)} aria-label={`${t("common.copy")}: ${label}`}>
        <SwapLabel
          swapped={copied}
          idle={
            <>
              <Copy size={14} />
              {t("common.copy")}
            </>
          }
          done={
            <>
              <Check size={14} />
              {t("common.copied")}
            </>
          }
        />
      </Button>
    </div>
  );
}

/** One of a few, all in sight. */
export function Segments<T extends string>({
  options,
  value,
  onChange,
  label,
  disabled,
  className = "",
}: {
  options: { value: T; label: ReactNode; data?: string }[];
  value: T | undefined;
  onChange: (value: T) => void;
  label: string;
  disabled?: boolean;
  className?: string;
}) {
  return (
    <div className={`inline-flex max-w-full overflow-x-auto rounded-xl bg-fill p-0.5 text-[13px] [scrollbar-width:none] ${className}`} role="group" aria-label={label}>
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          disabled={disabled}
          aria-pressed={o.value === value}
          onClick={() => onChange(o.value)}
          data-list-item={o.data}
          className={`flex-1 rounded-[10px] px-3 py-1.5 whitespace-nowrap transition-all ${RING} ${
            o.value === value ? "bg-card font-medium text-ink ring-1 ring-line" : "text-dim enabled:hover:text-ink"
          }`}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

/** Something long, cut until one asks for all of it. */
export function Clamp({ max = 320, fade = "from-card", children }: { max?: number; fade?: string; children: ReactNode }) {
  const inner = useRef<HTMLDivElement>(null);
  const [tall, setTall] = useState(false);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const el = inner.current;
    if (!el) return;
    // A little more than fits isn't worth a click.
    const look = () => setTall(el.offsetHeight > max * 1.25);
    look();
    const seen = new ResizeObserver(look);
    seen.observe(el);
    return () => seen.disconnect();
  }, [max]);
  const cut = tall && !open;
  return (
    <div>
      <div className="relative overflow-hidden" style={cut ? { maxHeight: max } : undefined}>
        <div ref={inner}>{children}</div>
        {cut && <div className={`pointer-events-none absolute inset-x-0 bottom-0 h-20 bg-linear-to-t to-transparent ${fade}`} />}
      </div>
      {tall && (
        <button
          type="button"
          onClick={() => setOpen(!open)}
          aria-expanded={open}
          className={`mt-2 rounded text-sm text-link hover:underline ${RING}`}
          data-more
        >
          {t(open ? "agents.less" : "agents.more")}
        </button>
      )}
    </div>
  );
}

/** One-click restore button for an archived shared project in the sidebar (available to every space member). */
export function ProjectUnarchiveIconButton({ spaceId, projectId }: { spaceId: string; projectId: string }) {
  const act = useAgentAction(spaceId);
  return (
    <IconButton
      label={t("agents.project.unarchive")}
      disabled={act.isPending}
      className="size-8 shrink-0 rounded-lg"
      data-project-unarchive={projectId}
      onClick={() => act.mutate({ path: `/projects/${projectId}`, method: "PATCH", body: { archived: false } })}
    >
      <ArchiveRestore size={16} />
    </IconButton>
  );
}

/** Fixed-height archived status bar for shared projects with one-click restore for all space members. */
export function ArchivedProjectBanner({ project }: { project: AgentProject }) {
  const act = useAgentAction(project.spaceId);
  return (
    <div
      className="flex min-h-12 shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-line bg-canvas px-4 py-1.5 text-sm text-dim @3xl:h-12 @3xl:flex-nowrap @3xl:px-6 @3xl:py-0"
      data-project-archived=""
    >
      <Archive size={16} className="shrink-0" aria-hidden />
      <span className="shrink-0">{t("agents.project.archived")}</span>
      <span className="min-w-0 flex-1 truncate text-bad" role="alert" title={act.error?.message}>
        {act.error?.message}
      </span>
      <Button
        small
        variant="plain"
        disabled={act.isPending}
        onClick={() => act.mutate({ path: `/projects/${project.id}`, method: "PATCH", body: { archived: false } })}
        data-project-unarchive=""
      >
        <ArchiveRestore size={14} aria-hidden />
        {t("agents.project.unarchive")}
      </Button>
    </div>
  );
}
