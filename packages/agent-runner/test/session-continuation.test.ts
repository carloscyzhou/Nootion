import { describe, expect, it } from "vitest";
import { buildCliInvocation, buildResumePrompt } from "../src/adapters.js";
import {
  buildTaskRequirementsHeader,
  CliSessionMutex,
  resolveSessionContinuation,
} from "../src/session-continuation.js";
import type { TaskCompletionSummary } from "@nootion/shared";

const sampleSummary: TaskCompletionSummary = {
  summary: "Implemented auth middleware and token verification",
  keyDecisions: ["Use HS256 for internal tokens", "Reject expired tokens with 401"],
  filesChanged: ["apps/server/src/auth.ts", "apps/server/test/auth.test.ts"],
  commits: [{ id: "abc1234", title: "Add token verification" }],
  testResult: "12 passed",
  completedAt: "2026-12-31T00:00:00.000Z",
  round: 1,
};

describe("session-continuation", () => {
  it("reuses prior session in auto and reuse_session modes when available", () => {
    const mutex = new CliSessionMutex();
    const res = resolveSessionContinuation(
      {
        taskId: "task-1",
        mode: "auto",
        previousSessionId: "sess-a",
        previousAccountFingerprint: "acct-1",
        currentAccountFingerprint: "acct-1",
        completionSummary: sampleSummary,
      },
      mutex,
    );
    expect(res.reused).toBe(true);
    expect(res.sessionId).toBe("sess-a");
    expect(res.fallbackReason).toBeNull();
    expect(mutex.holderOf("sess-a")).toBe("task-1");

    mutex.release("sess-a", "task-1");
    const res2 = resolveSessionContinuation(
      {
        taskId: "task-2",
        mode: "reuse_session",
        previousSessionId: "sess-a",
        completionSummary: sampleSummary,
      },
      mutex,
    );
    expect(res2.reused).toBe(true);
    expect(res2.sessionId).toBe("sess-a");
  });

  it("starts a fresh session with structured recovery summary in new_session_summary mode", () => {
    const mutex = new CliSessionMutex();
    const res = resolveSessionContinuation(
      {
        taskId: "task-1",
        mode: "new_session_summary",
        previousSessionId: "sess-a",
        completionSummary: sampleSummary,
        handoffNote: "Continue with refresh token rotation",
      },
      mutex,
    );
    expect(res.reused).toBe(false);
    expect(res.sessionId).toBeNull();
    expect(res.fallbackReason).toBe("mode_new_session_summary");
    expect(res.recoveryContext).toContain("Implemented auth middleware");
    expect(res.recoveryContext).toContain("Use HS256 for internal tokens");
    expect(res.recoveryContext).toContain("abc1234 Add token verification");
    expect(res.recoveryContext).toContain("Continue with refresh token rotation");
  });

  it("enforces CLI session concurrency mutex and degrades second task to summary recovery", () => {
    const mutex = new CliSessionMutex();
    const first = resolveSessionContinuation(
      { taskId: "task-1", mode: "auto", previousSessionId: "sess-shared", completionSummary: sampleSummary },
      mutex,
    );
    expect(first.reused).toBe(true);

    const second = resolveSessionContinuation(
      { taskId: "task-2", mode: "reuse_session", previousSessionId: "sess-shared", completionSummary: sampleSummary },
      mutex,
    );
    expect(second.reused).toBe(false);
    expect(second.sessionId).toBeNull();
    expect(second.fallbackReason).toBe("session_busy");
    expect(second.recoveryContext).toContain("Implemented auth middleware");

    mutex.releaseTask("task-1");
    expect(mutex.isBusy("sess-shared")).toBe(false);
  });

  it("degrades on expired session or account switch", () => {
    const mutex = new CliSessionMutex();
    const expired = resolveSessionContinuation(
      {
        taskId: "task-1",
        mode: "auto",
        previousSessionId: "sess-old",
        sessionExpired: true,
        completionSummary: sampleSummary,
      },
      mutex,
    );
    expect(expired.reused).toBe(false);
    expect(expired.fallbackReason).toBe("session_expired");
    expect(expired.recoveryContext).toContain("12 passed");

    const switched = resolveSessionContinuation(
      {
        taskId: "task-2",
        mode: "reuse_session",
        previousSessionId: "sess-old",
        previousAccountFingerprint: "acct-alice",
        currentAccountFingerprint: "acct-bob",
        completionSummary: sampleSummary,
      },
      mutex,
    );
    expect(switched.reused).toBe(false);
    expect(switched.fallbackReason).toBe("account_switched");
    expect(switched.recoveryContext).toContain("apps/server/src/auth.ts");
  });

  it("always re-injects task requirements and acceptance criteria", () => {
    const header = buildTaskRequirementsHeader({
      id: "task-9",
      title: "Fix login redirect",
      description: "Preserve next param after OAuth callback",
      acceptanceCriteria: "- Redirects to original path\n- Rejects open redirects",
      currentRound: 2,
      recoveryContext: "## Prior Task Handoff Summary\nSummary: Round 1 done",
    });
    expect(header).toContain("Active Task [task-9] (Round 2): Fix login redirect");
    expect(header).toContain("Preserve next param after OAuth callback");
    expect(header).toContain("Rejects open redirects");
    expect(header).toContain("Prior Task Handoff Summary");
  });

  it("injects task description and acceptance criteria into CLI prompt when reusing a session while preserving feedback and files", () => {
    const uniqueDesc = "DESC_MARKER_94a78756_NEW_TASK";
    const uniqueAc = "AC_MARKER_94a78756_VERIFY_ALL";
    const input = {
      kind: "claude-code" as const,
      mode: "implement" as const,
      worktreePath: "/tmp/wt",
      branch: "agent/test/task-2",
      mcpUrl: "http://127.0.0.1:4100/mcp",
      agentToken: "tok-test",
      sessionId: "sess-source-1234",
      files: [{ name: "spec.png", path: "/tmp/wt/spec.png", from: "from the task" }],
      contextPack: {
        task: {
          id: "task-continued-2",
          title: "Continued Task",
          description: uniqueDesc,
          acceptanceCriteria: uniqueAc,
          currentRound: 2,
          handoffNote: "Rework reason: fix edge case",
        },
        discussionSummary: {
          totalMessages: 1,
          recentMessages: [{ kind: "review_result", senderName: "reviewer", body: "Latest feedback: check null case" }],
        },
        effectiveSpec: null,
        dependencies: [],
        linkedPages: [],
      },
    } as unknown as Parameters<typeof buildResumePrompt>[0];

    const prompt = buildResumePrompt(input);
    const spec = buildCliInvocation(input, prompt, "sess-source-1234");
    const delivered = spec.args.join("\n");
    expect(delivered).toContain(uniqueDesc);
    expect(delivered).toContain(uniqueAc);
    expect(delivered).toContain("Rework reason: fix edge case");
    expect(delivered).toContain("Latest feedback: check null case");
    expect(delivered).toContain("spec.png");
  });
});
