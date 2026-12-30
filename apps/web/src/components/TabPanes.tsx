import { memo, useEffect, useLayoutEffect, useRef, type ComponentType } from "react";
import { parsePath, useLocation, type Location } from "react-router-dom";
import { getTabs, keepPanes, sameTabPath, useTabs } from "../lib/tabs";
import { goToPlace, handedPlace, offerPlaces, placeOf, type Place } from "../lib/handoff";
import { PaneLocationContext, ShownContext } from "../lib/shown";
import { isTabPath } from "./TabBar";

const shownPane = (main: Element) => [...main.querySelectorAll("[data-tab-pane]")].find((el) => (el as HTMLElement).style.display !== "none");
const pathOf = (l: { pathname: string; search: string }) => l.pathname + l.search;

/**
 * The page of each tab, kept as it was left (its text, its place, what plays or runs in it) while another tab is
 * shown, so that going back to it is immediate. The latest ones only: each holds an editor and its connection.
 */
export function TabPanes({ routes }: { routes: ComponentType<{ location: Location }> }) {
  const { enabled, tabs, active } = useTabs();
  const location = useLocation();
  const tab = enabled && isTabPath(location.pathname) ? tabs.find((t) => t.id === active) : undefined;

  const kept = useRef<{ id: string; used: number }[]>([]);
  const places = useRef(new Map<string, Location>());
  const turn = useRef(0);
  if (tab) {
    if (kept.current.find((k) => k.id === tab.id)?.used !== turn.current) turn.current++;
    kept.current = keepPanes(kept.current, tab.id, turn.current, tabs);
    // The tab's own place: the address follows a moment later when a tab is chosen, and leads when a link is followed.
    const place = places.current.get(tab.id);
    if (sameTabPath(pathOf(location), tab.path)) places.current.set(tab.id, location);
    else if (!place || !sameTabPath(pathOf(place), tab.path))
      places.current.set(tab.id, { pathname: "/", search: "", hash: "", ...parsePath(tab.path), state: null, key: tab.id } as Location);
  }
  const shown = tab?.id ?? null;

  // The pages scroll in the same element: each tab finds its own height again.
  const start = useRef<HTMLSpanElement>(null);
  const tops = useRef(new Map<string | null, Place>());
  const scrolling = useRef(shown);
  useLayoutEffect(() => {
    const main = start.current?.closest("main");
    if (!main) return;
    let timer = 0;
    // The passage at the top, for the other half: once the scrolling rests.
    const rest = () => tops.current.set(scrolling.current, placeOf(main, shownPane(main)));
    const onScroll = () => {
      tops.current.set(scrolling.current, { top: main.scrollTop });
      clearTimeout(timer);
      timer = window.setTimeout(rest, 150);
    };
    main.addEventListener("scroll", onScroll, { passive: true });
    offerPlaces((path) => {
      const s = getTabs();
      const its = s.tabs.find((x) => x.id === s.active && sameTabPath(x.path, path)) ?? s.tabs.find((x) => sameTabPath(x.path, path));
      if (!its) return null;
      return its.id === scrolling.current ? placeOf(main, shownPane(main)) : (tops.current.get(its.id) ?? null);
    });
    return () => {
      clearTimeout(timer);
      main.removeEventListener("scroll", onScroll);
      offerPlaces(null);
    };
  }, []);
  // A page come from the other half, shown for the first time: at the passage it was left on.
  const path = tab?.path;
  useLayoutEffect(() => {
    const main = start.current?.closest("main");
    const place = path && handedPlace(path);
    if (main && place && !tops.current.has(shown)) return goToPlace(main, () => shownPane(main), place);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shown]);
  useLayoutEffect(() => {
    if (scrolling.current === shown) return;
    scrolling.current = shown;
    start.current?.closest("main")?.scrollTo({ top: tops.current.get(shown)?.top ?? 0, behavior: "instant" });
  }, [shown]);

  return (
    <>
      <span ref={start} hidden />
      {tab ? (
        kept.current.map(({ id }) => <Pane key={id} shown={id === shown} location={places.current.get(id)!} routes={routes} />)
      ) : (
        <Pane key="alone" shown location={location} routes={routes} />
      )}
    </>
  );
}

const Pane = memo(function Pane({ shown, location, routes: Routes }: { shown: boolean; location: Location; routes: ComponentType<{ location: Location }> }) {
  const paneRef = useRef<HTMLDivElement>(null);
  const innerScrolls = useRef(new Map<HTMLElement, { top: number; left: number }>());
  const wasShown = useRef(shown);

  // Track inner scrollable boxes (e.g. AgentsPage rail, chat, board lanes) so display:none -> contents preserves them.
  useEffect(() => {
    const el = paneRef.current;
    if (!el || !shown) return;
    const onScroll = (e: Event) => {
      const target = e.target;
      if (target instanceof HTMLElement) {
        innerScrolls.current.set(target, { top: target.scrollTop, left: target.scrollLeft });
      }
    };
    el.addEventListener("scroll", onScroll, { capture: true, passive: true });
    return () => el.removeEventListener("scroll", onScroll, true);
  }, [shown]);

  useLayoutEffect(() => {
    const justShown = shown && !wasShown.current;
    wasShown.current = shown;
    if (!justShown) return;
    for (const [node, pos] of innerScrolls.current) {
      if (!node.isConnected) {
        innerScrolls.current.delete(node);
        continue;
      }
      if (node.scrollTop === 0 && pos.top > 0) node.scrollTop = pos.top;
      if (node.scrollLeft === 0 && pos.left > 0) node.scrollLeft = pos.left;
    }
  }, [shown]);

  return (
    <ShownContext.Provider value={shown}>
      <PaneLocationContext.Provider value={location}>
        <div ref={paneRef} data-tab-pane style={{ display: shown ? "contents" : "none" }}>
          <Routes location={location} />
        </div>
      </PaneLocationContext.Provider>
    </ShownContext.Provider>
  );
});
