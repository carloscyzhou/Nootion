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
  const contextWindowOf = (base: string) =>
    efforts(base)
      .map((e) => told.get(`${base}-${e}`)?.contextWindow)
      .find((v): v is number => typeof v === "number" && v > 0);
  for (const m of told.values()) {
    // One name alone that ends so ("codex-max") is a model of its own.
    const base = m.efforts ? undefined : EFFORT_END.exec(m.id)?.[1];
    if (base && !told.has(base) && efforts(base).length > 1) {
      const cw = contextWindowOf(base);
      models.set(base, { id: base, efforts: efforts(base), effortInId: true, ...(cw ? { contextWindow: cw } : {}) });
    } else models.set(m.id, { ...m });
  }
  for (const id of ids) {
    // Claude Code's short names stand for the latest of their family; a dated one for the same without its date.
    const target =
      kind === "claude-code" && /^[a-z]+$/.test(id)
        ? ids.filter((x) => new RegExp(`^claude-${id}-[\\d-]+$`).test(x)).sort((a, b) => latestFirst(partsOf(a).version, partsOf(b).version))[0]
        : /^(.+)-20\d{6}$/.exec(id)?.[1];
    const model = target ? models.get(target) : undefined;
    if (!model) continue;
    const removed = models.get(id);
    models.delete(id);
    if (!model.contextWindow && removed?.contextWindow) model.contextWindow = removed.contextWindow;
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
  return end && tuning?.models.some((m) => m.effortInId && m.id === end[1]) ? { model: end[1]!, effort: effort || end[2]! } : { model, effort };
}

/** What a command line is started with for a model and an effort of the list: the two in one name where it wants that. */
export function modelToRun(tuning: AgentTuning | null, model: string, effort: string): { model: string; effort: string } {
  const found = tuning?.models.find((m) => m.id === model);
  if (!found?.effortInId) return { model, effort };
  const [can, wanted] = [found.efforts ?? [], effort || "medium"];
  return { model: `${model}-${can.includes(wanted) ? wanted : can.includes("medium") ? "medium" : can[0]}`, effort: "" };
}

/**
 * Resolves a model's trusted context window size (tokens), prioritizing local CLI model metadata
 * (`tuning.models[].contextWindow`, e.g. from `codex debug models`) before falling back to the
 * conservative static table `knownModelContextLimit`. Returns `null` when unknown — never guesses.
 */
export function modelContextLimit(model: string | null | undefined, tuning?: Pick<AgentTuning, "models"> | null): number | null {
  const raw = model?.trim();
  if (!raw) return null;
  const lower = raw.toLowerCase();
  const short = lower.includes("/") ? lower.slice(lower.lastIndexOf("/") + 1) : lower;
  const baseOf = EFFORT_END.exec(short)?.[1];
  const models = tuning?.models ?? [];
  for (const m of models) {
    if (typeof m.contextWindow !== "number" || m.contextWindow <= 0) continue;
    const mid = m.id.toLowerCase();
    if (
      mid === lower ||
      mid === short ||
      (baseOf && mid === baseOf) ||
      m.aliases?.some((a) => a.toLowerCase() === lower || a.toLowerCase() === short)
    ) {
      return Math.round(m.contextWindow);
    }
  }
  return knownModelContextLimit(raw);
}

/**
 * Known context window size (tokens) for strictly recognized official models when a CLI does not report `contextWindow`
 * or local model metadata. Returns `null` for unrecognized, custom, or variant-dependent models — never guesses a fake limit.
 */
export function knownModelContextLimit(model: string | null | undefined): number | null {
  const raw = model?.trim().toLowerCase();
  if (!raw) return null;
  const id = raw.includes("/") ? raw.slice(raw.lastIndexOf("/") + 1) : raw;
  // Claude official models (1M variants when explicitly suffixed, otherwise 200k).
  if (
    /^(?:opus|sonnet|haiku)(?:\[1m\]|-1m)?$/.test(id) ||
    /^claude-(?:opus|sonnet|haiku|fable)-[345](?:[.-]\d+)?(?:-20\d{6})?(?:\[1m\]|-1m)?$/.test(id) ||
    /^claude-3(?:[.-][57])?-(?:opus|sonnet|haiku)(?:-20\d{6}|-latest)?$/.test(id)
  ) {
    return /\[1m\]|-1m$/.test(id) ? 1_000_000 : 200_000;
  }
  // Gemini / Antigravity official Gemini models.
  if (/^gemini-1\.5-pro(?:-\d{3}|-latest|-exp-\d{4})?$/.test(id)) return 2_000_000;
  if (
    /^gemini-1\.5-flash(?:-8b)?(?:-\d{3}|-latest)?$/.test(id) ||
    /^gemini-(?:2\.[05]|3(?:\.\d)?)-(?:pro|flash|flash-lite)(?:-preview|-exp|-latest|-\d{2}-\d{2}|-\d{3})*$/.test(id) ||
    /^gemini-4-(?:neon|helium|carbon|hydrogen|argon)(?:-(?:none|minimal|low|medium|high|xhigh|max|ultra))?$/.test(id) ||
    /^gemini-(?:pro|flash)$/.test(id)
  ) {
    return 1_000_000;
  }
  // OpenAI / Codex official models (GPT-6 variants differ per model and rely on CLI metadata).
  if (/^gpt-5(?:\.\d)?(?:-(?:codex|codex-mini|codex-max|mini|nano|pro|chat-latest))?(?:-20\d{2}-\d{2}-\d{2})?$/.test(id)) return 400_000;
  if (/^gpt-4\.1(?:-(?:mini|nano))?(?:-20\d{2}-\d{2}-\d{2})?$/.test(id)) return 1_000_000;
  if (/^gpt-4o(?:-mini)?(?:-20\d{2}-\d{2}-\d{2}|-latest)?$/.test(id)) return 128_000;
  if (/^(?:o1(?:-pro)?|o3(?:-mini|-pro)?|o4-mini|codex-mini(?:-latest)?)(?:-20\d{2}-\d{2}-\d{2})?$/.test(id)) return 200_000;
  // DeepSeek official models.
  if (/^deepseek-(?:chat|reasoner|coder|v3(?:\.\d)?|r1)(?:-\d{4})?$/.test(id)) return 128_000;
  // Grok official models: SpaceXSI docs list 500k for 4.5 / 4.6 / 4.7.
  if (/^grok-4\.[567](?:-latest)?$/.test(id)) return 500_000;
  return null;
}

/** CLI kind a model belongs to, so model lists can follow the same vendor order as Accounts & Quota. */
export function modelVendorKind(model: string | null | undefined): string {
  const raw = model?.trim().toLowerCase() ?? "";
  if (!raw) return "";
  const id = raw.includes("/") ? raw.slice(raw.lastIndexOf("/") + 1) : raw;
  if (/^(?:claude-|opus|sonnet|haiku|fable)/.test(id) || /^(?:opus|sonnet|haiku|fable)$/.test(id)) return "claude-code";
  if (id.startsWith("gemini-") || id === "gemini") return "antigravity";
  if (id.startsWith("grok-") || id.startsWith("composer-")) return "grok-build";
  if (/^(?:gpt-|o[1-9]|codex)/.test(id)) return "codex";
  if (id.startsWith("deepseek-")) return "other";
  if (id.startsWith("glm-")) return "other";
  if (id.startsWith("qwen")) return "qwen-code";
  return "";
}

export type TaskComplexity = "simple" | "standard" | "complex";

export interface TaskTierInput {
  title: string;
  description?: string;
  acceptanceCriteria?: string;
  priority?: string;
  dependsOnCount?: number;
  mode?: "implement" | "review";
}

const COMPLEX_SIGNALS =
  /\b(architect|migration|schema|security|concurrent|refactor|redesign|design\.md|multi-agent|orchestrat|database|protocol|performance|benchmark|audit|optimization)\b|架构|重构|迁移|并发|安全|设计系统|优化|审计|全流程|多\s*agent/i;
const SIMPLE_SIGNALS =
  /\b(typo|copy|rename|comment|i18n|translation|label|icon|badge|tooltip|padding|spacing|docs?|readme|changelog|small fix|minor)\b|错别字|文案|改名|注释|翻译|图标|间距|文档|小改|微调/i;

const LIGHT_TITLE = /审稿|校对|润色|翻译|错别字|\b(proofread(ing)?|translat(e|ion|ing)|typos?)\b/i;
const HARD_TITLE = /架构|重构|迁移|并发|死锁|内存泄漏|竞态|(复杂|疑难)(问题|调试|排查)|\b(architecture|redesign|refactor|migration|concurrency|deadlock|race condition|memory leak|root cause)\b/i;

/** Classifies a task's complexity so runners can tier model & thinking effort automatically (simple->low, standard->medium, complex->high). */
export function classifyTaskComplexity(task: TaskTierInput): { tier: TaskComplexity; effort: "low" | "medium" | "high"; reason: string } {
  // What kind of work it is, its title says best: a long text to translate is still a light task.
  if (task.priority !== "urgent" && !HARD_TITLE.test(task.title)) {
    if (LIGHT_TITLE.test(task.title)) return { tier: "simple", effort: "low", reason: "proofreading, translation or a small change" };
  } else if (HARD_TITLE.test(task.title)) return { tier: "complex", effort: "high", reason: "architecture or hard debugging" };
  const text = `${task.title}\n${task.description ?? ""}\n${task.acceptanceCriteria ?? ""}`;
  const len = text.length;
  const criteriaCount = (task.acceptanceCriteria ?? "").split("\n").filter((l) => /^\s*(?:[-*]|\d+\.)\s/.test(l)).length;

  if (
    task.priority === "urgent" ||
    (task.dependsOnCount ?? 0) >= 2 ||
    criteriaCount >= 5 ||
    len >= 1600 ||
    (COMPLEX_SIGNALS.test(text) && (len >= 500 || task.priority === "high" || criteriaCount >= 3))
  ) {
    return { tier: "complex", effort: "high", reason: "architecture/multi-step scope" };
  }

  if (
    task.mode === "review" &&
    len < 900 &&
    criteriaCount <= 3 &&
    !COMPLEX_SIGNALS.test(text)
  ) {
    return { tier: "simple", effort: "low", reason: "focused review" };
  }

  if (
    (task.priority === "low" || SIMPLE_SIGNALS.test(text)) &&
    len < 700 &&
    criteriaCount <= 2 &&
    (task.dependsOnCount ?? 0) === 0 &&
    !COMPLEX_SIGNALS.test(text)
  ) {
    return { tier: "simple", effort: "low", reason: "localized/simple change" };
  }

  return { tier: "standard", effort: "medium", reason: "standard task scope" };
}

/** The cheapest to run of what a command line takes. */
export const lightModel = (tuning: AgentTuning | null | undefined): AgentModel | undefined =>
  tuning?.models.find((m) => /\b(haiku|flash|mini|lite)\b/i.test(m.id));

/** The model for a task of this size where one maker's list tells them apart; else none: the command line's own. */
function modelFor(tier: TaskComplexity, tuning: AgentTuning): string {
  if (tier === "simple") return lightModel(tuning)?.id ?? "";
  if (tuning.models.length > 0 && tuning.models.every((m) => m.id.startsWith("claude-") || !m.id.includes("-"))) {
    const family = tier === "complex" ? /\bopus\b/ : /\bsonnet\b/;
    // A full name before a short one, as the list shows it.
    return (tuning.models.find((m) => family.test(m.id) && m.id.includes("-")) ?? tuning.models.find((m) => family.test(m.id)))?.id ?? "";
  }
  // Gemini CLI lists gemini-* models without effort suffixes: pro handles complex work, and standard when CLI sets no explicit default.
  if (tuning.models.length > 0 && tuning.models.every((m) => m.id.startsWith("gemini-") && !m.effortInId)) {
    if (tier === "standard" && tuning.defaults?.model) return "";
    return (tuning.models.find((m) => /\bpro\b/i.test(m.id)) ?? tuning.models.find((m) => !/\blite\b/i.test(m.id)) ?? tuning.models[0])?.id ?? "";
  }
  return "";
}

/**
 * The model and the effort a task is started with. What was chosen in Nootion stands; what was left open follows the task:
 * a small change gets a light model and little thought, a usual one the middle, a complex one the strongest and much thought.
 */
export function recommendModelAndEffort(
  tuning: AgentTuning | null | undefined,
  configured: { model: string; effort: string },
  task: TaskTierInput,
  /** Another size than its own, to save. */
  size?: TaskComplexity,
): { model: string; effort: string; tier: TaskComplexity; reason: string; overridden: boolean } {
  const own = classifyTaskComplexity(task);
  const tier = size ?? own.tier;
  const { reason } = own;
  const fitting = ({ simple: "low", standard: "medium", complex: "high" } as const)[tier];
  const as = (run: { model: string; effort: string }) => ({ ...run, tier, reason, overridden: run.model !== configured.model || run.effort !== configured.effort });
  const pinned = chosenModel({ ...configured, tuning: tuning ?? null });
  if (!tuning || (pinned.model && pinned.effort)) return as(configured);

  // Where its name says how hard it thinks, the usual model is named with as much thought as the task takes.
  const usual = chosenModel({ model: tuning.defaults?.model ?? "", effort: tuning.defaults?.effort ?? "", tuning });
  const fromUsual = !pinned.model && !modelFor(tier, tuning) && tuning.models.some((m) => m.effortInId && m.id === usual.model);
  const model = pinned.model || modelFor(tier, tuning) || (fromUsual ? usual.model : "");
  const found = tuning.models.find((m) => m.id === model);
  // Where the name says how hard it thinks, there is nothing to say about a model that isn't named.
  if (!model && tuning.models.some((m) => m.effortInId)) return as(configured);
  const can = found?.efforts ?? tuning.efforts;
  const effort = pinned.effort || (can.includes(fitting) ? fitting : fromUsual ? usual.effort : "");
  return as(modelToRun(tuning, model, effort));
}
