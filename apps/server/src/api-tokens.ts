import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, isNull } from "drizzle-orm";
import {
  AGENT_TOKEN_PREFIX,
  API_TOKEN_PREFIX,
  atLeast,
  type AgentAction,
  type AgentActivity,
  type ApiToken,
  type CreateApiTokenInput,
  type UpdateApiTokenInput,
} from "@nootion/shared";
import type { Db } from "./db/index.js";
import { agentActivity, agentIdentities, agents, apiTokens, pages, users } from "./db/schema.js";
import { canEditSpace, getPageRole, memberWorkspaceIds } from "./permissions.js";
import { hashToken, newToken } from "./auth/tokens.js";

/** What a request made with a personal token or an agent token may reach. */
export interface TokenScope {
  tokenId: string;
  /** The token's or agent's name, shown on what it changed. */
  name: string;
  workspaceIds: string[];
  readOnly: boolean;
  /** Set when authenticated with an agent's token (`nta_…`): its identity. Who it is in a space, `agentCallerIn` says. */
  agentId?: string;
  /** The agent that changes something, its own token's or the one named by `as_agent` (its identity): `name` is then its name. */
  actorId?: string;
}

// The scope of the token the current request was made with; nothing for the app's own requests.
const storage = new AsyncLocalStorage<TokenScope>();

/** Runs `fn` with the permission checks limited to a token's scope. */
export function withTokenScope<T>(scope: TokenScope | null, fn: () => T): T {
  return scope ? storage.run(scope, fn) : fn();
}

/** Runs `fn` with the permission checks of the person, not of the token the request is made with. */
export const outsideTokenScope = <T>(fn: () => T): T => storage.exit(fn);

export const currentTokenScope = (): TokenScope | undefined => storage.getStore();

/** Whether the current request may reach this space: always, unless made with a token limited to other spaces. */
export function scopeAllows(workspaceId: string): boolean {
  const scope = storage.getStore();
  return !scope || scope.workspaceIds.includes(workspaceId);
}

/** The spaces a token reaches: those listed or, when it follows its user into new ones, all of theirs but the ones left out. */
export const tokenSpaces = (db: Db, r: Pick<typeof apiTokens.$inferSelect, "userId" | "workspaceIds" | "exceptWorkspaceIds">): string[] =>
  r.exceptWorkspaceIds ? memberWorkspaceIds(db, r.userId).filter((id) => !r.exceptWorkspaceIds!.includes(id)) : r.workspaceIds;

/** What is kept of the spaces chosen for a token. */
export const chosenSpaces = (db: Db, userId: string, input: { workspaceIds: string[]; newSpaces: boolean }) => ({
  workspaceIds: [...new Set(input.workspaceIds)],
  exceptWorkspaceIds: input.newSpaces ? memberWorkspaceIds(db, userId).filter((id) => !input.workspaceIds.includes(id)) : null,
});

const toApiToken = (db: Db, r: typeof apiTokens.$inferSelect): ApiToken => ({
  id: r.id,
  name: r.name,
  prefix: r.prefix,
  workspaceIds: tokenSpaces(db, r),
  newSpaces: r.exceptWorkspaceIds !== null,
  readOnly: r.readOnly,
  app: r.clientId !== null,
  expiresAt: r.expiresAt?.toISOString() ?? null,
  lastUsedAt: r.lastUsedAt?.toISOString() ?? null,
  createdAt: r.createdAt.toISOString(),
});

export function listApiTokens(db: Db, userId: string): ApiToken[] {
  return db.select().from(apiTokens).where(eq(apiTokens.userId, userId)).orderBy(desc(apiTokens.createdAt)).all().map((row) => toApiToken(db, row));
}

/** Makes a token; the value returned is the only time it is seen. */
export function createApiToken(db: Db, userId: string, input: CreateApiTokenInput): { token: string; apiToken: ApiToken } {
  const token = API_TOKEN_PREFIX + newToken();
  const row = db
    .insert(apiTokens)
    .values({
      id: randomUUID(),
      userId,
      name: input.name,
      tokenHash: hashToken(token),
      prefix: token.slice(0, API_TOKEN_PREFIX.length + 6),
      ...chosenSpaces(db, userId, input),
      readOnly: input.readOnly,
      expiresAt: input.expiresInDays ? new Date(Date.now() + input.expiresInDays * 86_400_000) : null,
    })
    .returning()
    .get();
  return { token, apiToken: toApiToken(db, row) };
}

/** Changes a token's name, spaces, access or expiry; null when it isn't the user's. */
export function updateApiToken(db: Db, userId: string, id: string, input: UpdateApiTokenInput): ApiToken | null {
  const row = db
    .update(apiTokens)
    .set({
      name: input.name,
      ...chosenSpaces(db, userId, input),
      readOnly: input.readOnly,
      ...(input.expiresInDays !== undefined ? { expiresAt: input.expiresInDays ? new Date(Date.now() + input.expiresInDays * 86_400_000) : null } : {}),
    })
    .where(and(eq(apiTokens.id, id), eq(apiTokens.userId, userId)))
    .returning()
    .get();
  return row ? toApiToken(db, row) : null;
}

export function deleteApiToken(db: Db, userId: string, id: string): boolean {
  return (
    db
      .delete(apiTokens)
      .where(and(eq(apiTokens.id, id), eq(apiTokens.userId, userId)))
      .run().changes > 0
  );
}

/** The user and scope of a token, or null when it is unknown, revoked, expired, or its user disabled. */
export function findTokenUser(db: Db, token: string, now = new Date()) {
  if (token.startsWith(AGENT_TOKEN_PREFIX)) {
    const row = db
      .select({ a: agentIdentities, user: users })
      .from(agentIdentities)
      .innerJoin(users, eq(users.id, agentIdentities.ownerUserId))
      .where(and(eq(agentIdentities.tokenHash, hashToken(token)), isNull(agentIdentities.revokedAt)))
      .get();
    if (!row || row.user.disabled) return null;
    // Checked at every call: the spaces it was let in, where its owner can still edit. It never reaches more than they do.
    const workspaceIds = db
      .select({ spaceId: agents.spaceId })
      .from(agents)
      .where(and(eq(agents.identityId, row.a.id), isNull(agents.revokedAt)))
      .orderBy(asc(agents.createdAt))
      .all()
      .map((m) => m.spaceId)
      .filter((id) => canEditSpace(db, row.user.id, id));
    if (!workspaceIds.length) return null;
    const scope: TokenScope = { tokenId: `agent:${row.a.id}`, name: row.a.name, workspaceIds, readOnly: false, agentId: row.a.id, actorId: row.a.id };
    return { user: row.user, scope };
  }
  if (!token.startsWith(API_TOKEN_PREFIX)) return null;
  const row = db
    .select({ t: apiTokens, user: users })
    .from(apiTokens)
    .innerJoin(users, eq(users.id, apiTokens.userId))
    .where(eq(apiTokens.tokenHash, hashToken(token)))
    .get();
  if (!row || row.user.disabled || (row.t.expiresAt && row.t.expiresAt <= now)) return null;
  // Written at most once a minute.
  if (!row.t.lastUsedAt || now.getTime() - row.t.lastUsedAt.getTime() > 60_000) {
    db.update(apiTokens).set({ lastUsedAt: now }).where(eq(apiTokens.id, row.t.id)).run();
  }
  const scope: TokenScope = { tokenId: row.t.id, name: row.t.name, workspaceIds: tokenSpaces(db, row.t), readOnly: row.t.readOnly };
  return { user: row.user, scope };
}

// What a token can do: work with pages, databases, files, comments, recurring templates, agent collaboration and search.
// Not: the account, sharing, public links, deleting for good, administration, managing tokens or space settings.
const ALLOWED: [methods: string, path: RegExp][] = [
  ["GET", /^\/api\/auth\/me$/],
  // Sync with the desktop app (routes/sync.ts).
  ["GET", /^\/api\/sync\/[^/]+\/changes$/],
  ["POST", /^\/api\/sync\/[^/]+\/push$/],
  ["PUT", /^\/api\/sync\/[^/]+\/attachments\/[^/]+$/],
  ["GET", /^\/api\/users$/],
  ["GET", /^\/api\/workspaces$/],
  ["GET", /^\/api\/workspaces\/[^/]+\/(pages|trash)$/],
  // Only in the person's own view.
  ["POST", /^\/api\/workspaces\/[^/]+\/(archive|unarchive)$/],
  ["GET", /^\/api\/search$/],
  ["GET", /^\/api\/attachments\/[^/]+(\/(info|link))?$/],
  ["POST", /^\/api\/pages\/[^/]+\/attachments$/],
  ["GET POST", /^\/api\/pages$/],
  ["GET PATCH DELETE", /^\/api\/pages\/(?!shared$)[^/]+$/],
  ["GET PUT POST", /^\/api\/pages\/[^/]+\/content$/],
  ["POST", /^\/api\/pages\/[^/]+\/(move|restore|duplicate|apply-template)$/],
  ["PUT DELETE", /^\/api\/favorites\/(?!order$)[^/]+$/],
  ["GET", /^\/api\/pages\/[^/]+\/(backlinks|history(\/[^/]+)?)$/],
  ["GET POST", /^\/api\/pages\/[^/]+\/comments$/],
  ["POST", /^\/api\/comments\/threads\/[^/]+\/(replies|resolve)$/],
  // A comment by its id; "notifications" (the user's own, from every space) stays out of a token's reach.
  ["PATCH DELETE", /^\/api\/comments\/(?!notifications$)[^/]+$/],
  ["GET PUT DELETE", /^\/api\/pages\/[^/]+\/recurrence$/],
  ["PUT DELETE", /^\/api\/automations\/[^/]+$/],
  ["POST", /^\/api\/automations\/[^/]+\/enabled$/],
  ["GET", /^\/api\/icons$/],
  // The inbox is in the personal space: its routes check that the token reaches it.
  ["GET POST", /^\/api\/inbox$/],
  ["POST", /^\/api\/pages\/[^/]+\/history\/[^/]+\/restore$/],
  ["GET POST", /^\/api\/databases$/],
  // To-dos and what is planned; the daily note of a new to-do is in the personal space, checked by its route.
  ["GET POST PATCH", /^\/api\/tasks$/],
  ["POST", /^\/api\/tasks\/check$/],
  ["GET", /^\/api\/agenda$/],
  // GitHub repositories, read (and their files changed) with the person's own GitHub tokens; the tokens stay out of reach.
  ["GET", /^\/api\/github\/(repos|repo|file|source|raw|clone-credential)$/],
  ["PUT", /^\/api\/github\/(source|page)$/],
  ["GET POST PUT PATCH DELETE", /^\/api\/databases\/[^/]+(\/.*)?$/],
  // LaTeX projects. Agents may delete files too: the version before each deletion is kept.
  ["GET POST PUT PATCH DELETE", /^\/api\/latex\/[^/]+(\/.*)?$/],
  // The MCP servers & reusable skills of the person: agents may read, use, update, refresh, and add/import them when asked (deleting: never with an agent's own token).
  ["GET POST", /^\/api\/connectors$/],
  ["POST", /^\/api\/connectors\/[^/]+\/(call|check)$/],
  ["PATCH DELETE", /^\/api\/connectors\/[^/]+$/],
  ["GET POST", /^\/api\/skills$/],
  ["GET", /^\/api\/skills\/[^/]+\/bundle$/],
  ["POST", /^\/api\/skills\/import$/],
  ["PATCH DELETE", /^\/api\/skills\/[^/]+$/],
  // The memory agents share (routes/memory.ts checks whose it is, and who may remove what).
  ["GET POST", /^\/api\/memory$/],
  ["GET PATCH DELETE", /^\/api\/memory\/[^/]+$/],
  ["POST", /^\/api\/memory\/[^/]+\/supersede$/],
  // Multi-agent collaboration endpoints (token management & space safety settings mutations stay human-only).
  ["GET POST", /^\/api\/agents\/(register|heartbeat|runner-accounts\/sync|whoami|stream|ws|join|leave|wait|spawn|conversations|cli-session-cleanups\/[^/]+\/ack)$/],
  ["GET", /^\/api\/spaces\/[^/]+\/agents(\/(settings|events|projects(\/[^/]+\/memory)?|runner-accounts|rules(\/history)?|schedules(\/[^/]+(\/runs)?)?|tasks(\/[^/]+(\/(context|tools|files|file|tree|relations))?)?|messages(\/(inbox|thread))?|chats\/(query|[^/]+\/(context|messages))))?$/],
  ["POST", /^\/api\/spaces\/[^/]+\/agents\/([^/]+\/profile|files(\/link)?|projects|rules(\/restore)?|schedules(\/[^/]+\/(pause|resume|cancel))?|tasks(\/propose|\/[^/]+\/(claim|progress|activity|submit|review|block|unblock|handoff|accept-handoff|pause|resume|steer|rework|continue|relations))?|messages|chats\/[^/]+\/(summary|actions|activity|quota-handoff))$/],
  ["GET", /^\/api\/spaces\/[^/]+\/agents\/[^/]+\/insights$/],
  // Their routes want a person: an agent is refused there.
  ["POST", /^\/api\/spaces\/[^/]+\/agents\/chats\/archived\/(unarchive|delete)$/],
  ["PATCH", /^\/api\/spaces\/[^/]+\/agents\/(tasks|projects|chats|schedules)\/[^/]+$/],
  ["DELETE", /^\/api\/spaces\/[^/]+\/agents\/tasks\/[^/]+\/relations\/[^/]+$/],
  ["DELETE", /^\/api\/spaces\/[^/]+\/agents\/schedules\/[^/]+$/],
];
// Reading with a request body: allowed to read-only tokens.
const READS = [/^\/api\/databases\/[^/]+\/query$/];

// Operations strictly forbidden to dedicated agent tokens (§6: no deleting pages/rows, changing automations/GitHub/settings, or managing tokens).
const AGENT_TOKEN_FORBIDDEN: [methods: string, path: RegExp][] = [
  ["DELETE", /^\/api\/pages\/[^/]+$/],
  ["DELETE", /^\/api\/databases\/[^/]+(\/.*)?$/],
  ["POST", /^\/api\/databases\/[^/]+\/rows\/delete$/],
  ["PUT DELETE POST", /^\/api\/automations\/[^/]+(\/.*)?$/],
  ["PUT", /^\/api\/github\/source$/],
  ["DELETE", /^\/api\/comments\/[^/]+$/],
  ["DELETE", /^\/api\/skills\/[^/]+$/],
  ["DELETE", /^\/api\/connectors\/[^/]+$/],
];

/** Why a token can't make this request, or null when it can. */
export function tokenRefusal(scope: TokenScope, method: string, url: string): "not_allowed" | "read_only" | null {
  const path = url.split("?")[0]!;
  const m = method === "HEAD" ? "GET" : method;
  if (scope.agentId && AGENT_TOKEN_FORBIDDEN.some(([methods, re]) => methods.split(" ").includes(m) && re.test(path))) {
    return "not_allowed";
  }
  if (!ALLOWED.some(([methods, re]) => methods.split(" ").includes(m) && re.test(path))) return "not_allowed";
  if (scope.readOnly && m !== "GET" && !READS.some((re) => re.test(path))) return "read_only";
  return null;
}

// What a change made with a token is, by method and route.
const ACTIONS: Record<string, AgentAction> = {
  "POST /api/pages": "page.create",
  "PATCH /api/pages/:id": "page.update",
  "DELETE /api/pages/:id": "page.trash",
  "POST /api/pages/:id/duplicate": "page.create",
  "POST /api/inbox": "page.create",
  "POST /api/pages/:id/move": "page.move",
  "POST /api/pages/:id/restore": "page.restore",
  "POST /api/pages/:id/apply-template": "page.template",
  "POST /api/pages/:id/history/:versionId/restore": "page.restoreVersion",
  "PUT /api/pages/:id/content": "content.replace",
  "POST /api/pages/:id/content": "content.append",
  "POST /api/pages/:id/attachments": "file.upload",
  "POST /api/pages/:pageId/comments": "comment.add",
  "POST /api/comments/threads/:threadId/replies": "comment.add",
  "PATCH /api/comments/:id": "comment.edit",
  "DELETE /api/comments/:id": "comment.delete",
  "POST /api/comments/threads/:threadId/resolve": "comment.resolve",
  "PUT /api/pages/:id/recurrence": "recurrence.set",
  "DELETE /api/pages/:id/recurrence": "recurrence.remove",
  "PUT /api/github/source": "github.push",
  "POST /api/tasks": "content.append",
  "PATCH /api/tasks": "content.append",
  "POST /api/tasks/check": "content.append",
  "PATCH /api/latex/:id": "page.update",
  "PUT /api/latex/:id/file": "content.replace",
  "DELETE /api/latex/:id/file": "content.replace",
  "POST /api/latex/:id/folder": "content.replace",
  "POST /api/latex/:id/move": "content.replace",
  "POST /api/latex/:id/upload": "file.upload",
  "POST /api/latex/:id/import": "file.upload",
  "POST /api/latex/:id/history/:versionId/restore": "page.restoreVersion",
  "POST /api/databases": "database.create",
  "POST /api/databases/:id/rows": "row.create",
  "PATCH /api/databases/:id/rows/:rowId": "row.update",
  "POST /api/databases/:id/rows/delete": "row.trash",
};

/** What a successful request made with a token changed, or null when it only read. */
export function agentAction(method: string, route: string | undefined): AgentAction | null {
  if (!route || method === "GET" || method === "HEAD" || route === "/api/databases/:id/query") return null;
  return ACTIONS[`${method} ${route}`] ?? (route.startsWith("/api/databases/") ? "database.update" : null);
}

/** Keeps the last 1000 changes made with a user's tokens. */
export function recordActivity(db: Db, entry: { userId: string; agent: string; agentId: string | null; action: AgentAction; pageId: string | null }) {
  db.insert(agentActivity).values({ id: randomUUID(), ...entry }).run();
  const old = db
    .select({ id: agentActivity.id })
    .from(agentActivity)
    .where(eq(agentActivity.userId, entry.userId))
    .orderBy(desc(agentActivity.createdAt))
    .limit(1000)
    .offset(1000)
    .all();
  if (old.length)
    db.delete(agentActivity)
      .where(inArray(agentActivity.id, old.map((r) => r.id)))
      .run();
}

export function listActivity(db: Db, userId: string, limit = 100): AgentActivity[] {
  const rows = db.select().from(agentActivity).where(eq(agentActivity.userId, userId)).orderBy(desc(agentActivity.createdAt)).limit(limit).all();
  const ids = [...new Set(rows.flatMap((r) => (r.pageId ? [r.pageId] : [])))];
  const found = new Map(
    ids.length
      ? db
          .select({ id: pages.id, title: pages.title, icon: pages.icon })
          .from(pages)
          .where(inArray(pages.id, ids))
          .all()
          .filter((p) => atLeast(getPageRole(db, userId, p.id), "viewer"))
          .map((p) => [p.id, p])
      : [],
  );
  return rows.map((r) => ({
    id: r.id,
    agent: r.agent,
    action: r.action as AgentAction,
    pageId: r.pageId,
    pageTitle: r.pageId ? (found.get(r.pageId)?.title ?? null) : null,
    pageIcon: r.pageId ? (found.get(r.pageId)?.icon ?? null) : null,
    createdAt: r.createdAt.toISOString(),
  }));
}
