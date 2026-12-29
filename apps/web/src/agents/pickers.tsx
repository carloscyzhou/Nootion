import { Folder } from "lucide-react";
import { AGENT_TASK_PRIORITIES, t, type AgentInfo, type AgentTaskPriority } from "@nootion/shared";
import { useAgentSpace } from "./data";
import { AgentMark, agentState, Picker, PriorityMark, type PickerOption } from "./parts";

interface Common {
  disabled?: boolean;
  bare?: boolean;
  pill?: boolean;
  /** Its arrow stays shown. */
  arrow?: boolean;
  className?: string;
}

/**
 * Who may be given a task: command lines and conversations, those that look after its project first. Then the agents of
 * others, whose owner is asked first. Whoever is chosen already stays in the list.
 */
export function useCandidates(projectId: string | null, chosen: string[], withOthers = true) {
  const { agents, others, allAgents, projects } = useAgentSpace();
  const removed = new Set(projectId ? (projects.find((p) => p.id === projectId)?.removedAgentIds ?? []) : []);
  const fits = (a: AgentInfo) => chosen.includes(a.id) || (!a.parentAgentId && !removed.has(a.id));
  const near = (a: AgentInfo) => (projectId && a.projectId === projectId ? 0 : 1);
  const own = agents.filter(fits);
  return {
    cli: own.filter((a) => a.scope !== "conversation"),
    // Away and not chosen, a conversation can be given nothing: no one is there to take it.
    chats: own.filter((a) => a.scope === "conversation" && (a.status !== "offline" || chosen.includes(a.id))).sort((a, b) => near(a) - near(b)),
    others: withOthers
      ? others.filter((a) => fits(a) && (a.scope !== "conversation" || a.status !== "offline" || chosen.includes(a.id)))
      : others.filter((a) => chosen.includes(a.id)),
    gone: allAgents.filter((a) => a.revokedAt && chosen.includes(a.id)),
  };
}

function useAgentOptions(projectId: string | null, chosen: string[], withOthers: boolean): PickerOption[] {
  const { cli, chats, others, gone } = useCandidates(projectId, chosen, withOthers);
  const option = (group: string, hint: (a: AgentInfo) => string | undefined) => (a: AgentInfo) => ({
    value: a.id,
    label: a.name,
    icon: <AgentMark kind={a.kind} size={20} agent={a.revokedAt ? undefined : a} />,
    hint: hint(a),
    group,
  });
  return [
    ...cli.map(option(t("agents.connect.terminal"), agentState)),
    ...chats.map(option(t("agents.connect.chat"), agentState)),
    ...others.map(option(t("agents.others"), (a) => t("agents.invite.needed", { name: a.ownerName }))),
    ...gone.map(option("", () => undefined)),
  ];
}

export function AgentPicker({
  projectId,
  value,
  onChange,
  label,
  none,
  ...rest
}: Common & { projectId: string | null; value: string | null; onChange: (id: string | null) => void; label: string; none: string }) {
  const options = useAgentOptions(projectId, value ? [value] : [], false);
  return <Picker {...rest} label={label} options={[{ value: "", label: none }, ...options]} value={value ?? ""} onChange={([id]) => onChange(id || null)} />;
}

const NOBODY = "nobody";

/** Who says that a task is done: nobody, so that it is once submitted, whoever gave it, or an agent. */
export function ReviewerPicker({
  projectId,
  skip,
  value,
  onChange,
  none,
  ...rest
}: Common & {
  projectId: string | null;
  skip: boolean;
  value: string | null;
  onChange: (change: { skipReview: boolean; reviewerAgentId: string | null }) => void;
  none: string;
}) {
  const options = useAgentOptions(projectId, value ? [value] : [], false);
  return (
    <Picker
      {...rest}
      label={t("agents.task.reviewer")}
      options={[{ value: NOBODY, label: t("agents.task.noReview"), hint: t("agents.task.noReviewOn") }, { value: "", label: none }, ...options]}
      value={skip ? NOBODY : (value ?? "")}
      onChange={([id]) => onChange({ skipReview: id === NOBODY, reviewerAgentId: id && id !== NOBODY ? id : null })}
    />
  );
}

/** The agents a task is given to: any of them may take it. */
export function AgentsPicker({
  projectId,
  value,
  onChange,
  one,
  ...rest
}: Common & {
  projectId: string | null;
  value: string[];
  onChange: (ids: string[]) => void;
  /** Someone works on it: whoever is chosen takes their place. */
  one?: boolean;
}) {
  const options = useAgentOptions(projectId, value, true);
  return (
    <Picker
      {...rest}
      multiple={!one}
      label={t("agents.task.assignees")}
      placeholder={t("agents.task.unassigned")}
      options={options}
      value={value}
      onChange={onChange}
    />
  );
}

/** The project of a task; without one while the space has none. */
export function ProjectPicker({ value, onChange, ...rest }: Common & { value: string | null; onChange: (id: string | null) => void }) {
  const { projects } = useAgentSpace();
  const visible = projects.filter((p) => !p.archivedAt || p.id === value);
  return (
    <Picker
      {...rest}
      label={t("agents.project")}
      options={[{ value: "", label: t("agents.project.none") }, ...visible.map((p) => ({ value: p.id, label: p.name, icon: <Folder size={15} /> }))]}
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
      search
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
