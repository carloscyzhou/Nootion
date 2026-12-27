import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { AgentContextPack } from "@nootion/shared";
import { chooseProject } from "../src/projects.js";
import { launchAgent, systemdUnit } from "../src/service.js";
import {
  buildAgentPrompt,
  buildCliInvocation,
  formatStructuredResultSummary,
  inspectWorktreeChanges,
  isPathInsideWorktree,
  parseCliUsageAndOutput,
  prepareTaskWorktree,
  removeTaskWorktree,
  validateCommandPolicy,
} from "../src/index.js";

const sampleContextPack: AgentContextPack = {
  securityBoundary: "SECURITY BOUNDARY",
  rules: "",
  generatedAt: new Date().toISOString(),
  task: {
    id: "11111111-2222-3333-4444-555555555555",
    spaceId: "space-1",
    project: null,
    title: "Export page to Markdown",
    description: "Implement markdown export endpoint.",
    status: "in_progress",
    assigneeAgentIds: [],
    assigneeAgentId: "agent-1",
    assigneeName: "codex-1",
    reviewerAgentId: null,
    reviewerName: null,
    waitsForLead: false,
    lastSubmittedByAgentId: null,
    pendingHandoffToAgentId: null,
    pendingHandoffToName: null,
    createdByType: "agent",
    createdById: "lead-1",
    createdByName: "claude-lead",
    parentTaskId: null,
    relatedPageIds: [],
    requiredCapabilities: ["backend"],
    acceptanceCriteria: "- [ ] Exports clean CommonMark\n- [ ] Passes unit tests",
    dependsOn: [],
    branch: "agent/codex-1/task-11111111",
    worktree: "/tmp/wt",
    prUrl: null,
    testResult: null,
    resultSummary: null,
    progressNote: null,
    progressPercent: 20,
    blockedReason: null,
    handoffNote: null,
    priority: "high",
    deadline: null,
    attemptCount: 0,
    maxAttempts: 3,
    tokensUsed: 0,
    costCentsUsed: 0,
    tokenBudget: null,
    messageCount: 0,
    version: 1,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    claimedAt: new Date().toISOString(),
    finishedAt: null,
  },
  dependencies: [],
  relatedPages: [],
  discussionSummary: {
    totalMessages: 0,
    maxRoundsSeen: 0,
    maxThreadRounds: 10,
    latestReviewFeedback: null,
    openQuestions: [],
    recentMessages: [],
  },
};

describe("@nootion/agent-runner security, CLI adapters, and git worktree isolation", () => {
  it("blocks dangerous commands and protected branch pushes, and flags unknown binaries for human approval", () => {
    expect(validateCommandPolicy("rm -rf /")).toMatchObject({ allowed: false, needsHumanApproval: false });
    expect(validateCommandPolicy("git push --force origin feat")).toMatchObject({ allowed: false, needsHumanApproval: false });
    expect(validateCommandPolicy("git push origin main")).toMatchObject({ allowed: false, needsHumanApproval: false });
    expect(validateCommandPolicy("sqlite3 app.db 'DROP TABLE pages'")).toMatchObject({
      allowed: false,
      needsHumanApproval: false,
    });
    expect(validateCommandPolicy("terraform apply")).toMatchObject({
      allowed: false,
      needsHumanApproval: true,
    });
    expect(validateCommandPolicy("pnpm test")).toEqual({ allowed: true, needsHumanApproval: false });
    expect(validateCommandPolicy("git checkout -b agent/codex-1/task-1")).toEqual({ allowed: true, needsHumanApproval: false });
  });

  it("confines file paths strictly inside the assigned git worktree", () => {
    expect(isPathInsideWorktree("/tmp/wt/agent-1", "src/index.ts")).toBe(true);
    expect(isPathInsideWorktree("/tmp/wt/agent-1", "../other-agent/secret.txt")).toBe(false);
    expect(isPathInsideWorktree("/tmp/wt/agent-1", "/etc/passwd")).toBe(false);
  });

  it("builds headless CLI invocations for Codex, Claude Code, and Antigravity (agy) and parses usage", () => {
    const prompt = buildAgentPrompt({
      kind: "codex",
      mode: "implement",
      worktreePath: "/tmp/wt",
      branch: "agent/codex-1/task-1",
      mcpUrl: "http://localhost:3000/mcp",
      agentToken: "nta_secret",
      contextPack: sampleContextPack,
    });
    expect(prompt).toContain("SECURITY BOUNDARY");
    expect(prompt).toContain("Export page to Markdown");

    const codexSpec = buildCliInvocation(
      {
        kind: "codex",
        mode: "implement",
        worktreePath: "/tmp/wt",
        branch: "agent/codex-1/task-1",
        mcpUrl: "http://localhost:3000/mcp",
        agentToken: "nta_secret",
        contextPack: sampleContextPack,
      },
      prompt,
    );
    expect(codexSpec.binary).toBe("codex");
    expect(codexSpec.args.slice(0, 3)).toEqual(["exec", "--cd", "/tmp/wt"]);

    const claudeSpec = buildCliInvocation(
      {
        kind: "claude-code",
        mode: "implement",
        worktreePath: "/tmp/wt",
        branch: "agent/claude-1/task-1",
        mcpUrl: "http://localhost:3000/mcp",
        agentToken: "nta_secret",
        contextPack: sampleContextPack,
      },
      prompt,
    );
    expect(claudeSpec.binary).toBe("claude");
    expect(claudeSpec.args[0]).toBe("-p");
    expect(claudeSpec.args).toContain("--allowedTools");

    const agySpec = buildCliInvocation(
      {
        kind: "antigravity",
        mode: "review",
        worktreePath: "/tmp/wt",
        branch: "agent/agy-1/task-1",
        mcpUrl: "http://localhost:3000/mcp",
        agentToken: "nta_secret",
        contextPack: sampleContextPack,
      },
      prompt,
    );
    expect(agySpec.binary).toBe("agy");
    expect(agySpec.args[0]).toBe("-p");

    const parsed = parseCliUsageAndOutput(
      JSON.stringify({
        result: 'Reviewed diff carefully.\n{"verdict":"approve","comment":"Clean implementation and passing tests."}',
        usage: { input_tokens: 1200, output_tokens: 350 },
        total_cost_usd: 0.04,
      }),
    );
    expect(parsed.tokensUsed).toBe(1550);
    expect(parsed.costCentsUsed).toBe(4);
    expect(parsed.reviewVerdict).toBe("approve");
    expect(parsed.reviewComment).toBe("Clean implementation and passing tests.");
  });

  it("creates isolated git worktrees and branches per task and inspects changed files cleanly", () => {
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "nootion-wt-test-"));
    execFileSync("git", ["init", "-b", "main"], { cwd: repoDir });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, "README.md"), "# Demo\n");
    execFileSync("git", ["add", "."], { cwd: repoDir });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir });

    expect(() =>
      prepareTaskWorktree({
        repoDir,
        agentName: "codex-1",
        taskId: "task-abc",
        existingBranch: "main",
      }),
    ).toThrow(/protected branch/);

    const wt1 = prepareTaskWorktree({ repoDir, agentName: "codex-1", taskId: "task-11111111" });
    const wt2 = prepareTaskWorktree({ repoDir, agentName: "agy-1", taskId: "task-22222222" });
    expect(wt1.branch).not.toBe(wt2.branch);
    expect(wt1.worktreePath).not.toBe(wt2.worktreePath);

    fs.writeFileSync(path.join(wt1.worktreePath, "export.ts"), "export const md = () => '';\n");
    execFileSync("git", ["add", "export.ts"], { cwd: wt1.worktreePath });
    execFileSync("git", ["commit", "-m", "add export"], { cwd: wt1.worktreePath });

    const info = inspectWorktreeChanges(wt1.worktreePath, wt1.baseCommit);
    expect(info.branch).toBe(wt1.branch);
    expect(info.changedFiles).toEqual(["export.ts"]);

    const summary = formatStructuredResultSummary({
      whatWasDone: "Added Markdown export helper.",
      changedFiles: info.changedFiles,
      testSummary: "4 passed",
    });
    expect(summary).toContain("### What was done");
    expect(summary).toContain("`export.ts`");

    removeTaskWorktree(repoDir, wt1.worktreePath);
    removeTaskWorktree(repoDir, wt2.worktreePath);
  });

  it("asks for no folder: the repository chosen, a space's own, else a folder of its own", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "nootion-home-"));
    try {
      const own = path.join(home, "Nootion");
      expect(chooseProject({ home })("space")).toBe(own);
      expect(fs.existsSync(path.join(own, ".git"))).toBe(true);
      const code = path.join(home, "code");
      fs.mkdirSync(code);
      expect(() => chooseProject({ home, repo: code })).toThrow();
      execFileSync("git", ["init"], { cwd: code, stdio: "ignore" });
      expect(chooseProject({ home, repo: code, space: "s" })("s")).toBe(code);
      expect(chooseProject({ home })("other")).toBe(own);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("starts at login with paths and a PATH of any characters", () => {
    const plist = launchAgent("/Users/a & b", "/opt/node", "/bin:/x<y");
    expect(plist).toContain("<string>/Users/a &amp; b/.nootion/runner.mjs</string>");
    expect(plist).toContain("/bin:/x&lt;y");
    expect(systemdUnit("/home/a b", "/opt/node", '/bin:/50%"')).toContain('Environment="PATH=/bin:/50%%\\""');
  });
});
