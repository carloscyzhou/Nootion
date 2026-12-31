import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentInfo, AgentTaskInfo, TaskRelationInfo } from "@nootion/shared";
import { agentTasks } from "../src/db/schema.js";
import { inviteUser, makeApp, setupAdmin, type Client } from "./helpers.js";

let app: FastifyInstance;
let alice: Client;
let bob: Client;
let bobId: string;
let space: string;
let projectId: string;

beforeEach(async () => {
  app = await makeApp();
  alice = await setupAdmin(app);
  bob = await inviteUser(app, alice, { email: "bob@example.com", name: "Bob", password: "password1234" });
  bobId = (await bob.get("/api/auth/me")).json().user.id;
  space = (await alice.post("/api/workspaces", { name: "Shared Space" })).json().workspace.id;
  // Add Bob as an editor member of the shared space.
  const inv = await alice.put(`/api/workspaces/${space}/members`, { userId: bobId, role: "editor" });
  expect(inv.statusCode).toBeLessThan(300);
  projectId = (await alice.post(`/api/spaces/${space}/agents/projects`, { name: "Proj" })).json().project.id;
});

afterEach(async () => {
  await app.close();
});

const url = (rest: string) => `/api/spaces/${space}/agents${rest}`;

async function makeAgent(client: Client, name: string) {
  const { token, agent } = (await client.post(url("/tokens"), { name, kind: "claude-code" })).json() as {
    token: string;
    agent: AgentInfo;
  };
  const api = async (method: "GET" | "POST", path: string, payload?: object) => {
    const res = await app.inject({ method, url: path, headers: { authorization: `Bearer ${token}` }, ...(payload ? { payload } : {}) });
    return { status: res.statusCode, ...(res.json() as Record<string, unknown>) } as { status: number; error?: string; task?: AgentTaskInfo; [k: string]: any };
  };
  await api("POST", "/api/agents/heartbeat", { status: "idle" });
  return { id: agent.id, token, api };
}

describe("Stage 1: task decoupling, steering, rework/continue, relations & shared read-only", () => {
  it("supports in-progress steering with revision history", async () => {
    const created = (
      await alice.post(url("/tasks"), {
        projectId,
        title: "Build search",
        description: "Initial spec",
        acceptanceCriteria: "- Basic search works",
        inheritSessionId: "cli-sess-alice-1",
      })
    ).json().task as AgentTaskInfo;

    expect(created.continuationMode).toBe("auto");
    expect(created.cliSessionId).toBe("cli-sess-alice-1");
    expect(created.initiatorUserId).toBeTruthy();

    const steered = (
      await alice.post(url(`/tasks/${created.id}/steer`), {
        appendDescription: "Also support fuzzy matching",
        appendAcceptanceCriteria: "- Fuzzy search works",
        reason: "User refined scope mid-flight",
      })
    ).json().task as AgentTaskInfo;

    expect(steered.description).toContain("Initial spec");
    expect(steered.description).toContain("Also support fuzzy matching");
    expect(steered.acceptanceCriteria).toContain("Fuzzy search works");
    expect(steered.revisions?.length).toBe(1);
    expect(steered.revisions?.[0]?.reason).toBe("User refined scope mid-flight");
    expect(steered.revisions?.[0]?.before.description).toBe("Initial spec");
  });

  it("distinguishes completed task rework (preserving rounds) from new continuation task", async () => {
    const worker = await makeAgent(alice, "alice-worker");
    const task = (
      await alice.post(url("/tasks"), {
        projectId,
        title: "Export CSV",
        acceptanceCriteria: "- Exports valid UTF-8 CSV",
        assigneeAgentId: worker.id,
        skipReview: true,
        inheritSessionId: "cli-sess-csv",
      })
    ).json().task as AgentTaskInfo;

    await worker.api("POST", url(`/tasks/${task.id}/claim`), {});
    const submitted = await worker.api("POST", url(`/tasks/${task.id}/submit`), {
      resultSummary: "Implemented CSV export",
      testResult: "5 passed",
      branch: "feat/csv",
    });
    expect(submitted.status).toBe(200);
    expect(submitted.task?.status).toBe("done");
    expect(submitted.task?.completionSummary?.summary).toBe("Implemented CSV export");
    expect(submitted.task?.rounds?.length).toBe(1);
    expect(submitted.task?.rounds?.[0]?.testResult).toBe("5 passed");

    // Rework for original-requirement defect: preserves round 1 and starts round 2.
    const reworked = (
      await alice.post(url(`/tasks/${task.id}/rework`), {
        reason: "Missing BOM for Excel UTF-8",
        continuationMode: "reuse_session",
      })
    ).json().task as AgentTaskInfo;
    expect(reworked.status).toBe("todo");
    expect(reworked.reworkCount).toBe(1);
    expect(reworked.currentRound).toBe(2);
    expect(reworked.rounds?.length).toBe(2);
    expect(reworked.rounds?.[0]?.testResult).toBe("5 passed");
    expect(reworked.rounds?.[1]?.kind).toBe("rework");

    // Continue as independent new task for new requirement.
    const cont = (
      await alice.post(url(`/tasks/${task.id}/continue`), {
        title: "Export XLSX",
        description: "Add Excel format support",
        acceptanceCriteria: "- Exports valid XLSX",
        continuationMode: "auto",
        relationType: "continuation",
      })
    ).json().task as AgentTaskInfo;
    expect(cont.id).not.toBe(task.id);
    expect(cont.cliSessionId).toBe("cli-sess-csv");
    const rels = (await alice.get(url(`/tasks/${cont.id}/relations`))).json().relations as TaskRelationInfo[];
    expect(rels.some((r) => r.fromTaskId === task.id && r.toTaskId === cont.id && r.relationType === "continuation")).toBe(true);
  });

  it("manages 4 relation types independently and prevents cycles and self-relations", async () => {
    const a = (await alice.post(url("/tasks"), { projectId, title: "Task A", acceptanceCriteria: "- a" })).json().task as AgentTaskInfo;
    const b = (await alice.post(url("/tasks"), { projectId, title: "Task B", acceptanceCriteria: "- b", parentTaskId: a.id })).json().task as AgentTaskInfo;
    const c = (await alice.post(url("/tasks"), { projectId, title: "Task C", acceptanceCriteria: "- c" })).json().task as AgentTaskInfo;

    // Self-relation rejected
    const selfRes = await alice.post(url(`/tasks/${a.id}/relations`), { toTaskId: a.id, relationType: "reference" });
    expect(selfRes.statusCode).toBe(400);
    expect(selfRes.json().error).toBe("self_relation");

    // B -> C dependency ok
    const bc = await alice.post(url(`/tasks/${b.id}/relations`), { toTaskId: c.id, relationType: "dependency" });
    expect(bc.statusCode).toBe(200);

    // C -> A continuation would create cycle A -> B -> C -> A: rejected!
    const cycleRes = await alice.post(url(`/tasks/${c.id}/relations`), { toTaskId: a.id, relationType: "continuation" });
    expect(cycleRes.statusCode).toBe(400);
    expect(cycleRes.json().error).toBe("cyclic_relation");

    // Reference relation C -> A is non-DAG and allowed
    const refRes = await alice.post(url(`/tasks/${c.id}/relations`), { toTaskId: a.id, relationType: "reference" });
    expect(refRes.statusCode).toBe(200);

    const aRels = (await alice.get(url(`/tasks/${a.id}/relations`))).json().relations as TaskRelationInfo[];
    expect(aRels.some((r) => r.relationType === "parent_child" && r.toTaskId === b.id)).toBe(true);
    expect(aRels.some((r) => r.relationType === "reference" && r.fromTaskId === c.id)).toBe(true);
  });

  it("enforces shared space member read-only permissions, cross-user isolation, and revocation", async () => {
    const task = (
      await alice.post(url("/tasks"), {
        projectId,
        title: "Alice Private Session Task",
        description: "Build feature X",
        acceptanceCriteria: "- Works",
        inheritSessionId: "alice-secret-cli-session",
      })
    ).json().task as AgentTaskInfo;

    // Bob can read Alice's task, marked readOnly, with private session stripped.
    const bobView = (await bob.get(url(`/tasks/${task.id}`))).json().task as AgentTaskInfo;
    expect(bobView.id).toBe(task.id);
    expect(bobView.readOnly).toBe(true);
    expect(bobView.cliSessionId).toBeNull();
    expect(bobView.sourceChatId).toBeNull();

    // Bob CANNOT update, steer, rework, or send messages on Alice's task.
    expect((await bob.patch(url(`/tasks/${task.id}`), { title: "Hijacked" })).statusCode).toBe(403);
    expect((await bob.post(url(`/tasks/${task.id}/steer`), { appendDescription: "Hijack" })).statusCode).toBe(403);
    expect((await bob.post(url(`/tasks/${task.id}/rework`), { reason: "Hijack" })).statusCode).toBe(403);
    expect((await bob.post(url("/messages"), { taskId: task.id, body: "Intruding" })).statusCode).toBe(403);

    // Bob CAN create his own independent task referencing Alice's task, WITHOUT inheriting Alice's CLI session.
    const bobTask = (
      await bob.post(url(`/tasks/${task.id}/continue`), {
        title: "Bob Follow-up",
        description: "Build on top of feature X",
        acceptanceCriteria: "- Works for Bob",
        continuationMode: "reuse_session",
        relationType: "continuation",
      })
    ).json().task as AgentTaskInfo;
    expect(bobTask.ownerUserId).toBe(bobId);
    expect(bobTask.cliSessionId).toBeNull();
    expect(bobTask.continuationMode).toBe("new_session_summary");
    const bobRels = (await bob.get(url(`/tasks/${bobTask.id}/relations`))).json().relations as TaskRelationInfo[];
    expect(bobRels.some((r) => r.fromTaskId === bobTask.id && r.toTaskId === task.id && r.relationType === "reference")).toBe(true);

    // Revocation: remove Bob from the space -> Bob can no longer view or reference Alice's task.
    const delRes = await alice.delete(`/api/workspaces/${space}/members/${bobId}`);
    expect(delRes.statusCode).toBeLessThan(300);
    const afterRevoke = await bob.get(url(`/tasks/${task.id}`));
    expect([403, 404]).toContain(afterRevoke.statusCode);
  });

  it("persists CLI session and account binding on progress/submit and inherits across continued tasks", async () => {
    const worker = await makeAgent(alice, "alice-session-worker");
    const taskA = (
      await alice.post(url("/tasks"), {
        projectId,
        title: "Task A",
        acceptanceCriteria: "- Done",
        assigneeAgentId: worker.id,
        skipReview: true,
      })
    ).json().task as AgentTaskInfo;
    expect(taskA.cliSessionId).toBeNull();
    expect(taskA.cliSessionAccount).toBeNull();

    await worker.api("POST", url(`/tasks/${taskA.id}/claim`), {});
    const prog = await worker.api("POST", url(`/tasks/${taskA.id}/progress`), {
      progressNote: "Started CLI session",
      cliSessionId: "sess-real-1",
      cliSessionAccount: "acct-fp-alice-1",
    });
    expect(prog.status).toBe(200);
    expect(prog.task?.cliSessionId).toBe("sess-real-1");
    expect(prog.task?.cliSessionAccount).toBe("acct-fp-alice-1");

    const sub = await worker.api("POST", url(`/tasks/${taskA.id}/submit`), {
      resultSummary: "Completed A",
      cliSessionId: "sess-real-1",
      cliSessionAccount: "acct-fp-alice-1",
    });
    expect(sub.status).toBe(200);
    expect(sub.task?.cliSessionId).toBe("sess-real-1");
    expect(sub.task?.cliSessionAccount).toBe("acct-fp-alice-1");
    expect(sub.task?.rounds?.[0]?.cliSessionId).toBe("sess-real-1");

    // Same user continuing Task A inherits both cliSessionId and cliSessionAccount.
    const taskB = (
      await alice.post(url(`/tasks/${taskA.id}/continue`), {
        title: "Task B",
        description: "Follow up on A",
        acceptanceCriteria: "- B done",
        continuationMode: "auto",
        relationType: "continuation",
      })
    ).json().task as AgentTaskInfo;
    expect(taskB.cliSessionId).toBe("sess-real-1");
    expect(taskB.cliSessionAccount).toBe("acct-fp-alice-1");

    // Other member (Bob) sees neither cliSessionId nor cliSessionAccount.
    const bobView = (await bob.get(url(`/tasks/${taskA.id}`))).json().task as AgentTaskInfo;
    expect(bobView.cliSessionId).toBeNull();
    expect(bobView.cliSessionAccount).toBeNull();
  });

  it("never inherits private CLI session from legacy tasks with unknown ownership", async () => {
    const legacy = (
      await alice.post(url("/tasks"), {
        projectId,
        title: "Legacy Unknown Owner Task",
        acceptanceCriteria: "- Legacy",
        inheritSessionId: "legacy-private-sess",
        inheritSessionAccount: "legacy-acct-fp",
      })
    ).json().task as AgentTaskInfo;

    // Simulate historical row with empty/unknown ownerUserId.
    app.db.update(agentTasks).set({ ownerUserId: "" }).where(eq(agentTasks.id, legacy.id)).run();

    const cont = (
      await alice.post(url(`/tasks/${legacy.id}/continue`), {
        title: "Follow-up on Legacy",
        description: "Build on legacy task",
        acceptanceCriteria: "- Works",
        continuationMode: "reuse_session",
        relationType: "continuation",
      })
    ).json().task as AgentTaskInfo;

    expect(cont.cliSessionId).toBeNull();
    expect(cont.cliSessionAccount).toBeNull();
    expect(cont.continuationMode).toBe("new_session_summary");
    const rels = (await alice.get(url(`/tasks/${cont.id}/relations`))).json().relations as TaskRelationInfo[];
    expect(rels.some((r) => r.fromTaskId === cont.id && r.toTaskId === legacy.id && r.relationType === "reference")).toBe(true);
  });
});
