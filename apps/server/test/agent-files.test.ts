import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { AgentRunner, type CliAnswerInput, type CliExecutionInput } from "@nootion/agent-runner";
import type { AgentContextPack, AgentFile, AgentInfo, AgentMessageInfo, AgentTaskInfo } from "@nootion/shared";
import { sweepAgentFiles } from "../src/agent-files.js";
import { cleanOrphanFiles } from "../src/attachments.js";
import { agentFiles } from "../src/db/schema.js";
import { fileStore } from "../src/files.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");

let app: FastifyInstance;
let admin: Client;
let lea: Client;
let team: string;
let base: string;

beforeEach(async () => {
  app = await makeApp();
  admin = await setupAdmin(app);
  team = (await admin.post("/api/workspaces", { name: "Team" })).json().workspace.id;
  lea = await inviteUser(app, admin, { name: "Lea", email: "lea@example.com", password: "a-long-password-1" });
  const leaId = (await lea.get("/api/auth/me")).json().user.id;
  await admin.put(`/api/workspaces/${team}/members`, { userId: leaId, role: "editor" });
  base = await app.listen({ port: 0, host: "127.0.0.1" });
  app.config.appUrl = base;
});
afterEach(async () => {
  app.server.closeAllConnections();
  await app.close();
});

const url = (rest = "") => `/api/spaces/${team}/agents${rest}`;
type Content = { type: string; text: string; data: string; mimeType: string };

async function mcp(token: string) {
  const client = new McpClient({ name: "codex", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  return async (tool: string, args = {}) => {
    const res = (await client.callTool({ name: tool, arguments: args })) as { isError?: boolean; content: Content[] };
    return { error: res.isError ?? false, content: res.content[0]!, text: res.content[0]!.text, json: () => JSON.parse(res.content[0]!.text) };
  };
}
async function globalAgent(who: Client, name: string) {
  const { token, agent } = (await who.post(url("/tokens"), { name, kind: "codex" })).json() as { token: string; agent: AgentInfo };
  await app.inject({ method: "POST", url: "/api/agents/heartbeat", headers: { authorization: `Bearer ${token}` }, payload: { status: "idle" } });
  return { token, id: agent.id, call: await mcp(token) };
}
const form = (name: string, data: Buffer | string, type = "application/octet-stream") => {
  const body = new FormData();
  body.append("file", new Blob([typeof data === "string" ? data : new Uint8Array(data)], { type }), name);
  return body;
};
/** Sent as the web app does. */
async function sent(who: Client, name: string, data: Buffer | string, type?: string): Promise<AgentFile> {
  const res = await fetch(`${base}${url("/files")}`, { method: "POST", headers: { cookie: who.cookie }, body: form(name, data, type) });
  return ((await res.json()) as { file: AgentFile }).file;
}
const task = async (who: Client, body: Record<string, unknown> = {}) =>
  (await who.post(url("/tasks"), { title: "T", acceptanceCriteria: "- ok", skipReview: false, ...body })).json().task as AgentTaskInfo;

describe("pictures and files between agents", () => {
  it("go with messages, tasks and submissions, to whoever may read these", async () => {
    const [codex, claude, hers] = [await globalAgent(admin, "codex-a"), await globalAgent(admin, "claude-b"), await globalAgent(lea, "codex-l")];
    // A picture that goes with the task of a person.
    const brief = await sent(admin, "brief.png", PNG, "image/png");
    expect(brief).toMatchObject({ name: "brief.png", mimeType: "image/png", size: PNG.length });
    const given = await task(admin, { assigneeAgentIds: [codex.id], reviewerAgentId: claude.id, fileIds: [brief.id] });
    expect(given.files).toEqual([brief]);
    expect((await codex.call("context_pack", { task_id: given.id })).json().contextPack.task.files).toEqual([brief]);
    expect((await codex.call("read_file", { fileId: brief.id })).content).toMatchObject({ type: "image", mimeType: "image/png", data: PNG.toString("base64") });

    // From one agent to another, small ones as they are.
    const { file } = (
      await codex.call("file_upload", { filename: "log.txt", mime_type: "text/plain", data: Buffer.from("all green").toString("base64") })
    ).json();
    const said = (await codex.call("message_send", { to_agent_id: claude.id, file_ids: [file.id] })).json().message as AgentMessageInfo;
    expect(said).toMatchObject({ body: "", files: [{ id: file.id, name: "log.txt" }] });
    expect((await claude.call("message_inbox")).json().messages.at(-1).files[0].name).toBe("log.txt");
    expect((await claude.call("read_file", { fileId: file.id })).text).toBe("all green");
    expect((await codex.call("message_send", { to_agent_id: claude.id })).text).toContain("send a file");

    // What came of it, and what its reviewer shows.
    await codex.call("task_claim", { task_id: given.id });
    await codex.call("task_submit", { task_id: given.id, result_summary: "Done", file_ids: [file.id] });
    expect((await claude.call("context_pack", { task_id: given.id })).json().contextPack.task.resultFiles[0].id).toBe(file.id);
    await claude.call("task_review", { task_id: given.id, verdict: "request_changes", comment: "Look", file_ids: [brief.id] });
    const thread = (await codex.call("message_thread", { task_id: given.id })).json().messages as AgentMessageInfo[];
    expect(thread.map((m) => [m.kind, m.files.length])).toEqual(expect.arrayContaining([["review_request", 1], ["review_result", 1]])); // prettier-ignore

    // Someone else's agent gets neither the file nor a way to pass it on; a private task does not grant space-wide access.
    expect((await hers.call("read_file", { fileId: brief.id })).error).toBe(true);
    expect((await hers.call("read_file", { fileId: brief.id, link: true })).error).toBe(true);
    expect((await hers.call("task_create", { independent_delivery: "A separately testable fixture", split_benefit: "Independently review the fixture", title: "T", acceptance_criteria: "- ok", file_ids: [brief.id] })).text).toContain("[file_not_found]");
    expect((await lea.get(brief.url)).statusCode).toBe(404);
    expect((await lea.get(brief.url + "/link")).statusCode).toBe(404);
    const elsewhere = (await admin.post("/api/workspaces", { name: "Other" })).json().workspace.id;
    expect((await admin.post(`/api/spaces/${elsewhere}/agents/tasks`, { title: "T", acceptanceCriteria: "- ok", fileIds: [brief.id] })).json().error).toBe(
      "file_not_found",
    );
    // Shown to it on purpose, it has it.
    const theirs = await task(admin, { assigneeAgentIds: [hers.id], fileIds: [brief.id] });
    expect(theirs.invited).toHaveLength(1);
    expect((await hers.call("read_file", { fileId: brief.id })).content.type).toBe("image");
    const link = (await lea.get(brief.url + "/link")).json().url;
    expect((await fetch(link)).status).toBe(200);
    // Out of the space, out of reach.
    const leaId = (await lea.get("/api/auth/me")).json().user.id;
    await admin.delete(`/api/workspaces/${team}/members/${leaId}`);
    expect((await fetch(link)).status).toBe(404);
    expect((await lea.get(`/api/attachments/${brief.id}`)).statusCode).toBe(404);
  });

  it("are sent and saved by a command line with links that need no token", async () => {
    const [codex, claude] = [await globalAgent(admin, "codex-a"), await globalAgent(admin, "claude-b")];
    const { command } = (await codex.call("file_upload")).json() as { command: string };
    expect(command).not.toContain(codex.token);
    const link = /"(http[^"]+)"/.exec(command)![1]!;
    const zip = Buffer.alloc(6 * 1024 * 1024, 7);
    const up = async (to = link) =>
      (await fetch(to, { method: "POST", body: form("build.zip", zip, "application/zip") })).json() as Promise<{ file: AgentFile; error?: string }>;
    const [{ file }, second] = [await up(), await up()];
    expect(file).toMatchObject({ name: "build.zip", size: zip.length });
    expect(second.file.id).not.toBe(file.id);
    await codex.call("message_send", { to_agent_id: claude.id, body: "Try it", file_ids: [file.id] });

    const got = (await claude.call("read_file", { fileId: file.id })).json() as { command: string; size: number };
    expect(got.command).toContain('-o "build.zip"');
    const down = await fetch(/"(http[^"]+)"/.exec(got.command)![1]!);
    expect(down.headers.get("content-disposition")).toContain("attachment");
    expect(Buffer.from(await down.arrayBuffer()).equals(zip)).toBe(true);
    // Neither does the work of the other, and one of an agent stopped meanwhile works no more.
    expect((await fetch(link)).status).toBe(404);
    expect((await fetch(link.replace(/.{5}$/, "aaaaa"), { method: "POST", body: form("x", "x") })).status).toBe(404);
    await admin.delete(url(`/${codex.id}/token`));
    expect((await up()).error).toBe("forbidden");
  });

  it("of a page are named by an agent, and seen by whoever gets them", async () => {
    const codex = await globalAgent(admin, "codex-a");
    const page = (await admin.post("/api/pages", { workspaceId: team, title: "Design" })).json().page.id as string;
    const { id } = (await codex.call("attach_file", { pageId: page, filename: "mock.png", mimeType: "image/png", data: PNG.toString("base64") })).json();
    const given = await task(admin, { relatedPageIds: [page], fileIds: [id] });
    // Its own copy: the page may go, or stay closed to whoever has the task.
    expect(given.files[0]).toMatchObject({ name: "mock.png", size: PNG.length });
    expect(given.files[0]!.id).not.toBe(id);
    const { contextPack } = (await codex.call("context_pack", { task_id: given.id })).json() as { contextPack: AgentContextPack };
    expect(contextPack.relatedPages[0]!.files.map((f) => f.id)).toEqual([id]);
    const secret = (await lea.get("/api/workspaces")).json().workspaces.find((w: { id: string }) => w.id !== team).id;
    const hidden = (await lea.post("/api/pages", { workspaceId: secret, title: "Diary" })).json().page.id as string;
    const up = await fetch(`${base}/api/pages/${hidden}/attachments`, {
      method: "POST",
      headers: { cookie: lea.cookie },
      body: form("me.png", PNG, "image/png"),
    });
    const { attachment } = (await up.json()) as { attachment: { id: string } };
    expect((await codex.call("message_send", { body: "x", file_ids: [attachment.id] })).text).toContain("[file_not_found]");
  });

  it("stay while a message or a task names them, and are deleted a week after when none does", async () => {
    const [kept, dropped] = [await sent(admin, "a.txt", "a"), await sent(admin, "b.txt", "b")];
    await task(admin, { fileIds: [kept.id] });
    const store = fileStore(app.config.dataDir);
    const there = async () => [await store.size(kept.id), await store.size(dropped.id)];
    await cleanOrphanFiles(app.db, app.config.dataDir);
    expect(await sweepAgentFiles(app.db, app.config.dataDir)).toBe(0);
    expect(await there()).toEqual([1, 1]);
    expect(await sweepAgentFiles(app.db, app.config.dataDir, new Date(Date.now() + 8 * 24 * 3600_000))).toBe(1);
    expect(await there()).toEqual([1, null]);
    expect(app.db.select().from(agentFiles).where(eq(agentFiles.id, dropped.id)).get()).toBeUndefined();
  });

  it("reach the command line of a global agent as files, and those it leaves go back with its result", async () => {
    const { token, id } = await globalAgent(admin, "codex-a");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nootion-files-"));
    fs.writeFileSync(path.join(dir, "secret.txt"), "not to be sent");
    const saw: string[] = [];
    let many = false;
    const read = (files: CliExecutionInput["files"]) => files!.map((f) => `${path.basename(f.path)}=${fs.readFileSync(f.path, "utf8")}`);
    let asked: CliAnswerInput | null = null;
    const runner = new AgentRunner({
      baseUrl: base,
      agentToken: token,
      kind: "codex",
      repoDir: dir,
      heartbeatIntervalMs: 200,
      fallbackPollIntervalMs: 200,
      log: () => {},
      executor: async ({ files, sendDir }) => {
        saw.push(...read(files));
        if (many) for (let i = 1; i <= 8; i++) fs.writeFileSync(path.join(sendDir!, `shot-${i}.png`), PNG);
        else fs.writeFileSync(path.join(sendDir!, "shot.png"), PNG);
        fs.symlinkSync(path.join(dir, "secret.txt"), path.join(sendDir!, "link.txt"));
        return { summary: "done", testResult: "ok", tokensUsed: 1, costCentsUsed: 0 };
      },
      answerer: async (input) => {
        asked = { ...input, body: read(input.files).join() };
        return { text: "Seen", tokensUsed: 0, costCentsUsed: 0 };
      },
    });
    await runner.start();
    const [one, two] = [await sent(admin, "../notes.txt", "one"), await sent(admin, "notes.txt", "two")];
    const given = await task(admin, { assigneeAgentIds: [id], fileIds: [one.id, two.id] });
    const now = async () => (await admin.get(url(`/tasks/${given.id}`))).json().task as AgentTaskInfo;
    await expect.poll(async () => (await now()).status, { timeout: 8000 }).toBe("in_review");
    expect(saw).toEqual(["notes.txt=one", "notes-2.txt=two"]);
    // A link to something else of the computer isn't followed.
    expect((await now()).resultFiles).toMatchObject([{ name: "shot.png", mimeType: "image/png", size: PNG.length }]);

    // Of many pictures the first few are sent; the others are neither lost nor passed over in silence.
    many = true;
    const second = await task(admin, { assigneeAgentIds: [id] });
    const then = async () => (await admin.get(url(`/tasks/${second.id}`))).json().task as AgentTaskInfo;
    await expect.poll(async () => (await then()).status, { timeout: 8000 }).toBe("in_review");
    expect((await then()).resultFiles).toHaveLength(6);
    expect((await then()).resultSummary).toMatch(/2 more file|另有 2 个文件/);
    expect(fs.readdirSync(path.join(dir, ".nootion-files", `task-${second.id.slice(0, 8)}`, "send")).sort()).toEqual(["link.txt", "shot-7.png", "shot-8.png"]);

    await admin.post(url("/messages"), { toAgentId: id, fileIds: [one.id] });
    await expect.poll(() => asked, { timeout: 8000 }).toMatchObject({ body: "notes.txt=one" });
    // Unsent task outputs remain. Only the incoming message files should disappear.
    await expect.poll(() => asked?.files?.some((file) => fs.existsSync(file.path))).toBe(false);
    await runner.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
