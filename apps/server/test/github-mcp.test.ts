import { EventEmitter } from "node:events";
import https from "node:https";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createGithub } from "../src/routes/github.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";

/** GitHub, played by the test: an account with a private repository, an empty one and a public one. */
const SHA = "a".repeat(40);
let asked: { method: string; url: string; auth: string | null }[];
let pushed: Record<string, unknown> | null;
let anonymousLimited: boolean;
let scopes: string | undefined;
let seesPrivate: boolean;
let seesFiles: boolean;

function github(
  method: string,
  url: URL,
  auth: string | null,
  accept: string,
  body: string,
): [status: number, body: unknown, headers?: Record<string, string>] {
  const known = auth === "Bearer good";
  if (auth && !known) return [401, {}];
  const at = decodeURIComponent(url.pathname);
  // raw.githubusercontent.com can't be used for private files.
  if (url.hostname === "raw.githubusercontent.com") return at === "/me/open/main/README.md" ? [200, "# Open"] : [404, "404"];
  if (!auth && anonymousLimited) return [403, {}, { "x-ratelimit-remaining": "0" }];
  const repo = (name: string, priv: boolean) => ({
    full_name: `me/${name}`,
    description: `The ${name} one`,
    private: priv,
    html_url: `https://github.com/me/${name}`,
    default_branch: "main",
    stargazers_count: 0,
    pushed_at: priv ? "2026-12-02" : "2026-12-01",
    permissions: { push: true },
  });
  if (at === "/user") return [200, { login: "me" }, scopes === undefined ? {} : { "x-oauth-scopes": scopes }];
  if (at === "/user/repos") return [200, [repo("open", false), ...(seesPrivate ? [repo("secret", true), repo("empty", true)] : [])]];
  const m = /^\/repos\/me\/(open|secret|empty)(\/.*)?$/.exec(at);
  if (!m || (m[1] !== "open" && !known)) return [404, {}];
  if (!m[2]) return [200, repo(m[1]!, m[1] !== "open")];
  if (m[2] === "/contents/") return seesFiles ? [200, []] : [403, {}];
  if (m[2].startsWith("/git/trees/")) {
    if (m[1] === "empty") return [409, { message: "Git Repository is empty." }];
    return [200, { truncated: false, tree: ["README.md", "src", "src/a b.ts"].map((p) => ({ path: p, type: p === "src" ? "tree" : "blob" })) }];
  }
  if (m[2] === "/contents/src/a b.ts") {
    if (method === "PUT") {
      pushed = JSON.parse(body);
      return [200, { commit: { sha: SHA, html_url: "https://github.com/me/secret/commit/1" }, content: { sha: "b".repeat(40) } }];
    }
    const text = "export const a = 1;\n";
    return accept.includes("raw")
      ? [200, text]
      : [200, { type: "file", sha: SHA, size: text.length, encoding: "base64", content: Buffer.from(text).toString("base64") }];
  }
  if (m[2] === "/contents/README.md")
    return accept.includes("raw")
      ? [200, "# Secret"]
      : [200, { type: "file", sha: SHA, size: 8, encoding: "base64", content: Buffer.from("# Secret").toString("base64") }];
  return [404, {}];
}

let app: FastifyInstance;
let boris: Client;
let personal: string;
let base: string;
let serverToken: string | undefined;

beforeEach(async () => {
  asked = [];
  pushed = null;
  anonymousLimited = false;
  scopes = undefined;
  seesPrivate = seesFiles = true;
  serverToken = process.env.GITHUB_TOKEN;
  delete process.env.GITHUB_TOKEN;
  vi.spyOn(https, "request").mockImplementation(((address: string, options: https.RequestOptions, onAnswer: (res: unknown) => void) => {
    const req = Object.assign(new EventEmitter(), {
      destroy: () => req,
      end: (body?: Buffer) => {
        const headers = options.headers as Record<string, string>;
        const url = new URL(address);
        asked.push({ method: options.method!, url: address, auth: headers.authorization ?? null });
        const [statusCode, answer, more] = github(options.method!, url, headers.authorization ?? null, headers.accept ?? "", body?.toString() ?? "");
        const res = Object.assign(new EventEmitter(), { statusCode, headers: more ?? {}, resume: () => {}, destroy: () => {} });
        onAnswer(res);
        setImmediate(() => {
          res.emit("data", Buffer.from(typeof answer === "string" ? answer : JSON.stringify(answer)));
          res.emit("end");
        });
      },
    });
    return req;
  }) as never);
  app = await makeApp();
  boris = await setupAdmin(app);
  personal = await boris.personalWorkspace();
  base = await app.listen({ port: 0, host: "127.0.0.1" });
});

afterEach(async () => {
  vi.restoreAllMocks();
  if (serverToken !== undefined) process.env.GITHUB_TOKEN = serverToken;
  await app.close();
});

async function connect(readOnly = false) {
  const { token } = (await boris.post("/api/tokens", { name: "Claude", workspaceIds: [personal], readOnly, expiresInDays: null })).json();
  const client = new McpClient({ name: "test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  return { client, token: token as string };
}
const call = async (client: McpClient, name: string, args: Record<string, unknown> = {}) => {
  const res = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
  return { error: res.isError ?? false, text: res.content[0]!.text, json: () => JSON.parse(res.content[0]!.text) };
};
const saveToken = async (token: string) => boris.put("/api/github/tokens/all", { token });

describe("Private GitHub repositories", () => {
  it("lists what the person's tokens reach, and reads private files through the API", async () => {
    expect((await boris.get("/api/github/repos")).json()).toEqual({ token: false, repos: [] });
    expect((await saveToken("good")).statusCode).toBe(200);
    const { repos } = (await boris.get("/api/github/repos")).json();
    expect(repos.map((r: { name: string }) => r.name)).toEqual(["me/secret", "me/empty", "me/open"]);
    expect(repos[0]).toMatchObject({ private: true, canPush: true, branch: "main" });

    expect((await boris.get("/api/github/repo?url=me/secret")).json()).toMatchObject({ private: true, personalToken: true, ref: "main" });
    const file = await boris.get(`/api/github/file?${new URLSearchParams({ owner: "me", repo: "secret", ref: "main", path: "src/a b.ts" })}`);
    expect(file.json()).toEqual({ kind: "text", text: "export const a = 1;\n" });
    expect(asked.some((a) => a.url.includes("raw.githubusercontent.com"))).toBe(false);
    // A public one without a token: not through the API, whose limit is low.
    const bob = await inviteUser(app, boris, { name: "Bob", email: "bob@example.com", password: "motdepasse-bob" });
    expect((await bob.get("/api/github/file?owner=me&repo=open&ref=main&path=README.md")).json().kind).toBe("markdown");
    expect((await bob.get("/api/github/repo?url=me/secret")).json().error).toBe("github_not_found");
  });

  it("says what each saved token opens, and why private repositories stay closed", async () => {
    await saveToken("good");
    const check = async () => (await boris.get("/api/github/tokens/check")).json().checks;
    expect(await check()).toEqual([{ repo: null, login: "me", repos: 3, private: 2, problem: null }]);
    seesFiles = false;
    expect(await check()).toMatchObject([{ problem: "no_contents" }]);
    seesPrivate = false;
    expect(await check()).toMatchObject([{ private: 0, problem: "no_private" }]);
    scopes = "gist, public_repo";
    expect(await check()).toMatchObject([{ problem: "scope" }]);
    // Saved with another APP_SECRET.
    const other = createGithub({ dataDir: app.config.dataDir, appSecret: "another-secret-0123456789" });
    other.setAllToken(await boris.id(), "good");
    expect(await createGithub({ dataDir: app.config.dataDir, appSecret: "test-secret-0123456789" }).checkTokens(await boris.id())).toMatchObject([
      { problem: "unreadable" },
    ]);
  });

  it("opens an empty repository", async () => {
    await saveToken("good");
    const res = await boris.get("/api/github/repo?url=me/empty");
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().entries).toEqual([]);
  });

  it("says what is wrong with the token, not with the requests made without it", async () => {
    await saveToken("good");
    expect((await boris.get("/api/github/repo?url=me/other")).json().error).toBe("github_token_no_repo");
    anonymousLimited = true;
    expect((await boris.get("/api/github/repo?url=me/other")).json().error).toBe("github_token_no_repo");
  });

  it("lets someone who only reads a page save their own token there, for themselves", async () => {
    const team = (await boris.post("/api/workspaces", { name: "Équipe" })).json().workspace.id;
    const page = await boris.createPage(team, "Dépôt");
    const bob = await inviteUser(app, boris, { name: "Bob", email: "bob@example.com", password: "motdepasse-bob" });
    const added = await boris.put(`/api/workspaces/${team}/members`, { userId: await bob.id(), role: "viewer" });
    expect(added.statusCode, added.body).toBe(200);
    expect((await bob.get(`/api/pages/${page}/content`)).statusCode).toBe(200);
    expect((await bob.put(`/api/pages/${page}/content`, { markdown: "x" })).statusCode).not.toBe(200);
    const res = await bob.put("/api/github/token", { url: "me/secret", token: "good", page });
    expect(res.statusCode, res.body).toBe(200);
    expect((await bob.get(`/api/github/repo?url=me/secret&page=${page}`)).json()).toMatchObject({ ownToken: true });
    expect((await boris.get(`/api/github/repo?url=me/secret&page=${page}`)).statusCode).toBe(404);
  });
});

describe("Repositories shared by the page they are in", () => {
  const read = (who: Client, page: string) => who.get(`/api/github/repo?${new URLSearchParams({ url: "me/secret", page })}`);
  const add = (who: Client, body: Record<string, unknown>) => who.put("/api/github/page", { url: "https://github.com/me/secret", ...body });
  let alice: Client;
  let page: string;
  beforeEach(async () => {
    alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "alice-password" });
    page = (await boris.post("/api/pages", { workspaceId: personal, title: "Code" })).json().page.id;
    await boris.put(`/api/pages/${page}/shares`, { userId: await alice.id(), role: "editor" });
    await saveToken("good");
  });

  it("reads with the token of whoever added it, for the page's readers only, reading only", async () => {
    // Its name in the page alone opens nothing, whoever wrote it there.
    expect((await read(alice, page)).statusCode).toBe(404);
    expect((await add(alice, { page })).json()).toEqual({ shared: false });
    expect((await read(boris, page)).json()).toMatchObject({ pageShared: false });

    expect((await add(boris, { page })).json()).toEqual({ shared: true });
    expect((await read(alice, page)).json()).toMatchObject({ private: true, sharedToken: true, pageShared: true, ownToken: false });
    const source = `/api/github/source?${new URLSearchParams({ owner: "me", repo: "secret", ref: "main", path: "README.md", page })}`;
    expect((await alice.get(source)).statusCode).toBe(403);
    const eve = await inviteUser(app, boris, { name: "Eve", email: "eve@example.com", password: "eve-password-1" });
    expect((await read(eve, page)).statusCode).toBe(404);
    expect((await add(eve, { page })).statusCode).toBe(403);

    // Taken back, or its owner's token removed: closed.
    expect((await add(boris, { page, shared: false })).json()).toEqual({ shared: false });
    expect((await read(alice, page)).statusCode).toBe(404);
    await add(boris, { page });
    await boris.put("/api/github/tokens/all", { token: null });
    expect((await read(alice, page)).statusCode).toBe(404);
  });

  it("goes with a copy of the page, and with a block copied to another page", async () => {
    await add(boris, { page });
    const sub = (await boris.post("/api/pages", { workspaceId: personal, parentId: page, title: "Under" })).json().page.id;
    await add(boris, { page: sub });
    // Inside a page Alice may edit.
    const copy = (await alice.post(`/api/pages/${sub}/duplicate`, {})).json().page.id;
    expect(copy).not.toBe(sub);
    expect((await read(alice, copy)).json()).toMatchObject({ sharedToken: true });

    const hers = (await alice.post("/api/pages", { workspaceId: await alice.personalWorkspace(), title: "Hers" })).json().page.id;
    expect((await read(alice, hers)).statusCode).toBe(404);
    expect((await add(alice, { page: hers, from: page })).json()).toEqual({ shared: true });
    expect((await read(alice, hers)).json()).toMatchObject({ sharedToken: true });
    // From a page she can't read: nothing.
    const closed = (await boris.post("/api/pages", { workspaceId: personal, title: "Closed" })).json().page.id;
    await add(boris, { page: closed });
    const other = (await alice.post("/api/pages", { workspaceId: await alice.personalWorkspace(), title: "Other" })).json().page.id;
    expect((await add(alice, { page: other, from: closed })).json()).toEqual({ shared: false });
  });

  it("is shared when added through the MCP", async () => {
    const { client } = await connect();
    await call(client, "add_github_to_page", { url: "me/secret", pageId: page });
    expect((await read(alice, page)).json()).toMatchObject({ sharedToken: true });
  });
});

describe("GitHub through MCP", () => {
  it("adds a private repository to a new page, a file to an existing one, and keeps them when the page is rewritten", async () => {
    await saveToken("good");
    const { client } = await connect();
    expect((await call(client, "list_github_repositories", { query: "SECRET" })).json()).toMatchObject({
      total: 1,
      repositories: [{ name: "me/secret", private: true }],
    });

    const added = (await call(client, "add_github_to_page", { url: "me/secret", spaceId: personal })).json();
    expect(added).toMatchObject({ created: true, repository: "me/secret", private: true });
    const page = `/api/pages/${added.id}`;
    expect((await boris.get(page)).json().page).toMatchObject({ title: "me/secret", fullWidth: true });
    await call(client, "add_github_to_page", { url: "https://github.com/me/secret/blob/main/README.md#L1-L2", pageId: added.id });

    const blocks = async () =>
      (await boris.get(`${page}/content`))
        .json()
        .content.content.filter((b: { type: string }) => b.type.startsWith("github"))
        .map((b: { type: string; attrs: { url: string } }) => [b.type, b.attrs.url]);
    const both = [
      ["githubRepo", "https://github.com/me/secret"],
      ["githubFile", "https://github.com/me/secret/blob/main/README.md#L1-L2"],
    ];
    expect(await blocks()).toEqual(both);
    const { markdown } = (await boris.get(`${page}/content`)).json();
    expect(markdown).toContain("[GitHub: me/secret](https://github.com/me/secret)");
    await call(client, "replace_page_content", { pageId: added.id, markdown: `# Title\n\n${markdown}` });
    expect(await blocks()).toEqual(both);
  });

  it("refuses what it can't show, without making a page", async () => {
    const { client } = await connect();
    expect((await call(client, "list_github_repositories")).text).toContain("No GitHub access token");
    const before = (await call(client, "list_pages", { spaceId: personal })).json().length;
    expect((await call(client, "add_github_to_page", { url: "me/secret", spaceId: personal })).error).toBe(true);
    expect((await call(client, "add_github_to_page", { url: "https://gitlab.com/me/x", spaceId: personal })).error).toBe(true);
    expect((await call(client, "add_github_to_page", { url: "me/open" })).error).toBe(true);
    expect((await call(client, "list_pages", { spaceId: personal })).json()).toHaveLength(before);
  });

  it("reads files and commits a change, logged; a read-only token only reads", async () => {
    await saveToken("good");
    const { client } = await connect();
    const repo = (await call(client, "read_github_repository", { repository: "https://github.com/me/secret", folder: "src" })).json();
    expect(repo).toMatchObject({ private: true, ref: "main", files: ["src/a b.ts"] });
    const read = await call(client, "read_github_file", { repository: "me/secret", path: "src/a b.ts" });
    expect(read.text).toContain(SHA);
    expect(read.text).toContain("export const a = 1;");
    const res = await call(client, "update_github_file", {
      repository: "me/secret",
      path: "src/a b.ts",
      sha: SHA,
      text: "export const a = 2;\n",
      message: "Two",
    });
    expect(res.error, res.text).toBe(false);
    expect(pushed).toMatchObject({ message: "Two", branch: "main", sha: SHA, content: Buffer.from("export const a = 2;\n").toString("base64") });
    expect((await boris.get("/api/tokens/activity")).json().activity[0]).toMatchObject({ action: "github.push", pageId: null });

    const reader = await connect(true);
    const names = (await reader.client.listTools()).tools.map((t) => t.name);
    expect(names).toContain("read_github_file");
    expect(names).not.toContain("add_github_to_page");
    expect(names).not.toContain("update_github_file");
    const auth = { authorization: `Bearer ${reader.token}` };
    expect((await app.inject({ method: "PUT", url: "/api/github/source", headers: auth, payload: {} })).statusCode).toBe(403);
    // The GitHub tokens themselves stay out of a token's reach.
    expect((await app.inject({ url: "/api/github/tokens", headers: auth })).statusCode).toBe(403);
  });
});
