/** Who does a task, with which model and how much thought: by what is left of the plans, and what the task is like. */
import { agentKindTitle, isBuiltInCli, quotaOut, tasksRunning, type AgentInfo, type AgentPlanWindow } from "./agents.js";
import { chosenModel, classifyTaskComplexity, lightModel, modelName, modelToRun, recommendModelAndEffort, type TaskComplexity, type TaskTierInput } from "./agent-models.js";

/** At this much, in percent, or less, little is left. */
export const LOW = 10;
/** From here on an agent saves: a light model, and little thought. */
export const SAVING = 25;

/** What is left of a limit now, in percent: null when that isn't known, or no longer. */
export function leftOf(w: AgentPlanWindow, now = new Date()): { percent: number | null; begun: boolean } {
  const begun = !!w.resetsAt && new Date(w.resetsAt) <= now;
  return { begun, percent: begun || w.usedPercent === null ? null : Math.round(Math.min(100, Math.max(0, 100 - w.usedPercent))) };
}

/** What is left of the limit that is reached first, in percent; null when nothing is known.
 * When a CLI has independent model pools (e.g. Antigravity's Gemini vs Claude/GPT pools),
 * one exhausted pool does not zero out the whole agent as long as another pool still has quota.
 */
export function leastLeft({ plan }: Pick<AgentInfo, "plan">, now = new Date()): number | null {
  const pools = new Map<string, number[]>();
  for (const w of plan?.windows ?? []) {
    if (/^pay-as-you-go$/i.test(w.name.trim())) continue;
    const pct = leftOf(w, now).percent;
    if (pct === null) continue;
    const pool = w.name.trim().toLowerCase().replace(/\s*\([^)]*\)\s*$/, "") || "default";
    const list = pools.get(pool) ?? [];
    list.push(pct);
    pools.set(pool, list);
  }
  if (!pools.size) return null;
  const poolMins = [...pools.values()].map((list) => Math.min(...list));
  return Math.max(...poolMins);
}

/** What is left of the five hours an agent works in, in percent; null when that isn't known, or it has begun anew. */
export function shortLeft({ plan }: Pick<AgentInfo, "plan">, now = new Date()): number | null {
  const known = (plan?.windows ?? []).filter((w) => w.minutes === 300).flatMap((w) => leftOf(w, now).percent ?? []);
  return known.length ? Math.min(...known) : null;
}

/** What is left of the weekly (7d) limit, in percent; null when that isn't known, or it has begun anew. */
export function longLeft({ plan }: Pick<AgentInfo, "plan">, now = new Date()): number | null {
  const known = (plan?.windows ?? []).filter((w) => w.minutes !== null && w.minutes >= 1440).flatMap((w) => leftOf(w, now).percent ?? []);
  return known.length ? Math.min(...known) : null;
}

/** Default remaining-quota percentage suggested when a user turns on the per-account dispatch floor. */
export const DEFAULT_DISPATCH_QUOTA_THRESHOLD = 15;

export interface QuotaThresholdCheck {
  blocked: boolean;
  threshold: number | null;
  remaining: number | null;
}

/** Stable key for one plan window, so a floor can be matched to the window the CLI reported. */
export function quotaFloorKey(window: Pick<AgentPlanWindow, "name" | "minutes">): string {
  return `${window.name.trim().toLowerCase()}|${window.minutes ?? ""}`;
}

/**
 * Evaluates a per-account remaining-quota floor for NEW dispatches, claims, and handoffs.
 * - Off / unset -> never blocks.
 * - Unknown remaining quota -> never fabricates a percentage and never blocks.
 * - With per-window floors, a window blocks only when its own remaining is known and at or below its floor.
 * - Without floors, the tightest remaining window is compared with `minRemainingPercent`.
 * - Recovers automatically when quota rises above the floor or windows reset.
 */
export function isQuotaThresholdReached(
  agent: Pick<AgentInfo, "plan"> & Partial<Pick<AgentInfo, "dispatchQuotaThreshold">>,
  now = new Date(),
): QuotaThresholdCheck {
  const cfg = agent.dispatchQuotaThreshold;
  const remaining = leastLeft(agent, now);
  if (!cfg?.enabled) return { blocked: false, threshold: null, remaining };
  const floors = (cfg.floors ?? []).filter((floor) => Number.isFinite(floor.minRemainingPercent));
  if (!floors.length) {
    const threshold = Math.max(0, Math.min(95, Math.round(cfg.minRemainingPercent)));
    if (threshold <= 0) return { blocked: false, threshold: null, remaining };
    if (remaining === null) return { blocked: false, threshold, remaining: null };
    return { blocked: remaining <= threshold, threshold, remaining };
  }
  let blocked = false;
  let threshold: number | null = null;
  let tightest: number | null = null;
  for (const floor of floors) {
    const match = (agent.plan?.windows ?? []).find((window) => quotaFloorKey(window) === quotaFloorKey(floor));
    if (!match) continue;
    const left = leftOf(match, now).percent;
    if (left === null) continue;
    const pct = Math.max(0, Math.min(95, Math.round(floor.minRemainingPercent)));
    if (pct <= 0) continue;
    if (tightest === null || left < tightest) tightest = left;
    if (left <= pct) {
      blocked = true;
      threshold = pct;
    }
  }
  return { blocked, threshold, remaining: tightest };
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

export type DispatchAgent = Pick<AgentInfo, "id" | "name" | "plan" | "quota" | "tuning"> &
  Partial<Pick<AgentInfo, "dispatchQuotaThreshold">>;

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
  const eligible = named.filter((a) => !isQuotaThresholdReached(a, now).blocked);
  const first = eligible[0];
  if (!first) return null;
  const agent = leftOrHalf(first, now) > LOW ? first : [...eligible].sort((a, b) => leftOrHalf(b, now) - leftOrHalf(a, now))[0]!;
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
    insteadOf: agent === named[0] ? null : (named[0] ?? null),
    saves: !!light || !!less,
  };
}

const RULE_EXCLUSION_PATTERNS = [
  /不碰|禁用|停用|排除|不要用|不使用|禁止使用|不派任务|不交接|别碰|勿碰|勿用/,
  /\b(?:do\s+not\s+(?:use|touch|assign|handoff|hand\s+off)|don'?t\s+(?:use|touch|assign|handoff|hand\s+off)|never\s+(?:use|touch|assign|handoff|hand\s+off)|exclud(?:e|ed)|disabl(?:e|ed)|forbid(?:den)?|ban(?:ned)?|skip)\b/i,
];

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function lineMentionsToken(line: string, token: string): boolean {
  const clean = token.trim();
  if (!clean) return false;
  if (/^[a-z0-9 _-]+$/i.test(clean)) {
    return new RegExp(`(?<![a-z0-9-])${escapeRegex(clean)}(?![a-z0-9-])`, "i").test(line);
  }
  return line.toLowerCase().includes(clean.toLowerCase());
}

/** Checks whether space/project rules explicitly prohibit using or touching this agent (by name or CLI kind). */
export function isAgentExcludedByRules(agent: Pick<AgentInfo, "name" | "kind">, rules: string | null | undefined): boolean {
  if (!rules?.trim()) return false;
  const tokens = new Set<string>([agent.name]);
  if (agent.kind && agent.kind !== "other") {
    tokens.add(agent.kind);
    tokens.add(agentKindTitle(agent.kind));
  }
  for (const rawLine of rules.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !RULE_EXCLUSION_PATTERNS.some((re) => re.test(line))) continue;
    for (const token of tokens) {
      if (lineMentionsToken(line, token)) return true;
    }
  }
  return false;
}

export type AutoHandoffAgent = Pick<
  AgentInfo,
  "id" | "name" | "kind" | "status" | "listening" | "paused" | "scope" | "model" | "effort" | "tuning" | "plan" | "quota"
> &
  Partial<Pick<AgentInfo, "archived" | "revokedAt" | "ownerUserId" | "presets" | "runningTaskIds" | "tasksAtOnce" | "dispatchQuotaThreshold">>;

export interface AutoHandoffSelection<A extends AutoHandoffAgent = AutoHandoffAgent> {
  agent: A;
  model: string;
  effort: string;
  tier: TaskComplexity;
  saves: boolean;
  shortLeft: number | null;
  longLeft: number | null;
  leastLeft: number | null;
  reason: string;
}

/**
 * Selects the best online agent, model, and thinking effort for automatic conversation handoff:
 * filters offline, paused, archived, exhausted, critically low (<= LOW), project-removed, loop-excluded,
 * and rule-excluded agents; scores remaining 5h & 7d headroom, current load, and task complexity fit.
 */
export function selectAutoHandoff<A extends AutoHandoffAgent>(
  candidates: readonly A[],
  opts: {
    currentAgentId: string;
    ownerUserId?: string;
    task: TaskTierInput;
    rules?: string | null;
    removedAgentIds?: readonly string[];
    excludedAgentIds?: readonly string[];
    now?: Date;
  },
): AutoHandoffSelection<A> | null {
  const now = opts.now ?? new Date();
  const baseTier = classifyTaskComplexity(opts.task).tier;
  const eligible = candidates.filter((a) => {
    if (a.id === opts.currentAgentId) return false;
    if (opts.ownerUserId !== undefined && a.ownerUserId !== opts.ownerUserId) return false;
    if (a.scope !== "global" || !isBuiltInCli(a.kind)) return false;
    if (!a.listening || a.status === "offline" || a.paused || a.archived || a.revokedAt) return false;
    if (quotaOut(a.quota) || usedUp(a, now)) return false;
    if (isQuotaThresholdReached(a, now).blocked) return false;
    const min = leastLeft(a, now);
    if (min !== null && min <= LOW) return false;
    if (opts.removedAgentIds?.includes(a.id) || opts.excludedAgentIds?.includes(a.id)) return false;
    if (isAgentExcludedByRules(a, opts.rules)) return false;
    return true;
  });
  if (!eligible.length) return null;

  const ranked = eligible.map((agent) => {
    const s5 = shortLeft(agent, now);
    const s7 = longLeft(agent, now);
    const min = leastLeft(agent, now);
    const e5 = s5 ?? min ?? 50;
    const e7 = s7 ?? min ?? 50;
    const eMin = min ?? 50;

    const run = runFor(agent, opts.task, now);
    const picked = chosenModel({ model: run.model, effort: run.effort, tuning: agent.tuning });
    const quotaScore = 0.55 * e5 + 0.35 * e7 + 0.1 * eMin;
    const savingPenalty = eMin <= SAVING ? -20 : 0;
    const running = tasksRunning(agent);
    const capacity = Math.max(1, agent.tasksAtOnce ?? 1);
    const loadPenalty = (agent.status === "busy" ? 5 : 0) + Math.min(12, (running / capacity) * 8);
    const strongEffort = ["high", "xhigh", "max", "ultra"].includes(picked.effort);
    const fitBonus =
      baseTier === "complex"
        ? (!run.saves ? 8 : -8) + (strongEffort ? 4 : 0)
        : baseTier === "simple"
          ? lightModel(agent.tuning)
            ? 3
            : 0
          : !run.saves
            ? 2
            : 0;
    const score = quotaScore + savingPenalty - loadPenalty + fitBonus;

    return { agent, run, picked, s5, s7, min, e5, e7, score };
  });

  ranked.sort((a, b) => b.score - a.score || b.e5 - a.e5 || b.e7 - a.e7 || a.agent.name.localeCompare(b.agent.name));
  const best = ranked[0]!;
  const quotaParts = [
    best.s5 !== null ? `5h ${best.s5}%` : null,
    best.s7 !== null ? `7d ${best.s7}%` : null,
    best.s5 === null && best.s7 === null && best.min !== null ? `quota ${best.min}%` : null,
  ].filter(Boolean);
  const modelLabel = best.picked.model
    ? (best.agent.tuning?.models.find((m) => m.id === best.picked.model)?.name ?? modelName(best.picked.model))
    : "";
  const reasonParts = [
    quotaParts.length ? quotaParts.join(" / ") : "quota ok",
    `complexity ${best.run.tier}`,
    best.run.saves ? "saving mode" : null,
    modelLabel ? [modelLabel, best.picked.effort].filter(Boolean).join(" ") : best.picked.effort || null,
  ].filter(Boolean);

  return {
    agent: best.agent,
    model: best.picked.model,
    effort: best.picked.effort,
    tier: best.run.tier,
    saves: best.run.saves,
    shortLeft: best.s5,
    longLeft: best.s7,
    leastLeft: best.min,
    reason: reasonParts.join(" · "),
  };
}
