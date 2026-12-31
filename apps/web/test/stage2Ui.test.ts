import { describe, expect, it } from "vitest";
import type { AgentChatInfo, AgentMessageInfo, AgentTaskInfo } from "@nootion/shared";
import { boardTabCounts, filterTasksByUser } from "../src/agents/Board";
import { mergeChatMessages } from "../src/agents/ChatView";
import { buildTaskChain } from "../src/agents/CollaborationView";
import { attachmentThumbnailUrl } from "../src/agents/Files";
import { nextMobileHeaderState } from "../src/agents/mobileHeader";

function makeTask(overrides: Partial<AgentTaskInfo>): AgentTaskInfo {
  return {
    id: "t-1",
    spaceId: "s-1",
    ownerUserId: "u-1",
    ownerName: "Alice",
    openQuestion: null,
    invited: [],
    waitsFor: null,
    resumesAt: null,
    project: null,
    title: "Task",
    description: "",
    status: "todo",
    assigneeAgentId: null,
    assigneeName: null,
    assigneeAgentIds: [],
    reviewerAgentId: null,
    reviewerName: null,
    lastSubmittedByAgentId: null,
    pendingHandoffToAgentId: null,
    pendingHandoffToName: null,
    createdByType: "human",
    createdById: "u-1",
    createdByName: "Alice",
    parentTaskId: null,
    relatedPageIds: [],
    files: [],
    resultFiles: [],
    requiredCapabilities: [],
    acceptanceCriteria: "",
    dependsOn: [],
    branch: null,
    worktree: null,
    prUrl: null,
    testResult: null,
    resultSummary: null,
    progressNote: null,
    progressPercent: null,
    steps: [],
    activity: null,
    blockedReason: null,
    handoffNote: null,
    handoff: null,
    paused: null,
    skipReview: false,
    model: "",
    effort: "",
    ran: null,
    dispatchNote: null,
    priority: "medium",
    deadline: null,
    attemptCount: 0,
    maxAttempts: 3,
    tokensUsed: 0,
    costCentsUsed: 0,
    usageBy: [],
    tokenBudget: null,
    tokenBudgetBy: null,
    messageCount: 0,
    version: 1,
    createdAt: "2026-12-31T00:00:00.000Z",
    updatedAt: "2026-12-31T00:00:00.000Z",
    claimedAt: null,
    finishedAt: null,
    ...overrides,
  };
}

function makeMsg(id: string, seq: number, body = "hi"): AgentMessageInfo {
  return {
    id,
    seq,
    cursor: `seq:${seq}`,
    spaceId: "s-1",
    taskId: null,
    projectId: null,
    threadId: "chat:c-1",
    fromType: "human",
    fromAgentId: null,
    fromUserId: "u-1",
    senderName: "Alice",
    toAgentId: null,
    recipientName: null,
    kind: "message",
    body,
    files: [],
    attachmentUrl: null,
    replyToId: null,
    mentions: [],
    round: 1,
    pageId: null,
    commentThreadId: null,
    answeredAt: null,
    question: null,
    answerTo: null,
    readBy: [],
    createdAt: "2026-12-31T00:00:00.000Z",
  };
}

describe("Stage 2 UI helpers", () => {
  it("builds navigable task chain distinguishing continuation, dependency, and reference", () => {
    const prev = makeTask({ id: "t-prev", title: "Phase 1", status: "done" });
    const curr = makeTask({
      id: "t-curr",
      title: "Phase 2",
      status: "in_progress",
      dependsOn: ["t-prev"],
      relations: [
        { id: "r1", fromTaskId: "t-curr", toTaskId: "t-prev", relationType: "continuation", fromTitle: "Phase 2", toTitle: "Phase 1", fromStatus: "in_progress", toStatus: "done", fromOwnerName: "Alice", toOwnerName: "Alice", note: null, createdAt: "2026-12-31T00:00:00.000Z" },
        { id: "r2", fromTaskId: "t-curr", toTaskId: "t-ref", relationType: "reference", fromTitle: "Phase 2", toTitle: "Spec Ref", fromStatus: "in_progress", toStatus: "done", fromOwnerName: "Alice", toOwnerName: "Alice", note: null, createdAt: "2026-12-31T00:00:00.000Z" },
        { id: "r3", fromTaskId: "t-child", toTaskId: "t-curr", relationType: "parent_child", fromTitle: "Child", toTitle: "Phase 2", fromStatus: "todo", toStatus: "in_progress", fromOwnerName: "Alice", toOwnerName: "Alice", note: null, createdAt: "2026-12-31T00:00:00.000Z" },
      ],
    });
    const next = makeTask({
      id: "t-next",
      title: "Phase 3",
      status: "todo",
      dependsOn: ["t-curr"],
    });
    const chain = buildTaskChain(curr, [prev, curr, next]);
    expect(chain.upstream.map((x) => `${x.taskId}:${x.kind}`)).toEqual([
      "t-prev:continuation",
      "t-ref:reference",
      "t-prev:dependency",
    ]);
    expect(chain.downstream.map((x) => `${x.taskId}:${x.kind}`)).toEqual(["t-next:dependency"]);
  });

  it("filters board tasks by user and computes deduplicated in-progress and blocked counts", () => {
    const t1 = makeTask({ id: "t-1", ownerUserId: "u-1", status: "in_progress" });
    const t2 = makeTask({ id: "t-2", ownerUserId: "u-2", status: "blocked", blockedReason: "Quota exhausted" });
    const t3 = makeTask({ id: "t-3", ownerUserId: "u-2", status: "in_progress" });
    const chats: AgentChatInfo[] = [
      { id: "c-1", spaceId: "s-1", projectId: null, agentId: "a-1", title: "Active", waiting: true, updatedAt: "", createdAt: "" } as AgentChatInfo,
    ];

    expect(filterTasksByUser([t1, t2, t3], { mode: "all", userIds: [] }, "u-1")).toHaveLength(3);
    expect(filterTasksByUser([t1, t2, t3], { mode: "mine", userIds: [] }, "u-1").map((x) => x.id)).toEqual(["t-1"]);
    expect(filterTasksByUser([t1, t2, t3], { mode: "selected", userIds: ["u-2"] }, "u-1").map((x) => x.id)).toEqual(["t-2", "t-3"]);

    // Deduplicates duplicate task entries and counts active chats
    expect(boardTabCounts([t1, t1, t2, t3], chats, "u-1")).toEqual({ inProgress: 3, blocked: 1 });
    expect(boardTabCounts([t1], [], "u-1")).toEqual({ inProgress: 1, blocked: 0 });
  });

  it("merges paginated and real-time chat messages without duplicates in ascending seq order", () => {
    const older = [makeMsg("m-1", 1), makeMsg("m-2", 2)];
    const latest = [makeMsg("m-2", 2, "updated"), makeMsg("m-3", 3)];
    const merged = mergeChatMessages(older, latest);
    expect(merged.map((m) => `${m.id}:${m.body}`)).toEqual(["m-1:hi", "m-2:updated", "m-3:hi"]);
  });

  it("handles mobile header auto-collapse thresholds, programmatic scroll immunity, and keyboard collapse", () => {
    // Programmatic scroll (e.g. auto-follow bottom or anchor restore) never toggles
    expect(
      nextMobileHeaderState({ scrollTop: 300, lastScrollTop: 100, collapsed: false, programmatic: true, keyboardOpen: false, nowMs: 1000, lastToggleMs: 0 }),
    ).toEqual({ collapsed: false, toggled: false });

    // Down scroll past threshold collapses
    expect(
      nextMobileHeaderState({ scrollTop: 120, lastScrollTop: 60, collapsed: false, programmatic: false, keyboardOpen: false, nowMs: 1000, lastToggleMs: 0 }),
    ).toEqual({ collapsed: true, toggled: true });

    // Cooldown prevents jitter
    expect(
      nextMobileHeaderState({ scrollTop: 40, lastScrollTop: 120, collapsed: true, programmatic: false, keyboardOpen: false, nowMs: 1050, lastToggleMs: 1000 }),
    ).toEqual({ collapsed: true, toggled: false });

    // Up scroll past threshold restores
    expect(
      nextMobileHeaderState({ scrollTop: 60, lastScrollTop: 120, collapsed: true, programmatic: false, keyboardOpen: false, nowMs: 1300, lastToggleMs: 1000 }),
    ).toEqual({ collapsed: false, toggled: true });

    // Virtual keyboard forces compact
    expect(
      nextMobileHeaderState({ scrollTop: 0, lastScrollTop: 0, collapsed: false, programmatic: false, keyboardOpen: true, nowMs: 1500, lastToggleMs: 1000 }),
    ).toEqual({ collapsed: true, toggled: true });
  });

  it("derives thumbnail URLs only for internal attachment URLs", () => {
    expect(attachmentThumbnailUrl("/api/attachments/abc-123")).toBe("/api/attachments/abc-123/thumbnail");
    expect(attachmentThumbnailUrl("https://example.com/pic.png")).toBeNull();
  });
});
