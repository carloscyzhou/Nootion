import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { asOneAnswer, createAntigravityTranscriptWatcher, lineReader, toolEventsIn, toolsIn, watchStream, watchToolStream, type ToolActivityUpdate } from "../src/activity.js";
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

  it("ends in the same answer as before", () => {
    expect(parseCliUsageAndOutput(asOneAnswer(lines(claude("Read", {}), { type: "result", result: "ok", usage: { input_tokens: 1, output_tokens: 2 }, total_cost_usd: 0.05 })))).toMatchObject({
      text: "ok",
      tokensUsed: 3,
      costCentsUsed: 5,
    });
    const answered = asOneAnswer(lines(agy("ACTIVE", "x", {}), { event: "result", result: { status: "SUCCESS", response: "fertig", usage: { total_tokens: 7 }, conversation_id: "c-12345678" } }));
    expect(parseCliUsageAndOutput(answered)).toMatchObject({ text: "fertig", tokensUsed: 7 });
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
  });

  it("reads the events of Codex, also those that say it failed", () => {
    const begun = { type: "thread.started", thread_id: "t-12345678" };
    const done = asOneAnswer(
      lines(begun, { type: "item.completed", item: { type: "agent_message", text: "Looking" } }, { type: "item.completed", item: { type: "agent_message", text: "ok" } }, { type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 60, output_tokens: 7, total_tokens: 107 } }),
    );
    expect(parseCliUsageAndOutput(done)).toMatchObject({ text: "ok", tokensUsed: 47, inputTokens: 40, outputTokens: 7 });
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

  it("captures Claude Code thinking blocks and Antigravity thought step_updates", () => {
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
    expect(claudeEvents).toHaveLength(2);
    expect(claudeEvents[0]).toMatchObject({
      id: "think-msg_1-0",
      name: "Thinking",
      what: "Let's inspect mcp.ts first.",
      status: "success",
      outputState: "captured",
    });
    expect(claudeEvents[1]).toMatchObject({ id: "tu_1", name: "Read", status: "running" });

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
    expect(agyEvents).toHaveLength(1);
    expect(agyEvents[0]).toMatchObject({
      id: "think-step-2",
      name: "Thinking",
      what: "Checking chat streaming pipeline",
      status: "running",
      outputState: "captured",
    });
  });

  it("publishes explicit Codex commentary immediately and identifies wrapped commands", () => {
    const out: ToolActivityUpdate[] = [];
    const read = watchToolStream("/w", (u) => u && out.push(u));
    read(Buffer.from(lines({ type: "item.completed", item: { type: "agent_message", phase: "commentary", id: "a", text: "Checking tests" } }) + "\n"));
    expect(out[0]).toMatchObject({ id: "said-a", output: "Checking tests" });
    read(Buffer.from(lines({ type: "item.started", item: { type: "command_execution", id: "b", command: "/bin/zsh -lc 'pnpm test'" } }) + "\n"));
    read.flush();
    expect(out.map((u) => u.what)).toEqual(["Checking tests", "pnpm"]);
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

  it("streams Antigravity and Claude Code thinking deltas and parses Codex --json reasoning and tool events", () => {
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
    const agyDone = out.filter((u) => u.id === "think-step-5").at(-1);
    expect(agyDone).toMatchObject({ name: "Thinking", status: "success", output: "Step 1: inspect adapters.ts" });
    const claudeDone = out.filter((u) => u.id === "think-stream-0").at(-1);
    expect(claudeDone).toMatchObject({ name: "Thinking", status: "success", output: "Checking SSE broadcast." });
    const codexReason = out.filter((u) => u.id === "think-rs_1").at(-1);
    expect(codexReason).toMatchObject({ name: "Thinking", status: "success", what: "Check git diff first", output: "Check git diff first\nThen run tests" });
    const codexCmd = out.filter((u) => u.id === "cmd_1").at(-1);
    expect(codexCmd).toMatchObject({ name: "Bash", status: "success", exitCode: 0, output: "All passed" });
    const codexEdit = out.find((u) => u.id === "fc_1");
    expect(codexEdit).toMatchObject({ name: "Edit", what: "src/a.ts", status: "success" });
  });

  it("parses Antigravity reasoning/top-level thinking events and tails transcript_full.jsonl without replaying prior turns", () => {
    // 1. Stream-json reasoning_delta & top-level thinking event
    const streamed: ToolActivityUpdate[] = [];
    const reader = watchToolStream("/w", (u) => u && streamed.push(u));
    reader(
      Buffer.from(
        [
          JSON.stringify({ event: "step_update", step_update: { step_index: 4, step_type: "agent_response", state: "ACTIVE", reasoning_delta: "Checking diff " } }),
          JSON.stringify({ event: "step_update", step_update: { step_index: 4, step_type: "agent_response", state: "DONE", reasoning_delta: "fallback" } }),
          JSON.stringify({ event: "thinking", id: "think-top-1", state: "DONE", reasoning: "Top-level thought text" }),
        ].join("\n") + "\n",
      ),
    );
    expect(streamed.filter((u) => u.id === "think-step-4").at(-1)).toMatchObject({
      name: "Thinking",
      what: "Checking diff fallback",
      status: "success",
      output: "Checking diff fallback",
    });
    expect(streamed.find((u) => u.id === "think-top-1")).toMatchObject({
      name: "Thinking",
      what: "Top-level thought text",
      status: "success",
    });

    // 2. Real agy transcript_full.jsonl tailing (fresh conversation + secret redaction + dedupe + resumed conversation)
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "nootion-agy-think-"));
    try {
      const convId = "c055e7c8-6bd7-48ba-bae1-9d0dd0c4d899";
      const logDir = path.join(fakeHome, ".gemini", "antigravity-cli", "brain", convId, ".system_generated", "logs");
      fs.mkdirSync(logDir, { recursive: true });
      const transcriptFile = path.join(logDir, "transcript_full.jsonl");

      const seenStreamIds = new Set<string>(["think-step-2"]);
      const freshOut: ToolActivityUpdate[] = [];
      const watcher = createAntigravityTranscriptWatcher({
        home: fakeHome,
        cwd: "/w",
        onActivity: (u) => u && freshOut.push(u),
        seenStreamIds,
      });
      const streamWatcher = watchToolStream("/w", (u) => u && freshOut.push(u), undefined, {
        onEvent: (ev) => watcher.observeEvent(ev),
        onThinkingId: (id) => seenStreamIds.add(id),
      });

      streamWatcher(
        Buffer.from(
          [
            JSON.stringify({ event: "init", conversation_id: convId, init: { cwd: "/w" } }),
            JSON.stringify({ event: "step_update", step_update: { conversation_id: convId, step_index: 0, state: "DONE", step_type: "user_input" } }),
          ].join("\n") + "\n",
        ),
      );

      // agy writes step 1 thinking (with a secret to redact), step 2 (already emitted via stream-json), and step 3 without trailing newline yet
      fs.writeFileSync(
        transcriptFile,
        [
          JSON.stringify({ step_index: 0, type: "USER_INPUT", status: "DONE", content: "hi" }),
          JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", thinking: "Inspect adapters.ts\nBearer nta_secret123456" }),
          JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", status: "DONE", thinking: "Already streamed" }),
        ].join("\n") +
          "\n" +
          JSON.stringify({ step_index: 3, type: "PLANNER_RESPONSE", status: "DONE", thinking: "Final verification step" }),
      );

      // Trigger poll via step_update DONE -> picks up complete lines (step 1), skips deduped step 2
      streamWatcher(Buffer.from(JSON.stringify({ event: "step_update", step_update: { conversation_id: convId, step_index: 1, state: "DONE", step_type: "agent_response" } }) + "\n"));
      expect(freshOut).toHaveLength(1);
      expect(freshOut[0]).toMatchObject({ id: "think-step-1", name: "Thinking", what: "Inspect adapters.ts", status: "success", outputState: "captured" });
      expect(freshOut[0]!.output).toContain("Bearer [REDACTED]");
      expect(freshOut[0]!.output).not.toContain("nta_secret123456");

      // flush() on process exit picks up trailing line without \n (step 3)
      watcher.flush();
      expect(freshOut.map((u) => u.id)).toEqual(["think-step-1", "think-step-3"]);
      expect(freshOut[1]).toMatchObject({ id: "think-step-3", name: "Thinking", what: "Final verification step", status: "success" });

      // 3. Resumed conversation: prior turns in transcript_full.jsonl MUST NOT be replayed
      fs.appendFileSync(transcriptFile, "\n");
      const resumedOut: ToolActivityUpdate[] = [];
      const resumedWatcher = createAntigravityTranscriptWatcher({
        home: fakeHome,
        cwd: "/w",
        onActivity: (u) => u && resumedOut.push(u),
        resumeConversationId: convId,
      });
      resumedWatcher.observeEvent({ event: "step_update", step_update: { conversation_id: convId, step_index: 4, state: "DONE", step_type: "user_input" } });
      resumedWatcher.poll();
      expect(resumedOut).toHaveLength(0);

      fs.appendFileSync(
        transcriptFile,
        JSON.stringify({ step_index: 4, type: "USER_INPUT", status: "DONE", content: "next" }) +
          "\n" +
          JSON.stringify({ step_index: 5, type: "PLANNER_RESPONSE", status: "DONE", thinking: "Turn 2 thought" }) +
          "\n",
      );
      resumedWatcher.poll();
      expect(resumedOut).toHaveLength(1);
      expect(resumedOut[0]).toMatchObject({ id: "think-step-5", name: "Thinking", what: "Turn 2 thought", status: "success" });
    } finally {
      fs.rmSync(fakeHome, { recursive: true, force: true });
    }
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

  it("finalizes streamed agy reasoning_delta on DONE without trailing delta, normalizes tool_call, and polls transcript immediately on ACTIVE tool start", () => {
    // 1. reasoning_delta on agent_response finishes when DONE arrives without another delta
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
    expect(out.filter((u) => u.id === "think-step-6").map((u) => u.status)).toEqual(["running", "success"]);
    expect(out.find((u) => u.id === "step-7")).toMatchObject({ name: "read_file", what: "a.ts", status: "running" });

    // 2. Transcript watcher polls immediately on tool ACTIVE before emitting the tool, preserving Thinking -> Tool order
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "nootion-agy-active-"));
    try {
      const convId = "a1b2c3d4-e5f6-4789-abcd-1234567890ab";
      const logDir = path.join(fakeHome, ".gemini", "antigravity-cli", "brain", convId, ".system_generated", "logs");
      fs.mkdirSync(logDir, { recursive: true });
      const transcriptFile = path.join(logDir, "transcript_full.jsonl");

      const seenStreamIds = new Set<string>();
      const timeline: ToolActivityUpdate[] = [];
      const watcher = createAntigravityTranscriptWatcher({
        home: fakeHome,
        cwd: "/w",
        onActivity: (u) => u && timeline.push(u),
        seenStreamIds,
      });
      const streamWatcher = watchToolStream("/w", (u) => u && timeline.push(u), undefined, {
        onEvent: (ev) => watcher.observeEvent(ev),
        onThinkingId: (id) => seenStreamIds.add(id),
      });

      streamWatcher(
        Buffer.from(
          [
            JSON.stringify({ event: "init", init: { conversation_id: convId, cwd: "/w" } }),
            JSON.stringify({ event: "step_update", step_update: { step_index: 0, state: "DONE", step_type: "user_input" } }),
          ].join("\n") + "\n",
        ),
      );

      // Model finishes thinking and writes PLANNER_RESPONSE right before starting tool step 2
      fs.writeFileSync(
        transcriptFile,
        [
          JSON.stringify({ step_index: 0, type: "USER_INPUT", status: "DONE", content: "fix agy" }),
          JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", thinking: "Inspect activity.ts first" }),
        ].join("\n") + "\n",
      );

      // Only ACTIVE arrives (tool still running) — transcript must be polled immediately and emitted before the tool
      streamWatcher(
        Buffer.from(
          JSON.stringify({
            event: "step_update",
            step_update: { step_index: 2, step_type: "tool", state: "ACTIVE", tool_name: "read_file", tool_info: { parameters: { Path: "/w/src/activity.ts" } } },
          }) + "\n",
        ),
      );

      expect(timeline.map((u) => [u.id, u.name, u.status])).toEqual([
        ["think-step-1", "Thinking", "success"],
        ["step-2", "read_file", "running"],
      ]);
    } finally {
      fs.rmSync(fakeHome, { recursive: true, force: true });
    }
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
      await new Promise((r) => setTimeout(r, 30));
      expect(posts).toHaveLength(1);
      expect(posts[0]!.tools).toMatchObject([{ id: "step-1", name: "read_file", status: "running" }]);

      // 2. While first POST is still in-flight, tool finishes and Thinking starts -> must NOT be dropped
      follow.seen({ id: "step-1", name: "read_file", what: "activity.ts", status: "success", output: "ok" });
      follow.seen({ id: "think-2", name: "Thinking", what: "Next step", status: "running", output: "Next step" });
      releaseFirst!();

      // Wait just past the 400ms coalesce window (way less than 45_000ms)
      await new Promise((r) => setTimeout(r, 500));
      expect(posts.length).toBeGreaterThanOrEqual(2);
      const sentAfterFirst = posts.slice(1).flatMap((p) => p.tools);
      expect(sentAfterFirst).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: "step-1", status: "success" }),
          expect.objectContaining({ id: "think-2", name: "Thinking", status: "running" }),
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
      const realPost = posts.find((p) => p.tools.some((t) => t.id === "step-9"));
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
      contextTokens: 34_500,
      contextLimit: 1_000_000,
    });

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
        { event: "result", result: { status: "SUCCESS", response: "hi", usage: { input_tokens: 18_500, output_tokens: 120, total_tokens: 18_620 }, conversation_id: "c-ctx-2" } },
      ),
    );
    const parsedUnknown = parseCliUsageAndOutput(unknownStream);
    expect(parsedUnknown.contextTokens).toBe(18_500);
    expect(parsedUnknown.contextLimit).toBeUndefined();
  });
});
