/** Who does a task, with which model and how much thought: by what is left of the plans, and what the task is like. */
import type { AgentInfo, AgentPlanWindow } from "./agents.js";
import { chosenModel, classifyTaskComplexity, lightModel, modelToRun, recommendModelAndEffort, type TaskComplexity, type TaskTierInput } from "./agent-models.js";

/** At this much, in percent, or less, little is left. */
export const LOW = 10;
/** From here on an agent saves: a light model, and little thought. */
export const SAVING = 25;

/** What is left of a limit now, in percent: null when that isn't known, or no longer. */
export function leftOf(w: AgentPlanWindow, now = new Date()): { percent: number | null; begun: boolean } {
  const begun = !!w.resetsAt && new Date(w.resetsAt) <= now;
  return { begun, percent: begun || w.usedPercent === null ? null : Math.round(Math.min(100, Math.max(0, 100 - w.usedPercent))) };
}

/** What is left of the limit that is reached first, in percent; null when nothing is known. */
export function leastLeft({ plan }: Pick<AgentInfo, "plan">, now = new Date()): number | null {
  const known = (plan?.windows ?? []).flatMap((w) => leftOf(w, now).percent ?? []);
  return known.length ? Math.min(...known) : null;
}

/** What is left of the five hours an agent works in, in percent; null when that isn't known, or it has begun anew. */
export function shortLeft({ plan }: Pick<AgentInfo, "plan">, now = new Date()): number | null {
  const known = (plan?.windows ?? []).filter((w) => w.minutes === 300).flatMap((w) => leftOf(w, now).percent ?? []);
  return known.length ? Math.min(...known) : null;
}

/** Hardly anything is left of its five hours: what isn't urgent waits until they begin anew. */
export const waitsForPlan = (agent: Pick<AgentInfo, "plan">, { priority }: Pick<TaskTierInput, "priority">, now = new Date()) => {
  const left = shortLeft(agent, now);
  return left !== null && left <= LOW && priority !== "urgent" && priority !== "high";
};

/**
 * What a task is run with: as the task says, else as its agent is set for this kind of work, else as its agent is set,
 * and only where nothing is, as Nootion fits it. Nothing is kept from one task to the next.
 * With little left of the five hours it is run as the next smaller kind, unless it is urgent.
 */
export function runFor(
  agent: Pick<AgentInfo, "model" | "effort" | "tuning"> & Partial<Pick<AgentInfo, "plan" | "presets">>,
  task: TaskTierInput & { model?: string; effort?: string },
  now = new Date(),
): { model: string; effort: string; tier: TaskComplexity; saves: boolean } {
  const { tuning } = agent;
  const fits = classifyTaskComplexity(task).tier;
  const left = shortLeft({ plan: agent.plan ?? null }, now);
  const saves = left !== null && left <= SAVING && fits !== "simple" && task.priority !== "urgent";
  const tier = saves ? (fits === "complex" ? "standard" : "simple") : fits;
  const base = chosenModel({ model: agent.model, effort: agent.effort, tuning });
  const preset = (tier !== "standard" && agent.presets?.[tier]) || { model: "", effort: "" };
  const own = chosenModel({ model: task.model ?? "", effort: task.effort ?? "", tuning });
  // To save, small work takes a light model instead of the agent's, where there is one.
  const light = saves && tier === "simple";
  const model = own.model || preset.model || (light && lightModel(tuning) ? "" : base.model);
  let effort = own.effort || preset.effort || (light ? "" : base.effort);
  // Set for another model than the one it is now.
  const can = tuning?.models.find((m) => m.id === model)?.efforts;
  if (!own.effort && can && !can.includes(effort)) effort = "";
  const run = recommendModelAndEffort(tuning, modelToRun(tuning, model, effort), task, tier);
  // Named with its own middle where none was said: what this kind of work takes counts.
  const found = tuning?.models.find((m) => m.id === model);
  const fitting = { simple: "low", standard: "medium", complex: "high" }[tier];
  return { ...(found?.effortInId && !effort && found.efforts?.includes(fitting) ? modelToRun(tuning, model, fitting) : { model: run.model, effort: run.effort }), tier, saves };
}

/** Typical total tokens for a task of each size before progress can be projected. */
const TIER_ESTIMATE: Record<TaskComplexity, number> = {
  simple: 35_000,
  standard: 120_000,
  complex: 260_000,
};

/**
 * Projected total tokens for an unfinished task; null once done or cancelled.
 * Uses progress extrapolation once at least 10% done with recorded usage, else the task-tier baseline.
 */
export function estimateTaskTokens(
  task: Pick<TaskTierInput, "title" | "description" | "acceptanceCriteria" | "priority"> & {
    status: string;
    tokensUsed: number;
    progressPercent: number | null;
  },
): number | null {
  if (task.status === "done" || task.status === "cancelled") return null;
  const pct = task.progressPercent ?? 0;
  if (task.tokensUsed > 0 && pct >= 10 && pct < 100) {
    return Math.max(task.tokensUsed, Math.round((task.tokensUsed / pct) * 100));
  }
  const tier = classifyTaskComplexity(task).tier;
  return Math.max(task.tokensUsed, TIER_ESTIMATE[tier]);
}

export type DispatchAgent = Pick<AgentInfo, "id" | "name" | "plan" | "quota" | "tuning">;

/** Nothing can be done with it until its plan begins anew. */
export const usedUp = (a: Pick<AgentInfo, "plan" | "quota">, now = new Date()) =>
  (a.quota?.state === "exhausted" && !(a.quota.resetsAt && new Date(a.quota.resetsAt) <= now)) || leastLeft(a, now) === 0;

/** Nothing known counts as half: after those with plenty, before those with little. */
export const leftOrHalf = (a: Pick<AgentInfo, "plan" | "quota">, now = new Date()) => (usedUp(a, now) ? 0 : (leastLeft(a, now) ?? 50));

export interface Dispatch<A extends DispatchAgent = DispatchAgent> {
  agent: A;
  model: string;
  effort: string;
  left: number | null;
  /** The one asked for first, when it went to another because its plan is nearly used up. */
  insteadOf: A | null;
  /** Little is left: a lighter model or less thought than the task would have got. */
  saves: boolean;
}

/**
 * Of those that may do it, the first one named first. It goes to the next with more left only when the first has
 * hardly any; a model and an effort asked for stand, else little plan means less of both.
 */
export function dispatch<A extends DispatchAgent>(
  named: readonly A[],
  task: TaskTierInput,
  wish: { model?: string; effort?: string } = {},
  now = new Date(),
): Dispatch<A> | null {
  const first = named[0];
  if (!first) return null;
  const agent = leftOrHalf(first, now) > LOW ? first : [...named].sort((a, b) => leftOrHalf(b, now) - leftOrHalf(a, now))[0]!;
  const left = leastLeft(agent, now);
  const low = left !== null && left <= SAVING;
  // A model asked for is one of the agent it was asked of.
  const wished = agent === first ? (wish.model ?? "") : "";
  const light = low && !wished ? (lightModel(agent.tuning)?.id ?? "") : "";
  const can = agent.tuning?.models.find((m) => m.id === (wished || light))?.efforts ?? agent.tuning?.efforts ?? [];
  const less = low && !wish.effort && classifyTaskComplexity(task).effort !== "low" && can.includes("low") ? "low" : "";
  return {
    agent,
    model: wished || light,
    effort: wish.effort && (!can.length || can.includes(wish.effort)) ? wish.effort : less,
    left,
    insteadOf: agent === first ? null : first,
    saves: !!light || !!less,
  };
}
