import { Extension } from "@tiptap/core";
import { Plugin } from "@tiptap/pm/state";

/**
 * Whether a key belongs to an input method (Chinese, Japanese…) rather than to the page: Safari and the desktop app
 * end the composition before the Enter that confirms it, which then comes with key code 229 and would split the line.
 */
export const composing = (e: KeyboardEvent) => e.isComposing || e.keyCode === 229;

/** Keys that confirm what an input method typed are left to it, never taken as Enter, Tab… by the page. */
export const ImeGuard = Extension.create({
  name: "imeGuard",
  priority: 10_000,
  addProseMirrorPlugins() {
    // Only Enter and Tab: a 229 key that starts a composition must reach the browser.
    return [new Plugin({ props: { handleKeyDown: (_view, e) => (e.key === "Enter" || e.key === "Tab") && composing(e) } })];
  },
});
