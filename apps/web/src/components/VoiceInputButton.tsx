import { Loader2, Mic, Square, X } from "lucide-react";
import { t } from "@nootion/shared";
import type { VoiceInputState } from "../lib/useVoiceInput";

/** Compact microphone toggle button for chat composer and page editor toolbars. */
export function VoiceInputButton({
  state,
  onClick,
  disabled,
  size = "default",
  showLabel = false,
  className = "",
  ...data
}: {
  state: VoiceInputState;
  onClick: () => void;
  disabled?: boolean;
  size?: "default" | "sm" | "touch";
  showLabel?: boolean;
  className?: string;
  [data: `data-${string}`]: string;
}) {
  const active = state !== "idle";
  const busy = state === "connecting" || state === "stopping";
  const label =
    state === "recording"
      ? t("asr.stop")
      : state === "connecting"
        ? t("asr.connecting")
        : state === "stopping"
          ? t("asr.stopping")
          : t("asr.start");

  const sizeClass =
    size === "touch"
      ? "h-10 w-10 rounded-md"
      : size === "sm"
        ? showLabel
          ? "h-6 rounded-md px-2 text-xs"
          : "h-6 w-6 rounded-md"
        : showLabel
          ? "h-7 rounded-lg px-2 text-xs"
          : "h-7 w-7 rounded-full";

  const colorClass = active
    ? "bg-accent text-white hover:bg-accent-hover"
    : "text-dim hover:bg-fill hover:text-ink";

  const iconSize = size === "touch" ? 18 : size === "sm" ? 14 : 16;

  return (
    <button
      type="button"
      {...data}
      aria-label={label}
      aria-pressed={active}
      title={label}
      disabled={disabled || state === "stopping"}
      onClick={onClick}
      className={`inline-flex shrink-0 items-center justify-center gap-1.5 whitespace-nowrap transition-colors outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-40 ${sizeClass} ${colorClass} ${className}`}
    >
      {busy ? (
        <Loader2 size={iconSize} className="animate-spin shrink-0" aria-hidden />
      ) : state === "recording" ? (
        <Square size={Math.max(9, iconSize - 6)} className="fill-current shrink-0" aria-hidden />
      ) : (
        <Mic size={iconSize} className="shrink-0" aria-hidden />
      )}
      {showLabel && <span className="truncate">{state === "recording" ? t("asr.listening") : label}</span>}
    </button>
  );
}

/** Floating single-line live dictation preview bar so partial ASR text never jitters the user's cursor while editing. */
export function VoicePreviewBar({ text, onDiscard }: { text: string; onDiscard: () => void }) {
  if (!text) return null;
  return (
    <div
      className="flex h-8 items-center gap-2 rounded-lg border border-line bg-card px-2.5 text-xs text-ink shadow-md"
      role="status"
      aria-live="polite"
      data-voice-preview=""
    >
      <span className="size-1.5 shrink-0 animate-pulse rounded-full bg-accent" aria-hidden />
      <span className="min-w-0 flex-1 truncate" title={text}>
        {text}
      </span>
      <button
        type="button"
        onClick={onDiscard}
        aria-label={t("common.cancel")}
        title={t("common.cancel")}
        className="inline-flex size-5 shrink-0 items-center justify-center rounded text-dim hover:bg-fill hover:text-ink"
      >
        <X size={13} aria-hidden />
      </button>
    </div>
  );
}
