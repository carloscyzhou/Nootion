import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { eq } from "drizzle-orm";
import { MCP_TOOL_GROUPS } from "@nootion/shared";
import { agentActivity, agentEvents, agents, agentTasks, apiTokens } from "../src/db/schema.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";

let app: FastifyInstance;
let boris: Client;
let personal: string;
let team: string;
let base: string;

beforeEach(async () => {
  app = await makeApp();
  boris = await setupAdmin(app);
  personal = await boris.personalWorkspace();
  team = (await boris.post("/api/workspaces", { name: "Équipe" })).json().workspace.id;
  base = await app.listen({ port: 0, host: "127.0.0.1" });
});

afterEach(async () => {
  await app.close();
});

async function token(workspaceIds: string[], readOnly: boolean) {
  return (await boris.post("/api/tokens", { name: "Claude", workspaceIds, readOnly, expiresInDays: null })).json().token as string;
}

async function connect(bearer: string, query = "") {
  const client = new McpClient({ name: "test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp${query}`), { requestInit: { headers: { authorization: `Bearer ${bearer}` } } }));
  return client;
}

const call = async (client: McpClient, name: string, args: Record<string, unknown> = {}) => {
  const res = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
  return { error: res.isError ?? false, text: res.content[0]!.text, json: () => JSON.parse(res.content[0]!.text) };
};

describe("MCP server", () => {
  it("refuses requests without a valid token, pointing to OAuth discovery", async () => {
    const res = await fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe('Bearer resource_metadata="http://localhost:3000/.well-known/oauth-protected-resource/mcp"');
    const bad = await fetch(`${base}/mcp`, { method: "POST", headers: { authorization: "Bearer nt_nope" }, body: "{}" });
    expect(bad.headers.get("www-authenticate")).toContain('error="invalid_token"');
  });

  it("makes folders, and asks before subpages go to the trash", async () => {
    const mine = await connect(await token([personal], false));
    const folder = (await call(mine, "create_folder", { spaceId: personal, title: "二稿" })).json().id;
    const inside = (await call(mine, "create_page", { spaceId: personal, parentId: folder, title: "正文" })).json().id;
    const listed = (await call(mine, "list_pages", { spaceId: personal })).json();
    expect(listed.find((p: any) => p.id === folder).kind).toBe("folder");
    expect(listed.find((p: any) => p.id === inside)).toMatchObject({ kind: "page", parentId: folder });

    const refused = await call(mine, "trash_page", { pageId: folder });
    expect(refused.error).toBe(true);
    expect(refused.text).toContain("正文");
    expect((await call(mine, "list_trash", { spaceId: personal })).json()).toEqual([]);
    expect((await call(mine, "trash_page", { pageId: folder, withSubpages: true })).json().subpages).toEqual([{ id: inside, title: "正文" }]);
    expect((await call(mine, "list_trash", { spaceId: personal })).json()).toEqual([expect.objectContaining({ id: folder, subpages: ["正文"] })]);
    await call(mine, "restore_page", { pageId: folder });
    expect((await call(mine, "list_pages", { spaceId: personal })).json().map((p: any) => p.id)).toEqual(expect.arrayContaining([folder, inside]));

    await call(mine, "move_page", { pageId: inside, parentId: null, index: 0 });
    expect((await call(mine, "trash_page", { pageId: folder })).error).toBe(false);
    expect((await call(mine, "duplicate_page", { pageId: inside })).json().created).toBe(true);
    expect((await call(mine, "update_page", { pageId: inside, fullWidth: true, favorite: true })).error).toBe(false);
    expect((await boris.get("/api/favorites")).json().pages.map((p: any) => p.id)).toEqual([inside]);
  });

  it("comments, goes back to a version, and changes columns", async () => {
    const mine = await connect(await token([personal], false));
    const page = await boris.createPage(personal, "Projet");
    const { threadId } = (await call(mine, "add_comment", { pageId: page, text: "À revoir" })).json();
    expect((await call(mine, "add_comment", { threadId, text: "Fait", resolve: true })).error).toBe(false);
    const threads = (await call(mine, "list_comments", { pageId: page })).json();
    expect(threads[0].comments).toHaveLength(2);
    expect(threads[0].resolvedAt).toBeTruthy();

    await call(mine, "replace_page_content", { pageId: page, markdown: "Un" });
    await call(mine, "replace_page_content", { pageId: page, markdown: "Deux" });
    const versions = (await call(mine, "list_page_versions", { pageId: page })).json();
    let first = "";
    for (const v of versions) if ((await call(mine, "list_page_versions", { pageId: page, versionId: v.id })).text.includes('"Un"')) first = v.id;
    expect((await call(mine, "restore_page_version", { pageId: page, versionId: first })).error).toBe(false);
    expect((await call(mine, "read_page", { pageId: page })).text).toContain("Un");

    const db = (await call(mine, "create_database", { spaceId: personal, title: "Bugs", columns: [{ name: "Etat", type: "select", options: ["Ouvert"] }] })).json().id;
    const { columns } = (await call(mine, "update_database_column", { databaseId: db, column: "etat", name: "État", addOptions: ["Ouvert", "Clos"] })).json();
    expect(columns.at(-1)).toMatchObject({ name: "État", options: ["Ouvert", "Clos"] });
    expect((await call(mine, "add_database_view", { databaseId: db, name: "Tableau", type: "board" })).json().created).toBe(true);
  });

  it("attaches files and reads them", async () => {
    const mine = await connect(await token([personal], false));
    const db = (await call(mine, "create_database", { spaceId: personal, title: "Bugs", columns: [{ name: "截图", type: "file" }] })).json().id;
    const row = (await boris.post(`/api/databases/${db}/rows`, { title: "Bug", values: {} })).json().row.id;
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
    const file = { filename: "截图.png", mimeType: "image/png", data: png.toString("base64") };
    const added = (await call(mine, "attach_file", { pageId: row, column: "截图", ...file })).json();
    const { rows } = (await call(mine, "query_database", { databaseId: db })).json();
    expect(rows[0].values["截图"]).toEqual([{ id: added.id, name: "截图.png" }]);
    const seen = (await mine.callTool({ name: "read_file", arguments: { fileId: added.id } })) as any;
    expect(seen.content[0]).toEqual({ type: "image", mimeType: "image/png", data: file.data });

    const page = await boris.createPage(personal, "Projet");
    await call(mine, "attach_file", { pageId: page, ...file });
    expect((await call(mine, "read_page", { pageId: page })).text).toContain("/api/attachments/");

    const reader = await connect(await token([personal], true));
    expect((await reader.listTools()).tools.map((x) => x.name)).not.toEqual(expect.arrayContaining(["attach_file"]));
    expect((await call(reader, "create_folder", { spaceId: personal, title: "Non" })).error).toBe(true);
  });

  it("looks after to-dos and the schedule, within the token's spaces", async () => {
    const mine = await connect(await token([personal], false));
    const page = await boris.createPage(personal, "Projet");
    await call(mine, "add_task", { text: "Écrire", date: "2026-12-30", pageId: page });
    const { tasks } = (await call(mine, "list_tasks", { until: "2026-12-31" })).json();
    expect(tasks).toEqual([expect.objectContaining({ pageId: page, text: "Écrire", date: "2026-12-30" })]);
    expect((await call(mine, "update_task", { pageId: page, key: tasks[0].key, text: "Écrire", newText: "Relire", date: null })).error).toBe(false);
    const after = (await call(mine, "list_tasks")).json().tasks[0];
    expect(after).toMatchObject({ text: "Relire", date: null });
    expect((await call(mine, "update_task", { pageId: page, key: after.key, text: "Autre", checked: true })).error).toBe(true);
    await call(mine, "update_task", { pageId: page, key: after.key, text: "Relire", date: "2026-12-30", checked: true });
    expect((await call(mine, "list_tasks", { done: true })).json()).toMatchObject({ total: 0, done: [{ text: "Relire", date: "2026-12-30" }] });
    // No page given: the daily note, in the personal space, which this token doesn't reach.
    const other = await connect(await token([team], false));
    expect((await call(other, "add_task", { text: "Nulle part" })).error).toBe(true);
    await call(mine, "add_task", { text: "Aujourd'hui", date: "2026-12-31" });
    expect((await call(mine, "list_agenda", { from: "2026-12-31", to: "2026-12-31" })).json()).toHaveLength(1);
    expect((await call(other, "list_agenda", { from: "2026-12-01", to: "2026-12-31" })).json()).toEqual([]);
    const reader = await connect(await token([personal], true));
    expect((await reader.listTools()).tools.map((t) => t.name)).not.toContain("add_task");
  });

  it("gives read-only tokens the reading tools only", async () => {
    const client = await connect(await token([personal], true));
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(["search", "list_spaces", "list_pages", "read_page", "list_databases", "get_database", "query_database"]));
    expect(names).not.toContain("create_page");
    const full = await connect(await token([personal], false));
    expect((await full.listTools()).tools.map((t) => t.name)).toEqual(expect.arrayContaining(["create_page", "append_to_page", "add_database_row"]));
  });

  it("lists, creates, reads and writes pages within the token's spaces", async () => {
    await boris.createPage(team, "Hors de portée");
    const client = await connect(await token([personal], false));
    const spaces = (await call(client, "list_spaces")).json();
    expect(spaces).toEqual([{ id: personal, name: "Personal space", kind: "personal", role: "owner" }]);
    expect((await call(client, "list_pages", { spaceId: team })).error).toBe(true);

    const created = (await call(client, "create_page", { spaceId: personal, title: "Courses", markdown: "- [ ] Pain\n- [ ] Lait" })).json();
    await call(client, "append_to_page", { pageId: created.id, markdown: "Penser au **fromage**." });
    const read = await call(client, "read_page", { pageId: created.id });
    expect(read.text).toContain('"title": "Courses"');
    expect(read.text).toContain("- [ ] Pain");
    expect(read.text).toContain("Penser au **fromage**.");
    expect((await call(client, "list_pages", { spaceId: personal })).json().map((p: { title: string }) => p.title)).toContain("Courses");

    await call(client, "replace_page_content", { pageId: created.id, markdown: "# Liste\nTout est acheté." });
    expect((await boris.get(`/api/pages/${created.id}/content`)).json().markdown).toBe("# Liste\n\nTout est acheté.");

    // The versions it wrote are marked with the token's name; the activity log lists what it did.
    const versions = (await boris.get(`/api/pages/${created.id}/history`)).json().versions;
    expect(versions[0]).toMatchObject({ agent: "Claude", authors: [{ name: "Boris" }] });
    const activity = (await boris.get("/api/tokens/activity")).json().activity;
    expect(activity.map((a: { action: string }) => a.action)).toEqual(["content.replace", "content.append", "page.create"]);
    expect(activity[0]).toMatchObject({ agent: "Claude", pageId: created.id, pageTitle: "Courses" });
  });

  it("creates, fills and queries databases by column and option names", async () => {
    const client = await connect(await token([personal], false));
    const db = (
      await call(client, "create_database", {
        spaceId: personal,
        title: "Tâches",
        columns: [
          { name: "Statut", type: "select", options: ["À faire", "Fait"] },
          { name: "Échéance", type: "date" },
        ],
      })
    ).json();
    expect(db.columns.map((c: { name: string }) => c.name)).toEqual(["Nom", "Statut", "Échéance"]);
    const row = (await call(client, "add_database_row", { databaseId: db.id, values: { Nom: "Filtre", Statut: "À faire" }, markdown: "Réf. F-12" })).json();
    await call(client, "add_database_row", { databaseId: db.id, values: { Nom: "Pneus", Statut: "Fait" } });
    await call(client, "update_database_row", { databaseId: db.id, rowId: row.id, values: { Échéance: { start: "2026-11-15" } } });

    const open = (await call(client, "query_database", { databaseId: db.id, filters: [{ column: "Statut", operator: "is", value: "À faire" }] })).json();
    expect(open.total).toBe(1);
    expect(open.rows[0]).toMatchObject({ id: row.id, title: "Filtre", values: { Nom: "Filtre", Statut: "À faire", Échéance: { start: "2026-11-15" } } });

    const page = await call(client, "read_page", { pageId: row.id });
    expect(page.text).toContain('"Statut": "À faire"');
    expect(page.text).toContain("Réf. F-12");
    expect((await call(client, "get_database", { databaseId: db.id })).json()).toMatchObject({ rowCount: 2 });

    // A column added later, then filled in an existing row.
    const added = (await call(client, "add_database_column", { databaseId: db.id, name: "Priorité", type: "select", options: ["Haute", "Basse"] })).json();
    expect(added.columns.map((c: { name: string }) => c.name)).toEqual(["Nom", "Statut", "Échéance", "Priorité"]);
    await call(client, "update_database_row", { databaseId: db.id, rowId: row.id, values: { Priorité: "Haute" } });
    const high = (await call(client, "query_database", { databaseId: db.id, filters: [{ column: "Priorité", operator: "is", value: "Haute" }] })).json();
    expect(high.rows.map((r: { id: string }) => r.id)).toEqual([row.id]);
  });

  it("reports API errors to the agent", async () => {
    const client = await connect(await token([personal], false));
    const res = await call(client, "read_page", { pageId: "nope" });
    expect(res.error).toBe(true);
    expect(res.text).toMatch(/\[not_found\] No page "nope"/);
  });
});

describe("Tools changed since the client connected", () => {
  const rpc = (bearer: string, method: string, params: unknown, session?: string) =>
    fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${bearer}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(session ? { "mcp-session-id": session } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
  const spaces = { name: "list_spaces", arguments: {} };

  it("tells a client of another version on its first call, before the answer, once", async () => {
    const bearer = await token([personal], false);
    for (const session of ["0123456789abcdef.old", undefined]) {
      const first = await (await rpc(bearer, "tools/call", spaces, session)).text();
      expect(first.indexOf("notifications/tools/list_changed")).toBeGreaterThan(-1);
      expect(first.indexOf("Personal space")).toBeGreaterThan(first.indexOf("notifications/tools/list_changed"));
      const second = await rpc(bearer, "tools/call", spaces, session);
      expect(second.headers.get("content-type")).toContain("application/json");
      expect(await second.text()).not.toContain("list_changed");
    }
    // A tool that is gone still brings the news.
    expect(await (await rpc(bearer, "tools/call", { name: "gone", arguments: {} }, "0123456789abcdef.other")).text()).toContain("list_changed");
  });

  it("has nothing to tell a client that just connected, until its access changes", async () => {
    const made = (await boris.post("/api/tokens", { name: "Claude", workspaceIds: [personal], readOnly: true, expiresInDays: null })).json();
    const init = await rpc(made.token, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    const session = init.headers.get("mcp-session-id")!;
    expect(session).toMatch(/^[0-9a-f]{16}\./);
    expect(await (await rpc(made.token, "tools/call", spaces, session)).text()).not.toContain("list_changed");
    await boris.patch(`/api/tokens/${made.apiToken.id}`, { name: "Claude", workspaceIds: [personal], readOnly: false });
    expect(await (await rpc(made.token, "tools/call", spaces, session)).text()).toContain("list_changed");
  });

  it("makes a real client read the tools again", async () => {
    const made = (await boris.post("/api/tokens", { name: "Claude", workspaceIds: [personal], readOnly: true, expiresInDays: null })).json();
    const tools: string[][] = [];
    const client = new McpClient(
      { name: "test", version: "1.0.0" },
      { listChanged: { tools: { onChanged: (_e, list) => void tools.push((list ?? []).map((x) => x.name)) } } },
    );
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${made.token}` } } }));
    expect((await client.listTools()).tools.map((x) => x.name)).not.toContain("add_github_to_page");
    await boris.patch(`/api/tokens/${made.apiToken.id}`, { name: "Claude", workspaceIds: [personal], readOnly: false });
    expect((await call(client, "list_spaces")).error).toBe(false);
    await vi.waitFor(() => expect(tools).toHaveLength(1), 3000);
    expect(tools[0]).toContain("add_github_to_page");
    await client.close();
  });
});

describe("OAuth", () => {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const redirect = "https://claude.ai/api/mcp/auth_callback";

  const form = (body: Record<string, string>) =>
    app.inject({
      method: "POST",
      url: "/api/oauth/token",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: new URLSearchParams(body).toString(),
    });

  async function authorize(readOnly: boolean) {
    const reg = await app.inject({
      method: "POST",
      url: "/api/oauth/register",
      headers: { origin: "https://claude.ai" },
      payload: { client_name: "Claude", redirect_uris: [redirect] },
    });
    expect(reg.statusCode, reg.body).toBe(201);
    const clientId = reg.json().client_id as string;
    const info = await boris.get(`/api/oauth/clients/${clientId}?redirect_uri=${encodeURIComponent(redirect)}`);
    expect(info.json()).toEqual({ name: "Claude", redirectHost: "claude.ai" });
    const res = await boris.post("/api/oauth/authorize", {
      clientId,
      redirectUri: redirect,
      codeChallenge: challenge,
      state: "xyz",
      workspaceIds: [personal],
      readOnly,
    });
    expect(res.statusCode, res.body).toBe(200);
    const url = new URL(res.json().redirectUrl);
    expect(url.origin + url.pathname).toBe(redirect);
    expect(url.searchParams.get("state")).toBe("xyz");
    return { clientId, code: url.searchParams.get("code")! };
  }

  it("publishes its metadata", async () => {
    const resource = (await app.inject("/.well-known/oauth-protected-resource/mcp")).json();
    expect(resource).toMatchObject({ resource: "http://localhost:3000/mcp", authorization_servers: ["http://localhost:3000"] });
    const server = (await app.inject("/.well-known/oauth-authorization-server")).json();
    expect(server).toMatchObject({
      issuer: "http://localhost:3000",
      authorization_endpoint: "http://localhost:3000/oauth/authorize",
      token_endpoint: "http://localhost:3000/api/oauth/token",
      registration_endpoint: "http://localhost:3000/api/oauth/register",
      code_challenge_methods_supported: ["S256"],
    });
  });

  it("refuses redirect addresses that are not https or local", async () => {
    const res = await app.inject({ method: "POST", url: "/api/oauth/register", payload: { redirect_uris: ["http://evil.example.com/cb"] } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe("invalid_redirect_uri");
  });

  it("exchanges a code (with PKCE) for tokens limited as the user chose, then renews them", async () => {
    const { clientId, code } = await authorize(true);
    expect(
      (await form({ grant_type: "authorization_code", code, redirect_uri: redirect, client_id: clientId, code_verifier: "x".repeat(43) })).json().error,
    ).toBe("invalid_grant");
    // The code was spent by the failed attempt.
    const again = await authorize(true);
    const res = await form({ grant_type: "authorization_code", code: again.code, redirect_uri: redirect, client_id: again.clientId, code_verifier: verifier });
    expect(res.statusCode, res.body).toBe(200);
    const tokens = res.json();
    expect(tokens).toMatchObject({ token_type: "Bearer", expires_in: 3600, scope: "read" });
    expect(
      (await form({ grant_type: "authorization_code", code: again.code, redirect_uri: redirect, client_id: again.clientId, code_verifier: verifier }))
        .statusCode,
    ).toBe(400);

    const client = await connect(tokens.access_token);
    expect((await client.listTools()).tools.map((t) => t.name)).not.toContain("create_page");
    expect((await call(client, "list_spaces")).json()).toHaveLength(1);

    const listed = (await boris.get("/api/tokens")).json().tokens;
    expect(listed).toEqual([expect.objectContaining({ name: "Claude", app: true, readOnly: true, workspaceIds: [personal] })]);

    const renewed = (await form({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: again.clientId })).json();
    expect(renewed.access_token).not.toBe(tokens.access_token);
    expect((await app.inject({ url: "/api/auth/me", headers: { authorization: `Bearer ${tokens.access_token}` } })).statusCode).toBe(401);
    expect((await app.inject({ url: "/api/auth/me", headers: { authorization: `Bearer ${renewed.access_token}` } })).statusCode).toBe(200);
    expect((await form({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: again.clientId })).json().error).toBe("invalid_grant");

    // Revoking from "My account" disconnects the app.
    await boris.delete(`/api/tokens/${listed[0].id}`);
    expect((await form({ grant_type: "refresh_token", refresh_token: renewed.refresh_token, client_id: again.clientId })).statusCode).toBe(400);
  });

  it("forgets an app that hasn't used its access for 90 days", async () => {
    const { clientId, code } = await authorize(true);
    const tokens = (await form({ grant_type: "authorization_code", code, redirect_uri: redirect, client_id: clientId, code_verifier: verifier })).json();
    const [listed] = (await boris.get("/api/tokens")).json().tokens;
    const idle = (days: number) => {
      const at = new Date(Date.now() - days * 86_400_000);
      app.db
        .update(apiTokens)
        .set({ createdAt: at, lastUsedAt: at, expiresAt: new Date(at.getTime() + 3600_000) })
        .where(eq(apiTokens.id, listed.id))
        .run();
    };
    idle(89);
    const renewed = await form({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: clientId });
    expect(renewed.statusCode, renewed.body).toBe(200);
    idle(91);
    const late = await form({ grant_type: "refresh_token", refresh_token: renewed.json().refresh_token, client_id: clientId });
    expect(late.json().error).toBe("invalid_grant");
    expect((await boris.get("/api/tokens")).json().tokens).toEqual([]);
  });

  it("is not reachable with a token", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/oauth/authorize",
      headers: { authorization: `Bearer ${await token([personal], false)}` },
      payload: {},
    });
    expect(res.statusCode).toBe(403);
  });

  it("has every tool in docs/MCP.md and in a group, and nothing there that isn't a tool", async () => {
    await boris.post("/api/skills", { name: "One", description: "d", instructions: "i" });
    const registered = (await (await connect(await token([personal], false))).listTools()).tools.map((t) => t.name);
    // Only there with a connector, or with a scoped list.
    const tools = [...registered, "connector_list", "connector_call", "tool_call"].sort();
    const doc = fs.readFileSync(new URL("../../../docs/MCP.md", import.meta.url), "utf8");
    const table = doc.slice(doc.indexOf("| Tool | What it does |"), doc.indexOf("### Prefer an existing task"));
    const named = [...table.matchAll(/^\| ((?:`\w+`(?:, )?)+) \|/gm)].flatMap((m) => [...m[1]!.matchAll(/\w+/g)].map((x) => x[0]));
    expect(named.sort()).toEqual(tools);
    const grouped = new Set<string>(Object.values(MCP_TOOL_GROUPS).flat());
    expect(tools.filter((t) => !grouped.has(t))).toEqual(["mcp_metrics", "tool_call"]);
    expect([...grouped].filter((t) => !tools.includes(t))).toEqual([]);
  });

  it("lets a person's token archive a space, read insights, and restore or delete conversations", async () => {
    const client = await connect(await token([team], false));
    expect((await call(client, "archive_space", { spaceId: team, archived: true })).error).toBe(false);
    expect((await call(client, "list_spaces")).json()).toEqual([expect.objectContaining({ id: team, archivedByMe: true })]);
    expect((await call(client, "archive_space", { spaceId: team, archived: false })).error).toBe(false);
    expect((await call(client, "archive_space", { spaceId: personal, archived: true })).error).toBe(true);

    const made = (await boris.post(`/api/spaces/${team}/agents/tokens`, { name: "Bot", kind: "claude-code" })).json() as { agent: { id: string }; token: string };
    expect((await call(client, "agent_insights", { agent_id: made.agent.id, space_id: team, range: "24h" })).error).toBe(false);

    const chat = (await boris.post(`/api/spaces/${team}/agents/chats`, { agentId: made.agent.id })).json().chat.id as string;
    await boris.patch(`/api/spaces/${team}/agents/chats/${chat}`, { archived: true });
    expect(await call(client, "chat_unarchive", { ids: [chat], space_id: team, as_agent: "me" })).toMatchObject({ error: false, text: expect.stringContaining(chat) });
    // Not for an agent with a token of its own, nor for one that only reads.
    const agent = await connect(made.token);
    expect((await call(agent, "chat_delete", { ids: [chat], space_id: team })).text).toContain("human_only");
    expect((await app.inject({ method: "POST", url: `/api/workspaces/${team}/archive`, headers: { authorization: `Bearer ${await token([team], true)}` } })).statusCode).toBe(403);
    expect((await call(client, "chat_delete", { ids: [chat], space_id: team, as_agent: "me" })).error).toBe(false);
    expect((await boris.get(`/api/spaces/${team}/agents/chats/${chat}`)).statusCode).toBe(404);
  });

  it("exposes updated task/project/connector/runner-account MCP tools and executes them end-to-end", async () => {
    const client = await connect(await token([personal], false));
    const names = (await client.listTools()).tools.map((t) => t.name);
    for (const expected of [
      "task_pause",
      "task_resume",
      "task_steer",
      "task_rework",
      "task_continue",
      "task_relations",
      "task_tools",
      "task_files",
      "task_file",
      "runner_account_list",
      "connector_update",
      "connector_check",
      "connector_delete",
    ]) {
      expect(names).toContain(expected);
    }
    const listed = (await client.listTools()).tools;
    expect(listed.find((tool) => tool.name === "agent_list")?.description).toContain("gateway login lists the models of its Base URL");
    expect(listed.find((tool) => tool.name === "runner_account_list")?.description).toContain("no ChatGPT or Claude subscription windows");
    expect(listed.find((tool) => tool.name === "runner_account_list")?.description).toContain("kind claude-code");

    const { agent_id: as_agent } = (await call(client, "agent_register", { name: "Sync", space_id: personal })).json();

    // Create & update a project including archived state
    const createdProj = (await call(client, "project_create", { as_agent, name: "MCP Sync Test", space_id: personal })).json().project;
    expect(createdProj.name).toBe("MCP Sync Test");
    const archivedProj = (await call(client, "project_update", { as_agent, project_id: createdProj.id, archived: true, space_id: personal })).json().project;
    expect(archivedProj.archivedAt).toBeTruthy();

    // Create two tasks, update extended fields (depends_on, max_attempts), pause & resume, inspect tools
    const depTask = (
      await call(client, "task_create", {
        independent_delivery: "A separately testable fixture", split_benefit: "Independently review the fixture",
        as_agent,
        title: "Dep task",
        acceptance_criteria: "- [ ] Done",
        project_id: createdProj.id,
        space_id: personal,
      })
    ).json().task;
    const mainTask = (
      await call(client, "task_create", {
        independent_delivery: "A separately testable fixture", split_benefit: "Independently review the fixture",
        as_agent,
        title: "Main task",
        acceptance_criteria: "- [ ] Checked",
        project_id: createdProj.id,
        space_id: personal,
      })
    ).json().task;
    const updatedTask = (
      await call(client, "task_update", {
        as_agent,
        task_id: mainTask.id,
        depends_on: [depTask.id],
        max_attempts: 5,
        space_id: personal,
      })
    ).json().task;
    expect(updatedTask.dependsOn).toEqual([depTask.id]);
    expect(updatedTask.maxAttempts).toBe(5);

    const paused = (await call(client, "task_pause", { as_agent, task_id: mainTask.id, space_id: personal })).json().task;
    expect(paused.status).toBe("paused");
    const resumed = (await call(client, "task_resume", { as_agent, task_id: mainTask.id, space_id: personal })).json().task;
    expect(resumed.status).toBe("todo");

    const toolsRes = (await call(client, "task_tools", { task_id: mainTask.id, space_id: personal })).json();
    expect(Array.isArray(toolsRes.tools)).toBe(true);
    expect((await call(client, "task_tools", { task_id: mainTask.id, space_id: personal, kind: "steps", summary: true, limit: 1 })).json().tools).toEqual([]);

    const accountsRes = (await call(client, "runner_account_list", { space_id: personal })).json();
    expect(Array.isArray(accountsRes.accounts)).toBe(true);
    expect(JSON.stringify(accountsRes)).not.toMatch(/ntr_|nta_|nt_|api[_-]?key|password|secret/i);

    // One card whole, what a proposal may say, and usage told apart.
    const proposed = (
      await call(client, "task_propose", { independent_delivery: "A separately testable fixture", split_benefit: "Independently review the fixture", as_agent, title: "Later", acceptance_criteria: "- ok", token_budget: 5000, model: "m-1", space_id: personal })
    ).json().task;
    expect((await call(client, "task_get", { task_id: proposed.id })).json().task).toMatchObject({ title: "Later", tokenBudget: 5000, model: "m-1", createdByName: "Sync" });
    const mine = (await call(client, "task_create", { independent_delivery: "A separately testable fixture", split_benefit: "Independently review the fixture", as_agent, title: "Mine", acceptance_criteria: "- ok", start_now: true })).json().task;
    const used = { tokens_delta: 30, input_tokens_delta: 20, output_tokens_delta: 10, usage_model: "m-1" };
    expect((await call(client, "task_update_progress", { as_agent, task_id: mine.id, progress_note: "Half", ...used })).error).toBe(false);
    expect(JSON.stringify((await call(client, "task_get", { task_id: mine.id })).json().task)).toMatch(/"model":"m-1"/);
  });

  it("requires independent delivery for agent-created cards and accepts a person's explicit split", async () => {
    const client = await connect(await token([personal], false));
    const { agent_id: as_agent } = (await call(client, "agent_register", { name: "Director", space_id: personal })).json();
    const draft = { title: "CSV export", acceptance_criteria: "- Exports valid CSV", space_id: personal };
    const parent = (await call(client, "task_create", { ...draft, as_agent: "me" })).json().task;
    const split = { ...draft, title: "CSV formatting", parent_task_id: parent.id };
    for (const tool of ["task_create", "task_propose"]) {
      expect((await call(client, tool, { ...split, as_agent, split_approved: true })).text).toContain("[task_split_needs_decision]");
    }
    const reason = { independent_delivery: "An export quoting utility", split_benefit: "Can be reused and unit tested separately" };
    expect((await call(client, "task_create", { ...split, ...reason, as_agent })).json().task.parentTaskId).toBe(parent.id);
    expect((await call(client, "task_create", { ...split, as_agent: "me", split_approved: true })).json().task.parentTaskId).toBe(parent.id);
    expect((await call(client, "task_create", { ...split, ...reason, as_agent, parent_task_id: "invented" })).error).toBe(true);
    expect((await call(client, "task_continue", { ...reason, as_agent, source_task_id: "invented", title: "Follow-up", acceptance_criteria: "- ok" })).error).toBe(true);
  });

  it("reworks, continues and resumes existing tasks instead of opening duplicates, and keeps review and session permissions", async () => {
    const client = await connect(await token([personal], false));
    const { agent_id: as_agent } = (await call(client, "agent_register", { name: "Director", space_id: personal })).json();
    const created = (
      await call(client, "task_create", {
        independent_delivery: "A separately testable fixture", split_benefit: "Independently review the fixture",
        as_agent,
        title: "Ship export",
        acceptance_criteria: "- CSV works",
        skip_review: true,
        start_now: true,
        space_id: personal,
      })
    ).json().task;
    const open = (
      await call(client, "task_create", {
        independent_delivery: "A separately testable fixture", split_benefit: "Independently review the fixture",
        as_agent,
        title: "Still open",
        acceptance_criteria: "- later",
        skip_review: true,
        start_now: true,
        space_id: personal,
      })
    ).json().task;
    const reworkOnOpen = await call(client, "task_rework", { as_agent, task_id: open.id, reason: "too soon", space_id: personal });
    expect(reworkOnOpen.error).toBe(true);

    expect((await call(client, "task_submit", { as_agent, task_id: created.id, result_summary: "CSV done", test_result: "1 passed", space_id: personal })).error).toBe(false);
    expect((await call(client, "task_get", { task_id: created.id })).json().task.status).toBe("done");

    const reworked = await call(client, "task_rework", { as_agent, task_id: created.id, reason: "CSV missing BOM", space_id: personal });
    expect(reworked.error).toBe(false);
    expect(reworked.json().task).toMatchObject({ status: "todo", reworkCount: 1, currentRound: 2 });

    const again = (
      await call(client, "task_create", {
        independent_delivery: "A separately testable fixture", split_benefit: "Independently review the fixture",
        as_agent,
        title: "Ship export again",
        acceptance_criteria: "- CSV works",
        skip_review: true,
        start_now: true,
        space_id: personal,
      })
    ).json().task;
    await call(client, "task_submit", { as_agent, task_id: again.id, result_summary: "done", space_id: personal });
    const continued = (
      await call(client, "task_continue", {
        independent_delivery: "A separately testable fixture", split_benefit: "Independently review the fixture",
        as_agent,
        source_task_id: again.id,
        title: "Add XLSX",
        acceptance_criteria: "- XLSX works",
        relation_type: "continuation",
        space_id: personal,
      })
    ).json().task;
    expect(continued.id).not.toBe(again.id);
    const rels = (await call(client, "task_relations", { task_id: continued.id, space_id: personal })).json().relations;
    expect(rels.some((r: { relationType: string }) => r.relationType === "continuation")).toBe(true);
    const card = (await call(client, "task_get", { task_id: continued.id })).json();
    expect(card.task.relations.some((r: { relationType: string }) => r.relationType === "continuation")).toBe(true);

    const paused = (await call(client, "task_pause", { as_agent, task_id: continued.id, space_id: personal })).json().task;
    expect(paused.status).toBe("paused");
    expect((await call(client, "task_resume", { as_agent, task_id: continued.id, space_id: personal })).json().task.status).toBe("todo");

    const worker = (await boris.post(`/api/spaces/${personal}/agents/tokens`, { name: "Worker", kind: "claude-code" })).json() as { token: string; agent: { id: string } };
    const workerMcp = await connect(worker.token);
    const scoped = await connect(worker.token, "?tools=task");
    expect(scoped.getInstructions()).toContain("tool_call");
    expect(scoped.getInstructions()).toContain("SECURITY BOUNDARY");
    expect(scoped.getInstructions()).not.toContain("pnpm test:related");
    await scoped.close();
    expect(workerMcp.getInstructions()).toContain("SECURITY BOUNDARY");
    expect(workerMcp.getInstructions()).not.toContain("agent_wait");
    expect(client.getInstructions()).toContain("agent_wait");
    const stolen = await call(workerMcp, "task_rework", { task_id: again.id, reason: "not yours", space_id: personal });
    expect(stolen.error).toBe(true);
    expect(stolen.text).toMatch(/not_yours|Only the agent that gave/);

    const teamClient = await connect(await token([team], false));
    const { agent_id: teamAgent } = (await call(teamClient, "agent_register", { name: "TeamDir", space_id: team })).json();
    const teamDone = (
      await call(teamClient, "task_create", {
        independent_delivery: "A separately testable fixture", split_benefit: "Independently review the fixture",
        as_agent: teamAgent,
        title: "Team export",
        acceptance_criteria: "- CSV works",
        skip_review: true,
        start_now: true,
        space_id: team,
      })
    ).json().task;
    expect((await call(teamClient, "task_submit", { as_agent: teamAgent, task_id: teamDone.id, result_summary: "team done", space_id: team })).error).toBe(false);

    const other = await inviteUser(app, boris, { email: "other@example.com", name: "Other", password: "password1234" });
    const otherId = (await other.get("/api/auth/me")).json().user.id as string;
    await boris.put(`/api/workspaces/${team}/members`, { userId: otherId, role: "editor" });
    const otherToken = (await other.post("/api/tokens", { name: "Other", workspaceIds: [team], readOnly: false, expiresInDays: null })).json().token as string;
    const otherMcp = await connect(otherToken);
    const { agent_id: otherAgent } = (await call(otherMcp, "agent_register", { name: "OtherDir", space_id: team })).json();
    const foreign = await call(otherMcp, "task_rework", { as_agent: otherAgent, task_id: teamDone.id, reason: "cross", space_id: team });
    expect(foreign.error).toBe(true);
    const foreignContinue = (
      await call(otherMcp, "task_continue", {
        independent_delivery: "A separately testable fixture", split_benefit: "Independently review the fixture",
        as_agent: otherAgent,
        source_task_id: teamDone.id,
        title: "Other follow-up",
        acceptance_criteria: "- noted",
        continuation_mode: "reuse_session",
        space_id: team,
      })
    ).json().task;
    expect(foreignContinue.cliSessionId ?? null).toBeNull();
    expect(foreignContinue.worktree ?? null).toBeNull();
    const seen = (await call(otherMcp, "task_get", { task_id: teamDone.id, space_id: team })).json().task;
    expect(seen.cliSessionId ?? null).toBeNull();
    expect(seen.worktree ?? null).toBeNull();
    expect(JSON.stringify(seen)).not.toMatch(/ntr_|nta_|api[_-]?key|password/i);
  });

  it("keeps review with the giver after handoff, rejects unauthorized review, and removes relations only for the director", async () => {
    const client = await connect(await token([personal], false));
    const { agent_id: director } = (await call(client, "agent_register", { name: "Director", space_id: personal })).json();
    const workerA = (await boris.post(`/api/spaces/${personal}/agents/tokens`, { name: "WorkerA", kind: "claude-code" })).json() as {
      token: string;
      agent: { id: string };
    };
    const workerB = (await boris.post(`/api/spaces/${personal}/agents/tokens`, { name: "WorkerB", kind: "codex" })).json() as {
      token: string;
      agent: { id: string };
    };
    const outsider = (await boris.post(`/api/spaces/${personal}/agents/tokens`, { name: "Outsider", kind: "antigravity" })).json() as {
      token: string;
      agent: { id: string };
    };
    const mcpA = await connect(workerA.token);
    const mcpB = await connect(workerB.token);
    const mcpOut = await connect(outsider.token);

    const task = (
      await call(client, "task_create", {
        independent_delivery: "A separately testable fixture", split_benefit: "Independently review the fixture",
        as_agent: director,
        title: "Handoff then review",
        acceptance_criteria: "- done",
        assignee_agent_id: workerA.agent.id,
        space_id: personal,
      })
    ).json().task;
    expect((await call(mcpA, "task_claim", { task_id: task.id, space_id: personal })).error).toBe(false);
    expect((await call(mcpA, "task_update_progress", {
      task_id: task.id, space_id: personal, progress_note: "Parsed input", steps: [{ title: "Parse input", done: true }],
    })).error).toBe(false);
    const handed = (await call(mcpA, "task_handoff", {
      task_id: task.id,
      to_agent_id: workerB.agent.id,
      handoff_note: "Parser done; B should finish the export.",
      space_id: personal,
    })).json().task;
    expect(handed.pendingHandoffToAgentId).toBe(workerB.agent.id);
    expect((await call(mcpOut, "task_handoff", {
      task_id: task.id,
      to_agent_id: outsider.agent.id,
      handoff_note: "steal",
      space_id: personal,
    })).error).toBe(true);
    expect((await call(mcpB, "task_claim", { task_id: task.id, space_id: personal })).json().task.assigneeAgentId).toBe(workerB.agent.id);
    expect((await call(mcpB, "task_update_progress", {
      task_id: task.id, space_id: personal, progress_note: "Tested export", steps: [{ title: "Test export", done: true }],
    })).error).toBe(false);
    expect((await call(mcpB, "task_submit", { task_id: task.id, result_summary: "export done", space_id: personal })).error).toBe(false);

    const after = (await call(client, "task_get", { task_id: task.id, space_id: personal })).json().task;
    expect(after.status).toBe("in_review");
    expect(after.createdById).toBe(director);
    expect((await call(mcpB, "task_tools", { task_id: task.id, space_id: personal, round: 1, kind: "steps" })).json().tools)
      .toEqual([
        expect.objectContaining({ name: "Plan", agentId: workerA.agent.id }),
        expect.objectContaining({ name: "Plan", agentId: workerB.agent.id }),
      ]);
    expect((await call(mcpB, "task_tools", { task_id: task.id, space_id: personal, round: 2 })).json().tools).toEqual([]);

    const stolenA = await call(mcpA, "task_review", { task_id: task.id, verdict: "approve", comment: "mine now", space_id: personal });
    expect(stolenA.error).toBe(true);
    expect(stolenA.text).toMatch(/self_review_forbidden|reviewer_required|not_yours/);
    const stolenB = await call(mcpB, "task_review", { task_id: task.id, verdict: "approve", comment: "I did it", space_id: personal });
    expect(stolenB.error).toBe(true);
    expect(stolenB.text).toMatch(/self_review_forbidden|reviewer_required/);
    const stolenOut = await call(mcpOut, "task_review", { task_id: task.id, verdict: "approve", comment: "ok", space_id: personal });
    expect(stolenOut.error).toBe(true);
    expect(stolenOut.text).toMatch(/self_review_forbidden|reviewer_required|not_yours/);

    const approved = await call(client, "task_review", {
      as_agent: director,
      task_id: task.id,
      verdict: "approve",
      comment: "handoff kept review with the giver",
      space_id: personal,
    });
    expect(approved.error).toBe(false);
    expect(approved.json().task.status).toBe("done");

    const left = (
      await call(client, "task_create", { independent_delivery: "A separately testable fixture", split_benefit: "Independently review the fixture", as_agent: director, title: "Left", acceptance_criteria: "- a", space_id: personal })
    ).json().task;
    const right = (
      await call(client, "task_create", { independent_delivery: "A separately testable fixture", split_benefit: "Independently review the fixture", as_agent: director, title: "Right", acceptance_criteria: "- b", space_id: personal })
    ).json().task;
    const added = (
      await call(client, "task_relations", {
        as_agent: director,
        task_id: left.id,
        add_to_task_id: right.id,
        relation_type: "reference",
        space_id: personal,
      })
    ).json().relation;
    expect(added.id).toBeTruthy();
    const denied = await call(mcpA, "task_relations", { task_id: left.id, remove_relation_id: added.id, space_id: personal });
    expect(denied.error).toBe(true);
    expect(denied.text).toMatch(/not_yours|Only the agent that gave/);
    expect((await call(client, "task_relations", { task_id: left.id, space_id: personal })).json().relations.some((r: { id: string }) => r.id === added.id)).toBe(true);
    const removed = await call(client, "task_relations", {
      as_agent: director,
      task_id: left.id,
      remove_relation_id: added.id,
      space_id: personal,
    });
    expect(removed.error).toBe(false);
    expect(removed.json()).toMatchObject({ ok: true });
    expect((await call(client, "task_relations", { task_id: left.id, space_id: personal })).json().relations.some((r: { id: string }) => r.id === added.id)).toBe(false);
  });
});

describe("an agent joined through MCP", () => {
  const events = () => app.db.select().from(agentEvents).all();
  const activity = () => app.db.select().from(agentActivity).all();

  it("signs all that it changes, and nothing is the person's by default", async () => {
    const client = await connect(await token([personal], false));
    // Nobody yet: told to say who it is, and nothing is made.
    for (const [tool, args] of [
      ["task_create", { independent_delivery: "A separately testable fixture", split_benefit: "Independently review the fixture", title: "T", acceptance_criteria: "- ok" }],
      ["message_send", { body: "Hello" }],
      ["memory_write", { scope: "user", kind: "fact", title: "x" }],
      ["project_create", { name: "P" }],
    ] as const)
      expect((await call(client, tool, args)).text, tool).toMatch(/^\[register_first\].*agent_register/);
    expect(app.db.select().from(agentTasks).all()).toEqual([]);
    // A page is made all the same, under the app's name.
    await call(client, "create_page", { spaceId: personal, title: "Before", markdown: "a" });
    expect(activity().at(-1)).toMatchObject({ agent: "Claude", agentId: null });

    const { agent_id: as_agent } = (await call(client, "agent_register", { name: "噜噜 | 统筹与验收", kind: "muse", space_id: personal })).json();
    const row = app.db.select().from(agents).where(eq(agents.id, as_agent)).get()!;
    const { task } = (await call(client, "task_create", { independent_delivery: "A separately testable fixture", split_benefit: "Independently review the fixture", as_agent, title: "T", acceptance_criteria: "- ok" })).json();
    expect(task).toMatchObject({ createdByType: "agent", createdById: as_agent, createdByName: row.name });
    expect((await call(client, "message_send", { as_agent, task_id: task.id, body: "Hello" })).json().message).toMatchObject({ fromType: "agent", fromAgentId: as_agent });
    expect((await call(client, "memory_write", { as_agent, scope: "user", kind: "fact", title: "x" })).json().entry.sourceName).toBe(row.name);
    const { project } = (await call(client, "project_create", { as_agent, name: "P", space_id: personal })).json();
    await call(client, "project_update", { as_agent, project_id: project.id, rules: "R", space_id: personal });
    for (const type of ["task_created", "message_sent", "project_created", "project_updated"]) expect(events().find((e) => e.eventType === type)).toMatchObject({ agentId: as_agent, actorUserId: null });

    // Pages, rows and comments: said, or as the only one there.
    const page = (await call(client, "create_page", { as_agent, spaceId: personal, title: "Page", markdown: "a" })).json().id;
    await call(client, "append_to_page", { pageId: page, markdown: "b" });
    expect((await call(client, "list_page_versions", { pageId: page })).json()[0].agent).toBe(row.name);
    const db = (await call(client, "create_database", { as_agent, spaceId: personal, title: "D" })).json().id;
    const line = (await call(client, "add_database_row", { as_agent, databaseId: db, values: {} })).json().id;
    expect((await call(client, "read_page", { pageId: line })).text).toContain(db);
    const view = (await call(client, "get_database", { databaseId: db })).json().views[0].id;
    expect((await call(client, "update_database_view", { as_agent, databaseId: db, viewId: view, name: "All" })).error).toBe(false);
    expect((await call(client, "get_database", { databaseId: db })).json().views[0].name).toBe("All");
    const signed = activity().filter((a) => a.agentId === row.identityId);
    expect(signed.map((a) => a.action)).toEqual(expect.arrayContaining(["page.create", "content.append", "database.create", "row.create"]));
    expect(signed.every((a) => a.agent === row.name)).toBe(true);
    await call(client, "add_comment", { as_agent, pageId: page, text: "Seen" });
    const [thread] = (await call(client, "list_comments", { pageId: page })).json();
    expect(thread.comments[0]).toMatchObject({ agentName: row.name, authorName: expect.any(String) });
    expect((await call(client, "update_comment", { as_agent, commentId: thread.comments[0].id, text: "Read" })).error).toBe(false);
    expect((await call(client, "delete_comment", { as_agent, commentId: thread.comments[0].id })).error).toBe(false);
    expect((await call(client, "list_comments", { pageId: page })).json()).toEqual([]);

    // Silent for long, it still has to say so: not the person meanwhile.
    app.db.update(agents).set({ status: "offline" }).where(eq(agents.id, as_agent)).run();
    expect((await call(client, "task_create", { independent_delivery: "A separately testable fixture", split_benefit: "Independently review the fixture", title: "T", acceptance_criteria: "- ok" })).text).toContain("[as_agent_required]");
    expect((await call(client, "create_page", { as_agent: "nobody", spaceId: personal, title: "No" })).text).toContain("[unknown_agent]");
  });

  it("is deleted by its person, and what it did stays under its name", async () => {
    const client = await connect(await token([personal, team], false));
    const { agent_id: as_agent } = (await call(client, "agent_register", { name: "Lulu", space_id: team })).json();
    const { task } = (await call(client, "task_create", { independent_delivery: "A separately testable fixture", split_benefit: "Independently review the fixture", as_agent, title: "T", acceptance_criteria: "- ok", start_now: true })).json();
    const at = `/api/spaces/${team}/agents`;
    const lea = await inviteUser(app, boris, { name: "Lea", email: "lea@example.com", password: "a-long-password-1" });
    await boris.put(`/api/workspaces/${team}/members`, { userId: (await lea.get("/api/auth/me")).json().user.id, role: "editor" });
    expect((await lea.delete(`${at}/${as_agent}/token`)).statusCode).toBe(403);
    app.db.update(agents).set({ status: "offline" }).where(eq(agents.id, as_agent)).run();
    expect((await boris.delete(`${at}/${as_agent}/token`)).statusCode).toBe(200);

    expect((await boris.get(at)).json().agents).toEqual([]);
    expect((await boris.get(`${at}/tasks/${task.id}`)).json().task).toMatchObject({ createdByName: "Lulu", assigneeName: "Lulu", status: "blocked" });
    expect((await boris.get(`${at}/events`)).json().events.find((e: any) => e.eventType === "task_created")).toMatchObject({ agentId: as_agent, agentName: "Lulu" });
    expect((await call(client, "message_send", { as_agent, body: "Still here" })).text).toContain("[agent_disconnected]");
    expect((await call(client, "message_send", { body: "Still here", space_id: team })).text).toContain("[register_first]");
  });
});
