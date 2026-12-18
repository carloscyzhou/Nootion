import { useEffect, useMemo } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AtSign, Bell, CalendarClock, ListChecks, MessageSquare } from "lucide-react";
import { calendarSources, intlLocale, localDay, shiftDate, t, type CalendarSource } from "@nootion/shared";
import type { JSONContent } from "@tiptap/core";
import { api } from "../lib/api";
import { pageTitle } from "../lib/tree";
import { pageIcon } from "../lib/icons";
import { useReminders, formatMentionDate } from "../lib/reminders";
import { useCommentNotifications } from "../comments/queries";
import { useSourceDatabases } from "../database/CalendarBlockView";
import { OPTION_CLASSES } from "../database/format";
import { dayLabel, useUpcoming } from "../editor/HomeWidgets";
import { useTasks } from "../tasks/queries";
import { byDate, TaskLine } from "../tasks/TasksPage";

const DAYS = 7;
const TASKS = 8;
const NOTIFICATIONS = 6;

/**
 * The databases of the "Upcoming events" widget of the person's Home page; without one (or with none chosen in it),
 * every calendar they can read (the databases with a calendar view).
 */
function useHomeSources() {
  return useQuery({
    queryKey: ["widget", "home-sources"],
    queryFn: async () => {
      const { pageId } = await api<{ pageId: string }>("/home");
      const { content } = await api<{ content: JSONContent }>(`/pages/${pageId}/content`);
      const find = (n: JSONContent): JSONContent | null =>
        n.type === "upcomingEvents" ? n : (n.content ?? []).reduce<JSONContent | null>((found, c) => found ?? find(c), null);
      const chosen = calendarSources(find(content)?.attrs?.sources) as CalendarSource[];
      if (chosen.length) return chosen;
      return calendarSources((await api<{ sources: unknown }>("/pages/calendars")).sources) as CalendarSource[];
    },
    staleTime: 60_000,
  });
}

function Section({ icon, title, count, children }: { icon: React.ReactNode; title: string; count?: number; children: React.ReactNode }) {
  return (
    <section className="px-3 pt-3">
      <h2 className="mb-1 flex items-center gap-1.5 px-1 text-xs font-semibold tracking-wide text-neutral-500 uppercase">
        {icon} {title}
        {!!count && (
          <span className="ml-auto rounded-full bg-neutral-200 px-1.5 text-[10px] text-neutral-600 dark:bg-neutral-800 dark:text-neutral-300">{count}</span>
        )}
      </h2>
      {children}
    </section>
  );
}

const empty = "px-1 py-1.5 text-sm text-neutral-400";
const row = "flex min-w-0 items-center gap-2 rounded-md px-1 py-1 text-sm hover:bg-neutral-100 dark:hover:bg-neutral-800";

function Upcoming() {
  const sources = useHomeSources();
  const { loaded } = useSourceDatabases(sources.data ?? [], null);
  const today = localDay(new Date());
  const events = useUpcoming(loaded, today, shiftDate(today, DAYS));
  if (sources.data && !sources.data.length) return <p className={empty}>{t("deskWidget.noEvents")}</p>;
  if (!events.length) return <p className={empty}>{sources.data ? t("widget.upcomingEmpty", { count: DAYS }) : t("common.loading")}</p>;
  return events.slice(0, 10).map((e) => (
    <a key={e.key} href={`/page/${e.row.id}`} className={row} data-widget-event>
      <span className={`h-3 w-1 shrink-0 rounded-full ${OPTION_CLASSES[e.color]}`} />
      <span className="truncate">
        {e.row.icon && <>{pageIcon(e.row.icon)} </>}
        {pageTitle(e.row.title)}
      </span>
      <span className={`ml-auto shrink-0 text-xs first-letter:uppercase ${e.day === today ? "text-red-500" : "text-neutral-400"}`}>
        {[dayLabel(e.day, today), e.time].filter(Boolean).join(" · ")}
      </span>
    </a>
  ));
}

function Tasks() {
  const query = useTasks({ dated: true });
  const today = localDay(new Date());
  // Overdue, today and the next days first.
  const tasks = useMemo(() => [...(query.data?.tasks ?? [])].sort(byDate).slice(0, TASKS), [query.data]);
  if (!query.data) return <p className={empty}>{t("common.loading")}</p>;
  if (!tasks.length) return <p className={empty}>{t("deskWidget.noTasks")}</p>;
  return (
    <ul className="-mx-2">
      {tasks.map((task) => (
        <TaskLine key={`${task.pageId}/${task.key}`} task={task} today={today} showPage />
      ))}
    </ul>
  );
}

function Notifications() {
  const comments = useCommentNotifications();
  const reminders = useReminders();
  const due = (reminders.data ?? []).filter((r) => r.due);
  const unread = (comments.data ?? []).filter((n) => !n.read);
  if (!comments.data && !reminders.data) return <p className={empty}>{t("common.loading")}</p>;
  if (!due.length && !unread.length) return <p className={empty}>{t("deskWidget.noNotifications")}</p>;
  return (
    <>
      {unread.slice(0, NOTIFICATIONS).map((n) => (
        <a key={n.id} href={n.threadId ? `/page/${n.pageId}?comment=${n.threadId}` : `/page/${n.pageId}`} className={`${row} items-start`}>
          <span className="mt-0.5 shrink-0 text-blue-600">{n.kind === "reply" ? <MessageSquare size={14} /> : <AtSign size={14} />}</span>
          <span className="min-w-0 flex-1">
            <span className="block truncate">
              <b className="font-medium">{n.actorName}</b> · {pageTitle(n.pageTitle)}
            </span>
            {n.excerpt && <span className="block truncate text-xs text-neutral-500">{n.excerpt}</span>}
          </span>
        </a>
      ))}
      {due.slice(0, NOTIFICATIONS).map((r) => (
        <a key={r.id} href={`/page/${r.pageId}`} className={`${row} items-start`}>
          <span className="mt-0.5 shrink-0 text-amber-600">
            <Bell size={14} />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block truncate">{r.text || pageTitle(r.pageTitle)}</span>
            <span className="block truncate text-xs text-neutral-500">
              {formatMentionDate(r.date)} · {pageTitle(r.pageTitle)}
            </span>
          </span>
        </a>
      ))}
    </>
  );
}

/**
 * A small view of what is coming up, for the desktop app's menu bar icon: events of the next days (the databases of the
 * Home page's "Upcoming events" widget), dated to-dos and unread notifications. Links load the page for real, which the
 * desktop app opens in its main window.
 */
export function WidgetPage() {
  const qc = useQueryClient();
  // The desktop app tells it when its window shows again: everything is asked again.
  useEffect(() => {
    const refresh = () => void qc.invalidateQueries();
    window.addEventListener("nootion:widget-shown", refresh);
    return () => window.removeEventListener("nootion:widget-shown", refresh);
  }, [qc]);
  const comments = useCommentNotifications();
  const unread = (comments.data ?? []).filter((n) => !n.read).length;
  return (
    <div
      className="flex h-screen flex-col overflow-hidden bg-white text-neutral-900 dark:bg-neutral-900 dark:text-neutral-100"
      data-desk-widget
      onClickCapture={(e) => {
        // In-app links would only change this small view: the page is loaded instead.
        const a = (e.target as HTMLElement).closest("a");
        const href = a?.getAttribute("href");
        if (!href?.startsWith("/") || e.defaultPrevented) return;
        e.preventDefault();
        e.stopPropagation();
        window.location.assign(href);
      }}
    >
      <header className="flex items-center gap-2 border-b border-neutral-200 px-4 py-2.5 dark:border-neutral-800">
        <span className="text-sm font-semibold">{t("deskWidget.title")}</span>
        <span className="text-xs text-neutral-400 first-letter:uppercase">
          {new Date().toLocaleDateString(intlLocale(), { weekday: "long", day: "numeric", month: "long" })}
        </span>
        <a href="/" className="ml-auto rounded px-2 py-0.5 text-xs text-blue-600 hover:bg-neutral-100 dark:hover:bg-neutral-800">
          {t("deskWidget.open")}
        </a>
      </header>
      <div className="flex-1 overflow-y-auto pb-3">
        <Section icon={<CalendarClock size={12} />} title={t("widget.upcoming")}>
          <Upcoming />
        </Section>
        <Section icon={<ListChecks size={12} />} title={t("tasks.title")}>
          <Tasks />
        </Section>
        <Section icon={<Bell size={12} />} title={t("reminders.title")} count={unread}>
          <Notifications />
        </Section>
      </div>
    </div>
  );
}
