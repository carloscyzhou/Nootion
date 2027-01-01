import { useSyncExternalStore } from "react";
import { IN_SPLIT, OPEN_KEY } from "./split";

/**
 * Tabs of open pages, as in a web browser (optional, see "Account › Appearance"). Each tab holds a place in the app;
 * following a link changes the current tab, Ctrl+click or a middle click opens another one. Pinned tabs come first,
 * show only their icon and keep their page: a link followed from one opens in another tab.
 *
 * Remembered on this device, for each account; each window has its own.
 */
export interface Tab {
  id: string;
  /** Path and query of the place it shows ("/page/…"). */
  path: string;
  pinned: boolean;
}

export interface TabsState {
  enabled: boolean;
  tabs: Tab[];
  /** The tab shown. */
  active: string | null;
  /** Where the next tab opened from the active one goes, so that several land in order after it, as in browsers. */
  insertAt?: number;
}

export const EMPTY: TabsState = { enabled: false, tabs: [], active: null };

let counter = 0;
const newId = () => `${Date.now().toString(36)}${(counter++).toString(36)}${Math.random().toString(36).slice(2, 6)}`;

/** Pinned tabs first, the others after, each group in its order. */
function ordered(tabs: Tab[]): Tab[] {
  return [...tabs.filter((t) => t.pinned), ...tabs.filter((t) => !t.pinned)];
}

const pinnedCount = (tabs: Tab[]) => tabs.filter((t) => t.pinned).length;

/** The places of the app a tab can show (not the setup assistant, public links or the API). */
const TAB_PATH = /^\/(page\/[^/]+|workspace\/[^/]+|trash|pages|graph|reminders|tasks|agents(\/[^/]+)*|capture|account|sync|admin(\/(?!setup(\/|$))[^/]+)?)?\/?$/;
export const isTabPath = (pathname: string) => TAB_PATH.test(pathname);

/**
 * Normalizes a tab path so equivalent addresses (trailing slashes, reordered query params, or `/agents?task=chat`
 * vs `/agents`) are recognized as the same place for deduplication and tab matching.
 */
export function canonicalTabPath(path: string): string {
  const withoutHash = path.split("#")[0] ?? "";
  const qIndex = withoutHash.indexOf("?");
  const rawPath = qIndex >= 0 ? withoutHash.slice(0, qIndex) : withoutHash;
  const rawSearch = qIndex >= 0 ? withoutHash.slice(qIndex + 1) : "";
  const pathname = (rawPath || "/").replace(/(.)\/+$/, "$1");
  if (!rawSearch) return pathname;
  const params = new URLSearchParams(rawSearch);
  const isAgents = pathname === "/agents" || pathname.startsWith("/agents/");
  const entries: [string, string][] = [];
  for (const [k, v] of params.entries()) {
    if (!v) continue;
    if (isAgents && k === "task" && v === "chat" && !params.get("chat")) continue;
    entries.push([k, v]);
  }
  if (!entries.length) return pathname;
  entries.sort(([ak, av], [bk, bv]) => ak.localeCompare(bk) || av.localeCompare(bv));
  const sorted = new URLSearchParams(entries);
  return `${pathname}?${sorted.toString()}`;
}

export const sameTabPath = (a: string, b: string) => canonicalTabPath(a) === canonicalTabPath(b);

/**
 * The app went to `path`, from a link, the browser's back button or a tab chosen: the active tab follows, unless it is
 * pinned (another tab opens, or the one already showing that place). With no tab yet, the first one opens.
 */
export function follow(state: TabsState, path: string): TabsState {
  const active = state.tabs.find((t) => t.id === state.active);
  if (active && sameTabPath(active.path, path)) return state;
  if (!active) {
    const existing = state.tabs.find((t) => sameTabPath(t.path, path));
    if (existing) return { ...state, active: existing.id, insertAt: undefined };
    const tab = { id: newId(), path, pinned: false };
    return { ...state, tabs: [...state.tabs, tab], active: tab.id, insertAt: undefined };
  }
  if (active.pinned) {
    const existing = state.tabs.find((t) => sameTabPath(t.path, path));
    if (existing) return { ...state, active: existing.id, insertAt: undefined };
    const tab = { id: newId(), path, pinned: false };
    const tabs = [...state.tabs];
    tabs.splice(pinnedCount(tabs), 0, tab);
    return { ...state, tabs, active: tab.id, insertAt: undefined };
  }
  return { ...state, tabs: state.tabs.map((t) => (t === active ? { ...t, path } : t)), insertAt: undefined };
}

/** Shows a tab (the app then goes to its place). */
export function activate(state: TabsState, id: string): TabsState {
  if (!state.tabs.some((t) => t.id === id) || state.active === id) return state;
  return { ...state, active: id, insertAt: undefined };
}

/**
 * Opens `path` in a new tab after the active one (after those already opened from it), shown at once or in the
 * background. With no tab yet, the place on screen gets one first, so that it isn't lost.
 */
export function open(state: TabsState, path: string, opts: { background?: boolean; current?: string } = {}): TabsState {
  let s = state;
  if (!s.tabs.length && opts.current) s = follow(s, opts.current);
  const index = s.tabs.findIndex((t) => t.id === s.active);
  const at = Math.max(pinnedCount(s.tabs), s.insertAt ?? (index < 0 ? s.tabs.length : index + 1));
  const tab = { id: newId(), path, pinned: false };
  const tabs = [...s.tabs];
  tabs.splice(at, 0, tab);
  return opts.background ? { ...s, tabs, insertAt: at + 1 } : { ...s, tabs, active: tab.id, insertAt: undefined };
}

/** Closes tabs; when the active one goes, the next one on its right (or else its left) is shown. */
export function close(state: TabsState, ids: string[]): TabsState {
  const gone = new Set(ids);
  const tabs = state.tabs.filter((t) => !gone.has(t.id));
  if (tabs.length === state.tabs.length) return state;
  let active = state.active;
  if (active && gone.has(active)) {
    const index = state.tabs.findIndex((t) => t.id === active);
    const next = state.tabs.slice(index + 1).find((t) => !gone.has(t.id)) ?? [...state.tabs.slice(0, index)].reverse().find((t) => !gone.has(t.id));
    active = next?.id ?? null;
  }
  // The last one closed: a fresh tab on the home page, so that the bar never stands empty.
  if (!tabs.length) {
    const tab = { id: newId(), path: "/", pinned: false };
    return { ...state, tabs: [tab], active: tab.id, insertAt: undefined };
  }
  return { ...state, tabs, active, insertAt: undefined };
}

/** The tabs closed by "Close other tabs": all the others but the pinned ones. */
export const othersOf = (state: TabsState, id: string) => state.tabs.filter((t) => t.id !== id && !t.pinned).map((t) => t.id);

/** The tabs closed by "Close tabs to the right" (not pinned ones). */
export function rightOf(state: TabsState, id: string) {
  const index = state.tabs.findIndex((t) => t.id === id);
  return state.tabs
    .slice(index + 1)
    .filter((t) => !t.pinned)
    .map((t) => t.id);
}

/** Pins a tab (it goes at the end of the pinned ones) or unpins it (it goes first after them). */
export function togglePin(state: TabsState, id: string): TabsState {
  const tab = state.tabs.find((t) => t.id === id);
  if (!tab) return state;
  const rest = state.tabs.filter((t) => t !== tab);
  const moved = { ...tab, pinned: !tab.pinned };
  const tabs = [...rest];
  tabs.splice(pinnedCount(rest), 0, moved);
  return { ...state, tabs, insertAt: undefined };
}

/**
 * Moves a tab before or after another one. Dropped among the pinned tabs it is pinned, among the others it is not:
 * as in browsers, the pinned ones stay together on the left.
 */
export function move(state: TabsState, id: string, target: string | null, after: boolean): TabsState {
  if (id === target) return state;
  const tab = state.tabs.find((t) => t.id === id);
  if (!tab) return state;
  const rest = state.tabs.filter((t) => t !== tab);
  const goal = target ? rest.find((t) => t.id === target) : undefined;
  const pinned = goal ? goal.pinned : false;
  const tabs = [...rest];
  const index = goal ? rest.indexOf(goal) + (after ? 1 : 0) : rest.length;
  tabs.splice(index, 0, { ...tab, pinned });
  return { ...state, tabs: ordered(tabs), insertAt: undefined };
}

/** Opens `path` in a new tab put next to another one (a page dragged from the sidebar onto the tabs). */
export function insertNear(state: TabsState, path: string, target: string | null, after: boolean, current?: string): TabsState {
  const opened = open({ ...state, insertAt: undefined }, path, { current });
  const id = opened.active!;
  return { ...move(opened, id, target, after), active: id };
}

/** Pages kept open behind the one shown, at most (TabPanes.tsx). */
const MAX_KEPT = 8;

/**
 * The tabs whose page is kept once `id` is shown (at `turn`): those already kept, in the order they were opened (moving
 * a page in the document would reload its frames), without the closed ones nor, past the limit, the longest unseen.
 */
export function keepPanes(kept: { id: string; used: number }[], id: string, turn: number, tabs: Tab[]) {
  const all = kept.some((k) => k.id === id) ? kept.map((k) => (k.id === id ? { id, used: turn } : k)) : [...kept, { id, used: turn }];
  const open = all.filter((k) => tabs.some((t) => t.id === k.id));
  const oldest = [...open].sort((a, b) => b.used - a.used)[MAX_KEPT - 1]?.used ?? -1;
  return open.filter((k) => k.used >= oldest);
}

/**
 * The app opened at `path`: at the home page it comes back to the tab shown last time; a link opened from elsewhere
 * gets its tab, or a new one, without replacing the page of the tab shown last time.
 */
export function arrive(state: TabsState, path: string): TabsState {
  const current = state.tabs.find((t) => t.id === state.active);
  if (current && canonicalTabPath(path) === "/") return state;
  if (!current || sameTabPath(current.path, path)) return follow(state, path);
  const existing = state.tabs.find((t) => sameTabPath(t.path, path));
  return existing ? activate(state, existing.id) : open(state, path);
}

/** The tabs of the right half come back at the end of the bar when it is put away; not the places already there. */
export function bringBack(state: TabsState, tabs: Tab[]): TabsState {
  const added = tabs.filter(
    (t, i) =>
      canonicalTabPath(t.path) !== "/" &&
      !state.tabs.some((x) => sameTabPath(x.path, t.path)) &&
      tabs.findIndex((x) => sameTabPath(x.path, t.path)) === i,
  );
  if (!added.length) return state;
  return { ...state, tabs: [...state.tabs, ...added.map((t) => ({ id: newId(), path: t.path, pinned: false }))], insertAt: undefined };
}

/**
 * The tab shown leaves for the other half: the one seen before it is shown (`seen`, the last one last), or else the one
 * on its left. A pinned tab stays.
 */
export function leave(state: TabsState, seen: string[]): TabsState {
  const index = state.tabs.findIndex((t) => t.id === state.active);
  if (index < 0) return state;
  const others = state.tabs.filter((_, i) => i !== index);
  const last = [...seen].reverse().find((id) => others.some((t) => t.id === id)) ?? (state.tabs[index - 1] ?? state.tabs[index + 1])?.id;
  const shown = last ? activate(state, last) : state;
  return state.tabs[index]!.pinned ? shown : close(shown, [state.tabs[index]!.id]);
}

/* The store, shared by the tab bar, the account page and the menus. */

// A new key: tabs are on for everyone by default, whatever the old default (off) wrote.
const ENABLED_KEY = "nootion-tabs-on:";
// Each half of the window has its own.
const RIGHT_KEY = "nootion-tabs-right:";
const TABS_KEY = IN_SPLIT ? RIGHT_KEY : "nootion-tabs:";
/** The tabs shown before, the last one last. */
let seen: string[] = [];
let user: string | null = null;
let state: TabsState = EMPTY;
const listeners = new Set<() => void>();

/** Set by `openAlone` just before a window opens: that window starts with its own place as its only tab. */
const ALONE_KEY = "nootion-tabs-alone";
/**
 * This window was opened on a page (a tab or a page taken out, a link): it starts with that page alone, and its tabs are
 * not what the next start of the app restores. Only a window started at the home page takes the tabs of the last visit.
 */
const SOLO_KEY = "nootion-tabs-solo";

/** Before a new window of the app opens on `path`: it shows that tab alone, the others stay in this window. */
export function openAlone(path: string) {
  try {
    localStorage.setItem(ALONE_KEY, JSON.stringify({ path, at: Date.now() }));
  } catch {
    // Private browsing: the new window gets the tabs of the last start.
  }
}

function soloStart() {
  try {
    if (sessionStorage.getItem(SOLO_KEY)) return true;
    const asked = JSON.parse(localStorage.getItem(ALONE_KEY) ?? "null") as { path?: string; at?: number } | null;
    const taken = !!asked && Date.now() - (asked.at ?? 0) <= 15_000 && asked.path === location.pathname + location.search;
    if (taken) localStorage.removeItem(ALONE_KEY);
    else if (location.pathname === "/") return false;
    sessionStorage.setItem(SOLO_KEY, "1");
    return true;
  } catch {
    return false;
  }
}

/** The tabs the right half had, which it doesn't keep. */
function takeRight(userId: string): Tab[] {
  try {
    const saved = JSON.parse(sessionStorage.getItem(RIGHT_KEY + userId) ?? localStorage.getItem(RIGHT_KEY + userId) ?? "null") as { tabs?: Tab[] } | null;
    sessionStorage.removeItem(RIGHT_KEY + userId);
    if (!sessionStorage.getItem(SOLO_KEY)) localStorage.removeItem(RIGHT_KEY + userId);
    return Array.isArray(saved?.tabs) ? saved.tabs.filter((t) => typeof t?.path === "string") : [];
  } catch {
    return [];
  }
}

function read(userId: string): TabsState {
  try {
    const enabled = IN_SPLIT || localStorage.getItem(ENABLED_KEY + userId) !== "0";
    // Each window has its own tabs (kept across a reload).
    const own = sessionStorage.getItem(TABS_KEY + userId);
    const saved = JSON.parse(own ?? (!IN_SPLIT && soloStart() ? "null" : localStorage.getItem(TABS_KEY + userId)) ?? "null") as Partial<TabsState> | null;
    const tabs = Array.isArray(saved?.tabs)
      ? saved.tabs
          .filter((t): t is Tab => !!t && typeof t.id === "string" && typeof t.path === "string")
          .map((t) => ({ id: t.id, path: t.path, pinned: !!t.pinned }))
      : [];
    const active = tabs.some((t) => t.id === saved?.active) ? saved!.active! : null;
    const read = { enabled, tabs: ordered(tabs), active };
    // The app was closed with a right half: its tabs come back here.
    return IN_SPLIT || own || sessionStorage.getItem(OPEN_KEY) || sessionStorage.getItem(SOLO_KEY) ? read : bringBack(read, takeRight(userId));
  } catch {
    return { ...EMPTY, enabled: true };
  }
}

function save() {
  if (!user) return;
  try {
    if (!IN_SPLIT) localStorage.setItem(ENABLED_KEY + user, state.enabled ? "1" : "0");
    const saved = JSON.stringify({ tabs: state.tabs, active: state.active });
    sessionStorage.setItem(TABS_KEY + user, saved);
    if (sessionStorage.getItem(SOLO_KEY)) return;
    if (state.tabs.length) localStorage.setItem(TABS_KEY + user, saved);
    else localStorage.removeItem(TABS_KEY + user);
  } catch {
    // Private browsing: kept for this visit only.
  }
}

/**
 * The signed-in account, whose tabs are shown. Called while the app shell is drawn, before what shows the tabs:
 * they read the new state as they are drawn, so nothing needs telling. `path` is where the app opened, if a tab can
 * show it.
 */
export function setTabsUser(userId: string | null, path: string | null) {
  if (userId === user) return;
  user = userId;
  state = userId ? read(userId) : EMPTY;
  if (!userId || path === null || !state.enabled) return;
  state = arrive(state, path);
  save();
}

export function updateTabs(change: (s: TabsState) => TabsState) {
  const next = change(state);
  if (next === state) return;
  if (state.active && next.active !== state.active) seen = [...seen.filter((id) => id !== state.active), state.active].slice(-50);
  state = next;
  save();
  listeners.forEach((l) => l());
}

export const getTabs = () => state;
/** Opens a place of the app in a background tab, keeping the current page on screen. */
export function openInTab(path: string) {
  updateTabs((s) => open(s, path, { background: true, current: location.pathname + location.search }));
}
/** The tab shown goes to the other half. */
export const leaveTab = () => updateTabs((s) => leave(s, seen));
/** The places of the tabs the right half has. */
export function rightPaths(): string[] {
  try {
    const saved = JSON.parse(sessionStorage.getItem(RIGHT_KEY + user) ?? "null") as { tabs?: Tab[] } | null;
    return (saved?.tabs ?? []).map((t) => t.path);
  } catch {
    return [];
  }
}
/** The right half is put away. */
export const rightClosed = () => {
  if (user) updateTabs((s) => bringBack(s, takeRight(user!)));
};

/** Shows or hides the tab bar; its tabs are kept for when it comes back. */
export function setTabsEnabled(enabled: boolean) {
  updateTabs((s) => (s.enabled === enabled ? s : { ...s, enabled }));
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  // Another window of the app (same account) changed them.
  const onStorage = (e: StorageEvent) => {
    // Only the switch follows: each window keeps its own tabs.
    if (!user || IN_SPLIT || e.key !== ENABLED_KEY + user) return;
    state = { ...state, enabled: e.newValue !== "0" };
    listener();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", onStorage);
  };
}

export function useTabs(): TabsState {
  return useSyncExternalStore(subscribe, getTabs);
}
