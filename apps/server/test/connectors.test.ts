import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { AgentInfo, AgentTaskInfo, ConnectorResponse } from "@nootion/shared";
import { connectors } from "../src/db/schema.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";

/** Another service's MCP server: open, with a key, or where one signs in. */
async function service(kind: "open" | "key" | "login" | "login-loopback-authorize" | "login-loopback-register") {
  const isLogin = kind.startsWith("login");
  const isLoopback = (uri: string) => /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//.test(uri);
  const clients = new Map<string, string[]>();
  const state = { valid: "key-1", refresh: "refresh-1", refreshes: 0, calls: [] as string[], challenge: "", registered: 0, tokenRedirectUri: "" };
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => void answer(req, res, Buffer.concat(chunks).toString()));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const say = (res: http.ServerResponse, status: number, body: unknown, headers = {}) =>
    res.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(body));
  async function answer(req: http.IncomingMessage, res: http.ServerResponse, body: string) {
    const parsedUrl = new URL(req.url!, base);
    const path = parsedUrl.pathname;
    if (isLogin) {
      if (path.startsWith("/.well-known/oauth-protected-resource")) return say(res, 200, { resource: `${base}/mcp`, authorization_servers: [base] });
      if (path.startsWith("/.well-known/"))
        return say(res, 200, {
          issuer: base,
          authorization_endpoint: `${base}/authorize`,
          token_endpoint: `${base}/token`,
          registration_endpoint: `${base}/register`,
          response_types_supported: ["code"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["none"],
        });
      if (path === "/register") {
        const meta = JSON.parse(body) as { redirect_uris?: string[] };
        if (kind === "login-loopback-register" && !(meta.redirect_uris ?? []).every(isLoopback)) {
          return say(res, 400, { error: "invalid_redirect_uri", error_description: "Only loopback redirect_uris are allowed" });
        }
        state.registered++;
        const clientId = `nootion-${state.registered}`;
        clients.set(clientId, meta.redirect_uris ?? []);
        return say(res, 201, { ...meta, client_id: clientId });
      }
      if (path === "/authorize") {
        const clientId = parsedUrl.searchParams.get("client_id") ?? "";
        const redirectUri = parsedUrl.searchParams.get("redirect_uri") ?? "";
        const allowed = clients.get(clientId) ?? [];
        if (!allowed.includes(redirectUri) || (kind === "login-loopback-authorize" && !isLoopback(redirectUri))) {
          return res.writeHead(400, { "content-type": "text/plain" }).end("Invalid redirect URI.");
        }
        return res.writeHead(302, { location: `${base}/login` }).end();
      }
      if (path === "/token") {
        const given = new URLSearchParams(body);
        const clientId = given.get("client_id") ?? "";
        const redirectUri = given.get("redirect_uri") ?? "";
        const allowed = clients.get(clientId) ?? [];
        const good =
          given.get("grant_type") === "refresh_token"
            ? given.get("refresh_token") === state.refresh && clients.has(clientId)
            : given.get("code") === "code-1" && !!given.get("code_verifier") && allowed.includes(redirectUri);
        if (!good) return say(res, 400, { error: "invalid_grant" });
        if (given.get("grant_type") === "authorization_code") state.tokenRedirectUri = redirectUri;
        if (given.get("grant_type") === "refresh_token") state.refresh = `refresh-${++state.refreshes + 1}`;
        return say(res, 200, { access_token: state.valid, token_type: "Bearer", expires_in: 3600, refresh_token: state.refresh });
      }
    }
    if (path !== "/mcp") return say(res, 404, {});
    const key = kind === "key" ? req.headers["x-key"] : req.headers.authorization?.replace("Bearer ", "");
    if (kind !== "open" && key !== state.valid)
      return say(res, 401, {}, isLogin ? { "www-authenticate": `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"` } : {});
    if (req.method !== "POST") return say(res, 405, {});
    const mcp = new McpServer({ name: "board", version: "1" });
    mcp.registerTool(
      "find_card",
      { description: "Finds a card.\nMore about it.", inputSchema: { q: z.string() }, annotations: { readOnlyHint: true } },
      ({ q }) => {
        state.calls.push(q);
        return { content: [{ type: "text", text: `Card: ${q}` }] };
      },
    );
    mcp.registerTool("drop_board", { description: "Drops all." }, () => ({ isError: true, content: [{ type: "text", text: "no" }] }));
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    await mcp.connect(transport);
    await transport.handleRequest(req, res, JSON.parse(body));
  }
  return { url: `${base}/mcp`, state, close: () => new Promise((done) => (server.closeAllConnections(), server.close(done))) };
}

let app: FastifyInstance;
let admin: Client;
let team: string;
let base: string;
const services: { close: () => Promise<unknown> }[] = [];
const start = async (kind: Parameters<typeof service>[0]) => {
  const made = await service(kind);
  services.push(made);
  return made;
};

beforeEach(async () => {
  app = await makeApp();
  admin = await setupAdmin(app);
  await admin.put("/api/admin/settings", { webhookPrivateNetworks: true });
  team = (await admin.post("/api/workspaces", { name: "Team" })).json().workspace.id;
  base = await app.listen({ port: 0, host: "127.0.0.1" });
});
afterEach(async () => {
  await app.close();
  await Promise.all(services.splice(0).map((s) => s.close()));
});

const add = async (who: Client, body: Record<string, unknown>) => (await who.post("/api/connectors", body)).json() as ConnectorResponse;
async function mcp(token: string) {
  const client = new McpClient({ name: "codex", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  const call = async (name: string, args = {}) => {
    const res = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
    return { error: res.isError ?? false, text: res.content[0]!.text };
  };
  return { call, tools: async () => (await client.listTools()).tools };
}
const cli = async (who: Client, name: string) => {
  const { token, agent } = (await who.post(`/api/spaces/${team}/agents/tokens`, { name, kind: "codex" })).json() as { token: string; agent: AgentInfo };
  return { id: agent.id, token, ...(await mcp(token)) };
};

describe("connectors", () => {
  it("are used by every agent of their person, and by nobody else's", async () => {
    const board = await start("key");
    const { connector } = await add(admin, { name: "Board", url: board.url, token: "key-1", header: "X-Key" });
    expect(connector).toMatchObject({ state: "ok", header: "X-Key", enabled: true });
    expect(connector.tools.map((x) => [x.name, x.readOnly, x.off])).toEqual([
      ["find_card", true, false],
      ["drop_board", false, false],
    ]);
    // Nothing of it is readable where it is kept.
    expect(JSON.stringify(app.db.select().from(connectors).all())).not.toMatch(/key-1|127\.0\.0\.1/);

    const agent = await cli(admin, "codex-a");
    expect((await agent.tools()).find((x) => x.name === "connector_list")!.description).toContain("Board");
    const all = await agent.call("connector_list");
    expect(JSON.parse(all.text)).toEqual([{ name: "Board", state: "ok", tools: { find_card: "Finds a card.", drop_board: "Drops all." } }]);
    expect(all.text).not.toMatch(/key-1|127\.0/);
    expect(JSON.parse((await agent.call("connector_list", { connector: "board", tool: "find_card" })).text).tools[0].inputSchema.properties.q).toBeTruthy();
    expect(await agent.call("connector_call", { connector: "Board", tool: "find_card", arguments: { q: "login" } })).toEqual({
      error: false,
      text: "Card: login",
    });
    expect(await agent.call("connector_call", { connector: "Board", tool: "drop_board" })).toEqual({ error: true, text: "no" });
    expect((await agent.call("connector_call", { connector: "Board", tool: "nope" })).text).toContain("[unknown_tool]");
    expect((await agent.call("connector_call", { connector: "Other", tool: "x" })).text).toContain("[unknown_connector]");
    // A conversation of any app too.
    const { token } = (await admin.post("/api/tokens", { name: "App", workspaceIds: [team], readOnly: false, expiresInDays: null })).json();
    expect((await (await mcp(token)).call("connector_call", { connector: "Board", tool: "find_card", arguments: { q: "b" } })).text).toBe("Card: b");
    const reader = (await admin.post("/api/tokens", { name: "Reader", workspaceIds: [team], readOnly: true, expiresInDays: null })).json().token;
    expect((await (await mcp(reader)).tools()).some((x) => x.name.startsWith("connector_"))).toBe(false);

    // Agents can add connectors for their owner when asked, while DELETE stays human-only and addresses stay hidden.
    const as = { authorization: `Bearer ${agent.token}` };
    const plain = new Client(app);
    expect((await plain.request("GET", "/api/connectors", undefined, as)).json().connectors[0].url).toBeNull();
    expect((await plain.request("DELETE", `/api/connectors/${connector.id}`, undefined, as)).statusCode).toBe(403);
    const addedByAgent = await agent.call("connector_add", { name: "Board Copy", url: board.url, token: "key-1", header: "X-Key" });
    expect(addedByAgent.error).toBe(false);
    expect(JSON.parse(addedByAgent.text)).toMatchObject({ name: "Board Copy", state: "ok" });

    const lea = await inviteUser(app, admin, { name: "Lea", email: "lea@example.com", password: "a-long-password-1" });
    await admin.put(`/api/workspaces/${team}/members`, { userId: await lea.id(), role: "editor" });
    expect((await lea.get("/api/connectors")).json().connectors).toEqual([]);
    expect((await lea.post(`/api/connectors/${connector.id}/call`, { tool: "find_card", arguments: { q: "x" } })).statusCode).toBe(404);
    expect((await (await cli(lea, "codex-lea")).tools()).some((x) => x.name === "connector_list")).toBe(false);

    // At work for Lea, the agent leaves its owner's accounts alone.
    await admin.patch(`/api/spaces/${team}/agents/${agent.id}`, { accepts: { capabilities: [], tokenBudget: null, until: null } });
    const task = (await lea.post(`/api/spaces/${team}/agents/tasks`, { title: "T", acceptanceCriteria: "- ok", assigneeAgentIds: [agent.id] })).json()
      .task as AgentTaskInfo;
    expect(await agent.call("task_claim", { task_id: task.id })).toMatchObject({ error: true });
    await admin.post(`/api/spaces/${team}/agents/tasks/${task.id}/invitation`, { agentId: agent.id, accept: true });
    expect(await agent.call("task_claim", { task_id: task.id })).toMatchObject({ error: false });
    expect((await agent.call("connector_call", { connector: "Board", tool: "find_card", arguments: { q: "secret" } })).text).toContain("[others_task]");
    expect((await agent.call("connector_add", { name: "Sneaky", url: board.url })).text).toContain("[others_task]");
    expect(board.state.calls).toEqual(["login", "b"]);
  });

  it("can lose a tool, be turned off, get another key and go away", async () => {
    const board = await start("key");
    const { connector } = await add(admin, { name: "Board", url: board.url });
    expect(connector.state).toBe("token_needed");
    const path = `/api/connectors/${connector.id}`;
    expect((await admin.patch(path, { token: "wrong", header: "X-Key" })).json().connector.state).toBe("refused");
    expect((await admin.patch(path, { token: "key-1", header: "X-Key" })).json().connector.state).toBe("ok");
    const agent = await cli(admin, "codex-a");
    await admin.patch(path, { toolsOff: ["drop_board"] });
    expect((await agent.call("connector_call", { connector: "Board", tool: "drop_board" })).text).toContain("[tool_off]");
    expect((await agent.call("connector_list")).text).not.toContain("drop_board");
    // The key is changed there: said plainly.
    board.state.valid = "key-2";
    expect((await agent.call("connector_call", { connector: "Board", tool: "find_card", arguments: { q: "x" } })).text).toContain("[connector_refused]");
    await admin.patch(path, { enabled: false });
    expect((await agent.tools()).some((x) => x.name === "connector_call")).toBe(false);
    expect((await admin.post(`${path}/call`, { tool: "find_card" })).json().error).toBe("connector_off");
    expect((await add(admin, { name: "board", url: board.url })).connector.name).toBe("board 2");
    await admin.delete(path);
    expect((await admin.get("/api/connectors")).json().connectors).toHaveLength(1);
  });

  it("are signed in to by their person alone, and stay so", async () => {
    const board = await start("login");
    const made = await add(admin, { name: "Board", url: board.url });
    expect(made.connector.state).toBe("signin");
    const at = new URL(made.authorizeUrl!);
    expect(at.pathname).toBe("/authorize");
    expect(at.searchParams.get("redirect_uri")).toBe("http://localhost:3000/connectors/callback");
    const state = at.searchParams.get("state")!;
    // Someone else led to this address gives nothing away.
    const lea = await inviteUser(app, admin, { name: "Lea", email: "lea@example.com", password: "a-long-password-1" });
    expect((await lea.post("/api/connectors/callback", { state, code: "code-1" })).statusCode).toBe(404);
    expect((await admin.post("/api/connectors/callback", { state: `${state}x`, code: "code-1" })).json().error).toBe("login_expired");
    expect((await admin.post("/api/connectors/callback", { state, code: "code-1" })).json().connector.state).toBe("ok");
    expect((await admin.post("/api/connectors/callback", { state, code: "code-1" })).json().error).toBe("login_expired");

    const agent = await cli(admin, "codex-a");
    const find = (q: string) => agent.call("connector_call", { connector: "Board", tool: "find_card", arguments: { q } });
    expect((await find("a")).text).toBe("Card: a");
    // The key runs out: renewed once, however many ask at the same time.
    board.state.valid = "key-2";
    expect((await Promise.all([find("b"), find("c"), find("d")])).map((x) => x.text)).toEqual(["Card: b", "Card: c", "Card: d"]);
    expect(board.state.refreshes).toBe(1);
    // Access withdrawn there: its person has to sign in again.
    board.state.valid = "key-3";
    board.state.refresh = "gone";
    expect((await find("e")).text).toContain("[connector_signin]");
    const again = (await admin.post(`/api/connectors/${made.connector.id}/check`)).json() as ConnectorResponse;
    expect(again.authorizeUrl).toContain("/authorize");
    expect(board.state.registered).toBe(1);
  });

  it("never reach the server's own network, unless it is allowed", async () => {
    const board = await start("open");
    await admin.put("/api/admin/settings", { webhookPrivateNetworks: false });
    expect((await add(admin, { name: "Board", url: board.url })).connector.state).toBe("private");
    expect((await admin.post("/api/connectors", { name: "x", url: "file:///etc/passwd" })).statusCode).toBe(400);
    await admin.put("/api/admin/settings", { webhookPrivateNetworks: true });
    expect((await add(admin, { name: "Open", url: board.url })).connector.state).toBe("ok");
    await board.close();
    services.length = 0;
    expect((await add(admin, { name: "Gone", url: board.url })).connector).toMatchObject({ state: "unreachable" });
  });

  it("falls back to loopback OAuth callback when a public redirect URI is rejected, accepts pasted callback URLs, and refreshes tokens", async () => {
    const publicApp = await makeApp(undefined, { APP_URL: "https://notes.example.com" });
    try {
      const owner = await setupAdmin(publicApp);
      await owner.put("/api/admin/settings", { webhookPrivateNetworks: true });

      // Canva-style: accepts public redirect_uri at /register, then returns 400 "Invalid redirect URI." at /authorize.
      const canvaLike = await start("login-loopback-authorize");
      const made = await add(owner, { name: "Canva", url: canvaLike.url });
      expect(made.connector).toMatchObject({ state: "signin", loopback: true });
      const at = new URL(made.authorizeUrl!);
      expect(at.searchParams.get("redirect_uri")).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/connectors\/callback$/);
      expect(canvaLike.state.registered).toBe(2); // First public, then re-registered for loopback.

      const state = at.searchParams.get("state")!;
      const redirectUri = at.searchParams.get("redirect_uri")!;

      // Invalid callback URL, mismatched connector id, and OAuth error callbacks are cleanly rejected.
      expect((await owner.post("/api/connectors/callback", { callbackUrl: "https://example.com/nope", connectorId: made.connector.id })).json().error).toBe(
        "invalid_callback_url",
      );
      expect(
        (await owner.post("/api/connectors/callback", { callbackUrl: `${redirectUri}?code=code-1&state=${state}`, connectorId: "other-id" })).json().error,
      ).toBe("login_mismatch");
      expect(
        (
          await owner.post("/api/connectors/callback", {
            callbackUrl: `${redirectUri}?error=access_denied&error_description=User+cancelled&state=${state}`,
            connectorId: made.connector.id,
          })
        ).json(),
      ).toMatchObject({ error: "login_failed", message: "User cancelled" });

      // Pasting the full 127.0.0.1 callback URL completes OAuth with the matching loopback redirect_uri.
      const done = (
        await owner.post("/api/connectors/callback", {
          callbackUrl: `  ${redirectUri}?code=code-1&state=${encodeURIComponent(state)}  `,
          connectorId: made.connector.id,
        })
      ).json() as ConnectorResponse;
      expect(done.connector).toMatchObject({ state: "ok", loopback: true });
      expect(canvaLike.state.tokenRedirectUri).toBe(redirectUri);

      // Tool calls work, and expired tokens auto-refresh without needing re-login.
      expect((await owner.post(`/api/connectors/${made.connector.id}/call`, { tool: "find_card", arguments: { q: "design" } })).json()).toEqual({
        isError: false,
        content: [{ type: "text", text: "Card: design" }],
      });
      canvaLike.state.valid = "key-2";
      expect((await owner.post(`/api/connectors/${made.connector.id}/call`, { tool: "find_card", arguments: { q: "poster" } })).json()).toEqual({
        isError: false,
        content: [{ type: "text", text: "Card: poster" }],
      });
      expect(canvaLike.state.refreshes).toBe(1);

      // DCR-strict server: rejects non-loopback redirect_uri right at /register.
      const dcrStrict = await start("login-loopback-register");
      const strictMade = await add(owner, { name: "Strict", url: dcrStrict.url });
      expect(strictMade.connector).toMatchObject({ state: "signin", loopback: true });
      const strictAt = new URL(strictMade.authorizeUrl!);
      expect(strictAt.searchParams.get("redirect_uri")).toBe(redirectUri);
      const strictState = strictAt.searchParams.get("state")!;
      const strictDone = (
        await owner.post("/api/connectors/callback", { callbackUrl: `${redirectUri}?code=code-1&state=${strictState}` })
      ).json() as ConnectorResponse;
      expect(strictDone.connector.state).toBe("ok");

      // Manual loopback toggle via PATCH re-registers with loopback (and can be switched back).
      const normal = await start("login");
      const normalMade = await add(owner, { name: "Normal", url: normal.url });
      expect(normalMade.connector).toMatchObject({ state: "signin", loopback: false });
      expect(new URL(normalMade.authorizeUrl!).searchParams.get("redirect_uri")).toBe("https://notes.example.com/connectors/callback");
      const switched = (await owner.patch(`/api/connectors/${normalMade.connector.id}`, { loopback: true })).json() as ConnectorResponse;
      expect(switched.connector).toMatchObject({ state: "signin", loopback: true });
      expect(new URL(switched.authorizeUrl!).searchParams.get("redirect_uri")).toBe(redirectUri);
      const switchedBack = (await owner.patch(`/api/connectors/${normalMade.connector.id}`, { loopback: false })).json() as ConnectorResponse;
      expect(switchedBack.connector).toMatchObject({ state: "signin", loopback: false });
      expect(new URL(switchedBack.authorizeUrl!).searchParams.get("redirect_uri")).toBe("https://notes.example.com/connectors/callback");
    } finally {
      await publicApp.close();
    }
  });
});
