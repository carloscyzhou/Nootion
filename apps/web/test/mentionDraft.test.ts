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

it("handles project conversation mentions alongside pages, keeps duplicate titles distinct, and ignores chat=new", () => {
  const chatA = "[Auth Review](/agents?space=s1&project=p1&task=chat&chat=chat-a)";
  const chatB = "[Auth Review](/agents?space=s1&project=p1&task=chat&chat=chat-b)";
  const draft = mentionDraft(`${chatA} 和 ${chatB} 以及 ${page}`);
  expect(draft.value).toBe("@Auth Review 和 @Auth Review 以及 @Suggestion");
  expect(draft.ranges.map((r) => draft.value.slice(r.start, r.end))).toEqual(["@Auth Review", "@Auth Review", "@Suggestion"]);
  expect(draft.edit("@Auth Review 以及 @Suggestion", 0).text).toBe(`${chatB} 以及 ${page}`);
  expect(draft.edit("@Auth Review 以及 @Suggestion", 12).text).toBe(`${chatA} 以及 ${page}`);
  // chat=new is not a historical conversation reference
  const newLink = "[New](/agents?project=p1&task=chat&chat=new)";
  expect(mentionDraft(newLink).value).toBe(newLink);

  // Partial chat reference query params (summary / recent turns / selected messages) stay hidden and intact
  const summaryRef = "[Auth Review · 仅摘要](/agents?space=s1&project=p1&task=chat&chat=chat-a&ref=summary)";
  const msgsRef = "[Auth Review · 2 条消息](/agents?space=s1&project=p1&task=chat&chat=chat-b&ref=messages&msgs=m1%2Cm2)";
  const partialDraft = mentionDraft(`看 ${summaryRef} 和 ${msgsRef}`);
  expect(partialDraft.value).toBe("看 @Auth Review · 仅摘要 和 @Auth Review · 2 条消息");
  expect(partialDraft.edit("请" + partialDraft.value, 1).text).toBe(`请看 ${summaryRef} 和 ${msgsRef}`);
});

it("shows task mentions as chips without exposing markdown, and keeps task views as typed", () => {
  const task = "[复测 修复问题](/agents?space=s1&project=p1&task=9deaa4e1-7b01-4569-a398-6d7fb73d6613)";
  const draft = mentionDraft(`跟进 ${task}`);
  expect(draft.value).toBe("跟进 @复测 修复问题");
  expect(draft.ranges.map((r) => draft.value.slice(r.start, r.end))).toEqual(["@复测 修复问题"]);
  expect(draft.edit("请" + draft.value, 1).text).toBe(`请跟进 ${task}`);
  // board/chat views are not task references and stay as typed
  const view = "[Board](/agents?space=s1&task=board)";
  expect(mentionDraft(view).value).toBe(view);
});

it("shows skill mentions as chips without exposing markdown", () => {
  const skill = "[Code Review](/skills/11111111-2222-3333-4444-555555555555)";
  const draft = mentionDraft(`请按 ${skill} 做`);
  expect(draft.value).toBe("请按 @Code Review 做");
  expect(draft.ranges.map((r) => draft.value.slice(r.start, r.end))).toEqual(["@Code Review"]);
  expect(draft.edit("先" + draft.value, 1).text).toBe(`先请按 ${skill} 做`);
});
