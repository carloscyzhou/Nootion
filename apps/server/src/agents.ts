import { randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";
import { and, asc, desc, eq, gt, inArray, isNull } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import {
  AGENT_SECURITY_BOUNDARY,
  AGENT_TOKEN_PREFIX,
  atLeast,
  WORKSPACE_ROLE_TO_PAGE_ROLE,
  type AgentBudget,
  type AgentContextPack,
  type AgentEventInfo,
  type AgentEventType,
  type AgentHeartbeatInput,
  type AgentInfo,
  type AgentKind,
  type AgentMessageInfo,
  type AgentRegisterInput,
  type AgentRole,
  type AgentStatus,
  type AgentStreamPushEvent,
  type AgentTaskInfo,
  type AgentTaskStatus,
  type AgentWhoamiResponse,
  type CreateAgentTokenInput,
  type MessageSendInput,
  type SpaceAgentSettings,
  type SpaceAgentSettingsInput,
  type TaskAcceptHandoffInput,
  type TaskBlockInput,
  type TaskClaimInput,
  type TaskCreateInput,
  type TaskHandoffInput,
  type TaskProposeInput,
  type TaskReviewInput,
  type TaskSubmitInput,
  type TaskUnblockInput,
  type TaskUpdateByHumanInput,
  type TaskUpdateProgressInput,
  type UpdateAgentByHumanInput,
  type WorkspaceRole,
} from "@nootion/shared";
import { hashToken, newToken } from "./auth/tokens.js";
import type { ProseMirrorNode } from "./collab.js";
import {
  agentEvents,
  agentIdempotencyKeys,
  agentMessages,
  agents,
  agentTasks,
  comments,
  commentThreads,
  pages,
  spaceAgentSettings,
  users,
} from "./db/schema.js";
import { HttpError, notFound } from "./http.js";
import { toMarkdown } from "./markdown.js";
import { getWorkspaceRole } from "./permissions.js";

export type AgentCaller =
  | {
      type: "agent";
      agentId: string;
      userId: string;
      spaceId: string;
      role: AgentRole;
      name: string;
    }
  | {
      type: "human";
      userId: string;
      userName: string;
      spaceRole: WorkspaceRole;
    };

const ROLE_RANK: Record<AgentRole, number> = {
  worker: 1,
  reviewer: 2,
  lead: 3,
};

interface StreamSubscriber {
  spaceId: string;
  agentId: string | null;
  send: (event: AgentStreamPushEvent) => void;
  close: () => void;
}

/** Formats a UTC Date as YYYY-MM-DD in Asia/Shanghai (§7.12) for daily budget resets. */
export function shanghaiDay(now = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

function parseCursorSeq(cursor?: string | null): number | null {
  if (!cursor) return null;
  const trimmed = cursor.trim();
  if (/^seq:\d+$/i.test(trimmed)) return Number(trimmed.slice(4));
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  return null;
}

export function createAgentCollaboration(app: FastifyInstance) {
  const { db } = app;
  const subscribers = new Set<StreamSubscriber>();
  const actionWindows = new Map<string, number[]>();
  const pushBuffer: AgentStreamPushEvent[] = [];
  let pushSeqCounter = 0;
  let watchdogTimer: NodeJS.Timeout | null = null;

  function nextPushSeq(): number {
    const maxMsgSeq =
      (db.$client.prepare("SELECT COALESCE(MAX(seq), 0) AS m FROM agent_messages").get() as { m: number } | undefined)?.m ?? 0;
    pushSeqCounter = Math.max(pushSeqCounter + 1, maxMsgSeq);
    return pushSeqCounter;
  }

  function notifySpaceUi(spaceId: string) {
    app.liveEvents?.notifyAgentsChanged(spaceId);
  }

  function emitPush(
    event: Omit<AgentStreamPushEvent, "seq" | "cursor" | "createdAt"> & { seq?: number; createdAt?: string },
  ): AgentStreamPushEvent {
    const seq = event.seq ?? nextPushSeq();
    const full: AgentStreamPushEvent = {
      ...event,
      seq,
      cursor: `seq:${seq}`,
      createdAt: event.createdAt ?? new Date().toISOString(),
    };
    pushBuffer.push(full);
    if (pushBuffer.length > 2000) pushBuffer.splice(0, pushBuffer.length - 2000);
    for (const sub of subscribers) {
      if (sub.spaceId !== full.spaceId) continue;
      if (full.targetAgentId && sub.agentId && sub.agentId !== full.targetAgentId) {
        // Leads also receive review requests and alerts in their space.
        const subAgent = db.select({ role: agents.role }).from(agents).where(eq(agents.id, sub.agentId)).get();
        if (subAgent?.role !== "lead" || (full.type !== "system_alert" && full.type !== "task_review_requested")) {
          continue;
        }
      }
      try {
        sub.send(full);
      } catch {
        // Disconnected socket; cleaned up on close.
      }
    }
    notifySpaceUi(full.spaceId);
    return full;
  }

  function getSettings(spaceId: string): SpaceAgentSettings {
    const read = () => db.select().from(spaceAgentSettings).where(eq(spaceAgentSettings.spaceId, spaceId)).get();
    let row = read();
    if (!row) {
      // The space's first use: its settings are written down, with the defaults of the table.
      db.insert(spaceAgentSettings).values({ spaceId, updatedAt: new Date() }).onConflictDoNothing().run();
      row = read()!;
    }
    return {
      spaceId: row.spaceId,
      maxConcurrentTasksPerAgent: row.maxConcurrentTasksPerAgent,
      maxThreadRounds: row.maxThreadRounds,
      maxTaskMessages: row.maxTaskMessages,
      defaultDailyTokenBudget: row.defaultDailyTokenBudget,
      defaultDailyCostCentsBudget: row.defaultDailyCostCentsBudget,
      defaultTaskTokenBudget: row.defaultTaskTokenBudget,
      allowWorkerSubtasks: row.allowWorkerSubtasks,
      heartbeatTimeoutSec: row.heartbeatTimeoutSec,
      questionTimeoutSec: row.questionTimeoutSec,
      rateLimitPerMinute: row.rateLimitPerMinute,
      rules: row.rules,
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  function logEvent(
    spaceId: string,
    eventType: AgentEventType,
    opts: {
      agentId?: string | null;
      actorUserId?: string | null;
      taskId?: string | null;
      payload?: Record<string, unknown>;
      now?: Date;
    } = {},
  ) {
    db.insert(agentEvents)
      .values({
        id: randomUUID(),
        spaceId,
        agentId: opts.agentId ?? null,
        actorUserId: opts.actorUserId ?? null,
        taskId: opts.taskId ?? null,
        eventType,
        payload: opts.payload ?? {},
        createdAt: opts.now ?? new Date(),
      })
      .run();
    notifySpaceUi(spaceId);
  }

  function withIdempotency<T>(
    spaceId: string,
    caller: AgentCaller,
    toolName: string,
    idempotencyKey: string | undefined,
    fn: () => T,
  ): T {
    if (!idempotencyKey) return fn();
    const actorKey = caller.type === "agent" ? `agent:${caller.agentId}` : `user:${caller.userId}`;
    const existing = db
      .select()
      .from(agentIdempotencyKeys)
      .where(
        and(
          eq(agentIdempotencyKeys.spaceId, spaceId),
          eq(agentIdempotencyKeys.actorKey, actorKey),
          eq(agentIdempotencyKeys.toolName, toolName),
          eq(agentIdempotencyKeys.idempotencyKey, idempotencyKey),
        ),
      )
      .get();
    if (existing) return existing.responseJson as T;
    const result = fn();
    db.insert(agentIdempotencyKeys)
      .values({
        spaceId,
        actorKey,
        toolName,
        idempotencyKey,
        responseJson: result as unknown,
      })
      .onConflictDoNothing()
      .run();
    return result;
  }

  function normalizeBudget(budget: AgentBudget, now = new Date()): { budget: AgentBudget; changed: boolean } {
    const today = shanghaiDay(now);
    if (budget.usageResetDay === today) return { budget, changed: false };
    return {
      budget: {
        ...budget,
        tokensUsedToday: 0,
        costCentsUsedToday: 0,
        usageResetDay: today,
      },
      changed: true,
    };
  }

  function toAgentInfo(row: typeof agents.$inferSelect, taskTitles?: Map<string, string>, now = new Date()): AgentInfo {
    const { budget } = normalizeBudget(row.budget, now);
    const title =
      row.currentTaskId && taskTitles
        ? (taskTitles.get(row.currentTaskId) ?? null)
        : row.currentTaskId
          ? (db.select({ title: agentTasks.title }).from(agentTasks).where(eq(agentTasks.id, row.currentTaskId)).get()?.title ?? null)
          : null;
    return {
      id: row.id,
      spaceId: row.spaceId,
      name: row.name,
      kind: row.kind,
      role: row.role,
      capabilities: row.capabilities,
      memoryScope: row.memoryScope,
      status: row.status,
      paused: row.paused,
      pausedReason: row.pausedReason ?? null,
      lastHeartbeatAt: row.lastHeartbeatAt?.toISOString() ?? null,
      currentTaskId: row.currentTaskId,
      currentTaskTitle: title,
      tokenPrefix: row.tokenPrefix,
      revokedAt: row.revokedAt?.toISOString() ?? null,
      budget,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  function nameMaps(spaceId: string) {
    const agentNames = new Map(
      db
        .select({ id: agents.id, name: agents.name })
        .from(agents)
        .where(eq(agents.spaceId, spaceId))
        .all()
        .map((a) => [a.id, a.name]),
    );
    const userNames = new Map(
      db
        .select({ id: users.id, name: users.name })
        .from(users)
        .all()
        .map((u) => [u.id, u.name]),
    );
    return { agentNames, userNames };
  }

  function toTaskInfo(
    row: typeof agentTasks.$inferSelect,
    names?: { agentNames: Map<string, string>; userNames: Map<string, string> },
    msgCounts?: Map<string, number>,
  ): AgentTaskInfo {
    const { agentNames, userNames } = names ?? nameMaps(row.spaceId);
    const count =
      msgCounts !== undefined
        ? (msgCounts.get(row.id) ?? 0)
        : ((db.$client.prepare("SELECT COUNT(*) AS c FROM agent_messages WHERE task_id = ?").get(row.id) as { c: number } | undefined)?.c ??
          0);
    return {
      id: row.id,
      spaceId: row.spaceId,
      title: row.title,
      description: row.description,
      status: row.status,
      assigneeAgentId: row.assigneeAgentId,
      assigneeName: row.assigneeAgentId ? (agentNames.get(row.assigneeAgentId) ?? null) : null,
      reviewerAgentId: row.reviewerAgentId,
      reviewerName: row.reviewerAgentId ? (agentNames.get(row.reviewerAgentId) ?? null) : null,
      lastSubmittedByAgentId: row.lastSubmittedByAgentId,
      pendingHandoffToAgentId: row.pendingHandoffToAgentId,
      pendingHandoffToName: row.pendingHandoffToAgentId ? (agentNames.get(row.pendingHandoffToAgentId) ?? null) : null,
      createdByType: row.createdByType,
      createdById: row.createdById,
      createdByName: row.createdByType === "agent" ? (agentNames.get(row.createdById) ?? null) : (userNames.get(row.createdById) ?? null),
      parentTaskId: row.parentTaskId,
      relatedPageIds: row.relatedPageIds,
      requiredCapabilities: row.requiredCapabilities,
      acceptanceCriteria: row.acceptanceCriteria,
      dependsOn: row.dependsOn,
      branch: row.branch,
      worktree: row.worktree,
      prUrl: row.prUrl,
      testResult: row.testResult,
      resultSummary: row.resultSummary,
      progressNote: row.progressNote,
      progressPercent: row.progressPercent,
      blockedReason: row.blockedReason,
      handoffNote: row.handoffNote,
      priority: row.priority,
      deadline: row.deadline?.toISOString() ?? null,
      attemptCount: row.attemptCount,
      maxAttempts: row.maxAttempts,
      tokensUsed: row.tokensUsed,
      costCentsUsed: row.costCentsUsed,
      tokenBudget: row.tokenBudget,
      messageCount: count,
      version: row.version,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      claimedAt: row.claimedAt?.toISOString() ?? null,
      finishedAt: row.finishedAt?.toISOString() ?? null,
    };
  }

  function toMessageInfo(
    row: typeof agentMessages.$inferSelect,
    names?: { agentNames: Map<string, string>; userNames: Map<string, string> },
  ): AgentMessageInfo {
    const { agentNames, userNames } = names ?? nameMaps(row.spaceId);
    const senderName =
      row.fromType === "system"
        ? "System"
        : row.fromType === "agent"
          ? (row.fromAgentId ? (agentNames.get(row.fromAgentId) ?? "Agent") : "Agent")
          : (row.fromUserId ? (userNames.get(row.fromUserId) ?? "Human") : "Human");
    return {
      id: row.id,
      seq: row.seq,
      cursor: `seq:${row.seq}`,
      spaceId: row.spaceId,
      taskId: row.taskId,
      threadId: row.threadId,
      fromType: row.fromType,
      fromAgentId: row.fromAgentId,
      fromUserId: row.fromUserId,
      senderName,
      toAgentId: row.toAgentId,
      recipientName: row.toAgentId ? (agentNames.get(row.toAgentId) ?? null) : null,
      kind: row.kind,
      body: row.body,
      attachmentUrl: row.attachmentUrl,
      replyToId: row.replyToId,
      mentions: row.mentions,
      round: row.round,
      pageId: row.pageId,
      commentThreadId: row.commentThreadId,
      answeredAt: row.answeredAt?.toISOString() ?? null,
      readBy: row.readBy,
      createdAt: row.createdAt.toISOString(),
    };
  }

  function insertSystemMessage(
    spaceId: string,
    opts: {
      taskId?: string | null;
      toAgentId?: string | null;
      body: string;
      mentions?: string[];
      now?: Date;
    },
  ): AgentMessageInfo {
    const now = opts.now ?? new Date();
    const id = randomUUID();
    const seq =
      ((db.$client.prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS s FROM agent_messages").get() as { s: number } | undefined)?.s ?? 1);
    const row = db
      .insert(agentMessages)
      .values({
        id,
        seq,
        spaceId,
        taskId: opts.taskId ?? null,
        threadId: opts.taskId ? `task:${opts.taskId}` : id,
        fromType: "system",
        toAgentId: opts.toAgentId ?? null,
        kind: "system",
        body: opts.body,
        mentions: opts.mentions ?? [],
        round: 1,
        readBy: [],
        createdAt: now,
      })
      .returning()
      .get();
    return toMessageInfo(row);
  }

  /**
   * Checks that an agent is active, not paused, within its rate limit, and resets its daily usage if needed.
   * Trips the circuit breaker automatically on abnormal burst traffic (§6, §7.4).
   */
  function guardAgentAction(agentId: string, opts: { countRate?: boolean; now?: Date } = {}): typeof agents.$inferSelect {
    const now = opts.now ?? new Date();
    const agent = db.select().from(agents).where(eq(agents.id, agentId)).get();
    if (!agent || agent.revokedAt) throw new HttpError(401, "bad_token", "Agent token is unknown or revoked.");

    const normalized = normalizeBudget(agent.budget, now);
    if (normalized.changed) {
      db.update(agents).set({ budget: normalized.budget, updatedAt: now }).where(eq(agents.id, agent.id)).run();
      agent.budget = normalized.budget;
    }

    if (agent.paused) {
      throw new HttpError(
        403,
        "agent_paused",
        `Agent "${agent.name}" is paused (${agent.pausedReason ?? "manual"}). A human must resume it in Nootion.`,
      );
    }

    if (opts.countRate !== false) {
      const settings = getSettings(agent.spaceId);
      const nowMs = now.getTime();
      const recent = (actionWindows.get(agent.id) ?? []).filter((ts) => nowMs - ts < 60_000);
      if (recent.length >= settings.rateLimitPerMinute) {
        actionWindows.set(agent.id, recent);
        db.update(agents)
          .set({ paused: true, pausedReason: "circuit_breaker", status: "offline", updatedAt: now })
          .where(eq(agents.id, agent.id))
          .run();
        logEvent(agent.spaceId, "circuit_breaker", {
          agentId: agent.id,
          payload: { rateLimitPerMinute: settings.rateLimitPerMinute, actionsInLastMinute: recent.length },
          now,
        });
        const sysMsg = insertSystemMessage(agent.spaceId, {
          taskId: agent.currentTaskId,
          body: `⚠️ Circuit breaker tripped for agent **${agent.name}** (> ${settings.rateLimitPerMinute} actions/min). Agent paused awaiting human review.`,
          now,
        });
        emitPush({
          seq: sysMsg.seq,
          type: "system_alert",
          spaceId: agent.spaceId,
          taskId: agent.currentTaskId,
          targetAgentId: null,
          summary: sysMsg.body,
          message: sysMsg,
        });
        throw new HttpError(
          429,
          "circuit_breaker",
          `Rate limit exceeded (${settings.rateLimitPerMinute}/min): circuit breaker tripped and agent paused.`,
        );
      }
      recent.push(nowMs);
      actionWindows.set(agent.id, recent);
    }

    return agent;
  }

  /** Records token & cost deltas and enforces per-agent daily budgets and per-task token budgets (§7.9, §9.5). */
  function recordUsage(
    agentId: string,
    taskId: string | null,
    tokensDelta = 0,
    costCentsDelta = 0,
    now = new Date(),
  ): { budgetExceeded: boolean; reason?: string } {
    if (tokensDelta <= 0 && costCentsDelta <= 0) return { budgetExceeded: false };
    const agent = db.select().from(agents).where(eq(agents.id, agentId)).get();
    if (!agent) return { budgetExceeded: false };
    const settings = getSettings(agent.spaceId);
    const { budget } = normalizeBudget(agent.budget, now);
    const nextBudget: AgentBudget = {
      ...budget,
      tokensUsedToday: budget.tokensUsedToday + Math.max(0, tokensDelta),
      costCentsUsedToday: budget.costCentsUsedToday + Math.max(0, costCentsDelta),
    };
    db.update(agents).set({ budget: nextBudget, updatedAt: now }).where(eq(agents.id, agent.id)).run();

    let taskRow: typeof agentTasks.$inferSelect | undefined;
    if (taskId) {
      taskRow = db.select().from(agentTasks).where(and(eq(agentTasks.id, taskId), eq(agentTasks.spaceId, agent.spaceId))).get();
      if (taskRow) {
        const nextTokens = taskRow.tokensUsed + Math.max(0, tokensDelta);
        const nextCost = taskRow.costCentsUsed + Math.max(0, costCentsDelta);
        db.update(agentTasks)
          .set({ tokensUsed: nextTokens, costCentsUsed: nextCost, updatedAt: now })
          .where(eq(agentTasks.id, taskRow.id))
          .run();
        taskRow = { ...taskRow, tokensUsed: nextTokens, costCentsUsed: nextCost };
      }
    }

    const dailyTokenCap = nextBudget.dailyTokenLimit ?? settings.defaultDailyTokenBudget;
    const dailyCostCap = nextBudget.dailyCostCentsLimit ?? settings.defaultDailyCostCentsBudget;
    if (nextBudget.tokensUsedToday > dailyTokenCap || nextBudget.costCentsUsedToday > dailyCostCap) {
      const reason =
        nextBudget.tokensUsedToday > dailyTokenCap
          ? `Daily token budget exceeded (${nextBudget.tokensUsedToday} > ${dailyTokenCap})`
          : `Daily cost budget exceeded (${nextBudget.costCentsUsedToday}c > ${dailyCostCap}c)`;
      db.update(agents)
        .set({ paused: true, pausedReason: "budget_exceeded", currentTaskId: null, status: "offline", updatedAt: now })
        .where(eq(agents.id, agent.id))
        .run();
      const activeTasks = db
        .select()
        .from(agentTasks)
        .where(and(eq(agentTasks.assigneeAgentId, agent.id), inArray(agentTasks.status, ["claimed", "in_progress"])))
        .all();
      for (const t of activeTasks) {
        db.update(agentTasks)
          .set({ status: "blocked", blockedReason: reason, updatedAt: now, version: t.version + 1 })
          .where(eq(agentTasks.id, t.id))
          .run();
      }
      logEvent(agent.spaceId, "budget_exceeded", {
        agentId: agent.id,
        taskId,
        payload: { scope: "agent_daily", reason, budget: nextBudget },
        now,
      });
      const sysMsg = insertSystemMessage(agent.spaceId, {
        taskId,
        body: `🛑 Budget limit reached for **${agent.name}**: ${reason}. Agent paused and active tasks moved to blocked.`,
        now,
      });
      emitPush({
        seq: sysMsg.seq,
        type: "system_alert",
        spaceId: agent.spaceId,
        taskId,
        targetAgentId: null,
        summary: sysMsg.body,
        message: sysMsg,
      });
      return { budgetExceeded: true, reason };
    }

    if (taskRow && ["claimed", "in_progress"].includes(taskRow.status)) {
      const taskCap = taskRow.tokenBudget ?? nextBudget.taskTokenLimit ?? settings.defaultTaskTokenBudget;
      if (taskRow.tokensUsed > taskCap) {
        const reason = `Task token budget exceeded (${taskRow.tokensUsed} > ${taskCap})`;
        db.update(agentTasks)
          .set({ status: "blocked", blockedReason: reason, updatedAt: now, version: taskRow.version + 1 })
          .where(eq(agentTasks.id, taskRow.id))
          .run();
        if (agent.currentTaskId === taskRow.id) {
          db.update(agents).set({ currentTaskId: null, status: "online", updatedAt: now }).where(eq(agents.id, agent.id)).run();
        }
        logEvent(agent.spaceId, "budget_exceeded", {
          agentId: agent.id,
          taskId: taskRow.id,
          payload: { scope: "task", reason, tokensUsed: taskRow.tokensUsed, taskCap },
          now,
        });
        const sysMsg = insertSystemMessage(agent.spaceId, {
          taskId: taskRow.id,
          body: `🛑 Task **${taskRow.title}** exceeded its token budget (${taskRow.tokensUsed} > ${taskCap}) and was moved to blocked.`,
          now,
        });
        emitPush({
          seq: sysMsg.seq,
          type: "system_alert",
          spaceId: agent.spaceId,
          taskId: taskRow.id,
          targetAgentId: null,
          summary: sysMsg.body,
          message: sysMsg,
        });
        return { budgetExceeded: true, reason };
      }
    }

    return { budgetExceeded: false };
  }

  function postMilestoneToPageComment(
    spaceId: string,
    pageId: string,
    authorUserId: string,
    heading: string,
    details: string,
  ) {
    const page = db.select().from(pages).where(and(eq(pages.id, pageId), eq(pages.workspaceId, spaceId), isNull(pages.deletedAt))).get();
    if (!page || page.kind === "database") return;
    const threadId = randomUUID();
    const commentId = randomUUID();
    const body = `${heading}\n${details}`.trim().slice(0, 9500);
    db.insert(commentThreads).values({ id: threadId, pageId: page.id, anchorStart: null, anchorEnd: null, quote: "" }).run();
    db.insert(comments).values({ id: commentId, threadId, authorId: authorUserId, body }).run();
  }

  function parseMentionsFromBody(spaceId: string, body: string, explicit: string[] = []): string[] {
    const found = new Set<string>(explicit);
    const spaceAgents = db
      .select({ id: agents.id, name: agents.name })
      .from(agents)
      .where(and(eq(agents.spaceId, spaceId), isNull(agents.revokedAt)))
      .all();
    for (const m of body.matchAll(/<@([A-Za-z0-9-]{1,64})>/g)) {
      const id = m[1]!;
      if (spaceAgents.some((a) => a.id === id)) found.add(id);
    }
    for (const a of spaceAgents) {
      const escaped = a.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const re = new RegExp(`(?:^|[^\\w-])@${escaped}(?=$|[^\\w-])`, "i");
      if (re.test(body)) found.add(a.id);
    }
    return [...found];
  }

  function unreadCountForAgent(spaceId: string, agentId: string): number {
    const rows = db
      .select({
        id: agentMessages.id,
        fromAgentId: agentMessages.fromAgentId,
        toAgentId: agentMessages.toAgentId,
        mentions: agentMessages.mentions,
        readBy: agentMessages.readBy,
      })
      .from(agentMessages)
      .where(eq(agentMessages.spaceId, spaceId))
      .orderBy(desc(agentMessages.seq))
      .limit(200)
      .all();
    let unread = 0;
    for (const r of rows) {
      if (r.fromAgentId === agentId) continue;
      if (r.readBy.includes(agentId)) continue;
      if (r.toAgentId === null || r.toAgentId === agentId || r.mentions.includes(agentId)) unread++;
    }
    return unread;
  }

  // --- Human Management Operations ---

  function createAgentToken(spaceId: string, ownerUserId: string, input: CreateAgentTokenInput, now = new Date()) {
    const settings = getSettings(spaceId);
    const plainToken = AGENT_TOKEN_PREFIX + newToken();
    const id = randomUUID();
    const budget: AgentBudget = {
      dailyTokenLimit: input.dailyTokenLimit ?? settings.defaultDailyTokenBudget,
      dailyCostCentsLimit: input.dailyCostCentsLimit ?? settings.defaultDailyCostCentsBudget,
      taskTokenLimit: input.taskTokenLimit ?? settings.defaultTaskTokenBudget,
      tokensUsedToday: 0,
      costCentsUsedToday: 0,
      usageResetDay: shanghaiDay(now),
    };
    const row = db
      .insert(agents)
      .values({
        id,
        spaceId,
        ownerUserId,
        name: input.name,
        kind: input.kind,
        role: input.role,
        capabilities: [...new Set(input.capabilities)],
        memoryScope: input.memoryScope ?? input.role,
        status: "offline",
        paused: false,
        pausedReason: null,
        tokenHash: hashToken(plainToken),
        tokenPrefix: plainToken.slice(0, AGENT_TOKEN_PREFIX.length + 6),
        budget,
        createdAt: now,
        updatedAt: now,
      })
      .returning()
      .get();
    logEvent(spaceId, "token_created", {
      agentId: row.id,
      actorUserId: ownerUserId,
      payload: { name: row.name, kind: row.kind, role: row.role, capabilities: row.capabilities },
      now,
    });
    return { token: plainToken, agent: toAgentInfo(row, undefined, now) };
  }

  /** A name no other active agent of the space has: "codex-laptop", then "codex-laptop-2"… */
  function freeAgentName(spaceId: string, wanted: string): string {
    const taken = new Set(
      db
        .select({ name: agents.name })
        .from(agents)
        .where(and(eq(agents.spaceId, spaceId), isNull(agents.revokedAt)))
        .all()
        .map((a) => a.name.toLowerCase()),
    );
    let name = wanted;
    for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${wanted}-${n}`;
    return name;
  }

  /**
   * Gives a CLI of someone's computer its identity in a space. Connected again from the same computer (it shows the
   * token it had), it keeps its identity, role and history: only the token is replaced.
   */
  function connectAgent(
    spaceId: string,
    ownerUserId: string,
    input: { kind: AgentKind; name: string; previousTokens: string[] },
    now = new Date(),
  ): { token: string; agent: AgentInfo } {
    const previous = input.previousTokens.length
      ? db
          .select()
          .from(agents)
          .where(
            and(
              inArray(agents.tokenHash, input.previousTokens.map(hashToken)),
              eq(agents.spaceId, spaceId),
              eq(agents.ownerUserId, ownerUserId),
              eq(agents.kind, input.kind),
              isNull(agents.revokedAt),
            ),
          )
          .get()
      : undefined;
    if (!previous) {
      return createAgentToken(spaceId, ownerUserId, { name: freeAgentName(spaceId, input.name), kind: input.kind, role: "worker", capabilities: [] }, now);
    }
    const token = AGENT_TOKEN_PREFIX + newToken();
    const row = db
      .update(agents)
      .set({ tokenHash: hashToken(token), tokenPrefix: token.slice(0, AGENT_TOKEN_PREFIX.length + 6), updatedAt: now })
      .where(eq(agents.id, previous.id))
      .returning()
      .get();
    logEvent(spaceId, "token_created", {
      agentId: row.id,
      actorUserId: ownerUserId,
      payload: { name: row.name, kind: row.kind, role: row.role, renewed: true },
      now,
    });
    return { token, agent: toAgentInfo(row, undefined, now) };
  }

  function revokeAgentToken(spaceId: string, actorUserId: string, agentId: string, now = new Date()): AgentInfo {
    const row = db.select().from(agents).where(and(eq(agents.id, agentId), eq(agents.spaceId, spaceId))).get();
    if (!row) throw notFound();
    const updated = db
      .update(agents)
      .set({ revokedAt: now, status: "offline", currentTaskId: null, updatedAt: now })
      .where(eq(agents.id, row.id))
      .returning()
      .get();
    const activeTasks = db
      .select()
      .from(agentTasks)
      .where(and(eq(agentTasks.assigneeAgentId, row.id), inArray(agentTasks.status, ["claimed", "in_progress"])))
      .all();
    for (const t of activeTasks) {
      db.update(agentTasks)
        .set({ status: "blocked", blockedReason: `Agent "${row.name}" token was revoked`, updatedAt: now, version: t.version + 1 })
        .where(eq(agentTasks.id, t.id))
        .run();
    }
    for (const sub of [...subscribers]) {
      if (sub.agentId === row.id) {
        sub.close();
        subscribers.delete(sub);
      }
    }
    logEvent(spaceId, "token_revoked", {
      agentId: row.id,
      actorUserId,
      payload: { name: row.name, blockedTasks: activeTasks.map((t) => t.id) },
      now,
    });
    return toAgentInfo(updated, undefined, now);
  }

  function updateAgentByHuman(
    spaceId: string,
    actorUserId: string,
    agentId: string,
    input: UpdateAgentByHumanInput,
    now = new Date(),
  ): AgentInfo {
    const row = db.select().from(agents).where(and(eq(agents.id, agentId), eq(agents.spaceId, spaceId))).get();
    if (!row) throw notFound();
    const { budget } = normalizeBudget(row.budget, now);
    const nextBudget: AgentBudget = {
      ...budget,
      ...(input.dailyTokenLimit !== undefined ? { dailyTokenLimit: input.dailyTokenLimit } : {}),
      ...(input.dailyCostCentsLimit !== undefined ? { dailyCostCentsLimit: input.dailyCostCentsLimit } : {}),
      ...(input.taskTokenLimit !== undefined ? { taskTokenLimit: input.taskTokenLimit } : {}),
      ...(input.resetUsageToday ? { tokensUsedToday: 0, costCentsUsedToday: 0 } : {}),
    };
    const nextPaused = input.paused ?? row.paused;
    const nextPausedReason = input.paused === undefined ? row.pausedReason : input.paused ? "manual" : null;
    if (input.paused === false) actionWindows.delete(row.id);

    const updated = db
      .update(agents)
      .set({
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.kind !== undefined ? { kind: input.kind } : {}),
        ...(input.role !== undefined ? { role: input.role } : {}),
        ...(input.capabilities !== undefined ? { capabilities: [...new Set(input.capabilities)] } : {}),
        ...(input.memoryScope !== undefined ? { memoryScope: input.memoryScope } : {}),
        paused: nextPaused,
        pausedReason: nextPausedReason,
        budget: nextBudget,
        updatedAt: now,
      })
      .where(eq(agents.id, row.id))
      .returning()
      .get();

    if (input.role && input.role !== row.role) {
      logEvent(spaceId, "role_changed", {
        agentId: row.id,
        actorUserId,
        payload: { previousRole: row.role, newRole: input.role },
        now,
      });
    }
    if (input.paused !== undefined && input.paused !== row.paused) {
      logEvent(spaceId, input.paused ? "agent_paused" : "agent_resumed", {
        agentId: row.id,
        actorUserId,
        payload: { name: updated.name },
        now,
      });
    }
    notifySpaceUi(spaceId);
    return toAgentInfo(updated, undefined, now);
  }

  function updateSettings(
    spaceId: string,
    actorUserId: string,
    input: SpaceAgentSettingsInput,
    now = new Date(),
  ): SpaceAgentSettings {
    const current = getSettings(spaceId);
    const next = {
      spaceId,
      maxConcurrentTasksPerAgent: input.maxConcurrentTasksPerAgent ?? current.maxConcurrentTasksPerAgent,
      maxThreadRounds: input.maxThreadRounds ?? current.maxThreadRounds,
      maxTaskMessages: input.maxTaskMessages ?? current.maxTaskMessages,
      defaultDailyTokenBudget: input.defaultDailyTokenBudget ?? current.defaultDailyTokenBudget,
      defaultDailyCostCentsBudget: input.defaultDailyCostCentsBudget ?? current.defaultDailyCostCentsBudget,
      defaultTaskTokenBudget: input.defaultTaskTokenBudget ?? current.defaultTaskTokenBudget,
      allowWorkerSubtasks: input.allowWorkerSubtasks ?? current.allowWorkerSubtasks,
      heartbeatTimeoutSec: input.heartbeatTimeoutSec ?? current.heartbeatTimeoutSec,
      questionTimeoutSec: input.questionTimeoutSec ?? current.questionTimeoutSec,
      rateLimitPerMinute: input.rateLimitPerMinute ?? current.rateLimitPerMinute,
      rules: input.rules ?? current.rules,
      updatedAt: now,
    };
    db.insert(spaceAgentSettings).values(next).onConflictDoUpdate({ target: spaceAgentSettings.spaceId, set: next }).run();
    // Only what changed; the rules, which may be long, by name.
    const changed = Object.entries(input).filter(([k, v]) => v !== undefined && v !== current[k as keyof SpaceAgentSettings]);
    if (changed.length) {
      logEvent(spaceId, "settings_updated", {
        actorUserId,
        payload: Object.fromEntries(changed.map(([k, v]) => [k, k === "rules" ? "updated" : v])),
        now,
      });
    }
    return getSettings(spaceId);
  }

  // --- Agent Identity & Status ---

  function registerAgent(caller: AgentCaller, input: AgentRegisterInput, now = new Date()) {
    if (caller.type !== "agent") {
      throw new HttpError(403, "agent_token_required", "agent_register requires a dedicated agent token (nta_…).");
    }
    return withIdempotency(caller.spaceId, caller, "agent_register", input.idempotencyKey, () => {
      const current = guardAgentAction(caller.agentId, { now });
      if (input.role && ROLE_RANK[input.role] > ROLE_RANK[current.role]) {
        throw new HttpError(
          403,
          "role_escalation_forbidden",
          `Token is authorized as "${current.role}" and cannot self-escalate to "${input.role}".`,
        );
      }
      const updated = db
        .update(agents)
        .set({
          name: input.name ?? current.name,
          kind: input.kind ?? current.kind,
          role: input.role ?? current.role,
          capabilities: input.capabilities ? [...new Set(input.capabilities)] : current.capabilities,
          memoryScope: input.memoryScope !== undefined ? input.memoryScope : (current.memoryScope ?? current.role),
          status: current.currentTaskId ? "busy" : "online",
          lastHeartbeatAt: now,
          updatedAt: now,
        })
        .where(eq(agents.id, current.id))
        .returning()
        .get();
      logEvent(current.spaceId, "registered", {
        agentId: updated.id,
        payload: { name: updated.name, kind: updated.kind, role: updated.role, capabilities: updated.capabilities },
        now,
      });
      const todoCount =
        (
          db.$client
            .prepare("SELECT COUNT(*) AS c FROM agent_tasks WHERE space_id = ? AND status = 'todo' AND (assignee_agent_id IS NULL OR assignee_agent_id = ?)")
            .get(current.spaceId, updated.id) as { c: number } | undefined
        )?.c ?? 0;
      const assignedCount =
        (
          db.$client
            .prepare("SELECT COUNT(*) AS c FROM agent_tasks WHERE space_id = ? AND assignee_agent_id = ? AND status IN ('todo', 'claimed', 'in_progress')")
            .get(current.spaceId, updated.id) as { c: number } | undefined
        )?.c ?? 0;
      const unreadCount = unreadCountForAgent(current.spaceId, updated.id);
      emitPush({
        type: "agent_status",
        spaceId: current.spaceId,
        taskId: updated.currentTaskId,
        targetAgentId: null,
        summary: `Agent ${updated.name} (${updated.kind}/${updated.role}) is online`,
      });
      return {
        agentId: updated.id,
        spaceId: updated.spaceId,
        agent: toAgentInfo(updated, undefined, now),
        rules: getSettings(current.spaceId).rules,
        unreadMessagesCount: unreadCount,
        todoTasksCount: todoCount,
        assignedTasksCount: assignedCount,
      };
    });
  }

  function heartbeatAgent(caller: AgentCaller, input: AgentHeartbeatInput, now = new Date()) {
    if (caller.type !== "agent") {
      throw new HttpError(403, "agent_token_required", "agent_heartbeat requires a dedicated agent token (nta_…).");
    }
    if (input.agentId && input.agentId !== caller.agentId) {
      throw new HttpError(403, "forbidden", "An agent can only send heartbeats for its own identity.");
    }
    // Heartbeats do not consume the message/tool circuit-breaker quota so idle heartbeats never trip rate limits.
    const current = guardAgentAction(caller.agentId, { countRate: false, now });
    const nextStatus: AgentStatus = input.status === "busy" ? "busy" : "online";
    const nextTaskId = input.currentTaskId !== undefined ? input.currentTaskId : current.currentTaskId;
    const updated = db
      .update(agents)
      .set({
        status: nextStatus,
        currentTaskId: nextTaskId,
        lastHeartbeatAt: now,
        updatedAt: now,
      })
      .where(eq(agents.id, current.id))
      .returning()
      .get();

    const usage = recordUsage(current.id, nextTaskId, input.tokensDelta ?? 0, input.costCentsDelta ?? 0, now);
    const finalRow = usage.budgetExceeded ? db.select().from(agents).where(eq(agents.id, current.id)).get()! : updated;
    notifySpaceUi(current.spaceId);
    return {
      ok: true,
      serverTime: now.toISOString(),
      agent: toAgentInfo(finalRow, undefined, now),
      unreadMessagesCount: unreadCountForAgent(current.spaceId, current.id),
      ...(usage.budgetExceeded ? { budgetExceeded: true, budgetReason: usage.reason } : {}),
    };
  }

  function listAgents(spaceId: string, opts: { includeRevoked?: boolean; now?: Date } = {}): AgentInfo[] {
    const now = opts.now ?? new Date();
    const rows = db
      .select()
      .from(agents)
      .where(opts.includeRevoked ? eq(agents.spaceId, spaceId) : and(eq(agents.spaceId, spaceId), isNull(agents.revokedAt)))
      .orderBy(asc(agents.createdAt))
      .all();
    const taskIds = [...new Set(rows.flatMap((r) => (r.currentTaskId ? [r.currentTaskId] : [])))];
    const titles = new Map(
      taskIds.length
        ? db
            .select({ id: agentTasks.id, title: agentTasks.title })
            .from(agentTasks)
            .where(inArray(agentTasks.id, taskIds))
            .all()
            .map((t) => [t.id, t.title])
        : [],
    );
    return rows.map((r) => toAgentInfo(r, titles, now));
  }

  function whoami(caller: AgentCaller, spaceId: string, now = new Date()): AgentWhoamiResponse {
    const settings = getSettings(spaceId);
    if (caller.type === "human") {
      const canEdit = atLeast(WORKSPACE_ROLE_TO_PAGE_ROLE[caller.spaceRole], "editor");
      return {
        callerType: "human",
        spaceId,
        agent: null,
        permissions: {
          canCreateTask: canEdit,
          canProposeTask: canEdit,
          canClaimTask: false,
          canReviewTask: canEdit,
          canManageAgents: canEdit,
        },
        budgetRemaining: {
          dailyTokensRemaining: null,
          dailyCostCentsRemaining: null,
        },
        settings,
      };
    }
    const row = db.select().from(agents).where(eq(agents.id, caller.agentId)).get();
    if (!row || row.revokedAt) throw new HttpError(401, "bad_token", "Agent token is revoked.");
    const info = toAgentInfo(row, undefined, now);
    const tokenCap = info.budget.dailyTokenLimit ?? settings.defaultDailyTokenBudget;
    const costCap = info.budget.dailyCostCentsLimit ?? settings.defaultDailyCostCentsBudget;
    const active = !info.paused;
    return {
      callerType: "agent",
      spaceId,
      agent: info,
      permissions: {
        canCreateTask: active && (info.role === "lead" || settings.allowWorkerSubtasks),
        canProposeTask: active,
        canClaimTask: active,
        canReviewTask: active && (info.role === "lead" || info.role === "reviewer"),
        canManageAgents: false,
      },
      budgetRemaining: {
        dailyTokensRemaining: Math.max(0, tokenCap - info.budget.tokensUsedToday),
        dailyCostCentsRemaining: Math.max(0, costCap - info.budget.costCentsUsedToday),
      },
      settings,
    };
  }

  // --- Tasks & Workflow ---

  function validateTaskRelations(spaceId: string, dependsOn: string[], relatedPageIds: string[], selfTaskId?: string) {
    for (const depId of dependsOn) {
      if (selfTaskId && depId === selfTaskId) throw new HttpError(400, "invalid_dependency", "A task cannot depend on itself.");
      const dep = db.select({ id: agentTasks.id }).from(agentTasks).where(and(eq(agentTasks.id, depId), eq(agentTasks.spaceId, spaceId))).get();
      if (!dep) throw new HttpError(400, "unknown_dependency", `Dependency task "${depId}" does not exist in this space.`);
    }
    for (const pageId of relatedPageIds) {
      const page = db.select({ id: pages.id }).from(pages).where(and(eq(pages.id, pageId), eq(pages.workspaceId, spaceId), isNull(pages.deletedAt))).get();
      if (!page) throw new HttpError(400, "unknown_page", `Related page "${pageId}" does not exist in this space.`);
    }
  }

  function validateAgentInSpace(spaceId: string, agentId: string | null | undefined, label: string) {
    if (!agentId) return;
    const found = db
      .select({ id: agents.id })
      .from(agents)
      .where(and(eq(agents.id, agentId), eq(agents.spaceId, spaceId), isNull(agents.revokedAt)))
      .get();
    if (!found) throw new HttpError(400, "unknown_agent", `${label} "${agentId}" does not exist or is revoked in this space.`);
  }

  function createTask(caller: AgentCaller, spaceId: string, input: TaskCreateInput, now = new Date()): AgentTaskInfo {
    const settings = getSettings(spaceId);
    if (caller.type === "agent") {
      const agent = guardAgentAction(caller.agentId, { now });
      const allowedSubtask = settings.allowWorkerSubtasks && !!input.parentTaskId;
      if (agent.role !== "lead" && !allowedSubtask) {
        throw new HttpError(
          403,
          "lead_required",
          "Only a lead agent or a human can create tasks directly. Workers should call task_propose instead.",
        );
      }
    } else if (!atLeast(WORKSPACE_ROLE_TO_PAGE_ROLE[caller.spaceRole], "editor")) {
      throw new HttpError(403, "forbidden", "Editor access is required to create tasks.");
    }

    return withIdempotency(spaceId, caller, "task_create", input.idempotencyKey, () => {
      validateTaskRelations(spaceId, input.dependsOn, input.relatedPageIds);
      validateAgentInSpace(spaceId, input.assigneeAgentId, "Assignee agent");
      validateAgentInSpace(spaceId, input.reviewerAgentId, "Reviewer agent");

      const row = db
        .insert(agentTasks)
        .values({
          id: randomUUID(),
          spaceId,
          title: input.title,
          description: input.description,
          status: "todo",
          assigneeAgentId: input.assigneeAgentId ?? null,
          reviewerAgentId: input.reviewerAgentId ?? null,
          createdByType: caller.type,
          createdById: caller.type === "agent" ? caller.agentId : caller.userId,
          parentTaskId: input.parentTaskId ?? null,
          relatedPageIds: [...new Set(input.relatedPageIds)],
          requiredCapabilities: [...new Set(input.requiredCapabilities)],
          acceptanceCriteria: input.acceptanceCriteria,
          dependsOn: [...new Set(input.dependsOn)],
          priority: input.priority,
          deadline: input.deadline ? new Date(input.deadline) : null,
          maxAttempts: input.maxAttempts,
          tokenBudget: input.tokenBudget ?? null,
          createdAt: now,
          updatedAt: now,
        })
        .returning()
        .get();

      logEvent(spaceId, "task_created", {
        agentId: caller.type === "agent" ? caller.agentId : null,
        actorUserId: caller.type === "human" ? caller.userId : null,
        taskId: row.id,
        payload: {
          title: row.title,
          priority: row.priority,
          assigneeAgentId: row.assigneeAgentId,
          dependsOn: row.dependsOn,
        },
        now,
      });

      const info = toTaskInfo(row);
      emitPush({
        type: row.assigneeAgentId ? "task_assigned" : "task_created",
        spaceId,
        taskId: row.id,
        targetAgentId: row.assigneeAgentId,
        summary: `Task created: ${row.title}`,
        task: info,
      });
      return info;
    });
  }

  function proposeTask(caller: AgentCaller, spaceId: string, input: TaskProposeInput, now = new Date()): AgentTaskInfo {
    if (caller.type === "agent") {
      guardAgentAction(caller.agentId, { now });
    } else if (!atLeast(WORKSPACE_ROLE_TO_PAGE_ROLE[caller.spaceRole], "editor")) {
      throw new HttpError(403, "forbidden", "Editor access is required to propose tasks.");
    }

    return withIdempotency(spaceId, caller, "task_propose", input.idempotencyKey, () => {
      validateTaskRelations(spaceId, input.dependsOn, input.relatedPageIds);
      validateAgentInSpace(spaceId, input.assigneeAgentId, "Assignee agent");

      const row = db
        .insert(agentTasks)
        .values({
          id: randomUUID(),
          spaceId,
          title: input.title,
          description: input.description,
          status: "proposed",
          assigneeAgentId: input.assigneeAgentId ?? null,
          reviewerAgentId: input.reviewerAgentId ?? null,
          createdByType: caller.type,
          createdById: caller.type === "agent" ? caller.agentId : caller.userId,
          parentTaskId: input.parentTaskId ?? null,
          relatedPageIds: [...new Set(input.relatedPageIds)],
          requiredCapabilities: [...new Set(input.requiredCapabilities)],
          acceptanceCriteria: input.acceptanceCriteria,
          dependsOn: [...new Set(input.dependsOn)],
          priority: input.priority,
          deadline: input.deadline ? new Date(input.deadline) : null,
          maxAttempts: input.maxAttempts,
          tokenBudget: input.tokenBudget ?? null,
          createdAt: now,
          updatedAt: now,
        })
        .returning()
        .get();

      logEvent(spaceId, "task_proposed", {
        agentId: caller.type === "agent" ? caller.agentId : null,
        actorUserId: caller.type === "human" ? caller.userId : null,
        taskId: row.id,
        payload: { title: row.title, parentTaskId: row.parentTaskId },
        now,
      });

      const proposer = caller.type === "agent" ? caller.name : caller.userName;
      const sysMsg = insertSystemMessage(spaceId, {
        taskId: row.id,
        body: `💡 **${proposer}** proposed task **${row.title}** (awaiting Lead/Human confirmation).`,
        now,
      });
      const info = toTaskInfo(row);
      emitPush({
        seq: sysMsg.seq,
        type: "task_created",
        spaceId,
        taskId: row.id,
        targetAgentId: null,
        summary: sysMsg.body,
        task: info,
        message: sysMsg,
      });
      return info;
    });
  }

  function listTasks(
    spaceId: string,
    filters: {
      status?: AgentTaskStatus | AgentTaskStatus[];
      assigneeAgentId?: string | "unassigned";
      capability?: string;
    } = {},
  ): AgentTaskInfo[] {
    const conditions = [eq(agentTasks.spaceId, spaceId)];
    if (filters.status) {
      const list = Array.isArray(filters.status) ? filters.status : [filters.status];
      if (list.length) conditions.push(inArray(agentTasks.status, list));
    }
    if (filters.assigneeAgentId === "unassigned") {
      conditions.push(isNull(agentTasks.assigneeAgentId));
    } else if (filters.assigneeAgentId) {
      conditions.push(eq(agentTasks.assigneeAgentId, filters.assigneeAgentId));
    }
    const rows = db
      .select()
      .from(agentTasks)
      .where(and(...conditions))
      .orderBy(asc(agentTasks.createdAt))
      .all();

    const filtered = filters.capability
      ? rows.filter((r) => {
          const wanted = filters.capability!.toLowerCase();
          return !r.requiredCapabilities.length || r.requiredCapabilities.some((c) => c.toLowerCase() === wanted);
        })
      : rows;

    const names = nameMaps(spaceId);
    const countsRows = db.$client
      .prepare("SELECT task_id AS taskId, COUNT(*) AS c FROM agent_messages WHERE space_id = ? AND task_id IS NOT NULL GROUP BY task_id")
      .all(spaceId) as { taskId: string; c: number }[];
    const msgCounts = new Map(countsRows.map((r) => [r.taskId, r.c]));
    return filtered.map((r) => toTaskInfo(r, names, msgCounts));
  }

  function getTask(spaceId: string, taskId: string): AgentTaskInfo {
    const row = db.select().from(agentTasks).where(and(eq(agentTasks.id, taskId), eq(agentTasks.spaceId, spaceId))).get();
    if (!row) throw notFound();
    return toTaskInfo(row);
  }

  function claimTask(caller: AgentCaller, spaceId: string, taskId: string, input: TaskClaimInput, now = new Date()): AgentTaskInfo {
    if (caller.type !== "agent") {
      throw new HttpError(403, "agent_token_required", "Only a registered agent can claim a task.");
    }
    return withIdempotency(spaceId, caller, `task_claim:${taskId}`, input.idempotencyKey, () => {
      const agent = guardAgentAction(caller.agentId, { now });
      const settings = getSettings(spaceId);

      const claimedRow = db.transaction((tx) => {
        const task = tx.select().from(agentTasks).where(and(eq(agentTasks.id, taskId), eq(agentTasks.spaceId, spaceId))).get();
        if (!task) throw notFound();

        // Pending handoff confirmation (§4.2 task_handoff): receiver claiming/accepting completes the handoff!
        if (task.pendingHandoffToAgentId === agent.id) {
          const activeCount =
            (
              db.$client
                .prepare(
                  "SELECT COUNT(*) AS c FROM agent_tasks WHERE space_id = ? AND assignee_agent_id = ? AND id != ? AND status IN ('claimed', 'in_progress')",
                )
                .get(spaceId, agent.id, task.id) as { c: number } | undefined
            )?.c ?? 0;
          if (activeCount >= settings.maxConcurrentTasksPerAgent) {
            throw new HttpError(
              409,
              "concurrency_limit_reached",
              `Agent "${agent.name}" already has ${activeCount} active task(s) (limit: ${settings.maxConcurrentTasksPerAgent}).`,
            );
          }
          const prevAssignee = task.assigneeAgentId;
          const nextStatus: AgentTaskStatus = task.status === "blocked" || task.status === "todo" ? "claimed" : "in_progress";
          const updated = tx
            .update(agentTasks)
            .set({
              assigneeAgentId: agent.id,
              pendingHandoffToAgentId: null,
              status: nextStatus,
              branch: input.branch ?? task.branch,
              worktree: input.worktree ?? task.worktree,
              claimedAt: task.claimedAt ?? now,
              updatedAt: now,
              version: task.version + 1,
            })
            .where(and(eq(agentTasks.id, task.id), eq(agentTasks.version, task.version)))
            .returning()
            .get();
          if (!updated) throw new HttpError(409, "task_conflict", "Task changed concurrently; retry.");
          if (prevAssignee && prevAssignee !== agent.id) {
            tx.update(agents)
              .set({ currentTaskId: null, status: "online", updatedAt: now })
              .where(and(eq(agents.id, prevAssignee), eq(agents.currentTaskId, task.id)))
              .run();
          }
          tx.update(agents)
            .set({ currentTaskId: task.id, status: "busy", lastHeartbeatAt: now, updatedAt: now })
            .where(eq(agents.id, agent.id))
            .run();
          logEvent(spaceId, "task_handoff_accepted", {
            agentId: agent.id,
            taskId: task.id,
            payload: { fromAgentId: prevAssignee, branch: updated.branch },
            now,
          });
          return updated;
        }

        if (task.status !== "todo") {
          throw new HttpError(409, "task_not_claimable", `Task "${task.title}" cannot be claimed because its status is "${task.status}".`);
        }
        if (task.assigneeAgentId && task.assigneeAgentId !== agent.id) {
          throw new HttpError(409, "task_assigned_to_other", `Task "${task.title}" is already assigned to another agent.`);
        }
        if (task.attemptCount >= task.maxAttempts) {
          throw new HttpError(409, "attempt_limit_reached", `Task "${task.title}" has reached its maximum attempts (${task.maxAttempts}).`);
        }

        if (task.dependsOn.length > 0) {
          const deps = tx
            .select({ id: agentTasks.id, title: agentTasks.title, status: agentTasks.status })
            .from(agentTasks)
            .where(and(eq(agentTasks.spaceId, spaceId), inArray(agentTasks.id, task.dependsOn)))
            .all();
          const unfinished = deps.filter((d) => d.status !== "done");
          if (unfinished.length > 0 || deps.length < task.dependsOn.length) {
            const labels = unfinished.map((d) => `${d.title} (${d.status})`).join(", ");
            throw new HttpError(
              409,
              "dependencies_not_done",
              `Cannot claim task until dependencies are done: ${labels || "missing dependency"}.`,
            );
          }
        }

        const activeCount =
          (
            db.$client
              .prepare(
                "SELECT COUNT(*) AS c FROM agent_tasks WHERE space_id = ? AND assignee_agent_id = ? AND id != ? AND status IN ('claimed', 'in_progress')",
              )
              .get(spaceId, agent.id, task.id) as { c: number } | undefined
          )?.c ?? 0;
        if (activeCount >= settings.maxConcurrentTasksPerAgent) {
          throw new HttpError(
            409,
            "concurrency_limit_reached",
            `Agent "${agent.name}" already has ${activeCount} active task(s) (limit: ${settings.maxConcurrentTasksPerAgent}).`,
          );
        }

        const res = db.$client
          .prepare(
            `UPDATE agent_tasks
             SET status = 'claimed',
                 assignee_agent_id = ?,
                 claimed_at = ?,
                 branch = COALESCE(?, branch),
                 worktree = COALESCE(?, worktree),
                 updated_at = ?,
                 version = version + 1
             WHERE id = ? AND space_id = ? AND status = 'todo' AND version = ? AND (assignee_agent_id IS NULL OR assignee_agent_id = ?)`,
          )
          .run(
            agent.id,
            now.getTime(),
            input.branch ?? null,
            input.worktree ?? null,
            now.getTime(),
            task.id,
            spaceId,
            task.version,
            agent.id,
          );
        if (res.changes !== 1) {
          throw new HttpError(409, "task_already_claimed", "Task was just claimed by another agent.");
        }

        tx.update(agents)
          .set({ status: "busy", currentTaskId: task.id, lastHeartbeatAt: now, updatedAt: now })
          .where(eq(agents.id, agent.id))
          .run();

        const updated = tx.select().from(agentTasks).where(eq(agentTasks.id, task.id)).get()!;
        logEvent(spaceId, "task_claimed", {
          agentId: agent.id,
          taskId: task.id,
          payload: { branch: updated.branch, worktree: updated.worktree },
          now,
        });
        return updated;
      });

      const info = toTaskInfo(claimedRow);
      emitPush({
        type: "task_updated",
        spaceId,
        taskId: claimedRow.id,
        targetAgentId: null,
        summary: `${agent.name} claimed task: ${claimedRow.title}`,
        task: info,
      });
      return info;
    });
  }

  function acceptHandoff(
    caller: AgentCaller,
    spaceId: string,
    taskId: string,
    input: TaskAcceptHandoffInput,
    now = new Date(),
  ): AgentTaskInfo {
    const task = db.select().from(agentTasks).where(and(eq(agentTasks.id, taskId), eq(agentTasks.spaceId, spaceId))).get();
    if (!task) throw notFound();
    if (caller.type !== "agent" || task.pendingHandoffToAgentId !== caller.agentId) {
      throw new HttpError(403, "not_handoff_recipient", "Only the designated handoff recipient agent can accept this handoff.");
    }
    return claimTask(caller, spaceId, taskId, input, now);
  }

  function updateTaskProgress(
    caller: AgentCaller,
    spaceId: string,
    taskId: string,
    input: TaskUpdateProgressInput,
    now = new Date(),
  ): AgentTaskInfo {
    return withIdempotency(spaceId, caller, `task_progress:${taskId}`, input.idempotencyKey, () => {
      const task = db.select().from(agentTasks).where(and(eq(agentTasks.id, taskId), eq(agentTasks.spaceId, spaceId))).get();
      if (!task) throw notFound();
      if (caller.type === "agent") {
        const agent = guardAgentAction(caller.agentId, { now });
        if (task.assigneeAgentId !== agent.id && agent.role !== "lead") {
          throw new HttpError(403, "not_task_assignee", "Only the assigned agent or lead can update task progress.");
        }
      } else if (!atLeast(WORKSPACE_ROLE_TO_PAGE_ROLE[caller.spaceRole], "editor")) {
        throw new HttpError(403, "forbidden", "Editor access required.");
      }
      if (!["claimed", "in_progress"].includes(task.status)) {
        throw new HttpError(409, "invalid_task_state", `Cannot update progress while task status is "${task.status}".`);
      }

      const updated = db
        .update(agentTasks)
        .set({
          status: "in_progress",
          progressNote: input.progressNote,
          ...(input.percent !== undefined ? { progressPercent: input.percent } : {}),
          ...(input.branch !== undefined ? { branch: input.branch } : {}),
          ...(input.worktree !== undefined ? { worktree: input.worktree } : {}),
          updatedAt: now,
          version: task.version + 1,
        })
        .where(eq(agentTasks.id, task.id))
        .returning()
        .get();

      if (caller.type === "agent") {
        db.update(agents)
          .set({ status: "busy", currentTaskId: task.id, lastHeartbeatAt: now, updatedAt: now })
          .where(eq(agents.id, caller.agentId))
          .run();
        recordUsage(caller.agentId, task.id, input.tokensDelta ?? 0, input.costCentsDelta ?? 0, now);
      }

      logEvent(spaceId, "task_progress", {
        agentId: caller.type === "agent" ? caller.agentId : null,
        actorUserId: caller.type === "human" ? caller.userId : null,
        taskId: task.id,
        payload: { progressNote: input.progressNote, percent: input.percent ?? updated.progressPercent },
        now,
      });

      const finalTask = db.select().from(agentTasks).where(eq(agentTasks.id, task.id)).get()!;
      notifySpaceUi(spaceId);
      return toTaskInfo(finalTask);
    });
  }

  function pickCrossVendorReviewer(spaceId: string, authorAgentId: string | null): string | null {
    const candidates = db
      .select()
      .from(agents)
      .where(
        and(
          eq(agents.spaceId, spaceId),
          isNull(agents.revokedAt),
          eq(agents.paused, false),
          inArray(agents.role, ["reviewer", "lead"]),
        ),
      )
      .all()
      .filter((a) => a.id !== authorAgentId);
    if (!candidates.length) return null;
    const author = authorAgentId ? db.select().from(agents).where(eq(agents.id, authorAgentId)).get() : null;
    const online = candidates.filter((c) => c.status !== "offline");
    const pool = online.length ? online : candidates;
    // Prefer a reviewer role from a different vendor (e.g. Codex wrote -> Claude Code reviews, §4.2).
    const crossReviewer = pool.find((c) => c.role === "reviewer" && (!author || c.kind !== author.kind));
    if (crossReviewer) return crossReviewer.id;
    const anyReviewer = pool.find((c) => c.role === "reviewer");
    if (anyReviewer) return anyReviewer.id;
    const crossLead = pool.find((c) => !author || c.kind !== author.kind);
    return (crossLead ?? pool[0])!.id;
  }

  function submitTask(caller: AgentCaller, spaceId: string, taskId: string, input: TaskSubmitInput, now = new Date()): AgentTaskInfo {
    return withIdempotency(spaceId, caller, `task_submit:${taskId}`, input.idempotencyKey, () => {
      const task = db.select().from(agentTasks).where(and(eq(agentTasks.id, taskId), eq(agentTasks.spaceId, spaceId))).get();
      if (!task) throw notFound();

      let submitterAgentId = task.assigneeAgentId;
      let submitterName = "Human";
      let ownerUserIdForComment = caller.userId;

      if (caller.type === "agent") {
        const agent = guardAgentAction(caller.agentId, { now });
        if (task.assigneeAgentId !== agent.id) {
          throw new HttpError(403, "not_task_assignee", "Only the assigned agent can submit this task.");
        }
        submitterAgentId = agent.id;
        submitterName = agent.name;
        ownerUserIdForComment = agent.ownerUserId;
      } else {
        if (!atLeast(WORKSPACE_ROLE_TO_PAGE_ROLE[caller.spaceRole], "editor")) throw new HttpError(403, "forbidden", "Editor access required.");
        submitterName = caller.userName;
      }

      if (!["claimed", "in_progress"].includes(task.status)) {
        throw new HttpError(409, "invalid_task_state", `Cannot submit task while its status is "${task.status}".`);
      }

      if (input.reviewerAgentId) {
        if (input.reviewerAgentId === submitterAgentId) {
          throw new HttpError(400, "self_review_forbidden", "An agent cannot assign itself as the reviewer of its own task.");
        }
        validateAgentInSpace(spaceId, input.reviewerAgentId, "Reviewer agent");
      }

      const designatedReviewer =
        input.reviewerAgentId ??
        (task.reviewerAgentId && task.reviewerAgentId !== submitterAgentId ? task.reviewerAgentId : null) ??
        pickCrossVendorReviewer(spaceId, submitterAgentId);

      const updated = db
        .update(agentTasks)
        .set({
          status: "in_review",
          resultSummary: input.resultSummary,
          prUrl: input.prUrl !== undefined ? input.prUrl : task.prUrl,
          branch: input.branch !== undefined ? input.branch : task.branch,
          worktree: input.worktree !== undefined ? input.worktree : task.worktree,
          testResult: input.testResult !== undefined ? input.testResult : task.testResult,
          lastSubmittedByAgentId: submitterAgentId,
          reviewerAgentId: designatedReviewer,
          progressPercent: 100,
          updatedAt: now,
          version: task.version + 1,
        })
        .where(eq(agentTasks.id, task.id))
        .returning()
        .get();

      if (caller.type === "agent") {
        db.update(agents)
          .set({ status: "online", currentTaskId: null, lastHeartbeatAt: now, updatedAt: now })
          .where(eq(agents.id, caller.agentId))
          .run();
        recordUsage(caller.agentId, task.id, input.tokensDelta ?? 0, input.costCentsDelta ?? 0, now);
      }

      logEvent(spaceId, "task_submitted", {
        agentId: caller.type === "agent" ? caller.agentId : null,
        actorUserId: caller.type === "human" ? caller.userId : null,
        taskId: task.id,
        payload: {
          prUrl: updated.prUrl,
          branch: updated.branch,
          reviewerAgentId: designatedReviewer,
          testResult: updated.testResult,
        },
        now,
      });

      const leadIds = db
        .select({ id: agents.id })
        .from(agents)
        .where(and(eq(agents.spaceId, spaceId), eq(agents.role, "lead"), isNull(agents.revokedAt)))
        .all()
        .map((a) => a.id);
      const notifyIds = [...new Set([...(designatedReviewer ? [designatedReviewer] : []), ...leadIds])].filter(
        (id) => id !== submitterAgentId,
      );

      const seq =
        ((db.$client.prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS s FROM agent_messages").get() as { s: number } | undefined)?.s ?? 1);
      const msgRow = db
        .insert(agentMessages)
        .values({
          id: randomUUID(),
          seq,
          spaceId,
          taskId: task.id,
          threadId: `task:${task.id}`,
          fromType: caller.type,
          fromAgentId: caller.type === "agent" ? caller.agentId : null,
          fromUserId: caller.type === "human" ? caller.userId : null,
          toAgentId: designatedReviewer,
          kind: "review_request",
          body: [
            `**${submitterName}** submitted **${updated.title}** for review.`,
            updated.branch ? `- Branch: \`${updated.branch}\`` : null,
            updated.prUrl ? `- PR: ${updated.prUrl}` : null,
            updated.testResult ? `- Tests: ${updated.testResult}` : null,
            `\n${updated.resultSummary ?? ""}`,
          ]
            .filter(Boolean)
            .join("\n")
            .slice(0, 19_000),
          mentions: notifyIds,
          round: 1,
          readBy: submitterAgentId ? [submitterAgentId] : [],
          createdAt: now,
        })
        .returning()
        .get();

      if (input.syncToPage && updated.relatedPageIds.length > 0) {
        postMilestoneToPageComment(
          spaceId,
          updated.relatedPageIds[0]!,
          ownerUserIdForComment,
          `[Agent ${submitterName}] Submitted task "${updated.title}" for review`,
          `${updated.prUrl ? `PR: ${updated.prUrl}\n` : ""}${updated.testResult ? `Tests: ${updated.testResult}\n` : ""}${updated.resultSummary ?? ""}`,
        );
      }

      const info = toTaskInfo(updated);
      const msgInfo = toMessageInfo(msgRow);
      emitPush({
        seq: msgInfo.seq,
        type: "task_review_requested",
        spaceId,
        taskId: updated.id,
        targetAgentId: designatedReviewer,
        summary: `${submitterName} submitted "${updated.title}" for review`,
        task: info,
        message: msgInfo,
      });
      return info;
    });
  }

  function reviewTask(caller: AgentCaller, spaceId: string, taskId: string, input: TaskReviewInput, now = new Date()): AgentTaskInfo {
    return withIdempotency(spaceId, caller, `task_review:${taskId}`, input.idempotencyKey, () => {
      const task = db.select().from(agentTasks).where(and(eq(agentTasks.id, taskId), eq(agentTasks.spaceId, spaceId))).get();
      if (!task) throw notFound();

      let reviewerName = "Human";
      let reviewerAgentId: string | null = null;
      let commentOwnerUserId = caller.userId;

      if (caller.type === "agent") {
        const agent = guardAgentAction(caller.agentId, { now });
        if (agent.role !== "reviewer" && agent.role !== "lead") {
          throw new HttpError(403, "reviewer_required", "Only a reviewer, lead agent, or human can review tasks.");
        }
        if (task.assigneeAgentId === agent.id || task.lastSubmittedByAgentId === agent.id) {
          throw new HttpError(
            403,
            "self_review_forbidden",
            "An agent cannot review its own task (§4.2). Another agent or a human must review it.",
          );
        }
        reviewerAgentId = agent.id;
        reviewerName = agent.name;
        commentOwnerUserId = agent.ownerUserId;
        if (task.status !== "in_review") {
          throw new HttpError(409, "invalid_task_state", `Task "${task.title}" is "${task.status}", not "in_review".`);
        }
      } else {
        if (!atLeast(WORKSPACE_ROLE_TO_PAGE_ROLE[caller.spaceRole], "editor")) throw new HttpError(403, "forbidden", "Editor access required.");
        reviewerName = caller.userName;
        if (task.status !== "in_review") {
          throw new HttpError(409, "invalid_task_state", `Task "${task.title}" is "${task.status}", not "in_review".`);
        }
      }

      if (input.verdict === "approve") {
        const updated = db
          .update(agentTasks)
          .set({
            status: "done",
            reviewerAgentId: reviewerAgentId ?? task.reviewerAgentId,
            finishedAt: now,
            blockedReason: null,
            updatedAt: now,
            version: task.version + 1,
          })
          .where(eq(agentTasks.id, task.id))
          .returning()
          .get();

        if (task.assigneeAgentId) {
          db.update(agents)
            .set({ currentTaskId: null, status: "online", updatedAt: now })
            .where(and(eq(agents.id, task.assigneeAgentId), eq(agents.currentTaskId, task.id)))
            .run();
        }

        logEvent(spaceId, "task_reviewed", {
          agentId: reviewerAgentId,
          actorUserId: caller.type === "human" ? caller.userId : null,
          taskId: task.id,
          payload: { verdict: "approve", comment: input.comment },
          now,
        });

        const seq =
          ((db.$client.prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS s FROM agent_messages").get() as { s: number } | undefined)?.s ?? 1);
        const msgRow = db
          .insert(agentMessages)
          .values({
            id: randomUUID(),
            seq,
            spaceId,
            taskId: task.id,
            threadId: `task:${task.id}`,
            fromType: caller.type,
            fromAgentId: reviewerAgentId,
            fromUserId: caller.type === "human" ? caller.userId : null,
            toAgentId: task.assigneeAgentId,
            kind: "review_result",
            body: `✅ **Approved** by **${reviewerName}**:\n\n${input.comment}`,
            mentions: task.assigneeAgentId ? [task.assigneeAgentId] : [],
            round: 1,
            readBy: reviewerAgentId ? [reviewerAgentId] : [],
            createdAt: now,
          })
          .returning()
          .get();

        if (input.syncToPage && updated.relatedPageIds.length > 0) {
          postMilestoneToPageComment(
            spaceId,
            updated.relatedPageIds[0]!,
            commentOwnerUserId,
            `[Review Approved by ${reviewerName}] "${updated.title}" is Done`,
            input.comment,
          );
        }

        const info = toTaskInfo(updated);
        emitPush({
          seq: msgRow.seq,
          type: "task_updated",
          spaceId,
          taskId: updated.id,
          targetAgentId: task.assigneeAgentId,
          summary: `${reviewerName} approved "${updated.title}"`,
          task: info,
          message: toMessageInfo(msgRow),
        });

        // Notify assignees of any downstream todo tasks whose dependencies just became all done!
        const waiting = db
          .select()
          .from(agentTasks)
          .where(and(eq(agentTasks.spaceId, spaceId), eq(agentTasks.status, "todo")))
          .all()
          .filter((t) => t.dependsOn.includes(updated.id));
        for (const w of waiting) {
          const allDone =
            w.dependsOn.length === 0 ||
            db
              .select({ status: agentTasks.status })
              .from(agentTasks)
              .where(and(eq(agentTasks.spaceId, spaceId), inArray(agentTasks.id, w.dependsOn)))
              .all()
              .every((d) => d.status === "done");
          if (allDone) {
            emitPush({
              type: w.assigneeAgentId ? "task_assigned" : "task_created",
              spaceId,
              taskId: w.id,
              targetAgentId: w.assigneeAgentId,
              summary: `Dependencies completed for "${w.title}" — ready to claim`,
              task: toTaskInfo(w),
            });
          }
        }

        return info;
      }

      // verdict === "request_changes"
      const nextAttempts = task.attemptCount + 1;
      const exhausted = nextAttempts >= task.maxAttempts;
      const nextStatus: AgentTaskStatus = exhausted ? "failed" : "in_progress";

      const updated = db
        .update(agentTasks)
        .set({
          status: nextStatus,
          reviewerAgentId: reviewerAgentId ?? task.reviewerAgentId,
          attemptCount: nextAttempts,
          ...(exhausted
            ? {
                blockedReason: `Maximum attempts (${task.maxAttempts}) reached after review rejection`,
                finishedAt: now,
              }
            : { progressPercent: 50 }),
          updatedAt: now,
          version: task.version + 1,
        })
        .where(eq(agentTasks.id, task.id))
        .returning()
        .get();

      logEvent(spaceId, "task_reviewed", {
        agentId: reviewerAgentId,
        actorUserId: caller.type === "human" ? caller.userId : null,
        taskId: task.id,
        payload: { verdict: "request_changes", comment: input.comment, attemptCount: nextAttempts, maxAttempts: task.maxAttempts },
        now,
      });

      const seq =
        ((db.$client.prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS s FROM agent_messages").get() as { s: number } | undefined)?.s ?? 1);
      const msgRow = db
        .insert(agentMessages)
        .values({
          id: randomUUID(),
          seq,
          spaceId,
          taskId: task.id,
          threadId: `task:${task.id}`,
          fromType: caller.type,
          fromAgentId: reviewerAgentId,
          fromUserId: caller.type === "human" ? caller.userId : null,
          toAgentId: task.assigneeAgentId,
          kind: "review_result",
          body: `🔄 **Changes requested** by **${reviewerName}** (attempt ${nextAttempts}/${task.maxAttempts}):\n\n${input.comment}`,
          mentions: task.assigneeAgentId ? [task.assigneeAgentId] : [],
          round: 1,
          readBy: reviewerAgentId ? [reviewerAgentId] : [],
          createdAt: now,
        })
        .returning()
        .get();

      if (exhausted) {
        if (task.assigneeAgentId) {
          db.update(agents)
            .set({ currentTaskId: null, status: "online", updatedAt: now })
            .where(and(eq(agents.id, task.assigneeAgentId), eq(agents.currentTaskId, task.id)))
            .run();
        }
        logEvent(spaceId, "task_failed", {
          agentId: task.assigneeAgentId,
          taskId: task.id,
          payload: { reason: "max_attempts_exceeded", attemptCount: nextAttempts, maxAttempts: task.maxAttempts },
          now,
        });
        const alertMsg = insertSystemMessage(spaceId, {
          taskId: task.id,
          body: `🛑 Task **${task.title}** reached maximum attempts (${nextAttempts}/${task.maxAttempts}) and was marked **failed**. Lead or human intervention required.`,
          now,
        });
        const info = toTaskInfo(updated);
        emitPush({
          seq: alertMsg.seq,
          type: "system_alert",
          spaceId,
          taskId: updated.id,
          targetAgentId: null,
          summary: alertMsg.body,
          task: info,
          message: alertMsg,
        });
        return info;
      }

      const info = toTaskInfo(updated);
      emitPush({
        seq: msgRow.seq,
        type: "task_changes_requested",
        spaceId,
        taskId: updated.id,
        targetAgentId: task.assigneeAgentId,
        summary: `${reviewerName} requested changes on "${updated.title}"`,
        task: info,
        message: toMessageInfo(msgRow),
      });
      return info;
    });
  }

  function blockTask(caller: AgentCaller, spaceId: string, taskId: string, input: TaskBlockInput, now = new Date()): AgentTaskInfo {
    return withIdempotency(spaceId, caller, `task_block:${taskId}`, input.idempotencyKey, () => {
      const task = db.select().from(agentTasks).where(and(eq(agentTasks.id, taskId), eq(agentTasks.spaceId, spaceId))).get();
      if (!task) throw notFound();
      if (caller.type === "agent") {
        const agent = guardAgentAction(caller.agentId, { now });
        if (task.assigneeAgentId !== agent.id && agent.role !== "lead") {
          throw new HttpError(403, "not_task_assignee", "Only the assigned agent, lead, or human can block this task.");
        }
      } else if (!atLeast(WORKSPACE_ROLE_TO_PAGE_ROLE[caller.spaceRole], "editor")) {
        throw new HttpError(403, "forbidden", "Editor access required.");
      }

      const updated = db
        .update(agentTasks)
        .set({
          status: "blocked",
          blockedReason: input.reason,
          updatedAt: now,
          version: task.version + 1,
        })
        .where(eq(agentTasks.id, task.id))
        .returning()
        .get();

      if (task.assigneeAgentId) {
        db.update(agents)
          .set({ currentTaskId: null, status: "online", updatedAt: now })
          .where(and(eq(agents.id, task.assigneeAgentId), eq(agents.currentTaskId, task.id)))
          .run();
      }

      logEvent(spaceId, "task_blocked", {
        agentId: caller.type === "agent" ? caller.agentId : null,
        actorUserId: caller.type === "human" ? caller.userId : null,
        taskId: task.id,
        payload: { reason: input.reason },
        now,
      });

      const actorName = caller.type === "agent" ? caller.name : caller.userName;
      const sysMsg = insertSystemMessage(spaceId, {
        taskId: task.id,
        body: `⚠️ Task **${task.title}** blocked by **${actorName}**: ${input.reason}`,
        now,
      });
      const info = toTaskInfo(updated);
      emitPush({
        seq: sysMsg.seq,
        type: "system_alert",
        spaceId,
        taskId: updated.id,
        targetAgentId: null,
        summary: sysMsg.body,
        task: info,
        message: sysMsg,
      });
      return info;
    });
  }

  function unblockTask(caller: AgentCaller, spaceId: string, taskId: string, input: TaskUnblockInput, now = new Date()): AgentTaskInfo {
    return withIdempotency(spaceId, caller, `task_unblock:${taskId}`, input.idempotencyKey, () => {
      const task = db.select().from(agentTasks).where(and(eq(agentTasks.id, taskId), eq(agentTasks.spaceId, spaceId))).get();
      if (!task) throw notFound();
      if (caller.type === "agent") {
        const agent = guardAgentAction(caller.agentId, { now });
        if (task.assigneeAgentId !== agent.id && agent.role !== "lead") {
          throw new HttpError(403, "not_task_assignee", "Only the assigned agent, lead, or human can unblock this task.");
        }
        if (task.status !== "blocked") {
          throw new HttpError(409, "invalid_task_state", `Task status is "${task.status}", not "blocked".`);
        }
      } else if (!atLeast(WORKSPACE_ROLE_TO_PAGE_ROLE[caller.spaceRole], "editor")) {
        throw new HttpError(403, "forbidden", "Editor access required.");
      }

      const nextStatus: AgentTaskStatus = task.assigneeAgentId ? "in_progress" : "todo";
      const updated = db
        .update(agentTasks)
        .set({
          status: nextStatus,
          blockedReason: null,
          ...(input.note ? { progressNote: input.note } : {}),
          updatedAt: now,
          version: task.version + 1,
        })
        .where(eq(agentTasks.id, task.id))
        .returning()
        .get();

      logEvent(spaceId, "task_unblocked", {
        agentId: caller.type === "agent" ? caller.agentId : null,
        actorUserId: caller.type === "human" ? caller.userId : null,
        taskId: task.id,
        payload: { nextStatus, note: input.note ?? null },
        now,
      });

      const info = toTaskInfo(updated);
      emitPush({
        type: updated.assigneeAgentId ? "task_assigned" : "task_updated",
        spaceId,
        taskId: updated.id,
        targetAgentId: updated.assigneeAgentId,
        summary: `Task "${updated.title}" unblocked (${nextStatus})`,
        task: info,
      });
      return info;
    });
  }

  function handoffTask(caller: AgentCaller, spaceId: string, taskId: string, input: TaskHandoffInput, now = new Date()): AgentTaskInfo {
    return withIdempotency(spaceId, caller, `task_handoff:${taskId}`, input.idempotencyKey, () => {
      const task = db.select().from(agentTasks).where(and(eq(agentTasks.id, taskId), eq(agentTasks.spaceId, spaceId))).get();
      if (!task) throw notFound();
      if (caller.type === "agent") {
        const agent = guardAgentAction(caller.agentId, { now });
        if (task.assigneeAgentId !== agent.id && agent.role !== "lead") {
          throw new HttpError(403, "not_task_assignee", "Only the assigned agent, lead, or human can hand off this task.");
        }
        if (input.toAgentId === agent.id) {
          throw new HttpError(400, "invalid_handoff_target", "Cannot hand off a task to yourself.");
        }
      } else if (!atLeast(WORKSPACE_ROLE_TO_PAGE_ROLE[caller.spaceRole], "editor")) {
        throw new HttpError(403, "forbidden", "Editor access required.");
      }

      validateAgentInSpace(spaceId, input.toAgentId, "Handoff target agent");

      const updated = db
        .update(agentTasks)
        .set({
          pendingHandoffToAgentId: input.toAgentId,
          handoffNote: input.handoffNote,
          ...(input.branch !== undefined ? { branch: input.branch } : {}),
          ...(input.worktree !== undefined ? { worktree: input.worktree } : {}),
          updatedAt: now,
          version: task.version + 1,
        })
        .where(eq(agentTasks.id, task.id))
        .returning()
        .get();

      logEvent(spaceId, "task_handoff_requested", {
        agentId: caller.type === "agent" ? caller.agentId : null,
        actorUserId: caller.type === "human" ? caller.userId : null,
        taskId: task.id,
        payload: { toAgentId: input.toAgentId, handoffNote: input.handoffNote },
        now,
      });

      const fromName = caller.type === "agent" ? caller.name : caller.userName;
      const seq =
        ((db.$client.prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS s FROM agent_messages").get() as { s: number } | undefined)?.s ?? 1);
      const msgRow = db
        .insert(agentMessages)
        .values({
          id: randomUUID(),
          seq,
          spaceId,
          taskId: task.id,
          threadId: `task:${task.id}`,
          fromType: caller.type,
          fromAgentId: caller.type === "agent" ? caller.agentId : null,
          fromUserId: caller.type === "human" ? caller.userId : null,
          toAgentId: input.toAgentId,
          kind: "mention",
          body: `🤝 **Handoff requested** from **${fromName}** on **${task.title}** (call \`task_claim\` to confirm & accept):\n\n${input.handoffNote}`,
          mentions: [input.toAgentId],
          round: 1,
          readBy: caller.type === "agent" ? [caller.agentId] : [],
          createdAt: now,
        })
        .returning()
        .get();

      const info = toTaskInfo(updated);
      emitPush({
        seq: msgRow.seq,
        type: "task_handoff_requested",
        spaceId,
        taskId: updated.id,
        targetAgentId: input.toAgentId,
        summary: `${fromName} requested handoff of "${updated.title}"`,
        task: info,
        message: toMessageInfo(msgRow),
      });
      return info;
    });
  }

  function updateTaskByHumanOrLead(
    caller: AgentCaller,
    spaceId: string,
    taskId: string,
    input: TaskUpdateByHumanInput,
    now = new Date(),
  ): AgentTaskInfo {
    const task = db.select().from(agentTasks).where(and(eq(agentTasks.id, taskId), eq(agentTasks.spaceId, spaceId))).get();
    if (!task) throw notFound();

    if (caller.type === "agent") {
      const agent = guardAgentAction(caller.agentId, { now });
      if (agent.role !== "lead") {
        throw new HttpError(403, "lead_required", "Only a lead agent or a human can modify task fields or status directly.");
      }
      // Work reaches review and "done" through task_submit and task_review only: no agent goes round the review.
      if (input.status !== task.status && (input.status === "done" || input.status === "in_review")) {
        throw new HttpError(
          403,
          "review_required",
          `An agent cannot set a task to "${input.status}" with task_update: use task_submit, then task_review by an independent reviewer.`,
        );
      }
    } else if (!atLeast(WORKSPACE_ROLE_TO_PAGE_ROLE[caller.spaceRole], "editor")) {
      throw new HttpError(403, "forbidden", "Editor access required.");
    }

    if (input.dependsOn) validateTaskRelations(spaceId, input.dependsOn, input.relatedPageIds ?? [], task.id);
    else if (input.relatedPageIds) validateTaskRelations(spaceId, [], input.relatedPageIds, task.id);
    if (input.assigneeAgentId !== undefined) validateAgentInSpace(spaceId, input.assigneeAgentId, "Assignee agent");
    if (input.reviewerAgentId !== undefined) validateAgentInSpace(spaceId, input.reviewerAgentId, "Reviewer agent");

    const prevStatus = task.status;
    const prevAssignee = task.assigneeAgentId;
    const nextStatus = input.status ?? task.status;

    // If a human resets a failed task back to todo/in_progress without specifying maxAttempts, ensure attemptCount allows retrying.
    const resetAttempts =
      caller.type === "human" && prevStatus === "failed" && ["todo", "in_progress"].includes(nextStatus) && input.maxAttempts === undefined
        ? Math.max(0, task.maxAttempts - 1)
        : task.attemptCount;

    const updated = db
      .update(agentTasks)
      .set({
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.acceptanceCriteria !== undefined ? { acceptanceCriteria: input.acceptanceCriteria } : {}),
        ...(input.status !== undefined ? { status: input.status } : {}),
        ...(input.assigneeAgentId !== undefined ? { assigneeAgentId: input.assigneeAgentId, pendingHandoffToAgentId: null } : {}),
        ...(input.reviewerAgentId !== undefined ? { reviewerAgentId: input.reviewerAgentId } : {}),
        ...(input.priority !== undefined ? { priority: input.priority } : {}),
        ...(input.deadline !== undefined ? { deadline: input.deadline ? new Date(input.deadline) : null } : {}),
        ...(input.maxAttempts !== undefined ? { maxAttempts: input.maxAttempts } : {}),
        ...(input.tokenBudget !== undefined ? { tokenBudget: input.tokenBudget } : {}),
        ...(input.dependsOn !== undefined ? { dependsOn: [...new Set(input.dependsOn)] } : {}),
        ...(input.relatedPageIds !== undefined ? { relatedPageIds: [...new Set(input.relatedPageIds)] } : {}),
        ...(input.requiredCapabilities !== undefined ? { requiredCapabilities: [...new Set(input.requiredCapabilities)] } : {}),
        ...(input.blockedReason !== undefined ? { blockedReason: input.blockedReason } : {}),
        ...(nextStatus === "done" ? { finishedAt: task.finishedAt ?? now } : {}),
        // Opened again: no longer finished.
        ...(["proposed", "todo", "claimed", "in_progress", "in_review"].includes(nextStatus) ? { finishedAt: null } : {}),
        ...(nextStatus !== "blocked" && input.blockedReason === undefined ? { blockedReason: null } : {}),
        attemptCount: resetAttempts,
        updatedAt: now,
        version: task.version + 1,
      })
      .where(eq(agentTasks.id, task.id))
      .returning()
      .get();

    if (prevAssignee && (prevAssignee !== updated.assigneeAgentId || ["done", "cancelled", "todo", "blocked"].includes(updated.status))) {
      db.update(agents)
        .set({ currentTaskId: null, status: "online", updatedAt: now })
        .where(and(eq(agents.id, prevAssignee), eq(agents.currentTaskId, task.id)))
        .run();
    }

    const eventType: AgentEventType =
      prevStatus === "proposed" && updated.status === "todo" ? "task_approved" : "task_status_changed";
    logEvent(spaceId, eventType, {
      agentId: caller.type === "agent" ? caller.agentId : null,
      actorUserId: caller.type === "human" ? caller.userId : null,
      taskId: task.id,
      payload: { previousStatus: prevStatus, newStatus: updated.status, assigneeAgentId: updated.assigneeAgentId },
      now,
    });

    const info = toTaskInfo(updated);
    emitPush({
      type: updated.assigneeAgentId && updated.assigneeAgentId !== prevAssignee ? "task_assigned" : "task_updated",
      spaceId,
      taskId: updated.id,
      targetAgentId: updated.assigneeAgentId,
      summary: `Task "${updated.title}" updated (${updated.status})`,
      task: info,
    });
    return info;
  }

  // --- Messaging & Discussion ---

  function sendMessage(caller: AgentCaller, spaceId: string, input: MessageSendInput, now = new Date()): AgentMessageInfo {
    if (caller.type === "agent") {
      guardAgentAction(caller.agentId, { now });
    } else if (!atLeast(WORKSPACE_ROLE_TO_PAGE_ROLE[caller.spaceRole], "commenter")) {
      throw new HttpError(403, "forbidden", "Commenter access required to send messages.");
    }

    return withIdempotency(spaceId, caller, "message_send", input.idempotencyKey, () => {
      const settings = getSettings(spaceId);
      let taskRow: typeof agentTasks.$inferSelect | undefined;
      if (input.taskId) {
        taskRow = db.select().from(agentTasks).where(and(eq(agentTasks.id, input.taskId), eq(agentTasks.spaceId, spaceId))).get();
        if (!taskRow) throw new HttpError(404, "not_found", `Task "${input.taskId}" not found in this space.`);
      }
      if (input.toAgentId) {
        validateAgentInSpace(spaceId, input.toAgentId, "Recipient agent");
      }

      let parentMsg: typeof agentMessages.$inferSelect | undefined;
      if (input.replyToId) {
        parentMsg = db
          .select()
          .from(agentMessages)
          .where(and(eq(agentMessages.id, input.replyToId), eq(agentMessages.spaceId, spaceId)))
          .get();
        if (!parentMsg) throw new HttpError(404, "not_found", `Reply target message "${input.replyToId}" not found.`);
      }

      const id = randomUUID();
      const effectiveTaskId = input.taskId ?? parentMsg?.taskId ?? null;
      const threadId = parentMsg ? parentMsg.threadId : effectiveTaskId ? `task:${effectiveTaskId}` : id;

      // Count agent/human messages in this thread to compute `round` (§3.3, §7.4).
      const threadRoundCount =
        (
          db.$client
            .prepare("SELECT COUNT(*) AS c FROM agent_messages WHERE space_id = ? AND thread_id = ? AND from_type != 'system'")
            .get(spaceId, threadId) as { c: number } | undefined
        )?.c ?? 0;
      const nextRound = threadRoundCount + 1;

      if (caller.type === "agent") {
        if (nextRound > settings.maxThreadRounds) {
          logEvent(spaceId, "round_limit_exceeded", {
            agentId: caller.agentId,
            taskId: effectiveTaskId,
            payload: { threadId, round: nextRound, maxThreadRounds: settings.maxThreadRounds },
            now,
          });
          const sysMsg = insertSystemMessage(spaceId, {
            taskId: effectiveTaskId,
            body: `🛑 Discussion thread reached the maximum of ${settings.maxThreadRounds} rounds. Automatic agent replies are paused awaiting Lead/Human decision.`,
            now,
          });
          emitPush({
            seq: sysMsg.seq,
            type: "system_alert",
            spaceId,
            taskId: effectiveTaskId,
            targetAgentId: null,
            summary: sysMsg.body,
            message: sysMsg,
          });
          throw new HttpError(
            429,
            "round_limit_exceeded",
            `Discussion thread exceeded max rounds (${settings.maxThreadRounds}). Escalated to Lead/Human for decision.`,
          );
        }

        if (effectiveTaskId) {
          const taskMsgCount =
            (
              db.$client
                .prepare("SELECT COUNT(*) AS c FROM agent_messages WHERE space_id = ? AND task_id = ? AND from_type != 'system'")
                .get(spaceId, effectiveTaskId) as { c: number } | undefined
            )?.c ?? 0;
          if (taskMsgCount >= settings.maxTaskMessages) {
            logEvent(spaceId, "round_limit_exceeded", {
              agentId: caller.agentId,
              taskId: effectiveTaskId,
              payload: { scope: "task_messages", count: taskMsgCount, maxTaskMessages: settings.maxTaskMessages },
              now,
            });
            throw new HttpError(
              429,
              "task_message_limit_exceeded",
              `Task reached max message limit (${settings.maxTaskMessages}). Escalated to Lead/Human.`,
            );
          }
        }
      }

      // Mark open question(s) answered when replied to directly or on the same task by recipient/human!
      if (parentMsg && parentMsg.kind === "question" && !parentMsg.answeredAt) {
        db.update(agentMessages).set({ answeredAt: now }).where(eq(agentMessages.id, parentMsg.id)).run();
      } else if (effectiveTaskId && caller.type === "human") {
        db.update(agentMessages)
          .set({ answeredAt: now })
          .where(and(eq(agentMessages.taskId, effectiveTaskId), eq(agentMessages.kind, "question"), isNull(agentMessages.answeredAt)))
          .run();
      }

      const mentions = parseMentionsFromBody(spaceId, input.body, [
        ...input.mentions,
        ...(input.toAgentId ? [input.toAgentId] : []),
      ]);
      const effectiveKind =
        input.kind === "message" && mentions.length > 0 && !input.toAgentId ? "mention" : input.kind;
      const readerKey = caller.type === "agent" ? caller.agentId : `human:${caller.userId}`;
      const seq =
        ((db.$client.prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS s FROM agent_messages").get() as { s: number } | undefined)?.s ?? 1);

      const row = db
        .insert(agentMessages)
        .values({
          id,
          seq,
          spaceId,
          taskId: effectiveTaskId,
          threadId,
          fromType: caller.type,
          fromAgentId: caller.type === "agent" ? caller.agentId : null,
          fromUserId: caller.type === "human" ? caller.userId : null,
          toAgentId: input.toAgentId ?? null,
          kind: effectiveKind,
          body: input.body,
          attachmentUrl: input.attachmentUrl ?? null,
          replyToId: input.replyToId ?? null,
          mentions,
          round: nextRound,
          readBy: [readerKey],
          createdAt: now,
        })
        .returning()
        .get();

      logEvent(spaceId, "message_sent", {
        agentId: caller.type === "agent" ? caller.agentId : null,
        actorUserId: caller.type === "human" ? caller.userId : null,
        taskId: effectiveTaskId,
        payload: { messageId: row.id, kind: row.kind, toAgentId: row.toAgentId, mentions, round: row.round },
        now,
      });

      if (input.syncToPage && taskRow && taskRow.relatedPageIds.length > 0) {
        const sender = caller.type === "agent" ? caller.name : caller.userName;
        const ownerId =
          caller.type === "agent"
            ? (db.select({ ownerUserId: agents.ownerUserId }).from(agents).where(eq(agents.id, caller.agentId)).get()?.ownerUserId ??
              caller.userId)
            : caller.userId;
        postMilestoneToPageComment(spaceId, taskRow.relatedPageIds[0]!, ownerId, `[${sender} on "${taskRow.title}"]`, input.body);
      }

      const info = toMessageInfo(row);
      if (mentions.length > 1 && !row.toAgentId) {
        emitPush({
          seq: info.seq,
          type: "message_received",
          spaceId,
          taskId: effectiveTaskId,
          targetAgentId: null,
          summary: `${info.senderName}: ${info.body.slice(0, 120)}`,
          message: info,
        });
      } else {
        emitPush({
          seq: info.seq,
          type: "message_received",
          spaceId,
          taskId: effectiveTaskId,
          targetAgentId: row.toAgentId ?? (mentions.length === 1 ? mentions[0]! : null),
          summary: `${info.senderName}: ${info.body.slice(0, 120)}`,
          message: info,
        });
      }
      return info;
    });
  }

  function getInbox(
    caller: AgentCaller,
    spaceId: string,
    opts: { since?: string; limit?: number; markRead?: boolean } = {},
  ): { messages: AgentMessageInfo[]; nextCursor: string | null } {
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
    const readerKey = caller.type === "agent" ? caller.agentId : `human:${caller.userId}`;
    const cursorSeq = parseCursorSeq(opts.since);

    let rows: (typeof agentMessages.$inferSelect)[];
    if (cursorSeq !== null) {
      rows = db
        .select()
        .from(agentMessages)
        .where(and(eq(agentMessages.spaceId, spaceId), gt(agentMessages.seq, cursorSeq)))
        .orderBy(asc(agentMessages.seq))
        .limit(limit * 3)
        .all();
    } else if (opts.since) {
      const byId = db
        .select({ seq: agentMessages.seq })
        .from(agentMessages)
        .where(and(eq(agentMessages.spaceId, spaceId), eq(agentMessages.id, opts.since)))
        .get();
      if (byId) {
        rows = db
          .select()
          .from(agentMessages)
          .where(and(eq(agentMessages.spaceId, spaceId), gt(agentMessages.seq, byId.seq)))
          .orderBy(asc(agentMessages.seq))
          .limit(limit * 3)
          .all();
      } else {
        const sinceDate = new Date(opts.since);
        if (Number.isNaN(sinceDate.getTime())) throw new HttpError(400, "invalid_since", "Invalid `since` cursor or ISO timestamp.");
        rows = db
          .select()
          .from(agentMessages)
          .where(and(eq(agentMessages.spaceId, spaceId), gt(agentMessages.createdAt, sinceDate)))
          .orderBy(asc(agentMessages.seq))
          .limit(limit * 3)
          .all();
      }
    } else {
      rows = db
        .select()
        .from(agentMessages)
        .where(eq(agentMessages.spaceId, spaceId))
        .orderBy(asc(agentMessages.seq))
        .all();
    }

    const relevant = rows
      .filter((r) => {
        if (caller.type === "agent") {
          if (r.fromAgentId === caller.agentId) return false;
          const addressed = r.toAgentId === null || r.toAgentId === caller.agentId || r.mentions.includes(caller.agentId);
          if (!addressed) return false;
          if (!opts.since && r.readBy.includes(readerKey)) return false;
          return true;
        }
        if (!opts.since && r.readBy.includes(readerKey)) return false;
        return true;
      })
      .slice(0, limit);

    if (opts.markRead !== false && relevant.length > 0) {
      for (const r of relevant) {
        if (!r.readBy.includes(readerKey)) {
          db.update(agentMessages)
            .set({ readBy: [...r.readBy, readerKey] })
            .where(eq(agentMessages.id, r.id))
            .run();
          r.readBy = [...r.readBy, readerKey];
        }
      }
    }

    const names = nameMaps(spaceId);
    const messages = relevant.map((r) => toMessageInfo(r, names));
    const lastSeq = messages.length > 0 ? messages[messages.length - 1]!.seq : cursorSeq;
    return {
      messages,
      nextCursor: lastSeq !== null && lastSeq !== undefined ? `seq:${lastSeq}` : null,
    };
  }

  function getThread(
    spaceId: string,
    opts: { taskId?: string; threadId?: string; recentLimit?: number },
  ): {
    totalCount: number;
    maxRound: number;
    truncatedCount: number;
    summary: string;
    messages: AgentMessageInfo[];
  } {
    const recentLimit = Math.min(Math.max(opts.recentLimit ?? 20, 1), 100);
    const condition = opts.taskId
      ? and(eq(agentMessages.spaceId, spaceId), eq(agentMessages.taskId, opts.taskId))
      : opts.threadId
        ? and(eq(agentMessages.spaceId, spaceId), eq(agentMessages.threadId, opts.threadId))
        : and(eq(agentMessages.spaceId, spaceId), isNull(agentMessages.taskId));

    const all = db.select().from(agentMessages).where(condition).orderBy(asc(agentMessages.seq)).all();
    const names = nameMaps(spaceId);
    const maxRound = all.reduce((m, r) => Math.max(m, r.round), 0);
    const truncatedCount = Math.max(0, all.length - recentLimit);
    const older = truncatedCount > 0 ? all.slice(0, truncatedCount) : [];
    const recent = (truncatedCount > 0 ? all.slice(truncatedCount) : all).map((r) => toMessageInfo(r, names));

    let summary = `Total messages: ${all.length} (max round: ${maxRound}).`;
    if (older.length > 0) {
      const highlights = older
        .filter((m) => ["review_request", "review_result", "question", "system"].includes(m.kind))
        .slice(-5)
        .map((m) => {
          const info = toMessageInfo(m, names);
          return `- [${info.kind}] ${info.senderName}: ${info.body.replace(/\s+/g, " ").slice(0, 160)}`;
        });
      summary = [
        `${older.length} earlier message(s) omitted to prevent context bloat; showing latest ${recent.length}.`,
        highlights.length ? `Earlier key events:\n${highlights.join("\n")}` : null,
      ]
        .filter(Boolean)
        .join("\n");
    }

    return {
      totalCount: all.length,
      maxRound,
      truncatedCount,
      summary,
      messages: recent,
    };
  }

  function listEvents(
    spaceId: string,
    opts: { taskId?: string; agentId?: string; limit?: number } = {},
  ): AgentEventInfo[] {
    const limit = Math.min(Math.max(opts.limit ?? 100, 1), 500);
    const conditions = [eq(agentEvents.spaceId, spaceId)];
    if (opts.taskId) conditions.push(eq(agentEvents.taskId, opts.taskId));
    if (opts.agentId) conditions.push(eq(agentEvents.agentId, opts.agentId));
    const rows = db
      .select()
      .from(agentEvents)
      .where(and(...conditions))
      .orderBy(desc(agentEvents.createdAt))
      .limit(limit)
      .all();
    const { agentNames, userNames } = nameMaps(spaceId);
    const taskIds = [...new Set(rows.flatMap((r) => (r.taskId ? [r.taskId] : [])))];
    const taskTitles = new Map(
      taskIds.length
        ? db
            .select({ id: agentTasks.id, title: agentTasks.title })
            .from(agentTasks)
            .where(inArray(agentTasks.id, taskIds))
            .all()
            .map((t) => [t.id, t.title])
        : [],
    );
    return rows.map((r) => ({
      id: r.id,
      spaceId: r.spaceId,
      agentId: r.agentId,
      agentName: r.agentId ? (agentNames.get(r.agentId) ?? null) : null,
      actorUserId: r.actorUserId,
      actorUserName: r.actorUserId ? (userNames.get(r.actorUserId) ?? null) : null,
      taskId: r.taskId,
      taskTitle: r.taskId ? (taskTitles.get(r.taskId) ?? null) : null,
      eventType: r.eventType,
      payload: r.payload,
      createdAt: r.createdAt.toISOString(),
    }));
  }

  // --- Context Pack (§4.4, §7.6) ---

  function buildContextPack(spaceId: string, taskId: string, recentMessages = 10): AgentContextPack {
    const taskRow = db.select().from(agentTasks).where(and(eq(agentTasks.id, taskId), eq(agentTasks.spaceId, spaceId))).get();
    if (!taskRow) throw notFound();
    const settings = getSettings(spaceId);
    const names = nameMaps(spaceId);
    const task = toTaskInfo(taskRow, names);

    const dependencies = taskRow.dependsOn.length
      ? db
          .select()
          .from(agentTasks)
          .where(and(eq(agentTasks.spaceId, spaceId), inArray(agentTasks.id, taskRow.dependsOn)))
          .all()
          .map((d) => ({
            id: d.id,
            title: d.title,
            status: d.status,
            branch: d.branch,
            prUrl: d.prUrl,
            resultSummary: d.resultSummary,
          }))
      : [];

    const relatedPages = taskRow.relatedPageIds.length
      ? db
          .select()
          .from(pages)
          .where(and(eq(pages.workspaceId, spaceId), inArray(pages.id, taskRow.relatedPageIds), isNull(pages.deletedAt)))
          .all()
          .map((p) => {
            const md = p.contentJson
              ? toMarkdown(p.contentJson as ProseMirrorNode, { file: () => null, page: (id) => `/page/${id}` })
              : (p.contentText ?? "");
            const limit = 2000;
            return {
              id: p.id,
              title: p.title,
              icon: p.icon,
              excerpt: md.slice(0, limit),
              truncated: md.length > limit,
            };
          })
      : [];

    const allTaskMsgs = db
      .select()
      .from(agentMessages)
      .where(and(eq(agentMessages.spaceId, spaceId), eq(agentMessages.taskId, taskId)))
      .orderBy(asc(agentMessages.seq))
      .all();

    const maxRoundsSeen = allTaskMsgs.reduce((m, r) => Math.max(m, r.round), 0);
    const latestReview = [...allTaskMsgs].reverse().find((m) => m.kind === "review_result");
    const openQuestions = allTaskMsgs
      .filter((m) => m.kind === "question" && !m.answeredAt)
      .map((m) => toMessageInfo(m, names));
    const boundedLimit = Math.min(Math.max(recentMessages, 1), 25);
    const recent = allTaskMsgs.slice(-boundedLimit).map((m) => toMessageInfo(m, names));

    return {
      securityBoundary: AGENT_SECURITY_BOUNDARY,
      rules: settings.rules,
      generatedAt: new Date().toISOString(),
      task,
      dependencies,
      relatedPages,
      discussionSummary: {
        totalMessages: allTaskMsgs.length,
        maxRoundsSeen,
        maxThreadRounds: settings.maxThreadRounds,
        latestReviewFeedback: latestReview?.body ?? null,
        openQuestions,
        recentMessages: recent,
      },
    };
  }

  // --- Page Comment @agent Bridge (§3.5, §9.7) ---

  function onPageCommentAdded(opts: { pageId: string; threadId: string; authorId: string; body: string; now?: Date }) {
    const page = db.select({ workspaceId: pages.workspaceId, title: pages.title }).from(pages).where(eq(pages.id, opts.pageId)).get();
    if (!page) return [];
    const mentionedAgentIds = parseMentionsFromBody(page.workspaceId, opts.body);
    if (!mentionedAgentIds.length) return [];

    const now = opts.now ?? new Date();
    const author = db.select({ name: users.name }).from(users).where(eq(users.id, opts.authorId)).get();
    const delivered: AgentMessageInfo[] = [];

    for (const agentId of mentionedAgentIds) {
      const seq =
        ((db.$client.prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS s FROM agent_messages").get() as { s: number } | undefined)?.s ?? 1);
      const id = randomUUID();
      const row = db
        .insert(agentMessages)
        .values({
          id,
          seq,
          spaceId: page.workspaceId,
          taskId: null,
          threadId: `comment:${opts.threadId}`,
          fromType: "human",
          fromUserId: opts.authorId,
          toAgentId: agentId,
          kind: "mention",
          body: `[Page comment on "${page.title || "Untitled"}" (/page/${opts.pageId})]\n${opts.body}`.slice(0, 19_500),
          mentions: [agentId],
          round: 1,
          pageId: opts.pageId,
          commentThreadId: opts.threadId,
          readBy: [`human:${opts.authorId}`],
          createdAt: now,
        })
        .returning()
        .get();

      logEvent(page.workspaceId, "message_sent", {
        actorUserId: opts.authorId,
        agentId,
        payload: { source: "page_comment", pageId: opts.pageId, commentThreadId: opts.threadId, authorName: author?.name ?? null },
        now,
      });

      const info = toMessageInfo(row);
      delivered.push(info);
      emitPush({
        seq: info.seq,
        type: "message_received",
        spaceId: page.workspaceId,
        taskId: null,
        targetAgentId: agentId,
        summary: `Page comment mention from ${info.senderName} on "${page.title || "Untitled"}"`,
        message: info,
      });
    }
    return delivered;
  }

  // --- Watchdog: Heartbeat Timeouts (§7.2) & Question Escalation (§7.4, §7.7) ---

  function sweepTimeouts(now = new Date()): { timedOutAgents: string[]; escalatedQuestions: string[] } {
    const timedOutAgents: string[] = [];
    const escalatedQuestions: string[] = [];
    const nowMs = now.getTime();

    const liveAgents = db
      .select()
      .from(agents)
      .where(and(inArray(agents.status, ["online", "busy"]), isNull(agents.revokedAt)))
      .all();

    const settingsCache = new Map<string, SpaceAgentSettings>();
    const settingsOf = (spaceId: string) => {
      let s = settingsCache.get(spaceId);
      if (!s) settingsCache.set(spaceId, (s = getSettings(spaceId)));
      return s;
    };

    for (const agent of liveAgents) {
      const settings = settingsOf(agent.spaceId);
      const lastSeen = (agent.lastHeartbeatAt ?? agent.updatedAt).getTime();
      if (nowMs - lastSeen <= settings.heartbeatTimeoutSec * 1000) continue;

      timedOutAgents.push(agent.id);
      db.update(agents)
        .set({ status: "offline", currentTaskId: null, updatedAt: now })
        .where(eq(agents.id, agent.id))
        .run();

      const orphaned = db
        .select()
        .from(agentTasks)
        .where(and(eq(agentTasks.assigneeAgentId, agent.id), inArray(agentTasks.status, ["claimed", "in_progress"])))
        .all();

      for (const t of orphaned) {
        const reason = `Agent "${agent.name}" heartbeat timed out (> ${settings.heartbeatTimeoutSec}s)`;
        db.update(agentTasks)
          .set({ status: "blocked", blockedReason: reason, updatedAt: now, version: t.version + 1 })
          .where(eq(agentTasks.id, t.id))
          .run();
      }

      logEvent(agent.spaceId, "heartbeat_timeout", {
        agentId: agent.id,
        payload: {
          name: agent.name,
          heartbeatTimeoutSec: settings.heartbeatTimeoutSec,
          blockedTaskIds: orphaned.map((t) => t.id),
        },
        now,
      });

      const leadIds = db
        .select({ id: agents.id })
        .from(agents)
        .where(and(eq(agents.spaceId, agent.spaceId), eq(agents.role, "lead"), isNull(agents.revokedAt)))
        .all()
        .map((a) => a.id);

      const sysMsg = insertSystemMessage(agent.spaceId, {
        taskId: orphaned[0]?.id ?? null,
        mentions: leadIds,
        body: orphaned.length
          ? `⏱️ Agent **${agent.name}** went offline (no heartbeat for ${settings.heartbeatTimeoutSec}s). Active task(s) moved to **blocked**: ${orphaned.map((t) => `"${t.title}"`).join(", ")}. Lead may reassign.`
          : `⏱️ Agent **${agent.name}** marked offline (no heartbeat for ${settings.heartbeatTimeoutSec}s).`,
        now,
      });
      emitPush({
        seq: sysMsg.seq,
        type: "system_alert",
        spaceId: agent.spaceId,
        taskId: orphaned[0]?.id ?? null,
        targetAgentId: null,
        summary: sysMsg.body,
        message: sysMsg,
      });
    }

    // Unanswered `question` messages past questionTimeoutSec escalate and block waiting tasks (§7.4, §7.7).
    const openQuestions = db
      .select()
      .from(agentMessages)
      .where(and(eq(agentMessages.kind, "question"), isNull(agentMessages.answeredAt)))
      .all();

    for (const q of openQuestions) {
      const settings = settingsOf(q.spaceId);
      if (nowMs - q.createdAt.getTime() <= settings.questionTimeoutSec * 1000) continue;

      escalatedQuestions.push(q.id);
      db.update(agentMessages).set({ answeredAt: now }).where(eq(agentMessages.id, q.id)).run();
      if (q.taskId) {
        const t = db.select().from(agentTasks).where(eq(agentTasks.id, q.taskId)).get();
        if (t && ["claimed", "in_progress"].includes(t.status)) {
          db.update(agentTasks)
            .set({
              status: "blocked",
              blockedReason: `Question/approval timed out after ${settings.questionTimeoutSec}s: ${q.body.slice(0, 120)}`,
              updatedAt: now,
              version: t.version + 1,
            })
            .where(eq(agentTasks.id, t.id))
            .run();
        }
      }
      logEvent(q.spaceId, "question_escalated", {
        agentId: q.fromAgentId,
        taskId: q.taskId,
        payload: { messageId: q.id, questionTimeoutSec: settings.questionTimeoutSec },
        now,
      });
      const sysMsg = insertSystemMessage(q.spaceId, {
        taskId: q.taskId,
        body: `⏰ Unanswered question timed out after ${settings.questionTimeoutSec}s and was escalated${q.taskId ? " (task moved to blocked)" : ""}.`,
        now,
      });
      emitPush({
        seq: sysMsg.seq,
        type: "system_alert",
        spaceId: q.spaceId,
        taskId: q.taskId,
        targetAgentId: null,
        summary: sysMsg.body,
        message: sysMsg,
      });
    }

    return { timedOutAgents, escalatedQuestions };
  }

  // --- SSE & WebSocket Push Subscription + Cursor Catch-up (§7.1) ---

  function subscribeStream(opts: {
    spaceId: string;
    agentId: string | null;
    cursor?: string | null;
    send: (event: AgentStreamPushEvent) => void;
    close: () => void;
  }): () => void {
    const cursorSeq = parseCursorSeq(opts.cursor);
    if (cursorSeq !== null) {
      // Replay missed messages from SQLite (survives server restarts) + any non-message push events in buffer.
      const missedMsgs = db
        .select()
        .from(agentMessages)
        .where(and(eq(agentMessages.spaceId, opts.spaceId), gt(agentMessages.seq, cursorSeq)))
        .orderBy(asc(agentMessages.seq))
        .limit(200)
        .all();
      const names = nameMaps(opts.spaceId);
      const sentSeqs = new Set<number>();
      for (const m of missedMsgs) {
        if (opts.agentId && m.fromAgentId === opts.agentId) continue;
        if (opts.agentId && m.toAgentId && m.toAgentId !== opts.agentId && !m.mentions.includes(opts.agentId)) continue;
        const msgInfo = toMessageInfo(m, names);
        sentSeqs.add(m.seq);
        opts.send({
          seq: m.seq,
          cursor: `seq:${m.seq}`,
          type: "message_received",
          spaceId: opts.spaceId,
          taskId: m.taskId,
          targetAgentId: m.toAgentId,
          summary: `${msgInfo.senderName}: ${msgInfo.body.slice(0, 120)}`,
          message: msgInfo,
          createdAt: msgInfo.createdAt,
        });
      }
      for (const ev of pushBuffer) {
        if (ev.spaceId !== opts.spaceId || ev.seq <= cursorSeq || sentSeqs.has(ev.seq)) continue;
        if (opts.agentId && ev.targetAgentId && ev.targetAgentId !== opts.agentId) continue;
        opts.send(ev);
      }
    }

    const sub: StreamSubscriber = {
      spaceId: opts.spaceId,
      agentId: opts.agentId,
      send: opts.send,
      close: opts.close,
    };
    subscribers.add(sub);
    return () => {
      subscribers.delete(sub);
    };
  }

  function connectSse(opts: { spaceId: string; agentId: string | null; cursor?: string | null; res: ServerResponse }): () => void {
    return subscribeStream({
      spaceId: opts.spaceId,
      agentId: opts.agentId,
      cursor: opts.cursor,
      send: (event) => {
        opts.res.write(`id: ${event.cursor}\nevent: agent_event\ndata: ${JSON.stringify(event)}\n\n`);
      },
      close: () => opts.res.end(),
    });
  }

  function start() {
    if (watchdogTimer) return;
    watchdogTimer = setInterval(() => {
      try {
        sweepTimeouts();
      } catch (err) {
        app.log.warn({ err }, "Agent timeout sweep failed");
      }
    }, 15_000);
    watchdogTimer.unref();
  }

  function stop() {
    if (watchdogTimer) {
      clearInterval(watchdogTimer);
      watchdogTimer = null;
    }
    for (const sub of subscribers) {
      try {
        sub.close();
      } catch {
        // Ignore on shutdown.
      }
    }
    subscribers.clear();
  }

  return {
    getSettings,
    updateSettings,
    createAgentToken,
    connectAgent,
    revokeAgentToken,
    updateAgentByHuman,
    registerAgent,
    heartbeatAgent,
    listAgents,
    whoami,
    createTask,
    proposeTask,
    listTasks,
    getTask,
    claimTask,
    acceptHandoff,
    updateTaskProgress,
    submitTask,
    reviewTask,
    blockTask,
    unblockTask,
    handoffTask,
    updateTaskByHumanOrLead,
    sendMessage,
    getInbox,
    getThread,
    listEvents,
    buildContextPack,
    onPageCommentAdded,
    sweepTimeouts,
    subscribeStream,
    connectSse,
    start,
    stop,
  };
}

export type AgentCollaboration = ReturnType<typeof createAgentCollaboration>;

/** Resolves the caller of a space-scoped agent collaboration route, enforcing workspace permissions and token scopes. */
export function resolveSpaceCaller(
  app: FastifyInstance,
  req: { user: { id: string; name: string } | null; tokenScope: { agentId?: string; agentRole?: AgentRole; workspaceIds: string[] } | null },
  spaceId: string,
): AgentCaller {
  if (!req.user) throw new HttpError(401, "unauthorized", "Authentication required.");
  if (req.tokenScope?.agentId) {
    if (!req.tokenScope.workspaceIds.includes(spaceId)) throw notFound();
    const row = app.db.select().from(agents).where(and(eq(agents.id, req.tokenScope.agentId), isNull(agents.revokedAt))).get();
    if (!row || row.spaceId !== spaceId) throw notFound();
    return {
      type: "agent",
      agentId: row.id,
      userId: req.user.id,
      spaceId: row.spaceId,
      role: row.role,
      name: row.name,
    };
  }
  const role = getWorkspaceRole(app.db, req.user.id, spaceId);
  if (!role) throw notFound();
  return {
    type: "human",
    userId: req.user.id,
    userName: req.user.name,
    spaceRole: role,
  };
}
