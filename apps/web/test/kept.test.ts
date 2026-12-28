import { beforeEach, expect, it } from "vitest";
import { moveDraft } from "../src/agents/Files";
import { forgetKept, keep, takeKept } from "../src/lib/kept";

beforeEach(forgetKept);
const write = (draft: string, text: string) => keep(`${draft}:text`, "", () => text);
const written = (draft: string) => takeKept(`${draft}:text`, "");

it("puts an answer whose question is gone to what is already being written", () => {
  write("question", "yes, but");
  write("task", "by the way");
  moveDraft("question", "task");
  expect(written("question")).toBe("");
  expect(written("task")).toBe("yes, but\nby the way");
});

it("leaves what is being written alone when there was no answer", () => {
  write("task", "by the way");
  moveDraft("question", "task");
  expect(written("task")).toBe("by the way");
});

it("forgets everything at sign-out", () => {
  write("task", "mine");
  forgetKept();
  expect(written("task")).toBe("");
});
