import { useMemo, useState, type ReactNode } from "react";
import { useSearchParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { Activity, ChevronRight, Plug, Plus, ScrollText } from "lucide-react";
import { atLeast, t, WORKSPACE_ROLE_TO_PAGE_ROLE, type AgentInfo, type AgentTaskInfo, type SpaceAgentSettings, type WorkspaceSummary } from "@nootion/shared";
import { MenuButton } from "../components/SidebarLayout";
import { SyncStatus } from "../components/SyncStatus";
import { Button, ErrorText } from "../components/ui";
import { api } from "../lib/api";
import { workspaceName } from "../lib/labels";
import { useWorkspaces } from "../lib/queries";
import { AgentsDialog } from "./AgentsDialog";
import { ConnectAgentsDialog } from "./ConnectAgents";
import { AgentSpaceProvider, groupTasks, spacePath, STAGES, useAgentSpace, type AgentSpace, type Stage } from "./data";
import { NewTaskDialog } from "./NewTask";
import { AgentMark, agentState, Ago, MiniTrack, Picker, PriorityMark, StatusText } from "./parts";
import { RulesDialog } from "./RulesDialog";
import { TaskView } from "./TaskView";
import { Timeline } from "./Timeline";

/** The address of what happens in the space outside of a task. */
const ACTIVITY = "activity";

/** The work of the agents of a space: its tasks on the left, the one chosen, all along its way, on the right. */
export function AgentsPage() {
  const workspaces = useWorkspaces();
  const [params, setParams] = useSearchParams();
  const list = workspaces.data ?? [];
  const space = list.find((w) => w.id === params.get("space")) ?? list.find((w) => w.kind === "personal") ?? list[0];
  if (!space) return <ErrorText error={workspaces.error} />;
  return (
    <SpacePage
      key={space.id}
      space={space}
      spaces={list}
      selected={params.get("task")}
      select={(task, spaceId = space.id) => setParams({ space: spaceId, ...(task ? { task } : {}) })}
    />
  );
}

function SpacePage({
  space,
  spaces,
  selected,
  select,
}: {
  space: WorkspaceSummary;
  spaces: WorkspaceSummary[];
  selected: string | null;
  select: (task: string | null, spaceId?: string) => void;
}) {
  const [dialog, setDialog] = useState<"task" | "connect" | "agents" | "rules" | null>(null);
  const agents = useQuery({
    queryKey: ["agents", space.id],
    queryFn: () => api<{ agents: AgentInfo[]; settings: SpaceAgentSettings }>(spacePath(space.id, "?includeRevoked=1")),
  });
  const tasks = useQuery({
    queryKey: ["agents", space.id, "tasks"],
    queryFn: async () => (await api<{ tasks: AgentTaskInfo[] }>(spacePath(space.id, "/tasks"))).tasks,
  });
  const groups = useMemo(() => groupTasks(tasks.data ?? []), [tasks.data]);
  const role = WORKSPACE_ROLE_TO_PAGE_ROLE[space.role];
  const closeDialog = () => setDialog(null);

  // On a wide screen something is always open: the most pressing task, or else what happens in the space.
  const first = STAGES.filter((s) => s !== "closed").flatMap((s) => groups[s])[0]?.id;
  const shown = selected === ACTIVITY || tasks.data?.some((task) => task.id === selected) ? selected! : (first ?? ACTIVITY);
  const task = tasks.data?.find((x) => x.id === shown);

  if (!agents.data || !tasks.data) return <ErrorText error={agents.error ?? tasks.error} />;
  const value: AgentSpace = {
    spaceId: space.id,
    agents: agents.data.agents.filter((a) => !a.revokedAt),
    allAgents: agents.data.agents,
    tasks: tasks.data,
    settings: agents.data.settings,
    canEdit: atLeast(role, "editor"),
    canComment: atLeast(role, "commenter"),
    openTask: (id) => {
      setDialog((d) => (d === "agents" ? null : d));
      select(id);
    },
  };
  return (
    <AgentSpaceProvider value={value}>
      <div className="flex h-full flex-col" data-agents-page>
        <header className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b border-neutral-200 px-3 py-2 md:px-4 dark:border-neutral-800">
          <div className="flex min-w-0 items-center gap-1">
            <MenuButton />
            <h1 className="truncate px-1 text-base font-semibold">{t("agents.title")}</h1>
          </div>
          {spaces.length > 1 && (
            <Picker
              bare
              arrow
              label={t("agents.space")}
              options={spaces.map((w) => ({ value: w.id, label: workspaceName(w) }))}
              value={space.id}
              onChange={([id]) => select(null, id)}
              className="mx-0 max-w-56"
            />
          )}
          {value.agents.length > 0 && (
            <button
              type="button"
              onClick={() => setDialog("agents")}
              aria-label={t("agents.team.title")}
              className="flex items-center gap-1.5 rounded-md px-1.5 py-1 outline-none hover:bg-neutral-100 focus-visible:ring-2 focus-visible:ring-neutral-400/60 dark:hover:bg-neutral-800"
              data-open-agents
            >
              {value.agents.slice(0, 6).map((a) => (
                <span key={a.id} title={`${a.name} · ${agentState(a)}`} className="flex">
                  <AgentMark kind={a.kind} agent={a} size={24} />
                </span>
              ))}
              {value.agents.length > 6 && <span className="text-sm text-neutral-500">+{value.agents.length - 6}</span>}
            </button>
          )}
          <span className="flex-1" />
          <SyncStatus />
          <div className="flex items-center gap-1">
            <Button variant="ghost" onClick={() => setDialog("rules")} title={t("agents.rules.title")} data-open-rules>
              <ScrollText size={16} /> <span className="max-lg:hidden">{t("agents.rules.title")}</span>
            </Button>
            {value.canEdit && (
              <>
                <Button variant="ghost" onClick={() => setDialog("connect")} title={t("agents.connect.title")} data-open-connect>
                  <Plug size={16} /> <span className="max-lg:hidden">{t("agents.connect.title")}</span>
                </Button>
                <Button onClick={() => setDialog("task")} title={t("agents.newTask")} data-open-new-task>
                  <Plus size={16} /> <span className="max-sm:hidden">{t("agents.newTask")}</span>
                </Button>
              </>
            )}
          </div>
        </header>

        <div className="flex min-h-0 flex-1">
          <nav
            className={`w-full shrink-0 overflow-y-auto border-neutral-200 p-2 md:block md:w-72 md:border-r xl:w-84 dark:border-neutral-800 ${selected ? "max-md:hidden" : ""}`}
            aria-label={t("agents.title")}
            data-agents-list
          >
            <ListItem active={shown === ACTIVITY} onClick={() => select(ACTIVITY)} data={ACTIVITY}>
              <span className="flex items-center gap-2 text-sm font-medium">
                <Activity size={15} className="text-neutral-500" /> {t("agents.activity")}
              </span>
            </ListItem>
            {STAGES.map((stage) => (
              <Group key={stage} stage={stage} tasks={groups[stage]} shown={shown} />
            ))}
          </nav>
          <section className={`min-w-0 flex-1 overflow-y-auto ${selected ? "" : "max-md:hidden"}`} data-agents-detail>
            {task ? <TaskView key={task.id} task={task} /> : <ActivityView onBack={() => select(null)} />}
          </section>
        </div>
      </div>
      {dialog === "task" && <NewTaskDialog onClose={closeDialog} />}
      {dialog === "connect" && <ConnectAgentsDialog onClose={closeDialog} />}
      {dialog === "agents" && <AgentsDialog onClose={closeDialog} onConnect={() => setDialog("connect")} />}
      {dialog === "rules" && <RulesDialog onClose={closeDialog} />}
    </AgentSpaceProvider>
  );
}

function ActivityView({ onBack }: { onBack: () => void }) {
  return (
    <div className="flex min-h-full flex-col px-4 pt-4 md:px-6">
      <button type="button" onClick={onBack} className="mb-2 inline-flex items-center gap-1.5 self-start text-sm text-neutral-500 md:hidden">
        <ChevronRight size={15} className="rotate-180" /> {t("agents.back")}
      </button>
      <h2 className="mb-4 text-xl font-semibold">{t("agents.activity")}</h2>
      <Timeline taskId={null} />
    </div>
  );
}

const STAGE_DOT: Record<Stage, string> = { attention: "bg-amber-500", active: "bg-blue-500", todo: "bg-neutral-400", closed: "bg-emerald-500" };

/** The tasks at one stage. Those closed stay folded, and an empty stage takes no room. */
function Group({ stage, tasks, shown }: { stage: Stage; tasks: AgentTaskInfo[]; shown: string }) {
  const [open, setOpen] = useState(stage !== "closed");
  const unfolded = open || tasks.some((task) => task.id === shown);
  if (!tasks.length) return null;
  return (
    <div className="mt-3" data-stage={stage} data-count={tasks.length}>
      <button
        type="button"
        aria-expanded={unfolded}
        onClick={() => setOpen(!unfolded)}
        className="flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-sm text-neutral-600 hover:bg-neutral-100 dark:text-neutral-400 dark:hover:bg-neutral-800"
      >
        <span className={`size-2 rounded-full ${STAGE_DOT[stage]}`} />
        <span className="font-medium">{t(`agents.group.${stage}`)}</span>
        <span className="tabular-nums">{tasks.length}</span>
        <ChevronRight size={14} className={`ml-auto text-neutral-400 transition-transform ${unfolded ? "rotate-90" : ""}`} />
      </button>
      {unfolded && tasks.map((task) => <TaskItem key={task.id} task={task} active={task.id === shown} />)}
    </div>
  );
}

function TaskItem({ task, active }: { task: AgentTaskInfo; active: boolean }) {
  const { allAgents, openTask } = useAgentSpace();
  const assignee = allAgents.find((a) => a.id === task.assigneeAgentId);
  return (
    <ListItem active={active} onClick={() => openTask(task.id)} data={task.id}>
      <span className="flex items-start gap-2">
        <span
          className={`line-clamp-2 min-w-0 flex-1 text-sm font-medium [overflow-wrap:anywhere] ${task.status === "cancelled" ? "text-neutral-500 line-through" : ""}`}
        >
          {task.title}
        </span>
        <span className="flex pt-1">
          <PriorityMark priority={task.priority} />
        </span>
      </span>
      <span className="mt-1.5 flex items-center gap-2 text-xs text-neutral-500">
        <StatusText status={task.status} />
        {assignee && (
          <span className="flex min-w-0 items-center gap-1">
            <AgentMark kind={assignee.kind} size={14} />
            <span className="truncate">{assignee.name}</span>
          </span>
        )}
        <Ago at={task.updatedAt} className="ml-auto" />
      </span>
      {task.status !== "done" && task.status !== "cancelled" && (
        <span className="mt-1.5 flex">
          <MiniTrack task={task} />
        </span>
      )}
    </ListItem>
  );
}

function ListItem({ active, onClick, data, children }: { active: boolean; onClick: () => void; data: string; children: ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-current={active || undefined}
      data-list-item={data}
      className={`block w-full rounded-md px-2 py-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-neutral-400/60 ${
        active ? "bg-neutral-100 max-md:bg-transparent dark:bg-neutral-800 dark:max-md:bg-transparent" : "hover:bg-neutral-50 dark:hover:bg-neutral-800/50"
      }`}
    >
      {children}
    </button>
  );
}
