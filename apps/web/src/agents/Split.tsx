import type { ReactNode } from "react";
import { X } from "lucide-react";
import { t } from "@nootion/shared";
import { IconButton } from "./parts";

/** The two halves of a wide dialog (`<Modal flush>`): what one chooses from on the left, what it is about on the right. */
export function Side({ title, children }: { title: string; children: ReactNode }) {
  return (
    <aside className="flex shrink-0 flex-col gap-4 bg-canvas p-5 text-ink md:min-h-0 md:w-80 *:min-w-0 dark:bg-[#19191a]">
      <h2 className="text-[22px] font-semibold tracking-tight max-md:pr-10">{title}</h2>
      {children}
    </aside>
  );
}

export function Pane({ onClose, children }: { onClose: () => void; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-1 flex-col bg-card text-ink md:min-h-0">
      {children}
      <IconButton onClick={onClose} label={t("common.close")} className="absolute top-4 right-4 bg-fill hover:bg-ink/10">
        <X size={17} strokeWidth={2.25} />
      </IconButton>
    </div>
  );
}

export const PaneBody = ({ children }: { children: ReactNode }) => (
  <div className="flex-1 space-y-7 px-5 py-6 md:min-h-0 md:overflow-y-auto md:overscroll-contain md:px-9 md:pt-9">{children}</div>
);

export const PaneFoot = ({ children }: { children: ReactNode }) => (
  <div className="flex shrink-0 flex-wrap items-center gap-2 border-t border-line bg-card px-5 py-4 max-md:sticky max-md:bottom-0 md:px-9">{children}</div>
);

export const Section = ({ title, aside, children }: { title: string; aside?: ReactNode; children: ReactNode }) => (
  <section>
    <div className="mb-2.5 flex items-center justify-between gap-3">
      <h3 className="text-[15px] font-semibold">{title}</h3>
      {aside}
    </div>
    {children}
  </section>
);
