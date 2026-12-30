import type { ReactNode } from "react";
import { cn } from "cn";

/**
 * Swaps between an idle label and a transient confirmation label (e.g. "Copy" -> "Copied")
 * inside one CSS grid cell so the button's width and height never shift on click.
 */
export function SwapLabel({
  swapped,
  idle,
  done,
  className,
}: {
  swapped: boolean;
  idle: ReactNode;
  done: ReactNode;
  className?: string;
}) {
  return (
    <span className={cn("inline-grid items-center justify-items-center whitespace-nowrap", className)}>
      <span aria-hidden={swapped} className={cn("col-start-1 row-start-1 inline-flex items-center justify-center gap-1.5", swapped && "invisible")}>
        {idle}
      </span>
      <span aria-hidden={!swapped} className={cn("col-start-1 row-start-1 inline-flex items-center justify-center gap-1.5", !swapped && "invisible")}>
        {done}
      </span>
    </span>
  );
}
