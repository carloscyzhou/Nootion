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
  const api = async (method: "GET" | "POST" | "PATCH" | "DELETE", path: string, payload?: object) => {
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
        independentDelivery: "A separately testable fixture",
        splitBenefit: "Independently review the fixture",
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
    const b = (await alice.post(url("/tasks"), { projectId, title: "Task B", acceptanceCriteria: "- b", parentTaskId: a.id, splitApproved: true })).json().task as AgentTaskInfo;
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
        independentDelivery: "A separately testable fixture",
        splitBenefit: "Independently review the fixture",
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
        independentDelivery: "A separately testable fixture",
        splitBenefit: "Independently review the fixture",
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
        independentDelivery: "A separately testable fixture",
        splitBenefit: "Independently review the fixture",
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

  it("blocks cross-task relation deletion (404) when relation does not belong to path task", async () => {
    const a = (await alice.post(url("/tasks"), { projectId, title: "Alice A", acceptanceCriteria: "- a" })).json().task as AgentTaskInfo;
    const b = (await alice.post(url("/tasks"), { projectId, title: "Alice B", acceptanceCriteria: "- b" })).json().task as AgentTaskInfo;
    const rel = (await alice.post(url(`/tasks/${a.id}/relations`), { toTaskId: b.id, relationType: "dependency" })).json().relation as TaskRelationInfo;

    const bobTask = (await bob.post(url("/tasks"), { projectId, title: "Bob Task", acceptanceCriteria: "- bob" })).json().task as AgentTaskInfo;
    const delAttempt = await bob.delete(url(`/tasks/${bobTask.id}/relations/${rel.id}`));
    expect(delAttempt.statusCode).toBe(404);

    const stillThere = (await alice.get(url(`/tasks/${a.id}/relations`))).json().relations as TaskRelationInfo[];
    expect(stillThere.some((r) => r.id === rel.id)).toBe(true);
  });

  it("validates assigneeAgentId on reworkTask and syncs assigneeAgentIds", async () => {
    const worker1 = await makeAgent(alice, "alice-w1");
    const worker2 = await makeAgent(alice, "alice-w2");
    const bobWorker = await makeAgent(bob, "bob-w1");

    const task = (
      await alice.post(url("/tasks"), {
        projectId,
        title: "Rework validation",
        acceptanceCriteria: "- done",
        assigneeAgentId: worker1.id,
        skipReview: true,
      })
    ).json().task as AgentTaskInfo;

    await worker1.api("POST", url(`/tasks/${task.id}/claim`), {});
    await worker1.api("POST", url(`/tasks/${task.id}/submit`), { resultSummary: "Done", testResult: "1 passed" });

    // Assigning rework to another user's agent must be rejected.
    const crossUser = await alice.post(url(`/tasks/${task.id}/rework`), {
      reason: "Try cross-user agent",
      assigneeAgentId: bobWorker.id,
    });
    expect(crossUser.statusCode).toBe(403);

    // Assigning rework to Alice's own second agent succeeds and updates assigneeAgentIds.
    const ok = await alice.post(url(`/tasks/${task.id}/rework`), {
      reason: "Reassign to worker2",
      assigneeAgentId: worker2.id,
    });
    expect(ok.statusCode).toBe(200);
    const reworked = ok.json().task as AgentTaskInfo;
    expect(reworked.assigneeAgentId).toBe(worker2.id);
    expect(reworked.assigneeAgentIds).toEqual([worker2.id]);
  });

  it("allows agent token on stage-1 routes for task giver but rejects assignee modifying its own acceptance criteria", async () => {
    const giver = await makeAgent(alice, "alice-giver");
    const assignee = await makeAgent(alice, "alice-assignee");

    const created = await giver.api("POST", url("/tasks"), {
      independentDelivery: "A separately testable fixture",
      splitBenefit: "Independently review the fixture",
      projectId,
      title: "Agent-directed task",
      description: "Spec v1",
      acceptanceCriteria: "- AC v1",
      assigneeAgentId: assignee.id,
    });
    expect(created.status).toBe(200);
    const taskId = created.task!.id;

    const other = await giver.api("POST", url("/tasks"), {
      independentDelivery: "A separately testable fixture",
      splitBenefit: "Independently review the fixture",
      projectId,
      title: "Related task",
      acceptanceCriteria: "- other",
    });
    expect(other.status).toBe(200);
    const otherId = other.task!.id;

    await assignee.api("POST", url(`/tasks/${taskId}/claim`), {});

    // Giver succeeds on steer, relations (POST/GET/DELETE), and continue via real Agent token.
    const giverSteer = await giver.api("POST", url(`/tasks/${taskId}/steer`), {
      appendAcceptanceCriteria: "- AC v2",
      reason: "Giver updated AC",
    });
    expect(giverSteer.status).toBe(200);
    expect(giverSteer.task?.acceptanceCriteria).toContain("AC v2");

    const giverRel = await giver.api("POST", url(`/tasks/${taskId}/relations`), { toTaskId: otherId, relationType: "dependency" });
    expect(giverRel.status).toBe(200);
    const relId = (giverRel.relation as TaskRelationInfo).id;

    const giverListRel = await giver.api("GET", url(`/tasks/${taskId}/relations`));
    expect(giverListRel.status).toBe(200);
    expect((giverListRel.relations as TaskRelationInfo[]).some((r) => r.id === relId)).toBe(true);

    const giverCont = await giver.api("POST", url(`/tasks/${taskId}/continue`), {
      independentDelivery: "A separately testable fixture",
      splitBenefit: "Independently review the fixture",
      title: "Follow-up by giver",
      acceptanceCriteria: "- follow-up",
    });
    expect(giverCont.status).toBe(200);

    // Assignee trying to steer its own acceptance criteria or mutate relations is rejected with 403 not_yours.
    const assigneeSteer = await assignee.api("POST", url(`/tasks/${taskId}/steer`), {
      acceptanceCriteria: "- weakened AC",
    });
    expect(assigneeSteer.status).toBe(403);
    expect(assigneeSteer.error).toBe("not_yours");

    const assigneeAddRel = await assignee.api("POST", url(`/tasks/${taskId}/relations`), { toTaskId: otherId, relationType: "reference" });
    expect(assigneeAddRel.status).toBe(403);
    expect(assigneeAddRel.error).toBe("not_yours");

    const assigneeDelRel = await assignee.api("DELETE", url(`/tasks/${taskId}/relations/${relId}`));
    expect(assigneeDelRel.status).toBe(403);
    expect(assigneeDelRel.error).toBe("not_yours");

    const giverDelRel = await giver.api("DELETE", url(`/tasks/${taskId}/relations/${relId}`));
    expect(giverDelRel.status).toBe(200);
  });

  it("records revision history on PATCH updateTask when title, description, acceptanceCriteria, or priority changes", async () => {
    const task = (
      await alice.post(url("/tasks"), {
        projectId,
        title: "Original title",
        description: "Original desc",
        acceptanceCriteria: "- Original AC",
        priority: "medium",
      })
    ).json().task as AgentTaskInfo;

    const patched = (
      await alice.patch(url(`/tasks/${task.id}`), {
        description: "Updated desc",
        acceptanceCriteria: "- Updated AC",
        priority: "high",
      })
    ).json().task as AgentTaskInfo;

    expect(patched.revisions?.length).toBe(1);
    expect(patched.revisions?.[0]?.before).toEqual({
      description: "Original desc",
      acceptanceCriteria: "- Original AC",
      priority: "medium",
    });
    expect(patched.revisions?.[0]?.after).toEqual({
      description: "Updated desc",
      acceptanceCriteria: "- Updated AC",
      priority: "high",
    });
  });

  it("records reviewDecision/reviewComment and starts a new round on request_changes without overwriting prior testResult", async () => {
    const worker = await makeAgent(alice, "alice-round-worker");
    const reviewer = await makeAgent(alice, "alice-round-reviewer");

    const task = (
      await alice.post(url("/tasks"), {
        projectId,
        title: "Multi-round review",
        acceptanceCriteria: "- passes all rounds",
        assigneeAgentId: worker.id,
        reviewerAgentId: reviewer.id,
      })
    ).json().task as AgentTaskInfo;

    await worker.api("POST", url(`/tasks/${task.id}/claim`), {});
    const sub1 = await worker.api("POST", url(`/tasks/${task.id}/submit`), {
      resultSummary: "Attempt 1",
      testResult: "round 1: 3 passed",
    });
    expect(sub1.status).toBe(200);

    const reqChanges = await reviewer.api("POST", url(`/tasks/${task.id}/review`), {
      verdict: "request_changes",
      comment: "Please handle edge case",
    });
    expect(reqChanges.status).toBe(200);
    expect(reqChanges.task?.currentRound).toBe(2);
    expect(reqChanges.task?.rounds?.length).toBe(2);
    expect(reqChanges.task?.rounds?.[0]?.testResult).toBe("round 1: 3 passed");
    expect(reqChanges.task?.rounds?.[0]?.reviewDecision).toBe("request_changes");
    expect(reqChanges.task?.rounds?.[0]?.reviewComment).toBe("Please handle edge case");

    const sub2 = await worker.api("POST", url(`/tasks/${task.id}/submit`), {
      resultSummary: "Attempt 2",
      testResult: "round 2: 5 passed",
    });
    expect(sub2.status).toBe(200);
    expect(sub2.task?.rounds?.[0]?.testResult).toBe("round 1: 3 passed");
    expect(sub2.task?.rounds?.[1]?.testResult).toBe("round 2: 5 passed");

    const approved = await reviewer.api("POST", url(`/tasks/${task.id}/review`), {
      verdict: "approve",
      comment: "LGTM",
    });
    expect(approved.status).toBe(200);
    expect(approved.task?.status).toBe("done");
    expect(approved.task?.rounds?.[0]?.reviewDecision).toBe("request_changes");
    expect(approved.task?.rounds?.[1]?.reviewDecision).toBe("approve");
    expect(approved.task?.rounds?.[1]?.reviewComment).toBe("LGTM");
  });

  it("backfills round 1 for legacy tasks with empty rounds on request_changes and rework", async () => {
    const worker = await makeAgent(alice, "alice-legacy-round-worker");
    const reviewer = await makeAgent(alice, "alice-legacy-round-reviewer");

    // Case 1: Legacy in_review task with rounds = [] -> request_changes preserves round 1
    const t1 = (
      await alice.post(url("/tasks"), {
        projectId,
        title: "Legacy in_review task",
        acceptanceCriteria: "- legacy ok",
        assigneeAgentId: worker.id,
        reviewerAgentId: reviewer.id,
      })
    ).json().task as AgentTaskInfo;
    await worker.api("POST", url(`/tasks/${t1.id}/claim`), {});
    await worker.api("POST", url(`/tasks/${t1.id}/submit`), {
      resultSummary: "Legacy round 1 summary",
      testResult: "legacy r1: 4 passed",
    });
    // Simulate pre-migration legacy row with empty rounds
    app.db.$client.prepare("UPDATE agent_tasks SET rounds = '[]' WHERE id = ?").run(t1.id);

    const reqChanges = await reviewer.api("POST", url(`/tasks/${t1.id}/review`), {
      verdict: "request_changes",
      comment: "Need legacy fix",
    });
    expect(reqChanges.status).toBe(200);
    expect(reqChanges.task?.rounds?.length).toBe(2);
    expect(reqChanges.task?.rounds?.[0]?.round).toBe(1);
    expect(reqChanges.task?.rounds?.[0]?.testResult).toBe("legacy r1: 4 passed");
    expect(reqChanges.task?.rounds?.[0]?.resultSummary).toBe("Legacy round 1 summary");
    expect(reqChanges.task?.rounds?.[0]?.reviewDecision).toBe("request_changes");
    expect(reqChanges.task?.rounds?.[0]?.reviewComment).toBe("Need legacy fix");

    // Case 2: Legacy done task with rounds = [] -> rework preserves round 1
    const t2 = (
      await alice.post(url("/tasks"), {
        projectId,
        title: "Legacy done task",
        acceptanceCriteria: "- legacy done ok",
        assigneeAgentId: worker.id,
        reviewerAgentId: reviewer.id,
      })
    ).json().task as AgentTaskInfo;
    await worker.api("POST", url(`/tasks/${t2.id}/claim`), {});
    await worker.api("POST", url(`/tasks/${t2.id}/submit`), {
      resultSummary: "Legacy done summary",
      testResult: "legacy done: 8 passed",
    });
    await reviewer.api("POST", url(`/tasks/${t2.id}/review`), { verdict: "approve", comment: "OK" });
    app.db.$client.prepare("UPDATE agent_tasks SET rounds = '[]' WHERE id = ?").run(t2.id);

    const reworked = await alice.post(url(`/tasks/${t2.id}/rework`), {
      reason: "Found original defect",
      continuationMode: "auto",
    });
    expect(reworked.statusCode).toBe(200);
    const rwTask = reworked.json().task as AgentTaskInfo;
    expect(rwTask.rounds?.length).toBe(2);
    expect(rwTask.rounds?.[0]?.round).toBe(1);
    expect(rwTask.rounds?.[0]?.testResult).toBe("legacy done: 8 passed");
    expect(rwTask.rounds?.[0]?.resultSummary).toBe("Legacy done summary");
    expect(rwTask.rounds?.[1]?.round).toBe(2);
  });

  it("blocks cross-user agent from reading task relations", async () => {
    const bobAgent = await makeAgent(bob, "bob-rel-reader");
    const tA = (await alice.post(url("/tasks"), { projectId, title: "Alice private rel A", acceptanceCriteria: "- a" })).json().task as AgentTaskInfo;
    const tB = (await alice.post(url("/tasks"), { projectId, title: "Alice private rel B", acceptanceCriteria: "- b", dependsOn: [tA.id] })).json().task as AgentTaskInfo;

    const denied = await bobAgent.api("GET", url(`/tasks/${tB.id}/relations`));
    expect(denied.status).toBe(403);
  });

  it("syncs dependency relations on PATCH dependsOn and rejects cycles", async () => {
    const t1 = (await alice.post(url("/tasks"), { projectId, title: "Dep sync 1", acceptanceCriteria: "- 1" })).json().task as AgentTaskInfo;
    const t2 = (await alice.post(url("/tasks"), { projectId, title: "Dep sync 2", acceptanceCriteria: "- 2" })).json().task as AgentTaskInfo;

    const patchAdd = await alice.patch(url(`/tasks/${t2.id}`), { dependsOn: [t1.id] });
    expect(patchAdd.statusCode).toBe(200);
    const relsAfterAdd = (await alice.get(url(`/tasks/${t2.id}/relations`))).json().relations as Array<{ fromTaskId: string; toTaskId: string; relationType: string }>;
    expect(relsAfterAdd.some((r) => r.fromTaskId === t2.id && r.toTaskId === t1.id && r.relationType === "dependency")).toBe(true);

    // Cycle check: t1 depending on t2 must be rejected with 409
    const cycleRes = await alice.patch(url(`/tasks/${t1.id}`), { dependsOn: [t2.id] });
    expect(cycleRes.statusCode).toBe(409);

    // Removing dependsOn deletes the dependency relation
    const patchRemove = await alice.patch(url(`/tasks/${t2.id}`), { dependsOn: [] });
    expect(patchRemove.statusCode).toBe(200);
    const relsAfterRemove = (await alice.get(url(`/tasks/${t2.id}/relations`))).json().relations as Array<{ fromTaskId: string; toTaskId: string; relationType: string }>;
    expect(relsAfterRemove.some((r) => r.relationType === "dependency")).toBe(false);
  });

  it("records per-round tokensUsed accurately and does not carry over round 1 testResult when round 2 omits it", async () => {
    const worker = await makeAgent(alice, "alice-round-metrics-worker");
    const reviewer = await makeAgent(alice, "alice-round-metrics-reviewer");

    const task = (
      await alice.post(url("/tasks"), {
        projectId,
        title: "Round metrics task",
        acceptanceCriteria: "- metrics ok",
        assigneeAgentId: worker.id,
        reviewerAgentId: reviewer.id,
      })
    ).json().task as AgentTaskInfo;

    await worker.api("POST", url(`/tasks/${task.id}/claim`), {});
    const sub1 = await worker.api("POST", url(`/tasks/${task.id}/submit`), {
      resultSummary: "Round 1",
      testResult: "r1 passed",
      tokensDelta: 1200,
    });
    expect(sub1.status).toBe(200);
    expect(sub1.task?.rounds?.[0]?.tokensUsed).toBe(1200);
    expect(sub1.task?.rounds?.[0]?.testResult).toBe("r1 passed");

    await reviewer.api("POST", url(`/tasks/${task.id}/review`), {
      verdict: "request_changes",
      comment: "Fix minor issue",
    });

    const sub2 = await worker.api("POST", url(`/tasks/${task.id}/submit`), {
      resultSummary: "Round 2 without testResult",
      tokensDelta: 500,
    });
    expect(sub2.status).toBe(200);
    expect(sub2.task?.rounds?.[0]?.tokensUsed).toBe(1200);
    expect(sub2.task?.rounds?.[1]?.tokensUsed).toBe(500);
    expect(sub2.task?.rounds?.[1]?.testResult).toBeNull();
    expect(sub2.task?.testResult).toBeNull();
  });

  it("opens a new round when reopening a done or in_review task via PATCH without overwriting prior rounds", async () => {
    const worker = await makeAgent(alice, "alice-patch-reopen-worker");
    const reviewer = await makeAgent(alice, "alice-patch-reopen-reviewer");
    const task = (
      await alice.post(url("/tasks"), {
        projectId,
        title: "PATCH reopen round preservation",
        acceptanceCriteria: "- ok",
        assigneeAgentId: worker.id,
        reviewerAgentId: reviewer.id,
      })
    ).json().task as AgentTaskInfo;

    await worker.api("POST", url(`/tasks/${task.id}/claim`), {});
    await worker.api("POST", url(`/tasks/${task.id}/submit`), { resultSummary: "r1 summary", testResult: "r1 ok" });
    await reviewer.api("POST", url(`/tasks/${task.id}/review`), { verdict: "approve", comment: "LGTM1" });

    // Reopen done task via PATCH status=todo
    const reopenRes = await alice.patch(url(`/tasks/${task.id}`), { status: "todo" });
    expect(reopenRes.statusCode).toBe(200);
    const reopened = reopenRes.json().task as AgentTaskInfo;
    expect(reopened.currentRound).toBe(2);
    expect(reopened.rounds).toHaveLength(2);
    expect(reopened.rounds?.[0]).toMatchObject({ round: 1, testResult: "r1 ok", resultSummary: "r1 summary", reviewDecision: "approve", reviewComment: "LGTM1" });
    expect(reopened.rounds?.[1]).toMatchObject({ round: 2, reviewDecision: null, reviewComment: null, finishedAt: null });

    await worker.api("POST", url(`/tasks/${task.id}/claim`), {});
    const sub2 = await worker.api("POST", url(`/tasks/${task.id}/submit`), { resultSummary: "r2 summary", testResult: "r2 ok" });
    expect(sub2.status).toBe(200);
    expect(sub2.task?.rounds?.[0]).toMatchObject({ round: 1, testResult: "r1 ok", reviewDecision: "approve", reviewComment: "LGTM1" });
    expect(sub2.task?.rounds?.[1]).toMatchObject({ round: 2, testResult: "r2 ok", resultSummary: "r2 summary", reviewDecision: null, finishedAt: null });

    // Reopening in_review task via PATCH status=todo also preserves round 2 and opens round 3
    const reopenInReview = await alice.patch(url(`/tasks/${task.id}`), { status: "todo" });
    expect(reopenInReview.statusCode).toBe(200);
    expect(reopenInReview.json().task.currentRound).toBe(3);
    expect(reopenInReview.json().task.rounds).toHaveLength(3);
    expect(reopenInReview.json().task.rounds[1]).toMatchObject({ round: 2, testResult: "r2 ok" });
  });

  it("syncs dependsOn when adding and removing dependency relations via /relations", async () => {
    const worker = await makeAgent(alice, "alice-rel-dep-worker");
    const upstream = (await alice.post(url("/tasks"), { projectId, title: "Upstream task", acceptanceCriteria: "- up" })).json().task as AgentTaskInfo;
    const downstream = (
      await alice.post(url("/tasks"), {
        projectId,
        title: "Downstream task",
        acceptanceCriteria: "- down",
        assigneeAgentId: worker.id,
      })
    ).json().task as AgentTaskInfo;

    // Add dependency via POST /relations
    const addRes = await alice.post(url(`/tasks/${downstream.id}/relations`), {
      toTaskId: upstream.id,
      relationType: "dependency",
    });
    expect(addRes.statusCode).toBe(200);
    const relId = addRes.json().relation.id as string;

    const afterAdd = (await alice.get(url(`/tasks/${downstream.id}`))).json().task as AgentTaskInfo;
    expect(afterAdd.dependsOn).toContain(upstream.id);

    // Claiming downstream while upstream is incomplete must be blocked
    const blockedClaim = await worker.api("POST", url(`/tasks/${downstream.id}/claim`), {});
    expect(blockedClaim.status).toBe(409);

    // Delete dependency via DELETE /relations/:relationId
    const delRes = await alice.delete(url(`/tasks/${downstream.id}/relations/${relId}`));
    expect(delRes.statusCode).toBe(200);

    const afterDel = (await alice.get(url(`/tasks/${downstream.id}`))).json().task as AgentTaskInfo;
    expect(afterDel.dependsOn).toEqual([]);

    // Claiming downstream now succeeds
    const okClaim = await worker.api("POST", url(`/tasks/${downstream.id}/claim`), {});
    expect(okClaim.status).toBe(200);
  });

  it("keeps a task's dependency when the owner of the task it waits for removes the relation", async () => {
    const theirs = (await bob.post(url("/tasks"), { projectId, title: "Bob upstream", acceptanceCriteria: "- up" })).json().task as AgentTaskInfo;
    const mine = (await alice.post(url("/tasks"), { projectId, title: "Alice downstream", acceptanceCriteria: "- down" })).json().task as AgentTaskInfo;
    const relation = (await alice.post(url(`/tasks/${mine.id}/relations`), { toTaskId: theirs.id, relationType: "dependency" })).json().relation as TaskRelationInfo;

    expect((await bob.delete(url(`/tasks/${theirs.id}/relations/${relation.id}`))).statusCode).toBe(403);
    expect((await alice.get(url(`/tasks/${mine.id}`))).json().task.dependsOn).toEqual([theirs.id]);
    expect((await alice.delete(url(`/tasks/${mine.id}/relations/${relation.id}`))).statusCode).toBe(200);
  });

  it("backfills legacy depends_on into agent_task_relations in migration 0111 and skips missing targets", async () => {
    const tA = (await alice.post(url("/tasks"), { projectId, title: "Legacy dep A", acceptanceCriteria: "- a" })).json().task as AgentTaskInfo;
    const tB = (await alice.post(url("/tasks"), { projectId, title: "Legacy dep B", acceptanceCriteria: "- b" })).json().task as AgentTaskInfo;

    // Simulate pre-0111 state: B has depends_on=[A, non-existent], relation table is empty
    const sqlite = app.db.$client;
    sqlite.prepare("UPDATE agent_tasks SET depends_on = ? WHERE id = ?").run(JSON.stringify([tA.id, "missing-task-id"]), tB.id);
    sqlite.prepare("DELETE FROM agent_task_relations WHERE from_task_id = ?").run(tB.id);

    // Run the 0111 dependency backfill SQL
    sqlite.exec(`
      INSERT OR IGNORE INTO agent_task_relations (id, space_id, from_task_id, to_task_id, relation_type, created_at)
      SELECT 'dep:' || t.id || ':' || d.value, t.space_id, t.id, d.value, 'dependency', t.created_at
      FROM agent_tasks t, json_each(t.depends_on) d
      WHERE json_valid(t.depends_on) AND json_type(t.depends_on) = 'array'
        AND d.type = 'text' AND d.value != '' AND d.value != t.id
        AND EXISTS (SELECT 1 FROM agent_tasks target WHERE target.id = d.value AND target.space_id = t.space_id);
    `);

    const rels = (await alice.get(url(`/tasks/${tB.id}/relations`))).json().relations as Array<{ fromTaskId: string; toTaskId: string; relationType: string }>;
    expect(rels).toEqual([expect.objectContaining({ fromTaskId: tB.id, toTaskId: tA.id, relationType: "dependency" })]);

    // Cycle check now blocks A depending on B
    const cycleRes = await alice.patch(url(`/tasks/${tA.id}`), { dependsOn: [tB.id] });
    expect(cycleRes.statusCode).toBe(409);
  });
});
