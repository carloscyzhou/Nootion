import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { listWorkspaceChanges, listWorkspaceTree, readWorkspaceFile, resolveWorkspaceFilePath, WORKSPACE_MAX_BYTES } from "../src/agent-workspace.js";

let repoDir: string;

const git = (...args: string[]) =>
  execFileSync("git", args, {
    cwd: repoDir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });

beforeEach(() => {
  repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "nootion-ws-"));
  git("init");
  git("config", "user.name", "Tester");
  git("config", "user.email", "tester@example.com");
  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, "src/app.ts"), "export const a = 1;\nexport const b = 2;\n");
  git("add", ".");
  git("commit", "-m", "init");
});

afterEach(() => {
  fs.rmSync(repoDir, { recursive: true, force: true });
});

describe("agent-workspace security and diff/file reading", () => {
  it("rejects path traversal, .git access, external absolute paths, and symlink escapes", () => {
    expect(() => resolveWorkspaceFilePath(repoDir, "../secret.txt")).toThrow();
    expect(() => resolveWorkspaceFilePath(repoDir, "src/../../etc/passwd")).toThrow();
    expect(() => resolveWorkspaceFilePath(repoDir, ".git/config")).toThrow();
    expect(() => resolveWorkspaceFilePath(repoDir, "src/app.ts\0.txt")).toThrow();
    expect(() => resolveWorkspaceFilePath(repoDir, "/etc/passwd")).toThrow();

    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "nootion-outside-"));
    try {
      const outsideFile = path.join(outside, "leak.txt");
      fs.writeFileSync(outsideFile, "secret");
      fs.symlinkSync(outsideFile, path.join(repoDir, "src/link.txt"));
      expect(() => resolveWorkspaceFilePath(repoDir, "src/link.txt")).toThrow();
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("lists all files but the ignored ones, and keeps the list for a moment", async () => {
    fs.writeFileSync(path.join(repoDir, ".gitignore"), "secret.env\n");
    fs.writeFileSync(path.join(repoDir, "secret.env"), "x");
    fs.writeFileSync(path.join(repoDir, "src/名字.ts"), "x");
    expect((await listWorkspaceTree(repoDir, 1000))).toEqual({ available: true, files: [".gitignore", "src/app.ts", "src/名字.ts"], truncated: false });
    fs.writeFileSync(path.join(repoDir, "later.ts"), "x");
    expect((await listWorkspaceTree(repoDir, 2000)).files).not.toContain("later.ts");
    expect((await listWorkspaceTree(repoDir, 60_000)).files).toContain("later.ts");
    expect((await listWorkspaceTree(null))).toEqual({ available: false, files: [], truncated: false });
  });

  it("lists modified and untracked files and returns unified diff + file content", async () => {
    fs.writeFileSync(path.join(repoDir, "src/app.ts"), "export const a = 10;\nexport const b = 2;\nexport const c = 3;\n");
    fs.writeFileSync(path.join(repoDir, "src/new.ts"), "export const hello = 'world';\n");

    const changes = await listWorkspaceChanges(repoDir);
    expect(changes.available).toBe(true);
    expect(changes.files).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: "src/app.ts", status: "modified", additions: 2, deletions: 1 }),
        expect.objectContaining({ path: "src/new.ts", status: "untracked" }),
      ]),
    );

    const mod = await readWorkspaceFile(repoDir, "src/app.ts");
    expect(mod.exists).toBe(true);
    expect(mod.binary).toBe(false);
    expect(mod.content).toContain("export const a = 10;");
    expect(mod.diff).toContain("-export const a = 1;");
    expect(mod.diff).toContain("+export const a = 10;");

    const untracked = await readWorkspaceFile(repoDir, "src/new.ts");
    expect(untracked.status).toBe("untracked");
    expect(untracked.diff).toContain("+export const hello = 'world';");
  });

  it("detects binary files and enforces 200 KB truncation cap", async () => {
    fs.writeFileSync(path.join(repoDir, "src/bin.dat"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
    const bin = await readWorkspaceFile(repoDir, "src/bin.dat");
    expect(bin.binary).toBe(true);
    expect(bin.content).toBeNull();

    const huge = "x".repeat(WORKSPACE_MAX_BYTES + 4096);
    fs.writeFileSync(path.join(repoDir, "src/huge.txt"), huge);
    const readHuge = await readWorkspaceFile(repoDir, "src/huge.txt");
    expect(readHuge.truncated).toBe(true);
    expect(Buffer.byteLength(readHuge.content ?? "", "utf8")).toBeLessThanOrEqual(WORKSPACE_MAX_BYTES);
  });
});
