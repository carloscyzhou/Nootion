import { useEffect, useRef, type ReactNode, type RefObject } from "react";
import { ArrowUp } from "lucide-react";
import { AttachButton, ChosenFiles, RemovedFileBar, type Files } from "./Files";
import type { useMentions } from "./Mentions";

/** Always this tall, however much is written: it scrolls inside. */
const TEXT =
  "ag-scroll block h-20 w-full resize-none overflow-y-auto overscroll-contain bg-transparent px-3 pb-2 text-sm leading-relaxed outline-none placeholder:text-dim";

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
  ...data
}: {
  box: RefObject<HTMLTextAreaElement | null>;
  body: string;
  mentions: Pick<ReturnType<typeof useMentions>, "list" | "field" | "onKeyDown">;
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
  [data: `data-${string}`]: string;
}) {
  const textEditedSinceRemove = useRef(false);
  const prevBody = useRef(body);
  const composingRef = useRef(false);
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
    if (!files.canUndo) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey || e.key.toLowerCase() !== "z") return;
      const active = document.activeElement;
      if (active === box.current) {
        if (textEditedSinceRemove.current && body.length > 0) return;
      } else if (active instanceof HTMLElement && (active.isContentEditable || active.tagName === "INPUT" || active.tagName === "TEXTAREA")) {
        return;
      }
      if (files.undoRemove()) e.preventDefault();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [files, box, body]);

  return (
    <div {...data}>
      <div
        {...files.target}
        className={`@container relative rounded-2xl border bg-card transition-colors ${files.over ? "border-accent ring-1 ring-accent" : "border-line focus-within:border-dim/50"}`}
      >
        {mentions.list}
        <div>
          {head}
          <ChosenFiles files={files} className="ag-scroll max-h-36 overflow-y-auto overscroll-contain px-3 pt-3 pb-1" />
          <RemovedFileBar files={files} />
          <textarea
            ref={box}
            {...(autoFocus ? { "data-focus-first": "" } : {})}
            value={body}
            maxLength={maxLength}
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
                e.nativeEvent.isComposing ||
                e.keyCode === 229 ||
                composingRef.current ||
                performance.now() - compositionEndAtRef.current < 120;
              if (imeActive || mentions.onKeyDown(e)) return;
              if (e.key === "Escape") onEscape?.();
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                onSend();
              }
            }}
            placeholder={placeholder}
            aria-label={placeholder}
            className={`${TEXT} ${head || files.items.length || files.lastRemoved ? "pt-1.5" : "pt-3"}`}
            data-message-text
          />
        </div>
        <div className="flex h-11 items-center gap-1.5 px-2.5 pb-1.5">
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
