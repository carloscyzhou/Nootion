import { AGENT_TASK_PRIORITIES, AGENT_ROLES, t, type AgentRole, type AgentTaskPriority } from "@nootion/shared";
import { useWorkspacePages } from "../lib/queries";
import { pageTitle } from "../lib/tree";
import { useAgentSpace } from "./data";
import { AgentMark, agentState, Picker, PriorityMark, type PickerOption } from "./parts";

interface Common {
  disabled?: boolean;
  bare?: boolean;
  className?: string;
}

export function AgentPicker({
  value,
  onChange,
  label,
  none,
  ...rest
}: Common & { value: string | null; onChange: (id: string | null) => void; label: string; none: string }) {
  const { agents, allAgents } = useAgentSpace();
  // One disconnected since stays named where it was chosen.
  const gone = allAgents.filter((a) => a.revokedAt && a.id === value);
  const options: PickerOption[] = [
    { value: "", label: none },
    ...[...agents, ...gone].map((a) => ({
      value: a.id,
      label: a.name,
      icon: <AgentMark kind={a.kind} size={20} agent={a.revokedAt ? undefined : a} />,
      hint: a.revokedAt ? undefined : `${t(`agents.role.${a.role}`)} · ${agentState(a)}`,
    })),
  ];
  return <Picker {...rest} label={label} options={options} value={value ?? ""} onChange={([id]) => onChange(id || null)} />;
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

export function RolePicker({ value, onChange, ...rest }: Common & { value: AgentRole; onChange: (role: AgentRole) => void }) {
  return (
    <Picker
      {...rest}
      label={t("agents.team.title")}
      options={AGENT_ROLES.map((r) => ({ value: r, label: t(`agents.role.${r}`), hint: t(`agents.role.${r}.hint`) }))}
      value={value}
      onChange={([r]) => onChange(r as AgentRole)}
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

export function PagesPicker({ value, onChange, ...rest }: Common & { value: string[]; onChange: (ids: string[]) => void }) {
  const { spaceId } = useAgentSpace();
  const pages = useWorkspacePages(spaceId);
  return (
    <Picker
      {...rest}
      multiple
      label={t("agents.task.relatedPages")}
      placeholder={t("agents.task.none")}
      options={(pages.data ?? []).map((p) => ({ value: p.id, label: pageTitle(p.title) }))}
      value={value}
      onChange={onChange}
    />
  );
}
