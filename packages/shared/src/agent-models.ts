/**
 * The models of command lines as people choose them. A runner tells the names its command line takes, as they come: some
 * stand for others ("opus"), some have how hard they think in their name ("gemini-4-neon-high"). Here each model is there
 * once, under a name one can read, and what was chosen is put back into the name the command line takes.
 */
import type { AgentInfo, AgentKind, AgentModel, AgentTuning } from "./agents.js";

/** From the least to the most. */
export const AGENT_EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"] as const;

const VENDORS: Record<string, string> = { gpt: "GPT", glm: "GLM", openai: "OpenAI", deepseek: "DeepSeek" };
const isNumber = (word: string) => /^\d+(?:\.\d+)*$/.test(word);
const EFFORT_END = new RegExp(`^(.+)-(${AGENT_EFFORTS.join("|")})$`);

/** "claude-opus-5-6": its words, and its version. */
function partsOf(id: string) {
  const words = id.split("/").at(-1)!.split(/[-_:]/).filter(Boolean);
  return { words, family: words.filter((w) => !isNumber(w)), version: words.filter(isNumber).flatMap((w) => w.split(".").map(Number)) };
}

/** "Claude Opus 5.6" for claude-opus-5-6. */
export function modelName(id: string): string {
  return partsOf(id)
    .words.map((w) => VENDORS[w] ?? w[0]!.toUpperCase() + w.slice(1))
    .join(" ")
    .replace(/(\d) (?=\d)/g, "$1.");
}

const latestFirst = (a: number[], b: number[]) => {
  for (let i = 0; i < Math.max(a.length, b.length); i++) if ((a[i] ?? -1) !== (b[i] ?? -1)) return (b[i] ?? -1) - (a[i] ?? -1);
  return 0;
};

/** What a runner told, each model once: with its other names, how hard it can think, and in the same order whatever theirs was. */
export function modelCatalog(kind: AgentKind, tuning: AgentTuning, known: readonly string[] = []): AgentTuning {
  const told = new Map<string, AgentModel>([...known.map((id) => ({ id })), ...tuning.models].map((m) => [m.id, m]));
  const ids = [...told.keys()];
  const models = new Map<string, AgentModel>();
  const efforts = (base: string) => AGENT_EFFORTS.filter((e) => told.has(`${base}-${e}`));
  for (const m of told.values()) {
    // One name alone that ends so ("codex-max") is a model of its own.
    const base = m.efforts ? undefined : EFFORT_END.exec(m.id)?.[1];
    if (base && !told.has(base) && efforts(base).length > 1) models.set(base, { id: base, efforts: efforts(base), effortInId: true });
    else models.set(m.id, { ...m });
  }
  for (const id of ids) {
    // Claude Code's short names stand for the latest of their family; a dated one for the same without its date.
    const target =
      kind === "claude-code" && /^[a-z]+$/.test(id)
        ? ids.filter((x) => new RegExp(`^claude-${id}-[\\d-]+$`).test(x)).sort((a, b) => latestFirst(partsOf(a).version, partsOf(b).version))[0]
        : /^(.+)-20\d{6}$/.exec(id)?.[1];
    const model = target ? models.get(target) : undefined;
    if (!model) continue;
    models.delete(id);
    model.aliases = [...(model.aliases ?? []), id];
  }
  const list = [...models.values()].map((m) => ({ m, ...partsOf(m.id), vendor: m.id.includes("/") ? m.id.split("/")[0]! : (partsOf(m.id).family[0] ?? "") }));
  // Of one maker only, its families are the groups.
  const several = new Set(list.map((x) => x.vendor)).size > 1;
  const groupOf = (x: (typeof list)[number]) => (several ? x.vendor : x.vendor === "claude" ? (x.family[1] ?? "") : "");
  return {
    ...tuning,
    models: list
      .sort(
        (a, b) =>
          groupOf(a).localeCompare(groupOf(b)) ||
          a.family.join(" ").localeCompare(b.family.join(" ")) ||
          latestFirst(a.version, b.version) ||
          a.m.id.localeCompare(b.m.id),
      )
      .map((x) => ({ ...x.m, name: modelName(x.m.id), ...(groupOf(x) ? { group: modelName(groupOf(x)) } : {}) })),
  };
}

/** The model and the effort chosen, as they are in the list, whatever name they were kept under. */
export function chosenModel({ model, effort, tuning }: Pick<AgentInfo, "model" | "effort" | "tuning">): { model: string; effort: string } {
  const found = tuning?.models.find((m) => m.id === model || m.aliases?.includes(model));
  if (found) return { model: found.id, effort };
  const end = EFFORT_END.exec(model);
  return end && tuning?.models.some((m) => m.effortInId && m.id === end[1]) ? { model: end[1]!, effort: end[2]! } : { model, effort };
}

/** What a command line is started with for a model and an effort of the list: the two in one name where it wants that. */
export function modelToRun(tuning: AgentTuning | null, model: string, effort: string): { model: string; effort: string } {
  const found = tuning?.models.find((m) => m.id === model);
  if (!found?.effortInId) return { model, effort };
  const [can, wanted] = [found.efforts ?? [], effort || "medium"];
  return { model: `${model}-${can.includes(wanted) ? wanted : can.includes("medium") ? "medium" : can[0]}`, effort: "" };
}
