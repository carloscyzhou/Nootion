import { Extension } from "@tiptap/core";
import { Plugin } from "@tiptap/pm/state";

/**
 * Whether a key belongs to an input method (Chinese, Japanese…) rather than to the page: Safari and the desktop app
 * end the composition before the Enter that confirms it, which then comes with key code 229 and would split the line.
 */
export const composing = (e: KeyboardEvent) => e.isComposing || e.keyCode === 229;

/** Keys an input method uses to confirm or erase what it is typing. */
const IME_KEYS = new Set(["Enter", "Tab", "Backspace", "Delete"]);
/** How long after a composition ends its last key (or the change it made, read as a key) still belongs to it. */
const AFTER_COMPOSITION_MS = 150;

/**
 * Keys that confirm or erase what an input method typed are left to it, never taken as Enter, Backspace… by the page:
 * erasing the last letters of a word not yet chosen deleted the to-do's box (or the list item) it was typed in.
 */
export const ImeGuard = Extension.create({
  name: "imeGuard",
  priority: 10_000,
  addProseMirrorPlugins() {
    let ended = 0;
    return [
      new Plugin({
        props: {
          handleDOMEvents: {
            compositionend: () => {
              ended = Date.now();
              return false;
            },
          },
          // Not the other keys: a 229 key that starts a composition must reach the browser.
          handleKeyDown: (_view, e) => IME_KEYS.has(e.key) && (composing(e) || Date.now() - ended < AFTER_COMPOSITION_MS),
        },
      }),
    ];
  },
});
