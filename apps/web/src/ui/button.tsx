import type { ComponentProps } from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "cn";
import { Slot } from "radix-ui";

/* shadcn/ui's button, in the tokens of DESIGN.md. */
const buttonVariants = cva(
  "inline-flex shrink-0 items-center justify-center gap-2 rounded-lg text-sm font-medium whitespace-nowrap transition-colors duration-(--nt-dur-fast) outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-canvas disabled:pointer-events-none disabled:opacity-40 [&_svg]:pointer-events-none [&_svg]:shrink-0",
  {
    variants: {
      variant: {
        primary: "bg-accent text-white hover:bg-accent-hover",
        plain: "bg-fill text-ink hover:bg-fill-hover",
        ghost: "text-link hover:bg-fill",
        danger: "text-bad hover:bg-fill",
      },
      size: { default: "h-9 px-4", sm: "h-8 px-3" },
    },
    defaultVariants: { variant: "primary", size: "default" },
  },
);

export function Button({
  className,
  variant,
  size,
  asChild = false,
  ...props
}: ComponentProps<"button"> & VariantProps<typeof buttonVariants> & { /** Draws its only child (a link) as the button. */ asChild?: boolean }) {
  const Comp = asChild ? Slot.Root : "button";
  return <Comp {...(asChild ? {} : { type: "button" })} className={cn(buttonVariants({ variant, size }), className)} {...props} />;
}
