import { createHash, randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { and, desc, eq } from "drizzle-orm";
import {
  AGENT_MAX_BODY_CHARS,
  atLeast,
  WORKSPACE_ROLE_TO_PAGE_ROLE,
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
import { agentProjects, agentRuleVersions, spaceAgentSettings, users, workspaces } from "./db/schema.js";
import type { AgentCaller } from "./agents.js";
import { currentTokenScope } from "./api-tokens.js";
import { audit } from "./audit.js";
import { HttpError } from "./http.js";
import { getWorkspaceRole } from "./permissions.js";

const rulesHash = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 12);
const scopeKeyOf = (scope: AgentRuleScope, projectId: string | null, userId?: string) =>
  scope === "global" ? `user:${userId ?? "unknown"}` : `project:${projectId}`;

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

  /** Personal workspace used as the stable home of this person's global-rule history. */
  function historySpaceId(userId: string, fallback: string) {
    return db.select({ id: workspaces.id }).from(workspaces)
      .where(and(eq(workspaces.createdBy, userId), eq(workspaces.kind, "personal")))
      .get()?.id ?? fallback;
  }

  /** This person's global rules. Copies a space's old rules once when the person has none yet. */
  function ensureUserRules(userId: string, spaceId: string, now = new Date()) {
    const row = db.select().from(users).where(eq(users.id, userId)).get();
    if (!row) throw new HttpError(404, "user_not_found", "User not found.");
    // A time without a text: the person emptied them, so the old ones stay away.
    if (row.agentRules || row.agentRulesUpdatedAt) return row;
    const owned = db.select({ createdBy: workspaces.createdBy }).from(workspaces).where(eq(workspaces.id, spaceId)).get();
    if (owned?.createdBy !== userId) return row;
    const space = ensureSpaceSettings(spaceId, now);
    if (!space.rules) return row;
    db.update(users).set({
      agentRules: space.rules,
      agentRulesVersion: space.rulesVersion,
      agentRulesUpdatedAt: now,
    }).where(eq(users.id, userId)).run();
    return { ...row, agentRules: space.rules, agentRulesVersion: space.rulesVersion, agentRulesUpdatedAt: now };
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

  /** Who may edit may edit: what the change came from is only noted in the history. */
  function authorizeWrite(
    caller: AgentCaller,
    spaceId: string,
    scope: AgentRuleScope,
    project: typeof agentProjects.$inferSelect | null,
    source: AgentRuleSource | undefined,
    opts: RuleWriteOptions,
  ): { sourceKind: AgentRuleSourceKind; sourceId: string | null; sourceMessageId: string | null } {
    if (caller.type === "agent") collab.requireActive(caller.agentId);
    const perm = canEditScope(caller, spaceId, scope, project, opts.onOthersTask);
    if (!perm.allowed) throw new HttpError(403, "forbidden", perm.reason ?? "Not allowed to edit these rules.");
    if (!opts.viaMcp && !currentTokenScope() && caller.type === "human") return { sourceKind: "web", sourceId: null, sourceMessageId: null };
    const sourceId = (source?.kind === "chat" ? source.chatId : source?.kind === "task" ? source.taskId : null) ?? null;
    return { sourceKind: sourceId ? source!.kind : "mcp", sourceId, sourceMessageId: sourceId ? (source!.messageId ?? null) : null };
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
    const key = scopeKeyOf(query.scope, project?.id ?? null, caller.userId);
    const history = query.includeHistory
      ? db
          .select()
          .from(agentRuleVersions)
          .where(query.scope === "global" ? eq(agentRuleVersions.scopeKey, key) : and(eq(agentRuleVersions.spaceId, spaceId), eq(agentRuleVersions.scopeKey, key)))
          .orderBy(desc(agentRuleVersions.version))
          .limit(query.historyLimit)
          .all()
          .map(toVersionInfo)
      : undefined;

    if (query.scope === "global") {
      const row = ensureUserRules(caller.userId, spaceId);
      return {
        spaceId,
        scope: "global",
        projectId: null,
        projectName: null,
        rules: row.agentRules,
        version: row.agentRulesVersion,
        hash: rulesHash(row.agentRules),
        canEdit: perm.allowed,
        updatedAt: (row.agentRulesUpdatedAt ?? new Date()).toISOString(),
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
    const project = query.scope === "project" ? loadProject(spaceId, query.projectId!) : null;
    const key = scopeKeyOf(query.scope, project?.id ?? null, caller.userId);
    const all = db
      .select()
      .from(agentRuleVersions)
      .where(query.scope === "global" ? eq(agentRuleVersions.scopeKey, key) : and(eq(agentRuleVersions.spaceId, spaceId), eq(agentRuleVersions.scopeKey, key)))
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
    const key = scopeKeyOf(scope, project?.id ?? null, caller.userId);
    const versionSpaceId = scope === "global" ? historySpaceId(caller.userId, spaceId) : spaceId;

    const committed = db.transaction(() => {
      if (scope === "global") {
        const current = ensureUserRules(caller.userId, spaceId, now);
        if (expectedVersion !== undefined && current.agentRulesVersion !== expectedVersion) {
          throw new HttpError(409, "version_conflict", `Global rules version conflict: expected ${expectedVersion}, current is ${current.agentRulesVersion}. Re-read before editing.`);
        }
        const nextContent = computeNext(current.agentRules);
        const nextVersion = current.agentRulesVersion + 1;
        const updated = db
          .update(users)
          .set({ agentRules: nextContent, agentRulesVersion: nextVersion, agentRulesUpdatedAt: now })
          .where(and(eq(users.id, caller.userId), eq(users.agentRulesVersion, current.agentRulesVersion)))
          .returning()
          .get();
        if (!updated) throw new HttpError(409, "version_conflict", "Global rules were updated concurrently; re-read and retry.");

        const versionRow = db
          .insert(agentRuleVersions)
          .values({
            id: randomUUID(),
            spaceId: versionSpaceId,
            scope: "global",
            scopeKey: key,
            projectId: null,
            version: nextVersion,
            previousVersion: current.agentRulesVersion,
            previousContent: current.agentRules,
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
        return { rules: updated.agentRules, version: updated.agentRulesVersion, updatedAt: updated.agentRulesUpdatedAt ?? now, versionRow };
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
    const src = authorizeWrite(caller, spaceId, input.scope, project, input.source, opts);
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
    const src = authorizeWrite(caller, spaceId, input.scope, project, input.source, opts);
    const key = scopeKeyOf(input.scope, project?.id ?? null, caller.userId);
    const versionSpaceId = input.scope === "global" ? historySpaceId(caller.userId, spaceId) : spaceId;

    // Resolve targetVersion: either a stored version row, or the baseline previousContent of the first recorded edit.
    const exact = db
      .select()
      .from(agentRuleVersions)
      .where(and(
        input.scope === "global" ? eq(agentRuleVersions.scopeKey, key) : and(eq(agentRuleVersions.spaceId, versionSpaceId), eq(agentRuleVersions.scopeKey, key)),
        eq(agentRuleVersions.version, input.targetVersion),
      ))
      .get();
    const baseline = exact
      ? null
      : db
          .select()
          .from(agentRuleVersions)
          .where(and(
            input.scope === "global" ? eq(agentRuleVersions.scopeKey, key) : and(eq(agentRuleVersions.spaceId, versionSpaceId), eq(agentRuleVersions.scopeKey, key)),
            eq(agentRuleVersions.previousVersion, input.targetVersion),
          ))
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
    const key = scopeKeyOf(params.scope, params.projectId, params.actorUserId);
    db.insert(agentRuleVersions)
      .values({
        id: randomUUID(),
        spaceId: params.scope === "global" ? historySpaceId(params.actorUserId, params.spaceId) : params.spaceId,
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
