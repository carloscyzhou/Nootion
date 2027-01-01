import { useMemo, useState } from "react";
import { ArrowRight, ChevronRight, GitBranch, Link2, RotateCcw } from "lucide-react";
import { t, type AgentInfo, type AgentTaskInfo } from "@nootion/shared";
import { Avatar } from "../components/Avatar";
import { useUserDirectory } from "../lib/queries";
import { Badge } from "../ui/badge";
import { Progress } from "../ui/progress";
import { isAtWork } from "./Board";
import { holdersOf, progressText, useAgentSpace } from "./data";
import { AgentMark, Ago, cardClass, headingClass, LastSign, StatusText } from "./parts";
import { ProgressSection } from "./ToolLog";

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
}

/**
 * Tasks that reused the same CLI conversation, in the order they ran.
 * Other members receive a blank session id, so they do not see this chain.
 * @param task The task currently open.
 * @param allTasks Tasks visible in this space.
 * @returns The session chain, or an empty list when this task has no reusable CLI session.
 */
export function buildTaskChain(task: AgentTaskInfo, allTasks: AgentTaskInfo[]): TaskChainLink[] {
  const session = task.cliSessionId;
  if (!session) return [];
  const account = task.cliSessionAccount ?? null;
  const seen = new Set<string>();
  const items: AgentTaskInfo[] = [];
  for (const item of [task, ...allTasks]) {
    if (seen.has(item.id) || item.cliSessionId !== session) continue;
    if (account && item.cliSessionAccount && item.cliSessionAccount !== account) continue;
    seen.add(item.id);
    items.push(item);
  }
  items.sort((a, b) => {
    const left = Date.parse(a.claimedAt ?? a.createdAt);
    const right = Date.parse(b.claimedAt ?? b.createdAt);
    return (Number.isFinite(left) ? left : 0) - (Number.isFinite(right) ? right : 0) || a.id.localeCompare(b.id);
  });
  return items.map((item) => ({ taskId: item.id, title: item.title, status: item.status }));
}

/** One person or conversation shown on a task. */
export interface CollabPerson {
  key: string;
  kind: "chat" | "agent" | "human";
  name: string;
  agent?: AgentInfo;
}

/**
 * Who started the task or later added requirements: those conversations, plus the creating agent when that agent is not already one of them.
 * @param task Task card.
 * @param agents Agents visible in the space.
 * @param userName Looks up a person by id.
 */
export function initiatorPeople(
  task: AgentTaskInfo,
  agents: AgentInfo[],
  userName: (id: string) => string | null | undefined,
): CollabPerson[] {
  const chats = task.initiatorChats?.length
    ? task.initiatorChats
    : task.sourceChatId && task.sourceChatTitle
      ? [{ id: task.sourceChatId, title: task.sourceChatTitle, agentId: null }]
      : [];
  const people: CollabPerson[] = chats.map((chat) => ({ key: `chat:${chat.id}`, kind: "chat" as const, name: chat.title }));
  const represented = new Set(chats.map((chat) => chat.agentId).filter((id): id is string => !!id));
  if (task.createdByType === "agent" && task.createdById && !represented.has(task.createdById)) {
    const agent = agents.find((item) => item.id === task.createdById);
    const name = agent?.name ?? task.createdByName ?? task.initiatorName;
    if (name) people.push({ key: `agent:${task.createdById}`, kind: "agent", name, agent });
  }
  if (people.length) return people;
  const name = task.initiatorName ?? task.createdByName ?? (task.initiatorUserId ? userName(task.initiatorUserId) : null) ?? task.ownerName;
  return name ? [{ key: `human:${name}`, kind: "human", name }] : [];
}

/**
 * Everyone who has executed the task, including agents that handed it on.
 * @param task Task card.
 * @param agents Agents visible in the space.
 */
export function executorPeople(task: AgentTaskInfo, agents: AgentInfo[]): CollabPerson[] {
  const ids: string[] = [];
  const add = (id?: string | null) => {
    if (id && !ids.includes(id)) ids.push(id);
  };
  for (const round of task.rounds ?? []) add(round.agentId);
  for (const usage of task.usageBy ?? []) add(usage.agentId);
  add(task.handoff?.fromAgentId);
  add(task.handoff?.toAgentId);
  for (const id of task.assigneeAgentIds ?? []) add(id);
  add(task.assigneeAgentId);
  add(task.pendingHandoffToAgentId);
  return ids.flatMap((id) => {
    const agent = agents.find((item) => item.id === id);
    const name =
      agent?.name ??
      task.rounds?.find((round) => round.agentId === id)?.agentName ??
      task.usageBy.find((usage) => usage.agentId === id)?.name ??
      (task.assigneeAgentId === id ? task.assigneeName : null);
    return name ? [{ key: `agent:${id}`, kind: "agent" as const, name, agent }] : [];
  });
}

/**
 * Who finally reviews: reviewing conversations, plus the named agent when that agent is not already one of them.
 * Conversations that only added requirements stay off this list.
 * @param task Task card.
 * @param agents Agents visible in the space.
 */
export function reviewerPeople(task: AgentTaskInfo, agents: AgentInfo[]): CollabPerson[] {
  if (task.skipReview) return [];
  const chats = task.reviewChats?.length
    ? task.reviewChats
    : task.reviewChatId && task.reviewChatTitle
      ? [{ id: task.reviewChatId, title: task.reviewChatTitle, agentId: null }]
      : [];
  const people: CollabPerson[] = chats.map((chat) => ({ key: `chat:${chat.id}`, kind: "chat" as const, name: chat.title }));
  const represented = new Set(chats.map((chat) => chat.agentId).filter((id): id is string => !!id));
  if (task.reviewerAgentId && !represented.has(task.reviewerAgentId)) {
    const agent = agents.find((item) => item.id === task.reviewerAgentId);
    const name = agent?.name ?? task.reviewerName;
    if (name) people.push({ key: `agent:${task.reviewerAgentId}`, kind: "agent", name, agent });
  }
  if (people.length) return people;
  return task.reviewerName ? [{ key: `name:${task.reviewerName}`, kind: "human", name: task.reviewerName }] : [];
}

/** Multi-agent collaboration overview inside a task: participants, task chain, rework rounds, and the subtask split tree. */
export function CollaborationView({ task }: { task: AgentTaskInfo }) {
  const { tasks, allAgents, openTask, openAgent } = useAgentSpace();
  const users = useUserDirectory();
  const userById = useMemo(() => new Map((users.data ?? []).map((u) => [u.id, u])), [users.data]);

  const tree = useMemo(() => buildSubtaskTree(task.id, tasks), [task.id, tasks]);
  const subtasks = useMemo(() => tree.map((n) => n.task), [tree]);
  const chain = useMemo(() => buildTaskChain(task, tasks), [task, tasks]);

  const holderIds = holdersOf(task);
  const assignees = allAgents.filter((a) => holderIds.includes(a.id));
  const spawned = allAgents.filter((a) => !a.revokedAt && holderIds.includes(a.parentAgentId ?? ""));
  const handoffAgent = task.pendingHandoffToAgentId ? allAgents.find((a) => a.id === task.pendingHandoffToAgentId) : undefined;
  const initiators = initiatorPeople(task, allAgents, (id) => userById.get(id)?.name);
  const executors = executorPeople(task, allAgents);
  const reviewers = reviewerPeople(task, allAgents);

  const rollup = useMemo(() => rollupProgress(task, subtasks), [task, subtasks]);

  const rounds = task.rounds ?? [];
  const hasRounds = (task.currentRound ?? 1) > 1 || (task.reworkCount ?? 0) > 0 || rounds.length > 1;
  const hasChain = chain.length > 1 || (task.revisions?.length ?? 0) > 0;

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
        <dl className="space-y-2">
          <ParticipantGroup label={t("agents.collab.role.initiator")} people={initiators} dataRole="initiator" />
          <ParticipantGroup label={t("agents.collab.role.assignee")} people={executors} dataRole="assignee" />
          {!task.skipReview && <ParticipantGroup label={t("agents.collab.role.reviewer")} people={reviewers} dataRole="reviewer" />}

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

      {/* CLI conversation reuse chain: tasks that continued the same session, in run order. */}
      {hasChain && (
        <div className="space-y-2.5 p-4 @3xl:p-5" data-collab-chain>
          <div className="flex items-center gap-1.5">
            <Link2 size={14} className="shrink-0 text-dim" aria-hidden />
            <h3 className="text-xs font-semibold text-dim">{t("agents.collab.chain")}</h3>
          </div>
          {chain.length > 1 && (
            <div className="space-y-1.5">
              {chain.map((link, index) =>
                link.taskId === task.id ? (
                  <div
                    key={link.taskId}
                    className="flex h-10 items-center gap-2 rounded-xl bg-fill px-3 ring-1 ring-accent"
                    data-chain-current="true"
                    data-chain-node={link.taskId}
                  >
                    <span className="w-5 shrink-0 text-xs text-dim tabular-nums">{index + 1}</span>
                    <GitBranch size={14} className="shrink-0 text-accent" aria-hidden />
                    <span className="min-w-0 flex-1 truncate text-sm font-semibold text-ink" title={link.title}>
                      {link.title}
                    </span>
                    <Badge variant="neutral">{t("agents.collab.current")}</Badge>
                    <StatusText status={task.status} className="shrink-0 text-xs" />
                  </div>
                ) : (
                  <ChainRow key={link.taskId} link={link} index={index} onOpen={openTask} />
                ),
              )}
            </div>
          )}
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
              <CollabRound key={r.round} round={r} current={r.round === (task.currentRound ?? rounds.length)} fallback={t(`agents.status.${task.status}`)} />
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

    </section>
  );
}

/**
 * One participant role, with every conversation or agent that holds it.
 * @param label Role name.
 * @param people Conversations, agents, or people in this role.
 * @param dataRole Stable role key for tests.
 */
function ParticipantGroup({ label, people, dataRole }: { label: string; people: CollabPerson[]; dataRole: string }) {
  return (
    <div className="flex min-h-9 min-w-0 items-start gap-3" data-participant-role={dataRole}>
      <dt className="flex h-7 w-20 shrink-0 items-center truncate text-xs text-dim">{label}</dt>
      <dd className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
        {people.length ? (
          people.map((person) => (
            <span key={person.key} className="inline-flex h-7 max-w-full items-center gap-1.5 rounded-lg bg-fill px-2" data-participant-kind={person.kind} title={person.name}>
              {person.kind === "agent" ? (
                <AgentMark kind={person.agent?.kind ?? "other"} size={16} agent={person.agent && !person.agent.revokedAt ? person.agent : undefined} title={person.name} />
              ) : (
                <Avatar name={person.name} url={null} size={16} />
              )}
              <span className="min-w-0 truncate text-xs font-medium text-ink">{person.name}</span>
            </span>
          ))
        ) : (
          <span className="flex h-7 items-center text-xs text-dim">{t("agents.collab.unknown")}</span>
        )}
      </dd>
    </div>
  );
}

/** One execution round. Click to read the full summary, review, tests, and commits. */
function CollabRound({
  round,
  current,
  fallback,
}: {
  round: NonNullable<AgentTaskInfo["rounds"]>[number];
  current: boolean;
  fallback: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <li className="rounded-lg bg-canvas ring-1 ring-line">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="flex h-9 w-full min-w-0 items-center gap-2 px-3 text-left text-xs outline-none hover:bg-fill focus-visible:ring-2 focus-visible:ring-accent"
        data-collab-round={round.round}
      >
        <ChevronRight size={14} className={`shrink-0 text-dim transition-transform ${open ? "rotate-90" : ""}`} aria-hidden />
        <Badge variant={current ? "good" : "neutral"} className="shrink-0 tabular-nums">
          R{round.round}
        </Badge>
        <span className="min-w-0 flex-1 truncate text-ink" title={round.resultSummary ?? undefined}>
          {round.resultSummary || fallback}
        </span>
        {round.reviewDecision && <Badge className="shrink-0">{round.reviewDecision}</Badge>}
      </button>
      {open && (
        <div className="space-y-1.5 border-t border-line px-3 py-2 text-xs text-dim" data-collab-round-detail={round.round}>
          {round.agentName && <p className="text-ink">{round.agentName}</p>}
          {round.resultSummary && <p className="whitespace-pre-wrap text-ink [overflow-wrap:anywhere]">{round.resultSummary}</p>}
          {round.reviewComment && <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{round.reviewComment}</p>}
          {round.testResult && <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{round.testResult}</p>}
          {round.commits.map((commit) => (
            <p key={commit.id} className="truncate" title={commit.title}>
              {commit.id.slice(0, 8)} {commit.title}
            </p>
          ))}
        </div>
      )}
    </li>
  );
}

/**
 * One earlier or later task on the same CLI conversation.
 * @param link The task to open.
 * @param index Position in the session chain, from 0.
 * @param onOpen Opens that task.
 */
function ChainRow({ link, index, onOpen }: { link: TaskChainLink; index: number; onOpen: (id: string) => void }) {
  return (
    <button
      type="button"
      onClick={() => onOpen(link.taskId)}
      data-chain-node={link.taskId}
      className="flex h-10 w-full min-w-0 items-center gap-2 rounded-xl bg-canvas px-3 text-left ring-1 ring-line outline-none hover:bg-fill focus-visible:ring-2 focus-visible:ring-accent"
    >
      <span className="w-5 shrink-0 text-xs text-dim tabular-nums">{index + 1}</span>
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
  const [showProcess, setShowProcess] = useState(false);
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
        {!current && (
          <div className="mt-2 min-w-0">
            <button type="button" className="flex h-8 items-center gap-2 text-xs text-dim hover:text-ink" aria-expanded={showProcess} onClick={() => setShowProcess(!showProcess)}>
              <ChevronRight size={16} className={showProcess ? "rotate-90" : ""} />{t("agents.task.progress")}
            </button>
            {showProcess && <ProgressSection task={task} />}
          </div>
        )}
      </div>
    </li>
  );
}
