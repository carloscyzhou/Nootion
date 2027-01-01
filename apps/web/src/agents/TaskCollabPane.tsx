import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ChevronRight } from "lucide-react";
import { t, type AgentMessageInfo, type AgentPlanStep, type AgentTaskInfo, type AgentToolUse } from "@nootion/shared";
import { Avatar } from "../components/Avatar";
import { api } from "../lib/api";
import { useUserDirectory } from "../lib/queries";
import { Badge } from "../ui/badge";
import { isAtWork } from "./Board";
import { spacePath, useAgentSpace } from "./data";
import { AgentMark, Ago } from "./parts";
import { ProjectPeople } from "./ProjectPeople";
import { RichText } from "./RichText";
import { TaskComposer } from "./Timeline";
import { TaskToolSlice, stepsFromPlan, toolsInWindow } from "./ToolLog";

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
 * Task pane that replaces the activity feed: each collaboration message, then the thoughts, tools, and steps that answered it.
 */
export function TaskCollabPane({
  task,
  sendBack = 0,
  onSentBack,
  onScrollTop,
  hideLatestProcess = false,
}: {
  task: AgentTaskInfo;
  sendBack?: number;
  onSentBack?: () => void;
  onScrollTop?: (scrollTop: number, metrics?: { scrollHeight: number; clientHeight: number }) => void;
  /** Desktop details already show the latest progress, so the newest process stays off this pane. */
  hideLatestProcess?: boolean;
}) {
  const { spaceId, canComment, allAgents } = useAgentSpace();
  const users = useUserDirectory();
  const userById = useMemo(() => new Map((users.data ?? []).map((user) => [user.id, user])), [users.data]);
  const active = isAtWork(task);
  const mayDiscuss = canComment || !!task.project;
  const [openEarlier, setOpenEarlier] = useState<Record<string, boolean>>({});
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});

  const thread = useQuery({
    queryKey: ["agents", spaceId, "collab-thread", task.id],
    queryFn: () => api<{ messages: AgentMessageInfo[] }>(spacePath(spaceId, `/messages/thread?taskId=${encodeURIComponent(task.id)}&limit=100`)),
    refetchInterval: active ? 10000 : false,
  });
  const toolsQuery = useQuery({
    queryKey: ["agents", spaceId, "task-tools", task.id],
    queryFn: () => api<{ tools: AgentToolUse[] }>(spacePath(spaceId, `/tasks/${task.id}/tools`)),
    refetchInterval: active ? 5000 : false,
  });

  const messages = useMemo(
    () => (thread.data?.messages ?? []).filter((message) => message.kind !== "status_update" && message.fromType !== "system"),
    [thread.data],
  );
  const tools = toolsQuery.data?.tools ?? task.activity?.tools ?? [];
  const error = thread.error ?? toolsQuery.error;
  const loading = !error && (!thread.data || !toolsQuery.data);

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden" data-task-collab-pane>
      {mayDiscuss && (
        <div className="shrink-0 px-4 pt-1 pb-3">
          {task.project && task.status === "todo" && !task.assigneeAgentId && !task.assigneeAgentIds.length && !task.invited.length && <ProjectPeople task={task} />}
          <TaskComposer taskId={task.id} projectId={task.project?.id ?? null} replyTo={null} onReplied={() => undefined} sendBack={sendBack} onSentBack={onSentBack} />
        </div>
      )}
      <div
        className="ag-scroll min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain px-4 pb-4"
        onScroll={(event) =>
          onScrollTop?.(event.currentTarget.scrollTop, {
            scrollHeight: event.currentTarget.scrollHeight,
            clientHeight: event.currentTarget.clientHeight,
          })
        }
      >
        {error ? (
          <button
            type="button"
            className="h-9 text-xs text-bad"
            onClick={() => {
              void thread.refetch();
              void toolsQuery.refetch();
            }}
          >
            {error.message} {t("agents.chat.retry")}
          </button>
        ) : loading ? (
          <div className="h-9 animate-pulse text-xs text-dim motion-reduce:animate-none">{t("common.loading")}</div>
        ) : messages.length === 0 && tools.length === 0 ? (
          <p className="py-8 text-center text-sm text-dim">{t("agents.collab.exchangesEmpty")}</p>
        ) : (
          <ol className="space-y-3">
            {(messages.length === 0 || tools.some((use) => Date.parse(use.startedAt ?? use.at) < Date.parse(messages[0]!.createdAt))) && (
              <li data-collab-turn="start">
                <ProcessBlock
                  task={task}
                  tools={messages[0] ? tools.filter((use) => Date.parse(use.startedAt ?? use.at) < Date.parse(messages[0]!.createdAt)) : tools}
                  steps={stepsAfter(messages[0] ? tools.filter((use) => Date.parse(use.startedAt ?? use.at) < Date.parse(messages[0]!.createdAt)) : tools, messages.length === 0, task.steps)}
                  active={active && messages.length === 0}
                  open={messages.length > 0 || !hideLatestProcess}
                />
              </li>
            )}
            {messages.map((message, index) => {
              const next = messages[index + 1];
              const previous = messages[index - 1];
              const windowTools =
                message.fromType === "agent"
                  ? toolsInWindow(tools, previous?.createdAt ?? "1970-01-01T00:00:00.000Z", next?.createdAt)
                  : toolsInWindow(tools, message.createdAt, next?.createdAt);
              const latest = index === messages.length - 1;
              const steps = stepsAfter(windowTools, latest, task.steps);
              const open = (latest && !hideLatestProcess) || !!openEarlier[message.id];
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
                            onClick={() => setExpanded((prev) => ({ ...prev, [message.id]: !prev[message.id] }))}
                            className="mt-1.5 inline-flex h-7 items-center text-xs font-medium text-link outline-none hover:underline focus-visible:ring-2 focus-visible:ring-accent"
                          >
                            {t(bodyOpen ? "agents.collab.collapseMessage" : "agents.collab.expandMessage")}
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                  {(!latest || hideLatestProcess) && (
                    <button
                      type="button"
                      onClick={() => setOpenEarlier((prev) => ({ ...prev, [message.id]: !prev[message.id] }))}
                      aria-expanded={open}
                      className="flex h-8 w-full items-center gap-2 rounded-lg bg-fill px-2.5 text-xs text-dim outline-none hover:bg-fill-hover hover:text-ink focus-visible:ring-2 focus-visible:ring-accent"
                      data-collab-process-toggle={message.id}
                    >
                      <ChevronRight size={14} className={`shrink-0 transition-transform ${open ? "rotate-90" : ""}`} aria-hidden />
                      <span className="min-w-0 flex-1 truncate text-left">{t("agents.collab.process")}</span>
                    </button>
                  )}
                  {open && <ProcessBlock task={task} tools={windowTools} steps={steps} active={active && latest} open />}
                </li>
              );
            })}
          </ol>
        )}
      </div>
    </div>
  );
}

/**
 * Thoughts, tools, and steps after one message. Empty windows keep a fixed line so the list does not jump.
 */
function ProcessBlock({
  task,
  tools,
  steps,
  active,
  open,
}: {
  task: AgentTaskInfo;
  tools: AgentToolUse[];
  steps: AgentPlanStep[];
  active: boolean;
  open: boolean;
}) {
  if (!open) return null;
  const visible = tools.filter((use) => use.name !== "Plan");
  if (!visible.length && !steps.length) {
    return <p className="h-7 pl-7 text-xs text-dim">{t("agents.collab.processEmpty")}</p>;
  }
  return (
    <div className="pl-7" data-collab-process-block>
      <TaskToolSlice task={task} tools={tools} steps={steps} active={active} />
    </div>
  );
}
