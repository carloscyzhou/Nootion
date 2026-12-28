import { GitPullRequest } from "lucide-react";
import { t, type AgentInfo, type AgentTaskInfo } from "@nootion/shared";
import { blockedText, forPeople, groupTasks, holdersOf, isRounds, progressText, stageOf, STAGES, type AgentSpace, type Stage } from "./data";
import { AgentMark, Ago, clock, holdsBack, PriorityMark, quotaText } from "./parts";

const PROJECT_COLORS = ["#2563eb", "#0d9488", "#c2410c", "#7c3aed", "#be185d", "#4d7c0f", "#0369a1", "#a16207"];
/** Always the same one for a project, so that it is told at a glance among others. */
export const projectColor = (id: string) => PROJECT_COLORS[[...id].reduce((n, c) => (n * 31 + c.charCodeAt(0)) >>> 0, 7) % PROJECT_COLORS.length]!;

const LANE: Record<Stage, string> = { todo: "text-dim", active: "text-link", attention: "text-bad", review: "text-warn", closed: "text-dim" };

/** The tasks still open in lanes, by who has to move next. */
export function Board({ tasks, spaces, inProject }: { tasks: AgentTaskInfo[]; spaces: AgentSpace[]; inProject: boolean }) {
  const groups = groupTasks(tasks, spaces[0]?.userId);
  return (
    <div className="grid items-start gap-x-5 gap-y-8 @2xl:grid-cols-2 @5xl:grid-cols-4" data-board>
      {STAGES.filter((stage) => stage !== "closed").map((stage) => (
        <section
          key={stage}
          aria-label={t(`agents.group.${stage}`)}
          className={`min-w-0 ${groups[stage].length ? "" : "@max-2xl:hidden"}`}
          data-stage={stage}
          data-count={groups[stage].length}
        >
          <h2 className="mb-3 flex items-baseline gap-2 text-[17px] font-semibold tracking-tight">
            {t(`agents.group.${stage}`)}
            <span className={`tabular-nums ${stage === "attention" && groups[stage].length ? "text-bad" : "text-dim"}`}>{groups[stage].length}</span>
          </h2>
          <div className="space-y-3">
            {groups[stage].map((task) => (
              <TaskCard key={task.id} task={task} space={spaces.find((s) => s.spaceId === task.spaceId)!} place={!inProject} />
            ))}
            {!groups[stage].length && <div className="h-24 rounded-[18px] bg-fill/50" aria-hidden />}
          </div>
        </section>
      ))}
    </div>
  );
}

/** What a task waits for, whoever it is; empty while it goes its way. */
function whyWaiting(task: AgentTaskInfo, userId: string, on: AgentInfo[]): string {
  const mine = task.invited.find((i) => i.ownerUserId === userId);
  if (mine) return t("agents.invite.yours", { owner: task.ownerName ?? task.createdByName ?? "", agent: mine.name });
  const { openQuestion: asked } = task;
  if (asked && !["done", "cancelled"].includes(task.status)) {
    if (!forPeople(asked)) return t("agents.question.asked", { name: asked.question.askedName ?? "" });
    return isRounds(asked.body) ? t("agents.question.rounds") : asked.body;
  }
  if (task.blockedReason && ["blocked", "failed"].includes(task.status)) {
    const back =
      task.waitsFor === "quota" && task.resumesAt && new Date(task.resumesAt) > new Date() ? t("agents.quota.until", { time: clock(task.resumesAt) }) : "";
    return [blockedText(task.blockedReason), back].filter(Boolean).join(" · ");
  }
  const other = !task.assigneeAgentIds.length && task.invited[0];
  if (other) return t("agents.invite.waiting", { owner: other.ownerName, agent: other.name });
  // Given to those who take nothing new on for now.
  const held = task.status === "todo" && on.length && on.every(holdsBack) ? on[0]! : null;
  return held ? `${held.name} · ${quotaText(held.quota, held.scope === "conversation")}` : "";
}

/** Where a task stands, in a few words, and how that looks. */
export function standing(task: AgentTaskInfo, space: Pick<AgentSpace, "allAgents" | "userId">): { says: string; color: string } {
  const stage = stageOf(task, space.userId);
  const on = space.allAgents.filter((a) => holdersOf(task).includes(a.id));
  const reason = whyWaiting(task, space.userId, on);
  const says = reason || (stage === "active" && progressText(task.progressNote)) || t(`agents.status.${task.status}`);
  const color =
    task.status === "done" ? "text-good" : task.status === "blocked" && stage !== "attention" ? "text-warn" : stage === "active" ? "text-dim" : LANE[stage];
  return { says: says.replace(/`|\*\*/g, ""), color };
}

export function Progress({ percent }: { percent: number }) {
  return (
    <span className="block h-1 overflow-hidden rounded-full bg-fill" role="progressbar" aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100}>
      <span className="block h-full rounded-full bg-accent transition-[width]" style={{ width: `${percent}%` }} />
    </span>
  );
}

export function TaskCard({ task, space, place }: { task: AgentTaskInfo; space: AgentSpace; place: boolean }) {
  const { allAgents, openTask, userId } = space;
  const stage = stageOf(task, userId);
  const theirs = !!task.ownerUserId && task.ownerUserId !== userId;
  const reviewer = stage === "review" ? allAgents.find((a) => a.id === task.reviewerAgentId) : undefined;
  const on = reviewer ? [reviewer] : allAgents.filter((a) => holdersOf(task).includes(a.id));
  const { says, color } = standing(task, space);
  const pr = task.prUrl?.match(/\/(?:pull|merge_requests)\/(\d+)/)?.[1];
  return (
    <button
      type="button"
      onClick={() => openTask(task.id)}
      data-list-item={task.id}
      className="block w-full rounded-[18px] bg-card p-4 text-left transition-shadow outline-none hover:shadow-[0_6px_24px_rgb(0_0_0/0.09)] focus-visible:ring-2 focus-visible:ring-accent"
    >
      {(place || theirs) && (
        <span className="mb-1.5 flex items-center gap-1.5 text-[13px] text-dim">
          {place && (
            <>
              {task.project && <span className="size-2 shrink-0 rounded-full" style={{ background: projectColor(task.project.id) }} />}
              <span className="truncate">{task.project?.name ?? space.name}</span>
            </>
          )}
          {theirs && task.ownerName && <span className={`truncate ${place ? "ml-auto" : ""}`}>{task.ownerName}</span>}
        </span>
      )}
      <span className="flex items-start gap-2">
        <span
          className={`line-clamp-3 min-w-0 flex-1 text-[16px] leading-snug font-semibold [overflow-wrap:anywhere] ${task.status === "cancelled" ? "text-dim line-through" : ""}`}
        >
          {task.title}
        </span>
        {(task.priority === "urgent" || task.priority === "high") && (
          <span className="flex pt-1">
            <PriorityMark priority={task.priority} />
          </span>
        )}
      </span>
      <span className={`mt-1.5 line-clamp-2 text-[14px] leading-snug [overflow-wrap:anywhere] ${color}`}>{says}</span>
      {stage === "active" && task.progressPercent !== null && (
        <span className="mt-3 block" title={`${task.progressPercent}%`}>
          <Progress percent={task.progressPercent} />
        </span>
      )}
      <span className="mt-3 flex items-center gap-2 text-[13px] text-dim">
        {on.length > 0 && (
          <span className="flex min-w-0 items-center gap-1.5" title={on.map((a) => a.name).join(", ")}>
            {on.slice(0, 4).map((a) => (
              <AgentMark key={a.id} kind={a.kind} size={16} />
            ))}
            {on.length === 1 && (
              <span className="truncate">
                {reviewer && `${t("agents.task.reviewer")} `}
                {on[0]!.name}
              </span>
            )}
          </span>
        )}
        {pr && (
          <span className="flex shrink-0 items-center gap-1">
            <GitPullRequest size={13} />#{pr}
          </span>
        )}
        <Ago at={task.updatedAt} className="ml-auto shrink-0" />
      </span>
    </button>
  );
}
