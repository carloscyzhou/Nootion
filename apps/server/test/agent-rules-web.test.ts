import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentRulesSnapshot } from "@nootion/shared";
import { spaceAgentSettings, users } from "../src/db/schema.js";
import { inviteUser, makeApp, setupAdmin, type Client } from "./helpers.js";

let app: FastifyInstance;
let alice: Client;
let bobViewer: Client;
let spaceS: string;

beforeEach(async () => {
  app = await makeApp();
  alice = await setupAdmin(app);
  spaceS = (await alice.post("/api/workspaces", { name: "Space S" })).json().workspace.id as string;
  bobViewer = await inviteUser(app, alice, { name: "Bob Viewer", email: "bob-rules@example.com", password: "a-long-password-1" });
  const bobId = (await bobViewer.get("/api/auth/me")).json().user.id as string;
  await alice.put(`/api/workspaces/${spaceS}/members`, { userId: bobId, role: "viewer" });
});

afterEach(async () => {
  await app.close();
});

const url = (rest: string) => `/api/spaces/${spaceS}/agents${rest}`;

describe("web rules read/write, versions, and leftover space rules", () => {
  it("lets the page read and replace global and project rules, then read them back", async () => {
    const proj = (await alice.post(url("/projects"), { name: "Alpha", rules: "# Alpha\n- Use Vitest." })).json().project as {
      id: string;
      rulesVersion: number;
    };

    const global0 = (await alice.get(url("/rules?scope=global"))).json() as AgentRulesSnapshot;
    expect(global0.scope).toBe("global");
    expect(global0.canEdit).toBe(true);

    const savedGlobal = await alice.post(url("/rules"), {
      scope: "global",
      mode: "replace",
      content: "- Keep PRs small.",
      expectedVersion: global0.version,
      source: { kind: "web" },
    });
    expect(savedGlobal.statusCode).toBe(200);
    const global1 = (await alice.get(url("/rules?scope=global"))).json() as AgentRulesSnapshot;
    expect(global1.rules).toBe("- Keep PRs small.");
    expect(global1.version).toBe(global0.version + 1);

    const project0 = (await alice.get(url(`/rules?scope=project&projectId=${proj.id}`))).json() as AgentRulesSnapshot;
    expect(project0.rules).toContain("Use Vitest.");
    const savedProject = await alice.post(url("/rules"), {
      scope: "project",
      projectId: proj.id,
      mode: "replace",
      content: "- Use Jest.",
      expectedVersion: project0.version,
      source: { kind: "web" },
    });
    expect(savedProject.statusCode).toBe(200);
    const project1 = (await alice.get(url(`/rules?scope=project&projectId=${proj.id}`))).json() as AgentRulesSnapshot;
    expect(project1.rules).toBe("- Use Jest.");
    expect(project1.version).toBe(project0.version + 1);

    const stale = await alice.post(url("/rules"), {
      scope: "global",
      mode: "replace",
      content: "- stale",
      expectedVersion: global0.version,
      source: { kind: "web" },
    });
    expect(stale.statusCode).toBe(409);

    const history = (await alice.get(url("/rules/history?scope=global"))).json() as { versions: { version: number; sourceKind: string }[] };
    expect(history.versions[0]?.version).toBe(global1.version);
    expect(history.versions[0]?.sourceKind).toBe("web");
  });

  it("copies leftover space rules onto the person once, and keeps later personal rules", async () => {
    const aliceId = (await alice.get("/api/auth/me")).json().user.id as string;
    await alice.get(url("/settings"));
    app.db.update(users).set({ agentRules: "", agentRulesVersion: 1, agentRulesUpdatedAt: null }).where(eq(users.id, aliceId)).run();
    app.db
      .update(spaceAgentSettings)
      .set({ rules: "Legacy space rule.", rulesVersion: 4 })
      .where(eq(spaceAgentSettings.spaceId, spaceS))
      .run();

    const copied = (await alice.get(url("/rules?scope=global"))).json() as AgentRulesSnapshot;
    expect(copied.rules).toBe("Legacy space rule.");
    expect(copied.version).toBe(4);
    expect((await alice.get(url("/settings"))).json().settings.rules).toBe("Legacy space rule.");

    await alice.post(url("/rules"), {
      scope: "global",
      mode: "replace",
      content: "Personal rule.",
      expectedVersion: copied.version,
      source: { kind: "web" },
    });
    app.db.update(spaceAgentSettings).set({ rules: "Should not override." }).where(eq(spaceAgentSettings.spaceId, spaceS)).run();
    expect(((await alice.get(url("/rules?scope=global"))).json() as AgentRulesSnapshot).rules).toBe("Personal rule.");
  });

  it("keeps global rules empty once the person clears them, though old space rules remain", async () => {
    const aliceId = (await alice.get("/api/auth/me")).json().user.id as string;
    await alice.get(url("/settings"));
    app.db.update(users).set({ agentRules: "", agentRulesVersion: 1, agentRulesUpdatedAt: null }).where(eq(users.id, aliceId)).run();
    app.db.update(spaceAgentSettings).set({ rules: "Legacy space rule.", rulesVersion: 4 }).where(eq(spaceAgentSettings.spaceId, spaceS)).run();
    const copied = (await alice.get(url("/rules?scope=global"))).json() as AgentRulesSnapshot;
    const cleared = await alice.post(url("/rules"), { scope: "global", mode: "replace", content: "", expectedVersion: copied.version, source: { kind: "web" } });
    expect(cleared.statusCode).toBe(200);
    const after = (await alice.get(url("/rules?scope=global"))).json() as AgentRulesSnapshot;
    expect(after.rules).toBe("");
    expect(after.version).toBe(copied.version + 1);
    expect((await alice.get(url("/settings"))).json().settings.rules).toBe("");
  });

  it("refuses a viewer writing rules and does not change another person's rules", async () => {
    await alice.post(url("/rules"), {
      scope: "global",
      mode: "replace",
      content: "Alice only.",
      source: { kind: "web" },
    });
    const denied = await bobViewer.post(url("/rules"), {
      scope: "global",
      mode: "replace",
      content: "Bob overwrite.",
      source: { kind: "web" },
    });
    expect(denied.statusCode).toBe(403);
    expect(((await alice.get(url("/rules?scope=global"))).json() as AgentRulesSnapshot).rules).toBe("Alice only.");
    const bobRead = (await bobViewer.get(url("/rules?scope=global"))).json() as AgentRulesSnapshot;
    expect(bobRead.canEdit).toBe(false);
    expect(bobRead.rules).not.toBe("Alice only.");
  });
});
