import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { taskCompactDue } from "../src/runner.js";
import { readCodexSessionContext } from "../src/account.js";
import { resolveCliContext } from "../src/adapters.js";
import { asOneAnswer, effectiveContextWindow, lineReader, readContextLimit, readContextTokens, toolEventsIn, toolsIn, watchRun, watchStream, watchToolStream, type RunProgress, type ToolActivityUpdate } from "../src/activity.js";
import { codexModels, readLocalCodexModelContextLimit } from "../src/clis.js";
import { AgentRunner, invocation, extractSessionId, parseCliUsageAndOutput } from "../src/index.js";

const lines = (...events: object[]) => events.map((e) => JSON.stringify(e)).join("\n");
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

  it("reads Grok Build plan and started/completed tool_call events, keeping thought deltas out", () => {
    expect(toolEventsIn({ choices: [{ delta: { thought: "Checking the runner state" } }] }, "/w")).toEqual([]);
    expect(toolEventsIn({ choices: [{ delta: { plan: [{ content: "Read runner.ts", status: "in_progress" }] } }] }, "/w")).toMatchObject([
      { name: "Plan", status: "running", steps: [{ title: "Read runner.ts", status: "running" }] },
    ]);
    expect(toolEventsIn({ choices: [{ delta: { tool_call: { id: "call-stream", name: "shellToolCall", status: "pending", input: { command: "pnpm test" } } } }] }, "/w")).toMatchObject([
      { id: "call-stream", name: "shellToolCall", status: "running", input: "$ pnpm test" },
    ]);
    const grok = lines(
      { choices: [{ delta: { content: "Done" } }] },
      { type: "result", result: "Done", usage: { inputTokens: 40, outputTokens: 7, cacheReadTokens: 12, totalTokens: 47 } },
    );
    expect(parseCliUsageAndOutput(asOneAnswer(grok))).toMatchObject({ text: "Done", tokensUsed: 47, inputTokens: 40, outputTokens: 7 });
  });

  it("keeps only Grok's last assistant message, not every sentence joined into result", () => {
    const grok = lines(
      { type: "system", subtype: "init", session_id: "s1", model: "grok-4.7" },
      { type: "thinking", subtype: "delta", text: "plan", session_id: "s1" },
      { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "开始" }] }, timestamp_ms: 1 },
      { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "开始检查。" }] }, timestamp_ms: 2 },
      { type: "tool_call", subtype: "started", call_id: "call-1", tool_call: { shellToolCall: { args: { command: "echo ok" } } } },
      { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "检查" }] }, timestamp_ms: 3 },
      { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "检查完成。" }] } },
      { type: "result", subtype: "success", result: "开始检查。检查完成。", usage: { inputTokens: 10, outputTokens: 4 } },
    );
    expect(parseCliUsageAndOutput(asOneAnswer(grok))).toMatchObject({ text: "检查完成。", inputTokens: 10, outputTokens: 4 });
  });

  it("ends in the same answer as before", () => {
    expect(parseCliUsageAndOutput(asOneAnswer(lines(claude("Read", {}), { type: "result", result: "ok", usage: { input_tokens: 1, output_tokens: 2 }, total_cost_usd: 0.05 })))).toMatchObject({
      text: "ok",
      tokensUsed: 3,
      costCentsUsed: 5,
    });
    const answered = asOneAnswer(lines(agy("ACTIVE", "x", {}), { event: "result", result: { status: "SUCCESS", response: "fertig", usage: { total_tokens: 7 }, conversation_id: "c-12345678" } }));
    expect(parseCliUsageAndOutput(answered)).toMatchObject({ text: "fertig", tokensUsed: 7 });

    // Antigravity concatenates pre-tool progress lines into result.response; keep only the final reply after the last tool step.
    const agyMultiTurn = asOneAnswer(
      lines(
        { event: "step_update", step_update: { step_index: 1, step_type: "agent_response", text_delta: "正在等待 typecheck 完成。" } },
        agy("ACTIVE", "run_command", { CommandLine: "pnpm typecheck" }),
        agy("DONE", "run_command", { CommandLine: "pnpm typecheck" }),
        { event: "step_update", step_update: { step_index: 2, step_type: "agent_response", text_delta: "已推送到 develop。" } },
        agy("ACTIVE", "run_command", { CommandLine: "git push" }),
        agy("DONE", "run_command", { CommandLine: "git push" }),
        { event: "step_update", step_update: { step_index: 3, step_type: "agent_response", text_delta: "已完成并推送：\n1. " } },
        { event: "step_update", step_update: { step_index: 3, step_type: "agent_response", text_delta: "修复完成" } },
        {
          event: "result",
          result: {
            status: "SUCCESS",
            response: "正在等待 typecheck 完成。\n已推送到 develop。\n已完成并推送：\n1. 修复完成",
            usage: { total_tokens: 12 },
            conversation_id: "c-multi-1234",
          },
        },
      ),
    );
    expect(parseCliUsageAndOutput(agyMultiTurn)).toMatchObject({ text: "已完成并推送：\n1. 修复完成", tokensUsed: 12 });
  });

  it("tells input, output and the model apart, whichever command line it is", () => {
    const init = { type: "system", subtype: "init", session_id: "s-12345678", model: "claude-opus-5-6" };
    const used = (stdout: string) => {
      const { text, tokensUsed, inputTokens, outputTokens, model } = parseCliUsageAndOutput(stdout);
      return [text, tokensUsed, inputTokens, outputTokens, model];
    };
    expect(used(asOneAnswer(lines(init, { type: "result", result: "ok", usage: { input_tokens: 10, cache_read_input_tokens: 900, output_tokens: 5 } })))).toEqual(["ok", 15, 10, 5, "claude-opus-5-6"]);
    // What it thought is part of the total only.
    const agyRun = [{ event: "init", init: { model: "gemini-4-neon-low" } }, { event: "result", result: { status: "SUCCESS", response: "ok", usage: { input_tokens: 10, output_tokens: 5, total_tokens: 18 } } }];
    expect(used(asOneAnswer(lines(...agyRun)))).toEqual(["ok", 18, 10, 8, "gemini-4-neon-low"]);
    const models = { small: { tokens: { prompt: 2, candidates: 1, total: 3 } }, big: { tokens: { prompt: 100, cached: 40, candidates: 7, thoughts: 3, total: 110 } } };
    expect(used(JSON.stringify({ response: "ok", stats: { models } }))).toEqual(["ok", 73, 62, 11, "big"]);
    expect(parseCliUsageAndOutput(JSON.stringify({ result: "Grok done", usage: { inputTokens: 40, outputTokens: 7, cacheReadTokens: 12, totalTokens: 47 } }))).toMatchObject({ tokensUsed: 47, inputTokens: 40, outputTokens: 7 });
  });

  it("reads the events of Codex, also those that say it failed", () => {
    const begun = { type: "thread.started", thread_id: "t-12345678" };
    const done = asOneAnswer(
      lines(begun, { type: "item.completed", item: { type: "agent_message", text: "Looking" } }, { type: "item.completed", item: { type: "agent_message", text: "ok" } }, { type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 60, output_tokens: 7, total_tokens: 107 } }),
    );
    expect(parseCliUsageAndOutput(done)).toMatchObject({ text: "ok", tokensUsed: 47, inputTokens: 40, outputTokens: 7 });
    expect(extractSessionId(lines({ conversation_id: "agy-12345678" }, { type: "result" }))).toBe("agy-12345678");
    expect(extractSessionId(done)).toBe("t-12345678");
    expect(JSON.parse(asOneAnswer(lines(begun, { type: "turn.failed", error: { message: "You've hit your usage limit" } })))).toMatchObject([{ is_error: true, result: "You've hit your usage limit" }]);
    expect(JSON.parse(asOneAnswer(lines({ event: "result", result: { status: "ERROR", error: "Quota" } })))).toMatchObject([{ is_error: true, result: "Quota" }]);
    expect(asOneAnswer("plain words")).toBe("plain words");
  });

  it("is asked for of those that tell it", () => {
    for (const kind of ["claude-code", "antigravity"] as const) expect(invocation(kind, "work", "x", "/w").args).toContain("stream-json");
    expect(invocation("codex", "work", "x", "/w").args).not.toContain("stream-json");
  });

  it("parses running -> success/error tool lifecycle updates with sanitized input/output and truncation", () => {
    const startEv = {
      type: "assistant",
      message: {
        content: [
          {
            type: "tool_use",
            id: "toolu_01",
            name: "Bash",
            input: {
              command: "curl -H 'Authorization: Bearer nta_supersecret123' https://accounts.google.com/o/oauth2/auth?access_token=abc&code_challenge=xyz",
              description: "Fetch with token=secret123",
            },
          },
        ],
      },
    };
    const [started] = toolEventsIn(startEv, "/w");
    expect(started).toMatchObject({ id: "toolu_01", name: "Bash", status: "running" });
    expect(started!.input).toContain("Bearer [REDACTED]");
    expect(started!.input).toContain("https://accounts.google.com/o/oauth2/auth?[REDACTED]");
    expect(started!.input).not.toContain("nta_supersecret123");
    expect(started!.input).not.toContain("code_challenge=xyz");

    const hugeOut = `${"a".repeat(30_000)}\nCookie: sid=mysecretcookie\nTests 1 failed`;
    const doneEv = {
      type: "user",
      message: {
        content: [{ type: "tool_result", tool_use_id: "toolu_01", is_error: false, content: hugeOut }],
      },
    };
    const [done] = toolEventsIn(doneEv, "/w");
    expect(done).toMatchObject({ id: "toolu_01", status: "success", truncated: true });
    expect(done!.output).toContain("Cookie: [REDACTED]");
    expect(done!.output).not.toContain("mysecretcookie");
    // The end of it, as it was printed, with no word about what was cut.
    expect(done!.output).toHaveLength(20_000);
    expect(done!.output).not.toContain("truncated");

    // Antigravity ACTIVE -> DONE/ERROR updates share the same step id.
    const updates: unknown[] = [];
    const reader = watchToolStream("/w", (u) => updates.push(u));
    reader(
      Buffer.from(
        [
          JSON.stringify({ event: "step_update", step_update: { step_index: 3, step_type: "tool", state: "ACTIVE", tool_name: "run_command", tool_info: { parameters: { CommandLine: "pnpm test" } } } }),
          JSON.stringify({ event: "step_update", step_update: { step_index: 3, step_type: "tool", state: "ERROR", tool_name: "run_command", tool_info: { parameters: { CommandLine: "pnpm test" }, error: "Failed with sk-ant-secret999" } } }),
        ].join("\n") + "\n",
      ),
    );
    expect(updates).toHaveLength(2);
    expect(updates[0]).toMatchObject({ id: "step-3", name: "run_command", status: "running" });
    expect(updates[1]).toMatchObject({ id: "step-3", name: "run_command", status: "error" });
    expect((updates[1] as { output?: string }).output).toContain("sk-ant-[REDACTED]");
    expect((updates[1] as { output?: string }).output).not.toContain("secret999");
  });

  it("extracts exit codes, distinguishes empty vs uncollected output, detects timeout/interrupted, and flushes trailing lines", () => {
    // 1. Confirmed empty output (e.g. mkdir) vs captured output from tool_use_result
    const [emptyDone] = toolEventsIn(
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t-empty", is_error: false, content: "" }] } },
      "/w",
    );
    expect(emptyDone).toMatchObject({ id: "t-empty", status: "success", outputState: "empty" });

    const [resultExtra] = toolEventsIn(
      {
        type: "user",
        message: { content: [{ type: "tool_result", tool_use_id: "t-bash", is_error: false, content: "" }] },
        tool_use_result: { stdout: "all good", stderr: "", exitCode: 0 },
      },
      "/w",
    );
    expect(resultExtra).toMatchObject({ id: "t-bash", status: "success", exitCode: 0, outputState: "captured", output: "all good" });

    // 2. Timeout and interrupted detection
    const [timedOut] = toolEventsIn(
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t-to", is_error: true, content: "Command timed out after 30s (Exit code 124)" }] } },
      "/w",
    );
    expect(timedOut).toMatchObject({ id: "t-to", status: "timeout", statusReason: "timeout", exitCode: 124, outputState: "captured" });

    const [interrupted] = toolEventsIn(
      {
        type: "user",
        message: { content: [{ type: "tool_result", tool_use_id: "t-int", is_error: true }] },
        tool_use_result: { interrupted: true },
      },
      "/w",
    );
    expect(interrupted).toMatchObject({ id: "t-int", status: "interrupted", statusReason: "session_interrupted" });

    // 3. Antigravity CANCELLED & DONE shell exitCode=0 + lineReader.flush()
    const seen: unknown[] = [];
    const reader = watchToolStream("/w", (u) => seen.push(u));
    reader(
      Buffer.from(
        JSON.stringify({ event: "step_update", step_update: { step_index: 9, step_type: "tool", state: "CANCELLED", tool_name: "run_command", tool_info: { parameters: { CommandLine: "sleep 99" } } } }) +
          "\n" +
          JSON.stringify({ event: "step_update", step_update: { step_index: 10, step_type: "tool", state: "DONE", tool_name: "run_command", tool_info: { parameters: { CommandLine: "true" }, output: "" } } }),
      ),
    );
    expect(seen).toHaveLength(1);
    reader.flush();
    expect(seen).toHaveLength(2);
    expect(seen[0]).toMatchObject({ id: "step-9", status: "interrupted", statusReason: "session_interrupted", outputState: "uncollected" });
    expect(seen[1]).toMatchObject({ id: "step-10", status: "success", exitCode: 0, outputState: "empty" });
  });

  it("keeps Claude thinking blocks and Antigravity thought steps out of the log", () => {
    const claudeEvents = toolEventsIn(
      {
        type: "assistant",
        message: {
          id: "msg_1",
          content: [
            { type: "thinking", thinking: "Let's inspect mcp.ts first.\nCheck all registered tools." },
            { type: "tool_use", id: "tu_1", name: "Read", input: { file_path: "/w/apps/server/src/mcp.ts" } },
          ],
        },
      },
      "/w",
    );
    expect(claudeEvents).toHaveLength(1);
    expect(claudeEvents[0]).toMatchObject({ id: "tu_1", name: "Read", status: "running" });

    const agyEvents = toolEventsIn(
      {
        event: "step_update",
        step_update: {
          step_index: 2,
          step_type: "thought",
          state: "ACTIVE",
          thought: "Checking chat streaming pipeline",
        },
      },
      "/w",
    );
    expect(agyEvents).toEqual([]);
  });

  it("publishes explicit Codex commentary immediately and identifies wrapped commands", () => {
    const out: ToolActivityUpdate[] = [];
    const read = watchToolStream("/w", (u) => u && out.push(u));
    read(Buffer.from(lines({ type: "item.completed", item: { type: "agent_message", phase: "commentary", id: "a", text: "Checking tests" } }) + "\n"));
    expect(out[0]).toMatchObject({ id: "said-1", output: "Checking tests" });
    read(Buffer.from(lines({ type: "item.started", item: { type: "command_execution", id: "b", command: "/bin/zsh -lc 'pnpm test'" } }) + "\n"));
    read.flush();
    expect(out.map((u) => u.what)).toEqual(["Checking tests", "pnpm"]);
  });

  it("keeps Claude Code public progress and tool events in order and leaves the final reply separate", () => {
    const out: ToolActivityUpdate[] = [];
    const read = watchToolStream("/w", (u) => u && out.push(u));
    const assistant = (id: string, content: object[]) => ({ type: "assistant", message: { id, content } });
    const progress = (text: string) => ({ type: "text", text });
    const tool = (id: string) => ({ type: "tool_use", id, name: "Read", input: { file_path: `/w/${id}` } });
    const result = (id: string) => ({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] } });
    const stream = lines(
      assistant("a", [{ type: "thinking", thinking: "private" }, progress("Checking config"), tool("config")]), result("config"),
      assistant("b", [progress("Checking tests")]), assistant("b", [tool("tests")]), result("tests"),
      assistant("c", [progress("All done")]), { type: "result", result: "All done" },
    );
    read(Buffer.from(stream));
    read.flush();
    expect(out.map((u) => [u.id, u.status, u.what ?? ""])).toEqual([
      ["said-1", "success", "Checking config"], ["config", "running", "config"], ["config", "success", ""],
      ["said-2", "success", "Checking tests"], ["tests", "running", "tests"], ["tests", "success", ""],
    ]);
    expect(parseCliUsageAndOutput(asOneAnswer(stream)).text).toBe("All done");
  });

  it("shows every progress line Claude Code sends as a thinking update, and no other thinking", () => {
    const out: ToolActivityUpdate[] = [];
    const read = watchToolStream("/w", (u) => u && out.push(u));
    const assistant = (id: string, block: object, more: object = {}) => ({ type: "assistant", message: { id, content: [block] }, ...more });
    const thinking = (id: string, text: string, more: object = { thinking_display: "updates" }) => assistant(id, { type: "thinking", thinking: text, signature: "s" }, more);
    const tool = (id: string) => assistant(id, { type: "tool_use", id: `t-${id}`, name: "Read", input: { file_path: `/w/${id}` } });
    read(Buffer.from(lines(
      assistant("a", { type: "text", text: "先看截图。\n\n- [ ] 查清原因" }), tool("a"),
      thinking("b", ""), thinking("b", "找到原因，接下来修复。\n\n"), tool("b"),
      thinking("c", "Private summary", { thinking_display: "summarized" }), thinking("c", "Unmarked", {}), tool("c"),
      thinking("d", "A helper's own", { thinking_display: "updates", parent_tool_use_id: "t-c" }),
      assistant("e", { type: "text", text: "先说一句。" }), thinking("e", "测试通过，正在推送。"), tool("e"),
      assistant("f", { type: "text", text: "修好了。" }),
    )));
    read.flush();
    expect(out.filter((u) => u.id !== "plan").map((u) => (u.name === "Thinking" ? u.output : u.id))).toEqual([
      "先看截图。", "t-a", "找到原因，接下来修复。", "t-b", "t-c", "先说一句。", "测试通过，正在推送。", "t-e",
    ]);
  });

  it("shows a progress sentence with a live checklist before the next tool", () => {
    const body = "Checking files\n- [x] Inspect\n- [ ] Verify";
    for (const event of [
      { type: "assistant", message: { content: [{ type: "text", text: body }] } },
      { event: "step_update", step_update: { step_type: "agent_response", step_index: 2, text_delta: body } },
      { type: "message", role: "assistant", content: body },
      { type: "item.completed", item: { type: "agent_message", phase: "commentary", text: body } },
    ]) {
      const out: ToolActivityUpdate[] = [];
      const read = watchToolStream("/w", (u) => u && out.push(u));
      read(Buffer.from(JSON.stringify(event) + "\n"));
      expect(out).toHaveLength(2);
      expect(out[1]).toMatchObject({ name: "Thinking", output: "Checking files" });
    }
  });

  it("keeps Gemini progress separate from the answer and usage", () => {
    const stream = lines(
      { type: "init", session_id: "session-12345678" },
      { type: "message", role: "assistant", content: "Checking" },
      { type: "message", role: "assistant", content: " files" },
      { type: "tool_use", tool_name: "read_file", tool_id: "r1", parameters: { path: "a" } },
      { type: "tool_result", tool_id: "r1", status: "success", output: "ok" },
      { type: "message", role: "assistant", content: "Done" },
      { type: "result", status: "success", stats: { input_tokens: 12, cached: 8, output_tokens: 2 } },
    );
    const out: ToolActivityUpdate[] = [];
    const read = watchToolStream("/w", (u) => u && out.push(u));
    read(Buffer.from(stream));
    read.flush();
    expect(out.map((u) => u.status)).toEqual(["success", "running", "success"]);
    expect(out[0]?.output).toBe("Checking files");
    expect(parseCliUsageAndOutput(asOneAnswer(stream))).toMatchObject({ text: "Done", inputTokens: 4, outputTokens: 2 });
  });

  it("keeps Codex progress before commands without repeating the answer", () => {
    const out: ToolActivityUpdate[] = [];
    const read = watchToolStream("/w", (u) => u && out.push(u));
    for (const event of [
      { type: "item.completed", item: { type: "agent_message", id: "a", text: "Checking tests" } },
      { type: "item.started", item: { type: "command_execution", id: "b", command: "pnpm test" } },
      { type: "item.completed", item: { type: "agent_message", id: "c", text: "All passed" } },
    ]) read(Buffer.from(JSON.stringify(event) + "\n"));
    read.flush();
    expect(out.map((u) => u.name)).toEqual(["Thinking", "Bash"]);
    expect(out[0]?.output).toBe("Checking tests");
  });

  it("keeps Codex, Claude Code, and Grok progress interleaved with tools, and replay keeps the same ids", () => {
    const seen = (events: object[]) => {
      const out: ToolActivityUpdate[] = [];
      const read = watchToolStream("/w", (u) => u && out.push(u));
      for (const event of events) read(Buffer.from(`${JSON.stringify(event)}\n`));
      read.flush();
      return out.filter((u) => u.name === "Thinking" || u.status === "running").map((u) => `${u.name}:${u.id?.startsWith("said-") ? u.output : u.id}`);
    };
    expect(seen([
      { type: "item.completed", item: { type: "agent_message", id: "a", text: "进度A" } },
      { type: "item.started", item: { type: "command_execution", id: "ta", command: "echo a" } },
      { type: "item.completed", item: { type: "command_execution", id: "ta", command: "echo a", aggregated_output: "a", exit_code: 0, status: "completed" } },
      { type: "item.completed", item: { type: "agent_message", id: "b", text: "进度B" } },
      { type: "item.started", item: { type: "command_execution", id: "tb", command: "echo b" } },
    ])).toEqual(["Thinking:进度A", "Bash:ta", "Thinking:进度B", "Bash:tb"]);
    expect(seen([
      { type: "assistant", message: { id: "m1", content: [{ type: "text", text: "进度A" }], stop_reason: "tool_use" } },
      { type: "assistant", message: { id: "m1", content: [{ type: "tool_use", id: "ta", name: "Read", input: { file_path: "/w/a.ts" } }] } },
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "ta", content: "a" }] } },
      { type: "assistant", message: { id: "m2", content: [{ type: "text", text: "进度B" }], stop_reason: "tool_use" } },
      { type: "assistant", message: { id: "m2", content: [{ type: "tool_use", id: "tb", name: "Read", input: { file_path: "/w/b.ts" } }] } },
    ])).toEqual(["Thinking:进度A", "Read:ta", "Thinking:进度B", "Read:tb"]);
    expect(seen([
      { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "进度" }] } },
      { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "A" }] } },
      { type: "tool_call", subtype: "started", call_id: "ta", tool_call: { readToolCall: { args: { path: "/w/a.ts" } } } },
      { type: "tool_call", subtype: "completed", call_id: "ta", tool_call: { readToolCall: { args: { path: "/w/a.ts" }, result: { success: { content: "a" } } } } },
      { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "进度B" }] } },
      { type: "tool_call", subtype: "started", call_id: "tb", tool_call: { readToolCall: { args: { path: "/w/b.ts" } } } },
    ])).toEqual(["Thinking:进度A", "Read:ta", "Thinking:进度B", "Read:tb"]);
    const replay = [
      { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "进度A" }] } },
      { type: "tool_call", subtype: "started", call_id: "ta", tool_call: { readToolCall: { args: { path: "/w/a.ts" } } } },
    ];
    const first: ToolActivityUpdate[] = [];
    const second: ToolActivityUpdate[] = [];
    const feed = (bucket: ToolActivityUpdate[]) => {
      const read = watchToolStream("/w", (u) => u && bucket.push(u));
      for (const event of replay) read(Buffer.from(`${JSON.stringify(event)}\n`));
    };
    feed(first);
    feed(second);
    expect(first.map((u) => u.id)).toEqual(second.map((u) => u.id));
  });

  it("keeps repeated and prefix-overlapping thought deltas, snapshot updates, and replay ids", () => {
    const thoughts = (events: object[]) => {
      const out: ToolActivityUpdate[] = [];
      const read = watchToolStream("/w", (u) => u && out.push(u));
      for (const event of events) read(Buffer.from(`${JSON.stringify(event)}\n`));
      read.flush();
      return out.filter((u) => u.name === "Thinking" || u.status === "running");
    };
    const delta = (step_index: number, text_delta: string) => ({ event: "step_update", step_update: { step_index, step_type: "agent_response", text_delta } });
    const tool = (step_index: number, path: string) => ({ event: "step_update", step_update: { step_index, step_type: "tool", state: "ACTIVE", tool_name: "read_file", tool_info: { parameters: { Path: path } } } });
    expect(thoughts([delta(1, "哈"), delta(1, "哈"), tool(2, "/w/a.ts")]).map((u) => u.output ?? u.id)).toEqual(["哈哈", "step-2"]);
    expect(thoughts([delta(1, "思考"), delta(1, "思"), tool(2, "/w/a.ts")])[0]?.output).toBe("思考思");
    expect(thoughts([delta(1, "哈"), delta(1, "哈"), delta(1, "哈"), tool(2, "/w/a.ts")])[0]?.output).toBe("哈哈哈");
    expect(thoughts([
      { type: "assistant", message: { id: "m1", content: [{ type: "text", text: "进度" }] } },
      { type: "assistant", message: { id: "m1", content: [{ type: "text", text: "进度A" }] } },
      { type: "assistant", message: { id: "m1", content: [{ type: "tool_use", id: "ta", name: "Read", input: { file_path: "/w/a.ts" } }] } },
    ]).map((u) => u.output ?? u.id)).toEqual(["进度A", "ta"]);
    expect(thoughts([
      { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "哈" }] }, timestamp_ms: 1 },
      { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "哈" }] }, timestamp_ms: 1 },
      { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "哈哈" }] }, timestamp_ms: 2 },
      { type: "tool_call", subtype: "started", call_id: "ta", tool_call: { readToolCall: { args: { path: "/w/a.ts" } } } },
      { type: "tool_call", subtype: "completed", call_id: "ta", tool_call: { readToolCall: { args: { path: "/w/a.ts" }, result: { success: { content: "a" } } } } },
      { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "哈" }] }, timestamp_ms: 3 },
      { type: "tool_call", subtype: "started", call_id: "tb", tool_call: { readToolCall: { args: { path: "/w/b.ts" } } } },
    ]).map((u) => `${u.name}:${u.name === "Thinking" ? u.output : u.id}`)).toEqual(["Thinking:哈哈", "Read:ta", "Thinking:哈", "Read:tb"]);
    const replay = [delta(1, "哈"), delta(1, "哈"), tool(2, "/w/a.ts")];
    const once = thoughts(replay);
    const twice = thoughts(replay);
    expect(once.map((u) => u.id)).toEqual(twice.map((u) => u.id));
    expect(once[0]?.output).toBe("哈哈");
  });

  it("keeps a later Grok sentence after a checklist, and does not repeat the plan", () => {
    const opening = "我先看你发的截图。";
    const later = "截图里你的提问被中断了。";
    const checklist = "- [ ] 查看截图与当前仓库状态\n- [ ] 确认五项失败测试及原因\n- [ ] 查清交接为何耗时、问题出在哪\n- [ ] 用中文说明结论";
    const whole = `${opening}\n${checklist}`;
    const out: ToolActivityUpdate[] = [];
    const read = watchToolStream("/w", (u) => u && out.push(u));
    for (const event of [
      { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: opening }] }, timestamp_ms: 1 },
      { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: whole }] }, timestamp_ms: 2 },
      { type: "tool_call", subtype: "started", call_id: "ta", tool_call: { readToolCall: { args: { path: "/w/a.ts" } } } },
      { type: "tool_call", subtype: "completed", call_id: "ta", tool_call: { readToolCall: { args: { path: "/w/a.ts" }, result: { success: { content: "a" } } } } },
      { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: later }] }, timestamp_ms: 3 },
      { type: "tool_call", subtype: "started", call_id: "tb", tool_call: { readToolCall: { args: { path: "/w/b.ts" } } } },
    ]) read(Buffer.from(`${JSON.stringify(event)}\n`));
    read.flush();
    const thoughts = out.filter((u) => u.name === "Thinking").map((u) => u.output);
    expect(thoughts).toEqual([opening, later]);
    const plans = out.filter((u) => u.steps);
    expect(plans.at(-1)?.steps?.map((s) => s.title)).toEqual([
      "查看截图与当前仓库状态",
      "确认五项失败测试及原因",
      "查清交接为何耗时、问题出在哪",
      "用中文说明结论",
    ]);
  });

  it("does not treat Grok result usage as context occupancy after tool calls", () => {
    const grok = lines(
      { type: "thinking", subtype: "delta", text: "plan" },
      { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "开始" }] }, timestamp_ms: 1 },
      { type: "tool_call", subtype: "started", call_id: "call-1", tool_call: { shellToolCall: { args: { command: "echo ok" } } } },
      { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "检查完成。" }] } },
      { type: "result", subtype: "success", result: "开始检查完成。", usage: { inputTokens: 2_367_217, outputTokens: 40 } },
    );
    const parsed = parseCliUsageAndOutput(asOneAnswer(grok), () => 500_000);
    expect(parsed.text).toBe("检查完成。");
    expect(parsed.inputTokens).toBe(2_367_217);
    expect(parsed.contextTokens).toBeUndefined();
    expect(parsed.cumulativeUsageOnly).toBe(true);
    const resolved = resolveCliContext("grok-build", asOneAnswer(grok), { fallbackModel: "grok-4.7" });
    expect(resolved.contextTokens).toBeUndefined();
    expect(resolved.cumulativeUsageOnly).toBe(true);
    const progress: RunProgress[] = [];
    const watcher = watchRun((p) => progress.push(p));
    watcher(Buffer.from(`${grok}\n`));
    expect(progress.some((p) => (p.contextTokens ?? 0) > 500_000)).toBe(false);
  });

  it("keeps thinking deltas and Codex reasoning out while parsing Codex --json tool events", () => {
    const out: ToolActivityUpdate[] = [];
    const reader = watchToolStream("/w", (u) => u && out.push(u));
    reader(
      Buffer.from(
        [
          // Antigravity streaming thought_delta across chunks
          JSON.stringify({ event: "step_update", step_update: { step_index: 5, step_type: "thinking", state: "ACTIVE", thought_delta: "Step 1: inspect " } }),
          JSON.stringify({ event: "step_update", step_update: { step_index: 5, step_type: "thinking", state: "DONE", thought_delta: "adapters.ts" } }),
          // Claude Code stream_event thinking_delta
          JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Checking SSE " } } }),
          JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "broadcast." } } }),
          JSON.stringify({ type: "stream_event", event: { type: "content_block_stop", index: 0 } }),
          // Codex --json reasoning + command_execution + file_change
          JSON.stringify({ type: "item.started", item: { id: "rs_1", type: "reasoning", text: "Check git diff first" } }),
          JSON.stringify({ type: "item.completed", item: { id: "rs_1", type: "reasoning", text: "Check git diff first\nThen run tests" } }),
          JSON.stringify({ type: "item.started", item: { id: "cmd_1", type: "command_execution", command: "pnpm test" } }),
          JSON.stringify({ type: "item.completed", item: { id: "cmd_1", type: "command_execution", command: "pnpm test", aggregated_output: "All passed", exit_code: 0, status: "completed" } }),
          JSON.stringify({ type: "item.completed", item: { id: "fc_1", type: "file_change", changes: [{ path: "/w/src/a.ts", kind: "update" }], status: "completed" } }),
        ].join("\n") + "\n",
      ),
    );
    expect(out.some((u) => u.name === "Thinking" || u.id?.startsWith("think"))).toBe(false);
    const codexCmd = out.filter((u) => u.id === "cmd_1").at(-1);
    expect(codexCmd).toMatchObject({ name: "Bash", status: "success", exitCode: 0, output: "All passed" });
    const codexEdit = out.find((u) => u.id === "fc_1");
    expect(codexEdit).toMatchObject({ name: "Edit", what: "src/a.ts", status: "success" });
  });

  it("keeps Antigravity reasoning deltas and top-level thinking events out of the log", () => {
    const streamed: ToolActivityUpdate[] = [];
    const reader = watchToolStream("/w", (u) => u && streamed.push(u));
    reader(
      Buffer.from(
        [
          JSON.stringify({ event: "step_update", step_update: { step_index: 4, step_type: "agent_response", state: "ACTIVE", reasoning_delta: "Checking diff " } }),
          JSON.stringify({ event: "step_update", step_update: { step_index: 4, step_type: "agent_response", state: "DONE", reasoning_delta: "fallback" } }),
          JSON.stringify({ type: "thinking", id: "think-top-1", state: "DONE", reasoning: "Top-level thought text" }),
        ].join("\n") + "\n",
      ),
    );
    reader.flush();
    expect(streamed).toEqual([]);
  });
});

describe("the plan of a run", () => {
  const seen = (events: object[]) => {
    const out: ToolActivityUpdate[] = [];
    const watch = watchToolStream("/w", (tool) => tool && out.push(tool));
    for (const e of events) watch(Buffer.from(`${JSON.stringify(e)}\n`));
    return out;
  };
  it("comes from the plan tool of the agent, not from how many tools it used", () => {
    const [plan] = seen([
      { type: "assistant", message: { id: "m", content: [{ type: "tool_use", id: "t", name: "TodoWrite", input: { todos: [{ content: "Read", status: "completed" }, { content: "Write", status: "in_progress" }, { content: "Test", status: "pending" }] } }] } },
    ]);
    expect(plan).toMatchObject({ id: "plan", steps: [{ title: "Read", status: "done" }, { title: "Write", status: "running" }, { title: "Test", status: "pending" }] });
  });
  it("or from a checklist Antigravity writes in pieces; what it says between tools is a thought", () => {
    const say = (text_delta: string) => ({ event: "step_update", step_update: { step_index: 1, step_type: "agent_response", state: "ACTIVE", text_delta } });
    const out = seen([say("先看代码\n- [x] 读代码\n- [ ] 改代"), say("码\n- [ ] 测试\n"), { event: "step_update", step_update: { step_index: 2, step_type: "tool", state: "ACTIVE", tool_name: "run_command", tool_info: { parameters: { CommandLine: "ls" } } } }]);
    expect(out.filter((u) => u.id === "plan").at(-1)!.steps).toEqual([
      { title: "读代码", status: "done" },
      { title: "改代码", status: "running" },
      { title: "测试", status: "pending" },
    ]);
    expect(out.filter((u) => u.id !== "plan")).toMatchObject([{ name: "Thinking", output: "先看代码" }, { name: "run_command", status: "running" }]);
  });

  it("normalizes agy tool_call steps and keeps reasoning deltas out", () => {
    const out: ToolActivityUpdate[] = [];
    const reader = watchToolStream("/w", (u) => u && out.push(u));
    reader(
      Buffer.from(
        [
          JSON.stringify({ event: "step_update", step_update: { step_index: 6, step_type: "agent_response", state: "ACTIVE", reasoning_delta: "Checking runner flush" } }),
          JSON.stringify({ event: "step_update", step_update: { step_index: 6, step_type: "agent_response", state: "DONE" } }),
          JSON.stringify({ event: "step_update", step_update: { step_index: 7, step_type: "TOOL_CALL", state: "ACTIVE", tool_info: { name: "read_file", parameters: { Path: "/w/a.ts" } } } }),
        ].join("\n") + "\n",
      ),
    );
    expect(out.some((u) => u.id === "think-step-6")).toBe(false);
    expect(out.find((u) => u.id === "step-7")).toMatchObject({ name: "read_file", what: "a.ts", status: "running" });
  });
});

describe("real-time activity flush throttling and serialization", () => {
  it("flushes task tool starts, thinking updates, and in-flight follow-ups promptly without waiting 45s", async () => {
    const posts: { tools: { id?: string; name: string; status?: string }[]; last: boolean }[] = [];
    let releaseFirst: (() => void) | null = null;
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { tools: { id?: string; name: string; status?: string }[]; last: boolean };
        posts.push(body);
        const reply = () => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
        };
        // Hold the first POST in-flight briefly so we can verify follow-up dirty events are never dropped
        if (posts.length === 1) releaseFirst = reply;
        else reply();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    try {
      const runner = new AgentRunner({
        baseUrl: `http://127.0.0.1:${port}`,
        agentToken: "nta_test",
        kind: "antigravity",
        repoDir: process.cwd(),
        activityIntervalMs: 45_000,
      });
      const follow = (
        runner as unknown as {
          followActivity: (
            taskUrl: string,
            wt: { worktreePath: string; branch: string; baseCommit: string },
            meta: { taskId: string; parentTaskId: null; agentId: string; agentName: string; parentAgentId: null },
          ) => { seen: (t: ToolActivityUpdate | null) => void; stop: () => Promise<void> };
        }
      ).followActivity(
        "/spaces/s1/agents/tasks/t1",
        { worktreePath: process.cwd(), branch: "develop", baseCommit: "" },
        { taskId: "t1", parentTaskId: null, agentId: "a1", agentName: "agy", parentAgentId: null },
      );

      // 1. First tool start flushes immediately (0ms, not 45s)
      follow.seen({ id: "step-1", name: "read_file", what: "activity.ts", status: "running" });
      await vi.waitFor(() => expect(posts).toHaveLength(1), { timeout: 1000 });
      expect(posts[0]!.tools).toMatchObject([{ id: expect.stringMatching(/^step-1-/), name: "read_file", status: "running" }]);

      // 2. While first POST is still in-flight, tool finishes and Thinking starts -> must NOT be dropped
      follow.seen({ id: "step-1", name: "read_file", what: "activity.ts", status: "success", output: "ok" });
      follow.seen({ id: "think-2", name: "Thinking", what: "Next step", status: "running", output: "Next step" });
      follow.seen({ id: "plan", name: "Plan", what: "Build", steps: [{ title: "Build", status: "done" }] });
      releaseFirst!();

      // Wait just past the 400ms coalesce window (way less than 45_000ms)
      await new Promise((r) => setTimeout(r, 500));
      expect(posts.length).toBeGreaterThanOrEqual(2);
      const sentAfterFirst = posts.slice(1).flatMap((p) => p.tools);
      expect(sentAfterFirst).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: posts[0]!.tools[0]!.id, status: "success" }),
          expect.objectContaining({ name: "Plan", output: "[x] Build" }),
          expect.objectContaining({ id: expect.stringMatching(/^think-2-/), name: "Thinking", status: "running" }),
        ]),
      );

      await follow.stop();
      expect(posts.at(-1)?.last).toBe(true);
    } finally {
      server.close();
    }
  });

  it("serializes chat live activity flushes so in-flight updates never overtake the final last=true snapshot", async () => {
    const activityOrder: { last: boolean; messageId?: string; tools: { id?: string; name: string; status?: string }[] }[] = [];
    let releaseFirstActivity: (() => void) | null = null;
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
        const sendJson = (obj: unknown) => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(obj));
        };
        if (req.url?.endsWith("/activity")) {
          activityOrder.push(body as (typeof activityOrder)[number]);
          if (activityOrder.length === 1) {
            releaseFirstActivity = () => sendJson({ ok: true });
            return;
          }
          return sendJson({ ok: true });
        }
        if (req.url?.endsWith("/messages")) {
          return sendJson({ message: { id: "reply-1", seq: 2 } });
        }
        sendJson({ ok: true });
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    try {
      const runner = new AgentRunner({
        baseUrl: `http://127.0.0.1:${port}`,
        agentToken: "nta_test",
        kind: "antigravity",
        repoDir: process.cwd(),
        answerer: async (input) => {
          if (input.prompt?.includes("Name the conversation")) return { text: "Chat", tokensUsed: 0, costCentsUsed: 0 };
          // Emit tool start -> triggers immediate leading-edge flush (held in-flight)
          input.onActivity?.({ id: "step-1", name: "read_file", what: "a.ts", status: "running" });
          await new Promise((r) => setTimeout(r, 30));
          // Emit tool completion while first POST is still in-flight, then finish turn immediately
          input.onActivity?.({ id: "step-1", name: "read_file", what: "a.ts", status: "success", output: "done" });
          setTimeout(() => releaseFirstActivity?.(), 40);
          return { text: "All set.", tokensUsed: 0, costCentsUsed: 0 };
        },
      });
      const msg = {
        id: "m1",
        seq: 1,
        threadId: "chat:c1",
        spaceId: "s1",
        fromType: "human",
        senderName: "Carlos",
        body: "check",
        kind: "message",
        createdAt: new Date().toISOString(),
        mentions: [],
        readBy: [],
      };
      const ctx = {
        chat: { id: "c1", spaceId: "s1", projectId: null, title: "Chat", summary: "", summarySeq: 0, model: "", effort: "" },
        rules: "",
        team: [],
        tasks: [],
        memory: [],
        messages: [{ id: "m1", seq: 1, fromType: "human", senderName: "Carlos", body: "check" }],
      };
      const me = { id: "a1", name: "agy", kind: "antigravity", duty: "", model: "", effort: "", capabilities: [] };
      await (
        runner as unknown as {
          answerTogether: (s: string, b: unknown[], c: unknown, r: () => Promise<unknown>, m: unknown, sig: AbortSignal) => Promise<void>;
        }
      ).answerTogether("s1", [msg], ctx, async () => ctx, me, new AbortController().signal);

      expect(activityOrder.length).toBeGreaterThanOrEqual(2);
      expect(activityOrder[0]).toMatchObject({ last: false, tools: [{ id: "step-1", status: "running" }] });
      expect(activityOrder.at(-1)).toMatchObject({ last: true, messageId: "reply-1", tools: [{ id: "step-1", status: "success" }] });
    } finally {
      server.close();
    }
  });

  it("keeps reporting chat tools after a plan-tool completion arrives without a name", async () => {
    const posts: { last: boolean; tools: { id?: string; name: string; status?: string }[] }[] = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
        const sendJson = (obj: unknown) => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(obj));
        };
        if (req.url?.endsWith("/activity")) {
          const tools = Array.isArray(body.tools) ? (body.tools as { name?: string }[]) : [];
          if (tools.some((tool) => !String(tool.name ?? "").trim())) {
            res.writeHead(400, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "invalid_input", message: "tools.0.name" }));
            return;
          }
          posts.push(body as (typeof posts)[number]);
          return sendJson({ ok: true });
        }
        if (req.url?.endsWith("/messages")) return sendJson({ message: { id: "reply-plan", seq: 2 } });
        sendJson({ ok: true });
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    try {
      const runner = new AgentRunner({
        baseUrl: `http://127.0.0.1:${port}`,
        agentToken: "nta_test",
        kind: "grok-build",
        repoDir: process.cwd(),
        answerer: async (input) => {
          if (input.prompt?.includes("Name the conversation")) return { text: "Chat", tokensUsed: 0, costCentsUsed: 0 };
          input.onActivity?.({ id: "plan", name: "Plan", what: "读文件", status: "running" });
          input.onActivity?.({ id: "call-todo", name: "", what: "", status: "success", output: "ok" });
          input.onActivity?.({ id: "call-read", name: "Read", what: "package.json", status: "running" });
          input.onActivity?.({ id: "call-read", name: "", what: "", status: "success", output: "{}" });
          return { text: "done", tokensUsed: 0, costCentsUsed: 0 };
        },
      });
      const msg = {
        id: "m-plan",
        seq: 1,
        threadId: "chat:c-plan",
        spaceId: "s1",
        fromType: "human",
        senderName: "Carlos",
        body: "check",
        kind: "message",
        createdAt: new Date().toISOString(),
        mentions: [],
        readBy: [],
      };
      const ctx = {
        chat: { id: "c-plan", spaceId: "s1", projectId: null, title: "Chat", summary: "", summarySeq: 0, model: "", effort: "" },
        rules: "",
        team: [],
        tasks: [],
        memory: [],
        messages: [{ id: "m-plan", seq: 1, fromType: "human", senderName: "Carlos", body: "check" }],
      };
      const me = { id: "a1", name: "gb", kind: "grok-build", duty: "", model: "", effort: "", capabilities: [] };
      await (
        runner as unknown as {
          answerTogether: (s: string, b: unknown[], c: unknown, r: () => Promise<unknown>, m: unknown, sig: AbortSignal) => Promise<void>;
        }
      ).answerTogether("s1", [msg], ctx, async () => ctx, me, new AbortController().signal);

      expect(posts.some((post) => post.tools.some((tool) => tool.id === "call-read" && tool.name === "Read"))).toBe(true);
      expect(posts.at(-1)).toMatchObject({ last: true, messageId: "reply-plan" });
      expect(posts.at(-1)?.tools.some((tool) => !tool.name.trim())).toBe(false);
      expect(posts.at(-1)?.tools.find((tool) => tool.id === "call-read")).toMatchObject({ name: "Read", status: "success" });
    } finally {
      server.close();
    }
  });

  it("marks raw stdout liveness as substantive=false while advancing progressAt on real tool updates and retrying after 503 disconnect", async () => {
    const posts: { substantive?: boolean; progressAt?: string; tools: { id?: string; name: string }[]; last: boolean }[] = [];
    let failNext = false;
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        if (failNext) {
          failNext = false;
          res.writeHead(503, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "unavailable" }));
          return;
        }
        posts.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    try {
      const runner = new AgentRunner({
        baseUrl: `http://127.0.0.1:${port}`,
        agentToken: "nta_test",
        kind: "antigravity",
        repoDir: process.cwd(),
        activityIntervalMs: 80,
      });
      const follow = (
        runner as unknown as {
          followActivity: (
            taskUrl: string,
            wt: { worktreePath: string; branch: string; baseCommit: string },
            meta: { taskId: string; parentTaskId: null; agentId: string; agentName: string; parentAgentId: null },
          ) => { seen: (t: ToolActivityUpdate | null) => void; stop: () => Promise<void> };
        }
      ).followActivity(
        "/spaces/s1/agents/tasks/t1",
        { worktreePath: process.cwd(), branch: "develop", baseCommit: "" },
        { taskId: "t1", parentTaskId: null, agentId: "a1", agentName: "agy", parentAgentId: null },
      );

      // 1. Raw stdout liveness (null) produces a heartbeat-only payload without progressAt.
      follow.seen(null);
      await new Promise((r) => setTimeout(r, 120));
      expect(posts.length).toBeGreaterThanOrEqual(1);
      expect(posts[0]).toMatchObject({ substantive: false, tools: [] });
      expect(posts[0]!.progressAt).toBeUndefined();

      // 2. Real tool progress fails transiently with 503 -> re-queued and delivered on retry with substantive=true & progressAt.
      failNext = true;
      follow.seen({ id: "step-9", name: "read_file", what: "runner.ts", status: "running" });
      await new Promise((r) => setTimeout(r, 220));
      const realPost = posts.find((p) => p.tools.some((t) => t.id?.startsWith("step-9-")));
      expect(realPost).toBeTruthy();
      expect(realPost!.substantive).toBe(true);
      expect(typeof realPost!.progressAt).toBe("string");

      await follow.stop();
    } finally {
      server.close();
    }
  });

  it("extracts latest-turn context window occupancy and model limit across Claude Code, Antigravity, Gemini, and Codex without guessing unknown models", () => {
    // 1. Claude Code stream-json: last top-level assistant usage (excludes subagent & cumulative result.usage) + modelUsage.contextWindow
    const claudeStream = asOneAnswer(
      lines(
        { type: "system", subtype: "init", session_id: "s-ctx-1", model: "claude-opus-4-6" },
        { type: "assistant", message: { id: "m1", usage: { input_tokens: 1200, cache_read_input_tokens: 20_000, cache_creation_input_tokens: 1000, output_tokens: 200 }, content: [] } },
        { type: "assistant", parent_tool_use_id: "sub-1", message: { id: "m_sub", usage: { input_tokens: 99_999, cache_read_input_tokens: 80_000, output_tokens: 50 }, content: [] } },
        { type: "assistant", message: { id: "m2", usage: { input_tokens: 800, cache_read_input_tokens: 45_000, cache_creation_input_tokens: 4200, output_tokens: 300 }, content: [] } },
        {
          type: "result",
          result: "done",
          usage: { input_tokens: 2000, cache_read_input_tokens: 65_000, cache_creation_input_tokens: 5200, output_tokens: 500 },
          modelUsage: { "claude-opus-4-6": { inputTokens: 2000, cacheReadInputTokens: 65_000, outputTokens: 500, contextWindow: 1_000_000 } },
        },
      ),
    );
    expect(parseCliUsageAndOutput(claudeStream)).toMatchObject({
      text: "done",
      model: "claude-opus-4-6",
      contextTokens: 50_000,
      contextLimit: 1_000_000,
    });

    // 2. Antigravity stream-json: last step_update usage + known Gemini model limit
    const agyStream = asOneAnswer(
      lines(
        { event: "init", conversation_id: "c-ctx-1", init: { model: "gemini-3.5-pro" } },
        { event: "step_update", step_update: { step_index: 1, usage: { input_tokens: 12_000, output_tokens: 100, total_tokens: 12_100 } } },
        { event: "step_update", step_update: { step_index: 2, usage: { input_tokens: 34_500, cached_input_tokens: 20_000, output_tokens: 250, total_tokens: 34_750 } } },
        { event: "result", result: { status: "SUCCESS", response: "ok", usage: { input_tokens: 46_500, output_tokens: 350, total_tokens: 46_850 }, conversation_id: "c-ctx-1" } },
      ),
    );
    expect(parseCliUsageAndOutput(agyStream)).toMatchObject({
      text: "ok",
      model: "gemini-3.5-pro",
      contextLimit: 1_000_000,
      cumulativeUsageOnly: true,
    });
    expect(parseCliUsageAndOutput(agyStream).contextTokens).toBeUndefined();

    // 2b. Antigravity stream-json without step_update usage: result.usage alone is not full cached context occupancy
    const agyResultOnly = asOneAnswer(
      lines(
        { event: "init", conversation_id: "c-ctx-2", init: { model: "gemini-3.5-pro" } },
        { event: "result", result: { status: "SUCCESS", response: "ok", usage: { input_tokens: 2_229, output_tokens: 120, total_tokens: 2_349 }, conversation_id: "c-ctx-2" } },
      ),
    );
    const parsedAgyResultOnly = parseCliUsageAndOutput(agyResultOnly);
    expect(parsedAgyResultOnly.contextTokens).toBeUndefined();
    expect(parsedAgyResultOnly.cumulativeUsageOnly).toBe(true);

    // 3. Codex --json: input_tokens already includes cached_input_tokens (no double count) + known GPT-5 limit
    const codexStream = asOneAnswer(
      lines(
        { type: "thread.started", thread_id: "t-ctx-1", model: "gpt-5-codex" },
        { type: "item.completed", item: { type: "agent_message", text: "fixed" } },
        { type: "turn.completed", usage: { input_tokens: 64_000, cached_input_tokens: 50_000, output_tokens: 400, total_tokens: 64_400 } },
      ),
    );
    expect(parseCliUsageAndOutput(codexStream)).toMatchObject({
      text: "fixed",
      model: "gpt-5-codex",
      contextTokens: 64_000,
      contextLimit: 400_000,
    });

    // 4. Unknown model: reports real contextTokens, NEVER guesses a fake contextLimit
    const unknownStream = asOneAnswer(
      lines(
        { event: "init", conversation_id: "c-ctx-2", init: { model: "custom-local-llm-v9" } },
        { event: "result", result: { status: "SUCCESS", response: "hi", usage: { input_tokens: 18_500, context_tokens: 18_500, output_tokens: 120, total_tokens: 18_620 }, conversation_id: "c-ctx-2" } },
      ),
    );
    const parsedUnknown = parseCliUsageAndOutput(unknownStream);
    expect(parsedUnknown.contextTokens).toBe(18_500);
    expect(parsedUnknown.contextLimit).toBeUndefined();
  });

  it("extracts real Codex GPT-6 model_context_window and latest-turn last_token_usage without impersonating cumulative multi-tool usage", () => {
    // 1. Nested Codex event_msg token_count: uses last_token_usage (48K), NOT cumulative total_token_usage (336.2K), and reads model_context_window (258.4K)
    const codexNestedStream = asOneAnswer(
      lines(
        { type: "thread.started", thread_id: "thr-gpt6-1" },
        { type: "turn_context", payload: { model: "gpt-6.3-astra" } },
        { type: "item.completed", item: { type: "command_execution", command: "pnpm test", exit_code: 0 } },
        {
          type: "event_msg",
          payload: {
            type: "token_count",
            info: {
              model_context_window: 258_400,
              last_token_usage: { input_tokens: 48_000, cached_input_tokens: 40_000, output_tokens: 600, total_tokens: 48_600 },
              total_token_usage: { input_tokens: 336_200, cached_input_tokens: 300_000, output_tokens: 4_100, total_tokens: 340_300 },
            },
          },
        },
        { type: "item.completed", item: { type: "agent_message", text: "all fixed" } },
        { type: "turn.completed", usage: { input_tokens: 336_200, cached_input_tokens: 300_000, output_tokens: 4_100, total_tokens: 340_300 } },
      ),
    );
    expect(parseCliUsageAndOutput(codexNestedStream)).toMatchObject({
      text: "all fixed",
      model: "gpt-6.3-astra",
      contextTokens: 48_000,
      contextLimit: 258_400,
    });

    // 2. Multi-tool Codex exec --json WITHOUT token_count in stdout: never passes cumulative 336.2K off as single-turn contextTokens
    const codexMultiToolCumulativeOnly = asOneAnswer(
      lines(
        { type: "thread.started", thread_id: "thr-gpt6-2", model: "gpt-6.3-astra" },
        { type: "item.completed", item: { type: "command_execution", command: "git status", exit_code: 0 } },
        { type: "item.completed", item: { type: "agent_message", text: "done" } },
        { type: "turn.completed", usage: { input_tokens: 336_200, cached_input_tokens: 300_000, output_tokens: 4_100, total_tokens: 340_300 } },
      ),
    );
    const parsedMulti = parseCliUsageAndOutput(codexMultiToolCumulativeOnly);
    expect(parsedMulti.text).toBe("done");
    expect(parsedMulti.tokensUsed).toBeGreaterThan(0);
    expect(parsedMulti.contextTokens).toBeUndefined();
    expect(parsedMulti.contextLimit).toBeUndefined();

    // 3. watchRun handles nested Codex token_count + turn_context and ignores cumulative turn.completed contextTokens after tool calls
    const progress: RunProgress[] = [];
    const watcher = watchRun((p) => progress.push(p));
    for (const ev of [
      { type: "thread.started", thread_id: "thr-gpt6-3" },
      { type: "turn_context", payload: { model: "gpt-6.2-sol" } },
      { type: "item.started", item: { type: "command_execution" } },
      {
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            model_context_window: 475_000,
            last_token_usage: { input_tokens: 61_500, cached_input_tokens: 55_000, output_tokens: 300, total_tokens: 61_800 },
            total_token_usage: { input_tokens: 240_000, cached_input_tokens: 210_000, output_tokens: 2_000, total_tokens: 242_000 },
          },
        },
      },
      { type: "turn.completed", usage: { input_tokens: 240_000, cached_input_tokens: 210_000, output_tokens: 2_000, total_tokens: 242_000 } },
    ]) {
      watcher(Buffer.from(`${JSON.stringify(ev)}\n`));
    }
    expect(progress.find((p) => p.model === "gpt-6.2-sol")).toBeTruthy();
    expect(progress.find((p) => p.contextTokens === 61_500 && p.contextLimit === 475_000)).toBeTruthy();
    // Final turn.completed must NOT overwrite contextTokens with cumulative 240,000
    expect(progress.at(-1)?.contextTokens).toBeUndefined();

    // 4. Direct helper edge cases: total_token_usage alone never returns as contextTokens; effective_context_window_percent is applied
    expect(readContextTokens({ info: { total_token_usage: { input_tokens: 336_200 } } })).toBe(0);
    expect(readContextLimit({ payload: { info: { model_context_window: 258_400 } } })).toBe(258_400);
    expect(effectiveContextWindow(272_000, 95)).toBe(258_400);
    expect(effectiveContextWindow(500_000, 95)).toBe(475_000);

    // 5. Gemini CLI multi-tool stream without per-message usage does NOT treat cumulative stats.input_tokens as contextTokens
    const geminiMulti = asOneAnswer(
      lines(
        { type: "init", session_id: "gem-1", model: "gemini-2.5-pro" },
        { type: "tool_use", tool_id: "t1", tool_name: "read_file", parameters: { path: "a.ts" } },
        { type: "tool_result", tool_id: "t1", output: "ok" },
        { type: "message", role: "assistant", content: "checked" },
        { type: "result", status: "success", stats: { input_tokens: 320_000, cached: 250_000, output_tokens: 1_200, total_tokens: 321_200, tool_calls: 3 } },
      ),
    );
    const parsedGem = parseCliUsageAndOutput(geminiMulti);
    expect(parsedGem.contextLimit).toBe(1_000_000);
    expect(parsedGem.contextTokens).toBeUndefined();
  });

  it("reads trusted Codex local model metadata (codex debug models, models_cache.json, config.toml) and session rollout token_count", () => {
    const models = codexModels(
      JSON.stringify({
        models: [
          { slug: "gpt-6.3-astra", visibility: "list", context_window: 272_000, effective_context_window_percent: 95, supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }] },
          { slug: "gpt-6.2-sol", visibility: "list", context_window: 500_000, effective_context_window_percent: 95, supported_reasoning_levels: [{ effort: "medium" }] },
          { slug: "hidden-exp", visibility: "hide", context_window: 272_000 },
        ],
      }),
    );
    expect(models).toEqual([
      { id: "gpt-6.3-astra", efforts: ["low", "high"], contextWindow: 258_400 },
      { id: "gpt-6.2-sol", efforts: ["medium"], contextWindow: 475_000 },
    ]);

    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "nootion-codex-meta-"));
    try {
      const codexDir = path.join(tmpHome, ".codex");
      const sessionsDir = path.join(codexDir, "sessions", "2026", "12", "31");
      fs.mkdirSync(sessionsDir, { recursive: true });
      fs.writeFileSync(
        path.join(codexDir, "models_cache.json"),
        JSON.stringify({
          models: [
            { slug: "gpt-6.3-astra", context_window: 272_000, effective_context_window_percent: 95 },
            { slug: "gpt-6.2-sol", context_window: 500_000, effective_context_window_percent: 95 },
          ],
        }),
      );
      expect(readLocalCodexModelContextLimit("gpt-6.3-astra", tmpHome, {})).toBe(258_400);
      expect(readLocalCodexModelContextLimit("gpt-6.2-sol", tmpHome, {})).toBe(475_000);
      expect(readLocalCodexModelContextLimit("unknown-future-gpt", tmpHome, {})).toBeNull();

      // Explicit config.toml override takes priority
      fs.writeFileSync(path.join(codexDir, "config.toml"), 'model = "gpt-6.3-astra"\nmodel_context_window = 200000\n');
      expect(readLocalCodexModelContextLimit("gpt-6.3-astra", tmpHome, {})).toBe(200_000);

      // Session rollout matching threadId provides real last_token_usage + model_context_window + turn_context model
      const threadId = "019b7a2c-9999-7777-8888-abcdef123456";
      fs.writeFileSync(
        path.join(sessionsDir, `rollout-2026-12-31T17-00-00-${threadId}.jsonl`),
        lines(
          { type: "turn_context", payload: { model: "gpt-6.3-astra" } },
          {
            type: "event_msg",
            payload: {
              type: "token_count",
              info: {
                model_context_window: 258_400,
                last_token_usage: { input_tokens: 52_300, cached_input_tokens: 48_000, output_tokens: 420, total_tokens: 52_720 },
                total_token_usage: { input_tokens: 336_200, cached_input_tokens: 300_000, output_tokens: 3_200, total_tokens: 339_400 },
              },
            },
          },
        ),
      );
      expect(readCodexSessionContext(threadId, tmpHome, {})).toEqual({
        contextTokens: 52_300,
        contextLimit: 258_400,
        model: "gpt-6.3-astra",
      });
      expect(readCodexSessionContext("nonexistent-thread-id", tmpHome, {})).toBeNull();

      // The next turn, with another model and nothing used yet: nothing of the turn before is told as its own.
      const next = "019b7a2c-9999-7777-8888-abcdef654321";
      const count = { type: "event_msg", payload: { type: "token_count", info: { model_context_window: 400_000, last_token_usage: { input_tokens: 160_000 } } } };
      const rollout = (...turn: object[]) =>
        fs.writeFileSync(path.join(sessionsDir, `rollout-2026-12-31T18-00-00-${next}.jsonl`), lines({ type: "turn_context", payload: { model: "gpt-6.3-astra" } }, count, ...turn));
      rollout({ type: "turn_context", payload: { model: "gpt-4o" } });
      expect(readCodexSessionContext(next, tmpHome, {})).toEqual({ model: "gpt-4o" });

      // The window: what the command line says, then this computer's own setting, then the table. The whole way, as it is told.
      const resolve = (event: object, sessionId?: string) => resolveCliContext("codex", JSON.stringify([event]), { home: tmpHome, env: {}, sessionId });
      const answer = { type: "result", result: "ok", model: "gpt-5" };
      fs.writeFileSync(path.join(tmpHome, ".codex", "config.toml"), "model_context_window = 128000\n");
      expect(resolve(answer).contextLimit).toBe(128_000);
      expect(resolve({ ...answer, model_context_window: 300_000 }).contextLimit).toBe(300_000);
      // What a whole run used, beyond the window that counts here, is no occupancy.
      expect(resolve({ ...answer, usage: { input_tokens: 200_000, output_tokens: 5 } }).contextTokens).toBeUndefined();
      expect(resolve({ ...answer, model: undefined }, next)).toMatchObject({ model: "gpt-4o", contextLimit: 128_000 });
      expect(resolve({ ...answer, model: undefined }, next).contextTokens).toBeUndefined();
      fs.rmSync(path.join(tmpHome, ".codex", "config.toml"));
      expect(resolve(answer).contextLimit).toBe(400_000);
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it("keeps Runner session continuation and auto-compact trigger unified across auto, off, custom settings, and manual /compact", async () => {
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    let replySeq = 100;
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = chunks.length ? (JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>) : {};
        calls.push({ url: req.url ?? "", body });
        res.writeHead(200, { "content-type": "application/json" });
        if ((req.url ?? "").endsWith("/messages")) {
          res.end(JSON.stringify({ message: { id: `reply-${calls.length}`, seq: ++replySeq } }));
        } else if ((req.url ?? "").endsWith("/heartbeat")) {
          res.end(JSON.stringify({ ok: true, agent: { id: "a1", runningTaskIds: [] } }));
        } else {
          res.end(JSON.stringify({ ok: true }));
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nootion-runner-ac-"));
    try {
      const compacted: string[] = [];
      const resumedSessions: (string | undefined)[] = [];
      const runner = new AgentRunner({
        baseUrl: `http://127.0.0.1:${port}`,
        agentToken: "nta_test",
        kind: "codex",
        repoDir: tmpDir,
        dataDir: tmpDir,
        compactCodex: async (id) => { compacted.push(id); },
        answerer: async (input) => {
          if (!input.prompt?.includes("Sum up a conversation")) resumedSessions.push(input.sessionId);
          return {
            text: input.prompt?.includes("Sum up a conversation") ? "Condensed summary." : "Reply ok.",
            tokensUsed: 1200,
            inputTokens: 900,
            outputTokens: 300,
            contextTokens: 48_000,
            contextLimit: 258_400,
            model: "gpt-6.3-astra",
            costCentsUsed: 0,
            sessionId: input.sessionId ?? "sess-gpt6-1",
          };
        },
      });
      (runner as unknown as { running: boolean }).running = true;
      const history = Array.from({ length: 8 }, (_, i) => ({
        id: `m${i + 1}`,
        seq: i + 1,
        fromType: i % 2 === 0 ? ("human" as const) : ("agent" as const),
        senderName: i % 2 === 0 ? "Carlos" : "codex",
        body: "x".repeat(3_500), // 28,000 chars (> 24K) and 8 messages (> 6)
      }));
      const me = {
        id: "a1",
        name: "codex",
        kind: "codex",
        duty: "",
        model: "gpt-6.3-astra",
        effort: "",
        capabilities: [],
        tuning: { model: true, efforts: ["low", "high"], models: [{ id: "gpt-6.3-astra", contextWindow: 258_400 }] },
      };
      const runTurn = async (
        chatPatch: Record<string, unknown>,
        msg: { id: string; seq: number; body: string },
      ) => {
        const ctx = {
          chat: {
            id: "c1",
            spaceId: "s1",
            projectId: null,
            title: "GPT-6",
            summary: "",
            summarizedSeq: 0,
            model: "gpt-6.3-astra",
            effort: "",
            contextTokens: 48_000,
            contextLimit: 258_400,
            autoCompactMode: "auto",
            autoCompactThreshold: null,
            autoCompactUnit: "chars",
            ...chatPatch,
          },
          rules: "",
          team: [],
          tasks: [],
          memory: [],
          messages: [...history, { id: msg.id, seq: msg.seq, fromType: "human" as const, senderName: "Carlos", body: msg.body }],
        };
        await (
          runner as unknown as {
            answerTogether: (s: string, b: unknown[], c: unknown, r: () => Promise<unknown>, m: unknown, sig: AbortSignal) => Promise<void>;
          }
        ).answerTogether(
          "s1",
          [{ id: msg.id, seq: msg.seq, threadId: "chat:c1", spaceId: "s1", fromType: "human", senderName: "Carlos", body: msg.body, kind: "message", createdAt: new Date().toISOString(), mentions: [], readBy: [] }],
          ctx,
          async () => ctx,
          me,
          new AbortController().signal,
        );
      };

      // 1. Auto mode on GPT-6 (258.4K window, 48K tokens, 28K chars): does NOT trigger premature summary & establishes session
      await runTurn({}, { id: "m9", seq: 9, body: "keep going" });
      expect(calls.some((c) => c.url.endsWith("/summary"))).toBe(false);
      expect(resumedSessions.at(-1)).toBeUndefined();

      // 2. Setting autoCompactMode="off" even at 250K tokens: continues existing session and skips auto-compact
      history.push(
        { id: "m9", seq: 9, fromType: "human", senderName: "Carlos", body: "keep going" },
        { id: "r1", seq: replySeq, fromType: "agent", senderName: "codex", body: "Reply ok." },
      );
      await runTurn({ autoCompactMode: "off", contextTokens: 250_000 }, { id: "m10", seq: replySeq + 1, body: "next step" });
      expect(calls.some((c) => c.url.endsWith("/summary"))).toBe(false);
      expect(resumedSessions.at(-1)).toBe("sess-gpt6-1");

      // Manual compaction stays on the original thread even with automatic triggers off.
      history.push(
        { id: "m10", seq: replySeq - 1, fromType: "human", senderName: "Carlos", body: "next step" },
        { id: "r2", seq: replySeq, fromType: "agent", senderName: "codex", body: "Reply ok." },
      );
      await runTurn({ autoCompactMode: "off", contextTokens: 250_000 }, { id: "m11", seq: replySeq + 1, body: "/compact" });
      expect(compacted).toEqual(["sess-gpt6-1"]);
      expect(calls.some((c) => c.url.endsWith("/summary"))).toBe(false);
      const resetHb = calls.filter((c) => c.url.endsWith("/heartbeat")).at(-1);
      expect(resetHb?.body).toMatchObject({ chatId: "c1", contextTokens: null });

      await runTurn({ contextTokens: 220_000 }, { id: "m12", seq: replySeq + 2, body: "continue" });
      expect(compacted).toEqual(["sess-gpt6-1", "sess-gpt6-1"]);
      expect(resumedSessions.at(-1)).toBe("sess-gpt6-1");
      await vi.waitFor(() => expect(calls.find((c) => c.url.endsWith("/summary"))?.body).toMatchObject({
        handoff: true, seq: 2, summary: expect.stringContaining("m1"),
      }));
    } finally {
      server.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});


it("only compacts resumed Codex tasks at a known, valid window threshold", () => {
  expect(taskCompactDue(null)).toBe(false);
  expect(taskCompactDue({ contextTokens: 80 })).toBe(false);
  expect(taskCompactDue({ contextTokens: 74, contextLimit: 100 })).toBe(false);
  expect(taskCompactDue({ contextTokens: 75, contextLimit: 100 })).toBe(true);
  expect(taskCompactDue({ contextTokens: 101, contextLimit: 100 })).toBe(false);
});
