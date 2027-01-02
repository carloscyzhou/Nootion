import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createAccount, updateAccount } from "../src/accounts.js";
import {
  assertInsideCliHome,
  cleanupAccountCliSession,
  copyCliSessionFiles,
  deleteCliSessionFiles,
  findCliSessionPaths,
  reusePeerCliSession,
} from "../src/cli-session-files.js";

const tmpDirs: string[] = [];
const mkTmp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nootion-cli-session-"));
  tmpDirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("CLI session file cleanup and same-machine reuse", () => {
  it("deletes only the matching session inside cli-home and is idempotent", () => {
    const home = mkTmp();
    const cliHome = path.join(home, "cli-home");
    const keepId = "keep-session-01";
    const dropId = "drop-session-01";
    const sessions = path.join(cliHome, ".codex", "sessions", "2027", "01", "02");
    fs.mkdirSync(sessions, { recursive: true });
    fs.writeFileSync(path.join(sessions, `rollout-${dropId}.jsonl`), "drop");
    fs.writeFileSync(path.join(sessions, `rollout-${keepId}.jsonl`), "keep");
    const repoFile = path.join(home, "repo", "README.md");
    fs.mkdirSync(path.dirname(repoFile), { recursive: true });
    fs.writeFileSync(repoFile, "repo");

    expect(findCliSessionPaths("codex", cliHome, dropId)).toHaveLength(1);
    expect(deleteCliSessionFiles("codex", cliHome, dropId).deleted).toBe(1);
    expect(fs.existsSync(path.join(sessions, `rollout-${dropId}.jsonl`))).toBe(false);
    expect(fs.readFileSync(path.join(sessions, `rollout-${keepId}.jsonl`), "utf8")).toBe("keep");
    expect(fs.readFileSync(repoFile, "utf8")).toBe("repo");
    expect(deleteCliSessionFiles("codex", cliHome, dropId).deleted).toBe(0);
  });

  it("refuses paths whose realpath leaves cli-home, including symlink escapes", () => {
    const home = mkTmp();
    const cliHome = path.join(home, "cli-home");
    const outside = path.join(home, "outside");
    fs.mkdirSync(cliHome, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, "secret.txt"), "nope");
    const link = path.join(cliHome, ".codex", "sessions");
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(outside, link);

    expect(assertInsideCliHome(cliHome, path.join(outside, "secret.txt"))).toBeNull();
    expect(assertInsideCliHome(cliHome, path.join(cliHome, "..", "outside", "secret.txt"))).toBeNull();
    expect(findCliSessionPaths("codex", cliHome, "secret-session")).toEqual([]);
    expect(deleteCliSessionFiles("codex", cliHome, "secret-session").deleted).toBe(0);
    expect(fs.readFileSync(path.join(outside, "secret.txt"), "utf8")).toBe("nope");
  });

  it("copies session files without credentials and does not overwrite", () => {
    const home = mkTmp();
    const source = path.join(home, "source");
    const target = path.join(home, "target");
    const sessionId = "brain-session-01";
    const sourceBrain = path.join(source, ".gemini", "antigravity-cli", "brain", sessionId);
    fs.mkdirSync(sourceBrain, { recursive: true });
    fs.writeFileSync(path.join(sourceBrain, "transcript.json"), "history");
    fs.writeFileSync(path.join(sourceBrain, "auth.json"), "token");
    fs.mkdirSync(path.join(target, ".gemini", "antigravity-cli", "brain", sessionId), { recursive: true });
    fs.writeFileSync(path.join(target, ".gemini", "antigravity-cli", "brain", sessionId, "transcript.json"), "already");

    expect(copyCliSessionFiles("antigravity", sessionId, source, target)).toBe(true);
    expect(fs.readFileSync(path.join(target, ".gemini", "antigravity-cli", "brain", sessionId, "transcript.json"), "utf8")).toBe("already");
    expect(fs.existsSync(path.join(target, ".gemini", "antigravity-cli", "brain", sessionId, "auth.json"))).toBe(false);

    const fresh = path.join(home, "fresh");
    fs.mkdirSync(fresh, { recursive: true });
    expect(copyCliSessionFiles("antigravity", sessionId, source, fresh)).toBe(true);
    expect(fs.readFileSync(path.join(fresh, ".gemini", "antigravity-cli", "brain", sessionId, "transcript.json"), "utf8")).toBe("history");
    expect(fs.existsSync(path.join(fresh, ".gemini", "antigravity-cli", "brain", sessionId, "auth.json"))).toBe(false);
  });

  it("reuses a same-kind peer session on this machine and cleans chat store leftovers", () => {
    const home = mkTmp();
    const source = createAccount(home, { kind: "grok-build", accountId: "grok-a", label: "A" });
    const target = createAccount(home, { kind: "grok-build", accountId: "grok-b", label: "B" });
    updateAccount(home, source.accountId, { fingerprint: "fp-source" });
    const sessionId = "grok-session-01";
    const sessionDir = path.join(source.cliConfigDir, ".grok", "agent-host", "sessions", sessionId);
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.writeFileSync(path.join(sessionDir, "head.json"), "ctx");
    fs.writeFileSync(path.join(source.dataDir, ".sessions.json"), JSON.stringify({ [`grok-build:chat:chat-1:abcd`]: JSON.stringify({ id: sessionId }) }));

    expect(
      reusePeerCliSession({
        home,
        kind: "grok-build",
        sessionId,
        sourceFingerprint: "fp-source",
        target,
      }),
    ).toBe(true);
    expect(fs.readFileSync(path.join(target.cliConfigDir, ".grok", "agent-host", "sessions", sessionId, "head.json"), "utf8")).toBe("ctx");

    cleanupAccountCliSession({
      kind: "grok-build",
      cliHome: source.cliConfigDir,
      dataDir: source.dataDir,
      chatId: "chat-1",
    });
    expect(fs.existsSync(sessionDir)).toBe(false);
    expect(JSON.parse(fs.readFileSync(path.join(source.dataDir, ".sessions.json"), "utf8"))).toEqual({});
  });
});
