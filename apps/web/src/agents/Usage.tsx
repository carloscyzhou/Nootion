import { useRef, useState } from "react";
import { ChartNoAxesColumn } from "lucide-react";
import { modelName, t, type AgentUsage } from "@nootion/shared";
import { Popover } from "../database/Popover";
import type { AgentInSpaces } from "./data";

export const fmtTokens = (n: number) => (n >= 999_950 ? `${(n / 1_000_000).toFixed(2).replace(/\.?0+$/, "")}M` : n >= 1_000 ? `${(n / 1_000).toFixed(1).replace(/\.0$/, "")}K` : String(n));
export const usageText = (tokens: number) => `${fmtTokens(tokens)} tokens`;

type Split = Pick<AgentUsage, "inputTokens" | "outputTokens" | "totalTokens">;
export const sumUsage = (list: Split[]): Split =>
  list.reduce<Split>(
    (sum, u) => ({ inputTokens: sum.inputTokens + u.inputTokens, outputTokens: sum.outputTokens + u.outputTokens, totalTokens: sum.totalTokens + u.totalTokens }),
    { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
  );
/** Empty when only the sum is known. */
export const splitText = (u: Split) =>
  u.inputTokens || u.outputTokens ? t("agents.usage.split", { input: fmtTokens(u.inputTokens), output: fmtTokens(u.outputTokens) }) : "";

/** With what the total has beyond its parts: used before they were kept apart. */
export function withRest(list: AgentUsage[], total: number): AgentUsage[] {
  const rest = total - sumUsage(list).totalTokens;
  return rest > 0 ? [...list, { agentId: "", name: t("agents.task.usage.before"), model: "", inputTokens: 0, outputTokens: 0, totalTokens: rest }] : list;
}

/** What an agent used today in all its spaces, by model. */
export function usageToday({ agent, members }: AgentInSpaces): AgentUsage[] {
  const models = new Map<string, Split>();
  for (const m of members) {
    for (const [model, used] of Object.entries(m.budget.byModel ?? {})) models.set(model, sumUsage([models.get(model) ?? sumUsage([]), used]));
  }
  return [...models].map(([model, used]) => ({ agentId: agent.id, name: agent.name, model, ...used }));
}

const NUMBER = "w-14 text-right font-normal tabular-nums sm:w-16";

/** Each agent with each model on a line of its own: input, output and both. */
export function UsageTable({ list }: { list: AgentUsage[] }) {
  const cells = (u: Split) => {
    const split = u.inputTokens > 0 || u.outputTokens > 0;
    return [split ? u.inputTokens : null, split ? u.outputTokens : null, u.totalTokens || null].map((n, i) => (
      <td key={i} className={`${NUMBER} ${i < 2 ? "text-dim" : "text-ink"}`} title={n === null ? t("agents.task.usage.untold") : n.toLocaleString()}>
        {n === null ? "–" : fmtTokens(n)}
      </td>
    ));
  };
  return (
    <table className="w-full table-fixed text-sm" data-usage-by>
      <thead className="text-xs text-dim">
        <tr className="h-8">
          <th className="truncate text-left font-normal">{t("agents.usage.who")}</th>
          <th className={`${NUMBER} truncate`} title={t("agents.usage.uncached")}>
            {t("agents.usage.input")}
          </th>
          <th className={`${NUMBER} truncate`}>{t("agents.usage.output")}</th>
          <th className={`${NUMBER} truncate`}>{t("agents.usage.total")}</th>
        </tr>
      </thead>
      <tbody className="divide-y divide-line border-t border-line">
        {list.map((u) => {
          const name = u.name || t("agents.someone");
          const model = u.model ? modelName(u.model) : u.agentId ? t("agents.usage.noModel") : "";
          return (
            <tr key={`${u.agentId}|${u.model}`} className="h-12">
              <th scope="row" className="pr-3 text-left font-normal">
                <span className="block truncate text-ink" title={name}>
                  {name}
                </span>
                <span className="block h-4 truncate text-xs text-dim" title={model}>
                  {model}
                </span>
              </th>
              {cells(u)}
            </tr>
          );
        })}
      </tbody>
      {list.length > 1 && (
        <tfoot className="border-t border-line">
          <tr className="h-10">
            <th scope="row" className="truncate text-left font-normal text-dim">
              {t("agents.usage.total")}
            </th>
            {cells(sumUsage(list))}
          </tr>
        </tfoot>
      )}
    </table>
  );
}

/** What a conversation used so far, as wide whatever it is; a click tells by whom and with which model. */
export function UsagePill({ list }: { list: AgentUsage[] | undefined }) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const sum = sumUsage(list ?? []);
  return (
    <>
      <button
        ref={button}
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-label={`${t("agents.usage.title")}: ${usageText(sum.totalTokens)}`}
        title={[t("agents.usage.title"), usageText(sum.totalTokens), splitText(sum)].filter(Boolean).join(" · ")}
        className="flex h-8 w-18 shrink-0 items-center justify-center gap-1.5 rounded-full bg-fill text-xs font-medium text-ink tabular-nums transition-colors outline-none hover:bg-fill-hover focus-visible:ring-2 focus-visible:ring-accent sm:w-24 sm:gap-2"
        data-chat-usage={list ? sum.totalTokens : ""}
      >
        <ChartNoAxesColumn size={16} className="shrink-0 text-dim" />
        {list ? fmtTokens(sum.totalTokens) : "–"}
      </button>
      {open && (
        <Popover anchor={button.current} onClose={() => setOpen(false)} width={400}>
          <div className="px-3 py-1">{list?.length ? <UsageTable list={list} /> : <p className="py-2 text-sm text-dim">{t("agents.usage.none")}</p>}</div>
        </Popover>
      )}
    </>
  );
}
