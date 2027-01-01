import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildAgentPrompt } from "@nootion/agent-runner";
import type { AgentContextPack, AgentInfo, AgentProject, AgentTaskInfo, MemoryEntry, MemoryListResponse } from "@nootion/shared";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";

let app: FastifyInstance;
let admin: Client;
let lea: Client;
let leaId: string;
let team: string;
let base: string;
let project: AgentProject;

beforeEach(async () => {
  app = await makeApp();
  admin = await setupAdmin(app);
  team = (await admin.post("/api/workspaces", { name: "Team" })).json().workspace.id;
  lea = await inviteUser(app, admin, { name: "Lea", email: "lea@example.com", password: "a-long-password-1" });
  leaId = (await lea.get("/api/auth/me")).json().user.id;
  await admin.put(`/api/workspaces/${team}/members`, { userId: leaId, role: "editor" });
  base = await app.listen({ port: 0, host: "127.0.0.1" });
  app.config.appUrl = base;
  project = (await admin.post(url("/projects"), { name: "Site", rules: "Use pnpm." })).json().project;
});
afterEach(() => app.close());

const url = (rest = "") => `/api/spaces/${team}/agents${rest}`;

async function mcp(token: string) {
  const client = new McpClient({ name: "codex", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  return async (tool: string, args = {}) => {
    const res = (await client.callTool({ name: tool, arguments: args })) as { isError?: boolean; content: { text: string }[] };
    const text = res.content[0]!.text;
    return { error: res.isError ?? false, text, json: () => JSON.parse(text) };
  };
}
type Call = Awaited<ReturnType<typeof mcp>>;

/** A global agent of someone. */
async function agent(who: Client, name: string, kind = "claude-code") {
  const made = (await who.post(url("/tokens"), { name, kind })).json() as { token: string; agent: AgentInfo };
  return { id: made.agent.id, identityId: made.agent.identityId, call: await mcp(made.token) };
}
/** A person's app, without a conversation that joined. */
const appOf = async (who: Client, more = {}) =>
  mcp(
    ((await who.post("/api/tokens", { name: "App", workspaceIds: [team], readOnly: false, expiresInDays: null, ...more })).json() as { token: string }).token,
  );
const write = async (call: Call, args: Record<string, unknown>) => (await call("memory_write", args)).json().entry as MemoryEntry;
const list = async (call: Call, args = {}) => (await call("memory_list", args)).json() as MemoryListResponse;
const newTask = async (who: Client, body: Record<string, unknown> = {}) =>
  (await who.post(url("/tasks"), { title: "Colours of the login page", acceptanceCriteria: "- ok", ...body })).json().task as AgentTaskInfo;
const packOf = async (call: Call, task: AgentTaskInfo) => (await call("context_pack", { task_id: task.id })).json().contextPack as AgentContextPack;

describe("the memory agents share", () => {
  it("keeps only the latest progress per scope in automatic context without deleting history", async () => {
    const worker = await agent(admin, "Worker");
    const where = { scope: "project", project_id: project.id, kind: "progress" };
    const old = await write(worker.call, { ...where, title: "Old", body: "Earlier work" });
    const space = await write(worker.call, { scope: "space", space_id: team, kind: "progress", title: "Team", body: "Shared" });
    const latest = await write(worker.call, { ...where, title: "Current", body: "Next work" });
    const task = await newTask(admin, { projectId: project.id, assigneeAgentIds: [worker.id] });
    expect((await packOf(worker.call, task)).memory!.map((m) => m.id).sort()).toEqual([space.id, latest.id].sort());
    expect((await list(worker.call, where)).entries.map((m) => m.id)).toContain(old.id);
  });

  it("keeps project revisions and hides peer agent names in history and search", async () => {
    const writer = await agent(admin, "private-machine");
    const peer = await agent(lea, "peer");
    const first = await write(writer.call, { scope: "project", project_id: project.id, kind: "decision", title: "Release window", body: "Monday" });
    const next = await write(writer.call, { id: first.id, body: "Friday" });
    expect(next).toMatchObject({ body: "Friday", supersedesId: first.id });
    const history = await peer.call("memory_list", { history_of: first.id });
    expect(history.text).toContain("Monday");
    expect(history.text).toContain("Friday");
    expect(history.text).not.toContain("private-machine");
    expect((await peer.call("memory_search", { query: "Release" })).text).not.toContain("private-machine");
  });

  it("lets one agent read, find and get with its task what another wrote", async () => {
    const [claude, agy] = [await agent(admin, "claude"), await agent(admin, "agy", "antigravity")];
    const entry = await write(claude.call, {
      scope: "project",
      project_id: project.id,
      kind: "decision",
      title: "The database stays SQLite",
      body: "No Postgres: one file to back up.",
      tags: ["db", "db"],
      confidence: "confirmed",
    });
    expect(entry).toMatchObject({
      scope: "project",
      spaceId: team,
      projectId: project.id,
      sourceAgentId: claude.identityId,
      sourceName: "claude",
      status: "active",
      tags: ["db"],
    });
    expect(entry.lastVerifiedAt).not.toBeNull();

    expect((await agy.call("memory_search", { query: "postgres sqlite", project_id: project.id })).json()).toMatchObject({
      total: 1,
      entries: [{ id: entry.id }],
    });
    expect((await agy.call("memory_search", { query: "mongo" })).json().total).toBe(0);

    const habit = await write(claude.call, { scope: "user", kind: "habit", title: "登录页面用蓝色", confidence: "confirmed" });
    for (let i = 0; i < 12; i++) await write(claude.call, { scope: "user", kind: "preference", title: `Wish${i} about thing${i}`, force: true });
    const task = await newTask(admin, { title: "登录页面", projectId: project.id, assigneeAgentIds: [agy.id] });
    const pack = await packOf(agy.call, task);
    expect(pack.rules).toBe("Use pnpm.");
    expect(pack.memory![0]).toMatchObject({ id: entry.id, kind: "decision", sourceName: "claude" });
    expect(pack.memory!.filter((m) => m.scope === "user")).toHaveLength(0);
    const personal = await packOf(agy.call, await newTask(admin, { title: "登录页面", assigneeAgentIds: [agy.id] }));
    expect(personal.memory!.filter((m) => m.scope === "user")).toHaveLength(10);
    expect(personal.memory![0]!.id).toBe(habit.id);
    const prompt = buildAgentPrompt({ kind: "antigravity", mode: "implement", worktreePath: "/tmp", branch: "b", contextPack: pack } as Parameters<
      typeof buildAgentPrompt
    >[0]);
    expect(prompt).toContain("The database stays SQLite: No Postgres: one file to back up.");
    expect(prompt).toContain("memory_write");
    // A task elsewhere doesn't come with it.
    expect((await packOf(agy.call, await newTask(admin, { assigneeAgentIds: [agy.id] }))).memory!.map((m) => m.id)).not.toContain(entry.id);
  });

  it("keeps what is a person's own from everyone else", async () => {
    const [mine, hers] = [await agent(admin, "claude"), await agent(lea, "lea-claude")];
    const own = await write(mine.call, { scope: "user", kind: "habit", title: "Works at night" });
    expect((await list(mine.call)).total).toBe(1);
    const app = await appOf(lea);
    const { agent_id } = (await app("agent_register", { name: "Hers", space_id: team })).json();
    const herApp: typeof app = (tool, args = {}) => app(tool, { ...args, as_agent: agent_id });
    for (const call of [hers.call, herApp]) {
      expect((await list(call, { status: "all" })).entries).toEqual([]);
      expect((await call("memory_search", { query: "night" })).json().total).toBe(0);
      for (const [tool, args] of [
        ["memory_list", { history_of: own.id }],
        ["memory_write", { id: own.id, title: "x" }],
        ["memory_supersede", { id: own.id, title: "x", body: "", reason: "x" }],
        ["memory_delete", { id: own.id, permanent: true }],
      ] as const)
        expect((await call(tool, args)).text, tool).toContain("[memory_not_found]");
    }
    expect((await lea.get(`/api/memory/${own.id}`)).statusCode).toBe(404);

    // At work for someone else, an agent leaves its person's own out: it neither reads nor writes it.
    await admin.patch(url(`/${mine.id}`), { accepts: { capabilities: [], tokenBudget: null, until: null } });
    const task = await newTask(lea, { assigneeAgentIds: [mine.id] });
    expect((await mine.call("task_claim", { task_id: task.id })).error).toBe(true);
    expect((await admin.post(url(`/tasks/${task.id}/invitation`), { agentId: mine.id, accept: true })).statusCode).toBe(200);
    expect((await mine.call("task_claim", { task_id: task.id })).error).toBe(false);
    expect((await packOf(mine.call, task)).memory).toBeUndefined();
    expect((await list(mine.call)).total).toBe(0);
    expect((await mine.call("memory_write", { scope: "user", kind: "habit", title: "Told by Lea" })).text).toContain("[others_task]");
  });

  it("keeps a space's from those outside, and its writing for those who edit there", async () => {
    const claude = await agent(admin, "claude");
    const entry = await write(claude.call, { scope: "space", space_id: team, kind: "fact", title: "Deploys on Friday" });
    const herApp = await appOf(lea);
    expect((await list(herApp)).entries.map((e) => e.id)).toEqual([entry.id]);
    await admin.put(`/api/workspaces/${team}/members`, { userId: leaId, role: "viewer" });
    expect((await list(herApp)).total).toBe(1);
    expect((await lea.post("/api/memory", { scope: "space", spaceId: team, kind: "fact", title: "x" })).statusCode).toBe(403);
    expect((await lea.post("/api/memory", { scope: "project", projectId: project.id, kind: "fact", title: "x" })).statusCode).toBe(200);
    await admin.delete(`/api/workspaces/${team}/members/${leaId}`);
    expect((await lea.get("/api/memory")).json().entries).toEqual([]);
    expect((await lea.post("/api/memory", { scope: "project", projectId: project.id, kind: "fact", title: "x" })).statusCode).toBe(404);
    // A token of another space doesn't reach it, nor does a read-only one write.
    const other = (await admin.post("/api/workspaces", { name: "Other" })).json().workspace.id;
    expect((await list(await appOf(admin, { workspaceIds: [other] }))).total).toBe(0);
    expect((await (await appOf(admin, { readOnly: true }))("memory_list")).json().total).toBe(2);
    await expect((await appOf(admin, { readOnly: true }))("memory_write", { scope: "user", kind: "fact", title: "x" })).resolves.toMatchObject({ error: true });
  });

  it("replaces an entry without losing it, and says when something is there already", async () => {
    const [claude, agy] = [await agent(admin, "claude"), await agent(admin, "agy", "antigravity")];
    const where = { scope: "project", project_id: project.id, kind: "decision" };
    const first = await write(claude.call, { ...where, title: "Release every Monday", tags: ["release"] });
    const again = await agy.call("memory_write", { ...where, title: "release every monday" });
    expect(again.text).toContain("[memory_duplicate]");
    expect(again.text).toContain(first.id);
    expect((await list(agy.call)).total).toBe(1);

    // Not its own: replaced, never changed behind the other's back.
    expect((await agy.call("memory_write", { id: first.id, title: "Release every Friday" })).text).toContain("[not_yours]");
    const second = (
      await agy.call("memory_supersede", { id: first.id, title: "Release every Friday", body: "Carlos said so.", reason: "Mondays are full" })
    ).json().entry as MemoryEntry;
    expect(second).toMatchObject({ supersedesId: first.id, kind: "decision", tags: ["release"], projectId: project.id, sourceName: "agy" });
    expect(second.body).toContain("Mondays are full");
    expect((await claude.call("memory_supersede", { id: first.id, title: "x", body: "", reason: "x" })).text).toContain(second.id);
    const third = (await claude.call("memory_supersede", { id: second.id, title: "Release when ready", body: "", reason: "No fixed day" })).json()
      .entry as MemoryEntry;

    expect((await list(claude.call)).entries.map((e) => e.id)).toEqual([third.id]);
    for (const id of [first.id, second.id, third.id]) {
      const { history } = (await agy.call("memory_list", { history_of: id })).json() as { history: MemoryEntry[] };
      expect(history.map((e) => [e.title, e.status])).toEqual([
        ["Release when ready", "active"],
        ["Release every Friday", "superseded"],
        ["Release every Monday", "superseded"],
      ]);
    }
    // One of the middle deleted for good: the rest stays in one piece.
    expect((await agy.call("memory_delete", { id: second.id, permanent: true })).error).toBe(false);
    expect((await agy.call("memory_list", { history_of: third.id })).json().history).toHaveLength(2);
  });

  it("is removed by who wrote it or its person only, and written down", async () => {
    const [claude, agy, hers] = [await agent(admin, "claude"), await agent(admin, "agy", "antigravity"), await agent(lea, "lea-claude")];
    const shared = await write(claude.call, { scope: "project", project_id: project.id, kind: "fact", title: "Shared secret plan" });
    const own = await write(claude.call, { scope: "user", kind: "habit", title: "Private habit" });
    for (const { call } of [agy, hers]) expect((await call("memory_delete", { id: shared.id })).text).toContain("[not_yours]");
    expect((await lea.delete(`/api/memory/${shared.id}`)).statusCode).toBe(403);
    expect((await claude.call("memory_delete", { id: shared.id })).json().entry.status).toBe("archived");
    expect((await list(claude.call, { status: "archived" })).entries.map((e) => e.id)).toEqual([shared.id]);
    expect((await admin.delete(`/api/memory/${own.id}?permanent=1`)).statusCode).toBe(200);
    expect((await list(claude.call, { status: "all" })).total).toBe(1);
    // An owner of the space, over what others wrote there.
    const theirs = await write(hers.call, { scope: "project", project_id: project.id, kind: "fact", title: "Lea wrote this" });
    expect((await admin.delete(`/api/memory/${theirs.id}`)).statusCode).toBe(200);

    const { events } = (await admin.get("/api/admin/audit?category=content")).json() as {
      events: { action: string; target: { label: string | null }; details: Record<string, unknown> }[];
    };
    const about = (action: string) => events.filter((e) => e.action === action);
    expect(about("memory.archived").map((e) => [e.target.label, e.details.actor])).toEqual([
      ["Lea wrote this", "person"],
      ["Shared secret plan", "agent"],
    ]);
    // What is someone's own isn't named to administrators.
    expect(about("memory.deleted")).toMatchObject([{ target: { label: null }, details: { scope: "user", actor: "person" } }]);
  });

  it("outlives the project and the person who left, but for what was theirs", async () => {
    const hers = await agent(lea, "lea-claude");
    const decision = await write(hers.call, { scope: "project", project_id: project.id, kind: "decision", title: "Blue it is" });
    await write(hers.call, { scope: "user", kind: "habit", title: "Hers alone" });
    await admin.delete(url(`/projects/${project.id}`));
    const claude = await agent(admin, "claude");
    expect((await list(claude.call)).total).toBe(0);
    expect((await list(claude.call, { status: "archived" })).entries).toMatchObject([{ id: decision.id, projectId: null }]);
    app.db.$client.prepare("DELETE FROM users WHERE id = ?").run(leaId);
    expect(app.db.$client.prepare("SELECT title FROM memory_entries").all()).toEqual([{ title: "Blue it is" }]);
  });

  it("is read first by a conversation that joins, which signs what it writes, page after page", async () => {
    const call = await appOf(admin);
    const joined = (await call("agent_register", { name: "Talk", space_id: team })).json();
    expect(joined.next).toContain("memory_list");
    // Once it joined, it has to say who writes.
    expect((await call("memory_write", { scope: "user", kind: "habit", title: "x" })).text).toContain("[as_agent_required]");
    for (const title of ["One apple", "Two pears", "Three plums"])
      expect((await call("memory_write", { as_agent: joined.agent_id, scope: "space", kind: "fact", title })).json().entry.sourceName).toBe("Talk");
    const page = await list(call, { limit: 2 });
    expect(page).toMatchObject({ total: 3, nextOffset: 2 });
    expect(await list(call, { limit: 2, offset: 2 })).toMatchObject({ entries: [{ title: "One apple" }], nextOffset: null });
    // Its person changes it as well.
    expect((await call("memory_write", { as_agent: "me", id: page.entries[0]!.id, title: "Three prunes" })).json().entry.title).toBe("Three prunes");
  });
});
