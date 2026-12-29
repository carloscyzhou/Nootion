import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowUp, CheckCheck, Clock, CornerUpLeft, X } from "lucide-react";
import {
  AGENT_TASK_STATUSES,
  intlLocale,
  t,
  type AgentEventInfo,
  type AgentFile,
  type AgentInfo,
  type AgentMessageInfo,
  type AgentTaskStatus,
  type AgentToolUse,
} from "@nootion/shared";
import { Avatar } from "../components/Avatar";
import { ErrorText } from "../components/ui";
import { api } from "../lib/api";
import { useUserDirectory } from "../lib/queries";
import { blockedText, holdersOf, isRounds, mayChange, progressText, spacePath, testText, useAgentAction, useAgentSpace } from "./data";
import { AttachButton, ChosenFiles, FileList, useDraft } from "./Files";
import { AgentMark, Ago, cardClass, Clamp, clock } from "./parts";
import { RichText } from "./RichText";

const text = (value: unknown): string => (typeof value === "string" ? value : "");

/** Shown by the events already: the copy written for the agents is left out. */
const isEcho = (m: AgentMessageInfo) =>
  (m.fromType === "system" && m.kind !== "question") ||
  ["system", "review_request", "review_result"].includes(m.kind) ||
  m.body.startsWith("🤝 **Handoff requested**");

/** Stopped by the plan, or going on because it is there again: near its end that may go back and forth. */
const isQuotaStep = ({ eventType, payload: p }: AgentEventInfo) =>
  (eventType === "task_blocked" && (p.waitsFor === "quota" || /^(Signed out|Quota exhausted):/i.test(text(p.reason)))) ||
  (eventType === "task_unblocked" && p.by === "itself" && /^The plan of .* is there again$/.test(text(p.note)));

const isAgentQuotaEvent = (e: AgentEventInfo) => e.eventType === "quota_exhausted" || e.eventType === "quota_recovered";

const sameBlockReason = (a: AgentEventInfo, b: AgentEventInfo) =>
  a.eventType === "task_blocked" &&
  b.eventType === "task_blocked" &&
  a.taskId === b.taskId &&
  text(a.payload.reason).replace(/\s*\(\d+x\s*—[^)]*\)\s*$/, "") === text(b.payload.reason).replace(/\s*\(\d+x\s*—[^)]*\)\s*$/, "");

/** What the tools were that a command line used, the last ones. */
const toolsOf = ({ payload }: AgentEventInfo): string[] =>
  Array.isArray(payload.tools) ? (payload.tools as Partial<AgentToolUse>[]).map((u) => [u.name, u.what].filter(Boolean).join(": ")) : [];

type Sentence = { who: string | null; what: string; more: string };

/** An event as a sentence: who, what they did, and what they wrote with it. */
function sentence(e: AgentEventInfo): Sentence | null {
  const p = e.payload;
  const agent = e.agentName ?? text(p.name);
  const who = e.actorUserName ?? (agent || t("agents.someone"));
  /** The agent that changed another's profile, when no person did. */
  const by = e.actorUserName ?? (text(p.by) || who);
  const plain = (
    key: Exclude<
      AgentEventInfo["eventType"],
      | "task_reviewed"
      | "task_activity"
      | "task_status_changed"
      | "agent_paused"
      | "agent_resumed"
      | "agent_added"
      | "agent_removed"
      | "role_changed"
      | "duty_changed"
      | "project_created"
      | "project_updated"
      | "project_deleted"
      | "question_asked"
      | "question_acked"
      | "question_answered"
      | "question_resumed"
      | "question_reminded"
      | "question_escalated"
      | "quota_recovered"
      | "task_invited"
      | "invitation_accepted"
      | "invitation_declined"
    >,
    more = "",
    subject = who,
  ) => ({
    who: subject,
    what: t(`agents.event.${key}` as "agents.event.task_created"),
    more,
  });
  switch (e.eventType) {
    case "message_sent":
    case "registered":
    case "heartbeat_timeout":
    case "token_created":
    case "agent_added":
      return null;
    case "token_revoked":
    case "budget_exceeded":
    case "circuit_breaker":
      return plain(e.eventType, "", agent || who);
    case "agent_paused":
    case "agent_resumed":
    case "agent_removed":
      return { who, what: t(`agents.event.${e.eventType}`, { name: agent }), more: "" };
    case "project_created":
    case "project_updated":
    case "project_deleted":
      return { who, what: t(`agents.event.${e.eventType}`, { name: text(p.project) }), more: "" };
    // Of before, when agents had roles.
    case "role_changed":
      return null;
    case "duty_changed":
      return { who: by, what: t("agents.event.duty_changed", { name: agent }), more: text(p.duty) };
    case "task_reviewed":
      return { who, what: t(p.verdict === "approve" ? "agents.event.task_accepted" : "agents.event.task_sent_back"), more: text(p.comment) };
    case "task_status_changed": {
      const status = AGENT_TASK_STATUSES.find((s) => s === p.newStatus) as AgentTaskStatus | undefined;
      return status && p.newStatus !== p.previousStatus
        ? { who, what: t("agents.event.task_status_changed", { status: t(`agents.status.${status}`) }), more: "" }
        : { who, what: t("agents.event.task_updated"), more: "" };
    }
    case "task_progress":
      return progressText(text(p.progressNote)) ? plain(e.eventType, progressText(text(p.progressNote))) : null;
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
    case "task_handoff_requested":
      return plain(e.eventType, text(p.handoffNote));
    // The question itself tells it.
    case "question_asked":
    case "question_acked":
    case "question_answered":
    case "question_resumed":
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
    default:
      return plain(e.eventType);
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

/** What happened to a task, or in the project or the space when no task is given: the steps and the messages, in one line of time. */
export function Timeline({
  taskId,
  projectId = null,
  agentIds,
  sendBack = 0,
  onSentBack,
}: {
  taskId: string | null;
  projectId?: string | null;
  /** When set, only messages sent by, addressed to, or mentioning these agent IDs (and their events) are shown. */
  agentIds?: string[];
  /** Not 0: what is written says what must change, and sends the task back. Every new number leads to the message box. */
  sendBack?: number;
  onSentBack?: () => void;
}) {
  const { spaceId, canComment, showOthers } = useAgentSpace();
  const [replyTo, setReplyTo] = useState<AgentMessageInfo | null>(null);
  const reply = (message: AgentMessageInfo) => {
    onSentBack?.();
    setReplyTo(message);
  };
  const about = taskId ? `&taskId=${encodeURIComponent(taskId)}` : projectId && !agentIds ? `&project=${encodeURIComponent(projectId)}` : "";
  const suffix = `${about}${showOthers ? "&others=1" : ""}`;
  const thread = useQuery({
    queryKey: ["agents", spaceId, "thread", taskId, agentIds ? null : projectId, showOthers],
    queryFn: () => api<{ messages: AgentMessageInfo[] }>(spacePath(spaceId, `/messages/thread?limit=100${suffix}`)),
  });
  const events = useQuery({
    queryKey: ["agents", spaceId, "events", taskId, agentIds ? null : projectId, showOthers],
    queryFn: () => api<{ events: AgentEventInfo[] }>(spacePath(spaceId, `/events?limit=200${suffix}`)),
  });
  const items = useMemo(() => {
    const ids = agentIds ? new Set(agentIds) : null;
    const matchMsg = (m: AgentMessageInfo) =>
      !ids ||
      (m.fromAgentId !== null && ids.has(m.fromAgentId)) ||
      (m.toAgentId !== null && ids.has(m.toAgentId)) ||
      m.mentions.some((id) => ids.has(id));
    const matchEvt = (e: AgentEventInfo) => !ids || (e.agentId !== null && ids.has(e.agentId));
    const list: Item[] = [
      ...(thread.data?.messages ?? [])
        .filter((m) => !isEcho(m) && matchMsg(m))
        .map((message) => ({ id: message.id, at: message.createdAt, message, event: null })),
      // Latest first as they come: turned round, those of one moment keep their order.
      ...[...(events.data?.events ?? [])]
        .reverse()
        .filter((e) => e.eventType !== "message_sent" && matchEvt(e))
        .map((event) => ({ id: event.id, at: event.createdAt, message: null, event })),
    ];
    return newestFirst(list);
  }, [thread.data, events.data, agentIds]);

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden" data-agents-timeline>
      {canComment && (
        <div className="shrink-0 px-4 pt-1 pb-3">
          <Composer
            key={taskId ?? projectId ?? ""}
            taskId={taskId}
            projectId={projectId}
            replyTo={sendBack ? null : replyTo}
            onReplied={() => setReplyTo(null)}
            sendBack={sendBack}
            onSentBack={onSentBack}
          />
        </div>
      )}
      <ErrorText error={thread.error ?? events.error} />
      <div className="ag-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pt-1 pb-6">
        <ol className="relative space-y-2.5">
          {items.map(({ id, message, event, more }, i) => {
            const prev = items[i - 1];
            const prevWho = prev?.event ? sentence(prev.event)?.who : prev?.message?.senderName;
            return message ? (
              <MessageItem key={id} message={message} onReply={canComment ? () => reply(message) : undefined} />
            ) : (
              <EventItem key={id} event={event!} earlier={more} showTask={!taskId} sameActor={!!prevWho && prevWho === sentence(event!)?.who} />
            );
          })}
        </ol>
      </div>
    </div>
  );
}

interface Item {
  id: string;
  at: string;
  message: AgentMessageInfo | null;
  event: AgentEventInfo | null;
}

/** The latest first. Of what an agent reported in a row, or its plan did to a task, the last stands for all, with those before it folded. */
export function newestFirst<T extends Item>(items: T[]): (T & { more: AgentEventInfo[] })[] {
  const shown: (T & { more: AgentEventInfo[] })[] = [];
  // Those of one moment keep their order, turned round like the rest.
  const ordered = items
    .map((item, i) => ({ item, i }))
    .sort((a, b) => b.item.at.localeCompare(a.item.at) || b.i - a.i)
    .map(({ item }) => item);
  for (const item of ordered) {
    const above = shown[shown.length - 1];
    const e = item.event;
    if (e?.eventType === "task_progress") {
      if (!progressText(text(e.payload.progressNote))) continue;
      if (above?.event?.eventType === "task_progress" && above.event.agentId === e.agentId && above.event.taskId === e.taskId) {
        above.more.push(e);
        continue;
      }
    }
    // Told every couple of minutes while a command line works.
    if (e?.eventType === "task_activity" && above?.event?.eventType === "task_activity" && above.event.agentId === e.agentId && above.event.taskId === e.taskId) {
      above.more.push(e);
      continue;
    }
    if (e && above?.event && isQuotaStep(e) && isQuotaStep(above.event) && above.event.taskId === e.taskId) {
      above.more.push(e);
      continue;
    }
    if (e && above?.event && sameBlockReason(e, above.event)) {
      above.more.push(e);
      continue;
    }
    if (e && above?.event && isAgentQuotaEvent(e) && isAgentQuotaEvent(above.event) && above.event.agentId === e.agentId) {
      above.more.push(e);
      continue;
    }
    shown.push({ ...item, more: [] });
  }
  return shown;
}

function eventDotColor(e: AgentEventInfo): string {
  if (e.eventType === "task_blocked" || e.eventType === "budget_exceeded" || e.eventType === "circuit_breaker" || e.eventType === "access_refused") {
    return "bg-bad/80";
  }
  if (e.eventType === "task_reviewed") return e.payload.verdict === "approve" ? "bg-good/80" : "bg-warn/90";
  if (e.eventType === "task_submitted" || e.eventType === "task_unblocked" || e.eventType === "quota_recovered") return "bg-good/80";
  if (e.eventType === "task_progress" || e.eventType === "task_activity" || e.eventType === "task_claimed" || e.eventType === "task_created") return "bg-accent/80";
  return "bg-dim/45";
}

function EventItem({ event, earlier, showTask, sameActor }: { event: AgentEventInfo; earlier: AgentEventInfo[]; showTask: boolean; sameActor?: boolean }) {
  const { allAgents, openTask, tasks } = useAgentSpace();
  const [open, setOpen] = useState(false);
  // Among all that happens, the agent's own line says that its plan is used up.
  const twice = showTask && event.eventType === "task_blocked" && /^(Quota exhausted|Signed out): /.test(text(event.payload.reason));
  const s = twice ? null : sentence(event);
  if (!s) return null;
  const files = Array.isArray(event.payload.files) ? (event.payload.files as AgentFile[]) : [];
  // Those of the last submission are shown with its result, above.
  const above = !showTask && event.eventType === "task_submitted" && tasks.some((x) => x.resultFiles.some((f) => f.id === files[0]?.id));
  const visibleFiles = above ? [] : files;
  const tools = toolsOf(event);
  const shortMore = s.more && !s.more.includes("\n") && s.more.length <= 48;
  const hasRichCard = (!!s.more && !shortMore) || visibleFiles.length > 0;
  const actorAgent = event.agentId ? allAgents.find((a) => a.id === event.agentId) : undefined;
  const taskLink =
    showTask && event.taskId && event.taskTitle && tasks.some((task) => task.id === event.taskId) ? (
      <button type="button" onClick={() => openTask(event.taskId)} className="truncate font-medium text-link hover:underline">
        {event.taskTitle}
      </button>
    ) : null;

  if (hasRichCard) {
    return (
      <li className="py-0.5" data-agent-event={event.eventType}>
        <div className="rounded-xl border border-line bg-card p-3.5 shadow-[0_1px_2px_rgb(15_23_42/0.04)]">
          <div className="flex items-center gap-2">
            {actorAgent ? (
              <AgentMark kind={actorAgent.kind} size={20} />
            ) : (
              <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-fill">
                <span className={`size-2 rounded-full ${eventDotColor(event)}`} />
              </span>
            )}
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[13px]">
              {s.who && <span className="truncate font-semibold text-ink">{s.who}</span>}
              <span className="inline-flex items-center gap-1 rounded-md bg-fill px-1.5 py-0.5 text-[11.5px] font-medium text-dim">
                <span className={`size-1.5 rounded-full ${eventDotColor(event)}`} />
                {s.what}
              </span>
              {taskLink}
            </div>
            <Ago at={event.createdAt} className="shrink-0 text-[11.5px] text-dim/70" />
          </div>
          {s.more && !shortMore && (
            <div className="mt-2 text-[13.5px] leading-[1.6] text-ink/90">
              <Clamp max={110}>
                <RichText text={s.more} />
              </Clamp>
            </div>
          )}
          <FileList files={visibleFiles} className="mt-2" />
        </div>
      </li>
    );
  }

  return (
    <li className="flex items-start gap-2.5 px-2.5 py-0.5 text-[12.5px] leading-relaxed" data-agent-event={event.eventType}>
      <span className="flex w-3.5 shrink-0 justify-center pt-[7px]" aria-hidden>
        <span className={`size-1.5 rounded-full ${eventDotColor(event)}`} />
      </span>
      <div className="min-w-0 flex-1 text-dim">
        <p className="[overflow-wrap:anywhere]">
          {s.who && !sameActor && <span className="font-medium text-ink">{s.who} </span>}
          <span>{s.what}</span>
          {shortMore && <span className="text-ink/80"> · {s.more}</span>}
          {taskLink && <> {taskLink}</>}
          <span className="ml-1.5 inline-block text-[11.5px] text-dim/70">
            <Ago at={event.createdAt} />
          </span>
        </p>
        {(earlier.length > 0 || tools.length > 1) && (
          <button
            type="button"
            onClick={() => setOpen(!open)}
            aria-expanded={open}
            className="mt-1 block rounded text-[12px] font-medium text-link hover:underline"
            data-earlier
          >
            {open ? t("agents.less") : earlier.length > 0 ? t("agents.progress.earlier", { count: earlier.length }) : t("agents.activity.latest", { count: tools.length })}
          </button>
        )}
        {open && (
          <ul className="mt-1.5 space-y-1 border-l-2 border-line pl-3">
            {[...tools].reverse().map((tool, i) => (
              <li key={i} className="text-[12.5px] text-dim [overflow-wrap:anywhere]">
                {tool}
              </li>
            ))}
            {earlier.map((e) => (
              <li key={e.id} className="text-[12.5px] text-dim">
                {text(e.payload.progressNote) || sentence(e)?.what} <Ago at={e.createdAt} className="ml-1 text-[11.5px] text-dim/70" />
              </li>
            ))}
          </ul>
        )}
      </div>
    </li>
  );
}

function MessageItem({ message: m, onReply }: { message: AgentMessageInfo; onReply?: () => void }) {
  const { allAgents, tasks } = useAgentSpace();
  const users = useUserDirectory();
  const agent = m.fromAgentId ? allAgents.find((a) => a.id === m.fromAgentId) : undefined;
  const agentById = (id: string) => allAgents.find((a) => a.id === id);

  // Responsible / target agents: explicit recipient + @mentions, or the task's assignee(s) when speaking inside a task.
  const explicitTargets = [...new Set([...(m.toAgentId ? [m.toAgentId] : []), ...m.mentions])].filter((id) => id !== m.fromAgentId);
  const taskObj = m.taskId ? tasks.find((x) => x.id === m.taskId) : undefined;
  const taskTargets =
    explicitTargets.length === 0 && taskObj
      ? [...new Set([...(taskObj.assigneeAgentId ? [taskObj.assigneeAgentId] : []), ...taskObj.assigneeAgentIds])].filter((id) => id !== m.fromAgentId)
      : [];
  const targets = explicitTargets.length > 0 ? explicitTargets : taskTargets;
  const targetNames = targets.map((id) => agentById(id)?.name).filter(Boolean) as string[];
  const headerRecipients = m.recipientName ? [m.recipientName] : targetNames;

  // Delivery receipts strictly for the responsible/target agent(s).
  const receivedTargets = targets.filter((id) => m.readBy.includes(id));
  const pendingTargets = targets.filter((id) => !m.readBy.includes(id));
  const unassignedHuman = m.fromType === "human" && targets.length === 0;
  const openQuestion = m.kind === "question" && !m.answeredAt;
  const hasFooter =
    receivedTargets.length > 0 ||
    pendingTargets.length > 0 ||
    unassignedHuman ||
    (m.question && pace(m)) ||
    (m.attachmentUrl && /^https?:/.test(m.attachmentUrl)) ||
    (openQuestion && onReply);

  return (
    <li className="py-0.5" data-agent-message={m.kind}>
      <div className={`rounded-xl border bg-card p-3.5 shadow-[0_1px_2px_rgb(15_23_42/0.04)] ${openQuestion ? "border-warn/40" : "border-line"}`}>
        <div className="flex items-center gap-2">
          {m.fromType === "agent" ? (
            <AgentMark kind={agent?.kind ?? "other"} size={20} />
          ) : (
            <Avatar name={m.senderName} url={users.data?.find((u) => u.id === m.fromUserId)?.avatarUrl} size={20} />
          )}
          <div className="flex min-w-0 flex-1 items-center gap-1.5 text-[13px]">
            <span className="truncate font-semibold text-ink">{m.senderName}</span>
            {headerRecipients.length > 0 && (
              <span className="truncate text-dim">→ {headerRecipients.join(", ")}</span>
            )}
            {m.kind === "question" && (
              <span className={`shrink-0 rounded-md px-1.5 py-0.5 text-[11px] font-semibold ${openQuestion ? "bg-warn/12 text-warn" : "bg-fill text-dim"}`}>
                {openQuestion ? t("agents.message.question") : t("agents.message.answered")}
              </span>
            )}
          </div>
          <Ago at={m.createdAt} className="shrink-0 text-[11.5px] text-dim/70" />
        </div>
        <div className="mt-2 text-[13.5px] leading-[1.6] text-ink/90">
          <Clamp max={openQuestion ? 320 : 110}>
            <RichText text={isRounds(m.body) ? t("agents.question.rounds") : m.body} />
          </Clamp>
        </div>
        <FileList files={m.files} className="mt-2" />
        {hasFooter && (
          <div className="mt-2.5 flex flex-wrap items-center gap-x-2.5 gap-y-1.5 border-t border-line/60 pt-2 text-[12px] text-dim">
            {openQuestion && onReply && (
              <button
                type="button"
                onClick={onReply}
                className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 font-medium text-link hover:bg-link/10"
                data-reply
              >
                <CornerUpLeft size={13} /> {t("agents.message.reply")}
              </button>
            )}
            {receivedTargets.length > 0 && (
              <span className="inline-flex items-center gap-1 rounded-md bg-good/10 px-1.5 py-0.5 text-[11.5px] font-medium text-good" data-received>
                <CheckCheck size={12} />
                {t("agents.message.received")} · {receivedTargets.map((id) => agentById(id)?.name ?? "").filter(Boolean).join(", ")}
              </span>
            )}
            {pendingTargets.length > 0 && (
              <span className="inline-flex items-center gap-1 rounded-md bg-warn/10 px-1.5 py-0.5 text-[11.5px] font-medium text-warn" data-pending>
                <Clock size={12} />
                {t("agents.message.pending")} · {pendingTargets.map((id) => agentById(id)?.name ?? "").filter(Boolean).join(", ")}
              </span>
            )}
            {unassignedHuman && (
              <span className="inline-flex items-center gap-1 rounded-md bg-fill/80 px-1.5 py-0.5 text-[11.5px] text-dim/85">
                {t("agents.message.unassignedHint")}
              </span>
            )}
            {m.question && pace(m) && <span className="text-dim/80">{pace(m)}</span>}
            {m.attachmentUrl && /^https?:/.test(m.attachmentUrl) && (
              <a href={m.attachmentUrl} target="_blank" rel="noopener noreferrer" className="text-link hover:underline">
                {t("agents.message.attachment")}
              </a>
            )}
          </div>
        )}
      </div>
    </li>
  );
}

/** The agents named in a text by "@name", longest names first: "@codex-2" is not "@codex". */
export function mentionedAgents(body: string, agents: Pick<AgentInfo, "id" | "name">[]): string[] {
  let rest = body;
  const found: { id: string; at: number }[] = [];
  for (const a of [...agents].sort((x, y) => y.name.length - x.name.length)) {
    const at = rest.indexOf(`@${a.name}`);
    if (at < 0) continue;
    found.push({ id: a.id, at });
    // Blanked, not removed: the places of the others stay true.
    rest = rest.split(`@${a.name}`).join(" ".repeat(a.name.length + 1));
  }
  return found.sort((x, y) => x.at - y.at).map((f) => f.id);
}

function Composer({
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
  const [caret, setCaret] = useState(0);
  const [active, setActive] = useState(0);
  const [dismissed, setDismissed] = useState(false);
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

  // After anything but a letter of an e-mail address: Chinese puts no space before the "@".
  const typed = body.slice(0, caret).match(/(?:^|[^\w.-])@([^\s@]*)$/);
  const choices = typed && !dismissed ? agents.filter((a) => a.name.toLocaleLowerCase().includes(typed[1]!.toLocaleLowerCase())) : [];
  const query = typed?.[1];
  useEffect(() => setActive(0), [query]);
  useEffect(() => {
    if (replyTo || sendBack) box.current?.focus();
  }, [replyTo, sendBack]);
  // Before it is painted: no jump between two heights.
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    el.style.height = "auto";
    // Not shown, it has no height to tell.
    if (el.scrollHeight) el.style.height = `${Math.min(el.scrollHeight, 240)}px`;
  }, [body]);

  const mention = (agent: AgentInfo) => {
    const start = caret - (typed?.[1]?.length ?? 0);
    const next = `${body.slice(0, start)}${agent.name} ${body.slice(caret)}`;
    const at = start + agent.name.length + 1;
    setBody(() => next);
    setCaret(at);
    requestAnimationFrame(() => {
      box.current?.focus();
      box.current?.setSelectionRange(at, at);
    });
  };
  const submit = async () => {
    if (!ready) return;
    if (sendBack) {
      const review = { verdict: "request_changes", comment: body.trim(), fileIds: files.ids };
      if (await deliver(send.mutateAsync({ path: `/tasks/${taskId}/review`, body: review }))) onSentBack?.();
      return;
    }
    const mentions = mentionedAgents(body, agents);
    const sent = await deliver(
      send.mutateAsync({
        path: "/messages",
        body: {
          taskId,
          projectId,
          replyToId: replyTo?.id ?? null,
          toAgentId: replyTo?.fromAgentId && agents.some((a) => a.id === replyTo.fromAgentId) ? replyTo.fromAgentId : (mentions[0] ?? null),
          kind: mentions.length ? "mention" : "message",
          mentions,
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

  return (
    <div>
      <div
        {...files.target}
        className={`relative ${cardClass} transition-shadow focus-within:shadow-[0_0_0_2px_var(--ag-accent)] ${files.over ? "ring-2 ring-accent" : ""}`}
      >
        {choices.length > 0 && (
          <div
            role="listbox"
            className="absolute top-full left-0 z-10 mt-1.5 max-h-72 w-72 overflow-y-auto rounded-2xl border border-line bg-card p-1.5 shadow-xl"
            data-mention-list
          >
            {choices.map((a, i) => (
              <div
                key={a.id}
                role="option"
                aria-selected={i === active}
                onMouseEnter={() => setActive(i)}
                onMouseDown={(e) => {
                  e.preventDefault();
                  mention(a);
                }}
                className={`flex cursor-pointer items-center gap-2.5 rounded-xl px-2.5 py-2 text-[14px] ${i === active ? "bg-fill" : ""}`}
              >
                <AgentMark kind={a.kind} size={20} agent={a} />
                <span className="truncate">{a.name}</span>
              </div>
            ))}
          </div>
        )}
        {replyTo && (
          <div className="flex items-center gap-2 border-b border-line px-3.5 py-2 text-[12.5px] text-dim">
            <CornerUpLeft size={13} className="shrink-0 text-link" />
            <span className="min-w-0 flex-1 truncate">
              {replyTo.senderName}: {replyTo.body}
            </span>
            <button type="button" onClick={onReplied} aria-label={t("common.cancel")} className="rounded-md p-1 hover:bg-fill">
              <X size={13} />
            </button>
          </div>
        )}
        <ChosenFiles files={files} className="px-3.5 pt-3" />
        <div className="flex items-end gap-1.5 p-1.5">
          <AttachButton files={files} />
          <textarea
            ref={box}
            rows={1}
            value={body}
            placeholder={t(sendBack ? "agents.task.changesNeeded" : "agents.message.placeholder")}
            aria-label={t(sendBack ? "agents.task.changesNeeded" : "agents.message.placeholder")}
            onChange={(e) => {
              setBody(() => e.target.value);
              setCaret(e.target.selectionStart);
              setDismissed(false);
            }}
            onSelect={(e) => setCaret(e.currentTarget.selectionStart)}
            onKeyDown={(e) => {
              // The Enter that accepts a word of an input method (Chinese, Japanese…) sends nothing.
              if (e.nativeEvent.isComposing) return;
              if (choices.length) {
                if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                  e.preventDefault();
                  setActive((i) => (i + (e.key === "ArrowDown" ? 1 : -1) + choices.length) % choices.length);
                  return;
                }
                if (e.key === "Enter" || e.key === "Tab") {
                  e.preventDefault();
                  mention(choices[Math.min(active, choices.length - 1)]!);
                  return;
                }
                if (e.key === "Escape") {
                  e.preventDefault();
                  setDismissed(true);
                  return;
                }
              }
              if (e.key === "Escape" && sendBack) onSentBack?.();
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void submit();
              }
            }}
            className="min-h-8 min-w-0 flex-1 resize-none bg-transparent px-1 py-1.5 text-[13.5px] leading-[20px] outline-none placeholder:text-dim"
            data-agents-composer
          />
          {sendBack > 0 && (
            <button
              type="button"
              onClick={onSentBack}
              aria-label={t("common.cancel")}
              title={t("common.cancel")}
              className="flex size-8 shrink-0 items-center justify-center rounded-xl text-dim outline-none hover:bg-fill focus-visible:ring-2 focus-visible:ring-accent"
            >
              <X size={15} />
            </button>
          )}
          <button
            type="button"
            onClick={() => void submit()}
            disabled={!ready}
            aria-label={t(sendBack ? "agents.task.requestChanges" : "agents.message.send")}
            title={t(sendBack ? "agents.task.requestChanges" : "agents.message.send")}
            className={`flex h-8 shrink-0 items-center justify-center rounded-xl bg-accent text-white outline-none enabled:hover:brightness-108 focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 disabled:bg-fill disabled:text-dim ${sendBack ? "max-w-36 px-3 text-[13px] font-medium" : "w-8"}`}
            data-agents-send
          >
            {sendBack ? <span className="truncate">{t("agents.task.requestChanges")}</span> : <ArrowUp size={16} strokeWidth={2.25} />}
          </button>
        </div>
        {next && (
          <label className="flex cursor-pointer items-center gap-2 border-t border-line px-3.5 py-2.5 text-[13px]" data-hand-over={next.name}>
            <input type="checkbox" checked={handOver} onChange={(e) => setHandOver(e.target.checked)} className="size-4 shrink-0 accent-accent" />
            <span className="min-w-0 truncate">{t("agents.message.handOver", { name: next.name })}</span>
          </label>
        )}
      </div>
      <ErrorText error={send.error} />
    </div>
  );
}
