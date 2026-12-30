import { AGENT_EFFORTS, chosenModel, effortsOf, modelName, runFor, t, type AgentInfo, type TaskTierInput } from "@nootion/shared";
import { Picker, QuotaRing } from "./parts";

/** How hard it thinks, by the names the command lines give it. */
const effortName = (effort: string) => {
  const known = AGENT_EFFORTS.find((e) => e === effort);
  return known ? t(`agents.effort.${known}`) : effort;
};

type Tuned = Pick<AgentInfo, "model" | "effort" | "tuning"> & Partial<Pick<AgentInfo, "presets" | "plan" | "quota" | "kind">>;
const offered = (agent: Tuned, model: string) => (agent.tuning ? effortsOf(agent.tuning, model) : []);

/** "Claude Opus 5.6 · High": what an agent is started with; empty when that is left to its command line. */
export function tuneText(agent: Tuned): string {
  const { model, effort } = chosenModel(agent);
  return [model && (agent.tuning?.models.find((m) => m.id === model)?.name ?? modelName(model)), effort && effortName(effort)].filter(Boolean).join(" · ");
}

/** The effort such a model has when none is chosen: the usual one, else the middle; empty where its command line decides. */
export function effortWith(agent: Tuned, model: string, usual = ""): string {
  const can = offered(agent, model);
  if (!agent.tuning?.models.some((m) => m.id === model && m.effortInId)) return "";
  return [usual, agent.tuning.defaults?.effort ?? "", "medium", can[0] ?? ""].find((e) => can.includes(e)) ?? "";
}

export const canChooseModel = (agent: Tuned) => agent.tuning?.model ?? true;
export const canChooseEffort = (agent: Tuned) => {
  const { model, effort } = chosenModel(agent);
  return offered(agent, model).length > 0 || !!effort;
};

/**
 * What an agent runs with where nothing is chosen, as its runner decides it: by the size of the task, else as its command
 * line is set on its computer. Empty where that isn't known.
 */
export function defaultOf(agent: Tuned, task: TaskTierInput = { title: "" }): { model: string; effort: string } {
  const { tuning } = agent;
  const chosen = chosenModel(agent);
  const run = chosenModel({ ...runFor(agent, task), tuning });
  const own = chosenModel({ model: tuning?.defaults?.model ?? "", effort: tuning?.defaults?.effort ?? "", tuning });
  return { model: chosen.model ? "" : run.model || own.model, effort: chosen.effort ? "" : run.effort || (chosen.model ? tuning?.defaults?.effort ?? "" : own.effort) };
}
/** "Default (High)": never the word alone when one can say what it stands for. */
export const defaultText = (name: string) => (name ? t("agents.model.defaultIs", { name }) : t("agents.model.default"));

/** What an agent runs with, in a word, also where nothing is chosen. */
export function runsWith(agent: Tuned): string {
  const { model } = defaultOf(agent);
  return tuneText(agent) || defaultText(model && (agent.tuning?.models.find((m) => m.id === model || m.aliases?.includes(model))?.name ?? modelName(model)));
}

interface Props {
  agent: Tuned;
  /** Of which the default depends. */
  task?: TaskTierInput;
  /** What stands where nothing is chosen, when that is said elsewhere: for a task, by its agent. */
  usual?: string;
  disabled: boolean;
  onChange: (change: { model?: string; effort?: string }) => void;
  className?: string;
  /** As a capsule under a message box. */
  chip?: boolean;
}

/** Its model: each once, the usual one first, then by series; found by its other names too. */
export function ModelPicker({ agent, task, usual: elsewhere, disabled, onChange, className, chip }: Props) {
  const { model, effort } = chosenModel(agent);
  const models = agent.tuning?.models ?? [];
  // Shown is what would run if this one were not chosen.
  const usual = elsewhere || defaultOf({ ...agent, model: "" }, task).model;
  const own = model && !models.some((m) => m.id === model) ? [{ value: model, label: modelName(model), keywords: model }] : [];
  return (
    <Picker
      bare={!chip}
      chip={chip}
      arrow
      disabled={disabled}
      className={className}
      label={t("agents.model")}
      options={[
        {
          value: "",
          label: defaultText(usual && (models.find((m) => m.id === usual || m.aliases?.includes(usual))?.name ?? modelName(usual))),
          keywords: usual,
          extra: <QuotaRing plan={agent.plan} quota={agent.quota} kind={agent.kind} model={usual || undefined} />,
        },
        ...own,
        ...models.map((m) => ({
          value: m.id,
          label: m.name ?? m.id,
          group: m.group,
          keywords: [m.id, ...(m.aliases ?? [])].join(" "),
          extra: <QuotaRing plan={agent.plan} quota={agent.quota} kind={agent.kind} model={m.id} />,
        })),
      ]}
      value={model}
      onChange={([next = ""]) =>
        onChange({
          model: next,
          ...(!effort || !offered(agent, next).includes(effort)
            ? { effort: effortWith(agent, next, defaultOf({ ...agent, model: next, effort: "" }, task).effort) }
            : {}),
        })
      }
      onCustom={(next) => onChange({ model: next })}
    />
  );
}

/** How hard it thinks, apart from its model, also where the command line takes both as one name. */
export function EffortPicker({ agent, task, usual: elsewhere, disabled, onChange, className, chip }: Props) {
  const { model, effort } = chosenModel(agent);
  const efforts = offered(agent, model);
  const usual = elsewhere || defaultOf({ ...agent, effort: "" }, task).effort;
  // Such a model is always started with one of them.
  const always = agent.tuning?.models.some((m) => m.id === model && m.effortInId);
  return (
    <Picker
      bare={!chip}
      chip={chip}
      arrow
      disabled={disabled}
      className={className}
      label={t("agents.effort")}
      options={[
        ...(always ? [] : [{ value: "", label: defaultText(usual && effortName(usual)) }]),
        ...[...new Set([...efforts, ...(effort ? [effort] : [])])].map((e) => ({ value: e, label: effortName(e) })),
      ]}
      value={effort || (always ? effortWith(agent, model, usual) : "")}
      onChange={([next = ""]) => onChange({ effort: next })}
    />
  );
}
