import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { chatDoneSoundSeconds } from "@nootion/shared";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";

let app: FastifyInstance;
let boris: Client;
let alice: Client;

beforeEach(async () => {
  app = await makeApp();
  boris = await setupAdmin(app);
  alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "alice-password" });
});

afterEach(async () => {
  await app.close();
});

/** PCM WAV of `seconds` at 8 kHz mono 16-bit. */
function wav(seconds: number): Buffer {
  const sampleRate = 8000;
  const samples = Math.round(seconds * sampleRate);
  const dataSize = samples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8);
  buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(dataSize, 40);
  return buf;
}

function upload(c: Client, data: Buffer, filename = "ping.wav", type = "audio/wav") {
  const boundary = "----nootion";
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${type}\r\n\r\n`),
    data,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return c.request("POST", "/api/auth/me/chat-done-sound", body, { "content-type": `multipart/form-data; boundary=${boundary}` });
}

describe("chat done sound", () => {
  it("reads WAV duration from the header", () => {
    expect(chatDoneSoundSeconds(wav(0.25))).toBeCloseTo(0.25, 2);
    expect(chatDoneSoundSeconds(wav(6))).toBeGreaterThan(5);
  });

  it("defaults to off, stores a preset, and rejects custom without a file", async () => {
    expect((await alice.get("/api/auth/me")).json().user.chatDoneSound).toBe("none");
    expect((await alice.patch("/api/auth/me", { chatDoneSound: "chime" })).json().user.chatDoneSound).toBe("chime");
    expect((await alice.patch("/api/auth/me", { chatDoneSound: "custom" })).statusCode).toBe(400);
    expect((await alice.patch("/api/auth/me", { chatDoneSound: "loud" })).statusCode).toBe(400);
    expect((await boris.get("/api/auth/me")).json().user.chatDoneSound).toBe("none");
  });

  it("accepts a short clip, serves it only to its owner, and can replace or delete it", async () => {
    const first = await upload(alice, wav(0.2), "a.wav");
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json().user).toMatchObject({ chatDoneSound: "custom", chatDoneSoundName: "a.wav" });
    const url = first.json().user.chatDoneSoundUrl as string;
    expect(url).toMatch(/^\/api\/auth\/me\/chat-done-sound\?v=/);
    const own = await alice.get(url);
    expect(own.statusCode).toBe(200);
    expect(own.headers["content-type"]).toBe("audio/wav");
    expect((await boris.get("/api/auth/me/chat-done-sound")).statusCode).toBe(404);
    expect((await new Client(app).get("/api/auth/me/chat-done-sound")).statusCode).toBe(401);

    const replaced = await upload(alice, wav(0.3), "b.wav");
    expect(replaced.json().user.chatDoneSoundName).toBe("b.wav");
    expect((await alice.get(url)).statusCode).toBe(200);

    const gone = await alice.delete("/api/auth/me/chat-done-sound");
    expect(gone.json().user).toMatchObject({ chatDoneSound: "none", chatDoneSoundUrl: null, chatDoneSoundName: null });
    expect((await alice.get("/api/auth/me/chat-done-sound")).statusCode).toBe(404);
  });

  it("rejects the wrong type, a file over 512 KB, and a clip longer than 5 seconds", async () => {
    expect((await upload(alice, Buffer.from("not-audio"), "x.txt", "text/plain")).statusCode).toBe(400);
    expect((await upload(alice, Buffer.concat([wav(0.1), Buffer.alloc(512 * 1024)]), "big.wav")).statusCode).toBe(413);
    const tooLong = await upload(alice, wav(6), "long.wav");
    expect(tooLong.statusCode).toBe(400);
    expect(tooLong.json().error).toBe("too_long");
  });
});
