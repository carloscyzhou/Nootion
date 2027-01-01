import { useEffect, useRef, useState, type ReactNode } from "react";
import { NavLink } from "react-router-dom";

/**
 * A compact "more" button with a pop-up of the actions tucked away behind it: the frequent things stay in plain
 * sight, the rest live here. The pop-up is in the markup always (hidden until opened), so what it holds does not
 * depend on state.
 */
export interface MoreMenuItem {
  key: string;
  label: string;
  icon?: ReactNode;
  /** A route: the row is a link, marked while its page is open. */
  to?: string;
  /** A download link (a space's export). */
  href?: string;
  onClick?: () => void;
  /** A count shown as a pill (reminders due). */
  badge?: number;
}

export function MoreMenu({
  label,
  items,
  /** "right": the pop-up opens beside the button on wide screens (the sidebar's own "more"); "below": under it. */
  placement = "below",
  buttonClass,
  className = "",
  /** The button shows this instead of the label (a compact ⋯ on a row); the label stays its accessible name. */
  icon,
}: {
  label: string;
  items: MoreMenuItem[];
  placement?: "right" | "below";
  buttonClass?: string;
  className?: string;
  icon?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => !wrap.current?.contains(e.target as Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", away);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("mousedown", away);
      document.removeEventListener("keydown", esc);
    };
  }, [open]);
  const row =
    "flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm text-ink hover:bg-fill";
  const item = (it: MoreMenuItem) => {
    const inner = (
      <>
        {it.icon}
        <span className="min-w-0 flex-1 truncate">{it.label}</span>
        {!!it.badge && it.badge > 0 && (
          <span className="shrink-0 rounded-full bg-bad px-1.5 text-xs font-semibold leading-4 text-white tabular-nums" data-more-badge={it.key}>
            {it.badge}
          </span>
        )}
      </>
    );
    const close = () => setOpen(false);
    if (it.to)
      return (
        <NavLink key={it.key} to={it.to} className={row} onClick={close} data-more-item={it.key}>
          {inner}
        </NavLink>
      );
    if (it.href)
      return (
        <a key={it.key} href={it.href} download className={row} onClick={close} data-more-item={it.key}>
          {inner}
        </a>
      );
    return (
      <button key={it.key} type="button" className={row} onClick={() => (close(), it.onClick?.())} data-more-item={it.key}>
        {inner}
      </button>
    );
  };
  return (
    <span ref={wrap} className={`relative ${className}`} data-more-menu={label}>
      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={label}
        title={label}
        data-more-trigger
        onClick={() => setOpen((o) => !o)}
        className={buttonClass}
      >
        {icon ?? label}
      </button>
      <div
        role="menu"
        aria-label={label}
        data-more-popup
        className={`nt-pop absolute z-50 min-w-44 rounded-lg border border-line bg-card p-1 shadow-md ${
          placement === "right" ? "top-0 left-full ml-1" : "top-full right-0 mt-1"
        } ${open ? "" : "hidden"}`}
      >
        {items.map(item)}
      </div>
    </span>
  );
}
