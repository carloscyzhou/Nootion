/** One composer snapshot: the stored body and the caret in that body. */
export type DraftSnap = { body: string; caret: number };

/** History of composer drafts so Ctrl+Z can reverse typing and @ insertions. */
export type DraftHistory = { stack: DraftSnap[]; index: number };

const MAX_DRAFT_HISTORY = 100;

/**
 * Starts a history with the current draft.
 * @param body Current stored body.
 * @param caret Caret offset in that body.
 */
export function createDraftHistory(body: string, caret = 0): DraftHistory {
  return { stack: [{ body, caret }], index: 0 };
}

/**
 * Records a new draft, dropping any redo tail.
 * @param history Current history.
 * @param body Next stored body.
 * @param caret Caret offset in that body.
 */
export function pushDraftHistory(history: DraftHistory, body: string, caret: number): DraftHistory {
  const current = history.stack[history.index];
  if (current?.body === body) {
    const stack = history.stack.slice();
    stack[history.index] = { body, caret };
    return { stack, index: history.index };
  }
  const stack = history.stack.slice(0, history.index + 1);
  stack.push({ body, caret });
  if (stack.length > MAX_DRAFT_HISTORY) stack.shift();
  return { stack, index: stack.length - 1 };
}

/**
 * Steps back one snapshot, or returns null when there is nothing to undo.
 * @param history Current history.
 */
export function undoDraftHistory(history: DraftHistory): { history: DraftHistory; snap: DraftSnap } | null {
  if (history.index <= 0) return null;
  const index = history.index - 1;
  return { history: { stack: history.stack, index }, snap: history.stack[index]! };
}

/**
 * Steps forward one snapshot, or returns null when there is nothing to redo.
 * @param history Current history.
 */
export function redoDraftHistory(history: DraftHistory): { history: DraftHistory; snap: DraftSnap } | null {
  if (history.index >= history.stack.length - 1) return null;
  const index = history.index + 1;
  return { history: { stack: history.stack, index }, snap: history.stack[index]! };
}
