import { openAlone } from "./tabs";
import { IN_SPLIT } from "./split";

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

/** In the other half (split.ts), whose drops aren't told here. */
function overOtherHalf(e: DragEvent): boolean {
  if (IN_SPLIT) return true;
  const half = document.querySelector("[data-right-half]")?.getBoundingClientRect();
  return !!half && half.width > 0 && e.clientX >= half.left - 8 && e.clientX < half.right - 1 && e.clientY > 0 && e.clientY < half.bottom - 1;
}

type Away = (at: ScreenPoint | null) => void;

let away: Away | null = null;
let draggedOut = false;
let last: ScreenPoint | null = null;
/** When the drag was last told (its "drag" events come all along it, even out of the window). */
let lastDrag = 0;
/** Dropped somewhere in the page: taken there, it doesn't go away. */
let dropped = false;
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
  document.addEventListener(
    "drag",
    (e) => {
      seen(e);
      lastDrag = performance.now();
    },
    true,
  );
  // Drops in the page are seen before anyone takes them.
  document.addEventListener("drop", () => (dropped = true), true);
  document.addEventListener("mousemove", () => {
    // WebKit moves the mouse by itself while a drag goes on (when what's under it changes): not the drag's end.
    if (away && performance.now() - lastDrag < 300) return;
    if (away && draggedOut) go(null);
    away = null;
    tear = null;
  });
  document.addEventListener("dragleave", (e) => {
    seen(e);
    // Over the other half of the window, a drag leaves this one without leaving the window.
    if (!e.relatedTarget && !overOtherHalf(e)) draggedOut = true;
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
  dropped = false;
  last = null;
  lastDrag = performance.now();
}

/** The drag is over (its `dragend`): out of the window, and dropped nowhere, it goes away. */
export function dragEnded(e: DragEvent) {
  seen(e);
  // Not dropped in the page, and let go out of it. The drop effect isn't asked: WebKit may not tell "none" there.
  const out =
    !dropped &&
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
