import { usageText } from "../src/agents/Usage";
import { createElement } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { t, AGENT_EVENT_TYPES, chosenModel, isQuotaThresholdReached, leastLeft, leftOf, setLocaleResolver, sanitizeAgentText, sortPlanWindows, type AgentInfo, type AgentMessageInfo, type AgentQuota, type AgentTaskInfo } from "@nootion/shared";
import {
  agentBlockedCount,
  agentsOf,
  blockedText,
  common,
  criteriaOf,
  groupTasks,
  isStalled,
  lastSign,
  failure,
  holdersOf,
  inProject,
  mayChange,
  progressText,
  resultText,
  stageOf,
  stepStates,
  testText,
  workloadOf,
  AgentSpaceProvider,
  type AgentInSpaces,
  type AgentSpace,
} from "../src/agents/data";
import { standing } from "../src/agents/Board";
import { nextProjectRailClick, nextRailOpen, RailSheet } from "../src/agents/pane";
import { rollupProgress } from "../src/agents/CollaborationView";
import { agentState, clock, kindName, loadOf, QuotaRing, quotaModelLayer, quotaRingWindows, quotaText } from "../src/agents/parts";
import fs from "node:fs";
import path from "node:path";
import { inheritedPageIds, matching, togglePageId } from "../src/agents/PageTree";
import { addProjectRepository, removeProjectRepository } from "../src/agents/ProjectDialog";
import { Limit, whyNoPlan, windowName } from "../src/agents/PlanUsage";
import { AgentRow, healthOf } from "../src/agents/QuotaView";
import { formatWorkDirBytes, keyLoginText, groupAccountsByRunnerAndCli, runnerNeedsUpdate, RunnerControlSection, RunnerAccountBlock, ThresholdModal, visibleRunnerCommand } from "../src/agents/RunnerControlSection";
import { ConnectAgentsDialog } from "../src/agents/ConnectAgents";
import { blocksOf } from "../src/agents/RichText";
import { mentionedAgents } from "../src/agents/Mentions";
import { ModelPicker, defaultOf, effortWith, settingsDefaultModel } from "../src/agents/ModelPicker";
import { hasSavedCliOrder, moveCliKind, placeCliKind, readCliOrder, reorderDisplayedCliKinds, shiftDisplayedCliKind, sortAgentsForPicker } from "../src/agents/cliOrder";
import { asOne, withoutItem } from "../src/agents/NewTask";
import { foldTalks, groupFeedByTask, newestFirst, sentence, Timeline } from "../src/agents/Timeline";
import { TaskActions } from "../src/agents/TaskView";
import { formatToolDuration, ToolLog } from "../src/agents/ToolLog";

const task = (id: string, status: AgentTaskInfo["status"], extra: Partial<AgentTaskInfo> = {}) =>
  ({ id, status, priority: "medium", updatedAt: "2026-01-01T00:00:00Z", claimedAt: null, resultSummary: null, ...extra }) as AgentTaskInfo;

describe("the plans of the agents", () => {
  const now = new Date("2026-12-28T10:00:00Z");
  const limit = { name: "", minutes: 300, usedPercent: 40.4, resetsAt: "2026-12-28T12:00:00Z" };

  it("show what is left, and nothing that is no longer true", () => {
    expect(leftOf(limit, now)).toEqual({ percent: 60, begun: false });
    expect(leftOf({ ...limit, usedPercent: 130 }, now).percent).toBe(0);
    expect(leftOf({ ...limit, usedPercent: null }, now)).toEqual({ percent: null, begun: false });
    expect(leftOf({ ...limit, resetsAt: "2026-12-28T09:00:00Z" }, now)).toEqual({ percent: null, begun: true });
  });

  it("count by the limit that is reached first", () => {
    const plan = (...usedPercent: (number | null)[]) => ({ plan: { at: now.toISOString(), windows: usedPercent.map((u) => ({ ...limit, usedPercent: u })) } });
    expect(leastLeft(plan(35, 96, null), now)).toBe(4);
    expect(leastLeft(plan(null), now)).toBeNull();
    expect(leastLeft({ plan: null }, now)).toBeNull();
  });

  it("are named by their length", () => {
    expect(windowName(limit)).toBe("5 hours");
    expect(windowName({ name: "opus", minutes: 10_080 })).toBe("7 days · opus");
    expect(windowName({ name: "", minutes: null })).toBe("Limit");
  });

  it("shows a plan window period and model pool on two lines", () => {
    const html = renderToStaticMarkup(
      createElement(Limit, { window: { name: "Claude and GPT models", minutes: 300, usedPercent: 10, resetsAt: null } }),
    );
    expect(html).toContain("Claude and GPT models");
    expect(html).toContain("h-24");
    expect(html.indexOf("Claude and GPT models")).toBeGreaterThan(html.indexOf("5"));
  });

  it("shows extra paid usage as money, not as a remaining percentage", () => {
    const html = renderToStaticMarkup(
      createElement(Limit, { window: { name: "pay-as-you-go", minutes: null, usedPercent: 0, resetsAt: null, usedCents: 0, limitCents: 500 } }),
    );
    expect(html).toContain("Extra usage cap");
    expect(html).toContain("$5.00 left");
    expect(html).toContain("$0.00 used of $5.00");
    expect(html).not.toContain("100% left");
    expect(html).not.toContain("% left");
  });

  it("say why there is nothing to show", () => {
    expect(whyNoPlan({ kind: "codex", plan: { at: now.toISOString(), windows: [limit] } })).toBe("");
    expect(whyNoPlan({ kind: "codex", plan: null })).toContain("Nothing told yet");
    expect(whyNoPlan({ kind: "antigravity", plan: null })).toContain("Google account");
    expect(whyNoPlan({ kind: "opencode", plan: null })).toContain("Nothing told yet");
    expect(whyNoPlan({ kind: "codex", name: "key · ****2004", plan: { at: now.toISOString(), windows: [limit] } })).toBe("No data yet");
    expect(whyNoPlan({ kind: "codex", name: "key · ****2004", plan: { at: now.toISOString(), windows: [{ name: "credit", minutes: null, usedPercent: 20, resetsAt: null, usedCents: 100, limitCents: 500 }] } })).toBe("");
  });

  it("retains the last reset timestamp when a window has already reset (begun=true)", () => {
    const past = "2020-01-01T03:40:00.000Z";
    const w = { name: "", minutes: 300, usedPercent: 40, resetsAt: past };
    const enHtml = renderToStaticMarkup(createElement(Limit, { window: w }));
    expect(enHtml).toContain("Started over since, nothing told yet");
    expect(enHtml).toContain(`reset ${clock(past)}`);

    setLocaleResolver(() => "zh");
    try {
      const zhHtml = renderToStaticMarkup(createElement(Limit, { window: w }));
      expect(zhHtml).toContain("已重置，尚无新数据");
      expect(zhHtml).toContain(`${clock(past)} 已重置`);
    } finally {
      setLocaleResolver(() => "en");
    }
  });

  it("shows both short (5h) and long (7d) remaining quotas in QuotaRing on a single non-wrapping line", () => {
    const future = new Date(Date.now() + 3_600_000).toISOString();
    const past = "2020-01-01T03:40:00.000Z";
    const agyPlan = {
      at: future,
      windows: [
        { name: "Gemini", minutes: 300, usedPercent: 20, resetsAt: future },
        { name: "Gemini", minutes: 10_080, usedPercent: 10, resetsAt: future },
        { name: "Claude + GPT", minutes: 300, usedPercent: 85, resetsAt: future },
        { name: "Claude + GPT", minutes: 10_080, usedPercent: 40, resetsAt: future },
      ],
    };
    const all = quotaRingWindows(agyPlan, null, "antigravity");
    expect(all.entries.map((e) => `${e.period}:${e.percent}`)).toEqual(["5h:15", "7d:60"]);
    const gemini = quotaRingWindows(agyPlan, null, "antigravity", "gemini-4-neon");
    expect(gemini.entries.map((e) => `${e.period}:${e.percent}`)).toEqual(["5h:80", "7d:90"]);

    // No model chosen: a row per pool, and the pool that ran out is the only one at zero.
    const spent = { ...agyPlan, windows: agyPlan.windows.map((w) => (w.name === "Gemini" ? w : { ...w, usedPercent: w.minutes === 300 ? 0 : 99 })) };
    const rows = renderToStaticMarkup(createElement(QuotaRing, { plan: spent, kind: "antigravity", quota: { state: "exhausted" } }));
    expect(rows).toContain('data-quota-pools="2"');
    expect([...rows.matchAll(/data-quota-windows="([^"]*)"/g)].map((m) => m[1]).sort()).toEqual(["5h:100,7d:0", "5h:80,7d:90"]);
    expect(quotaRingWindows(spent, { state: "exhausted" }, "antigravity", "gemini-4-neon").percent).toBe(80);
    expect(renderToStaticMarkup(createElement(QuotaRing, { plan: null, kind: "antigravity", showEmpty: true }))).toContain("No quota data");
    const html = renderToStaticMarkup(createElement(QuotaRing, { plan: agyPlan, kind: "antigravity", model: "gemini-4-neon" }));
    expect(html).toContain('data-quota-windows="5h:80,7d:90"');
    expect(html).toContain("whitespace-nowrap");
    expect(html).toContain("tabular-nums");
    expect(html).toContain(">80%<");
    expect(html).toContain(">5h<");
    expect(html).toContain(">90%<");
    expect(html).toContain(">7d<");

    // When 5h has already reset (begun=true) and 7d is still active, show only the valid 7d window
    const partialPlan = {
      at: future,
      windows: [
        { name: "", minutes: 300, usedPercent: 10, resetsAt: past },
        { name: "", minutes: 10_080, usedPercent: 35, resetsAt: future },
      ],
    };
    expect(quotaRingWindows(partialPlan, null, "claude-code").entries.map((e) => `${e.period}:${e.percent}`)).toEqual(["7d:65"]);
  });

  it.each([[10_080, "7d"], [43_200, "30d"]])("keeps a standalone Grok window of %i minutes in the long column", (minutes, period) => {
    const plan = { at: new Date().toISOString(), windows: [{ name: "Grok", minutes, usedPercent: 1, resetsAt: null }] };
    const html = renderToStaticMarkup(createElement(QuotaRing, { plan, kind: "grok-build", alignPeriods: true }));
    expect(html).toContain(`data-quota-windows="${period}:99"`);
    expect(html).toContain("col-start-2");
    expect(html).not.toContain("col-start-1");
  });

  it("shows 0% left on the exhausted window even when the plan still reports 1%", () => {
    const future = new Date(Date.now() + 3_600_000).toISOString();
    const plan = {
      at: future,
      windows: [
        { name: "", minutes: 300, usedPercent: 99, resetsAt: future },
        { name: "", minutes: 10_080, usedPercent: 31, resetsAt: future },
      ],
    };
    const quota = { state: "exhausted" as const, reason: "limit", since: future, resetsAt: future };
    const html = renderToStaticMarkup(createElement(Limit, { window: plan.windows[0]!, plan, quota }));
    expect(html).toContain("0% left");
    expect(html).not.toContain("1% left");
    const weekly = renderToStaticMarkup(createElement(Limit, { window: plan.windows[1]!, plan, quota }));
    expect(weekly).toContain("69% left");
    expect(quotaRingWindows(plan, quota, "codex").entries.map((e) => `${e.period}:${e.percent}`)).toEqual(["5h:0", "7d:69"]);
  });
});

describe("when a task last gave a sign of itself", () => {
  const at = (min: number) => new Date(Date.UTC(2026, 0, 1, 10, min)).toISOString();
  const now = new Date(at(10)).getTime();
  const seen = (min: number) => ({ at: at(min), toolCalls: 3, filesChanged: 1, tools: [] });

  it("uses the latest task report and leaves unreported tasks without a report time", () => {
    const edited = { updatedAt: at(9), activity: seen(8) };
    expect(lastSign({ activity: null })).toBeNull();
    expect(lastSign(edited)).toBe(at(8));
    expect(lastSign({ activity: { ...seen(2), heartbeatAt: at(8) } })).toBe(at(8));
  });

  it("warns after five minutes without a report, measured from claim until the first report", () => {
    expect(isStalled({ updatedAt: at(9), claimedAt: at(4), activity: null }, now)).toBe(true);
    expect(isStalled({ updatedAt: at(5), activity: null }, now)).toBe(true);
    expect(isStalled({ updatedAt: at(9), activity: seen(3) }, now)).toBe(true);
    expect(isStalled({ updatedAt: at(1), activity: seen(6) }, now)).toBe(false);
    expect(isStalled({ updatedAt: at(1), activity: { ...seen(2), heartbeatAt: at(8) } }, now)).toBe(false);
  });
});

describe("what agents do side by side", () => {
  const agent = (runningTaskIds: string[], more: Partial<AgentInfo> = {}) =>
    ({ id: "me", name: "claude", scope: "global", status: "busy", tasksAtOnce: 2, runningTaskIds, quota: null, paused: false, parentAgentId: null, ...more }) as AgentInfo;
  const mine = (id: string, status: AgentTaskInfo["status"], more: Partial<AgentTaskInfo> = {}) =>
    task(id, status, { assigneeAgentId: "me", assigneeAgentIds: ["me"], invited: [], dependsOn: [], openQuestion: null, blockedReason: null, progressNote: null, ...more });
  const says = (on: AgentInfo, t: AgentTaskInfo, tasks: AgentTaskInfo[] = []) => standing(t, { allAgents: [on], userId: "u", tasks }).says;

  it("is told as so many of so many, but for conversations and who is away", () => {
    expect(loadOf(agent(["a"]))).toBe("1/2");
    expect(loadOf(agent([], { status: "offline" }))).toBe("");
    expect(loadOf(agent(["a"], { scope: "conversation" }))).toBe("");
  });

  it("says why a task waits: for its turn, not when there is room or another task to be done first", () => {
    const full = agent(["a", "b"]);
    expect(says(full, mine("c", "todo"))).toBe("claude 2/2 · waits its turn");
    // Let go on, but not begun again yet.
    expect(says(full, mine("c", "in_progress"))).toBe("claude 2/2 · waits its turn");
    expect(says(full, mine("a", "in_progress"))).toBe("In progress");
    expect(says(agent(["a"]), mine("c", "todo"))).toBe("To do");
    expect(says(full, mine("c", "todo", { dependsOn: ["z"] }), [task("z", "in_progress")])).toBe("To do");
    expect(says(agent([], { quota: { state: "exhausted", reason: "", resetsAt: null, since: "" } as AgentQuota }), mine("c", "todo"))).toBe("claude · Plan used up");
  });

  it("tells a review under way from one that waits", () => {
    const review = mine("a", "in_review", { assigneeAgentId: "ben", reviewerAgentId: "me" });
    expect(says(agent(["a"]), review)).toBe("Being reviewed");
    expect(says(agent([]), review)).toBe("In review");
  });

  it("counts blocked tasks assigned to an agent for the sidebar indicator", () => {
    const tasks = [
      mine("b1", "blocked"),
      task("b2", "blocked", { assigneeAgentId: null, assigneeAgentIds: ["me"] }),
      task("b3", "blocked", { assigneeAgentId: "other", assigneeAgentIds: ["me"] }),
      mine("ok", "in_progress"),
      mine("done", "done"),
    ];
    expect(agentBlockedCount([agent([])], tasks)).toBe(2);
    expect(agentBlockedCount([agent([], { id: "other" })], tasks)).toBe(1);
    expect(agentBlockedCount([agent([], { id: "none" })], tasks)).toBe(0);
  });
});

describe("the agents' tasks", () => {
  afterEach(() => setLocaleResolver(() => "en"));

  it("are grouped by stage, a cancelled one never counted as open", () => {
    const groups = groupTasks([
      task("a", "cancelled"),
      task("b", "todo"),
      task("c", "blocked"),
      task("d", "in_progress"),
      task("e", "todo", { priority: "urgent" }),
    ]);
    expect(groups.closed.map((x) => x.id)).toEqual(["a"]);
    expect(groups.attention.map((x) => x.id)).toEqual(["c"]);
    expect(groups.active.map((x) => x.id)).toEqual(["d"]);
    expect(groups.todo.map((x) => x.id)).toEqual(["e", "b"]);
  });

  it("show how far they are", () => {
    expect(stepStates(task("a", "in_review"))).toEqual(["past", "past", "past", "current", "next"]);
    expect(stepStates(task("a", "blocked", { claimedAt: "2026-01-01T00:00:00Z" }))).toEqual(["past", "past", "problem", "next", "next"]);
    expect(stepStates(task("a", "done"))).toEqual(["past", "past", "past", "past", "past"]);
    expect(stepStates(task("a", "cancelled"))).not.toContain("current");
  });

  it("stand on the page of whoever has them", () => {
    const on = (id: string, status: AgentTaskInfo["status"], extra: Partial<AgentTaskInfo> = {}) =>
      task(id, status, { createdAt: "2026-01-01T00:00:00Z", assigneeAgentId: null, assigneeAgentIds: [], ...extra });
    const load = workloadOf(
      [{ id: "me" }],
      [
        on("run", "in_progress", { assigneeAgentId: "me", assigneeAgentIds: ["me"] }),
        on("later", "todo", { assigneeAgentIds: ["me", "ben"], createdAt: "2026-01-02T00:00:00Z" }),
        on("first", "todo", { assigneeAgentIds: ["me"], priority: "urgent", createdAt: "2026-01-03T00:00:00Z" }),
        on("handed", "in_progress", { assigneeAgentId: "ben", assigneeAgentIds: ["ben"], pendingHandoffToAgentId: "me" }),
        // Was given to it once, and went to someone else.
        on("gone", "in_progress", { assigneeAgentId: "ben", assigneeAgentIds: ["me", "ben"] }),
        on("asks", "in_progress", { assigneeAgentId: "ben", openQuestion: { question: { askedAgentId: "me" } } as AgentTaskInfo["openQuestion"] }),
        on("stuck", "blocked", { assigneeAgentId: "me" }),
        on("look", "in_review", { assigneeAgentId: "ben", reviewerAgentId: "me" }),
        on("past", "done", { assigneeAgentId: "me" }),
      ],
    );
    const ids = Object.fromEntries(Object.entries(load).map(([key, list]) => [key, (list as AgentTaskInfo[]).map((x) => x.id)]));
    expect(ids).toEqual({ running: ["run"], queued: ["first", "handed", "later"], asked: ["asks"], stopped: ["stuck"], review: ["look"], finished: ["past"] });
    expect(holdersOf({ assigneeAgentId: "ben", assigneeAgentIds: ["me", "ben"] })).toEqual(["ben"]);
    expect(holdersOf({ assigneeAgentId: null, assigneeAgentIds: ["me", "ben"] })).toEqual(["me", "ben"]);
  });

  it("tell what the agent did, not what its runner did", () => {
    const framed =
      "### What was done\nLogin fixed.\n\n### Files changed\n- `a.ts`\n\n### Test results\nCLI headless run exited with code 0\n\n### Remaining notes\nCompleted execution via Claude Code";
    expect(resultText(framed)).toBe("Login fixed.\n\n**Files changed**\n- `a.ts`");
    expect(resultText("Login fixed.")).toBe("Login fixed.");
    expect(testText("CLI headless run exited with code 0")).toBe("");
    expect(testText("128 passed")).toBe("128 passed");
    expect(progressText("Prepared worktree on branch agent/x")).toBe("");
    expect(progressText("Half way")).toBe("Half way");
    expect(failure('Execution failed: a tool required the "mcp" permission … so it was auto-denied')?.said).toBe(
      "The command line wasn't allowed to use its tools",
    );
    expect(failure("Execution failed: exit 1")).toEqual({ said: "The command line failed", detail: "exit 1" });
    expect(failure("No design yet")).toBeNull();
  });

  it("show the latest first, and what was reported in a row as one", () => {
    const event = (id: string, at: string, eventType: string, note = "", agentId = "a") =>
      ({ id, at, message: null, event: { id, eventType, agentId, taskId: "t", payload: { progressNote: note } } }) as unknown as Parameters<
        typeof newestFirst
      >[0][number];
    const { items: shown } = newestFirst([
      event("made", "1", "task_created"),
      event("p1", "2", "task_progress", "one"),
      event("machine", "3", "task_progress", "Prepared worktree on branch x"),
      event("p2", "4", "task_progress", "two"),
      event("other", "5", "task_progress", "hers", "b"),
      event("sent", "5", "task_submitted"),
    ]);
    expect(shown.map((x) => [x.id, x.more.map((e) => e.id)])).toEqual([
      ["sent", []],
      ["other", []],
      ["p2", ["p1"]],
      ["made", []],
    ]);
  });

  it("fold a start into one line, and what only keeps things running apart, whatever happens to other tasks", () => {
    let at = 0;
    const event = (id: string, eventType: string, payload: object = {}, taskId = "t") =>
      ({ id, at: String(++at), message: null, event: { id, eventType, agentId: "a", agentName: "a", taskId, payload } }) as unknown as Parameters<typeof newestFirst>[0][number];
    const { items, system } = newestFirst([
      event("claim", "task_claimed"),
      event("start", "task_progress", { progressNote: "Started" }),
      event("beat", "registered"),
      event("p1", "task_progress", { progressNote: "one", percent: 10 }),
      event("else", "task_progress", { progressNote: "hers" }, "u"),
      event("p2", "task_progress", { progressNote: "two", percent: 20 }),
      event("same", "task_status_changed", { newStatus: "todo", previousStatus: "todo" }),
    ]);
    expect(items.map((x) => [x.id, x.more.map((e) => e.id)])).toEqual([
      ["p2", ["p1"]],
      ["else", []],
      ["start", []],
    ]);
    expect(system.map((x) => x.id)).toEqual(["same", "beat"]);
  });

  it("can be made of one's own words, and taken out of a plan", () => {
    expect(asOne("修复登录。然后加测试", ["a"])).toMatchObject({ title: "修复登录。", description: "修复登录。然后加测试", assigneeAgentIds: ["a"] });
    const item = (title: string, dependsOn: number[] = []) => ({ ...asOne(title, []), dependsOn });
    expect(withoutItem([item("a"), item("b", [0]), item("c", [0, 1])], 0).map((x) => x.dependsOn)).toEqual([[], [0]]);
  });

  it("show a plan that comes and goes as one", () => {
    const event = (id: string, eventType: string, payload: object) =>
      ({ id, at: id, message: null, event: { id, eventType, agentId: "a", taskId: "t", payload } }) as unknown as Parameters<typeof newestFirst>[0][number];
    const out = { reason: "Quota exhausted: a", waitsFor: "quota" };
    const back = { note: "The plan of a is there again", by: "itself" };
    const { items: shown } = newestFirst([
      event("1", "task_blocked", { reason: "Awaiting an answer: x", waitsFor: "answer" }),
      event("2", "task_unblocked", { note: "Answered: y", by: "itself" }),
      event("3", "task_blocked", out),
      event("4", "task_unblocked", back),
      event("5", "task_blocked", out),
    ]);
    expect(shown.map((x) => [x.id, x.more.map((e) => e.id)])).toEqual([
      ["5", ["4", "3"]],
      ["2", ["1"]],
    ]);
  });

  it("are read in the Markdown agents write", () => {
    expect(blocksOf("## Why\ntext\nmore\n\n1. one\n   goes on\n2. two\n\n| a | b |\n|---|---|\n| 1 | 2 |\n```sh\n# not a heading\n```\n- [x] done")).toEqual([
      { type: "heading", text: "Why", level: 2 },
      { type: "text", text: "text\nmore" },
      {
        type: "list",
        items: [
          { text: "one\ngoes on", depth: 0, mark: "1." },
          { text: "two", depth: 0, mark: "2." },
        ],
      },
      {
        type: "table",
        rows: [
          ["a", "b"],
          ["1", "2"],
        ],
      },
      { type: "code", text: "# not a heading", lang: "sh" },
      { type: "list", items: [{ text: "done", depth: 0, mark: "✓" }] },
    ]);
    expect(blocksOf("a < b | c")).toEqual([{ type: "text", text: "a < b | c" }]);
  });

  it("wait for the one who can see to them, and for nobody else", () => {
    const asked = (askedAgentId: string | null, hung = false) => ({ question: { askedAgentId, hung } }) as AgentTaskInfo["openQuestion"];
    const mine = { ownerUserId: "me" };
    expect(stageOf(task("a", "in_progress", { ...mine, openQuestion: asked(null) }), "me")).toBe("attention");
    expect(stageOf(task("a", "in_progress", { ...mine, openQuestion: asked("lead") }), "me")).toBe("active");
    expect(stageOf(task("a", "in_progress", { ...mine, openQuestion: asked("lead", true) }), "me")).toBe("attention");
    // Goes on by itself.
    expect(stageOf(task("a", "blocked", { ...mine, waitsFor: "quota" }), "me")).toBe("active");
    expect(stageOf(task("a", "blocked", { ownerUserId: "lea" }), "me")).toBe("active");
    expect(stageOf(task("a", "todo", { ownerUserId: "lea", invited: [{ agentId: "x", name: "x", ownerUserId: "me", ownerName: "Me" }] }), "me")).toBe(
      "attention",
    );
    const space = { canEdit: true, isOwner: false, userId: "me" };
    expect(mayChange(space, { ownerUserId: "lea" })).toBe(false);
    expect(mayChange({ ...space, isOwner: true }, { ownerUserId: "lea" })).toBe(true);
    expect(mayChange(space, mine)).toBe(true);
  });

  it("say why they are blocked in the reader's language", () => {
    setLocaleResolver(() => "zh");
    expect(blockedText('Agent "codex" heartbeat timed out (> 120s)')).toBe("Agent 失去连接");
    expect(blockedText("Maximum attempts (3) reached after review rejection")).toBe("已打回 3 次，达到上限");
    expect(blockedText("Awaiting human approval: npm i")).toBe("需要你批准：npm i");
    expect(blockedText("Quota exhausted: codex-mbp")).toBe("codex-mbp 额度用尽");
    expect(blockedText('Agent "codex" was removed from the space')).toBe("codex 已移出空间");
    expect(blockedText("等待设计稿")).toBe("等待设计稿");
  });

  it("list their criteria without the marks", () => {
    expect(criteriaOf("- [ ] one\n\n2. two\n* three\n3.5 seconds at most")).toEqual(["one", "two", "three", "3.5 seconds at most"]);
  });
});

it("finds the agents named in a message, the longest name first", () => {
  const agents = [
    { id: "1", name: "codex" },
    { id: "2", name: "codex-2" },
    { id: "3", name: "claude" },
  ];
  expect(mentionedAgents("请@claude看一下 @codex-2 的改动", agents)).toEqual(["3", "2"]);
  expect(mentionedAgents("codex, no one is named", agents)).toEqual([]);
});

it("says how the plan of an agent stands, and names tools it doesn't know", () => {
  setLocaleResolver(() => "zh");
  const at = (min: number) => new Date(Date.now() + min * 60_000).toISOString();
  const quota = (part: Partial<AgentQuota>) => ({ state: "exhausted", reason: "", since: at(-5), resetsAt: null, ...part }) as AgentQuota;
  const soon = at(1);
  expect(quotaText(quota({ resetsAt: soon }))).toBe(`额度用尽 ${clock(soon)} 恢复`);
  expect(quotaText(quota({ inferred: true }))).toBe("可能额度用尽");
  expect(quotaText(quota({ resetsAt: at(-1) }), true)).toContain("说一声");
  expect(quotaText(null)).toBe("");
  expect(quotaText(quota({ state: "low", resetsAt: soon }))).toBe(`额度将尽 ${clock(soon)} 恢复`);
  expect(quotaText(quota({ state: "unknown" }))).toBe("探测未确认（照常运行）");
  const agent = (part: Partial<AgentInfo>) => ({ status: "offline", scope: "global", paused: false, quota: quota({}), ...part }) as AgentInfo;
  // Its runner is gone: that comes first. A conversation is silent because of it.
  expect(agentState(agent({}))).toBe("离线");
  expect(agentState(agent({ scope: "conversation" }))).toBe("额度用尽");
  expect([kindName("claude-desktop"), kindName("roo-code")]).toEqual(["Claude 桌面版", "Roo Code"]);
  setLocaleResolver(() => "en");
});

it("shows an agent of several spaces once", () => {
  const space = (...agents: [string, string][]) => ({ agents: agents.map(([id, identityId]) => ({ id, identityId })) }) as Pick<AgentSpace, "agents">;
  const found = agentsOf([space(["a1", "a"], ["b1", "b"]), space(["a2", "a"])]);
  expect(found.map((a) => [a.id, a.members.map((m) => m.id)])).toEqual([
    ["a", ["a1", "a2"]],
    ["b", ["b1"]],
  ]);
  expect(common(["x", "x"])).toBe("x");
  expect(common(["x", "y"])).toBeUndefined();
});

it("keeps explicit page checks when a parent is checked or cleared", () => {
  const pages = [
    { id: "root", parentId: null },
    { id: "child", parentId: "root" },
    { id: "leaf", parentId: "child" },
    { id: "other", parentId: null },
  ];
  const chosen = togglePageId(["child", "other"], "root");
  expect(chosen).toEqual(["child", "other", "root"]);
  expect([...inheritedPageIds(pages, chosen)].sort()).toEqual(["child", "leaf"]);
  expect(togglePageId(chosen, "root")).toEqual(["child", "other"]);
  expect([...inheritedPageIds(pages, ["child"])]).toEqual(["leaf"]);
});

it("adds and removes repositories as peers", () => {
  const added = addProjectRepository(["owner/app"], "https://github.com/owner/paper.git");
  expect(added.ok).toBe(true);
  expect(added.list).toEqual(["owner/app", "https://github.com/owner/paper.git"]);
  expect(addProjectRepository(added.list, "owner/paper").ok).toBe(false);
  expect(removeProjectRepository(added.list, 0)).toEqual(["https://github.com/owner/paper.git"]);
  expect(removeProjectRepository(["owner/app"], 0)).toEqual([]);
});

it("finds pages in the tree with the ones above them", () => {
  const node = (id: string, title: string, children: unknown[] = []) => ({ page: { id, title }, children });
  const tree = [node("1", "Site", [node("2", "API"), node("3", "Colours")]), node("4", "Other")] as unknown as Parameters<typeof matching>[0];
  const found = matching(tree, "api");
  expect(found).toHaveLength(1);
  expect(found[0]!.children).toHaveLength(1);
});

it("collapses consecutive same-reason block and agent quota events into a single timeline row", () => {
  const mk = (id: string, at: string, eventType: "task_blocked" | "quota_exhausted" | "quota_recovered", payload: Record<string, unknown>) => ({
    id,
    at,
    message: null,
    event: {
      id,
      spaceId: "s",
      agentId: "a1",
      agentName: "claude-macmini",
      actorUserId: null,
      actorUserName: null,
      taskId: eventType === "task_blocked" ? "t1" : null,
      taskTitle: eventType === "task_blocked" ? "Fix" : null,
      eventType,
      payload,
      createdAt: at,
    },
  });
  const { items: collapsedBlocks } = newestFirst([
    mk("1", "2026-12-29T08:41:00Z", "task_blocked", { reason: "Signed out: claude-macmini" }),
    mk("2", "2026-12-29T08:42:00Z", "task_blocked", { reason: "Signed out: claude-macmini (2x — auto-resume paused)" }),
  ]);
  expect(collapsedBlocks).toHaveLength(1);
  expect(collapsedBlocks[0]!.more).toHaveLength(1);

  const { items: shown, system } = newestFirst([
    mk("q1", "2026-12-29T08:41:00Z", "quota_exhausted", { state: "signed_out" }),
    mk("q2", "2026-12-29T08:42:00Z", "quota_recovered", { afterMs: 60000 }),
    mk("q3", "2026-12-29T08:42:01Z", "quota_exhausted", { state: "signed_out" }),
  ]);
  // An agent's own plan keeps things running: folded away with the rest of that.
  expect(shown).toHaveLength(0);
  expect(system).toHaveLength(3);
});

it("sorts plan windows short-before-long with Gemini pool before Claude+GPT", () => {
  const orderedAgy = sortPlanWindows(
    [
      { name: "Claude + GPT", minutes: 10_080, usedPercent: 20, resetsAt: null },
      { name: "Gemini", minutes: 10_080, usedPercent: 10, resetsAt: null },
      { name: "Claude + GPT", minutes: 300, usedPercent: 40, resetsAt: null },
      { name: "Gemini", minutes: 300, usedPercent: 5, resetsAt: null },
    ],
    "antigravity",
  );
  expect(orderedAgy.map((w) => `${w.name}:${w.minutes}`)).toEqual(["Gemini:300", "Gemini:10080", "Claude + GPT:300", "Claude + GPT:10080"]);

  const orderedClaude = sortPlanWindows(
    [
      { name: "opus", minutes: 10_080, usedPercent: 50, resetsAt: null },
      { name: "", minutes: 10_080, usedPercent: 30, resetsAt: null },
      { name: "", minutes: 300, usedPercent: 70, resetsAt: null },
    ],
    "claude-code",
  );
  expect(orderedClaude.map((w) => `${w.name || "all"}:${w.minutes}`)).toEqual(["all:300", "all:10080", "opus:10080"]);
});

it("keeps persistent project members until removed, rolls up subtask progress, formats tool duration, and groups feed by task", () => {
  const member = (id: string, status: AgentInfo["status"] = "offline") => ({
    id,
    agent: { id, identityId: id, name: id, spaceId: "s", scope: "global", status, projectId: null, runningTaskIds: [] } as unknown as AgentInfo,
    members: [{ id, identityId: id, name: id, spaceId: "s", scope: "global", status, projectId: null, runningTaskIds: [] } as unknown as AgentInfo],
  });
  const proj = { id: "p1", spaceId: "s", assigneeAgentIds: [], memberAgentIds: ["a1", "a2"], removedAgentIds: ["a2"] };
  expect(inProject(proj, [member("a1", "offline"), member("a2", "online")], []).map((x) => x.id)).toEqual(["a1"]);

  // Step-weighted rollup across subtasks (cancelled excluded)
  expect(
    rollupProgress(
      { status: "in_progress", steps: [], progressPercent: null },
      [
        { status: "done", steps: [{ title: "1", done: true }, { title: "2", done: true }], progressPercent: 100 },
        { status: "in_progress", steps: [{ title: "3", done: true }, { title: "4", done: false }], progressPercent: 50 },
        { status: "cancelled", steps: [{ title: "x", done: false }], progressPercent: 0 },
      ],
    ),
  ).toEqual({ percent: 75, mode: "steps", doneSteps: 3, totalSteps: 4, subtaskCount: 2 });

  expect(formatToolDuration(54)).toBe("54ms");
  expect(formatToolDuration(1460)).toBe("1.5s");
  expect(formatToolDuration(undefined)).toBe("");

  const groups = groupFeedByTask([
    { at: "2026-12-29T10:05:00Z", message: null, event: { taskId: "t1", taskTitle: "Task 1" } as unknown as AgentInfo & never },
    { at: "2026-12-29T10:03:00Z", message: null, event: { taskId: "t2", taskTitle: "Task 2" } as unknown as AgentInfo & never },
    { at: "2026-12-29T10:01:00Z", message: null, event: { taskId: "t1", taskTitle: "Task 1" } as unknown as AgentInfo & never },
    { at: "2026-12-29T10:00:00Z", message: null, event: { taskId: null, taskTitle: null } as unknown as AgentInfo & never },
  ]);
  expect(groups.map((g) => [g.key, g.items.length])).toEqual([
    ["t1", 2],
    ["t2", 1],
    ["__general__", 1],
  ]);
});

it("redacts OAuth URLs, cookies, bearer tokens, and private keys before reporting", () => {
  const raw = [
    "Visit https://accounts.google.com/o/oauth2/auth?access_type=offline&code_challenge=secret123&state=abc",
    "Authorization: Bearer nta_abcdef123456",
    "Cookie: session=mysecretcookie; theme=dark",
  ].join("\n");
  const { text, truncated } = sanitizeAgentText(raw, 400);
  expect(truncated).toBe(false);
  expect(text).toContain("https://accounts.google.com/o/oauth2/auth?[REDACTED]");
  expect(text).toContain("Bearer [REDACTED]");
  expect(text).toContain("Cookie: [REDACTED]");
  expect(text).not.toContain("secret123");
  expect(text).not.toContain("nta_abcdef123456");
  expect(text).not.toContain("mysecretcookie");
});

describe("what runs where nothing is chosen", () => {
  const tuning = { model: true, models: [{ id: "claude-opus-5-6" }, { id: "claude-haiku-5-5" }], efforts: ["low", "medium", "high"], defaults: { model: "claude-opus-5-6" } };
  it("sets a concrete agent default and labels inherited selections with it", () => {
    const picker = (model: string, setsDefault: boolean, usual?: string) =>
      renderToStaticMarkup(createElement(ModelPicker, { agent: { model, effort: "", tuning }, setsDefault, usual, disabled: false, onChange: () => {} }));
    expect(picker("", true)).toContain("Default model: Choose a model");
    expect(picker("claude-haiku-5-5", true)).toContain("Default model: Claude Haiku 5.5");
    expect(picker("", false, "claude-haiku-5-5")).toContain("Default (Claude Haiku 5.5)");
  });

  it("is said as the runner decides it, by the size of the task and the settings of the computer", () => {
    expect(defaultOf({ model: "", effort: "", tuning })).toEqual({ model: "claude-opus-5-6", effort: "medium" });
    expect(defaultOf({ model: "", effort: "", tuning }, { title: "Fix a typo" })).toEqual({ model: "claude-haiku-5-5", effort: "low" });
    expect(defaultOf({ model: "", effort: "", tuning }, { title: "T", priority: "urgent" })).toEqual({ model: "claude-opus-5-6", effort: "high" });
    // How hard it thinks said in the model's name, as Antigravity has it.
    const inName = { model: true, models: [{ id: "gemini-4-neon", efforts: ["low", "high"], effortInId: true }], efforts: ["low", "high"], defaults: { model: "gemini-4-neon-high" } };
    expect(defaultOf({ model: "", effort: "", tuning: inName })).toEqual({ model: "gemini-4-neon", effort: "high" });
    // Chosen, there is no default; not known, nothing is made up.
    expect(defaultOf({ model: "claude-haiku-5-5", effort: "high", tuning })).toEqual({ model: "", effort: "" });
    expect(defaultOf({ model: "", effort: "", tuning: null })).toEqual({ model: "", effort: "" });
  });

  it("uses the Agent setting as the chat default, and drops a model the current list does not offer", () => {
    expect(settingsDefaultModel({ model: "claude-haiku-5-5", effort: "", tuning })).toBe("claude-haiku-5-5");
    expect(settingsDefaultModel({ model: "", effort: "", tuning })).toBe("claude-opus-5-6");
    const gateway = { model: true, models: [{ id: "Qwen3.8-27B-8bit" }], efforts: [], defaults: { model: "gpt-6.3-astra" } };
    expect(settingsDefaultModel({ model: "gpt-6.3-astra", effort: "", tuning: gateway })).toBe("");
    expect(settingsDefaultModel({ model: "", effort: "", tuning: gateway })).toBe("");
  });
});

describe("the thinking effort of a model just chosen", () => {
  const tuning = { model: true, efforts: ["low", "high"], models: [{ id: "gemini-4-neon", efforts: ["low", "medium", "high"], effortInId: true }, { id: "claude-opus-5-6", efforts: ["low", "high"] }] };
  it("is never blank where its name says it", () => {
    const agent = { model: "", effort: "", tuning } as never;
    expect([effortWith(agent, "gemini-4-neon"), effortWith(agent, "gemini-4-neon", "high"), effortWith(agent, "gemini-4-neon", "max")]).toEqual(["medium", "high", "medium"]);
    // Left to its command line: the picker says so.
    expect(effortWith(agent, "claude-opus-5-6")).toBe("");
    // Switching effort on a model whose default id embeds an effort (e.g. gemini-4-neon-medium) must preserve the explicit effort.
    expect(chosenModel({ model: "gemini-4-neon-medium", effort: "high", tuning })).toEqual({ model: "gemini-4-neon", effort: "high" });
    expect(chosenModel({ model: "gemini-4-neon-medium", effort: "", tuning })).toEqual({ model: "gemini-4-neon", effort: "medium" });
  });
});

describe("a task that is paused or handed on", () => {
  const task = { claimedAt: "2026-12-29T10:00:00Z", resultSummary: null };
  it("waits for a person when paused, and is with the next agent when handed on", () => {
    expect(stageOf({ status: "paused" })).toBe("attention");
    expect(stageOf({ status: "handoff_pending" })).toBe("active");
    expect(stepStates({ ...task, status: "paused" })).toEqual(["past", "past", "current", "next", "next"]);
    expect(holdersOf({ assigneeAgentId: "a", assigneeAgentIds: ["a"], pendingHandoffToAgentId: "b" })).toEqual(["b"]);
  });
});

describe("the account and usage panel", () => {
  it("counts an offline agent as offline, conversations too", () => {
    expect(healthOf({ status: "offline", scope: "conversation", quota: null } as AgentInfo)).toBe("offline");
    expect(healthOf({ status: "online", scope: "conversation", quota: null } as AgentInfo)).toBe("ok");
  });
});

it("folds what agents say to each other into one item a thread", () => {
  const said = (id: string, seq: number, more = {}) =>
    ({ id, seq, threadId: "a", fromType: "agent", kind: "message", answeredAt: null, createdAt: `2026-12-30T10:0${seq}:00Z`, ...more }) as AgentMessageInfo;
  const [first, open, person, last, alone] = [said("1", 1), said("2", 2, { kind: "question" }), said("3", 3, { fromType: "human" }), said("4", 4), said("5", 5, { threadId: "b" })];
  const talk = { threadId: "a", count: 4, agentIds: ["x", "y"], last };
  const items = foldTalks([first, open, person, last, alone], [talk]);
  // An open question can still be answered, and people's words stay.
  expect(items.map((x) => [x.id, x.talk?.count])).toEqual([["2", undefined], ["3", undefined], ["4", 4], ["5", undefined]]);
});

it("keeps activity visible when a thread lacks its last message or an event lacks its payload", () => {
  expect(foldTalks([], [{ threadId: "old" } as never])).toEqual([]);
  const valid = { id: "ok", at: "2", event: { eventType: "task_created", payload: {} }, message: null };
  expect(newestFirst([valid, { ...valid, id: "old", event: { eventType: "task_blocked" } }] as never).items.map(x => x.id)).toEqual(["ok"]);
});

const eventOf = (eventType: string) =>
  ({ id: eventType, spaceId: "s", agentId: null, agentName: null, actorUserId: "u", actorUserName: "carlos", taskId: null, taskTitle: null, eventType, payload: { label: "zxt" }, createdAt: "2026-12-30T08:05:29.055Z" }) as never;

it("has words for every kind of event, and leaves out one it doesn't know", () => {
  for (const type of AGENT_EVENT_TYPES) expect(() => sentence(eventOf(type)), type).not.toThrow();
  expect(sentence(eventOf("of_a_newer_server"))).toBeNull();
});

it("shows the activity of all projects, with what belongs to none, over the full width", () => {
  const qc = new QueryClient();
  const key = (what: string) => ["agents", "s", what, ...(what === "talks" ? [] : [null]), null, false];
  qc.setQueryData(key("thread"), { messages: [] });
  qc.setQueryData(key("talks"), { threads: [] });
  qc.setQueryData(key("events"), { events: [eventOf("runner_account_deleted")] });
  const space = { spaceId: "s", agents: [], others: [], allAgents: [], tasks: [], projects: [], showOthers: false, canComment: false } as unknown as AgentSpace;
  const html = renderToStaticMarkup(
    createElement(QueryClientProvider, { client: qc }, createElement(AgentSpaceProvider, { value: space, children: createElement(Timeline, { taskId: null }) })),
  );
  expect(html).toContain("removed the CLI account zxt");
  expect(html).not.toContain("max-w-3xl");
});

it("offers to delete an agent joined through MCP, at the end of its row, to its owner only", () => {
  const shown = { id: "a", identityId: "i", name: "Lulu", kind: "muse", scope: "conversation", status: "offline", quota: null, plan: null } as unknown as AgentInfo;
  const row = { key: "i", name: "Lulu", kind: "muse", shown, entry: null, account: null, tokens: 0, health: "offline" as const };
  const none = () => {};
  const html = (onRemove: (() => void) | null) =>
    renderToStaticMarkup(createElement(AgentRow, { row, open: false, onToggle: none, onOpenAgent: none, busy: false, onStartStop: none, onDelete: none, onRemove }));
  expect(html(none)).toContain('aria-label="Delete agent"');
  expect(html(null)).not.toContain("Delete agent");
});

describe("mobile project navigation rail", () => {
  it("enters the clicked project's board and keeps the mobile rail open", () => {
    expect(nextProjectRailClick({ here: false, inside: false, onBoard: true })).toEqual({
      navigate: true,
      closeRail: false,
    });
    expect(nextProjectRailClick({ here: true, inside: false, onBoard: false })).toEqual({
      navigate: true,
      closeRail: false,
    });
    expect(nextProjectRailClick({ here: true, inside: true, onBoard: true })).toEqual({
      navigate: true,
      closeRail: false,
    });
    expect(nextProjectRailClick({ here: true, inside: false, onBoard: true })).toEqual({
      navigate: false,
      closeRail: false,
    });
  });

  it("keeps the rail open only when closeRail is false, and closes it for other navigation actions", () => {
    expect(nextRailOpen(true, false)).toBe(true);
    expect(nextRailOpen(false, false)).toBe(false);
    expect(nextRailOpen(true)).toBe(false);
    expect(nextRailOpen(true, true)).toBe(false);
    expect(nextRailOpen(false, true)).toBe(false);

    // End-to-end state sequence: open rail -> click project (stays open & expands) -> click chat/task (closes rail, keeps expanded state)
    let railOpen = true;
    const opened: Record<string, boolean> = {};
    const projectClick = nextProjectRailClick({ here: false, inside: false, onBoard: false });
    opened["proj-a"] = true;
    railOpen = nextRailOpen(railOpen, projectClick.closeRail);
    expect(projectClick.navigate).toBe(true);
    expect(opened["proj-a"]).toBe(true);
    expect(railOpen).toBe(true);

    // Selecting a concrete conversation or task collapses the sheet while keeping project expansion
    railOpen = nextRailOpen(railOpen);
    expect(railOpen).toBe(false);
    expect(opened["proj-a"]).toBe(true);
  });

  it("renders the mobile rail sheet with backdrop, close button, and scrollable body", () => {
    const html = renderToStaticMarkup(
      createElement(RailSheet, {
        onClose: () => {},
        children: createElement("div", { "data-rail-scroll": "" }, "Project list"),
      }),
    );
    expect(html).toContain("data-rail-backdrop");
    expect(html).toContain("data-rail-sheet");
    expect(html).toContain("data-rail-close");
    expect(html).toContain("data-rail-scroll");
    expect(html).toContain("Project list");
  });
});

it("compacts token totals without rounding thousands into 1000K", () => {
  expect([0, 999, 1000, 12500, 999999, 1200000, 10000000].map(usageText)).toEqual([
    "0 tokens", "999 tokens", "1K tokens", "12.5K tokens", "1M tokens", "1.2M tokens", "10M tokens",
  ]);
});

it("renders task ToolLog with prose thinking, folded consecutive tools, and fixed-height container", () => {
  const qc = new QueryClient();
  const at = "2026-12-31T01:00:00.000Z";
  const tools = [
    { id: "plan", at, name: "Plan", what: "", status: "running" as const, steps: [{ title: "Step 1", status: "running" as const }] },
    { id: "th-1", at, name: "Thinking", what: "Inspecting layout", output: "Inspecting layout details", status: "success" as const },
    { id: "t-1", at, name: "read_file", what: "parts.tsx", status: "success" as const },
    { id: "t-2", at, name: "edit_file", what: "parts.tsx", status: "success" as const },
    { id: "th-2", at, name: "Thinking", what: "Verifying tests", output: "Verifying tests", status: "success" as const },
    { id: "t-3", at, name: "run_command", what: "pnpm test", status: "running" as const },
  ];
  qc.setQueryData(["agents", "s", "task-tools", "task-1"], { tools });
  const space = { spaceId: "s", agents: [], others: [], allAgents: [], tasks: [], projects: [], showOthers: false, canComment: false } as unknown as AgentSpace;
  const activeTask = task("task-1", "in_progress", { activity: { at, toolCalls: 3, filesChanged: 1, tools } });
  const html = renderToStaticMarkup(
    createElement(QueryClientProvider, { client: qc }, createElement(AgentSpaceProvider, { value: space, children: createElement(ToolLog, { task: activeTask }) })),
  );
  expect(html).toContain("h-64");
  expect(html).toContain("data-task-thinking-prose");
  expect(html).toContain(t("agents.tools.process"));
  expect(html).toContain(t("agents.tools.title") + " 3");
  expect(html).toContain("data-task-thinking-outside");
  expect(html).toContain("Verifying tests");
  expect(html).toContain("Inspecting layout details");
  expect(html).not.toContain("data-task-progress");
  expect(html).not.toContain("data-latest-interactions");
  expect(html).toContain('data-tool-row="run_command"');
  expect(html).toContain("h-7");
  expect(html).not.toContain('data-tool-row="Plan"');
  expect(html.indexOf("Inspecting layout details")).toBeLessThan(html.indexOf("Verifying tests"));
  expect(html.indexOf("Verifying tests")).toBeLessThan(html.indexOf('data-tool-row="run_command"'));
  const outside = html.split('data-tool-row="run_command"')[0] ?? "";
  expect(outside).toContain("Verifying tests");
  const collapsedLive = renderToStaticMarkup(
    createElement(QueryClientProvider, { client: qc }, createElement(AgentSpaceProvider, { value: space, children: createElement(ToolLog, { task: activeTask, defaultOpen: false }) })),
  );
  expect(collapsedLive).toContain("data-task-progress");
  expect(collapsedLive).toContain("Verifying tests");
  expect(collapsedLive).not.toContain("Inspecting layout details");
  expect(collapsedLive).not.toContain("data-tool-log-container");

  const doneTask = task("task-1", "done", { activity: { at, toolCalls: 3, filesChanged: 1, tools } });
  const folded = renderToStaticMarkup(
    createElement(QueryClientProvider, { client: qc }, createElement(AgentSpaceProvider, { value: space, children: createElement(ToolLog, { task: doneTask }) })),
  );
  expect(folded).not.toContain("data-tool-log-container");
  expect(folded).not.toContain("Inspecting layout details");
  expect(folded).toContain('data-tool-row="run_command"');
  expect(folded).not.toContain("data-tool-group");
  const opened = renderToStaticMarkup(
    createElement(QueryClientProvider, { client: qc }, createElement(AgentSpaceProvider, { value: space, children: createElement(ToolLog, { task: doneTask, defaultOpen: true }) })),
  );
  expect(opened).toContain("Inspecting layout details");
  expect(opened).toContain("data-tool-group");
  expect(opened).toContain("read_file, edit_file");
  expect(opened.indexOf("Inspecting layout details")).toBeLessThan(opened.indexOf("data-tool-group"));
  expect(opened.indexOf("data-tool-group")).toBeLessThan(opened.indexOf("Verifying tests"));

  const stepped = task("task-1", "in_progress", {
    steps: [{ title: "Inspect", done: true }, { title: "Verify", done: false }],
    activity: { at, toolCalls: 3, filesChanged: 1, tools },
  });
  const steppedHtml = renderToStaticMarkup(
    createElement(QueryClientProvider, { client: qc }, createElement(AgentSpaceProvider, { value: space, children: createElement(ToolLog, { task: stepped, currentIdx: 1, defaultOpen: false }) })),
  );
  expect(steppedHtml).toContain("data-task-progress");
  expect(steppedHtml).toContain("Verifying tests");
  expect(steppedHtml).not.toContain("data-latest-interactions");
  expect(steppedHtml).not.toContain("Inspecting layout details");
  expect(steppedHtml).toContain("data-step-list");
  expect(steppedHtml).not.toContain("data-step-interactions-toggle");
  expect(steppedHtml).not.toContain("data-step-interactions=");

  const grokTools = [
    ...tools,
    { id: "grok-think-s1-0", at, name: "Thinking", what: "Private", output: "A long private Grok reasoning dump.", status: "success" as const },
    { id: "think-rs_1", at, name: "Thinking", what: "Private", output: "A long private Codex reasoning stream that should stay hidden.", status: "success" as const },
  ];
  qc.setQueryData(["agents", "s", "task-tools", "task-1"], { tools: grokTools });
  const grokHtml = renderToStaticMarkup(
    createElement(QueryClientProvider, { client: qc }, createElement(AgentSpaceProvider, { value: space, children: createElement(ToolLog, { task: activeTask }) })),
  );
  expect(grokHtml).toContain("Verifying tests");
  expect(grokHtml).not.toContain("long private Grok reasoning dump");
  expect(grokHtml).not.toContain("long private Codex reasoning stream");
});

describe("Runner -> CLI -> Account -> Quota grouping & ConnectAgents simplification", () => {
  it("groups multi-runner, multi-account setups without cross-talk, duplication, or omission, and preserves legacy unattached accounts", () => {
    const now = new Date("2026-12-31T12:00:00Z");
    const runners = [
      { id: "r1", ownerUserId: "u1", machine: "mac-a", name: "Mac A", platform: "darwin", arch: "arm64", runnerVersion: "v1", status: "online" as const, cliTools: [], lastSeenAt: now.toISOString(), createdAt: now.toISOString(), updatedAt: now.toISOString() },
      { id: "r2", ownerUserId: "u1", machine: "mac-b", name: "Mac B", platform: "linux", arch: "x64", runnerVersion: "v1", status: "online" as const, cliTools: [], lastSeenAt: now.toISOString(), createdAt: now.toISOString(), updatedAt: now.toISOString() },
    ];
    const mkAgent = (id: string, name: string, kind: AgentInfo["kind"], extra: Partial<AgentInfo> = {}): AgentInSpaces => {
      const a = {
        id: `ag-${id}`,
        identityId: id,
        spaceId: "s1",
        ownerUserId: "u1",
        ownerName: "Carlos",
        name,
        kind,
        scope: "global" as const,
        status: "online" as const,
        listening: true,
        paused: false,
        pausedReason: null,
        quota: null,
        plan: null,
        planCheckedAt: null,
        budget: { tokensUsedToday: 1000, costCentsUsedToday: 0, usageResetDay: "2026-12-31" },
        ...extra,
      } as unknown as AgentInfo;
      return { id, agent: a, members: [a], spaces: ["s1"] } as unknown as AgentInSpaces;
    };

    const future = new Date(now.getTime() + 3600_000).toISOString();
    const team: AgentInSpaces[] = [
      mkAgent("id-1", "codex-a1", "codex", {
        runnerId: "r1",
        plan: { at: now.toISOString(), windows: [{ name: "", minutes: 300, usedPercent: 85, resetsAt: future }] },
        dispatchQuotaThreshold: { enabled: true, minRemainingPercent: 20 },
      }),
      mkAgent("id-2", "codex-a2", "codex", { runnerId: "r1" }),
      mkAgent("id-3", "codex-b1", "codex", { runnerId: "r2" }),
      mkAgent("id-legacy", "claude-legacy", "claude-code", { machine: "old-laptop" }),
    ];
    const accounts = [
      { id: "ra-1", accountId: "codex-1", ownerUserId: "u1", label: "codex-a1", kind: "codex", environment: "isolated" as const, machine: "mac-a", runnerId: "r1", agentId: "ag-id-1", identityId: "id-1", enabled: true, state: "online" as const, desiredAction: null, maskedHandle: null, fingerprint: null, quota: null, plan: null, lastHeartbeatAt: null, deletedAt: null, createdAt: now.toISOString(), updatedAt: now.toISOString() },
      { id: "ra-2", accountId: "codex-2", ownerUserId: "u1", label: "codex-a2", kind: "codex", environment: "isolated" as const, machine: "mac-a", runnerId: "r1", agentId: "ag-id-2", identityId: "id-2", enabled: true, state: "online" as const, desiredAction: null, maskedHandle: null, fingerprint: null, quota: null, plan: null, lastHeartbeatAt: null, deletedAt: null, createdAt: now.toISOString(), updatedAt: now.toISOString() },
      { id: "ra-3", accountId: "codex-3", ownerUserId: "u1", label: "codex-b1", kind: "codex", environment: "isolated" as const, machine: "mac-b", runnerId: "r2", agentId: "ag-id-3", identityId: "id-3", enabled: true, state: "online" as const, desiredAction: null, maskedHandle: null, fingerprint: null, quota: null, plan: null, lastHeartbeatAt: null, deletedAt: null, createdAt: now.toISOString(), updatedAt: now.toISOString() },
    ];

    const grouped = groupAccountsByRunnerAndCli(runners, team, accounts, now);
    // All 4 accounts accounted for with zero duplicates and zero omissions
    expect(grouped.allRows).toHaveLength(4);
    // Runner 1 has one merged codex group with its 2 accounts only
    const r1Codex = grouped.byRunner.get("r1")?.get("codex") ?? [];
    expect(r1Codex.map((r) => r.name)).toEqual(["codex-a1", "codex-a2"]);
    // codex-a1 (15% left <= 20% threshold) is flagged thresholdReached; codex-a2 (unknown plan) is NOT falsely flagged
    expect(r1Codex.find((r) => r.name === "codex-a1")?.thresholdReached).toBe(true);
    expect(r1Codex.find((r) => r.name === "codex-a2")?.thresholdReached).toBe(false);
    // Runner 2 has only its own codex account (no cross-talk from r1)
    expect((grouped.byRunner.get("r2")?.get("codex") ?? []).map((r) => r.name)).toEqual(["codex-b1"]);
    // A live agent whose fingerprint has not arrived yet stays visible.
    expect(grouped.unattached.map((r) => r.name)).toEqual(["claude-legacy"]);
    expect(grouped.removed).toEqual([]);
  });

  it("orders picker agents by saved vendor order, then remaining quota", () => {
    const future = new Date(Date.now() + 3_600_000).toISOString();
    const agents = [
      { kind: "grok-build" as const, name: "grok-low", plan: { at: future, windows: [{ name: "", minutes: null, usedPercent: 80, resetsAt: future }] } },
      { kind: "claude-code" as const, name: "claude-low", plan: { at: future, windows: [{ name: "", minutes: 300, usedPercent: 70, resetsAt: future }] } },
      { kind: "claude-code" as const, name: "claude-high", plan: { at: future, windows: [{ name: "", minutes: 300, usedPercent: 10, resetsAt: future }] } },
    ];
    expect(sortAgentsForPicker(agents, ["claude-code", "grok-build"]).map((a) => a.name)).toEqual(["claude-high", "claude-low", "grok-low"]);
    expect(moveCliKind(["codex", "claude-code", "grok-build"], "grok-build", "up")).toEqual(["codex", "grok-build", "claude-code"]);
    expect(placeCliKind(["codex", "claude-code", "grok-build"], "grok-build", "codex")).toEqual(["grok-build", "codex", "claude-code"]);
    expect(placeCliKind(["codex", "claude-code", "grok-build"], "codex", "grok-build")).toEqual(["claude-code", "grok-build", "codex"]);
    expect(reorderDisplayedCliKinds(["codex", "claude-code", "grok-build", "gemini-cli"], ["claude-code", "grok-build"], "grok-build", "claude-code")).toEqual([
      "grok-build",
      "claude-code",
      "codex",
      "gemini-cli",
    ]);
    expect(shiftDisplayedCliKind(["codex", "claude-code", "grok-build"], ["claude-code", "grok-build"], "grok-build", "up")).toEqual(["grok-build", "claude-code", "codex"]);
    expect(hasSavedCliOrder({ getItem: () => null })).toBe(false);
    expect(hasSavedCliOrder({ getItem: () => JSON.stringify(["grok-build"]) })).toBe(true);
    expect(readCliOrder({ getItem: () => JSON.stringify(["grok-build", "codex"]) }).slice(0, 2)).toEqual(["grok-build", "codex"]);
  });

  it("keeps an offline global agent that never had a CLI account", () => {
    const now = new Date("2026-12-31T12:00:00Z");
    const agent = {
      id: "ag-old",
      identityId: "id-old",
      spaceId: "s1",
      ownerUserId: "u1",
      name: "old-no-account",
      kind: "claude-code" as const,
      scope: "global" as const,
      status: "offline" as const,
      paused: false,
      quota: null,
      plan: null,
      budget: { tokensUsedToday: 0, costCentsUsedToday: 0, usageResetDay: "2026-12-31" },
    } as unknown as AgentInfo;
    const grouped = groupAccountsByRunnerAndCli([], [{ id: "id-old", agent, members: [agent], spaces: ["s1"] } as unknown as AgentInSpaces], [], now);
    expect(grouped.allRows.map((row) => row.name)).toEqual(["old-no-account"]);
    expect(grouped.unattached.map((row) => row.name)).toEqual(["old-no-account"]);
    expect(grouped.removed).toEqual([]);
  });

  it("keeps archived global CLIs findable even without an account record", () => {
    const now = new Date("2026-12-31T12:00:00Z");
    const agent = {
      id: "ag-archived",
      identityId: "id-archived",
      spaceId: "s1",
      ownerUserId: "u1",
      name: "archived-cli",
      kind: "claude-code" as const,
      scope: "global" as const,
      status: "offline" as const,
      archived: true,
      paused: true,
      quota: null,
      plan: null,
      budget: { tokensUsedToday: 0, costCentsUsedToday: 0, usageResetDay: "2026-12-31" },
    } as unknown as AgentInfo;
    const grouped = groupAccountsByRunnerAndCli([], [{ id: "id-archived", agent, members: [agent], spaces: ["s1"] } as unknown as AgentInSpaces], [], now);
    expect(grouped.allRows).toEqual([]);
    expect(grouped.unattached).toEqual([]);
    expect(grouped.removed.map((row) => row.name)).toEqual(["archived-cli"]);
  });

  it("keeps a revoked agent that never had a CLI account, and hides conversation agents", () => {
    const now = new Date("2026-12-31T12:00:00Z");
    const mkAgent = (id: string, name: string, extra: Partial<AgentInfo> = {}): AgentInSpaces => {
      const a = {
        id: `ag-${id}`,
        identityId: id,
        spaceId: "s1",
        ownerUserId: "u1",
        ownerName: "Carlos",
        name,
        kind: "claude-code",
        scope: "global" as const,
        status: "offline" as const,
        listening: false,
        paused: false,
        pausedReason: null,
        quota: null,
        plan: null,
        planCheckedAt: null,
        budget: { tokensUsedToday: 0, costCentsUsedToday: 0, usageResetDay: "2026-12-31" },
        ...extra,
      } as unknown as AgentInfo;
      return { id, agent: a, members: [a], spaces: ["s1"] } as unknown as AgentInSpaces;
    };
    const grouped = groupAccountsByRunnerAndCli(
      [],
      [
        mkAgent("id-gone", "old-no-account", { revokedAt: now.toISOString() }),
        mkAgent("id-chat", "chat-helper", { scope: "conversation", status: "offline" }),
        mkAgent("id-live-chat", "live-chat", { scope: "conversation", status: "online" }),
        mkAgent("id-review", "review-sub", { scope: "conversation", status: "offline", parentAgentId: "ag-id-chat" }),
      ],
      [],
      now,
    );
    expect(grouped.allRows.map((row) => row.name)).toEqual([]);
    expect(grouped.unattached).toEqual([]);
    expect(grouped.removed.map((row) => row.name)).toEqual(["old-no-account"]);
  });

  it("keeps one row when two runner accounts share the same CLI fingerprint", () => {
    const now = new Date("2026-12-31T12:00:00Z");
    const runners = [
      { id: "r1", ownerUserId: "u1", machine: "mac-a", name: "Mac A", platform: "darwin", arch: "arm64", runnerVersion: "v1", status: "online" as const, cliTools: [], lastSeenAt: now.toISOString(), createdAt: now.toISOString(), updatedAt: now.toISOString() },
    ];
    const agent = {
      id: "ag-1",
      identityId: "id-1",
      spaceId: "s1",
      ownerUserId: "u1",
      name: "ca***y@icloud.com",
      kind: "claude-code" as const,
      scope: "global" as const,
      status: "online" as const,
      paused: false,
      quota: null,
      plan: null,
      budget: { tokensUsedToday: 0, costCentsUsedToday: 0, usageResetDay: "2026-12-31" },
    } as unknown as AgentInfo;
    const team = [{ id: "id-1", agent, members: [agent], spaces: ["s1"] }] as unknown as AgentInSpaces[];
    const accounts = [
      { id: "ra-host", accountId: "host-claude-code", ownerUserId: "u1", label: "claude-macmini-carlos", kind: "claude-code" as const, environment: "host" as const, machine: "mac-a", runnerId: "r1", agentId: "ag-1", identityId: "id-1", enabled: true, state: "online" as const, desiredAction: null, maskedHandle: "claude-code · ca***y@icloud.com", fingerprint: "samefp", quota: null, plan: null, lastHeartbeatAt: now.toISOString(), deletedAt: null, createdAt: now.toISOString(), updatedAt: now.toISOString() },
      { id: "ra-iso", accountId: "claude-iso", ownerUserId: "u1", label: "ca***y@icloud.com", kind: "claude-code" as const, environment: "isolated" as const, machine: "mac-a", runnerId: "r1", agentId: "ag-1", identityId: "id-1", enabled: true, state: "online" as const, desiredAction: null, maskedHandle: "claude-code · ca***y@icloud.com", fingerprint: "samefp", quota: null, plan: null, lastHeartbeatAt: now.toISOString(), deletedAt: null, createdAt: now.toISOString(), updatedAt: now.toISOString() },
    ];
    const grouped = groupAccountsByRunnerAndCli(runners, team, accounts, now);
    expect(grouped.allRows).toHaveLength(1);
    expect(grouped.byRunner.get("r1")?.get("claude-code")).toHaveLength(1);
  });

  it.each(["runner_update", "runner_restart"])("keeps login and workdir usable during %s and expires cached maintenance", (type) => {
    const render = (age: number) => renderToStaticMarkup(createElement(QueryClientProvider, { client: new QueryClient() },
      createElement(RunnerControlSection, {
        byRunner: new Map(),
        runnersQuery: { data: {
          servedRunnerVersion: "same",
          runners: [{ id: "r", name: "Mac", runnerVersion: "same", status: "online", cliTools: [{ kind: "codex", installed: true }] }],
          commands: [{ id: "c", runnerId: "r", type, status: "running", createdAt: new Date(Date.now() - age).toISOString() }],
        } },
      } as never)));
    const html = render(1000);
    expect(html).toContain('data-runner-command="running"');
    for (const attr of ['data-runner-workdir-btn="r"', 'data-cli-login="codex"']) {
      const button = html.split("<button").find((part) => part.split(">")[0]?.includes(attr));
      expect(button).toBeDefined();
      expect(button?.split(">")[0]).not.toContain("disabled=");
    }
    const stale = render(181_000);
    expect(stale).toContain('data-runner-command="failed"');
    expect(stale).not.toContain('data-runner-command="running"');
  });

  it("formats working-directory sizes in GB once they reach 1024 MB", () => {
    expect(formatWorkDirBytes(512)).toBe("512 B");
    expect(formatWorkDirBytes(2048)).toBe("2.0 KB");
    expect(formatWorkDirBytes(5 * 1024 * 1024)).toBe("5.0 MB");
    expect(formatWorkDirBytes(1024 * 1024 * 1024)).toBe("1.0 GB");
    expect(formatWorkDirBytes(3.5 * 1024 * 1024 * 1024)).toBe("3.5 GB");
  });

  it("asks for an update only when the server and local runner versions differ, and hides finished runner commands", () => {
    expect(runnerNeedsUpdate("aaa", "aaa")).toBe(false);
    expect(runnerNeedsUpdate("aaa", "bbb")).toBe(true);
    expect(runnerNeedsUpdate("", "bbb")).toBe(false);
    const done = { id: "c1", runnerId: "r1", type: "runner_update", status: "succeeded", progress: "done" } as never;
    const running = { id: "c2", runnerId: "r1", type: "runner_restart", status: "running", progress: "" } as never;
    const timeout = { id: "c0", runnerId: "r1", type: "runner_update", status: "failed" } as never;
    expect(keyLoginText({ type: "account_login_gateway", status: "pending" } as never)).not.toContain("account_login_gateway");
    const expired = { type: "runner_update", status: "failed", error: "Runner confirmation timed out", createdAt: new Date(0).toISOString() } as never;
    expect(visibleRunnerCommand([expired], new Date(181000).toISOString())).toBe(expired);
    expect(visibleRunnerCommand([expired], new Date(361000).toISOString())).toBeNull();
    expect(visibleRunnerCommand([done, { type: "runner_restart", status: "failed", error: "Runner confirmation timed out" } as never])).toBeNull();
    const recent = { type: "account_login_gateway", status: "failed", finishedAt: new Date().toISOString() } as never;
    expect(visibleRunnerCommand([recent])).toBe(recent);
    expect(visibleRunnerCommand([{ status: "failed", finishedAt: new Date(Date.now() - 11000).toISOString() } as never])).toBeNull();
    expect(visibleRunnerCommand([timeout])?.id).toBe("c0");
    expect(visibleRunnerCommand([done, timeout])).toBeNull();
    expect(visibleRunnerCommand([done])).toBeNull();
    expect(visibleRunnerCommand([done, running])?.id).toBe("c2");
  });

  it("blocks a new dispatch only when the matching window is at or below its own floor", () => {
    const now = new Date("2026-12-31T12:00:00Z");
    const future = new Date(now.getTime() + 3600_000).toISOString();
    const plan = {
      at: now.toISOString(),
      windows: [
        { name: "Gemini Models", minutes: 300, usedPercent: 10, resetsAt: future },
        { name: "Claude and GPT models", minutes: 10080, usedPercent: 90, resetsAt: future },
      ],
    };
    expect(
      isQuotaThresholdReached(
        {
          plan,
          dispatchQuotaThreshold: {
            enabled: true,
            minRemainingPercent: 15,
            floors: [
              { name: "Gemini Models", minutes: 300, minRemainingPercent: 20 },
              { name: "Claude and GPT models", minutes: 10080, minRemainingPercent: 5 },
            ],
          },
        },
        now,
      ).blocked,
    ).toBe(false);
    expect(
      isQuotaThresholdReached(
        {
          plan,
          dispatchQuotaThreshold: {
            enabled: true,
            minRemainingPercent: 15,
            floors: [{ name: "Claude and GPT models", minutes: 10080, minRemainingPercent: 15 }],
          },
        },
        now,
      ).blocked,
    ).toBe(true);
    expect(
      isQuotaThresholdReached(
        {
          plan,
          dispatchQuotaThreshold: {
            enabled: true,
            minRemainingPercent: 15,
            floors: [
              { name: "Gemini Models", minutes: 300, minRemainingPercent: 0 },
              { name: "Claude and GPT models", minutes: 10080, minRemainingPercent: 0 },
            ],
          },
        },
        now,
      ).blocked,
    ).toBe(false);
  });

  it("names the model pool of a plan window so an exhausted pool is identifiable", () => {
    expect(quotaModelLayer("Gemini Models")).toBe("Gemini");
    expect(quotaModelLayer("Claude and GPT models")).toBe("Claude / GPT");
    expect(quotaModelLayer("opus")).toBe("Opus");
    expect(quotaModelLayer("GPT-5.3-Codex-Spark")).toBe("GPT-5.3-Codex-Spark");
    expect(quotaModelLayer("Pro+")).toBe("");
    expect(quotaModelLayer("pay-as-you-go")).toBe("");
    expect(quotaModelLayer("")).toBe("");
  });

  it("keeps runner commands and disconnected accounts on one page, with MCP on one row and no chat-agent block", () => {
    const quota = fs.readFileSync(path.join(import.meta.dirname, "../src/agents/QuotaView.tsx"), "utf8");
    const page = fs.readFileSync(path.join(import.meta.dirname, "../src/agents/AgentsPage.tsx"), "utf8");
    const runner = fs.readFileSync(path.join(import.meta.dirname, "../src/agents/RunnerControlSection.tsx"), "utf8");
    const connect = fs.readFileSync(path.join(import.meta.dirname, "../src/agents/ConnectAgents.tsx"), "utf8");
    expect(connect).toContain("data-mcp-access");
    expect(connect).toContain("data-manage-keys");
    expect(quota).toContain("McpAccessRow");
    expect(quota).not.toContain("data-manage-keys");
    expect(quota).toContain("data-runner-commands");
    expect(quota).toContain("data-runner-commands-toggle");
    expect(quota).not.toContain("data-terminal-access");
    expect(quota).not.toContain("data-chat-agents");
    expect(quota).not.toContain("data-chat-agents-empty");
    expect(quota).not.toContain("agents.quota.chatAgents");
    expect(quota).toContain("data-archived-cli");
    expect(quota).toContain("data-disconnected-accounts");
    expect(quota + runner).not.toContain("data-cli-edit");
    expect(page).not.toContain("agents.team.global");
    expect(runner).toContain("data-runner-log-slot");
    expect(runner).toContain("data-quota-model");
    expect(runner).toContain("data-workdir-paths");
    expect(runner).toContain("checkoutDirs");
    expect(runner).toContain("visibleCli");
    expect(quota).toContain("visibleCli");
  });

  it("removes legacy standalone terminal/accounts CLI connect tabs from ConnectAgentsDialog", () => {
    expect(typeof ConnectAgentsDialog).toBe("function");
    const src = ConnectAgentsDialog.toString();
    expect(src).not.toContain('way === "terminal"');
    expect(src).not.toContain('way === "accounts"');
  });

  it("keeps the isolated account restart action visible at 390px mobile without max-sm:hidden", () => {
    const now = "2026-12-31T12:00:00Z";
    const row = {
      key: "id-1",
      name: "codex-mobile-long-account-name",
      kind: "codex" as const,
      shown: null,
      entry: null,
      account: {
        id: "ra-1",
        accountId: "codex-1",
        ownerUserId: "u1",
        label: "codex-mobile-long-account-name",
        kind: "codex" as const,
        environment: "isolated" as const,
        machine: "mac-a",
        runnerId: "r1",
        agentId: null,
        identityId: null,
        enabled: true,
        state: "online" as const,
        desiredAction: null,
        maskedHandle: "ca***s@gmail.com",
        fingerprint: null,
        quota: null,
        plan: null,
        lastHeartbeatAt: null,
        deletedAt: null,
        createdAt: now,
        updatedAt: now,
      },
      runnerId: "r1",
      machine: "mac-a",
      tokens: 1200,
      health: "ok" as const,
      threshold: { enabled: true, minRemainingPercent: 20 },
      thresholdReached: false,
    };
    const none = () => {};
    const html = renderToStaticMarkup(
      createElement(RunnerAccountBlock, {
        row,
        busy: false,
        onOpenAgent: none,
        onStartStop: none,
        onRestart: none,
        onDelete: none,
        onRemove: null,
        onEditThreshold: none,
      }),
    );
    const restartBtn = html.match(/<button[^>]*data-account-restart="id-1"[^>]*>/)?.[0] ?? "";
    expect(restartBtn).toBeTruthy();
    expect(restartBtn).not.toContain("max-sm:hidden");
    expect(restartBtn).not.toContain("@max-sm:hidden");
    expect(html).toContain("flex-wrap");
  });

  it("hides leftover subscription percentages on an API-key account", () => {
    setLocaleResolver(() => "en");
    const now = "2026-12-31T12:00:00Z";
    const row = {
      key: "id-key",
      name: "key · ****2004",
      kind: "codex" as const,
      shown: {
        id: "ag-key",
        identityId: "id-key",
        name: "key · ****2004",
        kind: "codex",
        plan: { at: now, windows: [{ name: "", minutes: 10080, usedPercent: 87, resetsAt: "2027-01-06T00:02:00.000Z" }] },
      } as unknown as AgentInfo,
      entry: null,
      account: {
        id: "ra-key",
        accountId: "codex-key",
        ownerUserId: "u1",
        label: "key · ****2004",
        kind: "codex" as const,
        environment: "isolated" as const,
        machine: "mac-a",
        runnerId: "r1",
        agentId: "ag-key",
        identityId: "id-key",
        enabled: true,
        state: "online" as const,
        desiredAction: null,
        maskedHandle: "codex · key · ****2004",
        fingerprint: "fp",
        quota: null,
        plan: { at: now, windows: [{ name: "", minutes: 10080, usedPercent: 87, resetsAt: "2027-01-06T00:02:00.000Z" }] },
        lastHeartbeatAt: now,
        deletedAt: null,
        createdAt: now,
        updatedAt: now,
      },
      runnerId: "r1",
      machine: "mac-a",
      tokens: 0,
      health: "ok" as const,
      threshold: { enabled: false, minRemainingPercent: 20 },
      thresholdReached: false,
    };
    const none = () => {};
    const html = renderToStaticMarkup(
      createElement(RunnerAccountBlock, {
        row,
        busy: false,
        onOpenAgent: none,
        onStartStop: none,
        onRestart: none,
        onDelete: none,
        onRemove: null,
        onEditThreshold: none,
      }),
    );
    expect(html).toContain("No data yet");
    expect(html).not.toContain("API key logins have no plan percentage");
    expect(html).toContain("data-no-plan");
    expect(html).not.toContain("data-account-limits");
    expect(html).not.toContain("% left");
  });

  it("shows a rename control on an expanded account and lets No floor pull every slider to zero", () => {
    const row = {
      key: "id-1",
      name: "carlos-2",
      kind: "antigravity" as const,
      shown: {
        id: "ag-1",
        identityId: "id-1",
        spaceId: "s1",
        ownerUserId: "u1",
        name: "carlos-2",
        kind: "antigravity",
        scope: "global",
        status: "online",
        plan: {
          at: "2026-12-31T12:00:00Z",
          windows: [
            { name: "Gemini Models", minutes: 300, usedPercent: 10, resetsAt: null },
            { name: "Gemini Models", minutes: 10080, usedPercent: 10, resetsAt: null },
            { name: "Claude and GPT models", minutes: 300, usedPercent: 10, resetsAt: null },
            { name: "Claude and GPT models", minutes: 10080, usedPercent: 10, resetsAt: null },
          ],
        },
      } as unknown as AgentInfo,
      entry: null,
      account: null,
      runnerId: "r1",
      machine: "mac-a",
      tokens: 0,
      health: "ok" as const,
      threshold: { enabled: true, minRemainingPercent: 15 },
      thresholdReached: false,
    };
    const none = () => {};
    const accountHtml = renderToStaticMarkup(
      createElement(RunnerAccountBlock, {
        row,
        busy: false,
        onOpenAgent: none,
        onStartStop: none,
        onDelete: none,
        onRemove: null,
        onEditThreshold: none,
        onRename: none,
      }),
    );
    expect(accountHtml).toContain("data-account-rename=\"id-1\"");
    expect(accountHtml).toContain("carlos-2");
    expect(accountHtml).not.toContain("Rename</");

    const modalHtml = renderToStaticMarkup(
      createElement(ThresholdModal, {
        row,
        saving: false,
        error: null,
        onSave: none,
        onClose: none,
      }),
    );
    expect(modalHtml).toContain('min="0"');
    expect(modalHtml).toContain("data-threshold-clear-btn");
    expect(modalHtml).toContain("Confirm");
    expect(modalHtml.match(/value="15"/g)?.length).toBe(4);
  });
});

it("lets a person accept or send back a task in review, also when an agent is to review it", () => {
  const space = { spaceId: "s" } as unknown as AgentSpace;
  const none = () => {};
  const html = (t: AgentTaskInfo) =>
    renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: new QueryClient() },
        createElement(AgentSpaceProvider, { value: space, children: createElement(TaskActions, { task: t, waitingForAnswer: false, onEdit: none, onSendBack: none }) }),
      ),
    );
  for (const reviewerAgentId of [null, "agent-1"]) {
    const shown = html(task("t", "in_review", { reviewerAgentId }));
    expect(shown).toContain("data-task-accept");
    expect(shown).toContain("data-task-send-back");
  }
  expect(html(task("t", "in_progress", { reviewerAgentId: "agent-1" }))).not.toContain("data-task-accept");
});
