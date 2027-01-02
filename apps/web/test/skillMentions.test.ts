import { describe, expect, it } from "vitest";
import {
  extractReferencedSkillIds,
  formatRequestedSkills,
  formatSkillMention,
  skillMatchesQuery,
} from "@nootion/shared";

const skill = {
  id: "11111111-2222-3333-4444-555555555555",
  name: "Code Review",
  description: "Review diffs carefully",
  tags: ["review", "quality"],
};

describe("skill mentions", () => {
  it("matches installed skills by name, description or tag, and reads @ links", () => {
    expect(skillMatchesQuery(skill, "")).toBe(true);
    expect(skillMatchesQuery(skill, "review")).toBe(true);
    expect(skillMatchesQuery(skill, "diffs")).toBe(true);
    expect(skillMatchesQuery(skill, "quality")).toBe(true);
    expect(skillMatchesQuery(skill, "deploy")).toBe(false);
    expect(formatSkillMention(skill)).toBe(`[Code Review](/skills/${skill.id})`);
    expect(extractReferencedSkillIds(`请按 ${formatSkillMention(skill)} 和 ${formatSkillMention(skill)} 做`)).toEqual([skill.id]);
    expect(extractReferencedSkillIds("![x](/skills/abc) [Board](/agents?task=board)")).toEqual([]);
  });

  it("hands named skills to the executing prompt", () => {
    const lines = formatRequestedSkills([
      { id: skill.id, name: skill.name, description: skill.description, instructions: "Check tests.", truncated: true },
    ]);
    expect(lines.join("\n")).toContain("Skills named for this turn");
    expect(lines.join("\n")).toContain("Check tests.");
    expect(lines.join("\n")).toContain("skill_get");
  });
});
