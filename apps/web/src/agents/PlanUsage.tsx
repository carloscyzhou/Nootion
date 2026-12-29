import { intlLocale, PLAN_TOLD_BY, sortPlanWindows, t, type AgentInfo, type AgentPlanWindow } from "@nootion/shared";
import { SkeletonBar } from "../components/Skeleton";
import { Badge } from "../ui/badge";
import { Progress } from "../ui/progress";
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

/** At this much, in percent, or less, little is left. */
export const LOW = 10;

/** "60% left". */
export const leftText = (percent: number) =>
  t("agents.plan.left", { percent: new Intl.NumberFormat(intlLocale(), { style: "percent" }).format(percent / 100) });

/** Why nothing is shown of an agent's plan; empty when there is something. */
export function whyNoPlan({ kind, plan }: Pick<AgentInfo, "kind" | "plan">): string {
  if (plan?.windows.length) return "";
  if (kind === "antigravity") return t("agents.plan.noWay.antigravity");
  return t(PLAN_TOLD_BY.includes(kind) ? "agents.plan.nothing" : "agents.plan.noWay");
}

/** An agent's plan: the same height for all of them, and for what stands there while it loads. */
const ROW = "flex min-h-74 flex-col gap-4 p-4 @3xl:min-h-48 @3xl:p-5";
/** One of which nothing is known: why, in place of its limits. They stand last. */
const BARE = "flex h-20 items-center gap-3 px-4 @3xl:px-5";
const CELL = "h-24 min-w-0";
/** Side by side; on a phone two by two, or one under the other when there are only two: two rows either way. */
const cells = (count: number) => `grid gap-x-6 gap-y-4 @3xl:grid-cols-4 ${count > 2 ? "grid-cols-2" : "grid-cols-1"}`;

export const hasPlan = ({ agent }: Pick<AgentInSpaces, "agent">) => !whyNoPlan(agent);

/** How much of their plans the agents of one's computers have left, as their command lines last said. */
export function PlanUsage({ agents }: { agents: AgentInSpaces[] }) {
  if (!agents.length) return <p className="text-sm text-dim">{t("agents.plan.none")}</p>;
  return (
    <ul className={`${cardClass} divide-y divide-line`} data-plan-usage>
      {[...agents]
        .sort((a, b) => Number(!hasPlan(a)) - Number(!hasPlan(b)))
        .map(({ id, agent }) => {
          const why = whyNoPlan(agent);
          const shared = agent.sharedAccount?.isShared ? agent.sharedAccount : null;
          const sharedDetail = shared
            ? t("agents.quota.sharedAccount.detail", { label: shared.label, users: shared.sharedWith.map((u) => u.userName).join(", ") })
            : "";
          const about = why || [kindName(agent.kind), quotaText(agent.quota), sharedDetail].filter(Boolean).join(" · ");
          const who = (
            <>
              <AgentMark kind={agent.kind} size={32} />
              <div className="min-w-0 flex-1">
                <div className="flex min-w-0 items-center gap-2">
                  <h3 className="truncate text-sm font-semibold text-ink" title={agent.name}>
                    {agent.name}
                  </h3>
                  {shared && (
                    <Badge variant="neutral" title={sharedDetail}>
                      {t("agents.quota.sharedAccount.badge", { count: shared.sharedWith.length })}
                    </Badge>
                  )}
                </div>
                <p className={`text-xs text-dim ${why ? "line-clamp-2" : "truncate"}`} title={about} data-no-plan={why ? "" : undefined}>
                  {about}
                </p>
              </div>
            </>
          );
          if (why) {
            return (
              <li key={id} className={BARE} data-plan-of={agent.name}>
                {who}
              </li>
            );
          }
          const windows = sortPlanWindows(agent.plan!.windows, agent.kind);
          return (
            <li key={id} className={ROW} data-plan-of={agent.name}>
              <div className="flex h-10 items-center gap-3">
                {who}
                <p className="shrink-0 text-xs whitespace-nowrap text-dim">
                  <span className="@max-3xl:hidden">{t("agents.plan.told")} </span>
                  <Ago at={agent.plan!.at} />
                </p>
              </div>
              <ul className={cells(windows.length)}>
                {windows.map((w, i) => (
                  <Limit key={`${w.name}-${w.minutes ?? i}`} window={w} />
                ))}
              </ul>
            </li>
          );
        })}
    </ul>
  );
}

export function PlanSkeleton({ rows, bare }: { rows: number; bare: number }) {
  return (
    <div className={`${cardClass} divide-y divide-line`}>
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className={ROW}>
          <div className="flex h-10 items-center gap-3">
            <SkeletonBar className="size-8" />
            <div className="space-y-2">
              <SkeletonBar className="h-3 w-32" />
              <SkeletonBar className="h-3 w-20" />
            </div>
          </div>
          <div className={cells(4)}>
            {[0, 1, 2, 3].map((c) => (
              <div key={c} className={CELL}>
                <SkeletonBar className="h-3 w-20" />
                <SkeletonBar className="mt-3 h-5 w-24" />
                <SkeletonBar className="mt-3 h-1 w-full" />
                <SkeletonBar className="mt-3 h-3 w-24" />
              </div>
            ))}
          </div>
        </div>
      ))}
      {Array.from({ length: bare }, (_, i) => (
        <div key={`bare${i}`} className={BARE}>
          <SkeletonBar className="size-8" />
          <div className="space-y-2">
            <SkeletonBar className="h-3 w-32" />
            <SkeletonBar className="h-3 w-48" />
          </div>
        </div>
      ))}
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
  const time = w.resetsAt && !begun ? clock(w.resetsAt) : "";
  const span = time && resetSpan(w.resetsAt!);
  const resets = span ? t("agents.plan.resetsIn", { span }) : time && t("agents.plan.resets", { time });
  return (
    <li className={CELL}>
      <p className="truncate text-xs text-dim" title={name}>
        {name}
      </p>
      {percent === null ? (
        <p className="truncate text-sm leading-7 text-dim" title={left}>
          {left}
        </p>
      ) : (
        <p className={`truncate text-xl font-semibold tabular-nums ${percent > LOW ? "text-ink" : "text-bad"}`}>{left}</p>
      )}
      {percent === null ? (
        <div className="mt-2 h-1" />
      ) : (
        <Progress value={percent} low={percent <= LOW} role="meter" aria-label={name} aria-valuetext={left} className="mt-2" />
      )}
      <p className="mt-2 truncate text-xs text-dim tabular-nums" title={resets || undefined}>
        {resets}
      </p>
      {span && <p className="truncate text-xs text-dim tabular-nums">{time}</p>}
    </li>
  );
}
