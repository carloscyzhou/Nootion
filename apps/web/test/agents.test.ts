import { afterEach, describe, expect, it } from "vitest";
import { setLocaleResolver, type AgentTaskInfo } from "@nootion/shared";
import { agentsOf, blockedText, common, criteriaOf, groupTasks, stepStates, type AgentSpace } from "../src/agents/data";
import { matching } from "../src/agents/PageTree";
import { ownChange } from "../src/agents/RulesDialog";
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

it("sends only the limits set for one agent; an emptied one goes back to the space's", () => {
  expect(ownChange({ maxThreadRounds: "5", maxTaskMessages: "" })).toEqual({ overrides: { maxThreadRounds: 5, maxTaskMessages: null } });
  expect(ownChange({ rules: "  " })).toEqual({ overrides: { rules: null } });
  expect(ownChange({})).toEqual({});
});

it("finds pages in the tree with the ones above them", () => {
  const node = (id: string, title: string, children: unknown[] = []) => ({ page: { id, title }, children });
  const tree = [node("1", "Site", [node("2", "API"), node("3", "Colours")]), node("4", "Other")] as unknown as Parameters<typeof matching>[0];
  const found = matching(tree, "api");
  expect(found).toHaveLength(1);
  expect(found[0]!.children).toHaveLength(1);
});
