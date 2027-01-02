import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { ArrowUp, CircleAlert, X } from "lucide-react";
import { t } from "@nootion/shared";
import { useShown } from "../lib/shown";
import { AttachButton, ChosenFiles, RemovedFileBar, type Files } from "./Files";
import type { useMentions } from "./Mentions";

/** Always this tall, however much is written: it scrolls inside. */
const TEXT =
  "ag-scroll block h-24 w-full resize-none overflow-y-auto overscroll-contain bg-transparent px-3.5 pb-2 text-sm leading-relaxed outline-none placeholder:text-dim";
/** Shorter field for the conversation composer, so more of the thread stays in view. */
const TEXT_COMPACT =
  "ag-scroll block h-16 w-full resize-none overflow-y-auto overscroll-contain bg-transparent px-3.5 pb-1.5 text-sm leading-relaxed outline-none placeholder:text-dim";

/** Where one writes to agents: a card with attached thumbnails, file pills and the text, on a tray with what can be done with it in one row. */
export function MessageBox({
  box,
  body,
  mentions,
  files,
  placeholder,
  maxLength,
  onSend,
  onEscape,
  head,
  tools,
  actions,
  foot,
  autoFocus,
  compact,
  ...data
}: {
  box: RefObject<HTMLTextAreaElement | null>;
  body: string;
  mentions: Pick<ReturnType<typeof useMentions>, "draft" | "list" | "field" | "onKeyDown"> & { undo?: () => boolean };
  files: Files;
  placeholder: string;
  maxLength?: number;
  onSend: () => void;
  onEscape?: () => void;
  head?: ReactNode;
  tools?: ReactNode;
  actions: ReactNode;
  foot?: ReactNode;
  /** What a dialog leads to when it opens. */
  autoFocus?: boolean;
  /** Conversation composer: shorter field and toolbar. */
  compact?: boolean;
  [data: `data-${string}`]: string;
}) {
  const { value, ranges } = mentions.draft;
  const mirror = useRef<HTMLDivElement>(null);
  const fieldStyle = `${compact ? TEXT_COMPACT : TEXT} whitespace-pre-wrap [overflow-wrap:break-word] ${head || files.items.length || files.lastRemoved ? "pt-1.5" : compact ? "pt-2" : "pt-3"}`;
  const textEditedSinceRemove = useRef(false);
  const prevBody = useRef(body);
  const composingRef = useRef(false);
  const shown = useShown();
  const compositionEndAtRef = useRef(0);
  useEffect(() => {
    textEditedSinceRemove.current = false;
  }, [files.lastRemoved?.key]);
  useEffect(() => {
    if (body !== prevBody.current) {
      prevBody.current = body;
      if (files.canUndo) textEditedSinceRemove.current = true;
    }
  }, [body, files.canUndo]);
  useEffect(() => {
    if (!shown || !files.canUndo) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey || e.key.toLowerCase() !== "z") return;
      const active = document.activeElement;
      if (active === box.current) {
        if (mentions.undo?.()) {
          e.preventDefault();
          return;
        }
        if (textEditedSinceRemove.current && body.length > 0) return;
      } else if (active instanceof HTMLElement && (active.isContentEditable || active.tagName === "INPUT" || active.tagName === "TEXTAREA")) {
        return;
      }
      if (files.undoRemove()) e.preventDefault();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [shown, files, box, body, mentions]);

  return (
    <div {...data}>
      <div
        {...files.target}
        className={`@container relative rounded-2xl border bg-card transition-colors ${files.over ? "border-accent ring-1 ring-accent" : "border-line focus-within:border-dim/50"}`}
      >
        <RemovedFileBar files={files} />
        {mentions.list}
        <div>
          {head}
          {(files.items.length > 0 || files.lastRemoved) && (
            <div className="h-24">
              <ChosenFiles files={files} fixedStrip className="ag-scroll h-18 overflow-x-auto overscroll-contain px-3 pt-3 pb-1" />
            </div>
          )}
          <div className="relative">
            <div
              ref={mirror}
              aria-hidden="true"
              className={`${fieldStyle} pointer-events-none absolute inset-0 text-transparent [&::-webkit-scrollbar-thumb]:!bg-transparent [scrollbar-color:transparent_transparent]`}
            >
              {ranges.map(({ start, end }, i) => (
                <span key={start}>
                  {value.slice(ranges[i - 1]?.end ?? 0, start)}
                  <span className="rounded-lg bg-accent/10">{value.slice(start, end)}</span>
                </span>
              ))}
              {value.slice(ranges.at(-1)?.end ?? 0)}
              {"\u200b"}
            </div>
            <textarea
              ref={box}
              {...(autoFocus ? { "data-focus-first": "" } : {})}
              value={value}
              onScroll={(e) => {
                if (mirror.current) mirror.current.scrollTop = e.currentTarget.scrollTop;
              }}
              maxLength={maxLength == null ? undefined : Math.max(0, maxLength - body.length + value.length)}
              {...mentions.field}
              onCompositionStart={() => {
                composingRef.current = true;
              }}
              onCompositionEnd={() => {
                composingRef.current = false;
                compositionEndAtRef.current = performance.now();
              }}
              onKeyDown={(e) => {
                // The Enter that accepts a word or commits raw Latin letters of an input method (Chinese, Japanese…) sends nothing.
                const imeActive =
                  e.nativeEvent.isComposing || e.keyCode === 229 || composingRef.current || performance.now() - compositionEndAtRef.current < 200;
                if (imeActive || mentions.onKeyDown(e)) return;
                if (e.key === "Escape") onEscape?.();
                // On coarse-pointer (touch/mobile) devices, voice dictation and soft keyboards can fire Enter unexpectedly; send only via button.
                const isTouchDevice = typeof window !== "undefined" && window.matchMedia?.("(pointer: coarse)").matches;
                if (e.key === "Enter" && !e.shiftKey && !isTouchDevice) {
                  e.preventDefault();
                  onSend();
                }
              }}
              placeholder={placeholder}
              aria-label={placeholder}
              className={`relative ${fieldStyle}`}
              data-message-text
            />
          </div>
        </div>
        <div className={`flex items-center gap-1.5 px-3 ${compact ? "h-10 pb-1.5" : "h-11 pb-2"}`}>
          <AttachButton files={files} />
          <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto px-0.5 py-1 [scrollbar-width:none]">{tools}</div>
          {actions}
        </div>
        {foot}
      </div>
    </div>
  );
}

/** Sends what is written; with `text`, says what that does. */
export function SendButton({
  label,
  text,
  ...props
}: {
  label: string;
  text?: boolean;
  disabled: boolean;
  onClick: () => void;
  [data: `data-${string}`]: string;
}) {
  return (
    <button
      type="button"
      {...props}
      aria-label={label}
      title={label}
      className={`flex h-8 shrink-0 items-center justify-center bg-accent text-white transition-colors outline-none enabled:hover:bg-accent-hover focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 disabled:bg-fill disabled:text-dim ${text ? "max-w-36 rounded-lg px-3 text-sm font-medium" : "w-8 rounded-full"}`}
    >
      {text ? <span className="truncate">{label}</span> : <ArrowUp size={16} strokeWidth={2.25} />}
    </button>
  );
}

/** Floating error notice anchored above a composer (or queue bar) so errors never shift the layout. */
export function ComposerErrorBar({
  error,
  onDismiss,
  className = "",
}: {
  error: unknown;
  onDismiss?: () => void;
  className?: string;
}) {
  const message = error ? (error instanceof Error ? error.message : String(error)) : "";
  const [hidden, setHidden] = useState(false);
  const dismissRef = useRef(onDismiss);
  dismissRef.current = onDismiss;

  useEffect(() => {
    setHidden(false);
    if (!error) return;
    const timer = window.setTimeout(() => {
      setHidden(true);
      dismissRef.current?.();
    }, 6000);
    return () => window.clearTimeout(timer);
  }, [error]);

  if (!error || hidden) return null;
  return (
    <div
      role="alert"
      className={`absolute right-0 bottom-full left-0 z-20 mb-2 flex h-9 items-center gap-2 rounded-xl border border-bad/25 bg-card px-3 text-xs text-bad ${className}`}
      data-composer-error=""
    >
      <CircleAlert size={14} className="shrink-0" aria-hidden />
      <span className="min-w-0 flex-1 truncate" title={message}>
        {message}
      </span>
      <button
        type="button"
        onClick={() => {
          setHidden(true);
          dismissRef.current?.();
        }}
        aria-label={t("common.close")}
        className="flex size-6 shrink-0 items-center justify-center rounded-md text-dim transition-colors outline-none hover:bg-fill hover:text-ink focus-visible:ring-2 focus-visible:ring-accent"
        data-composer-error-dismiss=""
      >
        <X size={13} aria-hidden />
      </button>
    </div>
  );
}
