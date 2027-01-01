import { randomUUID } from "node:crypto";
import { and, count, desc, eq, inArray, or, sql, type SQL } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import type {
  MemoryCreateInput,
  MemoryEntry,
  MemoryKind,
  MemoryListQuery,
  MemoryListResponse,
  MemoryNote,
  MemorySupersedeInput,
  MemoryUpdateInput,
} from "@nootion/shared";
import { agentIdentities, agentProjects, agentTasks, memoryEntries, users } from "./db/schema.js";
import { HttpError } from "./http.js";
import { canEditSpace, getWorkspaceRole, memberWorkspaceIds } from "./permissions.js";

type Row = typeof memoryEntries.$inferSelect;
type Place = Pick<Row, "scope" | "ownerUserId" | "spaceId" | "projectId">;

/** Who reads or writes. */
export interface MemoryReader {
  userId: string;
  /** The identity of the agent; null: the person. */
  agentId: string | null;
  /** Busy with someone else's task: what is its person's own stays out of it. */
  onOthersTask: boolean;
}

const words = new Intl.Segmenter("zh", { granularity: "word" });
/** The words of a text, Chinese ones too. */
const wordsOf = (text: string) => new Set([...words.segment(text.toLowerCase())].flatMap((w) => (w.isWordLike ? w.segment : [])));

/** Whether two titles say the same: most of their words are in both. */
function alike(a: string, b: string): boolean {
  const [x, y] = [wordsOf(a), wordsOf(b)];
  const both = [...x].filter((w) => y.has(w)).length;
  return both > 0 && both / (x.size + y.size - both) >= 0.7;
}

const NOTE_CHARS = 400;

export function createMemory(app: FastifyInstance) {
  const { db } = app;

  function toEntries(rows: Row[], viewerId?: string | null): MemoryEntry[] {
    const ids = (pick: (r: Row) => string | null) => [...new Set(rows.flatMap((r) => pick(r) ?? []))];
    const names = new Map(
      [
        db
          .select({ id: agentIdentities.id, name: agentIdentities.name })
          .from(agentIdentities)
          .where(
            inArray(
              agentIdentities.id,
              ids((r) => r.sourceAgentId),
            ),
          )
          .all(),
        db
          .select({ id: users.id, name: users.name })
          .from(users)
          .where(
            inArray(
              users.id,
              ids((r) => r.writtenByUserId),
            ),
          )
          .all(),
      ].flatMap((found) => found.map((x) => [x.id, x.name] as const)),
    );
    return rows.map(({ ownerUserId: _, writtenByUserId, createdAt, updatedAt, lastVerifiedAt, ...r }) => ({
      ...r,
      ...(viewerId !== undefined && viewerId !== writtenByUserId && r.sourceAgentId
        ? { sourceAgentId: null, sourceName: names.get(writtenByUserId ?? "") ?? "" }
        : { sourceName: names.get(r.sourceAgentId ?? writtenByUserId ?? "") ?? "" }),
      createdAt: createdAt.toISOString(),
      updatedAt: updatedAt.toISOString(),
      lastVerifiedAt: lastVerifiedAt?.toISOString() ?? null,
    }));
  }
  const toEntry = (row: Row) => toEntries([row])[0]!;

  /** What someone may read: their own, and that of the spaces they (and the token they use) reach. */
  function visibleTo(who: MemoryReader): SQL {
    const spaces = memberWorkspaceIds(db, who.userId).filter((id) => getWorkspaceRole(db, who.userId, id));
    const shared = inArray(memoryEntries.spaceId, spaces);
    return who.onOthersTask ? shared : or(eq(memoryEntries.ownerUserId, who.userId), shared)!;
  }

  function find(who: MemoryReader, id: string): Row {
    const row = db
      .select()
      .from(memoryEntries)
      .where(and(eq(memoryEntries.id, id), visibleTo(who)))
      .get();
    if (!row) throw new HttpError(404, "memory_not_found", `There is no memory entry "${id}" you can read. Take the id from memory_list or memory_search.`);
    return row;
  }

  function requireWrite(who: MemoryReader, place: Pick<Place, "scope" | "spaceId">) {
    if (place.scope === "user") {
      if (who.onOthersTask) throw new HttpError(403, "others_task", "You are working on someone else's task: your person's own memory can't be written here.");
    } else if (place.scope === "project" ? !getWorkspaceRole(db, who.userId, place.spaceId!) : !canEditSpace(db, who.userId, place.spaceId!)) {
      throw new HttpError(403, "forbidden", "Only those who can edit this space write in its memory.");
    }
  }

  /** Changing or removing an entry is for the agent that wrote it, for its person, and for an owner of the space. */
  function requireOwn(who: MemoryReader, row: Row) {
    requireWrite(who, row);
    const mine = who.agentId
      ? row.sourceAgentId === who.agentId
      : row.scope === "user" || row.writtenByUserId === who.userId || getWorkspaceRole(db, who.userId, row.spaceId!) === "owner";
    if (!mine)
      throw new HttpError(
        403,
        "not_yours",
        "Only the agent that wrote this entry, or its person, changes or removes it. If it no longer holds, use memory_supersede.",
      );
  }

  function placeOf(who: MemoryReader, input: Pick<MemoryCreateInput, "scope" | "spaceId" | "projectId">): Place {
    if (input.scope === "user") return { scope: "user", ownerUserId: who.userId, spaceId: null, projectId: null };
    if (input.scope === "space") {
      if (!input.spaceId) throw new HttpError(400, "space_required", "Say which space the entry is for.");
      return { scope: "space", ownerUserId: null, spaceId: input.spaceId, projectId: null };
    }
    const project = input.projectId ? db.select().from(agentProjects).where(eq(agentProjects.id, input.projectId)).get() : undefined;
    if (!project || !getWorkspaceRole(db, who.userId, project.spaceId)) {
      throw new HttpError(
        input.projectId ? 404 : 400,
        input.projectId ? "unknown_project" : "project_required",
        "Say which project the entry is for: its id, from project_list.",
      );
    }
    return { scope: "project", ownerUserId: null, spaceId: project.spaceId, projectId: project.id };
  }

  function requireTask(who: MemoryReader, taskId: string | undefined) {
    if (!taskId) return;
    const spaceId = db.select({ s: agentTasks.spaceId }).from(agentTasks).where(eq(agentTasks.id, taskId)).get()?.s;
    if (!spaceId || !getWorkspaceRole(db, who.userId, spaceId)) throw new HttpError(404, "task_not_found", `There is no task "${taskId}" you can read.`);
  }

  const insert = (who: MemoryReader, values: Omit<typeof memoryEntries.$inferInsert, "id">, now: Date) =>
    db
      .insert(memoryEntries)
      .values({
        ...values,
        tags: [...new Set(values.tags)],
        id: randomUUID(),
        writtenByUserId: who.userId,
        sourceAgentId: who.agentId,
        createdAt: now,
        updatedAt: now,
        lastVerifiedAt: values.confidence === "confirmed" ? now : null,
      })
      .returning()
      .get();

  function create(who: MemoryReader, { force, spaceId, projectId, ...input }: MemoryCreateInput, now = new Date()): MemoryEntry {
    const place = placeOf(who, { scope: input.scope, spaceId, projectId });
    requireWrite(who, place);
    requireTask(who, input.sourceTaskId);
    if (!force) {
      const there = db
        .select()
        .from(memoryEntries)
        .where(
          and(
            eq(memoryEntries.status, "active"),
            eq(memoryEntries.scope, place.scope),
            place.ownerUserId ? eq(memoryEntries.ownerUserId, place.ownerUserId) : eq(memoryEntries.spaceId, place.spaceId!),
            place.projectId ? eq(memoryEntries.projectId, place.projectId) : undefined,
          ),
        )
        .all()
        .filter((r) => alike(r.title, input.title) || (!!input.body && r.body === input.body))
        .slice(0, 5);
      if (there.length) {
        throw new HttpError(
          409,
          "memory_duplicate",
          `Not written, there already is: ${there.map((r) => `"${r.title}" (${r.id}, ${r.kind})`).join(", ")}. Read it with memory_list (history_of), then merge: memory_write with its id if you wrote it, memory_supersede otherwise or when it no longer holds; force: true if this really is something else.`,
        );
      }
    }
    return toEntry(insert(who, { ...input, ...place }, now));
  }

  function update(who: MemoryReader, id: string, input: MemoryUpdateInput, now = new Date()): MemoryEntry {
    const row = find(who, id);
    if (row.scope === "project") {
      if (who.agentId) requireOwn(who, row);
      return supersede(who, id, {
        title: input.title ?? row.title, body: input.body ?? row.body, kind: input.kind ?? row.kind,
        tags: input.tags ?? row.tags, confidence: input.confidence ?? row.confidence,
        sourceTaskId: row.sourceTaskId ?? undefined, reason: "revision",
      }, now, true);
    }
    requireOwn(who, row);
    if (row.status !== "active") throw new HttpError(409, "memory_not_active", `This entry is ${row.status}: it is kept as it was. Write a new one.`);
    const set = {
      ...input,
      ...(input.tags ? { tags: [...new Set(input.tags)] } : {}),
      updatedAt: now,
      ...(input.confidence === "confirmed" ? { lastVerifiedAt: now } : {}),
    };
    return toEntry(db.update(memoryEntries).set(set).where(eq(memoryEntries.id, id)).returning().get());
  }

  function supersede(who: MemoryReader, id: string, { reason, ...input }: MemorySupersedeInput, now = new Date(), revision = false): MemoryEntry {
    const old = find(who, id);
    requireWrite(who, old);
    requireTask(who, input.sourceTaskId);
    if (old.status !== "active") {
      const next = db.select({ id: memoryEntries.id }).from(memoryEntries).where(eq(memoryEntries.supersedesId, id)).get();
      throw new HttpError(409, "memory_not_active", `This entry is ${old.status}${next ? `, ${next.id} took its place: supersede that one` : ""}.`);
    }
    return db.transaction(() => {
      db.update(memoryEntries).set({ status: "superseded", updatedAt: now }).where(eq(memoryEntries.id, id)).run();
      const { scope, ownerUserId, spaceId, projectId } = old;
      return toEntry(
        insert(
          who,
          {
            ...input,
            kind: input.kind ?? old.kind,
            tags: input.tags ?? old.tags,
            body: revision ? input.body : `${input.body}\n\n(Replaces “${old.title}”: ${reason})`.trim(),
            scope,
            ownerUserId,
            spaceId,
            projectId,
            supersedesId: id,
          },
          now,
        ),
      );
    });
  }

  /** Archives an entry, or deletes it for good. */
  function remove(who: MemoryReader, id: string, forGood: boolean, now = new Date()): MemoryEntry {
    const row = find(who, id);
    requireOwn(who, row);
    if (!forGood) {
      if (row.status !== "active") throw new HttpError(409, "memory_not_active", `This entry is ${row.status} already.`);
      return toEntry(db.update(memoryEntries).set({ status: "archived", updatedAt: now }).where(eq(memoryEntries.id, id)).returning().get());
    }
    db.transaction(() => {
      // The history of the others stays in one piece.
      db.update(memoryEntries).set({ supersedesId: row.supersedesId }).where(eq(memoryEntries.supersedesId, id)).run();
      db.delete(memoryEntries).where(eq(memoryEntries.id, id)).run();
    });
    return toEntry(row);
  }

  function list(who: MemoryReader, query: MemoryListQuery): MemoryListResponse {
    // shortcut: reads every entry in reach, without an index on the text; use FTS5 once there are tens of thousands.
    const text = sql`lower(${memoryEntries.title} || ' ' || ${memoryEntries.body} || ' ' || ${memoryEntries.tags})`;
    const where = and(
      visibleTo(who),
      query.status === "all" ? undefined : eq(memoryEntries.status, query.status),
      query.scope ? eq(memoryEntries.scope, query.scope) : undefined,
      query.space ? eq(memoryEntries.spaceId, query.space) : undefined,
      query.project ? eq(memoryEntries.projectId, query.project) : undefined,
      query.kind ? eq(memoryEntries.kind, query.kind) : undefined,
      ...(query.q?.toLowerCase().split(/\s+/).filter(Boolean) ?? []).map((word) => sql`instr(${text}, ${word}) > 0`),
    );
    const total = db.select({ n: count() }).from(memoryEntries).where(where).get()!.n;
    const rows = db
      .select()
      .from(memoryEntries)
      .where(where)
      .orderBy(desc(memoryEntries.updatedAt), desc(memoryEntries.id))
      .limit(query.limit)
      .offset(query.offset)
      .all();
    const next = query.offset + rows.length;
    return { entries: toEntries(rows, who.userId), total, nextOffset: rows.length && next < total ? next : null };
  }

  /** An entry, and what stood in its place before and since, the latest first. */
  function history(who: MemoryReader, id: string): { entry: MemoryEntry; history: MemoryEntry[] } {
    const row = find(who, id);
    const chain = [row];
    for (let r: Row | undefined = row; (r = db.select().from(memoryEntries).where(eq(memoryEntries.supersedesId, r.id)).get());) chain.unshift(r);
    for (let r: Row | undefined = row; r?.supersedesId && (r = db.select().from(memoryEntries).where(eq(memoryEntries.id, r.supersedesId)).get());)
      chain.push(r);
    return { entry: toEntries([row], who.userId)[0]!, history: toEntries(chain, who.userId) };
  }

  /**
   * What a task comes with: the latest decisions and progress of its project and space, and, when it is for
   * `userId` themselves, how they like things done, what its text speaks of first.
   */
  function notesFor(place: { spaceId: string; projectId: string | null; userId: string | null; text: string }): MemoryNote[] {
    const active = (kinds: MemoryKind[], where: SQL | undefined) =>
      db
        .select()
        .from(memoryEntries)
        .where(and(eq(memoryEntries.status, "active"), inArray(memoryEntries.kind, kinds), where))
        .orderBy(desc(memoryEntries.updatedAt));
    const here = and(
      eq(memoryEntries.spaceId, place.spaceId),
      or(eq(memoryEntries.scope, "space"), place.projectId ? and(eq(memoryEntries.scope, "project"), eq(memoryEntries.projectId, place.projectId)) : undefined),
    );
    const about = wordsOf(place.text);
    const score = (r: Row) => [...wordsOf(`${r.title} ${r.tags.join(" ")}`)].filter((w) => about.has(w)).length;
    const own = !place.projectId && place.userId ? active(["habit", "preference", "correction"], eq(memoryEntries.ownerUserId, place.userId)).all() : [];
    const rows = [
      ...active(["decision", "correction"], here).limit(10).all(),
      ...active(["progress"], and(here, eq(memoryEntries.scope, "space"))).limit(1).all(),
      ...(place.projectId ? active(["progress"], and(here, eq(memoryEntries.scope, "project"))).limit(1).all() : []),
      ...own
        .map((r) => ({ r, s: score(r) }))
        .sort((a, b) => b.s - a.s)
        .slice(0, 10)
        .map(({ r }) => r),
    ];
    return toEntries(rows, place.userId ?? null).map(({ id, scope, kind, title, body, confidence, sourceName, updatedAt }) => ({
      id,
      scope,
      kind,
      title,
      body: body.slice(0, NOTE_CHARS),
      truncated: body.length > NOTE_CHARS,
      confidence,
      sourceName,
      updatedAt,
    }));
  }

  return { create, update, supersede, remove, list, history, notesFor };
}
export type Memory = ReturnType<typeof createMemory>;
