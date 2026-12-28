import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import http2 from "node:http2";
import type { ServerResponse } from "node:http";
import { and, asc, eq, gt, lt } from "drizzle-orm";
import { importPKCS8, SignJWT } from "jose";
import type { PushDevice, PushDeviceInput } from "@nootion/shared";
import type { Db } from "./db/index.js";
import { pushDevices, pushMessages, users } from "./db/schema.js";

// Notifications of the phone apps, on three ways: a connection the Android app keeps open to this server (it needs
// nobody else, also where Google can't be reached), Google's FCM on top of it when set up, and Apple's APNs, the only
// way there is on iPhones. What was sent in the last day is kept, for the phones that were out of reach.

export interface PushPayload {
  title: string;
  body: string;
  /** A path of the app, opened when the notification is touched. */
  url: string;
  /** Two notifications with the same tag are one: the later takes the place of the former. */
  tag: string;
}

/** Apple's push service: the key of a developer account (.p8), and the app it sends to. */
export interface ApnsSettings {
  key: string;
  keyId: string;
  teamId: string;
  /** The bundle id the app was signed with. */
  topic: string;
}

/** Google's: a service account (it sends), and what the app connects with (public). */
export interface FcmSettings {
  account: { client_email: string; private_key: string; project_id: string };
  app: FcmApp;
}
export interface FcmApp {
  projectId: string;
  appId: string;
  apiKey: string;
  senderId: string;
}
export interface PushSettings {
  apns: ApnsSettings | null;
  fcm: FcmSettings | null;
}

/** The settings of both, from files named by environment variables. One that can't be read stops the server: silence would be worse. */
export function pushSettingsFromEnv(env: NodeJS.ProcessEnv): PushSettings {
  const need = (name: string) => {
    const value = env[name]?.trim();
    if (!value) throw new Error(`${name} must be set too.`);
    return value;
  };
  const apns = env.APNS_KEY_FILE?.trim()
    ? { key: fs.readFileSync(env.APNS_KEY_FILE.trim(), "utf8"), keyId: need("APNS_KEY_ID"), teamId: need("APNS_TEAM_ID"), topic: need("APNS_TOPIC") }
    : null;
  if (!env.FCM_SERVICE_ACCOUNT_FILE?.trim()) return { apns, fcm: null };
  const account = JSON.parse(fs.readFileSync(env.FCM_SERVICE_ACCOUNT_FILE.trim(), "utf8")) as FcmSettings["account"];
  const google = JSON.parse(fs.readFileSync(need("FCM_GOOGLE_SERVICES_FILE"), "utf8")) as {
    project_info: { project_id: string; project_number: string };
    client: { client_info: { mobilesdk_app_id: string }; api_key: { current_key: string }[] }[];
  };
  const client = google.client[0]!;
  const app = {
    projectId: google.project_info.project_id,
    appId: client.client_info.mobilesdk_app_id,
    apiKey: client.api_key[0]!.current_key,
    senderId: google.project_info.project_number,
  };
  return { apns, fcm: { account, app } };
}

const DAY = 24 * 3600_000;
const TIMEOUT_MS = 10_000;

/** "gone": the phone has no app any more, or its token was replaced. */
type Sent = "ok" | "gone";

export const APNS_HOSTS = { production: "https://api.push.apple.com", sandbox: "https://api.sandbox.push.apple.com" };

/** Sends with Apple's token authentication. Its tokens are good for an hour, and may not be renewed too often. */
export function apnsSender(settings: ApnsSettings, hosts = APNS_HOSTS) {
  let signed: { token: Promise<string>; at: number } | null = null;
  const bearer = () => {
    if (!signed || Date.now() - signed.at > 45 * 60_000) {
      const token = importPKCS8(settings.key, "ES256").then((key) =>
        new SignJWT({}).setProtectedHeader({ alg: "ES256", kid: settings.keyId }).setIssuer(settings.teamId).setIssuedAt().sign(key),
      );
      signed = { token, at: Date.now() };
    }
    return signed.token;
  };
  return async (token: string, sandbox: boolean, payload: PushPayload): Promise<Sent> => {
    const authorization = `bearer ${await bearer()}`;
    // shortcut: a connection for each notification, to be kept open once a server sends many a second.
    const session = http2.connect(sandbox ? hosts.sandbox : hosts.production);
    try {
      const { status, body } = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("APNs didn't answer")), TIMEOUT_MS);
        const fail = (err: Error) => (clearTimeout(timer), reject(err));
        session.on("error", fail);
        const req = session.request({
          ":method": "POST",
          ":path": `/3/device/${token}`,
          authorization,
          "apns-topic": settings.topic,
          "apns-push-type": "alert",
          "apns-priority": "10",
          "apns-expiration": String(Math.floor((Date.now() + DAY) / 1000)),
          // At most 64 bytes.
          "apns-collapse-id": createHash("sha256").update(payload.tag).digest("hex").slice(0, 32),
        });
        req.on("error", fail);
        let [status, body] = [0, ""];
        req.on("response", (headers) => (status = Number(headers[":status"])));
        req.setEncoding("utf8");
        req.on("data", (chunk: string) => (body += chunk));
        req.on("end", () => {
          clearTimeout(timer);
          resolve({ status, body });
        });
        const { title, body: text, tag, url } = payload;
        req.end(JSON.stringify({ aps: { alert: { title, body: text }, sound: "default", "thread-id": tag }, url }));
      });
      if (status === 200) return "ok";
      if (status === 410 || body.includes("BadDeviceToken")) return "gone";
      throw new Error(`APNs answered ${status}: ${body.slice(0, 200)}`);
    } finally {
      session.destroy();
    }
  };
}

/** Sends with FCM's HTTP v1 API. Only data: the app shows it itself, once, whichever way it came first. */
export function fcmSender({ account }: FcmSettings, request: typeof fetch = fetch) {
  let access: { token: string; until: number } | null = null;
  const bearer = async () => {
    if (access && access.until > Date.now()) return access.token;
    const key = await importPKCS8(account.private_key, "RS256");
    const assertion = await new SignJWT({ scope: "https://www.googleapis.com/auth/firebase.messaging" })
      .setProtectedHeader({ alg: "RS256" })
      .setIssuer(account.client_email)
      .setAudience("https://oauth2.googleapis.com/token")
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(key);
    const res = await request("https://oauth2.googleapis.com/token", {
      method: "POST",
      body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`Google refused the service account: ${res.status}`);
    const got = (await res.json()) as { access_token: string; expires_in: number };
    access = { token: got.access_token, until: Date.now() + (got.expires_in - 60) * 1000 };
    return access.token;
  };
  return async (token: string, payload: PushPayload): Promise<Sent> => {
    const res = await request(`https://fcm.googleapis.com/v1/projects/${account.project_id}/messages:send`, {
      method: "POST",
      headers: { authorization: `Bearer ${await bearer()}`, "content-type": "application/json" },
      body: JSON.stringify({ message: { token, data: payload, android: { priority: "HIGH", ttl: "86400s" } } }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.ok) return "ok";
    const said = await res.text();
    if (said.includes("UNREGISTERED")) return "gone";
    throw new Error(`FCM answered ${res.status}: ${said.slice(0, 200)}`);
  };
}

const hash = (secret: string) => createHash("sha256").update(secret).digest("hex");
type DeviceRow = typeof pushDevices.$inferSelect;

/** The phones of people, and what is sent to them. */
export function createPushDevices(db: Db, opts: PushSettings & { log: { warn: (o: unknown, msg: string) => void } }) {
  const apns = opts.apns && apnsSender(opts.apns);
  const fcm = opts.fcm && fcmSender(opts.fcm);
  /** The open connection of each phone. */
  const streams = new Map<string, ServerResponse>();
  const ofUser = (userId: string) => db.select().from(pushDevices).where(eq(pushDevices.userId, userId)).orderBy(asc(pushDevices.createdAt)).all();
  const write = (res: ServerResponse, seq: number, payload: PushPayload) => res.write(`id: ${seq}\ndata: ${JSON.stringify(payload)}\n\n`);

  function close(id: string) {
    streams.get(id)?.end();
    streams.delete(id);
  }

  function forget(id: string) {
    db.delete(pushDevices).where(eq(pushDevices.id, id)).run();
    close(id);
  }

  function register(userId: string, input: PushDeviceInput): { id: string; secret: string; fcm: FcmApp | null } {
    // A phone belongs to whoever signed in on it last.
    if (input.token) for (const old of db.select().from(pushDevices).where(eq(pushDevices.token, input.token)).all()) forget(old.id);
    const [id, secret] = [randomUUID(), randomBytes(32).toString("base64url")];
    db.insert(pushDevices)
      .values({ id, userId, ...input, secretHash: hash(secret) })
      .run();
    return { id, secret, fcm: input.platform === "android" ? (opts.fcm?.app ?? null) : null };
  }

  function remove(userId: string, id: string): boolean {
    const mine = ofUser(userId).some((d) => d.id === id);
    if (mine) forget(id);
    return mine;
  }

  /** The phone that says "<id>.<secret>", as long as its person may sign in. */
  function authenticate(credentials: unknown): DeviceRow | null {
    const [id, secret] = typeof credentials === "string" ? credentials.split(".") : [];
    if (!id || !secret) return null;
    const row = db
      .select({ device: pushDevices })
      .from(pushDevices)
      .innerJoin(users, eq(users.id, pushDevices.userId))
      .where(and(eq(pushDevices.id, id), eq(users.disabled, false)))
      .get()?.device;
    return row && timingSafeEqual(Buffer.from(row.secretHash), Buffer.from(hash(secret))) ? row : null;
  }

  /** Keeps the connection of a phone, after what it missed: since the last one it got, or since it was registered. */
  function connect(device: DeviceRow, res: ServerResponse, lastSeq: number | null) {
    close(device.id);
    const missed = and(
      eq(pushMessages.userId, device.userId),
      gt(pushMessages.createdAt, new Date(Math.max(device.createdAt.getTime(), Date.now() - DAY))),
      gt(pushMessages.seq, lastSeq ?? 0),
    );
    for (const m of db.select().from(pushMessages).where(missed).orderBy(asc(pushMessages.seq)).all()) write(res, m.seq, m.payload);
    streams.set(device.id, res);
    return () => {
      if (streams.get(device.id) === res) streams.delete(device.id);
    };
  }

  /** To every phone of someone. */
  async function send(userId: string, payload: PushPayload): Promise<void> {
    const devices = ofUser(userId);
    if (!devices.length) return;
    db.delete(pushMessages)
      .where(lt(pushMessages.createdAt, new Date(Date.now() - DAY)))
      .run();
    const { seq } = db.insert(pushMessages).values({ userId, payload }).returning({ seq: pushMessages.seq }).get();
    await Promise.all(
      devices.map(async (d) => {
        const stream = streams.get(d.id);
        if (stream) write(stream, seq, payload);
        if (!d.token) return;
        try {
          const sent = d.platform === "ios" ? await apns?.(d.token, d.sandbox, payload) : await fcm?.(d.token, payload);
          if (sent !== "gone") return;
          // An Android phone is still reached by its connection.
          if (d.platform === "ios") forget(d.id);
          else setToken(d.id, null);
        } catch (err) {
          opts.log.warn({ err }, "Couldn't send a notification to a phone");
        }
      }),
    );
  }

  function setToken(id: string, token: string | null) {
    db.update(pushDevices).set({ token }).where(eq(pushDevices.id, id)).run();
  }

  const list = (userId: string): PushDevice[] =>
    ofUser(userId).map((d) => ({
      id: d.id,
      platform: d.platform,
      name: d.name,
      reachable: d.platform === "ios" ? !!apns : streams.has(d.id) || !!(fcm && d.token),
      createdAt: d.createdAt.toISOString(),
    }));

  return { register, remove, authenticate, connect, send, setToken, list, stop: () => [...streams.keys()].forEach(close) };
}
