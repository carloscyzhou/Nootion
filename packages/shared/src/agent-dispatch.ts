/** Who does a task, with which model and how much thought: by what is left of the plans, and what the task is like. */
import type { AgentInfo, AgentPlanWindow } from "./agents.js";
import { classifyTaskComplexity, lightModel, type TaskTierInput } from "./agent-models.js";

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
