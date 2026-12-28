import { intlLocale, PLAN_TOLD_BY, t, type AgentInfo, type AgentPlanWindow } from "@nootion/shared";
import type { AgentInSpaces } from "./data";
import { AgentMark, Ago, clock, kindName, quotaText } from "./parts";

const unit = (value: number, of: "minute" | "hour" | "day") =>
  new Intl.NumberFormat(intlLocale(), { style: "unit", unit: of, unitDisplay: "long" }).format(value);

/** What a limit is called: how long it lasts, and what it is of when that is not all. */
export function windowName({ name, minutes }: Pick<AgentPlanWindow, "name" | "minutes">): string {
  const length = !minutes ? t("agents.plan.limit") : minutes % 1440 === 0 ? unit(minutes / 1440, "day") : minutes % 60 === 0 ? unit(minutes / 60, "hour") : unit(minutes, "minute");
  return name ? `${length} · ${name.replaceAll("_", " ")}` : length;
}

/** What is left of a limit now, in percent: null when that isn't known, or no longer. */
export function leftOf(w: AgentPlanWindow, now = new Date()): { percent: number | null; begun: boolean } {
  const begun = !!w.resetsAt && new Date(w.resetsAt) <= now;
  return { begun, percent: begun || w.usedPercent === null ? null : Math.round(Math.min(100, Math.max(0, 100 - w.usedPercent))) };
}

/** Why nothing is shown of an agent's plan; empty when there is something. */
export function whyNoPlan({ kind, plan }: Pick<AgentInfo, "kind" | "plan">): string {
  if (plan?.windows.length) return "";
  if (kind === "antigravity") return t("agents.plan.noWay.antigravity");
  return t(PLAN_TOLD_BY.includes(kind) ? "agents.plan.nothing" : "agents.plan.noWay");
}

/** How much of their plans the agents of one's computers have left, as their command lines last said. */
export function PlanUsage({ agents }: { agents: AgentInSpaces[] }) {
  return (
    <div className="p-3 md:p-4" data-plan-usage>
      <p className="mb-3 text-sm text-neutral-500">{agents.length ? t("agents.plan.hint") : t("agents.plan.none")}</p>
      <div className="grid grid-cols-[repeat(auto-fill,minmax(min(20rem,100%),1fr))] items-start gap-3">
        {agents.map(({ id, agent }) => {
          const why = whyNoPlan(agent);
          const quota = quotaText(agent.quota);
          return (
            <section key={id} className="rounded-lg border border-neutral-200 p-4 dark:border-neutral-800" data-plan-of={agent.name}>
              <div className="flex items-center gap-2.5">
                <AgentMark kind={agent.kind} />
                <div className="min-w-0 flex-1">
                  <h2 className="truncate text-sm font-medium">{agent.name}</h2>
                  <p className="truncate text-xs text-neutral-500">{[kindName(agent.kind), quota].filter(Boolean).join(" · ")}</p>
                </div>
              </div>
              {why ? (
                <p className="mt-3 text-sm text-neutral-500" data-no-plan>
                  {why}
                </p>
              ) : (
                <>
                  <ul className="mt-4 space-y-4">
                    {agent.plan!.windows.map((w, i) => (
                      <Limit key={i} window={w} />
                    ))}
                  </ul>
                  <p className="mt-4 text-xs text-neutral-500">
                    {t("agents.plan.told")} <Ago at={agent.plan!.at} />
                  </p>
                </>
              )}
            </section>
          );
        })}
      </div>
    </div>
  );
}

function Limit({ window: w }: { window: AgentPlanWindow }) {
  const { percent, begun } = leftOf(w);
  const name = windowName(w);
  const left =
    percent !== null
      ? t("agents.plan.left", { percent: new Intl.NumberFormat(intlLocale(), { style: "percent" }).format(percent / 100) })
      : t(begun ? "agents.plan.begun" : "agents.plan.unsaid");
  return (
    <li>
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 text-sm">
        <span>{name}</span>
        <span className={percent === null ? "text-neutral-500" : "font-medium tabular-nums"}>{left}</span>
      </div>
      {percent !== null && (
        <div
          role="meter"
          aria-label={name}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
          aria-valuetext={left}
          className="mt-1.5 h-2 overflow-hidden rounded-full bg-neutral-200 dark:bg-neutral-700"
        >
          <div className={`h-full rounded-full ${percent > 10 ? "bg-blue-600 dark:bg-blue-500" : "bg-red-600 dark:bg-red-500"}`} style={{ width: `${percent}%` }} />
        </div>
      )}
      {w.resetsAt && !begun && <p className="mt-1 text-xs text-neutral-500">{t("agents.plan.resets", { time: clock(w.resetsAt) })}</p>}
    </li>
  );
}
