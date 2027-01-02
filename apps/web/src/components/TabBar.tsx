import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { useQueries } from "@tanstack/react-query";
import {
  Activity,
  Archive,
  Bell,
  Bot,
  Columns2,
  Copy,
  Folder,
  Gauge,
  Home,
  Inbox,
  Library,
  ListChecks,
  MessageSquareText,
  PanelRight,
  Pin,
  PinOff,
  Plus,
  RefreshCw,
  Settings,
  Trash2,
  User,
  Users,
  Waypoints,
  X,
} from "lucide-react";
import { t, type PageSummary } from "@nootion/shared";
import {
  activate,
  close,
  follow,
  getTabs,
  insertNear,
  isTabPath,
  move,
  open,
  openInTab,
  othersOf,
  rightOf,
  setTabsUser,
  togglePin,
  updateTabs,
  useTabs,
  type Tab,
} from "../lib/tabs";
import { canSplit, closeSplit, IN_SPLIT, openOther, tookTab, useSplit } from "../lib/split";
import { onLinkClick } from "../lib/externalLinks";
import { dragEnded, dragMayGoAway, openWindow, type ScreenPoint } from "../lib/dragAway";
import { fetchWorkspacePages, keys, usePage, useSharedPages, useWorkspaces } from "../lib/queries";
import { workspaceName } from "../lib/labels";
import { pageTitle } from "../lib/tree";
import { PageGlyph } from "../lib/icons";
import { Popover } from "../database/Popover";
import { toElement, type MenuAnchor } from "./PageMenu";
import { DRAG_TYPE, FAVORITE_TYPE } from "./PageTree";
import { takeOver } from "../lib/handoff";
import { isAgentsRoute } from "../agents/pane";
import { resolveAgentsTab, useAgentsTabMeta, type AgentsTabIcon, type AgentsTabMeta } from "../agents/tabMeta";
import { closeTab, splitOff } from "./SplitView";

const TAB_TYPE = "application/x-nootion-tab";
/** A tab's place, for a tab dragged to the other half of the window. */
const TAB_PLACE_TYPE = "application/x-nootion-tab-place";

const here = () => location.pathname + location.search;

/** Far enough below the tab bar to mean "take it away" rather than a drop next to it. */
const TEAR_DISTANCE = 48;

export { isTabPath, openInTab };

/**
 * Keeps the tabs in step with the app: the account whose tabs they are, the current tab following the links, and,
 * while the bar is on, Ctrl+click or a middle click on a link of the app opening it in a new tab instead of the
 * browser's.
 */
export function useTabsSync(userId: string | undefined) {
  const location = useLocation();
  const navigate = useNavigate();
  const path = location.pathname + location.search;
  setTabsUser(userId ?? null, isTabPath(location.pathname) ? path : null);
  const { enabled } = useTabs();
  const arrived = useRef(false);

  useEffect(() => {
    if (!enabled || !isTabPath(location.pathname)) return;
    if (!arrived.current) {
      const s = getTabs();
      const current = s.tabs.find((tab) => tab.id === s.active);
      // The app opens at the home page: it goes to the tab shown last time.
      if (path === "/" && current && current.path !== "/") return void navigate(current.path, { replace: true });
      arrived.current = true;
    }
    updateTabs((s) => follow(s, path));
  }, [enabled, path, location.pathname, location.search, navigate]);

  // A link to a page of the app opens here, also from a text that can't be edited, a cell or a plugin's block, whose
  // links would open another window or load the app again. The router's own links are taken already.
  useEffect(
    () =>
      onLinkClick((a, e) => {
        if (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey || a.hasAttribute("download") || a.hasAttribute("data-new-tab")) return;
        if (a.origin !== window.location.origin || !isTabPath(a.pathname) || a.getAttribute("href")!.startsWith("#")) return;
        e.preventDefault();
        navigate(a.pathname + a.search + a.hash);
      }),
    [navigate],
  );

  useEffect(() => {
    if (!enabled) return;
    const linkOf = (e: MouseEvent) => {
      const a = (e.target as Element | null)?.closest?.("a[href]") as HTMLAnchorElement | null;
      if (!a || a.hasAttribute("download") || a.origin !== window.location.origin || !isTabPath(a.pathname)) return null;
      return a;
    };
    const onClick = (e: MouseEvent) => {
      if (e.button !== 0 || !(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey) return;
      const a = linkOf(e);
      if (!a) return;
      e.preventDefault();
      openInTab(a.pathname + a.search);
    };
    const onAux = (e: MouseEvent) => {
      if (e.button !== 1) return;
      const a = linkOf(e);
      if (!a) return;
      e.preventDefault();
      openInTab(a.pathname + a.search);
    };
    // Captured before the links' own handlers, which would follow them.
    document.addEventListener("click", onClick, true);
    document.addEventListener("auxclick", onAux, true);
    return () => {
      document.removeEventListener("click", onClick, true);
      document.removeEventListener("auxclick", onAux, true);
    };
  }, [enabled]);
}

/** Titles and icons of the pages, from the lists the sidebar already has. */
function usePageSummaries() {
  const workspaces = useWorkspaces().data ?? [];
  const shared = useSharedPages().data;
  const lists = useQueries({
    queries: workspaces.map((ws) => ({ queryKey: keys.pages(ws.id), queryFn: () => fetchWorkspacePages(ws.id) })),
  });
  // Drawn again only when a list changes.
  const version = lists.map((l) => l.dataUpdatedAt).join();
  return useMemo(() => {
    const map = new Map<string, PageSummary>();
    for (const list of [...lists.map((l) => l.data), shared]) for (const page of list ?? []) map.set(page.id, page);
    return map;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shared, version]);
}

function agentsIcon(kind: AgentsTabIcon, color?: string): ReactNode {
  switch (kind) {
    case "project":
      return <Folder size={14} style={color ? { color } : undefined} />;
    case "chat":
      return <MessageSquareText size={14} />;
    case "task":
      return <ListChecks size={14} />;
    case "quota":
      return <Gauge size={14} />;
    case "activity":
      return <Activity size={14} />;
    case "closed":
      return <Archive size={14} />;
    case "archived":
      return <Archive size={14} />;
    case "agent":
    case "agents":
    default:
      return <Bot size={14} />;
  }
}

/** What a tab shows: its title, hover tooltip, and icon. */
function usePlace(path: string, pages: Map<string, PageSummary>, agentsMeta: AgentsTabMeta): { title: string; tooltip: string; icon: ReactNode } {
  const pathname = (path.split("#")[0] ?? "").split("?")[0]!;
  const pageId = /^\/page\/([^/]+)/.exec(pathname)?.[1] ?? "";
  const known = pages.get(pageId);
  // Pages not in the sidebar (a database's rows): fetched on their own.
  const detail = usePage(pageId, !!pageId && !known).data;
  const workspaces = useWorkspaces().data;
  const icon = (node: ReactNode) => <span className="flex w-4 shrink-0 justify-center text-dim">{node}</span>;
  if (pageId) {
    const page = known ?? detail;
    const title = page ? pageTitle(page.title) : "…";
    return {
      title,
      tooltip: title,
      icon: <span className="w-4 shrink-0 text-center">{page ? <PageGlyph icon={page.icon} kind={page.kind} /> : null}</span>,
    };
  }
  const spaceId = /^\/workspace\/([^/]+)/.exec(pathname)?.[1];
  if (spaceId) {
    const ws = workspaces?.find((w) => w.id === spaceId);
    const title = ws ? workspaceName(ws) : t("workspace.settings");
    return { title, tooltip: title, icon: icon(<Users size={14} />) };
  }
  if (isAgentsRoute(pathname)) {
    const resolved = resolveAgentsTab(path, agentsMeta);
    return {
      title: resolved.title,
      tooltip: resolved.tooltip,
      icon: icon(agentsIcon(resolved.icon, resolved.projectColor)),
    };
  }
  const places: Record<string, [string, ReactNode]> = {
    "/": [t("home.title"), <Home size={14} key="i" />],
    "/tasks": [t("tasks.title"), <ListChecks size={14} key="i" />],
    "/agents": [t("agents.title"), <Bot size={14} key="i" />],
    "/pages": [t("library.title"), <Library size={14} key="i" />],
    "/graph": [t("graph.title"), <Waypoints size={14} key="i" />],
    "/reminders": [t("reminders.title"), <Bell size={14} key="i" />],
    "/trash": [t("trash.title"), <Trash2 size={14} key="i" />],
    "/capture": [t("inbox.capture"), <Inbox size={14} key="i" />],
    "/account": [t("account.title"), <User size={14} key="i" />],
    "/sync": [t("sync.title"), <RefreshCw size={14} key="i" />],
    "/admin": [t("admin.title"), <Settings size={14} key="i" />],
  };
  // Each section of the administration has a page of its own (/admin/sso).
  const place = pathname.replace(/(.)\/$/, "$1").replace(/^\/admin\/.*/, "/admin");
  const [title, glyph] = places[place] ?? [pathname, null];
  return { title, tooltip: title, icon: icon(glyph) };
}

/**
 * The tab bar, over the content (wide screens), shown once turned on in "Account › Appearance". A tab is chosen by a
 * click, closed by its cross or a middle click, dragged to reorder (among the pinned ones, it is pinned), and pinned
 * or closed with others from its menu (right click). A page dragged from the sidebar opens in a new tab where dropped.
 */
export function TabBar() {
  const { enabled, tabs, active } = useTabs();
  const split = useSplit().src !== null;
  const navigate = useNavigate();
  const pages = usePageSummaries();
  const tabPaths = useMemo(() => (enabled ? tabs.map((tab) => tab.path) : []), [enabled, tabs]);
  const agentsMeta = useAgentsTabMeta(tabPaths);
  const [drop, setDrop] = useState<{ id: string | null; after: boolean } | null>(null);
  // The drop line goes with the drag, wherever it ends (dropped elsewhere, cancelled, out of the window).
  useEffect(() => {
    const clear = () => setDrop(null);
    document.addEventListener("dragend", clear);
    document.addEventListener("drop", clear);
    return () => {
      document.removeEventListener("dragend", clear);
      document.removeEventListener("drop", clear);
    };
  }, []);
  const [menu, setMenu] = useState<{ tab: Tab; anchor: MenuAnchor } | null>(null);
  const strip = useRef<HTMLDivElement>(null);

  // The app goes to the tab now shown, if it isn't there already.
  const show = useCallback(
    (change: Parameters<typeof updateTabs>[0]) => {
      updateTabs(change);
      const s = getTabs();
      const tab = s.tabs.find((x) => x.id === s.active);
      const target = tab?.path ?? "/";
      if (target !== here()) navigate(target);
    },
    [navigate],
  );

  // The tab shown stays in sight when there are many.
  useLayoutEffect(() => {
    const el = strip.current?.querySelector<HTMLElement>(`[data-tab="${active}"]`);
    el?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [active, tabs.length]);

  if (!enabled) return null;

  const dropSide = (e: React.DragEvent) => {
    const box = e.currentTarget.getBoundingClientRect();
    return e.clientX > box.left + box.width / 2;
  };
  const accepts = (e: React.DragEvent) =>
    e.dataTransfer.types.includes(TAB_TYPE) || e.dataTransfer.types.includes(DRAG_TYPE) || e.dataTransfer.types.includes(FAVORITE_TYPE);
  const onDrop = (e: React.DragEvent, target: string | null, after: boolean) => {
    e.preventDefault();
    e.stopPropagation();
    setDrop(null);
    const moved = e.dataTransfer.getData(TAB_TYPE);
    if (moved && getTabs().tabs.some((x) => x.id === moved)) return updateTabs((s) => move(s, moved, target, after));
    const place = moved && e.dataTransfer.getData(TAB_PLACE_TYPE);
    if (place && isTabPath(place.split("?")[0]!)) {
      takeOver([place]);
      show((s) => insertNear(s, place, target, after, here()));
      return tookTab(moved);
    }
    const pageId = e.dataTransfer.getData(DRAG_TYPE) || e.dataTransfer.getData(FAVORITE_TYPE);
    if (pageId) show((s) => insertNear(s, `/page/${pageId}`, target, after, here()));
  };

  return (
    <div
      role="tablist"
      aria-label={t("tabs.label")}
      data-tab-bar
      className="print:hidden flex h-10 max-w-full min-w-0 shrink-0 items-center gap-1 overflow-hidden border-b border-line bg-canvas px-1.5 md:px-2 [[data-mobile-header-compact=true]_&]:max-md:hidden"
      onDragOver={(e) => {
        if (!accepts(e)) return;
        e.preventDefault();
        if (e.target === e.currentTarget) setDrop({ id: null, after: true });
      }}
      onDragLeave={(e) => !e.currentTarget.contains(e.relatedTarget as Node | null) && setDrop(null)}
      onDrop={(e) => onDrop(e, null, true)}
      onDoubleClick={(e) => e.target === e.currentTarget && show((s) => open(s, "/", { current: here() }))}
    >
      <div ref={strip} className="thin-scroll flex min-w-0 items-center gap-1 overflow-x-auto px-0.5 py-1 [scrollbar-width:none] md:px-1 md:[scrollbar-width:thin]">
        {tabs.map((tab, i) => (
          <TabItem
            key={tab.id}
            tab={tab}
            pages={pages}
            agentsMeta={agentsMeta}
            active={tab.id === active}
            // A thin line between two tabs, except next to the one shown, as in browsers.
            divider={i > 0 && tab.id !== active && tabs[i - 1]!.id !== active}
            dropLine={drop?.id === tab.id ? (drop.after ? "after" : "before") : null}
            even={split || IN_SPLIT}
            onSelect={() => show((s) => activate(s, tab.id))}
            onClose={() => closeTab(tab.id) && show((s) => s)}
            onTearOff={(at) => {
              if (tabs.length > 1) show((s) => close(s, [tab.id]));
              openWindow(tab.path, at);
            }}
            onMenu={(anchor) => setMenu({ tab, anchor })}
            onDragOver={(e) => {
              if (!accepts(e)) return;
              e.preventDefault();
              e.stopPropagation();
              setDrop({ id: tab.id, after: dropSide(e) });
            }}
            onDrop={(e) => onDrop(e, tab.id, dropSide(e))}
          />
        ))}
        {drop?.id === null && <span className="h-5 w-0.5 shrink-0 rounded bg-accent" aria-hidden />}
      </div>
      <button
        type="button"
        onClick={() => show((s) => open(s, "/", { current: here() }))}
        title={t("tabs.new")}
        aria-label={t("tabs.new")}
        data-tab-new
        className="flex size-8 shrink-0 items-center justify-center rounded-lg text-dim outline-none transition-colors hover:bg-fill-hover hover:text-ink focus-visible:ring-2 focus-visible:ring-accent md:size-7"
      >
        <Plus size={16} />
      </button>
      <button
        type="button"
        onClick={() => {
          if (IN_SPLIT || split) return closeSplit();
          const path = here();
          splitOff(path);
          show((s) => s);
        }}
        title={IN_SPLIT || split ? t("split.close") : t("split.open")}
        aria-label={IN_SPLIT || split ? t("split.close") : t("split.open")}
        aria-pressed={IN_SPLIT ? undefined : split}
        data-split-toggle
        className={`ml-auto size-7 shrink-0 items-center justify-center rounded-lg outline-none transition-colors hover:bg-fill-hover hover:text-ink focus-visible:ring-2 focus-visible:ring-accent ${IN_SPLIT ? "flex" : "hidden md:flex"} ${split ? "bg-fill-hover text-ink" : "text-dim"}`}
      >
        {IN_SPLIT ? <X size={16} /> : <Columns2 size={16} />}
      </button>
      {menu && <TabMenu tab={menu.tab} anchor={menu.anchor} onClose={() => setMenu(null)} show={show} />}
    </div>
  );
}

function TabItem({
  tab,
  pages,
  agentsMeta,
  active,
  divider,
  dropLine,
  even,
  onSelect,
  onClose,
  onTearOff,
  onMenu,
  onDragOver,
  onDrop,
}: {
  tab: Tab;
  pages: Map<string, PageSummary>;
  agentsMeta: AgentsTabMeta;
  active: boolean;
  divider: boolean;
  dropLine: "before" | "after" | null;
  /** Two halves: the same width in both, whatever the width of each. */
  even: boolean;
  onSelect: () => void;
  onClose: () => void;
  onTearOff: (at: ScreenPoint | null) => void;
  onMenu: (anchor: MenuAnchor) => void;
  onDragOver: (e: React.DragEvent) => void;
  onDrop: (e: React.DragEvent) => void;
}) {
  const { title, tooltip, icon } = usePlace(tab.path, pages, agentsMeta);
  return (
    <div
      role="tab"
      aria-selected={active}
      tabIndex={active ? 0 : -1}
      title={tooltip}
      draggable
      data-tab={tab.id}
      data-tab-pinned={tab.pinned || undefined}
      data-tab-active={active || undefined}
      onClick={onSelect}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") (e.preventDefault(), onSelect());
        if (e.key === "Delete" && !tab.pinned) (e.preventDefault(), onClose());
        if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
          const sibling = (e.key === "ArrowRight" ? e.currentTarget.nextElementSibling : e.currentTarget.previousElementSibling) as HTMLElement | null;
          if (sibling?.dataset.tab) (e.preventDefault(), sibling.click(), sibling.focus());
        }
      }}
      onMouseDown={(e) => e.button === 1 && e.preventDefault()}
      onAuxClick={(e) => {
        if (e.button !== 1) return;
        e.preventDefault();
        onClose();
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        onMenu({ x: e.clientX, y: e.clientY });
      }}
      onDragStart={(e) => {
        e.dataTransfer.setData(TAB_TYPE, tab.id);
        e.dataTransfer.setData(TAB_PLACE_TYPE, tab.path);
        e.dataTransfer.effectAllowed = "move";
        const bar = e.currentTarget.closest('[role="tablist"]')?.getBoundingClientRect().bottom ?? Infinity;
        dragMayGoAway(onTearOff, { type: TAB_TYPE, below: bar + TEAR_DISTANCE });
      }}
      onDragEnd={(e) => dragEnded(e.nativeEvent)}
      onDragOver={onDragOver}
      onDrop={onDrop}
      className={`group relative flex h-7 shrink-0 cursor-default select-none items-center gap-1.5 rounded-lg text-xs outline-none transition-colors focus-visible:ring-2 focus-visible:ring-accent duration-(--nt-dur-fast) ${
        tab.pinned ? "w-9 justify-center" : `${even ? "w-36 md:w-40" : "w-36 md:w-44"} pr-1 pl-2`
      } ${
        active
          ? "bg-card font-medium text-ink ring-1 ring-line"
          : "text-dim hover:bg-fill hover:text-ink"
      }`}
    >
      {divider && (
        <span
          className="pointer-events-none absolute top-1.5 bottom-1.5 -left-1 w-px bg-line group-hover:opacity-0"
          aria-hidden
        />
      )}
      {dropLine && (
        <span
          className={`pointer-events-none absolute inset-y-1 w-0.5 rounded bg-accent ${dropLine === "before" ? "left-0" : "right-0"}`}
          aria-hidden
        />
      )}
      {icon}
      {!tab.pinned && (
        <>
          <span className="min-w-0 flex-1 truncate">{title}</span>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onClose();
            }}
            title={t("tabs.close")}
            aria-label={t("tabs.close")}
            data-tab-close
            tabIndex={-1}
            className={`flex size-6 shrink-0 items-center justify-center rounded text-dim hover:bg-fill-hover hover:text-ink md:size-5 ${active ? "visible" : "invisible group-hover:visible touch:visible"}`}
          >
            <X size={13} />
          </button>
        </>
      )}
    </div>
  );
}

function TabMenu({
  tab,
  anchor,
  onClose,
  show,
}: {
  tab: Tab;
  anchor: MenuAnchor;
  onClose: () => void;
  show: (change: Parameters<typeof updateTabs>[0]) => void;
}) {
  const element = useMemo(() => toElement(anchor), [anchor]);
  const s = getTabs();
  const others = othersOf(s, tab.id);
  const right = rightOf(s, tab.id);
  const run = (action: () => void) => () => {
    onClose();
    action();
  };
  const item =
    "flex h-8 w-full items-center gap-2 whitespace-nowrap rounded-lg px-2 text-left text-sm text-ink outline-none hover:bg-fill focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-40 disabled:hover:bg-transparent";
  return (
    <Popover anchor={element} onClose={onClose} width={240}>
      <div role="menu" aria-label={t("tabs.label")} data-tab-menu>
        <button type="button" role="menuitem" className={item} onClick={run(() => updateTabs((st) => togglePin(st, tab.id)))}>
          <span className="flex w-4 shrink-0 justify-center text-dim">{tab.pinned ? <PinOff size={15} /> : <Pin size={15} />}</span>
          {tab.pinned ? t("tabs.unpin") : t("tabs.pin")}
        </button>
        <button type="button" role="menuitem" className={item} onClick={run(() => show((st) => open(activate(st, tab.id), tab.path)))}>
          <span className="flex w-4 shrink-0 justify-center text-dim">
            <Copy size={15} />
          </span>
          {t("tabs.duplicate")}
        </button>
        {canSplit() && (
          <button type="button" role="menuitem" className={item} onClick={run(() => openOther(tab.path))} data-open-other-half>
            <span className="flex w-4 shrink-0 justify-center text-dim">
              <PanelRight size={15} />
            </span>
            {t("split.openOther")}
          </button>
        )}
        <div className="my-1 h-px bg-line" />
        <button type="button" role="menuitem" className={item} onClick={run(() => closeTab(tab.id) && show((st) => st))}>
          <span className="flex w-4 shrink-0 justify-center text-dim">
            <X size={15} />
          </span>
          {t("tabs.close")}
        </button>
        <button type="button" role="menuitem" className={item} disabled={!others.length} onClick={run(() => show((st) => close(activate(st, tab.id), others)))}>
          <span className="w-4 shrink-0" />
          {t("tabs.closeOthers")}
        </button>
        <button type="button" role="menuitem" className={item} disabled={!right.length} onClick={run(() => show((st) => close(st, right)))}>
          <span className="w-4 shrink-0" />
          {t("tabs.closeRight")}
        </button>
      </div>
    </Popover>
  );
}
