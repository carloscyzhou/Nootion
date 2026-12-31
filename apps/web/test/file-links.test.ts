import { describe, expect, it } from "vitest";
import { parseFileLink, wholePath } from "../src/agents/fileLinks";

describe("parseFileLink", () => {
  it("parses relative file paths with optional line and range suffixes", () => {
    expect(parseFileLink("apps/web/src/agents/ChatView.tsx")).toEqual({ path: "apps/web/src/agents/ChatView.tsx" });
    expect(parseFileLink("apps/web/src/agents/ChatView.tsx:42")).toEqual({ path: "apps/web/src/agents/ChatView.tsx", line: 42 });
    expect(parseFileLink("apps/web/src/agents/ChatView.tsx:10-20")).toEqual({ path: "apps/web/src/agents/ChatView.tsx", line: 10, endLine: 20 });
    expect(parseFileLink("packages/agent-runner/src/runner.ts#L1138-L1154")).toEqual({
      path: "packages/agent-runner/src/runner.ts",
      line: 1138,
      endLine: 1154,
    });
    expect(parseFileLink("DESIGN.md:15")).toEqual({ path: "DESIGN.md", line: 15 });
    expect(parseFileLink("file:///Users/carlos/GitHub/Nootion/DESIGN.md#L12-L24")).toEqual({
      path: "/Users/carlos/GitHub/Nootion/DESIGN.md",
      line: 12,
      endLine: 24,
    });
  });

  it("rejects web URLs, dates, ratios, scoped packages, and traversal", () => {
    expect(parseFileLink("https://example.com/a/b.ts")).toBeNull();
    expect(parseFileLink("2026/12/30")).toBeNull();
    expect(parseFileLink("@nootion/shared")).toBeNull();
    expect(parseFileLink("../secret.ts")).toBeNull();
    expect(parseFileLink("3/5")).toBeNull();
  });
});

it("finds a file named from inside its package, unless several end so", () => {
  const files = ["apps/web/test/design.test.ts", "apps/web/test/agents.test.ts", "apps/server/test/agents.test.ts", "README.md"];
  expect(wholePath(files, "test/design.test.ts")).toBe("apps/web/test/design.test.ts");
  expect(wholePath(files, "test/agents.test.ts")).toBe("test/agents.test.ts");
  expect(wholePath(files, "README.md")).toBe("README.md");
  expect(wholePath(["apps/web/test/design.test.ts", "README.md"], "/Users/carlos/.nootion/accounts/codex/repos/Nootion/apps/web/test/design.test.ts")).toBe(
    "apps/web/test/design.test.ts",
  );
});
