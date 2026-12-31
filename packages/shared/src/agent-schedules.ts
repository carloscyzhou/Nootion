import { z } from "zod";
import { dayIn, nextOccurrence } from "./recurrence.js";

/** Maximum character length for rules text (mirrors AGENT_MAX_BODY_CHARS). */
const MAX_RULES_CHARS = 50_000;

export const AGENT_SCHEDULE_KINDS = ["once", "recurring"] as const;
export type AgentScheduleKind = (typeof AGENT_SCHEDULE_KINDS)[number];

export const AGENT_SCHEDULE_FREQUENCIES = ["interval", "daily", "weekly", "monthly"] as const;
export type AgentScheduleFrequency = (typeof AGENT_SCHEDULE_FREQUENCIES)[number];

export const AGENT_SCHEDULE_TARGET_TYPES = ["self", "chat", "task"] as const;
export type AgentScheduleTargetType = (typeof AGENT_SCHEDULE_TARGET_TYPES)[number];

export const AGENT_SCHEDULE_STATUSES = ["active", "paused", "completed", "cancelled", "failed"] as const;
export type AgentScheduleStatus = (typeof AGENT_SCHEDULE_STATUSES)[number];

export const AGENT_SCHEDULE_RUN_STATUSES = ["running", "succeeded", "deferred_offline", "deferred_quota", "failed", "skipped"] as const;
export type AgentScheduleRunStatus = (typeof AGENT_SCHEDULE_RUN_STATUSES)[number];

export const AGENT_RULE_SCOPES = ["global", "project"] as const;
export type AgentRuleScope = (typeof AGENT_RULE_SCOPES)[number];

export const AGENT_RULE_EDIT_MODES = ["replace", "append", "patch"] as const;
export type AgentRuleEditMode = (typeof AGENT_RULE_EDIT_MODES)[number];

export const AGENT_RULE_VERSION_MODES = ["replace", "append", "patch", "restore"] as const;
export type AgentRuleVersionMode = (typeof AGENT_RULE_VERSION_MODES)[number];

export const AGENT_RULE_SOURCE_KINDS = ["web", "chat", "task", "mcp"] as const;
export type AgentRuleSourceKind = (typeof AGENT_RULE_SOURCE_KINDS)[number];

/** Server-verifiable human provenance sources accepted for token/MCP rule writes and rollbacks. */
export const AGENT_RULE_AUTH_SOURCE_KINDS = ["chat", "task"] as const;
export type AgentRuleAuthSourceKind = (typeof AGENT_RULE_AUTH_SOURCE_KINDS)[number];

/** Validates an IANA time zone identifier via Intl.DateTimeFormat. */
export function isValidTimeZone(tz: string): boolean {
  if (!tz || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export interface ScheduleTimingSpec {
  kind: AgentScheduleKind;
  runAt: Date | string | null;
  frequency: AgentScheduleFrequency | null;
  intervalValue: number;
  weekdays: number[];
  monthDay: number;
  time: string;
  timeZone: string;
}

/**
 * Computes the next scheduled UTC instant strictly after `after` (or `runAt` for a future one-shot schedule).
 * Never emits burst catch-up instants: recurring schedules always advance strictly past `after`.
 */
export function computeNextScheduleRun(spec: ScheduleTimingSpec, after = new Date()): Date | null {
  if (!isValidTimeZone(spec.timeZone)) return null;
  if (spec.kind === "once") {
    if (!spec.runAt) return null;
    const at = spec.runAt instanceof Date ? spec.runAt : new Date(spec.runAt);
    if (Number.isNaN(at.getTime())) return null;
    return at > after ? at : null;
  }
  const freq = spec.frequency;
  if (!freq) return null;
  const interval = Math.max(1, Math.floor(spec.intervalValue || 1));
  if (freq === "interval") {
    // Align to whole seconds after `after` by adding `interval` minutes.
    return new Date(after.getTime() + interval * 60_000);
  }
  const startDate = dayIn(after, spec.timeZone);
  const weekdays = freq === "weekly" ? [...new Set(spec.weekdays)].filter((d) => d >= 0 && d <= 6) : [];
  if (freq === "weekly" && !weekdays.length) return null;
  return nextOccurrence(
    {
      frequency: freq,
      interval: Math.min(52, interval),
      weekdays,
      monthDay: Math.min(31, Math.max(1, spec.monthDay || 1)),
      time: spec.time || "09:00",
      timeZone: spec.timeZone,
      startDate,
      parentId: null,
      dateProperty: null,
      enabled: true,
    },
    after,
  );
}

const timeSchema = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Time must be HH:mm (00:00–23:59).");
const tzSchema = z.string().trim().min(1).max(64).refine(isValidTimeZone, "Invalid IANA time zone.");
const isoDateTime = z.string().refine((v) => !Number.isNaN(Date.parse(v)), "Invalid ISO 8601 timestamp.");

export const agentScheduleCreateInput = z
  .object({
    title: z.string().trim().min(1).max(200),
    prompt: z.string().trim().max(4000).default(""),
    kind: z.enum(AGENT_SCHEDULE_KINDS),
    runAt: isoDateTime.nullable().optional(),
    frequency: z.enum(AGENT_SCHEDULE_FREQUENCIES).nullable().optional(),
    intervalValue: z.number().int().min(1).max(10080).default(1),
    weekdays: z.array(z.number().int().min(0).max(6)).max(7).default([]),
    monthDay: z.number().int().min(1).max(31).default(1),
    time: timeSchema.default("09:00"),
    timeZone: tzSchema.default("UTC"),
    targetType: z.enum(AGENT_SCHEDULE_TARGET_TYPES),
    targetAgentId: z.string().min(1).max(64).nullable().optional(),
    targetChatId: z.string().min(1).max(64).nullable().optional(),
    targetTaskId: z.string().min(1).max(64).nullable().optional(),
    projectId: z.string().min(1).max(64).nullable().optional(),
    maxRetries: z.number().int().min(1).max(20).default(3),
    idempotencyKey: z.string().trim().min(1).max(128).optional(),
  })
  .superRefine((v, ctx) => {
    if (v.kind === "once" && !v.runAt) {
      ctx.addIssue({ code: "custom", path: ["runAt"], message: "One-shot schedules require runAt." });
    }
    if (v.kind === "recurring" && !v.frequency) {
      ctx.addIssue({ code: "custom", path: ["frequency"], message: "Recurring schedules require frequency." });
    }
    if (v.kind === "recurring" && v.frequency === "weekly" && v.weekdays.length === 0) {
      ctx.addIssue({ code: "custom", path: ["weekdays"], message: "Weekly schedules require at least one weekday (0–6)." });
    }
    if (v.kind === "recurring" && v.frequency && v.frequency !== "interval" && v.intervalValue > 52) {
      ctx.addIssue({ code: "custom", path: ["intervalValue"], message: "Interval for daily/weekly/monthly schedules must be 1–52." });
    }
    if (v.targetType === "chat" && !v.targetChatId) {
      ctx.addIssue({ code: "custom", path: ["targetChatId"], message: "Chat target requires targetChatId." });
    }
    if (v.targetType === "task" && !v.targetTaskId) {
      ctx.addIssue({ code: "custom", path: ["targetTaskId"], message: "Task target requires targetTaskId." });
    }
  });
export type AgentScheduleCreateInput = z.infer<typeof agentScheduleCreateInput>;

export const agentScheduleUpdateInput = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  prompt: z.string().trim().max(4000).optional(),
  kind: z.enum(AGENT_SCHEDULE_KINDS).optional(),
  runAt: isoDateTime.nullable().optional(),
  frequency: z.enum(AGENT_SCHEDULE_FREQUENCIES).nullable().optional(),
  intervalValue: z.number().int().min(1).max(10080).optional(),
  weekdays: z.array(z.number().int().min(0).max(6)).max(7).optional(),
  monthDay: z.number().int().min(1).max(31).optional(),
  time: timeSchema.optional(),
  timeZone: tzSchema.optional(),
  targetType: z.enum(AGENT_SCHEDULE_TARGET_TYPES).optional(),
  targetAgentId: z.string().min(1).max(64).nullable().optional(),
  targetChatId: z.string().min(1).max(64).nullable().optional(),
  targetTaskId: z.string().min(1).max(64).nullable().optional(),
  projectId: z.string().min(1).max(64).nullable().optional(),
  maxRetries: z.number().int().min(1).max(20).optional(),
  expectedVersion: z.number().int().min(1).optional(),
});
export type AgentScheduleUpdateInput = z.infer<typeof agentScheduleUpdateInput>;

export const agentScheduleResumeInput = z.object({
  runAt: isoDateTime.nullable().optional(),
});
export type AgentScheduleResumeInput = z.infer<typeof agentScheduleResumeInput>;

export const agentScheduleListQuery = z.object({
  status: z.enum(AGENT_SCHEDULE_STATUSES).optional(),
  targetType: z.enum(AGENT_SCHEDULE_TARGET_TYPES).optional(),
  projectId: z.string().min(1).max(64).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(100),
  offset: z.coerce.number().int().min(0).default(0),
});
export type AgentScheduleListQuery = z.infer<typeof agentScheduleListQuery>;

export const agentScheduleRunsQuery = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});
export type AgentScheduleRunsQuery = z.infer<typeof agentScheduleRunsQuery>;

export interface AgentScheduleInfo {
  id: string;
  spaceId: string;
  ownerUserId: string;
  projectId: string | null;
  projectName: string | null;
  createdByType: "human" | "agent";
  createdById: string;
  createdByName: string;
  title: string;
  prompt: string;
  kind: AgentScheduleKind;
  runAt: string | null;
  frequency: AgentScheduleFrequency | null;
  intervalValue: number;
  weekdays: number[];
  monthDay: number;
  time: string;
  timeZone: string;
  targetType: AgentScheduleTargetType;
  targetAgentId: string | null;
  targetAgentName: string | null;
  targetChatId: string | null;
  targetChatTitle: string | null;
  targetTaskId: string | null;
  targetTaskTitle: string | null;
  status: AgentScheduleStatus;
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastRunStatus: AgentScheduleRunStatus | null;
  lastError: string | null;
  runCount: number;
  consecutiveFailures: number;
  maxRetries: number;
  deferredUntil: string | null;
  version: number;
  pausedAt: string | null;
  cancelledAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AgentScheduleRunInfo {
  id: string;
  scheduleId: string;
  spaceId: string;
  triggerKey: string;
  scheduledFor: string;
  startedAt: string;
  finishedAt: string | null;
  status: AgentScheduleRunStatus;
  attempts: number;
  targetType: AgentScheduleTargetType;
  targetId: string | null;
  deliveryId: string | null;
  summary: string | null;
  error: string | null;
}

// --- Rules Read / Authorized Edit / Version History & Rollback ---

export const agentRuleSourceSchema = z.object({
  kind: z.enum(AGENT_RULE_SOURCE_KINDS),
  chatId: z.string().min(1).max(64).optional(),
  taskId: z.string().min(1).max(64).optional(),
  messageId: z.string().min(1).max(64).optional(),
});
export type AgentRuleSource = z.infer<typeof agentRuleSourceSchema>;

export const agentRulesReadQuery = z
  .object({
    scope: z.enum(AGENT_RULE_SCOPES).default("global"),
    projectId: z.string().min(1).max(64).optional(),
    includeHistory: z.coerce.boolean().default(false),
    historyLimit: z.coerce.number().int().min(1).max(50).default(10),
  })
  .superRefine((v, ctx) => {
    if (v.scope === "project" && !v.projectId) {
      ctx.addIssue({ code: "custom", path: ["projectId"], message: "Project scope requires projectId." });
    }
  });
export type AgentRulesReadQuery = z.infer<typeof agentRulesReadQuery>;

export const agentRulesUpdateInput = z
  .object({
    scope: z.enum(AGENT_RULE_SCOPES),
    projectId: z.string().min(1).max(64).nullable().optional(),
    mode: z.enum(AGENT_RULE_EDIT_MODES).default("append"),
    content: z.string().max(MAX_RULES_CHARS),
    match: z.string().min(1).max(MAX_RULES_CHARS).optional(),
    expectedVersion: z.number().int().min(1).optional(),
    reason: z.string().trim().max(500).default(""),
    source: agentRuleSourceSchema.optional(),
    userConfirmed: z.boolean().optional(),
  })
  .superRefine((v, ctx) => {
    if (v.scope === "project" && !v.projectId) {
      ctx.addIssue({ code: "custom", path: ["projectId"], message: "Project scope requires projectId." });
    }
    if (v.mode === "append" && !v.content.trim()) {
      ctx.addIssue({ code: "custom", path: ["content"], message: "Appended rule content cannot be empty." });
    }
    if (v.mode === "patch" && !v.match) {
      ctx.addIssue({ code: "custom", path: ["match"], message: "Patch mode requires match text." });
    }
  });
export type AgentRulesUpdateInput = z.infer<typeof agentRulesUpdateInput>;

export const agentRulesHistoryQuery = z
  .object({
    scope: z.enum(AGENT_RULE_SCOPES).default("global"),
    projectId: z.string().min(1).max(64).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(20),
    offset: z.coerce.number().int().min(0).default(0),
  })
  .superRefine((v, ctx) => {
    if (v.scope === "project" && !v.projectId) {
      ctx.addIssue({ code: "custom", path: ["projectId"], message: "Project scope requires projectId." });
    }
  });
export type AgentRulesHistoryQuery = z.infer<typeof agentRulesHistoryQuery>;

export const agentRulesRestoreInput = z
  .object({
    scope: z.enum(AGENT_RULE_SCOPES),
    projectId: z.string().min(1).max(64).nullable().optional(),
    targetVersion: z.number().int().min(1),
    expectedVersion: z.number().int().min(1).optional(),
    reason: z.string().trim().max(500).default(""),
    source: agentRuleSourceSchema.optional(),
    userConfirmed: z.boolean().optional(),
  })
  .superRefine((v, ctx) => {
    if (v.scope === "project" && !v.projectId) {
      ctx.addIssue({ code: "custom", path: ["projectId"], message: "Project scope requires projectId." });
    }
  });
export type AgentRulesRestoreInput = z.infer<typeof agentRulesRestoreInput>;

export interface AgentRuleVersionInfo {
  id: string;
  spaceId: string;
  scope: AgentRuleScope;
  projectId: string | null;
  version: number;
  previousVersion: number | null;
  previousContent: string;
  content: string;
  mode: AgentRuleVersionMode;
  actorType: "human" | "agent";
  actorUserId: string | null;
  actorAgentId: string | null;
  actorName: string;
  sourceKind: AgentRuleSourceKind;
  sourceId: string | null;
  sourceMessageId: string | null;
  reason: string;
  restoredFromVersion: number | null;
  createdAt: string;
}

export interface AgentRulesSnapshot {
  spaceId: string;
  scope: AgentRuleScope;
  projectId: string | null;
  projectName: string | null;
  rules: string;
  version: number;
  hash: string;
  canEdit: boolean;
  updatedAt: string;
  history?: AgentRuleVersionInfo[];
}
