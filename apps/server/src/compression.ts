import { promisify } from "node:util";
import { brotliCompress, constants as zlibConstants, gzip } from "node:zlib";
import type { FastifyInstance } from "fastify";

const gzipAsync = promisify(gzip);
const brotliAsync = promisify(brotliCompress);

const MIN_BYTES = 1024;
const COMPRESSIBLE_RE = /^(?:text\/(?!event-stream)|application\/(?:json|javascript|manifest\+json|xml|xhtml\+xml)|image\/svg\+xml)/i;

function pickEncoding(acceptEncoding: string | undefined): "br" | "gzip" | null {
  if (!acceptEncoding) return null;
  const lower = acceptEncoding.toLowerCase();
  if (/(?:^|[,\s])br(?:[;,\s]|$)/.test(lower) && !/\bbr\s*;\s*q=0(?:\.0+)?\b/.test(lower)) return "br";
  if (/(?:^|[,\s])gzip(?:[;,\s]|$)/.test(lower) && !/\bgzip\s*;\s*q=0(?:\.0+)?\b/.test(lower)) return "gzip";
  return null;
}

function appendVary(existing: string | number | string[] | undefined, value: string): string {
  if (!existing) return value;
  const raw = Array.isArray(existing) ? existing.join(", ") : String(existing);
  if (raw.toLowerCase().split(",").some((part) => part.trim() === value.toLowerCase())) return raw;
  return `${raw}, ${value}`;
}

/**
 * Compresses dynamic text/JSON responses (index.html, manifest, /api/*) using Node's built-in zlib.
 * Static assets served via @fastify/static with `preCompressed: true` already set Content-Encoding and are skipped.
 */
export function registerResponseCompression(app: FastifyInstance) {
  app.addHook("onSend", async (req, reply, payload) => {
    if (req.method === "HEAD") return payload;
    if (reply.getHeader("content-encoding")) return payload;
    if (typeof payload !== "string" && !Buffer.isBuffer(payload)) return payload;

    const encoding = pickEncoding(typeof req.headers["accept-encoding"] === "string" ? req.headers["accept-encoding"] : undefined);
    if (!encoding) return payload;

    const contentType = String(reply.getHeader("content-type") ?? "");
    if (!COMPRESSIBLE_RE.test(contentType)) return payload;

    const raw = typeof payload === "string" ? Buffer.from(payload, "utf8") : payload;
    if (raw.byteLength < MIN_BYTES) return payload;

    const compressed =
      encoding === "br"
        ? await brotliAsync(raw, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 } })
        : await gzipAsync(raw, { level: 6 });

    if (compressed.byteLength >= raw.byteLength) return payload;

    reply.header("content-encoding", encoding);
    reply.header("vary", appendVary(reply.getHeader("vary"), "Accept-Encoding"));
    reply.removeHeader("content-length");
    return compressed;
  });
}
