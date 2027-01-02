import { createHash, randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { and, asc, desc, eq, inArray, isNotNull, lte, or } from "drizzle-orm";
import {
  CHAT_WAKEUP_PREFIX,
  computeNextScheduleRun,
  quotaOut,
  type AgentScheduleCreateInput,
  type AgentScheduleInfo,
  type AgentScheduleListQuery,
  type AgentScheduleResumeInput,
  type AgentScheduleRunInfo,
  type AgentScheduleRunStatus,
  type AgentScheduleRunsQuery,
  type AgentScheduleUpdateInput,
  type ScheduleTimingSpec,
} from "@nootion/shared";
import {
  agentChats,
  agentIdentities,
  agentIdempotencyKeys,
  agentMessages,
  agentProjects,
  agentScheduleRuns,
  agentSchedules,
  agentTasks,
  agents,
  users,
} from "./db/schema.js";
import type { AgentCaller } from "./agents.js";
import { currentTokenScope } from "./api-tokens.js";
import { HttpError } from "./http.js";
import { getWorkspaceRole } from "./permissions.js";

type ScheduleRow = typeof agentSchedules.$inferSelect;
type RunRow = typeof agentScheduleRuns.$inferSelect;

const shortHash = (value: string, len = 12) => createHash("sha256").update(value).digest("hex").slice(0, len);
const scheduleWakePrefix = (scheduleId: string) => `${CHAT_WAKEUP_PREFIX}sched-${shortHash(scheduleId, 8)}-`;
const scheduleWakeMessageId = (scheduleId: string, triggerKey: string) =>
  `${scheduleWakePrefix(scheduleId)}${shortHash(`${scheduleId}:${triggerKey}`, 12)}`;

function timingOf(row: Pick<ScheduleRow, "kind" | "runAt" | "frequency" | "intervalValue" | "weekdays" | "monthDay" | "time" | "timeZone">): ScheduleTimingSpec {
  return {
    kind: row.kind,
    runAt: row.runAt,
    frequency: row.frequency,
    intervalValue: row.intervalValue,
    weekdays: row.weekdays,
    monthDay: row.monthDay,
    time: row.time,
    timeZone: row.timeZone,
  };
}

function formatWakeupBody(row: ScheduleRow, scheduledFor: Date): string {
  const localTime = new Intl.DateTimeFormat("sv-SE", {
    timeZone: row.timeZone,
    dateStyle: "short",
    timeStyle: "short",
  }).format(scheduledFor);
  const head = `[Scheduled Wakeup] ${row.title} (${localTime} ${row.timeZone})`;
  const body = row.prompt.trim();
  return body ? `${head}\n\n${body}` : head;
}

export function createAgentSchedules(app: FastifyInstance) {
  const { db } = app;
  const collab = app.agentCollab;
  let timer: NodeJS.Timeout | null = null;
  let ticking = false;

  const requireWrite = (caller: AgentCaller) => {
    if (currentTokenScope()?.readOnly) throw new HttpError(403, "token_read_only", "A write token is required.");
    if (caller.type === "agent") collab.requireActive(caller.agentId);
  };

  const getRow = (spaceId: string, scheduleId: string): ScheduleRow => {
    const row = db.select().from(agentSchedules).where(and(eq(agentSchedules.id, scheduleId), eq(agentSchedules.spaceId, spaceId))).get();
    if (!row) throw new HttpError(404, "schedule_not_found", `Schedule "${scheduleId}" was not found in this space.`);
    return row;
  };

  const requireOwner = (caller: AgentCaller, row: ScheduleRow) => {
    if (row.ownerUserId !== caller.userId) {
      throw new HttpError(403, "forbidden", "You can only view and manage your own schedules.");
    }
  };

  const toRunInfo = (r: RunRow): AgentScheduleRunInfo => ({
    id: r.id,
    scheduleId: r.scheduleId,
    spaceId: r.spaceId,
    triggerKey: r.triggerKey,
    scheduledFor: r.scheduledFor.toISOString(),
    startedAt: r.startedAt.toISOString(),
    finishedAt: r.finishedAt?.toISOString() ?? null,
    status: r.status,
    attempts: r.attempts,
    targetType: r.targetType,
    targetId: r.targetId ?? null,
    deliveryId: r.deliveryId ?? null,
    summary: r.summary ?? null,
    error: r.error ?? null,
  });

  function toInfo(row: ScheduleRow): AgentScheduleInfo {
    const creatorName =
      row.createdByType === "agent"
        ? (db.select({ name: agents.name }).from(agents).where(eq(agents.id, row.createdById)).get()?.name ?? "Agent")
        : (db.select({ name: users.name }).from(users).where(eq(users.id, row.createdById)).get()?.name ?? "User");
    const projectName = row.projectId
      ? (db.select({ name: agentProjects.name }).from(agentProjects).where(eq(agentProjects.id, row.projectId)).get()?.name ?? null)
      : null;
    const targetAgentName = row.targetAgentId
      ? (db.select({ name: agents.name }).from(agents).where(eq(agents.id, row.targetAgentId)).get()?.name ?? null)
      : null;
    const targetChatTitle = row.targetChatId
      ? (db.select({ title: agentChats.title }).from(agentChats).where(eq(agentChats.id, row.targetChatId)).get()?.title ?? null)
      : null;
    const targetTaskTitle = row.targetTaskId
      ? (db.select({ title: agentTasks.title }).from(agentTasks).where(eq(agentTasks.id, row.targetTaskId)).get()?.title ?? null)
      : null;
    return {
      id: row.id,
      spaceId: row.spaceId,
      ownerUserId: row.ownerUserId,
      projectId: row.projectId ?? null,
      projectName,
      createdByType: row.createdByType,
      createdById: row.createdById,
      createdByName: creatorName,
      title: row.title,
      prompt: row.prompt,
      kind: row.kind,
      runAt: row.runAt?.toISOString() ?? null,
      frequency: row.frequency ?? null,
      intervalValue: row.intervalValue,
      weekdays: row.weekdays,
      monthDay: row.monthDay,
      time: row.time,
      timeZone: row.timeZone,
      targetType: row.targetType,
      targetAgentId: row.targetAgentId ?? null,
      targetAgentName,
      targetChatId: row.targetChatId ?? null,
      targetChatTitle,
      targetTaskId: row.targetTaskId ?? null,
      targetTaskTitle,
      status: row.status,
      nextRunAt: row.nextRunAt?.toISOString() ?? null,
      lastRunAt: row.lastRunAt?.toISOString() ?? null,
      lastRunStatus: row.lastRunStatus ?? null,
      lastError: row.lastError ?? null,
      runCount: row.runCount,
      consecutiveFailures: row.consecutiveFailures,
      maxRetries: row.maxRetries,
      deferredUntil: row.deferredUntil?.toISOString() ?? null,
      version: row.version,
      pausedAt: row.pausedAt?.toISOString() ?? null,
      cancelledAt: row.cancelledAt?.toISOString() ?? null,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  /** Validates target existence & caller permissions on create/update/resume. */
  function validateTarget(
    caller: AgentCaller,
    spaceId: string,
    spec: {
      targetType: ScheduleRow["targetType"];
      targetAgentId?: string | null;
      targetChatId?: string | null;
      targetTaskId?: string | null;
      projectId?: string | null;
    },
  ): {
    targetAgentId: string | null;
    targetChatId: string | null;
    targetTaskId: string | null;
    projectId: string | null;
  } {
    const projectId = spec.projectId ?? null;
    if (projectId) {
      const proj = db.select().from(agentProjects).where(and(eq(agentProjects.id, projectId), eq(agentProjects.spaceId, spaceId))).get();
      if (!proj) throw new HttpError(404, "project_not_found", `Project "${projectId}" was not found in this space.`);
    }

    if (spec.targetType === "self") {
      if (caller.type === "agent") {
        if (spec.targetAgentId && spec.targetAgentId !== caller.agentId) {
          throw new HttpError(403, "forbidden", 'Target type "self" for an agent can only wake the calling agent itself.');
        }
        const self = db.select().from(agents).where(and(eq(agents.id, caller.agentId), eq(agents.spaceId, spaceId))).get();
        if (!self || self.revokedAt) throw new HttpError(409, "target_invalid", "Target agent is no longer active.");
        return { targetAgentId: self.id, targetChatId: null, targetTaskId: null, projectId: projectId ?? self.projectId ?? null };
      }
      if (spec.targetAgentId) {
        const agent = db.select().from(agents).where(and(eq(agents.id, spec.targetAgentId), eq(agents.spaceId, spaceId))).get();
        if (!agent || agent.revokedAt) throw new HttpError(404, "agent_not_found", `Agent "${spec.targetAgentId}" was not found in this space.`);
        if (agent.ownerUserId !== caller.userId) throw new HttpError(403, "forbidden", "You can only schedule wakeups for your own agents.");
        return { targetAgentId: agent.id, targetChatId: null, targetTaskId: null, projectId: projectId ?? agent.projectId ?? null };
      }
      return { targetAgentId: null, targetChatId: null, targetTaskId: null, projectId };
    }

    if (spec.targetType === "chat") {
      if (!spec.targetChatId) throw new HttpError(400, "invalid_input", "Chat target requires targetChatId.");
      const chat = db.select().from(agentChats).where(and(eq(agentChats.id, spec.targetChatId), eq(agentChats.spaceId, spaceId))).get();
      if (!chat) throw new HttpError(404, "chat_not_found", `Chat "${spec.targetChatId}" was not found in this space.`);
      if (chat.ownerUserId !== caller.userId) throw new HttpError(403, "forbidden", "You can only schedule wakeups for your own conversations.");
      if (chat.archivedAt) throw new HttpError(409, "target_invalid", "Cannot schedule wakeups for an archived conversation.");
      if (!chat.agentId) throw new HttpError(409, "target_invalid", "Choose an agent for this conversation before scheduling a wakeup.");
      const agent = db.select().from(agents).where(eq(agents.id, chat.agentId)).get();
      if (!agent || agent.revokedAt) throw new HttpError(409, "target_invalid", "The conversation's agent is no longer active.");
      return { targetAgentId: chat.agentId, targetChatId: chat.id, targetTaskId: null, projectId: projectId ?? chat.projectId ?? null };
    }

    if (!spec.targetTaskId) throw new HttpError(400, "invalid_input", "Task target requires targetTaskId.");
    // Reuses task visibility & access control (throws 403/404 if caller cannot access this task).
    const task = collab.getTask(spaceId, spec.targetTaskId, caller);
    if (task.status === "cancelled" || task.status === "done") {
      throw new HttpError(409, "target_invalid", `Cannot schedule wakeups for a ${task.status} task.`);
    }
    return {
      targetAgentId: task.assigneeAgentId ?? null,
      targetChatId: null,
      targetTaskId: task.id,
      projectId: projectId ?? task.project?.id ?? null,
    };
  }

  function create(caller: AgentCaller, spaceId: string, input: AgentScheduleCreateInput, now = new Date()): AgentScheduleInfo {
    requireWrite(caller);
    const actorKey = caller.type === "agent" ? `agent:${caller.agentId}` : `user:${caller.userId}`;
    if (input.idempotencyKey) {
      const cached = db
        .select()
        .from(agentIdempotencyKeys)
        .where(
          and(
            eq(agentIdempotencyKeys.spaceId, spaceId),
            eq(agentIdempotencyKeys.actorKey, actorKey),
            eq(agentIdempotencyKeys.toolName, "schedule_create"),
            eq(agentIdempotencyKeys.idempotencyKey, input.idempotencyKey),
          ),
        )
        .get();
      if (cached) {
        const prev = cached.responseJson as { id?: string };
        if (prev?.id) {
          const existing = db.select().from(agentSchedules).where(and(eq(agentSchedules.id, prev.id), eq(agentSchedules.spaceId, spaceId))).get();
          if (existing) return toInfo(existing);
        }
      }
    }

    const target = validateTarget(caller, spaceId, {
      targetType: input.targetType,
      targetAgentId: input.targetAgentId,
      targetChatId: input.targetChatId,
      targetTaskId: input.targetTaskId,
      projectId: input.projectId,
    });

    const runAtDate = input.kind === "once" && input.runAt ? new Date(input.runAt) : null;
    if (input.kind === "once" && (!runAtDate || Number.isNaN(runAtDate.getTime()) || runAtDate <= now)) {
      throw new HttpError(400, "invalid_schedule_time", "One-shot schedule runAt must be in the future.");
    }
    const spec: ScheduleTimingSpec = {
      kind: input.kind,
      runAt: runAtDate,
      frequency: input.kind === "recurring" ? (input.frequency ?? null) : null,
      intervalValue: input.intervalValue,
      weekdays: input.weekdays,
      monthDay: input.monthDay,
      time: input.time,
      timeZone: input.timeZone,
    };
    const nextRunAt = computeNextScheduleRun(spec, now);
    if (!nextRunAt) {
      throw new HttpError(400, "invalid_schedule_time", "Could not compute a future run time for this schedule.");
    }

    const id = randomUUID();
    const inserted = db
      .insert(agentSchedules)
      .values({
        id,
        spaceId,
        ownerUserId: caller.userId,
        projectId: target.projectId,
        createdByType: caller.type,
        createdById: caller.type === "agent" ? caller.agentId : caller.userId,
        title: input.title,
        prompt: input.prompt,
        kind: input.kind,
        runAt: runAtDate,
        frequency: spec.frequency,
        intervalValue: spec.intervalValue,
        weekdays: spec.weekdays,
        monthDay: spec.monthDay,
        time: spec.time,
        timeZone: spec.timeZone,
        targetType: input.targetType,
        targetAgentId: target.targetAgentId,
        targetChatId: target.targetChatId,
        targetTaskId: target.targetTaskId,
        status: "active",
        nextRunAt,
        maxRetries: input.maxRetries,
        createdAt: now,
        updatedAt: now,
      })
      .returning()
      .get();

    if (input.idempotencyKey) {
      db.insert(agentIdempotencyKeys)
        .values({ spaceId, actorKey, toolName: "schedule_create", idempotencyKey: input.idempotencyKey, responseJson: { id }, createdAt: now })
        .onConflictDoNothing()
        .run();
    }

    collab.logEvent(spaceId, "schedule_created", {
      agentId: caller.type === "agent" ? caller.agentId : null,
      actorUserId: caller.type === "human" ? caller.userId : null,
      taskId: target.targetTaskId,
      payload: { scheduleId: id, title: input.title, kind: input.kind, targetType: input.targetType, nextRunAt: nextRunAt.toISOString(), timeZone: input.timeZone },
      now,
    });
    app.liveEvents?.notifyAgentsChanged(spaceId);
    return toInfo(inserted);
  }

  function list(caller: AgentCaller, spaceId: string, query: AgentScheduleListQuery): { schedules: AgentScheduleInfo[]; total: number } {
    const conds = [eq(agentSchedules.spaceId, spaceId), eq(agentSchedules.ownerUserId, caller.userId)];
    if (query.status) conds.push(eq(agentSchedules.status, query.status));
    if (query.targetType) conds.push(eq(agentSchedules.targetType, query.targetType));
    if (query.projectId) conds.push(eq(agentSchedules.projectId, query.projectId));
    const all = db
      .select()
      .from(agentSchedules)
      .where(and(...conds))
      .orderBy(desc(agentSchedules.updatedAt), desc(agentSchedules.createdAt))
      .all();
    return {
      total: all.length,
      schedules: all.slice(query.offset, query.offset + query.limit).map(toInfo),
    };
  }

  function get(caller: AgentCaller, spaceId: string, scheduleId: string): { schedule: AgentScheduleInfo; runs: AgentScheduleRunInfo[] } {
    const row = getRow(spaceId, scheduleId);
    requireOwner(caller, row);
    const runs = db
      .select()
      .from(agentScheduleRuns)
      .where(eq(agentScheduleRuns.scheduleId, row.id))
      .orderBy(desc(agentScheduleRuns.startedAt))
      .limit(20)
      .all()
      .map(toRunInfo);
    return { schedule: toInfo(row), runs };
  }

  function listRuns(caller: AgentCaller, spaceId: string, scheduleId: string, query: AgentScheduleRunsQuery): { runs: AgentScheduleRunInfo[]; total: number } {
    const row = getRow(spaceId, scheduleId);
    requireOwner(caller, row);
    const all = db
      .select()
      .from(agentScheduleRuns)
      .where(eq(agentScheduleRuns.scheduleId, row.id))
      .orderBy(desc(agentScheduleRuns.startedAt))
      .all();
    return { total: all.length, runs: all.slice(query.offset, query.offset + query.limit).map(toRunInfo) };
  }

  function update(caller: AgentCaller, spaceId: string, scheduleId: string, input: AgentScheduleUpdateInput, now = new Date()): AgentScheduleInfo {
    requireWrite(caller);
    const row = getRow(spaceId, scheduleId);
    requireOwner(caller, row);
    if (row.status === "cancelled") {
      throw new HttpError(409, "schedule_cancelled", "Cancelled schedules cannot be modified.");
    }
    if (row.status === "completed") {
      throw new HttpError(409, "schedule_completed", "Completed one-shot schedules cannot be modified.");
    }
    if (input.expectedVersion !== undefined && input.expectedVersion !== row.version) {
      throw new HttpError(409, "version_conflict", `Schedule version conflict: expected ${input.expectedVersion}, current is ${row.version}.`);
    }

    const nextKind = input.kind ?? row.kind;
    const nextRunAtInput = input.runAt !== undefined ? (input.runAt ? new Date(input.runAt) : null) : row.runAt;
    const nextFreq = nextKind === "recurring" ? (input.frequency !== undefined ? input.frequency : row.frequency) : null;
    const nextInterval = input.intervalValue ?? row.intervalValue;
    const nextWeekdays = input.weekdays ?? row.weekdays;
    const nextMonthDay = input.monthDay ?? row.monthDay;
    const nextTime = input.time ?? row.time;
    const nextTz = input.timeZone ?? row.timeZone;

    if (nextKind === "once" && (!nextRunAtInput || Number.isNaN(nextRunAtInput.getTime()))) {
      throw new HttpError(400, "invalid_schedule_time", "One-shot schedule requires a valid runAt.");
    }
    if (nextKind === "recurring" && !nextFreq) {
      throw new HttpError(400, "invalid_schedule_time", "Recurring schedule requires frequency.");
    }
    if (nextKind === "recurring" && nextFreq === "weekly" && nextWeekdays.length === 0) {
      throw new HttpError(400, "invalid_schedule_time", "Weekly schedule requires at least one weekday.");
    }

    const nextTargetType = input.targetType ?? row.targetType;
    const target = validateTarget(caller, spaceId, {
      targetType: nextTargetType,
      targetAgentId: input.targetAgentId !== undefined ? input.targetAgentId : nextTargetType === row.targetType ? row.targetAgentId : null,
      targetChatId: input.targetChatId !== undefined ? input.targetChatId : nextTargetType === row.targetType ? row.targetChatId : null,
      targetTaskId: input.targetTaskId !== undefined ? input.targetTaskId : nextTargetType === row.targetType ? row.targetTaskId : null,
      projectId: input.projectId !== undefined ? input.projectId : row.projectId,
    });

    const timingChanged =
      input.kind !== undefined ||
      input.runAt !== undefined ||
      input.frequency !== undefined ||
      input.intervalValue !== undefined ||
      input.weekdays !== undefined ||
      input.monthDay !== undefined ||
      input.time !== undefined ||
      input.timeZone !== undefined;

    let computedNext = row.nextRunAt;
    if (row.status === "active" && timingChanged) {
      computedNext = computeNextScheduleRun(
        {
          kind: nextKind,
          runAt: nextRunAtInput,
          frequency: nextFreq,
          intervalValue: nextInterval,
          weekdays: nextWeekdays,
          monthDay: nextMonthDay,
          time: nextTime,
          timeZone: nextTz,
        },
        now,
      );
      if (!computedNext) {
        throw new HttpError(400, "invalid_schedule_time", "Updated schedule timing must produce a future run time.");
      }
    }

    const updated = db
      .update(agentSchedules)
      .set({
        title: input.title ?? row.title,
        prompt: input.prompt ?? row.prompt,
        kind: nextKind,
        runAt: nextKind === "once" ? nextRunAtInput : null,
        frequency: nextFreq,
        intervalValue: nextInterval,
        weekdays: nextWeekdays,
        monthDay: nextMonthDay,
        time: nextTime,
        timeZone: nextTz,
        targetType: nextTargetType,
        targetAgentId: target.targetAgentId,
        targetChatId: target.targetChatId,
        targetTaskId: target.targetTaskId,
        projectId: target.projectId,
        maxRetries: input.maxRetries ?? row.maxRetries,
        nextRunAt: row.status === "active" ? computedNext : null,
        ...(timingChanged ? { pendingTriggerKey: null, deferredUntil: null } : {}),
        version: row.version + 1,
        updatedAt: now,
      })
      .where(and(eq(agentSchedules.id, row.id), eq(agentSchedules.version, row.version)))
      .returning()
      .get();
    if (!updated) throw new HttpError(409, "version_conflict", "Schedule was modified concurrently.");

    collab.logEvent(spaceId, "schedule_updated", {
      agentId: caller.type === "agent" ? caller.agentId : null,
      actorUserId: caller.type === "human" ? caller.userId : null,
      taskId: updated.targetTaskId,
      payload: { scheduleId: updated.id, title: updated.title, version: updated.version, nextRunAt: updated.nextRunAt?.toISOString() ?? null },
      now,
    });
    app.liveEvents?.notifyAgentsChanged(spaceId);
    return toInfo(updated);
  }

  function clearDeferredRuns(scheduleId: string, reason: string, now: Date) {
    db.update(agentScheduleRuns)
      .set({ status: "skipped", finishedAt: now, summary: reason })
      .where(and(eq(agentScheduleRuns.scheduleId, scheduleId), inArray(agentScheduleRuns.status, ["deferred_offline", "deferred_quota"])))
      .run();
  }

  function pause(caller: AgentCaller, spaceId: string, scheduleId: string, now = new Date()): AgentScheduleInfo {
    requireWrite(caller);
    const row = getRow(spaceId, scheduleId);
    requireOwner(caller, row);
    if (row.status === "cancelled") throw new HttpError(409, "schedule_cancelled", "Cancelled schedules cannot be paused.");
    if (row.status === "completed") throw new HttpError(409, "schedule_completed", "Completed schedules cannot be paused.");
    if (row.status === "paused") return toInfo(row);

    const updated = db.transaction(() => {
      clearDeferredRuns(row.id, "Schedule paused before deferred delivery.", now);
      return db
        .update(agentSchedules)
        .set({
          status: "paused",
          pausedAt: now,
          nextRunAt: null,
          pendingTriggerKey: null,
          deferredUntil: null,
          version: row.version + 1,
          updatedAt: now,
        })
        .where(eq(agentSchedules.id, row.id))
        .returning()
        .get();
    });

    collab.logEvent(spaceId, "schedule_paused", {
      agentId: caller.type === "agent" ? caller.agentId : null,
      actorUserId: caller.type === "human" ? caller.userId : null,
      taskId: row.targetTaskId,
      payload: { scheduleId: row.id, title: row.title },
      now,
    });
    app.liveEvents?.notifyAgentsChanged(spaceId);
    return toInfo(updated);
  }

  function resume(caller: AgentCaller, spaceId: string, scheduleId: string, input: AgentScheduleResumeInput = {}, now = new Date()): AgentScheduleInfo {
    requireWrite(caller);
    const row = getRow(spaceId, scheduleId);
    requireOwner(caller, row);
    if (row.status === "cancelled") {
      throw new HttpError(409, "schedule_cancelled", "Cancelled schedules cannot be resumed; create a new schedule instead.");
    }
    if (row.status === "completed") {
      throw new HttpError(409, "schedule_completed", "Completed one-shot schedules cannot be resumed.");
    }
    if (row.status === "active") return toInfo(row);

    // Re-verify target is still valid before reactivating.
    validateTarget(caller, spaceId, {
      targetType: row.targetType,
      targetAgentId: row.targetAgentId,
      targetChatId: row.targetChatId,
      targetTaskId: row.targetTaskId,
      projectId: row.projectId,
    });

    const nextRunAtInput = row.kind === "once" ? (input.runAt ? new Date(input.runAt) : row.runAt) : null;
    if (row.kind === "once" && (!nextRunAtInput || Number.isNaN(nextRunAtInput.getTime()) || nextRunAtInput <= now)) {
      throw new HttpError(400, "invalid_schedule_time", "One-shot schedule requires a future runAt to resume.");
    }
    const nextRunAt = computeNextScheduleRun({ ...timingOf(row), runAt: nextRunAtInput }, now);
    if (!nextRunAt) {
      throw new HttpError(400, "invalid_schedule_time", "Could not compute next run time for this schedule.");
    }

    const updated = db
      .update(agentSchedules)
      .set({
        status: "active",
        runAt: row.kind === "once" ? nextRunAtInput : null,
        nextRunAt,
        pausedAt: null,
        lastError: null,
        consecutiveFailures: 0,
        pendingTriggerKey: null,
        deferredUntil: null,
        version: row.version + 1,
        updatedAt: now,
      })
      .where(eq(agentSchedules.id, row.id))
      .returning()
      .get();

    collab.logEvent(spaceId, "schedule_resumed", {
      agentId: caller.type === "agent" ? caller.agentId : null,
      actorUserId: caller.type === "human" ? caller.userId : null,
      taskId: row.targetTaskId,
      payload: { scheduleId: row.id, title: row.title, nextRunAt: nextRunAt.toISOString() },
      now,
    });
    app.liveEvents?.notifyAgentsChanged(spaceId);
    return toInfo(updated);
  }

  function cancel(caller: AgentCaller, spaceId: string, scheduleId: string, now = new Date()): AgentScheduleInfo {
    requireWrite(caller);
    const row = getRow(spaceId, scheduleId);
    requireOwner(caller, row);
    if (row.status === "cancelled") return toInfo(row);

    const updated = db.transaction(() => {
      clearDeferredRuns(row.id, "Schedule cancelled before deferred delivery.", now);
      return db
        .update(agentSchedules)
        .set({
          status: "cancelled",
          cancelledAt: now,
          nextRunAt: null,
          pendingTriggerKey: null,
          deferredUntil: null,
          version: row.version + 1,
          updatedAt: now,
        })
        .where(eq(agentSchedules.id, row.id))
        .returning()
        .get();
    });

    collab.logEvent(spaceId, "schedule_cancelled", {
      agentId: caller.type === "agent" ? caller.agentId : null,
      actorUserId: caller.type === "human" ? caller.userId : null,
      taskId: row.targetTaskId,
      payload: { scheduleId: row.id, title: row.title },
      now,
    });
    app.liveEvents?.notifyAgentsChanged(spaceId);
    return toInfo(updated);
  }

  /**
   * Deletes a schedule owned by the caller. Related runs are removed by ON DELETE CASCADE.
   * @param caller Authenticated space caller.
   * @param spaceId Space that owns the schedule.
   * @param scheduleId Schedule to delete.
   * @param now Clock used for the activity event.
   */
  function remove(caller: AgentCaller, spaceId: string, scheduleId: string, now = new Date()): { ok: true } {
    requireWrite(caller);
    const row = getRow(spaceId, scheduleId);
    requireOwner(caller, row);
    db.delete(agentSchedules).where(eq(agentSchedules.id, row.id)).run();
    collab.logEvent(spaceId, "schedule_deleted", {
      agentId: caller.type === "agent" ? caller.agentId : null,
      actorUserId: caller.type === "human" ? caller.userId : null,
      taskId: row.targetTaskId,
      payload: { scheduleId: row.id, title: row.title },
      now,
    });
    app.liveEvents?.notifyAgentsChanged(spaceId);
    return { ok: true };
  }

  // --- Execution Engine ---

  type TargetCheck =
    | { kind: "ready"; targetId: string | null; recipientAgentId: string | null; chatId?: string; taskId?: string; pushType: "message_received" | "task_updated" | "task_assigned"; threadId: string; projectId: string | null }
    | { kind: "defer"; status: "deferred_offline" | "deferred_quota"; targetId: string | null; reason: string; until: Date | null }
    | { kind: "skip"; targetId: string | null; reason: string }
    | { kind: "invalid"; targetId: string | null; error: string };

  function checkAgentAvailability(agentId: string, targetId: string | null): { ok: true; agent: typeof agents.$inferSelect } | { ok: false; outcome: TargetCheck } {
    const agent = db.select().from(agents).where(eq(agents.id, agentId)).get();
    if (!agent || agent.revokedAt) {
      return { ok: false, outcome: { kind: "invalid", targetId, error: "Target agent is deleted or revoked." } };
    }
    const ident = agent.identityId ? db.select().from(agentIdentities).where(eq(agentIdentities.id, agent.identityId)).get() : undefined;
    if (ident?.revokedAt) {
      return { ok: false, outcome: { kind: "invalid", targetId, error: "Target agent identity is revoked." } };
    }
    const quota = ident?.quota ?? null;
    if (quotaOut(quota)) {
      const until = quota?.resetsAt && !Number.isNaN(Date.parse(quota.resetsAt)) ? new Date(quota.resetsAt) : null;
      return {
        ok: false,
        outcome: {
          kind: "defer",
          status: "deferred_quota",
          targetId,
          reason: `Target agent "${agent.name}" quota exhausted${until ? ` until ${until.toISOString()}` : ""}.`,
          until,
        },
      };
    }
    // Scheduled wakeups continue existing work, like conversation messages.
    // A low-quota warning still has usable capacity; only hard limits defer delivery.
    if (agent.paused || agent.status === "offline") {
      return {
        ok: false,
        outcome: {
          kind: "defer",
          status: "deferred_offline",
          targetId,
          reason: agent.paused ? `Target agent "${agent.name}" is paused.` : `Target agent "${agent.name}" is offline; waiting for reconnect.`,
          until: null,
        },
      };
    }
    return { ok: true, agent };
  }

  function evaluateTarget(row: ScheduleRow): TargetCheck {
    // Re-check creator user account & space membership at execution time.
    const owner = db.select().from(users).where(eq(users.id, row.ownerUserId)).get();
    if (!owner || owner.disabled || !getWorkspaceRole(db, row.ownerUserId, row.spaceId)) {
      return { kind: "invalid", targetId: row.targetChatId ?? row.targetTaskId ?? row.targetAgentId ?? null, error: "Schedule owner no longer has access to this space." };
    }

    if (row.targetType === "self") {
      if (!row.targetAgentId) {
        return { kind: "ready", targetId: row.ownerUserId, recipientAgentId: null, pushType: "message_received", threadId: `schedule:${row.id}`, projectId: row.projectId ?? null };
      }
      const avail = checkAgentAvailability(row.targetAgentId, row.targetAgentId);
      if (!avail.ok) return avail.outcome;
      if (avail.agent.spaceId !== row.spaceId || avail.agent.ownerUserId !== row.ownerUserId) {
        return { kind: "invalid", targetId: row.targetAgentId, error: "Target agent no longer belongs to schedule owner in this space." };
      }
      return { kind: "ready", targetId: avail.agent.id, recipientAgentId: avail.agent.id, pushType: "message_received", threadId: `schedule:${row.id}`, projectId: row.projectId ?? avail.agent.projectId ?? null };
    }

    if (row.targetType === "chat") {
      if (!row.targetChatId) return { kind: "invalid", targetId: null, error: "Target conversation is missing." };
      const chat = db.select().from(agentChats).where(and(eq(agentChats.id, row.targetChatId), eq(agentChats.spaceId, row.spaceId))).get();
      if (!chat || chat.archivedAt) return { kind: "invalid", targetId: row.targetChatId, error: "Target conversation was deleted or archived." };
      if (chat.ownerUserId !== row.ownerUserId) return { kind: "invalid", targetId: chat.id, error: "Schedule owner no longer owns target conversation." };
      if (chat.projectId) {
        const proj = db.select().from(agentProjects).where(eq(agentProjects.id, chat.projectId)).get();
        if (proj?.archivedAt) return { kind: "invalid", targetId: chat.id, error: "Target conversation's project is archived." };
      }
      if (!chat.agentId) return { kind: "invalid", targetId: chat.id, error: "Target conversation has no assigned agent." };
      const avail = checkAgentAvailability(chat.agentId, chat.id);
      if (!avail.ok) return avail.outcome;

      // Avoid flooding the chat if an earlier wakeup from this same schedule is still unanswered.
      const prefix = scheduleWakePrefix(row.id);
      const lastChatMsgs = db
        .select({ id: agentMessages.id, seq: agentMessages.seq, fromType: agentMessages.fromType, kind: agentMessages.kind })
        .from(agentMessages)
        .where(and(eq(agentMessages.threadId, `chat:${chat.id}`)))
        .orderBy(desc(agentMessages.seq))
        .limit(20)
        .all();
      const settledSeq = lastChatMsgs.find((m) => m.fromType === "agent" && m.kind !== "status_update" && !m.id.startsWith("rcpt-") && !m.id.startsWith(CHAT_WAKEUP_PREFIX))?.seq ?? 0;
      const hasPendingSameSchedule = lastChatMsgs.some((m) => m.seq > settledSeq && m.id.startsWith(prefix));
      if (hasPendingSameSchedule) {
        return { kind: "skip", targetId: chat.id, reason: "Previous scheduled wakeup in this conversation is still pending." };
      }
      return { kind: "ready", targetId: chat.id, recipientAgentId: chat.agentId, chatId: chat.id, pushType: "message_received", threadId: `chat:${chat.id}`, projectId: chat.projectId ?? row.projectId ?? null };
    }

    // targetType === "task"
    if (!row.targetTaskId) return { kind: "invalid", targetId: null, error: "Target task is missing." };
    const task = db.select().from(agentTasks).where(and(eq(agentTasks.id, row.targetTaskId), eq(agentTasks.spaceId, row.spaceId))).get();
    if (!task) return { kind: "invalid", targetId: row.targetTaskId, error: "Target task was deleted." };
    if (task.status === "cancelled" || task.status === "done") {
      return { kind: "invalid", targetId: task.id, error: `Target task is ${task.status}; scheduled wakeup stopped without reopening.` };
    }
    if (task.status === "paused") {
      return { kind: "skip", targetId: task.id, reason: "Target task is paused; skipped without auto-resuming." };
    }
    const recipientId =
      task.status === "in_review"
        ? (task.reviewerAgentId ?? task.assigneeAgentId ?? task.assigneeAgentIds[0] ?? null)
        : (task.assigneeAgentId ?? task.assigneeAgentIds[0] ?? null);
    if (!recipientId) {
      return { kind: "skip", targetId: task.id, reason: "Target task has no assigned agent; skipped wakeup." };
    }
    const avail = checkAgentAvailability(recipientId, task.id);
    if (!avail.ok) return avail.outcome;
    return {
      kind: "ready",
      targetId: task.id,
      recipientAgentId: recipientId,
      taskId: task.id,
      pushType: task.status === "todo" ? "task_assigned" : "task_updated",
      threadId: `task:${task.id}`,
      projectId: task.projectId ?? row.projectId ?? null,
    };
  }

  function advanceAfterSlot(row: ScheduleRow, now: Date): { status: ScheduleRow["status"]; nextRunAt: Date | null } {
    if (row.kind === "once") return { status: "completed", nextRunAt: null };
    const next = computeNextScheduleRun(timingOf(row), now);
    return next ? { status: "active", nextRunAt: next } : { status: "completed", nextRunAt: null };
  }

  function processOne(initial: ScheduleRow, now: Date): { executed: boolean; status?: AgentScheduleRunStatus } {
    // Re-read fresh to guard against concurrent pause/cancel/edit.
    const row = db.select().from(agentSchedules).where(eq(agentSchedules.id, initial.id)).get();
    if (!row || row.status !== "active") return { executed: false };

    const isDeferredRetry = Boolean(row.pendingTriggerKey);
    let triggerKey: string;
    let scheduledFor: Date;

    if (isDeferredRetry) {
      triggerKey = row.pendingTriggerKey!;
      const existingRun = db
        .select()
        .from(agentScheduleRuns)
        .where(and(eq(agentScheduleRuns.scheduleId, row.id), eq(agentScheduleRuns.triggerKey, triggerKey)))
        .get();
      if (!existingRun || (existingRun.status !== "deferred_offline" && existingRun.status !== "deferred_quota")) {
        // Stale pending key: clear it safely.
        db.update(agentSchedules).set({ pendingTriggerKey: null, deferredUntil: null, updatedAt: now }).where(eq(agentSchedules.id, row.id)).run();
        return { executed: false };
      }
      scheduledFor = existingRun.scheduledFor;
    } else {
      if (!row.nextRunAt || row.nextRunAt > now) return { executed: false };
      scheduledFor = row.nextRunAt;
      triggerKey = row.kind === "once" ? `once:${scheduledFor.getTime()}` : `slot:${scheduledFor.getTime()}`;
      // DB-level deduplication: unique index (schedule_id, trigger_key) guarantees a slot never fires twice.
      const existing = db
        .select({ id: agentScheduleRuns.id })
        .from(agentScheduleRuns)
        .where(and(eq(agentScheduleRuns.scheduleId, row.id), eq(agentScheduleRuns.triggerKey, triggerKey)))
        .get();
      if (existing) {
        const adv = advanceAfterSlot(row, now);
        db.update(agentSchedules).set({ status: adv.status, nextRunAt: adv.nextRunAt, updatedAt: now }).where(eq(agentSchedules.id, row.id)).run();
        return { executed: false };
      }
    }

    // Reserve run row (or reuse deferred run row).
    let runRow: RunRow | undefined;
    if (!isDeferredRetry) {
      runRow = db
        .insert(agentScheduleRuns)
        .values({
          id: randomUUID(),
          scheduleId: row.id,
          spaceId: row.spaceId,
          triggerKey,
          scheduledFor,
          startedAt: now,
          status: "running",
          attempts: 1,
          targetType: row.targetType,
          targetId: row.targetChatId ?? row.targetTaskId ?? row.targetAgentId ?? row.ownerUserId,
        })
        .onConflictDoNothing()
        .returning()
        .get();
      if (!runRow) return { executed: false };
    } else {
      runRow = db
        .select()
        .from(agentScheduleRuns)
        .where(and(eq(agentScheduleRuns.scheduleId, row.id), eq(agentScheduleRuns.triggerKey, triggerKey)))
        .get();
      if (!runRow) return { executed: false };
    }

    const check = evaluateTarget(row);

    if (check.kind === "defer") {
      const changed = runRow.status !== check.status || runRow.error !== check.reason;
      db.update(agentScheduleRuns)
        .set({
          status: check.status,
          targetId: check.targetId,
          attempts: isDeferredRetry ? runRow.attempts + (changed ? 1 : 0) : 1,
          summary: check.reason,
          error: check.reason,
        })
        .where(eq(agentScheduleRuns.id, runRow.id))
        .run();
      const nextForRecurring = row.kind === "recurring" && row.nextRunAt && row.nextRunAt <= now ? computeNextScheduleRun(timingOf(row), now) : row.nextRunAt;
      db.update(agentSchedules)
        .set({
          pendingTriggerKey: triggerKey,
          deferredUntil: check.until,
          lastRunStatus: check.status,
          lastError: check.reason,
          ...(row.kind === "recurring" ? { nextRunAt: nextForRecurring } : {}),
          updatedAt: now,
        })
        .where(eq(agentSchedules.id, row.id))
        .run();
      if (changed) {
        collab.logEvent(row.spaceId, "schedule_deferred", {
          agentId: row.targetAgentId,
          actorUserId: row.ownerUserId,
          taskId: row.targetTaskId,
          payload: { scheduleId: row.id, title: row.title, status: check.status, reason: check.reason, until: check.until?.toISOString() ?? null },
          now,
        });
        app.liveEvents?.notifyAgentsChanged(row.spaceId);
      }
      return { executed: true, status: check.status };
    }

    if (check.kind === "skip") {
      db.update(agentScheduleRuns)
        .set({ status: "skipped", targetId: check.targetId, finishedAt: now, summary: check.reason, error: null })
        .where(eq(agentScheduleRuns.id, runRow.id))
        .run();
      const adv = row.kind === "once" ? { status: "failed" as const, nextRunAt: null } : advanceAfterSlot(row, now);
      db.update(agentSchedules)
        .set({
          status: adv.status,
          nextRunAt: adv.nextRunAt,
          lastRunAt: now,
          lastRunStatus: "skipped",
          lastError: check.reason,
          pendingTriggerKey: null,
          deferredUntil: null,
          updatedAt: now,
        })
        .where(eq(agentSchedules.id, row.id))
        .run();
      app.liveEvents?.notifyAgentsChanged(row.spaceId);
      return { executed: true, status: "skipped" };
    }

    if (check.kind === "invalid") {
      db.update(agentScheduleRuns)
        .set({ status: "failed", targetId: check.targetId, finishedAt: now, error: check.error, summary: check.error })
        .where(eq(agentScheduleRuns.id, runRow.id))
        .run();
      db.update(agentSchedules)
        .set({
          status: "failed",
          nextRunAt: null,
          lastRunAt: now,
          lastRunStatus: "failed",
          lastError: check.error,
          consecutiveFailures: row.consecutiveFailures + 1,
          pendingTriggerKey: null,
          deferredUntil: null,
          updatedAt: now,
        })
        .where(eq(agentSchedules.id, row.id))
        .run();
      collab.logEvent(row.spaceId, "schedule_failed", {
        agentId: row.targetAgentId,
        actorUserId: row.ownerUserId,
        taskId: row.targetTaskId,
        payload: { scheduleId: row.id, title: row.title, error: check.error },
        now,
      });
      app.liveEvents?.notifyAgentsChanged(row.spaceId);
      return { executed: true, status: "failed" };
    }

    // Ready to deliver!
    try {
      const wakeId = scheduleWakeMessageId(row.id, triggerKey);
      const body = formatWakeupBody(row, scheduledFor);
      let deliveryId: string | null = null;
      if (row.targetType === "self" && !check.recipientAgentId) {
        // Human self-reminder wakeup: recorded as schedule_triggered event + live UI refresh.
        deliveryId = wakeId;
      } else {
        const delivered = collab.pushWakeupMessage(row.spaceId, {
          id: wakeId,
          threadId: check.threadId,
          taskId: check.taskId ?? null,
          projectId: check.projectId,
          toAgentId: check.recipientAgentId,
          body,
          pushType: check.pushType,
          now,
        });
        deliveryId = delivered?.id ?? wakeId;
      }

      const adv = advanceAfterSlot(row, now);
      db.update(agentScheduleRuns)
        .set({
          status: "succeeded",
          targetId: check.targetId,
          deliveryId,
          finishedAt: now,
          attempts: isDeferredRetry ? runRow.attempts + 1 : 1,
          summary: `Delivered scheduled wakeup (${row.targetType})`,
          error: null,
        })
        .where(eq(agentScheduleRuns.id, runRow.id))
        .run();
      db.update(agentSchedules)
        .set({
          status: adv.status,
          nextRunAt: adv.nextRunAt,
          lastRunAt: now,
          lastRunStatus: "succeeded",
          lastError: null,
          runCount: row.runCount + 1,
          consecutiveFailures: 0,
          pendingTriggerKey: null,
          deferredUntil: null,
          updatedAt: now,
        })
        .where(eq(agentSchedules.id, row.id))
        .run();
      collab.logEvent(row.spaceId, "schedule_triggered", {
        agentId: check.recipientAgentId,
        actorUserId: row.ownerUserId,
        taskId: check.taskId ?? null,
        payload: { scheduleId: row.id, title: row.title, targetType: row.targetType, targetId: check.targetId, deliveryId, nextRunAt: adv.nextRunAt?.toISOString() ?? null },
        now,
      });
      app.liveEvents?.notifyAgentsChanged(row.spaceId);
      return { executed: true, status: "succeeded" };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const nextFails = row.consecutiveFailures + 1;
      const exhausted = nextFails >= row.maxRetries || row.kind === "once";
      const adv = exhausted ? { status: "failed" as const, nextRunAt: null } : advanceAfterSlot(row, now);
      db.update(agentScheduleRuns)
        .set({ status: "failed", targetId: check.targetId, finishedAt: now, error: message, summary: message })
        .where(eq(agentScheduleRuns.id, runRow.id))
        .run();
      db.update(agentSchedules)
        .set({
          status: adv.status,
          nextRunAt: adv.nextRunAt,
          lastRunAt: now,
          lastRunStatus: "failed",
          lastError: message,
          consecutiveFailures: nextFails,
          pendingTriggerKey: null,
          deferredUntil: null,
          updatedAt: now,
        })
        .where(eq(agentSchedules.id, row.id))
        .run();
      collab.logEvent(row.spaceId, "schedule_failed", {
        agentId: check.recipientAgentId,
        actorUserId: row.ownerUserId,
        taskId: check.taskId ?? null,
        payload: { scheduleId: row.id, title: row.title, error: message, consecutiveFailures: nextFails },
        now,
      });
      app.liveEvents?.notifyAgentsChanged(row.spaceId);
      return { executed: true, status: "failed" };
    }
  }

  /** Sweeps due & deferred active schedules once; safe against re-entrancy and duplicate runs. */
  function tick(now = new Date()): { processed: number; succeeded: number; deferred: number; failed: number; skipped: number } {
    if (ticking) return { processed: 0, succeeded: 0, deferred: 0, failed: 0, skipped: 0 };
    ticking = true;
    const stats = { processed: 0, succeeded: 0, deferred: 0, failed: 0, skipped: 0 };
    try {
      const due = db
        .select()
        .from(agentSchedules)
        .where(
          and(
            eq(agentSchedules.status, "active"),
            or(and(isNotNull(agentSchedules.nextRunAt), lte(agentSchedules.nextRunAt, now)), isNotNull(agentSchedules.pendingTriggerKey)),
          ),
        )
        .orderBy(asc(agentSchedules.nextRunAt), asc(agentSchedules.createdAt))
        .all();
      for (const row of due) {
        const res = processOne(row, now);
        if (!res.executed) continue;
        stats.processed++;
        if (res.status === "succeeded") stats.succeeded++;
        else if (res.status === "deferred_offline" || res.status === "deferred_quota") stats.deferred++;
        else if (res.status === "skipped") stats.skipped++;
        else if (res.status === "failed") stats.failed++;
      }
      return stats;
    } finally {
      ticking = false;
    }
  }

  /** Reconciles interrupted in-flight runs after a server restart, then sweeps due active schedules once. */
  function recoverOnStartup(now = new Date()) {
    db.update(agentScheduleRuns)
      .set({ status: "failed", finishedAt: now, error: "Interrupted by server restart.", summary: "Interrupted by server restart." })
      .where(eq(agentScheduleRuns.status, "running"))
      .run();
    return tick(now);
  }

  /** Called when an agent reconnects or its quota recovers so deferred schedules deliver promptly. */
  function onAgentAvailable(agentId: string, now = new Date()): void {
    const hasDeferred = db
      .select({ id: agentSchedules.id })
      .from(agentSchedules)
      .where(and(eq(agentSchedules.status, "active"), isNotNull(agentSchedules.pendingTriggerKey)))
      .all();
    if (!hasDeferred.length) return;
    // Check if any active schedule is waiting (tick itself safely checks availability).
    void agentId;
    try {
      tick(now);
    } catch (err) {
      app.log.warn({ err }, "Schedule recovery tick on agent availability failed");
    }
  }

  function start() {
    if (timer) return;
    try {
      recoverOnStartup();
    } catch (err) {
      app.log.warn({ err }, "Initial schedule recovery tick failed");
    }
    timer = setInterval(() => {
      try {
        tick();
      } catch (err) {
        app.log.warn({ err }, "Agent schedule tick failed");
      }
    }, 15_000);
    timer.unref();
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  return {
    create,
    list,
    get,
    listRuns,
    update,
    pause,
    resume,
    cancel,
    remove,
    tick,
    recoverOnStartup,
    onAgentAvailable,
    start,
    stop,
  };
}

export type AgentSchedules = ReturnType<typeof createAgentSchedules>;
