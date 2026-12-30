import { expect, it } from "vitest";
import { mentionDraft } from "../src/agents/mentionDraft";

const page = "[Suggestion](/page/a11519a1-49c2-471d-a469-cdc40a4674d8)";
it("renders recalled pages and known agents without exposing markdown", () => {
  const draft = mentionDraft(page + " 请@agy 看看 a@agy.com", [{ name: "agy" }]);
  expect(draft.value).toBe("@Suggestion 请@agy 看看 a@agy.com");
  expect(draft.ranges.map((r) => draft.value.slice(r.start, r.end))).toEqual(["@Suggestion", "@agy"]);
  expect(draft.offset(11)).toBe(page.length);
  expect(draft.edit("请" + draft.value, 1).text).toBe("请" + page + " 请@agy 看看 a@agy.com");
});
it("keeps duplicate titles distinct through edits and sending", () => {
  const other = "[Suggestion](/page/other)";
  const draft = mentionDraft(page + " " + other);
  expect(draft.edit("@Suggestion", 0).text).toBe(other);
  expect(draft.edit("@Suggestion", 11).text).toBe(page);
  expect(draft.edit("@Suggestion 中文 @Suggestion", 14)).toEqual({ text: page + " 中文 " + other, at: page.length + 3 });
});
it("leaves files, images and edited labels as typed", () => {
  const body = "![img](/page/id) @file.ts ";
  expect(mentionDraft(body + page).edit(body + "@Suggest", body.length + 8).text).toBe(body + "@Suggest");
});
