import { describe, expect, it } from "vitest";
import type { AgentChatInfo, AgentMessageInfo, AgentTaskInfo } from "@nootion/shared";
import { boardTabCounts, filterTasksByUser } from "../src/agents/Board";
import { chatTaskList, mergeChatMessages, reconcileChatWindow } from "../src/agents/ChatView";
import { buildTaskChain } from "../src/agents/CollaborationView";
import { attachmentThumbnailUrl } from "../src/agents/Files";
import { chatScrollPosition, nextMobileHeaderState } from "../src/agents/mobileHeader";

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
  it("builds the task chain from tasks that reused the same CLI conversation", () => {
    const prev = makeTask({
      id: "t-prev",
      title: "Phase 1",
      status: "done",
      cliSessionId: "sess-1",
      cliSessionAccount: "acct-1",
      claimedAt: "2026-12-31T01:00:00.000Z",
    });
    const curr = makeTask({
      id: "t-curr",
      title: "Phase 2",
      status: "in_progress",
      cliSessionId: "sess-1",
      cliSessionAccount: "acct-1",
      claimedAt: "2026-12-31T02:00:00.000Z",
      dependsOn: ["t-other"],
    });
    const next = makeTask({
      id: "t-next",
      title: "Phase 3",
      status: "todo",
      cliSessionId: "sess-1",
      cliSessionAccount: "acct-1",
      claimedAt: "2026-12-31T03:00:00.000Z",
    });
    const otherSession = makeTask({
      id: "t-other",
      title: "Unrelated",
      status: "done",
      cliSessionId: "sess-2",
      cliSessionAccount: "acct-1",
    });
    const otherAccount = makeTask({
      id: "t-account",
      title: "Other account",
      status: "done",
      cliSessionId: "sess-1",
      cliSessionAccount: "acct-2",
    });
    expect(buildTaskChain(curr, [prev, curr, next, otherSession, otherAccount]).map((x) => x.taskId)).toEqual(["t-prev", "t-curr", "t-next"]);
    expect(buildTaskChain(makeTask({ id: "t-none", cliSessionId: null }), [prev, curr])).toEqual([]);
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

  it("reconciles latest window to reflect withdrawals, updates, and >30 message bridges without gaps", () => {
    const prev = {
      messages: [makeMsg("m-1", 1, "old1"), makeMsg("m-2", 2, "old2"), makeMsg("m-3", 3, "withdrawn"), makeMsg("m-4", 4, "orig")],
      tasks: {},
      hasMore: true,
      oldestSeq: 1,
      latestSeq: 4,
      nextBeforeSeq: 1,
    };
    const latest = {
      messages: [makeMsg("m-2", 2, "old2"), { ...makeMsg("m-4", 4, "answered"), answeredAt: "2026-12-31T00:00:00Z" }, makeMsg("m-5", 5, "new")],
      tasks: {},
      hasMore: true,
      oldestSeq: 2,
      latestSeq: 5,
      nextBeforeSeq: 2,
    };
    const rec = reconcileChatWindow(prev, latest);
    expect(rec.messages.map((m) => `${m.id}:${m.body}`)).toEqual(["m-1:old1", "m-2:old2", "m-4:answered", "m-5:new"]);
    expect(rec.messages.find((m) => m.id === "m-4")?.answeredAt).toBe("2026-12-31T00:00:00Z");
    expect(rec.hasMore).toBe(true);
    expect(rec.oldestSeq).toBe(1);
    expect(rec.latestSeq).toBe(5);
  });

  it("keeps the clamped chat bottom through successive header resizes and elastic rebound", () => {
    const box = { scrollHeight: 1600, clientHeight: 640, scrollTop: 960 };
    expect(chatScrollPosition(box, 600)).toBe(960);
    expect(chatScrollPosition({ ...box, clientHeight: 676, scrollTop: 924 }, 640)).toBe(924);
    expect([960, 1002, 960, 936].map((scrollTop) => chatScrollPosition({ ...box, scrollTop }))).toEqual([960, 960, 960, 936]);
    expect(chatScrollPosition({ ...box, clientHeight: 600 }, 640, true)).toBe(1000);
    expect(chatScrollPosition({ ...box, clientHeight: 600, scrollTop: 936 }, 640, false)).toBe(976);
    expect(chatScrollPosition({ ...box, scrollTop: 500 }, 600)).toBe(460);
    expect(chatScrollPosition({ ...box, scrollHeight: 500 })).toBe(0);
  });

  it("handles mobile header auto-collapse thresholds, cumulative slow scroll, programmatic scroll immunity, and keyboard collapse", () => {
    // Programmatic scroll (e.g. auto-follow bottom or anchor restore) never toggles
    expect(
      nextMobileHeaderState({ scrollTop: 300, lastScrollTop: 100, collapsed: false, programmatic: true, keyboardOpen: false, nowMs: 1000, lastToggleMs: 0 }),
    ).toMatchObject({ collapsed: false, toggled: false });

    // Down scroll past threshold collapses
    expect(
      nextMobileHeaderState({ scrollTop: 120, lastScrollTop: 60, collapsed: false, programmatic: false, keyboardOpen: false, nowMs: 1000, lastToggleMs: 0 }),
    ).toMatchObject({ collapsed: true, toggled: true });

    // Cumulative slow scroll (10px steps) collapses once cumulative >= 28px
    let collapsed = false;
    let last = 20;
    let anchor = 20;
    let dir: "down" | "up" | null = null;
    for (const top of [30, 40, 50]) {
      const r = nextMobileHeaderState({
        scrollTop: top,
        lastScrollTop: last,
        anchorScrollTop: anchor,
        direction: dir,
        collapsed,
        programmatic: false,
        keyboardOpen: false,
        nowMs: 2000,
        lastToggleMs: 0,
      });
      collapsed = r.collapsed;
      last = top;
      anchor = r.anchorScrollTop;
      dir = r.direction;
    }
    expect(collapsed).toBe(true);

    // Cooldown prevents jitter
    expect(
      nextMobileHeaderState({ scrollTop: 40, lastScrollTop: 120, collapsed: true, programmatic: false, keyboardOpen: false, nowMs: 1050, lastToggleMs: 1000 }),
    ).toMatchObject({ collapsed: true, toggled: false });

    // Up scroll past threshold restores
    expect(
      nextMobileHeaderState({ scrollTop: 60, lastScrollTop: 120, collapsed: true, programmatic: false, keyboardOpen: false, nowMs: 1300, lastToggleMs: 1000 }),
    ).toMatchObject({ collapsed: false, toggled: true });

    // Virtual keyboard forces compact
    expect(
      nextMobileHeaderState({ scrollTop: 0, lastScrollTop: 0, collapsed: false, programmatic: false, keyboardOpen: true, nowMs: 1500, lastToggleMs: 1000 }),
    ).toMatchObject({ collapsed: true, toggled: true });

    // Content that would fit once the header is gone (here 260px over) must not collapse: nothing would be left to scroll back up.
    expect(
      nextMobileHeaderState({
        scrollTop: 80,
        lastScrollTop: 20,
        collapsed: false,
        programmatic: false,
        keyboardOpen: false,
        nowMs: 2000,
        lastToggleMs: 0,
        scrollHeight: 960,
        clientHeight: 700,
      }),
    ).toMatchObject({ collapsed: false, toggled: false });
  });

  it("includes allTasks and older-page tasks in chatTaskList even before older pages load", () => {
    const tOld = makeTask({ id: "t-old", status: "in_progress", updatedAt: "2026-12-31T01:00:00Z" });
    const tNew = makeTask({ id: "t-new", status: "todo", updatedAt: "2026-12-31T02:00:00Z" });
    const list = chatTaskList({ "msg-new": [tNew] }, [], [tOld, tNew]);
    expect(list.map((x) => x.id)).toEqual(["t-new", "t-old"]);
  });

  it("derives thumbnail URLs only for internal attachment URLs", () => {
    expect(attachmentThumbnailUrl("/api/attachments/abc-123")).toBe("/api/attachments/abc-123/thumbnail");
    expect(attachmentThumbnailUrl("https://example.com/pic.png")).toBeNull();
  });
});
