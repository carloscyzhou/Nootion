import { describe, expect, it } from "vitest";
import { choicesComplete, choicesOf, formatChoiceAnswers, pendingChoices, readAgentChoices, visibleChoiceBody } from "@nootion/shared";

describe("agent choice cards", () => {
  it("reads a multi-question block and the older single question, and hides the JSON", () => {
    const multi = readAgentChoices('Two picks.\n```json\n{"questions":[{"id":"curve","question":"Which curve?","options":[{"label":"Token","recommended":true},"Quota"]}]}\n```');
    expect(multi).toMatchObject({
      text: "Two picks.",
      questions: [{ id: "curve", question: "Which curve?", options: [{ label: "Token", recommended: true }, { label: "Quota" }], allowCustom: true }],
    });
    const single = readAgentChoices('{"question":"Use A or B?","options":["A","B"],"recommended":"A","default_action":"Take A"}');
    expect(single?.questions[0]).toMatchObject({ question: "Use A or B?", options: [{ label: "A", recommended: true }, { label: "B" }] });
    expect(single?.defaultAction).toBe("Take A");
    expect(visibleChoiceBody('Hello\n```json\n{"questions":[{"question":"Go?","options":["Yes"]}]}\n```')).toBe("Hello");
    expect(visibleChoiceBody("Just text")).toBe("Just text");
  });

  it("finds the latest unanswered card and formats the answers", () => {
    const questions = choicesOf({
      body: "Which colour?",
      kind: "question",
      question: { options: ["Red", "Blue"], recommended: "Red" },
    });
    expect(questions?.[0]?.options[0]).toMatchObject({ label: "Red", recommended: true });
    const pending = pendingChoices([
      { id: "1", fromType: "human", body: "Hi" },
      { id: "2", fromType: "agent", body: "Pick", choices: questions },
    ]);
    expect(pending?.message.id).toBe("2");
    expect(pendingChoices([{ id: "2", fromType: "agent", body: "Pick", choices: questions }, { id: "3", fromType: "human", body: "Red" }])).toBeNull();
    const answers = { q1: { selected: ["Red"], custom: "matte" } };
    expect(choicesComplete(questions!, answers)).toBe(true);
    expect(formatChoiceAnswers(questions!, answers)).toContain("Red — matte");
  });
});
