import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

export interface MobileScrollDecisionInput {
  scrollTop: number;
  lastScrollTop: number;
  collapsed: boolean;
  programmatic: boolean;
  keyboardOpen: boolean;
  nowMs: number;
  lastToggleMs: number;
  downThreshold?: number;
  upThreshold?: number;
  cooldownMs?: number;
}

/**
 * Pure state transition for mobile header auto-collapse on real scroll containers.
 * Ignores programmatic scrolls (auto-follow bottom, history anchor restore) and enforces
 * direction thresholds + cooldown to prevent jitter from new messages or minor touch drift.
 */
export function nextMobileHeaderState(input: MobileScrollDecisionInput): { collapsed: boolean; toggled: boolean } {
  if (input.keyboardOpen) {
    return { collapsed: true, toggled: !input.collapsed };
  }
  if (input.programmatic) {
    return { collapsed: input.collapsed, toggled: false };
  }
  const downThreshold = input.downThreshold ?? 28;
  const upThreshold = input.upThreshold ?? 24;
  const cooldownMs = input.cooldownMs ?? 180;
  if (input.scrollTop <= 16) {
    return { collapsed: false, toggled: input.collapsed };
  }
  if (input.nowMs - input.lastToggleMs < cooldownMs) {
    return { collapsed: input.collapsed, toggled: false };
  }
  const delta = input.scrollTop - input.lastScrollTop;
  if (!input.collapsed && delta >= downThreshold && input.scrollTop > 40) {
    return { collapsed: true, toggled: true };
  }
  if (input.collapsed && delta <= -upThreshold) {
    return { collapsed: false, toggled: true };
  }
  return { collapsed: input.collapsed, toggled: false };
}

interface MobileHeaderContextValue {
  compact: boolean;
  expand: () => void;
  collapse: () => void;
  reportScroll: (scrollTop: number, opts?: { programmatic?: boolean }) => void;
  resetScroll: () => void;
}

const NOOP_CTX: MobileHeaderContextValue = {
  compact: false,
  expand: () => {},
  collapse: () => {},
  reportScroll: () => {},
  resetScroll: () => {},
};

const MobileHeaderContext = createContext<MobileHeaderContextValue>(NOOP_CTX);

/**
 * Coordinates mobile auto-collapsing header across AgentsPage, ChatView, Board, and TaskView.
 * Active only on narrow/mobile viewports; desktop always remains expanded.
 */
export function MobileHeaderProvider({ resetKey, children }: { resetKey: string; children: ReactNode }) {
  const [compact, setCompact] = useState(false);
  const compactRef = useRef(false);
  compactRef.current = compact;
  const lastScrollTopRef = useRef(0);
  const lastToggleMsRef = useRef(0);
  const keyboardOpenRef = useRef(false);

  useEffect(() => {
    setCompact(false);
    lastScrollTopRef.current = 0;
    lastToggleMsRef.current = 0;
  }, [resetKey]);

  // Auto-compact when mobile virtual keyboard opens (visualViewport shrinks significantly).
  useEffect(() => {
    if (typeof window === "undefined" || !window.visualViewport) return;
    const vv = window.visualViewport;
    let baseline = window.innerHeight;
    const onResize = () => {
      if (window.innerWidth >= 768) {
        keyboardOpenRef.current = false;
        if (compactRef.current) setCompact(false);
        return;
      }
      baseline = Math.max(baseline, window.innerHeight);
      const shrink = baseline - vv.height;
      const open = shrink > 120;
      keyboardOpenRef.current = open;
      if (open && !compactRef.current) {
        lastToggleMsRef.current = Date.now();
        setCompact(true);
      }
    };
    vv.addEventListener("resize", onResize);
    return () => vv.removeEventListener("resize", onResize);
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
  }, []);

  const reportScroll = useCallback((scrollTop: number, opts?: { programmatic?: boolean }) => {
    if (typeof window !== "undefined" && window.innerWidth >= 768) {
      if (compactRef.current) setCompact(false);
      return;
    }
    const nowMs = Date.now();
    const res = nextMobileHeaderState({
      scrollTop,
      lastScrollTop: lastScrollTopRef.current,
      collapsed: compactRef.current,
      programmatic: !!opts?.programmatic,
      keyboardOpen: keyboardOpenRef.current,
      nowMs,
      lastToggleMs: lastToggleMsRef.current,
    });
    if (res.toggled) {
      lastToggleMsRef.current = nowMs;
      setCompact(res.collapsed);
    }
    lastScrollTopRef.current = scrollTop;
  }, []);

  const value = useMemo(
    () => ({ compact, expand, collapse, reportScroll, resetScroll }),
    [compact, expand, collapse, reportScroll, resetScroll],
  );

  return <MobileHeaderContext.Provider value={value}>{children}</MobileHeaderContext.Provider>;
}

export function useMobileHeader() {
  return useContext(MobileHeaderContext);
}
