import { useEffect, useRef, useState, type MouseEvent, type PointerEvent, type ReactNode } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { t } from "@nootion/shared";
import { isAgentsRoute } from "../agents/pane";
import { closeSplit, IN_SPLIT, listenToSplit, openSplit, openInUsed, setSplitFrame, setSplitWidth, SPLIT_FRAME, usedLeft, useSplit } from "../lib/split";
import { close, getTabs, leaveTab, open, rightClosed, rightPaths, updateTabs } from "../lib/tabs";
import { prepareLeaving, takeOver } from "../lib/handoff";
import { isTabPath } from "./TabBar";

/** Closes tabs; the right half goes away with its last one. True when there is still a page to show. */
export function closeTab(...ids: string[]): boolean {
  const last = IN_SPLIT && getTabs().tabs.every((x) => ids.includes(x.id));
  updateTabs((s) => close(s, ids));
  if (last) closeSplit();
  return !last;
}

/** The button of the tab bar: the page shown goes to the right half, the tab seen before shows here. */
export function splitOff(path: string) {
  // What it has of the page is handed over before it closes here.
  openSplit(path);
  leaveTab();
}

/** Opens what the other half asks for. */
export function useSplitMessages() {
  const navigate = useNavigate();
  useEffect(
    () =>
      listenToSplit({
        open: (path, tab) => {
          if (tab) takeOver([path]);
          if (tab && getTabs().enabled) updateTabs((s) => open(s, path, { current: location.pathname + location.search }));
          navigate(path);
        },
        took: (id) => {
          if (closeTab(id)) navigate(getTabs().tabs.find((x) => x.id === getTabs().active)?.path ?? "/");
        },
        opening: prepareLeaving,
        closing: () => takeOver(rightPaths()),
        closed: rightClosed,
      }),
    [navigate],
  );
}

/** A plain click on a link of the sidebar, while the right half is the one in use: it opens there. */
export function onSidebarClick(e: MouseEvent) {
  if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
  const a = (e.target as Element).closest<HTMLAnchorElement>("a[href]");
  if (!a || a.origin !== location.origin || !isTabPath(a.pathname)) return;
  if (!openInUsed(a.pathname + a.search)) return;
  e.preventDefault();
  e.stopPropagation();
}

/** A thin line over the half in use, where the sidebar's links open. */
export function UsedLine({ side }: { side: "left" | "right" }) {
  const split = useSplit();
  if (split.src === null) return null;
  return <div className={`hidden h-0.5 shrink-0 md:block print:hidden ${split.side === side ? "bg-accent" : "bg-transparent"}`} data-split-used={split.side === side ? side : undefined} aria-hidden />;
}

/** The right half: the app again, in a frame, after an edge that is dragged to share the width. */
export function RightHalf() {
  const { src, width } = useSplit();
  const [dragging, setDragging] = useState(false);
  if (src === null) return null;
  const moved = (e: PointerEvent, keep: boolean) => setSplitWidth(window.innerWidth - e.clientX, keep);
  const key = (by: number) => setSplitWidth(width * window.innerWidth + by, true);
  return (
    <div className="relative hidden w-(--nt-split) shrink-0 flex-col border-l border-line md:flex print:hidden" data-right-half>
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label={t("split.resize")}
        title={t("split.resize")}
        tabIndex={0}
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          e.preventDefault();
          e.currentTarget.setPointerCapture(e.pointerId);
          setDragging(true);
        }}
        onPointerMove={(e) => dragging && moved(e, false)}
        onPointerUp={(e) => {
          if (dragging) moved(e, true);
          setDragging(false);
        }}
        onPointerCancel={() => setDragging(false)}
        onKeyDown={(e) => {
          if (e.key === "ArrowLeft") key(32);
          else if (e.key === "ArrowRight") key(-32);
          else return;
          e.preventDefault();
        }}
        className={`absolute inset-y-0 -left-1.5 z-20 w-3 cursor-col-resize outline-none focus-visible:bg-accent/40 ${dragging ? "bg-accent/40" : "hover:bg-fill-hover"}`}
        data-split-edge
      />
      <UsedLine side="right" />
      <Frame src={src} still={dragging} />
    </div>
  );
}

function Frame({ src, still }: { src: string; still: boolean }) {
  // The place it opened on: it goes its own way afterwards.
  const [first] = useState(src);
  const ref = useRef<HTMLIFrameElement>(null);
  useEffect(() => {
    setSplitFrame(ref.current);
    return () => setSplitFrame(null);
  }, []);
  return <iframe ref={ref} name={SPLIT_FRAME} src={first} title={t("split.right")} allow="clipboard-read; clipboard-write; microphone; fullscreen" className={`min-h-0 w-full flex-1 ${still ? "pointer-events-none" : ""}`} />;
}

/** The app in the right half: the tabs and the page, without the sidebar. */
export function HalfLayout({ top, children }: { top: ReactNode; children: ReactNode }) {
  const onAgents = isAgentsRoute(useLocation().pathname);
  const mainRef = useRef<HTMLElement>(null);
  useEffect(() => {
    if (onAgents && mainRef.current) mainRef.current.scrollTop = 0;
  }, [onAgents]);
  return (
    <div className="flex h-full flex-col overflow-hidden md:mr-(--nt-page-panel) print:m-0 print:block print:h-auto print:overflow-visible" data-split-inside={IN_SPLIT}>
      {top}
      <main ref={mainRef} className={`min-h-0 min-w-0 flex-1 print:overflow-visible ${onAgents ? "overflow-hidden" : "overflow-y-auto"}`}>
        {children}
      </main>
    </div>
  );
}

export const onLeftUsed = () => void usedLeft();
