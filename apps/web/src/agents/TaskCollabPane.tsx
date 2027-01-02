import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { t, type AgentEventInfo, type AgentMessageInfo, type AgentPlanStep, type AgentTaskInfo, type AgentToolUse, type TaskExecutionRound } from "@nootion/shared";
import { Avatar } from "../components/Avatar";
import { api } from "../lib/api";
import { useUserDirectory } from "../lib/queries";
import { Badge } from "../ui/badge";
import { isAtWork } from "./Board";
import { spacePath, useAgentSpace } from "./data";
import { AgentMark, Ago } from "./parts";
import { ProjectPeople } from "./ProjectPeople";
import { RichText } from "./RichText";
import { sentence, TaskComposer } from "./Timeline";
import { stepsFromPlan } from "./ToolLog";

const LONG_CHARS = 280;
const LONG_LINES = 5;

/**
 * Whether a collaboration message should stay folded until opened.
 * @param body Message text.
 */
function isLong(body: string): boolean {
  if (body.length > LONG_CHARS) return true;
  let lines = 1;
  for (let i = 0; i < body.length; i++) {
    if (body.charCodeAt(i) === 10 && ++lines > LONG_LINES) return true;
  }
  return false;
}

/**
 * Checklist reached by the end of one collaboration window.
 * @param tools Process records in that window.
 * @param latest Whether this is the newest window, which may use the task's current steps.
 * @param current Current task steps.
 */
export function stepsAfter(tools: AgentToolUse[], latest: boolean, current: AgentTaskInfo["steps"]): AgentPlanStep[] {
  const plans = tools.filter((use) => use.name === "Plan");
  const parsed = stepsFromPlan(plans.at(-1)?.output);
  if (parsed.length) {
    const running = parsed.findIndex((step) => step.status !== "done");
    return parsed.map((step, i) => ({ ...step, status: step.status === "done" ? "done" : i === running ? "running" : "pending" }));
  }
  if (!latest) return [];
  const running = current.findIndex((step) => !step.done);
  return current.map((step, i) => ({ title: step.title, status: step.done ? "done" : i === running ? "running" : "pending" }));
}

/**
 * Collaboration messages and execution history, grouped by execution round.
 */
export function TaskCollabPane({
  task,
  sendBack = 0,
  onSentBack,
  onScrollTop,
  renderRound,
}: {
  task: AgentTaskInfo;
  sendBack?: number;
  onSentBack?: () => void;
  onScrollTop?: (scrollTop: number, metrics?: { scrollHeight: number; clientHeight: number; programmatic?: boolean }) => void;
  renderRound: (round: TaskExecutionRound, messages: ReactNode, stopFollowing: () => void) => ReactNode;
}) {
  const { spaceId, canComment, allAgents } = useAgentSpace();
  const users = useUserDirectory();
  const userById = useMemo(() => new Map((users.data ?? []).map((user) => [user.id, user])), [users.data]);
  const active = isAtWork(task);
  const mayDiscuss = canComment || !!task.project;
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});

  const thread = useQuery({
    queryKey: ["agents", spaceId, "collab-thread", task.id],
    queryFn: () => api<{ messages: AgentMessageInfo[] }>(spacePath(spaceId, `/messages/thread?taskId=${encodeURIComponent(task.id)}&limit=100`)),
    refetchInterval: active ? 10000 : false,
  });

  const handoffs = useQuery({
    queryKey: ["agents", spaceId, "task-handoff-events", task.id, task.handoff?.acceptedAt],
    queryFn: () => api<{ events: AgentEventInfo[] }>(spacePath(spaceId, `/events?taskId=${encodeURIComponent(task.id)}&types=task_handoff_accepted`)),
    enabled: !task.readOnly && !!task.handoff,
  });
  const messages = useMemo(() => [
    ...(thread.data?.messages ?? []).filter((message) => message.kind !== "status_update" && message.fromType !== "system"),
    ...(handoffs.data?.events ?? []),
  ].sort((left, right) => Date.parse(left.createdAt) - Date.parse(right.createdAt)), [thread.data, handoffs.data]);
  const rounds = task.rounds ?? [];
  const beforeRound = (message: AgentMessageInfo | AgentEventInfo, round: TaskExecutionRound) => {
    const at = Date.parse(message.createdAt);
    const start = Date.parse(round.startedAt);
    return at < start || (at === start && round.kind === "rework" && "kind" in message && message.kind === "review_result");
  };
  const error = thread.error ?? handoffs.error;
  const loading = !error && !thread.data;

  // The newest is at the bottom, by the message box: in view at first, and as long as nobody scrolls up.
  const scroller = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const programmatic = useRef(false);
  const follow = () => {
    const el = scroller.current;
    if (!el?.clientHeight || !atBottom.current) return;
    programmatic.current = true;
    el.scrollTop = el.scrollHeight;
    requestAnimationFrame(() => {
      programmatic.current = false;
    });
  };
  useLayoutEffect(follow, [messages]);
  // Pictures that come in, a message box that grows, a pane shown later.
  useEffect(() => {
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(follow);
    if (scroller.current) observer.observe(scroller.current);
    if (list.current) observer.observe(list.current);
    return () => observer.disconnect();
  }, []);
  const renderMessages = (group: typeof messages) => group.length > 0 && (
    <ol className="space-y-4 py-2">
      {group.map((message) => {
        if ("eventType" in message) {
          const event = sentence(message);
          return event && (
            <li key={message.id} className="flex h-8 min-w-0 items-center gap-2 text-xs text-dim" data-collab-handoff>
              <span className="min-w-0 flex-1 truncate" title={event.who ?? undefined}>{event.who} {event.what}</span>
              <Ago at={message.createdAt} className="shrink-0 tabular-nums" />
            </li>
          );
        }
        const fromAgent = message.fromAgentId ? allAgents.find((agent) => agent.id === message.fromAgentId) : undefined;
        const toAgent = message.toAgentId ? allAgents.find((agent) => agent.id === message.toAgentId) : undefined;
        const long = isLong(message.body);
        const bodyOpen = !!expanded[message.id];
        return (
          <li key={message.id} className="space-y-2" data-collab-exchange={message.id}>
            <div className="flex items-start gap-2.5">
              <span className="mt-0.5 shrink-0">
                {message.fromType === "agent" ? (
                  <AgentMark kind={fromAgent?.kind ?? "other"} size={20} agent={fromAgent && !fromAgent.revokedAt ? fromAgent : undefined} title={message.senderName} />
                ) : (
                  <Avatar name={message.senderName} url={userById.get(message.fromUserId ?? "")?.avatarUrl} size={20} />
                )}
              </span>
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex h-5 min-w-0 items-center gap-1.5 text-xs">
                  <span className="truncate font-medium text-ink" title={message.senderName}>
                    {message.senderName}
                  </span>
                  {message.recipientName && (
                    <span className="inline-flex min-w-0 items-center gap-1 text-dim" title={message.recipientName}>
                      <span aria-hidden>→</span>
                      <AgentMark kind={toAgent?.kind ?? "other"} size={16} agent={toAgent && !toAgent.revokedAt ? toAgent : undefined} title={message.recipientName} />
                      <span className="truncate">{message.recipientName}</span>
                    </span>
                  )}
                  {message.kind === "question" && (
                    <Badge variant={message.answeredAt ? "neutral" : "warn"}>{t(message.answeredAt ? "agents.message.answered" : "agents.message.question")}</Badge>
                  )}
                  <Ago at={message.createdAt} className="ml-auto shrink-0 text-dim tabular-nums" />
                </div>
                <div className={`rounded-xl px-3 py-2 [overflow-wrap:anywhere] ${message.fromType === "human" ? "bg-card ring-1 ring-line" : "bg-fill"}`}>
                  <div className={long && !bodyOpen ? "line-clamp-4 overflow-hidden" : ""}>
                    <RichText text={message.body} files={message.files} className="text-sm text-ink" />
                  </div>
                  {long && (
                    <button
                      type="button"
                      onClick={() => {
                    atBottom.current = false;
                    setExpanded((prev) => ({ ...prev, [message.id]: !prev[message.id] }));
                  }}
                      className="mt-1.5 inline-flex h-7 items-center text-xs font-medium text-link outline-none hover:underline focus-visible:ring-2 focus-visible:ring-accent"
                    >
                      {t(bodyOpen ? "agents.collab.collapseMessage" : "agents.collab.expandMessage")}
                    </button>
                  )}
                </div>
              </div>
            </div>
          </li>
        );
      })}
    </ol>
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden" data-task-collab-pane>
      <div
        ref={scroller}
        className="ag-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pb-4"
        onScroll={(event) => {
          const el = event.currentTarget;
          if (!el.clientHeight) return;
          atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 24;
          onScrollTop?.(el.scrollTop, { scrollHeight: el.scrollHeight, clientHeight: el.clientHeight, programmatic: programmatic.current });
        }}
        data-collab-scroller
      >
        <div ref={list}>
          {error ? (
            <button type="button" className="h-9 text-xs text-bad" onClick={() => { if (thread.isError) void thread.refetch(); if (handoffs.isError) void handoffs.refetch(); }}>
              {error.message} {t("agents.chat.retry")}
            </button>
          ) : loading ? (
            <div className="h-9 animate-pulse text-xs text-dim motion-reduce:animate-none">{t("common.loading")}</div>
          ) : !messages.length && !rounds.length ? (
            <p className="py-8 text-center text-sm text-dim">{t("agents.collab.exchangesEmpty")}</p>
          ) : null}
          {renderMessages(rounds[0] ? messages.filter((message) => beforeRound(message, rounds[0]!)) : messages)}
          {rounds.length > 0 && (
            <section className="min-w-0" data-task-rounds>
              <h3 className="flex h-9 items-center text-xs font-semibold text-dim">{t("agents.task.rounds")}</h3>
              <ul className="divide-y divide-line">
                {rounds.map((round, index) => {
                  const next = rounds[index + 1];
                  const group = messages.filter((message) => !beforeRound(message, round) && (!next || beforeRound(message, next)));
                  return renderRound(round, renderMessages(group), () => { atBottom.current = false; });
                })}
              </ul>
            </section>
          )}
        </div>
      </div>
      {mayDiscuss && (
        <div className="shrink-0 border-t border-line px-4 pt-3 pb-3">
          {task.project && task.status === "todo" && !task.assigneeAgentId && !task.assigneeAgentIds.length && !task.invited.length && <ProjectPeople task={task} />}
          <TaskComposer
            taskId={task.id}
            projectId={task.project?.id ?? null}
            replyTo={null}
            onReplied={() => {
              atBottom.current = true;
              follow();
            }}
            sendBack={sendBack}
            onSentBack={onSentBack}
          />
        </div>
      )}
    </div>
  );
}
