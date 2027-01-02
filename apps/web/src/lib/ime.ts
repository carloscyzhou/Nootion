/**
 * Whether a key belongs to an input method (Chinese, Japanese…) rather than to the page: Safari and the desktop app
 * end the composition before the Enter that confirms it, which then comes with key code 229 and would split the line.
 */
export const composing = (e: KeyboardEvent) => e.isComposing || e.keyCode === 229;
