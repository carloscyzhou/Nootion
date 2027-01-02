import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { chosenModel, modelCatalog, modelToRun, type AgentInfo, type AgentTaskInfo, type TaskPlan } from "@nootion/shared";
import { readPlan } from "../src/agent-plans.js";
import { type Client, makeApp, setupAdmin } from "./helpers.js";

describe("the models of a command line", () => {
  const known = ["gemini-4-carbon-low", "gemini-4-carbon-high", "claude-opus-5-6"];
  it("are listed once, with how hard they think apart, and put together again to run", () => {
    const tuning = modelCatalog("antigravity", { model: true, efforts: [], models: known.map((id) => ({ id })) } as never, known as never)!;
    const carbon = tuning.models.filter((m) => m.id.includes("carbon"));
    expect(carbon).toHaveLength(1);
    expect(modelToRun(tuning, carbon[0]!.id, "high")).toMatchObject({ model: "gemini-4-carbon-high" });
    expect(chosenModel({ model: "gemini-4-carbon-high", effort: "", tuning })).toEqual({ model: carbon[0]!.id, effort: "high" });
  });
});

describe("a plan an agent answered with", () => {
  const agents = [{ id: "a", name: "ann" }];
  it("is read out of what stands around it, without what isn't there", () => {
    const said =
      'Here:\n```json\n{"tasks":[{"title":"One","acceptance":["x","- y"],"assignee":"@ann","depends_on":[2]},{"title":"Two","assignee":"nobody","depends_on":[1,2,9],"pages":["p","q"]}]}\n```';
    expect(readPlan(said, agents, ["p"])).toEqual([
      { title: "One", description: "", acceptanceCriteria: "- [ ] x\n- [ ] y", assigneeAgentIds: ["a"], dependsOn: [], relatedPageIds: [] },
      { title: "Two", description: "", acceptanceCriteria: "", assigneeAgentIds: [], dependsOn: [0], relatedPageIds: ["p"] },
    ]);
  });
  it("is none when it says something else", () => {
    for (const said of ["Got it.", "{}", '{"tasks":[]}', '{"tasks":[{"title":""}]}', '{"tasks":[null]}']) expect(readPlan(said, agents)).toBeNull();
  });
});

describe("work told in a few sentences", () => {
  let app: FastifyInstance;
  let admin: Client;
  let team: string;
  beforeEach(async () => {
    app = await makeApp();
    admin = await setupAdmin(app);
    team = (await admin.post("/api/workspaces", { name: "Team" })).json().workspace.id;
  });
  afterEach(() => app.close());
  const url = (rest: string) => `/api/spaces/${team}/agents${rest}`;

  it("is cut by an agent that is there, and becomes tasks once agreed to", async () => {
    expect((await admin.post(url("/plans"), { text: "Do it" })).json()).toMatchObject({ error: "no_coordinator" });

    const made = (await admin.post(url("/tokens"), { name: "ann", kind: "claude-code" })).json();
    const agent = { authorization: `Bearer ${made.token}` };
    await app.inject({ method: "POST", url: "/api/agents/register", headers: agent, payload: { spaceId: team } });
    const ann = ((await admin.get(url(""))).json().agents as AgentInfo[]).find((a) => a.name === "ann")!;

    const { plan } = (await admin.post(url("/plans"), { text: "@ann do it", agentIds: [ann.id] })).json() as { plan: TaskPlan };
    expect(plan).toMatchObject({ state: "waiting", coordinator: "ann" });
    // Told among messages of its own: no feed shows it.
    expect((await admin.get(url("/messages/thread?withTasks=1"))).json().messages).toEqual([]);

    const inbox = (await app.inject({ url: url("/messages/inbox"), headers: agent })).json().messages as { id: string; mentions: string[] }[];
    expect(inbox).toHaveLength(1);
    const body = JSON.stringify({
      tasks: [
        { title: "A", acceptance: ["a"], assignee: "ann", independent_delivery: "An API endpoint", split_benefit: "Can verify its response directly" },
        { title: "B", acceptance: ["b"], depends_on: [1], independent_delivery: "An integration guide", split_benefit: "Can review separately from implementation" },
      ],
    });
    await app.inject({ method: "POST", url: url("/messages"), headers: agent, payload: { replyToId: inbox[0]!.id, body } });
    const ready = (await admin.get(url(`/plans/${plan.id}`))).json().plan as TaskPlan;
    expect(ready).toMatchObject({
      state: "ready",
      tasks: [
        { title: "A", assigneeAgentIds: [ann.id] },
        { title: "B", dependsOn: [0] },
      ],
    });
    // It only proposed: nothing is made yet, and it can't make them this way itself.
    expect((await admin.get(url("/tasks"))).json().tasks).toEqual([]);
    expect((await app.inject({ method: "POST", url: url("/tasks/planned"), headers: agent, payload: { tasks: ready.tasks } })).statusCode).toBe(403);

    const create = async (tasks: unknown[]) => admin.post(url("/tasks/planned"), { key: plan.id, tasks });
    const incomplete = await create([ready.tasks[0], { ...ready.tasks[1], splitBenefit: "" }]);
    expect(incomplete.json()).toMatchObject({ error: "task_split_needs_decision" });
    expect((await admin.get(url("/tasks"))).json().tasks).toEqual([]);
    // The button under the proposal is the person's word, also when the agent gave no reasons.
    const approved = await admin.post(url("/tasks/planned"), { splitApproved: true, tasks: ready.tasks.map((x) => ({ ...x, independentDelivery: undefined, splitBenefit: undefined })) });
    expect(approved.json().tasks).toHaveLength(2);
    const { tasks } = (await create(ready.tasks)).json() as { tasks: AgentTaskInfo[] };
    expect(tasks[1]!.dependsOn).toEqual([tasks[0]!.id]);
    // Sent twice, made once; and all of them or none.
    await create(ready.tasks);
    expect(
      (await admin.post(url("/tasks/planned"), { tasks: [ready.tasks[0], { ...ready.tasks[1], relatedPageIds: ["none"] }] })).statusCode,
    ).toBeGreaterThanOrEqual(400);
    expect((await admin.get(url("/tasks"))).json().tasks).toHaveLength(4);
  });
});
