import { fillIn, haveAlready } from "./chatPoll";
import { ChatOutputs, chatOutputs } from "./ChatOutputs";
import { ChoiceCard } from "./ChoiceCard";
import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowDown,
  ArrowRightLeft,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  CircleAlert,
  CornerDownRight,
  FileDiff,
  FlaskConical,
  ListChecks,
  ListEnd,
  ListTodo,
  Loader2,
  MessageSquarePlus,
  MessageSquareText,
  Minimize2,
  PanelRightClose,
  Pencil,
  Plus,
  RotateCcw,
  SquarePen,
  TextQuote,
  Archive,
  Brain,
  FolderTree,
  Trash2,
  Undo2,
  X,
  Zap,
} from "lucide-react";
import {
  isBuiltInCli,
  AGENT_MAX_FILES,
  CHAT_AUTO_COMPACT_MAX_THRESHOLD,
  CHAT_AUTO_COMPACT_MIN_THRESHOLD,
  CHAT_COMPACT,
  CHAT_WAKEUP_PREFIX,
  isChatWork,
  CHAT_AUTO_COMPACT_TOKEN_RATIO,
  chosenModel,
  evaluateChatAutoCompact,
  modelContextLimit,
  normalizeChatAutoCompactConfig,
  normalizeChatBackupMode,
  quotaOut,
  projectRepositories,
  t,
  unanswered,
  chatTurnOf,
  pendingChoices,
  visibleChoiceBody,
  type AgentChatActivity,
  type AgentChatBranchInfo,
  type AgentChatInfo,
  type AgentChatTalkInfo,
  type AgentFile,
  type AgentInfo,
  type AgentTuning,
  type AgentMessageInfo,
  type AgentProject,
  type AgentTaskInfo,
  type AgentUsage,
  type ChatAutoCompactMode,
  type ChatAutoCompactUnit,
  type ChatBackupMode,
  type ChatDecisionMode,
  type WorkspaceChangesResponse,
} from "@nootion/shared";
import { Avatar } from "../components/Avatar";
import { SkeletonBar, SkeletonLines } from "../components/Skeleton";
import { Popover } from "../database/Popover";
import { api, ApiError, LIVE_TIMEOUT_MS } from "../lib/api";
import { ask } from "../lib/confirm";
import { keep, takeKept, useKept } from "../lib/kept";
import { usePaneSearchParams, useShown } from "../lib/shown";
import { useChatDoneSound } from "../lib/useChatDoneSound";
import { unlockChatDoneSound } from "../lib/chatDoneSound";
import { Crossfade } from "../ui/crossfade";
import { Empty } from "../ui/empty";
import { TaskProgress } from "./Board";
import { useWorkspacePages } from "../lib/queries";
import { sortAgentsForPicker } from "./cliOrder";
import { AgentSpaceProvider, agentsOf, lastSign, isReviewing, spacePath, useAgentAction, useAgentSpace, type AgentSpace } from "./data";
import { FileList, refillDraft, updateDraftText, useDraft } from "./Files";
import type { FileLinkTarget } from "./fileLinks";
import { FilePreviewProvider, useWorkspaceTree, WorkspaceFilesDrawer, type FileScope } from "./FileViewer";
import { MemoryPanel } from "./Memory";
import { mergeChatMessageMentionIntoDraft, projectChats, projectPages, useMentions, type SlashCommand } from "./Mentions";
import { useInstalledSkills } from "./skillsQuery";
import { ComposerErrorBar, MessageBox, SendButton } from "./MessageBox";
import { useAsrStatus, useVoiceInput, useVoicePushToTalk } from "../lib/useVoiceInput";
import { VoiceInputButton, VoicePreviewBar } from "../components/VoiceInputButton";
import { AgentCascadeMenu, AgentCascadePicker, CASCADE_POPOVER_WIDTH, canChooseEffort, canChooseModel, compactTuneSummary, EffortPicker, ModelPicker } from "./ModelPicker";
import { chatScrollPosition, useMobileHeader } from "./mobileHeader";
import { AgentMark, Ago, agentState, Button, cardClass, clock, CopyMarkdownButton, IconButton, Picker, PickerList, QuotaRing, StatusText, TASK_STATUS_COL } from "./parts";
import { FileTypeIcon, inlineImage, RichText } from "./RichText";
import { Talk } from "./Timeline";
import { ChatProcessLog, withoutAsides } from "./ToolLog";
import { UsagePill } from "./Usage";
import { ChatExportNotice, ChatImportDialog, ChatMoreMenu, type ChatExportFeedback } from "./ChatTransfer";

const HEAD = "flex h-9 shrink-0 items-center gap-1 border-b border-line px-2 @3xl:px-3";
/** Not yet begun: it is made with its first message. */
const NEW = "new";
const isReceipt = (m: AgentMessageInfo) => m.id.startsWith("rcpt-") || m.id.startsWith(CHAT_WAKEUP_PREFIX);

/** 回执、唤醒回执与 status_update 不能作为「从此引用」的范围。 */
const isQuotableFromHere = (item: Pick<AgentMessageInfo, "id" | "kind">) =>
  !item.id.startsWith("rcpt-") && !item.id.startsWith(CHAT_WAKEUP_PREFIX) && item.kind !== "status_update";

/**
 * 从选中消息往前最多 6 条可见消息，供「从此引用」写入目标对话草稿。
 * 先排除回执、唤醒回执与 status_update，再从选中消息往前取。
 *
 * @param messages 当前对话已加载的消息，按展示顺序。
 * @param messageId 用户点选的消息 id。
 * @returns 引用消息 id；选中消息不可引用或不在列表中时退回该 id。
 */
export function quoteFromHereMessageIds(
  messages: readonly Pick<AgentMessageInfo, "id" | "kind">[],
  messageId: string,
): string[] {
  const visible = messages.filter(isQuotableFromHere);
  const at = visible.findIndex((item) => item.id === messageId);
  if (at < 0) return [messageId];
  return visible.slice(Math.max(0, at - 5), at + 1).map((item) => item.id);
}

/**
 * 「从此引用」写入的目标草稿名：新对话用尚未创建时的草稿键，已有对话用该对话 id。
 *
 * @param targetChatId 目标对话 id，或尚未创建的新对话。
 * @param spaceId 当前空间。
 * @param projectId 当前项目；无项目时为 null。
 * @param agentIds 新对话预选的智能体。
 * @returns 与 ChatView 草稿存储一致的草稿名。
 */
export function quoteFromHereDraftName(
  targetChatId: string,
  spaceId: string,
  projectId: string | null,
  agentIds?: readonly string[] | null,
): string {
  return targetChatId === NEW ? `chat:${projectId ?? spaceId}:${agentIds?.join() ?? ""}` : `chat:${targetChatId}`;
}

/**
 * 「从此引用」实际入口：按选区写入目标草稿。新对话与已有对话走同一范围，草稿键不同。
 *
 * @param input.messages 当前对话消息。
 * @param input.messageId 点选的消息。
 * @param input.targetChatId 新对话或已有对话。
 * @param input.chat 被引用的源对话。
 * @param input.spaceId 当前空间。
 * @param input.projectId 当前项目；无项目时为 null。
 * @param input.agentIds 新对话预选智能体。
 * @returns 写入的草稿名、应打开的对话，以及引用消息 id。
 */
export function handoffQuoteFromHere(input: {
  messages: readonly Pick<AgentMessageInfo, "id" | "kind">[];
  messageId: string;
  targetChatId: string;
  chat: Pick<AgentChatInfo, "id" | "spaceId" | "projectId" | "title">;
  spaceId: string;
  projectId: string | null;
  agentIds?: readonly string[] | null;
}): { draftName: string; openChatId: string; messageIds: string[] } {
  const messageIds = quoteFromHereMessageIds(input.messages, input.messageId);
  const draftName = quoteFromHereDraftName(input.targetChatId, input.spaceId, input.projectId, input.agentIds);
  updateDraftText(draftName, (now) => mergeChatMessageMentionIntoDraft(now, input.chat, messageIds));
  return { draftName, openChatId: input.targetChatId, messageIds };
}

/**
 * 「从此引用」可写入的目标对话：同一归属范围内、可编辑、未归档，且不是当前对话。
 * 无项目对话只列出本人其他无项目对话，避免把私人历史写进项目对话。
 *
 * @param chats 当前空间可见对话。
 * @param currentId 正在引用的对话 id。
 * @param projectId 当前对话所属项目；无项目时为 null。
 * @returns 按更新时间倒序的候选对话。
 */
export function quoteTargetChats(
  chats: readonly AgentChatInfo[],
  currentId: string,
  projectId: string | null,
): AgentChatInfo[] {
  return chats
    .filter((c) => c.id !== currentId && !c.archived && !c.readOnly && (projectId ? c.projectId === projectId : !c.projectId))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/** Address of a conversation. A new one begun from another stays in its project, where its draft was left. */
export function openChatParams(params: URLSearchParams, id: string, projectId?: string | null): URLSearchParams {
  const next = new URLSearchParams(params);
  next.set("chat", id);
  if (projectId) next.set("project", projectId);
  return next;
}
const isSwitchNotice = (m: AgentMessageInfo) => m.kind === "status_update" && m.id.startsWith("sw-");
const NO_FILES: string[] = [];
const NO_QUOTES: ChatQuote[] = [];
const NO_TASKS: AgentTaskInfo[] = [];
const NO_TALKS: AgentChatTalkInfo[] = [];
const MAX_MESSAGE_QUOTE = 1200;

export interface ChatQuote {
  id: string;
  sender: string;
  text: string;
  /** Optional annotation/comment edited inline on the quote card. */
  note?: string;
  /** Pre-formatted markdown quote (e.g. file/code snippet from workspace viewer). */
  raw?: string;
}

/** Combines compact composer quotes (with optional per-quote annotations) and the user's message body when sending. */
export function composeMessageBody(quotes: ChatQuote[], body: string): string {
  const parts = quotes
    .map((q) => {
      const quoted = q.raw ? q.raw.trim() : formatMessageQuote(q.sender, q.text).trim();
      const note = q.note?.trim();
      return note ? `${quoted}\n${note}` : quoted;
    })
    .filter(Boolean);
  const text = body.trim();
  if (text) parts.push(text);
  return parts.join("\n\n");
}

/**
 * Restores composer quote cards from a sent body that starts with Markdown quotes.
 * Queue previews and recall use this so `> -` markup is not shown as the message text.
 *
 * @param raw Stored message body.
 * @returns Quote cards and the remaining user text.
 */
export function parseComposedQuotes(raw: string): { quotes: ChatQuote[]; body: string } {
  const quotes: ChatQuote[] = [];
  let rest = raw.replace(/^\uFEFF/, "");
  while (/^>/.test(rest)) {
    const lines = rest.split("\n");
    const quoted: string[] = [];
    let i = 0;
    while (i < lines.length && lines[i]!.startsWith(">")) {
      quoted.push(lines[i]!.replace(/^>\s?/, ""));
      i += 1;
    }
    if (!quoted.length) break;
    let sender = "";
    let text = quoted.join("\n");
    const named = /^([^:\n]{1,80}):\s([\s\S]*)$/.exec(quoted[0] ?? "");
    if (named) {
      sender = named[1] ?? "";
      text = [named[2] ?? "", ...quoted.slice(1)].join("\n");
    }
    let note = "";
    if (i < lines.length && lines[i] !== "" && !lines[i]!.startsWith(">")) {
      const noteLines: string[] = [];
      while (i < lines.length && lines[i] !== "") {
        noteLines.push(lines[i]!);
        i += 1;
      }
      note = noteLines.join("\n").trim();
    }
    quotes.push({
      id: `q-${quotes.length}-${text.slice(0, 12)}`,
      sender,
      text: text.trim(),
      ...(note ? { note } : {}),
    });
    while (i < lines.length && lines[i] === "") i += 1;
    rest = lines.slice(i).join("\n");
  }
  return { quotes, body: rest };
}

/**
 * One-line preview for a queued message: quote text and annotation, without Markdown `>` markers.
 *
 * @param body Stored message body.
 * @param max Maximum preview length.
 */
export function queuePreviewText(body: string, max = 80): string {
  const parsed = parseComposedQuotes(body);
  const text = parsed.quotes.length
    ? [...parsed.quotes.flatMap((q) => [q.sender, q.text, q.note]), parsed.body].filter(Boolean).join(" ")
    : body;
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1).trimEnd()}…` : one;
}

/**
 * True when the model is empty or still in this agent's current list.
 *
 * @param model Model id chosen for the conversation.
 * @param agent Agent whose runner listed the models.
 */
export function modelOfferedBy(model: string, agent: Pick<AgentInfo, "tuning"> | undefined): boolean {
  if (!model) return true;
  const models = agent?.tuning?.models ?? [];
  if (!models.length) return true;
  return models.some((m) => m.id === model || m.aliases?.includes(model));
}

/** Resolves the selected agent for an existing or new conversation without dropping to blank on refresh/revoke. */
export function resolveChatAgent(
  agentId: string | null | undefined,
  allAgents: AgentInfo[],
  team: AgentInfo[],
  isNew: boolean,
  agentIds?: string[],
  recentAgentId?: string | null,
): AgentInfo | undefined {
  if (agentId) {
    const active = (isNew ? team : allAgents).find((a) => a.id === agentId && !a.revokedAt);
    if (active) return active;
    if (!isNew) {
      const exact = allAgents.find((a) => a.id === agentId);
      if (exact) return exact;
    }
  }
  const recent = recentAgentId ? team.find((a) => a.id === recentAgentId && !a.revokedAt) : undefined;
  const recentAllowed = recent && (!agentIds?.length || agentIds.includes(recent.id)) ? recent : undefined;
  return isNew ? (recentAllowed ?? team.find((a) => agentIds?.includes(a.id)) ?? recent ?? team[0]) : undefined;
}

/** Flattens, deduplicates, overlays live state, and orders tasks dispatched from a conversation (active first, then newest). */
export function chatTaskList(
  chatTasks: Record<string, AgentTaskInfo[]> | undefined,
  liveTasks: AgentTaskInfo[],
  allTasks?: AgentTaskInfo[],
): AgentTaskInfo[] {
  if (!chatTasks && !allTasks?.length) return [];
  const liveById = new Map(liveTasks.map((x) => [x.id, x]));
  const seen = new Set<string>();
  const out: AgentTaskInfo[] = [];
  for (const item of allTasks ?? []) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    out.push(liveById.get(item.id) ?? item);
  }
  for (const list of Object.values(chatTasks ?? {})) {
    for (const item of list) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      out.push(liveById.get(item.id) ?? item);
    }
  }
  const closed = (s: AgentTaskInfo["status"]) => s === "done" || s === "cancelled";
  return out.sort((a, b) => Number(closed(a.status)) - Number(closed(b.status)) || b.updatedAt.localeCompare(a.updatedAt));
}

/**
 * Splits this conversation's tasks into unfinished and finished lists.
 * @param tasks Tasks already scoped to the current chat.
 */
export function splitChatTasks(tasks: AgentTaskInfo[]) {
  const open: AgentTaskInfo[] = [];
  const done: AgentTaskInfo[] = [];
  for (const task of tasks) (task.status === "done" || task.status === "cancelled" ? done : open).push(task);
  return { open, done };
}

/** Formats a quoted chat message (or selection) with an optional annotation for the composer. */
export function formatMessageQuote(sender: string, text: string, note?: string): string {
  const clean = text.trim();
  if (!clean) return "";
  const clipped = clean.length > MAX_MESSAGE_QUOTE ? `${clean.slice(0, MAX_MESSAGE_QUOTE).trimEnd()}…` : clean;
  const lines = clipped.split(/\r?\n/);
  const quoted = lines.map((line, i) => `> ${i === 0 && sender ? `${sender}: ` : ""}${line}`).join("\n");
  const comment = note?.trim();
  return comment ? `${quoted}\n${comment}\n\n` : `${quoted}\n\n`;
}

/** Reads the current text selection if it intersects a message body within `within`. */
export function selectedInMessage(within: HTMLElement | null): { text: string; sender: string; top: number; left: number } | null {
  const sel = window.getSelection();
  if (!within || !sel || sel.isCollapsed || !sel.rangeCount) return null;
  const text = sel.toString().trim();
  if (!text) return null;
  const isEditable = (node: Node | null) => {
    const el = node instanceof Element ? node : node?.parentElement;
    return Boolean(el?.closest("input, textarea, [contenteditable='true']"));
  };
  const range = sel.getRangeAt(0);
  if (isEditable(sel.anchorNode) || isEditable(sel.focusNode) || isEditable(range.startContainer) || isEditable(range.endContainer)) {
    return null;
  }
  const bodyOf = (node: Node | null) => {
    const el = (node instanceof Element ? node : node?.parentElement)?.closest<HTMLElement>("[data-chat-message-body]");
    return el && within.contains(el) ? el : null;
  };
  const a = bodyOf(range.startContainer) ?? bodyOf(sel.anchorNode);
  const b = bodyOf(range.endContainer) ?? bodyOf(sel.focusNode);
  const hit = a ?? b;
  if (!hit) return null;
  let rect = range.getBoundingClientRect();
  if (!rect.width && !rect.height) {
    const first = range.getClientRects()[0];
    if (!first) return null;
    rect = first;
  }
  const sender = a && b && a !== b ? "" : (hit.dataset.sender ?? "");
  const left = Math.max(96, Math.min(window.innerWidth - 96, rect.left + rect.width / 2));
  const top = Math.max(52, rect.top - 8);
  return { text, sender, top, left };
}

export interface ParsedReceipt {
  title: string;
  status: string;
  tone: "good" | "warn" | "bad" | "dim";
  summary: string;
  hasDetail: boolean;
}

/** Extracts compact single-row header fields (title, status, brief summary) from a task completion/status receipt body. */
export function parseReceipt(body: string): ParsedReceipt {
  const lines = body
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const first = lines[0] ?? "";
  const headerMatch = /^\*\*(.+?)\*\*(?:\s*[·•]\s*(.+))?$/.exec(first);
  const title = (headerMatch?.[1] ?? first.replace(/[*`#]/g, "")).trim();
  const status = (headerMatch?.[2] ?? "").trim();
  const lowerStatus = status.toLowerCase();
  const tone: ParsedReceipt["tone"] =
    /done|已完成|completed|abgeschlossen|completad|terminé|completat/.test(lowerStatus)
      ? "good"
      : /block|阻塞|fail|失败|error|fehler|bloque/.test(lowerStatus)
        ? "bad"
        : /review|验收|prüf|revis|révis/.test(lowerStatus)
          ? "warn"
          : "dim";
  const rest = lines.slice(1);
  const summaryLine =
    rest.find((l) => !l.startsWith("- ") && !/^自动唤醒|^Auto-wakeup/i.test(l)) ??
    rest.find((l) => l.startsWith("- "))?.replace(/^-\s*/, "") ??
    "";
  const summary = briefText(summaryLine.replace(/[*`]/g, ""), 80);
  return { title: title || briefText(body, 48), status, tone, summary, hasDetail: rest.length > 0 };
}

export interface OptimisticMessage {
  tempId: string;
  body: string;
  files: AgentFile[];
  mode: "queue" | "interrupt";
  createdAt: string;
  status: "sending" | "failed";
  error?: string;
  realId?: string;
  /** When resending after rewinding a human message, replaces that message and everything after it. */
  replaceId?: string;
  replaceFromSeq?: number;
}

function matchesServerOptimistic(opt: OptimisticMessage, recentHuman: AgentMessageInfo[]): boolean {
  const optMs = Date.parse(opt.createdAt);
  const body = opt.body.trim();
  return recentHuman.some((m) => m.body.trim() === body && Math.abs(Date.parse(m.createdAt) - optMs) <= 60_000);
}

/** Merges optimistic local messages onto server messages, deduplicating by realId or recent identical body+timestamp. */
export function mergeOptimisticMessages(
  serverMessages: AgentMessageInfo[],
  optimistic: OptimisticMessage[],
  spaceId: string,
  threadId: string,
): { messages: AgentMessageInfo[]; optimisticById: Map<string, OptimisticMessage> } {
  const optimisticById = new Map<string, OptimisticMessage>();
  if (!optimistic.length) return { messages: serverMessages, optimisticById };
  const serverIds = new Set(serverMessages.map((m) => m.id));
  const recentHuman = serverMessages.filter((m) => m.fromType === "human");
  const pendingReplaceSeq = optimistic.reduce<number | null>((min, opt) => {
    if (opt.replaceFromSeq == null) return min;
    if (opt.realId && serverIds.has(opt.realId)) return min;
    if (!opt.realId && matchesServerOptimistic(opt, recentHuman)) return min;
    return min == null ? opt.replaceFromSeq : Math.min(min, opt.replaceFromSeq);
  }, null);
  const baseMessages = pendingReplaceSeq == null ? serverMessages : serverMessages.filter((m) => m.seq < pendingReplaceSeq);
  const maxSeq = baseMessages.reduce((n, m) => Math.max(n, m.seq), 0);
  const merged = [...baseMessages];
  let offset = 1;
  for (const opt of optimistic) {
    if (opt.realId && serverIds.has(opt.realId)) continue;
    if (!opt.realId && matchesServerOptimistic(opt, recentHuman)) continue;
    optimisticById.set(opt.tempId, opt);
    merged.push({
      id: opt.tempId,
      seq: maxSeq + offset++,
      cursor: opt.tempId,
      spaceId,
      taskId: null,
      projectId: null,
      threadId,
      fromType: "human",
      fromAgentId: null,
      fromUserId: null,
      toAgentId: null,
      recipientName: null,
      senderName: "",
      kind: "message",
      body: opt.body,
      files: opt.files,
      attachmentUrl: null,
      replyToId: null,
      mentions: [],
      round: 0,
      pageId: null,
      commentThreadId: null,
      answeredAt: null,
      question: null,
      answerTo: null,
      readBy: [],
      interrupt: opt.mode === "interrupt",
      interruptAfterSeq: opt.mode === "interrupt" ? (chatTurnOf(serverMessages).now?.seq ?? null) : undefined,
      createdAt: opt.createdAt,
    });
  }
  return { messages: merged, optimisticById };
}

/**
 * Each answer right after what it answers, also when more was asked before it came.
 * A later agent switch stays in front of the new agent's reply.
 *
 * @param messages Conversation messages in any order.
 * @returns Messages ordered for display.
 */
export function inTurn(messages: AgentMessageInfo[]): AgentMessageInfo[] {
  const seqOf = new Map(messages.filter((m) => m.fromType === "human" || m.id.startsWith(CHAT_WAKEUP_PREFIX)).map((m) => [m.id, m.seq]));
  const askedSeqs = [...seqOf.values()].sort((a, b) => a - b);
  const switchSeqs = messages.filter(isSwitchNotice).map((m) => m.seq);
  const place = (m: AgentMessageInfo) => {
    if (m.fromType === "agent" && !isReceipt(m) && m.replyToId) {
      const asked = seqOf.get(m.replyToId) ?? m.seq;
      const nextAsked = askedSeqs.find((seq) => seq > asked) ?? Infinity;
      const intervening = switchSeqs.filter((seq) => seq > asked && seq < m.seq && seq < nextAsked);
      return intervening.length ? Math.max(...intervening) : asked;
    }
    return m.seq;
  };
  return [...messages].sort((a, b) => place(a) - place(b) || a.seq - b.seq);
}

/** Of what still gets an answer: the message being answered, and those that wait their turn. An interrupt jumps the queue. */
export function turnOf(
  messages: AgentMessageInfo[],
  liveReplyToId?: string,
): { now: AgentMessageInfo | undefined; queued: AgentMessageInfo[] } {
  return chatTurnOf(messages, liveReplyToId);
}

/**
 * True while this human message is still waiting in the pending queue.
 *
 * @param messages Conversation messages used to compute the current turn.
 * @param messageId The queued message to check.
 * @param liveReplyToId Live activity reply target, when a turn is in flight.
 */
export function queuedMessageStillWaiting(messages: AgentMessageInfo[], messageId: string, liveReplyToId?: string): boolean {
  return turnOf(messages, liveReplyToId).queued.some((m) => m.id === messageId && m.fromType === "human");
}

/**
 * True when a queue retract lost the race because the runner already took the message.
 *
 * @param error The failed queue or recall request.
 */
export function isQueueAlreadyProcessing(error: unknown): boolean {
  return error instanceof ApiError && error.code === "already_processing";
}

/**
 * Keep a queued message on screen as the turn now being answered, without waiting for a reread.
 *
 * @param now Cached conversation, if any.
 * @param message The message the runner already took.
 */
export function markQueuedMessageProcessing<
  T extends {
    chat: AgentChatInfo;
    messages: AgentMessageInfo[];
    liveActivity?: AgentChatActivity | null;
  },
>(now: T | undefined, message: AgentMessageInfo): T | undefined {
  if (!now) return now;
  const messages = now.messages.some((item) => item.id === message.id)
    ? now.messages
    : [...now.messages, message].sort((a, b) => a.seq - b.seq);
  const at = now.liveActivity?.at ?? message.createdAt ?? new Date().toISOString();
  return {
    ...now,
    messages,
    chat: { ...now.chat, waiting: true },
    liveActivity: {
      tools: now.liveActivity?.tools ?? [],
      ...now.liveActivity,
      at,
      replyToId: message.id,
    },
  };
}

/** One optimistic queue edit, used to undo only that edit on the current cache. */
export type QueueUndo =
  | { action: "remove"; message: AgentMessageInfo; liveActivity?: AgentChatActivity | null }
  | { action: "promote"; message: AgentMessageInfo; interruptAfterSeq: number | null; liveActivity?: AgentChatActivity | null }
  | { action: "reorder"; leftId: string; rightId: string; leftSeq: number; rightSeq: number };

/**
 * Undo one optimistic queue edit on the cache as it is now.
 * Newer messages, live activity, and processed state that arrived during the request stay.
 * A failed promote only restores the interrupt flags that edit wrote.
 *
 * @param now Cached conversation after any updates that arrived while the request was in flight.
 * @param edit The optimistic edit this request applied.
 */
export function undoQueueEdit<
  T extends {
    chat: AgentChatInfo;
    messages: AgentMessageInfo[];
    liveActivity?: AgentChatActivity | null;
  },
>(now: T | undefined, edit: QueueUndo): T | undefined {
  if (!now) return now;
  if (edit.action === "remove") {
    const messages = now.messages.some((item) => item.id === edit.message.id)
      ? now.messages
      : [...now.messages, edit.message].sort((a, b) => a.seq - b.seq);
    return {
      ...now,
      messages,
      liveActivity: now.liveActivity ?? edit.liveActivity ?? null,
      chat: { ...now.chat, waiting: unanswered(messages).length > 0 },
    };
  }
  if (edit.action === "promote") {
    const current = now.messages.find((item) => item.id === edit.message.id);
    const stillOptimistic = Boolean(current?.interrupt) && current?.interruptAfterSeq === edit.interruptAfterSeq && !edit.message.interrupt;
    return {
      ...now,
      messages: stillOptimistic
        ? now.messages.map((item) =>
            item.id === edit.message.id ? { ...item, interrupt: edit.message.interrupt, interruptAfterSeq: edit.message.interruptAfterSeq } : item,
          )
        : now.messages,
      liveActivity: now.liveActivity ?? edit.liveActivity ?? null,
    };
  }
  const left = now.messages.find((item) => item.id === edit.leftId);
  const right = now.messages.find((item) => item.id === edit.rightId);
  if (!left || !right || left.seq !== edit.rightSeq || right.seq !== edit.leftSeq) return now;
  return {
    ...now,
    messages: now.messages.map((item) =>
      item.id === edit.leftId ? { ...item, seq: edit.leftSeq } : item.id === edit.rightId ? { ...item, seq: edit.rightSeq } : item,
    ),
  };
}

/**
 * Whether the composer should offer queue vs direct send.
 * Leftover unanswered messages for a previous idle agent do not count as an active turn.
 *
 * @param answered Current unanswered message, if any.
 * @param chatAgentId Agent currently assigned to the conversation.
 * @param liveReplyToId Live activity target, if a reply is in progress.
 * @param failed Whether the current optimistic send failed.
 */
export function chatSendModeVisible(
  answered: Pick<AgentMessageInfo, "id" | "toAgentId"> | undefined,
  chatAgentId: string | null | undefined,
  liveReplyToId?: string | null,
  failed = false,
): boolean {
  if (!answered || failed) return false;
  if (liveReplyToId) return true;
  return !answered.toAgentId || !chatAgentId || answered.toAgentId === chatAgentId;
}

export type HumanMessageStatus = "processing" | "queued" | "done" | "merged" | "interrupted";

export interface HumanMessageState {
  status: HumanMessageStatus;
  queuePosition?: number;
  direct: boolean;
  mergedCount?: number;
}

export interface ReplyAttribution {
  target?: AgentMessageInfo;
  settledCount: number;
}

/** Computes clear per-message processing/queue/done/merged states and agent reply attribution for multi-message turns. */
export function messageStates(
  messages: AgentMessageInfo[],
  liveReplyToId?: string,
): { human: Map<string, HumanMessageState>; reply: Map<string, ReplyAttribution> } {
  const human = new Map<string, HumanMessageState>();
  const reply = new Map<string, ReplyAttribution>();
  const bySeq = [...messages].sort((a, b) => a.seq - b.seq);
  const byId = new Map(bySeq.map((m) => [m.id, m]));
  const open = unanswered(bySeq);
  const { now, queued: waitingAll } = turnOf(bySeq, liveReplyToId);
  // Numbered as the queue below the messages is: without the automatic wake-ups nobody sees.
  const queued = waitingAll.filter((m) => m.fromType === "human");
  const openIds = new Set(open.map((m) => m.id));
  const mergedOpenCount = now ? open.filter((m) => m.id !== now.id && !waitingAll.some((q) => q.id === m.id)).length : 0;

  let pending: AgentMessageInfo[] = [];
  for (const m of bySeq) {
    if (m.fromType === "human" || m.id.startsWith(CHAT_WAKEUP_PREFIX)) {
      if (!openIds.has(m.id)) pending.push(m);
      continue;
    }
    if (m.fromType === "agent" && !isReceipt(m)) {
      const target = m.replyToId ? byId.get(m.replyToId) : undefined;
      const limit = target ? target.seq : m.seq;
      const settled = pending.filter((p) => p.seq <= limit);
      pending = pending.filter((p) => p.seq > limit);
      for (const p of settled) {
        if (p.fromType !== "human") continue;
        const isMerged = Boolean(target && p.id !== target.id);
        human.set(p.id, { status: isMerged ? "merged" : "done", direct: Boolean(p.interrupt) });
      }
      if (target || settled.length > 0) {
        reply.set(m.id, { ...(target ? { target } : {}), settledCount: Math.max(settled.length, target ? 1 : 0) });
      }
    }
  }
  for (const p of pending) {
    if (p.fromType === "human") human.set(p.id, { status: "done", direct: Boolean(p.interrupt) });
  }
  for (let i = 0; i < open.length; i++) {
    const m = open[i]!;
    if (m.fromType !== "human") continue;
    if (now && m.id === now.id) {
      human.set(m.id, { status: "processing", direct: Boolean(m.interrupt), ...(mergedOpenCount > 0 ? { mergedCount: mergedOpenCount } : {}) });
    } else {
      const pos = queued.findIndex((q) => q.id === m.id);
      if (pos >= 0) human.set(m.id, { status: "queued", queuePosition: pos + 1, direct: Boolean(m.interrupt) });
      else human.set(m.id, { status: "merged", direct: Boolean(m.interrupt) });
    }
  }
  return { human, reply };
}

/** Whether a conversation currently has a message being processed or dispatched tasks still running. */
export function isChatActive(chat: Pick<AgentChatInfo, "waiting" | "runningTasksCount">): boolean {
  return Boolean(chat.waiting || (chat.runningTasksCount ?? 0) > 0);
}

/** Builds the trimmed composer slash commands: always `/compact` (existing chat), `/plan`, `/new`; `/review` and `/test` only for repo/workspace projects. */
export function buildChatSlashCommands(opts: {
  hasChat: boolean;
  hasRepoWorkspace: boolean;
  onNew: () => void;
  onPlan: () => void;
  onReview: () => void;
  onTest: () => void;
  onCompact: () => void;
}): SlashCommand[] {
  return [
    ...(opts.hasChat
      ? [{ name: "compact", icon: Minimize2, label: t("agents.command.compact"), run: opts.onCompact }]
      : []),
    { name: "plan", icon: ListChecks, label: t("agents.command.plan"), run: opts.onPlan },
    { name: "new", icon: SquarePen, label: t("agents.chat.new"), run: opts.onNew },
    ...(opts.hasRepoWorkspace
      ? [
          { name: "review", icon: FileDiff, label: t("agents.command.review"), run: opts.onReview },
          { name: "test", icon: FlaskConical, label: t("agents.command.test"), run: opts.onTest },
        ]
      : []),
  ];
}

export interface ChatAutoCompactConfigPatch {
  autoCompactMode: ChatAutoCompactMode;
  autoCompactThreshold: number | null;
  autoCompactUnit: ChatAutoCompactUnit;
}

interface ChatContextProps {
  contextTokens?: number | null;
  contextLimit?: number | null;
  native: boolean;
  autoCompactMode?: ChatAutoCompactMode;
  autoCompactThreshold?: number | null;
  canEditConfig?: boolean;
  onChangeConfig?: (patch: ChatAutoCompactConfigPatch) => void;
  canCompact: boolean;
  compacting?: boolean;
  onCompact: () => void;
}

function contextUsage({ contextLimit, contextTokens }: ChatContextProps) {
  const limit = contextLimit && contextLimit > 0 ? contextLimit : 0;
  const reported = contextTokens != null && Number.isFinite(contextTokens) && contextTokens >= 0 ? contextTokens : null;
  // A count above the window is cumulative usage, not occupancy.
  const used = reported != null && limit && reported > limit ? null : reported;
  const pending = Boolean(limit) && used == null;
  const pct = limit && used != null ? Math.round(100 * used / limit) : null;
  const usage = t("agents.chat.context.tokens", { current: used == null ? "–" : used.toLocaleString(), max: limit ? limit.toLocaleString() : "–" });
  return { limit, used, pending, pct, usage };
}

export function ChatContextRing(props: ChatContextProps) {
  const button = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const { limit, pending, pct, usage } = contextUsage(props);
  // Show the ring only when the window occupancy is a real count inside the window.
  if (!limit || pending || pct == null || !Number.isFinite(pct)) return null;
  const label = pct + "%";
  const fill = pct == null ? 0 : Math.max(0, Math.min(100, pct));
  const tone = pending ? "text-dim" : (pct ?? 0) >= 95 ? "text-bad" : (pct ?? 0) >= 80 ? "text-warn" : "text-accent";
  return (
    <>
      <button ref={button} type="button" aria-haspopup="dialog" aria-expanded={open}
        aria-label={t("agents.chat.context.title") + " " + (pending ? t("agents.chat.context.tokensPending") : label)} title={pending ? t("agents.chat.context.tokensPending") : usage}
        onClick={() => setOpen((v) => !v)}
        className="flex h-7 w-20 shrink-0 items-center justify-center gap-1.5 rounded-full border border-line bg-card text-xs font-medium whitespace-nowrap text-ink tabular-nums hover:bg-fill-hover focus-visible:ring-2 focus-visible:ring-accent">
        <svg className={`size-3.5 shrink-0 -rotate-90 ${tone}`} viewBox="0 0 18 18" aria-hidden>
          <circle cx="9" cy="9" r="7" fill="none" stroke="currentColor" strokeWidth="2.4" className="opacity-20" />
          {!!fill && <circle cx="9" cy="9" r="7" fill="none" stroke="currentColor" strokeWidth="2.4"
            strokeLinecap="round" pathLength="100" strokeDasharray="100" strokeDashoffset={100 - fill}
            className="transition-all motion-reduce:transition-none" />}
        </svg>
        <span>{label}</span>
      </button>
      {open && (
        <Popover anchor={button.current} onClose={() => setOpen(false)} width={336}>
          <ChatContextPopoverBody {...props} onCompact={() => { setOpen(false); props.onCompact(); }} />
        </Popover>
      )}
    </>
  );
}

export function ChatContextPopoverBody(props: ChatContextProps) {
  const { native, autoCompactMode, autoCompactThreshold, canEditConfig, onChangeConfig, canCompact, compacting, onCompact } = props;
  const { limit, pending, usage } = contextUsage(props);
  const [draft, setDraft] = useState<number | null>(null);
  const saved = autoCompactMode === "off" ? 0 : limit && autoCompactThreshold
    ? Math.min(100, Math.round(100 * autoCompactThreshold / limit)) : CHAT_AUTO_COMPACT_TOKEN_RATIO * 100;
  const value = draft ?? saved;
  const threshold = draft == null && autoCompactThreshold ? autoCompactThreshold : Math.min(CHAT_AUTO_COMPACT_MAX_THRESHOLD, Math.max(CHAT_AUTO_COMPACT_MIN_THRESHOLD, Math.round(limit * value / 100)));
  const effectivePct = value && limit ? Math.round(100 * threshold / limit) : 0;
  const adjustable = native && limit >= CHAT_AUTO_COMPACT_MIN_THRESHOLD && canEditConfig && !!onChangeConfig;
  const setting = !native ? t("agents.chat.context.cliOnly") : !limit ? t("agents.chat.context.unknownLimit") :
    t("agents.chat.context.autoCompact") + " " + (value ? effectivePct + "% (" + threshold.toLocaleString() + " Token)" : t("agents.chat.context.off"));
  function save() {
    if (draft == null) return;
    setDraft(null);
    if (!adjustable || draft === saved) return;
    onChangeConfig?.({ autoCompactMode: !draft ? "off" : draft === 75 ? "auto" : "custom",
      autoCompactThreshold: !draft || draft === 75 ? null : threshold, autoCompactUnit: "tokens" });
  }
  const title = t("agents.chat.context.title");
  const compactLabel = t("agents.chat.context.compactNow");
  return (
    <div role="dialog" aria-label={title} className="min-w-0 p-3 text-xs whitespace-nowrap text-dim tabular-nums">
      <div className="flex h-8 min-w-0 items-center justify-between gap-2">
        <span className="min-w-0 truncate font-medium text-ink" title={title}>{title}</span>
        {native ? (
          <button type="button" data-context-compact-button="" disabled={!canCompact || compacting}
            className="flex h-8 shrink-0 items-center gap-1 rounded-lg bg-fill px-2 text-ink hover:bg-fill-hover focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50"
            title={compactLabel} onClick={onCompact}>
            {compacting ? <Loader2 size={16} className="animate-spin motion-reduce:animate-none" /> : <Minimize2 size={16} />}
            {compactLabel}
          </button>
        ) : null}
      </div>
      <div className="h-6 truncate leading-6" title={pending ? t("agents.chat.context.tokensPending") : usage}>{usage}</div>
      <div className="mt-2 h-6 truncate leading-6" title={setting}>{setting}</div>
      {native && limit > 0 && (
        <input type="range" min={0} max={100} step={1} value={value} disabled={!adjustable}
          aria-label={t("agents.chat.context.autoCompact")} aria-valuetext={setting}
          className="block h-8 w-full cursor-pointer accent-accent focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-default"
          onChange={(e) => setDraft(Number(e.target.value))} onPointerUp={save} onPointerCancel={() => setDraft(null)} onKeyUp={save} onBlur={save} />
      )}
    </div>
  );
}

/** Compact owner avatar for conversation list items; falls back to chat icon when owner metadata is absent. */
export function ChatOwnerAvatar({ chat, size = 18 }: { chat: Pick<AgentChatInfo, "ownerName" | "ownerAvatar">; size?: number }) {
  if (chat.ownerName) return <Avatar name={chat.ownerName} url={chat.ownerAvatar} size={size} />;
  return (
    <span className="inline-flex shrink-0 items-center justify-center text-dim" style={{ width: size, height: size }}>
      <MessageSquareText size={Math.max(12, size - 2)} aria-hidden />
    </span>
  );
}

/** Fixed-size loading indicator slot for conversation list rows and dropdown items (zero layout shift). */
export function ChatRunningIcon({ active, idleIcon }: { active: boolean; idleIcon?: boolean }) {
  return (
    <span
      className="inline-flex size-4 shrink-0 items-center justify-center"
      title={active ? t("agents.chat.status.processing") : undefined}
      data-chat-loading={active ? "true" : undefined}
    >
      {active ? (
        <Loader2 size={14} className="animate-spin text-accent motion-reduce:animate-none" aria-label={t("agents.chat.status.processing")} />
      ) : idleIcon ? (
        <MessageSquareText size={14} className="text-dim" aria-hidden />
      ) : null}
    </span>
  );
}

const briefText = (text: string, max = 36) => {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1).trimEnd()}…` : one;
};

type Read = {
  chat: AgentChatInfo;
  usageBy?: AgentUsage[];
  messages: AgentMessageInfo[];
  tasks: Record<string, AgentTaskInfo[]>;
  allTasks?: AgentTaskInfo[];
  outputs?: { href: string; label: string; pageId?: string }[];
  talks?: Record<string, AgentChatTalkInfo[]>;
  liveActivity?: AgentChatActivity | null;
  hasMore?: boolean;
  oldestSeq?: number | null;
  latestSeq?: number | null;
  nextBeforeSeq?: number | null;
  nextAfterSeq?: number | null;
  branches?: Record<string, AgentChatBranchInfo>;
};

/** Merges chat message pages deduplicated by id and ordered by ascending seq. */
export function mergeChatMessages(existing: readonly AgentMessageInfo[], incoming: readonly AgentMessageInfo[]): AgentMessageInfo[] {
  if (!existing.length) return [...incoming].sort((a, b) => a.seq - b.seq);
  if (!incoming.length) return [...existing].sort((a, b) => a.seq - b.seq);
  const byId = new Map<string, AgentMessageInfo>();
  for (const m of existing) byId.set(m.id, m);
  for (const m of incoming) byId.set(m.id, m);
  return [...byId.values()].sort((a, b) => a.seq - b.seq);
}

/**
 * Reconciles a cached chat page with the latest server window (and any intermediate pages fetched
 * when >30 new messages arrived at once). Messages within `[latest.oldestSeq, ∞)` are replaced
 * authoritatively by `latest.messages` so withdrawals, reorders, edits, answeredAt/readBy/activity
 * and linked task updates are reflected without full-history refetch.
 */
export function reconcileChatWindow(
  prev: {
    messages: AgentMessageInfo[];
    tasks: Record<string, AgentTaskInfo[]>;
    talks?: Record<string, AgentChatTalkInfo[]>;
    hasMore?: boolean;
    oldestSeq?: number | null;
    latestSeq?: number | null;
    nextBeforeSeq?: number | null;
  },
  latest: {
    messages: AgentMessageInfo[];
    tasks: Record<string, AgentTaskInfo[]>;
    talks?: Record<string, AgentChatTalkInfo[]>;
    hasMore?: boolean;
    oldestSeq?: number | null;
    latestSeq?: number | null;
    nextBeforeSeq?: number | null;
  },
  bridge: readonly AgentMessageInfo[] = [],
  bridgeTasks: Record<string, AgentTaskInfo[]> = {},
  bridgeTalks: Record<string, AgentChatTalkInfo[]> = {},
) {
  if (!latest.messages.length) {
    return {
      messages: [] as AgentMessageInfo[],
      tasks: {} as Record<string, AgentTaskInfo[]>,
      talks: {} as Record<string, AgentChatTalkInfo[]>,
      hasMore: false,
      oldestSeq: null as number | null,
      latestSeq: null as number | null,
      nextBeforeSeq: null as number | null,
    };
  }
  const cutoff = latest.oldestSeq ?? latest.messages[0]!.seq;
  const keptEarlier = prev.messages.filter((m) => m.seq < cutoff);
  const keptBridge = bridge.filter((m) => m.seq < cutoff);
  const messages = mergeChatMessages(mergeChatMessages(keptEarlier, keptBridge), latest.messages);
  const presentIds = new Set(messages.map((m) => m.id));
  const tasks: Record<string, AgentTaskInfo[]> = {};
  for (const [id, list] of Object.entries(prev.tasks)) {
    if (presentIds.has(id)) tasks[id] = list;
  }
  for (const [id, list] of Object.entries(bridgeTasks)) {
    if (presentIds.has(id)) tasks[id] = list;
  }
  for (const m of latest.messages) delete tasks[m.id];
  for (const [id, list] of Object.entries(latest.tasks)) {
    if (presentIds.has(id)) tasks[id] = list;
  }
  const talks: Record<string, AgentChatTalkInfo[]> = {};
  for (const [id, list] of Object.entries(prev.talks ?? {})) {
    if (presentIds.has(id)) talks[id] = list;
  }
  for (const [id, list] of Object.entries(bridgeTalks)) {
    if (presentIds.has(id)) talks[id] = list;
  }
  for (const m of latest.messages) delete talks[m.id];
  // Those of the turn still open are under the conversation's own id, which is none of a message.
  Object.assign(talks, latest.talks);
  const oldestSeq = messages[0]?.seq ?? latest.oldestSeq ?? null;
  const latestSeq = messages.at(-1)?.seq ?? latest.latestSeq ?? null;
  const hasMore = keptEarlier.length > 0 ? Boolean(prev.hasMore) : Boolean(latest.hasMore);
  const nextBeforeSeq = keptEarlier.length > 0 ? (prev.nextBeforeSeq ?? oldestSeq) : (latest.nextBeforeSeq ?? null);
  return { messages, tasks, talks, hasMore, oldestSeq, latestSeq, nextBeforeSeq };
}

/** Conversations in the current chat view: one project's, or all conversations in "All Tasks". */
export function chatsForView(chats: AgentChatInfo[], projectId: string | null, agentIds?: string[], wanted?: string | null): AgentChatInfo[] {
  // An agent's own page without a project lists its conversations of every project.
  if (agentIds) return chats.filter((c) => (!projectId || c.projectId === projectId) && (c.id === wanted || agentIds.includes(c.agentId ?? "")));
  return projectId ? chats.filter((c) => c.projectId === projectId) : chats;
}

/**
 * When a URL names a chat that belongs to another scope, the project to open it in.
 * `undefined` means stay; `null` means the unscoped chat list.
 */
export function chatScopeRedirect(
  chat: Pick<AgentChatInfo, "projectId"> | undefined,
  currentProjectId: string | null,
): string | null | undefined {
  if (!chat || currentProjectId === null) return undefined;
  const target = chat.projectId ?? null;
  return target === currentProjectId ? undefined : target;
}

/** The conversations about a project, or about all tasks, or those with one agent: which ones there are, and the one that is open. */
export function ChatView({ spaces, project, agentIds }: { spaces: AgentSpace[]; project: AgentProject | null; agentIds?: string[] }) {
  const [params, setParams] = usePaneSearchParams();
  const within = project ? spaces.filter((s) => s.spaceId === project.spaceId) : spaces;
  const lists = useQueries({
    queries: within.map((s) => ({
      queryKey: ["agents", s.spaceId, "chats"],
      queryFn: async () => (await api<{ chats: AgentChatInfo[] }>(spacePath(s.spaceId, "/chats"))).chats,
    })),
  });
  const wanted = params.get("chat");
  const failed = lists.find((q) => q.error && !q.data);
  const listed = !failed && lists.every((q) => q.data);
  // Opened by its address: one that is no longer in the lists is looked for among those put away.
  const away = listed && !!wanted && wanted !== NEW && !lists.some((q) => q.data!.some((c) => c.id === wanted));
  const archives = useQueries({
    queries: within.map((s) => ({
      queryKey: ["agents", s.spaceId, "archivedChats"],
      queryFn: async () => (await api<{ chats: AgentChatInfo[] }>(spacePath(s.spaceId, "/chats/archived"))).chats,
      enabled: away,
    })),
  });
  const listedChats = lists.flatMap((q) => q.data ?? []);
  const wantedListed = wanted && wanted !== NEW ? listedChats.find((c) => c.id === wanted) : undefined;
  const archivedFound = away ? archives.flatMap((q) => q.data ?? []).find((c) => c.id === wanted) : undefined;
  const found = wantedListed ?? archivedFound;
  // An agent's page keeps its own scope; a project that is not among those shown cannot be led to.
  const reachable = !agentIds && (!found?.projectId || spaces.some((s) => s.projects.some((p) => p.id === found.projectId)));
  const scopeRedirect = chatScopeRedirect(reachable ? found : undefined, project?.id ?? null);
  const archivedChat =
    archivedFound && (!project || archivedFound.projectId === project.id) ? archivedFound : undefined;
  const loading = !failed && (!listed || (away && !archivedFound && archives.some((q) => q.isFetching)) || scopeRedirect !== undefined);
  const chats = chatsForView(listedChats, project?.id ?? null, agentIds, wanted).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const chat = wanted === NEW ? undefined : (chats.find((c) => c.id === wanted) ?? archivedChat ?? (!project ? wantedListed : undefined) ?? (scopeRedirect !== undefined ? undefined : chats[0]));
  useEffect(() => {
    if (scopeRedirect === undefined) return;
    setParams(
      (p) => {
        const next = new URLSearchParams(p);
        if (scopeRedirect) next.set("project", scopeRedirect);
        else next.delete("project");
        if (wanted) next.set("chat", wanted);
        next.set("task", "chat");
        return next;
      },
      { replace: true },
    );
  }, [scopeRedirect, wanted, setParams]);
  const writable = within.filter((s) => s.canEdit);
  const [chosen, setChosen] = useState<string | null>(null);
  const open = (id: string, from?: { spaceId: string; projectId: string | null }) => {
    if (from) setChosen(from.spaceId);
    setParams((p) => openChatParams(p, id, from?.projectId));
  };
  const place =
    writable.find((s) => s.spaceId === chosen) ?? writable.find((s) => s.agents.some((a) => !agentIds || agentIds.includes(a.id))) ?? writable[0] ?? within[0]!;
  const space = within.find((s) => s.spaceId === chat?.spaceId) ?? place;
  if (failed) {
    return (
      <Empty
        icon={CircleAlert}
        title={t("agents.loadFailed")}
        text={failed.error?.message}
        action={<Button onClick={() => void failed.refetch()}>{t("connectors.retry")}</Button>}
      />
    );
  }
  return (
    <div className="@container h-full min-h-0 flex-1" data-chat-view>
      <Crossfade state={loading ? "loading" : "ready"}>
        <div className="flex h-full min-h-0">
          <AgentSpaceProvider value={space}>
            {loading ? (
              <SkeletonLines count={5} className="flex-1 p-6" />
            ) : (
              <Conversation
                key={chat?.id ?? `${NEW}-${project?.id ?? space.spaceId}`}
                chat={chat ?? null}
                projectId={chat ? chat.projectId : (project?.id ?? null)}
                agentIds={agentIds}
                onOpen={open}
                chats={chats}
                place={
                  !chat && !project && writable.length > 1 ? (
                    <Picker
                      pill
                      className="max-w-28 @xl:max-w-48"
                      label={t("agents.space")}
                      options={writable.map((s) => ({ value: s.spaceId, label: s.name }))}
                      value={space.spaceId}
                      onChange={([id]) => setChosen(id!)}
                    />
                  ) : null
                }
              />
            )}
          </AgentSpaceProvider>
        </div>
      </Crossfade>
    </div>
  );
}

/** Being sent, or not sent for some reason: still there when the conversation is left for a moment. */
const sendingOf = (draft: string) => `${draft}:sending`;
const NONE_SENT: OptimisticMessage[] = [];
const NO_TUNE = {
  decisionMode: "ask" as ChatDecisionMode,
  backupMode: "off" as ChatBackupMode,
  backupAgentId: null as string | null,
  backupModel: "",
  backupEffort: "",
  agentId: "",
  model: "",
  effort: "",
  autoCompactMode: "auto" as ChatAutoCompactMode,
  autoCompactThreshold: null as number | null,
  autoCompactUnit: "tokens" as ChatAutoCompactUnit,
};
export type ChatTune = typeof NO_TUNE;

/**
 * Target agent fields used to resolve an empty conversation model the same way the server does.
 */
export type ChatTuneAgent = Pick<AgentInfo, "model" | "tuning">;

/**
 * Reads CLI metadata and the identity model from either a target agent or a bare tuning object.
 * @param source Target agent, its tuning, or nothing when the conversation has no agent.
 */
function chatTuneSource(source?: ChatTuneAgent | Pick<AgentTuning, "models" | "defaults"> | null): {
  identityModel: string;
  tuning: Pick<AgentTuning, "models" | "defaults"> | null;
} {
  if (!source) return { identityModel: "", tuning: null };
  if ("models" in source) return { identityModel: "", tuning: source };
  return { identityModel: source.model ?? "", tuning: source.tuning ?? null };
}

/**
 * Resolves the model whose window the server would use: explicit chat model, else the target agent's identity model, else the CLI default.
 * @param chatModel Model stored on the conversation; empty means "use the agent's default".
 * @param identityModel Target agent's configured model.
 * @param tuning Target agent's CLI metadata, including `defaults.model`.
 */
export function chatEffectiveModel(
  chatModel: string | null | undefined,
  identityModel?: string | null,
  tuning?: Pick<AgentTuning, "defaults"> | null,
): string {
  return chatModel?.trim() || identityModel?.trim() || tuning?.defaults?.model?.trim() || "";
}

/**
 * Applies a composer tuning patch (agent/backup/model/effort/auto-compact) to a cached chat object without leaving stale backup or watermark state behind.
 * @param chat Cached conversation being patched.
 * @param part Fields the composer is changing.
 * @param agent Current target agent, or its tuning; an empty model falls back to the agent's identity/default model before resolving the window.
 */
export function applyChatTune(
  chat: AgentChatInfo,
  part: Partial<ChatTune>,
  agent?: ChatTuneAgent | Pick<AgentTuning, "models" | "defaults"> | null,
): AgentChatInfo {
  const { identityModel, tuning } = chatTuneSource(agent);
  const currentMode = normalizeChatBackupMode(chat);
  const nextMode: ChatBackupMode =
    part.backupMode === "auto"
      ? "auto"
      : part.backupMode === "off"
        ? "off"
        : part.backupAgentId === null
          ? "off"
          : part.backupAgentId
            ? "manual"
            : part.backupMode === "manual"
              ? chat.backupAgentId
                ? "manual"
                : "off"
              : currentMode;
  const nextBackupAgentId = nextMode === "manual" ? (part.backupAgentId ?? chat.backupAgentId ?? null) : null;
  const switched = nextMode === "manual" && nextBackupAgentId !== (chat.backupAgentId ?? null);
  const compactCfg = normalizeChatAutoCompactConfig({
    autoCompactMode: part.autoCompactMode ?? chat.autoCompactMode,
    autoCompactThreshold: part.autoCompactThreshold !== undefined ? part.autoCompactThreshold : chat.autoCompactThreshold,
    autoCompactUnit: part.autoCompactUnit ?? chat.autoCompactUnit,
  });
  const compactChanged =
    part.autoCompactMode !== undefined || part.autoCompactThreshold !== undefined || part.autoCompactUnit !== undefined;
  const modelChanged =
    (part.model !== undefined && part.model !== chat.model) ||
    (part.agentId !== undefined && part.agentId !== (chat.agentId ?? ""));
  const nextModel = part.model !== undefined ? part.model : chat.model;
  const nextLimit = modelChanged ? modelContextLimit(chatEffectiveModel(nextModel, identityModel, tuning), tuning) : (chat.contextLimit ?? null);
  const nextTokens = modelChanged ? null : (chat.contextTokens ?? null);
  const nextAutoCompact =
    (compactChanged || modelChanged) && chat.autoCompact
      ? evaluateChatAutoCompact({
          mode: compactCfg.autoCompactMode,
          customThreshold: compactCfg.autoCompactThreshold,
          customUnit: compactCfg.autoCompactUnit,
          chars: chat.autoCompact.chars,
          messageCount: chat.autoCompact.messageCount,
          contextTokens: nextTokens,
          contextLimit: nextLimit,
        })
      : chat.autoCompact;
  return {
    ...chat,
    ...part,
    ...compactCfg,
    ...(modelChanged ? { contextTokens: nextTokens, contextLimit: nextLimit } : {}),
    ...(nextAutoCompact ? { autoCompact: nextAutoCompact } : {}),
    backupMode: nextMode,
    backupAgentId: nextBackupAgentId,
    ...(nextMode !== "manual"
      ? { backupModel: "", backupEffort: "" }
      : switched
        ? {
            ...(part.backupModel === undefined ? { backupModel: "" } : {}),
            ...(part.backupEffort === undefined ? { backupEffort: "" } : {}),
          }
        : {}),
  };
}

/**
 * Resolves the composer ring's context window.
 * Reported occupancy keeps the stored CLI/server limit. While occupancy is pending, a stored value that only matches the static table yields to the current agent's trusted metadata.
 * @param storedLimit Limit currently cached on the conversation.
 * @param storedMatches Whether the cached model still matches the composer selection.
 * @param contextTokens Latest-turn occupancy; null means not reported yet.
 * @param catalogLimit Window resolved from the current agent's metadata and the static table.
 * @param staticLimit Window from the static model table alone, used to detect an optimistic fallback write.
 */
export function chatPreviewContextLimit(
  storedLimit: number | null | undefined,
  storedMatches: boolean,
  contextTokens: number | null | undefined,
  catalogLimit: number | null,
  staticLimit: number | null = null,
): number | null {
  const stored = storedMatches ? (storedLimit ?? null) : null;
  if (contextTokens != null) return stored ?? catalogLimit;
  if (stored != null && catalogLimit != null && stored !== catalogLimit && stored === staticLimit) return catalogLimit;
  return stored ?? catalogLimit;
}

function Conversation({
  chat,
  projectId,
  agentIds,
  chats,
  place,
  onOpen,
}: {
  chat: AgentChatInfo | null;
  projectId: string | null;
  agentIds?: string[];
  chats: AgentChatInfo[];
  /** Where a new one is held. */
  place: React.ReactNode;
  onOpen: (id: string, from?: { spaceId: string; projectId: string | null }) => void;
}) {
  const { spaceId, name: spaceName, agents, allAgents, projects, tasks: liveTasks, openTask, canEdit: mayEdit } = useAgentSpace();
  const mobileHeader = useMobileHeader();
  const [, setParams] = usePaneSearchParams();
  const [importOpen, setImportOpen] = useState(false);
  const [exportFeedback, setExportFeedback] = useState<ChatExportFeedback | null>(null);
  useEffect(() => {
    if (!exportFeedback || exportFeedback.kind === "error") return;
    const timer = window.setTimeout(() => setExportFeedback(null), 5000);
    return () => window.clearTimeout(timer);
  }, [exportFeedback]);
  // One put away is read only, until it is taken back.
  const canEdit = mayEdit && !chat?.archived && !chat?.readOnly;
  const draftName = `chat:${chat?.id ?? `${projectId ?? spaceId}:${agentIds?.join() ?? ""}`}`;
  const { body, setBody, files } = useDraft(spaceId, draftName);
  const bodyRef = useRef(body);
  bodyRef.current = body;
  const asr = useAsrStatus();
  const insertFinalVoiceText = useCallback(
    (text: string) => {
      if (!text) return;
      const prev = bodyRef.current;
      const el = box.current;
      const selStart = el && typeof el.selectionStart === "number" ? el.selectionStart : prev.length;
      const selEnd = el && typeof el.selectionEnd === "number" ? el.selectionEnd : selStart;
      const start = Math.max(0, Math.min(selStart, prev.length));
      const end = Math.max(start, Math.min(selEnd, prev.length));
      const next = `${prev.slice(0, start)}${text}${prev.slice(end)}`;
      const caret = start + text.length;
      bodyRef.current = next;
      setBody(() => next);
      requestAnimationFrame(() => {
        if (box.current && document.activeElement === box.current) {
          box.current.setSelectionRange(caret, caret);
        }
      });
    },
    [setBody],
  );
  const voice = useVoiceInput({
    onStart: () => {
      box.current?.focus();
    },
    onFinal: insertFinalVoiceText,
  });
  useVoicePushToTalk({
    id: `chat:${chat?.id ?? "new"}`,
    priority: 20,
    enabled: canEdit && asr.enabled,
    isFocused: () => document.activeElement === box.current,
    start: () => void voice.start(),
    stop: voice.stop,
  });
  // Mention-only datasets (pages, archived chats, skills, workspace tree) wait until the user opens `@` or the drawer.
  const mentionActive = canEdit && body.includes("@");
  const project = projects.find((p) => p.id === projectId);
  const workspacePages = useWorkspacePages(spaceId, Boolean(project?.pageIds.length) && mentionActive).data;
  const linkedPages = useMemo(() => projectPages(workspacePages ?? [], project?.pageIds ?? []), [workspacePages, project?.pageIds]);
  const spaceChats = useQuery({
    queryKey: ["agents", spaceId, "chats"],
    queryFn: async () => (await api<{ chats: AgentChatInfo[] }>(spacePath(spaceId, "/chats"))).chats,
    enabled: mayEdit,
    staleTime: 30_000,
  });
  const spaceArchivedChats = useQuery({
    queryKey: ["agents", spaceId, "archivedChats"],
    queryFn: async () => (await api<{ chats: AgentChatInfo[] }>(spacePath(spaceId, "/chats/archived"))).chats,
    enabled: !!projectId && mentionActive,
    staleTime: 30_000,
  });
  const mentionableChats = useMemo(
    () => projectChats(spaceChats.data ?? [], spaceArchivedChats.data ?? [], projectId, chat?.id),
    [spaceChats.data, spaceArchivedChats.data, projectId, chat?.id],
  );
  const installedSkills = useInstalledSkills(mentionActive).data?.skills ?? [];
  const referenceTargetChats = useMemo(
    () => (chat ? quoteTargetChats(spaceChats.data ?? [], chat.id, projectId) : []),
    [spaceChats.data, projectId, chat],
  );
  const qc = useQueryClient();
  const [quotes, setQuotes] = useKept<ChatQuote[]>(`${draftName}:quotes`, NO_QUOTES);
  const [begun, setBegun] = useKept(`${draftName}:tune`, NO_TUNE);
  useEffect(() => {
    if (chat) return;
    if (begun.agentId || begun.model || begun.effort) return;
    const recent = chats.find((c) => c.agentId);
    if (!recent) return;
    setBegun((now) =>
      now.agentId || now.model || now.effort
        ? now
        : { ...now, agentId: recent.agentId ?? "", model: recent.model ?? "", effort: recent.effort ?? "" },
    );
  }, [begun.agentId, begun.effort, begun.model, chat, chats, setBegun]);
  const [optimistic, setOptimistic] = useKept(sendingOf(draftName), NONE_SENT);
  const [memory, setMemory] = useState(false);
  const [tasksPref, setTasksPref] = useState<"open" | "closed" | null>(null);
  const root = useRef<HTMLElement>(null);
  const [filesOpen, setFilesOpen] = useState(false);
  const [fileTarget, setFileTarget] = useState<FileLinkTarget | null>(null);
  const openFilePreview = useCallback((target: FileLinkTarget) => {
    setFileTarget(target);
    setFilesOpen(true);
  }, []);
  const openFiles = useCallback(() => {
    setFileTarget(null);
    setFilesOpen(true);
  }, []);
  /** The message said over again, with its words while they are changed. */
  const [rewindTarget, setRewindTarget] = useState<AgentMessageInfo | null>(null);
  const [dismissedChoice, setDismissedChoice] = useState<string | null>(null);
  const rewindPrevDraft = useRef<{ text: string; quotes: ChatQuote[] } | null>(null);
  useEffect(() => {
    setRewindTarget(null);
    rewindPrevDraft.current = null;
  }, [chat?.id]);
  const act = useAgentAction<{ chat: AgentChatInfo }>(spaceId);
  const say = useAgentAction<{ message: AgentMessageInfo }>(spaceId);
  const branchAct = useMutation({
    mutationFn: async ({ chatId, branchId }: { chatId: string; branchId: string }) => {
      await api<{ ok: true; chat: AgentChatInfo }>(spacePath(spaceId, `/chats/${chatId}/branches/switch`), {
        method: "POST",
        body: { branchId },
      });
      return api<Read>(spacePath(spaceId, `/chats/${chatId}?limit=30`), { timeoutMs: LIVE_TIMEOUT_MS });
    },
    onSuccess: (fresh, { chatId }) => {
      const key = ["agents", spaceId, "chat", chatId] as const;
      setOlderPages(null);
      setRewindTarget(null);
      void qc.cancelQueries({ queryKey: key, exact: true });
      qc.setQueryData<Read>(key, fresh);
      void qc.invalidateQueries({ queryKey: ["agents", spaceId, "chats"], exact: true });
    },
  });
  const read = useQuery({
    queryKey: ["agents", spaceId, "chat", chat?.id],
    queryFn: async () => {
      const prev = qc.getQueryData<Read>(["agents", spaceId, "chat", chat!.id]);
      const answer = await api<Read>(spacePath(spaceId, `/chats/${chat!.id}?limit=30${prev ? haveAlready(prev) : ""}`), { timeoutMs: LIVE_TIMEOUT_MS });
      const latest = prev ? fillIn(prev, answer) : answer;
      if (!prev || prev.latestSeq == null) return latest;
      const bridge: AgentMessageInfo[] = [];
      const bridgeTasks: Record<string, AgentTaskInfo[]> = {};
      const bridgeTalks: Record<string, AgentChatTalkInfo[]> = {};
      if (latest.oldestSeq != null && latest.oldestSeq > prev.latestSeq) {
        let cursor = prev.latestSeq;
        for (let step = 0; step < 20; step++) {
          const page = await api<Read>(spacePath(spaceId, `/chats/${chat!.id}?limit=30&afterSeq=${cursor}`), { timeoutMs: LIVE_TIMEOUT_MS });
          if (!page.messages.length) break;
          bridge.push(...page.messages);
          Object.assign(bridgeTasks, page.tasks);
          Object.assign(bridgeTalks, page.talks ?? {});
          const pageLast = page.messages.at(-1)?.seq ?? cursor;
          if (!page.hasMore || pageLast <= cursor || pageLast >= latest.oldestSeq) break;
          cursor = pageLast;
        }
      }
      const reconciled = reconcileChatWindow(prev, latest, bridge, bridgeTasks, bridgeTalks);
      return { ...latest, ...reconciled };
    },
    enabled: !!chat,
    // News come by themselves; this makes up for a lost one, and for an old offline copy answered while the network was away.
    refetchOnWindowFocus: true,
    refetchInterval: (q) => {
      const data = q.state.data;
      if (!data) return false;
      if (data.chat.waiting || optimistic.some((opt) => opt.status === "sending")) return 1000;
      return 10_000;
    },
  });
  const chatStamp = chat
    ? `${chat.waiting ? "1" : "0"}:${chat.updatedAt}:${chat.title}:${chat.decisionMode ?? "ask"}:${chat.agentId ?? ""}:${chat.model}:${chat.contextTokens ?? ""}:${chat.contextLimit ?? ""}:${chat.autoCompactMode ?? ""}:${chat.autoCompactThreshold ?? ""}:${chat.autoCompactUnit ?? ""}:${chat.autoCompact?.chars ?? ""}:${chat.autoCompact?.messageCount ?? ""}`
    : "";
  const readStamp = read.data
    ? `${read.data.chat.waiting ? "1" : "0"}:${read.data.chat.updatedAt}:${read.data.chat.title}:${read.data.chat.decisionMode ?? "ask"}:${read.data.chat.agentId ?? ""}:${read.data.chat.model}:${read.data.chat.contextTokens ?? ""}:${read.data.chat.contextLimit ?? ""}:${read.data.chat.autoCompactMode ?? ""}:${read.data.chat.autoCompactThreshold ?? ""}:${read.data.chat.autoCompactUnit ?? ""}:${read.data.chat.autoCompact?.chars ?? ""}:${read.data.chat.autoCompact?.messageCount ?? ""}`
    : "";
  useEffect(() => {
    if (!chat?.id || !read.data || read.isFetching) return;
    if (chatStamp !== readStamp) {
      void qc.invalidateQueries({ queryKey: ["agents", spaceId, "chat", chat.id], exact: true });
    }
  }, [chat?.id, chatStamp, readStamp, read.data, read.isFetching, qc, spaceId]);
  const liveTaskById = useMemo(() => new Map(liveTasks.map((item) => [item.id, item])), [liveTasks]);
  const box = useRef<HTMLTextAreaElement>(null);

  const team = sortAgentsForPicker(
    agentsOf([{ agents }])
      // Those with a runner, which answers at any time.
      .filter((a) => !a.agent.parentAgentId && !a.agent.paused && a.agent.scope !== "conversation")
      .map((a) => a.agent),
  );
  const activeChat = read.data?.chat ?? chat;
  const set = activeChat ?? begun;
  const recentAgentId = chats.find((c) => c.agentId)?.agentId ?? null;
  const agent = resolveChatAgent(set.agentId, allAgents, team, !activeChat, agentIds, recentAgentId);
  const chatModel = modelOfferedBy(set.model, agent) ? set.model : agent?.model && modelOfferedBy(agent.model, agent) ? agent.model : "";
  const tuneInFlight = useRef(0);
  const tuneAct = useMutation({
    mutationFn: ({ chatId, part }: { chatId: string; part: Partial<ChatTune> }) =>
      api<{ chat: AgentChatInfo }>(spacePath(spaceId, `/chats/${chatId}`), { method: "PATCH", body: part }),
    onMutate: ({ chatId, part }) => {
      tuneInFlight.current += 1;
      const chatKey = ["agents", spaceId, "chat", chatId] as const;
      const listKey = ["agents", spaceId, "chats"] as const;
      void qc.cancelQueries({ queryKey: chatKey, exact: true });
      const prevChat = qc.getQueryData<Read>(chatKey);
      const prevList = qc.getQueryData<AgentChatInfo[]>(listKey);
      const tuneLimit = (row: AgentChatInfo) => {
        const targetId = part.agentId !== undefined ? part.agentId : row.agentId;
        return applyChatTune(row, part, allAgents.find((a) => a.id === targetId));
      };
      qc.setQueryData<Read>(chatKey, (now) => (now ? { ...now, chat: tuneLimit(now.chat) } : now));
      qc.setQueryData<AgentChatInfo[]>(listKey, (all) => all?.map((c) => (c.id === chatId ? tuneLimit(c) : c)));
      return { chatKey, listKey, prevChat, prevList };
    },
    onSuccess: ({ chat: updated }, { chatId }) => {
      if (tuneInFlight.current > 1) return;
      const chatKey = ["agents", spaceId, "chat", chatId] as const;
      const listKey = ["agents", spaceId, "chats"] as const;
      qc.setQueryData<Read>(chatKey, (now) => (now ? { ...now, chat: { ...now.chat, ...updated } } : now));
      qc.setQueryData<AgentChatInfo[]>(listKey, (all) => all?.map((c) => (c.id === chatId ? { ...c, ...updated } : c)));
      void qc.invalidateQueries({ queryKey: chatKey, exact: true });
    },
    onError: (_err, _vars, ctx) => {
      if (!ctx) return;
      if (tuneInFlight.current > 1) {
        void qc.invalidateQueries({ queryKey: ctx.chatKey, exact: true });
        return;
      }
      if (ctx.prevChat !== undefined) qc.setQueryData(ctx.chatKey, ctx.prevChat);
      if (ctx.prevList !== undefined) qc.setQueryData(ctx.listKey, ctx.prevList);
    },
    onSettled: () => {
      tuneInFlight.current = Math.max(0, tuneInFlight.current - 1);
    },
  });
  const tune = (part: Partial<ChatTune>) =>
    chat
      ? tuneAct.mutate({ chatId: chat.id, part })
      : setBegun((now) => {
          const currentMode = normalizeChatBackupMode(now);
          const nextMode: ChatBackupMode =
            part.backupMode === "auto"
              ? "auto"
              : part.backupMode === "off"
                ? "off"
                : part.backupAgentId === null
                  ? "off"
                  : part.backupAgentId
                    ? "manual"
                    : part.backupMode === "manual"
                      ? now.backupAgentId
                        ? "manual"
                        : "off"
                      : currentMode;
          const nextBackupAgentId = nextMode === "manual" ? (part.backupAgentId ?? now.backupAgentId ?? null) : null;
          const switched = nextMode === "manual" && nextBackupAgentId !== now.backupAgentId;
          const compactCfg = normalizeChatAutoCompactConfig({
            autoCompactMode: part.autoCompactMode ?? now.autoCompactMode,
            autoCompactThreshold: part.autoCompactThreshold !== undefined ? part.autoCompactThreshold : now.autoCompactThreshold,
            autoCompactUnit: part.autoCompactUnit ?? now.autoCompactUnit,
          });
          return {
            ...now,
            agentId: agent?.id ?? "",
            ...part,
            ...compactCfg,
            backupMode: nextMode,
            backupAgentId: nextBackupAgentId,
            ...(nextMode !== "manual"
              ? { backupModel: "", backupEffort: "" }
              : switched
                ? {
                    ...(part.backupModel === undefined ? { backupModel: "" } : {}),
                    ...(part.backupEffort === undefined ? { backupEffort: "" } : {}),
                  }
                : {}),
          };
        });

  const approval = useAgentAction(spaceId);
  const [olderPages, setOlderPages] = useState<{
    messages: AgentMessageInfo[];
    tasks: Record<string, AgentTaskInfo[]>;
    talks: Record<string, AgentChatTalkInfo[]>;
    nextBeforeSeq: number | null;
    hasMore: boolean;
  } | null>(null);
  const mergedTasks = useMemo(
    () => ({ ...(olderPages?.tasks ?? {}), ...(read.data?.tasks ?? {}) }),
    [olderPages?.tasks, read.data?.tasks],
  );
  const mergedTalks = useMemo(
    () => ({ ...(olderPages?.talks ?? {}), ...(read.data?.talks ?? {}) }),
    [olderPages?.talks, read.data?.talks],
  );
  const convTasks = useMemo(() => chatTaskList(mergedTasks, liveTasks, read.data?.allTasks), [mergedTasks, liveTasks, read.data?.allTasks]);
  const { open: unfinishedTasks } = splitChatTasks(convTasks);
  // Only open the full tasks sidebar when the user explicitly clicks it.
  const tasksOpen = tasksPref === "open";
  const showTasksDesktop = Boolean(chat && !memory && tasksOpen);
  const showTasksMobile = Boolean(chat && !memory && tasksOpen);
  const toggleTasksPanel = () => {
    const opening = !(showTasksDesktop || showTasksMobile);
    if (opening) setMemory(false);
    setTasksPref(opening ? "open" : "closed");
  };
  const [, setOlderFailed] = useState(false);
  const loadingOlderRef = useRef(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const pendingAnchorRef = useRef<{ prevHeight: number; prevTop: number } | null>(null);
  const programmaticScrollRef = useRef(false);
  const [nearBottom, setNearBottom] = useState(true);
  const atBottomRef = useRef(true);
  const lastTopRef = useRef(0);
  const updateBottomDistance = useCallback((distance: number) => {
    // Allow small subpixel/HiDPI slack so sitting at the bottom keeps following new replies,
    // while scrolling up to read history immediately pauses auto-scroll.
    atBottomRef.current = distance <= 32;
    setNearBottom(distance <= 48);
  }, []);
  const nextBeforeSeq = olderPages ? olderPages.nextBeforeSeq : (read.data?.nextBeforeSeq ?? null);
  const hasMoreOlder = olderPages ? olderPages.hasMore : Boolean(read.data?.hasMore && read.data?.nextBeforeSeq != null);

  const recallingIds = useRef(new Set<string>());
  const rawServerMessages = useMemo(() => {
    const cutoff = read.data?.oldestSeq ?? Infinity;
    const older = (olderPages?.messages ?? []).filter((m) => m.seq < cutoff);
    return mergeChatMessages(older, read.data?.messages ?? []);
  }, [olderPages?.messages, read.data?.messages, read.data?.oldestSeq]);
  const resolvedTasksByMsgId = useMemo(() => {
    const map = new Map<string, AgentTaskInfo[]>();
    for (const [id, list] of Object.entries(mergedTasks)) {
      map.set(id, list.length ? list.map((item) => liveTaskById.get(item.id) ?? item) : NO_TASKS);
    }
    return map;
  }, [mergedTasks, liveTaskById]);
  const serverMessages = useMemo(
    () =>
      inTurn(
        rawServerMessages.filter(
          (m) =>
            (m.kind !== "status_update" || isSwitchNotice(m)) &&
            !recallingIds.current.has(m.id) &&
            (!rewindTarget || m.seq < rewindTarget.seq),
        ),
      ),
    [rawServerMessages, rewindTarget],
  );
  const { messages, optimisticById } = useMemo(
    () => mergeOptimisticMessages(serverMessages, optimistic, spaceId, `chat:${chat?.id ?? NEW}`),
    [serverMessages, optimistic, spaceId, chat?.id],
  );
  const last = messages.at(-1);
  const lastTalk = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i]!;
      if (!isReceipt(m) && !isSwitchNotice(m)) return m;
    }
    return undefined;
  }, [messages]);
  const liveReplyToId = read.data?.liveActivity?.replyToId;
  const { now: answered, queued } = useMemo(() => turnOf(messages, liveReplyToId), [messages, liveReplyToId]);
  const queuedPeople = useMemo(() => queued.filter((m) => m.fromType === "human"), [queued]);
  const openTalks = (chat && mergedTalks[chat.id]) || NO_TALKS;
  const answeringAgent = (answered?.toAgentId ? allAgents.find((a) => a.id === answered.toAgentId) : undefined) ?? agent;
  // Only other conversations hold this one up, and only when as many run as the agent answers at once.
  const queuedBehind = Boolean(answered && answeringAgent && !answeringAgent.runningTaskIds.includes(answered.threadId)
    && answeringAgent.runningTaskIds.filter(isChatWork).length >= Math.max(1, answeringAgent.tasksAtOnce));
  const activeOtherChat = queuedBehind && (spaceChats.data ?? chats).find(
    (candidate) => candidate.id !== chat?.id && answeringAgent?.runningTaskIds.includes(`chat:${candidate.id}`),
  );
  const [observedWakeup, setObservedWakeup] = useState<{ waitingId: string; chat: AgentChatInfo; receiptId: string }>();
  const observed = observedWakeup && observedWakeup.waitingId === answered?.id ? observedWakeup : undefined;
  const otherChat = activeOtherChat || observed?.chat;
  const otherTurn = useQuery({
    queryKey: ["agents", spaceId, "queued-behind-chat", otherChat?.id],
    queryFn: async () => {
      const prev = qc.getQueryData<Read>(["agents", spaceId, "queued-behind-chat", otherChat!.id]);
      const answer = await api<Read>(spacePath(spaceId, `/chats/${otherChat!.id}?limit=30${prev ? haveAlready(prev) : ""}`));
      return prev ? fillIn(prev, answer) : answer;
    },
    enabled: Boolean(otherChat),
    refetchInterval: (query) => observed && query.state.data?.messages.some((message) => message.replyToId === observed.receiptId) ? false : 1000,
  });
  const otherReplyTo = otherTurn.data?.liveActivity?.replyToId
    ?? (activeOtherChat && otherTurn.data ? turnOf(otherTurn.data.messages).now?.id : undefined);
  useEffect(() => {
    if (!activeOtherChat || !answered?.id || !otherReplyTo?.startsWith(CHAT_WAKEUP_PREFIX)) return;
    setObservedWakeup({ waitingId: answered.id, chat: activeOtherChat, receiptId: otherReplyTo });
  }, [activeOtherChat, answered?.id, otherReplyTo]);
  const otherReceiptId = otherReplyTo?.startsWith(CHAT_WAKEUP_PREFIX) ? otherReplyTo : observed?.chat.id === otherChat?.id ? observed?.receiptId : undefined;
  const otherReceipt = otherTurn.data?.messages.find((message) => message.id === otherReceiptId);
  const otherReply = otherReceipt && otherTurn.data?.messages.find(
    (message) => message.fromType === "agent" && message.replyToId === otherReceipt.id,
  );
  const openOtherChat = (other: AgentChatInfo) => setParams((params) => {
    const next = new URLSearchParams(params);
    next.set("chat", other.id);
    next.delete("task");
    if (other.projectId) next.set("project", other.projectId);
    else next.delete("project");
    return next;
  });
  const firstQueuedSeq = queued.length ? Math.min(...queued.map((item) => item.seq)) : Infinity;
  const switchAfterAnswered = answered
    ? messages.filter((item) => isSwitchNotice(item) && item.seq > answered.seq && item.seq < firstQueuedSeq).at(-1)
    : undefined;
  const liveAnchorId = switchAfterAnswered?.id ?? answered?.id;
  const handingOver = Boolean(answered && switchAfterAnswered && answeringAgent && !liveReplyToId && !quotaOut(answeringAgent.quota));
  const states = useMemo(() => messageStates(messages, liveReplyToId), [messages, liveReplyToId]);
  const summaryIndex = useMemo(() => {
    const seq = read.data?.chat.summarizedSeq;
    return read.data?.chat.summary && seq != null ? messages.findIndex((x) => x.seq > seq) : -1;
  }, [messages, read.data?.chat.summary, read.data?.chat.summarizedSeq]);
  const messageMeta = useMemo(() => {
    const nextTalks = new Array<AgentMessageInfo | undefined>(messages.length);
    let nextTalk: AgentMessageInfo | undefined;
    for (let i = messages.length - 1; i >= 0; i--) {
      nextTalks[i] = nextTalk;
      if (!isReceipt(messages[i]!)) nextTalk = messages[i];
    }
    let prevTalk: AgentMessageInfo | undefined;
    return messages.map((m, i) => {
      const prev = prevTalk;
      const next = nextTalks[i];
      if (!isReceipt(m)) prevTalk = m;
      const forMessageId = isReceipt(m) ? m.id : m.fromType === "agent" ? (m.replyToId ?? prev?.id) : next?.fromType === "agent" ? "" : m.id;
      return { prevTalk: prev, forMessageId };
    });
  }, [messages]);
  const waiting = !!answered;
  useChatDoneSound(waiting, chat?.id);
  const pendingChoice = canEdit && !waiting ? pendingChoices(messages) : null;
  const showChoice = !!pendingChoice && dismissedChoice !== pendingChoice.message.id;
  const hasActiveTurn = chatSendModeVisible(answered, chat?.agentId, liveReplyToId, optimisticById.get(answered?.id ?? "")?.status === "failed");
  /** Remembered default send mode across sessions without interrupting with a modal. */
  const [mode, setMode] = useKept<"queue" | "interrupt">("nootion-chat-send-mode", "queue");
  const queueAct = useMutation({
    mutationFn: ({ path, method = "POST", body }: { path: string; method?: string; body?: unknown }) =>
      api<{ ok: true; message?: AgentMessageInfo }>(spacePath(spaceId, path), { method, body: body ?? {} }),
  });
  const [queueNotice, setQueueNotice] = useState<string | null>(null);
  const [recallLocked, setRecallLocked] = useState<ReadonlySet<string>>(() => new Set());
  /** Restore the taken message as processing at once, then reread in the background. */
  const noteQueueAlreadyProcessing = (chatId: string, message: AgentMessageInfo) => {
    const key = ["agents", spaceId, "chat", chatId] as const;
    setRecallLocked((prev) => {
      if (prev.has(message.id)) return prev;
      const next = new Set(prev);
      next.add(message.id);
      return next;
    });
    void qc.cancelQueries({ queryKey: key, exact: true });
    qc.setQueryData<Read>(key, (now) => markQueuedMessageProcessing(now, message));
    setQueueNotice(t("agents.chat.queue.alreadyProcessing"));
    queueAct.reset();
    void qc.invalidateQueries({ queryKey: key, exact: true });
  };
  /** Apply queue edits on the cached conversation at once, then confirm with the server. */
  const runQueueAction = (body: { action: "remove" | "reorder" | "promote"; messageId: string; direction?: "up" | "down" }) => {
    if (!chat || body.messageId.startsWith("opt-")) return;
    const key = ["agents", spaceId, "chat", chat.id] as const;
    const target = serverMessages.find((m) => m.id === body.messageId);
    if ((body.action === "remove" || body.action === "promote" || body.action === "reorder") && !queuedMessageStillWaiting(serverMessages, body.messageId, liveReplyToId)) {
      if (target) noteQueueAlreadyProcessing(chat.id, target);
      else {
        setQueueNotice(t("agents.chat.queue.alreadyProcessing"));
        void qc.invalidateQueries({ queryKey: key, exact: true });
      }
      return;
    }
    const before = qc.getQueryData<Read>(key);
    let undo: QueueUndo | null = null;
    if (body.action === "remove" && target) undo = { action: "remove", message: target, liveActivity: before?.liveActivity };
    if (body.action === "promote" && target) {
      const turn = turnOf(before?.messages ?? serverMessages, before?.liveActivity?.replyToId ?? liveReplyToId);
      undo = { action: "promote", message: target, interruptAfterSeq: turn.now?.seq ?? null, liveActivity: before?.liveActivity };
    }
    if (body.action === "reorder" && before) {
      const queued = turnOf(before.messages, before.liveActivity?.replyToId).queued.filter((m) => m.fromType === "human");
      const idx = queued.findIndex((m) => m.id === body.messageId);
      const swapIdx = body.direction === "up" ? idx - 1 : idx + 1;
      const queuedTarget = queued[idx];
      const other = queued[swapIdx];
      if (queuedTarget && other) undo = { action: "reorder", leftId: queuedTarget.id, rightId: other.id, leftSeq: queuedTarget.seq, rightSeq: other.seq };
    }
    void qc.cancelQueries({ queryKey: key, exact: true });
    qc.setQueryData<Read>(key, (now) => {
      if (!now) return now;
      if (body.action === "remove") {
        const next = now.messages.filter((m) => m.id !== body.messageId);
        return { ...now, messages: next, chat: { ...now.chat, waiting: unanswered(next).length > 0 } };
      }
      if (body.action === "promote") {
        const turn = turnOf(now.messages, now.liveActivity?.replyToId);
        return {
          ...now,
          liveActivity: null,
          messages: now.messages.map((m) => (m.id === body.messageId ? { ...m, interrupt: true, interruptAfterSeq: turn.now?.seq ?? null } : m)),
        };
      }
      if (body.action === "reorder") {
        const queued = turnOf(now.messages, now.liveActivity?.replyToId).queued.filter((m) => m.fromType === "human");
        const idx = queued.findIndex((m) => m.id === body.messageId);
        const swapIdx = body.direction === "up" ? idx - 1 : idx + 1;
        const queuedTarget = queued[idx];
        const other = queued[swapIdx];
        if (!queuedTarget || !other) return now;
        return {
          ...now,
          messages: now.messages.map((m) => (m.id === queuedTarget.id ? { ...m, seq: other.seq } : m.id === other.id ? { ...m, seq: queuedTarget.seq } : m)),
        };
      }
      return now;
    });
    queueAct.mutate(
      { path: `/chats/${chat.id}/queue`, method: "POST", body },
      {
        onSuccess: (res) => {
          if (body.action === "promote" && res.message) {
            qc.setQueryData<Read>(key, (now) => {
              if (!now) return now;
              const kept = now.messages.filter((m) => m.id !== body.messageId && m.id !== res.message!.id);
              return { ...now, messages: [...kept, res.message!], liveActivity: null };
            });
          }
          void qc.invalidateQueries({ queryKey: key, exact: true });
        },
        onError: (err) => {
          if (isQueueAlreadyProcessing(err) && target) {
            noteQueueAlreadyProcessing(chat.id, target);
            return;
          }
          if (undo) {
            const edit = undo;
            qc.setQueryData<Read>(key, (now) => undoQueueEdit(now, edit));
          }
          void qc.invalidateQueries({ queryKey: key, exact: true });
        },
      },
    );
  };
  const repositories = projectRepositories(project);
  const [draftRepository, setDraftRepository] = useKept(`${draftName}:repository`, "");
  const repository = chat
    ? chat.repository ?? project?.repository
    : repositories.includes(draftRepository) ? draftRepository : repositories[0];
  const scope: FileScope = { kind: "chat", id: chat?.id ?? NEW, projectId, repository };
  const ready =
    !!agent &&
    (!!body.trim() || quotes.length > 0 || files.ids.length > 0) &&
    !files.pending &&
    !act.isPending &&
    // The first message begins the conversation: the next one waits until there is one.
    (!!chat || !optimistic.some((opt) => opt.status === "sending"));

  useEffect(() => {
    const serverIds = new Set(serverMessages.map((m) => m.id));
    const recentHuman = serverMessages.filter((m) => m.fromType === "human");
    const isSettled = (opt: OptimisticMessage) =>
      Boolean((opt.realId && serverIds.has(opt.realId)) || (!opt.realId && matchesServerOptimistic(opt, recentHuman)));
    // Only when there is one to drop: the list is a new one each time, and would have all of this drawn over and over.
    if (!optimistic.some(isSettled)) return;
    setOptimistic((prev) => prev.filter((opt) => !isSettled(opt)));
  }, [serverMessages, optimistic, setOptimistic]);
  const chatFiles = useQuery({
    queryKey: ["agents", spaceId, "chat-files", chat?.id, "summary"],
    queryFn: () => api<WorkspaceChangesResponse>(spacePath(spaceId, `/chats/${chat!.id}/files?summary=1`)),
    enabled: Boolean(chat && read.data && !waiting && lastTalk?.fromType === "agent"),
    staleTime: 30_000,
    retry: false,
  });
  const tree = useWorkspaceTree(spaceId, scope, filesOpen || mentionActive);
  // What an answer changed in the files is there once it is.
  const wasWaiting = useRef(false);
  useEffect(() => {
    if (wasWaiting.current && !waiting) {
      void qc.invalidateQueries({ queryKey: ["agents", spaceId, "chat-files"] });
      void qc.invalidateQueries({ queryKey: ["agents", spaceId, "workspace-tree"] });
    }
    wasWaiting.current = waiting;
  }, [waiting, qc, spaceId]);
  const fill = (text: string) => setBody((now) => [now.trim(), text].filter(Boolean).join("\n"));
  const previewModel = chatEffectiveModel(chatModel, agent?.model, agent?.tuning);
  const catalogLimit = agent ? modelContextLimit(previewModel, agent.tuning) : null;
  const storedLimitMatches = !activeChat?.model || !chatModel || activeChat.model === chatModel || activeChat.model === set.model;
  const previewContextLimit = chatPreviewContextLimit(activeChat?.contextLimit, storedLimitMatches, activeChat?.contextTokens, catalogLimit, modelContextLimit(previewModel));
  const occupancy = activeChat?.contextTokens;
  const occupancyOverWindow = occupancy != null && previewContextLimit != null && occupancy > previewContextLimit;
  const compactWarn = !occupancyOverWindow && activeChat?.autoCompact?.nearThreshold ? activeChat.autoCompact : null;
  const triggerCompact = () => {
    if (!chat || waiting || say.isPending || agent?.kind !== "codex") return;
    say.mutate({ path: `/chats/${chat.id}/messages`, body: { body: CHAT_COMPACT } });
  };
  const hasRepoWorkspace = Boolean(project && (repository?.trim() || tree.data?.available));
  const slashCommands = buildChatSlashCommands({
    hasChat: Boolean(chat && agent?.kind === "codex"),
    hasRepoWorkspace,
    onNew: () => onOpen(NEW),
    onPlan: () => fill(t("agents.prompt.plan")),
    onReview: () => fill(t("agents.prompt.review")),
    onTest: () => fill(t("agents.prompt.test")),
    onCompact: triggerCompact,
  });
  const mentions = useMentions({
    spaceId,
    agents: team,
    tasks: liveTasks,
    pages: linkedPages,
    chats: mentionableChats,
    files: tree.data?.files ?? NO_FILES,
    skills: installedSkills,
    commands: slashCommands,
    body,
    setBody: (next) => setBody(() => next),
    box,
    above: true,
  });

  const submitOptimistic = (opt: OptimisticMessage, sendInterrupt: boolean) => {
    void (async () => {
      let id = chat?.id;
      const settle = (part: Partial<OptimisticMessage>) =>
        keep(sendingOf(id ? `chat:${id}` : draftName), NONE_SENT, (all) => all.map((x) => (x.tempId === opt.tempId ? { ...x, ...part } : x)));
      try {
        if (!id) {
          const { chat: made } = await api<{ chat: AgentChatInfo }>(spacePath(spaceId, "/chats"), {
            method: "POST",
            body: {
              projectId,
              repository,
              decisionMode: begun.decisionMode,
              agentId: agent!.id,
              backupMode: normalizeChatBackupMode(begun),
              backupAgentId: begun.backupAgentId,
              backupModel: begun.backupModel,
              backupEffort: begun.backupEffort,
              model: modelOfferedBy(begun.model, agent) ? begun.model : chatModel,
              effort: begun.effort,
              ...normalizeChatAutoCompactConfig(begun),
            },
          });
          id = made.id;
          setBegun((now) => ({ ...now, decisionMode: "ask" }));
          if (normalizeChatBackupMode(begun) !== "off" || begun.backupAgentId || begun.backupModel || begun.backupEffort) {
            setBegun((now) => ({ ...now, backupMode: "off", backupAgentId: null, backupModel: "", backupEffort: "" }));
          }
          // Opened at once with what is being said in it, without asking for anything first.
          keep(sendingOf(`chat:${id}`), NONE_SENT, () => takeKept(sendingOf(draftName), NONE_SENT));
          qc.setQueryData<AgentChatInfo[]>(["agents", spaceId, "chats"], (all) => [made, ...(all ?? []).filter((c) => c.id !== made.id)]);
          qc.setQueryData<Read>(["agents", spaceId, "chat", id], (now) => now ?? { chat: made, messages: [], tasks: {} });
          onOpen(id);
        }
        const res = await api<{ message: AgentMessageInfo }>(spacePath(spaceId, `/chats/${id}/messages`), {
          method: "POST",
          body: {
            body: opt.body,
            fileIds: opt.files.map((f) => f.id),
            idempotencyKey: opt.tempId,
            ...(opt.replaceId ? { replaceId: opt.replaceId } : {}),
            ...(sendInterrupt ? { mode: "interrupt" } : { mode: "queue" }),
          },
          // Sent again under the same key, it is the same message.
          timeoutMs: LIVE_TIMEOUT_MS,
        });
        // An answer asked for before this was sent doesn't have it, and would take it off the screen again.
        const key = ["agents", spaceId, "chat", id];
        await qc.cancelQueries({ queryKey: key, exact: true });
        qc.setQueryData<Read>(key, (now) => {
          if (!now) return now;
          const base = opt.replaceFromSeq != null ? now.messages.filter((m) => m.seq < opt.replaceFromSeq!) : now.messages;
          const exists = base.some((m) => m.id === res.message.id);
          const nextMessages = exists ? base.map((m) => (m.id === res.message.id ? res.message : m)) : [...base, res.message];
          return { ...now, messages: nextMessages, liveActivity: sendInterrupt || opt.replaceId ? null : now.liveActivity, chat: { ...now.chat, waiting: true, updatedAt: res.message.createdAt } };
        });
        // Left on screen as it was sent until the conversation has it, also where that isn't loaded yet.
        settle({ realId: res.message.id });
        void qc.invalidateQueries({ queryKey: key, exact: true });
      } catch (err) {
        if (id) {
          try {
            // Reconcile before marking failed: a dropped/timed-out response may still have persisted on the server.
            const latest = await api<Read>(spacePath(spaceId, `/chats/${id}?limit=30`), { timeoutMs: LIVE_TIMEOUT_MS });
            qc.setQueryData<Read>(["agents", spaceId, "chat", id], (now) =>
              now ? { ...latest, ...reconcileChatWindow(now, latest) } : latest,
            );
            const recentHuman = latest.messages.filter((m) => m.fromType === "human");
            if (matchesServerOptimistic(opt, recentHuman)) {
              keep(sendingOf(`chat:${id}`), NONE_SENT, (all) => all.filter((x) => x.tempId !== opt.tempId));
              return;
            }
          } catch {
            // Still unreachable: fall through to mark failed.
          }
        }
        settle({ status: "failed", error: err instanceof Error ? err.message : String(err) });
      }
    })();
  };

  const send = () => {
    if (!ready) return;
    const text = composeMessageBody(quotes, body);
    const sentFiles = files.items.flatMap((x) => (x.file ? [x.file] : []));
    const sendMode = hasActiveTurn ? mode : "queue";
    const rewinding = rewindTarget;
    const opt: OptimisticMessage = {
      tempId: `opt-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      body: text,
      files: sentFiles,
      mode: sendMode,
      createdAt: new Date().toISOString(),
      status: "sending",
      ...(rewinding ? { replaceId: rewinding.id, replaceFromSeq: rewinding.seq } : {}),
    };
    setRewindTarget(null);
    setBody(() => "");
    setQuotes(() => NO_QUOTES);
    files.clear();
    unlockChatDoneSound();
    updateBottomDistance(0);
    setOptimistic((prev) => [...prev, opt]);
    submitOptimistic(opt, hasActiveTurn && sendMode === "interrupt");
  };
  /** Sends the card answers as the next chat message, so the agent can go on. */
  const sendChoice = (text: string) => {
    if (!text.trim() || !chat) return;
    const opt: OptimisticMessage = {
      tempId: `opt-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      body: text,
      files: [],
      mode: "queue",
      createdAt: new Date().toISOString(),
      status: "sending",
    };
    updateBottomDistance(0);
    setOptimistic((prev) => [...prev, opt]);
    submitOptimistic(opt, false);
  };

  const retryOptimistic = (opt: OptimisticMessage) => {
    setOptimistic((prev) => prev.map((x) => (x.tempId === opt.tempId ? { ...x, status: "sending", error: undefined } : x)));
    submitOptimistic(opt, waiting && opt.mode === "interrupt");
  };

  const refillOptimistic = (opt: OptimisticMessage) => {
    setOptimistic((prev) => prev.filter((x) => x.tempId !== opt.tempId));
    const restored = parseComposedQuotes(opt.body);
    if (restored.quotes.length) setQuotes((prev) => [...prev, ...restored.quotes]);
    refillDraft(draftName, restored.body, opt.files);
    requestAnimationFrame(() => box.current?.focus());
  };
  const recall = async (m: AgentMessageInfo, active = false) => {
    if (!chat || recallingIds.current.has(m.id) || m.id.startsWith("opt-")) return;
    if (!active && !queuedMessageStillWaiting(serverMessages, m.id, liveReplyToId)) {
      noteQueueAlreadyProcessing(chat.id, m);
      return;
    }
    recallingIds.current.add(m.id);
    const key = ["agents", spaceId, "chat", chat.id] as const;
    const before = qc.getQueryData<Read>(key);
    void qc.cancelQueries({ queryKey: key, exact: true });
    const remove = (now?: Read) => {
      if (!now) return now;
      const messages = now.messages.filter((x) => x.id !== m.id);
      const liveActivity = now.liveActivity?.replyToId === m.id || (active && !now.liveActivity?.replyToId) ? null : now.liveActivity;
      return { ...now, messages, liveActivity, chat: { ...now.chat, waiting: unanswered(messages).length > 0 } };
    };
    qc.setQueryData<Read>(key, remove);
    const restored = parseComposedQuotes(m.body);
    if (active) {
      if (restored.quotes.length) setQuotes((prev) => [...prev, ...restored.quotes]);
      refillDraft(draftName, restored.body, m.files);
      requestAnimationFrame(() => box.current?.focus());
    }
    try {
      await queueAct.mutateAsync({ path: `/chats/${chat.id}/${active ? "recall" : "queue"}`, body: active ? { messageId: m.id } : { action: "remove", messageId: m.id } });
      await qc.cancelQueries({ queryKey: key, exact: true });
      qc.setQueryData<Read>(key, remove);
      if (!active) {
        if (restored.quotes.length) setQuotes((prev) => [...prev, ...restored.quotes]);
        refillDraft(draftName, restored.body, m.files);
        requestAnimationFrame(() => box.current?.focus());
      }
    } catch (err) {
      if (!active && isQueueAlreadyProcessing(err)) {
        noteQueueAlreadyProcessing(chat.id, m);
      } else {
        qc.setQueryData<Read>(key, (now) => undoQueueEdit(now, { action: "remove", message: m, liveActivity: before?.liveActivity }));
        void qc.invalidateQueries({ queryKey: key, exact: true });
      }
    } finally {
      recallingIds.current.delete(m.id);
    }
  };
  const rewindMessage = (m: AgentMessageInfo) => {
    if (!chat || m.id.startsWith("opt-")) return;
    if (!rewindTarget) {
      rewindPrevDraft.current = { text: box.current?.value ?? "", quotes };
    }
    setRewindTarget(m);
    const restored = parseComposedQuotes(m.body);
    setQuotes(() => restored.quotes);
    files.clear();
    updateDraftText(draftName, () => "");
    refillDraft(draftName, restored.body, m.files);
    requestAnimationFrame(() => {
      const el = box.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    });
  };
  const cancelRewind = () => {
    setRewindTarget(null);
    const prev = rewindPrevDraft.current;
    rewindPrevDraft.current = null;
    if (prev) {
      setQuotes(() => prev.quotes);
      files.clear();
      updateDraftText(draftName, () => prev.text);
    }
  };
  const switchBranch = (branchId: string) => {
    if (!chat || branchAct.isPending) return;
    branchAct.mutate({ chatId: chat.id, branchId });
  };

  const shown = !!read.data;
  const paneShown = useShown();
  const scroller = useRef<HTMLDivElement>(null);

  // Resize independently of the next swipe. The browser may already have
  // clamped scrollTop to the new bottom when the header disappeared.
  const { reportScroll } = mobileHeader;
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el || !paneShown || typeof ResizeObserver === "undefined") return;
    let height = el.clientHeight;
    const observer = new ResizeObserver(() => {
      const previous = height;
      height = el.clientHeight;
      if (height && !previous) {
        // Shown again after a panel covered it: the browser has forgotten where it was.
        programmaticScrollRef.current = true;
        el.scrollTop = atBottomRef.current ? el.scrollHeight : lastTopRef.current;
        requestAnimationFrame(() => {
          programmaticScrollRef.current = false;
        });
        return;
      }
      if (!height || !previous || previous === height || window.innerWidth >= 768) return;
      const top = chatScrollPosition(el, previous, atBottomRef.current);
      if (Math.abs(top - el.scrollTop) > 1) {
        programmaticScrollRef.current = true;
        el.scrollTop = top;
        requestAnimationFrame(() => {
          programmaticScrollRef.current = false;
        });
      }
      reportScroll(top, { programmatic: true, clientHeight: height, scrollHeight: el.scrollHeight });
      updateBottomDistance(el.scrollHeight - height - top);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [paneShown, reportScroll, updateBottomDistance]);
  const [selection, setSelection] = useState<{ text: string; sender: string; top: number; left: number } | null>(null);
  const [annotating, setAnnotating] = useState<{ text: string; sender: string; top: number; left: number } | null>(null);
  const [note, setNote] = useState("");
  const [prependVersion, setPrependVersion] = useState(0);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el || !pendingAnchorRef.current) return;
    const { prevHeight, prevTop } = pendingAnchorRef.current;
    pendingAnchorRef.current = null;
    programmaticScrollRef.current = true;
    el.scrollTop = prevTop + (el.scrollHeight - prevHeight);
    requestAnimationFrame(() => {
      programmaticScrollRef.current = false;
    });
  }, [prependVersion]);

  useLayoutEffect(() => {
    atBottomRef.current = true;
    setNearBottom(true);
  }, [chat?.id]);

  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el || !paneShown || !atBottomRef.current) return;
    let cancelled = false;
    let raf2 = 0;
    const pinBottom = () => {
      if (cancelled || !atBottomRef.current) return;
      programmaticScrollRef.current = true;
      el.scrollTop = el.scrollHeight;
    };
    pinBottom();
    const raf1 = requestAnimationFrame(() => {
      pinBottom();
      raf2 = requestAnimationFrame(() => {
        if (!cancelled && atBottomRef.current) el.scrollTop = el.scrollHeight;
        programmaticScrollRef.current = false;
      });
    });
    return () => {
      cancelled = true;
      cancelAnimationFrame(raf1);
      if (raf2) cancelAnimationFrame(raf2);
      programmaticScrollRef.current = false;
    };
  }, [chat?.id, last?.id, last?.body.length, messages.length, waiting, shown, paneShown, read.data?.liveActivity, optimistic.length]);

  const loadOlder = useCallback(async () => {
    if (!chat || !hasMoreOlder || nextBeforeSeq == null || loadingOlderRef.current) return;
    loadingOlderRef.current = true;
    setOlderFailed(false);
    setLoadingOlder(true);
    try {
      const res = await api<Read>(spacePath(spaceId, `/chats/${chat.id}?limit=30&beforeSeq=${nextBeforeSeq}`));
      // Capture scroll anchor right before committing prepended messages so scrolling or new messages during the request never distort it.
      const el = scroller.current;
      if (el && res.messages.length > 0) {
        pendingAnchorRef.current = { prevHeight: el.scrollHeight, prevTop: el.scrollTop };
      }
      setOlderPages((prev) => ({
        messages: mergeChatMessages(res.messages, prev?.messages ?? []),
        tasks: { ...(prev?.tasks ?? {}), ...res.tasks },
        talks: { ...(prev?.talks ?? {}), ...(res.talks ?? {}) },
        nextBeforeSeq: res.nextBeforeSeq ?? null,
        hasMore: Boolean(res.hasMore && res.nextBeforeSeq != null),
      }));
      if (res.messages.length > 0) setPrependVersion((v) => v + 1);
    } catch {
      setOlderFailed(true);
      pendingAnchorRef.current = null;
    } finally {
      loadingOlderRef.current = false;
      setLoadingOlder(false);
    }
  }, [chat, hasMoreOlder, nextBeforeSeq, spaceId]);
  const outputs = useMemo(() => read.data?.outputs ?? chatOutputs(rawServerMessages, convTasks, chat?.id), [read.data?.outputs, rawServerMessages, convTasks, chat?.id]);

  useEffect(() => {
    const el = scroller.current;
    if (!el || !paneShown || !shown || !hasMoreOlder || loadingOlderRef.current) return;
    if (el.scrollHeight <= el.clientHeight + 24) {
      void loadOlder();
    }
  }, [paneShown, shown, hasMoreOlder, messages.length, loadOlder]);

  useEffect(() => {
    if (!canEdit || !paneShown) return;
    const syncSelection = () => {
      if (annotating) return;
      setSelection(selectedInMessage(scroller.current));
    };
    const syncSoon = () => requestAnimationFrame(syncSelection);
    document.addEventListener("selectionchange", syncSelection);
    document.addEventListener("mouseup", syncSoon);
    document.addEventListener("keyup", syncSoon);
    document.addEventListener("touchend", syncSoon);
    return () => {
      document.removeEventListener("selectionchange", syncSelection);
      document.removeEventListener("mouseup", syncSoon);
      document.removeEventListener("keyup", syncSoon);
      document.removeEventListener("touchend", syncSoon);
    };
  }, [canEdit, paneShown, annotating]);

  const addQuote = (entry: Omit<ChatQuote, "id">) => {
    const clean = entry.text.trim();
    if (!clean && !entry.raw?.trim()) return;
    setQuotes((prev) => [
      ...prev,
      {
        id: `q-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        sender: entry.sender,
        text: clean || entry.raw!.trim(),
        ...(entry.note?.trim() ? { note: entry.note.trim() } : {}),
        ...(entry.raw ? { raw: entry.raw } : {}),
      },
    ]);
  };
  const updateQuoteNote = (id: string, nextNote: string) =>
    setQuotes((prev) => prev.map((q) => (q.id === id ? { ...q, note: nextNote } : q)));
  const removeQuote = (id: string) => setQuotes((prev) => prev.filter((q) => q.id !== id));

  const quoteMessage = (sender: string, text: string, comment?: string) => {
    const clean = text.trim();
    if (!clean) return;
    addQuote({ sender, text: clean, ...(comment?.trim() ? { note: comment.trim() } : {}) });
    window.getSelection()?.removeAllRanges();
    setSelection(null);
    setAnnotating(null);
    setNote("");
    requestAnimationFrame(() => {
      const el = box.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    });
  };

  const referenceMessageToChat = (messageId: string, targetChatId: string) => {
    if (!activeChat) return;
    const { openChatId } = handoffQuoteFromHere({
      messages,
      messageId,
      targetChatId,
      chat: activeChat,
      spaceId,
      projectId,
      agentIds,
    });
    onOpen(openChatId, { spaceId, projectId });
  };

  const handlersRef = useRef({ rewindMessage, switchBranch, quoteMessage, recall, retryOptimistic, refillOptimistic, referenceMessageToChat });
  handlersRef.current = { rewindMessage, switchBranch, quoteMessage, recall, retryOptimistic, refillOptimistic, referenceMessageToChat };
  const handleQuoteStable = useCallback((sender: string, text: string) => handlersRef.current.quoteMessage(sender, text), []);
  const handleRewindStable = useCallback((m: AgentMessageInfo) => handlersRef.current.rewindMessage(m), []);
  const handleSwitchBranchStable = useCallback((branchId: string) => handlersRef.current.switchBranch(branchId), []);
  const handleRecallStable = useCallback((m: AgentMessageInfo) => void handlersRef.current.recall(m, true), []);
  const handleRetryOptStable = useCallback((opt: OptimisticMessage) => handlersRef.current.retryOptimistic(opt), []);
  const handleRefillOptStable = useCallback((opt: OptimisticMessage) => handlersRef.current.refillOptimistic(opt), []);
  const handleReferenceStable = useCallback(
    (messageId: string, targetChatId: string) => handlersRef.current.referenceMessageToChat(messageId, targetChatId),
    [],
  );

  const centeredEmpty = !chat && !messages.length;

  return (
    <FilePreviewProvider onOpenFile={openFilePreview}>
      <section ref={root} className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-card" data-conversation={chat?.id ?? NEW}>
        <div className={`${HEAD} ${mobileHeader.compact ? "max-md:hidden" : ""}`}>
          <div className="min-w-0 flex-1 @3xl:hidden" data-chat-switcher="">
            <Picker
              bare
              arrow
              className="mx-0 max-w-full"
              label={t("agents.chat.list")}
              options={[
                { value: NEW, label: t("agents.chat.new"), icon: <Plus size={16} className="shrink-0" /> },
                ...chats.map((c) => ({
                  value: c.id,
                  label: c.title || t("agents.chat.new"),
                  icon: <ChatOwnerAvatar chat={c} size={18} />,
                  extra: isChatActive(c) ? <ChatRunningIcon active /> : undefined,
                })),
              ]}
              value={chat?.id ?? NEW}
              onChange={([id]) => onOpen(id!)}
            />
          </div>
          {chat ? (
            <input
              key={chat.title}
              readOnly={!canEdit}
              defaultValue={chat.title}
              maxLength={120}
              aria-label={t("agents.chat.name")}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return;
                if (e.key === "Escape") e.currentTarget.value = chat.title;
                if (e.key === "Enter" || e.key === "Escape") e.currentTarget.blur();
              }}
              onBlur={(e) => {
                const title = e.target.value.trim();
                if (title && title !== chat.title) act.mutate({ path: `/chats/${chat.id}`, method: "PATCH", body: { title } });
              }}
              className="h-8 min-w-0 flex-1 truncate rounded-lg bg-transparent px-2 text-sm font-semibold outline-none hover:bg-fill focus:bg-fill focus:ring-2 focus:ring-accent @max-3xl:hidden"
              data-chat-title
            />
          ) : (
            <h2 className="min-w-0 flex-1 truncate px-2 text-sm font-semibold @max-3xl:hidden">{t("agents.chat.new")}</h2>
          )}
          {place}
          {!chat && repositories.length > 1 && (
            <Picker
              label={t("agents.project.repository")}
              className="min-w-0 max-w-40"
              options={repositories.map((value) => ({ value, label: value }))}
              value={repository ?? ""}
              onChange={([value]) => setDraftRepository(() => value ?? "")}
            />
          )}
          {chat?.readOnly && (
            <Button small variant="plain" title={t("agents.chat.sharedHistory")} disabled={!read.data} onClick={() => {
              const excerpt = read.data?.messages.map(m => m.body).filter(Boolean).join("\n").slice(-4000);
              if (excerpt) refillDraft(`chat:${projectId ?? spaceId}:${agentIds?.join() ?? ""}`, excerpt, []);
              onOpen(NEW, { spaceId, projectId });
            }}>
              <SquarePen size={16} />{t("agents.chat.fork")}
            </Button>
          )}
          {chat && !chat.readOnly && <UsagePill list={read.data && (read.data.usageBy ?? [])} />}
          {chat && (
            <button
              type="button"
              aria-label={showTasksDesktop || showTasksMobile ? t("agents.chat.tasksCollapse") : t("agents.chat.tasksExpand")}
              title={t("agents.chat.tasksPanel")}
              aria-pressed={showTasksDesktop || showTasksMobile}
              onClick={toggleTasksPanel}
              className={`inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg px-2 text-xs transition-colors outline-none hover:bg-fill hover:text-ink focus-visible:ring-2 focus-visible:ring-accent ${showTasksDesktop || showTasksMobile ? "bg-fill font-medium text-ink" : "text-dim"}`}
              data-open-chat-tasks=""
            >
              <ListTodo size={16} aria-hidden />
              {convTasks.length > 0 && <span className="tabular-nums">{convTasks.length}</span>}
            </button>
          )}
          {!chat?.readOnly && (chat || hasRepoWorkspace) && (
            <IconButton
              label={t("agents.files.workspace")}
              aria-pressed={filesOpen}
              onClick={openFiles}
              className={`size-8 rounded-lg ${filesOpen ? "bg-fill text-ink" : ""}`}
              data-chat-files=""
            >
              <FolderTree size={16} aria-hidden />
            </IconButton>
          )}
          <IconButton
            label={t("agents.memory")}
            aria-pressed={memory}
            onClick={() => {
              if (!memory) setTasksPref(() => "closed");
              setMemory(!memory);
            }}
            className={`size-8 rounded-lg ${memory ? "bg-fill text-ink" : ""}`}
            data-chat-memory=""
          >
            <Brain size={16} aria-hidden />
          </IconButton>
          <ChatMoreMenu
            spaceId={spaceId}
            chat={chat}
            mayEdit={mayEdit}
            spaceName={spaceName}
            projectName={project?.name}
            onArchive={
              chat && mayEdit && !chat.archived
                ? async () => {
                    if (await ask(t("agents.chat.confirmArchive", { title: chat.title || t("agents.chat.new") })))
                      act.mutate({ path: `/chats/${chat.id}`, method: "PATCH", body: { archived: true } });
                  }
                : undefined
            }
            onOpenImport={() => setImportOpen(true)}
            onExportFeedback={setExportFeedback}
          />
        </div>
        {chat?.readOnly && (
          <div className="flex h-9 min-w-0 shrink-0 items-center gap-2 border-b border-line px-3 text-xs text-dim">
            <span className="shrink-0">{t("tokens.readOnly")}</span>
            <span className="truncate" title={t("agents.chat.sharedHistory")}>{t("agents.chat.sharedHistory")}</span>
          </div>
        )}
        {chat?.archived && (
          <div className="flex min-h-12 shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-line bg-canvas px-3 py-1.5 text-sm text-dim @3xl:h-12 @3xl:flex-nowrap @3xl:px-5 @3xl:py-0" data-chat-archived="">
            <Archive size={16} className="shrink-0" aria-hidden />
            <span className="shrink-0">{t("agents.project.archived")}</span>
            <span className="min-w-0 flex-1 truncate text-bad" role="alert" title={act.error?.message}>
              {act.error?.message}
            </span>
            {mayEdit && (
              <>
                <Button
                  small
                  variant="plain"
                  disabled={act.isPending}
                  onClick={() => act.mutate({ path: `/chats/${chat.id}`, method: "PATCH", body: { archived: false } })}
                  data-chat-unarchive=""
                >
                  {t("agents.project.unarchive")}
                </Button>
                {!chat.readOnly && (
                  <Button
                    small
                    variant="plain"
                    disabled={act.isPending}
                    onClick={async () => {
                      if (await ask(t("agents.chat.confirmDelete", { title: chat.title || t("agents.chat.new") })))
                        act.mutate({ path: `/chats/${chat.id}`, method: "DELETE" });
                    }}
                    data-chat-delete=""
                  >
                    {t("common.delete")}
                  </Button>
                )}
              </>
            )}
          </div>
        )}
        {memory && (
          <div className="min-h-0 flex-1 @5xl:hidden">
            <MemoryPanel projectId={projectId} onClose={() => setMemory(false)} />
          </div>
        )}
        {showTasksMobile && (
          <div className="min-h-0 flex-1 @5xl:hidden">
            <ChatTasksPanel tasks={convTasks} onClose={() => setTasksPref("closed")} />
          </div>
        )}
        <div className={`relative flex min-h-0 flex-1 flex-col ${memory || showTasksMobile ? "@max-5xl:hidden" : ""}`}>
          <ChatExportNotice feedback={exportFeedback} onDismiss={() => setExportFeedback(null)} />
          {chat && (unfinishedTasks.length > 0 || outputs.length > 0) && (
            <div
              key={chat.id}
              className="flex max-h-48 shrink-0 flex-wrap content-start items-start gap-2 overflow-y-auto border-b border-line px-3 py-2 md:pointer-events-none md:absolute md:top-3 md:right-3 md:z-20 md:max-h-[calc(100%-6rem)] md:w-68 md:flex-col md:flex-nowrap md:border-b-0 md:p-0"
              data-chat-floating-list=""
            >
              {unfinishedTasks.length > 0 && (
                <details
                  open
                  className="group min-w-0 flex-1 basis-48 overflow-hidden rounded-xl border border-line bg-card md:pointer-events-auto md:w-full md:flex-none md:basis-auto"
                  data-chat-tasks-overlay=""
                >
                  <summary className="flex h-10 cursor-pointer list-none items-center gap-2 px-3 text-xs font-medium hover:bg-fill">
                    <ListTodo size={16} className="shrink-0 text-dim" aria-hidden />
                    <span className="min-w-0 flex-1 truncate">{t("agents.chat.tasksUnfinished")}</span>
                    <span className="shrink-0 text-dim tabular-nums">{unfinishedTasks.length}</span>
                    <ChevronRight size={16} className="shrink-0 text-dim transition-transform group-open:rotate-90 motion-reduce:transition-none" aria-hidden />
                  </summary>
                  <ChatTaskRows tasks={unfinishedTasks} className="max-h-32 border-t border-line" />
                </details>
              )}
              {outputs.length > 0 && (
                <div className="min-w-0 flex-1 basis-48 md:pointer-events-auto md:w-full md:flex-none md:basis-auto">
                  <ChatOutputs chatId={chat.id} items={outputs} />
                </div>
              )}
            </div>
          )}
          <div
            ref={scroller}
            data-chat-scroller=""
            data-chat-empty-centered={centeredEmpty ? "true" : undefined}
            onScroll={(e) => {
              const el = e.currentTarget;
              // Hidden under a panel: not a place anyone scrolled to.
              if (!el.clientHeight) return;
              const top = chatScrollPosition(el);
              lastTopRef.current = top;
              if (!programmaticScrollRef.current) {
                updateBottomDistance(el.scrollHeight - top - el.clientHeight);
              }
              if (selection) setSelection(null);
              reportScroll(top, {
                programmatic: programmaticScrollRef.current,
                scrollHeight: el.scrollHeight,
                clientHeight: el.clientHeight,
                upThreshold: 140,
              });
              if (!programmaticScrollRef.current && el.scrollTop <= 120 && hasMoreOlder && !loadingOlderRef.current) {
                void loadOlder();
              }
            }}
            className="ag-scroll flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain max-md:overscroll-y-none px-3 pt-2 @3xl:px-6 @3xl:pt-3"
          >
          <div className={centeredEmpty ? (canEdit ? "mt-auto shrink-0 pb-5" : "my-auto shrink-0 py-6") : "shrink-0 grow pb-3"}>
            {centeredEmpty ? (
              <div className="mx-auto flex max-w-3xl flex-col items-center px-4 text-center" data-empty>
                <MessageSquareText className="size-7 text-dim" aria-hidden />
                <p className="mt-3 text-base font-semibold text-ink">{agent ? t("agents.chat.new") : t("agents.chat.noAgents")}</p>
                {agent && <p className="mt-1 line-clamp-2 max-w-md text-sm text-pretty text-dim">{t("agents.chat.start")}</p>}
              </div>
            ) : read.error && !read.data && !messages.length ? (
              <Empty
                icon={CircleAlert}
                title={t("agents.loadFailed")}
                text={read.error.message}
                action={<Button onClick={() => void read.refetch()}>{t("connectors.retry")}</Button>}
              />
            ) : chat && !read.data && !messages.length ? (
              <div className="nt-skeleton mx-auto max-w-3xl space-y-6" role="status" aria-label={t("common.loading")}>
                <SkeletonBar className="ml-auto h-10 w-1/2" />
                <SkeletonBar className="h-20 w-3/4" />
              </div>
            ) : (
              <ol className="mx-auto max-w-3xl space-y-4">
                {loadingOlder && (
                  <li className="flex h-8 items-center justify-center text-xs text-dim" role="status" data-chat-loading-older="">
                    <Loader2 size={14} className="mr-1.5 animate-spin" aria-hidden />
                    {t("common.loading")}
                  </li>
                )}
                {messages.map((m, i) => {
                  const { prevTalk, forMessageId } = messageMeta[i]!;
                  const humanState = m.fromType === "human" ? states.human.get(m.id) : undefined;
                  const opt = optimisticById.get(m.id);
                  const replyInfo = m.fromType === "agent" ? states.reply.get(m.id) : undefined;
                  const showReplyContext = Boolean(replyInfo && (replyInfo.settledCount > 1 || (replyInfo.target && prevTalk?.id !== replyInfo.target.id)));
                  const liveTools = !liveReplyToId || liveReplyToId === m.id || (m.id === liveAnchorId && liveReplyToId === answered?.id) ? (read.data?.liveActivity?.tools ?? []) : [];
                  return (
                    <Fragment key={m.id}>
                      {read.data?.chat.summary && i === summaryIndex && (
                        <Summary text={read.data.chat.summary} />
                      )}
                      <Said
                        message={m}
                        // Made for what was asked: shown under the answer, once there is one.
                        tasks={resolvedTasksByMsgId.get(forMessageId ?? "") ?? NO_TASKS}
                        talks={mergedTalks[m.id] ?? NO_TALKS}
                        onRewind={canEdit && !opt && chat ? () => handleRewindStable(m) : undefined}
                        branch={read.data?.branches?.[m.id]}
                        onSwitchBranch={canEdit && !opt && chat ? handleSwitchBranchStable : undefined}
                        onQuote={canEdit ? handleQuoteStable : undefined}
                        onReferenceToChat={chat && mayEdit && !opt ? handleReferenceStable : undefined}
                        referenceTargets={referenceTargetChats}
                        onRecallProcessing={canEdit && !opt && chat && humanState?.status === "processing" && !recallLocked.has(m.id) ? () => handleRecallStable(m) : undefined}
                        busy={say.isPending || queueAct.isPending || branchAct.isPending}
                        humanState={chat?.readOnly ? undefined : humanState}
                        quotaBlocked={m === answered && Boolean(answeringAgent && quotaOut(answeringAgent.quota))}
                        optimistic={opt}
                        onRetryOptimistic={opt ? () => handleRetryOptStable(opt) : undefined}
                        onRefillOptimistic={opt ? () => handleRefillOptStable(opt) : undefined}
                        replyInfo={showReplyContext ? replyInfo : undefined}
                      />
                      {m === lastTalk && !waiting && chat && (chatFiles.data?.files.length ?? 0) > 0 && m.fromType === "agent" && (
                        <ChangedFilesSummary files={chatFiles.data!.files} onOpenFile={openFilePreview} onReview={openFiles} />
                      )}
                      {m.id === liveAnchorId && otherChat && otherReceipt && (
                        <ReceiptCard
                          key={otherReceipt.id}
                          message={otherReceipt}
                          tasks={otherTurn.data?.tasks[otherReceipt.id] ?? NO_TASKS}
                          reply={otherReply}
                          onOpenChat={() => openOtherChat(otherChat)}
                          chatTitle={otherChat.title}
                        />
                      )}
                      {m.id === liveAnchorId && answeringAgent && answered && (
                        <li className="space-y-1.5" role="status" data-chat-waiting={answered.id}>
                          <div className="flex h-6 items-center gap-2 text-xs text-dim">
                            <AgentMark kind={answeringAgent.kind} size={20} agent={answeringAgent} />
                            {answeringAgent.status === "offline" ? (
                              <span className="truncate">{t("agents.chat.away", { name: answeringAgent.name })}</span>
                            ) : (
                              <span className="truncate font-medium text-ink">{answeringAgent.name}</span>
                            )}
                            {activeOtherChat && (
                              <button
                                type="button"
                                className="min-w-0 truncate rounded font-medium text-link outline-none hover:underline focus-visible:ring-2 focus-visible:ring-accent"
                                title={activeOtherChat.title}
                                onClick={() => openOtherChat(activeOtherChat)}
                                data-chat-behind={activeOtherChat.id}
                              >
                                {activeOtherChat.title || t("agents.chat.new")}
                              </button>
                            )}
                            {(states.human.get(answered.id)?.mergedCount ?? 0) > 0 && (
                              <span className="truncate text-xs text-dim" data-chat-merging>
                                {t("agents.chat.merging", { count: states.human.get(answered.id)!.mergedCount! })}
                              </span>
                            )}
                            {queuedPeople.length > 0 && (
                              <span className="truncate text-xs text-dim tabular-nums" data-chat-queue-ahead>
                                {t("agents.chat.queueAhead", { count: queuedPeople.length })}
                              </span>
                            )}
                          </div>
                          {handingOver ? (
                            <p className="flex h-6 items-center gap-1.5 text-xs text-dim" data-chat-switching="">
                              <Loader2 size={14} className="animate-spin text-accent motion-reduce:animate-none" aria-hidden />
                              {t("agents.chat.switching", { name: answeringAgent.name })}
                            </p>
                          ) : quotaOut(answeringAgent.quota) ? (
                            <>
                              <ChatQuotaNotice agent={answeringAgent} />
                              {liveTools.length > 0 && <ChatProcessLog tools={liveTools} active={false} since={answered.createdAt} talks={openTalks} renderTalks={renderTalks} />}
                            </>
                          ) : (
                            answeringAgent.status !== "offline" && (
                              <ChatProcessLog
                                tools={liveTools}
                                active
                                talks={openTalks}
                                renderTalks={renderTalks}
                                since={answered.createdAt}
                                claimed={answeringAgent.runningTaskIds.includes(answered.threadId)}
                                queuedBehind={queuedBehind}
                                updated={!liveReplyToId || liveReplyToId === answered.id ? read.data?.liveActivity?.at : undefined}
                                heartbeat={!liveReplyToId || liveReplyToId === answered.id ? read.data?.liveActivity?.heartbeatAt : undefined}
                              />
                            )
                          )}
                          {(handingOver || (quotaOut(answeringAgent.quota) ? !liveTools.length : answeringAgent.status === "offline")) && <AgentTalks talks={openTalks} />}
                        </li>
                      )}
                    </Fragment>
                  );
                })}
                {chat && canEdit && (
                  <ChatApprovals tasks={convTasks} pending={approval.isPending} onOpen={openTask}
                    onApprove={(id) => approval.mutate({ path: `/tasks/${id}`, method: "PATCH", body: { status: "todo" } })}
                  />
                )}
              </ol>
            )}
          </div>
          {canEdit && (
            // Inside what scrolls, so that it is exactly as wide as the messages, with or without a scrollbar. Its top padding is the row of the button to the bottom, kept free so that it never covers text.
            <div
              className={centeredEmpty ? "mb-auto w-full shrink-0 pb-4" : "sticky bottom-0 z-10 shrink-0 bg-card pt-8 pb-2 @3xl:pb-3"}
              data-chat-composer-dock=""
            >
              <div className="relative mx-auto max-w-3xl">
                {!nearBottom && chat && (
                  <button
                    type="button"
                    aria-label={t("agents.tools.scrollBottom")}
                    title={t("agents.tools.scrollBottom")}
                    onClick={() => {
                      const el = scroller.current;
                      if (el) el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
                      updateBottomDistance(0);
                    }}
                    className="absolute right-0 bottom-full z-20 mb-0.5 flex size-7 items-center justify-center rounded-full border border-line bg-card text-dim transition-colors outline-none hover:bg-fill hover:text-ink focus-visible:ring-2 focus-visible:ring-accent"
                    data-chat-bottom
                  >
                    <ArrowDown size={16} />
                  </button>
                )}
                {compactWarn && (
                  <div
                    role="status"
                    className="absolute right-9 bottom-full left-0 z-20 mb-0.5 flex h-9 min-w-0 items-center gap-2 rounded-xl border border-warn/25 bg-card px-3 text-xs text-warn"
                    data-chat-compact-warn=""
                  >
                    <CircleAlert size={14} className="shrink-0" aria-hidden />
                    <span className="min-w-0 flex-1 truncate" title={t("agents.chat.context.approachingAutoCompact", { percent: Math.round((compactWarn.ratio ?? 0) * 100) })}>
                      {t("agents.chat.context.approachingAutoCompact", { percent: Math.round((compactWarn.ratio ?? 0) * 100) })}
                    </span>
                    {agent?.kind === "codex" ? (
                      <button
                        type="button"
                        className="flex h-7 shrink-0 items-center rounded-lg bg-fill px-2 text-ink hover:bg-fill-hover focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50"
                        disabled={!chat || waiting || say.isPending}
                        onClick={triggerCompact}
                      >
                        {t("agents.chat.context.compactNow")}
                      </button>
                    ) : null}
                  </div>
                )}
                {voice.partialText && (
                  <div className="pointer-events-auto absolute inset-x-0 bottom-full z-20 mb-2">
                    <VoicePreviewBar text={voice.partialText} onDiscard={voice.discardPartial} />
                  </div>
                )}
                <ComposerErrorBar
                  error={voice.error ?? approval.error ?? say.error ?? act.error ?? tuneAct.error ?? queueNotice ?? queueAct.error ?? branchAct.error}
                  className={compactWarn ? "mb-12" : ""}
                  onDismiss={() => {
                    voice.clearError();
                    approval.reset();
                    say.reset();
                    act.reset();
                    tuneAct.reset();
                    queueAct.reset();
                    branchAct.reset();
                    setQueueNotice(null);
                  }}
                />
                {showChoice && pendingChoice && (
                  <ChoiceCard
                    key={pendingChoice.message.id}
                    questions={pendingChoice.questions}
                    busy={say.isPending}
                    onSubmit={sendChoice}
                    onDismiss={() => setDismissedChoice(pendingChoice.message.id)}
                  />
                )}
                {chat && queuedPeople.length > 0 && (
                  <PendingQueueBar
                    items={queuedPeople}
                    busy={queueAct.isPending}
                    room={AGENT_MAX_FILES - files.items.length}
                    onRecall={(m) => void recall(m)}
                    onAction={runQueueAction}
                  />
                )}
                <MessageBox
                  compact={!centeredEmpty}
                  box={box}
                  body={body}
                  mentions={mentions}
                  files={files}
                  placeholder={agent ? t("agents.chat.placeholder", { name: agent.name }) : t("agents.chat.gone")}
                  maxLength={20_000}
                  onSend={send}
                  head={
                    rewindTarget || quotes.length > 0 ? (
                      <div className="space-y-1.5 px-3 pt-2.5">
                        {rewindTarget && (
                          <div
                            className="flex h-7 items-center gap-2 rounded-lg border border-line bg-fill px-2.5 text-xs text-dim"
                            data-chat-rewinding={rewindTarget.id}
                          >
                            <Undo2 size={13} className="shrink-0 text-accent" aria-hidden />
                            <span className="min-w-0 flex-1 truncate font-medium text-ink" title={t("agents.chat.rewinding")}>
                              {t("agents.chat.rewinding")}
                            </span>
                            <button
                              type="button"
                              onClick={cancelRewind}
                              className="inline-flex h-5 shrink-0 items-center rounded-md px-1.5 text-xs text-dim transition-colors outline-none hover:bg-fill-hover hover:text-ink focus-visible:ring-2 focus-visible:ring-accent"
                              data-chat-rewind-cancel=""
                            >
                              {t("agents.chat.undoRewind")}
                            </button>
                          </div>
                        )}
                        {quotes.length > 0 && (
                          <div className="max-h-40 space-y-1.5 overflow-y-auto" data-chat-quotes="">
                            {quotes.map((q) => (
                              <div
                                key={q.id}
                                className="rounded-lg border border-line bg-fill px-2.5 py-1.5 text-xs"
                                data-chat-quote-item={q.id}
                              >
                                <div className="flex h-6 items-center gap-1.5">
                                  <span className="shrink-0 font-serif text-base leading-none font-semibold text-accent select-none" aria-hidden>
                                    “
                                  </span>
                                  {q.sender && (
                                    <span className="max-w-28 shrink-0 truncate font-medium text-accent" title={q.sender}>
                                      {q.sender}:
                                    </span>
                                  )}
                                  <span className="min-w-0 flex-1 truncate text-dim" title={q.text}>
                                    {briefText(q.text, 120)}
                                  </span>
                                  <button
                                    type="button"
                                    aria-label={t("agents.chat.quoteRemove")}
                                    title={t("agents.chat.quoteRemove")}
                                    onClick={() => removeQuote(q.id)}
                                    className="flex size-5 shrink-0 items-center justify-center rounded-md text-dim transition-colors outline-none hover:bg-fill-hover hover:text-ink focus-visible:ring-2 focus-visible:ring-accent"
                                    data-chat-quote-remove={q.id}
                                  >
                                    <X size={12} aria-hidden />
                                  </button>
                                </div>
                                <input
                                  type="text"
                                  value={q.note ?? ""}
                                  onChange={(e) => updateQuoteNote(q.id, e.target.value)}
                                  onKeyDown={(e) => {
                                    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                                      e.preventDefault();
                                      box.current?.focus();
                                    }
                                  }}
                                  placeholder={t("agents.chat.annotatePlaceholder")}
                                  aria-label={t("agents.chat.annotate")}
                                  data-chat-quote-note={q.id}
                                  className="mt-1 h-7 w-full rounded-md bg-card px-2 text-xs text-ink outline-none placeholder:text-dim focus-visible:ring-2 focus-visible:ring-accent"
                                />
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    ) : null
                  }
                  tools={
                    <>
                      <AgentCascadePicker
                        agents={team}
                        selectedAgent={agent}
                        model={chatModel}
                        effort={set.effort}
                        onSelect={({ agentId, model, effort }) => {
                          if (!agentId) return;
                          const switched = agentId !== agent?.id;
                          tune({
                            agentId,
                            model,
                            effort,
                            ...(switched && normalizeChatBackupMode(set) !== "auto"
                              ? { backupMode: "off", backupAgentId: null, backupModel: "", backupEffort: "" }
                              : {}),
                          });
                        }}
                      />
                      <ChatContextRing
                        contextTokens={activeChat?.contextTokens}
                        contextLimit={previewContextLimit}
                        native={agent?.kind === "codex"}
                        autoCompactMode={set.autoCompactMode}
                        autoCompactThreshold={set.autoCompactThreshold}
                        canEditConfig={canEdit}
                        onChangeConfig={tune}
                        canCompact={Boolean(chat && !waiting && !say.isPending)}
                        compacting={answered?.body.trim() === CHAT_COMPACT}
                        onCompact={triggerCompact}
                      />
                      <ChatBackupPopover
                        candidates={team.filter(
                          (a) => a.id !== agent?.id && !a.archived && a.scope === "global" && isBuiltInCli(a.kind) && !project?.removedAgentIds.includes(a.id),
                        )}
                        allAgents={allAgents}
                        backupMode={normalizeChatBackupMode(set)}
                        backupAgentId={set.backupAgentId ?? null}
                        backupModel={set.backupModel ?? ""}
                        backupEffort={set.backupEffort ?? ""}
                        onChange={tune}
                      />
                      <Picker
                        label={t("agents.chat.decision")}
                        chip
                        className="shrink-0"
                        options={[
                          { value: "ask", label: t("agents.chat.decision.ask") },
                          { value: "autonomous", label: t("agents.chat.decision.autonomous") },
                        ]}
                        value={set.decisionMode ?? "ask"}
                        onChange={([value]) => tune({ decisionMode: value === "autonomous" ? "autonomous" : "ask" })}
                      />
                      {hasActiveTurn && <SendMode mode={mode} onChange={(next) => setMode(() => next)} />}
                    </>
                  }
                  actions={
                    <div className="flex shrink-0 items-center gap-1.5">
                      {rewindTarget && (
                        <button
                          type="button"
                          onClick={cancelRewind}
                          title={t("agents.chat.undoRewind")}
                          className="inline-flex h-8 shrink-0 items-center gap-1 rounded-lg border border-line bg-card px-2.5 text-xs font-medium whitespace-nowrap text-ink transition-colors outline-none hover:bg-fill focus-visible:ring-2 focus-visible:ring-accent"
                          data-chat-rewind-undo=""
                        >
                          <Undo2 size={14} className="shrink-0 text-dim" aria-hidden />
                          <span>{t("agents.chat.undoRewind")}</span>
                        </button>
                      )}
                      {asr.enabled && <VoiceInputButton state={voice.state} onClick={voice.toggle} data-chat-voice="" />}
                      <SendButton label={t("agents.message.send")} disabled={!ready} onClick={send} data-chat-send="" />
                    </div>
                  }
                  data-chat-composer=""
                />
                </div>
              </div>
            )}
          </div>
        </div>
      </section>
      {memory && (
        <aside className="w-80 shrink-0 border-l border-line bg-card @max-5xl:hidden">
          <MemoryPanel projectId={projectId} onClose={() => setMemory(false)} />
        </aside>
      )}
      {showTasksDesktop && (
        <aside className="flex w-80 shrink-0 flex-col border-l border-line bg-card @max-5xl:hidden" data-chat-tasks-panel="">
          <ChatTasksPanel tasks={convTasks} onClose={() => setTasksPref("closed")} />
        </aside>
      )}
      {canEdit && (annotating || selection) && (
        <div
          style={{
            top: (annotating ?? selection)!.top,
            left: annotating
              ? Math.max(148, Math.min(window.innerWidth - 148, annotating.left))
              : selection!.left,
          }}
          className="fixed z-30 flex max-w-[calc(100vw-1rem)] -translate-x-1/2 -translate-y-full items-center gap-1 rounded-xl border border-line bg-card p-1 text-xs text-ink max-md:top-auto! max-md:left-1/2! max-md:bottom-28 max-md:translate-y-0"
          data-chat-selection-bar=""
        >
          {annotating ? (
            <>
              <input
                autoFocus
                value={note}
                onChange={(e) => setNote(e.target.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing) return;
                  if (e.key === "Escape") {
                    setAnnotating(null);
                    setNote("");
                  }
                  if (e.key === "Enter") {
                    e.preventDefault();
                    quoteMessage(annotating.sender, annotating.text, note);
                  }
                }}
                placeholder={t("agents.chat.annotatePlaceholder")}
                aria-label={t("agents.chat.annotatePlaceholder")}
                className="h-7 w-44 min-w-0 flex-1 rounded-lg bg-fill px-2.5 text-xs text-ink outline-none placeholder:text-dim focus:ring-2 focus:ring-accent sm:w-52"
                data-chat-annotate-input=""
              />
              <IconButton
                label={t("agents.chat.quote")}
                onClick={() => quoteMessage(annotating.sender, annotating.text, note)}
                className="size-7 rounded-lg text-accent hover:text-accent"
                data-chat-annotate-confirm=""
              >
                <Check size={14} />
              </IconButton>
              <IconButton
                label={t("common.cancel")}
                onClick={() => {
                  setAnnotating(null);
                  setNote("");
                }}
                className="size-7 rounded-lg"
              >
                <X size={14} />
              </IconButton>
            </>
          ) : (
            selection && (
              <>
                <button
                  type="button"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => quoteMessage(selection.sender, selection.text)}
                  className="flex h-7 items-center gap-1.5 rounded-lg px-2.5 font-medium whitespace-nowrap text-ink outline-none hover:bg-fill focus-visible:ring-2 focus-visible:ring-accent"
                  data-chat-selection-quote=""
                >
                  <TextQuote size={14} className="shrink-0 text-dim" aria-hidden />
                  {t("agents.chat.quote")}
                </button>
                <button
                  type="button"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    setAnnotating(selection);
                    setSelection(null);
                  }}
                  className="flex h-7 items-center gap-1.5 rounded-lg px-2.5 font-medium whitespace-nowrap text-ink outline-none hover:bg-fill focus-visible:ring-2 focus-visible:ring-accent"
                  data-chat-selection-annotate=""
                >
                  <MessageSquarePlus size={14} className="shrink-0 text-dim" aria-hidden />
                  {t("agents.chat.annotate")}
                </button>
              </>
            )
          )}
        </div>
      )}
      {filesOpen && (
        <WorkspaceFilesDrawer
          spaceId={spaceId}
          scope={scope}
          repositories={repositories}
          open={filesOpen}
          target={fileTarget}
          onSelectTarget={setFileTarget}
          onClose={() => setFilesOpen(false)}
          onQuote={
            canEdit
              ? (text) => {
                  const firstLine = text
                    .split(/\r?\n/)
                    .map((l) => l.replace(/^`|`$/g, "").trim())
                    .find(Boolean);
                  addQuote({ sender: "", text: firstLine || text.trim(), raw: text });
                  setFilesOpen(false);
                  requestAnimationFrame(() => box.current?.focus());
                }
              : undefined
          }
        />
      )}
      {importOpen && (
        <ChatImportDialog
          spaceId={spaceId}
          defaultProjectId={projectId}
          projects={projects}
          agents={team}
          onClose={() => setImportOpen(false)}
          onImported={(imported) => {
            setParams((p) => {
              const next = new URLSearchParams(p);
              if (imported.projectId) next.set("project", imported.projectId);
              else next.delete("project");
              next.set("task", "chat");
              next.set("chat", imported.id);
              return next;
            });
          }}
        />
      )}
    </FilePreviewProvider>
  );
}

/** While an answer is on its way: whether the next message waits for it, or takes its place. */
function SendMode({ mode, onChange }: { mode: "queue" | "interrupt"; onChange: (mode: "queue" | "interrupt") => void }) {
  return (
    <div
      role="group"
      aria-label={t("agents.chat.mode")}
      className="ml-auto flex h-7 shrink-0 items-center rounded-full border border-line bg-card p-0.5"
      data-chat-mode={mode}
    >
      {(
        [
          ["queue", ListEnd],
          ["interrupt", Zap],
        ] as const
      ).map(([value, Icon]) => (
        <button
          key={value}
          type="button"
          aria-pressed={mode === value}
          aria-label={t(`agents.chat.mode.${value}`)}
          title={t(`agents.chat.mode.${value}`)}
          onClick={() => onChange(value)}
          className={`flex h-full items-center gap-1 rounded-full px-2 text-xs whitespace-nowrap transition-colors outline-none focus-visible:ring-2 focus-visible:ring-accent ${mode === value ? "bg-fill font-medium text-ink" : "text-dim hover:text-ink"}`}
        >
          <Icon size={14} aria-hidden />
          <span className="@max-2xl:hidden">{t(`agents.chat.mode.${value}`)}</span>
        </button>
      ))}
    </div>
  );
}

const option = (a: AgentInfo) => ({
  value: a.id,
  label: a.name,
  icon: <AgentMark kind={a.kind} size={16} agent={a} />,
  hint: agentState(a),
  extra: <QuotaRing plan={a.plan} quota={a.quota} kind={a.kind} showEmpty />,
});

const BACKUP_PICKER = "h-8 w-[calc(100%+1rem)]";

const AUTO_BACKUP_VALUE = "__auto__";

/** Popover contents for selecting quota-exhaustion handoff mode (off/auto/manual), agent, model, and effort. */
export function ChatBackupPanel({
  list,
  backupMode,
  chosenBackup,
  backupModel,
  backupEffort,
  onChange,
  onClose,
}: {
  list: AgentInfo[];
  backupMode?: ChatBackupMode;
  chosenBackup: AgentInfo | undefined;
  backupModel: string;
  backupEffort: string;
  onChange: (part: Partial<Pick<ChatTune, "backupMode" | "backupAgentId" | "backupModel" | "backupEffort">>) => void;
  onClose: () => void;
}) {
  const mode = normalizeChatBackupMode({ backupMode, backupAgentId: chosenBackup?.id ?? null });
  const manualBackup = mode === "manual" ? chosenBackup : undefined;
  const backupChosen = manualBackup && chosenModel(manualBackup);
  const backupRun = manualBackup && {
    tuning: manualBackup.tuning,
    model: backupModel || backupChosen?.model || manualBackup.model,
    effort: backupEffort,
  };
  return (
    <div className="px-3 py-2" data-chat-backup-popover="">
      <div className="flex h-7 items-center justify-between gap-2 border-b border-line pb-2">
        <span className="truncate text-xs font-semibold text-ink">{t("agents.chat.backupTitle")}</span>
        <button
          type="button"
          onClick={onClose}
          aria-label={t("common.close")}
          className="flex size-6 shrink-0 items-center justify-center rounded-md text-dim transition-colors outline-none hover:bg-fill hover:text-ink focus-visible:ring-2 focus-visible:ring-accent"
        >
          <X size={13} aria-hidden />
        </button>
      </div>
      <dl className="mt-2.5 grid grid-cols-1 gap-2.5">
        <div className="min-w-0">
          <dt className="mb-1 h-4 truncate text-xs text-dim">{t("agents.chat.backupAgent")}</dt>
          <dd className="min-w-0">
            <Picker
              bare
              arrow
              menuWidth={360}
              className={BACKUP_PICKER}
              label={t("agents.chat.backupAgent")}
              value={mode === "auto" ? AUTO_BACKUP_VALUE : (manualBackup?.id ?? "")}
              options={[
                { value: "", label: t("agents.chat.noBackup") },
                { value: AUTO_BACKUP_VALUE, label: t("agents.chat.autoBackup") },
                ...list.map(option),
              ]}
              onChange={([id]) =>
                onChange(
                  id === AUTO_BACKUP_VALUE
                    ? { backupMode: "auto", backupAgentId: null, backupModel: "", backupEffort: "" }
                    : id
                      ? { backupMode: "manual", backupAgentId: id, ...(id !== manualBackup?.id ? { backupModel: "", backupEffort: "" } : {}) }
                      : { backupMode: "off", backupAgentId: null, backupModel: "", backupEffort: "" },
                )
              }
            />
          </dd>
        </div>
        {manualBackup && canChooseModel(manualBackup) && (
          <div className="min-w-0" data-chat-backup-model="">
            <dt className="mb-1 h-4 truncate text-xs text-dim">{t("agents.model")}</dt>
            <dd className="min-w-0">
              <ModelPicker
                className={BACKUP_PICKER}
                agent={{ tuning: manualBackup.tuning, plan: manualBackup.plan, quota: manualBackup.quota, kind: manualBackup.kind, model: backupModel, effort: backupEffort }}
                usual={backupChosen?.model}
                disabled={false}
                onChange={(part) =>
                  onChange({
                    ...(part.model !== undefined ? { backupModel: part.model } : {}),
                    ...(part.effort !== undefined ? { backupEffort: part.effort } : {}),
                  })
                }
              />
            </dd>
          </div>
        )}
        {manualBackup && backupRun && canChooseEffort({ ...backupRun, effort: backupEffort || manualBackup.effort }) && (
          <div className="min-w-0" data-chat-backup-effort="">
            <dt className="mb-1 h-4 truncate text-xs text-dim">{t("agents.effort")}</dt>
            <dd className="min-w-0">
              <EffortPicker
                className={BACKUP_PICKER}
                agent={backupRun}
                usual={backupChosen?.effort}
                disabled={false}
                onChange={(part) => {
                  if (part.effort !== undefined) onChange({ backupEffort: part.effort });
                }}
              />
            </dd>
          </div>
        )}
      </dl>
    </div>
  );
}

/** Compact toolbar trigger + flat popover for configuring quota-exhaustion handoff mode (off/auto/manual), agent, model, and effort. */
export function ChatBackupPopover({
  candidates,
  allAgents,
  backupMode,
  backupAgentId,
  backupModel,
  backupEffort,
  onChange,
}: {
  candidates: AgentInfo[];
  allAgents: AgentInfo[];
  backupMode?: ChatBackupMode;
  backupAgentId: string | null;
  backupModel: string;
  backupEffort: string;
  onChange: (part: Partial<Pick<ChatTune, "backupMode" | "backupAgentId" | "backupModel" | "backupEffort">>) => void;
}) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const mode = normalizeChatBackupMode({ backupMode, backupAgentId });
  const isAuto = mode === "auto";
  const chosenBackup =
    mode === "manual" && backupAgentId
      ? (candidates.find((a) => a.id === backupAgentId) ?? allAgents.find((a) => a.id === backupAgentId && !a.revokedAt))
      : undefined;
  const list = chosenBackup && !candidates.some((a) => a.id === chosenBackup.id) ? [chosenBackup, ...candidates] : candidates;
  const backupChosen = chosenBackup ? chosenModel(chosenBackup) : undefined;
  const backupSummary = chosenBackup
    ? compactTuneSummary({ tuning: chosenBackup.tuning, model: backupModel, effort: backupEffort }, backupChosen?.model, backupChosen?.effort)
    : "";
  const active = isAuto || !!chosenBackup;
  const triggerState = isAuto ? "auto" : chosenBackup ? "set" : "unset";
  const triggerTitle = isAuto
    ? `${t("agents.chat.backupTitle")}: ${t("agents.chat.autoBackup")}`
    : chosenBackup
      ? `${t("agents.chat.backupTitle")}: ${[chosenBackup.name, backupSummary].filter(Boolean).join(" ")}`
      : `${t("agents.chat.backupTitle")}: ${t("agents.chat.noBackup")}`;
  const close = () => {
    setOpen(false);
    button.current?.focus();
  };

  return (
    <>
      <button
        ref={button}
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={triggerTitle}
        title={isAuto ? `${triggerTitle} · ${t("agents.chat.autoBackupHint")}` : triggerTitle}
        data-chat-backup-trigger={triggerState}
        className={`flex h-7 shrink-0 items-center rounded-full border text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-accent ${
          active
            ? "max-w-36 gap-1.5 border-line bg-fill px-2.5 text-ink hover:bg-fill-hover sm:max-w-48"
            : "w-7 justify-center border-line bg-card text-dim hover:bg-fill-hover hover:text-ink"
        }`}
      >
        <ArrowRightLeft size={13} className={`shrink-0 ${active ? "text-accent" : ""}`} aria-hidden />
        {isAuto && <span className="truncate font-medium">{t("agents.chat.autoBackup")}</span>}
        {chosenBackup && <span className="truncate font-medium">{chosenBackup.name}</span>}
        {chosenBackup && backupSummary && <span className="hidden truncate text-dim @md:inline">{backupSummary}</span>}
      </button>
      {open && (
        <Popover anchor={button.current} onClose={close} width={CASCADE_POPOVER_WIDTH}>
          <AgentCascadeMenu
            agents={list}
            selectedAgentId={chosenBackup?.id ?? null}
            selectedModel={backupModel}
            selectedEffort={backupEffort}
            allowNone
            noneLabel={t("agents.chat.noBackup")}
            allowAuto
            autoSelected={isAuto}
            autoLabel={t("agents.chat.autoBackup")}
            autoHint={t("agents.chat.autoBackupHint")}
            onSelectAuto={() =>
              onChange({
                backupMode: "auto",
                backupAgentId: null,
                backupModel: "",
                backupEffort: "",
              })
            }
            onSelect={({ agentId, model, effort }) =>
              onChange({
                backupMode: agentId ? "manual" : "off",
                backupAgentId: agentId,
                backupModel: agentId ? model : "",
                backupEffort: agentId ? effort : "",
              })
            }
            onClose={close}
          />
        </Popover>
      )}
    </>
  );
}

/** What was said before, as whoever answers gets it: all of it is still there above. */
const Summary = memo(function Summary({ text }: { text: string }) {
  return (
    <li className="ag-chat-item" data-chat-summary>
      <details className="group border-y border-line py-2 text-sm">
        <summary className="flex h-8 cursor-pointer list-none items-center gap-2 rounded-lg text-xs text-dim outline-none focus-visible:ring-2 focus-visible:ring-accent [&::-webkit-details-marker]:hidden">
          <ChevronRight size={16} className="transition-transform group-open:rotate-90" />
          {t("agents.chat.summary")}
        </summary>
        <RichText text={text} className="py-2 pl-6 text-sm text-dim" />
      </details>
    </li>
  );
});

/** Visible pending message queue above the composer: take back to edit, reorder, withdraw, or promote to immediate send. */
export function PendingQueueBar({
  items,
  busy,
  room,
  onRecall,
  onAction,
}: {
  items: AgentMessageInfo[];
  busy: boolean;
  /** How many more files the box takes. */
  room: number;
  onRecall: (message: AgentMessageInfo) => void;
  onAction: (body: { action: "remove" | "reorder" | "promote"; messageId: string; direction?: "up" | "down" }) => void;
}) {
  return (
    <div className="mb-1.5 overflow-hidden rounded-xl border border-line bg-card" data-chat-queue-bar="">
      <div className="flex h-7 items-center gap-2 border-b border-line px-3 text-xs text-dim">
        <ListEnd size={13} className="shrink-0 text-warn" aria-hidden />
        <span className="min-w-0 truncate font-medium text-ink">{t("agents.chat.queue.title", { count: items.length })}</span>
        <span className="ml-auto min-w-0 truncate text-right" title={t("agents.chat.queue.together")} data-chat-queue-together="">
          {t("agents.chat.queue.together")}
        </span>
      </div>
      <ul className="ag-scroll max-h-16 divide-y divide-line overflow-y-auto overscroll-contain">
        {items.map((m, idx) => {
          const pending = m.id.startsWith("opt-");
          return (
            <li key={m.id} className="flex h-8 items-center gap-2 px-3 text-xs" data-chat-queue-item={m.id}>
              <span className="w-5 shrink-0 font-mono text-dim tabular-nums">#{idx + 1}</span>
              <span className="min-w-0 flex-1 truncate text-ink" title={queuePreviewText(m.body, 200) || m.body}>
                {queuePreviewText(m.body, 80) || m.files[0]?.name || t("agents.files.add")}
              </span>
              <div className="flex shrink-0 items-center gap-0.5">
                <IconButton
                  label={t("agents.chat.queue.up")}
                  disabled={busy || pending || idx === 0}
                  onClick={() => onAction({ action: "reorder", messageId: m.id, direction: "up" })}
                  className="size-6 rounded-md disabled:opacity-40"
                  data-queue-up={m.id}
                >
                  <ChevronUp size={13} />
                </IconButton>
                <IconButton
                  label={t("agents.chat.queue.down")}
                  disabled={busy || pending || idx === items.length - 1}
                  onClick={() => onAction({ action: "reorder", messageId: m.id, direction: "down" })}
                  className="size-6 rounded-md disabled:opacity-40"
                  data-queue-down={m.id}
                >
                  <ChevronDown size={13} />
                </IconButton>
                <IconButton
                  label={t("agents.chat.queue.edit")}
                  disabled={busy || pending || m.files.length > room}
                  onClick={() => onRecall(m)}
                  className="size-6 rounded-md disabled:opacity-40"
                  data-queue-edit={m.id}
                >
                  <Pencil size={13} />
                </IconButton>
                <IconButton
                  label={t("agents.chat.queue.promote")}
                  disabled={busy || pending}
                  onClick={() => onAction({ action: "promote", messageId: m.id })}
                  className="size-6 rounded-md text-accent hover:text-accent disabled:opacity-40"
                  data-queue-promote={m.id}
                >
                  <Zap size={13} />
                </IconButton>
                <IconButton
                  label={t("agents.chat.queue.remove")}
                  disabled={busy || pending}
                  onClick={() => onAction({ action: "remove", messageId: m.id })}
                  className="size-6 rounded-md hover:text-bad disabled:opacity-40"
                  data-queue-remove={m.id}
                >
                  <Trash2 size={13} />
                </IconButton>
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** Compact single-row collapsible card for task completion/status receipts written back to chat. */
const ReceiptCard = memo(function ReceiptCard({ message: m, tasks, onOpenChat, chatTitle, reply }: {
  message: AgentMessageInfo;
  tasks: AgentTaskInfo[];
  onOpenChat?: () => void;
  chatTitle?: string;
  reply?: AgentMessageInfo;
}) {
  const [open, setOpen] = useState(false);
  const parsed = parseReceipt(m.body);
  const toneColor = { good: "text-good", warn: "text-warn", bad: "text-bad", dim: "text-dim" }[parsed.tone];
  return (
    <li className="ag-chat-item space-y-1.5" data-chat-message="receipt">
      <div className="overflow-hidden rounded-xl border border-line bg-card" data-chat-receipt-card="">
        <button
          type="button"
          aria-expanded={open}
          aria-label={open ? t("agents.chat.receipt.collapse") : t("agents.chat.receipt.expand")}
          onClick={() => setOpen((v) => !v)}
          className="flex h-10 w-full items-center gap-2 px-3 text-left text-xs transition-colors outline-none hover:bg-fill focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset"
          data-chat-receipt-toggle=""
        >
          <ChevronRight size={14} className={`shrink-0 text-dim transition-transform ${open ? "rotate-90" : ""}`} aria-hidden />
          <span className="min-w-0 max-w-44 shrink truncate font-medium text-ink @sm:max-w-64" title={parsed.title}>
            {parsed.title}
          </span>
          {parsed.status && <span className={`shrink-0 font-medium whitespace-nowrap ${toneColor}`}>{parsed.status}</span>}
          {!open && parsed.summary && (
            <span className="min-w-0 flex-1 truncate text-dim" title={parsed.summary}>
              {parsed.summary}
            </span>
          )}
          <Ago at={m.createdAt} className="ml-auto shrink-0 text-dim" />
        </button>
        {open && (
          <div
            className="border-t border-line px-3.5 py-3"
            data-chat-message-body=""
            data-sender={m.senderName}
            data-chat-receipt-detail=""
          >
            <RichText text={m.body} files={m.files} className="text-sm" />
            <FileList files={m.files.filter((f) => !m.body.includes(`](${f.url})`) || !inlineImage(f.mimeType))} />
            {m.body.trim() && (
              <div className="mt-2 flex h-8 items-center gap-1" data-chat-reply-actions="">
                <CopyMarkdownButton text={m.body} />
              </div>
            )}
          </div>
        )}
      </div>
      <Made tasks={tasks.filter((x) => x.title.trim() !== parsed.title.trim() && !m.body.includes(x.id))} />
      {reply && <RichText text={reply.body} files={reply.files} className="text-sm" />}
      {onOpenChat && (
        <Button variant="ghost" onClick={onOpenChat} className="h-8 max-w-full text-xs">
          <span className="truncate" title={chatTitle}>{chatTitle}</span>
        </Button>
      )}
    </li>
  );
});

/** Inline blocked notice shown inside a waiting chat turn when the assigned agent is out of quota or signed out. */
export function ChatQuotaNotice({ agent }: { agent: Pick<AgentInfo, "name" | "quota"> }) {
  const q = agent.quota;
  if (!quotaOut(q) || !q) return null;
  const signedOut = q.state === "signed_out";
  const headline = t(signedOut ? "agents.quota.signedOut" : "agents.quota.exhausted");
  const until = !signedOut && q.resetsAt ? t("agents.quota.until", { time: clock(q.resetsAt) }) : "";
  const detail = q.probe?.loopStopped
    ? t("agents.quota.probe.loopStopped", { count: q.probe.cycleCount ?? 3 })
    : q.reason?.trim() || "";
  return (
    <div
      role="alert"
      className="flex items-start gap-2.5 rounded-xl border border-bad/25 bg-card px-3.5 py-2.5 text-xs"
      data-chat-quota-blocked={q.state}
    >
      <CircleAlert size={15} className="mt-0.5 shrink-0 text-bad" aria-hidden />
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
          <span className="font-medium text-bad">{headline}</span>
          {until && <span className="text-dim tabular-nums">{until}</span>}
        </div>
        {detail && (
          <p className="line-clamp-2 text-dim [overflow-wrap:anywhere]" title={detail}>
            {detail}
          </p>
        )}
      </div>
    </div>
  );
}

const renderTalks = (talks: AgentChatTalkInfo[]) => <AgentTalks talks={talks} />;

/** What the agent discussed with others for an answer: a line or two each, all that was said once opened. */
export function AgentTalks({ talks }: { talks: AgentChatTalkInfo[] }) {
  const { allAgents } = useAgentSpace();
  const [open, setOpen] = useState<string | null>(null);
  if (!talks.length) return null;
  const groups = new Map<string, AgentChatTalkInfo[]>();
  for (const talk of talks) {
    const { first } = talk;
    const peers = [...new Set([first.toAgentId, ...first.mentions].filter((id) => id && id !== first.fromAgentId))];
    const key = peers.length === 1 ? `${first.fromAgentId}:${peers[0]}` : talk.threadId;
    const group = groups.get(key) ?? [];
    group.push(talk);
    groups.set(key, group);
  }
  return (
    <ul className="w-full divide-y divide-line overflow-hidden rounded-xl border border-line bg-card" data-chat-talks={groups.size}>
      {[...groups.values()].map((group) => {
        const { threadId, first } = group[0]!;
        const count = group.reduce((sum, item) => sum + item.count, 0);
        const from = allAgents.find((a) => a.id === first.fromAgentId);
        const toId = first.toAgentId ?? first.mentions.find((id) => id !== first.fromAgentId);
        const to = allAgents.find((a) => a.id === toId);
        const toName = first.recipientName ?? to?.name ?? "";
        const isOpen = open === threadId;
        return (
          <li key={threadId}>
            <button
              type="button"
              aria-expanded={isOpen}
              onClick={() => setOpen(isOpen ? null : threadId)}
              className="flex h-14 w-full items-center gap-2 px-3 text-left text-xs transition-colors outline-none hover:bg-fill focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset"
              data-chat-talk={threadId}
            >
              <ChevronRight size={16} className={`shrink-0 text-dim transition-transform ${isOpen ? "rotate-90" : ""}`} aria-hidden />
              <span className="min-w-0 flex-1 space-y-1">
                <span className="flex h-5 items-center gap-1.5">
                  <AgentMark kind={from?.kind ?? "other"} size={16} title={first.senderName} />
                  <span className="min-w-0 truncate font-medium text-ink" title={first.senderName}>
                    {first.senderName}
                  </span>
                  <span className="shrink-0 text-dim">→</span>
                  <AgentMark kind={to?.kind ?? "other"} size={16} title={toName || undefined} />
                  <span className="min-w-0 truncate font-medium text-ink" title={toName}>
                    {toName}
                  </span>
                  <Ago at={first.createdAt} className="ml-auto shrink-0 text-dim" />
                </span>
                <span className="flex h-4 items-center gap-2 text-dim">
                  <span className="min-w-0 flex-1 truncate">{briefText(first.body, 160)}</span>
                  <span className="shrink-0 whitespace-nowrap tabular-nums">{t("agents.activity.talk", { count })}</span>
                </span>
              </span>
            </button>
            {/* As high while it loads as after. */}
            {isOpen && (
              <div className="ag-scroll h-80 overflow-y-auto overscroll-contain border-t border-line px-3.5 py-3">
                <Talk talk={{ threadId, count }} parts={group} />
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
}

export /** Compact per-message action that inserts a quote-from-here reference into another conversation draft. */
function ReferenceToChatButton({
  messageId,
  targets,
  onPick,
  compact = false,
}: {
  messageId: string;
  targets: AgentChatInfo[];
  onPick: (messageId: string, targetChatId: string) => void;
  compact?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  const label = t("agents.chat.ref.quoteToChat");
  const trigger = () => {
    if (!targets.length) {
      onPick(messageId, NEW);
      return;
    }
    setOpen((v) => !v);
  };
  return (
    <>
      {compact ? (
        <IconButton
          ref={btn}
          label={label}
          aria-expanded={targets.length ? open : undefined}
          onClick={trigger}
          className="size-8 rounded-lg"
          data-chat-ref-message={messageId}
        >
          <MessageSquarePlus size={16} />
        </IconButton>
      ) : (
        <button
          ref={btn}
          type="button"
          aria-label={label}
          aria-expanded={targets.length ? open : undefined}
          title={label}
          onClick={trigger}
          className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg px-2 text-xs text-dim transition-colors outline-none hover:bg-fill hover:text-ink focus-visible:ring-2 focus-visible:ring-accent"
          data-chat-ref-message={messageId}
        >
          <MessageSquarePlus size={14} aria-hidden />
          <span className="max-sm:hidden whitespace-nowrap">{label}</span>
        </button>
      )}
      {open && (
        <Popover anchor={btn.current} onClose={() => setOpen(false)} width={280}>
          <div className="flex flex-col" data-chat-ref-targets="">
            <PickerList
              label={t("agents.chat.ref.pickTargetChat")}
              search
              chosen={[]}
              options={[
                { value: NEW, label: t("agents.chat.ref.fork"), icon: <Plus size={14} className="shrink-0 text-dim" aria-hidden /> },
                ...targets.map((target) => ({
                  value: target.id,
                  label: target.title || t("agents.chat.new"),
                  icon: <MessageSquareText size={14} className="shrink-0 text-dim" aria-hidden />,
                })),
              ]}
              onPick={(value) => {
                setOpen(false);
                onPick(messageId, value);
              }}
            />
          </div>
        </Popover>
      )}
    </>
  );
}

export const Said = memo(function Said({
  message: m,
  tasks,
  talks,
  onRewind,
  branch,
  onSwitchBranch,
  onQuote,
  onReferenceToChat,
  referenceTargets,
  onRecallProcessing,
  busy,
  humanState,
  quotaBlocked,
  optimistic,
  onRetryOptimistic,
  onRefillOptimistic,
  replyInfo,
}: {
  message: AgentMessageInfo;
  tasks: AgentTaskInfo[];
  talks: AgentChatTalkInfo[];
  /** Rewinds to this message: refills composer and hides this message and subsequent ones until resent. */
  onRewind?: () => void;
  /** Sibling branch switcher metadata when this message is a fork point with >= 2 branches. */
  branch?: AgentChatBranchInfo;
  /** Switches to another sibling branch by its head message ID. */
  onSwitchBranch?: (branchId: string) => void;
  /** Quotes the selected text in this message, or the whole message, into the composer. */
  onQuote?: (sender: string, text: string) => void;
  /** Inserts a quote-from-here reference into another conversation draft. */
  onReferenceToChat?: (messageId: string, targetChatId: string) => void;
  referenceTargets?: AgentChatInfo[];
  /** Aborts the currently processing turn and refills this message back into the composer. */
  onRecallProcessing?: () => void;
  busy: boolean;
  /** Processing/queue/done/merged/interrupted status for a human message. */
  humanState?: HumanMessageState;
  /** True when the active chat turn is blocked because the assigned agent ran out of quota or signed out. */
  quotaBlocked?: boolean;
  /** Local optimistic state while sending or if submission failed. */
  optimistic?: OptimisticMessage;
  onRetryOptimistic?: () => void;
  onRefillOptimistic?: () => void;
  /** Attribution when an agent reply settled multiple messages or answered a non-adjacent prompt. */
  replyInfo?: ReplyAttribution;
}) {
  const { allAgents } = useAgentSpace();
  const bodyRef = useRef<HTMLDivElement>(null);
  const agent = allAgents.find((a) => a.id === m.fromAgentId);
  const quoteSelf = () => {
    if (!onQuote || !m.body.trim()) return;
    const sel = window.getSelection();
    const within =
      bodyRef.current &&
      sel &&
      !sel.isCollapsed &&
      sel.anchorNode &&
      sel.focusNode &&
      bodyRef.current.contains(sel.anchorNode) &&
      bodyRef.current.contains(sel.focusNode)
        ? sel.toString().trim()
        : "";
    onQuote(m.senderName, within || m.body);
  };
  if (m.fromType !== "human") {
    if (isSwitchNotice(m)) {
      return (
        <li className="ag-chat-item flex items-center gap-3 py-1 text-xs text-dim" data-chat-switch={m.id}>
          <span className="h-px min-w-4 flex-1 bg-line" aria-hidden />
          <span className="min-w-0 text-center leading-5 [overflow-wrap:anywhere]">
            <span>{m.body}</span>
            <Ago at={m.createdAt} className="ml-2 inline-block whitespace-nowrap" />
          </span>
          <span className="h-px min-w-4 flex-1 bg-line" aria-hidden />
        </li>
      );
    }
    const receipt = isReceipt(m);
    if (receipt) return <ReceiptCard message={m} tasks={tasks} />;
    const markdown = withoutAsides(visibleChoiceBody(m.body), m.activity);
    return (
      <li className="ag-chat-item group space-y-2" data-chat-message="agent">
        <div className="flex h-6 items-center gap-2 text-xs text-dim">
          <AgentMark kind={agent?.kind ?? "other"} size={20} agent={agent} title={m.senderName} />
          <span className="truncate font-medium text-ink">{m.senderName}</span>
          <Ago at={m.createdAt} className="shrink-0" />
          {replyInfo && (
            <span
              className="inline-flex min-w-0 items-center gap-1 truncate text-xs text-dim"
              title={replyInfo.target?.body || undefined}
              data-chat-reply-to={replyInfo.target?.id ?? ""}
            >
              <CornerDownRight size={12} className="shrink-0" aria-hidden />
              <span className="truncate">
                {replyInfo.settledCount > 1
                  ? t("agents.chat.repliedMerged", { count: replyInfo.settledCount })
                  : replyInfo.target?.body
                    ? t("agents.chat.replyTo", { text: briefText(replyInfo.target.body) })
                    : ""}
              </span>
            </span>
          )}
          {onQuote && m.body.trim() && (
            <button
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={quoteSelf}
              title={t("agents.chat.quote")}
              aria-label={t("agents.chat.quote")}
              className="ml-auto flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-xs text-dim transition-colors outline-none hover:bg-fill hover:text-ink focus-visible:ring-2 focus-visible:ring-accent"
              data-chat-quote=""
            >
              <TextQuote size={14} aria-hidden />
              <span className="max-sm:hidden">{t("agents.chat.quote")}</span>
            </button>
          )}
        </div>
        {m.activity?.length ? <ChatProcessLog tools={m.activity} active={false} talks={talks} renderTalks={renderTalks} /> : <AgentTalks talks={talks} />}
        <div ref={bodyRef} data-chat-message-body="" data-sender={m.senderName}>
          <RichText text={markdown} files={m.files} className="text-sm" />
        </div>
        {/* Pictures shown in the text aren't shown again under it. */}
        <FileList files={m.files.filter((f) => !m.body.includes(`](${f.url})`) || !inlineImage(f.mimeType))} />
        {(markdown.trim() || onReferenceToChat) && (
          <div className="flex h-8 items-center gap-1" data-chat-reply-actions="">
            {markdown.trim() && <CopyMarkdownButton text={markdown} />}
            {onReferenceToChat && m.body.trim() && (
              <ReferenceToChatButton messageId={m.id} targets={referenceTargets ?? []} onPick={onReferenceToChat} />
            )}
          </div>
        )}
        <Made tasks={tasks} />
      </li>
    );
  }
  return (
    <li className="ag-chat-item group flex flex-col items-end gap-1.5" data-chat-message="human" data-optimistic={optimistic?.status ?? undefined}>
      <FileList files={m.files} align="end" className="max-w-full sm:max-w-xl" />
      {m.body && (
        <div
          ref={bodyRef}
          data-chat-message-body=""
          data-sender={m.senderName}
          className={`max-w-full min-w-0 rounded-2xl border px-4 py-3 sm:max-w-xl ${optimistic?.status === "failed" ? "border-bad bg-fill" : "border-line bg-accent/5"} ${optimistic?.status === "sending" ? "nt-send" : ""}`}
        >
          <RichText text={m.body} className="text-sm" />
        </div>
      )}
      {optimistic ? (
        <div className="flex h-6 flex-wrap items-center justify-end gap-2 text-xs" data-chat-status={optimistic.status}>
          {optimistic.status === "sending" ? (
            <span className="inline-flex items-center gap-1 whitespace-nowrap text-dim">
              <Loader2 size={12} className="shrink-0 animate-spin motion-reduce:animate-none" aria-hidden />
              {t("agents.chat.status.sending")}
            </span>
          ) : (
            <>
              <span className="inline-flex items-center gap-1 whitespace-nowrap text-bad" title={optimistic.error}>
                <CircleAlert size={12} className="shrink-0" aria-hidden />
                {t("agents.chat.status.failed")}
              </span>
              {onRetryOptimistic && (
                <button
                  type="button"
                  onClick={onRetryOptimistic}
                  className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 font-medium text-ink outline-none hover:bg-fill focus-visible:ring-2 focus-visible:ring-accent"
                  data-chat-optimistic-retry=""
                >
                  <RotateCcw size={12} aria-hidden />
                  {t("connectors.retry")}
                </button>
              )}
              {onRefillOptimistic && (
                <button
                  type="button"
                  onClick={onRefillOptimistic}
                  className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-dim outline-none hover:bg-fill hover:text-ink focus-visible:ring-2 focus-visible:ring-accent"
                  data-chat-optimistic-refill=""
                >
                  {t("agents.chat.refill")}
                </button>
              )}
            </>
          )}
        </div>
      ) : (
        humanState && (
          <div className="flex h-5 flex-wrap items-center justify-end gap-2 text-xs" data-chat-status={humanState.status}>
            {humanState.direct && (
              <span className="inline-flex items-center gap-1 whitespace-nowrap text-ink" data-chat-direct>
                <Zap size={12} className="shrink-0 text-accent" aria-hidden />
                {t("agents.chat.status.direct")}
              </span>
            )}
            {humanState.status === "processing" && (
              <>
                {quotaBlocked ? (
                  <span className="inline-flex items-center gap-1 whitespace-nowrap font-medium text-bad" data-chat-blocked>
                    <CircleAlert size={12} className="shrink-0" aria-hidden />
                    {t("agents.quota.exhausted")}
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1 whitespace-nowrap font-medium text-accent" data-chat-processing>
                    <Loader2 size={12} className="shrink-0 animate-spin motion-reduce:animate-none" aria-hidden />
                    {t("agents.chat.status.processing")}
                  </span>
                )}
                {onRecallProcessing && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={onRecallProcessing}
                    className="inline-flex h-5 items-center gap-1 rounded-md px-1.5 font-medium whitespace-nowrap text-link transition-colors outline-none hover:bg-fill focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50"
                    data-chat-recall-processing=""
                  >
                    <Undo2 size={12} className="shrink-0" aria-hidden />
                    {t("agents.chat.recallEdit")}
                  </button>
                )}
              </>
            )}
            {humanState.status === "queued" && (
              <span className="inline-flex items-center gap-1 whitespace-nowrap text-warn tabular-nums" data-chat-queued>
                <ListEnd size={12} className="shrink-0" aria-hidden />
                {humanState.queuePosition
                  ? t("agents.chat.status.queuedAt", { position: humanState.queuePosition })
                  : t("agents.chat.queued")}
              </span>
            )}
            {humanState.status === "merged" && (
              <span className="inline-flex items-center gap-1 whitespace-nowrap text-dim" data-chat-merged>
                <CornerDownRight size={12} className="shrink-0" aria-hidden />
                {t("agents.chat.status.merged")}
              </span>
            )}
            {humanState.status === "done" && (
              <span className="inline-flex items-center gap-1 whitespace-nowrap text-dim" data-chat-done>
                <Check size={12} className="shrink-0 text-good" aria-hidden />
                {t("agents.chat.status.done")}
              </span>
            )}
          </div>
        )
      )}
      {/* What was done for it until another message took its place. */}
      {!!m.activity?.length && (
        <div className="w-full space-y-1" data-chat-stopped>
          <span className="block h-5 text-xs text-dim">{t("agents.chat.stopped")}</span>
          <ChatProcessLog tools={m.activity} active={false} />
        </div>
      )}
      {(onRewind || (onReferenceToChat && m.body.trim()) || (branch && branch.total > 1)) && (
        <div className="flex h-8 items-center justify-end gap-1">
          {(onRewind || (onReferenceToChat && m.body.trim())) && (
            <div className="flex h-8 items-center opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100 touch:opacity-100">
              {onQuote && m.body.trim() && (
                <IconButton
                  label={t("agents.chat.quote")}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={quoteSelf}
                  className="size-8 rounded-lg"
                  data-chat-quote=""
                >
                  <TextQuote size={16} />
                </IconButton>
              )}
              {onReferenceToChat && m.body.trim() && (
                <ReferenceToChatButton messageId={m.id} targets={referenceTargets ?? []} onPick={onReferenceToChat} compact />
              )}
              {onRewind && (
                <IconButton
                  label={t("agents.chat.rewind")}
                  disabled={busy}
                  onClick={onRewind}
                  className="size-8 rounded-lg"
                  data-chat-rewind=""
                >
                  <Undo2 size={15} />
                </IconButton>
              )}
            </div>
          )}
          {branch && branch.total > 1 && (
            <div className="inline-flex h-7 items-center gap-0.5 text-xs text-dim" data-chat-branch="">
              <button
                type="button"
                disabled={busy || !onSwitchBranch || branch.index <= 1}
                aria-label={t("agents.chat.branchPrev")}
                title={t("agents.chat.branchPrev")}
                onClick={() => {
                  const prevId = branch.branchIds[branch.index - 2];
                  if (prevId) onSwitchBranch?.(prevId);
                }}
                className="inline-flex size-6 items-center justify-center rounded-md transition-colors outline-none hover:bg-fill hover:text-ink focus-visible:ring-2 focus-visible:ring-accent disabled:pointer-events-none disabled:opacity-35"
                data-chat-branch-prev=""
              >
                <ChevronLeft size={14} aria-hidden />
              </button>
              <span className="min-w-8 text-center whitespace-nowrap tabular-nums select-none" data-chat-branch-indicator="">
                {branch.index} / {branch.total}
              </span>
              <button
                type="button"
                disabled={busy || !onSwitchBranch || branch.index >= branch.total}
                aria-label={t("agents.chat.branchNext")}
                title={t("agents.chat.branchNext")}
                onClick={() => {
                  const nextId = branch.branchIds[branch.index];
                  if (nextId) onSwitchBranch?.(nextId);
                }}
                className="inline-flex size-6 items-center justify-center rounded-md transition-colors outline-none hover:bg-fill hover:text-ink focus-visible:ring-2 focus-visible:ring-accent disabled:pointer-events-none disabled:opacity-35"
                data-chat-branch-next=""
              >
                <ChevronRight size={14} aria-hidden />
              </button>
            </div>
          )}
        </div>
      )}
      <Made tasks={tasks} />
    </li>
  );
}, (a, b) =>
  a.message === b.message &&
  a.tasks === b.tasks &&
  a.talks === b.talks &&
  a.busy === b.busy &&
  a.quotaBlocked === b.quotaBlocked &&
  a.optimistic === b.optimistic &&
  a.branch?.index === b.branch?.index &&
  a.branch?.total === b.branch?.total &&
  a.branch?.branchIds.join(",") === b.branch?.branchIds.join(",") &&
  a.humanState?.status === b.humanState?.status &&
  a.humanState?.queuePosition === b.humanState?.queuePosition &&
  a.humanState?.direct === b.humanState?.direct &&
  a.humanState?.mergedCount === b.humanState?.mergedCount &&
  a.replyInfo?.settledCount === b.replyInfo?.settledCount &&
  a.replyInfo?.target === b.replyInfo?.target &&
  Boolean(a.onRewind) === Boolean(b.onRewind) &&
  Boolean(a.onSwitchBranch) === Boolean(b.onSwitchBranch) &&
  Boolean(a.onQuote) === Boolean(b.onQuote) &&
  Boolean(a.onReferenceToChat) === Boolean(b.onReferenceToChat) &&
  a.referenceTargets === b.referenceTargets &&
  Boolean(a.onRecallProcessing) === Boolean(b.onRecallProcessing) &&
  Boolean(a.onRetryOptimistic) === Boolean(b.onRetryOptimistic) &&
  Boolean(a.onRefillOptimistic) === Boolean(b.onRefillOptimistic));

function ChatTaskRows({ tasks, className }: { tasks: AgentTaskInfo[]; className: string }) {
  const { openTask, allAgents } = useAgentSpace();
  const row = (x: AgentTaskInfo) => {
    const who = allAgents.find((a) => a.id === (x.assigneeAgentId ?? x.assigneeAgentIds[0]));
    const reportedAt = lastSign(x);
    return (
      <li key={x.id} data-chat-task-row={x.id}>
        <button
          type="button"
          onClick={() => openTask(x.id)}
          className="flex h-16 w-full flex-col justify-center gap-0.5 overflow-hidden px-3.5 text-left outline-none hover:bg-fill focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset"
        >
          <div className="flex w-full min-w-0 items-center gap-2">
            {who && <AgentMark kind={who.kind} size={18} agent={who} />}
            <span className="min-w-0 flex-1 truncate text-sm font-medium text-ink" title={x.title}>
              {x.title}
            </span>
            <StatusText status={x.status} reviewing={isReviewing(x, allAgents)} className={`${TASK_STATUS_COL} text-xs`} />
          </div>
          <div className="flex w-full min-w-0 items-center gap-2 text-xs text-dim">
            {who && (
              <span className="max-w-32 shrink-0 truncate font-medium" title={who.name}>
                {who.name}
              </span>
            )}
            {x.progressNote && (
              <span className="min-w-0 flex-1 truncate" title={x.progressNote}>
                {x.progressNote}
              </span>
            )}
            <span className="ml-auto shrink-0 whitespace-nowrap tabular-nums">
              {reportedAt ? <Ago at={reportedAt} /> : t("agents.noReport")}
            </span>
          </div>
          <TaskProgress task={x} />
        </button>
      </li>
    );
  };
  return (
    <ul className={`ag-scroll min-h-0 divide-y divide-line overflow-y-auto overscroll-contain ${className}`} data-chat-tasks-list="">
      {tasks.map(row)}
    </ul>
  );
}

/** Complete task list for the current conversation. */
function ChatTasksPanel({ tasks, onClose }: { tasks: AgentTaskInfo[]; onClose: () => void }) {
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className={HEAD}>
        <ListTodo size={16} className="shrink-0 text-dim" aria-hidden />
        <h2 className="min-w-0 flex-1 truncate text-sm font-semibold">{t("agents.chat.tasksPanel")}</h2>
        <span className="shrink-0 text-xs text-dim tabular-nums">{tasks.length}</span>
        <IconButton label={t("agents.chat.tasksCollapse")} onClick={onClose} className="size-8 rounded-lg" data-chat-tasks-close="">
          <PanelRightClose size={16} />
        </IconButton>
      </div>
      <div className="flex min-h-0 flex-1 flex-col p-2">
        {tasks.length === 0 ? (
          <p className="px-4 py-6 text-center text-xs text-dim">{t("agents.chat.tasksEmpty")}</p>
        ) : (
          <ChatTaskRows tasks={tasks} className="rounded-xl border border-line bg-card" />
        )}
      </div>
    </div>
  );
}

export function ChatApprovals({ tasks, pending, onOpen, onApprove }: {
  tasks: AgentTaskInfo[];
  pending: boolean;
  onOpen: (id: string) => void;
  onApprove: (id: string) => void;
}) {
  return tasks.filter((task) => task.status === "proposed").map((task) => (
    <li key={task.id} className="min-w-0 space-y-1 border-t border-line pt-3" data-chat-approval={task.id}>
      <div className="flex h-9 min-w-0 items-center gap-3">
        <button type="button" onClick={() => onOpen(task.id)} title={task.title}
          className="h-8 min-w-0 flex-1 truncate rounded-lg text-left text-sm font-medium text-ink hover:text-link focus-visible:ring-2 focus-visible:ring-accent">
          {task.title}
        </button>
        <Button small className="shrink-0 whitespace-nowrap" disabled={pending} onClick={() => onApprove(task.id)}>
          {t("agents.task.approve")}
        </Button>
      </div>
      <p className="text-sm text-dim [overflow-wrap:anywhere]">
        {t("agents.task.proposalReason", { name: task.createdByName || t("agents.someone") })}
      </p>
    </li>
  ));
}

/** The tasks an answer made: whose they are, why, and how they stand. */
function Made({ tasks }: { tasks: AgentTaskInfo[] }) {
  const { openTask, allAgents, tasks: liveTasks } = useAgentSpace();
  if (!tasks.length) return null;
  return (
    <ul className={`${cardClass} w-full divide-y divide-line overflow-hidden`} data-chat-tasks={tasks.length}>
      {tasks.map((item) => {
        const x = liveTasks.find((t) => t.id === item.id) ?? item;
        const who = allAgents.find((a) => a.id === (x.assigneeAgentId ?? x.assigneeAgentIds[0]));
        return (
          <li key={x.id}>
            <button
              type="button"
              onClick={() => openTask(x.id)}
              className="flex h-16 w-full items-center gap-3 px-4 text-left outline-none hover:bg-fill focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset"
            >
              {who && <AgentMark kind={who.kind} size={20} agent={who} />}
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm font-medium" title={x.title}>
                  {x.title}
                </span>
                <span className="flex min-w-0 items-center gap-2 text-xs text-dim" title={x.dispatchNote ?? undefined}>
                  {who?.name && <span className="shrink-0 truncate">{who.name}</span>}
                  {x.dispatchNote && <span className="min-w-0 flex-1 truncate">{x.dispatchNote}</span>}
                </span>
              </span>
              <StatusText status={x.status} reviewing={isReviewing(x, allAgents)} className={`${TASK_STATUS_COL} text-xs`} />
            </button>
          </li>
        );
      })}
    </ul>
  );
}

/** Compact changed-files summary card with +/- line counts and quick Review button. */
const ChangedFilesSummary = memo(function ChangedFilesSummary({
  files,
  onOpenFile,
  onReview,
}: {
  files: WorkspaceChangesResponse["files"];
  onOpenFile: (target: FileLinkTarget) => void;
  onReview: () => void;
}) {
  const [open, setOpen] = useState(false);
  const added = files.reduce((n, f) => n + (f.additions ?? 0), 0);
  const deleted = files.reduce((n, f) => n + (f.deletions ?? 0), 0);
  return (
    <li className="ag-chat-item overflow-hidden rounded-xl border border-line bg-card" data-chat-changed-files>
      <div className="flex h-11 items-center gap-2 px-3.5">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          className="flex min-w-0 flex-1 items-center gap-2 text-left text-xs text-ink outline-none focus-visible:ring-2 focus-visible:ring-accent"
        >
          <span className="truncate font-medium">{t("agents.chat.changed", { count: files.length })}</span>
          {(added > 0 || deleted > 0) && (
            <span className="shrink-0 font-mono tabular-nums">
              {added > 0 && <span className="text-good">+{added}</span>}
              {deleted > 0 && <span className="ml-1 text-bad">-{deleted}</span>}
            </span>
          )}
          <ChevronRight size={14} className={`shrink-0 text-dim transition-transform ${open ? "rotate-90" : ""}`} aria-hidden />
        </button>
        <button
          type="button"
          onClick={onReview}
          className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg border border-line bg-canvas px-2.5 text-xs font-medium text-ink transition-colors outline-none hover:bg-fill focus-visible:ring-2 focus-visible:ring-accent"
        >
          <FileDiff size={13} aria-hidden />
          <span>{t("agents.chat.reviewChanges")}</span>
        </button>
      </div>
      {open && (
        <ul className="divide-y divide-line border-t border-line bg-canvas">
          {files.map((f) => (
            <li key={f.path}>
              <button
                type="button"
                onClick={() => onOpenFile({ path: f.path })}
                className="flex h-9 w-full items-center gap-2 px-3.5 text-left text-xs transition-colors outline-none hover:bg-fill focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset"
              >
                <FileTypeIcon path={f.path} className="w-6" />
                <span className="min-w-0 flex-1 truncate font-mono text-ink" title={f.path}>
                  {f.path}
                </span>
                <span className="shrink-0 font-mono text-xs tabular-nums">
                  {(f.additions ?? 0) > 0 && <span className="text-good">+{f.additions}</span>}
                  {(f.deletions ?? 0) > 0 && <span className="ml-1 text-bad">-{f.deletions}</span>}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </li>
  );
});
