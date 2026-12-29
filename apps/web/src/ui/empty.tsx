import type { ComponentType, ReactNode } from "react";

/** Nothing to show, or something went wrong: an icon, a line, what it means and what can be done. */
export function Empty({ icon: Icon, title, text, action }: { icon: ComponentType<{ className?: string }>; title: string; text?: string; action?: ReactNode }) {
  return (
    <div className="flex h-full min-h-60 flex-col items-center justify-center px-6 text-center" data-empty>
      <Icon className="size-8 text-dim" aria-hidden />
      <p className="mt-4 text-base font-semibold text-ink">{title}</p>
      {text && <p className="mt-1 line-clamp-2 max-w-md text-sm text-pretty text-dim">{text}</p>}
      {action && <div className="mt-6">{action}</div>}
    </div>
  );
}
