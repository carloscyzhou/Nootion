import { openAlone } from "./tabs";

/**
 * Something dragged out of the window (a tab, a page of the sidebar), or a tab dragged down into the page, opens in a
 * window of its own where it was let go, as in browsers (the desktop app makes it a window of the app).
 *
 * The end of a drag isn't told the same way everywhere: its position is 0, 0 in WebKit, and WKWebView (the macOS
 * desktop app) may not tell it at all past the window's edge. So the drag is watched: where it was last seen on the
 * screen, whether it left the page, and the first mouse move after it (none come while a drag goes on).
 */
export interface ScreenPoint {
  x: number;
  y: number;
}

type Away = (at: ScreenPoint | null) => void;

let away: Away | null = null;
let draggedOut = false;
let last: ScreenPoint | null = null;
/** For a tab: dropped in the page below this line (a little under the tab bar), it goes too. */
let tear: { type: string; below: number } | null = null;

const seen = (e: DragEvent | MouseEvent) => {
  if (e.screenX || e.screenY) last = { x: e.screenX, y: e.screenY };
};
const tearing = (e: DragEvent) => !!tear && !!e.dataTransfer?.types.includes(tear.type) && e.clientY > tear.below;

function go(at: ScreenPoint | null) {
  const run = away;
  away = null;
  tear = null;
  // Once the drag is over.
  if (run) setTimeout(() => run(at ?? last));
}

if (typeof document !== "undefined") {
  document.addEventListener("drag", seen, true);
  document.addEventListener("mousemove", () => {
    if (away && draggedOut) go(null);
    away = null;
    tear = null;
  });
  document.addEventListener("dragleave", (e) => {
    seen(e);
    if (!e.relatedTarget) draggedOut = true;
  });
  document.addEventListener(
    "dragover",
    (e) => {
      seen(e);
      draggedOut = false;
      if (!tearing(e)) return;
      // Taken here before the editor or anything else under it can take it.
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer!.dropEffect = "move";
    },
    true,
  );
  document.addEventListener(
    "drop",
    (e) => {
      if (!tearing(e)) return;
      e.preventDefault();
      e.stopPropagation();
      seen(e);
      go(last);
    },
    true,
  );
}

/** A drag starts that may take something away into a window (`onAway`, given where it was let go on the screen). */
export function dragMayGoAway(onAway: Away, tab?: { type: string; below: number }) {
  away = onAway;
  tear = tab ?? null;
  draggedOut = false;
  last = null;
}

/** The drag is over (its `dragend`): out of the window, and dropped nowhere, it goes away. */
export function dragEnded(e: DragEvent) {
  seen(e);
  const out =
    e.dataTransfer?.dropEffect === "none" &&
    (draggedOut ||
      e.clientX < 0 ||
      e.clientY < 0 ||
      e.clientX > window.innerWidth ||
      e.clientY > window.innerHeight ||
      (e.screenX !== 0 &&
        (e.screenX < window.screenX ||
          e.screenY < window.screenY ||
          e.screenX > window.screenX + window.outerWidth ||
          e.screenY > window.screenY + window.outerHeight)));
  if (out) go(e.screenX || e.screenY ? { x: e.screenX, y: e.screenY } : null);
  else {
    away = null;
    tear = null;
  }
}

/**
 * A place of the app in a window of its own, with this window's size, put where the drag was let go (the pointer
 * over its top left part, where its tabs are). The desktop app's webview opens windows only on a click: it is asked.
 */
export function openWindow(path: string, at?: ScreenPoint | null) {
  openAlone(path);
  const left = at && Math.max(0, Math.round(at.x - 120));
  const top = at && Math.max(0, Math.round(at.y - 16));
  if ((window as { __NOOTION_DESKTOP__?: boolean }).__NOOTION_DESKTOP__) {
    const where = at ? `&x=${left}&y=${top}` : "";
    location.assign(`/__nootion/new-window?path=${encodeURIComponent(path)}${where}`);
    return;
  }
  // noopener: the new window starts with its own session storage, and so its own tabs.
  const features = at ? `noopener,left=${left},top=${top},width=${window.outerWidth},height=${window.outerHeight}` : "noopener";
  window.open(path, "_blank", features);
}
