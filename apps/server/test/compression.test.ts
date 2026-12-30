import { brotliDecompressSync, gunzipSync } from "node:zlib";
import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { registerResponseCompression } from "../src/compression.js";

describe("registerResponseCompression", () => {
  async function buildApp() {
    const app = Fastify();
    registerResponseCompression(app);
    const large = JSON.stringify({ items: Array.from({ length: 80 }, (_, i) => ({ id: i, text: "nootion-compression-test-payload" })) });
    app.get("/large", async (_req, reply) => reply.type("application/json; charset=utf-8").send(large));
    app.get("/small", async (_req, reply) => reply.type("application/json; charset=utf-8").send(JSON.stringify({ ok: true })));
    app.get("/sse", async (_req, reply) => reply.type("text/event-stream").send(`data: ${"x".repeat(2048)}\n\n`));
    app.get("/precompressed", async (_req, reply) => {
      reply.header("content-encoding", "gzip");
      return reply.type("application/javascript").send(Buffer.from("x".repeat(2048)));
    });
    await app.ready();
    return { app, large };
  }

  it("compresses large JSON with brotli when accepted", async () => {
    const { app, large } = await buildApp();
    const res = await app.inject({ method: "GET", url: "/large", headers: { "accept-encoding": "gzip, deflate, br" } });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-encoding"]).toBe("br");
    expect(String(res.headers["vary"] ?? "")).toContain("Accept-Encoding");
    expect(brotliDecompressSync(res.rawPayload).toString("utf8")).toBe(large);
    expect(res.rawPayload.byteLength).toBeLessThan(Buffer.byteLength(large));
    await app.close();
  });

  it("falls back to gzip when only gzip is accepted", async () => {
    const { app, large } = await buildApp();
    const res = await app.inject({ method: "GET", url: "/large", headers: { "accept-encoding": "gzip" } });
    expect(res.headers["content-encoding"]).toBe("gzip");
    expect(gunzipSync(res.rawPayload).toString("utf8")).toBe(large);
    await app.close();
  });

  it("skips small responses, SSE streams, and already-encoded payloads", async () => {
    const { app } = await buildApp();
    const small = await app.inject({ method: "GET", url: "/small", headers: { "accept-encoding": "br, gzip" } });
    expect(small.headers["content-encoding"]).toBeUndefined();

    const sse = await app.inject({ method: "GET", url: "/sse", headers: { "accept-encoding": "br, gzip" } });
    expect(sse.headers["content-encoding"]).toBeUndefined();

    const pre = await app.inject({ method: "GET", url: "/precompressed", headers: { "accept-encoding": "br, gzip" } });
    expect(pre.headers["content-encoding"]).toBe("gzip");
    expect(pre.rawPayload.byteLength).toBe(2048);
    await app.close();
  });
});
