import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowUp, CheckCheck, CornerUpLeft, X } from "lucide-react";
import {
  AGENT_TASK_STATUSES,
  intlLocale,
  t,
  type AgentEventInfo,
  type AgentFile,
  type AgentInfo,
  type AgentMessageInfo,
  type AgentTaskStatus,
} from "@nootion/shared";
import { Avatar } from "../components/Avatar";
import { ErrorText } from "../components/ui";
import { api } from "../lib/api";
import { useUserDirectory } from "../lib/queries";
import { blockedText, isRounds, spacePath, useAgentAction, useAgentSpace } from "./data";
import { AttachButton, ChosenFiles, FileList, useFiles } from "./Files";
import { AgentMark, Ago, clock, RichText } from "./parts";

const text = (value: unknown): string => (typeof value === "string" ? value : "");

/** Shown by the events already: the copy written for the agents is left out. */
const isEcho = (m: AgentMessageInfo) =>
  (m.fromType === "system" && m.kind !== "question") ||
  ["system", "review_request", "review_result"].includes(m.kind) ||
  m.body.startsWith("🤝 **Handoff requested**");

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
      return null;
    case "token_created":
    case "token_revoked":
    case "registered":
    case "heartbeat_timeout":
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
      return plain(e.eventType, [typeof p.percent === "number" ? `${p.percent}%` : "", text(p.progressNote)].filter(Boolean).join(" · "));
    case "task_submitted":
      return plain(e.eventType, text(p.testResult));
    case "task_blocked":
      return plain(e.eventType, blockedText(text(p.reason)));
    case "task_unblocked":
      return plain(e.eventType, text(p.note));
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
export function Timeline({ taskId, projectId = null }: { taskId: string | null; projectId?: string | null }) {
  const { spaceId, canComment, showOthers } = useAgentSpace();
  const [replyTo, setReplyTo] = useState<AgentMessageInfo | null>(null);
  const about = taskId ? `&taskId=${encodeURIComponent(taskId)}` : projectId ? `&project=${encodeURIComponent(projectId)}` : "";
  const suffix = `${about}${showOthers ? "&others=1" : ""}`;
  const thread = useQuery({
    queryKey: ["agents", spaceId, "thread", taskId, projectId, showOthers],
    queryFn: () => api<{ messages: AgentMessageInfo[] }>(spacePath(spaceId, `/messages/thread?limit=100${suffix}`)),
  });
  const events = useQuery({
    queryKey: ["agents", spaceId, "events", taskId, projectId, showOthers],
    queryFn: () => api<{ events: AgentEventInfo[] }>(spacePath(spaceId, `/events?limit=200${suffix}`)),
  });
  const items = useMemo(() => {
    const list = [
      ...(thread.data?.messages ?? []).filter((m) => !isEcho(m)).map((message) => ({ id: message.id, at: message.createdAt, message, event: null })),
      // Latest first as they come: turned round, those of one moment keep their order.
      ...[...(events.data?.events ?? [])]
        .reverse()
        .filter((e) => e.eventType !== "message_sent")
        .map((event) => ({ id: event.id, at: event.createdAt, message: null, event })),
    ];
    return list.sort((a, b) => a.at.localeCompare(b.at));
  }, [thread.data, events.data]);

  // Follows what arrives, unless one is reading further up.
  const end = useRef<HTMLDivElement>(null);
  const count = useRef(0);
  const followed = useRef(0);
  const loaded = !!thread.data && !!events.data;
  useEffect(() => {
    if (!loaded) return;
    const before = count.current;
    count.current = items.length;
    if (items.length <= before) return;
    // What happens in the space opens on its latest; a task opens on what it is about.
    if (!before) {
      if (!taskId) end.current?.scrollIntoView({ block: "end" });
      return;
    }
    const box = end.current?.closest<HTMLElement>("[data-agents-scroll], [data-agents-detail]");
    if (box && box.scrollHeight - box.scrollTop - box.clientHeight < 240) {
      end.current?.scrollIntoView({ block: "end" });
      followed.current = Date.now();
    }
  }, [items, taskId, loaded]);

  return (
    <div data-agents-timeline>
      <ErrorText error={thread.error ?? events.error} />
      <ol
        className="space-y-3"
        // A picture takes its place once it is there: what was followed to its end stays there.
        onLoadCapture={() => Date.now() - followed.current < 3000 && end.current?.scrollIntoView({ block: "end" })}
      >
        {items.map(({ id, message, event }) =>
          message ? (
            <MessageItem key={id} message={message} onReply={canComment ? () => setReplyTo(message) : undefined} />
          ) : (
            <EventItem key={id} event={event!} showTask={!taskId} />
          ),
        )}
      </ol>
      {canComment && <Composer key={taskId ?? projectId ?? ""} taskId={taskId} projectId={projectId} replyTo={replyTo} onReplied={() => setReplyTo(null)} />}
      <div ref={end} />
    </div>
  );
}

function EventItem({ event, showTask }: { event: AgentEventInfo; showTask: boolean }) {
  const { openTask, tasks } = useAgentSpace();
  // Among all that happens, the agent's own line says that its plan is used up.
  const twice = showTask && event.eventType === "task_blocked" && /^(Quota exhausted|Signed out): /.test(text(event.payload.reason));
  const s = twice ? null : sentence(event);
  if (!s) return null;
  const files = Array.isArray(event.payload.files) ? (event.payload.files as AgentFile[]) : [];
  // Those of the last submission are shown with its result, above.
  const above = !showTask && event.eventType === "task_submitted" && tasks.some((x) => x.resultFiles.some((f) => f.id === files[0]?.id));
  return (
    <li className="flex gap-3 text-sm" data-agent-event={event.eventType}>
      <span className="flex w-7 shrink-0 justify-center pt-2" aria-hidden>
        <span className="size-1.5 rounded-full bg-neutral-300 dark:bg-neutral-600" />
      </span>
      <div className="min-w-0 flex-1 text-neutral-600 dark:text-neutral-400">
        {s.who && <span className="font-medium text-neutral-800 dark:text-neutral-200">{s.who} </span>}
        {s.what}
        {showTask && event.taskId && event.taskTitle && tasks.some((task) => task.id === event.taskId) && (
          <>
            {" "}
            <button type="button" onClick={() => openTask(event.taskId)} className="font-medium text-blue-600 hover:underline dark:text-blue-400">
              {event.taskTitle}
            </button>
          </>
        )}
        <Ago at={event.createdAt} className="ml-2 text-xs text-neutral-400" />
        {s.more && <RichText text={s.more} className="mt-0.5 text-neutral-700 dark:text-neutral-300" />}
        {!above && <FileList files={files} className="mt-1.5" />}
      </div>
    </li>
  );
}

function MessageItem({ message: m, onReply }: { message: AgentMessageInfo; onReply?: () => void }) {
  const { allAgents } = useAgentSpace();
  const users = useUserDirectory();
  const agent = m.fromAgentId ? allAgents.find((a) => a.id === m.fromAgentId) : undefined;
  // Those it is addressed to have it: said by name when only some do.
  const to = m.toAgentId ? [m.toAgentId] : m.mentions;
  const got = to.filter((id) => m.readBy.includes(id));
  const openQuestion = m.kind === "question" && !m.answeredAt;
  return (
    <li className="flex gap-3" data-agent-message={m.kind}>
      {m.fromType === "agent" ? (
        <AgentMark kind={agent?.kind ?? "other"} size={28} />
      ) : (
        <Avatar name={m.senderName} url={users.data?.find((u) => u.id === m.fromUserId)?.avatarUrl} size={28} />
      )}
      <div className={`min-w-0 flex-1 ${openQuestion ? "rounded-md bg-amber-50 px-3 py-2 dark:bg-amber-950/40" : ""}`}>
        <div className="flex flex-wrap items-baseline gap-x-2 text-sm">
          <span className="font-semibold">{m.senderName}</span>
          {m.recipientName && <span className="text-neutral-500">→ {m.recipientName}</span>}
          {m.kind === "question" && (
            <span className={`text-xs font-medium ${openQuestion ? "text-amber-700 dark:text-amber-300" : "text-neutral-500"}`}>
              {openQuestion ? t("agents.message.question") : t("agents.message.answered")}
            </span>
          )}
          <Ago at={m.createdAt} className="text-xs text-neutral-400" />
          {got.length > 0 && (
            <span className="inline-flex items-center gap-1 text-xs text-neutral-400" data-received>
              <CheckCheck size={13} />
              {got.length === to.length ? "" : `${got.map((id) => allAgents.find((a) => a.id === id)?.name ?? "").join(" ")} `}
              {t("agents.message.received")}
            </span>
          )}
        </div>
        <RichText text={isRounds(m.body) ? t("agents.question.rounds") : m.body} className="mt-0.5" />
        <FileList files={m.files} className="mt-1.5" />
        {m.question && pace(m) && <div className="mt-1 text-xs text-neutral-500">{pace(m)}</div>}
        {m.attachmentUrl && /^https?:/.test(m.attachmentUrl) && (
          <a href={m.attachmentUrl} target="_blank" rel="noopener noreferrer" className="text-sm text-blue-600 hover:underline dark:text-blue-400">
            {t("agents.message.attachment")}
          </a>
        )}
        {openQuestion && onReply && (
          <button
            type="button"
            onClick={onReply}
            className="mt-1.5 inline-flex items-center gap-1.5 text-sm font-medium text-blue-600 hover:underline dark:text-blue-400"
            data-reply
          >
            <CornerUpLeft size={14} /> {t("agents.message.reply")}
          </button>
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
}: {
  taskId: string | null;
  projectId: string | null;
  replyTo: AgentMessageInfo | null;
  onReplied: () => void;
}) {
  const { spaceId, agents: own, others, tasks } = useAgentSpace();
  // Those of others can be named where they take part.
  const on = tasks.find((x) => x.id === taskId);
  const agents = [...own, ...others.filter((a) => on && [...on.assigneeAgentIds, on.reviewerAgentId].includes(a.id))];
  const [body, setBody] = useState("");
  const [caret, setCaret] = useState(0);
  const [active, setActive] = useState(0);
  const [dismissed, setDismissed] = useState(false);
  const box = useRef<HTMLTextAreaElement>(null);
  const send = useAgentAction(spaceId);
  const files = useFiles(spaceId);
  const ready = (!!body.trim() || files.ids.length > 0) && !files.pending && !send.isPending;

  // After anything but a letter of an e-mail address: Chinese puts no space before the "@".
  const typed = body.slice(0, caret).match(/(?:^|[^\w.-])@([^\s@]*)$/);
  const choices = typed && !dismissed ? agents.filter((a) => a.name.toLocaleLowerCase().includes(typed[1]!.toLocaleLowerCase())) : [];
  const query = typed?.[1];
  useEffect(() => setActive(0), [query]);
  useEffect(() => {
    if (replyTo) box.current?.focus();
  }, [replyTo]);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 240)}px`;
  }, [body]);

  const mention = (agent: AgentInfo) => {
    const start = caret - (typed?.[1]?.length ?? 0);
    const next = `${body.slice(0, start)}${agent.name} ${body.slice(caret)}`;
    const at = start + agent.name.length + 1;
    setBody(next);
    setCaret(at);
    requestAnimationFrame(() => {
      box.current?.focus();
      box.current?.setSelectionRange(at, at);
    });
  };
  const submit = () => {
    if (!ready) return;
    const mentions = mentionedAgents(body, agents);
    send.mutate(
      {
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
      },
      {
        onSuccess: () => {
          setBody("");
          files.clear();
          onReplied();
        },
      },
    );
  };

  return (
    <div className="sticky bottom-0 mt-5 bg-white pb-4 dark:bg-neutral-900">
      <div
        {...files.target}
        className={`relative rounded-lg border border-neutral-300 focus-within:border-neutral-500 dark:border-neutral-700 dark:focus-within:border-neutral-500 ${files.over ? "ring-2 ring-blue-500/60" : ""}`}
      >
        {choices.length > 0 && (
          <div
            role="listbox"
            className="absolute bottom-full left-0 z-10 mb-1 max-h-64 w-64 overflow-y-auto rounded-lg border border-neutral-200 bg-white p-1 shadow-xl dark:border-neutral-700 dark:bg-neutral-900"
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
                className={`flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-sm ${i === active ? "bg-neutral-100 dark:bg-neutral-800" : ""}`}
              >
                <AgentMark kind={a.kind} size={20} agent={a} />
                <span className="truncate">{a.name}</span>
              </div>
            ))}
          </div>
        )}
        {replyTo && (
          <div className="flex items-center gap-2 border-b border-neutral-200 px-3 py-1.5 text-sm text-neutral-500 dark:border-neutral-700">
            <CornerUpLeft size={14} className="shrink-0" />
            <span className="min-w-0 flex-1 truncate">
              {replyTo.senderName}: {replyTo.body}
            </span>
            <button type="button" onClick={onReplied} aria-label={t("common.cancel")} className="rounded p-0.5 hover:bg-neutral-100 dark:hover:bg-neutral-800">
              <X size={14} />
            </button>
          </div>
        )}
        <ChosenFiles files={files} className="px-3 pt-3" />
        <div className="flex items-end gap-1 p-1.5">
          <AttachButton files={files} />
          <textarea
            ref={box}
            rows={1}
            value={body}
            placeholder={t("agents.message.placeholder")}
            aria-label={t("agents.message.placeholder")}
            onChange={(e) => {
              setBody(e.target.value);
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
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                submit();
              }
            }}
            className="min-h-8 flex-1 resize-none bg-transparent px-1 py-1.5 text-sm outline-none placeholder:text-neutral-400"
            data-agents-composer
          />
          <button
            type="button"
            onClick={submit}
            disabled={!ready}
            aria-label={t("agents.message.send")}
            title={t("agents.message.send")}
            className="flex size-8 shrink-0 items-center justify-center rounded-md bg-blue-600 text-white outline-none hover:bg-blue-700 focus-visible:ring-2 focus-visible:ring-neutral-400/60 disabled:bg-neutral-200 disabled:text-neutral-400 dark:disabled:bg-neutral-800 dark:disabled:text-neutral-600"
          >
            <ArrowUp size={16} />
          </button>
        </div>
      </div>
      <ErrorText error={send.error} />
    </div>
  );
}
