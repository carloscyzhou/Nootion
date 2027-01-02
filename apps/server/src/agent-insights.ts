import { randomUUID } from "node:crypto";
import { and, eq, gte, inArray, lt } from "drizzle-orm";
import {
  leftOf,
  type AgentInsightRange,
  type AgentInsights,
  type AgentPlan,
} from "@nootion/shared";
import type { AgentCaller } from "./agents.js";
import type { Db } from "./db/index.js";
import { agentChats, agents, runnerAccounts, runnerQuotaSnapshots, agentTasks } from "./db/schema.js";
import { HttpError } from "./http.js";
import { getWorkspaceRole } from "./permissions.js";
import type { UsageBy } from "./agent-usage.js";

const SNAPSHOT_GAP_MS = 10 * 60_000;
const SNAPSHOT_KEEP_MS = 90 * 24 * 3600_000;
const HEAT_DAYS = 90;

/**
 * Writes remaining-quota snapshots for a CLI plan, skipping repeats that would fill the table.
 * @param db Open database.
 * @param identityId CLI identity the plan belongs to.
 * @param plan Plan just reported; windows without a known remaining share are left out.
 * @param accountId Runner account id when known.
 * @param now Time of the report.
 */
export function recordQuotaSnapshots(db: Db, identityId: string, plan: AgentPlan | null | undefined, accountId: string | null, now = new Date()) {
  if (!plan?.windows.length) return;
  db.delete(runnerQuotaSnapshots).where(lt(runnerQuotaSnapshots.recordedAt, new Date(now.getTime() - SNAPSHOT_KEEP_MS))).run();
  for (const window of plan.windows) {
    const left = leftOf(window, now).percent;
    if (left === null) continue;
    const name = window.name.trim();
    const last = db
      .select()
      .from(runnerQuotaSnapshots)
      .where(and(eq(runnerQuotaSnapshots.agentId, identityId), eq(runnerQuotaSnapshots.windowName, name)))
      .all()
      .filter((row) => (row.windowMinutes ?? null) === (window.minutes ?? null))
      .sort((a, b) => b.recordedAt.getTime() - a.recordedAt.getTime())[0];
    if (last && last.leftPercent === left && now.getTime() - last.recordedAt.getTime() < SNAPSHOT_GAP_MS) continue;
    db.insert(runnerQuotaSnapshots)
      .values({
        id: randomUUID(),
        agentId: identityId,
        accountId,
        windowName: name,
        windowMinutes: window.minutes,
        leftPercent: left,
        recordedAt: now,
      })
      .run();
  }
}

/**
 * Account id of a runner row bound to this CLI, if any.
 * @param db Open database.
 * @param memberIds Space-scoped agent ids of the identity.
 */
export function accountIdOfMembers(db: Db, memberIds: string[]): string | null {
  if (!memberIds.length) return null;
  return db.select({ accountId: runnerAccounts.accountId }).from(runnerAccounts).where(inArray(runnerAccounts.agentId, memberIds)).get()?.accountId ?? null;
}

/**
 * Token series, quota remaining series and 90-day activity of one CLI, after the caller may see it.
 * @param db Open database.
 * @param caller Who asks.
 * @param spaceId Space of the request.
 * @param agentId Space-scoped agent id, or the identity id.
 * @param range Chart range.
 * @param now Clock.
 */
export function readAgentInsights(db: Db, caller: AgentCaller, spaceId: string, agentId: string, range: AgentInsightRange, now = new Date()): AgentInsights {
  const row =
    db.select().from(agents).where(and(eq(agents.spaceId, spaceId), eq(agents.id, agentId))).get() ??
    db.select().from(agents).where(and(eq(agents.spaceId, spaceId), eq(agents.identityId, agentId))).get();
  if (!row || row.revokedAt) throw new HttpError(404, "agent_not_found", `There is no agent "${agentId}" in this space.`);
  if (caller.type === "agent") {
    const mine = db.select().from(agents).where(eq(agents.id, caller.agentId)).get();
    if (!mine || mine.identityId !== row.identityId) throw new HttpError(403, "forbidden", "An agent may only read its own insights.");
  } else if (row.ownerUserId !== caller.userId && caller.spaceRole !== "owner") {
    throw new HttpError(403, "forbidden", "Only the owner of this agent, or of the space, may read its insights.");
  }

  const members = db
    .select()
    .from(agents)
    .where(eq(agents.identityId, row.identityId))
    .all()
    .filter((m) => getWorkspaceRole(db, caller.userId, m.spaceId));
  const memberIds = members.map((m) => m.id);
  const spaceIds = [...new Set(members.map((m) => m.spaceId))];
  const from = rangeStart(range, now);
  const heatFrom = new Date(now.getTime() - HEAT_DAYS * 24 * 3600_000);

  const tokenEvents = collectUsage(db, memberIds, spaceIds, heatFrom);
  const tokens = bucketTokens(tokenEvents, range, now);
  const activity = bucketActivity(tokenEvents, heatFrom, now);

  const snaps = db
    .select()
    .from(runnerQuotaSnapshots)
    .where(and(eq(runnerQuotaSnapshots.agentId, row.identityId), gte(runnerQuotaSnapshots.recordedAt, from)))
    .all()
    .sort((a, b) => a.recordedAt.getTime() - b.recordedAt.getTime());
  const windows = uniqueWindows(snaps);
  return {
    range,
    tokens,
    quota: snaps.map((s) => ({ at: s.recordedAt.toISOString(), window: s.windowName, minutes: s.windowMinutes, leftPercent: s.leftPercent })),
    windows,
    activity,
  };
}

/** Start of the chart range. */
function rangeStart(range: AgentInsightRange, now: Date) {
  const ms = range === "24h" ? 24 * 3600_000 : range === "7d" ? 7 * 24 * 3600_000 : 30 * 24 * 3600_000;
  return new Date(now.getTime() - ms);
}

type UsageEvent = { at: Date; inputTokens: number; outputTokens: number; tokensUsed: number };

/** Real token use of this CLI's tasks and chats since `from`. */
function collectUsage(db: Db, memberIds: string[], spaceIds: string[], from: Date): UsageEvent[] {
  if (!memberIds.length || !spaceIds.length) return [];
  const ids = new Set(memberIds);
  const events: UsageEvent[] = [];
  const tasks = db
    .select()
    .from(agentTasks)
    .where(and(inArray(agentTasks.spaceId, spaceIds), gte(agentTasks.updatedAt, from)))
    .all();
  for (const task of tasks) {
    const used = usageOf(task.usageBy, ids);
    const assigned = task.assigneeAgentId && ids.has(task.assigneeAgentId);
    if (!used.tokensUsed && !assigned) continue;
    const tokensUsed = used.tokensUsed || (assigned ? task.tokensUsed : 0);
    if (!tokensUsed && !used.inputTokens && !used.outputTokens) continue;
    events.push({ at: task.finishedAt ?? task.updatedAt, inputTokens: used.inputTokens, outputTokens: used.outputTokens, tokensUsed });
  }
  const chats = db
    .select()
    .from(agentChats)
    .where(and(inArray(agentChats.spaceId, spaceIds), gte(agentChats.updatedAt, from)))
    .all();
  for (const chat of chats) {
    const used = usageOf(chat.usageBy, ids);
    const assigned = chat.agentId && ids.has(chat.agentId);
    if (!used.tokensUsed && !assigned) continue;
    if (!used.tokensUsed && !used.inputTokens && !used.outputTokens) continue;
    events.push({ at: chat.updatedAt, ...used });
  }
  return events;
}

/** Tokens of the given agents in a usage map. */
function usageOf(by: UsageBy, ids: Set<string>) {
  let inputTokens = 0;
  let outputTokens = 0;
  let tokensUsed = 0;
  for (const [key, used] of Object.entries(by ?? {})) {
    const agentId = key.split("|")[0]!;
    if (!ids.has(agentId)) continue;
    inputTokens += used.input ?? 0;
    outputTokens += used.output ?? 0;
    tokensUsed += used.tokens;
  }
  return { inputTokens, outputTokens, tokensUsed };
}

/** Hourly buckets for 24h, daily buckets otherwise, including empty slots. */
function bucketTokens(events: UsageEvent[], range: AgentInsightRange, now: Date) {
  const hourly = range === "24h";
  const count = hourly ? 24 : range === "7d" ? 7 : 30;
  const step = hourly ? 3600_000 : 24 * 3600_000;
  const end = hourly ? Math.floor(now.getTime() / step) * step : Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const start = end - (count - 1) * step;
  const slots = Array.from({ length: count }, (_, i) => ({
    at: new Date(start + i * step).toISOString(),
    inputTokens: 0,
    outputTokens: 0,
    tokensUsed: 0,
  }));
  for (const event of events) {
    const t = event.at.getTime();
    if (t < start || t > now.getTime()) continue;
    const i = Math.min(count - 1, Math.max(0, Math.floor((t - start) / step)));
    const slot = slots[i]!;
    slot.inputTokens += event.inputTokens;
    slot.outputTokens += event.outputTokens;
    slot.tokensUsed += event.tokensUsed;
  }
  return slots;
}

/** One cell per UTC day for the heatmap. */
function bucketActivity(events: UsageEvent[], from: Date, now: Date) {
  const days: { date: string; tokens: number; calls: number }[] = [];
  const start = Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate());
  const end = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  for (let t = start; t <= end; t += 24 * 3600_000) days.push({ date: new Date(t).toISOString().slice(0, 10), tokens: 0, calls: 0 });
  const index = new Map(days.map((d, i) => [d.date, i]));
  for (const event of events) {
    const i = index.get(event.at.toISOString().slice(0, 10));
    if (i === undefined) continue;
    days[i]!.tokens += event.tokensUsed;
    days[i]!.calls += 1;
  }
  return days;
}

/** Distinct windows that appear in the snapshots. */
function uniqueWindows(snaps: { windowName: string; windowMinutes: number | null }[]) {
  const seen = new Map<string, { name: string; minutes: number | null }>();
  for (const s of snaps) seen.set(`${s.windowName}|${s.windowMinutes ?? ""}`, { name: s.windowName, minutes: s.windowMinutes });
  return [...seen.values()];
}
