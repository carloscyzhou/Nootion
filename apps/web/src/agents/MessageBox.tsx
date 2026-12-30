import type { ReactNode, RefObject } from "react";
import { ArrowUp } from "lucide-react";
import { AttachButton, ChosenFiles, type Files } from "./Files";
import type { useMentions } from "./Mentions";

/** Always this tall, however much is written: it scrolls inside. */
const TEXT = "block min-h-14 max-h-36 w-full resize-none overflow-y-auto overscroll-contain bg-transparent px-4 text-sm leading-relaxed outline-none placeholder:text-dim";

/** Where one writes to agents: attached thumbnails and file pills above the text, and what can be done with it in a row under it. */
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
  return (
    <div {...data}>
      <div
        {...files.target}
        className={`relative rounded-2xl border bg-card transition-colors ${files.over ? "border-accent ring-2 ring-accent/20" : "border-line focus-within:border-dim/50"}`}
      >
        {mentions.list}
        {head}
        <ChosenFiles files={files} className="ag-scroll max-h-36 overflow-y-auto overscroll-contain px-4 pt-3 pb-1" />
        <textarea
          ref={box}
          {...(autoFocus ? { "data-focus-first": "" } : {})}
          value={body}
          maxLength={maxLength}
          {...mentions.field}
          onKeyDown={(e) => {
            // The Enter that accepts a word of an input method (Chinese, Japanese…) sends nothing.
            if (e.nativeEvent.isComposing || mentions.onKeyDown(e)) return;
            if (e.key === "Escape") onEscape?.();
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              onSend();
            }
          }}
          placeholder={placeholder}
          aria-label={placeholder}
          className={`${TEXT} ${files.items.length ? "pt-2" : "pt-3"}`}
          data-message-text
        />
        <div className="flex h-11 items-center gap-1 px-2.5 pb-1">
          <AttachButton files={files} />
          {tools}
          <span className="flex-1" />
          {actions}
        </div>
        {foot}
      </div>
    </div>
  );
}

/** Sends what is written; with `text`, says what that does. */
export function SendButton({ label, text, ...props }: { label: string; text?: boolean; disabled: boolean; onClick: () => void; [data: `data-${string}`]: string }) {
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
