import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { X } from "lucide-react";
import { t } from "@nootion/shared";
import { useShown } from "../lib/shown";
import { IconButton } from "./parts";

export interface PaneBounds {
  defaultWidth: number;
  min: number;
  max: number;
  defaultCollapsed?: boolean;
}

export interface PaneState {
  collapsed: boolean;
  width: number;
  resizing: boolean;
  min: number;
  max: number;
  defaultWidth: number;
  toggle: () => void;
  setCollapsed: (next: boolean) => void;
  setWidth: (next: number) => void;
  saveWidth: (next: number) => void;
  setResizing: (on: boolean) => void;
}

const NAV_COLLAPSED_KEY = "nootion-sidebar-collapsed";
const AGENTS_NAV_COLLAPSED_KEY = "nootion-agents-sidebar-collapsed";

export const isAgentsRoute = (pathname: string) => pathname === "/agents" || pathname.startsWith("/agents/");

/** Isolates persisted pane layout (collapsed/width) for the right half of SplitView so it never overwrites the left half. */
export const splitPaneKey = (key: string, inSplit = false) => (inSplit ? `${key}-split` : key);

/** Builds a canonical `/agents` path with deterministic query order and omitting default `task=chat`. */
export function buildAgentsPath(next: {
  space?: string | null;
  project?: string | null;
  task?: string | null;
  chat?: string | null;
  agent?: string | null;
}): string {
  const params = new URLSearchParams();
  if (next.space) params.set("space", next.space);
  if (next.project) params.set("project", next.project);
  if (next.task && !(next.task === "chat" && !next.chat)) params.set("task", next.task);
  if (next.chat) params.set("chat", next.chat);
  if (next.agent) params.set("agent", next.agent);
  const qs = params.toString();
  return qs ? `/agents?${qs}` : "/agents";
}

export const sidebarCollapsedKey = (agents: boolean) => (agents ? AGENTS_NAV_COLLAPSED_KEY : NAV_COLLAPSED_KEY);

export function readSidebarCollapsed(agents: boolean, storage?: Pick<Storage, "getItem"> | null): boolean {
  try {
    const store = storage === undefined ? globalThis.localStorage : storage;
    const raw = store?.getItem(sidebarCollapsedKey(agents));
    return raw === null || raw === undefined ? agents : raw === "1";
  } catch {
    return agents;
  }
}

export const clampPaneWidth = (w: number, min: number, max: number) => Math.round(Math.min(max, Math.max(min, w)));

export function readPaneWidth(key: string, { defaultWidth, min, max }: Pick<PaneBounds, "defaultWidth" | "min" | "max">, storage?: Pick<Storage, "getItem"> | null): number {
  try {
    const store = storage === undefined ? globalThis.localStorage : storage;
    const raw = Number(store?.getItem(`${key}-width`));
    return Number.isFinite(raw) && raw > 0 ? clampPaneWidth(raw, min, max) : defaultWidth;
  } catch {
    return defaultWidth;
  }
}

export function readPaneCollapsed(key: string, defaultCollapsed = false, storage?: Pick<Storage, "getItem"> | null): boolean {
  try {
    const store = storage === undefined ? globalThis.localStorage : storage;
    const raw = store?.getItem(`${key}-collapsed`);
    return raw === null || raw === undefined ? defaultCollapsed : raw === "1";
  } catch {
    return defaultCollapsed;
  }
}

/** Persisted width & collapsed state for a collapsible, drag-resizable sidebar pane. */
export function usePaneState(key: string, bounds: PaneBounds): PaneState {
  const { defaultWidth, min, max, defaultCollapsed = false } = bounds;
  const [collapsed, setCollapsedState] = useState(() => readPaneCollapsed(key, defaultCollapsed));
  const [width, setWidthState] = useState(() => readPaneWidth(key, bounds));
  const [resizing, setResizing] = useState(false);

  const setCollapsed = useCallback(
    (next: boolean) => {
      setCollapsedState(next);
      try {
        localStorage.setItem(`${key}-collapsed`, next ? "1" : "0");
      } catch {
        // Private browsing: not remembered.
      }
    },
    [key],
  );

  const toggle = useCallback(() => {
    setCollapsedState((now) => {
      const next = !now;
      try {
        localStorage.setItem(`${key}-collapsed`, next ? "1" : "0");
      } catch {
        // Private browsing: not remembered.
      }
      return next;
    });
  }, [key]);

  const setWidth = useCallback((next: number) => setWidthState(clampPaneWidth(next, min, max)), [min, max]);

  const saveWidth = useCallback(
    (next: number) => {
      const clamped = clampPaneWidth(next, min, max);
      setWidthState(clamped);
      try {
        localStorage.setItem(`${key}-width`, String(clamped));
      } catch {
        // Private browsing: not remembered.
      }
    },
    [key, min, max],
  );

  return { collapsed, width, resizing, min, max, defaultWidth, toggle, setCollapsed, setWidth, saveWidth, setResizing };
}

/** Vertical drag handle for a resizable sidebar pane (pointer + keyboard accessible). */
export function PaneResizeHandle({
  pane,
  label,
  edge = "right",
  ...data
}: {
  pane: PaneState;
  label: string;
  edge?: "left" | "right";
  [data: `data-${string}`]: string;
}) {
  const direction = edge === "left" ? -1 : 1;
  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const handle = e.currentTarget;
    handle.setPointerCapture(e.pointerId);
    const startX = e.clientX;
    const startWidth = pane.width;
    let moved = false;
    let last = startWidth;
    const move = (ev: PointerEvent) => {
      if (!moved && Math.abs(ev.clientX - startX) < 3) return;
      if (!moved) pane.setResizing(true);
      moved = true;
      last = clampPaneWidth(startWidth + direction * (ev.clientX - startX), pane.min, pane.max);
      pane.setWidth(last);
    };
    const up = () => {
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", up);
      handle.removeEventListener("pointercancel", up);
      pane.setResizing(false);
      if (moved) pane.saveWidth(last);
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", up);
    handle.addEventListener("pointercancel", up);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const step = direction * (e.shiftKey ? 48 : 16);
    const next =
      e.key === "ArrowLeft"
        ? pane.width - step
        : e.key === "ArrowRight"
          ? pane.width + step
          : e.key === "Home"
            ? pane.min
            : e.key === "End"
              ? pane.max
              : null;
    if (next === null) {
      if (edge === "right" && (e.key === "Enter" || e.key === " ")) {
        e.preventDefault();
        pane.toggle();
      }
      return;
    }
    e.preventDefault();
    pane.saveWidth(clampPaneWidth(next, pane.min, pane.max));
  };

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuemin={pane.min}
      aria-valuemax={pane.max}
      aria-valuenow={pane.width}
      tabIndex={0}
      title={label}
      onPointerDown={onPointerDown}
      onDoubleClick={() => pane.saveWidth(pane.defaultWidth)}
      onKeyDown={onKeyDown}
      {...data}
      className={`group/edge absolute top-0 bottom-0 z-20 w-3 touch-none cursor-col-resize outline-none ${edge === "left" ? "-left-1.5 max-sm:hidden" : "-right-1.5"}`}
    >
      <div
        className={`mx-auto h-full w-0.5 transition-colors ${pane.resizing ? "bg-accent" : "bg-transparent group-hover/edge:bg-dim/40 group-focus-visible/edge:bg-accent"}`}
      />
    </div>
  );
}

/** What clicking an active project row in the navigation rail should do: expand/toggle, enter its chat, and keep the mobile drawer open so its conversations stay reachable. */
export function nextProjectRailClick(state: {
  here: boolean;
  inside: boolean;
  onChat: boolean;
  open: boolean;
}): { open: boolean; navigate: boolean; closeRail: boolean } {
  const alreadyOnProjectChat = state.here && !state.inside && state.onChat;
  return {
    open: alreadyOnProjectChat ? !state.open : true,
    navigate: !alreadyOnProjectChat,
    closeRail: false,
  };
}

/** Next open state of the mobile rail drawer after a navigation action. */
export function nextRailOpen(current: boolean, closeRail = true): boolean {
  return closeRail ? false : current;
}

/** The rail over the page, on a phone. */
export function RailSheet({
  onClose,
  scrollTopRef,
  children,
}: {
  onClose: () => void;
  scrollTopRef?: { current: number };
  children: ReactNode;
}) {
  const box = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  const shown = useShown();
  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);
  useLayoutEffect(() => {
    if (!scrollTopRef) return;
    const scroller = box.current?.querySelector<HTMLElement>("[data-rail-scroll]");
    if (!scroller) return;
    scroller.scrollTop = scrollTopRef.current;
    const onScroll = () => {
      scrollTopRef.current = scroller.scrollTop;
    };
    scroller.addEventListener("scroll", onScroll, { passive: true });
    return () => scroller.removeEventListener("scroll", onScroll);
  }, [scrollTopRef]);
  useEffect(() => {
    if (!shown) return;
    box.current?.focus({ preventScroll: true });
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && !e.defaultPrevented && onCloseRef.current();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [shown]);
  return (
    <div
      className="fixed inset-0 z-40 bg-black/40 md:hidden"
      data-rail-backdrop=""
      onClick={(e) => e.target === e.currentTarget && onClose()}
    >
      <div
        ref={box}
        tabIndex={-1}
        role="dialog"
        aria-label={t("agents.title")}
        className="absolute inset-y-0 right-0 flex w-80 max-w-9/10 flex-col overflow-hidden rounded-l-2xl bg-card pb-[env(safe-area-inset-bottom)] outline-none"
        data-rail-sheet
      >
        <div className="flex h-12 shrink-0 items-center justify-between border-b border-line px-4">
          <span className="text-sm font-semibold">{t("agents.title")}</span>
          <IconButton label={t("common.close")} onClick={onClose} className="size-8" data-rail-close="">
            <X size={16} />
          </IconButton>
        </div>
        {children}
      </div>
    </div>
  );
}
