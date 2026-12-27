import type { ReactNode } from "react";
import { X } from "lucide-react";
import { t } from "@nootion/shared";

/** The two halves of a wide dialog (`<Modal flush>`): what one chooses from on the left, what it is about on the right. */
export function Side({ title, children }: { title: string; children: ReactNode }) {
  return (
    <aside className="flex shrink-0 flex-col gap-4 border-neutral-200 bg-neutral-50 p-4 max-md:border-b md:min-h-0 md:w-72 *:min-w-0 md:border-r dark:border-neutral-800 dark:bg-neutral-950/40">
      <h2 className="px-1 text-base font-semibold max-md:pr-10">{title}</h2>
      {children}
    </aside>
  );
}

export function Pane({ onClose, children }: { onClose: () => void; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-1 flex-col md:min-h-0">
      {children}
      <button
        type="button"
        onClick={onClose}
        aria-label={t("common.close")}
        className="absolute top-3 right-3 rounded-md p-1.5 text-neutral-400 outline-none hover:bg-neutral-100 hover:text-neutral-700 focus-visible:ring-2 focus-visible:ring-neutral-400/60 dark:hover:bg-neutral-800 dark:hover:text-neutral-200"
      >
        <X size={18} />
      </button>
    </div>
  );
}

export const PaneBody = ({ children }: { children: ReactNode }) => (
  <div className="flex-1 space-y-6 px-5 py-6 md:min-h-0 md:overflow-y-auto md:overscroll-contain md:px-8 md:pt-8">{children}</div>
);

export const PaneFoot = ({ children }: { children: ReactNode }) => (
  <div className="flex shrink-0 flex-wrap items-center gap-2 border-t border-neutral-200 bg-white px-5 py-3 max-md:sticky max-md:bottom-0 md:px-8 dark:border-neutral-800 dark:bg-neutral-900">
    {children}
  </div>
);

export const Section = ({ title, aside, children }: { title: string; aside?: ReactNode; children: ReactNode }) => (
  <section>
    <div className="mb-2 flex items-center justify-between gap-3">
      <h3 className="text-xs font-medium text-neutral-500">{title}</h3>
      {aside}
    </div>
    {children}
  </section>
);
