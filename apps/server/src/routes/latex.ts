import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { gunzipSync } from "node:zlib";
import yazl from "yazl";
import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import {
  compileLatexInput,
  LATEX_LIMITS,
  LATEX_TEXT_FILE,
  latexForwardQuery,
  latexPath,
  latexPathQuery,
  latexReverseQuery,
  moveLatexFileInput,
  t,
  updateLatexProjectInput,
  writeLatexFileInput,
  type LatexProjectResponse,
  type PageRole,
} from "@nootion/shared";
import { currentTokenScope } from "../api-tokens.js";
import { sendAttachment, uploadedMimeType } from "../attachments.js";
import { latexCompiles } from "../db/schema.js";
import { safeName } from "../export.js";
import { fileStore, holdFiles, streamToTemp } from "../files.js";
import { HttpError, notFound, parseBody, requireUser } from "../http.js";
import { ImportLimitError, MIME, unzip } from "../import-files.js";
import {
  changeLatexFiles,
  createManualLatexSnapshot,
  diffLatexVersion,
  latestLatexPdf,
  pickMainLatexFile,
  latexFile,
  latexPdfUrl,
  latexProject,
  latexSources,
  latexVersionFiles,
  listLatexCompiles,
  listLatexFiles,
  listLatexVersions,
  restoreLatexVersion,
  saveLatexCompile,
  toLatexCompile,
  toLatexFile,
  updateLatexProject,
  type LatexBody,
} from "../latex.js";
import {
  flushLatexProjectCollab,
  readLatexCollabText,
  syncLatexFileToCollab,
  syncLatexProjectToCollab,
} from "../collab.js";
import { compileLatex } from "../latex-engine.js";
import { parseSynctex, synctexForward, synctexReverse, type Synctex } from "../latex-parse.js";
import { assertUnlocked } from "../locks.js";
import { requirePageRole } from "../permissions.js";
import { attachmentHeader } from "./databases.js";

type Project = { Params: { id: string } };
type Version = { Params: { id: string; versionId: string } };

/** LaTeX projects (latex.ts): their files, versions, compilations and PDF. Who may what follows the page. */
export const latexRoutes: FastifyPluginAsync = async (app) => {
  const { db } = app;
  const { dataDir, maxUploadMb } = app.config;
  const compiling = new Set<string>();

  function access(req: FastifyRequest<Project>, min: PageRole = "viewer") {
    const user = requireUser(req);
    const { page } = requirePageRole(db, user.id, req.params.id, min);
    if (page.kind !== "latex") throw notFound();
    return { user, page, by: { userId: user.id, agent: currentTokenScope()?.name ?? null } };
  }
  /** To change it: an editor, and a project that isn't locked. */
  function editing(req: FastifyRequest<Project>) {
    const found = access(req, "editor");
    assertUnlocked(found.page);
    return found;
  }
  const tooLarge = (max = maxUploadMb) => new HttpError(413, "too_large", t("error.fileTooLarge", { max }));

  /** The file sent, in a temporary one that is removed after `fn`. */
  async function withUpload<T>(req: FastifyRequest, maxMb: number, fn: (file: { disk: string; size: number; name: string; mimeType: string }) => Promise<T>): Promise<T> {
    const sent = await req.file({ limits: { fileSize: maxMb * 1024 * 1024, files: 1 } });
    if (!sent) throw new HttpError(400, "no_file", t("error.noFile"));
    const tmp = await streamToTemp(fileStore(dataDir), sent.file, Infinity, () => tooLarge(maxMb));
    try {
      if (sent.file.truncated) throw tooLarge(maxMb);
      return await fn({ disk: tmp.file, size: tmp.size, name: sent.filename, mimeType: sent.mimetype });
    } finally {
      await fs.promises.rm(tmp.file, { force: true });
    }
  }

  /** A file as the project keeps it: a source as text, when it is one; any other in the store, under the id given. */
  async function bodyOf(filePath: string, disk: string, size: number, fileId: string, mimeType?: string): Promise<LatexBody> {
    if (LATEX_TEXT_FILE.test(filePath) && size <= LATEX_LIMITS.maxTextChars * 4) {
      const data = await fs.promises.readFile(disk);
      let content: string;
      try {
        content = new TextDecoder("utf-8", { fatal: true }).decode(data);
      } catch {
        // An older source, in the encoding most of them had.
        content = new TextDecoder("windows-1252").decode(data);
      }
      if (!content.includes("\0") && content.length <= LATEX_LIMITS.maxTextChars) return { kind: "text", content };
    }
    const type = MIME[path.extname(filePath).toLowerCase()] ?? uploadedMimeType(mimeType, filePath);
    return { kind: "binary", fileId, mimeType: type, size: await fileStore(dataDir).putFile(fileId, disk, type) };
  }

  app.get<Project>("/:id", async (req): Promise<LatexProjectResponse> => {
    const { page } = access(req);
    const latest = latestLatexPdf(db, page.id);
    return {
      project: latexProject(db, page.id),
      files: listLatexFiles(db, page.id),
      lastCompile: listLatexCompiles(db, page.id)[0] ?? null,
      pdf: latest ? { url: latexPdfUrl(latest), size: latest.pdfSize ?? 0, compileId: latest.id } : null,
      compiling: compiling.has(page.id),
    };
  });

  app.patch<Project>("/:id", async (req) => {
    const { page } = editing(req);
    const input = parseBody(updateLatexProjectInput, req.body);
    if (input.mainFile) latexFile(db, page.id, input.mainFile);
    return { project: updateLatexProject(db, page.id, input) };
  });

  // --- Files ---

  app.get<Project>("/:id/file", async (req) => {
    const { page } = access(req);
    const row = latexFile(db, page.id, parseBody(latexPathQuery, req.query).path);
    const liveContent = row.kind === "text" ? readLatexCollabText(app.collab, page.id, row.path) : undefined;
    return { file: { ...toLatexFile(row), content: liveContent ?? row.content } };
  });

  // A file as it is, pictures shown by the browser.
  app.get<Project>("/:id/raw", async (req, reply) => {
    const { page } = access(req);
    const row = latexFile(db, page.id, parseBody(latexPathQuery, req.query).path);
    const filename = row.path.split("/").pop()!;
    if (row.kind === "folder") throw new HttpError(400, "is_folder", t("latex.error.badPath", { path: row.path }));
    if (row.kind === "text") {
      return reply.header("content-type", "text/plain; charset=utf-8").header("content-disposition", attachmentHeader(filename)).send(row.content);
    }
    return sendAttachment(reply, dataDir, { id: row.fileId!, filename, mimeType: row.mimeType! }, false, req.headers.range);
  });

  // Makes a text file, or writes a new content of it.
  app.put<Project>("/:id/file", { bodyLimit: 16 * 1024 * 1024 }, async (req) => {
    const { page, by } = editing(req);
    const { path: at, content, baseVersion } = parseBody(writeLatexFileInput, req.body);
    const saved = changeLatexFiles(db, page.id, { ...by, change: "edit" }, (files) => files.put(at, { kind: "text", content }, { baseVersion }));
    await syncLatexFileToCollab(app.collab, page.id, at, content);
    return { file: toLatexFile(saved) };
  });

  app.post<Project>("/:id/folder", async (req) => {
    const { page, by } = editing(req);
    const { path: at } = parseBody(latexPathQuery, req.body);
    changeLatexFiles(db, page.id, { ...by, change: "edit" }, (files) => files.folder(at));
    return { ok: true };
  });

  app.post<Project>("/:id/move", async (req) => {
    const { page, by } = editing(req);
    const { from, to } = parseBody(moveLatexFileInput, req.body);
    changeLatexFiles(db, page.id, { ...by, change: "move" }, (files) => files.move(from, to));
    await syncLatexProjectToCollab(app.collab, db, page.id);
    return { project: latexProject(db, page.id), files: listLatexFiles(db, page.id) };
  });

  // A file, or a folder with what it holds.
  app.delete<Project>("/:id/file", async (req) => {
    const { page, by } = editing(req);
    const { path: at } = parseBody(latexPathQuery, req.query);
    changeLatexFiles(db, page.id, { ...by, change: "delete" }, (files) => files.remove(at));
    await syncLatexProjectToCollab(app.collab, db, page.id);
    return { ok: true };
  });

  // A file as it is, at `path` in the project.
  app.post<Project>("/:id/upload", async (req) => {
    const { page, by } = editing(req);
    const { path: at } = parseBody(latexPathQuery, req.query);
    const fileId = randomUUID();
    return holdFiles([fileId], () =>
      withUpload(req, maxUploadMb, async (sent) => {
        const body = await bodyOf(at, sent.disk, sent.size, fileId, sent.mimeType);
        const saved = changeLatexFiles(db, page.id, { ...by, change: "edit" }, (files) => files.put(at, body));
        if (body.kind === "text") await syncLatexFileToCollab(app.collab, page.id, at, body.content);
        return { file: toLatexFile(saved) };
      }),
    );
  });

  // A project in a zip, as Overleaf exports them: added to the files there are, or in their place (`replace`).
  app.post<Project>("/:id/import", async (req) => {
    const { page, by } = editing(req);
    const replace = (req.query as { replace?: string }).replace === "1";
    const maxMb = LATEX_LIMITS.maxTotalBytes / 1024 / 1024;
    const work = await fs.promises.mkdtemp(path.join(dataDir, ".latex-import-"));
    try {
      return await withUpload(req, maxMb, async (sent) => {
        const skipped: string[] = [];
        const limits = { maxFileBytes: maxUploadMb * 1024 * 1024, maxTotalBytes: LATEX_LIMITS.maxTotalBytes, maxEntries: LATEX_LIMITS.maxEntries };
        // nested: archives inside the archive stay files.
        const sources = await unzip(sent.disk, "", work, limits, { total: 0, entries: 0, nested: Infinity }, (_, detail) => skipped.push(detail?.where ?? "?")).catch((err) => {
          if (err instanceof ImportLimitError) throw new HttpError(413, "too_large", err.message);
          throw new HttpError(400, "not_zip", t("latex.error.notZip"));
        });
        // A zipped folder is the project, not a folder in it.
        const top = sources[0]?.path.split("/")[0];
        const inside = sources.length && sources.every((s) => s.path.startsWith(`${top}/`)) ? top!.length + 1 : 0;
        const wanted = new Map<string, { at: string; disk: string; size: number; fileId: string }>();
        for (const s of sources) {
          const at = latexPath(s.path.slice(inside));
          if (at && !wanted.has(at.toLowerCase())) wanted.set(at.toLowerCase(), { at, disk: s.disk, size: s.size, fileId: randomUUID() });
          else skipped.push(s.path);
        }
        const found = [...wanted.values()];
        if (!found.length) throw new HttpError(400, "empty_zip", t("latex.error.emptyZip"));
        return holdFiles(
          found.map((f) => f.fileId),
          async () => {
            const bodies: [string, LatexBody][] = [];
            for (const f of found) bodies.push([f.at, await bodyOf(f.at, f.disk, f.size, f.fileId)]);
            // Checked again: unpacking takes a while.
            assertUnlocked(access(req, "editor").page);
            changeLatexFiles(db, page.id, { ...by, change: "import" }, (files, tx) => {
              if (replace) files.clear();
              for (const [at, body] of bodies) files.put(at, body);
              // The main file: the one there is, or else the first at the top that is a whole document.
              const has = (p: string) => bodies.some(([at]) => at === p);
              if (replace && !has(latexProject(tx, page.id).mainFile)) {
                const documents = bodies.filter(([at, b]) => b.kind === "text" && /\.(tex|ltx|latex)$/i.test(at) && /^[^%\n]*\\documentclass/m.test(b.content)).map(([at]) => at);
                const main = documents.sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b))[0];
                if (main) updateLatexProject(tx, page.id, { mainFile: main });
              }
            });
            await syncLatexProjectToCollab(app.collab, db, page.id);
            return { imported: found.length, skipped, project: latexProject(db, page.id), files: listLatexFiles(db, page.id) };
          },
        );
      });
    } finally {
      await fs.promises.rm(work, { recursive: true, force: true });
    }
  });

  app.get<Project>("/:id/export", async (req, reply) => {
    const { page } = access(req);
    const zip = new yazl.ZipFile();
    for (const f of latexSources(db, dataDir, page.id, (p) => readLatexCollabText(app.collab, page.id, p))) {
      if (f.kind === "folder") zip.addEmptyDirectory(f.path);
      else zip.addBuffer(Buffer.from((await f.data()) ?? ""), f.path);
    }
    zip.end();
    return reply
      .header("content-type", "application/zip")
      .header("content-disposition", attachmentHeader(`${safeName(page.title)}.zip`))
      .send(zip.outputStream);
  });

  // --- Compiling ---

  app.post<Project>("/:id/compile", { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } }, async (req) => {
    const { user, page } = access(req, "editor");
    const input = parseBody(compileLatexInput, req.body ?? {});
    const project = latexProject(db, page.id);
    let mainFile = input.mainFile ?? project.mainFile;
    if (!input.mainFile) {
      const existing = listLatexFiles(db, page.id).find((f) => f.path === mainFile && f.kind === "text");
      if (!existing) {
        const fallback = pickMainLatexFile(db, page.id);
        if (fallback) {
          mainFile = fallback;
          updateLatexProject(db, page.id, { mainFile });
        }
      }
    }
    const compiler = input.compiler ?? project.compiler;
    if (latexFile(db, page.id, mainFile).kind !== "text") throw new HttpError(400, "bad_path", t("latex.error.badPath", { path: mainFile }));
    if (input.mainFile && mainFile !== project.mainFile) {
      updateLatexProject(db, page.id, { mainFile });
    }
    if (compiling.has(page.id)) throw new HttpError(409, "compiling", t("latex.error.compiling"));
    compiling.add(page.id);
    try {
      const run = await compileLatex(app.config, {
        pageId: page.id,
        compiler,
        mainFile,
        files: latexSources(db, dataDir, page.id, (p) => readLatexCollabText(app.collab, page.id, p)),
      });
      // The project may have been deleted meanwhile.
      access(req, "editor");
      const { log: _log, ...saved } = await saveLatexCompile(db, dataDir, page.id, user.id, mainFile, compiler, run);
      return { compile: toLatexCompile(saved) };
    } finally {
      compiling.delete(page.id);
    }
  });

  app.get<Project>("/:id/compiles", async (req) => ({ compiles: listLatexCompiles(db, access(req).page.id) }));

  app.get<{ Params: { id: string; compileId: string } }>("/:id/compiles/:compileId", async (req) => {
    const { page } = access(req);
    const row = db
      .select()
      .from(latexCompiles)
      .where(and(eq(latexCompiles.pageId, page.id), eq(latexCompiles.id, req.params.compileId)))
      .get();
    if (!row) throw notFound();
    return { compile: toLatexCompile(row), log: row.log };
  });

  const latestPdf = (pageId: string) => {
    const latest = latestLatexPdf(db, pageId);
    if (!latest) throw new HttpError(404, "no_pdf", t("latex.error.noPdf"));
    return latest;
  };
  const pdfFile = (page: { id: string; title: string }) => ({ id: latestPdf(page.id).pdfFileId!, filename: `${safeName(page.title)}.pdf`, mimeType: "application/pdf" });

  app.get<Project & { Querystring: { download?: string } }>("/:id/pdf", async (req, reply) => {
    const { page } = access(req);
    return sendAttachment(reply, dataDir, pdfFile(page), req.query.download !== undefined, req.headers.range);
  });

  // A link that gives the PDF for some minutes without signing in, as for attached files.
  app.get<Project>("/:id/pdf/link", async (req) => {
    const { user, page } = access(req);
    return app.agentFiles.downloadLink(user.id, pdfFile(page));
  });

  // --- SyncTeX ---

  // The last one read: clicks come in series, on one project.
  let lastSynctex: { id: string; synctex: Synctex } | null = null;
  async function synctexOf(pageId: string) {
    const { synctexFileId } = latestPdf(pageId);
    if (synctexFileId && lastSynctex?.id === synctexFileId) return lastSynctex.synctex;
    const data = synctexFileId && (await fileStore(dataDir).read(synctexFileId));
    if (!data) throw new HttpError(404, "no_synctex", t("latex.error.noSynctex"));
    const synctex = parseSynctex(gunzipSync(data).toString("utf8"));
    lastSynctex = { id: synctexFileId, synctex };
    return synctex;
  }

  app.get<Project>("/:id/synctex/forward", async (req) => {
    const { page } = access(req);
    const { file, line } = parseBody(latexForwardQuery, req.query);
    return { places: synctexForward(await synctexOf(page.id), file, line) };
  });

  app.get<Project>("/:id/synctex/reverse", async (req) => {
    const { page } = access(req);
    const q = parseBody(latexReverseQuery, req.query);
    return { source: synctexReverse(await synctexOf(page.id), q.page, q.x, q.y) };
  });

  // --- Versions ---

  app.get<Project>("/:id/history", async (req) => ({ versions: listLatexVersions(db, access(req).page.id) }));

  app.post<Project>("/:id/history", async (req) => {
    const { page, by } = editing(req);
    flushLatexProjectCollab(app.collab, db, page.id, by.userId);
    const version = createManualLatexSnapshot(db, page.id, by);
    return { version, versions: listLatexVersions(db, page.id) };
  });

  app.get<Version>("/:id/history/:versionId", async (req) => ({ files: latexVersionFiles(db, access(req).page.id, req.params.versionId) }));

  app.get<Version>("/:id/history/:versionId/diff", async (req) => {
    const { page } = access(req);
    const q = parseBody(z.object({ to: z.string().max(64).optional(), path: latexPathQuery.shape.path.optional() }), req.query);
    return { files: diffLatexVersion(db, page.id, req.params.versionId, q.to, q.path) };
  });

  app.post<Version>("/:id/history/:versionId/restore", async (req) => {
    const { page, by } = editing(req);
    restoreLatexVersion(db, page.id, req.params.versionId, by);
    await syncLatexProjectToCollab(app.collab, db, page.id);
    return { project: latexProject(db, page.id), files: listLatexFiles(db, page.id) };
  });
};
