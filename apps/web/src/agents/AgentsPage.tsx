import { useEffect, useRef, useState, type ReactNode } from "react";
import { useSearchParams } from "react-router-dom";
import { keepPreviousData, useQueries } from "@tanstack/react-query";
import { ChevronDown, ChevronLeft, ChevronRight, Folder, Layers, Plug, Plus, ScrollText, Settings2, Users } from "lucide-react";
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
import { ErrorText } from "../components/ui";
import { api } from "../lib/api";
import { workspaceName } from "../lib/labels";
import { useWorkspaces } from "../lib/queries";
import { useSession } from "../lib/session";
import { AgentView, mostTelling } from "./AgentView";
import { Board, projectColor, TaskCard } from "./Board";
import { ConnectorsDialog } from "./ConnectorsDialog";
import { ConnectAgentsDialog, type ConnectWay } from "./ConnectAgents";
import { AgentBoardProvider, agentsOf, AgentSpaceProvider, spacePath, stageOf, workloadOf, type AgentInSpaces, type AgentSpace } from "./data";
import { NewTaskDialog } from "./NewTask";
import { AgentMark, agentDoing, Button, IconButton, Picker, Segments } from "./parts";
import { PlanUsage } from "./PlanUsage";
import { ProjectDialog } from "./ProjectDialog";
import { RulesDialog } from "./RulesDialog";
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
  const [dialog, setDialog] = useState<"task" | "rules" | "connectors" | "project" | AgentProject | { connect: ConnectWay; to: string | null } | null>(null);
  // The projects opened or closed by hand; the one shown is open.
  const [opened, setOpened] = useState<Record<string, boolean>>({});
  // On a phone the rail comes over the page.
  const [railOpen, setRailOpen] = useState(false);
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
    setRailOpen(false);
    setParams({ ...(space ? { space } : {}), ...(inProject ? { project: inProject } : {}), ...(task ? { task } : {}) });
  };
  const openAgent = (agent: string) => {
    setRailOpen(false);
    setParams({ ...(only ? { space: only.id } : {}), ...(project ? { project: project.id } : {}), agent });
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
        openAgent,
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
  const wantedAgent = params.get("agent");
  const agent = [...team, ...theirs].find((a) => a.id === wantedAgent);
  const row = (a: AgentInSpaces, among: AgentInSpaces[], shown = a.agent, doing?: string | null) => (
    <div key={a.id}>
      <AgentRow agent={shown} doing={doing} queued={workloadOf(a.members, every).queued.length} active={a.id === agent?.id} onClick={() => openAgent(a.id)} />
      {subsOf(a, among).map((sub) => (
        <div key={sub.id} className="pl-6" data-sub-agent>
          <AgentRow agent={sub.agent} queued={workloadOf(sub.members, every).queued.length} active={sub.id === agent?.id} onClick={() => openAgent(sub.id)} />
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
  const closed = all.filter((x) => stageOf(x) === "closed").sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const projectList = spaces.flatMap((s) => s.projects.map((p) => ({ project: p, tasks: s.tasks.filter((x) => x.project?.id === p.id) })));
  const place = project?.name ?? t("agents.back");
  const connect = (way: ConnectWay, to: string | null = null) => setDialog({ connect: way, to });
  const rail = (
    <>
      {list.length > 1 && (
        <Picker
          label={t("agents.space")}
          options={[{ value: "", label: t("tokens.allSpaces") }, ...list.map((w) => ({ value: w.id, label: workspaceName(w) }))]}
          value={only?.id ?? ""}
          onChange={([id]) => select(null, { space: id, project: null })}
          className="w-full shrink-0"
        />
      )}
      <div>
        <RailRow active={!project && !agent} onClick={() => select(null, { project: null })} data={{ "data-project": "all" }}>
          <Layers size={18} className="shrink-0 text-link" />
          <span className="min-w-0 flex-1 truncate">{t("agents.back")}</span>
          <Open tasks={every} userId={userId} />
        </RailRow>
        <RailRow onClick={() => setDialog("rules")} data={{ "data-open-rules": "" }}>
          <ScrollText size={18} className="shrink-0 text-link" />
          <span className="min-w-0 flex-1 truncate">{t("agents.rules.title")}</span>
        </RailRow>
        <RailRow onClick={() => setDialog("connectors")} data={{ "data-open-connectors": "" }}>
          <Plug size={18} className="shrink-0 text-link" />
          <span className="min-w-0 flex-1 truncate">{t("connectors.title")}</span>
        </RailRow>
      </div>
      <RailSection
        title={t("agents.projects")}
        add={canEdit ? { label: t("agents.project.new"), onClick: () => setDialog("project"), data: "new-project" } : null}
      >
        {projectList.map(({ project: p, tasks: its }) => {
          const here = p.id === project?.id;
          const open = opened[p.id] ?? (here || agent?.agent.projectId === p.id);
          const members = inProject(p, top, its);
          return (
            <div key={p.id}>
              <RailRow
                active={here && !agent}
                expanded={open}
                onClick={() => {
                  setOpened((o) => ({ ...o, [p.id]: here && !selected && !agent ? !open : true }));
                  select(null, { project: p.id });
                }}
                data={{ "data-project": p.name }}
              >
                <Folder size={18} className="shrink-0" style={{ color: projectColor(p.id) }} fill="currentColor" fillOpacity={0.2} />
                <span className="min-w-0 flex-1 truncate">{p.name}</span>
                <Open tasks={its} userId={userId} />
                <ChevronRight size={14} className={`shrink-0 text-dim transition-transform ${open ? "rotate-90" : ""}`} />
              </RailRow>
              {open && (
                <div className="mb-1 pl-5" data-project-agents={p.name}>
                  {members.map((a) => row(a, a.agent.scope === "conversation" ? team : []))}
                  {canEdit && (
                    <RailRow onClick={() => connect("chat", p.id)} data={{ "data-join": p.name }}>
                      <Plus size={16} className="mx-1 shrink-0 text-link" />
                      <span className="min-w-0 flex-1 truncate text-link">{t("agents.connect.title")}</span>
                    </RailRow>
                  )}
                </div>
              )}
            </div>
          );
        })}
        {!projectList.length && canEdit && (
          <RailRow onClick={() => setDialog("project")} data={{ "data-first-project": "" }}>
            <Plus size={18} className="shrink-0 text-link" />
            <span className="min-w-0 flex-1 truncate text-link">{t("agents.project.new")}</span>
          </RailRow>
        )}
      </RailSection>
      <RailSection
        title={t("agents.team.global")}
        add={canEdit ? { label: t("agents.connect.title"), onClick: () => connect("terminal"), data: "open-connect" } : null}
      >
        {global.map((a) =>
          row(a, team, mostTelling(a), a.members.find((m) => m.status === "busy" && m.currentTaskTitle && !quotaOut(m.quota))?.currentTaskTitle),
        )}
        {!global.length && canEdit && (
          <RailRow onClick={() => connect("terminal")} data={{ "data-first-agent": "" }}>
            <Plus size={18} className="shrink-0 text-link" />
            <span className="min-w-0 flex-1 truncate text-link">{t("agents.connect.title")}</span>
          </RailRow>
        )}
      </RailSection>
      {(loose.length > 0 || canEdit) && (
        <RailSection
          title={t("agents.team.loose")}
          add={canEdit ? { label: t("agents.connect.title"), onClick: () => connect("chat"), data: "open-chat" } : null}
        >
          {loose.map((a) => row(a, team))}
          {!loose.length && (
            <RailRow onClick={() => connect("chat")} data={{ "data-first-chat": "" }}>
              <Plus size={18} className="shrink-0 text-link" />
              <span className="min-w-0 flex-1 truncate text-link">{t("agents.connect.title")}</span>
            </RailRow>
          )}
        </RailSection>
      )}
      {theirs.length > 0 && (
        <div className="space-y-5">
          <RailRow expanded={showOthers} onClick={() => setShowOthers((on) => !on)} data={{ "data-others": "" }}>
            <Users size={18} className="shrink-0 text-dim" />
            <span className="min-w-0 flex-1 truncate">{t("agents.others")}</span>
            <span className="text-[13px] text-dim tabular-nums">{theirs.length}</span>
            <ChevronRight size={14} className={`shrink-0 text-dim transition-transform ${showOthers ? "rotate-90" : ""}`} />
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
    </>
  );
  const inside = !!task || !!agent;
  return (
    <AgentBoardProvider value={spaces}>
      <div className="flex h-full bg-canvas text-[15px] text-ink" data-agents-page>
        <nav className="flex w-68 shrink-0 flex-col gap-6 overflow-y-auto px-3 py-5 max-md:hidden 2xl:w-76" aria-label={t("agents.title")} data-agents-list>
          {rail}
        </nav>
        {railOpen && <RailSheet onClose={() => setRailOpen(false)}>{rail}</RailSheet>}

        <section key={task?.id ?? agent?.id ?? view} className="@container min-w-0 flex-1 overflow-y-auto" data-agents-detail>
          <div className="mx-auto max-w-[1500px] px-5 pt-4 pb-20 @3xl:px-8 @5xl:px-10">
            <header className="flex min-h-10 items-center gap-2">
              <MenuButton />
              {inside && (
                <button
                  type="button"
                  onClick={() => select(null)}
                  className="-ml-2 flex min-w-0 items-center gap-0.5 rounded-full py-1.5 pr-3 pl-1.5 text-link outline-none hover:bg-link/10 focus-visible:ring-2 focus-visible:ring-accent"
                  data-back
                >
                  <ChevronLeft size={20} className="shrink-0" />
                  <span className="truncate">{place}</span>
                </button>
              )}
              <span className="flex-1" />
              <SyncStatus />
              <button
                type="button"
                onClick={() => setRailOpen(true)}
                aria-label={t("agents.title")}
                className="flex h-10 items-center gap-1 rounded-full bg-fill px-4 outline-none focus-visible:ring-2 focus-visible:ring-accent md:hidden"
                data-open-rail
              >
                <Users size={17} />
                <ChevronDown size={14} className="text-dim" />
              </button>
              {canEdit && (
                <Button onClick={() => setDialog("task")} title={t("agents.newTask")} data-open-new-task>
                  <Plus size={17} strokeWidth={2.25} /> {t("agents.newTask")}
                </Button>
              )}
            </header>
            {task && taskSpace ? (
              <AgentSpaceProvider value={taskSpace}>
                <TaskView key={task.id} task={task} />
              </AgentSpaceProvider>
            ) : agent ? (
              <AgentView key={agent.id} {...agent} onLeave={() => select(null)} onConnect={() => connect("terminal")} />
            ) : (
              <>
                <div className="mt-3 mb-8 flex flex-wrap items-center gap-x-6 gap-y-4 @3xl:mb-10">
                  <div className="flex min-w-0 flex-1 items-center gap-2">
                    <h1 className="min-w-0 truncate text-[32px] leading-tight font-semibold tracking-[-0.02em] @3xl:text-[40px]">{place}</h1>
                    {project && (
                      <IconButton label={t("agents.project.settings")} onClick={() => setDialog(project)} data-edit-project={project.name}>
                        <Settings2 size={19} />
                      </IconButton>
                    )}
                  </div>
                  <Segments
                    className="@max-lg:w-full"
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
                </div>
                {view === ACTIVITY ? (
                  <ActivityView spaces={spaces} project={project} />
                ) : view === PLAN ? (
                  <PlanUsage agents={global} />
                ) : view === CLOSED ? (
                  <div className="grid items-start gap-4 @2xl:grid-cols-2 @4xl:grid-cols-3 @7xl:grid-cols-4">
                    {closed.map((x) => (
                      <TaskCard key={x.id} task={x} space={spaces.find((s) => s.spaceId === x.spaceId)!} place={!project} />
                    ))}
                  </div>
                ) : (
                  <Board tasks={all} spaces={spaces} inProject={!!project} />
                )}
              </>
            )}
          </div>
        </section>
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
      {(dialog === "connectors" || params.has("connectors")) && (
        <ConnectorsDialog
          onClose={() => {
            closeDialog();
            if (params.has("connectors")) select(selected);
          }}
        />
      )}
      {dialog === "rules" && <RulesDialog onClose={closeDialog} />}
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

/** The rail over the page, on a phone. */
function RailSheet({ onClose, children }: { onClose: () => void; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    box.current?.focus();
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && !e.defaultPrevented && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div className="fixed inset-0 z-40 bg-black/40 md:hidden" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div
        ref={box}
        tabIndex={-1}
        role="dialog"
        aria-label={t("agents.title")}
        className="absolute inset-y-0 right-0 flex w-[min(20rem,88vw)] flex-col gap-6 overflow-y-auto rounded-l-[22px] bg-canvas px-3 py-5 shadow-2xl outline-none"
        data-rail-sheet
      >
        {children}
      </div>
    </div>
  );
}

function RailSection({ title, add, children }: { title: string; add: { label: string; onClick: () => void; data: string } | null; children: ReactNode }) {
  return (
    <div>
      <div className="mb-0.5 flex h-8 items-center pl-3">
        <span className="flex-1 truncate text-[13px] font-semibold text-dim">{title}</span>
        {add && (
          <IconButton label={add.label} onClick={add.onClick} className="size-8 text-link hover:text-link" {...{ [`data-${add.data}`]: "" }}>
            <Plus size={17} />
          </IconButton>
        )}
      </div>
      {children}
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

function AgentRow({
  agent,
  doing,
  queued,
  active,
  onClick,
}: {
  agent: AgentInfo;
  doing?: string | null;
  /** How many tasks wait for it. */
  queued: number;
  active: boolean;
  onClick: () => void;
}) {
  const away = agent.status === "offline";
  return (
    <RailRow active={active} onClick={onClick} data={{ "data-agent": agent.name }}>
      <AgentMark kind={agent.kind} size={22} agent={agent} />
      <span className={`min-w-0 flex-1 ${away ? "opacity-60" : ""}`}>
        <span className="block truncate">{agent.name}</span>
        <span className="block truncate text-[13px] font-normal text-dim">{doing || agentDoing(agent)}</span>
      </span>
      {queued > 0 && (
        <span className="shrink-0 rounded-full bg-fill px-2 py-0.5 text-[12px] text-dim tabular-nums" title={t("agents.work.queued")} data-queued>
          +{queued}
        </span>
      )}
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
      className={`flex w-full items-center gap-3 rounded-xl px-3 py-2 text-left text-[15px] leading-snug outline-none focus-visible:ring-2 focus-visible:ring-accent ${
        active ? "bg-card font-medium" : "hover:bg-fill"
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
    <span className="flex shrink-0 items-center gap-1.5 text-[13px] font-normal text-dim tabular-nums">
      {open.some((x) => stageOf(x, userId) === "attention") && <span className="size-1.5 rounded-full bg-bad" title={t("agents.group.attention")} />}
      {open.length}
    </span>
  );
}

function ActivityView({ spaces, project }: { spaces: AgentSpace[]; project: AgentProject | null }) {
  const [chosen, setChosen] = useState<string | null>(null);
  // Where agents work, rather than a space without any.
  const space = spaces.find((s) => s.spaceId === (project?.spaceId ?? chosen)) ?? spaces.find((s) => s.agents.length) ?? spaces[0]!;
  return (
    <div>
      <div className="mb-4 empty:hidden">
        {spaces.length > 1 && !project && (
          <Picker
            pill
            label={t("agents.space")}
            options={spaces.map((s) => ({ value: s.spaceId, label: s.name }))}
            value={space.spaceId}
            onChange={([id]) => setChosen(id!)}
          />
        )}
      </div>
      <AgentSpaceProvider value={space}>
        <Timeline key={project?.id ?? space.spaceId} taskId={null} projectId={project?.id} />
      </AgentSpaceProvider>
    </div>
  );
}
