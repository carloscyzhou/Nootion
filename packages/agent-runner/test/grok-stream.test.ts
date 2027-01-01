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

  it("joins Grok partial fragments and keeps a later snapshot from duplicating them", () => {
    const seen: { id?: string; name: string; status?: string; output?: string }[] = [];
    const feed = watchToolStream("/tmp", (a) => seen.push(a as (typeof seen)[number]));
    const events = [
      { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "思考" }] }, timestamp_ms: 1 },
      { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "一" }] }, timestamp_ms: 1 },
      { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "思考一" }] }, timestamp_ms: 1 },
      { type: "tool_call", subtype: "started", call_id: "call-a", tool_call: { readToolCall: { args: { path: "/tmp/a.ts" } } } },
      { type: "tool_call", subtype: "completed", call_id: "call-a", tool_call: { readToolCall: { args: { path: "/tmp/a.ts" }, result: { success: { content: "a" } } } } },
      { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "思考" }] }, timestamp_ms: 2 },
      { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "二" }] }, timestamp_ms: 2 },
      { type: "tool_call", subtype: "started", call_id: "call-b", tool_call: { readToolCall: { args: { path: "/tmp/b.ts" } } } },
    ];
    feed(Buffer.from(events.map((l) => JSON.stringify(l)).join("\n") + "\n"));
    const visible = seen.filter((a) => a.name === "Thinking" || a.status === "running");
    expect(visible.map((a) => a.name)).toEqual(["Thinking", "Read", "Thinking", "Read"]);
    expect(visible.filter((a) => a.name === "Thinking").map((t) => t.output)).toEqual(["思考一", "思考二"]);
  });

  it("keeps repeated Grok deltas and the trailing whole message of the same sentence", () => {
    const seen: { id?: string; name: string; output?: string }[] = [];
    const feed = watchToolStream("/tmp", (a) => seen.push(a as (typeof seen)[number]));
    const events = [
      { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "哈" }] }, timestamp_ms: 1 },
      { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "哈" }] }, timestamp_ms: 1 },
      { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "哈哈" }] }, timestamp_ms: 2 },
      { type: "tool_call", subtype: "started", call_id: "call-a", tool_call: { readToolCall: { args: { path: "/tmp/a.ts" } } } },
    ];
    feed(Buffer.from(events.map((l) => JSON.stringify(l)).join("\n") + "\n"));
    expect(seen.filter((a) => a.name === "Thinking").map((t) => t.output)).toEqual(["哈哈"]);
  });

  it("tells a sentence once when it came in a single delta before its whole message", () => {
    const say = (text: string, timestamp_ms?: number) => ({
      type: "assistant",
      message: { role: "assistant", content: [{ type: "text", text }] },
      ...(timestamp_ms != null ? { timestamp_ms } : {}),
    });
    const tool = { type: "tool_call", subtype: "started", call_id: "call-a", tool_call: { readToolCall: { args: { path: "/tmp/a.ts" } } } };
    const thoughts = (events: object[]) => {
      const seen: { name: string; output?: string }[] = [];
      watchToolStream("/tmp", (a) => seen.push(a as (typeof seen)[number]))(Buffer.from(events.map((l) => JSON.stringify(l)).join("\n") + "\n"));
      return seen.filter((a) => a.name === "Thinking").map((a) => a.output);
    };
    expect(thoughts([say("好的。", 1), say("好的。", 2), tool])).toEqual(["好的。"]);
    expect(thoughts([say("好的。", 1), say("好的。"), tool])).toEqual(["好的。"]);
    expect(thoughts([say("好", 1), say("的。", 1), say("好的。", 2), say("好的。"), tool])).toEqual(["好的。"]);
    expect(thoughts([say("哈", 1), say("哈", 1), say("哈哈", 2), tool])).toEqual(["哈哈"]);
  });

  it("keeps a streaming Grok checklist intact after the sentence before it is published", () => {
    const seen: { id?: string; name: string; output?: string; steps?: { title: string }[] }[] = [];
    const frag = (text: string, timestamp_ms?: number) => ({
      type: "assistant",
      message: { role: "assistant", content: [{ type: "text", text }] },
      ...(timestamp_ms != null ? { timestamp_ms } : {}),
    });
    const tool = { type: "tool_call", subtype: "started", call_id: "call-a", tool_call: { readToolCall: { args: { path: "/tmp/a.ts" } } } };
    const fragments = [frag("先看代码。\n", 1), frag("- [ ] 第一步\n", 1), frag("- [ ] 第二步\n", 1), frag("- [ ] 第三步\n", 1)];
    const check = (events: object[]) => {
      seen.length = 0;
      const read = watchToolStream("/tmp", (a) => seen.push(a as (typeof seen)[number]));
      read(Buffer.from(events.map((l) => JSON.stringify(l)).join("\n") + "\n"));
      expect(seen.filter((a) => a.id === "plan").at(-1)?.steps?.map((s) => s.title)).toEqual(["第一步", "第二步", "第三步"]);
      expect(seen.filter((a) => a.name === "Thinking").map((t) => t.output)).toEqual(["先看代码。"]);
    };
    check([...fragments, tool]);
    check([...fragments, frag("先看代码。\n- [ ] 第一步\n- [ ] 第二步\n- [ ] 第三步\n"), tool]);
  });

  it("gives each Grok public sentence its own thought id", () => {
    const seen: { id?: string; name: string; output?: string }[] = [];
    const feed = watchToolStream("/tmp", (a) => seen.push(a as (typeof seen)[number]));
    const events = [
      { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "先看文件" }] } },
      { type: "tool_call", subtype: "started", call_id: "call-a", tool_call: { readToolCall: { args: { path: "/tmp/package.json" } } } },
      { type: "tool_call", subtype: "completed", call_id: "call-a", tool_call: { readToolCall: { args: { path: "/tmp/package.json" }, result: { success: { content: "{}" } } } } },
      { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "再核对" }] } },
      { type: "tool_call", subtype: "started", call_id: "call-b", tool_call: { readToolCall: { args: { path: "/tmp/README.md" } } } },
    ];
    feed(Buffer.from(events.map((l) => JSON.stringify(l)).join("\n") + "\n"));
    const thoughts = seen.filter((a) => a.name === "Thinking");
    expect(thoughts.map((t) => t.id)).toEqual(["said-1", "said-2"]);
    expect(thoughts.map((t) => t.output)).toEqual(["先看文件", "再核对"]);
  });

  it("reads Grok's camelCase usage", () => {
    expect(readUsage({ inputTokens: 100, outputTokens: 20, cacheReadTokens: 50 })).toMatchObject({ inputTokens: 100, outputTokens: 20 });
  });

  it("names each parallel function tool and does not fail a call that finished without output", () => {
    const seen: { id?: string; name: string; status?: string; what?: string; output?: string }[] = [];
    const feed = watchToolStream("/tmp", (a) => seen.push(a as (typeof seen)[number]));
    const events = [
      { type: "tool_call", subtype: "started", call_id: "call-g", tool_call: { function: { name: "Grep", arguments: "{\"pattern\":\"extraUsageCents\"}" }, startedAtMs: "1" } },
      { type: "tool_call", subtype: "started", call_id: "call-m", tool_call: { function: { name: "GetDynamicTools", arguments: "{\"namespace\":\"cursor\"}" }, startedAtMs: "1" } },
      { type: "tool_call", subtype: "completed", call_id: "call-g", tool_call: { function: { name: "Grep", arguments: "{\"pattern\":\"extraUsageCents\"}", result: { success: "apps/web/src/agents/PlanUsage.tsx" } } } },
      { type: "tool_call", subtype: "completed", call_id: "call-m", tool_call: { function: { name: "GetDynamicTools", arguments: "{\"namespace\":\"cursor\"}", result: { success: "" } } } },
    ];
    feed(Buffer.from(events.map((l) => JSON.stringify(l)).join("\n") + "\n"));
    const grep = seen.filter((a) => a.id === "call-g");
    const mcp = seen.filter((a) => a.id === "call-m");
    expect(grep[0]).toMatchObject({ name: "Grep", status: "running", what: "extraUsageCents" });
    expect(grep.at(-1)).toMatchObject({ status: "success", output: "apps/web/src/agents/PlanUsage.tsx" });
    expect(mcp[0]).toMatchObject({ name: "GetDynamicTools", status: "running" });
    expect(mcp.at(-1)).toMatchObject({ status: "success" });
    expect(mcp.at(-1)?.status).not.toBe("error");
    expect(seen.some((a) => a.name === "Tool")).toBe(false);
  });

  it("turns todo_write into a plan and leaves the completion without a tool name", () => {
    const seen: { id?: string; name: string; status?: string }[] = [];
    const feed = watchToolStream("/tmp", (a) => seen.push(a as (typeof seen)[number]));
    const events = [
      { type: "tool_call", subtype: "started", call_id: "call-todo", tool_call: { function: { name: "todo_write", arguments: "{\"todos\":[{\"content\":\"读文件\",\"status\":\"pending\"},{\"content\":\"结束\",\"status\":\"pending\"}]}" } } },
      { type: "tool_call", subtype: "completed", call_id: "call-todo", tool_call: { function: { name: "todo_write", arguments: "{}", result: { success: "ok" } } } },
      { type: "tool_call", subtype: "started", call_id: "call-read", tool_call: { readToolCall: { args: { path: "/tmp/package.json" } } } },
    ];
    feed(Buffer.from(events.map((l) => JSON.stringify(l)).join("\n") + "\n"));
    expect(seen[0]).toMatchObject({ id: "plan", name: "Plan" });
    expect(seen.find((a) => a.id === "call-todo")).toMatchObject({ name: "", status: "success" });
    expect(seen.find((a) => a.id === "call-read")).toMatchObject({ name: "Read", status: "running" });
  });
});
