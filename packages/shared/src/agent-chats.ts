import { z } from "zod";
import { AGENT_TASK_PRIORITIES, TASK_STALLED_MS, effortSchema, modelSchema, toolUseInputSchema, type AgentMessageInfo, type AgentToolUse, type AgentUnresponsiveInfo } from "./agents.js";

/** Without substantive progress on an active chat turn for this long, proactively alert the user. */
export const CHAT_STALLED_MS = TASK_STALLED_MS;

/** Live or persisted thinking & tool call trace for a conversation turn. */
export interface AgentChatActivity {
  at: string;
  /** Timestamp of the last substantive progress (tool/thinking/plan update) in this turn. */
  progressAt?: string;
  /** Timestamp of the last ordinary liveness/heartbeat ping (does not clear stall). */
  heartbeatAt?: string;
  /** Non-null while this turn is flagged unresponsive; cleared when progress resumes or turn settles. */
  unresponsive?: AgentUnresponsiveInfo | null;
  tools: AgentToolUse[];
  /** The user/wakeup message currently being answered by this live trace. */
  replyToId?: string;
}

export const agentChatActivityInput = z.object({
  at: z.string().datetime({ offset: true }),
  progressAt: z.string().datetime({ offset: true }).optional(),
  substantive: z.boolean().optional(),
  tools: z.array(toolUseInputSchema).max(60).default([]),
  last: z.boolean().default(false),
  messageId: z.string().trim().min(1).max(64).optional(),
  replyToId: z.string().trim().min(1).max(64).optional(),
});
export type AgentChatActivityInput = z.infer<typeof agentChatActivityInput>;

/** A conversation of a person with one of their agents, about a project or, without one, about all tasks. */
export interface AgentChatInfo {
  readOnly?: boolean;
  id: string;
  spaceId: string;
  projectId: string | null;
  title: string;
  agentId: string | null;
  backupAgentId?: string | null;
  backupModel?: string;
  backupEffort?: string;
  /** Empty: as the agent is set. */
  model: string;
  effort: string;
  /** What was said before, in short, since it was too long to be read again every time. */
  summary: string;
  summarizedSeq: number;
  archived?: boolean;
  /** An answer is on its way. */
  waiting: boolean;
  /** Number of dispatched tasks from this conversation currently running (claimed / in_progress). */
  runningTasksCount?: number;
  /** Unfinished tasks dispatched from this conversation, supplied by the list endpoint. */
  openTaskIds?: string[];
  /** Total tokens spent in this conversation so far. */
  tokensUsed?: number;
  /** Brief live progress/status text while the agent is actively answering. */
  liveStatus?: string | null;
  /** Number of tool/thinking events in the active turn. */
  liveToolCount?: number;
  /** Timestamp of the last substantive progress in the active waiting turn. */
  lastProgressAt?: string | null;
  /** Active unresponsive alert info while waiting without substantive progress. */
  unresponsive?: AgentUnresponsiveInfo | null;
  createdAt: string;
  updatedAt: string;
}

/** Sums up all that was said before: a command of a conversation, carried out by whoever runs the agent. */
export const CHAT_COMPACT = "/compact";
/** Prefix for system messages that automatically wake up the originating chat agent when a dispatched task blocks or completes. */
export const CHAT_WAKEUP_PREFIX = "wake-";

/**
 * The messages of a person (or automatic task wakeups) that still get an answer, oldest first: an answer settles its
 * question and all before it. That a message was received, or a static receipt, is no answer.
 */
export function unanswered<T extends Pick<AgentMessageInfo, "id" | "seq" | "fromType" | "kind" | "replyToId">>(messages: T[]): T[] {
  const seqOf = new Map(messages.map((m) => [m.id, m.seq]));
  const settled = Math.max(
    0,
    ...messages
      .filter((m) => m.fromType === "agent" && m.kind !== "status_update" && !m.id.startsWith("rcpt-") && !m.id.startsWith(CHAT_WAKEUP_PREFIX))
      .map((m) => (m.replyToId ? (seqOf.get(m.replyToId) ?? 0) : m.seq)),
  );
  return messages.filter((m) => (m.fromType === "human" || m.id.startsWith(CHAT_WAKEUP_PREFIX)) && m.seq > settled).sort((a, b) => a.seq - b.seq);
}

const id = z.string().trim().min(1).max(64);

export const agentChatInput = z.object({
  projectId: id.nullable().default(null),
  title: z.string().trim().max(120).default(""),
  agentId: id,
  backupAgentId: id.nullable().optional(),
  backupModel: modelSchema.default(""),
  backupEffort: effortSchema.default(""),
  model: modelSchema.default(""),
  effort: effortSchema.default(""),
});
export const agentChatUpdateInput = z.object({
  title: z.string().trim().min(1).max(120).optional(),
  agentId: id.optional(),
  backupAgentId: id.nullable().optional(),
  backupModel: modelSchema.optional(),
  backupEffort: effortSchema.optional(),
  model: modelSchema.optional(),
  effort: effortSchema.optional(),
  archived: z.boolean().optional(),
});

export const agentChatMessageInput = z
  .object({
    body: z.string().trim().max(20_000).default(""),
    fileIds: z.array(id).max(20).default([]),
    /** Said over again from this message of one's own on: it and what came after it go. */
    replaceId: id.optional(),
    /** While another message is being answered: after it, or instead of it. */
    mode: z.enum(["queue", "interrupt"]).default("queue"),
    /** Client-generated key so retries after a dropped response return the already-saved message. */
    idempotencyKey: z.string().trim().min(1).max(128).optional(),
  })
  .refine((m) => m.body || m.fileIds.length, { message: "Empty message" });

export const agentChatQueueInput = z.object({
  action: z.enum(["remove", "reorder", "promote"]),
  messageId: id,
  direction: z.enum(["up", "down"]).optional(),
});
export type AgentChatQueueInput = z.infer<typeof agentChatQueueInput>;

export const agentChatRecallInput = z.object({
  messageId: id,
});
export type AgentChatRecallInput = z.infer<typeof agentChatRecallInput>;

export const agentChatSummaryInput = z.object({ summary: z.string().trim().min(1).max(12_000), seq: z.number().int().min(0) });

/** What an agent can do with its answer, besides saying something (CHAT_ACTIONS). */
export const agentChatActionsInput = z.object({
  /** The message it answers: what is asked for twice is done once. */
  messageId: id,
  tasks: z
    .array(
      z.object({
        title: z.string().trim().min(1).max(300),
        description: z.string().trim().max(20_000).default(""),
        acceptance: z.string().trim().max(10_000).default(""),
        /** Names, the one that fits best first: with little left of its plan, the next one does it. */
        agents: z.array(z.string().trim().min(1).max(120)).max(8).default([]),
        model: modelSchema.optional(),
        effort: effortSchema.optional(),
        priority: z.enum(AGENT_TASK_PRIORITIES).default("medium"),
        /** Numbers in this list, from 1, of tasks before it. */
        after: z.array(z.number().int().min(1)).max(20).default([]),
        why: z.string().trim().max(300).default(""),
      }),
    )
    .max(12)
    .default([]),
  /** Modify, steer, add requirements to, or reopen/continue existing tasks (including recently completed ones) instead of creating new tasks. */
  taskUpdates: z
    .array(
      z.object({
        taskId: id,
        title: z.string().trim().min(1).max(300).optional(),
        description: z.string().trim().max(20_000).optional(),
        appendDescription: z.string().trim().max(10_000).optional(),
        acceptance: z.string().trim().max(10_000).optional(),
        appendAcceptance: z.string().trim().max(5_000).optional(),
        priority: z.enum(AGENT_TASK_PRIORITIES).optional(),
        /** Steering or follow-up message posted into the task thread (immediately interrupts active execution). */
        message: z.string().trim().max(10_000).optional(),
        /** Reopen a completed, in-review, blocked, paused, or failed task to continue in its existing agenda/branch/session. */
        reopen: z.boolean().optional(),
      }),
    )
    .max(12)
    .default([]),
  memory: z
    .array(z.object({ kind: z.enum(["progress", "decision", "habit"]), title: z.string().trim().min(1).max(200), body: z.string().trim().min(1).max(4000) }))
    .max(5)
    .default([]),
});
export type AgentChatActions = z.infer<typeof agentChatActionsInput>;

/** What a runner answers a message of a conversation with. */
export interface AgentChatContext {
  recentQuestions?: { to: string; threadId: string; question: string }[];
  chat: AgentChatInfo;
  pendingIds?: string[];
  checkpoint?: string;
  projectPages?: { id: string; title: string }[];
  projectName: string | null;
  projectRepository?: string | null;
  /** Of the space, then of the project. */
  rules: string;
  /** Since the summary, up to the message to answer. */
  messages: Pick<AgentMessageInfo, "id" | "seq" | "fromType" | "senderName" | "body">[];
  memory: { kind: string; title: string; body: string }[];
  team: { name: string; kind: string; duty: string; online: boolean; /** Of its plan, in percent; null: not known. */ left: number | null; models: string[]; efforts: string[] }[];
  tasks: { id?: string; title: string; status: string; agent: string | null; percent: number | null; lastProgressAt?: string | null; lastProgress?: string | null; unresponsiveSince?: string | null }[];
  /** Recently completed tasks so chat can reuse/reopen their agenda & CLI session instead of creating a brand-new task. */
  recentDoneTasks?: { id: string; title: string; agent: string | null; finishedAt: string | null; summary: string }[];
  /** Recently cancelled tasks so chat knows they were stopped and never misreports them as succeeded. */
  recentCancelledTasks?: { id: string; title: string; agent: string | null; cancelledAt: string | null; reason?: string | null }[];
}
