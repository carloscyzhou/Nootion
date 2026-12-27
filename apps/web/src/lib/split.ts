import { useSyncExternalStore } from "react";

/**
 * Two halves side by side (wide screens): the window's own page on the left, and on the right the same app in a frame,
 * without a sidebar. A frame, so that each half has its own address, tabs, scrolling, panels and shortcuts.
 * They speak by messages: which half was used last (the sidebar's links open there), and what to open in the other.
 */
const FRAME = "nootion-right-half";
const KEY = "nootion-split-width";

/** Whether this is the right half. */
export const IN_SPLIT = (() => {
  try {
    return window.name === FRAME && window.parent !== window && window.parent.location.origin === location.origin;
  } catch {
    return false;
  }
})();
export const SPLIT_FRAME = FRAME;
// However narrow, it looks as the left half does, not as on a phone (the "md" variants, index.css).
if (IN_SPLIT) document.documentElement.dataset.half = "right";

type Message = { nootion: "split-took"; tab: string } | { nootion: "split-used" } | { nootion: "split-close" } | { nootion: "split-open"; path: string; tab: boolean };

/** `src`: the place the right half opened on ("/": its tabs of last time); null when there is no right half. */
interface SplitState {
  src: string | null;
  /** The half used last. */
  side: "left" | "right";
  /** The width of the right half, as a part of the window's. */
  width: number;
}

const MIN = 340;
/** Set while there is a right half, for a reload to bring it back. */
export const OPEN_KEY = "nootion-split-open";
let state: SplitState = { src: null, side: "left", width: 0 };
let frame: HTMLIFrameElement | null = null;
interface Handlers {
  /** Goes to a place, in a new tab or in the one shown. */
  open: (path: string, tab: boolean) => void;
  /** The other half took this tab. */
  took: (tab: string) => void;
  /** The right half is about to open on a page (told to the left one), or to go away. */
  opening: (path: string) => void;
  closing: () => void;
  /** It went away. */
  closed: () => void;
}
let handlers: Handlers | null = null;
const listeners = new Set<() => void>();

function set(change: Partial<SplitState>) {
  state = { ...state, ...change };
  // The things fixed at the right of the page (panels, buttons) stay in the left half.
  if (state.src !== null) document.documentElement.style.setProperty("--nt-split", `${(state.width * 100).toFixed(3)}vw`);
  else document.documentElement.style.removeProperty("--nt-split");
  listeners.forEach((l) => l());
}

export const useSplit = () =>
  useSyncExternalStore(
    (l) => (listeners.add(l), () => void listeners.delete(l)),
    () => state,
  );

const wide = () => window.matchMedia("(min-width: 768px)").matches;
/** Not on phones, where there is no room for two pages. */
export const canSplit = () => IN_SPLIT || wide();

export function setSplitWidth(px: number, keep = false) {
  const width = Math.min(Math.max(px, MIN), window.innerWidth - MIN) / window.innerWidth;
  set({ width });
  if (!keep) return;
  try {
    localStorage.setItem(KEY, String(width));
  } catch {
    // Private browsing: not remembered.
  }
}

/** Shows the right half on a page. */
export function openSplit(path: string) {
  handlers?.opening(path);
  let width = 0;
  try {
    width = Number(localStorage.getItem(KEY));
    sessionStorage.setItem(OPEN_KEY, "1");
  } catch {
    // Private browsing: half of the page.
  }
  // Half of what the sidebar leaves.
  const main = document.querySelector("main")?.getBoundingClientRect().width ?? window.innerWidth;
  set({ src: path, side: "right", width: width > 0.15 && width < 0.85 ? width : main / 2 / window.innerWidth });
}

export function closeSplit() {
  if (IN_SPLIT) return send({ nootion: "split-close" });
  try {
    sessionStorage.removeItem(OPEN_KEY);
  } catch {
    // Nothing was kept.
  }
  if (state.src === null) return;
  handlers?.closing();
  frame = null;
  set({ src: null, side: "left" });
  handlers?.closed();
}

/** Opens a place of the app in the other half, in a tab of its own there. */
export function openOther(path: string) {
  if (IN_SPLIT || state.src !== null) send({ nootion: "split-open", path, tab: true });
  else openSplit(path);
}

/** A tab dragged from the other half was put in this one: it leaves the other. */
export const tookTab = (tab: string) => send({ nootion: "split-took", tab });

/** A link of the sidebar: opened in the right half when it is the one in use. False: it opens here. */
export function openInUsed(path: string): boolean {
  if (state.src === null || state.side !== "right" || !frame || !wide()) return false;
  send({ nootion: "split-open", path, tab: false });
  return true;
}

function send(message: Message) {
  (IN_SPLIT ? window.parent : frame?.contentWindow)?.postMessage(message, location.origin);
}

/** The window of the other half, when there is one. */
export const otherHalf = (): Window | null => (IN_SPLIT ? window.parent : (frame?.contentWindow ?? null));

export const setSplitFrame = (el: HTMLIFrameElement | null) => void (frame = el);
export const usedLeft = () => state.src !== null && state.side !== "left" && set({ side: "left" });

/** Called by each half. */
export function listenToSplit(on: Handlers) {
  handlers = on;
  const onMessage = (e: MessageEvent) => {
    const from = IN_SPLIT ? window.parent : frame?.contentWindow;
    if (e.origin !== location.origin || !from || e.source !== from) return;
    const m = e.data as Partial<Message> & { path?: unknown; tab?: unknown };
    if (m?.nootion === "split-open" && typeof m.path === "string" && m.path.startsWith("/") && !m.path.startsWith("//")) on.open(m.path, m.tab === true);
    else if (m?.nootion === "split-took" && typeof m.tab === "string") on.took(m.tab);
    else if (!IN_SPLIT && m?.nootion === "split-used") set({ side: "right" });
    else if (!IN_SPLIT && m?.nootion === "split-close") closeSplit();
  };
  const used = () => send({ nootion: "split-used" });
  window.addEventListener("message", onMessage);
  if (IN_SPLIT) {
    window.addEventListener("pointerdown", used, true);
    window.addEventListener("focus", used);
  } else {
    // Reloaded: the right half comes back with its tabs.
    try {
      if (sessionStorage.getItem(OPEN_KEY) && state.src === null) {
        openSplit("/");
        set({ side: "left" });
      }
    } catch {
      // Private browsing: it isn't remembered.
    }
  }
  return () => {
    window.removeEventListener("message", onMessage);
    window.removeEventListener("pointerdown", used, true);
    window.removeEventListener("focus", used);
  };
}
