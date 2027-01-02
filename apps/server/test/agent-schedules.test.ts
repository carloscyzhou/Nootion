import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { eq } from "drizzle-orm";
import { AgentRunner } from "@nootion/agent-runner";
import { computeNextScheduleRun, type AgentChatInfo, type AgentInfo, type AgentScheduleInfo, type AgentScheduleRunInfo } from "@nootion/shared";
import { agentScheduleRuns, agentSchedules } from "../src/db/schema.js";
import { openDb } from "../src/db/index.js";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { inviteUser, makeApp, setupAdmin, type Client } from "./helpers.js";

let app: FastifyInstance;
let alice: Client;
let bob: Client;
let spaceS: string;
let base: string;

beforeEach(async () => {
  app = await makeApp();
  alice = await setupAdmin(app);
  spaceS = (await alice.post("/api/workspaces", { name: "Space S" })).json().workspace.id as string;

  bob = await inviteUser(app, alice, { name: "Bob", email: "bob@example.com", password: "a-long-password-1" });
  const bobId = (await bob.get("/api/auth/me")).json().user.id as string;
  await alice.put(`/api/workspaces/${spaceS}/members`, { userId: bobId, role: "editor" });

  base = await app.listen({ port: 0, host: "127.0.0.1" });
});

afterEach(async () => {
  await app.close();
});

const url = (spaceId: string, rest: string) => `/api/spaces/${spaceId}/agents${rest}`;

async function makeAgent(client: Client, spaceId: string, name: string, kind = "claude-code") {
  const { token, agent } = (await client.post(url(spaceId, "/tokens"), { name, kind })).json() as { token: string; agent: AgentInfo };
  const api = async (method: "GET" | "POST" | "PATCH", reqPath: string, payload?: object) => {
    const res = await app.inject({ method, url: reqPath, headers: { authorization: `Bearer ${token}` }, ...(payload ? { payload } : {}) });
    return { status: res.statusCode, ...(res.json() as Record<string, unknown>) } as { status: number; [k: string]: any };
  };
  await api("POST", "/api/agents/heartbeat", { status: "idle" });
  return { id: agent.id, name: agent.name, token, api };
}

async function connectMcp(bearer: string, query = "") {
  const client = new McpClient({ name: "schedule-mcp-test", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${base}/mcp${query}`), {
      requestInit: { headers: { authorization: `Bearer ${bearer}` } },
    }),
  );
  return client;
}

async function callTool(client: McpClient, name: string, args: Record<string, unknown> = {}) {
  const res = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
  const text = res.content[0]?.text ?? "";
  return { error: res.isError ?? false, text, json: () => JSON.parse(text) };
}

describe("Server-persisted scheduled wakeups (Web API + MCP + scheduler edge cases)", () => {
  it("computes timezone-aware next run times across Asia/Shanghai, America/New_York, and UTC", () => {
    const baseNow = new Date("2026-06-15T00:30:00.000Z"); // 08:30 in Asia/Shanghai, 20:30 prev day in America/New_York
    const shanghai = computeNextScheduleRun(
      { kind: "recurring", runAt: null, frequency: "daily", intervalValue: 1, weekdays: [], monthDay: 1, time: "09:00", timeZone: "Asia/Shanghai" },
      baseNow,
    );
    expect(shanghai?.toISOString()).toBe("2026-06-15T01:00:00.000Z");

    const ny = computeNextScheduleRun(
      { kind: "recurring", runAt: null, frequency: "daily", intervalValue: 1, weekdays: [], monthDay: 1, time: "09:00", timeZone: "America/New_York" },
      baseNow,
    );
    // June in NY is EDT (UTC-4) -> 09:00 EDT = 13:00 UTC
    expect(ny?.toISOString()).toBe("2026-06-15T13:00:00.000Z");

    const invalid = computeNextScheduleRun(
      { kind: "recurring", runAt: null, frequency: "daily", intervalValue: 1, weekdays: [], monthDay: 1, time: "09:00", timeZone: "Mars/Olympus" },
      baseNow,
    );
    expect(invalid).toBeNull();
  });

  it("manages one-shot & recurring schedules via Web API and MCP for self, chat, and task targets", async () => {
    const aliceAgent = await makeAgent(alice, spaceS, "alice-runner");
    const chat = (await alice.post(url(spaceS, "/chats"), { agentId: aliceAgent.id, title: "Ops Chat" })).json().chat as AgentChatInfo;
    const task = (
      await alice.post(url(spaceS, "/tasks"), {
        title: "Monitor deploy",
        assigneeAgentIds: [aliceAgent.id],
        acceptanceCriteria: "- [ ] Deploy verified",
      })
    ).json().task as { id: string };

    // 1. Human creates a one-shot chat wakeup via Web API
    const runAt = new Date(Date.now() + 60_000).toISOString();
    const webRes = await alice.post(url(spaceS, "/schedules"), {
      title: "Check deploy in chat",
      prompt: "Report status now",
      kind: "once",
      runAt,
      timeZone: "Asia/Shanghai",
      targetType: "chat",
      targetChatId: chat.id,
      idempotencyKey: "web-sched-1",
    });
    expect(webRes.statusCode).toBe(200);
    const chatSched = webRes.json().schedule as AgentScheduleInfo;
    expect(chatSched.status).toBe("active");
    expect(chatSched.nextRunAt).toBe(runAt);
    expect(chatSched.targetChatId).toBe(chat.id);

    // Idempotency key returns same schedule instead of duplicating
    const dupRes = await alice.post(url(spaceS, "/schedules"), {
      title: "Check deploy in chat",
      prompt: "Report status now",
      kind: "once",
      runAt,
      timeZone: "Asia/Shanghai",
      targetType: "chat",
      targetChatId: chat.id,
      idempotencyKey: "web-sched-1",
    });
    expect(dupRes.json().schedule.id).toBe(chatSched.id);

    // 2. Agent creates recurring self-wakeup and task-wakeup via MCP
    const mcp = await connectMcp(aliceAgent.token, "?tools=schedules");
    try {
      const selfCreated = await callTool(mcp, "schedule_create", {
        title: "Self heartbeat check",
        prompt: "Inspect inbox",
        kind: "recurring",
        frequency: "interval",
        interval_value: 15,
        time_zone: "UTC",
        target_type: "self",
        space_id: spaceS,
      });
      expect(selfCreated.error).toBe(false);
      const selfSched = selfCreated.json().schedule as AgentScheduleInfo;
      expect(selfSched.targetAgentId).toBe(aliceAgent.id);
      expect(selfSched.nextRunAt).toBeTruthy();

      const taskCreated = await callTool(mcp, "schedule_create", {
        title: "Task progress nudge",
        prompt: "Check build logs",
        kind: "once",
        run_at: runAt,
        time_zone: "UTC",
        target_type: "task",
        target_task_id: task.id,
        space_id: spaceS,
      });
      expect(taskCreated.error).toBe(false);
      const taskSched = taskCreated.json().schedule as AgentScheduleInfo;

      // Fire due one-shot schedules
      const fireAt = new Date(Date.parse(runAt) + 5_000);
      const tick1 = app.agentSchedules.tick(fireAt);
      expect(tick1.succeeded).toBe(2);

      // Duplicate tick at same timestamp must NOT fire again
      const tick2 = app.agentSchedules.tick(fireAt);
      expect(tick2.processed).toBe(0);

      // Verify chat received deterministic wakeup message
      const chatDetail = (await alice.get(url(spaceS, `/chats/${chat.id}`))).json() as { messages: { id: string; body: string }[] };
      expect(chatDetail.messages.some((m) => m.id.startsWith("wake-sched-") && m.body.includes("Report status now"))).toBe(true);

      // Verify task thread received wakeup message
      const taskThread = (await alice.get(url(spaceS, `/messages/thread?taskId=${task.id}`))).json() as { messages: { id: string; body: string }[] };
      expect(taskThread.messages.some((m) => m.id.startsWith("wake-sched-") && m.body.includes("Check build logs"))).toBe(true);

      // Verify MCP schedule_get & schedule_runs show completed state and history
      const got = await callTool(mcp, "schedule_get", { schedule_id: taskSched.id, space_id: spaceS });
      expect(got.json().schedule.status).toBe("completed");
      expect(got.json().runs).toHaveLength(1);
      expect(got.json().runs[0].status).toBe("succeeded");

      // Verify schedule_list returns all 3
      const listed = await callTool(mcp, "schedule_list", { space_id: spaceS });
      expect(listed.json().schedules).toHaveLength(3);
    } finally {
      await mcp.close();
    }
  });

  it.each(["self", "chat"] as const)("delivers %s wakeups with low quota and recovers an already deferred trigger exactly once", async (targetType) => {
    const agent = await makeAgent(alice, spaceS, `low-${targetType}`);
    const chat =
      targetType === "chat" ? ((await alice.post(url(spaceS, "/chats"), { agentId: agent.id, title: "Scheduled review" })).json().chat as AgentChatInfo) : null;
    const runAt = new Date(Date.now() + 60_000);
    const schedule = (
      await alice.post(url(spaceS, "/schedules"), {
        title: "Continue review",
        kind: "once",
        runAt: runAt.toISOString(),
        timeZone: "UTC",
        targetType,
        ...(chat ? { targetChatId: chat.id } : { targetAgentId: agent.id }),
      })
    ).json().schedule as AgentScheduleInfo;
    await agent.api("POST", "/api/agents/heartbeat", {
      status: "idle",
      quota: { state: "exhausted", reason: "Limit", resetsAt: new Date(runAt.getTime() + 3600_000).toISOString() },
    });
    app.agentSchedules.tick(new Date(runAt.getTime() + 1_000));
    expect((await alice.get(url(spaceS, `/schedules/${schedule.id}`))).json().schedule.lastRunStatus).toBe("deferred_quota");
    await agent.api("POST", "/api/agents/heartbeat", {
      status: "idle",
      quota: { state: "low", reason: "7% remains", resetsAt: new Date(runAt.getTime() + 3600_000).toISOString() },
    });
    app.agentSchedules.tick(new Date(runAt.getTime() + 2_000));
    app.agentSchedules.tick(new Date(runAt.getTime() + 3_000));
    const result = (await alice.get(url(spaceS, `/schedules/${schedule.id}`))).json();
    expect(result.schedule.status).toBe("completed");
    expect(result.schedule.runCount).toBe(1);
    expect(result.schedule.lastError).toBeNull();
    expect(result.runs).toHaveLength(1);
    expect(result.runs[0].status).toBe("succeeded");
  });

  it("defers when target agent is offline or quota-exhausted and delivers once on recovery (never if cancelled/paused)", async () => {
    const aliceAgent = await makeAgent(alice, spaceS, "alice-offline-agent");
    const runAt = new Date(Date.now() + 60_000);

    // Put agent offline first via direct DB update (simulating heartbeat timeout)
    const sched = (
      await alice.post(url(spaceS, "/schedules"), {
        title: "Offline test",
        prompt: "Wake when back",
        kind: "once",
        runAt: runAt.toISOString(),
        timeZone: "UTC",
        targetType: "self",
        targetAgentId: aliceAgent.id,
      })
    ).json().schedule as AgentScheduleInfo;

    // Mark agent offline
    app.db.$client.prepare("UPDATE agents SET status = 'offline' WHERE id = ?").run(aliceAgent.id);

    const t1 = new Date(runAt.getTime() + 5_000);
    const res1 = app.agentSchedules.tick(t1);
    expect(res1.deferred).toBe(1);

    // Repeated ticks while offline do NOT create duplicate runs
    app.agentSchedules.tick(new Date(t1.getTime() + 15_000));
    const runsOffline = (await alice.get(url(spaceS, `/schedules/${sched.id}/runs`))).json().runs as AgentScheduleRunInfo[];
    expect(runsOffline).toHaveLength(1);
    expect(runsOffline[0]!.status).toBe("deferred_offline");

    // Now simulate agent online, but quota exhausted
    await aliceAgent.api("POST", "/api/agents/heartbeat", {
      status: "idle",
      quota: { state: "exhausted", reason: "5h limit reached", resetsAt: new Date(t1.getTime() + 3600_000).toISOString() },
    });
    app.agentSchedules.tick(new Date(t1.getTime() + 20_000));
    const runsQuota = (await alice.get(url(spaceS, `/schedules/${sched.id}/runs`))).json().runs as AgentScheduleRunInfo[];
    expect(runsQuota).toHaveLength(1);
    expect(runsQuota[0]!.status).toBe("deferred_quota");

    // Recover quota via heartbeat (quota: null clears exhausted state) -> triggers immediate delivery ONCE!
    const recoverRes = await aliceAgent.api("POST", "/api/agents/heartbeat", { status: "idle", quota: null });
    expect(recoverRes.status).toBe(200);
    const afterRecover = (await alice.get(url(spaceS, `/schedules/${sched.id}`))).json() as { schedule: AgentScheduleInfo; runs: AgentScheduleRunInfo[] };
    expect(afterRecover.schedule.status).toBe("completed");
    expect(afterRecover.schedule.runCount).toBe(1);
    expect(afterRecover.runs).toHaveLength(1);
    expect(afterRecover.runs[0]!.status).toBe("succeeded");

    // Second test: if cancelled while deferred_offline, coming back online MUST NOT fire or resume!
    const sched2 = (
      await alice.post(url(spaceS, "/schedules"), {
        title: "Cancel while offline",
        prompt: "Must not fire",
        kind: "once",
        runAt: new Date(Date.now() + 60_000).toISOString(),
        timeZone: "UTC",
        targetType: "self",
        targetAgentId: aliceAgent.id,
      })
    ).json().schedule as AgentScheduleInfo;
    app.db.$client.prepare("UPDATE agents SET status = 'offline' WHERE id = ?").run(aliceAgent.id);
    app.agentSchedules.tick(new Date(Date.now() + 70_000));

    const cancelRes = await alice.post(url(spaceS, `/schedules/${sched2.id}/cancel`), {});
    expect(cancelRes.statusCode).toBe(200);
    expect(cancelRes.json().schedule.status).toBe("cancelled");

    // Attempt to resume cancelled schedule -> 409!
    const resumeCancelled = await alice.post(url(spaceS, `/schedules/${sched2.id}/resume`), { runAt: new Date(Date.now() + 120_000).toISOString() });
    expect(resumeCancelled.statusCode).toBe(409);

    // Agent reconnects -> cancelled schedule MUST stay cancelled with 0 succeeded runs
    await aliceAgent.api("POST", "/api/agents/heartbeat", { status: "idle" });
    const final2 = (await alice.get(url(spaceS, `/schedules/${sched2.id}`))).json() as { schedule: AgentScheduleInfo; runs: AgentScheduleRunInfo[] };
    expect(final2.schedule.status).toBe("cancelled");
    expect(final2.schedule.runCount).toBe(0);
    expect(final2.runs.every((r) => r.status !== "succeeded")).toBe(true);
  });

  it("handles pause/resume, invalid/cancelled targets (never reopens cancelled tasks), and prevents cross-user access", async () => {
    const aliceAgent = await makeAgent(alice, spaceS, "alice-task-runner");
    const bobAgent = await makeAgent(bob, spaceS, "bob-runner");
    const bobChat = (await bob.post(url(spaceS, "/chats"), { agentId: bobAgent.id, title: "Bob Private Chat" })).json().chat as AgentChatInfo;

    // Alice cannot schedule a wakeup on Bob's private chat or Bob's agent
    const crossChat = await alice.post(url(spaceS, "/schedules"), {
      title: "Cross user",
      kind: "once",
      runAt: new Date(Date.now() + 60_000).toISOString(),
      timeZone: "UTC",
      targetType: "chat",
      targetChatId: bobChat.id,
    });
    expect(crossChat.statusCode).toBe(403);

    const crossAgent = await alice.post(url(spaceS, "/schedules"), {
      title: "Cross agent",
      kind: "once",
      runAt: new Date(Date.now() + 60_000).toISOString(),
      timeZone: "UTC",
      targetType: "self",
      targetAgentId: bobAgent.id,
    });
    expect(crossAgent.statusCode).toBe(403);

    // Target task cancelled before schedule fires -> schedule fails cleanly and NEVER reopens task
    const task = (
      await alice.post(url(spaceS, "/tasks"), {
        title: "Soon cancelled task",
        assigneeAgentIds: [aliceAgent.id],
        acceptanceCriteria: "- [ ] Done",
      })
    ).json().task as { id: string };

    const runAt = new Date(Date.now() + 60_000);
    const taskSched = (
      await alice.post(url(spaceS, "/schedules"), {
        title: "Wake cancelled task",
        kind: "once",
        runAt: runAt.toISOString(),
        timeZone: "UTC",
        targetType: "task",
        targetTaskId: task.id,
      })
    ).json().schedule as AgentScheduleInfo;

    // Cancel the task first
    await alice.patch(url(spaceS, `/tasks/${task.id}`), { status: "cancelled" });

    // Fire schedule -> must fail and leave task cancelled!
    const tickRes = app.agentSchedules.tick(new Date(runAt.getTime() + 5_000));
    expect(tickRes.failed).toBe(1);
    const taskAfter = (await alice.get(url(spaceS, `/tasks/${task.id}`))).json().task as { status: string };
    expect(taskAfter.status).toBe("cancelled");
    const schedAfter = (await alice.get(url(spaceS, `/schedules/${taskSched.id}`))).json().schedule as AgentScheduleInfo;
    expect(schedAfter.status).toBe("failed");
    expect(schedAfter.lastError).toMatch(/cancelled/i);

    // Recurring schedule pause & resume skips missed slots during pause
    const rec = (
      await alice.post(url(spaceS, "/schedules"), {
        title: "Every 10 min",
        kind: "recurring",
        frequency: "interval",
        intervalValue: 10,
        timeZone: "UTC",
        targetType: "self",
        targetAgentId: aliceAgent.id,
      })
    ).json().schedule as AgentScheduleInfo;

    const paused = (await alice.post(url(spaceS, `/schedules/${rec.id}/pause`), {})).json().schedule as AgentScheduleInfo;
    expect(paused.status).toBe("paused");
    expect(paused.nextRunAt).toBeNull();
    // Tick far in future while paused -> 0 executions
    expect(app.agentSchedules.tick(new Date(Date.now() + 3_600_000)).processed).toBe(0);

    const resumed = (await alice.post(url(spaceS, `/schedules/${rec.id}/resume`), {})).json().schedule as AgentScheduleInfo;
    expect(resumed.status).toBe("active");
    expect(Date.parse(resumed.nextRunAt!)).toBeGreaterThan(Date.now());

    // Target task with no assigned agent -> skipped cleanly with reason instead of false succeeded
    const unassignedTask = (
      await alice.post(url(spaceS, "/tasks"), {
        title: "Unassigned task",
        assigneeAgentIds: [],
        acceptanceCriteria: "- [ ] Assign later",
      })
    ).json().task as { id: string };
    const unassignedRunAt = new Date(Date.now() + 60_000);
    const unassignedSched = (
      await alice.post(url(spaceS, "/schedules"), {
        title: "Wake unassigned task",
        prompt: "Ping assignee",
        kind: "once",
        runAt: unassignedRunAt.toISOString(),
        timeZone: "UTC",
        targetType: "task",
        targetTaskId: unassignedTask.id,
      })
    ).json().schedule as AgentScheduleInfo;

    const unassignedTick = app.agentSchedules.tick(new Date(unassignedRunAt.getTime() + 5_000));
    expect(unassignedTick.skipped).toBe(1);
    expect(unassignedTick.succeeded).toBe(0);
    const unassignedDetail = (await alice.get(url(spaceS, `/schedules/${unassignedSched.id}`))).json() as {
      schedule: AgentScheduleInfo;
      runs: AgentScheduleRunInfo[];
    };
    expect(unassignedDetail.schedule.lastRunStatus).toBe("skipped");
    expect(unassignedDetail.schedule.lastError).toMatch(/no assigned agent/i);
    expect(unassignedDetail.runs).toHaveLength(1);
    expect(unassignedDetail.runs[0]!.status).toBe("skipped");
    expect(unassignedDetail.runs[0]!.summary).toMatch(/no assigned agent/i);
    const unassignedThread = (await alice.get(url(spaceS, `/messages/thread?taskId=${unassignedTask.id}`))).json().messages as { body: string }[];
    expect(unassignedThread.some((m) => m.body.includes("Wake unassigned task"))).toBe(false);

    // Read-only personal token can list/get schedules but cannot create or cancel
    const roToken = (await alice.post("/api/tokens", { name: "ReadOnly", workspaceIds: [spaceS], readOnly: true, expiresInDays: null })).json().token as string;
    const roList = await app.inject({ method: "GET", url: url(spaceS, "/schedules"), headers: { authorization: `Bearer ${roToken}` } });
    expect(roList.statusCode).toBe(200);
    const roCreate = await app.inject({
      method: "POST",
      url: url(spaceS, "/schedules"),
      headers: { authorization: `Bearer ${roToken}` },
      payload: { title: "Denied", kind: "once", runAt: new Date(Date.now() + 60_000).toISOString(), timeZone: "UTC", targetType: "self" },
    });
    expect(roCreate.statusCode).toBe(403);
  });

  it("recovers persisted schedules across server restart without burst-firing missed recurring windows or reviving cancelled schedules", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nootion-sched-restart-"));
    const dbFile = path.join(tmpDir, "nootion.db");
    const cfg = loadConfig({
      APP_SECRET: "test-secret-0123456789abcdef0123456789abcdef",
      APP_URL: "http://127.0.0.1",
      DATA_DIR: tmpDir,
      DEMO_PAGE: "false",
      UPDATE_CHECK: "false",
      SELF_UPDATE: "false",
    });
    try {
      // Boot #1: create recurring active schedule + cancelled schedule, then shut down
      const db1 = openDb(dbFile);
      const app1 = await buildApp({ db: db1, config: cfg });
      await app1.ready();
      const admin1 = await setupAdmin(app1);
      const sp = (await admin1.post("/api/workspaces", { name: "Restart Space" })).json().workspace.id as string;
      const { agent, token } = (await admin1.post(url(sp, "/tokens"), { name: "restart-agent", kind: "claude-code" })).json() as {
        agent: AgentInfo;
        token: string;
      };
      await app1.inject({ method: "POST", url: "/api/agents/heartbeat", headers: { authorization: `Bearer ${token}` }, payload: { status: "idle" } });

      const activeRec = (
        await admin1.post(url(sp, "/schedules"), {
          title: "Recurring restart check",
          prompt: "Check after restart",
          kind: "recurring",
          frequency: "interval",
          intervalValue: 5,
          timeZone: "UTC",
          targetType: "self",
          targetAgentId: agent.id,
        })
      ).json().schedule as AgentScheduleInfo;

      const cancelledSched = (
        await admin1.post(url(sp, "/schedules"), {
          title: "Cancelled before restart",
          kind: "recurring",
          frequency: "interval",
          intervalValue: 5,
          timeZone: "UTC",
          targetType: "self",
          targetAgentId: agent.id,
        })
      ).json().schedule as AgentScheduleInfo;
      await admin1.post(url(sp, `/schedules/${cancelledSched.id}/cancel`), {});

      // Move activeRec.nextRunAt 2 hours into the past (simulating 2h downtime = 24 missed windows)
      // and insert a stale "running" run row (simulating crash mid-flight).
      const past = new Date(Date.now() - 2 * 3600_000);
      db1.update(agentSchedules).set({ nextRunAt: past }).where(eq(agentSchedules.id, activeRec.id)).run();
      db1
        .insert(agentScheduleRuns)
        .values({
          id: "stale-running-1",
          scheduleId: activeRec.id,
          spaceId: sp,
          triggerKey: "slot:crashed",
          scheduledFor: new Date(past.getTime() - 60_000),
          startedAt: new Date(past.getTime() - 60_000),
          status: "running",
          attempts: 1,
          targetType: "self",
          targetId: agent.id,
        })
        .run();

      await app1.close();
      db1.$client.close();

      // Boot #2 on the SAME SQLite file: recoverOnStartup runs automatically on ready()!
      const db2 = openDb(dbFile);
      const app2 = await buildApp({ db: db2, config: cfg });
      await app2.ready();

      const runs = db2.select().from(agentScheduleRuns).where(eq(agentScheduleRuns.scheduleId, activeRec.id)).all();
      const stale = runs.find((r) => r.id === "stale-running-1");
      expect(stale?.status).toBe("failed");
      // Exactly 1 recovered run (NOT 24 burst runs!)
      const succeeded = runs.filter((r) => r.status === "succeeded");
      expect(succeeded).toHaveLength(1);

      const activeAfter = db2.select().from(agentSchedules).where(eq(agentSchedules.id, activeRec.id)).get()!;
      expect(activeAfter.status).toBe("active");
      expect(activeAfter.nextRunAt!.getTime()).toBeGreaterThan(Date.now());

      const cancelledAfter = db2.select().from(agentSchedules).where(eq(agentSchedules.id, cancelledSched.id)).get()!;
      expect(cancelledAfter.status).toBe("cancelled");
      expect(cancelledAfter.runCount).toBe(0);

      await app2.close();
      db2.$client.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("delivers scheduled task wakeups end-to-end to an active AgentRunner (running steer + blocked answer) while honoring paused/cancelled constraints", async () => {
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "nootion-sched-e2e-"));
    const aliceAgent = await makeAgent(alice, spaceS, "alice-e2e-runner");

    const runningTask = (
      await alice.post(url(spaceS, "/tasks"), {
        title: "Long running task",
        description: "Wait for scheduled checkpoint",
        acceptanceCriteria: "- [ ] Report status",
        assigneeAgentIds: [aliceAgent.id],
      })
    ).json().task as { id: string };

    const blockedTask = (
      await alice.post(url(spaceS, "/tasks"), {
        title: "Blocked task awaiting check",
        description: "Wait on external vendor",
        acceptanceCriteria: "- [ ] Follow up",
        assigneeAgentIds: [aliceAgent.id],
      })
    ).json().task as { id: string };
    await aliceAgent.api("POST", url(spaceS, `/tasks/${blockedTask.id}/claim`), {});
    await aliceAgent.api("POST", url(spaceS, `/tasks/${blockedTask.id}/block`), { reason: "Waiting on vendor" });

    const pausedTask = (
      await alice.post(url(spaceS, "/tasks"), {
        title: "Paused task",
        description: "Must stay paused",
        acceptanceCriteria: "- [ ] Keep paused",
        assigneeAgentIds: [aliceAgent.id],
      })
    ).json().task as { id: string };
    await alice.post(url(spaceS, `/tasks/${pausedTask.id}/pause`), {});

    const runAt = new Date(Date.now() + 60_000);
    const runSched = (
      await alice.post(url(spaceS, "/schedules"), {
        title: "Running task checkpoint",
        prompt: "Check CI logs and report now",
        kind: "once",
        runAt: runAt.toISOString(),
        timeZone: "Asia/Shanghai",
        targetType: "task",
        targetTaskId: runningTask.id,
      })
    ).json().schedule as AgentScheduleInfo;

    const blockedSched = (
      await alice.post(url(spaceS, "/schedules"), {
        title: "Blocked task follow-up",
        prompt: "Check if vendor unblocked",
        kind: "once",
        runAt: runAt.toISOString(),
        timeZone: "Asia/Shanghai",
        targetType: "task",
        targetTaskId: blockedTask.id,
      })
    ).json().schedule as AgentScheduleInfo;

    const pausedSched = (
      await alice.post(url(spaceS, "/schedules"), {
        title: "Paused task wakeup",
        prompt: "Should never fire",
        kind: "once",
        runAt: runAt.toISOString(),
        timeZone: "Asia/Shanghai",
        targetType: "task",
        targetTaskId: pausedTask.id,
      })
    ).json().schedule as AgentScheduleInfo;

    const followUps: string[] = [];
    const answered: string[] = [];
    let execRound = 0;
    let resolveStarted!: () => void;
    const started = new Promise<void>((r) => {
      resolveStarted = r;
    });
    let resolveFinished!: () => void;
    const finished = new Promise<void>((r) => {
      resolveFinished = r;
    });
    let resolveAnswered!: () => void;
    const answeredDone = new Promise<void>((r) => {
      resolveAnswered = r;
    });

    const runner = new AgentRunner({
      baseUrl: base,
      agentToken: aliceAgent.token,
      kind: "claude-code",
      repoDir,
      dataDir: repoDir,
      autoReview: false,
      disableQuotaProbe: true,
      heartbeatIntervalMs: 60_000,
      fallbackPollIntervalMs: 250,
      log: () => {},
      answerer: async (input) => {
        answered.push(input.body);
        setTimeout(resolveAnswered, 30);
        return { text: "Checked blocked vendor status.", tokensUsed: 0, costCentsUsed: 0 };
      },
      executor: async (input) => {
        execRound++;
        if (execRound === 1) {
          resolveStarted();
          await new Promise<void>((_, reject) => {
            if (input.signal?.aborted) return reject(new Error("aborted"));
            input.signal?.addEventListener("abort", () => reject(new Error("aborted")));
          });
        }
        if (input.followUpPrompt) followUps.push(input.followUpPrompt);
        setTimeout(resolveFinished, 30);
        return { summary: "Reported CI checkpoint from scheduled wakeup", tokensUsed: 15, costCentsUsed: 0 };
      },
    });

    try {
      await runner.start();
      // Wait until the runner has claimed & started step 1 of runningTask
      await Promise.race([started, new Promise((_, rej) => setTimeout(() => rej(new Error("timed out waiting for task start")), 5000))]);

      // Fire all three schedules at once via server scheduler tick
      const tickRes = app.agentSchedules.tick(new Date(runAt.getTime() + 5_000));
      expect(tickRes.succeeded).toBe(2); // runningTask + blockedTask
      expect(tickRes.skipped).toBe(1); // pausedTask skipped without auto-resuming

      await Promise.race([finished, new Promise((_, rej) => setTimeout(() => rej(new Error("timed out waiting for steered task")), 5000))]);
      await Promise.race([answeredDone, new Promise((_, rej) => setTimeout(() => rej(new Error("timed out waiting for blocked task answer")), 5000))]);
      await new Promise((r) => setTimeout(r, 120));

      // 1. Running task executor ACTUALLY received the scheduled wakeup prompt via steering
      expect(execRound).toBe(2);
      expect(followUps).toHaveLength(1);
      expect(followUps[0]).toContain("[Scheduled Wakeup] Running task checkpoint");
      expect(followUps[0]).toContain("Check CI logs and report now");

      // 2. Blocked task wakeup was consumed by runner answerer and posted back to the task thread
      expect(answered).toHaveLength(1);
      expect(answered[0]).toContain("[Scheduled Wakeup] Blocked task follow-up");
      const blockedThread = (await alice.get(url(spaceS, `/messages/thread?taskId=${blockedTask.id}`))).json().messages as { fromType: string; body: string }[];
      expect(blockedThread.some((m) => m.fromType === "agent" && m.body.includes("Checked blocked vendor status."))).toBe(true);

      // 3. Paused task remained paused and received zero wakeup messages
      const pausedAfter = (await alice.get(url(spaceS, `/tasks/${pausedTask.id}`))).json().task as { status: string };
      expect(pausedAfter.status).toBe("paused");
      const pausedThread = (await alice.get(url(spaceS, `/messages/thread?taskId=${pausedTask.id}`))).json().messages as { body: string }[];
      expect(pausedThread.some((m) => m.body.includes("Paused task wakeup"))).toBe(false);
      expect((await alice.get(url(spaceS, `/schedules/${pausedSched.id}`))).json().schedule.lastRunStatus).toBe("skipped");
      expect((await alice.get(url(spaceS, `/schedules/${runSched.id}`))).json().schedule.status).toBe("completed");
      expect((await alice.get(url(spaceS, `/schedules/${blockedSched.id}`))).json().schedule.status).toBe("completed");
    } finally {
      await runner.stop();
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it("deletes a schedule and its runs for the owner, and refuses other users or read-only tokens", async () => {
    const created = (
      await alice.post(url(spaceS, "/schedules"), {
        title: "Delete me",
        kind: "once",
        runAt: new Date(Date.now() + 60_000).toISOString(),
        timeZone: "UTC",
        targetType: "self",
      })
    ).json().schedule as AgentScheduleInfo;
    app.agentSchedules.tick(new Date(Date.parse(created.runAt!) + 5_000));
    expect(app.db.select().from(agentScheduleRuns).where(eq(agentScheduleRuns.scheduleId, created.id)).all().length).toBeGreaterThan(0);

    const bobDenied = await bob.delete(url(spaceS, `/schedules/${created.id}`));
    expect(bobDenied.statusCode).toBe(403);

    const roToken = (await alice.post("/api/tokens", { name: "ReadOnlyDelete", workspaceIds: [spaceS], readOnly: true, expiresInDays: null })).json().token as string;
    const roDelete = await app.inject({
      method: "DELETE",
      url: url(spaceS, `/schedules/${created.id}`),
      headers: { authorization: `Bearer ${roToken}` },
    });
    expect(roDelete.statusCode).toBe(403);

    const deleted = await alice.delete(url(spaceS, `/schedules/${created.id}`));
    expect(deleted.statusCode).toBe(200);
    expect(deleted.json()).toEqual({ ok: true });
    expect((await alice.get(url(spaceS, `/schedules/${created.id}`))).statusCode).toBe(404);
    expect(app.db.select().from(agentSchedules).where(eq(agentSchedules.id, created.id)).all()).toHaveLength(0);
    expect(app.db.select().from(agentScheduleRuns).where(eq(agentScheduleRuns.scheduleId, created.id)).all()).toHaveLength(0);

    const again = (
      await alice.post(url(spaceS, "/schedules"), {
        title: "MCP delete",
        kind: "recurring",
        frequency: "daily",
        time: "09:00",
        timeZone: "UTC",
        targetType: "self",
      })
    ).json().schedule as AgentScheduleInfo;
    const agent = await makeAgent(alice, spaceS, "sched-del");
    const mcp = await connectMcp(agent.token, "?tools=schedules");
    try {
      const gone = await callTool(mcp, "schedule_delete", { schedule_id: again.id, space_id: spaceS });
      expect(gone.error, gone.text).toBe(false);
      expect((await alice.get(url(spaceS, `/schedules/${again.id}`))).statusCode).toBe(404);
    } finally {
      await mcp.close();
    }
  });
});
