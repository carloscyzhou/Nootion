import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { t, type AgentInsightRange, type AgentInsights } from "@nootion/shared";
import { SkeletonBar } from "../components/Skeleton";
import { api } from "../lib/api";
import { spacePath } from "./data";
import { Button, cardClass, Picker, Segments } from "./parts";
import { fmtTokens } from "./Usage";

const RANGES: AgentInsightRange[] = ["24h", "7d", "30d"];
const HEAT = ["bg-fill", "bg-accent/20", "bg-accent/40", "bg-accent/70", "bg-accent"] as const;
const CURVE_H = "h-48";
const HEAT_H = "h-36";

/**
 * Intensity 0–4 of a heatmap cell from token use against the busiest day.
 * @param tokens Tokens of the day.
 * @param max Busiest day's tokens.
 */
export function heatLevel(tokens: number, max: number): 0 | 1 | 2 | 3 | 4 {
  if (tokens <= 0 || max <= 0) return 0;
  const p = tokens / max;
  if (p < 0.25) return 1;
  if (p < 0.5) return 2;
  if (p < 0.75) return 3;
  return 4;
}

/**
 * SVG polyline points for a series in a 0–100 by 0–40 box.
 * @param values Series values.
 * @param max Ceiling of the vertical axis.
 */
export function curvePoints(values: number[], max: number): string {
  if (!values.length) return "";
  const top = Math.max(max, 1);
  return values
    .map((v, i) => {
      const x = values.length === 1 ? 50 : (i / (values.length - 1)) * 100;
      const y = 40 - (Math.max(0, v) / top) * 36 - 2;
      return `${x.toFixed(2)},${y.toFixed(2)}`;
    })
    .join(" ");
}

/** Token and quota curves, then the activity heatmap, of one CLI. */
export function AgentInsightsPane({ spaceId, agentId }: { spaceId: string; agentId: string }) {
  const [metric, setMetric] = useState<"tokens" | "quota">("tokens");
  const [range, setRange] = useState<AgentInsightRange>("7d");
  const [windowKey, setWindowKey] = useState("");
  const [hover, setHover] = useState<number | null>(null);
  const [heatHover, setHeatHover] = useState<string | null>(null);
  const query = useQuery({
    queryKey: ["agent-insights", spaceId, agentId, range],
    queryFn: () => api<AgentInsights>(spacePath(spaceId, `/${encodeURIComponent(agentId)}/insights?range=${range}`)),
  });
  const data = query.data;
  const windows = data?.windows ?? [];
  const activeWindow = windows.find((w) => `${w.name}|${w.minutes ?? ""}` === windowKey) ?? windows[0];
  const quotaSeries = useMemo(() => {
    if (!data || !activeWindow) return [];
    return data.quota.filter((p) => p.window === activeWindow.name && p.minutes === activeWindow.minutes);
  }, [data, activeWindow]);
  const tokenMax = Math.max(1, ...(data?.tokens.map((p) => p.tokensUsed) ?? [0]));
  const heatMax = Math.max(0, ...(data?.activity.map((d) => d.tokens) ?? [0]));
  const heatDay = data?.activity.find((d) => d.date === heatHover);
  const loading = query.isPending && !data;
  const curveEmpty = metric === "tokens" ? !!data && data.tokens.every((p) => p.tokensUsed === 0) : !!data && quotaSeries.length === 0;
  const heatEmpty = !!data && data.activity.every((d) => d.tokens === 0 && d.calls === 0);

  return (
    <div className="space-y-5" data-agent-insights>
      <section className={`${cardClass} flex min-h-80 flex-col p-4 @3xl:p-5`} data-insights-curve>
        <div className="flex min-h-9 flex-wrap items-center justify-between gap-2">
          <h2 className="truncate text-sm font-semibold tracking-tight">{t("agents.insights.curve")}</h2>
          <div className="flex min-w-0 flex-wrap items-center justify-end gap-2">
            <Segments
              label={t("agents.insights.curve")}
              options={[
                { value: "tokens", label: t("agents.insights.tokens") },
                { value: "quota", label: t("agents.insights.quota") },
              ]}
              value={metric}
              onChange={setMetric}
            />
            <Segments
              label={t("agents.insights.range")}
              options={RANGES.map((value) => ({ value, label: t(`agents.insights.range.${value}`) }))}
              value={range}
              onChange={setRange}
            />
          </div>
        </div>
        {metric === "quota" && windows.length > 1 && (
          <div className="mt-2 flex h-9 items-center justify-end">
            <Picker
              bare
              arrow
              className="mx-0"
              label={t("agents.insights.window")}
              options={windows.map((w) => ({ value: `${w.name}|${w.minutes ?? ""}`, label: w.name || t("agents.quota.allModels") }))}
              value={`${activeWindow?.name ?? ""}|${activeWindow?.minutes ?? ""}`}
              onChange={([next]) => setWindowKey(next ?? "")}
            />
          </div>
        )}
        <div className={`relative mt-4 ${CURVE_H}`}>
          {loading ? (
            <SkeletonBar className="h-full w-full rounded-xl" />
          ) : query.isError ? (
            <EmptyError error={query.error} onRetry={() => void query.refetch()} />
          ) : curveEmpty ? (
            <p className="flex h-full items-center justify-center px-4 text-center text-sm text-dim">
              {metric === "quota" ? t("agents.insights.empty.quota") : t("agents.insights.empty.tokens")}
            </p>
          ) : data ? (
            <Curve
              values={metric === "tokens" ? data.tokens.map((p) => p.tokensUsed) : quotaSeries.map((p) => p.leftPercent)}
              max={metric === "tokens" ? tokenMax : 100}
              hover={hover}
              onHover={setHover}
              label={(i) =>
                metric === "tokens"
                  ? t("agents.insights.hover.tokens", {
                      time: stamp(data.tokens[i]?.at ?? ""),
                      tokens: fmtTokens(data.tokens[i]?.tokensUsed ?? 0),
                      input: fmtTokens(data.tokens[i]?.inputTokens ?? 0),
                      output: fmtTokens(data.tokens[i]?.outputTokens ?? 0),
                    })
                  : t("agents.insights.hover.quota", { time: stamp(quotaSeries[i]?.at ?? ""), percent: String(quotaSeries[i]?.leftPercent ?? 0) })
              }
            />
          ) : null}
        </div>
        <p className="mt-2 h-5 truncate text-xs text-dim tabular-nums" title={hover !== null ? undefined : ""}>
          {hover !== null && data
            ? metric === "tokens"
              ? t("agents.insights.hover.tokens", {
                  time: stamp(data.tokens[hover]?.at ?? ""),
                  tokens: fmtTokens(data.tokens[hover]?.tokensUsed ?? 0),
                  input: fmtTokens(data.tokens[hover]?.inputTokens ?? 0),
                  output: fmtTokens(data.tokens[hover]?.outputTokens ?? 0),
                })
              : t("agents.insights.hover.quota", { time: stamp(quotaSeries[hover]?.at ?? ""), percent: String(quotaSeries[hover]?.leftPercent ?? 0) })
            : "\u00a0"}
        </p>
      </section>

      <section className={`${cardClass} flex min-h-56 flex-col p-4 @3xl:p-5`} data-insights-heat>
        <h2 className="h-6 truncate text-sm font-semibold tracking-tight">{t("agents.insights.heatmap")}</h2>
        <div className={`mt-3 ${HEAT_H} overflow-x-auto`}>
          {loading ? (
            <SkeletonBar className="h-full w-full rounded-xl" />
          ) : query.isError ? (
            <EmptyError error={query.error} onRetry={() => void query.refetch()} />
          ) : heatEmpty ? (
            <p className="flex h-full items-center justify-center px-4 text-center text-sm text-dim">{t("agents.insights.empty.heatmap")}</p>
          ) : (
            <Heat days={data?.activity ?? []} max={heatMax} onHover={setHeatHover} />
          )}
        </div>
        <p className="mt-2 h-5 truncate text-xs text-dim tabular-nums">
          {heatDay
            ? t("agents.insights.hover.heat", { date: heatDay.date, calls: String(heatDay.calls), tokens: fmtTokens(heatDay.tokens) })
            : "\u00a0"}
        </p>
      </section>
    </div>
  );
}

/** Error with a retry, kept inside the reserved chart area. */
function EmptyError({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-2 px-4 text-center">
      <p className="text-sm text-dim">{error instanceof Error ? error.message : t("agents.insights.error")}</p>
      <Button small variant="plain" onClick={onRetry}>
        {t("agents.task.retry")}
      </Button>
    </div>
  );
}

/** Lightweight SVG area and line; hover reports the nearest point. */
function Curve({
  values,
  max,
  hover,
  onHover,
  label,
}: {
  values: number[];
  max: number;
  hover: number | null;
  onHover: (i: number | null) => void;
  label: (i: number) => string;
}) {
  const line = curvePoints(values, max);
  const area = line ? `0,40 ${line} 100,40` : "";
  return (
    <svg
      viewBox="0 0 100 40"
      preserveAspectRatio="none"
      className="h-full w-full text-accent"
      role="img"
      onMouseLeave={() => onHover(null)}
      onMouseMove={(e) => {
        const box = e.currentTarget.getBoundingClientRect();
        const x = (e.clientX - box.left) / Math.max(box.width, 1);
        onHover(Math.min(values.length - 1, Math.max(0, Math.round(x * (values.length - 1)))));
      }}
    >
      {area && <polygon points={area} className="fill-accent/15" />}
      {line && <polyline points={line} fill="none" className="stroke-accent" strokeWidth="1.5" vectorEffect="non-scaling-stroke" />}
      {hover !== null && values[hover] !== undefined && (
        <circle
          cx={values.length === 1 ? 50 : (hover / (values.length - 1)) * 100}
          cy={40 - (Math.max(0, values[hover]!) / Math.max(max, 1)) * 36 - 2}
          r="1.6"
          className="fill-accent"
        >
          <title>{label(hover)}</title>
        </circle>
      )}
    </svg>
  );
}

/** GitHub-style day cells, 7 rows by weeks. */
function Heat({
  days,
  max,
  onHover,
}: {
  days: { date: string; tokens: number; calls: number }[];
  max: number;
  onHover: (date: string | null) => void;
}) {
  const pad = days[0] ? new Date(`${days[0].date}T00:00:00Z`).getUTCDay() : 0;
  const cells = [...Array.from({ length: pad }, () => null), ...days];
  return (
    <div className="flex h-full items-center" onMouseLeave={() => onHover(null)}>
      <div className="grid grid-flow-col grid-rows-7 gap-1">
        {cells.map((day, i) =>
          day ? (
            <button
              key={day.date}
              type="button"
              title={t("agents.insights.hover.heat", { date: day.date, calls: String(day.calls), tokens: fmtTokens(day.tokens) })}
              aria-label={t("agents.insights.hover.heat", { date: day.date, calls: String(day.calls), tokens: fmtTokens(day.tokens) })}
              className={`size-3 rounded-sm ${HEAT[heatLevel(day.tokens, max)]}`}
              onMouseEnter={() => onHover(day.date)}
              onFocus={() => onHover(day.date)}
            />
          ) : (
            <span key={`pad-${i}`} className="size-3" />
          ),
        )}
      </div>
    </div>
  );
}

/** Compact local time for hover text. */
function stamp(iso: string) {
  if (!iso) return "";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
}
