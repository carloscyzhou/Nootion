import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream } from "node:stream/web";
import type { AgentContextPack, AgentFile } from "@nootion/shared";

/** Where the files of a task or a message are, in the folder its command line works in: never part of a commit. */
export const FILES_DIR = ".nootion-files";

/** One brought to this computer, and what it came with. */
export interface LocalFile {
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
      here.push({ path: target, name: file.name, from });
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

/** What the prompt says about them. */
export const listed = (files: LocalFile[]) => files.map((f) => `- ${f.path} (${f.name}, from ${f.from})`);
