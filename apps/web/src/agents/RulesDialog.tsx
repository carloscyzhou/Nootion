import { useState, type ReactNode } from "react";
import { AGENT_MAX_BODY_CHARS, t, type AgentInfo, type SpaceAgentSettings } from "@nootion/shared";
import { Button, ErrorText } from "../components/ui";
import { common, useAgentChanges, type AgentChange, type AgentInSpaces, type AgentSpace } from "./data";
import { areaClass } from "./parts";
import { PaneBody, PaneFoot, Section } from "./Split";

type Limit = Exclude<keyof SpaceAgentSettings, "rules" | "spaceId">;

/** The limits a space sets, with what the server accepts. Money is kept in cents and shown in dollars. */
const LIMITS = [
  ["maxConcurrentTasksPerAgent", "agents.settings.maxConcurrent", 1, 20, 1],
  ["maxTaskMessages", "agents.settings.maxTaskMessages", 5, 1000, 1],
  ["maxThreadRounds", "agents.settings.maxRounds", 2, 100, 1],
  ["rateLimitPerMinute", "agents.settings.rateLimit", 5, 1000, 1],
  ["defaultDailyTokenBudget", "agents.settings.dailyTokens", 1000, 1_000_000_000, 1],
  ["defaultDailyCostCentsBudget", "agents.settings.dailyCost", 0.1, 100_000, 100],
  ["defaultTaskTokenBudget", "agents.settings.taskTokens", 1000, 1_000_000_000, 1],
  ["heartbeatTimeoutSec", "agents.settings.heartbeatTimeout", 15, 3600, 1],
  ["questionTimeoutSec", "agents.settings.questionTimeout", 30, 86_400, 1],
] as const satisfies readonly (readonly [Limit, string, number, number, number])[];

/** The limits kept with an agent's budget; its others are in its `overrides`. */
const BUDGETS = {
  defaultDailyTokenBudget: "dailyTokenLimit",
  defaultDailyCostCentsBudget: "dailyCostCentsLimit",
  defaultTaskTokenBudget: "taskTokenLimit",
} as const;

type Key = (typeof LIMITS)[number][0];
const isBudget = (key: Key): key is keyof typeof BUDGETS => key in BUDGETS;

/** What an agent has of its own for a limit: nothing when it goes by the space's. */
export function ownLimit(agent: Pick<AgentInfo, "budget" | "overrides">, key: Key): number | null {
  return (isBudget(key) ? agent.budget[BUDGETS[key]] : agent.overrides[key]) ?? null;
}

/** What to send so that an agent has these values of its own; an empty one goes back to the space's. */
export function ownChange(values: Partial<Record<Key | "rules", string>>): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  const overrides: Record<string, unknown> = {};
  for (const [key, , , , unit] of LIMITS) {
    const value = values[key];
    if (value === undefined) continue;
    const number = value.trim() ? Math.round(Number(value) * unit) : null;
    if (isBudget(key)) body[BUDGETS[key]] = number;
    else overrides[key] = number;
  }
  if (values.rules !== undefined) overrides.rules = values.rules.trim() || null;
  return Object.keys(overrides).length ? { ...body, overrides } : body;
}

/** Whether an agent has rules or limits that aren't the space's. */
export const hasOwn = (agent: AgentInfo) => Object.keys(agent.overrides).length > 0 || LIMITS.some(([key]) => ownLimit(agent, key) !== null);

/** The rules and limits of all agents, or what one has of its own; `children` come first. */
export function RulesForm({ spaces, agent, children }: { spaces: AgentSpace[]; agent: AgentInSpaces | null; children?: ReactNode }) {
  const save = useAgentChanges();
  // Only what is changed here is sent: spaces that differ in the rest keep it.
  const [changed, setChanged] = useState<Partial<Record<Key | "rules", string>>>({});
  const mine = agent ? spaces.filter((s) => agent.members.some((m) => m.spaceId === s.spaceId)) : spaces;
  const canEdit = mine.some((s) => s.canEdit);
  const change = (key: Key | "rules", value: string) => {
    setChanged((c) => ({ ...c, [key]: value }));
    save.reset();
  };
  /** Its value in every space, and what shows in its place when empty. */
  const limit = (key: Key, unit: number) => {
    const shown = (n: number | null | undefined) => (n === null || n === undefined ? "" : String(n / unit));
    const ofSpaces = common(mine.map((s) => s.settings[key]));
    const space = ofSpaces === undefined ? t("agents.rules.differs") : shown(ofSpaces);
    if (!agent) return { value: shown(ofSpaces), placeholder: space };
    const own = common(agent.members.map((m) => ownLimit(m, key)));
    return { value: shown(own), placeholder: own === undefined ? t("agents.rules.differs") : space };
  };
  const rules = common(agent ? agent.members.map((m) => m.overrides.rules ?? "") : mine.map((s) => s.settings.rules));
  const submit = () => {
    const changes: AgentChange[] = agent
      ? agent.members
          .filter((m) => mine.some((s) => s.canEdit && s.spaceId === m.spaceId))
          .map((m) => ({ spaceId: m.spaceId, path: `/${m.id}`, method: "PATCH", body: ownChange(changed) }))
      : mine.filter((s) => s.canEdit).map((s) => ({ spaceId: s.spaceId, path: "/settings", method: "PUT", body: spaceChange(changed) }));
    save.mutate(changes, { onSuccess: () => setChanged({}) });
  };
  return (
    <form
      className="flex min-w-0 flex-1 flex-col md:min-h-0"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <PaneBody>
        {children}
        <Section title={agent ? t("agents.rules.ownLabel", { name: agent.agent.name }) : t("agents.rules.label")}>
          <textarea
            rows={agent ? 5 : 9}
            value={changed.rules ?? rules ?? ""}
            disabled={!canEdit}
            maxLength={AGENT_MAX_BODY_CHARS}
            onChange={(e) => change("rules", e.target.value)}
            placeholder={rules === undefined ? t("agents.rules.differs") : t("agents.rules.placeholder")}
            aria-label={t("agents.rules.label")}
            className={areaClass}
            data-rules-text
          />
        </Section>
        <Section title={t("agents.settings.limits")}>
          <fieldset disabled={!canEdit} className="grid gap-x-10 sm:grid-cols-2">
            {LIMITS.map(([key, label, min, max, unit]) => {
              const { value, placeholder } = limit(key, unit);
              const own = !!agent && (changed[key] ?? value) !== "";
              return (
                <label key={key} className="flex items-center justify-between gap-4 border-b border-neutral-100 py-2 text-sm dark:border-neutral-800">
                  <span className={own ? "font-medium" : ""}>{t(label)}</span>
                  <input
                    type="number"
                    // Emptied, a space's limit has nothing to go back to.
                    required={!agent && changed[key] !== undefined}
                    min={min}
                    max={max}
                    step={unit === 1 ? 1 : 0.01}
                    value={changed[key] ?? value}
                    placeholder={placeholder}
                    onChange={(e) => change(key, e.target.value)}
                    className="w-28 rounded-md border border-transparent bg-neutral-100 px-2.5 py-1.5 text-right tabular-nums outline-none [appearance:textfield] placeholder:text-neutral-400 hover:border-neutral-300 focus:border-neutral-400 focus:bg-white dark:bg-neutral-800 dark:hover:border-neutral-600 dark:focus:bg-neutral-900 [&::-webkit-inner-spin-button]:appearance-none"
                    data-limit={key}
                  />
                </label>
              );
            })}
          </fieldset>
        </Section>
        <ErrorText error={save.error} />
      </PaneBody>
      {canEdit && (
        <PaneFoot>
          <span className="flex-1" />
          {save.isSuccess && (
            <span className="mr-2 text-sm text-emerald-700 dark:text-emerald-300" role="status">
              {t("agents.rules.saved")}
            </span>
          )}
          <Button type="submit" disabled={save.isPending || !Object.keys(changed).length}>
            {t("common.save")}
          </Button>
        </PaneFoot>
      )}
    </form>
  );
}

function spaceChange(values: Partial<Record<Key | "rules", string>>): Record<string, unknown> {
  const numbers = LIMITS.flatMap(([key, , , , unit]) => (values[key] === undefined ? [] : [[key, Math.round(Number(values[key]) * unit)] as const]));
  return { ...Object.fromEntries(numbers), ...(values.rules === undefined ? {} : { rules: values.rules }) };
}
