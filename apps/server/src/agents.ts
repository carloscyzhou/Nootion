import { createHash, randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, like, lt, ne, notInArray, or, sql } from "drizzle-orm";
import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  ACTIVITY_THROTTLE,
  agentKindOf,
  AGENT_LIMITS,
  AGENT_TOOL_USE_LIMITS,
  CHAT_WAKEUP_PREFIX,
  chosenModel,
  CLAUDE_CODE_MODELS,
  CONTEXT_PACK_DEFAULTS,
  lastTools,
  leanJson,
  measuredContextTokens,
  modelCatalog,
  modelToRun,
  MAX_SAME_REASON_BLOCK_CYCLES,
  redactSecrets,
  TASK_STALLED_MS,
  TASKS_AT_ONCE,
  TOOLS_KEPT,
  AGENT_SECURITY_BOUNDARY,
  AGENT_TOKEN_PREFIX,
  atLeast,
  isApiKeyAccountLabel,
  isQuotaThresholdReached,
  planWithoutApiKeyWindows,
  parseRunnerAccountProxy,
  sanitizeRunnerAccountProxy,
  quotaLow,
  quotaOut,
  sanitizeAgentText,
  sanitizeSensitiveText,
  choiceOptionLabels,
  normalizeChoices,
  readAgentChoices,
  tIn,
  WORKSPACE_ROLE_TO_PAGE_ROLE,
  type AgentBudget,
  type AgentDispatchQuotaFloor,
  type AgentDispatchQuotaThreshold,
  type AgentPresets,
  type AgentCliAccount,
  type AgentContextPack,
  type ContextPackSectionHashes,
  type AgentConversation,
  type AgentEventInfo,
  type AgentFile,
  type AgentEventType,
  type AgentHeartbeatInput,
  type AgentInfo,
  type AgentJoinInput,
  type AgentJoinResponse,
  type AgentKind,
  type AgentMessageInfo,
  type AgentOverrides,
  type AgentPlan,
  type RunnerAccountActionInput,
  type RunnerAccountDesiredAction,
  type RunnerAccountInfo,
  type RunnerAccountSyncInput,
  type RunnerAccountProxyUpdateInput,
  type RunnerAccountThresholdInput,
  type AgentProfileInput,
  type AgentProject,
  type AgentProjectInput,
  type AgentProjectUpdate,
  type AgentQuestion,
  type AgentQuota,
  type AgentQuotaProbe,
  type AgentRegisterInput,
  type AgentScope,
  type AgentSharedAccount,
  type TaskCompletionSummary,
  type TaskContinuationMode,
  type TaskContinueInput,
  type TaskExecutionRound,
  type TaskRelationCreateInput,
  type TaskRelationInfo,
  type TaskRelationType,
  type TaskRevision,
  type TaskReworkInput,
  type TaskSteerInput,
  type AgentSpawnInput,
  type AgentStatus,
  type AgentStreamPushEvent,
  type AgentChatTalkInfo,
  type AgentTalkInfo,
  type AgentTaskInfo,
  type AgentTaskStatus,
  type AgentToolUse,
  type AgentUnresponsiveInfo,
  type AgentWhoamiResponse,
  type AgentWork,
  type CreateAgentTokenInput,
  type Locale,
  type MessageSendInput,
  type SpaceAgentSettings,
  type SpaceAgentSettingsInput,
  type TaskAcceptHandoffInput,
  type TaskBlockInput,
  type TaskClaimInput,
  type TaskCreateInput,
  type TaskHandoff,
  type TaskHandoffInput,
  type TaskProposeInput,
  type TaskReviewInput,
  type TaskSubmitInput,
  type TaskUnblockInput,
  type TaskUpdateByHumanInput,
  type TaskActivityInput,
  type TaskUpdateProgressInput,
  type UsedInput,
  type UpdateAgentByHumanInput,
  type WorkspaceRole,
  type RunnerAccountState,
  CHAT_WORK,
  isBuiltInCli,
  isKnownKind,
  isChatWork,
  unanswered,
  chatTurnOf,
} from "@nootion/shared";
import { addUsage, usageList, usedIn } from "./agent-usage.js";
import { accountIdOfMembers, recordQuotaSnapshots } from "./agent-insights.js";
import {
  CHAT_THREAD,
  CHAT_WAKEUP_MAX_BLOCKED,
  CHAT_WAKEUP_MAX_REVIEW,
  CHAT_WAKEUP_MAX_UNRESPONSIVE,
  chatReceiptId,
  chatWakeupId,
  chatWakeupTaskPrefix,
  formatChatTaskReceipt,
  type ChatReceiptStatus,
} from "./agent-chats.js";
import { PLAN_THREAD } from "./agent-plans.js";
import { agentFilesOf, toAgentFile } from "./agent-files.js";
import { currentTokenScope, outsideTokenScope, type TokenScope } from "./api-tokens.js";
import { hashToken, newToken } from "./auth/tokens.js";
import type { ProseMirrorNode } from "./collab.js";
import {
  agentChatArchives,
  agentChats,
  agentTaskChats,
  agentTaskRelations,
  agentComputers,
  agentEvents,
  agentIdempotencyKeys,
  agentIdentities,
  agentMessages,
  agentProjectMembers,
  agentProjects,
  agents,
  agentTasks,
  agentTaskTools,
  personalRunners,
  runnerAccounts,
  attachments,
  comments,
  commentThreads,
  memoryEntries,
  pages,
  spaceAgentSettings,
  effectiveWorkspaceMembers,
  users,
  workspaces,
  type StoredQuestion,
} from "./db/schema.js";
import { HttpError, notFound } from "./http.js";
import { pendingCleanupsForAgents, rememberChatCliSession } from "./cli-session-cleanups.js";
import { toMarkdown } from "./markdown.js";
import { requestedSkillsOf } from "./skills.js";
import { avatarUrl } from "./users.js";
import { getPageRole, getWorkspaceRole, memberWorkspaceIds } from "./permissions.js";

export type AgentCaller =
  | {
      type: "agent";
      agentId: string;
      userId: string;
      spaceId: string;
      name: string;
    }
  | {
      type: "human";
      userId: string;
      userName: string;
      spaceRole: WorkspaceRole;
      /** The personal token the call is made with, outside of any app known as an agent. */
      tokenId?: string;
    };

/** How long a conversation is there after its last call: it sends no heartbeats, and thinks for long while it works. */
const CONVERSATION_SEC = { waiting: 180, idle: 600, working: 1800 };
/** A conversation gone for this long, with nothing left to do, is taken off the list. */
const CONVERSATION_KEPT_MS = 24 * 3600_000;
/** What agent_wait already told an agent is told again after this long, should the answer have been lost. */
const TELL_AGAIN_MS = 10 * 60_000;

const SAME_TREE = "It worked on this under the same agent: the agent above it, one from elsewhere, or a person must review it.";

const REGISTER_FIRST =
  "Only an agent can do this. Call agent_register (your name, the project) to join as one, then pass the agent_id it answers as as_agent in every agent tool.";

/** Who looks at the agents' work: a person, or an agent for them. `all`: also what is other people's, asked for on purpose. */
export interface AgentViewer {
  userId: string;
  agentId?: string;
  all?: boolean;
}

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

/** What command lines do goes into the log of events in one entry for so long; the task itself shows it at once. */
const ACTIVITY_LOGGED_EVERY_MS = 2 * 60_000;

/** Reads the stored dispatch floors of an identity or runner account. */
function thresholdRecord(
  row:
    | {
        dispatchQuotaFloorEnabled?: boolean | null;
        dispatchQuotaFloorPercent?: number | null;
        dispatchQuotaFloors?: AgentDispatchQuotaFloor[] | null;
      }
    | null
    | undefined,
): AgentDispatchQuotaThreshold {
  const floors = Array.isArray(row?.dispatchQuotaFloors) ? row.dispatchQuotaFloors : [];
  return {
    enabled: Boolean(row?.dispatchQuotaFloorEnabled),
    minRemainingPercent: row?.dispatchQuotaFloorPercent ?? 15,
    ...(floors.length ? { floors } : {}),
  };
}

/** Clamps a threshold payload before it is written. */
function savedThreshold(input: AgentDispatchQuotaThreshold) {
  const floors = (input.floors ?? []).slice(0, 16).map((floor) => ({
    name: floor.name.trim().slice(0, 40),
    minutes: floor.minutes,
    minRemainingPercent: Math.max(0, Math.min(95, Math.round(floor.minRemainingPercent))),
  }));
  const pct = Math.max(0, Math.min(95, Math.round(input.minRemainingPercent)));
  return {
    dispatchQuotaFloorEnabled: Boolean(input.enabled),
    dispatchQuotaFloorPercent: floors.length ? Math.min(...floors.map((floor) => floor.minRemainingPercent)) : pct,
    dispatchQuotaFloors: floors.length ? floors : null,
  };
}

/** As lists show a task. What only its own page shows makes up most of it (up to 100 KB and more), and lists are asked for at every change. */
export const briefTask = (task: AgentTaskInfo): AgentTaskInfo => ({
  ...task,
  brief: true,
  description: "",
  acceptanceCriteria: "",
  handoff: null,
  handoffNote: null,
  completionSummary: null,
  revisions: [],
  rounds: task.rounds?.map((round) => ({ ...round, commits: [], filesChanged: [], testResult: null, resultSummary: null, reviewComment: null })),
});

export function createAgentCollaboration(app: FastifyInstance) {
  const { db } = app;
  const subscribers = new Set<StreamSubscriber>();
  const actionWindows = new Map<string, number[]>();
  const pushBuffer: AgentStreamPushEvent[] = [];
  /** Why a task isn't found here: it is in another space the caller reaches, or nowhere they can see. */
  const noTask = (id: string) => {
    const spaceId = db.select({ s: agentTasks.spaceId }).from(agentTasks).where(eq(agentTasks.id, id)).get()?.s;
    if (spaceId && currentTokenScope()?.workspaceIds.includes(spaceId)) return new HttpError(404, "other_space", `Task "${id}" is in another space: pass its space id, ${spaceId}.`);
    return new HttpError(404, "task_not_found", `There is no task "${id}" in this space. Take the id from task_list; a task may also be in a space this connection doesn't reach.`);
  };
  /** What agent_wait told each agent, and when. */
  const told = new Map<string, Map<string, number>>();
  const scopes = new Map<string, AgentScope>();
  /** An identity's scope, which never changes. */
  const scopeOf = (identityId: string): AgentScope => {
    let scope = scopes.get(identityId);
    if (!scope) {
      scope = db.select({ scope: agentIdentities.scope }).from(agentIdentities).where(eq(agentIdentities.id, identityId)).get()?.scope ?? "global";
      scopes.set(identityId, scope);
    }
    return scope;
  };
  /** Whose an agent is, and which agent made it: neither ever changes. */
  const origins = new Map<string, { ownerUserId: string; parentId: string | null }>();
  const originOf = (agentId: string) => {
    let origin = origins.get(agentId);
    if (!origin) {
      const row = db
        .select({ ownerUserId: agents.ownerUserId, parentId: agentIdentities.parentAgentId })
        .from(agents)
        .leftJoin(agentIdentities, eq(agentIdentities.id, agents.identityId))
        .where(eq(agents.id, agentId))
        .get();
      if (!row) return null;
      origins.set(agentId, (origin = row));
    }
    return origin;
  };
  const ownerOf = (agentId: string | null | undefined): string | null => (agentId ? (originOf(agentId)?.ownerUserId ?? null) : null);
  const parentOf = (agentId: string): string | null => originOf(agentId)?.parentId ?? null;
  /** The agents an agent was made by: its own maker first. */
  const ancestorsOf = (agentId: string): string[] => {
    const parent = parentOf(agentId);
    return parent ? [parent, ...ancestorsOf(parent)] : [];
  };
  const rootOf = (agentId: string) => ancestorsOf(agentId).at(-1) ?? agentId;
  /** Work stays unseen by those who had a part in it: nobody reviews what was done under the same agent, but the ones above. */
  const barredFromReview = (reviewerId: string, authorId: string | null) =>
    !!authorId && (reviewerId === authorId || (rootOf(reviewerId) === rootOf(authorId) && !ancestorsOf(authorId).includes(reviewerId)));

  const userNameOf = (userId: string) => db.select({ name: users.name }).from(users).where(eq(users.id, userId)).get()?.name ?? "";
  const identityOf = (identityId: string) => db.select().from(agentIdentities).where(eq(agentIdentities.id, identityId)).get();
  const quotaOf = (agent: Pick<typeof agents.$inferSelect, "identityId">) => identityOf(agent.identityId)?.quota ?? null;
  const agentRow = (agentId: string | null | undefined) => (agentId ? db.select().from(agents).where(eq(agents.id, agentId)).get() : undefined);
  // Begun anywhere, so that a restart doesn't give the numbers of before again.
  let pushSeqCounter = Math.floor(Math.random() * 900_000);
  let watchdogTimer: NodeJS.Timeout | null = null;
  let stopped = false;

  const lastMessageSeq = () => (db.$client.prepare("SELECT COALESCE(MAX(seq), 0) AS m FROM agent_messages").get() as { m: number }).m;

  /**
   * The number of an event that is no message: after the last message and before the next one. Numbered like messages,
   * it would take the number of one to come, which clients would then drop as already seen.
   */
  function betweenMessages(): number {
    pushSeqCounter = (pushSeqCounter % 999_999) + 1;
    return lastMessageSeq() + pushSeqCounter / 1_000_000;
  }

  function notifySpaceUi(spaceId: string) {
    app.liveEvents?.notifyAgentsChanged(spaceId);
  }

  function emitPush(
    event: Omit<AgentStreamPushEvent, "seq" | "cursor" | "createdAt"> & { seq?: number; createdAt?: string },
  ): AgentStreamPushEvent {
    const seq = event.seq ?? betweenMessages();
    const full: AgentStreamPushEvent = {
      ...event,
      seq,
      cursor: `seq:${Math.floor(seq)}`,
      createdAt: event.createdAt ?? new Date().toISOString(),
    };
    pushBuffer.push(full);
    if (pushBuffer.length > 2000) pushBuffer.splice(0, pushBuffer.length - 2000);
    for (const sub of subscribers) {
      if (sub.spaceId !== full.spaceId) continue;
      if (full.targetAgentId && sub.agentId && sub.agentId !== full.targetAgentId) continue;
      if (sub.agentId && !mayHear(sub.agentId, full)) continue;
      try {
        sub.send(full);
      } catch {
        // Disconnected socket; cleaned up on close.
      }
    }
    notifySpaceUi(full.spaceId);
    return full;
  }

  // --- What waits for people, told on their phones and browsers ---

  const notifiedAt = new Map<string, number>();
  /** Tells someone of a task, in their language. The same thing isn't told again for ten minutes. */
  function notify(userId: string, about: { tag: string; spaceId: string; taskId: string | null }, text: (locale: Locale) => { title: string; body: string }) {
    const person = db.select({ locale: users.locale, disabled: users.disabled }).from(users).where(eq(users.id, userId)).get();
    if (!person || person.disabled) return;
    const { title, body } = text(person.locale as Locale);
    const [now, key] = [Date.now(), `${userId} ${about.tag} ${body}`];
    for (const [k, at] of notifiedAt) if (now - at > 10 * 60_000) notifiedAt.delete(k);
    if (notifiedAt.has(key)) return;
    notifiedAt.set(key, now);
    const url = `/agents?${new URLSearchParams({ space: about.spaceId, ...(about.taskId ? { task: about.taskId } : {}) })}`;
    void app.notifier.push(userId, { title: title.slice(0, 150), body: body.slice(0, 500), url, tag: about.tag });
  }

  const notifyBlocked = (task: TaskRow, reason: string) =>
    notify(task.ownerUserId, { tag: `task:${task.id}`, spaceId: task.spaceId, taskId: task.id }, (locale) => ({ title: tIn(locale, "push.blocked", { task: task.title }), body: reason }));

  /** A question no agent answers waits for the person whose task it is, or whose agent asks. */
  function notifyQuestion(row: typeof agentMessages.$inferSelect) {
    const task = row.taskId ? db.select().from(agentTasks).where(eq(agentTasks.id, row.taskId)).get() : undefined;
    const userId = task?.ownerUserId || ownerOf(row.fromAgentId);
    if (!userId) return;
    const name = (row.fromAgentId && agentRow(row.fromAgentId)?.name) || "Nootion";
    notify(userId, { tag: `question:${row.id}`, spaceId: row.spaceId, taskId: row.taskId }, (locale) => ({
      title: tIn(locale, "push.question", { name }),
      body: [task?.title, row.body, row.question?.options.join(" / ")].filter(Boolean).join("\n"),
    }));
  }

  // --- Whose is what: people see and command their own agents ---

  /** The people a task is about: whose it is, whose agents are on it, and those of the task it is a part of. */
  function peopleOf(task: TaskRow, withInvited = true, depth = 0): Set<string> {
    const on = [task.assigneeAgentId, ...task.assigneeAgentIds, task.reviewerAgentId, task.lastSubmittedByAgentId, task.pendingHandoffToAgentId];
    const people = new Set([task.ownerUserId, task.assignedUserId ?? "", ...[...on, ...(withInvited ? task.invitedAgentIds : [])].map((id) => ownerOf(id) ?? "")]);
    const parent = task.parentTaskId && depth < 10 ? db.select().from(agentTasks).where(eq(agentTasks.id, task.parentTaskId)).get() : undefined;
    if (parent && parent.spaceId === task.spaceId) for (const id of peopleOf(parent, withInvited, depth + 1)) people.add(id);
    people.delete("");
    return people;
  }

  const concerns = (userId: string, task: TaskRow) => peopleOf(task).has(userId);
  const taskConcerns = (userId: string, taskId: string) => {
    const task = db.select().from(agentTasks).where(eq(agentTasks.id, taskId)).get();
    return !!task && concerns(userId, task);
  };

  /** Given to nobody, and offered to nobody: for whoever claims it first. */
  const isOpen = (task: TaskRow) => !task.assigneeAgentId && !task.assigneeAgentIds.length && !task.invitedAgentIds.length;

  /** Whether an open task is there for an agent: only of its own person. */
  const openFor = (agent: AgentRow, task: TaskRow) =>
    isOpen(task) && !task.assignedUserId && !parentOf(agent.id) && !isRemoved(task.projectId, agent.id) && agent.ownerUserId === task.ownerUserId;

  /** Whether a message is for a person, or their agents, to read. */
  function messageFor(
    viewer: AgentViewer,
    m: Pick<typeof agentMessages.$inferSelect, "fromType" | "fromUserId" | "fromAgentId" | "toAgentId" | "mentions" | "taskId">,
    isConcerned = taskConcerns,
  ): boolean {
    const { userId } = viewer;
    if (m.fromUserId === userId || [m.fromAgentId, m.toAgentId, ...m.mentions].some((id) => ownerOf(id) === userId)) return true;
    if (m.taskId) return isConcerned(userId, m.taskId);
    if (m.toAgentId || m.mentions.length) return false;
    // Said to everyone by a person: people read it; agents listen to their own person.
    return m.fromType === "system" || (m.fromType === "human" && !viewer.agentId);
  }

  /** Whether an agent's stream tells it of an event: not of other people's work. */
  function mayHear(agentId: string, event: Pick<AgentStreamPushEvent, "type" | "message" | "taskId">): boolean {
    const userId = ownerOf(agentId);
    if (!userId || event.type === "agent_status") return false;
    // Asked of it by its own person.
    if (event.type === "refresh_plan" || event.type === "chat_abort") return true;
    if (event.message) return messageFor({ userId, agentId }, event.message);
    if (!event.taskId) return false;
    const task = db.select().from(agentTasks).where(eq(agentTasks.id, event.taskId)).get();
    return !!task && (concerns(userId, task) || openFor(agentRow(agentId)!, task));
  }

  /** Writes down that someone was refused, and says why. */
  function refused(
    spaceId: string,
    caller: AgentCaller | { type: "human"; userId: string },
    action: string,
    error: HttpError,
    about: { agentId?: string; taskId?: string } = {},
  ): HttpError {
    logEvent(spaceId, "access_refused", {
      agentId: caller.type === "agent" ? caller.agentId : null,
      actorUserId: caller.type === "human" ? caller.userId : null,
      taskId: about.taskId ?? null,
      payload: { action, code: error.code, ...(about.agentId ? { aboutAgentId: about.agentId, about: agentRow(about.agentId)?.name } : {}) },
    });
    return error;
  }

  const notYours = (what: string) => new HttpError(403, "not_yours", what);

  /** A task to do something about: only for those it is about, and, among people, who runs the space. */
  function taskFor(caller: AgentCaller, spaceId: string, taskId: string, action: string): TaskRow {
    const task = db.select().from(agentTasks).where(and(eq(agentTasks.id, taskId), eq(agentTasks.spaceId, spaceId))).get();
    if (!task) throw noTask(taskId);
    // Shared space members have read-only access to task status and allowed results; never mutate, chat, control, or review.
    if (["task_read", "message_thread", "agent_events", "task_relations_read"].includes(action)) {
      if (caller.type === "human") return task;
      if (concerns(caller.userId, task)) return task;
    }
    if (task.projectId && ["task_pause", "task_resume", "task_unblock", "task_block"].includes(action)) {
      requireReachable(caller, spaceId, task.assigneeAgentId, action);
    }
    if (concerns(caller.userId, task) || (!task.projectId && caller.type === "human" && caller.spaceRole === "owner")) return task;
    const agent = caller.type === "agent" ? agentRow(caller.agentId) : undefined;
    if (agent && openFor(agent, task)) return task;
    throw refused(spaceId, caller, action, notYours(`This task is ${userNameOf(task.ownerUserId) || "someone else"}'s: they, or their agents, decide who takes part in it.`), { taskId });
  }

  /** Whether a person decides about a task: whose it is, or who runs the space. */
  const ownsTask = (caller: AgentCaller, task: TaskRow) =>
    caller.type === "human" && (!task.ownerUserId || task.ownerUserId === caller.userId || (!task.projectId && caller.spaceRole === "owner"));

  /**
   * The agents named for a task: only one's own are given it; for the others, their owner is
   * asked. An agent doesn't give work to one whose plan is used up, or nearly.
   */
  function shareOut(caller: AgentCaller, spaceId: string, ids: string[], already: string[] = []) {
    const [given, invited]: [string[], string[]] = [[], []];
    for (const id of new Set(ids)) {
      const agent = agentRow(id)!;
      if (agent.ownerUserId !== caller.userId && !already.includes(id)) {
        if (caller.type === "agent") throw refused(spaceId, caller, "task_assign", notYours("Choose your own agent."));
        invited.push(id);
        continue;
      }
      if (caller.type === "agent" && caller.agentId !== id && !already.includes(id)) requirePlan(agent);
      given.push(id);
    }
    return { given, invited };
  }

  /** Evaluates whether an agent identity's remaining plan quota has hit its enabled per-account dispatch threshold. */
  function thresholdOf(agent: Pick<AgentRow, "identityId">, now = new Date()) {
    const identity = identityOf(agent.identityId);
    return isQuotaThresholdReached(
      {
        plan: planWithoutApiKeyWindows(identity?.plan ?? null, identity?.plan?.account?.label),
        dispatchQuotaThreshold: thresholdRecord(identity),
      },
      now,
    );
  }

  /** An agent gives nothing new to one whose plan is used up, nearly used up, or at/below its dispatch threshold. */
  function requirePlan(agent: AgentRow, now = new Date()) {
    const quota = quotaOf(agent);
    if (quotaOut(quota) || quotaLow(quota, now)) {
      const [code, how] = quotaOut(quota) ? ["quota_exhausted", "is used up"] : ["quota_low", "is nearly used up: it only finishes what it has"];
      throw new HttpError(409, code!, `The plan of ${agent.name} ${how}${quota!.resetsAt ? ` until ${quota!.resetsAt}` : ""}. Give this to another agent, or later.`);
    }
    const threshold = thresholdOf(agent, now);
    if (threshold.blocked) {
      throw new HttpError(
        409,
        "quota_threshold_reached",
        `Remaining quota (${threshold.remaining}%) of ${agent.name} is at or below its dispatch threshold (${threshold.threshold}%). Give this to another agent, or wait for quota recovery.`,
      );
    }
  }

  /**
   * Whether this agent can take the task now. A refusal leaves the card as it was.
   * @param to Agent named to go on.
   * @param model Model named with the change; one the card had before is dropped where the next agent lacks it.
   */
  function assertCanTake(to: AgentRow, model: string | undefined) {
    if (to.revokedAt) throw new HttpError(409, "agent_gone", `${to.name} is no longer there.`);
    if (to.paused) throw new HttpError(409, "agent_paused", `${to.name} is paused.`);
    if (to.status === "offline") throw new HttpError(409, "agent_offline", `${to.name} is offline.`);
    if (!model || scopeOf(to.identityId) === "conversation") return;
    const catalog = catalogOf(identityOf(to.identityId));
    if (catalog?.models.length && !catalog.models.some((m) => m.id === model || m.aliases?.includes(model))) {
      throw new HttpError(400, "unknown_model", `${to.name} cannot run ${model}.`);
    }
  }

  /** Whether a task is new work for an agent, which it leaves while its plan is nearly used up: not one it is on, nor a part of that one. */
  function isNewTo(agentId: string, task: TaskRow): boolean {
    const on = (t: TaskRow | undefined) => t?.assigneeAgentId === agentId && ["claimed", "in_progress"].includes(t.status);
    return !on(task) && !(task.parentTaskId && on(db.select().from(agentTasks).where(eq(agentTasks.id, task.parentTaskId)).get()));
  }

  function requireReachable(caller: AgentCaller, spaceId: string, agentId: string | null | undefined, action: string) {
    if (!agentId || ownerOf(agentId) === caller.userId) return;
    throw refused(
      spaceId,
      caller,
      action,
      new HttpError(403, "invitation_needed", "Choose your own agent."),
      { agentId },
    );
  }

  /** Tells the owners of invited agents, who say yes or no in Nootion. */
  function tellInvited(caller: AgentCaller, task: TaskRow, agentIds: string[], now: Date) {
    for (const id of agentIds) {
      logEvent(task.spaceId, "task_invited", {
        agentId: caller.type === "agent" ? caller.agentId : null,
        actorUserId: caller.type === "human" ? caller.userId : null,
        taskId: task.id,
        payload: { invitedAgentId: id, invited: agentRow(id)?.name, owner: userNameOf(ownerOf(id)!) },
        now,
      });
    }
  }

  /** The owner of an agent someone else's task is offered to says yes or no; also no, later, as long as it hasn't begun. */
  function answerInvitation(userId: string, spaceId: string, taskId: string, agentId: string, accept: boolean, now = new Date()): AgentTaskInfo {
    const task = db.select().from(agentTasks).where(and(eq(agentTasks.id, taskId), eq(agentTasks.spaceId, spaceId))).get();
    if (!task) throw noTask(taskId);
    const agent = agentRow(agentId);
    const invited = task.invitedAgentIds.includes(agentId);
    if (!agent || (!invited && !task.assigneeAgentIds.includes(agentId))) throw new HttpError(404, "no_invitation", "This task isn't offered to this agent.");
    if (agent.ownerUserId !== userId) {
      throw refused(spaceId, { type: "human", userId }, "answer_invitation", notYours("Only the agent's owner answers for it."), { agentId, taskId });
    }
    if (accept ? !invited : !invited && task.status !== "todo") throw new HttpError(409, "invalid_task_state", "This was answered already.");
    const invitedAgentIds = task.invitedAgentIds.filter((id) => id !== agentId);
    const assigneeAgentIds = accept ? [...task.assigneeAgentIds, agentId] : task.assigneeAgentIds.filter((id) => id !== agentId);
    const nobody = !assigneeAgentIds.length && !invitedAgentIds.length && task.status === "todo";
    const waiting = ["proposed", "todo"].includes(task.status);
    const updated = db
      .update(agentTasks)
      .set({
        invitedAgentIds,
        assigneeAgentIds,
        ...(waiting ? { assigneeAgentId: assigneeAgentIds.length === 1 ? assigneeAgentIds[0]! : null } : {}),
        // Left with nobody it isn't there for just anyone: whoever gave it decides anew.
        ...(nobody ? { status: "blocked" as const, blockedReason: `Invitation declined: ${agent.name}` } : {}),
        updatedAt: now,
        version: task.version + 1,
      })
      .where(eq(agentTasks.id, task.id))
      .returning()
      .get();
    logEvent(spaceId, accept ? "invitation_accepted" : "invitation_declined", { actorUserId: userId, taskId, payload: { invitedAgentId: agentId, invited: agent.name }, now });
    const giver = task.createdByType === "agent" ? task.createdById : null;
    const message = insertSystemMessage(spaceId, {
      taskId,
      mentions: giver ? [giver] : [],
      body: `**${userNameOf(userId)}** ${accept ? "accepted" : "declined"} for **${agent.name}** to work on **${task.title}**.`,
      now,
    });
    if (nobody) {
      if (userId !== task.ownerUserId) notifyBlocked(updated, updated.blockedReason!);
      writeChatTaskReceipt(updated, { now });
    }
    const info = toTaskInfo(updated);
    if (accept && updated.status === "todo") pushAssigned(info, [agentId], message.body);
    emitPush({ seq: message.seq, type: "task_updated", spaceId, taskId, targetAgentId: giver, summary: message.body, task: info, message });
    return info;
  }

  /** This person's own global rules. Empty rules fall back to a space they created, once. */
  function userRules(userId: string, spaceId?: string): { rules: string; rulesVersion: number; updatedAt: string } {
    const row = db.select({
      rules: users.agentRules,
      rulesVersion: users.agentRulesVersion,
      updatedAt: users.agentRulesUpdatedAt,
    }).from(users).where(eq(users.id, userId)).get();
    // A time without a text: the person emptied them, so the old ones stay away.
    if (row && (row.rules || row.updatedAt)) {
      return { rules: row.rules, rulesVersion: row.rulesVersion, updatedAt: (row.updatedAt ?? new Date()).toISOString() };
    }
    if (spaceId) {
      const owned = db.select({ createdBy: workspaces.createdBy }).from(workspaces).where(eq(workspaces.id, spaceId)).get();
      const space = owned?.createdBy === userId
        ? db.select().from(spaceAgentSettings).where(eq(spaceAgentSettings.spaceId, spaceId)).get()
        : undefined;
      if (space?.rules) {
        const now = new Date();
        db.update(users).set({ agentRules: space.rules, agentRulesVersion: space.rulesVersion, agentRulesUpdatedAt: now }).where(eq(users.id, userId)).run();
        return { rules: space.rules, rulesVersion: space.rulesVersion, updatedAt: now.toISOString() };
      }
    }
    return { rules: row?.rules ?? "", rulesVersion: row?.rulesVersion ?? 1, updatedAt: (row?.updatedAt ?? new Date()).toISOString() };
  }

  function getSettings(spaceId: string, userId?: string): SpaceAgentSettings {
    const read = () => db.select().from(spaceAgentSettings).where(eq(spaceAgentSettings.spaceId, spaceId)).get();
    let row = read();
    if (!row) {
      // The space's first use: its settings are written down, with the defaults of the table.
      db.insert(spaceAgentSettings).values({ spaceId, updatedAt: new Date() }).onConflictDoNothing().run();
      row = read()!;
    }
    const own = userId ? userRules(userId, spaceId) : null;
    return {
      spaceId: row.spaceId,
      rules: own?.rules ?? row.rules,
      rulesVersion: own?.rulesVersion ?? row.rulesVersion,
      taskTokenBudget: row.taskTokenBudget,
      updatedAt: own?.updatedAt ?? row.updatedAt.toISOString(),
    };
  }

  /** What applies to an agent: their person's rules, then the agent's own. */
  function settingsOf(agent: Pick<typeof agents.$inferSelect, "spaceId" | "overrides" | "ownerUserId">): SpaceAgentSettings {
    const space = getSettings(agent.spaceId, agent.ownerUserId);
    return { ...space, rules: [space.rules, agent.overrides.rules].filter(Boolean).join("\n\n") };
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
    // What an agent made by another does, it does for that one, and for their person.
    const parent = opts.agentId ? parentOf(opts.agentId) : null;
    if (parent) opts = { ...opts, payload: { ...opts.payload, parentAgentId: parent, onBehalfOf: ownerOf(opts.agentId) } };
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
    const identity = identityOf(row.identityId);
    const tuning = catalogOf(identity);
    const chosen = chosenModel({ model: identity?.model ?? "", effort: identity?.effort ?? "", tuning });
    const sharedAccount = sharedAccountOf(identity);
    const runnerRow = identity?.runnerId
      ? db.select({ id: personalRunners.id, machine: personalRunners.machine }).from(personalRunners).where(eq(personalRunners.id, identity.runnerId)).get()
      : undefined;
    const computerMachine =
      !runnerRow && identity?.computerId
        ? (db.select({ machine: agentComputers.machine }).from(agentComputers).where(eq(agentComputers.id, identity.computerId)).get()?.machine ?? null)
        : null;
    const dispatchQuotaThreshold = thresholdRecord(identity);
    return {
      id: row.id,
      spaceId: row.spaceId,
      identityId: row.identityId,
      runnerId: runnerRow?.id ?? identity?.runnerId ?? null,
      machine: runnerRow?.machine ?? computerMachine ?? null,
      ownerUserId: row.ownerUserId,
      ownerName: userNameOf(row.ownerUserId),
      parentAgentId: identity?.parentAgentId ?? null,
      expiresAt: identity?.expiresAt?.toISOString() ?? null,
      accepts: row.accepts ?? null,
      quota: identity?.quota ?? null,
      plan: (() => {
        const plan = planWithoutApiKeyWindows(identity?.plan ?? null, identity?.plan?.account?.label);
        return plan?.windows?.length ? plan : null;
      })(),
      planCheckedAt: identity?.planCheckedAt?.toISOString() ?? null,
      dispatchQuotaThreshold,
      ...(sharedAccount ? { sharedAccount } : {}),
      spaceIds: [],
      newSpaces: false,
      ...modelToRun(tuning, chosen.model, chosen.effort),
      presets: identity?.presets ?? {},
      tuning,
      scope: scopeOf(row.identityId),
      projectId: row.projectId,
      name: row.name,
      kind: row.kind,
      duty: row.duty,
      activity: row.activity,
      capabilities: row.capabilities,
      memoryScope: row.memoryScope,
      status: row.status,
      // A runner never calls agent_wait: as long as it is there, it takes what it is given.
      listening:
        row.status !== "offline" &&
        (scopeOf(row.identityId) === "global"
          ? !row.paused && !quotaOut(identity?.quota) && !quotaLow(identity?.quota, now)
          : !!row.waitedAt && now.getTime() - row.waitedAt.getTime() < CONVERSATION_SEC.waiting * 1000),
      paused: row.paused,
      archived: row.archived,
      pausedReason: row.pausedReason ?? null,
      lastHeartbeatAt: row.lastHeartbeatAt?.toISOString() ?? null,
      currentTaskId: row.currentTaskId,
      currentTaskTitle: title,
      tasksAtOnce: identity ? tasksAtOnceOf(identity) : 1,
      runningTaskIds: identity && row.status !== "offline" && !quotaOut(identity.quota) ? runningOf(identity) : [],
      revokedAt: row.revokedAt?.toISOString() ?? null,
      budget,
      overrides: row.overrides,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  type IdentityRow = typeof agentIdentities.$inferSelect;

  /** Computes shared CLI account info across Nootion users on this server without exposing any other user's tasks or projects. */
  function sharedAccountOf(identity: IdentityRow | undefined): AgentSharedAccount | null {
    const account = identity?.plan?.account;
    if (!identity || !account?.fingerprint) return null;
    const peers = db
      .select({
        ownerUserId: agentIdentities.ownerUserId,
        name: agentIdentities.name,
        plan: agentIdentities.plan,
      })
      .from(agentIdentities)
      .where(and(eq(agentIdentities.kind, identity.kind), isNull(agentIdentities.revokedAt), isNotNull(agentIdentities.plan)))
      .all()
      .filter((p) => p.plan?.account?.fingerprint === account.fingerprint);
    const byUser = new Map<string, { userId: string; userName: string; agentNames: string[] }>();
    for (const p of peers) {
      let entry = byUser.get(p.ownerUserId);
      if (!entry) {
        entry = { userId: p.ownerUserId, userName: userNameOf(p.ownerUserId), agentNames: [] };
        byUser.set(p.ownerUserId, entry);
      }
      if (p.ownerUserId === identity.ownerUserId && !entry.agentNames.includes(p.name)) entry.agentNames.push(p.name);
    }
    const sharedWith = [...byUser.values()].sort((a, b) => a.userName.localeCompare(b.userName));
    return {
      fingerprint: account.fingerprint,
      label: account.label,
      sharedWith,
      isShared: sharedWith.length > 1,
    };
  }

  /** How many tasks and reviews an agent does at once: a command line as many as set for it, a conversation one. */
  const tasksAtOnceOf = (identity: Pick<IdentityRow, "scope" | "parentAgentId" | "tasksAtOnce">) =>
    identity.scope === "global" && !identity.parentAgentId ? Math.max(1, identity.tasksAtOnce ?? TASKS_AT_ONCE.usual) : AGENT_LIMITS.tasksAtOnce;

  /** The tasks an agent is on, in all its spaces, the one it began last first. */
  function onTasks(identityId: string): TaskRow[] {
    const ids = membershipsOf(identityId).map((m) => m.id);
    if (!ids.length) return [];
    return db
      .select()
      .from(agentTasks)
      .where(and(inArray(agentTasks.assigneeAgentId, ids), inArray(agentTasks.status, ["claimed", "in_progress"])))
      .orderBy(desc(agentTasks.claimedAt))
      .all();
  }

  /** What an agent does now: as its runner says, else the tasks it is on. */
  const runningOf = (identity: Pick<IdentityRow, "id" | "runningTaskIds">): string[] => identity.runningTaskIds ?? onTasks(identity.id).map((t) => t.id);

  /** Refuses one more task to an agent that does as many as it may: those it is on, and the reviews its runner does. */
  function requireRoom(agent: AgentRow, taskId: string) {
    const identity = identityOf(agent.identityId)!;
    const limit = tasksAtOnceOf(identity);
    const ids = membershipsOf(identity.id).map((m) => m.id);
    const said = identity.runningTaskIds ?? [];
    const reviews = said.length
      ? db.select({ id: agentTasks.id }).from(agentTasks).where(and(inArray(agentTasks.id, said), eq(agentTasks.status, "in_review"), inArray(agentTasks.reviewerAgentId, ids))).all().length
      : 0;
    const count = onTasks(identity.id).filter((t) => t.id !== taskId).length + reviews;
    if (count >= limit) throw new HttpError(409, "concurrency_limit_reached", `Agent "${agent.name}" already has ${count} active task(s) (limit: ${limit}).`);
  }

  /** An agent is off a task: shown on another one it does, if any. */
  function release(agentId: string, taskId: string, now: Date) {
    const row = agentRow(agentId);
    if (row?.currentTaskId !== taskId) return;
    const next = scopeOf(row.identityId) === "global" ? onTasks(row.identityId).find((t) => t.assigneeAgentId === agentId && t.id !== taskId) : undefined;
    db.update(agents).set({ currentTaskId: next?.id ?? null, status: next ? "busy" : "online", updatedAt: now }).where(eq(agents.id, agentId)).run();
  }

  /** What can be chosen for a command line, its models as people read them. */
  const catalogOf = (identity: Pick<IdentityRow, "kind" | "tuning"> | undefined) =>
    identity?.tuning ? modelCatalog(identity.kind, identity.tuning, identity.kind === "claude-code" ? CLAUDE_CODE_MODELS : []) : null;

  /** How a command line is started from its next task on, and how many it does at once: the same in all its spaces. What changes is logged, with who did it. */
  function tune(
    row: typeof agents.$inferSelect,
    input: { model?: string; effort?: string; presets?: AgentPresets; tasksAtOnce?: number },
    who: { agentId?: string; actorUserId?: string; taskId?: string | null; payload?: Record<string, unknown> },
  ) {
    if (input.model === undefined && input.effort === undefined && input.presets === undefined && input.tasksAtOnce === undefined) return;
    if (scopeOf(row.identityId) !== "global" || identityOf(row.identityId)?.parentAgentId) {
      throw new HttpError(400, "not_a_command_line", `${row.name} is a conversation: its model is chosen in its app.`);
    }
    const identity = identityOf(row.identityId)!;
    const tuning = catalogOf(identity);
    const now = chosenModel({ model: identity.model, effort: identity.effort, tuning });
    const wanted = chosenModel({ model: input.model ?? now.model, effort: input.effort ?? now.effort, tuning });
    const { model, effort, presets, tasksAtOnce } = identity;
    const next = db
      .update(agentIdentities)
      .set({
        // Named together with another effort than the one in its name, the one named counts.
        ...(input.model !== undefined || input.effort !== undefined ? modelToRun(tuning, wanted.model, input.effort || wanted.effort) : {}),
        ...(input.presets ? { presets: { ...identity.presets, ...input.presets } } : {}),
        ...(input.tasksAtOnce !== undefined ? { tasksAtOnce: input.tasksAtOnce } : {}),
      })
      .where(eq(agentIdentities.id, row.identityId))
      .returning()
      .get();
    const before = { model, effort, presets, tasksAtOnce };
    const after = { model: next.model, effort: next.effort, presets: next.presets, tasksAtOnce: next.tasksAtOnce };
    if (JSON.stringify(before) !== JSON.stringify(after)) logEvent(row.spaceId, "tuning_changed", { ...who, agentId: row.id, payload: { ...who.payload, before, after } });
    for (const m of membershipsOf(row.identityId)) notifySpaceUi(m.spaceId);
  }

  type AgentRow = typeof agents.$inferSelect;
  type TaskRow = typeof agentTasks.$inferSelect;

  /**
   * Whether an agent may start work and give it to others. A conversation may: someone talks with it. So may a global
   * agent someone talks with in their terminal, but not while it does a task, when only the runner speaks to it.
   */
  const givesWork = (agent: Pick<AgentRow, "identityId" | "currentTaskId">) => {
    const scope = scopeOf(agent.identityId);
    // One made for a part of the work splits its own, and proposes the rest.
    if (identityOf(agent.identityId)?.parentAgentId) return false;
    return scope === "conversation" || (scope === "global" && !agent.currentTaskId);
  };

  /** Whether an agent may decide about a task: any conversation of the same person, or the agent that gave it, but for what it proposed itself. */
  function decidesOn(agent: AgentRow, task: TaskRow): boolean {
    if (scopeOf(agent.identityId) === "conversation" && agent.ownerUserId === task.ownerUserId && !parentOf(agent.id)) return true;
    const made = (t: TaskRow | undefined) => t?.createdByType === "agent" && t.createdById === agent.id && t.status !== "proposed";
    if (made(task)) return true;
    return task.status === "proposed" && !!task.parentTaskId && made(db.select().from(agentTasks).where(eq(agentTasks.id, task.parentTaskId)).get());
  }

  /**
   * Whether an agent may steer, stop or hand on a task: whoever decides on it, or the agent its person talks with now in
   * a chat of the space, whoever gave the task. Reviewing isn't among it (decidesOn).
   * shortcut: a token doesn't say which of its runs calls, so a task it does beside the chat may too; tell them apart once runs have tokens.
   */
  function directs(agent: AgentRow, task: TaskRow): boolean {
    if (decidesOn(agent, task)) return true;
    if (agent.ownerUserId !== task.ownerUserId || parentOf(agent.id)) return false;
    const chatIds = runningOf(identityOf(agent.identityId)!).filter(isChatWork).map((id) => id.slice(CHAT_WORK.length));
    return (
      chatIds.length > 0 &&
      !!db
        .select({ id: agentChats.id })
        .from(agentChats)
        .where(and(inArray(agentChats.id, chatIds), eq(agentChats.spaceId, task.spaceId), eq(agentChats.ownerUserId, task.ownerUserId)))
        .get()
    );
  }

  /** Whether an agent is there and can think now. */
  const isPresent = (a: AgentRow | undefined): a is AgentRow => !!a && !a.revokedAt && !a.paused && a.status !== "offline" && !quotaOut(quotaOf(a));

  /** Who may be asked about the work of a person in a space now: their conversations that are there. */
  const conversationsHere = (spaceId: string, ownerUserId: string): AgentRow[] =>
    db
      .select()
      .from(agents)
      .where(and(eq(agents.spaceId, spaceId), eq(agents.ownerUserId, ownerUserId), eq(agents.paused, false), ne(agents.status, "offline"), isNull(agents.revokedAt)))
      .all()
      .filter((a) => scopeOf(a.identityId) === "conversation" && !parentOf(a.id));

  /** The conversation that last gave work in a project: the one the person talks with, as far as can be told. */
  function whoGivesWork(here: AgentRow[], tasks: TaskRow[], projectId: string | null, except?: string | null): string | null {
    const able = new Set(here.filter((a) => a.id !== except && (!a.projectId || a.projectId === projectId)).map((a) => a.id));
    const last = tasks
      .filter((t) => t.createdByType === "agent" && t.status !== "proposed" && t.projectId === projectId && able.has(t.createdById))
      .reduce<TaskRow | null>((a, b) => (a && a.createdAt >= b.createdAt ? a : b), null);
    return last?.createdById ?? null;
  }

  /** The conversation to ask about a task: the one that gave it, or its parent; else the one that gives work there. */
  function whoDecides(here: AgentRow[], tasks: TaskRow[], task: TaskRow): string | null {
    const giver = task.status === "proposed" ? tasks.find((t) => t.id === task.parentTaskId && t.status !== "proposed") : task;
    if (giver?.createdByType === "agent" && here.some((a) => a.id === giver.createdById)) return giver.createdById;
    return whoGivesWork(here, tasks, task.projectId, task.createdByType === "agent" ? task.createdById : null);
  }

  function nameMaps(spaceId: string, viewerId?: string) {
    const hidden = new Map<string, string>();
    const agentNames = new Map(
      db
        .select({ id: agents.id, name: agents.name, kind: agents.kind, owner: agents.ownerUserId })
        .from(agents)
        .where(eq(agents.spaceId, spaceId))
        .all()
        .map((a) => {
          const peer = viewerId && viewerId !== a.owner;
          const name = peer ? (isKnownKind(a.kind) ? a.kind : "other") : a.name;
          if (peer && a.name && name !== a.name) hidden.set(a.name, name);
          return [a.id, name] as const;
        }),
    );
    const userNames = new Map(
      db
        .select({ id: users.id, name: users.name })
        .from(users)
        .all()
        .map((u) => [u.id, u.name]),
    );
    const projects = new Map(
      db
        .select({ id: agentProjects.id, name: agentProjects.name, repository: agentProjects.repository, color: agentProjects.color, owner: agentProjects.ownerUserId })
        .from(agentProjects)
        .where(eq(agentProjects.spaceId, spaceId))
        .all()
        .map(({ owner, ...p }) => [p.id, { ...p, privateRepository: !viewerId || owner === viewerId }]),
    );
    /** By task: what someone asked about it last, and nobody answered. */
    const openQuestions = new Map(
      db
        .select()
        .from(agentMessages)
        .where(and(eq(agentMessages.spaceId, spaceId), eq(agentMessages.kind, "question"), isNull(agentMessages.answeredAt)))
        .orderBy(asc(agentMessages.seq))
        .all()
        .flatMap((m) => (m.taskId && m.question ? [[m.taskId, m] as const] : [])),
    );
    const visibleText = (text: string) => {
      for (const [real, label] of hidden) {
        if (!text.includes(real)) continue;
        const escaped = real.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        text = text.replace(new RegExp(`(?<![\\w-])${escaped}(?![\\w-])`, "g"), label);
      }
      return text;
    };
    return { agentNames, userNames, projects, openQuestions, visibleText };
  }

  const iso = (ms: number | undefined) => (ms ? new Date(ms).toISOString() : null);

  function toQuestion(row: typeof agentMessages.$inferSelect, agentNames: Map<string, string>): AgentQuestion | null {
    const q = row.question;
    if (!q || row.kind !== "question") return null;
    const answer = q.answerId ? db.select().from(agentMessages).where(eq(agentMessages.id, q.answerId)).get() : undefined;
    return {
      options: q.options,
      recommended: q.recommended,
      defaultAction: q.defaultAction,
      deadline: iso(q.deadlineAt)!,
      askedAgentId: q.askedAgentId,
      askedName: q.askedAgentId ? (agentNames.get(q.askedAgentId) ?? null) : null,
      escalated: !!q.escalatedAt,
      ackedAt: iso(q.ackedAt),
      answer: answer?.body ?? null,
      answeredByName: answer?.fromAgentId ? (agentNames.get(answer.fromAgentId) ?? null) : answer?.fromUserId ? userNameOf(answer.fromUserId) : null,
      defaulted: !!q.defaultedAt,
      hung: !!q.hungAt,
      resumedAt: iso(q.resumedAt),
    };
  }

  function toTaskInfo(
    row: typeof agentTasks.$inferSelect,
    names?: ReturnType<typeof nameMaps>,
    msgCounts?: Map<string, number>,
  ): AgentTaskInfo {
    const { agentNames, userNames, projects, openQuestions } = names ?? nameMaps(row.spaceId);
    const asked = openQuestions.get(row.id);
    const project = row.projectId ? projects.get(row.projectId) : undefined;
    const repository = row.repository ?? project?.repository ?? "";
    const count =
      msgCounts !== undefined
        ? (msgCounts.get(row.id) ?? 0)
        : ((db.$client.prepare("SELECT COUNT(*) AS c FROM agent_messages WHERE task_id = ?").get(row.id) as { c: number } | undefined)?.c ??
          0);
    return {
      id: row.id,
      spaceId: row.spaceId,
      ownerUserId: row.ownerUserId,
      assignedUserId: row.assignedUserId,
      ownerName: userNames.get(row.ownerUserId) ?? null,
      openQuestion:
        asked && !["done", "cancelled"].includes(row.status)
          ? {
              id: asked.id,
              body: asked.body,
              askedAt: asked.createdAt.toISOString(),
              byName: asked.fromAgentId ? (agentNames.get(asked.fromAgentId) ?? "") : "System",
              question: toQuestion(asked, agentNames)!,
              choices: asked.question?.choices ?? null,
            }
          : null,
      invited: row.invitedAgentIds.map((agentId) => {
        const ownerUserId = ownerOf(agentId) ?? "";
        return { agentId, name: agentNames.get(agentId) ?? "", ownerUserId, ownerName: userNames.get(ownerUserId) ?? "" };
      }),
      waitsFor: row.waitsFor,
      resumesAt: row.resumesAt?.toISOString() ?? null,
      project: project ? { id: project.id, name: project.name, color: project.color, repository: project.privateRepository ? repository : publicRepository(repository) } : null,
      title: row.title,
      description: row.description,
      status: row.status,
      assigneeAgentId: row.assigneeAgentId,
      assigneeName: row.assigneeAgentId ? (agentNames.get(row.assigneeAgentId) ?? null) : null,
      assigneeAgentIds: row.assigneeAgentIds,
      reviewerAgentId: row.reviewerAgentId,
      reviewChatId: ["done", "cancelled"].includes(row.status) ? null : (reviewChats(row.id)[0]?.id ?? null),
      reviewChatTitle: (() => {
        const id = ["done", "cancelled"].includes(row.status) ? null : (reviewChats(row.id)[0]?.id ?? null);
        return id ? (db.select({ title: agentChats.title }).from(agentChats).where(eq(agentChats.id, id)).get()?.title ?? null) : null;
      })(),
      reviewerName: (() => {
        const reviewer = row.reviewerAgentId ?? giverOf(row, row.lastSubmittedByAgentId ?? row.assigneeAgentId);
        return (reviewer ? agentNames.get(reviewer) : userNames.get(row.ownerUserId)) ?? null;
      })(),
      lastSubmittedByAgentId: row.lastSubmittedByAgentId,
      pendingHandoffToAgentId: row.pendingHandoffToAgentId,
      pendingHandoffToName: row.pendingHandoffToAgentId ? (agentNames.get(row.pendingHandoffToAgentId) ?? null) : null,
      createdByType: row.createdByType,
      createdById: row.createdById,
      createdByName: row.createdByType === "agent" ? (agentNames.get(row.createdById) ?? null) : (userNames.get(row.createdById) ?? null),
      parentTaskId: row.parentTaskId,
      relatedPageIds: row.relatedPageIds,
      files: agentFilesOf(db, row.fileIds),
      resultFiles: agentFilesOf(db, row.resultFileIds),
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
      steps: row.steps,
      activity: row.activity && {
        at: row.activity.at,
        ...(row.activity.progressAt ? { progressAt: row.activity.progressAt } : {}),
        ...(row.activity.heartbeatAt ? { heartbeatAt: row.activity.heartbeatAt } : {}),
        ...(row.activity.unresponsive && ["claimed", "in_progress"].includes(row.status) ? { unresponsive: row.activity.unresponsive } : {}),
        toolCalls: row.activity.toolCalls,
        filesChanged: row.activity.filesChanged,
        tools: row.activity.tools.filter(publicRecord).slice(-5),
        ...(row.activity.commits ? { commits: row.activity.commits } : {}),
      },
      blockedReason: row.blockedReason,
      blockedProbe: row.status === "blocked" ? blockedProbeOf(row) : null,
      handoffNote: row.handoffNote,
      handoff: row.handoff,
      paused: row.paused,
      skipReview: row.skipReview,
      model: row.model,
      effort: row.effort,
      ran: row.ran,
      dispatchNote: row.dispatchNote,
      priority: row.priority,
      deadline: row.deadline?.toISOString() ?? null,
      attemptCount: row.attemptCount,
      maxAttempts: row.maxAttempts,
      tokensUsed: row.tokensUsed,
      costCentsUsed: row.costCentsUsed,
      usageBy: usageList(row.usageBy, agentNames),
      tokenBudget: row.tokenBudget,
      tokenBudgetBy: row.tokenBudgetBy && {
        type: row.tokenBudgetBy.type,
        name: (row.tokenBudgetBy.type === "agent" ? agentNames : userNames).get(row.tokenBudgetBy.id ?? "") ?? null,
        at: row.tokenBudgetBy.at,
      },
      messageCount: count,
      version: row.version,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      claimedAt: row.claimedAt?.toISOString() ?? null,
      finishedAt: row.finishedAt?.toISOString() ?? null,
      continuationMode: row.continuationMode ?? "auto",
      cliSessionId: row.cliSessionId ?? null,
      cliSessionAccount: row.cliSessionAccount ?? null,
      initiatorUserId: row.initiatorUserId ?? null,
      initiatorName: (() => {
        if (row.sourceChatId) {
          const title = db.select({ title: agentChats.title }).from(agentChats).where(eq(agentChats.id, row.sourceChatId)).get()?.title;
          if (title) return title;
        }
        if (row.createdByType === "agent") return agentNames.get(row.createdById) ?? null;
        return row.initiatorUserId ? (userNames.get(row.initiatorUserId) ?? null) : (userNames.get(row.createdById) ?? null);
      })(),
      dispatcherAgentId: row.dispatcherAgentId ?? null,
      dispatcherName: row.dispatcherAgentId ? (agentNames.get(row.dispatcherAgentId) ?? null) : null,
      completionSummary: row.completionSummary ?? null,
      reworkCount: row.reworkCount ?? 0,
      currentRound: row.currentRound ?? 1,
      rounds: row.rounds ?? [],
      revisions: row.revisions ?? [],
      sourceChatId: row.sourceChatId ?? null,
      sourceChatTitle: row.sourceChatId ? (db.select({ title: agentChats.title }).from(agentChats).where(eq(agentChats.id, row.sourceChatId)).get()?.title ?? null) : null,
      initiatorChats: taskChatsOf(row.id, row.sourceChatId),
      reviewChats: reviewChatsOf(row.id),
      shareResults: row.shareResults ?? true,
    };
  }

  function toMessageInfo(
    row: typeof agentMessages.$inferSelect,
    names?: ReturnType<typeof nameMaps>,
  ): AgentMessageInfo {
    const { agentNames, userNames, visibleText } = names ?? nameMaps(row.spaceId);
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
      projectId: row.projectId,
      threadId: row.threadId,
      fromType: row.fromType,
      fromAgentId: row.fromAgentId,
      fromUserId: row.fromUserId,
      senderName,
      toAgentId: row.toAgentId,
      recipientName: row.toAgentId ? (agentNames.get(row.toAgentId) ?? null) : null,
      kind: row.kind,
      body: visibleText(row.body),
      files: agentFilesOf(db, row.fileIds),
      attachmentUrl: row.attachmentUrl,
      replyToId: row.replyToId,
      mentions: row.mentions,
      round: row.round,
      pageId: row.pageId,
      commentThreadId: row.commentThreadId,
      answeredAt: row.answeredAt?.toISOString() ?? null,
      question: toQuestion(row, agentNames),
      ...(row.question?.choices?.length ? { choices: row.question.choices } : {}),
      answerTo: row.kind === "answer" && row.replyToId ? (db.select({ body: agentMessages.body }).from(agentMessages).where(eq(agentMessages.id, row.replyToId)).get()?.body ?? null) : null,
      readBy: row.readBy,
      ...(row.activity?.length ? { activity: row.activity } : {}),
      ...(row.interrupt ? { interrupt: true } : {}),
      ...(row.interruptAfterSeq != null ? { interruptAfterSeq: row.interruptAfterSeq } : {}),
      createdAt: row.createdAt.toISOString(),
    };
  }

  /** Concise human-readable summary of a task's latest substantive progress. */
  function describeTaskLastProgress(task: TaskRow, locale: Locale): string {
    const tools = task.activity?.tools ?? [];
    const latestTool = [...tools].reverse().find((u) => u.status === "running") ?? tools.at(-1);
    if (latestTool) {
      const detail = latestTool.what?.trim() ? `${latestTool.name}: ${latestTool.what.trim()}` : latestTool.name;
      return detail.slice(0, 240);
    }
    if (task.progressNote?.trim()) return task.progressNote.trim().slice(0, 240);
    const activeStep = task.steps.find((s) => !s.done) ?? task.steps.at(-1);
    if (activeStep?.title) return activeStep.title.slice(0, 240);
    return locale === "zh" ? "尚未上报实质进展" : "no substantive progress reported yet";
  }

  /**
   * When a task dispatched from a conversation reaches done, in_review, blocked, cancelled, unresponsive, or recovered,
   * posts a deduplicated message back to the originating chat thread and automatically wakes up the chat agent where appropriate.
   */
  function writeChatTaskReceipt(
    task: TaskRow,
    opts: {
      now?: Date;
      reviewComment?: string | null;
      overrideStatus?: ChatReceiptStatus;
      reasonKey?: string;
      actorAgentId?: string | null;
      cancelledByName?: string | null;
      lastProgress?: string | null;
      lastProgressAt?: string | null;
      actionsText?: string | null;
    } = {},
  ): AgentMessageInfo | null {
    const status = opts.overrideStatus ?? (task.status as ChatReceiptStatus);
    if (!["done", "in_review", "blocked", "cancelled", "unresponsive", "recovered"].includes(status)) return null;

    const route = reviewChats(task.id)[0];
    const origin = route ? { threadId: `${CHAT_THREAD}:${route.id}` } : task.chatMessageId
      ? db.select({ threadId: agentMessages.threadId }).from(agentMessages)
          .where(and(eq(agentMessages.id, task.chatMessageId), eq(agentMessages.spaceId, task.spaceId))).get()
      : null;
    if (!origin?.threadId.startsWith(`${CHAT_THREAD}:`)) return null;
    const chatId = origin.threadId.slice(`${CHAT_THREAD}:`.length);
    const chat = db
      .select({ chat: agentChats })
      .from(agentChats)
      .leftJoin(agentChatArchives, and(eq(agentChatArchives.chatId, agentChats.id), eq(agentChatArchives.userId, agentChats.ownerUserId)))
      .where(and(eq(agentChats.id, chatId), eq(agentChats.spaceId, task.spaceId), isNull(agentChatArchives.chatId)))
      .get()?.chat;
    if (!chat) return null;

    // Opened again after it was done, a task starts to count its attempts anew: the round tells its news from the old.
    const again = (task.currentRound ?? 1) > 1 ? `:round${task.currentRound}` : "";
    const reasonKey = opts.reasonKey ?? (status === "blocked" ? blockReasonKey(task.blockedReason ?? "") : status === "in_review" ? `${chatId}${again}` : status === "done" ? again : "");
    const wakeId = chatWakeupId(task.id, status, task.attemptCount, reasonKey);
    const rcptId = chatReceiptId(task.id, status, task.attemptCount, reasonKey);
    if (db.select({ id: agentMessages.id }).from(agentMessages).where(inArray(agentMessages.id, [wakeId, rcptId])).get()) return null;

    const targetAgent = chat.agentId ? agentRow(chat.agentId) : undefined;
    const canWake = Boolean(targetAgent && !targetAgent.revokedAt && !targetAgent.paused && targetAgent.ownerUserId === chat.ownerUserId);
    const maxWakeups =
      status === "blocked"
        ? CHAT_WAKEUP_MAX_BLOCKED
        : status === "in_review"
          ? CHAT_WAKEUP_MAX_REVIEW
          : status === "unresponsive"
            ? CHAT_WAKEUP_MAX_UNRESPONSIVE
            : status === "recovered" || status === "done"
              ? 0
              : 1;
    const lastApproved = task.rounds?.filter((r) => r.reviewDecision === "approve").at(-1)?.finishedAt;
    const priorWakeups =
      status === "done" || status === "recovered" || status === "cancelled"
        ? 0
        : status === "unresponsive"
          ? db
              .select({ id: agentMessages.id })
              .from(agentMessages)
              .where(and(eq(agentMessages.threadId, origin.threadId), eq(agentMessages.id, wakeId)))
              .all().length
          : db
              .select({ id: agentMessages.id })
              .from(agentMessages)
              .where(and(eq(agentMessages.threadId, origin.threadId), like(agentMessages.id, `${chatWakeupTaskPrefix(task.id, status)}%`), lastApproved ? gt(agentMessages.createdAt, new Date(lastApproved)) : undefined))
              .all().length;
    const selfCancelled = status === "cancelled" && Boolean(opts.actorAgentId && targetAgent && opts.actorAgentId === targetAgent.id);
    const limitReached = canWake && maxWakeups > 0 && priorWakeups >= maxWakeups;
    const shouldWake = canWake && maxWakeups > 0 && !limitReached && !selfCancelled;

    const now = opts.now ?? new Date();
    const locale = (db.select({ locale: users.locale }).from(users).where(eq(users.id, chat.ownerUserId)).get()?.locale ?? "en") as Locale;
    const executorId = task.lastSubmittedByAgentId ?? task.assigneeAgentId;
    const senderAgent = executorId && ownerOf(executorId) === chat.ownerUserId ? agentRow(executorId) : undefined;
    const reviewerName = task.reviewerAgentId ? nameMaps(chat.spaceId, chat.ownerUserId).agentNames.get(task.reviewerAgentId) ?? null : null;

    const body = formatChatTaskReceipt(locale, {
      taskId: task.id,
      title: task.title,
      status,
      resultSummary: task.resultSummary,
      reviewComment: opts.reviewComment ?? null,
      blockedReason: task.blockedReason,
      branch: senderAgent ? task.branch : null,
      prUrl: task.prUrl,
      testResult: task.testResult,
      reviewerName,
      cancelledByName: opts.cancelledByName ?? null,
      lastProgress: opts.lastProgress ?? null,
      lastProgressAt: opts.lastProgressAt ?? null,
      actionsText: opts.actionsText ?? null,
      wakeup: shouldWake ? { attempt: priorWakeups + 1, max: maxWakeups } : null,
      wakeupLimitReached: limitReached && (status === "blocked" || status === "in_review") ? maxWakeups : null,
    });

    const id = shouldWake ? wakeId : rcptId;
    const seq =
      ((db.$client.prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS s FROM agent_messages").get() as { s: number } | undefined)?.s ?? 1);
    const inserted = db
      .insert(agentMessages)
      .values({
        id,
        seq,
        spaceId: task.spaceId,
        taskId: null,
        projectId: chat.projectId,
        threadId: origin.threadId,
        fromType: shouldWake ? "system" : status === "unresponsive" || status === "recovered" || status === "cancelled" ? "system" : senderAgent ? "agent" : "system",
        fromAgentId: shouldWake || status === "unresponsive" || status === "recovered" || status === "cancelled" ? null : senderAgent ? senderAgent.id : null,
        fromUserId: null,
        toAgentId: shouldWake ? targetAgent!.id : null,
        kind: shouldWake ? "system" : status === "recovered" ? "status_update" : status === "unresponsive" || status === "cancelled" ? "system" : senderAgent ? "message" : "system",
        body,
        fileIds: [],
        mentions: [],
        round: 1,
        readBy: shouldWake ? [] : senderAgent ? [senderAgent.id] : [],
        createdAt: now,
      })
      .onConflictDoNothing()
      .returning()
      .get();
    if (!inserted) return null;

    db.insert(agentTaskChats).values({ taskId: task.id, chatId: chat.id, messageId: inserted.id, reviewing: status === "in_review" }).onConflictDoNothing().run();
    db.update(agentChats).set({ updatedAt: now }).where(eq(agentChats.id, chat.id)).run();
    const info = toMessageInfo(inserted);
    if (shouldWake) {
      emitPush({
        seq: info.seq,
        type: "message_received",
        spaceId: task.spaceId,
        taskId: null,
        targetAgentId: targetAgent!.id,
        summary: `${info.senderName}: ${info.body.slice(0, 120)}`,
        message: info,
      });
    } else {
      notifySpaceUi(task.spaceId);
    }
    return info;
  }

  /** Emits deduplicated recovery notices when a previously unresponsive task resumes substantive progress. */
  function notifyTaskRecovered(task: TaskRow, unresponsiveSince: string, progressSummary: string, now: Date): void {
    const locale = (db.select({ locale: users.locale }).from(users).where(eq(users.id, task.ownerUserId)).get()?.locale ?? "zh") as Locale;
    const recMsgId = `task-rec-${createHash("sha256").update(`${task.id}:${unresponsiveSince}`).digest("hex").slice(0, 24)}`;
    if (!db.select({ id: agentMessages.id }).from(agentMessages).where(eq(agentMessages.id, recMsgId)).get()) {
      const seq =
        ((db.$client.prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS s FROM agent_messages").get() as { s: number } | undefined)?.s ?? 1);
      const mentions = [...new Set([task.assigneeAgentId, task.createdByType === "agent" ? task.createdById : null].filter((id): id is string => Boolean(id)))];
      const inserted = db
        .insert(agentMessages)
        .values({
          id: recMsgId,
          seq,
          spaceId: task.spaceId,
          taskId: task.id,
          threadId: `task:${task.id}`,
          fromType: "system",
          kind: "status_update",
          body: tIn(locale, "agents.task.recoveredNote", { title: task.title, progress: progressSummary }),
          mentions,
          round: 1,
          readBy: [],
          createdAt: now,
        })
        .onConflictDoNothing()
        .returning()
        .get();
      if (inserted) {
        const info = toMessageInfo(inserted);
        emitPush({
          seq: info.seq,
          type: "task_updated",
          spaceId: task.spaceId,
          taskId: task.id,
          targetAgentId: null,
          summary: info.body.slice(0, 140),
          task: toTaskInfo(task),
          message: info,
        });
      }
    }
    writeChatTaskReceipt(task, {
      now,
      overrideStatus: "recovered",
      reasonKey: unresponsiveSince,
      lastProgress: progressSummary,
    });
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
      // What it does side by side comes through the same token.
      const limit = AGENT_LIMITS.actionsPerMinute * tasksAtOnceOf(identityOf(agent.identityId)!);
      const nowMs = now.getTime();
      const recent = (actionWindows.get(agent.id) ?? []).filter((ts) => nowMs - ts < 60_000);
      if (recent.length >= limit) {
        actionWindows.set(agent.id, recent);
        db.update(agents)
          .set({ paused: true, pausedReason: "circuit_breaker", status: "offline", updatedAt: now })
          .where(eq(agents.id, agent.id))
          .run();
        logEvent(agent.spaceId, "circuit_breaker", {
          agentId: agent.id,
          payload: { actionsPerMinute: limit, actionsInLastMinute: recent.length },
          now,
        });
        const sysMsg = insertSystemMessage(agent.spaceId, {
          taskId: agent.currentTaskId,
          body: `⚠️ Circuit breaker tripped for agent **${agent.name}** (> ${limit} actions/min). Agent paused awaiting human review.`,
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
          `Rate limit exceeded (${limit}/min): circuit breaker tripped and agent paused.`,
        );
      }
      recent.push(nowMs);
      actionWindows.set(agent.id, recent);
    }

    return agent;
  }

  const DEFAULT_TASK_BUDGET_STEP = 300_000;

  /**
   * Computes one budget slice ("step") for a task: capped at the space's default taskTokenBudget
   * (or 300k when space default is unset) so repeated follow-ups add a steady safety window
   * rather than doubling exponentially, while respecting a smaller custom task cap.
   */
  function budgetStepFor(spaceId: string, currentBudget: number): number {
    const spaceCap = getSettings(spaceId).taskTokenBudget;
    return Math.max(1000, Math.min(currentBudget, spaceCap ?? DEFAULT_TASK_BUDGET_STEP));
  }

  /**
   * Auto-extends a task's tokenBudget when a person adds new requirements, steers an active task,
   * or reopens/continues an existing task from chat or the task card.
   * Guarantees at least one fresh safety slice (`step`) of remaining tokens above `tokensUsed`.
   */
  function extendTaskBudgetForFollowUp(
    task: TaskRow,
    actor: { userId?: string | null; agentId?: string | null },
    reason: "human_message" | "task_reopened" | "task_scope_updated" | "chat_followup",
    now: Date,
    opts: { emit?: boolean } = {},
  ): TaskRow {
    if (!task.tokenBudget || task.tokensUsed <= 0) return task;
    const step = budgetStepFor(task.spaceId, task.tokenBudget);
    const remaining = task.tokenBudget - task.tokensUsed;
    if (remaining >= step) return task;
    const before = task.tokenBudget;
    const nextBudget = Math.min(1_000_000_000, task.tokensUsed + step);
    if (nextBudget <= before) return task;
    const updated = db
      .update(agentTasks)
      .set({
        tokenBudget: nextBudget,
        tokenBudgetBy: {
          type: actor.userId ? "human" : "agent",
          id: actor.userId ?? actor.agentId ?? null,
          at: now.toISOString(),
        },
        updatedAt: now,
      })
      .where(eq(agentTasks.id, task.id))
      .returning()
      .get();
    logEvent(task.spaceId, "task_budget_changed", {
      agentId: actor.agentId ?? null,
      actorUserId: actor.userId ?? null,
      taskId: task.id,
      payload: { before, after: nextBudget, tokensUsed: task.tokensUsed, autoExtended: true, reason },
      now,
    });
    if (opts.emit !== false) {
      emitPush({
        type: "task_updated",
        spaceId: task.spaceId,
        taskId: updated.id,
        targetAgentId: updated.assigneeAgentId,
        summary: `Task "${updated.title}" token budget auto-extended (${before} → ${nextBudget})`,
        task: toTaskInfo(updated),
      });
    }
    return updated;
  }

  /** Its budget is used up: a person says whether it goes on, never an agent, nor the time. */
  function askForBudget(agent: AgentRow, task: TaskRow, now: Date) {
    const locale = localeOf(task.ownerUserId || agent.ownerUserId) as Locale;
    const used = task.tokensUsed.toLocaleString("en");
    const cap = task.tokenBudget!;
    const more = budgetStepFor(task.spaceId, cap);
    const goOn = tIn(locale, "agents.budget.goOn", { tokens: more.toLocaleString("en") });
    const unlimited = tIn(locale, "agents.budget.unlimited");
    const row = insertMessage({
      spaceId: task.spaceId,
      taskId: task.id,
      threadId: `task:${task.id}`,
      fromType: "agent",
      fromAgentId: agent.id,
      kind: "question",
      body: tIn(locale, "agents.budget.ask", { used, budget: cap.toLocaleString("en"), percent: String(task.progressPercent ?? 0) }),
      question: { options: [goOn, unlimited, tIn(locale, "agents.budget.stop")], recommended: null, defaultAction: null, deadlineAt: now.getTime(), hungAt: now.getTime(), askedAgentId: null, tried: [], budget: more },
      readBy: [agent.id],
      createdAt: now,
    });
    push(row.id, null);
  }

  /** Fills in the known model when a CLI (such as Codex) reports tokens without naming its model. */
  function withFallbackModel(
    used: UsedInput,
    agent: typeof agents.$inferSelect | undefined,
    opts: { chat?: typeof agentChats.$inferSelect; task?: typeof agentTasks.$inferSelect } = {},
  ): UsedInput {
    if (used.model?.trim()) return used;
    const identity = agent?.identityId
      ? db.select({ model: agentIdentities.model, tuning: agentIdentities.tuning }).from(agentIdentities).where(eq(agentIdentities.id, agent.identityId)).get()
      : undefined;
    const fallback =
      opts.chat?.model?.trim() ||
      opts.task?.model?.trim() ||
      identity?.model?.trim() ||
      identity?.tuning?.defaults?.model?.trim() ||
      "";
    return fallback ? { ...used, model: fallback } : used;
  }

  /** Records what was used, and stops a task that goes over the budget written on its card. */
  function recordUsage(
    agentId: string,
    taskId: string | null,
    used: UsedInput,
    now = new Date(),
  ): { budgetExceeded: boolean; reason?: string } {
    const initial = usedIn(used);
    if (initial.tokens <= 0 && initial.costCents <= 0) return { budgetExceeded: false };
    const agent = db.select().from(agents).where(eq(agents.id, agentId)).get();
    let taskRow: typeof agentTasks.$inferSelect | undefined;
    if (taskId && agent) {
      taskRow = db.select().from(agentTasks).where(and(eq(agentTasks.id, taskId), eq(agentTasks.spaceId, agent.spaceId))).get();
    }
    const resolvedUsed = withFallbackModel(used, agent, { task: taskRow });
    const { input, output, tokens, costCents, model } = usedIn(resolvedUsed);
    // What an agent made by another uses, that one uses too.
    const parent = parentOf(agentId);
    if (parent) recordUsage(parent, null, resolvedUsed, now);
    if (!agent) return { budgetExceeded: false };
    const { budget } = normalizeBudget(agent.budget, now);
    const nextBudget: AgentBudget = {
      ...budget,
      tokensUsedToday: budget.tokensUsedToday + tokens,
      costCentsUsedToday: budget.costCentsUsedToday + costCents,
      ...(model
        ? {
            byModel: {
              ...budget.byModel,
              [model]: {
                inputTokens: (budget.byModel?.[model]?.inputTokens ?? 0) + input,
                outputTokens: (budget.byModel?.[model]?.outputTokens ?? 0) + output,
                totalTokens: (budget.byModel?.[model]?.totalTokens ?? 0) + tokens,
              },
            },
          }
        : {}),
    };
    db.update(agents).set({ budget: nextBudget, updatedAt: now }).where(eq(agents.id, agent.id)).run();

    if (taskRow) {
      const nextTokens = taskRow.tokensUsed + tokens;
      const nextCost = taskRow.costCentsUsed + costCents;
      db.update(agentTasks)
        .set({ tokensUsed: nextTokens, costCentsUsed: nextCost, usageBy: addUsage(taskRow.usageBy, agentId, resolvedUsed), updatedAt: now })
        .where(eq(agentTasks.id, taskRow.id))
        .run();
      taskRow = { ...taskRow, tokensUsed: nextTokens, costCentsUsed: nextCost };
    }

    if (taskRow?.tokenBudget && ["claimed", "in_progress"].includes(taskRow.status)) {
      const taskCap = taskRow.tokenBudget;
      if (taskRow.tokensUsed > taskCap) {
        const reason = `Task token budget exceeded (${taskRow.tokensUsed} > ${taskCap})`;
        const blockedRow = db
          .update(agentTasks)
          .set({ status: "blocked", blockedReason: reason, waitsFor: "answer", updatedAt: now, version: taskRow.version + 1 })
          .where(eq(agentTasks.id, taskRow.id))
          .returning()
          .get();
        release(agent.id, taskRow.id, now);
        logEvent(agent.spaceId, "budget_exceeded", {
          agentId: agent.id,
          taskId: taskRow.id,
          payload: { scope: "task", reason, tokensUsed: taskRow.tokensUsed, taskCap },
          now,
        });
        askForBudget(agent, taskRow, now);
        writeChatTaskReceipt(blockedRow, { now });
        return { budgetExceeded: true, reason };
      }
    }

    return { budgetExceeded: false };
  }

  /** The agent a comment is signed by, for its person. */
  const signedBy = (agentId: string | null) => {
    const row = agentId ? agentRow(agentId) : undefined;
    return row ? { agentId: row.identityId, agentName: row.name } : {};
  };

  function postMilestoneToPageComment(
    spaceId: string,
    pageId: string,
    authorUserId: string,
    agentId: string | null,
    heading: string,
    details: string,
  ) {
    const page = db.select().from(pages).where(and(eq(pages.id, pageId), eq(pages.workspaceId, spaceId), isNull(pages.deletedAt))).get();
    if (!page || page.kind === "database") return;
    const threadId = randomUUID();
    const commentId = randomUUID();
    const body = `${heading}\n${details}`.trim().slice(0, 9500);
    db.insert(commentThreads).values({ id: threadId, pageId: page.id, anchorStart: null, anchorEnd: null, quote: "" }).run();
    db.insert(comments).values({ id: commentId, threadId, authorId: authorUserId, ...signedBy(agentId), body }).run();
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
        createdAt: agentMessages.createdAt,
      })
      .from(agentMessages)
      .where(eq(agentMessages.spaceId, spaceId))
      .orderBy(desc(agentMessages.seq))
      .limit(200)
      .all();
    const joinedAt = agentRow(agentId)?.createdAt;
    let unread = 0;
    for (const r of rows) {
      if (r.fromAgentId === agentId) continue;
      if (r.readBy.includes(agentId)) continue;
      const toIt = r.toAgentId === agentId || r.mentions.includes(agentId);
      if (toIt || (r.toAgentId === null && !(joinedAt && r.createdAt < joinedAt))) unread++;
    }
    return unread;
  }

  // --- Human Management Operations ---

  const newAgentToken = () => {
    const token = AGENT_TOKEN_PREFIX + newToken();
    return { token, tokenHash: hashToken(token), tokenPrefix: token.slice(0, AGENT_TOKEN_PREFIX.length + 6) };
  };

  /** Lets an identity into a space. */
  function addMembership(
    identity: typeof agentIdentities.$inferSelect,
    spaceId: string,
    input: Omit<CreateAgentTokenInput, "name" | "kind"> & { name?: string },
    now: Date,
  ) {
    // Let in again after it was taken out: with the history, duty and rules it had.
    const before = db
      .select()
      .from(agents)
      .where(and(eq(agents.identityId, identity.id), eq(agents.spaceId, spaceId)))
      .get();
    if (before && !before.revokedAt) return before;
    const archived = membershipsOf(identity.id)[0]?.archived ?? before?.archived ?? false;
    const row = before
      ? db
          .update(agents)
          .set({ archived, paused: archived || !!before.pausedReason, revokedAt: null, name: freeAgentName(spaceId, before.name), updatedAt: now })
          .where(eq(agents.id, before.id))
          .returning()
          .get()
      : db
          .insert(agents)
          .values({
            id: randomUUID(),
            spaceId,
            identityId: identity.id,
            archived,
            paused: archived,
            ownerUserId: identity.ownerUserId,
            name: input.name ?? freeAgentName(spaceId, identity.name),
            kind: identity.kind,
            capabilities: [...new Set(input.capabilities)],
            memoryScope: input.memoryScope ?? null,
            accepts: { capabilities: [], tokenBudget: null, until: null },
            budget: { tokensUsedToday: 0, costCentsUsedToday: 0, usageResetDay: shanghaiDay(now) },
            createdAt: now,
            updatedAt: now,
          })
          .returning()
          .get();
    if (identity.exceptSpaceIds.includes(spaceId)) {
      identity.exceptSpaceIds = identity.exceptSpaceIds.filter((id) => id !== spaceId);
      db.update(agentIdentities).set({ exceptSpaceIds: identity.exceptSpaceIds }).where(eq(agentIdentities.id, identity.id)).run();
    }
    logEvent(spaceId, "agent_added", {
      agentId: row.id,
      actorUserId: identity.ownerUserId,
      payload: { name: row.name, kind: row.kind, capabilities: row.capabilities },
      now,
    });
    return row;
  }

  function createAgentToken(spaceId: string, ownerUserId: string, input: CreateAgentTokenInput, now = new Date()) {
    const { token, ...hashed } = newAgentToken();
    const row = db.transaction(() => {
      const identity = db
        .insert(agentIdentities)
        .values({ id: randomUUID(), ownerUserId, kind: input.kind, name: input.name, ...hashed, createdAt: now })
        .returning()
        .get();
      return addMembership(identity, spaceId, input, now);
    });
    logEvent(spaceId, "token_created", {
      agentId: row.id,
      actorUserId: ownerUserId,
      payload: { name: row.name, kind: row.kind, capabilities: row.capabilities },
      now,
    });
    return { token, agent: toAgentInfo(row, undefined, now) };
  }

  /** A name no other active agent of the space has: "codex-laptop", then "codex-laptop-2"… */
  function freeAgentName(spaceId: string, wanted: string, excludeAgentId?: string): string {
    const taken = new Set(
      db
        .select({ id: agents.id, name: agents.name })
        .from(agents)
        .where(and(eq(agents.spaceId, spaceId), isNull(agents.revokedAt)))
        .all()
        .filter((a) => a.id !== excludeAgentId)
        .map((a) => a.name.toLowerCase()),
    );
    let name = wanted;
    for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${wanted}-${n}`;
    return name;
  }

  const membershipsOf = (identityId: string) =>
    db
      .select()
      .from(agents)
      .where(and(eq(agents.identityId, identityId), isNull(agents.revokedAt)))
      .orderBy(asc(agents.createdAt))
      .all();

  /** Lets an agent in the spaces it follows its owner into. Null once it was disconnected. */
  function syncSpaces(identity: typeof agentIdentities.$inferSelect, now = new Date()): typeof agentIdentities.$inferSelect | null {
    if (identity.revokedAt) return null;
    if (!identity.newSpaces) return identity;
    const has = membershipsOf(identity.id);
    for (const id of memberWorkspaceIds(db, identity.ownerUserId)) {
      if (has.some((m) => m.spaceId === id) || identity.exceptSpaceIds.includes(id) || !outsideTokenScope(() => getWorkspaceRole(db, identity.ownerUserId, id))) continue;
      addMembership(identity, id, { capabilities: has[0]?.capabilities ?? [] }, now);
    }
    return identity;
  }

  /**
   * Gives an agent of someone's computer its identity, and lets it in the spaces chosen. Connected again from the same
   * computer (it shows the tokens it had), it keeps its identity, spaces, duties and history: only the token is replaced.
   * Several identities it had, from when each space needed its own, become one.
   */
  function connectAgent(
    spaceIds: string[],
    ownerUserId: string,
    // `newSpaces`: also those they get later. `formerName`: what this computer's agent was called before names were shortened; not one somebody chose.
    input: {
      kind: AgentKind;
      name: string;
      formerName?: string;
      chosenName?: boolean;
      previousTokens: string[];
      newSpaces?: boolean;
      computerId?: string;
      accountFingerprint?: string;
      /** A revoked agent of this owner to bring back, already checked by the caller. */
      restoreIdentityId?: string;
    },
    now = new Date(),
  ): { token: string; memberships: AgentInfo[] } {
    const { token, ...hashed } = newAgentToken();
    const fp = input.accountFingerprint?.trim() || undefined;
    const memberships = db.transaction(() => {
      const byToken = input.previousTokens.length
        ? db
            .select()
            .from(agentIdentities)
            .where(
              and(
                inArray(agentIdentities.tokenHash, input.previousTokens.map(hashToken)),
                eq(agentIdentities.ownerUserId, ownerUserId),
                eq(agentIdentities.kind, input.kind),
                isNull(agentIdentities.revokedAt),
              ),
            )
            .orderBy(asc(agentIdentities.createdAt))
            .all()
        : [];
      // Enforce 1 CLI account = 1 Agent identity per (ownerUserId, kind, accountFingerprint).
      // Revoked identities stay eligible so a later login restores the earlier agent and its history.
      const byFingerprint = fp
        ? db
            .select()
            .from(agentIdentities)
            .where(and(eq(agentIdentities.ownerUserId, ownerUserId), eq(agentIdentities.kind, input.kind)))
            .orderBy(asc(agentIdentities.createdAt))
            .all()
            .filter((row) => row.accountFingerprint === fp || row.plan?.account?.fingerprint === fp)
        : [];
      const byTokenIncludingRevoked = input.previousTokens.length
        ? db
            .select()
            .from(agentIdentities)
            .where(
              and(
                inArray(agentIdentities.tokenHash, input.previousTokens.map(hashToken)),
                eq(agentIdentities.ownerUserId, ownerUserId),
                eq(agentIdentities.kind, input.kind),
              ),
            )
            .orderBy(asc(agentIdentities.createdAt))
            .all()
        : byToken;
      const toRestore = input.restoreIdentityId
        ? db.select().from(agentIdentities).where(eq(agentIdentities.id, input.restoreIdentityId)).all()
        : [];
      const merged = new Map<string, typeof agentIdentities.$inferSelect>();
      for (const row of [...toRestore, ...byFingerprint, ...byTokenIncludingRevoked]) merged.set(row.id, row);
      const [previous, ...others] = [...merged.values()].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
      const identity = previous
        ? db
            .update(agentIdentities)
            .set({
              ...hashed,
              revokedAt: null,
              purgedAt: null,
              ...(input.computerId ? { computerId: input.computerId } : {}),
              ...(fp ? { accountFingerprint: fp } : {}),
            })
            .where(eq(agentIdentities.id, previous.id))
            .returning()
            .get()
        : db
            .insert(agentIdentities)
            .values({
              id: randomUUID(),
              ownerUserId,
              kind: input.kind,
              name: input.name,
              computerId: input.computerId ?? null,
              accountFingerprint: fp ?? null,
              ...hashed,
              createdAt: now,
            })
            .returning()
            .get();
      for (const other of others) {
        const already = new Set(membershipsOf(identity.id).map((m) => m.spaceId));
        for (const m of membershipsOf(other.id)) {
          if (already.has(m.spaceId)) removeMembership(m, ownerUserId, now);
          else db.update(agents).set({ identityId: identity.id }).where(eq(agents.id, m.id)).run();
        }
        db.update(agentIdentities).set({ revokedAt: now }).where(eq(agentIdentities.id, other.id)).run();
      }
      if (input.formerName && input.formerName !== input.name) {
        for (const m of membershipsOf(identity.id)) {
          if (m.name === input.formerName) db.update(agents).set({ name: freeAgentName(m.spaceId, input.name) }).where(eq(agents.id, m.id)).run();
        }
        if (identity.name === input.formerName) {
          identity.name = input.name;
          db.update(agentIdentities).set({ name: input.name }).where(eq(agentIdentities.id, identity.id)).run();
        }
      }
      if (input.chosenName && previous && identity.name !== input.name) {
        for (const m of membershipsOf(identity.id)) db.update(agents).set({ name: freeAgentName(m.spaceId, input.name) }).where(eq(agents.id, m.id)).run();
        identity.name = input.name;
        db.update(agentIdentities).set({ name: input.name }).where(eq(agentIdentities.id, identity.id)).run();
      }
      for (const spaceId of spaceIds) addMembership(identity, spaceId, { capabilities: [] }, now);
      followOwner(identity, input.newSpaces ?? false);
      return membershipsOf(identity.id);
    });
    for (const row of memberships) {
      logEvent(row.spaceId, "token_created", {
        agentId: row.id,
        actorUserId: ownerUserId,
        payload: { name: row.name, kind: row.kind },
        now,
      });
    }
    closeStreams(memberships.map((m) => m.id));
    return { token, memberships: memberships.map((m) => toAgentInfo(m, undefined, now)) };
  }

  /** Whether an agent is let in the spaces its owner gets from now on: not in those they have and didn't choose. */
  function followOwner(identity: typeof agentIdentities.$inferSelect, newSpaces: boolean) {
    const chosen = membershipsOf(identity.id).map((m) => m.spaceId);
    const exceptSpaceIds = newSpaces ? memberWorkspaceIds(db, identity.ownerUserId).filter((id) => !chosen.includes(id)) : identity.exceptSpaceIds;
    db.update(agentIdentities).set({ newSpaces, exceptSpaceIds }).where(eq(agentIdentities.id, identity.id)).run();
  }

  /** Ends the streams of agents whose access changed: their runner connects again, with what they have now. */
  function closeStreams(agentIds: string[]) {
    for (const sub of [...subscribers]) {
      if (!sub.agentId || !agentIds.includes(sub.agentId)) continue;
      sub.close();
      subscribers.delete(sub);
    }
  }

  /** Takes an agent out of a space: at once, and what it was working on there waits for someone else. */
  function removeMembership(row: typeof agents.$inferSelect, actorUserId: string | null, now: Date, why?: string) {
    const updated = db
      .update(agents)
      .set({ revokedAt: now, status: "offline", currentTaskId: null, waitedAt: null, updatedAt: now })
      .where(eq(agents.id, row.id))
      .returning()
      .get();
    const activeTasks = db
      .select()
      .from(agentTasks)
      .where(and(eq(agentTasks.assigneeAgentId, row.id), inArray(agentTasks.status, ["claimed", "in_progress"])))
      .all();
    for (const t of activeTasks) {
      const blockedRow = db
        .update(agentTasks)
        .set({ status: "blocked", blockedReason: `Agent "${row.name}" was removed from the space`, updatedAt: now, version: t.version + 1 })
        .where(eq(agentTasks.id, t.id))
        .returning()
        .get();
      writeChatTaskReceipt(blockedRow, { now });
    }
    // Offered to it, or handed over: no longer.
    for (const t of db.select().from(agentTasks).where(and(eq(agentTasks.spaceId, row.spaceId), sql`${agentTasks.invitedAgentIds} LIKE ${`%"${row.id}"%`}`)).all()) {
      db.update(agentTasks).set({ invitedAgentIds: t.invitedAgentIds.filter((id) => id !== row.id) }).where(eq(agentTasks.id, t.id)).run();
    }
    closeStreams([row.id]);
    logEvent(row.spaceId, "agent_removed", {
      agentId: row.id,
      actorUserId,
      payload: { name: row.name, blockedTasks: activeTasks.map((t) => t.id), ...(why ? { why } : {}) },
      now,
    });
    for (const child of childrenOf(row.id)) reclaim(child, "parent_gone", now);
    // One that waits for work learns it at once.
    emitPush({ type: "agent_status", spaceId: row.spaceId, taskId: null, targetAgentId: null, summary: `${row.name} left` });
    return updated;
  }

  // --- Agents made by agents, for a part of their work ---

  const childrenOf = (agentId: string): AgentRow[] =>
    db
      .select({ agent: agents })
      .from(agents)
      .innerJoin(agentIdentities, eq(agentIdentities.id, agents.identityId))
      .where(and(eq(agentIdentities.parentAgentId, agentId), isNull(agents.revokedAt)))
      .all()
      .map((r) => r.agent);
  const treeUnder = (agentId: string): AgentRow[] => childrenOf(agentId).flatMap((c) => [c, ...treeUnder(c.id)]);

  /** An agent makes one of its own: same person, same space and project, at most what it can do itself, for a while. */
  function spawnAgent(caller: AgentCaller, input: AgentSpawnInput, now = new Date()): AgentInfo {
    if (caller.type !== "agent") throw new HttpError(403, "register_first", REGISTER_FIRST);
    const me = guardAgentAction(caller.agentId, { now });
    const identity = identityOf(me.identityId)!;
    if (identity.scope === "app") throw new HttpError(403, "register_first", REGISTER_FIRST);
    const limit = (message: string) => refused(me.spaceId, caller, "agent_spawn", new HttpError(409, "sub_agent_limit", message));
    if (ancestorsOf(me.id).length >= AGENT_LIMITS.subAgentDepth) {
      throw limit(`Sub-agents go ${AGENT_LIMITS.subAgentDepth} levels deep at most: do this yourself, or hand it back to the agent that made you.`);
    }
    if (childrenOf(me.id).length >= AGENT_LIMITS.subAgentsEach) {
      throw limit(`You have ${AGENT_LIMITS.subAgentsEach} sub-agents already: end one first (agent_leave with its agent_id).`);
    }
    if (treeUnder(rootOf(me.id)).length >= AGENT_LIMITS.subAgentsInTree) {
      throw limit(`There are ${AGENT_LIMITS.subAgentsInTree} sub-agents working on this already: wait for one to be done.`);
    }
    const mine = me.capabilities.map((c) => c.toLowerCase());
    const beyond = mine.length ? (input.capabilities ?? []).filter((c) => !mine.includes(c.toLowerCase())) : [];
    if (beyond.length) {
      throw refused(me.spaceId, caller, "agent_spawn", new HttpError(403, "beyond_parent", `A sub-agent can do no more than you: ${beyond.join(", ")} isn't among your capabilities.`));
    }
    const row = db.transaction(() => {
      const id = randomUUID();
      const made = db
        .insert(agentIdentities)
        .values({
          id,
          ownerUserId: me.ownerUserId,
          kind: me.kind,
          name: input.name,
          scope: "conversation",
          // The app that made it speaks for it.
          apiTokenId: identity.scope === "global" ? `agent:${identity.id}` : identity.apiTokenId,
          parentAgentId: me.id,
          // Which of several it is for can't be told: it then stays until its time is over.
          forTaskId: runningOf(identity).length > 1 ? null : me.currentTaskId,
          expiresAt: new Date(now.getTime() + (input.minutes ?? AGENT_LIMITS.subAgentMin) * 60_000),
          tokenHash: `conversation:${id}`,
          tokenPrefix: "",
          createdAt: now,
        })
        .returning()
        .get();
      const member = addMembership(made, me.spaceId, { capabilities: input.capabilities ?? me.capabilities }, now);
      return db
        .update(agents)
        .set({ projectId: me.projectId && !isRemoved(me.projectId, me.id) ? me.projectId : null, duty: input.duty, status: "online", lastHeartbeatAt: now, updatedAt: now })
        .where(eq(agents.id, member.id))
        .returning()
        .get();
    });
    notifySpaceUi(me.spaceId);
    return ownInfo(row, now);
  }

  /** Takes a sub-agent away: what it hadn't done goes back to the agent that made it. */
  function reclaim(row: AgentRow, why: "parent_gone" | "task_closed" | "expired" | "left", now: Date) {
    const parent = agentRow(parentOf(row.id)!);
    const back = isPresent(parent) ? parent.id : null;
    for (const t of openTasksOf(row.id, row.spaceId)) {
      if (t.reviewerAgentId === row.id) db.update(agentTasks).set({ reviewerAgentId: back }).where(eq(agentTasks.id, t.id)).run();
      if (!t.assigneeAgentIds.includes(row.id) && t.assigneeAgentId !== row.id) continue;
      if (t.status === "in_review") continue;
      const others = t.assigneeAgentIds.filter((id) => id !== row.id);
      const next = others.length ? others : back ? [back] : [];
      if (!next.length) {
        if (t.status !== "todo") continue;
        const blockedRow = db
          .update(agentTasks)
          .set({ status: "blocked", blockedReason: `Agent "${row.name}" was removed from the space`, updatedAt: now, version: t.version + 1 })
          .where(eq(agentTasks.id, t.id))
          .returning()
          .get();
        writeChatTaskReceipt(blockedRow, { now });
        continue;
      }
      db.update(agentTasks)
        .set({
          status: "todo",
          assigneeAgentIds: next,
          assigneeAgentId: next.length === 1 ? next[0]! : null,
          blockedReason: null,
          waitsFor: null,
          resumesAt: null,
          updatedAt: now,
          version: t.version + 1,
        })
        .where(eq(agentTasks.id, t.id))
        .run();
      const task = toTaskInfo(db.select().from(agentTasks).where(eq(agentTasks.id, t.id)).get()!);
      pushAssigned(task, next, `"${t.title}" came back from ${row.name}`);
    }
    db.update(agentIdentities).set({ revokedAt: now }).where(eq(agentIdentities.id, row.identityId)).run();
    told.delete(row.id);
    removeMembership(row, null, now, why);
  }

  /** An agent ends one it made, or one made by that one. */
  function endSubAgent(caller: AgentCaller, agentId: string, now = new Date()) {
    const row = agentRow(agentId);
    if (caller.type !== "agent" || !row || row.revokedAt || !ancestorsOf(agentId).includes(caller.agentId)) {
      throw new HttpError(404, "not_your_sub_agent", `"${agentId}" is not a sub-agent of yours.`);
    }
    reclaim(row, "left", now);
  }

  /** Takes out the agents whose person left the space: at once when that changes, and now and then. */
  function stopOrphans(spaceId?: string, now = new Date()) {
    const rows = db.select().from(agents).where(and(isNull(agents.revokedAt), spaceId ? eq(agents.spaceId, spaceId) : undefined)).all();
    const allowed = new Map<string, boolean>();
    for (const row of rows) {
      const key = `${row.ownerUserId} ${row.spaceId}`;
      if (!allowed.has(key)) allowed.set(key, mayWorkIn(row));
      if (allowed.get(key)) continue;
      if (agentRow(row.id)!.revokedAt) continue;
      removeMembership(row, null, now, "owner_lost_access");
    }
  }

  /** For the routes that change who may do what: the agents of whoever lost a space stop with the answer. */
  function stopWithOwners(routes: FastifyInstance) {
    routes.addHook("onSend", async (req, reply) => {
      if (req.method !== "GET" && reply.statusCode < 400) stopOrphans();
    });
  }

  /** Project access ends when membership ends. */
  const mayWorkIn = (row: Pick<AgentRow, "ownerUserId" | "spaceId">) => {
    const owner = db.select({ disabled: users.disabled }).from(users).where(eq(users.id, row.ownerUserId)).get();
    return !!owner && !owner.disabled && !!outsideTokenScope(() => getWorkspaceRole(db, row.ownerUserId, row.spaceId));
  };

  /**
   * Disconnects an agent. Its owner's word ends the agent itself, in all its spaces, and its token; an owner of the space
   * only takes it out of that space. Nobody else can.
   */
  function revokeAgentToken(spaceId: string, actorUserId: string, agentId: string, now = new Date()): AgentInfo {
    const row = db.select().from(agents).where(and(eq(agents.id, agentId), eq(agents.spaceId, spaceId))).get();
    if (!row) throw notFound();
    requireManager(spaceId, actorUserId, row, "agent_disconnect");
    if (row.ownerUserId === actorUserId) {
      db.update(agentIdentities).set({ revokedAt: now }).where(eq(agentIdentities.id, row.identityId)).run();
      for (const m of membershipsOf(row.identityId)) {
        removeMembership(m, actorUserId, now);
        logEvent(m.spaceId, "token_revoked", { agentId: m.id, actorUserId, payload: { name: m.name }, now });
      }
    } else if (!row.revokedAt) {
      removeMembership(row, actorUserId, now);
      // For good: it doesn't come back by itself.
      const identity = db.select().from(agentIdentities).where(eq(agentIdentities.id, row.identityId)).get();
      if (identity) {
        db.update(agentIdentities)
          .set({ exceptSpaceIds: [...new Set([...identity.exceptSpaceIds, spaceId])] })
          .where(eq(agentIdentities.id, identity.id))
          .run();
      }
    }
    return toAgentInfo(db.select().from(agents).where(eq(agents.id, row.id)).get()!, undefined, now);
  }

  /** The spaces an agent works in, chosen by its owner. The spaces are ones they can edit: the route checks it. */
  function setAgentSpaces(spaceId: string, ownerUserId: string, agentId: string, spaceIds: string[], newSpaces: boolean, now = new Date()): AgentInfo[] {
    const row = db.select().from(agents).where(and(eq(agents.id, agentId), eq(agents.spaceId, spaceId), isNull(agents.revokedAt))).get();
    if (!row) throw notFound();
    const identity = db.select().from(agentIdentities).where(eq(agentIdentities.id, row.identityId)).get();
    if (!identity || identity.revokedAt || identity.ownerUserId !== ownerUserId) {
      throw new HttpError(403, "forbidden", "Only the agent's owner can choose its spaces.");
    }
    if (identity.scope !== "global") throw new HttpError(400, "one_space", "A conversation works in the space it joined.");
    db.transaction(() => {
      for (const m of membershipsOf(identity.id)) if (!spaceIds.includes(m.spaceId)) removeMembership(m, ownerUserId, now);
      for (const id of new Set(spaceIds)) addMembership(identity, id, { capabilities: row.capabilities }, now);
      followOwner(identity, newSpaces);
    });
    const memberships = membershipsOf(identity.id);
    closeStreams(memberships.map((m) => m.id));
    return memberships.map((m) => toAgentInfo(m, undefined, now));
  }

  function requireManager(spaceId: string, actorUserId: string, row: AgentRow, action: string) {
    if (row.ownerUserId === actorUserId && row.spaceId === spaceId) return;
    throw refused(spaceId, { type: "human", userId: actorUserId }, action, notYours("Only the agent owner can change it."));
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
    requireManager(spaceId, actorUserId, row, "agent_update");
    if (input.archived !== undefined) {
      if (row.revokedAt || toAgentInfo(row, undefined, now).parentAgentId || scopeOf(row.identityId) !== "global" || Object.keys(input).length !== 1)
        throw new HttpError(400, "invalid_archive", "Only an active CLI can be archived separately.");
      const archived = input.archived;
      const members = membershipsOf(row.identityId);
      if (archived && members.some((m) => m.status === "busy" || toAgentInfo(m, undefined, now).runningTaskIds.length))
        throw new HttpError(409, "agent_busy", "Wait for running work to finish before archiving.");
      db.transaction(() => {
        for (const m of members) {
          if (m.archived === archived) continue;
          // Only release the pause introduced by archiving. Existing pause reasons survive.
          const paused = archived || m.pausedReason !== null;
          db.update(agents).set({ archived, paused, updatedAt: now }).where(eq(agents.id, m.id)).run();
          if (paused !== m.paused) logEvent(m.spaceId, paused ? "agent_paused" : "agent_resumed", {
            agentId: m.id, actorUserId, payload: { name: m.name, archived }, now,
          });
        }
      });
      for (const m of members) notifySpaceUi(m.spaceId);
      return toAgentInfo(db.select().from(agents).where(eq(agents.id, row.id)).get()!, undefined, now);
    }
    if (row.archived && input.paused === false) throw new HttpError(409, "agent_archived", "Restore this CLI first.");
    if (input.projectId) projectRow(spaceId, input.projectId);
    tune(row, input, { actorUserId, payload: { from: "settings" } });
    if (input.dispatchQuotaThreshold !== undefined) {
      const saved = savedThreshold(input.dispatchQuotaThreshold);
      db.update(agentIdentities)
        .set(saved)
        .where(eq(agentIdentities.id, row.identityId))
        .run();
      const memberIds = membershipsOf(row.identityId).map((m) => m.id);
      if (memberIds.length) {
        db.update(runnerAccounts)
          .set({ ...saved, updatedAt: now })
          .where(and(eq(runnerAccounts.ownerUserId, row.ownerUserId), inArray(runnerAccounts.agentId, memberIds)))
          .run();
      }
      for (const m of membershipsOf(row.identityId)) if (m.id !== row.id) notifySpaceUi(m.spaceId);
    }
    const nextPaused = input.paused ?? row.paused;
    const nextPausedReason = input.paused === undefined ? row.pausedReason : input.paused ? "manual" : null;
    if (input.paused === false) actionWindows.delete(row.id);
    const ownRules = input.overrides?.rules === undefined ? row.overrides.rules : input.overrides.rules;
    const overrides: AgentOverrides = ownRules ? { rules: ownRules } : {};

    if (input.name !== undefined) {
      // The same name in all its spaces, when its owner gives it. Revoked rows stay renameable so a later login can reuse the name.
      const everywhere =
        row.ownerUserId === actorUserId
          ? db.select().from(agents).where(eq(agents.identityId, row.identityId)).all()
          : [row];
      let chosen = input.name;
      for (const m of everywhere) {
        const nextName = freeAgentName(m.spaceId, input.name, m.id);
        if (m.id === row.id) chosen = nextName;
        if (nextName === m.name) continue;
        db.update(agents)
          .set({ name: nextName })
          .where(eq(agents.id, m.id))
          .run();
        if (m.id !== row.id) notifySpaceUi(m.spaceId);
      }
      if (row.ownerUserId === actorUserId) {
        db.update(agentIdentities).set({ name: chosen }).where(eq(agentIdentities.id, row.identityId)).run();
      }
    }
    const updated = db
      .update(agents)
      .set({
        ...(input.kind !== undefined ? { kind: input.kind } : {}),
        ...(input.duty !== undefined ? { duty: input.duty } : {}),
        ...(input.projectId !== undefined && scopeOf(row.identityId) === "conversation" ? { projectId: input.projectId } : {}),
        ...(input.capabilities !== undefined ? { capabilities: [...new Set(input.capabilities)] } : {}),
        ...(input.memoryScope !== undefined ? { memoryScope: input.memoryScope } : {}),
        ...(input.accepts !== undefined ? { accepts: input.accepts } : {}),
        paused: nextPaused,
        pausedReason: nextPausedReason,
        overrides,
        updatedAt: now,
      })
      .where(eq(agents.id, row.id))
      .returning()
      .get();

    if (input.overrides && JSON.stringify(overrides) !== JSON.stringify(row.overrides)) {
      logEvent(spaceId, "settings_updated", {
        agentId: row.id,
        actorUserId,
        payload: { agent: updated.name, rules: "updated" },
        now,
      });
    }
    if (input.duty !== undefined && input.duty !== row.duty) {
      logEvent(spaceId, "duty_changed", { agentId: row.id, actorUserId, payload: { duty: input.duty }, now });
    }
    if (input.duty !== undefined && input.duty !== row.duty) tellProfile(updated, now);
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
    const current = getSettings(spaceId, actorUserId);
    const rulesChanged = input.rules !== undefined && input.rules !== current.rules;
    const prevVersion = current.rulesVersion ?? 1;
    const nextVersion = rulesChanged ? prevVersion + 1 : prevVersion;
    if (rulesChanged) {
      db.update(users).set({
        agentRules: input.rules ?? current.rules,
        agentRulesVersion: nextVersion,
        agentRulesUpdatedAt: now,
      }).where(eq(users.id, actorUserId)).run();
    }
    const next = {
      spaceId,
      rules: current.rules,
      rulesVersion: current.rulesVersion,
      taskTokenBudget: input.taskTokenBudget === undefined ? current.taskTokenBudget : input.taskTokenBudget,
      updatedAt: now,
    };
    db.insert(spaceAgentSettings).values(next).onConflictDoUpdate({
      target: spaceAgentSettings.spaceId,
      set: { taskTokenBudget: next.taskTokenBudget, updatedAt: now },
    }).run();
    // That they changed, not the text, which may be long.
    if (rulesChanged) {
      logEvent(spaceId, "settings_updated", { actorUserId, payload: { rules: "updated", version: nextVersion }, now });
      app.agentRules?.recordDirectChange({
        spaceId,
        scope: "global",
        projectId: null,
        previousVersion: prevVersion,
        version: nextVersion,
        previousContent: current.rules,
        content: input.rules ?? current.rules,
        actorUserId,
        actorName: userNameOf(actorUserId),
        sourceKind: "web",
        now,
      });
    }
    return getSettings(spaceId, actorUserId);
  }

  // --- Projects ---

  const membersOf = (projectId: string) =>
    db.select().from(agentProjectMembers).where(eq(agentProjectMembers.projectId, projectId)).orderBy(asc(agentProjectMembers.joinedAt)).all();

  /** Whoever gets work of a project is on it from then on; those a person took out stay out. */
  function joinProject(projectId: string | null | undefined, agentIds: (string | null)[], now: Date) {
    const ids = agentIds.filter((id) => !!id) as string[];
    if (projectId && ids.length) db.insert(agentProjectMembers).values(ids.map((agentId) => ({ projectId, agentId, joinedAt: now }))).onConflictDoNothing().run();
  }

  const isRemoved = (projectId: string | null | undefined, agentId: string): boolean =>
    !!projectId &&
    !!db
      .select({ id: agentProjectMembers.agentId })
      .from(agentProjectMembers)
      .where(and(eq(agentProjectMembers.projectId, projectId), eq(agentProjectMembers.agentId, agentId), isNotNull(agentProjectMembers.removedAt)))
      .get();

  /** Nothing new of a project for those a person took out of it. */
  function requireMembers(projectId: string | null | undefined, agentIds: string[]) {
    const out = agentIds.find((id) => isRemoved(projectId, id));
    if (out) throw new HttpError(409, "removed_from_project", `${agentRow(out)?.name ?? "This agent"} was taken out of the project: a person lets it in again in Nootion, or give this to another agent.`);
  }

  /** Takes an agent, with its sub-agents, out of a project, or lets it in again. What it did there stays; what it works on, it ends. */
  function setProjectMember(spaceId: string, actorUserId: string, projectId: string, agentId: string, on: boolean, now = new Date()): AgentProject {
    const project = projectRow(spaceId, projectId);
    const agent = agentRow(agentId);
    if (!agent || agent.spaceId !== spaceId || (!on && !membersOf(projectId).some((m) => m.agentId === agentId))) {
      throw new HttpError(404, "agent_not_found", `There is no agent "${agentId}" ${on ? "in this space" : "on this project"}.`);
    }
    requireManager(spaceId, actorUserId, agent, "project_member");
    if (membersOf(projectId).some((m) => m.agentId === agentId && !m.removedAt) === on) return projectView(project, actorUserId);
    const ids = [agentId, ...membersOf(projectId).filter((m) => parentOf(m.agentId) === agentId).map((m) => m.agentId)];
    const without = (list: string[]) => list.filter((id) => !ids.includes(id));
    db.transaction(() => {
      if (on) {
        db.insert(agentProjectMembers)
          .values({ projectId, agentId, joinedAt: now })
          .onConflictDoUpdate({ target: [agentProjectMembers.projectId, agentProjectMembers.agentId], set: { removedAt: null } })
          .run();
        logEvent(spaceId, "project_member_added", { agentId, actorUserId, payload: { projectId, project: project.name, name: agent.name }, now });
        return;
      }
      db.update(agentProjectMembers).set({ removedAt: now }).where(and(eq(agentProjectMembers.projectId, projectId), inArray(agentProjectMembers.agentId, ids))).run();
      db.update(agentProjects)
        .set({
          assigneeAgentIds: without(project.assigneeAgentIds),
          ...(ids.includes(project.reviewerAgentId ?? "") ? { reviewerAgentId: null } : {}),
          updatedAt: now,
        })
        .where(eq(agentProjects.id, projectId))
        .run();
      // A conversation goes on for the whole space.
      db.update(agents).set({ projectId: null, updatedAt: now }).where(and(inArray(agents.id, ids), eq(agents.projectId, projectId))).run();
      // What it had not begun is for the others.
      const waiting = db
        .select()
        .from(agentTasks)
        .where(and(eq(agentTasks.projectId, projectId), notInArray(agentTasks.status, ["done", "cancelled"])))
        .all()
        .filter((x) => ids.includes(x.pendingHandoffToAgentId ?? "") || (["todo", "proposed"].includes(x.status) && !x.claimedAt && x.assigneeAgentIds.some((id) => ids.includes(id))));
      for (const x of waiting) {
        const begun = !["todo", "proposed"].includes(x.status) || !!x.claimedAt;
        const left = begun ? x.assigneeAgentIds : without(x.assigneeAgentIds);
        db.update(agentTasks)
          .set({
            assigneeAgentIds: left,
            ...(begun ? {} : { assigneeAgentId: left.length === 1 ? left[0]! : null }),
            ...(ids.includes(x.pendingHandoffToAgentId ?? "") ? { pendingHandoffToAgentId: null } : {}),
            updatedAt: now,
            version: x.version + 1,
          })
          .where(eq(agentTasks.id, x.id))
          .run();
      }
      logEvent(spaceId, "project_member_removed", { agentId, actorUserId, payload: { projectId, project: project.name, name: agent.name, returned: waiting.map((x) => x.id) }, now });
    });
    notifySpaceUi(spaceId);
    return projectView(projectRow(spaceId, projectId), actorUserId);
  }

  const toProject = ({ createdAt, updatedAt, archivedAt, ...p }: typeof agentProjects.$inferSelect, members = membersOf(p.id)): AgentProject => ({
    ...p,
    memberAgentIds: members.filter((m) => !m.removedAt).map((m) => m.agentId),
    removedAgentIds: members.filter((m) => m.removedAt).map((m) => m.agentId),
    archivedAt: archivedAt ? archivedAt.toISOString() : null,
    createdAt: createdAt.toISOString(),
    updatedAt: updatedAt.toISOString(),
  });

  function projectRow(spaceId: string, projectId: string) {
    const row = db.select().from(agentProjects).where(and(eq(agentProjects.id, projectId), eq(agentProjects.spaceId, spaceId))).get();
    if (!row) throw new HttpError(404, "unknown_project", `Project "${projectId}" does not exist in this space.`);
    return row;
  }

  const projectPeople = (spaceId: string) => db.select({ id: users.id, name: users.name, avatar: users.avatar })
    .from(effectiveWorkspaceMembers).innerJoin(users, eq(users.id, effectiveWorkspaceMembers.userId))
    .where(eq(effectiveWorkspaceMembers.workspaceId, spaceId)).all().map(u => ({ id: u.id, name: u.name, avatar: avatarUrl(u) }));

  const publicRepository = (repo: string) => /^(?:(?:https:\/\/github\.com\/|git@github\.com:))?[\w-]+\/[\w.-]+$/.test(repo) ? repo : "";
  const projectView = (row: typeof agentProjects.$inferSelect, viewerId?: string) =>
    viewerId && row.ownerUserId !== viewerId
      ? { ...toProject(row), repository: publicRepository(row.repository), repositories: row.repositories.map(publicRepository).filter(Boolean) }
      : toProject(row);
  const listProjects = (spaceId: string, viewerId?: string): AgentProject[] =>
    db.select().from(agentProjects).where(eq(agentProjects.spaceId, spaceId)).orderBy(asc(agentProjects.createdAt)).all().map((p) => projectView(p, viewerId));

  /** Its agents and pages, as sent: known in this space, each one once. */
  function checkedProject(spaceId: string, actorUserId: string, input: AgentProjectUpdate): AgentProjectUpdate {
    for (const id of input.assigneeAgentIds ?? []) validateAgentInSpace(spaceId, id, "Assignee agent");
    validateAgentInSpace(spaceId, input.reviewerAgentId, "Reviewer agent");
    for (const id of [...(input.assigneeAgentIds ?? []), input.reviewerAgentId]) {
      if (id && ownerOf(id) !== actorUserId) throw notYours("Choose your own agent.");
    }
    if (input.pageIds) validateTaskRelations(spaceId, [], input.pageIds);
    return {
      ...input,
      ...repositoryFields(input),
      ...(input.pageIds ? { pageIds: [...new Set(input.pageIds)] } : {}),
      ...(input.assigneeAgentIds ? { assigneeAgentIds: [...new Set(input.assigneeAgentIds)] } : {}),
    };
  }

  function repositoryFields(input: Pick<AgentProjectUpdate, "repository" | "repositories">) {
    const repositories = input.repositories ?? (input.repository === undefined ? undefined : input.repository ? [input.repository] : []);
    return repositories ? { repositories, repository: repositories[0] ?? "" } : {};
  }

  function taskRepository(spaceId: string, projectId: string | null, repository?: string, sourceChatId?: string | null, parentTaskId?: string | null) {
    const project = projectId ? projectRow(spaceId, projectId) : null;
    if (repository !== undefined && !project?.repositories.includes(repository)) {
      throw new HttpError(400, "unknown_repository", "Choose a repository configured in the project.");
    }
    if (!project) return null;
    const parent = parentTaskId ? db.select({ repository: agentTasks.repository }).from(agentTasks)
      .where(and(eq(agentTasks.id, parentTaskId), eq(agentTasks.projectId, project.id))).get() : undefined;
    const chat = sourceChatId ? db.select({ repository: agentChats.repository }).from(agentChats)
      .where(and(eq(agentChats.id, sourceChatId), eq(agentChats.projectId, project.id))).get() : undefined;
    return repository ?? parent?.repository ?? chat?.repository ?? (project.repository || null);
  }

  const projectActor = (userId: string, agentId?: string) => (agentId ? { agentId, actorUserId: null } : { actorUserId: userId });

  /** `byAgentId`: made by that agent, for its person, who owns it. */
  function createProject(spaceId: string, actorUserId: string, input: AgentProjectInput, now = new Date(), byAgentId?: string): AgentProject {
    const row = db
      .insert(agentProjects)
      .values({ ...checkedProject(spaceId, actorUserId, input), name: input.name, id: randomUUID(), spaceId, ownerUserId: actorUserId, createdAt: now, updatedAt: now })
      .returning()
      .get();
    joinProject(row.id, row.assigneeAgentIds, now);
    logEvent(spaceId, "project_created", { ...projectActor(actorUserId, byAgentId), payload: { projectId: row.id, project: row.name, actor: byAgentId ? "agent" : "person", ...(byAgentId ? { byAgentId } : {}) }, now });
    return toProject(row);
  }

  /** `byAgentId`: at the word of that agent. */
  function updateProject(spaceId: string, actorUserId: string, projectId: string, input: AgentProjectUpdate, now = new Date(), byAgentId?: string): AgentProject {
    const before = projectRow(spaceId, projectId);
    // What it had stays allowed: an agent disconnected or a page put in the trash since doesn't block the rest.
    const added = <T,>(next: T[] | undefined, had: T[]) => next?.filter((x) => !had.includes(x));
    checkedProject(spaceId, actorUserId, {
      pageIds: added(input.pageIds, before.pageIds),
      assigneeAgentIds: added(input.assigneeAgentIds, before.assigneeAgentIds),
      reviewerAgentId: input.reviewerAgentId === before.reviewerAgentId ? null : input.reviewerAgentId,
    });
    requireMembers(projectId, added(input.assigneeAgentIds, before.assigneeAgentIds) ?? []);
    const { archived, ...rest } = input;
    if (rest.assigneeAgentIds && before.assigneeAgentIds.some(id => ownerOf(id) !== actorUserId && !rest.assigneeAgentIds!.includes(id))) {
      throw notYours("Manage your own agents only.");
    }
    if (rest.reviewerAgentId !== undefined && before.reviewerAgentId && rest.reviewerAgentId !== before.reviewerAgentId && ownerOf(before.reviewerAgentId) !== actorUserId) {
      throw notYours("Manage your own agents only.");
    }
    if (before.ownerUserId !== actorUserId && (repositoryFields(rest).repositories ?? []).some((repo) => publicRepository(repo) !== repo)) {
      throw notYours("Choose a shared repository without local paths or credentials.");
    }
    if (before.ownerUserId !== actorUserId && repositoryFields(rest).repositories && before.repositories.some((repo) => publicRepository(repo) !== repo)) {
      throw notYours("Only the project owner can replace its private repository configuration.");
    }
    const rulesChanged = rest.rules !== undefined && rest.rules !== before.rules;
    const prevRulesVersion = before.rulesVersion;
    const nextRulesVersion = rulesChanged ? prevRulesVersion + 1 : prevRulesVersion;
    const row = db
      .update(agentProjects)
      .set({
        ...rest,
        ...repositoryFields(rest),
        ...(rulesChanged ? { rulesVersion: nextRulesVersion } : {}),
        ...(archived !== undefined ? { archivedAt: archived ? now : null } : {}),
        updatedAt: now,
      })
      .where(eq(agentProjects.id, before.id))
      .returning()
      .get();
    joinProject(row.id, row.assigneeAgentIds, now);
    if (rulesChanged) {
      app.agentRules?.recordDirectChange({
        spaceId,
        scope: "project",
        projectId: row.id,
        previousVersion: prevRulesVersion,
        version: nextRulesVersion,
        previousContent: before.rules,
        content: row.rules,
        actorUserId,
        actorAgentId: byAgentId ?? null,
        actorName: byAgentId ? (agentRow(byAgentId)?.name ?? "Agent") : userNameOf(actorUserId),
        sourceKind: byAgentId ? "mcp" : "web",
        now,
      });
    }
    logEvent(spaceId, "project_updated", { ...projectActor(actorUserId, byAgentId), payload: { projectId, project: row.name, changed: Object.keys(input), actor: byAgentId ? "agent" : "person", ...(byAgentId ? { byAgentId } : {}) }, now });
    notifySpaceUi(spaceId);
    return projectView(row, actorUserId);
  }

  /**
   * Through a token: its person changes their own projects, and all of them as an owner of the space; a conversation
   * those of its person, when they ask it to. The rules and the repository say how everyone's agents do its tasks.
   */
  function updateProjectAs(caller: AgentCaller, spaceId: string, projectId: string, input: AgentProjectUpdate, now = new Date()): AgentProject {
    const project = projectRow(spaceId, projectId);
    if (input.skipReview) throw new HttpError(403, "review_required", "Only a person, in Nootion, says that nobody reviews what is done in a project.");
    if (caller.type === "human") {
      if (currentTokenScope()?.readOnly) throw notYours("A write token is required.");

      return updateProject(spaceId, caller.userId, projectId, input, now);
    }
    const agent = guardAgentAction(caller.agentId, { now });
    if (scopeOf(agent.identityId) !== "conversation" || parentOf(agent.id)) {
      throw refused(spaceId, caller, "project_update", new HttpError(403, "forbidden", "Only a conversation changes a project, at the word of its person."));
    }
    if (project.ownerUserId !== caller.userId) {
      throw refused(spaceId, caller, "project_update", notYours(`Someone else made ${project.name}: people change it in Nootion.`));
    }
    return updateProject(spaceId, caller.userId, projectId, input, now, agent.id);
  }

  /** Its tasks and messages stay, outside of any project; what was remembered of it is archived. */
  function deleteProject(spaceId: string, actorUserId: string, projectId: string, now = new Date()) {
    const row = projectRow(spaceId, projectId);
    db.transaction(() => {
      db.update(memoryEntries).set({ status: "archived", updatedAt: now }).where(and(eq(memoryEntries.projectId, row.id), eq(memoryEntries.status, "active"))).run();
      db.delete(agentProjects).where(eq(agentProjects.id, row.id)).run();
    });
    logEvent(spaceId, "project_deleted", { actorUserId, payload: { projectId, project: row.name }, now });
  }

  /** The project a new task goes in (its parent's unless told otherwise), with who does its tasks when nobody is named. */
  function placeTask(caller: AgentCaller, spaceId: string, input: TaskCreateInput) {
    const parent = input.parentTaskId
      ? db.select().from(agentTasks).where(and(eq(agentTasks.id, input.parentTaskId), eq(agentTasks.spaceId, spaceId))).get()
      : undefined;
    if (input.parentTaskId && !parent) throw noTask(input.parentTaskId);
    // Of its parent, or of the conversation that makes it, unless told otherwise.
    const id = input.projectId !== undefined ? input.projectId : parent ? parent.projectId : caller.type === "agent" ? agentRow(caller.agentId)?.projectId : null;
    const project = id ? projectRow(spaceId, id) : null;
    if (parent && !concerns(caller.userId, parent) && !(caller.type === "human" && caller.spaceRole === "owner")) {
      throw refused(spaceId, caller, "task_split", notYours(`The task it would be a part of is ${userNameOf(parent.ownerUserId)}'s.`), { taskId: parent.id });
    }
    const named = givenTo(spaceId, input) ?? (project?.assigneeAgentIds ?? []).filter((id) => ownerOf(id) === caller.userId && !agentRow(id)?.revokedAt);
    requireMembers(project?.id, named);
    if (project) for (const agentId of named) requireReachable(caller, spaceId, agentId, "task_assign");
    const given = shareOut(caller, spaceId, named);
    validateAgentInSpace(spaceId, input.reviewerAgentId, "Reviewer agent");
    requireReachable(caller, spaceId, input.reviewerAgentId, "name_reviewer");
    joinProject(project?.id, given.given, new Date());
    return { projectId: project?.id ?? null, ...given, reviewerAgentId: input.reviewerAgentId ?? null };
  }

  // --- Conversations: agents that join by themselves through MCP ---

  /** An agent for itself: also which spaces it works in. */
  const ownInfo = (row: typeof agents.$inferSelect, now = new Date()): AgentInfo => ({
    ...toAgentInfo(row, undefined, now),
    spaceIds: membershipsOf(row.identityId).map((m) => m.spaceId),
    newSpaces: db.select({ on: agentIdentities.newSpaces }).from(agentIdentities).where(eq(agentIdentities.id, row.identityId)).get()?.on ?? false,
  });

  /** The project named, by its id or its name, among those of some spaces. */
  function projectNamed(text: string, spaceIds: string[]): typeof agentProjects.$inferSelect {
    const all = spaceIds.length ? db.select().from(agentProjects).where(inArray(agentProjects.spaceId, spaceIds)).orderBy(asc(agentProjects.createdAt)).all() : [];
    const same = all.filter((p) => p.id === text || p.name.toLowerCase() === text.toLowerCase());
    if (same.length === 1) return same[0]!;
    const names = new Map(db.select({ id: workspaces.id, name: workspaces.name }).from(workspaces).all().map((w) => [w.id, w.name]));
    const list = (projects: typeof all) => projects.map((p) => `"${p.name}" (${p.id}, in ${names.get(p.spaceId)})`).join(", ");
    if (same.length) throw new HttpError(409, "project_ambiguous", `Several projects have this name, pass the id: ${list(same)}.`);
    throw new HttpError(404, "project_not_found", `There is no project "${text}" here. ${all.length ? `There are: ${list(all)}.` : "There are no projects yet."} Ask the person which one, or make it with project_create.`);
  }

  /** Where a conversation joins: a project, or a space when it names no project. */
  function placeFor(input: Pick<AgentJoinInput, "project" | "space">, spaceIds: string[]): { spaceId: string; project: typeof agentProjects.$inferSelect | null } {
    const spaces = db.select({ id: workspaces.id, name: workspaces.name }).from(workspaces).where(inArray(workspaces.id, spaceIds)).all();
    const list = spaces.map((s) => `"${s.name}" (${s.id})`).join(", ");
    let among = spaces;
    if (input.space) {
      among = spaces.filter((s) => s.id === input.space || s.name.toLowerCase() === input.space!.toLowerCase());
      if (!among.length) throw new HttpError(404, "space_not_found", `This connection reaches no space "${input.space}" where agents may work. It reaches: ${list || "none"}.`);
    }
    if (input.project) {
      const project = projectNamed(
        input.project,
        among.map((s) => s.id),
      );
      return { spaceId: project.spaceId, project };
    }
    if (among.length === 1) return { spaceId: among[0]!.id, project: null };
    if (!among.length) throw new HttpError(403, "no_space", "This connection reaches no space where agents may work: its person must be able to edit one.");
    throw new HttpError(400, "space_required", `Which space? Ask the person. It reaches: ${list}. A project is not needed.`);
  }

  const openTasksOf = (agentId: string, spaceId: string) =>
    db
      .select()
      .from(agentTasks)
      .where(and(eq(agentTasks.spaceId, spaceId), inArray(agentTasks.status, ["todo", "claimed", "in_progress", "in_review", "blocked", "paused", "handoff_pending"])))
      .all()
      .filter((t) => t.assigneeAgentId === agentId || t.reviewerAgentId === agentId || t.assigneeAgentIds.includes(agentId));

  /** Tells an agent what it is there for from now on. */
  function tellProfile(row: typeof agents.$inferSelect, now: Date) {
    const message = insertSystemMessage(row.spaceId, {
      toAgentId: row.id,
      body: row.duty ? `**${row.name}**: your duty is now: ${row.duty}` : `**${row.name}**: you have no particular duty any more.`,
      now,
    });
    emitPush({ seq: message.seq, type: "message_received", spaceId: row.spaceId, taskId: null, targetAgentId: row.id, summary: message.body, message });
  }

  /**
   * A conversation joins as an agent of its own, under the name it gives, in one space; in a project, if it is there for that one. Under the name of one that
   * went away, it goes on as that one.
   */
  function joinConversation(via: { tokenId: string; userId: string; workspaceIds: string[]; kind: AgentKind }, input: AgentJoinInput, now = new Date()): AgentJoinResponse {
    const spaceIds = via.workspaceIds.filter((id) => getWorkspaceRole(db, via.userId, id));
    const wanted = input.resume ? agentRow(input.resume) : undefined;
    if (input.resume) {
      const identity = wanted && identityOf(wanted.identityId);
      if (!wanted || identity?.scope !== "conversation" || identity.parentAgentId || wanted.ownerUserId !== via.userId || !spaceIds.includes(wanted.spaceId)) {
        throw new HttpError(404, "unknown_conversation", `There is no conversation "${input.resume}" of yours: see conversation_list.`);
      }
      input = { ...input, name: wanted.name, project: input.project ?? wanted.projectId, space: wanted.spaceId };
    }
    const { spaceId, project } = placeFor(input, spaceIds);
    const projectId = project?.id ?? null;
    const before = db.select({ id: agents.id }).from(agents).where(and(eq(agents.spaceId, spaceId), eq(agents.ownerUserId, via.userId), eq(agents.name, input.name))).all();
    requireMembers(projectId, before.map((a) => a.id));
    let resumed = false;
    const row = db.transaction(() => {
      const named = db
        .select({ agent: agents, identity: agentIdentities })
        .from(agents)
        .innerJoin(agentIdentities, eq(agentIdentities.id, agents.identityId))
        .where(and(eq(agents.spaceId, spaceId), eq(agentIdentities.scope, "conversation"), eq(agentIdentities.ownerUserId, via.userId), isNull(agentIdentities.parentAgentId)))
        .orderBy(desc(agents.updatedAt))
        .all()
        .filter((r) => (wanted ? r.agent.id === wanted.id : r.agent.name.toLowerCase() === input.name.toLowerCase()));
      const there = named.find((r) => !r.agent.revokedAt && r.agent.status !== "offline");
      if (there) {
        throw new HttpError(
          409,
          "name_taken",
          `"${there.agent.name}" is already here. If that is you, go on with as_agent "${there.agent.id}" (agent_update changes your profile); otherwise join under a name of your own.`,
        );
      }
      const before = named[0];
      resumed = !!before;
      const identity = before
        ? db.update(agentIdentities).set({ apiTokenId: via.tokenId, kind: input.kind ?? via.kind, revokedAt: null }).where(eq(agentIdentities.id, before.identity.id)).returning().get()
        : (() => {
            const id = randomUUID();
            return db
              .insert(agentIdentities)
              .values({
                id,
                ownerUserId: via.userId,
                kind: input.kind ?? via.kind,
                name: input.name,
                scope: "conversation",
                apiTokenId: via.tokenId,
                tokenHash: `conversation:${id}`,
                tokenPrefix: "",
                createdAt: now,
              })
              .returning()
              .get();
          })();
      const member = addMembership(identity, spaceId, { capabilities: input.capabilities ?? [] }, now);
      return db
        .update(agents)
        .set({
          kind: identity.kind,
          projectId,
          ...(input.duty !== undefined ? { duty: input.duty } : {}),
          ...(input.capabilities ? { capabilities: [...new Set(input.capabilities)] } : {}),
          status: member.currentTaskId ? "busy" : "online",
          activity: "",
          waitedAt: null,
          lastHeartbeatAt: now,
          updatedAt: now,
        })
        .where(eq(agents.id, member.id))
        .returning()
        .get();
    });
    told.delete(row.id);
    joinProject(projectId, [row.id], now);
    logEvent(spaceId, "registered", { agentId: row.id, payload: { name: row.name, kind: row.kind, ...(project ? { projectId, project: project.name } : {}) }, now });
    emitPush({ type: "agent_status", spaceId, taskId: null, targetAgentId: null, summary: `${row.name} (${row.kind}) joined${project ? ` ${project.name}` : ""}` });
    return {
      agent: ownInfo(row, now),
      space: { id: spaceId, name: db.select({ name: workspaces.name }).from(workspaces).where(eq(workspaces.id, spaceId)).get()!.name },
      project: project ? projectView(project, via.userId) : null,
      rules: [settingsOf(row).rules, project?.rules].filter(Boolean).join("\n\n"),
      team: listAgents(spaceId, { now, viewer: { userId: via.userId } }).filter((a) => a.id !== row.id && (a.scope === "global" || a.projectId === projectId || projectId === null)),
      resumed,
      openTasks: openTasksOf(row.id, spaceId).map(({ id, title, status }) => ({ id, title, status })),
    };
  }

  /** The conversations a person had, latest first: gone or still there, to go on as one of them. */
  function listConversations(userId: string, spaceIds: string[]): AgentConversation[] {
    if (!spaceIds.length) return [];
    return db
      .select({ agent: agents, project: agentProjects.name })
      .from(agents)
      .innerJoin(agentIdentities, eq(agentIdentities.id, agents.identityId))
      .leftJoin(agentProjects, eq(agentProjects.id, agents.projectId))
      .where(and(inArray(agents.spaceId, spaceIds), eq(agents.ownerUserId, userId), eq(agentIdentities.scope, "conversation"), isNull(agentIdentities.parentAgentId)))
      .orderBy(desc(agents.lastHeartbeatAt))
      .limit(100)
      .all()
      .map(({ agent: a, project }) => ({
        agentId: a.id,
        name: a.name,
        kind: a.kind,
        duty: a.duty,
        spaceId: a.spaceId,
        projectId: a.projectId,
        projectName: project,
        here: !a.revokedAt && a.status !== "offline",
        lastSeenAt: a.lastHeartbeatAt?.toISOString() ?? null,
        openTasks: openTasksOf(a.id, a.spaceId).map(({ id, title, status }) => ({ id, title, status })),
      }));
  }

  /** The conversation an app says it is, checked: it joined with the same token. */
  function conversationOf(agentId: string, via: { tokenId: string }): { agentId: string; spaceId: string; name: string } {
    const found = db
      .select({ agent: agents, identity: agentIdentities })
      .from(agents)
      .innerJoin(agentIdentities, eq(agentIdentities.id, agents.identityId))
      .where(and(eq(agents.id, agentId), eq(agentIdentities.scope, "conversation"), eq(agentIdentities.apiTokenId, via.tokenId)))
      .get();
    if (!found) throw new HttpError(404, "unknown_agent", `"${agentId}" is not an agent of this connection: as_agent is the agent_id that agent_register answered. Call agent_register with your name to get it again.`);
    if (found.agent.revokedAt || found.identity.revokedAt) {
      throw new HttpError(403, "agent_disconnected", `${found.agent.name} left, or was disconnected in Nootion. Only if the person wants you back, call agent_register with the same name.`);
    }
    return { agentId: found.identity.id, spaceId: found.agent.spaceId, name: found.agent.name };
  }

  /** An agent changes its own profile, or a conversation the one of another agent of the same person. */
  function updateMember(caller: AgentCaller, spaceId: string, agentId: string, input: AgentProfileInput, now = new Date()): AgentInfo {
    if (caller.type !== "agent") throw new HttpError(403, "register_first", REGISTER_FIRST);
    const me = guardAgentAction(caller.agentId, { now });
    const row = db.select().from(agents).where(and(eq(agents.id, agentId), eq(agents.spaceId, spaceId), isNull(agents.revokedAt))).get();
    if (!row) throw new HttpError(404, "agent_not_found", `There is no agent "${agentId}" in this space: see agent_list.`);
    const self = row.id === me.id;
    const conversation = scopeOf(row.identityId) === "conversation";
    if (!self && row.ownerUserId !== me.ownerUserId) {
      throw refused(spaceId, caller, "agent_update", notYours(`${row.name} is ${userNameOf(row.ownerUserId)}'s: only they, or their agents, change its profile.`), { agentId });
    }
    if (!self && parentOf(me.id) && !ancestorsOf(row.id).includes(me.id)) {
      throw refused(spaceId, caller, "agent_update", new HttpError(403, "not_yours", "A sub-agent changes its own profile only."), { agentId });
    }
    if (!self && !ancestorsOf(row.id).includes(me.id)) {
      if (scopeOf(me.identityId) !== "conversation") throw new HttpError(403, "not_yours", "A global agent changes its own profile only: a conversation, or a person, changes the others'.");
    }
    if ((input.model !== undefined || input.effort !== undefined) && !input.personSaid) {
      throw new HttpError(400, "person_decides", "What a command line is started with by default is its person's to choose. For one task, set model and effort on that task (task_create, task_update). When the person asked for another default, say so with person_said.");
    }
    if (!self && input.activity !== undefined) throw new HttpError(403, "forbidden", "Only an agent itself says what it is doing.");
    if (input.project !== undefined && !conversation) throw new HttpError(403, "global_agent", "A global agent works for every project.");
    if (input.name && input.name !== row.name) {
      const taken = db
        .select({ name: agents.name })
        .from(agents)
        .where(and(eq(agents.spaceId, spaceId), isNull(agents.revokedAt), ne(agents.id, row.id)))
        .all()
        .some((a) => a.name.toLowerCase() === input.name!.toLowerCase());
      if (taken) throw new HttpError(409, "name_taken", `Another agent of the space is called "${input.name}".`);
      db.update(agentIdentities).set({ name: input.name }).where(eq(agentIdentities.id, row.identityId)).run();
      // The same in its other spaces.
      for (const m of membershipsOf(row.identityId)) {
        if (m.id === row.id) continue;
        db.update(agents).set({ name: freeAgentName(m.spaceId, input.name) }).where(eq(agents.id, m.id)).run();
        notifySpaceUi(m.spaceId);
      }
    }
    const projectId = input.project === undefined ? row.projectId : input.project === null ? null : projectNamed(input.project, [spaceId]).id;
    if (projectId !== row.projectId) requireMembers(projectId, [row.id]);
    joinProject(projectId, [row.id], now);
    tune(row, input, { taskId: me.currentTaskId, payload: { by: me.name, from: "agent_update", personSaid: input.personSaid } });
    const updated = db
      .update(agents)
      .set({
        ...(input.name ? { name: input.name } : {}),
        ...(input.duty !== undefined ? { duty: input.duty } : {}),
        ...(input.activity !== undefined ? { activity: input.activity } : {}),
        ...(input.capabilities ? { capabilities: [...new Set(input.capabilities)] } : {}),
        projectId,
        updatedAt: now,
      })
      .where(eq(agents.id, row.id))
      .returning()
      .get();
    if (updated.duty !== row.duty) logEvent(spaceId, "duty_changed", { agentId: row.id, payload: { duty: updated.duty, by: me.name }, now });
    if (!self && updated.duty !== row.duty) tellProfile(updated, now);
    notifySpaceUi(spaceId);
    return ownInfo(updated, now);
  }

  /** The conversation is over, or no longer works here. */
  function leaveConversation(caller: AgentCaller, now = new Date()) {
    const row = caller.type === "agent" ? db.select().from(agents).where(eq(agents.id, caller.agentId)).get() : undefined;
    if (!row || scopeOf(row.identityId) !== "conversation") throw new HttpError(400, "not_a_conversation", "Only an agent that joined with agent_register can leave: pass as_agent.");
    if (parentOf(row.id)) return reclaim(row, "left", now);
    db.update(agentIdentities).set({ revokedAt: now }).where(eq(agentIdentities.id, row.identityId)).run();
    removeMembership(row, row.ownerUserId, now);
    told.delete(row.id);
  }

  /** Takes conversations long gone off the list. Coming back under their name, they are who they were. */
  function clearConversations(now: Date) {
    const gone = db
      .select({ agent: agents })
      .from(agents)
      .innerJoin(agentIdentities, eq(agentIdentities.id, agents.identityId))
      .where(and(eq(agentIdentities.scope, "conversation"), isNull(agents.revokedAt), eq(agents.status, "offline"), lt(agents.lastHeartbeatAt, new Date(now.getTime() - CONVERSATION_KEPT_MS))))
      .all();
    for (const { agent } of gone) {
      if (parentOf(agent.id) || openTasksOf(agent.id, agent.spaceId).length) continue;
      leaveConversation({ type: "agent", agentId: agent.id, userId: agent.ownerUserId, spaceId: agent.spaceId, name: agent.name }, now);
    }
  }

  /** What there is to do for an agent, and whether some of it is news to it. */
  function workFor(row: typeof agents.$inferSelect, now: Date): { work: Omit<AgentWork, "agent">; keys: string[]; fresh: boolean } {
    const all = db.select().from(agentTasks).where(and(eq(agentTasks.spaceId, row.spaceId), ne(agentTasks.status, "cancelled"))).all();
    const byId = new Map(all.map((t) => [t.id, t]));
    const keys: string[] = [];
    const pick = (test: (t: (typeof all)[number]) => string | null) =>
      all.filter((t) => {
        const key = test(t);
        if (key) keys.push(`${t.id}:${key}`);
        return !!key;
      });
    const here = conversationsHere(row.spaceId, row.ownerUserId);
    const has = new Set(row.capabilities.map((c) => c.toLowerCase()));
    const asked = db
      .select()
      .from(agentMessages)
      .where(and(eq(agentMessages.spaceId, row.spaceId), eq(agentMessages.kind, "question"), isNull(agentMessages.answeredAt)))
      .orderBy(asc(agentMessages.seq))
      .all()
      .filter((m) => m.question);
    const questions = asked.filter((m) => m.question!.askedAgentId === row.id);
    for (const q of questions) keys.push(`${q.id}:question:${q.question!.remindedAt ?? 0}`);
    // Asked about, and not answered yet: the answer is what it waits for.
    const waits = new Set(asked.filter((m) => m.fromAgentId === row.id).map((m) => m.taskId));
    const inPlace = (projectId: string | null) => !row.projectId || projectId === row.projectId;
    const low = quotaLow(quotaOf(row), now) || thresholdOf(row, now).blocked;
    const tasks = pick((t) => {
      if (low && isNewTo(row.id, t)) return null;
      if (t.pendingHandoffToAgentId === row.id) return t.status === "paused" ? null : "handoff";
      if (t.assigneeAgentId === row.id && ["claimed", "in_progress"].includes(t.status)) return waits.has(t.id) ? null : `active:${t.attemptCount}`;
      // Given to nobody, it is there for whoever claims it first: a conversation that looks after a project hears of that one's only, and may claim any other.
      const open = openFor(row, t) && !row.currentTaskId && inPlace(t.projectId);
      const able = !t.requiredCapabilities.length || t.requiredCapabilities.some((c) => has.has(c.toLowerCase()));
      const given = open ? able : t.assigneeAgentId ? t.assigneeAgentId === row.id : t.assigneeAgentIds.includes(row.id);
      return given && t.status === "todo" && t.dependsOn.every((id) => byId.get(id)?.status === "done") ? "todo" : null;
    });
    const reviews = pick((t) => (t.status === "in_review" && t.reviewerAgentId === row.id ? `review:${t.version}` : null));
    const toDecide = pick((t) => {
      // What waits for an answer, or for its agent's plan, goes on by itself.
      const stuck = ["proposed", "blocked", "failed"].includes(t.status) ? !t.waitsFor : t.status === "in_review" && !t.reviewerAgentId;
      if (!stuck || (t.ownerUserId !== row.ownerUserId && !(t.createdByType === "agent" && t.createdById === row.id)) || t.assigneeAgentId === row.id || t.lastSubmittedByAgentId === row.id) return null;
      return whoDecides(here, all, t) === row.id ? `decide:${t.status}:${t.version}` : null;
    });
    const mine = new Set(tasks.map((t) => t.id));
    const unread = db
      .select()
      .from(agentMessages)
      .where(and(eq(agentMessages.spaceId, row.spaceId), sql`${agentMessages.createdAt} >= ${row.createdAt.getTime()}`))
      .orderBy(desc(agentMessages.seq))
      .limit(300)
      .all()
      .filter((m) => {
        if (m.fromAgentId === row.id || m.readBy.includes(row.id)) return false;
        // Told as a question, to whoever is asked now.
        if (m.question && (m.question.askedAgentId === row.id || m.toAgentId === row.id)) return false;
        if (m.toAgentId === row.id || m.mentions.includes(row.id)) return true;
        if (m.toAgentId || m.fromType === "system") return false;
        // Said to everyone by its person, or about its own tasks.
        const task = m.taskId ? byId.get(m.taskId) : undefined;
        if (task && mine.has(task.id) && task.assigneeAgentId === row.id) return true;
        return m.fromType === "human" && m.fromUserId === row.ownerUserId && !m.mentions.length && inPlace(task ? task.projectId : m.projectId);
      })
      .slice(0, 20)
      .reverse();
    const known = told.get(row.id);
    const news = keys.some((k) => now.getTime() - (known?.get(k) ?? 0) > TELL_AGAIN_MS);
    const names = nameMaps(row.spaceId);
    const show = (list: typeof all) => list.map((t) => toTaskInfo(t, names));
    return {
      work: { questions: questions.map((m) => toMessageInfo(m, names)), tasks: show(tasks), reviews: show(reviews), toDecide: show(toDecide), messages: unread.map((m) => toMessageInfo(m, names)) },
      keys,
      fresh: news || unread.length > 0,
    };
  }

  /** Resolves when something happens in a space, or after `ms`. */
  const somethingIn = (spaceId: string, ms: number, signal?: AbortSignal) =>
    new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        subscribers.delete(sub);
        signal?.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      // A moment later: one change often comes with others.
      const sub: StreamSubscriber = { spaceId, agentId: null, send: () => void setTimeout(done, 30), close: done };
      subscribers.add(sub);
      signal?.addEventListener("abort", done);
    });

  /** Answers as soon as there is something new for an agent to do, or with what there is after `timeoutSec`. */
  async function waitForWork(caller: AgentCaller, timeoutSec: number, signal?: AbortSignal): Promise<AgentWork> {
    if (caller.type !== "agent") throw new HttpError(403, "register_first", REGISTER_FIRST);
    const until = Date.now() + timeoutSec * 1000;
    const here = () => {
      const now = new Date();
      const row = guardAgentAction(caller.agentId, { countRate: false, now });
      if (scopeOf(row.identityId) === "app") throw new HttpError(403, "register_first", REGISTER_FIRST);
      if (!mayWorkIn(row)) throw new HttpError(403, "forbidden", "The agent owner is no longer a member.");
      return db
        .update(agents)
        .set({ waitedAt: now, lastHeartbeatAt: now, status: row.currentTaskId ? "busy" : "online", ...(row.currentTaskId ? {} : { activity: "" }) })
        .where(eq(agents.id, row.id))
        .returning()
        .get();
    };
    const before = db.select({ waitedAt: agents.waitedAt }).from(agents).where(eq(agents.id, caller.agentId)).get();
    let row = here();
    if (!before?.waitedAt) notifySpaceUi(row.spaceId);
    for (;;) {
      const now = new Date();
      const { work, keys, fresh } = workFor(row, now);
      if (fresh || Date.now() >= until || signal?.aborted || stopped) {
        const known = told.get(row.id) ?? new Map<string, number>();
        // What no longer waits is forgotten: should it come back, it is news.
        const next = new Map(keys.map((k) => [k, now.getTime() - (known.get(k) ?? 0) > TELL_AGAIN_MS ? now.getTime() : known.get(k)!]));
        if (!signal?.aborted) {
          told.set(row.id, next);
          for (const m of [...work.questions, ...work.messages]) markRead(m.id, row.id, now);
        }
        return { agent: ownInfo(here()), ...work };
      }
      await somethingIn(row.spaceId, Math.max(1, until - Date.now()), signal);
      row = here();
    }
  }

  // --- Questions: whoever asks waits, so an answer comes, or something else does ---

  /** Notes that someone has a message: whoever asked learns that the question arrived, whoever answered that it goes on. */
  function markRead(messageId: string, readerKey: string, now: Date) {
    const row = db.select().from(agentMessages).where(eq(agentMessages.id, messageId)).get();
    if (!row) return;
    if (!row.readBy.includes(readerKey)) db.update(agentMessages).set({ readBy: [...row.readBy, readerKey] }).where(eq(agentMessages.id, row.id)).run();
    if (row.question && row.question.askedAgentId === readerKey && !row.question.ackedAt && !row.answeredAt) {
      setQuestion(row.id, { ackedAt: now.getTime() });
      logEvent(row.spaceId, "question_acked", { agentId: readerKey, taskId: row.taskId, payload: { messageId: row.id, askToAckMs: now.getTime() - row.createdAt.getTime() }, now });
    }
    if (row.kind !== "answer" || row.toAgentId !== readerKey) return;
    const asked = db.select().from(agentMessages).where(and(eq(agentMessages.spaceId, row.spaceId), eq(agentMessages.kind, "question"), eq(agentMessages.fromAgentId, readerKey), sql`json_extract(${agentMessages.question}, '$.answerId') = ${row.id}`)).all();
    for (const q of asked) {
      if (q.question!.resumedAt) continue;
      setQuestion(q.id, { resumedAt: now.getTime() });
      logEvent(q.spaceId, "question_resumed", { agentId: readerKey, taskId: q.taskId, payload: { messageId: q.id, answerToResumeMs: now.getTime() - (q.answeredAt ?? now).getTime() }, now });
    }
  }

  function setQuestion(messageId: string, part: Partial<StoredQuestion>) {
    const row = db.select().from(agentMessages).where(eq(agentMessages.id, messageId)).get();
    if (row?.question) db.update(agentMessages).set({ question: { ...row.question, ...part } }).where(eq(agentMessages.id, messageId)).run();
  }

  /**
   * Who answers an agent's question when it names nobody, or whoever it named isn't there: the one that made it, the one
   * that gave the task, the one that gives work there, then any conversation of the same person. Null: people.
   */
  function whoAnswers(asker: AgentRow, task: TaskRow | undefined, projectId: string | null, tried: string[]): string | null {
    const ownerUserId = asker.ownerUserId;
    const free = (id: string | null | undefined): id is string => !!id && id !== asker.id && !tried.includes(id) && ownerOf(id) === ownerUserId && isPresent(agentRow(id));
    const above = ancestorsOf(asker.id).find(free);
    if (above) return above;
    if (task?.createdByType === "agent" && free(task.createdById)) return task.createdById;
    const here = conversationsHere(asker.spaceId, ownerUserId).filter((a) => free(a.id));
    const all = db.select().from(agentTasks).where(eq(agentTasks.spaceId, asker.spaceId)).all();
    const place = task ? task.projectId : projectId;
    const gives = task ? whoDecides(here, all, task) : whoGivesWork(here, all, place, asker.id);
    if (gives) return gives;
    const near = here.filter((a) => !a.projectId || a.projectId === place);
    return (near.find((a) => a.waitedAt) ?? near[0])?.id ?? null;
  }

  /** The answer to a question: its asker goes on at once. */
  function settleQuestion(asked: typeof agentMessages.$inferSelect, answer: typeof agentMessages.$inferSelect, now: Date) {
    const q = asked.question;
    db.update(agentMessages)
      .set({ answeredAt: now, ...(q ? { question: { ...q, answerId: answer.id, ...(answer.fromType === "system" ? { defaultedAt: now.getTime() } : {}) } } : {}) })
      .where(eq(agentMessages.id, asked.id))
      .run();
    if (!q) return;
    logEvent(asked.spaceId, answer.fromType === "system" ? "question_defaulted" : "question_answered", {
      agentId: answer.fromType === "system" ? asked.fromAgentId : answer.fromAgentId,
      actorUserId: answer.fromUserId,
      taskId: asked.taskId,
      payload: { messageId: asked.id, answerId: answer.id, askToAnswerMs: now.getTime() - asked.createdAt.getTime(), ...(q.defaultAction && answer.fromType === "system" ? { action: q.defaultAction } : {}) },
      now,
    });
    const task = asked.taskId ? db.select().from(agentTasks).where(eq(agentTasks.id, asked.taskId)).get() : undefined;
    if (task && q.budget) {
      const stopOption = q.options[q.options.length - 1];
      const unlimitedOption = q.options.length >= 3 ? q.options[1] : null;
      if (stopOption && answer.body.trim() === stopOption) {
        db.update(agentTasks)
          .set({ status: "paused", blockedReason: null, waitsFor: null, paused: { at: now.toISOString(), byName: userNameOf(answer.fromUserId!), byUserId: answer.fromUserId, from: "in_progress" }, updatedAt: now, version: task.version + 1 })
          .where(eq(agentTasks.id, task.id))
          .run();
        return;
      }
      const before = task.tokenBudget;
      task.tokenBudget = unlimitedOption && answer.body.trim() === unlimitedOption ? null : task.tokensUsed + q.budget;
      const by = { agentId: answer.fromAgentId, actorUserId: answer.fromUserId };
      db.update(agentTasks)
        .set({ tokenBudget: task.tokenBudget, tokenBudgetBy: { type: by.actorUserId ? "human" : "agent", id: by.actorUserId ?? by.agentId, at: now.toISOString() } })
        .where(eq(agentTasks.id, task.id))
        .run();
      logEvent(task.spaceId, "task_budget_changed", { ...by, taskId: task.id, payload: { before, after: task.tokenBudget, tokensUsed: task.tokensUsed }, now });
    }
    if (task?.status === "blocked" && task.waitsFor === "answer") letGoOn(task, `Answered: ${answer.body.slice(0, 300)}`, now);
  }

  /** A task that waited for something goes on by itself, with the agent that was on it. */
  function letGoOn(task: TaskRow, note: string, now: Date) {
    const status: AgentTaskStatus = task.assigneeAgentId ? "in_progress" : "todo";
    const updated = db
      .update(agentTasks)
      .set({ status, blockedReason: null, waitsFor: null, resumesAt: null, updatedAt: now, version: task.version + 1 })
      .where(eq(agentTasks.id, task.id))
      .returning()
      .get();
    // Cancel any pending blocked-wakeup messages for this task so the source chat never wakes up for a resolved block.
    const blockedWakePrefix = chatWakeupTaskPrefix(task.id, "blocked");
    db.update(agentMessages)
      .set({ toAgentId: null })
      .where(and(eq(agentMessages.spaceId, task.spaceId), like(agentMessages.id, `${blockedWakePrefix}%`)))
      .run();
    logEvent(task.spaceId, "task_unblocked", { agentId: task.assigneeAgentId, taskId: task.id, payload: { nextStatus: status, note, by: "itself" }, now });
    emitPush({ type: "task_assigned", spaceId: task.spaceId, taskId: task.id, targetAgentId: task.assigneeAgentId, summary: `Task "${task.title}" goes on`, task: toTaskInfo(updated) });
  }

  /** Asks the next one, because the one asked isn't there or doesn't answer; people in the end. */
  function passOn(row: typeof agentMessages.$inferSelect, why: "offline" | "late", now: Date) {
    const q = row.question!;
    const asker = agentRow(row.fromAgentId!)!;
    const task = row.taskId ? db.select().from(agentTasks).where(eq(agentTasks.id, row.taskId)).get() : undefined;
    const tried = [...new Set([...q.tried, ...(q.askedAgentId ? [q.askedAgentId] : [])])];
    const next = whoAnswers(asker, task, row.projectId, tried);
    db.update(agentMessages)
      .set({ toAgentId: next, readBy: row.readBy.filter((id) => id !== next), question: { ...q, askedAgentId: next, tried, ackedAt: undefined, escalatedAt: now.getTime(), ...(why === "late" ? { remindedAt: now.getTime() } : {}) } })
      .where(eq(agentMessages.id, row.id))
      .run();
    const from = q.askedAgentId ? agentRow(q.askedAgentId)?.name : undefined;
    logEvent(row.spaceId, "question_escalated", { agentId: row.fromAgentId, taskId: row.taskId, payload: { messageId: row.id, why, from, to: next ? agentRow(next)!.name : null }, now });
    push(row.id, next);
  }

  /** Tells the one asked of a question that waits for them. */
  function push(messageId: string, targetAgentId: string | null) {
    const message = toMessageInfo(db.select().from(agentMessages).where(eq(agentMessages.id, messageId)).get()!);
    emitPush({ seq: betweenMessages(), type: "message_received", spaceId: message.spaceId, taskId: message.taskId, targetAgentId, summary: `${message.senderName} asks: ${message.body.slice(0, 120)}`, message });
    if (!targetAgentId) notifyQuestion(db.select().from(agentMessages).where(eq(agentMessages.id, messageId)).get()!);
  }

  /** The time is up: the default is done, or, without one, the task waits, and the question stays for whoever comes. */
  function timeUp(row: typeof agentMessages.$inferSelect, now: Date) {
    const q = row.question!;
    if (q.defaultAction) {
      const answer = insertMessage({
        spaceId: row.spaceId,
        taskId: row.taskId,
        projectId: row.projectId,
        threadId: row.threadId,
        fromType: "system",
        toAgentId: row.fromAgentId,
        kind: "answer",
        body: `Nobody answered in time: go on with your default: ${q.defaultAction}`,
        replyToId: row.id,
        createdAt: now,
      });
      settleQuestion(row, answer, now);
      const message = toMessageInfo(answer);
      emitPush({ seq: message.seq, type: "message_received", spaceId: row.spaceId, taskId: row.taskId, targetAgentId: row.fromAgentId, summary: message.body, message });
      return;
    }
    db.update(agentMessages)
      .set({ question: { ...q, hungAt: now.getTime(), escalatedAt: q.escalatedAt ?? now.getTime() } })
      .where(eq(agentMessages.id, row.id))
      .run();
    const sec = Math.round((q.deadlineAt - row.createdAt.getTime()) / 1000);
    const task = row.taskId ? db.select().from(agentTasks).where(eq(agentTasks.id, row.taskId)).get() : undefined;
    if (task && ["claimed", "in_progress"].includes(task.status)) {
      setBlocked(task, { reason: `Question/approval timed out after ${sec}s: ${row.body.slice(0, 120)}`, waitsFor: "answer" }, now);
    }
    logEvent(row.spaceId, "question_escalated", { agentId: row.fromAgentId, taskId: row.taskId, payload: { messageId: row.id, why: "unanswered", to: null }, now });
    push(row.id, null);
  }

  /** Follows up on the questions nobody answered. */
  function sweepQuestions(now: Date): string[] {
    const late: string[] = [];
    const open = db
      .select()
      .from(agentMessages)
      .where(and(eq(agentMessages.kind, "question"), eq(agentMessages.fromType, "agent"), isNull(agentMessages.answeredAt)))
      .all();
    for (const row of open) {
      const q = row.question;
      if (!q) continue;
      const asker = row.fromAgentId ? agentRow(row.fromAgentId) : undefined;
      const task = row.taskId ? db.select().from(agentTasks).where(eq(agentTasks.id, row.taskId)).get() : undefined;
      // Nobody waits for it any more.
      if (!asker || asker.revokedAt || (task && ["done", "cancelled"].includes(task.status))) {
        db.update(agentMessages).set({ answeredAt: now }).where(eq(agentMessages.id, row.id)).run();
        continue;
      }
      if (q.hungAt) continue;
      const [asked, at] = [row.createdAt.getTime(), now.getTime()];
      const part = (at - asked) / Math.max(1, q.deadlineAt - asked);
      const who = q.askedAgentId ? agentRow(q.askedAgentId) : undefined;
      if (part >= 1) {
        late.push(row.id);
        timeUp(row, now);
      } else if (who && !isPresent(who)) passOn(row, "offline", now);
      else if (who && part >= 0.75 && !(q.escalatedAt && q.remindedAt)) {
        late.push(row.id);
        passOn(row, "late", now);
      } else if (who && part >= 0.5 && !q.remindedAt) {
        setQuestion(row.id, { remindedAt: at });
        logEvent(row.spaceId, "question_reminded", { agentId: row.fromAgentId, taskId: row.taskId, payload: { messageId: row.id, to: who.name }, now });
        push(row.id, who.id);
      }
    }
    return late;
  }

  /** Too much talk without a result: both sides are told, and a person says whether it goes on. */
  function tripRounds(spaceId: string, taskId: string | null, threadId: string, text: string, now: Date) {
    // Said already, and no person came since.
    const last = db
      .select()
      .from(agentMessages)
      .where(and(eq(agentMessages.spaceId, spaceId), eq(agentMessages.threadId, threadId), or(eq(agentMessages.fromType, "human"), eq(agentMessages.body, text))))
      .orderBy(desc(agentMessages.seq))
      .limit(1)
      .get();
    if (last?.fromType === "system" && !last.answeredAt) return;
    const talkers = db
      .selectDistinct({ id: agentMessages.fromAgentId })
      .from(agentMessages)
      .where(and(eq(agentMessages.spaceId, spaceId), eq(agentMessages.threadId, threadId), eq(agentMessages.fromType, "agent")))
      .all()
      .flatMap((r) => (r.id ? [r.id] : []));
    const row = insertMessage({
      spaceId,
      taskId,
      threadId,
      fromType: "system",
      // Of a task, it waits for a person as a question does.
      kind: taskId ? "question" : "system",
      body: text,
      mentions: talkers,
      createdAt: now,
      ...(taskId ? { question: { options: [], recommended: null, defaultAction: null, deadlineAt: now.getTime(), askedAgentId: null, tried: [], escalatedAt: now.getTime(), hungAt: now.getTime() } } : {}),
    });
    const message = toMessageInfo(row);
    emitPush({ seq: message.seq, type: "system_alert", spaceId, taskId, targetAgentId: null, summary: message.body, message });
    if (taskId) notifyQuestion(row);
  }

  function insertMessage(values: Omit<typeof agentMessages.$inferInsert, "id" | "seq"> & { id?: string }) {
    return db
      .insert(agentMessages)
      .values({ id: randomUUID(), ...values, seq: lastMessageSeq() + 1 })
      .returning()
      .get();
  }

  /** The account an app is used with, as far as the maker's plan goes: the apps of one maker share it. */
  const planOf = (kind: string) => (kind.startsWith("claude") ? "claude" : kind);

  /** Another agent of the same person says that the plan it shares with this one is used up. */
  function usedUpElsewhere(agent: AgentRow, now: Date): AgentQuota | null {
    return (
      db
        .select()
        .from(agentIdentities)
        .where(and(eq(agentIdentities.ownerUserId, agent.ownerUserId), ne(agentIdentities.id, agent.identityId), isNull(agentIdentities.revokedAt), isNotNull(agentIdentities.quota)))
        .all()
        .find((i) => planOf(i.kind) === planOf(agent.kind) && ["exhausted", "probing"].includes(i.quota!.state) && !i.quota!.inferred && !(i.quota!.resetsAt && new Date(i.quota!.resetsAt) <= now))?.quota ?? null
    );
  }

  /** Latest probe evidence for a blocked task: from the task's latest task_blocked event or its assignee's quota probe. */
  function blockedProbeOf(row: TaskRow): AgentQuotaProbe | null {
    const ev = db
      .select({ payload: agentEvents.payload })
      .from(agentEvents)
      .where(and(eq(agentEvents.taskId, row.id), eq(agentEvents.eventType, "task_blocked")))
      .orderBy(desc(agentEvents.createdAt))
      .limit(1)
      .get();
    const fromEvent = ev?.payload?.probe as AgentQuotaProbe | undefined;
    if (fromEvent && typeof fromEvent === "object" && typeof fromEvent.at === "string") return fromEvent;
    if (row.assigneeAgentId && (row.waitsFor === "quota" || /^(Signed out|Quota exhausted):/i.test(row.blockedReason ?? ""))) {
      const a = agentRow(row.assigneeAgentId);
      const fromAgent = a ? quotaOf(a)?.probe : null;
      if (fromAgent) return fromAgent;
    }
    return null;
  }

  /** Normalizes a block reason so repeated same-reason cycles can be counted reliably. */
  const blockReasonKey = (reason: string) =>
    reason
      .replace(/\s*\(\d+x\s*—[^)]*\)\s*$/, "")
      .toLowerCase()
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 120);

  /** Counts consecutive same-reason quota/auth blocks on a task since its last real progress or human unblock. */
  function consecutiveSameReasonBlocks(taskId: string, reasonKey: string): number {
    const recent = db
      .select({ eventType: agentEvents.eventType, actorUserId: agentEvents.actorUserId, payload: agentEvents.payload })
      .from(agentEvents)
      .where(eq(agentEvents.taskId, taskId))
      .orderBy(desc(agentEvents.createdAt))
      .limit(40)
      .all();
    let count = 0;
    for (const ev of recent) {
      if (ev.eventType === "task_blocked") {
        const r = typeof ev.payload.reason === "string" ? blockReasonKey(ev.payload.reason) : "";
        if (r === reasonKey) {
          count++;
          continue;
        }
        break;
      }
      if (ev.eventType === "task_unblocked") {
        // Automatic unblock without human intervention is part of the same loop; human unblock resets only if followed by real work,
        // wait: allow human unblock to reset one fresh attempt window so Carlos can manually retry after fixing.
        if (ev.actorUserId) break;
        continue;
      }
      if (ev.eventType === "task_progress") {
        const note = typeof ev.payload.progressNote === "string" ? ev.payload.progressNote.trim() : "";
        // Runner's automatic "Started" progress note before failing immediately doesn't count as real progress.
        if (/^(已开始|Started)\b/i.test(note)) continue;
        break;
      }
      if (ev.eventType === "task_submitted" || ev.eventType === "task_reviewed") break;
    }
    return count;
  }

  /** A conversation does something: its model answers, whatever was said or thought of its plan before. */
  function spokeAgain(identityId: string, now: Date) {
    // Global runners poll inbox/tasks every 30s while signed out or quota exhausted; never treat runner API calls as CLI recovery.
    if (scopeOf(identityId) === "global") return;
    const quota = identityOf(identityId)?.quota;
    // A sub-agent thinks with the plan of the conversation that made it: that one's is there again too.
    const above = db.select({ parentAgentId: agentIdentities.parentAgentId }).from(agentIdentities).where(eq(agentIdentities.id, identityId)).get()?.parentAgentId;
    const parent = quotaOut(quota) && above ? agentRow(above) : undefined;
    if (parent && !parent.revokedAt && scopeOf(parent.identityId) === "conversation" && quotaOut(quotaOf(parent))) return spokeAgain(parent.identityId, now);
    // What it still does in the turn in which it said so itself doesn't count.
    if (quotaOut(quota) && (quota!.inferred || now.getTime() - new Date(quota!.since).getTime() > 60_000)) {
      // There again, for the work of its sub-agents that comes back to it.
      db.update(agents).set({ status: "online" }).where(and(eq(agents.identityId, identityId), eq(agents.status, "offline"), eq(agents.paused, false), isNull(agents.revokedAt))).run();
      setQuota(identityId, null, now);
    }
  }

  // --- The plan of an agent's app: used up, it stays, and goes on once it is there again ---

  /** Sanitizes probe diagnostic strings as defense-in-depth before persistence or display. */
  const sanitizeProbe = (probe: AgentQuotaProbe | null | undefined): AgentQuotaProbe | null =>
    probe
      ? {
          ...probe,
          command: sanitizeSensitiveText(probe.command, 300),
          output: sanitizeSensitiveText(probe.output, 2000),
          basis: sanitizeSensitiveText(probe.basis, 400),
          ...(probe.sessionHint ? { sessionHint: sanitizeSensitiveText(probe.sessionHint, 400) } : {}),
        }
      : null;

  /** What the runner says of the plan, for the agent in all its spaces, and for the sub-agents that live on the same plan. */
  function setQuota(identityId: string, input: Exclude<AgentHeartbeatInput["quota"], undefined>, now: Date, inferred = false, fromParent = false) {
    const before = identityOf(identityId)!.quota ?? null;
    if (!input && !before) return;
    const next: AgentQuota | null = input && {
      ...input,
      reason: sanitizeSensitiveText(input.reason, 500),
      ...(input.probe !== undefined ? { probe: sanitizeProbe(input.probe) } : {}),
      ...(inferred ? { inferred } : {}),
      since:
        before && quotaOut(before) === quotaOut(input) && before.state === input.state && !(input.state === "low" && scopeOf(identityId) !== "global")
          ? before.since
          : now.toISOString(),
    };
    db.update(agentIdentities).set({ quota: next }).where(eq(agentIdentities.id, identityId)).run();
    const out = quotaOut(next);
    const what = next?.state === "signed_out" ? "Signed out" : "Quota exhausted";
    for (const m of membershipsOf(identityId)) {
      const tasks = db.select().from(agentTasks).where(and(eq(agentTasks.spaceId, m.spaceId), eq(agentTasks.assigneeAgentId, m.id))).all();
      if (out) {
        if (!quotaOut(before) && !fromParent) {
          logEvent(m.spaceId, "quota_exhausted", {
            agentId: m.id,
            payload: {
              state: next!.state,
              reason: next!.reason,
              resetsAt: next!.resetsAt,
              ...(next!.probe ? { probe: next!.probe } : {}),
              ...(inferred ? { inferred } : {}),
            },
            now,
          });
        }
        for (const t of tasks) {
          if (["claimed", "in_progress"].includes(t.status)) {
            setBlocked(
              t,
              {
                reason: `${what}: ${m.name}`,
                waitsFor: next!.probe?.loopStopped ? undefined : "quota",
                resumesAt: next!.probe?.loopStopped ? null : next!.resetsAt,
                probe: next!.probe ?? null,
              },
              now,
            );
          } else if (t.waitsFor === "quota") {
            db.update(agentTasks)
              .set({ resumesAt: next!.resetsAt ? new Date(next!.resetsAt) : null })
              .where(eq(agentTasks.id, t.id))
              .run();
          }
        }
      } else if (quotaOut(before)) {
        if (!fromParent) {
          logEvent(m.spaceId, "quota_recovered", {
            agentId: m.id,
            payload: {
              afterMs: now.getTime() - new Date(before!.since).getTime(),
              ...(next?.state === "unknown" ? { outcome: "unknown", probe: next.probe ?? null } : {}),
            },
            now,
          });
        } else if (m.status === "offline") {
          // Gone meanwhile: what it had goes back to the one that made it.
          reclaim(m, "left", now);
          continue;
        }
        tellTakenOver(m, before!.since, now);
        for (const t of tasks) {
          // Older runners cleared waitsFor after repeated exhaustion.
          const legacyHold = !t.waitsFor && /^Quota exhausted:.*auto-resume paused\)$/i.test(t.blockedReason ?? "");
          if (t.status === "blocked" && (t.waitsFor === "quota" || legacyHold)) letGoOn(t, `The plan of ${m.name} is there again`, now);
        }
      } else if (next?.state === "low" && before?.state !== "low") {
        logEvent(m.spaceId, "quota_low", { agentId: m.id, payload: { reason: next.reason, resetsAt: next.resetsAt }, now });
      }
      if (out || quotaOut(before)) for (const child of childrenOf(m.id)) setQuota(child.identityId, out ? input : null, now, inferred, true);
      notifySpaceUi(m.spaceId);
      if (!out && (quotaOut(before) || quotaLow(before, now)) && !quotaLow(next, now)) {
        app.agentSchedules?.onAgentAvailable(m.id, now);
      }
    }
  }

  /** Stops a task where it stands, and tells who gave it. Deduplicates identical blocks and stops auto-resume loops after MAX_SAME_REASON_BLOCK_CYCLES. */
  function setBlocked(
    task: TaskRow,
    why: { reason: string; waitsFor?: "answer" | "quota"; resumesAt?: string | null; note?: string; probe?: AgentQuotaProbe | null },
    now: Date,
    by: { agentId: string | null; userId: string | null; name: string } | null = null,
  ): AgentTaskInfo {
    const cleanReason = sanitizeSensitiveText(why.reason, 4000);
    const cleanNote = why.note !== undefined ? sanitizeSensitiveText(why.note, 20_000) : undefined;
    const cleanProbe = sanitizeProbe(why.probe);
    const reasonKey = blockReasonKey(cleanReason);
    const isQuotaBlock = why.waitsFor === "quota" || /^(Signed out|Quota exhausted):/i.test(cleanReason);

    // Deduplicate: already blocked with the same normalized reason and wait mode -> update metadata silently without spamming events or messages.
    if (task.status === "blocked" && blockReasonKey(task.blockedReason ?? "") === reasonKey && (task.waitsFor ?? null) === (why.waitsFor ?? null)) {
      const updated = db
        .update(agentTasks)
        .set({
          resumesAt: why.resumesAt ? new Date(why.resumesAt) : task.resumesAt,
          ...(cleanNote ? { handoffNote: cleanNote } : {}),
          updatedAt: now,
        })
        .where(eq(agentTasks.id, task.id))
        .returning()
        .get();
      return toTaskInfo(updated);
    }

    let cycleCount = 1;
    let loopStopped = Boolean(cleanProbe?.loopStopped);
    let finalWaitsFor = why.waitsFor ?? null;
    let finalResumesAt = why.resumesAt ?? null;
    let finalReason = cleanReason;
    if (isQuotaBlock) {
      cycleCount = Math.max(consecutiveSameReasonBlocks(task.id, reasonKey) + 1, cleanProbe?.cycleCount ?? 1);
      if (!/^Signed out:/i.test(cleanReason) && cleanProbe?.outcome !== "signed_out") {
        loopStopped = false;
        finalWaitsFor = "quota";
      } else if (cycleCount >= MAX_SAME_REASON_BLOCK_CYCLES) loopStopped = true;
      if (loopStopped) {
        finalWaitsFor = null;
        finalResumesAt = null;
        if (!/\(\d+x\s*—/.test(finalReason)) {
          finalReason = `${finalReason} (${cycleCount}x — auto-resume paused)`;
        }
      }
    }
    const probePayload = cleanProbe
      ? { ...cleanProbe, ...(isQuotaBlock ? { cycleCount, loopStopped } : {}) }
      : null;

    const updated = db
      .update(agentTasks)
      .set({
        status: "blocked",
        finishedAt: null,
        blockedReason: finalReason,
        waitsFor: finalWaitsFor,
        resumesAt: finalResumesAt ? new Date(finalResumesAt) : null,
        ...(cleanNote ? { handoffNote: cleanNote } : {}),
        updatedAt: now,
        version: task.version + 1,
      })
      .where(eq(agentTasks.id, task.id))
      .returning()
      .get();
    if (task.assigneeAgentId) release(task.assigneeAgentId, task.id, now);
    finalizeRunningTools(task.id, finalWaitsFor === "quota" ? "quota_exhausted" : "task_stopped", now);
    logEvent(task.spaceId, "task_blocked", {
      agentId: by ? by.agentId : task.assigneeAgentId,
      actorUserId: by?.userId,
      taskId: task.id,
      payload: {
        reason: finalReason,
        ...(finalWaitsFor ? { waitsFor: finalWaitsFor, resumesAt: finalResumesAt } : {}),
        ...(probePayload ? { probe: probePayload } : {}),
        ...(isQuotaBlock && cycleCount > 1 ? { cycleCount, loopStopped } : {}),
      },
      now,
    });
    const giver = task.createdByType === "agent" && task.createdById !== by?.agentId ? task.createdById : null;
    const until = finalWaitsFor === "quota" ? ` It goes on by itself${finalResumesAt ? ` at ${finalResumesAt}` : " once the plan is there again"}.` : "";
    const sysMsg = insertSystemMessage(task.spaceId, {
      taskId: task.id,
      // Waiting for an answer is told by the question itself.
      mentions: giver && finalWaitsFor !== "answer" ? [giver] : [],
      body: `⚠️ Task **${task.title}** blocked${by ? ` by **${by.name}**` : ""}: ${finalReason}${until}`,
      now,
    });
    const info = toTaskInfo(updated);
    emitPush({ seq: sysMsg.seq, type: "system_alert", spaceId: task.spaceId, taskId: updated.id, targetAgentId: null, summary: sysMsg.body, task: info, message: sysMsg });
    writeChatTaskReceipt(updated, { now });
    // Waiting for an answer is told by the question itself; what someone blocks themself is no news to them.
    if (finalWaitsFor !== "answer" && (by?.agentId || by?.userId !== task.ownerUserId)) {
      if (loopStopped) {
        // Always alert the task owner when auto-resume loop protection halts retries.
        notify(task.ownerUserId, { tag: `task-loop:${task.id}`, spaceId: task.spaceId, taskId: task.id }, (locale) => ({
          title: tIn(locale, "push.blocked", { task: task.title }),
          body: finalReason,
        }));
      } else {
        notifyBlocked(task, finalReason);
      }
    }
    return info;
  }

  // --- Agent Identity & Status ---

  function registerAgent(caller: AgentCaller, input: AgentRegisterInput, now = new Date()) {
    if (caller.type !== "agent") {
      throw new HttpError(403, "agent_token_required", "agent_register requires a dedicated agent token (nta_…).");
    }
    return withIdempotency(caller.spaceId, caller, "agent_register", input.idempotencyKey, () => {
      const current = guardAgentAction(caller.agentId, { now });
      const updated = db
        .update(agents)
        .set({
          name: input.name ?? current.name,
          kind: input.kind ?? current.kind,
          capabilities: input.capabilities ? [...new Set(input.capabilities)] : current.capabilities,
          ...(input.memoryScope !== undefined ? { memoryScope: input.memoryScope } : {}),
          status: current.currentTaskId ? "busy" : "online",
          lastHeartbeatAt: now,
          updatedAt: now,
        })
        .where(eq(agents.id, current.id))
        .returning()
        .get();
      // A runner that starts says anew what it does.
      db.update(agentIdentities).set({ runningTaskIds: null }).where(eq(agentIdentities.id, current.identityId)).run();
      logEvent(current.spaceId, "registered", {
        agentId: updated.id,
        payload: { name: updated.name, kind: updated.kind, capabilities: updated.capabilities },
        now,
      });
      // It is online in its other spaces too, under the same name.
      for (const m of membershipsOf(current.identityId)) {
        if (m.id === current.id || m.paused) continue;
        db.update(agents)
          .set({ status: m.currentTaskId ? "busy" : "online", lastHeartbeatAt: now, updatedAt: now })
          .where(eq(agents.id, m.id))
          .run();
        notifySpaceUi(m.spaceId);
      }
      const todoCount = db
        .select({ task: agentTasks })
        .from(agentTasks)
        .where(and(eq(agentTasks.spaceId, current.spaceId), eq(agentTasks.status, "todo")))
        .all()
        .filter(({ task: t }) => mayClaim(t, updated)).length;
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
        summary: `Agent ${updated.name} (${updated.kind}) is online`,
      });
      app.agentSchedules?.onAgentAvailable(updated.id, now);
      return {
        agentId: updated.id,
        spaceId: updated.spaceId,
        agent: ownInfo(updated, now),
        rules: settingsOf(updated).rules,
        spaces: spacesOf(updated.identityId, now),
        unreadMessagesCount: unreadCount,
        todoTasksCount: todoCount,
        assignedTasksCount: assignedCount,
      };
    });
  }

  /** Whether an agent may take a task: given to it, or open to it. */
  const mayClaim = (task: TaskRow, agent: AgentRow) =>
    task.assigneeAgentId ? task.assigneeAgentId === agent.id : task.assigneeAgentIds.includes(agent.id) || openFor(agent, task);

  /** Every space an agent works in, with who it is there. */
  function spacesOf(identityId: string, now = new Date()): AgentWhoamiResponse["spaces"] {
    const identity = db.select().from(agentIdentities).where(eq(agentIdentities.id, identityId)).get();
    if (!identity || !syncSpaces(identity, now)) return [];
    const rows = membershipsOf(identityId);
    const names = new Map(
      rows.length
        ? db
            .select({ id: workspaces.id, name: workspaces.name })
            .from(workspaces)
            .where(
              inArray(
                workspaces.id,
                rows.map((r) => r.spaceId),
              ),
            )
            .all()
            .map((w) => [w.id, w.name])
        : [],
    );
    return rows
      .filter((r) => getWorkspaceRole(db, r.ownerUserId, r.spaceId))
      .map((r) => ({ spaceId: r.spaceId, name: names.get(r.spaceId) ?? "", agent: ownInfo(r, now) }));
  }

  function heartbeatAgent(caller: AgentCaller, input: AgentHeartbeatInput, now = new Date()) {
    if (caller.type !== "agent") {
      throw new HttpError(403, "agent_token_required", "agent_heartbeat requires a dedicated agent token (nta_…).");
    }
    const mine = membershipsOf(db.select().from(agents).where(eq(agents.id, caller.agentId)).get()!.identityId);
    if (input.agentId && !mine.some((m) => m.id === input.agentId)) {
      throw new HttpError(403, "forbidden", "An agent can only send heartbeats for its own identity.");
    }
    if (input.quota !== undefined) setQuota(mine[0]!.identityId, input.quota, now);
    if (input.plan !== undefined || input.planChecked) {
      db.update(agentIdentities).set({ planCheckedAt: now }).where(eq(agentIdentities.id, mine[0]!.identityId)).run();
      for (const m of mine) notifySpaceUi(m.spaceId);
    }
    if (input.plan !== undefined || input.account !== undefined) {
      const id = mine[0]!.identityId;
      const existingPlan = identityOf(id)?.plan ?? null;
      const nextAccount: AgentCliAccount | null | undefined =
        input.account !== undefined ? input.account : input.plan !== undefined ? (input.plan?.account ?? existingPlan?.account ?? null) : undefined;
      let nextPlan: AgentPlan | null;
      if (input.plan !== undefined) {
        nextPlan = input.plan
          ? { ...input.plan, ...(nextAccount ? { account: nextAccount } : {}) }
          : nextAccount
            ? { at: now.toISOString(), windows: [], account: nextAccount }
            : null;
        nextPlan = planWithoutApiKeyWindows(nextPlan, nextAccount?.label, nextPlan?.account?.label);
      } else {
        // Account update alone: preserve existing plan windows if any, or persist account metadata with empty windows.
        nextPlan = nextAccount
          ? { at: existingPlan?.at ?? now.toISOString(), windows: existingPlan?.windows ?? [], account: nextAccount }
          : existingPlan?.windows?.length
            ? { at: existingPlan.at, windows: existingPlan.windows }
            : null;
        nextPlan = planWithoutApiKeyWindows(nextPlan, nextAccount?.label, nextPlan?.account?.label);
      }
      db.update(agentIdentities)
        .set({ plan: nextPlan, ...(nextAccount?.fingerprint ? { accountFingerprint: nextAccount.fingerprint } : {}) })
        .where(eq(agentIdentities.id, id))
        .run();
      recordQuotaSnapshots(db, id, nextPlan, accountIdOfMembers(db, mine.map((m) => m.id)), now);

      // Runtime 1-account-1-agent enforcement: if another online/busy identity of the same user & CLI
      // already holds this exact account fingerprint, automatically pause this duplicate identity.
      const fp = nextAccount?.fingerprint?.trim();
      if (fp) {
        const myIdentity = identityOf(id);
        if (myIdentity && myIdentity.scope === "global" && myIdentity.ownerUserId) {
          const siblingIdentities = db
            .select({ id: agentIdentities.id, accountFingerprint: agentIdentities.accountFingerprint, plan: agentIdentities.plan })
            .from(agentIdentities)
            .where(
              and(
                eq(agentIdentities.ownerUserId, myIdentity.ownerUserId),
                eq(agentIdentities.kind, myIdentity.kind),
                isNull(agentIdentities.revokedAt),
              ),
            )
            .all()
            .filter((row) => row.id !== id && (row.accountFingerprint === fp || row.plan?.account?.fingerprint === fp));

          const hasActiveConflict = siblingIdentities.some((sib) => {
            const sibAgents = db
              .select({ status: agents.status, paused: agents.paused, revokedAt: agents.revokedAt })
              .from(agents)
              .where(and(eq(agents.identityId, sib.id), isNull(agents.revokedAt)))
              .all();
            return sibAgents.some((a) => !a.paused && a.status !== "offline");
          });

          if (hasActiveConflict) {
            db.update(agents)
              .set({ paused: true, pausedReason: "account_conflict", status: "offline", updatedAt: now })
              .where(and(eq(agents.identityId, id), isNull(agents.revokedAt)))
              .run();
            for (const m of mine) {
              m.paused = true;
              m.pausedReason = "account_conflict";
              m.status = "offline";
            }
          } else if (mine.some((m) => m.paused && m.pausedReason === "account_conflict")) {
            db.update(agents)
              .set({ paused: false, pausedReason: null, updatedAt: now })
              .where(and(eq(agents.identityId, id), eq(agents.pausedReason, "account_conflict"), eq(agents.archived, false), isNull(agents.revokedAt)))
              .run();
            for (const m of mine) {
              if (!m.archived && m.pausedReason === "account_conflict") {
                m.paused = false;
                m.pausedReason = null;
              }
            }
          }
        }
      }
    }
    if (input.tuning && scopeOf(mine[0]!.identityId) === "global") {
      // An older runner doesn't say what its command line takes by itself.
      const defaults = input.tuning.defaults ?? identityOf(mine[0]!.identityId)?.tuning?.defaults;
      db.update(agentIdentities).set({ tuning: { ...input.tuning, ...(defaults ? { defaults } : {}) } }).where(eq(agentIdentities.id, mine[0]!.identityId)).run();
    }
    if (input.runningTaskIds) return heartbeatOfRunner(mine, caller.agentId, { ...input, runningTaskIds: input.runningTaskIds }, now);
    // The space is the one of the task it works on; it is alive in the others as well.
    const worksOn = input.currentTaskId ? db.select().from(agentTasks).where(eq(agentTasks.id, input.currentTaskId)).get() : undefined;
    const taskSpace = worksOn?.spaceId;
    const here = mine.find((m) => m.spaceId === taskSpace) ?? mine.find((m) => m.id === (input.agentId ?? caller.agentId))!;
    // Heartbeats do not consume the message/tool circuit-breaker quota so idle heartbeats never trip rate limits.
    const current = guardAgentAction(here.id, { countRate: false, now });
    // Given to someone else meanwhile, or called off: it isn't on it any more, and learns so from the answer.
    const gone = !!worksOn && (["done", "cancelled", "paused", "handoff_pending"].includes(worksOn.status) || (worksOn.assigneeAgentId !== here.id && worksOn.reviewerAgentId !== here.id));
    const nextTaskId = gone || quotaOut(quotaOf(current)) ? null : input.currentTaskId !== undefined ? input.currentTaskId : current.currentTaskId;
    // An app that only says it is open keeps the task it claimed.
    const nextStatus: AgentStatus = (input.status === "busy" && !gone) || (!input.status && nextTaskId) ? "busy" : "online";
    for (const m of mine) {
      if (m.id === here.id || m.paused) continue;
      const taskId = input.currentTaskId !== undefined ? null : m.currentTaskId;
      db.update(agents)
        .set({ status: taskId ? "busy" : "online", currentTaskId: taskId, lastHeartbeatAt: now, updatedAt: now })
        .where(eq(agents.id, m.id))
        .run();
      notifySpaceUi(m.spaceId);
    }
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

    const usage = recordUsage(current.id, nextTaskId ?? (gone ? worksOn!.id : null), input, now);
    const chat = input.chatId ? db.select().from(agentChats).where(and(eq(agentChats.id, input.chatId), eq(agentChats.ownerUserId, current.ownerUserId))).get() : undefined;
    if (chat && mine.some((m) => m.spaceId === chat.spaceId)) {
      const chatAgent = mine.find((m) => m.spaceId === chat.spaceId) ?? current;
      const usedInput = withFallbackModel(input, chatAgent, { chat });
      const chatPatch: Partial<typeof agentChats.$inferInsert> = {};
      if (usedIn(usedInput).tokens > 0) chatPatch.usageBy = addUsage(chat.usageBy, chatAgent.id, usedInput);
      if (input.contextTokens !== undefined) {
        const limit = input.contextLimit ?? chat.contextLimit;
        chatPatch.contextTokens = input.contextTokens === null ? null : measuredContextTokens(input.contextTokens, limit);
      }
      if (input.contextLimit !== undefined) chatPatch.contextLimit = input.contextLimit;
      if (Object.keys(chatPatch).length > 0) {
        db.update(agentChats).set(chatPatch).where(eq(agentChats.id, chat.id)).run();
        notifySpaceUi(chat.spaceId);
      }
      if (input.cliSessionId) rememberChatCliSession(app, { chatId: chat.id, agentId: chatAgent.id, cliSessionId: input.cliSessionId }, now);
    }
    const finalRow = input.tokensDelta || input.costCentsDelta ? db.select().from(agents).where(eq(agents.id, current.id)).get()! : updated;
    notifySpaceUi(current.spaceId);
    if (!finalRow.paused && finalRow.status !== "offline") {
      app.agentSchedules?.onAgentAvailable(finalRow.id, now);
    }
    return {
      ok: true,
      serverTime: now.toISOString(),
      agent: toAgentInfo(finalRow, undefined, now),
      unreadMessagesCount: unreadCountForAgent(current.spaceId, current.id),
      cliSessionCleanups: pendingCleanupsForAgents(app, mine.map((m) => m.id)),
      ...(usage.budgetExceeded ? { budgetExceeded: true, budgetReason: usage.reason } : {}),
    };
  }

  /** A runner says all it does, in every space: the answer names what is still its to do. */
  function heartbeatOfRunner(mine: AgentRow[], agentId: string, input: AgentHeartbeatInput & { runningTaskIds: string[] }, now: Date) {
    const me = guardAgentAction(agentId, { countRate: false, now });
    const memberOf = (spaceId: string) => mine.find((m) => m.spaceId === spaceId);
    const said = input.runningTaskIds.length ? db.select().from(agentTasks).where(inArray(agentTasks.id, input.runningTaskIds)).all() : [];
    // Given to someone else meanwhile, called off, or a review that is over: not its any more.
    const still = said.filter((t) => {
      const here = memberOf(t.spaceId)?.id;
      return !!here && ((t.assigneeAgentId === here && !["done", "cancelled", "paused", "handoff_pending"].includes(t.status)) || (t.reviewerAgentId === here && t.status === "in_review"));
    });
    // A conversation it answers takes a place among them, as "chat:<id>", only while it still awaits an answer.
    const chatIds = input.runningTaskIds.filter(isChatWork).map((id) => id.slice(CHAT_WORK.length));
    const chats = chatIds.length
      ? db
          .select({ id: agentChats.id, agentId: agentChats.agentId })
          .from(agentChats)
          .where(inArray(agentChats.id, chatIds))
          .all()
          .filter((c) => {
            const open = unanswered(
              db
                .select()
                .from(agentMessages)
                .where(eq(agentMessages.threadId, `${CHAT_WORK}${c.id}`))
                .orderBy(desc(agentMessages.seq))
                .limit(50)
                .all(),
            );
            return open.length > 0 && (mine.some((m) => m.id === c.agentId) || open.some((msg) => mine.some((m) => m.id === msg.toAgentId || (!msg.toAgentId && msg.mentions.includes(m.id)))));
          })
      : [];
    const running = quotaOut(quotaOf(me)) ? [] : input.runningTaskIds.filter((id) => still.some((t) => t.id === id) || chats.some((c) => id === `${CHAT_WORK}${c.id}`));
    db.update(agentIdentities).set({ runningTaskIds: running }).where(eq(agentIdentities.id, me.identityId)).run();
    for (const m of mine) {
      if (m.paused) continue;
      const here = running.filter((id) => still.some((t) => t.id === id && t.spaceId === m.spaceId));
      const current = m.currentTaskId && here.includes(m.currentTaskId) ? m.currentTaskId : (here.at(-1) ?? null);
      db.update(agents)
        .set({ status: current || (running.some(isChatWork) && chats.some((c) => c.agentId === m.id)) ? "busy" : "online", currentTaskId: current, lastHeartbeatAt: now, updatedAt: now })
        .where(eq(agents.id, m.id))
        .run();
      notifySpaceUi(m.spaceId);
    }
    const usedFor = input.currentTaskId ? db.select().from(agentTasks).where(eq(agentTasks.id, input.currentTaskId)).get() : undefined;
    const chat = input.chatId ? db.select().from(agentChats).where(and(eq(agentChats.id, input.chatId), eq(agentChats.ownerUserId, me.ownerUserId))).get() : undefined;
    const usedAgent = (usedFor && memberOf(usedFor.spaceId)) ?? (chat && memberOf(chat.spaceId)) ?? me;
    const usedBy = usedAgent.id;
    const usedInput = withFallbackModel(input, usedAgent, { chat, task: usedFor });
    const usage = recordUsage(usedBy, usedFor?.id ?? null, usedInput, now);
    if (chat && memberOf(chat.spaceId)) {
      const chatPatch: Partial<typeof agentChats.$inferInsert> = {};
      if (usedIn(usedInput).tokens > 0) chatPatch.usageBy = addUsage(chat.usageBy, usedBy, usedInput);
      if (input.contextTokens !== undefined) {
        const limit = input.contextLimit ?? chat.contextLimit;
        chatPatch.contextTokens = input.contextTokens === null ? null : measuredContextTokens(input.contextTokens, limit);
      }
      if (input.contextLimit !== undefined) chatPatch.contextLimit = input.contextLimit;
      if (Object.keys(chatPatch).length > 0) {
        db.update(agentChats).set(chatPatch).where(eq(agentChats.id, chat.id)).run();
        notifySpaceUi(chat.spaceId);
      }
      if (input.cliSessionId) rememberChatCliSession(app, { chatId: chat.id, agentId: usedBy, cliSessionId: input.cliSessionId }, now);
    }
    return {
      ok: true,
      serverTime: now.toISOString(),
      agent: toAgentInfo(agentRow(me.id)!, undefined, now),
      unreadMessagesCount: unreadCountForAgent(me.spaceId, me.id),
      cliSessionCleanups: pendingCleanupsForAgents(app, mine.map((m) => m.id)),
      ...(usage.budgetExceeded ? { budgetExceeded: true, budgetReason: usage.reason } : {}),
    };
  }

  /** The agents of whoever looks; those of others too only when asked for. */
  function listAgents(spaceId: string, opts: { includeRevoked?: boolean; viewer?: AgentViewer; now?: Date } = {}): AgentInfo[] {
    const now = opts.now ?? new Date();
    const identities = new Map<string, typeof agentIdentities.$inferSelect>();
    // Those that follow their owner here are let in first.
    for (const identity of db.select().from(agentIdentities).where(and(isNull(agentIdentities.revokedAt), eq(agentIdentities.newSpaces, true))).all()) {
      if (outsideTokenScope(() => getWorkspaceRole(db, identity.ownerUserId, spaceId))) syncSpaces(identity, now);
    }
    const rows = db
      .select()
      .from(agents)
      .where(opts.includeRevoked ? eq(agents.spaceId, spaceId) : and(eq(agents.spaceId, spaceId), isNull(agents.revokedAt)))
      .orderBy(asc(agents.createdAt))
      .all()
      .filter((r) => !opts.viewer || opts.viewer.all || r.ownerUserId === opts.viewer.userId)
      // An app's own connection is nobody to work with: named by older tasks only.
      .filter((r) => opts.includeRevoked || scopeOf(r.identityId) !== "app");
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
    if (rows.length) {
      const ids = [...new Set(rows.map((r) => r.identityId))];
      for (const i of db.select().from(agentIdentities).where(inArray(agentIdentities.id, ids)).all()) identities.set(i.id, i);
    }
    const people = opts.viewer?.all ? projectPeople(spaceId) : [];
    const activeRuns = new Map(taskIds.length && opts.viewer?.all
      ? db.select({ id: agentTasks.id, ran: agentTasks.ran }).from(agentTasks)
          .where(and(eq(agentTasks.spaceId, spaceId), inArray(agentTasks.id, taskIds))).all().map(t => [t.id, t.ran])
      : []);
    return rows.map((r) => {
      const info = toAgentInfo(r, titles, now);
      if (opts.viewer && r.ownerUserId !== opts.viewer.userId) {
        const kind = isKnownKind(r.kind) ? r.kind : "other";
        const run = r.currentTaskId ? activeRuns.get(r.currentTaskId) : undefined;
        const model = run?.model && /^[a-z0-9._-]+$/i.test(run.model) ? run.model : "";
        const effort = run?.effort && /^[a-z]+$/i.test(run.effort) ? run.effort : "";
        return {
          peer: true, id: r.id, identityId: "", spaceId, ownerUserId: r.ownerUserId, ownerName: info.ownerName,
          ownerAvatar: people.find(p => p.id === r.ownerUserId)?.avatar ?? null,
          name: model || kind, kind, model, effort, status: r.status,
          paused: r.paused, scope: "global" as const, parentAgentId: null, expiresAt: null, accepts: null,
          quota: null, plan: null, planCheckedAt: null, spaceIds: [], newSpaces: false, presets: {}, tuning: null,
          projectId: null, duty: "", activity: "", capabilities: [], memoryScope: null, listening: false,
          pausedReason: null, lastHeartbeatAt: null, currentTaskId: null, currentTaskTitle: null,
          tasksAtOnce: 0, runningTaskIds: [], revokedAt: null, overrides: {}, createdAt: "", updatedAt: "",
          budget: { tokensUsedToday: 0, costCentsUsedToday: 0, usageResetDay: "" },
        };
      }
      return {
        ...info,
        ...(scopeOf(r.identityId) === "app" && !r.revokedAt ? { revokedAt: r.updatedAt.toISOString() } : {}),
        ...(r.ownerUserId === opts.viewer?.userId
          ? { spaceIds: membershipsOf(r.identityId).map((m) => m.spaceId), newSpaces: identities.get(r.identityId)?.newSpaces ?? false }
          : {}),
      };
    });
  }

  /** How many agents of other people there are, for whoever wants to see them. */
  const othersCount = (spaceId: string, userId: string) =>
    db
      .select({ identityId: agents.identityId })
      .from(agents)
      .where(and(eq(agents.spaceId, spaceId), ne(agents.ownerUserId, userId), isNull(agents.revokedAt)))
      .all()
      .filter((a) => scopeOf(a.identityId) !== "app").length;

  const localeOf = (userId: string) => db.select({ locale: users.locale }).from(users).where(eq(users.id, userId)).get()?.locale ?? "en";

  function whoami(caller: AgentCaller, spaceId: string, now = new Date()): AgentWhoamiResponse {
    const settings = getSettings(spaceId, caller.userId);
    if (caller.type === "human") {
      const canEdit = atLeast(WORKSPACE_ROLE_TO_PAGE_ROLE[caller.spaceRole], "editor");
      return {
        callerType: "human",
        spaceId,
        agent: null,
        permissions: {
          canCreateTask: canEdit,
          canCreateSubtask: canEdit,
          canProposeTask: canEdit,
          canClaimTask: false,
          canReviewTask: canEdit,
          canManageAgents: canEdit,
        },
        settings,
        limits: AGENT_LIMITS,
        locale: localeOf(caller.userId),
        spaces: [],
      };
    }
    const row = db.select().from(agents).where(eq(agents.id, caller.agentId)).get();
    if (!row || row.revokedAt) throw new HttpError(401, "bad_token", "Agent token is revoked.");
    const info = ownInfo(row, now);
    const own = settingsOf(row);
    const active = !info.paused;
    return {
      callerType: "agent",
      spaceId,
      agent: info,
      permissions: {
        canCreateTask: active && givesWork(row),
        canCreateSubtask: active,
        canProposeTask: active,
        canClaimTask: active && info.scope !== "app",
        canReviewTask: active && info.scope !== "app",
        canManageAgents: false,
      },
      settings: own,
      limits: { ...AGENT_LIMITS, tasksAtOnce: info.tasksAtOnce },
      locale: localeOf(row.ownerUserId),
      spaces: spacesOf(row.identityId, now),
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
    if (found) return;
    // Its identityId, or its id in another space, was given: the one it has here is told.
    const identityId = agentRow(agentId)?.identityId ?? agentId;
    const here = db
      .select({ id: agents.id })
      .from(agents)
      .where(and(eq(agents.identityId, identityId), eq(agents.spaceId, spaceId), isNull(agents.revokedAt)))
      .get();
    throw new HttpError(400, "unknown_agent", `${label} "${agentId}" does not exist or is revoked in this space.${here ? ` In this space, that agent's id is "${here.id}".` : ""}`);
  }

  /** The agents a task is given to, as sent (several, or one), checked; undefined when nothing was sent. */
  function givenTo(spaceId: string, input: { assigneeAgentId?: string | null; assigneeAgentIds?: string[] }): string[] | undefined {
    const ids = input.assigneeAgentIds ?? (input.assigneeAgentId === undefined ? undefined : input.assigneeAgentId ? [input.assigneeAgentId] : []);
    if (!ids) return undefined;
    for (const id of ids) validateAgentInSpace(spaceId, id, "Assignee agent");
    return [...new Set(ids)];
  }

  /** Tells agents, each by name, that a task is theirs to take. */
  function pushAssigned(info: AgentTaskInfo, agentIds: string[], summary: string) {
    for (const targetAgentId of agentIds) {
      emitPush({ type: "task_assigned", spaceId: info.spaceId, taskId: info.id, targetAgentId, summary, task: info });
    }
  }

  /** How many open subtasks agents may hang on one task. */
  const MAX_OPEN_SUBTASKS = 20;

  /** Whether what someone makes is done once submitted: what a person makes themselves in Nootion, unless the project, or they, say otherwise. */
  function skipsReview(caller: AgentCaller, spaceId: string, input: Pick<TaskCreateInput, "skipReview" | "reviewerAgentId">, projectId: string | null, reviewerAgentId: string | null): boolean {
    const person = caller.type === "human" && !caller.tokenId;
    if (input.skipReview !== undefined) {
      // Whoever gives a task says whether it needs a review, unless a person wants all of the project's work reviewed.
      if (caller.type === "agent") return input.skipReview && !reviewerAgentId && (!projectId || projectRow(spaceId, projectId).skipReview);
      if (input.skipReview && !person) throw new HttpError(403, "review_required", "Only a person, in Nootion, says that nobody reviews a task.");
      return input.skipReview;
    }
    return person && !reviewerAgentId && (!projectId || projectRow(spaceId, projectId).skipReview);
  }

  /** `at`: made at the word of a person, in a conversation (whatever else that agent does), and why it went to whom. */
  /**
   * The conversation this agent is answering, so a task it creates from that chat can show a card there.
   * @param caller Who is creating the task.
   * @param spaceId Space of the task.
   */
  function answeringChatId(caller: AgentCaller, spaceId: string): string | null {
    if (caller.type !== "agent") return null;
    const mine = db
      .select({ id: agentChats.id })
      .from(agentChats)
      .where(and(eq(agentChats.spaceId, spaceId), eq(agentChats.agentId, caller.agentId), eq(agentChats.ownerUserId, caller.userId), isNull(agentChats.archivedAt)))
      .all();
    if (mine.length === 1) return mine[0]!.id;
    const agent = db.select({ identityId: agents.identityId }).from(agents).where(eq(agents.id, caller.agentId)).get();
    const running = agent
      ? (db.select({ runningTaskIds: agentIdentities.runningTaskIds }).from(agentIdentities).where(eq(agentIdentities.id, agent.identityId)).get()?.runningTaskIds ?? [])
      : [];
    const open = mine.filter((chat) => running.includes(`${CHAT_WORK}${chat.id}`));
    return open.length === 1 ? open[0]!.id : null;
  }

  function validateNewTask(
    caller: AgentCaller,
    input: Pick<TaskCreateInput, "independentDelivery" | "splitBenefit" | "splitApproved">,
    required: boolean,
    humanAskedToSplit = false,
  ) {
    if (!required || humanAskedToSplit || (caller.type === "human" && input.splitApproved)) return;
    if (!input.independentDelivery?.trim() || !input.splitBenefit?.trim()) {
      throw new HttpError(
        409,
        "task_split_needs_decision",
        "Each new card needs its own independently verifiable deliverable and the benefit of tracking it separately. Continue in this conversation or on the existing card, or ask the person to explicitly choose separate cards (/split in chat).",
      );
    }
  }

  function createTask(caller: AgentCaller, spaceId: string, input: TaskCreateInput, now = new Date(), at?: { dispatchNote: string; messageId: string; humanAskedToSplit?: boolean }): AgentTaskInfo {
    if (caller.type === "agent") {
      const agent = guardAgentAction(caller.agentId, { now });
      if (!at && !givesWork(agent)) {
        // At work on a task, it may split it; other work is for someone else to decide.
        const parent = input.parentTaskId
          ? db.select().from(agentTasks).where(and(eq(agentTasks.id, input.parentTaskId), eq(agentTasks.spaceId, spaceId))).get()
          : undefined;
        if (!parent || !(parent.assigneeAgentId === agent.id || parent.assigneeAgentIds.includes(agent.id))) {
          throw new HttpError(
            403,
            "busy_agent",
            "You are at work on a task: pass its id as parent_task_id to split it, or call task_propose for other work.",
          );
        }
        const open = db
          .select({ id: agentTasks.id })
          .from(agentTasks)
          .where(and(eq(agentTasks.parentTaskId, parent.id), inArray(agentTasks.status, ["proposed", "todo", "claimed", "in_progress", "in_review", "blocked", "paused", "handoff_pending"])))
          .all().length;
        if (open >= MAX_OPEN_SUBTASKS) {
          throw new HttpError(429, "subtask_limit_reached", `This task already has ${open} open subtasks: finish some first.`);
        }
      }
    } else if (!input.projectId && !atLeast(WORKSPACE_ROLE_TO_PAGE_ROLE[caller.spaceRole], "editor")) {
      throw new HttpError(403, "forbidden", "Editor access is required to create tasks.");
    }

    return withIdempotency(spaceId, caller, "task_create", input.idempotencyKey, () => {
      validateNewTask(caller, input, caller.type === "agent" || !!input.parentTaskId || !!input.continuationFromTaskId || !!input.referenceTaskIds?.length, at?.humanAskedToSplit);
      validateTaskRelations(spaceId, input.dependsOn, input.relatedPageIds);
      for (const sourceId of [input.continuationFromTaskId, ...(input.referenceTaskIds ?? [])]) {
        if (sourceId && !db.select({ id: agentTasks.id }).from(agentTasks).where(and(eq(agentTasks.id, sourceId), eq(agentTasks.spaceId, spaceId))).get()) {
          throw noTask(sourceId);
        }
      }
      const { projectId, given, invited, reviewerAgentId } = placeTask(caller, spaceId, input);

      const row = db
        .insert(agentTasks)
        .values({
          id: randomUUID(),
          spaceId,
          ownerUserId: caller.userId,
          projectId,
          repository: taskRepository(spaceId, projectId, input.repository, input.sourceChatId ?? answeringChatId(caller, spaceId), input.parentTaskId ?? input.continuationFromTaskId),
          title: input.title,
          description: input.description,
          status: "todo",
          assigneeAgentId: given.length === 1 ? given[0]! : null,
          assigneeAgentIds: given,
          invitedAgentIds: invited,
          reviewerAgentId,
          createdByType: caller.type,
          createdById: caller.type === "agent" ? caller.agentId : caller.userId,
          parentTaskId: input.parentTaskId ?? null,
          relatedPageIds: [...new Set(input.relatedPageIds)],
          fileIds: input.fileIds ?? [],
          requiredCapabilities: [...new Set(input.requiredCapabilities)],
          acceptanceCriteria: input.acceptanceCriteria,
          dependsOn: [...new Set(input.dependsOn)],
          priority: input.priority,
          deadline: input.deadline ? new Date(input.deadline) : null,
          maxAttempts: input.maxAttempts,
          tokenBudget: input.tokenBudget ?? null,
          tokenBudgetBy: input.tokenBudget === undefined ? null : setBy(caller, now),
          skipReview: skipsReview(caller, spaceId, input, projectId, reviewerAgentId),
          model: input.model ?? "",
          effort: input.effort ?? "",
          dispatchNote: at?.dispatchNote || null,
          chatMessageId: at?.messageId ?? null,
          continuationMode: input.continuationMode ?? "auto",
          cliSessionId: input.inheritSessionId ?? null,
          cliSessionAccount: input.inheritSessionAccount ?? null,
          initiatorUserId: caller.type === "human" ? caller.userId : null,
          dispatcherAgentId: caller.type === "agent" ? caller.agentId : null,
          sourceChatId: input.sourceChatId ?? answeringChatId(caller, spaceId),
          shareResults: input.shareResults ?? true,
          currentRound: 1,
          reworkCount: 0,
          rounds: [
            {
              round: 1,
              kind: "initial",
              startedAt: now.toISOString(),
              submittedAt: null,
              finishedAt: null,
              agentId: given.length === 1 ? given[0]! : null,
              agentName: null,
              branch: null,
              commits: [],
              filesChanged: [],
              testResult: null,
              resultSummary: null,
              reviewDecision: null,
              reviewComment: null,
              tokensUsed: 0,
              cliSessionId: input.inheritSessionId ?? null,
              fallbackReason: null,
            },
          ],
          revisions: [],
          createdAt: now,
          updatedAt: now,
        })
        .returning()
        .get();

      // Record structured task relations (parent_child, dependency, continuation, reference).
      const relInserts: { from: string; to: string; type: TaskRelationType }[] = [];
      if (row.parentTaskId) relInserts.push({ from: row.parentTaskId, to: row.id, type: "parent_child" });
      for (const depId of row.dependsOn) relInserts.push({ from: row.id, to: depId, type: "dependency" });
      if (input.continuationFromTaskId) relInserts.push({ from: input.continuationFromTaskId, to: row.id, type: "continuation" });
      for (const refId of input.referenceTaskIds ?? []) relInserts.push({ from: row.id, to: refId, type: "reference" });
      for (const rel of relInserts) {
        if (rel.from === rel.to) continue;
        db.insert(agentTaskRelations)
          .values({
            id: randomUUID(),
            spaceId,
            fromTaskId: rel.from,
            toTaskId: rel.to,
            relationType: rel.type,
            createdByUserId: caller.type === "human" ? caller.userId : null,
            createdByAgentId: caller.type === "agent" ? caller.agentId : null,
            createdAt: now,
          })
          .onConflictDoNothing()
          .run();
      }

      logEvent(spaceId, "task_created", {
        agentId: caller.type === "agent" ? caller.agentId : null,
        actorUserId: caller.type === "human" ? caller.userId : null,
        taskId: row.id,
        payload: {
          title: row.title,
          priority: row.priority,
          assigneeAgentIds: row.assigneeAgentIds,
          dependsOn: row.dependsOn,
          ...(caller.type === "human" && caller.tokenId ? { viaToken: true } : {}),
        },
        now,
      });

      tellInvited(caller, row, invited, now);
      const info = toTaskInfo(row, nameMaps(spaceId, caller.userId));
      const summary = `Task created: ${row.title}`;
      if (given.length) pushAssigned(info, given, summary);
      else emitPush({ type: "task_created", spaceId, taskId: row.id, targetAgentId: null, summary, task: info });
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
      validateNewTask(caller, input, caller.type === "agent" || !!input.parentTaskId);
      validateTaskRelations(spaceId, input.dependsOn, input.relatedPageIds);
      const { projectId, given, invited, reviewerAgentId } = placeTask(caller, spaceId, input);

      const row = db
        .insert(agentTasks)
        .values({
          id: randomUUID(),
          spaceId,
          ownerUserId: caller.userId,
          projectId,
          repository: taskRepository(spaceId, projectId, input.repository, input.sourceChatId ?? answeringChatId(caller, spaceId), input.parentTaskId),
          title: input.title,
          description: input.description,
          status: "proposed",
          assigneeAgentId: given.length === 1 ? given[0]! : null,
          assigneeAgentIds: given,
          invitedAgentIds: invited,
          reviewerAgentId,
          createdByType: caller.type,
          createdById: caller.type === "agent" ? caller.agentId : caller.userId,
          parentTaskId: input.parentTaskId ?? null,
          relatedPageIds: [...new Set(input.relatedPageIds)],
          fileIds: input.fileIds ?? [],
          requiredCapabilities: [...new Set(input.requiredCapabilities)],
          acceptanceCriteria: input.acceptanceCriteria,
          dependsOn: [...new Set(input.dependsOn)],
          priority: input.priority,
          deadline: input.deadline ? new Date(input.deadline) : null,
          maxAttempts: input.maxAttempts,
          tokenBudget: input.tokenBudget ?? null,
          tokenBudgetBy: input.tokenBudget === undefined ? null : setBy(caller, now),
          model: input.model ?? "",
          effort: input.effort ?? "",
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

      tellInvited(caller, row, invited, now);
      const proposer = caller.type === "agent" ? caller.name : caller.userName;
      const sysMsg = insertSystemMessage(spaceId, {
        taskId: row.id,
        body: `💡 **${proposer}** proposed task **${row.title}** (to be confirmed).`,
        now,
      });
      const info = toTaskInfo(row, nameMaps(spaceId, caller.userId));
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
      projectId?: string;
      /** For them, their own and those they take part in; everything when left out. */
      viewer?: AgentViewer;
      /** The tasks made before this one ("<createdAt>|<id>"), latest first; "" starts there. Left out: all, oldest first. */
      before?: string;
      limit?: number;
    } = {},
  ): AgentTaskInfo[] {
    const conditions = [eq(agentTasks.spaceId, spaceId)];
    if (filters.projectId) conditions.push(eq(agentTasks.projectId, filters.projectId));
    if (filters.status) {
      const list = Array.isArray(filters.status) ? filters.status : [filters.status];
      if (list.length) conditions.push(inArray(agentTasks.status, list));
    }
    const rows = db
      .select()
      .from(agentTasks)
      .where(and(...conditions))
      .orderBy(asc(agentTasks.createdAt))
      .all();

    const { viewer } = filters;
    const self = viewer?.agentId ? agentRow(viewer.agentId) : undefined;
    const seen = !viewer || viewer.all ? rows : rows.filter((t) => !!t.projectId || concerns(viewer.userId, t) || (self && openFor(self, t)));
    const who = filters.assigneeAgentId;
    const wanted = filters.capability?.toLowerCase();
    const filtered = seen.filter(
      (r) =>
        (!who || (who === "unassigned" ? !r.assigneeAgentId && !r.assigneeAgentIds.length : r.assigneeAgentId === who || r.assigneeAgentIds.includes(who))) &&
        (!wanted || !r.requiredCapabilities.length || r.requiredCapabilities.some((c) => c.toLowerCase() === wanted)),
    );

    let page = filtered;
    if (filters.before !== undefined || filters.limit) {
      const key = (r: { createdAt: Date; id: string }) => `${r.createdAt.toISOString()}|${r.id}`;
      page = filtered
        .filter((r) => !filters.before || key(r) < filters.before)
        .sort((a, b) => (key(a) < key(b) ? 1 : -1))
        .slice(0, filters.limit ?? 200);
    }
    const names = nameMaps(spaceId, viewer?.userId);
    const countsRows = db.$client
      .prepare("SELECT task_id AS taskId, COUNT(*) AS c FROM agent_messages WHERE space_id = ? AND task_id IS NOT NULL GROUP BY task_id")
      .all(spaceId) as { taskId: string; c: number }[];
    const msgCounts = new Map(countsRows.map((r) => [r.taskId, r.c]));
    return page.map((r) => taskView(toTaskInfo(r, names, msgCounts), viewer?.userId));
  }

  function taskView(task: AgentTaskInfo, userId?: string): AgentTaskInfo {
    if (!userId) return { ...task, readOnly: false };
    const executor = ownerOf(task.assigneeAgentId ?? task.lastSubmittedByAgentId) ?? task.ownerUserId;
    if (executor === userId && task.ownerUserId === userId) return { ...task, readOnly: false };
    const hideResults = task.shareResults === false;
    return {
      ...task,
      readOnly: true,
      reviewChatId: null,
      cliSessionId: null,
      cliSessionAccount: null,
      sourceChatId: null,
      worktree: null,
      branch: null,
      activity: null,
      handoff: null,
      handoffNote: null,
      dispatchNote: null,
      paused: task.paused && { ...task.paused, byName: "" },
      usageBy: [],
      tokenBudgetBy: null,
      tokensUsed: 0,
      costCentsUsed: 0,
      blockedProbe: null,
      ran: null,
      rounds: (task.rounds ?? []).map((r) => ({
        ...r,
        agentName: null,
        branch: null,
        cliSessionId: null,
        tokensUsed: 0,
        ...(hideResults ? { resultSummary: null, testResult: null, commits: [], filesChanged: [] } : {}),
      })),
      ...(hideResults ? { resultSummary: null, completionSummary: null, resultFiles: [], testResult: null } : {}),
      project: task.project && { ...task.project, repository: publicRepository(task.project.repository) },
    };
  }

  /** Lists all upstream and downstream relations of a task in the space (internal, caller already authorized). */
  function listTaskRelationsRaw(spaceId: string, taskId: string): TaskRelationInfo[] {
    const rows = db
      .select()
      .from(agentTaskRelations)
      .where(and(eq(agentTaskRelations.spaceId, spaceId), or(eq(agentTaskRelations.fromTaskId, taskId), eq(agentTaskRelations.toTaskId, taskId))))
      .orderBy(asc(agentTaskRelations.createdAt))
      .all();
    if (!rows.length) return [];
    const ids = [...new Set(rows.flatMap((r) => [r.fromTaskId, r.toTaskId]))];
    const tasksMap = new Map(
      db
        .select({ id: agentTasks.id, title: agentTasks.title, status: agentTasks.status, ownerUserId: agentTasks.ownerUserId })
        .from(agentTasks)
        .where(and(eq(agentTasks.spaceId, spaceId), inArray(agentTasks.id, ids)))
        .all()
        .map((t) => [t.id, t]),
    );
    const { userNames } = nameMaps(spaceId);
    return rows.map((r) => {
      const from = tasksMap.get(r.fromTaskId);
      const to = tasksMap.get(r.toTaskId);
      return {
        id: r.id,
        fromTaskId: r.fromTaskId,
        toTaskId: r.toTaskId,
        relationType: r.relationType,
        fromTitle: from?.title ?? null,
        toTitle: to?.title ?? null,
        fromStatus: from?.status ?? null,
        toStatus: to?.status ?? null,
        fromOwnerName: from?.ownerUserId ? (userNames.get(from.ownerUserId) ?? null) : null,
        toOwnerName: to?.ownerUserId ? (userNames.get(to.ownerUserId) ?? null) : null,
        note: r.note ?? null,
        createdAt: r.createdAt.toISOString(),
      };
    });
  }

  /** Lists all upstream and downstream relations of a task after checking caller read permissions. */
  function listTaskRelations(caller: AgentCaller, spaceId: string, taskId: string): TaskRelationInfo[] {
    taskFor(caller, spaceId, taskId, "task_relations_read");
    return listTaskRelationsRaw(spaceId, taskId);
  }

  /** Checks whether adding directed edge (fromTaskId -> toTaskId) creates a cycle in DAG relations. */
  function wouldCreateRelationCycle(spaceId: string, fromTaskId: string, toTaskId: string): boolean {
    if (fromTaskId === toTaskId) return true;
    const edges = db
      .select({ from: agentTaskRelations.fromTaskId, to: agentTaskRelations.toTaskId })
      .from(agentTaskRelations)
      .where(and(eq(agentTaskRelations.spaceId, spaceId), inArray(agentTaskRelations.relationType, ["parent_child", "continuation", "dependency"])))
      .all();
    const adj = new Map<string, string[]>();
    for (const e of edges) {
      const list = adj.get(e.from) ?? [];
      list.push(e.to);
      adj.set(e.from, list);
    }
    const visited = new Set<string>();
    const queue = [toTaskId];
    while (queue.length) {
      const cur = queue.shift()!;
      if (cur === fromTaskId) return true;
      if (visited.has(cur)) continue;
      visited.add(cur);
      for (const next of adj.get(cur) ?? []) queue.push(next);
    }
    return false;
  }

  function requireTaskDirector(caller: AgentCaller, task: TaskRow, now = new Date()) {
    if (caller.type !== "agent") return;
    const agent = guardAgentAction(caller.agentId, { now });
    if (!directs(agent, task)) {
      throw new HttpError(403, "not_yours", "Only the agent that gave this task, a conversation or a person can change it.");
    }
  }

  function buildTaskRevision(
    caller: AgentCaller,
    task: TaskRow,
    next: { title?: string; description?: string; acceptanceCriteria?: string; priority?: TaskRow["priority"] },
    reason: string | null,
    now: Date,
  ): TaskRevision | null {
    const nextTitle = next.title ?? task.title;
    const nextDescription = next.description ?? task.description;
    const nextAc = next.acceptanceCriteria ?? task.acceptanceCriteria;
    const nextPriority = next.priority ?? task.priority;
    if (nextTitle === task.title && nextDescription === task.description && nextAc === task.acceptanceCriteria && nextPriority === task.priority) {
      return null;
    }
    return {
      version: task.version + 1,
      at: now.toISOString(),
      actorType: caller.type,
      actorId: caller.type === "agent" ? caller.agentId : caller.userId,
      actorName: caller.type === "agent" ? (agentRow(caller.agentId)?.name ?? null) : userNameOf(caller.userId),
      reason,
      before: {
        ...(nextTitle !== task.title ? { title: task.title } : {}),
        ...(nextDescription !== task.description ? { description: task.description } : {}),
        ...(nextAc !== task.acceptanceCriteria ? { acceptanceCriteria: task.acceptanceCriteria } : {}),
        ...(nextPriority !== task.priority ? { priority: task.priority } : {}),
      },
      after: {
        ...(nextTitle !== task.title ? { title: nextTitle } : {}),
        ...(nextDescription !== task.description ? { description: nextDescription } : {}),
        ...(nextAc !== task.acceptanceCriteria ? { acceptanceCriteria: nextAc } : {}),
        ...(nextPriority !== task.priority ? { priority: nextPriority } : {}),
      },
    };
  }

  function addTaskRelation(caller: AgentCaller, spaceId: string, fromTaskId: string, input: TaskRelationCreateInput, now = new Date()): TaskRelationInfo {
    const task = taskFor(caller, spaceId, fromTaskId, "task_update");
    requireTaskDirector(caller, task, now);
    const target = db.select().from(agentTasks).where(and(eq(agentTasks.id, input.toTaskId), eq(agentTasks.spaceId, spaceId))).get();
    if (!target) throw noTask(input.toTaskId);
    if (fromTaskId === input.toTaskId) {
      throw new HttpError(400, "self_relation", "A task cannot be related to itself.");
    }
    if (input.relationType !== "reference" && wouldCreateRelationCycle(spaceId, fromTaskId, input.toTaskId)) {
      throw new HttpError(400, "cyclic_relation", "Adding this relation would create a cycle.");
    }
    const id = randomUUID();
    db.insert(agentTaskRelations)
      .values({
        id,
        spaceId,
        fromTaskId,
        toTaskId: input.toTaskId,
        relationType: input.relationType,
        createdByUserId: caller.type === "human" ? caller.userId : null,
        createdByAgentId: caller.type === "agent" ? caller.agentId : null,
        note: input.note ?? null,
        createdAt: now,
      })
      .onConflictDoNothing()
      .run();
    if (input.relationType === "dependency" && !task.dependsOn.includes(input.toTaskId)) {
      db.update(agentTasks)
        .set({ dependsOn: [...task.dependsOn, input.toTaskId], updatedAt: now, version: task.version + 1 })
        .where(eq(agentTasks.id, task.id))
        .run();
    }
    const all = listTaskRelationsRaw(spaceId, fromTaskId);
    return all.find((r) => r.fromTaskId === fromTaskId && r.toTaskId === input.toTaskId && r.relationType === input.relationType)!;
  }

  function removeTaskRelation(caller: AgentCaller, spaceId: string, fromTaskId: string, relationId: string): { ok: true } {
    const task = taskFor(caller, spaceId, fromTaskId, "task_update");
    requireTaskDirector(caller, task);
    const existing = db
      .select()
      .from(agentTaskRelations)
      .where(
        and(
          eq(agentTaskRelations.id, relationId),
          eq(agentTaskRelations.spaceId, spaceId),
          or(eq(agentTaskRelations.fromTaskId, fromTaskId), eq(agentTaskRelations.toTaskId, fromTaskId)),
        ),
      )
      .get();
    if (!existing) {
      throw new HttpError(404, "not_found", `Task relation ${relationId} not found.`);
    }
    // What a task waits for is its own: whoever has the other one doesn't decide on it.
    const depTask = existing.relationType === "dependency" ? taskFor(caller, spaceId, existing.fromTaskId, "task_update") : null;
    if (depTask) requireTaskDirector(caller, depTask);
    db.delete(agentTaskRelations).where(eq(agentTaskRelations.id, existing.id)).run();
    if (depTask?.dependsOn.includes(existing.toTaskId)) {
      db.update(agentTasks)
        .set({ dependsOn: depTask.dependsOn.filter((id) => id !== existing.toTaskId), updatedAt: new Date(), version: depTask.version + 1 })
        .where(eq(agentTasks.id, depTask.id))
        .run();
    }
    return { ok: true };
  }

  /** In-progress steering / appending requirements: updates task card and preserves revision history. */
  function steerTask(caller: AgentCaller, spaceId: string, taskId: string, input: TaskSteerInput, now = new Date()): AgentTaskInfo {
    return withIdempotency(spaceId, caller, `task_steer:${taskId}`, input.idempotencyKey, () => {
      const task = taskFor(caller, spaceId, taskId, "task_update");
      requireTaskDirector(caller, task, now);
      if (["done", "cancelled"].includes(task.status)) {
        throw new HttpError(409, "invalid_transition", "Completed or cancelled tasks cannot be steered in place; use rework or continue.");
      }
      const nextTitle = input.title ?? task.title;
      const nextDescription =
        input.description !== undefined
          ? input.description
          : input.appendDescription
            ? [task.description, input.appendDescription].filter(Boolean).join("\n\n")
            : task.description;
      const nextAc =
        input.acceptanceCriteria !== undefined
          ? input.acceptanceCriteria
          : input.appendAcceptanceCriteria
            ? [task.acceptanceCriteria, input.appendAcceptanceCriteria].filter(Boolean).join("\n")
            : task.acceptanceCriteria;
      const nextPriority = input.priority ?? task.priority;

      const revision = buildTaskRevision(
        caller,
        task,
        { title: nextTitle, description: nextDescription, acceptanceCriteria: nextAc, priority: nextPriority },
        input.reason ?? null,
        now,
      );

      const updated = db
        .update(agentTasks)
        .set({
          title: nextTitle,
          description: nextDescription,
          acceptanceCriteria: nextAc,
          priority: nextPriority,
          ...(revision ? { revisions: [...(task.revisions ?? []), revision] } : {}),
          version: task.version + 1,
          updatedAt: now,
        })
        .where(eq(agentTasks.id, task.id))
        .returning()
        .get();

      logEvent(spaceId, "task_progress", {
        agentId: caller.type === "agent" ? caller.agentId : null,
        actorUserId: caller.type === "human" ? caller.userId : null,
        taskId: task.id,
        payload: { steered: true, reason: input.reason ?? null, version: updated.version },
        now,
      });

      const info = toTaskInfo(updated, nameMaps(spaceId, caller.userId));
      emitPush({ type: "task_updated", spaceId, taskId: updated.id, targetAgentId: updated.assigneeAgentId, summary: `Task steered: ${updated.title}`, task: info });
      return taskView(info, caller.userId);
    });
  }

  /** Backfills the current round from legacy task fields when rounds[] does not contain it yet. */
  function ensureCurrentRound(task: TaskRow, rounds: TaskExecutionRound[]): { rounds: TaskExecutionRound[]; idx: number } {
    const curRoundNum = task.currentRound ?? 1;
    const next = [...rounds];
    const idx = next.findIndex((r) => r.round === curRoundNum);
    if (idx >= 0) return { rounds: next, idx };
    const agentId = task.lastSubmittedByAgentId ?? task.assigneeAgentId ?? null;
    next.push({
      round: curRoundNum,
      kind: curRoundNum > 1 ? "rework" : "initial",
      startedAt: (task.claimedAt ?? task.createdAt).toISOString(),
      submittedAt: task.status === "in_review" || task.status === "done" ? task.updatedAt.toISOString() : null,
      finishedAt: task.finishedAt ? task.finishedAt.toISOString() : null,
      agentId,
      agentName: agentId ? (agentRow(agentId)?.name ?? null) : null,
      branch: task.branch ?? null,
      commits: task.activity?.commits ?? [],
      filesChanged: task.handoff?.files ?? [],
      testResult: task.testResult ?? null,
      resultSummary: task.resultSummary ?? null,
      reviewDecision: null,
      reviewComment: null,
      tokensUsed: task.tokensUsed ?? 0,
      cliSessionId: task.cliSessionId ?? null,
      fallbackReason: null,
    });
    return { rounds: next, idx: next.length - 1 };
  }

  /** Records a verdict in the current round, after what conversations that reviewed it before said. */
  function withVerdict(task: TaskRow, decision: "approve" | "request_changes", comment: string | null, finishedAt: string | null): TaskExecutionRound[] {
    const { rounds, idx } = ensureCurrentRound(task, task.rounds ?? []);
    const round = rounds[idx]!;
    rounds[idx] = { ...round, finishedAt, reviewDecision: decision, reviewComment: [round.reviewComment, comment].filter(Boolean).join("\n\n") || null };
    return rounds;
  }

  /** Rework a completed task for original-requirement defects, preserving all prior execution rounds. */
  function reworkTask(caller: AgentCaller, spaceId: string, taskId: string, input: TaskReworkInput, now = new Date()): AgentTaskInfo {
    return withIdempotency(spaceId, caller, `task_rework:${taskId}`, input.idempotencyKey, () => {
      const task = taskFor(caller, spaceId, taskId, "task_update");
      requireTaskDirector(caller, task, now);
      if (task.status !== "done") {
        throw new HttpError(409, "invalid_transition", "Only completed tasks can enter rework; use review request_changes for in_review tasks.");
      }
      const named = input.assigneeAgentId !== undefined ? givenTo(spaceId, { assigneeAgentId: input.assigneeAgentId }) : undefined;
      if (named) {
        for (const agentId of named) requireReachable(caller, spaceId, agentId, "task_assign");
      }
      const shared = named ? shareOut(caller, spaceId, named, task.assigneeAgentIds) : undefined;
      const given = shared?.given;
      if (given) {
        requireMembers(task.projectId, given.filter((id) => !task.assigneeAgentIds.includes(id)));
        joinProject(task.projectId, given, now);
      }
      const { rounds: existingRounds } = ensureCurrentRound(task, task.rounds ?? []);
      const nextRoundNum = (task.currentRound ?? 1) + 1;
      const nextAssignee = shared ? (shared.given.length === 1 ? shared.given[0]! : null) : task.assigneeAgentId;
      const nextRound: TaskExecutionRound = {
        round: nextRoundNum,
        kind: "rework",
        startedAt: now.toISOString(),
        submittedAt: null,
        finishedAt: null,
        agentId: nextAssignee,
        agentName: nextAssignee ? (agentRow(nextAssignee)?.name ?? null) : null,
        branch: task.branch,
        commits: [],
        filesChanged: [],
        testResult: null,
        resultSummary: null,
        reviewDecision: null,
        reviewComment: null,
        tokensUsed: 0,
        cliSessionId: input.continuationMode === "new_session_summary" ? null : task.cliSessionId,
        fallbackReason: input.continuationMode === "new_session_summary" ? "mode_new_session_summary" : null,
      };

      const updated = db
        .update(agentTasks)
        .set({
          status: "todo",
          finishedAt: null,
          reworkCount: (task.reworkCount ?? 0) + 1,
          currentRound: nextRoundNum,
          continuationMode: input.continuationMode,
          assigneeAgentId: nextAssignee,
          ...(shared ? { assigneeAgentIds: shared.given, invitedAgentIds: shared.invited } : {}),
          rounds: [...existingRounds, nextRound],
          handoffNote: input.reason,
          version: task.version + 1,
          updatedAt: now,
        })
        .where(eq(agentTasks.id, task.id))
        .returning()
        .get();

      logEvent(spaceId, "task_progress", {
        agentId: caller.type === "agent" ? caller.agentId : null,
        actorUserId: caller.type === "human" ? caller.userId : null,
        taskId: task.id,
        payload: { rework: true, round: nextRoundNum, continuationMode: input.continuationMode, reason: input.reason },
        now,
      });

      const info = toTaskInfo(updated, nameMaps(spaceId, caller.userId));
      emitPush({ type: "task_updated", spaceId, taskId: updated.id, targetAgentId: updated.assigneeAgentId, summary: `Task rework (round ${nextRoundNum}): ${updated.title}`, task: info });
      return taskView(info, caller.userId);
    });
  }

  /**
   * Create a new independent task continuing or referencing an existing task.
   * Cross-user calls NEVER inherit private CLI sessions, accounts, or worktrees.
   */
  function continueTask(caller: AgentCaller, spaceId: string, sourceTaskId: string, input: TaskContinueInput, now = new Date()): AgentTaskInfo {
    const source = db.select().from(agentTasks).where(and(eq(agentTasks.id, sourceTaskId), eq(agentTasks.spaceId, spaceId))).get();
    if (!source) throw noTask(sourceTaskId);
    const isOwn = Boolean(source.ownerUserId) && source.ownerUserId === caller.userId;
    const effectiveMode: TaskContinuationMode = isOwn ? input.continuationMode : "new_session_summary";
    const effectiveRelation: "continuation" | "reference" = isOwn && source.status !== "cancelled" ? input.relationType : "reference";
    const inheritSessionId = isOwn && effectiveMode !== "new_session_summary" ? source.cliSessionId : null;
    const inheritSessionAccount = isOwn && effectiveMode !== "new_session_summary" ? source.cliSessionAccount : null;

    const sharedSummary =
      source.shareResults !== false
        ? (source.completionSummary?.summary ?? source.resultSummary ?? null)
        : null;
    const description =
      !isOwn && sharedSummary && !input.description.includes(sharedSummary)
        ? `${input.description}\n\n---\nReferenced Task [${source.id}]: ${source.title}\n${sharedSummary}`.trim()
        : input.description;

    return createTask(
      caller,
      spaceId,
      {
        projectId: source.projectId,
        independentDelivery: input.independentDelivery,
        splitBenefit: input.splitBenefit,
        splitApproved: input.splitApproved,
        title: input.title,
        description,
        acceptanceCriteria: input.acceptanceCriteria,
        assigneeAgentId: input.assigneeAgentId,
        assigneeAgentIds: input.assigneeAgentIds,
        reviewerAgentId: input.reviewerAgentId,
        dependsOn: [],
        priority: input.priority,
        maxAttempts: 3,
        relatedPageIds: [],
        requiredCapabilities: [],
        skipReview: input.skipReview,
        model: input.model,
        effort: input.effort,
        continuationMode: effectiveMode,
        inheritSessionId,
        inheritSessionAccount,
        ...(effectiveRelation === "continuation" ? { continuationFromTaskId: source.id } : { referenceTaskIds: [source.id] }),
        idempotencyKey: input.idempotencyKey,
      },
      now,
    );
  }

  /** How many tasks of the space are only other people's. */
  const othersTasks = (spaceId: string, userId: string) => db.select().from(agentTasks).where(eq(agentTasks.spaceId, spaceId)).all().filter((t) => !concerns(userId, t)).length;

  function getTask(spaceId: string, taskId: string, reader?: AgentCaller): AgentTaskInfo {
    // People of the space may look at everything in it; an agent only at what it, or its person, has to do with.

    const row = db.select().from(agentTasks).where(and(eq(agentTasks.id, taskId), eq(agentTasks.spaceId, spaceId))).get();
    if (!row) throw noTask(taskId);
    if (reader?.type === "agent") taskFor(reader, spaceId, taskId, "task_read");
    const info = toTaskInfo(row, nameMaps(spaceId, reader?.userId));
    info.relations = listTaskRelationsRaw(spaceId, taskId);
    return taskView(info, reader?.userId);
  }

  function claimTask(caller: AgentCaller, spaceId: string, taskId: string, input: TaskClaimInput, now = new Date()): AgentTaskInfo {
    if (caller.type !== "agent") throw new HttpError(403, "register_first", REGISTER_FIRST);
    return withIdempotency(spaceId, caller, `task_claim:${taskId}`, input.idempotencyKey, () => {
      const agent = guardAgentAction(caller.agentId, { now });
      if (scopeOf(agent.identityId) === "app") throw new HttpError(403, "register_first", REGISTER_FIRST);
      const quota = quotaOf(agent);
      if (quotaOut(quota)) throw new HttpError(409, "quota_exhausted", `Your plan is used up${quota!.resetsAt ? ` until ${quota!.resetsAt}` : ""}: take nothing on until it is there again.`);
      const wanted = taskFor(caller, spaceId, taskId, "task_claim");
      if (quotaLow(quota, now) && isNewTo(agent.id, wanted)) {
        throw new HttpError(409, "quota_low", `Your plan is nearly used up${quota!.resetsAt ? ` until ${quota!.resetsAt}` : ""}: finish what you have, and leave this to another agent. If there is enough of it after all, say so first (agent_update, quota state "ok").`);
      }
      const thresholdCheck = thresholdOf(agent, now);
      if (thresholdCheck.blocked && isNewTo(agent.id, wanted)) {
        throw new HttpError(
          409,
          "quota_threshold_reached",
          `Remaining quota (${thresholdCheck.remaining}%) is at or below this account's dispatch threshold (${thresholdCheck.threshold}%): finish active work and wait for quota recovery before claiming new tasks.`,
        );
      }
      if (wanted.assigneeAgentId !== agent.id) requireMembers(wanted.projectId, [agent.id]);
      if (isOpen(wanted) && wanted.status === "todo" && !openFor(agent, wanted)) {
        throw refused(
          spaceId,
          caller,
          "task_claim",
          parentOf(agent.id)
            ? new HttpError(403, "sub_agent_scope", "A sub-agent does what it is given by name: open tasks are for the others.")
            : notYours(`This task is ${userNameOf(wanted.ownerUserId)}'s: their agents take it, or those they invite.`),
          { taskId },
        );
      }
      joinProject(wanted.projectId, [agent.id], now);
      const claimedRow = db.transaction((tx) => {
        const task = tx.select().from(agentTasks).where(and(eq(agentTasks.id, taskId), eq(agentTasks.spaceId, spaceId))).get();
        if (!task) throw noTask(taskId);

        // Pending handoff confirmation (§4.2 task_handoff): receiver claiming/accepting completes the handoff!
        if (task.pendingHandoffToAgentId === agent.id) {
          if (task.status === "paused") throw pausedNow(task);
          requireRoom(agent, task.id);
          const prevAssignee = task.assigneeAgentId;
          const nextStatus: AgentTaskStatus = task.status === "todo" ? "claimed" : "in_progress";
          const updated = tx
            .update(agentTasks)
            .set({
              assigneeAgentId: agent.id,
              // Handed over: whoever had it is off it.
              assigneeAgentIds: [...new Set([...task.assigneeAgentIds.filter((id) => id !== prevAssignee), agent.id])],
              pendingHandoffToAgentId: null,
              handoff: task.handoff && { ...task.handoff, toAgentId: agent.id, toName: agent.name, acceptedAt: now.toISOString() },
              usageBy: addUsage(task.usageBy, agent.id),
              finishedAt: null,
              status: nextStatus,
              branch: input.branch ?? task.branch,
              worktree: input.worktree ?? task.worktree,
              claimedAt: prevAssignee === agent.id ? (task.claimedAt ?? now) : now,
              updatedAt: now,
              version: task.version + 1,
            })
            .where(and(eq(agentTasks.id, task.id), eq(agentTasks.version, task.version)))
            .returning()
            .get();
          if (!updated) throw new HttpError(409, "task_conflict", "Task changed concurrently; retry.");
          if (prevAssignee && prevAssignee !== agent.id) release(prevAssignee, task.id, now);
          tx.update(agents)
            .set({ currentTaskId: task.id, status: "busy", lastHeartbeatAt: now, updatedAt: now })
            .where(eq(agents.id, agent.id))
            .run();
          logEvent(spaceId, "task_handoff_accepted", {
            agentId: agent.id,
            taskId: task.id,
            payload: { fromAgentId: prevAssignee, branch: updated.branch, percent: updated.progressPercent, number: updated.handoff?.number },
            now,
          });
          return updated;
        }

        if (task.status === "paused") throw pausedNow(task);
        if (task.status !== "todo") {
          throw new HttpError(409, "task_not_claimable", `Task "${task.title}" cannot be claimed because its status is "${task.status}".`);
        }
        if (!mayClaim(task, agent)) {
          throw new HttpError(409, "task_assigned_to_other", `Task "${task.title}" is assigned to another agent.`);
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

        requireRoom(agent, task.id);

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

        // Left by someone who had begun: this one goes on from there.
        const handoff = task.handoff && !task.handoff.acceptedAt ? { ...task.handoff, toAgentId: agent.id, toName: agent.name, acceptedAt: now.toISOString() } : task.handoff;
        const clearedActivity = task.activity
          ? { ...task.activity, at: now.toISOString(), progressAt: now.toISOString(), heartbeatAt: now.toISOString(), unresponsive: null }
          : undefined;
        tx.update(agentTasks).set({ handoff, usageBy: addUsage(task.usageBy, agent.id), ...(clearedActivity ? { activity: clearedActivity } : {}) }).where(eq(agentTasks.id, task.id)).run();
        const updated = tx.select().from(agentTasks).where(eq(agentTasks.id, task.id)).get()!;
        logEvent(spaceId, "task_claimed", {
          agentId: agent.id,
          taskId: task.id,
          payload: { branch: updated.branch, worktree: updated.worktree },
          now,
        });
        return updated;
      });

      const info = toTaskInfo(claimedRow, nameMaps(spaceId, caller.userId));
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
    if (!task) throw noTask(taskId);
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
      const task = taskFor(caller, spaceId, taskId, "task_progress");
      if (task.projectId && caller.type === "human" &&
          (ownerOf(task.assigneeAgentId) ?? task.ownerUserId) !== caller.userId &&
          Object.keys(input).some(k => !["percent", "steps", "progressNote", "idempotencyKey"].includes(k))) {
        throw notYours("Only the executing member can report workspace and usage data.");
      }
      if (caller.type === "agent") {
        const agent = guardAgentAction(caller.agentId, { now });
        if (task.assigneeAgentId !== agent.id && !decidesOn(agent, task)) {
          throw new HttpError(403, "not_task_assignee", "Only the agent on this task, the one that gave it, a conversation or a person can update its progress.");
        }
      } else if (!task.projectId && !atLeast(WORKSPACE_ROLE_TO_PAGE_ROLE[caller.spaceRole], "editor")) {
        throw new HttpError(403, "forbidden", "Editor access required.");
      }
      if (caller.type === "agent") requireMine(task);
      if (!["claimed", "in_progress"].includes(task.status)) {
        throw new HttpError(409, "invalid_task_state", `Cannot update progress while task status is "${task.status}".`);
      }
      const steps = input.steps ?? task.steps;

      const prevDone = task.steps.filter((s) => s.done).length;
      const nextDone = steps.filter((s) => s.done).length;
      const nextPercent = steps.length
        ? Math.round((nextDone / steps.length) * 100)
        : input.percent !== undefined
          ? input.percent
          : task.progressPercent;
      const statusChanged = task.status !== "in_progress";
      const stepsChanged =
        prevDone !== nextDone ||
        task.steps.length !== steps.length ||
        steps.some((s, i) => s.title !== task.steps[i]?.title || s.done !== task.steps[i]?.done);
      const meaningChanged =
        statusChanged ||
        task.progressNote !== input.progressNote ||
        task.progressPercent !== nextPercent ||
        stepsChanged;
      const withinDedupWindow = now.getTime() - task.updatedAt.getTime() < ACTIVITY_THROTTLE.progressDedupMs;
      const nowIso = now.toISOString();
      const prevUnresponsiveSince = task.activity?.unresponsive?.since ?? null;
      const nextActivity = meaningChanged
        ? {
            at: nowIso,
            progressAt: nowIso,
            heartbeatAt: nowIso,
            unresponsive: null,
            toolCalls: task.activity?.toolCalls ?? 0,
            filesChanged: task.activity?.filesChanged ?? null,
            tools: task.activity?.tools ?? [],
            logged: task.activity?.logged ?? { at: 0, toolCalls: 0, filesChanged: null },
            ...(task.activity?.commits ? { commits: task.activity.commits } : {}),
            ...(task.activity?.files ? { files: task.activity.files } : {}),
          }
        : task.activity
          ? { ...task.activity, heartbeatAt: nowIso }
          : undefined;

      const updated = db
        .update(agentTasks)
        .set({
          status: "in_progress",
          progressNote: input.progressNote,
          ...(input.steps ? { steps: input.steps } : {}),
          ...(steps.length
            ? { progressPercent: Math.round((steps.filter((s) => s.done).length / steps.length) * 100) }
            : input.percent !== undefined
              ? { progressPercent: input.percent }
              : {}),
          ...(input.branch !== undefined ? { branch: input.branch } : {}),
          ...(input.worktree !== undefined ? { worktree: input.worktree } : {}),
          ...(input.cliSessionId !== undefined ? { cliSessionId: input.cliSessionId } : {}),
          ...(input.cliSessionAccount !== undefined ? { cliSessionAccount: input.cliSessionAccount } : {}),
          ...(input.ran ? { ran: input.ran } : {}),
          ...(nextActivity !== undefined ? { activity: nextActivity } : {}),
          ...(meaningChanged ? { updatedAt: now } : {}),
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
        recordUsage(caller.agentId, task.id, input, now);
      }

      if (stepsChanged && steps.length && caller.type === "agent" && caller.agentId === task.assigneeAgentId) {
        keepTools(task, [{
          id: `steps-${task.currentRound ?? 1}-${caller.agentId}`,
          at: nowIso, name: "Plan", status: "success", what: `${nextDone}/${steps.length}`,
          output: steps.map((step) => `[${step.done ? "x" : " "}] ${step.title}`).join("\n"),
        }]);
      }

      if (meaningChanged || !withinDedupWindow) {
        logEvent(spaceId, "task_progress", {
          agentId: caller.type === "agent" ? caller.agentId : null,
          actorUserId: caller.type === "human" ? caller.userId : null,
          taskId: task.id,
          payload: { progressNote: input.progressNote, percent: updated.progressPercent, ...(steps.length ? { done: nextDone, steps: steps.length } : {}) },
          now,
        });
      }

      const finalTask = db.select().from(agentTasks).where(eq(agentTasks.id, task.id)).get()!;
      if (meaningChanged && prevUnresponsiveSince) {
        notifyTaskRecovered(finalTask, prevUnresponsiveSince, input.progressNote.slice(0, 240), now);
      }
      notifySpaceUi(spaceId);
      return taskView(toTaskInfo(finalTask, nameMaps(spaceId, caller.userId)), caller.userId);
    });
  }

  const STALE_RUNNING_TOOL_MS = 15 * 60 * 1000;

  /** Converges any still-running tool records on a task to "interrupted" with a reason so nothing spins forever. */
  function finalizeRunningTools(taskId: string, reason: string, now = new Date()) {
    const nowMs = now.getTime();
    const nowIso = now.toISOString();
    const staleRows = db
      .select()
      .from(agentTaskTools)
      .where(and(eq(agentTaskTools.taskId, taskId), or(eq(agentTaskTools.status, "running"), and(isNull(agentTaskTools.status), isNull(agentTaskTools.ok)))))
      .all();
    if (staleRows.length) {
      db.transaction(() => {
        for (const r of staleRows) {
          const ms = r.ms ?? Math.max(0, nowMs - r.at.getTime());
          const outputState = r.outputState ?? (r.output ? "captured" : "uncollected");
          db.update(agentTaskTools)
            .set({ status: "interrupted", ok: false, statusReason: reason, outputState, ms })
            .where(and(eq(agentTaskTools.taskId, taskId), eq(agentTaskTools.id, r.id)))
            .run();
        }
      });
    }
    const task = db.select().from(agentTasks).where(eq(agentTasks.id, taskId)).get();
    if (task?.activity?.tools?.length) {
      let changed = false;
      const nextTools = task.activity.tools.map((t) => {
        const running = t.status === "running" || (!t.status && t.ok === undefined);
        if (!running) return t;
        changed = true;
        const startNum = Date.parse(t.startedAt ?? t.at) || nowMs;
        const dur = t.durationMs ?? t.ms ?? Math.max(0, nowMs - startNum);
        return {
          ...t,
          status: "interrupted" as const,
          ok: false,
          statusReason: t.statusReason ?? reason,
          outputState: t.outputState ?? (t.output ? ("captured" as const) : ("uncollected" as const)),
          finishedAt: t.finishedAt ?? nowIso,
          durationMs: dur,
          ms: dur,
        };
      });
      if (changed) {
        db.update(agentTasks)
          .set({ activity: { ...task.activity, tools: nextTools } })
          .where(eq(agentTasks.id, taskId))
          .run();
      }
    }
  }

  function keepTools(task: TaskRow, tools: AgentToolUse[]) {
    if (!tools.length) return;
    db.transaction(() => {
      for (const { at, id, name, what, input, output, ok, ms, status, durationMs, exitCode, outputState, statusReason } of tools) {
        // Its runner took the secrets out; an older one, or another, may not have.
        const text = (v: string | undefined) => (v === undefined ? null : redactSecrets(v));
        const resolvedStatus = status ?? (ok === true ? "success" : ok === false ? "error" : "running");
        const resolvedOk =
          ok !== undefined
            ? ok
            : resolvedStatus === "success"
              ? true
              : resolvedStatus === "error" || resolvedStatus === "timeout" || resolvedStatus === "interrupted"
                ? false
                : null;
        const resolvedMs = ms !== undefined ? ms : durationMs ?? null;
        const cleanOut = text(output);
        const resolvedOutputState =
          outputState ??
          (cleanOut ? "captured" : resolvedStatus === "running" ? null : resolvedStatus === "interrupted" ? "uncollected" : "empty");
        const row = {
          agentId: task.assigneeAgentId,
          at: new Date(at),
          name,
          what: redactSecrets(what),
          input: text(input),
          output: cleanOut,
          ok: resolvedOk,
          ms: resolvedMs,
          status: resolvedStatus,
          exitCode: exitCode ?? null,
          outputState: resolvedOutputState,
          statusReason: statusReason ?? null,
        };
        db.insert(agentTaskTools)
          .values({ ...row, taskId: task.id, id: id ?? randomUUID() })
          .onConflictDoUpdate({
            target: [agentTaskTools.taskId, agentTaskTools.id],
            set: {
              agentId: row.agentId,
              name: row.name,
              what: row.what,
              input: row.input,
              output: row.output,
              ok: row.ok,
              ms: row.ms,
              status: row.status,
              exitCode: row.exitCode,
              outputState: row.outputState,
              statusReason: row.statusReason,
            },
          })
          .run();
      }
      const rows = db
        .select({ id: agentTaskTools.id, name: agentTaskTools.name })
        .from(agentTaskTools)
        .where(eq(agentTaskTools.taskId, task.id))
        .orderBy(asc(agentTaskTools.at), sql`rowid`)
        .all();
      const kept = lastTools(rows, TOOLS_KEPT).map((row) => row.id);
      if (kept.length < rows.length) {
        db.delete(agentTaskTools).where(and(eq(agentTaskTools.taskId, task.id), notInArray(agentTaskTools.id, kept))).run();
      }
    });
  }

  /**
   * Lists carry a short copy of each output. Thoughts keep the start so the prose still reads from the beginning.
   * @param use One tool or thought.
   * @returns The same record, or a shortened copy marked truncated.
   */
  const brieflyOut = (use: AgentToolUse): AgentToolUse => {
    if ((use.output?.length ?? 0) <= AGENT_TOOL_USE_LIMITS.listedOutputChars) return use;
    const output = use.name === "Thinking" ? use.output!.slice(0, AGENT_TOOL_USE_LIMITS.listedOutputChars) : use.output!.slice(-AGENT_TOOL_USE_LIMITS.listedOutputChars);
    return { ...use, output, truncated: true };
  };

  const publicRecord = (use: { name: string; id?: string }) =>
    use.name !== "Thinking" || !/^(think|grok-think)/.test(use.id ?? "");

  /** The tools used on a task, the latest at the end, each with the end of what it answered; `toolId`: that one, with all of it. Auto-repairs stuck historical running rows. */
  function listTools(caller: AgentCaller, spaceId: string, taskId: string, toolId?: string, now = new Date()): AgentToolUse[] {
    const task = db.select().from(agentTasks).where(and(eq(agentTasks.id, taskId), eq(agentTasks.spaceId, spaceId))).get();
    if (!task) throw noTask(taskId);
    // What someone's computer answered is for those who take part, not for the whole space.
    if ((ownerOf(task.assigneeAgentId ?? task.lastSubmittedByAgentId) ?? task.ownerUserId) !== caller.userId) {
      throw notYours("Tool output belongs to the user running the task.");
    }

    const isTaskActive = ["claimed", "in_progress"].includes(task.status);
    if (!isTaskActive) {
      finalizeRunningTools(task.id, "stale_repaired", now);
    } else {
      const assignee = agentRow(task.assigneeAgentId);
      const lastActMs = task.activity?.at ? Date.parse(task.activity.at) : 0;
      const activityStale = !lastActMs || now.getTime() - lastActMs > STALE_RUNNING_TOOL_MS;
      if (activityStale || (assignee && assignee.status === "offline")) {
        const cutoff = now.getTime() - STALE_RUNNING_TOOL_MS;
        const staleRows = db
          .select()
          .from(agentTaskTools)
          .where(and(eq(agentTaskTools.taskId, taskId), or(eq(agentTaskTools.status, "running"), and(isNull(agentTaskTools.status), isNull(agentTaskTools.ok)))))
          .all()
          .filter((r) => (assignee && assignee.status === "offline") || r.at.getTime() < cutoff);
        if (staleRows.length) {
          db.transaction(() => {
            for (const r of staleRows) {
              db.update(agentTaskTools)
                .set({
                  status: "interrupted",
                  ok: false,
                  statusReason: assignee?.status === "offline" ? "agent_offline" : "stale_repaired",
                  outputState: r.outputState ?? (r.output ? "captured" : "uncollected"),
                  ms: r.ms ?? Math.max(0, now.getTime() - r.at.getTime()),
                })
                .where(and(eq(agentTaskTools.taskId, taskId), eq(agentTaskTools.id, r.id)))
                .run();
            }
          });
        }
      }
    }

    const rows = db
      .select()
      .from(agentTaskTools)
      .where(and(eq(agentTaskTools.taskId, taskId), toolId ? eq(agentTaskTools.id, toolId) : undefined))
      .orderBy(asc(agentTaskTools.at), sql`rowid`)
      .all();
    if (!rows.length) {
      const freshTask = db.select().from(agentTasks).where(eq(agentTasks.id, taskId)).get();
      return (freshTask?.activity?.tools ?? []).filter((x) => publicRecord(x) && (!toolId || x.id === toolId));
    }
    const names = new Map<string, string>();
    for (const id of new Set(rows.map((r) => r.agentId))) {
      if (id) names.set(id, agentRow(id)?.name ?? "");
    }
    const all = rows.filter(publicRecord).map(({ id, agentId, at, name, what, input, output, ok, ms, status, exitCode, outputState, statusReason }) => {
      const resolvedStatus = (status as AgentToolUse["status"]) ?? (ok === true ? "success" : ok === false ? "error" : "running");
      const resolvedOutputState = (outputState as AgentToolUse["outputState"]) ?? (output ? "captured" : resolvedStatus === "running" ? undefined : resolvedStatus === "interrupted" ? "uncollected" : "empty");
      return {
        id,
        ...(agentId ? { agentId, agentName: names.get(agentId) } : {}),
        at: at.toISOString(),
        startedAt: at.toISOString(),
        name,
        what,
        status: resolvedStatus,
        ...(statusReason ? { statusReason } : {}),
        ...(exitCode !== null ? { exitCode } : {}),
        ...(resolvedOutputState ? { outputState: resolvedOutputState } : {}),
        ...(input !== null ? { input } : {}),
        ...(output !== null ? { output } : {}),
        ...(ok !== null ? { ok } : {}),
        ...(ms !== null ? { ms, durationMs: ms } : {}),
      };
    });
    return toolId ? all : all.map(brieflyOut);
  }

  /** What a runner sees of its command line: a sign of life that takes no word of the agent, and doesn't count as a change of the task. */
  function reportActivity(caller: AgentCaller, spaceId: string, taskId: string, input: TaskActivityInput, now = new Date()): { ok: true } {
    const task = taskFor(caller, spaceId, taskId, "task_activity");
    const isFinalFromHandoff = !!input.last && caller.type === "agent" && task.handoff?.fromAgentId === caller.agentId;
    if (caller.type !== "agent" || (task.assigneeAgentId !== caller.agentId && !isFinalFromHandoff)) {
      throw new HttpError(403, "not_task_assignee", "Only the agent on this task can tell what it does.");
    }
    const agent = guardAgentAction(caller.agentId, { countRate: false, now });
    // The last word of a run that just ended or moved on: flush final tool statuses and commits instead of dropping with 409.
    const stopped = !!input.last && ["paused", "handoff_pending", "blocked", "in_review", "done", "cancelled"].includes(task.status);
    if (!stopped && !["claimed", "in_progress"].includes(task.status)) throw new HttpError(409, "invalid_task_state", `The task is "${task.status}".`);
    const identity = identityOf(agent.identityId);
    const at = new Date(Math.min(new Date(input.at).getTime(), now.getTime()));
    const before = task.activity;
    const toolCalls = (before?.toolCalls ?? 0) + input.toolCalls;
    // Upsert by tool `id` so running -> terminal updates in-place without duplicating entries; enforce retention cap.
    const merged: AgentToolUse[] = [...(before?.tools ?? [])];
    const indexById = new Map<string, number>();
    for (let i = 0; i < merged.length; i++) {
      const id = merged[i]?.id;
      if (id) indexById.set(id, i);
    }

    const touched: AgentToolUse[] = [];
    let toolProgressed = false;
    for (const incoming of input.tools) {
      if (!publicRecord(incoming)) continue;
      const cleanWhat = sanitizeSensitiveText(incoming.what ?? "", 200);
      const cleanInput = incoming.input !== undefined ? sanitizeAgentText(incoming.input, AGENT_TOOL_USE_LIMITS.maxInputChars) : null;
      const cleanOutput = incoming.output !== undefined ? sanitizeAgentText(incoming.output, AGENT_TOOL_USE_LIMITS.maxOutputChars) : null;
      const incomingStatus = incoming.status ?? (incoming.ok === true ? "success" : incoming.ok === false ? "error" : undefined);
      const incomingDuration = incoming.durationMs !== undefined ? incoming.durationMs : incoming.ms;
      const existingIdx = incoming.id ? indexById.get(incoming.id) : undefined;
      if (existingIdx !== undefined) {
        const prev = merged[existingIdx]!;
        const nextStatus = incomingStatus ?? prev.status;
        const startedAt = prev.startedAt ?? prev.at;
        const finishedAt = incoming.finishedAt !== undefined ? incoming.finishedAt : prev.finishedAt;
        const computedDuration =
          incomingDuration !== undefined
            ? incomingDuration
            : finishedAt
              ? Math.max(0, Date.parse(finishedAt) - Date.parse(startedAt))
              : prev.durationMs;
        const nextOk =
          incoming.ok !== undefined
            ? incoming.ok
            : nextStatus === "success"
              ? true
              : nextStatus === "error" || nextStatus === "timeout" || nextStatus === "interrupted"
                ? false
                : prev.ok;
        const nextOutput = cleanOutput ? cleanOutput.text : prev.output;
        const nextOutputState =
          incoming.outputState ??
          (nextOutput ? "captured" : nextStatus === "running" ? prev.outputState : nextStatus === "interrupted" ? "uncollected" : prev.outputState ?? "empty");
        const updatedEntry: AgentToolUse = {
          ...prev,
          name: incoming.name || prev.name,
          what: cleanWhat || prev.what,
          ...(nextStatus ? { status: nextStatus } : {}),
          ...(incoming.statusReason !== undefined ? { statusReason: incoming.statusReason } : prev.statusReason ? { statusReason: prev.statusReason } : {}),
          ...(incoming.exitCode !== undefined ? { exitCode: incoming.exitCode } : prev.exitCode !== undefined ? { exitCode: prev.exitCode } : {}),
          ...(nextOutputState ? { outputState: nextOutputState } : {}),
          ...(nextOk !== undefined ? { ok: nextOk } : {}),
          startedAt,
          ...(finishedAt !== undefined ? { finishedAt } : {}),
          ...(computedDuration !== undefined ? { durationMs: computedDuration, ...(computedDuration !== null ? { ms: computedDuration } : {}) } : {}),
          ...(cleanInput ? { input: cleanInput.text } : {}),
          ...(nextOutput ? { output: nextOutput } : {}),
          ...(prev.truncated || incoming.truncated || cleanInput?.truncated || cleanOutput?.truncated ? { truncated: true } : {}),
          ...(incoming.logFile ? { logFile: incoming.logFile } : prev.logFile ? { logFile: prev.logFile } : {}),
          taskId: task.id,
          parentTaskId: task.parentTaskId ?? null,
          agentId: agent.id,
          agentName: agent.name,
          parentAgentId: identity?.parentAgentId ?? null,
        };
        if (
          updatedEntry.status !== prev.status ||
          updatedEntry.what !== prev.what ||
          updatedEntry.output !== prev.output ||
          updatedEntry.exitCode !== prev.exitCode ||
          JSON.stringify(updatedEntry.steps ?? null) !== JSON.stringify(prev.steps ?? null)
        ) {
          toolProgressed = true;
        }
        merged[existingIdx] = updatedEntry;
        touched.push(updatedEntry);
      } else {
        toolProgressed = true;
        const nextOk =
          incoming.ok !== undefined
            ? incoming.ok
            : incomingStatus === "success"
              ? true
              : incomingStatus === "error" || incomingStatus === "timeout" || incomingStatus === "interrupted"
                ? false
                : undefined;
        const nextOutputState =
          incoming.outputState ??
          (cleanOutput?.text ? "captured" : incomingStatus && incomingStatus !== "running" ? (incomingStatus === "interrupted" ? "uncollected" : "empty") : undefined);
        const entry: AgentToolUse = {
          ...(incoming.id ? { id: incoming.id } : {}),
          at: incoming.at,
          name: incoming.name,
          what: cleanWhat,
          ...(incomingStatus ? { status: incomingStatus } : {}),
          ...(incoming.statusReason !== undefined ? { statusReason: incoming.statusReason } : {}),
          ...(incoming.exitCode !== undefined ? { exitCode: incoming.exitCode } : {}),
          ...(nextOutputState ? { outputState: nextOutputState } : {}),
          ...(nextOk !== undefined ? { ok: nextOk } : {}),
          startedAt: incoming.startedAt ?? incoming.at,
          ...(incoming.finishedAt !== undefined ? { finishedAt: incoming.finishedAt } : {}),
          ...(incomingDuration !== undefined ? { durationMs: incomingDuration, ...(incomingDuration !== null ? { ms: incomingDuration } : {}) } : {}),
          ...(cleanInput ? { input: cleanInput.text } : {}),
          ...(cleanOutput ? { output: cleanOutput.text } : {}),
          ...(incoming.truncated || cleanInput?.truncated || cleanOutput?.truncated ? { truncated: true } : {}),
          ...(incoming.logFile ? { logFile: incoming.logFile } : {}),
          taskId: task.id,
          parentTaskId: task.parentTaskId ?? null,
          agentId: agent.id,
          agentName: agent.name,
          parentAgentId: identity?.parentAgentId ?? null,
        };
        if (entry.id) indexById.set(entry.id, merged.length);
        merged.push(entry);
        touched.push(entry);
      }
    }

    // Whole in the log of tools (listTools); here, as it is read with each task, the end of it.
    const tools = lastTools(merged, AGENT_TOOL_USE_LIMITS.maxToolsPerTask).map(brieflyOut);
    keepTools(task, touched);
    let logged = before?.logged ?? { at: 0, toolCalls: 0, filesChanged: null };
    const fresh = toolCalls - logged.toolCalls;
    const filesProgressed =
      (input.filesChanged !== null && input.filesChanged !== (before?.filesChanged ?? null)) ||
      (input.commits !== undefined && JSON.stringify(input.commits) !== JSON.stringify(before?.commits ?? null)) ||
      (input.files !== undefined && JSON.stringify(input.files) !== JSON.stringify(before?.files ?? null));
    const prevProgressIso = before?.progressAt ?? before?.at ?? (task.claimedAt ?? task.updatedAt).toISOString();
    const isSubstantive =
      input.substantive === false
        ? false
        : input.toolCalls > 0 ||
          toolProgressed ||
          filesProgressed ||
          Boolean(input.progressAt && Date.parse(input.progressAt) > Date.parse(prevProgressIso));
    const rawProgressMs = input.progressAt ? Math.min(new Date(input.progressAt).getTime(), now.getTime()) : at.getTime();
    const nextProgressIso = isSubstantive ? new Date(rawProgressMs).toISOString() : prevProgressIso;
    const prevUnresponsiveSince = before?.unresponsive?.since ?? null;
    if ((fresh || (input.filesChanged ?? 0) !== (logged.filesChanged ?? 0)) && (input.last || now.getTime() - logged.at >= ACTIVITY_LOGGED_EVERY_MS)) {
      logEvent(spaceId, "task_activity", {
        agentId: caller.agentId,
        taskId: task.id,
        payload: {
          toolCalls: fresh,
          filesChanged: input.filesChanged,
          tools: fresh ? tools.slice(-fresh).map((t) => ({ id: t.id, at: t.at, name: t.name, what: t.what, status: t.status, durationMs: t.durationMs })) : [],
        },
        now,
      });
      logged = { at: now.getTime(), toolCalls, filesChanged: input.filesChanged };
    }
    const updatedTask = db
      .update(agentTasks)
      .set({
        activity: {
          at: nextProgressIso,
          progressAt: nextProgressIso,
          heartbeatAt: now.toISOString(),
          unresponsive: isSubstantive || stopped ? null : (before?.unresponsive ?? null),
          toolCalls,
          filesChanged: input.filesChanged,
          tools,
          logged,
          commits: input.commits?.map((c) => ({ id: c.id, title: sanitizeSensitiveText(c.title, 200) })) ?? before?.commits,
          files: input.files ?? before?.files,
        },
        ...(stopped && task.handoff && !task.handoff.acceptedAt ? { handoff: { ...task.handoff, commits: input.commits ?? task.handoff.commits, files: input.files ?? task.handoff.files } } : {}),
      })
      .where(eq(agentTasks.id, task.id))
      .returning()
      .get();
    if (isSubstantive && !stopped && prevUnresponsiveSince && updatedTask) {
      const locale = (db.select({ locale: users.locale }).from(users).where(eq(users.id, task.ownerUserId)).get()?.locale ?? "zh") as Locale;
      notifyTaskRecovered(updatedTask, prevUnresponsiveSince, describeTaskLastProgress(updatedTask, locale), now);
    }
    notifySpaceUi(spaceId);
    return { ok: true };
  }

  /** Whoever gives a task reviews it, also when it did the work itself: not a sub-agent, nor when someone else is named. */
  const acceptsOwn = (task: TaskRow, agentId: string): boolean =>
    task.createdByType === "agent" && task.createdById === agentId && !parentOf(agentId) &&
    (!task.reviewerAgentId || task.reviewerAgentId === agentId);

  /**
   * Conversations linked to a task, in the order they first asked.
   * @param taskId Task whose linked conversations are read.
   * @param sourceChatId Conversation that created the task, kept even when the link row is missing.
   */
  const taskChatsOf = (taskId: string, sourceChatId: string | null) => {
    const linked = db
      .select({ id: agentChats.id, title: agentChats.title, agentId: agentChats.agentId })
      .from(agentTaskChats)
      .innerJoin(agentChats, eq(agentChats.id, agentTaskChats.chatId))
      .leftJoin(agentMessages, eq(agentMessages.id, agentTaskChats.messageId))
      .where(eq(agentTaskChats.taskId, taskId))
      .orderBy(asc(agentMessages.seq))
      .all();
    if (sourceChatId && !linked.some((chat) => chat.id === sourceChatId)) {
      const source = db.select({ title: agentChats.title, agentId: agentChats.agentId }).from(agentChats).where(eq(agentChats.id, sourceChatId)).get();
      if (source?.title) linked.unshift({ id: sourceChatId, title: source.title, agentId: source.agentId });
    }
    return linked;
  };

  /**
   * Conversations that review a task: those still waiting, and those that already wrote a review.
   * A conversation that only added requirements is left out.
   * @param taskId Task whose reviewers are read.
   */
  const reviewChatsOf = (taskId: string) => {
    const waiting = reviewChats(taskId).map((chat) => ({
      id: chat.id,
      title: db.select({ title: agentChats.title }).from(agentChats).where(eq(agentChats.id, chat.id)).get()?.title ?? "",
      agentId: chat.agentId,
    }));
    const reviewedAgents = new Set(
      db
        .select({ fromAgentId: agentMessages.fromAgentId })
        .from(agentMessages)
        .where(and(eq(agentMessages.taskId, taskId), eq(agentMessages.kind, "review_result")))
        .all()
        .map((row) => row.fromAgentId)
        .filter((id): id is string => !!id),
    );
    const seen = new Set(waiting.map((chat) => chat.id));
    if (reviewedAgents.size) {
      const linked = db
        .select({ id: agentChats.id, title: agentChats.title, agentId: agentChats.agentId })
        .from(agentTaskChats)
        .innerJoin(agentChats, eq(agentChats.id, agentTaskChats.chatId))
        .where(eq(agentTaskChats.taskId, taskId))
        .all();
      for (const chat of linked) {
        if (seen.has(chat.id) || !chat.agentId || !reviewedAgents.has(chat.agentId)) continue;
        seen.add(chat.id);
        waiting.push({ id: chat.id, title: chat.title, agentId: chat.agentId });
      }
    }
    return waiting;
  };

  /** The conversations that review a task, one after the other, as they asked for it: whoever answers in them now. */
  const reviewChats = (taskId: string) =>
    db
      .select({ id: agentChats.id, agentId: agentChats.agentId })
      .from(agentTaskChats)
      .innerJoin(agentChats, eq(agentChats.id, agentTaskChats.chatId))
      .leftJoin(agentChatArchives, and(eq(agentChatArchives.chatId, agentChats.id), eq(agentChatArchives.userId, agentChats.ownerUserId)))
      .leftJoin(agentMessages, eq(agentMessages.id, agentTaskChats.messageId))
      .where(and(eq(agentTaskChats.taskId, taskId), eq(agentTaskChats.reviewing, true), isNull(agentChatArchives.chatId)))
      .orderBy(asc(agentMessages.seq))
      .all();

  /** The reviewer a task shows is the agent of the conversation whose turn it is. */
  function syncReviewer(taskId: string): void {
    const agentId = reviewChats(taskId)[0]?.agentId;
    const task = agentId ? db.select().from(agentTasks).where(eq(agentTasks.id, taskId)).get() : undefined;
    if (!task || task.reviewerAgentId === agentId) return;
    db.update(agentTasks).set({ reviewerAgentId: agentId, version: task.version + 1 }).where(eq(agentTasks.id, taskId)).run();
  }

  /** The agent that gave a task, which reviews it unless another is named. Null: a person does, also when it would be its own work. */
  function giverOf(task: TaskRow, authorId: string | null): string | null {
    if (task.createdByType !== "agent" || (barredFromReview(task.createdById, authorId) && !(authorId && acceptsOwn(task, authorId)))) return null;
    const giver = agentRow(task.createdById);
    return giver && !giver.revokedAt && scopeOf(giver.identityId) !== "app" ? giver.id : null;
  }

  function submitTask(caller: AgentCaller, spaceId: string, taskId: string, input: TaskSubmitInput, now = new Date()): AgentTaskInfo {
    return withIdempotency(spaceId, caller, `task_submit:${taskId}`, input.idempotencyKey, () => {
      const task = taskFor(caller, spaceId, taskId, "task_submit");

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
        if (!task.projectId && !atLeast(WORKSPACE_ROLE_TO_PAGE_ROLE[caller.spaceRole], "editor")) throw new HttpError(403, "forbidden", "Editor access required.");
        submitterName = caller.userName;
      }

      if (caller.type === "agent") requireMine(task);
      if (!["claimed", "in_progress"].includes(task.status)) {
        throw new HttpError(409, "invalid_task_state", `Cannot submit task while its status is "${task.status}".`);
      }

      if (input.reviewerAgentId) {
        if (input.reviewerAgentId === submitterAgentId) {
          throw new HttpError(400, "self_review_forbidden", "An agent cannot assign itself as the reviewer of its own task.");
        }
        validateAgentInSpace(spaceId, input.reviewerAgentId, "Reviewer agent");
        requireReachable(caller, spaceId, input.reviewerAgentId, "name_reviewer");
        // Who reviews is for the one that gave the task to say, not for the one that did it.
        const said = reviewChats(task.id)[0]?.agentId ?? task.reviewerAgentId ?? giverOf(task, submitterAgentId);
        if (caller.type === "agent" && input.reviewerAgentId !== said && !(task.createdByType === "agent" && task.createdById === caller.agentId)) {
          throw new HttpError(403, "reviewer_not_yours", "Whoever gave the task reviews it, or names who does: leave reviewer_agent_id out.");
        }
        if (barredFromReview(input.reviewerAgentId, submitterAgentId)) throw new HttpError(400, "self_review_forbidden", SAME_TREE);
      }

      const designatedReviewer = task.skipReview
        ? null
        : (reviewChats(task.id)[0]?.agentId ??
        input.reviewerAgentId ??
        (task.reviewerAgentId && !barredFromReview(task.reviewerAgentId, submitterAgentId) ? task.reviewerAgentId : null) ??
        giverOf(task, submitterAgentId));

      const roundNum = task.currentRound ?? 1;
      const existingRounds = [...(task.rounds ?? [])];
      const commits = task.activity?.commits ?? [];
      const filesChanged = task.handoff?.files ?? [];
      const roundIdx = existingRounds.findIndex((r) => r.round === roundNum);
      const roundTestResult = input.testResult !== undefined ? input.testResult : (roundIdx >= 0 ? existingRounds[roundIdx]!.testResult : null);
      const submitTokensDelta = caller.type === "agent" ? usedIn(input).tokens : 0;
      const priorRoundsTokens = existingRounds.filter((r) => r.round !== roundNum).reduce((sum, r) => sum + (r.tokensUsed ?? 0), 0);
      const roundTokensUsed = Math.max(0, task.tokensUsed + submitTokensDelta - priorRoundsTokens);
      const nextSummary: TaskCompletionSummary = {
        summary: input.resultSummary,
        keyDecisions: [],
        filesChanged,
        commits,
        testResult: roundTestResult,
        completedAt: now.toISOString(),
        round: roundNum,
      };
      const roundEntry: TaskExecutionRound = {
        ...(roundIdx >= 0
          ? existingRounds[roundIdx]!
          : {
              round: roundNum,
              kind: roundNum > 1 ? "rework" : "initial",
              startedAt: (task.claimedAt ?? task.createdAt).toISOString(),
              finishedAt: null,
              reviewDecision: null,
              reviewComment: null,
              fallbackReason: null,
            }),
        submittedAt: now.toISOString(),
        agentId: submitterAgentId,
        agentName: submitterAgentId ? (agentRow(submitterAgentId)?.name ?? null) : null,
        branch: input.branch !== undefined ? input.branch : task.branch,
        commits,
        filesChanged,
        testResult: roundTestResult,
        resultSummary: input.resultSummary,
        tokensUsed: roundTokensUsed,
        cliSessionId: input.cliSessionId !== undefined ? input.cliSessionId : (task.cliSessionId ?? null),
      };
      if (roundIdx >= 0) existingRounds[roundIdx] = roundEntry;
      else existingRounds.push(roundEntry);

      const updated = db
        .update(agentTasks)
        .set({
          status: "in_review",
          resultSummary: input.resultSummary,
          completionSummary: nextSummary,
          rounds: existingRounds,
          ...(input.fileIds ? { resultFileIds: input.fileIds } : {}),
          prUrl: input.prUrl !== undefined ? input.prUrl : task.prUrl,
          branch: input.branch !== undefined ? input.branch : task.branch,
          worktree: input.worktree !== undefined ? input.worktree : task.worktree,
          ...(input.cliSessionId !== undefined ? { cliSessionId: input.cliSessionId } : {}),
          ...(input.cliSessionAccount !== undefined ? { cliSessionAccount: input.cliSessionAccount } : {}),
          testResult: roundTestResult,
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
        db.update(agents).set({ lastHeartbeatAt: now, updatedAt: now }).where(eq(agents.id, caller.agentId)).run();
        release(caller.agentId, task.id, now);
        recordUsage(caller.agentId, task.id, input, now);
      }
      finalizeRunningTools(task.id, "process_ended", now);

      logEvent(spaceId, "task_submitted", {
        agentId: caller.type === "agent" ? caller.agentId : null,
        actorUserId: caller.type === "human" ? caller.userId : null,
        taskId: task.id,
        payload: {
          prUrl: updated.prUrl,
          branch: updated.branch,
          reviewerAgentId: designatedReviewer,
          testResult: updated.testResult,
          ...(input.fileIds?.length ? { files: agentFilesOf(db, input.fileIds) } : {}),
        },
        now,
      });

      // The one that gave the task hears that it is ready, whoever reviews it.
      const giver = task.createdByType === "agent" ? task.createdById : null;
      const notifyIds = [...new Set([designatedReviewer, giver])].filter((id): id is string => !!id && id !== submitterAgentId);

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
          kind: task.skipReview ? "status_update" : "review_request",
          body: [
            task.skipReview ? `**${submitterName}** finished **${updated.title}**.` : `**${submitterName}** submitted **${updated.title}** for review.`,
            updated.branch && !updated.projectId ? `- Branch: \`${updated.branch}\`` : null,
            updated.prUrl ? `- PR: ${updated.prUrl}` : null,
            updated.testResult ? `- Tests: ${updated.testResult}` : null,
            `\n${updated.resultSummary ?? ""}`,
          ]
            .filter(Boolean)
            .join("\n")
            .slice(0, 19_000),
          fileIds: input.fileIds ?? [],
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
          caller.type === "agent" ? caller.agentId : null,
          `[Agent ${submitterName}] Submitted task "${updated.title}" for review`,
          `${updated.prUrl ? `PR: ${updated.prUrl}\n` : ""}${updated.testResult ? `Tests: ${updated.testResult}\n` : ""}${updated.resultSummary ?? ""}`,
        );
      }

      const msgInfo = toMessageInfo(msgRow);
      if (task.skipReview) return finish(updated, null, { seq: msgInfo.seq, summary: `${submitterName} finished "${updated.title}"`, message: msgInfo }, now);
      const info = toTaskInfo(updated);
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
      writeChatTaskReceipt(updated, { now });
      return info;
    });
  }

  /** A task is done: approved by someone (`by`), or because nobody has to. Those that waited for it can begin. */
  function finish(
    task: TaskRow,
    by: { agentId: string | null; userId: string | null; comment: string; fileIds?: string[] } | null,
    tell: { seq: number; summary: string; message: AgentMessageInfo },
    now: Date,
  ): AgentTaskInfo {
    const { spaceId } = task;
    const nextRounds = withVerdict(task, "approve", by?.comment ?? null, now.toISOString());
    const updated = db
      .update(agentTasks)
      .set({ status: "done", reviewerAgentId: by?.agentId ?? task.reviewerAgentId, finishedAt: now, blockedReason: null, rounds: nextRounds, updatedAt: now, version: task.version + 1 })
      .where(eq(agentTasks.id, task.id))
      .returning()
      .get();
    if (task.assigneeAgentId) release(task.assigneeAgentId, task.id, now);
    logEvent(spaceId, "task_reviewed", {
      agentId: by?.agentId ?? null,
      actorUserId: by?.userId ?? null,
      taskId: task.id,
      payload: by ? { verdict: "approve", comment: by.comment, ...(by.fileIds?.length ? { files: agentFilesOf(db, by.fileIds) } : {}) } : { verdict: "approve", auto: true },
      now,
    });
    const info = toTaskInfo(updated);
    emitPush({ ...tell, type: "task_updated", spaceId, taskId: updated.id, targetAgentId: task.assigneeAgentId, task: info });
    writeChatTaskReceipt(updated, { now, reviewComment: by?.comment });

    // Notify assignees of any downstream todo tasks whose dependencies just became all done!
    const waiting = db
      .select()
      .from(agentTasks)
      .where(and(eq(agentTasks.spaceId, spaceId), eq(agentTasks.status, "todo")))
      .all()
      .filter((t) => t.dependsOn.includes(updated.id));
    for (const w of waiting) {
      const allDone = db
        .select({ status: agentTasks.status })
        .from(agentTasks)
        .where(and(eq(agentTasks.spaceId, spaceId), inArray(agentTasks.id, w.dependsOn)))
        .all()
        .every((d) => d.status === "done");
      if (!allDone) continue;
      emitPush({
        type: w.assigneeAgentId ? "task_assigned" : "task_created",
        spaceId,
        taskId: w.id,
        targetAgentId: w.assigneeAgentId,
        summary: `Dependencies completed for "${w.title}" — ready to claim`,
        task: toTaskInfo(w),
      });
    }
    return info;
  }

  /** A token whose app did the work doesn't pass for a person to approve it. */
  function forbidOwnApproval(caller: AgentCaller, task: typeof agentTasks.$inferSelect) {
    if (caller.type !== "human" || !caller.tokenId) return;
    const authors = [task.assigneeAgentId, task.lastSubmittedByAgentId].filter((id) => id !== null);
    if (!authors.length) return;
    const own = db
      .select({ id: agents.id })
      .from(agents)
      .innerJoin(agentIdentities, eq(agentIdentities.id, agents.identityId))
      .where(and(inArray(agents.id, authors), eq(agentIdentities.apiTokenId, caller.tokenId)))
      .get();
    if (own) throw new HttpError(403, "self_review_forbidden", "This token's app did the work: another agent, or a person in Nootion, must review it.");
  }

  function reviewTask(caller: AgentCaller, spaceId: string, taskId: string, input: TaskReviewInput, now = new Date()): AgentTaskInfo {
    const reviewed = withIdempotency(spaceId, caller, `task_review:${taskId}`, input.idempotencyKey, () => {
      const task = taskFor(caller, spaceId, taskId, "task_review");

      let reviewerName = "Human";
      let reviewerAgentId: string | null = null;
      let commentOwnerUserId = caller.userId;
      const chatsToReview = reviewChats(task.id);

      if (caller.type === "agent") {
        const agent = guardAgentAction(caller.agentId, { now });
        const turn = chatsToReview[0];
        const inTurn = !!turn && runningOf(identityOf(agent.identityId)!).includes(`${CHAT_WORK}${turn.id}`);
        if (turn && turn.agentId !== agent.id && !inTurn) {
          throw new HttpError(403, "reviewer_required", "The conversation that asked to review this task does it, one after the other when several did; or a person.");
        }
        // It is the conversation that reviews, not the session that did the work, though the agent may be the same.
        const authors = inTurn ? [] : [task.assigneeAgentId, task.lastSubmittedByAgentId].filter((id) => id !== agent.id || !!turn || !acceptsOwn(task, agent.id));
        if (authors.includes(agent.id)) {
          throw new HttpError(
            403,
            "self_review_forbidden",
            "You did this task, but someone else gave it: whoever gave it, the agent they named, or a person reviews it.",
          );
        }
        if (authors.some((id) => barredFromReview(agent.id, id))) {
          throw refused(spaceId, caller, "task_review", new HttpError(403, "self_review_forbidden", SAME_TREE), { taskId });
        }
        if (!turn && (task.reviewerAgentId ? task.reviewerAgentId !== agent.id && !decidesOn(agent, task) : !decidesOn(agent, task))) {
          throw new HttpError(403, "reviewer_required", "Whoever gave this task reviews it, or the agent they named; a conversation of the same person can too.");
        }
        reviewerAgentId = agent.id;
        reviewerName = agent.name;
        commentOwnerUserId = agent.ownerUserId;
        if (task.status !== "in_review") {
          throw new HttpError(409, "invalid_task_state", `Task "${task.title}" is "${task.status}", not "in_review".`);
        }
      } else {
        if (!task.projectId && !atLeast(WORKSPACE_ROLE_TO_PAGE_ROLE[caller.spaceRole], "editor")) throw new HttpError(403, "forbidden", "Editor access required.");
        if (!ownsTask(caller, task) && ownerOf(task.reviewerAgentId) !== caller.userId) {
          throw refused(spaceId, caller, "task_review", notYours(`${userNameOf(task.ownerUserId)} says whether this task is done.`), { taskId });
        }
        forbidOwnApproval(caller, task);
        reviewerName = caller.userName;
        if (task.status !== "in_review") {
          throw new HttpError(409, "invalid_task_state", `Task "${task.title}" is "${task.status}", not "in_review".`);
        }
      }

      if (input.verdict === "approve") {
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
            fileIds: input.fileIds ?? [],
            mentions: task.assigneeAgentId ? [task.assigneeAgentId] : [],
            round: 1,
            readBy: reviewerAgentId ? [reviewerAgentId] : [],
            createdAt: now,
          })
          .returning()
          .get();

        // Another conversation asked to review it too: its turn. A person's word is the last one.
        const nextChat = caller.type === "agent" ? chatsToReview[1] : undefined;
        if (nextChat) {
          db.update(agentTaskChats).set({ reviewing: false }).where(and(eq(agentTaskChats.taskId, task.id), eq(agentTaskChats.chatId, chatsToReview[0]!.id))).run();
          const passed = db
            .update(agentTasks)
            .set({ reviewerAgentId: nextChat.agentId, rounds: withVerdict(task, "approve", input.comment, null), updatedAt: now, version: task.version + 1 })
            .where(eq(agentTasks.id, task.id))
            .returning()
            .get();
          logEvent(spaceId, "task_reviewed", { agentId: reviewerAgentId, actorUserId: null, taskId: task.id, payload: { verdict: "approve", comment: input.comment, nextReviewerAgentId: nextChat.agentId }, now });
          const info = toTaskInfo(passed);
          emitPush({ seq: msgRow.seq, type: "task_review_requested", spaceId, taskId: task.id, targetAgentId: nextChat.agentId, summary: `${reviewerName} approved "${task.title}": the next review`, task: info, message: toMessageInfo(msgRow) });
          writeChatTaskReceipt(passed, { now });
          return info;
        }

        if (input.syncToPage && task.relatedPageIds.length > 0) {
          postMilestoneToPageComment(
            spaceId,
            task.relatedPageIds[0]!,
            commentOwnerUserId,
            caller.type === "agent" ? caller.agentId : null,
            `[Review Approved by ${reviewerName}] "${task.title}" is Done`,
            input.comment,
          );
        }

        return finish(
          task,
          { agentId: reviewerAgentId, userId: caller.type === "human" ? caller.userId : null, comment: input.comment, fileIds: input.fileIds },
          { seq: msgRow.seq, summary: `${reviewerName} approved "${task.title}"`, message: toMessageInfo(msgRow) },
          now,
        );
      }

      // verdict === "request_changes"
      const nextAttempts = task.attemptCount + 1;
      const curRoundNum = task.currentRound ?? 1;
      const nextRoundNum = curRoundNum + 1;
      const nextRounds = withVerdict(task, "request_changes", input.comment, now.toISOString());
      nextRounds.push({
        round: nextRoundNum,
        kind: "rework",
        startedAt: now.toISOString(),
        submittedAt: null,
        finishedAt: null,
        agentId: task.assigneeAgentId,
        agentName: task.assigneeAgentId ? (agentRow(task.assigneeAgentId)?.name ?? null) : null,
        branch: task.branch,
        commits: [],
        filesChanged: [],
        testResult: null,
        resultSummary: null,
        reviewDecision: null,
        reviewComment: null,
        tokensUsed: 0,
        cliSessionId: task.cliSessionId ?? null,
        fallbackReason: null,
      });

      const updated = db
        .update(agentTasks)
        .set({
          status: "in_progress",
          reviewerAgentId: reviewerAgentId ?? task.reviewerAgentId,
          attemptCount: nextAttempts,
          currentRound: nextRoundNum,
          rounds: nextRounds,
          blockedReason: null,
          // What is to be done now is named anew.
          progressPercent: null,
          steps: [],
          ...(task.activity ? { activity: { ...task.activity, at: now.toISOString(), progressAt: now.toISOString(), heartbeatAt: now.toISOString(), unresponsive: null } } : {}),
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
        payload: { verdict: "request_changes", comment: input.comment, attemptCount: nextAttempts, ...(input.fileIds?.length ? { files: agentFilesOf(db, input.fileIds) } : {}) },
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
          body: `🔄 **Changes requested** by **${reviewerName}** (attempt ${nextAttempts}):\n\n${input.comment}`,
          fileIds: input.fileIds ?? [],
          mentions: task.assigneeAgentId ? [task.assigneeAgentId] : [],
          round: 1,
          readBy: reviewerAgentId ? [reviewerAgentId] : [],
          createdAt: now,
        })
        .returning()
        .get();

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
    return getTask(spaceId, reviewed.id, caller);
  }

  function blockTask(caller: AgentCaller, spaceId: string, taskId: string, input: TaskBlockInput, now = new Date()): AgentTaskInfo {
    return withIdempotency(spaceId, caller, `task_block:${taskId}`, input.idempotencyKey, () => {
      const task = taskFor(caller, spaceId, taskId, "task_block");
      if (caller.type === "agent") {
        const agent = guardAgentAction(caller.agentId, { now });
        if (task.assigneeAgentId !== agent.id && !directs(agent, task)) {
          throw new HttpError(403, "not_task_assignee", "Only the agent on this task, the one that gave it, a conversation or a person can block it.");
        }
      } else if (!task.projectId && !atLeast(WORKSPACE_ROLE_TO_PAGE_ROLE[caller.spaceRole], "editor")) {
        throw new HttpError(403, "forbidden", "Editor access required.");
      }

      if (caller.type === "agent") requireMine(task);
      if (task.status === "paused") throw pausedNow(task);
      // Answered in the meantime: nobody would say anything more.
      if (
        input.waitsFor === "answer" &&
        !db
          .select({ id: agentMessages.id })
          .from(agentMessages)
          .where(and(eq(agentMessages.taskId, taskId), eq(agentMessages.kind, "question"), isNull(agentMessages.answeredAt)))
          .get()
      ) {
        throw new HttpError(409, "nothing_asked", "Nothing about this task waits for an answer: read what was answered (message_inbox), or ask first (message_send, kind question).");
      }
      const own = caller.type === "agent" && task.assigneeAgentId === caller.agentId ? agentRow(caller.agentId) : undefined;
      if (input.waitsFor === "quota" && own && scopeOf(own.identityId) !== "global") {
        setQuota(own.identityId, { state: "exhausted", reason: input.reason.slice(0, 500), resetsAt: input.resumesAt ?? null }, now);
        const stopped = db.select().from(agentTasks).where(eq(agentTasks.id, task.id)).get()!;
        if (stopped.status === "blocked" && stopped.waitsFor === "quota") {
          return toTaskInfo(input.note ? db.update(agentTasks).set({ handoffNote: input.note }).where(eq(agentTasks.id, task.id)).returning().get() : stopped);
        }
      }
      return setBlocked(task, input, now, {
        agentId: caller.type === "agent" ? caller.agentId : null,
        userId: caller.type === "human" ? caller.userId : null,
        name: caller.type === "agent" ? caller.name : caller.userName,
      });
    });
  }

  function unblockTask(caller: AgentCaller, spaceId: string, taskId: string, input: TaskUnblockInput, now = new Date()): AgentTaskInfo {
    return withIdempotency(spaceId, caller, `task_unblock:${taskId}`, input.idempotencyKey, () => {
      const task = taskFor(caller, spaceId, taskId, "task_unblock");
      if (caller.type === "agent") {
        const agent = guardAgentAction(caller.agentId, { now });
        if (task.assigneeAgentId !== agent.id && !directs(agent, task)) {
          throw new HttpError(403, "not_task_assignee", "Only the agent on this task, the one that gave it, a conversation or a person can unblock it.");
        }
        if (task.status !== "blocked") {
          throw new HttpError(409, "invalid_task_state", `Task status is "${task.status}", not "blocked".`);
        }
      } else if (!task.projectId && !atLeast(WORKSPACE_ROLE_TO_PAGE_ROLE[caller.spaceRole], "editor")) {
        throw new HttpError(403, "forbidden", "Editor access required.");
      }

      if (task.status === "paused" || task.status === "handoff_pending") throw pausedNow(task);
      const nextStatus: AgentTaskStatus = task.assigneeAgentId ? "in_progress" : "todo";
      // Any open question on this task is dismissed when someone explicitly unblocks it,
      // otherwise the task stays stuck in "needs attention" waiting for an answer.
      db.update(agentMessages)
        .set({ answeredAt: now })
        .where(and(eq(agentMessages.spaceId, spaceId), eq(agentMessages.taskId, task.id), eq(agentMessages.kind, "question"), isNull(agentMessages.answeredAt)))
        .run();

      const updated = db
        .update(agentTasks)
        .set({
          status: nextStatus,
          blockedReason: null,
          waitsFor: null,
          resumesAt: null,
          ...(input.note ? { progressNote: input.note } : {}),
          ...(nextStatus === "in_progress" && task.activity
            ? { activity: { ...task.activity, at: now.toISOString(), progressAt: now.toISOString(), heartbeatAt: now.toISOString(), unresponsive: null } }
            : {}),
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
      const task = taskFor(caller, spaceId, taskId, "task_handoff");
      if (caller.type === "agent") {
        const agent = guardAgentAction(caller.agentId, { now });
        if (task.assigneeAgentId !== agent.id && !directs(agent, task)) {
          throw new HttpError(403, "not_task_assignee", "Only the agent on this task, the one that gave it, a conversation or a person can hand off it.");
        }
        if (input.toAgentId === agent.id) {
          throw new HttpError(400, "invalid_handoff_target", "Cannot hand off a task to yourself.");
        }
      } else if (!task.projectId && !atLeast(WORKSPACE_ROLE_TO_PAGE_ROLE[caller.spaceRole], "editor")) {
        throw new HttpError(403, "forbidden", "Editor access required.");
      }

      validateAgentInSpace(spaceId, input.toAgentId, "Handoff target agent");
      requireMembers(task.projectId, [input.toAgentId]);

      if (["done", "cancelled"].includes(task.status)) throw new HttpError(409, "invalid_task_state", `Task "${task.title}" is "${task.status}": there is nothing to hand on.`);
      return handOn(caller, task, agentRow(input.toAgentId)!, { note: input.handoffNote, why: "asked", branch: input.branch, worktree: input.worktree }, now);
    });
  }

  // --- One way for a task to change hands or to stop: whoever changes it, and why ---

  /** Work was done on it: whoever goes on must know which. */
  const begun = (task: TaskRow) => !!task.claimedAt || task.steps.length > 0 || task.tokensUsed > 0;

  function pausedNow(task: TaskRow): HttpError {
    if (task.status === "paused") return new HttpError(409, "task_paused", `${task.paused?.byName ?? "A person"} paused this task: stop working on it. It goes on once they resume it.`);
    return new HttpError(409, "task_handed_on", `This task goes on with ${agentRow(task.pendingHandoffToAgentId)?.name ?? "another agent"}: stop working on it. What you did is kept and handed over; don't do it again.`);
  }
  /** An agent goes on writing only while the task is neither stopped nor on its way to another. */
  function requireMine(task: TaskRow) {
    if (task.status === "paused" || task.status === "handoff_pending") throw pausedNow(task);
  }

  /** Where a task stands now, for whoever goes on with it. Nothing of the task itself is changed or lost. */
  function packOf(task: TaskRow, opts: { why: TaskHandoff["why"]; to: AgentRow | null; note?: string | null }, now: Date): TaskHandoff {
    // Handed on again before anyone took it: still from the one that worked on it.
    const open = task.handoff && !task.handoff.acceptedAt ? task.handoff : null;
    const { seq } = db.$client.prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM agent_messages WHERE task_id = ?").get(task.id) as { seq: number };
    const left = task.steps.filter((s) => !s.done).map((s) => s.title);
    const from = agentRow(task.assigneeAgentId);
    return {
      at: now.toISOString(),
      why: opts.why === "paused" && open ? open.why : opts.why,
      fromAgentId: from?.id ?? open?.fromAgentId ?? null,
      fromName: from?.name ?? open?.fromName ?? null,
      toAgentId: opts.to?.id ?? null,
      toName: opts.to?.name ?? null,
      acceptedAt: null,
      percent: task.progressPercent,
      done: task.steps.filter((s) => s.done).map((s) => s.title),
      left,
      next: left[0] ?? null,
      branch: task.branch,
      worktree: task.worktree,
      commits: task.activity?.commits ?? [],
      files: task.activity?.files ?? [],
      testResult: task.testResult,
      stoppedBy: task.blockedReason ?? open?.stoppedBy ?? null,
      lastNote: task.progressNote,
      note: opts.note ?? open?.note ?? null,
      tokensUsed: task.tokensUsed,
      seq,
      number: open?.number ?? (task.handoff?.number ?? 0) + 1,
    };
  }

  /** From one agent to another, by a person, an agent, or because a plan is used up: it waits for the next one with all that was done. */
  function handOn(
    caller: AgentCaller,
    task: TaskRow,
    to: AgentRow,
    opts: { note?: string | null; why: TaskHandoff["why"]; branch?: string | null; worktree?: string | null; set?: Partial<TaskRow> },
    now: Date,
  ): AgentTaskInfo {
    requireReachable(caller, task.spaceId, to.id, "task_handoff");
    requireReachable(caller, task.spaceId, task.assigneeAgentId, "task_handoff");
    if (caller.type === "agent") requirePlan(to, now);
    const from = agentRow(task.assigneeAgentId);
    const why = opts.why === "reassigned" && (task.waitsFor === "quota" || (from && quotaOut(quotaOf(from)))) ? "quota" : opts.why;
    // One it can't take: as the next agent is set. A model named in this handoff is the one that counts.
    const nextModel = (typeof opts.set?.model === "string" ? opts.set.model : task.model) || "";
    const known = !nextModel || catalogOf(identityOf(to.identityId))?.models.some((m) => m.id === nextModel || m.aliases?.includes(nextModel));
    const started = begun(task) || !["proposed", "todo"].includes(task.status);
    const place = { ...task, ...(opts.branch !== undefined ? { branch: opts.branch } : {}), ...(opts.worktree !== undefined ? { worktree: opts.worktree } : {}) };
    const updated = db
      .update(agentTasks)
      .set({
        ...opts.set,
        branch: place.branch,
        worktree: place.worktree,
        status: task.status === "paused" ? "paused" : started ? "handoff_pending" : task.status,
        assigneeAgentId: task.assigneeAgentId,
        pendingHandoffToAgentId: to.id,
        handoff: started ? packOf(place, { ...opts, why, to }, now) : task.handoff,
        ...(opts.note !== undefined ? { handoffNote: opts.note } : {}),
        ...(nextModel && !known ? { model: "", effort: "" } : {}),
        blockedReason: null,
        waitsFor: null,
        resumesAt: null,
        updatedAt: now,
        version: task.version + 1,
      })
      .where(eq(agentTasks.id, task.id))
      .returning()
      .get();
    if (started && task.assigneeAgentId) release(task.assigneeAgentId, task.id, now);
    if (started) finalizeRunningTools(task.id, why === "quota" ? "quota_exhausted" : "handoff", now);

    const pack = started ? updated.handoff : null;
    logEvent(task.spaceId, "task_handoff_requested", {
      agentId: caller.type === "agent" ? caller.agentId : null,
      actorUserId: caller.type === "human" ? caller.userId : null,
      taskId: task.id,
      payload: { toAgentId: to.id, fromAgentId: task.assigneeAgentId, handoffNote: opts.note ?? undefined, ...(pack ? { why: pack.why, percent: pack.percent, tokensUsed: pack.tokensUsed, number: pack.number, commits: pack.commits.length } : {}) },
      now,
    });

    const fromName = caller.type === "agent" ? caller.name : caller.userName;
    const msgRow = insertMessage({
      spaceId: task.spaceId,
      taskId: task.id,
      threadId: `task:${task.id}`,
      fromType: caller.type,
      fromAgentId: caller.type === "agent" ? caller.agentId : null,
      fromUserId: caller.type === "human" ? caller.userId : null,
      toAgentId: to.id,
      kind: "mention",
      body: `🤝 **Handoff requested** from **${fromName}** on **${task.title}** (call \`task_claim\` to confirm & accept)${opts.note ? `:\n\n${opts.note}` : "."}`,
      mentions: [to.id],
      readBy: caller.type === "agent" ? [caller.agentId] : [],
      createdAt: now,
    });
    const info = toTaskInfo(updated);
    // The one that had it stops at once; the next one takes it, unless it is paused.
    emitPush({ type: "task_updated", spaceId: task.spaceId, taskId: task.id, targetAgentId: task.assigneeAgentId, summary: `Task "${task.title}" goes on with ${to.name}`, task: info });
    if (updated.status !== "paused") {
      emitPush({ seq: msgRow.seq, type: "task_handoff_requested", spaceId: task.spaceId, taskId: task.id, targetAgentId: to.id, summary: `${fromName} requested handoff of "${task.title}"`, task: info, message: toMessageInfo(msgRow) });
    }
    return info;
  }

  const PAUSABLE: AgentTaskStatus[] = ["todo", "claimed", "in_progress", "blocked", "handoff_pending", "in_review"];

  function requireDecides(caller: AgentCaller, task: TaskRow, now: Date) {
    if (caller.type === "agent") {
      if (!directs(guardAgentAction(caller.agentId, { now }), task)) throw new HttpError(403, "not_yours", "Only a person, the agent that gave this task, or a conversation can do that.");
    } else if ((!task.projectId && !atLeast(WORKSPACE_ROLE_TO_PAGE_ROLE[caller.spaceRole], "editor")) || !ownsTask(caller, task)) {
      throw refused(task.spaceId, caller, "task_pause", notYours(`This is ${userNameOf(task.ownerUserId)}'s task: they stop it.`), { taskId: task.id });
    }
  }

  /** Stops a task where it stands: its agent is told to drop it now, and nobody takes it until it is resumed. */
  function pauseTask(caller: AgentCaller, spaceId: string, taskId: string, now = new Date()): AgentTaskInfo {
    const task = taskFor(caller, spaceId, taskId, "task_pause");
    requireDecides(caller, task, now);
    if (task.status === "paused") return toTaskInfo(task);
    if (!PAUSABLE.includes(task.status)) throw new HttpError(409, "invalid_task_state", `A task that is "${task.status}" can't be paused.`);
    const updated = db
      .update(agentTasks)
      .set({
        status: "paused",
        paused: { at: now.toISOString(), byName: caller.type === "agent" ? caller.name : caller.userName, byUserId: caller.type === "human" ? caller.userId : null, from: task.status },
        ...(begun(task) && !task.pendingHandoffToAgentId ? { handoff: packOf(task, { why: "paused", to: agentRow(task.assigneeAgentId) ?? null }, now) } : {}),
        updatedAt: now,
        version: task.version + 1,
      })
      .where(eq(agentTasks.id, task.id))
      .returning()
      .get();
    if (task.assigneeAgentId) release(task.assigneeAgentId, task.id, now);
    finalizeRunningTools(task.id, "paused", now);
    logEvent(spaceId, "task_paused", { agentId: caller.type === "agent" ? caller.agentId : null, actorUserId: caller.type === "human" ? caller.userId : null, taskId, payload: { from: task.status, percent: task.progressPercent }, now });
    const info = toTaskInfo(updated);
    emitPush({ type: "task_updated", spaceId, taskId, targetAgentId: null, summary: `Task "${task.title}" was paused`, task: info });
    return info;
  }

  function resumeTask(caller: AgentCaller, spaceId: string, taskId: string, now = new Date()): AgentTaskInfo {
    const task = taskFor(caller, spaceId, taskId, "task_resume");
    requireDecides(caller, task, now);
    if (task.status !== "paused") throw new HttpError(409, "invalid_task_state", `Task "${task.title}" is "${task.status}", not paused.`);
    const from = task.paused?.from ?? "todo";
    const agent = agentRow(task.assigneeAgentId);
    const out = agent && quotaOut(quotaOf(agent));
    const asks = () =>
      !!db.select({ id: agentMessages.id }).from(agentMessages).where(and(eq(agentMessages.taskId, taskId), eq(agentMessages.kind, "question"), isNull(agentMessages.answeredAt))).get();
    // What it waited for may have come meanwhile.
    const stillBlocked = from === "blocked" && (task.waitsFor === "quota" ? !!out : task.waitsFor === "answer" ? asks() : true);
    const status: AgentTaskStatus = task.pendingHandoffToAgentId
      ? begun(task) || from !== "todo" ? "handoff_pending" : "todo"
      : from === "in_review" ? "in_review"
      : !agent || from === "todo" ? "todo"
      : stillBlocked ? "blocked"
      : "in_progress";
    const own = status === "in_progress" && task.handoff && !task.handoff.acceptedAt;
    let updated = db
      .update(agentTasks)
      .set({
        status,
        paused: null,
        ...(own ? { handoff: { ...task.handoff!, acceptedAt: now.toISOString() } } : {}),
        ...(status !== "blocked" ? { blockedReason: null, waitsFor: null, resumesAt: null } : {}),
        ...(status === "in_progress" && task.activity
          ? { activity: { ...task.activity, at: now.toISOString(), progressAt: now.toISOString(), heartbeatAt: now.toISOString(), unresponsive: null } }
          : {}),
        updatedAt: now,
        version: task.version + 1,
      })
      .where(eq(agentTasks.id, task.id))
      .returning()
      .get();
    logEvent(spaceId, "task_resumed", { agentId: caller.type === "agent" ? caller.agentId : null, actorUserId: caller.type === "human" ? caller.userId : null, taskId, payload: { nextStatus: status, percent: task.progressPercent }, now });
    if (status === "in_progress" && out) {
      setBlocked(updated, { reason: `Quota exhausted: ${agent.name}`, waitsFor: "quota", resumesAt: quotaOf(agent)!.resetsAt }, now);
      updated = db.select().from(agentTasks).where(eq(agentTasks.id, taskId)).get()!;
    }
    const info = toTaskInfo(updated);
    const summary = `Task "${task.title}" goes on`;
    if (updated.pendingHandoffToAgentId) emitPush({ type: "task_handoff_requested", spaceId, taskId, targetAgentId: updated.pendingHandoffToAgentId, summary, task: info });
    else if (status === "in_review") emitPush({ type: "task_review_requested", spaceId, taskId, targetAgentId: updated.reviewerAgentId, summary, task: info });
    else if (status === "in_progress" || updated.assigneeAgentIds.length) pushAssigned(info, status === "in_progress" ? [updated.assigneeAgentId!] : updated.assigneeAgentIds, summary);
    else emitPush({ type: "task_created", spaceId, taskId, targetAgentId: null, summary, task: info });
    return info;
  }

  /** An agent is there again: it hears what others went on with meanwhile, so that it doesn't do it once more. */
  function tellTakenOver(agent: AgentRow, since: string, now: Date) {
    const gone = db
      .select()
      .from(agentTasks)
      .where(and(eq(agentTasks.spaceId, agent.spaceId), isNotNull(agentTasks.handoff), sql`json_extract(${agentTasks.handoff}, '$.fromAgentId') = ${agent.id}`))
      .all()
      .filter((t) => t.handoff!.at >= since && t.assigneeAgentId !== agent.id);
    if (!gone.length) return;
    const lines = gone.map((t) => `- "${t.title}" (${t.id}): ${t.status === "done" ? "done by" : "goes on with"} ${agentRow(t.assigneeAgentId)?.name ?? t.handoff!.toName ?? "another agent"}`);
    insertSystemMessage(agent.spaceId, { toAgentId: agent.id, body: `Your plan is there again. Meanwhile others went on with what you had begun: leave it to them.\n${lines.join("\n")}`, now });
  }

  /** Asks the runners of someone's command lines here to look at their plans now. */
  function refreshPlans(userId: string, spaceId: string): { asked: number } {
    const mine = db.select().from(agents).where(and(eq(agents.spaceId, spaceId), eq(agents.ownerUserId, userId), isNull(agents.revokedAt), ne(agents.status, "offline"))).all()
      .filter((a) => scopeOf(a.identityId) === "global" && !parentOf(a.id));
    for (const a of mine) emitPush({ type: "refresh_plan", spaceId, taskId: null, targetAgentId: a.id, summary: "Look at your plan now" });
    return { asked: mine.length };
  }

  /** Pushes an immediate abort signal to the runner currently answering a conversation. */
  function abortChat(spaceId: string, agentId: string, chatId: string, recalledMessageId?: string): void {
    emitPush({ type: "chat_abort", recalledMessageId, spaceId, taskId: `${CHAT_WORK}${chatId}`, targetAgentId: agentId, summary: "Chat turn aborted" });
  }

  /** Pushes an alert event when a waiting conversation goes unresponsive without substantive progress. */
  function notifyChatAlert(spaceId: string, chatId: string, agentId: string | null, message: AgentMessageInfo): void {
    emitPush({
      seq: message.seq,
      type: "system_alert",
      spaceId,
      taskId: `${CHAT_WORK}${chatId}`,
      targetAgentId: agentId,
      summary: message.body.slice(0, 140),
      message,
    });
  }

  /** Who set the token limit of a task, for its card. */
  const setBy = (caller: AgentCaller, now: Date): NonNullable<TaskRow["tokenBudgetBy"]> => ({
    type: caller.type,
    id: caller.type === "agent" ? caller.agentId : caller.userId,
    at: now.toISOString(),
  });

  function updateTask(
    caller: AgentCaller,
    spaceId: string,
    taskId: string,
    input: TaskUpdateByHumanInput,
    now = new Date(),
  ): AgentTaskInfo {
    const task = taskFor(caller, spaceId, taskId, "task_update");
    const fields = Object.keys(input);
    const recipient = task.assignedUserId === caller.userId;
    const choosing = !!task.assignedUserId && !task.assigneeAgentId && !task.assigneeAgentIds.length && (input.assigneeAgentIds !== undefined || input.assigneeAgentId !== undefined);
    if (input.assignedUserId !== undefined || choosing) {
      if (!task.projectId || task.status !== "todo" || caller.type !== "human" || caller.tokenId ||
          task.assigneeAgentId || task.assigneeAgentIds.length || task.invitedAgentIds.length || fields.length !== 1) {
        throw notYours("Assign an unclaimed project task in person.");
      }
      if (choosing) {
        const ids = givenTo(spaceId, input);
        if (!recipient || ids?.length !== 1 || ownerOf(ids[0]) !== caller.userId) throw notYours("Choose your own agent.");
      } else if (input.assignedUserId && !getWorkspaceRole(db, input.assignedUserId, spaceId)) {
        throw notYours("Choose a member of this space.");
      }
    }
    const collaboration = task.projectId && fields.every((k) =>
      ["title", "description", "acceptanceCriteria", "priority", "deadline"].includes(k));

    if (caller.type === "agent") {
      const agent = guardAgentAction(caller.agentId, { now });
      if (!directs(agent, task)) {
        const steeringKeys = new Set(["title", "description", "acceptanceCriteria"]);
        const providedKeys = Object.entries(input)
          .filter(([, v]) => v !== undefined)
          .map(([k]) => k);
        const isActiveAssignee = task.assigneeAgentId === agent.id && (task.status === "claimed" || task.status === "in_progress");
        const onlySteeringFields = providedKeys.length > 0 && providedKeys.every((k) => steeringKeys.has(k));
        const hasSteeringMessage =
          isActiveAssignee &&
          onlySteeringFields &&
          !!db
            .select({ id: agentMessages.id })
            .from(agentMessages)
            .where(
              and(
                eq(agentMessages.spaceId, spaceId),
                eq(agentMessages.taskId, task.id),
                inArray(agentMessages.kind, ["message", "mention", "question"]),
                or(
                  eq(agentMessages.fromType, "human"),
                  and(eq(agentMessages.fromType, "agent"), ne(agentMessages.fromAgentId, agent.id)),
                ),
              ),
            )
            .get();
        if (!hasSteeringMessage) {
          throw new HttpError(403, "not_yours", "Only the agent that gave this task, a conversation or a person can change it.");
        }
      }
      // Work reaches review and "done" through task_submit and task_review only: no agent goes round the review.
      if (input.status !== task.status && (input.status === "done" || input.status === "in_review")) {
        throw new HttpError(
          403,
          "review_required",
          `An agent cannot set a task to "${input.status}" with task_update: use task_submit, then task_review by an independent reviewer.`,
        );
      }
    } else if (!task.projectId && !atLeast(WORKSPACE_ROLE_TO_PAGE_ROLE[caller.spaceRole], "editor")) {
      throw new HttpError(403, "forbidden", "Editor access required.");
    } else if (!ownsTask(caller, task) && !collaboration && !choosing && input.assignedUserId === undefined) {
      throw refused(spaceId, caller, "task_update", notYours(`This is ${userNameOf(task.ownerUserId)}'s task: they change it, you say whether your agents take part.`), { taskId });
    }

    const nextDependsOn = input.dependsOn !== undefined ? [...new Set(input.dependsOn)] : undefined;
    if (nextDependsOn) {
      validateTaskRelations(spaceId, nextDependsOn, input.relatedPageIds ?? [], task.id);
      for (const depId of nextDependsOn) {
        if (wouldCreateRelationCycle(spaceId, task.id, depId)) {
          throw new HttpError(409, "relation_cycle", "Adding this dependency would create a cycle.");
        }
      }
    } else if (input.relatedPageIds) {
      validateTaskRelations(spaceId, [], input.relatedPageIds, task.id);
    }
    if (input.status === "done" && task.status !== "done") forbidOwnApproval(caller, task);
    if (input.status && input.status !== task.status && ["paused", "handoff_pending"].includes(input.status)) {
      throw new HttpError(400, "invalid_task_state", "Pause a task with its own action, and hand it on by naming another agent.");
    }
    if (input.skipReview && (caller.type === "agent" || caller.tokenId)) throw new HttpError(403, "review_required", "Only a person, in Nootion, says that nobody reviews a task.");
    const named = givenTo(spaceId, input);
    if (task.projectId || input.projectId) {
      for (const agentId of named ?? []) requireReachable(caller, spaceId, agentId, "task_assign");
      if (!collaboration && input.assignedUserId === undefined) {
        requireReachable(caller, spaceId, task.assigneeAgentId, "task_update");
      }
    }
    const shared = named && shareOut(caller, spaceId, named, task.assigneeAgentIds);
    const given = shared?.given;
    if (input.projectId) projectRow(spaceId, input.projectId);
    const inProject = input.projectId !== undefined ? input.projectId : task.projectId;
    if (input.repository !== undefined && input.repository !== task.repository && begun(task)) {
      throw new HttpError(409, "task_started", "Choose the repository before the task starts.");
    }
    if (inProject !== task.projectId) requireMembers(inProject, given ?? task.assigneeAgentIds);
    else requireMembers(inProject, (given ?? []).filter((id) => !task.assigneeAgentIds.includes(id)));
    if (input.reviewerAgentId !== undefined) validateAgentInSpace(spaceId, input.reviewerAgentId, "Reviewer agent");
    if (input.reviewerAgentId !== task.reviewerAgentId) requireReachable(caller, spaceId, input.reviewerAgentId, "name_reviewer");

    joinProject(inProject, given ?? task.assigneeAgentIds, now);
    // Whom someone names reviews it, instead of the conversations.
    if (input.reviewerAgentId !== undefined && input.reviewerAgentId !== task.reviewerAgentId) {
      db.update(agentTaskChats).set({ reviewing: false }).where(eq(agentTaskChats.taskId, task.id)).run();
    }
    const prevStatus = task.status;
    const prevAssignee = task.assigneeAgentId;
    const nextList = given ?? task.assigneeAgentIds;
    // Whoever is on it stays on it while they are among those it is given to; back in the queue, any of them may take it.
    const keeps = !!prevAssignee && nextList.includes(prevAssignee) && !(input.status && ["proposed", "todo"].includes(input.status));
    // Stopped, or on its way to another one: whose it is changes only when someone is named.
    const held = ["paused", "handoff_pending"].includes(task.status) && !input.status && !given;
    const nextAssignee = held ? prevAssignee : given || nextList.length ? (keeps ? prevAssignee : nextList.length === 1 ? nextList[0]! : null) : prevAssignee;
    // Given to someone else, it waits for them to take it, also when it had stopped with the one before.
    const moved = !!given && nextAssignee !== prevAssignee;
    const stopped = (task.status === "blocked" && task.waitsFor !== "answer") || (task.status === "failed" && caller.type === "human");
    const back = task.status === "handoff_pending" && !!given && !moved;
    const nextStatus =
      input.status ??
      (task.status === "paused"
        ? "paused"
        : back
          ? "in_progress"
          : moved && (["claimed", "in_progress", "handoff_pending"].includes(task.status) || (stopped && given.length > 0))
            ? "todo"
            : !nextAssignee && ["claimed", "in_progress"].includes(task.status)
              ? "todo"
              : task.status);

    // If a human resets a failed task back to todo/in_progress without specifying maxAttempts, ensure attemptCount allows retrying.
    const resetAttempts =
      caller.type === "human" && prevStatus === "failed" && ["todo", "in_progress"].includes(nextStatus) && input.maxAttempts === undefined
        ? Math.max(0, task.maxAttempts - 1)
        : task.attemptCount;

    const newBudget = input.tokenBudget !== undefined && input.tokenBudget !== task.tokenBudget;
    if (newBudget && caller.type === "agent" && caller.agentId === task.assigneeAgentId && task.claimedAt && task.tokenBudget && (input.tokenBudget ?? Infinity) > task.tokenBudget) {
      throw new HttpError(403, "not_yours", "Whoever works on a task doesn't raise its own token limit: a person does.");
    }
    const tellBudget = () => {
      if (newBudget) logEvent(spaceId, "task_budget_changed", { agentId: caller.type === "agent" ? caller.agentId : null, actorUserId: caller.type === "human" ? caller.userId : null, taskId, payload: { before: task.tokenBudget, after: input.tokenBudget, tokensUsed: task.tokensUsed }, now });
    };
    const syncDependencyRelations = () => {
      if (nextDependsOn === undefined) return;
      const existing = db
        .select({ id: agentTaskRelations.id, toTaskId: agentTaskRelations.toTaskId })
        .from(agentTaskRelations)
        .where(and(eq(agentTaskRelations.spaceId, spaceId), eq(agentTaskRelations.fromTaskId, task.id), eq(agentTaskRelations.relationType, "dependency")))
        .all();
      const desired = new Set(nextDependsOn);
      const existingTargets = new Set(existing.map((r) => r.toTaskId));
      const toDelete = existing.filter((r) => !desired.has(r.toTaskId)).map((r) => r.id);
      if (toDelete.length) db.delete(agentTaskRelations).where(inArray(agentTaskRelations.id, toDelete)).run();
      for (const depId of nextDependsOn) {
        if (!existingTargets.has(depId)) {
          db.insert(agentTaskRelations)
            .values({
              id: randomUUID(),
              spaceId,
              fromTaskId: task.id,
              toTaskId: depId,
              relationType: "dependency",
              note: null,
              createdAt: now,
            })
            .onConflictDoNothing()
            .run();
        }
      }
    };
    const revision = buildTaskRevision(
      caller,
      task,
      { title: input.title, description: input.description, acceptanceCriteria: input.acceptanceCriteria, priority: input.priority },
      null,
      now,
    );
    const reopening = ["done", "in_review", "failed"].includes(prevStatus) && ["proposed", "todo", "in_progress"].includes(nextStatus);
    const reopenRoundPatch = (() => {
      if (!reopening) return {};
      const { rounds: existingRounds } = ensureCurrentRound(task, task.rounds ?? []);
      const nextRoundNum = (task.currentRound ?? 1) + 1;
      const nextRound: TaskExecutionRound = {
        round: nextRoundNum,
        kind: prevStatus === "done" ? "rework" : "resume",
        startedAt: now.toISOString(),
        submittedAt: null,
        finishedAt: null,
        agentId: nextAssignee,
        agentName: nextAssignee ? (agentRow(nextAssignee)?.name ?? null) : null,
        branch: task.branch,
        commits: [],
        filesChanged: [],
        testResult: null,
        resultSummary: null,
        reviewDecision: null,
        reviewComment: null,
        tokensUsed: 0,
        cliSessionId: task.cliSessionId ?? null,
        fallbackReason: null,
      };
      return {
        currentRound: nextRoundNum,
        rounds: [...existingRounds, nextRound],
        ...(prevStatus === "done" ? { reworkCount: (task.reworkCount ?? 0) + 1 } : {}),
      };
    })();
    const changes = {
        ...reopenRoundPatch,
        ...(input.assignedUserId !== undefined ? { assignedUserId: input.assignedUserId } : {}),
        ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
        ...(input.repository !== undefined || inProject !== task.projectId ? { repository: taskRepository(spaceId, inProject, input.repository) } : {}),
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.acceptanceCriteria !== undefined ? { acceptanceCriteria: input.acceptanceCriteria } : {}),
        ...(revision ? { revisions: [...(task.revisions ?? []), revision] } : {}),
        ...(shared ? { assigneeAgentIds: shared.given, invitedAgentIds: shared.invited } : {}),
        ...(input.reviewerAgentId !== undefined ? { reviewerAgentId: input.reviewerAgentId } : {}),
        ...(input.priority !== undefined ? { priority: input.priority } : {}),
        ...(input.deadline !== undefined ? { deadline: input.deadline ? new Date(input.deadline) : null } : {}),
        ...(input.maxAttempts !== undefined ? { maxAttempts: input.maxAttempts } : {}),
        ...(newBudget ? { tokenBudget: input.tokenBudget, tokenBudgetBy: setBy(caller, now) } : {}),
        ...(input.dependsOn !== undefined ? { dependsOn: [...new Set(input.dependsOn)] } : {}),
        ...(input.relatedPageIds !== undefined ? { relatedPageIds: [...new Set(input.relatedPageIds)] } : {}),
        ...(input.fileIds !== undefined ? { fileIds: input.fileIds } : {}),
        ...(input.requiredCapabilities !== undefined ? { requiredCapabilities: [...new Set(input.requiredCapabilities)] } : {}),
        ...(input.skipReview !== undefined ? { skipReview: input.skipReview } : {}),
        ...(input.model !== undefined ? { model: input.model } : {}),
        ...(input.effort !== undefined ? { effort: input.effort } : {}),
    };
    // Begun, and given to one other agent: it goes there with all that was done (a queue of several takes it with that, too).
    const next = given?.length === 1 ? agentRow(given[0]!) : undefined;
    const goesOn = moved && !input.status && begun(task) && !["proposed", "in_review", "done", "cancelled"].includes(task.status);
    const tuneChanged =
      (input.model !== undefined && input.model !== task.model) || (input.effort !== undefined && input.effort !== task.effort);
    const retune =
      !!prevAssignee &&
      tuneChanged &&
      !moved &&
      !input.status &&
      begun(task) &&
      ["claimed", "in_progress"].includes(task.status);
    // In the queue with nobody on it, there is nobody to hand it on from: the next one takes it from there.
    if (goesOn && next && !(task.status === "todo" && !prevAssignee)) {
      if (task.pendingHandoffToAgentId !== next.id) {
        assertCanTake(next, input.model);
        tellInvited(caller, task, shared!.invited.filter((id) => !task.invitedAgentIds.includes(id)), now);
        const handed = handOn(caller, task, next, { why: "reassigned", set: { ...changes, attemptCount: resetAttempts } }, now);
        syncDependencyRelations();
        tellBudget();
        return handed;
      }
      const sameWait = toTaskInfo(db.update(agentTasks).set({ ...changes, updatedAt: now, version: task.version + 1 }).where(eq(agentTasks.id, task.id)).returning().get());
      syncDependencyRelations();
      tellBudget();
      // Said once more: it waits for that one already.
      return sameWait;
    }
    // Same agent, new model or thinking effort: stop the current run and start again with the new settings.
    // One that could not start again now (away, paused, its plan nearly used up) finishes its run; the next start uses them.
    const current = retune ? agentRow(prevAssignee) : undefined;
    const restarts =
      !!current && scopeOf(current.identityId) !== "conversation" && !current.paused && current.status !== "offline" &&
      !quotaOut(quotaOf(current)) && !quotaLow(quotaOf(current), now) && !thresholdOf(current, now).blocked;
    if (current && restarts) {
      assertCanTake(current, input.model);
      const handed = handOn(caller, task, current, { why: "reassigned", set: { ...changes, attemptCount: resetAttempts } }, now);
      syncDependencyRelations();
      tellBudget();
      return handed;
    }
    let updated = db
      .update(agentTasks)
      .set({
        ...changes,
        status: nextStatus,
        assigneeAgentId: nextAssignee,
        ...(shared || !["paused", "handoff_pending"].includes(nextStatus) ? { pendingHandoffToAgentId: shared || input.status ? null : task.pendingHandoffToAgentId } : {}),
        ...(nextStatus !== "paused" ? { paused: null } : {}),
        ...(begun(task) && (goesOn || (nextStatus === "todo" && ["claimed", "in_progress", "blocked", "failed", "handoff_pending", "paused"].includes(prevStatus)))
          ? { handoff: packOf(task, { why: "reassigned", to: next ?? null }, now) }
          : {}),
        ...(back && task.handoff ? { handoff: { ...task.handoff, toAgentId: prevAssignee, toName: agentRow(prevAssignee)?.name ?? null, acceptedAt: now.toISOString() } } : {}),
        ...(input.blockedReason !== undefined ? { blockedReason: input.blockedReason } : {}),
        ...(nextStatus === "done" || nextStatus === "cancelled" ? { finishedAt: task.finishedAt ?? now } : {}),
        // Opened again: no longer finished.
        ...(["proposed", "todo", "claimed", "in_progress", "in_review"].includes(nextStatus) ? { finishedAt: null } : {}),
        ...(task.activity?.unresponsive && !["claimed", "in_progress"].includes(nextStatus) ? { activity: { ...task.activity, unresponsive: null } } : {}),
        ...(nextStatus !== "blocked" && input.blockedReason === undefined ? { blockedReason: null } : {}),
        ...(nextStatus !== "blocked" || nextAssignee !== prevAssignee ? { waitsFor: null, resumesAt: null } : {}),
        attemptCount: resetAttempts,
        updatedAt: now,
        version: task.version + 1,
      })
      .where(eq(agentTasks.id, task.id))
      .returning()
      .get();

    const holder = back ? agentRow(prevAssignee) : undefined;
    if (holder && quotaOut(quotaOf(holder))) return setBlocked(updated, { reason: `Quota exhausted: ${holder.name}`, waitsFor: "quota", resumesAt: quotaOf(holder)!.resetsAt }, now);

    if (prevAssignee && (prevAssignee !== updated.assigneeAgentId || ["done", "cancelled", "todo", "blocked"].includes(updated.status))) {
      release(prevAssignee, task.id, now);
    }
    if (updated.status === "cancelled" && prevStatus !== "cancelled") {
      finalizeRunningTools(task.id, "task_cancelled", now);
      updated = db.select().from(agentTasks).where(eq(agentTasks.id, task.id)).get()!;
    }

    const eventType: AgentEventType =
      prevStatus === "proposed" && updated.status === "todo" ? "task_approved" : "task_status_changed";
    const textChanged =
      (input.title !== undefined && input.title !== task.title) ||
      (input.description !== undefined && input.description !== task.description) ||
      (input.acceptanceCriteria !== undefined && input.acceptanceCriteria !== task.acceptanceCriteria);
    logEvent(spaceId, eventType, {
      agentId: caller.type === "agent" ? caller.agentId : null,
      actorUserId: caller.type === "human" ? caller.userId : null,
      taskId: task.id,
      payload: {
        previousStatus: prevStatus,
        newStatus: updated.status,
        ...(task.assignedUserId !== updated.assignedUserId ? {
          assignedUserId: updated.assignedUserId,
          assignedName: updated.assignedUserId ? userNameOf(updated.assignedUserId) : null,
        } : {}),
        assigneeAgentId: updated.assigneeAgentId,
        ...(updated.model !== task.model || updated.effort !== task.effort
          ? { before: { model: task.model, effort: task.effort }, after: { model: updated.model, effort: updated.effort } }
          : {}),
        ...(textChanged ? (caller.type === "human" && !caller.tokenId ? { textEditedBySession: true } : { textEditedByNonSession: true }) : {}),
      },
      now,
    });

    syncDependencyRelations();
    tellBudget();
    // Auto-extend rolling token budget when a person reopens a task or expands its scope without setting an explicit cap.
    if (caller.type === "human" && input.tokenBudget === undefined) {
      const reopened = ["done", "in_review", "blocked", "paused", "failed"].includes(prevStatus) && ["todo", "in_progress"].includes(updated.status);
      const scopeExpanded =
        (input.description !== undefined && input.description !== task.description) ||
        (input.acceptanceCriteria !== undefined && input.acceptanceCriteria !== task.acceptanceCriteria);
      if (reopened || scopeExpanded) {
        updated = extendTaskBudgetForFollowUp(
          updated,
          { userId: caller.userId },
          reopened ? "task_reopened" : "task_scope_updated",
          now,
          { emit: false },
        );
      }
    }
    // Enough again: what was asked about it is settled, and the task goes on.
    if (newBudget && (input.tokenBudget === null || input.tokenBudget! > task.tokensUsed)) {
      const asked = db.select().from(agentMessages).where(and(eq(agentMessages.taskId, task.id), eq(agentMessages.kind, "question"), isNull(agentMessages.answeredAt))).all().filter((q) => q.question?.budget);
      for (const q of asked) db.update(agentMessages).set({ answeredAt: now }).where(eq(agentMessages.id, q.id)).run();
      if (asked.length && updated.status === "blocked" && updated.waitsFor === "answer") {
        letGoOn(updated, "", now);
        updated = db.select().from(agentTasks).where(eq(agentTasks.id, task.id)).get()!;
      }
    }

    if (shared) tellInvited(caller, updated, shared.invited.filter((id) => !task.invitedAgentIds.includes(id)), now);
    const info = toTaskInfo(updated);
    const summary = `Task "${updated.title}" updated (${updated.status})`;
    const added = nextList.filter((id) => !task.assigneeAgentIds.includes(id) && id !== prevAssignee);
    if (added.length) pushAssigned(info, added, summary);
    if (holder) pushAssigned(info, [holder.id], summary);
    if (updated.status === "cancelled" && prevStatus !== "cancelled") {
      const actorName = caller.type === "human" ? caller.userName : caller.name;
      const locale = (db.select({ locale: users.locale }).from(users).where(eq(users.id, updated.ownerUserId)).get()?.locale ?? "zh") as Locale;
      const notifyAgents = [...new Set([prevAssignee, updated.assigneeAgentId, updated.reviewerAgentId, updated.createdByType === "agent" ? updated.createdById : null].filter((id): id is string => Boolean(id) && (caller.type !== "agent" || id !== caller.agentId)))];
      const cancelMsg = insertSystemMessage(spaceId, {
        taskId: updated.id,
        mentions: notifyAgents,
        body: tIn(locale, "agents.task.cancelledNote", { title: updated.title, by: actorName }),
        now,
      });
      emitPush({
        seq: cancelMsg.seq,
        type: "task_updated",
        spaceId,
        taskId: updated.id,
        targetAgentId: null,
        summary: cancelMsg.body.slice(0, 140),
        task: info,
        message: cancelMsg,
      });
      writeChatTaskReceipt(updated, {
        now,
        actorAgentId: caller.type === "agent" ? caller.agentId : null,
        cancelledByName: actorName,
      });
    } else {
      const broadcastUpdate = prevAssignee !== updated.assigneeAgentId;
      emitPush({ type: "task_updated", spaceId, taskId: updated.id, targetAgentId: broadcastUpdate ? null : updated.assigneeAgentId, summary, task: info });
      if (updated.status !== prevStatus && (updated.status === "done" || updated.status === "in_review" || updated.status === "blocked")) {
        writeChatTaskReceipt(updated, { now });
      }
    }
    return getTask(spaceId, task.id, caller);
  }

  // --- Messaging & Discussion ---

  /** `threadPrefix`: in a thread of its own kind; `threadId`: in that one. */
  /** The project an agent talks to others about when it doesn't say: that of the work it is on, else the only one they are all on. */
  function projectOfTalk(sender: AgentRow, others: string[]): string | null {
    const running = runningOf(identityOf(sender.identityId)!);
    const chatIds = running.filter(isChatWork).map((id) => id.slice(CHAT_WORK.length));
    const work = [
      ...db.select({ projectId: agentTasks.projectId }).from(agentTasks).where(and(eq(agentTasks.spaceId, sender.spaceId), inArray(agentTasks.id, running))).all(),
      ...db.select({ projectId: agentChats.projectId }).from(agentChats).where(and(eq(agentChats.spaceId, sender.spaceId), inArray(agentChats.id, chatIds))).all(),
    ];
    const doing = new Set(work.map((w) => w.projectId));
    if (doing.size) return doing.size === 1 ? [...doing][0]! : null;
    const all = [...new Set([sender.id, ...others])];
    if (all.length < 2) return null;
    const on = db.select().from(agentProjectMembers).where(and(inArray(agentProjectMembers.agentId, all), isNull(agentProjectMembers.removedAt))).all();
    const shared = [...new Set(on.map((m) => m.projectId))].filter((p) => on.filter((m) => m.projectId === p).length === all.length);
    return shared.length === 1 ? shared[0]! : null;
  }

  function sendMessage(caller: AgentCaller, spaceId: string, input: MessageSendInput, now = new Date(), { threadPrefix = "", threadId: inThread, interrupt = false, interruptAfterSeq = null }: { threadPrefix?: string; threadId?: string; interrupt?: boolean; interruptAfterSeq?: number | null } = {}): AgentMessageInfo {
    if (input.kind === "answer" && !input.replyToId) throw new HttpError(400, "reply_required", "An answer names the question it answers with reply_to_id.");
    const sender = caller.type === "agent" ? guardAgentAction(caller.agentId, { now }) : null;
    const parsedChoices = sender ? readAgentChoices(input.body) : null;
    const choices = normalizeChoices(input.questions) ?? parsedChoices?.questions ?? null;
    const body = parsedChoices ? parsedChoices.text || parsedChoices.questions.map((question) => question.question).join("\n") : input.body;
    if (parsedChoices) input = { ...input, body, ...(parsedChoices.defaultAction && !input.defaultAction ? { defaultAction: parsedChoices.defaultAction } : {}), ...(parsedChoices.recommended && !input.recommended ? { recommended: parsedChoices.recommended } : {}) };
    if (caller.type === "human" && !input.projectId && !input.taskId && !inThread && !atLeast(WORKSPACE_ROLE_TO_PAGE_ROLE[caller.spaceRole], "commenter")) {
      throw new HttpError(403, "forbidden", "Commenter access required to send messages.");
    }

    return withIdempotency(spaceId, caller, "message_send", input.idempotencyKey, () => {
      let taskRow: typeof agentTasks.$inferSelect | undefined;
      if (input.projectId) projectRow(spaceId, input.projectId);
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
      const about = effectiveTaskId ? taskFor(caller, spaceId, effectiveTaskId, "message_send") : undefined;
      if (caller.type === "human" && !atLeast(WORKSPACE_ROLE_TO_PAGE_ROLE[caller.spaceRole], "commenter") &&
          !inThread && !(about ? about.projectId : parentMsg ? parentMsg.projectId : input.projectId)) throw notYours("Project membership required.");
      // In a conversation of two, a name is only talked about.
      const talk = (inThread ?? parentMsg?.threadId ?? "").startsWith("chat");
      if (talk) {
        if (effectiveTaskId) throw notYours("A conversation cannot be moved into a task thread.");
        const thread = parentMsg?.threadId ?? inThread!;
        const chat = db.select().from(agentChats).where(and(eq(agentChats.spaceId, spaceId),
          eq(agentChats.id, thread.slice("chat:".length)), eq(agentChats.ownerUserId, caller.userId))).get();
        const ownerArchived = chat
          ? !!db
              .select({ chatId: agentChatArchives.chatId })
              .from(agentChatArchives)
              .where(and(eq(agentChatArchives.userId, chat.ownerUserId), eq(agentChatArchives.chatId, chat.id)))
              .get()
          : false;
        const answeringPrevious =
          caller.type === "agent" &&
          !!chat &&
          unanswered(
            db
              .select()
              .from(agentMessages)
              .where(eq(agentMessages.threadId, thread))
              .orderBy(desc(agentMessages.seq))
              .limit(50)
              .all(),
          ).some((m) => m.toAgentId === caller.agentId || (!m.toAgentId && m.mentions.includes(caller.agentId)));
        if (!thread.startsWith("chat:") || !chat || ownerArchived || (caller.type === "agent" && caller.agentId !== chat.agentId && !answeringPrevious)) {
          throw new HttpError(404, "not_found", "There is no such conversation.");
        }
      }
      const mentions = parseMentionsFromBody(spaceId, talk ? "" : body, [
        ...input.mentions,
        ...(input.toAgentId ? [input.toAgentId] : []),
      ]);
      for (const m of mentions) {
        validateAgentInSpace(spaceId, m, "Mentioned agent");
        requireReachable(caller, spaceId, m, "message_send");
      }
      // Whether it answers a question: from anyone but whoever asked; among agents, whoever is asked or decides there.
      const answers =
        parentMsg?.kind === "question" &&
        // That it was got, or is looked into, isn't an answer.
        input.kind !== "status_update" &&
        !parentMsg.answeredAt &&
        !(sender && parentMsg.question?.budget) &&
        (!sender || (parentMsg.fromAgentId !== sender.id && (parentMsg.toAgentId === sender.id || (!!parentMsg.fromAgentId && ownerOf(parentMsg.fromAgentId) === sender.ownerUserId))));
      const asks = input.kind === "question" && !!sender;
      // Talking of a task, the task says which project it is; otherwise inherit the conversation agent's project.
      const projectId = effectiveTaskId ? null : (parentMsg?.projectId ?? input.projectId ?? sender?.projectId ?? (sender && !parentMsg && !talk ? projectOfTalk(sender, mentions) : null));
      if (projectId) projectRow(spaceId, projectId);
      const threadId = parentMsg ? parentMsg.threadId : effectiveTaskId ? `task:${effectiveTaskId}` : (inThread ?? threadPrefix + id);

      // Only what agents say to each other is talk. What people add, or whoever gave the task or decides on it without working on
      // it (it passes on what the person wants, also when another made the card), the word that it was got,
      // progress and system messages get the work done, as do questions and their answers, which are counted apart.
      const giver = about?.createdByType === "agent" ? about.createdById : "";
      const givers = about
        ? [
            giver,
            ...db.select().from(agents).where(eq(agents.spaceId, spaceId)).all()
              .filter((a) => a.id !== about.assigneeAgentId && !about.assigneeAgentIds.includes(a.id) && decidesOn(a, about))
              .map((a) => a.id),
          ]
        : [];
      const adds = (m: { fromAgentId: string | null; replyToId: string | null }) => !!m.fromAgentId && givers.includes(m.fromAgentId) && !m.replyToId;
      const talks =
        !!sender &&
        !asks &&
        !answers &&
        ["message", "mention"].includes(input.kind) &&
        !adds({ fromAgentId: sender.id, replyToId: input.replyToId ?? null }) &&
        (!parentMsg || (parentMsg.fromType === "agent" && !adds(parentMsg)));
      // Since a person said something, there or anywhere else about the task: that lets them go on.
      const since = (column: "thread_id" | "task_id", value: string, what: "talk" | "questions" = "talk") =>
        (
          db.$client
            .prepare(
              `SELECT COUNT(*) AS c FROM agent_messages m LEFT JOIN agent_messages p ON p.id = m.reply_to_id
               WHERE m.space_id = @spaceId AND m.${column} = @value AND m.from_type = 'agent' AND ${
                 what === "questions"
                   ? "m.kind = 'question'"
                   : `m.kind IN ('message', 'mention') AND NOT (m.reply_to_id IS NULL AND m.from_agent_id IN (SELECT value FROM json_each(@givers)))
                      AND (p.id IS NULL OR (p.from_type = 'agent' AND NOT (p.reply_to_id IS NULL AND p.from_agent_id IN (SELECT value FROM json_each(@givers)))))`
               }
               AND m.seq > COALESCE((SELECT MAX(seq) FROM agent_messages WHERE space_id = @spaceId AND (${column} = @value OR task_id = @taskId) AND from_type = 'human'), 0)`,
            )
            .get({ spaceId, value, givers: JSON.stringify(givers), taskId: effectiveTaskId ?? "" }) as { c: number }
        ).c;
      const talked = since("thread_id", threadId);

      const stopAt = (scope: "talk" | "questions" | "task_messages", used: number, max: number, code: string) => {
        if (used < max) return;
        logEvent(spaceId, "round_limit_exceeded", { agentId: sender!.id, taskId: effectiveTaskId, payload: { scope, threadId, used, max }, now });
        const locale = localeOf(about?.ownerUserId || sender!.ownerUserId) as Locale;
        tripRounds(spaceId, effectiveTaskId, threadId, tIn(locale, scope === "questions" ? "agents.rounds.questions" : "agents.rounds.talk", { used: String(used), max: String(max) }), now);
        throw new HttpError(
          429,
          code,
          `${scope === "questions" ? "Questions asked here" : "Rounds of talk between agents"} since a person last said something: ${used} of ${max}. Only this talk stops, the task goes on: work on without it. Lifted by itself once a person says something there.`,
        );
      };
      if (asks) stopAt("questions", since("thread_id", threadId, "questions"), AGENT_LIMITS.questionRounds, "question_limit_exceeded");
      if (talks) {
        stopAt("talk", talked, AGENT_LIMITS.threadRounds, "round_limit_exceeded");
        if (effectiveTaskId) stopAt("task_messages", since("task_id", effectiveTaskId), AGENT_LIMITS.taskMessages, "task_message_limit_exceeded");
      }

      // What was asked about the task, answered by what a person says there.
      const settled = answers
        ? [parentMsg!]
        : effectiveTaskId && caller.type === "human"
          ? db
              .select()
              .from(agentMessages)
              .where(and(eq(agentMessages.taskId, effectiveTaskId), eq(agentMessages.kind, "question"), isNull(agentMessages.answeredAt)))
              .orderBy(asc(agentMessages.seq))
              .all()
              // Talk that was stopped goes on whoever of them it is said to.
              .filter((q) => !input.toAgentId || q.fromType === "system" || q.fromAgentId === input.toAgentId)
          : [];
      const answered = settled.find((q) => q.fromAgentId);
      // Asked of whoever can answer now.
      const tried: string[] = [];
      let askedAgentId = asks ? (input.toAgentId ?? mentions.find((m) => m !== sender!.id) ?? null) : null;
      if (asks && (!askedAgentId || !isPresent(agentRow(askedAgentId)))) {
        if (askedAgentId) tried.push(askedAgentId);
        askedAgentId = whoAnswers(sender!, about, projectId, tried);
      }
      const toAgentId = asks ? askedAgentId : (input.toAgentId ?? answered?.fromAgentId ?? null);
      const effectiveKind =
        answered ? "answer" : input.kind === "answer" ? "message" : input.kind === "message" && mentions.length > 0 && !input.toAgentId ? "mention" : input.kind;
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
          projectId,
          threadId,
          fromType: caller.type,
          fromAgentId: caller.type === "agent" ? caller.agentId : null,
          fromUserId: caller.type === "human" ? caller.userId : null,
          toAgentId,
          kind: effectiveKind,
          body,
          fileIds: input.fileIds ?? [],
          attachmentUrl: input.attachmentUrl ?? null,
          replyToId: input.replyToId ?? answered?.id ?? null,
          mentions,
          round: talked + (talks ? 1 : 0),
          interrupt,
          interruptAfterSeq: interrupt ? interruptAfterSeq : null,
          ...(asks
            ? {
                question: {
                  options: input.options?.length ? input.options : choiceOptionLabels(choices ?? []),
                  recommended: input.recommended ?? choices?.[0]?.options.find((option) => option.recommended)?.label ?? null,
                  defaultAction: input.defaultAction ?? parsedChoices?.defaultAction ?? null,
                  deadlineAt: now.getTime() + (input.timeoutSec ?? AGENT_LIMITS.questionSec) * 1000,
                  askedAgentId,
                  tried,
                  ...(tried.length ? { escalatedAt: now.getTime() } : {}),
                  ...(choices?.length ? { choices } : {}),
                },
              }
            : choices?.length
              ? {
                  question: {
                    options: [],
                    recommended: null,
                    defaultAction: null,
                    deadlineAt: 0,
                    askedAgentId: null,
                    tried: [],
                    choices,
                  },
                }
              : {}),
          readBy: [readerKey],
          createdAt: now,
        })
        .returning()
        .get();

      if (caller.type === "agent" && threadId.startsWith(`${CHAT_THREAD}:`) && effectiveKind !== "status_update") {
        const chatId = threadId.slice(`${CHAT_THREAD}:`.length);
        app.agentChats?.keepLiveActivityOnReply(chatId, row.id, now);
        app.agentChats?.clearUnresponsive(chatId);
        app.agentChats?.handOffIdleOpenMessages(chatId, true);
        // Tasks this conversation created still get a card on the reply, even if the agent pasted a bad link.
        const made = db
          .select({ id: agentTasks.id, skipReview: agentTasks.skipReview })
          .from(agentTasks)
          .where(and(eq(agentTasks.sourceChatId, chatId), eq(agentTasks.spaceId, spaceId)))
          .all();
        for (const task of made) {
          const linked = db
            .select({ taskId: agentTaskChats.taskId })
            .from(agentTaskChats)
            .where(and(eq(agentTaskChats.taskId, task.id), eq(agentTaskChats.chatId, chatId)))
            .get();
          if (linked) continue;
          db.insert(agentTaskChats).values({ taskId: task.id, chatId, messageId: row.id, reviewing: !task.skipReview }).onConflictDoNothing().run();
        }
      }
      logEvent(spaceId, "message_sent", {
        agentId: caller.type === "agent" ? caller.agentId : null,
        actorUserId: caller.type === "human" ? caller.userId : null,
        taskId: effectiveTaskId,
        payload: {
          messageId: row.id,
          threadId,
          kind: row.kind,
          toAgentId: row.toAgentId,
          mentions,
          round: row.round,
          ...(projectId && !talk ? { projectId } : {}),
          ...(caller.type === "human" && caller.tokenId ? { viaToken: true } : {}),
        },
        now,
      });
      if (asks) {
        logEvent(spaceId, "question_asked", {
          agentId: sender!.id,
          taskId: effectiveTaskId,
          payload: { messageId: row.id, to: askedAgentId ? agentRow(askedAgentId)!.name : null, deadline: iso(row.question!.deadlineAt), defaultAction: row.question!.defaultAction },
          now,
        });
      }
      for (const q of settled) settleQuestion(q, row, now);
      // When a person posts a follow-up requirement or steering message on an active task, ensure a fresh token safety slice.
      if (caller.type === "human" && effectiveTaskId && !settled.some((q) => Boolean(q.question?.budget))) {
        const latestTask = db.select().from(agentTasks).where(and(eq(agentTasks.id, effectiveTaskId), eq(agentTasks.spaceId, spaceId))).get();
        if (latestTask && !["done", "cancelled"].includes(latestTask.status)) {
          extendTaskBudgetForFollowUp(latestTask, { userId: caller.userId }, "human_message", now);
          if (latestTask.status === "blocked" && (!row.toAgentId || row.toAgentId === latestTask.assigneeAgentId)) {
            letGoOn(latestTask, `Unblocked by ${caller.userName}: ${body.slice(0, 300)}`, now);
          }
        }
      }

      if (input.syncToPage && taskRow && taskRow.relatedPageIds.length > 0) {
        const sender = caller.type === "agent" ? caller.name : caller.userName;
        const ownerId =
          caller.type === "agent"
            ? (db.select({ ownerUserId: agents.ownerUserId }).from(agents).where(eq(agents.id, caller.agentId)).get()?.ownerUserId ??
              caller.userId)
            : caller.userId;
        postMilestoneToPageComment(spaceId, taskRow.relatedPageIds[0]!, ownerId, caller.type === "agent" ? caller.agentId : null, `[${sender} on "${taskRow.title}"]`, body);
      }

      // Asked in a comment of a page: answered there as well.
      if (caller.type === "agent" && parentMsg?.commentThreadId && parentMsg.pageId) {
        const thread = db.select({ pageId: commentThreads.pageId }).from(commentThreads).where(eq(commentThreads.id, parentMsg.commentThreadId)).get();
        if (thread && atLeast(getPageRole(db, caller.userId, thread.pageId), "commenter")) {
          db.insert(comments)
            .values({ id: randomUUID(), threadId: parentMsg.commentThreadId, authorId: caller.userId, ...signedBy(caller.agentId), body: `[${caller.name}] ${body}`.slice(0, 9500) })
            .run();
        }
      }

      if (asks && !askedAgentId) notifyQuestion(row);
      const info = toMessageInfo(row);
      if (mentions.length > 1 && !row.toAgentId) {
        emitPush({
          seq: info.seq,
          type: "message_received",
          spaceId,
          taskId: effectiveTaskId,
          targetAgentId: null,
          summary: `${info.senderName}: ${(info.body || info.files.map((f) => f.name).join(", ")).slice(0, 120)}`,
          message: info,
        });
      } else {
        emitPush({
          seq: info.seq,
          type: "message_received",
          spaceId,
          taskId: effectiveTaskId,
          targetAgentId: row.toAgentId ?? (mentions.length === 1 ? mentions[0]! : null),
          summary: `${info.senderName}: ${(info.body || info.files.map((f) => f.name).join(", ")).slice(0, 120)}`,
          message: info,
        });
      }
      return info;
    });
  }

  const viewerOf = (caller: AgentCaller, all?: boolean): AgentViewer => ({ userId: caller.userId, ...(caller.type === "agent" ? { agentId: caller.agentId } : {}), all });

  /** Whether a task is about someone, looked up once for all the tasks of a list. */
  function concernedIn(spaceId: string) {
    const known = new Map<string, Set<string>>();
    return (userId: string, taskId: string) => {
      let people = known.get(taskId);
      if (!people) {
        const task = db.select().from(agentTasks).where(and(eq(agentTasks.id, taskId), eq(agentTasks.spaceId, spaceId))).get();
        known.set(taskId, (people = task ? peopleOf(task) : new Set()));
      }
      return people.has(userId);
    };
  }

  /** An agent reads what its person has to do with; what others' agents do and say, only people look at. */
  function requireOwnView(caller: AgentCaller, spaceId: string, opts: { taskId?: string; agentId?: string; all?: boolean }, action: string) {
    if (caller.type === "human" && (opts.all || !caller.tokenId)) return;
    if (opts.all) throw refused(spaceId, caller, action, notYours("What other people's agents do and say is for people to look at, in Nootion."));
    if (opts.taskId) taskFor(caller, spaceId, opts.taskId, action);
    if (opts.agentId && ownerOf(opts.agentId) !== caller.userId) {
      throw refused(spaceId, caller, action, notYours("This is someone else's agent."), agentRow(opts.agentId) ? { agentId: opts.agentId } : {});
    }
  }

  function getInbox(
    caller: AgentCaller,
    spaceId: string,
    opts: { since?: string; limit?: number; markRead?: boolean; all?: boolean; recoverChats?: boolean } = {},
  ): { messages: AgentMessageInfo[]; recoveredIds?: string[]; nextCursor: string | null } {
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
    const readerKey = caller.type === "agent" ? caller.agentId : `human:${caller.userId}`;
    const cursorSeq = parseCursorSeq(opts.since);
    if (caller.type === "agent") {
      const owned = db
        .select({ id: agentChats.id })
        .from(agentChats)
        .where(and(eq(agentChats.spaceId, spaceId), eq(agentChats.ownerUserId, caller.userId)))
        .all();
      for (const chat of owned) app.agentChats?.handOffIdleOpenMessages(chat.id);
    }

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

    const viewer = viewerOf(caller, opts.all);
    const isConcerned = concernedIn(spaceId);
    const callerAgent = caller.type === "agent" ? agentRow(caller.agentId) : undefined;
    const joinedAt = callerAgent && !opts.since ? callerAgent.createdAt : undefined;
    // Tasks this agent participates in (assignee or reviewer), so task-thread messages only route to involved agents.
    const myTaskIds =
      caller.type === "agent"
        ? new Set(
            db
              .select({
                id: agentTasks.id,
                assigneeAgentId: agentTasks.assigneeAgentId,
                assigneeAgentIds: agentTasks.assigneeAgentIds,
                reviewerAgentId: agentTasks.reviewerAgentId,
              })
              .from(agentTasks)
              .where(eq(agentTasks.spaceId, spaceId))
              .all()
              .filter(
                (t) =>
                  t.assigneeAgentId === caller.agentId ||
                  t.assigneeAgentIds.includes(caller.agentId) ||
                  t.reviewerAgentId === caller.agentId,
              )
              .map((t) => t.id),
          )
        : null;
    const relevant = rows
      .filter((r) => {
        if (/^chat(?:-old)?:/.test(r.threadId)) {
          const chat = db.select({ owner: agentChats.ownerUserId }).from(agentChats)
            .where(eq(agentChats.id, r.threadId.split(":")[1]!)).get();
          if (chat?.owner !== caller.userId) return false;
          // A switch waits for the current reply: keep the new agent's messages unread until then.
          if (caller.type === "agent" && r.threadId.startsWith("chat:") && r.toAgentId === caller.agentId) {
            const recent = db
              .select()
              .from(agentMessages)
              .where(eq(agentMessages.threadId, r.threadId))
              .orderBy(desc(agentMessages.seq))
              .limit(50)
              .all();
            const answering = chatTurnOf(recent).now?.toAgentId;
            if (answering && answering !== caller.agentId) return false;
          }
        }
        if (!viewer.all && !messageFor(viewer, r, isConcerned)) return false;
        if (caller.type === "agent") {
          if (r.fromAgentId === caller.agentId) return false;
          const directlyNamed = r.toAgentId === caller.agentId || r.mentions.includes(caller.agentId);
          // What was said to everyone before it was there is no news to it.
          if (joinedAt && r.createdAt < joinedAt && !directlyNamed) return false;
          const onMyTask = r.toAgentId === null && r.taskId !== null && (myTaskIds?.has(r.taskId) ?? false);
          const callerParent = parentOf(caller.agentId);
          const fromParent = !!callerParent && r.fromAgentId === callerParent && r.toAgentId === null;
          const humanBroadcast =
            r.fromType === "human" &&
            r.toAgentId === null &&
            r.mentions.length === 0 &&
            r.taskId === null &&
            (!r.projectId || !callerAgent?.projectId || r.projectId === callerAgent.projectId);
          if (!directlyNamed && !onMyTask && !fromParent && !humanBroadcast) return false;
          if (!opts.since && r.readBy.includes(readerKey)) return false;
          return true;
        }
        // What one sent oneself is no news, for a person as for an agent.
        if (r.fromUserId === caller.userId) return false;
        return !!opts.since || !r.readBy.includes(readerKey);
      })
      .slice(0, limit);

    if (opts.markRead !== false && relevant.length > 0) {
      for (const r of relevant) {
        if (r.readBy.includes(readerKey)) continue;
        markRead(r.id, readerKey, new Date());
        r.readBy = [...r.readBy, readerKey];
      }
    }

    const names = nameMaps(spaceId, viewer?.userId);
    const messages = relevant.map((r) => toMessageInfo(r, names));
    const recoveredIds: string[] = [];
    // A runner can exit between marking inbox items read and replying. Replay only
    // outstanding turns on its first poll, in order (including task wakeups).
    if (opts.recoverChats && caller.type === "agent" && !opts.since) {
      const threads = new Set(
        db
          .select({ id: agentChats.id })
          .from(agentChats)
          .leftJoin(agentChatArchives, and(eq(agentChatArchives.chatId, agentChats.id), eq(agentChatArchives.userId, caller.userId)))
          .where(and(eq(agentChats.spaceId, spaceId), eq(agentChats.ownerUserId, caller.userId), isNull(agentChatArchives.chatId)))
          .all()
          .map((c) => CHAT_WORK + c.id),
      );
      const grouped = new Map<string, typeof rows>();
      for (const row of rows) {
        if (!threads.has(row.threadId)) continue;
        const group = grouped.get(row.threadId) ?? [];
        group.push(row);
        grouped.set(row.threadId, group);
      }
      const seen = new Set(messages.map((m) => m.id));
      for (const group of grouped.values()) {
        const turn = chatTurnOf(group);
        if (turn.now?.toAgentId && turn.now.toAgentId !== caller.agentId) continue;
        for (const row of [...(turn.now ? [turn.now] : []), ...turn.queued]) {
          if (row.toAgentId !== caller.agentId || !row.readBy.includes(readerKey) || seen.has(row.id)) continue;
          recoveredIds.push(row.id);
          messages.push(toMessageInfo(row, names));
        }
      }
      messages.sort((a, b) => a.seq - b.seq);
    }
    const lastSeq = messages.length > 0 ? messages[messages.length - 1]!.seq : cursorSeq;
    return {
      messages,
      ...(recoveredIds.length ? { recoveredIds } : {}),
      nextCursor: lastSeq !== null && lastSeq !== undefined ? `seq:${lastSeq}` : null,
    };
  }

  /** A task, with those it is split into, and those they are. */
  function treeOf(spaceId: string, taskId: string): string[] {
    const parts = db.select({ id: agentTasks.id, parent: agentTasks.parentTaskId }).from(agentTasks).where(and(eq(agentTasks.spaceId, spaceId), isNotNull(agentTasks.parentTaskId))).all();
    const found = [taskId];
    // Grows while it is read; each one once.
    for (const id of found) found.push(...parts.filter((x) => x.parent === id && !found.includes(x.id)).map((x) => x.id));
    return found;
  }

  const shortHash = (value: unknown): string => createHash("sha256").update(typeof value === "string" ? value : JSON.stringify(value)).digest("hex").slice(0, 12);

  const parseSeqCursor = (since?: string): number | null => {
    if (!since) return null;
    const m = /^(?:seq:)?(\d+)$/.exec(since.trim());
    return m ? Number(m[1]) : null;
  };

  /** Identifies repetitive low-value thread noise (duplicate blocked/unblocked alerts, boilerplate acks). */
  const isThreadNoise = (m: { id?: string; kind: string; fromType: string; body: string }): boolean => {
    if (m.id?.startsWith(CHAT_WAKEUP_PREFIX)) return false;
    const body = m.body.trim();
    if (m.kind === "status_update" && /^已收到你的新要求|^Received your new/i.test(body)) return true;
    if (m.kind === "system" && /blocked(?:\s+by\b|\s*:)|unblocked|Quota exhausted|Signed out/i.test(body)) return true;
    return false;
  };

  /** Who a task answers to: only what they add to it changes what is asked. */
  const personOf = (task: TaskRow): string | null => task.ownerUserId || (task.createdByType === "human" ? task.createdById : null);

  /**
   * All that the person of a task added to its card, in one text. Nothing is cut inside a message: a requirement lost that way
   * is lost silently. Past `maxChars` the oldest are named instead, to be read with message_thread.
   */
  function buildEffectiveSpec(task: TaskRow, messages: (typeof agentMessages.$inferSelect)[], maxChars: number = CONTEXT_PACK_DEFAULTS.maxSpecChars): string {
    const owner = personOf(task);
    const said = messages.filter(
      (m) => m.taskId === task.id && m.fromType === "human" && m.fromUserId === owner && ["mention", "message", "answer"].includes(m.kind) && m.body.trim() && !m.body.startsWith("🤝"),
    );
    const kept: string[] = [];
    const left: number[] = [];
    const seen = new Set<string>();
    let length = 0;
    for (const m of [...said].reverse()) {
      const body = m.body.trim();
      if (seen.has(body)) continue;
      seen.add(body);
      if (left.length || (kept.length && length + body.length > maxChars)) left.unshift(m.seq);
      else {
        kept.unshift(`[#${m.seq}] ${body}`);
        length += body.length;
      }
    }
    return [...(left.length ? [`(Earlier ones not shown: ${left.map((n) => `#${n}`).join(", ")}. Read them with message_thread.)`] : []), ...kept].join("\n");
  }

  function getThread(
    spaceId: string,
    opts: {
      taskId?: string;
      threadId?: string;
      projectId?: string;
      /** Also what is said about the tasks; of a task, about its parts. */
      withTasks?: boolean;
      recentLimit?: number;
      /** Incremental cursor ("seq:42" or "42"): returns only messages with seq > cursor. */
      since?: string;
      /** Filter out repetitive system/ack noise (default false to preserve full UI view unless requested). */
      excludeNoise?: boolean;
      viewer?: AgentViewer;
    },
  ): {
    totalCount: number;
    maxRound: number;
    truncatedCount: number;
    noiseFiltered: number;
    nextCursor: string | null;
    summary: string;
    rollingSummary: string;
    effectiveSpec: string;
    messages: AgentMessageInfo[];
  } {
    const recentLimit = Math.min(Math.max(opts.recentLimit ?? 20, 1), 1000);
    const sinceSeq = parseSeqCursor(opts.since);
    const condition = opts.taskId
      ? and(eq(agentMessages.spaceId, spaceId), inArray(agentMessages.taskId, opts.withTasks ? treeOf(spaceId, opts.taskId) : [opts.taskId]))
      : opts.threadId
        ? and(eq(agentMessages.spaceId, spaceId), eq(agentMessages.threadId, opts.threadId))
        : and(
            eq(agentMessages.spaceId, spaceId),
            opts.withTasks ? undefined : isNull(agentMessages.taskId),
            inDiscussion(opts.projectId, opts.withTasks),
          );

    const { viewer } = opts;
    let ownChat = false;
    if (viewer && opts.threadId && /^chat(?:-old)?:/.test(opts.threadId)) {
      const chat = db.select().from(agentChats).where(and(eq(agentChats.spaceId, spaceId),
        eq(agentChats.id, opts.threadId.split(":")[1]!), eq(agentChats.ownerUserId, viewer.userId))).get();
      if (!chat) throw new HttpError(404, "not_found", "There is no such conversation.");
      ownChat = true;
    }
    // A task one may see is seen whole; of the talk beside the tasks, what is one's own.
    const isConcerned = concernedIn(spaceId);
    const all = db
      .select()
      .from(agentMessages)
      .where(condition)
      .orderBy(asc(agentMessages.seq))
      .all()
      .filter((m) => !viewer || viewer.all || ownChat || opts.taskId || !!m.projectId || messageFor(viewer, m, isConcerned));
    const names = nameMaps(spaceId, viewer?.userId);
    const maxRound = all.reduce((m, r) => Math.max(m, r.round), 0);
    const maxSeq = all.length ? all[all.length - 1]!.seq : null;
    const nextCursor = maxSeq !== null ? `seq:${maxSeq}` : null;

    const afterCursor = sinceSeq !== null ? all.filter((m) => m.seq > sinceSeq) : all;
    const filtered = opts.excludeNoise ? afterCursor.filter((m) => !isThreadNoise(m)) : afterCursor;
    const noiseFiltered = afterCursor.length - filtered.length;
    const truncatedCount = Math.max(0, filtered.length - recentLimit);
    const older = truncatedCount > 0 ? filtered.slice(0, truncatedCount) : [];
    const recent = (truncatedCount > 0 ? filtered.slice(truncatedCount) : filtered).map((r) => toMessageInfo(r, names));
    const specTask = opts.taskId && sinceSeq === null ? db.select().from(agentTasks).where(and(eq(agentTasks.id, opts.taskId), eq(agentTasks.spaceId, spaceId))).get() : undefined;
    // What the messages below say already isn't said twice.
    const effectiveSpec = specTask ? names.visibleText(buildEffectiveSpec(specTask, older)) : "";

    const summaryBits: string[] = [`Total messages: ${all.length} (max round: ${maxRound}).`];
    if (sinceSeq !== null) summaryBits.push(`Incremental since seq:${sinceSeq}: ${afterCursor.length} new message(s).`);
    if (noiseFiltered > 0) summaryBits.push(`${noiseFiltered} repetitive system/ack message(s) collapsed.`);
    if (older.length > 0) {
      const highlights = older
        .filter((m) => ["review_request", "review_result", "question", "mention"].includes(m.kind))
        .slice(-5)
        .map((m) => {
          const info = toMessageInfo(m, names);
          return `- [${info.kind}] ${info.senderName}: ${info.body.replace(/\s+/g, " ").slice(0, 140)}`;
        });
      summaryBits.push(`${older.length} earlier message(s) omitted to prevent context bloat; showing latest ${recent.length}.`);
      if (highlights.length) summaryBits.push(`Earlier key events:\n${highlights.join("\n")}`);
    }
    const summary = summaryBits.join("\n");
    const rollingSummary = [
      `Messages: ${all.length} total${noiseFiltered ? `, ${noiseFiltered} noise collapsed` : ""}${truncatedCount ? `, ${truncatedCount} older omitted` : ""}.`,
    ]
      .filter(Boolean)
      .join(" ");

    return {
      totalCount: all.length,
      maxRound,
      truncatedCount,
      noiseFiltered,
      nextCursor,
      summary,
      rollingSummary,
      effectiveSpec,
      messages: recent,
    };
  }

  /** What is said beside the plans and conversations, of a project or of all. */
  const inDiscussion = (projectId: string | undefined, withTasks: boolean | undefined) =>
    and(
      projectId
        ? or(
            eq(agentMessages.projectId, projectId),
            withTasks ? inArray(agentMessages.taskId, db.select({ id: agentTasks.id }).from(agentTasks).where(eq(agentTasks.projectId, projectId))) : undefined,
          )
        : undefined,
      // How a task was split is between the person and whoever splits it (agent-plans.ts).
      sql`${agentMessages.threadId} NOT LIKE ${`${PLAN_THREAD}%`}`,
      // Conversations have a page of their own (agent-chats.ts).
      sql`${agentMessages.threadId} NOT LIKE ${`${CHAT_THREAD}%`}`,
    );

  /** What agents say to each other, by thread, the latest first: its last word in full; getThread has the rest. */
  function listTalks(spaceId: string, opts: { projectId?: string; limit?: number; viewer?: AgentViewer } = {}): { threads: AgentTalkInfo[] } {
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
    const { viewer } = opts;
    const isConcerned = concernedIn(spaceId);
    const names = nameMaps(spaceId, viewer?.userId);
    const byThread = new Map<string, (typeof agentMessages.$inferSelect)[]>();
    const rows = db.select().from(agentMessages).where(and(eq(agentMessages.spaceId, spaceId), inDiscussion(opts.projectId, true), ne(agentMessages.fromType, "system"))).orderBy(asc(agentMessages.seq)).all();
    for (const m of rows) {
      if (viewer && !viewer.all && !messageFor(viewer, m, isConcerned)) continue;
      const said = byThread.get(m.threadId);
      if (said) said.push(m);
      else byThread.set(m.threadId, [m]);
    }
    const threads: AgentTalkInfo[] = [];
    for (const [threadId, said] of byThread) {
      // Submissions, verdicts and word of progress are told by the events.
      const last = said.filter(
        (m) => m.fromType === "agent" && ["message", "mention", "question", "answer"].includes(m.kind) && [m.toAgentId, ...m.mentions].some((id) => !!id && id !== m.fromAgentId),
      ).at(-1);
      if (!last) continue;
      const agentIds = [...new Set(said.flatMap((m) => [m.fromAgentId, m.toAgentId, ...m.mentions]).filter((id): id is string => !!id))];
      threads.push({ threadId, count: said.length, agentIds, last: toMessageInfo(last, names) });
    }
    return { threads: threads.sort((a, b) => b.last.seq - a.last.seq).slice(0, limit) };
  }

  /** What agents began to talk about with others while they answered, each between two places in the order of all messages; only about that very project. */
  function talksDuring(
    spaceId: string,
    projectId: string | null,
    turns: { key: string; agentId: string; from: number; to: number }[],
    viewer: AgentViewer,
  ): Record<string, AgentChatTalkInfo[]> {
    const talks: Record<string, AgentChatTalkInfo[]> = {};
    if (!turns.length) return talks;
    const begun = db
      .select()
      .from(agentMessages)
      .where(
        and(
          eq(agentMessages.spaceId, spaceId),
          projectId ? eq(agentMessages.projectId, projectId) : isNull(agentMessages.projectId),
          gt(agentMessages.seq, Math.min(...turns.map((turn) => turn.from))),
          inArray(agentMessages.fromAgentId, [...new Set(turns.map((turn) => turn.agentId))]),
          inArray(agentMessages.kind, ["message", "mention", "question"]),
          // Standalone threads have UUID roots. Include follow-up questions too.
          or(eq(agentMessages.threadId, agentMessages.id), and(eq(agentMessages.kind, "question"), sql`instr(${agentMessages.threadId}, ':') = 0`)),
        ),
      )
      .orderBy(asc(agentMessages.seq))
      .all()
      .flatMap((m) => {
        const turn = turns.find((x) => x.agentId === m.fromAgentId && m.seq > x.from && m.seq < x.to);
        return turn && [m.toAgentId, ...m.mentions].some((id) => !!id && id !== m.fromAgentId) ? [{ m, key: turn.key }] : [];
      });
    if (!begun.length) return talks;
    const names = nameMaps(spaceId, viewer?.userId);
    const isConcerned = concernedIn(spaceId);
    const starts = new Map(begun.map(({ m, key }) => [m.id, key]));
    const current = new Map<string, { key: string; card: AgentChatTalkInfo }>();
    const byMessage = new Map<string, AgentChatTalkInfo>();
    const said = db
      .select()
      .from(agentMessages)
      .where(and(eq(agentMessages.spaceId, spaceId), inArray(agentMessages.threadId, [...new Set(begun.map(({ m }) => m.threadId))]), ne(agentMessages.fromType, "system")))
      .orderBy(asc(agentMessages.seq))
      .all();
    for (const m of said) {
      if (!messageFor(viewer, m, isConcerned)) continue;
      const key = starts.get(m.id);
      let active = current.get(m.threadId);
      if (key && key !== active?.key) {
        const card = { threadId: m.threadId, count: 0, messageIds: [], first: toMessageInfo(m, names) };
        (talks[key] ??= []).push(card);
        active = { key, card };
        current.set(m.threadId, active);
      }
      const card = (!key && m.replyToId ? byMessage.get(m.replyToId) : undefined) ?? active?.card;
      if (!card) continue;
      card.count++;
      card.messageIds!.push(m.id);
      byMessage.set(m.id, card);
    }
    return talks;
  }

  function listEvents(
    spaceId: string,
    opts: { taskId?: string; agentId?: string; projectId?: string; types?: string[]; before?: string; limit?: number; viewer?: AgentViewer } = {},
  ): { events: AgentEventInfo[]; nextCursor: string | null } {
    const limit = Math.min(Math.max(opts.limit ?? 100, 1), 500);
    const conditions = [eq(agentEvents.spaceId, spaceId)];
    if (opts.taskId) conditions.push(eq(agentEvents.taskId, opts.taskId));
    if (opts.agentId) conditions.push(eq(agentEvents.agentId, opts.agentId));
    if (opts.types?.length) conditions.push(inArray(agentEvents.eventType, opts.types as AgentEventType[]));
    // Every tool used is of interest to whoever looks at the task, and to nobody else.
    else if (!opts.taskId) conditions.push(ne(agentEvents.eventType, "task_activity"));
    if (opts.before) {
      const at = /^(\d+)\.(\d+)$/.exec(opts.before);
      if (!at) throw new HttpError(400, "invalid_cursor", "cursor must be the nextCursor of an earlier answer.");
      const when = new Date(Number(at[1]));
      conditions.push(or(lt(agentEvents.createdAt, when), and(eq(agentEvents.createdAt, when), sql`"agent_events"."rowid" < ${Number(at[2])}`))!);
    }
    if (opts.viewer && !opts.viewer.all && !opts.taskId) {
      const { userId } = opts.viewer;
      const own = db.select({ id: agents.id }).from(agents).where(and(eq(agents.spaceId, spaceId), eq(agents.ownerUserId, userId)));
      const tasks = db.select().from(agentTasks).where(eq(agentTasks.spaceId, spaceId)).all().filter((t) => t.projectId || concerns(userId, t)).map((t) => t.id);
      conditions.push(
        or(
          eq(agentEvents.actorUserId, userId),
          inArray(agentEvents.agentId, own),
          tasks.length ? sql`${agentEvents.taskId} IN (SELECT value FROM json_each(${JSON.stringify(tasks)}))` : undefined,
          // What was set for everyone, a project by an agent too.
          inArray(agentEvents.eventType, ["project_created", "project_updated"]),
          and(isNull(agentEvents.agentId), isNull(agentEvents.taskId), ne(agentEvents.eventType, "access_refused")),
        )!,
      );
    }
    if (opts.projectId) {
      const its = db.select({ id: agentTasks.id }).from(agentTasks).where(eq(agentTasks.projectId, opts.projectId));
      // What was done to its tasks, and to the project itself.
      conditions.push(or(inArray(agentEvents.taskId, its), sql`json_extract(${agentEvents.payload}, '$.projectId') = ${opts.projectId}`)!);
    }
    const found = db
      .select({ event: agentEvents, rowid: sql<number>`"agent_events"."rowid"` })
      .from(agentEvents)
      .where(and(...conditions))
      .orderBy(desc(agentEvents.createdAt), sql`"agent_events"."rowid" DESC`)
      .limit(limit + 1)
      .all();
    const rows = found.slice(0, limit).map((r) => r.event);
    const last = found[limit - 1];
    const nextCursor = found.length > limit ? `${last!.event.createdAt.getTime()}.${last!.rowid}` : null;
    const { agentNames, userNames } = nameMaps(spaceId, opts.viewer?.userId);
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
    const events = rows.map((r) => ({
      id: r.id,
      spaceId: r.spaceId,
      agentId: r.agentId,
      agentName: r.agentId ? (agentNames.get(r.agentId) ?? null) : null,
      actorUserId: r.actorUserId,
      actorUserName: r.actorUserId ? (userNames.get(r.actorUserId) ?? null) : null,
      taskId: r.taskId,
      taskTitle: r.taskId ? (taskTitles.get(r.taskId) ?? null) : null,
      eventType: r.eventType,
      payload: opts.viewer && (r.agentId ? ownerOf(r.agentId) !== opts.viewer.userId : r.actorUserId !== opts.viewer.userId)
        ? Object.fromEntries(Object.entries(r.payload ?? {}).filter(([key]) =>
          ["previousStatus", "newStatus", "assignedUserId", "assignedName", "projectId", "progressPercent", "percent", "done", "steps"].includes(key) || (key === "why" && r.payload.why === "owner_lost_access"))) : r.payload,
      createdAt: r.createdAt.toISOString(),
    }));
    return { events, nextCursor };
  }

  /** Whether a file was sent by someone's agents or themselves, or goes with a message or a task they may read. */
  function mayReadFile(caller: AgentCaller, file: { id: string; spaceId: string; ownerUserId: string | null }): boolean {
    if (!getWorkspaceRole(db, caller.userId, file.spaceId)) return false;
    if (file.ownerUserId === caller.userId) return true;
    const names = (column: typeof agentTasks.fileIds | typeof agentTasks.resultFileIds | typeof agentMessages.fileIds) =>
      sql`EXISTS (SELECT 1 FROM json_each(${column}) WHERE value = ${file.id})`;
    const agent = caller.type === "agent" ? agentRow(caller.agentId) : undefined;
    return (
      db
        .select()
        .from(agentTasks)
        .where(and(eq(agentTasks.spaceId, file.spaceId), or(names(agentTasks.fileIds), names(agentTasks.resultFileIds))))
        .all()
        .some((task) => !!task.projectId || concerns(caller.userId, task) || (!!agent && openFor(agent, task))) ||
      db
        .select()
        .from(agentMessages)
        .where(and(eq(agentMessages.spaceId, file.spaceId), names(agentMessages.fileIds)))
        .all()
        .some((m) => !/^chat-old:/.test(m.threadId ?? "") && (!!m.projectId || (!/^chat:/.test(m.threadId ?? "") && messageFor(viewerOf(caller), m))))
    );
  }

  /** The pictures and files a page shows. */
  function filesShownOn(page: { id: string; contentJson: unknown }): AgentFile[] {
    const ids = [...new Set([...JSON.stringify(page.contentJson ?? "").matchAll(/\/api\/attachments\/([0-9a-f-]{36})/g)].map((m) => m[1]!))].slice(0, 30);
    if (!ids.length) return [];
    const rows = db
      .select()
      .from(attachments)
      .where(and(eq(attachments.pageId, page.id), inArray(attachments.id, ids)))
      .all();
    return ids.flatMap((id) => rows.filter((r) => r.id === id).map(toAgentFile));
  }

  // --- Context Pack (§4.4, §7.6) ---

  /** `userId`: who reads it, or whose agent does; a page they can't open isn't quoted. */
  function buildContextPack(
    spaceId: string,
    taskId: string,
    recentMessages: number = CONTEXT_PACK_DEFAULTS.recentMessages,
    agentId?: string,
    userId?: string,
    opts?: {
      maxChars?: number;
      knownHashes?: Partial<ContextPackSectionHashes>;
      sinceSeq?: number;
      compact?: boolean;
    },
  ): AgentContextPack {
    const taskRow = db.select().from(agentTasks).where(and(eq(agentTasks.id, taskId), eq(agentTasks.spaceId, spaceId))).get();
    if (!taskRow) throw noTask(taskId);
    const compact = opts?.compact !== false;
    const maxChars = Math.min(Math.max(opts?.maxChars ?? CONTEXT_PACK_DEFAULTS.maxChars, 2_500), CONTEXT_PACK_DEFAULTS.hardMaxChars);
    const known = opts?.knownHashes;
    const reader = agentId ? db.select().from(agents).where(and(eq(agents.id, agentId), eq(agents.spaceId, spaceId))).get() : undefined;
    const settings = reader ? settingsOf(reader) : getSettings(spaceId, userId);
    const names = nameMaps(spaceId, userId);
    const fullTask = taskView(toTaskInfo(taskRow, names), userId);
    const task: AgentTaskInfo = compact
      ? {
          ...fullTask,
          // Keep summary counters, drop verbose per-tool logs from context_pack payload (available via /tools endpoint).
          activity: fullTask.activity
            ? { at: fullTask.activity.at, toolCalls: fullTask.activity.toolCalls, filesChanged: fullTask.activity.filesChanged, tools: [] }
            : null,
        }
      : fullTask;

    // Keywords for lightweight relevance scoring of pages & memory notes.
    const keywords = new Set(
      `${taskRow.title} ${taskRow.description} ${taskRow.acceptanceCriteria}`
        .toLowerCase()
        .split(/[\s,.;:!?()[\]{}"'`/\\|]+/)
        .filter((w) => w.length >= 3)
        .slice(0, 60),
    );
    const relevanceOf = (text: string) => {
      if (!keywords.size) return 0;
      const hay = text.toLowerCase();
      let score = 0;
      for (const kw of keywords) if (hay.includes(kw)) score++;
      return score;
    };

    const rawDeps = taskRow.dependsOn.length
      ? db
          .select()
          .from(agentTasks)
          .where(and(eq(agentTasks.spaceId, spaceId), inArray(agentTasks.id, taskRow.dependsOn)))
          .all()
          .map((d) => ({
            id: d.id,
            title: d.title,
            status: d.status,
            branch: userId && ownerOf(d.assigneeAgentId ?? d.lastSubmittedByAgentId) !== userId ? null : d.branch,
            prUrl: d.prUrl,
            resultSummary: d.resultSummary,
            files: agentFilesOf(db, d.resultFileIds),
          }))
      : [];

    const project = taskRow.projectId ? projectRow(spaceId, taskRow.projectId) : null;
    // The task's own first, then those of its project.
    const pageIds = [...new Set([...taskRow.relatedPageIds, ...(project?.pageIds ?? [])])];
    const pageRows = pageIds.length
      ? db
          .select()
          .from(pages)
          .where(and(eq(pages.workspaceId, spaceId), inArray(pages.id, pageIds), isNull(pages.deletedAt)))
          .all()
          .filter((p) => !userId || getPageRole(db, userId, p.id))
      : [];
    const rawPages = pageRows
      .sort((a, b) => {
        const aOwn = taskRow.relatedPageIds.includes(a.id) ? 1 : 0;
        const bOwn = taskRow.relatedPageIds.includes(b.id) ? 1 : 0;
        if (aOwn !== bOwn) return bOwn - aOwn;
        return relevanceOf(`${b.title} ${b.contentText ?? ""}`) - relevanceOf(`${a.title} ${a.contentText ?? ""}`) || pageIds.indexOf(a.id) - pageIds.indexOf(b.id);
      })
      .map((p) => {
        const md = p.contentJson
          ? toMarkdown(p.contentJson as ProseMirrorNode, { file: () => null, page: (id) => `/page/${id}` })
          : (p.contentText ?? "");
        const limit = compact ? Math.max(240, Math.min(700, Math.floor(1_400 / Math.max(1, pageIds.length)))) : Math.max(400, Math.min(2000, Math.floor(24_000 / Math.max(1, pageIds.length))));
        const hash = shortHash(`${p.title}\n${md}`);
        return {
          id: p.id,
          title: p.title,
          icon: p.icon,
          excerpt: md.slice(0, limit),
          truncated: md.length > limit,
          hash,
          files: filesShownOn(p),
          rawLength: md.length,
        };
      });

    const allTaskMsgs = db
      .select()
      .from(agentMessages)
      .where(and(eq(agentMessages.spaceId, spaceId), eq(agentMessages.taskId, taskId)))
      .orderBy(asc(agentMessages.seq))
      .all();

    const maxRoundsSeen = allTaskMsgs.reduce((m, r) => Math.max(m, r.round), 0);
    const maxSeq = allTaskMsgs.length ? allTaskMsgs[allTaskMsgs.length - 1]!.seq : null;
    const latestReview = [...allTaskMsgs].reverse().find((m) => m.kind === "review_result");
    const openQuestions = allTaskMsgs
      .filter((m) => m.kind === "question" && !m.answeredAt)
      .map((m) => toMessageInfo(m, names));

    const signalMsgs = compact ? allTaskMsgs.filter((m) => !isThreadNoise(m)) : allTaskMsgs;
    const noiseFiltered = allTaskMsgs.length - signalMsgs.length;
    // Taken over from another agent: where it stands is in task.handoff, so that only what is new since is told, and the rest in short.
    const takenOver = compact && !!taskRow.handoff?.acceptedAt && taskRow.handoff.fromAgentId !== taskRow.handoff.toAgentId;
    const from = opts?.sinceSeq ?? (takenOver ? taskRow.handoff!.seq : undefined);
    const afterCursor = from !== undefined ? signalMsgs.filter((m) => m.seq > from) : signalMsgs;
    const boundedLimit = Math.min(Math.max(recentMessages, 1), compact ? 12 : 25);
    const recentRaw = afterCursor.slice(-boundedLimit).map((m) => toMessageInfo(m, names));
    const effectiveSpec = compact ? names.visibleText(buildEffectiveSpec(taskRow, allTaskMsgs)) : "";

    const actorOwnerId = reader?.ownerUserId ?? userId;
    const ownerSkills = actorOwnerId
      ? app.skills
          .list(actorOwnerId)
          .filter((s) => s.enabled)
          .map(({ name, description, tags }) => ({ name, description, tags }))
      : [];
    const requestedSkills = requestedSkillsOf(app.skills, actorOwnerId, [
      taskRow.description,
      taskRow.acceptanceCriteria,
      effectiveSpec,
      ...allTaskMsgs.filter((m) => m.fromType === "human").map((m) => m.body),
    ]);
    const ownTask = !taskRow.ownerUserId || taskRow.ownerUserId === actorOwnerId;
    const ownerConnectors =
      actorOwnerId && ownTask
        ? app.connectors
            .list(actorOwnerId)
            .filter((c) => c.enabled && c.state === "ok")
            .map((c) => ({ name: c.name, tools: c.tools.filter((x) => !x.off).map((x) => x.name) }))
        : [];
    const rawMemory = app.memory.notesFor({
      spaceId,
      projectId: taskRow.projectId,
      userId: ownTask ? (actorOwnerId ?? null) : null,
      text: `${taskRow.title}\n${taskRow.description}\n${taskRow.acceptanceCriteria}`,
    });

    const fullRules = [settings.rules, project?.rules].filter(Boolean).join("\n\n");
    const sectionHashes: ContextPackSectionHashes = {
      rules: shortHash(fullRules),
      connectors: shortHash(ownerConnectors),
      skills: shortHash(ownerSkills),
      memory: shortHash(rawMemory.map((m) => `${m.id}:${m.updatedAt}`)),
      pages: Object.fromEntries(rawPages.map((p) => [p.id, p.hash])),
    };

    // Estimate raw unoptimized size (legacy full shape) for transparent savings metrics.
    const rawChars =
      JSON.stringify({
        securityBoundary: AGENT_SECURITY_BOUNDARY,
        rules: fullRules,
        task: fullTask,
        dependencies: rawDeps,
        relatedPages: pageRows.map((p) => ({ id: p.id, title: p.title, excerpt: (p.contentText ?? "").slice(0, 2000) })),
        recentMessages: allTaskMsgs.slice(-10).map((m) => toMessageInfo(m, names)),
        memory: rawMemory,
        skills: ownerSkills,
        connectors: ownerConnectors,
      }).length;

    const cachedSections: string[] = [];
    const truncatedSections: string[] = [];

    const rulesCached = Boolean(known?.rules && known.rules === sectionHashes.rules && fullRules);
    if (rulesCached) cachedSections.push("rules");
    // The rules, the card and what its person said are never cut, even past the budget: what follows them is.
    const rules = rulesCached ? `[unchanged; hash:${sectionHashes.rules}]` : fullRules;

    const connectorsCached = Boolean(known?.connectors && known.connectors === sectionHashes.connectors && ownerConnectors.length);
    if (connectorsCached) cachedSections.push("connectors");
    let connectors = connectorsCached
      ? ownerConnectors.map((c) => ({ name: c.name, tools: [] as string[] }))
      : compact
        ? ownerConnectors.map((c) => ({ name: c.name, tools: c.tools.slice(0, 8) }))
        : ownerConnectors;

    const skillsCached = Boolean(known?.skills && known.skills === sectionHashes.skills && ownerSkills.length);
    if (skillsCached) cachedSections.push("skills");
    const skills = skillsCached ? [] : ownerSkills;

    const memoryCached = Boolean(known?.memory && known.memory === sectionHashes.memory && rawMemory.length);
    if (memoryCached) cachedSections.push("memory");
    let memory = memoryCached
      ? []
      : compact
        ? rawMemory.map((m) => (m.body.length > 260 ? { ...m, body: `${m.body.slice(0, 250)}…`, truncated: true } : m))
        : rawMemory;

    let dependencies = compact
      ? rawDeps.map((d) => ({
          ...d,
          resultSummary: d.resultSummary && d.resultSummary.length > 360 ? `${d.resultSummary.slice(0, 350).trimEnd()}…` : d.resultSummary,
          files: d.files.slice(0, 4),
        }))
      : rawDeps;
    if (compact && rawDeps.some((d) => (d.resultSummary?.length ?? 0) > 360)) truncatedSections.push("dependencies");

    let relatedPages = rawPages.map(({ rawLength: _rawLen, ...p }): AgentContextPack["relatedPages"][number] => {
      if (known?.pages?.[p.id] && known.pages[p.id] === p.hash) {
        cachedSections.push(`page:${p.id}`);
        return { ...p, excerpt: `[unchanged; hash:${p.hash}]`, cached: true };
      }
      return p;
    });
    if (relatedPages.some((p) => p.truncated)) truncatedSections.push("relatedPages");

    // A person's words, an answer and a review are kept whole; what is in effectiveSpec already is only pointed at.
    const shorten = (m: AgentMessageInfo, max: number): AgentMessageInfo => {
      if (!m.answerTo && effectiveSpec.includes(`[#${m.seq}] `)) return { ...m, body: `(see #${m.seq} in effectiveSpec)` };
      if (m.fromType === "human" || m.kind === "answer" || m.kind === "review_result" || m.body.length <= max) return m;
      return { ...m, body: `${m.body.slice(0, max).trimEnd()}…` };
    };
    // One without files would point there and say nothing else.
    const told = (max: number) => recentRaw.map((m) => shorten(m, max)).filter((m) => m.files.length || !m.body.startsWith("(see #"));
    let recent = compact ? told(380) : recentRaw;

    const rollingSummary = [
      `${allTaskMsgs.length} total message(s)`,
      noiseFiltered ? `${noiseFiltered} noise collapsed` : null,
      effectiveSpec ? `effectiveSpec merged` : null,
    ]
      .filter(Boolean)
      .join(" · ");

    const assemble = (): AgentContextPack => ({
      securityBoundary: AGENT_SECURITY_BOUNDARY,
      rules,
      generatedAt: new Date().toISOString(),
      task,
      ...(effectiveSpec ? { effectiveSpec } : {}),
      dependencies,
      relatedPages,
      discussionSummary: {
        totalMessages: allTaskMsgs.length,
        maxRoundsSeen,
        maxThreadRounds: AGENT_LIMITS.threadRounds,
        latestReviewFeedback: latestReview ? names.visibleText(latestReview.body) : null,
        openQuestions,
        recentMessages: recent,
        nextCursor: maxSeq !== null ? `seq:${maxSeq}` : null,
        rollingSummary,
        noiseFiltered,
      },
      ...(memory.length ? { memory } : {}),
      ...(skills.length ? { skills } : {}),
      ...(requestedSkills.length ? { requestedSkills } : {}),
      ...(connectors.length ? { connectors } : {}),
      sectionHashes,
      ...(cachedSections.length ? { cachedSections } : {}),
    });

    if (takenOver) {
      relatedPages = relatedPages.map((p) => (p.cached ? p : { ...p, excerpt: p.excerpt.slice(0, 120), truncated: true }));
      memory = memory.map((m) => ({ ...m, body: m.body.slice(0, 140), truncated: m.truncated || m.body.length > 140 }));
      dependencies = dependencies.map((d) => ({ ...d, resultSummary: d.resultSummary && d.resultSummary.length > 160 ? `${d.resultSummary.slice(0, 160)}…` : d.resultSummary, files: [] }));
    }

    // Enforce hard char budget in compact mode via progressive relevance-preserving trimming.
    let pack = assemble();
    if (compact) {
      const sizeOf = (p: AgentContextPack) => leanJson(p).length;
      if (sizeOf(pack) > maxChars && relatedPages.length) {
        relatedPages = relatedPages.map((p) => (p.cached ? p : { ...p, excerpt: p.excerpt.slice(0, 200), truncated: true }));
        if (!truncatedSections.includes("relatedPages")) truncatedSections.push("relatedPages");
        pack = assemble();
      }
      if (sizeOf(pack) > maxChars && memory.length) {
        memory = memory.map((m) => ({ ...m, body: m.body.slice(0, 140), truncated: m.truncated || m.body.length > 140 }));
        if (!truncatedSections.includes("memory")) truncatedSections.push("memory");
        pack = assemble();
      }
      if (sizeOf(pack) > maxChars && dependencies.length) {
        dependencies = dependencies.map((d) => ({ ...d, resultSummary: d.resultSummary ? `${d.resultSummary.slice(0, 160)}…` : null, files: [] }));
        if (!truncatedSections.includes("dependencies")) truncatedSections.push("dependencies");
        pack = assemble();
      }
      if (sizeOf(pack) > maxChars && recent.length) {
        recent = told(160);
        if (!truncatedSections.includes("discussion")) truncatedSections.push("discussion");
        pack = assemble();
      }
      if (sizeOf(pack) > maxChars && connectors.length) {
        connectors = connectors.map((c) => ({ name: c.name, tools: [] }));
        if (!truncatedSections.includes("connectors")) truncatedSections.push("connectors");
        pack = assemble();
      }
      // The skills stay whole: without what each is for, none is found. What a page or a note says is one call away.
      if (sizeOf(pack) > maxChars && (memory.length || relatedPages.length)) {
        relatedPages = relatedPages.map((p) => (p.cached ? p : { ...p, excerpt: "", files: [], truncated: true }));
        memory = memory.map((m) => ({ ...m, body: "", truncated: true }));
        for (const cut of ["relatedPages", "memory"]) if (!truncatedSections.includes(cut)) truncatedSections.push(cut);
        pack = assemble();
      }
    }

    const actualChars = leanJson(pack).length;
    const savedPercent = rawChars > 0 ? Math.max(0, Math.round(((rawChars - actualChars) / rawChars) * 100)) : 0;
    pack.budget = {
      maxChars,
      actualChars,
      rawChars,
      savedPercent,
      truncatedSections,
    };
    return pack;
  }

  // --- Page Comment @agent Bridge (§3.5, §9.7) ---

  function onPageCommentAdded(opts: { pageId: string; threadId: string; authorId: string; /** The identity of the agent that wrote it. */ byIdentityId?: string; body: string; now?: Date }) {
    const page = db.select({ workspaceId: pages.workspaceId, title: pages.title }).from(pages).where(eq(pages.id, opts.pageId)).get();
    if (!page) return [];
    const by = opts.byIdentityId ? db.select().from(agents).where(and(eq(agents.identityId, opts.byIdentityId), eq(agents.spaceId, page.workspaceId))).get() : undefined;
    const mentionedAgentIds = parseMentionsFromBody(page.workspaceId, opts.body).filter((id) => ownerOf(id) === opts.authorId).filter((id) => id !== by?.id);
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
          fromType: by ? "agent" : "human",
          fromAgentId: by?.id ?? null,
          fromUserId: by ? null : opts.authorId,
          toAgentId: agentId,
          kind: "mention",
          body: `[Page comment on "${page.title || "Untitled"}" (/page/${opts.pageId})]\n${opts.body}`.slice(0, 19_500),
          mentions: [agentId],
          round: 1,
          pageId: opts.pageId,
          commentThreadId: opts.threadId,
          readBy: [by ? `agent:${by.id}` : `human:${opts.authorId}`],
          createdAt: now,
        })
        .returning()
        .get();

      logEvent(page.workspaceId, "message_sent", {
        actorUserId: by ? null : opts.authorId,
        agentId: by?.id ?? agentId,
        payload: { source: "page_comment", pageId: opts.pageId, commentThreadId: opts.threadId, authorName: by?.name ?? author?.name ?? null, ...(by ? { toAgentId: agentId } : {}) },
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

  function sweepTimeouts(now = new Date()): { timedOutAgents: string[]; escalatedQuestions: string[]; unresponsiveTasks: string[]; unresponsiveChats: string[] } {
    const timedOutAgents: string[] = [];
    const unresponsiveTasks: string[] = [];
    clearConversations(now);
    stopOrphans(undefined, now);
    const nowMs = now.getTime();

    const liveAgents = db
      .select()
      .from(agents)
      .where(and(inArray(agents.status, ["online", "busy"]), isNull(agents.revokedAt)))
      .all()
      // Those above first: a plan used up is theirs, and stops the ones below with it.
      .map((agent) => ({ agent, depth: ancestorsOf(agent.id).length }))
      .sort((a, b) => a.depth - b.depth);

    for (const { agent } of liveAgents) {
      const conversation = scopeOf(agent.identityId) !== "global";
      const lastSeen = (agent.lastHeartbeatAt ?? agent.updatedAt).getTime();
      // Silent at work: an app whose plan is used up can't say so any more. Another one on the same account did, or it warned itself.
      const atWork = conversation && !!agent.currentTaskId && !agent.waitedAt;
      const shared = atWork ? usedUpElsewhere(agent, now) : null;
      const said = atWork ? quotaOf(agent) : null;
      const low = said?.state === "low" && !(said.resetsAt && new Date(said.resetsAt) <= now) ? said : null;
      // A conversation sends no heartbeats: it is given time between two calls.
      const allowed = !conversation ? AGENT_LIMITS.heartbeatSec : shared ? CONVERSATION_SEC.waiting : CONVERSATION_SEC[agent.waitedAt ? "waiting" : agent.currentTaskId ? "working" : "idle"];
      if (nowMs - lastSeen <= allowed * 1000) continue;
      const usedUp = shared ?? low;
      // Its task is kept for it, and goes on with its next word.
      if (usedUp) setQuota(agent.identityId, { state: "exhausted", reason: usedUp.reason, resetsAt: usedUp.resetsAt }, now, true);

      timedOutAgents.push(agent.id);
      db.update(agents)
        .set({ status: "offline", currentTaskId: null, waitedAt: null, activity: "", updatedAt: now })
        .where(eq(agents.id, agent.id))
        .run();

      const orphaned = db
        .select()
        .from(agentTasks)
        .where(and(eq(agentTasks.assigneeAgentId, agent.id), inArray(agentTasks.status, ["claimed", "in_progress"])))
        .all();

      for (const t of orphaned) {
        const reason = `Agent "${agent.name}" heartbeat timed out (> ${allowed}s)`;
        const blockedRow = db
          .update(agentTasks)
          .set({ status: "blocked", blockedReason: reason, updatedAt: now, version: t.version + 1 })
          .where(eq(agentTasks.id, t.id))
          .returning()
          .get();
        finalizeRunningTools(t.id, "agent_offline", now);
        notifyBlocked(t, reason);
        writeChatTaskReceipt(blockedRow, { now });
      }

      logEvent(agent.spaceId, "heartbeat_timeout", {
        agentId: agent.id,
        payload: {
          name: agent.name,
          heartbeatTimeoutSec: allowed,
          blockedTaskIds: orphaned.map((t) => t.id),
        },
        now,
      });

      // Nothing was left halfway: its state on the page says enough.
      if (!orphaned.length) continue;
      const sysMsg = insertSystemMessage(agent.spaceId, {
        taskId: orphaned[0]?.id ?? null,
        mentions: [...new Set(orphaned.flatMap((t) => (t.createdByType === "agent" && t.createdById !== agent.id ? [t.createdById] : [])))],
        body: `⏱️ Agent **${agent.name}** went offline (no heartbeat for ${allowed}s). Active task(s) moved to **blocked**: ${orphaned.map((t) => `"${t.title}"`).join(", ")}. Someone else can take over.`,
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

    // Sub-agents go with what they were made for.
    for (const { agent, identity } of db
      .select({ agent: agents, identity: agentIdentities })
      .from(agents)
      .innerJoin(agentIdentities, eq(agentIdentities.id, agents.identityId))
      .where(and(isNotNull(agentIdentities.parentAgentId), isNull(agents.revokedAt)))
      .all()) {
      const parent = agentRow(identity.parentAgentId!);
      // Stopped with the plan of the one that made it, it waits with it.
      if (parent && !parent.revokedAt && quotaOut(quotaOf(parent))) continue;
      const task = identity.forTaskId ? db.select({ status: agentTasks.status }).from(agentTasks).where(eq(agentTasks.id, identity.forTaskId)).get() : undefined;
      const why =
        !parent || parent.revokedAt || parent.status === "offline"
          ? "parent_gone"
          : identity.forTaskId && (!task || ["done", "cancelled", "failed"].includes(task.status))
            ? "task_closed"
            : identity.expiresAt && identity.expiresAt <= now
              ? "expired"
              : null;
      // One above it may have taken it along already.
      if (why && !agentRow(agent.id)!.revokedAt) reclaim(agent, why, now);
    }

    // Detect missing task execution reports independently of the runner’s ordinary online heartbeat.
    const activeTasks = db
      .select()
      .from(agentTasks)
      .where(inArray(agentTasks.status, ["claimed", "in_progress"]))
      .all();
    for (const task of activeTasks) {
      const assignee = task.assigneeAgentId ? agentRow(task.assigneeAgentId) : undefined;
      if (assignee && (assignee.status === "offline" || quotaOut(quotaOf(assignee)))) continue;
      const lastProgressIso = task.activity?.progressAt ?? task.activity?.at ?? (task.claimedAt ?? task.updatedAt).toISOString();
      const lastReportMs = Date.parse(task.activity?.heartbeatAt ?? lastProgressIso);
      if (!Number.isFinite(lastReportMs) || nowMs - lastReportMs < TASK_STALLED_MS) continue;
      if (task.activity?.unresponsive?.lastProgressAt === lastProgressIso) continue;
      const locale = (db.select({ locale: users.locale }).from(users).where(eq(users.id, task.ownerUserId)).get()?.locale ?? "zh") as Locale;
      const minutes = Math.max(1, Math.floor((nowMs - lastReportMs) / 60_000));
      const lastProgress = describeTaskLastProgress(task, locale);
      const actionsText = tIn(locale, "agents.task.unresponsiveActions");
      const unresponsiveInfo: AgentUnresponsiveInfo = {
        since: now.toISOString(),
        lastProgressAt: lastProgressIso,
        lastProgress,
        heartbeatAt: task.activity?.heartbeatAt ?? null,
        actions: ["steer", "pause", "reassign", "cancel"],
      };
      const updatedTask = db
        .update(agentTasks)
        .set({
          activity: {
            at: lastProgressIso,
            ...(task.activity ? { progressAt: lastProgressIso } : {}),
            ...(task.activity?.heartbeatAt ? { heartbeatAt: task.activity.heartbeatAt } : {}),
            unresponsive: unresponsiveInfo,
            toolCalls: task.activity?.toolCalls ?? 0,
            filesChanged: task.activity?.filesChanged ?? null,
            tools: task.activity?.tools ?? [],
            logged: task.activity?.logged ?? { at: 0, toolCalls: 0, filesChanged: null },
            ...(task.activity?.commits ? { commits: task.activity.commits } : {}),
            ...(task.activity?.files ? { files: task.activity.files } : {}),
          },
        })
        .where(eq(agentTasks.id, task.id))
        .returning()
        .get();
      if (!updatedTask) continue;
      const stallMsgId = `task-stall-${createHash("sha256").update(`${task.id}:${lastProgressIso}`).digest("hex").slice(0, 24)}`;
      const mentions = [...new Set([task.assigneeAgentId, task.createdByType === "agent" ? task.createdById : null].filter((id): id is string => Boolean(id)))];
      const body = tIn(locale, "agents.task.unresponsiveNote", { title: task.title, minutes, lastProgress, actions: actionsText });
      const seq =
        ((db.$client.prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS s FROM agent_messages").get() as { s: number } | undefined)?.s ?? 1);
      const inserted = db
        .insert(agentMessages)
        .values({
          id: stallMsgId,
          seq,
          spaceId: task.spaceId,
          taskId: task.id,
          threadId: `task:${task.id}`,
          fromType: "system",
          kind: "system",
          body,
          mentions,
          round: 1,
          readBy: [],
          createdAt: now,
        })
        .onConflictDoNothing()
        .returning()
        .get();
      const info = toTaskInfo(updatedTask);
      const msgInfo = inserted ? toMessageInfo(inserted) : undefined;
      emitPush({
        ...(msgInfo ? { seq: msgInfo.seq } : {}),
        type: "system_alert",
        spaceId: task.spaceId,
        taskId: task.id,
        targetAgentId: null,
        summary: body.slice(0, 140),
        task: info,
        ...(msgInfo ? { message: msgInfo } : {}),
      });
      notifySpaceUi(task.spaceId);
      writeChatTaskReceipt(updatedTask, {
        now,
        overrideStatus: "unresponsive",
        reasonKey: lastProgressIso,
        lastProgress,
        lastProgressAt: lastProgressIso,
        actionsText,
      });
      unresponsiveTasks.push(task.id);
    }

    const unresponsiveChats = app.agentChats?.sweepUnresponsive(now) ?? [];
    const escalatedQuestions = sweepQuestions(now);
    return { timedOutAgents, escalatedQuestions, unresponsiveTasks, unresponsiveChats };
  }

  // --- SSE & WebSocket Push Subscription + Cursor Catch-up (§7.1) ---

  function subscribeStream(opts: {
    userId?: string;
    spaceId: string;
    agentId: string | null;
    cursor?: string | null;
    send: (event: AgentStreamPushEvent) => void;
    close: () => void;
  }): () => void {
    const deliver = (event: AgentStreamPushEvent) => {
      const userId = opts.agentId ? ownerOf(opts.agentId) : opts.userId;
      if (!userId || !outsideTokenScope(() => getWorkspaceRole(db, userId, opts.spaceId))) return;
      if (opts.agentId && agentRow(opts.agentId)?.revokedAt) return;
      if (event.message && /^chat(?:-old)?:/.test(event.message.threadId)) {
        const chat = db.select({ owner: agentChats.ownerUserId }).from(agentChats)
          .where(eq(agentChats.id, event.message.threadId.split(":")[1]!)).get();
        if (chat?.owner !== userId) return;
      }
      if (event.task) {
        const task = db.select().from(agentTasks).where(and(eq(agentTasks.id, event.task.id), eq(agentTasks.spaceId, opts.spaceId))).get();
        if (!task || (!task.projectId && !concerns(userId, task))) return;
        event = { ...event, task: taskView(toTaskInfo(task, nameMaps(opts.spaceId, userId)), userId), summary: "" };
      }
      if (event.message) {
        const msg = event.message;
        const names = nameMaps(opts.spaceId, userId);
        const body = names.visibleText(msg.body);
        event = { ...event, summary: names.visibleText(event.summary), message: { ...msg, body } };
        if (msg.fromAgentId && ownerOf(msg.fromAgentId) !== userId || msg.toAgentId && ownerOf(msg.toAgentId) !== userId) {
          event = { ...event, summary: "", message: { ...msg, body, senderName: msg.fromAgentId ? "Agent" : msg.senderName,
            recipientName: null, activity: null, readBy: [] } };
        }
      }
      if (!opts.agentId) {
        if (event.targetAgentId && ownerOf(event.targetAgentId) !== userId) return;
        if (event.message && !event.message.projectId && !event.task?.project && !messageFor({ userId }, event.message)) return;
        if (!event.message) {
          opts.send({ ...event, summary: "" });
          return;
        }
      }
      opts.send(event);
    };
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
        if (opts.agentId && !messageFor({ userId: ownerOf(opts.agentId)!, agentId: opts.agentId }, m)) continue;
        const msgInfo = toMessageInfo(m, names);
        sentSeqs.add(m.seq);
        deliver({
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
        if (opts.agentId && ((ev.targetAgentId && ev.targetAgentId !== opts.agentId) || !mayHear(opts.agentId, ev))) continue;
        deliver(ev);
      }
    }

    const sub: StreamSubscriber = {
      spaceId: opts.spaceId,
      agentId: opts.agentId,
      send: deliver,
      close: opts.close,
    };
    subscribers.add(sub);
    return () => {
      subscribers.delete(sub);
    };
  }

  /** One stream over several spaces: an agent hears what happens in all of its own. */
  function subscribeAll(
    targets: { spaceId: string; agentId: string | null; userId?: string }[],
    opts: { cursor?: string | null; send: (event: AgentStreamPushEvent) => void; close: () => void },
  ): () => void {
    const leave = targets.map((t) => subscribeStream({ ...opts, ...t }));
    return () => leave.forEach((l) => l());
  }

  function connectSse(opts: { targets: { spaceId: string; agentId: string | null; userId?: string }[]; cursor?: string | null; res: ServerResponse }): () => void {
    return subscribeAll(opts.targets, {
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

  // --- Runner Multi-Account Sync & Lifecycle ---

  function toRunnerAccountInfo(
    row: typeof runnerAccounts.$inferSelect,
    extra?: {
      identityId?: string | null;
      agentName?: string | null;
      conflictReason?: string | null;
      runnerId?: string | null;
      dispatchQuotaThreshold?: AgentDispatchQuotaThreshold | null;
    },
  ): RunnerAccountInfo {
    return {
      id: row.id,
      accountId: row.accountId,
      ownerUserId: row.ownerUserId,
      label: row.label,
      kind: row.kind,
      environment: row.environment ?? "isolated",
      machine: row.machine,
      runnerId: extra?.runnerId !== undefined ? extra.runnerId : (row.runnerId ?? null),
      agentId: row.agentId ?? null,
      identityId: extra?.identityId ?? null,
      agentName: extra?.agentName ?? null,
      conflictReason: extra?.conflictReason ?? null,
      enabled: row.enabled,
      state: row.state,
      desiredAction: row.desiredAction ?? null,
      maskedHandle: row.maskedHandle ?? null,
      fingerprint: row.fingerprint ?? null,
      quota: row.quota ?? null,
      plan: planWithoutApiKeyWindows(row.plan ?? null, row.maskedHandle, row.label),
      dispatchQuotaThreshold: extra?.dispatchQuotaThreshold ?? thresholdRecord(row),
      lastHeartbeatAt: row.lastHeartbeatAt ? row.lastHeartbeatAt.toISOString() : null,
      deletedAt: row.deletedAt ? row.deletedAt.toISOString() : null,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      proxy: sanitizeRunnerAccountProxy(
        row.proxyProtocol && row.proxyHost && row.proxyPort
          ? {
              protocol: row.proxyProtocol,
              host: row.proxyHost,
              port: row.proxyPort,
              username: row.proxyUsername,
              hasAuth: Boolean(row.proxyUsername || row.proxyPassword),
            }
          : null,
      ),
    };
  }

  function syncRunnerAccount(
    caller: AgentCaller,
    input: RunnerAccountSyncInput,
    now = new Date(),
  ): {
    account: RunnerAccountInfo;
    desiredAction: RunnerAccountDesiredAction | null;
    clearLocalConfig?: boolean;
    runnerProxy?: ReturnType<typeof app.runnerControl.runnerProxyOf>;
  } {
    const ownerUserId = caller.userId;
    const machine = input.machine.trim();
    const environment = input.environment ?? (input.accountId.startsWith("host-") ? "host" : "isolated");
    const sanitizedLabel = redactSecrets(input.label).slice(0, 120);
    const sanitizedHandle = input.maskedHandle ? redactSecrets(input.maskedHandle).slice(0, 120) : null;
    const sanitizedQuota = input.quota
      ? { ...input.quota, reason: redactSecrets(input.quota.reason ?? "").slice(0, 500), since: now.toISOString() }
      : null;
    const lastHeartbeatAt = input.lastHeartbeatAt ? new Date(input.lastHeartbeatAt) : now;

    const byAccountId = db
      .select()
      .from(runnerAccounts)
      .where(and(eq(runnerAccounts.ownerUserId, ownerUserId), eq(runnerAccounts.machine, machine), eq(runnerAccounts.accountId, input.accountId)))
      .get();

    const fingerprint = input.fingerprint?.trim() || null;
    const byIdentity =
      !byAccountId && (fingerprint || sanitizedHandle)
        ? db
            .select()
            .from(runnerAccounts)
            .where(and(eq(runnerAccounts.ownerUserId, ownerUserId), eq(runnerAccounts.machine, machine), eq(runnerAccounts.kind, input.kind)))
            .all()
            .sort((a, b) => Number(!!a.deletedAt) - Number(!!b.deletedAt) || a.createdAt.getTime() - b.createdAt.getTime())
            .find(
              (row) =>
                (fingerprint && row.fingerprint === fingerprint) ||
                (!fingerprint && sanitizedHandle && row.maskedHandle?.toLowerCase() === sanitizedHandle.toLowerCase()),
            )
        : undefined;

    const matchedRunner = machine
      ? db
          .select({ id: personalRunners.id })
          .from(personalRunners)
          .where(and(eq(personalRunners.ownerUserId, ownerUserId), eq(personalRunners.machine, machine), isNull(personalRunners.revokedAt)))
          .get()
      : undefined;

    const existing = byAccountId ?? byIdentity;

    if (existing) {
      let nextDesired = existing.desiredAction ?? null;
      if (existing.deletedAt || nextDesired === "delete") {
        const incomingAgentId = input.agentId ?? null;
        const isReconnectedNewAgent =
          Boolean(incomingAgentId) &&
          incomingAgentId !== existing.agentId &&
          Boolean(
            db
              .select({ id: agents.id })
              .from(agents)
              .where(and(eq(agents.id, incomingAgentId!), isNull(agents.revokedAt)))
              .get(),
          );
        if (!isReconnectedNewAgent) {
          db.update(runnerAccounts)
            .set({ lastHeartbeatAt, updatedAt: now })
            .where(eq(runnerAccounts.id, existing.id))
            .run();
          const fresh = db.select().from(runnerAccounts).where(eq(runnerAccounts.id, existing.id)).get()!;
          return {
            account: toRunnerAccountInfo(fresh),
            desiredAction: "delete",
            clearLocalConfig: Boolean(fresh.clearOnDelete),
            ...(caller.type === "agent" ? { runnerProxy: app.runnerControl.runnerProxyOf(fresh) } : {}),
          };
        }
        nextDesired = null;
      }
      if (nextDesired === "pause" && !input.enabled) nextDesired = null;
      if ((nextDesired === "resume" || nextDesired === "restart") && input.enabled) nextDesired = null;

      db.update(runnerAccounts)
        .set({
          label: sanitizedLabel,
          kind: input.kind,
          environment,
          runnerId: existing.runnerId ?? matchedRunner?.id ?? null,
          agentId: input.agentId ?? existing.agentId,
          enabled: nextDesired === "pause" ? false : input.enabled,
          state: nextDesired === "pause" ? "paused" : input.state,
          desiredAction: nextDesired,
          deletedAt: null,
          purgedAt: null,
          clearOnDelete: false,
          maskedHandle: sanitizedHandle ?? existing.maskedHandle,
          fingerprint: input.fingerprint ?? existing.fingerprint,
          quota: sanitizedQuota,
          plan: isApiKeyAccountLabel(sanitizedHandle ?? existing.maskedHandle, sanitizedLabel)
            ? planWithoutApiKeyWindows(input.plan ?? null, sanitizedHandle ?? existing.maskedHandle, sanitizedLabel)
            : (input.plan ?? existing.plan),
          lastHeartbeatAt,
          updatedAt: now,
        })
        .where(eq(runnerAccounts.id, existing.id))
        .run();
      const updated = db.select().from(runnerAccounts).where(eq(runnerAccounts.id, existing.id)).get()!;
      if (updated.agentId) {
        const member = db.select({ identityId: agents.identityId }).from(agents).where(eq(agents.id, updated.agentId)).get();
        if (member) recordQuotaSnapshots(db, member.identityId, updated.plan, updated.accountId, now);
      }
      return {
        account: toRunnerAccountInfo(updated),
        desiredAction: updated.desiredAction ?? null,
        clearLocalConfig: Boolean(updated.clearOnDelete),
        ...(caller.type === "agent" ? { runnerProxy: app.runnerControl.runnerProxyOf(updated) } : {}),
      };
    }

    const id = randomUUID();
    db.insert(runnerAccounts)
      .values({
        id,
        ownerUserId,
        accountId: input.accountId,
        label: sanitizedLabel,
        kind: input.kind,
        environment,
        machine,
        runnerId: matchedRunner?.id ?? null,
        agentId: input.agentId === undefined ? (caller.type === "agent" ? caller.agentId : null) : input.agentId,
        enabled: input.enabled,
        state: input.state,
        desiredAction: null,
        clearOnDelete: false,
        maskedHandle: sanitizedHandle,
        fingerprint: input.fingerprint ?? null,
        quota: sanitizedQuota,
        plan: isApiKeyAccountLabel(sanitizedHandle, sanitizedLabel) ? planWithoutApiKeyWindows(input.plan ?? null, sanitizedHandle, sanitizedLabel) : (input.plan ?? null),
        lastHeartbeatAt,
        deletedAt: null,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    const created = db.select().from(runnerAccounts).where(eq(runnerAccounts.id, id)).get()!;
    if (created.agentId) {
      const member = db.select({ identityId: agents.identityId }).from(agents).where(eq(agents.id, created.agentId)).get();
      if (member) recordQuotaSnapshots(db, member.identityId, created.plan, created.accountId, now);
    }
    const spaceId = caller.type === "agent" ? caller.spaceId : null;
    if (spaceId) {
      logEvent(spaceId, "runner_account_synced", {
        agentId: caller.type === "agent" ? caller.agentId : undefined,
        actorUserId: ownerUserId,
        payload: { accountId: created.accountId, label: created.label, kind: created.kind, environment: created.environment, machine: created.machine },
        now,
      });
    }
    return {
      account: toRunnerAccountInfo(created),
      desiredAction: null,
      clearLocalConfig: false,
      ...(caller.type === "agent" ? { runnerProxy: app.runnerControl.runnerProxyOf(created) } : {}),
    };
  }

  /**
   * One CLI account fingerprint keeps one agent and one visible runner-account row.
   * Older duplicates, including revoked ones, fold into the earliest identity so a later login restores that history.
   */
  function mergeOwnerCliAccounts(userId: string, now = new Date()) {
    const identities = db
      .select()
      .from(agentIdentities)
      .where(and(eq(agentIdentities.ownerUserId, userId), eq(agentIdentities.scope, "global")))
      .orderBy(asc(agentIdentities.createdAt))
      .all();
    const identityGroups = new Map<string, typeof identities>();
    for (const ident of identities) {
      const fp = ident.accountFingerprint ?? ident.plan?.account?.fingerprint ?? null;
      if (!fp) continue;
      const key = `${ident.kind}:${fp}`;
      const list = identityGroups.get(key) ?? [];
      list.push(ident);
      identityGroups.set(key, list);
    }
    for (const group of identityGroups.values()) {
      if (group.length < 2) continue;
      const [keeper, ...others] = group;
      if (keeper!.revokedAt && others.some((row) => !row.revokedAt)) {
        db.update(agentIdentities).set({ revokedAt: null }).where(eq(agentIdentities.id, keeper!.id)).run();
        db.update(agents).set({ revokedAt: null, updatedAt: now }).where(eq(agents.identityId, keeper!.id)).run();
        keeper!.revokedAt = null;
      }
      const keeperAgents = db.select().from(agents).where(eq(agents.identityId, keeper!.id)).all();
      const keeperBySpace = new Map(keeperAgents.map((row) => [row.spaceId, row]));
      for (const other of others) {
        const otherAgents = db.select().from(agents).where(eq(agents.identityId, other.id)).all();
        for (const member of otherAgents) {
          const already = keeperBySpace.get(member.spaceId);
          if (already) {
            db.update(runnerAccounts).set({ agentId: already.id, updatedAt: now }).where(eq(runnerAccounts.agentId, member.id)).run();
            if (!member.revokedAt) {
              db.update(agents).set({ revokedAt: now, status: "offline", currentTaskId: null, waitedAt: null, updatedAt: now }).where(eq(agents.id, member.id)).run();
            }
          } else {
            db.update(agents).set({ identityId: keeper!.id, revokedAt: keeper!.revokedAt, updatedAt: now }).where(eq(agents.id, member.id)).run();
            keeperBySpace.set(member.spaceId, { ...member, identityId: keeper!.id });
          }
        }
        db.update(agentIdentities).set({ revokedAt: other.revokedAt ?? now }).where(eq(agentIdentities.id, other.id)).run();
      }
    }

  }

  /** Whether an agent ever had a task or a conversation: one that did is worth bringing back. */
  function hasWorked(identityId: string): boolean {
    const ids = db.select({ id: agents.id }).from(agents).where(eq(agents.identityId, identityId)).all().map((row) => row.id);
    if (!ids.length) return false;
    return Boolean(
      db.select({ id: agentTasks.id }).from(agentTasks).where(inArray(agentTasks.assigneeAgentId, ids)).limit(1).get() ??
        db.select({ id: agentChats.id }).from(agentChats).where(inArray(agentChats.agentId, ids)).limit(1).get(),
    );
  }

  function listRunnerAccounts(userId: string): RunnerAccountInfo[] {
    mergeOwnerCliAccounts(userId);
    const workedAgent = (agentId: string | null) => {
      const row = agentId ? db.select({ identityId: agents.identityId }).from(agents).where(eq(agents.id, agentId)).get() : undefined;
      return !!row && hasWorked(row.identityId);
    };
    const rows = db
      .select()
      .from(runnerAccounts)
      .where(eq(runnerAccounts.ownerUserId, userId))
      .orderBy(asc(runnerAccounts.createdAt))
      .all()
      // Old runners synced failed, unpaired logins as stopped accounts. Allow later sync to fill them in.
      .filter((row) => {
        // Removed records without a signed-in account are kept only when their agent worked.
        if (row.purgedAt) return false;
        if (row.deletedAt && !row.maskedHandle && !row.plan?.account?.label && !workedAgent(row.agentId)) return false;
        return Boolean(row.deletedAt || row.environment === "host" || row.state !== "stopped" || row.agentId || row.fingerprint || row.maskedHandle);
      });

    const userIdentities = db
      .select()
      .from(agentIdentities)
      .where(and(eq(agentIdentities.ownerUserId, userId), eq(agentIdentities.scope, "global"), isNull(agentIdentities.revokedAt)))
      .all();
    const identityById = new Map(userIdentities.map((i) => [i.id, i]));
    const allAgents = userIdentities.length
      ? db
          .select()
          .from(agents)
          .where(and(inArray(agents.identityId, userIdentities.map((i) => i.id)), isNull(agents.revokedAt)))
          .all()
      : [];
    const agentById = new Map(allAgents.map((a) => [a.id, a]));
    const agentsByIdentity = new Map<string, typeof allAgents>();
    for (const a of allAgents) {
      const list = agentsByIdentity.get(a.identityId) ?? [];
      list.push(a);
      agentsByIdentity.set(a.identityId, list);
    }

    const ownerRunners = db
      .select({ id: personalRunners.id, machine: personalRunners.machine })
      .from(personalRunners)
      .where(and(eq(personalRunners.ownerUserId, userId), isNull(personalRunners.revokedAt)))
      .all();
    const runnerIdByMachine = new Map<string, string>();
    for (const r of ownerRunners) {
      if (r.machine && !runnerIdByMachine.has(r.machine)) runnerIdByMachine.set(r.machine, r.id);
    }

    const coveredIdentityIds = new Set<string>();
    const results: RunnerAccountInfo[] = rows.map((row) => {
      // Revoked agents stay readable here so a removed record keeps the name its owner just saved.
      const linked = row.agentId
        ? (agentById.get(row.agentId) ?? db.select().from(agents).where(eq(agents.id, row.agentId)).get())
        : undefined;
      const ident = linked
        ? (identityById.get(linked.identityId) ?? db.select().from(agentIdentities).where(eq(agentIdentities.id, linked.identityId)).get())
        : undefined;
      if (ident && !ident.revokedAt) coveredIdentityIds.add(ident.id);
      const conflict = linked?.paused && linked.pausedReason === "account_conflict" ? "account_conflict" : null;
      const resolvedRunnerId = row.runnerId ?? ident?.runnerId ?? (row.machine ? (runnerIdByMachine.get(row.machine) ?? null) : null);
      const dispatchQuotaThreshold = thresholdRecord(ident ?? row);
      const info = toRunnerAccountInfo(row, {
        identityId: linked?.identityId ?? null,
        agentName: linked?.name ?? null,
        conflictReason: conflict,
        runnerId: resolvedRunnerId,
        dispatchQuotaThreshold,
      });
      // Its agent was disconnected, the account itself not deleted: its runner can't sync it any more.
      return ident?.revokedAt && !row.deletedAt
        ? { ...info, enabled: false, state: "stopped" as const, desiredAction: null, deletedAt: ident.revokedAt.toISOString() }
        : info;
    });

    const collapsed: RunnerAccountInfo[] = [];
    const liveAt = new Map<string, number>();
    for (const row of results) {
      if (row.deletedAt || !row.fingerprint) {
        collapsed.push(row);
        continue;
      }
      const key = `${row.machine}:${row.kind}:${row.fingerprint}`;
      const at = liveAt.get(key);
      if (at === undefined) {
        liveAt.set(key, collapsed.length);
        collapsed.push(row);
        continue;
      }
      const prev = collapsed[at]!;
      const prevBeat = prev.lastHeartbeatAt ? Date.parse(prev.lastHeartbeatAt) : 0;
      const nextBeat = row.lastHeartbeatAt ? Date.parse(row.lastHeartbeatAt) : 0;
      if (nextBeat >= prevBeat) collapsed[at] = { ...row, identityId: row.identityId ?? prev.identityId, agentId: row.agentId ?? prev.agentId, agentName: row.agentName ?? prev.agentName };
    }
    const liveFingerprints = new Set(collapsed.filter((row) => !row.deletedAt && row.fingerprint).map((row) => `${row.kind}:${row.fingerprint}`));
    const liveIdentities = new Set(collapsed.filter((row) => !row.deletedAt && row.identityId).map((row) => row.identityId));
    results.length = 0;
    results.push(
      ...collapsed.filter(
        (row) => !row.deletedAt || !(liveIdentities.has(row.identityId) || (row.fingerprint && liveFingerprints.has(`${row.kind}:${row.fingerprint}`))),
      ),
    );

    // Include host-environment CLI agents that haven't explicitly synced a runner_accounts row yet so the list is unified.
    const computerById = new Map(
      db
        .select({ id: agentComputers.id, machine: agentComputers.machine })
        .from(agentComputers)
        .where(eq(agentComputers.ownerUserId, userId))
        .all()
        .map((c) => [c.id, c.machine]),
    );
    for (const ident of userIdentities) {
      if (coveredIdentityIds.has(ident.id)) continue;
      if (!isBuiltInCli(ident.kind)) continue;
      const members = agentsByIdentity.get(ident.id) ?? [];
      const rep = members.find((m) => m.status === "busy") ?? members.find((m) => m.status === "online") ?? members[0];
      if (!rep) continue;
      const fp = ident.accountFingerprint ?? ident.plan?.account?.fingerprint ?? null;
      const handle = ident.plan?.account?.label ?? null;
      // Host CLIs without a signed-in account are not loaded into the account list.
      if (!fp && !handle) continue;
      const state: RunnerAccountState = rep.paused
        ? "paused"
        : rep.status === "busy"
          ? "busy"
          : rep.status === "online"
            ? "online"
            : "offline";
      const machine = (ident.computerId ? computerById.get(ident.computerId) : "") ?? "";
      const resolvedRunnerId = ident.runnerId ?? (machine ? (runnerIdByMachine.get(machine) ?? null) : null);
      results.push({
        id: `host-identity:${ident.id}`,
        accountId: `host-${ident.kind}`,
        ownerUserId: userId,
        label: rep.name,
        kind: ident.kind,
        environment: "host",
        machine,
        runnerId: resolvedRunnerId,
        agentId: rep.id,
        identityId: ident.id,
        agentName: rep.name,
        conflictReason: rep.paused && rep.pausedReason === "account_conflict" ? "account_conflict" : null,
        enabled: !rep.paused,
        state,
        desiredAction: null,
        maskedHandle: handle,
        fingerprint: fp,
        quota: quotaOf(rep),
        plan: planWithoutApiKeyWindows(ident.plan ?? null, handle, ident.plan?.account?.label),
        dispatchQuotaThreshold: thresholdRecord(ident),
        lastHeartbeatAt: rep.lastHeartbeatAt ? rep.lastHeartbeatAt.toISOString() : null,
        deletedAt: null,
        createdAt: ident.createdAt.toISOString(),
        updatedAt: rep.updatedAt.toISOString(),
      });
    }

    const shownIdentities = new Set(results.map((row) => row.identityId));
    const shownFingerprints = new Set(results.filter((row) => row.fingerprint).map((row) => `${row.kind}:${row.fingerprint}`));
    const revokedIdentities = db
      .select()
      .from(agentIdentities)
      .where(and(eq(agentIdentities.ownerUserId, userId), eq(agentIdentities.scope, "global"), isNotNull(agentIdentities.revokedAt)))
      .all();
    for (const ident of revokedIdentities) {
      if (!isBuiltInCli(ident.kind)) continue;
      const fp = ident.accountFingerprint ?? ident.plan?.account?.fingerprint ?? null;
      const handle = ident.plan?.account?.label ?? null;
      // Agents without a signed-in account stay off this list unless they worked. Thoroughly deleted records stay hidden.
      if (ident.purgedAt || shownIdentities.has(ident.id)) continue;
      if (!handle && !hasWorked(ident.id)) continue;
      if (fp && shownFingerprints.has(`${ident.kind}:${fp}`)) continue;
      const member = db.select().from(agents).where(eq(agents.identityId, ident.id)).orderBy(asc(agents.createdAt)).get();
      if (!member) continue;
      results.push({
        id: `revoked-identity:${ident.id}`,
        accountId: `revoked-${ident.kind}`,
        ownerUserId: userId,
        label: member.name,
        kind: ident.kind,
        environment: "host",
        machine: "",
        runnerId: ident.runnerId ?? null,
        agentId: member.id,
        identityId: ident.id,
        agentName: member.name,
        conflictReason: null,
        enabled: false,
        state: "stopped",
        desiredAction: null,
        maskedHandle: handle,
        fingerprint: fp,
        quota: null,
        plan: planWithoutApiKeyWindows(ident.plan ?? null, handle, ident.plan?.account?.label),
        dispatchQuotaThreshold: thresholdRecord(ident),
        lastHeartbeatAt: member.lastHeartbeatAt ? member.lastHeartbeatAt.toISOString() : null,
        deletedAt: (ident.revokedAt ?? member.revokedAt ?? ident.createdAt).toISOString(),
        createdAt: ident.createdAt.toISOString(),
        updatedAt: member.updatedAt.toISOString(),
      });
      if (fp) shownFingerprints.add(`${ident.kind}:${fp}`);
    }

    return results.sort((a, b) => (a.environment === b.environment ? a.label.localeCompare(b.label) : a.environment === "host" ? -1 : 1));
  }

  /**
   * Hides a removed CLI record from the account list. Agent rows, conversations and tasks stay.
   */
  function purgeRemovedAccount(
    spaceId: string,
    actorUserId: string,
    accountRowId: string,
    row: typeof runnerAccounts.$inferSelect | null,
    now: Date,
  ): { account: RunnerAccountInfo } {
    if (accountRowId.startsWith("revoked-identity:")) {
      const identId = accountRowId.slice("revoked-identity:".length);
      const ident = db.select().from(agentIdentities).where(eq(agentIdentities.id, identId)).get();
      if (!ident || ident.ownerUserId !== actorUserId) throw notFound();
      db.update(agentIdentities).set({ purgedAt: now }).where(eq(agentIdentities.id, ident.id)).run();
      const members = db.select({ id: agents.id }).from(agents).where(eq(agents.identityId, ident.id)).all();
      if (members.length) {
        db.update(runnerAccounts)
          .set({ purgedAt: now, updatedAt: now })
          .where(and(eq(runnerAccounts.ownerUserId, actorUserId), inArray(runnerAccounts.agentId, members.map((member) => member.id))))
          .run();
      }
      const member = db.select().from(agents).where(eq(agents.identityId, ident.id)).orderBy(asc(agents.createdAt)).get();
      notifySpaceUi(spaceId);
      return {
        account: {
          id: accountRowId,
          accountId: `revoked-${ident.kind}`,
          ownerUserId: actorUserId,
          label: member?.name ?? ident.name,
          kind: ident.kind,
          environment: "host",
          machine: "",
          runnerId: ident.runnerId ?? null,
          agentId: member?.id ?? null,
          identityId: ident.id,
          agentName: member?.name ?? ident.name,
          enabled: false,
          state: "stopped",
          desiredAction: null,
          maskedHandle: ident.plan?.account?.label ?? null,
          fingerprint: ident.accountFingerprint ?? ident.plan?.account?.fingerprint ?? null,
          quota: null,
          plan: planWithoutApiKeyWindows(ident.plan ?? null, ident.plan?.account?.label),
          lastHeartbeatAt: member?.lastHeartbeatAt ? member.lastHeartbeatAt.toISOString() : null,
          deletedAt: (ident.revokedAt ?? now).toISOString(),
          createdAt: ident.createdAt.toISOString(),
          updatedAt: now.toISOString(),
        },
      };
    }
    const linked = row?.agentId
      ? db
          .select({ identityId: agents.identityId, revokedAt: agentIdentities.revokedAt })
          .from(agents)
          .innerJoin(agentIdentities, eq(agentIdentities.id, agents.identityId))
          .where(eq(agents.id, row.agentId))
          .get()
      : undefined;
    if (!row || !(row.deletedAt || linked?.revokedAt)) throw new HttpError(404, "not_found", "Runner account not found.");
    if (row.ownerUserId !== actorUserId) throw new HttpError(403, "forbidden", "Only the account owner can manage this runner account.");
    db.update(runnerAccounts).set({ purgedAt: now, updatedAt: now }).where(eq(runnerAccounts.id, row.id)).run();
    if (linked) {
      db.update(agentIdentities).set({ purgedAt: now }).where(eq(agentIdentities.id, linked.identityId)).run();
    }
    notifySpaceUi(spaceId);
    const updated = db.select().from(runnerAccounts).where(eq(runnerAccounts.id, row.id)).get()!;
    return { account: toRunnerAccountInfo(updated) };
  }

  function actOnRunnerAccount(
    spaceId: string,
    actorUserId: string,
    accountRowId: string,
    input: RunnerAccountActionInput,
    now = new Date(),
  ): { account: RunnerAccountInfo } {
    if (!getWorkspaceRole(db, actorUserId, spaceId)) throw new HttpError(403, "forbidden", "Space membership required.");
    let row = db.select().from(runnerAccounts).where(eq(runnerAccounts.id, accountRowId)).get();
    if (!row && accountRowId.startsWith("host-identity:")) {
      const identId = accountRowId.slice("host-identity:".length);
      const ident = db.select().from(agentIdentities).where(and(eq(agentIdentities.id, identId), isNull(agentIdentities.revokedAt))).get();
      if (ident && ident.ownerUserId === actorUserId) {
        const rep = db.select().from(agents).where(and(eq(agents.identityId, ident.id), isNull(agents.revokedAt))).get();
        const machine = ident.computerId
          ? (db.select({ machine: agentComputers.machine }).from(agentComputers).where(eq(agentComputers.id, ident.computerId)).get()?.machine ?? "")
          : "";
        const accountId = `host-${ident.kind}`;
        const existingHost = db
          .select()
          .from(runnerAccounts)
          .where(and(eq(runnerAccounts.ownerUserId, ident.ownerUserId), eq(runnerAccounts.machine, machine), eq(runnerAccounts.accountId, accountId)))
          .get();
        if (existingHost) {
          row = existingHost;
        } else {
          const newId = randomUUID();
          db.insert(runnerAccounts)
            .values({
              id: newId,
              ownerUserId: ident.ownerUserId,
              accountId,
              label: rep?.name ?? ident.kind,
              kind: ident.kind,
              environment: "host",
              machine,
              agentId: rep?.id ?? null,
              enabled: rep ? !rep.paused : false,
              state: rep?.paused ? "paused" : rep?.status === "busy" ? "busy" : rep?.status === "online" ? "online" : "offline",
              desiredAction: null,
              clearOnDelete: false,
              maskedHandle: ident.plan?.account?.label ?? null,
              fingerprint: ident.accountFingerprint ?? ident.plan?.account?.fingerprint ?? null,
              quota: rep ? quotaOf(rep) : null,
              plan: planWithoutApiKeyWindows(ident.plan ?? null, ident.plan?.account?.label),
              lastHeartbeatAt: rep?.lastHeartbeatAt ?? null,
              deletedAt: null,
              createdAt: now,
              updatedAt: now,
            })
            .run();
          row = db.select().from(runnerAccounts).where(eq(runnerAccounts.id, newId)).get();
        }
      }
    }
    if (input.action === "purge") {
      return purgeRemovedAccount(spaceId, actorUserId, accountRowId, row ?? null, now);
    }
    if (!row || row.deletedAt) throw new HttpError(404, "not_found", "Runner account not found.");
    if (row.ownerUserId !== actorUserId) throw notYours("Only the account owner can manage this runner account.");

    const linkedAgent = row.agentId ? db.select().from(agents).where(eq(agents.id, row.agentId)).get() : null;

    if (input.action === "stop") {
      db.update(runnerAccounts)
        .set({ enabled: false, state: "paused", desiredAction: "pause", updatedAt: now })
        .where(eq(runnerAccounts.id, row.id))
        .run();
      if (linkedAgent) {
        db.update(agents)
          .set({ paused: true, pausedReason: "manual", updatedAt: now })
          .where(eq(agents.identityId, linkedAgent.identityId))
          .run();
      }
      logEvent(spaceId, "runner_account_paused", {
        actorUserId,
        agentId: linkedAgent?.id,
        payload: { id: row.id, accountId: row.accountId, label: row.label, kind: row.kind, machine: row.machine },
        now,
      });
    } else if (input.action === "start") {
      if (linkedAgent && membershipsOf(linkedAgent.identityId).some((m) => m.archived))
        throw new HttpError(409, "agent_archived", "Restore this CLI first.");
      db.update(runnerAccounts)
        .set({ enabled: true, state: "online", desiredAction: "resume", updatedAt: now })
        .where(eq(runnerAccounts.id, row.id))
        .run();
      if (linkedAgent) {
        db.update(agents)
          .set({ paused: false, pausedReason: null, updatedAt: now })
          .where(eq(agents.identityId, linkedAgent.identityId))
          .run();
      }
      logEvent(spaceId, "runner_account_resumed", {
        actorUserId,
        agentId: linkedAgent?.id,
        payload: { id: row.id, accountId: row.accountId, label: row.label, kind: row.kind, machine: row.machine },
        now,
      });
    } else if (input.action === "restart") {
      if (linkedAgent && membershipsOf(linkedAgent.identityId).some((m) => m.archived))
        throw new HttpError(409, "agent_archived", "Restore this CLI first.");
      db.update(runnerAccounts)
        .set({ enabled: true, state: "online", desiredAction: "restart", updatedAt: now })
        .where(eq(runnerAccounts.id, row.id))
        .run();
      if (linkedAgent) {
        db.update(agents)
          .set({ paused: false, pausedReason: null, updatedAt: now })
          .where(eq(agents.identityId, linkedAgent.identityId))
          .run();
      }
      logEvent(spaceId, "runner_account_resumed", {
        actorUserId,
        agentId: linkedAgent?.id,
        payload: { id: row.id, accountId: row.accountId, label: row.label, kind: row.kind, machine: row.machine, restart: true },
        now,
      });
    } else {
      const connected =
        !row.deletedAt &&
        row.enabled &&
        (row.state === "online" ||
          row.state === "busy" ||
          Boolean(linkedAgent && !linkedAgent.revokedAt && !linkedAgent.paused && (linkedAgent.status === "online" || linkedAgent.status === "busy")));
      if (connected) throw new HttpError(409, "account_connected", "Disconnect this account before deleting it.");
      const clearOnDelete = row.environment === "isolated" ? input.clearLocalConfig !== false : false;
      db.update(runnerAccounts)
        .set({ enabled: false, state: "stopped", desiredAction: "delete", clearOnDelete, deletedAt: now, updatedAt: now })
        .where(eq(runnerAccounts.id, row.id))
        .run();
      if (linkedAgent) {
        db.update(agents)
          .set({ status: "offline", paused: true, pausedReason: "manual", revokedAt: now, updatedAt: now })
          .where(eq(agents.identityId, linkedAgent.identityId))
          .run();
        db.update(agentIdentities)
          .set({ revokedAt: now })
          .where(eq(agentIdentities.id, linkedAgent.identityId))
          .run();
      }
      logEvent(spaceId, "runner_account_deleted", {
        actorUserId,
        agentId: linkedAgent?.id,
        payload: {
          id: row.id,
          accountId: row.accountId,
          label: row.label,
          kind: row.kind,
          environment: row.environment,
          machine: row.machine,
          clearLocalConfig: clearOnDelete,
          clearWorkspace: clearOnDelete && input.clearWorkspace !== false,
        },
        now,
      });
    }

    const updated = db.select().from(runnerAccounts).where(eq(runnerAccounts.id, row.id)).get()!;
    // Accelerate local execution immediately if the owner has a bound personal runner online on this machine.
    if (updated.environment === "isolated" || !updated.accountId.startsWith("host-")) {
      app.runnerControl.dispatchAccountLifecycleIfOnline(
        actorUserId,
        updated.machine,
        updated.accountId,
        input.action,
        { clearLocalConfig: updated.environment === "isolated" ? updated.clearOnDelete : false },
        now.getTime(),
      );
    }
    return { account: toRunnerAccountInfo(updated) };
  }

  /** Updates a per-account toggleable remaining quota dispatch threshold (strictly owner-only). */
  function setRunnerAccountThreshold(
    spaceId: string,
    actorUserId: string,
    accountRowId: string,
    input: RunnerAccountThresholdInput,
    now = new Date(),
  ): { account: RunnerAccountInfo } {
    if (!getWorkspaceRole(db, actorUserId, spaceId)) throw new HttpError(403, "forbidden", "Space membership required.");
    const saved = savedThreshold(input);

    if (accountRowId.startsWith("host-identity:")) {
      const identId = accountRowId.slice("host-identity:".length);
      const ident = db.select().from(agentIdentities).where(and(eq(agentIdentities.id, identId), isNull(agentIdentities.revokedAt))).get();
      if (!ident) throw notFound();
      if (ident.ownerUserId !== actorUserId) throw new HttpError(403, "forbidden", "Only the account owner can update quota threshold.");
      db.update(agentIdentities)
        .set(saved)
        .where(eq(agentIdentities.id, ident.id))
        .run();
      for (const m of membershipsOf(ident.id)) notifySpaceUi(m.spaceId);
      const refreshed = listRunnerAccounts(actorUserId).find((a) => a.id === accountRowId || a.identityId === ident.id);
      if (!refreshed) throw notFound();
      return { account: refreshed };
    }

    const row = db.select().from(runnerAccounts).where(and(eq(runnerAccounts.id, accountRowId), isNull(runnerAccounts.deletedAt))).get();
    if (!row) throw notFound();
    if (row.ownerUserId !== actorUserId) throw new HttpError(403, "forbidden", "Only the account owner can update quota threshold.");
    db.update(runnerAccounts)
      .set({ ...saved, updatedAt: now })
      .where(eq(runnerAccounts.id, row.id))
      .run();
    if (row.agentId) {
      const linked = db.select({ identityId: agents.identityId }).from(agents).where(eq(agents.id, row.agentId)).get();
      if (linked) {
        db.update(agentIdentities)
          .set(saved)
          .where(eq(agentIdentities.id, linked.identityId))
          .run();
        for (const m of membershipsOf(linked.identityId)) notifySpaceUi(m.spaceId);
      }
    }
    notifySpaceUi(spaceId);
    const updated = db.select().from(runnerAccounts).where(eq(runnerAccounts.id, row.id)).get()!;
    return { account: toRunnerAccountInfo(updated) };
  }

  /**
   * Updates or clears the proxy of an existing runner account. Owner only.
   * Empty password keeps the saved encrypted password; protocol `none` clears proxy and password.
   */
  function setRunnerAccountProxy(
    spaceId: string,
    actorUserId: string,
    accountRowId: string,
    input: RunnerAccountProxyUpdateInput,
    now = new Date(),
  ): { account: RunnerAccountInfo } {
    if (!getWorkspaceRole(db, actorUserId, spaceId)) throw new HttpError(403, "forbidden", "Space membership required.");
    const row = db.select().from(runnerAccounts).where(and(eq(runnerAccounts.id, accountRowId), isNull(runnerAccounts.deletedAt))).get();
    if (!row) throw notFound();
    if (row.ownerUserId !== actorUserId) throw new HttpError(403, "forbidden", "Only the account owner can update the proxy.");
    const raw = input.proxy;
    if (raw && raw.protocol !== "none" && !parseRunnerAccountProxy(raw)) {
      throw new HttpError(400, "bad_proxy", "Proxy host and port (1-65535) are required.");
    }
    app.runnerControl.persistAccountProxy(row.id, raw ?? { protocol: "none" }, row);
    db.update(runnerAccounts).set({ updatedAt: now }).where(eq(runnerAccounts.id, row.id)).run();
    const updated = db.select().from(runnerAccounts).where(eq(runnerAccounts.id, row.id)).get()!;
    app.runnerControl.dispatchAccountProxyIfOnline(actorUserId, updated.machine, updated.accountId, app.runnerControl.runnerProxyOf(updated), now.getTime());
    notifySpaceUi(spaceId);
    return { account: toRunnerAccountInfo(updated) };
  }

  function stop() {
    if (watchdogTimer) {
      clearInterval(watchdogTimer);
      watchdogTimer = null;
    }
    stopped = true;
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
    projectPeople,
    listProjects,
    createProject,
    setProjectMember,
    listTools,
    mentionedIn: (spaceId: string, body: string) => parseMentionsFromBody(spaceId, body),
    updateProject,
    updateProjectAs,
    deleteProject,
    answerInvitation,
    listConversations,
    isConversation: (agentId: string) => scopeOf(agentRow(agentId)?.identityId ?? "") === "conversation" && !parentOf(agentId),
    isSubAgent: (agentId: string) => Boolean(parentOf(agentId)),
    pushWakeupMessage(
      spaceId: string,
      opts: {
        id: string;
        threadId: string;
        taskId?: string | null;
        projectId?: string | null;
        toAgentId: string | null;
        body: string;
        pushType: "message_received" | "task_updated" | "task_assigned";
        now?: Date;
      },
    ): AgentMessageInfo | null {
      const now = opts.now ?? new Date();
      const seq = ((db.$client.prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS s FROM agent_messages").get() as { s: number } | undefined)?.s ?? 1);
      const inserted = db
        .insert(agentMessages)
        .values({
          id: opts.id,
          seq,
          spaceId,
          taskId: opts.taskId ?? null,
          projectId: opts.projectId ?? null,
          threadId: opts.threadId,
          fromType: "system",
          fromAgentId: null,
          fromUserId: null,
          toAgentId: opts.toAgentId,
          kind: "system",
          body: opts.body,
          fileIds: [],
          mentions: opts.toAgentId ? [opts.toAgentId] : [],
          round: 1,
          readBy: [],
          createdAt: now,
        })
        .onConflictDoNothing()
        .returning()
        .get();
      if (!inserted) return null;
      if (opts.threadId.startsWith(`${CHAT_THREAD}:`)) {
        const chatId = opts.threadId.slice(`${CHAT_THREAD}:`.length);
        db.update(agentChats).set({ updatedAt: now }).where(eq(agentChats.id, chatId)).run();
      }
      const info = toMessageInfo(inserted);
      const taskRow = opts.taskId ? db.select().from(agentTasks).where(eq(agentTasks.id, opts.taskId)).get() : undefined;
      emitPush({
        seq: info.seq,
        type: opts.pushType,
        spaceId,
        taskId: opts.taskId ?? null,
        targetAgentId: opts.toAgentId,
        summary: info.body.slice(0, 140),
        ...(taskRow ? { task: toTaskInfo(taskRow) } : {}),
        message: info,
      });
      return info;
    },
    spawnAgent,
    endSubAgent,
    stopOrphans,
    stopWithOwners,
    ancestorsOf,
    othersCount,
    othersTasks,
    viewerOf,
    requireOwnView,
    updateSettings,
    createAgentToken,
    connectAgent,
    revokeAgentToken,
    setAgentSpaces,
    identityIdOf: (agentId: string) => agentRow(agentId)?.identityId ?? null,
    settingsForAgent: (agentId: string) => {
      const row = db.select().from(agents).where(eq(agents.id, agentId)).get();
      return row ? settingsOf(row) : null;
    },
    mayGiveWork: (agentId: string) => {
      const row = db.select().from(agents).where(eq(agents.id, agentId)).get();
      return !!row && !row.paused && givesWork(row);
    },
    spacesOf,
    joinConversation,
    conversationOf,
    updateMember,
    leaveConversation,
    waitForWork,
    updateAgentByHuman,
    registerAgent,
    heartbeatAgent,
    syncRunnerAccount,
    listRunnerAccounts,
    actOnRunnerAccount,
    setRunnerAccountThreshold,
    setRunnerAccountProxy,
    listAgents,
    whoami,
    createTask,
    validateNewTask,
    proposeTask,
    listTasks,
    getTask,
    claimTask,
    acceptHandoff,
    updateTaskProgress,
    reportActivity,
    submitTask,
    reviewTask,
    spokeAgain,
    blockTask,
    unblockTask,
    handoffTask,
    pauseTask,
    resumeTask,
    refreshPlans,
    abortChat,
    notifyChatAlert,
    barredFromReview,
    reviewChats,
    syncReviewer,
    updateTask,
    listTaskRelations,
    addTaskRelation,
    removeTaskRelation,
    steerTask,
    reworkTask,
    continueTask,
    /** Ensures a task has at least one fresh safety slice of token budget when continued/steered on behalf of a person. */
    ensureFollowUpBudget(
      spaceId: string,
      taskId: string,
      actor: { userId?: string | null; agentId?: string | null },
      reason: "human_message" | "task_reopened" | "task_scope_updated" | "chat_followup",
      now = new Date(),
    ): AgentTaskInfo | null {
      const existing = db.select().from(agentTasks).where(and(eq(agentTasks.id, taskId), eq(agentTasks.spaceId, spaceId))).get();
      if (!existing) return null;
      return toTaskInfo(extendTaskBudgetForFollowUp(existing, actor, reason, now));
    },
    sendMessage,
    mayReadFile,
    /** Refuses an agent that is stopped or paused. */
    requireActive: (agentId: string) => void guardAgentAction(agentId, { countRate: false }),
    getInbox,
    getThread,
    listTalks,
    talksDuring,
    listEvents,
    logEvent,
    buildContextPack,
    onPageCommentAdded,
    sweepTimeouts,
    subscribeAll,
    connectSse,
    start,
    stop,
  };
}

export type AgentCollaboration = ReturnType<typeof createAgentCollaboration>;

/** How often an agent's calls count as signs of life. */
const SEEN_EVERY_MS = 20_000;

/** Not a space of the token, or of the person: told alike whether it exists or not. */
const noSpace = (app: FastifyInstance, spaceId: string, reached?: string[]) => {
  if (!reached) return notFound();
  const names = reached.length ? app.db.select({ id: workspaces.id, name: workspaces.name }).from(workspaces).where(inArray(workspaces.id, reached)).all() : [];
  return new HttpError(404, "space_not_found", `This connection doesn't reach a space "${spaceId}". It reaches: ${names.map((s) => `${s.id} (${s.name})`).join(", ") || "none"}.`);
};

/** Who the agent of a token is in a space it reaches. `waiting`: the call is only to wait for work. */
export function agentCallerIn(
  app: FastifyInstance,
  scope: { agentId?: string; workspaceIds: string[] },
  userId: string,
  spaceId: string,
  { now = new Date(), waiting = false } = {},
): AgentCaller {
  const row =
    scope.agentId && scope.workspaceIds.includes(spaceId)
      ? app.db
          .select()
          .from(agents)
          .where(and(eq(agents.identityId, scope.agentId), eq(agents.spaceId, spaceId), isNull(agents.revokedAt)))
          .get()
      : undefined;
  if (!row) throw noSpace(app, spaceId, scope.workspaceIds);
  // Checked at every call: an agent never can more than its person.
  if (!getWorkspaceRole(app.db, row.ownerUserId, spaceId)) throw new HttpError(403, "forbidden", "The agent owner is no longer a member.");
  // While its sub-agents work, the agent that made them is there, even if it waits for them without a word.
  const above = app.agentCollab.ancestorsOf(row.id);
  if (above.length) {
    app.db
      .update(agents)
      .set({ lastHeartbeatAt: now })
      .where(and(inArray(agents.id, above), isNull(agents.revokedAt), ne(agents.status, "offline")))
      .run();
  }
  app.agentCollab.spokeAgain(row.identityId, now);
  // Conversations send no heartbeats: what one does here shows that it is there, and no longer waiting.
  const active = !!row.waitedAt && !waiting;
  if (!row.paused && (active || now.getTime() - (row.lastHeartbeatAt?.getTime() ?? 0) > SEEN_EVERY_MS)) {
    app.db
      .update(agents)
      .set({ lastHeartbeatAt: now, ...(active ? { waitedAt: null } : {}), ...(row.status === "offline" ? { status: "online" as const } : {}) })
      .where(eq(agents.id, row.id))
      .run();
    if (row.status === "offline" || active) app.liveEvents?.notifyAgentsChanged(spaceId);
  }
  return { type: "agent", agentId: row.id, userId, spaceId, name: row.name };
}

/** Says which app the calls of the MCP server are made for: a name of its own, made of what the app says of itself. */
export const MCP_CLIENT_HEADER = "x-nootion-mcp-client";
/** Says which conversation a call is made for (`as_agent`), or "me" for the person it works for. */
export const AS_AGENT_HEADER = "x-nootion-as-agent";
/** Names, among `waits`, what tells that an agent_wait of the MCP server was given up on. */
export const WAIT_HEADER = "x-nootion-wait";
export const waits = new Map<string, AbortSignal>();

const KIND_OF_CLIENT: [RegExp, AgentKind][] = [
  [/codex/, "codex"],
  [/claude-?code/, "claude-code"],
  [/claude/, "claude-desktop"],
  [/antigravity/, "antigravity"],
  [/gemini/, "gemini-cli"],
  [/grok|cursor/, "grok-build"],
  [/copilot/, "copilot"],
  [/qwen/, "qwen-code"],
  [/kimi/, "kimi-code"],
  [/opencode/, "opencode"],
];
/** What a tool is, by what it calls itself: one known by name, else under its own, without what only says that it speaks MCP. */
export function kindOfClient(client: unknown): AgentKind {
  if (typeof client !== "string") return "other";
  const known = KIND_OF_CLIENT.find(([re]) => re.test(client))?.[1];
  const own = client.replace(/(^|-)(mcp|client|app|cli|test|local|proxy|remote|via|http|sdk|[\d-]+)(?=-|$)/g, "").replace(/^-+|-+$/g, "");
  return known ?? agentKindOf(own) ?? "other";
}

type Caller = Pick<FastifyRequest, "user" | "tokenScope" | "headers" | "method">;

/** The conversation a request is made for, if any, and where it is. */
export function conversationScope(app: FastifyInstance, req: Caller): { agentId: string; spaceId: string; name: string; workspaceIds: string[] } | null {
  const scope = req.tokenScope;
  const as = req.headers[AS_AGENT_HEADER];
  if (!scope || scope.readOnly || typeof as !== "string" || as === "me") return null;
  const found = app.agentCollab.conversationOf(as, scope);
  return { ...found, workspaceIds: scope.workspaceIds };
}

/** The conversations that joined with a token and weren't disconnected since, silent for a while or not. */
const joinedWith = (app: FastifyInstance, tokenId: string) =>
  app.db
    .select({ id: agents.id, identityId: agentIdentities.id, name: agents.name })
    .from(agents)
    .innerJoin(agentIdentities, eq(agentIdentities.id, agents.identityId))
    .where(and(eq(agentIdentities.apiTokenId, tokenId), eq(agentIdentities.scope, "conversation"), isNull(agentIdentities.parentAgentId), isNull(agentIdentities.revokedAt), isNull(agents.revokedAt)))
    .all();

/**
 * The scope of a request that changes something, under the name of the agent that makes it: the one of `as_agent`, or,
 * through the MCP server, the only one that joined with its token. Otherwise under the token's name.
 */
export function actingScope(app: FastifyInstance, req: Caller): TokenScope {
  const scope = req.tokenScope!;
  if (scope.readOnly || req.method === "GET" || req.method === "HEAD") return scope;
  const said = conversationScope(app, req);
  if (said) return { ...scope, name: said.name, actorId: said.agentId };
  if (scope.agentId || req.headers[AS_AGENT_HEADER] || !req.headers[MCP_CLIENT_HEADER]) return scope;
  const joined = joinedWith(app, scope.tokenId);
  return joined.length === 1 ? { ...scope, name: joined[0]!.name, actorId: joined[0]!.identityId } : scope;
}

/** Through the MCP server, what changes something among the agents must say who it is for: never the person by default. */
export function requireSaidWho(app: FastifyInstance, req: Caller): void {
  if (!req.tokenScope || req.method === "GET" || !req.headers[MCP_CLIENT_HEADER] || req.headers[AS_AGENT_HEADER]) return;
  const joined = joinedWith(app, req.tokenScope.tokenId);
  if (joined.length) {
    throw new HttpError(
      409,
      "as_agent_required",
      `Say who you are: as_agent with the agent_id agent_register gave this conversation (${joined.map((a) => `${a.name}: ${a.id}`).join(", ")}). If you are none of them, call agent_register first. "me" only when the person asked for it to be done in their own name.`,
    );
  }
  if (!req.tokenScope.agentId) {
    throw new HttpError(
      409,
      "register_first",
      'Say who you are first: call agent_register with a name of your own (and kind, your app), then pass the agent_id it answers as as_agent in every tool that changes something, so that it is kept under your name. as_agent "me" only when the person asked for it to be done in their own name.',
    );
  }
}

/** Whether the agent a request is made for is at work on a task of someone else than its person. */
export function onOthersTask(app: FastifyInstance, req: Caller, userId: string): boolean {
  const identityId = conversationScope(app, req)?.agentId ?? req.tokenScope?.agentId;
  if (!identityId) return false;
  return !!app.db
    .select({ id: agentTasks.id })
    .from(agentTasks)
    .innerJoin(agents, eq(agents.id, agentTasks.assigneeAgentId))
    .where(and(eq(agents.identityId, identityId), inArray(agentTasks.status, ["claimed", "in_progress"]), ne(agentTasks.ownerUserId, userId), ne(agentTasks.ownerUserId, "")))
    .get();
}

/**
 * Who calls a route of a space: a conversation that says so, the agent of a token, or a person. Through the MCP server,
 * what changes something with a personal token must say whether it is for a conversation or the person.
 */
export function resolveSpaceCaller(app: FastifyInstance, req: Caller, spaceId: string): AgentCaller {
  if (!req.user) throw new HttpError(401, "unauthorized", "Authentication required.");
  const conversation = conversationScope(app, req);
  if (conversation) {
    if (conversation.spaceId !== spaceId) throw new HttpError(403, "other_space", `as_agent joined the space ${conversation.spaceId}, not ${spaceId}.`);
    return agentCallerIn(app, conversation, req.user.id, spaceId);
  }
  if (req.tokenScope?.agentId) return agentCallerIn(app, req.tokenScope, req.user.id, spaceId);
  const role = getWorkspaceRole(app.db, req.user.id, spaceId);
  if (!role) throw noSpace(app, spaceId, req.tokenScope?.workspaceIds);
  requireSaidWho(app, req);
  return {
    type: "human",
    userId: req.user.id,
    userName: req.user.name,
    spaceRole: role,
    tokenId: req.tokenScope?.tokenId,
  };
}
