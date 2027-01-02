import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, ChevronLeft, CircleAlert, Clock, Copy, Pause, Pencil, Play, Plus, Trash2 } from "lucide-react";
import {
  isValidTimeZone,
  t,
  zonedInstant,
  type AgentChatInfo,
  type AgentScheduleCreateInput,
  type AgentScheduleFrequency,
  type AgentScheduleInfo,
  type AgentScheduleKind,
  type AgentScheduleRunInfo,
  type AgentScheduleStatus,
  type AgentScheduleTargetType,
  type AgentScheduleUpdateInput,
} from "@nootion/shared";
import { SkeletonLines } from "../components/Skeleton";
import { ErrorText, Modal } from "../components/ui";
import { api } from "../lib/api";
import { ask } from "../lib/confirm";
import { useKept } from "../lib/kept";
import { Badge } from "../ui/badge";
import { Crossfade } from "../ui/crossfade";
import { Empty } from "../ui/empty";
import { spacePath, useAgentBoard, type AgentSpace } from "./data";
import { areaClass, Button, IconButton, inputClass, Picker, Segments } from "./parts";
import { Pane, PaneFoot } from "./Split";

export const SCHEDULES_PAGE_SIZE = 100;
export const RUNS_PAGE_SIZE = 50;
export const DEFAULT_SCHEDULE_FILTER: ScheduleFilter = "active";

export type ScheduleFilter = "all" | "active" | "paused" | "closed";
export type ScheduleOffsets = Record<string, number>;

export interface SchedulesPage {
  schedules: AgentScheduleInfo[];
  nextOffsets: ScheduleOffsets;
  hasMore: boolean;
}

export interface RunsPage {
  runs: AgentScheduleRunInfo[];
  total: number;
}

/**
 * Maps a list filter to the single status the schedules API accepts.
 * @param filter Current list filter.
 */
export function scheduleStatusParam(filter: ScheduleFilter): "active" | "paused" | undefined {
  return filter === "active" || filter === "paused" ? filter : undefined;
}

/**
 * Builds the paginated schedules list path for one space.
 * @param spaceId Space to query.
 * @param offset Page offset.
 * @param limit Page size.
 * @param filter Current list filter.
 */
export function scheduleListPath(spaceId: string, offset: number, limit: number, filter: ScheduleFilter): string {
  const qs = new URLSearchParams({ limit: String(limit), offset: String(offset) });
  const status = scheduleStatusParam(filter);
  if (status) qs.set("status", status);
  return spacePath(spaceId, `/schedules?${qs.toString()}`);
}

/**
 * Loads one page of schedules across spaces, skipping exhausted spaces.
 * @param spaceIds Spaces on the board.
 * @param offsets Per-space offsets; `-1` means that space is exhausted.
 * @param filter Current list filter.
 * @param fetcher Request helper, injectable for tests.
 * @param limit Page size.
 */
export async function fetchSchedulesPage(
  spaceIds: string[],
  offsets: ScheduleOffsets,
  filter: ScheduleFilter,
  fetcher: (path: string) => Promise<{ schedules: AgentScheduleInfo[]; total: number }> = api,
  limit = SCHEDULES_PAGE_SIZE,
): Promise<SchedulesPage> {
  const activeSpaceIds = spaceIds.filter((id) => offsets[id] !== -1);
  const results = await Promise.all(
    activeSpaceIds.map(async (spaceId) => {
      const offset = offsets[spaceId] ?? 0;
      const res = await fetcher(scheduleListPath(spaceId, offset, limit, filter));
      const next = offset + res.schedules.length;
      return { spaceId, schedules: res.schedules, nextOffset: res.schedules.length > 0 && next < res.total ? next : -1 };
    }),
  );
  const nextOffsets: ScheduleOffsets = { ...offsets };
  const schedules: AgentScheduleInfo[] = [];
  for (const r of results) {
    nextOffsets[r.spaceId] = r.nextOffset;
    schedules.push(...r.schedules);
  }
  const hasMore = spaceIds.some((id) => (nextOffsets[id] ?? 0) !== -1);
  return { schedules, nextOffsets, hasMore };
}

/**
 * Restores a saved list filter, mapping retired values such as "open" to the default.
 * @param value Stored or incoming filter.
 */
export function normalizeScheduleFilter(value: string | null | undefined): ScheduleFilter {
  if (value === "all" || value === "active" || value === "paused" || value === "closed") return value;
  return DEFAULT_SCHEDULE_FILTER;
}

/**
 * Whether a schedule belongs in the current list filter.
 * @param s Schedule status.
 * @param filter Current list filter.
 */
export function matchesScheduleFilter(s: Pick<AgentScheduleInfo, "status">, filter: ScheduleFilter): boolean {
  if (filter === "all") return true;
  if (filter === "active") return s.status === "active";
  if (filter === "paused") return s.status === "paused";
  return s.status === "completed" || s.status === "cancelled";
}

/**
 * Whether the schedule has ended and can no longer be paused, edited, or cancelled.
 * @param status Schedule status.
 */
export function isEndedSchedule(status: AgentScheduleStatus): boolean {
  return status === "completed" || status === "cancelled";
}

/**
 * Merges paginated schedule pages, dropping duplicates and applying the client filter.
 * @param pages Loaded pages.
 * @param filter Current list filter.
 */
export function mergeSchedulesPages(pages: SchedulesPage[] | undefined, filter: ScheduleFilter): AgentScheduleInfo[] {
  if (!pages?.length) return [];
  const seen = new Set<string>();
  const out: AgentScheduleInfo[] = [];
  for (const page of pages) {
    for (const item of page.schedules) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      if (matchesScheduleFilter(item, filter)) out.push(item);
    }
  }
  return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/**
 * Builds the paginated runs path for one schedule.
 * @param spaceId Space that owns the schedule.
 * @param scheduleId Schedule id.
 * @param offset Page offset.
 * @param limit Page size.
 */
export function scheduleRunsPath(spaceId: string, scheduleId: string, offset: number, limit = RUNS_PAGE_SIZE): string {
  const qs = new URLSearchParams({ limit: String(limit), offset: String(offset) });
  return spacePath(spaceId, `/schedules/${encodeURIComponent(scheduleId)}/runs?${qs.toString()}`);
}

/**
 * Next runs offset, or undefined when the loaded pages already cover `total`.
 * @param lastPage Latest page.
 * @param allPages Pages loaded so far.
 */
export function nextRunsPageParam(lastPage: RunsPage, allPages: RunsPage[]): number | undefined {
  if (!lastPage.runs.length) return undefined;
  const loaded = allPages.reduce((sum, p) => sum + p.runs.length, 0);
  return loaded < lastPage.total ? loaded : undefined;
}

/**
 * Merges run pages and drops duplicate run ids.
 * @param pages Loaded run pages.
 */
export function mergeRunsPages(pages: RunsPage[] | undefined): AgentScheduleRunInfo[] {
  if (!pages?.length) return [];
  const seen = new Set<string>();
  const out: AgentScheduleRunInfo[] = [];
  for (const page of pages) {
    for (const item of page.runs) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      out.push(item);
    }
  }
  return out;
}

const COMMON_TIMEZONES = ["Asia/Shanghai", "UTC", "America/New_York", "America/Los_Angeles", "Europe/London", "Europe/Paris", "Asia/Tokyo", "Australia/Sydney"];

const WEEKDAY_KEYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;

/** Resolves the browser time zone, falling back to UTC. */
function defaultTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

/** Formats a UTC ISO timestamp (or now + 30m default) as YYYY-MM-DDTHH:mm in the given IANA time zone. */
export function formatDateTimeInputInTimeZone(iso: string | null, timeZone: string, now = new Date()): string {
  const d = iso ? new Date(iso) : new Date(now.getTime() + 30 * 60_000);
  if (Number.isNaN(d.getTime())) return "";
  const tz = isValidTimeZone(timeZone.trim()) ? timeZone.trim() : defaultTimeZone();
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).formatToParts(d);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  const hh = String(Number(get("hour")) % 24).padStart(2, "0");
  return `${get("year")}-${get("month")}-${get("day")}T${hh}:${get("minute")}`;
}

/** Parses a datetime-local string (YYYY-MM-DDTHH:mm) as wall-clock time in the given IANA time zone and returns UTC ISO. */
export function parseDateTimeInputInTimeZone(localValue: string, timeZone: string): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(localValue.trim());
  if (!m) return null;
  const tz = timeZone.trim() || "UTC";
  if (!isValidTimeZone(tz)) return null;
  const [, y, mo, d, hh, mm, ss] = m;
  const year = Number(y);
  const month = Number(mo);
  const day = Number(d);
  const hour = Number(hh);
  const minute = Number(mm);
  const second = ss ? Number(ss) : 0;
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return null;
  const instant = zonedInstant(year, month, day, hour, minute, tz);
  if (second) instant.setUTCSeconds(instant.getUTCSeconds() + second);
  return Number.isNaN(instant.getTime()) ? null : instant.toISOString();
}

/**
 * Datetime-local value for a copied plan. One-shot copies reset to now + 30 minutes.
 * @param source Schedule being copied.
 * @param now Clock used for the default future time.
 */
export function copyScheduleRunAtLocal(source: Pick<AgentScheduleInfo, "kind" | "runAt" | "timeZone">, now = new Date()): string {
  if (source.kind === "once") return formatDateTimeInputInTimeZone(null, source.timeZone, now);
  return formatDateTimeInputInTimeZone(source.runAt, source.timeZone, now);
}

/**
 * Formats a UTC ISO timestamp in the schedule time zone.
 * @param iso Timestamp, or null.
 * @param timeZone Optional IANA zone.
 */
function formatDateTime(iso: string | null, timeZone?: string): string {
  if (!iso) return "–";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  try {
    return new Intl.DateTimeFormat(undefined, { dateStyle: "short", timeStyle: "short", ...(timeZone ? { timeZone } : {}) }).format(d);
  } catch {
    return new Intl.DateTimeFormat(undefined, { dateStyle: "short", timeStyle: "short" }).format(d);
  }
}

type BadgeVariant = "neutral" | "good" | "warn" | "bad";

const STATUS_TONE: Record<AgentScheduleStatus, BadgeVariant> = {
  active: "good",
  paused: "warn",
  failed: "bad",
  completed: "neutral",
  cancelled: "neutral",
};

const RUN_TONE: Record<AgentScheduleRunInfo["status"], BadgeVariant> = {
  running: "neutral",
  succeeded: "good",
  deferred_offline: "warn",
  deferred_quota: "warn",
  failed: "bad",
  skipped: "neutral",
};

/**
 * Human-readable period for a schedule.
 * @param s Schedule timing fields.
 */
function timingSummary(s: AgentScheduleInfo): string {
  if (s.kind === "once") return `${t("agents.schedules.kind.once")} ${formatDateTime(s.runAt, s.timeZone)}`;
  const freq = s.frequency ?? "daily";
  if (freq === "interval") return `${t("agents.schedules.freq.interval", { count: s.intervalValue })}`;
  if (freq === "daily") return `${t("agents.schedules.freq.daily")} ${s.time}`;
  if (freq === "weekly") {
    const days = s.weekdays.map((d) => t(`agents.schedules.weekday.${WEEKDAY_KEYS[d] ?? "mon"}` as Parameters<typeof t>[0])).join(", ");
    return `${t("agents.schedules.freq.weekly")} ${days} ${s.time}`;
  }
  return `${t("agents.schedules.freq.monthly", { day: String(s.monthDay) })} ${s.time}`;
}

/**
 * Human-readable wake target for a schedule.
 * @param s Schedule target fields.
 */
function targetSummary(s: AgentScheduleInfo): string {
  if (s.targetType === "chat") return `${t("agents.schedules.target.chat")}: ${s.targetChatTitle || s.targetChatId || "–"}`;
  if (s.targetType === "task") return `${t("agents.schedules.target.task")}: ${s.targetTaskTitle || s.targetTaskId || "–"}`;
  return `${t("agents.schedules.target.self")}${s.targetAgentName ? `: ${s.targetAgentName}` : ""}`;
}

/**
 * Sub-row time cell: next run while open, last run or never-run once ended.
 * @param s Schedule status and timestamps.
 */
export function scheduleWhenText(s: Pick<AgentScheduleInfo, "status" | "nextRunAt" | "lastRunAt" | "timeZone">): string {
  if (isEndedSchedule(s.status)) return s.lastRunAt ? formatDateTime(s.lastRunAt, s.timeZone) : t("agents.schedules.neverRun");
  return s.nextRunAt ? formatDateTime(s.nextRunAt, s.timeZone) : "–";
}

/** Empty action slot matching IconButton width so rows stay aligned. */
function ActionSlot() {
  return <span className="size-9 shrink-0" aria-hidden />;
}

export function SchedulesDialog({ onClose }: { onClose: () => void }) {
  const spaces = useAgentBoard();
  return (
    <Modal title={t("agents.schedules.title")} onClose={onClose} flush="form">
      <Pane onClose={onClose}>
        <SchedulesBody spaces={spaces} />
      </Pane>
    </Modal>
  );
}

function SchedulesBody({ spaces }: { spaces: AgentSpace[] }) {
  const qc = useQueryClient();
  const [storedFilter, keepFilter] = useKept<string>("schedules:filter", DEFAULT_SCHEDULE_FILTER);
  const filter = normalizeScheduleFilter(storedFilter);
  const [savedTop, keepScrollTop] = useKept<number>(`schedules:scroll:${filter}`, 0);
  const [mode, setMode] = useState<"list" | "create" | { edit: AgentScheduleInfo } | { copy: AgentScheduleInfo }>("list");
  const [openId, setOpenId] = useState<string | null>(null);
  const listBox = useRef<HTMLDivElement>(null);
  const listEnd = useRef<HTMLDivElement>(null);
  const scrollAt = useRef(savedTop);
  const openRow = useRef<HTMLLIElement>(null);

  const spaceIds = useMemo(() => spaces.map((s) => s.spaceId), [spaces]);
  const statusParam = scheduleStatusParam(filter);

  const schedulesQuery = useInfiniteQuery({
    queryKey: ["agents", "schedules", spaceIds, statusParam ?? "all"],
    initialPageParam: {} as ScheduleOffsets,
    queryFn: ({ pageParam }) => fetchSchedulesPage(spaceIds, pageParam, filter),
    getNextPageParam: (lastPage) => (lastPage.hasMore ? lastPage.nextOffsets : undefined),
    enabled: spaceIds.length > 0,
  });

  const visible = useMemo(() => mergeSchedulesPages(schedulesQuery.data?.pages, filter), [schedulesQuery.data?.pages, filter]);
  const hasMore = Boolean(schedulesQuery.hasNextPage);
  const isFetchingNextPage = schedulesQuery.isFetchingNextPage;
  const fetchNextPage = schedulesQuery.fetchNextPage;
  const loading = schedulesQuery.isPending || (visible.length === 0 && hasMore && !schedulesQuery.isError);
  const error = schedulesQuery.error ?? null;

  useLayoutEffect(() => {
    if (mode !== "list") return;
    scrollAt.current = savedTop;
    if (listBox.current) listBox.current.scrollTop = savedTop;
    return () => keepScrollTop(() => scrollAt.current);
  }, [filter, mode, savedTop, keepScrollTop]);

  useLayoutEffect(() => {
    if (!openId) return;
    openRow.current?.scrollIntoView({ block: "nearest" });
  }, [openId]);

  // If client-side filtering ("closed" / "all") left zero items on the current page while more server pages exist, keep advancing.
  useEffect(() => {
    if (visible.length === 0 && hasMore && !isFetchingNextPage && !schedulesQuery.isError) {
      void fetchNextPage();
    }
  }, [visible.length, hasMore, isFetchingNextPage, schedulesQuery.isError, fetchNextPage]);

  useEffect(() => {
    if (!listEnd.current || !hasMore || isFetchingNextPage) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) void fetchNextPage();
      },
      { root: listBox.current, rootMargin: "320px 0px" },
    );
    io.observe(listEnd.current);
    return () => io.disconnect();
  }, [hasMore, isFetchingNextPage, fetchNextPage, visible.length]);

  const act = useMutation({
    mutationFn: ({ spaceId, id, action }: { spaceId: string; id: string; action: "pause" | "resume" | "cancel" }) =>
      api<{ schedule: AgentScheduleInfo }>(spacePath(spaceId, `/schedules/${encodeURIComponent(id)}/${action}`), { method: "POST", body: {} }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["agents"] }),
  });

  const remove = useMutation({
    mutationFn: ({ spaceId, id }: { spaceId: string; id: string }) =>
      api<{ ok: true }>(spacePath(spaceId, `/schedules/${encodeURIComponent(id)}`), { method: "DELETE" }),
    onMutate: async ({ id }) => {
      await qc.cancelQueries({ queryKey: ["agents", "schedules"] });
      const previous = qc.getQueriesData({ queryKey: ["agents", "schedules"] });
      qc.setQueriesData({ queryKey: ["agents", "schedules"] }, (old: unknown) => {
        const data = old as { pages?: SchedulesPage[] } | undefined;
        if (!data?.pages) return old;
        return {
          ...data,
          pages: data.pages.map((page) => ({ ...page, schedules: page.schedules.filter((item) => item.id !== id) })),
        };
      });
      if (openId === id) setOpenId(null);
      return { previous };
    },
    onError: (_err, _vars, ctx) => {
      for (const [key, data] of ctx?.previous ?? []) qc.setQueryData(key, data);
    },
    onSettled: () => void qc.invalidateQueries({ queryKey: ["agents"] }),
  });

  if (mode === "create" || typeof mode === "object") {
    const seed = typeof mode === "object" ? ("edit" in mode ? mode.edit : mode.copy) : null;
    const copy = typeof mode === "object" && "copy" in mode;
    return (
      <ScheduleForm
        spaces={spaces}
        initial={seed}
        copy={copy}
        onBack={() => setMode("list")}
        onSaved={() => {
          void qc.invalidateQueries({ queryKey: ["agents"] });
          setMode("list");
        }}
      />
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-card" data-agent-schedules>
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-3 pr-14 md:pr-16">
        <div className="flex min-w-0 items-center gap-2">
          <Clock size={16} className="shrink-0 text-dim" />
          <h2 className="min-w-0 truncate text-xl leading-tight font-semibold tracking-tight">{t("agents.schedules.title")}</h2>
        </div>
        <Button type="button" small className="order-none ml-auto sm:order-last" onClick={() => setMode("create")} data-schedule-new>
          <Plus size={16} className="shrink-0" />
          {t("agents.schedules.new")}
        </Button>
        <div className="order-last flex w-full min-w-0 overflow-x-auto sm:order-none sm:w-auto">
          <Segments
            label={t("agents.schedules.title")}
            value={filter}
            onChange={(v) => keepFilter(() => normalizeScheduleFilter(v))}
            options={[
              { value: "active", label: t("agents.schedules.status.active") },
              { value: "paused", label: t("agents.schedules.status.paused") },
              { value: "closed", label: t("agents.schedules.filterClosed") },
              { value: "all", label: t("agents.schedules.filterAll") },
            ]}
          />
        </div>
      </div>

      <div
        ref={listBox}
        onScroll={(e) => (scrollAt.current = e.currentTarget.scrollTop)}
        className="ag-scroll flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto overscroll-contain p-4 md:px-6"
        data-schedule-list
      >
        <ErrorText error={act.error ?? remove.error ?? (visible.length ? error : null)} />
        {loading ? (
          <Crossfade surface="card" state="loading">
            <SkeletonLines count={5} className="p-2" />
          </Crossfade>
        ) : error && !visible.length ? (
          <Crossfade surface="card" state="error">
            <Empty
              icon={CircleAlert}
              title={t("agents.loadFailed")}
              text={error.message}
              action={<Button onClick={() => void schedulesQuery.refetch()}>{t("connectors.retry")}</Button>}
            />
          </Crossfade>
        ) : !visible.length ? (
          <Crossfade surface="card" state="empty">
            <Empty
              icon={Clock}
              title={t("agents.schedules.empty")}
              action={
                <Button type="button" onClick={() => setMode("create")}>
                  <Plus size={16} className="shrink-0" />
                  {t("agents.schedules.new")}
                </Button>
              }
            />
          </Crossfade>
        ) : (
          <>
            <ul className="min-w-0 divide-y divide-line">
              {visible.map((s) => {
                const ended = isEndedSchedule(s.status);
                const expanded = openId === s.id;
                const waiting = s.status === "active" && (s.lastRunStatus === "deferred_quota" || s.lastRunStatus === "deferred_offline");
                const statusText = waiting
                  ? t(`agents.schedules.runStatus.${s.lastRunStatus}` as Parameters<typeof t>[0])
                  : t(`agents.schedules.status.${s.status}` as Parameters<typeof t>[0]);
                const whenText = scheduleWhenText(s);
                const whenTitle = ended ? t("agents.schedules.lastRunAt") : t("agents.schedules.nextRun");
                return (
                  <li
                    key={s.id}
                    ref={expanded ? openRow : undefined}
                    className="flex min-w-0 flex-col py-2 text-sm"
                    data-schedule-row={s.id}
                  >
                    <div className="flex h-9 min-w-0 items-center gap-1">
                      <button
                        type="button"
                        className="flex h-9 min-w-0 flex-1 items-center gap-2 rounded-lg text-left outline-none focus-visible:ring-2 focus-visible:ring-accent"
                        aria-expanded={expanded}
                        onClick={() => setOpenId(expanded ? null : s.id)}
                        data-schedule-toggle={s.id}
                      >
                        <ChevronDown size={16} className={`shrink-0 text-dim ${expanded ? "" : "-rotate-90"}`} />
                        <span className="min-w-0 flex-1 truncate font-semibold text-ink" title={s.title}>
                          {s.title}
                        </span>
                        <Badge variant={waiting ? "warn" : STATUS_TONE[s.status]}>{statusText}</Badge>
                      </button>
                      <div className="flex shrink-0 items-center" data-schedule-actions={s.id}>
                        {s.status === "active" ? (
                          <IconButton
                            label={t("agents.schedules.pause")}
                            disabled={act.isPending}
                            onClick={() => act.mutate({ spaceId: s.spaceId, id: s.id, action: "pause" })}
                            data-schedule-pause={s.id}
                          >
                            <Pause size={16} />
                          </IconButton>
                        ) : s.status === "paused" || s.status === "failed" ? (
                          <IconButton
                            label={t("agents.schedules.resume")}
                            disabled={act.isPending}
                            onClick={() => act.mutate({ spaceId: s.spaceId, id: s.id, action: "resume" })}
                            data-schedule-resume={s.id}
                          >
                            <Play size={16} />
                          </IconButton>
                        ) : (
                          <ActionSlot />
                        )}
                        {!ended ? (
                          <IconButton label={t("agents.schedules.edit")} onClick={() => setMode({ edit: s })} data-schedule-edit={s.id}>
                            <Pencil size={16} />
                          </IconButton>
                        ) : (
                          <ActionSlot />
                        )}
                        <IconButton label={t("agents.schedules.copy")} onClick={() => setMode({ copy: s })} data-schedule-copy={s.id}>
                          <Copy size={16} />
                        </IconButton>
                        <IconButton
                          label={t("common.delete")}
                          disabled={remove.isPending}
                          onClick={async () => {
                            if (!(await ask(t("agents.schedules.deleteConfirm", { title: s.title })))) return;
                            remove.mutate({ spaceId: s.spaceId, id: s.id });
                          }}
                          data-schedule-delete={s.id}
                        >
                          <Trash2 size={16} />
                        </IconButton>
                      </div>
                    </div>
                    <div
                      className="grid h-8 min-w-0 grid-cols-2 items-center gap-x-3 pl-6 text-xs sm:grid-cols-3"
                      data-schedule-subrow={s.id}
                    >
                      <span className="min-w-0 truncate tabular-nums text-dim" title={`${t("agents.schedules.period")} ${timingSummary(s)}`}>
                        {timingSummary(s)}
                      </span>
                      <span className="min-w-0 truncate tabular-nums text-ink" title={`${whenTitle} ${whenText}`}>
                        {whenText}
                      </span>
                      <span className="hidden min-w-0 truncate text-dim sm:block" title={`${t("agents.schedules.targetLabel")} ${targetSummary(s)}`}>
                        {targetSummary(s)}
                      </span>
                    </div>

                    {expanded && (
                      <div className="mt-2 flex min-w-0 flex-col gap-3 pl-6" data-schedule-details={s.id}>
                        <div className="grid min-w-0 grid-cols-2 gap-x-4 gap-y-2 text-xs">
                          <div className="min-w-0">
                            <div className="h-4 truncate leading-4 text-dim">{t("agents.schedules.timeZone")}</div>
                            <div className="h-8 min-w-0 truncate leading-8 text-ink" title={s.timeZone}>
                              {s.timeZone}
                            </div>
                          </div>
                          <div className="min-w-0">
                            <div className="h-4 truncate leading-4 text-dim">{t("agents.schedules.lastRun")}</div>
                            <div className="h-8 min-w-0 truncate leading-8 tabular-nums text-ink">
                              {s.lastRunAt && s.lastRunStatus
                                ? `${t(`agents.schedules.runStatus.${s.lastRunStatus}` as Parameters<typeof t>[0])} ${formatDateTime(s.lastRunAt, s.timeZone)}`
                                : "–"}
                            </div>
                          </div>
                          <div className="min-w-0 sm:hidden">
                            <div className="h-4 truncate leading-4 text-dim">{t("agents.schedules.targetLabel")}</div>
                            <div className="h-8 min-w-0 truncate leading-8 text-ink" title={targetSummary(s)}>
                              {targetSummary(s)}
                            </div>
                          </div>
                        </div>
                        {s.lastError && (
                          <div className="min-w-0 text-xs">
                            <div className="h-4 truncate leading-4 text-dim">{t("agents.schedules.lastError")}</div>
                            <div className={`min-h-8 min-w-0 py-1 leading-5 [overflow-wrap:anywhere] ${waiting ? "text-warn" : "text-bad"}`}>{s.lastError}</div>
                          </div>
                        )}
                        {s.prompt && (
                          <div className="min-w-0 border-t border-line pt-3">
                            <div className="h-4 truncate text-xs leading-4 text-dim">{t("agents.schedules.prompt")}</div>
                            <div className="ag-scroll mt-1 max-h-24 min-w-0 overflow-y-auto text-sm leading-5 whitespace-pre-wrap text-ink [overflow-wrap:anywhere]">
                              {s.prompt}
                            </div>
                          </div>
                        )}
                        {!ended && (
                          <div className="flex h-9 items-center">
                            <Button
                              type="button"
                              variant="danger"
                              small
                              disabled={act.isPending}
                              onClick={async () => {
                                if (!(await ask(t("agents.schedules.cancelConfirm", { title: s.title })))) return;
                                act.mutate({ spaceId: s.spaceId, id: s.id, action: "cancel" });
                              }}
                              data-schedule-cancel={s.id}
                            >
                              {t("agents.schedules.cancel")}
                            </Button>
                          </div>
                        )}
                        <ScheduleRunsPanel schedule={s} />
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
            {isFetchingNextPage && <SkeletonLines count={2} className="px-4 py-3" />}
            {hasMore && <div ref={listEnd} className="h-px shrink-0" aria-hidden data-schedule-sentinel />}
          </>
        )}
      </div>
    </div>
  );
}

/**
 * Embedded run history for an expanded schedule, with lazy loading and the three async states.
 * @param schedule Schedule whose runs to show.
 */
function ScheduleRunsPanel({ schedule }: { schedule: AgentScheduleInfo }) {
  const runsBox = useRef<HTMLDivElement>(null);
  const runsEnd = useRef<HTMLDivElement>(null);

  const runs = useInfiniteQuery({
    queryKey: ["agents", schedule.spaceId, "schedules", schedule.id, "runs"],
    initialPageParam: 0,
    queryFn: ({ pageParam }) => api<RunsPage>(scheduleRunsPath(schedule.spaceId, schedule.id, pageParam, RUNS_PAGE_SIZE)),
    getNextPageParam: nextRunsPageParam,
  });

  const items = useMemo(() => mergeRunsPages(runs.data?.pages), [runs.data?.pages]);
  const hasMore = Boolean(runs.hasNextPage);
  const isFetchingNextPage = runs.isFetchingNextPage;
  const fetchNextPage = runs.fetchNextPage;

  useEffect(() => {
    if (!runsEnd.current || !hasMore || isFetchingNextPage) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) void fetchNextPage();
      },
      { root: runsBox.current, rootMargin: "120px 0px" },
    );
    io.observe(runsEnd.current);
    return () => io.disconnect();
  }, [hasMore, isFetchingNextPage, fetchNextPage, items.length]);

  return (
    <div className="min-w-0 border-t border-line pt-3" data-schedule-runs={schedule.id}>
      <div className="mb-2 h-4 truncate text-xs leading-4 font-medium text-dim">{t("agents.schedules.runs")}</div>
      <div ref={runsBox} className="ag-scroll h-60 overflow-y-auto" data-schedule-runs-list={schedule.id}>
        {runs.isPending ? (
          <SkeletonLines count={3} className="py-2" />
        ) : runs.isError && !items.length ? (
          <div className="flex h-full flex-col items-start justify-center gap-2">
            <ErrorText error={runs.error} />
            <Button type="button" small onClick={() => void runs.refetch()}>
              {t("connectors.retry")}
            </Button>
          </div>
        ) : !items.length ? (
          <Empty icon={Clock} title={t("agents.schedules.runsEmpty")} />
        ) : (
          <>
            <ul className="divide-y divide-line">
              {items.map((r) => (
                <li key={r.id} className="flex h-10 min-w-0 items-center gap-2 text-xs">
                  <Badge variant={RUN_TONE[r.status]}>{t(`agents.schedules.runStatus.${r.status}` as Parameters<typeof t>[0])}</Badge>
                  <span className="shrink-0 text-dim tabular-nums">{formatDateTime(r.scheduledFor, schedule.timeZone)}</span>
                  {r.attempts > 1 && <span className="shrink-0 text-dim tabular-nums">×{r.attempts}</span>}
                  <span className="min-w-0 flex-1 truncate text-dim" title={r.error || r.summary || ""}>
                    {r.error || r.summary || "–"}
                  </span>
                </li>
              ))}
            </ul>
            {runs.isError && (
              <div className="flex h-9 items-center gap-2">
                <ErrorText error={runs.error} />
                <Button type="button" small onClick={() => void runs.refetch()}>
                  {t("connectors.retry")}
                </Button>
              </div>
            )}
            {isFetchingNextPage && <SkeletonLines count={1} className="py-1" />}
            {hasMore && <div ref={runsEnd} className="h-px shrink-0" aria-hidden data-schedule-runs-sentinel />}
          </>
        )}
      </div>
    </div>
  );
}

function ScheduleForm({
  spaces,
  initial,
  copy = false,
  onBack,
  onSaved,
}: {
  spaces: AgentSpace[];
  initial: AgentScheduleInfo | null;
  copy?: boolean;
  onBack: () => void;
  onSaved: () => void;
}) {
  const editing = Boolean(initial) && !copy;
  const initialTimeZone = initial?.timeZone ?? defaultTimeZone();
  const [spaceId, setSpaceId] = useState(initial?.spaceId ?? spaces[0]?.spaceId ?? "");
  const space = spaces.find((s) => s.spaceId === spaceId) ?? spaces[0];
  const [title, setTitle] = useState(initial?.title ?? "");
  const [prompt, setPrompt] = useState(initial?.prompt ?? "");
  const [kind, setKind] = useState<AgentScheduleKind>(initial?.kind ?? "once");
  const [runAtLocal, setRunAtLocal] = useState(() =>
    copy && initial ? copyScheduleRunAtLocal(initial) : formatDateTimeInputInTimeZone(initial?.runAt ?? null, initialTimeZone),
  );
  const [frequency, setFrequency] = useState<AgentScheduleFrequency>(initial?.frequency ?? "daily");
  const [intervalValue, setIntervalValue] = useState(String(initial?.intervalValue ?? (initial?.frequency === "interval" ? 30 : 1)));
  const [weekdays, setWeekdays] = useState<number[]>(initial?.weekdays.length ? initial.weekdays : [1, 2, 3, 4, 5]);
  const [monthDay, setMonthDay] = useState(String(initial?.monthDay ?? 1));
  const [time, setTime] = useState(initial?.time ?? "09:00");
  const [timeZone, setTimeZone] = useState(initialTimeZone);
  const [targetType, setTargetType] = useState<AgentScheduleTargetType>(initial?.targetType ?? "chat");
  const [targetAgentId, setTargetAgentId] = useState(initial?.targetAgentId ?? "");
  const [targetChatId, setTargetChatId] = useState(initial?.targetChatId ?? "");
  const [targetTaskId, setTargetTaskId] = useState(initial?.targetTaskId ?? "");

  const chatsQuery = useQuery({
    queryKey: ["agents", spaceId, "chats"],
    queryFn: async () => (await api<{ chats: AgentChatInfo[] }>(spacePath(spaceId, "/chats"))).chats,
    enabled: Boolean(spaceId),
  });
  const activeChats = (chatsQuery.data ?? []).filter((c) => !c.archived && !c.readOnly && c.agentId);
  const openTasks = (space?.tasks ?? []).filter((x) => x.status !== "done" && x.status !== "cancelled");
  const ownAgents = (space?.agents ?? []).filter((a) => !a.revokedAt);

  const save = useMutation({
    mutationFn: () => {
      const parsedInterval = Math.max(1, Number.parseInt(intervalValue, 10) || 1);
      const parsedMonthDay = Math.min(31, Math.max(1, Number.parseInt(monthDay, 10) || 1));
      const tz = timeZone.trim() || "UTC";
      const runAtIso = kind === "once" && runAtLocal ? parseDateTimeInputInTimeZone(runAtLocal, tz) : null;
      const body: AgentScheduleCreateInput | AgentScheduleUpdateInput = {
        title: title.trim(),
        prompt: prompt.trim(),
        kind,
        runAt: kind === "once" ? runAtIso : null,
        frequency: kind === "recurring" ? frequency : null,
        intervalValue: parsedInterval,
        weekdays: kind === "recurring" && frequency === "weekly" ? weekdays : [],
        monthDay: parsedMonthDay,
        time,
        timeZone: tz,
        targetType,
        targetAgentId: targetType === "self" ? targetAgentId || null : null,
        targetChatId: targetType === "chat" ? targetChatId || null : null,
        targetTaskId: targetType === "task" ? targetTaskId || null : null,
        ...(editing && initial ? { expectedVersion: initial.version } : {}),
      };
      if (editing && initial) {
        return api<{ schedule: AgentScheduleInfo }>(spacePath(spaceId, `/schedules/${encodeURIComponent(initial.id)}`), {
          method: "PATCH",
          body,
        });
      }
      return api<{ schedule: AgentScheduleInfo }>(spacePath(spaceId, "/schedules"), { method: "POST", body });
    },
    onSuccess: onSaved,
  });

  const canSubmit =
    title.trim().length > 0 &&
    (kind === "once" ? Boolean(runAtLocal) : frequency !== "weekly" || weekdays.length > 0) &&
    (targetType === "self" || (targetType === "chat" ? Boolean(targetChatId) : Boolean(targetTaskId)));

  return (
    <form
      className="flex min-h-0 flex-1 flex-col"
      onSubmit={(e) => {
        e.preventDefault();
        if (canSubmit) save.mutate();
      }}
      data-schedule-form
    >
      <div className="flex shrink-0 items-center gap-2 border-b border-line px-4 py-4 pr-14 md:pr-16">
        <IconButton label={t("common.back")} onClick={onBack}>
          <ChevronLeft size={16} />
        </IconButton>
        <h2 className="min-w-0 truncate text-xl leading-tight font-semibold tracking-tight">
          {editing ? t("agents.schedules.edit") : t("agents.schedules.new")}
        </h2>
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto overscroll-contain p-4 md:px-6">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {!editing && spaces.length > 1 && (
            <div className="flex min-w-0 flex-col gap-1">
              <label className="h-4 text-xs font-medium text-dim">{t("agents.space")}</label>
              <Picker
                label={t("agents.space")}
                value={spaceId}
                onChange={([id]) => {
                  if (id) setSpaceId(id);
                  setTargetChatId("");
                  setTargetTaskId("");
                  setTargetAgentId("");
                }}
                options={spaces.map((s) => ({ value: s.spaceId, label: s.name }))}
              />
            </div>
          )}
          <div className={`flex min-w-0 flex-col gap-1 ${!editing && spaces.length > 1 ? "" : "sm:col-span-2"}`}>
            <label htmlFor="schedule-title" className="h-4 text-xs font-medium text-dim">
              {t("agents.schedules.fieldTitle")}
            </label>
            <input
              id="schedule-title"
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              maxLength={200}
              className={`${inputClass} h-9`}
              placeholder={t("agents.schedules.titlePlaceholder")}
              required
              data-schedule-title
            />
          </div>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="flex min-w-0 flex-col gap-1">
            <span className="h-4 text-xs font-medium text-dim">{t("agents.schedules.kindLabel")}</span>
            <Segments
              label={t("agents.schedules.kindLabel")}
              value={kind}
              onChange={(v) => setKind(v as AgentScheduleKind)}
              options={[
                { value: "once", label: t("agents.schedules.kind.once") },
                { value: "recurring", label: t("agents.schedules.kind.recurring") },
              ]}
            />
          </div>
          <div className="flex min-w-0 flex-col gap-1">
            <label htmlFor="schedule-tz" className="h-4 text-xs font-medium text-dim">
              {t("agents.schedules.timeZone")}
            </label>
            <input
              id="schedule-tz"
              list="schedule-tz-list"
              type="text"
              value={timeZone}
              onChange={(e) => setTimeZone(e.target.value)}
              className={`${inputClass} h-9`}
              required
            />
            <datalist id="schedule-tz-list">
              {COMMON_TIMEZONES.map((tz) => (
                <option key={tz} value={tz} />
              ))}
            </datalist>
          </div>
        </div>

        {kind === "once" ? (
          <div className="flex min-w-0 flex-col gap-1">
            <label htmlFor="schedule-run-at" className="h-4 text-xs font-medium text-dim">
              {t("agents.schedules.runAt")}
            </label>
            <input
              id="schedule-run-at"
              type="datetime-local"
              value={runAtLocal}
              onChange={(e) => setRunAtLocal(e.target.value)}
              className={`${inputClass} h-9 tabular-nums`}
              required
            />
          </div>
        ) : (
          <div className="space-y-3">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div className="flex min-w-0 flex-col gap-1">
                <span className="h-4 text-xs font-medium text-dim">{t("agents.schedules.frequency")}</span>
                <Picker
                  label={t("agents.schedules.frequency")}
                  value={frequency}
                  onChange={([v]) => v && setFrequency(v as AgentScheduleFrequency)}
                  options={[
                    { value: "interval", label: t("agents.schedules.freqLabel.interval") },
                    { value: "daily", label: t("agents.schedules.freqLabel.daily") },
                    { value: "weekly", label: t("agents.schedules.freqLabel.weekly") },
                    { value: "monthly", label: t("agents.schedules.freqLabel.monthly") },
                  ]}
                />
              </div>
              <div className="flex min-w-0 flex-col gap-1">
                <label htmlFor="schedule-interval" className="h-4 text-xs font-medium text-dim">
                  {frequency === "interval" ? t("agents.schedules.everyMinutes") : t("agents.schedules.interval")}
                </label>
                <input
                  id="schedule-interval"
                  type="number"
                  min={1}
                  max={frequency === "interval" ? 10080 : 52}
                  value={intervalValue}
                  onChange={(e) => setIntervalValue(e.target.value)}
                  className={`${inputClass} h-9 tabular-nums`}
                />
              </div>
              {frequency !== "interval" && (
                <div className="flex min-w-0 flex-col gap-1">
                  <label htmlFor="schedule-time" className="h-4 text-xs font-medium text-dim">
                    {t("agents.schedules.time")}
                  </label>
                  <input id="schedule-time" type="time" value={time} onChange={(e) => setTime(e.target.value)} className={`${inputClass} h-9 tabular-nums`} />
                </div>
              )}
            </div>

            {frequency === "weekly" && (
              <div className="flex flex-wrap gap-1.5">
                {WEEKDAY_KEYS.map((k, idx) => {
                  const active = weekdays.includes(idx);
                  return (
                    <button
                      key={k}
                      type="button"
                      onClick={() => setWeekdays(active ? weekdays.filter((d) => d !== idx) : [...weekdays, idx].sort((a, b) => a - b))}
                      className={`h-8 rounded-lg border px-2.5 text-xs font-medium outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                        active ? "border-accent bg-accent text-white" : "border-line bg-fill text-ink hover:bg-fill-hover"
                      }`}
                    >
                      {t(`agents.schedules.weekday.${k}` as Parameters<typeof t>[0])}
                    </button>
                  );
                })}
              </div>
            )}

            {frequency === "monthly" && (
              <div className="flex min-w-0 flex-col gap-1 sm:w-40">
                <label htmlFor="schedule-monthday" className="h-4 text-xs font-medium text-dim">
                  {t("agents.schedules.monthDay")}
                </label>
                <input
                  id="schedule-monthday"
                  type="number"
                  min={1}
                  max={31}
                  value={monthDay}
                  onChange={(e) => setMonthDay(e.target.value)}
                  className={`${inputClass} h-9 tabular-nums`}
                />
              </div>
            )}
          </div>
        )}

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="flex min-w-0 flex-col gap-1">
            <span className="h-4 text-xs font-medium text-dim">{t("agents.schedules.targetLabel")}</span>
            <Segments
              label={t("agents.schedules.targetLabel")}
              value={targetType}
              onChange={(v) => setTargetType(v as AgentScheduleTargetType)}
              options={[
                { value: "self", label: t("agents.schedules.target.self") },
                { value: "chat", label: t("agents.schedules.target.chat") },
                { value: "task", label: t("agents.schedules.target.task") },
              ]}
            />
          </div>

          <div className="flex min-w-0 flex-col gap-1">
            <span className="h-4 text-xs font-medium text-dim">{t("agents.schedules.targetValue")}</span>
            {targetType === "self" && (
              <Picker
                label={t("agents.schedules.targetValue")}
                value={targetAgentId}
                onChange={([id]) => setTargetAgentId(id ?? "")}
                options={[{ value: "", label: t("agents.schedules.targetSelfMe") }, ...ownAgents.map((a) => ({ value: a.id, label: a.name }))]}
              />
            )}
            {targetType === "chat" && (
              <Picker
                label={t("agents.schedules.targetValue")}
                value={targetChatId}
                onChange={([id]) => setTargetChatId(id ?? "")}
                options={
                  activeChats.length
                    ? activeChats.map((c) => ({ value: c.id, label: c.title || c.id.slice(0, 8) }))
                    : [{ value: "", label: t("agents.schedules.noChats") }]
                }
              />
            )}
            {targetType === "task" && (
              <Picker
                label={t("agents.schedules.targetValue")}
                value={targetTaskId}
                onChange={([id]) => setTargetTaskId(id ?? "")}
                options={openTasks.length ? openTasks.map((x) => ({ value: x.id, label: x.title })) : [{ value: "", label: t("agents.schedules.noTasks") }]}
              />
            )}
          </div>
        </div>

        <div className="flex min-w-0 flex-col gap-1">
          <label htmlFor="schedule-prompt" className="h-4 text-xs font-medium text-dim">
            {t("agents.schedules.prompt")}
          </label>
          <textarea
            id="schedule-prompt"
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            maxLength={4000}
            className={`${areaClass} h-24 text-sm`}
            placeholder={t("agents.schedules.promptPlaceholder")}
          />
        </div>

        <ErrorText error={save.error} />
      </div>

      <PaneFoot>
        <Button type="button" variant="plain" onClick={onBack}>
          {t("common.cancel")}
        </Button>
        <span className="flex-1" />
        <Button type="submit" disabled={!canSubmit || save.isPending} data-schedule-save>
          {t("common.save")}
        </Button>
      </PaneFoot>
    </form>
  );
}
