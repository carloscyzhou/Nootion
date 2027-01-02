import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import type { AgentInfo, AgentInsights } from "@nootion/shared";
import { agentTasks, runnerQuotaSnapshots } from "../src/db/schema.js";
import { recordQuotaSnapshots } from "../src/agent-insights.js";
import { inviteUser, makeApp, setupAdmin, type Client } from "./helpers.js";

let app: FastifyInstance;
let alice: Client;
let bob: Client;
let spaceS: string;

beforeEach(async () => {
  app = await makeApp();
  alice = await setupAdmin(app);
  spaceS = (await alice.post("/api/workspaces", { name: "Space S" })).json().workspace.id as string;
  bob = await inviteUser(app, alice, { name: "Bob", email: "bob@example.com", password: "a-long-password-1" });
  const bobId = (await bob.get("/api/auth/me")).json().user.id as string;
  await alice.put(`/api/workspaces/${spaceS}/members`, { userId: bobId, role: "editor" });
});

afterEach(async () => {
  await app.close();
});

const url = (rest: string) => `/api/spaces/${spaceS}/agents${rest}`;

async function makeAgent(name: string) {
  const { token, agent } = (await alice.post(url("/tokens"), { name, kind: "claude-code" })).json() as { token: string; agent: AgentInfo };
  const api = async (method: "GET" | "POST", reqPath: string, payload?: object) => {
    const res = await app.inject({ method, url: reqPath, headers: { authorization: `Bearer ${token}` }, ...(payload ? { payload } : {}) });
    return { status: res.statusCode, json: () => res.json() };
  };
  await api("POST", "/api/agents/heartbeat", { status: "idle" });
  return { id: agent.id, identityId: agent.identityId, token, api };
}

describe("CLI insights", () => {
  it("records throttled quota snapshots and returns token, quota and heatmap series", async () => {
    const cli = await makeAgent("Grok");
    const plan = {
      at: new Date().toISOString(),
      windows: [{ name: "", minutes: 300, usedPercent: 20, resetsAt: new Date(Date.now() + 3600_000).toISOString() }],
    };
    expect((await cli.api("POST", "/api/agents/heartbeat", { plan })).status).toBe(200);
    expect((await cli.api("POST", "/api/agents/heartbeat", { plan })).status).toBe(200);
    const snaps = app.db.select().from(runnerQuotaSnapshots).where(eq(runnerQuotaSnapshots.agentId, cli.identityId)).all();
    expect(snaps).toHaveLength(1);
    expect(snaps[0]?.leftPercent).toBe(80);

    const task = (await alice.post(url("/tasks"), { title: "Use tokens", acceptanceCriteria: "- used", assigneeAgentIds: [cli.id] })).json().task as { id: string };
    app.db
      .update(agentTasks)
      .set({
        tokensUsed: 120,
        usageBy: { [cli.id]: { tokens: 120, costCents: 0, input: 80, output: 40 } },
        assigneeAgentId: cli.id,
        updatedAt: new Date(),
      })
      .where(eq(agentTasks.id, task.id))
      .run();

    const insights = (await alice.get(url(`/${cli.id}/insights?range=7d`))).json() as AgentInsights;
    expect(insights.range).toBe("7d");
    expect(insights.tokens).toHaveLength(7);
    expect(insights.tokens.some((p) => p.tokensUsed === 120 && p.inputTokens === 80 && p.outputTokens === 40)).toBe(true);
    expect(insights.quota).toHaveLength(1);
    expect(insights.quota[0]?.leftPercent).toBe(80);
    expect(insights.activity.length).toBeGreaterThanOrEqual(90);
    expect(insights.activity.some((d) => d.tokens === 120 && d.calls === 1)).toBe(true);

    const emptyQuota = (await alice.get(url(`/${cli.id}/insights?range=24h`))).json() as AgentInsights;
    expect(emptyQuota.tokens).toHaveLength(24);
  });

  it("returns an empty quota series when no snapshot exists, and refuses another editor", async () => {
    const cli = await makeAgent("Idle");
    const insights = (await alice.get(url(`/${cli.id}/insights?range=30d`))).json() as AgentInsights;
    expect(insights.quota).toEqual([]);
    expect(insights.tokens).toHaveLength(30);
    expect((await bob.get(url(`/${cli.id}/insights?range=7d`))).statusCode).toBe(403);
    expect((await alice.get(url(`/${cli.id}/insights?range=1y`))).statusCode).toBe(400);
  });

  it("skips a snapshot when remaining percent is unchanged inside the throttle window", async () => {
    const cli = await makeAgent("Throttle");
    const now = new Date("2027-01-02T00:00:00.000Z");
    const plan = { at: now.toISOString(), windows: [{ name: "opus", minutes: 10080, usedPercent: 10, resetsAt: "2027-01-09T00:00:00.000Z" }] };
    recordQuotaSnapshots(app.db, cli.identityId, plan, "acct", now);
    recordQuotaSnapshots(app.db, cli.identityId, plan, "acct", new Date(now.getTime() + 60_000));
    expect(app.db.select().from(runnerQuotaSnapshots).where(eq(runnerQuotaSnapshots.agentId, cli.identityId)).all()).toHaveLength(1);
    recordQuotaSnapshots(
      app.db,
      cli.identityId,
      { ...plan, windows: [{ ...plan.windows[0]!, usedPercent: 40 }] },
      "acct",
      new Date(now.getTime() + 120_000),
    );
    expect(app.db.select().from(runnerQuotaSnapshots).where(eq(runnerQuotaSnapshots.agentId, cli.identityId)).all()).toHaveLength(2);
  });
});
