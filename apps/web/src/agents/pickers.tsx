import { Folder } from "lucide-react";
import { AGENT_TASK_PRIORITIES, t, type AgentInfo, type AgentProject, type AgentTaskPriority } from "@nootion/shared";
import { useAgentSpace } from "./data";
import { AgentMark, agentState, Picker, PriorityMark, type PickerOption } from "./parts";

interface Common {
  disabled?: boolean;
  bare?: boolean;
  pill?: boolean;
  className?: string;
}

const agentOption = (a: AgentInfo, projects: AgentProject[]): PickerOption => ({
  value: a.id,
  label: a.name,
  icon: <AgentMark kind={a.kind} size={20} agent={a.revokedAt ? undefined : a} />,
  hint: a.revokedAt ? undefined : [projects.find((p) => p.id === a.projectId)?.name, t(`agents.role.${a.role}`), agentState(a)].filter(Boolean).join(" · "),
});

export function AgentPicker({
  value,
  onChange,
  label,
  none,
  ...rest
}: Common & { value: string | null; onChange: (id: string | null) => void; label: string; none: string }) {
  const { agents, allAgents, projects } = useAgentSpace();
  // One disconnected since stays named where it was chosen.
  const gone = allAgents.filter((a) => a.revokedAt && a.id === value);
  const options: PickerOption[] = [{ value: "", label: none }, ...[...agents, ...gone].map((a) => agentOption(a, projects))];
  return <Picker {...rest} label={label} options={options} value={value ?? ""} onChange={([id]) => onChange(id || null)} />;
}

/** The agents a task is given to: any of them may take it. */
export function AgentsPicker({ value, onChange, ...rest }: Common & { value: string[]; onChange: (ids: string[]) => void }) {
  const { agents, allAgents, projects } = useAgentSpace();
  const gone = allAgents.filter((a) => a.revokedAt && value.includes(a.id));
  return (
    <Picker
      {...rest}
      multiple
      label={t("agents.task.assignees")}
      placeholder={t("agents.task.unassigned")}
      options={[...agents, ...gone].map((a) => agentOption(a, projects))}
      value={value}
      onChange={onChange}
    />
  );
}

/** The project of a task; without one while the space has none. */
export function ProjectPicker({ value, onChange, ...rest }: Common & { value: string | null; onChange: (id: string | null) => void }) {
  const { projects } = useAgentSpace();
  return (
    <Picker
      {...rest}
      label={t("agents.project")}
      options={[{ value: "", label: t("agents.project.none") }, ...projects.map((p) => ({ value: p.id, label: p.name, icon: <Folder size={15} /> }))]}
      value={value ?? ""}
      onChange={([id]) => onChange(id || null)}
    />
  );
}

export function PriorityPicker({ value, onChange, ...rest }: Common & { value: AgentTaskPriority; onChange: (priority: AgentTaskPriority) => void }) {
  return (
    <Picker
      {...rest}
      label={t("agents.task.priority")}
      options={[...AGENT_TASK_PRIORITIES].reverse().map((p) => ({ value: p, label: t(`agents.priority.${p}`), icon: <PriorityMark priority={p} /> }))}
      value={value}
      onChange={([p]) => onChange(p as AgentTaskPriority)}
    />
  );
}

export function TasksPicker({
  value,
  onChange,
  label,
  except,
  ...rest
}: Common & { value: string[]; onChange: (ids: string[]) => void; label: string; except?: string }) {
  const { tasks } = useAgentSpace();
  return (
    <Picker
      {...rest}
      multiple
      label={label}
      placeholder={t("agents.task.none")}
      options={tasks
        .filter((task) => task.id !== except && (task.status !== "cancelled" || value.includes(task.id)))
        .map((task) => ({ value: task.id, label: task.title, hint: t(`agents.status.${task.status}`) }))}
      value={value}
      onChange={onChange}
    />
  );
}
