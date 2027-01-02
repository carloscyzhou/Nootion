import { randomUUID } from "node:crypto";
import { and, eq, inArray, isNull } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import type { CliSessionCleanupInfo } from "@nootion/shared";
import { agentChatCliSessions, agents, cliSessionCleanups, runnerAccounts } from "./db/schema.js";
import { HttpError, notFound } from "./http.js";

type ChatRow = { id: string; ownerUserId: string; agentId: string | null };

const toInfo = (row: typeof cliSessionCleanups.$inferSelect): CliSessionCleanupInfo => ({
  id: row.id,
  accountId: row.accountId ?? null,
  agentId: row.agentId ?? null,
  kind: row.kind,
  cliSessionId: row.cliSessionId ?? null,
  chatId: row.chatId ?? null,
});

/**
 * Records the CLI session a runner used for a conversation.
 * @param chatId Conversation id.
 * @param agentId Agent that answered.
 */
export function rememberChatCliSession(
  app: FastifyInstance,
  input: { chatId: string; agentId: string; cliSessionId: string; fingerprint?: string | null },
  now = new Date(),
): void {
  const agent = app.db.select().from(agents).where(eq(agents.id, input.agentId)).get();
  if (!agent) return;
  const account = app.db
    .select()
    .from(runnerAccounts)
    .where(and(eq(runnerAccounts.agentId, input.agentId), isNull(runnerAccounts.deletedAt)))
    .get();
  app.db
    .insert(agentChatCliSessions)
    .values({
      chatId: input.chatId,
      agentId: input.agentId,
      kind: agent.kind,
      accountId: account?.accountId ?? null,
      runnerId: account?.runnerId ?? null,
      cliSessionId: input.cliSessionId,
      fingerprint: input.fingerprint ?? account?.fingerprint ?? null,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [agentChatCliSessions.chatId, agentChatCliSessions.agentId],
      set: {
        kind: agent.kind,
        accountId: account?.accountId ?? null,
        runnerId: account?.runnerId ?? null,
        cliSessionId: input.cliSessionId,
        fingerprint: input.fingerprint ?? account?.fingerprint ?? null,
        updatedAt: now,
      },
    })
    .run();
}

/**
 * Queues local CLI session cleanup for a conversation that is about to be deleted.
 * Wakes the bound personal runner so an online machine cleans immediately.
 */
export function enqueueChatCliSessionCleanups(app: FastifyInstance, chat: ChatRow, extraAgentIds: string[] = [], now = new Date()): string[] {
  const sessions = app.db.select().from(agentChatCliSessions).where(eq(agentChatCliSessions.chatId, chat.id)).all();
  const agentIds = new Set<string>([...(chat.agentId ? [chat.agentId] : []), ...extraAgentIds, ...sessions.map((s) => s.agentId)]);
  const queued: string[] = [];
  const runnerIds = new Set<string>();

  const enqueue = (row: {
    agentId: string | null;
    kind: string;
    accountId: string | null;
    runnerId: string | null;
    cliSessionId: string | null;
  }) => {
    const id = randomUUID();
    app.db
      .insert(cliSessionCleanups)
      .values({
        id,
        ownerUserId: chat.ownerUserId,
        runnerId: row.runnerId,
        accountId: row.accountId,
        agentId: row.agentId,
        kind: row.kind,
        cliSessionId: row.cliSessionId,
        chatId: chat.id,
        status: "pending",
        createdAt: now,
        finishedAt: null,
      })
      .run();
    queued.push(id);
    if (row.runnerId) runnerIds.add(row.runnerId);
  };

  for (const session of sessions) {
    enqueue({
      agentId: session.agentId,
      kind: session.kind,
      accountId: session.accountId,
      runnerId: session.runnerId,
      cliSessionId: session.cliSessionId,
    });
  }

  for (const agentId of agentIds) {
    if (sessions.some((s) => s.agentId === agentId)) continue;
    const agent = app.db.select().from(agents).where(eq(agents.id, agentId)).get();
    if (!agent) continue;
    const account = app.db
      .select()
      .from(runnerAccounts)
      .where(and(eq(runnerAccounts.agentId, agentId), isNull(runnerAccounts.deletedAt)))
      .get();
    enqueue({
      agentId,
      kind: agent.kind,
      accountId: account?.accountId ?? null,
      runnerId: account?.runnerId ?? null,
      cliSessionId: null,
    });
  }

  for (const runnerId of runnerIds) app.runnerControl?.wakeRunner(runnerId);
  return queued;
}

/** Pending cleanups for one personal runner, oldest first. */
export function pendingCleanupsForRunner(app: FastifyInstance, runnerId: string): CliSessionCleanupInfo[] {
  return app.db
    .select()
    .from(cliSessionCleanups)
    .where(and(eq(cliSessionCleanups.runnerId, runnerId), eq(cliSessionCleanups.status, "pending")))
    .all()
    .map(toInfo);
}

/** Pending cleanups for one agent identity (covers runners without personal control). */
export function pendingCleanupsForAgents(app: FastifyInstance, agentIds: string[]): CliSessionCleanupInfo[] {
  if (!agentIds.length) return [];
  return app.db
    .select()
    .from(cliSessionCleanups)
    .where(and(inArray(cliSessionCleanups.agentId, agentIds), eq(cliSessionCleanups.status, "pending")))
    .all()
    .map(toInfo);
}

/**
 * Marks a cleanup done. Missing files on the runner still count as success; repeating the ack is idempotent.
 */
export function ackCliSessionCleanup(
  app: FastifyInstance,
  id: string,
  owner: { runnerId?: string; agentIds?: string[] },
  now = new Date(),
): { ok: true } {
  const row = app.db.select().from(cliSessionCleanups).where(eq(cliSessionCleanups.id, id)).get();
  if (!row) throw notFound();
  const agentIds = owner.agentIds?.length
    ? app.db
        .select({ id: agents.id, identityId: agents.identityId })
        .from(agents)
        .where(inArray(agents.id, owner.agentIds))
        .all()
        .flatMap((agent) =>
          app.db.select({ id: agents.id }).from(agents).where(eq(agents.identityId, agent.identityId)).all().map((m) => m.id),
        )
    : [];
  const allowed =
    (owner.runnerId && row.runnerId === owner.runnerId) ||
    (row.agentId && agentIds.includes(row.agentId));
  if (!allowed) throw new HttpError(403, "forbidden", "This cleanup is not for this runner.");
  if (row.status !== "succeeded") {
    app.db.update(cliSessionCleanups).set({ status: "succeeded", finishedAt: now }).where(eq(cliSessionCleanups.id, id)).run();
  }
  return { ok: true };
}

/** Prior same-kind session of this conversation, for same-machine handoff reuse. */
export function priorChatCliSession(
  app: FastifyInstance,
  chatId: string,
  currentAgentId: string,
): { sessionId: string; sourceFingerprint: string | null; sourceKind: string } | null {
  const current = app.db.select().from(agents).where(eq(agents.id, currentAgentId)).get();
  if (!current) return null;
  const currentAccount = app.db
    .select()
    .from(runnerAccounts)
    .where(and(eq(runnerAccounts.agentId, currentAgentId), isNull(runnerAccounts.deletedAt)))
    .get();
  const rows = app.db.select().from(agentChatCliSessions).where(eq(agentChatCliSessions.chatId, chatId)).all();
  const prior = rows
    .filter((row) => row.agentId !== currentAgentId && row.kind === current.kind)
    .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())[0];
  if (!prior) return null;
  if (currentAccount?.machine && prior.runnerId) {
    const priorAccount = prior.accountId
      ? app.db
          .select()
          .from(runnerAccounts)
          .where(and(eq(runnerAccounts.accountId, prior.accountId), eq(runnerAccounts.ownerUserId, current.ownerUserId)))
          .get()
      : null;
    if (priorAccount?.machine && priorAccount.machine !== currentAccount.machine) return null;
  }
  return { sessionId: prior.cliSessionId, sourceFingerprint: prior.fingerprint, sourceKind: prior.kind };
}
