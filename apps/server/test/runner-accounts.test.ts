import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { agentEvents, agentTasks } from "../src/db/schema.js";
import { Client, makeApp, setupAdmin } from "./helpers.js";

let app: FastifyInstance;
let admin: Client;
let spaceId: string;

beforeEach(async () => {
  app = await makeApp();
  admin = await setupAdmin(app);
  spaceId = await admin.personalWorkspace();
});

afterEach(async () => {
  await app.close();
});

async function createAgent(name: string, kind: string) {
  const res = await admin.post(`/api/spaces/${spaceId}/agents/tokens`, { name, kind });
  expect(res.statusCode).toBe(200);
  return res.json() as { token: string; agent: { id: string; name: string } };
}

describe("Runner multi-account server sync, sanitization, consistency & audit", () => {
  it("syncs sanitized account state, strips/redacts secrets, and supports server-side start/stop/delete with audit trail", async () => {
    const a = await createAgent("claude-work", "claude-code");
    const b = await createAgent("agy-alt", "antigravity");

    // Sync account A (intentionally including disallowed secret keys & secret-like text in reason to verify stripping/redaction).
    const syncA = await app.inject({
      method: "POST",
      url: "/api/agents/runner-accounts/sync",
      headers: { authorization: `Bearer ${a.token}` },
      payload: {
        accountId: "claude-work",
        label: "Claude Work",
        kind: "claude-code",
        machine: "mac-mini",
        agentId: a.agent.id,
        enabled: true,
        state: "online",
        maskedHandle: "claude-code · ca***s@company.com",
        fingerprint: "1122334455667788",
        quota: { state: "low", reason: "Bearer sk-ant-secret1234567890 low", resetsAt: "2026-12-30T05:00:00.000Z" },
        token: "nta_must_be_stripped",
        password: "plaintext-password",
      },
    });
    expect(syncA.statusCode).toBe(200);
    const bodyA = syncA.json();
    expect(bodyA.desiredAction).toBeNull();
    expect(bodyA.account.accountId).toBe("claude-work");
    expect(bodyA.account.maskedHandle).toBe("claude-code · ca***s@company.com");
    expect(bodyA.account.quota.reason).not.toContain("sk-ant-secret1234567890");
    expect(JSON.stringify(bodyA)).not.toContain("nta_must_be_stripped");
    expect(JSON.stringify(bodyA)).not.toContain("plaintext-password");

    // Sync account B on the same machine.
    const syncB = await app.inject({
      method: "POST",
      url: "/api/agents/runner-accounts/sync",
      headers: { authorization: `Bearer ${b.token}` },
      payload: {
        accountId: "agy-alt",
        label: "Agy Alt",
        kind: "antigravity",
        machine: "mac-mini",
        agentId: b.agent.id,
        enabled: true,
        state: "busy",
        maskedHandle: "antigravity · al***t@gmail.com",
        fingerprint: "8877665544332211",
      },
    });
    expect(syncB.statusCode).toBe(200);

    // Server readback lists both accounts with sanitized data only.
    const list1 = await admin.get(`/api/spaces/${spaceId}/agents/runner-accounts`);
    expect(list1.statusCode).toBe(200);
    const accounts1 = list1.json().accounts as { id: string; accountId: string; enabled: boolean; state: string }[];
    expect(accounts1.map((x) => x.accountId)).toEqual(["agy-alt", "claude-work"]);
    const rowA = accounts1.find((x) => x.accountId === "claude-work")!;
    const rowB = accounts1.find((x) => x.accountId === "agy-alt")!;

    // Stop account A from server -> pauses account A and its linked agent, does NOT touch account B, writes audit log.
    const stopRes = await admin.post(`/api/spaces/${spaceId}/agents/runner-accounts/${rowA.id}/action`, { action: "stop" });
    expect(stopRes.statusCode).toBe(200);
    expect(stopRes.json().account.enabled).toBe(false);
    expect(stopRes.json().account.state).toBe("paused");
    expect(stopRes.json().account.desiredAction).toBe("pause");

    // Next sync from A while still enabled=true receives desiredAction="pause" so local runner reconciles.
    const reconcilePause = await app.inject({
      method: "POST",
      url: "/api/agents/runner-accounts/sync",
      headers: { authorization: `Bearer ${a.token}` },
      payload: { accountId: "claude-work", label: "Claude Work", kind: "claude-code", machine: "mac-mini", enabled: true, state: "online" },
    });
    expect(reconcilePause.json().desiredAction).toBe("pause");

    // Once A reports enabled=false, desiredAction clears.
    const ackPause = await app.inject({
      method: "POST",
      url: "/api/agents/runner-accounts/sync",
      headers: { authorization: `Bearer ${a.token}` },
      payload: { accountId: "claude-work", label: "Claude Work", kind: "claude-code", machine: "mac-mini", enabled: false, state: "paused" },
    });
    expect(ackPause.json().desiredAction).toBeNull();

    // Resume account A.
    const startRes = await admin.post(`/api/spaces/${spaceId}/agents/runner-accounts/${rowA.id}/action`, { action: "start" });
    expect(startRes.statusCode).toBe(200);
    expect(startRes.json().account.enabled).toBe(true);
    expect(startRes.json().account.desiredAction).toBe("resume");

    const blocked = await admin.post(`/api/spaces/${spaceId}/agents/runner-accounts/${rowA.id}/action`, { action: "delete" });
    expect(blocked.statusCode).toBe(409);

    await admin.post(`/api/spaces/${spaceId}/agents/runner-accounts/${rowA.id}/action`, { action: "stop" });
    // Delete account A -> soft-deleted on server, still listed as a disconnected record, B remains online & untouched.
    const delRes = await admin.post(`/api/spaces/${spaceId}/agents/runner-accounts/${rowA.id}/action`, {
      action: "delete",
      clearLocalConfig: false,
    });
    expect(delRes.statusCode).toBe(200);
    expect(delRes.json().account.state).toBe("stopped");
    expect(delRes.json().account.deletedAt).toBeTruthy();

    const list2 = await admin.get(`/api/spaces/${spaceId}/agents/runner-accounts`);
    const listed = list2.json().accounts as { id: string; deletedAt: string | null }[];
    expect(listed.some((x) => x.id === rowB.id && !x.deletedAt)).toBe(true);
    expect(listed.find((x) => x.id === rowA.id)?.deletedAt).toBeTruthy();

    // Verify audit events were recorded for sync, pause, resume, and delete.
    const events = app.db.select().from(agentEvents).where(eq(agentEvents.spaceId, spaceId)).all();
    const types = events.map((e) => e.eventType);
    expect(types).toContain("runner_account_synced");
    expect(types).toContain("runner_account_paused");
    expect(types).toContain("runner_account_resumed");
    expect(types).toContain("runner_account_deleted");
  });

  it("clears leftover subscription windows when an account is synced as an API-key login", async () => {
    const agent = await createAgent("codex-key", "codex");
    const first = await app.inject({
      method: "POST",
      url: "/api/agents/runner-accounts/sync",
      headers: { authorization: `Bearer ${agent.token}` },
      payload: {
        accountId: "codex-key",
        label: "codex-key",
        kind: "codex",
        machine: "mac-mini",
        agentId: agent.agent.id,
        enabled: true,
        state: "online",
        maskedHandle: "codex · ca***s@gmail.com",
        fingerprint: "aabbccddeeff0011",
        plan: { at: new Date().toISOString(), windows: [{ name: "", minutes: 10080, usedPercent: 87, resetsAt: "2027-01-06T00:02:00.000Z" }] },
      },
    });
    expect(first.statusCode).toBe(200);
    expect(first.json().account.plan.windows).toHaveLength(1);

    const keyed = await app.inject({
      method: "POST",
      url: "/api/agents/runner-accounts/sync",
      headers: { authorization: `Bearer ${agent.token}` },
      payload: {
        accountId: "codex-key",
        label: "key · ****2004",
        kind: "codex",
        machine: "mac-mini",
        agentId: agent.agent.id,
        enabled: true,
        state: "online",
        maskedHandle: "codex · key · ****2004",
        fingerprint: "aabbccddeeff0011",
        plan: null,
      },
    });
    expect(keyed.statusCode).toBe(200);
    expect(keyed.json().account.plan).toBeNull();
    const listed = (await admin.get(`/api/spaces/${spaceId}/agents/runner-accounts`)).json().accounts as { accountId: string; plan: { windows?: unknown[] } | null }[];
    expect(listed.find((row) => row.accountId === "codex-key")?.plan).toBeNull();
  });

  it("keeps agentId null when a main runner syncs an unlinked local account so deleting it does not revoke the caller agent", async () => {
    const main = await createAgent("claude-macmini", "claude-code");
    const sync = await app.inject({
      method: "POST",
      url: "/api/agents/runner-accounts/sync",
      headers: { authorization: `Bearer ${main.token}` },
      payload: {
        accountId: "antigravity-work",
        label: "work",
        kind: "antigravity",
        machine: "mac-mini",
        agentId: null,
        enabled: true,
        state: "stopped",
      },
    });
    expect(sync.statusCode).toBe(200);
    expect(sync.json().account.agentId).toBeNull();
    const list = await admin.get(`/api/spaces/${spaceId}/agents/runner-accounts`);
    expect(list.statusCode).toBe(200);
    expect(list.json().accounts).not.toContainEqual(expect.objectContaining({ accountId: "antigravity-work" }));

    const rowId = sync.json().account.id as string;
    const del = await admin.post(`/api/spaces/${spaceId}/agents/runner-accounts/${rowId}/action`, { action: "delete" });
    expect(del.statusCode).toBe(200);

    // Caller agent must remain active and unrevoked.
    const whoami = await app.inject({
      method: "GET",
      url: "/api/agents/whoami",
      headers: { authorization: `Bearer ${main.token}` },
    });
    expect(whoami.statusCode).toBe(200);
    expect(whoami.json().agent.paused).toBe(false);
  });

  it("deduplicates synced accounts on the same machine sharing the same kind and fingerprint", async () => {
    const main = await createAgent("agy-macmini", "antigravity");
    const hostBeat = await app.inject({
      method: "POST",
      url: "/api/agents/heartbeat",
      headers: { authorization: `Bearer ${main.token}` },
      payload: {
        status: "idle",
        plan: { at: new Date().toISOString(), windows: [], account: { fingerprint: "hostfp0123456789", label: "antigravity · host" } },
      },
    });
    expect(hostBeat.statusCode).toBe(200);
    const first = await app.inject({
      method: "POST",
      url: "/api/agents/runner-accounts/sync",
      headers: { authorization: `Bearer ${main.token}` },
      payload: {
        accountId: "antigravity-work",
        label: "work",
        kind: "antigravity",
        machine: "mac-mini",
        agentId: null,
        enabled: true,
        state: "stopped",
        maskedHandle: "antigravity · zh***6@gmail.com",
        fingerprint: "abcdef0123456789",
      },
    });
    expect(first.statusCode).toBe(200);

    const dup = await app.inject({
      method: "POST",
      url: "/api/agents/runner-accounts/sync",
      headers: { authorization: `Bearer ${main.token}` },
      payload: {
        accountId: "antigravity-work-2",
        label: "work-dup",
        kind: "antigravity",
        machine: "mac-mini",
        agentId: null,
        enabled: true,
        state: "online",
        maskedHandle: "antigravity · zh***6@gmail.com",
        fingerprint: "abcdef0123456789",
      },
    });
    expect(dup.statusCode).toBe(200);
    expect(dup.json().account.id).toBe(first.json().account.id);

    const list = await admin.get(`/api/spaces/${spaceId}/agents/runner-accounts`);
    expect(list.json().accounts).toEqual([
      expect.objectContaining({ environment: "host", agentId: main.agent.id }),
      expect.objectContaining({ environment: "isolated", id: first.json().account.id }),
    ]);
  });

  it("revives a previously soft-deleted runner account when a brand-new active agent reconnects with the same accountId", async () => {
    const oldAgent = await createAgent("work-old", "antigravity");
    const first = await app.inject({
      method: "POST",
      url: "/api/agents/runner-accounts/sync",
      headers: { authorization: `Bearer ${oldAgent.token}` },
      payload: {
        accountId: "antigravity-work",
        label: "work",
        kind: "antigravity",
        machine: "mac-mini",
        agentId: oldAgent.agent.id,
        enabled: true,
        state: "online",
      },
    });
    expect(first.statusCode).toBe(200);
    const rowId = first.json().account.id as string;

    await admin.post(`/api/spaces/${spaceId}/agents/runner-accounts/${rowId}/action`, { action: "stop" });
    // Delete old account -> soft-deleted, old agent gets desiredAction="delete".
    const del = await admin.post(`/api/spaces/${spaceId}/agents/runner-accounts/${rowId}/action`, { action: "delete" });
    expect(del.statusCode).toBe(200);

    // User re-logs in and connects a brand-new agent with the same accountId.
    const freshAgent = await createAgent("work", "antigravity");
    const revived = await app.inject({
      method: "POST",
      url: "/api/agents/runner-accounts/sync",
      headers: { authorization: `Bearer ${freshAgent.token}` },
      payload: {
        accountId: "antigravity-work",
        label: "work",
        kind: "antigravity",
        machine: "mac-mini",
        agentId: freshAgent.agent.id,
        enabled: true,
        state: "online",
      },
    });
    expect(revived.statusCode).toBe(200);
    expect(revived.json().desiredAction).toBeNull();
    expect(revived.json().account.deletedAt).toBeNull();
    expect(revived.json().account.agentId).toBe(freshAgent.agent.id);
    expect(revived.json().account.state).toBe("online");
  });

  it("lists one live row when host and isolated accounts share the same CLI fingerprint", async () => {
    const main = await createAgent("claude-host", "claude-code");
    const isolated = await createAgent("claude-iso", "claude-code");
    await app.inject({
      method: "POST",
      url: "/api/agents/runner-accounts/sync",
      headers: { authorization: `Bearer ${main.token}` },
      payload: {
        accountId: "host-claude-code",
        label: "claude-host",
        kind: "claude-code",
        environment: "host",
        machine: "mac-mini",
        agentId: main.agent.id,
        enabled: true,
        state: "online",
        fingerprint: "samefp0123456789",
        maskedHandle: "claude-code · ca***y@icloud.com",
      },
    });
    await app.inject({
      method: "POST",
      url: "/api/agents/runner-accounts/sync",
      headers: { authorization: `Bearer ${isolated.token}` },
      payload: {
        accountId: "claude-code-ca-y-icloud-com",
        label: "ca***y@icloud.com",
        kind: "claude-code",
        environment: "isolated",
        machine: "mac-mini",
        agentId: isolated.agent.id,
        enabled: true,
        state: "online",
        fingerprint: "samefp0123456789",
        maskedHandle: "claude-code · ca***y@icloud.com",
      },
    });
    const list = await admin.get(`/api/spaces/${spaceId}/agents/runner-accounts`);
    const live = (list.json().accounts as { fingerprint: string | null; deletedAt: string | null }[]).filter((row) => !row.deletedAt && row.fingerprint === "samefp0123456789");
    expect(live).toHaveLength(1);
  });

  it("renames a revoked agent so a later login can reuse the old name", async () => {
    const created = await createAgent("old-cli", "claude-code");
    const sync = await app.inject({
      method: "POST",
      url: "/api/agents/runner-accounts/sync",
      headers: { authorization: `Bearer ${created.token}` },
      payload: {
        accountId: "old-cli",
        label: "Old CLI",
        kind: "claude-code",
        machine: "mac-mini",
        agentId: created.agent.id,
        enabled: true,
        state: "online",
        maskedHandle: "claude-code · ol***d@example.com",
        fingerprint: "revokedrename0001",
      },
    });
    expect(sync.statusCode).toBe(200);
    expect((await admin.delete(`/api/spaces/${spaceId}/agents/${created.agent.id}/token`)).statusCode).toBeLessThan(300);

    const renamed = await admin.patch(`/api/spaces/${spaceId}/agents/${created.agent.id}`, { name: "freed-name" });
    expect(renamed.statusCode).toBe(200);
    expect(renamed.json().agent.name).toBe("freed-name");

    const listed = (await admin.get(`/api/spaces/${spaceId}/agents?includeRevoked=1`)).json().agents as { id: string; name: string; revokedAt: string | null }[];
    expect(listed.find((agent) => agent.id === created.agent.id)).toMatchObject({ name: "freed-name" });
    expect(listed.find((agent) => agent.id === created.agent.id)?.revokedAt).toBeTruthy();

    const accounts = (await admin.get(`/api/spaces/${spaceId}/agents/runner-accounts`)).json().accounts as { fingerprint: string | null; agentName: string | null; label: string }[];
    const removed = accounts.find((account) => account.fingerprint === "revokedrename0001");
    expect(removed?.agentName || removed?.label).toBe("freed-name");
  });

  it("permanently hides a removed account without dropping the agent record", async () => {
    const created = await createAgent("purge-cli", "claude-code");
    const sync = await app.inject({
      method: "POST",
      url: "/api/agents/runner-accounts/sync",
      headers: { authorization: `Bearer ${created.token}` },
      payload: {
        accountId: "purge-cli",
        label: "Purge CLI",
        kind: "claude-code",
        machine: "mac-mini",
        agentId: created.agent.id,
        enabled: true,
        state: "online",
        maskedHandle: "claude-code · pu***e@example.com",
        fingerprint: "purgefingerprint01",
      },
    });
    expect(sync.statusCode).toBe(200);
    const live = (await admin.get(`/api/spaces/${spaceId}/agents/runner-accounts`)).json().accounts as { id: string; fingerprint: string | null }[];
    const row = live.find((account) => account.fingerprint === "purgefingerprint01");
    expect(row?.id).toBeTruthy();
    expect((await admin.post(`/api/spaces/${spaceId}/agents/runner-accounts/${row!.id}/action`, { action: "stop" })).statusCode).toBe(200);
    expect((await admin.post(`/api/spaces/${spaceId}/agents/runner-accounts/${row!.id}/action`, { action: "delete", clearLocalConfig: false })).statusCode).toBe(200);
    const listed = (await admin.get(`/api/spaces/${spaceId}/agents/runner-accounts`)).json().accounts as { id: string; fingerprint: string | null; deletedAt: string | null }[];
    const removed = listed.find((account) => account.fingerprint === "purgefingerprint01");
    expect(removed?.deletedAt).toBeTruthy();

    const purged = await admin.post(`/api/spaces/${spaceId}/agents/runner-accounts/${removed!.id}/action`, { action: "purge" });
    expect(purged.statusCode).toBe(200);
    const after = (await admin.get(`/api/spaces/${spaceId}/agents/runner-accounts`)).json().accounts as { fingerprint: string | null }[];
    expect(after.some((account) => account.fingerprint === "purgefingerprint01")).toBe(false);

    const kept = (await admin.get(`/api/spaces/${spaceId}/agents?includeRevoked=1`)).json().agents as { id: string; name: string }[];
    expect(kept.find((agent) => agent.id === created.agent.id)?.name).toBe("purge-cli");
  });

  it("lists a disconnected agent without an account label only when it worked", async () => {
    const worked = await createAgent("agy-worked", "antigravity");
    const idle = await createAgent("agy-idle", "antigravity");
    const task = await admin.post(`/api/spaces/${spaceId}/agents/tasks`, { title: "Job", acceptanceCriteria: "- ok" });
    expect(task.statusCode).toBeLessThan(300);
    app.db.update(agentTasks).set({ assigneeAgentId: worked.agent.id }).where(eq(agentTasks.id, task.json().task.id)).run();
    for (const one of [worked, idle]) expect((await admin.delete(`/api/spaces/${spaceId}/agents/${one.agent.id}/token`)).statusCode).toBe(200);

    const gone = ((await admin.get(`/api/spaces/${spaceId}/agents/runner-accounts`)).json().accounts as { agentName: string; deletedAt: string | null; desiredAction: string | null }[]).filter((row) => row.deletedAt);
    expect(gone.map((row) => row.agentName)).toEqual(["agy-worked"]);
    expect(gone[0]!.desiredAction).toBeNull();
  });

  it("shows a disconnected agent's synced account as disconnected, not as live, and lets it be purged", async () => {
    const created = await createAgent("agy-synced", "antigravity");
    await app.inject({
      method: "POST",
      url: "/api/agents/runner-accounts/sync",
      headers: { authorization: `Bearer ${created.token}` },
      payload: { accountId: "agy", label: "Agy", kind: "antigravity", machine: "mac-mini", agentId: created.agent.id, enabled: true, state: "online", maskedHandle: "antigravity · a***b@example.com", fingerprint: "agyfingerprint0001" },
    });
    await admin.delete(`/api/spaces/${spaceId}/agents/${created.agent.id}/token`);
    const list = async () => (await admin.get(`/api/spaces/${spaceId}/agents/runner-accounts`)).json().accounts as { id: string; state: string; deletedAt: string | null }[];
    const rows = await list();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ state: "stopped", deletedAt: expect.any(String) });
    expect((await admin.post(`/api/spaces/${spaceId}/agents/runner-accounts/${rows[0]!.id}/action`, { action: "purge" })).statusCode).toBe(200);
    expect(await list()).toHaveLength(0);
  });
});
