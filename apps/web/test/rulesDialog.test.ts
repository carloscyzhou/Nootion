import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const src = fs.readFileSync(path.join(import.meta.dirname, "../src/agents/RulesDialog.tsx"), "utf8");

describe("RulesDialog", () => {
  it("reads and saves global and project rules from Nootion, with version and no settings fallback", () => {
    expect(src).toContain('`/rules?${qs.toString()}`');
    expect(src).toContain('spacePath(spaceId!, "/rules")');
    expect(src).toContain('mode: "replace"');
    expect(src).toContain("expectedVersion: base ?? snapshot.data?.version");
    expect(src).toContain('data: "rules-scope-global"');
    expect(src).toContain('data: "rules-scope-project"');
    expect(src).toContain('scope === "project"');
    expect(src).not.toContain('path: "/settings"');
    expect(src).not.toContain("settings.rules");
    expect(src).not.toContain("DESIGN.md");
    expect(src).not.toContain("AGENTS.md");
  });
});
