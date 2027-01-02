import { createHash, randomUUID } from "node:crypto";
import { and, asc, desc, eq, gt, gte, inArray, isNotNull, isNull, like, lt, ne, notInArray, or } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import {
  AGENT_MAX_BODY_CHARS,
  explicitTaskSplit,
  AGENT_MAX_FILES,
  CHAT_MENTION_DEFAULT_TURNS,
  CHAT_MENTION_MAX_MESSAGES,
  CHAT_MENTION_MAX_TURNS,
  CHAT_COMPACT,
  CHAT_STALLED_MS,
  CHAT_WAKEUP_PREFIX,
  CHAT_WORK,
  LOW,
  dispatch,
  evaluateChatAutoCompact,
  measuredContextTokens,
  extractReferencedChats,
  isBuiltInCli,
  isKnownKind,
  isQuotaThresholdReached,
  mergeChatMentionRef,
  modelContextLimit,
  quotaOut,
  leastLeft,
  modelName,
  normalizeChatAutoCompactConfig,
  normalizeChatBackupMode,
  redactSecrets,
  isPublicToolRecord,
  selectAutoHandoff,
  t,
  tIn,
  unanswered,
  chatTurnOf,
  chatAddressOf,
  usedUp,
  type AgentChatActions,
  type AgentChatActivity,
  type AgentChatActivityInput,
  type AgentChatBranchInfo,
  type AgentChatBranchSwitchInput,
  type AgentChatContext,
  type AgentChatInfo,
  type ArchivedChatInfo,
  type AgentChatListItem,
  type AgentChatMessagesQueryInput,
  type AgentChatMessagesResponse,
  type AgentChatQueryInput,
  type AgentChatQueryResponse,
  type AgentChatQueueInput,
  type AgentChatRecallInput,
  type AgentChatTalkInfo,
  type AgentMessageInfo,
  type AgentReferencedChat,
  type AgentTaskInfo,
  type AgentToolUse,
  type AgentUnresponsiveInfo,
  type AgentUsage,
  type ChatMentionRef,
  type ChatBackupMode,
  type Dispatch,
  type Locale,
} from "@nootion/shared";
import type { z } from "zod";
import type { agentChatInput, agentChatMessageInput, agentChatSummaryInput, agentChatUpdateInput } from "@nootion/shared";
import { briefTask, type AgentCaller } from "./agents.js";
import { agentFilesOf } from "./agent-files.js";
import { requestedSkillsOf } from "./skills.js";
import { usageList } from "./agent-usage.js";
import { agentChatArchives, agentTaskChats, agentChats, agentIdentities, agentMessages, agentProjects, agents, agentTasks, pages, users } from "./db/schema.js";
import { enqueueChatCliSessionCleanups, priorChatCliSession } from "./cli-session-cleanups.js";
import { HttpError } from "./http.js";
import { withLocale } from "./i18n.js";
import { avatarUrl } from "./users.js";

/**
 * Conversations of a person with their agents, about a project or about all tasks. What is said are messages like any
 * other, in a thread of its own; whoever answers gets what was said, so that another agent or model can go on with it.
 */
export const CHAT_THREAD = "chat";
export const CHAT_RECEIPT_PREFIX = "rcpt-";
export const CHAT_WAKEUP_MAX_BLOCKED = 2;
export const CHAT_WAKEUP_MAX_REVIEW = 5;
export const CHAT_WAKEUP_MAX_UNRESPONSIVE = 1;
const threadOf = (id: string) => `chat:${id}`;
/** What was said over again is kept, and shown nowhere. */
const oldThreadOf = (id: string) => `chat-old:${id}`;
/** Rewound branches kept per fork point: `chat-branch:<chatId>:<parentId|root>:<branchHeadMessageId>`. */
const branchPrefixOf = (chatId: string) => `chat-branch:${chatId}:`;
const branchThreadOf = (chatId: string, parentId: string, branchId: string) => `chat-branch:${chatId}:${parentId}:${branchId}`;
const parseBranchThread = (chatId: string, threadId: string): { parentId: string; branchId: string } | null => {
  const prefix = branchPrefixOf(chatId);
  if (!threadId.startsWith(prefix)) return null;
  const rest = threadId.slice(prefix.length);
  const sep = rest.indexOf(":");
  if (sep <= 0 || sep === rest.length - 1) return null;
  return { parentId: rest.slice(0, sep), branchId: rest.slice(sep + 1) };
};

/**
 * Computes `< index / total >` branch switch metadata for messages in the active thread
 * that have archived sibling branches at the same fork point.
 */
export function computeChatBranches(
  chatId: string,
  activeRows: readonly { id: string; seq: number; kind: string }[],
  archivedRows: readonly { id: string; seq: number; threadId: string }[],
): Record<string, AgentChatBranchInfo> {
  if (!archivedRows.length) return {};
  const byParent = new Map<string, Map<string, number>>();
  for (const row of archivedRows) {
    const parsed = parseBranchThread(chatId, row.threadId);
    if (!parsed) continue;
    let group = byParent.get(parsed.parentId);
    if (!group) {
      group = new Map();
      byParent.set(parsed.parentId, group);
    }
    const prev = group.get(parsed.branchId);
    // Prefer the branch head row's seq, otherwise the earliest seq in that branch.
    if (row.id === parsed.branchId || prev === undefined || row.seq < prev) {
      group.set(parsed.branchId, row.seq);
    }
  }
  const branches: Record<string, AgentChatBranchInfo> = {};
  let prevId = "root";
  for (const m of activeRows) {
    if (m.kind === "status_update") continue;
    const siblings = byParent.get(prevId);
    if (siblings?.size) {
      const all = [
        ...[...siblings.entries()].map(([branchId, seq]) => ({ branchId, seq })),
        { branchId: m.id, seq: m.seq },
      ].sort((a, b) => a.seq - b.seq);
      const idx = all.findIndex((b) => b.branchId === m.id);
      if (idx >= 0 && all.length > 1) {
        branches[m.id] = { index: idx + 1, total: all.length, branchIds: all.map((b) => b.branchId) };
      }
    }
    prevId = m.id;
  }
  return branches;
}

export type ChatReceiptStatus = "done" | "in_review" | "blocked" | "cancelled" | "unresponsive" | "recovered";

const wakeupTaskKey = (taskId: string) => createHash("sha256").update(taskId).digest("hex").slice(0, 12);
const wakeupStatusTag = (status: ChatReceiptStatus) =>
  status === "blocked"
    ? "b"
    : status === "in_review"
      ? "r"
      : status === "cancelled"
        ? "c"
        : status === "unresponsive"
          ? "u"
          : status === "recovered"
            ? "v"
            : "d";

/** Per-task, per-status prefix for automatic wakeup messages so prior wakeups can be counted without a schema migration. */
export function chatWakeupTaskPrefix(taskId: string, status: ChatReceiptStatus): string {
  return `${CHAT_WAKEUP_PREFIX}${wakeupStatusTag(status)}-${wakeupTaskKey(taskId)}-`;
}

/** Deterministic message id for an automatic chat wakeup so the same task state never wakes the chat agent twice. */
export function chatWakeupId(taskId: string, status: ChatReceiptStatus, attemptCount: number, reasonKey = ""): string {
  const key =
    status === "done"
      ? `${taskId}:done${reasonKey}`
      : status === "in_review"
        ? `${taskId}:in_review:${attemptCount}:${reasonKey}`
        : status === "cancelled"
          ? `${taskId}:cancelled:${attemptCount}`
          : status === "unresponsive"
            ? `${taskId}:unresponsive:${reasonKey}`
            : status === "recovered"
              ? `${taskId}:recovered:${reasonKey}`
              : `${taskId}:blocked:${attemptCount}:${reasonKey}`;
  return `${chatWakeupTaskPrefix(taskId, status)}${createHash("sha256").update(key).digest("hex").slice(0, 12)}`;
}

/** Deterministic message id for a task status receipt so the same state is never written twice. */
export function chatReceiptId(taskId: string, status: ChatReceiptStatus, attemptCount: number, reasonKey = ""): string {
  const key =
    status === "done"
      ? `${taskId}:done${reasonKey}`
      : status === "in_review"
        ? `${taskId}:in_review:${attemptCount}:${reasonKey}`
        : status === "cancelled"
          ? `${taskId}:cancelled:${attemptCount}`
          : status === "unresponsive"
            ? `${taskId}:unresponsive:${reasonKey}`
            : status === "recovered"
              ? `${taskId}:recovered:${reasonKey}`
              : `${taskId}:blocked:${attemptCount}:${reasonKey}`;
  return `${CHAT_RECEIPT_PREFIX}${createHash("sha256").update(key).digest("hex").slice(0, 32)}`;
}

const trimReceiptText = (value: string | null | undefined, max: number) => {
  const text = (value ?? "").trim();
  if (!text) return "";
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
};

/** Concise status receipt (and optional auto-wakeup directive) written back to the originating conversation thread. */
/**
 * Collects this conversation's output pages and files from the whole thread.
 * @param messages Thread messages, oldest first.
 * @param tasks Tasks linked to this conversation.
 * @param chatId Conversation id.
 */
export function collectThreadOutputs(
  messages: readonly { fromType: string; kind: string; body: string; files: { url: string; name: string }[]; threadId?: string | null }[],
  tasks: readonly { resultFiles?: { url: string; name: string }[] | null; resultSummary?: string | null; sourceChatId?: string | null }[],
  chatId: string,
): { href: string; label: string; pageId?: string }[] {
  const items = new Map<string, { href: string; label: string; pageId?: string }>();
  const add = (url: string, label: string) => {
    const href = url.startsWith("/") ? url : url;
    const pageId = /^\/page\/([\w-]+)\/?(?:[?#].*)?$/.exec(href)?.[1];
    if (!pageId && !/^\/api\/attachments\/[\w-]+$/.test(href)) return;
    if (pageId === "." || pageId === "..") return;
    const key = pageId ? "/page/" + pageId : href;
    if (!items.has(key)) items.set(key, { href, label: label || key.split("/").pop()!, pageId });
  };
  const collect = (body: string, files: { url: string; name: string }[]) => {
    for (const file of files) add(file.url, file.name);
    let fenced = false;
    for (const line of body.split("\n")) {
      if (/^\s*```/.test(line)) {
        fenced = !fenced;
        continue;
      }
      if (fenced) continue;
      const prose = line.replace(/`[^`]*`/g, "");
      for (const match of prose.matchAll(/\[([^\]]*)\]\(([^)]+)\)/g)) {
        add(match[2]!.trim().replace(/\s+"[^"]*"$/, "").replace(/^<(.*)>$/, "$1"), match[1]!);
      }
    }
  };
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (message.threadId !== `chat:${chatId}`) continue;
    if (message.fromType === "agent" && message.kind !== "status_update") collect(message.body, message.files);
  }
  for (const task of tasks) {
    if (task.sourceChatId && task.sourceChatId !== chatId) continue;
    collect(task.resultSummary ?? "", task.resultFiles ?? []);
  }
  return [...items.values()];
}

export function formatChatTaskReceipt(
  locale: Locale,
  input: {
    taskId?: string | null;
    title: string;
    status: ChatReceiptStatus;
    resultSummary?: string | null;
    reviewComment?: string | null;
    blockedReason?: string | null;
    branch?: string | null;
    prUrl?: string | null;
    testResult?: string | null;
    reviewerName?: string | null;
    cancelledByName?: string | null;
    lastProgress?: string | null;
    lastProgressAt?: string | null;
    actionsText?: string | null;
    wakeup?: { attempt: number; max: number } | null;
    wakeupLimitReached?: number | null;
  },
): string {
  const statusLabel =
    input.status === "unresponsive"
      ? locale === "zh"
        ? "长时间无实质进展"
        : "Unresponsive"
      : input.status === "recovered"
        ? locale === "zh"
          ? "已恢复进展"
          : "Progress resumed"
        : tIn(locale, `agents.status.${input.status}`);
  const meta: string[] = [];
  if (input.taskId) meta.push(`- Task ID: \`${input.taskId}\``);
  if (input.branch?.trim()) meta.push(`- ${tIn(locale, "agents.task.branch")}: \`${input.branch.trim()}\``);
  if (input.prUrl?.trim()) meta.push(`- ${tIn(locale, "agents.task.prUrl")}: ${input.prUrl.trim()}`);
  const tests = trimReceiptText(input.testResult, 300);
  if (tests) meta.push(`- ${tIn(locale, "agents.task.testResult")}: ${tests}`);
  if (input.status === "in_review" && input.reviewerName?.trim()) {
    meta.push(`- ${tIn(locale, "agents.task.reviewer")}: ${input.reviewerName.trim()}`);
  }

  const parts = [`**${input.title}** · ${statusLabel}`];
  if (meta.length) parts.push(meta.join("\n"));

  if (input.status === "cancelled") {
    const by = input.cancelledByName?.trim();
    parts.push(
      locale === "zh"
        ? `${by ? `已由 ${by} 取消` : "该任务已取消"}，执行已停止。`
        : `${by ? `Cancelled by ${by}` : "This task was cancelled"}; execution has been stopped.`,
    );
    if (input.wakeup) {
      parts.push(
        locale === "zh"
          ? "自动唤醒反馈：该任务已取消并停止执行，请简短向用户确认取消状态，切勿误报成功，也不要自动重开或重复创建相同任务。"
          : "Auto-wakeup feedback: this task was cancelled and execution has stopped. Briefly confirm the cancellation to the user — do not report it as succeeded, and do not automatically reopen or recreate it.",
      );
    }
  } else if (input.status === "unresponsive") {
    const lastProg = trimReceiptText(input.lastProgress, 400);
    const lines = [
      lastProg ? (locale === "zh" ? `- 最后进展：${lastProg}` : `- Last progress: ${lastProg}`) : "",
      input.lastProgressAt ? (locale === "zh" ? `- 最后进展时间：${input.lastProgressAt}` : `- Last progress at: ${input.lastProgressAt}`) : "",
      input.actionsText ? (locale === "zh" ? `- 可选操作：${input.actionsText}` : `- Suggested actions: ${input.actionsText}`) : "",
    ].filter(Boolean);
    if (lines.length) parts.push(lines.join("\n"));
    if (input.wakeup) {
      parts.push(
        locale === "zh"
          ? "自动唤醒提醒：该任务长时间没有实质进展，请向用户说明当前停滞情况、最后进展与可选操作（发纠偏指令、暂停、重派或取消），不要重复创建相同任务。"
          : "Auto-wakeup alert: this task has had no substantive progress for an extended period. Inform the user of the stall, last progress, and available options (steer, pause, reassign, or cancel) without creating duplicate tasks.",
      );
    }
  } else if (input.status === "recovered") {
    const lastProg = trimReceiptText(input.lastProgress, 400);
    parts.push(
      locale === "zh"
        ? `任务已恢复实质进展${lastProg ? `：${lastProg}` : ""}，无响应提醒已解除。`
        : `Task resumed substantive progress${lastProg ? `: ${lastProg}` : ""}; unresponsive alert cleared.`,
    );
  } else if (input.status === "blocked") {
    const reason = trimReceiptText(input.blockedReason, 1000);
    if (reason) parts.push(reason);
    if (input.wakeupLimitReached) {
      parts.push(
        locale === "zh"
          ? `⚠️ 该任务已自动唤醒排查 ${input.wakeupLimitReached} 次仍处于阻塞，已停止自动唤醒，请真人介入处理。`
          : `⚠️ Auto-wakeup limit (${input.wakeupLimitReached}) reached for this blocked task. Automatic troubleshooting stopped — human intervention required.`,
      );
    } else if (input.wakeup) {
      parts.push(
        locale === "zh"
          ? `自动唤醒排查（${input.wakeup.attempt}/${input.wakeup.max}）：请排查上述阻塞原因，优先直接修复或通过 taskUpdates 解除阻塞/调整方案；若无法自动解决，请向用户说明原因与建议。`
          : `Auto-wakeup troubleshooting (${input.wakeup.attempt}/${input.wakeup.max}): investigate the blocker above and fix it directly or unblock/adjust via taskUpdates; if it cannot be resolved automatically, explain the cause and next steps to the user.`,
      );
    }
  } else {
    const summary = trimReceiptText(input.resultSummary, 1200);
    if (summary) parts.push(summary);
    if (input.status === "done") {
      const comment = trimReceiptText(input.reviewComment, 400);
      if (comment && comment !== summary) parts.push(comment);
    }
    if (input.status === "in_review" && input.wakeupLimitReached) {
      parts.push(
        locale === "zh"
          ? `⚠️ 本对话已验收 ${input.wakeupLimitReached} 次仍未通过，已停止自动验收，请真人决定。`
          : `⚠️ This conversation has reviewed it ${input.wakeupLimitReached} times. Automatic reviews stopped: a person decides.`,
      );
    } else if (input.status === "in_review" && input.wakeup) {
      parts.push(
        locale === "zh"
          ? "自动唤醒验收：这项任务由本对话验收。请对照任务卡的验收标准核对改动与测试，用 task_review 给出 approve 或 request_changes（写明要改什么），再把结论告诉用户（不要重复创建相同任务）。"
          : "Auto-wakeup review: this conversation reviews this task. Check the changes and tests against the acceptance criteria of its card, give your verdict with task_review (approve, or request_changes saying what to change), then tell the user (do not create duplicate tasks).",
      );
    } else if (input.wakeup) {
      parts.push(
        locale === "zh"
          ? "自动唤醒总结：请向用户汇总该任务的最终结果、关键改动/验证情况与下一步建议（不要重复创建相同任务）。"
          : "Auto-wakeup summary: summarize the final outcome, key changes/verification, and recommended next steps for the user (do not create duplicate tasks).",
      );
    }
  }
  return parts.join("\n\n").slice(0, 4000);
}

type Row = typeof agentChats.$inferSelect;

/**
 * When an agent worked on what: from the first message an answer settles, or the answer before it, to the answer, by
 * whose id it goes. What still waits for one goes by `openKey`.
 */
type TurnMessage = Pick<AgentMessageInfo, "id" | "seq" | "fromType" | "fromAgentId" | "toAgentId" | "kind" | "replyToId">;

export function chatTurns(messages: TurnMessage[], openKey: string): { key: string; agentId: string; from: number; to: number }[] {
  const turns: ReturnType<typeof chatTurns> = [];
  const seqOf = new Map(messages.map((m) => [m.id, m.seq]));
  let pending: TurnMessage[] = [];
  let before = 0;
  for (const m of messages) {
    if (m.fromType === "human" || m.id.startsWith(CHAT_WAKEUP_PREFIX)) pending.push(m);
    else if (m.fromType === "agent" && m.fromAgentId && m.kind !== "status_update" && !m.id.startsWith(CHAT_RECEIPT_PREFIX)) {
      const from = Math.max(before, pending[0]?.seq ?? before);
      if (from) turns.push({ key: m.id, agentId: m.fromAgentId, from, to: m.seq });
      const upTo = (m.replyToId && seqOf.get(m.replyToId)) || m.seq;
      pending = pending.filter((p) => p.seq > upTo);
      before = m.seq;
    }
  }
  const agentId = pending.at(-1)?.toAgentId;
  if (agentId) turns.push({ key: openKey, agentId, from: Math.max(before, pending[0]!.seq), to: Infinity });
  return turns;
}

/**
 * Messages answered in this turn, same range as the runner's `takenTogether`.
 * An interrupt is answered alone; a wakeup or `/compact` is a turn of its own; consecutive human messages stay together.
 *
 * @param waiting Pending messages, oldest first.
 * @returns The messages this turn actually answers.
 */
function answeredTogether<T extends { id: string; fromType: string; body: string; interrupt?: boolean | null }>(waiting: T[]): T[] {
  const jumped = [...waiting].reverse().find((m) => m.interrupt);
  if (jumped) return [jumped];
  const alone = (m: T) => m.fromType !== "human" || m.id.startsWith(CHAT_WAKEUP_PREFIX) || m.body.trim() === CHAT_COMPACT;
  const end = waiting.findIndex(alone);
  return end < 0 ? waiting : waiting.slice(0, Math.max(end, 1));
}

/** What a conversation is called until its agent finds a better name: its first sentence. */
export function firstTitle(body: string): string {
  const clean = body
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/[#>*`[\]()]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const first = clean.split(/[。！？!?\n]/).find((s) => s.trim())?.trim() ?? clean;
  return first.length > 36 ? `${first.slice(0, 35).trimEnd()}…` : first;
}

/** Why a task went to whom, with what: in words for the person. */
export function whyDispatched(d: Dispatch, why: string): string {
  const percent = d.left === null ? "" : `${d.left}%`;
  return [
    why,
    d.insteadOf ? t("agents.dispatch.instead", { from: d.insteadOf.name, to: d.agent.name }) : "",
    d.saves ? t("agents.dispatch.saves", { name: d.agent.name, percent }) : percent && !d.insteadOf ? t("agents.dispatch.left", { name: d.agent.name, percent }) : "",
  ]
    .filter(Boolean)
    .join(" ");
}

export type AgentChats = ReturnType<typeof createAgentChats>;

const describeToolsProgress = (tools: readonly AgentToolUse[], locale: Locale): string => {
  const latest = [...tools].reverse().find((u) => u.status === "running") ?? tools.at(-1);
  if (!latest) return locale === "zh" ? "尚未收到实质进展" : "no substantive progress reported yet";
  const detail = latest.what?.trim() ? `${latest.name}: ${latest.what.trim()}` : latest.name;
  return trimReceiptText(detail, 240);
};

export function createAgentChats(app: FastifyInstance) {
  const { db } = app;
  const collab = app.agentCollab;
  /** In-memory live thinking/tool activity per active chat turn, cleared once persisted onto the reply message. */
  const liveActivity = new Map<string, AgentChatActivity>();
  /** Of each live trace, at which report each of its steps changed last: whoever follows it gets only what is new. */
  const liveRevs = new WeakMap<AgentToolUse[], { trace: string; rev: number; at: number[] }>();
  const liveSince = (id: string, since?: string): AgentChatActivity | null => {
    const live = liveActivity.get(id);
    const revs = live && liveRevs.get(live.tools);
    if (!live || !revs) return live ?? null;
    const rev = `${revs.trace}.${revs.rev}`;
    const [trace, seen] = since?.split(".") ?? [];
    if (trace !== revs.trace || !/^\d+$/.test(seen ?? "") || Number(seen) > revs.rev) return { ...live, rev };
    const changed = live.tools.flatMap((_, i) => (revs.at[i]! > Number(seen) ? [i] : []));
    return { ...live, rev, changed, tools: changed.map((i) => live.tools[i]!) };
  };
  const keepInterruptedActivity = (chatId: string, cause: string, now: Date) => {
    const live = liveActivity.get(chatId);
    if (!live?.replyToId || !live.tools.length) return;
    const activity = live.tools.map((tool) => tool.status === "running" || !tool.status
      ? { ...tool, status: "interrupted" as const, statusReason: cause, finishedAt: now.toISOString() }
      : tool,
    );
    db.update(agentMessages).set({ activity })
      .where(and(eq(agentMessages.id, live.replyToId), eq(agentMessages.threadId, threadOf(chatId)))).run();
  };
  /** In-memory unresponsive alert state per active waiting chat turn, cleared on recovery or turn settlement. */
  const unresponsiveState = new Map<string, { info: AgentUnresponsiveInfo; replyToId: string }>();
  /** Short-lived client idempotency key -> messageId map to prevent duplicate messages on retry. */
  const sentByKey = new Map<string, { messageId: string; at: number }>();

  const nextMsgSeq = () =>
    (db.$client.prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS s FROM agent_messages").get() as { s: number } | undefined)?.s ?? 1;

  const insertChatStatusMessage = (
    chat: Pick<Row, "id" | "spaceId" | "projectId">,
    id: string,
    body: string,
    now: Date,
  ): AgentMessageInfo | null => {
    const seq = nextMsgSeq();
    const inserted = db
      .insert(agentMessages)
      .values({
        id,
        seq,
        spaceId: chat.spaceId,
        projectId: chat.projectId,
        threadId: threadOf(chat.id),
        fromType: "system",
        kind: "status_update",
        body,
        createdAt: now,
      })
      .onConflictDoNothing()
      .returning()
      .get();
    if (!inserted) return null;
    app.liveEvents?.notifyAgentsChanged(chat.spaceId);
    return {
      id: inserted.id,
      seq: inserted.seq,
      cursor: `seq:${inserted.seq}`,
      spaceId: inserted.spaceId,
      taskId: null,
      projectId: inserted.projectId,
      threadId: inserted.threadId,
      fromType: "system",
      fromAgentId: null,
      fromUserId: null,
      senderName: "System",
      toAgentId: null,
      recipientName: null,
      kind: inserted.kind,
      body: inserted.body,
      files: [],
      attachmentUrl: null,
      replyToId: null,
      mentions: [],
      round: inserted.round,
      pageId: null,
      commentThreadId: null,
      answeredAt: null,
      question: null,
      answerTo: null,
      readBy: [],
      createdAt: inserted.createdAt.toISOString(),
    };
  };

  /** An answer is awaited as long as a message of the person's has none. */
  const waiting = (id: string) =>
    unanswered(
      db
        // Not whole rows: what was done for an answer is long, and this is asked for every conversation of a list.
        .select({ id: agentMessages.id, seq: agentMessages.seq, fromType: agentMessages.fromType, fromAgentId: agentMessages.fromAgentId, toAgentId: agentMessages.toAgentId, mentions: agentMessages.mentions, kind: agentMessages.kind, replyToId: agentMessages.replyToId, interrupt: agentMessages.interrupt, interruptAfterSeq: agentMessages.interruptAfterSeq })
        .from(agentMessages)
        .where(eq(agentMessages.threadId, threadOf(id)))
        .orderBy(desc(agentMessages.seq))
        .limit(50)
        .all(),
    ).length > 0;
  function linkTask(taskId: string, chatId: string, messageId: string, reviewing: boolean) {
    db.insert(agentTaskChats).values({ taskId, chatId, messageId, reviewing }).onConflictDoNothing().run();
    if (reviewing) db.update(agentTaskChats).set({ reviewing }).where(and(eq(agentTaskChats.taskId, taskId), eq(agentTaskChats.chatId, chatId))).run();
    collab.syncReviewer(taskId);
  }

  /** Message seq is unique across all threads, so the next one comes after every thread's last. */
  const globalSeq = () => (db.$client.prepare("SELECT COALESCE(MAX(seq), 0) AS m FROM agent_messages").get() as { m: number }).m;

  /**
   * Hands unanswered messages to the current chat agent once the previous agent is no longer answering.
   * A later reply from another agent still does not settle those messages by itself.
   *
   * @param chat Conversation whose leftover open messages should move.
   */
  function handOffIdleOpenMessages(chat: Row, force = false): void {
    if (!chat.agentId) return;
    const messages = db
      .select({
        id: agentMessages.id,
        seq: agentMessages.seq,
        fromType: agentMessages.fromType,
        fromAgentId: agentMessages.fromAgentId,
        toAgentId: agentMessages.toAgentId,
        mentions: agentMessages.mentions,
        readBy: agentMessages.readBy,
        kind: agentMessages.kind,
        replyToId: agentMessages.replyToId,
        interrupt: agentMessages.interrupt,
        interruptAfterSeq: agentMessages.interruptAfterSeq,
      })
      .from(agentMessages)
      .where(eq(agentMessages.threadId, threadOf(chat.id)))
      .all();
    const open = unanswered(messages);
    const stranded = open.filter((m) => m.toAgentId && m.toAgentId !== chat.agentId && !(m.mentions.length === 1 && m.mentions[0] === m.toAgentId));
    if (!stranded.length) return;
    const live = liveActivity.get(chat.id);
    const answeringId = chatTurnOf(messages, live?.replyToId).now?.toAgentId;
    if (!force && live && answeringId && answeringId !== chat.agentId) return;
    const previousIds = [...new Set(stranded.map((m) => m.toAgentId!))];
    const stillRunning = previousIds.some((agentId) => {
      const agent = db.select({ identityId: agents.identityId }).from(agents).where(eq(agents.id, agentId)).get();
      if (!agent) return false;
      const ident = db.select({ runningTaskIds: agentIdentities.runningTaskIds }).from(agentIdentities).where(eq(agentIdentities.id, agent.identityId)).get();
      return (ident?.runningTaskIds ?? []).includes(`${CHAT_WORK}${chat.id}`);
    });
    if (!force && stillRunning) return;
    for (const m of stranded) {
      // The next agent may already have read this as a mention. Clear that so the inbox delivers it again.
      db.update(agentMessages).set({ toAgentId: chat.agentId, readBy: m.readBy.filter((id) => id !== chat.agentId) }).where(eq(agentMessages.id, m.id)).run();
    }
    app.liveEvents?.notifyAgentsChanged(chat.spaceId);
  }

  function transferReviews(chat: Row, next: string) {
    const linked = db.select({ task: agentTasks }).from(agentTasks)
      .innerJoin(agentTaskChats, eq(agentTaskChats.taskId, agentTasks.id))
      .where(and(eq(agentTaskChats.chatId, chat.id), eq(agentTaskChats.reviewing, true),
        eq(agentTasks.spaceId, chat.spaceId), eq(agentTasks.ownerUserId, chat.ownerUserId),
        notInArray(agentTasks.status, ["done", "cancelled"]))).all();
    for (const { task } of linked) {
      if (collab.reviewChats(task.id)[0]?.id !== chat.id) continue;
      db.update(agentTasks).set({ reviewerAgentId: next, version: task.version + 1 }).where(eq(agentTasks.id, task.id)).run();
      if (task.status === "in_review" && chat.agentId) {
        const prefix = chatWakeupTaskPrefix(task.id, "in_review");
        const pending = unanswered(db.select().from(agentMessages).where(eq(agentMessages.threadId, threadOf(chat.id))).all())
          .filter((m) => m.id.startsWith(prefix) && m.toAgentId === chat.agentId);
        for (const m of pending) db.update(agentMessages).set({ toAgentId: next }).where(eq(agentMessages.id, m.id)).run();
      }
    }
  }

  const tasksByChat = (spaceId: string, chatIds: string[]) => {
    const counts = new Map<string, { running: number; ids: string[] }>();
    if (!chatIds.length) return counts;
    const rows = db
      .select({ chatId: agentTaskChats.chatId, id: agentTasks.id, status: agentTasks.status })
      .from(agentTasks)
      .innerJoin(agentTaskChats, eq(agentTaskChats.taskId, agentTasks.id))
      .where(
        and(
          eq(agentTasks.spaceId, spaceId),
          notInArray(agentTasks.status, ["done", "cancelled"]),
          inArray(agentTaskChats.chatId, chatIds),
        ),
      )
      .all();
    for (const r of rows) {
      const chatId = r.chatId;
      const group = counts.get(chatId) ?? { running: 0, ids: [] };
      group.ids.push(r.id);
      if (r.status === "claimed" || r.status === "in_progress") group.running++;
      counts.set(chatId, group);
    }
    return counts;
  };
  type OwnerMeta = { name: string; avatar: string | null };
  const ownerMap = (ids: readonly string[]) => {
    const unique = [...new Set(ids.filter(Boolean))];
    if (!unique.length) return new Map<string, OwnerMeta>();
    return new Map(
      db
        .select({ id: users.id, name: users.name, avatar: users.avatar })
        .from(users)
        .where(inArray(users.id, unique))
        .all()
        .map((u) => [u.id, { name: u.name, avatar: avatarUrl(u) }] as const),
    );
  };
  const ownerOf = (userId: string, owners?: Map<string, OwnerMeta>): OwnerMeta | null => {
    const hit = owners?.get(userId);
    if (hit) return hit;
    const u = db.select({ id: users.id, name: users.name, avatar: users.avatar }).from(users).where(eq(users.id, userId)).get();
    return u ? { name: u.name, avatar: avatarUrl(u) } : null;
  };
  const unsummarizedStatsOf = (chatId: string, summarizedSeq: number): { chars: number; messageCount: number } => {
    const res = db.$client
      .prepare(
        "SELECT COALESCE(SUM(LENGTH(body)), 0) AS chars, COUNT(*) AS messageCount FROM agent_messages WHERE thread_id = ? AND seq > ? AND kind <> 'status_update'",
      )
      .get(threadOf(chatId), summarizedSeq) as { chars: number; messageCount: number } | undefined;
    return { chars: res?.chars ?? 0, messageCount: res?.messageCount ?? 0 };
  };
  const resolveModelContextLimit = (agentId: string | null, chatModel: string): number | null => {
    const trimmed = chatModel.trim();
    if (!agentId) return trimmed ? modelContextLimit(trimmed) : null;
    const rowAgent = db
      .select({ identityModel: agentIdentities.model, tuning: agentIdentities.tuning })
      .from(agents)
      .innerJoin(agentIdentities, eq(agentIdentities.id, agents.identityId))
      .where(eq(agents.id, agentId))
      .get();
    const effectiveModel = trimmed || rowAgent?.identityModel?.trim() || rowAgent?.tuning?.defaults?.model?.trim() || "";
    return effectiveModel ? modelContextLimit(effectiveModel, rowAgent?.tuning ?? null) : null;
  };
  const isArchivedFor = (userId: string, chatId: string): boolean =>
    !!db
      .select({ chatId: agentChatArchives.chatId })
      .from(agentChatArchives)
      .where(and(eq(agentChatArchives.userId, userId), eq(agentChatArchives.chatId, chatId)))
      .get();

  const setArchivedFor = (userId: string, chatId: string, archived: boolean, now: Date): boolean => {
    const was = isArchivedFor(userId, chatId);
    if (archived) {
      db.insert(agentChatArchives)
        .values({ userId, chatId, archivedAt: now })
        .onConflictDoUpdate({ target: [agentChatArchives.userId, agentChatArchives.chatId], set: { archivedAt: now } })
        .run();
    } else {
      db.delete(agentChatArchives).where(and(eq(agentChatArchives.userId, userId), eq(agentChatArchives.chatId, chatId))).run();
    }
    return was;
  };

  const toInfo = (
    { ownerUserId, archivedAt: _legacyArchivedAt, usageBy, createdAt, updatedAt, ...row }: Row,
    runningTasksCount = 0,
    owners?: Map<string, OwnerMeta>,
    archived?: boolean,
  ): AgentChatInfo => {
    const isWaiting = waiting(row.id);
    const live = isWaiting ? liveActivity.get(row.id) : undefined;
    const stalled = isWaiting ? (unresponsiveState.get(row.id)?.info ?? live?.unresponsive ?? null) : null;
    const latestTool = live?.tools ? [...live.tools].reverse().find((u) => u.status === "running") ?? live.tools.at(-1) : undefined;
    const tokensUsed = Object.values(usageBy ?? {}).reduce((sum, u) => sum + (u?.tokens ?? 0), 0);
    const owner = ownerOf(ownerUserId, owners);
    const stats = unsummarizedStatsOf(row.id, row.summarizedSeq);
    const compactCfg = normalizeChatAutoCompactConfig(row);
    const effectiveLimit = row.contextLimit ?? resolveModelContextLimit(row.agentId, row.model);
    const occupancy = measuredContextTokens(row.contextTokens, effectiveLimit);
    /** A stored count above the window is a leftover cumulative total. Drop it so a later read cannot revive the percent. */
    if (occupancy === null && typeof row.contextTokens === "number" && typeof effectiveLimit === "number" && row.contextTokens > effectiveLimit) {
      db.update(agentChats).set({ contextTokens: null }).where(eq(agentChats.id, row.id)).run();
    }
    const autoCompact = evaluateChatAutoCompact({
      mode: compactCfg.autoCompactMode,
      customThreshold: compactCfg.autoCompactThreshold,
      customUnit: compactCfg.autoCompactUnit,
      chars: stats.chars,
      messageCount: stats.messageCount,
      contextTokens: occupancy,
      contextLimit: effectiveLimit,
    });
    return {
      ...row,
      ...(owner ? { ownerName: owner.name, ownerAvatar: owner.avatar } : {}),
      backupMode: normalizeChatBackupMode(row),
      ...compactCfg,
      archived: archived ?? isArchivedFor(ownerUserId, row.id),
      waiting: isWaiting,
      runningTasksCount,
      tokensUsed,
      contextTokens: occupancy,
      contextLimit: effectiveLimit,
      autoCompact,
      liveStatus: latestTool ? (latestTool.what || latestTool.name) : null,
      liveToolCount: live?.tools.length ?? 0,
      lastProgressAt: isWaiting ? (live?.progressAt ?? (live?.tools.length ? live.at : null)) : null,
      unresponsive: stalled,
      createdAt: createdAt.toISOString(),
      updatedAt: updatedAt.toISOString(),
    };
  };

  const row = (spaceId: string, id: string) => db.select().from(agentChats).where(and(eq(agentChats.id, id), eq(agentChats.spaceId, spaceId))).get();
  function own(caller: AgentCaller, spaceId: string, id: string): Row {
    const chat = row(spaceId, id);
    if (!chat || caller.type !== "human" || chat.ownerUserId !== caller.userId) throw new HttpError(404, "not_found", "There is no such conversation.");
    return chat;
  }
  /** The agent that answers in it, now or for a message it was given before another took over. */
  function answered(caller: AgentCaller, spaceId: string, id: string): Row {
    const chat = row(spaceId, id);
    const its =
      chat &&
      caller.type === "agent" &&
      chat.ownerUserId === caller.userId &&
      (chat.agentId === caller.agentId ||
        !!db.select({ id: agentMessages.id }).from(agentMessages).where(and(eq(agentMessages.threadId, threadOf(id)), eq(agentMessages.toAgentId, caller.agentId))).get());
    if (!its) throw new HttpError(404, "not_found", "There is no such conversation of yours.");
    return chat;
  }

  function sharedNames(spaceId: string, viewerUserId: string) {
    const hidden = new Map<string, string>();
    const agentNames = new Map(
      db
        .select({ id: agents.id, name: agents.name, kind: agents.kind, owner: agents.ownerUserId })
        .from(agents)
        .where(eq(agents.spaceId, spaceId))
        .all()
        .map((a) => {
          const peer = a.owner !== viewerUserId;
          const label = peer ? (isKnownKind(a.kind) ? a.kind : "other") : a.name;
          if (peer && a.name && label !== a.name) hidden.set(a.name, label);
          return [a.id, label] as const;
        }),
    );
    const userNames = new Map(
      db
        .select({ id: users.id, name: users.name })
        .from(users)
        .all()
        .map((u) => [u.id, u.name]),
    );
    const cleanText = (raw: string) => {
      let text = redactSecrets(raw);
      for (const [real, label] of hidden) {
        if (!text.includes(real)) continue;
        const escaped = real.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        text = text.replace(new RegExp(`(?<![\\w-])${escaped}(?![\\w-])`, "g"), label);
      }
      return text;
    };
    return { agentNames, userNames, cleanText };
  }

  const sharedInfo = (chat: Row, clean: (s: string) => string, owners?: Map<string, OwnerMeta>, archived = false): AgentChatInfo => {
    const owner = ownerOf(chat.ownerUserId, owners);
    const stats = unsummarizedStatsOf(chat.id, chat.summarizedSeq);
    const compactCfg = normalizeChatAutoCompactConfig(chat);
    const effectiveLimit = chat.contextLimit ?? resolveModelContextLimit(chat.agentId, chat.model);
    const occupancy = measuredContextTokens(chat.contextTokens, effectiveLimit);
    return {
      id: chat.id,
      spaceId: chat.spaceId,
      projectId: chat.projectId,
      readOnly: true,
      decisionMode: chat.decisionMode,
      title: clean(chat.title).trim() || chat.createdAt.toISOString().slice(0, 16).replace("T", " ") + " UTC",
      ...(owner ? { ownerName: owner.name, ownerAvatar: owner.avatar } : {}),
      agentId: null,
      model: chat.model,
      effort: chat.effort,
      summary: clean(chat.summary),
      summarizedSeq: chat.summarizedSeq,
      ...compactCfg,
      contextTokens: occupancy,
      contextLimit: effectiveLimit,
      autoCompact: evaluateChatAutoCompact({
        mode: compactCfg.autoCompactMode,
        customThreshold: compactCfg.autoCompactThreshold,
        customUnit: compactCfg.autoCompactUnit,
        chars: stats.chars,
        messageCount: stats.messageCount,
        contextTokens: occupancy,
        contextLimit: effectiveLimit,
      }),
      archived,
      waiting: false,
      createdAt: chat.createdAt.toISOString(),
      updatedAt: chat.updatedAt.toISOString(),
    };
  };

  const DEFAULT_CHAT_PAGE_LIMIT = 30;
  const clampChatLimit = (limit?: number) => Math.max(1, Math.min(200, Math.round(limit ?? DEFAULT_CHAT_PAGE_LIMIT) || DEFAULT_CHAT_PAGE_LIMIT));

  const linkedChatTasks = (caller: AgentCaller, spaceId: string, id: string): AgentTaskInfo[] => db
    .selectDistinct({ id: agentTasks.id })
    .from(agentTasks)
    .innerJoin(agentTaskChats, eq(agentTaskChats.taskId, agentTasks.id))
    .where(and(eq(agentTasks.spaceId, spaceId), eq(agentTaskChats.chatId, id)))
    .orderBy(asc(agentTasks.createdAt))
    .all()
    .map((task) => collab.getTask(spaceId, task.id, caller));

  /** Still named by its first sentence: neither its agent nor a person gave it a name. */
  const hasDefaultTitle = (chat: Row): boolean => {
    if (!chat.title) return true;
    const first = db
      .select({ body: agentMessages.body })
      .from(agentMessages)
      .where(and(eq(agentMessages.threadId, threadOf(chat.id)), eq(agentMessages.fromType, "human")))
      .orderBy(asc(agentMessages.seq))
      .limit(1)
      .get();
    return chat.title === firstTitle(first?.body ?? "");
  };

  function turnFields(id: string) {
    return db.select({
      id: agentMessages.id, seq: agentMessages.seq, fromType: agentMessages.fromType,
      fromAgentId: agentMessages.fromAgentId, toAgentId: agentMessages.toAgentId,
      kind: agentMessages.kind, replyToId: agentMessages.replyToId,
      interrupt: agentMessages.interrupt, interruptAfterSeq: agentMessages.interruptAfterSeq,
    }).from(agentMessages).where(eq(agentMessages.threadId, threadOf(id))).all();
  }

  function hiddenQueue(id: string) {
    return chatTurnOf(turnFields(id), liveActivity.get(id)?.replyToId).queued.map((m) => m.id);
  }

  function queryChatMessagesPage(
    spaceId: string,
    chatId: string,
    opts?: { limit?: number; beforeSeq?: number; afterSeq?: number; excludeNoise?: boolean; hidden?: string[]; messageIds?: string[] },
  ) {
    const limit = clampChatLimit(opts?.limit);
    const baseConds = [
      eq(agentMessages.spaceId, spaceId),
      eq(agentMessages.threadId, threadOf(chatId)),
      ...(opts?.hidden?.length ? [notInArray(agentMessages.id, opts.hidden)] : []),
      ...(opts?.excludeNoise ? [ne(agentMessages.kind, "status_update")] : []),
    ];
    let rows: (typeof agentMessages.$inferSelect)[];
    let hasMore = false;
    if (opts?.messageIds?.length) {
      /** Picked ids stay inside this conversation's thread, so a foreign id cannot leak another chat. */
      rows = db
        .select()
        .from(agentMessages)
        .where(and(...baseConds, inArray(agentMessages.id, opts.messageIds)))
        .orderBy(asc(agentMessages.seq))
        .all();
      hasMore = false;
    } else if (opts?.beforeSeq !== undefined) {
      const fetched = db
        .select()
        .from(agentMessages)
        .where(and(...baseConds, lt(agentMessages.seq, opts.beforeSeq)))
        .orderBy(desc(agentMessages.seq))
        .limit(limit + 1)
        .all();
      hasMore = fetched.length > limit;
      rows = fetched.slice(0, limit).reverse();
    } else if (opts?.afterSeq !== undefined) {
      const fetched = db
        .select()
        .from(agentMessages)
        .where(and(...baseConds, gt(agentMessages.seq, opts.afterSeq)))
        .orderBy(asc(agentMessages.seq))
        .limit(limit + 1)
        .all();
      hasMore = fetched.length > limit;
      rows = fetched.slice(0, limit);
    } else {
      const fetched = db
        .select()
        .from(agentMessages)
        .where(and(...baseConds))
        .orderBy(desc(agentMessages.seq))
        .limit(limit + 1)
        .all();
      hasMore = fetched.length > limit;
      rows = fetched.slice(0, limit).reverse();
    }
    const oldestSeq = rows[0]?.seq ?? null;
    const latestSeq = rows.at(-1)?.seq ?? null;
    const hasOlder =
      oldestSeq !== null &&
      !!db
        .select({ id: agentMessages.id })
        .from(agentMessages)
        .where(and(...baseConds, lt(agentMessages.seq, oldestSeq)))
        .limit(1)
        .get();
    const hasNewer =
      latestSeq !== null &&
      !!db
        .select({ id: agentMessages.id })
        .from(agentMessages)
        .where(and(...baseConds, gt(agentMessages.seq, latestSeq)))
        .limit(1)
        .get();
    return {
      rows,
      hasMore,
      oldestSeq,
      latestSeq,
      nextBeforeSeq: hasOlder ? oldestSeq : null,
      nextAfterSeq: hasNewer ? latestSeq : null,
    };
  }

  function sharedMessages(
    chat: Row,
    caller: AgentCaller,
    names = sharedNames(chat.spaceId, caller.userId),
    opts?: { limit?: number; beforeSeq?: number; afterSeq?: number },
  ) {
    const page = queryChatMessagesPage(chat.spaceId, chat.id, opts);
    // Collaborators only see completed turns so an unanswered question never appears stalled.
    const rows = page.rows.filter((m) => !(m.fromType === "human" && !m.answeredAt));
    // Only link tasks still shared in this project.
    const tasks: Record<string, AgentTaskInfo[]> = {};
    const rowIds = rows.map((m) => m.id);
    const linked = rowIds.length
      ? db
          .select({ id: agentTasks.id, messageId: agentTaskChats.messageId })
          .from(agentTasks)
          .innerJoin(agentTaskChats, eq(agentTaskChats.taskId, agentTasks.id))
          .where(
            and(
              eq(agentTasks.spaceId, chat.spaceId),
              chat.projectId ? eq(agentTasks.projectId, chat.projectId) : isNull(agentTasks.projectId),
              eq(agentTaskChats.chatId, chat.id),
              inArray(agentTaskChats.messageId, rowIds),
            ),
          )
          .orderBy(asc(agentTasks.createdAt))
          .all()
      : [];
    for (const link of linked) {
      if (link.messageId) (tasks[link.messageId] ??= []).push(briefTask(collab.getTask(chat.spaceId, link.id, caller)));
    }
    // A reply that names a task id still gets that task's card, even when the agent pasted a bad link.
    const named = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
    for (const message of rows) {
        if (message.fromType !== "agent" && message.fromType !== "system") continue;
        const ids = [...new Set(message.body.match(named) ?? [])];
      for (const id of ids) {
        const task = db.select({ id: agentTasks.id, sourceChatId: agentTasks.sourceChatId, projectId: agentTasks.projectId })
          .from(agentTasks)
          .where(and(eq(agentTasks.id, id), eq(agentTasks.spaceId, chat.spaceId)))
          .get();
        if (!task || (chat.projectId && task.projectId && task.projectId !== chat.projectId)) continue;
        if (task.sourceChatId && task.sourceChatId !== chat.id) continue;
        const already = (tasks[message.id] ?? []).some((item) => item.id === id);
        if (already) continue;
        linkTask(id, chat.id, message.id, false);
        (tasks[message.id] ??= []).push(briefTask(collab.getTask(chat.spaceId, id, caller)));
      }
    }
    const allLinked = db
      .select({ id: agentTasks.id })
      .from(agentTasks)
      .innerJoin(agentTaskChats, eq(agentTaskChats.taskId, agentTasks.id))
      .where(and(eq(agentTasks.spaceId, chat.spaceId), chat.projectId ? eq(agentTasks.projectId, chat.projectId) : isNull(agentTasks.projectId), eq(agentTaskChats.chatId, chat.id)))
      .orderBy(asc(agentTasks.createdAt))
      .all();
    const seenAll = new Set<string>();
    const allTasks: AgentTaskInfo[] = [];
    for (const link of allLinked) {
      if (seenAll.has(link.id)) continue;
      seenAll.add(link.id);
      allTasks.push(briefTask(collab.getTask(chat.spaceId, link.id, caller)));
    }
    const messages = rows.map((m): AgentMessageInfo => {
      const senderName =
        m.fromType === "system"
          ? "System"
          : m.fromType === "agent"
            ? m.fromAgentId
              ? (names.agentNames.get(m.fromAgentId) ?? "Agent")
              : "Agent"
            : m.fromUserId
              ? (names.userNames.get(m.fromUserId) ?? "Human")
              : "Human";
      return {
        id: m.id,
        seq: m.seq,
        cursor: `seq:${m.seq}`,
        spaceId: m.spaceId,
        projectId: m.projectId,
        threadId: m.threadId,
        taskId: m.taskId,
        fromType: m.fromType,
        fromUserId: m.fromUserId,
        fromAgentId: m.fromAgentId,
        toAgentId: m.toAgentId,
        senderName,
        recipientName: m.toAgentId ? (names.agentNames.get(m.toAgentId) ?? null) : null,
        kind: m.kind,
        body: names.cleanText(m.body),
        files: agentFilesOf(db, m.fileIds),
        attachmentUrl: m.attachmentUrl,
        replyToId: m.replyToId,
        mentions: m.mentions,
        round: m.round,
        pageId: m.pageId,
        commentThreadId: m.commentThreadId,
        answeredAt: m.answeredAt?.toISOString() ?? null,
        question: null,
        answerTo: null,
        readBy: m.readBy,
        createdAt: m.createdAt.toISOString(),
      };
    });
    return {
      messages,
      tasks,
      allTasks,
      hasMore: page.hasMore,
      oldestSeq: page.oldestSeq,
      latestSeq: page.latestSeq,
      nextBeforeSeq: page.nextBeforeSeq,
      nextAfterSeq: page.nextAfterSeq,
    };
  }

  /** Distinct participating agent labels for a conversation (sanitized to kind labels for shared peer chats). */
  function chatAgentLabels(
    chat: Row,
    messages: readonly { fromType: string; fromAgentId: string | null }[],
    agentNames: Map<string, string>,
  ): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    const add = (agentId: string | null) => {
      if (!agentId) return;
      const label = agentNames.get(agentId);
      if (label && !seen.has(label)) {
        seen.add(label);
        out.push(label);
      }
    };
    add(chat.agentId);
    for (const m of messages) if (m.fromType === "agent") add(m.fromAgentId);
    return out;
  }

  /** Compact, budget-capped snippet of a referenced project conversation for context injection. */
  function buildReferencedChat(
    refChat: Row,
    ref: ChatMentionRef,
    viewerUserId: string,
    ownAgentNames: Map<string, string>,
    shared: ReturnType<typeof sharedNames> | null,
  ): AgentReferencedChat {
    const isPeer = refChat.ownerUserId !== viewerUserId;
    const clean = (raw: string) => (isPeer ? shared!.cleanText(raw) : redactSecrets(raw));
    const agentNames = isPeer ? shared!.agentNames : ownAgentNames;
    const userNames = isPeer
      ? shared!.userNames
      : new Map(db.select({ id: users.id, name: users.name }).from(users).all().map((u) => [u.id, u.name]));
    const title = isPeer
      ? sharedInfo(refChat, clean).title
      : clean(refChat.title).trim() || refChat.createdAt.toISOString().slice(0, 16).replace("T", " ") + " UTC";
    const formatFrom = (m: { fromType: string; fromAgentId: string | null; fromUserId: string | null }) =>
      m.fromType === "system"
        ? "System"
        : m.fromType === "agent"
          ? (m.fromAgentId ? (agentNames.get(m.fromAgentId) ?? "Agent") : "Agent")
          : m.fromUserId
            ? (userNames.get(m.fromUserId) ?? "Person")
            : "Person";

    if (ref.mode === "summary") {
      return {
        id: refChat.id,
        title,
        archived: isArchivedFor(viewerUserId, refChat.id),
        readOnly: isPeer,
        agents: chatAgentLabels(refChat, [], agentNames),
        mode: "summary",
        summary: trimReceiptText(clean(refChat.summary), 1000),
        recentTurns: [],
      };
    }

    const hidden = new Set(hiddenQueue(refChat.id));
    if (ref.mode === "messages") {
      const wantedIds = (ref.messageIds ?? []).slice(0, CHAT_MENTION_MAX_MESSAGES);
      // Strictly scope message lookup to the referenced conversation's own space and thread to prevent cross-chat ID leaks.
      const selectedRows = wantedIds.length
        ? db
            .select({
              id: agentMessages.id,
              fromType: agentMessages.fromType,
              fromAgentId: agentMessages.fromAgentId,
              fromUserId: agentMessages.fromUserId,
              kind: agentMessages.kind,
              body: agentMessages.body,
            })
            .from(agentMessages)
            .where(and(eq(agentMessages.spaceId, refChat.spaceId), eq(agentMessages.threadId, threadOf(refChat.id)), inArray(agentMessages.id, wantedIds)))
            .orderBy(asc(agentMessages.seq))
            .all()
            .filter((m) => m.kind !== "status_update" && !hidden.has(m.id))
        : [];
      const perMsgCap = selectedRows.length <= 2 ? 1200 : 500;
      const recentTurns: { id?: string; from: string; body: string }[] = [];
      let remaining = 2400;
      for (const m of selectedRows) {
        if (remaining <= 40) break;
        const body = trimReceiptText(clean(m.body), Math.min(perMsgCap, remaining));
        if (!body) continue;
        recentTurns.push({ id: m.id, from: formatFrom(m), body });
        remaining -= body.length;
      }
      return {
        id: refChat.id,
        title,
        archived: isArchivedFor(viewerUserId, refChat.id),
        readOnly: isPeer,
        agents: chatAgentLabels(refChat, selectedRows, agentNames),
        mode: "messages",
        selectedMessageIds: recentTurns.map((t) => t.id!).filter(Boolean),
        summary: "",
        recentTurns,
      };
    }

    const rows = db
      .select({
        id: agentMessages.id,
        fromType: agentMessages.fromType,
        fromAgentId: agentMessages.fromAgentId,
        fromUserId: agentMessages.fromUserId,
        kind: agentMessages.kind,
        body: agentMessages.body,
      })
      .from(agentMessages)
      .where(and(eq(agentMessages.spaceId, refChat.spaceId), eq(agentMessages.threadId, threadOf(refChat.id))))
      .orderBy(asc(agentMessages.seq))
      .all()
      .filter((m) => m.kind !== "status_update" && !hidden.has(m.id));
    const agentsList = chatAgentLabels(refChat, rows, agentNames);
    const summary = trimReceiptText(clean(refChat.summary), 1000);
    const rounds = Math.min(CHAT_MENTION_MAX_TURNS, Math.max(1, ref.turns ?? CHAT_MENTION_DEFAULT_TURNS));
    const recentRows = rows.slice(-(rounds * 2));
    const recentTurns: { id?: string; from: string; body: string }[] = [];
    let remaining = 2400 - summary.length;
    for (let i = recentRows.length - 1; i >= 0 && remaining > 40; i--) {
      const m = recentRows[i]!;
      const body = trimReceiptText(clean(m.body), Math.min(420, remaining));
      if (!body) continue;
      recentTurns.unshift({ id: m.id, from: formatFrom(m), body });
      remaining -= body.length;
    }
    return {
      id: refChat.id,
      title,
      archived: isArchivedFor(viewerUserId, refChat.id),
      readOnly: isPeer,
      agents: agentsList,
      mode: "recent",
      summary,
      recentTurns,
    };
  }

  /** Whether a caller may read `chat` (own chat, or a shared project chat in the same space; private chats hidden when on another's task). */
  function canReadChat(caller: AgentCaller, spaceId: string, chat: Row | undefined, onOthersTask = false): chat is Row {
    if (!chat || chat.spaceId !== spaceId) return false;
    if (chat.ownerUserId === caller.userId) {
      if (onOthersTask && !chat.projectId) return false;
      return true;
    }
    if (!chat.projectId) return false;
    return !!db.select({ id: agentProjects.id }).from(agentProjects).where(and(eq(agentProjects.id, chat.projectId), eq(agentProjects.spaceId, spaceId))).get();
  }

  const teamOf = (userId: string, spaceId: string) => collab.listAgents(spaceId, { viewer: { userId, all: false } }).filter((a) => !a.parentAgentId && !a.revokedAt);
  function requireAgent(userId: string, spaceId: string, agentId: string) {
    if (!teamOf(userId, spaceId).some((a) => a.id === agentId)) throw new HttpError(400, "unknown_agent", "Talk with one of your own agents in this space.");
  }
  function requireProject(spaceId: string, projectId: string | null) {
    if (projectId && !db.select({ id: agentProjects.id }).from(agentProjects).where(and(eq(agentProjects.id, projectId), eq(agentProjects.spaceId, spaceId))).get()) {
      throw new HttpError(404, "unknown_project", "There is no such project in this space.");
    }
  }

  return {
    archived(caller: AgentCaller, spaceId: string): ArchivedChatInfo[] {
      const rows = db
        .select({ chat: agentChats })
        .from(agentChats)
        .innerJoin(agentChatArchives, and(eq(agentChatArchives.chatId, agentChats.id), eq(agentChatArchives.userId, caller.userId)))
        .where(and(eq(agentChats.spaceId, spaceId), or(eq(agentChats.ownerUserId, caller.userId), isNotNull(agentChats.projectId))))
        .orderBy(desc(agentChatArchives.archivedAt))
        .all()
        .map((r) => r.chat);
      const names = rows.some((r) => r.ownerUserId !== caller.userId) ? sharedNames(spaceId, caller.userId) : null;
      const owners = ownerMap(rows.map((r) => r.ownerUserId));
      const projectIds = [...new Set(rows.map((r) => r.projectId).filter((id): id is string => !!id))];
      const projectNames = new Map(
        (projectIds.length
          ? db.select({ id: agentProjects.id, name: agentProjects.name }).from(agentProjects).where(inArray(agentProjects.id, projectIds)).all()
          : []
        ).map((p) => [p.id, p.name]),
      );
      return rows.map((r) => ({
        ...(r.ownerUserId === caller.userId ? toInfo(r, 0, owners, true) : sharedInfo(r, names!.cleanText, owners, true)),
        projectName: r.projectId ? (projectNames.get(r.projectId) ?? null) : null,
      }));
    },

    /**
     * Restores archived conversations in this person's own view. Every id must be readable and archived for the caller.
     * @param ids Conversation ids to unarchive.
     */
    unarchiveMany(caller: AgentCaller, spaceId: string, ids: string[], now = new Date()): { ok: true; ids: string[] } {
      if (caller.type !== "human") throw new HttpError(403, "human_only", "Only a person may restore archived conversations.");
      const unique = [...new Set(ids)];
      const found = unique.map((id) => {
        const chat = row(spaceId, id);
        if (!canReadChat(caller, spaceId, chat) || !isArchivedFor(caller.userId, id)) {
          throw new HttpError(404, "not_found", "There is no such conversation.");
        }
        return chat;
      });
      db.transaction(() => {
        for (const chat of found) {
          const wasArchived = setArchivedFor(caller.userId, chat.id, false, now);
          if (chat.ownerUserId === caller.userId && wasArchived) {
            db.update(agentChats).set({ updatedAt: now }).where(eq(agentChats.id, chat.id)).run();
          }
        }
      });
      return { ok: true, ids: unique };
    },

    /** For good, with all that was said in it. The tasks made in it stay. */
    remove(caller: AgentCaller, spaceId: string, id: string): void {
      const chat = own(caller, spaceId, id);
      const agentIds = db
        .select({ fromAgentId: agentMessages.fromAgentId, toAgentId: agentMessages.toAgentId })
        .from(agentMessages)
        .where(and(eq(agentMessages.spaceId, spaceId), or(inArray(agentMessages.threadId, [threadOf(id), oldThreadOf(id)]), like(agentMessages.threadId, `${branchPrefixOf(id)}%`))))
        .all()
        .flatMap((m) => [m.fromAgentId, m.toAgentId])
        .filter((agentId): agentId is string => !!agentId);
      enqueueChatCliSessionCleanups(app, chat, agentIds);
      db.transaction((tx) => {
        tx.delete(agentMessages)
          .where(and(eq(agentMessages.spaceId, spaceId), or(inArray(agentMessages.threadId, [threadOf(id), oldThreadOf(id)]), like(agentMessages.threadId, `${branchPrefixOf(id)}%`))))
          .run();
        tx.delete(agentChats).where(eq(agentChats.id, id)).run();
      });
      liveActivity.delete(id);
      unresponsiveState.delete(id);
    },

    /**
     * Deletes owned conversations for good. Shared chats of others are refused; nothing is deleted unless every id is owned.
     * @param ids Conversation ids to delete.
     */
    removeMany(caller: AgentCaller, spaceId: string, ids: string[]): { ok: true; ids: string[] } {
      if (caller.type !== "human") throw new HttpError(403, "human_only", "Only a person may delete conversations.");
      const unique = [...new Set(ids)];
      for (const id of unique) own(caller, spaceId, id);
      for (const id of unique) this.remove(caller, spaceId, id);
      return { ok: true, ids: unique };
    },

    list(caller: AgentCaller, spaceId: string): AgentChatInfo[] {
      const rows = db
        .select({ chat: agentChats })
        .from(agentChats)
        .leftJoin(agentChatArchives, and(eq(agentChatArchives.chatId, agentChats.id), eq(agentChatArchives.userId, caller.userId)))
        .where(and(eq(agentChats.spaceId, spaceId), or(eq(agentChats.ownerUserId, caller.userId), isNotNull(agentChats.projectId)), isNull(agentChatArchives.chatId)))
        .orderBy(desc(agentChats.updatedAt))
        .all()
        .map((r) => r.chat);
      const groups = tasksByChat(spaceId, rows.map((r) => r.id));
      const names = rows.some((r) => r.ownerUserId !== caller.userId) ? sharedNames(spaceId, caller.userId) : null;
      const owners = ownerMap(rows.map((r) => r.ownerUserId));
      return rows.map((r) => {
        if (r.ownerUserId !== caller.userId) return sharedInfo(r, names!.cleanText, owners, false);
        const group = groups.get(r.id);
        return { ...toInfo(r, group?.running, owners, false), openTaskIds: group?.ids ?? [] };
      });
    },

    /** Lists or searches readable conversations (own + shared project chats, active and/or archived) with pagination for MCP and API clients. */
    query(
      caller: AgentCaller,
      spaceId: string,
      input: AgentChatQueryInput,
      opts: { onOthersTask?: boolean } = {},
    ): AgentChatQueryResponse {
      if (input.projectId) requireProject(spaceId, input.projectId);
      const visibility = opts.onOthersTask
        ? isNotNull(agentChats.projectId)
        : or(eq(agentChats.ownerUserId, caller.userId), isNotNull(agentChats.projectId));
      const joined = db
        .select({ chat: agentChats, archivedAt: agentChatArchives.archivedAt })
        .from(agentChats)
        .leftJoin(agentChatArchives, and(eq(agentChatArchives.chatId, agentChats.id), eq(agentChatArchives.userId, caller.userId)))
        .where(
          and(
            eq(agentChats.spaceId, spaceId),
            visibility,
            input.projectId ? eq(agentChats.projectId, input.projectId) : undefined,
            input.archived === "active" ? isNull(agentChatArchives.chatId) : input.archived === "archived" ? isNotNull(agentChatArchives.chatId) : undefined,
          ),
        )
        .orderBy(desc(agentChats.updatedAt), desc(agentChats.id))
        .all();
      const rows = joined.map((r) => r.chat);
      const archivedById = new Map(joined.map((r) => [r.chat.id, !!r.archivedAt]));
      const hasPeer = rows.some((r) => r.ownerUserId !== caller.userId);
      const shared = hasPeer ? sharedNames(spaceId, caller.userId) : null;
      const ownAgentNames = new Map(
        db.select({ id: agents.id, name: agents.name }).from(agents).where(eq(agents.spaceId, spaceId)).all().map((a) => [a.id, a.name]),
      );
      const words = (input.q ?? "")
        .toLowerCase()
        .split(/\s+/)
        .filter(Boolean);
      const threadIds = rows.map((r) => threadOf(r.id));
      const threadMsgRows = threadIds.length
        ? db
            .select({ id: agentMessages.id, threadId: agentMessages.threadId, fromType: agentMessages.fromType, fromAgentId: agentMessages.fromAgentId, kind: agentMessages.kind, body: agentMessages.body })
            .from(agentMessages)
            .where(and(eq(agentMessages.spaceId, spaceId), inArray(agentMessages.threadId, threadIds)))
            .all()
        : [];
      const msgsByThread = new Map<string, typeof threadMsgRows>();
      for (const m of threadMsgRows) {
        const list = msgsByThread.get(m.threadId);
        if (list) list.push(m);
        else msgsByThread.set(m.threadId, [m]);
      }
      const owners = ownerMap(rows.map((r) => r.ownerUserId));
      const matched: AgentChatListItem[] = [];
      for (const r of rows) {
        const isPeer = r.ownerUserId !== caller.userId;
        const isArchived = archivedById.get(r.id) ?? false;
        const base = isPeer ? sharedInfo(r, shared!.cleanText, owners, isArchived) : toInfo(r, 0, owners, isArchived);
        const msgs = msgsByThread.get(threadOf(r.id)) ?? [];
        const agentLabels = chatAgentLabels(r, msgs, isPeer ? shared!.agentNames : ownAgentNames);
        if (words.length) {
          const clean = (raw: string) => (isPeer ? shared!.cleanText(raw) : redactSecrets(raw));
          const headerText = `${base.title} ${base.summary} ${agentLabels.join(" ")}`.toLowerCase();
          let ok = words.every((w) => headerText.includes(w));
          if (!ok) {
            const hidden = new Set(caller.type === "agent" ? hiddenQueue(r.id) : []);
            const fullText = `${headerText}\n${msgs
              .filter((m) => m.kind !== "status_update" && !hidden.has(m.id))
              .map((m) => clean(m.body))
              .join("\n")}`.toLowerCase();
            ok = words.every((w) => fullText.includes(w));
          }
          if (!ok) continue;
        }
        matched.push({ ...base, agents: agentLabels });
      }
      const total = matched.length;
      const page = matched.slice(input.offset, input.offset + input.limit);
      const next = input.offset + page.length;
      return { chats: page, total, nextOffset: page.length && next < total ? next : null };
    },

    /** Reads a readable conversation's metadata and paginated message history (same access and peer-sanitization rules as web UI). */
    readMessages(
      caller: AgentCaller,
      spaceId: string,
      id: string,
      input: AgentChatMessagesQueryInput,
      opts: { onOthersTask?: boolean } = {},
    ): AgentChatMessagesResponse {
      const chat = row(spaceId, id);
      if (!canReadChat(caller, spaceId, chat, opts.onOthersTask)) {
        throw new HttpError(404, "not_found", "There is no such conversation.");
      }
      const isPeer = chat.ownerUserId !== caller.userId;
      const shared = isPeer ? sharedNames(spaceId, caller.userId) : null;
      const ownAgents = isPeer ? [] : db.select({ id: agents.id, name: agents.name, kind: agents.kind }).from(agents).where(eq(agents.spaceId, spaceId)).all();
      const ownAgentNames = shared?.agentNames ?? new Map(ownAgents.map((a) => [a.id, a.name]));
      const driver = ownAgents.find((a) => a.id === chat.agentId)?.kind === "codex" ? "codex" : "cli";
      const userNames = isPeer
        ? shared!.userNames
        : new Map(db.select({ id: users.id, name: users.name }).from(users).all().map((u) => [u.id, u.name]));
      const totalRow = db.$client
        .prepare(
          input.excludeNoise
            ? "SELECT COUNT(*) AS n FROM agent_messages WHERE space_id = ? AND thread_id = ? AND kind <> 'status_update'"
            : "SELECT COUNT(*) AS n FROM agent_messages WHERE space_id = ? AND thread_id = ?",
        )
        .get(spaceId, threadOf(chat.id)) as { n: number } | undefined;
      const hidden = caller.type === "agent" ? hiddenQueue(chat.id) : [];
      const total = Math.max(0, (totalRow?.n ?? 0) - hidden.length);
      const emptyPage = { rows: [] as (typeof agentMessages.$inferSelect)[], hasMore: false, oldestSeq: null, latestSeq: null, nextBeforeSeq: null, nextAfterSeq: null };
      const page =
        input.ref === "summary" || (input.ref === "messages" && !input.messageIds?.length)
          ? emptyPage
          : queryChatMessagesPage(spaceId, chat.id, {
              hidden,
              limit: input.ref === "recent" ? (input.turns ?? CHAT_MENTION_DEFAULT_TURNS) : input.limit,
              beforeSeq: input.ref ? undefined : input.beforeSeq,
              afterSeq: input.ref ? undefined : input.afterSeq,
              excludeNoise: input.excludeNoise,
              ...(input.ref === "messages" ? { messageIds: input.messageIds } : {}),
            });
      const pageRows = page.rows;
      const messages = pageRows.map((m): AgentMessageInfo => {
        const senderName =
          m.fromType === "system"
            ? "System"
            : m.fromType === "agent"
              ? m.fromAgentId
                ? (ownAgentNames.get(m.fromAgentId) ?? "Agent")
                : "Agent"
              : m.fromUserId
                ? (userNames.get(m.fromUserId) ?? "Human")
                : "Human";
        return {
          id: m.id,
          seq: m.seq,
          cursor: `seq:${m.seq}`,
          spaceId: m.spaceId,
          projectId: m.projectId,
          threadId: m.threadId,
          taskId: m.taskId,
          fromType: m.fromType,
          fromUserId: m.fromUserId,
          fromAgentId: m.fromAgentId,
          toAgentId: m.toAgentId,
          senderName,
          recipientName: m.toAgentId ? (ownAgentNames.get(m.toAgentId) ?? null) : null,
          kind: m.kind,
          body: isPeer ? shared!.cleanText(m.body) : m.body,
          ...(!isPeer && m.activity?.length ? { activity: m.activity.filter(isPublicToolRecord).map((tool) => ({
            ...tool,
            name: redactSecrets(tool.name),
            what: redactSecrets(tool.what),
            ...(tool.statusReason ? { statusReason: redactSecrets(tool.statusReason) } : {}),
            ...(tool.input ? { input: redactSecrets(tool.input) } : {}),
            ...(tool.output ? { output: redactSecrets(tool.output) } : {}),
            ...(tool.steps ? { steps: tool.steps.map((step) => ({ ...step, title: redactSecrets(step.title) })) } : {}),
          })) } : {}),
          files: agentFilesOf(db, m.fileIds),
          attachmentUrl: m.attachmentUrl,
          replyToId: m.replyToId,
          mentions: m.mentions,
          round: m.round,
          pageId: m.pageId,
          commentThreadId: m.commentThreadId,
          answeredAt: m.answeredAt?.toISOString() ?? null,
          question: null,
          answerTo: null,
          readBy: m.readBy,
          createdAt: m.createdAt.toISOString(),
        };
      });
      const archived = isArchivedFor(caller.userId, chat.id);
      const base = isPeer ? sharedInfo(chat, shared!.cleanText, undefined, archived) : toInfo(chat, 0, undefined, archived);
      const agentSenderRows = db
        .selectDistinct({ fromType: agentMessages.fromType, fromAgentId: agentMessages.fromAgentId })
        .from(agentMessages)
        .where(and(eq(agentMessages.spaceId, spaceId), eq(agentMessages.threadId, threadOf(chat.id)), eq(agentMessages.fromType, "agent")))
        .all();
      const agentsList = chatAgentLabels(chat, agentSenderRows, ownAgentNames);
      return {
        chat: { ...base, agents: agentsList, ...(isPeer ? {} : { compactionDriver: driver }) },
        messages,
        ...(!isPeer && !input.ref ? { allTasks: linkedChatTasks(caller, spaceId, id) } : {}),
        total,
        hasMore: page.hasMore,
        oldestSeq: page.oldestSeq,
        latestSeq: page.latestSeq,
        nextBeforeSeq: page.nextBeforeSeq,
        nextAfterSeq: page.nextAfterSeq,
        ...(input.ref ? { ref: input.ref } : {}),
      };
    },

    create(caller: AgentCaller, spaceId: string, input: z.output<typeof agentChatInput>, now = new Date()): AgentChatInfo {
      requireProject(spaceId, input.projectId);
      const project = input.projectId ? app.agentCollab.listProjects(spaceId, caller.userId).find((p) => p.id === input.projectId) : undefined;
      if (input.repository !== undefined && !project?.repositories?.includes(input.repository)) {
        throw new HttpError(400, "unknown_repository", "Choose a repository configured in the project.");
      }
      requireAgent(caller.userId, spaceId, input.agentId);
      const mode: ChatBackupMode =
        input.backupMode === "auto"
          ? "auto"
          : input.backupMode === "off"
            ? "off"
            : input.backupAgentId
              ? "manual"
              : "off";
      if (mode === "manual" && input.backupAgentId) requireAgent(caller.userId, spaceId, input.backupAgentId);
      const backup =
        mode === "manual" && input.backupAgentId
          ? { backupMode: "manual" as const, backupAgentId: input.backupAgentId, backupModel: input.backupModel, backupEffort: input.backupEffort }
          : { backupMode: mode === "auto" ? ("auto" as const) : ("off" as const), backupAgentId: null, backupModel: "", backupEffort: "" };
      const compactCfg = normalizeChatAutoCompactConfig(input);
      const initialLimit = resolveModelContextLimit(input.agentId, input.model);
      return toInfo(
        db
          .insert(agentChats)
          .values({
            ...input,
            repository: input.repository ?? (project?.repository || null),
            ...backup,
            ...compactCfg,
            contextLimit: initialLimit,
            id: randomUUID(),
            spaceId,
            ownerUserId: caller.userId,
            createdAt: now,
            updatedAt: now,
          })
          .returning()
          .get(),
      );
    },

    update(caller: AgentCaller, spaceId: string, id: string, { archived, ...input }: z.output<typeof agentChatUpdateInput>, now = new Date()): AgentChatInfo {
      const hasMetaChanges = Object.values(input).some((v) => v !== undefined);
      // Archiving/unarchiving is strictly per-user: any member who can read the chat may toggle it for their own view only.
      if (!hasMetaChanges && archived !== undefined) {
        const candidate = row(spaceId, id);
        if (caller.type !== "human" || !canReadChat(caller, spaceId, candidate)) {
          throw new HttpError(404, "not_found", "There is no such conversation.");
        }
        const isOwner = candidate.ownerUserId === caller.userId;
        db.transaction(() => {
          const wasArchived = setArchivedFor(caller.userId, candidate.id, archived, now);
          if (isOwner && archived === false && wasArchived) {
            db.update(agentChats).set({ updatedAt: now }).where(eq(agentChats.id, candidate.id)).run();
          }
        });
        const fresh = row(spaceId, candidate.id)!;
        return isOwner
          ? toInfo(fresh, 0, undefined, archived)
          : sharedInfo(fresh, sharedNames(spaceId, caller.userId).cleanText, undefined, archived);
      }

      const chat = own(caller, spaceId, id);
      if (input.agentId && input.agentId !== chat.agentId) requireAgent(caller.userId, spaceId, input.agentId);
      const currentMode = normalizeChatBackupMode(chat);
      const nextMode: ChatBackupMode =
        input.backupMode === "auto"
          ? "auto"
          : input.backupMode === "off"
            ? "off"
            : input.backupAgentId === null
              ? "off"
              : input.backupAgentId
                ? "manual"
                : input.backupMode === "manual"
                  ? chat.backupAgentId
                    ? "manual"
                    : "off"
                  : currentMode;
      const nextBackupAgentId = nextMode === "manual" ? (input.backupAgentId ?? chat.backupAgentId) : null;
      if (nextMode === "manual" && nextBackupAgentId && nextBackupAgentId !== chat.backupAgentId) {
        requireAgent(caller.userId, spaceId, nextBackupAgentId);
      }
      const switched = nextMode === "manual" && nextBackupAgentId !== chat.backupAgentId;
      const backupPatch =
        nextMode === "manual"
          ? {
              backupMode: "manual" as const,
              backupAgentId: nextBackupAgentId,
              ...(switched
                ? {
                    backupModel: input.backupModel ?? "",
                    backupEffort: input.backupEffort ?? "",
                  }
                : {
                    ...(input.backupModel !== undefined ? { backupModel: input.backupModel } : {}),
                    ...(input.backupEffort !== undefined ? { backupEffort: input.backupEffort } : {}),
                  }),
            }
          : { backupMode: nextMode, backupAgentId: null, backupModel: "", backupEffort: "" };
      const compactChanged =
        input.autoCompactMode !== undefined || input.autoCompactThreshold !== undefined || input.autoCompactUnit !== undefined;
      const compactPatch = compactChanged
        ? normalizeChatAutoCompactConfig({
            autoCompactMode: input.autoCompactMode ?? chat.autoCompactMode,
            autoCompactThreshold: input.autoCompactThreshold !== undefined ? input.autoCompactThreshold : chat.autoCompactThreshold,
            autoCompactUnit: input.autoCompactUnit ?? chat.autoCompactUnit,
          })
        : {};
      const patch = {
        ...input,
        ...backupPatch,
        ...compactPatch,
      };
      const agentChanged = input.agentId !== undefined && input.agentId !== chat.agentId;
      const modelChanged = input.model !== undefined && input.model !== chat.model;
      const titleChanged = input.title !== undefined && input.title !== chat.title;
      const nextAgentId = input.agentId ?? chat.agentId;
      const nextModel = input.model ?? chat.model;
      const updated = db.transaction(() => {
        const wasArchived = archived !== undefined ? setArchivedFor(caller.userId, chat.id, archived, now) : false;
        const result = db
          .update(agentChats)
          .set({
            ...patch,
            ...(agentChanged || modelChanged
              ? { contextTokens: null, contextLimit: resolveModelContextLimit(nextAgentId, nextModel) }
              : {}),
            ...(archived === false && wasArchived ? { updatedAt: now } : {}),
          })
          .where(eq(agentChats.id, chat.id))
          .returning()
          .get();
        if (result.agentId && result.agentId !== chat.agentId) transferReviews(chat, result.agentId);
        if (result.agentId && result.agentId !== chat.agentId) {
          const previous = chat.agentId ? teamOf(chat.ownerUserId, spaceId).find((agent) => agent.id === chat.agentId) : undefined;
          const exhausted = quotaOut(previous?.quota);
          handOffIdleOpenMessages(result, exhausted);
          if (exhausted) {
            liveActivity.delete(id);
            unresponsiveState.delete(id);
          }
        }
        return result;
      });
      if (compactChanged || modelChanged || agentChanged || titleChanged || input.decisionMode !== undefined) {
        app.liveEvents?.notifyAgentsChanged(spaceId);
      }

      // Record Agent / model / effort switches in the conversation timeline without interrupting any active turn.
      const effortChanged = input.effort !== undefined && input.effort !== chat.effort;
      if (agentChanged || modelChanged || effortChanged) {
        const lastRow = db
          .select({ seq: agentMessages.seq })
          .from(agentMessages)
          .where(eq(agentMessages.threadId, threadOf(id)))
          .limit(1)
          .get();
        if (lastRow) {
          const parts: string[] = [];
          if (agentChanged) {
            const nameOf = (aid: string | null) =>
              aid ? (db.select({ name: agents.name }).from(agents).where(eq(agents.id, aid)).get()?.name ?? aid) : "默认";
            parts.push(`Agent：${nameOf(chat.agentId)} → ${nameOf(updated.agentId)}`);
          }
          if (modelChanged) {
            parts.push(`模型：${chat.model || "默认"} → ${updated.model || "默认"}`);
          }
          if (effortChanged) {
            parts.push(`思考深度：${chat.effort || "默认"} → ${updated.effort || "默认"}`);
          }
          const previous = chat.agentId ? teamOf(chat.ownerUserId, spaceId).find((agent) => agent.id === chat.agentId) : undefined;
          const exhaustedHandoff = agentChanged && quotaOut(previous?.quota);
          const suffix = exhaustedHandoff ? "" : waiting(chat.id) ? "（当前回复完成后下一轮生效）" : "（下一轮生效）";
          db.insert(agentMessages)
            .values({
              id: `sw-${randomUUID()}`,
              spaceId,
              projectId: chat.projectId,
              threadId: threadOf(id),
              seq: globalSeq() + 1,
              fromType: "system",
              fromUserId: caller.userId,
              kind: "status_update",
              body: `${parts.join("；")}${suffix}`,
              createdAt: now,
            })
            .run();
          app.liveEvents?.notifyAgentsChanged(spaceId);
        }
      }
      return toInfo(updated);
    },

    /** A name found by its agent, instead of the first sentence: never of one a person named. */
    name(caller: AgentCaller, spaceId: string, id: string, title: string): AgentChatInfo {
      const chat = answered(caller, spaceId, id);
      if (!hasDefaultTitle(chat)) return toInfo(chat);
      const named = toInfo(db.update(agentChats).set({ title, updatedAt: new Date() }).where(eq(agentChats.id, id)).returning().get());
      app.liveEvents?.notifyAgentsChanged(spaceId);
      return named;
    },

    read(
      caller: AgentCaller,
      spaceId: string,
      id: string,
      opts?: {
        limit?: number;
        beforeSeq?: number;
        afterSeq?: number;
        /** "<seq>:<activitySize>,…": the traces the asker has already, left out while they are still the same. */
        known?: string;
        /** The `rev` of the live trace the asker has. */
        live?: string;
      },
    ): {
      chat: AgentChatInfo;
      usageBy: AgentUsage[];
      messages: AgentMessageInfo[];
      tasks: Record<string, AgentTaskInfo[]>;
      allTasks: AgentTaskInfo[];
      outputs: { href: string; label: string; pageId?: string }[];
      talks: Record<string, AgentChatTalkInfo[]>;
      liveActivity: AgentChatActivity | null;
      hasMore: boolean;
      oldestSeq: number | null;
      latestSeq: number | null;
      nextBeforeSeq: number | null;
      nextAfterSeq: number | null;
      branches?: Record<string, AgentChatBranchInfo>;
    } {
      const peer = row(spaceId, id);
      if (caller.type === "human" && peer?.projectId && peer.ownerUserId !== caller.userId) {
        requireProject(spaceId, peer.projectId);
        const names = sharedNames(spaceId, caller.userId);
        return {
          chat: sharedInfo(peer, names.cleanText, undefined, isArchivedFor(caller.userId, peer.id)),
          ...sharedMessages(peer, caller, names, opts),
          outputs: [],
          usageBy: [],
          talks: {},
          liveActivity: null,
        };
      }
      const chat = own(caller, spaceId, id);
      handOffIdleOpenMessages(chat);
      const viewer = collab.viewerOf(caller, false);
      const page = queryChatMessagesPage(spaceId, id, opts);
      const agentNames = new Map(db.select({ id: agents.id, name: agents.name }).from(agents).where(eq(agents.spaceId, spaceId)).all().map((a) => [a.id, a.name]));
      const userNames = new Map(db.select({ id: users.id, name: users.name }).from(users).all().map((u) => [u.id, u.name]));
      const known = new Set(opts?.known?.split(","));
      const messages = page.rows.map((m): AgentMessageInfo => {
        const activitySize = m.activity?.length ? JSON.stringify(m.activity).length : undefined;
        const senderName =
          m.fromType === "system"
            ? "System"
            : m.fromType === "agent"
              ? m.fromAgentId
                ? (agentNames.get(m.fromAgentId) ?? "Agent")
                : "Agent"
              : m.fromUserId
                ? (userNames.get(m.fromUserId) ?? "Human")
                : "Human";
        return {
          id: m.id,
          seq: m.seq,
          cursor: `seq:${m.seq}`,
          spaceId: m.spaceId,
          projectId: m.projectId,
          threadId: m.threadId,
          taskId: m.taskId,
          fromType: m.fromType,
          fromUserId: m.fromUserId,
          fromAgentId: m.fromAgentId,
          toAgentId: m.toAgentId,
          senderName,
          recipientName: m.toAgentId ? (agentNames.get(m.toAgentId) ?? null) : null,
          kind: m.kind,
          body: m.body,
          files: agentFilesOf(db, m.fileIds),
          attachmentUrl: m.attachmentUrl,
          replyToId: m.replyToId,
          mentions: m.mentions,
          round: m.round,
          pageId: m.pageId,
          commentThreadId: m.commentThreadId,
          answeredAt: m.answeredAt?.toISOString() ?? null,
          question: null,
          answerTo: null,
          readBy: m.readBy,
          activity: known.has(`${m.seq}:${activitySize}`) ? undefined : (m.activity ?? undefined),
          activitySize,
          interrupt: m.interrupt || undefined,
          interruptAfterSeq: m.interruptAfterSeq ?? undefined,
          createdAt: m.createdAt.toISOString(),
        };
      });
      const made = messages.length
        ? db
            .select({ id: agentTasks.id, for: agentTaskChats.messageId })
            .from(agentTasks)
            .innerJoin(agentTaskChats, eq(agentTaskChats.taskId, agentTasks.id))
            .where(and(eq(agentTasks.spaceId, spaceId), eq(agentTaskChats.chatId, id), inArray(agentTaskChats.messageId, messages.map((m) => m.id))))
            .orderBy(asc(agentTasks.createdAt))
            .all()
        : [];
      const tasks: Record<string, AgentTaskInfo[]> = {};
      for (const m of made) (tasks[m.for!] ??= []).push(briefTask(collab.getTask(spaceId, m.id, caller)));
      const named = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
      for (const message of messages) {
        if (message.fromType !== "agent") continue;
        for (const taskId of [...new Set(message.body.match(named) ?? [])]) {
          if ((tasks[message.id] ?? []).some((item) => item.id === taskId)) continue;
          const task = db.select({ id: agentTasks.id, sourceChatId: agentTasks.sourceChatId, projectId: agentTasks.projectId })
            .from(agentTasks)
            .where(and(eq(agentTasks.id, taskId), eq(agentTasks.spaceId, spaceId)))
            .get();
          if (!task || (chat.projectId && task.projectId && task.projectId !== chat.projectId)) continue;
          if (task.sourceChatId && task.sourceChatId !== chat.id) continue;
          linkTask(taskId, chat.id, message.id, false);
          (tasks[message.id] ??= []).push(briefTask(collab.getTask(spaceId, taskId, caller)));
        }
      }
      const allTasks = linkedChatTasks(caller, spaceId, id).map(briefTask);
      const runningTasksCount = allTasks.filter((x) => x.status === "claimed" || x.status === "in_progress").length;
      const info = toInfo(chat, runningTasksCount);
      const threadRows = db
        .select({
          id: agentMessages.id,
          seq: agentMessages.seq,
          fromType: agentMessages.fromType,
          fromAgentId: agentMessages.fromAgentId,
          toAgentId: agentMessages.toAgentId,
          replyToId: agentMessages.replyToId,
          kind: agentMessages.kind,
          body: agentMessages.body,
          fileIds: agentMessages.fileIds,
          threadId: agentMessages.threadId,
        })
        .from(agentMessages)
        .where(eq(agentMessages.threadId, threadOf(id)))
        .orderBy(asc(agentMessages.seq))
        .all();
      const outputs = collectThreadOutputs(
        threadRows.map((row) => ({ fromType: row.fromType, kind: row.kind, body: row.body, files: agentFilesOf(db, row.fileIds), threadId: row.threadId })),
        allTasks,
        id,
      );
      // Told apart over the whole conversation: what a page of older ones ends with was answered after it, and isn't what is open now.
      const onPage = new Set([...messages.map((m) => m.id), ...(opts?.beforeSeq === undefined ? [id] : [])]);
      const turns = chatTurns(threadRows, id).filter((turn) => onPage.has(turn.key));
      const archivedBranchRows = db
        .select({ id: agentMessages.id, seq: agentMessages.seq, threadId: agentMessages.threadId })
        .from(agentMessages)
        .where(and(eq(agentMessages.spaceId, spaceId), like(agentMessages.threadId, `${branchPrefixOf(id)}%`)))
        .orderBy(asc(agentMessages.seq))
        .all();
      const branches = computeChatBranches(id, threadRows, archivedBranchRows);
      return {
        chat: info,
        usageBy: usageList(chat.usageBy, agentNames),
        messages,
        tasks,
        allTasks,
        outputs,
        talks: collab.talksDuring(spaceId, chat.projectId, turns, viewer),
        liveActivity: info.waiting ? liveSince(id, opts?.live) : null,
        hasMore: page.hasMore,
        oldestSeq: page.oldestSeq,
        latestSeq: page.latestSeq,
        nextBeforeSeq: page.nextBeforeSeq,
        nextAfterSeq: page.nextAfterSeq,
        ...(Object.keys(branches).length ? { branches } : {}),
      };
    },

    workspaceOf: (caller: AgentCaller, spaceId: string, id: string) => {
      const { projectId, repository } = own(caller, spaceId, id);
      return { projectId, repository };
    },

    /** Commits produced by tasks linked to this conversation, newest first. */
    commitsOf(caller: AgentCaller, spaceId: string, id: string): { id: string; title: string }[] {
      own(caller, spaceId, id);
      const linked = db
        .select({ id: agentTasks.id })
        .from(agentTasks)
        .innerJoin(agentTaskChats, eq(agentTaskChats.taskId, agentTasks.id))
        .where(and(eq(agentTasks.spaceId, spaceId), eq(agentTaskChats.chatId, id)))
        .orderBy(desc(agentTasks.updatedAt))
        .limit(10)
        .all();
      const out: { id: string; title: string }[] = [];
      const seen = new Set<string>();
      for (const rowTask of linked) {
        const task = collab.getTask(spaceId, rowTask.id, caller);
        for (const c of [...(task.activity?.commits ?? []), ...(task.handoff?.commits ?? [])]) {
          if (!seen.has(c.id)) {
            seen.add(c.id);
            out.push(c);
          }
        }
      }
      return out.slice(0, 10);
    },

    /** Says something; with `replaceId`, instead of what was said from there on. */
    send(
      caller: AgentCaller,
      spaceId: string,
      id: string,
      { body, fileIds, replaceId, mode, idempotencyKey }: z.output<typeof agentChatMessageInput>,
      now = new Date(),
    ): AgentMessageInfo {
      const chat = own(caller, spaceId, id);
      if (!chat.agentId) throw new HttpError(409, "no_agent", "Choose who answers first.");
      handOffIdleOpenMessages(chat);
      const dedupeKey = !replaceId && idempotencyKey ? `${spaceId}:${id}:${idempotencyKey}` : null;
      const sameFiles = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);
      const busy = waiting(id);
      return db.transaction(() => {
        if (!replaceId) {
          const viewer = collab.viewerOf(caller, false);
          const recentInfos = collab.getThread(spaceId, { threadId: threadOf(id), recentLimit: 50, viewer }).messages;
          const existingId = dedupeKey ? sentByKey.get(dedupeKey)?.messageId : undefined;
          if (existingId) {
            const hit = recentInfos.find((m) => m.id === existingId);
            if (hit) return hit;
          }
          // Short-window content dedupe: if the same human already sent an identical unanswered message within 60s, return it.
          const openInfos = unanswered(recentInfos);
          const dup = [...openInfos]
            .reverse()
            .find(
              (m) =>
                m.fromType === "human" &&
                m.fromUserId === caller.userId &&
                m.body === body &&
                now.getTime() - new Date(m.createdAt).getTime() <= 60_000 &&
                sameFiles(
                  m.files.map((f) => f.id),
                  fileIds,
                ),
            );
          if (dup) {
            if (dedupeKey) sentByKey.set(dedupeKey, { messageId: dup.id, at: now.getTime() });
            return dup;
          }
        }
        // One that waits its turn leaves what is being done for the one before it.
        const liveReplyToId = liveActivity.get(id)?.replyToId;
        const answeringBefore = chatTurnOf(
          db.select().from(agentMessages).where(eq(agentMessages.threadId, threadOf(id))).orderBy(asc(agentMessages.seq)).all(),
          liveReplyToId,
        ).now;
        const switchedAwayBefore = Boolean(busy && answeringBefore?.toAgentId && answeringBefore.toAgentId !== chat.agentId);
        if ((!busy || mode === "interrupt" || replaceId) && !switchedAwayBefore) {
          if (busy) keepInterruptedActivity(id, "human_steer", now);
          liveActivity.delete(id);
          unresponsiveState.delete(id);
        }
        const answeringNow = chatTurnOf(
          db.select().from(agentMessages).where(eq(agentMessages.threadId, threadOf(id))).orderBy(asc(agentMessages.seq)).all(),
          liveReplyToId,
        ).now;
        // A switch takes effect next round: do not interrupt the agent still answering.
        const switchedAway = Boolean(busy && answeringNow?.toAgentId && answeringNow.toAgentId !== chat.agentId);
        const interruptNow = mode === "interrupt" && busy && !switchedAway;
        const interruptAfterSeq = interruptNow ? (answeringNow?.seq ?? null) : null;
        let replacedTitle: string | null = null;
        if (replaceId) {
          const from = db.select().from(agentMessages).where(and(eq(agentMessages.id, replaceId), eq(agentMessages.threadId, threadOf(id)))).get();
          if (!from || from.fromType !== "human") throw new HttpError(404, "not_found", "There is no such message of yours here.");
          replacedTitle = firstTitle(from.body);
          const prevRow = db
            .select({ id: agentMessages.id })
            .from(agentMessages)
            .where(and(eq(agentMessages.threadId, threadOf(id)), lt(agentMessages.seq, from.seq), ne(agentMessages.kind, "status_update")))
            .orderBy(desc(agentMessages.seq))
            .limit(1)
            .get();
          const parentId = prevRow?.id ?? "root";
          db.update(agentMessages)
            .set({ threadId: branchThreadOf(id, parentId, from.id) })
            .where(and(eq(agentMessages.threadId, threadOf(id)), gte(agentMessages.seq, from.seq)))
            .run();
          // The short version would still tell what is no longer said; session is reset so clear context occupancy.
          db.update(agentChats)
            .set({
              contextTokens: 0,
              ...(chat.summarizedSeq >= from.seq ? { summary: "", summarizedSeq: 0 } : {}),
            })
            .where(eq(agentChats.id, id))
            .run();
        }
        const address = chatAddressOf(collab.mentionedIn(spaceId, body), chat.agentId!, teamOf(chat.ownerUserId, spaceId).map((agent) => agent.id));
        const message = collab.sendMessage(
          caller,
          spaceId,
          { toAgentId: address.toAgentId, projectId: chat.projectId, kind: "message", body, fileIds, mentions: address.mentions, syncToPage: false },
          now,
          // What is said over again needs no answer any more.
          { threadId: threadOf(id), interrupt: (interruptNow || !!replaceId) && busy && !switchedAway, interruptAfterSeq },
        );
        db.update(agentChats)
          .set({ updatedAt: now, ...(!chat.title || chat.title === replacedTitle ? { title: firstTitle(body) } : {}) })
          .where(eq(agentChats.id, id))
          .run();
        if (dedupeKey) {
          sentByKey.set(dedupeKey, { messageId: message.id, at: now.getTime() });
          if (sentByKey.size > 500) {
            const cutoff = now.getTime() - 5 * 60_000;
            for (const [k, v] of sentByKey) if (v.at < cutoff) sentByKey.delete(k);
          }
        }
        return message;
      });
    },

    // Called only after the CLI stopped. Move the outstanding messages and
    // routing together. Do not return the turn to a previous reader on reset.
    quotaHandoff(caller: AgentCaller, spaceId: string, id: string, messageId: string) {
      const chat = answered(caller, spaceId, id);
      const backupMode = normalizeChatBackupMode(chat);
      if (backupMode === "off" || caller.type !== "agent" || isArchivedFor(chat.ownerUserId, chat.id) || chat.agentId !== caller.agentId) return { moved: false };
      const now = new Date();
      const team = teamOf(chat.ownerUserId, spaceId);
      const current = team.find((a) => a.id === caller.agentId);
      const depleted =
        current?.quota?.state === "exhausted" ||
        current?.quota?.state === "low" ||
        (current ? usedUp(current, now) || isQuotaThresholdReached(current, now).blocked || (leastLeft(current, now) ?? 100) <= LOW : false);
      if (!depleted) return { moved: false };
      const project = collab.listProjects(spaceId, chat.ownerUserId).find((p) => p.id === chat.projectId);
      if (chat.projectId && (!project || project.archivedAt)) return { moved: false };
      const open = unanswered(db.select().from(agentMessages).where(eq(agentMessages.threadId, threadOf(id))).all());
      if (!open.some((m) => m.id === messageId) || open.some((m) => m.toAgentId !== caller.agentId)) return { moved: false };

      const picked =
        backupMode === "auto"
          ? selectAutoHandoff(team, {
              currentAgentId: caller.agentId,
              ownerUserId: chat.ownerUserId,
              task: {
                title: chat.title || firstTitle(open.map((m) => m.body).filter(Boolean).join("\n\n")),
                description: [chat.summary, ...open.map((m) => m.body)].filter(Boolean).join("\n\n"),
              },
              rules: [collab.settingsForAgent(caller.agentId)?.rules, project?.rules].filter(Boolean).join("\n\n"),
              removedAgentIds: project?.removedAgentIds,
              excludedAgentIds: [],
              now,
            })
          : null;
      const next =
        backupMode === "auto"
          ? picked?.agent
          : team.find(
              (a) =>
                a.id === chat.backupAgentId &&
                a.id !== caller.agentId &&
                a.ownerUserId === chat.ownerUserId &&
                a.scope === "global" &&
                isBuiltInCli(a.kind) &&
                a.listening &&
                !a.paused &&
                !a.archived &&
                !quotaOut(a.quota) &&
                !isQuotaThresholdReached(a, now).blocked &&
                (leastLeft(a, now) ?? 100) > 25 &&
                !project?.removedAgentIds.includes(a.id),
            );
      if (!next) return { moved: false };

      const nextModel = picked ? picked.model : chat.backupModel;
      const nextEffort = picked ? picked.effort : chat.backupEffort;
      const fromName = current?.name ?? caller.agentId;
      const modelLabel = nextModel
        ? (next.tuning?.models.find((m) => m.id === nextModel)?.name ?? modelName(nextModel))
        : "";
      const tuneSummary = [modelLabel, nextEffort].filter(Boolean).join(" · ");
      const noticeBody = picked
        ? `自动交接：${fromName} → ${next.name}（${[tuneSummary, picked.reason].filter(Boolean).join("；")}）`
        : `额度耗尽交接：${fromName} → ${next.name}${tuneSummary ? `（${tuneSummary}）` : ""}`;

      db.transaction(() => {
        transferReviews(chat, next.id);
        for (const m of open) {
          // The next agent may already have read this mention. Clear that so its inbox delivers the turn again.
          db.update(agentMessages).set({ toAgentId: next.id, readBy: m.readBy.filter((id) => id !== next.id) }).where(eq(agentMessages.id, m.id)).run();
        }
        db.update(agentChats)
          .set({
            agentId: next.id,
            model: nextModel,
            effort: nextEffort,
            backupMode: backupMode === "auto" ? "auto" : "off",
            backupAgentId: null,
            backupModel: "",
            backupEffort: "",
            contextTokens: 0,
            contextLimit: resolveModelContextLimit(next.id, nextModel),
            updatedAt: now,
          })
          .where(eq(agentChats.id, id))
          .run();
        db.insert(agentMessages)
          .values({
            id: `sw-${randomUUID()}`,
            spaceId,
            projectId: chat.projectId,
            threadId: threadOf(id),
            seq: globalSeq() + 1,
            fromType: "system",
            fromAgentId: caller.agentId,
            kind: "status_update",
            body: noticeBody,
            createdAt: now,
          })
          .run();
      });
      collab.logEvent(spaceId, "chat_handoff", {
        agentId: caller.agentId,
        payload: {
          chatId: id,
          projectId: chat.projectId,
          mode: backupMode,
          fromAgentId: caller.agentId,
          fromName,
          toAgentId: next.id,
          toName: next.name,
          model: nextModel,
          effort: nextEffort,
          ...(picked
            ? {
                tier: picked.tier,
                saves: picked.saves,
                shortLeft: picked.shortLeft,
                longLeft: picked.longLeft,
                leastLeft: picked.leastLeft,
                reason: picked.reason,
              }
            : { reason: "manual_backup" }),
        },
        now,
      });
      liveActivity.delete(id);
      unresponsiveState.delete(id);
      app.liveEvents?.notifyAgentsChanged(spaceId);
      return {
        moved: true,
        name: next.name,
        mode: backupMode,
        model: nextModel,
        effort: nextEffort,
        ...(picked ? { reason: picked.reason, tier: picked.tier } : {}),
      };
    },

    /** All that is needed to answer, whoever answered before: what was said since the summary, the memory, the rules and the team. */
    context(caller: AgentCaller, spaceId: string, id: string): AgentChatContext {
      const chat = answered(caller, spaceId, id);
      const project = chat.projectId ? collab.listProjects(spaceId, chat.ownerUserId).find((p) => p.id === chat.projectId) : undefined;
      const names = new Map(collab.listAgents(spaceId, { includeRevoked: true, viewer: { userId: caller.userId } }).map((a) => [a.id, a.name]));
      const said = db
        .select()
        .from(agentMessages)
        .where(and(eq(agentMessages.threadId, threadOf(id)), gt(agentMessages.seq, chat.summarizedSeq)))
        .orderBy(asc(agentMessages.seq))
        .all()
        .filter((m) => m.kind !== "status_update");
      const rules = collab.settingsForAgent(caller.type === "agent" ? caller.agentId : "")?.rules;
      const allTasks = collab.listTasks(spaceId, { projectId: chat.projectId ?? undefined, viewer: { userId: chat.ownerUserId, all: false }, limit: 200 });
      const viewer = collab.viewerOf(caller, false);
      const turn = chatTurnOf(said, liveActivity.get(id)?.replyToId);
      const hidden = new Set(turn.queued.map((m) => m.id));
      const visible = said.filter((m) => !hidden.has(m.id));
      const recent = visible.slice(-40);
      const turns = chatTurns(recent, id).filter((turn) => caller.type === "agent" && turn.agentId === caller.agentId);
      // A project and a time window alone cannot identify the source of a concurrent question.
      const overlaps = db.$client.prepare(`
        SELECT 1 FROM agent_chats c JOIN agent_messages m ON m.thread_id = 'chat:' || c.id
        WHERE c.space_id = ? AND c.project_id IS ? AND c.id <> ?
          AND m.to_agent_id = ? AND m.from_type = 'human' AND m.seq < ?
          AND NOT EXISTS (SELECT 1 FROM agent_messages a WHERE a.thread_id = m.thread_id
            AND a.seq > m.seq AND a.seq < ? AND a.from_type = 'agent'
            AND a.kind <> 'status_update' AND a.id NOT LIKE 'rcpt-%')
        LIMIT 1`);
      const recentQuestions = Object.values(collab.talksDuring(spaceId, chat.projectId, turns, viewer))
        .flat()
        .filter(({ first }) => first.kind === "question" && first.toAgentId)
        .sort((a, b) => b.first.seq - a.first.seq)
        .filter(({ first }) => !overlaps.get(spaceId, chat.projectId, id, first.fromAgentId, first.seq, first.seq))
        .slice(0, 6)
        .map(({ threadId, first }) => ({ to: first.recipientName ?? first.toAgentId!, threadId, question: first.body.slice(0, 100) }));
      const open = unanswered(said);
      const pendingAll = turn.now?.interrupt && turn.now.interruptAfterSeq != null ? [turn.now, ...turn.queued] : open.slice(open.reduce((at, m, i) => (m.interrupt ? i : at), 0));
      const answeringId = turn.now?.toAgentId ?? null;
      const pending =
        caller.type === "agent" && answeringId && answeringId !== caller.agentId
          ? []
          : pendingAll.filter((m) => caller.type !== "agent" || !m.toAgentId || m.toAgentId === caller.agentId);
      const live = liveActivity.get(id);
      const tools = live?.tools.length && pending.some((m) => m.id === live.replyToId)
        ? live.tools : pending.find((m) => m.activity?.length)?.activity;
      // Extract referenced conversations from recent messages (most recently referenced first, capped at 5).
      const refRefs: ChatMentionRef[] = [];
      const refIndex = new Map<string, number>();
      for (const m of [...visible].reverse()) {
        for (const ref of extractReferencedChats(m.body)) {
          if (ref.chatId === id) continue;
          const existingIdx = refIndex.get(ref.chatId);
          if (existingIdx !== undefined) {
            refRefs[existingIdx] = mergeChatMentionRef(refRefs[existingIdx]!, ref);
            continue;
          }
          if (refRefs.length >= 5) continue;
          refIndex.set(ref.chatId, refRefs.length);
          refRefs.push(ref);
        }
      }
      const refItems = refRefs
        .map((ref) => ({ ref, row: row(spaceId, ref.chatId) }))
        .filter((item): item is { ref: ChatMentionRef; row: Row } => {
          const refChat = item.row;
          if (!refChat || refChat.spaceId !== spaceId) return false;
          // Project chats only take same-project references. A private chat may take the owner's own chats, including other private ones.
          if (chat.projectId) return refChat.projectId === chat.projectId;
          return refChat.ownerUserId === chat.ownerUserId;
        });
      const refShared = refItems.some((item) => item.row.ownerUserId !== chat.ownerUserId) ? sharedNames(spaceId, chat.ownerUserId) : null;
      const referencedChats = refItems.map((item) => buildReferencedChat(item.row, item.ref, chat.ownerUserId, names, refShared));
      const answeredNow = pending.length ? answeredTogether(pending) : visible.filter((m) => m.fromType === "human").slice(-1);
      const turnTexts = answeredNow.map((m) => m.body);
      const requestedSkills = requestedSkillsOf(app.skills, chat.ownerUserId, turnTexts);
      return {
        chat: toInfo(chat),
        untitled: hasDefaultTitle(chat),
        recentQuestions,
        pendingIds: pending.filter((m) => caller.type === "agent" && m.toAgentId === caller.agentId && !isArchivedFor(chat.ownerUserId, chat.id)).map((m) => m.id),
        checkpoint: tools?.slice(-15).map((t) => [t.status, t.name, t.what, t.steps].map((v) => typeof v === "object" ? JSON.stringify(v) : v).join(" ")).join("\n").slice(-3000),
        projectPages: project?.pageIds.length
          ? db.select({ id: pages.id, title: pages.title }).from(pages)
              .where(and(eq(pages.workspaceId, spaceId), inArray(pages.id, project.pageIds), isNull(pages.deletedAt)))
              .orderBy(asc(pages.id)).all()
          : [],
        projectName: project?.name ?? null,
        projectRepository: chat.repository ?? project?.repository ?? null,
        rules: [rules, project?.rules].filter(Boolean).join("\n\n"),
        // Keep IDs for dispatch. An interrupt needs no queued text, even on an older Runner.
        messages: said.map((m) => ({
          id: m.id, seq: m.seq, fromType: m.fromType, senderName: m.fromAgentId ? (names.get(m.fromAgentId) ?? "") : "",
          body: turn.now?.interrupt && hidden.has(m.id) ? "" : m.body,
        })),
        ...(referencedChats.length ? { referencedChats } : {}),
        ...(requestedSkills.length ? { requestedSkills } : {}),
        memory: app.memory
          .notesFor({ spaceId, projectId: chat.projectId, userId: chat.ownerUserId, text: `${chat.title}\n${visible.at(-1)?.body ?? ""}` })
          .map(({ kind, title, body }) => ({ kind, title, body })),
        team: teamOf(chat.ownerUserId, spaceId)
          .filter((a) => !a.paused)
          .map((a) => ({
            name: a.name,
            kind: a.kind,
            duty: a.duty,
            online: a.status !== "offline",
            left: a.quota?.state === "exhausted" ? 0 : leastLeft(a),
            models: (a.tuning?.models ?? []).map((m) => m.id).slice(0, 12),
            efforts: a.tuning?.efforts ?? [],
          })),
        tasks: allTasks
          .filter((x) => !["done", "cancelled"].includes(x.status))
          .slice(0, 25)
          .map((x) => {
            const latestTool = x.activity?.tools ? [...x.activity.tools].reverse().find((u) => u.status === "running") ?? x.activity.tools.at(-1) : undefined;
            const lastProgress =
              x.activity?.unresponsive?.lastProgress ??
              (latestTool ? (latestTool.what ? `${latestTool.name}: ${latestTool.what}` : latestTool.name) : null) ??
              x.progressNote ??
              null;
            return {
              id: x.id,
              title: x.title,
              status: x.status,
              agent: x.assigneeName,
              percent: x.progressPercent,
              ...(x.activity?.progressAt ?? x.activity?.at ? { lastProgressAt: x.activity?.progressAt ?? x.activity?.at } : {}),
              ...(lastProgress ? { lastProgress: trimReceiptText(lastProgress, 160) } : {}),
              ...(x.activity?.unresponsive?.since ? { unresponsiveSince: x.activity.unresponsive.since } : {}),
            };
          }),
        recentDoneTasks: allTasks
          .filter((x) => x.status === "done")
          .sort((a, b) => (b.finishedAt ?? b.updatedAt).localeCompare(a.finishedAt ?? a.updatedAt))
          .slice(0, 10)
          .map((x) => ({ id: x.id, title: x.title, agent: x.assigneeName, finishedAt: x.finishedAt, summary: trimReceiptText(x.resultSummary, 160) })),
        ...(caller.type === "agent" ? { priorCliSession: priorChatCliSession(app, id, caller.agentId) } : {}),
        recentCancelledTasks: allTasks
          .filter((x) => x.status === "cancelled")
          .sort((a, b) => (b.finishedAt ?? b.updatedAt).localeCompare(a.finishedAt ?? a.updatedAt))
          .slice(0, 10)
          .map((x) => ({
            id: x.id,
            title: x.title,
            agent: x.assigneeName,
            cancelledAt: x.finishedAt ?? x.updatedAt,
            ...(x.blockedReason ? { reason: trimReceiptText(x.blockedReason, 160) } : {}),
          })),
      };
    },

    /** What was said up to a message, in short: kept with the conversation, whoever goes on with it. */
    summarize(caller: AgentCaller, spaceId: string, id: string, { summary, seq, handoff }: z.output<typeof agentChatSummaryInput>): AgentChatInfo {
      const chat = answered(caller, spaceId, id);
      // Said over again meanwhile, or summed up further by another answer.
      const there = db.select({ id: agentMessages.id }).from(agentMessages).where(and(eq(agentMessages.threadId, threadOf(id)), eq(agentMessages.seq, seq))).get();
      if (!there || seq <= chat.summarizedSeq) return toInfo(chat);
      // A scalar watermark must never skip a waiting question, including one jumped by an interrupt.
      if (unanswered(turnFields(id)).some((m) => m.seq <= seq)) throw new HttpError(409, "conflict", "Cannot summarize a pending message.");
      const updated = db
        .update(agentChats)
        .set({ summary, summarizedSeq: seq, ...(handoff ? {} : { contextTokens: 0, contextLimit: resolveModelContextLimit(chat.agentId, chat.model) }) })
        .where(eq(agentChats.id, id))
        .returning()
        .get();
      app.liveEvents?.notifyAgentsChanged(spaceId);
      return toInfo(updated);
    },

    /** Makes or updates the tasks an answer came with, each for whoever has enough left of their plan, and writes down what is to be remembered. */
    act(caller: AgentCaller, spaceId: string, id: string, input: AgentChatActions): { tasks: AgentTaskInfo[]; updatedTasks: AgentTaskInfo[]; memory: number } {
      const chat = answered(caller, spaceId, id);
      if (caller.type !== "agent") throw new HttpError(403, "forbidden", "Agents only.");
      const asked = db.select().from(agentMessages).where(and(eq(agentMessages.id, input.messageId), eq(agentMessages.threadId, threadOf(id)))).get();
      if (!asked || (asked.fromType !== "human" && !asked.id.startsWith(CHAT_WAKEUP_PREFIX)) || asked.toAgentId !== caller.agentId)
        throw new HttpError(409, "message_replaced", "This message was not asked of you, or was said over again: nothing was made.");
      // Several that waited are answered as one, by the last of them: what came with the others belongs to it too.
      const open = unanswered(db.select().from(agentMessages).where(eq(agentMessages.threadId, threadOf(id))).orderBy(asc(agentMessages.seq)).all()).filter((m) => m.seq <= asked.seq);
      const together = open.slice(open.reduce((at, m, i) => (m.interrupt ? i : at), 0));
      const humanAskedToSplit = asked.fromType === "human" && explicitTaskSplit(asked.body);
      const fileIds = [...new Set([...together, asked].flatMap((m) => m.fileIds))].slice(0, AGENT_MAX_FILES);
      const filesFor = (wanted?: string[]) => (wanted ? fileIds.filter((file) => wanted.includes(file)) : fileIds);
      const team = teamOf(caller.userId, spaceId).filter((a) => !a.paused);
      const owner = db.select({ name: users.name, locale: users.locale }).from(users).where(eq(users.id, chat.ownerUserId)).get()!;
      const locale = owner.locale as Locale;
      const ownerCaller: AgentCaller = { type: "human", userId: chat.ownerUserId, userName: owner.name, spaceRole: "owner" };
      const named = (name: string) => {
        const found = team.find((a) => a.name.toLowerCase() === name.replace(/^@/, "").toLowerCase());
        if (!found) throw new HttpError(400, "unknown_agent", `There is no agent "${name}". There are: ${team.map((a) => a.name).join(", ")}.`);
        return found;
      };
      for (const task of input.tasks) collab.validateNewTask(caller, task, true, humanAskedToSplit);
      const { made, updatedTasks } = db.transaction(() => {
        const tasks: AgentTaskInfo[] = [];
        input.tasks.forEach((task, i) => {
          // Only those it named, or itself: who may not be used is in the rules it was given.
          const chosenFrom = task.agents.map(named);
          const self = team.filter((a) => a.id === caller.agentId);
          const chosen = dispatch(chosenFrom.length ? chosenFrom : self, { title: task.title, description: task.description, acceptanceCriteria: task.acceptance, priority: task.priority }, task);
          if (!chosen) throw new HttpError(400, "unknown_agent", "Nobody can do this task.");
          if (task.after.some((n) => n > i)) throw new HttpError(400, "invalid_input", "A task can only come after those before it.");
          tasks.push(
            collab.createTask(
              caller,
              spaceId,
              {
                projectId: chat.projectId,
                title: task.title,
                description: task.description,
                independentDelivery: task.independentDelivery,
                splitBenefit: task.splitBenefit,
                acceptanceCriteria: task.acceptance,
                assigneeAgentIds: [chosen.agent.id],
                ...(task.review === false ? { skipReview: true } : { reviewerAgentId: chat.agentId ?? caller.agentId }),
                priority: task.priority,
                model: chosen.model,
                effort: chosen.effort,
                dependsOn: task.after.map((n) => tasks[n - 1]!.id),
                fileIds: filesFor(task.files),
                relatedPageIds: [],
                requiredCapabilities: [],
                maxAttempts: 3,
                sourceChatId: id,
                idempotencyKey: `chat-${asked.id}-${i}`,
              },
              new Date(),
              { dispatchNote: withLocale(locale, () => whyDispatched(chosen, task.why)), messageId: asked.id, humanAskedToSplit },
            ),
          );
          linkTask(tasks[i]!.id, id, asked.id, !tasks[i]!.skipReview);
          tasks[i] = collab.getTask(spaceId, tasks[i]!.id, ownerCaller);
        });
        const updated: AgentTaskInfo[] = [];
        for (const [idx, upd] of input.taskUpdates.entries()) {
          const existing = collab.getTask(spaceId, upd.taskId, ownerCaller);
          if (existing.ownerUserId !== chat.ownerUserId) {
            throw new HttpError(403, "not_yours", "You can only modify your own tasks from chat.");
          }
          const nextDescription =
            upd.description !== undefined
              ? upd.description
              : upd.appendDescription
                ? [existing.description, upd.appendDescription].filter(Boolean).join("\n\n").slice(0, AGENT_MAX_BODY_CHARS)
                : undefined;
          const nextAcceptance =
            upd.acceptance !== undefined
              ? upd.acceptance
              : upd.appendAcceptance
                ? [existing.acceptanceCriteria, upd.appendAcceptance].filter(Boolean).join("\n").slice(0, 10_000)
                : undefined;
          const shouldReopen = Boolean(upd.reopen && ["done", "in_review", "blocked", "paused", "failed"].includes(existing.status));
          const next = upd.agent ? named(upd.agent) : null;
          if (next && !shouldReopen && ["done", "cancelled", "failed"].includes(existing.status)) {
            throw new HttpError(409, "invalid_task_state", `Task "${existing.title}" is "${existing.status}": there is nothing to hand on.`);
          }
          // A conversation that asks for more reviews it too, after those that asked before, unless it says it needn't.
          const followUp = shouldReopen || !!next || nextDescription !== undefined || nextAcceptance !== undefined || upd.message?.trim();
          const takeReview = followUp && upd.review !== false && (shouldReopen || !["done", "cancelled", "failed"].includes(existing.status));
          const patch: Parameters<typeof collab.updateTask>[3] = {
            ...(takeReview
              ? { skipReview: false }
              : next && !existing.reviewChatId && existing.reviewerAgentId && collab.barredFromReview(existing.reviewerAgentId, next.id)
                ? { reviewerAgentId: null }
                : {}),
            ...(next ? { assigneeAgentIds: [next.id] } : {}),
            ...(upd.title !== undefined ? { title: upd.title } : {}),
            ...(nextDescription !== undefined ? { description: nextDescription } : {}),
            ...(nextAcceptance !== undefined ? { acceptanceCriteria: nextAcceptance } : {}),
            ...(upd.priority !== undefined ? { priority: upd.priority } : {}),
            ...(shouldReopen
              ? {
                  status: "todo",
                  ...(existing.attemptCount >= existing.maxAttempts ? { maxAttempts: existing.attemptCount + 1 } : {}),
                }
              : {}),
          };
          let latest = existing;
          if (Object.keys(patch).length > 0) {
            latest = collab.updateTask(ownerCaller, spaceId, existing.id, patch, new Date());
          }
          if (upd.message?.trim()) {
            latest = collab.ensureFollowUpBudget(spaceId, existing.id, { userId: chat.ownerUserId }, "chat_followup", new Date()) ?? latest;
            collab.sendMessage(
              caller,
              spaceId,
              {
                taskId: existing.id,
                ...((next?.id ?? latest.assigneeAgentId) ? { toAgentId: next?.id ?? latest.assigneeAgentId! } : {}),
                kind: "message",
                body: upd.message.trim(),
                fileIds: filesFor(upd.files),
                mentions: [],
                syncToPage: false,
                idempotencyKey: `chat-steer-${asked.id}-${idx}`,
              },
              new Date(),
            );
          }
          if (followUp) {
            linkTask(existing.id, id, asked.id, Boolean(takeReview));
            latest = collab.getTask(spaceId, existing.id, ownerCaller);
          }
          updated.push(latest);
        }
        for (const rev of input.taskReviews) {
          const reviewed = collab.reviewTask(
            caller,
            spaceId,
            rev.taskId,
            { verdict: rev.verdict, comment: rev.comment, fileIds: [], syncToPage: false },
            new Date(),
          );
          updated.push(reviewed);
        }
        return { made: tasks, updatedTasks: updated };
      });
      let memory = 0;
      const who = { userId: caller.userId, agentId: collab.identityIdOf(caller.agentId), onOthersTask: false };
      for (const note of input.memory) {
        try {
          const place = chat.projectId ? { scope: "project" as const, projectId: chat.projectId } : { scope: "space" as const, spaceId };
          if (note.kind === "progress") {
            const existing = app.memory.list(who, { ...place, kind: "progress", status: "active", limit: 1, offset: 0 }).entries[0];
            if (existing) {
              app.memory.supersede(who, existing.id, {
                title: note.title,
                body: note.body,
                kind: "progress",
                confidence: "inferred",
                reason: "Updated project current progress",
              });
              memory++;
              continue;
            }
          }
          app.memory.create(who, { ...note, ...place, tags: [], confidence: "inferred", force: false });
          memory++;
        } catch (err) {
          // Known already.
          if (!(err instanceof HttpError) || err.code !== "memory_duplicate") throw err;
        }
      }
      return { tasks: made, updatedTasks, memory };
    },

    /** Records live thinking/tool activity for an in-flight chat turn, and persists it onto the final reply when `last` is true. */
    reportActivity(caller: AgentCaller, spaceId: string, id: string, input: AgentChatActivityInput, now = new Date()): { ok: true; count: number } {
      const chat = answered(caller, spaceId, id);
      // Late telemetry from a withdrawn turn must not overwrite its successor.
      if (input.replyToId && !db.select({ id: agentMessages.id }).from(agentMessages)
        .where(and(eq(agentMessages.id, input.replyToId), eq(agentMessages.threadId, threadOf(id)))).get()) return { ok: true, count: 0 };
      const current = liveActivity.get(id);
      const sameTurn = !input.replyToId || !current?.replyToId || current.replyToId === input.replyToId;
      const prevActivity = sameTurn ? current : undefined;
      const target = input.messageId ? db.select({
        activity: agentMessages.activity,
        id: agentMessages.id,
        replyToId: agentMessages.replyToId,
      }).from(agentMessages).where(and(eq(agentMessages.id, input.messageId), eq(agentMessages.threadId, threadOf(id)))).get() : undefined;
      if (input.messageId && (!target || (input.replyToId && target.id !== input.replyToId && target.replyToId !== input.replyToId))) {
        return { ok: true, count: 0 };
      }
      if (!target && input.replyToId && current?.replyToId !== input.replyToId) {
        const turns = turnFields(id);
        const active = chatTurnOf(turns, current?.replyToId).now;
        const reported = unanswered(turns).find((turn) => turn.id === input.replyToId);
        if (!reported || (active && reported.seq < active.seq)) return { ok: true, count: 0 };
      }
      const merged = [...(target?.activity ?? prevActivity?.tools ?? [])];
      const keyOfTool = (tool: AgentToolUse) => tool.id ?? JSON.stringify([tool.at, tool.name, tool.what]);
      const byId = new Map(merged.map((tool, idx) => [keyOfTool(tool), idx]));
      let toolsChanged = false;
      const before = prevActivity && liveRevs.get(prevActivity.tools);
      const revs = { trace: before?.trace ?? randomUUID().slice(0, 8), rev: (before?.rev ?? 0) + 1, at: [...(before?.at ?? merged.map(() => 1))] };
      for (const item of input.tools) {
        const clean: AgentToolUse = {
          at: item.at,
          name: redactSecrets(item.name).slice(0, 80),
          what: redactSecrets(item.what).slice(0, 200),
          ...(item.id ? { id: item.id } : {}),
          ...(item.status ? { status: item.status } : {}),
          ...(item.statusReason !== undefined ? { statusReason: item.statusReason === null ? null : redactSecrets(item.statusReason).slice(0, 120) } : {}),
          ...(item.exitCode !== undefined ? { exitCode: item.exitCode } : {}),
          ...(item.outputState ? { outputState: item.outputState } : {}),
          ...(item.startedAt ? { startedAt: item.startedAt } : {}),
          ...(item.finishedAt !== undefined ? { finishedAt: item.finishedAt } : {}),
          ...(item.durationMs !== undefined ? { durationMs: item.durationMs } : {}),
          ...(item.input !== undefined ? { input: redactSecrets(item.input).slice(0, item.input.length) } : {}),
          ...(item.output !== undefined ? { output: redactSecrets(item.output).slice(0, item.output.length) } : {}),
          ...(item.truncated !== undefined ? { truncated: item.truncated } : {}),
          ...(item.steps ? { steps: item.steps.map((step) => ({ ...step, title: redactSecrets(step.title).slice(0, 200) })) } : {}),
        };
        const existingIdx = byId.get(keyOfTool(clean));
        if (existingIdx !== undefined) {
          const cur = merged[existingIdx]!;
          const next: AgentToolUse = {
            ...cur,
            ...clean,
            name: clean.name || cur.name,
            what: clean.what || cur.what,
            at: cur.at,
            startedAt: cur.startedAt ?? clean.startedAt ?? cur.at,
          };
          if (
            next.status !== cur.status ||
            next.what !== cur.what ||
            next.output !== cur.output ||
            next.exitCode !== cur.exitCode ||
            JSON.stringify(next.steps ?? null) !== JSON.stringify(cur.steps ?? null)
          ) {
            toolsChanged = true;
          }
          merged[existingIdx] = next;
          revs.at[existingIdx] = revs.rev;
        } else {
          toolsChanged = true;
          byId.set(keyOfTool(clean), merged.length);
          revs.at.push(revs.rev);
          merged.push(clean);
        }
      }
      if (target || input.last) {
        const tools = input.last ? merged.map((tool) =>
          tool.status === "running" || !tool.status
            ? { ...tool, status: "success" as const, finishedAt: tool.finishedAt ?? input.at }
            : tool,
        ) : merged;
        if (target && tools.length) {
          db.update(agentMessages).set({ activity: tools }).where(eq(agentMessages.id, target.id)).run();
        }
        if (input.last && sameTurn) {
          liveActivity.delete(id);
          unresponsiveState.delete(id);
        }
        app.liveEvents?.notifyAgentsChanged(spaceId);
        return { ok: true, count: tools.length };
      }
      const clampedAt = new Date(Math.min(Date.parse(input.at) || now.getTime(), now.getTime())).toISOString();
      const prevProgressAt = prevActivity?.progressAt ?? (prevActivity?.tools.length ? prevActivity.at : undefined);
      const isSubstantive =
        input.substantive === false
          ? false
          : toolsChanged || Boolean(input.progressAt && input.progressAt !== prevProgressAt);
      const rawProgressAt = input.progressAt ? new Date(Math.min(Date.parse(input.progressAt) || now.getTime(), now.getTime())).toISOString() : clampedAt;
      const nextProgressAt = isSubstantive ? rawProgressAt : prevProgressAt;
      const recovered = isSubstantive && unresponsiveState.has(id);
      if (recovered) {
        const stalled = unresponsiveState.get(id)!;
        unresponsiveState.delete(id);
        const owner = db.select({ locale: users.locale }).from(users).where(eq(users.id, chat.ownerUserId)).get();
        const locale = (owner?.locale ?? "zh") as Locale;
        const progressText = describeToolsProgress(merged, locale);
        const recId = `chat-rec-${createHash("sha256").update(`${id}:${stalled.replyToId}:${stalled.info.since}`).digest("hex").slice(0, 24)}`;
        insertChatStatusMessage(chat, recId, tIn(locale, "agents.chat.recoveredNote", { progress: progressText }), now);
      }
      const replyToId = input.replyToId ?? prevActivity?.replyToId;
      const currentStalled = unresponsiveState.get(id)?.info ?? null;
      liveActivity.set(id, {
        at: nextProgressAt ?? prevActivity?.at ?? clampedAt,
        ...(nextProgressAt ? { progressAt: nextProgressAt } : {}),
        heartbeatAt: clampedAt,
        ...(currentStalled ? { unresponsive: currentStalled } : {}),
        tools: merged,
        ...(replyToId ? { replyToId } : {}),
      });
      liveRevs.set(merged, revs);
      // Its first sign, or its return, shows in the lists too; the steps in between only in the conversation.
      app.liveEvents?.notifyAgentsChanged(spaceId, prevActivity?.tools.length && !recovered ? id : undefined);
      return { ok: true, count: merged.length };
    },

    /**
     * Copies the live trace onto the reply so the process stays after waiting ends, even if the last flush fails.
     * @param id Conversation whose live trace should be kept.
     * @param messageId Reply that should carry the process.
     * @param now Clock used to close tools that were still running.
     */
    keepLiveActivityOnReply(id: string, messageId: string, now = new Date()): void {
      const live = liveActivity.get(id);
      if (!live?.tools.length) return;
      const nowIso = now.toISOString();
      const finalized = live.tools.map((tool) =>
        tool.status === "running" || !tool.status
          ? { ...tool, status: "success" as const, finishedAt: tool.finishedAt ?? nowIso }
          : tool,
      );
      db.update(agentMessages)
        .set({ activity: finalized })
        .where(and(eq(agentMessages.id, messageId), eq(agentMessages.threadId, threadOf(id))))
        .run();
    },

    /** Clears unresponsive alert state when a chat turn receives an agent reply or finishes. */
    clearUnresponsive(id: string): void {
      unresponsiveState.delete(id);
      const live = liveActivity.get(id);
      if (live?.unresponsive) {
        liveActivity.set(id, { ...live, unresponsive: null });
      }
    },

    /** Detects active waiting chats that have gone >= CHAT_STALLED_MS without substantive progress and posts a deduplicated alert. */
    sweepUnresponsive(now = new Date()): string[] {
      const nowMs = now.getTime();
      const alerted: string[] = [];
      const activeChats = db
        .select({ chat: agentChats })
        .from(agentChats)
        .leftJoin(agentChatArchives, and(eq(agentChatArchives.chatId, agentChats.id), eq(agentChatArchives.userId, agentChats.ownerUserId)))
        .where(isNull(agentChatArchives.chatId))
        .all()
        .map((r) => r.chat);
      for (const chat of activeChats) {
        const recent = db
          .select({ id: agentMessages.id, seq: agentMessages.seq, fromType: agentMessages.fromType, fromAgentId: agentMessages.fromAgentId, toAgentId: agentMessages.toAgentId, kind: agentMessages.kind, replyToId: agentMessages.replyToId, interrupt: agentMessages.interrupt, interruptAfterSeq: agentMessages.interruptAfterSeq, createdAt: agentMessages.createdAt })
          .from(agentMessages)
          .where(eq(agentMessages.threadId, threadOf(chat.id)))
          .orderBy(desc(agentMessages.seq))
          .limit(50)
          .all();
        const open = unanswered(recent);
        if (!open.length) {
          unresponsiveState.delete(chat.id);
          continue;
        }
        const agent = chat.agentId ? collab.listAgents(chat.spaceId, { viewer: { userId: chat.ownerUserId, all: false }, now }).find((a) => a.id === chat.agentId) : undefined;
        if (agent && (agent.paused || quotaOut(agent.quota))) continue;
        const active = chatTurnOf(recent).now ?? open[0]!;
        const live = liveActivity.get(chat.id);
        const liveMatches = Boolean(live && (!live.replyToId || open.some((m) => m.id === live.replyToId)));
        const liveProgressMs = liveMatches && live?.progressAt ? Date.parse(live.progressAt) : 0;
        const lastProgressMs = Math.max(active.createdAt.getTime(), Number.isFinite(liveProgressMs) ? liveProgressMs : 0);
        if (nowMs - lastProgressMs < CHAT_STALLED_MS) {
          const prev = unresponsiveState.get(chat.id);
          if (prev && prev.replyToId === active.id && Date.parse(prev.info.lastProgressAt) < lastProgressMs) {
            unresponsiveState.delete(chat.id);
          }
          continue;
        }
        const lastProgressIso = new Date(lastProgressMs).toISOString();
        const existing = unresponsiveState.get(chat.id);
        if (existing && existing.replyToId === active.id && existing.info.lastProgressAt === lastProgressIso) continue;
        const owner = db.select({ locale: users.locale }).from(users).where(eq(users.id, chat.ownerUserId)).get();
        const locale = (owner?.locale ?? "zh") as Locale;
        const minutes = Math.max(1, Math.floor((nowMs - lastProgressMs) / 60_000));
        const lastProgress = describeToolsProgress(liveMatches ? (live?.tools ?? []) : [], locale);
        const actionsText = tIn(locale, "agents.chat.unresponsiveActions");
        const info: AgentUnresponsiveInfo = {
          since: now.toISOString(),
          lastProgressAt: lastProgressIso,
          lastProgress,
          heartbeatAt: liveMatches ? (live?.heartbeatAt ?? null) : null,
          actions: ["pause", "recall", "interrupt", "switch_agent"],
        };
        unresponsiveState.set(chat.id, { info, replyToId: active.id });
        if (live && liveMatches) liveActivity.set(chat.id, { ...live, unresponsive: info });
        const alertId = `chat-stall-${createHash("sha256").update(`${chat.id}:${active.id}:${lastProgressIso}`).digest("hex").slice(0, 24)}`;
        const body = tIn(locale, "agents.chat.unresponsiveNote", { minutes, lastProgress, actions: actionsText });
        const msg = insertChatStatusMessage(chat, alertId, body, now);
        if (msg) {
          collab.notifyChatAlert(chat.spaceId, chat.id, chat.agentId, msg);
        }
        alerted.push(chat.id);
      }
      return alerted;
    },

    /** Pauses an actively running conversation turn: preserves partial progress, clears waiting state, and drops chat from agent runningTaskIds. */
    pause(caller: AgentCaller, spaceId: string, id: string, now = new Date()): { chat: AgentChatInfo; paused: boolean } {
      const chat = own(caller, spaceId, id);
      const all = db.select().from(agentMessages).where(eq(agentMessages.threadId, threadOf(id))).orderBy(asc(agentMessages.seq)).all();
      const open = unanswered(all);
      if (!open.length) return { chat: toInfo(chat), paused: false };
      const live = liveActivity.get(id);
      const active = chatTurnOf(all, live?.replyToId).now ?? open[0]!;
      const lastOpen = open.at(-1)!;
      const owner = db.select({ locale: users.locale }).from(users).where(eq(users.id, chat.ownerUserId)).get();
      const locale = (owner?.locale ?? "zh") as Locale;
      const nowIso = now.toISOString();
      const pausedTools = live?.tools.length
        ? live.tools.map((u) => (u.status === "running" || !u.status ? { ...u, status: "interrupted" as const, statusReason: "paused", finishedAt: u.finishedAt ?? nowIso } : u))
        : null;
      db.transaction(() => {
        if (pausedTools?.length) {
          db.update(agentMessages).set({ activity: pausedTools }).where(eq(agentMessages.id, active.id)).run();
        }
        const maxSeq = globalSeq();
        db.insert(agentMessages)
          .values({
            id: randomUUID(),
            seq: maxSeq + 1,
            spaceId,
            projectId: chat.projectId,
            threadId: threadOf(id),
            fromType: "agent",
            fromAgentId: chat.agentId,
            kind: "message",
            body: tIn(locale, "agents.chat.pausedNote"),
            replyToId: lastOpen.id,
            createdAt: now,
          })
          .run();
        db.update(agentChats).set({ updatedAt: now }).where(eq(agentChats.id, id)).run();
        if (chat.agentId) {
          const agentRow = db.select({ identityId: agents.identityId }).from(agents).where(eq(agents.id, chat.agentId)).get();
          if (agentRow) {
            const ident = db.select({ runningTaskIds: agentIdentities.runningTaskIds }).from(agentIdentities).where(eq(agentIdentities.id, agentRow.identityId)).get();
            const workId = `${CHAT_WORK}${id}`;
            if (ident?.runningTaskIds?.includes(workId)) {
              const nextIds = ident.runningTaskIds.filter((x) => x !== workId);
              db.update(agentIdentities).set({ runningTaskIds: nextIds }).where(eq(agentIdentities.id, agentRow.identityId)).run();
            }
          }
        }
      });
      liveActivity.delete(id);
      unresponsiveState.delete(id);
      if (chat.agentId) collab.abortChat(spaceId, chat.agentId, id);
      app.liveEvents?.notifyAgentsChanged(spaceId);
      const updated = row(spaceId, id)!;
      return { chat: toInfo(updated), paused: true };
    },

    /** Manages pending queued messages in a conversation: remove (withdraw), reorder (up/down), or promote to immediate send (interrupt). */
    manageQueue(caller: AgentCaller, spaceId: string, id: string, input: AgentChatQueueInput, now = new Date()): { ok: true; message?: AgentMessageInfo } {
      const chat = own(caller, spaceId, id);
      const all = db.select().from(agentMessages).where(eq(agentMessages.threadId, threadOf(id))).orderBy(asc(agentMessages.seq)).all();
      const live = liveActivity.get(id);
      const queued = chatTurnOf(all, live?.replyToId).queued.filter((m) => m.fromType === "human");
      const idx = queued.findIndex((m) => m.id === input.messageId);
      if (idx < 0) {
        const turn = chatTurnOf(all, live?.replyToId);
        const inActiveTurn = unanswered(all).some((m) => m.id === input.messageId && m.fromType === "human") && !turn.queued.some((m) => m.id === input.messageId);
        if (inActiveTurn) {
          throw new HttpError(409, "already_processing", "This message has started processing and cannot be recalled.");
        }
        throw new HttpError(404, "not_found", "This message is no longer waiting in the queue.");
      }
      const target = queued[idx]!;
      if (input.action === "remove") {
        db.update(agentMessages).set({ threadId: oldThreadOf(id) }).where(eq(agentMessages.id, target.id)).run();
        app.liveEvents?.notifyAgentsChanged(spaceId);
        return { ok: true };
      }
      if (input.action === "reorder") {
        const swapIdx = input.direction === "up" ? idx - 1 : idx + 1;
        if (swapIdx >= 0 && swapIdx < queued.length) {
          const other = queued[swapIdx]!;
          db.transaction(() => {
            db.update(agentMessages).set({ seq: -1 }).where(eq(agentMessages.id, target.id)).run();
            db.update(agentMessages).set({ seq: target.seq }).where(eq(agentMessages.id, other.id)).run();
            db.update(agentMessages).set({ seq: other.seq }).where(eq(agentMessages.id, target.id)).run();
          });
          app.liveEvents?.notifyAgentsChanged(spaceId);
        }
        return { ok: true };
      }
      // promote: withdraw old queued row and re-post as immediate interrupting message so runner preempts right away.
      if (!chat.agentId) throw new HttpError(409, "no_agent", "Choose who answers first.");
      const interruptAfterSeq = chatTurnOf(all, live?.replyToId).now?.seq ?? null;
      const promoted = db.transaction(() => {
        keepInterruptedActivity(id, "human_steer", now);
        liveActivity.delete(id);
        unresponsiveState.delete(id);
        db.update(agentMessages).set({ threadId: oldThreadOf(id) }).where(eq(agentMessages.id, target.id)).run();
        const address = chatAddressOf(collab.mentionedIn(spaceId, target.body), chat.agentId!, teamOf(chat.ownerUserId, spaceId).map((agent) => agent.id));
        const message = collab.sendMessage(
          caller,
          spaceId,
          { toAgentId: address.toAgentId, projectId: chat.projectId, kind: "message", body: target.body, fileIds: target.fileIds, mentions: address.mentions, syncToPage: false },
          now,
          { threadId: threadOf(id), interrupt: true, interruptAfterSeq },
        );
        db.update(agentChats).set({ updatedAt: now }).where(eq(agentChats.id, id)).run();
        return message;
      });
      app.liveEvents?.notifyAgentsChanged(spaceId);
      return { ok: true, message: promoted };
    },

    /** Force-recalls an in-flight (or still unanswered) human message so the user can edit and resend it: aborts the active turn and drops chat work from the agent. */
    recall(caller: AgentCaller, spaceId: string, id: string, input: AgentChatRecallInput, now = new Date()): { ok: true; chat: AgentChatInfo } {
      const chat = own(caller, spaceId, id);
      const all = db.select().from(agentMessages).where(eq(agentMessages.threadId, threadOf(id))).orderBy(asc(agentMessages.seq)).all();
      const open = unanswered(all);
      const target = open.find((m) => m.id === input.messageId && m.fromType === "human");
      if (!target) throw new HttpError(404, "not_found", "This message is no longer being processed.");
      db.transaction(() => {
        db.update(agentMessages).set({ threadId: oldThreadOf(id) }).where(eq(agentMessages.id, target.id)).run();
        if (chat.summarizedSeq >= target.seq) db.update(agentChats).set({ summary: "", summarizedSeq: 0 }).where(eq(agentChats.id, id)).run();
        db.update(agentChats).set({ updatedAt: now }).where(eq(agentChats.id, id)).run();
        if (chat.agentId) {
          const agentRow = db.select({ identityId: agents.identityId }).from(agents).where(eq(agents.id, chat.agentId)).get();
          if (agentRow) {
            const ident = db.select({ runningTaskIds: agentIdentities.runningTaskIds }).from(agentIdentities).where(eq(agentIdentities.id, agentRow.identityId)).get();
            const workId = `${CHAT_WORK}${id}`;
            if (ident?.runningTaskIds?.includes(workId)) {
              db.update(agentIdentities)
                .set({ runningTaskIds: ident.runningTaskIds.filter((x) => x !== workId) })
                .where(eq(agentIdentities.id, agentRow.identityId))
                .run();
            }
          }
        }
      });
      liveActivity.delete(id);
      unresponsiveState.delete(id);
      if (chat.agentId) collab.abortChat(spaceId, chat.agentId, id, target.id);
      app.liveEvents?.notifyAgentsChanged(spaceId);
      return { ok: true, chat: toInfo(row(spaceId, id)!) };
    },

    /** Switches the active conversation view to an archived sibling branch at the same fork point. */
    switchBranch(
      caller: AgentCaller,
      spaceId: string,
      id: string,
      input: AgentChatBranchSwitchInput,
      now = new Date(),
    ): { ok: true; chat: AgentChatInfo } {
      const chat = own(caller, spaceId, id);
      // Already active: idempotent no-op.
      const alreadyActive = db
        .select({ id: agentMessages.id })
        .from(agentMessages)
        .where(and(eq(agentMessages.id, input.branchId), eq(agentMessages.threadId, threadOf(id))))
        .get();
      if (alreadyActive) return { ok: true, chat: toInfo(chat) };

      const targetHead = db
        .select()
        .from(agentMessages)
        .where(and(eq(agentMessages.id, input.branchId), like(agentMessages.threadId, `${branchPrefixOf(id)}%`)))
        .get();
      const parsed = targetHead ? parseBranchThread(id, targetHead.threadId) : null;
      if (!targetHead || !parsed || parsed.branchId !== input.branchId) {
        throw new HttpError(404, "not_found", "There is no such branch in this conversation.");
      }

      const { parentId } = parsed;
      let parentSeq = 0;
      if (parentId !== "root") {
        const parentRow = db
          .select({ seq: agentMessages.seq })
          .from(agentMessages)
          .where(and(eq(agentMessages.id, parentId), eq(agentMessages.threadId, threadOf(id))))
          .get();
        if (!parentRow) throw new HttpError(404, "not_found", "This branch is not under the current conversation path.");
        parentSeq = parentRow.seq;
      }

      const activeHead = db
        .select()
        .from(agentMessages)
        .where(and(eq(agentMessages.threadId, threadOf(id)), gt(agentMessages.seq, parentSeq), ne(agentMessages.kind, "status_update")))
        .orderBy(asc(agentMessages.seq))
        .limit(1)
        .get();
      const wasBusy = waiting(id);

      db.transaction(() => {
        if (activeHead) {
          db.update(agentMessages)
            .set({ threadId: branchThreadOf(id, parentId, activeHead.id) })
            .where(and(eq(agentMessages.threadId, threadOf(id)), gte(agentMessages.seq, activeHead.seq)))
            .run();
        }
        db.update(agentMessages)
          .set({ threadId: threadOf(id) })
          .where(eq(agentMessages.threadId, targetHead.threadId))
          .run();
        const swapTitle =
          parentId === "root" && activeHead && chat.title === firstTitle(activeHead.body) && firstTitle(targetHead.body)
            ? { title: firstTitle(targetHead.body) }
            : {};
        db.update(agentChats)
          .set({
            contextTokens: 0,
            updatedAt: now,
            ...(chat.summarizedSeq > parentSeq ? { summary: "", summarizedSeq: 0 } : {}),
            ...swapTitle,
          })
          .where(eq(agentChats.id, id))
          .run();
        if (wasBusy && chat.agentId) {
          const agentRow = db.select({ identityId: agents.identityId }).from(agents).where(eq(agents.id, chat.agentId)).get();
          if (agentRow) {
            const ident = db.select({ runningTaskIds: agentIdentities.runningTaskIds }).from(agentIdentities).where(eq(agentIdentities.id, agentRow.identityId)).get();
            const workId = `${CHAT_WORK}${id}`;
            if (ident?.runningTaskIds?.includes(workId)) {
              db.update(agentIdentities)
                .set({ runningTaskIds: ident.runningTaskIds.filter((x) => x !== workId) })
                .where(eq(agentIdentities.id, agentRow.identityId))
                .run();
            }
          }
        }
      });
      if (wasBusy) {
        liveActivity.delete(id);
        unresponsiveState.delete(id);
        if (chat.agentId) collab.abortChat(spaceId, chat.agentId, id);
      }
      app.liveEvents?.notifyAgentsChanged(spaceId);
      return { ok: true, chat: toInfo(row(spaceId, id)!) };
    },

    /** Moves leftover unanswered messages onto the current agent when the previous one is idle. */
    handOffIdleOpenMessages(id: string, force = false): void {
      const chat = db.select().from(agentChats).where(eq(agentChats.id, id)).get();
      if (chat) handOffIdleOpenMessages(chat, force);
    },
  };
}
