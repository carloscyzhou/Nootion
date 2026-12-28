import { Fragment, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Bot, Check, ChevronDown, Copy } from "lucide-react";
import {
  agentKindTitle,
  intlLocale,
  isKnownKind,
  quotaLow,
  quotaOut,
  t,
  type AgentInfo,
  type AgentKind,
  type AgentQuota,
  type KnownAgentKind,
  type AgentTaskPriority,
  type AgentTaskStatus,
} from "@nootion/shared";
import { Popover } from "../database/Popover";
import { copyText } from "../lib/browser";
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

export const inputClass =
  "w-full rounded-md border border-neutral-300 bg-white px-3 py-2 text-sm outline-none placeholder:text-neutral-400 focus:border-neutral-500 focus:ring-2 focus:ring-neutral-200 dark:border-neutral-700 dark:bg-neutral-800 dark:focus:ring-neutral-700";

/** The name of what is being written, as large as it will be read. */
export const titleClass = "w-full bg-transparent pr-8 text-2xl font-semibold outline-none placeholder:text-neutral-300 dark:placeholder:text-neutral-600";
export const areaClass =
  "w-full resize-none rounded-lg border border-neutral-200 bg-transparent px-3.5 py-3 text-sm leading-relaxed outline-none placeholder:text-neutral-400 focus:border-neutral-400 dark:border-neutral-700";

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
  const today = date.toDateString() === new Date().toDateString();
  return new Intl.DateTimeFormat(intlLocale(), { ...(today ? {} : { month: "short", day: "numeric" }), hour: "2-digit", minute: "2-digit" }).format(date);
}

/** How the plan of an agent stands; empty as long as it answers as usual. */
export function quotaText(quota: AgentQuota | null, conversation = false): string {
  if (!quota) return "";
  if (quota.state === "low") {
    return [t("agents.quota.low"), quota.resetsAt && t("agents.quota.until", { time: clock(quota.resetsAt) })].filter(Boolean).join(" · ");
  }
  if (quota.state === "signed_out") return t("agents.quota.signedOut");
  // Nothing tries for a conversation: a person writes in it.
  const past = quota.resetsAt && new Date(quota.resetsAt) <= new Date();
  if (conversation && past) return t("agents.quota.back");
  const when = quota.resetsAt && !past ? t(quota.state === "probing" ? "agents.quota.retry" : "agents.quota.until", { time: clock(quota.resetsAt) }) : "";
  return [t(quota.inferred ? "agents.quota.maybe" : "agents.quota.exhausted"), when].filter(Boolean).join(" · ");
}

/** Nearly used up: it finishes what it has, and takes nothing new on. */
const lowOf = (agent: AgentInfo) => agent.status !== "offline" && quotaLow(agent.quota);

/** Its plan is used up; a runner that isn't there says nothing about it. */
const outOf = (agent: AgentInfo) => quotaOut(agent.quota) && (agent.status !== "offline" || agent.scope === "conversation");

/** Whether new tasks wait for the plan of this agent. */
export const holdsBack = (agent: AgentInfo) => !agent.paused && (outOf(agent) || lowOf(agent));

export const agentState = (agent: AgentInfo): string =>
  agent.paused
    ? t(`agents.pausedWhy.${agent.pausedReason ?? "manual"}`)
    : outOf(agent) || (lowOf(agent) && agent.status === "online")
      ? quotaText(agent.quota, agent.scope === "conversation")
      : agent.listening && agent.status === "online"
        ? t("agents.listening")
        : t(`agents.${agent.status}`);

/** What an agent does now: in its own words, else the task it works on, else whether it is there. */
export const agentDoing = (agent: AgentInfo): string =>
  (!agent.paused && !outOf(agent) && agent.status !== "offline" && (agent.activity || agent.currentTaskTitle)) || agentState(agent);

/** An agent by the logo of its tool, with how it is; the larger ones stand on a tile. */
export function AgentMark({ kind, size = 22, agent }: { kind: AgentKind; size?: number; agent?: AgentInfo }) {
  const dot =
    agent &&
    (agent.paused
      ? "bg-red-500"
      : holdsBack(agent) && agent.status !== "busy"
        ? "bg-amber-500"
        : { online: "bg-emerald-500", busy: "bg-blue-500", offline: "bg-neutral-400" }[agent.status]);
  const tile = size >= 32;
  const logo = isKnownKind(kind) ? LOGOS[kind] : undefined;
  return (
    <span className="relative inline-flex shrink-0" style={{ width: size, height: size }}>
      <span
        aria-hidden
        className={`flex h-full w-full items-center justify-center ${tile ? "rounded-xl border border-neutral-200 bg-white p-[18%] dark:border-neutral-700 dark:bg-neutral-800" : ""}`}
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
            className="flex h-full w-full items-center justify-center rounded-[28%] bg-neutral-700 font-semibold text-white uppercase dark:bg-neutral-300 dark:text-neutral-900"
            style={{ fontSize: size * (tile ? 0.36 : 0.58), lineHeight: 1 }}
          >
            {kind[0]}
          </span>
        ) : (
          <Bot className="h-full w-full text-neutral-600 dark:text-neutral-300" strokeWidth={1.75} />
        )}
      </span>
      {dot && (
        <span
          className={`absolute rounded-full ring-2 ring-white dark:ring-neutral-900 ${tile ? "-right-0.5 -bottom-0.5 size-2.5" : "-right-0.5 -bottom-0.5 size-1.5"} ${dot}`}
        />
      )}
    </span>
  );
}

const STATUS_COLOR: Record<AgentTaskStatus, string> = {
  proposed: "text-red-700 dark:text-red-300",
  todo: "text-neutral-600 dark:text-neutral-400",
  claimed: "text-blue-700 dark:text-blue-300",
  in_progress: "text-blue-700 dark:text-blue-300",
  in_review: "text-amber-700 dark:text-amber-300",
  done: "text-emerald-700 dark:text-emerald-300",
  blocked: "text-red-700 dark:text-red-300",
  failed: "text-red-700 dark:text-red-300",
  cancelled: "text-neutral-500",
};

export function StatusText({ status, className = "" }: { status: AgentTaskStatus; className?: string }) {
  return <span className={`font-medium whitespace-nowrap ${STATUS_COLOR[status]} ${className}`}>{t(`agents.status.${status}`)}</span>;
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
          className={`w-[3px] rounded-xs ${n > level ? "bg-neutral-200 dark:bg-neutral-700" : priority === "urgent" ? "bg-red-500" : priority === "high" ? "bg-orange-500" : "bg-neutral-500"}`}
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

/** "5 min ago", kept true while it stays on screen; the full date on hover. */
export function Ago({ at, className = "" }: { at: string; className?: string }) {
  const [, tick] = useState(0);
  useEffect(() => {
    const timer = window.setInterval(() => tick((n) => n + 1), 30_000);
    return () => window.clearInterval(timer);
  }, []);
  const date = new Date(at);
  const seconds = Math.min(0, Math.round((date.getTime() - Date.now()) / 1000));
  const [unit, size] = UNITS.find(([, s]) => -seconds >= s) ?? ["second", 1];
  const text =
    -seconds >= 7 * 86_400
      ? new Intl.DateTimeFormat(intlLocale(), { month: "short", day: "numeric" }).format(date)
      : new Intl.RelativeTimeFormat(intlLocale(), { numeric: "auto", style: "short" }).format(unit === "second" ? 0 : Math.ceil(seconds / size), unit);
  return (
    <time
      dateTime={at}
      title={new Intl.DateTimeFormat(intlLocale(), { dateStyle: "medium", timeStyle: "medium" }).format(date)}
      className={`whitespace-nowrap ${className}`}
    >
      {text}
    </time>
  );
}

export interface PickerOption {
  value: string;
  label: string;
  icon?: ReactNode;
  hint?: string;
  /** Under this heading; those of one stand together. */
  group?: string;
}

/** A choice in a list that opens under its button; with `multiple`, several of them. */
export function Picker({
  options,
  value,
  onChange,
  multiple,
  placeholder,
  label,
  disabled,
  bare,
  pill,
  arrow = !bare,
  className = "",
}: {
  options: PickerOption[];
  value: string | string[];
  onChange: (value: string[]) => void;
  multiple?: boolean;
  placeholder?: string;
  /** What is chosen, for screen readers. */
  label: string;
  disabled?: boolean;
  /** Without its frame, for a row of properties. */
  bare?: boolean;
  /** A small rounded button that names what it sets, for a row of them. */
  pill?: boolean;
  /** Its arrow stays shown, not only under the pointer. */
  arrow?: boolean;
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
        aria-haspopup="listbox"
        aria-expanded={open}
        data-picker={label}
        onClick={() => setOpen((o) => !o)}
        onKeyDown={(e) => {
          if (e.key !== "ArrowDown" || open) return;
          e.preventDefault();
          setOpen(true);
        }}
        className={`group flex min-w-0 items-center gap-2 rounded-md text-left text-sm outline-none focus-visible:ring-2 focus-visible:ring-neutral-400/60 disabled:cursor-default ${
          pill
            ? "h-9 border border-neutral-200 bg-white px-3 enabled:hover:bg-neutral-50 dark:border-neutral-700 dark:bg-neutral-900 dark:enabled:hover:bg-neutral-800"
            : bare
              ? "-mx-2 px-2 py-1 enabled:hover:bg-neutral-100 dark:enabled:hover:bg-neutral-800"
              : "border border-neutral-300 bg-white px-3 py-2 enabled:hover:border-neutral-400 dark:border-neutral-700 dark:bg-neutral-800 dark:enabled:hover:border-neutral-600"
        } ${className}`}
      >
        {pill && <span className="shrink-0 text-neutral-500">{label}</span>}
        <span className={`flex min-w-0 flex-1 items-center gap-x-3 gap-y-1 ${pill ? "" : "flex-wrap"}`}>
          {shown.length ? (
            shown.map((o) => (
              <span key={o.value} className="flex max-w-full min-w-0 items-center gap-2">
                {o.icon}
                <span className="truncate">{o.label}</span>
              </span>
            ))
          ) : (
            <span className="truncate text-neutral-500">{placeholder}</span>
          )}
        </span>
        {!disabled && (
          <ChevronDown
            size={14}
            className={`shrink-0 text-neutral-400 ${!arrow ? "opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100 group-aria-expanded:opacity-100 touch:opacity-100" : ""}`}
          />
        )}
      </button>
      {open && (
        <Popover anchor={button.current} onClose={close} width={Math.max(240, Math.min(button.current?.offsetWidth ?? 0, 480))}>
          <PickerList
            options={options}
            chosen={chosen}
            label={label}
            multiple={multiple}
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
const MAX_SHOWN = 60;

function PickerList({
  options,
  chosen,
  label,
  multiple,
  onPick,
}: {
  options: PickerOption[];
  chosen: string[];
  label: string;
  multiple?: boolean;
  onPick: (value: string) => void;
}) {
  const id = useId();
  const [query, setQuery] = useState("");
  const needle = query.trim().toLocaleLowerCase();
  const list = options.filter((o) => !needle || o.label.toLocaleLowerCase().includes(needle)).slice(0, MAX_SHOWN);
  const [active, setActive] = useState(() =>
    Math.max(
      0,
      options.findIndex((o) => chosen.includes(o.value)),
    ),
  );
  const box = useRef<HTMLDivElement>(null);
  const searchable = options.length >= SEARCH_FROM;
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
      if (list.length) setActive((i) => (i + (e.key === "ArrowDown" ? 1 : -1) + list.length) % list.length);
    } else if (e.key === "Enter" || (e.key === " " && !searchable)) {
      e.preventDefault();
      const option = list[active];
      if (option) onPick(option.value);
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
          }}
          placeholder={t("agents.task.search")}
          aria-label={t("agents.task.search")}
          aria-controls={id}
          className="mb-1 w-full rounded-md bg-neutral-100 px-2 py-1.5 text-sm outline-none dark:bg-neutral-800"
        />
      )}
      <div
        id={id}
        role="listbox"
        aria-label={label}
        aria-multiselectable={multiple}
        {...(searchable ? {} : { ...focusable, tabIndex: 0 })}
        className="max-h-72 overflow-y-auto outline-none"
      >
        {list.map((o, i) => {
          const selected = chosen.includes(o.value);
          return (
            <Fragment key={o.value}>
              {o.group && o.group !== list[i - 1]?.group && (
                <div role="presentation" className="px-2 pt-2 pb-1 text-xs font-medium text-neutral-500">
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
                onClick={() => onPick(o.value)}
                className={`flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 ${i === active ? "bg-neutral-100 dark:bg-neutral-800" : ""}`}
              >
                {o.icon}
                <span className="min-w-0 flex-1">
                  <span className="block truncate">{o.label}</span>
                  {o.hint && <span className="block text-xs text-neutral-500">{o.hint}</span>}
                </span>
                {selected && <Check size={14} className="shrink-0 text-blue-600 dark:text-blue-400" />}
              </div>
            </Fragment>
          );
        })}
        {!list.length && <div className="px-2 py-1.5 text-neutral-500">{t("agents.task.none")}</div>}
      </div>
    </div>
  );
}

export function Switch({ checked, onChange, label, disabled }: { checked: boolean; onChange: (checked: boolean) => void; label: string; disabled?: boolean }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={`flex items-center gap-3 rounded-md py-1 text-left outline-none focus-visible:ring-2 focus-visible:ring-neutral-400/60 text-sm`}
    >
      <span className={`relative h-5 w-9 shrink-0 rounded-full transition-colors ${checked ? "bg-blue-600" : "bg-neutral-300 dark:bg-neutral-600"}`}>
        <span className={`absolute top-0.5 left-0.5 size-4 rounded-full bg-white shadow transition-transform ${checked ? "translate-x-4" : ""}`} />
      </span>
      {label}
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
    <div className="flex items-center gap-3 rounded-lg bg-neutral-900 py-2 pr-2 pl-4 text-neutral-100 dark:bg-black" data-copy-line={label}>
      <code className={`min-w-0 flex-1 py-1 text-[13px] leading-relaxed ${prose ? "font-sans [overflow-wrap:anywhere] select-text" : "break-all"}`}>
        {text}
      </code>
      <button
        type="button"
        onClick={() => void copyText(text).then(setCopied)}
        className="inline-flex shrink-0 items-center gap-1.5 self-start rounded-md bg-white px-3 py-1.5 text-sm font-medium text-neutral-900 outline-none hover:bg-neutral-200 focus-visible:ring-2 focus-visible:ring-blue-400"
        aria-label={`${t("common.copy")}: ${label}`}
      >
        {copied ? <Check size={14} /> : <Copy size={14} />}
        {copied ? t("common.copied") : t("common.copy")}
      </button>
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
  options: { value: T; label: string; data?: string }[];
  value: T | undefined;
  onChange: (value: T) => void;
  label: string;
  disabled?: boolean;
  className?: string;
}) {
  return (
    <div className={`inline-flex rounded-lg bg-neutral-100 p-0.5 text-sm dark:bg-neutral-800 ${className}`} role="group" aria-label={label}>
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          disabled={disabled}
          aria-pressed={o.value === value}
          onClick={() => onChange(o.value)}
          data-list-item={o.data}
          className={`flex-1 rounded-md px-3 py-1 whitespace-nowrap outline-none focus-visible:ring-2 focus-visible:ring-neutral-400/60 ${
            o.value === value
              ? "bg-white font-medium shadow-xs dark:bg-neutral-600"
              : "text-neutral-500 enabled:hover:text-neutral-800 dark:enabled:hover:text-neutral-200"
          }`}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

const INLINE = /(`[^`\n]+`|\*\*[^*\n]+\*\*|https?:\/\/[^\s<>()"'`，。；）]+)/g;

/** What agents write, with its code, bold words and links drawn; anything else stays plain text. */
export function RichText({ text, className = "" }: { text: string; className?: string }) {
  return (
    <div className={`text-sm leading-relaxed [overflow-wrap:anywhere] ${className}`}>
      {text.split(/```[^\n]*\n([\s\S]*?)(?:```|$)/).map((block, i) =>
        i % 2 ? (
          <pre key={i} className="my-1.5 overflow-x-auto rounded-md bg-neutral-100 p-3 text-[13px] dark:bg-neutral-800">
            {block.trimEnd()}
          </pre>
        ) : (
          block.trim() && (
            <div key={i} className="whitespace-pre-wrap">
              {block
                .trim()
                .split(INLINE)
                .map((part, j) => {
                  if (!(j % 2)) return <Fragment key={j}>{part.replace(/^#{1,6} +/gm, "").replace(/^(\s*)[-*] +/gm, "$1• ")}</Fragment>;
                  if (part.startsWith("`"))
                    return (
                      <code key={j} className="rounded bg-neutral-100 px-1 py-0.5 text-[13px] dark:bg-neutral-800">
                        {part.slice(1, -1)}
                      </code>
                    );
                  if (part.startsWith("**")) return <strong key={j}>{part.slice(2, -2)}</strong>;
                  return (
                    <a
                      key={j}
                      href={part}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-blue-600 underline-offset-2 hover:underline dark:text-blue-400"
                    >
                      {part}
                    </a>
                  );
                })}
            </div>
          )
        ),
      )}
    </div>
  );
}
