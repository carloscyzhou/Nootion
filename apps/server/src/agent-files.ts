import fs from "node:fs";
import { randomUUID } from "node:crypto";
import type { MultipartFile } from "@fastify/multipart";
import type { FastifyInstance } from "fastify";
import { and, eq, inArray, isNull, lte } from "drizzle-orm";
import { t, type AgentFile } from "@nootion/shared";
import type { AgentCaller } from "./agents.js";
import { usedAttachmentIds, UNUSED_GRACE } from "./attachment-uses.js";
import { uploadedMimeType, type AttachmentRow } from "./attachments.js";
import { newToken } from "./auth/tokens.js";
import type { Db } from "./db/index.js";
import { agentFiles, agents, apiTokens, attachments, pages, users, latexCompiles } from "./db/schema.js";
import { fileStore, isFileBusy, keepFiles, streamToTemp } from "./files.js";
import { HttpError } from "./http.js";
import { getPageRole, getWorkspaceRole } from "./permissions.js";

import { isThumbnailMime } from "./thumbnails.js";

type FileRow = typeof agentFiles.$inferSelect;

export const toAgentFile = (f: Pick<FileRow, "id" | "filename" | "mimeType" | "size">): AgentFile => ({
  id: f.id,
  name: f.filename,
  mimeType: f.mimeType,
  size: f.size,
  url: `/api/attachments/${f.id}`,
  ...(isThumbnailMime(f.mimeType) ? { thumbnailUrl: `/api/attachments/${f.id}/thumbnail` } : {}),
});

/** The files of these ids, in their order; those deleted meanwhile are left out. */
export function agentFilesOf(db: Db, ids: string[]): AgentFile[] {
  if (!ids.length) return [];
  const rows = db.select().from(agentFiles).where(inArray(agentFiles.id, ids)).all();
  return ids.flatMap((id) => rows.filter((r) => r.id === id).map(toAgentFile));
}

/** How long a link to send or to fetch a file works. */
const LINK_MS = 15 * 60_000;
const MAX_LINKS = 5000;

type Link = { expiresAt: number } & (
  | { kind: "up"; spaceId: string; userId: string; agentId: string | null; tokenId: string | null }
  | { kind: "down"; userId: string; file: Pick<AttachmentRow, "id" | "filename" | "mimeType"> }
);

/**
 * What people and agents send each other: files of a space that messages and tasks name. A command line sends and
 * fetches them through links of a few minutes, so that a big file doesn't go through the words of a conversation, and
 * its token doesn't go into a command.
 */
export function createAgentFiles(app: FastifyInstance) {
  const db = app.db;
  const store = () => fileStore(app.config.dataDir);
  const links = new Map<string, Link>();

  function makeLink(link: Link): { url: string; expiresAt: string } {
    const now = Date.now();
    for (const [key, l] of links) if (l.expiresAt <= now || links.size >= MAX_LINKS) links.delete(key);
    const token = newToken();
    links.set(token, link);
    return { url: `${app.config.appUrl}/api/agents/files/${token}`, expiresAt: new Date(link.expiresAt).toISOString() };
  }

  function openLink<K extends Link["kind"]>(token: string, kind: K): Extract<Link, { kind: K }> {
    const link = links.get(token);
    if (!link || link.kind !== kind || link.expiresAt <= Date.now())
      throw new HttpError(404, "link_expired", "This link is unknown, or no longer works: ask for another one.");
    return link as Extract<Link, { kind: K }>;
  }

  function requireSender(caller: AgentCaller, spaceId: string) {
    if (!getWorkspaceRole(db, caller.userId, spaceId)) throw new HttpError(403, "forbidden", "Space membership required.");
  }

  async function receive(spaceId: string, ownerUserId: string, file: MultipartFile | undefined): Promise<AgentFile> {
    if (!file) throw new HttpError(400, "no_file", t("error.noFile"));
    const tooLarge = () => new HttpError(413, "too_large", t("error.fileTooLarge", { max: app.config.maxUploadMb }));
    const filename = (file.filename || "file").replace(/[\\/\r\n]/g, "_").slice(0, 255);
    const mimeType = uploadedMimeType(file.mimetype, filename);
    const tmp = await streamToTemp(store(), file.file, Infinity, tooLarge);
    if (file.file.truncated) {
      await fs.promises.rm(tmp.file, { force: true });
      throw tooLarge();
    }
    const id = randomUUID();
    const release = keepFiles([id]);
    try {
      const size = await store().putFile(id, tmp.file, mimeType);
      return toAgentFile(db.insert(agentFiles).values({ id, spaceId, ownerUserId, filename, mimeType, size }).returning().get());
    } finally {
      release();
    }
  }

  return {
    /** Keeps a file for messages and tasks of the space to come. */
    async add(caller: AgentCaller, spaceId: string, file: MultipartFile | undefined): Promise<AgentFile> {
      requireSender(caller, spaceId);
      if (caller.type === "agent") app.agentCollab.requireActive(caller.agentId);
      return receive(spaceId, caller.userId, file);
    },

    /**
     * The files named with a message or a task, as the caller may give them: those sent before, or got from someone. One
     * of a page of the space is copied, for whoever it is given to may not see that page.
     */
    async take(caller: AgentCaller, spaceId: string, ids: string[] | undefined): Promise<string[] | undefined> {
      if (!ids) return undefined;
      const taken: string[] = [];
      for (const id of new Set(ids)) {
        const own = db.select().from(agentFiles).where(eq(agentFiles.id, id)).get();
        if (own && own.spaceId === spaceId && app.agentCollab.mayReadFile(caller, own)) {
          taken.push(own.id);
          continue;
        }
        const onPage = db
          .select({ file: attachments, spaceId: pages.workspaceId })
          .from(attachments)
          .innerJoin(pages, eq(pages.id, attachments.pageId))
          .where(eq(attachments.id, id))
          .get();
        const copy = randomUUID();
        const release = keepFiles([copy]);
        try {
          if (!onPage || onPage.spaceId !== spaceId || !getPageRole(db, caller.userId, onPage.file.pageId) || !(await store().copy(id, copy)))
            throw new HttpError(404, "file_not_found", `No file "${id}" to send in this space: send it first (file_upload), or name one you were given.`);
          const { filename, mimeType, size } = onPage.file;
          db.insert(agentFiles).values({ id: copy, spaceId, ownerUserId: caller.userId, filename, mimeType, size }).run();
        } finally {
          release();
        }
        taken.push(copy);
      }
      return taken;
    },

    uploadLink(caller: AgentCaller, spaceId: string) {
      requireSender(caller, spaceId);
      if (caller.type === "agent") app.agentCollab.requireActive(caller.agentId);
      const tokenId = caller.type === "human" ? (caller.tokenId ?? null) : null;
      return makeLink({
        kind: "up",
        expiresAt: Date.now() + LINK_MS,
        spaceId,
        userId: caller.userId,
        agentId: caller.type === "agent" ? caller.agentId : null,
        tokenId,
      });
    },

    /** A file sent to such a link: as long as whoever asked for it may still write there. */
    async upload(token: string, file: () => Promise<MultipartFile | undefined>): Promise<AgentFile> {
      const link = openLink(token, "up");
      const user = db.select().from(users).where(eq(users.id, link.userId)).get();
      const role = user && !user.disabled ? getWorkspaceRole(db, link.userId, link.spaceId) : null;
      const still =
        role &&
        (!link.agentId ||
          db
            .select({ id: agents.id })
            .from(agents)
            .where(and(eq(agents.id, link.agentId), isNull(agents.revokedAt)))
            .get()) &&
        (!link.tokenId || db.select({ id: apiTokens.id }).from(apiTokens).where(eq(apiTokens.id, link.tokenId)).get());
      if (!still) {
        links.delete(token);
        throw new HttpError(403, "forbidden", "Whoever asked for this link may no longer send files there.");
      }
      return receive(link.spaceId, link.userId, await file());
    },

    /** For a file whose reader was checked. */
    downloadLink: (userId: string, file: Pick<AttachmentRow, "id" | "filename" | "mimeType">) => makeLink({ kind: "down", userId, expiresAt: Date.now() + LINK_MS, file }),
    download(token: string) {
      const { userId, file } = openLink(token, "down");
      const page =
        db.select({ id: attachments.pageId }).from(attachments).where(eq(attachments.id, file.id)).get() ??
        // The PDF of a LaTeX project.
        db.select({ id: latexCompiles.pageId }).from(latexCompiles).where(eq(latexCompiles.pdfFileId, file.id)).get();
      const shared = db.select({ space: agentFiles.spaceId }).from(agentFiles).where(eq(agentFiles.id, file.id)).get();
      if (page ? !getPageRole(db, userId, page.id) : !shared || !getWorkspaceRole(db, userId, shared.space)) {
        links.delete(token);
        throw new HttpError(404, "link_expired", "File no longer available.");
      }
      return file;
    },
  };
}

export type AgentFiles = ReturnType<typeof createAgentFiles>;

/** Deletes the files that no message and no task names, a week after they were sent. */
export async function sweepAgentFiles(db: Db, dataDir: string, now = new Date()): Promise<number> {
  const old = db
    .select({ id: agentFiles.id })
    .from(agentFiles)
    .where(lte(agentFiles.createdAt, new Date(now.getTime() - UNUSED_GRACE)))
    .all()
    .map((r) => r.id);
  const used = usedAttachmentIds(db, null, old);
  const unused = old.filter((id) => !used.has(id) && !isFileBusy(id));
  for (let i = 0; i < unused.length; i += 500)
    db.delete(agentFiles)
      .where(inArray(agentFiles.id, unused.slice(i, i + 500)))
      .run();
  for (const id of unused) await fileStore(dataDir).remove(id);
  return unused.length;
}
