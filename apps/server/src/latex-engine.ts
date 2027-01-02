import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { gunzipSync, gzipSync } from "node:zlib";
import { latexPath, t, type LatexCompile, type LatexCompiler, type LatexProblem } from "@nootion/shared";
import type { Config } from "./config.js";
import { HttpError } from "./http.js";
import { parseBibLog, parseLatexLog, projectFile } from "./latex-parse.js";

const run = promisify(execFile);

/**
 * Runs latexmk on a copy of a project, in a folder of its own that is deleted afterwards.
 *
 * TeX is a programming language: a project can try to read any file the process can, and latexmk hands names that the
 * project chose to a shell. No option closes all of it, so it always runs inside something that does: a container
 * (LATEX_DOCKER_IMAGE), or the system's sandbox (bubblewrap on Linux, sandbox-exec on macOS), without network, without
 * the server's data and environment. LATEX_UNSANDBOXED=true lifts it, where every editor is trusted.
 */
export interface LatexRun {
  status: LatexCompile["status"];
  durationMs: number;
  log: string;
  errors: LatexProblem[];
  warnings: LatexProblem[];
  pdf: Buffer | null;
  /** Gzipped, with paths of the project. */
  synctex: Buffer | null;
}

export type LatexSource = { path: string } & ({ kind: "folder" } | { kind: "file"; data: () => Promise<Buffer | string | null> });

/** Compilations at once on the server; the others wait. */
const AT_ONCE = 2;
const MAX_LOG = 1_000_000;
const MAX_PDF = 200 * 1024 * 1024;
const MAX_SYNCTEX = 100 * 1024 * 1024;
/** The project's folder as TeX sees it in a container or in bubblewrap. */
const INSIDE = "/tmp/work";
const LATEX_CACHE_DIR = "latex-cache";
const INCREMENTAL_ARTIFACTS = [".aux", ".bbl", ".blg", ".toc", ".out", ".fdb_latexmk", ".fls"] as const;

let running = 0;
const waiting: (() => void)[] = [];
async function slot<T>(fn: () => Promise<T>): Promise<T> {
  if (running >= AT_ONCE) await new Promise<void>((go) => waiting.push(go));
  else running++;
  try {
    return await fn();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else running--;
  }
}

const cacheLocks = new Map<string, Promise<void>>();
async function withCacheLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = cacheLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.then(() => next);
  cacheLocks.set(key, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (cacheLocks.get(key) === tail) cacheLocks.delete(key);
  }
}

function safePageSegment(pageId: string): string {
  return /^[a-zA-Z0-9_-]{1,128}$/.test(pageId)
    ? pageId
    : createHash("sha256").update(pageId).digest("hex").slice(0, 32);
}

/** Root directory for persistent incremental LaTeX build caches. */
export const latexCacheRoot = (dataDir: string) => path.join(dataDir, LATEX_CACHE_DIR);

/** Persistent cache directory for a given (pageId, mainFile, compiler) tuple. */
export function latexCacheDir(dataDir: string, pageId: string, mainFile: string, compiler: LatexCompiler): string {
  const hash = createHash("sha256").update(JSON.stringify([pageId, mainFile, compiler])).digest("hex").slice(0, 16);
  return path.join(latexCacheRoot(dataDir), safePageSegment(pageId), hash);
}

/** Removes all persistent LaTeX build caches for the given project page IDs. */
export async function removeLatexCache(dataDir: string, pageIds: Iterable<string>): Promise<void> {
  const root = latexCacheRoot(dataDir);
  for (const pageId of pageIds) {
    await fs.promises.rm(path.join(root, safePageSegment(pageId)), { recursive: true, force: true }).catch(() => {});
  }
}

/** Removes cache directories whose project page no longer exists. */
export async function cleanOrphanLatexCaches(dataDir: string, existingPageIds: Set<string>): Promise<number> {
  const root = latexCacheRoot(dataDir);
  const entries = await fs.promises.readdir(root, { withFileTypes: true }).catch(() => null);
  if (!entries) return 0;
  const known = new Set([...existingPageIds].map(safePageSegment));
  let removed = 0;
  for (const entry of entries) {
    if (known.has(entry.name)) continue;
    await fs.promises.rm(path.join(root, entry.name), { recursive: true, force: true }).catch(() => {});
    removed++;
  }
  return removed;
}

const isFile = (file: string) => fs.statSync(file, { throwIfNoEntry: false })?.isFile() ?? false;

/** Where TeX's programs are looked for: LATEX_BIN_DIR, the PATH, and where MacTeX puts them, which services don't have in theirs. */
const searchPath = (config: Config) =>
  [config.latex?.binDir, ...(process.env.PATH ?? "").split(path.delimiter), "/Library/TeX/texbin"].filter((d): d is string => !!d);

function which(name: string, dirs: string[]): string | null {
  const names = process.platform === "win32" ? [`${name}.exe`] : [name];
  for (const dir of dirs) for (const n of names) if (isFile(path.join(dir, n))) return path.join(dir, n);
  return null;
}

/** The profile of macOS's sandbox: reads what TeX needs, writes only its folder, runs only TeX's programs, no network. */
function macProfile(work: string, tree: string, hidden: string[]) {
  const sub = (dirs: string[]) => dirs.map((d) => `(subpath ${JSON.stringify(d)})`).join(" ");
  return [
    "(version 1)",
    "(allow default)",
    "(deny network*)",
    `(deny file-read* ${sub(["/Users", "/Volumes", "/private/var/root", ...hidden])})`,
    `(allow file-read* ${sub([work, tree])})`,
    `(deny file-write*)`,
    `(allow file-write* ${sub([work])} (literal "/dev/null"))`,
    "(deny process-exec*)",
    `(allow process-exec* ${sub([tree, "/Library/TeX", "/usr/local/texlive"])} (literal "/usr/bin/perl") (regex #"^/usr/bin/perl5") (literal "/usr/bin/env") (literal "/bin/sh") (literal "/bin/bash"))`,
    // Whether a folder is there, on the way to those it may read.
    "(allow file-read-metadata)",
  ].join("\n");
}

let bubblewrap: Promise<string | null> | null = null;
/** bubblewrap, when it is installed and allowed to work here (most containers forbid it). */
const findBubblewrap = () =>
  (bubblewrap ??= (async () => {
    const bwrap = which("bwrap", (process.env.PATH ?? "").split(path.delimiter).filter(Boolean));
    if (!bwrap) return null;
    return run(bwrap, ["--unshare-all", "--ro-bind", "/", "/", "--proc", "/proc", "/bin/sh", "-c", ":"], { timeout: 10_000 }).then(
      () => bwrap,
      () => null,
    );
  })());

interface Command {
  file: string;
  args: string[];
  env: Record<string, string>;
  /** How TeX names the project's folder. */
  dirs: string[];
  stop?: () => void;
}

async function command(config: Config, compiler: LatexCompiler, work: string, args: string[]): Promise<Command> {
  const settings = config.latex;
  const env = (dir: string): Record<string, string> => ({
    HOME: `${dir}/.nootion-home`,
    TMPDIR: `${dir}/.nootion-home`,
    TEXMFVAR: `${dir}/.nootion-home/texmf-var`,
    LANG: "C.UTF-8",
    // One message a line in the log, however long.
    max_print_line: "10000",
    error_line: "254",
    half_error_line: "238",
    // TeX's own rules, under those of the sandbox: nothing written nor (but for LuaTeX, whose fonts need it) read by
    // an absolute path or one going up.
    openout_any: "p",
    shell_escape: "f",
    ...(compiler === "lualatex" ? {} : { openin_any: "p" }),
  });
  if (settings?.dockerImage) {
    const name = `nootion-latex-${randomUUID()}`;
    const user = process.getuid && process.getgid ? ["--user", `${process.getuid()}:${process.getgid()}`] : [];
    return {
      file: "docker",
      args: [
        ...["run", "--rm", "--name", name, "--network", "none", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--read-only"],
        ...["--memory", "2g", "--cpus", "2", "--pids-limit", "256", ...user],
        ...["--mount", `type=bind,source=${work},target=${INSIDE}`, "--workdir", INSIDE],
        ...Object.entries(env(INSIDE)).flatMap(([k, v]) => ["--env", `${k}=${v}`]),
        ...["--entrypoint", "latexmk", settings.dockerImage, ...args],
      ],
      // For the docker command itself: how to reach its daemon.
      env: process.env as Record<string, string>,
      dirs: [INSIDE],
      stop: () => void run("docker", ["kill", name]).catch(() => {}),
    };
  }
  const dirs = searchPath(config);
  const latexmk = which("latexmk", dirs);
  if (!latexmk || !which(compiler, dirs)) throw new HttpError(503, "latex_missing", t("latex.error.missing", { command: latexmk ? compiler : "latexmk" }));
  const local = (dir: string) => ({ ...env(dir), PATH: [path.dirname(latexmk), ...dirs].join(path.delimiter) });
  if (settings?.unsandboxed) {
    return { file: latexmk, args, env: { ...(process.platform === "win32" ? { SystemRoot: process.env.SystemRoot ?? "" } : {}), ...local(work) }, dirs: [work.replace(/\\/g, "/")] };
  }
  // What the project must never read: the data folder, and the server's own with its settings.
  const hidden = [config.dataDir, process.cwd()].filter((d) => fs.existsSync(d)).map((d) => fs.realpathSync(d)).filter((d) => d !== "/");
  if (process.platform === "darwin") {
    const bin = path.dirname(fs.realpathSync(which(compiler, dirs)!));
    const tree = path.resolve(bin, "../..");
    return {
      file: "/usr/bin/sandbox-exec",
      args: ["-p", macProfile(work, tree === "/" ? bin : tree, hidden), latexmk, ...args],
      env: local(work),
      dirs: [work],
    };
  }
  const bwrap = process.platform === "linux" ? await findBubblewrap() : null;
  if (!bwrap) throw new HttpError(503, "latex_unsandboxed", t("latex.error.unsandboxed"));
  return {
    file: bwrap,
    args: [
      ...["--unshare-all", "--die-with-parent", "--new-session", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc"],
      ...["/home", "/root", "/run", "/tmp", ...hidden].filter((d) => fs.existsSync(d)).flatMap((d) => ["--tmpfs", d]),
      ...["--bind", work, INSIDE, "--chdir", INSIDE, latexmk, ...args],
    ],
    env: local(INSIDE),
    dirs: [INSIDE],
  };
}

/** Runs a command until its end or the time limit, with its whole group stopped then; its output, cut in length. */
function execute(c: Command, cwd: string, timeoutMs: number): Promise<{ code: number | null; timedOut: boolean; output: string }> {
  return new Promise((resolve, reject) => {
    const windows = process.platform === "win32";
    // No file above 400 MB (in blocks of 512 bytes): a loop in a document doesn't fill the disk.
    const [file, args] = windows ? [c.file, c.args] : ["/bin/sh", ["-c", 'ulimit -f 819200; exec "$@"', "sh", c.file, ...c.args]];
    const child = spawn(file, args, { cwd, env: c.env, stdio: ["ignore", "pipe", "pipe"], detached: !windows, windowsHide: true });
    let output = "";
    let timedOut = false;
    const keep = (chunk: Buffer) => {
      if (output.length < MAX_LOG) output += chunk.toString("utf8");
    };
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    const kill = () => {
      try {
        if (windows) void run("taskkill", ["/pid", String(child.pid), "/T", "/F"]).catch(() => {});
        else process.kill(-child.pid!, "SIGKILL");
      } catch {
        // Already over.
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      c.stop?.();
      kill();
    }, timeoutMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      // What it may have left running in the background.
      if (!windows) kill();
      resolve({ code, timedOut, output });
    });
  });
}

/** A file TeX made, when it is one: a link could point anywhere on the server, and a pipe never end. */
async function made(file: string, max: number): Promise<Buffer | null> {
  const handle = await fs.promises.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0)).catch(() => null);
  try {
    const stat = await handle?.stat();
    return handle && stat?.isFile() && stat.size > 0 && stat.size <= max ? await handle.readFile() : null;
  } finally {
    await handle?.close();
  }
}

/** The map between source and PDF, naming the files as the project does. */
function relativeSynctex(data: Buffer, dirs: string[]): Buffer | null {
  try {
    const source = gunzipSync(data, { maxOutputLength: MAX_SYNCTEX }).toString("utf8");
    return gzipSync(source.replace(/^(Input:\d+:)(.+)$/gm, (_, head: string, name: string) => head + (projectFile(name, dirs) ?? "/")));
  } catch {
    return null;
  }
}

interface SyncManifest {
  files: string[];
  folders: string[];
}

async function readManifest(manifestPath: string): Promise<SyncManifest> {
  try {
    const raw = await fs.promises.readFile(manifestPath, "utf8");
    const parsed = JSON.parse(raw) as Partial<SyncManifest>;
    return {
      files: Array.isArray(parsed.files) ? parsed.files.filter((p): p is string => typeof p === "string") : [],
      folders: Array.isArray(parsed.folders) ? parsed.folders.filter((p): p is string => typeof p === "string") : [],
    };
  } catch {
    return { files: [], folders: [] };
  }
}

/**
 * Incrementally synchronizes project sources into `dir`:
 * - Unchanged files are left untouched on disk so their mtime stays intact for latexmk.
 * - Removed source files (tracked in the external manifest) are deleted while preserving latexmk build artifacts.
 */
export async function syncProject(dir: string, manifestPath: string, files: Iterable<LatexSource>): Promise<void> {
  const prev = await readManifest(manifestPath);
  const nextFiles = new Map<string, Extract<LatexSource, { kind: "file" }>>();
  const nextFolders = new Set<string>();

  for (const f of files) {
    const target = path.join(dir, ...f.path.split("/"));
    if (latexPath(f.path) !== f.path || !target.startsWith(dir + path.sep)) {
      throw new HttpError(400, "bad_path", t("latex.error.badPath", { path: f.path }));
    }
    if (f.kind === "folder") nextFolders.add(f.path);
    else nextFiles.set(f.path, f);
  }

  for (const oldPath of prev.files) {
    if (nextFiles.has(oldPath)) continue;
    const target = path.join(dir, ...oldPath.split("/"));
    if (latexPath(oldPath) === oldPath && target.startsWith(dir + path.sep)) {
      await fs.promises.rm(target, { recursive: true, force: true }).catch(() => {});
    }
  }

  const removedFolders = prev.folders
    .filter((p) => !nextFolders.has(p))
    .sort((a, b) => b.length - a.length);
  for (const oldFolder of removedFolders) {
    const target = path.join(dir, ...oldFolder.split("/"));
    if (latexPath(oldFolder) === oldFolder && target.startsWith(dir + path.sep)) {
      await fs.promises.rmdir(target).catch(() => {});
    }
  }

  for (const folderPath of nextFolders) {
    const target = path.join(dir, ...folderPath.split("/"));
    const stat = await fs.promises.lstat(target).catch(() => null);
    if (stat && !stat.isDirectory()) await fs.promises.rm(target, { recursive: true, force: true });
    await fs.promises.mkdir(target, { recursive: true });
  }

  for (const [relPath, f] of nextFiles) {
    const target = path.join(dir, ...relPath.split("/"));
    const raw = (await f.data()) ?? "";
    const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    const stat = await fs.promises.lstat(target).catch(() => null);
    if (stat?.isFile() && stat.size === buf.length) {
      const existing = await fs.promises.readFile(target).catch(() => null);
      if (existing?.equals(buf)) continue;
    } else if (stat) {
      await fs.promises.rm(target, { recursive: true, force: true });
    }
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    await fs.promises.writeFile(target, buf);
  }

  await fs.promises.mkdir(path.dirname(manifestPath), { recursive: true });
  await fs.promises.writeFile(
    manifestPath,
    JSON.stringify({ files: [...nextFiles.keys()], folders: [...nextFolders] }),
  );
}

/** Writes the files of a project under `dir`, which is empty. Paths are checked again: this is where they reach the disk. */
export async function writeProject(dir: string, files: Iterable<LatexSource>) {
  for (const f of files) {
    const target = path.join(dir, ...f.path.split("/"));
    if (latexPath(f.path) !== f.path || !target.startsWith(dir + path.sep)) throw new HttpError(400, "bad_path", t("latex.error.badPath", { path: f.path }));
    if (f.kind === "folder") {
      await fs.promises.mkdir(target, { recursive: true });
      continue;
    }
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    await fs.promises.writeFile(target, (await f.data()) ?? "", { flag: "wx" });
  }
}

async function runLatexInDir(
  config: Config,
  compiler: LatexCompiler,
  mainFile: string,
  work: string,
  timeoutMs: number,
  preserveIncremental: boolean,
): Promise<{ status: LatexCompile["status"]; timedOut: boolean; log: string; errors: LatexProblem[]; warnings: LatexProblem[]; pdf: Buffer | null; synctex: Buffer | null }> {
  await fs.promises.mkdir(path.join(work, ".nootion-home"), { recursive: true });
  const stem = path.posix.basename(mainFile).replace(/\.[^.]+$/, "");
  const output = (ext: string) => path.join(work, `${stem}${ext}`);
  // Always clear final outputs so a failed run never returns stale PDF/SyncTeX/log.
  // In incremental mode, keep .aux/.bbl/.blg/.toc/.out/.fdb_latexmk/.fls so latexmk skips unchanged passes.
  const clearExts = preserveIncremental
    ? [".pdf", ".synctex.gz", ".log"]
    : [".pdf", ".synctex.gz", ".log", ".aux", ".blg", ".fls", ".fdb_latexmk"];
  for (const ext of clearExts) await fs.promises.rm(output(ext), { force: true, recursive: true });

  const prevBlg = preserveIncremental ? fs.statSync(output(".blg"), { throwIfNoEntry: false }) : undefined;

  const c = await command(config, compiler, work, [
    // No latexmkrc, which is Perl, be it the project's or the machine's.
    "-norc",
    // On to the end in spite of errors: a PDF with a mistake in it is worth more than none.
    "-f",
    { pdflatex: "-pdf", xelatex: "-pdfxe", lualatex: "-pdflua" }[compiler],
    "-synctex=1",
    "-interaction=nonstopmode",
    "-file-line-error",
    "-no-shell-escape",
    `./${mainFile}`,
  ]);
  const result = await execute(c, work, timeoutMs).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") throw new HttpError(503, "latex_missing", t("latex.error.missing", { command: path.basename(c.file) }));
    throw err;
  });
  // 125 to 127: docker itself, or latexmk missing from the image.
  if (config.latex?.dockerImage && !result.timedOut && result.code !== null && result.code >= 125 && result.code <= 127) {
    throw new HttpError(503, "latex_docker", t("latex.error.docker", { message: result.output.trim().slice(-500) }));
  }
  const texLog = (await made(output(".log"), 50 * 1024 * 1024))?.toString("utf8") ?? "";
  const curBlg = fs.statSync(output(".blg"), { throwIfNoEntry: false });
  const blgUpdated = !prevBlg || (curBlg !== undefined && (curBlg.mtimeMs !== prevBlg.mtimeMs || curBlg.size !== prevBlg.size));
  const bibLog = blgUpdated ? ((await made(output(".blg"), 10 * 1024 * 1024))?.toString("utf8") ?? "") : "";
  const [tex, bib] = [parseLatexLog(texLog, c.dirs), parseBibLog(bibLog)];
  const errors = [...tex.errors, ...bib.errors];
  const pdf = await made(output(".pdf"), MAX_PDF);
  const synctex = pdf ? await made(output(".synctex.gz"), MAX_SYNCTEX) : null;
  if (result.timedOut) errors.unshift({ file: null, line: null, message: t("latex.error.timeout", { seconds: timeoutMs / 1000 }) });
  const status = result.timedOut ? "timeout" : result.code === 0 && pdf ? "success" : "error";
  // It failed without TeX saying why: what latexmk said last.
  if (status === "error" && !errors.length) errors.push({ file: null, line: null, message: result.output.trim().slice(-1000) || t("latex.error.noPdf") });
  return {
    status,
    timedOut: result.timedOut,
    log: (texLog || result.output).slice(-MAX_LOG),
    errors,
    warnings: [...tex.warnings, ...bib.warnings],
    // Stopped halfway, a PDF is a piece of one.
    pdf: result.timedOut ? null : pdf,
    synctex: synctex && !result.timedOut ? relativeSynctex(synctex, c.dirs) : null,
  };
}

export async function compileLatex(
  config: Config,
  opts: { compiler: LatexCompiler; mainFile: string; files: LatexSource[]; pageId?: string; clearCache?: boolean },
): Promise<LatexRun> {
  return slot(async () => {
    const started = Date.now();
    const timeoutMs = (config.latex?.timeoutSec ?? 60) * 1000;

    if (!opts.pageId) {
      const work = fs.realpathSync(await fs.promises.mkdtemp(path.join(os.tmpdir(), "nootion-latex-")));
      try {
        await writeProject(work, opts.files);
        const res = await runLatexInDir(config, opts.compiler, opts.mainFile, work, timeoutMs, false);
        return {
          status: res.status,
          durationMs: Date.now() - started,
          log: res.log,
          errors: res.errors,
          warnings: res.warnings,
          pdf: res.pdf,
          synctex: res.synctex,
        };
      } finally {
        await fs.promises.rm(work, { recursive: true, force: true }).catch(() => {});
      }
    }

    const rawDir = latexCacheDir(config.dataDir, opts.pageId, opts.mainFile, opts.compiler);
    const manifestPath = `${rawDir}.manifest.json`;

    return withCacheLock(rawDir, async () => {
      const wipeCache = async () => {
        await fs.promises.rm(rawDir, { recursive: true, force: true }).catch(() => {});
        await fs.promises.rm(manifestPath, { force: true }).catch(() => {});
      };
      const prepareDir = async () => {
        await fs.promises.mkdir(rawDir, { recursive: true });
        return fs.realpathSync(rawDir);
      };

      if (opts.clearCache) await wipeCache();

      let work = await prepareDir();
      const stem = path.posix.basename(opts.mainFile).replace(/\.[^.]+$/, "");
      let hadIncrementalCache = INCREMENTAL_ARTIFACTS.some((ext) => isFile(path.join(work, `${stem}${ext}`)));

      try {
        await syncProject(work, manifestPath, opts.files);
      } catch (err) {
        if (err instanceof HttpError) throw err;
        // Cache directory may be corrupted; wipe and rebuild cleanly.
        await wipeCache();
        work = await prepareDir();
        hadIncrementalCache = false;
        await syncProject(work, manifestPath, opts.files);
      }

      let res = await runLatexInDir(config, opts.compiler, opts.mainFile, work, timeoutMs, true);

      // If an incremental compile fails (not timeout), automatically clear cache and retry cleanly once.
      if (res.status === "error" && !res.timedOut && hadIncrementalCache) {
        await wipeCache();
        work = await prepareDir();
        await syncProject(work, manifestPath, opts.files);
        res = await runLatexInDir(config, opts.compiler, opts.mainFile, work, timeoutMs, false);
      }

      return {
        status: res.status,
        durationMs: Date.now() - started,
        log: res.log,
        errors: res.errors,
        warnings: res.warnings,
        pdf: res.pdf,
        synctex: res.synctex,
      };
    });
  });
}
