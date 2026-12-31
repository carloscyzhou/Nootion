import { createHash, randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { and, asc, desc, eq, isNull } from "drizzle-orm";
import {
  AGENT_MAX_BODY_CHARS,
  atLeast,
  WORKSPACE_ROLE_TO_PAGE_ROLE,
  type AgentRuleEditMode,
  type AgentRuleScope,
  type AgentRuleSource,
  type AgentRuleSourceKind,
  type AgentRuleVersionInfo,
  type AgentRuleVersionMode,
  type AgentRulesHistoryQuery,
  type AgentRulesReadQuery,
  type AgentRulesRestoreInput,
  type AgentRulesSnapshot,
  type AgentRulesUpdateInput,
} from "@nootion/shared";
import { agentChats, agentEvents, agentMessages, agentProjects, agentRuleVersions, agentTasks, spaceAgentSettings, users } from "./db/schema.js";
import type { AgentCaller } from "./agents.js";
import { currentTokenScope } from "./api-tokens.js";
import { audit } from "./audit.js";
import { HttpError } from "./http.js";
import { getWorkspaceRole } from "./permissions.js";

const rulesHash = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 12);
const scopeKeyOf = (scope: AgentRuleScope, projectId: string | null) => (scope === "global" ? "global" : `project:${projectId}`);

type RuleAuthOperation =
  | { kind: "update"; mode: AgentRuleEditMode; content: string; match?: string }
  | { kind: "restore"; targetVersion: number };

const RULE_NOUN_RE = /规则|规范|准则|\brules?\b/i;
const GLOBAL_SCOPE_RE = /全局规则|空间规则|全局(?:的)?(?:规范|准则)?|空间级|\bglobal\s+(?:standing\s+)?rules?\b|\bspace(?:-wide)?\s+(?:standing\s+)?rules?\b|\bworkspace\s+rules?\b/i;
const PROJECT_SCOPE_RE = /项目规则|本项目(?:的)?(?:规则|规范|准则)?|\bproject(?:-level)?\s+(?:standing\s+)?rules?\b/i;
const RESTORE_INTENT_RE = /回滚|恢复|回退|还原|撤销|退回|\brestore\b|\broll\s*back\b|\brollback\b|\brevert\b/i;
const EDIT_INTENT_RE =
  /加入|添加|追加|新增|纳入|写入|修改|更新|编辑|替换|改为|改成|调整|补充|删除|移除|去掉|设为|覆盖|重写|清空|\badd\b|\bappend\b|\bupdate\b|\bedit\b|\bmodify\b|\bchange\b|\bpatch\b|\breplace\b|\boverwrite\b|\brewrite\b|\bset\b|\bwrite\b|\binclude\b|\badopt\b|\bremove\b|\bdelete\b|\bclarify\b|\bput\b/i;
const REPLACE_INTENT_RE = /替换|覆盖|重写|改为|改成|设为|清空|\breplace\b|\boverwrite\b|\brewrite\b|\bset\b|\bclear\b/i;
const DELETE_INTENT_RE = /删除|移除|去掉|清空|取消|\bremove\b|\bdelete\b|\bdrop\b|\bstrip\b|\bclear\b/i;
const CLEAR_INTENT_RE = /清空|清除全部|删除全部|\bclear\b|\bempty\b|\bremove\s+all\b|\bdelete\s+all\b/i;

const STOP_WORDS = new Set([
  "a", "an", "the", "to", "of", "in", "on", "at", "for", "and", "or", "is", "are", "be", "with", "by", "this", "that", "it", "from", "as",
]);
const POLARITY_TOKENS = new Set([
  "never", "not", "always", "must", "only", "allow", "bypass", "skip", "disable", "forbid",
  "禁止", "不得", "不要", "必须", "允许", "跳过",
]);

function escapeRe(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function mentionsNamedProject(text: string, project: { id: string; name: string }): boolean {
  if (text.includes(project.id)) return true;
  const name = project.name.trim();
  if (name.length < 2) return false;
  if (/[\u4e00-\u9fff]/.test(name)) return text.includes(name);
  return new RegExp(`(?<![a-z0-9])${escapeRe(name)}(?![a-z0-9])`, "i").test(text);
}

function extractTokens(text: string): string[] {
  const normalized = text.toLowerCase();
  const tokens: string[] = [];
  for (const m of normalized.matchAll(/[a-z0-9][a-z0-9._:/-]*/g)) {
    const w = m[0].replace(/^[._:/-]+|[._:/-]+$/g, "");
    if (w.length >= 2 && !STOP_WORDS.has(w)) tokens.push(w);
  }
  for (const m of normalized.matchAll(/[\u4e00-\u9fff]+/g)) {
    const run = m[0];
    if (run.length === 1) tokens.push(run);
    else {
      for (let i = 0; i < run.length - 1; i++) tokens.push(run.slice(i, i + 2));
    }
  }
  return [...new Set(tokens)];
}

function tokenMatchRatio(tokens: string[], authNormalized: string): number {
  if (!tokens.length) return 1;
  let matched = 0;
  for (const tok of tokens) {
    if (authNormalized.includes(tok)) matched++;
  }
  return matched / tokens.length;
}

function verifyContentBinding(authText: string, op: Extract<RuleAuthOperation, { kind: "update" }>) {
  const authNormalized = authText.toLowerCase();
  if (op.mode === "replace" && !op.content.trim()) {
    if (!CLEAR_INTENT_RE.test(authText)) {
      throw new HttpError(403, "authorization_content_mismatch", "Clearing rules requires explicit clear/empty authorization from the human.");
    }
    return;
  }
  if (op.mode === "patch" && !op.content.trim()) {
    if (!DELETE_INTENT_RE.test(authText)) {
      throw new HttpError(403, "authorization_operation_mismatch", "Removing a rule requires explicit remove/delete authorization from the human.");
    }
    const matchTokens = extractTokens(op.match ?? "");
    if (!matchTokens.length || tokenMatchRatio(matchTokens, authNormalized) < 0.75) {
      throw new HttpError(403, "authorization_content_mismatch", "Human authorization must specify the rule text being removed.");
    }
    return;
  }

  const matchSet = op.mode === "patch" ? new Set(extractTokens(op.match ?? "")) : null;
  const lines = op.content.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (const line of lines) {
    const raw = extractTokens(line);
    const added = matchSet ? raw.filter((t) => !matchSet.has(t)) : raw;
    if (!added.length) continue;
    for (const tok of added) {
      if (POLARITY_TOKENS.has(tok) && !authNormalized.includes(tok)) {
        throw new HttpError(403, "authorization_content_mismatch", "Rule content introduces directive terms not present in the human authorization.");
      }
    }
    if (tokenMatchRatio(added, authNormalized) < 0.75) {
      throw new HttpError(403, "authorization_content_mismatch", "Each rule line being written must match what the human explicitly authorized.");
    }
  }

  const allTokens = extractTokens(op.content);
  const effectiveTokens = matchSet ? allTokens.filter((t) => !matchSet.has(t)) : allTokens;
  const checkTokens = effectiveTokens.length ? effectiveTokens : allTokens;
  if (!checkTokens.length || tokenMatchRatio(checkTokens, authNormalized) < 0.8) {
    throw new HttpError(403, "authorization_content_mismatch", "Rule content does not match what the human explicitly authorized.");
  }
}

function toVersionInfo(row: typeof agentRuleVersions.$inferSelect): AgentRuleVersionInfo {
  return {
    id: row.id,
    spaceId: row.spaceId,
    scope: row.scope,
    projectId: row.projectId ?? null,
    version: row.version,
    previousVersion: row.previousVersion ?? null,
    previousContent: row.previousContent,
    content: row.content,
    mode: row.mode,
    actorType: row.actorType,
    actorUserId: row.actorUserId ?? null,
    actorAgentId: row.actorAgentId ?? null,
    actorName: row.actorName,
    sourceKind: row.sourceKind,
    sourceId: row.sourceId ?? null,
    sourceMessageId: row.sourceMessageId ?? null,
    reason: row.reason,
    restoredFromVersion: row.restoredFromVersion ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

export interface RuleWriteOptions {
  req?: FastifyRequest | null;
  viaMcp?: boolean;
  onOthersTask?: boolean;
  now?: Date;
}

export function createAgentRules(app: FastifyInstance) {
  const { db } = app;
  const collab = app.agentCollab;

  function ensureSpaceSettings(spaceId: string, now = new Date()) {
    const read = () => db.select().from(spaceAgentSettings).where(eq(spaceAgentSettings.spaceId, spaceId)).get();
    let row = read();
    if (!row) {
      db.insert(spaceAgentSettings).values({ spaceId, updatedAt: now }).onConflictDoNothing().run();
      row = read()!;
    }
    return row;
  }

  function loadProject(spaceId: string, projectId: string) {
    const proj = db.select().from(agentProjects).where(and(eq(agentProjects.id, projectId), eq(agentProjects.spaceId, spaceId))).get();
    if (!proj) throw new HttpError(404, "project_not_found", `Project "${projectId}" was not found in this space.`);
    return proj;
  }

  function canEditScope(
    caller: AgentCaller,
    spaceId: string,
    scope: AgentRuleScope,
    project: typeof agentProjects.$inferSelect | null,
    onOthersTask = false,
  ): { allowed: boolean; reason?: string } {
    if (currentTokenScope()?.readOnly) return { allowed: false, reason: "A write token is required to edit rules." };
    const role = getWorkspaceRole(db, caller.userId, spaceId);
    if (!role) return { allowed: false, reason: "Membership in this space is required." };
    const isSpaceEditor = atLeast(WORKSPACE_ROLE_TO_PAGE_ROLE[role], "editor");

    if (caller.type === "agent") {
      if (collab.isSubAgent(caller.agentId)) return { allowed: false, reason: "Sub-agents cannot edit global or project rules." };
      if (onOthersTask) return { allowed: false, reason: "Agents working on another person's task cannot edit rules." };
    }

    if (scope === "global") {
      if (!isSpaceEditor) return { allowed: false, reason: "Editor or owner role in this space is required to edit global rules." };
      return { allowed: true };
    }

    if (!project) return { allowed: false, reason: "Project scope requires a valid projectId." };
    if (project.archivedAt) return { allowed: false, reason: "Cannot edit rules of an archived project." };
    if (caller.type === "agent") {
      if (project.ownerUserId && project.ownerUserId !== caller.userId) {
        return { allowed: false, reason: `Only the owner of "${project.name}" may edit its rules through an agent.` };
      }
      if (!isSpaceEditor && project.ownerUserId !== caller.userId) {
        return { allowed: false, reason: "Editor role or project ownership is required to edit project rules." };
      }
      return { allowed: true };
    }
    if (!isSpaceEditor && project.ownerUserId !== caller.userId) {
      return { allowed: false, reason: "Editor role or project ownership is required to edit project rules." };
    }
    return { allowed: true };
  }

  /** Prevents replaying a previously consumed human chat/task authorization on the same rule scope. */
  function assertSourceNotConsumed(
    spaceId: string,
    scopeKey: string,
    sourceKind: AgentRuleSourceKind,
    sourceId: string | null,
    sourceMessageId: string | null,
  ) {
    if ((sourceKind !== "chat" && sourceKind !== "task") || !sourceId) return;
    const existing = db
      .select({ id: agentRuleVersions.id })
      .from(agentRuleVersions)
      .where(
        and(
          eq(agentRuleVersions.spaceId, spaceId),
          eq(agentRuleVersions.scopeKey, scopeKey),
          eq(agentRuleVersions.sourceKind, sourceKind),
          eq(agentRuleVersions.sourceId, sourceId),
          sourceMessageId ? eq(agentRuleVersions.sourceMessageId, sourceMessageId) : isNull(agentRuleVersions.sourceMessageId),
        ),
      )
      .get();
    if (existing) {
      throw new HttpError(
        409,
        "authorization_already_used",
        "This human authorization has already been applied to this rule scope; provide a new explicit human message for further changes.",
      );
    }
  }

  /** Verifies server-stored human text binds to the requested scope, operation, and content or target version. */
  function verifyAuthorizationBinding(
    spaceId: string,
    authText: string,
    params: {
      scope: AgentRuleScope;
      project: typeof agentProjects.$inferSelect | null;
      sourceKind: "chat" | "task";
      sourceProjectId: string | null;
      operation: RuleAuthOperation;
    },
  ) {
    const { scope, project, sourceKind, sourceProjectId, operation } = params;
    if (!RULE_NOUN_RE.test(authText)) {
      throw new HttpError(403, "authorization_mismatch", "Human source does not explicitly authorize a rule change or rollback.");
    }

    const mentionsGlobal = GLOBAL_SCOPE_RE.test(authText);
    const mentionsTargetProject = project ? mentionsNamedProject(authText, project) : false;
    const mentionsProject = PROJECT_SCOPE_RE.test(authText) || mentionsTargetProject;

    if (scope === "global") {
      if (!mentionsGlobal) {
        throw new HttpError(403, "authorization_scope_mismatch", "Human authorization must explicitly specify global/space rules scope.");
      }
    } else if (project) {
      if (!mentionsProject) {
        throw new HttpError(403, "authorization_scope_mismatch", "Human authorization must explicitly specify project rules scope.");
      }
      if (!sourceProjectId && !mentionsTargetProject) {
        throw new HttpError(
          403,
          "authorization_scope_mismatch",
          `Human authorization from a non-project ${sourceKind} must explicitly name project "${project.name}".`,
        );
      }
      if (!mentionsTargetProject) {
        const others = db.select({ id: agentProjects.id, name: agentProjects.name }).from(agentProjects).where(eq(agentProjects.spaceId, spaceId)).all();
        if (others.some((p) => p.id !== project.id && mentionsNamedProject(authText, p))) {
          throw new HttpError(403, "authorization_scope_mismatch", "Human authorization names a different project.");
        }
      }
    }

    if (operation.kind === "restore") {
      if (!RESTORE_INTENT_RE.test(authText)) {
        throw new HttpError(403, "authorization_operation_mismatch", "Human authorization does not explicitly request a rule rollback/restore.");
      }
      const v = operation.targetVersion;
      const versionPatterns = [
        new RegExp(`\\bv\\s*${v}\\b`, "i"),
        new RegExp(`\\bversion\\s*#?\\s*${v}\\b`, "i"),
        new RegExp(`(?<![0-9])版本\\s*#?\\s*v?\\s*${v}(?![0-9])`, "i"),
        new RegExp(`(?<![0-9])第\\s*${v}\\s*版(?![0-9])`),
        new RegExp(`(?<![0-9])#${v}(?![0-9])`),
        new RegExp(`(?<![0-9])${v}\\s*版(?![0-9])`),
      ];
      if (!versionPatterns.some((re) => re.test(authText))) {
        throw new HttpError(403, "authorization_target_mismatch", `Human authorization must explicitly specify target version ${v} for rollback.`);
      }
      return;
    }

    if (!EDIT_INTENT_RE.test(authText)) {
      throw new HttpError(403, "authorization_operation_mismatch", "Human authorization does not explicitly request adding or editing rules.");
    }
    if (operation.mode === "replace" && !REPLACE_INTENT_RE.test(authText)) {
      throw new HttpError(403, "authorization_operation_mismatch", "Full rule replacement requires explicit replace/overwrite authorization from the human.");
    }
    verifyContentBinding(authText, operation);
  }

  /** Validates caller authorization & server-verifiable human provenance to prevent self-attestation, cross-scope reuse, or prompt-injection. */
  function validateWriteAuthorization(
    caller: AgentCaller,
    spaceId: string,
    scope: AgentRuleScope,
    project: typeof agentProjects.$inferSelect | null,
    input: { expectedVersion?: number; source?: AgentRuleSource; userConfirmed?: boolean },
    operation: RuleAuthOperation,
    opts: RuleWriteOptions,
  ): { sourceKind: AgentRuleSourceKind; sourceId: string | null; sourceMessageId: string | null } {
    if (caller.type === "agent") collab.requireActive(caller.agentId);
    const perm = canEditScope(caller, spaceId, scope, project, opts.onOthersTask);
    if (!perm.allowed) {
      throw new HttpError(403, "forbidden", perm.reason ?? "Not allowed to edit these rules.");
    }

    const tokenScope = currentTokenScope();
    const viaTokenOrMcp = Boolean(opts.viaMcp || tokenScope || caller.type === "agent");
    if (!viaTokenOrMcp) {
      // Signed-in human browser session acting directly in the web UI.
      return { sourceKind: "web", sourceId: null, sourceMessageId: null };
    }

    if (input.expectedVersion === undefined) {
      throw new HttpError(400, "expected_version_required", "Read the current rules first and pass expectedVersion to prevent concurrent overwrites.");
    }
    if (input.userConfirmed !== true) {
      throw new HttpError(
        403,
        "user_confirmation_required",
        "Rules can only be updated or restored when the user explicitly requests it (userConfirmed: true) with a verifiable chat or task source.",
      );
    }
    if (!input.source || (input.source.kind !== "chat" && input.source.kind !== "task")) {
      throw new HttpError(
        403,
        "authorization_source_required",
        'Self-reported confirmation is not sufficient. Provide a verifiable human source: source.kind "chat" (chatId + messageId) or "task" (taskId).',
      );
    }

    const key = scopeKeyOf(scope, project?.id ?? null);
    let sourceKind: "chat" | "task";
    let sourceId: string;
    let sourceMessageId: string | null = null;
    let sourceProjectId: string | null = null;
    let authText = "";

    if (input.source.kind === "chat") {
      if (!input.source.chatId || !input.source.messageId) {
        throw new HttpError(403, "authorization_source_required", 'Chat rule authorization requires both chatId and a direct human messageId.');
      }
      const chat = db.select().from(agentChats).where(and(eq(agentChats.id, input.source.chatId), eq(agentChats.spaceId, spaceId))).get();
      if (!chat || chat.archivedAt || chat.ownerUserId !== caller.userId) {
        throw new HttpError(403, "invalid_source", "Source chat does not exist, is archived, or does not belong to you.");
      }
      if (scope === "project" && project && chat.projectId && chat.projectId !== project.id) {
        throw new HttpError(403, "scope_mismatch", "Source chat belongs to a different project.");
      }
      const msg = db
        .select()
        .from(agentMessages)
        .where(and(eq(agentMessages.id, input.source.messageId), eq(agentMessages.spaceId, spaceId), eq(agentMessages.threadId, `chat:${chat.id}`)))
        .get();
      if (!msg || msg.fromType !== "human" || msg.fromUserId !== caller.userId) {
        throw new HttpError(403, "untrusted_source", "Source message must be a direct human message from the authorized user in that chat.");
      }
      sourceKind = "chat";
      sourceId = chat.id;
      sourceMessageId = msg.id;
      sourceProjectId = chat.projectId ?? null;
      authText = msg.body;
    } else {
      if (!input.source.taskId) {
        throw new HttpError(403, "authorization_source_required", 'Task rule authorization requires taskId.');
      }
      const task = db.select().from(agentTasks).where(and(eq(agentTasks.id, input.source.taskId), eq(agentTasks.spaceId, spaceId))).get();
      if (!task || task.ownerUserId !== caller.userId) {
        throw new HttpError(403, "invalid_source", "Source task does not exist or does not belong to you.");
      }
      if (task.status === "cancelled" || task.status === "done") {
        throw new HttpError(409, "invalid_source", "Cannot use a completed or cancelled task as rule edit source.");
      }
      if (scope === "project" && project && task.projectId && task.projectId !== project.id) {
        throw new HttpError(403, "scope_mismatch", "Source task belongs to a different project.");
      }
      const taskEvents = db
        .select({ eventType: agentEvents.eventType, payload: agentEvents.payload })
        .from(agentEvents)
        .where(and(eq(agentEvents.spaceId, spaceId), eq(agentEvents.taskId, task.id)))
        .orderBy(asc(agentEvents.createdAt))
        .all();

      if (input.source.messageId) {
        const msg = db
          .select()
          .from(agentMessages)
          .where(and(eq(agentMessages.id, input.source.messageId), eq(agentMessages.spaceId, spaceId), eq(agentMessages.taskId, task.id)))
          .get();
        if (!msg || msg.fromType !== "human" || msg.fromUserId !== caller.userId) {
          throw new HttpError(403, "untrusted_source", "Source task message must be a direct human message from the authorized user in that task.");
        }
        const fromToken = taskEvents.some((e) => e.eventType === "message_sent" && e.payload?.messageId === msg.id && e.payload?.viaToken === true);
        if (fromToken) {
          throw new HttpError(403, "untrusted_source", "Token-originated messages cannot authorize rule edits; authorization must come from a direct human session.");
        }
        sourceMessageId = msg.id;
        authText = msg.body;
      } else {
        if (task.createdByType !== "human" || task.createdById !== caller.userId) {
          throw new HttpError(403, "untrusted_source", "Agent-created tasks cannot authorize rule edits without a direct human message (messageId).");
        }
        const createdViaToken = taskEvents.some((e) => e.eventType === "task_created" && e.payload?.viaToken === true);
        if (createdViaToken) {
          throw new HttpError(403, "untrusted_source", "Token-created tasks cannot authorize rule edits without a direct human message (messageId).");
        }
        let tampered = false;
        for (const e of taskEvents) {
          if (e.payload?.textEditedByNonSession === true) tampered = true;
          else if (e.payload?.textEditedBySession === true) tampered = false;
        }
        if (tampered) {
          throw new HttpError(403, "untrusted_source", "Task text was modified by an agent/token; provide a direct human message (messageId) to authorize rule edits.");
        }
        sourceMessageId = null;
        authText = [task.title, task.description, task.acceptanceCriteria].filter(Boolean).join("\n");
      }
      sourceKind = "task";
      sourceId = task.id;
      sourceProjectId = task.projectId ?? null;
    }

    verifyAuthorizationBinding(spaceId, authText, { scope, project, sourceKind, sourceProjectId, operation });
    assertSourceNotConsumed(spaceId, key, sourceKind, sourceId, sourceMessageId);

    return { sourceKind, sourceId, sourceMessageId };
  }

  function actorMeta(caller: AgentCaller) {
    if (caller.type === "agent") {
      return { actorType: "agent" as const, actorUserId: caller.userId, actorAgentId: caller.agentId, actorName: caller.name };
    }
    const userName = caller.userName || (db.select({ name: users.name }).from(users).where(eq(users.id, caller.userId)).get()?.name ?? "User");
    return { actorType: "human" as const, actorUserId: caller.userId, actorAgentId: null, actorName: userName };
  }

  function read(caller: AgentCaller, spaceId: string, query: AgentRulesReadQuery, onOthersTask = false): AgentRulesSnapshot {
    const project = query.scope === "project" ? loadProject(spaceId, query.projectId!) : null;
    const perm = canEditScope(caller, spaceId, query.scope, project, onOthersTask);
    const key = scopeKeyOf(query.scope, project?.id ?? null);
    const history = query.includeHistory
      ? db
          .select()
          .from(agentRuleVersions)
          .where(and(eq(agentRuleVersions.spaceId, spaceId), eq(agentRuleVersions.scopeKey, key)))
          .orderBy(desc(agentRuleVersions.version))
          .limit(query.historyLimit)
          .all()
          .map(toVersionInfo)
      : undefined;

    if (query.scope === "global") {
      const row = ensureSpaceSettings(spaceId);
      return {
        spaceId,
        scope: "global",
        projectId: null,
        projectName: null,
        rules: row.rules,
        version: row.rulesVersion,
        hash: rulesHash(row.rules),
        canEdit: perm.allowed,
        updatedAt: row.updatedAt.toISOString(),
        ...(history ? { history } : {}),
      };
    }

    return {
      spaceId,
      scope: "project",
      projectId: project!.id,
      projectName: project!.name,
      rules: project!.rules,
      version: project!.rulesVersion,
      hash: rulesHash(project!.rules),
      canEdit: perm.allowed,
      updatedAt: project!.updatedAt.toISOString(),
      ...(history ? { history } : {}),
    };
  }

  function listHistory(caller: AgentCaller, spaceId: string, query: AgentRulesHistoryQuery): { versions: AgentRuleVersionInfo[]; total: number } {
    void caller;
    const project = query.scope === "project" ? loadProject(spaceId, query.projectId!) : null;
    const key = scopeKeyOf(query.scope, project?.id ?? null);
    const all = db
      .select()
      .from(agentRuleVersions)
      .where(and(eq(agentRuleVersions.spaceId, spaceId), eq(agentRuleVersions.scopeKey, key)))
      .orderBy(desc(agentRuleVersions.version))
      .all();
    return {
      total: all.length,
      versions: all.slice(query.offset, query.offset + query.limit).map(toVersionInfo),
    };
  }

  function applyMode(current: string, input: Pick<AgentRulesUpdateInput, "mode" | "content" | "match">): string {
    let next: string;
    if (input.mode === "replace") {
      next = input.content.trim();
    } else if (input.mode === "append") {
      const addition = input.content.trim();
      next = current.trim() ? `${current.trimEnd()}\n\n${addition}` : addition;
    } else {
      const match = input.match!;
      const first = current.indexOf(match);
      if (first < 0) throw new HttpError(409, "match_not_found", "The match text was not found in the current rules.");
      if (current.indexOf(match, first + match.length) >= 0) {
        throw new HttpError(409, "match_ambiguous", "The match text appears multiple times in the current rules; provide more surrounding context.");
      }
      next = `${current.slice(0, first)}${input.content}${current.slice(first + match.length)}`.trim();
    }
    if (next.length > AGENT_MAX_BODY_CHARS) {
      throw new HttpError(400, "rules_too_long", `Rules exceed maximum length of ${AGENT_MAX_BODY_CHARS} characters.`);
    }
    return next;
  }

  function writeVersioned(params: {
    caller: AgentCaller;
    spaceId: string;
    scope: AgentRuleScope;
    project: typeof agentProjects.$inferSelect | null;
    expectedVersion?: number;
    computeNext: (current: string) => string;
    mode: AgentRuleVersionMode;
    reason: string;
    sourceKind: AgentRuleSourceKind;
    sourceId: string | null;
    sourceMessageId: string | null;
    restoredFromVersion?: number | null;
    req?: FastifyRequest | null;
    now: Date;
  }): { snapshot: AgentRulesSnapshot; change: AgentRuleVersionInfo } {
    const { caller, spaceId, scope, project, expectedVersion, computeNext, mode, reason, sourceKind, sourceId, sourceMessageId, restoredFromVersion, req, now } = params;
    const actor = actorMeta(caller);
    const key = scopeKeyOf(scope, project?.id ?? null);

    const committed = db.transaction(() => {
      assertSourceNotConsumed(spaceId, key, sourceKind, sourceId, sourceMessageId);
      if (scope === "global") {
        const current = ensureSpaceSettings(spaceId, now);
        if (expectedVersion !== undefined && current.rulesVersion !== expectedVersion) {
          throw new HttpError(409, "version_conflict", `Global rules version conflict: expected ${expectedVersion}, current is ${current.rulesVersion}. Re-read before editing.`);
        }
        const nextContent = computeNext(current.rules);
        const nextVersion = current.rulesVersion + 1;
        const updated = db
          .update(spaceAgentSettings)
          .set({ rules: nextContent, rulesVersion: nextVersion, updatedAt: now })
          .where(and(eq(spaceAgentSettings.spaceId, spaceId), eq(spaceAgentSettings.rulesVersion, current.rulesVersion)))
          .returning()
          .get();
        if (!updated) throw new HttpError(409, "version_conflict", "Global rules were updated concurrently; re-read and retry.");

        const versionRow = db
          .insert(agentRuleVersions)
          .values({
            id: randomUUID(),
            spaceId,
            scope: "global",
            scopeKey: key,
            projectId: null,
            version: nextVersion,
            previousVersion: current.rulesVersion,
            previousContent: current.rules,
            content: nextContent,
            mode,
            ...actor,
            sourceKind,
            sourceId,
            sourceMessageId,
            reason,
            restoredFromVersion: restoredFromVersion ?? null,
            createdAt: now,
          })
          .returning()
          .get();
        return { rules: updated.rules, version: updated.rulesVersion, updatedAt: updated.updatedAt, versionRow };
      }

      const current = loadProject(spaceId, project!.id);
      if (expectedVersion !== undefined && current.rulesVersion !== expectedVersion) {
        throw new HttpError(409, "version_conflict", `Project rules version conflict: expected ${expectedVersion}, current is ${current.rulesVersion}. Re-read before editing.`);
      }
      const nextContent = computeNext(current.rules);
      const nextVersion = current.rulesVersion + 1;
      const updated = db
        .update(agentProjects)
        .set({ rules: nextContent, rulesVersion: nextVersion, updatedAt: now })
        .where(and(eq(agentProjects.id, current.id), eq(agentProjects.spaceId, spaceId), eq(agentProjects.rulesVersion, current.rulesVersion)))
        .returning()
        .get();
      if (!updated) throw new HttpError(409, "version_conflict", "Project rules were updated concurrently; re-read and retry.");

      const versionRow = db
        .insert(agentRuleVersions)
        .values({
          id: randomUUID(),
          spaceId,
          scope: "project",
          scopeKey: key,
          projectId: current.id,
          version: nextVersion,
          previousVersion: current.rulesVersion,
          previousContent: current.rules,
          content: nextContent,
          mode,
          ...actor,
          sourceKind,
          sourceId,
          sourceMessageId,
          reason,
          restoredFromVersion: restoredFromVersion ?? null,
          createdAt: now,
        })
        .returning()
        .get();
      return { rules: updated.rules, version: updated.rulesVersion, updatedAt: updated.updatedAt, versionRow };
    });

    const eventType = mode === "restore" ? "rules_restored" : "rules_updated";
    collab.logEvent(spaceId, eventType, {
      agentId: actor.actorAgentId,
      actorUserId: actor.actorType === "human" ? actor.actorUserId : null,
      taskId: sourceKind === "task" ? sourceId : null,
      payload: {
        scope,
        ...(project ? { projectId: project.id, project: project.name } : {}),
        mode,
        previousVersion: committed.versionRow.previousVersion,
        version: committed.version,
        ...(restoredFromVersion ? { restoredFromVersion } : {}),
        sourceKind,
        ...(sourceId ? { sourceId } : {}),
        ...(sourceMessageId ? { sourceMessageId } : {}),
        ...(reason ? { reason } : {}),
        actorName: actor.actorName,
      },
      now,
    });

    audit(db, req ?? null, {
      action: mode === "restore" ? "rules.restored" : "rules.updated",
      target: {
        type: "settings",
        id: project ? `project-rules:${project.id}` : `global-rules:${spaceId}`,
        label: project ? `project:${project.name}` : `global:${spaceId}`,
      },
      details: {
        scope,
        ...(project ? { projectId: project.id } : {}),
        mode,
        previousVersion: committed.versionRow.previousVersion,
        version: committed.version,
        ...(restoredFromVersion ? { restoredFromVersion } : {}),
        actorType: actor.actorType,
        actorAgentId: actor.actorAgentId,
        actorName: actor.actorName,
        sourceKind,
        sourceId,
        sourceMessageId,
        reason,
      },
    });
    app.liveEvents?.notifyAgentsChanged(spaceId);

    const snapshot: AgentRulesSnapshot = {
      spaceId,
      scope,
      projectId: project?.id ?? null,
      projectName: project?.name ?? null,
      rules: committed.rules,
      version: committed.version,
      hash: rulesHash(committed.rules),
      canEdit: true,
      updatedAt: committed.updatedAt.toISOString(),
    };
    return { snapshot, change: toVersionInfo(committed.versionRow) };
  }

  function update(caller: AgentCaller, spaceId: string, input: AgentRulesUpdateInput, opts: RuleWriteOptions = {}) {
    const now = opts.now ?? new Date();
    const project = input.scope === "project" ? loadProject(spaceId, input.projectId!) : null;
    const src = validateWriteAuthorization(
      caller,
      spaceId,
      input.scope,
      project,
      input,
      { kind: "update", mode: input.mode, content: input.content, match: input.match },
      opts,
    );
    return writeVersioned({
      caller,
      spaceId,
      scope: input.scope,
      project,
      expectedVersion: input.expectedVersion,
      computeNext: (current) => applyMode(current, input),
      mode: input.mode,
      reason: input.reason,
      ...src,
      req: opts.req,
      now,
    });
  }

  function restore(caller: AgentCaller, spaceId: string, input: AgentRulesRestoreInput, opts: RuleWriteOptions = {}) {
    const now = opts.now ?? new Date();
    const project = input.scope === "project" ? loadProject(spaceId, input.projectId!) : null;
    const src = validateWriteAuthorization(
      caller,
      spaceId,
      input.scope,
      project,
      input,
      { kind: "restore", targetVersion: input.targetVersion },
      opts,
    );
    const key = scopeKeyOf(input.scope, project?.id ?? null);

    // Resolve targetVersion: either a stored version row, or the baseline previousContent of the first recorded edit.
    const exact = db
      .select()
      .from(agentRuleVersions)
      .where(and(eq(agentRuleVersions.spaceId, spaceId), eq(agentRuleVersions.scopeKey, key), eq(agentRuleVersions.version, input.targetVersion)))
      .get();
    const baseline = exact
      ? null
      : db
          .select()
          .from(agentRuleVersions)
          .where(and(eq(agentRuleVersions.spaceId, spaceId), eq(agentRuleVersions.scopeKey, key), eq(agentRuleVersions.previousVersion, input.targetVersion)))
          .get();
    if (!exact && !baseline) {
      throw new HttpError(404, "rule_version_not_found", `Rules version ${input.targetVersion} was not found.`);
    }
    const targetContent = exact ? exact.content : baseline!.previousContent;

    return writeVersioned({
      caller,
      spaceId,
      scope: input.scope,
      project,
      expectedVersion: input.expectedVersion,
      computeNext: () => targetContent,
      mode: "restore",
      reason: input.reason || `Restored rules to version ${input.targetVersion}`,
      ...src,
      restoredFromVersion: input.targetVersion,
      req: opts.req,
      now,
    });
  }

  /** Records version history when rules are changed through legacy PUT /settings or PATCH /projects/:id endpoints. */
  function recordDirectChange(params: {
    spaceId: string;
    scope: AgentRuleScope;
    projectId: string | null;
    previousVersion: number;
    version: number;
    previousContent: string;
    content: string;
    actorUserId: string;
    actorAgentId?: string | null;
    actorName: string;
    sourceKind: AgentRuleSourceKind;
    reason?: string;
    now?: Date;
  }) {
    const key = scopeKeyOf(params.scope, params.projectId);
    db.insert(agentRuleVersions)
      .values({
        id: randomUUID(),
        spaceId: params.spaceId,
        scope: params.scope,
        scopeKey: key,
        projectId: params.projectId,
        version: params.version,
        previousVersion: params.previousVersion,
        previousContent: params.previousContent,
        content: params.content,
        mode: "replace",
        actorType: params.actorAgentId ? "agent" : "human",
        actorUserId: params.actorUserId,
        actorAgentId: params.actorAgentId ?? null,
        actorName: params.actorName,
        sourceKind: params.sourceKind,
        sourceId: null,
        sourceMessageId: null,
        reason: params.reason ?? "",
        restoredFromVersion: null,
        createdAt: params.now ?? new Date(),
      })
      .onConflictDoNothing()
      .run();
  }

  return {
    read,
    update,
    listHistory,
    restore,
    recordDirectChange,
  };
}

export type AgentRules = ReturnType<typeof createAgentRules>;
