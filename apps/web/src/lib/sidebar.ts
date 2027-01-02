import { t } from "@nootion/shared";

/**
 * What the sidebar keeps in plain sight versus what it tucks into the "more" pop-up on wide screens.
 * On wide screens the middle of the sidebar is the page tree, so the entries that are not daily drivers
 * (a quick note, today's note, notifications, tasks, all pages, the graph) move behind one "more" button,
 * whose pop-up opens to the right. Search, the home page and Agent stay outside. On phones the whole
 * sidebar scrolls, so everything stays where it was.
 */
export type SidebarEntryKey = "capture" | "daily" | "reminders" | "tasks" | "pages" | "graph";

export const sidebarMoreEntries = ({
  guest,
  dailyNotes,
  due,
}: {
  guest: boolean;
  dailyNotes: boolean;
  due: number;
}): { key: SidebarEntryKey; label: string; to?: string; badge?: number }[] => [
  ...(guest ? [] : [{ key: "capture" as const, label: t("inbox.capture") }]),
  ...(dailyNotes ? [{ key: "daily" as const, label: t("journal.today") }] : []),
  { key: "reminders" as const, label: t("reminders.title"), to: "/reminders", badge: due },
  ...(guest
    ? []
    : [
        { key: "tasks" as const, label: t("tasks.title"), to: "/tasks" },
        { key: "pages" as const, label: t("library.title"), to: "/pages" },
        { key: "graph" as const, label: t("graph.title"), to: "/graph" },
      ]),
];

/** The low-frequency actions of a space row, behind its ⋯: creating a page stays on the row itself. */
export const workspaceMoreEntries = ({
  shared,
  canEdit,
  id,
}: {
  shared: boolean;
  canEdit: boolean;
  id: string;
}): { key: string; label: string; href?: string }[] =>
  [
    shared && { key: "settings", label: t("workspace.settings") },
    shared && { key: "archive", label: t("workspace.archive") },
    { key: "export", label: t("workspace.export"), href: `/api/workspaces/${id}/export` },
    canEdit && { key: "import", label: t("fileImport.menu") },
    canEdit && { key: "folder", label: t("tree.newFolder") },
    canEdit && { key: "latex", label: t("latex.newProject") },
  ].filter((x): x is { key: string; label: string; href?: string } => !!x);
