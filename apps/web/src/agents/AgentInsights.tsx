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
const HEAT_H = "h-32";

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

function formatWindowMinutes(minutes: number | null): string {
  if (!minutes || minutes <= 0) return "";
  if (minutes % 1440 === 0) return `${minutes / 1440}d`;
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  return `${minutes}m`;
}

function formatWindowLabel(w: { name: string; minutes: number | null }): string {
  const dur = formatWindowMinutes(w.minutes);
  if (w.name && dur) return `${w.name} · ${dur}`;
  if (w.name) return w.name;
  if (dur) return dur;
  return t("agents.quota.allModels");
}

function shortAxisTime(iso: string, range: AgentInsightRange): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  if (range === "24h") return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  return `${d.getMonth() + 1}/${d.getDate()}`;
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
  const tokenTotal = useMemo(() => (data?.tokens ?? []).reduce((sum, p) => sum + p.tokensUsed, 0), [data?.tokens]);
  const tokenMax = Math.max(1, ...(data?.tokens.map((p) => p.tokensUsed) ?? [0]));
  const heatMax = Math.max(0, ...(data?.activity.map((d) => d.tokens) ?? [0]));
  const heatDay = data?.activity.find((d) => d.date === heatHover);
  const loading = query.isPending && !data;
  const curveEmpty = metric === "tokens" ? !!data && data.tokens.every((p) => p.tokensUsed === 0) : !!data && quotaSeries.length === 0;
  const heatEmpty = !!data && data.activity.every((d) => d.tokens === 0 && d.calls === 0);

  const seriesValues = metric === "tokens" ? (data?.tokens.map((p) => p.tokensUsed) ?? []) : quotaSeries.map((p) => p.leftPercent);
  const seriesTimes = metric === "tokens" ? (data?.tokens.map((p) => p.at) ?? []) : quotaSeries.map((p) => p.at);
  const seriesMax = metric === "tokens" ? tokenMax : 100;
  const headline =
    metric === "tokens"
      ? fmtTokens(tokenTotal)
      : quotaSeries.length
        ? `${quotaSeries.at(-1)!.leftPercent}%`
        : "—";

  return (
    <div className="space-y-5" data-agent-insights>
      <section className={`${cardClass} flex min-h-80 flex-col p-4 @3xl:p-5`} data-insights-curve>
        <div className="flex min-h-9 flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-baseline gap-2.5">
            <h2 className="truncate text-sm font-semibold tracking-tight">{t("agents.insights.curve")}</h2>
            {!loading && !query.isError && !curveEmpty && (
              <span className="shrink-0 text-sm font-medium text-ink tabular-nums">{headline}</span>
            )}
          </div>
          <div className="flex min-w-0 flex-wrap items-center justify-end gap-2">
            <Segments
              label={t("agents.insights.curve")}
              options={[
                { value: "tokens", label: t("agents.insights.tokens") },
                { value: "quota", label: t("agents.insights.quota") },
              ]}
              value={metric}
              onChange={(next) => {
                setMetric(next);
                setHover(null);
              }}
            />
            <Segments
              label={t("agents.insights.range")}
              options={RANGES.map((value) => ({ value, label: t(`agents.insights.range.${value}`) }))}
              value={range}
              onChange={(next) => {
                setRange(next);
                setHover(null);
              }}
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
              options={windows.map((w) => ({ value: `${w.name}|${w.minutes ?? ""}`, label: formatWindowLabel(w) }))}
              value={`${activeWindow?.name ?? ""}|${activeWindow?.minutes ?? ""}`}
              onChange={([next]) => {
                setWindowKey(next ?? "");
                setHover(null);
              }}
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
              values={seriesValues}
              times={seriesTimes}
              range={range}
              max={seriesMax}
              formatY={metric === "tokens" ? fmtTokens : (v) => `${Math.round(v)}%`}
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

      <section className={`${cardClass} flex min-h-52 flex-col p-4 @3xl:p-5`} data-insights-heat>
        <div className="flex h-6 items-center justify-between gap-2">
          <h2 className="truncate text-sm font-semibold tracking-tight">{t("agents.insights.heatmap")}</h2>
          <div className="flex shrink-0 items-center gap-1" aria-hidden>
            {HEAT.map((cls, idx) => (
              <span key={idx} className={`size-2.5 rounded-sm ${cls}`} />
            ))}
          </div>
        </div>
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

/** Lightweight SVG line chart with Y-axis ticks, grid lines, and safe single-point rendering. */
function Curve({
  values,
  times,
  range,
  max,
  formatY,
  hover,
  onHover,
  label,
}: {
  values: number[];
  times: string[];
  range: AgentInsightRange;
  max: number;
  formatY: (v: number) => string;
  hover: number | null;
  onHover: (i: number | null) => void;
  label: (i: number) => string;
}) {
  const top = Math.max(max, 1);
  const single = values.length === 1;
  const pts = values.map((v, i) => ({
    x: single ? 50 : (i / (values.length - 1)) * 100,
    y: 40 - (Math.max(0, v) / top) * 36 - 2,
  }));
  const line = curvePoints(values, top);
  const area = !single && line ? `0,38 ${line} 100,38` : "";
  const activePt = hover !== null ? pts[hover] : null;
  const firstTime = shortAxisTime(times[0] ?? "", range);
  const midTime = times.length > 2 ? shortAxisTime(times[Math.floor(times.length / 2)] ?? "", range) : "";
  const lastTime = times.length > 1 ? shortAxisTime(times.at(-1) ?? "", range) : "";

  return (
    <div className="flex h-full flex-col">
      <div className="flex min-h-0 flex-1 items-stretch gap-2">
        <div className="flex w-10 shrink-0 flex-col justify-between py-0.5 text-right text-xs text-dim tabular-nums">
          <span className="truncate">{formatY(top)}</span>
          <span className="truncate">{formatY(top / 2)}</span>
          <span className="truncate">{formatY(0)}</span>
        </div>
        <div className="relative min-w-0 flex-1">
          <svg
            viewBox="0 0 100 40"
            preserveAspectRatio="none"
            className="h-full w-full text-accent"
            role="img"
            onMouseLeave={() => onHover(null)}
            onMouseMove={(e) => {
              if (!values.length) return;
              if (single) {
                onHover(0);
                return;
              }
              const box = e.currentTarget.getBoundingClientRect();
              const x = (e.clientX - box.left) / Math.max(box.width, 1);
              onHover(Math.min(values.length - 1, Math.max(0, Math.round(x * (values.length - 1)))));
            }}
          >
            <line x1="0" y1="2" x2="100" y2="2" className="stroke-line" strokeWidth="1" vectorEffect="non-scaling-stroke" />
            <line x1="0" y1="20" x2="100" y2="20" className="stroke-line" strokeWidth="1" strokeDasharray="2 2" vectorEffect="non-scaling-stroke" />
            <line x1="0" y1="38" x2="100" y2="38" className="stroke-line" strokeWidth="1" vectorEffect="non-scaling-stroke" />
            {single && pts[0] && (
              <line x1="0" y1={pts[0].y} x2="100" y2={pts[0].y} className="stroke-accent/50" strokeWidth="1.2" strokeDasharray="3 3" vectorEffect="non-scaling-stroke" />
            )}
            {area && <polygon points={area} className="fill-accent/10" />}
            {!single && line && <polyline points={line} fill="none" className="stroke-accent" strokeWidth="1.75" vectorEffect="non-scaling-stroke" />}
            {activePt && (
              <line x1={activePt.x} y1="2" x2={activePt.x} y2="38" className="stroke-accent/40" strokeWidth="1" vectorEffect="non-scaling-stroke" />
            )}
          </svg>
          {(single || values.length <= 24) &&
            pts.map((p, i) => (
              <span
                key={i}
                title={label(i)}
                style={{ left: `${p.x}%`, top: `${(p.y / 40) * 100}%` }}
                className={`pointer-events-none absolute -translate-x-1/2 -translate-y-1/2 rounded-full bg-accent ${
                  hover === i || single ? "size-2.5 ring-2 ring-card" : "size-1.5"
                }`}
              />
            ))}
          {activePt && values.length > 24 && (
            <span
              title={label(hover!)}
              style={{ left: `${activePt.x}%`, top: `${(activePt.y / 40) * 100}%` }}
              className="pointer-events-none absolute size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-accent ring-2 ring-card"
            />
          )}
        </div>
      </div>
      <div className="mt-1.5 flex h-4 items-center justify-between pl-12 text-xs text-dim tabular-nums">
        <span>{firstTime}</span>
        {midTime && <span>{midTime}</span>}
        <span>{lastTime}</span>
      </div>
    </div>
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
