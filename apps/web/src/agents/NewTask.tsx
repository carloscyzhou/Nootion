import { useRef, useState } from "react";
import { Check } from "lucide-react";
import { t, type AgentProject, type AgentTaskInfo, type AgentTaskPriority } from "@nootion/shared";
import { Button, ErrorText, Modal } from "../components/ui";
import { AgentSpaceProvider, useAgentAction, useAgentBoard, useAgentSpace } from "./data";
import { PageTree } from "./PageTree";
import { AgentMark, agentState, Picker } from "./parts";
import { AgentPicker, PriorityPicker, ProjectPicker, TasksPicker } from "./pickers";
import { Pane, PaneBody, PaneFoot, Section, Side } from "./Split";
import { TaskFields } from "./TaskView";

export function NewTaskDialog({
  project,
  onClose,
  onCreated,
}: {
  /** The one being worked in: the task is put there. */
  project: AgentProject | null;
  onClose: () => void;
  onCreated: (task: AgentTaskInfo) => void;
}) {
  const spaces = useAgentBoard().filter((s) => s.canEdit);
  // Where agents already work, rather than a space without any.
  const [spaceId, setSpaceId] = useState(() => project?.spaceId ?? (spaces.find((s) => s.agents.length) ?? spaces[0])?.spaceId);
  const space = spaces.find((s) => s.spaceId === spaceId) ?? spaces[0];
  const close = useRef<(() => void) | null>(null);
  const [text, setText] = useState({ title: "", description: "", acceptanceCriteria: "" });
  if (!space) return null;
  return (
    <Modal title={t("agents.newTask")} onClose={onClose} flush closeRef={close}>
      <AgentSpaceProvider value={space}>
        <NewTaskForm
          // Agents, tasks and pages are a space's own; what was typed stays.
          key={space.spaceId}
          initialProject={space.projects.find((p) => p.id === project?.id) ?? null}
          text={text}
          setText={(part) => setText((d) => ({ ...d, ...part }))}
          onClose={onClose}
          onCreated={(task) => {
            onCreated(task);
            close.current?.();
          }}
        >
          {spaces.length > 1 && (
            <Picker
              className="w-full"
              label={t("agents.space")}
              options={spaces.map((s) => ({ value: s.spaceId, label: s.name }))}
              value={space.spaceId}
              onChange={([id]) => setSpaceId(id!)}
            />
          )}
        </NewTaskForm>
      </AgentSpaceProvider>
    </Modal>
  );
}

type Text = { title: string; description: string; acceptanceCriteria: string };

/** The agents of a project's new tasks, those still connected. */
const agentsFor = (project: AgentProject | null, agents: { id: string }[]) => {
  const here = (id: string | null) => agents.some((a) => a.id === id);
  return {
    projectId: project?.id ?? null,
    assigneeAgentIds: project?.assigneeAgentIds.filter(here) ?? [],
    reviewerAgentId: here(project?.reviewerAgentId ?? null) ? project!.reviewerAgentId : null,
  };
};

function NewTaskForm({
  initialProject,
  text,
  setText,
  onClose,
  onCreated,
  children,
}: {
  initialProject: AgentProject | null;
  text: Text;
  setText: (part: Partial<Text>) => void;
  onClose: () => void;
  onCreated: (task: AgentTaskInfo) => void;
  children: React.ReactNode;
}) {
  const { spaceId, agents, tasks, projects } = useAgentSpace();
  const create = useAgentAction<{ task: AgentTaskInfo }>(spaceId);
  const [draft, setDraft] = useState({
    ...agentsFor(initialProject, agents),
    priority: "medium" as AgentTaskPriority,
    dependsOn: [] as string[],
    relatedPageIds: [] as string[],
  });
  const set = (part: Partial<typeof draft>) => setDraft((d) => ({ ...d, ...part }));
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        create.mutate({ path: "/tasks", body: { ...text, ...draft } }, { onSuccess: ({ task }) => onCreated(task) });
      }}
      className="flex min-h-0 flex-1 flex-col max-md:overflow-y-auto md:flex-row"
      data-new-task
    >
      <Side title={t("agents.newTask")}>
        {children}
        {projects.length > 0 && (
          <ProjectPicker className="w-full" value={draft.projectId} onChange={(id) => set(agentsFor(projects.find((p) => p.id === id) ?? null, agents))} />
        )}
        <PageTree
          fixed={projects.find((p) => p.id === draft.projectId)?.pageIds}
          className="flex-1 max-md:max-h-56"
          value={draft.relatedPageIds}
          onChange={(relatedPageIds) => set({ relatedPageIds })}
        />
      </Side>
      <Pane onClose={onClose}>
        <PaneBody>
          <TaskFields draft={text} set={setText} />
          {agents.length > 0 && (
            <Section title={t("agents.task.assignees")}>
              <AgentChoices projectId={draft.projectId} value={draft.assigneeAgentIds} onChange={(assigneeAgentIds) => set({ assigneeAgentIds })} />
            </Section>
          )}
          <ErrorText error={create.error} />
        </PaneBody>
        <PaneFoot>
          <PriorityPicker pill value={draft.priority} onChange={(priority) => set({ priority })} />
          {agents.length > 0 && (
            <AgentPicker
              pill
              label={t("agents.task.reviewer")}
              none={t("agents.task.anyReviewer")}
              value={draft.reviewerAgentId}
              onChange={(reviewerAgentId) => set({ reviewerAgentId })}
            />
          )}
          {tasks.length > 0 && (
            <TasksPicker pill className="max-w-64" label={t("agents.task.dependsOn")} value={draft.dependsOn} onChange={(dependsOn) => set({ dependsOn })} />
          )}
          <span className="flex-1" />
          <Button type="submit" disabled={!text.title.trim() || !text.acceptanceCriteria.trim() || create.isPending}>
            {t("common.create")}
          </Button>
        </PaneFoot>
      </Pane>
    </form>
  );
}

/** Every agent of the space in sight, to pick the ones that may take the task. */
export function AgentChoices({ projectId, value, onChange }: { projectId: string | null; value: string[]; onChange: (ids: string[]) => void }) {
  const { agents: all } = useAgentSpace();
  // Conversations work in their own project, while they are there.
  const agents = all.filter(
    (a) => value.includes(a.id) || a.scope !== "conversation" || (a.status !== "offline" && (!a.projectId || a.projectId === projectId)),
  );
  return (
    <div className="flex flex-wrap gap-2" role="group" aria-label={t("agents.task.assignees")}>
      {agents.map((agent) => {
        const chosen = value.includes(agent.id);
        return (
          <button
            key={agent.id}
            type="button"
            role="checkbox"
            aria-checked={chosen}
            title={[agent.duty, agentState(agent)].filter(Boolean).join(" · ")}
            onClick={() => onChange(chosen ? value.filter((id) => id !== agent.id) : [...value, agent.id])}
            data-agent-choice={agent.name}
            className={`flex h-10 max-w-full items-center gap-2 rounded-lg border px-3 text-sm outline-none focus-visible:ring-2 focus-visible:ring-neutral-400/60 ${
              chosen
                ? "border-blue-600 bg-blue-50 font-medium dark:border-blue-500 dark:bg-blue-950/40"
                : "border-neutral-200 hover:bg-neutral-50 dark:border-neutral-700 dark:hover:bg-neutral-800"
            }`}
          >
            <AgentMark kind={agent.kind} size={20} agent={agent} />
            <span className="truncate">{agent.name}</span>
            {chosen && <Check size={15} className="shrink-0 text-blue-600 dark:text-blue-400" />}
          </button>
        );
      })}
    </div>
  );
}
