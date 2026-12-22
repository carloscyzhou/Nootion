import { memo, useLayoutEffect, useRef, type ComponentType } from "react";
import { parsePath, useLocation, type Location } from "react-router-dom";
import { keepPanes, useTabs } from "../lib/tabs";
import { ShownContext } from "../lib/shown";
import { isTabPath } from "./TabBar";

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
    if (pathOf(location) === tab.path) places.current.set(tab.id, location);
    else if (!place || pathOf(place) !== tab.path)
      places.current.set(tab.id, { pathname: "/", search: "", hash: "", ...parsePath(tab.path), state: null, key: tab.id } as Location);
  }
  const shown = tab?.id ?? null;

  // The pages scroll in the same element: each tab finds its own height again.
  const start = useRef<HTMLSpanElement>(null);
  const tops = useRef(new Map<string | null, number>());
  const scrolling = useRef(shown);
  useLayoutEffect(() => {
    const main = start.current?.closest("main");
    if (!main) return;
    const onScroll = () => tops.current.set(scrolling.current, main.scrollTop);
    main.addEventListener("scroll", onScroll, { passive: true });
    return () => main.removeEventListener("scroll", onScroll);
  }, []);
  useLayoutEffect(() => {
    if (scrolling.current === shown) return;
    scrolling.current = shown;
    start.current?.closest("main")?.scrollTo({ top: tops.current.get(shown) ?? 0, behavior: "instant" });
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
  return (
    <ShownContext.Provider value={shown}>
      <div data-tab-pane style={{ display: shown ? "contents" : "none" }}>
        <Routes location={location} />
      </div>
    </ShownContext.Provider>
  );
});
