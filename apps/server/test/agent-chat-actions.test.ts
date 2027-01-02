import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CHAT_WAKEUP_PREFIX, MEMORY_RULES, type AgentChatContext, type AgentChatInfo, type AgentChatTalkInfo, type AgentInfo, type AgentMessageInfo, type AgentTalkInfo, type AgentTaskInfo } from "@nootion/shared";
import { chatTurns } from "../src/agent-chats.js";
import { inviteUser, makeApp, setupAdmin, type Client } from "./helpers.js";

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

const delivery = { independentDelivery: "A separately testable fixture", splitBenefit: "Independently review the fixture" };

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
    expect(actRes.updatedTasks.map((task: AgentTaskInfo) => task.id)).toEqual([openTask.id, doneTask.id]);
    expect((await admin.get(url("/tasks"))).json().tasks).toHaveLength(2);

    const updatedOpen = (await admin.get(url(`/tasks/${openTask.id}`))).json().task as AgentTaskInfo;
    expect(updatedOpen.reviewerAgentId).toBe(lead.id);
    expect(updatedOpen.description).toContain("Original spec");
    expect(updatedOpen.description).toContain("Revised direction from chat");
    expect(updatedOpen.acceptanceCriteria).toContain("- [ ] Criterion B");

    const openThread = (await admin.get(url(`/messages/thread?taskId=${openTask.id}`))).json().messages as { body: string; fromAgentId: string | null }[];
    expect(openThread.some((m) => m.body.includes("请立即按新方向纠偏") && m.fromAgentId === lead.id)).toBe(true);

    const reopenedDone = (await admin.get(url(`/tasks/${doneTask.id}`))).json().task as AgentTaskInfo;
    expect(reopenedDone.status).toBe("todo");
    expect(reopenedDone.reviewerAgentId).toBe(lead.id);
    expect(reopenedDone.currentRound).toBe(2);
    expect(reopenedDone.rounds).toHaveLength(2);
    expect(reopenedDone.rounds?.[0]).toMatchObject({ round: 1, resultSummary: "Diff drawer shipped", reviewDecision: "approve" });
    expect(reopenedDone.rounds?.[1]).toMatchObject({ round: 2, reviewDecision: null, reviewComment: null });
    expect((await worker.api("POST", url(`/tasks/${doneTask.id}/claim`), {})).status).toBe(200);
    expect((await worker.api("POST", url(`/tasks/${doneTask.id}/submit`), { resultSummary: "Added jump", testResult: "r2 ok" })).status).toBe(200);
    const afterRound2 = (await admin.get(url(`/tasks/${doneTask.id}`))).json().task as AgentTaskInfo;
    expect(afterRound2).toMatchObject({ status: "in_review", reviewerAgentId: lead.id, currentRound: 2 });
    expect(afterRound2.rounds?.[0]).toMatchObject({ round: 1, resultSummary: "Diff drawer shipped", reviewDecision: "approve" });
    expect(afterRound2.rounds?.[1]).toMatchObject({ round: 2, resultSummary: "Added jump", testResult: "r2 ok", reviewDecision: null });
    expect(reopenedDone.description).toContain("Add line jump support");
    expect(reopenedDone.acceptanceCriteria).toContain("- [ ] Click line jumps cleanly");
  });

  it("blocks an incomplete split atomically and accepts a split explicitly requested by the person", async () => {
    const lead = await makeAgent("lead");
    const chat = (await admin.post(url("/chats"), { agentId: lead.id })).json().chat as AgentChatInfo;
    const send = async (body: string) => (await admin.post(url(`/chats/${chat.id}/messages`), { body })).json().message.id as string;
    const act = (messageId: string, actions: object) => lead.api("POST", url(`/chats/${chat.id}/actions`), { messageId, ...actions });
    const tasks = [
      { title: "Export", acceptance: "- Exports valid CSV", independentDelivery: "A CSV export", splitBenefit: "Can release without another change" },
      { title: "Format", acceptance: "- Escape commas" },
    ];
    const msg = await send("Add CSV export.");
    expect(await act(msg, { tasks })).toMatchObject({ status: 409, error: "task_split_needs_decision" });
    expect(await act(msg, { taskUpdates: [{ taskId: "invented", appendDescription: "Fix quoting" }] })).toMatchObject({ status: 404 });
    expect((await admin.get(url("/tasks"))).json().tasks).toEqual([]);

    expect(await act(msg, { tasks: tasks.slice(0, 1) })).toMatchObject({ status: 200, tasks: [{ title: "Export" }] });
    const asked = await send("/split Put formatting and examples on their own cards.");
    expect(await act(asked, { tasks: [{ ...tasks[1] }, { title: "Examples", acceptance: "- Shows a quoted column" }] })).toMatchObject({
      status: 200,
      tasks: [{ title: "Format" }, { title: "Examples" }],
    });
  });

  it("gives out tasks that nobody has to review when the chat says so", async () => {
    const [lead, worker] = [await makeAgent("lead"), await makeAgent("worker", "antigravity")];
    const chat = (await admin.post(url("/chats"), { agentId: lead.id })).json().chat as AgentChatInfo;
    const msg = (await admin.post(url(`/chats/${chat.id}/messages`), { body: "Two tasks" })).json().message as { id: string };
    const task = { ...delivery, acceptance: "- ok", agents: ["worker"] };
    expect((await lead.api("POST", url(`/chats/${chat.id}/actions`), { messageId: msg.id, tasks: [{ ...task, title: "Notes", review: false }, { ...task, title: "Code" }] })).status).toBe(200);
    const all = (await admin.get(url("/tasks"))).json().tasks as AgentTaskInfo[];
    expect(all.find((t) => t.title === "Code")).toMatchObject({ skipReview: false, reviewerAgentId: lead.id });
    const notes = all.find((t) => t.title === "Notes")!;
    expect(notes).toMatchObject({ skipReview: true, reviewerAgentId: null });
    await worker.api("POST", url(`/tasks/${notes.id}/claim`), {});
    expect((await worker.api("POST", url(`/tasks/${notes.id}/submit`), { resultSummary: "Done" })).task.status).toBe("done");
  });

  it("is reviewed by the conversations that asked for it, one after the other, whoever answers in them", async () => {
    const [one, two, heir, worker] = [await makeAgent("one"), await makeAgent("two"), await makeAgent("heir"), await makeAgent("worker", "antigravity")];
    const talk = async (agent: typeof one) => {
      const chat = (await admin.post(url("/chats"), { agentId: agent.id })).json().chat as AgentChatInfo;
      const messageId = (await admin.post(url(`/chats/${chat.id}/messages`), { body: "Go" })).json().message.id as string;
      const act = async (body: object) => await agent.api("POST", url(`/chats/${chat.id}/actions`), { messageId, ...body });
      const wakes = async () =>
        ((await admin.get(url(`/chats/${chat.id}`))).json().messages as AgentMessageInfo[]).filter((m) => m.id.startsWith(`${CHAT_WAKEUP_PREFIX}r-`));
      return { id: chat.id, act, wakes };
    };
    const [first, second, silent] = [await talk(one), await talk(two), await talk(two)];
    const id = ((await first.act({ tasks: [{ ...delivery, title: "Both", acceptance: "- ok", agents: ["worker"] }] })).tasks as AgentTaskInfo[])[0]!.id;
    expect((await second.act({ taskUpdates: [{ taskId: id, appendAcceptance: "- more" }] })).status).toBe(200);
    expect((await silent.act({ taskUpdates: [{ taskId: id, appendAcceptance: "- small", review: false }] })).status).toBe(200);
    const read = async () => (await admin.get(url(`/tasks/${id}`))).json().task as AgentTaskInfo;
    const review = (who: typeof one, verdict: string) => who.api("POST", url(`/tasks/${id}/review`), { verdict, comment: `Said by ${who.id}` });
    const submit = () => worker.api("POST", url(`/tasks/${id}/submit`), { resultSummary: "Done" });

    await worker.api("POST", url(`/tasks/${id}/claim`), {});
    await submit();
    expect(await read()).toMatchObject({ status: "in_review", reviewerAgentId: one.id, reviewChatId: first.id });
    expect([(await first.wakes()).length, (await second.wakes()).length]).toEqual([1, 0]);
    expect(await review(two, "approve")).toMatchObject({ status: 403, error: "reviewer_required" });

    // The conversation goes on with another agent: the review goes with it.
    expect((await admin.patch(url(`/chats/${first.id}`), { agentId: heir.id })).statusCode).toBe(200);
    expect((await read()).reviewerAgentId).toBe(heir.id);
    expect((await review(one, "approve")).status).toBe(403);
    expect((await review(heir, "approve")).task).toMatchObject({ status: "in_review", reviewerAgentId: two.id });
    expect((await read()).reviewChatId).toBe(second.id);
    expect((await second.wakes()).length).toBe(1);

    // Sent back by the second, it comes back to the second.
    expect((await read()).rounds).toMatchObject([{ round: 1, reviewDecision: "approve", finishedAt: null }]);
    expect((await review(two, "request_changes")).task.status).toBe("in_progress");
    // What the first said is kept beside it.
    expect((await read()).rounds).toMatchObject([{ round: 1, reviewDecision: "request_changes", reviewComment: `Said by ${heir.id}\n\nSaid by ${two.id}` }, { round: 2 }]);
    await submit();
    expect(await read()).toMatchObject({ status: "in_review", reviewChatId: second.id });
    expect((await second.wakes()).length).toBe(2);
    expect((await silent.wakes()).length).toBe(0);
    expect((await review(two, "approve")).task.status).toBe("done");
  });

  it("is reviewed in its conversation also when the same agent did it, but not by the session that did", async () => {
    const lead = await makeAgent("lead");
    const chat = (await admin.post(url("/chats"), { agentId: lead.id })).json().chat as AgentChatInfo;
    const messageId = (await admin.post(url(`/chats/${chat.id}/messages`), { body: "Go" })).json().message.id as string;
    const made = await lead.api("POST", url(`/chats/${chat.id}/actions`), { messageId, tasks: [{ ...delivery, title: "Mine", acceptance: "- ok" }] });
    const id = (made.tasks as AgentTaskInfo[])[0]!.id;
    await lead.api("POST", url(`/tasks/${id}/claim`), {});
    expect((await lead.api("POST", url(`/tasks/${id}/submit`), { resultSummary: "Done" })).task).toMatchObject({ status: "in_review", reviewerAgentId: lead.id });
    const approve = () => lead.api("POST", url(`/tasks/${id}/review`), { verdict: "approve", comment: "ok" });
    await lead.api("POST", "/api/agents/heartbeat", { status: "busy", runningTaskIds: [] });
    expect(await approve()).toMatchObject({ status: 403, error: "self_review_forbidden" });
    await lead.api("POST", "/api/agents/heartbeat", { status: "busy", runningTaskIds: [`chat:${chat.id}`] });
    expect((await approve()).task.status).toBe("done");
  });

  it("hands a blocked task someone else gave on to another agent, whose plan may be used up too", async () => {
    const [lead, giver, before, after] = [await makeAgent("lead"), await makeAgent("giver"), await makeAgent("before", "antigravity"), await makeAgent("after", "antigravity")];
    const given = async () => (await giver.api("POST", url("/tasks"), { ...delivery, title: "T", acceptanceCriteria: "- ok", assigneeAgentIds: [before.id] })).task as AgentTaskInfo;
    const task = await given();
    await before.api("POST", url(`/tasks/${task.id}/claim`), { branch: "agent/before/t", worktree: "/w/before" });
    expect((await before.api("POST", url(`/tasks/${task.id}/block`), { reason: "Quota exhausted", waitsFor: "quota" })).status).toBe(200);
    await after.api("POST", "/api/agents/heartbeat", { status: "idle", quota: { state: "exhausted", reason: "used up", resetsAt: null } });

    const chat = (await admin.post(url("/chats"), { agentId: lead.id })).json().chat as AgentChatInfo;
    const msg = (await admin.post(url(`/chats/${chat.id}/messages`), { body: "Give it to after" })).json().message as { id: string };
    const act = (update: object) => lead.api("POST", url(`/chats/${chat.id}/actions`), { messageId: msg.id, taskUpdates: [{ taskId: task.id, ...update }] });
    expect((await act({ agent: "nobody" })).status).toBe(400);
    expect((await act({ agent: "@After", message: "Go on from there" })).status).toBe(200);
    const read = async () => (await admin.get(url(`/tasks/${task.id}`))).json().task as AgentTaskInfo;
    expect(await read()).toMatchObject({ status: "handoff_pending", pendingHandoffToAgentId: after.id, waitsFor: null, reviewerAgentId: lead.id, worktree: "/w/before", branch: "agent/before/t" });
    const said = (await admin.get(url(`/messages/thread?taskId=${task.id}`))).json().messages as { body: string; toAgentId: string | null }[];
    expect(said.find((m) => m.body === "Go on from there")?.toAgentId).toBe(after.id);

    // To the agent of the conversation itself: the conversation still reviews it. Called off: nothing to hand on.
    expect((await act({ agent: "lead" })).status).toBe(200);
    expect(await read()).toMatchObject({ pendingHandoffToAgentId: lead.id });
    expect((await read()).reviewerAgentId).toBe(lead.id);
    await admin.patch(url(`/tasks/${task.id}`), { status: "cancelled" });
    expect((await act({ agent: "after" })).status).toBe(409);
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

  it("answers a conversation that is followed with what changed only, and lists without what only a task's page shows", async () => {
    const lead = await makeAgent("lead-followed-chat");
    const chat = (await admin.post(url("/chats"), { agentId: lead.id, title: "Followed" })).json().chat as { id: string };
    const say = async (body: string) => ((await admin.post(url(`/chats/${chat.id}/messages`), { body })).json().message as { id: string }).id;
    const read = async (more = "") => (await admin.get(url(`/chats/${chat.id}?limit=30${more}`))).json() as {
      liveActivity: { rev: string; changed?: number[]; tools: { id: string; status: string; output?: string }[] } | null;
      messages: { id: string; seq: number; activity?: unknown[]; activitySize?: number }[];
      allTasks: AgentTaskInfo[];
    };
    const at = new Date().toISOString();
    const tell = (tools: object[]) => lead.api("POST", url(`/chats/${chat.id}/activity`), { at, tools: tools.map((tool) => ({ at, name: "Read", what: "x", ...tool })), last: false });

    const first = await say("one");
    await tell(Array.from({ length: 40 }, (_, i) => ({ id: `t${i}`, status: "running", output: "o".repeat(1500) })));
    const whole = (await read()).liveActivity!;
    expect(whole.tools).toHaveLength(40);
    expect(whole.changed).toBeUndefined();
    await tell([{ id: "t3", status: "success" }, { id: "t40", status: "running" }]);
    const news = (await read(`&live=${whole.rev}`)).liveActivity!;
    expect(news.changed).toEqual([3, 40]);
    expect(news.tools.map((tool) => [tool.id, tool.status])).toEqual([["t3", "success"], ["t40", "running"]]);
    expect((await read(`&live=${news.rev}`)).liveActivity!.changed).toEqual([]);
    // Of another trace, or made up: all of it.
    for (const other of ["elsewhere.1", `${news.rev}9`, "x"]) expect((await read(`&live=${other}`)).liveActivity!.tools).toHaveLength(41);

    const reply = ((await lead.api("POST", url("/messages"), { replyToId: first, body: "done" })).message as { id: string }).id;
    const full = await read();
    const message = full.messages.find((m) => m.id === reply)!;
    expect(message.activity).toHaveLength(41);
    const again = await read(`&known=${message.seq}:${message.activitySize}`);
    expect(again.messages.find((m) => m.id === reply)).toMatchObject({ activitySize: message.activitySize });
    expect(again.messages.find((m) => m.id === reply)!.activity).toBeUndefined();
    expect(JSON.stringify(again).length).toBeLessThan(JSON.stringify(full).length / 10);
    // It changed since: it comes again.
    expect((await read(`&known=${message.seq}:1`)).messages.find((m) => m.id === reply)!.activity).toHaveLength(41);

    const asked = await say("make a task");
    await lead.api("POST", url(`/chats/${chat.id}/actions`), {
      messageId: asked,
      tasks: [{ title: "Long one", description: "d".repeat(5000), acceptanceCriteria: "- [ ] works", independentDelivery: "A page of its own", splitBenefit: "Checked apart" }],
      taskUpdates: [],
      memory: [],
    });
    const listed = ((await admin.get(url("/tasks?brief=1"))).json().tasks as AgentTaskInfo[]).find((task) => task.title === "Long one")!;
    expect(listed).toMatchObject({ brief: true, description: "", acceptanceCriteria: "", revisions: [], status: expect.any(String) });
    expect((await read()).allTasks).toMatchObject([{ id: listed.id, brief: true }]);
    expect(((await admin.get(url(`/tasks/${listed.id}`))).json().task as AgentTaskInfo).description).toHaveLength(5000);
    expect(((await admin.get(url("/tasks"))).json().tasks as AgentTaskInfo[]).find((task) => task.id === listed.id)!.description).toHaveLength(5000);
  });

  it("keeps a long chat process on the reply after public thoughts push the trace past 60", async () => {
    const lead = await makeAgent("lead-long-activity-chat");
    const chat = (await admin.post(url("/chats"), { agentId: lead.id, title: "Long process chat" })).json().chat as { id: string };
    const asked = (await admin.post(url(`/chats/${chat.id}/messages`), { body: "把过程留下来" })).json().message as { id: string };
    const t0 = new Date().toISOString();
    const tools = [
      { id: "plan", at: t0, name: "Plan", what: "", status: "running" as const },
      { id: "said-1", at: t0, name: "Thinking", what: "先看仓库", output: "先看仓库", status: "success" as const },
      ...Array.from({ length: 61 }, (_, i) => ({ id: `t${i}`, at: t0, name: "Read", what: `f${i}`, status: "success" as const })),
      { id: "said-2", at: t0, name: "Thinking", what: "再核对", output: "再核对", status: "success" as const },
    ];
    const liveRes = await lead.api("POST", url(`/chats/${chat.id}/activity`), { at: t0, tools, last: false });
    expect(liveRes.status).toBe(200);

    const replyRes = await lead.api("POST", url("/messages"), { replyToId: asked.id, body: "过程还在。" });
    expect(replyRes.status).toBe(200);
    const replyId = (replyRes.message as { id: string }).id;
    const afterReply = (await admin.get(url(`/chats/${chat.id}`))).json() as {
      liveActivity: unknown;
      messages: { id: string; activity?: { id?: string; name: string }[] }[];
    };
    expect(afterReply.liveActivity).toBeNull();
    const kept = afterReply.messages.find((m) => m.id === replyId)?.activity ?? [];
    expect(kept.map((item) => item.id)).toContain("said-1");
    expect(kept.map((item) => item.id)).toContain("said-2");
    expect(kept.filter((item) => item.name === "Read")).toHaveLength(61);

    const lastRes = await lead.api("POST", url(`/chats/${chat.id}/activity`), {
      at: new Date().toISOString(),
      tools,
      last: true,
      messageId: replyId,
    });
    expect(lastRes.status).toBe(200);
    const flushed = ((await admin.get(url(`/chats/${chat.id}`))).json() as {
      messages: { id: string; activity?: { id?: string }[] }[];
    }).messages.find((m) => m.id === replyId);
    expect(flushed?.activity?.some((item) => item.id === "said-1")).toBe(true);
  });

  it("keeps interleaved chat progress in place when a tool or thought is replayed", async () => {
    const lead = await makeAgent("lead-interleaved-activity-chat");
    const chat = (await admin.post(url("/chats"), { agentId: lead.id, title: "Interleaved process chat" })).json().chat as { id: string };
    await admin.post(url(`/chats/${chat.id}/messages`), { body: "按顺序上报" });
    const t0 = "2026-12-31T01:00:00.000Z";
    const t1 = "2026-12-31T01:00:05.000Z";
    const first = await lead.api("POST", url(`/chats/${chat.id}/activity`), {
      at: t0,
      tools: [
        { id: "said-1", at: t0, name: "Thinking", what: "进度A", output: "进度A", status: "success" },
        { id: "tool-a", at: t0, name: "Read", what: "a.ts", status: "running" },
        { id: "said-2", at: t0, name: "Thinking", what: "进度", output: "进度", status: "success" },
        { id: "tool-b", at: t0, name: "Read", what: "b.ts", status: "running" },
      ],
      last: false,
    });
    expect(first.status).toBe(200);
    const replay = await lead.api("POST", url(`/chats/${chat.id}/activity`), {
      at: t1,
      tools: [
        { id: "tool-a", at: t1, name: "Read", what: "a.ts", status: "success", output: "a" },
        { id: "said-2", at: t1, name: "Thinking", what: "进度B", output: "进度B", status: "success" },
        { id: "tool-b", at: t1, name: "Read", what: "b.ts", status: "success", output: "b" },
      ],
      last: false,
    });
    expect(replay.status).toBe(200);
    const live = ((await admin.get(url(`/chats/${chat.id}`))).json() as {
      liveActivity: { tools: { id?: string; at: string; output?: string; status?: string }[] } | null;
    }).liveActivity?.tools ?? [];
    expect(live.map((item) => item.id)).toEqual(["said-1", "tool-a", "said-2", "tool-b"]);
    expect(live.find((item) => item.id === "said-2")).toMatchObject({ output: "进度B", at: t0 });
    expect(live.find((item) => item.id === "tool-a")).toMatchObject({ status: "success", at: t0 });
  });

  it("keeps later chat tools when a nameless plan-tool completion is in the same activity post", async () => {
    const lead = await makeAgent("lead-nameless-activity-chat");
    const chat = (await admin.post(url("/chats"), { agentId: lead.id, title: "Nameless process chat" })).json().chat as { id: string };
    await admin.post(url(`/chats/${chat.id}/messages`), { body: "继续上报" });
    const t0 = new Date().toISOString();
    const liveRes = await lead.api("POST", url(`/chats/${chat.id}/activity`), {
      at: t0,
      tools: [
        { id: "plan", at: t0, name: "Plan", what: "读文件", status: "running" },
        { id: "call-todo", at: t0, name: "", what: "", status: "success" },
        { id: "call-read", at: t0, name: "Read", what: "package.json", status: "running" },
      ],
      last: false,
    });
    expect(liveRes.status).toBe(200);
    const whileWaiting = (await admin.get(url(`/chats/${chat.id}`))).json() as {
      liveActivity: { tools: { id?: string; name: string }[] } | null;
    };
    expect(whileWaiting.liveActivity?.tools.map((tool) => tool.id)).toEqual(["plan", "call-read"]);
  });

  it("auto-wakes the originating chat agent when a dispatched task blocks and escalates to human after the loop cap", async () => {
    const lead = await makeAgent("lead-wake-block");
    const worker = await makeAgent("worker-wake-block", "antigravity");

    const chat = (await admin.post(url("/chats"), { agentId: lead.id, title: "Blocker chat" })).json().chat as AgentChatInfo;
    const asked = (await admin.post(url(`/chats/${chat.id}/messages`), { body: "派个任务给 worker" })).json().message as { id: string };
    const created = await lead.api("POST", url(`/chats/${chat.id}/actions`), {
      messageId: asked.id,
      tasks: [{ ...delivery, title: "Flaky migration", description: "Run migration", acceptance: "- [ ] Passes", agents: [worker.name] }],
    });
    expect(created.status).toBe(200);
    const taskId = (created.tasks as AgentTaskInfo[])[0]!.id;
    await lead.api("POST", url("/messages"), { replyToId: asked.id, body: "已派给 worker。" });

    // 1st block -> auto-wakeup 1/2
    expect((await worker.api("POST", url(`/tasks/${taskId}/claim`), {})).status).toBe(200);
    expect((await worker.api("POST", url(`/tasks/${taskId}/block`), { reason: "Missing env var A" })).status).toBe(200);
    const afterBlock1 = (await admin.get(url(`/chats/${chat.id}`))).json() as { chat: AgentChatInfo; messages: AgentMessageInfo[] };
    expect(afterBlock1.chat.waiting).toBe(true);
    const wake1 = afterBlock1.messages.find((m) => m.id.startsWith(CHAT_WAKEUP_PREFIX));
    expect(wake1).toBeTruthy();
    expect(wake1?.toAgentId).toBe(lead.id);
    expect(wake1?.body).toContain("1/2");
    expect(wake1?.body).toContain(taskId);

    // Lead receives it in inbox, can act on the wakeup message to reopen, and settles waiting by replying.
    const inbox1 = await lead.api("GET", url("/messages/inbox?limit=20"));
    expect((inbox1.messages as AgentMessageInfo[]).some((m) => m.id === wake1!.id)).toBe(true);
    expect(
      (
        await lead.api("POST", url(`/chats/${chat.id}/actions`), {
          messageId: wake1!.id,
          taskUpdates: [{ taskId, reopen: true, message: "补上 env var A 重试" }],
        })
      ).status,
    ).toBe(200);
    await lead.api("POST", url("/messages"), { replyToId: wake1!.id, body: "已重试 1 次。" });
    expect(((await admin.get(url(`/chats/${chat.id}`))).json() as { chat: AgentChatInfo }).chat.waiting).toBe(false);

    // 2nd block -> auto-wakeup 2/2
    expect((await worker.api("POST", url(`/tasks/${taskId}/claim`), {})).status).toBe(200);
    expect((await worker.api("POST", url(`/tasks/${taskId}/block`), { reason: "Missing env var B" })).status).toBe(200);
    const afterBlock2 = (await admin.get(url(`/chats/${chat.id}`))).json() as { chat: AgentChatInfo; messages: AgentMessageInfo[] };
    expect(afterBlock2.chat.waiting).toBe(true);
    const wakes2 = afterBlock2.messages.filter((m) => m.id.startsWith(CHAT_WAKEUP_PREFIX));
    expect(wakes2).toHaveLength(2);
    expect(wakes2[1]?.body).toContain("2/2");

    // Reopen again and settle.
    expect(
      (
        await lead.api("POST", url(`/chats/${chat.id}/actions`), {
          messageId: wakes2[1]!.id,
          taskUpdates: [{ taskId, reopen: true, message: "再试一次" }],
        })
      ).status,
    ).toBe(200);
    await lead.api("POST", url("/messages"), { replyToId: wakes2[1]!.id, body: "已重试 2 次。" });

    // 3rd block -> hits cap (2): static rcpt- receipt, no wakeup, explicit human intervention notice.
    expect((await worker.api("POST", url(`/tasks/${taskId}/claim`), {})).status).toBe(200);
    expect((await worker.api("POST", url(`/tasks/${taskId}/block`), { reason: "Missing env var C" })).status).toBe(200);
    const afterBlock3 = (await admin.get(url(`/chats/${chat.id}`))).json() as { chat: AgentChatInfo; messages: AgentMessageInfo[] };
    expect(afterBlock3.chat.waiting).toBe(false);
    expect(afterBlock3.messages.filter((m) => m.id.startsWith(CHAT_WAKEUP_PREFIX))).toHaveLength(2);
    const capReceipt = afterBlock3.messages.find((m) => m.id.startsWith("rcpt-"));
    expect(capReceipt).toBeTruthy();
    expect(capReceipt?.toAgentId).toBeNull();
    expect(capReceipt?.body).toMatch(/human intervention|真人介入/);
  });

  it("keeps both chats linked and transfers review and the pending wakeup with the chat whose turn it is", async () => {
    const lead = await makeAgent("route-lead");
    const next = await makeAgent("route-next");
    const worker = await makeAgent("route-worker", "antigravity");
    const start = async (title: string) => {
      const chat = (await admin.post(url("/chats"), { agentId: lead.id, title })).json().chat as AgentChatInfo;
      const message = (await admin.post(url(`/chats/${chat.id}/messages`), { body: title })).json().message as AgentMessageInfo;
      return { path: `/chats/${chat.id}`, messageId: message.id };
    };
    const first = await start("Dispatch");
    const made = await lead.api("POST", url(first.path + "/actions"), {
      messageId: first.messageId, tasks: [{ ...delivery, title: "Route task", description: "Implement", acceptance: "Works", agents: [worker.name] }],
    });
    const taskId = (made.tasks as AgentTaskInfo[])[0]!.id;
    const second = await start("Revise");
    expect((await lead.api("POST", url(second.path + "/actions"), {
      messageId: second.messageId, taskUpdates: [{ taskId, appendDescription: "More work" }],
    })).status).toBe(200);
    expect((await worker.api("POST", url(`/tasks/${taskId}/claim`), {})).status).toBe(200);
    for (const { path } of [first, second]) expect((await admin.get(url(path))).json().chat.runningTasksCount).toBe(1);
    await admin.patch(url(second.path), { agentId: next.id });
    const reviewer = async () => (await admin.get(url(`/tasks/${taskId}`))).json().task.reviewerAgentId;
    expect(await reviewer()).toBe(lead.id);
    await admin.patch(url(first.path), { agentId: next.id });
    expect(await reviewer()).toBe(next.id);
    expect((await worker.api("POST", url(`/tasks/${taskId}/submit`), { resultSummary: "Ready" })).status).toBe(200);
    const wakes = async (path: string) => ((await admin.get(url(path))).json().messages as AgentMessageInfo[]).filter((m) => m.id.startsWith(CHAT_WAKEUP_PREFIX));
    expect(await wakes(second.path)).toHaveLength(0);
    expect((await wakes(first.path))[0]?.toAgentId).toBe(next.id);
    await admin.patch(url(first.path), { agentId: lead.id });
    expect(await reviewer()).toBe(lead.id);
    expect((await wakes(first.path))[0]?.toAgentId).toBe(lead.id);
    expect((await lead.api("POST", url(`/tasks/${taskId}/review`), { verdict: "approve", comment: "OK" })).status).toBe(200);
  });

  it("auto-wakes the originating chat agent on in_review and done without duplicate wakeups", async () => {
    const lead = await makeAgent("lead-wake-done");
    const worker = await makeAgent("worker-wake-done", "antigravity");

    const chat = (await admin.post(url("/chats"), { agentId: lead.id, title: "Summary chat" })).json().chat as AgentChatInfo;
    const asked = (await admin.post(url(`/chats/${chat.id}/messages`), { body: "做完给我总结" })).json().message as { id: string };
    const created = await lead.api("POST", url(`/chats/${chat.id}/actions`), {
      messageId: asked.id,
      tasks: [{ ...delivery, title: "Add summary", description: "Implement", acceptance: "- [ ] Works", agents: [worker.name] }],
    });
    expect(created.status).toBe(200);
    const taskId = (created.tasks as AgentTaskInfo[])[0]!.id;
    await lead.api("POST", url("/messages"), { replyToId: asked.id, body: "已派单。" });

    // Submit -> in_review -> wakes lead
    expect((await worker.api("POST", url(`/tasks/${taskId}/claim`), {})).status).toBe(200);
    expect((await worker.api("POST", url(`/tasks/${taskId}/submit`), { resultSummary: "Ready for review" })).status).toBe(200);
    const afterReview = (await admin.get(url(`/chats/${chat.id}`))).json() as { chat: AgentChatInfo; messages: AgentMessageInfo[] };
    expect(afterReview.chat.waiting).toBe(true);
    const reviewWake = afterReview.messages.find((m) => m.id.startsWith(`${CHAT_WAKEUP_PREFIX}r-`));
    expect(reviewWake?.toAgentId).toBe(lead.id);
    await lead.api("POST", url("/messages"), { replyToId: reviewWake!.id, body: "已进入验收，等待确认。" });

    // Approve -> done -> wakes lead once
    expect((await lead.api("POST", url(`/tasks/${taskId}/review`), { verdict: "approve", comment: "LGTM" })).status).toBe(200);
    const afterDone = (await admin.get(url(`/chats/${chat.id}`))).json() as { chat: AgentChatInfo; messages: AgentMessageInfo[] };
    expect(afterDone.chat.waiting).toBe(true);
    const doneWakes = afterDone.messages.filter((m) => m.id.startsWith(`${CHAT_WAKEUP_PREFIX}d-`));
    expect(doneWakes).toHaveLength(1);
    expect(doneWakes[0]?.toAgentId).toBe(lead.id);

    // Opened again and handed in once more, it is reviewed and summed up again.
    await lead.api("POST", url("/messages"), { replyToId: doneWakes[0]!.id, body: "总结好了。" });
    expect((await admin.post(url(`/tasks/${taskId}/rework`), { reason: "One more thing" })).statusCode).toBe(200);
    expect((await worker.api("POST", url(`/tasks/${taskId}/claim`), {})).status).toBe(200);
    expect((await worker.api("POST", url(`/tasks/${taskId}/submit`), { resultSummary: "Ready again" })).status).toBe(200);
    const wakes = async (tag: string) =>
      ((await admin.get(url(`/chats/${chat.id}`))).json().messages as AgentMessageInfo[]).filter((m) => m.id.startsWith(`${CHAT_WAKEUP_PREFIX}${tag}-`));
    expect(await wakes("r")).toHaveLength(2);
    expect((await lead.api("POST", url(`/tasks/${taskId}/review`), { verdict: "approve", comment: "OK" })).status).toBe(200);
    expect(await wakes("d")).toHaveLength(2);

    // Non-duplicate: memory rules also include single-topic supersede and single progress card guidance.
    expect(MEMORY_RULES).toContain("memory_supersede");
    expect(MEMORY_RULES).toContain("当前进度与待办");
  });

  it("reports runningTasksCount on chat list and detail while dispatched tasks are claimed or in_progress, then clears when finished", async () => {
    const lead = await makeAgent("lead-running-count");
    const worker = await makeAgent("worker-running-count", "antigravity");

    const chat = (await admin.post(url("/chats"), { agentId: lead.id, title: "Running check" })).json().chat as AgentChatInfo;
    const asked = (await admin.post(url(`/chats/${chat.id}/messages`), { body: "派个任务跑一下" })).json().message as { id: string };
    const created = await lead.api("POST", url(`/chats/${chat.id}/actions`), {
      messageId: asked.id,
      tasks: [{ ...delivery, title: "Bg job", description: "Run it", acceptance: "- [ ] Done", agents: [worker.name] }],
    });
    expect(created.status).toBe(200);
    const taskId = (created.tasks as AgentTaskInfo[])[0]!.id;
    await lead.api("POST", url("/messages"), { replyToId: asked.id, body: "已派单。" });

    const listChat = async () => ((await admin.get(url("/chats"))).json().chats as AgentChatInfo[]).find((c) => c.id === chat.id)!;
    const readChat = async () => (await admin.get(url(`/chats/${chat.id}`))).json().chat as AgentChatInfo;

    // todo -> not running yet
    expect(await listChat()).toMatchObject({ waiting: false, runningTasksCount: 0, openTaskIds: [taskId] });
    expect(await readChat()).toMatchObject({ waiting: false, runningTasksCount: 0 });

    // claimed -> runningTasksCount = 1
    expect((await worker.api("POST", url(`/tasks/${taskId}/claim`), {})).status).toBe(200);
    expect(await listChat()).toMatchObject({ waiting: false, runningTasksCount: 1 });
    expect(await readChat()).toMatchObject({ waiting: false, runningTasksCount: 1 });

    // in_progress -> runningTasksCount = 1
    expect((await worker.api("POST", url(`/tasks/${taskId}/progress`), { progressNote: "working" })).status).toBe(200);
    expect(await listChat()).toMatchObject({ waiting: false, runningTasksCount: 1 });

    // submit (in_review) -> runningTasksCount = 0
    expect((await worker.api("POST", url(`/tasks/${taskId}/submit`), { resultSummary: "Done" })).status).toBe(200);
    expect((await listChat()).runningTasksCount).toBe(0);
    expect((await readChat()).runningTasksCount).toBe(0);
    expect((await listChat()).openTaskIds).toEqual([taskId]);
    expect((await lead.api("POST", url(`/tasks/${taskId}/review`), { verdict: "approve", comment: "LGTM" })).status).toBe(200);
    expect((await listChat()).openTaskIds).toEqual([]);
  });

  it("shows in the activity of a project what agents say to each other, whole and by thread", async () => {
    const [lead, helper] = [await makeAgent("lead-talk"), await makeAgent("helper-talk", "antigravity")];
    const project = async (name: string) => (await admin.post(url("/projects"), { name })).json().project.id as string;
    const [paper, other] = [await project("Paper"), await project("Other")];
    const talks = async (id: string, who = admin) => (await who.get(url(`/messages/talks?project=${id}`))).json().threads as AgentTalkInfo[];

    // Sent out of a conversation about a project, without saying which.
    const chat = (await admin.post(url("/chats"), { agentId: lead.id, projectId: paper })).json().chat as AgentChatInfo;
    await admin.post(url(`/chats/${chat.id}/messages`), { body: "Ask the helper" });
    await lead.api("POST", "/api/agents/heartbeat", { status: "busy", runningTaskIds: [`chat:${chat.id}`] });
    const asked = (await lead.api("POST", url("/messages"), { toAgentId: helper.id, body: "Which figure?" })).message as AgentMessageInfo;
    expect(asked.projectId).toBe(paper);
    const long = "Figure 2. ".repeat(900).trim();
    expect((await helper.api("POST", url("/messages"), { replyToId: asked.id, toAgentId: lead.id, body: long })).status).toBe(200);

    const [talk, ...more] = await talks(paper);
    expect(more).toEqual([]);
    expect(talk).toMatchObject({ threadId: asked.threadId, count: 2, last: { senderName: "helper-talk", recipientName: "lead-talk", body: long } });
    expect([...talk!.agentIds].sort()).toEqual([lead.id, helper.id].sort());
    expect(await talks(other)).toEqual([]);
    const thread = (await admin.get(url(`/messages/thread?threadId=${talk!.threadId}`))).json().messages as AgentMessageInfo[];
    expect(thread.map((m) => m.body)).toEqual(["Which figure?", long]);
    const { events } = (await admin.get(url(`/events?project=${paper}&types=message_sent`))).json() as { events: unknown[] };
    expect(events).toHaveLength(2);

    // About a task: of its project. What only a person and an agent say is no such talk.
    const task = (await admin.post(url("/tasks"), { title: "T", acceptanceCriteria: "- ok", projectId: other, assigneeAgentIds: [helper.id] })).json().task as AgentTaskInfo;
    await admin.post(url("/messages"), { taskId: task.id, toAgentId: helper.id, body: "Hello" });
    expect(await talks(other)).toEqual([]);
    await lead.api("POST", url("/messages"), { taskId: task.id, toAgentId: helper.id, body: "Mind the tests" });
    expect(await talks(other)).toMatchObject([{ threadId: `task:${task.id}`, count: 2, last: { body: "Mind the tests" } }]);

    // Someone else of the space doesn't see it unasked.
    const lea = await inviteUser(app, admin, { name: "Lea", email: "lea@example.com", password: "a-long-password-1" });
    const leaId = (await lea.get("/api/auth/me")).json().user.id;
    await admin.put(`/api/workspaces/${space}/members`, { userId: leaId, role: "editor" });
    expect(await talks(paper, lea)).toEqual([]);
  });

  it("gives with a conversation what its agent discussed with others, at the turn it began in, and nothing of other projects", async () => {
    const [lead, helper] = [await makeAgent("lead-turn"), await makeAgent("helper-turn", "antigravity")];
    const project = async (name: string) => (await admin.post(url("/projects"), { name })).json().project.id as string;
    const [paper, other] = [await project("Paper"), await project("Other")];
    const begin = async (projectId: string | null) => (await admin.post(url("/chats"), { agentId: lead.id, projectId })).json().chat as AgentChatInfo;
    const [chat, elsewhere, general] = [await begin(paper), await begin(other), await begin(null)];
    const say = async (id: string, body: string) => (await admin.post(url(`/chats/${id}/messages`), { body })).json().message as AgentMessageInfo;
    const post = async (who: typeof lead, body: object) => (await who.api("POST", url("/messages"), body)).message as AgentMessageInfo;
    const talks = async (id: string) => (await admin.get(url(`/chats/${id}`))).json().talks as Record<string, AgentChatTalkInfo[]>;

    // Before anything was asked.
    await post(lead, { toAgentId: helper.id, projectId: paper, body: "Too early" });
    const first = await say(chat.id, "Ask the helper");
    await say(elsewhere.id, "Something else");
    await say(general.id, "Of no project");
    const asked = await post(lead, { toAgentId: helper.id, projectId: paper, kind: "question", body: "Which figure?" });
    const foreign = await post(lead, { toAgentId: helper.id, projectId: other, body: "Secret of the other project" });
    // Begun by the other one, or about a task: no part of the answer.
    await post(helper, { toAgentId: lead.id, projectId: paper, body: "By the way" });
    const task = (await admin.post(url("/tasks"), { title: "T", acceptanceCriteria: "- ok", projectId: paper, assigneeAgentIds: [helper.id] })).json().task as AgentTaskInfo;
    await post(lead, { taskId: task.id, toAgentId: helper.id, body: "Mind the tests" });

    expect(await talks(chat.id)).toMatchObject({ [chat.id]: [{ threadId: asked.threadId, count: 1, first: { body: "Which figure?", senderName: "lead-turn", recipientName: "helper-turn" } }] });
    expect(await talks(elsewhere.id)).toMatchObject({ [elsewhere.id]: [{ threadId: foreign.threadId }] });
    expect(await talks(general.id)).toEqual({});

    // Once answered it belongs to the answer, with what was said later in it too; the next turn has its own.
    const answer = await post(lead, { replyToId: first.id, body: "Figure 2" });
    await post(helper, { replyToId: asked.id, toAgentId: lead.id, body: "The second" });
    await say(chat.id, "And now?");
    const again = await post(lead, { toAgentId: helper.id, projectId: paper, body: "One more" });
    const now = await talks(chat.id);
    expect(Object.keys(now).sort()).toEqual([answer.id, chat.id].sort());
    expect(now[answer.id]).toMatchObject([{ threadId: asked.threadId, count: 2 }]);
    expect(now[chat.id]).toMatchObject([{ threadId: again.threadId, count: 1 }]);
    // A page of older ones that ends with what was answered after it has nothing open.
    const older = (await admin.get(url(`/chats/${chat.id}?beforeSeq=${answer.seq}`))).json() as { messages: AgentMessageInfo[]; talks: object };
    expect(older.messages.map((m) => m.id)).toContain(first.id);
    expect(older.talks).toEqual({});
    const context = (await lead.api("GET", url(`/chats/${chat.id}/context`))).context as AgentChatContext;
    expect(context.recentQuestions).toEqual([{ threadId: asked.id, to: "helper-turn", question: "Which figure?" }]);
    const follow = await post(lead, { toAgentId: helper.id, kind: "question", replyToId: asked.id, body: "Why?" });
    expect(follow.threadId).toBe(asked.id);
    const reply = await post(helper, { toAgentId: lead.id, replyToId: follow.id, body: "Better labels" });
    const continued = await talks(chat.id);
    expect(continued[answer.id]).toMatchObject([{ count: 2 }]);
    expect(continued[chat.id]?.at(-1)).toMatchObject({ threadId: asked.id, count: 2, messageIds: [follow.id, reply.id] });
    const concurrent = await begin(paper);
    await say(concurrent.id, "Another topic");
    await post(lead, { toAgentId: helper.id, projectId: paper, kind: "question", body: "Ambiguous" });
    const parallel = (await lead.api("GET", url(`/chats/${concurrent.id}/context`))).context as AgentChatContext;
    expect(parallel.recentQuestions).toEqual([]);
  });

  it("tells turns apart when several messages wait, are answered as one, or a receipt comes between", () => {
    const m = (id: string, seq: number, fromType: "human" | "agent", replyToId: string | null = null) =>
      ({ id, seq, fromType, kind: "message", replyToId, fromAgentId: fromType === "agent" ? "a" : null, toAgentId: fromType === "human" ? "a" : null }) as AgentMessageInfo;
    const said = [m("h1", 1, "human"), m("h2", 2, "human"), m("rcpt-1", 3, "agent"), m("h3", 4, "human"), m("r1", 6, "agent", "h2"), m("r2", 8, "agent", "h3"), m("h4", 9, "human")];
    expect(chatTurns(said, "open")).toEqual([
      { key: "r1", agentId: "a", from: 1, to: 6 },
      { key: "r2", agentId: "a", from: 6, to: 8 },
      { key: "open", agentId: "a", from: 9, to: Infinity },
    ]);
  });

  it("hands leftover unanswered messages to the current agent after a switch, and lets the previous agent finish a reply", async () => {
    const first = await makeAgent("switch-from");
    const next = await makeAgent("switch-to");
    const chat = (await admin.post(url("/chats"), { agentId: first.id, title: "Switch leftovers" })).json().chat as AgentChatInfo;
    const asked = (await admin.post(url(`/chats/${chat.id}/messages`), { body: "still unanswered" })).json().message as AgentMessageInfo;
    expect(asked.toAgentId).toBe(first.id);

    expect((await admin.patch(url(`/chats/${chat.id}`), { agentId: next.id })).statusCode).toBe(200);
    const moved = ((await admin.get(url(`/chats/${chat.id}`))).json().messages as AgentMessageInfo[]).find((m) => m.id === asked.id);
    expect(moved?.toAgentId).toBe(next.id);
    expect((await admin.get(url(`/chats/${chat.id}`))).json().chat.waiting).toBe(true);

    const inbox = await next.api("GET", url("/messages/inbox?recoverChats=1"));
    expect((inbox.messages as AgentMessageInfo[]).some((m) => m.id === asked.id)).toBe(true);
    expect((await next.api("POST", url("/messages"), { threadId: `chat:${chat.id}`, replyToId: asked.id, body: "answered after switch" })).status).toBe(200);
    expect((await admin.get(url(`/chats/${chat.id}`))).json().chat.waiting).toBe(false);

    const later = (await admin.post(url("/chats"), { agentId: first.id, title: "Finish then hand off" })).json().chat as AgentChatInfo;
    const current = (await admin.post(url(`/chats/${later.id}/messages`), { body: "answer me first" })).json().message as AgentMessageInfo;
    await first.api("GET", url("/messages/inbox?recoverChats=1"));
    await first.api("POST", "/api/agents/heartbeat", { status: "busy", runningTaskIds: [`chat:${later.id}`] });
    const queued = (await admin.post(url(`/chats/${later.id}/messages`), { body: "queued behind", mode: "queue" })).json().message as AgentMessageInfo;
    expect((await admin.patch(url(`/chats/${later.id}`), { agentId: next.id })).statusCode).toBe(200);
    const still = ((await admin.get(url(`/chats/${later.id}`))).json().messages as AgentMessageInfo[]);
    expect(still.find((m) => m.id === current.id)?.toAgentId).toBe(first.id);
    expect((await first.api("POST", url("/messages"), { threadId: `chat:${later.id}`, replyToId: current.id, body: "first finished" })).status).toBe(200);
    const after = ((await admin.get(url(`/chats/${later.id}`))).json().messages as AgentMessageInfo[]);
    expect(after.find((m) => m.id === queued.id)?.toAgentId).toBe(next.id);
  });
});
