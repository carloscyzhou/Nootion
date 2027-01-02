import { expect, it } from "vitest";
import { saidBefore } from "../src/agents/ToolLog";

it("starts each message's process at that agent's last message about the same task", () => {
  const m = (id: string, taskId: string | null, agentId: string | null, at: string) => ({ id, taskId, agentId, at });
  const before = saidBefore([m("c", "t1", "a", "3"), m("a", "t1", "a", "1"), m("other", "t1", "b", "2"), m("else", "t2", "a", "2"), m("human", "t1", null, "2")]);
  expect([...before]).toEqual([["c", "1"]]);
});
