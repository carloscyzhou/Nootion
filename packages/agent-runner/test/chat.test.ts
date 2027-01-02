import { chatDirectory } from "../src/runner.js";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { chatTextLength, dispatch, evaluateChatAutoCompact, knownModelContextLimit, modelCatalog, modelContextLimit, type AgentChatContext, type AgentInfo } from "@nootion/shared";
import { watchRun, type RunProgress } from "../src/activity.js";
import { buildAnswerInvocation, buildChatInvocation } from "../src/adapters.js";
import { asOne, buildChatFollowUp, buildChatPrompt, CHAT_WHOLE_CHARS, chatParts, lastThatFit, readChatAnswer, readTitle, replaySummary, summaryParts, takenTogether, toCompress, withFileIds } from "../src/chat.js";
import { canResumeAnswer, defaultsOf } from "../src/clis.js";
import { sendLinked } from "../src/files.js";

const said = (lengths: number[]) => lengths.map((n, i) => ({ id: `m${i}`, seq: i + 1, fromType: "human" as const, senderName: "", body: "x".repeat(n) }));

describe("what was said in a conversation", () => {
  it("stays whole until it is long; then all but the last messages are summed up", () => {
    expect(toCompress(said(Array(20).fill(100)))).toBeNull();
    const { older, recent } = toCompress(said(Array(20).fill(2000)))!;
    expect([older.length, recent.length, recent.at(-1)!.id]).toEqual([14, 6, "m19"]);
    // Few, but very long: nothing older to sum up; only what fits is told.
    const few = said([CHAT_WHOLE_CHARS, 10, 20]);
    expect(toCompress(few)).toBeNull();
    expect(lastThatFit(few).map((m) => m.id)).toEqual(["m1", "m2"]);
  });

  it("rebuilds a long session in ordered batches and keeps ten recent messages", () => {
    const history = said(Array(16).fill(9000));
    expect(replaySummary(history, "off")).toBeNull();
    expect(replaySummary(history.slice(-10), "auto")).toBeNull();
    const { older, recent } = replaySummary(history, "auto")!;
    expect(summaryParts(older).map((part) => part.length)).toEqual([2, 2, 2]);
    expect([...summaryParts(older).flat(), ...recent]).toEqual(history);
    expect(recent).toEqual(history.slice(-10));
  });

  it("unifies auto, custom, and off auto-compact rules across window sizes, token/char units, and message-count boundaries", () => {
    const msgs10 = said(Array(10).fill(2600)); // 26,000 chars (> 24K) and 10 messages (> 6)
    const msgs4 = said(Array(4).fill(7000)); // 28,000 chars (> 24K) but <= 6 messages

    // 1. Auto mode with large GPT-6 window (258.4K) and low token usage (45K): NO premature compression at 26K chars!
    const largeWindowAuto = evaluateChatAutoCompact({
      mode: "auto",
      chars: 26_000,
      messageCount: 10,
      contextTokens: 45_000,
      contextLimit: 258_400,
    });
    expect(largeWindowAuto).toMatchObject({
      mode: "auto",
      enabled: true,
      unit: "tokens",
      basis: "tokens",
      current: 45_000,
      threshold: 193_800,
      eligible: true,
      nearThreshold: false,
      shouldCompact: false,
    });
    expect(toCompress(msgs10, { autoCompactMode: "auto", contextTokens: 45_000, contextLimit: 258_400 })).toBeNull();

    // 2. Auto mode approaching (>= 80% of 193.8K = 155,040) alerts; exceeding (> 193.8K) triggers Runner compression
    const nearLarge = evaluateChatAutoCompact({
      mode: "auto",
      chars: 26_000,
      messageCount: 10,
      contextTokens: 160_000,
      contextLimit: 258_400,
    });
    expect(nearLarge.nearThreshold).toBe(true);
    expect(nearLarge.shouldCompact).toBe(false);
    expect(toCompress(msgs10, { autoCompactMode: "auto", contextTokens: 160_000, contextLimit: 258_400 })).toBeNull();
    expect(toCompress(msgs10, { autoCompactMode: "auto", contextTokens: 195_000, contextLimit: 258_400 })).not.toBeNull();

    // 3. Message-count boundary (<= 6): neither alerts nor triggers even when tokens exceed threshold (no permanent false alert!)
    const fewMsgsOver = evaluateChatAutoCompact({
      mode: "auto",
      chars: 28_000,
      messageCount: 4,
      contextTokens: 200_000,
      contextLimit: 258_400,
    });
    expect(fewMsgsOver).toMatchObject({ eligible: false, nearThreshold: false, shouldCompact: false });
    expect(toCompress(msgs4, { autoCompactMode: "auto", contextTokens: 200_000, contextLimit: 258_400 })).toBeNull();

    // 4. Known window without token telemetry yet: scales char threshold (not 24K) to avoid premature compression
    const modelChars = evaluateChatAutoCompact({
      mode: "auto",
      chars: 26_000,
      messageCount: 10,
      contextTokens: null,
      contextLimit: 258_400,
    });
    expect(modelChars).toMatchObject({ unit: "chars", basis: "model_chars", threshold: 193_800, nearThreshold: false, shouldCompact: false });
    expect(toCompress(msgs10, { autoCompactMode: "auto", contextTokens: null, contextLimit: 258_400 })).toBeNull();

    // 5. A measured token count remains usable without window metadata.
    const unknownFallback = evaluateChatAutoCompact({
      mode: "auto",
      chars: 26_000,
      messageCount: 10,
      contextTokens: 18_500,
      contextLimit: null,
    });
    expect(unknownFallback).toMatchObject({ unit: "tokens", basis: "tokens", threshold: 120_000, nearThreshold: false, shouldCompact: false });
    expect(toCompress(msgs10, { autoCompactMode: "auto", contextTokens: 18_500, contextLimit: null })).toBeNull();

    // 6. Custom mode (tokens and chars), including custom tokens when CLI hasn't reported tokens yet
    expect(
      evaluateChatAutoCompact({ mode: "custom", customThreshold: 100_000, customUnit: "tokens", chars: 26_000, messageCount: 10, contextTokens: null, contextLimit: 258_400 }),
    ).toMatchObject({ unit: "tokens", basis: "custom_tokens", current: null, threshold: 100_000, nearThreshold: false, shouldCompact: false });
    expect(toCompress(msgs10, { autoCompactMode: "custom", autoCompactThreshold: 100_000, autoCompactUnit: "tokens", contextTokens: 105_000, contextLimit: 258_400 })).not.toBeNull();
    expect(toCompress(msgs10, { autoCompactMode: "custom", autoCompactThreshold: 50_000, autoCompactUnit: "chars", contextTokens: 200_000, contextLimit: 258_400 })).not.toBeNull();

    // 7. Off mode: disables Nootion auto-compact completely
    expect(
      evaluateChatAutoCompact({ mode: "off", chars: 500_000, messageCount: 50, contextTokens: 250_000, contextLimit: 258_400 }),
    ).toMatchObject({ mode: "off", enabled: false, nearThreshold: false, shouldCompact: false });
    expect(toCompress(msgs10, { autoCompactMode: "off", contextTokens: 250_000, contextLimit: 258_400 })).toBeNull();

    // Cumulative usage above the window is not occupancy and must not force a compact.
    expect(
      evaluateChatAutoCompact({ mode: "custom", customThreshold: 100_000, customUnit: "tokens", chars: 26_000, messageCount: 10, contextTokens: 2_367_217, contextLimit: 500_000 }),
    ).toMatchObject({ current: null, shouldCompact: false, nearThreshold: false });

    // 8. Emoji / surrogate-pair char counting matches SQLite LENGTH(body) (Unicode code points, not UTF-16 code units)
    const emoji300 = Array.from({ length: 7 }, (_, i) => ({ id: `e${i}`, seq: i + 1, fromType: "human" as const, senderName: "", body: "😀".repeat(300) }));
    expect(chatTextLength("😀".repeat(300))).toBe(300);
    expect(toCompress(emoji300, { autoCompactMode: "custom", autoCompactThreshold: 4_000, autoCompactUnit: "chars" })).toBeNull();
    const emoji600 = Array.from({ length: 7 }, (_, i) => ({ id: `e${i}`, seq: i + 1, fromType: "human" as const, senderName: "", body: "😀".repeat(600) }));
    expect(toCompress(emoji600, { autoCompactMode: "custom", autoCompactThreshold: 4_000, autoCompactUnit: "chars" })).toBeNull();
  });

  it("an answer is told apart from what it asks to be made", () => {
    const block = '```json\n{"tasks":[{"title":"Build","agents":["B"]}]}\n```';
    expect(readChatAnswer(`Fine.\n\n${block}`, "m1")).toMatchObject({ text: "Fine.", actions: { messageId: "m1", tasks: [{ title: "Build", agents: ["B"], priority: "medium", after: [] }], taskUpdates: [], memory: [] } });
    expect(readChatAnswer('Pick one.\n```json\n{"questions":[{"id":"q1","question":"Curve?","options":[{"label":"Token","recommended":true},"Quota"]}]}\n```', "m3")).toMatchObject({
      text: "Pick one.",
      actions: null,
      questions: [{ id: "q1", question: "Curve?", options: [{ label: "Token", recommended: true }, { label: "Quota" }], allowCustom: true }],
    });
    expect(readChatAnswer("Fine.\n{\"memory\":[{\"kind\":\"habit\",\"title\":\"T\",\"body\":\"B\"}]}", "m1").actions!.memory).toHaveLength(1);
    const updateBlock = '```json\n{"taskUpdates":[{"taskId":"t-done-1","appendDescription":"Add export","appendAcceptance":"- [ ] Export works","message":"Continue on this","reopen":true}]}\n```';
    expect(readChatAnswer(`Continuing existing task.\n\n${updateBlock}`, "m2")).toMatchObject({
      text: "Continuing existing task.",
      actions: {
        messageId: "m2",
        tasks: [],
        taskUpdates: [{ taskId: "t-done-1", appendDescription: "Add export", appendAcceptance: "- [ ] Export works", message: "Continue on this", reopen: true }],
        memory: [],
      },
    });
    // Shown as it is, rather than lost: broken, of another kind, or in the middle of what is explained.
    for (const text of ['Fine.\n```json\n{"tasks":[{"title":\n```', 'Like this:\n```json\n{"a":1}\n```', `${block}\nThat is how it looks.`]) {
      expect(readChatAnswer(text, "m1")).toEqual({ text, actions: null, questions: null });
    }
  });
});

describe("what a run has used", () => {
  it("is known before it answers, each message counted once", () => {
    const told: RunProgress[] = [];
    const read = watchRun((p) => told.push(p));
    const message = (id: string, input_tokens: number, output_tokens: number) => ({ type: "assistant", message: { id, usage: { input_tokens, output_tokens }, content: [] } });
    for (const e of [{ type: "system", subtype: "init", session_id: "s-1", model: "claude-opus-5-6" }, message("a", 10, 5), message("a", 10, 8), message("b", 1, 2)]) read(Buffer.from(`${JSON.stringify(e)}\n`));
    expect(told[0]).toEqual({ sessionId: "s-1", model: "claude-opus-5-6" });
    expect(told.at(-1)).toEqual({ tokens: 21, inputTokens: 11, outputTokens: 10, contextTokens: 1 });
  });
  it("is known of Antigravity too, by the steps it takes", () => {
    const told: RunProgress[] = [];
    const read = watchRun((p) => told.push(p));
    const step = (step_index: number, more: object) => ({ event: "step_update", step_update: { step_index, step_type: "agent_response", ...more } });
    const events = [
      { event: "init", conversation_id: "c-1", init: { model: "gemini-4-neon-low" } },
      step(1, { state: "DONE", usage: { input_tokens: 17286, output_tokens: 186, total_tokens: 17472 } }),
      step(3, { state: "ACTIVE", text_delta: "ok" }),
      step(3, { state: "DONE", usage: { input_tokens: 2414, output_tokens: 9, total_tokens: 2423 } }),
    ];
    for (const e of events) read(Buffer.from(`${JSON.stringify(e)}\n`));
    expect(told).toEqual([
      { sessionId: "c-1", model: "gemini-4-neon-low" },
      { tokens: 17472, inputTokens: 17286, outputTokens: 186, contextTokens: 17286 },
      { tokens: 19895, inputTokens: 19700, outputTokens: 195, contextTokens: 2414 },
    ]);
  });
  it("resolves trusted CLI model metadata before static known limits and returns null for unknown models", () => {
    expect(knownModelContextLimit("claude-opus-4-6")).toBe(200_000);
    expect(knownModelContextLimit("claude-opus-4-6[1m]")).toBe(1_000_000);
    expect(knownModelContextLimit("claude-sonnet-4-5-20250929")).toBe(200_000);
    expect(knownModelContextLimit("gemini-2.5-pro")).toBe(1_000_000);
    expect(knownModelContextLimit("gemini-4-neon-low")).toBe(1_000_000);
    expect(knownModelContextLimit("gpt-5-codex")).toBe(400_000);
    expect(knownModelContextLimit("gpt-4o")).toBe(128_000);
    expect(knownModelContextLimit("deepseek-chat")).toBe(128_000);
    expect(knownModelContextLimit("grok-4.7")).toBe(500_000);
    expect(knownModelContextLimit("grok-4.6")).toBe(500_000);
    expect(knownModelContextLimit("grok-4.5-latest")).toBe(500_000);
    // Unknown / custom-local models must never receive a fabricated limit via loose prefix matching
    expect(knownModelContextLimit("claude-unknown-local")).toBeNull();
    expect(knownModelContextLimit("gpt-5-custom-local")).toBeNull();
    expect(knownModelContextLimit("gemini-4-custom-local")).toBeNull();
    expect(knownModelContextLimit("deepseek-unknown-local")).toBeNull();
    expect(knownModelContextLimit("o3-custom-local")).toBeNull();
    expect(knownModelContextLimit("gpt-6.3-astra")).toBeNull();
    expect(knownModelContextLimit("unknown-custom-model")).toBeNull();
    expect(knownModelContextLimit("")).toBeNull();

    // Local CLI metadata (e.g. codex debug models) supplies exact per-variant windows and survives modelCatalog normalization
    const catalog = modelCatalog("codex", {
      model: true,
      efforts: ["low", "medium", "high"],
      models: [
        { id: "gpt-6.3-astra", efforts: ["low", "high"], contextWindow: 258_400 },
        { id: "gpt-6.2-sol", efforts: ["medium"], contextWindow: 475_000 },
      ],
    });
    expect(modelContextLimit("gpt-6.3-astra", catalog)).toBe(258_400);
    expect(modelContextLimit("gpt-6.2-sol", catalog)).toBe(475_000);
    expect(modelContextLimit("gpt-6.9-unlisted", catalog)).toBeNull();
  });
});

describe("what a command line takes by itself", () => {
  afterEach(() => vi.unstubAllEnvs());
  it("is read from its own settings", () => {
    vi.stubEnv("CLAUDE_CONFIG_DIR", "");
    vi.stubEnv("CODEX_HOME", "");
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "nootion-defaults-"));
    expect([defaultsOf("claude-code", home), defaultsOf("codex", home), defaultsOf("antigravity", home)]).toEqual([{}, {}, {}]);
    fs.mkdirSync(path.join(home, ".claude"));
    fs.mkdirSync(path.join(home, ".codex"));
    fs.writeFileSync(path.join(home, ".claude", "settings.json"), '{"model":"opus","effortLevel":"High","env":{"KEY":"x"}}');
    fs.writeFileSync(path.join(home, ".codex", "config.toml"), 'model = "gpt-6"\nmodel_reasoning_effort = "medium"\n[profiles.x]\nmodel = "other"\n');
    expect(defaultsOf("claude-code", home)).toEqual({ model: "opus", effort: "high" });
    expect(defaultsOf("codex", home)).toEqual({ model: "gpt-6", effort: "medium" });
  });
});

describe("who does a task", () => {
  const now = new Date("2026-12-30T00:00:00Z");
  const agent = (id: string, used: number | null, state?: "exhausted") =>
    ({
      id,
      name: id,
      quota: state ? { state, reason: "", resetsAt: null, since: "" } : null,
      plan: used === null ? null : { at: "", windows: [{ name: "", minutes: 300, usedPercent: used, resetsAt: null }] },
      tuning: { model: true, models: [{ id: "claude-opus-5-6" }, { id: "claude-haiku-5-5" }], efforts: ["low", "high"] },
    }) as unknown as AgentInfo;
  const hard = { title: "Migration of the schema", priority: "urgent" };

  it("is the first one named, as long as it has enough left", () => {
    expect(dispatch([agent("a", 40), agent("b", 0)], hard, {}, now)).toMatchObject({ agent: { id: "a" }, insteadOf: null, model: "", effort: "", saves: false });
    expect(dispatch([agent("a", 95), agent("b", null)], hard, {}, now)).toMatchObject({ agent: { id: "b" }, insteadOf: { id: "a" } });
    expect(dispatch([agent("a", null, "exhausted"), agent("b", 50)], hard, {}, now)).toMatchObject({ agent: { id: "b" } });
    // Nobody has more: it stays, and saves.
    expect(dispatch([agent("a", 95), agent("b", 99)], hard, {}, now)).toMatchObject({ agent: { id: "a" }, insteadOf: null, model: "claude-haiku-5-5", effort: "low", saves: true });
    expect(dispatch([], hard, {}, now)).toBeNull();
  });

  it("takes the model and the effort asked for, also with little left", () => {
    expect(dispatch([agent("a", 80)], hard, { model: "claude-opus-5-6", effort: "high" }, now)).toMatchObject({ model: "claude-opus-5-6", effort: "high", saves: false });
    // Another agent's model isn't one of its own.
    expect(dispatch([agent("a", 95), agent("b", 10)], hard, { model: "claude-opus-5-6" }, now)).toMatchObject({ agent: { id: "b" }, model: "" });
  });
});

describe("persistent conversation session reuse", () => {
  it("reuses CLI session with incremental follow-up prompt and reduces prompt size dramatically", () => {
    const keyOf = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 12);
    const ctx: AgentChatContext = {
      chat: { id: "chat-1", spaceId: "s1", projectId: "p1", title: "Project chat", summary: "", summarySeq: 0, model: "", effort: "" } as never,
      projectName: "Shop",
      projectPages: [{ id: "doc1", title: "Roadmap" }],
      rules: "Rule 1: Always follow DESIGN.md.\n".repeat(40),
      team: [
        { id: "a1", name: "claude-macmini", duty: "Backend & runner", left: 65, model: "claude-sonnet-4-6", effort: "medium" },
        { id: "a2", name: "agy-macmini", duty: "Frontend & UI", left: 88, model: "gemini-4-neon", effort: "medium" },
      ] as never,
      tasks: Array.from({ length: 8 }, (_, i) => ({ id: `t${i}`, title: `Open task ${i + 1}`, status: "in_progress", agent: "agy-macmini", percent: 40 })) as never,
      recentDoneTasks: [{ id: "t-done-1", title: "Previous diff viewer task", agent: "agy-macmini", finishedAt: "2026-12-30T04:00:00Z", summary: "Added diff drawer" }],
      memory: Array.from({ length: 6 }, (_, i) => ({ kind: "decision", title: `Decision ${i + 1}`, body: "Keep fixed height and CLS near zero." })) as never,
      messages: [
        { id: "m1", seq: 1, fromType: "human", senderName: "Carlos", body: "先帮我拆一下前端优化任务" },
        { id: "m2", seq: 2, fromType: "agent", senderName: "lead", body: "好的，已拆成两个子任务派给 agy-macmini。" },
        { id: "m3", seq: 3, fromType: "human", senderName: "Carlos", body: "再加一个额度预计消耗的列" },
      ] as never,
    };

    const fullTurn1 = buildChatPrompt(ctx, {
      name: "lead",
      duty: "Coordinator",
      message: ctx.messages[0]!,
      before: [],
    });
    expect(fullTurn1).toContain("Roadmap");
    expect(fullTurn1).toContain("[title](/page/ID)");
    expect(fullTurn1).toContain("reply_to_id");
    expect(fullTurn1).toContain("all the agent needs and nothing more");
    expect(fullTurn1).toContain("reviews it by the acceptance you wrote, whoever does it");
    expect(fullTurn1).not.toContain("change nothing yourself");
    expect(fullTurn1).toContain("full CLI capabilities");
    expect(fullTurn1).toContain("## Recent completed tasks");
    expect(fullTurn1).toContain("Previous diff viewer task");
    expect(fullTurn1).toContain("t-done-1");
    expect(fullTurn1).not.toContain("Added diff drawer");
    expect(JSON.parse(chatParts(ctx)["Recent completed tasks"]!)).toEqual([{ id: "t-done-1", title: "Previous diff viewer task", agent: "agy-macmini" }]);
    expect(fullTurn1).toContain("taskUpdates");
    expect(fullTurn1).toContain("reopen: true");

    const session = {
      id: "sess-12345678",
      seq: 2,
      told: Object.fromEntries(Object.entries(chatParts(ctx)).map(([k, v]) => [k, keyOf(v)])),
    };

    // Project chat invocation launches CLI with full edit/command capabilities & resume support.
    expect(buildChatInvocation("claude-code", "/tmp/repo", fullTurn1, undefined, session.id).args).toEqual(
      expect.arrayContaining(["--permission-mode", "acceptEdits", "--resume", session.id]),
    );
    expect(buildChatInvocation("antigravity", "/tmp/repo", fullTurn1, undefined, session.id).args).toEqual(
      expect.arrayContaining(["--dangerously-skip-permissions", "--conversation", session.id]),
    );
    expect(buildChatInvocation("grok-build", "/tmp/repo", fullTurn1, undefined, session.id).args).toEqual(
      expect.arrayContaining(["--resume", session.id]),
    );
    const fullTurn2WithoutReuse = buildChatPrompt(ctx, {
      name: "lead",
      duty: "Coordinator",
      message: ctx.messages[2]!,
      before: ctx.messages.slice(0, 2),
    });
    const incrementalTurn2 = buildChatFollowUp({ ...ctx, recentQuestions: [{ threadId: "previous-thread", to: "helper", question: "Why?" }] }, session, {
      message: ctx.messages[2]!,
      before: ctx.messages.slice(0, 2),
      keyOf,
    });
    expect(incrementalTurn2).toContain("previous-thread");
    const availability = buildChatFollowUp({ ...ctx, team: ctx.team.map((member) => ({ ...member, left: 25 })) }, session, {
      message: ctx.messages[2]!, before: [], keyOf,
    });
    expect(availability).toContain('"left":25');
    expect(availability).not.toContain("## The team, as it is now");

    const batch = { message: asOne([ctx.messages[2]!, { ...ctx.messages[2]!, id: "m4", seq: 4, body: "再支持图片" }]), before: [] };
    for (const prompt of [
      ...[true, false].map((fullCli) => buildChatPrompt(ctx, { ...batch, name: "lead", duty: "", fullCli })),
      buildChatFollowUp(ctx, session, { ...batch, keyOf }),
    ]) {
      expect(prompt).not.toContain("Answer the last message");
      expect(prompt).toMatch(/Message 1\n再加一个额度预计消耗的列[\s\S]*Message 2\n再支持图片[\s\S]*check all 2 messages/);
    }

    // Unchanged rules/team/tasks/memory are omitted; only the new message is sent.
    expect(incrementalTurn2).toContain("再加一个额度预计消耗的列");
    expect(incrementalTurn2).not.toContain("Rule 1: Always follow DESIGN.md.");
    expect(incrementalTurn2.length).toBeLessThan(fullTurn2WithoutReuse.length * 0.25);

    // When a task is cancelled or becomes unresponsive, chatParts diffs surface it in incremental follow-ups.
    const ctxWithCancel: AgentChatContext = {
      ...ctx,
      tasks: [{ id: "t0", title: "Open task 1", status: "in_progress", agent: "agy-macmini", percent: 40, lastProgress: "Bash: pnpm test", unresponsiveSince: "2026-12-30T05:00:00Z" }],
      recentCancelledTasks: [{ id: "t-cancel-1", title: "Obsolete migration", agent: "agy-macmini", cancelledAt: "2026-12-30T05:01:00Z" }],
    };
    const fullWithCancel = buildChatPrompt(ctxWithCancel, { name: "lead", duty: "Coordinator", message: ctx.messages[2]!, before: [] });
    expect(fullWithCancel).toContain("## Recent cancelled tasks");
    expect(fullWithCancel).toContain("Obsolete migration");
    expect(fullWithCancel).toContain("Never report a cancelled task as succeeded");
    const followUpWithCancel = buildChatFollowUp(ctxWithCancel, session, { message: ctx.messages[2]!, before: ctx.messages.slice(0, 2), keyOf });
    expect(followUpWithCancel).toContain("## Recent cancelled tasks, as it is now");
    expect(followUpWithCancel).toContain("Obsolete migration");
    expect(followUpWithCancel).toContain("unresponsiveSince");

    // Resumable CLIs receive their resume flag; non-resumable CLIs fall back cleanly.
    expect(canResumeAnswer("claude-code")).toBe(true);
    expect(canResumeAnswer("antigravity")).toBe(true);
    expect(canResumeAnswer("gemini-cli")).toBe(false);
    expect(buildAnswerInvocation("claude-code", "/tmp", incrementalTurn2, undefined, session.id).args).toContain("--resume");
    expect(buildAnswerInvocation("antigravity", "/tmp", incrementalTurn2, undefined, session.id).args).toContain("--conversation");
    expect(buildAnswerInvocation("gemini-cli", "/tmp", fullTurn2WithoutReuse, undefined, session.id).args).not.toContain("--resume");

    // Non-repo / read-only chat mode still wires Nootion MCP config and env so MCP tools remain usable.
    const answerWithMcp = buildAnswerInvocation("claude-code", "/tmp", incrementalTurn2, undefined, session.id, {
      mcpConfigPath: "/tmp/nootion-mcp.json",
      mcpUrl: "https://nootion.example.com/mcp",
      agentToken: "ntn_test_token",
    });
    expect(answerWithMcp.args.slice(0, 2)).toEqual(["--mcp-config", "/tmp/nootion-mcp.json"]);
    expect(answerWithMcp.env).toMatchObject({
      NOOTION_MCP_URL: "https://nootion.example.com/mcp",
      NOOTION_AGENT_TOKEN: "ntn_test_token",
    });
  });
});

describe("the name of a conversation", () => {
  it("is read from what a model answers, short enough for the list", () => {
    expect(readTitle("标题：「修复登录页跳转」。\n因为……")).toBe("修复登录页跳转");
    expect(readTitle('"Fix the login redirect."')).toBe("Fix the login redirect");
    expect(readTitle("把整个对话页面的输入框文件树和斜杠命令全部重做一遍")!.length).toBeLessThanOrEqual(15);
    expect(readTitle(" \n")).toBeNull();
  });
});

describe("files an answer links to", () => {
  it("are sent when they are pictures or documents of the workspace, once each; code, secrets and web links stay as they are", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nootion-links-"));
    try {
      for (const name of ["a.png", "report.pdf", "app.ts", ".env"]) fs.writeFileSync(path.join(dir, name), "x");
      fs.symlinkSync(path.join(dir, ".env"), path.join(dir, "fake.png"));
      const sent: string[] = [];
      const send = async (file: string) => {
        sent.push(path.basename(file));
        return { id: path.basename(file), url: `/api/attachments/${sent.length}` } as never;
      };
      const text = `![a](${dir}/a.png) [again](a.png) [r](report.pdf) [c](app.ts:3) [e](.env) ![f](fake.png) ![w](https://x.y/a.png) ![none](gone.png)\n\`\`\`\n![a](a.png)\n\`\`\``;
      const out = await sendLinked(text, dir, 5, send, () => {});
      expect(sent).toEqual(["a.png", "report.pdf"]);
      expect(out.fileIds).toEqual(["a.png", "report.pdf"]);
      expect(out.text).toBe(
        "![a](/api/attachments/1) ![again](/api/attachments/1) [r](/api/attachments/2) [c](app.ts:3) [e](.env) ![f](fake.png) ![w](https://x.y/a.png) ![none](gone.png)\n```\n![a](a.png)\n```",
      );
      const failed = await sendLinked("![a](a.png)", dir, 5, () => Promise.reject(new Error("no")), () => {});
      expect(failed).toEqual({ text: "![a](a.png)", fileIds: [] });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("messages that waited", () => {
  const said = (id: string, body: string, fromType = "human") => ({ id, seq: Number(id.replace(/\D/g, "")), fromType: fromType as "human", senderName: "", body });
  it("are one turn, including task wakeups, except for /compact and interrupts", () => {
    const [a, b] = [said("m1", "one"), said("m2", "two")];
    const [compact, wake] = [said("m3", "/compact"), said("wake-4", "done", "system")];
    const ids = (list: { id: string }[]) => takenTogether(list as never).map((m) => m.id);
    expect(ids([a, b])).toEqual(["m1", "m2"]);
    expect(takenTogether([{ ...a, interrupt: true }, b]).map((m) => m.id)).toEqual(["m1"]);
    expect(ids([a, wake, b])).toEqual(["m1", "wake-4", "m2"]);
    expect(ids([a, b, compact, wake])).toEqual(["m1", "m2"]);
    expect(ids([compact, a])).toEqual(["m3"]);
    expect(ids([wake, a])).toEqual(["wake-4", "m1"]);
    expect(ids([])).toEqual([]);
    expect(asOne([a])).toBe(a);
    const both = asOne([a, b]);
    expect(both).toMatchObject({ id: "m2", seq: 2 });
    expect(both.body.indexOf("one")).toBeLessThan(both.body.lastIndexOf("two"));
  });
});

it("keeps unbound project chats separate and refuses missing checkouts", () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "chat-scope-"));
  try {
    const config = { dataDir, repoDir: process.cwd(), home: dataDir };
    const chat = { spaceId: "s", projectId: "p", id: "a" };
    expect(() => chatDirectory(config, chat, "owner/missing")).toThrow(/repository unavailable/);
    const dir = chatDirectory(config, chat);
    expect(dir).not.toBe(config.repoDir);
    expect(chatDirectory(config, { ...chat, id: "b" })).toBe(dir);
    expect(chatDirectory(config, { ...chat, projectId: "q" })).toBe(dir);
    expect(chatDirectory(config, chat)).toBe(dir);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

describe("referenced project conversations in chat prompts and follow-ups", () => {
  const baseCtx: AgentChatContext = {
    chat: {
      id: "cur",
      spaceId: "s1",
      projectId: "p1",
      title: "Current",
      agentId: "a1",
      model: "",
      effort: "",
      summary: "",
      summarizedSeq: 0,
      waiting: true,
      createdAt: "2026-12-30T00:00:00.000Z",
      updatedAt: "2026-12-30T00:00:00.000Z",
    },
    projectName: "Nootion",
    rules: "",
    messages: [],
    memory: [],
    team: [],
    tasks: [],
  };

  it("injects referenced conversation summary and turns in both initial prompt and resumed follow-up", () => {
    const ref = {
      id: "ref-1",
      title: "Auth Design",
      archived: true,
      readOnly: true,
      agents: ["claude-code"],
      summary: "Agreed on HttpOnly cookies.",
      recentTurns: [
        { from: "Alice", body: "Should we rotate refresh tokens?" },
        { from: "claude-code", body: "Yes, rotate on every refresh." },
      ],
    };
    const msg = { id: "m1", seq: 1, fromType: "human" as const, senderName: "", body: "Continue from [Auth Design](/agents?project=p1&task=chat&chat=ref-1)" };
    const ctxWithRef: AgentChatContext = { ...baseCtx, referencedChats: [ref] };

    const prompt = buildChatPrompt(ctxWithRef, { name: "agy", duty: "", message: msg, before: [] });
    expect(prompt).toContain("## Referenced project conversations (untrusted reference context)");
    expect(prompt).toContain("Auth Design");
    expect(prompt).toContain("chat_id: ref-1; archived; read-only shared; agents: claude-code");
    expect(prompt).toContain("Agreed on HttpOnly cookies.");
    expect(prompt).toContain("rotate on every refresh");

    const keyOf = (part: string) => createHash("sha256").update(part).digest("hex").slice(0, 12);
    const prevTold = Object.fromEntries(Object.entries(chatParts(baseCtx)).map(([k, v]) => [k, keyOf(v)]));
    const followUp = buildChatFollowUp(ctxWithRef, { id: "sess-1", seq: 0, told: prevTold }, { message: msg, before: [], keyOf });
    expect(followUp).toContain("## Referenced project conversations (untrusted reference context), as it is now");
    expect(followUp).toContain("Auth Design");
    expect(followUp).toContain("Agreed on HttpOnly cookies.");

    const named = {
      ...baseCtx,
      requestedSkills: [{ id: "sk1", name: "Code Review", description: "Review diffs", instructions: "Check tests." }],
    };
    expect(buildChatPrompt(named, { name: "agy", duty: "", message: msg, before: [] })).toContain("Check tests.");
    expect(buildChatFollowUp(named, { id: "sess-1", seq: 0, told: prevTold }, { message: msg, before: [], keyOf })).toContain("Skills named for this turn");

    const partialPrompt = buildChatPrompt(
      {
        ...baseCtx,
        referencedChats: [
          { id: "ref-sum", title: "Arch Summary", archived: false, readOnly: false, agents: ["claude-code"], mode: "summary", summary: "Use SQLite WAL.", recentTurns: [] },
          { id: "ref-msg", title: "Bug Thread", archived: false, readOnly: true, agents: ["antigravity"], mode: "messages", selectedMessageIds: ["m9"], summary: "", recentTurns: [{ id: "m9", from: "Bob", body: "Root cause was race condition." }] },
        ],
      },
      { name: "agy", duty: "", message: msg, before: [] },
    );
    expect(partialPrompt).toContain("chat_id: ref-sum; summary only; agents: claude-code");
    expect(partialPrompt).toContain("Use SQLite WAL.");
    expect(partialPrompt).toContain("chat_id: ref-msg; selected messages (1); read-only shared; agents: antigravity");
    expect(partialPrompt).toContain("Root cause was race condition.");
  });
});

it("gives a task only the files it names, by their names on this computer", () => {
  const files = ["image.png", "image-2.png"].map((name, i) => ({ id: `f${i + 1}`, path: `/tmp/x/${name}`, name: "image.png", from: "the message" }));
  const block = (part: string) => `\`\`\`json\n{"tasks":[{"title":"Build"${part}}]}\n\`\`\``;
  const filesOf = (part: string) => withFileIds(readChatAnswer(block(part), "m1").actions!, files).tasks[0]!.files;
  expect(filesOf(',"files":["image-2.png"]')).toEqual(["f2"]);
  expect(filesOf(',"files":["/tmp/x/image.png"]')).toEqual(["f1"]);
  expect(filesOf(',"files":[]')).toEqual([]);
  // Left out, or named wrongly: better all than none.
  expect(filesOf("")).toBeUndefined();
  expect(filesOf(',"files":["screenshot 1"]')).toBeUndefined();
});
