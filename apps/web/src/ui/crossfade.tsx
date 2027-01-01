import type { ReactNode } from "react";
import { AnimatePresence, domAnimation, LazyMotion } from "motion/react";
import * as m from "motion/react-m";
import { DURATION, EASE_OUT } from "./motion";

/** Loading, error, content: one melts into the other in the same place, without a blank moment in between. Fills its parent. */
export function Crossfade({ state, children, surface = "canvas" }: { state: string; children: ReactNode; surface?: "canvas" | "card" }) {
  return (
    <LazyMotion features={domAnimation} strict>
      <div className={`grid h-full grid-cols-1 grid-rows-1 overflow-hidden ${surface === "card" ? "bg-card" : "bg-canvas"}`}>
        <AnimatePresence initial={false}>
          <m.div
            key={state}
            className="h-full min-h-0 min-w-0 [grid-area:1/1]"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0, pointerEvents: "none" }}
            transition={{ duration: DURATION.slow, ease: EASE_OUT }}
          >
            {children}
          </m.div>
        </AnimatePresence>
      </div>
    </LazyMotion>
  );
}
