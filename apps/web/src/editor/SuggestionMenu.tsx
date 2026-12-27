import { Fragment, forwardRef, useEffect, useImperativeHandle, useState, type ReactNode } from "react";
import { t } from "@nootion/shared";

export interface MenuItem {
  title: string;
  /** What is shown instead of the title (its name in the user's language). */
  label?: string;
  /** What tells more: beside a title, or on hover when it has a label. */
  hint?: string;
  /** What can be typed instead of using the menu ("#"). */
  shortcut?: string;
  /** The heading it stands under. */
  section?: string;
  icon?: ReactNode;
  run: () => void;
}

export interface SuggestionMenuHandle {
  onKeyDown: (event: KeyboardEvent) => boolean;
}

/** Keyboard-driven popup list used by the "/" and "@" menus. */
export const SuggestionMenu = forwardRef<SuggestionMenuHandle, { items: MenuItem[]; empty: string; onClose?: () => void }>(function SuggestionMenu({ items, empty, onClose }, ref) {
  const [selected, setSelected] = useState(0);
  useEffect(() => setSelected(0), [items]);

  useImperativeHandle(ref, () => ({
    onKeyDown(event) {
      if (!items.length) return false;
      if (event.key === "ArrowDown") {
        setSelected((s) => (s + 1) % items.length);
        return true;
      }
      if (event.key === "ArrowUp") {
        setSelected((s) => (s - 1 + items.length) % items.length);
        return true;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        items[selected]?.run();
        return true;
      }
      return false;
    },
  }));

  return (
    <div
      className="nt-pop flex max-h-[var(--menu-max,24rem)] w-80 max-w-[calc(100vw-16px)] flex-col overflow-hidden rounded-xl border border-neutral-200 bg-white shadow-[0_12px_32px_rgba(0,0,0,0.08),0_2px_6px_rgba(0,0,0,0.04)] dark:border-neutral-700 dark:bg-neutral-900"
      data-suggestion-menu
    >
      <div className="nt-icons min-h-0 flex-1 overflow-y-auto p-1">
        {items.length === 0 && <div className="px-2.5 py-1.5 text-sm text-neutral-500">{empty}</div>}
        {items.map((item, i) => (
          <Fragment key={item.title + i}>
            {item.section && item.section !== items[i - 1]?.section && (
              <div className={i ? "mt-1.5 border-t border-neutral-200/70 pt-1.5 dark:border-neutral-800" : ""}>
                <div className="px-2.5 pt-1.5 pb-1 text-xs font-medium text-neutral-500">{item.section}</div>
              </div>
            )}
            <button
              type="button"
              ref={(el) => {
                // The first one shows its section's name too.
                if (i === selected) el?.scrollIntoView({ block: i ? "nearest" : "end" });
              }}
              title={item.label ? item.hint : undefined}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => item.run()}
              // Not on "enter": the list scrolling under a still pointer (by the arrow keys) would pick what comes there.
              onMouseMove={() => i !== selected && setSelected(i)}
              data-selected={i === selected || undefined}
              className={`flex min-h-8 w-full items-center gap-2.5 rounded-lg px-2.5 py-1 text-left text-sm ${i === selected ? "bg-neutral-100 dark:bg-neutral-800" : ""}`}
            >
              {item.icon && <span className="flex h-5 w-5 shrink-0 items-center justify-center text-neutral-700 dark:text-neutral-300">{item.icon}</span>}
              <span className="min-w-0 flex-1 truncate">
                {item.label ?? item.title}
                {!item.label && item.hint && <span className="text-neutral-400 dark:text-neutral-500"> · {item.hint}</span>}
              </span>
              {item.shortcut && <span className="shrink-0 text-xs text-neutral-400 dark:text-neutral-500">{item.shortcut}</span>}
            </button>
          </Fragment>
        ))}
      </div>
      {onClose && (
        <button
          type="button"
          onMouseDown={(e) => e.preventDefault()}
          onClick={onClose}
          className="flex shrink-0 items-center border-t border-neutral-200 px-3.5 py-2 text-left text-sm hover:bg-neutral-50 max-md:hidden dark:border-neutral-800 dark:hover:bg-neutral-800/60"
        >
          <span className="flex-1">{t("slash.close")}</span>
          <span className="text-xs text-neutral-400">esc</span>
        </button>
      )}
    </div>
  );
});
