import { z } from "zod";
import { shiftDate } from "./views.js";
import { parseTaskRepeat } from "./taskRepeat.js";

/**
 * "Tasks": every to-do (checkbox of the editor) of the pages a person can read, in one list. Database rows keep their
 * own filtered views; this is about the checkboxes written in pages.
 */
export interface TaskEntry {
  pageId: string;
  pageTitle: string;
  pageIcon: string | null;
  workspaceId: string;
  /** Finds the to-do in its page: "b:<blockId>" when it has a block id of its own, else "i:<n>", its rank in the page. */
  key: string;
  /** Its line, without its date. */
  text: string;
  checked: boolean;
  /** The first date written in its line ("2026-11-20" or "2026-11-20T09:00"), if any. */
  date: string | null;
  /** It mentions the person asking. */
  mentionsMe: boolean;
  /** How it repeats (see parseTaskRepeat), if it does. */
  repeat: string | null;
  /** When it was checked, for the ones checked lately. */
  checkedAt: string | null;
  /** The person can check it (they may edit the page). */
  canEdit: boolean;
}

export interface TasksResponse {
  /** To-dos still to do, page by page (the pages changed most recently first), in the order of each page. */
  tasks: TaskEntry[];
  /** To-dos checked in the last days, the most recent first. */
  done: TaskEntry[];
  /** There were more to-dos than listed. */
  truncated: boolean;
}

/** How many days "Done lately" goes back. */
export const TASKS_DONE_DAYS = 7;

export const checkTaskInput = z.object({
  pageId: z.string().min(1).max(100),
  key: z.string().min(1).max(200),
  /** The to-do's text as the list showed it: if the page changed meanwhile, nothing is checked. */
  text: z.string().max(2000),
  checked: z.boolean(),
  /** The day it is for the person ("YYYY-MM-DD"), for a repeating to-do's next day. */
  today: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
});
export type CheckTaskInput = z.infer<typeof checkTaskInput>;

const taskDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
/** A day, or a day and a time, as written in a to-do's line. */
const taskDate = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])(T([01]\d|2[0-3]):[0-5]\d)?$/);
/** Minutes before the date when the person is reminded; null for no reminder. */
const taskReminder = z.number().int().min(0).max(525_600).nullable();
const taskZone = z
  .string()
  .max(64)
  .refine((tz) => {
    try {
      new Intl.DateTimeFormat("en", { timeZone: tz });
      return true;
    } catch {
      return false;
    }
  });

export const addTaskInput = z.object({
  text: z.string().trim().min(1).max(500),
  date: taskDate.nullable().optional(),
  reminder: taskReminder.optional(),
  repeat: z
    .string()
    .refine((r) => !!parseTaskRepeat(r))
    .nullable()
    .optional(),
  /** The page it is written in; the person's daily note of `today` otherwise. */
  pageId: z.string().min(1).max(100).optional(),
  /** The day it is for the person. */
  today: taskDay.optional(),
  /** The person's time zone, for the reminder. */
  timeZone: taskZone.optional(),
});
export type AddTaskInput = z.infer<typeof addTaskInput>;

export const updateTaskInput = z.object({
  pageId: z.string().min(1).max(100),
  key: z.string().min(1).max(200),
  /** The to-do's text as the list showed it: if the page changed meanwhile, nothing is changed. */
  text: z.string().max(2000),
  newText: z.string().trim().min(1).max(500).optional(),
  /** Its new date; null removes it. */
  date: taskDate.nullable().optional(),
  reminder: taskReminder.optional(),
  timeZone: taskZone.optional(),
});
export type UpdateTaskInput = z.infer<typeof updateTaskInput>;

export const agendaQuery = z.object({ from: taskDay, to: taskDay });

/** What is planned on some days: dated rows of databases, dated to-dos and dates with a reminder written in pages. */
export interface AgendaItem {
  kind: "row" | "task" | "reminder";
  title: string;
  start: string;
  end: string | null;
  /** The row's page, or the page the to-do or the date is in. */
  pageId: string;
  /** The database, or the page's title. */
  source: string;
  databaseId?: string;
  /** For a to-do: its key, to check or change it. */
  key?: string;
}

export const TASK_DATE_GROUPS = ["overdue", "today", "week", "later", "none"] as const;
export type TaskDateGroup = (typeof TASK_DATE_GROUPS)[number];

/** Where a to-do goes when the list is grouped by date: overdue, today, the next 7 days, later, or no date. */
export function taskDateGroup(date: string | null, today: string): TaskDateGroup {
  if (!date) return "none";
  const day = date.slice(0, 10);
  if (day < today) return "overdue";
  if (day === today) return "today";
  if (day <= shiftDate(today, 7)) return "week";
  return "later";
}
