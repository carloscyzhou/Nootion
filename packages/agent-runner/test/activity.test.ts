import { describe, expect, it } from "vitest";
import { asOneAnswer, lineReader, toolsIn, watchStream } from "../src/activity.js";
import { invocation, parseCliUsageAndOutput } from "../src/index.js";

const claude = (name: string, input: object) => ({ type: "assistant", message: { content: [{ type: "text", text: "x" }, { type: "tool_use", name, input }] } });
const agy = (state: string, tool_name: string, parameters: object) => ({ event: "step_update", step_update: { step_type: "tool", state, tool_name, tool_info: { name: tool_name, parameters } } });

describe("what a command line does", () => {
  it("is read from its events, without what may be secret", () => {
    expect(toolsIn(claude("Edit", { file_path: "/w/src/a.ts", old_string: "secret" }), "/w")).toEqual([{ name: "Edit", what: "src/a.ts" }]);
    expect(toolsIn(claude("Read", { file_path: "/home/me/.env" }), "/w")).toEqual([{ name: "Read", what: ".env" }]);
    expect(toolsIn(claude("Bash", { command: "curl -H 'token: abc'", description: "Ask the API" }), "/w")).toEqual([{ name: "Bash", what: "Ask the API" }]);
    expect(toolsIn(claude("Bash", { command: "TOKEN=abc curl x" }), "/w")).toEqual([{ name: "Bash", what: "" }]);
    expect(toolsIn(claude("mcp__nootion-agent__task_list", {}), "/w")).toEqual([{ name: "nootion-agent task_list", what: "" }]);
    expect(toolsIn(agy("ACTIVE", "run_command", { CommandLine: "pnpm test --token abc" }), "/w")).toEqual([{ name: "run_command", what: "pnpm" }]);
    // Once per use, not again when it is over.
    expect(toolsIn(agy("DONE", "run_command", { CommandLine: "ls" }), "/w")).toEqual([]);
  });

  it("is read line by line, wherever what is printed is cut", () => {
    const lines: string[] = [];
    const read = lineReader((l) => lines.push(l));
    const bytes = Buffer.from("进度\nb\nrest");
    for (const byte of bytes) read(Buffer.from([byte]));
    expect(lines).toEqual(["进度", "b"]);
    const seen: unknown[] = [];
    watchStream("/w", (tool) => seen.push(tool))(Buffer.from(`Warning: x\n${JSON.stringify(claude("Glob", {}))}\n{broken\n`));
    expect(seen).toEqual([{ name: "Glob", what: "" }]);
  });

  it("ends in the same answer as before", () => {
    const lines = (...events: object[]) => events.map((e) => JSON.stringify(e)).join("\n");
    expect(parseCliUsageAndOutput(asOneAnswer(lines(claude("Read", {}), { type: "result", result: "ok", usage: { input_tokens: 1, output_tokens: 2 }, total_cost_usd: 0.05 })))).toMatchObject({
      text: "ok",
      tokensUsed: 3,
      costCentsUsed: 5,
    });
    const answered = asOneAnswer(lines(agy("ACTIVE", "x", {}), { event: "result", result: { status: "SUCCESS", response: "fertig", usage: { total_tokens: 7 }, conversation_id: "c-12345678" } }));
    expect(parseCliUsageAndOutput(answered)).toMatchObject({ text: "fertig", tokensUsed: 7 });
    expect(JSON.parse(asOneAnswer(lines({ event: "result", result: { status: "ERROR", error: "Quota" } })))).toMatchObject([{ is_error: true, result: "Quota" }]);
    expect(asOneAnswer("plain words")).toBe("plain words");
  });

  it("is asked for of those that tell it", () => {
    for (const kind of ["claude-code", "antigravity"] as const) expect(invocation(kind, "work", "x", "/w").args).toContain("stream-json");
    expect(invocation("codex", "work", "x", "/w").args).not.toContain("stream-json");
  });
});
