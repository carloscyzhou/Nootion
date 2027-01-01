import { extraUsageCents, intlLocale, isApiKeyAccountLabel, LOW, leftOf, PLAN_TOLD_BY, planWithoutApiKeyWindows, sortPlanWindows, t, type AgentInfo, type AgentPlan, type AgentPlanWindow, type AgentQuota } from "@nootion/shared";
import { SkeletonBar } from "../components/Skeleton";
import { Badge } from "../ui/badge";
import { Progress } from "../ui/progress";
import type { AgentInSpaces } from "./data";
import { AgentMark, Ago, cardClass, clock, kindName, quotaText, shownWindowLeft } from "./parts";

const unit = (value: number, of: "minute" | "hour" | "day") =>
  new Intl.NumberFormat(intlLocale(), { style: "unit", unit: of, unitDisplay: "long" }).format(value);

/** How long a limit lasts, and what it is of when that is not all, apart so that each can stand on its own. */
export function windowParts({ name, minutes }: Pick<AgentPlanWindow, "name" | "minutes">) {
  const length = !minutes
    ? t("agents.plan.limit")
    : minutes % 1440 === 0
      ? unit(minutes / 1440, "day")
      : minutes % 60 === 0
        ? unit(minutes / 60, "hour")
        : unit(minutes, "minute");
  const label = name?.trim() ?? "";
  if (/^pay-as-you-go$/i.test(label)) return { length, name: t("agents.plan.payAsYouGo") };
  return { length, name: label ? label.replaceAll("_", " ") : "" };
}

/** What a limit is called, in one line. */
export function windowName(w: Pick<AgentPlanWindow, "name" | "minutes">): string {
  const { length, name } = windowParts(w);
  return name ? `${length} · ${name}` : length;
}

/** "60% left". */
export const leftText = (percent: number) =>
  t("agents.plan.left", { percent: new Intl.NumberFormat(intlLocale(), { style: "percent" }).format(percent / 100) });

/**
 * Formats US cents as a currency amount in the current interface language.
 * @param cents Amount in US cents.
 * @returns Localized money text, such as "$5.00".
 */
export const moneyText = (cents: number) =>
  new Intl.NumberFormat(intlLocale(), { style: "currency", currency: "USD" }).format(cents / 100);

/**
 * Remaining extra paid usage as money, when the CLI reported cents.
 * @param window Plan window shown on the quota card.
 * @returns Localized remaining amount, or null when this window is still a percentage.
 */
export function extraUsageLeftText(window: AgentPlanWindow): string | null {
  const money = extraUsageCents(window);
  return money ? t("agents.plan.leftMoney", { amount: moneyText(money.leftCents) }) : null;
}

/** Why nothing is shown of an agent's plan; empty when there is something. */
export function whyNoPlan({ kind, plan, name }: Pick<AgentInfo, "kind" | "plan"> & { name?: string }): string {
  const windows = isApiKeyAccountLabel(name, plan?.account?.label)
    ? (planWithoutApiKeyWindows(plan, name, plan?.account?.label)?.windows ?? [])
    : (plan?.windows ?? []);
  if (isApiKeyAccountLabel(name, plan?.account?.label)) return windows.length ? "" : t("agents.plan.empty");
  if (windows.length) return "";
  if (kind === "antigravity") return t("agents.plan.noWay.antigravity");
  return t(PLAN_TOLD_BY.includes(kind) ? "agents.plan.nothing" : "agents.plan.noWay");
}

/** An agent's plan: the same height for all of them, and for what stands there while it loads. */
const ROW = "flex flex-col gap-3 p-4 @3xl:p-5";
/** One of which nothing is known: why, in place of its limits. They stand last. */
const BARE = "flex h-20 items-center gap-3 px-4 @3xl:px-5";
const CELL = "h-24 min-w-0";
/** Side by side; on a phone two by two, or one under the other when there are only two: two rows either way. */
const cells = (count: number) => `grid gap-x-4 gap-y-4 @3xl:grid-cols-4 @3xl:gap-x-6 ${count > 2 ? "grid-cols-2" : "grid-cols-1"}`;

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
          const none = t(agent.kind === "antigravity" || PLAN_TOLD_BY.includes(agent.kind) ? "agents.plan.empty" : "agents.plan.unavailable");
          const about = [kindName(agent.kind), why ? none : quotaText(agent.quota)].filter(Boolean);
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
                <p className="flex min-w-0 gap-3 text-xs text-dim" title={why || about.join("\n")} data-no-plan={why ? "" : undefined}>
                  {about.map((item) => (
                    <span key={item} className="truncate">
                      {item}
                    </span>
                  ))}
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
          const windows = sortPlanWindows(
            (isApiKeyAccountLabel(agent.name, agent.plan?.account?.label)
              ? planWithoutApiKeyWindows(agent.plan, agent.name, agent.plan?.account?.label)?.windows
              : agent.plan?.windows) ?? [],
            agent.kind,
          );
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
                  <Limit key={`${w.name}-${w.minutes ?? i}`} window={w} plan={agent.plan} quota={agent.quota} />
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
                <SkeletonBar className="h-3 w-16" />
                <SkeletonBar className="mt-1 h-3 w-24" />
                <SkeletonBar className="mt-2 h-5 w-24" />
                <SkeletonBar className="mt-3 h-1 w-full" />
                <SkeletonBar className="mt-3 h-3 w-24" />
              </div>
            ))}
          </div>
        </div>
      ))}
      {Array.from({ length: bare }, (_, i) => (
        <div key={`bare${i}`} className={BARE}>
          <SkeletonBar className="size-8 shrink-0" />
          <div className="min-w-0 flex-1 space-y-2">
            <SkeletonBar className="h-3 w-32 max-w-full" />
            <SkeletonBar className="h-3 w-48 max-w-full" />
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

/**
 * One plan window: remaining share, meter, and reset time.
 *
 * @param window Plan window to show.
 * @param plan Full plan of the account, so an exhausted window can be shown as empty.
 * @param quota Live quota state; exhausted accounts do not keep a leftover percent.
 */
export function Limit({ window: w, plan, quota }: { window: AgentPlanWindow; plan?: AgentPlan | null; quota?: Pick<AgentQuota, "state"> | null }) {
  const { begun } = leftOf(w);
  const percent = shownWindowLeft(w, plan, quota);
  const money = extraUsageCents(w);
  const name = windowName(w);
  const { length, name: of } = windowParts(w);
  const left = extraUsageLeftText(w) ?? (percent !== null ? leftText(percent) : t(begun ? "agents.plan.begun" : "agents.plan.unsaid"));
  const shownPercent = money ? Math.round((money.leftCents / money.limitCents) * 100) : percent;
  const time = w.resetsAt ? clock(w.resetsAt) : "";
  const span = !begun && time ? resetSpan(w.resetsAt!) : null;
  const spent = money ? t("agents.plan.spentOf", { used: moneyText(money.usedCents), limit: moneyText(money.limitCents) }) : "";
  const resets = money
    ? spent
    : begun
      ? time && t("agents.plan.resetAt", { time })
      : span
        ? t("agents.plan.resetsIn", { span })
        : time && t("agents.plan.resets", { time });
  return (
    <li className={CELL}>
      <p className="h-4 truncate text-xs text-dim" title={length}>
        {length}
      </p>
      <p className="h-4 truncate text-xs text-ink" title={of || name}>
        {of || "\u00a0"}
      </p>
      {shownPercent === null ? (
        <p className="truncate text-sm leading-7 text-dim" title={left}>
          {left}
        </p>
      ) : (
        <p className={`truncate text-lg font-semibold tabular-nums ${shownPercent > LOW ? "text-ink" : "text-bad"}`}>{left}</p>
      )}
      {shownPercent === null ? (
        <div className="mt-2 h-1" />
      ) : (
        <Progress value={shownPercent} low={shownPercent <= LOW} role="meter" aria-label={name} aria-valuetext={left} className="mt-1.5" />
      )}
      <p className="mt-1.5 flex min-w-0 gap-2 text-xs text-dim tabular-nums" title={resets || undefined}>
        <span className="truncate">{resets}</span>
        {!money && span && <span className="shrink-0">{time}</span>}
      </p>
    </li>
  );
}
