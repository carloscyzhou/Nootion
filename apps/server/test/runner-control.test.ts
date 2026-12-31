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
});
