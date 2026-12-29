import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentInfo, AgentMessageInfo, AgentTaskInfo } from "@nootion/shared";
import { AgentRunner } from "../src/runner.js";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

describe("mid-task immediate human steering", () => {
  it("interrupts an in-flight step immediately when a human posts steering instructions and continues with updated prompt", async () => {
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "nootion-steer-"));
    cleanups.push(() => fs.rmSync(repoDir, { recursive: true, force: true }));

    const agent: AgentInfo = {
      id: "agent-1",
      spaceId: "space-1",
      identityId: "id-1",
      ownerUserId: "user-1",
      ownerName: "Carlos",
      parentAgentId: null,
      expiresAt: null,
      accepts: null,
      quota: null,
      plan: null,
      planCheckedAt: null,
      spaceIds: ["space-1"],
      newSpaces: false,
      model: "",
      effort: "",
      presets: {},
      tuning: null,
      scope: "global",
      projectId: null,
      name: "agy-test",
      kind: "antigravity",
      duty: "",
      activity: "",
      capabilities: [],
      memoryScope: null,
      status: "online",
      listening: true,
      paused: false,
      pausedReason: null,
      lastHeartbeatAt: null,
      currentTaskId: null,
      currentTaskTitle: null,
      tasksAtOnce: 1,
      runningTaskIds: [],
      revokedAt: null,
      budget: { tokensUsedToday: 0, costCentsUsedToday: 0, usageResetDay: "2026-12-30" },
      overrides: {},
      createdAt: "2026-12-30T00:00:00Z",
      updatedAt: "2026-12-30T00:00:00Z",
    };

    const task: AgentTaskInfo = {
      id: "task-1",
      spaceId: "space-1",
      project: null,
      parentTaskId: null,
      title: "Build feature",
      description: "Initial description",
      acceptanceCriteria: "- [ ] Initial criterion",
      status: "todo",
      priority: "high",
      assigneeAgentId: "agent-1",
      assigneeAgentIds: ["agent-1"],
      assigneeName: "agy-test",
      invited: [],
      reviewerAgentId: null,
      reviewerName: null,
      skipReview: false,
      createdByType: "human",
      createdById: "user-1",
      createdByName: "Carlos",
      ownerUserId: "user-1",
      ownerName: "Carlos",
      branch: null,
      worktree: null,
      prUrl: null,
      model: "",
      effort: "",
      ran: null,
      dependsOn: [],
      relatedPageIds: [],
      requiredCapabilities: [],
      files: [],
      resultFiles: [],
      progressPercent: 0,
      progressNote: null,
      steps: [],
      activity: null,
      handoff: null,
      resultSummary: null,
      testResult: null,
      blockedReason: null,
      blockedProbe: null,
      waitsFor: null,
      resumesAt: null,
      paused: null,
      handoffNote: null,
      dispatchNote: null,
      pendingHandoffToAgentId: null,
      lastSubmittedByAgentId: null,
      openQuestion: null,
      attemptCount: 0,
      maxAttempts: 3,
      tokensUsed: 0,
      costCentsUsed: 0,
      usageBy: [],
      tokenBudget: null,
      tokenBudgetBy: null,
      version: 1,
      claimedAt: null,
      finishedAt: null,
      createdAt: "2026-12-30T00:00:00Z",
      updatedAt: "2026-12-30T00:00:00Z",
    } as unknown as AgentTaskInfo;

    const messages: AgentMessageInfo[] = [];
    let submittedSummary = "";
    let sseRes: http.ServerResponse | null = null;

    const server = http.createServer((req, res) => {
      const url = new URL(req.url!, "http://127.0.0.1");
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
        const sendJson = (obj: unknown) => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(obj));
        };
        if (url.pathname === "/api/agents/stream") {
          res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
          res.write("event: ping\ndata: {}\n\n");
          sseRes = res;
          return;
        }
        if (url.pathname === "/api/agents/register") return sendJson({ agentId: agent.id, agent, spaces: [{ spaceId: "space-1", name: "Main", agent }] });
        if (url.pathname === "/api/agents/whoami") return sendJson({ callerType: "agent", spaceId: "space-1", agent, locale: "zh", settings: { rules: "" }, limits: { tasksAtOnce: 1 }, spaces: [{ spaceId: "space-1", name: "Main", agent }] });
        if (url.pathname === "/api/agents/heartbeat") return sendJson({ agent: { ...agent, runningTaskIds: body.runningTaskIds ?? [] } });
        if (url.pathname === "/api/spaces/space-1/agents/tasks") return sendJson({ tasks: [task] });
        if (url.pathname === "/api/spaces/space-1/agents/tasks/task-1/claim") {
          task.status = "in_progress";
          task.version++;
          return sendJson({ task });
        }
        if (url.pathname === "/api/spaces/space-1/agents/tasks/task-1") return sendJson({ task });
        if (url.pathname === "/api/spaces/space-1/agents/tasks/task-1/context") {
          return sendJson({
            contextPack: {
              generatedAt: "2026-12-30T00:00:00Z",
              task,
              dependencies: [],
              relatedPages: [],
              discussionSummary: { totalMessages: messages.length, maxRoundsSeen: 0, maxThreadRounds: 10, latestReviewFeedback: null, openQuestions: [], recentMessages: messages, nextCursor: messages.length ? `seq:${messages.at(-1)!.seq}` : null },
            },
          });
        }
        if (url.pathname === "/api/spaces/space-1/agents/tasks/task-1/progress") return sendJson({ task });
        if (url.pathname === "/api/spaces/space-1/agents/tasks/task-1/activity") return sendJson({ ok: true });
        if (url.pathname === "/api/spaces/space-1/agents/tasks/task-1/submit") {
          task.status = "in_review";
          submittedSummary = body.resultSummary ?? "";
          return sendJson({ task });
        }
        if (url.pathname === "/api/spaces/space-1/agents/messages/inbox") return sendJson({ messages });
        if (url.pathname === "/api/spaces/space-1/agents/messages/thread") return sendJson({ messages });
        if (url.pathname === "/api/spaces/space-1/agents/messages") return sendJson({ message: { id: "ack-1", seq: 99 } });
        sendJson({});
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    cleanups.push(() => new Promise((r) => server.close(() => r())));

    let calls = 0;
    let firstAborted = false;
    let secondPrompt = "";
    let resolveDone!: () => void;
    const done = new Promise<void>((r) => (resolveDone = r));

    const runner = new AgentRunner({
      baseUrl: `http://127.0.0.1:${port}`,
      agentToken: "nta_test",
      kind: "antigravity",
      repoDir,
      disableQuotaProbe: true,
      heartbeatIntervalMs: 60_000,
      fallbackPollIntervalMs: 60_000,
      executor: async (input) => {
        calls++;
        if (calls === 1) {
          // Simulate a long-running step that is interrupted immediately by human steering via SSE.
          const steerMsg: AgentMessageInfo = {
            id: "msg-steer-1",
            seq: 5,
            spaceId: "space-1",
            projectId: null,
            taskId: "task-1",
            threadId: "task:task-1",
            fromType: "human",
            fromUserId: "user-1",
            fromAgentId: null,
            senderName: "Carlos",
            toAgentId: null,
            replyToId: null,
            kind: "message",
            body: "改一下方向：不要做旧方案，直接改用新方案并更新验收标准。",
            files: [],
            mentions: [],
            readBy: [],
            question: null,
            createdAt: "2026-12-30T00:01:00Z",
          } as unknown as AgentMessageInfo;
          messages.push(steerMsg);
          setTimeout(() => {
            sseRes?.write(
              `id: seq:5\nevent: message\ndata: ${JSON.stringify({
                seq: 5,
                cursor: "seq:5",
                type: "message_received",
                spaceId: "space-1",
                taskId: "task-1",
                targetAgentId: null,
                summary: steerMsg.body,
                message: steerMsg,
                createdAt: steerMsg.createdAt,
              })}\n\n`,
            );
          }, 30);

          await new Promise<void>((_, reject) => {
            input.signal?.addEventListener("abort", () => {
              firstAborted = true;
              reject(new Error("aborted"));
            });
          });
        }
        secondPrompt = input.followUpPrompt ?? "";
        setTimeout(resolveDone, 50);
        return { summary: "已按新方案完成并同步任务卡", tokensUsed: 100, costCentsUsed: 0 };
      },
    });
    cleanups.push(() => runner.stop());

    await runner.start();
    await Promise.race([done, new Promise((_, rej) => setTimeout(() => rej(new Error("timed out")), 5000))]);

    expect(firstAborted).toBe(true);
    expect(calls).toBe(2);
    expect(secondPrompt).toContain("IMMEDIATE STEERING (USER)");
    expect(secondPrompt).toContain("task_update");
    expect(secondPrompt).toContain("task_update_progress");
    expect(secondPrompt).toContain("改一下方向：不要做旧方案");
    expect(submittedSummary).toContain("已按新方案完成并同步任务卡");
  });

  it("also interrupts immediately when another agent (such as the task creator) posts steering instructions, while ignoring self messages", async () => {
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "nootion-steer-agent-"));
    cleanups.push(() => fs.rmSync(repoDir, { recursive: true, force: true }));

    const agent: AgentInfo = {
      id: "agent-1",
      spaceId: "space-1",
      identityId: "id-1",
      ownerUserId: "user-1",
      ownerName: "Carlos",
      parentAgentId: null,
      expiresAt: null,
      accepts: null,
      quota: null,
      plan: null,
      planCheckedAt: null,
      spaceIds: ["space-1"],
      newSpaces: false,
      model: "",
      effort: "",
      presets: {},
      tuning: null,
      scope: "global",
      projectId: null,
      name: "agy-worker",
      kind: "antigravity",
      duty: "",
      activity: "",
      capabilities: [],
      memoryScope: null,
      status: "online",
      listening: true,
      paused: false,
      pausedReason: null,
      lastHeartbeatAt: null,
      currentTaskId: null,
      currentTaskTitle: null,
      tasksAtOnce: 1,
      runningTaskIds: [],
      revokedAt: null,
      budget: { tokensUsedToday: 0, costCentsUsedToday: 0, usageResetDay: "2026-12-30" },
      overrides: {},
      createdAt: "2026-12-30T00:00:00Z",
      updatedAt: "2026-12-30T00:00:00Z",
    };

    const task: AgentTaskInfo = {
      id: "task-2",
      spaceId: "space-1",
      project: null,
      parentTaskId: null,
      title: "Refactor API",
      description: "Initial description",
      acceptanceCriteria: "- [ ] Initial criterion",
      status: "todo",
      priority: "high",
      assigneeAgentId: "agent-1",
      assigneeAgentIds: ["agent-1"],
      assigneeName: "agy-worker",
      invited: [],
      reviewerAgentId: "lead-agent",
      reviewerName: "claude-lead",
      skipReview: false,
      createdByType: "agent",
      createdById: "lead-agent",
      createdByName: "claude-lead",
      ownerUserId: "user-1",
      ownerName: "Carlos",
      branch: null,
      worktree: null,
      prUrl: null,
      model: "",
      effort: "",
      ran: null,
      dependsOn: [],
      relatedPageIds: [],
      requiredCapabilities: [],
      files: [],
      resultFiles: [],
      progressPercent: 0,
      progressNote: null,
      steps: [],
      activity: null,
      handoff: null,
      resultSummary: null,
      testResult: null,
      blockedReason: null,
      blockedProbe: null,
      waitsFor: null,
      resumesAt: null,
      paused: null,
      handoffNote: null,
      dispatchNote: null,
      pendingHandoffToAgentId: null,
      lastSubmittedByAgentId: null,
      openQuestion: null,
      attemptCount: 0,
      maxAttempts: 3,
      tokensUsed: 0,
      costCentsUsed: 0,
      usageBy: [],
      tokenBudget: null,
      tokenBudgetBy: null,
      version: 1,
      claimedAt: null,
      finishedAt: null,
      createdAt: "2026-12-30T00:00:00Z",
      updatedAt: "2026-12-30T00:00:00Z",
    } as unknown as AgentTaskInfo;

    const messages: AgentMessageInfo[] = [];
    let sseRes: http.ServerResponse | null = null;

    const server = http.createServer((req, res) => {
      const url = new URL(req.url!, "http://127.0.0.1");
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
        const sendJson = (obj: unknown) => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(obj));
        };
        if (url.pathname === "/api/agents/stream") {
          res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
          res.write("event: ping\ndata: {}\n\n");
          sseRes = res;
          return;
        }
        if (url.pathname === "/api/agents/register") return sendJson({ agentId: agent.id, agent, spaces: [{ spaceId: "space-1", name: "Main", agent }] });
        if (url.pathname === "/api/agents/whoami") return sendJson({ callerType: "agent", spaceId: "space-1", agent, locale: "zh", settings: { rules: "" }, limits: { tasksAtOnce: 1 }, spaces: [{ spaceId: "space-1", name: "Main", agent }] });
        if (url.pathname === "/api/agents/heartbeat") return sendJson({ agent: { ...agent, runningTaskIds: body.runningTaskIds ?? [] } });
        if (url.pathname === "/api/spaces/space-1/agents/tasks") return sendJson({ tasks: [task] });
        if (url.pathname === "/api/spaces/space-1/agents/tasks/task-2/claim") {
          task.status = "in_progress";
          task.version++;
          return sendJson({ task });
        }
        if (url.pathname === "/api/spaces/space-1/agents/tasks/task-2") return sendJson({ task });
        if (url.pathname === "/api/spaces/space-1/agents/tasks/task-2/context") {
          return sendJson({
            contextPack: {
              generatedAt: "2026-12-30T00:00:00Z",
              task,
              dependencies: [],
              relatedPages: [],
              discussionSummary: { totalMessages: messages.length, maxRoundsSeen: 0, maxThreadRounds: 10, latestReviewFeedback: null, openQuestions: [], recentMessages: messages, nextCursor: messages.length ? `seq:${messages.at(-1)!.seq}` : null },
            },
          });
        }
        if (url.pathname === "/api/spaces/space-1/agents/tasks/task-2/progress") return sendJson({ task });
        if (url.pathname === "/api/spaces/space-1/agents/tasks/task-2/activity") return sendJson({ ok: true });
        if (url.pathname === "/api/spaces/space-1/agents/tasks/task-2/submit") {
          task.status = "in_review";
          return sendJson({ task });
        }
        if (url.pathname === "/api/spaces/space-1/agents/messages/inbox") return sendJson({ messages });
        if (url.pathname === "/api/spaces/space-1/agents/messages/thread") return sendJson({ messages });
        if (url.pathname === "/api/spaces/space-1/agents/messages") return sendJson({ message: { id: "ack-2", seq: 99 } });
        sendJson({});
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    cleanups.push(() => new Promise((r) => server.close(() => r())));

    let calls = 0;
    let firstAborted = false;
    let secondPrompt = "";
    let resolveDone!: () => void;
    const done = new Promise<void>((r) => (resolveDone = r));

    const runner = new AgentRunner({
      baseUrl: `http://127.0.0.1:${port}`,
      agentToken: "nta_test",
      kind: "antigravity",
      repoDir,
      disableQuotaProbe: true,
      heartbeatIntervalMs: 60_000,
      fallbackPollIntervalMs: 60_000,
      executor: async (input) => {
        calls++;
        if (calls === 1) {
          const selfMsg: AgentMessageInfo = {
            id: "msg-self-1",
            seq: 4,
            spaceId: "space-1",
            projectId: null,
            taskId: "task-2",
            threadId: "task:task-2",
            fromType: "agent",
            fromUserId: "user-1",
            fromAgentId: "agent-1",
            senderName: "agy-worker",
            toAgentId: null,
            replyToId: null,
            kind: "message",
            body: "self note",
            files: [],
            mentions: [],
            readBy: [],
            question: null,
            createdAt: "2026-12-30T00:00:30Z",
          } as unknown as AgentMessageInfo;
          const creatorSteerMsg: AgentMessageInfo = {
            id: "msg-lead-steer",
            seq: 6,
            spaceId: "space-1",
            projectId: null,
            taskId: "task-2",
            threadId: "task:task-2",
            fromType: "agent",
            fromUserId: "user-1",
            fromAgentId: "lead-agent",
            senderName: "claude-lead",
            toAgentId: "agent-1",
            replyToId: null,
            kind: "message",
            body: "方向偏了：请保留兼容接口并补充迁移测试。",
            files: [],
            mentions: [],
            readBy: [],
            question: null,
            createdAt: "2026-12-30T00:01:00Z",
          } as unknown as AgentMessageInfo;
          messages.push(selfMsg, creatorSteerMsg);
          setTimeout(() => {
            sseRes?.write(
              `id: seq:4\nevent: message\ndata: ${JSON.stringify({
                seq: 4,
                cursor: "seq:4",
                type: "message_received",
                spaceId: "space-1",
                taskId: "task-2",
                targetAgentId: null,
                summary: selfMsg.body,
                message: selfMsg,
                createdAt: selfMsg.createdAt,
              })}\n\n`,
            );
            sseRes?.write(
              `id: seq:6\nevent: message\ndata: ${JSON.stringify({
                seq: 6,
                cursor: "seq:6",
                type: "message_received",
                spaceId: "space-1",
                taskId: "task-2",
                targetAgentId: "agent-1",
                summary: creatorSteerMsg.body,
                message: creatorSteerMsg,
                createdAt: creatorSteerMsg.createdAt,
              })}\n\n`,
            );
          }, 30);

          await new Promise<void>((_, reject) => {
            input.signal?.addEventListener("abort", () => {
              firstAborted = true;
              reject(new Error("aborted"));
            });
          });
        }
        secondPrompt = input.followUpPrompt ?? "";
        setTimeout(resolveDone, 50);
        return { summary: "已按派单 Agent 纠偏完成", tokensUsed: 80, costCentsUsed: 0 };
      },
    });
    cleanups.push(() => runner.stop());

    await runner.start();
    await Promise.race([done, new Promise((_, rej) => setTimeout(() => rej(new Error("timed out")), 5000))]);

    expect(firstAborted).toBe(true);
    expect(calls).toBe(2);
    expect(secondPrompt).toContain("IMMEDIATE STEERING (AGENT)");
    expect(secondPrompt).toContain("[Task Creator Agent] claude-lead");
    expect(secondPrompt).toContain("方向偏了：请保留兼容接口");
    expect(secondPrompt).not.toContain("self note");
  });

  it("syncs live tokenBudget updates over SSE without aborting on the stale initial cap", async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "nootion-budget-"));
    cleanups.push(() => fs.rmSync(repo, { recursive: true, force: true }));
    let sseRes: http.ServerResponse | null = null;
    let submitted = false;
    let taskObj: AgentTaskInfo = {
      id: "task-budget-live",
      spaceId: "space-1",
      projectId: null,
      parentTaskId: null,
      title: "Live budget task",
      description: "Initial",
      acceptanceCriteria: "- [ ] Done",
      status: "todo",
      priority: "medium",
      assigneeAgentId: "agent-1",
      assigneeAgentIds: ["agent-1"],
      invitedAgentIds: [],
      assigneeName: "agy-test",
      reviewerAgentId: null,
      reviewerName: null,
      createdByType: "human",
      createdById: "user-1",
      createdByName: "Carlos",
      ownerUserId: "user-1",
      ownerName: "Carlos",
      progressPercent: 0,
      progressNote: "",
      steps: [],
      dependsOn: [],
      relatedPageIds: [],
      files: [],
      resultFiles: [],
      requiredCapabilities: [],
      attemptCount: 0,
      maxAttempts: 3,
      tokensUsed: 0,
      costCentsUsed: 0,
      usageBy: [],
      tokenBudget: 10_000,
      tokenBudgetBy: null,
      branch: null,
      worktree: null,
      prUrl: null,
      testResult: null,
      resultSummary: null,
      reviewComment: null,
      blockedReason: null,
      waitsFor: null,
      resumesAt: null,
      handoff: null,
      paused: null,
      pendingHandoffToAgentId: null,
      pendingHandoffToName: null,
      skipReview: true,
      model: null,
      effort: null,
      ran: null,
      dispatchNote: null,
      chatMessageId: null,
      openQuestion: null,
      version: 1,
      deadline: null,
      claimedAt: null,
      finishedAt: null,
      createdAt: "2026-12-30T00:00:00Z",
      updatedAt: "2026-12-30T00:00:00Z",
    } as unknown as AgentTaskInfo;

    const agent: AgentInfo = {
      id: "agent-1",
      spaceId: "space-1",
      identityId: "id-1",
      ownerUserId: "user-1",
      ownerName: "Carlos",
      parentAgentId: null,
      expiresAt: null,
      accepts: null,
      quota: null,
      plan: null,
      planCheckedAt: null,
      spaceIds: ["space-1"],
      newSpaces: false,
      model: "",
      effort: "",
      presets: {},
      tuning: null,
      scope: "global",
      projectId: null,
      name: "agy-test",
      kind: "antigravity",
      duty: "",
      activity: "",
      capabilities: [],
      memoryScope: null,
      status: "online",
      paused: false,
      pausedReason: null,
      runningTaskIds: [],
      maxConcurrentTasks: 1,
      budget: { dailyTokenLimit: null, dailyCostCentsLimit: null, tokensUsedToday: 0, costCentsUsedToday: 0, day: "2026-12-30" },
      lastSeenAt: "2026-12-30T00:00:00Z",
      revokedAt: null,
      createdAt: "2026-12-30T00:00:00Z",
      updatedAt: "2026-12-30T00:00:00Z",
    } as unknown as AgentInfo;

    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/api/agents/stream") {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        res.write("event: ping\ndata: {}\n\n");
        sseRes = res;
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
        const json = (obj: unknown, status = 200) => {
          res.writeHead(status, { "content-type": "application/json" });
          res.end(JSON.stringify(obj));
        };
        if (url.pathname === "/api/agents/register") return json({ agentId: agent.id, agent, spaces: [{ spaceId: "space-1", name: "Main", agent }] });
        if (url.pathname === "/api/agents/whoami") return json({ callerType: "agent", spaceId: "space-1", agent, locale: "zh", settings: { rules: "" }, limits: { tasksAtOnce: 1 }, spaces: [{ spaceId: "space-1", name: "Main", agent }] });
        if (url.pathname === "/api/agents/heartbeat") return json({ agent: { ...agent, runningTaskIds: body.runningTaskIds ?? [] } });
        if (url.pathname.endsWith("/agents/tuning") || url.pathname.endsWith("/agents/events/tool")) return json({ ok: true });
        if (url.pathname.endsWith("/agents/projects")) return json({ projects: [] });
        if (url.pathname.endsWith("/agents/messages/inbox")) return json({ messages: [] });
        if (url.pathname.endsWith("/agents/messages/thread")) return json({ messages: [] });
        if (url.pathname.endsWith("/agents/tasks") && req.method === "GET") return json({ tasks: submitted ? [] : [taskObj] });
        if (url.pathname.endsWith(`/agents/tasks/${taskObj.id}`) && req.method === "GET") return json({ task: taskObj });
        if (url.pathname.endsWith(`/agents/tasks/${taskObj.id}/claim`)) {
          taskObj = { ...taskObj, status: "in_progress", version: taskObj.version + 1 };
          return json({ task: taskObj });
        }
        if (url.pathname.endsWith(`/agents/tasks/${taskObj.id}/context`)) {
          return json({
            contextPack: {
              generatedAt: "2026-12-30T00:00:00Z",
              task: taskObj,
              project: null,
              spaceRules: "",
              dependencies: [],
              relatedPages: [],
              memory: [],
              discussionSummary: { totalMessages: 0, maxRoundsSeen: 0, maxThreadRounds: 10, latestReviewFeedback: null, openQuestions: [], recentMessages: [], nextCursor: null },
              budgetChars: 12_000,
            },
          });
        }
        if (url.pathname.endsWith(`/agents/tasks/${taskObj.id}/progress`)) return json({ task: taskObj });
        if (url.pathname.endsWith(`/agents/tasks/${taskObj.id}/submit`)) {
          submitted = true;
          taskObj = { ...taskObj, status: "done", version: taskObj.version + 1 };
          return json({ task: taskObj });
        }
        return json({ ok: true });
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    cleanups.push(() => {
      sseRes?.end();
      server.close();
    });

    let resolveDone!: () => void;
    const done = new Promise<void>((r) => {
      resolveDone = r;
    });
    let aborted = false;

    const runner = new AgentRunner({
      baseUrl: `http://127.0.0.1:${port}`,
      agentToken: "nta_test",
      kind: "antigravity",
      repoDir: repo,
      disableQuotaProbe: true,
      heartbeatIntervalMs: 60_000,
      fallbackPollIntervalMs: 60_000,
      executor: async (input) => {
        // Server pushes an auto-extended tokenBudget (50k) over SSE before tokens cross the old 10k cap.
        taskObj = { ...taskObj, tokenBudget: 50_000, version: taskObj.version + 1 };
        sseRes?.write(
          `id: seq:10\nevent: message\ndata: ${JSON.stringify({
            seq: 10,
            cursor: "seq:10",
            type: "task_updated",
            spaceId: "space-1",
            taskId: taskObj.id,
            targetAgentId: "agent-1",
            summary: "budget raised",
            task: taskObj,
            createdAt: "2026-12-30T00:01:00Z",
          })}\n\n`,
        );
        await new Promise((r) => setTimeout(r, 40));
        input.onProgress?.({ tokens: 25_000 });
        if (input.signal?.aborted) aborted = true;
        setTimeout(resolveDone, 40);
        return { summary: "Finished after budget extension", tokensUsed: 25_000, costCentsUsed: 0 };
      },
    });
    cleanups.push(() => runner.stop());

    await runner.start();
    await Promise.race([done, new Promise((_, rej) => setTimeout(() => rej(new Error("timed out")), 5000))]);

    expect(aborted).toBe(false);
    expect(submitted).toBe(true);
  });
});
