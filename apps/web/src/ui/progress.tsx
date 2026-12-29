import type { ComponentProps } from "react";
import { cn } from "cn";
import { Progress as ProgressPrimitive } from "radix-ui";

/** shadcn/ui's progress bar: always 4 px tall, its value glides to the next. */
export function Progress({
  className,
  value,
  low,
  ...props
}: ComponentProps<typeof ProgressPrimitive.Root> & { value: number; /** Little is left. */ low?: boolean }) {
  return (
    <ProgressPrimitive.Root value={value} className={cn("block h-1 w-full overflow-hidden rounded-full bg-fill", className)} {...props}>
      <ProgressPrimitive.Indicator
        className={cn("block h-full rounded-full transition-[width] duration-(--nt-dur-slow) ease-(--nt-ease-out)", low ? "bg-bad" : "bg-accent")}
        style={{ width: `${value}%` }}
      />
    </ProgressPrimitive.Root>
  );
}
