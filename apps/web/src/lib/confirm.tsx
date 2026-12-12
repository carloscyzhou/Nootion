import { useSyncExternalStore } from "react";
import { t } from "@nootion/shared";
import { Button, CancelButton, Modal } from "../components/ui";

/* A question in the app's own dialog, in place of the browser's confirm(): the desktop app's window
   doesn't show that one (it answers "no" at once), and it looks out of place anyway. */

type Question = { message: string; resolve: (ok: boolean) => void };
let current: Question | null = null;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

/** Asks; true once confirmed, false when cancelled (Escape, a click outside, Cancel). */
export function ask(message: string): Promise<boolean> {
  return new Promise((resolve) => {
    current?.resolve(false);
    current = { message, resolve };
    emit();
  });
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};

/** Shows the question asked, once in the app. */
export function ConfirmHost() {
  const q = useSyncExternalStore(subscribe, () => current);
  if (!q) return null;
  const answer = (ok: boolean) => {
    if (current === q) {
      current = null;
      emit();
    }
    q.resolve(ok);
  };
  return (
    <Modal key={q.message} title={t("common.confirmTitle")} onClose={() => answer(false)}>
      <p className="text-sm whitespace-pre-line text-neutral-700 dark:text-neutral-300" data-confirm-message>
        {q.message}
      </p>
      <div className="mt-5 flex justify-end gap-2">
        <CancelButton onClose={() => answer(false)} />
        <Button autoFocus onClick={() => answer(true)} data-confirm-ok>
          {t("common.confirm")}
        </Button>
      </div>
    </Modal>
  );
}
