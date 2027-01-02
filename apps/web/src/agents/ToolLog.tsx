import { Fragment, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowDown, Ban, CheckCircle2, ChevronRight, Circle, Clock, Loader2, Terminal, XCircle } from "lucide-react";
import { PLAN_TOOL_ID, t, type AgentChatTalkInfo, type AgentPlanStep, type AgentTaskInfo, type AgentToolUse } from "@nootion/shared";
import { api } from "../lib/api";
import { Badge } from "../ui/badge";
import { isAtWork, TaskProgress } from "./Board";
import { spacePath, useAgentSpace } from "./data";
import { Ago, clock, LastSign } from "./parts";
import { LazyScroll } from "./LazyScroll";
import { RichText } from "./RichText";

export { taskToolsForRound as toolsForRound } from "@nootion/shared";

/** Format duration in milliseconds cleanly with tabular numbers. */
export function formatToolDuration(ms: number | null | undefined): string {
  if (ms == null || ms < 0) return "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = ms / 1000;
  return sec < 60 ? `${sec.toFixed(sec < 10 ? 1 : 0)}s` : `${Math.floor(sec / 60)}m ${Math.round(sec % 60)}s`;
}

export type ToolOutcome = "ok" | "failed" | "timeout" | "interrupted" | "running";

export const toolOutcome = (use: AgentToolUse, taskActive = true): ToolOutcome => {
  if (use.status === "success" || (!use.status && use.ok === true)) return "ok";
  if (use.status === "timeout") return "timeout";
  if (use.status === "interrupted") return "interrupted";
  if (use.status === "error" || (!use.status && use.ok === false)) return "failed";
  return taskActive ? "running" : "interrupted";
};

const KNOWN_REASONS = new Set([
  "process_ended",
  "process_failed",
  "session_interrupted",
  "quota_exhausted",
  "handoff",
  "paused",
  "budget_exceeded",
  "timeout",
  "agent_offline",
  "task_stopped",
  "stale_repaired",
  "human_steer",
]);

const formatToolReason = (reason: string | null | undefined): string => {
  if (!reason) return "";
  return KNOWN_REASONS.has(reason) ? t(`agents.tools.reason.${reason}` as Parameters<typeof t>[0]) : reason;
};

const LONG_RUNNING_MS = 5 * 60 * 1000;

/**
 * The model's private reasoning stream stays out of the process list; only the public progress sentences (`said-*`)
 * show as thoughts. Covers records older than the Runner that stopped reporting raw reasoning.
 */
export function isInternalThought(use: Pick<AgentToolUse, "name" | "id">): boolean {
  return use.name === "Thinking" && !!use.id && (use.id.startsWith("think") || use.id.startsWith("grok-think"));
}

/**
 * Refined step checklist + progress summary + fixed-height scrollable tool activity log.
 * Follows DESIGN.md: flat neutral surfaces, single accent, fixed heights, zero CLS.
 */
export function ProgressSection({ task }: { task: AgentTaskInfo }) {
  const active = isAtWork(task);
  const currentIdx = active ? task.steps.findIndex((s) => !s.done) : -1;
  const steps = task.steps.map((step, index): AgentPlanStep => ({
    title: step.title,
    status: step.done ? "done" : index === currentIdx ? "running" : "pending",
  }));

  return (
    <div className="space-y-4" data-progress-section>
      {/* Aligned progress bar + step count + activity telemetry */}
      <div className="space-y-2">
        <div className="flex min-h-5 items-center gap-3">
          <div className="min-w-0 flex-1">
            <TaskProgress task={task} emptyLabel={t("agents.task.noProgress")} />
          </div>
        </div>
        <div className="flex min-h-5 flex-wrap items-center justify-between gap-x-4 gap-y-1 text-xs text-dim">
          <LastSign task={task} />
        </div>
      </div>

      {/* At work: all it does, as it does it. Afterwards each round has its own, in the list of rounds. */}
      {task.rounds?.length && !active
        ? steps.length > 0 && <StepList steps={steps} />
        : <ToolLog key={task.id} task={task} currentIdx={currentIdx} />}
    </div>
  );
}

/** The parts of the work: the one it is at stands out, those done step back, those to come are the quietest. */
export function StepList({ steps }: { steps: AgentPlanStep[] }) {
  return (
    <ol className="divide-y divide-line overflow-hidden rounded-xl border border-line bg-canvas" data-step-list>
      {steps.map((step, i) => {
        const [done, isCurrent] = [step.status === "done", step.status === "running"];
        return (
          <li
            key={`${i}-${step.title}`}
            data-step-item={done ? "done" : isCurrent ? "current" : "todo"}
            className={`text-xs transition-colors ${isCurrent ? "bg-fill" : ""}`}
          >
            <div className="flex min-h-7 items-start gap-2 px-3 py-1">
              <span className="mt-0.5 flex size-3.5 shrink-0 items-center justify-center">
                {done ? (
                  <CheckCircle2 size={14} className="text-good" aria-label={t("agents.tools.stepDone")} />
                ) : isCurrent ? (
                  <span className="relative flex size-3 items-center justify-center" aria-label={t("agents.tools.stepCurrent")}>
                    <span className="absolute inline-flex size-3 animate-ping rounded-full bg-accent/40 motion-reduce:hidden" />
                    <span className="relative inline-flex size-2 rounded-full bg-accent" />
                  </span>
                ) : (
                  <Circle size={13} className="text-dim/40" aria-label={t("agents.tools.stepTodo")} />
                )}
              </span>
              <span className="w-4 shrink-0 text-xs text-dim tabular-nums">{i + 1}.</span>
              <span
                className={`min-w-0 flex-1 [overflow-wrap:anywhere] ${
                  done ? "text-dim line-through decoration-dim/40" : isCurrent ? "font-medium text-ink" : "text-dim/70"
                }`}
              >
                {step.title}
              </span>
              {isCurrent && (
                <Badge variant="neutral" className="shrink-0 text-link">
                  {t("agents.tools.stepCurrent")}
                </Badge>
              )}
            </div>
          </li>
        );
      })}
    </ol>
  );
}

/**
 * Reads a saved checklist out of a Plan record.
 * @param output Plan text, one `[x]` or `[ ]` line per step.
 * @returns Steps in order, or an empty list when the text is not a checklist.
 */
export function stepsFromPlan(output: string | null | undefined): AgentPlanStep[] {
  if (!output) return [];
  const steps: AgentPlanStep[] = [];
  for (const line of output.split("\n")) {
    const match = /^\[(x| )\] (.+)$/.exec(line.trim());
    if (!match) continue;
    steps.push({ title: match[2]!, status: match[1] === "x" ? "done" : "pending" });
  }
  return steps;
}

/**
 * Tools and thoughts that happened after one collaboration message and before the next.
 * @param tools Task process records, oldest first.
 * @param start Inclusive ISO time of the message.
 * @param end Exclusive ISO time of the next message, if there is one.
 */
export function toolsInWindow(tools: AgentToolUse[], start: string, end?: string | null): AgentToolUse[] {
  const from = Date.parse(start);
  const to = end ? Date.parse(end) : Number.POSITIVE_INFINITY;
  if (!Number.isFinite(from)) return [];
  return tools.filter((use) => {
    const at = Date.parse(use.startedAt ?? use.at);
    return Number.isFinite(at) && at >= from && at < to;
  });
}

/**
 * Thoughts stand alone. Consecutive tool calls share one segment so thinking can sit
 * between tool bursts: 思考, then tools, then 思考, then tools.
 * @param tools Visible process items, already without the plan and private Grok thoughts.
 * @returns Segments in chronological order; a thinking item is always its own segment.
 */
export function groupProcessSegments(tools: AgentToolUse[]): { use: AgentToolUse; i: number }[][] {
  const segments: { use: AgentToolUse; i: number }[][] = [];
  tools.forEach((use, i) => {
    const last = segments.at(-1);
    if (use.name !== "Thinking" && use.name !== "Plan" && last && !["Thinking", "Plan"].includes(last[0]!.use.name) && last[0]!.use.agentId === use.agentId) last.push({ use, i });
    else segments.push([{ use, i }]);
  });
  return segments;
}

/**
 * One burst is a public thought plus the tools that follow it, until the next thought.
 * @param tools Visible process items, already without the plan and private thoughts.
 * @returns Bursts in chronological order.
 */
export function groupProcessBursts(tools: AgentToolUse[]): AgentToolUse[][] {
  const bursts: AgentToolUse[][] = [];
  for (const use of tools) {
    if (use.name === "Thinking" || bursts.length === 0) bursts.push([use]);
    else bursts[bursts.length - 1]!.push(use);
  }
  return bursts;
}

/**
 * Puts bursts onto steps in order. Extra bursts stay on the last step.
 * @param bursts Process bursts from {@link groupProcessBursts}.
 * @param stepCount How many execution steps there are.
 * @returns One burst list per step.
 */
export function burstsForSteps(bursts: AgentToolUse[][], stepCount: number): AgentToolUse[][][] {
  const buckets = Array.from({ length: Math.max(stepCount, 0) }, () => [] as AgentToolUse[][]);
  if (!stepCount) return buckets;
  bursts.forEach((burst, i) => {
    buckets[Math.min(i, stepCount - 1)]!.push(burst);
  });
  return buckets;
}

/**
 * Renders one task-log segment: a thought, a single tool, or a folded group of consecutive tools.
 * @param seg One segment from {@link groupProcessSegments}.
 * @param expanded Which group keys are open.
 * @param setExpanded Toggles a group open or closed.
 * @param renderItem Renders one thought or tool row.
 * @param active Whether the turn or task is still running.
 * @param scope Chat process log or task tool log.
 */
function renderProcessSegment(
  seg: { use: AgentToolUse; i: number }[],
  expanded: Record<string, boolean>,
  setExpanded: (update: (prev: Record<string, boolean>) => Record<string, boolean>) => void,
  renderItem: (use: AgentToolUse, i: number) => ReactNode,
  active: boolean,
  scope: "chat" | "task",
) {
  if (seg.length === 1 || seg[0]!.use.name === "Thinking") return seg.map(({ use, i }) => renderItem(use, i));
  const key = `g-${seg[0]!.use.id ?? seg[0]!.i}`;
  return (
    <ToolGroup
      key={key}
      scope={scope}
      items={seg}
      active={active}
      open={!!expanded[key]}
      onToggle={() => setExpanded((prev) => ({ ...prev, [key]: !prev[key] }))}
    >
      {seg.map(({ use, i }) => renderItem(use, i))}
    </ToolGroup>
  );
}

/**
 * Thinking stays outside as prose; a burst of tools folds into one expandable row.
 * @param seg One segment from {@link groupProcessSegments}.
 * @param expanded Which group keys are open.
 * @param setExpanded Toggles a group open or closed.
 * @param renderItem Renders one thought or tool row.
 * @param active Whether the turn or task is still running.
 * @param scope Chat process log or task tool log.
 */
function renderOpenSegment(
  seg: { use: AgentToolUse; i: number }[],
  expanded: Record<string, boolean>,
  setExpanded: (update: (prev: Record<string, boolean>) => Record<string, boolean>) => void,
  renderItem: (use: AgentToolUse, i: number) => ReactNode,
  active: boolean,
  scope: "chat" | "task",
) {
  if (seg[0]!.use.name === "Thinking") {
    return (
      <div
        key={`t-${seg[0]!.i}`}
        data-chat-thinking-outside={scope === "chat" ? "" : undefined}
        data-task-thinking-outside={scope === "task" ? "" : undefined}
      >
        {seg.map(({ use, i }) => renderItem(use, i))}
      </div>
    );
  }
  return renderProcessSegment(seg, expanded, setExpanded, renderItem, active, scope);
}

/**
 * Public thought as prose. Task lists carry a shortened copy, so a truncated thought is read in full.
 * @param use The thinking record.
 * @param active Whether the turn or task is still running.
 * @param scope Chat process log or task tool log.
 * @param taskId Task whose tool log holds the full thought.
 */
function ThinkingProse({ use, active, scope, taskId }: { use: AgentToolUse; active: boolean; scope: "chat" | "task"; taskId?: string }) {
  if (scope === "task" && use.truncated && use.id && taskId) {
    return <TaskThinkingProse use={use} active={active} taskId={taskId} />;
  }
  return <ThinkingProseBody use={use} active={active} scope={scope} prose={(use.output || use.what || "").trim()} />;
}

/**
 * Loads the whole task thought when the list only carried its shortened copy.
 * @param use The truncated thinking record.
 * @param active Whether the task is still running.
 * @param taskId Task whose tool log holds the full thought.
 */
function TaskThinkingProse({ use, active, taskId }: { use: AgentToolUse; active: boolean; taskId: string }) {
  const { spaceId } = useAgentSpace();
  const whole = useQuery({
    queryKey: ["agents", spaceId, "task-tool", taskId, use.id, use.status],
    queryFn: () => api<{ tools: AgentToolUse[] }>(spacePath(spaceId, `/tasks/${taskId}/tools?id=${encodeURIComponent(use.id!)}`)),
  });
  return <ThinkingProseBody use={use} active={active} scope="task" prose={(whole.data?.tools[0]?.output ?? use.output ?? use.what ?? "").trim()} />;
}

/**
 * Renders one public thought as prose outside the tool records.
 * @param use The thinking record.
 * @param active Whether the turn or task is still running.
 * @param scope Chat process log or task tool log.
 * @param prose The thought text to show.
 */
function ThinkingProseBody({
  use,
  active,
  scope,
  prose,
}: {
  use: AgentToolUse;
  active: boolean;
  scope: "chat" | "task";
  prose: string;
}) {
  if (!prose) return null;
  if (use.name === "Plan") return (
    <div data-task-plan className="min-w-0 text-xs text-dim">
      <div className="h-5 truncate font-medium">{use.id?.startsWith("steps-") ? t("agents.task.progress") : "CLI"} / {t("agents.tools.plans")}</div>
      <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{prose}</p>
    </div>
  );
  const outcome = toolOutcome(use, active);
  return (
    <div
      data-chat-process-item={scope === "chat" ? "Thinking" : undefined}
      data-chat-thinking-prose={scope === "chat" ? "" : undefined}
      data-chat-thinking-outside={scope === "chat" ? "" : undefined}
      data-task-thinking-prose={scope === "task" ? "" : undefined}
      data-thinking-prose=""
      className="flex items-start gap-2 text-sm leading-relaxed text-ink"
    >
      {outcome === "running" && <Loader2 size={14} className="mt-1 shrink-0 animate-spin text-accent motion-reduce:animate-none" aria-hidden />}
      <RichText text={prose} className="min-w-0 flex-1 text-sm leading-relaxed text-ink" />
    </div>
  );
}

/**
 * Task process: thinking outside, folded tool records, and the whole trace folds once the task stops.
 * @param task The task whose tools are shown.
 * @param defaultOpen Starts expanded (useful in tests).
 */
export function ToolLog({ task, defaultOpen, currentIdx = -1 }: { task: AgentTaskInfo; defaultOpen?: boolean; currentIdx?: number }) {
  const { spaceId } = useAgentSpace();
  const active = isAtWork(task);
  const [open, setOpen] = useState(defaultOpen ?? active);
  useEffect(() => setOpen(defaultOpen ?? active), [active, defaultOpen, task.id]);
  const query = useQuery({
    queryKey: ["agents", spaceId, "task-tools", task.id],
    queryFn: () => api<{ tools: AgentToolUse[] }>(spacePath(spaceId, `/tasks/${task.id}/tools`)),
    refetchInterval: active ? 5000 : false,
    enabled: open || active || (task.steps?.length ?? 0) > 0,
  });

  const rawTools = query.data?.tools ?? task.activity?.tools ?? [];
  const [filter, setFilter] = useState("all");
  // Show only the current assignee's latest run in Execution Process after a handoff; prior agents' runs live in Collaboration.
  const currentRunTools = (() => {
    const assigneeId = task.assigneeAgentId;
    if (!assigneeId || !rawTools.length) return rawTools;
    const hasAssignee = rawTools.some((u) => u.agentId === assigneeId);
    if (!hasAssignee) return rawTools;
    let start = rawTools.length;
    for (let i = rawTools.length - 1; i >= 0; i--) {
      const aid = rawTools[i]!.agentId;
      if (aid && aid !== assigneeId) break;
      start = i;
    }
    return rawTools.slice(start);
  })();
  const visible = currentRunTools.filter((u) => u.id !== PLAN_TOOL_ID && u.name !== "Plan" && !isInternalThought(u));
  const category = (u: AgentToolUse) => (u.name === "Thinking" ? "thinking" : "tools");
  const tools = filter === "all" ? visible : visible.filter((u) => category(u) === filter);
  const hasRunning = active && tools.some((u) => toolOutcome(u, active) === "running");
  const [nowMs, setNowMs] = useState(() => Date.now());
  const scrollRef = useRef<HTMLDivElement>(null);
  const pinnedRef = useRef(true);
  const prevLenRef = useRef(0);
  const [pinned, setPinned] = useState(true);
  const [unseen, setUnseen] = useState(0);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const last = tools.at(-1);
  const streamSig = `${tools.length}:${last?.output?.length ?? 0}:${last?.status ?? ""}`;

  // Single shared 1s ticker only while at least one tool is actively running.
  useEffect(() => {
    if (!hasRunning) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [hasRunning]);

  // Auto-scroll only when the user is already near the bottom; never yank away while reading history.
  useEffect(() => {
    const el = scrollRef.current;
    const prev = prevLenRef.current;
    prevLenRef.current = tools.length;
    if (!el || tools.length === 0) return;
    if (pinnedRef.current) {
      el.scrollTop = el.scrollHeight;
      setUnseen(0);
    } else if (prev > 0 && tools.length > prev) {
      setUnseen((n) => n + (tools.length - prev));
    }
  }, [streamSig, tools.length, open, filter]);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= 24;
    pinnedRef.current = atBottom;
    setPinned(atBottom);
    if (atBottom) setUnseen(0);
  };

  const jumpToBottom = () => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    pinnedRef.current = true;
    setPinned(true);
    setUnseen(0);
  };

  if (!active && !visible.length && !task.activity?.toolCalls && !(task.steps?.length) && !open) return null;

  const filters = [
    ["all", t("agents.activity.all")],
    ["thinking", t("agents.chat.thinking")],
    ["tools", t("agents.tools.title")],
  ] as const;
  const bursts = groupProcessBursts(tools);
  const stepPlan = (task.steps ?? []).map((step, i) => ({ title: step.title, status: (step.done ? "done" : i === currentIdx ? "running" : "pending") as AgentPlanStep["status"] }));
  const renderTaskItem = (use: AgentToolUse, i: number) => {
    const key = use.id ? `${use.id}-${i}` : `${use.at}-${i}`;
    if (use.name === "Plan" || use.name === "Thinking") return <ThinkingProse key={key} use={use} active={active} scope="task" taskId={task.id} />;
    const isOpen = !!expanded[key];
    const outcome = toolOutcome(use, active);
    const startedNum = Date.parse(use.startedAt ?? use.at);
    const elapsedMs = outcome === "running" && Number.isFinite(startedNum) ? Math.max(0, nowMs - startedNum) : null;
    const dur = formatToolDuration(outcome === "running" ? elapsedMs : (use.durationMs ?? use.ms));
    return (
      <ToolRow
        key={key}
        use={use}
        taskId={task.id}
        outcome={outcome}
        open={isOpen}
        duration={dur}
        longRunning={elapsedMs !== null && elapsedMs >= LONG_RUNNING_MS}
        onToggle={() => setExpanded((prev) => ({ ...prev, [key]: !prev[key] }))}
      />
    );
  };

  const renderBurst = (burst: AgentToolUse[]) =>
    groupProcessSegments(burst).map((seg) => {
      const { use, i } = seg[0]!;
      return (
        <div key={use.id ?? i} className="min-w-0">
          {use.agentName && <div className="h-5 truncate text-xs font-medium text-dim tabular-nums" title={use.agentName}>{use.agentName} {clock(use.at)}</div>}
          {renderOpenSegment(seg, expanded, setExpanded, renderTaskItem, active, "task")}
        </div>
      );
    });

  const latestProgress = !open && active ? [...tools].reverse().find((u) => u.name === "Thinking")?.output : undefined;
  const latest = !open && !active ? visible.at(-1) : undefined;
  return (
    <div className="space-y-2" data-tool-log>
      {latestProgress && (
        <p className="line-clamp-2 text-xs text-pretty text-dim [overflow-wrap:anywhere]" title={latestProgress} data-task-progress>
          {latestProgress}
        </p>
      )}
      {latest && (
        <div className="space-y-2" data-latest-interactions>
          {renderBurst([latest])}
        </div>
      )}

      {stepPlan.length > 0 && <StepList steps={stepPlan} />}

      {visible.length > 0 && (
        <>
          <button
            type="button"
            onClick={() => setOpen((v) => !v)}
            aria-expanded={open}
            className="flex h-8 w-full items-center gap-2 rounded-lg bg-fill px-2.5 text-left outline-none hover:bg-fill-hover focus-visible:ring-2 focus-visible:ring-accent"
          >
            <Terminal size={14} className="shrink-0 text-dim" aria-hidden />
            <h3 className="min-w-0 flex-1 truncate text-xs font-semibold text-dim">{t("agents.tools.process")}</h3>
            <ChevronRight size={16} className={`shrink-0 text-dim transition-transform ${open ? "rotate-90" : ""}`} aria-hidden />
          </button>

          {open && (
            <div className="flex h-64 flex-col overflow-hidden rounded-xl border border-line bg-canvas" data-tool-log-container>
              <div className="flex h-9 min-w-0 shrink-0 items-center gap-1 overflow-x-auto border-b border-line px-2">
                {filters.map(([value, label]) => {
                  const count = visible.filter((u) => category(u) === value).length;
                  if (!count && value !== "all" && value !== filter) return null;
                  return <button key={value} type="button" aria-pressed={filter === value} title={label}
                    className="h-7 shrink-0 whitespace-nowrap rounded-lg px-2 text-xs text-dim tabular-nums outline-none hover:bg-fill focus-visible:ring-2 focus-visible:ring-accent aria-pressed:bg-fill aria-pressed:text-ink"
                    onClick={() => { setFilter(value); setExpanded({}); }}>{label}{count ? ` ${count}` : ""}</button>;
                })}
              </div>
              {query.isError ? (
                <button type="button" className="h-9 text-xs text-bad" onClick={() => void query.refetch()}>{query.error.message} · {t("agents.chat.retry")}</button>
              ) : query.isPending && !visible.length ? (
                <div className="h-9 animate-pulse p-2 text-xs text-dim motion-reduce:animate-none">{t("common.loading")}</div>
              ) : tools.length === 0 ? (
                <div className="flex min-h-0 flex-1 items-center justify-center px-4 text-xs text-dim">{t("agents.tools.empty")}</div>
              ) : (
                <div ref={scrollRef} onScroll={handleScroll} className="ag-scroll min-h-0 flex-1 space-y-2 overflow-y-auto overscroll-contain p-2" data-live-tools>
                  {bursts.map((burst) => renderBurst(burst))}
                </div>
              )}

              {!pinned && tools.length > 0 && (
                <div className="flex h-9 shrink-0 items-center justify-end border-t border-line bg-card px-3">
                  <button
                    type="button"
                    onClick={jumpToBottom}
                    data-tools-scroll-bottom
                    className="inline-flex h-7 items-center gap-1.5 rounded-full bg-ink px-3 text-xs font-medium text-card transition-opacity outline-none hover:opacity-90 focus-visible:ring-2 focus-visible:ring-accent"
                  >
                    <ArrowDown size={13} aria-hidden />
                    <span>{t("agents.tools.scrollBottom")}</span>
                    {unseen > 0 && <span className="tabular-nums">+{unseen}</span>}
                  </button>
                </div>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}

/**
 * What an agent did on a task up to something it said, folded under it.
 * @param from When it spoke before that; left out, since the beginning.
 * @param eager Asked for at once, and nothing is shown where nothing was done; otherwise only once it is opened.
 */
export function MessageProcess({ taskId, agentId, from, to, eager }: { taskId: string; agentId: string; from?: string; to: string; eager?: boolean }) {
  const { spaceId } = useAgentSpace();
  const [open, setOpen] = useState(false);
  const query = useQuery({
    queryKey: ["agents", spaceId, "task-tools", taskId],
    queryFn: () => api<{ tools: AgentToolUse[] }>(spacePath(spaceId, `/tasks/${taskId}/tools`)),
    enabled: eager || open,
  });
  const tools = toolsInWindow(query.data?.tools ?? [], from ?? new Date(0).toISOString(), to).filter(
    (use) => (!use.agentId || use.agentId === agentId) && use.id !== PLAN_TOOL_ID && use.name !== "Plan" && !isInternalThought(use),
  );
  if (!open && !tools.length && (eager || query.data)) return null;
  return (
    <div className="min-w-0 space-y-1" data-message-process>
      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        className="flex h-7 items-center gap-1 rounded text-xs text-dim outline-none hover:text-ink focus-visible:ring-2 focus-visible:ring-accent"
      >
        <ChevronRight size={14} className={`shrink-0 transition-transform ${open ? "rotate-90" : ""}`} aria-hidden />
        {t("agents.tools.process")}
        {tools.length > 0 && <span className="tabular-nums">{tools.length}</span>}
      </button>
      {open &&
        (query.isError ? (
          <button type="button" className="h-8 text-xs text-bad" onClick={() => void query.refetch()}>
            {query.error.message} {t("agents.chat.retry")}
          </button>
        ) : query.isPending ? (
          <div className="h-8 animate-pulse text-xs text-dim motion-reduce:animate-none">{t("common.loading")}</div>
        ) : tools.length ? (
          <TaskToolSlice task={{ id: taskId }} tools={tools} round={to} active={false} />
        ) : (
          <p className="h-8 text-xs text-dim">{t("agents.tools.empty")}</p>
        ))}
    </div>
  );
}

/** When each thing an agent said on a task follows the one before, by its id. */
export function saidBefore(said: readonly { id: string; taskId: string | null; agentId: string | null; at: string }[]): Map<string, string> {
  const [before, last] = [new Map<string, string>(), new Map<string, string>()];
  for (const { id, taskId, agentId, at } of [...said].sort((a, b) => a.at.localeCompare(b.at))) {
    if (!taskId || !agentId) continue;
    const key = `${taskId}:${agentId}`;
    if (last.has(key)) before.set(id, last.get(key)!);
    last.set(key, at);
  }
  return before;
}

/** Public thoughts and tool calls for one execution round. */
export function TaskToolSlice({
  task,
  tools,
  round,
  active,
}: {
  task: Pick<AgentTaskInfo, "id">;
  tools: AgentToolUse[];
  round: number | string;
  active: boolean;
}) {
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [nowMs, setNowMs] = useState(() => Date.now());
  const visible = tools.filter((use) => use.id !== PLAN_TOOL_ID && use.name !== "Plan" && !isInternalThought(use));
  const hasRunning = active && visible.some((use) => toolOutcome(use, active) === "running");
  useEffect(() => {
    if (!hasRunning) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [hasRunning]);

  const renderItem = (use: AgentToolUse, i: number) => {
    const key = use.id ? `${use.id}-${i}` : `${use.at}-${i}`;
    if (use.name === "Thinking") return <ThinkingProse key={key} use={use} active={active} scope="task" taskId={task.id} />;
    const outcome = toolOutcome(use, active);
    const startedNum = Date.parse(use.startedAt ?? use.at);
    const elapsedMs = outcome === "running" && Number.isFinite(startedNum) ? Math.max(0, nowMs - startedNum) : null;
    return (
      <ToolRow
        key={key}
        use={use}
        taskId={task.id}
        outcome={outcome}
        open={!!expanded[key]}
        duration={formatToolDuration(outcome === "running" ? elapsedMs : (use.durationMs ?? use.ms))}
        longRunning={elapsedMs !== null && elapsedMs >= LONG_RUNNING_MS}
        onToggle={() => setExpanded((prev) => ({ ...prev, [key]: !prev[key] }))}
      />
    );
  };

  if (!visible.length) return null;
  return (
    <LazyScroll name={`task-tools:${task.id}:${round}`} total={visible.length} className="h-64 space-y-2 rounded-lg border border-line p-2">
      {(shown) => groupProcessBursts(visible.slice(0, shown)).map((burst) =>
        groupProcessSegments(burst).map((seg) => {
          const { use, i } = seg[0]!;
          return (
            <div key={use.id ?? i} className="min-w-0">
              {use.agentName && (
                <div className="h-5 truncate text-xs font-medium text-dim tabular-nums" title={use.agentName}>
                  {use.agentName} {clock(use.at)}
                </div>
              )}
              {renderOpenSegment(seg, expanded, setExpanded, renderItem, active, "task")}
            </div>
          );
        }),
      )}
    </LazyScroll>
  );
}

function ToolRow({
  use,
  taskId,
  outcome,
  open,
  duration,
  longRunning,
  onToggle,
}: {
  use: AgentToolUse;
  taskId: string;
  outcome: ToolOutcome;
  open: boolean;
  duration: string;
  longRunning: boolean;
  onToggle: () => void;
}) {
  const statusLabel =
    outcome === "ok"
      ? t("agents.tools.ok")
      : outcome === "failed"
        ? t("agents.tools.failed")
        : outcome === "timeout"
          ? t("agents.tools.timeout")
          : outcome === "interrupted"
            ? t("agents.tools.interrupted")
            : t("agents.tools.running");
  const statusVariant = outcome === "ok" ? "good" : outcome === "failed" ? "bad" : outcome === "timeout" || outcome === "interrupted" ? "warn" : "neutral";
  const statusIcon =
    outcome === "ok" ? (
      <CheckCircle2 size={14} className="shrink-0 text-good" aria-label={statusLabel} />
    ) : outcome === "failed" ? (
      <XCircle size={14} className="shrink-0 text-bad" aria-label={statusLabel} />
    ) : outcome === "timeout" ? (
      <Clock size={14} className="shrink-0 text-warn" aria-label={statusLabel} />
    ) : outcome === "interrupted" ? (
      <Ban size={14} className="shrink-0 text-warn" aria-label={statusLabel} />
    ) : (
      <Loader2 size={14} className="shrink-0 animate-spin text-accent motion-reduce:animate-none" aria-label={statusLabel} />
    );

  // Lists carry the end of a long answer only: all of it is read once its row is open.
  const { spaceId } = useAgentSpace();
  const whole = useQuery({
    queryKey: ["agents", spaceId, "task-tool", taskId, use.id, use.status],
    queryFn: () => api<{ tools: AgentToolUse[] }>(spacePath(spaceId, `/tasks/${taskId}/tools?id=${encodeURIComponent(use.id!)}`)),
    enabled: open && !!use.truncated && !!use.id,
  });
  const output = (whole.data?.tools[0]?.output ?? use.output)?.trim() ?? "";
  const reasonText = formatToolReason(use.statusReason);
  const exitCode = typeof use.exitCode === "number" ? use.exitCode : null;
  const emptyOutputLabel =
    outcome === "running"
      ? t("agents.tools.runningOutput")
      : use.outputState === "uncollected" || outcome === "interrupted"
        ? t("agents.tools.uncollectedOutput")
        : t("agents.tools.emptyOutput");

  return (
    <div className="min-w-0" data-tool-row={use.name} data-tool-status={outcome}>
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        className="flex h-6 w-full items-center gap-1.5 px-1 text-left text-xs transition-colors outline-none hover:bg-fill focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset"
      >
        <ChevronRight size={12} className={`shrink-0 text-dim transition-transform ${open ? "rotate-90" : ""}`} aria-hidden />
        {statusIcon}
        <span className="max-w-28 shrink-0 truncate font-mono font-medium text-ink @sm:max-w-48" title={use.name}>
          {use.name}
        </span>
        <span className="min-w-0 flex-1 truncate font-mono text-dim" title={use.what || use.input || use.name}>
          {use.what}
        </span>
        {exitCode !== null && exitCode !== 0 && (
          <span className="shrink-0 whitespace-nowrap font-mono text-bad tabular-nums">{t("agents.tools.exitCode", { code: exitCode })}</span>
        )}
        {duration && (
          <span
            className={`shrink-0 whitespace-nowrap tabular-nums ${
              outcome === "running" ? (longRunning ? "font-medium text-warn" : "text-accent") : "text-dim"
            }`}
          >
            {outcome === "running" ? t("agents.tools.elapsed", { duration }) : duration}
          </span>
        )}
        <Ago at={use.at} className="shrink-0 text-dim tabular-nums" />
      </button>

      {open && (
        <div className="space-y-2.5 border-t border-line bg-canvas px-3 py-3 text-xs" data-tool-detail>
          <div className="flex flex-wrap items-center gap-2 text-dim">
            <Badge variant={statusVariant}>{statusLabel}</Badge>
            {reasonText && <span className="text-ink">{reasonText}</span>}
            {exitCode !== null && (
              <span className={`font-mono tabular-nums ${exitCode === 0 ? "text-dim" : "text-bad"}`}>{t("agents.tools.exitCode", { code: exitCode })}</span>
            )}
            <span className="tabular-nums">{clock(use.at)}</span>
            {duration && (
              <span className={`tabular-nums ${outcome === "running" && longRunning ? "text-warn" : ""}`}>
                · {outcome === "running" ? t("agents.tools.elapsed", { duration }) : duration}
              </span>
            )}
          </div>

          <div className="space-y-1">
            <div className="font-medium text-dim">{t("agents.tools.input")}</div>
            {use.input || use.what ? (
              <pre className="ag-scroll max-h-32 overflow-auto rounded-lg bg-fill p-2.5 font-mono text-xs text-ink whitespace-pre-wrap [overflow-wrap:anywhere]">
                {use.input || use.what}
              </pre>
            ) : (
              <p className="text-dim">{t("agents.tools.noOutput")}</p>
            )}
          </div>

          <div className="space-y-1">
            <div className="font-medium text-dim">{t("agents.tools.output")}</div>
            {output ? (
              <pre
                className={`ag-scroll overflow-auto overscroll-contain rounded-lg bg-fill p-2.5 font-mono text-xs text-ink whitespace-pre-wrap [overflow-wrap:anywhere] ${use.truncated ? "h-48" : "max-h-48"}`}
                data-tool-output
              >
                {output}
              </pre>
            ) : (
              <p className="text-dim" data-tool-empty-output={use.outputState ?? outcome}>
                {emptyOutputLabel}
              </p>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/** Computes how far a chat scroller must scroll down so `targetBottom` clears a sticky bottom composer dock. */
export function scrollDeltaToClearBottom(
  targetBottom: number,
  scrollerBottom: number,
  stickyHeight: number,
  margin = 16,
): number {
  const visibleBottom = scrollerBottom - stickyHeight - margin;
  return targetBottom > visibleBottom ? Math.ceil(targetBottom - visibleBottom) : 0;
}

function scrollChildIntoView(container: HTMLElement | null, child: HTMLElement) {
  if (!container) return;
  const cRect = container.getBoundingClientRect();
  const rRect = child.getBoundingClientRect();
  if (rRect.height > cRect.height) {
    container.scrollTop += rRect.top - cRect.top;
  } else if (rRect.bottom > cRect.bottom) {
    container.scrollTop += rRect.bottom - cRect.bottom;
  } else if (rRect.top < cRect.top) {
    container.scrollTop -= cRect.top - rRect.top;
  }
}

function revealAboveStickyDock(target: HTMLElement | null) {
  if (!target) return;
  const scroller = target.closest<HTMLElement>("[data-chat-scroller]");
  if (!scroller) {
    target.scrollIntoView({ block: "nearest", behavior: "smooth" });
    return;
  }
  const dock = scroller.querySelector<HTMLElement>("[data-chat-composer-dock]");
  const stickyHeight = dock ? dock.getBoundingClientRect().height : 0;
  const delta = scrollDeltaToClearBottom(target.getBoundingClientRect().bottom, scroller.getBoundingClientRect().bottom, stickyHeight);
  if (delta > 0) scroller.scrollBy({ top: delta, behavior: "smooth" });
}

/**
 * What was discussed with other agents, each between the tools before and after it.
 * @param tools Process items in order.
 * @param talks Discussions of this turn.
 */
export function placeTalks(tools: AgentToolUse[], talks: AgentChatTalkInfo[]): ({ tools: AgentToolUse[] } | { talks: AgentChatTalkInfo[] })[] {
  const parts: ReturnType<typeof placeTalks> = [];
  let rest = tools;
  for (const talk of [...talks].sort((a, b) => a.first.createdAt.localeCompare(b.first.createdAt))) {
    const began = Date.parse(talk.first.createdAt);
    const next = rest.findIndex((use) => Date.parse(use.startedAt ?? use.at) > began);
    const before = next < 0 ? rest : rest.slice(0, next);
    rest = rest.slice(before.length);
    if (before.length) parts.push({ tools: before });
    const last = parts.at(-1);
    if (last && "talks" in last) last.talks.push(talk);
    else parts.push({ talks: [talk] });
  }
  if (rest.length) parts.push({ tools: rest });
  return parts;
}

/**
 * How an answer comes, or came, about, in a line: for how long, and what it does now. Its plan, where the agent made one,
 * is under it while it works; its thoughts and tools are for who opens it.
 */
export function ChatProcessLog({
  tools: all,
  active,
  since,
  claimed = true,
  queuedBehind = false,
  updated,
  heartbeat,
  defaultOpen,
  talks = [],
  renderTalks,
}: {
  tools: AgentToolUse[];
  active: boolean;
  /** Discussions with other agents: where they took place among the tools, or under the line while that is closed. */
  talks?: AgentChatTalkInfo[];
  renderTalks?: (talks: AgentChatTalkInfo[]) => ReactNode;
  /** When it was asked. */
  since?: string;
  claimed?: boolean;
  /** The agent is answering another conversation or task, so this turn is waiting in line. */
  queuedBehind?: boolean;
  updated?: string;
  /** Last liveness ping, including hidden thinking. A fresh heartbeat is not a stall. */
  heartbeat?: string;
  /** Starts expanded (useful in tests). */
  defaultOpen?: boolean;
}) {
  const steps = all.find((u) => u.id === PLAN_TOOL_ID)?.steps ?? [];
  const tools = all.filter((u) => u.id !== PLAN_TOOL_ID && !isInternalThought(u));
  // While it works, thinking and tools stay in view one after another; once the reply is out, all of it folds away.
  const [open, setOpen] = useState(defaultOpen ?? active);
  useEffect(() => setOpen(defaultOpen ?? active), [active, defaultOpen]);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const rootRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!active) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [active]);

  const follow = useRef(true);
  const justOpened = useRef(false);
  const reveal = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const row = reveal.current;
    if (justOpened.current && open) {
      justOpened.current = false;
      if (el) el.scrollTop = el.scrollHeight;
      revealAboveStickyDock(rootRef.current);
      return;
    }
    if (row) {
      reveal.current = null;
      scrollChildIntoView(el, row);
      revealAboveStickyDock(rootRef.current);
      return;
    }
    if (active && open && el && follow.current) el.scrollTop = el.scrollHeight;
  }, [active, open, tools.length, expanded]);

  if (!all.length && !active) return null;

  const firstStart = Date.parse(since ?? all[0]?.startedAt ?? all[0]?.at ?? "");
  const lastEnd = active
    ? nowMs
    : Math.max(
        ...all.map((u) => {
          const end = Date.parse(u.finishedAt ?? u.at);
          const start = Date.parse(u.startedAt ?? u.at);
          return Number.isFinite(end) ? end : Number.isFinite(start) ? start + (u.durationMs ?? u.ms ?? 0) : 0;
        }),
      );
  const totalMs = Number.isFinite(firstStart) && lastEnd >= firstStart ? lastEnd - firstStart : null;
  const totalDur = formatToolDuration(totalMs);
  const progressIdle = Math.max(0, nowMs - Date.parse(updated ?? since ?? ""));
  const beatMs = heartbeat ? Date.parse(heartbeat) : NaN;
  const beatIdle = Number.isFinite(beatMs) ? Math.max(0, nowMs - beatMs) : progressIdle;
  const idle = Math.min(progressIdle, beatIdle);
  const stale = active && idle >= 300_000;
  const label = active && !claimed
    ? t(queuedBehind ? "agents.chat.queuedBehind" : "agents.chat.unconfirmed", { duration: totalDur })
    : t(active ? "agents.chat.working" : "agents.chat.worked", { duration: totalDur });
  const latest = open ? undefined : tools.at(-1);
  const progress = !open && active
    ? [...tools].reverse().find((u) => u.name === "Thinking")?.output
    : latest?.id?.startsWith("said-") ? latest.output : undefined;
  const now = progress ? undefined : latest;
  const doingLabel = now ? (now.name === "Thinking" ? t("agents.chat.thinking") : now.name) : "";
  const doingDetail = now?.what ?? "";
  const doingTitle = [doingLabel, doingDetail].filter(Boolean).join(" ");
  const thinkingCount = tools.filter((u) => u.name === "Thinking").length;
  const toolCount = tools.length - thinkingCount;
  const doneCounts = !active
    ? [
        thinkingCount > 0 ? t("agents.chat.thinkingCount", { count: thinkingCount }) : "",
        toolCount > 0 ? t("agents.tools.count", { count: toolCount }) : "",
      ].filter(Boolean)
    : [];

  const renderItem = (use: AgentToolUse, i: number) => {
        const key = use.id ? `${use.id}-${i}` : `${use.at}-${i}`;
        if (use.name === "Thinking") return <ThinkingProse key={key} use={use} active={active} scope="chat" />;
        const outcome = toolOutcome(use, active);
        const isOpen = !!expanded[key];
        const startedNum = Date.parse(use.startedAt ?? use.at);
        const elapsedMs = outcome === "running" && Number.isFinite(startedNum) ? Math.max(0, nowMs - startedNum) : null;
        const dur = formatToolDuration(outcome === "running" ? elapsedMs : (use.durationMs ?? use.ms));
        const exitCode = typeof use.exitCode === "number" ? use.exitCode : null;
        const icon =
          outcome === "running" ? (
            <Loader2 size={14} className="shrink-0 animate-spin text-accent motion-reduce:animate-none" aria-hidden />
          ) : outcome === "ok" ? (
            <CheckCircle2 size={14} className="shrink-0 text-good" aria-hidden />
          ) : outcome === "failed" ? (
            <XCircle size={14} className="shrink-0 text-bad" aria-hidden />
          ) : outcome === "timeout" ? (
            <Clock size={14} className="shrink-0 text-warn" aria-hidden />
          ) : (
            <Ban size={14} className="shrink-0 text-warn" aria-hidden />
          );

        return (
          <div key={key} className="min-w-0" data-chat-process-item={use.name}>
            <button
              type="button"
              onClick={(event) => {
                const row = event.currentTarget.parentElement;
                setExpanded((prev) => ({ ...prev, [key]: !prev[key] }));
                if (!isOpen) reveal.current = row;
              }}
              aria-expanded={isOpen}
              className="flex h-7 w-full items-center gap-2 px-1 text-left text-xs transition-colors outline-none hover:bg-fill focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset"
            >
              <ChevronRight size={13} className={`shrink-0 text-dim transition-transform ${isOpen ? "rotate-90" : ""}`} aria-hidden />
              {icon}
              <span className="max-w-28 shrink-0 truncate font-mono font-medium text-ink @sm:max-w-48" title={use.name}>
          {use.name}
        </span>
              <span className="min-w-0 flex-1 truncate font-mono text-dim" title={use.what || use.input || use.name}>
                {use.what}
              </span>
              {exitCode !== null && exitCode !== 0 && (
                <span className="shrink-0 whitespace-nowrap font-mono text-bad tabular-nums">{t("agents.tools.exitCode", { code: exitCode })}</span>
              )}
              {dur && <span className={`shrink-0 whitespace-nowrap tabular-nums ${outcome === "running" ? "text-accent" : "text-dim"}`}>{dur}</span>}
            </button>
            {isOpen && (
              <div className="space-y-2 border-t border-line bg-canvas px-3 py-2.5 text-xs">
                {(use.input || use.what) && (
                  <div className="space-y-1">
                    <div className="font-medium text-dim">{t("agents.tools.input")}</div>
                    <pre className="ag-scroll max-h-28 overflow-auto rounded-lg bg-fill p-2 font-mono text-xs text-ink whitespace-pre-wrap [overflow-wrap:anywhere]">
                      {use.input || use.what}
                    </pre>
                  </div>
                )}
                {use.output && (
                  <div className="space-y-1">
                    <div className="font-medium text-dim">{t("agents.tools.output")}</div>
                    <pre className="ag-scroll max-h-40 overflow-auto rounded-lg bg-fill p-2 font-mono text-xs text-ink whitespace-pre-wrap [overflow-wrap:anywhere]">
                      {use.output}
                    </pre>
                  </div>
                )}
              </div>
            )}
          </div>
        );
  };
  const renderBurst = (burst: AgentToolUse[]) =>
    groupProcessSegments(burst).map((seg) => renderOpenSegment(seg, expanded, setExpanded, renderItem, active, "chat"));
  const list = (
    <div
      ref={scrollRef}
      className="ag-scroll max-h-[min(24rem,40dvh)] space-y-2 overflow-y-auto overscroll-contain"
      onScroll={(event) => {
        const el = event.currentTarget;
        follow.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 24;
      }}
      data-chat-process-list
    >
      {placeTalks(tools, renderTalks ? talks : []).map((part) =>
        "talks" in part ? (
          <Fragment key={`talk-${part.talks[0]!.threadId}-${part.talks[0]!.first.id}`}>{renderTalks?.(part.talks)}</Fragment>
        ) : (
          groupProcessBursts(part.tools).map((burst) => renderBurst(burst))
        ),
      )}
    </div>
  );

  return (
    <div ref={rootRef} className="space-y-2" data-chat-process>
      <button
        type="button"
        onClick={() => {
          follow.current = true;
          if (!open) justOpened.current = true;
          setOpen((v) => !v);
        }}
        aria-expanded={open}
        disabled={!tools.length}
        className="-mx-1.5 flex h-7 max-w-full items-center gap-2 rounded-lg px-1.5 text-xs text-dim transition-colors outline-none enabled:hover:bg-fill enabled:hover:text-ink focus-visible:ring-2 focus-visible:ring-accent"
      >
        {active && claimed && !stale ? (
          <Loader2 size={14} className="shrink-0 animate-spin text-accent motion-reduce:animate-none" aria-hidden />
        ) : (
          <Clock size={14} className="shrink-0" aria-hidden />
        )}
        <span className={`min-w-0 truncate tabular-nums ${stale ? "text-warn" : ""}`} title={label} data-chat-stale={stale || undefined}>
          {label}
          {active && Number.isFinite(idle) && stale && "  " + t("agents.chat.silent", { duration: formatToolDuration(idle) })}
        </span>
        {steps.length > 0 && (
          <span className="shrink-0 whitespace-nowrap tabular-nums" data-chat-steps>
            {t("agents.steps", { done: steps.filter((s) => s.status === "done").length, total: steps.length })}
          </span>
        )}
        {doingLabel && (
          <span className="flex min-w-0 items-center gap-1.5 truncate" title={doingTitle} data-chat-doing>
            <span className="shrink-0 font-medium text-ink">{doingLabel}</span>
            {doingDetail && <span className="min-w-0 truncate">{doingDetail}</span>}
          </span>
        )}
        {doneCounts.length > 0 && (
          <span className="flex min-w-0 items-center gap-2 truncate" title={doneCounts.join(" ")} data-chat-summary-counts>
            {doneCounts.map((part) => (
              <span key={part} className="shrink-0 whitespace-nowrap tabular-nums">
                {part}
              </span>
            ))}
          </span>
        )}
        {tools.length > 0 && <ChevronRight size={14} className={`shrink-0 transition-transform ${open ? "rotate-90" : ""}`} aria-hidden />}
      </button>
      {progress && !open && (
        <div className="line-clamp-2 text-xs text-pretty text-dim [overflow-wrap:anywhere]" title={progress} data-chat-progress>
          <RichText text={progress} className="text-xs leading-relaxed text-dim" />
        </div>
      )}
      {open && tools.length > 0 ? list : talks.length > 0 && renderTalks?.(talks)}
      {steps.length > 0 && (active || open) && <StepList steps={steps} />}
    </div>
  );
}

/** The answer without what was already said along the way: some CLIs send every aside again in the answer. */
export function withoutAsides(body: string, activity: AgentToolUse[] | null | undefined): string {
  const asides = (activity ?? []).filter((u) => u.id?.startsWith("said-")).map((u) => (u.output ?? "").trim()).filter(Boolean);
  if (!asides.length) return body;
  const checklist = /^(?:[ \t]*[-*] \[[ xX]\] [^\n]*(?:\n|$))+/;
  let rest = body;
  let stripped = false;
  for (;;) {
    rest = rest.trimStart();
    const aside = asides.find((text) => rest.startsWith(text));
    if (aside) {
      rest = rest.slice(aside.length);
      stripped = true;
      continue;
    }
    // Checklists sit between progress sentences. They belong to the process, not the conclusion.
    const block = checklist.exec(rest)?.[0];
    const after = block ? rest.slice(block.length).trimStart() : "";
    if (block && (stripped || asides.some((text) => after.startsWith(text)))) {
      rest = rest.slice(block.length);
      stripped = true;
      continue;
    }
    break;
  }
  // If an unrecorded waiting sentence broke the prefix chain, strip any remaining standalone asides that still have reply text after them.
  for (const text of asides) {
    let idx = rest.indexOf(text);
    while (idx !== -1) {
      const beforeOk = idx === 0 || rest[idx - 1] === "\n";
      const end = idx + text.length;
      const afterText = rest.slice(end);
      const afterOk = afterText.startsWith("\n") && afterText.trim().length > 0;
      if (beforeOk && afterOk) {
        const candidate = `${rest.slice(0, idx)}${afterText.replace(/^\n+/, "")}`;
        if (candidate.trim()) {
          rest = candidate;
          stripped = true;
          idx = rest.indexOf(text);
          continue;
        }
      }
      idx = rest.indexOf(text, end);
    }
  }
  return stripped && rest.trim() ? rest.trimStart() : body;
}

/**
 * Consecutive tool calls as one thin row: how many, and which names. Open it for the individual rows.
 */
function ToolGroup({
  items,
  active,
  open,
  onToggle,
  scope = "chat",
  children,
}: {
  items: { use: AgentToolUse }[];
  active: boolean;
  open: boolean;
  onToggle: () => void;
  scope?: "chat" | "task";
  children: ReactNode;
}) {
  const outcomes = items.map(({ use }) => toolOutcome(use, active));
  const running = outcomes.includes("running");
  const failed = outcomes.some((o) => o === "failed" || o === "timeout");
  const names = [...new Set(items.map(({ use }) => use.name))].join(", ");
  return (
    <div className="min-w-0" data-tool-group="" data-chat-tool-group={scope === "chat" ? "" : undefined}>
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        className="flex h-6 w-full items-center gap-1.5 px-1 text-left text-xs transition-colors outline-none hover:bg-fill focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset"
      >
        <ChevronRight size={12} className={`shrink-0 text-dim transition-transform ${open ? "rotate-90" : ""}`} aria-hidden />
        {running ? (
          <Loader2 size={12} className="shrink-0 animate-spin text-accent motion-reduce:animate-none" aria-hidden />
        ) : failed ? (
          <XCircle size={12} className="shrink-0 text-bad" aria-hidden />
        ) : (
          <CheckCircle2 size={12} className="shrink-0 text-good" aria-hidden />
        )}
        <span className="shrink-0 whitespace-nowrap tabular-nums text-ink">{t("agents.tools.count", { count: items.length })}</span>
        <span className="min-w-0 flex-1 truncate font-mono text-dim" title={names}>
          {names}
        </span>
      </button>
      {open && <div className="min-w-0 pl-3">{children}</div>}
    </div>
  );
}
