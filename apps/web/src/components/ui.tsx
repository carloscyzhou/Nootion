import type React from "react";
import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import type { InputHTMLAttributes, ReactNode } from "react";
import { currentLocale, localeLabel, LOCALES, t, type Locale } from "@nootion/shared";
import { BrandLogo, useBranding } from "../lib/branding";

export function Button({ variant = "primary", className = "", ...props }: React.ComponentProps<"button"> & { variant?: "primary" | "ghost" | "danger" }) {
  const styles = {
    primary: "bg-blue-600 text-white hover:bg-blue-700 dark:hover:bg-blue-500",
    ghost: "text-neutral-700 hover:bg-neutral-100 dark:text-neutral-300 dark:hover:bg-neutral-800",
    danger: "text-red-600 hover:bg-red-50 dark:hover:bg-red-950",
  }[variant];
  return (
    <button
      className={`inline-flex shrink-0 items-center justify-center gap-2 rounded-md px-3 py-2 text-sm font-medium whitespace-nowrap transition duration-150 outline-none focus-visible:ring-2 focus-visible:ring-neutral-400/60 active:scale-[.98] disabled:cursor-not-allowed disabled:active:scale-100 disabled:opacity-50 ${styles} ${className}`}
      {...props}
    />
  );
}

/** A labelled input; `action` (a button…) goes on its right, as tall as the input: a form of one field reads on one line. */
export function Field({ label, action, ...props }: InputHTMLAttributes<HTMLInputElement> & { label: string; action?: ReactNode }) {
  const input = (
    <input
      className="w-full rounded-md border border-neutral-300 bg-white px-3 py-2 text-sm outline-none focus:border-neutral-500 focus:ring-2 focus:ring-neutral-200 dark:border-neutral-700 dark:bg-neutral-800 dark:focus:ring-neutral-700"
      {...props}
    />
  );
  return (
    <label className="block">
      <span className="mb-1 block text-sm font-medium text-neutral-700 dark:text-neutral-300">{label}</span>
      {action ? (
        <div className="flex flex-wrap items-stretch gap-2">
          <div className="min-w-48 flex-1">{input}</div>
          {action}
        </div>
      ) : (
        input
      )}
    </label>
  );
}

export function ErrorText({ error }: { error: unknown }) {
  if (!error) return null;
  return (
    <p role="alert" className="text-xs leading-relaxed text-bad">
      {error instanceof Error ? error.message : String(error)}
    </p>
  );
}

export function AuthCard({ title, subtitle, children }: { title: string; subtitle?: string; children: ReactNode }) {
  const branding = useBranding();
  return (
    <div className="flex min-h-full flex-col items-center justify-center bg-neutral-50 p-4 dark:bg-neutral-950">
      <div className="w-full max-w-sm rounded-xl border border-neutral-200 bg-white p-6 shadow-sm dark:border-neutral-800 dark:bg-neutral-900">
        <div className="mb-6 text-center">
          <BrandLogo className="mx-auto mb-3 h-10 w-10" />
          {/* The instance's own name, when administrators gave it one (unless it is the card's title already). */}
          {branding.customName && branding.name !== title && (
            <p className="mb-1 text-sm font-medium text-neutral-500" data-brand-name>
              {branding.name}
            </p>
          )}
          <h1 className="text-xl font-semibold">{title}</h1>
          {subtitle && <p className="mt-1 text-sm text-neutral-500">{subtitle}</p>}
        </div>
        {children}
      </div>
      {/* Nootion stays credited under the instance's own name. */}
      {(branding.customName || branding.logoUrl) && (
        <p className="mt-4 text-center text-xs text-neutral-400" data-powered-by>
          {t("branding.poweredBy")}
        </p>
      )}
    </div>
  );
}

/** Plays the closing animation (the element gets data-closing) before calling onClose. */
export function useClosing(onClose: () => void, ms = 140) {
  const [closing, setClosing] = useState(false);
  const started = useRef(false);
  const latest = useRef(onClose);
  latest.current = onClose;
  const close = useCallback(() => {
    if (started.current) return;
    started.current = true;
    setClosing(true);
    setTimeout(() => latest.current(), window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? 0 : ms);
  }, [ms]);
  return { closing, close };
}

const ModalCloseContext = createContext<(() => void) | null>(null);

/** Inside a Modal: closes it with its animation. */
export function useModalClose(fallback: () => void) {
  return useContext(ModalCloseContext) ?? fallback;
}

/** A Cancel button that closes the surrounding Modal with its animation. */
export function CancelButton({ onClose, label = t("common.cancel") }: { onClose: () => void; label?: string }) {
  const close = useModalClose(onClose);
  return (
    <Button type="button" variant="ghost" onClick={close}>
      {label}
    </Button>
  );
}

export function Modal({
  title,
  onClose,
  children,
  wide,
  contained,
  flush,
  closeRef,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  /** Wider than usual, or `"full"`: as wide as a dialog with two columns needs. */
  wide?: boolean | "full";
  /** Keeps the dialog within the window: its content scrolls inside it, under a fixed title. */
  contained?: boolean;
  /** A dialog edge to edge and always as tall: its content draws the title and scrolls by itself. `"form"` is narrower; `"wide"` is taller and wider. */
  flush?: boolean | "low" | "form" | "wide";
  /** Filled with the animated close, to close from outside (after a submit). */
  closeRef?: React.MutableRefObject<(() => void) | null>;
}) {
  const { closing, close } = useClosing(onClose);
  if (closeRef) closeRef.current = close;
  const dialog = useRef<HTMLDivElement>(null);
  // Ready to type in: the first field gets the focus, and Escape closes from anywhere.
  useEffect(() => {
    const el = dialog.current;
    // Not on touch screens, where it would pop the keyboard up.
    if (el && !el.contains(document.activeElement) && window.matchMedia?.("(hover: hover)").matches) (el.querySelector<HTMLElement>("[data-focus-first]") ?? el.querySelector<HTMLElement>("input, textarea, select"))?.focus();
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && !e.defaultPrevented && close();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [close]);
  return (
    <div
      // A dialog taller than the window scrolls with the backdrop (its menus are not cut as inside a scrolling box).
      className={`nt-backdrop fixed inset-0 z-50 flex justify-center overflow-y-auto overscroll-contain bg-black/30 p-2.5 sm:p-4 ${flush ? "items-center" : "items-start pt-[6vh] sm:pt-[10vh]"}`}
      data-closing={closing || undefined}
      onMouseDown={(e) => e.target === e.currentTarget && close()}
    >
      <div
        ref={dialog}
        role="dialog"
        aria-label={title}
        className={
          flush
            ? `nt-dialog relative flex w-full ${flush === "form" ? "max-w-4xl" : flush === "low" ? "max-w-5xl" : "max-w-6xl"} flex-col overflow-hidden rounded-2xl border border-neutral-200 bg-white shadow-2xl max-md:max-h-[calc(100dvh-1.25rem)] dark:border-neutral-800 dark:bg-neutral-900 ${flush === "form" ? "md:h-[min(36rem,calc(100dvh-4rem))]" : flush === "low" ? "md:h-[min(42rem,calc(100dvh-4rem))]" : flush === "wide" ? "md:h-[min(52rem,calc(100dvh-3rem))]" : "md:h-[min(43rem,calc(100dvh-4rem))]"}`
            : `nt-dialog w-full ${wide === "full" ? "max-w-5xl" : wide ? "max-w-xl" : "max-w-md"} rounded-xl border border-neutral-200 bg-white p-4 shadow-xl sm:p-5 dark:border-neutral-800 dark:bg-neutral-900 ${contained ? "flex max-h-[calc(90vh-1rem)] flex-col" : ""}`
        }
      >
        {!flush && <h2 className="mb-4 shrink-0 text-lg font-semibold">{title}</h2>}
        <ModalCloseContext.Provider value={close}>
          {contained && !flush ? <div className="-mx-4 min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-0.5 sm:-mx-5 sm:px-5">{children}</div> : children}
        </ModalCloseContext.Provider>
      </div>
    </div>
  );
}

export function Select({ className = "", ...props }: React.SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <select
      className={`rounded-md border border-neutral-300 bg-transparent px-2 py-1.5 text-sm outline-none focus:border-accent dark:border-neutral-700 dark:bg-neutral-900 ${className}`}
      {...props}
    />
  );
}

/** Choice of the interface language, each one written in its own language, with its progress when unfinished. */
export function LanguageSelect({
  value = currentLocale(),
  onChange,
  label = t("account.language"),
}: {
  value?: Locale;
  onChange: (locale: Locale) => void;
  label?: string;
}) {
  return (
    <label className="block">
      <span className="mb-1 block text-sm font-medium text-neutral-700 dark:text-neutral-300">{label}</span>
      <Select value={value} onChange={(e) => onChange(e.target.value as Locale)} className="w-full py-2">
        {LOCALES.map((l) => (
          <option key={l} value={l}>
            {localeLabel(l)}
          </option>
        ))}
      </Select>
    </label>
  );
}

/** A translated text where <b>…</b> marks words to put in bold. */
export function Rich({ text }: { text: string }) {
  return (
    <>
      {text.split(/<b>(.*?)<\/b>/).map((part, i) => (i % 2 ? <strong key={i}>{part}</strong> : part))}
    </>
  );
}
