import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

/** Bound elastic scroll readings before using them to detect a direction reversal. */
export function chatScrollPosition(
  el: Pick<HTMLElement, "scrollTop" | "scrollHeight" | "clientHeight">,
  previousHeight = el.clientHeight,
  following = false,
) {
  const max = Math.max(0, el.scrollHeight - el.clientHeight);
  if (following || el.scrollTop >= max - 1) return max;
  return Math.max(0, Math.min(max, el.scrollTop + previousHeight - el.clientHeight));
}

export interface MobileScrollDecisionInput {
  scrollTop: number;
  lastScrollTop: number;
  /** Scroll position where the current uninterrupted scroll direction started (defaults to lastScrollTop). */
  anchorScrollTop?: number;
  /** Current uninterrupted scroll direction. */
  direction?: "down" | "up" | null;
  collapsed: boolean;
  programmatic: boolean;
  keyboardOpen: boolean;
  nowMs: number;
  lastToggleMs: number;
  downThreshold?: number;
  upThreshold?: number;
  cooldownMs?: number;
  /** Scroll container total height; when paired with clientHeight, prevents collapsing if remaining scroll margin is too small. */
  scrollHeight?: number;
  /** Scroll container viewport height. */
  clientHeight?: number;
  /** Minimum scrollable distance (scrollHeight - clientHeight) required before collapsing: more than the rows that go away (about 260px on a task), or nothing is left to scroll back up. */
  minCollapseMargin?: number;
}

export interface MobileScrollDecisionResult {
  collapsed: boolean;
  toggled: boolean;
  anchorScrollTop: number;
  direction: "down" | "up" | null;
}

/**
 * Pure state transition for mobile header auto-collapse on real scroll containers.
 * Accumulates displacement along the same scroll direction and resets the anchor on direction reversal.
 * Ignores programmatic scrolls (auto-follow bottom, history anchor restore) and enforces
 * direction thresholds + cooldown to prevent jitter from new messages or minor touch drift.
 */
export function nextMobileHeaderState(input: MobileScrollDecisionInput): MobileScrollDecisionResult {
  if (input.keyboardOpen) {
    return { collapsed: true, toggled: !input.collapsed, anchorScrollTop: input.scrollTop, direction: null };
  }
  if (input.programmatic) {
    return { collapsed: input.collapsed, toggled: false, anchorScrollTop: input.scrollTop, direction: null };
  }
  const downThreshold = input.downThreshold ?? 28;
  const upThreshold = input.upThreshold ?? 24;
  const cooldownMs = input.cooldownMs ?? 180;
  if (input.scrollTop <= 16) {
    return { collapsed: false, toggled: input.collapsed, anchorScrollTop: input.scrollTop, direction: null };
  }

  const step = input.scrollTop - input.lastScrollTop;
  let direction = input.direction ?? null;
  let anchorScrollTop = input.anchorScrollTop ?? input.lastScrollTop;

  if (step > 0) {
    if (direction !== "down") {
      direction = "down";
      anchorScrollTop = input.lastScrollTop;
    }
  } else if (step < 0) {
    if (direction !== "up") {
      direction = "up";
      anchorScrollTop = input.lastScrollTop;
    }
  }

  if (input.nowMs - input.lastToggleMs < cooldownMs) {
    return { collapsed: input.collapsed, toggled: false, anchorScrollTop, direction };
  }

  const cumulative = input.scrollTop - anchorScrollTop;
  const minCollapseMargin = input.minCollapseMargin ?? 320;
  const hasEnoughMargin =
    input.scrollHeight == null || input.clientHeight == null || input.scrollHeight - input.clientHeight >= minCollapseMargin;
  if (!input.collapsed && direction === "down" && cumulative >= downThreshold && input.scrollTop > 40 && hasEnoughMargin) {
    return { collapsed: true, toggled: true, anchorScrollTop: input.scrollTop, direction };
  }
  if (input.collapsed && direction === "up" && cumulative <= -upThreshold) {
    return { collapsed: false, toggled: true, anchorScrollTop: input.scrollTop, direction };
  }
  return { collapsed: input.collapsed, toggled: false, anchorScrollTop, direction };
}

export interface MobileViewportMetrics {
  innerWidth: number;
  innerHeight: number;
  visualHeight: number;
  visualOffsetTop: number;
  scale?: number;
  baselineHeight: number;
}

export interface MobileViewportState {
  /** Locked to visualViewport on mobile when the soft keyboard is open or iOS Safari pans the visual viewport. */
  locked: boolean;
  keyboardOpen: boolean;
  height: number;
  top: number;
  baselineHeight: number;
}

const DEFAULT_VIEWPORT: MobileViewportState = {
  locked: false,
  keyboardOpen: false,
  height: 0,
  top: 0,
  baselineHeight: 0,
};

/**
 * Pure computation for mobile visualViewport locking and virtual keyboard detection.
 * Desktop viewports (>= 768px) and pinch-zoomed viewports (scale > 1.01) never lock.
 */
export function readMobileViewport(input: MobileViewportMetrics): MobileViewportState {
  const height = Math.max(0, Math.round(input.visualHeight));
  if (input.innerWidth >= 768) {
    return {
      locked: false,
      keyboardOpen: false,
      height,
      top: 0,
      baselineHeight: Math.max(input.innerHeight, input.visualHeight),
    };
  }
  const baselineHeight = Math.max(input.baselineHeight, input.innerHeight, input.visualHeight);
  const shrink = baselineHeight - input.visualHeight;
  const keyboardOpen = shrink > 120;
  const zoomed = (input.scale ?? 1) > 1.01;
  const top = Math.max(0, Math.round(input.visualOffsetTop));
  const locked = !zoomed && (keyboardOpen || top > 1);
  return { locked, keyboardOpen, height, top, baselineHeight };
}

interface MobileHeaderContextValue {
  compact: boolean;
  keyboardOpen: boolean;
  viewport: MobileViewportState;
  expand: () => void;
  collapse: () => void;
  reportScroll: (scrollTop: number, opts?: { programmatic?: boolean; scrollHeight?: number; clientHeight?: number; upThreshold?: number }) => void;
  resetScroll: () => void;
}

const NOOP_CTX: MobileHeaderContextValue = {
  compact: false,
  keyboardOpen: false,
  viewport: DEFAULT_VIEWPORT,
  expand: () => {},
  collapse: () => {},
  reportScroll: () => {},
  resetScroll: () => {},
};

const MobileHeaderContext = createContext<MobileHeaderContextValue>(NOOP_CTX);

/**
 * Coordinates mobile auto-collapsing header and visualViewport locking across AgentsPage, ChatView, Board, and TaskView.
 * Active only on narrow/mobile viewports; desktop always remains expanded and unlocked.
 */
export function MobileHeaderProvider({ resetKey, children }: { resetKey: string; children: ReactNode }) {
  const [compact, setCompact] = useState(false);
  const [viewport, setViewport] = useState<MobileViewportState>(DEFAULT_VIEWPORT);
  const compactRef = useRef(false);
  compactRef.current = compact;
  const lastScrollTopRef = useRef(0);
  const anchorScrollTopRef = useRef(0);
  const directionRef = useRef<"down" | "up" | null>(null);
  const lastToggleMsRef = useRef(0);
  const keyboardOpenRef = useRef(false);
  const wasCompactBeforeKeyboardRef = useRef(false);
  const lastClientHeightRef = useRef(0);

  useEffect(() => {
    setCompact(keyboardOpenRef.current);
    lastScrollTopRef.current = 0;
    anchorScrollTopRef.current = 0;
    directionRef.current = null;
    lastToggleMsRef.current = 0;
    lastClientHeightRef.current = 0;
  }, [resetKey]);

  // Collapse the outer app TabBar on mobile when compact mode is active so only a single header row remains.
  useEffect(() => {
    if (typeof document === "undefined") return;
    if (compact) {
      document.documentElement.dataset.mobileHeaderCompact = "true";
    } else {
      delete document.documentElement.dataset.mobileHeaderCompact;
    }
    return () => {
      delete document.documentElement.dataset.mobileHeaderCompact;
    };
  }, [compact]);

  // Track visualViewport height/offset for iOS Safari keyboard locking and auto-compact header transitions.
  useEffect(() => {
    if (typeof window === "undefined" || !window.visualViewport) return;
    const vv = window.visualViewport;
    let lastWidth = window.innerWidth;
    let baselineHeight = Math.max(window.innerHeight, vv.height);
    const sync = () => {
      if (window.innerWidth !== lastWidth) {
        lastWidth = window.innerWidth;
        baselineHeight = Math.max(window.innerHeight, vv.height);
      }
      const next = readMobileViewport({
        innerWidth: window.innerWidth,
        innerHeight: window.innerHeight,
        visualHeight: vv.height,
        visualOffsetTop: vv.offsetTop,
        scale: vv.scale,
        baselineHeight,
      });
      baselineHeight = next.baselineHeight;
      const wasOpen = keyboardOpenRef.current;
      keyboardOpenRef.current = next.keyboardOpen;

      setViewport((prev) =>
        prev.locked === next.locked &&
        prev.keyboardOpen === next.keyboardOpen &&
        prev.height === next.height &&
        prev.top === next.top
          ? prev
          : next,
      );

      if (window.innerWidth >= 768) {
        wasCompactBeforeKeyboardRef.current = false;
        if (compactRef.current) setCompact(false);
        return;
      }
      if (next.keyboardOpen && !wasOpen) {
        wasCompactBeforeKeyboardRef.current = compactRef.current;
        if (!compactRef.current) {
          lastToggleMsRef.current = Date.now();
          setCompact(true);
        }
      } else if (!next.keyboardOpen && wasOpen) {
        const shouldRestore = !wasCompactBeforeKeyboardRef.current || lastScrollTopRef.current <= 16;
        wasCompactBeforeKeyboardRef.current = false;
        if (shouldRestore && compactRef.current) {
          lastToggleMsRef.current = Date.now();
          setCompact(false);
        }
      }
    };
    sync();
    vv.addEventListener("resize", sync);
    vv.addEventListener("scroll", sync);
    window.addEventListener("resize", sync);
    return () => {
      vv.removeEventListener("resize", sync);
      vv.removeEventListener("scroll", sync);
      window.removeEventListener("resize", sync);
    };
  }, []);

  const expand = useCallback(() => {
    lastToggleMsRef.current = Date.now();
    setCompact(false);
  }, []);

  const collapse = useCallback(() => {
    if (typeof window !== "undefined" && window.innerWidth >= 768) return;
    lastToggleMsRef.current = Date.now();
    setCompact(true);
  }, []);

  const resetScroll = useCallback(() => {
    lastScrollTopRef.current = 0;
    anchorScrollTopRef.current = 0;
    directionRef.current = null;
    lastClientHeightRef.current = 0;
  }, []);

  const reportScroll = useCallback((reported: number, opts?: { programmatic?: boolean; scrollHeight?: number; clientHeight?: number; upThreshold?: number }) => {
    if (typeof window !== "undefined" && window.innerWidth >= 768) {
      if (compactRef.current) setCompact(false);
      return;
    }
    // iOS scrolls past both ends and springs back. At the bottom that looked like a swipe up, and the header came back over the last lines.
    const scrollTop = opts?.scrollHeight != null && opts.clientHeight != null
      ? Math.max(0, Math.min(reported, opts.scrollHeight - opts.clientHeight))
      : reported;
    // Height changes from collapsing the header would otherwise look like a scroll and eat the next swipe.
    // A real swipe that happens together with that resize is still applied.
    if (opts?.clientHeight != null) {
      if (lastClientHeightRef.current > 0 && opts.clientHeight !== lastClientHeightRef.current) {
        const heightDelta = Math.abs(opts.clientHeight - lastClientHeightRef.current);
        const scrollDelta = Math.abs(scrollTop - lastScrollTopRef.current);
        lastClientHeightRef.current = opts.clientHeight;
        if (scrollDelta <= heightDelta + 8) {
          lastScrollTopRef.current = scrollTop;
          anchorScrollTopRef.current = scrollTop;
          return;
        }
      } else {
        lastClientHeightRef.current = opts.clientHeight;
      }
    }
    const nowMs = Date.now();
    const res = nextMobileHeaderState({
      scrollTop,
      lastScrollTop: lastScrollTopRef.current,
      anchorScrollTop: anchorScrollTopRef.current,
      direction: directionRef.current,
      collapsed: compactRef.current,
      programmatic: !!opts?.programmatic,
      keyboardOpen: keyboardOpenRef.current,
      nowMs,
      lastToggleMs: lastToggleMsRef.current,
      scrollHeight: opts?.scrollHeight,
      clientHeight: opts?.clientHeight,
      upThreshold: opts?.upThreshold,
    });
    if (res.toggled) {
      lastToggleMsRef.current = nowMs;
      setCompact(res.collapsed);
    }
    lastScrollTopRef.current = scrollTop;
    anchorScrollTopRef.current = res.anchorScrollTop;
    directionRef.current = res.direction;
  }, []);

  const value = useMemo(
    () => ({ compact, keyboardOpen: viewport.keyboardOpen, viewport, expand, collapse, reportScroll, resetScroll }),
    [compact, viewport, expand, collapse, reportScroll, resetScroll],
  );

  return <MobileHeaderContext.Provider value={value}>{children}</MobileHeaderContext.Provider>;
}

export function useMobileHeader() {
  return useContext(MobileHeaderContext);
}
