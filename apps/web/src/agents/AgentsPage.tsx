import { visibleCli } from "./cliOrder";
import { Component, lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import { keepPreviousData, useQueries } from "@tanstack/react-query";
import {
  Archive,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  CircleHelp,
  Clock,
  Folder,
  GitBranch,
  Gauge,
  Layers,
  PanelLeftClose,
  PanelLeftOpen,
  Plug,
  Plus,
  ScrollText,
  Settings2,
  Sparkles,
  TriangleAlert,
  Users,
} from "lucide-react";
import {
  atLeast,
  projectRepositories,
  quotaLow,
  quotaOut,
  t,
  WORKSPACE_ROLE_TO_PAGE_ROLE,
  type AgentChatInfo,
  type AgentInfo,
  type AgentProject,
  type AgentTaskInfo,
  type SpaceAgentSettings,
} from "@nootion/shared";
import { MenuButton } from "../components/SidebarLayout";
import { SyncStatus } from "../components/SyncStatus";
import { SkeletonBar, SkeletonLines } from "../components/Skeleton";
import { api, LIVE_TIMEOUT_MS } from "../lib/api";
import { workspaceName } from "../lib/labels";
import { useWorkspaces } from "../lib/queries";
import { useKept } from "../lib/kept";
import { useSession } from "../lib/session";
import { usePaneSearchParams } from "../lib/shown";
import { IN_SPLIT } from "../lib/split";
import { getTabs, openInTab } from "../lib/tabs";
import { Badge } from "../ui/badge";
import { Crossfade } from "../ui/crossfade";
import { Empty } from "../ui/empty";
import { ArchivedChatsPage } from "./ArchivedChatsPage";
import { AgentView, mostTelling } from "./AgentView";
import {
  Board,
  BoardSkeleton,
  boardTabCounts,
  filterTasksByUser,
  isAtWork,
  loadBoardUserFilter,
  projectColor,
  saveBoardUserFilter,
  TaskCard,
  type BoardUserFilter,
} from "./Board";
import { ChatOwnerAvatar, ChatRunningIcon, ChatView, isChatActive } from "./ChatView";
import { ConnectAgentsDialog, type ConnectWay } from "./ConnectAgents";
const ConnectorsDialog = lazy(() => import("./ConnectorsDialog").then((m) => ({ default: m.ConnectorsDialog })));
import {
  AgentBoardProvider,
  agentBlockedCount,
  agentsOf,
  AgentSpaceProvider,
  heldUp,
  presentFirst,
  spacePath,
  stageOf,
  workloadOf,
  type AgentInSpaces,
  type AgentSpace,
} from "./data";
import { buildAgentsPath, nextProjectRailClick, nextRailOpen, PaneResizeHandle, RailSheet, splitPaneKey, usePaneState } from "./pane";
import { AgentMark, agentDoing, agentState, ArchivedProjectBanner, Button, IconButton, isChatting, ProjectUnarchiveIconButton, loadOf, Picker, Segments } from "./parts";
import { WorkspaceFilesDrawer } from "./FileViewer";
import type { FileLinkTarget } from "./fileLinks";
import { LazyScroll } from "./LazyScroll";
import { MobileHeaderProvider, useMobileHeader } from "./mobileHeader";
const ProjectDialog = lazy(() => import("./ProjectDialog").then((m) => ({ default: m.ProjectDialog })));
import { QuotaSkeleton, QuotaView } from "./QuotaView";
import { RulesDialog } from "./RulesDialog";
const SchedulesDialog = lazy(() => import("./SchedulesDialog").then((m) => ({ default: m.SchedulesDialog })));
const SkillsDialog = lazy(() => import("./SkillsDialog").then((m) => ({ default: m.SkillsDialog })));
import { TaskPage } from "./TaskView";
import { ACTIVITY_KINDS, Timeline, type ActivityKind } from "./Timeline";

/** The address of what happens in the space outside of a task. */
const ACTIVITY = "activity";
const CLOSED = "closed";
const QUOTA = "quota";
const CHAT = "chat";
const BOARD = "board";
const ARCHIVED = "archived";
const isView = (task: string | null) => task === ACTIVITY || task === CLOSED || task === QUOTA || task === CHAT || task === BOARD || task === ARCHIVED;

const RAIL = "relative flex h-full shrink-0 flex-col border-r border-line bg-card max-md:hidden";
const RAIL_BOUNDS = { defaultWidth: 264, min: 200, max: 340 } as const;
/** Same height on every project view, matching the conversation bar. */
const HEADER = "flex h-10 shrink-0 items-center gap-2 border-b border-line bg-card px-3 @3xl:px-4";

/** The views, under the header where it has no room for them. */
const TABS = "flex h-13 shrink-0 items-center border-b border-line bg-card px-3 @3xl:px-6 @2xl:hidden";

/** The work of the agents, in all spaces or one: viewport-locked rail on the left, fixed header and contained scrollable views on the right. */
export function AgentsPage() {
  const workspaces = useWorkspaces();
  const [params, setParams] = usePaneSearchParams();
  const [dialog, setDialog] = useState<
    "rules" | "schedules" | "skills" | "connectors" | "project" | AgentProject | { connect: ConnectWay; to: string | null } | null
  >(null);
  // The projects opened or closed by hand; the one shown is open.
  const [opened, setOpened] = useState<Record<string, boolean>>({});
  const [changes, setChanges] = useState<AgentProject | null>(null);
  const [fileTarget, setFileTarget] = useState<FileLinkTarget | null>(null);
  // On a phone the rail comes over the page.
  const [railOpen, setRailOpen] = useState(false);
  const railScrollTop = useRef(0);
  const closeRail = useCallback(() => setRailOpen(false), []);
  const rail = usePaneState(splitPaneKey("nootion-agents-rail", IN_SPLIT), { ...RAIL_BOUNDS, defaultCollapsed: IN_SPLIT });
  const userId = useSession().user?.id ?? "";
  const list = workspaces.data ?? [];
  const only = list.find((w) => w.id === params.get("space")) ?? (list.length === 1 ? list[0] : undefined);
  const explicitSpace = list.length > 1 ? only?.id : undefined;
  const wanted = only ? [only] : list;
  const agents = useQueries({
    queries: wanted.map((w) => ({
      queryKey: ["agents", w.id],
      queryFn: () => api<{ agents: AgentInfo[]; settings: SpaceAgentSettings }>(spacePath(w.id, "?includeRevoked=1&others=1"), { timeoutMs: LIVE_TIMEOUT_MS }),
    })),
  });
  const tasks = useQueries({
    queries: wanted.map((w) => ({
      queryKey: ["agents", w.id, "tasks"],
      queryFn: async () => (await api<{ tasks: AgentTaskInfo[] }>(spacePath(w.id, "/tasks?brief=1"), { timeoutMs: LIVE_TIMEOUT_MS })).tasks,
      placeholderData: keepPreviousData,
    })),
  });
  const projects = useQueries({
    queries: wanted.map((w) => ({
      queryKey: ["agents", w.id, "projects"],
      queryFn: async () => (await api<{ projects: AgentProject[] }>(spacePath(w.id, "/projects"), { timeoutMs: LIVE_TIMEOUT_MS })).projects,
    })),
  });
  const chats = useQueries({
    queries: wanted.map((w) => ({
      queryKey: ["agents", w.id, "chats"],
      queryFn: async () => (await api<{ chats: AgentChatInfo[] }>(spacePath(w.id, "/chats"), { timeoutMs: LIVE_TIMEOUT_MS })).chats,
    })),
  });
  const selected = params.get("task");
  // Where one was before a task was opened: back leads there.
  const [lastView, setLastView] = useState(isView(selected) ? selected : params.get("chat") ? CHAT : null);
  const project = projects.flatMap((q) => q.data ?? []).find((p) => p.id === params.get("project")) ?? null;
  const filterScopeKey = project?.id ?? "all";
  const [boardUserFilter, setBoardUserFilterState] = useState<BoardUserFilter>(() => loadBoardUserFilter(filterScopeKey));
  useEffect(() => {
    setBoardUserFilterState(loadBoardUserFilter(filterScopeKey));
  }, [filterScopeKey]);
  const setBoardUserFilter = (next: BoardUserFilter) => {
    setBoardUserFilterState(next);
    saveBoardUserFilter(filterScopeKey, next);
  };
  const select = (task: string | null, to: { space?: string; project?: string | null; closeRail?: boolean } = {}) => {
    const space = list.length > 1 ? (to.space === undefined ? explicitSpace : to.space || undefined) : undefined;
    const inProject = to.project === undefined ? project?.id : to.project;
    const normalizedTask = task === BOARD ? null : task;
    setRailOpen((was) => nextRailOpen(was, to.closeRail));
    if (!task || isView(task)) setLastView(task === QUOTA ? null : normalizedTask);
    const parentChat = task === CHAT && selected && !isView(selected) ? params.get("chat") : null;
    setParams({
      ...(space ? { space } : {}),
      ...(inProject ? { project: inProject } : {}),
      ...(normalizedTask ? { task: normalizedTask } : {}),
      ...(parentChat ? { chat: parentChat } : {}),
    });
  };
  const openAgent = (agent: string, inProject?: string | null) => {
    const targetProject = inProject === undefined ? project?.id : inProject;
    setRailOpen(false);
    setParams({ ...(explicitSpace ? { space: explicitSpace } : {}), ...(targetProject ? { project: targetProject } : {}), agent });
  };
  const openChat = (chat: string, inProject: string | null) =>
    setParams({ ...(explicitSpace ? { space: explicitSpace } : {}), ...(inProject ? { project: inProject } : {}), task: CHAT, chat });
  const closeDialog = () => setDialog(null);

  // A space that can't be read doesn't hide the others.
  const waiting = wanted.some((_, i) => (!agents[i]!.data && !agents[i]!.error) || (!tasks[i]!.data && !tasks[i]!.error) || projects[i]!.isLoading);
  const spaces = wanted.flatMap((w, i): AgentSpace[] => {
    const [team, work] = [agents[i]!.data, tasks[i]!.data];
    if (!team || !work) return [];
    const role = WORKSPACE_ROLE_TO_PAGE_ROLE[w.role];
    return [
      {
        spaceId: w.id,
        name: workspaceName(w),
        agents: team.agents.filter((a) => visibleCli(a.kind) && !a.revokedAt && a.ownerUserId === userId),
        others: team.agents.filter((a) => visibleCli(a.kind) && !a.revokedAt && a.ownerUserId !== userId),
        showOthers: false,
        allAgents: team.agents,
        tasks: work,
        projects: projects[i]!.data ?? [],
        settings: team.settings,
        userId,
        isOwner: w.role === "owner",
        personal: w.kind === "personal",
        canEditRules: atLeast(role, "editor"),
        canEdit: true,
        canComment: atLeast(role, "commenter"),
        openAgent,
        openChat,
        openTask: (id) => {
          setDialog(null);
          // A task of another project is shown among its own.
          const its = work.find((x) => x.id === id)?.project?.id ?? null;
          select(id ?? lastView, id && project && its !== project.id ? { project: its } : {});
        },
      },
    ];
  });
  const shownView = params.get("task") || params.get("agent");
  const title = t(shownView === QUOTA ? "agents.quota.panel.title" : "agents.back");
  if (workspaces.isPending || waiting) {
    return (
      <Crossfade state="loading">
        <PageSkeleton tabs={shownView !== QUOTA} title={title} railCollapsed={rail.collapsed} railWidth={rail.width}>
          {shownView === QUOTA ? (
            <QuotaSkeleton />
          ) : shownView === BOARD ? (
            <BoardSkeleton />
          ) : (
            <SkeletonLines count={6} className="p-6" />
          )}
        </PageSkeleton>
      </Crossfade>
    );
  }
  if (!spaces.length) {
    const failed = [workspaces, ...agents, ...tasks].filter((q) => q.error);
    return (
      <Crossfade state="error">
        <div className="flex h-full flex-col text-ink" data-agents-page>
          <header className={HEADER}>
            <MenuButton />
            <h1 className="min-w-0 truncate text-sm font-semibold tracking-tight">{title}</h1>
          </header>
          <Empty
            icon={CircleAlert}
            title={t("agents.loadFailed")}
            text={failed[0]?.error?.message}
            action={<Button onClick={() => failed.forEach((q) => void q.refetch())}>{t("connectors.retry")}</Button>}
          />
        </div>
      </Crossfade>
    );
  }

  const every = spaces.flatMap((s) => s.tasks);
  const all = project ? every.filter((x) => x.project?.id === project.id) : every;
  const team = agentsOf(spaces);
  const allAgentsById = new Map(spaces.flatMap((s) => s.allAgents).map((a) => [a.id, a]));
  // Those made by another stand under it.
  const top = team.filter((a) => !a.agent.parentAgentId);
  const subsOf = (of: AgentInSpaces, among: AgentInSpaces[]) => among.filter((a) => of.members.some((m) => m.id === a.agent.parentAgentId)).sort(presentFirst);
  const wantedAgent = params.get("agent");
  const agent = team.find((a) => a.id === wantedAgent);
  const row = (a: AgentInSpaces, among: AgentInSpaces[], shown = a.agent, doing?: string | null, inProject: string | null = null) => {
    const item = (entry: AgentInSpaces, display = entry.agent, work?: string | null) => (
      <AgentRow
        agent={display}
        doing={work}
        queued={workloadOf(entry.members, every).queued.length}
        blocked={agentBlockedCount(entry.members, every)}
        active={entry.id === agent?.id && (inProject ? project?.id === inProject : !project)}
        tabPath={buildAgentsPath({ space: explicitSpace, project: inProject, agent: entry.id })}
        onClick={() => openAgent(entry.id, inProject)}
      />
    );
    return (
      <div key={a.id}>
        {item(a, shown, doing)}
        {subsOf(a, among).map((sub) => (
          <div key={sub.id} className="ml-5 border-l border-line pl-1" data-sub-agent>
            {item(sub)}
          </div>
        ))}
      </div>
    );
  };
  const loose = top
    .filter((a) => a.agent.scope === "conversation" && !a.agent.projectId)
    .sort(presentFirst);
  const canEdit = spaces.some((s) => s.canEdit);
  const task = every.find((x) => x.id === selected);
  const taskSpace = spaces.find((s) => s.spaceId === task?.spaceId);
  const view = isView(selected) ? selected! : params.get("chat") ? CHAT : BOARD;
  const closed = all.filter((x) => stageOf(x) === "closed").sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const conversations = chats.flatMap((q) => q.data ?? []).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const openConversation = (projectId: string | null, chat: string, child?: string) => {
    if (projectId) setOpened((o) => ({ ...o, [projectId]: true }));
    setRailOpen(false);
    setLastView(CHAT);
    setParams({ ...(explicitSpace ? { space: explicitSpace } : {}), ...(projectId ? { project: projectId } : {}), task: child ?? CHAT, chat });
  };
  const activeChats = conversations
    .filter((c) => c.waiting && (!project || c.projectId === project.id));
  const projectList = spaces.flatMap((s) => s.projects.map((p) => ({ project: p, tasks: s.tasks.filter((x) => x.project?.id === p.id) })));
  const place = view === QUOTA ? t("agents.quota.panel.title") : view === ARCHIVED ? t("agents.chat.archived") : (project?.name ?? t("agents.back"));
  const limitedAgents = team.filter((a) => {
    const shown = mostTelling(a);
    return quotaOut(shown.quota) || quotaLow(shown.quota);
  }).length;
  const connect = (way: ConnectWay, to: string | null = null) => {
    setRailOpen(false);
    setDialog({ connect: way, to });
  };
  const openModal = (which: "rules" | "schedules" | "skills" | "connectors" | "project") => {
    setRailOpen(false);
    setDialog(which);
  };

  const railTop = (
    <div className="shrink-0 space-y-2 border-b border-line/70 px-3 py-3">
      <div className={list.length > 1 ? "flex h-8 items-center gap-1" : "hidden h-8 items-center gap-1 md:flex"}>
        <MenuButton className="max-md:hidden ml-0 flex size-8 shrink-0 items-center justify-center p-0" />
        {list.length > 1 ? (
          <Picker
            label={t("agents.space")}
            options={[{ value: "", label: t("tokens.allSpaces") }, ...list.map((w) => ({ value: w.id, label: workspaceName(w) }))]}
            value={only?.id ?? ""}
            onChange={([id]) => select(null, { space: id, project: null })}
            className="min-w-0 flex-1"
          />
        ) : (
          <span className="min-w-0 flex-1 truncate px-2 text-xs font-semibold tracking-wide text-dim uppercase">{t("agents.title")}</span>
        )}
        <IconButton
          label={t("agents.sidebar.collapse")}
          onClick={rail.toggle}
          className="size-8 shrink-0 rounded-lg max-md:hidden"
          data-agents-rail-toggle=""
        >
          <PanelLeftClose size={16} />
        </IconButton>
      </div>
      <div className="space-y-0.5">
        <RailRow
          active={!project && !agent && !task && view !== QUOTA && view !== ARCHIVED}
          tabPath={buildAgentsPath({ space: explicitSpace })}
          onClick={() => select(null, { project: null })}
          data={{ "data-project": "all" }}
        >
          <Layers size={16} className="shrink-0 text-dim" />
          <span className="min-w-0 flex-1 truncate">{t("agents.back")}</span>
          <Open tasks={every} userId={userId} />
        </RailRow>
        <RailRow
          active={view === QUOTA && !agent && !task}
          tabPath={buildAgentsPath({ space: explicitSpace, task: QUOTA })}
          onClick={() => select(QUOTA, { project: null })}
          data={{ "data-open-quota": "" }}
        >
          <Gauge size={16} className="shrink-0 text-dim" />
          <span className="min-w-0 flex-1 truncate">{t("agents.quota.panel.title")}</span>
          {limitedAgents > 0 && (
            <span className="flex shrink-0 items-center gap-1 text-xs font-medium text-bad tabular-nums">
              <span className="size-1.5 rounded-full bg-bad" />
              {limitedAgents}
            </span>
          )}
        </RailRow>
      </div>
    </div>
  );

  /** What all of them work with, under the work itself. */
  const railFoot = (
    <div className="shrink-0 space-y-1 border-t border-line px-3 py-2">
      <RailRow onClick={() => openModal("schedules")} data={{ "data-open-schedules": "" }}>
        <Clock size={16} className="shrink-0 text-dim" />
        <span className="min-w-0 flex-1 truncate">{t("agents.schedules.title")}</span>
      </RailRow>
      <RailRow onClick={() => openModal("rules")} data={{ "data-open-rules": "" }}>
        <ScrollText size={16} className="shrink-0 text-dim" />
        <span className="min-w-0 flex-1 truncate">{t("agents.rules.title")}</span>
      </RailRow>
      <RailRow onClick={() => openModal("skills")} data={{ "data-open-skills": "" }}>
        <Sparkles size={16} className="shrink-0 text-dim" />
        <span className="min-w-0 flex-1 truncate">{t("skills.title")}</span>
      </RailRow>
      <RailRow onClick={() => openModal("connectors")} data={{ "data-open-connectors": "" }}>
        <Plug size={16} className="shrink-0 text-dim" />
        <span className="min-w-0 flex-1 truncate">{t("connectors.title")}</span>
      </RailRow>
    </div>
  );

  const railBody = (
    <div className="ag-scroll min-h-0 flex-1 space-y-5 overflow-y-auto overscroll-contain px-3 py-3" data-rail-scroll="">
      <RailSection
        title={t("agents.projects")}
        add={canEdit ? { label: t("agents.project.new"), onClick: () => openModal("project"), data: "new-project" } : null}
      >
        {projectList
          .filter(({ project: p }) => !p.archivedAt)
          .map(({ project: p, tasks: its }) => {
            const here = p.id === project?.id;
            const expanded = opened[p.id] ?? here;
            const threads = conversations.filter((c) => c.projectId === p.id);
            const projectAgents = top.filter((a) => a.agent.scope === "conversation" && a.agent.projectId === p.id).sort(presentFirst);
            return (
              <div key={p.id}>
                <div className="flex min-w-0 items-center">
                  <div className="min-w-0 flex-1">
                    <RailRow
                      active={here && !agent && !task}
                      tabPath={buildAgentsPath({ space: explicitSpace, project: p.id })}
                      expanded={expanded}
                      onClick={() => {
                        setOpened((o) => ({ ...o, [p.id]: !expanded }));
                        if (railOpen) return;
                        const next = nextProjectRailClick({
                          here,
                          inside: !!agent || !!task,
                          onBoard: view === BOARD,
                        });
                        if (next.navigate) select(null, { project: p.id, closeRail: next.closeRail });
                      }}
                      data={{ "data-project": p.name }}
                    >
                      <ChevronRight size={16} className={expanded ? "shrink-0 rotate-90" : "shrink-0"} />
                      <Folder size={16} className="shrink-0" style={{ color: projectColor(p.id, p.color) }} />
                      <span className="min-w-0 flex-1 truncate" title={p.name}>
                        {p.name}
                      </span>
                      <span className="flex shrink-0 items-center gap-1">
                        <ChatRunningIcon
                          active={
                            threads.some(isChatActive) ||
                            its.some(isAtWork) ||
                            projectAgents.some((a) => a.members.some((m) => m.status === "busy"))
                          }
                        />
                        <HeldUp tasks={its} />
                        <Open tasks={its} userId={null} />
                      </span>
                    </RailRow>
                  </div>
                  <IconButton label={t("agents.files.changes")} className="size-8 shrink-0" onClick={() => {
                    setRailOpen(false);
                    setFileTarget(null);
                    setChanges(p);
                  }}>
                    <GitBranch size={16} />
                  </IconButton>
                  {spaces.some((s) => s.spaceId === p.spaceId && s.canEdit) && (
                    <IconButton label={t("agents.project.settings")} className="size-8 shrink-0" onClick={() => {
                      setRailOpen(false);
                      setDialog(p);
                    }}>
                      <Settings2 size={16} />
                    </IconButton>
                  )}
                  {spaces.some((s) => s.spaceId === p.spaceId && s.canEdit) && (
                    <IconButton
                      label={t("agents.chat.new")}
                      className="size-8 shrink-0 rounded-lg"
                      data-chat-new={p.id}
                      onClick={() => openConversation(p.id, "new")}
                    >
                      <Plus size={16} />
                    </IconButton>
                  )}
                </div>
                {expanded && (
                  <div className="ml-5 border-l border-line pl-1">
                    <RailRow onClick={() => select(BOARD, { project: p.id })} data={{ "data-project-board": p.id }}>
                      <Layers size={16} className="shrink-0 text-dim" />
                      <span className="truncate">{t("agents.board")}</span>
                    </RailRow>
                    {threads.map((c) => {
                      const chatTasks = every.filter((x) => x.sourceChatId === c.id && stageOf(x) !== "closed");
                      return (
                        <div key={c.id}>
                          <RailRow active={here && params.get("chat") === c.id && !task} onClick={() => openConversation(p.id, c.id)}
                            data={{ "data-chat": c.id }} tabPath={buildAgentsPath({ space: explicitSpace, project: p.id, task: CHAT, chat: c.id })}>
                            <ChatOwnerAvatar chat={c} size={18} />
                            <span className="min-w-0 flex-1 truncate" title={c.title}>{c.title || t("agents.chat.new")}</span>
                            {isChatActive(c) && <ChatRunningIcon active />}
                          </RailRow>
                          {chatTasks.length > 0 && (
                            <div className="ml-5 border-l border-line pl-1" data-chat-tasks={c.id}>
                              {chatTasks.map((x) => {
                                const assignee = x.assigneeAgentId ? allAgentsById.get(x.assigneeAgentId) : undefined;
                                return (
                                  <RailRow
                                    key={x.id}
                                    active={task?.id === x.id}
                                    onClick={() => openConversation(p.id, c.id, x.id)}
                                    data={{ "data-chat-task": x.id }}
                                    tabPath={buildAgentsPath({ space: explicitSpace, project: p.id, task: x.id, chat: c.id })}
                                  >
                                    {assignee ? (
                                      <AgentMark kind={assignee.kind} size={16} agent={assignee} />
                                    ) : (
                                      <Layers size={14} className="shrink-0 text-dim" />
                                    )}
                                    <span className="min-w-0 flex-1 truncate text-xs" title={x.title}>{x.title}</span>
                                    {isAtWork(x) && <ChatRunningIcon active />}
                                  </RailRow>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      );
                    })}
                    {projectAgents.length > 0 && (
                      <div className="border-t border-line pt-1">
                        <p className="truncate px-3 py-1 text-xs text-dim">{t("agents.chat.external")}</p>
                        {projectAgents.map((a) => row(a, team, undefined, undefined, p.id))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        {!projectList.some(({ project: p }) => !p.archivedAt) && canEdit && (
          <RailRow onClick={() => openModal("project")} data={{ "data-first-project": "" }}>
            <Plus size={16} className="shrink-0 text-link" />
            <span className="min-w-0 flex-1 truncate text-sm text-link">{t("agents.project.new")}</span>
          </RailRow>
        )}
        {projectList.some(({ project: p }) => !!p.archivedAt) && (
          <div className="pt-1">
            <RailRow onClick={() => setOpened((o) => ({ ...o, __archived: !(o.__archived ?? !!project?.archivedAt) }))} data={{ "data-archived-projects": "" }}>
              <Archive size={15} className="shrink-0 text-dim" />
              <span className="min-w-0 flex-1 truncate text-xs text-dim">
                {t("agents.project.archived")} ({projectList.filter(({ project: p }) => !!p.archivedAt).length})
              </span>
              <ChevronRight size={13} className={`shrink-0 text-dim transition-transform ${(opened.__archived ?? !!project?.archivedAt) ? "rotate-90" : ""}`} />
            </RailRow>
            {(opened.__archived ?? !!project?.archivedAt) && (
              <div className="mt-0.5 space-y-0.5 pl-3">
                {projectList
                  .filter(({ project: p }) => !!p.archivedAt)
                  .map(({ project: p, tasks: its }) => (
                    <div key={p.id} className="flex h-9 items-center">
                      <div className="min-w-0 flex-1">
                        <RailRow
                          active={p.id === project?.id && !agent && !task}
                          tabPath={buildAgentsPath({ space: explicitSpace, project: p.id })}
                          onClick={() => select(null, { project: p.id })}
                          data={{ "data-project": p.name }}
                        >
                          <Folder size={15} className="shrink-0" style={{ color: projectColor(p.id, p.color) }} />
                          <span className="min-w-0 flex-1 truncate text-sm text-dim" title={p.name}>{p.name}</span>
                          <Open tasks={its} userId={userId} />
                        </RailRow>
                      </div>
                      <ProjectUnarchiveIconButton spaceId={p.spaceId} projectId={p.id} />
                    </div>
                  ))}
              </div>
            )}
          </div>
        )}
        <RailRow
          active={view === ARCHIVED && !agent && !task}
          tabPath={buildAgentsPath({ space: explicitSpace, task: ARCHIVED })}
          onClick={() => select(ARCHIVED, { project: null })}
          data={{ "data-archived-chats": "" }}
        >
          <Archive size={16} className="shrink-0 text-dim" />
          <span className="min-w-0 flex-1 truncate text-dim">{t("agents.chat.archived")}</span>
        </RailRow>
      </RailSection>
      <RailSection
        title={t("agents.chats")}
        add={canEdit ? { label: t("agents.chat.new"), onClick: () => openConversation(null, "new"), data: "new-loose-chat" } : null}
      >
        {conversations
          .filter((c) => !c.projectId)
          .map((c) => {
            const chatTasks = every.filter((x) => x.sourceChatId === c.id && stageOf(x) !== "closed");
            return (
              <div key={c.id}>
                <RailRow
                  active={!project && !agent && !task && view === CHAT && (params.get("chat") ?? "") === c.id}
                  tabPath={buildAgentsPath({ space: explicitSpace, task: CHAT, chat: c.id })}
                  onClick={() => openConversation(null, c.id)}
                  data={{ "data-chat": c.id }}
                >
                  <ChatOwnerAvatar chat={c} size={18} />
                  <span className="min-w-0 flex-1 truncate" title={c.title}>{c.title || t("agents.chat.new")}</span>
                  {isChatActive(c) && <ChatRunningIcon active />}
                </RailRow>
                {chatTasks.length > 0 && (
                  <div className="ml-5 border-l border-line pl-1" data-chat-tasks={c.id}>
                    {chatTasks.map((x) => {
                      const assignee = x.assigneeAgentId ? allAgentsById.get(x.assigneeAgentId) : undefined;
                      return (
                        <RailRow
                          key={x.id}
                          active={task?.id === x.id}
                          onClick={() => openConversation(null, c.id, x.id)}
                          data={{ "data-chat-task": x.id }}
                          tabPath={buildAgentsPath({ space: explicitSpace, task: x.id, chat: c.id })}
                        >
                          {assignee ? (
                            <AgentMark kind={assignee.kind} size={16} agent={assignee} />
                          ) : (
                            <Layers size={14} className="shrink-0 text-dim" />
                          )}
                          <span className="min-w-0 flex-1 truncate text-xs" title={x.title}>{x.title}</span>
                          {isAtWork(x) && <ChatRunningIcon active />}
                        </RailRow>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        {!conversations.some((c) => !c.projectId) && (
          <p className="px-2 py-1 text-xs text-dim">{t("agents.chat.none")}</p>
        )}
        {(loose.length > 0 || canEdit) && (
          <div className="mt-2 border-t border-line pt-2">
            <p className="truncate px-3 py-1 text-xs text-dim">{t("agents.chat.external")}</p>
            {loose.map((a) => row(a, team, undefined, undefined, a.agent.projectId))}
            {canEdit && (
              <RailRow onClick={() => connect("chat")} data={{ "data-first-chat": "" }}>
                <Plus size={16} className="shrink-0 text-link" />
                <span className="min-w-0 flex-1 truncate text-sm text-link">{t("agents.connect.title")}</span>
              </RailRow>
            )}
          </div>
        )}
      </RailSection>
    </div>
  );

  const currentUserId = spaces[0]?.userId;
  const filteredBoardTasks = filterTasksByUser(all, boardUserFilter, currentUserId);
  const filteredBoardChats =
    boardUserFilter.mode === "all"
      ? activeChats
      : boardUserFilter.mode === "mine"
        ? activeChats.filter((c) => !c.readOnly)
        : !boardUserFilter.userIds.length
          ? activeChats
          : currentUserId && boardUserFilter.userIds.includes(currentUserId)
            ? activeChats.filter((c) => !c.readOnly)
            : [];
  const boardCounts = boardTabCounts(filteredBoardTasks, filteredBoardChats, currentUserId);

  const inside = !!task || !!agent;
  const boardLabel = (
    <span className="inline-flex items-center gap-1.5 tabular-nums" data-board-tab-counts>
      <span>{t("agents.board")}</span>
      {boardCounts.inProgress > 0 && <span data-board-in-progress={boardCounts.inProgress}>{boardCounts.inProgress}</span>}
      {boardCounts.blocked > 0 && (
        <span className="inline-flex items-center gap-0.5 text-bad" data-board-blocked={boardCounts.blocked}>
          <TriangleAlert size={13} className="shrink-0" aria-hidden />
          <span>{boardCounts.blocked}</span>
        </span>
      )}
    </span>
  );
  const closedLabel = (
    <span className="inline-flex items-center gap-1.5 tabular-nums">
      <span>{t("agents.group.closed")}</span>
      {closed.length > 0 && <span>{closed.length}</span>}
    </span>
  );
  const viewSegments = (className?: string) => (
    <Segments
      className={className}
      label={place}
      options={[
        { value: CHAT, label: t("agents.chat"), data: CHAT },
        { value: BOARD, label: boardLabel, data: BOARD },
        { value: CLOSED, label: closedLabel, data: CLOSED },
      ]}
      value={view}
      onChange={(v) => select(v)}
    />
  );

  return (
    <Crossfade state="ready">
      <AgentBoardProvider value={spaces}>
        <MobileHeaderProvider resetKey={`${view}:${project?.id ?? ""}:${task?.id ?? ""}:${agent?.id ?? ""}`}>
          <AgentsViewportFrame resizing={rail.resizing}>
            {!rail.collapsed && (
              <nav className={RAIL} style={{ width: rail.width }} aria-label={t("agents.title")} data-agents-list>
                {railTop}
                {railBody}
                {railFoot}
                <PaneResizeHandle pane={rail} label={t("agents.sidebar.resize")} data-agents-rail-resize="" />
              </nav>
            )}
            {railOpen && (
              <RailSheet onClose={closeRail} scrollTopRef={railScrollTop}>
                {railTop}
                {railBody}
                {railFoot}
              </RailSheet>
            )}

            <AgentsDetailChrome
              railCollapsed={rail.collapsed}
              onToggleRail={rail.toggle}
              onOpenRail={() => setRailOpen(true)}
              inside={inside}
              place={place}
              compactTitle={task?.title ?? agent?.agent.name ?? place ?? ""}
              project={project}
              view={view}
              lastView={lastView}
              onSelect={select}
              onEditProject={(p) => setDialog(p)}
              viewSegments={viewSegments}
            >
              <AgentViewBoundary key={view}>
              {task && taskSpace ? (
                <AgentSpaceProvider value={taskSpace}>
                  <TaskPage key={task.id} task={task} />
                </AgentSpaceProvider>
              ) : agent ? (
                <AgentView
                  key={`${agent.id}-${project?.id ?? ""}`}
                  {...agent}
                  project={project}
                  onLeave={() => select(lastView)}
                  onConnect={() => select(QUOTA)}
                />
              ) : view === QUOTA ? (
                <QuotaView team={team} tasks={every} spaces={spaces} onOpenAgent={openAgent} />
              ) : view === ARCHIVED ? (
                <ArchivedChatsPage spaces={spaces} onOpen={(c) => openConversation(c.projectId, c.id)} />
              ) : view === CHAT ? (
                <ChatView spaces={spaces} project={project} />
              ) : view === ACTIVITY ? (
                <ActivityView spaces={spaces} project={project} onProject={(id) => select(ACTIVITY, { project: id })} />
              ) : view === CLOSED ? (
                closed.length > 0 ? (
                  <LazyScroll key={project?.id ?? "all"} name={`closed:${project?.id ?? "all"}`} total={closed.length} className="min-h-0 flex-1 p-4 @3xl:p-6">
                    {(shown) => (
                      <div className="mx-auto grid max-w-7xl grid-cols-1 gap-3 @xl:grid-cols-2 @4xl:grid-cols-3 @6xl:grid-cols-4">
                        {closed.slice(0, shown).map((x) => (
                          <TaskCard key={x.id} task={x} space={spaces.find((s) => s.spaceId === x.spaceId)!} place={!project} />
                        ))}
                      </div>
                    )}
                  </LazyScroll>
                ) : (
                  <Empty icon={Archive} title={t("agents.board.empty")} />
                )
              ) : (
                <Board
                  tasks={all}
                  activeChats={activeChats}
                  spaces={spaces}
                  inProject={!!project}
                  projectId={project?.id ?? null}
                  userFilter={boardUserFilter}
                  onUserFilterChange={setBoardUserFilter}
                  onOpenChat={(chat) => openChat(chat.id, chat.projectId)}
                />
              )}
              </AgentViewBoundary>
            </AgentsDetailChrome>
          </AgentsViewportFrame>
        </MobileHeaderProvider>
        <Suspense fallback={null}>
          {typeof dialog === "object" && dialog && "connect" in dialog && (
            <ConnectAgentsDialog first={dialog.connect} projectId={dialog.to} onClose={closeDialog} />
          )}
          {(dialog === "connectors" || params.has("connectors")) && (
            <ConnectorsDialog
              onClose={() => {
                closeDialog();
                if (params.has("connectors")) select(selected);
              }}
            />
          )}
          {(dialog === "skills" || params.has("skills")) && (
            <SkillsDialog
              onClose={() => {
                closeDialog();
                if (!params.has("skills")) return;
                const next = new URLSearchParams(params);
                next.delete("skills");
                setParams(next);
              }}
            />
          )}
          {changes && (
            <WorkspaceFilesDrawer
              key={changes.id}
              spaceId={changes.spaceId}
              scope={{ kind: "chat", id: "new", projectId: changes.id, repository: projectRepositories(changes)[0] || undefined, projectHistory: true }}
              repositories={projectRepositories(changes)}
              open
              target={fileTarget}
              onSelectTarget={setFileTarget}
              onClose={() => setChanges(null)}
            />
          )}
          {dialog === "rules" && <RulesDialog onClose={closeDialog} />}
          {dialog === "schedules" && <SchedulesDialog onClose={closeDialog} />}
          {(dialog === "project" || (typeof dialog === "object" && dialog && "pageIds" in dialog)) && (
            <ProjectDialog
              project={dialog === "project" ? undefined : dialog}
              onClose={closeDialog}
              onSaved={(saved) => select(null, { project: saved.id })}
              onDeleted={() => select(null, { project: null })}
            />
          )}
        </Suspense>
      </AgentBoardProvider>
    </Crossfade>
  );
}

/** The page while it loads: the rail, the header and what is asked for, each where it will be. */
function PageSkeleton({
  title,
  tabs,
  railCollapsed,
  railWidth,
  children,
}: {
  title: string;
  /** With the views to choose from. */
  tabs: boolean;
  railCollapsed: boolean;
  railWidth: number;
  children: ReactNode;
}) {
  return (
    <div className="flex h-full overflow-hidden bg-canvas text-ink" role="status" aria-label={t("common.loading")} aria-busy data-agents-loading>
      {!railCollapsed && (
        <div className={RAIL} style={{ width: railWidth }}>
          <div className="nt-skeleton space-y-0.5 p-3">
            {Array.from({ length: 10 }, (_, i) => (
              <div key={i} className="flex h-9 items-center gap-3 px-3">
                <SkeletonBar className="size-4" />
                <SkeletonBar className={`h-3 ${["w-24", "w-32", "w-20"][i % 3]}`} />
              </div>
            ))}
          </div>
        </div>
      )}
      <div className="@container flex h-full min-w-0 flex-1 flex-col overflow-hidden">
        <header className={HEADER}>
          <MenuButton className={railCollapsed ? "" : "md:hidden"} />
          <h1 className="min-w-0 truncate text-sm font-semibold tracking-tight">{title}</h1>
        </header>
        {tabs && (
          <div className={TABS}>
            <SkeletonBar className="h-9 w-full" />
          </div>
        )}
        <div className="min-h-0 flex-1 overflow-hidden">{children}</div>
      </div>
    </div>
  );
}

function RailSection({ title, add, children }: { title: string; add: { label: string; onClick: () => void; data: string } | null; children: ReactNode }) {
  return (
    <div>
      <div className="mb-1 flex h-7 items-center pl-2.5">
        <span className="flex-1 truncate text-xs font-semibold tracking-wide text-dim uppercase">{title}</span>
        {add && (
          <IconButton label={add.label} onClick={add.onClick} className="size-7 text-link hover:text-link" {...{ [`data-${add.data}`]: "" }}>
            <Plus size={15} />
          </IconButton>
        )}
      </div>
      <div className="space-y-0.5">{children}</div>
    </div>
  );
}

export { inProject } from "./data";

function AgentRow({
  agent,
  doing,
  queued,
  blocked = 0,
  active,
  tabPath,
  onClick,
}: {
  agent: AgentInfo;
  doing?: string | null;
  /** How many tasks wait for it. */
  queued: number;
  /** How many blocked tasks are assigned to it. */
  blocked?: number;
  active: boolean;
  tabPath?: string;
  onClick: () => void;
}) {
  const away = agent.status === "offline";
  const says = isChatting(agent) ? [t("agents.chatting"), doing].filter(Boolean).join(" ") : doing || agentDoing(agent);
  const load = (
    <span className="ml-auto flex shrink-0 items-center gap-1 text-xs font-normal text-dim tabular-nums">
      {blocked > 0 && (
        <Badge variant="bad" className="h-4 gap-0.5 px-1" title={t("agents.held.blocked", { count: blocked })} data-agent-blocked={blocked}>
          <TriangleAlert size={11} aria-label={t("agents.held.blocked", { count: blocked })} />
          {blocked}
        </Badge>
      )}
      {loadOf(agent) && (
        <span title={t("agents.atOnce.now")} data-load>
          {loadOf(agent)}
        </span>
      )}
      {queued > 0 && (
        <Badge className="h-4 px-1" title={t("agents.work.queued")} data-queued>
          +{queued}
        </Badge>
      )}
    </span>
  );
  return (
    <RailRow tall="two" active={active} tabPath={tabPath} onClick={onClick} data={{ "data-agent": agent.name }}>
      <AgentMark kind={agent.kind} size={20} agent={agent} />
      <span className={`min-w-0 flex-1 ${away ? "opacity-60" : ""}`}>
        <span className="flex h-5 items-center gap-2 text-sm">
          <span className="truncate" title={agent.name}>
            {agent.name}
          </span>
          {load}
        </span>
        <span className="block truncate text-xs font-normal text-dim" title={says}>
          {says}
        </span>
      </span>
    </RailRow>
  );
}

const ROW_HEIGHT = { one: "h-9", two: "h-12" };

function RailRow({
  active,
  expanded,
  tall = "one",
  tabPath,
  onClick,
  data,
  children,
}: {
  active?: boolean;
  /** How many lines it has. */
  tall?: keyof typeof ROW_HEIGHT;
  expanded?: boolean;
  /** When set, Ctrl/Cmd+click or middle-click opens this address in a background tab. */
  tabPath?: string;
  onClick: () => void;
  data: Record<string, string>;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={(e) => {
        if (tabPath && getTabs().enabled && (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey) {
          e.preventDefault();
          openInTab(tabPath);
          return;
        }
        onClick();
      }}
      onMouseDown={(e) => {
        if (tabPath && getTabs().enabled && e.button === 1) e.preventDefault();
      }}
      onAuxClick={(e) => {
        if (tabPath && getTabs().enabled && e.button === 1) {
          e.preventDefault();
          openInTab(tabPath);
        }
      }}
      aria-current={active || undefined}
      aria-expanded={expanded}
      {...data}
      className={`flex w-full items-center gap-3 rounded-lg px-3 text-left text-sm transition-colors outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset ${
        ROW_HEIGHT[tall]
      } ${active ? "bg-fill font-medium text-ink" : "text-ink hover:bg-fill"}`}
    >
      {children}
    </button>
  );
}

/** How many tasks of a project are stuck, and how many wait for an answer: seen with the project closed too. */
function HeldUp({ tasks }: { tasks: AgentTaskInfo[] }) {
  const { blocked, asking } = heldUp(tasks);
  return (
    <>
      {asking > 0 && (
        <Badge variant="warn" className="gap-1 px-1" title={t("agents.held.asking", { count: asking })} data-asking={asking}>
          <CircleHelp size={12} aria-label={t("agents.held.asking", { count: asking })} />
          {asking}
        </Badge>
      )}
      {blocked > 0 && (
        <Badge variant="bad" className="gap-1 px-1" title={t("agents.held.blocked", { count: blocked })} data-blocked={blocked}>
          <TriangleAlert size={12} aria-label={t("agents.held.blocked", { count: blocked })} />
          {blocked}
        </Badge>
      )}
    </>
  );
}

/** How many of the tasks are open, marked when some wait for a person. */
function Open({ tasks, userId }: { tasks: AgentTaskInfo[]; /** Null: what waits is shown beside it. */ userId: string | null }) {
  const open = tasks.filter((x) => stageOf(x) !== "closed");
  if (!open.length) return null;
  return (
    <span className="flex shrink-0 items-center gap-1.5 text-xs font-normal text-dim tabular-nums">
      {userId && open.some((x) => stageOf(x, userId) === "attention") && <span className="size-1.5 rounded-full bg-bad" title={t("agents.group.attention")} />}
      {open.length}
    </span>
  );
}

/** All that happens, in the words of the tasks' own feeds; narrowed down by project, agent and kind. */
function ActivityView({ spaces, project, onProject }: { spaces: AgentSpace[]; project: AgentProject | null; onProject: (id: string | null) => void }) {
  const [chosen, setChosen] = useState<string | null>(null);
  const scopeKey = project?.id ?? "all";
  const [who, setWho] = useKept(`agents:activity:${scopeKey}:who`, "");
  const [kind, setKind] = useKept<ActivityKind | "">(`agents:activity:${scopeKey}:kind`, "");
  // Where agents work, rather than a space without any.
  const space = spaces.find((s) => s.spaceId === (project?.spaceId ?? chosen)) ?? spaces.find((s) => s.agents.length) ?? spaces[0]!;
  const allProjects = useMemo(
    () =>
      spaces.flatMap((s) =>
        s.projects
          .filter((p) => !p.archivedAt || p.id === project?.id)
          .map((p) => ({ ...p, spaceName: s.name })),
      ),
    [spaces, project?.id],
  );
  const agents = space.showOthers ? [...space.agents, ...space.others] : space.agents;
  const agent = agents.find((a) => a.id === who);
  const agentIds = useMemo(() => (agent ? [agent.id] : undefined), [agent]);
  return (
    <div className="flex h-full min-h-0 w-full flex-1 flex-col overflow-hidden pt-4">
      <div className="shrink-0 px-4 pb-3 @3xl:px-6">
        <div className="flex h-9 gap-2 overflow-x-auto [scrollbar-width:none]" role="group" aria-label={t("agents.activity.filter")}>
          {spaces.length > 1 && !project && (
            <Picker
              pill
              className="shrink-0"
              label={t("agents.space")}
              options={spaces.map((s) => ({ value: s.spaceId, label: s.name }))}
              value={space.spaceId}
              onChange={([id]) => {
                setChosen(id!);
                onProject(null);
              }}
            />
          )}
          <Picker
            pill
            className="max-w-52 shrink-0 @3xl:max-w-64"
            label={t("agents.project")}
            options={[
              { value: "", label: t("agents.activity.all") },
              ...allProjects.map((p) => ({
                value: p.id,
                label: p.name,
                ...(spaces.length > 1 ? { hint: p.spaceName } : {}),
              })),
            ]}
            value={project?.id ?? ""}
            onChange={([id]) => {
              const picked = id ? allProjects.find((p) => p.id === id) : null;
              setChosen(picked?.spaceId ?? space.spaceId);
              onProject(id || null);
            }}
          />
          <Picker
            pill
            className="max-w-52 shrink-0 @3xl:max-w-64"
            label={t("agents.activity.agent")}
            options={[
              { value: "", label: t("agents.activity.all") },
              ...agents.map((a) => ({ value: a.id, label: a.name, icon: <AgentMark kind={a.kind} size={16} agent={a} />, hint: agentState(a) })),
            ]}
            value={agent?.id ?? ""}
            onChange={([id = ""]) => setWho(() => id)}
          />
          <Picker
            pill
            className="shrink-0"
            label={t("agents.activity.kind")}
            options={[{ value: "", label: t("agents.activity.all") }, ...ACTIVITY_KINDS.map((k) => ({ value: k, label: t(`agents.activity.kind.${k}`) }))]}
            value={kind}
            onChange={([k = ""]) => setKind(() => k as ActivityKind | "")}
          />
        </div>
      </div>
      <AgentSpaceProvider value={space}>
        <Timeline key={project?.id ?? space.spaceId} taskId={null} projectId={project?.id} agentIds={agentIds} only={kind || undefined} />
      </AgentSpaceProvider>
    </div>
  );
}

/** Outer agents viewport frame: locks to visualViewport on mobile when the soft keyboard opens so iOS Safari never pushes the header off-screen. */
function AgentsViewportFrame({ resizing, children }: { resizing: boolean; children: ReactNode }) {
  const { viewport } = useMobileHeader();
  const locked = viewport.locked;
  const style = locked
    ? ({ "--vv-h": `${viewport.height}px`, "--vv-top": `${viewport.top}px` } as CSSProperties)
    : undefined;
  return (
    <div
      style={style}
      className={`flex h-full overflow-hidden bg-canvas text-sm text-ink ${resizing ? "cursor-col-resize select-none" : ""} ${
        locked ? "max-md:fixed max-md:inset-x-0 max-md:top-(--vv-top) max-md:z-30 max-md:h-(--vv-h) max-md:pt-[env(safe-area-inset-top)]" : ""
      }`}
      data-agents-page
      data-mobile-viewport-locked={locked ? "true" : undefined}
    >
      {children}
    </div>
  );
}

function AgentsDetailChrome({
  railCollapsed,
  onToggleRail,
  onOpenRail,
  inside,
  place,
  compactTitle,
  project,
  view,
  lastView,
  onSelect,
  onEditProject,
  viewSegments,
  children,
}: {
  railCollapsed: boolean;
  onToggleRail: () => void;
  onOpenRail: () => void;
  inside: boolean;
  place: string;
  compactTitle: string;
  project: AgentProject | null;
  view: string;
  lastView: string | null;
  onSelect: (v: string | null) => void;
  onEditProject: (p: AgentProject) => void;
  viewSegments: (className?: string) => ReactNode;
  children: ReactNode;
}) {
  const mobileHeader = useMobileHeader();
  const navigate = useNavigate();
  const compact = mobileHeader.compact;
  return (
    <section className="@container flex h-full min-w-0 flex-1 flex-col overflow-hidden" data-agents-detail data-mobile-header-compact={compact ? "true" : undefined}>
      {/* Fixed top bar — collapses to a single compact row on mobile when scrolling down */}
      <header className={`${HEADER} ${compact ? "max-md:h-11 max-md:px-3" : ""}`}>
        <MenuButton className={railCollapsed ? "" : "md:hidden"} />
        {railCollapsed && (
          <IconButton
            label={t("agents.sidebar.expand")}
            onClick={onToggleRail}
            className="size-8 shrink-0 rounded-lg max-md:hidden"
            data-agents-rail-toggle=""
          >
            <PanelLeftOpen size={16} />
          </IconButton>
        )}
        {inside ? (
          <button
            type="button"
            onClick={() => {
              const idx = typeof window.history.state?.idx === "number" ? window.history.state.idx : 0;
              if (idx > 0) void navigate(-1);
              else onSelect(lastView);
            }}
            className="-ml-1.5 flex min-w-0 items-center gap-0.5 rounded-lg py-1.5 pr-2.5 pl-1 text-sm font-medium text-link outline-none hover:bg-link/10 focus-visible:ring-2 focus-visible:ring-accent"
            data-back
          >
            <ChevronLeft size={18} className="shrink-0" />
            <span className={`truncate ${compact ? "max-md:hidden" : ""}`}>{place}</span>
          </button>
        ) : (
          <div className={`flex min-w-0 items-center gap-1.5 ${compact ? "max-md:hidden" : ""}`}>
            <h1 className="min-w-0 truncate text-sm font-semibold tracking-tight">{place}</h1>
            {view !== QUOTA && view !== ARCHIVED && <div className="hidden shrink-0 @2xl:block">{viewSegments()}</div>}
            {project && (
              <IconButton label={t("agents.project.settings")} onClick={() => onEditProject(project)} className="size-8" data-edit-project={project.name}>
                <Settings2 size={16} />
              </IconButton>
            )}
          </div>
        )}
        {compact && (
          <button
            type="button"
            onClick={mobileHeader.expand}
            data-mobile-header-expand=""
            title={compactTitle}
            className="flex min-w-0 flex-1 items-center gap-1.5 rounded-lg px-1.5 py-1 text-left text-sm font-semibold text-ink outline-none hover:bg-fill focus-visible:ring-2 focus-visible:ring-accent md:hidden"
          >
            <span className="min-w-0 flex-1 truncate">{compactTitle}</span>
            <ChevronDown size={14} className="shrink-0 text-dim" aria-hidden />
          </button>
        )}
        <span className={`flex-1 ${compact ? "max-md:hidden" : ""}`} />
        <span className={compact ? "max-md:hidden" : ""}>
          <SyncStatus />
        </span>
        <button
          type="button"
          onClick={onOpenRail}
          aria-label={t("agents.title")}
          className={`flex shrink-0 items-center gap-1 rounded-full bg-fill text-xs font-medium outline-none focus-visible:ring-2 focus-visible:ring-accent md:hidden ${compact ? "h-8 px-2.5" : "h-9 px-3"}`}
          data-open-rail
        >
          <Users size={16} />
          <ChevronDown size={13} className="text-dim" />
        </button>
      </header>

      {/* Secondary bar on narrow viewports for Board / Closed / Activity tabs */}
      {!inside && view !== QUOTA && view !== ARCHIVED && (
        <div className={`${TABS} ${compact ? "max-md:hidden" : ""}`}>{viewSegments("w-full overflow-x-auto [scrollbar-width:none]")}</div>
      )}

      {project?.archivedAt && !inside && view !== QUOTA && view !== ARCHIVED && (
        <div className={compact ? "max-md:hidden" : ""}>
          <ArchivedProjectBanner project={project} />
        </div>
      )}

      {/* Bounded main viewport area */}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">{children}</div>
    </section>
  );
}

class AgentViewBoundary extends Component<{ children: ReactNode }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <Empty
        icon={CircleAlert}
        title={t("agents.loadFailed")}
        action={<Button onClick={() => window.location.reload()}>{t("connectors.retry")}</Button>}
      />
    );
  }
}
