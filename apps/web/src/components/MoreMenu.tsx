import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { NavLink } from "react-router-dom";
import { createPortal } from "react-dom";

/**
 * A compact "more" button with a pop-up of the actions tucked away behind it: the frequent things stay in plain
 * sight, the rest live here. The pop-up is drawn in a portal on the body, placed by `morePopupPlacement`, so a
 * scrolling sidebar never clips it.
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

/** The gap between the trigger and the pop-up, and the margin kept from the window's edges. */
export const MORE_POPUP_GAP = 4;
export const MORE_POPUP_MARGIN = 8;

/**
 * Where the pop-up goes, measured from the window (it is drawn in a portal on the body, so no scrolling
 * container can clip it): beside the button on wide screens ("right"), under it otherwise. Near an edge it
 * flips to the other side, and is always kept fully inside the window.
 */
export function morePopupPlacement(
  trigger: { top: number; bottom: number; left: number; right: number },
  popup: { width: number; height: number },
  viewport: { width: number; height: number },
  placement: "right" | "below",
): { left: number; top: number } {
  const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), Math.max(lo, hi));
  if (placement === "right") {
    let left = trigger.right + MORE_POPUP_GAP;
    if (left + popup.width > viewport.width - MORE_POPUP_MARGIN) left = trigger.left - MORE_POPUP_GAP - popup.width;
    return {
      left: clamp(left, MORE_POPUP_MARGIN, viewport.width - MORE_POPUP_MARGIN - popup.width),
      top: clamp(trigger.top, MORE_POPUP_MARGIN, viewport.height - MORE_POPUP_MARGIN - popup.height),
    };
  }
  let top = trigger.bottom + MORE_POPUP_GAP;
  if (top + popup.height > viewport.height - MORE_POPUP_MARGIN) top = trigger.top - MORE_POPUP_GAP - popup.height;
  return {
    left: clamp(trigger.right - popup.width, MORE_POPUP_MARGIN, viewport.width - MORE_POPUP_MARGIN - popup.width),
    top: clamp(top, MORE_POPUP_MARGIN, viewport.height - MORE_POPUP_MARGIN - popup.height),
  };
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
  const [place, setPlace] = useState<{ left: number; top: number } | null>(null);
  const wrap = useRef<HTMLSpanElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const closeTimer = useRef<number | null>(null);
  const cancelClose = () => {
    if (closeTimer.current !== null) {
      window.clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
  };
  const openOnHover = () => {
    cancelClose();
    setOpen(true);
  };
  const closeOnLeave = () => {
    cancelClose();
    closeTimer.current = window.setTimeout(() => {
      closeTimer.current = null;
      setOpen(false);
    }, 150);
  };
  useEffect(() => cancelClose, []);
  // Where the pop-up sits is measured once open: it lives in a portal on the body (a scrolling sidebar must
  // not clip it), so its position is computed from the trigger's place on the window.
  useLayoutEffect(() => {
    if (!open) {
      setPlace(null);
      return;
    }
    const measure = () => {
      const t = wrap.current?.querySelector("[data-more-trigger]")?.getBoundingClientRect();
      const p = popup.current?.getBoundingClientRect();
      if (!t || !p) return;
      setPlace(
        morePopupPlacement(
          { top: t.top, bottom: t.bottom, left: t.left, right: t.right },
          { width: p.width, height: p.height },
          { width: window.innerWidth, height: window.innerHeight },
          placement,
        ),
      );
    };
    measure();
    window.addEventListener("resize", measure);
    window.addEventListener("scroll", measure, true);
    return () => {
      window.removeEventListener("resize", measure);
      window.removeEventListener("scroll", measure, true);
    };
  }, [open, placement]);
  useEffect(() => {
    if (!open) return;
    // The pop-up lives in a portal on the body: clicks in it are not "away".
    const away = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!wrap.current?.contains(t) && !popup.current?.contains(t)) setOpen(false);
    };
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
  // What the pop-up holds, counted on the button itself, so due reminders are seen without opening it.
  const unread = items.reduce((n, it) => n + (it.badge ?? 0), 0);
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
        onClick={() => (cancelClose(), setOpen((o) => !o))}
        onMouseEnter={openOnHover}
        onMouseLeave={closeOnLeave}
        className={buttonClass}
      >
        {icon ?? label}
        {unread > 0 && (
          <span
            className="ml-auto shrink-0 rounded-full bg-bad px-1.5 text-xs font-semibold leading-4 text-white tabular-nums"
            data-more-count={unread}
          >
            {unread}
          </span>
        )}
      </button>
      {open &&
        createPortal(
          <div
            ref={popup}
            role="menu"
            aria-label={label}
            data-more-popup
            onMouseEnter={cancelClose}
            onMouseLeave={closeOnLeave}
            style={place ? { left: place.left, top: place.top } : undefined}
            className="nt-pop fixed z-50 min-w-44 rounded-lg border border-line bg-card p-1"
          >
            {items.map(item)}
          </div>,
          document.body,
        )}
    </span>
  );
}
