interface DesktopWindow {
  __NOOTION_DESKTOP__?: boolean;
  /** Set by desktop apps that open an address given to OPEN_URL (older ones only follow windows opened by a click). */
  __NOOTION_OPENS_URLS__?: boolean;
}
const desktop = () => window as DesktopWindow;
/** The desktop app takes this navigation for itself: the page stays, the address opens in the default browser. */
const OPEN_URL = "/__nootion/open-url";

/** Opens another site: in a new tab, or in the default browser from the desktop app. */
export function openExternal(url: string) {
  if (desktop().__NOOTION_OPENS_URLS__) location.assign(`${OPEN_URL}?url=${encodeURIComponent(url)}`);
  else window.open(url, "_blank", "noopener,noreferrer");
}

/** The address a link leads to when it is another site's (or an email), null for the app's own pages. */
export function externalAddress(href: string, origin: string): string | null {
  try {
    const url = new URL(href, origin);
    return /^(https?|mailto):$/.test(url.protocol) && url.origin !== origin ? url.href : null;
  } catch {
    return null;
  }
}

/**
 * Calls `follow` for the links clicked that nothing in the page took. Listened to on the app's root too: a cell keeps
 * its clicks from going further (React's own listener is there, and answers first).
 */
export function onLinkClick(follow: (link: HTMLAnchorElement, e: MouseEvent) => void): () => void {
  const onClick = (e: Event) => {
    // Taken by the page already, or a click that places the cursor in a text being edited.
    if (e.defaultPrevented || !(e instanceof MouseEvent) || e.button !== 0) return;
    const link = (e.target as Element | null)?.closest?.<HTMLAnchorElement>("a[href]");
    if (link && !link.isContentEditable) follow(link, e);
  };
  const places = [document.getElementById("root"), document].filter((x) => x !== null);
  for (const place of places) place.addEventListener("click", onClick);
  return () => {
    for (const place of places) place.removeEventListener("click", onClick);
  };
}

/** In the desktop app, links to other sites open in the default browser, wherever they are in the page. */
export function installExternalLinks() {
  if (!desktop().__NOOTION_DESKTOP__) return;
  onLinkClick((link, e) => {
    const url = externalAddress(link.href, location.origin);
    if (!url) return;
    e.preventDefault();
    openExternal(url);
  });
}
