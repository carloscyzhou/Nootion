import yazl from "yazl";
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { and, eq, inArray } from "drizzle-orm";
import { attachments, latexCompiles, pages, publicLinks } from "../db/schema.js";
import { sendAttachment } from "../attachments.js";
import { readLatexCollabText, type ProseMirrorNode } from "../collab.js";
import { safeName } from "../export.js";
import { HttpError, notFound, parseBody } from "../http.js";
import { verifyPassword } from "../auth/password.js";
import { isExpired, requireOpen, setUnlockCookie, tooManyAttempts, unlockLimiter } from "../public-access.js";
import { getChain, getPageRole, isTrashed } from "../permissions.js";
import { inlineSyncedBlocks } from "../synced-blocks.js";
import { getPageMeta, listDescendants, inTree, toSummary } from "../pages.js";
import { enrichRows, listProperties, listViews, loadDatabase, toRow } from "../databases.js";
import {
  compilingLatexPages,
  hasLatexDocumentClass,
  isLatexTexPath,
  latestLatexPdf,
  latestLatexPdfFile,
  latexFile,
  latexProject,
  latexSources,
  listLatexCompiles,
  listLatexFiles,
  publicLatexPdfUrl,
  readLatexSynctex,
  saveLatexCompile,
  toLatexCompile,
  toLatexFile,
} from "../latex.js";
import { compileLatex } from "../latex-engine.js";
import { synctexForward, synctexReverse } from "../latex-parse.js";
import {
  atLeast,
  calendarSources,
  compileLatexInput,
  latexForwardQuery,
  latexPathQuery,
  latexReverseQuery,
  publicLinkUnlockInput,
  SITE_SEARCH_LIMIT,
  t,
  type LatexProjectResponse,
  type PublicSiteSearchResult,
} from "@nootion/shared";
import { isSite, siteView } from "../sites.js";
import { attachmentHeader } from "./databases.js";
import { ftsQuery } from "./search.js";

/** Read-only access through a public link. No account needed. */
export const publicRoutes: FastifyPluginAsync = async (app) => {
  const db = app.db;

  const find = (token: string) => {
    const link = db.select().from(publicLinks).where(eq(publicLinks.token, token)).get();
    if (!link || isTrashed(getChain(db, link.pageId))) throw notFound();
    return link;
  };

  /** The link, once it is known to be open to this visitor: not expired, and its password typed if it has one. */
  const resolve = (req: FastifyRequest<{ Params: { token: string } }>, reply: FastifyReply) => {
    const link = find(req.params.token);
    requireOpen(app, req, reply, "page", link);
    return link;
  };

  const attempts = unlockLimiter();

  // The visitor types the link's password; the right one is remembered by a cookie for this link only.
  app.post<{ Params: { token: string } }>("/:token/unlock", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (req, reply) => {
    const link = find(req.params.token);
    const { password } = parseBody(publicLinkUnlockInput, req.body);
    if (isExpired(link)) return requireOpen(app, req, reply, "page", link);
    if (!link.passwordHash) return { ok: true };
    if (!attempts(link.token)) throw tooManyAttempts();
    if (!(await verifyPassword(link.passwordHash, password))) throw new HttpError(403, "bad_password", t("public.badPassword"));
    setUnlockCookie(app, reply, "page", link);
    return { ok: true };
  });

  /**
   * True if the page is reachable through this link: the root, a live subpage when allowed, or a
   * database embedded in a reachable page (and its rows), since it is part of that page's content.
   */
  const inScope = (link: typeof publicLinks.$inferSelect, pageId: string) => {
    if (pageId === link.pageId) return true;
    const chain = getChain(db, pageId);
    const rootIndex = chain.findIndex((c) => c.id === link.pageId);
    if (rootIndex < 0 || isTrashed(chain)) return false;
    if (link.includeSubpages) return true;
    const below = chain.slice(0, rootIndex);
    const rows = db
      .select({ id: pages.id, kind: pages.kind })
      .from(pages)
      .where(
        inArray(
          pages.id,
          below.map((c) => c.id),
        ),
      )
      .all();
    const kind = new Map(rows.map((r) => [r.id, r.kind]));
    return below.every(
      (c) => kind.get(c.id) === "row" || kind.get(c.id) === "block" || (kind.get(c.id) === "database" && c.parentId !== null && embeds(c.parentId, c.id)),
    );
  };

  const embeds = (pageId: string, databaseId: string) => {
    const p = db.select({ content: pages.contentJson }).from(pages).where(eq(pages.id, pageId)).get();
    const walk = (n: ProseMirrorNode | null | undefined): boolean =>
      !!n && ((n.type === "databaseBlock" && n.attrs?.pageId === databaseId) || (n.content ?? []).some(walk));
    return walk(p?.content as ProseMirrorNode | null);
  };

  /**
   * Makes stored content safe to publish: links to pages outside the link's scope lose their title,
   * and files are served through the public link instead of the private API.
   */
  const sanitize = (link: typeof publicLinks.$inferSelect, node: ProseMirrorNode): ProseMirrorNode => {
    const out: ProseMirrorNode = { ...node };
    const attrs = node.attrs ? { ...node.attrs } : undefined;
    if (attrs && node.type === "databaseBlock" && (typeof attrs.pageId !== "string" || !inScope(link, attrs.pageId))) attrs.pageId = null;
    // Calendars only show the databases the link already publishes.
    if (attrs && node.type === "calendarBlock") attrs.sources = calendarSources(attrs.sources).filter((s) => inScope(link, s.databaseId));
    if (attrs && (node.type === "pageLink" || node.type === "pageMention")) {
      const pageId = typeof attrs.pageId === "string" ? attrs.pageId : null;
      if (!pageId || !inScope(link, pageId)) {
        attrs.pageId = null;
        attrs.title = t("page.private");
      }
    }
    // What buttons do (databases, webhooks) is not published: they show without it, and do nothing.
    if (attrs && node.type === "buttonBlock") attrs.config = { label: (attrs.config as { label?: string } | undefined)?.label ?? "", steps: [], form: null };
    // Who set a reminder, and when, is nobody else's business.
    if (attrs && node.type === "dateMention") Object.assign(attrs, { reminder: null, remindAt: null, remindUser: null });
    // A carousel's images are served through the link too; database widgets show nothing.
    if (attrs && node.type === "imageCarousel" && Array.isArray(attrs.images))
      attrs.images = attrs.images.map((src) =>
        typeof src === "string" ? src.replace(/^\/api\/attachments\/([0-9a-f-]{36})/, `/api/public/${link.token}/attachments/$1`) : src,
      );
    if (attrs && "databaseId" in attrs) Object.assign(attrs, { databaseId: null, viewId: null, ...("rowId" in attrs ? { rowId: null } : {}) });
    if (attrs) {
      for (const key of ["src", "url"]) {
        const value = attrs[key];
        const m = typeof value === "string" ? /^\/api\/attachments\/([0-9a-f-]{36})/.exec(value) : null;
        if (m) attrs[key] = `/api/public/${link.token}/attachments/${m[1]}`;
      }
      out.attrs = attrs;
    }
    if (node.content) out.content = node.content.map((c) => sanitize(link, c));
    return out;
  };

  /**
   * Synced blocks are published with the page that shows them when their content is part of what the link publishes,
   * or when whoever made the link can read it: someone who can edit the page can't publish content they can't see.
   */
  const syncedPublished = (link: typeof publicLinks.$inferSelect, id: string) =>
    inScope(link, id) || (!!link.createdBy && atLeast(getPageRole(db, link.createdBy, id), "viewer"));

  // Button columns are published without what they do.
  const publicProperties = <T extends { config: { button?: unknown } }>(properties: T[]): T[] =>
    properties.map((p) => (p.config.button ? { ...p, config: { ...p.config, button: undefined } } : p));

  const publicPage = (link: typeof publicLinks.$inferSelect, p: typeof pages.$inferSelect) => {
    let row = null;
    if (p.kind === "row" && p.parentId) {
      const properties = listProperties(db, p.parentId);
      const data = toRow(p, properties);
      const { related, rollupTargets } = enrichRows(db, properties, [data], (id) => inScope(link, id));
      row = { properties: publicProperties(properties), values: data.values, related, rollupTargets };
    }
    return {
      ...toSummary(p),
      updatedAt: p.updatedAt.toISOString(),
      description: p.description,
      fullWidth: p.fullWidth,
      font: p.font ?? null,
      propertiesDisplay: p.propertiesDisplay ?? null,
      cover: p.cover?.replace(/^\/api\/attachments\//, `/api/public/${link.token}/attachments/`) ?? null,
      coverPosition: p.coverPosition,
      coverCredit: p.coverCredit ?? null,
      content: p.contentJson
        ? sanitize(
            link,
            inlineSyncedBlocks(db, p.contentJson as ProseMirrorNode, (id) => syncedPublished(link, id)),
          )
        : null,
      row,
    };
  };

  app.get<{ Params: { token: string } }>("/:token", async (req, reply) => {
    const link = resolve(req, reply);
    const root = getPageMeta(db, link.pageId)!;
    const subpages = link.includeSubpages ? listDescendants(db, root.id).filter(inTree).map(toSummary) : [];
    return { root: { ...toSummary(root), parentId: null }, pages: subpages, site: siteView(db, link, root.title) };
  });

  // The search box of a mini-site: titles and text of the pages it publishes (not the values of database rows,
  // which may name people), best first.
  app.get<{ Params: { token: string }; Querystring: { q?: string } }>("/:token/search", async (req, reply) => {
    const link = resolve(req, reply);
    if (!isSite(db, link)) throw notFound();
    const query = ftsQuery(String(req.query.q ?? "").slice(0, 200));
    if (!query) return { results: [] };
    const found = db.$client
      .prepare(
        `SELECT p.id, p.title, p.icon, p.kind,
                snippet(pages_fts, 2, char(1), char(2), '…', 14) AS body
           FROM pages_fts f JOIN pages p ON p.id = f.page_id
          WHERE pages_fts MATCH ? AND p.deleted_at IS NULL AND p.template = 0 AND p.kind <> 'block'
          ORDER BY bm25(pages_fts, 0, 8, 1, 0)
          LIMIT 300`,
      )
      .all(`{title body} : (${query})`) as { id: string; title: string; icon: string | null; kind: string; body: string | null }[];
    const results: PublicSiteSearchResult[] = [];
    for (const r of found) {
      if (results.length >= SITE_SEARCH_LIMIT) break;
      if (!inScope(link, r.id)) continue;
      results.push({ id: r.id, title: r.title, icon: r.icon, kind: r.kind, snippet: r.body ?? "" });
    }
    return { results };
  });

  app.get<{ Params: { token: string; pageId: string } }>("/:token/pages/:pageId", async (req, reply) => {
    const link = resolve(req, reply);
    if (!inScope(link, req.params.pageId)) throw notFound();
    const page = db.select().from(pages).where(eq(pages.id, req.params.pageId)).get();
    if (!page) throw notFound();
    return { page: publicPage(link, page) };
  });

  // Read-only database. Names of people are not published.
  // `page` and `block`: shown in a linked view, with that block's views (the database's own until it has some).
  app.get<{ Params: { token: string; id: string }; Querystring: { page?: string; block?: string } }>("/:token/databases/:id", async (req, reply) => {
    const link = resolve(req, reply);
    if (!inScope(link, req.params.id)) throw notFound();
    const meta = getPageMeta(db, req.params.id);
    if (!meta || meta.kind !== "database") throw notFound();
    const data = loadDatabase(db, meta, "viewer", (id) => inScope(link, id));
    if (req.query.page && req.query.block && inScope(link, req.query.page)) {
      const own = listViews(db, meta.id, { pageId: req.query.page, blockId: req.query.block });
      if (own.length) data.views = own;
    }
    return { database: { ...data, properties: publicProperties(data.properties), people: {}, templates: [], defaultTemplateId: null } };
  });

  app.get<{ Params: { token: string; id: string }; Querystring: { embed?: string } }>("/:token/attachments/:id", async (req, reply) => {
    const link = resolve(req, reply);
    const a = db.select().from(attachments).where(eq(attachments.id, req.params.id)).get();
    if (!a || !inScope(link, a.pageId)) throw notFound();
    return sendAttachment(reply, app.config.dataDir, a, false, req.headers.range, req.query.embed !== undefined);
  });

  // --- Read-only LaTeX project access (view files, PDF, SyncTeX, and rate-limited read-only compile) ---

  const resolveLatex = (req: FastifyRequest<{ Params: { token: string; pageId: string } }>, reply: FastifyReply) => {
    const link = resolve(req, reply);
    if (!inScope(link, req.params.pageId)) throw notFound();
    const meta = getPageMeta(db, req.params.pageId);
    if (!meta || meta.kind !== "latex") throw notFound();
    return { link, page: meta };
  };

  app.get<{ Params: { token: string; pageId: string } }>("/:token/latex/:pageId", async (req, reply): Promise<LatexProjectResponse> => {
    const { link, page } = resolveLatex(req, reply);
    const pdfUrl = publicLatexPdfUrl(link.token);
    const latest = latestLatexPdf(db, page.id);
    return {
      project: latexProject(db, page.id),
      files: listLatexFiles(db, page.id),
      lastCompile: listLatexCompiles(db, page.id, pdfUrl)[0] ?? null,
      pdf: latest ? { url: pdfUrl(latest), size: latest.pdfSize ?? 0, compileId: latest.id } : null,
      compiling: compilingLatexPages.has(page.id),
    };
  });

  app.get<{ Params: { token: string; pageId: string } }>("/:token/latex/:pageId/file", async (req, reply) => {
    const { page } = resolveLatex(req, reply);
    const row = latexFile(db, page.id, parseBody(latexPathQuery, req.query).path);
    const liveContent = row.kind === "text" ? readLatexCollabText(app.collab, page.id, row.path) : undefined;
    return { file: { ...toLatexFile(row), content: liveContent ?? row.content } };
  });

  app.get<{ Params: { token: string; pageId: string } }>("/:token/latex/:pageId/raw", async (req, reply) => {
    const { page } = resolveLatex(req, reply);
    const row = latexFile(db, page.id, parseBody(latexPathQuery, req.query).path);
    const filename = row.path.split("/").pop()!;
    if (row.kind === "folder") throw new HttpError(400, "is_folder", t("latex.error.badPath", { path: row.path }));
    if (row.kind === "text") {
      return reply.header("content-type", "text/plain; charset=utf-8").header("content-disposition", attachmentHeader(filename)).send(row.content);
    }
    return sendAttachment(reply, app.config.dataDir, { id: row.fileId!, filename, mimeType: row.mimeType! }, false, req.headers.range);
  });

  app.get<{ Params: { token: string; pageId: string } }>("/:token/latex/:pageId/export", async (req, reply) => {
    const { page } = resolveLatex(req, reply);
    const zip = new yazl.ZipFile();
    for (const f of latexSources(db, app.config.dataDir, page.id, (p) => readLatexCollabText(app.collab, page.id, p))) {
      if (f.kind === "folder") zip.addEmptyDirectory(f.path);
      else zip.addBuffer(Buffer.from((await f.data()) ?? ""), f.path);
    }
    zip.end();
    return reply
      .header("content-type", "application/zip")
      .header("content-disposition", attachmentHeader(`${safeName(page.title)}.zip`))
      .send(zip.outputStream);
  });

  app.get<{ Params: { token: string; pageId: string }; Querystring: { download?: string } }>("/:token/latex/:pageId/pdf", async (req, reply) => {
    const { page } = resolveLatex(req, reply);
    return sendAttachment(reply, app.config.dataDir, latestLatexPdfFile(db, page), req.query.download !== undefined, req.headers.range);
  });

  app.get<{ Params: { token: string; pageId: string; compileId: string } }>("/:token/latex/:pageId/compiles/:compileId", async (req, reply) => {
    const { link, page } = resolveLatex(req, reply);
    const row = db
      .select()
      .from(latexCompiles)
      .where(and(eq(latexCompiles.pageId, page.id), eq(latexCompiles.id, req.params.compileId)))
      .get();
    if (!row) throw notFound();
    return { compile: toLatexCompile(row, publicLatexPdfUrl(link.token)), log: row.log };
  });

  app.get<{ Params: { token: string; pageId: string } }>("/:token/latex/:pageId/synctex/forward", async (req, reply) => {
    const { page } = resolveLatex(req, reply);
    const { file, line } = parseBody(latexForwardQuery, req.query);
    return { places: synctexForward(await readLatexSynctex(db, app.config.dataDir, page.id), file, line) };
  });

  app.get<{ Params: { token: string; pageId: string } }>("/:token/latex/:pageId/synctex/reverse", async (req, reply) => {
    const { page } = resolveLatex(req, reply);
    const q = parseBody(latexReverseQuery, req.query);
    return { source: synctexReverse(await readLatexSynctex(db, app.config.dataDir, page.id), q.page, q.x, q.y) };
  });

  app.post<{ Params: { token: string; pageId: string } }>(
    "/:token/latex/:pageId/compile",
    { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } },
    async (req, reply) => {
      const { link, page } = resolveLatex(req, reply);
      const input = parseBody(compileLatexInput, req.body ?? {});
      const project = latexProject(db, page.id);
      const mainFile = input.mainFile ?? project.mainFile;
      const row = latexFile(db, page.id, mainFile);
      const fileLabel = mainFile.split("/").pop() ?? mainFile;
      if (row.kind !== "text" || !isLatexTexPath(mainFile)) {
        throw new HttpError(400, "not_tex", t("latex.compileNotTex", { file: fileLabel }));
      }
      const content = readLatexCollabText(app.collab, page.id, mainFile) ?? row.content;
      if (!hasLatexDocumentClass(content)) {
        throw new HttpError(400, "missing_documentclass", t("latex.compileMissingDocClass", { file: fileLabel }));
      }
      // Read-only compile: always use the project's configured compiler and never mutate project settings.
      const compiler = project.compiler;
      if (compilingLatexPages.has(page.id)) throw new HttpError(409, "compiling", t("latex.error.compiling"));
      compilingLatexPages.add(page.id);
      try {
        const run = await compileLatex(app.config, {
          pageId: page.id,
          compiler,
          mainFile,
          files: latexSources(db, app.config.dataDir, page.id, (p) => readLatexCollabText(app.collab, page.id, p)),
        });
        // Re-verify public link & page remain valid after compilation finishes.
        resolveLatex(req, reply);
        const { log: _log, ...saved } = await saveLatexCompile(db, app.config.dataDir, page.id, null, mainFile, compiler, run);
        return { compile: toLatexCompile(saved, publicLatexPdfUrl(link.token)) };
      } finally {
        compilingLatexPages.delete(page.id);
      }
    },
  );
};
