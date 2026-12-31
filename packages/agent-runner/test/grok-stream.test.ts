import { describe, expect, it } from "vitest";
import { readUsage, watchToolStream } from "../src/activity.js";

const lines = [
  { type: "system", subtype: "init", session_id: "s1", model: "grok-4.7" },
  { type: "thinking", subtype: "delta", text: "The user", session_id: "s1" },
  { type: "thinking", subtype: "delta", text: " wants echo", session_id: "s1" },
  { type: "thinking", subtype: "completed", session_id: "s1" },
  { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "先跑 echo hi。" }] }, session_id: "s1" },
  { type: "tool_call", subtype: "started", call_id: "call-1\nfc_1", tool_call: { shellToolCall: { args: { command: "echo hi" } } }, session_id: "s1" },
  {
    type: "tool_call",
    subtype: "completed",
    call_id: "call-1\nfc_1",
    tool_call: { shellToolCall: { args: { command: "echo hi" }, result: { success: { stdout: "hi\n" } } } },
    session_id: "s1",
  },
  { type: "thinking", subtype: "delta", text: "Done", session_id: "s1" },
  { type: "thinking", subtype: "completed", session_id: "s1" },
];

describe("Grok Build stream-json", () => {
  it("shows Grok public sentences and tools live, without private thinking", () => {
    const seen: { id?: string; name: string; status?: string; output?: string }[] = [];
    const feed = watchToolStream("/tmp", (a) => seen.push(a as (typeof seen)[number]));
    feed(Buffer.from(lines.map((l) => JSON.stringify(l)).join("\n") + "\n"));
    const thoughts = seen.filter((a) => a.name === "Thinking");
    expect(thoughts.some((t) => (t.output ?? "").includes("The user wants echo") || t.output === "Done")).toBe(false);
    expect(thoughts.find((t) => t.id?.startsWith("said-") && t.output === "先跑 echo hi。")).toBeTruthy();
    const tool = seen.filter((a) => a.id === "call-1_fc_1");
    expect(tool[0]).toMatchObject({ name: "Shell", status: "running" });
    expect(tool.at(-1)).toMatchObject({ status: "success", output: "hi" });
  });

  it("reads Grok's camelCase usage", () => {
    expect(readUsage({ inputTokens: 100, outputTokens: 20, cacheReadTokens: 50 })).toMatchObject({ inputTokens: 100, outputTokens: 20 });
  });
});
