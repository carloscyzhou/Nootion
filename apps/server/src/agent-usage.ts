import type { AgentUsage, UsedInput } from "@nootion/shared";

/** What was used, by agent id, or "agent id|model" once a model was told. Older entries know neither the model nor the split. */
export type UsageBy = Record<string, { tokens: number; costCents: number; input?: number; output?: number }>;

/** The parts of a report; the sum is never less than they are. */
export function usedIn(used: UsedInput) {
  const [input, output] = [used.inputTokensDelta ?? 0, used.outputTokensDelta ?? 0];
  return { input, output, tokens: Math.max(used.tokensDelta ?? 0, input + output), costCents: used.costCentsDelta ?? 0, model: used.model ?? "" };
}

/** With nothing used, the agent is noted all the same: that is unknown, not free. */
export function addUsage(by: UsageBy, agentId: string, used: UsedInput = {}): UsageBy {
  const { input, output, tokens, costCents, model } = usedIn(used);
  const key = model ? `${agentId}|${model}` : agentId;
  const before = by[key];
  return {
    ...by,
    [key]: {
      tokens: (before?.tokens ?? 0) + tokens,
      costCents: (before?.costCents ?? 0) + costCents,
      input: (before?.input ?? 0) + input,
      output: (before?.output ?? 0) + output,
    },
  };
}

export function usageList(by: UsageBy, names: Map<string, string>): AgentUsage[] {
  const list = Object.entries(by).map(([key, used]) => {
    const [agentId, ...model] = key.split("|");
    return { agentId: agentId!, name: names.get(agentId!) ?? "", model: model.join("|"), inputTokens: used.input ?? 0, outputTokens: used.output ?? 0, totalTokens: used.tokens };
  });
  // That it took the task is told by what it used since.
  return list.filter((u) => u.totalTokens > 0 || !list.some((x) => x !== u && x.agentId === u.agentId));
}
