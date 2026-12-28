import { useState } from "react";
import { GitPullRequest, Inbox } from "lucide-react";
import { t, type AgentInfo, type AgentTaskInfo } from "@nootion/shared";
import { blockedText, forPeople, groupTasks, holdersOf, isRounds, progressText, stageOf, STAGES, type AgentSpace, type Stage } from "./data";
import { AgentMark, Ago, clock, holdsBack, PriorityMark, quotaText } from "./parts";

const PROJECT_COLORS = ["#2563eb", "#0d9488", "#c2410c", "#7c3aed", "#be185d", "#4d7c0f", "#0369a1", "#a16207"];
/** Always the same one for a project, so that it is told at a glance among others. */
export const projectColor = (id: string) => PROJECT_COLORS[[...id].reduce((n, c) => (n * 31 + c.charCodeAt(0)) >>> 0, 7) % PROJECT_COLORS.length]!;

const LANE: Record<Stage, string> = { todo: "text-dim", active: "text-link", attention: "text-bad", review: "text-warn", closed: "text-dim" };
const LANE_DOT: Record<Stage, string> = { todo: "bg-dim/55", active: "bg-accent", attention: "bg-bad", review: "bg-warn", closed: "bg-dim/40" };
const OPEN_STAGES = STAGES.filter((s): s is Exclude<Stage, "closed"> => s !== "closed");

/** The tasks still open in full-height bounded lanes, independently scrollable so adding/removing cards never shifts the page. */
export function Board({ tasks, spaces, inProject }: { tasks: AgentTaskInfo[]; spaces: AgentSpace[]; inProject: boolean }) {
  const groups = groupTasks(tasks, spaces[0]?.userId);
  const [mobileStage, setMobileStage] = useState<Exclude<Stage, "closed">>(() =>
    groups.attention.length ? "attention" : groups.active.length ? "active" : groups.review.length ? "review" : "todo",
  );

  const renderLane = (stage: Exclude<Stage, "closed">, mobile = false) => {
    const items = groups[stage];
    const urgent = stage === "attention" && items.length > 0;
    return (
      <section
        key={stage}
        aria-label={t(`agents.group.${stage}`)}
        className={`flex min-h-0 min-w-0 flex-col overflow-hidden rounded-2xl border border-line bg-card/55 dark:bg-card/35 ${mobile ? "h-full" : ""}`}
        data-stage={stage}
        data-count={items.length}
      >
        <div className="flex shrink-0 items-center gap-2 border-b border-line/70 px-3.5 py-2.5">
          <span className={`size-2 shrink-0 rounded-full ${LANE_DOT[stage]}`} aria-hidden />
          <h2 className="min-w-0 flex-1 truncate text-[14px] font-semibold tracking-tight text-ink">{t(`agents.group.${stage}`)}</h2>
          <span
            className={`rounded-full px-2 py-0.5 text-[12px] font-medium tabular-nums ${
              urgent ? "bg-bad/12 text-bad" : "bg-fill text-dim"
            }`}
          >
            {items.length}
          </span>
        </div>
        <div className="min-h-0 flex-1 space-y-2.5 overflow-y-auto overscroll-contain p-2.5">
          {items.length > 0 ? (
            items.map((task) => <TaskCard key={task.id} task={task} space={spaces.find((s) => s.spaceId === task.spaceId)!} place={!inProject} />)
          ) : (
            <div className="flex h-full min-h-32 flex-col items-center justify-center gap-1.5 rounded-xl border border-dashed border-line/80 px-4 py-6 text-center text-[13px] text-dim/70">
              <Inbox size={18} strokeWidth={1.6} className="opacity-60" />
              <span>{t("agents.board.empty")}</span>
            </div>
          )}
        </div>
      </section>
    );
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden p-3.5 @3xl:p-5" data-board>
      {/* Mobile stage switcher (< @2xl): one clean scrollable lane at a time */}
      <div className="mb-3 flex shrink-0 items-center gap-1.5 overflow-x-auto pb-0.5 @2xl:hidden" role="tablist">
        {OPEN_STAGES.map((stage) => {
          const active = mobileStage === stage;
          const count = groups[stage].length;
          return (
            <button
              key={stage}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => setMobileStage(stage)}
              className={`inline-flex shrink-0 items-center gap-1.5 rounded-full px-3 py-1.5 text-[13px] font-medium whitespace-nowrap transition-colors ${
                active ? "bg-ink text-card" : "bg-card border border-line text-dim hover:text-ink"
              }`}
            >
              <span className={`size-1.5 rounded-full ${active ? "bg-card" : LANE_DOT[stage]}`} />
              <span>{t(`agents.group.${stage}`)}</span>
              <span className={`tabular-nums ${active ? "opacity-80" : stage === "attention" && count ? "text-bad" : "text-dim"}`}>{count}</span>
            </button>
          );
        })}
      </div>
      <div className="min-h-0 flex-1 @2xl:hidden">{renderLane(mobileStage, true)}</div>

      {/* Desktop / tablet grid (@2xl+): all 4 lanes visible and independently scrollable */}
      <div className="hidden min-h-0 flex-1 gap-3.5 @2xl:grid @2xl:grid-cols-2 @5xl:grid-cols-4">
        {OPEN_STAGES.map((stage) => renderLane(stage))}
      </div>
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
  const isAttention = stage === "attention";
  return (
    <button
      type="button"
      onClick={() => openTask(task.id)}
      data-list-item={task.id}
      className="block w-full rounded-xl border border-line/80 bg-card p-3.5 text-left shadow-[0_1px_2px_rgb(0_0_0/0.04)] transition-all outline-none hover:border-ink/20 hover:shadow-[0_4px_14px_rgb(0_0_0/0.07)] focus-visible:ring-2 focus-visible:ring-accent"
    >
      {(place || theirs) && (
        <span className="mb-1.5 flex items-center gap-1.5 text-[12px] text-dim">
          {place && (
            <>
              {task.project && <span className="size-1.5 shrink-0 rounded-full" style={{ background: projectColor(task.project.id) }} />}
              <span className="truncate">{task.project?.name ?? space.name}</span>
            </>
          )}
          {theirs && task.ownerName && <span className={`truncate ${place ? "ml-auto" : ""}`}>{task.ownerName}</span>}
        </span>
      )}
      <span className="flex items-start gap-2">
        <span
          className={`line-clamp-2 min-w-0 flex-1 text-[15px] leading-snug font-semibold [overflow-wrap:anywhere] ${task.status === "cancelled" ? "text-dim line-through" : "text-ink"}`}
        >
          {task.title}
        </span>
        {(task.priority === "urgent" || task.priority === "high") && (
          <span className="flex pt-0.5">
            <PriorityMark priority={task.priority} />
          </span>
        )}
      </span>
      <span
        className={`mt-2 line-clamp-2 block text-[13px] leading-snug [overflow-wrap:anywhere] ${
          isAttention ? "rounded-lg bg-bad/6 px-2.5 py-1.5 text-bad" : color
        }`}
      >
        {says}
      </span>
      {stage === "active" && task.progressPercent !== null && (
        <span className="mt-2.5 block" title={`${task.progressPercent}%`}>
          <Progress percent={task.progressPercent} />
        </span>
      )}
      <span className="mt-2.5 flex items-center gap-2 border-t border-line/50 pt-2 text-[12px] text-dim">
        {on.length > 0 && (
          <span className="flex min-w-0 items-center gap-1.5" title={on.map((a) => a.name).join(", ")}>
            {on.slice(0, 4).map((a) => (
              <AgentMark key={a.id} kind={a.kind} size={15} />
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
            <GitPullRequest size={12} />#{pr}
          </span>
        )}
        <Ago at={task.updatedAt} className="ml-auto shrink-0" />
      </span>
    </button>
  );
}
