import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import yauzl from "yauzl";
import yazl from "yazl";
import {
  CHAT_EXPORT_FORMAT,
  CHAT_EXPORT_VERSION,
  chatExportIntegritySchema,
  chatExportManifestSchema,
  extractReferencedChats,
  isKnownKind,
  parseChatMentionRef,
  redactSecrets,
  tIn,
  unanswered,
  type AgentChatInfo,
  type AgentMessageKind,
  type AgentToolUse,
  type ChatBackupFileKind,
  type ChatBackupMissingFile,
  type ChatBackupMissingReason,
  type ChatExportFileEntry,
  type ChatExportIntegrity,
  type ChatExportManifest,
  type ChatImportRestoredFile,
  type ChatImportResult,
  type Locale,
} from "@nootion/shared";
import type { AgentCaller } from "./agents.js";
import { listWorkspaceChanges, resolveLocalWorkspace, resolveWorkspaceFilePath } from "./agent-workspace.js";
import { uploadedMimeType } from "./attachments.js";
import {
  agentChats,
  agentFiles,
  agentMessages,
  agentProjects,
  agentTaskChats,
  agentTasks,
  agents,
  attachments,
  pages,
  users,
  workspaces,
} from "./db/schema.js";
import { safeName } from "./export.js";
import { fileStore, keepFiles } from "./files.js";
import { HttpError } from "./http.js";
import { safeEntryPath } from "./import-files.js";
import { getPageRole } from "./permissions.js";

export const CHAT_EXPORT_MAX_ZIP_BYTES = 100 * 1024 * 1024;
export const CHAT_EXPORT_MAX_TOTAL_UNCOMPRESSED_BYTES = 150 * 1024 * 1024;
export const CHAT_EXPORT_MAX_FILE_BYTES = 50 * 1024 * 1024;
export const CHAT_EXPORT_MAX_MANIFEST_BYTES = 20 * 1024 * 1024;
export const CHAT_EXPORT_MAX_ENTRIES = 500;
export const CHAT_EXPORT_MAX_WORKSPACE_FILE_BYTES = 1024 * 1024;
export const CHAT_EXPORT_MAX_WORKSPACE_TOTAL_BYTES = 10 * 1024 * 1024;

const CHAT_THREAD_PREFIX = "chat:";
const ATTACHMENT_URL_RE = /\/api\/attachments\/([A-Za-z0-9-]{1,64})/g;
const MARKDOWN_CHAT_LINK_RE = /(?<!!)\[([^[\]\r\n]+)\]\(((?:https?:\/\/[^()\s/]+)?\/agents\?[^()\s]+)\)/g;
const MARKDOWN_PAGE_LINK_RE = /(?<!!)\[([^[\]\r\n]+)\]\(((?:https?:\/\/[^()\s/]+)?\/page\/([A-Za-z0-9-]+)[^()\s]*)\)/g;

const sha256Hex = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");

function sanitizeFilename(raw: string, fallback = "file"): string {
  const cleaned = raw.replace(/[\\/\r\n\0]/g, "_").trim().slice(0, 255);
  return cleaned || fallback;
}

function sanitizeToolUses(tools: readonly AgentToolUse[] | null | undefined, clean: (s: string) => string): AgentToolUse[] | null {
  if (!tools?.length) return null;
  return tools.slice(-60).map((item) => ({
    ...item,
    name: clean(item.name).slice(0, 120),
    what: clean(item.what).slice(0, 300),
    ...(item.statusReason !== undefined ? { statusReason: item.statusReason ? clean(item.statusReason).slice(0, 200) : item.statusReason } : {}),
    ...(item.input !== undefined ? { input: item.input ? clean(item.input) : item.input } : {}),
    ...(item.output !== undefined ? { output: item.output ? clean(item.output) : item.output } : {}),
    ...(item.steps ? { steps: item.steps.map((s) => ({ ...s, title: clean(s.title).slice(0, 200) })) } : {}),
  }));
}

function buildMissingFilesText(missing: readonly ChatBackupMissingFile[]): string {
  const lines = [
    "Missing / Unavailable Files During Export",
    "=========================================",
    "",
  ];
  for (const m of missing) {
    const label = m.path ?? m.filename ?? m.id ?? "unknown";
    const detail = m.detail ? ` (${m.detail})` : "";
    lines.push(`- [${m.kind}] ${label} — reason: ${m.reason}${detail}`);
  }
  return `${lines.join("\n")}\n`;
}

function isAllowedArchiveEntry(entryPath: string): boolean {
  if (entryPath === "manifest.json" || entryPath === "integrity.json" || entryPath === "MISSING-FILES.txt") return true;
  if (entryPath.startsWith("files/") && entryPath.length > "files/".length) return true;
  if (entryPath.startsWith("workspace/") && entryPath.length > "workspace/".length) return true;
  return false;
}

const decodeZipName = (raw: Buffer, utf8: boolean) => {
  if (utf8) return raw.toString("utf8");
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(raw);
  } catch {
    return raw.toString("latin1");
  }
};

function isZipSymlink(entry: yauzl.Entry): boolean {
  const unixMode = (entry.externalFileAttributes >>> 16) & 0o170000;
  return unixMode === 0o120000;
}

interface UnpackedEntry {
  path: string;
  disk: string;
  size: number;
}

async function unpackChatZip(
  zipFile: string,
  workDir: string,
  limits: { maxEntries: number; maxFileBytes: number; maxTotalBytes: number },
): Promise<Map<string, UnpackedEntry>> {
  let zip: yauzl.ZipFile;
  try {
    zip = await new Promise<yauzl.ZipFile>((resolve, reject) =>
      yauzl.open(zipFile, { lazyEntries: true, decodeStrings: false, autoClose: true, strictFileNames: false, validateEntrySizes: true }, (err, z) =>
        err || !z ? reject(err ?? new Error("Invalid zip archive")) : resolve(z),
      ),
    );
  } catch {
    throw new HttpError(400, "invalid_archive", "The uploaded file is not a valid ZIP archive.");
  }

  const entries = new Map<string, UnpackedEntry>();
  let count = 0;
  let totalBytes = 0;

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      try {
        zip.close();
      } catch {
        // Ignore close errors.
      }
      reject(err);
    };

    zip.on("error", () => fail(new HttpError(400, "invalid_archive", "The ZIP archive is corrupted or unreadable.")));
    zip.on("end", () => {
      if (!settled) {
        settled = true;
        resolve();
      }
    });

    zip.on("entry", (entry: yauzl.Entry) => {
      if (settled) return;
      const rawName = decodeZipName(entry.fileName as unknown as Buffer, (entry.generalPurposeBitFlag & 0x800) !== 0);
      if (rawName.endsWith("/")) {
        if (rawName.includes("..") || rawName.startsWith("/") || /^[a-zA-Z]:/.test(rawName) || rawName.includes("\0")) {
          return fail(new HttpError(400, "invalid_archive_path", `Unsafe path in archive: "${rawName.slice(0, 120)}".`));
        }
        zip.readEntry();
        return;
      }
      if (isZipSymlink(entry)) {
        return fail(new HttpError(400, "invalid_archive_path", `Symbolic links are not allowed in chat backups: "${rawName.slice(0, 120)}".`));
      }
      const normalized = safeEntryPath(rawName);
      if (!normalized || !isAllowedArchiveEntry(normalized)) {
        return fail(new HttpError(400, "invalid_archive_path", `Disallowed path in archive: "${rawName.slice(0, 120)}".`));
      }
      if (entries.has(normalized)) {
        return fail(new HttpError(400, "invalid_archive", `Duplicate entry in archive: "${normalized}".`));
      }
      if (++count > limits.maxEntries) {
        return fail(new HttpError(413, "too_large", `Archive contains too many entries (max ${limits.maxEntries}).`));
      }
      const perFileLimit = normalized === "manifest.json" ? Math.min(limits.maxFileBytes, CHAT_EXPORT_MAX_MANIFEST_BYTES) : limits.maxFileBytes;
      if (entry.uncompressedSize > perFileLimit) {
        return fail(new HttpError(413, "too_large", `Archive entry "${normalized}" exceeds the maximum allowed size.`));
      }
      zip.openReadStream(entry, (err, stream) => {
        if (err || !stream) {
          return fail(new HttpError(400, "invalid_archive", `Could not read entry "${normalized}" from archive.`));
        }
        const disk = path.join(workDir, `e-${count}`);
        const sink = fs.createWriteStream(disk);
        let size = 0;
        let streamErr: Error | null = null;
        stream.on("data", (chunk: Buffer) => {
          size += chunk.length;
          totalBytes += chunk.length;
          if (size > perFileLimit) {
            streamErr = new HttpError(413, "too_large", `Archive entry "${normalized}" exceeds the maximum allowed size.`);
            stream.destroy();
          } else if (totalBytes > limits.maxTotalBytes) {
            streamErr = new HttpError(413, "too_large", "Uncompressed archive exceeds the maximum allowed size.");
            stream.destroy();
          }
        });
        stream.on("error", (e) => {
          streamErr ??= e instanceof HttpError ? e : new HttpError(400, "invalid_archive", `Could not decompress entry "${normalized}".`);
          sink.destroy();
        });
        sink.on("error", () => {
          streamErr ??= new HttpError(500, "io_error", "Failed to write temporary import file.");
          stream.destroy();
        });
        stream.pipe(sink);
        sink.on("close", () => {
          if (streamErr) return fail(streamErr);
          entries.set(normalized, { path: normalized, disk, size });
          zip.readEntry();
        });
      });
    });

    zip.readEntry();
  });

  return entries;
}

export interface ChatExportBundle {
  zip: yazl.ZipFile;
  filename: string;
  manifest: ChatExportManifest;
}

/**
 * Exports a readable conversation (own project/non-project chat, or shared peer project chat) together with its
 * message history, summary, references, server-backed attachments/task files, and server-accessible workspace
 * snapshots into a versioned, SHA-256 verifiable ZIP archive. Every missing or unavailable file is explicitly listed.
 */
export async function exportChatArchive(
  app: FastifyInstance,
  caller: AgentCaller,
  spaceId: string,
  chatId: string,
  now = new Date(),
): Promise<ChatExportBundle> {
  const { db } = app;
  const chat = db.select().from(agentChats).where(and(eq(agentChats.id, chatId), eq(agentChats.spaceId, spaceId))).get();
  if (!chat) throw new HttpError(404, "not_found", "There is no such conversation.");

  const isPeer = chat.ownerUserId !== caller.userId;
  if (isPeer) {
    if (!chat.projectId) throw new HttpError(404, "not_found", "There is no such conversation.");
    const proj = db.select({ id: agentProjects.id }).from(agentProjects).where(and(eq(agentProjects.id, chat.projectId), eq(agentProjects.spaceId, spaceId))).get();
    if (!proj) throw new HttpError(404, "not_found", "There is no such conversation.");
  }

  const space = db.select({ id: workspaces.id, name: workspaces.name }).from(workspaces).where(eq(workspaces.id, spaceId)).get();
  const project = chat.projectId
    ? db.select().from(agentProjects).where(and(eq(agentProjects.id, chat.projectId), eq(agentProjects.spaceId, spaceId))).get()
    : undefined;

  // Name & secret sanitization matching sharedNames / redactSecrets rules.
  const hiddenPeerAgents = new Map<string, string>();
  const agentNames = new Map(
    db
      .select({ id: agents.id, name: agents.name, kind: agents.kind, owner: agents.ownerUserId })
      .from(agents)
      .where(eq(agents.spaceId, spaceId))
      .all()
      .map((a) => {
        const foreign = a.owner !== caller.userId;
        const label = foreign ? (isKnownKind(a.kind) ? a.kind : "other") : a.name;
        if (isPeer && foreign && a.name && label !== a.name) hiddenPeerAgents.set(a.name, label);
        return [a.id, label] as const;
      }),
  );
  const userNames = new Map(
    db
      .select({ id: users.id, name: users.name })
      .from(users)
      .all()
      .map((u) => [u.id, u.name]),
  );
  const cleanText = (raw: string): string => {
    let text = redactSecrets(raw);
    if (isPeer) {
      for (const [real, label] of hiddenPeerAgents) {
        if (!text.includes(real)) continue;
        const escaped = real.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        text = text.replace(new RegExp(`(?<![\\w-])${escaped}(?![\\w-])`, "g"), label);
      }
    }
    return text;
  };

  const threadId = `${CHAT_THREAD_PREFIX}${chat.id}`;
  const msgRows = db
    .select()
    .from(agentMessages)
    .where(and(eq(agentMessages.spaceId, spaceId), eq(agentMessages.threadId, threadId)))
    .orderBy(asc(agentMessages.seq))
    .all();

  // Linked tasks for this conversation.
  const taskLinks = db
    .select({ taskId: agentTaskChats.taskId, messageId: agentTaskChats.messageId, activity: agentTasks.activity })
    .from(agentTaskChats)
    .innerJoin(agentTasks, eq(agentTasks.id, agentTaskChats.taskId))
    .where(
      and(
        eq(agentTaskChats.chatId, chat.id),
        eq(agentTasks.spaceId, spaceId),
        isPeer && chat.projectId ? eq(agentTasks.projectId, chat.projectId) : undefined,
      ),
    )
    .all();

  const linkedTasks: ChatExportManifest["references"]["linkedTasks"] = [];
  const taskFileIds = new Map<string, string>(); // fileId -> taskId
  const candidateWorkspacePaths = new Set<string>();
  const fallbackCommits: { id: string; title: string }[] = [];
  const seenCommit = new Set<string>();

  for (const link of taskLinks) {
    try {
      const task = app.agentCollab.getTask(spaceId, link.taskId, caller);
      const commits = [...(task.activity?.commits ?? []), ...(task.handoff?.commits ?? [])].filter((c) => {
        if (seenCommit.has(c.id)) return false;
        seenCommit.add(c.id);
        return true;
      });
      for (const c of commits) fallbackCommits.push(c);
      for (const p of [...(link.activity?.files ?? []), ...(task.activity?.files ?? []), ...(task.handoff?.files ?? [])]) {
        if (p?.trim()) candidateWorkspacePaths.add(p.trim());
      }
      const fIds = task.files.map((f) => f.id);
      const rIds = task.resultFiles.map((f) => f.id);
      for (const fid of [...fIds, ...rIds]) {
        if (!taskFileIds.has(fid)) taskFileIds.set(fid, task.id);
      }
      linkedTasks.push({
        taskId: task.id,
        messageId: link.messageId,
        title: cleanText(task.title).slice(0, 300),
        status: task.status,
        branch: task.branch ?? null,
        commits: commits.slice(0, 30).map((c) => ({ id: c.id, title: cleanText(c.title).slice(0, 200) })),
        fileIds: fIds.slice(0, 50),
        resultFileIds: rIds.slice(0, 50),
      });
    } catch {
      // Skip tasks the caller may not read.
    }
  }

  // Referenced chats & pages found in message bodies.
  const refChatMap = new Map<string, ChatExportManifest["references"]["referencedChats"][number]>();
  const refPageIds = new Set<string>();
  const messageAttachmentIds = new Map<string, Set<string>>(); // fileId -> messageIds
  const inlineAttachmentIds = new Set<string>();

  const collectInlineAttachments = (text: string | null | undefined, msgId?: string) => {
    if (!text) return;
    for (const match of text.matchAll(ATTACHMENT_URL_RE)) {
      const id = match[1]!;
      inlineAttachmentIds.add(id);
      if (msgId) {
        let set = messageAttachmentIds.get(id);
        if (!set) messageAttachmentIds.set(id, (set = new Set()));
        set.add(msgId);
      }
    }
  };

  collectInlineAttachments(chat.summary);

  const exportMessages: ChatExportManifest["messages"] = msgRows.map((m) => {
    const cleanBody = cleanText(m.body);
    for (const fid of m.fileIds) {
      let set = messageAttachmentIds.get(fid);
      if (!set) messageAttachmentIds.set(fid, (set = new Set()));
      set.add(m.id);
    }
    collectInlineAttachments(m.body, m.id);
    collectInlineAttachments(m.attachmentUrl, m.id);

    for (const ref of extractReferencedChats(m.body)) {
      if (ref.chatId === chat.id || refChatMap.has(ref.chatId)) continue;
      const target = db.select().from(agentChats).where(and(eq(agentChats.id, ref.chatId), eq(agentChats.spaceId, spaceId))).get();
      const readableRef = target && (target.ownerUserId === caller.userId || (!!target.projectId && target.projectId === chat.projectId));
      if (readableRef) {
        refChatMap.set(ref.chatId, {
          chatId: ref.chatId,
          title: cleanText(target.title).slice(0, 200),
          mode: ref.mode,
          ...(ref.turns ? { turns: ref.turns } : {}),
          ...(ref.messageIds ? { messageIds: ref.messageIds } : {}),
        });
      }
    }
    if (m.pageId && getPageRole(db, caller.userId, m.pageId)) refPageIds.add(m.pageId);
    for (const match of m.body.matchAll(MARKDOWN_PAGE_LINK_RE)) {
      const pid = match[3]!;
      if (getPageRole(db, caller.userId, pid)) refPageIds.add(pid);
    }

    const senderName =
      m.fromType === "system"
        ? "System"
        : m.fromType === "agent"
          ? m.fromAgentId
            ? (agentNames.get(m.fromAgentId) ?? "Agent")
            : "Agent"
          : m.fromUserId
            ? (userNames.get(m.fromUserId) ?? "Human")
            : "Human";

    return {
      id: m.id,
      seq: m.seq,
      fromType: m.fromType,
      senderName,
      recipientName: m.toAgentId ? (agentNames.get(m.toAgentId) ?? null) : null,
      kind: m.kind,
      body: cleanBody,
      fileIds: m.fileIds,
      attachmentUrl: m.attachmentUrl ? cleanText(m.attachmentUrl) : null,
      replyToId: m.replyToId ?? null,
      mentions: [],
      round: m.round,
      pageId: m.pageId && getPageRole(db, caller.userId, m.pageId) ? m.pageId : null,
      createdAt: m.createdAt.toISOString(),
      ...(m.interrupt ? { interrupt: true } : {}),
      ...(isPeer ? {} : m.activity?.length ? { activity: sanitizeToolUses(m.activity, cleanText) } : {}),
    };
  });

  const referencedPages: ChatExportManifest["references"]["referencedPages"] = refPageIds.size
    ? db
        .select({ id: pages.id, title: pages.title })
        .from(pages)
        .where(and(eq(pages.workspaceId, spaceId), inArray(pages.id, [...refPageIds]), isNull(pages.deletedAt)))
        .all()
        .map((p) => ({ pageId: p.id, title: cleanText(p.title).slice(0, 300) }))
    : [];

  // Bundle all readable server-backed attachments and linked task files.
  const store = fileStore(app.config.dataDir);
  const maxFileBytes = Math.min(app.config.maxUploadMb * 1024 * 1024, CHAT_EXPORT_MAX_FILE_BYTES);
  const exportedFiles: ChatExportFileEntry[] = [];
  const missingFiles: ChatBackupMissingFile[] = [];
  const zipBuffers: { archivePath: string; data: Buffer }[] = [];
  const usedArchivePaths = new Set<string>(["manifest.json", "integrity.json", "MISSING-FILES.txt"]);
  const handledFileIds = new Set<string>();

  const uniqueArchivePath = (dir: string, preferred: string): string => {
    const base = safeEntryPath(`${dir}/${preferred}`) ?? `${dir}/file`;
    if (!usedArchivePaths.has(base)) {
      usedArchivePaths.add(base);
      return base;
    }
    const ext = path.posix.extname(base);
    const stem = ext ? base.slice(0, -ext.length) : base;
    for (let i = 2; ; i++) {
      const candidate = `${stem}-${i}${ext}`;
      if (!usedArchivePaths.has(candidate)) {
        usedArchivePaths.add(candidate);
        return candidate;
      }
    }
  };

  const addStoredFile = async (id: string, kind: "attachment" | "task_file", taskId?: string) => {
    if (handledFileIds.has(id)) return;
    handledFileIds.add(id);

    const agentRow = db.select().from(agentFiles).where(eq(agentFiles.id, id)).get();
    let meta: { filename: string; mimeType: string; size: number } | null = null;
    if (agentRow) {
      if (agentRow.spaceId !== spaceId || !app.agentCollab.mayReadFile(caller, agentRow)) {
        missingFiles.push({ id, filename: agentRow.filename, kind, reason: "forbidden" });
        return;
      }
      meta = agentRow;
    } else if (kind === "attachment") {
      const pageAtt = db
        .select({ file: attachments, spaceId: pages.workspaceId })
        .from(attachments)
        .innerJoin(pages, eq(pages.id, attachments.pageId))
        .where(eq(attachments.id, id))
        .get();
      if (pageAtt) {
        if (pageAtt.spaceId !== spaceId || !getPageRole(db, caller.userId, pageAtt.file.pageId)) {
          missingFiles.push({ id, filename: pageAtt.file.filename, kind, reason: "forbidden" });
          return;
        }
        meta = pageAtt.file;
      }
    }

    if (!meta) {
      missingFiles.push({ id, kind, reason: "not_found" });
      return;
    }
    if (meta.size > maxFileBytes) {
      missingFiles.push({ id, filename: meta.filename, kind, reason: "too_large" });
      return;
    }
    const bytes = await store.read(id);
    if (!bytes) {
      missingFiles.push({ id, filename: meta.filename, kind, reason: "blob_missing" });
      return;
    }
    if (bytes.length > maxFileBytes) {
      missingFiles.push({ id, filename: meta.filename, kind, reason: "too_large" });
      return;
    }
    const safeFile = sanitizeFilename(meta.filename);
    const archivePath = uniqueArchivePath("files", `${id.slice(0, 12)}-${safeName(safeFile, "file")}${path.extname(safeFile) && !safeName(safeFile, "file").endsWith(path.extname(safeFile)) ? path.extname(safeFile) : ""}`);
    const digest = sha256Hex(bytes);
    zipBuffers.push({ archivePath, data: bytes });
    const msgIds = [...(messageAttachmentIds.get(id) ?? [])];
    exportedFiles.push({
      id,
      kind,
      filename: safeFile,
      mimeType: meta.mimeType || uploadedMimeType(undefined, safeFile),
      size: bytes.length,
      sha256: digest,
      archivePath,
      ...(taskId ? { taskId } : {}),
      ...(msgIds.length ? { messageIds: msgIds } : {}),
    });
  };

  for (const id of messageAttachmentIds.keys()) await addStoredFile(id, "attachment");
  for (const id of inlineAttachmentIds) await addStoredFile(id, "attachment");
  for (const [id, taskId] of taskFileIds) await addStoredFile(id, "task_file", taskId);

  // Audit & snapshot server-accessible workspace / working files (never expose owner's local checkout to peer readers).
  const rootDir = !isPeer
    ? await resolveLocalWorkspace(app, {
        viewerId: caller.userId,
        chat: true,
        spaceId,
        projectId: chat.projectId,
        repository: project?.repository ?? null,
      })
    : null;

  if (rootDir) {
    try {
      const changes = await listWorkspaceChanges(rootDir, { fallbackCommits: fallbackCommits.slice(0, 10), linkedOnly: true });
      for (const f of changes.files) {
        if (f.path?.trim()) candidateWorkspacePaths.add(f.path.trim());
      }
    } catch {
      // Ignore git errors and keep explicit task file paths.
    }
  }

  let workspaceTotalBytes = 0;
  for (const rawPath of candidateWorkspacePaths) {
    if (isPeer) {
      missingFiles.push({ path: rawPath, kind: "workspace", reason: "forbidden" });
      continue;
    }
    if (!rootDir) {
      missingFiles.push({ path: rawPath, kind: "workspace", reason: "workspace_unavailable" });
      continue;
    }
    let resolved: { relPath: string; fullPath: string };
    try {
      resolved = resolveWorkspaceFilePath(rootDir, rawPath);
    } catch {
      missingFiles.push({ path: rawPath, kind: "workspace", reason: "restricted_path" });
      continue;
    }
    if (!fs.existsSync(resolved.fullPath)) {
      missingFiles.push({ path: resolved.relPath, kind: "workspace", reason: "not_found" });
      continue;
    }
    let stat: fs.Stats;
    try {
      stat = fs.statSync(resolved.fullPath);
    } catch {
      missingFiles.push({ path: resolved.relPath, kind: "workspace", reason: "unreadable" });
      continue;
    }
    if (!stat.isFile()) {
      missingFiles.push({ path: resolved.relPath, kind: "workspace", reason: "not_found" });
      continue;
    }
    if (stat.size > CHAT_EXPORT_MAX_WORKSPACE_FILE_BYTES || workspaceTotalBytes + stat.size > CHAT_EXPORT_MAX_WORKSPACE_TOTAL_BYTES) {
      missingFiles.push({ path: resolved.relPath, kind: "workspace", reason: "too_large" });
      continue;
    }
    let bytes: Buffer;
    try {
      bytes = await fs.promises.readFile(resolved.fullPath);
    } catch {
      missingFiles.push({ path: resolved.relPath, kind: "workspace", reason: "unreadable" });
      continue;
    }
    workspaceTotalBytes += bytes.length;
    const digest = sha256Hex(bytes);
    const archivePath = uniqueArchivePath("workspace", resolved.relPath);
    const filename = sanitizeFilename(path.posix.basename(resolved.relPath), "workspace-file");
    zipBuffers.push({ archivePath, data: bytes });
    exportedFiles.push({
      id: `ws-${digest.slice(0, 16)}`,
      kind: "workspace",
      filename,
      mimeType: uploadedMimeType(undefined, filename),
      size: bytes.length,
      sha256: digest,
      archivePath,
      sourcePath: resolved.relPath,
    });
  }

  const summarizedMessage =
    chat.summarizedSeq > 0
      ? [...msgRows].reverse().find((m) => m.seq <= chat.summarizedSeq)
      : undefined;

  const stats = {
    messages: exportMessages.length,
    attachments: exportedFiles.filter((f) => f.kind === "attachment").length,
    taskFiles: exportedFiles.filter((f) => f.kind === "task_file").length,
    workspaceFiles: exportedFiles.filter((f) => f.kind === "workspace").length,
    missingFiles: missingFiles.length,
  };

  const manifest: ChatExportManifest = {
    format: CHAT_EXPORT_FORMAT,
    version: CHAT_EXPORT_VERSION,
    exportedAt: now.toISOString(),
    source: {
      spaceId: chat.spaceId,
      ...(space?.name ? { spaceName: cleanText(space.name).slice(0, 120) } : {}),
      projectId: chat.projectId,
      ...(project?.name ? { projectName: cleanText(project.name).slice(0, 120) } : {}),
      chatId: chat.id,
      readOnly: isPeer,
      sanitized: true,
    },
    chat: {
      title: cleanText(chat.title).slice(0, 200),
      model: chat.model,
      effort: chat.effort,
      summary: cleanText(chat.summary),
      summarizedMessageId: summarizedMessage?.id ?? null,
      summarizedSeq: chat.summarizedSeq,
      createdAt: chat.createdAt.toISOString(),
      updatedAt: chat.updatedAt.toISOString(),
    },
    messages: exportMessages,
    references: {
      referencedChats: [...refChatMap.values()],
      referencedPages,
      linkedTasks,
    },
    files: exportedFiles,
    missingFiles,
    stats,
  };

  const manifestBuf = Buffer.from(JSON.stringify(manifest, null, 2), "utf8");
  const integrity: ChatExportIntegrity = {
    format: CHAT_EXPORT_FORMAT,
    version: CHAT_EXPORT_VERSION,
    manifestSha256: sha256Hex(manifestBuf),
  };
  const integrityBuf = Buffer.from(JSON.stringify(integrity, null, 2), "utf8");

  const zip = new yazl.ZipFile();
  zip.addBuffer(manifestBuf, "manifest.json");
  zip.addBuffer(integrityBuf, "integrity.json");
  if (missingFiles.length > 0) {
    zip.addBuffer(Buffer.from(buildMissingFilesText(missingFiles), "utf8"), "MISSING-FILES.txt");
  }
  for (const item of zipBuffers) {
    zip.addBuffer(item.data, item.archivePath);
  }
  zip.end();

  const titleSlug = safeName(manifest.chat.title || `chat-${chat.id.slice(0, 8)}`, "chat");
  const dateStamp = now.toISOString().slice(0, 10);
  return { zip, filename: `${titleSlug}-${dateStamp}.zip`, manifest };
}

/**
 * Validates and imports a versioned chat backup ZIP archive into a brand-new conversation owned by `caller`.
 * Strictly verifies archive paths, sizes, format version, SHA-256 integrity, and permissions. Remaps every
 * chat/message/file/reference identifier so existing conversations and other users' data are never overwritten or leaked.
 */
export async function importChatArchive(
  app: FastifyInstance,
  caller: AgentCaller,
  spaceId: string,
  zipPath: string,
  opts: { projectId?: string | null; agentId?: string | null; title?: string | null } = {},
  now = new Date(),
): Promise<ChatImportResult> {
  if (caller.type !== "human") {
    throw new HttpError(403, "human_only", "Only a signed-in person may import conversations.");
  }
  const { db } = app;
  const projectId = opts.projectId?.trim() || null;
  if (projectId) {
    const proj = db.select({ id: agentProjects.id }).from(agentProjects).where(and(eq(agentProjects.id, projectId), eq(agentProjects.spaceId, spaceId))).get();
    if (!proj) throw new HttpError(404, "unknown_project", "There is no such project in this space.");
  }

  const ownTeam = app.agentCollab
    .listAgents(spaceId, { viewer: { userId: caller.userId, all: false } })
    .filter((a) => !a.parentAgentId && !a.revokedAt);
  let targetAgentId: string | null = null;
  if (opts.agentId?.trim()) {
    const chosen = ownTeam.find((a) => a.id === opts.agentId!.trim());
    if (!chosen) throw new HttpError(400, "unknown_agent", "Choose one of your own agents in this space.");
    targetAgentId = chosen.id;
  } else {
    targetAgentId = ownTeam.find((a) => !a.paused && !a.archived && a.scope === "global")?.id ?? ownTeam[0]?.id ?? null;
  }

  const workDir = path.join(app.config.dataDir, "tmp", `chat-import-${randomUUID()}`);
  fs.mkdirSync(workDir, { recursive: true });
  const maxFileBytes = Math.min(app.config.maxUploadMb * 1024 * 1024, CHAT_EXPORT_MAX_FILE_BYTES);
  const maxTotalBytes = Math.min(app.config.importMaxMb * 1024 * 1024 * 4, CHAT_EXPORT_MAX_TOTAL_UNCOMPRESSED_BYTES);

  const writtenFileIds: string[] = [];
  let releaseHold: (() => void) | null = null;
  const store = fileStore(app.config.dataDir);

  try {
    const entries = await unpackChatZip(zipPath, workDir, {
      maxEntries: CHAT_EXPORT_MAX_ENTRIES,
      maxFileBytes,
      maxTotalBytes,
    });

    const manifestEntry = entries.get("manifest.json");
    if (!manifestEntry) {
      throw new HttpError(400, "invalid_format", "Archive is missing manifest.json.");
    }
    const integrityEntry = entries.get("integrity.json");
    if (!integrityEntry) {
      throw new HttpError(400, "integrity_mismatch", "Archive is missing integrity.json checksum.");
    }

    const manifestBuf = await fs.promises.readFile(manifestEntry.disk);
    const integrityBuf = await fs.promises.readFile(integrityEntry.disk);

    let parsedIntegrityRaw: unknown;
    let parsedManifestRaw: unknown;
    try {
      parsedIntegrityRaw = JSON.parse(integrityBuf.toString("utf8"));
      parsedManifestRaw = JSON.parse(manifestBuf.toString("utf8"));
    } catch {
      throw new HttpError(400, "invalid_format", "Archive metadata is not valid JSON.");
    }

    const integrityParsed = chatExportIntegritySchema.safeParse(parsedIntegrityRaw);
    if (!integrityParsed.success) {
      throw new HttpError(400, "unsupported_format", "Unsupported or invalid chat archive integrity format.");
    }
    if (sha256Hex(manifestBuf) !== integrityParsed.data.manifestSha256) {
      throw new HttpError(400, "integrity_mismatch", "Archive manifest checksum verification failed.");
    }

    const manifestParsed = chatExportManifestSchema.safeParse(parsedManifestRaw);
    if (!manifestParsed.success) {
      throw new HttpError(400, "unsupported_format", "Unsupported or invalid chat export manifest format.");
    }
    const manifest = manifestParsed.data;

    // Verify every file entry declared in manifest.files before writing anything.
    const verifiedFiles: { entry: ChatExportFileEntry; newId: string; data: Buffer; filename: string; mimeType: string }[] = [];
    const seenDeclaredIds = new Set<string>();
    for (const fileDecl of manifest.files) {
      if (seenDeclaredIds.has(fileDecl.id)) {
        throw new HttpError(400, "invalid_format", `Duplicate file id "${fileDecl.id}" in manifest.`);
      }
      seenDeclaredIds.add(fileDecl.id);
      const safePath = safeEntryPath(fileDecl.archivePath);
      if (!safePath || (!safePath.startsWith("files/") && !safePath.startsWith("workspace/"))) {
        throw new HttpError(400, "invalid_archive_path", `Invalid archive path "${fileDecl.archivePath}" in manifest.`);
      }
      const unpacked = entries.get(safePath);
      if (!unpacked) {
        throw new HttpError(400, "integrity_mismatch", `Declared archive file "${safePath}" is missing from the ZIP.`);
      }
      const data = await fs.promises.readFile(unpacked.disk);
      if (data.length !== fileDecl.size || sha256Hex(data) !== fileDecl.sha256) {
        throw new HttpError(400, "integrity_mismatch", `Checksum mismatch for archive file "${safePath}".`);
      }
      const filename = sanitizeFilename(fileDecl.filename, "file");
      verifiedFiles.push({
        entry: fileDecl,
        newId: randomUUID(),
        data,
        filename,
        mimeType: uploadedMimeType(fileDecl.mimeType, filename),
      });
    }

    // Store all verified blobs under fresh UUIDs guarded from orphan cleanup.
    for (const vf of verifiedFiles) writtenFileIds.push(vf.newId);
    releaseHold = keepFiles(writtenFileIds);
    for (const vf of verifiedFiles) {
      await store.putBuffer(vf.newId, vf.data, vf.mimeType);
    }

    const fileIdMap = new Map<string, string>(verifiedFiles.map((vf) => [vf.entry.id, vf.newId]));
    const restoredFiles: ChatImportRestoredFile[] = verifiedFiles.map((vf) => ({
      oldId: vf.entry.id,
      newId: vf.newId,
      kind: vf.entry.kind,
      filename: vf.filename,
      url: `/api/attachments/${vf.newId}`,
      ...(vf.entry.sourcePath ? { sourcePath: vf.entry.sourcePath } : {}),
    }));

    const missingFiles: ChatBackupMissingFile[] = [...manifest.missingFiles];
    const missingIdSet = new Set(missingFiles.map((m) => m.id).filter(Boolean));
    const warnings: string[] = [];

    const sortedMessages = [...manifest.messages].sort((a, b) => a.seq - b.seq);
    const newChatId = randomUUID();
    const newThreadId = `${CHAT_THREAD_PREFIX}${newChatId}`;
    const msgIdMap = new Map<string, string>();
    for (const m of sortedMessages) {
      if (!msgIdMap.has(m.id)) msgIdMap.set(m.id, randomUUID());
    }

    let remappedReferences = 0;

    const canReadOtherChat = (otherChatId: string): boolean => {
      const target = db.select().from(agentChats).where(and(eq(agentChats.id, otherChatId), eq(agentChats.spaceId, spaceId))).get();
      if (!target) return false;
      if (target.ownerUserId === caller.userId) return true;
      return Boolean(target.projectId && projectId && target.projectId === projectId);
    };

    const remapText = (raw: string): string => {
      let text = redactSecrets(raw);
      // 1. Remap inline /api/attachments/<oldId> URLs to newly created file IDs.
      text = text.replace(ATTACHMENT_URL_RE, (full, oldId: string) => {
        const mapped = fileIdMap.get(oldId);
        if (mapped) {
          remappedReferences++;
          return `/api/attachments/${mapped}`;
        }
        if (!missingIdSet.has(oldId)) {
          missingIdSet.add(oldId);
          missingFiles.push({ id: oldId, kind: "attachment", reason: "not_found" });
        }
        return full;
      });
      // 2. Remap self-referencing chat links & guard cross-user/inaccessible chat links.
      text = text.replace(MARKDOWN_CHAT_LINK_RE, (full, label: string, href: string) => {
        const ref = parseChatMentionRef(href);
        if (!ref) return full;
        if (ref.chatId === manifest.source.chatId) {
          const params = new URLSearchParams();
          if (projectId) params.set("project", projectId);
          params.set("task", "chat");
          params.set("chat", newChatId);
          if (ref.mode === "summary") params.set("ref", "summary");
          else if (ref.mode === "messages" && ref.messageIds?.length) {
            const remappedMsgs = ref.messageIds.map((id) => msgIdMap.get(id)).filter((x): x is string => Boolean(x));
            if (remappedMsgs.length) {
              params.set("ref", "messages");
              params.set("msgs", remappedMsgs.join(","));
            }
          } else if (ref.turns) {
            params.set("turns", String(ref.turns));
          }
          remappedReferences++;
          return `[${label}](/agents?${params.toString()})`;
        }
        if (!canReadOtherChat(ref.chatId)) {
          return label;
        }
        return full;
      });
      // 3. Guard page links against cross-user / inaccessible pages.
      text = text.replace(MARKDOWN_PAGE_LINK_RE, (full, label: string, _href: string, pageId: string) => {
        const existsInSpace = db
          .select({ id: pages.id })
          .from(pages)
          .where(and(eq(pages.id, pageId), eq(pages.workspaceId, spaceId), isNull(pages.deletedAt)))
          .get();
        if (!existsInSpace || !getPageRole(db, caller.userId, pageId)) return label;
        return full;
      });
      return text;
    };

    const ownerRow = db.select({ locale: users.locale }).from(users).where(eq(users.id, caller.userId)).get();
    const locale = (ownerRow?.locale ?? "zh") as Locale;

    const cleanTitle = redactSecrets((opts.title?.trim() || manifest.chat.title || tIn(locale, "agents.chat.importedDefaultTitle")).trim()).slice(0, 120);
    const remappedSummary = manifest.chat.summary ? remapText(manifest.chat.summary) : "";

    const usedInMessageFileIds = new Set<string>();
    const createdChat = db.transaction((tx) => {
      for (const vf of verifiedFiles) {
        tx.insert(agentFiles)
          .values({
            id: vf.newId,
            spaceId,
            ownerUserId: caller.userId,
            filename: vf.filename,
            mimeType: vf.mimeType,
            size: vf.data.length,
            createdAt: now,
          })
          .run();
      }

      const maxSeqRow = db.$client.prepare("SELECT COALESCE(MAX(seq), 0) AS m FROM agent_messages").get() as { m: number };
      let nextSeq = maxSeqRow.m;
      const newSeqByOldId = new Map<string, number>();
      const newSeqByOldSeq: { oldSeq: number; newSeq: number }[] = [];

      // Create the chat row first so foreign keys / thread references are valid.
      tx.insert(agentChats)
        .values({
          id: newChatId,
          spaceId,
          projectId,
          ownerUserId: caller.userId,
          title: cleanTitle,
          agentId: targetAgentId,
          model: "",
          effort: "",
          backupMode: "off",
          backupAgentId: null,
          backupModel: "",
          backupEffort: "",
          summary: remappedSummary,
          summarizedSeq: 0,
          createdAt: now,
          updatedAt: now,
        })
        .run();

      const insertedForUnanswered: { id: string; seq: number; fromType: "human" | "agent" | "system"; kind: AgentMessageKind; replyToId: string | null }[] = [];

      for (const m of sortedMessages) {
        const newMsgId = msgIdMap.get(m.id)!;
        const seq = ++nextSeq;
        newSeqByOldId.set(m.id, seq);
        newSeqByOldSeq.push({ oldSeq: m.seq, newSeq: seq });

        const mappedFileIds: string[] = [];
        for (const oldFid of m.fileIds) {
          const mapped = fileIdMap.get(oldFid);
          if (mapped) {
            mappedFileIds.push(mapped);
            usedInMessageFileIds.add(mapped);
            remappedReferences++;
          } else if (!missingIdSet.has(oldFid)) {
            missingIdSet.add(oldFid);
            missingFiles.push({ id: oldFid, kind: "attachment", reason: "not_found" });
          }
        }

        const mappedReplyToId = m.replyToId ? (msgIdMap.get(m.replyToId) ?? null) : null;
        if (mappedReplyToId) remappedReferences++;

        let mappedAttachmentUrl: string | null = null;
        if (m.attachmentUrl) {
          const match = /\/api\/attachments\/([A-Za-z0-9-]{1,64})/.exec(m.attachmentUrl);
          if (match?.[1]) {
            const mapped = fileIdMap.get(match[1]);
            if (mapped) {
              mappedAttachmentUrl = `/api/attachments/${mapped}`;
              usedInMessageFileIds.add(mapped);
              remappedReferences++;
            }
          }
        }

        const validPageId =
          m.pageId &&
          db
            .select({ id: pages.id })
            .from(pages)
            .where(and(eq(pages.id, m.pageId), eq(pages.workspaceId, spaceId), isNull(pages.deletedAt)))
            .get() &&
          getPageRole(db, caller.userId, m.pageId)
            ? m.pageId
            : null;

        const createdDate = new Date(m.createdAt);
        const safeCreatedAt = Number.isFinite(createdDate.getTime()) ? createdDate : now;

        tx.insert(agentMessages)
          .values({
            id: newMsgId,
            seq,
            spaceId,
            taskId: null,
            projectId,
            threadId: newThreadId,
            fromType: m.fromType,
            fromUserId: m.fromType === "human" ? caller.userId : null,
            fromAgentId: null,
            toAgentId: null,
            kind: m.kind,
            body: remapText(m.body),
            fileIds: mappedFileIds,
            attachmentUrl: mappedAttachmentUrl,
            replyToId: mappedReplyToId,
            mentions: [],
            round: m.round,
            pageId: validPageId,
            commentThreadId: null,
            answeredAt: null,
            question: null,
            readBy: [],
            activity: sanitizeToolUses(m.activity, redactSecrets),
            interrupt: Boolean(m.interrupt),
            createdAt: safeCreatedAt,
          })
          .run();

        insertedForUnanswered.push({ id: newMsgId, seq, fromType: m.fromType, kind: m.kind, replyToId: mappedReplyToId });
      }

      // Remap summarizedSeq to the newly allocated seq in this chat.
      let remappedSummarizedSeq = 0;
      if (remappedSummary) {
        if (manifest.chat.summarizedMessageId && newSeqByOldId.has(manifest.chat.summarizedMessageId)) {
          remappedSummarizedSeq = newSeqByOldId.get(manifest.chat.summarizedMessageId)!;
        } else if (manifest.chat.summarizedSeq > 0) {
          const hit = [...newSeqByOldSeq].reverse().find((x) => x.oldSeq <= manifest.chat.summarizedSeq);
          remappedSummarizedSeq = hit?.newSeq ?? 0;
        }
        if (remappedSummarizedSeq > 0) {
          tx.update(agentChats).set({ summarizedSeq: remappedSummarizedSeq }).where(eq(agentChats.id, newChatId)).run();
        }
      }

      // If the imported history ended on an unanswered human prompt, settle it with a clean boundary note so the new chat is not stuck spinning.
      const openTrailing = unanswered(insertedForUnanswered);
      if (openTrailing.length > 0) {
        const lastOpen = openTrailing.at(-1)!;
        tx.insert(agentMessages)
          .values({
            id: randomUUID(),
            seq: ++nextSeq,
            spaceId,
            taskId: null,
            projectId,
            threadId: newThreadId,
            fromType: "agent",
            fromUserId: null,
            fromAgentId: null,
            toAgentId: null,
            kind: "message",
            body: tIn(locale, "agents.chat.import.historyEndNote"),
            fileIds: [],
            replyToId: lastOpen.id,
            mentions: [],
            round: 1,
            readBy: [],
            createdAt: now,
          })
          .run();
      }

      // Preserve extra restored backup files (task_file / workspace snapshots) and missing-file manifest inside a collapsible receipt card.
      const extraBackupFiles = restoredFiles.filter((f) => !usedInMessageFileIds.has(f.newId));
      if (extraBackupFiles.length > 0 || missingFiles.length > 0) {
        const lines: string[] = [
          `**${tIn(locale, "agents.chat.import.receiptTitle")}** · ${tIn(locale, "agents.status.done")}`,
        ];
        if (extraBackupFiles.length > 0) {
          lines.push("", tIn(locale, "agents.chat.import.receiptFiles", { count: extraBackupFiles.length }));
          for (const f of extraBackupFiles) {
            lines.push(`- [${f.sourcePath ?? f.filename}](${f.url}) (${f.kind})`);
          }
        }
        if (missingFiles.length > 0) {
          lines.push("", tIn(locale, "agents.chat.import.receiptMissing", { count: missingFiles.length }));
          for (const mf of missingFiles) {
            lines.push(`- \`${mf.path ?? mf.filename ?? mf.id ?? "unknown"}\` (${mf.kind}: ${mf.reason})`);
          }
        }
        tx.insert(agentMessages)
          .values({
            id: `rcpt-import-${randomUUID().slice(0, 16)}`,
            seq: ++nextSeq,
            spaceId,
            taskId: null,
            projectId,
            threadId: newThreadId,
            fromType: "system",
            fromUserId: null,
            fromAgentId: null,
            toAgentId: null,
            kind: "message",
            body: lines.join("\n"),
            fileIds: extraBackupFiles.map((f) => f.newId),
            mentions: [],
            round: 1,
            readBy: [],
            createdAt: now,
          })
          .run();
      }

      return tx.select().from(agentChats).where(eq(agentChats.id, newChatId)).get()!;
    });

    app.liveEvents?.notifyAgentsChanged(spaceId);

    const chatInfo: AgentChatInfo = {
      id: createdChat.id,
      spaceId: createdChat.spaceId,
      projectId: createdChat.projectId,
      title: createdChat.title,
      agentId: createdChat.agentId,
      backupMode: "off",
      backupAgentId: null,
      backupModel: "",
      backupEffort: "",
      model: createdChat.model,
      effort: createdChat.effort,
      summary: createdChat.summary,
      summarizedSeq: createdChat.summarizedSeq,
      archived: false,
      waiting: false,
      createdAt: createdChat.createdAt.toISOString(),
      updatedAt: createdChat.updatedAt.toISOString(),
    };

    if (missingFiles.length > 0) {
      warnings.push(tIn(locale, "agents.chat.import.missingWarning", { count: missingFiles.length }));
    }

    return {
      chat: chatInfo,
      imported: {
        messages: sortedMessages.length,
        attachments: restoredFiles.filter((f) => f.kind === "attachment").length,
        taskFiles: restoredFiles.filter((f) => f.kind === "task_file").length,
        workspaceFiles: restoredFiles.filter((f) => f.kind === "workspace").length,
        remappedReferences,
      },
      restoredFiles,
      missingFiles,
      warnings,
    };
  } catch (err) {
    for (const id of writtenFileIds) {
      await store.remove(id).catch(() => {});
    }
    throw err;
  } finally {
    releaseHold?.();
    await fs.promises.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

export type ChatMissingReason = ChatBackupMissingReason;
export type ChatFileKind = ChatBackupFileKind;
