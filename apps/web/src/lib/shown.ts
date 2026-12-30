import { createContext, useCallback, useContext, useMemo, useRef } from "react";
import {
  createSearchParams,
  useLocation,
  useNavigate,
  type Location,
  type NavigateOptions,
  type URLSearchParamsInit,
} from "react-router-dom";

/** Whether what is drawn is on screen: false in the page of a tab kept behind the one shown (TabPanes.tsx). */
export const ShownContext = createContext(true);

/** Each tab pane's own location, so hidden panes keep reading their own query params when another tab is active. */
export const PaneLocationContext = createContext<Location | null>(null);

/** For what acts on the whole window (keyboard, palette, panels): only the page on screen does. */
export const useShown = () => useContext(ShownContext);

/** Returns this tab pane's location (falling back to the router's active location outside TabPanes). */
export function usePaneLocation(): Location {
  const pane = useContext(PaneLocationContext);
  const active = useLocation();
  return pane ?? active;
}

type SetPaneSearchParams = (
  nextInit: URLSearchParamsInit | ((prev: URLSearchParams) => URLSearchParamsInit),
  navigateOpts?: NavigateOptions,
) => void;

/**
 * Like `useSearchParams`, scoped to the owning tab pane: hidden panes keep their own search params instead of
 * reacting to the active tab's URL, and cannot mutate the browser URL while hidden.
 */
export function usePaneSearchParams(): readonly [URLSearchParams, SetPaneSearchParams] {
  const location = usePaneLocation();
  const shown = useShown();
  const navigate = useNavigate();
  const locRef = useRef(location);
  locRef.current = location;
  const shownRef = useRef(shown);
  shownRef.current = shown;

  const params = useMemo(() => new URLSearchParams(location.search), [location.search]);

  const setParams = useCallback<SetPaneSearchParams>(
    (nextInit, navigateOpts) => {
      if (!shownRef.current) return;
      const current = new URLSearchParams(locRef.current.search);
      const resolved = typeof nextInit === "function" ? nextInit(current) : nextInit;
      const next = createSearchParams(resolved);
      const search = next.toString();
      navigate({ pathname: locRef.current.pathname, search: search ? `?${search}` : "" }, navigateOpts);
    },
    [navigate],
  );

  return [params, setParams] as const;
}
