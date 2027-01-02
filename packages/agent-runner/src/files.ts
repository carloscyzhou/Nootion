import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream } from "node:stream/web";
import { SCREENSHOT_POLICY, type AgentContextPack, type AgentFile } from "@nootion/shared";

/** Where the files of a task or a message are, in the folder its command line works in: never part of a commit. */
export const FILES_DIR = ".nootion-files";

/** One brought to this computer, and what it came with. */
export interface LocalFile {
  /** In Nootion. */
  id: string;
  path: string;
  name: string;
  from: string;
}

/** Files of pages larger than this stay in Nootion, where the agent reads them if it needs them. */
const MAX_PAGE_FILE = 25 * 1024 * 1024;

/** Every file a task comes with: its own, those of its last submission and its discussion, of what it depends on and its pages. */
export function filesOf(pack: AgentContextPack): { file: AgentFile; from: string }[] {
  const { task, dependencies, relatedPages, discussionSummary } = pack;
  const all = [
    ...task.files.map((file) => ({ file, from: "the task" })),
    ...discussionSummary.recentMessages.flatMap((m) => m.files.map((file) => ({ file, from: `a message of ${m.senderName}` }))),
    ...task.resultFiles.map((file) => ({ file, from: "the last submission" })),
    ...dependencies.flatMap((d) => d.files.map((file) => ({ file, from: `the result of "${d.title}"` }))),
    ...relatedPages.flatMap((p) => p.files.filter((f) => f.size <= MAX_PAGE_FILE).map((file) => ({ file, from: `the page "${p.title}"` }))),
  ];
  return all.filter((x, i) => all.findIndex((y) => y.file.id === x.file.id) === i);
}

/** An empty folder in `cwd` for the files of one piece of work, which git doesn't see. */
export function filesFolder(cwd: string, key: string): string {
  const dir = path.join(cwd, FILES_DIR, key.replace(/[^A-Za-z0-9-]/g, "").slice(0, 40) || "files");
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  try {
    const exclude = path.resolve(
      cwd,
      execFileSync("git", ["rev-parse", "--git-path", "info/exclude"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(),
    );
    const said = fs.existsSync(exclude) ? fs.readFileSync(exclude, "utf8") : "";
    if (!said.split(/\r?\n/).includes(`${FILES_DIR}/`)) {
      fs.mkdirSync(path.dirname(exclude), { recursive: true });
      fs.appendFileSync(exclude, `${said && !said.endsWith("\n") ? "\n" : ""}${FILES_DIR}/\n`);
    }
  } catch {
    // No repository: nothing to keep it out of.
  }
  return dir;
}

/** Done with it: the folder goes, and the one around it once it is empty. */
export function removeFolder(dir: string) {
  fs.rmSync(dir, { recursive: true, force: true });
  try {
    fs.rmdirSync(path.dirname(dir));
  } catch {
    // Others are still there.
  }
}

/** A name for a file in `dir` that is none of a path, hides nothing, and is free. */
function freeName(dir: string, name: string): string {
  const clean =
    name
      .replace(/[\u0000-\u001f\\/:*?"<>|]/g, "_")
      .replace(/^\.+/, "")
      .slice(-120) || "file";
  const { name: stem, ext } = path.parse(clean);
  let free = clean;
  for (let n = 2; fs.existsSync(path.join(dir, free)); n++) free = `${stem}-${n}${ext}`;
  return free;
}

/** Brings files to `dir`; those that can't be are left out, and told to `failed`. */
export async function fetchFiles(
  files: { file: AgentFile; from: string }[],
  dir: string,
  get: (file: AgentFile) => Promise<Response>,
  failed: (file: AgentFile, err: Error) => void,
): Promise<LocalFile[]> {
  const here: LocalFile[] = [];
  for (const { file, from } of files) {
    const target = path.join(dir, freeName(dir, file.name));
    try {
      const res = await get(file);
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
      await pipeline(Readable.fromWeb(res.body as ReadableStream), fs.createWriteStream(target));
      here.push({ id: file.id, path: target, name: file.name, from });
    } catch (err) {
      fs.rmSync(target, { force: true });
      failed(file, err as Error);
    }
  }
  return here;
}

/** The files a command line put in `dir` to be sent: itself, never what a link there points to. */
export function filesToSend(dir: string, max: number): string[] {
  if (!fs.existsSync(dir)) return [];
  return (fs.readdirSync(dir, { recursive: true, withFileTypes: true }) as fs.Dirent[])
    .filter((e) => e.isFile() && !e.name.startsWith("."))
    .map((e) => path.join(e.parentPath ?? e.path, e.name))
    .sort()
    .slice(0, max);
}

const IMAGE_EXT = /\.(?:png|jpe?g|webp)$/i;

/**
 * Applies `SCREENSHOT_POLICY` to outgoing image attachments:
 * - Compresses oversized PNG screenshots (> maxBytesPerImage) when macOS `sips` is available,
 * - Keeps at most `maxImages` screenshots (all non-image files remain untouched) so visual acceptance stays lean.
 */
export function optimizeScreenshotsForSend(
  paths: string[],
  opts: { maxImages?: number; maxBytes?: number; compress?: boolean } = {},
): { paths: string[]; droppedImages: number; compressedCount: number; savedBytes: number } {
  const maxImages = opts.maxImages ?? SCREENSHOT_POLICY.maxPerSubmission;
  const maxBytes = opts.maxBytes ?? SCREENSHOT_POLICY.maxBytesPerImage;
  const kept: string[] = [];
  let imageCount = 0;
  let droppedImages = 0;
  let compressedCount = 0;
  let savedBytes = 0;

  for (const filePath of paths) {
    if (!IMAGE_EXT.test(filePath)) {
      kept.push(filePath);
      continue;
    }
    if (imageCount >= maxImages) {
      droppedImages++;
      continue;
    }
    imageCount++;
    let chosen = filePath;
    if (opts.compress !== false && process.platform === "darwin" && /\.png$/i.test(filePath)) {
      try {
        const before = fs.statSync(filePath).size;
        if (before > maxBytes) {
          const jpgPath = filePath.replace(/\.png$/i, ".jpg");
          execFileSync("sips", ["-s", "format", "jpeg", "-s", "formatOptions", "80", "-Z", String(SCREENSHOT_POLICY.maxWidthDesktop), filePath, "--out", jpgPath], {
            stdio: "ignore",
            timeout: 15_000,
          });
          const after = fs.statSync(jpgPath).size;
          if (after > 0 && after < before) {
            chosen = jpgPath;
            compressedCount++;
            savedBytes += before - after;
          } else {
            fs.rmSync(jpgPath, { force: true });
          }
        }
      } catch {
        // Keep original file if sips is unavailable or fails.
      }
    }
    kept.push(chosen);
  }
  return { paths: kept, droppedImages, compressedCount, savedBytes };
}

/** What the page can't open from the workspace by itself, unlike code and text. */
const DOCUMENT_EXT = /\.(?:pdf|docx?|pptx?|xlsx?|zip|mp4|webm|mp3|wav|svg)$/i;
const PICTURE_EXT = /\.(?:png|jpe?g|gif|webp|avif)$/i;
const MAX_LINKED_BYTES = 25 * 1024 * 1024;

/** The file of this computer a link in an answer means; null for anything else. Documents only from the workspace and the folder for temporary files. */
function linkedFile(href: string, cwd: string): string | null {
  let place = href.trim().replace(/^<(.*)>$/, "$1").replace(/\s+"[^"]*"$/, "").replace(/^file:\/\//i, "");
  if (/^[a-z][a-z0-9+.-]+:|^#|^\/api\//i.test(place)) return null;
  try {
    if (!fs.existsSync(path.resolve(cwd, place))) place = decodeURIComponent(place);
    // Where a link on the disk leads counts, not its name.
    const file = fs.realpathSync(path.resolve(cwd, place));
    const stat = fs.statSync(file);
    if (!stat.isFile() || !stat.size || stat.size > MAX_LINKED_BYTES) return null;
    if (PICTURE_EXT.test(file)) return file;
    const inside = [cwd, os.tmpdir()].some((dir) => file.startsWith(fs.realpathSync(dir) + path.sep));
    return inside && DOCUMENT_EXT.test(file) ? file : null;
  } catch {
    return null;
  }
}

/** Sends the pictures and documents an answer links to by their path, and links to those sent instead. What can't be sent stays as written. */
export async function sendLinked(
  text: string,
  cwd: string,
  max: number,
  send: (file: string) => Promise<AgentFile>,
  failed: (file: string, err: Error) => void,
): Promise<{ text: string; fileIds: string[] }> {
  const sent = new Map<string, AgentFile | null>();
  let out = "";
  let at = 0;
  // Code is matched first, so that a link in it is none.
  for (const m of text.matchAll(/```[\s\S]*?(?:```|$)|`[^`\n]+`|(!?\[[^\]\n]*\])\((<[^>\n]+>|(?:[^()\n]|\([^()\n]*\))+)\)/g)) {
    const file = m[1] && linkedFile(m[2]!, cwd);
    if (!file) continue;
    if (!sent.has(file) && sent.size < max) {
      sent.set(
        file,
        await send(file).catch((err: Error) => {
          failed(file, err);
          return null;
        }),
      );
    }
    const there = sent.get(file);
    if (!there) continue;
    const prefix = PICTURE_EXT.test(file) && !m[1]!.startsWith("!") ? "!" : "";
    out += `${text.slice(at, m.index)}${prefix}${m[1]}(${there.url})`;
    at = m.index + m[0].length;
  }
  return { text: out + text.slice(at), fileIds: [...sent.values()].flatMap((f) => (f ? [f.id] : [])) };
}

/** What the prompt says about them. */
export const listed = (files: LocalFile[]) => files.map((f) => `- ${f.path} (${f.name}, from ${f.from})`);
