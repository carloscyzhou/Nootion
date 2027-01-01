import { useMemo, useState, type ReactNode } from "react";
import { GitPullRequest, MessageSquareText, Pause, X } from "lucide-react";
import { t, type AgentChatInfo, type AgentInfo, type AgentTaskInfo } from "@nootion/shared";
import { Avatar } from "../components/Avatar";
import { SkeletonBar } from "../components/Skeleton";
import { useUserDirectory } from "../lib/queries";
import { getTabs, openInTab } from "../lib/tabs";
import { Badge } from "../ui/badge";
import { Progress as Bar } from "../ui/progress";
import { blockedText, forPeople, groupTasks, heldUp, holdersOf, isRounds, progressText, stageOf, STAGES, useAgentAction, type AgentSpace, type Stage } from "./data";
import { LazyScroll } from "./LazyScroll";
import { useMobileHeader } from "./mobileHeader";
import { buildAgentsPath } from "./pane";
import { AgentMark, agentState, Ago, clock, holdsBack, IconButton, isFull, LastSign, loadOf, PriorityMark, quotaText } from "./parts";
import { fmtTokens } from "./Usage";

const PROJECT_COLORS = ["#2563eb", "#0d9488", "#c2410c", "#7c3aed", "#be185d", "#4d7c0f", "#0369a1", "#a16207"];
/** Always the same one for a project, so that it is told at a glance among others. */
export const projectColor = (id: string, color?: string | null) => color ?? PROJECT_COLORS[[...id].reduce((n, c) => (n * 31 + c.charCodeAt(0)) >>> 0, 7) % PROJECT_COLORS.length]!;

const LANE: Record<Stage, string> = { todo: "text-dim", active: "text-link", attention: "text-bad", review: "text-warn", closed: "text-dim" };
const LANE_DOT: Record<Stage, string> = { todo: "bg-dim/55", active: "bg-accent", attention: "bg-bad", review: "bg-warn", closed: "bg-dim/40" };
type OpenStage = Exclude<Stage, "closed">;
const OPEN_STAGES = STAGES.filter((s): s is OpenStage => s !== "closed");

const BOARD = "flex h-full min-h-0 flex-1 flex-col overflow-hidden px-3 pt-1.5 pb-3 @3xl:px-6 @3xl:pt-2 @3xl:pb-6";
/** Rows of the same height whatever is in them: all lanes end at the same line, empty ones too. */
const LANES = "hidden min-h-0 flex-1 gap-4 @2xl:grid @2xl:grid-cols-2 @2xl:grid-rows-2 @4xl:grid-cols-4 @4xl:grid-rows-1";
const LANE_ROWS = "min-h-0 flex-1 space-y-2 px-2 pb-2";
const LANE_BODY = `${LANE_ROWS} overflow-hidden`;
/** Every card is as tall, with or without a project, a second line or a progress bar. */
const CARD = "flex h-44 w-full flex-col rounded-xl bg-card p-4 text-left";

function Lane({ stage, count, children }: { stage: OpenStage; count: ReactNode; children: ReactNode }) {
  return (
    <section aria-label={t(`agents.group.${stage}`)} className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden rounded-2xl bg-fill" data-stage={stage}>
      <div className="flex h-12 shrink-0 items-center gap-2 px-4">
        <span className={`size-2 shrink-0 rounded-full ${LANE_DOT[stage]}`} aria-hidden />
        <h2 className="min-w-0 flex-1 truncate text-sm font-semibold text-ink">{t(`agents.group.${stage}`)}</h2>
        {count}
      </div>
      {children}
    </section>
  );
}

/** The board while it loads: the same lanes, with cards as tall as those that come. */
export function BoardSkeleton() {
  const lane = (stage: OpenStage) => (
    <Lane key={stage} stage={stage} count={<SkeletonBar className="h-5 w-6" />}>
      <div className={LANE_BODY}>
        {[0, 1].map((i) => (
          <div key={i} className={CARD}>
            <SkeletonBar className="h-3 w-16" />
            <SkeletonBar className="mt-4 h-3 w-full" />
            <SkeletonBar className="mt-2 h-3 w-2/3" />
            <SkeletonBar className="mt-auto h-3 w-1/2" />
          </div>
        ))}
      </div>
    </Lane>
  );
  return (
    <div className={BOARD}>
      <div className="mb-3 flex h-9 shrink-0 gap-2 overflow-hidden @2xl:hidden">
        {OPEN_STAGES.map((stage) => (
          <SkeletonBar key={stage} className="h-9 w-24 shrink-0" />
        ))}
      </div>
      <div className="min-h-0 flex-1 @2xl:hidden">{lane("todo")}</div>
      <div className={LANES}>{OPEN_STAGES.map(lane)}</div>
    </div>
  );
}

export interface BoardUserFilter {
  mode: "all" | "mine" | "selected";
  userIds: string[];
}

export const DEFAULT_BOARD_USER_FILTER: BoardUserFilter = { mode: "all", userIds: [] };

const BOARD_FILTER_STORAGE_PREFIX = "nootion-board-user-filter:";

export function loadBoardUserFilter(scopeKey: string): BoardUserFilter {
  try {
    const raw = localStorage.getItem(`${BOARD_FILTER_STORAGE_PREFIX}${scopeKey}`);
    if (!raw) return DEFAULT_BOARD_USER_FILTER;
    const parsed = JSON.parse(raw) as Partial<BoardUserFilter>;
    const mode = parsed.mode === "mine" || parsed.mode === "selected" ? parsed.mode : "all";
    const userIds = Array.isArray(parsed.userIds) ? parsed.userIds.filter((x): x is string => typeof x === "string") : [];
    return mode === "selected" && !userIds.length ? DEFAULT_BOARD_USER_FILTER : { mode, userIds };
  } catch {
    return DEFAULT_BOARD_USER_FILTER;
  }
}

export function saveBoardUserFilter(scopeKey: string, filter: BoardUserFilter): void {
  try {
    localStorage.setItem(`${BOARD_FILTER_STORAGE_PREFIX}${scopeKey}`, JSON.stringify(filter));
  } catch {
    // Ignore storage quota / privacy mode failures.
  }
}

/** Filters tasks by user selection (all / mine / multi-selected user IDs). */
export function filterTasksByUser(tasks: AgentTaskInfo[], filter: BoardUserFilter, currentUserId?: string): AgentTaskInfo[] {
  if (filter.mode === "all") return tasks;
  if (filter.mode === "mine") return currentUserId ? tasks.filter((x) => x.ownerUserId === currentUserId) : tasks;
  if (!filter.userIds.length) return tasks;
  const set = new Set(filter.userIds);
  return tasks.filter((x) => !!x.ownerUserId && set.has(x.ownerUserId));
}

/** Computes deduplicated in-progress and blocked/attention counts for the Board tab badge. */
export function boardTabCounts(
  tasks: AgentTaskInfo[],
  activeChats: AgentChatInfo[],
  _currentUserId?: string,
): { inProgress: number; blocked: number } {
  const uniqueTasks = new Map<string, AgentTaskInfo>();
  for (const task of tasks) uniqueTasks.set(task.id, task);
  const list = [...uniqueTasks.values()];
  const uniqueChatIds = new Set(activeChats.map((c) => c.id));
  const { blocked: heldBlocked, asking } = heldUp(list);
  const blocked = heldBlocked + asking;
  let inProgress = uniqueChatIds.size;
  for (const task of list) {
    if (["blocked", "failed"].includes(task.status)) continue;
    if (task.openQuestion && forPeople(task.openQuestion)) continue;
    if (stageOf(task) === "active") inProgress += 1;
  }
  return { inProgress, blocked };
}

/** What the agents work on, by who has to move next; each lane scrolls by itself. */
export function Board({
  tasks,
  activeChats = [],
  spaces,
  inProject,
  projectId,
  onOpenChat,
  userFilter,
  onUserFilterChange,
}: {
  tasks: AgentTaskInfo[];
  activeChats?: AgentChatInfo[];
  spaces: AgentSpace[];
  inProject: boolean;
  projectId?: string | null;
  onOpenChat?: (chat: AgentChatInfo) => void;
  userFilter?: BoardUserFilter;
  onUserFilterChange?: (next: BoardUserFilter) => void;
}) {
  const currentUserId = spaces[0]?.userId;
  const mobileHeader = useMobileHeader();
  const users = useUserDirectory();
  const userById = useMemo(() => new Map((users.data ?? []).map((u) => [u.id, u])), [users.data]);
  const [localFilter, setLocalFilter] = useState<BoardUserFilter>(DEFAULT_BOARD_USER_FILTER);
  const activeFilter = userFilter ?? localFilter;
  const setFilter = (next: BoardUserFilter) => {
    if (onUserFilterChange) onUserFilterChange(next);
    else setLocalFilter(next);
  };

  const owners = useMemo(() => {
    const seen = new Map<string, { id: string; name: string; avatarUrl?: string | null }>();
    for (const task of tasks) {
      if (!task.ownerUserId || seen.has(task.ownerUserId)) continue;
      const u = userById.get(task.ownerUserId);
      const name = u?.name ?? task.ownerName ?? task.ownerUserId.slice(0, 8);
      seen.set(task.ownerUserId, { id: task.ownerUserId, name, avatarUrl: u?.avatarUrl });
    }
    return [...seen.values()];
  }, [tasks, userById]);

  const visibleTasks = useMemo(() => filterTasksByUser(tasks, activeFilter, currentUserId), [tasks, activeFilter, currentUserId]);
  const visibleChats = useMemo(() => {
    if (activeFilter.mode === "all") return activeChats;
    if (activeFilter.mode === "mine") return activeChats.filter((c) => !c.readOnly);
    if (!activeFilter.userIds.length) return activeChats;
    return currentUserId && activeFilter.userIds.includes(currentUserId) ? activeChats.filter((c) => !c.readOnly) : [];
  }, [activeChats, activeFilter, currentUserId]);

  const toggleOwner = (ownerId: string) => {
    if (activeFilter.mode === "selected") {
      const exists = activeFilter.userIds.includes(ownerId);
      const nextIds = exists ? activeFilter.userIds.filter((id) => id !== ownerId) : [...activeFilter.userIds, ownerId];
      setFilter(nextIds.length ? { mode: "selected", userIds: nextIds } : DEFAULT_BOARD_USER_FILTER);
    } else {
      setFilter({ mode: "selected", userIds: [ownerId] });
    }
  };

  const groups = groupTasks(visibleTasks, currentUserId);
  const [mobileStage, setMobileStage] = useState<OpenStage>(() =>
    groups.attention.length ? "attention" : groups.active.length + visibleChats.length ? "active" : groups.review.length ? "review" : "todo",
  );

  const renderLane = (stage: OpenStage, place: string) => {
    const items = groups[stage];
    const chatsHere = stage === "active" ? visibleChats : [];
    const totalCount = items.length + chatsHere.length;
    return (
      <Lane key={stage} stage={stage} count={<Badge variant={stage === "attention" && totalCount ? "bad" : "neutral"}>{totalCount}</Badge>}>
        {totalCount > 0 ? (
          <LazyScroll
            name={`${place}:${stage}:${inProject ? (projectId ?? tasks[0]?.project?.id ?? "project") : "all"}`}
            total={totalCount}
            onScrollTop={place === "lane" ? (top, metrics) => mobileHeader.reportScroll(top, metrics) : undefined}
            className={LANE_ROWS}
          >
            {(shown) => (
              <>
                {chatsHere.slice(0, shown).map((chat) => {
                  const sp = spaces.find((s) => s.spaceId === chat.spaceId);
                  return sp ? <ActiveChatCard key={`chat:${chat.id}`} chat={chat} space={sp} place={!inProject} onOpen={onOpenChat} /> : null;
                })}
                {items
                  .slice(0, Math.max(0, shown - chatsHere.length))
                  .map((task) => (
                    <TaskCard
                      key={task.id}
                      task={task}
                      space={spaces.find((s) => s.spaceId === task.spaceId)!}
                      place={!inProject}
                      ownerAvatarUrl={task.ownerUserId ? userById.get(task.ownerUserId)?.avatarUrl : undefined}
                      onFilterOwner={toggleOwner}
                    />
                  ))}
              </>
            )}
          </LazyScroll>
        ) : (
          <p className="flex min-h-0 flex-1 items-center justify-center pb-12 text-sm text-dim">{t("agents.board.empty")}</p>
        )}
      </Lane>
    );
  };

  return (
    <div className={BOARD} data-board>
      {/* User filter bar: All / Mine / Multi-select owner avatars / Clear */}
      {owners.length > 0 && (
        <div
          className={`mb-1.5 flex h-8 shrink-0 items-center gap-1 overflow-x-auto [scrollbar-width:none] ${mobileHeader.compact ? "max-md:hidden" : ""}`}
          data-board-user-filter
        >
          <button
            type="button"
            aria-pressed={activeFilter.mode === "all"}
            onClick={() => setFilter(DEFAULT_BOARD_USER_FILTER)}
            data-filter-mode="all"
            className={`inline-flex h-7 max-md:h-8 shrink-0 items-center rounded-full px-2.5 text-xs font-medium whitespace-nowrap transition-colors outline-none focus-visible:ring-2 focus-visible:ring-accent ${
              activeFilter.mode === "all" ? "bg-ink text-card" : "bg-fill text-dim hover:text-ink"
            }`}
          >
            {t("agents.board.filter.all")}
          </button>
          {currentUserId && (
            <button
              type="button"
              aria-pressed={activeFilter.mode === "mine"}
              onClick={() => setFilter({ mode: "mine", userIds: [] })}
              data-filter-mode="mine"
              className={`inline-flex h-7 max-md:h-8 shrink-0 items-center rounded-full px-2.5 text-xs font-medium whitespace-nowrap transition-colors outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                activeFilter.mode === "mine" ? "bg-ink text-card" : "bg-fill text-dim hover:text-ink"
              }`}
            >
              {t("agents.board.filter.mine")}
            </button>
          )}
          <span className="mx-0.5 h-4 w-px shrink-0 bg-line" aria-hidden />
          {owners.map((owner) => {
            const selected = activeFilter.mode === "selected" && activeFilter.userIds.includes(owner.id);
            return (
              <button
                key={owner.id}
                type="button"
                aria-pressed={selected}
                title={owner.name}
                aria-label={owner.name}
                onClick={() => toggleOwner(owner.id)}
                data-filter-user={owner.id}
                className={`inline-flex h-7 max-md:h-8 shrink-0 items-center gap-1 rounded-full pr-2 pl-0.5 text-xs font-medium whitespace-nowrap transition-colors outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                  selected ? "bg-accent text-white" : "bg-fill text-ink hover:bg-fill-hover"
                }`}
              >
                <Avatar name={owner.name} url={owner.avatarUrl} size={18} />
                <span className="max-w-24 truncate">{owner.name}</span>
              </button>
            );
          })}
          {activeFilter.mode !== "all" && (
            <button
              type="button"
              onClick={() => setFilter(DEFAULT_BOARD_USER_FILTER)}
              title={t("agents.board.filter.clear")}
              aria-label={t("agents.board.filter.clear")}
              data-filter-clear=""
              className="inline-flex size-7 max-md:size-8 shrink-0 items-center justify-center rounded-full bg-fill text-dim outline-none hover:bg-fill-hover hover:text-ink focus-visible:ring-2 focus-visible:ring-accent"
            >
              <X size={14} />
            </button>
          )}
        </div>
      )}

      {/* On a phone: one lane at a time */}
      <div
        className={`mb-3 flex h-9 shrink-0 items-center gap-2 overflow-x-auto [scrollbar-width:none] @2xl:hidden ${mobileHeader.compact ? "max-md:hidden" : ""}`}
        role="tablist"
      >
        {OPEN_STAGES.map((stage) => {
          const active = mobileStage === stage;
          const count = groups[stage].length + (stage === "active" ? visibleChats.length : 0);
          return (
            <button
              key={stage}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => setMobileStage(stage)}
              className={`inline-flex h-9 shrink-0 items-center gap-2 rounded-full px-3 text-sm font-medium whitespace-nowrap transition-colors outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset ${
                active ? "bg-ink text-card" : "bg-fill text-dim hover:text-ink"
              }`}
            >
              {t(`agents.group.${stage}`)}
              <span className={`tabular-nums ${!active && stage === "attention" && count ? "text-bad" : ""}`}>{count}</span>
            </button>
          );
        })}
      </div>
      <div className="min-h-0 flex-1 @2xl:hidden">{renderLane(mobileStage, "lane")}</div>
      <div className={LANES}>{OPEN_STAGES.map((stage) => renderLane(stage, "board"))}</div>
    </div>
  );
}

/** What a task waits for, whoever it is; empty while it goes its way. */
function whyWaiting(task: AgentTaskInfo, userId: string, on: AgentInfo[], tasks: AgentTaskInfo[]): string {
  const mine = task.invited.find((i) => i.ownerUserId === userId);
  if (mine) return t("agents.invite.yours", { owner: task.ownerName ?? task.createdByName ?? "", agent: mine.name });
  if (task.status === "paused" && task.paused) return t("agents.task.pausedBy", { name: task.paused.byName, time: clock(task.paused.at) });
  if (task.status === "handoff_pending") return t("agents.handoff.waiting", { name: task.pendingHandoffToName ?? "" });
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
  if (held) return `${held.name} · ${quotaText(held.quota, held.scope === "conversation")}`;
  // Or who do as many as they may, also one of theirs that was let go on.
  const waits = task.status === "todo" || (["claimed", "in_progress"].includes(task.status) && !on.some((a) => a.runningTaskIds.includes(task.id)));
  // Not while it waits for other tasks: room wouldn't help it.
  const ready = !tasks.some((x) => task.dependsOn.includes(x.id) && x.status !== "done");
  const full = waits && ready && on.length && on.every((a) => a.scope === "global" && (isFull(a) || holdsBack(a))) ? on.find(isFull) : undefined;
  return full ? t("agents.board.full", { name: full.name, load: loadOf(full) }) : "";
}

/** Where a task stands, in a few words, and how that looks. */
export function standing(task: AgentTaskInfo, space: Pick<AgentSpace, "allAgents" | "userId" | "tasks">): { says: string; color: string; waits: boolean } {
  const stage = stageOf(task, space.userId);
  const on = space.allAgents.filter((a) => holdersOf(task).includes(a.id));
  const reason = whyWaiting(task, space.userId, on, space.tasks);
  const reviewing = task.status === "in_review" && space.allAgents.some((a) => a.id === task.reviewerAgentId && a.runningTaskIds.includes(task.id));
  const says = (task.status === "proposed" && t("agents.task.proposalReason", { name: task.createdByName || t("agents.someone") })) || reason || (reviewing && t("agents.status.reviewing")) || (stage === "active" && progressText(task.progressNote)) || t(`agents.status.${task.status}`);
  const color =
    task.status === "done" ? "text-good" : task.status === "paused" || (task.status === "blocked" && stage !== "attention") ? "text-warn" : stage === "active" ? "text-dim" : LANE[stage];
  return { says: says.replace(/`|\*\*/g, ""), color, waits: !!reason };
}

/** The steps done of those there are, or the percentage its agent told when it named none. */
const howFar = ({ steps, progressPercent }: AgentTaskInfo) =>
  steps.length ? t("agents.steps", { done: steps.filter((s) => s.done).length, total: steps.length }) : progressPercent !== null ? `${progressPercent}%` : "";

/** How far a task is, as a bar and in words. */
export function TaskProgress({ task }: { task: AgentTaskInfo }) {
  const percent = task.steps.length ? Math.round(100 * task.steps.filter((s) => s.done).length / task.steps.length) : task.progressPercent;
  return (
    <span className="flex h-4 w-full shrink-0 items-center gap-2 text-xs text-dim tabular-nums">
      {percent !== null && (
        <>
          <Bar value={percent} className="min-w-0 flex-1" />
          <span className="shrink-0">{howFar(task)}</span>
        </>
      )}
    </span>
  );
}

/** Whether someone is at work on it now, so that signs of it are to be expected. */
/** A question put to the one who does the task doesn't stop the work; one they put to others does. */
export const isAtWork = (task: AgentTaskInfo) =>
  ["claimed", "in_progress"].includes(task.status) &&
  (!task.openQuestion || (!!task.assigneeAgentId && task.openQuestion.question.askedAgentId === task.assigneeAgentId));

export function TaskCard({
  task,
  space,
  place,
  ownerAvatarUrl,
  onFilterOwner,
}: {
  task: AgentTaskInfo;
  space: AgentSpace;
  place: boolean;
  ownerAvatarUrl?: string | null;
  onFilterOwner?: (ownerUserId: string) => void;
}) {
  const { allAgents, openTask, userId } = space;
  const stage = stageOf(task, userId);
  const theirs = !!task.ownerUserId && task.ownerUserId !== userId;
  const ownerDisplay = task.ownerName ?? task.initiatorName ?? null;
  const reviewer = stage === "review" ? allAgents.find((a) => a.id === task.reviewerAgentId) : undefined;
  const on = reviewer ? [reviewer] : allAgents.filter((a) => holdersOf(task).includes(a.id));
  const { says, color, waits } = standing(task, space);
  const atWork = isAtWork(task) && !waits;
  const pr = task.prUrl?.match(/\/(?:pull|merge_requests)\/(\d+)/)?.[1];
  return (
    <button
      type="button"
      onClick={(e) => {
        if (getTabs().enabled && (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey) {
          e.preventDefault();
          openInTab(buildAgentsPath({ project: task.project?.id ?? null, task: task.id }));
          return;
        }
        openTask(task.id);
      }}
      onMouseDown={(e) => {
        if (getTabs().enabled && e.button === 1) e.preventDefault();
      }}
      onAuxClick={(e) => {
        if (getTabs().enabled && e.button === 1) {
          e.preventDefault();
          openInTab(buildAgentsPath({ project: task.project?.id ?? null, task: task.id }));
        }
      }}
      data-list-item={task.id}
      className={`${CARD} transition-colors outline-none ring-inset hover:ring-1 hover:ring-dim/40 focus-visible:ring-2 focus-visible:ring-accent`}
    >
      <span className="flex h-4 w-full shrink-0 items-center gap-2 text-xs text-dim">
        {place && task.project && <span className="size-2 shrink-0 rounded-full" style={{ background: projectColor(task.project.id, task.project.color) }} />}
        {place && <span className="truncate">{task.project?.name ?? space.name}</span>}
        {theirs && task.ownerName && <span className="truncate">{task.ownerName}</span>}
        <span className="ml-auto flex shrink-0">
          <PriorityMark priority={task.priority} />
        </span>
      </span>
      <span
        className={`mt-2 line-clamp-2 h-10 shrink-0 text-sm font-semibold [overflow-wrap:anywhere] ${task.status === "cancelled" ? "text-dim line-through" : "text-ink"}`}
        title={task.title}
      >
        {task.title}
      </span>
      {atWork ? (
        <span className="mt-1 block h-8 w-full shrink-0 text-xs">
          <span className={`block truncate ${color}`} title={says}>
            {says}
          </span>
          <LastSign task={task} />
        </span>
      ) : (
        <span className={`mt-1 line-clamp-2 h-8 shrink-0 text-xs [overflow-wrap:anywhere] ${color}`} title={says}>
          {says}
        </span>
      )}
      <span className="mt-auto block h-1 w-full shrink-0">{stage === "active" && task.progressPercent !== null && <Bar value={task.progressPercent} />}</span>
      <span className="mt-3 flex h-5 w-full shrink-0 items-center gap-2 text-xs text-dim">
        {task.ownerUserId && ownerDisplay && (
          <span
            role={onFilterOwner ? "button" : undefined}
            tabIndex={onFilterOwner ? 0 : undefined}
            title={ownerDisplay}
            aria-label={ownerDisplay}
            data-task-owner-avatar={task.ownerUserId}
            onClick={(e) => {
              if (!onFilterOwner || !task.ownerUserId) return;
              e.stopPropagation();
              onFilterOwner(task.ownerUserId);
            }}
            onKeyDown={(e) => {
              if (!onFilterOwner || !task.ownerUserId) return;
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                e.stopPropagation();
                onFilterOwner(task.ownerUserId);
              }
            }}
            className={`shrink-0 rounded-full outline-none ${onFilterOwner ? "cursor-pointer hover:ring-2 hover:ring-accent focus-visible:ring-2 focus-visible:ring-accent" : ""}`}
          >
            <Avatar name={ownerDisplay} url={ownerAvatarUrl} size={18} />
          </span>
        )}
        {stage === "review" && !reviewer && task.reviewerName ? (
          <span className="truncate" title={task.reviewerName}>
            {t(task.reviewChatTitle || task.sourceChatTitle ? "agents.task.reviewerChat" : "agents.task.reviewer")} {task.reviewChatTitle ?? task.sourceChatTitle ?? task.reviewerName}
          </span>
        ) : on.length > 0 && (
          <span className="flex min-w-0 items-center gap-2" title={on.map((a) => (a.revokedAt ? a.name : `${a.name} · ${agentState(a)}`)).join(", ")}>
            {on.slice(0, 4).map((a) => (
              <AgentMark key={a.id} kind={a.kind} size={16} agent={a.revokedAt ? undefined : a} title={a.name} />
            ))}
            {on.length === 1 && !pr && (
              <span className="truncate">
                {reviewer && `${t("agents.task.reviewer")} `}
                {on[0]!.name}
              </span>
            )}
            {on.length === 1 && !pr && !on[0]!.revokedAt && stage !== "closed" && (
              <span className="max-w-1/2 shrink-0 truncate" data-agent-state>
                {agentState(on[0]!)}
              </span>
            )}
            {on.length === 1 && ["active", "review"].includes(stage) && loadOf(on[0]!) && (
              <span className="shrink-0 tabular-nums" title={t("agents.atOnce.now")} data-load>
                {loadOf(on[0]!)}
              </span>
            )}
          </span>
        )}
        {pr && (
          <span className="flex shrink-0 items-center gap-1">
            <GitPullRequest size={12} />#{pr}
          </span>
        )}
        <span className="ml-auto shrink-0 tabular-nums">{atWork ? <span data-steps>{howFar(task)}</span> : <Ago at={task.updatedAt} />}</span>
      </span>
    </button>
  );
}

/** Lightweight entry for an actively running conversation in the active lane: distinct from task cards, never enters closed. */
export function ActiveChatCard({
  chat,
  space,
  place,
  onOpen,
}: {
  chat: AgentChatInfo;
  space: AgentSpace;
  place: boolean;
  onOpen?: (chat: AgentChatInfo) => void;
}) {
  const act = useAgentAction(chat.spaceId);
  const who = space.allAgents.find((a) => a.id === chat.agentId);
  const proj = chat.projectId ? space.projects.find((p) => p.id === chat.projectId) : null;
  const tokens = chat.tokensUsed ?? 0;

  return (
    <div
      className={`${CARD} border border-line transition-colors hover:border-dim/50`}
      data-active-chat-card={chat.id}
    >
      <div className="flex h-4 shrink-0 items-center gap-1.5 text-xs">
        <MessageSquareText size={13} className="shrink-0 text-accent" aria-hidden />
        <span className="shrink-0 font-medium text-dim">{t("agents.chat.runningBadge")}</span>
        {place && proj && (
          <span className="flex min-w-0 items-center gap-1 truncate text-dim">
            <span className="size-1.5 shrink-0 rounded-full" style={{ background: projectColor(proj.id, proj.color) }} />
            <span className="truncate">{proj.name}</span>
          </span>
        )}
        {space.canEdit && (
          <IconButton
            label={t("agents.task.pause")}
            disabled={act.isPending}
            onClick={(e) => {
              e.stopPropagation();
              act.mutate({ path: `/chats/${chat.id}/pause`, method: "POST" });
            }}
            className="ml-auto size-6 rounded-lg"
            data-pause-chat={chat.id}
          >
            <Pause size={13} />
          </IconButton>
        )}
      </div>
      <button
        type="button"
        onClick={(e) => {
          if (getTabs().enabled && (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey) {
            e.preventDefault();
            openInTab(buildAgentsPath({ project: chat.projectId, task: "chat", chat: chat.id }));
            return;
          }
          onOpen?.(chat);
        }}
        onMouseDown={(e) => {
          if (getTabs().enabled && e.button === 1) e.preventDefault();
        }}
        onAuxClick={(e) => {
          if (getTabs().enabled && e.button === 1) {
            e.preventDefault();
            openInTab(buildAgentsPath({ project: chat.projectId, task: "chat", chat: chat.id }));
          }
        }}
        className="mt-2 flex min-w-0 flex-1 flex-col text-left outline-none focus-visible:ring-2 focus-visible:ring-accent"
      >
        <span className="line-clamp-2 h-10 shrink-0 text-sm font-semibold text-ink [overflow-wrap:anywhere]" title={chat.title || t("agents.chat.new")}>
          {chat.title || t("agents.chat.new")}
        </span>
        <span className="mt-1 flex h-8 shrink-0 items-start gap-2 text-xs text-dim">
          <span className="min-w-0 truncate" title={chat.liveStatus || t("agents.chat.runningStatus")}>
            {chat.liveStatus || t("agents.chat.runningStatus")}
          </span>
          {chat.liveStatus && chat.liveToolCount ? (
            <span className="shrink-0 tabular-nums">{t("agents.activity.tools", { count: chat.liveToolCount })}</span>
          ) : null}
        </span>
      </button>
      <div className="mt-auto flex h-5 shrink-0 items-center gap-2 text-xs text-dim">
        {who && (
          <span className="flex min-w-0 items-center gap-1.5" title={`${who.name} · ${agentState(who)}`}>
            <AgentMark kind={who.kind} size={16} agent={who} title={`${who.name} · ${agentState(who)}`} />
            <span className="truncate">{who.name}</span>
            {loadOf(who) && (
              <span className="shrink-0 tabular-nums" title={t("agents.atOnce.now")} data-load>
                {loadOf(who)}
              </span>
            )}
          </span>
        )}
        <span className="ml-auto shrink-0 tabular-nums" data-chat-tokens>
          {tokens > 0 ? fmtTokens(tokens) : <Ago at={chat.updatedAt} />}
        </span>
      </div>
    </div>
  );
}
