import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ChevronRight, GitBranch, MessageSquare } from "lucide-react";
import { t, type AgentInfo, type AgentMessageInfo, type AgentTaskInfo } from "@nootion/shared";
import { Avatar } from "../components/Avatar";
import { api } from "../lib/api";
import { useUserDirectory } from "../lib/queries";
import { Badge } from "../ui/badge";
import { Progress } from "../ui/progress";
import { isAtWork } from "./Board";
import { holdersOf, progressText, spacePath, useAgentSpace } from "./data";
import { AgentMark, agentState, Ago, cardClass, headingClass, LastSign, StatusText } from "./parts";
import { RichText } from "./RichText";

export interface RollupResult {
  percent: number | null;
  mode: "steps" | "tasks" | "self";
  doneSteps: number;
  totalSteps: number;
  subtaskCount: number;
}

/**
 * Computes overall progress for a parent task from its descendant subtasks:
 * - Excludes cancelled subtasks (unless all are cancelled).
 * - When every active subtask reports explicit steps, rolls up exact step counts (done / total).
 * - Otherwise averages each subtask's effective progress (done=100%, steps ratio, or progressPercent).
 */
export function rollupProgress(
  task: Pick<AgentTaskInfo, "status" | "steps" | "progressPercent">,
  subtasks: Pick<AgentTaskInfo, "status" | "steps" | "progressPercent">[],
): RollupResult {
  if (!subtasks.length) {
    const doneSteps = task.steps.filter((s) => s.done).length;
    const totalSteps = task.steps.length;
    const percent = task.status === "done" ? 100 : totalSteps ? Math.round((doneSteps / totalSteps) * 100) : task.progressPercent;
    return { percent, mode: "self", doneSteps, totalSteps, subtaskCount: 0 };
  }
  const nonCancelled = subtasks.filter((s) => s.status !== "cancelled");
  const pool = nonCancelled.length ? nonCancelled : subtasks;
  const allHaveSteps = pool.every((s) => s.steps.length > 0);
  if (allHaveSteps) {
    const doneSteps = pool.reduce((sum, s) => sum + s.steps.filter((st) => st.done).length, 0);
    const totalSteps = pool.reduce((sum, s) => sum + s.steps.length, 0);
    return {
      percent: totalSteps > 0 ? Math.round((doneSteps / totalSteps) * 100) : 0,
      mode: "steps",
      doneSteps,
      totalSteps,
      subtaskCount: pool.length,
    };
  }
  const sum = pool.reduce((acc, s) => {
    if (s.status === "done") return acc + 100;
    if (s.steps.length > 0) return acc + Math.round((s.steps.filter((st) => st.done).length / s.steps.length) * 100);
    return acc + (s.progressPercent ?? 0);
  }, 0);
  return {
    percent: Math.round(sum / pool.length),
    mode: "tasks",
    doneSteps: pool.reduce((n, s) => n + s.steps.filter((st) => st.done).length, 0),
    totalSteps: pool.reduce((n, s) => n + s.steps.length, 0),
    subtaskCount: pool.length,
  };
}

interface SubtaskNode {
  task: AgentTaskInfo;
  depth: number;
}

/** Collects descendant subtasks in pre-order tree order with depth starting at 1. */
export function buildSubtaskTree(rootId: string, tasks: AgentTaskInfo[]): SubtaskNode[] {
  const byParent = new Map<string, AgentTaskInfo[]>();
  for (const item of tasks) {
    if (!item.parentTaskId) continue;
    const list = byParent.get(item.parentTaskId) ?? [];
    list.push(item);
    byParent.set(item.parentTaskId, list);
  }
  const out: SubtaskNode[] = [];
  const seen = new Set<string>([rootId]);
  const walk = (parentId: string, depth: number) => {
    for (const child of byParent.get(parentId) ?? []) {
      if (seen.has(child.id)) continue;
      seen.add(child.id);
      out.push({ task: child, depth });
      walk(child.id, depth + 1);
    }
  };
  walk(rootId, 1);
  return out;
}

/** Multi-agent collaboration overview inside a task: split tree, rolled-up progress, participants, and cross-agent exchanges. */
export function CollaborationView({ task }: { task: AgentTaskInfo }) {
  const { spaceId, tasks, allAgents, openTask, openAgent } = useAgentSpace();
  const users = useUserDirectory();
  const tree = useMemo(() => buildSubtaskTree(task.id, tasks), [task.id, tasks]);
  const subtasks = useMemo(() => tree.map((n) => n.task), [tree]);
  const holderIds = holdersOf(task);
  const assignees = allAgents.filter((a) => holderIds.includes(a.id));
  const spawned = allAgents.filter((a) => !a.revokedAt && holderIds.includes(a.parentAgentId ?? ""));
  const reviewerAgent = task.reviewerAgentId ? allAgents.find((a) => a.id === task.reviewerAgentId) : undefined;
  const handoffAgent = task.pendingHandoffToAgentId ? allAgents.find((a) => a.id === task.pendingHandoffToAgentId) : undefined;

  const hasMultiAgent =
    subtasks.length > 0 ||
    spawned.length > 0 ||
    assignees.length > 1 ||
    !!handoffAgent ||
    task.invited.length > 0 ||
    (!!reviewerAgent && !holderIds.includes(reviewerAgent.id));

  const exchangesQuery = useQuery({
    queryKey: ["agents", spaceId, "collab-thread", task.id, subtasks.length],
    queryFn: () => api<{ messages: AgentMessageInfo[] }>(spacePath(spaceId, `/messages/thread?taskId=${encodeURIComponent(task.id)}&withTasks=1&limit=100`)),
    enabled: hasMultiAgent,
  });

  const exchanges = useMemo(() => {
    const msgs = exchangesQuery.data?.messages ?? [];
    return msgs
      .filter(
        (m) =>
          m.kind === "question" ||
          m.kind === "mention" ||
          m.body.startsWith("🤝") ||
          m.fromType === "agent" ||
          !!m.toAgentId ||
          m.mentions.length > 0,
      )
      .slice(-20);
  }, [exchangesQuery.data]);

  const rollup = useMemo(() => rollupProgress(task, subtasks), [task, subtasks]);
  const primaryAgent = assignees[0];
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set());
  const toggleExchange = (id: string) =>
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  return (
    <section data-part="collaboration" data-collab-view className={`${cardClass} divide-y divide-line overflow-hidden`}>
      <div className="px-4 py-2.5 @3xl:px-5">
        <h2 className={headingClass}>{t("agents.collab.title")}</h2>
      </div>
      {!hasMultiAgent ? (
          <div className="flex items-center gap-3 p-4 text-sm text-dim @3xl:p-5" data-collab-single>
            {primaryAgent ? <AgentMark kind={primaryAgent.kind} size={24} agent={primaryAgent.revokedAt ? undefined : primaryAgent} /> : <GitBranch size={18} className="shrink-0 text-dim" />}
            <div className="min-w-0 flex-1">
              {primaryAgent && (
                <p className="truncate font-medium text-ink">
                  {primaryAgent.name}
                  <span className="ml-2 text-xs font-normal text-dim">{agentState(primaryAgent)}</span>
                </p>
              )}
              <p className="text-xs text-pretty text-dim">{t("agents.collab.single")}</p>
            </div>
          </div>
        ) : (
          <>
            {/* Rolled-up overall progress across subtasks */}
            {subtasks.length > 0 && rollup.percent !== null && (
              <div className="space-y-2 p-4 @3xl:p-5" data-collab-rollup>
                <div className="flex items-baseline justify-between gap-3">
                  <span className="text-sm font-semibold text-ink">{t("agents.collab.overall")}</span>
                  <span className="text-sm font-semibold text-ink tabular-nums">{rollup.percent}%</span>
                </div>
                <Progress value={rollup.percent} />
                <p className="text-xs text-dim tabular-nums">
                  {rollup.mode === "steps"
                    ? t("agents.collab.rollupSteps", { done: rollup.doneSteps, total: rollup.totalSteps })
                    : t("agents.collab.rollupTasks", { count: rollup.subtaskCount })}
                </p>
              </div>
            )}

            {/* Split tree: root + subtasks + participants (sub-agents, handoff, invited, reviewer) */}
            <div className="space-y-3 p-4 @3xl:p-5" data-collab-tree>
              <h3 className="text-xs font-semibold text-dim">{t("agents.collab.tree")}</h3>
              <ul className="space-y-2">
                {/* Main task node */}
                <TaskTreeNode
                  task={task}
                  depth={0}
                  agents={assignees}
                  roleLabel={t("agents.collab.role.assignee")}
                  current
                  onOpenTask={openTask}
                />

                {/* Spawned sub-agents under main assignees */}
                {spawned.map((sub) => (
                  <ParticipantNode
                    key={`sub-${sub.id}`}
                    agent={sub}
                    depth={1}
                    roleLabel={t("agents.collab.role.subagent")}
                    subtitle={sub.duty || sub.currentTaskTitle || agentState(sub)}
                    onClick={() => openAgent(sub.identityId, task.project?.id ?? null)}
                  />
                ))}

                {/* Subtasks tree */}
                {tree.map(({ task: sub, depth }) => {
                  const subHolders = allAgents.filter((a) => holdersOf(sub).includes(a.id));
                  return (
                    <TaskTreeNode
                      key={sub.id}
                      task={sub}
                      depth={depth}
                      agents={subHolders}
                      roleLabel={t("agents.collab.role.assignee")}
                      onOpenTask={openTask}
                    />
                  );
                })}

                {/* Pending handoff target */}
                {handoffAgent && (
                  <ParticipantNode
                    agent={handoffAgent}
                    depth={1}
                    roleLabel={t("agents.collab.role.handoff")}
                    subtitle={task.handoffNote || agentState(handoffAgent)}
                    onClick={() => openAgent(handoffAgent.identityId, task.project?.id ?? null)}
                  />
                )}

                {/* Invited agents */}
                {task.invited.map((inv) => {
                  const a = allAgents.find((x) => x.id === inv.agentId);
                  return (
                    <ParticipantNode
                      key={`inv-${inv.agentId}`}
                      agent={a}
                      fallbackName={inv.name}
                      depth={1}
                      roleLabel={t("agents.collab.role.invited")}
                      subtitle={inv.ownerName}
                      onClick={a ? () => openAgent(a.identityId, task.project?.id ?? null) : undefined}
                    />
                  );
                })}

                {/* Reviewer node */}
                {(reviewerAgent || task.reviewerName) && (
                  <ParticipantNode
                    agent={reviewerAgent}
                    fallbackName={task.reviewerName ?? ""}
                    humanAvatar={!reviewerAgent ? users.data?.find((u) => u.name === task.reviewerName)?.avatarUrl : undefined}
                    depth={1}
                    roleLabel={t("agents.collab.role.reviewer")}
                    subtitle={reviewerAgent ? agentState(reviewerAgent) : t("agents.task.reviewer")}
                    onClick={reviewerAgent ? () => openAgent(reviewerAgent.identityId, task.project?.id ?? null) : undefined}
                  />
                )}
              </ul>
            </div>

            {/* Chronological cross-agent messages, questions & handoffs */}
            <div className="space-y-2.5 p-4 @3xl:p-5" data-collab-exchanges>
              <div className="flex items-center gap-2">
                <MessageSquare size={14} className="shrink-0 text-dim" aria-hidden />
                <h3 className="text-xs font-semibold text-dim">{t("agents.collab.exchanges")}</h3>
                {exchanges.length > 0 && <Badge>{exchanges.length}</Badge>}
              </div>
              {exchanges.length === 0 ? (
                <p className="text-xs text-dim">{t("agents.collab.exchangesEmpty")}</p>
              ) : (
                <ul className="ag-scroll max-h-96 divide-y divide-line overflow-y-auto overscroll-contain rounded-xl border border-line bg-canvas">
                  {exchanges.map((m) => {
                    const fromAgent = m.fromAgentId ? allAgents.find((a) => a.id === m.fromAgentId) : undefined;
                    const fromTask = m.taskId && m.taskId !== task.id ? tasks.find((x) => x.id === m.taskId) : undefined;
                    const recipient =
                      m.recipientName ??
                      m.mentions
                        .map((id) => allAgents.find((a) => a.id === id)?.name)
                        .filter(Boolean)
                        .join(", ");
                    const expanded = expandedIds.has(m.id);
                    return (
                      <li key={m.id} className="text-xs" data-collab-exchange={m.id} data-expanded={expanded ? "true" : "false"}>
                        <button
                          type="button"
                          aria-expanded={expanded}
                          onClick={() => toggleExchange(m.id)}
                          className="flex w-full items-start gap-2.5 px-3 py-2.5 text-left transition-colors outline-none hover:bg-fill/60 focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset"
                        >
                          <span className="mt-0.5 shrink-0">
                            {m.fromType === "agent" ? (
                              <AgentMark kind={fromAgent?.kind ?? "other"} size={18} agent={fromAgent && !fromAgent.revokedAt ? fromAgent : undefined} />
                            ) : (
                              <Avatar name={m.senderName} url={users.data?.find((u) => u.id === m.fromUserId)?.avatarUrl} size={18} />
                            )}
                          </span>
                          <div className="min-w-0 flex-1 space-y-1">
                            <div className="flex items-center gap-1.5">
                              <span className="truncate font-medium text-ink">{m.senderName}</span>
                              {recipient && <span className="truncate text-dim">→ {recipient}</span>}
                              {m.kind === "question" && (
                                <Badge variant={m.answeredAt ? "neutral" : "warn"}>
                                  {t(m.answeredAt ? "agents.message.answered" : "agents.message.question")}
                                </Badge>
                              )}
                              <Ago at={m.createdAt} className="ml-auto shrink-0 text-dim tabular-nums" />
                              <ChevronRight
                                size={13}
                                className={`shrink-0 text-dim transition-transform motion-reduce:transition-none ${expanded ? "rotate-90" : ""}`}
                                aria-hidden
                              />
                            </div>
                            {!expanded && <p className="line-clamp-2 text-dim [overflow-wrap:anywhere]">{m.body}</p>}
                          </div>
                        </button>
                        {expanded && (
                          <div className="space-y-2 border-t border-line/60 px-3 pt-2.5 pb-3 @sm:pl-10" data-collab-exchange-body={m.id}>
                            <RichText text={m.body} files={m.files} className="text-sm text-ink" />
                            {fromTask && (
                              <button
                                type="button"
                                onClick={() => openTask(fromTask.id)}
                                className="inline-flex max-w-full items-center gap-1 rounded text-link outline-none hover:underline focus-visible:ring-2 focus-visible:ring-accent"
                              >
                                <span className="truncate">{fromTask.title}</span>
                                <ChevronRight size={12} className="shrink-0" />
                              </button>
                            )}
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </>
      )}
    </section>
  );
}

function TaskTreeNode({
  task,
  depth,
  agents,
  roleLabel,
  current,
  onOpenTask,
}: {
  task: AgentTaskInfo;
  depth: number;
  agents: AgentInfo[];
  roleLabel: string;
  current?: boolean;
  onOpenTask: (id: string) => void;
}) {
  const lead = agents[0];
  const stepsDone = task.steps.filter((s) => s.done).length;
  const percent =
    task.status === "done"
      ? 100
      : task.steps.length > 0
        ? Math.round((stepsDone / task.steps.length) * 100)
        : task.progressPercent;
  const note = progressText(task.progressNote);
  const indent = depth === 0 ? "" : depth === 1 ? "ml-3 border-l border-line pl-2.5 @sm:ml-4 @sm:pl-3" : "ml-5 border-l border-line pl-2.5 @sm:ml-8 @sm:pl-3";

  return (
    <li className={indent} data-collab-node={task.id}>
      <div className="rounded-xl border border-line bg-canvas p-3">
        <div className="flex items-center gap-2.5">
          {lead ? (
            <AgentMark kind={lead.kind} size={22} agent={lead.revokedAt ? undefined : lead} />
          ) : (
            <AgentMark kind="other" size={22} />
          )}
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              {current ? (
                <span className="min-w-0 truncate text-sm font-medium text-ink" title={task.title}>
                  {task.title}
                </span>
              ) : (
                <button
                  type="button"
                  onClick={() => onOpenTask(task.id)}
                  className="inline-flex min-w-0 items-center gap-1 rounded text-left text-sm font-medium text-ink outline-none hover:text-link focus-visible:ring-2 focus-visible:ring-accent"
                  title={task.title}
                >
                  <span className="truncate">{task.title}</span>
                  <ChevronRight size={14} className="shrink-0 text-dim" />
                </button>
              )}
            </div>
            <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-dim">
              <span className="truncate font-medium text-ink">{agents.length ? agents.map((a) => a.name).join(", ") : t("agents.task.unassigned")}</span>
              <Badge>{roleLabel}</Badge>
              <StatusText status={task.status} className="text-xs" />
            </div>
          </div>
          <div className="shrink-0 text-right text-xs text-dim tabular-nums">
            {task.steps.length > 0 ? t("agents.steps", { done: stepsDone, total: task.steps.length }) : percent !== null ? `${percent}%` : ""}
          </div>
        </div>

        {percent !== null && (
          <div className="mt-2.5">
            <Progress value={percent} />
          </div>
        )}

        <div className="mt-2 flex min-h-4 flex-wrap items-center justify-between gap-x-3 gap-y-1 text-xs text-dim">
          <span className="min-w-0 flex-1 truncate" title={note || undefined}>
            {note || t(`agents.status.${task.status}`)}
          </span>
          {isAtWork(task) ? <LastSign task={task} className="shrink-0" /> : <Ago at={task.updatedAt} className="shrink-0 tabular-nums" />}
        </div>
      </div>
    </li>
  );
}

function ParticipantNode({
  agent,
  fallbackName,
  humanAvatar,
  depth,
  roleLabel,
  subtitle,
  onClick,
}: {
  agent?: AgentInfo;
  fallbackName?: string;
  humanAvatar?: string | null;
  depth: number;
  roleLabel: string;
  subtitle?: string;
  onClick?: () => void;
}) {
  const name = agent?.name ?? fallbackName ?? t("agents.someone");
  const indent = depth > 0 ? "ml-4 border-l border-line pl-3" : "";
  const inner = (
    <div className="flex min-h-12 items-center gap-2.5 rounded-xl border border-line bg-canvas px-3 py-2 text-left text-xs">
      {agent ? (
        <AgentMark kind={agent.kind} size={22} agent={agent.revokedAt ? undefined : agent} />
      ) : (
        <Avatar name={name} url={humanAvatar} size={22} />
      )}
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="truncate text-sm font-medium text-ink" title={name}>
            {name}
          </span>
          <Badge>{roleLabel}</Badge>
        </div>
        {subtitle && (
          <p className="truncate text-xs text-dim" title={subtitle}>
            {subtitle}
          </p>
        )}
      </div>
      {onClick && <ChevronRight size={14} className="shrink-0 text-dim" />}
    </div>
  );
  return (
    <li className={indent}>
      {onClick ? (
        <button type="button" onClick={onClick} className="block w-full rounded-xl outline-none hover:opacity-90 focus-visible:ring-2 focus-visible:ring-accent">
          {inner}
        </button>
      ) : (
        inner
      )}
    </li>
  );
}
