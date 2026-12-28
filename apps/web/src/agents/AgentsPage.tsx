import { useEffect, useRef, useState, type ReactNode } from "react";
import { useSearchParams } from "react-router-dom";
import { keepPreviousData, useQueries } from "@tanstack/react-query";
import { Archive, ChevronDown, ChevronLeft, ChevronRight, Folder, Gauge, Layers, Plug, Plus, ScrollText, Settings2, Sparkles, Users, X } from "lucide-react";
import {
  atLeast,
  quotaLow,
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
import { ProjectDialog } from "./ProjectDialog";
import { QuotaView } from "./QuotaView";
import { RulesDialog } from "./RulesDialog";
import { SkillsDialog } from "./SkillsDialog";
import { TaskView } from "./TaskView";
import { Timeline } from "./Timeline";

/** The address of what happens in the space outside of a task. */
const ACTIVITY = "activity";
const CLOSED = "closed";
const QUOTA = "quota";

/** The work of the agents, in all spaces or one: viewport-locked rail on the left, fixed header and contained scrollable views on the right. */
export function AgentsPage() {
  const workspaces = useWorkspaces();
  const [params, setParams] = useSearchParams();
  const [dialog, setDialog] = useState<
    "task" | "rules" | "skills" | "connectors" | "project" | AgentProject | { connect: ConnectWay; to: string | null } | null
  >(null);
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
        <div key={sub.id} className="pl-5" data-sub-agent>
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
  const view = selected === ACTIVITY || selected === CLOSED || selected === QUOTA ? selected : "board";
  const closed = all.filter((x) => stageOf(x) === "closed").sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const projectList = spaces.flatMap((s) => s.projects.map((p) => ({ project: p, tasks: s.tasks.filter((x) => x.project?.id === p.id) })));
  const place = view === QUOTA ? t("agents.quota.panel.title") : (project?.name ?? t("agents.back"));
  const limitedAgents = team.filter((a) => {
    const shown = mostTelling(a);
    return quotaOut(shown.quota) || quotaLow(shown.quota);
  }).length;
  const connect = (way: ConnectWay, to: string | null = null) => {
    setRailOpen(false);
    setDialog({ connect: way, to });
  };
  const openModal = (which: "rules" | "skills" | "connectors" | "project") => {
    setRailOpen(false);
    setDialog(which);
  };

  const railTop = (
    <div className="shrink-0 space-y-2 border-b border-line/70 px-3 py-3">
      {list.length > 1 && (
        <Picker
          label={t("agents.space")}
          options={[{ value: "", label: t("tokens.allSpaces") }, ...list.map((w) => ({ value: w.id, label: workspaceName(w) }))]}
          value={only?.id ?? ""}
          onChange={([id]) => select(null, { space: id, project: null })}
          className="w-full shrink-0"
        />
      )}
      <div className="space-y-0.5">
        <RailRow active={!project && !agent && !task && view !== QUOTA} onClick={() => select(null, { project: null })} data={{ "data-project": "all" }}>
          <Layers size={17} className="shrink-0 text-link" />
          <span className="min-w-0 flex-1 truncate">{t("agents.back")}</span>
          <Open tasks={every} userId={userId} />
        </RailRow>
        <RailRow active={view === QUOTA && !agent && !task} onClick={() => select(QUOTA, { project: null })} data={{ "data-open-quota": "" }}>
          <Gauge size={17} className="shrink-0 text-link" />
          <span className="min-w-0 flex-1 truncate">{t("agents.quota.panel.title")}</span>
          {limitedAgents > 0 && (
            <span className="flex shrink-0 items-center gap-1 text-[12px] font-medium text-bad tabular-nums">
              <span className="size-1.5 rounded-full bg-bad" />
              {limitedAgents}
            </span>
          )}
        </RailRow>
        <RailRow onClick={() => openModal("rules")} data={{ "data-open-rules": "" }}>
          <ScrollText size={17} className="shrink-0 text-link" />
          <span className="min-w-0 flex-1 truncate">{t("agents.rules.title")}</span>
        </RailRow>
        <RailRow onClick={() => openModal("skills")} data={{ "data-open-skills": "" }}>
          <Sparkles size={17} className="shrink-0 text-link" />
          <span className="min-w-0 flex-1 truncate">{t("skills.title")}</span>
        </RailRow>
        <RailRow onClick={() => openModal("connectors")} data={{ "data-open-connectors": "" }}>
          <Plug size={17} className="shrink-0 text-link" />
          <span className="min-w-0 flex-1 truncate">{t("connectors.title")}</span>
        </RailRow>
      </div>
    </div>
  );

  const railBody = (
    <div className="ag-scroll min-h-0 flex-1 space-y-5 overflow-y-auto overscroll-contain px-3 py-3">
      <RailSection
        title={t("agents.projects")}
        add={canEdit ? { label: t("agents.project.new"), onClick: () => openModal("project"), data: "new-project" } : null}
      >
        {projectList
          .filter(({ project: p }) => !p.archivedAt)
          .map(({ project: p, tasks: its }) => {
            const here = p.id === project?.id;
            const open = opened[p.id] ?? (here || agent?.agent.projectId === p.id);
            const members = inProject(p, top, its);
            return (
              <div key={p.id}>
                <RailRow
                  active={here && !agent && !task}
                  expanded={open}
                  onClick={() => {
                    setOpened((o) => ({ ...o, [p.id]: here && !selected && !agent ? !open : true }));
                    select(null, { project: p.id });
                  }}
                  data={{ "data-project": p.name }}
                >
                  <Folder size={17} className="shrink-0" style={{ color: projectColor(p.id) }} fill="currentColor" fillOpacity={0.2} />
                  <span className="min-w-0 flex-1 truncate">{p.name}</span>
                  <Open tasks={its} userId={userId} />
                  <ChevronRight size={14} className={`shrink-0 text-dim transition-transform ${open ? "rotate-90" : ""}`} />
                </RailRow>
                {open && (
                  <div className="mb-1 pl-4" data-project-agents={p.name}>
                    {members.map((a) => row(a, a.agent.scope === "conversation" ? team : []))}
                    {canEdit && (
                      <RailRow onClick={() => connect("chat", p.id)} data={{ "data-join": p.name }}>
                        <Plus size={15} className="mx-0.5 shrink-0 text-link" />
                        <span className="min-w-0 flex-1 truncate text-[14px] text-link">{t("agents.connect.title")}</span>
                      </RailRow>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        {!projectList.some(({ project: p }) => !p.archivedAt) && canEdit && (
          <RailRow onClick={() => openModal("project")} data={{ "data-first-project": "" }}>
            <Plus size={16} className="shrink-0 text-link" />
            <span className="min-w-0 flex-1 truncate text-[14px] text-link">{t("agents.project.new")}</span>
          </RailRow>
        )}
        {projectList.some(({ project: p }) => !!p.archivedAt) && (
          <div className="pt-1">
            <RailRow
              onClick={() => setOpened((o) => ({ ...o, __archived: !(o.__archived ?? !!project?.archivedAt) }))}
              data={{ "data-archived-projects": "" }}
            >
              <Archive size={15} className="shrink-0 text-dim" />
              <span className="min-w-0 flex-1 truncate text-[13px] text-dim">
                {t("agents.project.archived")} ({projectList.filter(({ project: p }) => !!p.archivedAt).length})
              </span>
              <ChevronRight
                size={13}
                className={`shrink-0 text-dim transition-transform ${(opened.__archived ?? !!project?.archivedAt) ? "rotate-90" : ""}`}
              />
            </RailRow>
            {(opened.__archived ?? !!project?.archivedAt) && (
              <div className="mt-0.5 space-y-0.5 pl-3">
                {projectList
                  .filter(({ project: p }) => !!p.archivedAt)
                  .map(({ project: p, tasks: its }) => (
                    <RailRow
                      key={p.id}
                      active={p.id === project?.id && !agent && !task}
                      onClick={() => select(null, { project: p.id })}
                      data={{ "data-project": p.name }}
                    >
                      <Folder size={15} className="shrink-0 text-dim/70" />
                      <span className="min-w-0 flex-1 truncate text-[13.5px] text-dim">{p.name}</span>
                      <Open tasks={its} userId={userId} />
                    </RailRow>
                  ))}
              </div>
            )}
          </div>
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
            <Plus size={16} className="shrink-0 text-link" />
            <span className="min-w-0 flex-1 truncate text-[14px] text-link">{t("agents.connect.title")}</span>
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
              <Plus size={16} className="shrink-0 text-link" />
              <span className="min-w-0 flex-1 truncate text-[14px] text-link">{t("agents.connect.title")}</span>
            </RailRow>
          )}
        </RailSection>
      )}
      {theirs.length > 0 && (
        <div className="space-y-4">
          <RailRow expanded={showOthers} onClick={() => setShowOthers((on) => !on)} data={{ "data-others": "" }}>
            <Users size={17} className="shrink-0 text-dim" />
            <span className="min-w-0 flex-1 truncate">{t("agents.others")}</span>
            <span className="text-[12px] text-dim tabular-nums">{theirs.length}</span>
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
    </div>
  );

  const inside = !!task || !!agent;
  const viewSegments = (
    <Segments
      label={place}
      options={[
        { value: "board", label: t("agents.board"), data: "board" },
        { value: CLOSED, label: closed.length ? `${t("agents.group.closed")} ${closed.length}` : t("agents.group.closed"), data: CLOSED },
        { value: ACTIVITY, label: t("agents.activity"), data: ACTIVITY },
      ]}
      value={view}
      onChange={(v) => select(v === "board" ? null : v)}
    />
  );

  return (
    <AgentBoardProvider value={spaces}>
      <div className="flex h-full overflow-hidden bg-canvas text-[15px] text-ink" data-agents-page>
        <nav
          className="flex h-full w-64 shrink-0 flex-col overflow-hidden border-r border-line bg-card/55 max-md:hidden lg:w-68"
          aria-label={t("agents.title")}
          data-agents-list
        >
          {railTop}
          {railBody}
        </nav>
        {railOpen && (
          <RailSheet onClose={() => setRailOpen(false)}>
            {railTop}
            {railBody}
          </RailSheet>
        )}

        <section className="@container flex h-full min-w-0 flex-1 flex-col overflow-hidden" data-agents-detail>
          {/* Fixed top bar — never shifts when list data updates */}
          <header className="flex h-14 shrink-0 items-center gap-2 border-b border-line bg-card/85 px-3.5 backdrop-blur-md @3xl:px-5">
            <MenuButton />
            {inside ? (
              <button
                type="button"
                onClick={() => select(null)}
                className="-ml-1.5 flex min-w-0 items-center gap-0.5 rounded-lg py-1.5 pr-2.5 pl-1 text-[14px] font-medium text-link outline-none hover:bg-link/10 focus-visible:ring-2 focus-visible:ring-accent"
                data-back
              >
                <ChevronLeft size={18} className="shrink-0" />
                <span className="truncate">{place}</span>
              </button>
            ) : (
              <div className="flex min-w-0 items-center gap-1.5">
                <h1 className="min-w-0 truncate text-[18px] font-semibold tracking-tight @3xl:text-[20px]">{place}</h1>
                {project && (
                  <IconButton label={t("agents.project.settings")} onClick={() => setDialog(project)} className="size-8" data-edit-project={project.name}>
                    <Settings2 size={16} />
                  </IconButton>
                )}
              </div>
            )}
            <span className="flex-1" />
            {!inside && view !== QUOTA && <div className="hidden @2xl:block">{viewSegments}</div>}
            <SyncStatus />
            <button
              type="button"
              onClick={() => setRailOpen(true)}
              aria-label={t("agents.title")}
              className="flex h-9 items-center gap-1 rounded-full bg-fill px-3 text-[13px] font-medium outline-none focus-visible:ring-2 focus-visible:ring-accent md:hidden"
              data-open-rail
            >
              <Users size={16} />
              <ChevronDown size={13} className="text-dim" />
            </button>
            {canEdit && (
              <Button
                small
                onClick={() => setDialog("task")}
                title={t("agents.newTask")}
                className="h-9 px-3.5 text-[13px] sm:px-4 sm:text-[14px]"
                data-open-new-task
              >
                <Plus size={16} strokeWidth={2.25} />
                <span className="max-sm:hidden">{t("agents.newTask")}</span>
              </Button>
            )}
          </header>

          {/* Secondary bar on narrow viewports for Board / Closed / Activity tabs */}
          {!inside && view !== QUOTA && (
            <div className="flex shrink-0 border-b border-line/70 bg-card/60 px-3.5 py-2 @2xl:hidden">
              <Segments
                className="w-full"
                label={place}
                options={[
                  { value: "board", label: t("agents.board"), data: "board" },
                  { value: CLOSED, label: closed.length ? `${t("agents.group.closed")} ${closed.length}` : t("agents.group.closed"), data: CLOSED },
                  { value: ACTIVITY, label: t("agents.activity"), data: ACTIVITY },
                ]}
                value={view}
                onChange={(v) => select(v === "board" ? null : v)}
              />
            </div>
          )}

          {/* Bounded main viewport area */}
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            {task && taskSpace ? (
              <AgentSpaceProvider value={taskSpace}>
                <TaskView key={task.id} task={task} />
              </AgentSpaceProvider>
            ) : agent ? (
              <AgentView key={agent.id} {...agent} onLeave={() => select(null)} onConnect={() => connect("terminal")} />
            ) : view === QUOTA ? (
              <QuotaView team={team} tasks={every} spaces={spaces} onOpenAgent={openAgent} />
            ) : view === ACTIVITY ? (
              <ActivityView spaces={spaces} project={project} />
            ) : view === CLOSED ? (
              <div className="ag-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain p-3.5 @3xl:p-5">
                {closed.length > 0 ? (
                  <div className="mx-auto grid max-w-[1440px] items-start gap-3 @xl:grid-cols-2 @4xl:grid-cols-3 @6xl:grid-cols-4">
                    {closed.map((x) => (
                      <TaskCard key={x.id} task={x} space={spaces.find((s) => s.spaceId === x.spaceId)!} place={!project} />
                    ))}
                  </div>
                ) : (
                  <div className="flex h-60 items-center justify-center text-[14px] text-dim">{t("agents.board.empty")}</div>
                )}
              </div>
            ) : (
              <Board tasks={all} spaces={spaces} inProject={!!project} />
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
      {dialog === "skills" && <SkillsDialog onClose={closeDialog} />}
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
    <div className="fixed inset-0 z-40 bg-black/40 backdrop-blur-[2px] md:hidden" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div
        ref={box}
        tabIndex={-1}
        role="dialog"
        aria-label={t("agents.title")}
        className="absolute inset-y-0 right-0 flex w-[min(20rem,88vw)] flex-col overflow-hidden rounded-l-2xl bg-card shadow-2xl outline-none"
        data-rail-sheet
      >
        <div className="flex h-12 shrink-0 items-center justify-between border-b border-line px-4">
          <span className="text-[15px] font-semibold">{t("agents.title")}</span>
          <IconButton label={t("common.close")} onClick={onClose} className="size-8">
            <X size={16} />
          </IconButton>
        </div>
        {children}
      </div>
    </div>
  );
}

function RailSection({ title, add, children }: { title: string; add: { label: string; onClick: () => void; data: string } | null; children: ReactNode }) {
  return (
    <div>
      <div className="mb-1 flex h-7 items-center pl-2.5">
        <span className="flex-1 truncate text-[12px] font-semibold tracking-wide text-dim uppercase">{title}</span>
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
      <AgentMark kind={agent.kind} size={20} agent={agent} />
      <span className={`min-w-0 flex-1 ${away ? "opacity-60" : ""}`}>
        <span className="block truncate text-[14px]">{agent.name}</span>
        <span className="block truncate text-[12px] font-normal text-dim">{doing || agentDoing(agent)}</span>
      </span>
      {queued > 0 && (
        <span className="shrink-0 rounded-full bg-fill px-1.5 py-0.5 text-[11px] text-dim tabular-nums" title={t("agents.work.queued")} data-queued>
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
      className={`flex w-full items-center gap-2.5 rounded-xl px-2.5 py-1.5 text-left text-[13.5px] leading-snug transition-all outline-none focus-visible:ring-2 focus-visible:ring-accent ${
        active ? "bg-card font-medium text-ink shadow-[0_1px_2px_rgb(15_23_42/0.06),0_0_0_1px_var(--ag-line)]" : "text-ink/85 hover:bg-fill/80 hover:text-ink"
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
    <span className="flex shrink-0 items-center gap-1.5 text-[12px] font-normal text-dim tabular-nums">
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
    <div className="mx-auto flex h-full min-h-0 w-full max-w-4xl flex-1 flex-col overflow-hidden pt-3.5 @3xl:pt-5">
      {spaces.length > 1 && !project && (
        <div className="mb-3 shrink-0 px-4">
          <Picker
            pill
            label={t("agents.space")}
            options={spaces.map((s) => ({ value: s.spaceId, label: s.name }))}
            value={space.spaceId}
            onChange={([id]) => setChosen(id!)}
          />
        </div>
      )}
      <AgentSpaceProvider value={space}>
        <Timeline key={project?.id ?? space.spaceId} taskId={null} projectId={project?.id} />
      </AgentSpaceProvider>
    </div>
  );
}
