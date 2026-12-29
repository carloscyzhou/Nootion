import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  ACTIVITY_THROTTLE,
  classifyTaskComplexity,
  expandMcpToolGroups,
  recommendModelAndEffort,
  SCREENSHOT_POLICY,
  truncateTailWithSummary,
  type AgentContextPack,
  type AgentTuning,
} from "@nootion/shared";
import { optimizeScreenshotsForSend, selectTaskToolGroups, summarizeToolOutput } from "../src/index.js";

describe("Token & speed runner optimizations", () => {
  it("4) keeps tail errors/summary and writes sanitized full log file on truncation", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nootion-log-"));
    try {
      const filler = "✓ test/ok.test.ts (10 tests) 12ms\n".repeat(120);
      const tailError =
        "Authorization: Bearer sk-secret1234567890\nFAIL test/broken.test.ts\nAssertionError: expected 1 to be 2\nTests  1 failed | 120 passed (121)\n";
      const fullOutput = `${filler}${tailError}`;

      const res = summarizeToolOutput(fullOutput, { logDir: tmpDir, callId: "call-vitest-1", cwd: tmpDir });
      expect(res.truncated).toBe(true);
      expect(res.text).toContain("AssertionError: expected 1 to be 2");
      expect(res.text).toContain("1 failed");
      expect(res.text).toContain("[REDACTED]");
      expect(res.text).not.toContain("sk-secret1234567890");
      expect(res.logFile).toBe("call-vitest-1.log");

      const saved = fs.readFileSync(path.join(tmpDir, res.logFile!), "utf8");
      expect(saved.length).toBeGreaterThan(2000);
      expect(saved).not.toContain("sk-secret1234567890");

      const helper = truncateTailWithSummary(fullOutput, 500);
      expect(helper.truncated).toBe(true);
      expect(helper.text).toContain("AssertionError");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("5) caps screenshots to SCREENSHOT_POLICY.maxPerSubmission while preserving non-image files", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nootion-shots-"));
    try {
      const files: string[] = [];
      for (let i = 1; i <= 9; i++) {
        const p = path.join(tmpDir, `shot-${i}.png`);
        fs.writeFileSync(p, Buffer.from("fake-png-bytes"));
        files.push(p);
      }
      const report = path.join(tmpDir, "report.md");
      fs.writeFileSync(report, "# Report\n");
      files.push(report);

      const res = optimizeScreenshotsForSend(files, { compress: false });
      expect(res.droppedImages).toBe(9 - SCREENSHOT_POLICY.maxPerSubmission);
      expect(res.paths.filter((p) => p.endsWith(".png"))).toHaveLength(SCREENSHOT_POLICY.maxPerSubmission);
      expect(res.paths).toContain(report);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("8) defaults routine activity aggregation interval to 45s (within 30-60s target)", () => {
    expect(ACTIVITY_THROTTLE.defaultIntervalMs).toBeGreaterThanOrEqual(30_000);
    expect(ACTIVITY_THROTTLE.defaultIntervalMs).toBeLessThanOrEqual(60_000);
  });

  it("9) tiers model & thinking effort by task complexity and respects explicit pins", () => {
    const tuning: AgentTuning = {
      model: true,
      models: [
        { id: "claude-opus-5-6", efforts: ["low", "medium", "high"] },
        { id: "claude-sonnet-4-6", efforts: ["low", "medium", "high"] },
        { id: "claude-haiku-4-5", efforts: ["low", "medium"] },
      ],
      efforts: ["low", "medium", "high"],
    };

    const simple = recommendModelAndEffort(
      tuning,
      { model: "", effort: "" },
      { title: "Fix typo in button label", description: "Minor copy fix in Chinese label", acceptanceCriteria: "- Fix label", priority: "low" },
    );
    expect(simple.tier).toBe("simple");
    expect(simple.effort).toBe("low");
    expect(simple.model).toBe("claude-haiku-4-5");

    const complex = recommendModelAndEffort(
      tuning,
      { model: "", effort: "" },
      {
        title: "Redesign multi-agent schema & concurrency architecture",
        description: "Full database migration and security audit across server and runner.".repeat(12),
        acceptanceCriteria: "- a\n- b\n- c\n- d\n- e",
        priority: "high",
        dependsOnCount: 2,
      },
    );
    expect(complex.tier).toBe("complex");
    expect(complex.effort).toBe("high");
    expect(complex.model).toBe("");

    // Explicit pin is honored
    const pinned = recommendModelAndEffort(
      tuning,
      { model: "claude-sonnet-4-6", effort: "medium" },
      { title: "Fix typo", description: "tiny", acceptanceCriteria: "- done", priority: "low" },
    );
    expect(pinned.model).toBe("claude-sonnet-4-6");
    expect(pinned.effort).toBe("medium");
    expect(pinned.overridden).toBe(false);

    // Antigravity has how hard it thinks in the name of the model: never a second time as an option.
    const split: AgentTuning = { model: true, efforts: ["low", "high"], models: [{ id: "gemini-4-flash", efforts: ["low", "high"], effortInId: true }] };
    const typo = { title: "Fix typo", priority: "low" };
    expect(recommendModelAndEffort(split, { model: "", effort: "" }, typo)).toMatchObject({ model: "gemini-4-flash-low", effort: "" });
    expect(recommendModelAndEffort(split, { model: "gemini-4-flash-high", effort: "" }, typo)).toMatchObject({
      model: "gemini-4-flash-high",
      effort: "",
      overridden: false,
    });
    expect(recommendModelAndEffort(split, { model: "", effort: "" }, { title: "Add a page" })).toMatchObject({ model: "", effort: "" });

    expect(classifyTaskComplexity({ title: "Review small PR", mode: "review", description: "Check 2 lines" }).effort).toBe("low");
  });

  it("1) selects minimal tool groups per task and expands them cleanly", () => {
    const pack = {
      securityBoundary: "",
      rules: "",
      generatedAt: new Date().toISOString(),
      task: {
        title: "Fix button spacing",
        description: "Adjust padding in Board.tsx",
        acceptanceCriteria: "- Looks clean",
      } as never,
      dependencies: [],
      relatedPages: [],
      discussionSummary: { totalMessages: 0, maxRoundsSeen: 0, maxThreadRounds: 10, latestReviewFeedback: null, openQuestions: [], recentMessages: [] },
    } satisfies AgentContextPack;
    const groups = selectTaskToolGroups(pack, "implement");
    // One it names comes alone, not with its whole group.
    expect(selectTaskToolGroups({ ...pack, effectiveSpec: "Fix query_database for 数据库, not agent_wait" }, "review")).toEqual(["review", "memory", "query_database"]);
    expect(groups).toEqual(["task", "memory"]);
    const allowed = expandMcpToolGroups(groups)!;
    expect(allowed.size).toBe(17);
    expect(allowed.has("context_pack")).toBe(true);
    expect(allowed.has("create_database")).toBe(false);
  });
});
