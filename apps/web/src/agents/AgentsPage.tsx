import { useState, type ReactNode } from "react";
import { useSearchParams } from "react-router-dom";
import { keepPreviousData, useQueries } from "@tanstack/react-query";
import { Bot, ChevronLeft, ChevronRight, Folder, GitBranch, GitPullRequest, Layers, Plus, ScrollText, Settings2, Users } from "lucide-react";
import {
  atLeast,
  quotaOut,
  t,
  WORKSPACE_ROLE_TO_PAGE_ROLE,
  type AgentInfo,
  type AgentProject,
  type AgentTaskInfo,
  type SpaceAgentSettings,
} from "@nootion/shared";
import { MenuButton } from "../components/SidebarLayout";
import { SyncStatus } from "../components/SyncStatus";
import { Button, ErrorText } from "../components/ui";
import { api } from "../lib/api";
import { workspaceName } from "../lib/labels";
import { useWorkspaces } from "../lib/queries";
import { useSession } from "../lib/session";
import { AgentsDialog, mostTelling } from "./AgentsDialog";
import { ConnectAgentsDialog, type ConnectWay } from "./ConnectAgents";
import {
  AgentBoardProvider,
  agentsOf,
  AgentSpaceProvider,
  blockedText,
  groupTasks,
  forPeople,
  isRounds,
  spacePath,
  stageOf,
  STAGES,
  type AgentInSpaces,
  type AgentSpace,
  type Stage,
} from "./data";
import { NewTaskDialog } from "./NewTask";
import { AgentMark, agentDoing, Ago, clock, holdsBack, Picker, PriorityMark, quotaText, Segments } from "./parts";
import { PlanUsage } from "./PlanUsage";
import { ProjectDialog } from "./ProjectDialog";
import { TaskView } from "./TaskView";
import { Timeline } from "./Timeline";

/** The address of what happens in the space outside of a task. */
const ACTIVITY = "activity";
const CLOSED = "closed";
const PLAN = "plan";

/** The work of the agents, in all spaces or one: projects and agents on the left, the board of tasks, or one of them, on the right. */
export function AgentsPage() {
  const workspaces = useWorkspaces();
  const [params, setParams] = useSearchParams();
  const [dialog, setDialog] = useState<"task" | "agents" | "project" | AgentProject | { agent: string } | { connect: ConnectWay; to: string | null } | null>(
    null,
  );
  // The projects opened or closed by hand; the one shown is open.
  const [opened, setOpened] = useState<Record<string, boolean>>({});
  const [showOthers, setShowOthers] = useState(false);
  const userId = useSession().user?.id ?? "";
  const list = workspaces.data ?? [];
  const only = list.find((w) => w.id === params.get("space")) ?? (list.length === 1 ? list[0] : undefined);
  const wanted = only ? [only] : list;
  const agents = useQueries({
    queries: wanted.map((w) => ({
      queryKey: ["agents", w.id],
      queryFn: () => api<{ agents: AgentInfo[]; settings: SpaceAgentSettings }>(spacePath(w.id, "?includeRevoked=1&others=1")),
    })),
  });
  const tasks = useQueries({
    queries: wanted.map((w) => ({
      queryKey: ["agents", w.id, "tasks", showOthers],
      queryFn: async () => (await api<{ tasks: AgentTaskInfo[] }>(spacePath(w.id, showOthers ? "/tasks?others=1" : "/tasks"))).tasks,
      placeholderData: keepPreviousData,
    })),
  });
  const projects = useQueries({
    queries: wanted.map((w) => ({
      queryKey: ["agents", w.id, "projects"],
      queryFn: async () => (await api<{ projects: AgentProject[] }>(spacePath(w.id, "/projects"))).projects,
    })),
  });
  const selected = params.get("task");
  const project = projects.flatMap((q) => q.data ?? []).find((p) => p.id === params.get("project")) ?? null;
  const select = (task: string | null, to: { space?: string; project?: string | null } = {}) => {
    const space = to.space ?? only?.id;
    const inProject = to.project === undefined ? project?.id : to.project;
    setParams({ ...(space ? { space } : {}), ...(inProject ? { project: inProject } : {}), ...(task ? { task } : {}) });
  };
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
        agents: team.agents.filter((a) => !a.revokedAt && a.ownerUserId === userId),
        others: team.agents.filter((a) => !a.revokedAt && a.ownerUserId !== userId),
        showOthers,
        allAgents: team.agents,
        tasks: work,
        projects: projects[i]!.data ?? [],
        settings: team.settings,
        userId,
        isOwner: w.role === "owner",
        personal: w.kind === "personal",
        canEdit: atLeast(role, "editor"),
        canComment: atLeast(role, "commenter"),
        openTask: (id) => {
          setDialog(null);
          // A task of another project is shown among its own.
          const its = work.find((x) => x.id === id)?.project?.id ?? null;
          select(id, id && project && its !== project.id ? { project: its } : {});
        },
      },
    ];
  });
  if (!list.length || waiting || !spaces.length) {
    return <ErrorText error={workspaces.error ?? agents.find((q) => q.error)?.error ?? tasks.find((q) => q.error)?.error} />;
  }

  const every = spaces.flatMap((s) => s.tasks);
  const all = project ? every.filter((x) => x.project?.id === project.id) : every;
  const team = agentsOf(spaces);
  const theirs = agentsOf(spaces.map((s) => ({ agents: s.others })));
  const owners = [...new Map(theirs.map((a) => [a.agent.ownerUserId, a.agent.ownerName]))].sort(([, a], [, b]) => a.localeCompare(b));
  // Those made by another stand under it.
  const top = team.filter((a) => !a.agent.parentAgentId);
  const subsOf = (of: AgentInSpaces, among: AgentInSpaces[]) => among.filter((a) => of.members.some((m) => m.id === a.agent.parentAgentId)).sort(presentFirst);
  const row = (a: AgentInSpaces, among: AgentInSpaces[], agent = a.agent, doing?: string | null) => (
    <div key={a.id}>
      <AgentRow agent={agent} doing={doing} onClick={() => setDialog({ agent: a.id })} />
      {subsOf(a, among).map((sub) => (
        <div key={sub.id} className="ml-[18px] border-l border-neutral-200 pl-1.5 dark:border-neutral-800" data-sub-agent>
          <AgentRow agent={sub.agent} onClick={() => setDialog({ agent: sub.id })} />
        </div>
      ))}
    </div>
  );
  const global = top.filter((a) => a.agent.scope !== "conversation").sort(presentFirst);
  const loose = top.filter((a) => a.agent.scope === "conversation" && !a.agent.projectId).sort(presentFirst);
  const canEdit = spaces.some((s) => s.canEdit);
  const task = every.find((x) => x.id === selected);
  const taskSpace = spaces.find((s) => s.spaceId === task?.spaceId);
  const view = selected === ACTIVITY || selected === CLOSED || selected === PLAN ? selected : "board";
  const closed = all.filter((x) => stageOf(x) === "closed");
  const projectList = spaces.flatMap((s) => s.projects.map((p) => ({ project: p, tasks: s.tasks.filter((x) => x.project?.id === p.id) })));
  const place = project?.name ?? t("agents.back");
  return (
    <AgentBoardProvider value={spaces}>
      <div className="flex h-full" data-agents-page>
        <nav
          className="flex w-60 shrink-0 flex-col gap-5 overflow-y-auto border-r border-neutral-200 bg-neutral-50/70 p-3 max-md:hidden 2xl:w-68 dark:border-neutral-800 dark:bg-neutral-950/30"
          aria-label={t("agents.title")}
          data-agents-list
        >
          {list.length > 1 && (
            <Picker
              label={t("agents.space")}
              options={[{ value: "", label: t("tokens.allSpaces") }, ...list.map((w) => ({ value: w.id, label: workspaceName(w) }))]}
              value={only?.id ?? ""}
              onChange={([id]) => select(null, { space: id, project: null })}
              className="w-full"
            />
          )}
          <div className="space-y-0.5">
            <RailRow active={!project} onClick={() => select(null, { project: null })} data={{ "data-project": "all" }}>
              <Layers size={17} className="shrink-0 text-neutral-500" />
              <span className="min-w-0 flex-1 truncate">{t("agents.back")}</span>
              <Open tasks={every} userId={userId} />
            </RailRow>
            <RailRow onClick={() => setDialog("agents")} data={{ "data-open-rules": "" }}>
              <ScrollText size={17} className="shrink-0 text-neutral-500" />
              <span className="min-w-0 flex-1 truncate">{t("agents.rules.title")}</span>
            </RailRow>
          </div>
          <RailSection
            title={t("agents.projects")}
            add={canEdit ? { label: t("agents.project.new"), onClick: () => setDialog("project"), data: "new-project" } : null}
          >
            {projectList.map(({ project: p, tasks: its }) => {
              const here = p.id === project?.id;
              const open = opened[p.id] ?? here;
              const members = inProject(p, top, its);
              return (
                <div key={p.id}>
                  <RailRow
                    active={here}
                    expanded={open}
                    onClick={() => {
                      setOpened((o) => ({ ...o, [p.id]: here && !selected ? !open : true }));
                      select(null, { project: p.id });
                    }}
                    data={{ "data-project": p.name }}
                  >
                    <Folder size={17} className="shrink-0" style={{ color: projectColor(p.id) }} fill="currentColor" fillOpacity={0.2} />
                    <span className="min-w-0 flex-1 truncate">{p.name}</span>
                    <Open tasks={its} userId={userId} />
                    <ChevronRight size={14} className={`shrink-0 text-neutral-400 transition-transform ${open ? "rotate-90" : ""}`} />
                  </RailRow>
                  {open && (
                    <div className="mt-0.5 mb-1.5 ml-4 space-y-0.5 border-l border-neutral-200 pl-1.5 dark:border-neutral-800" data-project-agents={p.name}>
                      {members.map((a) => row(a, a.agent.scope === "conversation" ? team : []))}
                      {canEdit && (
                        <RailRow onClick={() => setDialog({ connect: "chat", to: p.id })} data={{ "data-join": p.name }}>
                          <Plus size={15} className="mx-[2.5px] shrink-0 text-neutral-400" />
                          <span className="min-w-0 flex-1 truncate text-neutral-500">{t("agents.connect.title")}</span>
                        </RailRow>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
            {!projectList.length && canEdit && (
              <RailRow onClick={() => setDialog("project")} data={{ "data-first-project": "" }}>
                <Plus size={17} className="shrink-0 text-neutral-500" />
                <span className="min-w-0 flex-1 truncate">{t("agents.project.new")}</span>
              </RailRow>
            )}
          </RailSection>
          {loose.length > 0 && (
            <RailSection title={t("agents.team.loose")} add={null}>
              {loose.map((a) => row(a, team))}
            </RailSection>
          )}
          <RailSection
            title={t("agents.team.global")}
            add={canEdit ? { label: t("agents.connect.title"), onClick: () => setDialog({ connect: "terminal", to: null }), data: "open-connect" } : null}
          >
            {global.map((a) =>
              row(a, team, mostTelling(a), a.members.find((m) => m.status === "busy" && m.currentTaskTitle && !quotaOut(m.quota))?.currentTaskTitle),
            )}
            {!global.length && canEdit && (
              <RailRow onClick={() => setDialog({ connect: "terminal", to: null })} data={{ "data-first-agent": "" }}>
                <Plus size={17} className="shrink-0 text-neutral-500" />
                <span className="min-w-0 flex-1 truncate">{t("agents.connect.title")}</span>
              </RailRow>
            )}
          </RailSection>
          {theirs.length > 0 && (
            <div className="mt-auto space-y-5 border-t border-neutral-200 pt-3 dark:border-neutral-800">
              <RailRow expanded={showOthers} onClick={() => setShowOthers((on) => !on)} data={{ "data-others": "" }}>
                <Users size={17} className="shrink-0 text-neutral-500" />
                <span className="min-w-0 flex-1 truncate">{t("agents.others")}</span>
                <span className="text-xs text-neutral-500 tabular-nums">{theirs.length}</span>
                <ChevronRight size={14} className={`shrink-0 text-neutral-400 transition-transform ${showOthers ? "rotate-90" : ""}`} />
              </RailRow>
              {showOthers &&
                owners.map(([id, name]) => (
                  <RailSection key={id} title={name} add={null}>
                    {theirs
                      .filter((a) => a.agent.ownerUserId === id && !a.agent.parentAgentId)
                      .sort(presentFirst)
                      .map((a) => row(a, theirs, mostTelling(a)))}
                  </RailSection>
                ))}
            </div>
          )}
        </nav>

        <div className="flex min-w-0 flex-1 flex-col">
          <header className="flex min-h-14 shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b border-neutral-200 px-3 py-2 md:px-5 dark:border-neutral-800">
            <MenuButton />
            {task ? (
              <button
                type="button"
                onClick={() => select(null)}
                className="-ml-2 flex min-w-0 items-center gap-1.5 rounded-md px-2 py-1 text-sm text-neutral-500 outline-none hover:bg-neutral-100 hover:text-neutral-900 focus-visible:ring-2 focus-visible:ring-neutral-400/60 dark:hover:bg-neutral-800 dark:hover:text-neutral-100"
                data-back
              >
                <ChevronLeft size={17} className="shrink-0" />
                <span className="truncate">{place}</span>
              </button>
            ) : (
              <>
                <h1 className="min-w-0 truncate text-lg font-semibold max-md:hidden">{place}</h1>
                {/* The rail in little, on a phone. */}
                <Picker
                  bare
                  arrow
                  label={t("agents.project")}
                  options={[{ value: "", label: t("agents.back") }, ...projectList.map(({ project: p }) => ({ value: p.id, label: p.name }))]}
                  value={project?.id ?? ""}
                  onChange={([id]) => select(null, { project: id || null })}
                  className="mx-0 font-semibold md:hidden"
                />
                {project && (
                  <button
                    type="button"
                    onClick={() => setDialog(project)}
                    aria-label={t("agents.project.settings")}
                    title={t("agents.project.settings")}
                    className="flex min-w-0 items-center gap-1.5 rounded-md px-2 py-1 text-sm text-neutral-500 outline-none hover:bg-neutral-100 hover:text-neutral-900 focus-visible:ring-2 focus-visible:ring-neutral-400/60 dark:hover:bg-neutral-800 dark:hover:text-neutral-100"
                    data-edit-project={project.name}
                  >
                    <Settings2 size={16} className="shrink-0" />
                    {project.repository && <span className="truncate max-lg:hidden">{project.repository.replace(/^https?:\/\/(github\.com\/)?/, "")}</span>}
                  </button>
                )}
                <Segments
                  className="max-md:order-last max-md:w-full"
                  label={place}
                  options={[
                    { value: "board", label: t("agents.board"), data: "board" },
                    { value: CLOSED, label: closed.length ? `${t("agents.group.closed")} ${closed.length}` : t("agents.group.closed"), data: CLOSED },
                    { value: ACTIVITY, label: t("agents.activity"), data: ACTIVITY },
                    // Plans are of the computers' agents, whatever the project.
                    ...(project ? [] : [{ value: PLAN, label: t("agents.plan"), data: PLAN }]),
                  ]}
                  value={view}
                  onChange={(v) => select(v === "board" ? null : v)}
                />
              </>
            )}
            <span className="flex-1" />
            <SyncStatus />
            <Button variant="ghost" className="md:hidden" onClick={() => setDialog("agents")} title={t("agents.team.title")}>
              <Bot size={18} />
            </Button>
            {canEdit && (
              <Button onClick={() => setDialog("task")} title={t("agents.newTask")} data-open-new-task>
                <Plus size={16} /> <span className="max-sm:hidden">{t("agents.newTask")}</span>
              </Button>
            )}
          </header>
          <section className="min-h-0 flex-1 overflow-y-auto" data-agents-detail>
            {task && taskSpace ? (
              <AgentSpaceProvider value={taskSpace}>
                <TaskView key={task.id} task={task} />
              </AgentSpaceProvider>
            ) : view === ACTIVITY ? (
              <ActivityView spaces={spaces} project={project} />
            ) : view === PLAN ? (
              <PlanUsage agents={global} />
            ) : view === CLOSED ? (
              <div className="grid grid-cols-[repeat(auto-fill,minmax(min(17rem,100%),1fr))] items-start gap-3 p-3 md:p-4">
                {closed.map((x) => (
                  <TaskCard key={x.id} task={x} space={spaces.find((s) => s.spaceId === x.spaceId)!} place={!project} />
                ))}
              </div>
            ) : (
              <Board tasks={all} spaces={spaces} inProject={!!project} />
            )}
          </section>
        </div>
      </div>
      {dialog === "task" && (
        <NewTaskDialog
          project={project ?? projectList.find(({ project: p }) => p.id === task?.project?.id)?.project ?? null}
          onClose={closeDialog}
          onCreated={(made) => select(null, project ? { project: made.project?.id ?? null } : {})}
        />
      )}
      {typeof dialog === "object" && dialog && "connect" in dialog && (
        <ConnectAgentsDialog first={dialog.connect} projectId={dialog.to} onClose={closeDialog} />
      )}
      {(dialog === "agents" || (typeof dialog === "object" && dialog && "agent" in dialog)) && (
        <AgentsDialog
          first={dialog === "agents" ? null : dialog.agent}
          onClose={closeDialog}
          onConnect={() => setDialog({ connect: project ? "chat" : "terminal", to: project?.id ?? null })}
        />
      )}
      {(dialog === "project" || (typeof dialog === "object" && dialog && "pageIds" in dialog)) && (
        <ProjectDialog
          project={dialog === "project" ? undefined : dialog}
          onClose={closeDialog}
          onSaved={(saved) => select(null, { project: saved.id })}
          onDeleted={() => select(null, { project: null })}
        />
      )}
    </AgentBoardProvider>
  );
}

function RailSection({ title, add, children }: { title: string; add: { label: string; onClick: () => void; data: string } | null; children: ReactNode }) {
  return (
    <div>
      <div className="mb-1 flex h-7 items-center pl-2">
        <span className="flex-1 text-xs font-medium text-neutral-500">{title}</span>
        {add && (
          <button
            type="button"
            onClick={add.onClick}
            aria-label={add.label}
            title={add.label}
            className="rounded-md p-1.5 text-neutral-500 outline-none hover:bg-neutral-200/60 hover:text-neutral-900 focus-visible:ring-2 focus-visible:ring-neutral-400/60 dark:hover:bg-neutral-800 dark:hover:text-neutral-100"
            {...{ [`data-${add.data}`]: "" }}
          >
            <Plus size={16} />
          </button>
        )}
      </div>
      <div className="space-y-0.5">{children}</div>
    </div>
  );
}

/** The agents there now before the others. */
const presentFirst = (a: AgentInSpaces, b: AgentInSpaces) => {
  const rank = ({ members }: AgentInSpaces) => (members.every((m) => m.status === "offline") ? 1 : 0);
  return rank(a) - rank(b) || a.agent.name.localeCompare(b.agent.name);
};

/** Who is on a project: the conversations that joined it, and the global agents working on one of its tasks. */
export const inProject = (project: Pick<AgentProject, "id" | "spaceId">, team: AgentInSpaces[], tasks: Pick<AgentTaskInfo, "id">[]): AgentInSpaces[] =>
  team
    .flatMap((a) => {
      const member = a.members.find((m) => m.spaceId === project.spaceId);
      if (!member) return [];
      const here = member.scope === "conversation" ? member.projectId === project.id : tasks.some((x) => x.id === member.currentTaskId);
      return here ? [{ ...a, agent: member }] : [];
    })
    .sort(presentFirst);

function AgentRow({ agent, doing, onClick }: { agent: AgentInfo; doing?: string | null; onClick: () => void }) {
  const away = agent.status === "offline";
  return (
    <RailRow onClick={onClick} data={{ "data-agent": agent.name }}>
      <AgentMark kind={agent.kind} size={20} agent={agent} />
      <span className={`min-w-0 flex-1 ${away ? "opacity-60" : ""}`}>
        <span className="block truncate">{agent.name}</span>
        <span className="block truncate text-xs text-neutral-500">{doing || agentDoing(agent)}</span>
      </span>
    </RailRow>
  );
}

function RailRow({
  active,
  expanded,
  onClick,
  data,
  children,
}: {
  active?: boolean;
  expanded?: boolean;
  onClick: () => void;
  data: Record<string, string>;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-current={active || undefined}
      aria-expanded={expanded}
      {...data}
      className={`flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left text-sm outline-none focus-visible:ring-2 focus-visible:ring-neutral-400/60 ${
        active ? "bg-white font-medium shadow-xs dark:bg-neutral-800" : "hover:bg-neutral-200/50 dark:hover:bg-neutral-800/50"
      }`}
    >
      {children}
    </button>
  );
}

/** How many of the tasks are open, marked when some wait for a person. */
function Open({ tasks, userId }: { tasks: AgentTaskInfo[]; userId: string }) {
  const open = tasks.filter((x) => stageOf(x) !== "closed");
  if (!open.length) return null;
  return (
    <span className="flex shrink-0 items-center gap-1.5 text-xs font-normal text-neutral-500 tabular-nums">
      {open.some((x) => stageOf(x, userId) === "attention") && <span className="size-1.5 rounded-full bg-red-500" title={t("agents.group.attention")} />}
      {open.length}
    </span>
  );
}

const PROJECT_COLORS = ["#2563eb", "#0d9488", "#c2410c", "#7c3aed", "#be185d", "#4d7c0f", "#0369a1", "#a16207"];
/** Always the same one for a project, so that it is told at a glance among others. */
export const projectColor = (id: string) => PROJECT_COLORS[[...id].reduce((n, c) => (n * 31 + c.charCodeAt(0)) >>> 0, 7) % PROJECT_COLORS.length]!;

function ActivityView({ spaces, project }: { spaces: AgentSpace[]; project: AgentProject | null }) {
  const [chosen, setChosen] = useState<string | null>(null);
  // Where agents work, rather than a space without any.
  const space = spaces.find((s) => s.spaceId === (project?.spaceId ?? chosen)) ?? spaces.find((s) => s.agents.length) ?? spaces[0]!;
  return (
    <div className="flex min-h-full flex-col px-4 pt-5 md:px-8">
      <div className="mb-4 empty:hidden">
        {spaces.length > 1 && !project && (
          <Picker
            bare
            arrow
            label={t("agents.space")}
            options={spaces.map((s) => ({ value: s.spaceId, label: s.name }))}
            value={space.spaceId}
            onChange={([id]) => setChosen(id!)}
            className="mx-0"
          />
        )}
      </div>
      <AgentSpaceProvider value={space}>
        <Timeline key={project?.id ?? space.spaceId} taskId={null} projectId={project?.id} />
      </AgentSpaceProvider>
    </div>
  );
}

const LANE: Record<Stage, { dot: string; text: string }> = {
  todo: { dot: "bg-neutral-400", text: "text-neutral-700 dark:text-neutral-300" },
  active: { dot: "bg-blue-500", text: "text-blue-700 dark:text-blue-300" },
  attention: { dot: "bg-red-500", text: "text-red-700 dark:text-red-300" },
  review: { dot: "bg-amber-500", text: "text-amber-700 dark:text-amber-300" },
  closed: { dot: "bg-emerald-500", text: "text-emerald-700 dark:text-emerald-300" },
};

/** The tasks still open in lanes, by who has to move next. */
function Board({ tasks, spaces, inProject }: { tasks: AgentTaskInfo[]; spaces: AgentSpace[]; inProject: boolean }) {
  const groups = groupTasks(tasks, spaces[0]?.userId);
  return (
    <div className="flex gap-3 p-3 max-md:flex-col md:h-full md:overflow-x-auto md:p-4" data-board>
      {STAGES.filter((stage) => stage !== "closed").map((stage) => (
        <section
          key={stage}
          aria-label={t(`agents.group.${stage}`)}
          className={`flex min-w-0 flex-col rounded-xl bg-neutral-100/70 md:min-w-52 md:flex-1 dark:bg-neutral-800/30 ${groups[stage].length ? "" : "max-md:hidden"}`}
          data-stage={stage}
          data-count={groups[stage].length}
        >
          <div className="flex h-11 shrink-0 items-center gap-2 px-3.5 text-sm">
            <span className={`size-2 rounded-full ${LANE[stage].dot}`} />
            <span className={`font-medium ${LANE[stage].text}`}>{t(`agents.group.${stage}`)}</span>
            <span className="ml-auto text-neutral-500 tabular-nums">{groups[stage].length}</span>
          </div>
          <div className="space-y-2 px-2 pb-2 md:min-h-0 md:flex-1 md:overflow-y-auto">
            {groups[stage].map((task) => (
              <TaskCard key={task.id} task={task} space={spaces.find((s) => s.spaceId === task.spaceId)!} place={!inProject} />
            ))}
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

function TaskCard({ task, space, place }: { task: AgentTaskInfo; space: AgentSpace; place: boolean }) {
  const { allAgents, openTask, userId } = space;
  const stage = stageOf(task, userId);
  const theirs = !!task.ownerUserId && task.ownerUserId !== userId;
  const reviewer = stage === "review" ? allAgents.find((a) => a.id === task.reviewerAgentId) : undefined;
  const assignee = allAgents.find((a) => a.id === task.assigneeAgentId);
  // Given to several, taken by none yet.
  const on = reviewer ? [reviewer] : assignee ? [assignee] : allAgents.filter((a) => task.assigneeAgentIds.includes(a.id));
  const waits = stage === "attention";
  const reason = whyWaiting(task, userId, on);
  const color =
    stage === "todo" || task.status === "cancelled"
      ? "text-neutral-500"
      : `font-medium ${LANE[task.status === "blocked" && !waits ? (task.waitsFor === "quota" ? "review" : "attention") : stage].text}`;
  const says = (reason || (stage === "active" && task.progressNote) || t(`agents.status.${task.status}`)).replace(/`|\*\*/g, "");
  const pr = task.prUrl?.match(/\/(?:pull|merge_requests)\/(\d+)/)?.[1];
  return (
    <button
      type="button"
      onClick={() => openTask(task.id)}
      data-list-item={task.id}
      className={`block w-full overflow-hidden rounded-lg border text-left shadow-xs outline-none transition-shadow hover:shadow-md focus-visible:ring-2 focus-visible:ring-blue-500/60 ${
        waits ? "border-red-300 bg-red-50 dark:border-red-900 dark:bg-red-950/40" : "border-neutral-200 bg-white dark:border-neutral-700 dark:bg-neutral-900"
      }`}
    >
      <span className="block px-3.5 pt-3 pb-3">
        {(place || theirs) && (
          <span className="mb-1.5 flex items-center gap-1.5 text-xs text-neutral-500">
            {place && (
              <>
                {task.project && <span className="size-2 shrink-0 rounded-xs" style={{ background: projectColor(task.project.id) }} />}
                <span className="truncate">{task.project?.name ?? space.name}</span>
              </>
            )}
            {theirs && task.ownerName && <span className={`truncate ${place ? "ml-auto" : ""}`}>{task.ownerName}</span>}
          </span>
        )}
        <span className="flex items-start gap-2">
          <span
            className={`line-clamp-3 min-w-0 flex-1 text-sm leading-snug font-semibold [overflow-wrap:anywhere] ${task.status === "cancelled" ? "text-neutral-500 line-through" : ""}`}
          >
            {task.title}
          </span>
          {(task.priority === "urgent" || task.priority === "high") && (
            <span className="flex pt-0.5">
              <PriorityMark priority={task.priority} />
            </span>
          )}
        </span>
        {(task.branch || pr) && (
          <span className="mt-2 flex items-center gap-3 font-mono text-xs text-neutral-500">
            {task.branch && (
              <span className="flex min-w-0 items-center gap-1.5">
                <GitBranch size={13} className="shrink-0" />
                <span className="truncate">{task.branch}</span>
              </span>
            )}
            {pr && (
              <span className="flex shrink-0 items-center gap-1 text-neutral-700 dark:text-neutral-300">
                <GitPullRequest size={13} className="text-emerald-600 dark:text-emerald-400" />#{pr}
              </span>
            )}
          </span>
        )}
      </span>
      <span
        className={`flex items-start gap-2 border-t px-3.5 py-2.5 text-xs ${waits ? "border-red-200 dark:border-red-900" : "border-neutral-100 dark:border-neutral-800"}`}
      >
        {on.length > 0 && (
          <span className="flex shrink-0 gap-1" title={on.map((a) => a.name).join(", ")}>
            {on.slice(0, 4).map((a) => (
              <AgentMark key={a.id} kind={a.kind} size={16} />
            ))}
          </span>
        )}
        <span className={`line-clamp-2 min-w-0 flex-1 [overflow-wrap:anywhere] ${color}`}>{says}</span>
        <Ago at={task.updatedAt} className="shrink-0 text-neutral-500" />
      </span>
      {stage === "active" && task.progressPercent !== null && (
        <span className="block h-0.5 bg-neutral-100 dark:bg-neutral-800" title={`${task.progressPercent}%`}>
          <span className="block h-full bg-blue-500" style={{ width: `${task.progressPercent}%` }} />
        </span>
      )}
    </button>
  );
}
