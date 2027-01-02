import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { and, eq, isNull } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import type { WorkspaceFileDetail } from "@nootion/shared";
import { readWorkspaceFile, WORKSPACE_MAX_BYTES } from "./agent-workspace.js";
import { agentChats, agentIdentities, agents, personalRunners } from "./db/schema.js";
import { HttpError } from "./http.js";

const LOG_WAIT_MS = 12_000;

/**
 * Opens a chat or task file: local checkout first, then the owner's personal runner.
 * Log paths always go to the runner, because they live on that computer.
 */
export async function openWorkspaceOrRemoteFile(
  app: FastifyInstance,
  opts: {
    viewerId: string;
    rootDir: string | null;
    filePath: string;
    commit?: string;
    agentId?: string | null;
    repo?: string | null;
  },
): Promise<WorkspaceFileDetail> {
  const logPath = looksLikeNootionLog(opts.filePath);
  if (!logPath && opts.rootDir) {
    try {
      const local = await readWorkspaceFile(opts.rootDir, opts.filePath, { commit: opts.commit });
      if (local.exists || local.diff) return local;
    } catch (err) {
      if (!(err instanceof HttpError) || (err.code !== "workspace_unavailable" && err.code !== "path_outside_workspace" && err.code !== "invalid_path")) {
        throw err;
      }
    }
  }

  try {
    const remote = await readFromOwnerRunner(app, opts.viewerId, opts.agentId ?? null, opts.filePath, opts.repo);
    if (remote) return remote;
  } catch (err) {
    if (logPath) {
      const localLog = readLocalLogIfPresent(opts.filePath);
      if (localLog) return localLog;
    }
    if (!logPath && opts.rootDir) {
      try {
        return await readWorkspaceFile(opts.rootDir, opts.filePath, { commit: opts.commit });
      } catch {
        throw err;
      }
    }
    throw err;
  }

  if (logPath) {
    const localLog = readLocalLogIfPresent(opts.filePath);
    if (localLog) return localLog;
  }
  if (!logPath && opts.rootDir) return readWorkspaceFile(opts.rootDir, opts.filePath, { commit: opts.commit });
  throw new HttpError(404, "workspace_unavailable", "Workspace directory is not available on this server.");
}

/** True when the path names a Nootion runner or CLI log rather than a repository file. */
export function looksLikeNootionLog(filePath: string): boolean {
  const normalized = filePath.replaceAll("\\", "/");
  return /(?:^|\/)\.nootion\/.+\.log$/i.test(normalized) || /(?:^|\/)runner\.log$/i.test(normalized);
}

function readLocalLogIfPresent(filePath: string): WorkspaceFileDetail | null {
  const home = os.homedir();
  let target = filePath.trim();
  if (target.startsWith("~/")) target = path.join(home, target.slice(2));
  if (!path.isAbsolute(target)) return null;
  const resolved = path.resolve(target);
  const root = path.resolve(home, ".nootion");
  if (resolved !== root && !resolved.startsWith(root + path.sep)) return null;
  if (!resolved.endsWith(".log") || !fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) return null;
  const stat = fs.statSync(resolved);
  const buf = fs.readFileSync(resolved);
  const truncated = buf.length > WORKSPACE_MAX_BYTES;
  const content = (truncated ? buf.subarray(0, WORKSPACE_MAX_BYTES) : buf).toString("utf8");
  return {
    path: resolved,
    exists: true,
    binary: false,
    truncated,
    sizeBytes: stat.size,
    lineCount: content.split("\n").length,
    content,
    diff: null,
    diffTruncated: false,
    status: null,
    diffCommit: null,
  };
}

async function readFromOwnerRunner(
  app: FastifyInstance,
  viewerId: string,
  agentId: string | null,
  filePath: string,
  repo?: string | null,
): Promise<WorkspaceFileDetail | null> {
  const runnerId = runnerIdForViewer(app, viewerId, agentId);
  if (!runnerId) return null;
  const command = app.runnerControl.enqueueFileRead(viewerId, runnerId, filePath, Date.now(), repo);
  const done = await app.runnerControl.waitForCommand(viewerId, command.id, LOG_WAIT_MS);
  if (done.status !== "succeeded" || !done.result) {
    throw new HttpError(502, "runner_file_failed", done.error || "The runner could not read that file.");
  }
  const result = done.result;
  const content = typeof result.content === "string" ? result.content : null;
  return {
    path: typeof result.path === "string" ? result.path : filePath,
    exists: Boolean(result.exists),
    binary: Boolean(result.binary),
    truncated: Boolean(result.truncated),
    sizeBytes: typeof result.sizeBytes === "number" ? result.sizeBytes : 0,
    lineCount: typeof result.lineCount === "number" ? result.lineCount : 0,
    content,
    diff: null,
    diffTruncated: false,
    status: null,
    diffCommit: null,
  };
}

function runnerIdForViewer(app: FastifyInstance, viewerId: string, agentId: string | null): string | null {
  if (agentId) {
    const row = app.db
      .select({ runnerId: agentIdentities.runnerId, owner: agents.ownerUserId })
      .from(agents)
      .innerJoin(agentIdentities, eq(agentIdentities.id, agents.identityId))
      .where(eq(agents.id, agentId))
      .get();
    if (row?.owner === viewerId && row.runnerId) return row.runnerId;
  }
  const online = app.db
    .select({ id: personalRunners.id })
    .from(personalRunners)
    .where(and(eq(personalRunners.ownerUserId, viewerId), isNull(personalRunners.revokedAt), eq(personalRunners.status, "online")))
    .all();
  return online.length === 1 ? online[0]!.id : null;
}

/** Agent that owns a conversation, for choosing which runner holds its files. */
export function chatAgentId(app: FastifyInstance, chatId: string): string | null {
  if (chatId === "new") return null;
  return app.db.select({ agentId: agentChats.agentId }).from(agentChats).where(eq(agentChats.id, chatId)).get()?.agentId ?? null;
}
