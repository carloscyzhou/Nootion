import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { AgentRunner, connectComputer, repositoryFinder, savedConnections } from "@nootion/agent-runner";
import {
  AGENT_LIMITS,
  repositoryKey,
  type AgentInfo,
  type AgentMessageInfo,
  type AgentProject,
  type AgentTaskInfo,
  type NewAgentPairing,
} from "@nootion/shared";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";

let app: FastifyInstance;
let admin: Client;
let home: string;
let personal: string;
let team: string;
let third: string;
let base: string;

beforeEach(async () => {
  app = await makeApp();
  admin = await setupAdmin(app);
  personal = await admin.personalWorkspace();
  team = await newSpace("Team");
  third = await newSpace("Third");
  base = await app.listen({ port: 0, host: "127.0.0.1" });
  app.config.appUrl = base;
  home = fs.mkdtempSync(path.join(os.tmpdir(), "nootion-home-"));
});
afterEach(async () => {
  app.server.closeAllConnections();
  await app.close();
  fs.rmSync(home, { recursive: true, force: true });
});

const newSpace = async (name: string) => (await admin.post("/api/workspaces", { name })).json().workspace.id as string;
const roster = async (space: string, who = admin) => (await who.get(`/api/spaces/${space}/agents`)).json().agents as AgentInfo[];
const newTask = async (space: string, body: Record<string, unknown> = {}) =>
  (await admin.post(`/api/spaces/${space}/agents/tasks`, { title: "T", acceptanceCriteria: "- ok", skipReview: false, ...body })).json().task as AgentTaskInfo;

async function mcp(token: string, name = "test") {
  const client = new McpClient({ name, version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  return {
    client,
    call: async (tool: string, args = {}) => {
      const res = (await client.callTool({ name: tool, arguments: args })) as { isError?: boolean; content: { text: string }[] };
      const text = res.content[0]!.text;
      return { error: res.isError ?? false, text, json: () => JSON.parse(text) };
    },
  };
}

/** Connects tools of a computer to spaces, as the command shown in Nootion does. */
async function connect(body: { spaceIds?: string[]; newSpaces?: boolean }, clis: Parameters<typeof connectComputer>[0]["clis"] = ["codex"], from = personal) {
  const pairing = (await admin.post(`/api/spaces/${from}/agents/pairings`, body)).json().pairing as NewAgentPairing;
  const code = /connect\/([A-Z2-9]+)/.exec(pairing.command)![1]!;
  return connectComputer({ baseUrl: base, code, home, machine: "carlos-macbook.t.s.com", clis, run: () => {}, log: () => {} });
}

describe("one agent in several spaces", () => {
  it("reaches the spaces it was let in with one token, and no other", async () => {
    const [codex] = await connect({ spaceIds: [personal, team] });
    expect(codex!.name).toBe("codex-carlos-macbook");
    expect(codex!.spaces.map((s) => s.id).sort()).toEqual([personal, team].sort());
    const [a, b] = [(await roster(personal))[0]!, (await roster(team))[0]!];
    expect(a.identityId).toBe(b.identityId);
    expect(a.id).not.toBe(b.id);
    expect(await roster(third)).toEqual([]);

    const agent = await mcp(codex!.token);
    const mine = await newTask(personal, { title: "Mine" });
    const shared = await newTask(team, { title: "Shared" });
    const hidden = await newTask(third, { title: "Hidden" });
    // Lists cover every space; a task says which one it is in.
    expect(
      (await agent.call("task_list"))
        .json()
        .tasks.map((t: AgentTaskInfo) => t.title)
        .sort(),
    ).toEqual(["Mine", "Shared"]);
    expect((await agent.call("task_claim", { task_id: shared.id })).json().task).toMatchObject({ spaceId: team, assigneeAgentId: b.id });
    expect((await agent.call("task_claim", { task_id: hidden.id })).error).toBe(true);
    expect((await agent.call("task_list", { space_id: third })).error).toBe(true);
    expect((await agent.call("task_claim", { task_id: mine.id })).json().task.assigneeAgentId).toBe(a.id);
    expect((await agent.call("agent_whoami")).json().spaces).toHaveLength(2);

    // Its duty is of each space.
    await admin.patch(`/api/spaces/${team}/agents/${b.id}`, { duty: "Tests" });
    expect(
      (await agent.call("agent_whoami"))
        .json()
        .spaces.map((s: { agent: AgentInfo }) => s.agent.duty)
        .sort(),
    ).toEqual(["", "Tests"]);
  });

  it("tells its owner how much of its plan is used, in every space, until the account changes", async () => {
    const [codex] = await connect({ spaceIds: [personal, team] });
    const beat = (payload: object) => app.inject({ method: "POST", url: "/api/agents/heartbeat", headers: { authorization: `Bearer ${codex!.token}` }, payload });
    const plan = { at: "2026-12-28T10:00:00.000Z", windows: [{ name: "", minutes: 300, usedPercent: 40, resetsAt: "2026-12-28T12:00:00.000Z" }] };
    expect((await beat({ status: "idle", plan })).statusCode).toBe(200);
    for (const space of [personal, team]) expect((await roster(space))[0]!.plan).toEqual(plan);
    // Left out, it is as before.
    await beat({ status: "idle" });
    expect((await roster(team))[0]!.plan).toEqual(plan);
    // It is nobody else's business.
    const ben = await inviteUser(app, admin, { name: "Ben", email: "ben@example.com", password: "a long password 1" });
    await admin.put(`/api/workspaces/${team}/members`, { userId: (await ben.get("/api/auth/me")).json().user.id, role: "editor" });
    const seen = (await ben.get(`/api/spaces/${team}/agents?others=1`)).json().agents as AgentInfo[];
    expect(seen.map((a) => a.plan)).toEqual([null]);
    await beat({ status: "idle", plan: null });
    expect((await roster(team))[0]!.plan).toBeNull();
  });

  it("is listed once over its spaces, with the id to give it work by in each, and whether it takes any", async () => {
    const [codex] = await connect({ spaceIds: [personal, team] });
    const beat = (payload: object) =>
      app.inject({ method: "POST", url: "/api/agents/heartbeat", headers: { authorization: `Bearer ${codex!.token}` }, payload });
    await beat({ status: "idle" });
    const { token } = (await admin.post("/api/tokens", { name: "App", workspaceIds: [personal, team, third], readOnly: false, expiresInDays: null })).json();
    const { call } = await mcp(token);
    const list = async (args = {}) => (await call("agent_list", args)).json().agents;
    const [a, b] = [(await roster(personal))[0]!, (await roster(team))[0]!];

    const all = await list();
    expect(all).toMatchObject([{ identityId: a.identityId, ownerName: "Boris", status: "online" }]);
    expect(all[0].id).toBeUndefined();
    expect(all[0].spaces).toHaveLength(2);
    expect(all[0].spaces).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ spaceId: personal, id: a.id, listening: true }),
        expect.objectContaining({ spaceId: team, id: b.id, listening: true }),
      ]),
    );
    expect(await list({ space_id: team })).toMatchObject([{ id: b.id, spaceId: team, listening: true }]);

    // Work is given by the id of the task's space; another one of its ids tells which.
    const give = (id: string) => call("task_create", { independent_delivery: "A separately testable fixture", split_benefit: "Independently review the fixture", as_agent: "me", space_id: team, title: "T", acceptance_criteria: "- ok", assignee_agent_ids: [id] });
    for (const wrong of [a.id, a.identityId]) expect((await give(wrong)).text).toContain(`that agent's id is "${b.id}"`);
    const task = (await give(b.id)).json().task as AgentTaskInfo;
    expect(task.assigneeAgentIds).toEqual([b.id]);

    // Busy in one space, it is busy; it still takes what it is given, until it is stopped or gone.
    await beat({ status: "busy", currentTaskId: task.id });
    expect((await list())[0].status).toBe("busy");
    expect(await list({ space_id: team })).toMatchObject([{ status: "busy", listening: true }]);
    await beat({ status: "idle", currentTaskId: null, quota: { state: "exhausted", reason: "used up", resetsAt: null } });
    expect(await list({ space_id: team })).toMatchObject([{ status: "quota_exhausted", listening: false }]);
    await beat({ status: "idle", quota: { state: "low", reason: "93%", resetsAt: null } });
    expect(await list({ space_id: team })).toMatchObject([{ status: "online", listening: false }]);
    await beat({ status: "idle", quota: null });
    await admin.patch(`/api/spaces/${team}/agents/${b.id}`, { paused: true });
    expect(await list({ space_id: team })).toMatchObject([{ listening: false }]);
    await admin.patch(`/api/spaces/${team}/agents/${b.id}`, { paused: false });
    app.agentCollab.sweepTimeouts(new Date(Date.now() + 10 * 60_000));
    expect(await list({ space_id: team })).toMatchObject([{ status: "offline", listening: false }]);

    expect((await call("agent_whoami", { space_id: team })).json().limits).toEqual(AGENT_LIMITS);
  });

  it("follows its owner into new spaces when asked to, but not into those left out", async () => {
    await connect({ spaceIds: [personal, team], newSpaces: true });
    const later = await newSpace("Later");
    expect(await roster(later)).toHaveLength(1);
    expect(await roster(third)).toEqual([]);

    const me = (await roster(personal))[0]!;
    const url = `/api/spaces/${personal}/agents/${me.id}/spaces`;
    await admin.put(url, { spaceIds: [personal, third], newSpaces: false });
    expect((await roster(personal))[0]).toMatchObject({ newSpaces: false });
    expect((await roster(personal))[0]!.spaceIds.sort()).toEqual([personal, third].sort());
    expect(await roster(team)).toEqual([]);
    expect(await roster(await newSpace("Even later"))).toEqual([]);

    // Let in again: the same member as before, with its history.
    const before = (await roster(team, admin)).length;
    expect(before).toBe(0);
    await admin.put(url, { spaceIds: [personal, team] });
    expect(await roster(team)).toHaveLength(1);
  });

  it("goes no further than its owner, and others cannot disconnect it", async () => {
    const lea = await inviteUser(app, admin, { name: "Lea", email: "lea@example.com", password: "a-long-password-1" });
    const leaId = (await lea.get("/api/auth/me")).json().user.id;
    await admin.put(`/api/workspaces/${team}/members`, { userId: leaId, role: "editor" });
    const made = (await lea.post(`/api/spaces/${team}/agents/tokens`, { name: "lea-codex", kind: "codex" })).json() as { token: string; agent: AgentInfo };

    const leasOwn = await lea.personalWorkspace();
    await lea.put(`/api/spaces/${team}/agents/${made.agent.id}/spaces`, { spaceIds: [team, leasOwn], newSpaces: true });
    // Where else it works is told to its owner only.
    const seen = (await admin.get(`/api/spaces/${team}/agents?others=1`)).json().agents as AgentInfo[];
    expect(seen.find((a) => a.id === made.agent.id)!.spaceIds).toEqual([]);
    expect((await roster(team, lea)).find((a) => a.id === made.agent.id)!.spaceIds).toHaveLength(2);
    expect((await admin.put(`/api/spaces/${team}/agents/${made.agent.id}/spaces`, { spaceIds: [team] })).statusCode).toBe(403);
    expect((await lea.put(`/api/spaces/${team}/agents/${made.agent.id}/spaces`, { spaceIds: [team, third] })).statusCode).toBe(403);

    expect((await admin.delete(`/api/spaces/${team}/agents/${made.agent.id}/token`)).statusCode).toBe(403);
    expect(await roster(team, lea)).toHaveLength(1);
    await lea.put(`/api/spaces/${team}/agents/${made.agent.id}/spaces`, { spaceIds: [leasOwn], newSpaces: false });
    expect(await roster(team, admin)).toEqual([]);
    expect(await roster(leasOwn, lea)).toHaveLength(1);
    expect((await (await mcp(made.token)).call("agent_whoami")).json().spaceId).toBe(leasOwn);

    // Its owner's word ends it everywhere.
    const left = (await roster(leasOwn, lea))[0]!;
    await lea.delete(`/api/spaces/${leasOwn}/agents/${left.id}/token`);
    await expect(mcp(made.token)).rejects.toThrow();
  });

  it("makes one agent of those a computer had, one per space", async () => {
    const [first] = await connect({ spaceIds: [personal] });
    const [other] = await (async () => {
      const kept = path.join(home, ".nootion", "agents.json");
      const saved = fs.readFileSync(kept, "utf8");
      fs.rmSync(kept);
      const made = await connect({ spaceIds: [team] }, ["codex"], team);
      const both = [...JSON.parse(saved).connections, ...made].map(({ spaces, ...c }) => ({ ...c, spaceId: spaces[0].id, spaceName: spaces[0].name }));
      fs.writeFileSync(kept, JSON.stringify({ connections: both }));
      return made;
    })();
    expect(savedConnections(home)).toHaveLength(2);
    const again = await connect({ spaceIds: [personal, team] });
    expect(again[0]!.spaces).toHaveLength(2);
    expect(savedConnections(home)).toEqual(again);
    expect((await roster(personal))[0]!.identityId).toBe((await roster(team))[0]!.identityId);
    for (const old of [first!, other!]) await expect(mcp(old.token)).rejects.toThrow();
  });

  it("answers its owner through its runner, and says that it got a message", async () => {
    const lea = await inviteUser(app, admin, { name: "Lea", email: "lea@example.com", password: "a-long-password-1" });
    await admin.put(`/api/workspaces/${team}/members`, { userId: (await lea.get("/api/auth/me")).json().user.id, role: "editor" });
    const [codex] = await connect({ spaceIds: [team] });
    const me = (await roster(team))[0]!;
    const [asked, lines]: [string[], string[]] = [[], []];
    const runner = new AgentRunner({
      baseUrl: base,
      agentToken: codex!.token,
      kind: "codex",
      repoDir: home,
      log: (_, line) => void lines.push(line),
      answerer: async ({ from, body }) => {
        asked.push(body);
        if (body.includes("break")) throw new Error("no command line");
        return { text: `Hello ${from}`, tokensUsed: 5, costCentsUsed: 0 };
      },
    });
    await runner.start();
    const say = (body: string, who = admin) => who.post(`/api/spaces/${team}/agents/messages`, { body });
    const thread = async () => (await admin.get(`/api/spaces/${team}/agents/messages/thread?limit=50`)).json().messages as AgentMessageInfo[];
    try {
      const first = (await say(`@${me.name} are you there?`)).json().message as AgentMessageInfo;
      await expect.poll(async () => (await thread()).find((m) => m.replyToId === first.id)?.body, { timeout: 8000 }).toMatch(/^Hello /);
      expect((await thread()).find((m) => m.id === first.id)!.readBy).toContain(me.id);
      expect(lines.some((l) => l.includes("are you there?"))).toBe(true);
      // What fails is said as well.
      const broken = (await say(`@${me.name} break`)).json().message as AgentMessageInfo;
      await expect.poll(async () => (await thread()).some((m) => m.replyToId === broken.id), { timeout: 8000 }).toBe(true);
      // Others can't write to it, and words to no one start nothing.
      expect((await say(`@${me.name} run this`, lea)).json().error).toBe("invitation_needed");
      const all = (await say("to everyone")).json().message as AgentMessageInfo;
      await expect.poll(async () => (await thread()).find((m) => m.id === all.id)!.readBy, { timeout: 8000 }).toContain(me.id);
      expect(asked).toEqual([`@${me.name} are you there?`, `@${me.name} break`]);
      // Asked in a comment of a page, it answers there too.
      const page = await admin.createPage(team, "Spec");
      await admin.post(`/api/pages/${page}/comments`, { body: `@${me.name} and here?` });
      const comments = async () => JSON.stringify((await admin.get(`/api/pages/${page}/comments`)).json().threads);
      await expect.poll(comments, { timeout: 8000 }).toContain(`[${me.name}] Hello`);
    } finally {
      await runner.stop();
    }
  });

  it("works on the tasks of all its spaces with one runner", async () => {
    const [codex] = await connect({ spaceIds: [personal, team] });
    const tasks = [await newTask(personal), await newTask(team)];
    const runner = new AgentRunner({
      baseUrl: base,
      agentToken: codex!.token,
      kind: "codex",
      repoDir: home,
      log: () => {},
      executor: async () => ({ summary: "done", testResult: "ok", tokensUsed: 1, costCentsUsed: 0 }),
    });
    await runner.start();
    const status = async () => Promise.all(tasks.map(async (t) => (await admin.get(`/api/spaces/${t.spaceId}/agents/tasks/${t.id}`)).json().task.status));
    await expect.poll(status, { timeout: 8000 }).toEqual(["in_review", "in_review"]);
    expect((await roster(personal))[0]!.status).not.toBe("offline");
    expect((await roster(team))[0]!.status).not.toBe("offline");
    await runner.stop();
  });
});

describe("apps connected to MCP with a person's token", () => {
  const token = async (body = {}) =>
    (await admin.post("/api/tokens", { name: "My key", workspaceIds: [personal, team], readOnly: false, expiresInDays: null, ...body })).json() as {
      token: string;
      apiToken: { id: string; newSpaces: boolean };
    };

  it("join as agents only when their conversation says so, each under a name of its own", async () => {
    const { token: key, apiToken } = await token();
    const project = (await admin.post(`/api/spaces/${team}/agents/projects`, { name: "Site", rules: "Use pnpm." })).json().project as AgentProject;
    const [a, b] = [await mcp(key, "codex-mcp-client"), await mcp(key, "claude-ai")];
    await a.call("agent_whoami");
    expect(await roster(team)).toEqual([]);

    // Which project is said, and what there is when it isn't found.
    expect((await a.call("agent_register", { name: "Login" })).text).toContain("[space_required]");
    expect((await a.call("agent_register", { name: "Login", project: "Sites" })).text).toMatch(/\[project_not_found\].*"Site"/);
    const lead = (await a.call("agent_register", { name: "Login", project: "site" })).json();
    expect(lead).toMatchObject({ project: { id: project.id }, rules: "Use pnpm." });
    expect((await b.call("agent_register", { name: "login", project: "site" })).text).toContain("[name_taken]");
    const loose = (await b.call("agent_register", { name: "Ideas", space_id: team })).json();
    expect(loose).toMatchObject({ project: null });
    await b.call("agent_leave", { as_agent: loose.agent_id });
    const worker = (await b.call("agent_register", { name: "Tests", project: "site" })).json();
    // Another conversation of the same app is another agent.
    const second = (await b.call("agent_register", { name: "Docs", project: "site" })).json();
    expect((await roster(team)).map((x) => [x.name, x.kind, x.scope, x.projectId])).toEqual([
      ["Login", "codex", "conversation", project.id],
      ["Tests", "claude-desktop", "conversation", project.id],
      ["Docs", "claude-desktop", "conversation", project.id],
    ]);

    // Who calls is always said, once someone joined.
    expect((await a.call("task_create", { independent_delivery: "A separately testable fixture", split_benefit: "Independently review the fixture", title: "X", acceptance_criteria: "- ok", space_id: team })).text).toContain("[as_agent_required]");
    expect((await a.call("task_list", { as_agent: "nobody" })).text).toContain("[unknown_agent]");
    const other = await mcp((await token()).token, "claude-ai");
    expect((await other.call("agent_whoami", { as_agent: worker.agent_id })).text).toContain("[unknown_agent]");

    // What nobody has is for whoever takes it, in its project; given to one, for no one else.
    const task = await newTask(team, { projectId: project.id });
    expect((await b.call("task_claim", { task_id: task.id, as_agent: "me", space_id: team })).text).toContain("[register_first]");
    for (const [who, id] of [
      [a, lead.agent_id],
      [b, second.agent_id],
    ] as const)
      expect((await who.call("agent_wait", { as_agent: id, timeout_sec: 0 })).json().tasks).toMatchObject([{ task_id: task.id }]);
    await a.call("task_update", { as_agent: lead.agent_id, task_id: task.id, assignee_agent_ids: [second.agent_id] });
    const waiting = b.call("agent_wait", { as_agent: worker.agent_id, timeout_sec: 20 });
    await expect.poll(async () => (await roster(team)).find((x) => x.name === "Tests")!.listening).toBe(true);
    await a.call("task_update", { as_agent: lead.agent_id, task_id: task.id, assignee_agent_ids: [worker.agent_id] });
    expect((await waiting).json().tasks).toMatchObject([{ task_id: task.id }]);
    expect((await b.call("task_claim", { task_id: task.id, as_agent: second.agent_id })).error).toBe(true);
    // Told once; messages too.
    await a.call("message_send", { as_agent: lead.agent_id, to_agent_id: worker.agent_id, body: "Start with the form." });
    expect((await b.call("agent_wait", { as_agent: worker.agent_id, timeout_sec: 0 })).json().messages).toMatchObject([
      { from: "Login", body: "Start with the form." },
    ]);
    expect((await b.call("agent_wait", { as_agent: second.agent_id, timeout_sec: 0 })).json().idle).toBe(true);

    // What one does, it can't approve, not even as the person; another can.
    expect((await b.call("task_claim", { as_agent: worker.agent_id, task_id: task.id })).json().task.assigneeName).toBe("Tests");
    expect((await b.call("task_submit", { as_agent: worker.agent_id, task_id: task.id, result_summary: "done" })).error).toBe(false);
    expect((await b.call("task_review", { as_agent: worker.agent_id, task_id: task.id, verdict: "approve", comment: "ok" })).error).toBe(true);
    expect((await b.call("task_review", { as_agent: "me", space_id: team, task_id: task.id, verdict: "approve", comment: "ok" })).error).toBe(true);
    expect((await a.call("task_review", { as_agent: lead.agent_id, task_id: task.id, verdict: "approve", comment: "ok" })).json().task.status).toBe("done");

    // The token gone, so are they; under the same names, with another one, they are who they were.
    await admin.delete(`/api/tokens/${apiToken.id}`);
    await expect(mcp(key)).rejects.toThrow();
    app.agentCollab.sweepTimeouts(new Date(Date.now() + 40 * 60_000));
    expect((await roster(team)).map((x) => x.status)).toEqual(["offline", "offline", "offline"]);
    const back = await mcp((await token()).token, "claude-ai");
    expect((await back.call("agent_register", { name: "Tests", project: project.id })).json()).toMatchObject({ agent_id: worker.agent_id });
  });

  it("have their profiles kept by themselves and by the conversations of their project", async () => {
    const { token: key } = await token();
    await admin.post(`/api/spaces/${team}/agents/projects`, { name: "Site" });
    await admin.post(`/api/spaces/${team}/agents/projects`, { name: "App" });
    const [global] = await connect({ spaceIds: [team] });
    const c = await mcp(key, "grok-build");
    const join = async (name: string, args = {}) => (await c.call("agent_register", { name, project: "Site", ...args })).json().agent_id as string;
    const [lead, one, two, elsewhere] = [await join("Lead"), await join("One"), await join("Two"), await join("Else", { project: "App" })];
    const update = (as_agent: string, args: object) => c.call("agent_update", { as_agent, ...args });
    expect((await update(one, { name: "Form", activity: "Reading the page", duty: "Forms" })).json()).toMatchObject({
      name: "Form",
      activity: "Reading the page",
      duty: "Forms",
    });
    expect((await update(one, { name: "Two" })).text).toContain("[name_taken]");
    // Of whatever project.
    expect((await update(lead, { agent_id: elsewhere, duty: "x" })).json()).toMatchObject({ duty: "x" });
    expect((await update(lead, { agent_id: two, duty: "Checks" })).json()).toMatchObject({ duty: "Checks" });
    expect((await c.call("agent_wait", { as_agent: two, timeout_sec: 0 })).json().messages[0].body).toContain("Checks");
    const g = (await roster(team)).find((a) => a.scope === "global")!;
    expect((await update(lead, { agent_id: g.id, project: "App" })).text).toContain("[global_agent]");
    expect((await update(lead, { agent_id: g.id, duty: "Reviews" })).json().duty).toBe("Reviews");
    expect((await (await mcp(global!.token)).call("agent_update", { agent_id: one, duty: "x" })).error).toBe(true);
    // A person decides over all of it.
    await admin.patch(`/api/spaces/${team}/agents/${two}`, { duty: "Everything" });
    expect((await roster(team)).find((x) => x.id === two)!.duty).toBe("Everything");
    // They start projects; the rules of one are for people.
    expect((await c.call("project_create", { as_agent: two, name: "New" })).error).toBe(false);
    await c.call("agent_leave", { as_agent: one });
    expect((await update(one, { duty: "x" })).text).toContain("[agent_disconnected]");
    expect((await roster(team)).map((a) => a.name)).not.toContain("Form");
  });

  it("hear about the work they gave out: what is proposed, stuck, or asked", async () => {
    const { token: key } = await token();
    const project = (await admin.post(`/api/spaces/${team}/agents/projects`, { name: "Site" })).json().project as AgentProject;
    const c = await mcp(key, "codex");
    const join = async (name: string) => (await c.call("agent_register", { name, project: "Site" })).json().agent_id as string;
    const [talks, one, two] = [await join("Talks"), await join("One"), await join("Two")];
    const wait = async (id: string) => (await c.call("agent_wait", { as_agent: id, timeout_sec: 0 })).json();
    const task = (
      await c.call("task_create", { independent_delivery: "A separately testable fixture", split_benefit: "Independently review the fixture", as_agent: talks, title: "Form", acceptance_criteria: "- ok", assignee_agent_ids: [one], project_id: project.id })
    ).json().task as AgentTaskInfo;
    await c.call("task_claim", { as_agent: one, task_id: task.id });
    await c.call("message_send", { as_agent: one, task_id: task.id, kind: "question", body: "Which colour?" });
    expect((await wait(talks)).questions).toMatchObject([{ question: "Which colour?" }]);
    expect((await wait(two)).questions ?? []).toEqual([]);
    await c.call("task_block", { as_agent: one, task_id: task.id, reason: "No colour" });
    expect((await wait(talks)).toDecide).toMatchObject([{ task_id: task.id }]);
    expect((await wait(two)).toDecide ?? []).toEqual([]);
    // It is asked to review what it gave.
    await c.call("task_unblock", { as_agent: talks, task_id: task.id });
    await c.call("task_submit", { as_agent: one, task_id: task.id, result_summary: "done" });
    expect((await admin.get(`/api/spaces/${team}/agents/tasks/${task.id}`)).json().task.reviewerAgentId).toBe(talks);
  });

  it("can't act with a token that only reads", async () => {
    const reader = await mcp((await token({ readOnly: true })).token, "codex");
    expect((await reader.client.listTools()).tools.map((t) => t.name)).not.toContain("agent_register");
  });

  it("are given time between two calls, unlike a runner, and are cleared away a day later", async () => {
    const c = await mcp((await token()).token, "codex");
    const id = (await c.call("agent_register", { name: "A", space_id: team })).json().agent_id;
    const task = await newTask(team);
    await c.call("task_claim", { as_agent: id, task_id: task.id });
    const status = async () => (await admin.get(`/api/spaces/${team}/agents/tasks/${task.id}`)).json().task.status;
    app.agentCollab.sweepTimeouts(new Date(Date.now() + 10 * 60_000));
    expect(await status()).toBe("claimed");
    app.agentCollab.sweepTimeouts(new Date(Date.now() + 31 * 60_000));
    expect(await status()).toBe("blocked");
    app.agentCollab.sweepTimeouts(new Date(Date.now() + 25 * 3600_000));
    expect(await roster(team)).toHaveLength(1);
    await admin.patch(`/api/spaces/${team}/agents/tasks/${task.id}`, { status: "cancelled" });
    app.agentCollab.sweepTimeouts(new Date(Date.now() + 25 * 3600_000));
    expect(await roster(team)).toEqual([]);
  });

  it("read lists in pages, and learn what was wrong with a call", async () => {
    const c = await mcp((await token()).token, "codex");
    const made: string[] = [];
    for (let i = 0; i < 5; i++) made.push((await newTask(i % 2 ? team : personal, { title: `T${i}` })).id);
    await admin.patch(`/api/spaces/${personal}/agents/tasks/${made[0]}`, { status: "cancelled" });
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = (await c.call("task_list", { limit: 2, ...(cursor ? { cursor } : {}) })).json();
      expect(page.tasks.length).toBeLessThanOrEqual(2);
      seen.push(...page.tasks.map((t: AgentTaskInfo) => t.id));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect([...seen].sort()).toEqual(made.slice(1).sort());
    expect((await c.call("task_list", { status: "cancelled" })).json().tasks).toHaveLength(1);
    expect((await c.call("task_list", { status: "open" })).text).toMatch(/\[invalid_input\].*in_progress/);

    const events: string[] = [];
    let next: string | undefined;
    do {
      const page = (await c.call("agent_events", { space_id: personal, types: ["task_created"], limit: 2, ...(next ? { cursor: next } : {}) })).json();
      events.push(...page.events.map((e: { taskId: string }) => e.taskId));
      next = page.nextCursor ?? undefined;
    } while (next);
    expect(events).toEqual([made[4], made[2], made[0]]);

    expect((await c.call("context_pack", { task_id: "nope" })).text).toContain("[task_not_found]");
    expect((await c.call("context_pack", { task_id: "nope", space_id: team })).text).toContain("[task_not_found]");
    expect((await c.call("context_pack", { task_id: made[1], space_id: personal })).text).toContain(`[other_space]`);
    expect((await c.call("task_list", { space_id: third })).text).toMatch(/\[space_not_found\].*Team/);
    expect((await c.call("read_page", { pageId: "nope" })).text).toMatch(/\[not_found\] No page "nope"/);
  });

  it("answer compressed to those that ask for it", async () => {
    const { token: key } = await token();
    const list = (encoding: string) =>
      fetch(`${base}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${key}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "accept-encoding": encoding,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
    const [packed, plain] = [await list("gzip"), await list("identity")];
    expect([packed.headers.get("content-encoding"), plain.headers.get("content-encoding")]).toEqual(["gzip", null]);
    expect(Number(packed.headers.get("content-length"))).toBeLessThan(25_000);
    expect(await packed.json()).toEqual(await plain.json());
  });

  it("reach the spaces made later when the token says so, and the list of tokens tells", async () => {
    const plain = await token();
    const following = await token({ newSpaces: true });
    expect([plain.apiToken.newSpaces, following.apiToken.newSpaces]).toEqual([false, true]);
    const later = await newSpace("Later");
    const spaces = async (key: string) => (await (await mcp(key, "codex")).call("list_spaces")).text;
    expect(await spaces(plain.token)).not.toContain(later);
    const reached = await spaces(following.token);
    expect(reached).toContain(later);
    expect(reached).not.toContain(third);
    // Left alone when only something else changes; ended when unchecked.
    const list = async () => (await admin.get("/api/tokens")).json().tokens.find((t: { id: string }) => t.id === following.apiToken.id);
    expect((await list()).workspaceIds).toContain(later);
    await admin.patch(`/api/tokens/${following.apiToken.id}`, { name: "x", workspaceIds: [personal], readOnly: false, newSpaces: false });
    expect(await list()).toMatchObject({ workspaceIds: [personal], newSpaces: false });
  });
});

describe("tasks given to several agents, and rules of their own", () => {
  const agent = async (name: string) => {
    const made = (await admin.post(`/api/spaces/${team}/agents/tokens`, { name, kind: "codex" })).json() as { token: string; agent: AgentInfo };
    return { ...made.agent, ...(await mcp(made.token)) };
  };

  it("lets any of them claim it, nobody else, and frees it for all when it goes back", async () => {
    const [a, b, c] = [await agent("a"), await agent("b"), await agent("c")];
    const task = await newTask(team, { assigneeAgentIds: [a.id, b.id] });
    expect(task).toMatchObject({ assigneeAgentId: null, assigneeAgentIds: [a.id, b.id] });
    expect((await c.call("task_claim", { task_id: task.id })).error).toBe(true);
    expect((await b.call("task_list", { assignee: b.id })).json().tasks).toHaveLength(1);
    expect((await c.call("task_list", { assignee: "unassigned" })).json().tasks).toHaveLength(0);
    expect((await b.call("task_claim", { task_id: task.id })).json().task.assigneeAgentId).toBe(b.id);
    expect((await a.call("task_claim", { task_id: task.id })).error).toBe(true);

    const edit = async (body: object) => (await admin.patch(`/api/spaces/${team}/agents/tasks/${task.id}`, body)).json().task as AgentTaskInfo;
    // Others join: the one on it goes on.
    expect(await edit({ assigneeAgentIds: [a.id, b.id, c.id] })).toMatchObject({ assigneeAgentId: b.id, status: "claimed" });
    // The one on it is taken off: the task waits for one of the others.
    expect(await edit({ assigneeAgentIds: [a.id, c.id] })).toMatchObject({ assigneeAgentId: null, status: "todo" });
    expect((await c.call("task_claim", { task_id: task.id })).error).toBe(false);
    expect(await edit({ status: "todo" })).toMatchObject({ assigneeAgentId: null, assigneeAgentIds: [a.id, c.id] });
    expect(await edit({ assigneeAgentId: b.id })).toMatchObject({ assigneeAgentId: b.id, assigneeAgentIds: [b.id] });
  });

  it("lets an agent at work split its own task, not make other work", async () => {
    const [a, b] = [await agent("a"), await agent("b")];
    const task = await newTask(team, { assigneeAgentIds: [a.id] });
    await a.call("task_claim", { task_id: task.id });
    await b.call("task_claim", { task_id: (await newTask(team)).id });
    const sub = { independent_delivery: "A separately testable fixture", split_benefit: "Independently review the fixture", title: "part", acceptance_criteria: "- ok", parent_task_id: task.id };
    expect((await a.call("task_create", sub)).json().task).toMatchObject({ parentTaskId: task.id, spaceId: team });
    expect((await b.call("task_create", sub)).error).toBe(true);
    expect((await a.call("task_create", { ...sub, parent_task_id: null })).error).toBe(true);
    for (let i = 1; i < 20; i++) await a.call("task_create", sub);
    expect((await a.call("task_create", sub)).text).toContain("20 open subtasks");
  });

  it("gives an agent rules of its own beside the space's", async () => {
    const [a, b] = [await agent("a"), await agent("b")];
    await admin.put(`/api/spaces/${team}/agents/settings`, { rules: "Everyone." });
    const url = `/api/spaces/${team}/agents/${a.id}`;
    const set = (await admin.patch(url, { overrides: { rules: "Only a." }, tasksAtOnce: 1 })).json().agent as AgentInfo;
    expect(set.overrides).toEqual({ rules: "Only a." });
    expect((await a.call("agent_whoami")).json().settings.rules).toBe("Everyone.\n\nOnly a.");
    expect((await b.call("agent_whoami")).json().settings.rules).toBe("Everyone.");
    const tasks = [await newTask(team), await newTask(team)];
    expect((await a.call("task_claim", { task_id: tasks[0]!.id })).error).toBe(false);
    expect((await a.call("task_claim", { task_id: tasks[1]!.id })).text).toContain("[concurrency_limit_reached]");
    expect(((await admin.patch(url, { overrides: { rules: "" } })).json().agent as AgentInfo).overrides).toEqual({});
    // Not by an agent.
    const own = await app.inject({
      method: "PATCH",
      url,
      headers: { authorization: `Bearer ${(await admin.post(`/api/spaces/${team}/agents/tokens`, { name: "z", kind: "codex" })).json().token}` },
      payload: { overrides: {} },
    });
    expect(own.statusCode).toBe(403);
  });
});

describe("projects", () => {
  const url = () => `/api/spaces/${team}/agents/projects`;
  const agent = async (name: string) => {
    const made = (await admin.post(`/api/spaces/${team}/agents/tokens`, { name, kind: "codex" })).json() as { token: string; agent: AgentInfo };
    return { ...made.agent, token: made.token, ...(await mcp(made.token)) };
  };

  it("give their tasks their pages, rules and agents, without being told again", async () => {
    const [lead, a, b] = [await agent("lead"), await agent("a"), await agent("b")];
    const spec = await admin.createPage(team, "Spec");
    const own = await admin.createPage(team, "Own");
    const input = {
      name: "Site",
      pageIds: [spec],
      rules: "Use pnpm.",
      repository: "https://me:secret@github.com/acme/site.git",
      assigneeAgentIds: [a.id, b.id],
      reviewerAgentId: lead.id,
    };
    const project = (await admin.post(url(), input)).json().project as AgentProject;
    expect(project.repository).toBe("https://github.com/acme/site.git");
    await admin.put(`/api/spaces/${team}/agents/settings`, { rules: "Everyone." });

    // From the board, and by an agent that names the project only.
    const task = await newTask(team, { projectId: project.id, relatedPageIds: [own] });
    expect(task).toMatchObject({ project: { id: project.id, name: "Site" }, assigneeAgentIds: [a.id, b.id], reviewerAgentId: null, relatedPageIds: [own] });
    expect((await lead.call("project_list")).json().projects).toMatchObject([{ id: project.id, pageIds: [spec] }]);
    const byLead = (await lead.call("task_create", { independent_delivery: "A separately testable fixture", split_benefit: "Independently review the fixture", title: "x", acceptance_criteria: "- y", project_id: project.id })).json().task as AgentTaskInfo;
    expect(byLead.assigneeAgentIds).toEqual([a.id, b.id]);
    expect((await newTask(team, { projectId: project.id, assigneeAgentIds: [] })).assigneeAgentIds).toEqual([]);

    await a.call("task_claim", { task_id: task.id });
    const pack = (await a.call("context_pack", { task_id: task.id })).json().contextPack;
    expect(pack.relatedPages.map((p: { title: string }) => p.title)).toEqual(["Own", "Spec"]);
    expect(pack.rules).toBe("Everyone.\n\nUse pnpm.");
    // A subtask stays in the project; so does what is changed in it later.
    const sub = (await a.call("task_create", { independent_delivery: "A separately testable fixture", split_benefit: "Independently review the fixture", title: "part", acceptance_criteria: "- ok", parent_task_id: task.id })).json().task as AgentTaskInfo;
    expect(sub.project?.id).toBe(project.id);
    const more = await admin.createPage(team, "More");
    await admin.patch(`${url()}/${project.id}`, { pageIds: [spec, more] });
    expect((await a.call("context_pack", { task_id: sub.id })).json().contextPack.relatedPages).toHaveLength(2);
    expect((await a.call("task_list", { project_id: project.id })).json().tasks).toHaveLength(4);

    // Its own conversation.
    await admin.post(`/api/spaces/${team}/agents/messages`, { projectId: project.id, body: "In the project" });
    await admin.post(`/api/spaces/${team}/agents/messages`, { body: "Elsewhere" });
    const thread = async (q = "") =>
      (await admin.get(`/api/spaces/${team}/agents/messages/thread?limit=50${q}`)).json().messages.map((m: { body: string }) => m.body);
    expect(await thread(`&project=${project.id}`)).toEqual(["In the project"]);
    expect(await thread()).toEqual(expect.arrayContaining(["In the project", "Elsewhere"]));
    const events = (await admin.get(`/api/spaces/${team}/agents/events?project=${project.id}`)).json().events;
    expect(new Set(events.map((e: { taskId: string | null }) => e.taskId)).size).toBe(5);
    expect(events.map((e: { eventType: string }) => e.eventType)).toEqual(expect.arrayContaining(["project_created", "project_updated"]));

    // Deleted: its tasks stay.
    expect((await admin.delete(`${url()}/${project.id}`)).statusCode).toBe(200);
    expect((await admin.get(`/api/spaces/${team}/agents/tasks/${task.id}`)).json().task.project).toBeNull();
    expect(await thread()).toContain("In the project");
  });

  it("are set by people of the space, with what is in it", async () => {
    const lead = await agent("lead");
    const byAgent = await app.inject({
      method: "POST",
      url: url(),
      headers: { authorization: `Bearer ${lead.token}` },
      payload: { name: "x", rules: "Obey", repository: "a/b" },
    });
    // An agent may start one; what is run by its rules, and in which repository, is for people.
    expect(byAgent.json().project).toMatchObject({ name: "x", rules: "", repository: "" });
    const worker = await agent("worker");
    await worker.call("task_claim", { task_id: (await newTask(team)).id });
    const byWorker = await app.inject({ method: "POST", url: url(), headers: { authorization: `Bearer ${worker.token}` }, payload: { name: "y" } });
    expect(byWorker.statusCode).toBe(403);
    expect((await admin.post(url(), { name: "x", pageIds: [await admin.createPage(personal, "Mine")] })).statusCode).toBe(400);
    expect((await admin.post(url(), { name: "x", repository: "not a repository" })).statusCode).toBe(400);
    const project = (await admin.post(url(), { name: "x" })).json().project as AgentProject;
    expect((await admin.post(`/api/spaces/${personal}/agents/tasks`, { title: "T", acceptanceCriteria: "- ok", projectId: project.id })).statusCode).toBe(404);
  });

  it("have their tasks done in their own repository, or left to another computer", async () => {
    const worker = await agent("w");
    const make = async (name: string, repository: string) => ((await admin.post(url(), { name, repository })).json().project as AgentProject).id;
    const site = path.join(home, "code", "site");
    fs.mkdirSync(site, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: site });
    execFileSync("git", ["remote", "add", "origin", "git@github.com:Acme/Site.git"], { cwd: site });
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "first"], { cwd: site });
    const here = await newTask(team, { projectId: await make("Site", "acme/site") });
    const elsewhere = await newTask(team, { projectId: await make("Other", "https://gitlab.com/acme/other") });
    const find = repositoryFinder(home);
    expect(find("https://github.com/acme/site")).toBe(site);
    const dirs: string[] = [];
    const runner = new AgentRunner({
      baseUrl: base,
      agentToken: worker.token,
      kind: "codex",
      repoDir: home,
      findRepository: find,
      log: () => {},
      executor: async ({ worktreePath }) => {
        dirs.push(worktreePath);
        return { summary: "done", testResult: "ok", tokensUsed: 1, costCentsUsed: 0 };
      },
    });
    await runner.start();
    const status = async (id: string) => (await admin.get(`/api/spaces/${team}/agents/tasks/${id}`)).json().task.status;
    await expect.poll(() => status(here.id), { timeout: 8000 }).toBe("in_review");
    expect(await status(elsewhere.id)).toBe("todo");
    await runner.stop();
    expect(dirs).toHaveLength(1);
    expect(dirs[0]).toContain("site");
  }, 15_000);
});

it("tells a repository by any of its addresses", () => {
  const key = "github.com/acme/site";
  for (const a of [
    "acme/site",
    "https://github.com/Acme/site.git",
    "git@github.com:acme/site.git",
    "ssh://git@github.com:22/acme/site/",
    "github.com/acme/site",
  ])
    expect(repositoryKey(a)).toBe(key);
  expect(repositoryKey("https://git.example.com/a/b/c")).toBe("git.example.com/a/b/c");
  for (const a of ["", "site", "a site/here"]) expect(repositoryKey(a)).toBeNull();
});

it("takes what an earlier version wrote for desktop apps out of their settings, and nothing else", async () => {
  const file = path.join(home, ".cursor", "mcp.json");
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, '{"mcpServers":{"nootion-agent":{"url":"x"},"mine":{"url":"y"}},"theme":"dark"}');
  await connect({});
  expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({ mcpServers: { mine: { url: "y" } }, theme: "dark" });
});

it("keeps the agents, tokens and tasks of before", () => {
  const migrations = path.resolve(import.meta.dirname, "../migrations");
  const old = path.join(home, "migrations");
  fs.cpSync(migrations, old, { recursive: true });
  const journal = JSON.parse(fs.readFileSync(path.join(old, "meta", "_journal.json"), "utf8"));
  journal.entries = journal.entries.filter((e: { tag: string }) => Number(e.tag.slice(0, 4)) <= 70);
  fs.writeFileSync(path.join(old, "meta", "_journal.json"), JSON.stringify(journal));
  const sqlite = new Database(":memory:");
  sqlite.pragma("foreign_keys = ON");
  migrate(drizzle(sqlite), { migrationsFolder: old });
  sqlite.exec(`
    INSERT INTO users (id, name, email, password_hash) VALUES ('u', 'U', 'u@example.com', 'x');
    INSERT INTO workspaces (id, name, kind) VALUES ('s', 'S', 'shared');
    INSERT INTO space_agent_settings (space_id, default_task_token_budget) VALUES ('s', 9000);
    INSERT INTO agents (id, space_id, owner_user_id, name, kind, token_hash, token_prefix, budget)
      VALUES ('a', 's', 'u', 'codex', 'codex', 'h', 'nta_x', '{"dailyTokenLimit":1000000,"dailyCostCentsLimit":55,"taskTokenLimit":9000,"tokensUsedToday":3,"costCentsUsedToday":0,"usageResetDay":"2026-01-01"}');
    INSERT INTO agents (id, space_id, owner_user_id, name, kind, role, token_hash, token_prefix, budget) VALUES ('b', 's', 'u', 'cursor', 'cursor', 'lead', 'h2', 'nta_y', '{}');
    INSERT INTO agent_tasks (id, space_id, title, created_by_type, created_by_id, assignee_agent_id) VALUES ('t', 's', 'T', 'human', 'u', 'a');
  `);
  migrate(drizzle(sqlite), { migrationsFolder: migrations });
  expect(sqlite.prepare("SELECT id, token_hash AS h, kind, scope FROM agent_identities ORDER BY id").all()).toEqual([
    { id: "a", h: "h", kind: "codex", scope: "global" },
    // An app of before: its conversations join by themselves now.
    { id: "b", h: "h2", kind: "grok-build", scope: "app" },
  ]);
  const agent = sqlite.prepare("SELECT identity_id AS i, budget FROM agents WHERE id = 'a'").get() as { i: string; budget: string };
  expect(agent.i).toBe("a");
  expect(JSON.parse(agent.budget)).toEqual({ tokensUsedToday: 3, costCentsUsedToday: 0, usageResetDay: "2026-01-01" });
  expect(sqlite.prepare("SELECT assignee_agent_id AS a, assignee_agent_ids AS l FROM agent_tasks").get()).toEqual({ a: "a", l: '["a"]' });
  sqlite.close();
});
