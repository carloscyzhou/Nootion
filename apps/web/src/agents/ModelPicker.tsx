import { AGENT_EFFORTS, chosenModel, effortsOf, modelName, t, type AgentInfo } from "@nootion/shared";
import { Picker } from "./parts";

/** How hard it thinks, by the names the command lines give it. */
const effortName = (effort: string) => {
  const known = AGENT_EFFORTS.find((e) => e === effort);
  return known ? t(`agents.effort.${known}`) : effort;
};

type Tuned = Pick<AgentInfo, "model" | "effort" | "tuning">;
const offered = (agent: Tuned, model: string) => (agent.tuning ? effortsOf(agent.tuning, model) : []);

/** "Claude Opus 5.6 · High": what an agent is started with; empty when that is left to its command line. */
export function tuneText(agent: Tuned): string {
  const { model, effort } = chosenModel(agent);
  return [model && (agent.tuning?.models.find((m) => m.id === model)?.name ?? modelName(model)), effort && effortName(effort)].filter(Boolean).join(" · ");
}

export const canChooseModel = (agent: AgentInfo) => agent.tuning?.model ?? true;
export const canChooseEffort = (agent: AgentInfo) => {
  const { model, effort } = chosenModel(agent);
  return offered(agent, model).length > 0 || !!effort;
};

interface Props {
  agent: AgentInfo;
  disabled: boolean;
  onChange: (change: { model?: string; effort?: string }) => void;
  className?: string;
}

/** Its model: each once, the usual one first, then by series; found by its other names too. */
export function ModelPicker({ agent, disabled, onChange, className }: Props) {
  const { model, effort } = chosenModel(agent);
  const models = agent.tuning?.models ?? [];
  const own = model && !models.some((m) => m.id === model) ? [{ value: model, label: modelName(model), keywords: model }] : [];
  return (
    <Picker
      bare
      arrow
      disabled={disabled}
      className={className}
      label={t("agents.model")}
      options={[
        { value: "", label: t("agents.model.default") },
        ...own,
        ...models.map((m) => ({ value: m.id, label: m.name ?? m.id, group: m.group, keywords: [m.id, ...(m.aliases ?? [])].join(" ") })),
      ]}
      value={model}
      onChange={([next = ""]) => onChange({ model: next, ...(effort && !offered(agent, next).includes(effort) ? { effort: "" } : {}) })}
      onCustom={(next) => onChange({ model: next })}
    />
  );
}

/** How hard it thinks, apart from its model, also where the command line takes both as one name. */
export function EffortPicker({ agent, disabled, onChange, className }: Props) {
  const { model, effort } = chosenModel(agent);
  const efforts = offered(agent, model);
  // Such a model is always started with one of them.
  const always = agent.tuning?.models.some((m) => m.id === model && m.effortInId);
  return (
    <Picker
      bare
      arrow
      disabled={disabled}
      className={className}
      label={t("agents.effort")}
      options={[
        ...(always ? [] : [{ value: "", label: t("agents.model.default") }]),
        ...[...new Set([...efforts, ...(effort ? [effort] : [])])].map((e) => ({ value: e, label: effortName(e) })),
      ]}
      value={effort}
      onChange={([next = ""]) => onChange({ effort: next })}
    />
  );
}
