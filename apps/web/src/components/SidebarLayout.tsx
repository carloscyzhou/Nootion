import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { flushSync } from "react-dom";
import { useLocation } from "react-router-dom";
import { ChevronsLeft, ChevronsRight, Menu } from "lucide-react";
import { isMac } from "./QuickCapture";
import { t } from "@nootion/shared";
import { isAgentsRoute, readSidebarCollapsed, sidebarCollapsedKey } from "../agents/pane";
import { getTabs } from "../lib/tabs";
import { onLeftUsed, onSidebarClick, RightHalf, UsedLine } from "./SplitView";

interface SidebarState {
  /** Opens the drawer on phones. */
  open: () => void;
  /** Wide screens: the sidebar is put away, and shows over the content while hovered. */
  collapsed: boolean;
  toggle: () => void;
  peek: (on: boolean) => void;
}
const SidebarContext = createContext<SidebarState | null>(null);
/** How long the page takes to fade in (--nt-dur-slow in index.css). */
const SLIDE_MS = 240;
/** How far a finger moves before it is known whether it scrolls the page or pulls the drawer. */
const DRAWER_SLOP = 8;
/** Pixels per millisecond: let go faster than this, the drawer goes the way it was thrown. */
const DRAWER_FLICK = 0.3;

/** Something under the finger takes it sideways itself (a wide table, a slider, a handle), or is over the page (a dialog). */
function takesSideways(target: EventTarget | null, until: Element) {
  for (let el = target as HTMLElement | null; el && el !== until; el = el.parentElement) {
    if (el.matches("input[type=range], canvas, iframe") || el.scrollLeft > 0) return true;
    const style = getComputedStyle(el);
    if (style.position === "fixed" || style.touchAction === "none" || (/auto|scroll/.test(style.overflowX) && el.scrollWidth > el.clientWidth)) return true;
  }
  return false;
}
const reducedMotion = () => !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

const WIDTH_KEY = "nootion-sidebar-width";
const DEFAULT_WIDTH = 256;
const MIN_WIDTH = 200;
const MAX_WIDTH = 480;
const clampWidth = (w: number) =>
  Math.round(Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, w)));

function readWidth() {
  try {
    const w = Number(localStorage.getItem(WIDTH_KEY));
    return w ? clampWidth(w) : DEFAULT_WIDTH;
  } catch {
    return DEFAULT_WIDTH;
  }
}

/**
 * Sidebar next to the content on wide screens, which can be put away (« or Ctrl+\) and then shows over the content
 * when the menu button or the left edge is hovered, as in Notion. On phones it slides in over the content from the
 * menu button, and closes when a link is followed.
 */
export function SidebarLayout({
  sidebar,
  top,
  children,
}: {
  sidebar: ReactNode;
  /** Over the content, outside its scrolling (the tab bar). */
  top?: ReactNode;
  children: ReactNode;
}) {
  const location = useLocation();
  const onAgents = isAgentsRoute(location.pathname);
  const [open, setOpen] = useState(false);
  const [collapsed, setCollapsed] = useState(() => readSidebarCollapsed(onAgents));
  const [width, setWidth] = useState(readWidth);
  const [resizing, setResizing] = useState(false);
  const [peeking, setPeeking] = useState(false);
  // Entering /agents defaults Layer 1 collapsed; leaving restores the normal workspace state.
  useEffect(() => {
    setPeeking(false);
    setCollapsed(readSidebarCollapsed(onAgents));
  }, [onAgents]);
  // Put away, it floats as a card over the content when hovered; it only takes that shape once it has slid out,
  // so that putting it away is one smooth movement.
  const [floating, setFloating] = useState(collapsed);
  useEffect(() => {
    if (!collapsed) return setFloating(false);
    // Normally when the slide ends (onTransitionEnd below); this in case no slide plays (a narrow window).
    const timer = window.setTimeout(() => setFloating(true), reducedMotion() ? 0 : 1000);
    return () => window.clearTimeout(timer);
  }, [collapsed]);
  const hideTimer = useRef<number | undefined>(undefined);
  const main = useRef<HTMLElement>(null);
  useEffect(() => setOpen(false), [location.pathname, location.search]);
  useEffect(() => {
    if (onAgents && main.current) main.current.scrollTop = 0;
  }, [onAgents]);
  // A gentle fade when moving to another page; nothing is remounted for it. Not to another tab: its page is there already.
  const fadedTab = useRef(getTabs().active);
  useEffect(() => {
    const tab = getTabs().active;
    const sameTab = fadedTab.current === tab;
    fadedTab.current = tab;
    if (!sameTab || reducedMotion()) return;
    main.current?.animate?.(
      [
        { opacity: 0, transform: "translateY(4px)" },
        { opacity: 1, transform: "none" },
      ],
      { duration: SLIDE_MS, easing: "cubic-bezier(0.16, 1, 0.3, 1)" },
    );
  }, [location.pathname]);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  // Phones: the drawer follows the finger, pulled out from the left of the page or pushed back, and goes on by itself
  // once let go. Moved directly, not through React, to keep up with the finger.
  const drawer = useRef<HTMLElement>(null);
  const backdrop = useRef<HTMLDivElement>(null);
  const onDrawerDown = (e: React.PointerEvent<HTMLElement>) => {
    const el = drawer.current;
    if (!el || e.pointerType !== "touch" || !e.isPrimary || window.matchMedia("(min-width: 768px)").matches) return;
    if (!open && (e.clientX > window.innerWidth / 3 || takesSideways(e.target, e.currentTarget))) return;
    const width = el.offsetWidth;
    const from = { x: e.clientX, y: e.clientY };
    let pulling = false;
    let at = open ? 0 : -width;
    let last = { x: e.clientX, t: e.timeStamp };
    let speed = 0;
    const move = (ev: PointerEvent) => {
      if (ev.pointerId !== e.pointerId) return;
      const dx = ev.clientX - from.x;
      if (!pulling) {
        const dy = Math.abs(ev.clientY - from.y);
        if (Math.max(Math.abs(dx), dy) < DRAWER_SLOP) return;
        // A long press then moved places the caret or selects.
        if (dy >= Math.abs(dx) || dx > 0 === open || ev.timeStamp - e.timeStamp > 400 || window.getSelection()?.isCollapsed === false) return stop();
        pulling = true;
        from.x = ev.clientX;
        el.style.transition = "none";
        if (backdrop.current) backdrop.current.style.transition = "none";
      }
      at = Math.min(0, Math.max(-width, (open ? 0 : -width) + ev.clientX - from.x));
      el.style.translate = `${at}px 0`;
      if (backdrop.current) backdrop.current.style.opacity = String(1 + at / width);
      if (ev.timeStamp > last.t) speed = (ev.clientX - last.x) / (ev.timeStamp - last.t);
      last = { x: ev.clientX, t: ev.timeStamp };
    };
    const stop = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
    };
    const settle = (next: boolean) => {
      stop();
      if (!pulling) return;
      flushSync(() => setOpen(next));
      // From where the finger left it to its place, with its usual movement.
      for (const s of [el.style, backdrop.current?.style]) {
        s?.removeProperty("transition");
        s?.removeProperty("translate");
        s?.removeProperty("opacity");
      }
    };
    const up = (ev: PointerEvent) => {
      if (ev.pointerId !== e.pointerId) return;
      // Held still before letting go: not thrown.
      const thrown = ev.timeStamp - last.t < 80 && Math.abs(speed) > DRAWER_FLICK;
      settle(thrown ? speed > 0 : at > -width / 2);
    };
    const cancel = (ev: PointerEvent) => ev.pointerId === e.pointerId && settle(open);
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
  };

  const toggle = useCallback(() => {
    setPeeking(false);
    setCollapsed((c) => {
      const next = !c;
      try {
        localStorage.setItem(sidebarCollapsedKey(onAgents), next ? "1" : "0");
      } catch {
        // Private browsing: not remembered.
      }
      return next;
    });
  }, [onAgents]);
  // Ctrl+\ (⌘\ on a Mac), as in Notion.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === "\\") {
        e.preventDefault();
        toggle();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [toggle]);
  // Leaving it hides it a moment later, so that the mouse can go from the button to the sidebar.
  const peek = useCallback((on: boolean) => {
    window.clearTimeout(hideTimer.current);
    if (on) setPeeking(true);
    else hideTimer.current = window.setTimeout(() => setPeeking(false), 300);
  }, []);
  // Following a link from it puts it away.
  useEffect(() => setPeeking(false), [location.pathname, location.search]);
  const saveWidth = useCallback((w: number) => {
    try {
      localStorage.setItem(WIDTH_KEY, String(w));
    } catch {
      // Private browsing: not remembered.
    }
  }, []);
  // The edge: dragged, it resizes the sidebar; clicked, it puts it away (or docks it back), as in Notion.
  const onHandleDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const handle = e.currentTarget;
    handle.setPointerCapture(e.pointerId);
    const startX = e.clientX;
    const startWidth = width;
    let moved = false;
    let last = startWidth;
    const move = (ev: PointerEvent) => {
      if (!moved && Math.abs(ev.clientX - startX) < 3) return;
      if (!moved) setResizing(true);
      moved = true;
      last = clampWidth(startWidth + ev.clientX - startX);
      setWidth(last);
    };
    const up = () => {
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", up);
      handle.removeEventListener("pointercancel", up);
      setResizing(false);
      if (moved) saveWidth(last);
      else toggle();
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", up);
    handle.addEventListener("pointercancel", up);
  };
  const onHandleKey = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? 48 : 16;
    const next =
      e.key === "ArrowLeft"
        ? width - step
        : e.key === "ArrowRight"
          ? width + step
          : e.key === "Home"
            ? MIN_WIDTH
            : e.key === "End"
              ? MAX_WIDTH
              : null;
    if (next === null) {
      if (e.key === "Enter" || e.key === " ") (e.preventDefault(), toggle());
      return;
    }
    e.preventDefault();
    const w = clampWidth(next);
    setWidth(w);
    saveWidth(w);
  };

  const state = useMemo(
    () => ({ open: () => setOpen(true), collapsed, toggle, peek }),
    [collapsed, toggle, peek],
  );

  // On phones it takes the visible height (above the browser's toolbars) and scrolls as a whole, so that its
  // footer (account, administration) can always be reached; on wide screens only its page list scrolls.
  // On wide screens it is always fixed, and a spacer beside the content takes its width: putting it away, the spacer
  // narrows while the sidebar slides out, so the content glides over instead of jumping.
  const desktop = collapsed
    ? `${floating ? "md:top-12 md:bottom-3 md:rounded-r-xl md:border md:border-l-0 md:shadow-2xl" : "md:bottom-0"} ${peeking ? "md:translate-x-0" : "md:-translate-x-full"}`
    : "md:bottom-0 md:z-30 md:translate-x-0";
  return (
    <SidebarContext.Provider value={state}>
      {/* overflow-hidden: the fade-in nudges the page down 4px, which must not make the window scroll. */}
      <div
        className={`flex h-full overflow-hidden print:block print:h-auto print:overflow-visible ${resizing ? "cursor-col-resize select-none" : ""}`}
        style={{ "--sidebar-w": `${width}px` } as React.CSSProperties}
      >
        <div
          ref={backdrop}
          className={`fixed inset-0 z-40 touch-none bg-black/30 transition-opacity duration-(--nt-dur-slow) md:hidden print:hidden ${open ? "" : "pointer-events-none opacity-0"}`}
          onClick={() => setOpen(false)}
          onPointerDown={onDrawerDown}
          aria-hidden
        />
        {/* Put away: hovering the left edge brings it out. */}
        {collapsed && (
          <div
            className="fixed inset-y-0 left-0 z-40 hidden w-2 md:block"
            onMouseEnter={() => peek(true)}
            onMouseLeave={() => peek(false)}
            aria-hidden
          />
        )}
        <aside
          ref={drawer}
          onPointerDown={onDrawerDown}
          onClickCapture={onSidebarClick}
          aria-label={t("sidebar.label")}
          inert={collapsed && !peeking && !open ? true : undefined}
          onMouseEnter={collapsed ? () => peek(true) : undefined}
          onMouseLeave={collapsed ? () => peek(false) : undefined}
          onTransitionEnd={(e) => collapsed && e.target === e.currentTarget && e.propertyName === "transform" && setFloating(true)}
          className={`print:hidden group/sidebar fixed top-0 left-0 z-50 flex h-dvh w-72 max-w-[85vw] shrink-0 flex-col overflow-y-auto overscroll-y-contain border-r pb-[env(safe-area-inset-bottom)] md:h-auto md:overflow-visible md:pb-0 border-neutral-200 bg-neutral-50 transition-transform duration-(--nt-dur-slow) ease-(--nt-ease-out) max-md:touch-pan-y md:ease-(--nt-ease-in-out) md:w-(--sidebar-w) dark:border-neutral-800 dark:bg-neutral-950 ${open ? "translate-x-0 shadow-2xl" : "-translate-x-full"} ${desktop}`}
        >
          <button
            onClick={toggle}
            title={`${collapsed ? t("sidebar.dock") : t("sidebar.collapse")} (${isMac() ? "⌘" : "Ctrl+"}\\)`}
            aria-label={collapsed ? t("sidebar.dock") : t("sidebar.collapse")}
            data-sidebar-toggle
            className="absolute top-3 right-2 z-10 hidden rounded-md bg-neutral-50 p-1 text-neutral-500 opacity-75 transition-opacity hover:bg-neutral-200 hover:opacity-100 focus-visible:opacity-100 md:block dark:bg-neutral-950 dark:hover:bg-neutral-800"
          >
            {collapsed ? (
              <ChevronsRight size={18} />
            ) : (
              <ChevronsLeft size={18} />
            )}
          </button>
          {sidebar}
          {/* The edge, to resize or put away (wide screens). */}
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label={t("sidebar.resize")}
            aria-valuemin={MIN_WIDTH}
            aria-valuemax={MAX_WIDTH}
            aria-valuenow={width}
            tabIndex={0}
            title={`${collapsed ? t("sidebar.edgeDock") : t("sidebar.edgeClose", { keys: `${isMac() ? "⌘" : "Ctrl+"}\\` })}\n${t("sidebar.edgeResize")}`}
            onPointerDown={onHandleDown}
            onKeyDown={onHandleKey}
            data-sidebar-resize
            className="group/edge absolute top-0 -right-1.5 bottom-0 z-20 hidden w-3 cursor-col-resize outline-none md:block"
          >
            <div
              className={`mx-auto h-full w-0.5 transition-colors ${resizing ? "bg-blue-500/70" : "bg-transparent group-hover/edge:bg-neutral-300 group-focus-visible/edge:bg-blue-500/70 dark:group-hover/edge:bg-neutral-700"}`}
            />
          </div>
        </aside>
        <div
          className={`hidden shrink-0 md:block print:hidden ${resizing ? "" : "transition-[width] duration-(--nt-dur-slow) ease-(--nt-ease-in-out)"} ${collapsed ? "w-0" : "w-(--sidebar-w)"}`}
          aria-hidden
        />
        {/* A plugin's page panel (PagePanels.tsx) docked at the right takes its width from the page. */}
        <div onPointerDownCapture={onLeftUsed} className="flex min-h-0 min-w-0 flex-1 flex-col md:mr-(--nt-page-panel) print:m-0 print:block">
          <UsedLine side="left" />
          {top}
          {/* Sideways, a finger on the page pulls the drawer (wide tables still scroll by themselves). */}
          <main
            ref={main}
            onPointerDown={onDrawerDown}
            className={`min-h-0 min-w-0 flex-1 max-md:[touch-action:pan-y_pinch-zoom] print:overflow-visible ${onAgents ? "overflow-hidden" : "overflow-y-auto"}`}
          >
            {children}
          </main>
        </div>
        <RightHalf />
      </div>
    </SidebarContext.Provider>
  );
}

/** Opens the sidebar: the drawer on phones; on wide screens, shown only when the sidebar is put away. */
export function MenuButton({ className = "" }: { className?: string }) {
  const ctx = useContext(SidebarContext);
  if (!ctx) return null;
  return (
    <button
      type="button"
      onClick={() =>
        window.matchMedia?.("(min-width: 768px)").matches
          ? ctx.toggle()
          : ctx.open()
      }
      onMouseEnter={() => ctx.collapsed && ctx.peek(true)}
      onMouseLeave={() => ctx.collapsed && ctx.peek(false)}
      aria-label={t("sidebar.open")}
      data-menu-button
      className={`-ml-1 rounded-lg p-2 text-dim outline-none transition-colors hover:bg-fill hover:text-ink focus-visible:ring-2 focus-visible:ring-accent ${ctx.collapsed ? "" : "md:hidden"} ${className}`}
    >
      <Menu size={20} />
    </button>
  );
}

/** Top bar of the pages that have no header of their own, shown on phones. */
export function MobileBar({ children }: { children?: ReactNode }) {
  // Also on wide screens while the sidebar is put away, for its menu button.
  const collapsed = useContext(SidebarContext)?.collapsed;
  return (
    <header
      className={`sticky top-0 z-30 flex h-12 min-w-0 shrink-0 items-center gap-1 border-b border-neutral-200 bg-white px-3 dark:border-neutral-800 dark:bg-neutral-900 ${collapsed ? "md:border-b-0" : "md:hidden"}`}
    >
      <MenuButton />
      <span className="flex-1" />
      {children}
    </header>
  );
}
