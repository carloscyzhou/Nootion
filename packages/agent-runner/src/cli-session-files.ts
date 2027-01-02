import fs from "node:fs";
import path from "node:path";
import type { AgentKind } from "@nootion/shared";
import { listAccounts, type LocalRunnerAccount } from "./accounts.js";

const SESSION_ID_RE = /^[A-Za-z0-9._:-]{8,128}$/;
const CREDENTIAL_NAME = /^(?:auth\.json|credentials(?:\.json)?|\.credentials\.json|oauth.*|.*\.(?:pem|key)|id_rsa.*|keychain.*|login\.keychain.*)$/i;
const MAX_WALK = 4000;

/** True when `sessionId` is a safe token that cannot escape a directory. */
export function isSafeCliSessionId(sessionId: string): boolean {
  return SESSION_ID_RE.test(sessionId) && !sessionId.includes("..");
}

function realOrNull(target: string): string | null {
  try {
    return fs.realpathSync(target);
  } catch {
    return null;
  }
}

/**
 * Resolves `target` and requires it to stay inside `root` after following links.
 * Missing paths are allowed only when `allowMissing` is set (idempotent delete).
 */
export function assertInsideCliHome(root: string, target: string, allowMissing = false): string | null {
  const rootReal = realOrNull(root);
  if (!rootReal) return null;
  let cursor = target;
  if (!fs.existsSync(cursor)) {
    if (!allowMissing) return null;
    cursor = path.dirname(cursor);
  }
  const resolved = realOrNull(cursor);
  if (!resolved) return allowMissing ? path.resolve(target) : null;
  if (resolved !== rootReal && !resolved.startsWith(rootReal + path.sep)) return null;
  return fs.existsSync(target) ? realOrNull(target) : path.resolve(target);
}

function isCredentialName(name: string): boolean {
  return CREDENTIAL_NAME.test(name);
}

function walkFiles(root: string, visit: (full: string, name: string, isDir: boolean) => void): void {
  const stack = [root];
  let seen = 0;
  while (stack.length && seen < MAX_WALK) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[] = [];
    try {
      if (!fs.lstatSync(dir).isDirectory()) continue;
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      seen++;
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        visit(full, entry.name, true);
        stack.push(full);
      } else if (entry.isFile()) {
        visit(full, entry.name, false);
      }
    }
  }
}

function sessionRoots(kind: string, cliHome: string): string[] {
  if (kind === "codex") return [path.join(cliHome, ".codex", "sessions"), path.join(cliHome, ".codex", "archived_sessions")];
  if (kind === "claude-code") return [path.join(cliHome, ".claude", "projects")];
  if (kind === "antigravity") return [path.join(cliHome, ".gemini", "antigravity-cli", "brain")];
  if (kind === "grok-build") {
    return [
      path.join(cliHome, ".grok", "agent-host", "sessions"),
      path.join(cliHome, ".grok", "agent-host", "last-heads"),
      path.join(cliHome, ".grok", "agent-host", "session-writers"),
      path.join(cliHome, ".grok", "agent-host", "session-leases"),
    ];
  }
  return [];
}

/**
 * Finds local session files/directories for `sessionId` under one account `cli-home`.
 * Every returned path has a realpath inside that `cli-home`.
 */
export function findCliSessionPaths(kind: string, cliHome: string, sessionId: string): string[] {
  if (!isSafeCliSessionId(sessionId)) return [];
  const found = new Set<string>();
  if (kind === "antigravity") {
    const dir = path.join(cliHome, ".gemini", "antigravity-cli", "brain", sessionId);
    if (assertInsideCliHome(cliHome, dir, true) && fs.existsSync(dir)) found.add(dir);
    return [...found];
  }
  if (kind === "grok-build") {
    for (const candidate of [
      path.join(cliHome, ".grok", "agent-host", "sessions", sessionId),
      path.join(cliHome, ".grok", "agent-host", "last-heads", `${sessionId}.json`),
      path.join(cliHome, ".grok", "agent-host", "session-writers", `${sessionId}.lock`),
      path.join(cliHome, ".grok", "agent-host", "session-leases", `${sessionId}.lock`),
    ]) {
      if (assertInsideCliHome(cliHome, candidate, true) && fs.existsSync(candidate)) found.add(candidate);
    }
    return [...found];
  }
  for (const root of sessionRoots(kind, cliHome)) {
    if (!assertInsideCliHome(cliHome, root, true) || !fs.existsSync(root)) continue;
    walkFiles(root, (full, name) => {
      if (!name.includes(sessionId)) return;
      if (!assertInsideCliHome(cliHome, full)) return;
      found.add(full);
    });
  }
  return [...found];
}

function removePath(cliHome: string, target: string): void {
  if (!assertInsideCliHome(cliHome, target, true)) return;
  try {
    const stat = fs.lstatSync(target);
    if (stat.isSymbolicLink() || stat.isFile()) fs.unlinkSync(target);
    else if (stat.isDirectory()) fs.rmSync(target, { recursive: true, force: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

/**
 * Deletes one CLI session under `cliHome`. Missing files count as already cleaned.
 * Never touches paths whose realpath is outside `cliHome`.
 */
export function deleteCliSessionFiles(kind: string, cliHome: string, sessionId: string): { deleted: number } {
  if (!isSafeCliSessionId(sessionId)) return { deleted: 0 };
  const paths = findCliSessionPaths(kind, cliHome, sessionId).sort((a, b) => b.length - a.length);
  for (const target of paths) removePath(cliHome, target);
  return { deleted: paths.length };
}

function copyEntry(sourceHome: string, targetHome: string, sourcePath: string): boolean {
  const sourceReal = assertInsideCliHome(sourceHome, sourcePath);
  if (!sourceReal) return false;
  const rel = path.relative(fs.realpathSync(sourceHome), sourceReal);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return false;
  const dest = path.join(targetHome, rel);
  if (!assertInsideCliHome(targetHome, dest, true)) return false;
  if (fs.existsSync(dest)) return true;
  fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(sourceReal);
  if (stat.isSymbolicLink()) return false;
  if (stat.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true, mode: 0o700 });
    for (const entry of fs.readdirSync(sourceReal, { withFileTypes: true })) {
      if (isCredentialName(entry.name) || entry.isSymbolicLink()) continue;
      if (!copyEntry(sourceHome, targetHome, path.join(sourceReal, entry.name))) return false;
    }
    return true;
  }
  if (!stat.isFile() || isCredentialName(path.basename(sourceReal))) return true;
  fs.copyFileSync(sourceReal, dest);
  fs.chmodSync(dest, 0o600);
  return true;
}

/**
 * Copies session files of `sessionId` from one account cli-home to another.
 * Does not overwrite existing files and never copies credential/auth files.
 */
export function copyCliSessionFiles(kind: string, sessionId: string, sourceCliHome: string, targetCliHome: string): boolean {
  if (!isSafeCliSessionId(sessionId)) return false;
  if (!realOrNull(sourceCliHome) || !realOrNull(targetCliHome)) return false;
  if (fs.realpathSync(sourceCliHome) === fs.realpathSync(targetCliHome)) return true;
  const sources = findCliSessionPaths(kind, sourceCliHome, sessionId);
  if (!sources.length) return findCliSessionPaths(kind, targetCliHome, sessionId).length > 0;
  try {
    for (const source of sources) {
      if (!copyEntry(sourceCliHome, targetCliHome, source)) return false;
    }
    return findCliSessionPaths(kind, targetCliHome, sessionId).length > 0;
  } catch {
    return false;
  }
}

/** Local account of the same CLI kind whose fingerprint matches the previous session owner. */
export function findPeerAccount(home: string, kind: AgentKind | string, fingerprint: string | null | undefined, exceptAccountId?: string): LocalRunnerAccount | null {
  if (!fingerprint) return null;
  return (
    listAccounts(home).find(
      (account) => account.kind === kind && account.fingerprint === fingerprint && account.accountId !== exceptAccountId && account.environment !== "host",
    ) ?? null
  );
}

/**
 * Copies a same-kind session from the peer account on this machine into `target`.
 * Returns true when the target cli-home then has that session.
 */
export function reusePeerCliSession(opts: {
  home: string;
  kind: string;
  sessionId: string;
  sourceFingerprint?: string | null;
  target: Pick<LocalRunnerAccount, "accountId" | "cliConfigDir" | "kind" | "environment">;
}): boolean {
  if (opts.target.environment === "host") return false;
  if (findCliSessionPaths(opts.kind, opts.target.cliConfigDir, opts.sessionId).length > 0) return true;
  const peers = listAccounts(opts.home).filter(
    (account) => account.kind === opts.kind && account.accountId !== opts.target.accountId && account.environment !== "host",
  );
  const source =
    findPeerAccount(opts.home, opts.kind, opts.sourceFingerprint, opts.target.accountId) ??
    peers.find((account) => findCliSessionPaths(opts.kind, account.cliConfigDir, opts.sessionId).length > 0) ??
    null;
  if (!source) return false;
  return copyCliSessionFiles(opts.kind, opts.sessionId, source.cliConfigDir, opts.target.cliConfigDir);
}

/** Reads `.sessions.json` keys for a deleted conversation and returns the CLI session ids. */
export function chatSessionIdsFromStore(dataDir: string, kind: string, chatId: string): string[] {
  const file = path.join(dataDir, ".sessions.json");
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, string>;
    const ids: string[] = [];
    const prefix = `${kind}:chat:${chatId}:`;
    for (const [key, value] of Object.entries(raw)) {
      if (!key.startsWith(prefix) || typeof value !== "string") continue;
      try {
        const parsed = JSON.parse(value) as { id?: string };
        if (parsed?.id && isSafeCliSessionId(parsed.id)) ids.push(parsed.id);
      } catch {
        if (isSafeCliSessionId(value)) ids.push(value);
      }
    }
    return [...new Set(ids)];
  } catch {
    return [];
  }
}

/** Drops `.sessions.json` entries of a deleted conversation. Best-effort; never touches the git repo. */
export function forgetChatSessions(dataDir: string, kind: string, chatId: string): void {
  const file = path.join(dataDir, ".sessions.json");
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, string>;
    const prefix = `${kind}:chat:${chatId}:`;
    let changed = false;
    for (const key of Object.keys(raw)) {
      if (!key.startsWith(prefix)) continue;
      delete raw[key];
      changed = true;
    }
    if (changed) fs.writeFileSync(file, JSON.stringify(raw, null, 2));
  } catch {
    // No local session store.
  }
}

/**
 * Cleans every local artifact of one queued conversation/session for an account.
 * Missing files are treated as success.
 */
export function cleanupAccountCliSession(opts: {
  kind: string;
  cliHome: string;
  dataDir: string;
  cliSessionId?: string | null;
  chatId?: string | null;
}): { deleted: number } {
  const ids = new Set<string>();
  if (opts.cliSessionId && isSafeCliSessionId(opts.cliSessionId)) ids.add(opts.cliSessionId);
  if (opts.chatId) for (const id of chatSessionIdsFromStore(opts.dataDir, opts.kind, opts.chatId)) ids.add(id);
  let deleted = 0;
  for (const id of ids) deleted += deleteCliSessionFiles(opts.kind, opts.cliHome, id).deleted;
  if (opts.chatId) forgetChatSessions(opts.dataDir, opts.kind, opts.chatId);
  return { deleted };
}
