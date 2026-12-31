import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { FastifyReply } from "fastify";
import { t } from "@nootion/shared";
import type { AttachmentRow } from "./attachments.js";
import { fileStore } from "./files.js";

const execFileAsync = promisify(execFile);

export const THUMBNAIL_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
]);

export const isThumbnailMime = (mimeType: string) => THUMBNAIL_MIME_TYPES.has(mimeType);

const inFlight = new Map<string, Promise<string | null>>();

function thumbCachePath(dataDir: string, id: string, maxDim: number): string {
  const dir = path.join(dataDir, "thumbnails");
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, `${id}-${maxDim}.jpg`);
}

/** Removes any cached thumbnail files generated for an attachment/file id. */
export async function removeThumbnails(dataDir: string, id: string): Promise<void> {
  const dir = path.join(dataDir, "thumbnails");
  let names: string[];
  try {
    names = await fs.promises.readdir(dir);
  } catch {
    return;
  }
  const prefix = `${id}-`;
  await Promise.all(
    names
      .filter((name) => name.startsWith(prefix))
      .map((name) => fs.promises.rm(path.join(dir, name), { force: true }).catch(() => {})),
  );
}

async function runResizer(src: string, out: string, maxDim: number): Promise<boolean> {
  const candidates: Array<{ cmd: string; args: string[] }> =
    process.platform === "darwin"
      ? [
          { cmd: "/usr/bin/sips", args: ["-Z", String(maxDim), "-s", "format", "jpeg", "-s", "formatOptions", "72", src, "--out", out] },
          { cmd: "magick", args: [`${src}[0]`, "-auto-orient", "-thumbnail", `${maxDim}x${maxDim}>`, "-quality", "72", out] },
          { cmd: "convert", args: [`${src}[0]`, "-auto-orient", "-thumbnail", `${maxDim}x${maxDim}>`, "-quality", "72", out] },
          { cmd: "ffmpeg", args: ["-y", "-i", src, "-vf", `scale='min(${maxDim},iw)':-2`, "-q:v", "5", "-frames:v", "1", out] },
        ]
      : process.platform === "win32"
        ? [
            // Never call `convert` on Windows: it hits System32\convert.exe (the FAT-to-NTFS disk utility).
            { cmd: "magick", args: [`${src}[0]`, "-auto-orient", "-thumbnail", `${maxDim}x${maxDim}>`, "-quality", "72", out] },
            { cmd: "ffmpeg", args: ["-y", "-i", src, "-vf", `scale='min(${maxDim},iw)':-2`, "-q:v", "5", "-frames:v", "1", out] },
          ]
        : [
            { cmd: "magick", args: [`${src}[0]`, "-auto-orient", "-thumbnail", `${maxDim}x${maxDim}>`, "-quality", "72", out] },
            { cmd: "convert", args: [`${src}[0]`, "-auto-orient", "-thumbnail", `${maxDim}x${maxDim}>`, "-quality", "72", out] },
            { cmd: "ffmpeg", args: ["-y", "-i", src, "-vf", `scale='min(${maxDim},iw)':-2`, "-q:v", "5", "-frames:v", "1", out] },
          ];

  for (const { cmd, args } of candidates) {
    try {
      await execFileAsync(cmd, args, { timeout: 15_000, maxBuffer: 2 * 1024 * 1024 });
      const st = await fs.promises.stat(out).catch(() => null);
      if (st && st.size > 0) return true;
    } catch {
      // Try next resizer candidate.
    }
  }
  return false;
}

/**
 * Generates and caches a compressed JPEG thumbnail for an image attachment.
 * Returns the cached file path, or null if the source is missing or generation failed.
 * Never falls back to returning the original full-size image.
 */
export async function ensureThumbnail(dataDir: string, id: string, maxDim = 320): Promise<string | null> {
  const clamped = Math.max(64, Math.min(640, Math.round(maxDim) || 320));
  const cacheFile = thumbCachePath(dataDir, id, clamped);
  try {
    const st = await fs.promises.stat(cacheFile);
    if (st.size > 0) return cacheFile;
  } catch {
    // Not cached yet.
  }

  const key = `${dataDir}:${id}:${clamped}`;
  const existing = inFlight.get(key);
  if (existing) return existing;

  const task = (async (): Promise<string | null> => {
    const store = fileStore(dataDir);
    const tmpOut = `${cacheFile}.${process.pid}.${Date.now()}.tmp.jpg`;
    try {
      const ok = await store.withLocalFile(id, async (localSrc) => runResizer(localSrc, tmpOut, clamped));
      if (!ok) {
        await fs.promises.rm(tmpOut, { force: true }).catch(() => {});
        return null;
      }
      await fs.promises.rename(tmpOut, cacheFile);
      return cacheFile;
    } catch {
      await fs.promises.rm(tmpOut, { force: true }).catch(() => {});
      return null;
    } finally {
      inFlight.delete(key);
    }
  })();

  inFlight.set(key, task);
  return task;
}

/** Serves a real compressed thumbnail; returns 415 for non-images and 503 if generation fails (never falls back to original). */
export async function sendThumbnail(
  reply: FastifyReply,
  dataDir: string,
  a: Pick<AttachmentRow, "id" | "filename" | "mimeType">,
  maxDim = 320,
) {
  if (!isThumbnailMime(a.mimeType)) {
    return reply.status(415).send({ error: "unsupported_media_type", message: "Thumbnails are only available for image files." });
  }
  const thumbPath = await ensureThumbnail(dataDir, a.id, maxDim);
  if (!thumbPath) {
    return reply.status(503).send({ error: "thumbnail_unavailable", message: t("error.fileNotFound") });
  }
  const st = await fs.promises.stat(thumbPath).catch(() => null);
  if (!st || st.size === 0) {
    return reply.status(503).send({ error: "thumbnail_unavailable", message: t("error.fileNotFound") });
  }
  reply
    .header("content-type", "image/jpeg")
    .header("content-length", st.size)
    .header("content-disposition", `inline; filename*=UTF-8''${encodeURIComponent(`${a.id}-thumb.jpg`)}`)
    .header("x-content-type-options", "nosniff")
    .header("content-security-policy", "default-src 'none'; sandbox")
    .header("cache-control", "private, max-age=86400");
  return reply.send(fs.createReadStream(thumbPath));
}
