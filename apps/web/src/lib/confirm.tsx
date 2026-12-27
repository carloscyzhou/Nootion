import { useState, useSyncExternalStore } from "react";
import { t } from "@nootion/shared";
import { Button, CancelButton, Modal } from "../components/ui";

/* Questions and notices in the app's own dialog, in place of the browser's confirm(), alert() and prompt():
   the desktop app's window doesn't show those (confirm answers "no" at once), and they look out of place anyway. */

type Question =
  | { kind: "confirm"; message: string; resolve: (ok: boolean) => void }
  | { kind: "tell"; message: string; resolve: () => void }
  | { kind: "text"; message: string; resolve: (value: string | null) => void };
let current: Question | null = null;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

function show(q: Question) {
  dismiss();
  current = q;
  emit();
}

/** The question shown is dropped, answered as cancelled. */
function dismiss() {
  const q = current;
  if (!q) return;
  current = null;
  if (q.kind === "confirm") q.resolve(false);
  else if (q.kind === "text") q.resolve(null);
  else q.resolve();
}

/** Asks; true once confirmed, false when cancelled (Escape, a click outside, Cancel). */
export function ask(message: string): Promise<boolean> {
  return new Promise((resolve) => show({ kind: "confirm", message, resolve }));
}

/** Tells (an error, mostly), with one button to close. */
export function tell(message: string): void {
  show({ kind: "tell", message, resolve: () => {} });
}

/** Asks for a line of text; null when cancelled. */
export function askText(message: string): Promise<string | null> {
  return new Promise((resolve) => show({ kind: "text", message, resolve }));
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};

/** Shows the question asked, once in the app. */
export function ConfirmHost() {
  const q = useSyncExternalStore(subscribe, () => current);
  if (!q) return null;
  return <Dialog key={`${q.kind}:${q.message}`} q={q} />;
}

function Dialog({ q }: { q: Question }) {
  const [text, setText] = useState("");
  const close = (answer: () => void) => {
    if (current === q) {
      current = null;
      emit();
    }
    answer();
  };
  const cancel = () => close(() => (q.kind === "confirm" ? q.resolve(false) : q.kind === "text" ? q.resolve(null) : q.resolve()));
  const ok = () => close(() => (q.kind === "confirm" ? q.resolve(true) : q.kind === "text" ? q.resolve(text.trim() || null) : q.resolve()));
  const title = q.kind === "confirm" ? t("common.confirmTitle") : q.kind === "tell" ? t("common.notice") : q.message;
  return (
    <Modal title={title} onClose={cancel}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          ok();
        }}
      >
        {q.kind === "text" ? (
          <input
            className="w-full rounded-md border border-neutral-300 bg-white px-3 py-2 text-sm outline-none focus:border-neutral-500 focus:ring-2 focus:ring-neutral-200 dark:border-neutral-700 dark:bg-neutral-800 dark:focus:ring-neutral-700"
            value={text}
            onChange={(e) => setText(e.target.value)}
            data-confirm-input
          />
        ) : (
          <p className="text-sm whitespace-pre-line text-neutral-700 dark:text-neutral-300" data-confirm-message>
            {q.message}
          </p>
        )}
        <div className="mt-5 flex justify-end gap-2">
          {q.kind !== "tell" && <CancelButton onClose={cancel} />}
          <Button type="submit" autoFocus={q.kind !== "text"} data-confirm-ok>
            {t("common.confirm")}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
