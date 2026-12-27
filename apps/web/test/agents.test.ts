import { afterEach, describe, expect, it } from "vitest";
import { setLocaleResolver, type AgentTaskInfo } from "@nootion/shared";
import { blockedText, criteriaOf, groupTasks, stepStates } from "../src/agents/data";
import { mentionedAgents } from "../src/agents/Timeline";

const task = (id: string, status: AgentTaskInfo["status"], extra: Partial<AgentTaskInfo> = {}) =>
  ({ id, status, priority: "medium", updatedAt: "2026-01-01T00:00:00Z", claimedAt: null, resultSummary: null, ...extra }) as AgentTaskInfo;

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

  it("say why they are blocked in the reader's language", () => {
    setLocaleResolver(() => "zh");
    expect(blockedText('Agent "codex" heartbeat timed out (> 120s)')).toBe("Agent 失去连接");
    expect(blockedText("Maximum attempts (3) reached after review rejection")).toBe("已打回 3 次，达到上限");
    expect(blockedText("Awaiting human approval: npm i")).toBe("需要你批准：npm i");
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
