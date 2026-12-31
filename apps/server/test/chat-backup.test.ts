import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { eq } from "drizzle-orm";
import yauzl from "yauzl";
import yazl from "yazl";
import {
  CHAT_EXPORT_FORMAT,
  CHAT_EXPORT_VERSION,
  buildExternalChatPrompt,
  type AgentChatInfo,
  type AgentInfo,
  type AgentMessageInfo,
  type ChatExportManifest,
  type ChatImportResult,
} from "@nootion/shared";
import { agentFiles, agentMessages } from "../src/db/schema.js";
import { fileStore } from "../src/files.js";
import { inviteUser, makeApp, setupAdmin, type Client } from "./helpers.js";

let app: FastifyInstance;
let alice: Client;
let bob: Client;
let charlie: Client;
let spaceS: string;
let spaceT: string;
let base: string;
const tempDirs: string[] = [];

beforeEach(async () => {
  app = await makeApp();
  alice = await setupAdmin(app);
  spaceS = (await alice.post("/api/workspaces", { name: "Space S" })).json().workspace.id as string;
  spaceT = (await alice.post("/api/workspaces", { name: "Space T" })).json().workspace.id as string;

  bob = await inviteUser(app, alice, { name: "Bob", email: "bob@example.com", password: "a-long-password-1" });
  const bobId = (await bob.get("/api/auth/me")).json().user.id as string;
  await alice.put(`/api/workspaces/${spaceS}/members`, { userId: bobId, role: "editor" });

  charlie = await inviteUser(app, alice, { name: "Charlie", email: "charlie@example.com", password: "a-long-password-2" });
  const charlieId = (await charlie.get("/api/auth/me")).json().user.id as string;
  await alice.put(`/api/workspaces/${spaceT}/members`, { userId: charlieId, role: "editor" });

  base = await app.listen({ port: 0, host: "127.0.0.1" });
});

afterEach(async () => {
  await app.close();
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const url = (spaceId: string, rest: string) => `/api/spaces/${spaceId}/agents${rest}`;

async function makeAgent(client: Client, spaceId: string, name: string, kind = "claude-code") {
  const { token, agent } = (await client.post(url(spaceId, "/tokens"), { name, kind })).json() as { token: string; agent: AgentInfo };
  const api = async (method: "GET" | "POST" | "PATCH", reqPath: string, payload?: object) => {
    const res = await app.inject({ method, url: reqPath, headers: { authorization: `Bearer ${token}` }, ...(payload ? { payload } : {}) });
    return { status: res.statusCode, ...(res.json() as Record<string, unknown>) } as { status: number; [k: string]: any };
  };
  await api("POST", "/api/agents/heartbeat", { status: "idle" });
  return { id: agent.id, name: agent.name, token, api };
}

async function makePersonalToken(client: Client, workspaceIds: string[], name = "ExtMcp") {
  return (await client.post("/api/tokens", { name, workspaceIds, readOnly: false, expiresInDays: null })).json().token as string;
}

async function connectMcp(bearer: string) {
  const client = new McpClient({ name: "ext-chat-test", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${bearer}` } },
    }),
  );
  return client;
}

async function callTool(client: McpClient, name: string, args: Record<string, unknown> = {}) {
  const res = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
  const text = res.content[0]?.text ?? "";
  return { error: res.isError ?? false, text, json: () => JSON.parse(text) };
}

function buildMultipart(fields: Record<string, string>, file?: { field: string; filename: string; contentType: string; data: Buffer }) {
  const boundary = `----nootion-test-${Math.random().toString(16).slice(2)}`;
  const chunks: Buffer[] = [];
  for (const [k, v] of Object.entries(fields)) {
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`, "utf8"));
  }
  if (file) {
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${file.field}"; filename="${file.filename}"\r\nContent-Type: ${file.contentType}\r\n\r\n`,
        "utf8",
      ),
    );
    chunks.push(file.data);
    chunks.push(Buffer.from("\r\n", "utf8"));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`, "utf8"));
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    payload: Buffer.concat(chunks),
  };
}

async function uploadAgentFile(client: Client, spaceId: string, filename: string, data: Buffer, contentType = "text/plain") {
  const form = buildMultipart({}, { field: "file", filename, contentType, data });
  const res = await app.inject({
    method: "POST",
    url: url(spaceId, "/files"),
    headers: { cookie: client.cookie, "content-type": form.contentType },
    payload: form.payload,
  });
  expect(res.statusCode).toBe(200);
  return (res.json() as { file: { id: string; name: string; url: string } }).file;
}

async function readZipEntries(buf: Buffer): Promise<Map<string, Buffer>> {
  const entries = new Map<string, Buffer>();
  await new Promise<void>((resolve, reject) => {
    yauzl.fromBuffer(buf, { lazyEntries: true }, (err, zip) => {
      if (err || !zip) return reject(err ?? new Error("zip"));
      zip.on("error", reject);
      zip.on("end", resolve);
      zip.on("entry", (entry: yauzl.Entry) => {
        if (entry.fileName.endsWith("/")) return zip.readEntry();
        zip.openReadStream(entry, (err2, stream) => {
          if (err2 || !stream) return reject(err2 ?? new Error("stream"));
          const chunks: Buffer[] = [];
          stream.on("data", (c: Buffer) => chunks.push(c));
          stream.on("error", reject);
          stream.on("end", () => {
            entries.set(entry.fileName, Buffer.concat(chunks));
            zip.readEntry();
          });
        });
      });
      zip.readEntry();
    });
  });
  return entries;
}

async function buildZipBuffer(files: Record<string, Buffer | string>): Promise<Buffer> {
  const zip = new yazl.ZipFile();
  for (const [name, content] of Object.entries(files)) {
    zip.addBuffer(typeof content === "string" ? Buffer.from(content, "utf8") : content, name);
  }
  zip.end();
  const chunks: Buffer[] = [];
  for await (const chunk of zip.outputStream) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

async function importZip(client: Client, spaceId: string, zipBuf: Buffer, fields: Record<string, string> = {}) {
  const form = buildMultipart(fields, { field: "file", filename: "backup.zip", contentType: "application/zip", data: zipBuf });
  return app.inject({
    method: "POST",
    url: url(spaceId, "/chats/import"),
    headers: { cookie: client.cookie, "content-type": form.contentType },
    payload: form.payload,
  });
}

describe("external MCP continuation & chat backup export/import", () => {
  it("allows external authorized MCP to read both project and non-project chats via chat_read using prompt IDs", async () => {
    const aliceAgent = await makeAgent(alice, spaceS, "alice-cli", "claude-code");
    const proj = (await alice.post(url(spaceS, "/projects"), { name: "Alpha" })).json().project.id as string;

    const projectChat = (await alice.post(url(spaceS, "/chats"), { agentId: aliceAgent.id, projectId: proj, title: "Project Thread" })).json().chat as AgentChatInfo;
    const p1 = (await alice.post(url(spaceS, `/chats/${projectChat.id}/messages`), { body: "Design the backup format." })).json().message as AgentMessageInfo;
    await aliceAgent.api("POST", url(spaceS, "/messages"), { replyToId: p1.id, body: "Using version 1 zip with SHA-256 manifest." });

    const personalChat = (await alice.post(url(spaceS, "/chats"), { agentId: aliceAgent.id, projectId: null, title: "Personal Scratchpad" })).json().chat as AgentChatInfo;
    const n1 = (await alice.post(url(spaceS, `/chats/${personalChat.id}/messages`), { body: "Summarize my personal notes." })).json().message as AgentMessageInfo;
    await aliceAgent.api("POST", url(spaceS, "/messages"), { replyToId: n1.id, body: "Here is your non-project summary." });

    // Generate external prompt and verify it contains accurate IDs and zero credentials.
    const promptProject = buildExternalChatPrompt({
      chatId: projectChat.id,
      spaceId: spaceS,
      spaceName: "Space S",
      projectId: proj,
      projectName: "Alpha",
      title: projectChat.title,
      chatUrl: `${base}/agents?space=${spaceS}&project=${proj}&task=chat&chat=${projectChat.id}`,
      mcpUrl: `${base}/mcp`,
    });
    expect(promptProject).toContain(projectChat.id);
    expect(promptProject).toContain(spaceS);
    expect(promptProject).toContain(proj);
    expect(promptProject).toContain("chat_read");

    const promptPersonal = buildExternalChatPrompt({
      chatId: personalChat.id,
      spaceId: spaceS,
      spaceName: "Space S",
      projectId: null,
      title: personalChat.title,
      chatUrl: `${base}/agents?space=${spaceS}&task=chat&chat=${personalChat.id}`,
      mcpUrl: `${base}/mcp`,
    });
    expect(promptPersonal).toContain(personalChat.id);
    expect(promptPersonal).toContain("chat_read");
    expect(promptPersonal).not.toContain(proj);

    const aliceToken = await makePersonalToken(alice, [spaceS]);
    const bobToken = await makePersonalToken(bob, [spaceS]);
    const aliceMcp = await connectMcp(aliceToken);
    const bobMcp = await connectMcp(bobToken);
    try {
      // Alice can read both project and non-project chats via chat_read
      const readProj = (await callTool(aliceMcp, "chat_read", { chat_id: projectChat.id, space_id: spaceS })).json();
      expect(readProj.chat.id).toBe(projectChat.id);
      expect(readProj.messages.map((m: AgentMessageInfo) => m.body)).toEqual([
        "Design the backup format.",
        "Using version 1 zip with SHA-256 manifest.",
      ]);

      const readPersonal = (await callTool(aliceMcp, "chat_read", { chat_id: personalChat.id, space_id: spaceS })).json();
      expect(readPersonal.chat.id).toBe(personalChat.id);
      expect(readPersonal.messages.map((m: AgentMessageInfo) => m.body)).toEqual([
        "Summarize my personal notes.",
        "Here is your non-project summary.",
      ]);

      // Bob can read Alice's shared project chat (readOnly), but CANNOT read Alice's private non-project chat
      const bobReadProj = (await callTool(bobMcp, "chat_read", { chat_id: projectChat.id, space_id: spaceS })).json();
      expect(bobReadProj.chat.readOnly).toBe(true);
      expect(bobReadProj.messages).toHaveLength(2);

      const bobReadPersonal = await callTool(bobMcp, "chat_read", { chat_id: personalChat.id, space_id: spaceS });
      expect(bobReadPersonal.error).toBe(true);
    } finally {
      await aliceMcp.close();
      await bobMcp.close();
    }
  });

  it("exports and re-imports project and non-project chats with attachments, workspace snapshots, remapped IDs/links, summary, and missing files manifest", async () => {
    const aliceAgent = await makeAgent(alice, spaceS, "alice-builder", "claude-code");

    // Set up a temporary git repo so server workspace snapshot export is exercised cleanly.
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "nootion-chat-export-repo-"));
    tempDirs.push(repoDir);
    execFileSync("git", ["init"], { cwd: repoDir });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: repoDir });
    execFileSync("git", ["remote", "add", "origin", "https://github.com/example/repo-proj.git"], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, "notes.md"), "# Working File Snapshot\nhello backup\n", "utf8");
    fs.writeFileSync(path.join(repoDir, ".env"), "SECRET_KEY=super-secret-value\n", "utf8");
    execFileSync("git", ["add", "notes.md"], { cwd: repoDir });
    execFileSync("git", ["commit", "-m", "Add notes"], { cwd: repoDir });
    const commitSha = execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: repoDir, encoding: "utf8" }).trim();

    const proj = (await alice.post(url(spaceS, "/projects"), { name: "RepoProj", repository: "https://github.com/example/repo-proj" })).json().project.id as string;
    const chat = (await alice.post(url(spaceS, "/chats"), { agentId: aliceAgent.id, projectId: proj, title: "Backup Spec" })).json().chat as AgentChatInfo;

    // Upload two real attachments + one whose blob goes missing on disk + one linked task result file.
    const att1 = await uploadAgentFile(alice, spaceS, "spec.txt", Buffer.from("Spec attachment bytes", "utf8"), "text/plain");
    const attMissingBlob = await uploadAgentFile(alice, spaceS, "gone.txt", Buffer.from("will vanish", "utf8"), "text/plain");
    await fileStore(app.config.dataDir).remove(attMissingBlob.id);
    const taskResultFile = await uploadAgentFile(alice, spaceS, "report.md", Buffer.from("# Task Output\nOK", "utf8"), "text/markdown");

    const m1 = (
      await alice.post(url(spaceS, `/chats/${chat.id}/messages`), {
        body: `Review ![spec](/api/attachments/${att1.id}) and token sk-ant-1234567890abcdefghijklmnop`,
        fileIds: [att1.id, attMissingBlob.id],
      })
    ).json().message as AgentMessageInfo;

    const r1 = await aliceAgent.api("POST", url(spaceS, "/messages"), {
      replyToId: m1.id,
      body: `Reviewed [self](/agents?project=${proj}&task=chat&chat=${chat.id}&ref=messages&msgs=${m1.id}) and inline /api/attachments/${att1.id}`,
    });
    expect(r1.status).toBe(200);

    // Summarize up to m1
    await aliceAgent.api("POST", url(spaceS, `/chats/${chat.id}/summary`), {
      summary: `Summary referencing /api/attachments/${att1.id} and Bearer my-secret-jwt-token`,
      seq: m1.seq,
    });

    // Link a task to this chat with a result file, a valid workspace file, a missing workspace file, and a restricted .env path.
    const acted = await aliceAgent.api("POST", url(spaceS, `/chats/${chat.id}/actions`), {
      messageId: m1.id,
      tasks: [{ title: "Build exporter", description: "Implement zip export", acceptance: "Passes tests" }],
    });
    expect(acted.status).toBe(200);
    const taskId = acted.tasks[0].id as string;
    const claimed = await aliceAgent.api("POST", url(spaceS, `/tasks/${taskId}/claim`), { worktree: repoDir, branch: "main" });
    expect(claimed.status).toBe(200);
    const actRes = await aliceAgent.api("POST", url(spaceS, `/tasks/${taskId}/activity`), {
      at: new Date().toISOString(),
      toolCalls: 1,
      filesChanged: 1,
      files: ["notes.md", "does-not-exist.ts", ".env"],
      commits: [{ id: commitSha, title: "Add notes" }],
      tools: [],
      last: true,
    });
    expect(actRes.status).toBe(200);
    const submitted = await aliceAgent.api("POST", url(spaceS, `/tasks/${taskId}/submit`), {
      resultSummary: "Done",
      fileIds: [taskResultFile.id],
      worktree: repoDir,
    });
    expect(submitted.status).toBe(200);

    // Export chat as Alice
    const exportRes = await app.inject({
      method: "GET",
      url: url(spaceS, `/chats/${chat.id}/export`),
      headers: { cookie: alice.cookie },
    });
    expect(exportRes.statusCode).toBe(200);
    expect(exportRes.headers["content-type"]).toContain("application/zip");
    const zipBuf = exportRes.rawPayload;
    const zipEntries = await readZipEntries(zipBuf);

    expect(zipEntries.has("manifest.json")).toBe(true);
    expect(zipEntries.has("integrity.json")).toBe(true);
    expect(zipEntries.has("MISSING-FILES.txt")).toBe(true);

    const manifest = JSON.parse(zipEntries.get("manifest.json")!.toString("utf8")) as ChatExportManifest;
    expect(manifest.format).toBe(CHAT_EXPORT_FORMAT);
    expect(manifest.version).toBe(CHAT_EXPORT_VERSION);
    expect(manifest.source.chatId).toBe(chat.id);

    // Secrets must be redacted in exported manifest
    const manifestRaw = zipEntries.get("manifest.json")!.toString("utf8");
    expect(manifestRaw).not.toContain("sk-ant-1234567890");
    expect(manifestRaw).not.toContain("my-secret-jwt-token");
    expect(manifestRaw).not.toContain("super-secret-value");

    // Verify exported files include att1 (attachment), taskResultFile (task_file), and notes.md (workspace), NEVER .env
    expect(manifest.files.some((f) => f.id === att1.id && f.kind === "attachment")).toBe(true);
    expect(manifest.files.some((f) => f.id === taskResultFile.id && f.kind === "task_file")).toBe(true);
    expect(manifest.files.some((f) => f.kind === "workspace" && f.sourcePath === "notes.md")).toBe(true);
    expect(manifest.files.some((f) => f.sourcePath === ".env")).toBe(false);

    // Verify missingFiles explicitly lists attMissingBlob, does-not-exist.ts, and .env
    expect(manifest.missingFiles).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: attMissingBlob.id, kind: "attachment", reason: "blob_missing" }),
        expect.objectContaining({ path: "does-not-exist.ts", kind: "workspace", reason: "not_found" }),
        expect.objectContaining({ path: ".env", kind: "workspace", reason: "restricted_path" }),
      ]),
    );

    // Re-import into a brand-new conversation (project chat)
    const impRes = await importZip(alice, spaceS, zipBuf, { projectId: proj, agentId: aliceAgent.id });
    expect(impRes.statusCode).toBe(200);
    const imp = impRes.json() as ChatImportResult;

    // Must create a brand-new chat ID and leave original chat completely untouched
    expect(imp.chat.id).not.toBe(chat.id);
    expect(imp.chat.projectId).toBe(proj);
    expect(imp.imported.messages).toBeGreaterThanOrEqual(2);
    expect(imp.imported.attachments).toBe(1);
    expect(imp.imported.taskFiles).toBe(1);
    expect(imp.imported.workspaceFiles).toBe(1);
    expect(imp.imported.remappedReferences).toBeGreaterThanOrEqual(4);
    expect(imp.missingFiles.length).toBeGreaterThanOrEqual(3);

    // Read the newly imported conversation and verify order, content, remapped file IDs, remapped links, summary, and attachment download
    const readImported = (await alice.get(url(spaceS, `/chats/${imp.chat.id}`))).json() as {
      chat: AgentChatInfo;
      messages: AgentMessageInfo[];
    };
    const importedNormal = readImported.messages.filter((m) => !m.id.startsWith("rcpt-"));
    expect(importedNormal.length).toBeGreaterThanOrEqual(2);
    const newM1 = importedNormal[0]!;
    const newR1 = importedNormal[1]!;

    expect(newM1.id).not.toBe(m1.id);
    expect(newM1.fromType).toBe("human");
    expect(newM1.files).toHaveLength(1);
    const newAtt1 = newM1.files[0]!;
    expect(newAtt1.id).not.toBe(att1.id);
    expect(newM1.body).toContain(`/api/attachments/${newAtt1.id}`);
    expect(newM1.body).not.toContain(att1.id);

    expect(newR1.fromType).toBe("agent");
    expect(newR1.replyToId).toBe(newM1.id);
    expect(newR1.body).toContain(`chat=${imp.chat.id}`);
    expect(newR1.body).toContain(`msgs=${newM1.id}`);
    expect(newR1.body).toContain(`/api/attachments/${newAtt1.id}`);
    expect(newR1.body).not.toContain(chat.id);
    expect(newR1.body).not.toContain(att1.id);

    // Summary & summarizedSeq remapped to newM1.seq
    expect(readImported.chat.summary).toContain(`/api/attachments/${newAtt1.id}`);
    expect(readImported.chat.summarizedSeq).toBe(newM1.seq);

    // Verify restored attachment & workspace snapshot bytes are downloadable via /api/attachments/:newId
    const dlAtt = await app.inject({ method: "GET", url: `/api/attachments/${newAtt1.id}`, headers: { cookie: alice.cookie } });
    expect(dlAtt.statusCode).toBe(200);
    expect(dlAtt.rawPayload.toString("utf8")).toBe("Spec attachment bytes");

    const wsRestored = imp.restoredFiles.find((f) => f.kind === "workspace" && f.sourcePath === "notes.md")!;
    expect(wsRestored).toBeTruthy();
    const dlWs = await app.inject({ method: "GET", url: wsRestored.url, headers: { cookie: alice.cookie } });
    expect(dlWs.statusCode).toBe(200);
    expect(dlWs.rawPayload.toString("utf8")).toBe("# Working File Snapshot\nhello backup\n");

    // Verify receipt card preserves extra backup files & missing files manifest
    const receiptMsg = readImported.messages.find((m) => m.id.startsWith("rcpt-import-"));
    expect(receiptMsg).toBeTruthy();
    expect(receiptMsg!.files.some((f) => f.id === wsRestored.newId)).toBe(true);
    expect(receiptMsg!.body).toContain("does-not-exist.ts");

    // Verify original chat history was NOT overwritten
    const readOrig = (await alice.get(url(spaceS, `/chats/${chat.id}`))).json() as { chat: AgentChatInfo; messages: AgentMessageInfo[] };
    expect(readOrig.chat.id).toBe(chat.id);
    expect(readOrig.messages.some((m) => m.id === m1.id)).toBe(true);

    // Also test importing as a NON-PROJECT chat and reading it back (verifies ownChat visibility for agent messages with fromAgentId=null)
    const impNonProjRes = await importZip(alice, spaceS, zipBuf, {});
    expect(impNonProjRes.statusCode).toBe(200);
    const impNonProj = impNonProjRes.json() as ChatImportResult;
    expect(impNonProj.chat.projectId).toBeNull();
    const readNonProj = (await alice.get(url(spaceS, `/chats/${impNonProj.chat.id}`))).json() as { messages: AgentMessageInfo[] };
    expect(readNonProj.messages.some((m) => m.fromType === "human")).toBe(true);
    expect(readNonProj.messages.some((m) => m.fromType === "agent")).toBe(true);
  });

  it("enforces strict validation on format, checksums, paths, size limits, permissions, and cross-user isolation", async () => {
    const aliceAgent = await makeAgent(alice, spaceS, "alice-secret-agent", "claude-code");
    const bobAgent = await makeAgent(bob, spaceS, "bob-agent", "claude-code");
    const proj = (await alice.post(url(spaceS, "/projects"), { name: "SharedProj" })).json().project.id as string;

    // Alice creates a private non-project chat and a shared project chat
    const privateChat = (await alice.post(url(spaceS, "/chats"), { agentId: aliceAgent.id, projectId: null, title: "Alice Private" })).json().chat as AgentChatInfo;
    const privAtt = await uploadAgentFile(alice, spaceS, "secret.txt", Buffer.from("Alice only file", "utf8"));
    await alice.post(url(spaceS, `/chats/${privateChat.id}/messages`), { body: "Private stuff", fileIds: [privAtt.id] });

    const sharedChat = (await alice.post(url(spaceS, "/chats"), { agentId: aliceAgent.id, projectId: proj, title: "Shared with alice-secret-agent" })).json().chat as AgentChatInfo;
    const s1 = (await alice.post(url(spaceS, `/chats/${sharedChat.id}/messages`), { body: "Hello from alice-secret-agent" })).json().message as AgentMessageInfo;
    await aliceAgent.api("POST", url(spaceS, "/messages"), { replyToId: s1.id, body: "alice-secret-agent replied" });

    // 1. Bob cannot export Alice's private non-project chat; Charlie (not in Space S) cannot export or import in Space S
    expect((await app.inject({ method: "GET", url: url(spaceS, `/chats/${privateChat.id}/export`), headers: { cookie: bob.cookie } })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: url(spaceS, `/chats/${sharedChat.id}/export`), headers: { cookie: charlie.cookie } })).statusCode).toBe(404);

    // 2. API/agent tokens are rejected on export and import (human-only)
    const token = await makePersonalToken(alice, [spaceS]);
    expect((await app.inject({ method: "GET", url: url(spaceS, `/chats/${sharedChat.id}/export`), headers: { authorization: `Bearer ${token}` } })).statusCode).toBe(403);

    // 3. Bob exporting Alice's shared project chat receives sanitized output (no private agent name)
    const bobExport = await app.inject({ method: "GET", url: url(spaceS, `/chats/${sharedChat.id}/export`), headers: { cookie: bob.cookie } });
    expect(bobExport.statusCode).toBe(200);
    const bobEntries = await readZipEntries(bobExport.rawPayload);
    const bobManifestText = bobEntries.get("manifest.json")!.toString("utf8");
    expect(bobManifestText).not.toContain("alice-secret-agent");

    // 4. Reject non-ZIP upload
    const badZip = await importZip(alice, spaceS, Buffer.from("not a zip file", "utf8"));
    expect(badZip.statusCode).toBe(400);

    // 5. Reject missing integrity.json
    const noIntegrity = await buildZipBuffer({ "manifest.json": bobEntries.get("manifest.json")! });
    expect((await importZip(alice, spaceS, noIntegrity)).statusCode).toBe(400);

    // 6. Reject tampered manifest (checksum mismatch)
    const tamperedManifest = bobManifestText.replace("Shared with", "Tampered");
    const tamperedZip = await buildZipBuffer({
      "manifest.json": tamperedManifest,
      "integrity.json": bobEntries.get("integrity.json")!,
    });
    expect((await importZip(alice, spaceS, tamperedZip)).statusCode).toBe(400);

    // 7. Reject unsupported version
    const badVerManifest = JSON.stringify({ ...JSON.parse(bobManifestText), version: 99 });
    const badVerIntegrity = JSON.stringify({
      format: CHAT_EXPORT_FORMAT,
      version: 1,
      manifestSha256: createHash("sha256").update(badVerManifest).digest("hex"),
    });
    const badVerZip = await buildZipBuffer({ "manifest.json": badVerManifest, "integrity.json": badVerIntegrity });
    expect((await importZip(alice, spaceS, badVerZip)).statusCode).toBe(400);

    // 8. Reject path traversal (zip-slip) & disallowed top-level paths
    const rawSlipZip = await buildZipBuffer({
      "manifest.json": bobEntries.get("manifest.json")!,
      "integrity.json": bobEntries.get("integrity.json")!,
      "xx/escape.txt": "pwned",
    });
    // Patch the equal-length filename bytes in both local header and central directory to craft a real zip-slip archive.
    const slipZip = Buffer.from(rawSlipZip);
    const needle = Buffer.from("xx/escape.txt", "utf8");
    const evil = Buffer.from("../escape.txt", "utf8");
    for (let pos = slipZip.indexOf(needle); pos !== -1; pos = slipZip.indexOf(needle, pos + needle.length)) {
      evil.copy(slipZip, pos);
    }
    expect((await importZip(alice, spaceS, slipZip)).statusCode).toBe(400);

    const badPrefixZip = await buildZipBuffer({
      "manifest.json": bobEntries.get("manifest.json")!,
      "integrity.json": bobEntries.get("integrity.json")!,
      "evil.sh": "#!/bin/sh",
    });
    expect((await importZip(alice, spaceS, badPrefixZip)).statusCode).toBe(400);

    // 9. Reject foreign agentId on import (Bob cannot assign Alice's agent)
    const wrongAgent = await importZip(bob, spaceS, bobExport.rawPayload, { agentId: aliceAgent.id });
    expect(wrongAgent.statusCode).toBe(400);

    // 10. Reject Charlie (not a member of Space S) importing into Space S
    const foreignSpace = await importZip(charlie, spaceS, bobExport.rawPayload);
    expect(foreignSpace.statusCode).toBe(404);

    // 11. Cross-user smuggling defense: Bob crafts a valid archive referencing Alice's private attachment ID & private chat ID
    const craftedManifest: ChatExportManifest = {
      format: CHAT_EXPORT_FORMAT,
      version: CHAT_EXPORT_VERSION,
      exportedAt: new Date().toISOString(),
      source: { spaceId: spaceS, projectId: null, chatId: "crafted-id", readOnly: false, sanitized: true },
      chat: { title: "Crafted", model: "", effort: "", summary: "", summarizedSeq: 0, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() },
      messages: [
        {
          id: "m1",
          seq: 1,
          fromType: "human",
          senderName: "Bob",
          kind: "message",
          body: `Try stealing [priv](/agents?task=chat&chat=${privateChat.id}) and /api/attachments/${privAtt.id}`,
          fileIds: [privAtt.id],
          mentions: [],
          round: 1,
          createdAt: new Date().toISOString(),
        },
      ],
      references: { referencedChats: [], referencedPages: [], linkedTasks: [] },
      files: [],
      missingFiles: [],
    };
    const craftedStr = JSON.stringify(craftedManifest);
    const craftedZip = await buildZipBuffer({
      "manifest.json": craftedStr,
      "integrity.json": JSON.stringify({
        format: CHAT_EXPORT_FORMAT,
        version: CHAT_EXPORT_VERSION,
        manifestSha256: createHash("sha256").update(craftedStr).digest("hex"),
      }),
    });
    const bobImpRes = await importZip(bob, spaceS, craftedZip, { agentId: bobAgent.id });
    expect(bobImpRes.statusCode).toBe(200);
    const bobImp = bobImpRes.json() as ChatImportResult;

    // Bob's imported message must NOT inherit Alice's privAtt.id in fileIds, and private chat link must be degraded to plain text
    const bobMsgRows = app.db.select().from(agentMessages).where(eq(agentMessages.threadId, `chat:${bobImp.chat.id}`)).all();
    expect(bobMsgRows[0]!.fileIds).toEqual([]);
    expect(bobMsgRows[0]!.body).not.toContain(privateChat.id);
    // Bob still cannot download Alice's private attachment
    const stealAtt = await app.inject({ method: "GET", url: `/api/attachments/${privAtt.id}`, headers: { cookie: bob.cookie } });
    expect(stealAtt.statusCode).toBe(404);
    // And Alice's agentFiles row is untouched
    expect(app.db.select().from(agentFiles).where(eq(agentFiles.id, privAtt.id)).get()).toBeTruthy();
  });
});
