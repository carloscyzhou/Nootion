import type { TaskCompletionSummary, TaskContinuationMode } from "@nootion/shared";

export type SessionFallbackReason =
  | "mode_new_session_summary"
  | "no_previous_session"
  | "session_busy"
  | "session_expired"
  | "account_switched";

export interface SessionContinuationRequest {
  taskId: string;
  mode: TaskContinuationMode;
  previousSessionId?: string | null;
  previousAccountFingerprint?: string | null;
  currentAccountFingerprint?: string | null;
  sessionExpired?: boolean;
  completionSummary?: TaskCompletionSummary | null;
  handoffNote?: string | null;
}

export interface SessionContinuationDecision {
  /** Session ID to pass to the CLI adapter; null means start a fresh CLI session. */
  sessionId: string | null;
  /** True when reusing the prior CLI session directly. */
  reused: boolean;
  /** Why a new session was chosen instead of reusing (null when reused). */
  fallbackReason: SessionFallbackReason | null;
  /** Context block to inject when starting a new session from summary/handoff. */
  recoveryContext: string | null;
}

/**
 * In-process mutex guaranteeing that a single underlying CLI session is never
 * used concurrently by two different tasks.
 */
export class CliSessionMutex {
  private readonly holders = new Map<string, string>();

  isBusy(sessionId: string, forTaskId?: string): boolean {
    const holder = this.holders.get(sessionId);
    return holder !== undefined && holder !== forTaskId;
  }

  holderOf(sessionId: string): string | null {
    return this.holders.get(sessionId) ?? null;
  }

  acquire(sessionId: string, taskId: string): boolean {
    const holder = this.holders.get(sessionId);
    if (holder !== undefined && holder !== taskId) return false;
    this.holders.set(sessionId, taskId);
    return true;
  }

  release(sessionId: string, taskId: string): void {
    if (this.holders.get(sessionId) === taskId) {
      this.holders.delete(sessionId);
    }
  }

  releaseTask(taskId: string): void {
    for (const [sid, holder] of this.holders) {
      if (holder === taskId) this.holders.delete(sid);
    }
  }
}

/** Formats structured completion / handoff summary for recovery in a fresh CLI session. */
export function formatRecoveryContext(
  summary: TaskCompletionSummary | null | undefined,
  handoffNote?: string | null,
): string | null {
  const parts: string[] = [];
  if (summary) {
    parts.push("## Prior Task Handoff Summary");
    if (summary.summary) parts.push(`Summary: ${summary.summary}`);
    if (summary.keyDecisions.length) {
      parts.push("Key Decisions:");
      for (const d of summary.keyDecisions) parts.push(`- ${d}`);
    }
    if (summary.filesChanged.length) {
      parts.push(`Files Changed: ${summary.filesChanged.join(", ")}`);
    }
    if (summary.commits.length) {
      parts.push("Commits:");
      for (const c of summary.commits) parts.push(`- ${c.id} ${c.title}`);
    }
    if (summary.testResult) parts.push(`Last Test Result: ${summary.testResult}`);
  }
  if (handoffNote?.trim()) {
    parts.push(`Handoff Note: ${handoffNote.trim()}`);
  }
  return parts.length ? parts.join("\n") : null;
}

/**
 * Decides whether to reuse an existing CLI session or degrade to a fresh session
 * with structured summary recovery. Enforces session concurrency mutex and
 * account-switch safety.
 */
export function resolveSessionContinuation(
  req: SessionContinuationRequest,
  mutex: CliSessionMutex,
): SessionContinuationDecision {
  const recoveryContext = formatRecoveryContext(req.completionSummary, req.handoffNote);

  if (req.mode === "new_session_summary") {
    return { sessionId: null, reused: false, fallbackReason: "mode_new_session_summary", recoveryContext };
  }

  const prev = req.previousSessionId?.trim() || null;
  if (!prev) {
    return { sessionId: null, reused: false, fallbackReason: "no_previous_session", recoveryContext };
  }

  if (req.sessionExpired) {
    return { sessionId: null, reused: false, fallbackReason: "session_expired", recoveryContext };
  }

  if (
    req.previousAccountFingerprint &&
    req.currentAccountFingerprint &&
    req.previousAccountFingerprint !== req.currentAccountFingerprint
  ) {
    return { sessionId: null, reused: false, fallbackReason: "account_switched", recoveryContext };
  }

  if (!mutex.acquire(prev, req.taskId)) {
    return { sessionId: null, reused: false, fallbackReason: "session_busy", recoveryContext };
  }

  return { sessionId: prev, reused: true, fallbackReason: null, recoveryContext: null };
}

/** Always re-injects the active task's own requirements & acceptance criteria. */
export function buildTaskRequirementsHeader(task: {
  id: string;
  title: string;
  description: string;
  acceptanceCriteria: string;
  currentRound?: number;
  recoveryContext?: string | null;
}): string {
  const lines: string[] = [
    `# Active Task [${task.id}] (Round ${task.currentRound ?? 1}): ${task.title}`,
    "",
    "## Requirements",
    task.description || "(No description)",
    "",
    "## Acceptance Criteria",
    task.acceptanceCriteria || "(No acceptance criteria)",
  ];
  if (task.recoveryContext) {
    lines.push("", task.recoveryContext);
  }
  return lines.join("\n");
}
