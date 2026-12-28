import { generateKeyPairSync } from "node:crypto";
import fs from "node:fs";
import http2 from "node:http2";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { decodeProtectedHeader } from "jose";
import type { AgentInfo, AgentTaskInfo } from "@nootion/shared";
import { pushDevices, users } from "../src/db/schema.js";
import { apnsSender, fcmSender, pushSettingsFromEnv, type PushPayload } from "../src/push.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";

let app: FastifyInstance;
let boris: Client;
let base: string;
const open: AbortController[] = [];

beforeEach(async () => {
  app = await makeApp();
  boris = await setupAdmin(app);
  base = await app.listen({ port: 0, host: "127.0.0.1" });
});
afterEach(async () => {
  for (const c of open.splice(0)) c.abort();
  await app.close();
});

const register = async (who: Client, body: Record<string, unknown> = {}) =>
  (await who.post("/api/push/devices", { platform: "android", token: null, sandbox: false, name: "Pixel", ...body })).json() as { id: string; secret: string; fcm: null };
const header = (d: { id: string; secret: string }) => ({ "x-nootion-device": `${d.id}.${d.secret}` });

/** The connection of a phone, and what came on it. */
async function connect(device: { id: string; secret: string }, last?: number) {
  const stop = new AbortController();
  open.push(stop);
  const res = await fetch(`${base}/api/push/stream`, { headers: { ...header(device), ...(last ? { "last-event-id": String(last) } : {}) }, signal: stop.signal });
  const got: (PushPayload & { seq: number })[] = [];
  const state = { status: res.status, got, ended: false, stop: () => stop.abort() };
  void (async () => {
    let text = "";
    try {
      for await (const chunk of res.body!) {
        text += Buffer.from(chunk).toString();
        for (let at; (at = text.indexOf("\n\n")) >= 0; text = text.slice(at + 2)) {
          const event = /^id: (\d+)\ndata: (.*)$/.exec(text.slice(0, at));
          if (event) got.push({ seq: Number(event[1]), ...(JSON.parse(event[2]!) as PushPayload) });
        }
      }
    } catch {
      // Stopped by the test.
    }
    state.ended = true;
  })();
  return state;
}

describe("phones", () => {
  it("get notifications on their own connection, and what they missed when they are back", async () => {
    const phone = await register(boris);
    const first = await connect(phone);
    await vi.waitFor(async () => expect((await boris.get("/api/push/devices")).json().devices).toMatchObject([{ name: "Pixel", reachable: true }]));
    expect((await boris.post("/api/push/test")).statusCode).toBe(200);
    await vi.waitFor(() => expect(first.got).toHaveLength(1));
    expect(first.got[0]).toMatchObject({ title: "Nootion", url: "/reminders" });

    first.stop();
    await vi.waitFor(async () => expect((await boris.get("/api/push/devices")).json().devices[0].reachable).toBe(false));
    await boris.post("/api/push/test");
    const back = await connect(phone, first.got[0]!.seq);
    await vi.waitFor(() => expect(back.got).toHaveLength(1));
    expect(back.got[0]!.seq).toBeGreaterThan(first.got[0]!.seq);
  });

  it("belong to one person, until taken off", async () => {
    const alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "motdepasse-alice" });
    const [his, hers] = [await register(boris), await register(alice)];
    const [a, b] = [await connect(his), await connect(hers)];
    await alice.post("/api/push/test");
    await vi.waitFor(() => expect(b.got).toHaveLength(1));
    expect(a.got).toEqual([]);

    expect((await connect({ id: his.id, secret: hers.secret })).status).toBe(401);
    expect((await fetch(`${base}/api/push/stream`)).status).toBe(401);
    expect((await alice.delete(`/api/push/devices/${his.id}`)).statusCode).toBe(404);
    expect((await boris.delete(`/api/push/devices/${his.id}`)).statusCode).toBe(200);
    await vi.waitFor(() => expect(a.ended).toBe(true));
    expect((await connect(his)).status).toBe(401);
    app.db.update(users).set({ disabled: true }).where(eq(users.email, "alice@example.com")).run();
    expect((await connect(hers)).status).toBe(401);

    // An iPhone belongs to whoever signed in on it last.
    const token = "ab".repeat(32);
    await register(boris, { platform: "ios", token });
    await register(boris, { platform: "ios", token });
    expect(app.db.select().from(pushDevices).where(eq(pushDevices.token, token)).all()).toHaveLength(1);
    expect((await boris.post("/api/push/devices", { platform: "ios", token: "../x" })).statusCode).toBe(400);
  });

  it("tell what waits for a person: blocked tasks and questions, once", async () => {
    const pushed = vi.spyOn(app.notifier, "push");
    const space = await boris.personalWorkspace();
    const url = (rest: string) => `/api/spaces/${space}/agents${rest}`;
    const { token, agent } = (await boris.post(url("/tokens"), { name: "codex-a", kind: "codex" })).json() as { token: string; agent: AgentInfo };
    const as = (method: "POST", to: string, payload: object) => app.inject({ method, url: to, headers: { authorization: `Bearer ${token}` }, payload });
    await as("POST", "/api/agents/heartbeat", { status: "idle" });
    const start = async (title: string) => {
      const { task } = (await boris.post(url("/tasks"), { title, acceptanceCriteria: "- ok", assigneeAgentIds: [agent.id] })).json() as { task: AgentTaskInfo };
      expect((await as("POST", url(`/tasks/${task.id}/claim`), {})).statusCode).toBe(200);
      return task;
    };

    const task = await start("Deploy");
    const asked = await as("POST", url("/messages"), { taskId: task.id, kind: "question", body: "Which server?", options: ["A", "B"] });
    expect(asked.statusCode).toBe(200);
    expect(pushed).toHaveBeenCalledTimes(1);
    expect(pushed.mock.calls[0]).toMatchObject([await boris.id(), { title: "codex-a demande", body: "Deploy\nWhich server?\nA / B", url: `/agents?space=${space}&task=${task.id}` }]);
    // Nobody answers: the task waits for the question, which was told already.
    app.agentCollab.sweepTimeouts(new Date(Date.now() + 700_000));
    expect(pushed.mock.calls.filter(([, p]) => p.tag.startsWith("question:"))).toHaveLength(1);

    pushed.mockClear();
    await as("POST", "/api/agents/heartbeat", { status: "idle" });
    const other = await start("Build");
    expect((await as("POST", url(`/tasks/${other.id}/block`), { reason: "No network" })).statusCode).toBe(200);
    expect(pushed.mock.calls).toMatchObject([[await boris.id(), { title: "Bloquée : Build", body: "No network", tag: `task:${other.id}` }]]);

    // The computer went away in the middle of the work.
    pushed.mockClear();
    const third = await start("Test");
    app.agentCollab.sweepTimeouts(new Date(Date.now() + 700_000));
    expect(pushed.mock.calls.map(([, p]) => p.tag)).toEqual([`task:${third.id}`]);
  });
});

const payload: PushPayload = { title: "T", body: "B", url: "/page/1", tag: "t1" };

describe("Apple and Google", () => {
  it("APNs is sent what it wants, and says which phones are gone", async () => {
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const key = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const seen: { headers: http2.IncomingHttpHeaders; body: string }[] = [];
    const answers = [
      [200, ""],
      [410, '{"reason":"Unregistered"}'],
      [403, '{"reason":"InvalidProviderToken"}'],
    ] as const;
    const server = http2.createServer();
    server.on("stream", (stream, headers) => {
      let body = "";
      stream.on("data", (c: Buffer) => (body += c.toString()));
      stream.on("end", () => {
        const [status, text] = answers[seen.push({ headers, body }) - 1]!;
        stream.respond({ ":status": status });
        stream.end(text);
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const at = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const send = apnsSender({ key, keyId: "KEY", teamId: "TEAM", topic: "app.nootion.ios" }, { production: "http://127.0.0.1:1", sandbox: at });
      expect(await send("abc", true, payload)).toBe("ok");
      expect(await send("abc", true, payload)).toBe("gone");
      await expect(send("abc", true, payload)).rejects.toThrow("InvalidProviderToken");
      await expect(send("abc", false, payload)).rejects.toThrow();
      expect(seen[0]!.headers).toMatchObject({ ":path": "/3/device/abc", "apns-topic": "app.nootion.ios", "apns-push-type": "alert" });
      expect(decodeProtectedHeader(String(seen[0]!.headers.authorization).slice(7))).toEqual({ alg: "ES256", kid: "KEY" });
      expect(JSON.parse(seen[0]!.body)).toEqual({ aps: { alert: { title: "T", body: "B" }, sound: "default", "thread-id": "t1" }, url: "/page/1" });
    } finally {
      server.close();
    }
  });

  it("FCM is sent to with a service account, from the files Google gives", async () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nootion-push-"));
    const put = (name: string, value: unknown) => {
      fs.writeFileSync(path.join(dir, name), JSON.stringify(value));
      return path.join(dir, name);
    };
    const env = {
      FCM_SERVICE_ACCOUNT_FILE: put("a.json", { client_email: "a@b", project_id: "p", private_key: privateKey.export({ type: "pkcs8", format: "pem" }) }),
      FCM_GOOGLE_SERVICES_FILE: put("g.json", {
        project_info: { project_id: "p", project_number: "42" },
        client: [{ client_info: { mobilesdk_app_id: "1:42:android:x" }, api_key: [{ current_key: "k" }] }],
      }),
    };
    expect(() => pushSettingsFromEnv({ FCM_SERVICE_ACCOUNT_FILE: env.FCM_SERVICE_ACCOUNT_FILE })).toThrow("FCM_GOOGLE_SERVICES_FILE");
    const settings = pushSettingsFromEnv(env);
    expect(settings).toMatchObject({ apns: null, fcm: { app: { projectId: "p", appId: "1:42:android:x", apiKey: "k", senderId: "42" } } });
    fs.rmSync(dir, { recursive: true });

    const sent: unknown[] = [];
    let gone = false;
    const send = fcmSender(settings.fcm!, (async (url: string, init: RequestInit) => {
      if (url.includes("oauth2")) return Response.json({ access_token: "at", expires_in: 3600 });
      sent.push([url, (init.headers as Record<string, string>).authorization, JSON.parse(init.body as string)]);
      return gone ? Response.json({ error: { details: [{ errorCode: "UNREGISTERED" }] } }, { status: 404 }) : Response.json({});
    }) as typeof fetch);
    expect(await send("tok", payload)).toBe("ok");
    expect(sent).toEqual([
      ["https://fcm.googleapis.com/v1/projects/p/messages:send", "Bearer at", { message: { token: "tok", data: payload, android: { priority: "HIGH", ttl: "86400s" } } }],
    ]);
    gone = true;
    expect(await send("tok", payload)).toBe("gone");
  });
});
