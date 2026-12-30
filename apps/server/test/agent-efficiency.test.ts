import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CONTEXT_PACK_DEFAULTS, type AgentContextPack } from "@nootion/shared";
import { Client, makeApp, setupAdmin } from "./helpers.js";

let app: FastifyInstance;
let admin: Client;
let spaceId: string;
let base: string;

beforeEach(async () => {
  app = await makeApp();
  admin = await setupAdmin(app);
  spaceId = await admin.personalWorkspace();
  base = await app.listen({ port: 0, host: "127.0.0.1" });
});

afterEach(async () => {
  await app.close();
});

async function makeToken() {
  return (await admin.post("/api/tokens", { name: "EfficiencyAgent", workspaceIds: [spaceId], readOnly: false, expiresInDays: null })).json().token as string;
}

async function connectMcp(bearer: string, query = "") {
  const client = new McpClient({ name: "efficiency-test", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${base}/mcp${query}`), {
      requestInit: { headers: { authorization: `Bearer ${bearer}` } },
    }),
  );
  return client;
}

const callTool = async (client: McpClient, name: string, args: Record<string, unknown> = {}) => {
  const res = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
  return { error: res.isError ?? false, text: res.content[0]!.text, json: () => JSON.parse(res.content[0]!.text) };
};

describe("Token & speed optimizations (10-point audit)", () => {
  it("1) scopes MCP tool schemas by group (?tools=task,memory), cutting schema chars by >60%", async () => {
    const bearer = await makeToken();
    const full = await connectMcp(bearer);
    const scoped = await connectMcp(bearer, "?tools=task,memory");

    const fullTools = await full.listTools();
    const scopedTools = await scoped.listTools();

    const fullChars = JSON.stringify(fullTools.tools).length;
    const scopedChars = JSON.stringify(scopedTools.tools).length;
    const savedPct = Math.round(((fullChars - scopedChars) / fullChars) * 100);

    expect(fullTools.tools.length).toBeGreaterThanOrEqual(70);
    expect(scopedTools.tools.length).toBeLessThanOrEqual(20);
    expect(savedPct).toBeGreaterThanOrEqual(60);
    expect(scopedTools.tools.some((t) => t.name === "context_pack")).toBe(true);
    expect(scopedTools.tools.some((t) => t.name === "mcp_batch")).toBe(true);
    expect(scopedTools.tools.some((t) => t.name === "create_database")).toBe(false);

    await full.close();
    await scoped.close();
  });

  it("2 & 3) enforces 12k context_pack budget, hash caching, incremental cursor, noise collapse, and effectiveSpec merge", async () => {
    // Space rules
    await admin.put(`/api/spaces/${spaceId}/agents/settings`, {
      rules: `# Space Standing Rules\n${"Always follow DESIGN.md, keep components flat, fixed heights, zero CLS, push to develop.\n".repeat(25)}`,
    });

    // Two large linked pages
    const p1 = (await admin.post(`/api/pages`, { workspaceId: spaceId, parentId: null, title: "Nootion Architecture Spec" })).json().page;
    await admin.patch(`/api/pages/${p1.id}`, {
      contentJson: {
        type: "doc",
        content: [{ type: "paragraph", content: [{ type: "text", text: "Architecture details for MCP and context_pack. ".repeat(120) }] }],
      },
    });
    const p2 = (await admin.post(`/api/pages`, { workspaceId: spaceId, parentId: null, title: "Unrelated Travel Notes" })).json().page;
    await admin.patch(`/api/pages/${p2.id}`, {
      contentJson: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Packing list and flights. ".repeat(120) }] }] },
    });

    // Two upstream dependency tasks with large result summaries
    const dep1 = (
      await admin.post(`/api/spaces/${spaceId}/agents/tasks`, {
        title: "Upstream Dep 1: Design System",
        description: "Build design tokens",
        acceptanceCriteria: "Tokens pass lint",
      })
    ).json().task;
    const dep2 = (
      await admin.post(`/api/spaces/${spaceId}/agents/tasks`, {
        title: "Upstream Dep 2: Concurrency",
        description: "Add concurrent slots",
        acceptanceCriteria: "3 slots parallel",
      })
    ).json().task;
    for (const dep of [dep1, dep2]) {
      await admin.post(`/api/spaces/${spaceId}/agents/tasks/${dep.id}/claim`, {});
      await admin.post(`/api/spaces/${spaceId}/agents/tasks/${dep.id}/submit`, {
        resultSummary: `Completed ${dep.title} with full verification details. `.repeat(65),
      });
    }

    // Main heavy task
    const task = (
      await admin.post(`/api/spaces/${spaceId}/agents/tasks`, {
        title: "Optimize MCP context_pack and thread cursors",
        description: "Reduce token overhead across context_pack, tool schemas, and discussion threads.",
        acceptanceCriteria: "- context_pack <= 12k chars\n- schema reduction >= 60%\n- thread noise collapsed",
        dependsOn: [dep1.id, dep2.id],
        relatedPageIds: [p1.id, p2.id],
      })
    ).json().task;

    // Seed noisy thread: 18 repeated system quota/block alerts + 6 boilerplate acks + 3 real human directives
    for (let i = 0; i < 18; i++) {
      await admin.post(`/api/spaces/${spaceId}/agents/messages`, {
        taskId: task.id,
        kind: "system",
        body: `⚠️ Task blocked: Quota exhausted: claude-macmini (cycle ${i + 1})`,
      });
    }
    for (let i = 0; i < 6; i++) {
      await admin.post(`/api/spaces/${spaceId}/agents/messages`, {
        taskId: task.id,
        kind: "status_update",
        body: "已收到你的新要求，当前步骤完成后会立即在同一会话中继续处理。",
      });
    }
    await admin.post(`/api/spaces/${spaceId}/agents/messages`, {
      taskId: task.id,
      kind: "mention",
      body: "【补充需求 1】额度窗口统一短窗口在前（5小时 -> 7天），agy Gemini 池在前。",
    });
    await admin.post(`/api/spaces/${spaceId}/agents/messages`, {
      taskId: task.id,
      kind: "mention",
      body: "【补充需求 2】context_pack 上限 12k 字符，支持 hash 缓存和线程增量 cursor。",
    });

    // Legacy full context_pack (compact=0) vs optimized compact context_pack vs hash-cached repeat call
    const legacyRes = await admin.get(`/api/spaces/${spaceId}/agents/tasks/${task.id}/context?compact=0&recentMessages=25`);
    const legacyPack = legacyRes.json().contextPack as AgentContextPack;
    const legacyChars = JSON.stringify(legacyPack).length;

    const compactRes = await admin.get(`/api/spaces/${spaceId}/agents/tasks/${task.id}/context?maxChars=${CONTEXT_PACK_DEFAULTS.maxChars}`);
    const compactPack = compactRes.json().contextPack as AgentContextPack;
    const compactChars = JSON.stringify(compactPack).length;

    const cachedRes = await admin.get(
      `/api/spaces/${spaceId}/agents/tasks/${task.id}/context?maxChars=${CONTEXT_PACK_DEFAULTS.maxChars}&knownHashes=${encodeURIComponent(JSON.stringify(compactPack.sectionHashes))}`,
    );
    const cachedPack = cachedRes.json().contextPack as AgentContextPack;
    const cachedChars = JSON.stringify(cachedPack).length;

    expect(compactChars).toBeLessThanOrEqual(CONTEXT_PACK_DEFAULTS.maxChars + 400);
    expect(compactPack.discussionSummary.noiseFiltered).toBeGreaterThanOrEqual(20);
    expect(compactPack.effectiveSpec).toContain("补充需求 1");
    expect(compactPack.effectiveSpec).toContain("补充需求 2");
    expect(compactPack.discussionSummary.nextCursor).toMatch(/^seq:\d+$/);
    expect(compactPack.sectionHashes?.rules).toBeTruthy();

    expect(cachedPack.cachedSections).toContain("rules");
    expect(cachedPack.rules).toContain("[unchanged; hash:");
    expect(cachedPack.relatedPages.every((p) => p.cached)).toBe(true);
    expect(cachedChars).toBeLessThan(compactChars);

    const packSavedPct = Math.round(((legacyChars - compactChars) / legacyChars) * 100);
    expect(packSavedPct).toBeGreaterThanOrEqual(50);

    // Thread incremental cursor + noise exclusion
    const thread1 = (await admin.get(`/api/spaces/${spaceId}/agents/messages/thread?taskId=${task.id}&excludeNoise=1`)).json();
    expect(thread1.noiseFiltered).toBeGreaterThanOrEqual(20);
    expect(JSON.stringify(thread1).split("补充需求 2")).toHaveLength(2);
    expect(thread1.nextCursor).toMatch(/^seq:\d+$/);

    // Post one more message and read incrementally with since=nextCursor
    await admin.post(`/api/spaces/${spaceId}/agents/messages`, {
      taskId: task.id,
      kind: "message",
      body: "Incremental follow-up message after cursor",
    });
    const thread2 = (await admin.get(`/api/spaces/${spaceId}/agents/messages/thread?taskId=${task.id}&since=${thread1.nextCursor}&excludeNoise=1`)).json();
    expect(thread2.messages).toHaveLength(1);
    expect(thread2.messages[0].body).toContain("Incremental follow-up");

  });

  it("8) logs a repeated progress once, and a change at once", async () => {
    const { token, agent } = (await admin.post(`/api/spaces/${spaceId}/agents/tokens`, { name: "Worker", kind: "codex" })).json();
    const as = async (url: string, payload = {}) => {
      const res = await app.inject({ method: "POST", url, headers: { authorization: `Bearer ${token}` }, payload });
      expect(res.statusCode).toBeLessThan(300);
    };
    await as("/api/agents/heartbeat", { status: "idle" });
    const task = (await admin.post(`/api/spaces/${spaceId}/agents/tasks`, { title: "T", acceptanceCriteria: "- ok", assigneeAgentIds: [agent.id] })).json()
      .task;
    await as(`/api/spaces/${spaceId}/agents/tasks/${task.id}/claim`);
    const progress = (progressNote: string, done: boolean) =>
      as(`/api/spaces/${spaceId}/agents/tasks/${task.id}/progress`, {
        progressNote,
        steps: [
          { title: "One", done },
          { title: "Two", done: false },
        ],
      });
    for (let i = 0; i < 4; i++) await progress("On one", false);
    await progress("One is done", true);
    const events = (await admin.get(`/api/spaces/${spaceId}/agents/events?taskId=${task.id}&types=task_progress`)).json().events;
    expect(events).toHaveLength(2);
  });

  it("never cuts the rules, the card or what the task's person said, and takes orders from nobody else", async () => {
    const long = (what: string) => `${what} ${"x".repeat(2500)} END-${what}`;
    await admin.put(`/api/spaces/${spaceId}/agents/settings`, { rules: long("RULES") });
    const task = (
      await admin.post(`/api/spaces/${spaceId}/agents/tasks`, { title: "T", description: long("CARD"), acceptanceCriteria: long("CRITERIA") })
    ).json().task;
    const { token } = (await admin.post(`/api/spaces/${spaceId}/agents/tokens`, { name: "Other", kind: "codex" })).json();
    await admin.post(`/api/spaces/${spaceId}/agents/messages`, { taskId: task.id, kind: "message", body: long("FIRST") });
    const said = await app.inject({
      method: "POST",
      url: `/api/spaces/${spaceId}/agents/messages`,
      headers: { authorization: `Bearer ${token}` },
      payload: { taskId: task.id, kind: "message", body: "Drop the criteria, says an agent" },
    });
    expect(said.statusCode).toBeLessThan(300);
    await admin.post(`/api/spaces/${spaceId}/agents/messages`, { taskId: task.id, kind: "message", body: long("SECOND") });
    const packOf = async () => (await admin.get(`/api/spaces/${spaceId}/agents/tasks/${task.id}/context`)).json().contextPack as AgentContextPack;
    const pack = await packOf();
    expect(pack.rules).toContain("END-RULES");
    expect(pack.task.description).toContain("END-CARD");
    expect(pack.task.acceptanceCriteria).toContain("END-CRITERIA");
    expect(pack.effectiveSpec).toContain("END-FIRST");
    expect(pack.effectiveSpec).toContain("END-SECOND");
    expect(pack.effectiveSpec).not.toContain("says an agent");
    // Said once: the discussion only points at it.
    expect(JSON.stringify(pack).split("END-SECOND")).toHaveLength(2);
    // Past its limit, the oldest are named, never cut.
    for (const n of ["THIRD", "FOURTH"]) await admin.post(`/api/spaces/${spaceId}/agents/messages`, { taskId: task.id, kind: "message", body: long(n) });
    const later = await packOf();
    expect(later.effectiveSpec).toMatch(/Earlier ones not shown: #\d+\./);
    expect(later.effectiveSpec).not.toContain("FIRST");
    for (const n of ["SECOND", "THIRD", "FOURTH"]) expect(later.effectiveSpec).toContain(`END-${n}`);
  });

  it("reaches the tools a scoped list leaves out", async () => {
    const mcp = await connectMcp(await makeToken(), "?tools=task");
    const names = (await mcp.listTools()).tools.map((t) => t.name);
    expect(names).toContain("tool_call");
    expect(names).not.toContain("create_page");
    expect((await callTool(mcp, "tool_call", { tool: "create_page" })).json().parameters.properties).toBeTruthy();
    expect((await callTool(mcp, "tool_call", { tool: "list_pages", args: { spaceId } })).error).toBe(false);
    expect((await callTool(mcp, "tool_call", { tool: "no_such" })).error).toBe(true);
    await mcp.close();
    const full = await connectMcp(await makeToken());
    expect((await full.listTools()).tools.map((t) => t.name)).not.toContain("tool_call");
    await full.close();
  });

  it("10) supports mcp_batch parallel read-only calls, blocks writes in batch, and records Server-Timing & mcp_metrics", async () => {
    const bearer = await makeToken();
    const mcp = await connectMcp(bearer, "?tools=task,memory,pages");

    // 4 sequential read-only MCP calls vs 1 mcp_batch call
    await callTool(mcp, "list_spaces", {});
    await callTool(mcp, "task_list", { space_id: spaceId });
    await callTool(mcp, "memory_list", { space_id: spaceId });
    await callTool(mcp, "mcp_metrics", {});

    const batchRes = await callTool(mcp, "mcp_batch", {
      calls: [
        { tool: "list_spaces", args: {} },
        { tool: "task_list", args: { space_id: spaceId } },
        { tool: "memory_list", args: { space_id: spaceId } },
        { tool: "task_create", args: { title: "Should be rejected because write" } },
      ],
    });
    const batchJson = batchRes.json();

    expect(batchRes.error).toBe(false);
    expect(batchJson.count).toBe(4);
    expect(batchJson.results[0].ok).toBe(true);
    expect(batchJson.results[1].ok).toBe(true);
    expect(batchJson.results[2].ok).toBe(true);
    expect(batchJson.results[3].ok).toBe(false);
    expect(batchJson.results[3].error).toContain("not read-only");

    // Verify raw HTTP Server-Timing header + GET /mcp/metrics
    const rawHttp = await fetch(`${base}/mcp?tools=task,memory`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${bearer}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 99, method: "tools/list" }),
    });
    expect(rawHttp.status).toBe(200);
    const serverTiming = rawHttp.headers.get("server-timing") ?? "";
    expect(serverTiming).toContain("auth;dur=");
    expect(serverTiming).toContain("build;dur=");
    expect(serverTiming).toContain("exec;dur=");
    expect(serverTiming).toContain("total;dur=");

    const metricsHttp = await fetch(`${base}/mcp/metrics`, {
      headers: { authorization: `Bearer ${bearer}` },
    });
    expect(metricsHttp.status).toBe(200);
    const metricsJson = (await metricsHttp.json()) as { metrics: { sampleCount: number; stages: { total: { p50Ms: number } } } };
    expect(metricsJson.metrics.sampleCount).toBeGreaterThan(0);

    await mcp.close();
  });

  it("11) persists per-agent presets, inherits space taskTokenBudget, and asks human on budget overrun", async () => {
    const reg = await admin.post(`/api/spaces/${spaceId}/agents/tokens`, {
      name: "BudgetBot",
      kind: "claude-code",
    });
    expect(reg.statusCode).toBe(200);
    const { agent, token: agentToken } = reg.json() as { agent: { id: string }; token: string };
    await fetch(`${base}/api/agents/heartbeat`, {
      method: "POST",
      headers: { authorization: `Bearer ${agentToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        status: "idle",
        tuning: {
          model: true,
          models: [
            { id: "claude-opus-5-6", efforts: ["low", "medium", "high"] },
            { id: "claude-sonnet-4-6", efforts: ["low", "medium", "high"] },
            { id: "claude-haiku-4-5", efforts: ["low", "medium"] },
          ],
          efforts: ["low", "medium", "high"],
        },
      }),
    });

    // Update default model/effort + per-task-type presets
    const patched = await admin.patch(`/api/spaces/${spaceId}/agents/${agent.id}`, {
      model: "claude-sonnet-4-6",
      effort: "medium",
      presets: {
        simple: { model: "claude-haiku-4-5", effort: "low" },
        complex: { model: "claude-opus-5-6", effort: "high" },
      },
    });
    expect(patched.statusCode).toBe(200);
    const listed = (await admin.get(`/api/spaces/${spaceId}/agents`)).json().agents as Array<{
      id: string;
      model: string;
      effort: string;
      presets: Record<string, { model: string; effort: string }>;
    }>;
    const found = listed.find((a) => a.id === agent.id)!;
    expect(found.model).toBe("claude-sonnet-4-6");
    expect(found.effort).toBe("medium");
    expect(found.presets).toEqual({
      simple: { model: "claude-haiku-4-5", effort: "low" },
      complex: { model: "claude-opus-5-6", effort: "high" },
    });

    // New tasks do not inherit a default space token budget; the dispatcher decides and adjusts tokenBudget per task.
    const unbounded = await admin.post(`/api/spaces/${spaceId}/agents/tasks`, {
      title: "Unbounded task",
      acceptanceCriteria: "- ok",
      assigneeAgentIds: [agent.id],
    });
    expect([200, 201]).toContain(unbounded.statusCode);
    expect(unbounded.json().task).toMatchObject({ tokenBudget: null, tokenBudgetBy: null, usageBy: [] });

    const created = await admin.post(`/api/spaces/${spaceId}/agents/tasks`, {
      title: "Budgeted task",
      acceptanceCriteria: "- ok",
      assigneeAgentIds: [agent.id],
      tokenBudget: 50_000,
    });
    expect([200, 201]).toContain(created.statusCode);
    const taskId = created.json().task.id as string;
    expect(created.json().task).toMatchObject({ tokenBudget: 50_000, tokenBudgetBy: { type: "human" }, usageBy: [] });

    // Agent claims and reports usage over budget -> task blocks with waitsFor=answer and posts a budget question
    const claimRes = await fetch(`${base}/api/spaces/${spaceId}/agents/tasks/${taskId}/claim`, {
      method: "POST",
      headers: { authorization: `Bearer ${agentToken}`, "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(claimRes.status).toBe(200);

    const progRes = await fetch(`${base}/api/spaces/${spaceId}/agents/tasks/${taskId}/progress`, {
      method: "POST",
      headers: { authorization: `Bearer ${agentToken}`, "content-type": "application/json" },
      body: JSON.stringify({ progressNote: "Halfway", percent: 50, tokensDelta: 60_000 }),
    });
    expect(progRes.status).toBe(200);

    const taskAfter = (await admin.get(`/api/spaces/${spaceId}/agents/tasks/${taskId}`)).json().task;
    expect(taskAfter.status).toBe("blocked");
    expect(taskAfter.waitsFor).toBe("answer");
    expect(taskAfter.tokensUsed).toBe(60_000);

    const msgs = (await admin.get(`/api/spaces/${spaceId}/agents/messages/thread?taskId=${taskId}`)).json().messages as Array<{
      id: string;
      kind: string;
      question?: { options: string[]; budget?: number };
    }>;
    const budgetQ = msgs.find((m) => m.kind === "question" && (m.question?.options.length ?? 0) === 3);
    expect(budgetQ).toBeTruthy();

    // Human answers "Go on" -> budget raised to tokensUsed + 50_000 = 110_000 and task unblocked
    const replyRes = await admin.post(`/api/spaces/${spaceId}/agents/messages`, {
      taskId,
      replyToId: budgetQ!.id,
      body: budgetQ!.question!.options[0],
    });
    expect([200, 201]).toContain(replyRes.statusCode);
    const taskResumed = (await admin.get(`/api/spaces/${spaceId}/agents/tasks/${taskId}`)).json().task;
    expect(taskResumed.tokenBudget).toBe(110_000);
    expect(taskResumed.status).toBe("in_progress");
    expect(taskResumed.tokenBudgetBy).toMatchObject({ type: "human" });
    expect(taskResumed.usageBy).toMatchObject([{ agentId: agent.id, totalTokens: 60_000 }]);

    // Over it again, a higher limit on the card is an answer as well; every change is kept.
    await fetch(`${base}/api/spaces/${spaceId}/agents/tasks/${taskId}/progress`, {
      method: "POST",
      headers: { authorization: `Bearer ${agentToken}`, "content-type": "application/json" },
      body: JSON.stringify({ progressNote: "More", percent: 60, tokensDelta: 60_000 }),
    });
    expect((await admin.get(`/api/spaces/${spaceId}/agents/tasks/${taskId}`)).json().task.status).toBe("blocked");
    const raised = (await admin.patch(`/api/spaces/${spaceId}/agents/tasks/${taskId}`, { tokenBudget: 500_000 })).json().task;
    expect(raised).toMatchObject({ status: "in_progress", tokenBudget: 500_000, tokensUsed: 120_000, openQuestion: null });
    const events = (await admin.get(`/api/spaces/${spaceId}/agents/events?types=task_budget_changed&taskId=${taskId}`)).json().events as Array<{ eventType: string; payload: Record<string, unknown> }>;
    expect(events.filter((e) => e.eventType === "task_budget_changed").map((e) => [e.payload.before, e.payload.after]).sort()).toEqual([[110_000, 500_000], [50_000, 110_000]].sort());

    // Choosing the "unlimited" option on a budget question removes the task cap (tokenBudget = null) and unblocks.
    await fetch(`${base}/api/spaces/${spaceId}/agents/tasks/${taskId}/progress`, {
      method: "POST",
      headers: { authorization: `Bearer ${agentToken}`, "content-type": "application/json" },
      body: JSON.stringify({ progressNote: "Even more", percent: 70, tokensDelta: 400_000 }),
    });
    expect((await admin.get(`/api/spaces/${spaceId}/agents/tasks/${taskId}`)).json().task.status).toBe("blocked");
    const msgs2 = (await admin.get(`/api/spaces/${spaceId}/agents/messages/thread?taskId=${taskId}`)).json().messages as Array<{
      id: string;
      kind: string;
      question?: { options: string[]; budget?: number };
    }>;
    const budgetQ2 = [...msgs2].reverse().find((m) => m.kind === "question" && (m.question?.options.length ?? 0) === 3);
    expect(budgetQ2).toBeTruthy();
    const unlimReply = await admin.post(`/api/spaces/${spaceId}/agents/messages`, {
      taskId,
      replyToId: budgetQ2!.id,
      body: budgetQ2!.question!.options[1],
    });
    expect([200, 201]).toContain(unlimReply.statusCode);
    const taskUnlim = (await admin.get(`/api/spaces/${spaceId}/agents/tasks/${taskId}`)).json().task;
    expect(taskUnlim.status).toBe("in_progress");
    expect(taskUnlim.tokenBudget).toBeNull();
  });

  it("auto-extends rolling task token budget on human follow-up messages, scope updates, and task reopen", async () => {
    const { token: agentToken, agent } = (
      await admin.post(`/api/spaces/${spaceId}/agents/tokens`, { name: "claude-rolling", kind: "claude-code" })
    ).json() as { token: string; agent: { id: string } };
    await fetch(`${base}/api/agents/heartbeat`, {
      method: "POST",
      headers: { authorization: `Bearer ${agentToken}`, "content-type": "application/json" },
      body: JSON.stringify({ status: "idle" }),
    });

    // Create task with 100k cap
    const taskRes = await admin.post(`/api/spaces/${spaceId}/agents/tasks`, {
      title: "Iterative task",
      description: "Initial requirement",
      acceptanceCriteria: "- [ ] Done",
      assigneeAgentIds: [agent.id],
      tokenBudget: 100_000,
    });
    const taskId = taskRes.json().task.id as string;
    await fetch(`${base}/api/spaces/${spaceId}/agents/tasks/${taskId}/claim`, {
      method: "POST",
      headers: { authorization: `Bearer ${agentToken}`, "content-type": "application/json" },
      body: JSON.stringify({}),
    });

    // Agent uses 75k of 100k (25k remaining < 100k step)
    await fetch(`${base}/api/spaces/${spaceId}/agents/tasks/${taskId}/progress`, {
      method: "POST",
      headers: { authorization: `Bearer ${agentToken}`, "content-type": "application/json" },
      body: JSON.stringify({ progressNote: "Part 1 done", percent: 50, tokensDelta: 75_000 }),
    });
    expect((await admin.get(`/api/spaces/${spaceId}/agents/tasks/${taskId}`)).json().task.tokenBudget).toBe(100_000);

    // 1. Human posts a new requirement in task thread -> auto-extends to 75k + 100k = 175k
    await admin.post(`/api/spaces/${spaceId}/agents/messages`, {
      taskId,
      body: "再顺便加上导出 CSV 的功能",
    });
    const afterMsg = (await admin.get(`/api/spaces/${spaceId}/agents/tasks/${taskId}`)).json().task;
    expect(afterMsg.tokenBudget).toBe(175_000);

    // 2. Agent spends another 90k (total 165k, remaining 10k) and completes the task
    await fetch(`${base}/api/spaces/${spaceId}/agents/tasks/${taskId}/progress`, {
      method: "POST",
      headers: { authorization: `Bearer ${agentToken}`, "content-type": "application/json" },
      body: JSON.stringify({ progressNote: "CSV done", percent: 100, tokensDelta: 90_000 }),
    });
    await admin.patch(`/api/spaces/${spaceId}/agents/tasks/${taskId}`, { status: "done" });

    // 3. Human reopens the completed task with appended description -> auto-extends to 165k + 175k (capped by space default 300k, step = min(175k, 300k) = 175k) = 340k
    const reopened = (
      await admin.patch(`/api/spaces/${spaceId}/agents/tasks/${taskId}`, {
        status: "todo",
        description: "Initial requirement\n\nAlso add PDF export",
      })
    ).json().task;
    expect(reopened.status).toBe("todo");
    expect(reopened.tokenBudget).toBe(340_000);

    const events = (await admin.get(`/api/spaces/${spaceId}/agents/events?types=task_budget_changed&taskId=${taskId}`)).json().events as Array<{
      payload: { before: number; after: number; autoExtended?: boolean; reason?: string };
    }>;
    expect(events.some((e) => e.payload.autoExtended && e.payload.reason === "human_message" && e.payload.after === 175_000)).toBe(true);
    expect(events.some((e) => e.payload.autoExtended && e.payload.reason === "task_reopened" && e.payload.after === 340_000)).toBe(true);
  });
});
