import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import WebSocket, { WebSocketServer } from "ws";
import { instanceSettings } from "../src/db/schema.js";
import { isEncrypted } from "../src/secrets.js";
import { makeApp, setupAdmin, inviteUser } from "./helpers.js";

interface MockDashScope {
  url: string;
  receivedAuth: string[];
  receivedRunTasks: Array<{ model?: string; format?: string; sample_rate?: number }>;
  receivedAudioBytes: number;
  close: () => Promise<void>;
}

async function startMockDashScope(opts: { failTask?: boolean; rejectAuth?: boolean } = {}): Promise<MockDashScope> {
  const receivedAuth: string[] = [];
  const receivedRunTasks: Array<{ model?: string; format?: string; sample_rate?: number }> = [];
  let receivedAudioBytes = 0;

  const wss = new WebSocketServer({
    port: 0,
    verifyClient: opts.rejectAuth
      ? (_info, cb) => cb(false, 401, "Unauthorized")
      : undefined,
  });

  wss.on("connection", (ws, req) => {
    receivedAuth.push(String(req.headers.authorization ?? ""));
    let taskId = "";
    ws.on("message", (data, isBinary) => {
      if (isBinary) {
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
        receivedAudioBytes += buf.length;
        ws.send(
          JSON.stringify({
            header: { event: "result-generated", task_id: taskId },
            payload: { output: { sentence: { text: "你好", sentence_end: false } } },
          }),
        );
        ws.send(
          JSON.stringify({
            header: { event: "result-generated", task_id: taskId },
            payload: { output: { sentence: { text: "你好世界", sentence_end: true } } },
          }),
        );
        return;
      }
      const msg = JSON.parse(data.toString()) as {
        header?: { action?: string; task_id?: string };
        payload?: { model?: string; parameters?: { format?: string; sample_rate?: number } };
      };
      if (msg.header?.action === "run-task") {
        taskId = msg.header.task_id ?? "";
        receivedRunTasks.push({
          model: msg.payload?.model,
          format: msg.payload?.parameters?.format,
          sample_rate: msg.payload?.parameters?.sample_rate,
        });
        if (opts.failTask) {
          ws.send(
            JSON.stringify({
              header: { event: "task-failed", task_id: taskId, error_code: "InvalidParameter", error_message: "bad model" },
            }),
          );
          return;
        }
        ws.send(JSON.stringify({ header: { event: "task-started", task_id: taskId } }));
      } else if (msg.header?.action === "finish-task") {
        ws.send(JSON.stringify({ header: { event: "task-finished", task_id: taskId } }));
        ws.close(1000);
      }
    });
  });

  await new Promise<void>((resolve) => wss.once("listening", () => resolve()));
  const addr = wss.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    url: `ws://127.0.0.1:${port}`,
    receivedAuth,
    receivedRunTasks,
    get receivedAudioBytes() {
      return receivedAudioBytes;
    },
    close: () => new Promise<void>((resolve) => wss.close(() => resolve())),
  };
}

let app: FastifyInstance | null = null;
let mock: MockDashScope | null = null;

afterEach(async () => {
  if (app) {
    await app.close();
    app = null;
  }
  if (mock) {
    await mock.close();
    mock = null;
  }
});

describe("ASR settings, connectivity test, and streaming proxy", () => {
  it("encrypts API key in DB, never leaks it, and enforces admin/user permissions", async () => {
    app = await makeApp();
    const admin = await setupAdmin(app);
    const member = await inviteUser(app, admin, { name: "Bob", email: "bob@example.com", password: "password-bob-123" });

    // Default state: disabled and no key.
    const initial = await admin.get("/api/admin/asr");
    expect(initial.statusCode).toBe(200);
    expect(initial.json().settings).toEqual({
      enabled: false,
      provider: "dashscope",
      model: "fun-asr-realtime",
      hasKey: false,
    });

    // Non-admin cannot access admin endpoints.
    expect((await member.get("/api/admin/asr")).statusCode).toBe(403);
    expect((await member.put("/api/admin/asr", { enabled: true })).statusCode).toBe(403);

    // Save API key & enable.
    const rawKey = "sk-dashscope-secret-test-key";
    const saved = await admin.put("/api/admin/asr", {
      enabled: true,
      provider: "dashscope",
      model: "paraformer-realtime-v2",
      apiKey: rawKey,
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().settings).toEqual({
      enabled: true,
      provider: "dashscope",
      model: "paraformer-realtime-v2",
      hasKey: true,
    });
    expect(saved.body).not.toContain(rawKey);

    // Verify encrypted at rest in SQLite.
    const row = app.db.select().from(instanceSettings).where(eq(instanceSettings.id, "asr")).get();
    const stored = row?.config as { encryptedKey?: string };
    expect(stored.encryptedKey).toBeTruthy();
    expect(isEncrypted(stored.encryptedKey!)).toBe(true);
    expect(stored.encryptedKey).not.toContain(rawKey);

    // Regular member can read status without key.
    const statusRes = await member.get("/api/asr/status");
    expect(statusRes.statusCode).toBe(200);
    expect(statusRes.json().status).toEqual({
      enabled: true,
      provider: "dashscope",
      model: "paraformer-realtime-v2",
    });
    expect(statusRes.body).not.toContain(rawKey);

    // Removing key disables effective status.
    const removed = await admin.put("/api/admin/asr", {
      enabled: true,
      provider: "dashscope",
      model: "paraformer-realtime-v2",
      apiKey: null,
    });
    expect(removed.json().settings.hasKey).toBe(false);
    expect((await member.get("/api/asr/status")).json().status.enabled).toBe(false);
  });

  it("tests DashScope connectivity and reports upstream errors clearly", async () => {
    mock = await startMockDashScope();
    app = await makeApp(undefined, {}, { asrEndpoint: mock.url });
    const admin = await setupAdmin(app);

    // Missing key -> 400.
    const missing = await admin.post("/api/admin/asr/test", {});
    expect(missing.statusCode).toBe(400);

    // Save key and test stored key.
    await admin.put("/api/admin/asr", { enabled: true, model: "fun-asr-realtime", apiKey: "sk-live-key-123" });
    const ok = await admin.post("/api/admin/asr/test", {});
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ ok: true, model: "fun-asr-realtime" });
    expect(mock.receivedAuth).toContain("Bearer sk-live-key-123");
    expect(mock.receivedRunTasks[0]).toEqual({ model: "fun-asr-realtime", format: "pcm", sample_rate: 16000 });

    // Upstream task-failed -> 502.
    await mock.close();
    mock = await startMockDashScope({ failTask: true });
    await app.close();
    app = await makeApp(undefined, {}, { asrEndpoint: mock.url });
    const admin2 = await setupAdmin(app);
    const failed = await admin2.post("/api/admin/asr/test", { apiKey: "sk-bad", model: "paraformer-realtime-v2" });
    expect(failed.statusCode).toBe(502);
    expect(failed.json().message).toContain("bad model");
  });

  it("authenticates /api/asr/ws and proxies streaming PCM audio to DashScope", async () => {
    mock = await startMockDashScope();
    app = await makeApp(undefined, {}, { asrEndpoint: mock.url });
    const admin = await setupAdmin(app);
    await admin.put("/api/admin/asr", { enabled: true, model: "fun-asr-realtime", apiKey: "sk-stream-key" });

    const address = await app.listen({ port: 0, host: "127.0.0.1" });
    const wsBase = address.replace(/^http/, "ws");

    // 1. Unauthenticated connection is rejected with 4401.
    const unauthCode = await new Promise<number>((resolve) => {
      const ws = new WebSocket(`${wsBase}/api/asr/ws`);
      ws.on("close", (code) => resolve(code));
    });
    expect(unauthCode).toBe(4401);

    // 2. Authenticated connection streams PCM and receives ready, partial, final, finished.
    const events: Array<{ type: string; text?: string }> = [];
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(`${wsBase}/api/asr/ws`, {
        headers: { cookie: admin.cookie },
      });
      ws.on("error", reject);
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as { type: string; text?: string };
        events.push(msg);
        if (msg.type === "ready") {
          ws.send(Buffer.alloc(3200, 1));
        } else if (msg.type === "final") {
          ws.send(JSON.stringify({ type: "stop" }));
        } else if (msg.type === "finished") {
          resolve();
        }
      });
    });

    expect(events).toEqual([
      { type: "ready" },
      { type: "partial", text: "你好" },
      { type: "final", text: "你好世界" },
      { type: "finished" },
    ]);
    expect(mock.receivedAudioBytes).toBe(3200);
    expect(mock.receivedAuth).toContain("Bearer sk-stream-key");
  });
});
