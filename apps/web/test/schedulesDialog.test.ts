import { afterEach, describe, expect, it } from "vitest";
import type { AgentScheduleInfo, AgentScheduleRunInfo, AgentScheduleStatus } from "@nootion/shared";
import {
  fetchSchedulesPage,
  mergeRunsPages,
  mergeSchedulesPages,
  nextRunsPageParam,
  RUNS_PAGE_SIZE,
  SCHEDULES_PAGE_SIZE,
  scheduleListPath,
  scheduleRunsPath,
  type RunsPage,
  type ScheduleFilter,
} from "../src/agents/SchedulesDialog";
import { forgetKept, keep, takeKept } from "../src/lib/kept";

function makeSchedule(id: string, spaceId: string, status: AgentScheduleStatus, idx: number): AgentScheduleInfo {
  const iso = new Date(Date.UTC(2026, 11, 31, 12, 0, 0) - idx * 60_000).toISOString();
  return {
    id,
    spaceId,
    ownerUserId: "u1",
    projectId: null,
    projectName: null,
    createdByType: "human",
    createdById: "u1",
    createdByName: "Alice",
    title: `Schedule ${id}`,
    prompt: "",
    kind: "recurring",
    runAt: null,
    frequency: "daily",
    intervalValue: 1,
    weekdays: [],
    monthDay: 1,
    time: "09:00",
    timeZone: "UTC",
    targetType: "self",
    targetAgentId: null,
    targetAgentName: null,
    targetChatId: null,
    targetChatTitle: null,
    targetTaskId: null,
    targetTaskTitle: null,
    status,
    nextRunAt: status === "active" ? iso : null,
    lastRunAt: null,
    lastRunStatus: null,
    lastError: null,
    runCount: 0,
    consecutiveFailures: 0,
    maxRetries: 3,
    deferredUntil: null,
    version: 1,
    pausedAt: null,
    cancelledAt: null,
    createdAt: iso,
    updatedAt: iso,
  };
}

function makeRun(id: string, scheduleId: string, idx: number): AgentScheduleRunInfo {
  const iso = new Date(Date.UTC(2026, 11, 31, 12, 0, 0) - idx * 60_000).toISOString();
  return {
    id,
    scheduleId,
    spaceId: "s1",
    triggerKey: `slot:${idx}`,
    scheduledFor: iso,
    startedAt: iso,
    finishedAt: iso,
    status: "succeeded",
    attempts: 1,
    targetType: "self",
    targetId: "u1",
    deliveryId: `del-${idx}`,
    summary: `Run ${idx}`,
    error: null,
  };
}

afterEach(() => {
  forgetKept();
});

describe("SchedulesDialog pagination and filter preservation", () => {
  it("paginates beyond 100 schedules across multiple spaces, respects total, deduplicates, and forwards status filters", async () => {
    const space1All = Array.from({ length: 135 }, (_, i) =>
      makeSchedule(`s1-${i}`, "space-1", i % 3 === 0 ? "active" : i % 3 === 1 ? "paused" : "cancelled", i),
    );
    const space2All = Array.from({ length: 20 }, (_, i) => makeSchedule(`s2-${i}`, "space-2", "active", i));
    const store: Record<string, AgentScheduleInfo[]> = { "space-1": space1All, "space-2": space2All };
    const calls: string[] = [];

    const fetcher = async (path: string) => {
      calls.push(path);
      const u = new URL(path, "http://local");
      const spaceId = u.pathname.split("/")[2];
      const status = u.searchParams.get("status");
      const limit = Number(u.searchParams.get("limit") ?? SCHEDULES_PAGE_SIZE);
      const offset = Number(u.searchParams.get("offset") ?? 0);
      const filtered = (store[spaceId] ?? []).filter((s) => !status || s.status === status);
      return { schedules: filtered.slice(offset, offset + limit), total: filtered.length };
    };

    // Page 1 across both spaces
    const page1 = await fetchSchedulesPage(["space-1", "space-2"], {}, "all", fetcher);
    expect(page1.schedules).toHaveLength(120); // 100 from space-1 + 20 from space-2
    expect(page1.hasMore).toBe(true);
    expect(page1.nextOffsets).toEqual({ "space-1": 100, "space-2": -1 });

    // Page 2 only queries space-1 (space-2 is already exhausted)
    const callsBeforeP2 = calls.length;
    const page2 = await fetchSchedulesPage(["space-1", "space-2"], page1.nextOffsets, "all", fetcher);
    expect(calls.slice(callsBeforeP2)).toEqual([scheduleListPath("space-1", 100, SCHEDULES_PAGE_SIZE, "all")]);
    expect(page2.schedules).toHaveLength(35);
    expect(page2.hasMore).toBe(false);
    expect(page2.nextOffsets).toEqual({ "space-1": -1, "space-2": -1 });

    // Merging reaches all 155 schedules and deduplicates overlapping records
    const overlapPage = { ...page2, schedules: [space1All[99], ...page2.schedules] };
    const mergedAll = mergeSchedulesPages([page1, overlapPage], "all");
    expect(mergedAll).toHaveLength(155);
    expect(mergedAll.some((s) => s.id === "s1-134")).toBe(true);

    // Closed filter keeps completed/cancelled/failed across all loaded pages
    const mergedClosed = mergeSchedulesPages([page1, page2], "closed");
    expect(mergedClosed.length).toBe(45);
    expect(mergedClosed.every((s) => s.status === "cancelled")).toBe(true);

    // Active/paused filters forward ?status= to the server
    const pausedCalls: string[] = [];
    const pausedPage = await fetchSchedulesPage(["space-1"], {}, "paused", async (path) => {
      pausedCalls.push(path);
      return fetcher(path);
    });
    expect(pausedCalls[0]).toContain("status=paused");
    expect(pausedPage.schedules.every((s) => s.status === "paused")).toBe(true);
    expect(pausedPage.hasMore).toBe(false);
  });

  it("paginates schedule runs beyond 50 records until total is reached and deduplicates runs", () => {
    expect(scheduleRunsPath("space-1", "sched-1", 50)).toContain("limit=50&offset=50");
    const total = 125;
    const allRuns = Array.from({ length: total }, (_, i) => makeRun(`r-${i}`, "sched-1", i));

    const p1: RunsPage = { runs: allRuns.slice(0, RUNS_PAGE_SIZE), total };
    expect(nextRunsPageParam(p1, [p1])).toBe(50);

    const p2: RunsPage = { runs: allRuns.slice(50, 100), total };
    expect(nextRunsPageParam(p2, [p1, p2])).toBe(100);

    const p3: RunsPage = { runs: allRuns.slice(100, 125), total };
    expect(nextRunsPageParam(p3, [p1, p2, p3])).toBeUndefined();

    // Empty tail page stops even if server total drifts
    expect(nextRunsPageParam({ runs: [], total: 200 }, [p1, { runs: [], total: 200 }])).toBeUndefined();

    // Deduplication preserves order and reaches the oldest run (r-124)
    const merged = mergeRunsPages([p1, { runs: [allRuns[49], ...p2.runs], total }, p3]);
    expect(merged).toHaveLength(125);
    expect(merged[0].id).toBe("r-0");
    expect(merged[124].id).toBe("r-124");
  });

  it("preserves schedule filter selection across remounts via kept store", () => {
    keep<ScheduleFilter>("schedules:filter", "all", () => "paused");
    expect(takeKept<ScheduleFilter>("schedules:filter", "all")).toBe("paused");
  });
});
