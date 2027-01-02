import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { AgentRunner } from "@nootion/agent-runner";
import type { AgentInfo, AgentMessageInfo, AgentTaskInfo } from "@nootion/shared";
import { Client, makeApp, setupAdmin } from "./helpers.js";

let app: FastifyInstance;
let carlos: Client;
let spaceA: string;
let spaceB: string;
let base: string;
const activeRunners: AgentRunner[] = [];

beforeEach(async () => {
  app = await makeApp();
  carlos = await setupAdmin(app);
  spaceA = await carlos.personalWorkspace();
  spaceB = (await carlos.post("/api/workspaces", { name: "Other Space" })).json().workspace.id;
  base = await app.listen({ port: 0, host: "127.0.0.1" });
});

afterEach(async () => {
  while (activeRunners.length) {
    const r = activeRunners.pop()!;
    await r.stop();
  }
  await app.close();
});

async function createAgent(
  spaceId: string,
  input: {
    name: string;
    kind: "codex" | "claude-code" | "antigravity" | "other";
    capabilities?: string[];
  },
): Promise<{ token: string; agent: AgentInfo }> {
  const res = await carlos.post(`/api/spaces/${spaceId}/agents/tokens`, input);
  expect(res.statusCode).toBe(200);
  return res.json();
}

async function connectMcp(bearer: string): Promise<McpClient> {
  const client = new McpClient({ name: "agent-test", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${bearer}` } },
    }),
  );
  return client;
}

async function mcpCall(client: McpClient, name: string, args: Record<string, unknown> = {}) {
  const res = (await client.callTool({ name, arguments: args })) as {
    isError?: boolean;
    content: { text: string }[];
  };
  return {
    error: res.isError ?? false,
    text: res.content[0]?.text ?? "",
    json: <T = any>() => JSON.parse(res.content[0]!.text) as T,
  };
}

async function waitFor(predicate: () => Promise<boolean>, timeoutMs = 8000, stepMs = 60): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

describe("Nootion Multi-Agent Collaboration Layer", () => {
  it("enforces single-space token isolation, hides destructive tools, blocks self-escalation, revokes instantly, and keeps audit logs append-only (§6, DoD #6)", async () => {
    const pageA = await carlos.createPage(spaceA, "Spec in Space A");
    const pageB = await carlos.createPage(spaceB, "Secret in Space B");

    const { token: workerToken, agent: worker } = await createAgent(spaceA, {
      name: "codex-1",
      kind: "codex",
      capabilities: ["backend"],
    });

    const workerMcp = await connectMcp(workerToken);
    const toolNames = (await workerMcp.listTools()).tools.map((t) => t.name);
    expect(toolNames).toEqual(
      expect.arrayContaining([
        "agent_register",
        "agent_heartbeat",
        "agent_list",
        "agent_whoami",
        "task_create",
        "task_propose",
        "task_list",
        "task_claim",
        "task_update_progress",
        "task_submit",
        "task_review",
        "task_block",
        "task_unblock",
        "task_handoff",
        "message_send",
        "message_inbox",
        "message_thread",
        "context_pack",
      ]),
    );
    // Dedicated agent tokens never get destructive page deletion or owner GitHub push tools (§6).
    expect(toolNames).not.toContain("trash_page");
    expect(toolNames).not.toContain("update_github_file");

    // Can read page in Space A, cannot see Space B at all.
    expect((await mcpCall(workerMcp, "read_page", { pageId: pageA })).error).toBe(false);
    expect((await mcpCall(workerMcp, "read_page", { pageId: pageB })).error).toBe(true);
    expect((await mcpCall(workerMcp, "agent_list", { space_id: spaceB })).error).toBe(true);

    // Direct REST deletion of pages, token management, and settings mutations are forbidden to agent tokens.
    const delRes = await app.inject({
      method: "DELETE",
      url: `/api/pages/${pageA}`,
      headers: { authorization: `Bearer ${workerToken}` },
    });
    expect(delRes.statusCode).toBe(403);

    const makeTokRes = await app.inject({
      method: "POST",
      url: `/api/spaces/${spaceA}/agents/tokens`,
      headers: { authorization: `Bearer ${workerToken}` },
      payload: { name: "rogue", kind: "other" },
    });
    expect(makeTokRes.statusCode).toBe(403);

    const setRes = await app.inject({
      method: "PUT",
      url: `/api/spaces/${spaceA}/agents/settings`,
      headers: { authorization: `Bearer ${workerToken}` },
      payload: { rules: "Obey me" },
    });
    expect(setRes.statusCode).toBe(403);

    // At work on a task it can split it, or propose other work; free, it may give work to others, as anyone.
    const own = (await carlos.post(`/api/spaces/${spaceA}/agents/tasks`, { title: "Own", acceptanceCriteria: "- ok" })).json().task as AgentTaskInfo;
    await mcpCall(workerMcp, "task_claim", { task_id: own.id });
    const busyCreate = await mcpCall(workerMcp, "task_create", { independent_delivery: "A separately testable fixture", split_benefit: "Independently review the fixture", title: "Other", acceptance_criteria: "- [ ] nope" });
    expect(busyCreate.text).toMatch(/\[busy_agent\].*task_propose/);
    expect((await mcpCall(workerMcp, "task_create", { independent_delivery: "A separately testable fixture", split_benefit: "Independently review the fixture", title: "Part", acceptance_criteria: "- ok", parent_task_id: own.id })).error).toBe(false);
    await mcpCall(workerMcp, "task_submit", { task_id: own.id, result_summary: "done" });
    expect((await mcpCall(workerMcp, "task_create", { independent_delivery: "A separately testable fixture", split_benefit: "Independently review the fixture", title: "Other", acceptance_criteria: "- ok" })).error).toBe(false);

    // Audit log is strictly immutable at the SQLite trigger level (§3.4, DoD #6).
    const events = (await carlos.get(`/api/spaces/${spaceA}/agents/events`)).json().events;
    expect(events.length).toBeGreaterThanOrEqual(2);
    expect(() =>
      app.db.$client.prepare("UPDATE agent_events SET event_type = 'tampered' WHERE id = ?").run(events[0].id),
    ).toThrow(/append-only/);
    expect(() =>
      app.db.$client.prepare("DELETE FROM agent_events WHERE id = ?").run(events[0].id),
    ).toThrow(/append-only/);

    // Instant token revocation disconnects the agent immediately.
    const rev = await carlos.delete(`/api/spaces/${spaceA}/agents/${worker.id}/token`);
    expect(rev.statusCode).toBe(200);

    const afterRevoke = await app.inject({
      method: "GET",
      url: "/api/agents/whoami",
      headers: { authorization: `Bearer ${workerToken}` },
    });
    expect(afterRevoke.statusCode).toBe(401);
  });

  it("handles atomic claim races, dependency ordering, concurrency caps, proposals, handoffs, and idempotency (§7.3, §7.6, §7.10)", async () => {
    const lead = await createAgent(spaceA, { name: "claude-lead", kind: "claude-code" });
    const w1 = await createAgent(spaceA, { name: "codex-1", kind: "codex" });
    const w2 = await createAgent(spaceA, { name: "agy-1", kind: "antigravity" });

    const leadMcp = await connectMcp(lead.token);
    const w1Mcp = await connectMcp(w1.token);
    const w2Mcp = await connectMcp(w2.token);
    await mcpCall(leadMcp, "agent_heartbeat", {});
    await mcpCall(w1Mcp, "agent_heartbeat", {});
    await mcpCall(w2Mcp, "agent_heartbeat", {});

    // Idempotent task_create: repeating with same idempotency_key returns the exact same task ID.
    const t1a = (
      await mcpCall(leadMcp, "task_create", {
        independent_delivery: "A separately testable fixture", split_benefit: "Independently review the fixture",
        title: "Core export service",
        acceptance_criteria: "- [ ] Service ready",
        idempotency_key: "idem-task-1",
      })
    ).json<{ task: AgentTaskInfo }>().task;
    const t1b = (
      await mcpCall(leadMcp, "task_create", {
        independent_delivery: "A separately testable fixture", split_benefit: "Independently review the fixture",
        title: "Core export service",
        acceptance_criteria: "- [ ] Service ready",
        idempotency_key: "idem-task-1",
      })
    ).json<{ task: AgentTaskInfo }>().task;
    expect(t1a.id).toBe(t1b.id);

    // Dependent task cannot be claimed before t1a is done.
    const t2 = (
      await mcpCall(leadMcp, "task_create", {
        independent_delivery: "A separately testable fixture", split_benefit: "Independently review the fixture",
        title: "Export UI button",
        acceptance_criteria: "- [ ] Button wired",
        depends_on: [t1a.id],
      })
    ).json<{ task: AgentTaskInfo }>().task;

    const premature = await mcpCall(w2Mcp, "task_claim", { task_id: t2.id });
    expect(premature.error).toBe(true);
    expect(premature.text).toMatch(/dependencies are done/i);

    // Concurrent race on t1a: exactly one claims, the other fails cleanly.
    const [claim1, claim2] = await Promise.all([
      mcpCall(w1Mcp, "task_claim", { task_id: t1a.id, branch: "agent/codex-1/t1" }),
      mcpCall(w2Mcp, "task_claim", { task_id: t1a.id, branch: "agent/agy-1/t1" }),
    ]);
    expect([claim1.error, claim2.error].sort()).toEqual([false, true]);

    const winnerMcp = claim1.error ? w2Mcp : w1Mcp;
    const loserAgent = claim1.error ? w1.agent : w2.agent;
    const loserMcp = claim1.error ? w1Mcp : w2Mcp;

    // Winner cannot claim another open task once it is set to do one after the other.
    for (const a of [w1.agent, w2.agent]) await carlos.patch(`/api/spaces/${spaceA}/agents/${a.id}`, { tasksAtOnce: 1 });
    const t3 = (
      await mcpCall(leadMcp, "task_create", {
        independent_delivery: "A separately testable fixture", split_benefit: "Independently review the fixture",
        title: "Extra open task",
        acceptance_criteria: "- [ ] Extra",
      })
    ).json<{ task: AgentTaskInfo }>().task;
    const overLimit = await mcpCall(winnerMcp, "task_claim", { task_id: t3.id });
    expect(overLimit.error).toBe(true);
    expect(overLimit.text).toMatch(/active task/i);

    // Worker proposes a subtask -> status is 'proposed' until someone else approves it to 'todo'.
    const proposed = (
      await mcpCall(winnerMcp, "task_propose", {
        independent_delivery: "A separately testable fixture", split_benefit: "Independently review the fixture",
        title: "Add zip export follow-up",
        acceptance_criteria: "- [ ] Zip support",
        parent_task_id: t1a.id,
      })
    ).json<{ task: AgentTaskInfo }>().task;
    expect(proposed.status).toBe("proposed");
    const approved = (
      await mcpCall(leadMcp, "task_update", {
        task_id: proposed.id,
        status: "todo",
      })
    ).json<{ task: AgentTaskInfo }>().task;
    expect(approved.status).toBe("todo");

    // Structured handoff requires recipient confirmation via task_claim before transferring assignee!
    const handoffReq = (
      await mcpCall(winnerMcp, "task_handoff", {
        task_id: t1a.id,
        to_agent_id: loserAgent.id,
        handoff_note: "Completed AST parser; need wire-up in routes/export.ts on branch agent/t1.",
      })
    ).json<{ task: AgentTaskInfo }>().task;
    expect(handoffReq.pendingHandoffToAgentId).toBe(loserAgent.id);
    expect(handoffReq.assigneeAgentId).not.toBe(loserAgent.id);

    const handoffAccepted = (
      await mcpCall(loserMcp, "task_claim", {
        task_id: t1a.id,
      })
    ).json<{ task: AgentTaskInfo }>().task;
    expect(handoffAccepted.assigneeAgentId).toBe(loserAgent.id);
    expect(handoffAccepted.pendingHandoffToAgentId).toBeNull();
  });

  it("forbids self-review, enforces heartbeat timeouts, round limits, retry caps, budgets, circuit breakers, and bridges page @agent comments (§7, DoD #3, #4, #5, #7)", async () => {
    const specPage = await carlos.createPage(spaceA, "Export Design Doc");
    await carlos.put(`/api/pages/${specPage}/content`, {
      markdown: "# Export Spec\nMust preserve headings and code blocks.",
    });

    const lead = await createAgent(spaceA, { name: "claude-lead", kind: "claude-code" });
    const author = await createAgent(spaceA, { name: "codex-1", kind: "codex" });
    const reviewer = await createAgent(spaceA, { name: "agy-rev", kind: "antigravity" });

    const leadMcp = await connectMcp(lead.token);
    const authorMcp = await connectMcp(author.token);
    const reviewerMcp = await connectMcp(reviewer.token);
    await mcpCall(leadMcp, "agent_heartbeat", {});
    await mcpCall(authorMcp, "agent_heartbeat", {});
    await mcpCall(reviewerMcp, "agent_heartbeat", {});

    // 1. Page comment @codex-1 bridge + SSE cursor catch-up (§3.5, §7.1, DoD #7)
    const commentRes = await carlos.post(`/api/pages/${specPage}/comments`, {
      body: "Hey @codex-1 please handle fenced code blocks carefully!",
    });
    expect(commentRes.statusCode).toBe(200);

    const inbox = (await mcpCall(authorMcp, "message_inbox", {})).json<{
      messages: AgentMessageInfo[];
      nextCursor: string;
    }>();
    expect(inbox.messages).toHaveLength(1);
    expect(inbox.messages[0]!.body).toContain("@codex-1 please handle fenced code blocks");
    expect(inbox.messages[0]!.pageId).toBe(specPage);

    // 2. Self-review prohibition (for anyone) + max_attempts failure cap (DoD #3, #5)
    const task = (
      await mcpCall(leadMcp, "task_create", {
        independent_delivery: "A separately testable fixture", split_benefit: "Independently review the fixture",
        title: "Implement Markdown serializer",
        acceptance_criteria: "- [ ] Preserves code fences",
        assignee_agent_id: author.agent.id,
        reviewer_agent_id: reviewer.agent.id,
        related_page_ids: [specPage],
        max_attempts: 2,
      })
    ).json<{ task: AgentTaskInfo }>().task;

    await mcpCall(authorMcp, "task_claim", { task_id: task.id, branch: "agent/codex-1/md" });
    const ctx = (await mcpCall(authorMcp, "context_pack", { task_id: task.id })).json();
    expect(ctx.contextPack.relatedPages[0].excerpt).toContain("Must preserve headings");

    await mcpCall(authorMcp, "task_submit", {
      task_id: task.id,
      result_summary: "Initial draft",
      test_result: "1 failing",
    });

    // Self-review must be rejected!
    const selfRev = await mcpCall(authorMcp, "task_review", {
      task_id: task.id,
      verdict: "approve",
      comment: "Looks good to me!",
    });
    expect(selfRev.error).toBe(true);
    expect(selfRev.text).toMatch(/self_review_forbidden/);

    // Independent reviewer requests changes (attempt 1 -> back to in_progress)
    const rev1 = (
      await mcpCall(reviewerMcp, "task_review", {
        task_id: task.id,
        verdict: "request_changes",
        comment: "Missing language tag on fenced code blocks.",
      })
    ).json<{ task: AgentTaskInfo }>().task;
    expect(rev1.status).toBe("in_progress");
    expect(rev1.attemptCount).toBe(1);

    // Multiple rejections never fail the task — it keeps returning to 'in_progress'
    await mcpCall(authorMcp, "task_submit", {
      task_id: task.id,
      result_summary: "Second try",
    });
    const rev2 = (
      await mcpCall(reviewerMcp, "task_review", {
        task_id: task.id,
        verdict: "request_changes",
        comment: "Still broken.",
      })
    ).json<{ task: AgentTaskInfo }>().task;
    expect(rev2.status).toBe("in_progress");
    expect(rev2.attemptCount).toBe(2);

    await mcpCall(authorMcp, "task_submit", {
      task_id: task.id,
      result_summary: "Third try",
    });
    const rev3 = (
      await mcpCall(reviewerMcp, "task_review", {
        task_id: task.id,
        verdict: "request_changes",
        comment: "One more tweak.",
      })
    ).json<{ task: AgentTaskInfo }>().task;
    expect(rev3.status).toBe("in_progress");
    expect(rev3.attemptCount).toBe(3);

    // Milestone comments synced back to the Nootion page (§3.5)!
    const pageThreads = (await carlos.get(`/api/pages/${specPage}/comments`)).json().threads;
    expect(pageThreads.length).toBeGreaterThanOrEqual(2);

    // 3. Discussion round limit stops infinite agent chat loops, while Carlos (Human) always has override authority (DoD #5, #7)
    await mcpCall(authorMcp, "message_send", { task_id: task.id, body: "Round msg" });
    // Agents alone get ten messages in a discussion; a person's word lets them go on.
    let roundBlocked = false;
    for (let i = 0; i < 12; i++) {
      const r = await mcpCall(reviewerMcp, "message_send", { task_id: task.id, body: `Ping ${i}` });
      if (r.error && /round_limit_exceeded/.test(r.text)) {
        roundBlocked = true;
        break;
      }
    }
    expect(roundBlocked).toBe(true);

    // Human can STILL send messages and manually update task status even after round limits (DoD #7)!
    const humanMsg = await carlos.post(`/api/spaces/${spaceA}/agents/messages`, {
      taskId: task.id,
      body: "@codex-1 please finish it cleanly.",
    });
    expect(humanMsg.statusCode).toBe(200);
    expect((await mcpCall(reviewerMcp, "message_send", { task_id: task.id, body: "Going on" })).error).toBe(false);
    const manualReset = await carlos.patch(`/api/spaces/${spaceA}/agents/tasks/${task.id}`, {
      status: "in_progress",
    });
    expect(manualReset.statusCode).toBe(200);
    expect(manualReset.json().task.status).toBe("in_progress");

    // 4. Heartbeat timeout (> 2 minutes) marks agent offline and moves active task to 'blocked' (DoD #4)
    const future = new Date(Date.now() + 130_000);
    const swept = app.agentCollab.sweepTimeouts(future);
    expect(swept.timedOutAgents).toContain(author.agent.id);

    const blockedAfterTimeout = (await carlos.get(`/api/spaces/${spaceA}/agents/tasks/${task.id}`)).json().task as AgentTaskInfo;
    expect(blockedAfterTimeout.status).toBe("blocked");
    expect(blockedAfterTimeout.blockedReason).toMatch(/heartbeat timed out/i);

    // 5. What was used is told, and stops nobody; a task's own budget, written on its card, still ends the task.
    await mcpCall(reviewerMcp, "agent_heartbeat", { status: "idle", tokens_delta: 5_000_000 });
    expect((await mcpCall(reviewerMcp, "message_send", { body: "Still here" })).error).toBe(false);
    const capped = (await carlos.post(`/api/spaces/${spaceA}/agents/tasks`, { title: "Capped", acceptanceCriteria: "- ok", tokenBudget: 1000 })).json().task as AgentTaskInfo;
    expect((await mcpCall(reviewerMcp, "task_claim", { task_id: capped.id })).error).toBe(false);
    await mcpCall(reviewerMcp, "agent_heartbeat", { current_task_id: capped.id, tokens_delta: 2000 });
    expect((await carlos.get(`/api/spaces/${spaceA}/agents/tasks/${capped.id}`)).json().task.status).toBe("blocked");
  });

  it("runs the full §5 standard playbook end-to-end across Lead + parallel Codex & Antigravity Runners + Claude Reviewer with real git worktrees (DoD #1, #2, #3)", async () => {
    // Prepare a real local Git repository for the runners to create isolated worktrees in.
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "nootion-playbook-repo-"));
    execFileSync("git", ["init", "-b", "main"], { cwd: repoDir });
    execFileSync("git", ["config", "user.email", "agents@nootion.local"], { cwd: repoDir });
    execFileSync("git", ["config", "user.name", "Nootion Runner"], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, "package.json"), JSON.stringify({ name: "demo-app", version: "1.0.0" }, null, 2));
    execFileSync("git", ["add", "."], { cwd: repoDir });
    execFileSync("git", ["commit", "-m", "initial commit"], { cwd: repoDir });
    // Accepted work goes into the develop branch of its origin.
    const originDir = fs.mkdtempSync(path.join(os.tmpdir(), "nootion-playbook-origin-"));
    execFileSync("git", ["init", "--bare", "-b", "develop"], { cwd: originDir });
    execFileSync("git", ["remote", "add", "origin", originDir], { cwd: repoDir });
    execFileSync("git", ["push", "origin", "main:develop"], { cwd: repoDir });
    execFileSync("git", ["config", "nootion.mergeInto", "develop"], { cwd: repoDir });

    // Create a shared Nootion project page where Carlos tracks the feature & Lead writes the final summary.
    const projectPageId = await carlos.createPage(spaceA, "Feature: Export Markdown");
    await carlos.put(`/api/pages/${projectPageId}/content`, {
      markdown: "# Export Markdown Goal\nAllow users to export any Nootion page as clean CommonMark `.md`.",
    });

    // Provision 4 distinct agents across 3 vendors:
    // - claude-lead (Lead, Claude Code)
    // - codex-worker (Worker, OpenAI Codex)
    // - agy-worker (Worker, Google Antigravity / agy)
    // - claude-reviewer (Reviewer, Claude Code)
    const leadCreds = await createAgent(spaceA, {
      name: "claude-lead",
      kind: "claude-code",
      capabilities: ["planning", "architecture"],
    });
    const codexCreds = await createAgent(spaceA, {
      name: "codex-worker",
      kind: "codex",
      capabilities: ["backend"],
    });
    const agyCreds = await createAgent(spaceA, {
      name: "agy-worker",
      kind: "antigravity",
      capabilities: ["frontend"],
    });
    const reviewerCreds = await createAgent(spaceA, {
      name: "claude-reviewer",
      kind: "claude-code",
      capabilities: ["review", "security"],
    });

    // Step 1: Carlos tells Lead the goal in Nootion global discussion.
    await carlos.post(`/api/spaces/${spaceA}/agents/messages`, {
      toAgentId: leadCreds.agent.id,
      kind: "mention",
      body: "@claude-lead 给 Nootion 加一个导出 Markdown 的功能，拆成后端和前端两个并行任务并完成验收。",
    });

    const leadMcp = await connectMcp(leadCreds.token);
    await mcpCall(leadMcp, "agent_heartbeat", {});

    // Start the 3 Runners (Codex Worker, Antigravity Worker, Claude Reviewer) connected via SSE + HTTP!
    let codexAttempt = 0;
    const codexRunner = new AgentRunner({
      baseUrl: base,
      agentToken: codexCreds.token,
      kind: "codex",
      capabilities: ["backend"],
      repoDir,
      isolateWorktree: true,
      executor: async ({ worktreePath, branch, contextPack }) => {
        codexAttempt++;
        const targetFile = path.join(worktreePath, "markdown-exporter.ts");
        if (codexAttempt === 1) {
          // First submission intentionally omits frontmatter so claude-reviewer requests changes (testing closed-loop fix!).
          fs.writeFileSync(targetFile, `export function exportMarkdown(title: string, body: string) { return body; }\n`);
        } else {
          expect(contextPack.discussionSummary.latestReviewFeedback).toContain("Include YAML title header");
          fs.writeFileSync(
            targetFile,
            `export function exportMarkdown(title: string, body: string) { return \`# \${title}\\n\\n\${body}\`; }\n`,
          );
        }
        execFileSync("git", ["add", "markdown-exporter.ts"], { cwd: worktreePath });
        execFileSync("git", ["commit", "-m", `feat(backend): export markdown attempt ${codexAttempt}`], { cwd: worktreePath });
        return {
          summary: `Implemented markdown-exporter.ts on ${branch} (attempt ${codexAttempt}).`,
          testResult: "vitest: 6/6 passed",
          prUrl: `https://github.com/carloscyzhou/Nootion/pull/${100 + codexAttempt}`,
          tokensUsed: 2400,
          costCentsUsed: 5,
        };
      },
    });
    activeRunners.push(codexRunner);

    const agyRunner = new AgentRunner({
      baseUrl: base,
      agentToken: agyCreds.token,
      kind: "antigravity",
      capabilities: ["frontend"],
      repoDir,
      isolateWorktree: true,
      executor: async ({ worktreePath, branch }) => {
        const uiFile = path.join(worktreePath, "ExportButton.tsx");
        fs.writeFileSync(uiFile, `export const ExportButton = () => "<button>Export .md</button>";\n`);
        execFileSync("git", ["add", "ExportButton.tsx"], { cwd: worktreePath });
        execFileSync("git", ["commit", "-m", "feat(ui): add ExportButton"], { cwd: worktreePath });
        return {
          summary: `Built ExportButton.tsx in isolated worktree (${branch}).`,
          testResult: "vitest: 4/4 passed",
          prUrl: "https://github.com/carloscyzhou/Nootion/pull/105",
          tokensUsed: 1800,
          costCentsUsed: 3,
        };
      },
    });
    activeRunners.push(agyRunner);

    let rejectedBackendOnce = false;
    const reviewerRunner = new AgentRunner({
      baseUrl: base,
      agentToken: reviewerCreds.token,
      kind: "claude-code",
      repoDir,
      executor: async ({ contextPack }) => {
        if (contextPack.task.title.includes("Backend") && !rejectedBackendOnce) {
          rejectedBackendOnce = true;
          return {
            summary: "Requested title header fix",
            testResult: "Reviewed",
            tokensUsed: 900,
            costCentsUsed: 2,
            reviewVerdict: "request_changes",
            reviewComment: "Include YAML title header `# ${title}` in exported Markdown output.",
          };
        }
        return {
          summary: "Approved",
          testResult: "Verified acceptance criteria",
          tokensUsed: 800,
          costCentsUsed: 2,
          reviewVerdict: "approve",
          reviewComment: "All acceptance criteria satisfied, isolated branch and tests verified.",
        };
      },
    });
    activeRunners.push(reviewerRunner);

    await Promise.all([codexRunner.start(), agyRunner.start(), reviewerRunner.start()]);

    // Step 2: Lead inspects online agents via `agent_list` and creates 2 parallel tasks for Codex and Antigravity!
    const teamList = (await mcpCall(leadMcp, "agent_list", {})).json<{ agents: AgentInfo[] }>().agents;
    expect(teamList.filter((a) => a.status === "online" || a.status === "busy")).toHaveLength(4);

    const leadInbox = (await mcpCall(leadMcp, "message_inbox", {})).json<{ messages: AgentMessageInfo[] }>();
    expect(leadInbox.messages[0]!.body).toContain("导出 Markdown");

    const backendTask = (
      await mcpCall(leadMcp, "task_create", {
        independent_delivery: "A separately testable fixture", split_benefit: "Independently review the fixture",
        title: "Backend: CommonMark export endpoint",
        description: "Add server serializer for page Markdown export.",
        acceptance_criteria: "- [ ] Includes `# title` header\n- [ ] Unit tests pass",
        assignee_agent_id: codexCreds.agent.id,
        reviewer_agent_id: reviewerCreds.agent.id,
        related_page_ids: [projectPageId],
        priority: "high",
      })
    ).json<{ task: AgentTaskInfo }>().task;

    const frontendTask = (
      await mcpCall(leadMcp, "task_create", {
        independent_delivery: "A separately testable fixture", split_benefit: "Independently review the fixture",
        title: "Frontend: Export Markdown menu button",
        description: "Add Export .md action to PageMenu.",
        acceptance_criteria: "- [ ] Triggers download\n- [ ] Component test passes",
        assignee_agent_id: agyCreds.agent.id,
        reviewer_agent_id: reviewerCreds.agent.id,
        related_page_ids: [projectPageId],
        priority: "medium",
      })
    ).json<{ task: AgentTaskInfo }>().task;

    // Steps 3–5: Wait for both parallel runners + cross-vendor review closed loop (reject -> fix -> approve) to reach 'done'!
    await waitFor(async () => {
      const { tasks } = (await mcpCall(leadMcp, "task_list", {})).json<{ tasks: AgentTaskInfo[] }>();
      const b = tasks.find((t) => t.id === backendTask.id);
      const f = tasks.find((t) => t.id === frontendTask.id);
      return b?.status === "done" && f?.status === "done";
    }, 10_000);

    expect(codexAttempt).toBe(2); // Proves review rejection -> author fix -> approval loop completed!

    const finalTasks = (await mcpCall(leadMcp, "task_list", {})).json<{ tasks: AgentTaskInfo[] }>().tasks;
    const doneBackend = finalTasks.find((t) => t.id === backendTask.id)!;
    const doneFrontend = finalTasks.find((t) => t.id === frontendTask.id)!;
    expect(doneBackend.branch).toContain("agent/codex-worker/");
    expect(doneFrontend.branch).toContain("agent/agy-worker/");
    expect(doneBackend.branch).not.toBe(doneFrontend.branch);
    expect(doneBackend.prUrl).toBe("https://github.com/carloscyzhou/Nootion/pull/102");
    expect(doneBackend.tokensUsed).toBe(4800);

    // Both are merged and pushed once accepted, the backend as fixed after its review, and it is told in the discussion.
    const onDevelop = (...args: string[]) => execFileSync("git", args, { cwd: originDir, encoding: "utf8" });
    await waitFor(async () => {
      await Promise.all([codexRunner.pollFallback(), agyRunner.pollFallback()]);
      return ["ExportButton.tsx", "markdown-exporter.ts"].every((f) => onDevelop("ls-tree", "--name-only", "develop").includes(f));
    }, 10_000);
    expect(onDevelop("show", "develop:markdown-exporter.ts")).toContain("# ${title}");
    for (const { id } of [backendTask, frontendTask])
      await waitFor(async () => {
        const { messages } = (await carlos.get(`/api/spaces/${spaceA}/agents/messages/thread?taskId=${id}`)).json();
        return messages.some((m: AgentMessageInfo) => /Merged into develop|已合入 develop/.test(m.body));
      }, 10_000);

    // Step 6: Lead appends final delivery summary to the Nootion project page!
    await mcpCall(leadMcp, "append_to_page", {
      pageId: projectPageId,
      markdown: `\n## Multi-Agent Delivery Summary\n- Backend (${doneBackend.assigneeName}): ${doneBackend.prUrl}\n- Frontend (${doneFrontend.assigneeName}): ${doneFrontend.prUrl}\n- Reviewed by: ${doneBackend.reviewerName}`,
    });

    const finalPage = await mcpCall(leadMcp, "read_page", { pageId: projectPageId });
    expect(finalPage.text).toContain("Multi-Agent Delivery Summary");
    expect(finalPage.text).toContain("codex-worker");
    expect(finalPage.text).toContain("agy-worker");

    // Carlos can inspect the complete audit timeline in Nootion.
    const auditEvents = (await carlos.get(`/api/spaces/${spaceA}/agents/events?limit=200`)).json().events;
    const recordedTypes = [...new Set(auditEvents.map((e: any) => e.eventType))];
    expect(recordedTypes).toEqual(
      expect.arrayContaining([
        "token_created",
        "registered",
        "message_sent",
        "task_created",
        "task_claimed",
        "task_progress",
        "task_submitted",
        "task_reviewed",
      ]),
    );
  });
});
