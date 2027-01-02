import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";

let app: FastifyInstance;
let owner: Client;
let teammate: Client;
let sharedSpaceId: string;

beforeEach(async () => {
  app = await makeApp();
  owner = await setupAdmin(app);
  teammate = await inviteUser(app, owner, { email: "teammate@example.com", name: "Teammate", password: "teammate-password-123" });
  const created = await owner.post("/api/workspaces", { name: "Shared Team" });
  expect([200, 201]).toContain(created.statusCode);
  sharedSpaceId = created.json().workspace.id as string;
  const memberRes = await owner.put(`/api/workspaces/${sharedSpaceId}/members`, {
    userId: await teammate.id(),
    role: "editor",
  });
  expect(memberRes.statusCode).toBe(200);
});

afterEach(async () => {
  await app.close();
});

async function bindOwnerRunner(machine = "mac-mini-owner") {
  const create = await owner.post("/api/runner-control/bind-codes", { name: "My Mac Mini" });
  expect(create.statusCode).toBe(200);
  const binding = create.json().binding as { id: string; command: string; windowsCommand: string; status: string };
  expect(binding.status).toBe("waiting");
  const codeMatch = binding.command.match(/\/api\/runner\/bind\/([A-Z2-9]{20})\b/);
  expect(codeMatch?.[1]).toBeTruthy();
  const code = codeMatch![1]!;

  // Script endpoints serve bootstrap scripts without user auth.
  const sh = await app.inject({ method: "GET", url: `/api/runner/bind/${code}` });
  expect(sh.statusCode).toBe(200);
  expect(sh.body).toContain(`bind --url`);
  const ps1 = await app.inject({ method: "GET", url: `/api/runner/bind/${code}.ps1` });
  expect(ps1.statusCode).toBe(200);
  expect(ps1.body).toContain(`bind --url`);

  const redeem = await app.inject({
    method: "POST",
    url: "/api/runner/bind",
    payload: {
      code,
      machine,
      platform: "darwin",
      arch: "arm64",
      runnerVersion: "abc12345",
      cliTools: [
        {
          kind: "claude-code",
          installed: true,
          currentVersion: "2.1.0",
          latestVersion: "2.2.0",
          updateAvailable: true,
          installSupported: true,
          upgradeSupported: true,
          checkedAt: new Date().toISOString(),
          // Attempt to smuggle local filesystem path: schema must strip it.
          binary: "/Users/owner/.local/bin/claude",
        },
      ],
    },
  });
  expect(redeem.statusCode).toBe(200);
  const redeemed = redeem.json() as { runnerId: string; runnerToken: string; ownerUserId: string };
  expect(redeemed.runnerToken.startsWith("ntr_")).toBe(true);

  // Single-use bind code cannot be redeemed twice.
  const replay = await app.inject({
    method: "POST",
    url: "/api/runner/bind",
    payload: { code, machine },
  });
  expect(replay.statusCode).toBe(410);

  return { bindingId: binding.id, ...redeemed };
}

describe("Personal Runner Control Plane security, isolation & lifecycle", () => {
  it("strictly isolates personal runners, CLI tools, auth URLs, and commands by ownerUserId even within a shared space", async () => {
    const { bindingId, runnerId, runnerToken } = await bindOwnerRunner();

    // Owner sees bound runner without any leaked local binary path or tokenHash.
    const statusRes = await owner.get(`/api/runner-control/bind-codes/${bindingId}`);
    expect(statusRes.statusCode).toBe(200);
    expect(statusRes.json().binding.status).toBe("bound");

    const ownerList = await owner.get("/api/runner-control/runners");
    expect(ownerList.statusCode).toBe(200);
    expect(ownerList.json().runners).toHaveLength(1);
    expect(JSON.stringify(ownerList.json())).not.toContain("/Users/owner/.local/bin/claude");
    expect(JSON.stringify(ownerList.json())).not.toContain(runnerToken);

    // Owner starts a remote CLI login and runner reports an HTTPS authUrl.
    const loginCmdRes = await owner.post(`/api/runner-control/runners/${runnerId}/commands`, {
      type: "account_login_start",
      kind: "claude-code",
      label: "work",
    });
    expect(loginCmdRes.statusCode).toBe(200);
    const loginCmdId = loginCmdRes.json().command.id as string;

    const updateRes = await app.inject({
      method: "POST",
      url: `/api/runner/commands/${loginCmdId}/update`,
      headers: { authorization: `Bearer ${runnerToken}` },
      payload: {
        status: "waiting_callback",
        authUrl: "https://claude.ai/oauth/authorize?client_id=test&state=secret-state",
        progress: "Waiting for browser login",
      },
    });
    expect(updateRes.statusCode).toBe(200);

    // Teammate in the SAME shared workspace must see NOTHING and cannot control or inspect owner's runner.
    const mateList = await teammate.get("/api/runner-control/runners");
    expect(mateList.statusCode).toBe(200);
    expect(mateList.json().runners).toEqual([]);
    expect(mateList.json().commands).toEqual([]);

    expect((await teammate.get(`/api/runner-control/bind-codes/${bindingId}`)).statusCode).toBe(404);
    expect((await teammate.get(`/api/runner-control/commands/${loginCmdId}`)).statusCode).toBe(404);
    expect(
      (
        await teammate.post(`/api/runner-control/runners/${runnerId}/commands`, {
          type: "cli_check",
        })
      ).statusCode,
    ).toBe(404);
    expect((await teammate.delete(`/api/runner-control/runners/${runnerId}`)).statusCode).toBe(404);

    // API tokens & agent tokens must NOT be allowed on personal runner control endpoints.
    const tokRes = await owner.post("/api/tokens", {
      name: "script",
      workspaceIds: [sharedSpaceId],
      readOnly: false,
      expiresInDays: null,
    });
    expect([200, 201]).toContain(tokRes.statusCode);
    const apiToken = tokRes.json().token as string;
    const viaToken = await app.inject({
      method: "GET",
      url: "/api/runner-control/runners",
      headers: { authorization: `Bearer ${apiToken}` },
    });
    expect(viaToken.statusCode).toBe(403);

    const agentTokRes = await owner.post(`/api/spaces/${sharedSpaceId}/agents/tokens`, { name: "claude-test", kind: "claude-code" });
    expect(agentTokRes.statusCode).toBe(200);
    const viaAgentToken = await app.inject({
      method: "GET",
      url: "/api/runner-control/runners",
      headers: { authorization: `Bearer ${agentTokRes.json().token as string}` },
    });
    expect(viaAgentToken.statusCode).toBe(403);

    // Personal runner `ntr_` token cannot access regular user APIs.
    const runnerOnSpaces = await app.inject({
      method: "GET",
      url: "/api/workspaces",
      headers: { authorization: `Bearer ${runnerToken}` },
    });
    expect(runnerOnSpaces.statusCode).toBe(401);
  });

  it("enforces strict loopback-only callback validation (anti-SSRF), whitelist CLIs, and explicit upgrade confirmation", async () => {
    const { runnerId, runnerToken } = await bindOwnerRunner();

    // Start remote login session first.
    const loginRes = await owner.post(`/api/runner-control/runners/${runnerId}/commands`, {
      type: "account_login_start",
      kind: "codex",
    });
    expect(loginRes.statusCode).toBe(200);
    const loginCmdId = loginRes.json().command.id as string;

    // Non-loopback / SSRF URLs must be rejected with 400.
    for (const badUrl of [
      "http://169.254.169.254/latest/meta-data/",
      "https://evil.example.com/callback?code=123",
      "http://10.0.0.5:8080/callback",
      "http://localhost/no-port",
      "http://user:pass@localhost:1455/cb",
      "file:///etc/passwd",
    ]) {
      const badRes = await owner.post(`/api/runner-control/runners/${runnerId}/commands`, {
        type: "account_login_callback",
        loginCommandId: loginCmdId,
        callbackUrl: badUrl,
      });
      expect(badRes.statusCode, `expected 400 for ${badUrl}`).toBe(400);
    }

    // Valid loopback callback URL succeeds, is hidden from web UI payload, and is delivered once to the runner.
    const cbRes = await owner.post(`/api/runner-control/runners/${runnerId}/commands`, {
      type: "account_login_callback",
      loginCommandId: loginCmdId,
      callbackUrl: "http://localhost:1455/auth/callback?code=oauth-secret-code",
    });
    expect(cbRes.statusCode).toBe(200);
    const cbCmdId = cbRes.json().command.id as string;
    expect(JSON.stringify(cbRes.json())).not.toContain("oauth-secret-code");

    const poll = await app.inject({
      method: "POST",
      url: "/api/runner/poll",
      headers: { authorization: `Bearer ${runnerToken}` },
      payload: { timeoutMs: 0 },
    });
    expect(poll.statusCode).toBe(200);
    const deliveredCb = (poll.json().commands as { id: string; type: string; payload: { callbackUrl?: string } }[]).find(
      (c) => c.id === cbCmdId,
    );
    expect(deliveredCb?.payload.callbackUrl).toBe("http://localhost:1455/auth/callback?code=oauth-secret-code");

    // Non-whitelisted CLI names (shell injection attempts) must be rejected.
    const badCli = await owner.post(`/api/runner-control/runners/${runnerId}/commands`, {
      type: "cli_install",
      kind: "claude-code; rm -rf /",
    });
    expect(badCli.statusCode).toBe(400);

    // Upgrade without explicit confirmed: true must be rejected.
    const unconfirmedUpgrade = await owner.post(`/api/runner-control/runners/${runnerId}/commands`, {
      type: "cli_upgrade",
      kind: "claude-code",
      confirmed: false,
    });
    expect(unconfirmedUpgrade.statusCode).toBe(400);

    // Confirmed upgrade is accepted.
    const confirmedUpgrade = await owner.post(`/api/runner-control/runners/${runnerId}/commands`, {
      type: "cli_upgrade",
      kind: "claude-code",
      confirmed: true,
    });
    expect(confirmedUpgrade.statusCode).toBe(200);
    expect(confirmedUpgrade.json().command.type).toBe("cli_upgrade");
  });

  it("connects remotely logged-in account directly via personal runner channel and revokes token on unbind", async () => {
    const { runnerId, runnerToken } = await bindOwnerRunner();

    const connectRes = await app.inject({
      method: "POST",
      url: "/api/runner/accounts/connect",
      headers: { authorization: `Bearer ${runnerToken}` },
      payload: {
        kind: "claude-code",
        accountId: "claude-code-work",
        label: "Claude Work",
        fingerprint: "fp1234567890abcd",
        spaceIds: [sharedSpaceId],
        newSpaces: true,
      },
    });
    expect(connectRes.statusCode).toBe(200);
    const connected = connectRes.json() as { token: string; agent: { id: string; name: string; kind: string } };
    expect(connected.token.startsWith("nta_")).toBe(true);
    expect(connected.agent.name).toBe("Claude Work");

    // Newly connected account must NOT prematurely report online before local daemon startup/heartbeat.
    const listedAccts = await owner.get(`/api/spaces/${sharedSpaceId}/agents/runner-accounts`);
    expect(listedAccts.statusCode).toBe(200);
    const connectedRow = (listedAccts.json().accounts as { accountId: string; state: string }[]).find((a) => a.accountId === "claude-code-work");
    expect(connectedRow).toBeTruthy();
    expect(connectedRow?.state).toBe("offline");

    // Unbinding revokes the runner token immediately.
    const unbindRes = await owner.delete(`/api/runner-control/runners/${runnerId}`);
    expect(unbindRes.statusCode).toBe(200);

    const afterHb = await app.inject({
      method: "POST",
      url: "/api/runner/heartbeat",
      headers: { authorization: `Bearer ${runnerToken}` },
      payload: {},
    });
    expect(afterHb.statusCode).toBe(401);
  });

  it("brings a disconnected agent back through a login, never someone else's or over a live account", async () => {
    const { runnerId, runnerToken } = await bindOwnerRunner();
    const make = async (who: Client, name: string) => {
      const made = (await who.post(`/api/spaces/${sharedSpaceId}/agents/tokens`, { name, kind: "antigravity" })).json().agent as { id: string; identityId: string };
      expect((await who.delete(`/api/spaces/${sharedSpaceId}/agents/${made.id}/token`)).statusCode).toBe(200);
      return made;
    };
    const login = (restoreIdentityId: string, kind = "antigravity") =>
      owner.post(`/api/runner-control/runners/${runnerId}/commands`, { type: "account_login_start", kind, restoreIdentityId });
    const connect = async (loginCommandId: string, accountId: string, fingerprint: string) => {
      const res = await app.inject({
        method: "POST",
        url: "/api/runner/accounts/connect",
        headers: { authorization: `Bearer ${runnerToken}` },
        payload: { kind: "antigravity", accountId, label: accountId, fingerprint, maskedHandle: `antigravity · ${accountId}`, loginCommandId },
      });
      expect(res.statusCode).toBe(200);
      return res.json().agent as { id: string; name: string; paused: boolean };
    };

    const old = await make(owner, "agy-old");
    const second = await make(owner, "agy-second");
    const foreign = await make(teammate, "agy-mate");
    expect((await login(foreign.identityId)).statusCode).toBe(404);
    expect((await login(old.identityId, "codex")).statusCode).toBe(404);

    const first = await login(old.identityId);
    expect(first.statusCode).toBe(200);
    expect(await connect(first.json().command.id, "agy-a", "fpagy00000000001")).toMatchObject({ id: old.id, name: "agy-old", paused: false });
    // Already back: there is nothing left to restore.
    expect((await login(old.identityId)).statusCode).toBe(404);

    // The account that signs in belongs to a live agent: that one stays itself.
    const again = await login(second.identityId);
    expect((await connect(again.json().command.id, "agy-a", "fpagy00000000001")).id).toBe(old.id);
    const rows = (await owner.get(`/api/spaces/${sharedSpaceId}/agents/runner-accounts`)).json().accounts as { agentId: string; deletedAt: string | null }[];
    expect(rows.filter((row) => row.agentId === old.id)).toEqual([expect.objectContaining({ deletedAt: null })]);
  });

  it("auto-claims personal runner via existing agentToken with idempotency and strict owner isolation", async () => {
    const ownerAgentRes = await owner.post(`/api/spaces/${sharedSpaceId}/agents/tokens`, { name: "owner-claude", kind: "claude-code" });
    expect(ownerAgentRes.statusCode).toBe(200);
    const ownerAgentToken = ownerAgentRes.json().token as string;
    const ownerAgentId = ownerAgentRes.json().agent.id as string;

    const mateAgentRes = await teammate.post(`/api/spaces/${sharedSpaceId}/agents/tokens`, { name: "mate-claude", kind: "claude-code" });
    expect(mateAgentRes.statusCode).toBe(200);
    const mateAgentToken = mateAgentRes.json().token as string;

    const ownerId = await owner.id();
    const mateId = await teammate.id();

    // 1. First claim creates personal_runners record for owner and issues an ntr_ token.
    const firstClaim = await app.inject({
      method: "POST",
      url: "/api/runner/claim",
      headers: { authorization: `Bearer ${ownerAgentToken}` },
      payload: {
        machine: "shared-mac-mini",
        name: "Owner Mac Mini",
        platform: "darwin",
        arch: "arm64",
        runnerVersion: "v1",
        ownerUserId: ownerId,
      },
    });
    expect(firstClaim.statusCode).toBe(200);
    const first = firstClaim.json() as { runnerId: string; runnerToken: string; ownerUserId: string; name: string };
    expect(first.runnerToken.startsWith("ntr_")).toBe(true);
    expect(first.ownerUserId).toBe(ownerId);
    expect(first.name).toBe("Owner Mac Mini");

    // Owner sees runner online; teammate in same shared space sees nothing.
    const ownerRunners = (await owner.get("/api/runner-control/runners")).json().runners as { id: string; status: string; name: string }[];
    expect(ownerRunners).toHaveLength(1);
    expect(ownerRunners[0]).toMatchObject({ id: first.runnerId, status: "online", name: "Owner Mac Mini" });
    expect((await teammate.get("/api/runner-control/runners")).json().runners).toEqual([]);

    // 2. Repeat claim for the same (owner, machine) is idempotent: reuses same runnerId and preserves custom name.
    const secondClaim = await app.inject({
      method: "POST",
      url: "/api/runner/claim",
      headers: { authorization: `Bearer ${ownerAgentToken}` },
      payload: {
        machine: "shared-mac-mini",
        platform: "darwin",
        arch: "arm64",
        runnerVersion: "v2",
      },
    });
    expect(secondClaim.statusCode).toBe(200);
    const second = secondClaim.json() as { runnerId: string; runnerToken: string; name: string };
    expect(second.runnerId).toBe(first.runnerId);
    expect(second.name).toBe("Owner Mac Mini");
    expect((await owner.get("/api/runner-control/runners")).json().runners).toHaveLength(1);

    // Issued control token works for heartbeat.
    const hb = await app.inject({
      method: "POST",
      url: "/api/runner/heartbeat",
      headers: { authorization: `Bearer ${second.runnerToken}` },
      payload: { runnerVersion: "v2" },
    });
    expect(hb.statusCode).toBe(200);

    // 3. Teammate on the SAME physical machine gets a strictly separate runner record.
    const mateClaim = await app.inject({
      method: "POST",
      url: "/api/runner/claim",
      headers: { authorization: `Bearer ${mateAgentToken}` },
      payload: { machine: "shared-mac-mini", platform: "darwin", arch: "arm64", runnerVersion: "v2" },
    });
    expect(mateClaim.statusCode).toBe(200);
    expect(mateClaim.json().runnerId).not.toBe(first.runnerId);
    expect(mateClaim.json().ownerUserId).toBe(mateId);

    // 4. Cross-user claim attempts are rejected with 403.
    const cross1 = await app.inject({
      method: "POST",
      url: "/api/runner/claim",
      headers: { authorization: `Bearer ${ownerAgentToken}` },
      payload: { machine: "shared-mac-mini", ownerUserId: mateId },
    });
    expect(cross1.statusCode).toBe(403);
    const cross2 = await app.inject({
      method: "POST",
      url: "/api/runner/claim",
      headers: { authorization: `Bearer ${mateAgentToken}` },
      payload: { machine: "shared-mac-mini", ownerUserId: ownerId },
    });
    expect(cross2.statusCode).toBe(403);

    // 5. Missing, malformed, non-agent (nt_ / ntr_), and revoked agent tokens are rejected with 401.
    const apiTokRes = await owner.post("/api/tokens", { name: "api", workspaceIds: [sharedSpaceId], readOnly: false, expiresInDays: null });
    const apiTok = apiTokRes.json().token as string;
    for (const badAuth of [undefined, "Bearer nta_invalid_token_value", `Bearer ${apiTok}`, `Bearer ${second.runnerToken}`]) {
      const bad = await app.inject({
        method: "POST",
        url: "/api/runner/claim",
        ...(badAuth ? { headers: { authorization: badAuth } } : {}),
        payload: { machine: "shared-mac-mini" },
      });
      expect(bad.statusCode, `expected 401 for ${badAuth ?? "missing auth"}`).toBe(401);
    }

    // Revoking the agent token blocks subsequent claims.
    expect((await owner.delete(`/api/spaces/${sharedSpaceId}/agents/${ownerAgentId}/token`)).statusCode).toBe(200);
    const revokedClaim = await app.inject({
      method: "POST",
      url: "/api/runner/claim",
      headers: { authorization: `Bearer ${ownerAgentToken}` },
      payload: { machine: "shared-mac-mini" },
    });
    expect(revokedClaim.statusCode).toBe(401);
  });

  it("enforces per-account toggleable remaining quota dispatch threshold across claim, dispatch, auto-handoff, unknown quota & recovery", async () => {
    const { runnerId, runnerToken } = await bindOwnerRunner("mac-threshold");

    // Connect two accounts under this runner so we can verify dispatch + auto-handoff + claim boundaries.
    const c1 = await app.inject({
      method: "POST",
      url: "/api/runner/accounts/connect",
      headers: { authorization: `Bearer ${runnerToken}` },
      payload: {
        kind: "claude-code",
        accountId: "claude-acct-1",
        label: "Claude One",
        environment: "isolated",
        spaceIds: [sharedSpaceId],
        newSpaces: true,
      },
    });
    expect(c1.statusCode).toBe(200);
    const a1Token = c1.json().token as string;
    const a1Id = c1.json().agent.id as string;

    const c2 = await app.inject({
      method: "POST",
      url: "/api/runner/accounts/connect",
      headers: { authorization: `Bearer ${runnerToken}` },
      payload: {
        kind: "codex",
        accountId: "codex-acct-2",
        label: "Codex Two",
        environment: "isolated",
        spaceIds: [sharedSpaceId],
        newSpaces: true,
      },
    });
    expect(c2.statusCode).toBe(200);
    const a2Token = c2.json().token as string;
    const a2Id = c2.json().agent.id as string;

    // Both accounts appear bound to runnerId in runner-accounts list.
    const accountsRes = await owner.get(`/api/spaces/${sharedSpaceId}/agents/runner-accounts`);
    expect(accountsRes.statusCode).toBe(200);
    const accts = accountsRes.json().accounts as { id: string; accountId: string; runnerId: string | null }[];
    const row1 = accts.find((a) => a.accountId === "claude-acct-1")!;
    expect(row1.runnerId).toBe(runnerId);

    // Teammate cannot change owner's threshold (403).
    const mateSet = await teammate.put(`/api/spaces/${sharedSpaceId}/agents/runner-accounts/${row1.id}/threshold`, {
      enabled: true,
      minRemainingPercent: 25,
    });
    expect(mateSet.statusCode).toBe(403);

    // Owner enables threshold = 25% on Claude One.
    const setRes = await owner.put(`/api/spaces/${sharedSpaceId}/agents/runner-accounts/${row1.id}/threshold`, {
      enabled: true,
      minRemainingPercent: 25,
    });
    expect(setRes.statusCode).toBe(200);
    expect(setRes.json().account.dispatchQuotaThreshold).toEqual({ enabled: true, minRemainingPercent: 25 });

    // Bring both agents online via global heartbeat (plan initially UNKNOWN -> must NOT fabricate or block!).
    for (const tok of [a1Token, a2Token]) {
      const reg = await app.inject({
        method: "POST",
        url: "/api/agents/heartbeat",
        headers: { authorization: `Bearer ${tok}` },
        payload: { status: "online" },
      });
      expect(reg.statusCode).toBe(200);
    }

    // Create task 1 and claim while quota is UNKNOWN -> succeeds (unknown quota never blocks!).
    const t1Res = await owner.post(`/api/spaces/${sharedSpaceId}/agents/tasks`, {
      title: "Active work before threshold",
      acceptanceCriteria: "- [ ] Complete active work",
      assigneeAgentIds: [a1Id],
    });
    expect([200, 201]).toContain(t1Res.statusCode);
    const t1Id = t1Res.json().task.id as string;

    const claimT1 = await app.inject({
      method: "POST",
      url: `/api/spaces/${sharedSpaceId}/agents/tasks/${t1Id}/claim`,
      headers: { authorization: `Bearer ${a1Token}` },
      payload: {},
    });
    expect(claimT1.statusCode).toBe(200);

    // Now report remaining quota = 20% (usedPercent: 80 <= threshold 25%) on a1, and 70% remaining on a2.
    const futureReset = new Date(Date.now() + 2 * 3600_000).toISOString();
    const hb1 = await app.inject({
      method: "POST",
      url: "/api/agents/heartbeat",
      headers: { authorization: `Bearer ${a1Token}` },
      payload: {
        status: "busy",
        plan: { at: new Date().toISOString(), windows: [{ name: "", minutes: 300, usedPercent: 80, resetsAt: futureReset }] },
      },
    });
    expect(hb1.statusCode).toBe(200);
    const hb2 = await app.inject({
      method: "POST",
      url: "/api/agents/heartbeat",
      headers: { authorization: `Bearer ${a2Token}` },
      payload: {
        status: "online",
        plan: { at: new Date().toISOString(), windows: [{ name: "", minutes: 300, usedPercent: 30, resetsAt: futureReset }] },
      },
    });
    expect(hb2.statusCode).toBe(200);

    // Existing active task t1 is NOT interrupted: a1 can update progress normally!
    const progT1 = await app.inject({
      method: "POST",
      url: `/api/spaces/${sharedSpaceId}/agents/tasks/${t1Id}/progress`,
      headers: { authorization: `Bearer ${a1Token}` },
      payload: { progressNote: "Still finishing active work", percent: 50 },
    });
    expect(progT1.statusCode).toBe(200);

    // Human manual assignment still follows existing rules and creates t2 assigned to a1.
    const t2Res = await owner.post(`/api/spaces/${sharedSpaceId}/agents/tasks`, {
      title: "New task while threshold reached",
      acceptanceCriteria: "- [ ] Complete new task",
      assigneeAgentIds: [a1Id],
    });
    expect([200, 201]).toContain(t2Res.statusCode);
    const t2Id = t2Res.json().task.id as string;

    // Agent-to-agent assignment to a1 via server API is rejected with 409 quota_threshold_reached.
    const agentAssignBlocked = await app.inject({
      method: "POST",
      url: `/api/spaces/${sharedSpaceId}/agents/tasks`,
      headers: { authorization: `Bearer ${a2Token}` },
      payload: {
        title: "Agent-assigned task while threshold reached",
        acceptanceCriteria: "- [ ] Rejected by threshold",
        independentDelivery: "A change of its own",
        splitBenefit: "Runs beside the other one",
        assigneeAgentIds: [a1Id],
      },
    });
    expect(agentAssignBlocked.statusCode).toBe(409);
    expect(agentAssignBlocked.json().error).toBe("quota_threshold_reached");

    // Agent-to-agent handoff to a1 via server API is also rejected with 409 quota_threshold_reached.
    const tHandoffRes = await owner.post(`/api/spaces/${sharedSpaceId}/agents/tasks`, {
      title: "Task owned by a2 for handoff test",
      acceptanceCriteria: "- [ ] Hand off when eligible",
      assigneeAgentIds: [a2Id],
    });
    expect([200, 201]).toContain(tHandoffRes.statusCode);
    const tHandoffId = tHandoffRes.json().task.id as string;
    const claimHandoff = await app.inject({
      method: "POST",
      url: `/api/spaces/${sharedSpaceId}/agents/tasks/${tHandoffId}/claim`,
      headers: { authorization: `Bearer ${a2Token}` },
      payload: {},
    });
    expect(claimHandoff.statusCode).toBe(200);
    const handoffBlocked = await app.inject({
      method: "POST",
      url: `/api/spaces/${sharedSpaceId}/agents/tasks/${tHandoffId}/handoff`,
      headers: { authorization: `Bearer ${a2Token}` },
      payload: { toAgentId: a1Id, handoffNote: "Please take over" },
    });
    expect(handoffBlocked.statusCode).toBe(409);
    expect(handoffBlocked.json().error).toBe("quota_threshold_reached");

    // Listening todo filter (waitForWork) omits new task t2 while still returning active in-progress task t1.
    const waitBlocked = await app.inject({
      method: "POST",
      url: "/api/agents/wait",
      headers: { authorization: `Bearer ${a1Token}` },
      payload: { timeoutSec: 0 },
    });
    expect(waitBlocked.statusCode).toBe(200);
    const waitBlockedIds = (waitBlocked.json().tasks as { id: string }[]).map((t) => t.id);
    expect(waitBlockedIds).toContain(t1Id);
    expect(waitBlockedIds).not.toContain(t2Id);

    const claimT2Blocked = await app.inject({
      method: "POST",
      url: `/api/spaces/${sharedSpaceId}/agents/tasks/${t2Id}/claim`,
      headers: { authorization: `Bearer ${a1Token}` },
      payload: {},
    });
    expect(claimT2Blocked.statusCode).toBe(409);
    expect(claimT2Blocked.json().error).toBe("quota_threshold_reached");

    // Verify shared dispatch() and selectAutoHandoff() skip a1 and pick a2 consistently.
    const { dispatch, selectAutoHandoff } = await import("@nootion/shared");
    const agentsList = (await owner.get(`/api/spaces/${sharedSpaceId}/agents`)).json().agents;
    const a1Info = agentsList.find((x: { id: string }) => x.id === a1Id);
    const a2Info = agentsList.find((x: { id: string }) => x.id === a2Id);
    const picked = dispatch([a1Info, a2Info], { title: "New feature", priority: "medium" });
    expect(picked?.agent.id).toBe(a2Id);
    const auto = selectAutoHandoff([a1Info, a2Info], {
      currentAgentId: "other-agent",
      ownerUserId: await owner.id(),
      task: { title: "Handoff work" },
    });
    expect(auto?.agent.id).toBe(a2Id);

    // Once quota recovers above threshold (usedPercent: 60 -> 40% left > 25%), restriction lifts across wait/assign/handoff/claim!
    await app.inject({
      method: "POST",
      url: "/api/agents/heartbeat",
      headers: { authorization: `Bearer ${a1Token}` },
      payload: {
        status: "online",
        plan: { at: new Date().toISOString(), windows: [{ name: "", minutes: 300, usedPercent: 60, resetsAt: futureReset }] },
      },
    });
    const waitRecovered = await app.inject({
      method: "POST",
      url: "/api/agents/wait",
      headers: { authorization: `Bearer ${a1Token}` },
      payload: { timeoutSec: 0 },
    });
    expect(waitRecovered.statusCode).toBe(200);
    expect((waitRecovered.json().tasks as { id: string }[]).map((t) => t.id)).toContain(t2Id);

    const handoffRecovered = await app.inject({
      method: "POST",
      url: `/api/spaces/${sharedSpaceId}/agents/tasks/${tHandoffId}/handoff`,
      headers: { authorization: `Bearer ${a2Token}` },
      payload: { toAgentId: a1Id, handoffNote: "Quota recovered" },
    });
    expect(handoffRecovered.statusCode).toBe(200);

    const agentAssignRecovered = await app.inject({
      method: "POST",
      url: `/api/spaces/${sharedSpaceId}/agents/tasks`,
      headers: { authorization: `Bearer ${a2Token}` },
      payload: {
        title: "Agent-assigned task after recovery",
        acceptanceCriteria: "- [ ] Allowed after recovery",
        independentDelivery: "A change of its own",
        splitBenefit: "Runs beside the other one",
        assigneeAgentIds: [a1Id],
      },
    });
    expect([200, 201]).toContain(agentAssignRecovered.statusCode);

    const claimT2Recovered = await app.inject({
      method: "POST",
      url: `/api/spaces/${sharedSpaceId}/agents/tasks/${t2Id}/claim`,
      headers: { authorization: `Bearer ${a1Token}` },
      payload: {},
    });
    expect(claimT2Recovered.statusCode).toBe(200);
  });

  it("isolates workspace directory and host account scan/adopt commands strictly by ownerUserId", async () => {
    const { runnerId, runnerToken } = await bindOwnerRunner("mac-workdir");

    // Teammate cannot inspect/set workdir or scan/adopt host accounts on owner's runner.
    for (const payload of [
      { type: "workdir_inspect", path: "~/Projects" },
      { type: "workdir_set", path: "~/Projects", target: "default", createIfMissing: true },
      { type: "host_accounts_scan" },
      { type: "host_account_adopt", kind: "codex" },
    ]) {
      expect((await teammate.post(`/api/runner-control/runners/${runnerId}/commands`, payload)).statusCode).toBe(404);
      expect((await owner.post(`/api/runner-control/runners/${runnerId}/commands`, payload)).statusCode).toBe(200);
    }

    // Heartbeat workspaceConfig is returned only to owner, never to teammate.
    const hb = await app.inject({
      method: "POST",
      url: "/api/runner/heartbeat",
      headers: { authorization: `Bearer ${runnerToken}` },
      payload: {
        workspaceConfig: {
          chatRoot: "/Users/owner/.nootion/chat-workspaces",
          cloneRoot: "/Users/owner/GitHub",
          defaultDir: "/Users/owner/Work",
          reposDir: "/Users/owner/GitHub",
          defaultDirExists: true,
          defaultDirWritable: true,
          defaultDirIsGit: true,
          checkoutDir: "/Users/owner/Work",
          checkoutDirs: ["/Users/owner/Work"],
          reposDirExists: true,
          reposDirWritable: true,
          checkedAt: new Date().toISOString(),
        },
      },
    });
    expect(hb.statusCode).toBe(200);
    const ownerRunners = (await owner.get("/api/runner-control/runners")).json().runners;
    expect(ownerRunners[0].workspaceConfig).toMatchObject({
      chatRoot: "/Users/owner/.nootion/chat-workspaces",
      cloneRoot: "/Users/owner/GitHub",
    });
    expect(ownerRunners[0].workspaceConfig.defaultDir).toBe("/Users/owner/Work");
    expect(ownerRunners[0].workspaceConfig.checkoutDir).toBe("/Users/owner/Work");
    expect(ownerRunners[0].workspaceConfig.checkoutDirs).toEqual(["/Users/owner/Work"]);
    expect((await teammate.get("/api/runner-control/runners")).json().runners).toEqual([]);
  });

  it("expires offline maintenance without replay or resurrection by a late report", async () => {
    const { runnerId, runnerToken } = await bindOwnerRunner();
    const userId = await owner.id();
    const service = app.runnerControl;
    const runner = service.authenticateRunner(runnerToken);
    const now = Date.now();
    const input = { type: "runner_restart" } as const;
    const cmd = service.enqueueCommand(userId, runnerId, input, now);
    expect(service.enqueueCommand(userId, runnerId, input, now + 1).id).toBe(cmd.id);
    expect(service.listForOwner(userId, now + 181_000).commands[0]?.status).toBe("failed");
    expect((await service.pollCommands(runner, 0)).commands).toEqual([]);
    expect(service.updateCommandFromRunner(runner, cmd.id, { status: "running" }).command.status).toBe("failed");
    const retry = service.enqueueCommand(userId, runnerId, input, now + 182_000);
    service.updateCommandFromRunner(runner, retry.id, { status: "running" }, now + 350_000);
    expect(service.listForOwner(userId, now + 364_000).commands[0]?.status).toBe("failed");
  });

  it("reconciles a late restart only with a new boot", async () => {
    const { runnerId, runnerToken } = await bindOwnerRunner();
    const service = app.runnerControl;
    const runner = service.authenticateRunner(runnerToken);
    const userId = await owner.id();
    const now = Date.now();
    const cmd = service.enqueueCommand(userId, runnerId, { type: "runner_restart" }, now);
    const bootedAt = new Date(now).toISOString();
    service.updateCommandFromRunner(runner, cmd.id, { status: "running", result: { bootedAt } }, now);
    const read = () => service.getCommandForOwner(userId, cmd.id);
    service.heartbeat(runner, { bootedAt }, now + 181_000);
    expect(read().status).toBe("failed");
    const next = new Date(now + 182_000).toISOString();
    service.heartbeat(runner, { bootedAt: next }, now + 183_000);
    expect(read()).toMatchObject({ status: "succeeded", error: null });
  });

  it("reconciles a late update only with a new boot on the expected build", async () => {
    const { runnerId, runnerToken } = await bindOwnerRunner();
    const service = app.runnerControl;
    const runner = service.authenticateRunner(runnerToken);
    const userId = await owner.id();
    const now = Date.now();
    const cmd = service.enqueueCommand(userId, runnerId, { type: "runner_update", confirmed: true }, now);
    const bootedAt = new Date(now).toISOString();
    const nextHash = "123456789abc";
    service.updateCommandFromRunner(runner, cmd.id, { status: "running", result: { bootedAt, nextHash } }, now);
    const read = () => service.getCommandForOwner(userId, cmd.id);
    service.heartbeat(runner, { bootedAt, runnerVersion: nextHash }, now + 181_000);
    expect(read().status).toBe("failed");
    const next = new Date(now + 182_000).toISOString();
    service.heartbeat(runner, { bootedAt: next, runnerVersion: "old" }, now + 183_000);
    expect(read().status).toBe("failed");
    service.heartbeat(runner, { bootedAt: next, runnerVersion: nextHash }, now + 184_000);
    expect(read()).toMatchObject({ status: "succeeded", error: null });
  });

  it("requires both a new boot and the staged version after an update", async () => {
    const { runnerId, runnerToken } = await bindOwnerRunner();
    const service = app.runnerControl;
    const runner = service.authenticateRunner(runnerToken);
    const userId = await owner.id();
    const cmd = service.enqueueCommand(userId, runnerId, { type: "runner_update", confirmed: true });
    const bootedAt = new Date(1000).toISOString();
    const runnerVersion = "123456789abc";
    service.updateCommandFromRunner(runner, cmd.id, { status: "running", result: { bootedAt, nextHash: runnerVersion } });
    const status = () => service.getCommandForOwner(userId, cmd.id).status;
    service.heartbeat(runner, { bootedAt, runnerVersion });
    expect(status()).toBe("running");
    const next = new Date(2000).toISOString();
    service.heartbeat(runner, { bootedAt: next, runnerVersion: "old" });
    expect(status()).toBe("running");
    service.heartbeat(runner, { bootedAt: next, runnerVersion });
    expect(status()).toBe("succeeded");
    expect(service.updateCommandFromRunner(runner, cmd.id, { status: "running" }).command.status).toBe("succeeded");
  });

  it("closes a restart command once the runner comes back with a new boot time", async () => {
    const { runnerId, runnerToken } = await bindOwnerRunner("mac-restart");
    const first = await app.inject({
      method: "POST",
      url: "/api/runner/heartbeat",
      headers: { authorization: `Bearer ${runnerToken}` },
      payload: { runnerVersion: "abc12345", bootedAt: "2027-01-01T00:00:00.000Z" },
    });
    expect(first.statusCode).toBe(200);
    const cmd = await owner.post(`/api/runner-control/runners/${runnerId}/commands`, { type: "runner_restart" });
    expect(cmd.statusCode).toBe(200);
    const cmdId = cmd.json().command.id as string;
    const running = await app.inject({
      method: "POST",
      url: `/api/runner/commands/${cmdId}/update`,
      headers: { authorization: `Bearer ${runnerToken}` },
      payload: { status: "running", progress: "Restarting personal runner..." },
    });
    expect(running.statusCode).toBe(200);
    const back = await app.inject({
      method: "POST",
      url: "/api/runner/heartbeat",
      headers: { authorization: `Bearer ${runnerToken}` },
      payload: { runnerVersion: "abc12345", bootedAt: "2027-01-01T00:01:00.000Z" },
    });
    expect(back.statusCode).toBe(200);
    const listed = (await owner.get("/api/runner-control/runners")).json().commands as { id: string; status: string }[];
    expect(listed.find((item) => item.id === cmdId)?.status).toBe("succeeded");
  });

  it("cancels queued gateway logins without an OAuth session and prevents stale delivery", async () => {
    const { runnerId, runnerToken } = await bindOwnerRunner();
    const service = app.runnerControl;
    const runner = service.authenticateRunner(runnerToken);
    const userId = await owner.id();
    const now = Date.now();
    const input = { type: "account_login_gateway", baseUrl: "https://relay.example", kind: "codex", apiKey: "test-only-key" } as const;
    const cmd = service.enqueueCommand(userId, runnerId, input, now);
    const cancel = (loginCommandId: string) => service.enqueueCommand(userId, runnerId, { type: "account_login_cancel", loginCommandId });
    expect(cancel(cmd.id).status).toBe("canceled");
    expect(service.updateCommandFromRunner(runner, cmd.id, { status: "running" }).command.status).toBe("canceled");
    const stale = service.enqueueCommand(userId, runnerId, input, now);
    expect(service.heartbeat(runner, {}, now + 46_000).commands).toEqual([]);
    expect(service.getCommandForOwner(userId, stale.id).status).toBe("failed");
    const active = service.enqueueCommand(userId, runnerId, input, now);
    service.updateCommandFromRunner(runner, active.id, { status: "running" }, now);
    expect(cancel(active.id).status).toBe("running");
    expect(service.updateCommandFromRunner(runner, active.id, { status: "running" }, now + 181_000).command.status).toBe("failed");
    expect((await service.pollCommands(runner, 0)).commands).toEqual([]);
  });

  it.each(["account_login_key", "account_login_gateway"])("keeps %s secrets off the command view and strips them after delivery", async (type) => {
    const { runnerId, runnerToken } = await bindOwnerRunner("mac-mini-key");
    const created = await owner.post(`/api/runner-control/runners/${runnerId}/commands`, {
      type,
      ...(type === "account_login_gateway" ? { baseUrl: "https://relay.example" } : {}),
      kind: "claude-code",
      apiKey: "sk-ant-secret-key-9999",
      label: "Claude Key",
    });
    expect(created.statusCode).toBe(200);
    expect(JSON.stringify(created.json())).not.toContain("sk-ant-secret-key-9999");
    const commandId = created.json().command.id as string;

    const poll = await app.inject({
      method: "POST",
      url: "/api/runner/poll",
      headers: { authorization: `Bearer ${runnerToken}` },
      payload: { timeoutMs: 0 },
    });
    expect(poll.statusCode).toBe(200);
    const delivered = (poll.json().commands as { id: string; payload: { apiKey?: string } }[]).find((item) => item.id === commandId);
    if (type === "account_login_gateway") expect(delivered?.payload).toMatchObject({ baseUrl: "https://relay.example" });
    expect(delivered?.payload.apiKey).toBe("sk-ant-secret-key-9999");

    const updated = await app.inject({
      method: "POST",
      url: `/api/runner/commands/${commandId}/update`,
      headers: { authorization: `Bearer ${runnerToken}` },
      payload: { status: "running", progress: "Binding API key" },
    });
    expect(updated.statusCode).toBe(200);
    expect(JSON.stringify(updated.json())).not.toContain("sk-ant-secret-key-9999");

    const ownerView = await owner.get(`/api/runner-control/commands/${commandId}`);
    expect(ownerView.statusCode).toBe(200);
    expect(JSON.stringify(ownerView.json())).not.toContain("sk-ant-secret-key-9999");
  });

  it("stores account proxy encrypted, hides the password, and rejects invalid host or port", async () => {
    const { runnerId, runnerToken } = await bindOwnerRunner("mac-mini-proxy");
    expect(
      (
        await owner.post(`/api/runner-control/runners/${runnerId}/commands`, {
          type: "account_login_start",
          kind: "claude-code",
          proxy: { protocol: "http", host: "bad host", port: 8080 },
        })
      ).statusCode,
    ).toBe(400);

    const created = await owner.post(`/api/runner-control/runners/${runnerId}/commands`, {
      type: "account_login_start",
      kind: "claude-code",
      label: "Proxy Work",
      proxy: { protocol: "socks5", host: "127.0.0.1", port: 1080, username: "alice", password: "proxy-secret-xyz" },
    });
    expect(created.statusCode).toBe(200);
    expect(JSON.stringify(created.json())).not.toContain("proxy-secret-xyz");
    const commandId = created.json().command.id as string;

    const poll = await app.inject({
      method: "POST",
      url: "/api/runner/poll",
      headers: { authorization: `Bearer ${runnerToken}` },
      payload: { timeoutMs: 0 },
    });
    const delivered = (poll.json().commands as { id: string; payload: { proxy?: { password?: string } } }[]).find((item) => item.id === commandId);
    expect(delivered?.payload.proxy?.password).toBe("proxy-secret-xyz");

    const connect = await app.inject({
      method: "POST",
      url: "/api/runner/accounts/connect",
      headers: { authorization: `Bearer ${runnerToken}` },
      payload: {
        kind: "claude-code",
        accountId: "claude-code-proxy",
        label: "Proxy Work",
        fingerprint: "fp-proxy-account",
        spaceIds: [sharedSpaceId],
        loginCommandId: commandId,
      },
    });
    expect(connect.statusCode).toBe(200);

    const listed = await owner.get(`/api/spaces/${sharedSpaceId}/agents/runner-accounts`);
    const row = (listed.json().accounts as { accountId: string; proxy?: { protocol: string; hostPort: string; hasAuth: boolean } }[]).find(
      (item) => item.accountId === "claude-code-proxy",
    );
    expect(row?.proxy).toEqual({ protocol: "socks5", hostPort: "127.0.0.1:1080", hasAuth: true });
    expect(JSON.stringify(listed.json())).not.toContain("proxy-secret-xyz");
    expect(JSON.stringify(listed.json())).not.toContain("alice");

    const accountId = (listed.json().accounts as { id: string; accountId: string }[]).find((item) => item.accountId === "claude-code-proxy")!.id;
    expect(
      (
        await teammate.put(`/api/spaces/${sharedSpaceId}/agents/runner-accounts/${accountId}/proxy`, {
          proxy: { protocol: "http", host: "proxy.lan", port: 8080 },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await owner.put(`/api/spaces/${sharedSpaceId}/agents/runner-accounts/${accountId}/proxy`, {
          proxy: { protocol: "http", host: "bad host", port: 8080 },
        })
      ).statusCode,
    ).toBe(400);

    const kept = await owner.put(`/api/spaces/${sharedSpaceId}/agents/runner-accounts/${accountId}/proxy`, {
      proxy: { protocol: "http", host: "proxy.lan", port: 8080 },
    });
    expect(kept.statusCode).toBe(200);
    expect(kept.json().account.proxy).toEqual({ protocol: "http", hostPort: "proxy.lan:8080", hasAuth: true });
    expect(JSON.stringify(kept.json())).not.toContain("proxy-secret-xyz");

    const cleared = await owner.put(`/api/spaces/${sharedSpaceId}/agents/runner-accounts/${accountId}/proxy`, {
      proxy: { protocol: "none" },
    });
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json().account.proxy).toBeNull();
  });
});
