import { repositoryAddress } from "./agents";
import { z } from "zod";
import { AGENT_MAX_FILES, AGENT_MESSAGE_KINDS, AGENT_TASK_PRIORITIES, CHAT_ACTIVITY_MAX, TASK_STALLED_MS, effortSchema, modelSchema, taskDeliveryFields, toolUseInputSchema, type AgentMessageInfo, type AgentTaskInfo, type AgentToolUse, type AgentUnresponsiveInfo } from "./agents.js";
import { redactSecrets } from "./agent-redact.js";
import { t } from "./i18n/index.js";

/** Without substantive progress on an active chat turn for this long, proactively alert the user. */
export const CHAT_STALLED_MS = TASK_STALLED_MS;

/** Compatibility fallback character threshold when model context window is unknown. */
export const CHAT_WHOLE_CHARS = 24_000;
/** Counts Unicode code points (matching SQLite `LENGTH(body)`) so server and Runner agree on emoji / surrogate-pair length. */
export function chatTextLength(text: string): number {
  let n = 0;
  for (const _ of text) n++;
  return n;
}
/** Recent unsummarized messages kept whole when Nootion auto-compresses older messages. */
export const CHAT_KEPT_WHOLE = 6;
/** Watermark ratio (80% of the active auto-compact threshold) at which the UI alerts that auto-compression is approaching. */
export const CHAT_AUTO_COMPACT_WARN_RATIO = 0.8;
/** In auto mode with a reliable model window, Nootion triggers auto-compact at 75% of the effective window. */
export const CHAT_AUTO_COMPACT_TOKEN_RATIO = 0.75;
/** Upper bound for scaled auto char threshold when a model's window is known but per-turn tokens are not yet reported. */
export const CHAT_AUTO_COMPACT_MAX_AUTO_CHARS = 400_000;
/** Allowed range for user-configured custom auto-compact thresholds (tokens or chars). */
export const CHAT_AUTO_COMPACT_MIN_THRESHOLD = 4_000;
export const CHAT_AUTO_COMPACT_MAX_THRESHOLD = 2_000_000;
/** Default custom threshold when switching to custom mode in tokens without an explicit value. */
export const CHAT_AUTO_COMPACT_DEFAULT_CUSTOM_TOKENS = 120_000;

export const CHAT_AUTO_COMPACT_MODES = ["auto", "custom", "off"] as const;
export type ChatAutoCompactMode = (typeof CHAT_AUTO_COMPACT_MODES)[number];
export const chatAutoCompactModeSchema = z.enum(CHAT_AUTO_COMPACT_MODES);

export const CHAT_AUTO_COMPACT_UNITS = ["chars", "tokens"] as const;
export type ChatAutoCompactUnit = (typeof CHAT_AUTO_COMPACT_UNITS)[number];
export const chatAutoCompactUnitSchema = z.enum(CHAT_AUTO_COMPACT_UNITS);

export const chatAutoCompactThresholdSchema = z
  .number()
  .int()
  .min(CHAT_AUTO_COMPACT_MIN_THRESHOLD)
  .max(CHAT_AUTO_COMPACT_MAX_THRESHOLD);

export type ChatAutoCompactBasis = "tokens" | "model_chars" | "fallback_chars" | "custom_tokens" | "custom_chars" | "off";

/** Normalized persisted Nootion auto-compact settings for a conversation (backward compatible with legacy rows). */
export interface ChatAutoCompactConfig {
  autoCompactMode: ChatAutoCompactMode;
  autoCompactThreshold: number | null;
  autoCompactUnit: ChatAutoCompactUnit;
}

/** Normalizes Nootion auto-compact settings, preserving backward compatibility for legacy chats without config columns. */
export function normalizeChatAutoCompactConfig(chat?: {
  autoCompactMode?: ChatAutoCompactMode | null;
  autoCompactThreshold?: number | null;
  autoCompactUnit?: ChatAutoCompactUnit | null;
}): ChatAutoCompactConfig {
  const mode: ChatAutoCompactMode =
    chat?.autoCompactMode === "off" ? "off" : chat?.autoCompactMode === "custom" && chat.autoCompactUnit !== "chars" ? "custom" : "auto";
  const unit = "tokens"; // Never reinterpret a legacy character limit as a token count.
  if (mode !== "custom") {
    return { autoCompactMode: mode, autoCompactThreshold: null, autoCompactUnit: unit };
  }
  const raw = typeof chat?.autoCompactThreshold === "number" && Number.isFinite(chat.autoCompactThreshold)
    ? Math.round(chat.autoCompactThreshold)
    : CHAT_AUTO_COMPACT_DEFAULT_CUSTOM_TOKENS;
  const threshold = Math.min(CHAT_AUTO_COMPACT_MAX_THRESHOLD, Math.max(CHAT_AUTO_COMPACT_MIN_THRESHOLD, raw));
  return { autoCompactMode: "custom", autoCompactThreshold: threshold, autoCompactUnit: unit };
}

/** Unified auto-compression watermark & trigger evaluation shared across Web UI, Server, and Runner. */
export interface AgentChatAutoCompactInfo {
  /** Active Nootion auto-compact mode (`auto` | `custom` | `off`). Does not affect CLI's own native compaction. */
  mode: ChatAutoCompactMode;
  /** Whether Nootion auto-compact is enabled (`mode !== "off"`). */
  enabled: boolean;
  /** Unit of `current` and `threshold` (`tokens` or `chars`). */
  unit: ChatAutoCompactUnit;
  /** How the active threshold was derived. */
  basis: ChatAutoCompactBasis;
  /** Current measured value in `unit` (`null` when `mode === "off"` or token telemetry is unavailable for a token threshold). */
  current: number | null;
  /** Effective trigger threshold in `unit` (`null` when `mode === "off"`). */
  threshold: number | null;
  /** Watermark ratio (`current / threshold`), 0 when off or unavailable. */
  ratio: number;
  /** Unsummarized character count (messages with seq > summarizedSeq, excluding status_update). */
  chars: number;
  /** Unsummarized message count (messages with seq > summarizedSeq, excluding status_update). */
  messageCount: number;
  /** Minimum unsummarized messages required before Nootion auto-compact splits older vs recent (`> minMessages`). */
  minMessages: number;
  /** True when `enabled && messageCount > minMessages` (Nootion auto-compact can actually trigger). */
  eligible: boolean;
  /** True when `eligible && current !== null && threshold !== null && ratio >= 0.8`. */
  nearThreshold: boolean;
  /** True when `eligible && current !== null && threshold !== null && current > threshold`. */
  shouldCompact: boolean;
  /** Effective char threshold when `unit === "chars"`, else compatibility fallback `CHAT_WHOLE_CHARS`. */
  thresholdChars: number;
}

export interface EvaluateChatAutoCompactInput {
  mode?: ChatAutoCompactMode | null;
  customThreshold?: number | null;
  customUnit?: ChatAutoCompactUnit | null;
  chars: number;
  messageCount: number;
  contextTokens?: number | null;
  contextLimit?: number | null;
}

/**
 * Latest-turn occupancy that can fit in the known window. A count above the window is cumulative usage, not occupancy.
 * @param tokens Reported context tokens, if any.
 * @param limit Trusted model window, if known.
 * @returns The token count, or null when it is missing, negative, or larger than the window.
 */
export function measuredContextTokens(tokens: number | null | undefined, limit: number | null | undefined): number | null {
  if (typeof tokens !== "number" || !Number.isFinite(tokens) || tokens < 0) return null;
  if (typeof limit === "number" && Number.isFinite(limit) && limit > 0 && tokens > limit) return null;
  return Math.round(tokens);
}

/**
 * Single source of truth for Nootion auto-compact watermark, UI warning, and Runner trigger condition:
 * - `off`: never triggers Nootion auto-compact or alerts (manual `/compact` and CLI native compaction unaffected).
 * - `custom`: compares real latest-turn context tokens against the user's configured threshold.
 * - `auto`: scales to 75% of reliable `contextLimit` (in tokens when real token occupancy is reported, else scaled chars);
 *   falls back cleanly to `CHAT_WHOLE_CHARS` (24,000 chars) when the model window is unknown.
 * - Always requires `messageCount > CHAT_KEPT_WHOLE` (6) so UI never shows permanent false alerts when Runner cannot split.
 */
export function evaluateChatAutoCompact(input: EvaluateChatAutoCompactInput): AgentChatAutoCompactInfo {
  const cfg = normalizeChatAutoCompactConfig({
    autoCompactMode: input.mode,
    autoCompactThreshold: input.customThreshold,
    autoCompactUnit: input.customUnit,
  });
  const safeChars = Math.max(0, Math.round(input.chars));
  const safeMessages = Math.max(0, Math.round(input.messageCount));
  const hasLimit = typeof input.contextLimit === "number" && Number.isFinite(input.contextLimit) && input.contextLimit > 0;
  const measuredTokens = measuredContextTokens(input.contextTokens, input.contextLimit);
  // A non-zero token reading (or 0 right after compact when no unsummarized messages exist) is real token telemetry;
  // 0 with existing unsummarized messages means the CLI has not reported per-turn tokens.
  // A count above the known window is cumulative usage and is treated as unmeasured.
  const hasMeasuredTokens =
    measuredTokens !== null &&
    (measuredTokens > 0 || (measuredTokens === 0 && safeMessages === 0));
  const eligible = cfg.autoCompactMode !== "off" && safeMessages > CHAT_KEPT_WHOLE;

  if (cfg.autoCompactMode === "off") {
    return {
      mode: "off",
      enabled: false,
      unit: cfg.autoCompactUnit,
      basis: "off",
      current: null,
      threshold: null,
      ratio: 0,
      chars: safeChars,
      messageCount: safeMessages,
      minMessages: CHAT_KEPT_WHOLE,
      eligible: false,
      nearThreshold: false,
      shouldCompact: false,
      thresholdChars: CHAT_WHOLE_CHARS,
    };
  }

  let unit: ChatAutoCompactUnit;
  let basis: ChatAutoCompactBasis;
  let current: number | null;
  let threshold: number;

  if (cfg.autoCompactMode === "custom") {
    unit = "tokens";
    threshold = cfg.autoCompactThreshold!;
    basis = "custom_tokens";
    current = hasMeasuredTokens ? measuredTokens : null;
  } else if (hasMeasuredTokens && (hasLimit || measuredTokens! > 0)) {
    unit = "tokens";
    basis = "tokens";
    threshold = hasLimit ? Math.max(CHAT_AUTO_COMPACT_MIN_THRESHOLD, Math.round(input.contextLimit! * CHAT_AUTO_COMPACT_TOKEN_RATIO)) : CHAT_AUTO_COMPACT_DEFAULT_CUSTOM_TOKENS;
    current = measuredTokens;
  } else if (hasLimit) {
    unit = "chars";
    basis = "model_chars";
    threshold = Math.min(
      CHAT_AUTO_COMPACT_MAX_AUTO_CHARS,
      Math.max(CHAT_WHOLE_CHARS, Math.round(input.contextLimit! * CHAT_AUTO_COMPACT_TOKEN_RATIO)),
    );
    current = safeChars;
  } else {
    unit = "chars";
    basis = "fallback_chars";
    threshold = CHAT_WHOLE_CHARS;
    current = safeChars;
  }

  const ratio = current !== null && threshold > 0 ? current / threshold : 0;
  return {
    mode: cfg.autoCompactMode,
    enabled: true,
    unit,
    basis,
    current,
    threshold,
    ratio,
    chars: safeChars,
    messageCount: safeMessages,
    minMessages: CHAT_KEPT_WHOLE,
    eligible,
    nearThreshold: eligible && current !== null && ratio >= CHAT_AUTO_COMPACT_WARN_RATIO,
    shouldCompact: eligible && current !== null && current > threshold,
    thresholdChars: unit === "chars" ? threshold : CHAT_WHOLE_CHARS,
  };
}

/** Legacy helper computing char-based auto-compact watermark (assumes message count is eligible). */
export function computeChatAutoCompact(chars: number, thresholdChars = CHAT_WHOLE_CHARS): AgentChatAutoCompactInfo {
  return evaluateChatAutoCompact({
    mode: thresholdChars === CHAT_WHOLE_CHARS ? "auto" : "custom",
    customThreshold: thresholdChars === CHAT_WHOLE_CHARS ? null : thresholdChars,
    customUnit: "chars",
    chars,
    messageCount: CHAT_KEPT_WHOLE + 1,
  });
}

/** Live or persisted thinking & tool call trace for a conversation turn. */
export interface AgentChatActivity {
  at: string;
  /** Timestamp of the last substantive progress (tool/thinking/plan update) in this turn. */
  progressAt?: string;
  /** Last CLI liveness ping, including hidden thinking. A fresh ping means the turn is still working. */
  heartbeatAt?: string;
  /** Non-null while this turn is flagged unresponsive; cleared when progress resumes or turn settles. */
  unresponsive?: AgentUnresponsiveInfo | null;
  tools: AgentToolUse[];
  /** Which state of the trace this is: asked with it (`live`), only what changed since then comes. */
  rev?: string;
  /** `tools` are only those at these places of the trace; the asker has the others. */
  changed?: number[];
  /** The user/wakeup message currently being answered by this live trace. */
  replyToId?: string;
}

export const agentChatActivityInput = z.object({
  at: z.string().datetime({ offset: true }),
  progressAt: z.string().datetime({ offset: true }).optional(),
  substantive: z.boolean().optional(),
  tools: z.array(toolUseInputSchema).max(CHAT_ACTIVITY_MAX).default([]),
  last: z.boolean().default(false),
  messageId: z.string().trim().min(1).max(64).optional(),
  replyToId: z.string().trim().min(1).max(64).optional(),
});
export type AgentChatActivityInput = z.infer<typeof agentChatActivityInput>;

export const CHAT_BACKUP_MODES = ["off", "auto", "manual"] as const;
export type ChatBackupMode = (typeof CHAT_BACKUP_MODES)[number];
export const chatBackupModeSchema = z.enum(CHAT_BACKUP_MODES);

/** Resolves effective handoff mode while preserving backward compatibility with legacy chats that only stored backupAgentId. */
export function normalizeChatBackupMode(chat: { backupMode?: ChatBackupMode | null; backupAgentId?: string | null }): ChatBackupMode {
  if (chat.backupMode === "auto") return "auto";
  if (chat.backupMode === "off") return "off";
  if (chat.backupAgentId) return "manual";
  return "off";
}

const chatDecisionModeSchema = z.enum(["ask", "autonomous"]);
export type ChatDecisionMode = z.infer<typeof chatDecisionModeSchema>;

/** A conversation of a person with one of their agents, about a project or, without one, about all tasks. */
export interface AgentChatInfo {
  /** The owner's decision preference. Older clients default to asking. */
  decisionMode?: ChatDecisionMode;
  readOnly?: boolean;
  id: string;
  spaceId: string;
  projectId: string | null;
  repository?: string | null;
  title: string;
  /** Owner user display name for compact avatar & hover tooltip. */
  ownerName?: string;
  /** Owner user avatar URL, if uploaded. */
  ownerAvatar?: string | null;
  agentId: string | null;
  backupMode?: ChatBackupMode;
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
  /** Latest turn's real context window occupancy in tokens (input + cache), null when unreported or 0 after reset. */
  contextTokens?: number | null;
  /** Model context window limit in tokens (CLI contextWindow / local model metadata / known table; null when unknown). */
  contextLimit?: number | null;
  /** Available on the owner’s chat_read response. Native commands also require a live local thread. */
  compactionDriver?: "codex" | "cli";
  /** Persisted Nootion auto-compact mode (`auto` | `custom` | `off`). */
  autoCompactMode?: ChatAutoCompactMode;
  /** Persisted custom Nootion auto-compact threshold (used when `autoCompactMode === "custom"`). */
  autoCompactThreshold?: number | null;
  /** Persisted custom Nootion auto-compact unit (`chars` | `tokens`). */
  autoCompactUnit?: ChatAutoCompactUnit;
  /** Unified Nootion auto-compression watermark & trigger evaluation. */
  autoCompact?: AgentChatAutoCompactInfo;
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

/** An archived conversation, with the project name used to group the management page. */
export interface ArchivedChatInfo extends AgentChatInfo {
  /** Project title when the conversation belongs to one; otherwise null. */
  projectName: string | null;
}

/** Sums up all that was said before: a command of a conversation, carried out by whoever runs the agent. */
export const CHAT_COMPACT = "/compact";
/** Prefix for system messages that automatically wake up the originating chat agent when a dispatched task blocks or completes. */
export const CHAT_WAKEUP_PREFIX = "wake-";

type ChatTurnFields = Pick<AgentMessageInfo, "id" | "seq" | "fromType" | "kind" | "replyToId"> & {
  interrupt?: boolean;
  interruptAfterSeq?: number | null;
  fromAgentId?: string | null;
  toAgentId?: string | null;
  mentions?: string[];
};

/**
 * Who a conversation message is for.
 * The current chat agent always answers; @mentions are recorded in `mentions` as plain references
 * without switching or handing off the conversation (handoff is explicit via the handoff control).
 *
 * @param named Agent ids mentioned in the message.
 * @param chatAgentId Agent currently assigned to the conversation.
 * @param teamIds Agents that should know a message with no @.
 */
export function chatAddressOf(named: readonly string[], chatAgentId: string, teamIds: readonly string[]): { toAgentId: string | null; mentions: string[] } {
  const unique = [...new Set(named.filter(Boolean))];
  return {
    toAgentId: chatAgentId,
    mentions: unique.length > 0 ? unique : [...new Set([chatAgentId, ...teamIds])],
  };
}

/** A message addressed to several agents stays open until each of them has replied. */
function needsEveryMention(message: Pick<ChatTurnFields, "toAgentId" | "mentions">): boolean {
  return !message.toAgentId && (message.mentions?.length ?? 0) > 1;
}

/**
 * The messages of a person (or automatic task wakeups) that still get an answer, oldest first.
 * An answer settles its question and earlier messages asked of the same agent, except queued
 * messages that an interrupt jumped over. A later reply from another agent does not settle
 * messages the previous agent never answered. That a message was received, or a static receipt, is no answer.
 *
 * @param messages Thread messages, any order.
 * @returns Unanswered human messages and task wakeups, oldest first.
 */
export function unanswered<T extends ChatTurnFields>(messages: T[]): T[] {
  const seqOf = new Map(messages.map((m) => [m.id, m.seq]));
  const byId = new Map(messages.map((m) => [m.id, m]));
  const replies = messages
    .filter((m) => m.fromType === "agent" && m.kind !== "status_update" && !m.id.startsWith("rcpt-") && !m.id.startsWith(CHAT_WAKEUP_PREFIX))
    .sort((a, b) => a.seq - b.seq);
  const settled = new Set<number>();
  const held = new Set<number>();
  const heard = new Map<number, Set<string>>();
  for (const reply of replies) {
    const targetSeq = reply.replyToId ? (seqOf.get(reply.replyToId) ?? 0) : reply.seq;
    const target = reply.replyToId ? byId.get(reply.replyToId) : undefined;
    const answerer = reply.fromAgentId ?? null;
    if (target?.interrupt && target.interruptAfterSeq != null) {
      for (const m of messages) {
        if ((m.fromType === "human" || m.id.startsWith(CHAT_WAKEUP_PREFIX)) && m.seq > target.interruptAfterSeq && m.seq < targetSeq) held.add(m.seq);
      }
    } else {
      for (const seq of [...held]) if (seq <= targetSeq) held.delete(seq);
    }
    for (const m of messages) {
      if (!(m.fromType === "human" || m.id.startsWith(CHAT_WAKEUP_PREFIX))) continue;
      if (m.seq > targetSeq || held.has(m.seq)) continue;
      if (needsEveryMention(m)) {
        if (!answerer || !m.mentions?.includes(answerer)) continue;
        const seen = heard.get(m.seq) ?? new Set<string>();
        seen.add(answerer);
        heard.set(m.seq, seen);
        if (m.mentions.every((id) => seen.has(id))) settled.add(m.seq);
        continue;
      }
      if (answerer && m.toAgentId && m.toAgentId !== answerer) continue;
      settled.add(m.seq);
    }
  }
  return messages
    .filter((m) => (m.fromType === "human" || m.id.startsWith(CHAT_WAKEUP_PREFIX)) && !settled.has(m.seq))
    .sort((a, b) => a.seq - b.seq);
}

/**
 * The message being answered, and those that wait their turn.
 * An interrupt is answered now; messages queued behind the jumped turn stay in the queue.
 *
 * @param messages Thread messages.
 * @param liveReplyToId Live activity reply target, if any.
 * @returns Current message and the queue behind it.
 */
export function chatTurnOf<T extends ChatTurnFields>(messages: T[], liveReplyToId?: string): { now: T | undefined; queued: T[] } {
  const open = unanswered(messages);
  const jump = [...open].reverse().find((m) => m.interrupt && m.interruptAfterSeq != null);
  if (jump) {
    const live = liveReplyToId ? open.find((m) => m.id === liveReplyToId) : undefined;
    const now = live?.id === jump.id ? live : jump;
    return { now, queued: open.filter((m) => m.id !== now.id && m.seq > jump.interruptAfterSeq!) };
  }
  const from = open.reduce((at, m, i) => (m.interrupt ? i : at), 0);
  const liveAt = liveReplyToId ? open.findIndex((m) => m.id === liveReplyToId) : -1;
  const active = liveAt >= from ? liveAt : from;
  return { now: open[active], queued: open.slice(active + 1) };
}

const id = z.string().trim().min(1).max(64);

export const agentChatInput = z.object({
  decisionMode: chatDecisionModeSchema.default("ask"),
  projectId: id.nullable().default(null),
  repository: repositoryAddress.optional(),
  title: z.string().trim().max(120).default(""),
  agentId: id,
  backupMode: chatBackupModeSchema.optional(),
  backupAgentId: id.nullable().optional(),
  backupModel: modelSchema.default(""),
  backupEffort: effortSchema.default(""),
  model: modelSchema.default(""),
  effort: effortSchema.default(""),
  autoCompactMode: chatAutoCompactModeSchema.optional(),
  autoCompactThreshold: chatAutoCompactThresholdSchema.nullable().optional(),
  autoCompactUnit: chatAutoCompactUnitSchema.optional(),
});

/** Ids of conversations for a batch unarchive or delete. */
export const agentChatIdsInput = z.object({
  ids: z.array(id).min(1).max(100),
});
export type AgentChatIdsInput = z.infer<typeof agentChatIdsInput>;

export const agentChatUpdateInput = z.object({
  decisionMode: chatDecisionModeSchema.optional(),
  title: z.string().trim().min(1).max(120).optional(),
  agentId: id.optional(),
  backupMode: chatBackupModeSchema.optional(),
  backupAgentId: id.nullable().optional(),
  backupModel: modelSchema.optional(),
  backupEffort: effortSchema.optional(),
  model: modelSchema.optional(),
  effort: effortSchema.optional(),
  autoCompactMode: chatAutoCompactModeSchema.optional(),
  autoCompactThreshold: chatAutoCompactThresholdSchema.nullable().optional(),
  autoCompactUnit: chatAutoCompactUnitSchema.optional(),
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

export const agentChatBranchSwitchInput = z.object({
  branchId: id,
});
export type AgentChatBranchSwitchInput = z.infer<typeof agentChatBranchSwitchInput>;

export interface AgentChatBranchInfo {
  /** 1-based index of the currently active branch among sibling branches at this message. */
  index: number;
  /** Total sibling branches at this message (always >= 2 when present). */
  total: number;
  /** Branch head message IDs in chronological order. */
  branchIds: string[];
}

export const agentChatSummaryInput = z.object({ handoff: z.boolean().optional(), summary: z.string().trim().min(1).max(12_000), seq: z.number().int().min(0) });

/** What an agent can do with its answer, besides saying something (CHAT_ACTIONS). */
export const agentChatActionsInput = z.object({
  /** The message it answers: what is asked for twice is done once. */
  messageId: id,
  tasks: z
    .array(
      z.object({
        ...taskDeliveryFields,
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
        /** False: done once submitted. */
        review: z.boolean().optional(),
        /** Ids of the files of what was asked that this task needs; left out, all of them go with it. */
        files: z.array(z.string().trim().min(1).max(300)).max(AGENT_MAX_FILES).optional(),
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
        /** Hands the task on to this agent, by name, with all that was done. */
        agent: z.string().trim().min(1).max(120).optional(),
        /** False: this conversation needn't review what it asks for. */
        review: z.boolean().optional(),
        /** Which files go with the message, as in tasks. */
        files: z.array(z.string().trim().min(1).max(300)).max(AGENT_MAX_FILES).optional(),
      }),
    )
    .max(12)
    .default([]),
  /** Review an in_review task directly from the conversation reply (recorded as the conversation's agent). */
  taskReviews: z
    .array(
      z.object({
        taskId: id,
        verdict: z.enum(["approve", "request_changes"]),
        comment: z.string().trim().min(1).max(10_000),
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

export const CHAT_MENTION_MODES = ["summary", "recent", "messages"] as const;
export type ChatMentionMode = (typeof CHAT_MENTION_MODES)[number];
export const CHAT_MENTION_DEFAULT_TURNS = 3;
export const CHAT_MENTION_MAX_TURNS = 10;
export const CHAT_MENTION_MAX_MESSAGES = 12;

/** Parsed scope of a historical project conversation referenced via `@` or per-message quote. */
export interface ChatMentionRef {
  chatId: string;
  mode: ChatMentionMode;
  /** Number of recent rounds (user+agent pairs) when mode === "recent". */
  turns?: number;
  /** Specific message IDs when mode === "messages". */
  messageIds?: string[];
}

/** Compact summary of another project conversation referenced via `@` in the current turn. */
export interface AgentReferencedChat {
  id: string;
  title: string;
  archived: boolean;
  readOnly: boolean;
  agents: string[];
  /** Reference scope used to build this snippet (default "recent" for legacy whole-chat mentions). */
  mode?: ChatMentionMode;
  /** Specific message IDs included when mode === "messages". */
  selectedMessageIds?: string[];
  summary: string;
  recentTurns: { id?: string; from: string; body: string }[];
}

/** Conversation summary returned by search/list read endpoints (web and MCP). */
export interface AgentChatListItem extends AgentChatInfo {
  /** Participating agent names (sanitized to kind labels for shared peer conversations). */
  agents?: string[];
}

export interface AgentChatQueryResponse {
  chats: AgentChatListItem[];
  total: number;
  nextOffset: number | null;
}

export interface AgentChatMessagesResponse {
  chat: AgentChatListItem;
  allTasks?: AgentTaskInfo[];
  messages: AgentMessageInfo[];
  total: number;
  hasMore: boolean;
  oldestSeq: number | null;
  latestSeq: number | null;
  nextBeforeSeq: number | null;
  nextAfterSeq: number | null;
  /** Partial-reference mode used for this read, when asked. */
  ref?: ChatMentionMode;
}

export const agentChatQueryInput = z.object({
  projectId: id.optional(),
  q: z.string().trim().max(200).optional(),
  archived: z.enum(["all", "active", "archived"]).default("all"),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).default(0),
});
export type AgentChatQueryInput = z.infer<typeof agentChatQueryInput>;

export const agentChatMessagesQueryInput = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(30),
  beforeSeq: z.coerce.number().int().min(1).optional(),
  afterSeq: z.coerce.number().int().min(0).optional(),
  excludeNoise: z
    .union([z.boolean(), z.enum(["0", "1", "true", "false"])])
    .optional()
    .transform((v) => (v === undefined ? true : v === true || v === "1" || v === "true")),
  /** Partial history: summary only, recent turns, or picked message ids. */
  ref: z.enum(CHAT_MENTION_MODES).optional(),
  turns: z.coerce.number().int().min(1).max(CHAT_MENTION_MAX_TURNS).optional(),
  messageIds: z
    .string()
    .trim()
    .max(800)
    .optional()
    .transform((v) => {
      if (!v) return undefined;
      const ids = [...new Set(v.split(",").map((s) => s.trim()).filter((s) => /^[\w-]+$/.test(s)))].slice(0, CHAT_MENTION_MAX_MESSAGES);
      return ids.length ? ids : undefined;
    }),
});
export type AgentChatMessagesQueryInput = z.infer<typeof agentChatMessagesQueryInput>;

const CHAT_MENTION_LINK_RE = /(?<!!)\[[^[\]\r\n]+\]\((?:https?:\/\/[^()\s/]+)?(\/agents\?[^()\s]+)\)/g;

/** Parses an internal `/agents?...chat=<id>` link into its chat id and optional partial-reference scope. */
export function parseChatMentionRef(href: string): ChatMentionRef | null {
  const clean = href.split("#")[0] ?? "";
  const qIndex = clean.indexOf("?");
  if (qIndex < 0) return null;
  const pathname = clean.slice(0, qIndex).replace(/\/+$/, "");
  if (pathname !== "/agents") return null;
  const params = new URLSearchParams(clean.slice(qIndex + 1));
  const chat = params.get("chat");
  if (!chat || chat === "new" || !/^[\w-]+$/.test(chat)) return null;
  const rawMode = params.get("ref");
  if (rawMode === "summary") return { chatId: chat, mode: "summary" };
  if (rawMode === "messages") {
    const rawMsgs = params.get("msgs") ?? "";
    const messageIds = [...new Set(rawMsgs.split(",").map((s) => s.trim()).filter((s) => /^[\w-]+$/.test(s)))].slice(0, CHAT_MENTION_MAX_MESSAGES);
    if (messageIds.length > 0) return { chatId: chat, mode: "messages", messageIds };
    return { chatId: chat, mode: "recent", turns: CHAT_MENTION_DEFAULT_TURNS };
  }
  const rawTurns = params.get("turns");
  const parsedTurns = rawTurns ? Number.parseInt(rawTurns, 10) : Number.NaN;
  const turns = Number.isFinite(parsedTurns) && parsedTurns >= 1 ? Math.min(CHAT_MENTION_MAX_TURNS, parsedTurns) : undefined;
  return { chatId: chat, mode: "recent", ...(turns ? { turns } : {}) };
}

/** Extracts the referenced conversation id from an internal `/agents?...chat=<id>` link, or null. */
export function parseChatMentionHref(href: string): string | null {
  return parseChatMentionRef(href)?.chatId ?? null;
}

const TASK_VIEW_IDS = new Set(["board", "chat", "activity", "closed", "quota"]);

/** Parses an internal `/agents?...task=<id>` link into its task id, or null when it is a view or a chat. */
export function parseTaskMentionHref(href: string): string | null {
  const clean = href.split("#")[0] ?? "";
  const qIndex = clean.indexOf("?");
  if (qIndex < 0) return null;
  const pathname = clean.slice(0, qIndex).replace(/\/+$/, "");
  if (pathname !== "/agents") return null;
  const params = new URLSearchParams(clean.slice(qIndex + 1));
  if (params.get("chat")) return null;
  const task = params.get("task");
  if (!task || TASK_VIEW_IDS.has(task) || !/^[\w-]+$/.test(task)) return null;
  return task;
}

/** Merges multiple references to the same conversation (preserving order; combining message IDs for `messages` mode). */
export function mergeChatMentionRef(existing: ChatMentionRef, incoming: ChatMentionRef): ChatMentionRef {
  if (existing.mode === "messages" && incoming.mode === "messages") {
    const merged = [...new Set([...(existing.messageIds ?? []), ...(incoming.messageIds ?? [])])].slice(0, CHAT_MENTION_MAX_MESSAGES);
    return { chatId: existing.chatId, mode: "messages", messageIds: merged };
  }
  if (existing.mode === "recent" && incoming.mode === "recent") {
    const turns = Math.max(existing.turns ?? CHAT_MENTION_DEFAULT_TURNS, incoming.turns ?? CHAT_MENTION_DEFAULT_TURNS);
    return { chatId: existing.chatId, mode: "recent", ...(existing.turns || incoming.turns ? { turns } : {}) };
  }
  return existing;
}

/** Deduplicated conversation references (with partial-reference scopes) extracted from markdown chat links in text. */
export function extractReferencedChats(text: string): ChatMentionRef[] {
  const out: ChatMentionRef[] = [];
  const indexById = new Map<string, number>();
  for (const match of text.matchAll(CHAT_MENTION_LINK_RE)) {
    const ref = parseChatMentionRef(match[1]!);
    if (!ref) continue;
    const idx = indexById.get(ref.chatId);
    if (idx === undefined) {
      indexById.set(ref.chatId, out.length);
      out.push(ref);
    } else {
      out[idx] = mergeChatMentionRef(out[idx]!, ref);
    }
  }
  return out;
}

/** Deduplicated conversation ids referenced via markdown chat links in message text. */
export function extractReferencedChatIds(text: string): string[] {
  return extractReferencedChats(text).map((r) => r.chatId);
}

/** What a runner answers a message of a conversation with. */
export interface AgentChatContext {
  recentQuestions?: { to: string; threadId: string; question: string }[];
  chat: AgentChatInfo;
  pendingIds?: string[];
  /** Still named by its first sentence: its agent may give it a name. */
  untitled?: boolean;
  checkpoint?: string;
  projectPages?: { id: string; title: string }[];
  projectName: string | null;
  projectRepository?: string | null;
  /** Of the space, then of the project. */
  rules: string;
  /** Since the summary, up to the message to answer. */
  messages: Pick<AgentMessageInfo, "id" | "seq" | "fromType" | "senderName" | "body">[];
  /** Historical project conversations referenced via `@` in this conversation (sanitized & budget-capped). */
  referencedChats?: AgentReferencedChat[];
  /** Skills the person named with `@` in the current turn; follow them this reply. */
  requestedSkills?: { id: string; name: string; description: string; instructions: string; truncated?: boolean }[];
  memory: { kind: string; title: string; body: string }[];
  team: { name: string; kind: string; duty: string; online: boolean; /** Of its plan, in percent; null: not known. */ left: number | null; models: string[]; efforts: string[] }[];
  tasks: { id?: string; title: string; status: string; agent: string | null; percent: number | null; lastProgressAt?: string | null; lastProgress?: string | null; unresponsiveSince?: string | null }[];
  /** Recently completed tasks so chat can reuse/reopen their agenda & CLI session instead of creating a brand-new task. */
  recentDoneTasks?: { id: string; title: string; agent: string | null; finishedAt: string | null; summary: string }[];
  /** Recently cancelled tasks so chat knows they were stopped and never misreports them as succeeded. */
  recentCancelledTasks?: { id: string; title: string; agent: string | null; cancelledAt: string | null; reason?: string | null }[];
  /**
   * Same-kind CLI session from a previous account of this conversation, for same-machine handoff reuse.
   * Only sent to the answering runner of the owner.
   */
  priorCliSession?: { sessionId: string; sourceFingerprint: string | null; sourceKind: string } | null;
}

// --- External environment continuation prompt -------------------------------------------------

export interface ExternalChatPromptInput {
  chatId: string;
  spaceId: string;
  spaceName?: string | null;
  projectId?: string | null;
  projectName?: string | null;
  title?: string | null;
  /** Accessible Nootion web URL for this conversation (must never include credentials). */
  chatUrl: string;
  /** Optional MCP server endpoint URL (e.g. `${origin}/mcp`, no credentials). */
  mcpUrl?: string | null;
  /** True when viewing another user's shared project conversation. */
  readOnly?: boolean;
}

const SECRET_QUERY_KEYS = /^(?:token|access_token|refresh_token|api_key|apikey|key|auth|secret|password|passwd|code|session|sig|signature)$/i;

/** Strips userinfo and credential-like query parameters from URLs before embedding them in a shareable prompt. */
export function sanitizePublicUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    parsed.username = "";
    parsed.password = "";
    for (const key of [...parsed.searchParams.keys()]) {
      if (SECRET_QUERY_KEYS.test(key)) parsed.searchParams.delete(key);
    }
    return parsed.toString();
  } catch {
    return redactSecrets(trimmed);
  }
}

/**
 * Builds a credential-free continuation prompt for an external MCP environment (Claude Desktop, Codex, Cursor, etc.),
 * following the style of `agents.connect.send.text` and guiding the external agent to read history via `chat_read`.
 */
export function buildExternalChatPrompt(input: ExternalChatPromptInput): string {
  const cleanTitle = redactSecrets((input.title ?? "").trim()) || t("agents.chat.new");
  const cleanSpaceName = redactSecrets((input.spaceName ?? "").trim());
  const cleanProjectName = redactSecrets((input.projectName ?? "").trim());
  const chatUrl = sanitizePublicUrl(input.chatUrl);
  const mcpUrl = input.mcpUrl ? sanitizePublicUrl(input.mcpUrl) : "";
  const spaceDisplay = cleanSpaceName ? `${cleanSpaceName} (\`${input.spaceId}\`)` : `\`${input.spaceId}\``;
  const projectDisplay = input.projectId
    ? cleanProjectName
      ? `${cleanProjectName} (\`${input.projectId}\`)`
      : `\`${input.projectId}\``
    : null;
  const place = input.projectId
    ? t("agents.connect.inProject", { name: cleanProjectName || input.projectId })
    : t("agents.connect.inSpace", { name: cleanSpaceName || input.spaceId });

  const lines: string[] = [
    t("agents.chat.externalPrompt.lead", { place }),
    "",
    `- ${t("agents.chat.externalPrompt.title")}: ${cleanTitle}`,
    `- ${t("agents.chat.externalPrompt.chatId")}: \`${input.chatId}\``,
    `- ${t("agents.chat.externalPrompt.space")}: ${spaceDisplay}`,
  ];
  if (projectDisplay) {
    lines.push(`- ${t("agents.chat.externalPrompt.project")}: ${projectDisplay}`);
  }
  if (chatUrl) {
    lines.push(`- ${t("agents.chat.externalPrompt.link")}: ${chatUrl}`);
  }
  if (mcpUrl) {
    lines.push(`- ${t("agents.chat.externalPrompt.mcp")}: ${mcpUrl}`);
  }
  lines.push("");
  lines.push(
    t("agents.chat.externalPrompt.readGuide", {
      chatId: input.chatId,
      spaceId: input.spaceId,
    }),
  );
  if (input.projectId) {
    lines.push(
      t("agents.chat.externalPrompt.projectGuide", {
        projectId: input.projectId,
        spaceId: input.spaceId,
      }),
    );
  }
  if (input.readOnly) {
    lines.push(t("agents.chat.externalPrompt.readOnlyNote"));
  }
  lines.push(t("agents.chat.externalPrompt.continueGuide"));
  return lines.join("\n");
}

// --- Versioned verifiable conversation & backup export/import ---------------------------------

export const CHAT_EXPORT_FORMAT = "nootion.chat.export" as const;
export const CHAT_EXPORT_VERSION = 1 as const;
export const CHAT_EXPORT_MAX_MESSAGES = 5000;

export const CHAT_BACKUP_FILE_KINDS = ["attachment", "task_file", "workspace"] as const;
export type ChatBackupFileKind = (typeof CHAT_BACKUP_FILE_KINDS)[number];

export const CHAT_BACKUP_MISSING_REASONS = [
  "not_found",
  "blob_missing",
  "forbidden",
  "workspace_unavailable",
  "restricted_path",
  "too_large",
  "unreadable",
  "checksum_mismatch",
  "invalid_path",
] as const;
export type ChatBackupMissingReason = (typeof CHAT_BACKUP_MISSING_REASONS)[number];

const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/);

export const chatExportFileEntrySchema = z.object({
  id: z.string().trim().min(1).max(128),
  kind: z.enum(CHAT_BACKUP_FILE_KINDS),
  filename: z.string().trim().min(1).max(255),
  mimeType: z.string().trim().min(1).max(200),
  size: z.number().int().min(0),
  sha256: sha256Schema,
  archivePath: z.string().trim().min(1).max(500),
  sourcePath: z.string().trim().max(500).optional(),
  taskId: z.string().trim().max(64).optional(),
  messageIds: z.array(z.string().trim().min(1).max(64)).max(500).optional(),
});
export type ChatExportFileEntry = z.infer<typeof chatExportFileEntrySchema>;

export const chatExportMissingFileSchema = z.object({
  id: z.string().trim().max(128).optional(),
  path: z.string().trim().max(500).optional(),
  filename: z.string().trim().max(255).optional(),
  kind: z.enum(CHAT_BACKUP_FILE_KINDS),
  reason: z.enum(CHAT_BACKUP_MISSING_REASONS),
  detail: z.string().trim().max(300).optional(),
});
export type ChatBackupMissingFile = z.infer<typeof chatExportMissingFileSchema>;

export const chatExportMessageSchema = z.object({
  id: z.string().trim().min(1).max(64),
  seq: z.number().int().min(0),
  fromType: z.enum(["human", "agent", "system"]),
  senderName: z.string().max(120).default(""),
  recipientName: z.string().max(120).nullable().optional(),
  kind: z.enum(AGENT_MESSAGE_KINDS).default("message"),
  body: z.string().max(200_000).default(""),
  fileIds: z.array(z.string().trim().min(1).max(64)).max(100).default([]),
  attachmentUrl: z.string().max(1000).nullable().optional(),
  replyToId: z.string().trim().max(64).nullable().optional(),
  mentions: z.array(z.string().trim().max(64)).max(50).default([]),
  round: z.number().int().min(0).max(10_000).default(1),
  pageId: z.string().trim().max(64).nullable().optional(),
  createdAt: z.string().datetime({ offset: true }),
  interrupt: z.boolean().optional(),
  activity: z.array(toolUseInputSchema).nullable().optional(),
});
export type ChatExportMessage = z.infer<typeof chatExportMessageSchema>;

export const chatExportManifestSchema = z.object({
  format: z.literal(CHAT_EXPORT_FORMAT),
  version: z.literal(CHAT_EXPORT_VERSION),
  exportedAt: z.string().datetime({ offset: true }),
  source: z.object({
    spaceId: z.string().trim().min(1).max(64),
    spaceName: z.string().max(120).optional(),
    projectId: z.string().trim().max(64).nullable(),
    projectName: z.string().max(120).nullable().optional(),
    chatId: z.string().trim().min(1).max(64),
    readOnly: z.boolean().default(false),
    sanitized: z.boolean().default(true),
  }),
  chat: z.object({
    title: z.string().max(200).default(""),
    model: z.string().max(120).default(""),
    effort: z.string().max(40).default(""),
    summary: z.string().max(20_000).default(""),
    summarizedMessageId: z.string().trim().max(64).nullable().optional(),
    summarizedSeq: z.number().int().min(0).default(0),
    createdAt: z.string().datetime({ offset: true }),
    updatedAt: z.string().datetime({ offset: true }),
  }),
  messages: z.array(chatExportMessageSchema).max(CHAT_EXPORT_MAX_MESSAGES),
  references: z
    .object({
      referencedChats: z
        .array(
          z.object({
            chatId: z.string().trim().min(1).max(64),
            title: z.string().max(200).optional(),
            mode: z.enum(CHAT_MENTION_MODES).default("recent"),
            turns: z.number().int().min(1).max(CHAT_MENTION_MAX_TURNS).optional(),
            messageIds: z.array(z.string().trim().min(1).max(64)).max(CHAT_MENTION_MAX_MESSAGES).optional(),
          }),
        )
        .max(200)
        .default([]),
      referencedPages: z
        .array(
          z.object({
            pageId: z.string().trim().min(1).max(64),
            title: z.string().max(300).optional(),
          }),
        )
        .max(200)
        .default([]),
      linkedTasks: z
        .array(
          z.object({
            taskId: z.string().trim().min(1).max(64),
            messageId: z.string().trim().max(64),
            title: z.string().max(300),
            status: z.string().max(40),
            branch: z.string().max(200).nullable().optional(),
            commits: z
              .array(z.object({ id: z.string().max(64), title: z.string().max(200) }))
              .max(30)
              .optional(),
            fileIds: z.array(z.string().trim().min(1).max(64)).max(50).default([]),
            resultFileIds: z.array(z.string().trim().min(1).max(64)).max(50).default([]),
          }),
        )
        .max(200)
        .default([]),
    })
    .default({ referencedChats: [], referencedPages: [], linkedTasks: [] }),
  files: z.array(chatExportFileEntrySchema).max(500).default([]),
  missingFiles: z.array(chatExportMissingFileSchema).max(500).default([]),
  stats: z
    .object({
      messages: z.number().int().min(0),
      attachments: z.number().int().min(0),
      taskFiles: z.number().int().min(0),
      workspaceFiles: z.number().int().min(0),
      missingFiles: z.number().int().min(0),
    })
    .optional(),
});
export type ChatExportManifest = z.infer<typeof chatExportManifestSchema>;

export const chatExportIntegritySchema = z.object({
  format: z.literal(CHAT_EXPORT_FORMAT),
  version: z.literal(CHAT_EXPORT_VERSION),
  manifestSha256: sha256Schema,
});
export type ChatExportIntegrity = z.infer<typeof chatExportIntegritySchema>;

export interface ChatImportRestoredFile {
  oldId: string;
  newId: string;
  kind: ChatBackupFileKind;
  filename: string;
  url: string;
  sourcePath?: string;
}

export interface ChatImportResult {
  chat: AgentChatInfo;
  imported: {
    messages: number;
    attachments: number;
    taskFiles: number;
    workspaceFiles: number;
    remappedReferences: number;
  };
  restoredFiles: ChatImportRestoredFile[];
  missingFiles: ChatBackupMissingFile[];
  warnings: string[];
}
