import { intlLocale, PLAN_TOLD_BY, t, type AgentInfo, type AgentPlanWindow } from "@nootion/shared";
import type { AgentInSpaces } from "./data";
import { AgentMark, Ago, cardClass, clock, kindName, quotaText } from "./parts";

const unit = (value: number, of: "minute" | "hour" | "day") =>
  new Intl.NumberFormat(intlLocale(), { style: "unit", unit: of, unitDisplay: "long" }).format(value);

/** What a limit is called: how long it lasts, and what it is of when that is not all. */
export function windowName({ name, minutes }: Pick<AgentPlanWindow, "name" | "minutes">): string {
  const length = !minutes
    ? t("agents.plan.limit")
    : minutes % 1440 === 0
      ? unit(minutes / 1440, "day")
      : minutes % 60 === 0
        ? unit(minutes / 60, "hour")
        : unit(minutes, "minute");
  return name ? `${length} · ${name.replaceAll("_", " ")}` : length;
}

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

/** "60% left". */
export const leftText = (percent: number) =>
  t("agents.plan.left", { percent: new Intl.NumberFormat(intlLocale(), { style: "percent" }).format(percent / 100) });

/** Why nothing is shown of an agent's plan; empty when there is something. */
export function whyNoPlan({ kind, plan }: Pick<AgentInfo, "kind" | "plan">): string {
  if (plan?.windows.length) return "";
  if (kind === "antigravity") return t("agents.plan.noWay.antigravity");
  return t(PLAN_TOLD_BY.includes(kind) ? "agents.plan.nothing" : "agents.plan.noWay");
}

/** How much of their plans the agents of one's computers have left, as their command lines last said. */
export function PlanUsage({ agents }: { agents: AgentInSpaces[] }) {
  return (
    <div data-plan-usage>
      <p className="mb-4 text-dim">{agents.length ? t("agents.plan.hint") : t("agents.plan.none")}</p>
      <div className="grid gap-4 @2xl:grid-cols-2 @5xl:grid-cols-3">
        {agents.map(({ id, agent }) => {
          const why = whyNoPlan(agent);
          const quota = quotaText(agent.quota);
          return (
            <section key={id} className={`${cardClass} flex h-full flex-col p-4`} data-plan-of={agent.name}>
              <div className="flex items-center gap-2.5">
                <AgentMark kind={agent.kind} />
                <div className="min-w-0 flex-1">
                  <h2 className="truncate font-medium">{agent.name}</h2>
                  <p className="truncate text-[13px] text-dim">{[kindName(agent.kind), quota].filter(Boolean).join(" · ")}</p>
                </div>
              </div>
              {why ? (
                <p className="mt-3 text-[13.5px] leading-relaxed text-dim" data-no-plan>
                  {why}
                </p>
              ) : (
                <>
                  <ul className="mt-4 flex-1 space-y-4">
                    {agent.plan!.windows.map((w, i) => (
                      <Limit key={i} window={w} />
                    ))}
                  </ul>
                  <p className="mt-4 pt-1 text-[12.5px] text-dim">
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

/** How long from now until a reset timestamp, e.g. "3 hours 20 minutes" / "2 天 5 小时". */
export function resetSpan(at: string, now = new Date()): string | null {
  const mins = Math.max(0, Math.round((new Date(at).getTime() - now.getTime()) / 60_000));
  if (mins <= 0) return null;
  const days = Math.floor(mins / 1440);
  const hours = Math.floor((mins % 1440) / 60);
  const remMins = mins % 60;
  const parts: string[] = [];
  if (days > 0) parts.push(unit(days, "day"));
  if (hours > 0) parts.push(unit(hours, "hour"));
  if (days === 0 && remMins > 0) parts.push(unit(remMins, "minute"));
  return parts.join(" ") || unit(1, "minute");
}

function Limit({ window: w }: { window: AgentPlanWindow }) {
  const { percent, begun } = leftOf(w);
  const name = windowName(w);
  const left = percent !== null ? leftText(percent) : t(begun ? "agents.plan.begun" : "agents.plan.unsaid");
  const span = w.resetsAt && !begun ? resetSpan(w.resetsAt) : null;
  return (
    <li>
      <div className="flex flex-wrap items-baseline justify-between gap-x-3">
        <span className="font-medium text-ink">{name}</span>
        <span className={percent === null ? "text-dim" : "font-semibold tabular-nums"}>{left}</span>
      </div>
      {percent !== null && (
        <div
          role="meter"
          aria-label={name}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
          aria-valuetext={left}
          className="mt-1.5 h-2 overflow-hidden rounded-full bg-fill"
        >
          <div
            className={`h-full rounded-full ${percent > 10 ? "bg-blue-600 dark:bg-blue-500" : "bg-red-600 dark:bg-red-500"}`}
            style={{ width: `${percent}%` }}
          />
        </div>
      )}
      {w.resetsAt && !begun && (
        <p className="mt-1 text-[12.5px] text-dim tabular-nums">
          {span ? t("agents.plan.resetsIn", { span, time: clock(w.resetsAt) }) : t("agents.plan.resets", { time: clock(w.resetsAt) })}
        </p>
      )}
    </li>
  );
}
