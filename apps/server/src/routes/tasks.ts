import type { FastifyPluginAsync } from "fastify";
import { randomUUID } from "node:crypto";
import {
  addTaskInput,
  agendaQuery,
  checkTaskInput,
  DAY_REMINDER_HOUR,
  dayString,
  t,
  updateTaskInput,
  zonedInstant,
  type AgendaItem,
} from "@nootion/shared";
import { forbidden, HttpError, parseBody, requireUser } from "../http.js";
import { and, eq, isNull } from "drizzle-orm";
import { pages } from "../db/schema.js";
import { getPageRole, requirePageRole } from "../permissions.js";
import { appendContent, editContent, readContent, type ProseMirrorNode } from "../collab.js";
import { listProperties } from "../databases.js";
import { sourceEvents } from "../ical.js";
import { ensureJournal, openDailyNote } from "../journal.js";
import { listReminders } from "../reminders.js";
import { assertUnlocked } from "../locks.js";
import { changeTask, findTaskByKey, findTasks, listTasks, noteTaskChecked, setTaskChecked } from "../tasks.js";

/** A date as pages keep it, with its reminder `reminder` minutes before (at 9 for a day without a time). */
function dateAttrs(date: string, reminder: number | null, userId: string, timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone) {
  const [y, m, d] = date.slice(0, 10).split("-").map(Number) as [number, number, number];
  const [hh, mm] = date.length > 10 ? (date.slice(11).split(":").map(Number) as [number, number]) : [DAY_REMINDER_HOUR, 0];
  const remindAt = reminder === null ? null : new Date(zonedInstant(y, m, d, hh, mm, timeZone).getTime() - reminder * 60_000).toISOString();
  return { date, reminder, remindAt, remindUser: reminder === null ? null : userId };
}

/** "Tasks": the to-dos of every page one can read, checked from the list. */
export const taskRoutes: FastifyPluginAsync = async (app) => {
  const { db } = app;

  app.get("/tasks", async (req) => {
    const user = requireUser(req);
    const q = req.query as Record<string, string | undefined>;
    return listTasks(db, user.id, {
      workspaceId: q.workspaceId || undefined,
      mine: q.mine === "1" || q.mine === "true",
      dated: q.dated === "1" || q.dated === "true",
    });
  });

  /** Checks or unchecks a to-do in its page, as if done there: people with the page open see it at once. */
  app.post("/tasks/check", async (req) => {
    const user = requireUser(req);
    const input = parseBody(checkTaskInput, req.body);
    const { page } = requirePageRole(db, user.id, input.pageId, "editor");
    assertUnlocked(page);
    const task = findTaskByKey(findTasks(readContent(app.collab, db, input.pageId)), input.key);
    // The page changed since the list was shown: nothing is checked by mistake.
    if (!task || task.text !== input.text) throw new HttpError(409, "task_changed", t("tasks.changed"));
    let ok = true;
    await editContent(app.collab, db, input.pageId, (doc) => {
      ok = setTaskChecked(doc, task, input.checked, input.today);
    });
    if (!ok) throw new HttpError(409, "task_changed", t("tasks.changed"));
    noteTaskChecked(db, input.pageId, task.position, input.checked);
    return { ok: true };
  });

  /** Writes a new to-do at the end of a page, or of the person's daily note. */
  app.post("/tasks", async (req) => {
    const user = requireUser(req);
    const input = parseBody(addTaskInput, req.body);
    if (input.pageId) assertUnlocked(requirePageRole(db, user.id, input.pageId, "editor").page);
    else {
      if (user.role === "guest") throw forbidden();
      requirePageRole(db, user.id, ensureJournal(db, user.id), "editor");
    }
    const pageId = input.pageId ?? (await openDailyNote(db, app.collab, app.config.dataDir, user.id, input.today ?? dayString(new Date()))).page.id;
    const { page } = requirePageRole(db, user.id, pageId, "editor");
    if (page.kind === "database") throw new HttpError(400, "not_a_page", t("error.notAPage"));
    const line: ProseMirrorNode[] = [{ type: "text", text: input.date ? `${input.text} ` : input.text }];
    if (input.date) line.push({ type: "dateMention", attrs: { id: randomUUID(), ...dateAttrs(input.date, input.reminder ?? null, user.id, input.timeZone) } });
    const item = { type: "taskItem", attrs: { checked: false, ...(input.repeat ? { repeat: input.repeat } : {}) }, content: [{ type: "paragraph", content: line }] };
    await appendContent(app.collab, db, pageId, [{ type: "taskList", content: [item] }], { beforeBlankLine: true });
    db.update(pages).set({ updatedAt: new Date(), updatedBy: user.id }).where(eq(pages.id, pageId)).run();
    return { pageId, pageTitle: page.title };
  });

  /** Changes a to-do's text or date where it is written. */
  app.patch("/tasks", async (req) => {
    const user = requireUser(req);
    const input = parseBody(updateTaskInput, req.body);
    const { page } = requirePageRole(db, user.id, input.pageId, "editor");
    assertUnlocked(page);
    const content = readContent(app.collab, db, input.pageId);
    const task = findTaskByKey(findTasks(content), input.key);
    if (!task || task.text !== input.text) throw new HttpError(409, "task_changed", t("tasks.changed"));
    let date: Record<string, unknown> | null | undefined;
    if (input.date === null) date = null;
    else if (input.date !== undefined || input.reminder !== undefined) {
      const day = input.date ?? task.date;
      if (!day) throw new HttpError(400, "no_date", t("tasks.changed"));
      const old = dateIn(content, task.position);
      const reminder = input.reminder !== undefined ? input.reminder : typeof old?.reminder === "number" && old.remindUser === user.id ? old.reminder : null;
      date = { ...(old?.id ? {} : { id: randomUUID() }), ...dateAttrs(day, reminder, user.id, input.timeZone) };
      // Someone else's reminder stays theirs, moved with the date.
      if (input.reminder === undefined && typeof old?.reminder === "number" && old.remindUser && old.remindUser !== user.id)
        date = { ...date, ...dateAttrs(day, old.reminder, String(old.remindUser), input.timeZone) };
    }
    let ok = true;
    await editContent(app.collab, db, input.pageId, (doc) => {
      ok = changeTask(doc, task, { ...(input.newText !== undefined ? { text: input.newText } : {}), ...(date !== undefined ? { date } : {}) });
    });
    if (!ok) throw new HttpError(409, "task_changed", t("tasks.changed"));
    db.update(pages).set({ updatedAt: new Date(), updatedBy: user.id }).where(eq(pages.id, input.pageId)).run();
    return { ok: true };
  });

  /** What is planned from a day to another: rows of every database by their dates, dated to-dos, reminders. */
  app.get("/agenda", async (req) => {
    const user = requireUser(req);
    const { from, to } = parseBody(agendaQuery, req.query);
    const within = (start: string, end?: string | null) => start.slice(0, 10) <= to && (end ?? start).slice(0, 10) >= from;
    const items: AgendaItem[] = [];
    const databases = db
      .select({ id: pages.id })
      .from(pages)
      .where(and(eq(pages.kind, "database"), eq(pages.template, false), isNull(pages.deletedAt)))
      .all()
      .filter((d) => getPageRole(db, user.id, d.id));
    for (const { id } of databases)
      for (const p of listProperties(db, id)) {
        if (p.type !== "date") continue;
        for (const e of sourceEvents(db, user.id, [{ databaseId: id, propertyId: p.id, color: "blue" }], ""))
          if (within(e.start, e.end))
            items.push({ kind: "row", title: e.title, start: e.start, end: e.end, pageId: e.url.slice("/page/".length), source: `${e.calendar} · ${p.name}`, databaseId: id });
      }
    const tasks = listTasks(db, user.id, { dated: true }).tasks.filter((x) => within(x.date!));
    for (const x of tasks) items.push({ kind: "task", title: x.text, start: x.date!, end: null, pageId: x.pageId, source: x.pageTitle, key: x.key });
    for (const r of listReminders(db, user.id))
      if (within(r.date) && !tasks.some((x) => x.pageId === r.pageId && x.date === r.date))
        items.push({ kind: "reminder", title: r.text || r.pageTitle, start: r.date, end: null, pageId: r.pageId, source: r.pageTitle });
    items.sort((a, b) => a.start.localeCompare(b.start));
    return { items: items.slice(0, 500) };
  });
};

/** The attributes of the first date in a to-do's line. */
function dateIn(content: ProseMirrorNode | null | undefined, position: number): Record<string, unknown> | undefined {
  let n = 0;
  let found: Record<string, unknown> | undefined;
  const walk = (node: ProseMirrorNode) => {
    if (node.type === "taskItem" && n++ === position) found = node.content?.[0]?.content?.find((c) => c.type === "dateMention")?.attrs ?? undefined;
    for (const c of node.content ?? []) walk(c);
  };
  if (content) walk(content);
  return found;
}
