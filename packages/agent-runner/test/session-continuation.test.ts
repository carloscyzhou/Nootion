import { describe, expect, it } from "vitest";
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
});
