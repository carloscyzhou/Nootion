import { describe, expect, it } from "vitest";
import { createDraftHistory, pushDraftHistory, redoDraftHistory, undoDraftHistory } from "../src/agents/draftHistory";
import { mentionDraft } from "../src/agents/mentionDraft";

describe("composer draft history", () => {
  it("undoes an @ insertion and redoes it", () => {
    let history = createDraftHistory("hello ");
    history = pushDraftHistory(history, "hello @agy ", 11);
    const undone = undoDraftHistory(history);
    expect(undone?.snap.body).toBe("hello ");
    const redone = redoDraftHistory(undone!.history);
    expect(redone?.snap.body).toBe("hello @agy ");
  });

  it("drops the redo tail after a new edit", () => {
    let history = createDraftHistory("");
    history = pushDraftHistory(history, "@", 1);
    history = pushDraftHistory(history, "@agy ", 5);
    history = undoDraftHistory(history)!.history;
    history = pushDraftHistory(history, "@codex ", 7);
    expect(redoDraftHistory(history)).toBeNull();
    expect(undoDraftHistory(history)?.snap.body).toBe("@");
  });
});

it("maps a stored mention caret back onto the shorter field text", () => {
  const page = "[Suggestion](/page/a11519a1-49c2-471d-a469-cdc40a4674d8)";
  const draft = mentionDraft(`${page} next`);
  expect(draft.displayAt(page.length)).toBe("@Suggestion".length);
  expect(draft.offset(draft.displayAt(page.length))).toBe(page.length);
});
