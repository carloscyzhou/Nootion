import { useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import { useKept } from "../lib/kept";

const BATCH = 24;
const START = { shown: BATCH, top: 0 };

/** A list that scrolls in its own box: more rows come as one nears its end, and it is found again where it was left. */
export function LazyScroll({
  name,
  total,
  className,
  onScrollTop,
  children,
}: {
  name: string;
  total: number;
  className: string;
  onScrollTop?: (scrollTop: number) => void;
  children: (shown: number) => ReactNode;
}) {
  const [{ shown, top }, keep] = useKept(`list:${name}`, START);
  const box = useRef<HTMLDivElement>(null);
  const end = useRef<HTMLDivElement>(null);
  const at = useRef(top);
  useLayoutEffect(() => {
    if (box.current) box.current.scrollTop = at.current;
    return () => keep((now) => ({ ...now, top: at.current }));
  }, [keep]);
  useEffect(() => {
    if (!end.current || shown >= total) return;
    const io = new IntersectionObserver((seen) => seen.some((e) => e.isIntersecting) && keep((now) => ({ ...now, shown: shown + BATCH })), {
      root: box.current,
      rootMargin: "400px 0px",
    });
    io.observe(end.current);
    return () => io.disconnect();
  }, [shown, total, keep]);
  return (
    <div
      ref={box}
      onScroll={(e) => {
        at.current = e.currentTarget.scrollTop;
        onScrollTop?.(at.current);
      }}
      className={`ag-scroll overflow-y-auto overscroll-contain ${className}`}
      data-lazy={name}
    >
      {children(shown)}
      {shown < total && <div ref={end} className="h-px" aria-hidden />}
    </div>
  );
}
