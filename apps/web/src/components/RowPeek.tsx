import { createContext, lazy, Suspense, useCallback, useContext } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";

const PeekPanel = lazy(() => import("./RowPeekPanel").then((m) => ({ default: m.PeekPanel })));

/** The address parameter that holds the row shown beside the page: "?peek=<row id>". */
const PARAM = "peek";

/** Set where rows may open beside the page (the signed-in app); elsewhere (public pages) they open as pages. */
const PeekContext = createContext(false);
export const PeekProvider = PeekContext.Provider;

/** A plain click: one that a modifier or another button doesn't turn into "open in a new tab or window". */
export function plainClick(e: { button: number; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean }) {
  return e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey;
}

/**
 * Opens a database row: beside the page, in a side panel, when the row is a page of the app ("/page/<id>"),
 * otherwise by going to it.
 */
export function useOpenRow() {
  const enabled = useContext(PeekContext);
  const navigate = useNavigate();
  const [, setSearch] = useSearchParams();
  return useCallback(
    (href: string) => {
      const id = enabled ? /^\/page\/([^/?#]+)$/.exec(href)?.[1] : undefined;
      if (!id) return navigate(href);
      setSearch((p) => {
        const next = new URLSearchParams(p);
        next.set(PARAM, id);
        return next;
      });
    },
    [enabled, navigate, setSearch],
  );
}

/** The row named in the address, in a panel on the right, over the page. */
export function RowPeek() {
  const [search, setSearch] = useSearchParams();
  const id = search.get(PARAM);
  // Keyed by the row: another row opened while one is shown slides in afresh.
  return id ? (
    <Suspense fallback={null}>
      <PeekPanel
        key={id}
        id={id}
        onClose={() =>
          // Only if it is still the one shown: another row may have been opened while this one slid out.
          setSearch(
            (p) => {
              if (p.get(PARAM) !== id) return p;
              const next = new URLSearchParams(p);
              next.delete(PARAM);
              return next;
            },
            { replace: true },
          )
        }
      />
    </Suspense>
  ) : null;
}
