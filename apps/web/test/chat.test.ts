import fs from "node:fs";
import { createElement } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, type Location } from "react-router-dom";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { chatAddressOf, evaluateChatAutoCompact, lastTools, unanswered, type AgentChatInfo, type AgentChatTalkInfo, type AgentInfo, type AgentMessageInfo, type AgentProject, type AgentTaskInfo, type AgentToolUse } from "@nootion/shared";
import {
  AgentTalks,
  reconcileChatWindow,
  applyChatTune,
  chatPreviewContextLimit,
  buildChatSlashCommands,
  ChatApprovals,
  ChatBackupPanel,
  ChatBackupPopover,
  ChatContextPopoverBody,
  ChatContextRing,
  ChatOwnerAvatar,
  ChatQuotaNotice,
  ChatRunningIcon,
  PendingQueueBar,
  chatSendModeVisible,
  chatTaskList,
  composeMessageBody,
  formatMessageQuote,
  parseComposedQuotes,
  queuePreviewText,
  inTurn,
  isChatActive,
  mergeOptimisticMessages,
  messageStates,
  parseReceipt,
  queuedMessageStillWaiting,
  isQueueAlreadyProcessing,
  markQueuedMessageProcessing,
  undoQueueEdit,
  resolveChatAgent,
  Said,
  handoffQuoteFromHere,
  openChatParams,
  quoteFromHereMessageIds,
  quoteTargetChats,
  turnOf,
} from "../src/agents/ChatView";
import { keep, takeKept } from "../src/lib/kept";
import { readFileSync } from "node:fs";
import path from "node:path";
import { ApiError } from "../src/lib/api";
import { Avatar } from "../src/components/Avatar";
import { copyText } from "../src/lib/browser";
import { CodeContentView, isMarkdownPath, MarkdownPreviewView, quoteOf } from "../src/agents/FileViewer";
import { loadLanguage } from "../src/editor/codeLanguages";
import { matchFiles } from "../src/agents/fileLinks";
import { PaneResizeHandle, buildAgentsPath, clampPaneWidth, isAgentsRoute, readPaneCollapsed, readPaneWidth, readSidebarCollapsed, splitPaneKey } from "../src/agents/pane";
import { PaneLocationContext, ShownContext, usePaneSearchParams } from "../src/lib/shown";
import { AgentSpaceProvider, type AgentSpace } from "../src/agents/data";
import { AgentMark, agentDoing, agentState, ArchivedProjectBanner, CopyMarkdownButton, ProjectUnarchiveIconButton } from "../src/agents/parts";
import { AgentCascadeMenu, defaultOf } from "../src/agents/ModelPicker";
import { RichText } from "../src/agents/RichText";
import { ComposerErrorBar } from "../src/agents/MessageBox";
import { ChatProcessLog, burstsForSteps, groupProcessBursts, groupProcessSegments, placeTalks, scrollDeltaToClearBottom, withoutAsides } from "../src/agents/ToolLog";

const message = (id: string, seq: number, more: Partial<AgentMessageInfo> = {}) => ({ id, seq, fromType: "human", kind: "message", replyToId: null, ...more }) as AgentMessageInfo;
const answer = (id: string, seq: number, replyToId: string) => message(id, seq, { fromType: "agent", replyToId });

describe("a conversation", () => {
  it("puts each answer after its question, and tells what is answered now from what waits", () => {
    const [a, b, c] = [message("a", 1), message("b", 2), message("c", 4)];
    expect(inTurn([a, b, answer("ra", 3, "a"), c]).map((m) => m.id)).toEqual(["a", "ra", "b", "c"]);
    const switchNotice = message("sw-1", 3, { fromType: "system", kind: "status_update" });
    expect(inTurn([a, switchNotice, answer("ra", 4, "a")]).map((m) => m.id)).toEqual(["a", "sw-1", "ra"]);
    // When a handoff happens after a queued message, the current turn's reply stays right after its own question.
    expect(inTurn([a, b, switchNotice, answer("ra", 4, "a"), answer("rb", 5, "b")]).map((m) => m.id)).toEqual(["a", "ra", "b", "sw-1", "rb"]);
    expect(turnOf([a, b, answer("ra", 3, "a"), c])).toEqual({ now: b, queued: [c] });
    expect(turnOf([a, b, message("d", 5, { interrupt: true })]).now?.id).toBe("d");
    expect(turnOf([a, b, message("d", 5, { interrupt: true, interruptAfterSeq: 1 })])).toEqual({ now: message("d", 5, { interrupt: true, interruptAfterSeq: 1 }), queued: [b] });
    expect(turnOf([a, answer("ra", 3, "a")])).toEqual({ now: undefined, queued: [] });
    expect(chatSendModeVisible(undefined, "agent-b")).toBe(false);
    expect(chatSendModeVisible(message("a", 1, { toAgentId: "agent-a" }), "agent-b")).toBe(false);
    expect(chatSendModeVisible(message("a", 1, { toAgentId: "agent-a" }), "agent-b", "a")).toBe(true);
    expect(chatSendModeVisible(message("b", 2, { toAgentId: "agent-b" }), "agent-b")).toBe(true);

    // Multi-message status badges & reply attribution
    const queuedState = messageStates([a, b, c], "a");
    expect(queuedState.human.get("a")).toMatchObject({ status: "processing", direct: false });
    expect(queuedState.human.get("b")).toMatchObject({ status: "queued", queuePosition: 1 });
    expect(queuedState.human.get("c")).toMatchObject({ status: "queued", queuePosition: 2 });

    // After a is answered, b is processing and c is queued #1
    const nextState = messageStates([a, b, answer("ra", 3, "a"), c]);
    expect(nextState.human.get("a")).toMatchObject({ status: "done" });
    expect(nextState.human.get("b")).toMatchObject({ status: "processing" });
    expect(nextState.human.get("c")).toMatchObject({ status: "queued", queuePosition: 1 });

    // An automatic wake-up waiting in between has no number: people see #1 first
    const wake = message("wake-r-1", 2, { fromType: "system" });
    expect(messageStates([a, wake, c], "a").human.get("c")).toMatchObject({ status: "queued", queuePosition: 1 });

    // Interrupt without a jumped-turn marker still absorbs earlier unanswered messages
    const d = message("d", 5, { interrupt: true });
    const interruptState = messageStates([a, b, d]);
    expect(interruptState.human.get("a")).toMatchObject({ status: "merged" });
    expect(interruptState.human.get("b")).toMatchObject({ status: "merged" });
    expect(interruptState.human.get("d")).toMatchObject({ status: "processing", direct: true, mergedCount: 2 });

    // Direct send jumps the queue: the current turn is merged, queued messages stay waiting
    const jumped = message("d", 5, { interrupt: true, interruptAfterSeq: 1 });
    const jumpState = messageStates([a, b, jumped]);
    expect(jumpState.human.get("a")).toMatchObject({ status: "merged" });
    expect(jumpState.human.get("b")).toMatchObject({ status: "queued", queuePosition: 1 });
    expect(jumpState.human.get("d")).toMatchObject({ status: "processing", direct: true, mergedCount: 1 });

    // A later reply from another agent does not settle messages the previous agent never answered
    const askedA = message("a", 1, { toAgentId: "agent-a" });
    const askedB = message("b", 2, { toAgentId: "agent-b" });
    const replyB = message("rb", 3, { fromType: "agent", fromAgentId: "agent-b", replyToId: "b" });
    const switched = messageStates([askedA, askedB, replyB]);
    expect(switched.human.get("a")).toMatchObject({ status: "processing" });
    expect(switched.human.get("b")).toMatchObject({ status: "done" });

    // Completed interrupt reply attributes all settled messages without marking prior ones interrupted
    const doneInterrupt = messageStates([a, b, d, answer("rd", 6, "d")]);
    expect(doneInterrupt.human.get("a")).toMatchObject({ status: "merged" });
    expect(doneInterrupt.human.get("b")).toMatchObject({ status: "merged" });
    expect(doneInterrupt.human.get("d")).toMatchObject({ status: "done", direct: true });
    expect(doneInterrupt.reply.get("rd")).toMatchObject({ settledCount: 3 });

    const doneJump = messageStates([a, b, jumped, answer("rd", 6, "d")]);
    expect(doneJump.human.get("a")).toMatchObject({ status: "merged" });
    expect(doneJump.human.get("b")).toMatchObject({ status: "processing" });
    expect(doneJump.human.get("d")).toMatchObject({ status: "done", direct: true });
  });

  it("parses compact task completion receipts and deduplicates optimistic messages", () => {
    const parsed = parseReceipt("**修复登录页** · 已完成\n\n- 分支: `fix/login`\n\n已修复表单校验与跳转问题。");
    expect(parsed).toMatchObject({ title: "修复登录页", status: "已完成", tone: "good", summary: "已修复表单校验与跳转问题。", hasDetail: true });

    const blocked = parseReceipt("**部署脚本** · 已阻塞\n\n缺少环境变量");
    expect(blocked).toMatchObject({ title: "部署脚本", status: "已阻塞", tone: "bad", hasDetail: true });

    const now = "2026-12-30T10:00:00.000Z";
    const s1 = message("m1", 1, { body: "hello", createdAt: now });
    // Deduplicates by realId and by SSE timestamp+body, keeps failed items
    const merged = mergeOptimisticMessages(
      [s1],
      [
        { tempId: "opt-1", body: "hello", files: [], mode: "queue", createdAt: now, status: "sending", realId: "m1" },
        { tempId: "opt-2", body: "hello", files: [], mode: "queue", createdAt: now, status: "sending" },
        { tempId: "opt-3", body: "new msg", files: [], mode: "interrupt", createdAt: now, status: "sending" },
        { tempId: "opt-4", body: "bad msg", files: [], mode: "queue", createdAt: now, status: "failed", error: "network" },
      ],
      "sp1",
      "chat:c1",
    );
    expect(merged.messages.map((m) => m.id)).toEqual(["m1", "opt-3", "opt-4"]);
    expect(merged.optimisticById.get("opt-3")?.status).toBe("sending");
    expect(merged.optimisticById.get("opt-4")?.status).toBe("failed");

    const first = message("q1", 1);
    const second = message("q2", 2);
    expect(queuedMessageStillWaiting([first, second], "q2")).toBe(true);
    expect(queuedMessageStillWaiting([first, second, answer("r1", 3, "q1")], "q2")).toBe(false);

    expect(isQueueAlreadyProcessing(new ApiError(409, "already_processing", "This message has started processing and cannot be recalled."))).toBe(true);
    expect(isQueueAlreadyProcessing(new ApiError(409, "conflict", "busy"))).toBe(false);
    expect(isQueueAlreadyProcessing(new ApiError(404, "not_found", "gone"))).toBe(false);
    const kept = markQueuedMessageProcessing(
      {
        chat: { id: "c1", waiting: true } as AgentChatInfo,
        messages: [first],
        liveActivity: { at: "2026-12-30T00:00:00.000Z", tools: [], replyToId: "q1" },
      },
      second,
    );
    expect(kept?.messages.map((m) => m.id)).toEqual(["q1", "q2"]);
    expect(kept?.liveActivity?.replyToId).toBe("q2");
    expect(messageStates(kept!.messages, kept!.liveActivity?.replyToId).human.get("q2")).toMatchObject({ status: "processing" });

    const later = message("q3", 3);
    const undone = undoQueueEdit(
      {
        chat: { id: "c1", waiting: true } as AgentChatInfo,
        messages: [first, later],
        liveActivity: { at: "2026-12-30T00:00:00.000Z", tools: [{ id: "t1", at: "2026-12-30T00:00:00.000Z", name: "Read", what: "ChatView.tsx", status: "running" }], replyToId: "q1" },
      },
      { action: "remove", message: second, liveActivity: { at: "2026-12-30T00:00:00.000Z", tools: [], replyToId: "q1" } },
    );
    expect(undone?.messages.map((m) => m.id)).toEqual(["q1", "q2", "q3"]);
    expect(undone?.liveActivity?.replyToId).toBe("q1");
    expect(undone?.liveActivity?.tools).toHaveLength(1);

    const promoted = message("q2", 2, { interrupt: true, interruptAfterSeq: 1, body: "server updated second", answeredAt: null });
    const rolled = undoQueueEdit(
      {
        chat: { id: "c1", waiting: true } as AgentChatInfo,
        messages: [first, promoted, later],
        liveActivity: { at: "2026-12-30T00:00:00.000Z", tools: [{ id: "t2", at: "2026-12-30T00:00:00.000Z", name: "Read", what: "queue.ts", status: "running" }], replyToId: "q1" },
      },
      { action: "promote", message: second, interruptAfterSeq: 1, liveActivity: { at: "2026-12-30T00:00:00.000Z", tools: [], replyToId: "q1" } },
    );
    expect(rolled?.messages.find((m) => m.id === "q2")).toMatchObject({
      body: "server updated second",
      interrupt: second.interrupt,
      interruptAfterSeq: second.interruptAfterSeq,
    });
    expect(rolled?.messages.map((m) => m.id)).toEqual(["q1", "q2", "q3"]);
    expect(rolled?.liveActivity?.tools).toHaveLength(1);
  });

  it("counts the steps of the plan, never the tools, and keeps those folded", () => {
    const at = "2026-12-30T00:00:00.000Z";
    const tool: AgentToolUse = { id: "t", at, name: "Bash", what: "render", status: "success", finishedAt: "2026-12-30T00:01:47.000Z" };
    const thought: AgentToolUse = { id: "th", at, name: "Thinking", what: "Analyze bug", status: "success", output: "Analyze bug", finishedAt: "2026-12-30T00:00:05.000Z" };
    const plan: AgentToolUse = { id: "plan", at, name: "Plan", what: "", status: "running", steps: [{ title: "One", status: "done" }, { title: "Two", status: "running" }] };
    const html = (tools: AgentToolUse[], active: boolean) => renderToStaticMarkup(createElement(ChatProcessLog, { tools, active }));
    expect(html([tool], false)).toContain("1m 47s");
    expect(html([tool], false)).not.toContain("data-chat-steps");
    expect(html([tool], false)).not.toContain("data-chat-process-item");
    expect(html([thought, tool], false)).toContain("data-chat-summary-counts");
    expect(html([tool, plan], true)).toContain("1/2");
    expect(html([tool, plan], true)).toContain('data-step-item="current"');
    expect(html([tool, plan], true)).toContain("Bash");
    expect(html([tool, plan], true)).toContain("render");
    expect(html([tool, plan], true)).not.toContain("·");

    // Expanded process log renders Thinking directly as prose interleaved chronologically with tool calls
    const live = renderToStaticMarkup(createElement(ChatProcessLog, { tools: [{ ...thought, id: "said-a" }, tool], active: true, defaultOpen: true }));
    // While working, thoughts are in view without opening anything; a single tool stays a thin row.
    const working = renderToStaticMarkup(createElement(ChatProcessLog, { tools: [{ ...thought, id: "said-a" }, tool], active: true }));
    expect(working.split("data-chat-process-list")[1]).toContain("Analyze bug");
    expect(working).not.toContain("data-chat-progress");
    expect(working).toContain('data-chat-process-item="Bash"');
    expect(working).toContain('aria-expanded="false"');
    const collapsedWorking = renderToStaticMarkup(createElement(ChatProcessLog, { tools: [{ ...thought, id: "said-a" }, tool], active: true, defaultOpen: false }));
    expect(collapsedWorking).toContain("data-chat-progress");
    expect(collapsedWorking).toContain("Analyze bug");
    expect(collapsedWorking).not.toContain("data-chat-process-list");
    expect(live.split("data-chat-process-list")[1]).toContain("Analyze bug");
    expect(live).not.toContain("data-chat-progress");
    expect(live).toContain('data-chat-process-item="Bash"');
    expect(live).toContain('aria-expanded="false"');
    expect(live).toContain("data-chat-thinking-prose");
    const thought2: AgentToolUse = { id: "th2", at: "2026-12-30T00:01:50.000Z", name: "Thinking", what: "Verify fix", status: "success", output: "Verify fix" };
    const expandedHtml = renderToStaticMarkup(createElement(ChatProcessLog, { tools: [thought, tool, thought2], active: false, defaultOpen: true }));
    expect(expandedHtml).toContain("data-chat-thinking-prose");
    expect(expandedHtml).toContain("Analyze bug");
    expect(expandedHtml).toContain("Verify fix");
    expect(expandedHtml.indexOf("Analyze bug")).toBeLessThan(expandedHtml.indexOf("Bash"));
    expect(expandedHtml.indexOf("Bash")).toBeLessThan(expandedHtml.indexOf("Verify fix"));

    const grokThought: AgentToolUse = { id: "grok-think-s1-0", at, name: "Thinking", what: "The user wants", output: "The user wants a long private reasoning dump that should stay hidden.", status: "success" };
    const codexReason: AgentToolUse = { id: "think-rs_1", at, name: "Thinking", what: "The user wants", output: "A raw Codex reasoning stream that should stay hidden.", status: "success" };
    const grokHtml = renderToStaticMarkup(createElement(ChatProcessLog, { tools: [{ ...thought, id: "said-a" }, grokThought, codexReason, tool], active: true, defaultOpen: true }));
    expect(grokHtml).toContain("Analyze bug");
    expect(grokHtml).not.toContain("long private reasoning dump");
    expect(grokHtml).not.toContain("raw Codex reasoning stream");
    expect(grokHtml).toContain("Bash");
  });

  it("resolves chat agent stably, composes compact quotes, and sorts conversation tasks live", () => {
    const a1 = { id: "a1", name: "agy", revokedAt: null } as unknown as AgentInfo;
    const a2 = { id: "a2", name: "claude", revokedAt: null } as unknown as AgentInfo;
    const revoked = { id: "a3", name: "old-agent", revokedAt: "2026-12-29T00:00:00.000Z" } as unknown as AgentInfo;
    expect(resolveChatAgent("a2", [a1, a2, revoked], [a1, a2], false)?.id).toBe("a2");
    // Existing chat keeps revoked agent visible instead of showing blank
    expect(resolveChatAgent("a3", [a1, a2, revoked], [a1, a2], false)?.id).toBe("a3");
    // New chat falls back to active team agent
    expect(resolveChatAgent("a2", [a1, a2], [a1], true)?.id).toBe("a1");
    expect(resolveChatAgent("a3", [a1, a2, revoked], [a1, a2], true)?.id).toBe("a1");

    expect(
      composeMessageBody(
        [
          { id: "q1", sender: "claude", text: "headscale nodes tag -i <id>" },
          { id: "q2", sender: "", text: "a.ts:1-2", raw: "`a.ts:1-2`\n```\ncode\n```" },
        ],
        "please update this",
      ),
    ).toBe("> claude: headscale nodes tag -i <id>\n\n`a.ts:1-2`\n```\ncode\n```\n\nplease update this");

    const annotated = composeMessageBody([{ id: "q3", sender: "claude", text: "- quoted line", note: "please check" }], "follow up");
    expect(annotated.startsWith(">")).toBe(true);
    expect(parseComposedQuotes(annotated)).toMatchObject({
      quotes: [{ sender: "claude", text: "- quoted line", note: "please check" }],
      body: "follow up",
    });
    expect(queuePreviewText(annotated)).toContain("quoted line");
    expect(queuePreviewText(annotated)).not.toMatch(/^>/);
    expect(queuePreviewText("> - 这样的")).not.toContain(">");

    const tDone = { id: "t1", title: "Done task", status: "done", updatedAt: "2026-12-30T12:00:00.000Z" } as AgentTaskInfo;
    const tRun = { id: "t2", title: "Active task", status: "in_progress", updatedAt: "2026-12-30T11:00:00.000Z" } as AgentTaskInfo;
    const tRunLive = { ...tRun, progressNote: "halfway" };
    const list = chatTaskList({ m1: [tDone, tRun], m2: [tRun] }, [tRunLive]);
    expect(list.map((x) => [x.id, x.progressNote])).toEqual([
      ["t2", "halfway"],
      ["t1", undefined],
    ]);
  });

  it("is what its agent is in while it answers", () => {
    const agent = { status: "busy", scope: "global", paused: false, quota: null, listening: true, activity: "", currentTaskTitle: "A task", runningTaskIds: ["chat:1", "t1"], tasksAtOnce: 2 } as unknown as AgentInfo;
    expect(agentState(agent)).toBe("In conversation");
    expect(agentDoing(agent)).toBe("In conversation");
    expect(agentDoing({ ...agent, runningTaskIds: ["t1"] })).toBe("A task");
  });

  it("resolves Gemini CLI default models for simple, complex, and chat defaults", () => {
    const tuning = {
      model: true,
      efforts: [],
      models: [{ id: "gemini-3.5-flash" }, { id: "gemini-3.1-flash-lite" }, { id: "gemini-2.5-pro" }],
    };
    const gemini = { model: "", effort: "", tuning };
    expect(defaultOf(gemini, { title: "translation" }).model).toBe("gemini-3.5-flash");
    expect(defaultOf(gemini, { title: "architecture refactor" }).model).toBe("gemini-2.5-pro");
    expect(defaultOf(gemini).model).toBe("gemini-2.5-pro");
    expect(defaultOf({ ...gemini, tuning: { ...tuning, defaults: { model: "gemini-3.5-flash" } } }).model).toBe("gemini-3.5-flash");
  });
});

describe("pictures in what agents write", () => {
  const html = (text: string) => renderToStaticMarkup(createElement(RichText, { text }));
  it("renders ordinary links to attached images in place, leaving documents as links", () => {
    const files = [{ url: "/api/attachments/a", mimeType: "image/png" }, { url: "/api/attachments/b", mimeType: "application/pdf" }];
    const text = "[图 2](/api/attachments/a) [报告](/api/attachments/b)";
    const result = renderToStaticMarkup(createElement(RichText, { text, files }));
    expect(result).toContain('<img src="/api/attachments/a/thumbnail" alt="图 2"');
    expect(result).toContain('href="/api/attachments/b"');
  });
  it("are shown when Nootion has them; others are named, and never loaded from elsewhere", () => {
    expect(html("![Fig 1](/api/attachments/abc-1)")).toContain('<img src="/api/attachments/abc-1/thumbnail" alt="Fig 1"');
    const local = html("![图1](/Users/x/fig1.png)");
    expect(local).toContain("图1");
    expect(local).not.toContain("![");
    expect(local).not.toContain("<img");
    expect(html("![x](https://tracker.example/p.png)")).not.toContain("<img");
    expect(html("[x](javascript:alert(1))")).not.toContain("href");
  });
});

describe("files of the workspace", () => {
  const files = ["apps/web/src/agents/ChatView.tsx", "apps/web/src/agents/parts.tsx", "docs/chat.md", "packages/chatty/x.ts"];
  it("are found by name before path, and by letters in order", () => {
    expect(matchFiles(files, "chat", 9)).toEqual(["docs/chat.md", files[0], "packages/chatty/x.ts"]);
    expect(matchFiles(files, "awparts", 9)).toEqual([files[1]]);
    expect(matchFiles(files, "", 2)).toHaveLength(2);
  });
  it("are quoted with their place", () => {
    expect(quoteOf("a.ts", "1\n2\n3", { line: 2, endLine: 3 })).toBe("`a.ts:2-3`\n```\n2\n3\n```\n");
    expect(quoteOf("a.ts", "1", null)).toBe("`a.ts` ");
  });
  it("recognises Markdown files, renders preview with headings/tables/code, and syntax-highlights source with line numbers", async () => {
    expect(isMarkdownPath("README.md")).toBe(true);
    expect(isMarkdownPath("docs/guide.MDX")).toBe(true);
    expect(isMarkdownPath("apps/web/src/index.ts")).toBe(false);
    expect(isMarkdownPath(null)).toBe(false);

    await loadLanguage("typescript");
    const previewHtml = renderToStaticMarkup(
      createElement(MarkdownPreviewView, {
        content: "# Title\n\n## Section\n\n---\n\n- item ~~old~~\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\n```ts\nconst x = 1;\n```",
      }),
    );
    expect(previewHtml).toContain("data-markdown-preview");
    expect(previewHtml).toContain("<h1");
    expect(previewHtml).toContain("<h2");
    expect(previewHtml).toContain("<hr");
    expect(previewHtml).toContain("<del");
    expect(previewHtml).toContain("<table");
    expect(previewHtml).toContain("hljs-keyword");

    const codeHtml = renderToStaticMarkup(
      createElement(CodeContentView, {
        path: "apps/web/src/demo.ts",
        content: "const a = 1;\n// second line",
        highlightStart: 2,
        highlightEnd: 2,
      }),
    );
    expect(codeHtml).toContain("ag-code");
    expect(codeHtml).toContain("w-max min-w-full");
    expect(codeHtml).toContain('data-language="typescript"');
    expect(codeHtml).toContain('data-line="1"');
    expect(codeHtml).toContain('data-line="2" data-line-active="true"');
    expect(codeHtml).toContain("hljs-keyword");
    expect(codeHtml).toContain("hljs-comment");
  });
});

describe("three-tier sidebars & message quoting", () => {
  const storeOf = (entries: Record<string, string> = {}) => ({
    getItem: (k: string) => (k in entries ? entries[k]! : null),
  });

  it("defaults Layer 1 sidebar collapsed on /agents and open elsewhere, persisting overrides", () => {
    expect(isAgentsRoute("/agents")).toBe(true);
    expect(isAgentsRoute("/agents/123")).toBe(true);
    expect(isAgentsRoute("/page/123")).toBe(false);
    expect(readSidebarCollapsed(true, storeOf())).toBe(true);
    expect(readSidebarCollapsed(false, storeOf())).toBe(false);
    expect(readSidebarCollapsed(true, storeOf({ "nootion-agents-sidebar-collapsed": "0" }))).toBe(false);
    expect(readSidebarCollapsed(false, storeOf({ "nootion-sidebar-collapsed": "1" }))).toBe(true);
  });

  it("widens the file drawer when dragged left, caps at the viewport and restores the default on double click", () => {
    let width = 1024;
    let saved = 0;
    const noop = () => {};
    const handle = PaneResizeHandle({
      edge: "left",
      label: "Resize",
      pane: {
        width, min: 640, max: 1440, defaultWidth: 1024, collapsed: false, resizing: false,
        toggle: noop, setCollapsed: noop, setResizing: noop,
        setWidth: (w) => { width = w; },
        saveWidth: (w) => { saved = w; },
      },
    });
    const target = Object.assign(new EventTarget(), { setPointerCapture: noop });
    handle.props.onPointerDown({ button: 0, clientX: 416, currentTarget: target, preventDefault: noop });
    const drag = (clientX: number) => target.dispatchEvent(Object.assign(new Event("pointermove"), { clientX }));
    drag(200);
    expect(width).toBe(1240);
    drag(-10);
    expect(width).toBe(1440);
    target.dispatchEvent(new Event("pointerup"));
    expect(saved).toBe(1440);
    handle.props.onDoubleClick();
    expect(saved).toBe(1024);
    handle.props.onKeyDown({ key: "ArrowLeft", preventDefault: noop });
    expect(saved).toBe(1040);
  });

  it("clamps and reads persisted widths and collapsed states for Layer 2 & 3 panes", () => {
    const bounds = { defaultWidth: 264, min: 200, max: 340 };
    expect(clampPaneWidth(120, 200, 340)).toBe(200);
    expect(clampPaneWidth(500, 200, 340)).toBe(340);
    expect(readPaneWidth("nootion-agents-rail", bounds, storeOf())).toBe(264);
    expect(readPaneWidth("nootion-agents-rail", bounds, storeOf({ "nootion-agents-rail-width": "310" }))).toBe(310);
    expect(readPaneWidth("nootion-agents-rail", bounds, storeOf({ "nootion-agents-rail-width": "999" }))).toBe(340);
    expect(readPaneCollapsed("nootion-agents-chats", false, storeOf())).toBe(false);
    expect(readPaneCollapsed("nootion-agents-chats", false, storeOf({ "nootion-agents-chats-collapsed": "1" }))).toBe(true);
    expect(splitPaneKey("nootion-agents-rail", false)).toBe("nootion-agents-rail");
    expect(splitPaneKey("nootion-agents-rail", true)).toBe("nootion-agents-rail-split");
    expect(buildAgentsPath({ project: "p1", task: "board" })).toBe("/agents?project=p1");
    expect(buildAgentsPath({ project: "p1", task: "chat" })).toBe("/agents?project=p1&task=chat");
    expect(buildAgentsPath({ space: "s1", project: "p1", task: "chat", chat: "c1" })).toBe("/agents?space=s1&project=p1&task=chat&chat=c1");
    expect(buildAgentsPath({})).toBe("/agents");
  });

  it("isolates pane search params so hidden /agents tabs keep their own view when another tab is active", () => {
    function Probe({ label }: { label: string }) {
      const [params] = usePaneSearchParams();
      return createElement("span", { "data-probe": label }, `${label}:${params.get("project") ?? ""}:${params.get("chat") ?? ""}`);
    }
    const hiddenLoc: Location = { pathname: "/agents", search: "?project=p1&task=chat&chat=c1", hash: "", state: null, key: "t1" };
    const html = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        { initialEntries: ["/agents?project=p2&task=board"] },
        createElement(
          ShownContext.Provider,
          { value: false },
          createElement(PaneLocationContext.Provider, { value: hiddenLoc }, createElement(Probe, { label: "hidden" })),
        ),
        createElement(Probe, { label: "active" }),
      ),
    );
    expect(html).toContain("hidden:p1:c1");
    expect(html).toContain("active:p2:");
  });

  it("formats message quotes with optional annotations and renders blockquotes in RichText", () => {
    expect(formatMessageQuote("claude", "  ")).toBe("");
    expect(formatMessageQuote("claude", "first line\nsecond line")).toBe("> claude: first line\n> second line\n\n");
    expect(formatMessageQuote("claude", "use polling", "switch to SSE")).toBe("> claude: use polling\nswitch to SSE\n\n");
    const clipped = formatMessageQuote("claude", "a".repeat(1300));
    expect(clipped.endsWith("…\n\n")).toBe(true);
    const html = renderToStaticMarkup(createElement(RichText, { text: "> short quote" }));
    expect(html).toContain("<blockquote");
    expect(html).toContain("short quote");
    const folded = renderToStaticMarkup(createElement(RichText, { text: "> claude: quoted text\n> second line\nfollow up" }));
    expect(folded).toContain("data-quote-toggle");
    expect(folded).toContain("claude: quoted text");
    expect(folded).not.toContain("<blockquote");
    expect(folded).toContain("follow up");
  });

  it("shows fixed-size loading indicator for active chats (waiting or running tasks) and clears when idle", () => {
    expect(isChatActive({ waiting: true, runningTasksCount: 0 })).toBe(true);
    expect(isChatActive({ waiting: false, runningTasksCount: 2 })).toBe(true);
    expect(isChatActive({ waiting: false, runningTasksCount: 0 })).toBe(false);
    expect(isChatActive({ waiting: false })).toBe(false);

    const activeHtml = renderToStaticMarkup(createElement(ChatRunningIcon, { active: true }));
    expect(activeHtml).toContain('data-chat-loading="true"');
    expect(activeHtml).toContain("size-4 shrink-0");
    expect(activeHtml).toContain("animate-spin");

    const idleListHtml = renderToStaticMarkup(createElement(ChatRunningIcon, { active: false }));
    expect(idleListHtml).toContain("size-4 shrink-0");
    expect(idleListHtml).not.toContain("data-chat-loading");
    expect(idleListHtml).not.toContain("animate-spin");

    const idleDropdownHtml = renderToStaticMarkup(createElement(ChatRunningIcon, { active: false, idleIcon: true }));
    expect(idleDropdownHtml).toContain("size-4 shrink-0");
    expect(idleDropdownHtml).toContain("<svg");
    expect(idleDropdownHtml).not.toContain("animate-spin");
  });

  it("renders composer errors as a fixed-height floating alert bar without shifting layout", () => {
    expect(renderToStaticMarkup(createElement(ComposerErrorBar, { error: null }))).toBe("");
    const html = renderToStaticMarkup(createElement(ComposerErrorBar, { error: new Error("This message is no longer waiting in the queue.") }));
    expect(html).toContain('role="alert"');
    expect(html).toContain("data-composer-error");
    expect(html).toContain("data-composer-error-dismiss");
    expect(html).toContain("absolute");
    expect(html).toContain("bottom-full");
    expect(html).toContain("h-9");
    expect(html).toContain("text-bad");
    expect(html).toContain("This message is no longer waiting in the queue.");
  });
});

it("flags a silent chat after five minutes and clears the warning on fresh progress", () => {
  const since = new Date(Date.now() - 420_000).toISOString();
  const render = (claimed: boolean, updated?: string) =>
    renderToStaticMarkup(createElement(ChatProcessLog, { tools: [], active: true, since, claimed, updated }));
  expect(render(false)).toContain("data-chat-stale");
  expect(render(false)).not.toContain("animate-spin");
  expect(render(true, since)).toContain("data-chat-stale");
  expect(render(true, since)).toContain("No update for");
  const fresh = render(true, new Date().toISOString());
  expect(fresh).not.toContain("data-chat-stale");
  expect(fresh).not.toContain("No update for");
  const beating = renderToStaticMarkup(
    createElement(ChatProcessLog, { tools: [], active: true, since, claimed: true, updated: since, heartbeat: new Date().toISOString() }),
  );
  expect(beating).not.toContain("data-chat-stale");
  expect(beating).not.toContain("No update for");
});

it("renders an explicit blocked notice when a waiting chat's agent is out of quota or signed out", () => {
  const since = "2026-12-30T20:00:00.000Z";
  expect(renderToStaticMarkup(createElement(ChatQuotaNotice, { agent: { name: "codex", quota: null } }))).toBe("");
  expect(
    renderToStaticMarkup(createElement(ChatQuotaNotice, { agent: { name: "codex", quota: { state: "low", reason: "low", resetsAt: null, since } } })),
  ).toBe("");
  const exhausted = renderToStaticMarkup(
    createElement(ChatQuotaNotice, {
      agent: {
        name: "codex-macmini-zxt",
        quota: { state: "exhausted", reason: "Usage limit reached", resetsAt: "2026-12-30T22:00:00.000Z", since },
      },
    }),
  );
  expect(exhausted).toContain('role="alert"');
  expect(exhausted).toContain('data-chat-quota-blocked="exhausted"');
  expect(exhausted).toContain("Usage limit reached");

  const signedOut = renderToStaticMarkup(
    createElement(ChatQuotaNotice, {
      agent: {
        name: "codex-macmini-zxt",
        quota: { state: "signed_out", reason: "Please login again", resetsAt: null, since },
      },
    }),
  );
  expect(signedOut).toContain('data-chat-quota-blocked="signed_out"');
  expect(signedOut).toContain("Please login again");
});

it("renders thinking/progress and process list above the step checklist and computes scroll delta past sticky dock", () => {
  const at = "2026-12-30T00:00:00.000Z";
  const tools: AgentToolUse[] = [
    { id: "plan", at, name: "Plan", what: "", status: "running", steps: [{ title: "Step 1", status: "running" }] },
    { id: "said-1", at, name: "Thinking", what: "Check layout", output: "Checking layout details", status: "success" },
  ];
  const html = renderToStaticMarkup(createElement(ChatProcessLog, { tools, active: true, defaultOpen: true }));
  const progressIdx = html.indexOf("data-chat-progress");
  const listIdx = html.indexOf("data-chat-process-list");
  const stepsIdx = html.indexOf("Step 1");
  expect(progressIdx).toBe(-1);
  expect(listIdx).toBeGreaterThan(-1);
  expect(stepsIdx).toBeGreaterThan(listIdx);
  expect(html.split("data-chat-process-list")[1]).toContain("Checking layout details");

  expect(scrollDeltaToClearBottom(820, 900, 180)).toBe(116);
  expect(scrollDeltaToClearBottom(600, 900, 180)).toBe(0);
});

it("renders compact quota-handoff trigger, model/effort popover panel, and applies optimistic tune updates cleanly", () => {
  const backupAgent = {
    id: "b1",
    name: "claude-macmini",
    kind: "claude-code",
    status: "online",
    scope: "global",
    paused: false,
    listening: true,
    quota: null,
    runningTaskIds: [],
    tasksAtOnce: 3,
    model: "",
    effort: "",
    revokedAt: null,
    tuning: {
      model: true,
      efforts: ["low", "medium", "high"],
      models: [{ id: "claude-opus-4-6", name: "Claude Opus 4.6" }],
    },
  } as unknown as AgentInfo;

  const unsetTrigger = renderToStaticMarkup(
    createElement(ChatBackupPopover, {
      candidates: [backupAgent],
      allAgents: [backupAgent],
      backupAgentId: null,
      backupModel: "",
      backupEffort: "",
      onChange: () => {},
    }),
  );
  expect(unsetTrigger).toContain('data-chat-backup-trigger="unset"');
  expect(unsetTrigger).toContain("w-7");
  expect(unsetTrigger).not.toContain("claude-macmini");

  const setTrigger = renderToStaticMarkup(
    createElement(ChatBackupPopover, {
      candidates: [backupAgent],
      allAgents: [backupAgent],
      backupAgentId: "b1",
      backupModel: "claude-opus-4-6",
      backupEffort: "high",
      onChange: () => {},
    }),
  );
  expect(setTrigger).toContain('data-chat-backup-trigger="set"');
  expect(setTrigger).toContain("claude-macmini");
  expect(setTrigger).toContain("Claude Opus 4.6");

  const unsetPanel = renderToStaticMarkup(
    createElement(ChatBackupPanel, {
      list: [backupAgent],
      chosenBackup: undefined,
      backupModel: "",
      backupEffort: "",
      onChange: () => {},
      onClose: () => {},
    }),
  );
  expect(unsetPanel).toContain("data-chat-backup-popover");
  expect(unsetPanel).not.toContain("data-chat-backup-model");
  expect(unsetPanel).not.toContain("data-chat-backup-effort");

  const setPanel = renderToStaticMarkup(
    createElement(ChatBackupPanel, {
      list: [backupAgent],
      chosenBackup: backupAgent,
      backupModel: "claude-opus-4-6",
      backupEffort: "high",
      onChange: () => {},
      onClose: () => {},
    }),
  );
  expect(setPanel).toContain("data-chat-backup-popover");
  expect(setPanel).toContain("data-chat-backup-model");
  expect(setPanel).toContain("data-chat-backup-effort");
  expect(setPanel).toContain("Claude Opus 4.6");

  const autoTrigger = renderToStaticMarkup(
    createElement(ChatBackupPopover, {
      candidates: [backupAgent],
      allAgents: [backupAgent],
      backupMode: "auto",
      backupAgentId: null,
      backupModel: "",
      backupEffort: "",
      onChange: () => {},
    }),
  );
  expect(autoTrigger).toContain('data-chat-backup-trigger="auto"');
  expect(autoTrigger).toContain("Auto handoff");
  expect(autoTrigger).not.toContain("claude-macmini");

  const cascadeAutoHtml = renderToStaticMarkup(
    createElement(AgentCascadeMenu, {
      agents: [backupAgent],
      selectedAgentId: null,
      selectedModel: "",
      selectedEffort: "",
      allowNone: true,
      allowAuto: true,
      autoSelected: true,
      onSelectAuto: () => {},
      onSelect: () => {},
      onClose: () => {},
    }),
  );
  expect(cascadeAutoHtml).toContain("data-cascade-none");
  expect(cascadeAutoHtml).toContain("data-cascade-auto");
  expect(cascadeAutoHtml).toContain('aria-selected="true"');

  const autoPanel = renderToStaticMarkup(
    createElement(ChatBackupPanel, {
      list: [backupAgent],
      backupMode: "auto",
      chosenBackup: undefined,
      backupModel: "",
      backupEffort: "",
      onChange: () => {},
      onClose: () => {},
    }),
  );
  expect(autoPanel).toContain("data-chat-backup-popover");
  expect(autoPanel).toContain("Auto handoff");
  expect(autoPanel).not.toContain("data-chat-backup-model");
  expect(autoPanel).not.toContain("data-chat-backup-effort");

  const baseChat = {
    id: "c1",
    spaceId: "s1",
    projectId: null,
    title: "Test",
    agentId: "a1",
    backupMode: "off" as const,
    backupAgentId: null,
    backupModel: "",
    backupEffort: "",
    model: "",
    effort: "",
    summary: "",
    summarizedSeq: 0,
    waiting: false,
    createdAt: "2026-12-30T00:00:00.000Z",
    updatedAt: "2026-12-30T00:00:00.000Z",
  };
  const staged = applyChatTune(baseChat, { backupAgentId: "b1", backupModel: "claude-opus-4-6", backupEffort: "high" });
  expect(staged).toMatchObject({ backupMode: "manual", backupAgentId: "b1", backupModel: "claude-opus-4-6", backupEffort: "high" });
  const toAuto = applyChatTune(staged, { backupMode: "auto" });
  expect(toAuto).toMatchObject({ backupMode: "auto", backupAgentId: null, backupModel: "", backupEffort: "" });
  const switched = applyChatTune(staged, { backupAgentId: "b2" });
  expect(switched).toMatchObject({ backupMode: "manual", backupAgentId: "b2", backupModel: "", backupEffort: "" });
  const cleared = applyChatTune(staged, { backupAgentId: null });
  expect(cleared).toMatchObject({ backupMode: "off", backupAgentId: null, backupModel: "", backupEffort: "" });
  const offFromAuto = applyChatTune(toAuto, { backupMode: "off" });
  expect(offFromAuto).toMatchObject({ backupMode: "off", backupAgentId: null, backupModel: "", backupEffort: "" });
});

it("shows what agents discussed for an answer as a closed card: who asked whom, and what", () => {
  const space = { spaceId: "s", allAgents: [{ id: "x", name: "claude", kind: "claude-code" }, { id: "y", name: "agy", kind: "antigravity" }] } as unknown as AgentSpace;
  const shown = (talks: AgentChatTalkInfo[]) => renderToStaticMarkup(createElement(AgentSpaceProvider, { value: space, children: createElement(AgentTalks, { talks }) }));
  // Named in the text only: the other one is known by the mention.
  const first = message("m", 1, { fromType: "agent", fromAgentId: "x", senderName: "claude", toAgentId: null, recipientName: null, mentions: ["x", "y"], body: "Which\nfigure?", createdAt: "2026-12-30T08:00:00Z" });
  const html = shown([{ threadId: "m", count: 2, first }]);
  expect(html).toContain('aria-expanded="false"');
  expect(html).toMatch(/claude<.*→.*agy</);
  expect(html).toContain("Which figure?");
  expect(html).toContain("(2)");
  expect(html).not.toContain("data-agent-talk");
  const grouped = shown([
    { threadId: "m", count: 2, first },
    { threadId: "n", count: 2, first: { ...first, toAgentId: "y" } },
    { threadId: "o", count: 1, first: { ...first, toAgentId: "z", mentions: [] } },
  ]);
  expect(grouped).toContain('data-chat-talks="2"');
  expect(grouped).toContain("(4)");
  expect(shown([])).toBe("");
});

it("puts what was discussed between the tools before and after it, and under the line while that is closed", () => {
  const use = (id: string, at: string) => ({ id, at, name: "Bash", what: id, status: "success" }) as AgentToolUse;
  const talk = (threadId: string, createdAt: string) => ({ threadId, count: 1, first: message(threadId, 1, { createdAt }) }) as AgentChatTalkInfo;
  const tools = [use("a", "2026-12-30T08:00:00Z"), use("b", "2026-12-30T08:02:00Z")];
  const shape = (talks: AgentChatTalkInfo[]) => placeTalks(tools, talks).map((part) => ("talks" in part ? part.talks.map((x) => x.threadId) : part.tools.map((x) => x.id)).join());
  expect(shape([talk("m", "2026-12-30T08:01:00Z")])).toEqual(["a", "m", "b"]);
  expect(shape([talk("n", "2026-12-30T08:03:00Z"), talk("m", "2026-12-30T08:02:30Z")])).toEqual(["a,b", "m,n"]);
  expect(shape([])).toEqual(["a,b"]);
  const html = (open: boolean) =>
    renderToStaticMarkup(createElement(ChatProcessLog, { tools, active: true, defaultOpen: open, talks: [talk("m", "2026-12-30T08:01:00Z")], renderTalks: () => createElement("i", null, "TALK") }));
  expect(html(true).split("TALK")).toHaveLength(2);
  expect(html(true).split("TALK")[1]).toContain("data-chat-process-item");
  expect(html(false).split("TALK")).toHaveLength(2);
});

it("keeps what is discussed in the turn still open when the conversation is read again, and lets it go once answered", () => {
  const asked = message("h", 1);
  const open = [{ threadId: "t", count: 1, first: message("t", 2) }] as AgentChatTalkInfo[];
  const now = { messages: [asked], tasks: {}, talks: { chat: open }, oldestSeq: 1, latestSeq: 1 };
  expect(reconcileChatWindow(now, now).talks).toEqual({ chat: open });
  const answered = { messages: [asked, message("r", 3)], tasks: {}, talks: { r: open }, oldestSeq: 1, latestSeq: 3 };
  expect(reconcileChatWindow(now, answered).talks).toEqual({ r: open });
});

it("renders AgentCascadeMenu with mobile step navigation, dual 5h/7d quota, and drill-down controls alongside desktop columns", () => {
  const future = new Date(Date.now() + 3_600_000).toISOString();
  const agent = {
    id: "a1",
    name: "claude-macmini",
    kind: "claude-code",
    status: "online",
    scope: "global",
    paused: false,
    pausedReason: null,
    listening: true,
    archived: false,
    quota: null,
    plan: {
      at: future,
      windows: [
        { name: "", minutes: 300, usedPercent: 25, resetsAt: future },
        { name: "", minutes: 10_080, usedPercent: 40, resetsAt: future },
      ],
    },
    runningTaskIds: [],
    tasksAtOnce: 3,
    model: "",
    effort: "",
    revokedAt: null,
    tuning: {
      model: true,
      efforts: ["low", "medium", "high"],
      models: [{ id: "claude-opus-4-6", name: "Claude Opus 4.6" }],
    },
  } as unknown as AgentInfo;

  const html = renderToStaticMarkup(
    createElement(AgentCascadeMenu, {
      agents: [agent],
      selectedAgentId: "a1",
      selectedModel: "",
      selectedEffort: "",
      onSelect: () => {},
      onClose: () => {},
    }),
  );
  expect(html).toContain("data-agent-cascade-menu");
  expect(html).toContain("data-cascade-steps");
  expect(html).toContain('data-cascade-step="agent"');
  expect(html).toContain('data-cascade-step="model"');
  expect(html).toContain('data-cascade-step="effort"');
  expect(html).toContain('data-cascade-agent-next="a1"');
  expect(html).toContain('data-cascade-model-next="claude-opus-4-6"');
  expect(html).toContain('data-quota-windows="5h:75,7d:60"');
  expect(html).toContain("sm:w-80");
  expect(html).toContain("sm:w-88");
  expect(html).toContain("sm:w-40");
});

it("shows a proposal once and removes its action when live status changes", () => {
  const proposal = { id: "p", title: "Check MCP", createdByName: "Agent One", status: "proposed" } as AgentTaskInfo;
  const render = (live: AgentTaskInfo[], pending = false) => renderToStaticMarkup(createElement(ChatApprovals, {
    tasks: chatTaskList({ a: [proposal], b: [proposal] }, live),
    pending, onOpen: () => {}, onApprove: () => {},
  }));
  expect(render([]).match(/data-chat-approval/g)).toHaveLength(1);
  expect(render([])).toContain("Agent One");
  expect(render([], true)).toContain("disabled");
  expect(render([{ ...proposal, status: "todo" }])).toBe("");
  expect(render([{ ...proposal, status: "cancelled" }])).toBe("");
});

it("drops asides already shown in the process from the answer", () => {
  const at = "2026-12-30T00:00:00.000Z";
  const said = (id: string, output: string): AgentToolUse => ({ id: `said-${id}`, at, name: "Thinking", what: output, output, status: "success" });
  const activity = [said("1", "先看任务。"), said("2", "正在读取。")];
  expect(withoutAsides("先看任务。\n正在读取。\n结论：已修好。", activity)).toBe("结论：已修好。");
  expect(withoutAsides("先看任务。\n\n- [ ] 核对仓库\n- [x] 核对仓库\n正在读取。\n结论：已修好。", activity)).toBe("结论：已修好。");
  expect(withoutAsides("结论在这。先看任务。", activity)).toBe("结论在这。先看任务。");
  expect(withoutAsides("先看任务。", activity)).toBe("先看任务。");
  expect(withoutAsides("答案", null)).toBe("答案");
});

it("keeps each consecutive reply's thinking and tools on that reply after reload", () => {
  const space = {
    spaceId: "s1",
    allAgents: [{ id: "a1", name: "claude", kind: "claude-code", status: "online", scope: "global", paused: false, quota: null, runningTaskIds: [], tasksAtOnce: 2 }],
    tasks: [],
    openTask: () => {},
    openChat: () => {},
  } as unknown as AgentSpace;
  const at = "2026-12-30T00:00:00.000Z";
  const thought = (id: string, output: string): AgentToolUse => ({ id, at, name: "Thinking", what: output, output, status: "success" });
  const tool = (id: string, what: string): AgentToolUse => ({ id, at, name: "Read", what, status: "success" });
  const first = message("r1", 2, {
    fromType: "agent",
    fromAgentId: "a1",
    senderName: "claude",
    replyToId: "q1",
    body: "did first",
    files: [],
    createdAt: at,
    activity: [thought("said-1", "先看第一条"), tool("t1", "first.ts")],
  });
  const second = message("r2", 4, {
    fromType: "agent",
    fromAgentId: "a1",
    senderName: "claude",
    replyToId: "q2",
    body: "did second",
    files: [],
    createdAt: at,
    activity: [thought("said-2", "再看第二条"), tool("t2", "second.ts")],
  });
  const htmlOf = (reply: AgentMessageInfo) =>
    renderToStaticMarkup(
      createElement(AgentSpaceProvider, {
        value: space,
        children: createElement(Said, { message: reply, tasks: [], talks: [], busy: false }),
      }),
    );
  const openOf = (reply: AgentMessageInfo) =>
    renderToStaticMarkup(createElement(ChatProcessLog, { tools: reply.activity ?? [], active: false, defaultOpen: true }));
  const firstHtml = htmlOf(first);
  const secondHtml = htmlOf(second);
  expect(firstHtml).toContain("data-chat-process");
  expect(firstHtml).toContain("1 thought(s)");
  expect(secondHtml).toContain("data-chat-process");
  expect(secondHtml).toContain("1 thought(s)");
  const firstOpen = openOf(first);
  const secondOpen = openOf(second);
  expect(firstOpen).toContain("先看第一条");
  expect(firstOpen).toContain("first.ts");
  expect(firstOpen).not.toContain("再看第二条");
  expect(firstOpen).not.toContain("second.ts");
  expect(secondOpen).toContain("再看第二条");
  expect(secondOpen).toContain("second.ts");
  expect(secondOpen).not.toContain("先看第一条");
  expect(secondOpen).not.toContain("first.ts");
});

it("shows thinking then folded tool records one after another, with thoughts outside", () => {
  const at = "2026-12-30T00:00:00.000Z";
  const tool = (id: string): AgentToolUse => ({ id, at, name: "run_command", what: id, status: "success" });
  const thought = (id: string, output: string): AgentToolUse => ({ id, at, name: "Thinking", what: output, output, status: "success" });
  const tools = [thought("said-1", "先看仓库"), tool("a"), tool("b"), thought("said-2", "再核对测试"), tool("c")];
  expect(groupProcessSegments(tools).map((seg) => seg.map(({ use }) => use.id))).toEqual([["said-1"], ["a", "b"], ["said-2"], ["c"]]);
  expect(groupProcessBursts(tools).map((burst) => burst.map((use) => use.id))).toEqual([["said-1", "a", "b"], ["said-2", "c"]]);
  expect(burstsForSteps(groupProcessBursts(tools), 2).map((list) => list.map((burst) => burst.map((use) => use.id)))).toEqual([[["said-1", "a", "b"]], [["said-2", "c"]]]);
  const live = renderToStaticMarkup(createElement(ChatProcessLog, { tools, active: true }));
  expect(live).toContain("再核对测试");
  expect(live).toContain("先看仓库");
  expect(live).toContain('data-chat-process-item="run_command"');
  expect(live).not.toContain("data-chat-doing");
  expect(live).not.toContain("data-chat-progress");
  const collapsed = renderToStaticMarkup(createElement(ChatProcessLog, { tools, active: true, defaultOpen: false }));
  expect(collapsed).toContain("data-chat-progress");
  expect(collapsed).toContain("再核对测试");
  expect(collapsed).not.toContain("先看仓库");
  expect(collapsed).not.toContain("data-chat-process-list");
  expect(collapsed).not.toContain("data-chat-doing");
  const commentary = renderToStaticMarkup(createElement(ChatProcessLog, { tools: tools.slice(0, -1), active: true, defaultOpen: false }));
  expect(commentary).toContain("data-chat-progress");
  expect(commentary).toContain("再核对测试");
  expect(commentary).not.toContain("data-chat-doing");
  const html = renderToStaticMarkup(createElement(ChatProcessLog, { tools, active: false, defaultOpen: true }));
  expect(html).toContain("data-chat-thinking-outside");
  expect(html).toContain("data-chat-tool-group");
  expect(html).toContain("h-7");
  // Consecutive tools stay folded until opened; a single later tool is its own thin row.
  expect(html.split('data-chat-process-item="run_command"').length - 1).toBe(1);
  expect(html).toContain('data-chat-process-item="run_command"');
  const firstThought = html.indexOf("先看仓库");
  const firstGroup = html.indexOf("data-chat-tool-group");
  const secondThought = html.indexOf("再核对测试");
  const lastTool = html.lastIndexOf('data-chat-process-item="run_command"');
  expect(firstThought).toBeGreaterThan(-1);
  expect(firstThought).toBeLessThan(firstGroup);
  expect(firstGroup).toBeLessThan(secondThought);
  expect(secondThought).toBeLessThan(lastTool);
  const outside = html.split("data-chat-tool-group")[0] ?? "";
  expect(outside).toContain("先看仓库");
  expect(outside).not.toContain('data-chat-process-item="run_command"');
});

it("keeps the step checklist free of an expand arrow", () => {
  const at = "2026-12-30T00:00:00.000Z";
  const tools: AgentToolUse[] = [
    { id: "plan", at, name: "Plan", what: "", status: "running", steps: [{ title: "Step 1", status: "done" }, { title: "Step 2", status: "running" }] },
    { id: "said-1", at, name: "Thinking", what: "先看仓库", output: "先看仓库", status: "success" },
    { id: "a", at, name: "Read", what: "a.ts", status: "success" },
    { id: "said-2", at, name: "Thinking", what: "再核对测试", output: "再核对测试", status: "success" },
    { id: "b", at, name: "Read", what: "b.ts", status: "success" },
  ];
  const live = renderToStaticMarkup(createElement(ChatProcessLog, { tools, active: true }));
  expect(live).toContain("再核对测试");
  expect(live).toContain("先看仓库");
  expect(live).not.toContain("data-chat-progress");
  expect(live).toContain("data-step-list");
  const collapsed = renderToStaticMarkup(createElement(ChatProcessLog, { tools, active: true, defaultOpen: false }));
  expect(collapsed).toContain("再核对测试");
  expect(collapsed).not.toContain("先看仓库");
  expect(collapsed).toContain("data-chat-progress");
  const liveOpen = renderToStaticMarkup(createElement(ChatProcessLog, { tools, active: true, defaultOpen: true }));
  expect(liveOpen).toContain("先看仓库");
  expect(liveOpen).toContain("再核对测试");
  expect(liveOpen).not.toContain("data-chat-progress");
  expect(live).not.toContain("data-step-interactions-toggle");
  expect(live).not.toContain("data-step-interactions=");
  const opened = renderToStaticMarkup(createElement(ChatProcessLog, { tools, active: false, defaultOpen: true }));
  expect(opened).toContain("Step 1");
  expect(opened).toContain("Step 2");
  expect(opened).toContain("先看仓库");
  expect(opened).not.toContain("data-step-interactions-toggle");
  expect(opened.indexOf("Step 1")).toBeLessThan(opened.indexOf("Step 2"));
});

it("keeps earlier public thoughts when selecting recent tool records", () => {
  const at = "2026-12-30T00:00:00.000Z";
  const tools: AgentToolUse[] = [
    { id: "plan", at, name: "Plan", what: "", status: "running" },
    { id: "said-1", at, name: "Thinking", what: "先看仓库", output: "先看仓库", status: "success" },
    ...Array.from({ length: 61 }, (_, i) => ({ id: `t${i}`, at, name: "Read", what: `f${i}`, status: "success" as const })),
    { id: "said-2", at, name: "Thinking", what: "再核对", output: "再核对", status: "success" },
  ];
  const kept = lastTools(tools, 60);
  expect(kept.map((u) => u.id)).toContain("said-1");
  expect(kept.map((u) => u.id)).toContain("said-2");
  expect(kept.map((u) => u.id)).toContain("plan");
  expect(kept.filter((u) => u.name === "Read")).toHaveLength(60);
  expect(kept.some((u) => u.id === "t0")).toBe(false);
  expect(kept.some((u) => u.id === "t60")).toBe(true);
});

it("keeps both ends of a long finished trace in the scrolling process panel", () => {
  const at = "2026-12-30T00:00:00.000Z";
  const tools: AgentToolUse[] = [
    { id: "said-first", at, name: "Thinking", what: "First public thought", output: "First public thought", status: "success" },
    ...Array.from({ length: 205 }, (_, i) => ({ id: `tool-${i}`, at, name: "Read", what: `file-${i}`, status: "success" as const })),
    { id: "said-last", at, name: "Thinking", what: "Last public thought", output: "Last public thought", status: "success" },
  ];
  const opened = renderToStaticMarkup(createElement(ChatProcessLog, { tools, active: false, defaultOpen: true }));
  expect(opened).toContain("data-chat-process-list");
  expect(opened).toContain("overflow-y-auto");
  expect(opened).toContain("First public thought");
  expect(opened).toContain("Last public thought");
});

it("folds the whole process once the reply is out", () => {
  const at = "2026-12-30T00:00:00.000Z";
  const tools: AgentToolUse[] = [
    { id: "said-1", at, name: "Thinking", what: "先看仓库", output: "先看仓库", status: "success" },
    { id: "a", at, name: "Read", what: "ToolLog.tsx", status: "success" },
  ];
  const done = renderToStaticMarkup(createElement(ChatProcessLog, { tools, active: false }));
  expect(done).not.toContain("data-chat-process-list");
  expect(done).not.toContain("先看仓库");
  expect(done).not.toContain('data-chat-process-item="Read"');
  expect(done).toContain("data-chat-doing");
  expect(done).toContain("ToolLog.tsx");
  expect(done).toContain("data-chat-summary-counts");
  const opened = renderToStaticMarkup(createElement(ChatProcessLog, { tools, active: false, defaultOpen: true }));
  expect(opened).toContain("data-chat-process-list");
  expect(opened).not.toContain("data-chat-doing");
  expect(opened).toContain("先看仓库");
  expect(opened).toContain('data-chat-process-item="Read"');
});

it("says a waiting chat is queued when the agent is busy elsewhere", () => {
  const html = renderToStaticMarkup(createElement(ChatProcessLog, { tools: [], active: true, claimed: false, queuedBehind: true, since: new Date().toISOString() }));
  expect(html).toContain("Queued behind other conversations");
  expect(html).not.toContain("Awaiting confirmation");
});

it("keeps the pending queue short, with reorder, and says the waiting messages go together", () => {
  const items = [
    message("q1", 2, { body: "first waiting", files: [] }),
    message("q2", 3, { body: "second waiting", files: [] }),
    message("q3", 4, { body: "third waiting", files: [] }),
  ];
  const html = renderToStaticMarkup(
    createElement(PendingQueueBar, {
      items,
      busy: false,
      room: 4,
      onRecall: () => undefined,
      onAction: () => undefined,
    }),
  );
  expect(html).toContain("data-chat-queue-together");
  expect(html).toContain("Sent together after this turn");
  expect(html).toContain("max-h-16");
  expect(html).toContain("data-queue-up");
  expect(html).toContain("data-queue-down");
  expect(html).toContain("data-queue-promote");
  expect(html).toContain("first waiting");
  const quoted = renderToStaticMarkup(
    createElement(PendingQueueBar, {
      items: [message("q4", 5, { body: "> claude: - quoted line\nplease check\n\nfollow up", files: [] })],
      busy: false,
      room: 4,
      onRecall: () => undefined,
      onAction: () => undefined,
    }),
  );
  expect(quoted).toContain("quoted line");
  expect(quoted).not.toContain("&gt; -");
  expect(quoted).not.toContain("> -");
});

describe("reply markdown copy, sidebar owner avatar, and global avatar hover titles", () => {
  it("renders a fixed-height Copy Markdown button on agent replies and falls back when clipboard API is absent", async () => {
    expect(renderToStaticMarkup(createElement(CopyMarkdownButton, { text: "   " }))).toBe("");
    const btnHtml = renderToStaticMarkup(createElement(CopyMarkdownButton, { text: "## Heading\n\n- item" }));
    expect(btnHtml).toContain("data-copy-markdown");
    expect(btnHtml).toContain('aria-label="Copy Markdown"');
    expect(btnHtml).toContain('title="Copy Markdown"');
    expect(btnHtml).toContain("h-7");
    expect(btnHtml).toContain('width="16" height="16"');
    expect(btnHtml).toContain("inline-grid");

    const space = {
      spaceId: "s1",
      allAgents: [{ id: "a1", name: "claude-macmini", kind: "claude-code", status: "online", scope: "global", paused: false, quota: null, runningTaskIds: [], tasksAtOnce: 2 }],
      tasks: [],
      openTask: () => {},
      openChat: () => {},
    } as unknown as AgentSpace;
    const reply = message("r1", 2, {
      fromType: "agent",
      fromAgentId: "a1",
      senderName: "claude-macmini",
      body: "**Done**\n\n- item",
      files: [],
      createdAt: "2026-12-31T08:00:00Z",
    });
    const replyHtml = renderToStaticMarkup(
      createElement(AgentSpaceProvider, {
        value: space,
        children: createElement(Said, {
          message: reply,
          tasks: [],
          talks: [],
          busy: false,
        }),
      }),
    );
    expect(replyHtml).toContain("data-chat-reply-actions");
    expect(replyHtml).toContain("h-8");
    expect(replyHtml).toContain("data-copy-markdown");
    expect(replyHtml).toContain('title="claude-macmini"');

    // Clipboard fallback via execCommand when navigator.clipboard is unavailable
    const origNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    const origDoc = Object.getOwnPropertyDescriptor(globalThis, "document");
    let copied = "";
    let removed = false;
    Object.defineProperty(globalThis, "navigator", { value: {}, configurable: true });
    Object.defineProperty(globalThis, "document", {
      value: {
        createElement: () => ({
          value: "",
          style: {},
          setAttribute: () => {},
          select: function (this: { value: string }) {
            copied = this.value;
          },
          remove: () => {
            removed = true;
          },
        }),
        body: { appendChild: () => {} },
        execCommand: (cmd: string) => cmd === "copy",
      },
      configurable: true,
    });
    try {
      expect(await copyText("```ts\nconst x = 1;\n```")).toBe(true);
      expect(copied).toBe("```ts\nconst x = 1;\n```");
      expect(removed).toBe(true);
    } finally {
      if (origNav) Object.defineProperty(globalThis, "navigator", origNav);
      else delete (globalThis as { navigator?: unknown }).navigator;
      if (origDoc) Object.defineProperty(globalThis, "document", origDoc);
      else delete (globalThis as { document?: unknown }).document;
    }
  });

  it("renders owner avatar for conversation list items and native hover titles on Avatar and AgentMark", () => {
    const initialsHtml = renderToStaticMarkup(createElement(Avatar, { name: "Carlos Zhou", url: null, size: 18 }));
    expect(initialsHtml).toContain('title="Carlos Zhou"');
    expect(initialsHtml).toContain("CZ");

    const imageHtml = renderToStaticMarkup(createElement(Avatar, { name: "Carlos Zhou", url: "/api/users/u1/avatar?v=1", size: 18 }));
    expect(imageHtml).toContain('<img src="/api/users/u1/avatar?v=1"');
    expect(imageHtml).toContain('title="Carlos Zhou"');

    const ownerHtml = renderToStaticMarkup(createElement(ChatOwnerAvatar, { chat: { ownerName: "Alice Wang", ownerAvatar: "/api/users/u2/avatar?v=2" }, size: 18 }));
    expect(ownerHtml).toContain('title="Alice Wang"');
    expect(ownerHtml).toContain("shrink-0");

    const fallbackHtml = renderToStaticMarkup(createElement(ChatOwnerAvatar, { chat: {}, size: 18 }));
    expect(fallbackHtml).toContain("<svg");
    expect(fallbackHtml).toContain("shrink-0");

    const markHtml = renderToStaticMarkup(createElement(AgentMark, { kind: "claude-code", size: 20, title: "claude-macmini" }));
    expect(markHtml).toContain('title="claude-macmini"');
  });

  it("keeps threshold and compact controls inside the context ring popover", () => {
    const render = (component: typeof ChatContextRing, native: boolean, contextTokens: number | null, contextLimit: number | null) =>
      renderToStaticMarkup(createElement(component, { native, contextTokens, contextLimit, canCompact: true,
        canEditConfig: true, onChangeConfig: () => {}, onCompact: () => {} }));
    const ring = render(ChatContextRing, true, 46000, 100000);
    expect(ring).toContain("46%");
    expect(ring).toContain('stroke-dashoffset="54"');
    expect(ring).toContain('aria-expanded="false"');
    expect(ring).not.toContain('type="range"');
    expect(ring).not.toContain("data-context-compact-button");
    expect(render(ChatContextRing, true, 101000, 100000)).toBe("");
    expect(render(ChatContextRing, true, 101000, 100000)).not.toContain("101%");
    expect(render(ChatContextRing, true, 100, null)).toBe("");
    expect(render(ChatContextRing, true, 0, 100000)).toContain("0%");
    const pending = render(ChatContextRing, true, null, 100000);
    expect(pending).toBe("");
    const panel = render(ChatContextPopoverBody, true, 46000, 100000);
    expect(panel).toContain('value="75"');
    expect(panel).toContain("data-context-compact-button");
    expect(render(ChatContextPopoverBody, true, null, 100000)).toMatch(/100[,.]?000/);
    expect(render(ChatContextPopoverBody, true, 100, null)).not.toContain('type="range"');
    const unsupportedRing = render(ChatContextRing, false, 46000, 100000);
    expect(unsupportedRing).toContain("46%");
    expect(unsupportedRing).toContain("h-7");
    const unsupportedPending = render(ChatContextRing, false, null, 100000);
    expect(unsupportedPending).toBe("");
    expect(render(ChatContextRing, false, 100, null)).toBe("");
    const unsupported = render(ChatContextPopoverBody, false, 100, 100000);
    expect(unsupported).not.toContain('type="range"');
    expect(unsupported).not.toContain("data-context-compact-button");
    expect(unsupported).toMatch(/100[,.]?000/);
    expect(render(ChatContextRing, false, null, 200000)).toBe("");
  });

  it("recalculates auto-compact when switching modes", () => {
    // Optimistic applyChatTune recalculates autoCompact immediately when switching modes
    const tunedChat: AgentChatInfo = {
      id: "c-ac",
      spaceId: "s1",
      projectId: null,
      title: "GPT-6",
      agentId: "a1",
      model: "gpt-6.3-astra",
      effort: "",
      summary: "",
      summarizedSeq: 0,
      waiting: false,
      contextTokens: 160_000,
      contextLimit: 258_400,
      autoCompactMode: "auto",
      autoCompactThreshold: null,
      autoCompactUnit: "chars",
      autoCompact: evaluateChatAutoCompact({ mode: "auto", chars: 25_400, messageCount: 10, contextTokens: 160_000, contextLimit: 258_400 }),
      createdAt: "2026-12-31T00:00:00.000Z",
      updatedAt: "2026-12-31T00:00:00.000Z",
    };
    expect(tunedChat.autoCompact?.nearThreshold).toBe(true);
    const turnedOffChat = applyChatTune(tunedChat, { autoCompactMode: "off" });
    expect(turnedOffChat.autoCompact).toMatchObject({ mode: "off", enabled: false, nearThreshold: false });
    const customChat = applyChatTune(tunedChat, { autoCompactMode: "custom", autoCompactThreshold: 250_000, autoCompactUnit: "tokens" });
    expect(customChat.autoCompact).toMatchObject({ mode: "custom", unit: "tokens", threshold: 250_000, nearThreshold: false });
    const switched = applyChatTune(tunedChat, { model: "gpt-4o" });
    expect(switched).toMatchObject({ model: "gpt-4o", contextTokens: null, contextLimit: 128_000 });
    expect(switched.autoCompact?.nearThreshold).toBe(false);
    const tuning = { models: [{ id: "gpt-4o", contextWindow: 200_000 }] };
    const trusted = applyChatTune(tunedChat, { model: "gpt-4o" }, tuning);
    expect(trusted).toMatchObject({ model: "gpt-4o", contextTokens: null, contextLimit: 200_000 });
    expect(trusted.autoCompact).toMatchObject({ unit: "chars", basis: "model_chars", threshold: 150_000, nearThreshold: false });
    expect(chatPreviewContextLimit(128_000, true, null, 200_000, 128_000)).toBe(200_000);
    expect(chatPreviewContextLimit(128_000, true, null, 400_000, 400_000)).toBe(128_000);
    expect(chatPreviewContextLimit(200_000, true, 12_000, 128_000, 128_000)).toBe(200_000);
    expect(chatPreviewContextLimit(258_400, false, null, 200_000, 128_000)).toBe(200_000);
  });

  it("recalculates auto-compact from the target agent's default model when the picker sends an empty model", () => {
    const tunedChat: AgentChatInfo = {
      id: "c-default",
      spaceId: "s1",
      projectId: null,
      title: "GPT-6",
      agentId: "a1",
      model: "gpt-6.3-astra",
      effort: "",
      summary: "",
      summarizedSeq: 0,
      waiting: false,
      contextTokens: 160_000,
      contextLimit: 258_400,
      autoCompactMode: "auto",
      autoCompactThreshold: null,
      autoCompactUnit: "chars",
      autoCompact: evaluateChatAutoCompact({ mode: "auto", chars: 25_400, messageCount: 10, contextTokens: 160_000, contextLimit: 258_400 }),
      createdAt: "2026-12-31T00:00:00.000Z",
      updatedAt: "2026-12-31T00:00:00.000Z",
    };
    expect(tunedChat.autoCompact?.nearThreshold).toBe(true);
    const target = {
      model: "gpt-6.2-sol",
      tuning: {
        model: true,
        models: [{ id: "gpt-6.2-sol", contextWindow: 475_000 }],
        efforts: ["low"],
        defaults: { model: "gpt-6.3-astra" },
      },
    };
    const switched = applyChatTune(tunedChat, { agentId: "a2", model: "", effort: "" }, target);
    expect(switched).toMatchObject({ agentId: "a2", model: "", contextTokens: null, contextLimit: 475_000 });
    expect(switched.autoCompact).toMatchObject({ unit: "chars", basis: "model_chars", threshold: 356_250, nearThreshold: false });
    const catalogLimit = 475_000;
    expect(chatPreviewContextLimit(switched.contextLimit, true, switched.contextTokens, catalogLimit, 475_000)).toBe(475_000);
    const defaultsOnly = applyChatTune(tunedChat, { agentId: "a2", model: "", effort: "" }, {
      model: "",
      tuning: { ...target.tuning, defaults: { model: "gpt-6.2-sol" } },
    });
    expect(defaultsOnly).toMatchObject({ contextTokens: null, contextLimit: 475_000 });
    expect(defaultsOnly.autoCompact).toMatchObject({ basis: "model_chars", threshold: 356_250, nearThreshold: false });
    const unknownDefault = applyChatTune(tunedChat, { agentId: "a3", model: "", effort: "" }, { model: "", tuning: { model: true, models: [], efforts: [] } });
    expect(unknownDefault.contextLimit).toBeNull();
    expect(unknownDefault.autoCompact).toMatchObject({ basis: "fallback_chars", threshold: 24_000, nearThreshold: true });
  });

  it("trims chat slash commands to /compact, /plan, /new by default and adds /review, /test only for repo-bound projects", () => {
    const noop = () => {};
    const names = (hasChat: boolean, hasRepoWorkspace: boolean) =>
      buildChatSlashCommands({
        hasChat,
        hasRepoWorkspace,
        onNew: noop,
        onPlan: noop,
        onReview: noop,
        onTest: noop,
        onCompact: noop,
      }).map((c) => c.name);

    expect(names(true, false)).toEqual(["compact", "plan", "new"]);
    expect(names(false, false)).toEqual(["plan", "new"]);
    expect(names(true, true)).toEqual(["compact", "plan", "new", "review", "test"]);
    for (const removed of ["files", "memory", "skills", "tasks", "status"]) {
      expect(names(true, true)).not.toContain(removed);
    }
  });
});

describe("archived project one-click restore UI", () => {
  it("renders one-click restore controls in both archived project sidebar row and banner for all members", () => {
    const qc = new QueryClient();
    const project: AgentProject = {
      id: "proj-1",
      spaceId: "space-1",
      ownerUserId: "other-owner",
      name: "Shared Archived",
      color: null,
      pageIds: [],
      rules: "",
      repository: "",
      assigneeAgentIds: [],
      reviewerAgentId: null,
      skipReview: true,
      memberAgentIds: [],
      removedAgentIds: [],
      archivedAt: "2026-12-31T00:00:00.000Z",
      createdAt: "2026-12-30T00:00:00.000Z",
      updatedAt: "2026-12-31T00:00:00.000Z",
    };

    const rowBtnHtml = renderToStaticMarkup(
      createElement(QueryClientProvider, {
        client: qc,
        children: createElement(ProjectUnarchiveIconButton, { spaceId: "space-1", projectId: "proj-1" }),
      }),
    );
    expect(rowBtnHtml).toContain('data-project-unarchive="proj-1"');
    expect(rowBtnHtml).toContain('aria-label="Unarchive"');

    const bannerHtml = renderToStaticMarkup(
      createElement(QueryClientProvider, {
        client: qc,
        children: createElement(ArchivedProjectBanner, { project }),
      }),
    );
    expect(bannerHtml).toContain("data-project-archived");
    expect(bannerHtml).toContain("data-project-unarchive");
    expect(bannerHtml).toContain("Archived");
    expect(bannerHtml).toContain("Unarchive");
  });
});

describe("historical conversation per-message reference action", () => {
  it("renders 'Reference in chat' action on both agent and human messages even in read-only/archived chats", () => {
    const space = {
      spaceId: "space-1",
      allAgents: [],
      tasks: [],
      openTask: () => {},
      openChat: () => {},
    } as unknown as AgentSpace;
    const agentMsg = message("m-agent-1", 2, {
      fromType: "agent",
      senderName: "claude-code",
      body: "Use WAL mode for SQLite.",
      files: [],
      createdAt: "2026-12-31T08:00:00Z",
    });
    const humanMsg = message("m-human-1", 1, {
      fromType: "human",
      senderName: "Alice",
      body: "Which journal mode should we use?",
      files: [],
      createdAt: "2026-12-31T07:59:00Z",
    });

    const agentHtml = renderToStaticMarkup(
      createElement(AgentSpaceProvider, {
        value: space,
        children: createElement(Said, {
          message: agentMsg,
          tasks: [],
          talks: [],
          onReferenceToChat: () => {},
          referenceTargets: [],
          busy: false,
        }),
      }),
    );
    expect(agentHtml).toContain('data-chat-ref-message="m-agent-1"');

    const humanHtml = renderToStaticMarkup(
      createElement(AgentSpaceProvider, {
        value: space,
        children: createElement(Said, {
          message: humanMsg,
          tasks: [],
          talks: [],
          onReferenceToChat: () => {},
          referenceTargets: [],
          busy: false,
        }),
      }),
    );
    expect(humanHtml).toContain('data-chat-ref-message="m-human-1"');

    const editableHtml = renderToStaticMarkup(
      createElement(AgentSpaceProvider, {
        value: space,
        children: createElement(Said, {
          message: humanMsg,
          tasks: [],
          talks: [],
          onRewind: () => {},
          busy: false,
        }),
      }),
    );
    expect(editableHtml).toContain("data-chat-rewind");
    expect(editableHtml).not.toContain("data-chat-edit");
    expect(editableHtml).not.toContain("data-chat-retry");
    expect(agentHtml).toContain("Quote from here");

    const branchedHtml = renderToStaticMarkup(
      createElement(AgentSpaceProvider, {
        value: space,
        children: createElement(Said, {
          message: humanMsg,
          tasks: [],
          talks: [],
          onRewind: () => {},
          branch: { index: 2, total: 3, branchIds: ["b1", "m-human-1", "b3"] },
          onSwitchBranch: () => {},
          busy: false,
        }),
      }),
    );
    expect(branchedHtml).toContain("data-chat-branch");
    expect(branchedHtml).toContain("data-chat-branch-prev");
    expect(branchedHtml).toContain("data-chat-branch-next");
    expect(branchedHtml).toContain("2 / 3");

    const firstBranchHtml = renderToStaticMarkup(
      createElement(AgentSpaceProvider, {
        value: space,
        children: createElement(Said, {
          message: humanMsg,
          tasks: [],
          talks: [],
          branch: { index: 1, total: 2, branchIds: ["m-human-1", "b2"] },
          onSwitchBranch: () => {},
          busy: false,
        }),
      }),
    );
    expect(firstBranchHtml).toMatch(/disabled=""[^>]*data-chat-branch-prev=""/);
    expect(firstBranchHtml).not.toMatch(/disabled=""[^>]*data-chat-branch-next=""/);

    // While a rewind resend is in-flight optimistically, server messages from replaceFromSeq onward stay hidden.
    const mergedRewind = mergeOptimisticMessages(
      [
        message("m1", 1, { body: "first" }),
        message("a1", 2, { fromType: "agent", body: "reply 1" }),
        message("m2", 3, { body: "second" }),
        message("a2", 4, { fromType: "agent", body: "reply 2" }),
      ],
      [{ tempId: "opt-rewind", body: "m2 edited", files: [], mode: "queue", createdAt: "2026-01-01T00:00:00.000Z", status: "sending", replaceId: "m2", replaceFromSeq: 3 }],
      "space-1",
      "chat:c1",
    );
    expect(mergedRewind.messages.map((m) => m.id)).toEqual(["m1", "a1", "opt-rewind"]);
  });

  it("keeps the same six-message quote range on fork and existing-chat paths, and drops invisible messages", () => {
    const source = {
      id: "priv-1",
      spaceId: "space-1",
      projectId: null,
      title: "Private notes",
    };
    const visible = Array.from({ length: 8 }, (_, i) => message(`m${i + 1}`, i + 1, { body: `line ${i + 1}`, kind: "message" }));
    const messages = [
      visible[0]!,
      message("rcpt-1", 2, { fromType: "agent", kind: "message", body: "receipt" }),
      visible[1]!,
      message("sw-1", 4, { fromType: "system", kind: "status_update", body: "switched" }),
      ...visible.slice(2),
    ];
    const ids = quoteFromHereMessageIds(messages, "m8");
    expect(ids).toEqual(["m3", "m4", "m5", "m6", "m7", "m8"]);
    expect(ids).not.toContain("rcpt-1");
    expect(ids).not.toContain("sw-1");
    expect(ids).not.toContain("m1");
    expect(ids).not.toContain("m2");

    const windowed = [
      message("m1", 1, { body: "line 1", kind: "message" }),
      message("m2", 2, { body: "line 2", kind: "message" }),
      message("m3", 3, { body: "line 3", kind: "message" }),
      message("m4", 4, { body: "line 4", kind: "message" }),
      message("m5", 5, { body: "line 5", kind: "message" }),
      message("rcpt-1", 6, { fromType: "agent", kind: "message", body: "receipt" }),
      message("sw-1", 7, { fromType: "system", kind: "status_update", body: "switched" }),
      message("m6", 8, { body: "line 6", kind: "message" }),
    ];
    expect(quoteFromHereMessageIds(windowed, "m6")).toEqual(["m1", "m2", "m3", "m4", "m5", "m6"]);

    const chatView = readFileSync(path.join(import.meta.dirname, "../src/agents/ChatView.tsx"), "utf8");
    expect(chatView).toContain("handoffQuoteFromHere({");
    expect(chatView).toContain("onOpen(openChatId, { spaceId, projectId })");
    // Begun from a project chat listed outside its project, the new chat opens where its draft was left.
    expect(openChatParams(new URLSearchParams("task=chat&chat=a"), "new", "p1").toString()).toBe("task=chat&chat=new&project=p1");
    expect(openChatParams(new URLSearchParams("task=chat&chat=a"), "new", null).toString()).toBe("task=chat&chat=new");

    const fork = handoffQuoteFromHere({
      messages: windowed,
      messageId: "m6",
      targetChatId: "new",
      chat: source,
      spaceId: "space-1",
      projectId: null,
      agentIds: ["agent-a"],
    });
    expect(fork.draftName).toBe("chat:space-1:agent-a");
    expect(fork.openChatId).toBe("new");
    expect(fork.messageIds).toEqual(["m1", "m2", "m3", "m4", "m5", "m6"]);
    const forkDraft = takeKept(`${fork.draftName}:text`, "");
    expect(forkDraft).toContain("ref=messages");
    expect(forkDraft).toContain("msgs=m1%2Cm2%2Cm3%2Cm4%2Cm5%2Cm6");
    expect(forkDraft).not.toContain("project=");

    keep("chat:priv-2:text", "", () => "continue");
    const existing = handoffQuoteFromHere({
      messages: windowed,
      messageId: "m6",
      targetChatId: "priv-2",
      chat: source,
      spaceId: "space-1",
      projectId: null,
    });
    expect(existing.draftName).toBe("chat:priv-2");
    expect(existing.openChatId).toBe("priv-2");
    expect(existing.messageIds).toEqual(fork.messageIds);
    const existingDraft = takeKept(`${existing.draftName}:text`, "");
    expect(existingDraft.startsWith("continue")).toBe(true);
    expect(existingDraft).toContain("msgs=m1%2Cm2%2Cm3%2Cm4%2Cm5%2Cm6");

    const targets = quoteTargetChats(
      [
        { id: "priv-1", projectId: null, archived: false, readOnly: false, updatedAt: "2026-01-02T00:00:00Z" },
        { id: "priv-2", projectId: null, archived: false, readOnly: false, updatedAt: "2026-01-03T00:00:00Z" },
        { id: "proj-1", projectId: "p1", archived: false, readOnly: false, updatedAt: "2026-01-04T00:00:00Z" },
        { id: "peer-1", projectId: "p1", archived: false, readOnly: true, updatedAt: "2026-01-05T00:00:00Z" },
        { id: "old-1", projectId: null, archived: true, readOnly: false, updatedAt: "2026-01-06T00:00:00Z" },
      ] as AgentChatInfo[],
      "priv-1",
      null,
    );
    expect(targets.map((c) => c.id)).toEqual(["priv-2"]);
    expect(
      quoteTargetChats(
        [
          { id: "proj-a", projectId: "p1", archived: false, readOnly: false, updatedAt: "2026-01-02T00:00:00Z" },
          { id: "proj-b", projectId: "p1", archived: false, readOnly: false, updatedAt: "2026-01-03T00:00:00Z" },
          { id: "priv-2", projectId: null, archived: false, readOnly: false, updatedAt: "2026-01-04T00:00:00Z" },
        ] as AgentChatInfo[],
        "proj-a",
        "p1",
      ).map((c) => c.id),
    ).toEqual(["proj-b"]);
  });
});

describe("conversation addressing", () => {
  it("sends one mention to that agent, several mentions to those agents, and no mention to the current agent while everyone knows", () => {
    expect(chatAddressOf(["b"], "a", ["a", "b", "c"])).toEqual({ toAgentId: "a", mentions: ["b"] });
    expect(chatAddressOf(["b", "c"], "a", ["a", "b", "c"])).toEqual({ toAgentId: "a", mentions: ["b", "c"] });
    expect(chatAddressOf([], "a", ["a", "b"])).toEqual({ toAgentId: "a", mentions: ["a", "b"] });
  });

  it("keeps a message open until every mentioned agent has replied", () => {
    const asked = { id: "m", seq: 1, fromType: "human" as const, kind: "message" as const, replyToId: null, toAgentId: null, mentions: ["a", "b"] };
    const first = { id: "ra", seq: 2, fromType: "agent" as const, kind: "message" as const, replyToId: "m", fromAgentId: "a", toAgentId: null };
    const second = { id: "rb", seq: 3, fromType: "agent" as const, kind: "message" as const, replyToId: "m", fromAgentId: "b", toAgentId: null };
    expect(unanswered([asked, first]).map((item) => item.id)).toEqual(["m"]);
    expect(unanswered([asked, first, second])).toEqual([]);
  });
});

describe("chat list rendering & deferred panel queries", () => {
  it("applies content-visibility class on message rows except while editing, and defines auto intrinsic sizing", () => {
    const css = fs.readFileSync(path.join(import.meta.dirname, "../src/index.css"), "utf8");
    expect(css).toMatch(/\.ag-chat-item\s*\{[^}]*content-visibility:\s*auto;[^}]*contain-intrinsic-size:\s*auto\s+\d+px;/s);

    const space = {
      spaceId: "s1",
      name: "Space",
      canEdit: true,
      agents: [],
      allAgents: [],
      projects: [],
      tasks: [],
      openTask: () => {},
      openAgent: () => {},
    } as never;
    const baseMsg = {
      id: "m1",
      seq: 1,
      threadId: "chat:c1",
      fromType: "human" as const,
      fromAgentId: null,
      toAgentId: null,
      senderName: "User",
      kind: "message" as const,
      body: "Hello",
      files: [],
      mentions: [],
      replyToId: null,
      createdAt: "2026-01-01T00:00:00Z",
    } as unknown as AgentMessageInfo;
    const renderSaid = (msg: AgentMessageInfo) =>
      renderToStaticMarkup(
        createElement(
          QueryClientProvider,
          { client: new QueryClient() },
          createElement(
            MemoryRouter,
            null,
            createElement(AgentSpaceProvider, {
              value: space,
              children: createElement(Said, {
                message: msg,
                tasks: [],
                talks: [],
                busy: false,
              }),
            }),
          ),
        ),
      );
    expect(renderSaid(baseMsg)).toContain("ag-chat-item");
    expect(renderSaid({ ...baseMsg, id: "m2", fromType: "agent", senderName: "Agent" })).toContain("ag-chat-item");
  });

  it("defers non-first-paint queries and drawer mounting in ChatView", () => {
    const src = fs.readFileSync(path.join(import.meta.dirname, "../src/agents/ChatView.tsx"), "utf8");
    expect(src).toContain("useWorkspaceTree(spaceId, scope, filesOpen || mentionActive)");
    expect(src).toContain("useInstalledSkills(mentionActive)");
    expect(src).toContain("enabled: !!projectId && mentionActive");
    expect(src).toContain("enabled: Boolean(chat && read.data && !waiting && lastTalk?.fromType === \"agent\")");
    expect(src).toContain("{filesOpen && (\n        <WorkspaceFilesDrawer");
  });
});
