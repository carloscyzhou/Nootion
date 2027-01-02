import { ProjectPeople } from "./ProjectPeople";
import { usageText } from "./Usage";
import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { CheckCheck, ChevronRight, Clock, CornerUpLeft, X } from "lucide-react";
import {
  AGENT_TASK_STATUSES,
  intlLocale,
  isMessageKey,
  t,
  visibleChoiceBody,
  type AgentEventInfo,
  type AgentFile,
  type AgentMessageInfo,
  type AgentTalkInfo,
  type AgentTaskStatus,
  type AgentToolUse,
} from "@nootion/shared";
import { Avatar } from "../components/Avatar";
import { ErrorText } from "../components/ui";
import { api } from "../lib/api";
import { useUserDirectory } from "../lib/queries";
import { blockedText, holdersOf, isReviewing, isRounds, mayChange, progressText, spacePath, testText, useAgentAction, useAgentSpace } from "./data";
import { FileList, useDraft } from "./Files";
import { AgentMark, Ago, Button, cardClass, Clamp, clock, CopyMarkdownButton, IconButton, Segments, StatusText } from "./parts";
import { mentionedAgents, useMentions } from "./Mentions";
import { useInstalledSkills } from "./skillsQuery";
import { ComposerErrorBar, MessageBox, SendButton } from "./MessageBox";
import { RichText } from "./RichText";
import { MessageProcess, saidBefore } from "./ToolLog";
import { SkeletonBar } from "../components/Skeleton";
import { Badge } from "../ui/badge";

const text = (value: unknown): string => (typeof value === "string" ? value : "");

/** Shown by the events already: the copy written for the agents is left out. */
const isEcho = (m: AgentMessageInfo) =>
  (m.fromType === "system" && m.kind !== "question") ||
  ["system", "review_request", "review_result"].includes(m.kind) ||
  m.body?.startsWith("🤝 **Handoff requested**");

/** Stopped by the plan, or going on because it is there again: near its end that may go back and forth. */
const isQuotaStep = ({ eventType, payload: p }: AgentEventInfo) =>
  (eventType === "task_blocked" && (p.waitsFor === "quota" || /^(Signed out|Quota exhausted):/i.test(text(p.reason)))) ||
  (eventType === "task_unblocked" && p.by === "itself" && /^The plan of .* is there again$/.test(text(p.note)));

/** Why each stop of a task was, also for the word that it goes on; the plan of an agent is one reason, whatever is said of it. */
function stopReasons(latestFirst: Item[]): Map<string, string> {
  const [why, last] = [new Map<string, string>(), new Map<string, string>()];
  for (const { event: e } of [...latestFirst].reverse()) {
    if (!e?.taskId || (e.eventType !== "task_blocked" && e.eventType !== "task_unblocked")) continue;
    // How often it was tried is told at its end.
    if (e.eventType === "task_blocked") last.set(e.taskId, isQuotaStep(e) ? "stop:quota" : `stop:${text(e.payload.reason).replace(/\s*\(\d+x\s*—[^)]*\)\s*$/, "")}`);
    why.set(e.id, last.get(e.taskId) ?? (isQuotaStep(e) ? "stop:quota" : `stop:${e.id}`));
  }
  return why;
}

/** What a runner says as it starts a task, with the model it does so with. */
const startedWith = ({ eventType, payload: p }: AgentEventInfo): string | null => {
  const m = eventType === "task_progress" ? /^(?:已开始|Started)(?: · (.*))?$/.exec(progressText(text(p.progressNote)).trim()) : null;
  return m ? (m[1] ?? "") : null;
};

const SYSTEM = new Set<AgentEventInfo["eventType"]>([
  "registered",
  "heartbeat_timeout",
  "token_created",
  "agent_added",
  "task_activity",
  "question_acked",
  "question_resumed",
  "question_reminded",
  "runner_account_synced",
  "quota_low",
  "quota_exhausted",
  "quota_recovered",
  "duty_changed",
  "tuning_changed",
  "settings_updated",
  "project_updated",
  "schedule_deferred",
]);
/** What only keeps things running, or changes nothing one waits for: folded away under one line. */
const isSystem = (e: AgentEventInfo) =>
  SYSTEM.has(e.eventType) || (e.eventType === "task_status_changed" && !("assignedName" in e.payload) && (!e.payload.newStatus || e.payload.newStatus === e.payload.previousStatus));

/** What the tools were that a command line used, the last ones. */
const toolsOf = ({ payload }: AgentEventInfo): string[] =>
  Array.isArray(payload.tools) ? (payload.tools as Partial<AgentToolUse>[]).map((u) => [u?.name, u?.what].filter(Boolean).join(": ")) : [];

type Tuning = Partial<Record<"model" | "effort" | "tasksAtOnce", unknown>> & { presets?: Partial<Record<string, { model: string; effort: string }>> };
/** What was set before and since: "claude-opus-5-6 high → claude-sonnet-5-6 medium". */
function tuningChange(before: unknown, after: unknown): string {
  const say = (x: Tuning) => [
    [x.model, x.effort].filter(Boolean).join(" ") || t("agents.model.default"),
    ...Object.entries(x.presets ?? {}).map(([size, p]) => `${size}: ${[p?.model, p?.effort].filter(Boolean).join(" ") || "–"}`),
    `×${Number(x.tasksAtOnce) || 1}`,
  ];
  const [from, to] = [say((before ?? {}) as Tuning), say((after ?? {}) as Tuning)];
  // Only the parts that aren't the same.
  const [gone, come] = [from.filter((x) => !to.includes(x)), to.filter((x) => !from.includes(x))];
  return `${gone.join(", ") || "–"} → ${come.join(", ") || "–"}`;
}

type Sentence = { who: string | null; what: string; more: string };

/** An event as a sentence: who, what they did, and what they wrote with it. */
export function sentence(e: AgentEventInfo, nameOf: (agentId: string) => string = () => ""): Sentence | null {
  const p = e.payload;
  const agent = e.agentName ?? text(p.name);
  const who = e.actorUserName ?? (agent || t("agents.someone"));
  /** The agent that changed another's profile, when no person did. */
  const by = e.actorUserName ?? (text(p.by) || who);
  const plain = (
    key: Exclude<
      AgentEventInfo["eventType"],
      | "task_reviewed"
      | "task_progress"
      | "task_activity"
      | "task_status_changed"
      | "agent_paused"
      | "agent_resumed"
      | "agent_added"
      | "agent_removed"
      | "role_changed"
      | "duty_changed"
      | "tuning_changed"
      | "task_budget_changed"
      | "project_created"
      | "project_updated"
      | "project_deleted"
      | "project_member_added"
      | "project_member_removed"
      | "question_asked"
      | "question_answered"
      | "question_reminded"
      | "question_escalated"
      | "quota_recovered"
      | "task_invited"
      | "invitation_accepted"
      | "invitation_declined"
      | "runner_account_synced"
      | "runner_account_paused"
      | "runner_account_resumed"
      | "runner_account_deleted"
    >,
    more = "",
    subject = who,
  ) => ({
    who: subject,
    what: t(`agents.event.${key}`),
    more,
  });
  switch (e.eventType) {
    case "message_sent":
      return null;
    case "registered":
    case "heartbeat_timeout":
    case "token_created":
    case "token_revoked":
    case "budget_exceeded":
    case "circuit_breaker":
      return plain(e.eventType, "", agent || who);
    case "agent_paused":
    case "agent_resumed":
    case "agent_added":
    case "agent_removed":
      return { who, what: t(`agents.event.${e.eventType}`, { name: agent }), more: "" };
    case "project_created":
    case "project_updated":
    case "project_deleted":
      return { who, what: t(`agents.event.${e.eventType}`, { name: text(p.project) }), more: "" };
    case "project_member_added":
    case "project_member_removed":
      return { who, what: t(`agents.event.${e.eventType}`, { name: agent, project: text(p.project) }), more: "" };
    // Of before, when agents had roles.
    case "role_changed":
      return null;
    case "duty_changed":
      return { who: by, what: t("agents.event.duty_changed", { name: agent }), more: text(p.duty) };
    case "tuning_changed":
      return { who: by, what: t("agents.event.tuning_changed", { name: agent }), more: tuningChange(p.before, p.after) };
    case "task_budget_changed": {
      const limit = (n: unknown) => (typeof n === "number" ? n.toLocaleString("en") : t("agents.task.budget.none"));
      return { who, what: t("agents.event.task_budget_changed"), more: `${limit(p.before)} → ${limit(p.after)}` };
    }
    case "task_reviewed":
      if (p.auto) return { who: null, what: t("agents.event.task_auto_done"), more: "" };
      return { who, what: t(p.verdict === "approve" ? "agents.event.task_accepted" : "agents.event.task_sent_back"), more: text(p.comment) };
    case "task_status_changed": {
      if ("assignedName" in p) return { who, what: t("agents.event.task_updated"), more: text(p.assignedName) || t("agents.task.unassigned") };
      const status = AGENT_TASK_STATUSES.find((s) => s === p.newStatus) as AgentTaskStatus | undefined;
      return status && p.newStatus !== p.previousStatus
        ? { who, what: t("agents.event.task_status_changed", { status: t(`agents.status.${status}`) }), more: "" }
        : { who, what: t("agents.event.task_updated"), more: [text(p.title), text(p.reason), text(p.acceptanceCriteria)].filter(Boolean).join(" · ") };
    }
    // What it says is the event: no word about its having been said.
    case "task_progress": {
      const start = startedWith(e);
      if (start !== null) return { who, what: t("agents.event.task_started"), more: start };
      const note = progressText(text(p.progressNote));
      return note || typeof p.percent === "number" ? { who, what: typeof p.percent === "number" ? `${p.percent}%` : "", more: note } : null;
    }
    case "task_activity": {
      const files = typeof p.filesChanged === "number" ? p.filesChanged : null;
      const did = [t("agents.activity.tools", { count: Number(p.toolCalls) || 0 }), files !== null && t("agents.activity.files", { count: files })];
      return { who, what: did.filter(Boolean).join(" · "), more: toolsOf(e).at(-1)?.slice(0, 48) ?? "" };
    }
    case "task_submitted":
      return plain(e.eventType, testText(text(p.testResult)));
    case "task_blocked": {
      const reason = blockedText(text(p.reason));
      // The full question card is rendered right alongside this event; avoid dumping a duplicate wall of text.
      const redundant = p.waitsFor === "answer" || /^(等待答复|Waiting for answer)[：:]/i.test(reason);
      return plain(e.eventType, redundant ? "" : reason);
    }
    case "task_unblocked": {
      const note = text(p.note);
      // The answer itself is a message of its own, right beside this.
      if (p.by === "itself" && note.startsWith("Answered: ")) return plain(e.eventType);
      return plain(e.eventType, isQuotaStep(e) ? t("agents.quota.recovered") : note);
    }
    // What went with it: nothing begins anew.
    case "task_handoff_requested": {
      const [from, to] = [nameOf(text(p.fromAgentId)), nameOf(text(p.toAgentId))];
      const kept = typeof p.number === "number" && t("agents.handoff.kept", { percent: `${Number(p.percent) || 0}%`, tokens: usageText(Number(p.tokensUsed) || 0) });
      const more = [p.why === "quota" && t("agents.handoff.why.quota"), kept, text(p.handoffNote)].filter(Boolean).join(" · ");
      return from && to ? { who, what: t("agents.event.task_handed_on", { from, to }), more } : plain(e.eventType, more);
    }
    case "task_handoff_accepted":
      return plain(e.eventType, typeof p.percent === "number" ? `${p.percent}%` : "");
    case "chat_handoff": {
      const from = text(p.fromName) || nameOf(text(p.fromAgentId));
      const to = text(p.toName) || nameOf(text(p.toAgentId));
      const more = [p.mode === "auto" && t("agents.chat.autoBackup"), text(p.reason)].filter(Boolean).join(" · ");
      return from && to ? { who, what: t("agents.event.chat_handoff", { from, to }), more } : plain(e.eventType, more);
    }
    // The question itself tells it.
    case "question_asked":
    case "question_answered":
      return null;
    case "question_reminded":
      return { who: t("agents.someone"), what: t("agents.event.question_reminded", { name: text(p.to) }), more: "" };
    case "question_escalated":
      return { who, what: p.to ? t("agents.event.question_passed", { name: text(p.to) }) : t("agents.event.question_to_people"), more: "" };
    case "question_defaulted":
      return plain(e.eventType, text(p.action));
    case "quota_low":
    case "quota_exhausted": {
      const key = p.state === "signed_out" ? "quota_signed_out" : p.inferred ? "quota_maybe" : e.eventType;
      const back = text(p.resetsAt);
      return { who, what: t(`agents.event.${key}`), more: back && t("agents.quota.until", { time: clock(back) }) };
    }
    case "quota_recovered":
      return { who, what: t("agents.quota.recovered"), more: "" };
    case "task_invited":
      return { who, what: t("agents.event.task_invited", { name: text(p.invited), owner: text(p.owner) }), more: "" };
    case "invitation_accepted":
    case "invitation_declined":
      return { who, what: t(`agents.event.${e.eventType}`, { name: text(p.invited) }), more: "" };
    case "runner_account_synced":
    case "runner_account_paused":
    case "runner_account_resumed":
    case "runner_account_deleted":
      return { who, what: t(`agents.event.${e.eventType}`, { name: text(p.label) }), more: "" };
    case "schedule_created":
    case "schedule_updated":
    case "schedule_paused":
    case "schedule_resumed":
    case "schedule_cancelled":
    case "schedule_deleted":
    case "schedule_triggered":
    case "schedule_deferred":
    case "schedule_failed":
      return plain(e.eventType, [text(p.title), text(p.error || p.reason)].filter(Boolean).join(" · "));
    case "rules_updated":
    case "rules_restored":
      return plain(e.eventType, [text(p.project), p.version ? `v${p.version}` : "", text(p.reason)].filter(Boolean).join(" · "));
    default:
      // A page left open meets events of a newer server.
      return isMessageKey(`agents.event.${e.eventType}`) ? plain(e.eventType) : null;
  }
}

/** "8 s", "3 min": how long something took. */
const took = (ms: number) => {
  const sec = Math.max(1, Math.round(ms / 1000));
  const [value, unit] = sec < 100 ? [sec, "second"] : sec < 5400 ? [Math.round(sec / 60), "minute"] : [Math.round(sec / 3600), "hour"];
  return new Intl.NumberFormat(intlLocale(), { style: "unit", unit: unit as string, unitDisplay: "short" }).format(value as number);
};

/** How fast a question went its way: seen, answered, and the one that asked at work again. */
function pace(m: AgentMessageInfo): string {
  const [q, at] = [m.question!, (iso: string | null) => (iso ? new Date(iso).getTime() : 0)];
  const [asked, answered] = [at(m.createdAt), at(m.answeredAt)];
  return [
    q.ackedAt && t("agents.question.acked", { time: took(at(q.ackedAt) - asked) }),
    answered && !q.defaulted && t("agents.question.answered", { time: took(answered - asked) }),
    answered && q.resumedAt && t("agents.question.resumed", { time: took(at(q.resumedAt) - answered) }),
  ]
    .filter(Boolean)
    .join(" · ");
}

/** What the activity can be narrowed down to. */
export const ACTIVITY_KINDS = ["progress", "state", "blocked", "review", "message"] as const;
export type ActivityKind = (typeof ACTIVITY_KINDS)[number];
const kindOf = ({ message, event }: Item): ActivityKind =>
  message
    ? "message"
    : ["task_progress", "task_claimed"].includes(event!.eventType)
      ? "progress"
      : ["task_submitted", "task_reviewed"].includes(event!.eventType)
        ? "review"
        : ["task_blocked", "task_unblocked", "task_failed", "question_escalated", "question_defaulted"].includes(event!.eventType)
          ? "blocked"
          : "state";

export interface FeedTaskGroup<T> {
  key: string;
  taskId: string | null;
  title: string | null;
  latestAt: string;
  items: T[];
}

/** Groups feed items by taskId, ordered by each group's most recent item first. */
export function groupFeedByTask<T extends { at: string; message: AgentMessageInfo | null; event: AgentEventInfo | null }>(
  items: T[],
  taskTitleOf?: (taskId: string) => string | null,
): FeedTaskGroup<T>[] {
  const byKey = new Map<string, FeedTaskGroup<T>>();
  for (const item of items) {
    const tid = item.message?.taskId ?? item.event?.taskId ?? null;
    const key = tid ?? "__general__";
    const existing = byKey.get(key);
    if (existing) {
      existing.items.push(item);
      if (item.at > existing.latestAt) existing.latestAt = item.at;
      if (!existing.title && item.event?.taskTitle) existing.title = item.event.taskTitle;
    } else {
      byKey.set(key, {
        key,
        taskId: tid,
        title: tid ? (item.event?.taskTitle ?? taskTitleOf?.(tid) ?? null) : null,
        latestAt: item.at,
        items: [item],
      });
    }
  }
  return [...byKey.values()].sort((a, b) => b.latestAt.localeCompare(a.latestAt));
}

/**
 * What happened: the steps and the messages, in one line of time. The same words and the same folding everywhere; only
 * how much is shown differs: one task, a project, an agent or all of the space.
 */
export function Timeline({
  taskId,
  projectId = null,
  agentIds,
  only,
  sendBack = 0,
  onSentBack,
  onScrollTop,
}: {
  taskId: string | null;
  projectId?: string | null;
  /** When set, only messages sent by, addressed to, or mentioning these agent IDs (and their events) are shown. */
  agentIds?: string[];
  only?: ActivityKind;
  /** Not 0: what is written says what must change, and sends the task back. Every new number leads to the message box. */
  sendBack?: number;
  onSentBack?: () => void;
  onScrollTop?: (scrollTop: number, metrics?: { scrollHeight: number; clientHeight: number }) => void;
}) {
  const { spaceId, canComment, showOthers, allAgents, tasks, openTask } = useAgentSpace();
  const current = tasks.find(x => x.id === taskId);
  const mayDiscuss = canComment || !!current?.project || !!projectId;
  const [replyTo, setReplyTo] = useState<AgentMessageInfo | null>(null);
  const [systemOpen, setSystemOpen] = useState(false);
  const [groupMode, setGroupMode] = useState<"grouped" | "flat">("flat");
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const reply = (message: AgentMessageInfo) => {
    onSentBack?.();
    setReplyTo(message);
  };
  const about = taskId ? `&taskId=${encodeURIComponent(taskId)}` : projectId ? `&project=${encodeURIComponent(projectId)}` : "";
  const suffix = `${about}${showOthers ? "&others=1" : ""}`;
  const thread = useQuery({
    queryKey: ["agents", spaceId, "thread", taskId, projectId, showOthers],
    queryFn: () => api<{ messages: AgentMessageInfo[] }>(spacePath(spaceId, `/messages/thread?limit=100${taskId ? "" : "&withTasks=1"}${suffix}`)),
  });
  const events = useQuery({
    queryKey: ["agents", spaceId, "events", taskId, projectId, showOthers],
    queryFn: () => api<{ events: AgentEventInfo[] }>(spacePath(spaceId, `/events?limit=200${suffix}`)),
  });
  // A task shows all that is said about it anyway.
  const talks = useQuery({
    queryKey: ["agents", spaceId, "talks", projectId, showOthers],
    queryFn: () => api<{ threads: AgentTalkInfo[] }>(spacePath(spaceId, `/messages/talks?limit=50${suffix}`)),
    enabled: !taskId,
  });
  const { items, system } = useMemo(() => {
    const ids = agentIds ? new Set(agentIds) : null;
    // Include human review records on tasks where this agent worked so project history stays complete.
    const ownTaskIds = ids
      ? new Set(
          tasks
            .filter(
              (x) =>
                ids.has(x.assigneeAgentId ?? "") ||
                x.assigneeAgentIds.some((id) => ids.has(id)) ||
                ids.has(x.lastSubmittedByAgentId ?? "") ||
                ids.has(x.reviewerAgentId ?? ""),
            )
            .map((x) => x.id),
        )
      : null;
    const isAbout = ({ message: m, event: e, talk }: Item) =>
      !ids ||
      talk?.agentIds?.some((id) => ids.has(id)) ||
      (m
        ? [m.fromAgentId, m.toAgentId, ...(m.mentions ?? [])].some((id) => !!id && ids.has(id))
        : (!!e?.agentId && ids.has(e.agentId)) || (e?.eventType === "task_reviewed" && !!e.taskId && !!ownTaskIds?.has(e.taskId)));
    const all = newestFirst([
      ...foldTalks((thread.data?.messages ?? []).filter((m) => !isEcho(m)), talks.data?.threads ?? []),
      // Latest first as they come: turned round, those of one moment keep their order.
      ...[...(events.data?.events ?? [])].reverse().map((event): Item => ({ id: event.id, at: event.createdAt, message: null, event })),
    ]);
    return { items: all.items.filter((x) => isAbout(x) && (!only || kindOf(x) === only)), system: only ? [] : all.system.filter(isAbout) };
  }, [thread.data, talks.data, events.data, agentIds, only, tasks]);
  const before = useMemo(
    () => saidBefore(items.map(({ id, at, message: m, event: e }) => ({ id, at, taskId: m?.taskId ?? e?.taskId ?? null, agentId: m ? m.fromAgentId : sayer(e) }))),
    [items],
  );
  const taskGroups = useMemo(
    () => (taskId || groupMode !== "grouped" ? [] : groupFeedByTask(items, (id) => tasks.find((x) => x.id === id)?.title ?? null)),
    [taskId, groupMode, items, tasks],
  );
  // Beside a task it has a narrow column.
  const pad = taskId ? "px-4" : "px-4 @3xl:px-6";
  const error = thread.error ?? events.error ?? talks.error;
  const loading = !error && (!thread.data || !events.data || (!taskId && !talks.data));

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden" data-agents-timeline>
      {mayDiscuss && (
        <div className={`shrink-0 pt-1 pb-3 ${pad}`}>
          <div>
            {current?.project && current.status === "todo" && !current.assigneeAgentId && !current.assigneeAgentIds.length && !current.invited.length && (
              <ProjectPeople task={current} />
            )}
            <TaskComposer
              key={taskId ?? projectId ?? ""}
              taskId={taskId}
              projectId={projectId ?? allAgents.find((a) => a.id === agentIds?.[0])?.projectId ?? null}
              replyTo={sendBack ? null : replyTo}
              onReplied={() => setReplyTo(null)}
              sendBack={sendBack}
              onSentBack={onSentBack}
            />
          </div>
        </div>
      )}
      {!taskId && (
        <div className={`shrink-0 pb-2 ${pad}`}>
          <div className="flex items-center justify-end">
            <Segments
              label={t("agents.activity")}
              options={[
                { value: "grouped", label: t("agents.activity.groupByTask"), data: "group-by-task" },
                { value: "flat", label: t("agents.activity.flat"), data: "flat-feed" },
              ]}
              value={groupMode}
              onChange={setGroupMode}
            />
          </div>
        </div>
      )}
      <div
        className={`ag-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain pt-1 pb-6 ${pad}`}
        onScroll={
          onScrollTop
            ? (e) => onScrollTop(e.currentTarget.scrollTop, { scrollHeight: e.currentTarget.scrollHeight, clientHeight: e.currentTarget.clientHeight })
            : undefined
        }
      >
        {error && (
          <div className="flex items-center gap-3">
            <ErrorText error={error} />
            <Button small variant="plain" onClick={() => void Promise.all([thread.refetch(), events.refetch(), ...(taskId ? [] : [talks.refetch()])])}>
              {t("connectors.retry")}
            </Button>
          </div>
        )}
        {loading ? (
          <ol className="nt-skeleton" role="status" aria-label={t("common.loading")}>
            {["w-1/2", "w-2/3", "w-2/5", "w-3/5", "w-1/2"].map((width, i) => (
              <li key={i} className="flex h-12 items-center gap-3">
                <SkeletonBar className="size-5" />
                <SkeletonBar className={`h-3 ${width}`} />
              </li>
            ))}
          </ol>
        ) : !taskId && groupMode === "grouped" && taskGroups.length > 0 ? (
          <div className="space-y-3" data-activity-grouped>
            {taskGroups.map((group) => {
              const collapsed = !!collapsedGroups[group.key];
              const taskObj = group.taskId ? tasks.find((x) => x.id === group.taskId) : undefined;
              const heading = group.taskId ? (group.title ?? taskObj?.title ?? group.taskId) : t("agents.activity.general");
              return (
                <section key={group.key} className={`${cardClass} overflow-hidden`} data-activity-group={group.key}>
                  <div className="flex h-11 items-center gap-2 border-b border-line px-3 text-sm">
                    <button
                      type="button"
                      onClick={() => setCollapsedGroups((prev) => ({ ...prev, [group.key]: !prev[group.key] }))}
                      aria-expanded={!collapsed}
                      aria-label={heading}
                      className="flex size-7 shrink-0 items-center justify-center rounded-lg text-dim outline-none hover:bg-fill hover:text-ink focus-visible:ring-2 focus-visible:ring-accent"
                    >
                      <ChevronRight size={15} className={`transition-transform ${collapsed ? "" : "rotate-90"}`} />
                    </button>
                    {group.taskId && taskObj ? (
                      <button
                        type="button"
                        onClick={() => openTask(group.taskId!)}
                        title={heading}
                        className="min-w-0 flex-1 truncate text-left font-medium text-ink outline-none hover:text-link focus-visible:ring-2 focus-visible:ring-accent"
                      >
                        {heading}
                      </button>
                    ) : (
                      <span className="min-w-0 flex-1 truncate font-medium text-ink" title={heading}>
                        {heading}
                      </span>
                    )}
                    {taskObj && <StatusText status={taskObj.status} reviewing={isReviewing(taskObj, allAgents)} className="shrink-0 text-xs @max-3xl:hidden" />}
                    <Badge className="shrink-0">{t("agents.activity.items", { count: group.items.length })}</Badge>
                    <Ago at={group.latestAt} className="shrink-0 text-xs text-dim tabular-nums" />
                  </div>
                  {!collapsed && (
                    <ol className="divide-y divide-line px-4 py-1">
                      {group.items.map(({ id, message, event, more, talk }) =>
                        message ? (
                          <MessageItem key={id} message={message} since={before.get(id)} talk={talk} showTask={false} onReply={mayDiscuss ? () => reply(message) : undefined} />
                        ) : (
                          <EventItem key={id} event={event!} since={before.get(id)} earlier={more} showTask={false} />
                        ),
                      )}
                    </ol>
                  )}
                </section>
              );
            })}
          </div>
        ) : (
          <ol>
            {items.map(({ id, message, event, more, talk }) =>
              message ? (
                <MessageItem key={id} message={message} since={before.get(id)} talk={talk} showTask={!taskId} onReply={mayDiscuss ? () => reply(message) : undefined} />
              ) : (
                <EventItem key={id} event={event!} since={before.get(id)} earlier={more} showTask={!taskId} />
              ),
            )}
            {!items.length && !error && <li className="py-8 text-center text-sm text-dim">{t("agents.activity.none")}</li>}
          </ol>
        )}
        {!loading && system.length > 0 && (
          <section className="mt-2 border-t border-line pt-2" data-system-events={system.length}>
            <button
              type="button"
              onClick={() => setSystemOpen(!systemOpen)}
              aria-expanded={systemOpen}
              className="flex h-9 w-full items-center gap-2 rounded-lg text-sm text-dim outline-none hover:text-ink focus-visible:ring-2 focus-visible:ring-accent"
            >
              <ChevronRight size={16} className={`shrink-0 transition-transform ${systemOpen ? "rotate-90" : ""}`} />
              {t("agents.activity.system")}
              <Badge>{system.length}</Badge>
            </button>
            {systemOpen && (
              <ol>
                {system.map(({ id, event }) => (
                  <EventItem key={id} event={event!} since={before.get(id)} earlier={[]} showTask={!taskId} quiet />
                ))}
              </ol>
            )}
          </section>
        )}
      </div>
    </div>
  );
}

interface Item {
  id: string;
  at: string;
  message: AgentMessageInfo | null;
  event: AgentEventInfo | null;
  /** The thread of agents the message is the last word of. */
  talk?: AgentTalkInfo;
}

/** What agents say to each other, one item a thread; what still waits for an answer, and what people say, stay by themselves. */
export function foldTalks(messages: AgentMessageInfo[], talks: AgentTalkInfo[]): Item[] {
  talks = talks.filter((x) => x?.last?.id && x.last.createdAt);
  const threads = new Set(talks.map((x) => x.threadId));
  const shown = new Set(talks.map((x) => x.last.id));
  const waits = (m: AgentMessageInfo) => m.kind === "question" && !m.answeredAt;
  return [
    ...messages.filter((m) => !shown.has(m.id) && (m.fromType !== "agent" || waits(m) || !threads.has(m.threadId))).map((message): Item => ({ id: message.id, at: message.createdAt, message, event: null })),
    ...talks.map((talk): Item => ({ id: talk.last.id, at: talk.last.createdAt, message: talk.last, event: null, talk })),
  ].sort((a, b) => a.message!.seq - b.message!.seq);
}

/**
 * The latest first, with what only keeps things running apart. Of what an agent said of its progress on a task until
 * something else happened to it, the last stands for all, with those before it folded; so does the last of the times it
 * stood still for one reason and went on again. What happens to other tasks meanwhile changes nothing, so that a task reads the same by itself and among all.
 */
export function newestFirst<T extends Item>(items: T[]): { items: (T & { more: AgentEventInfo[] })[]; system: T[] } {
  type Shown = T & { more: AgentEventInfo[] };
  const [shown, system]: [Shown[], T[]] = [[], []];
  // Those of one moment keep their order, turned round like the rest.
  const ordered = items
    .filter((item) => typeof item.at === "string" && (item.message || item.event?.payload))
    .map((item, i) => ({ item, i }))
    .sort((a, b) => b.item.at.localeCompare(a.item.at) || b.i - a.i)
    .map(({ item }) => item);
  const why = stopReasons(ordered);
  const firstStop = new Map<string, string>();
  for (const { event: e, at } of ordered) if (e && why.has(e.id)) firstStop.set(`${e.taskId}|${why.get(e.id)}`, at);
  /** For each task, what the next one before it may be folded into. */
  const open = new Map<string, { of: string; by: string | null; into: Shown }>();
  for (const item of ordered) {
    const e = item.event;
    if (e && isSystem(e)) {
      system.push(item);
      continue;
    }
    const by = e && (e.agentId ?? e.actorUserId);
    const start = !!e && startedWith(e) !== null;
    if (e?.eventType === "task_progress" && !start && !progressText(text(e.payload.progressNote))) continue;
    // The questions and messages have cards of their own, or are told by them.
    if (e && !sentence(e)) continue;
    const last = e?.taskId ? open.get(e.taskId) : undefined;
    const of = !e ? null : start ? "start" : e.eventType === "task_progress" ? "progress" : (why.get(e.id) ?? null);
    const stopped = !!last && last.of !== "start" && last.of !== "progress";
    const again = stopped && (start || e!.eventType === "task_claimed") && item.at > (firstStop.get(`${e!.taskId}|${last.of}`) ?? "");
    // It was taken, and begun with: one thing.
    if (last?.of === "start" && last.by === by && e!.eventType === "task_claimed") continue;
    if (e && last && (again || (of === last.of && of !== "start" && (stopped || last.by === by)))) {
      last.into.more.push(e);
      continue;
    }
    const made: Shown = { ...item, more: [] };
    shown.push(made);
    if (e?.taskId) {
      if (of) open.set(e.taskId, { of, by, into: made });
      else open.delete(e.taskId);
    }
  }
  return { items: shown, system };
}

const DOT: Partial<Record<AgentEventInfo["eventType"], string>> = {
  task_blocked: "bg-bad",
  task_failed: "bg-bad",
  budget_exceeded: "bg-bad",
  circuit_breaker: "bg-bad",
  access_refused: "bg-bad",
  task_submitted: "bg-warn",
  task_unblocked: "bg-good",
  task_progress: "bg-accent",
  task_claimed: "bg-accent",
  task_paused: "bg-warn",
  task_resumed: "bg-good",
  task_handoff_requested: "bg-accent",
  task_handoff_accepted: "bg-accent",
  chat_handoff: "bg-accent",
};
const dotOf = (e: AgentEventInfo) =>
  e.eventType === "task_reviewed" ? (e.payload.verdict === "approve" ? "bg-good" : "bg-warn") : (DOT[e.eventType] ?? "bg-dim");

function TaskLink({ id, title }: { id: string | null; title: string | null | undefined }) {
  const { openTask, tasks } = useAgentSpace();
  if (!id || !title) return null;
  return tasks.some((task) => task.id === id) ? (
    <button
      type="button"
      onClick={() => openTask(id)}
      title={title}
      className="block max-w-full truncate rounded text-left text-xs text-link outline-none hover:underline focus-visible:ring-2 focus-visible:ring-accent"
    >
      {title}
    </button>
  ) : (
    <span className="block truncate text-xs text-dim">{title}</span>
  );
}

/** The agent that tells what it did on a task, as it goes or when it is done. */
const sayer = (e: AgentEventInfo | null) => (e && !e.actorUserId && ["task_progress", "task_submitted"].includes(e.eventType) ? e.agentId : null);

/** Who did what, always in this order; what it says of itself after a dot. */
function EventItem({ event, since, earlier, showTask, quiet }: { event: AgentEventInfo; since?: string; earlier: AgentEventInfo[]; showTask: boolean; quiet?: boolean }) {
  const { allAgents, tasks } = useAgentSpace();
  const users = useUserDirectory();
  const [open, setOpen] = useState(false);
  const s = sentence(event, (id) => allAgents.find((a) => a.id === id)?.name ?? "");
  if (!s) return null;
  const files = Array.isArray(event.payload.files) ? (event.payload.files as AgentFile[]) : [];
  // Those of the last submission are shown with its result, above.
  const above = !showTask && event.eventType === "task_submitted" && tasks.some((x) => x.resultFiles.some((f) => f.id === files[0]?.id));
  const tools = toolsOf(event);
  // A verdict, a handover or a reason in several lines is read as it was written.
  const long = event.eventType !== "task_progress" && (s.more.includes("\n") || s.more.length > 120);
  const agent = event.actorUserId ? undefined : allAgents.find((a) => a.id === event.agentId);
  const folded = earlier.length || (tools.length > 1 ? tools.length : 0);
  const repeatCount = earlier.length > 0 ? earlier.length + 1 : 0;
  return (
    <li className="flex gap-3 py-2.5 text-sm" data-agent-event={event.eventType}>
      <span className="relative mt-0.5 flex size-6 shrink-0 items-center justify-center" data-event-avatar>
        {agent ? (
          <AgentMark kind={agent.kind} size={22} title={agent.name} />
        ) : event.actorUserId ? (
          <Avatar name={event.actorUserName || s.who || ""} url={users.data?.find((u) => u.id === event.actorUserId)?.avatarUrl} size={22} />
        ) : event.agentId ? (
          <AgentMark kind="other" size={22} title={s.who || undefined} />
        ) : (
          <Avatar name={s.who ?? ""} url={null} size={22} />
        )}
        <span className={`absolute -right-0.5 -bottom-0.5 size-2 rounded-full ring-2 ring-canvas ${quiet ? "bg-dim" : dotOf(event)}`} aria-hidden />
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-2">
          <p className={`min-w-0 flex-1 [overflow-wrap:anywhere] ${open ? "" : "line-clamp-2"} ${quiet ? "text-dim" : "text-ink"}`} data-event-text>
            <span className="font-medium">{s.who}</span>
            {s.what && <span className="tabular-nums"> {s.what}</span>}
            {s.more && !long && <span className="text-dim"> · {s.more}</span>}
          </p>
          {repeatCount > 1 && (
            <Badge variant={event.eventType === "task_blocked" ? "bad" : "neutral"} className="shrink-0" data-repeat-count={repeatCount}>
              {t("agents.activity.repeated", { count: repeatCount })}
            </Badge>
          )}
          <Ago at={event.createdAt} className="shrink-0 text-xs text-dim tabular-nums" />
        </div>
        {showTask && <TaskLink id={event.taskId} title={event.taskTitle} />}
        {long && (
          <div className="mt-1 text-dim">
            <Clamp max={110} fade="from-canvas">
              <RichText text={s.more} className="text-sm" />
            </Clamp>
          </div>
        )}
        <FileList files={above ? [] : files} className="mt-2" />
        {!quiet && event.taskId && sayer(event) && tasks.some((x) => x.id === event.taskId && !x.readOnly) && (
          <MessageProcess taskId={event.taskId} agentId={event.agentId!} from={since} to={event.createdAt} />
        )}
        {folded > 0 && (
          <button
            type="button"
            onClick={() => setOpen(!open)}
            aria-expanded={open}
            className="block rounded text-xs text-dim outline-none hover:text-ink hover:underline focus-visible:ring-2 focus-visible:ring-accent"
            data-earlier
          >
            {open ? t("agents.less") : t(earlier.length ? "agents.progress.earlier" : "agents.activity.latest", { count: folded })}
          </button>
        )}
        {open && (
          <ul className="mt-1 space-y-1 text-xs text-dim">
            {earlier.length
              ? earlier.map((e) => {
                  const one = sentence(e);
                  return (
                    <li key={e.id} className="flex items-baseline gap-3">
                      <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{[one?.what, one?.more].filter(Boolean).join(" · ")}</span>
                      <Ago at={e.createdAt} className="shrink-0" />
                    </li>
                  );
                })
              : [...tools].reverse().map((tool, i) => (
                  <li key={i} className="[overflow-wrap:anywhere]">
                    {tool}
                  </li>
                ))}
          </ul>
        )}
      </div>
    </li>
  );
}

/** All that was said in a thread, oldest first, nothing cut. */
export function Talk({ talk, parts = [talk] }: { talk: Pick<AgentTalkInfo, "threadId" | "count">; parts?: { threadId: string; messageIds?: string[] }[] }) {
  const { spaceId, showOthers, allAgents } = useAgentSpace();
  const users = useUserDirectory();
  const thread = useQuery({
    // Asked for anew with every word said in it.
    queryKey: ["agents", spaceId, "talk", talk.threadId, showOthers, talk.count, parts],
    queryFn: async () => {
      const threads = await Promise.all(parts.map(async ({ threadId, messageIds }) => {
        const { messages } = await api<{ messages: AgentMessageInfo[] }>(spacePath(spaceId, `/messages/thread?threadId=${encodeURIComponent(threadId)}&limit=1000${showOthers ? "&others=1" : ""}`));
        const visible = messageIds && new Set(messageIds);
        return visible ? messages.filter((m) => visible.has(m.id)) : messages;
      }));
      return { messages: threads.flat().sort((a, b) => a.seq - b.seq) };
    },
  });
  if (thread.error) {
    return (
      <div className="flex items-center gap-3">
        <ErrorText error={thread.error} />
        <Button small variant="plain" onClick={() => void thread.refetch()}>
          {t("connectors.retry")}
        </Button>
      </div>
    );
  }
  if (!thread.data) {
    return (
      <div className="nt-skeleton space-y-3" role="status" aria-label={t("common.loading")}>
        <SkeletonBar className="h-3 w-1/2" />
        <SkeletonBar className="h-3 w-2/3" />
      </div>
    );
  }
  return (
    <ol className="divide-y divide-line" data-agent-talk={talk.threadId}>
      {thread.data.messages
        .filter((m) => m.fromType !== "system")
        .map((m) => {
          const to = m.recipientName ?? m.mentions.flatMap((id) => allAgents.find((a) => a.id === id)?.name ?? []).join(", ");
          return (
            <li key={m.id} className="py-3 first:pt-0 last:pb-0">
              <div className="flex h-5 items-center gap-2 text-sm">
                {m.fromType === "agent" ? (
                  <AgentMark kind={allAgents.find((a) => a.id === m.fromAgentId)?.kind ?? "other"} size={20} title={m.senderName} />
                ) : (
                  <Avatar name={m.senderName} url={users.data?.find((u) => u.id === m.fromUserId)?.avatarUrl} size={20} />
                )}
                <span className="max-w-36 min-w-0 truncate font-medium text-ink @sm:max-w-1/2" title={m.senderName}>
                  {m.senderName}
                </span>
                <span className="min-w-0 flex-1 truncate text-dim" title={to}>
                  {to && `→ ${to}`}
                </span>
                <Ago at={m.createdAt} className="shrink-0 text-xs text-dim" />
              </div>
              <RichText text={isRounds(m.body) ? t("agents.question.rounds") : m.body} className="mt-2 text-sm" />
              <FileList files={m.files} className="mt-2" />
              {m.fromType === "agent" && !isRounds(m.body) && m.body.trim() && (
                <div className="mt-1.5 flex h-8 items-center gap-1" data-chat-reply-actions="">
                  <CopyMarkdownButton text={m.body} />
                </div>
              )}
            </li>
          );
        })}
    </ol>
  );
}

function MessageItem({ message: m, since, talk, showTask, onReply }: { message: AgentMessageInfo; since?: string; talk?: AgentTalkInfo; showTask: boolean; onReply?: () => void }) {
  const [talkOpen, setTalkOpen] = useState(false);
  const { allAgents, tasks } = useAgentSpace();
  const users = useUserDirectory();
  const agent = m.fromAgentId ? allAgents.find((a) => a.id === m.fromAgentId) : undefined;
  const nameOf = (id: string) => allAgents.find((a) => a.id === id)?.name;
  const task = m.taskId ? tasks.find((x) => x.id === m.taskId) : undefined;

  // Whom it is for: those named, or inside a task the ones who have it.
  const named = [...new Set([...(m.toAgentId ? [m.toAgentId] : []), ...(m.mentions ?? [])])].filter((id) => id !== m.fromAgentId);
  const targets = named.length
    ? named
    : task
      ? [...new Set([...(task.assigneeAgentId ? [task.assigneeAgentId] : []), ...task.assigneeAgentIds])].filter((id) => id !== m.fromAgentId)
      : [];
  const names = (ids: string[]) => ids.map(nameOf).filter(Boolean).join(", ");
  const recipients = m.recipientName ?? names(targets);
  const received = targets.filter((id) => m.readBy?.includes(id));
  const pending = targets.filter((id) => !m.readBy?.includes(id));
  const toNobody = m.fromType === "human" && !targets.length;
  const openQuestion = m.kind === "question" && !m.answeredAt;
  const link = m.attachmentUrl && /^https?:/.test(m.attachmentUrl) ? m.attachmentUrl : null;
  const speed = m.question ? pace(m) : "";
  const canReply = openQuestion && onReply;

  return (
    <li className="py-2" data-agent-message={m.kind}>
      <div className={`${cardClass} p-4 ${openQuestion ? "ring-warn/40" : ""}`}>
        <div className="flex h-5 items-center gap-2 text-sm">
          {m.fromType === "agent" ? (
            <AgentMark kind={agent?.kind ?? "other"} size={20} title={m.senderName} />
          ) : (
            <Avatar name={m.senderName} url={users.data?.find((u) => u.id === m.fromUserId)?.avatarUrl} size={20} />
          )}
          <span className="max-w-36 min-w-0 truncate font-medium text-ink @sm:max-w-1/2" title={m.senderName}>
            {m.senderName}
          </span>
          <span className="min-w-0 flex-1 truncate text-dim">{recipients && `→ ${recipients}`}</span>
          {m.kind === "question" && (
            <Badge variant={openQuestion ? "warn" : "neutral"}>{t(openQuestion ? "agents.message.question" : "agents.message.answered")}</Badge>
          )}
          <Ago at={m.createdAt} className="shrink-0 text-xs text-dim" />
        </div>
        {showTask && <TaskLink id={m.taskId} title={task?.title} />}
        {talkOpen && talk ? (
          <div className="mt-3 border-t border-line pt-3">
            <Talk talk={talk} />
          </div>
        ) : (
          <>
            <div className="mt-2">
              <Clamp max={openQuestion ? 320 : 110}>
                <RichText text={isRounds(m.body) ? t("agents.question.rounds") : visibleChoiceBody(m.body)} className="text-sm" />
              </Clamp>
            </div>
            <FileList files={m.files} className="mt-2" />
            {m.fromType === "agent" && !isRounds(m.body) && m.body.trim() && (
              <div className="mt-1.5 flex h-8 items-center gap-1" data-chat-reply-actions="">
                <CopyMarkdownButton text={m.body} />
              </div>
            )}
          </>
        )}
        {m.fromAgentId && task && !task.readOnly && <MessageProcess taskId={task.id} agentId={m.fromAgentId} from={since} to={m.createdAt} />}
        {talk && talk.count > 1 && (
          <button
            type="button"
            onClick={() => setTalkOpen(!talkOpen)}
            aria-expanded={talkOpen}
            className="mt-2 flex h-7 items-center gap-1 rounded text-xs font-medium text-link outline-none hover:underline focus-visible:ring-2 focus-visible:ring-accent"
            data-talk-toggle
          >
            <ChevronRight size={12} className={`shrink-0 transition-transform ${talkOpen ? "rotate-90" : ""}`} />
            {talkOpen ? t("agents.less") : t("agents.activity.talk", { count: talk.count })}
          </button>
        )}
        {(received.length > 0 || pending.length > 0 || toNobody || speed || link || canReply) && (
          <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-dim">
            {canReply && (
              <button
                type="button"
                onClick={onReply}
                className="inline-flex items-center gap-1 rounded font-medium text-link outline-none hover:underline focus-visible:ring-2 focus-visible:ring-accent"
                data-reply
              >
                <CornerUpLeft size={12} /> {t("agents.message.reply")}
              </button>
            )}
            {received.length > 0 && (
              <span className="inline-flex min-w-0 items-center gap-1" data-received>
                <CheckCheck size={12} className="shrink-0 text-good" />
                <span className="truncate">
                  {t("agents.message.received")} · {names(received)}
                </span>
              </span>
            )}
            {pending.length > 0 && (
              <span className="inline-flex min-w-0 items-center gap-1" data-pending>
                <Clock size={12} className="shrink-0 text-warn" />
                <span className="truncate">
                  {t("agents.message.pending")} · {names(pending)}
                </span>
              </span>
            )}
            {toNobody && <span>{t("agents.message.unassignedHint")}</span>}
            {speed && <span>{speed}</span>}
            {link && (
              <a href={link} target="_blank" rel="noopener noreferrer" className="text-link hover:underline">
                {t("agents.message.attachment")}
              </a>
            )}
          </div>
        )}
      </div>
    </li>
  );
}

/** Message box for a task or a project feed, including sending a task back for changes. */
export function TaskComposer({
  taskId,
  projectId,
  replyTo,
  onReplied,
  sendBack,
  onSentBack,
}: {
  taskId: string | null;
  projectId: string | null;
  replyTo: AgentMessageInfo | null;
  onReplied: () => void;
  sendBack: number;
  onSentBack?: () => void;
}) {
  const space = useAgentSpace();
  const { spaceId, agents: own, others, tasks } = space;
  // Those of others can be named where they take part.
  const on = tasks.find((x) => x.id === taskId);
  const agents = [...own, ...others.filter((a) => on && [...on.assigneeAgentIds, on.reviewerAgentId].includes(a.id))];
  const { body, setBody, files, deliver } = useDraft(spaceId, taskId ?? projectId ?? spaceId);
  const box = useRef<HTMLTextAreaElement>(null);
  const send = useAgentAction(spaceId);
  // Naming one agent on a task that is someone else's: it may be handed to them in the same go.
  const named = mentionedAgents(body, own);
  const next =
    on && named.length === 1 && !holdersOf(on).includes(named[0]!) && !["done", "cancelled", "in_review"].includes(on.status) && mayChange(space, on)
      ? own.find((a) => a.id === named[0])
      : undefined;
  const [handOver, setHandOver] = useState(false);
  const ready = (!!body.trim() || (!sendBack && files.ids.length > 0)) && !files.pending && !send.isPending;

  const installedSkills = useInstalledSkills().data?.skills ?? [];
  const mentions = useMentions({ agents, skills: installedSkills, body, setBody: (next) => setBody(() => next), box, above: true });
  useEffect(() => {
    if (replyTo || sendBack) box.current?.focus();
  }, [replyTo, sendBack]);
  const submit = async () => {
    if (!ready) return;
    if (sendBack) {
      const review = { verdict: "request_changes", comment: body.trim(), fileIds: files.ids };
      if (await deliver(send.mutateAsync({ path: `/tasks/${taskId}/review`, body: review }))) onSentBack?.();
      return;
    }
    const to = mentionedAgents(body, agents);
    const sent = await deliver(
      send.mutateAsync({
        path: "/messages",
        body: {
          taskId,
          projectId,
          replyToId: replyTo?.id ?? null,
          toAgentId: replyTo?.fromAgentId && agents.some((a) => a.id === replyTo.fromAgentId) ? replyTo.fromAgentId : (to[0] ?? null),
          kind: to.length ? "mention" : "message",
          mentions: to,
          body: body.trim(),
          fileIds: files.ids,
        },
      }),
    );
    if (!sent) return;
    if (next && handOver) send.mutate({ path: `/tasks/${taskId}`, method: "PATCH", body: { assigneeAgentIds: [next.id] } });
    setHandOver(false);
    onReplied();
  };

  const placeholder = t(sendBack ? "agents.task.changesNeeded" : "agents.message.placeholder");
  return (
    <div className="relative">
      <ComposerErrorBar error={send.error} onDismiss={() => send.reset()} />
      <MessageBox
        box={box}
        body={body}
        mentions={mentions}
        files={files}
        placeholder={placeholder}
        onSend={() => void submit()}
        onEscape={sendBack ? onSentBack : undefined}
        head={
          replyTo && (
            <div className="flex h-10 items-center gap-2 border-b border-line px-4 text-xs text-dim">
              <CornerUpLeft size={12} className="shrink-0 text-link" />
              <span className="min-w-0 flex-1 truncate">
                {replyTo.senderName}: {replyTo.body}
              </span>
              <IconButton label={t("common.cancel")} onClick={onReplied} className="size-8">
                <X size={16} />
              </IconButton>
            </div>
          )
        }
        actions={
          <>
            {sendBack > 0 && (
              <IconButton label={t("common.cancel")} onClick={onSentBack} className="size-8">
                <X size={16} />
              </IconButton>
            )}
            <SendButton
              label={t(sendBack ? "agents.task.requestChanges" : "agents.message.send")}
              text={sendBack > 0}
              disabled={!ready}
              onClick={() => void submit()}
              data-agents-send=""
            />
          </>
        }
        foot={
          next && (
            <label className="flex h-10 cursor-pointer items-center gap-2 border-t border-line px-4 text-sm" data-hand-over={next.name}>
              <input type="checkbox" checked={handOver} onChange={(e) => setHandOver(e.target.checked)} className="size-4 shrink-0 accent-accent" />
              <span className="min-w-0 truncate">{t("agents.message.handOver", { name: next.name })}</span>
            </label>
          )
        }
        data-agents-composer=""
      />
    </div>
  );
}
