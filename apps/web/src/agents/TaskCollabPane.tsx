import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { pendingChoices, t, visibleChoiceBody, type AgentEventInfo, type AgentMessageInfo, type AgentPlanStep, type AgentTaskInfo, type AgentToolUse } from "@nootion/shared";
import { Avatar } from "../components/Avatar";
import { api } from "../lib/api";
import { useUserDirectory } from "../lib/queries";
import { Badge } from "../ui/badge";
import { isAtWork } from "./Board";
import { spacePath, useAgentAction, useAgentSpace } from "./data";
import { ChoiceCard } from "./ChoiceCard";
import { AgentMark, Ago } from "./parts";
import { ProjectPeople } from "./ProjectPeople";
import { RichText } from "./RichText";
import { sentence, TaskComposer } from "./Timeline";
import { MessageProcess, saidBefore, stepsFromPlan } from "./ToolLog";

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
 * What was said about the task, each message of an agent with what it did up to it.
 */
export function TaskCollabPane({
  task,
  sendBack = 0,
  onSentBack,
  onScrollTop,
}: {
  task: AgentTaskInfo;
  sendBack?: number;
  onSentBack?: () => void;
  onScrollTop?: (scrollTop: number, metrics?: { scrollHeight: number; clientHeight: number; programmatic?: boolean }) => void;
}) {
  const { spaceId, canComment, allAgents } = useAgentSpace();
  const users = useUserDirectory();
  const userById = useMemo(() => new Map((users.data ?? []).map((user) => [user.id, user])), [users.data]);
  const active = isAtWork(task);
  const mayDiscuss = canComment || !!task.project;
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [dismissedChoice, setDismissedChoice] = useState<string | null>(null);
  const sendChoice = useAgentAction(spaceId);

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
  const before = useMemo(
    () => saidBefore(messages.flatMap((m) => ("eventType" in m ? [] : [{ id: m.id, taskId: m.taskId, agentId: m.fromAgentId, at: m.createdAt }]))),
    [messages],
  );
  const error = thread.error ?? handoffs.error;
  const loading = !error && !thread.data;
  const threadMessages = messages.filter((message): message is AgentMessageInfo => !("eventType" in message));
  const pending = pendingChoices(threadMessages);
  const asked = task.openQuestion;
  const choiceQuestions = pending?.questions ?? asked?.choices ?? (asked ? pendingChoices([{ id: asked.id, fromType: "agent" as const, kind: "question", body: asked.body, question: asked.question }])?.questions : null) ?? null;
  const choiceId = pending?.message.id ?? asked?.id ?? null;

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
  const said = messages.length > 0 && (
    <ol className="space-y-4 py-2">
      {messages.map((message) => {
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
        const long = isLong(visibleChoiceBody(message.body));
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
                <div className={`rounded-xl px-3 py-2 [overflow-wrap:anywhere] ${message.fromType === "human" ? "border border-line bg-card" : "bg-fill"}`}>
                  <div className={long && !bodyOpen ? "line-clamp-4 overflow-hidden" : ""}>
                    <RichText text={visibleChoiceBody(message.body)} files={message.files} className="text-sm text-ink" />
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
                {message.fromAgentId && !task.readOnly && (
                  <MessageProcess eager taskId={task.id} agentId={message.fromAgentId} from={before.get(message.id)} to={message.createdAt} />
                )}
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
          ) : !messages.length ? (
            <p className="py-8 text-center text-sm text-dim">{t("agents.collab.exchangesEmpty")}</p>
          ) : null}
          {said}
        </div>
      </div>
      {mayDiscuss && (
        <div className="shrink-0 border-t border-line px-4 pt-3 pb-3">
          {task.project && task.status === "todo" && !task.assigneeAgentId && !task.assigneeAgentIds.length && !task.invited.length && <ProjectPeople task={task} />}
          {choiceQuestions?.length && choiceId && dismissedChoice !== choiceId && (
            <ChoiceCard
              key={choiceId}
              questions={choiceQuestions}
              busy={sendChoice.isPending}
              onSubmit={(body) => {
                void sendChoice.mutateAsync({
                  path: "/messages",
                  body: { taskId: task.id, replyToId: asked?.id ?? choiceId, body },
                }).then(() => {
                  atBottom.current = true;
                  follow();
                });
              }}
              onDismiss={() => setDismissedChoice(choiceId)}
            />
          )}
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
