import { describe, expect, it } from "vitest";
import type { AgentChatInfo, AgentInfo, AgentMessageInfo, AgentTaskInfo } from "@nootion/shared";
import { boardTabCounts, filterTasksByUser, isAtWork } from "../src/agents/Board";
import { chatScopeRedirect, chatTaskList, chatsForView, mergeChatMessages, reconcileChatWindow, splitChatTasks } from "../src/agents/ChatView";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildTaskChain, executorPeople, initiatorPeople, reviewerPeople } from "../src/agents/CollaborationView";
import { stepsAfter } from "../src/agents/TaskCollabPane";
import { stepsFromPlan, toolsForRound, toolsInWindow } from "../src/agents/ToolLog";
import { attachmentThumbnailUrl } from "../src/agents/Files";
import { chatScrollPosition, nextMobileHeaderState, readMobileViewport } from "../src/agents/mobileHeader";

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

  it("keeps the board user filter compact and scopes chat lists to the current project or unscoped chats", () => {
    const board = readFileSync(join(import.meta.dirname, "../src/agents/Board.tsx"), "utf8");
    expect(board).toContain("data-board-user-filter");
    expect(board).toContain("mb-2 flex h-10");
    expect(board).toContain("pt-1.5 pb-3");
    const projectChat = { id: "c-p", projectId: "p-1" } as AgentChatInfo;
    const looseChat = { id: "c-l", projectId: null } as AgentChatInfo;
    const archivedProjectChat = { id: "c-a", projectId: "p-old" } as AgentChatInfo;
    expect(chatsForView([projectChat, looseChat, archivedProjectChat], "p-1").map((c) => c.id)).toEqual(["c-p"]);
    expect(chatsForView([projectChat, looseChat, archivedProjectChat], null).map((c) => c.id)).toEqual(["c-p", "c-l", "c-a"]);
    expect(chatsForView([projectChat, looseChat, archivedProjectChat], "p-old").map((c) => c.id)).toEqual(["c-a"]);
    const own = { id: "c-own", projectId: "p-1", agentId: "a-1" } as AgentChatInfo;
    expect(chatsForView([own, looseChat, archivedProjectChat], null, ["a-1"]).map((c) => c.id)).toEqual(["c-own"]);
    expect(chatsForView([own, looseChat, archivedProjectChat], "p-1", ["a-1"], "c-l").map((c) => c.id)).toEqual(["c-own"]);
    const chatView = readFileSync(join(import.meta.dirname, "../src/agents/ChatView.tsx"), "utf8");
    const agentsPage = readFileSync(join(import.meta.dirname, "../src/agents/AgentsPage.tsx"), "utf8");
    expect(chatView).not.toContain("openedChat && !scopedChats.some");
    expect(chatView).toContain("chatScopeRedirect");
    expect(agentsPage).toContain(".filter((c) => !c.projectId)");
    expect(agentsPage).not.toContain("!c.projectId || !activeProjectIds.has(c.projectId)");
    expect(agentsPage).toContain("data-archived-projects");
    expect(agentsPage).toContain("openConversation(c.projectId, c.id)");
  });

  it("keeps a task at work while a question put to its own agent is open, not while that agent waits for others", () => {
    const asked = (askedAgentId: string | null) => ({ question: { askedAgentId } }) as AgentTaskInfo["openQuestion"];
    const at = (openQuestion: AgentTaskInfo["openQuestion"]) => isAtWork(makeTask({ status: "in_progress", assigneeAgentId: "worker", openQuestion }));
    expect([at(null), at(asked("worker")), at(asked("lead")), at(asked(null))]).toEqual([true, true, false, false]);
  });

  it("sends a cross-project chat link to that chat's project and keeps archived project chats reachable", () => {
    expect(chatScopeRedirect({ projectId: "p-2" }, "p-1")).toBe("p-2");
    expect(chatScopeRedirect({ projectId: "p-1" }, "p-1")).toBeUndefined();
    expect(chatScopeRedirect({ projectId: "p-old" }, null)).toBeUndefined();
    expect(chatScopeRedirect({ projectId: null }, "p-1")).toBeNull();
    expect(chatScopeRedirect({ projectId: null }, null)).toBeUndefined();
    expect(chatScopeRedirect(undefined, "p-1")).toBeUndefined();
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

    // A short upward swipe stays collapsed when the chat asks for a longer pull.
    expect(
      nextMobileHeaderState({ scrollTop: 60, lastScrollTop: 120, collapsed: true, programmatic: false, keyboardOpen: false, nowMs: 1300, lastToggleMs: 1000, upThreshold: 96 }),
    ).toMatchObject({ collapsed: true, toggled: false });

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

  it("locks mobile viewport to visualViewport height/offset on keyboard open or iOS Safari pan, and skips desktop/pinch-zoom", () => {
    // Desktop stays unlocked
    expect(
      readMobileViewport({ innerWidth: 1440, innerHeight: 900, visualHeight: 900, visualOffsetTop: 0, scale: 1, baselineHeight: 900 }),
    ).toMatchObject({ locked: false, keyboardOpen: false, top: 0 });

    // Mobile idle stays unlocked
    expect(
      readMobileViewport({ innerWidth: 390, innerHeight: 844, visualHeight: 844, visualOffsetTop: 0, scale: 1, baselineHeight: 844 }),
    ).toMatchObject({ locked: false, keyboardOpen: false, height: 844, top: 0 });

    // iOS Safari keyboard shrinks visualViewport and pans offsetTop
    expect(
      readMobileViewport({ innerWidth: 390, innerHeight: 844, visualHeight: 440, visualOffsetTop: 260, scale: 1, baselineHeight: 844 }),
    ).toMatchObject({ locked: true, keyboardOpen: true, height: 440, top: 260 });

    // Android Chrome interactive-widget shrinks innerHeight alongside visualHeight; baseline keeps keyboard detection working
    expect(
      readMobileViewport({ innerWidth: 390, innerHeight: 460, visualHeight: 460, visualOffsetTop: 0, scale: 1, baselineHeight: 844 }),
    ).toMatchObject({ locked: true, keyboardOpen: true, height: 460, top: 0 });

    // Pinch-zoom does not hijack viewport
    expect(
      readMobileViewport({ innerWidth: 390, innerHeight: 844, visualHeight: 420, visualOffsetTop: 120, scale: 2, baselineHeight: 844 }),
    ).toMatchObject({ locked: false });
  });

  it("includes allTasks and older-page tasks in chatTaskList even before older pages load", () => {
    const tOld = makeTask({ id: "t-old", status: "in_progress", updatedAt: "2026-12-31T01:00:00Z" });
    const tNew = makeTask({ id: "t-new", status: "todo", updatedAt: "2026-12-31T02:00:00Z" });
    const list = chatTaskList({ "msg-new": [tNew] }, [], [tOld, tNew]);
    expect(list.map((x) => x.id)).toEqual(["t-new", "t-old"]);
  });

  it("keeps unfinished chat tasks apart from finished ones", () => {
    const open = makeTask({ id: "t-open", status: "in_progress" });
    const done = makeTask({ id: "t-done", status: "done" });
    const cancelled = makeTask({ id: "t-cancel", status: "cancelled" });
    expect(splitChatTasks([open, done, cancelled])).toEqual({ open: [open], done: [done, cancelled] });
  });

  it("derives thumbnail URLs only for internal attachment URLs", () => {
    expect(attachmentThumbnailUrl("/api/attachments/abc-123")).toBe("/api/attachments/abc-123/thumbnail");
    expect(attachmentThumbnailUrl("https://example.com/pic.png")).toBeNull();
  });

  it("names initiators, executors, and final reviewers without treating every asker as a reviewer", () => {
    const agent = { id: "ag-1", name: "zxt-gb", kind: "grok", revokedAt: null } as AgentInfo;
    const worker = { id: "ag-2", name: "zxt-key", kind: "grok", revokedAt: null } as AgentInfo;
    const task = makeTask({
      createdByType: "agent",
      createdById: "ag-1",
      createdByName: "zxt-gb",
      initiatorName: "zxt-gb",
      initiatorChats: [
        { id: "c-1", title: "账号合并", agentId: "ag-chat" },
        { id: "c-2", title: "侧栏返修", agentId: "ag-chat-2" },
      ],
      reviewChats: [{ id: "c-1", title: "账号合并", agentId: "ag-chat" }],
      rounds: [
        { round: 1, kind: "initial", startedAt: "2026-12-31T00:00:00.000Z", submittedAt: null, finishedAt: null, agentId: "ag-2", agentName: "zxt-key", branch: null, commits: [], filesChanged: [], testResult: null, resultSummary: null, reviewDecision: null, reviewComment: null, tokensUsed: 0, cliSessionId: null, fallbackReason: null },
      ],
      assigneeAgentId: "ag-3",
      assigneeAgentIds: ["ag-3"],
      assigneeName: "zxt-codex",
      usageBy: [{ agentId: "ag-3", name: "zxt-codex", model: "", inputTokens: 0, outputTokens: 0, totalTokens: 0 }],
      reviewerAgentId: "ag-1",
      reviewerName: "zxt-gb",
    });
    expect(initiatorPeople(task, [agent, worker], () => null).map((person) => person.name)).toEqual(["账号合并", "侧栏返修", "zxt-gb"]);
    expect(executorPeople(task, [agent, worker]).map((person) => person.name)).toEqual(["zxt-key", "zxt-codex"]);
    expect(reviewerPeople(task, [agent, worker]).map((person) => person.name)).toEqual(["账号合并", "zxt-gb"]);
    const solo = makeTask({ createdByType: "agent", createdById: "ag-1", createdByName: "zxt-gb", initiatorName: "zxt-gb", reviewerAgentId: "ag-1", reviewerName: "zxt-gb" });
    expect(initiatorPeople(solo, [agent], () => null).map((person) => person.name)).toEqual(["zxt-gb"]);
    expect(reviewerPeople(solo, [agent]).map((person) => person.name)).toEqual(["zxt-gb"]);
  });

  it("places thoughts and tools between collaboration messages, and reads the checklist that followed", () => {
    const tools = [
      { id: "said-1", at: "2026-12-31T01:00:00.000Z", name: "Thinking", what: "先看", status: "success" as const },
      { id: "plan-1", at: "2026-12-31T01:01:00.000Z", name: "Plan", what: "1/2", output: "[x] 定位\n[ ] 修复", status: "success" as const },
      { id: "said-2", at: "2026-12-31T02:00:00.000Z", name: "Thinking", what: "再改", status: "success" as const },
    ];
    expect(toolsInWindow(tools, "2026-12-31T00:30:00.000Z", "2026-12-31T01:30:00.000Z").map((use) => use.id)).toEqual(["said-1", "plan-1"]);
    expect(stepsFromPlan("[x] 定位\n[ ] 修复").map((step) => step.title)).toEqual(["定位", "修复"]);
    expect(stepsAfter(tools.slice(0, 2), false, []).map((step) => step.status)).toEqual(["done", "running"]);
  });

  it("opens one round on the thoughts and tools of that round only", () => {
    const tools = [
      { id: "said-1", at: "2026-12-31T01:00:00.000Z", startedAt: "2026-12-31T01:00:00.000Z", name: "Thinking", what: "先看", status: "success" as const },
      { id: "said-2", at: "2026-12-31T03:00:00.000Z", startedAt: "2026-12-31T03:00:00.000Z", name: "Thinking", what: "再改", status: "success" as const },
    ];
    const rounds = [
      { round: 1, kind: "initial" as const, startedAt: "2026-12-31T00:30:00.000Z", submittedAt: "2026-12-31T02:00:00.000Z", finishedAt: "2026-12-31T02:00:00.000Z", agentId: "ag-1", agentName: "A", branch: null, commits: [], filesChanged: [], testResult: null, resultSummary: null, reviewDecision: null, reviewComment: null, tokensUsed: 0, cliSessionId: null, fallbackReason: null },
      { round: 2, kind: "rework" as const, startedAt: "2026-12-31T02:30:00.000Z", submittedAt: null, finishedAt: null, agentId: "ag-1", agentName: "A", branch: null, commits: [], filesChanged: [], testResult: null, resultSummary: null, reviewDecision: null, reviewComment: null, tokensUsed: 0, cliSessionId: null, fallbackReason: null },
    ];
    expect(toolsForRound(tools, rounds[0]!, rounds).map((use) => use.id)).toEqual(["said-1"]);
    expect(toolsForRound(tools, rounds[1]!, rounds).map((use) => use.id)).toEqual(["said-2"]);
  });
});
