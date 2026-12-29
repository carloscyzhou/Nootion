import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentChatContext, AgentChatInfo, AgentInfo, AgentTaskInfo } from "@nootion/shared";
import { makeApp, setupAdmin, type Client } from "./helpers.js";

let app: FastifyInstance;
let admin: Client;
let space: string;

beforeEach(async () => {
  app = await makeApp();
  admin = await setupAdmin(app);
  space = (await admin.post("/api/workspaces", { name: "Team" })).json().workspace.id;
});

afterEach(async () => {
  await app.close();
});

const url = (rest: string) => `/api/spaces/${space}/agents${rest}`;

async function makeAgent(name: string, kind = "claude-code") {
  const { token, agent } = (await admin.post(url("/tokens"), { name, kind })).json() as { token: string; agent: AgentInfo };
  const api = async (method: "GET" | "POST" | "PATCH", path: string, payload?: object) => {
    const res = await app.inject({ method, url: path, headers: { authorization: `Bearer ${token}` }, ...(payload ? { payload } : {}) });
    return { status: res.statusCode, ...(res.json() as Record<string, unknown>) } as { status: number; [k: string]: any };
  };
  await api("POST", "/api/agents/heartbeat", { status: "idle" });
  return { id: agent.id, name: agent.name, token, api };
}

describe("chat taskUpdates, recentDoneTasks context, and multi-agent steering permissions", () => {
  it("exposes task ids & recentDoneTasks in chat context and lets chat modify, steer, and reopen completed tasks", async () => {
    const lead = await makeAgent("lead-agent");
    const worker = await makeAgent("worker-agent", "antigravity");

    // Create one open task and one completed task.
    const openTask = (
      await admin.post(url("/tasks"), {
        title: "Active feature",
        description: "Original spec",
        acceptanceCriteria: "- [ ] Criterion A",
        assigneeAgentIds: [worker.id],
      })
    ).json().task as AgentTaskInfo;

    const doneTask = (
      await admin.post(url("/tasks"), {
        title: "Completed diff viewer",
        description: "Initial diff viewer",
        acceptanceCriteria: "- [ ] Basic diff",
        assigneeAgentIds: [worker.id],
        skipReview: true,
      })
    ).json().task as AgentTaskInfo;
    expect((await worker.api("POST", url(`/tasks/${doneTask.id}/claim`), {})).status).toBe(200);
    expect((await worker.api("POST", url(`/tasks/${doneTask.id}/submit`), { resultSummary: "Diff drawer shipped" })).status).toBe(200);
    const doneNow = (await admin.get(url(`/tasks/${doneTask.id}`))).json().task as AgentTaskInfo;
    expect(doneNow.status).toBe("done");

    // Start a chat with lead-agent and send a human message.
    const chat = (await admin.post(url("/chats"), { agentId: lead.id })).json().chat as AgentChatInfo;
    const msg = (await admin.post(url(`/chats/${chat.id}/messages`), { body: "帮我给 Active feature 纠偏，并且复用 Completed diff viewer 继续加行号跳转" })).json().message as { id: string };

    // Verify chat context includes task ids and recentDoneTasks.
    const ctxRes = await lead.api("GET", url(`/chats/${chat.id}/context`));
    expect(ctxRes.status).toBe(200);
    const ctx = ctxRes.context as AgentChatContext;
    expect(ctx.tasks).toEqual(expect.arrayContaining([expect.objectContaining({ id: openTask.id, title: "Active feature" })]));
    expect(ctx.recentDoneTasks).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: doneTask.id, title: "Completed diff viewer", summary: "Diff drawer shipped" })]),
    );

    // Apply chat taskUpdates: modify + steer active task, and reopen + append completed task.
    const actRes = await lead.api("POST", url(`/chats/${chat.id}/actions`), {
      messageId: msg.id,
      taskUpdates: [
        {
          taskId: openTask.id,
          appendDescription: "Revised direction from chat",
          appendAcceptance: "- [ ] Criterion B",
          message: "请立即按新方向纠偏并同步步骤",
        },
        {
          taskId: doneTask.id,
          appendDescription: "Add line jump support",
          appendAcceptance: "- [ ] Click line jumps cleanly",
          message: "在原任务会话上补充行号跳转功能",
          reopen: true,
        },
      ],
    });
    expect(actRes.status).toBe(200);
    expect(actRes.updatedTasks).toHaveLength(2);

    const updatedOpen = (await admin.get(url(`/tasks/${openTask.id}`))).json().task as AgentTaskInfo;
    expect(updatedOpen.description).toContain("Original spec");
    expect(updatedOpen.description).toContain("Revised direction from chat");
    expect(updatedOpen.acceptanceCriteria).toContain("- [ ] Criterion B");

    const openThread = (await admin.get(url(`/messages/thread?taskId=${openTask.id}`))).json().messages as { body: string; fromAgentId: string | null }[];
    expect(openThread.some((m) => m.body.includes("请立即按新方向纠偏") && m.fromAgentId === lead.id)).toBe(true);

    const reopenedDone = (await admin.get(url(`/tasks/${doneTask.id}`))).json().task as AgentTaskInfo;
    expect(reopenedDone.status).toBe("todo");
    expect(reopenedDone.description).toContain("Add line jump support");
    expect(reopenedDone.acceptanceCriteria).toContain("- [ ] Click line jumps cleanly");
  });

  it("allows an active assignee to sync description and acceptance criteria after another agent posts a steering message", async () => {
    const lead = await makeAgent("lead-steer");
    const worker = await makeAgent("worker-steer", "antigravity");

    const task = (
      await admin.post(url("/tasks"), {
        title: "Worker task",
        description: "Initial",
        acceptanceCriteria: "- [ ] Old",
        assigneeAgentIds: [worker.id],
      })
    ).json().task as AgentTaskInfo;
    expect((await worker.api("POST", url(`/tasks/${task.id}/claim`), {})).status).toBe(200);

    // Without any steering message, worker cannot unilaterally rewrite task description.
    const denied = await worker.api("PATCH", url(`/tasks/${task.id}`), { description: "Sneaky edit" });
    expect(denied.status).toBe(403);

    // Once another agent posts a steering message on the task, worker can sync task card fields.
    expect(
      (
        await lead.api("POST", url("/messages"), {
          taskId: task.id,
          toAgentId: worker.id,
          kind: "message",
          body: "发现方向不对，请改用方案 B 并更新任务卡",
        })
      ).status,
    ).toBe(200);

    const allowed = await worker.api("PATCH", url(`/tasks/${task.id}`), {
      description: "Updated per lead-steer",
      acceptanceCriteria: "- [ ] ~~Old~~\n- [ ] New B",
    });
    expect(allowed.status).toBe(200);
    expect((allowed.task as AgentTaskInfo).description).toBe("Updated per lead-steer");
  });

  it("auto-extends task tokenBudget when chat taskUpdates steers or reopens a task", async () => {
    const lead = await makeAgent("lead-budget-chat");
    const worker = await makeAgent("worker-budget-chat", "antigravity");

    const task = (
      await admin.post(url("/tasks"), {
        title: "Chat-steered task",
        description: "Base spec",
        acceptanceCriteria: "- [ ] Done",
        assigneeAgentIds: [worker.id],
        tokenBudget: 80_000,
      })
    ).json().task as AgentTaskInfo;
    expect((await worker.api("POST", url(`/tasks/${task.id}/claim`), {})).status).toBe(200);
    expect(
      (
        await worker.api("POST", url(`/tasks/${task.id}/progress`), {
          progressNote: "Nearly done",
          percent: 80,
          tokensDelta: 70_000,
        })
      ).status,
    ).toBe(200);

    const chat = (await admin.post(url("/chats"), { agentId: lead.id, title: "Budget chat" })).json().chat as { id: string };
    const asked = (await admin.post(url(`/chats/${chat.id}/messages`), { body: "顺便给这个任务补上日志导出" })).json().message as { id: string };

    // Message-only steering from chat should auto-extend tokenBudget to 70k + 80k = 150k
    const actRes = await lead.api("POST", url(`/chats/${chat.id}/actions`), {
      messageId: asked.id,
      tasks: [],
      taskUpdates: [{ taskId: task.id, message: "用户追加需求：补上日志导出" }],
      memory: [],
    });
    expect(actRes.status).toBe(200);
    const afterSteer = (await admin.get(url(`/tasks/${task.id}`))).json().task as AgentTaskInfo;
    expect(afterSteer.tokenBudget).toBe(150_000);
  });

  it("streams live chat thinking/tool activity while waiting and persists it onto the reply message", async () => {
    const lead = await makeAgent("lead-activity-chat");
    const chat = (await admin.post(url("/chats"), { agentId: lead.id, title: "Process chat" })).json().chat as { id: string };
    const asked = (await admin.post(url(`/chats/${chat.id}/messages`), { body: "帮我检查一下日志" })).json().message as { id: string };

    const t0 = new Date().toISOString();
    const liveRes = await lead.api("POST", url(`/chats/${chat.id}/activity`), {
      at: t0,
      tools: [
        { id: "think-1", at: t0, name: "Thinking", what: "Inspecting server logs", status: "success", output: "Inspecting server logs" },
        { id: "tool-1", at: t0, name: "run_command", what: "git status", status: "running", input: "$ git status" },
      ],
      last: false,
    });
    expect(liveRes.status).toBe(200);

    const whileWaiting = (await admin.get(url(`/chats/${chat.id}`))).json() as {
      chat: { waiting: boolean };
      liveActivity: { tools: { id?: string; name: string; status?: string }[] } | null;
    };
    expect(whileWaiting.chat.waiting).toBe(true);
    expect(whileWaiting.liveActivity?.tools).toHaveLength(2);
    expect(whileWaiting.liveActivity?.tools[1]).toMatchObject({ id: "tool-1", name: "run_command", status: "running" });

    // Agent finishes and posts reply, then flushes final activity attached to the reply message
    const replyRes = await lead.api("POST", url("/messages"), { replyToId: asked.id, body: "检查完毕，一切正常。" });
    expect(replyRes.status).toBe(200);
    const replyId = (replyRes.message as { id: string }).id;

    const finalRes = await lead.api("POST", url(`/chats/${chat.id}/activity`), {
      at: new Date().toISOString(),
      tools: [{ id: "tool-1", at: t0, name: "run_command", what: "git status", status: "success", output: "clean", exitCode: 0 }],
      last: true,
      messageId: replyId,
    });
    expect(finalRes.status).toBe(200);

    const afterReply = (await admin.get(url(`/chats/${chat.id}`))).json() as {
      chat: { waiting: boolean };
      liveActivity: unknown;
      messages: { id: string; activity?: { id?: string; name: string; status?: string; output?: string }[] }[];
    };
    expect(afterReply.chat.waiting).toBe(false);
    expect(afterReply.liveActivity).toBeNull();
    const replyMsg = afterReply.messages.find((m) => m.id === replyId);
    expect(replyMsg?.activity).toHaveLength(2);
    expect(replyMsg?.activity?.[0]).toMatchObject({ id: "think-1", name: "Thinking" });
    expect(replyMsg?.activity?.[1]).toMatchObject({ id: "tool-1", name: "run_command", status: "success", output: "clean" });
  });
});
