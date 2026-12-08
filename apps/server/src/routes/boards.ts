import type { FastifyPluginAsync } from "fastify";
import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, max, sql } from "drizzle-orm";
import {
  createBoardInput,
  createCardInput,
  defaultBoardStages,
  t,
  updateBoardInput,
  updateCardInput,
  type BoardCard,
  type BoardData,
  type BoardPerson,
  type MyBoardCard,
} from "@nootion/shared";
import { boardCards, boards, effectiveWorkspaceMembers, users, workspaces } from "../db/schema.js";
import type { Db } from "../db/index.js";
import { HttpError, notFound, parseBody, requireUser } from "../http.js";
import { getWorkspaceRole, memberWorkspaceIds, requireWorkspaceRole } from "../permissions.js";
import { avatarUrl } from "../users.js";

const ANY_ROLE = ["owner", "editor", "commenter", "viewer"] as const;
const EDIT_ROLES = ["owner", "editor"] as const;

type BoardRow = typeof boards.$inferSelect;
type CardRow = typeof boardCards.$inferSelect;

const toCard = (c: CardRow): BoardCard => ({
  id: c.id,
  boardId: c.boardId,
  stageId: c.stageId,
  title: c.title,
  notes: c.notes,
  assignees: c.assignees,
  due: c.due,
  position: c.position,
  createdBy: c.createdBy,
  updatedAt: c.updatedAt.toISOString(),
});

/** People of a space, by themselves or through a group: who its cards can be assigned to. */
function peopleOf(db: Db, workspaceId: string): BoardPerson[] {
  return db
    .selectDistinct({ id: users.id, name: users.name, avatar: users.avatar })
    .from(effectiveWorkspaceMembers)
    .innerJoin(users, eq(users.id, effectiveWorkspaceMembers.userId))
    .where(eq(effectiveWorkspaceMembers.workspaceId, workspaceId))
    .orderBy(asc(users.name))
    .all()
    .map((u) => ({ id: u.id, name: u.name, avatarUrl: avatarUrl(u) }));
}

const canEdit = (db: Db, userId: string, workspaceId: string) => {
  const role = getWorkspaceRole(db, userId, workspaceId);
  return role === "owner" || role === "editor";
};

/** A board the user can see (404 otherwise), and whether they can change it. */
function readBoard(db: Db, userId: string, id: string, edit = false): BoardRow {
  const board = db.select().from(boards).where(eq(boards.id, id)).get();
  if (!board) throw notFound();
  requireWorkspaceRole(db, userId, board.workspaceId, edit ? EDIT_ROLES : ANY_ROLE);
  return board;
}

/** Assignees kept to people of the space. */
function cleanAssignees(db: Db, workspaceId: string, ids: string[]): string[] {
  const people = new Set(peopleOf(db, workspaceId).map((p) => p.id));
  return [...new Set(ids)].filter((id) => people.has(id));
}

/** Puts a card in a stage, before another card of it (or at its end), and numbers the stage's cards again. */
function place(db: Db, card: CardRow, stageId: string, before: string | null | undefined) {
  const others = db
    .select({ id: boardCards.id })
    .from(boardCards)
    .where(and(eq(boardCards.boardId, card.boardId), eq(boardCards.stageId, stageId)))
    .orderBy(asc(boardCards.position), asc(boardCards.createdAt))
    .all()
    .map((c) => c.id)
    .filter((id) => id !== card.id);
  const at = before ? others.indexOf(before) : -1;
  others.splice(at < 0 ? others.length : at, 0, card.id);
  others.forEach((id, position) => db.update(boardCards).set({ position }).where(eq(boardCards.id, id)).run());
}

/**
 * Progress boards: several per space, each a list of named stages that cards move through. Members of the space read
 * them; its owners and editors change them. Cards assigned to someone are also on their Home page (`/boards/mine`).
 */
export const boardRoutes: FastifyPluginAsync = async (app) => {
  const { db } = app;

  app.get<{ Querystring: { workspaceId?: string } }>("/", async (req) => {
    const user = requireUser(req);
    const ids = req.query.workspaceId ? [req.query.workspaceId] : memberWorkspaceIds(db, user.id);
    const readable = ids.filter((id) => getWorkspaceRole(db, user.id, id));
    if (!readable.length) return { boards: [] };
    const rows = db
      .select({ id: boards.id, workspaceId: boards.workspaceId, title: boards.title })
      .from(boards)
      .where(inArray(boards.workspaceId, readable))
      .orderBy(asc(boards.position), asc(boards.createdAt))
      .all();
    return { boards: rows };
  });

  app.post("/", async (req) => {
    const user = requireUser(req);
    const input = parseBody(createBoardInput, req.body);
    requireWorkspaceRole(db, user.id, input.workspaceId, EDIT_ROLES);
    const last =
      db
        .select({ n: max(boards.position) })
        .from(boards)
        .where(eq(boards.workspaceId, input.workspaceId))
        .get()?.n ?? -1;
    const id = randomUUID();
    db.insert(boards)
      .values({
        id,
        workspaceId: input.workspaceId,
        title: input.title.trim() || t("boards.untitled"),
        stages: defaultBoardStages(),
        position: last + 1,
        createdBy: user.id,
      })
      .run();
    return { board: { id, workspaceId: input.workspaceId, title: input.title.trim() || t("boards.untitled") } };
  });

  // The reader's cards, from every board of their spaces: assigned to them, or made by them for nobody.
  app.get("/mine", async (req) => {
    const user = requireUser(req);
    const spaces = memberWorkspaceIds(db, user.id).filter((id) => getWorkspaceRole(db, user.id, id));
    if (!spaces.length) return { cards: [] };
    const rows = db
      .select({ card: boardCards, board: boards, workspaceName: workspaces.name })
      .from(boardCards)
      .innerJoin(boards, eq(boards.id, boardCards.boardId))
      .innerJoin(workspaces, eq(workspaces.id, boards.workspaceId))
      .where(
        and(
          inArray(boards.workspaceId, spaces),
          sql`(exists (select 1 from json_each(${boardCards.assignees}) where value = ${user.id})
            or (${boardCards.createdBy} = ${user.id} and json_array_length(${boardCards.assignees}) = 0))`,
        ),
      )
      .orderBy(asc(boardCards.position), asc(boardCards.createdAt))
      .all();
    const editable = new Map(spaces.map((id) => [id, canEdit(db, user.id, id)]));
    const people = new Map<string, BoardPerson[]>();
    const peopleIn = (id: string) => people.get(id) ?? people.set(id, peopleOf(db, id)).get(id)!;
    const cards: MyBoardCard[] = [];
    for (const { card, board, workspaceName } of rows) {
      const stage = board.stages.find((s) => s.id === card.stageId) ?? board.stages[0];
      if (!stage) continue;
      cards.push({
        ...toCard(card),
        boardTitle: board.title,
        workspaceId: board.workspaceId,
        workspaceName,
        stage,
        stages: board.stages,
        canEdit: editable.get(board.workspaceId) ?? false,
        people: peopleIn(board.workspaceId),
      });
    }
    return { cards };
  });

  app.get<{ Params: { id: string } }>("/:id", async (req) => {
    const user = requireUser(req);
    const board = readBoard(db, user.id, req.params.id);
    const cards = db
      .select()
      .from(boardCards)
      .where(eq(boardCards.boardId, board.id))
      .orderBy(asc(boardCards.position), asc(boardCards.createdAt))
      .all()
      .map(toCard);
    const data: BoardData = {
      id: board.id,
      workspaceId: board.workspaceId,
      title: board.title,
      stages: board.stages,
      cards,
      people: peopleOf(db, board.workspaceId),
      canEdit: canEdit(db, user.id, board.workspaceId),
    };
    return { board: data };
  });

  app.patch<{ Params: { id: string } }>("/:id", async (req) => {
    const user = requireUser(req);
    const board = readBoard(db, user.id, req.params.id, true);
    const input = parseBody(updateBoardInput, req.body);
    if (input.stages) {
      // A stage taken away must be empty: its cards would be lost.
      const kept = new Set(input.stages.map((s) => s.id));
      const used = db.selectDistinct({ stageId: boardCards.stageId }).from(boardCards).where(eq(boardCards.boardId, board.id)).all();
      if (used.some((u) => !kept.has(u.stageId))) throw new HttpError(409, "stage_not_empty", t("boards.stageNotEmpty"));
    }
    db.update(boards)
      .set({
        ...(input.title !== undefined ? { title: input.title.trim() || t("boards.untitled") } : {}),
        ...(input.stages ? { stages: input.stages } : {}),
        updatedAt: new Date(),
      })
      .where(eq(boards.id, board.id))
      .run();
    return { ok: true };
  });

  app.delete<{ Params: { id: string } }>("/:id", async (req) => {
    const user = requireUser(req);
    const board = readBoard(db, user.id, req.params.id, true);
    db.delete(boards).where(eq(boards.id, board.id)).run();
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>("/:id/cards", async (req) => {
    const user = requireUser(req);
    const board = readBoard(db, user.id, req.params.id, true);
    const input = parseBody(createCardInput, req.body);
    if (!board.stages.some((s) => s.id === input.stageId)) throw notFound();
    const last =
      db
        .select({ n: max(boardCards.position) })
        .from(boardCards)
        .where(and(eq(boardCards.boardId, board.id), eq(boardCards.stageId, input.stageId)))
        .get()?.n ?? -1;
    const row = db
      .insert(boardCards)
      .values({
        id: randomUUID(),
        boardId: board.id,
        stageId: input.stageId,
        title: input.title,
        assignees: cleanAssignees(db, board.workspaceId, input.assignees),
        due: input.due,
        position: last + 1,
        createdBy: user.id,
      })
      .returning()
      .get();
    return { card: toCard(row) };
  });

  app.patch<{ Params: { id: string; cardId: string } }>("/:id/cards/:cardId", async (req) => {
    const user = requireUser(req);
    const board = readBoard(db, user.id, req.params.id, true);
    const input = parseBody(updateCardInput, req.body);
    const card = db
      .select()
      .from(boardCards)
      .where(and(eq(boardCards.id, req.params.cardId), eq(boardCards.boardId, board.id)))
      .get();
    if (!card) throw notFound();
    if (input.stageId !== undefined && !board.stages.some((s) => s.id === input.stageId)) throw notFound();
    const row = db.transaction((tx) => {
      const updated = tx
        .update(boardCards)
        .set({
          ...(input.stageId !== undefined ? { stageId: input.stageId } : {}),
          ...(input.title !== undefined ? { title: input.title } : {}),
          ...(input.notes !== undefined ? { notes: input.notes } : {}),
          ...(input.assignees !== undefined ? { assignees: cleanAssignees(db, board.workspaceId, input.assignees) } : {}),
          ...(input.due !== undefined ? { due: input.due } : {}),
          updatedAt: new Date(),
        })
        .where(eq(boardCards.id, card.id))
        .returning()
        .get();
      if (input.before !== undefined || (input.stageId !== undefined && input.stageId !== card.stageId)) place(db, updated, updated.stageId, input.before);
      return tx.select().from(boardCards).where(eq(boardCards.id, card.id)).get()!;
    });
    return { card: toCard(row) };
  });

  app.delete<{ Params: { id: string; cardId: string } }>("/:id/cards/:cardId", async (req) => {
    const user = requireUser(req);
    const board = readBoard(db, user.id, req.params.id, true);
    db.delete(boardCards)
      .where(and(eq(boardCards.id, req.params.cardId), eq(boardCards.boardId, board.id)))
      .run();
    return { ok: true };
  });
};
