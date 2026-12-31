import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowRight, ChevronDown, ChevronRight, GitBranch, Link2, MessageSquare, RotateCcw } from "lucide-react";
import { isBuiltInCli, t, type AgentInfo, type AgentMessageInfo, type AgentTaskInfo, type MessageKey, type TaskRelationType } from "@nootion/shared";
import { Avatar } from "../components/Avatar";
import { api } from "../lib/api";
import { useUserDirectory } from "../lib/queries";
import { Badge } from "../ui/badge";
import { Progress } from "../ui/progress";
import { isAtWork } from "./Board";
import { holdersOf, progressText, spacePath, useAgentSpace } from "./data";
import { AgentMark, agentState, Ago, cardClass, CopyMarkdownButton, headingClass, LastSign, StatusText } from "./parts";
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

export interface TaskChainLink {
  taskId: string;
  title: string;
  status: AgentTaskInfo["status"] | null;
  kind: Exclude<TaskRelationType, "parent_child">;
}

export interface TaskChain {
  upstream: TaskChainLink[];
  downstream: TaskChainLink[];
}

/**
 * Builds navigable upstream (predecessors) and downstream (successors / branches) links for a task,
 * distinguishing continuation, dependency, and reference relations without duplicating entries.
 */
export function buildTaskChain(task: AgentTaskInfo, allTasks: AgentTaskInfo[]): TaskChain {
  const byId = new Map(allTasks.map((x) => [x.id, x]));
  const upstream: TaskChainLink[] = [];
  const downstream: TaskChainLink[] = [];
  const seenUp = new Set<string>();
  const seenDown = new Set<string>();

  const pushUp = (id: string, kind: TaskChainLink["kind"], fallbackTitle?: string | null) => {
    if (id === task.id) return;
    const key = `${id}:${kind}`;
    if (seenUp.has(key)) return;
    seenUp.add(key);
    const target = byId.get(id);
    upstream.push({ taskId: id, title: target?.title ?? fallbackTitle ?? id.slice(0, 8), status: target?.status ?? null, kind });
  };
  const pushDown = (id: string, kind: TaskChainLink["kind"], fallbackTitle?: string | null) => {
    if (id === task.id) return;
    const key = `${id}:${kind}`;
    if (seenDown.has(key)) return;
    seenDown.add(key);
    const target = byId.get(id);
    downstream.push({ taskId: id, title: target?.title ?? fallbackTitle ?? id.slice(0, 8), status: target?.status ?? null, kind });
  };

  for (const rel of task.relations ?? []) {
    if (rel.relationType === "parent_child") continue;
    if (rel.fromTaskId === task.id) {
      pushUp(rel.toTaskId, rel.relationType, rel.toTitle);
    } else if (rel.toTaskId === task.id) {
      pushDown(rel.fromTaskId, rel.relationType, rel.fromTitle);
    }
  }
  for (const depId of task.dependsOn ?? []) {
    pushUp(depId, "dependency");
  }
  for (const other of allTasks) {
    if (other.id === task.id) continue;
    if (other.dependsOn?.includes(task.id)) pushDown(other.id, "dependency", other.title);
    for (const rel of other.relations ?? []) {
      if (rel.relationType === "parent_child") continue;
      if (rel.toTaskId === task.id && rel.fromTaskId === other.id) {
        pushDown(other.id, rel.relationType, other.title);
      } else if (rel.fromTaskId === task.id && rel.toTaskId === other.id) {
        pushUp(other.id, rel.relationType, other.title);
      }
    }
  }
  return { upstream, downstream };
}

const RELATION_LABEL: Record<TaskChainLink["kind"], MessageKey> = {
  continuation: "agents.collab.relation.continuation",
  dependency: "agents.collab.relation.dependency",
  reference: "agents.collab.relation.reference",
};

const LONG_EXCHANGE_CHARS = 280;
const LONG_EXCHANGE_LINES = 5;

function isLongExchange(body: string): boolean {
  if (body.length > LONG_EXCHANGE_CHARS) return true;
  let lines = 1;
  for (let i = 0; i < body.length; i++) {
    if (body.charCodeAt(i) === 10 && ++lines > LONG_EXCHANGE_LINES) return true;
  }
  return false;
}

/** Multi-agent collaboration overview inside a task: participants, task chain, rework rounds, subtask split tree, and exchanges. */
export function CollaborationView({ task }: { task: AgentTaskInfo }) {
  const { spaceId, tasks, allAgents, openTask, openAgent } = useAgentSpace();
  const users = useUserDirectory();
  const userById = useMemo(() => new Map((users.data ?? []).map((u) => [u.id, u])), [users.data]);

  const tree = useMemo(() => buildSubtaskTree(task.id, tasks), [task.id, tasks]);
  const subtasks = useMemo(() => tree.map((n) => n.task), [tree]);
  const chain = useMemo(() => buildTaskChain(task, tasks), [task, tasks]);

  const holderIds = holdersOf(task);
  const assignees = allAgents.filter((a) => holderIds.includes(a.id));
  const spawned = allAgents.filter((a) => !a.revokedAt && holderIds.includes(a.parentAgentId ?? ""));
  const dispatcherAgent = task.dispatcherAgentId
    ? allAgents.find((a) => a.id === task.dispatcherAgentId)
    : task.createdByType === "agent"
      ? allAgents.find((a) => a.id === task.createdById)
      : undefined;
  const reviewerAgent = task.reviewerAgentId ? allAgents.find((a) => a.id === task.reviewerAgentId) : undefined;
  const handoffAgent = task.pendingHandoffToAgentId ? allAgents.find((a) => a.id === task.pendingHandoffToAgentId) : undefined;

  const initiatorUserId = task.initiatorUserId ?? null;
  const initiatorUser = initiatorUserId ? userById.get(initiatorUserId) : undefined;
  const initiatorName = task.sourceChatTitle ?? task.initiatorName ?? initiatorUser?.name ?? null;
  const dispatcherHuman =
    !dispatcherAgent && task.createdByType === "human" ? userById.get(task.createdById) : undefined;
  const dispatcherName =
    dispatcherAgent?.name ?? task.dispatcherName ?? (task.createdByType === "human" ? (task.createdByName ?? dispatcherHuman?.name ?? null) : task.createdByName ?? null);

  const hasMultiAgent =
    subtasks.length > 0 ||
    spawned.length > 0 ||
    assignees.length > 1 ||
    !!handoffAgent ||
    !!task.handoff ||
    task.invited.length > 0 ||
    (!!reviewerAgent && !holderIds.includes(reviewerAgent.id)) ||
    chain.upstream.length > 0 ||
    chain.downstream.length > 0;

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
  const [expandedExchanges, setExpandedExchanges] = useState<Record<string, boolean>>({});
  const toggleExchange = (id: string) => setExpandedExchanges((prev) => ({ ...prev, [id]: !prev[id] }));

  const rounds = task.rounds ?? [];
  const hasRounds = (task.currentRound ?? 1) > 1 || (task.reworkCount ?? 0) > 0 || rounds.length > 1;
  const hasChain = chain.upstream.length > 0 || chain.downstream.length > 0 || (task.revisions?.length ?? 0) > 0;

  return (
    <section data-part="collaboration" data-collab-view className={`${cardClass} divide-y divide-line overflow-hidden`}>
      <div className="flex h-11 items-center justify-between gap-2 px-4 @3xl:px-5">
        <h2 className={headingClass}>{t("agents.collab.title")}</h2>
        {hasRounds && (
          <Badge variant="neutral" data-collab-round-badge>
            <RotateCcw size={12} className="mr-1 shrink-0" aria-hidden />
            {t("agents.collab.round", { round: task.currentRound ?? Math.max(1, rounds.length) })}
          </Badge>
        )}
      </div>

      {/* Participants: clear separation of human vs agent identities; never fabricates unknown legacy roles */}
      <div className="space-y-3 p-4 @3xl:p-5" data-collab-participants>
        <h3 className="text-xs font-semibold text-dim">{t("agents.collab.participants")}</h3>
        <dl className="grid grid-cols-1 gap-2.5 @xl:grid-cols-2">
          {/* Initiator (human) */}
          <ParticipantCell
            label={t(task.sourceChatTitle ? "agents.collab.role.initiatorChat" : "agents.collab.role.initiator")}
            kind="human"
            name={initiatorName}
            avatarUrl={task.sourceChatTitle ? undefined : initiatorUser?.avatarUrl}
            dataRole="initiator"
          />

          {/* Dispatcher (agent or human) */}
          <ParticipantCell
            label={t("agents.collab.role.dispatcher")}
            kind={dispatcherAgent || task.dispatcherAgentId || task.createdByType === "agent" ? "agent" : "human"}
            agent={dispatcherAgent}
            name={dispatcherName}
            avatarUrl={dispatcherHuman?.avatarUrl}
            onClick={dispatcherAgent ? () => openAgent(dispatcherAgent.identityId, task.project?.id ?? null) : undefined}
            dataRole="dispatcher"
          />

          {/* Assignee (agent) */}
          <ParticipantCell
            label={t("agents.collab.role.assignee")}
            kind="agent"
            agent={assignees[0]}
            name={assignees.length ? assignees.map((a) => a.name).join(", ") : task.assigneeName}
            subtitle={assignees[0] ? agentState(assignees[0]) : undefined}
            onClick={assignees[0] ? () => openAgent(assignees[0].identityId, task.project?.id ?? null) : undefined}
            dataRole="assignee"
          />

          {/* Reviewer (agent or human; never rendered as a subtask node) */}
          {(task.reviewChatTitle || task.sourceChatTitle || (reviewerAgent && !isBuiltInCli(reviewerAgent.kind)) || task.reviewerName) && (
            <ParticipantCell
              label={t(task.reviewChatTitle || task.sourceChatTitle ? "agents.collab.role.reviewerChat" : "agents.collab.role.reviewer")}
              kind={task.reviewChatTitle || task.sourceChatTitle ? "human" : reviewerAgent && !isBuiltInCli(reviewerAgent.kind) ? "agent" : "human"}
              agent={reviewerAgent && !isBuiltInCli(reviewerAgent.kind) ? reviewerAgent : undefined}
              name={task.reviewChatTitle ?? task.sourceChatTitle ?? (reviewerAgent && !isBuiltInCli(reviewerAgent.kind) ? reviewerAgent.name : task.reviewerName)}
              avatarUrl={undefined}
              subtitle={reviewerAgent && !isBuiltInCli(reviewerAgent.kind) ? agentState(reviewerAgent) : undefined}
              onClick={reviewerAgent && !isBuiltInCli(reviewerAgent.kind) ? () => openAgent(reviewerAgent.identityId, task.project?.id ?? null) : undefined}
              dataRole="reviewer"
            />
          )}

          {/* Handoff history / pending handoff */}
          {(task.handoff || handoffAgent || task.pendingHandoffToName) && (
            <div className="min-w-0 rounded-xl bg-canvas px-3 py-2 ring-1 ring-line @xl:col-span-2" data-participant-role="handoff">
              <dt className="h-4 text-xs text-dim">{t("agents.collab.role.handoff")}</dt>
              <dd className="mt-1 flex min-w-0 flex-wrap items-center gap-1.5 text-sm text-ink">
                {task.handoff && (
                  <span className="inline-flex min-w-0 items-center gap-1.5">
                    <span className="truncate font-medium">{task.handoff.fromName ?? t("agents.collab.unknown")}</span>
                    <ArrowRight size={14} className="shrink-0 text-dim" aria-hidden />
                    <span className="truncate font-medium">{task.handoff.toName ?? t("agents.collab.unknown")}</span>
                    {task.handoff.why && <span className="truncate text-xs text-dim">· {task.handoff.why}</span>}
                  </span>
                )}
                {(handoffAgent || task.pendingHandoffToName) && (
                  <span className="inline-flex min-w-0 items-center gap-1.5">
                    {handoffAgent && <AgentMark kind={handoffAgent.kind} size={18} agent={handoffAgent.revokedAt ? undefined : handoffAgent} />}
                    <span className="truncate font-medium">{handoffAgent?.name ?? task.pendingHandoffToName}</span>
                    {task.handoffNote && <span className="truncate text-xs text-dim">· {task.handoffNote}</span>}
                  </span>
                )}
              </dd>
            </div>
          )}
        </dl>

        {/* Spawned sub-agents or invited agents */}
        {(spawned.length > 0 || task.invited.length > 0) && (
          <div className="flex flex-wrap gap-2">
            {spawned.map((sub) => (
              <button
                key={`sub-${sub.id}`}
                type="button"
                onClick={() => openAgent(sub.identityId, task.project?.id ?? null)}
                className="inline-flex h-8 max-w-full items-center gap-1.5 rounded-lg bg-fill px-2.5 text-xs text-ink outline-none hover:bg-fill-hover focus-visible:ring-2 focus-visible:ring-accent"
              >
                <AgentMark kind={sub.kind} size={16} agent={sub.revokedAt ? undefined : sub} />
                <span className="truncate font-medium">{sub.name}</span>
                <Badge>{t("agents.collab.role.subagent")}</Badge>
              </button>
            ))}
            {task.invited.map((inv) => {
              const a = allAgents.find((x) => x.id === inv.agentId);
              return (
                <span key={`inv-${inv.agentId}`} className="inline-flex h-8 max-w-full items-center gap-1.5 rounded-lg bg-fill px-2.5 text-xs text-ink">
                  {a && <AgentMark kind={a.kind} size={16} agent={a.revokedAt ? undefined : a} />}
                  <span className="truncate font-medium">{inv.name}</span>
                  <Badge>{t("agents.collab.role.invited")}</Badge>
                </span>
              );
            })}
          </div>
        )}
      </div>

      {/* Navigable Task Chain (upstream -> current -> downstream/branches) */}
      {hasChain && (
        <div className="space-y-2.5 p-4 @3xl:p-5" data-collab-chain>
          <div className="flex items-center gap-1.5">
            <Link2 size={14} className="shrink-0 text-dim" aria-hidden />
            <h3 className="text-xs font-semibold text-dim">{t("agents.collab.chain")}</h3>
          </div>
          <div className="space-y-1.5">
            {chain.upstream.map((link) => (
              <ChainRow key={`up-${link.taskId}-${link.kind}`} link={link} direction="up" onOpen={openTask} />
            ))}
            <div
              className="flex h-10 items-center gap-2 rounded-xl bg-fill px-3 ring-1 ring-accent"
              data-chain-current="true"
            >
              <GitBranch size={14} className="shrink-0 text-accent" aria-hidden />
              <span className="min-w-0 flex-1 truncate text-sm font-semibold text-ink" title={task.title}>
                {task.title}
              </span>
              <Badge variant="neutral">{t("agents.collab.current")}</Badge>
              <StatusText status={task.status} className="shrink-0 text-xs" />
            </div>
            {chain.downstream.map((link) => (
              <ChainRow key={`down-${link.taskId}-${link.kind}`} link={link} direction="down" onOpen={openTask} />
            ))}
          </div>
          {(task.revisions?.length ?? 0) > 0 && (
            <ul className="space-y-1.5" data-collab-revisions>
              {task.revisions!.map((rev) => (
                <li key={rev.version} className="flex min-h-9 items-center gap-2 rounded-lg bg-canvas px-3 py-1.5 text-xs ring-1 ring-line">
                  <span className="shrink-0 font-medium text-ink tabular-nums">v{rev.version}</span>
                  <span className="min-w-0 flex-1 truncate text-dim" title={rev.reason || rev.actorName || ""}>
                    {rev.actorName ?? rev.actorType}
                    {rev.reason ? ` · ${rev.reason}` : ""}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {/* Rework / execution rounds on the original task */}
      {hasRounds && rounds.length > 0 && (
        <div className="space-y-2 p-4 @3xl:p-5" data-collab-rounds>
          <h3 className="text-xs font-semibold text-dim">{t("agents.collab.rounds")}</h3>
          <ol className="space-y-1.5">
            {rounds.map((r) => (
              <li key={r.round} className="flex min-h-9 items-center gap-2 rounded-lg bg-canvas px-3 py-1.5 text-xs ring-1 ring-line">
                <Badge variant={r.round === (task.currentRound ?? rounds.length) ? "good" : "neutral"} className="shrink-0 tabular-nums">
                  R{r.round}
                </Badge>
                <span className="min-w-0 flex-1 truncate text-ink" title={r.resultSummary ?? undefined}>
                  {r.resultSummary || t(`agents.status.${task.status}`)}
                </span>
                {r.reviewDecision && <Badge className="shrink-0">{r.reviewDecision}</Badge>}
              </li>
            ))}
          </ol>
        </div>
      )}

      {/* Rolled-up overall progress + Independent Subtask Split Tree (ONLY when actual child tasks exist) */}
      {subtasks.length > 0 && (
        <>
          {rollup.percent !== null && (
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

          <div className="space-y-3 p-4 @3xl:p-5" data-collab-tree>
            <h3 className="text-xs font-semibold text-dim">{t("agents.collab.tree")}</h3>
            <ul className="space-y-2">
              <TaskTreeNode task={task} depth={0} agents={assignees} roleLabel={t("agents.collab.role.assignee")} current onOpenTask={openTask} />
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
            </ul>
          </div>
        </>
      )}

      {/* Chronological cross-agent messages, questions & handoffs (long messages collapsed by default) */}
      {hasMultiAgent && (
        <div className="space-y-2.5 p-4 @3xl:p-5" data-collab-exchanges>
          <div className="flex items-center gap-2">
            <MessageSquare size={14} className="shrink-0 text-dim" aria-hidden />
            <h3 className="text-xs font-semibold text-dim">{t("agents.collab.exchanges")}</h3>
            {exchanges.length > 0 && <Badge className="tabular-nums">{exchanges.length}</Badge>}
          </div>
          {exchanges.length === 0 ? (
            <p className="text-xs text-dim">{t("agents.collab.exchangesEmpty")}</p>
          ) : (
            <ol className="ag-scroll max-h-96 space-y-2.5 overflow-y-auto overscroll-contain rounded-xl border border-line bg-canvas p-3">
              {exchanges.map((m) => {
                const fromAgent = m.fromAgentId ? allAgents.find((a) => a.id === m.fromAgentId) : undefined;
                const fromTask = m.taskId && m.taskId !== task.id ? tasks.find((x) => x.id === m.taskId) : undefined;
                const recipient =
                  m.recipientName ??
                  m.mentions
                    .map((id) => allAgents.find((a) => a.id === id)?.name)
                    .filter(Boolean)
                    .join(", ");
                const isHuman = m.fromType === "human";
                const long = isLongExchange(m.body);
                const open = !!expandedExchanges[m.id];
                return (
                  <li key={m.id} className="flex items-start gap-2.5" data-collab-exchange={m.id}>
                    <span className="mt-0.5 shrink-0">
                      {m.fromType === "agent" ? (
                        <AgentMark kind={fromAgent?.kind ?? "other"} size={20} agent={fromAgent && !fromAgent.revokedAt ? fromAgent : undefined} title={m.senderName} />
                      ) : (
                        <Avatar name={m.senderName} url={userById.get(m.fromUserId ?? "")?.avatarUrl} size={20} />
                      )}
                    </span>
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs">
                        <span className="truncate font-medium text-ink" title={m.senderName}>{m.senderName}</span>
                        {recipient && <span className="truncate text-dim" title={recipient}>→ {recipient}</span>}
                        {m.kind === "question" && (
                          <Badge variant={m.answeredAt ? "neutral" : "warn"}>
                            {t(m.answeredAt ? "agents.message.answered" : "agents.message.question")}
                          </Badge>
                        )}
                        <Ago at={m.createdAt} className="ml-auto shrink-0 text-dim tabular-nums" />
                      </div>
                      <div
                        className={`rounded-xl px-3 py-2 [overflow-wrap:anywhere] ${isHuman ? "bg-card ring-1 ring-line" : "bg-fill"}`}
                        data-collab-exchange-body={m.id}
                      >
                        <div className={long && !open ? "line-clamp-4 overflow-hidden" : ""}>
                          <RichText text={m.body} files={m.files} className="text-sm text-ink" />
                        </div>
                        {long && (
                          <button
                            type="button"
                            onClick={() => toggleExchange(m.id)}
                            className="mt-1.5 inline-flex h-7 items-center gap-1 rounded text-xs font-medium text-link outline-none hover:underline focus-visible:ring-2 focus-visible:ring-accent"
                            data-collab-exchange-toggle={m.id}
                          >
                            {open ? <ChevronDown size={12} aria-hidden /> : <ChevronRight size={12} aria-hidden />}
                            <span>{t(open ? "agents.collab.collapseMessage" : "agents.collab.expandMessage")}</span>
                          </button>
                        )}
                      </div>
                      <div className="flex min-h-7 flex-wrap items-center gap-2">
                        {!isHuman && m.body.trim() && <CopyMarkdownButton text={m.body} />}
                        {fromTask && (
                          <button
                            type="button"
                            onClick={() => openTask(fromTask.id)}
                            className="inline-flex max-w-full items-center gap-1 rounded text-xs text-link outline-none hover:underline focus-visible:ring-2 focus-visible:ring-accent"
                          >
                            <span className="truncate">{fromTask.title}</span>
                            <ChevronRight size={12} className="shrink-0" />
                          </button>
                        )}
                      </div>
                    </div>
                  </li>
                );
              })}
            </ol>
          )}
        </div>
      )}
    </section>
  );
}

function ParticipantCell({
  label,
  kind,
  agent,
  name,
  avatarUrl,
  subtitle,
  onClick,
  dataRole,
}: {
  label: string;
  kind: "human" | "agent";
  agent?: AgentInfo;
  name?: string | null;
  avatarUrl?: string | null;
  subtitle?: string;
  onClick?: () => void;
  dataRole: string;
}) {
  const display = name?.trim() || null;
  const content = (
    <div className="flex h-12 min-w-0 items-center gap-2.5 rounded-xl bg-canvas px-3 ring-1 ring-line" data-participant-role={dataRole} data-participant-kind={kind}>
      {display ? (
        kind === "agent" ? (
          <AgentMark kind={agent?.kind ?? "other"} size={22} agent={agent && !agent.revokedAt ? agent : undefined} title={display} />
        ) : (
          <Avatar name={display} url={avatarUrl} size={22} />
        )
      ) : (
        <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-fill text-xs text-dim" aria-hidden>
          –
        </span>
      )}
      <div className="min-w-0 flex-1">
        <dt className="h-4 truncate text-xs text-dim">{label}</dt>
        <dd className="flex min-w-0 items-center gap-1.5">
          <span className={`truncate text-sm font-medium ${display ? "text-ink" : "text-dim"}`} title={display ?? undefined}>
            {display ?? t("agents.collab.unknown")}
          </span>
          {subtitle && <span className="shrink-0 truncate text-xs text-dim">{subtitle}</span>}
        </dd>
      </div>
      {onClick && <ChevronRight size={14} className="shrink-0 text-dim" aria-hidden />}
    </div>
  );
  return onClick ? (
    <button type="button" onClick={onClick} className="block w-full min-w-0 rounded-xl text-left outline-none hover:opacity-90 focus-visible:ring-2 focus-visible:ring-accent">
      {content}
    </button>
  ) : (
    content
  );
}

function ChainRow({ link, direction, onOpen }: { link: TaskChainLink; direction: "up" | "down"; onOpen: (id: string) => void }) {
  return (
    <button
      type="button"
      onClick={() => onOpen(link.taskId)}
      data-chain-node={link.taskId}
      data-chain-dir={direction}
      data-chain-kind={link.kind}
      className="flex h-10 w-full min-w-0 items-center gap-2 rounded-xl bg-canvas px-3 text-left ring-1 ring-line outline-none hover:bg-fill focus-visible:ring-2 focus-visible:ring-accent"
    >
      <Badge className="shrink-0">{t(RELATION_LABEL[link.kind])}</Badge>
      <span className="min-w-0 flex-1 truncate text-sm text-ink" title={link.title}>
        {link.title}
      </span>
      {link.status && <StatusText status={link.status} className="shrink-0 text-xs" />}
      <ChevronRight size={14} className="shrink-0 text-dim" aria-hidden />
    </button>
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
            <AgentMark kind={lead.kind} size={22} agent={lead.revokedAt ? undefined : lead} title={lead.name} />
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
