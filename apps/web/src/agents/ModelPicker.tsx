import { Fragment, useMemo, useRef, useState } from "react";
import { Check, ChevronDown, ChevronRight, Sparkles } from "lucide-react";
import { AGENT_EFFORTS, chosenModel, effortsOf, modelName, runFor, t, type AgentInfo, type TaskTierInput } from "@nootion/shared";
import { Popover } from "../database/Popover";
import { modelVendorIndex, sortAgentsForPicker } from "./cliOrder";
import { AgentMark, agentState, Picker, QuotaRing } from "./parts";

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
export function ModelPicker({ agent, task, usual: elsewhere, disabled, onChange, className, chip, setsDefault }: Props & { setsDefault?: boolean }) {
  const { model, effort } = chosenModel(agent);
  const models = agent.tuning?.models ?? [];
  // Shown is what would run if this one were not chosen.
  const usual = setsDefault ? "" : elsewhere || defaultOf({ ...agent, model: "" }, task).model;
  const own = model && !models.some((m) => m.id === model) ? [{ value: model, label: modelName(model), keywords: model }] : [];
  return (
    <Picker
      bare={!chip}
      chip={chip}
      arrow
      disabled={disabled}
      menuWidth={360}
      className={className}
      label={t(setsDefault ? "agents.model.setting" : "agents.model")}
      placeholder={setsDefault ? t("agents.model.choose") : undefined}
      options={[
        ...(setsDefault ? [] : [
          {
            value: "",
            label: defaultText(usual && (models.find((m) => m.id === usual || m.aliases?.includes(usual))?.name ?? modelName(usual))),
            keywords: usual,
            extra: <QuotaRing plan={agent.plan} quota={agent.quota} kind={agent.kind} model={usual || undefined} />,
          },
        ]),
        ...own,
        ...[...models]
          .sort((a, b) => modelVendorIndex(a.id) - modelVendorIndex(b.id) || (a.name ?? a.id).localeCompare(b.name ?? b.id))
          .map((m) => ({
            value: m.id,
            label: m.name ?? modelName(m.id),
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

/** Model id when it is still in this agent's current list; empty when missing or unlisted. */
export function listedModel(agent: Tuned, model: string): string {
  if (!model) return "";
  const models = agent.tuning?.models ?? [];
  if (!models.length) return model;
  return models.some((m) => m.id === model || m.aliases?.includes(model)) ? model : "";
}

/** Default model from Agent settings, then the CLI default, only when that id is in the current list. */
export function settingsDefaultModel(agent: Tuned): string {
  return listedModel(agent, chosenModel(agent).model) || listedModel(agent, agent.tuning?.defaults?.model ?? "");
}

/** Short human-readable summary of model + effort without middot separators. */
export function compactTuneSummary(agent: Tuned, usualModel?: string, usualEffort?: string): string {
  const { model, effort } = chosenModel(agent);
  const models = agent.tuning?.models ?? [];
  const effectiveModel = listedModel(agent, model) || listedModel(agent, usualModel ?? "") || settingsDefaultModel(agent);
  const modelLabel = effectiveModel
    ? (models.find((m) => m.id === effectiveModel || m.aliases?.includes(effectiveModel))?.name ?? modelName(effectiveModel))
    : "";
  const effectiveEffort = effort || usualEffort || agent.tuning?.defaults?.effort || "";
  const effortLabel = effectiveEffort && offered(agent, effectiveModel).length > 0 ? effortName(effectiveEffort) : "";
  return [modelLabel, effortLabel].filter(Boolean).join(" ");
}

export const CASCADE_POPOVER_WIDTH = 848;

export interface AgentCascadeSelection {
  agentId: string | null;
  model: string;
  effort: string;
}

/** Multi-level cascading menu: Agent -> Model -> Effort, with circular quota indicators. */
export function AgentCascadeMenu({
  agents,
  selectedAgentId,
  selectedModel,
  selectedEffort,
  stepThrough = false,
  allowNone,
  noneLabel,
  allowAuto,
  autoSelected,
  autoLabel,
  autoHint,
  onSelectAuto,
  onSelect,
  onClose,
}: {
  agents: AgentInfo[];
  selectedAgentId: string | null;
  selectedModel: string;
  selectedEffort: string;
  stepThrough?: boolean;
  allowNone?: boolean;
  noneLabel?: string;
  allowAuto?: boolean;
  autoSelected?: boolean;
  autoLabel?: string;
  autoHint?: string;
  onSelectAuto?: () => void;
  onSelect: (next: AgentCascadeSelection) => void;
  onClose: () => void;
}) {
  const orderedAgents = useMemo(() => sortAgentsForPicker(agents), [agents]);
  const [activeAgentId, setActiveAgentId] = useState<string | null>(() => selectedAgentId ?? orderedAgents[0]?.id ?? null);
  const [mobileStep, setMobileStep] = useState<"agent" | "model" | "effort">("agent");
  const activeAgent = orderedAgents.find((a) => a.id === activeAgentId) ?? null;
  const activeModels = useMemo(() => {
    const models = activeAgent && canChooseModel(activeAgent) ? (activeAgent.tuning?.models ?? []) : [];
    return [...models].sort(
      (a, b) =>
        modelVendorIndex(a.id) - modelVendorIndex(b.id) ||
        (a.group ?? "").localeCompare(b.group ?? "") ||
        (a.name ?? a.id).localeCompare(b.name ?? b.id),
    );
  }, [activeAgent]);
  const isSelectedAgent = !!activeAgent && activeAgent.id === selectedAgentId;
  const [activeModelId, setActiveModelId] = useState<string>(() => (isSelectedAgent ? selectedModel : ""));

  const usualModel = activeAgent ? settingsDefaultModel(activeAgent) : "";
  const effectiveModel = activeModelId || usualModel;
  const activeEfforts = activeAgent ? offered(activeAgent, effectiveModel) : [];
  const usualEffort = activeAgent ? (activeAgent.effort || activeAgent.tuning?.defaults?.effort || "") : "";
  const alwaysEffort = !!activeAgent?.tuning?.models.some((m) => m.id === effectiveModel && m.effortInId);

  const pickAgent = (a: AgentInfo) => {
    if (stepThrough && canChooseModel(a) && a.tuning?.models.length) {
      focusAgent(a.id);
      setMobileStep("model");
      return;
    }
    if (a.id === selectedAgentId) {
      onClose();
      return;
    }
    onSelect({ agentId: a.id, model: "", effort: "" });
    onClose();
  };

  const pickModel = (a: AgentInfo, modelId: string) => {
    if (stepThrough && offered(a, modelId || usualModel).length) {
      setActiveModelId(modelId);
      setMobileStep("effort");
      return;
    }
    const nextEffort = effortWith(a, modelId, defaultOf({ ...a, model: modelId, effort: "" }).effort);
    onSelect({ agentId: a.id, model: modelId, effort: nextEffort });
    onClose();
  };

  const pickEffort = (a: AgentInfo, modelId: string, effort: string) => {
    onSelect({ agentId: a.id, model: modelId, effort });
    onClose();
  };

  const focusAgent = (id: string) => {
    setActiveAgentId(id);
    setActiveModelId(id === selectedAgentId ? selectedModel : "");
  };

  const showModels = activeModels.length > 0;
  const showEfforts = showModels && activeEfforts.length > 0;
  const currentStep = mobileStep === "effort" && !showEfforts ? (showModels ? "model" : "agent") : mobileStep === "model" && !showModels ? "agent" : mobileStep;

  return (
    <div className="flex h-80 max-h-[min(20rem,calc(100dvh-5rem))] max-w-full flex-col overflow-hidden sm:flex-row sm:overflow-x-auto sm:divide-x sm:divide-line" data-agent-cascade-menu="">
      {/* Mobile step switcher so 390px screens drill cleanly through Agent -> Model -> Effort without horizontal scroll */}
      <div className="flex h-9 shrink-0 items-center gap-1 border-b border-line px-1.5 sm:hidden" role="tablist" aria-label={t("agents.activity.agent")} data-cascade-steps="">
        {(
          [
            ["agent", t("agents.activity.agent"), true],
            ["model", t("agents.model"), showModels],
            ["effort", t("agents.effort"), showEfforts],
          ] as const
        )
          .filter(([, , visible]) => visible)
          .map(([key, label]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={currentStep === key}
              onClick={() => setMobileStep(key)}
              data-cascade-step={key}
              className={`flex h-7 min-w-0 flex-1 items-center justify-center rounded-lg px-2 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                currentStep === key ? "bg-fill text-ink" : "text-dim hover:text-ink"
              }`}
            >
              <span className="truncate">{label}</span>
            </button>
          ))}
      </div>

      {/* Level 1: Agents */}
      <div
        className={`ag-scroll min-h-0 w-full flex-1 space-y-0.5 overflow-y-auto overscroll-contain touch-pan-y p-2 sm:h-full sm:w-80 sm:flex-none sm:shrink-0 ${currentStep === "agent" ? "" : "max-sm:hidden"}`}
        role="listbox"
        aria-label={t("agents.activity.agent")}
      >
        <div className="hidden px-2.5 pt-1 pb-1.5 text-xs font-medium text-dim sm:block">{t("agents.activity.agent")}</div>
        {allowNone && (
          <button
            type="button"
            role="option"
            aria-selected={!selectedAgentId && !autoSelected}
            data-cascade-none=""
            onClick={() => {
              onSelect({ agentId: null, model: "", effort: "" });
              onClose();
            }}
            className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-sm transition-colors outline-none hover:bg-fill focus-visible:ring-2 focus-visible:ring-accent ${
              !selectedAgentId && !autoSelected ? "bg-fill font-medium text-ink" : "text-ink"
            }`}
          >
            <span className="min-w-0 flex-1 truncate">{noneLabel ?? t("agents.chat.noBackup")}</span>
            {!selectedAgentId && !autoSelected && <Check size={14} className="shrink-0 text-link" />}
          </button>
        )}
        {allowAuto && onSelectAuto && (
          <button
            type="button"
            role="option"
            aria-selected={!!autoSelected}
            title={autoHint}
            data-cascade-auto=""
            onClick={() => {
              onSelectAuto();
              onClose();
            }}
            className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-sm transition-colors outline-none hover:bg-fill focus-visible:ring-2 focus-visible:ring-accent ${
              autoSelected ? "bg-fill font-medium text-ink" : "text-ink"
            }`}
          >
            <Sparkles size={14} className="shrink-0 text-dim" aria-hidden />
            <span className="min-w-0 flex-1 truncate">{autoLabel ?? t("agents.chat.autoBackup")}</span>
            {autoSelected && <Check size={14} className="shrink-0 text-link" />}
          </button>
        )}
        {orderedAgents.map((a) => {
          const isCurrent = a.id === selectedAgentId;
          const isFocused = a.id === activeAgentId;
          const hasSub = canChooseModel(a) && (a.tuning?.models.length ?? 0) > 0;
          return (
            <div key={a.id} className="flex items-center gap-0.5">
              <button
                type="button"
                role="option"
                aria-selected={isCurrent}
                data-cascade-agent={a.id}
                onMouseEnter={() => focusAgent(a.id)}
                onFocus={() => focusAgent(a.id)}
                onClick={() => pickAgent(a)}
                className={`flex min-w-0 flex-1 items-center gap-2 rounded-lg px-2.5 py-2 text-left text-sm transition-colors outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                  isFocused ? "bg-fill" : "hover:bg-fill"
                }`}
              >
                <AgentMark kind={a.kind} size={16} agent={a} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium text-ink" title={a.name}>
                    {a.name}
                  </span>
                  <span className="mt-0.5 flex min-h-5 min-w-0 flex-wrap items-center justify-between gap-x-2">
                    <span className="min-w-0 truncate text-xs text-dim">{agentState(a)}</span>
                    <QuotaRing alignPeriods plan={a.plan} quota={a.quota} kind={a.kind} showEmpty />
                  </span>
                </span>
                {hasSub ? (
                  <ChevronRight size={13} className="hidden shrink-0 text-dim sm:block" aria-hidden />
                ) : (
                  isCurrent && <Check size={14} className="shrink-0 text-link" aria-hidden />
                )}
              </button>
              {hasSub && (
                <button
                  type="button"
                  aria-label={`${a.name} ${t("agents.model")}`}
                  onClick={() => {
                    focusAgent(a.id);
                    setMobileStep("model");
                  }}
                  data-cascade-agent-next={a.id}
                  className="flex size-8 shrink-0 items-center justify-center rounded-lg text-dim transition-colors outline-none hover:bg-fill hover:text-ink focus-visible:ring-2 focus-visible:ring-accent sm:hidden"
                >
                  <ChevronRight size={15} aria-hidden />
                </button>
              )}
            </div>
          );
        })}
        {!agents.length && <div className="px-2.5 py-2 text-xs text-dim">{t("agents.task.none")}</div>}
      </div>

      {/* Level 2: Models for focused agent */}
      {showModels && activeAgent && (
        <div
          className={`ag-scroll min-h-0 w-full flex-1 space-y-0.5 overflow-y-auto overscroll-contain touch-pan-y p-2 sm:h-full sm:w-88 sm:flex-none sm:shrink-0 ${currentStep === "model" ? "" : "max-sm:hidden"}`}
          role="listbox"
          aria-label={t("agents.model")}
        >
          <div className="hidden truncate px-2.5 pt-1 pb-1.5 text-xs font-medium text-dim sm:block">{t("agents.model")}</div>
          <div className="flex items-center gap-0.5">
            <button
              type="button"
              role="option"
              aria-selected={isSelectedAgent && !selectedModel}
              data-cascade-model=""
              onMouseEnter={() => setActiveModelId("")}
              onFocus={() => setActiveModelId("")}
              onClick={() => pickModel(activeAgent, "")}
              className={`flex min-w-0 flex-1 items-center gap-2 rounded-lg px-2.5 py-2 text-left text-sm transition-colors outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                activeModelId === "" ? "bg-fill" : "hover:bg-fill"
              }`}
            >
              <span className="min-w-0 flex-1 truncate">
                {defaultText(
                  usualModel &&
                    (activeModels.find((m) => m.id === usualModel || m.aliases?.includes(usualModel))?.name ?? modelName(usualModel)),
                )}
              </span>
              <QuotaRing plan={activeAgent.plan} quota={activeAgent.quota} kind={activeAgent.kind} model={usualModel || undefined} />
              {offered(activeAgent, usualModel).length > 0 ? (
                <ChevronRight size={13} className="hidden shrink-0 text-dim sm:block" aria-hidden />
              ) : (
                isSelectedAgent && !selectedModel && <Check size={14} className="shrink-0 text-link" aria-hidden />
              )}
            </button>
            {offered(activeAgent, usualModel).length > 0 && (
              <button
                type="button"
                aria-label={t("agents.effort")}
                onClick={() => {
                  setActiveModelId("");
                  setMobileStep("effort");
                }}
                data-cascade-model-next=""
                className="flex size-8 shrink-0 items-center justify-center rounded-lg text-dim transition-colors outline-none hover:bg-fill hover:text-ink focus-visible:ring-2 focus-visible:ring-accent sm:hidden"
              >
                <ChevronRight size={15} aria-hidden />
              </button>
            )}
          </div>
          {activeModels.map((m, idx) => {
            const isCurrentModel = isSelectedAgent && selectedModel === m.id;
            const isFocusedModel = activeModelId === m.id;
            const hasEfforts = offered(activeAgent, m.id).length > 0;
            return (
              <Fragment key={m.id}>
                {m.group && m.group !== activeModels[idx - 1]?.group && (
                  <div role="presentation" className="px-2.5 pt-2 pb-1 text-xs text-dim">
                    {m.group}
                  </div>
                )}
                <div className="flex items-center gap-0.5">
                  <button
                    type="button"
                    role="option"
                    aria-selected={isCurrentModel}
                    data-cascade-model={m.id}
                    onMouseEnter={() => setActiveModelId(m.id)}
                    onFocus={() => setActiveModelId(m.id)}
                    onClick={() => pickModel(activeAgent, m.id)}
                    className={`flex min-w-0 flex-1 items-center gap-2 rounded-lg px-2.5 py-2 text-left text-sm transition-colors outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                      isFocusedModel ? "bg-fill" : "hover:bg-fill"
                    }`}
                  >
                    <span className="min-w-0 flex-1 truncate">{m.name ?? modelName(m.id)}</span>
                    <QuotaRing plan={activeAgent.plan} quota={activeAgent.quota} kind={activeAgent.kind} model={m.id} />
                    {hasEfforts ? (
                      <ChevronRight size={13} className="hidden shrink-0 text-dim sm:block" aria-hidden />
                    ) : (
                      isCurrentModel && <Check size={14} className="shrink-0 text-link" aria-hidden />
                    )}
                  </button>
                  {hasEfforts && (
                    <button
                      type="button"
                      aria-label={`${m.name ?? modelName(m.id)} ${t("agents.effort")}`}
                      onClick={() => {
                        setActiveModelId(m.id);
                        setMobileStep("effort");
                      }}
                      data-cascade-model-next={m.id}
                      className="flex size-8 shrink-0 items-center justify-center rounded-lg text-dim transition-colors outline-none hover:bg-fill hover:text-ink focus-visible:ring-2 focus-visible:ring-accent sm:hidden"
                    >
                      <ChevronRight size={15} aria-hidden />
                    </button>
                  )}
                </div>
              </Fragment>
            );
          })}
        </div>
      )}

      {/* Level 3: Effort for focused model */}
      {showEfforts && activeAgent && (
        <div
          className={`ag-scroll min-h-0 w-full flex-1 space-y-0.5 overflow-y-auto overscroll-contain touch-pan-y p-2 sm:h-full sm:w-40 sm:flex-none sm:shrink-0 ${currentStep === "effort" ? "" : "max-sm:hidden"}`}
          role="listbox"
          aria-label={t("agents.effort")}
        >
          <div className="hidden truncate px-2.5 pt-1 pb-1.5 text-xs font-medium text-dim sm:block">{t("agents.effort")}</div>
          {!alwaysEffort && (
            <button
              type="button"
              role="option"
              aria-selected={isSelectedAgent && selectedModel === activeModelId && !selectedEffort}
              data-cascade-effort=""
              onClick={() => pickEffort(activeAgent, activeModelId, "")}
              className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-sm transition-colors outline-none hover:bg-fill focus-visible:ring-2 focus-visible:ring-accent"
            >
              <span className="min-w-0 flex-1 truncate">{defaultText(usualEffort && effortName(usualEffort))}</span>
              {isSelectedAgent && selectedModel === activeModelId && !selectedEffort && <Check size={14} className="shrink-0 text-link" aria-hidden />}
            </button>
          )}
          {activeEfforts.map((e) => {
            const currentEff = isSelectedAgent && selectedModel === activeModelId ? (selectedEffort || (alwaysEffort ? effortWith(activeAgent, effectiveModel, usualEffort) : "")) : "";
            const selected = currentEff === e;
            return (
              <button
                key={e}
                type="button"
                role="option"
                aria-selected={selected}
                data-cascade-effort={e}
                onClick={() => pickEffort(activeAgent, activeModelId, e)}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-sm transition-colors outline-none hover:bg-fill focus-visible:ring-2 focus-visible:ring-accent"
              >
                <span className="min-w-0 flex-1 truncate">{effortName(e)}</span>
                {selected && <Check size={14} className="shrink-0 text-link" aria-hidden />}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** Single compact trigger chip for selecting Agent + Model + Effort via a cascading popover. */
export function AgentCascadePicker({
  agents,
  selectedAgent,
  model,
  effort,
  onSelect,
}: {
  agents: AgentInfo[];
  selectedAgent: AgentInfo | undefined;
  model: string;
  effort: string;
  onSelect: (next: AgentCascadeSelection) => void;
}) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const list = selectedAgent && !agents.some((a) => a.id === selectedAgent.id) ? [selectedAgent, ...agents] : agents;
  const chosen = selectedAgent ? chosenModel(selectedAgent) : undefined;
  const summary = selectedAgent
    ? compactTuneSummary({ tuning: selectedAgent.tuning, model, effort }, chosen?.model, chosen?.effort)
    : "";
  const fullLabel = selectedAgent ? [selectedAgent.name, summary].filter(Boolean).join(" ") : t("agents.task.none");
  const close = () => {
    setOpen(false);
    button.current?.focus();
  };

  return (
    <>
      <button
        ref={button}
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`${t("agents.activity.agent")}: ${fullLabel}`}
        title={fullLabel}
        data-agent-cascade-trigger=""
        className="flex h-7 min-w-0 max-w-44 shrink items-center gap-1.5 rounded-full border border-line bg-card px-2.5 text-xs transition-colors outline-none hover:bg-fill-hover focus-visible:ring-2 focus-visible:ring-accent @md:max-w-64"
      >
        {selectedAgent && <AgentMark kind={selectedAgent.kind} size={15} agent={selectedAgent} />}
        <span className="truncate font-medium text-ink">{selectedAgent?.name ?? t("agents.task.none")}</span>
        {summary && <span className="hidden truncate text-dim @sm:inline">{summary}</span>}
        <ChevronDown size={13} className="shrink-0 text-dim" aria-hidden />
      </button>
      {open && (
        <Popover anchor={button.current} onClose={close} width={CASCADE_POPOVER_WIDTH} className="overflow-hidden">
          <AgentCascadeMenu
            agents={list}
            selectedAgentId={selectedAgent?.id ?? null}
            selectedModel={model}
            selectedEffort={effort}
            onSelect={onSelect}
            onClose={close}
          />
        </Popover>
      )}
    </>
  );
}
