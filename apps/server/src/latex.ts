import { createHash, randomUUID } from "node:crypto";
import { diff as diffLines } from "node:util";
import { gunzipSync, gzipSync } from "node:zlib";
import { and, asc, desc, eq, getTableColumns, inArray, isNotNull, sql } from "drizzle-orm";
import {
  LATEX_LIMITS,
  t,
  type LatexCompile,
  type LatexFile,
  type LatexFileDiff,
  type LatexProject,
  type LatexVersion,
} from "@nootion/shared";
import type { Db, DbLike } from "./db/index.js";
import { latexCompiles, latexFiles, latexProjects, latexSnapshots, pages, users } from "./db/schema.js";
import { fileStore, keepFiles } from "./files.js";
import { SNAPSHOT_INTERVAL, thinOut } from "./history.js";
import { HttpError, notFound } from "./http.js";
import type { LatexRun, LatexSource } from "./latex-engine.js";
import { parseSynctex, type Synctex } from "./latex-parse.js";
import { safeName } from "./export.js";

/**
 * LaTeX projects in the database: pages of kind "latex" with their files, versions and compilations. Text is kept in
 * the database; pictures and the like, and PDFs, in the file store.
 */

/** Versions of a project kept at most. */
const MAX_VERSIONS = 300;

const STARTER = String.raw`\documentclass{article}
\usepackage{amsmath}
\usepackage{graphicx}

\begin{document}

\section{Introduction}

\end{document}
`;

const { content: _content, ...fileMeta } = getTableColumns(latexFiles);
type FileMeta = Omit<typeof latexFiles.$inferSelect, "content">;
export type LatexBody = { kind: "text"; content: string } | { kind: "binary"; fileId: string; mimeType: string; size: number };
/** A file as versions keep it. */
type SnapshotFile = Pick<typeof latexFiles.$inferSelect, "path" | "kind" | "content" | "fileId" | "mimeType" | "size">;
export interface LatexChange {
  userId: string;
  /** The app or agent that makes it, if any. */
  agent: string | null;
  change: LatexVersion["change"];
}

export function createLatexProject(db: DbLike, pageId: string, userId: string) {
  db.insert(latexProjects).values({ pageId }).run();
  db.insert(latexFiles)
    .values({ id: randomUUID(), pageId, path: "main.tex", kind: "text", content: STARTER, size: Buffer.byteLength(STARTER), updatedBy: userId })
    .run();
}

/** Active compilations by pageId, shared across authenticated and public read-only routes. */
export const compilingLatexPages = new Set<string>();

export const isLatexTexPath = (filePath: string) => /\.(tex|ltx|latex)$/i.test(filePath);
export const hasLatexDocumentClass = (content: string | null | undefined) => !!content && /^[^%\n]*\\documentclass\b/m.test(content);

/** Picks the best main .tex file in the project: shallowest document with \documentclass, else first .tex file. */
export function pickMainLatexFile(db: DbLike, pageId: string): string | null {
  const rows = db
    .select({ path: latexFiles.path, content: latexFiles.content })
    .from(latexFiles)
    .where(and(eq(latexFiles.pageId, pageId), eq(latexFiles.kind, "text")))
    .all()
    .filter((f) => isLatexTexPath(f.path));
  if (!rows.length) return null;
  const byDepth = (a: { path: string }, b: { path: string }) => a.path.split("/").length - b.path.split("/").length || a.path.localeCompare(b.path);
  const docs = rows.filter((f) => hasLatexDocumentClass(f.content)).sort(byDepth);
  return docs[0]?.path ?? rows.sort(byDepth)[0]!.path;
}

/** Its settings. A project that came without (synced from elsewhere) has those of a new one. */
export function latexProject(db: DbLike, pageId: string): LatexProject {
  return db.select().from(latexProjects).where(eq(latexProjects.pageId, pageId)).get() ?? { pageId, mainFile: "main.tex", compiler: "pdflatex", autoCompile: false };
}

export function updateLatexProject(db: DbLike, pageId: string, set: Partial<Omit<LatexProject, "pageId">>): LatexProject {
  db.insert(latexProjects)
    .values({ ...latexProject(db, pageId), ...set })
    .onConflictDoUpdate({ target: latexProjects.pageId, set: { pageId, ...set } })
    .run();
  return latexProject(db, pageId);
}

const listRows = (db: DbLike, pageId: string): FileMeta[] =>
  db.select(fileMeta).from(latexFiles).where(eq(latexFiles.pageId, pageId)).orderBy(asc(latexFiles.path)).all();

export const toLatexFile = (f: FileMeta): LatexFile => ({
  path: f.path,
  kind: f.kind,
  size: f.size,
  mimeType: f.mimeType,
  version: f.version,
  updatedAt: f.updatedAt.toISOString(),
});
export const listLatexFiles = (db: DbLike, pageId: string) => listRows(db, pageId).map(toLatexFile);

export function latexFile(db: DbLike, pageId: string, path: string) {
  const row = db
    .select()
    .from(latexFiles)
    .where(and(eq(latexFiles.pageId, pageId), eq(latexFiles.path, path)))
    .get();
  if (!row) throw new HttpError(404, "file_not_found", t("latex.error.noFile", { path }));
  return row;
}

const conflict = (path: string) => new HttpError(409, "file_exists", t("latex.error.exists", { path }));
const parentOf = (path: string) => path.split("/").slice(0, -1).join("/");
/** Names that differ only by their case are one file on some computers: a project has one of them at most. */
const key = (path: string) => path.toLowerCase();

/** The files of a project while they are changed, inside a transaction. */
class ProjectFiles {
  private byKey: Map<string, FileMeta>;
  constructor(
    private tx: DbLike,
    private pageId: string,
    private userId: string,
  ) {
    this.byKey = new Map(listRows(tx, pageId).map((f) => [key(f.path), f]));
  }

  private at(path: string): FileMeta {
    const found = this.byKey.get(key(path));
    if (found?.path !== path) throw new HttpError(404, "file_not_found", t("latex.error.noFile", { path }));
    return found;
  }
  private within(path: string) {
    return [...this.byKey.values()].filter((f) => f.path === path || f.path.startsWith(`${path}/`));
  }
  private insert(path: string, set: Partial<typeof latexFiles.$inferInsert> & { kind: FileMeta["kind"] }): FileMeta {
    const row = this.tx
      .insert(latexFiles)
      .values({ id: randomUUID(), pageId: this.pageId, path, updatedBy: this.userId, ...set })
      .returning(fileMeta)
      .get();
    this.byKey.set(key(path), row);
    return row;
  }

  /** The folder at `path`, made with those above it when missing. */
  folder(path: string): void {
    if (!path) return;
    const found = this.byKey.get(key(path));
    if (found) {
      if (found.path !== path || found.kind !== "folder") throw conflict(found.path);
      return;
    }
    this.folder(parentOf(path));
    this.insert(path, { kind: "folder" });
  }

  put(path: string, body: LatexBody, opts: { baseVersion?: number; version?: number } = {}): FileMeta {
    const found = this.byKey.get(key(path));
    if (found && (found.path !== path || found.kind === "folder")) throw conflict(found.path);
    if (opts.baseVersion !== undefined && opts.baseVersion !== (found?.version ?? 0)) {
      throw new HttpError(409, "file_changed", t("latex.error.changed", { path, version: found?.version ?? 0 }));
    }
    const set =
      body.kind === "text"
        ? { kind: body.kind, content: body.content, fileId: null, mimeType: null, size: Buffer.byteLength(body.content) }
        : { kind: body.kind, content: null, fileId: body.fileId, mimeType: body.mimeType, size: body.size };
    if (!found) {
      this.folder(parentOf(path));
      return this.insert(path, { ...set, ...(opts.version ? { version: opts.version } : {}) });
    }
    const row = this.tx
      .update(latexFiles)
      .set({ ...set, version: found.version + 1, updatedAt: new Date(), updatedBy: this.userId })
      .where(eq(latexFiles.id, found.id))
      .returning(fileMeta)
      .get()!;
    this.byKey.set(key(path), row);
    return row;
  }

  /** Renames or moves a file, or a folder with what it holds. The main file stays the main one. */
  move(from: string, to: string): void {
    const moved = this.at(from);
    if (to === from) return;
    if (to.startsWith(`${from}/`)) throw new HttpError(400, "cycle", t("latex.error.cycle"));
    const there = this.byKey.get(key(to));
    if (there && there.id !== moved.id) throw conflict(there.path);
    this.folder(parentOf(to));
    const project = latexProject(this.tx, this.pageId);
    for (const f of this.within(from)) {
      const path = to + f.path.slice(from.length);
      if (path.length > 500) throw new HttpError(400, "bad_path", t("latex.error.badPath", { path }));
      this.tx.update(latexFiles).set({ path, updatedAt: new Date(), updatedBy: this.userId }).where(eq(latexFiles.id, f.id)).run();
      if (f.path === project.mainFile) updateLatexProject(this.tx, this.pageId, { mainFile: path });
      this.byKey.delete(key(f.path));
      this.byKey.set(key(path), { ...f, path });
    }
  }

  remove(path: string): void {
    this.at(path);
    const project = latexProject(this.tx, this.pageId);
    let removedMain = false;
    for (const f of this.within(path)) {
      if (f.path === project.mainFile) removedMain = true;
      this.tx.delete(latexFiles).where(eq(latexFiles.id, f.id)).run();
      this.byKey.delete(key(f.path));
    }
    if (removedMain) {
      const next = pickMainLatexFile(this.tx, this.pageId);
      if (next) updateLatexProject(this.tx, this.pageId, { mainFile: next });
    }
  }

  clear(): void {
    this.tx.delete(latexFiles).where(eq(latexFiles.pageId, this.pageId)).run();
    this.byKey.clear();
  }
}

/** Changes the files of a project, all or nothing: the version before is kept, and the project stays within its limits. */
export function changeLatexFiles<T>(db: Db, pageId: string, by: LatexChange, fn: (files: ProjectFiles, tx: DbLike) => T): T {
  return db.transaction((tx) => {
    recordLatexVersion(tx, pageId, by);
    const result = fn(new ProjectFiles(tx, pageId, by.userId), tx);
    const { count, size } = tx
      .select({ count: sql<number>`count(*)`, size: sql<number>`coalesce(sum(${latexFiles.size}), 0)` })
      .from(latexFiles)
      .where(eq(latexFiles.pageId, pageId))
      .get()!;
    if (count > LATEX_LIMITS.maxEntries || size > LATEX_LIMITS.maxTotalBytes) {
      throw new HttpError(413, "project_too_large", t("latex.error.projectTooLarge", { files: LATEX_LIMITS.maxEntries, max: LATEX_LIMITS.maxTotalBytes / 1024 / 1024 }));
    }
    tx.update(pages).set({ updatedAt: new Date(), updatedBy: by.userId }).where(eq(pages.id, pageId)).run();
    return result;
  });
}

// --- Versions ---

const snapshotColumns = {
  path: latexFiles.path,
  kind: latexFiles.kind,
  content: latexFiles.content,
  fileId: latexFiles.fileId,
  mimeType: latexFiles.mimeType,
  size: latexFiles.size,
};
const snapshotFiles = (db: DbLike, pageId: string): SnapshotFile[] =>
  db.select(snapshotColumns).from(latexFiles).where(eq(latexFiles.pageId, pageId)).orderBy(asc(latexFiles.path)).all();

/**
 * Keeps the project as it is before a change, unless nothing changed since the last version. While the same hands go
 * on editing, one is enough for some minutes.
 * shortcut: each version holds the whole text, compressed; store texts once by hash if projects of many MB are common.
 */
function recordLatexVersion(db: DbLike, pageId: string, by: LatexChange, opts: { now?: Date; force?: boolean } = {}): string | null {
  const now = opts.now ?? new Date();
  const last = db
    .select({ id: latexSnapshots.id, hash: latexSnapshots.hash, agent: latexSnapshots.agent, createdAt: latexSnapshots.createdAt })
    .from(latexSnapshots)
    .where(eq(latexSnapshots.pageId, pageId))
    .orderBy(desc(latexSnapshots.createdAt))
    .limit(1)
    .get();
  if (!opts.force && by.change === "edit" && last && last.agent === by.agent && now.getTime() - last.createdAt.getTime() < SNAPSHOT_INTERVAL) return null;
  const { mainFile, compiler } = latexProject(db, pageId);
  const files = snapshotFiles(db, pageId);
  const json = JSON.stringify(files);
  const hash = createHash("sha256").update(JSON.stringify([mainFile, compiler])).update(json).digest("hex");
  if (!opts.force && last?.hash === hash) return null;
  const id = randomUUID();
  db.insert(latexSnapshots)
    .values({
      id,
      pageId,
      files: gzipSync(json),
      hash,
      fileCount: files.filter((f) => f.kind !== "folder").length,
      fileIds: files.flatMap((f) => (f.fileId ? [f.fileId] : [])),
      mainFile,
      compiler,
      change: by.change,
      authorId: by.userId,
      agent: by.agent,
      createdAt: now,
    })
    .run();
  const rows = db
    .select({ id: latexSnapshots.id, createdAt: latexSnapshots.createdAt })
    .from(latexSnapshots)
    .where(eq(latexSnapshots.pageId, pageId))
    .orderBy(desc(latexSnapshots.createdAt))
    .all();
  const drop = [...new Set([...thinOut(rows, now), ...rows.slice(MAX_VERSIONS).map((r) => r.id)])].filter((dropId) => dropId !== id);
  if (drop.length) db.delete(latexSnapshots).where(inArray(latexSnapshots.id, drop)).run();
  return id;
}

/** Records a manual snapshot of the project's current state immediately. */
export function createManualLatexSnapshot(db: Db, pageId: string, by: Omit<LatexChange, "change">): LatexVersion {
  const id = db.transaction((tx) => recordLatexVersion(tx, pageId, { ...by, change: "manual" }, { force: true }))!;
  return listLatexVersions(db, pageId).find((v) => v.id === id)!;
}

export function listLatexVersions(db: Db, pageId: string): LatexVersion[] {
  return db
    .select({
      id: latexSnapshots.id,
      createdAt: latexSnapshots.createdAt,
      change: latexSnapshots.change,
      agent: latexSnapshots.agent,
      files: latexSnapshots.fileCount,
      authorId: users.id,
      authorName: users.name,
    })
    .from(latexSnapshots)
    .leftJoin(users, eq(users.id, latexSnapshots.authorId))
    .where(eq(latexSnapshots.pageId, pageId))
    .orderBy(desc(latexSnapshots.createdAt))
    .all()
    .map(({ authorId, authorName, createdAt, ...v }) => ({ ...v, createdAt: createdAt.toISOString(), author: authorId ? { id: authorId, name: authorName! } : null }));
}

function latexVersion(db: DbLike, pageId: string, id: string) {
  const row = db
    .select()
    .from(latexSnapshots)
    .where(and(eq(latexSnapshots.pageId, pageId), eq(latexSnapshots.id, id)))
    .get();
  if (!row) throw notFound();
  return { ...row, files: JSON.parse(gunzipSync(row.files).toString("utf8")) as SnapshotFile[] };
}

/** The files of a version, without what is in them. */
export const latexVersionFiles = (db: Db, pageId: string, id: string) =>
  latexVersion(db, pageId, id).files.map(({ path, kind, size, mimeType }) => ({ path, kind, size, mimeType }));

/** What changed from a version to another (`toId`), or to the project as it is now. `path`: that file only. */
export function diffLatexVersion(db: Db, pageId: string, fromId: string, toId?: string, path?: string): LatexFileDiff[] {
  const notFolders = (files: SnapshotFile[]) => new Map(files.filter((f) => f.kind !== "folder" && (!path || f.path === path)).map((f) => [f.path, f]));
  const before = notFolders(latexVersion(db, pageId, fromId).files);
  const after = notFolders(toId ? latexVersion(db, pageId, toId).files : snapshotFiles(db, pageId));
  const out: LatexFileDiff[] = [];
  for (const p of [...new Set([...before.keys(), ...after.keys()])].sort()) {
    const [a, b] = [before.get(p), after.get(p)];
    if (a && b && a.content === b.content && a.fileId === b.fileId) continue;
    const status = !a ? "added" : !b ? "deleted" : "modified";
    if (a?.fileId || b?.fileId) out.push({ path: p, status, binary: true, added: 0, removed: 0, diff: null });
    else out.push({ path: p, status, binary: false, ...unifiedDiff(a?.content ?? "", b?.content ?? "") });
  }
  return out;
}

const splitLines = (text: string) => (text ? text.replace(/\r?\n$/, "").split(/\r?\n/) : []);

/** The hunks of a unified diff, with three lines around each change. */
export function unifiedDiff(before: string, after: string): { added: number; removed: number; diff: string } {
  const [a, b] = [splitLines(before), splitLines(after)];
  // What is the same at both ends needs no comparing.
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  const [midA, midB] = [a.slice(start, a.length - end), b.slice(start, b.length - end)];
  const lines: { op: " " | "-" | "+"; text: string }[] = a.slice(0, start).map((text) => ({ op: " ", text }));
  // shortcut: past 5000 lines the changed part shows as replaced whole; compare in a worker if that gets in the way.
  if (midA.length + midB.length > 5000) lines.push(...midA.map((text) => ({ op: "-" as const, text })), ...midB.map((text) => ({ op: "+" as const, text })));
  // Node's diff(actual, expected): 1 is what only the first has, -1 only the second.
  else for (const [op, text] of diffLines(midA, midB)) lines.push({ op: op === 0 ? " " : op === 1 ? "-" : "+", text });
  lines.push(...a.slice(a.length - end).map((text) => ({ op: " " as const, text })));

  const hunks: string[] = [];
  let [lineA, lineB] = [1, 1];
  for (let i = 0; i < lines.length; ) {
    if (lines[i]!.op === " " && !lines.slice(i, i + 4).some((l) => l.op !== " ")) {
      lineA++;
      lineB++;
      i++;
      continue;
    }
    // Up to the last change that has less than seven unchanged lines before the next one.
    let last = i;
    for (let j = i; j < lines.length && j - last <= 7; j++) if (lines[j]!.op !== " ") last = j;
    const hunk = lines.slice(i, last + 4);
    const [inA, inB] = [hunk.filter((l) => l.op !== "+").length, hunk.filter((l) => l.op !== "-").length];
    hunks.push(`@@ -${inA ? lineA : lineA - 1},${inA} +${inB ? lineB : lineB - 1},${inB} @@`, ...hunk.map((l) => l.op + l.text));
    lineA += inA;
    lineB += inB;
    i += hunk.length;
  }
  return { added: lines.filter((l) => l.op === "+").length, removed: lines.filter((l) => l.op === "-").length, diff: hunks.join("\n") };
}

/** Puts a version back, settings included; the project as it is now becomes a version. */
export function restoreLatexVersion(db: Db, pageId: string, id: string, by: Omit<LatexChange, "change">) {
  const version = latexVersion(db, pageId, id);
  changeLatexFiles(db, pageId, { ...by, change: "restore" }, (files, tx) => {
    // Numbers go on from those of the files there are: what someone read before is then known to be old.
    const next = Math.max(0, ...listRows(tx, pageId).map((f) => f.version)) + 1;
    files.clear();
    for (const f of version.files) {
      if (f.kind === "folder") files.folder(f.path);
      else files.put(f.path, f.kind === "text" ? { kind: "text", content: f.content ?? "" } : { kind: "binary", fileId: f.fileId!, mimeType: f.mimeType!, size: f.size }, { version: next });
    }
    updateLatexProject(tx, pageId, { mainFile: version.mainFile, compiler: version.compiler });
  });
}

// --- Compilations ---

export const toLatexCompile = (
  c: Omit<typeof latexCompiles.$inferSelect, "log">,
  pdfUrl: (c: { pageId: string; id: string }) => string = latexPdfUrl,
): LatexCompile => ({
  id: c.id,
  status: c.status,
  compiler: c.compiler,
  mainFile: c.mainFile,
  durationMs: c.durationMs,
  errors: c.errors,
  warnings: c.warnings,
  pdf: c.pdfFileId ? { url: pdfUrl(c), size: c.pdfSize ?? 0 } : null,
  createdAt: c.createdAt.toISOString(),
});
/** With the compilation in it, so that no browser shows an older one. */
export const latexPdfUrl = (c: { pageId: string; id: string }) => `/api/latex/${c.pageId}/pdf?compile=${c.id}`;
export const publicLatexPdfUrl = (token: string) => (c: { pageId: string; id: string }) =>
  `/api/public/${encodeURIComponent(token)}/latex/${c.pageId}/pdf?compile=${c.id}`;

export function listLatexCompiles(
  db: Db,
  pageId: string,
  pdfUrl: (c: { pageId: string; id: string }) => string = latexPdfUrl,
): LatexCompile[] {
  const { log: _log, ...columns } = getTableColumns(latexCompiles);
  return db
    .select(columns)
    .from(latexCompiles)
    .where(eq(latexCompiles.pageId, pageId))
    .orderBy(desc(latexCompiles.createdAt))
    .all()
    .map((row) => toLatexCompile(row, pdfUrl));
}

/** The compilation the latest PDF is from. */
export const latestLatexPdf = (db: Db, pageId: string) =>
  db
    .select()
    .from(latexCompiles)
    .where(and(eq(latexCompiles.pageId, pageId), isNotNull(latexCompiles.pdfFileId)))
    .orderBy(desc(latexCompiles.createdAt))
    .limit(1)
    .get();

export function latestLatexPdfFile(db: Db, page: { id: string; title: string }) {
  const latest = latestLatexPdf(db, page.id);
  if (!latest) throw new HttpError(404, "no_pdf", t("latex.error.noPdf"));
  return { id: latest.pdfFileId!, filename: `${safeName(page.title)}.pdf`, mimeType: "application/pdf" };
}

let lastSynctex: { id: string; synctex: Synctex } | null = null;
export async function readLatexSynctex(db: Db, dataDir: string, pageId: string): Promise<Synctex> {
  const latest = latestLatexPdf(db, pageId);
  if (!latest) throw new HttpError(404, "no_pdf", t("latex.error.noPdf"));
  const { synctexFileId } = latest;
  if (synctexFileId && lastSynctex?.id === synctexFileId) return lastSynctex.synctex;
  const data = synctexFileId && (await fileStore(dataDir).read(synctexFileId));
  if (!data) throw new HttpError(404, "no_synctex", t("latex.error.noSynctex"));
  const synctex = parseSynctex(gunzipSync(data).toString("utf8"));
  lastSynctex = { id: synctexFileId, synctex };
  return synctex;
}

/** Keeps a compilation, and its PDF in the place of the one before. Without a PDF, the one before stays. */
export async function saveLatexCompile(
  db: Db,
  dataDir: string,
  pageId: string,
  userId: string | null,
  mainFile: string,
  compiler: LatexCompile["compiler"],
  run: LatexRun,
) {
  const store = fileStore(dataDir);
  const pdfFileId = run.pdf ? randomUUID() : null;
  const synctexFileId = run.pdf && run.synctex ? randomUUID() : null;
  // From the cleaner, until their row is in.
  const letGo = keepFiles([pdfFileId, synctexFileId].filter((id) => id !== null));
  try {
    return await save();
  } finally {
    letGo();
  }
  async function save() {
    if (pdfFileId) await store.putBuffer(pdfFileId, run.pdf!, "application/pdf");
    if (synctexFileId) await store.putBuffer(synctexFileId, run.synctex!, "application/gzip");
    const old: string[] = [];
    const row = db.transaction((tx) => {
      if (pdfFileId) {
        const had = and(eq(latexCompiles.pageId, pageId), isNotNull(latexCompiles.pdfFileId));
        for (const c of tx.select().from(latexCompiles).where(had).all()) old.push(c.pdfFileId!, ...(c.synctexFileId ? [c.synctexFileId] : []));
        tx.update(latexCompiles).set({ pdfFileId: null, pdfSize: null, synctexFileId: null }).where(had).run();
      }
      const saved = tx
        .insert(latexCompiles)
        .values({
          id: randomUUID(),
          pageId,
          status: run.status,
          compiler,
          mainFile,
          durationMs: run.durationMs,
          errors: run.errors,
          warnings: run.warnings,
          log: run.log,
          pdfFileId,
          pdfSize: run.pdf?.length ?? null,
          synctexFileId,
          createdBy: userId,
          createdAt: new Date(),
        })
        .returning()
        .get();
      const rows = tx
        .select({ id: latexCompiles.id, pdf: latexCompiles.pdfFileId })
        .from(latexCompiles)
        .where(eq(latexCompiles.pageId, pageId))
        .orderBy(desc(latexCompiles.createdAt))
        .all();
      const drop = rows.slice(LATEX_LIMITS.keptCompiles).filter((r) => !r.pdf);
      if (drop.length)
        tx.delete(latexCompiles)
          .where(
            inArray(
              latexCompiles.id,
              drop.map((r) => r.id),
            ),
          )
          .run();
      return saved;
    });
    for (const id of old) await store.remove(id);
    return row;
  }
}

// --- Elsewhere ---

/** The files of a project as they are, for a compilation or an archive. */
export function latexSources(
  db: Db,
  dataDir: string,
  pageId: string,
  liveText?: (filePath: string) => string | undefined,
): LatexSource[] {
  return snapshotFiles(db, pageId).map((f) =>
    f.kind === "folder"
      ? { path: f.path, kind: "folder" }
      : {
          path: f.path,
          kind: "file",
          data: async () => (f.kind === "text" ? (liveText?.(f.path) ?? f.content) : fileStore(dataDir).read(f.fileId!)),
        },
  );
}

/** Every file of the store that LaTeX projects need, their versions included. */
export const latexFileIds = (db: Db) =>
  db.all<{ id: string }>(sql`
    SELECT file_id AS id FROM latex_files WHERE file_id IS NOT NULL
    UNION SELECT pdf_file_id FROM latex_compiles WHERE pdf_file_id IS NOT NULL
    UNION SELECT synctex_file_id FROM latex_compiles WHERE synctex_file_id IS NOT NULL
    UNION SELECT j.value FROM latex_snapshots s, json_each(s.file_ids) j
  `);

/** The stored files of some projects, to copy before `copyLatexProjects`. */
export const latexStoredFiles = (db: Db, pageIds: string[]) =>
  pageIds.length
    ? db
        .select({ id: latexFiles.fileId })
        .from(latexFiles)
        .where(and(inArray(latexFiles.pageId, pageIds), isNotNull(latexFiles.fileId)))
        .all()
        .map((f) => f.id!)
    : [];

/** Copies projects with their pages (templates.ts): settings and files, not versions nor PDFs. `ids`: the new id of each page and stored file. */
export function copyLatexProjects(tx: DbLike, pageIds: string[], ids: Map<string, string>, userId: string) {
  for (const pageId of pageIds) {
    const to = ids.get(pageId)!;
    const { mainFile, compiler, autoCompile } = latexProject(tx, pageId);
    updateLatexProject(tx, to, { mainFile, compiler, autoCompile });
    for (const f of tx.select().from(latexFiles).where(eq(latexFiles.pageId, pageId)).all()) {
      tx.insert(latexFiles)
        .values({ id: randomUUID(), pageId: to, path: f.path, kind: f.kind, content: f.content, fileId: f.fileId && ids.get(f.fileId), mimeType: f.mimeType, size: f.size, updatedBy: userId })
        .run();
    }
  }
}
