import type { AgentMessageInfo, AgentToolUse } from "@nootion/shared";
import { expect, it } from "vitest";
import { fillIn, haveAlready } from "../src/agents/chatPoll";

const tool = (id: string, status: AgentToolUse["status"] = "running") => ({ id, at: "", name: "Read", what: "", status }) as AgentToolUse;
const message = (seq: number, more: Partial<AgentMessageInfo> = {}) => ({ id: `m${seq}`, seq, ...more }) as AgentMessageInfo;

it("asks for what it hasn't, and has all of it afterwards", () => {
  const prev = {
    messages: [message(1), message(2, { activity: [tool("a")], activitySize: 9 })],
    liveActivity: { at: "", rev: "x.1", replyToId: "m3", tools: [tool("t0"), tool("t1")] },
  };
  expect(haveAlready(prev)).toBe("&known=2:9&live=x.1");
  const next = fillIn(prev, {
    messages: [message(2, { activitySize: 9 }), message(3, { activity: [tool("b")], activitySize: 5 })],
    liveActivity: { at: "", rev: "x.2", replyToId: "m3", changed: [1, 2], tools: [tool("t1", "success"), tool("t2")] },
  });
  expect(next.messages.map((m) => m.activity?.map((x) => x.id))).toEqual([["a"], ["b"]]);
  expect(next.liveActivity!.tools.map((x) => `${x.id} ${x.status}`)).toEqual(["t0 running", "t1 success", "t2 running"]);
  expect(prev.liveActivity.tools[1]!.status).toBe("running");
  expect(haveAlready(next)).toBe("&known=2:9,3:5&live=x.2");

  // Another trace comes whole, and replaces what was there.
  expect(fillIn(next, { messages: [], liveActivity: { at: "", rev: "y.1", tools: [tool("n")] } }).liveActivity!.tools).toHaveLength(1);
  expect(haveAlready({ messages: [message(1)], liveActivity: null })).toBe("");
});
