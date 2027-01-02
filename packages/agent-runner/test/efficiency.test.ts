import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  ACTIVITY_THROTTLE,
  classifyTaskComplexity,
  EFFICIENCY_RULES,
  estimateTaskTokens,
  expandMcpToolGroups,
  recommendModelAndEffort,
  runFor,
  SCREENSHOT_POLICY,
  truncateTailWithSummary,
  waitsForPlan,
  type AgentContextPack,
  type AgentTuning,
} from "@nootion/shared";
import { buildCliInvocation, optimizeScreenshotsForSend, selectTaskToolGroups, summarizeToolOutput, testsIn } from "../src/index.js";

describe("Token & speed runner optimizations", () => {
  it("4) keeps tail errors/summary and writes sanitized full log file on truncation", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nootion-log-"));
    try {
      const filler = "✓ test/ok.test.ts (10 tests) 12ms\n".repeat(900);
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
    expect(complex.model).toBe("claude-opus-5-6");

    // Standard task on a new Claude agent defaults to Sonnet medium, NOT Opus medium.
    const standard = recommendModelAndEffort(
      tuning,
      { model: "", effort: "" },
      { title: "Add pagination to search endpoint", description: "Support cursor query param", priority: "medium" },
    );
    expect(standard.tier).toBe("standard");
    expect(standard.model).toBe("claude-sonnet-4-6");
    expect(standard.effort).toBe("medium");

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

    // Gemini CLI lists gemini-* models without effort suffixes: pro for complex/default, flash for simple.
    const gemini: AgentTuning = {
      model: true,
      efforts: [],
      models: [{ id: "gemini-3.5-flash" }, { id: "gemini-3.1-flash-lite" }, { id: "gemini-2.5-pro" }],
    };
    expect(recommendModelAndEffort(gemini, { model: "", effort: "" }, typo)).toMatchObject({ model: "gemini-3.5-flash", effort: "" });
    expect(recommendModelAndEffort(gemini, { model: "", effort: "" }, { title: "architecture refactor" })).toMatchObject({ model: "gemini-2.5-pro", effort: "" });
    expect(recommendModelAndEffort(gemini, { model: "", effort: "" }, { title: "Add a page" })).toMatchObject({ model: "gemini-2.5-pro", effort: "" });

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
    expect(selectTaskToolGroups({ ...pack, effectiveSpec: "Fix query_database for 数据库, not agent_wait" }, "review")).toEqual([
      "review",
      "memory",
      "rules_read",
      "rules_history",
      "schedule_list",
      "schedule_get",
      "schedule_runs",
      "query_database",
    ]);
    expect(selectTaskToolGroups({ ...pack, effectiveSpec: "Follow up on [Old Chat](/agents?project=p1&task=chat&chat=c-9)" }, "implement")).toEqual([
      "task",
      "memory",
      "rules",
      "schedules",
      "chat_list",
      "chat_read",
    ]);
    expect(groups).toEqual(["task", "memory", "rules", "schedules"]);
    const allowed = expandMcpToolGroups(groups)!;
    expect(allowed.size).toBe(32);
    expect(allowed.has("context_pack")).toBe(true);
    expect(allowed.has("project_memory")).toBe(true);
    expect(allowed.has("rules_read")).toBe(true);
    expect(allowed.has("rules_update")).toBe(true);
    expect(allowed.has("schedule_create")).toBe(true);
    expect(allowed.has("create_database")).toBe(false);
    expect(expandMcpToolGroups(["chats"])).toEqual(new Set(["chat_list", "chat_read", "chat_unarchive", "chat_delete"]));
    expect(expandMcpToolGroups(["rules"])).toEqual(new Set(["rules_read", "rules_update", "rules_history", "rules_restore"]));
    expect(expandMcpToolGroups(["schedules"])).toEqual(
      new Set(["schedule_list", "schedule_get", "schedule_create", "schedule_update", "schedule_pause", "schedule_resume", "schedule_cancel", "schedule_delete", "schedule_runs"]),
    );
  });

  it("10) enforces tiered testing in EFFICIENCY_RULES and extracts Tests:/测试： summary lines", () => {
    expect(EFFICIENCY_RULES).toContain("pnpm test:related");
    expect(EFFICIENCY_RULES).toMatch(/full suite is for a merge, a nightly run, or a person who asks/i);
    expect(testsIn("Done.\n测试：已跑 chat.test.ts、efficiency.test.ts（全部通过）；未跑全量测试。")).toBe(
      "已跑 chat.test.ts、efficiency.test.ts（全部通过）；未跑全量测试。",
    );
    expect(testsIn("Summary\n**Tests:** ran design.test.ts (23 passed); skipped full suite")).toBe(
      "ran design.test.ts (23 passed); skipped full suite",
    );
  });

  it("11) applies per-agent presets, task overrides, 5h-window downgrade/queueing, and task token estimates", () => {
    const tuning: AgentTuning = {
      model: true,
      models: [
        { id: "claude-opus-5-6", efforts: ["low", "medium", "high"] },
        { id: "claude-sonnet-4-6", efforts: ["low", "medium", "high"] },
        { id: "claude-haiku-4-5", efforts: ["low", "medium"] },
      ],
      efforts: ["low", "medium", "high"],
    };
    const now = new Date("2026-12-30T00:00:00Z");
    const agent = {
      model: "claude-sonnet-4-6",
      effort: "medium",
      tuning,
      presets: {
        simple: { model: "claude-haiku-4-5", effort: "low" },
        complex: { model: "claude-opus-5-6", effort: "high" },
      },
      plan: { at: now.toISOString(), windows: [{ name: "5h", minutes: 300, usedPercent: 40, resetsAt: null }] },
    };

    // Proofreading/translation uses simple preset; architecture uses complex preset; task override wins.
    const simpleRun = runFor(agent, { title: "翻译登录页文案", priority: "medium" }, now);
    expect(simpleRun).toMatchObject({ model: "claude-haiku-4-5", effort: "low", tier: "simple", saves: false });

    const complexRun = runFor(agent, { title: "重构并发队列架构", priority: "medium" }, now);
    expect(complexRun).toMatchObject({ model: "claude-opus-5-6", effort: "high", tier: "complex", saves: false });

    const overrideRun = runFor(agent, { title: "翻译登录页文案", model: "claude-sonnet-4-6", effort: "high" }, now);
    expect(overrideRun).toMatchObject({ model: "claude-sonnet-4-6", effort: "high" });

    // CLI invocation actually receives the resolved model/effort flags.
    const spec = buildCliInvocation(
      { kind: "claude-code", worktreePath: "/tmp/repo", tune: { model: simpleRun.model, effort: simpleRun.effort } } as never,
      "hello",
    );
    expect(spec.args).toContain("--model");
    expect(spec.args).toContain("claude-haiku-4-5");
    expect(spec.args).toContain("--effort");
    expect(spec.args).toContain("low");

    // 5h window <= 25% remaining (usedPercent >= 75) downgrades non-urgent tasks by one tier.
    const lowPlan = { at: now.toISOString(), windows: [{ name: "5h", minutes: 300, usedPercent: 80, resetsAt: null }] };
    const downgraded = runFor({ ...agent, plan: lowPlan }, { title: "重构并发队列架构", priority: "medium" }, now);
    expect(downgraded).toMatchObject({ model: "claude-sonnet-4-6", effort: "medium", tier: "standard", saves: true });
    // Urgent tasks are not downgraded.
    // The task, then the kind of work, then the agent's own setting, small work too; and nothing stays from the task before.
    const plain = { ...agent, presets: {} };
    expect(runFor(plain, { title: "x", model: "claude-opus-5-6", effort: "high" }, now)).toMatchObject({ model: "claude-opus-5-6", effort: "high" });
    for (const title of ["翻译登录页文案", "重构并发队列架构"]) expect(runFor(plain, { title }, now)).toMatchObject({ model: "claude-sonnet-4-6", effort: "medium", saves: false });
    const urgentRun = runFor({ ...agent, plan: lowPlan }, { title: "重构并发队列架构", priority: "urgent" }, now);
    expect(urgentRun).toMatchObject({ model: "claude-opus-5-6", effort: "high", tier: "complex", saves: false });

    // 5h window <= 10% remaining (usedPercent >= 90) queues non-urgent/non-high tasks.
    const criticalPlan = { at: now.toISOString(), windows: [{ name: "5h", minutes: 300, usedPercent: 92, resetsAt: null }] };
    expect(waitsForPlan({ plan: criticalPlan }, { priority: "medium" }, now)).toBe(true);
    expect(waitsForPlan({ plan: criticalPlan }, { priority: "low" }, now)).toBe(true);
    expect(waitsForPlan({ plan: criticalPlan }, { priority: "high" }, now)).toBe(false);
    expect(waitsForPlan({ plan: criticalPlan }, { priority: "urgent" }, now)).toBe(false);

    // Estimated task tokens: progress extrapolation >= 10%, tier baseline before 10%, null when done.
    expect(estimateTaskTokens({ title: "Feature", status: "in_progress", tokensUsed: 40_000, progressPercent: 50 })).toBe(80_000);
    expect(estimateTaskTokens({ title: "翻译文案", status: "todo", tokensUsed: 0, progressPercent: 0 })).toBe(35_000);
    expect(estimateTaskTokens({ title: "Done task", status: "done", tokensUsed: 50_000, progressPercent: 100 })).toBeNull();
  });
});
