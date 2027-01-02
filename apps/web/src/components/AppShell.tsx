import { lazy, Suspense, useCallback, useEffect, useState, type ReactNode } from "react";
import {
  Link,
  NavLink,
  useLocation,
  useMatch,
  useNavigate,
  useSearchParams,
} from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  LogOut,
  Plus,
  Settings,
  Share2,
  Trash2,
  Users,
  User,
  Download,
  Search,
  Star,
  X,
  ChevronUp,
  ChevronDown,
  ChevronRight,
  Archive,
  Home,
  Bell,
  CalendarDays,
  Inbox,
  Library,
  ListChecks,
  Waypoints,
  RefreshCw,
  FileCode2,
  FileUp,
  FolderPlus,
  ArrowLeftRight,
  Bot,
  MoreHorizontal,
} from "lucide-react";
import { createPortal } from "react-dom";
import { listenForPhonePush, switchServerAction } from "../lib/nativeApp";
const FileImportDialog = lazy(() => import("./FileImport").then((m) => ({ default: m.FileImportDialog })));
import {
  disablePush,
  useReminderNotifications,
  useReminders,
} from "../lib/reminders";
import { useCommentNotifications } from "../comments/queries";
import { t, type PageSummary, type WorkspaceSummary } from "@nootion/shared";
import { workspaceName } from "../lib/labels";
import { api, isOfflineError } from "../lib/api";
import {
  keys,
  useFavorites,
  useRefreshPages,
  useSharedPages,
  useWorkspacePages,
  useWorkspaces,
} from "../lib/queries";
import { useSession } from "../lib/session";
import { BrandLogo, useBranding } from "../lib/branding";
import { ClientUpdateBanner, useUpdateStatus, useVersion } from "./UpdateNotice";
import { WhatsNewDialog } from "./WhatsNew";
import { OnboardingTour } from "./OnboardingTour";
import { buildTree, pageTitle } from "../lib/tree";
import { DRAG_TYPE, FAVORITE_TYPE, PageTree, renameWhenShown } from "./PageTree";
import { TabBar, useTabsSync } from "./TabBar";
import { DRAG_SPACE_TYPE, PendingSpaceMoveDialog, readDraggedSpace, type PendingSpaceMove } from "./SpaceMove";
import { dragEnded, dragMayGoAway, openWindow } from "../lib/dragAway";
import { Avatar } from "./Avatar";
import { Button, CancelButton, ErrorText, Field, Modal } from "./ui";
import { usePlugins } from "../plugins/registry";
import { SearchDialog, useSearchShortcut } from "./SearchDialog";
import { useAppActions } from "./appActions";
import { TemplateGalleryHost } from "./TemplateGallery";
import {
  captureShortcutLabel,
  QuickCaptureDialog,
  useCaptureShortcut,
} from "./QuickCapture";
import { MobileBar, SidebarLayout } from "./SidebarLayout";
import { MoreMenu } from "./MoreMenu";
import { foldedSpaces, keepSpaceFolded, visibleWorkspaces } from "../lib/spaces";
import { sidebarMoreEntries, workspaceMoreEntries } from "../lib/sidebar";
import { HalfLayout, useSplitMessages } from "./SplitView";
import { ThemeSwitch } from "./ThemeSwitch";
import { IN_SPLIT } from "../lib/split";
import { isAgentsRoute } from "../agents/pane";
import { journalShortcutLabel, useDailyNotes, useJournalShortcut, useOpenDailyNote } from "./Journal";
import { PeekProvider, RowPeek } from "./RowPeek";
import { useIsTouch } from "../lib/mobile";
import { forgetKept } from "../lib/kept";
import { clearOfflineData } from "../lib/offline";
import { SyncStatus } from "./SyncStatus";
import { markNewPage } from "../lib/newPage";
import { useLiveEvents } from "../lib/live";
import { PageGlyph } from "../lib/icons";
import { syncErrorText, useDesktopSync } from "../lib/desktopSync";
import { ask, tell } from "../lib/confirm";
import { moveBack, offerUndo, placeOf, trashAgain } from "../lib/undo";

export function AppShell({ children }: { children: ReactNode }) {
  const { user, refresh } = useSession();
  // A guest only has the pages shared with them: no spaces, inbox, tasks, library or graph.
  const guest = user?.role === "guest";
  const version = useVersion();
  const branding = useBranding();
  const update = useUpdateStatus(user?.role === "admin").data;
  const updateWarning = !!update?.available && !update.dismissed;
  const navigate = useNavigate();
  const workspaces = useWorkspaces();
  // Loaded ahead: page editors wait for the plugins' blocks before opening.
  usePlugins();
  useLiveEvents(!!user);
  useTabsSync(user?.id);
  useSplitMessages();
  const [creatingWorkspace, setCreatingWorkspace] = useState(false);
  const [searching, setSearching] = useState(false);
  const [capturing, setCapturing] = useState(false);
  const touch = useIsTouch();
  // Pages, the home page and the agents' page have their own header with the menu button.
  const location = useLocation();
  const onPageRoute = useMatch("/page/:id");
  const onHome = useMatch({ path: "/", end: true });
  const onAgents = isAgentsRoute(location.pathname);
  const onPage = onPageRoute || onHome || onAgents;
  useSearchShortcut(useCallback(() => setSearching(true), []));
  useCaptureShortcut(useCallback(() => setCapturing(true), []));
  const openDailyNote = useOpenDailyNote();
  // Daily notes are off until the person turns them on (My account, the palette or the guided tour).
  const dailyNotes = useDailyNotes().enabled;
  useJournalShortcut(useCallback(() => void (dailyNotes ? openDailyNote() : undefined), [dailyNotes, openDailyNote]));
  // "Capture" from the installed app's icon menu opens "/?capture".
  const [params, setParams] = useSearchParams();
  useEffect(() => {
    if (!params.has("capture")) return;
    setCapturing(true);
    setParams((p) => (p.delete("capture"), p), { replace: true });
  }, [params, setParams]);
  useReminderNotifications();
  // The left half of the window does it.
  useEffect(() => (IN_SPLIT ? undefined : listenForPhonePush()), []);
  // Reminders due and unread mentions or replies.
  const due =
    (useReminders().data?.filter((r) => r.due).length ?? 0) +
    (useCommentNotifications().data?.filter((n) => !n.read).length ?? 0);

  async function logout() {
    // This device stops receiving the account's reminders.
    await disablePush(false).catch(() => {});
    try {
      await api("/auth/logout", { method: "POST" });
    } catch (e) {
      if (!isOfflineError(e)) throw e;
      return tell(e.message);
    }
    // Nothing of this account stays on the device.
    await clearOfflineData();
    forgetKept();
    await refresh();
    navigate("/login", { replace: true });
  }

  // In the Android app, which has no menu bar to go back to its server picker.
  const switchServer = switchServerAction();
  const syncLinks = useDesktopSync().data;
  const syncError = syncLinks?.find((l) => l.lastError)?.lastError;
  useAppActions({ capture: () => setCapturing(true), dailyNote: () => void openDailyNote(), newSpace: () => setCreatingWorkspace(true), hasSync: !!syncLinks });

  const linkClass = ({ isActive }: { isActive: boolean }) =>
    `flex items-center gap-2 rounded-md px-2 py-1.5 text-sm ${isActive ? "bg-neutral-200/70 font-medium dark:bg-neutral-800" : "hover:bg-neutral-200/50 dark:hover:bg-neutral-800/60"}`;

  const sidebar = (
    <>
      {/* The instance's own name and logo, once administrators set them ("Administration › Branding"). */}
      {(branding.customName || branding.logoUrl) && (
        <Link to="/" className="mx-2 mt-3 flex items-center gap-2 rounded-md px-2 py-1" data-sidebar-brand>
          <BrandLogo className="h-7 w-7 shrink-0 rounded" />
          <span className="min-w-0 leading-tight">
            <span className="block truncate text-[15px] font-bold tracking-tight">{branding.name}</span>
            {/* Nootion stays credited under the instance's own name. */}
            <span className="block truncate text-[11px] text-neutral-400" data-powered-by>
              {t("branding.poweredBy")}
            </span>
          </span>
        </Link>
      )}
      <Link
        to="/account"
        title={t("account.title")}
        className="m-2 flex items-center gap-2 rounded-md px-2 py-1.5 hover:bg-neutral-200/50 dark:hover:bg-neutral-800/60"
      >
        <Avatar name={user?.name ?? ""} url={user?.avatarUrl} size={26} />
        <span className="truncate text-sm font-semibold">{user?.name}</span>
      </Link>
      <SyncStatus className="mx-3 mb-2 w-fit" />
      <button
        onClick={() => setSearching(true)}
        className="mx-2 mb-1 flex min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-sm text-neutral-600 hover:bg-neutral-200/50 dark:text-neutral-400 dark:hover:bg-neutral-800/60"
      >
        <Search size={16} className="shrink-0" /> <span className="truncate">{t("search.button")}</span>
        {!touch && (
          <kbd className="ml-auto rounded border border-neutral-300 px-1 font-sans text-[10px] text-neutral-400 dark:border-neutral-700">
            {/Mac|iPhone|iPad/.test(navigator.platform) ? "⌘K" : "Ctrl K"}
          </kbd>
        )}
      </button>
      <SidebarEntries
        guest={guest}
        dailyNotes={dailyNotes}
        due={due}
        touch={touch}
        onCapture={() => setCapturing(true)}
        onDaily={() => void openDailyNote()}
      />
      <nav className="flex-1 space-y-5 px-2 py-2 md:overflow-y-auto">
        <FavoritesSection />
        {visibleWorkspaces(workspaces.data).map((ws) => (
          <WorkspaceSection key={ws.id} workspace={ws} />
        ))}
        <SharedSection />
        {!guest && (
          <button
            onClick={() => setCreatingWorkspace(true)}
            className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-sm text-neutral-500 hover:bg-neutral-200/50 dark:hover:bg-neutral-800/60"
          >
            <Plus size={16} /> {t("workspace.new")}
          </button>
        )}
      </nav>
      <div className="space-y-0.5 border-t border-neutral-200 p-2 dark:border-neutral-800">
        <ThemeSwitch />
        {!guest && (
          <NavLink to="/trash" className={linkClass}>
            <Trash2 size={16} /> {t("trash.title")}
          </NavLink>
        )}
        {syncLinks && (
          <NavLink to="/sync" className={linkClass}>
            <RefreshCw size={16} /> {t("sync.title")}
            {syncError && (
              <span className="ml-auto text-amber-500" title={syncErrorText(syncError)} data-sync-warning>
                <AlertTriangle size={14} aria-label={syncErrorText(syncError)} />
              </span>
            )}
          </NavLink>
        )}
        <NavLink to="/account" className={linkClass}>
          <User size={16} /> {t("account.title")}
        </NavLink>
        {user?.role === "admin" && (
          <NavLink to="/admin" className={linkClass}>
            <Settings size={16} /> {t("admin.title")}
            {updateWarning && (
              <span
                className="ml-auto text-amber-500"
                title={t("update.available", {
                  version: update!.latest!.version,
                })}
                data-update-warning
              >
                <AlertTriangle
                  size={14}
                  aria-label={t("update.available", {
                    version: update!.latest!.version,
                  })}
                />
              </span>
            )}
          </NavLink>
        )}
        {switchServer && (
          <button
            onClick={switchServer}
            className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-sm hover:bg-neutral-200/50 dark:hover:bg-neutral-800/60"
            data-switch-server
          >
            <ArrowLeftRight size={16} /> {t("auth.switchServer")}
          </button>
        )}
        <button
          onClick={logout}
          className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-sm hover:bg-neutral-200/50 dark:hover:bg-neutral-800/60"
        >
          <LogOut size={16} /> {t("auth.logout")}
          {version && (
            <span
              className="ml-auto text-xs text-neutral-400"
              title={t("admin.version", { version })}
              data-version
            >
              v{version}
            </span>
          )}
        </button>
      </div>
    </>
  );

  if (IN_SPLIT)
    return (
      <PeekProvider value={true}>
        <HalfLayout top={<TabBar />}>
          <ClientUpdateBanner />
          {children}
          <RowPeek />
          {searching && <SearchDialog onClose={() => setSearching(false)} />}
          <TemplateGalleryHost />
          {capturing && !guest && <QuickCaptureDialog onClose={() => setCapturing(false)} />}
        </HalfLayout>
      </PeekProvider>
    );
  return (
    <PeekProvider value={true}>
      <SidebarLayout sidebar={sidebar} top={<TabBar />}>
        {!onPage && (
          <MobileBar>
            <SyncStatus className="mr-1" />
            <button
              onClick={() => setSearching(true)}
              aria-label={t("search.button")}
              className="rounded-md p-2 text-neutral-600 hover:bg-neutral-100 dark:text-neutral-300 dark:hover:bg-neutral-800"
            >
              <Search size={20} />
            </button>
          </MobileBar>
        )}
        <ClientUpdateBanner />
        {children}
        <RowPeek />
        {creatingWorkspace && (
          <CreateWorkspaceDialog onClose={() => setCreatingWorkspace(false)} />
        )}
        {searching && <SearchDialog onClose={() => setSearching(false)} />}
        <WhatsNewDialog />
        <OnboardingTour />
        <TemplateGalleryHost />
        {capturing && !guest && <QuickCaptureDialog onClose={() => setCapturing(false)} />}
      </SidebarLayout>
    </PeekProvider>
  );
}

/**
 * The sidebar's entries between the search box and the page tree. On phones every entry is in plain sight (the
 * whole sidebar scrolls); on wide screens the ones that are not daily drivers (a quick note, today's note,
 * notifications, tasks, all pages, the graph) wait behind the "more" button, whose pop-up opens beside it —
 * search, the home page and Agent stay outside. Kept as its own component so the desktop folding can be
 * tested on its own.
 */
export function SidebarEntries({
  guest,
  dailyNotes,
  due,
  touch,
  onCapture,
  onDaily,
}: {
  guest: boolean;
  dailyNotes: boolean;
  due: number;
  touch: boolean;
  onCapture: () => void;
  onDaily: () => void;
}) {
  return (
    <>
      {!guest && <button
        onClick={onCapture}
        className="mx-2 mb-1 flex min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-sm text-neutral-600 hover:bg-neutral-200/50 dark:text-neutral-400 dark:hover:bg-neutral-800/60 md:hidden"
        data-quick-capture-button
      >
        <Inbox size={16} className="shrink-0" /> <span className="truncate">{t("inbox.capture")}</span>
        {!touch && (
          <kbd className="ml-auto rounded border border-neutral-300 px-1 font-sans text-[10px] text-neutral-400 dark:border-neutral-700">
            {captureShortcutLabel()}
          </kbd>
        )}
      </button>}
      {dailyNotes && <button
        onClick={() => onDaily()}
        className="mx-2 mb-1 flex min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-sm text-neutral-600 hover:bg-neutral-200/50 dark:text-neutral-400 dark:hover:bg-neutral-800/60 md:hidden"
        data-daily-note-button
      >
        <CalendarDays size={16} className="shrink-0" /> <span className="truncate">{t("journal.today")}</span>
        {!touch && (
          <kbd className="ml-auto rounded border border-neutral-300 px-1 font-sans text-[10px] text-neutral-400 dark:border-neutral-700">
            {journalShortcutLabel()}
          </kbd>
        )}
      </button>}
      <NavLink
        to="/"
        end
        className={({ isActive }) =>
          `mx-2 mb-1 flex min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-sm hover:bg-neutral-200/50 dark:hover:bg-neutral-800/60 ${isActive ? "bg-neutral-200/70 font-medium text-neutral-900 dark:bg-neutral-800 dark:text-neutral-100" : "text-neutral-600 dark:text-neutral-400"}`
        }
      >
        {guest ? <Share2 size={16} className="shrink-0" /> : <Home size={16} className="shrink-0" />} <span className="truncate">{guest ? t("sidebar.shared") : t("home.title")}</span>
      </NavLink>
      {/* Wide screens: the sidebar's middle is the page tree, so what is not a daily driver (a quick note,
          today's note, notifications, tasks, all pages, the graph) waits behind this button, whose pop-up
          opens to the right. Search, the home page and Agent stay in plain sight; phones keep every entry. */}
      <MoreMenu
        label={t("sidebar.more")}
        placement="right"
        className="mx-2 mb-1 hidden min-w-0 md:block"
        buttonClass="flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-sm text-neutral-600 hover:bg-neutral-200/50 dark:text-neutral-400 dark:hover:bg-neutral-800/60"
        items={sidebarMoreEntries({ guest, dailyNotes, due }).map((entry) => ({
          key: entry.key,
          label: entry.label,
          to: entry.to,
          badge: entry.badge,
          icon:
            entry.key === "capture" ? <Inbox size={16} className="shrink-0" /> :
            entry.key === "daily" ? <CalendarDays size={16} className="shrink-0" /> :
            entry.key === "reminders" ? <Bell size={16} className="shrink-0" /> :
            entry.key === "tasks" ? <ListChecks size={16} className="shrink-0" /> :
            entry.key === "pages" ? <Library size={16} className="shrink-0" /> :
            <Waypoints size={16} className="shrink-0" />,
          onClick:
            entry.key === "capture" ? onCapture :
            entry.key === "daily" ? () => onDaily() :
            undefined,
        }))}
      />
      <NavLink
        to="/reminders"
        className={({ isActive }) =>
          `mx-2 mb-1 flex min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-sm hover:bg-neutral-200/50 dark:hover:bg-neutral-800/60 md:hidden ${isActive ? "bg-neutral-200/70 font-medium text-neutral-900 dark:bg-neutral-800 dark:text-neutral-100" : "text-neutral-600 dark:text-neutral-400"}`
        }
      >
        <Bell size={16} className="shrink-0" /> <span className="truncate">{t("reminders.title")}</span>
        {due > 0 && (
          <span
            className="ml-auto rounded-full bg-red-600 px-1.5 text-[11px] font-semibold leading-[18px] text-white"
            data-reminders-due
          >
            {due}
          </span>
        )}
      </NavLink>
      {!guest && (
        [
          ["/tasks", <ListChecks size={16} className="shrink-0" key="i" />, t("tasks.title"), "md:hidden"],
          ["/agents", <Bot size={16} className="shrink-0" key="i" />, t("agents.title"), ""],
          ["/pages", <Library size={16} className="shrink-0" key="i" />, t("library.title"), "md:hidden"],
          ["/graph", <Waypoints size={16} className="shrink-0" key="i" />, t("graph.title"), "md:hidden"],
        ] as const
      ).map(([to, icon, label, cls]) => (
        <NavLink
          key={to}
          to={to}
          className={({ isActive }) =>
            `mx-2 mb-1 flex min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-sm hover:bg-neutral-200/50 dark:hover:bg-neutral-800/60 ${cls} ${isActive ? "bg-neutral-200/70 font-medium text-neutral-900 dark:bg-neutral-800 dark:text-neutral-100" : "text-neutral-600 dark:text-neutral-400"}`
          }
        >
          {icon} <span className="truncate">{label}</span>
        </NavLink>
      ))}
    </>
  );
}

function SectionHeader({
  icon,
  label,
  collapsed,
  onToggle,
  children,
}: {
  icon: React.ReactNode;
  label: string;
  /** A space section: the name folds its pages away, and stays that way across reloads. */
  collapsed?: boolean;
  onToggle?: () => void;
  children?: React.ReactNode;
}) {
  const title = (
    <>
      {icon}
      <span className="truncate">{label}</span>
    </>
  );
  return (
    <div className="group flex items-center justify-between px-2 pb-1">
      {onToggle ? (
        <button
          type="button"
          onClick={onToggle}
          aria-expanded={!collapsed}
          data-space-toggle={label}
          className="flex min-w-0 items-center gap-1.5 rounded-md px-0.5 py-0.5 text-xs font-medium uppercase tracking-wide text-neutral-500 outline-none hover:text-ink focus-visible:ring-2 focus-visible:ring-accent"
        >
          <ChevronRight size={12} className={`shrink-0 text-dim transition-transform ${collapsed ? "" : "rotate-90"}`} />
          {title}
        </button>
      ) : (
        <span className="flex min-w-0 items-center gap-1.5 text-xs font-medium uppercase tracking-wide text-neutral-500">{title}</span>
      )}
      <span className="flex items-center gap-0.5">{children}</span>
    </div>
  );
}

function WorkspaceSection({ workspace }: { workspace: WorkspaceSummary }) {
  const pages = useWorkspacePages(workspace.id);
  const navigate = useNavigate();
  const refresh = useRefreshPages();
  const canEdit = workspace.role === "owner" || workspace.role === "editor";
  const qc = useQueryClient();
  // The section's pages fold away on the name and stay folded across reloads.
  const [folded, setFolded] = useState(() => foldedSpaces().includes(workspace.id));
  const toggleFolded = () =>
    setFolded((prev) => {
      keepSpaceFolded(workspace.id, !prev);
      return !prev;
    });
  // Putting a shared space away is only this person's view of it; everyone else still sees it.
  async function archiveSpace() {
    if (!(await ask(t("workspace.archiveConfirm", { name: workspaceName(workspace) })))) return;
    try {
      await api(`/workspaces/${workspace.id}/archive`, { method: "POST" });
      await qc.invalidateQueries({ queryKey: keys.workspaces });
    } catch (e) {
      if (!isOfflineError(e)) tell((e as Error).message);
    }
  }
  // A page dropped on the space's name goes to its top level, at the end; from another space, once confirmed.
  const [dropping, setDropping] = useState(false);
  const [pending, setPending] = useState<PendingSpaceMove | null>(null);
  const [importing, setImporting] = useState(false);

  async function onDrop(e: React.DragEvent) {
    e.preventDefault();
    setDropping(false);
    const id = e.dataTransfer.getData(DRAG_TYPE);
    if (!id) return;
    const source = readDraggedSpace(e.dataTransfer);
    if (source && source.workspaceId !== workspace.id) {
      setPending({ page: { id, title: source.title, workspaceId: source.workspaceId }, to: workspace.id, parentId: null });
      return;
    }
    const all = pages.data ?? [];
    const moved = all.find((p) => p.id === id);
    const place = moved ? placeOf(moved, all) : null;
    const ok = await api(`/pages/${id}/move`, { method: "POST", body: { parentId: null } }).then(
      () => true,
      (err: Error) => (tell(err.message), false),
    );
    await refresh();
    if (ok && moved && place) offerUndo(t("undo.moved", { title: pageTitle(moved.title) }), moveBack(id, place));
  }

  async function addPage() {
    const res = await api<{ page: PageSummary }>("/pages", {
      method: "POST",
      body: { workspaceId: workspace.id, parentId: null, title: "" },
    });
    await refresh();
    markNewPage(res.page.id);
    navigate(`/page/${res.page.id}`);
    offerUndo(t("undo.created", { title: pageTitle("") }), trashAgain(res.page.id), { leave: res.page.id });
  }

  async function addFolder() {
    const res = await api<{ page: PageSummary }>("/pages", {
      method: "POST",
      body: { workspaceId: workspace.id, parentId: null, title: t("tree.newFolder"), folder: true },
    });
    renameWhenShown(res.page.id);
    await refresh();
    offerUndo(t("undo.created", { title: res.page.title }), trashAgain(res.page.id));
  }

  async function addLatexProject() {
    const res = await api<{ page: PageSummary }>("/pages", {
      method: "POST",
      body: { workspaceId: workspace.id, parentId: null, title: "", kind: "latex" },
    });
    await refresh();
    markNewPage(res.page.id);
    navigate(`/page/${res.page.id}`);
    offerUndo(t("undo.created", { title: pageTitle("") }), trashAgain(res.page.id), { leave: res.page.id });
  }

  const iconBtn =
    "rounded p-0.5 text-neutral-400 hover:bg-neutral-200 hover:text-neutral-700 touch:p-1.5 dark:hover:bg-neutral-800";
  return (
    <div>
      <div
        className={`rounded-md ${dropping ? "bg-blue-100 dark:bg-blue-950" : ""}`}
        data-space-drop={workspace.id}
        onDragOver={(e) => {
          if (!canEdit || !e.dataTransfer.types.includes(DRAG_TYPE)) return;
          e.preventDefault();
          setDropping(true);
        }}
        onDragLeave={() => setDropping(false)}
        onDrop={onDrop}
      >
      <SectionHeader
        icon={
          workspace.kind === "personal" ? (
            <User size={12} />
          ) : (
            <Users size={12} />
          )
        }
        label={workspaceName(workspace)}
        collapsed={folded}
        onToggle={toggleFolded}
      >
        {/* The row's low-frequency actions (settings, archive, export, import, a new folder) wait behind ⋯;
            creating a page — the everyday one — stays on the row. */}
        <MoreMenu
          label={t("sidebar.more")}
          placement="below"
          icon={<MoreHorizontal size={13} />}
          buttonClass={iconBtn}
          items={workspaceMoreEntries({ shared: workspace.kind === "shared", canEdit, id: workspace.id }).map((entry) => ({
            key: entry.key,
            label: entry.label,
            href: entry.href,
            icon:
              entry.key === "settings" ? <Settings size={13} /> :
              entry.key === "archive" ? <Archive size={13} /> :
              entry.key === "export" ? <Download size={13} /> :
              entry.key === "import" ? <FileUp size={13} /> :
              entry.key === "latex" ? <FileCode2 size={13} /> :
              <FolderPlus size={13} />,
            onClick:
              entry.key === "settings" ? () => navigate(`/workspace/${workspace.id}`) :
              entry.key === "archive" ? () => void archiveSpace() :
              entry.key === "import" ? () => setImporting(true) :
              entry.key === "folder" ? () => void addFolder() :
              entry.key === "latex" ? () => void addLatexProject() :
              undefined,
          }))}
        />
        {canEdit && (
          <button onClick={addPage} className={iconBtn} title={t("page.new")}>
            <Plus size={14} />
          </button>
        )}
      </SectionHeader>
      </div>
      {pending && <PendingSpaceMoveDialog move={pending} onClose={() => setPending(null)} />}
      {importing && createPortal(<Suspense fallback={null}><FileImportDialog workspaceId={workspace.id} onClose={() => setImporting(false)} /></Suspense>, document.body)}
      {pages.data && !folded && (
        <PageTree
          nodes={buildTree(pages.data)}
          all={pages.data}
          workspaceId={workspace.id}
          editable={canEdit}
        />
      )}
    </div>
  );
}

/** Starred pages, in the user's order: rows are dragged to reorder, and a page dragged from a tree is starred where it lands. */
function FavoritesSection() {
  const favorites = useFavorites();
  const qc = useQueryClient();
  const [drop, setDrop] = useState<{ id: string; after: boolean } | null>(null);
  // Not dragged on touch screens, where a tap that moves a little would start a drag instead of opening the page.
  const touch = useIsTouch();
  const pages = favorites.data ?? [];
  if (!pages.length) return null;

  async function unstar(id: string) {
    qc.setQueryData<PageSummary[]>(keys.favorites, (old) =>
      old?.filter((p) => p.id !== id),
    );
    await api(`/favorites/${id}`, { method: "DELETE" }).catch(() => {});
    await qc.invalidateQueries({ queryKey: keys.favorites });
  }

  async function onDrop(e: React.DragEvent, target: string) {
    e.preventDefault();
    const box = e.currentTarget.getBoundingClientRect();
    const after = e.clientY > box.top + box.height / 2;
    setDrop(null);
    const moved =
      e.dataTransfer.getData(FAVORITE_TYPE) ||
      e.dataTransfer.getData(DRAG_TYPE);
    if (!moved || moved === target) return;
    try {
      if (!pages.some((p) => p.id === moved))
        await api(`/favorites/${moved}`, { method: "PUT" });
      const ids = pages.map((p) => p.id).filter((id) => id !== moved);
      ids.splice(ids.indexOf(target) + (after ? 1 : 0), 0, moved);
      await saveOrder(ids);
    } catch {
      // Offline or no longer readable: the server's order comes back below.
    }
    await qc.invalidateQueries({ queryKey: keys.favorites });
  }

  /** Shown at once, then kept by the server. */
  async function saveOrder(ids: string[]) {
    const byId = new Map(pages.map((p) => [p.id, p]));
    qc.setQueryData<PageSummary[]>(keys.favorites, (old) =>
      old ? ids.flatMap((id) => byId.get(id) ?? []) : old,
    );
    await api("/favorites/order", { method: "POST", body: { pageIds: ids } });
  }

  /** The arrows of touch screens, where favorites are not dragged: one place up or down. */
  async function shift(id: string, by: -1 | 1) {
    const ids = pages.map((p) => p.id);
    const from = ids.indexOf(id);
    const to = from + by;
    if (from < 0 || to < 0 || to >= ids.length) return;
    [ids[from], ids[to]] = [ids[to], ids[from]];
    try {
      await saveOrder(ids);
    } catch {
      // Offline: the server's order comes back below.
    }
    await qc.invalidateQueries({ queryKey: keys.favorites });
  }

  return (
    <div>
      <SectionHeader icon={<Star size={12} />} label={t("favorites.title")} />
      {pages.map((page, index) => {
        const line =
          drop?.id === page.id
            ? drop.after
              ? "shadow-[inset_0_-2px_0_0] shadow-blue-500"
              : "shadow-[inset_0_2px_0_0] shadow-blue-500"
            : "";
        return (
          <div
            key={page.id}
            draggable={!touch}
            onDragStart={(e) => {
              e.dataTransfer.setData(FAVORITE_TYPE, page.id);
              e.dataTransfer.setData(DRAG_SPACE_TYPE, JSON.stringify({ workspaceId: page.workspaceId, title: page.title }));
              e.dataTransfer.effectAllowed = "move";
              if (!page.folder) dragMayGoAway((at) => openWindow(`/page/${page.id}`, at));
            }}
            onDragEnd={(e) => dragEnded(e.nativeEvent)}
            onDragOver={(e) => {
              if (
                !e.dataTransfer.types.includes(FAVORITE_TYPE) &&
                !e.dataTransfer.types.includes(DRAG_TYPE)
              )
                return;
              e.preventDefault();
              const box = e.currentTarget.getBoundingClientRect();
              setDrop({
                id: page.id,
                after: e.clientY > box.top + box.height / 2,
              });
            }}
            onDragLeave={() => setDrop(null)}
            onDrop={(e) => onDrop(e, page.id)}
            className={`group flex items-center rounded-md pr-1 ${line}`}
            data-favorite={page.id}
          >
            <NavLink
              to={`/page/${page.id}`}
              // The row is what is dragged (as a tab is): WebKit drags a link as a link, without what the row puts in its drag.
              draggable={false}
              className={({ isActive }) =>
                `flex min-w-0 flex-1 items-center gap-1.5 rounded py-1 pl-2 pr-1 text-sm touch:py-2 ${isActive ? "bg-neutral-200/80 font-medium dark:bg-neutral-800" : "hover:bg-neutral-200/50 dark:hover:bg-neutral-800/60"}`
              }
            >
              <span className="w-4 shrink-0 text-center">
                <PageGlyph icon={page.icon} kind={page.kind} />
              </span>
              <span className="truncate">{pageTitle(page.title)}</span>
            </NavLink>
            {touch && pages.length > 1 && (
              <>
                <button
                  className="shrink-0 rounded p-1 text-neutral-500 hover:bg-neutral-200 disabled:opacity-30 dark:hover:bg-neutral-800"
                  onClick={() => void shift(page.id, -1)}
                  disabled={index === 0}
                  title={t("favorites.moveUp")}
                  aria-label={t("favorites.moveUp")}
                  data-favorite-up
                >
                  <ChevronUp size={14} />
                </button>
                <button
                  className="shrink-0 rounded p-1 text-neutral-500 hover:bg-neutral-200 disabled:opacity-30 dark:hover:bg-neutral-800"
                  onClick={() => void shift(page.id, 1)}
                  disabled={index === pages.length - 1}
                  title={t("favorites.moveDown")}
                  aria-label={t("favorites.moveDown")}
                  data-favorite-down
                >
                  <ChevronDown size={14} />
                </button>
              </>
            )}
            <button
              className="hidden shrink-0 rounded p-1 text-neutral-500 hover:bg-neutral-200 group-hover:block touch:block dark:hover:bg-neutral-800"
              onClick={() => unstar(page.id)}
              title={t("favorites.remove")}
              aria-label={t("favorites.remove")}
            >
              <X size={14} />
            </button>
          </div>
        );
      })}
    </div>
  );
}

function SharedSection() {
  const shared = useSharedPages();
  if (!shared.data?.length) return null;
  return (
    <div>
      <SectionHeader icon={<Share2 size={12} />} label={t("sidebar.shared")} />
      <PageTree
        nodes={buildTree(shared.data)}
        all={shared.data}
        workspaceId=""
        editable={false}
      />
    </div>
  );
}

function CreateWorkspaceDialog({ onClose }: { onClose: () => void }) {
  const [name, setName] = useState("");
  const [error, setError] = useState<unknown>(null);
  const qc = useQueryClient();
  const navigate = useNavigate();
  return (
    <Modal title={t("workspace.new")} onClose={onClose}>
      <form
        className="space-y-4"
        onSubmit={async (e) => {
          e.preventDefault();
          try {
            const res = await api<{ workspace: WorkspaceSummary }>(
              "/workspaces",
              { method: "POST", body: { name } },
            );
            await qc.invalidateQueries({ queryKey: keys.workspaces });
            onClose();
            navigate(`/workspace/${res.workspace.id}`);
          } catch (err) {
            setError(err);
          }
        }}
      >
        <Field
          label={t("workspace.name")}
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder={t("workspace.namePlaceholder")}
          required
          autoFocus
        />
        <p className="text-sm text-neutral-500">{t("workspace.newHelp")}</p>
        <ErrorText error={error} />
        <div className="flex justify-end gap-2">
          <CancelButton onClose={onClose} />
          <Button type="submit">{t("common.create")}</Button>
        </div>
      </form>
    </Modal>
  );
}
