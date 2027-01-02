import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { agentTasks } from "../src/db/schema.js";
import { makeApp, setupAdmin } from "./helpers.js";
import { resolveLocalWorkspace, listWorkspaceChanges, listWorkspaceTree, readWorkspaceFile, resolveWorkspaceFilePath, WORKSPACE_MAX_BYTES } from "../src/agent-workspace.js";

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
    for (const file of [".env", "src/.env.local", ".ssh/id_ed25519", "src/.git/config", "private.pem"]) {
      expect(() => resolveWorkspaceFilePath(repoDir, file)).toThrow();
    }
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

  it("shows latest commit files and diffs when working tree is clean on develop/main, and supports historical commit diffs", async () => {
    const firstSha = git("rev-parse", "--short", "HEAD").trim();
    // Commit a second change so working tree is completely clean
    fs.writeFileSync(path.join(repoDir, "src/app.ts"), "export const a = 42;\nexport const b = 2;\n");
    fs.writeFileSync(path.join(repoDir, "src/added.ts"), "export const added = true;\n");
    git("add", ".");
    git("commit", "-m", "feat: update app and add module");
    const secondSha = git("rev-parse", "--short", "HEAD").trim();

    // Commit a third change touching only a different file
    fs.writeFileSync(path.join(repoDir, "src/other.ts"), "export const other = 1;\n");
    git("add", ".");
    git("commit", "-m", "chore: add other file");
    const thirdSha = git("rev-parse", "--short", "HEAD").trim();

    // 1. Default clean workspace falls back to latest commit (HEAD)
    const cleanChanges = await listWorkspaceChanges(repoDir);
    expect(cleanChanges.available).toBe(true);
    expect(cleanChanges.hasUncommitted).toBe(false);
    expect(cleanChanges.diffMode).toBe("commit");
    expect(cleanChanges.resolvedCommit).toMatchObject({ id: thirdSha, title: "chore: add other file" });
    expect(cleanChanges.files).toEqual([expect.objectContaining({ path: "src/other.ts", status: "added", additions: 1, deletions: 0 })]);
    expect(cleanChanges.commits.map((c) => c.id)).toEqual([thirdSha, secondSha, firstSha]);

    // 2. Reading a file from HEAD returns its commit diff + diffCommit
    const latestFile = await readWorkspaceFile(repoDir, "src/other.ts");
    expect(latestFile.diff).toContain("+export const other = 1;");
    expect(latestFile.diffCommit).toMatchObject({ id: thirdSha, title: "chore: add other file" });

    // 3. Reading an older file not touched in HEAD still shows the latest commit that modified it
    const olderFile = await readWorkspaceFile(repoDir, "src/app.ts");
    expect(olderFile.diff).toContain("-export const a = 1;");
    expect(olderFile.diff).toContain("+export const a = 42;");
    expect(olderFile.diffCommit).toMatchObject({ id: secondSha, title: "feat: update app and add module" });

    // 4. Explicitly selecting a historical commit returns that commit's files and diff
    const histChanges = await listWorkspaceChanges(repoDir, { commit: secondSha });
    expect(histChanges.diffMode).toBe("commit");
    expect(histChanges.resolvedCommit).toMatchObject({ id: secondSha });
    expect(histChanges.files).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: "src/app.ts", status: "modified", additions: 1, deletions: 1 }),
        expect.objectContaining({ path: "src/added.ts", status: "added", additions: 1, deletions: 0 }),
      ]),
    );
    const histFile = await readWorkspaceFile(repoDir, "src/app.ts", { commit: secondSha });
    expect(histFile.diff).toContain("+export const a = 42;");
    expect(histFile.diffCommit).toMatchObject({ id: secondSha });

    // 5. Completed task preferring its associated commit over a newer HEAD commit
    const taskChanges = await listWorkspaceChanges(repoDir, {
      fallbackCommits: [{ id: secondSha, title: "feat: update app and add module" }],
      preferFallbackCommit: true,
    });
    expect(taskChanges.diffMode).toBe("commit");
    expect(taskChanges.resolvedCommit).toMatchObject({ id: secondSha });
    expect(taskChanges.files.map((f) => f.path).sort()).toEqual(["src/added.ts", "src/app.ts"]);
  });

  it("shows commits from other refs when browsing a project repository", async () => {
    const head = git("rev-parse", "HEAD").trim();
    git("checkout", "-b", "agent/project-work");
    fs.writeFileSync(path.join(repoDir, "src/app.ts"), "export const a = 99;\n");
    git("commit", "-am", "project branch");
    const commit = git("rev-parse", "--short", "HEAD").trim();
    git("checkout", "--detach", head);

    const changes = await listWorkspaceChanges(repoDir, { projectHistory: true, commit });
    expect(changes.commits).toContainEqual({ id: commit, title: "project branch" });
    expect(changes.files).toEqual([expect.objectContaining({ path: "src/app.ts", status: "modified" })]);
  });

  it("lists the 101st project commit and opens its diff through the workspace API", async () => {
    const oldest = git("rev-parse", "--short", "HEAD").trim();
    git("remote", "add", "origin", "https://github.com/owner/app.git");
    for (let n = 0; n < 100; n++) git("commit", "--allow-empty", "-m", `Commit ${n + 1}`);

    const cwd = process.cwd();
    process.chdir(repoDir);
    const app = await makeApp();
    try {
      const admin = await setupAdmin(app);
      const { workspace } = (await admin.post("/api/workspaces", { name: "Team" })).json();
      const base = `/api/spaces/${workspace.id}/agents`;
      const { project } = (await admin.post(`${base}/projects`, { name: "App", repository: "owner/app" })).json();
      const query = `projectId=${project.id}&repository=owner%2Fapp&history=1`;
      const first = (await admin.get(`${base}/chats/new/files?${query}`)).json();
      expect(first.commits).toHaveLength(100);
      expect(first.commits.map((commit: { id: string }) => commit.id)).not.toContain(oldest);
      expect(first.nextHistoryOffset).toBe(100);
      const next = (await admin.get(`${base}/chats/new/files?${query}&historyOffset=${first.nextHistoryOffset}`)).json();
      expect(next.commits).toEqual([{ id: oldest, title: "init" }]);
      expect(next.nextHistoryOffset).toBeUndefined();
      const selected = (await admin.get(`${base}/chats/new/files?${query}&commit=${oldest}`)).json();
      expect(selected.resolvedCommit?.id).toBe(oldest);
      expect(selected.files).toEqual([expect.objectContaining({ path: "src/app.ts", status: "added" })]);
      const diff = (await admin.get(`${base}/chats/new/file?${query}&commit=${oldest}&path=src%2Fapp.ts`)).json();
      expect(diff.file.diff).toContain("+export const a = 1;");
    } finally {
      process.chdir(cwd);
      await app.close();
    }
  }, 30_000);

  it("shows combined branch diff when on a feature branch ahead of develop with clean working tree", async () => {
    git("checkout", "-b", "develop");
    git("checkout", "-b", "agent/test-branch");
    fs.writeFileSync(path.join(repoDir, "src/app.ts"), "export const a = 99;\nexport const b = 2;\n");
    git("add", ".");
    git("commit", "-m", "feat: branch change");

    const branchChanges = await listWorkspaceChanges(repoDir);
    expect(branchChanges.branch).toBe("agent/test-branch");
    expect(branchChanges.hasUncommitted).toBe(false);
    expect(branchChanges.diffMode).toBe("branch");
    expect(branchChanges.resolvedCommit).toBeNull();
    expect(branchChanges.files).toEqual([expect.objectContaining({ path: "src/app.ts", status: "modified", additions: 1, deletions: 1 })]);
  });
});

it("reads the asked repository and does not fall back to another checkout", async () => {
  git("remote", "add", "origin", "https://github.com/owner/app.git");
  const asked = { chat: true, spaceId: "s", projectId: null, worktree: repoDir } as const;
  expect(await resolveLocalWorkspace({} as never, { ...asked, repository: "owner/paper" })).toBeNull();
  expect(fs.realpathSync((await resolveLocalWorkspace({} as never, { ...asked, repository: "owner/app" }))!)).toBe(fs.realpathSync(repoDir));
});

it("opens each project repository through the workspace API and stays empty when it is missing", async () => {
  git("remote", "add", "origin", "https://github.com/owner/app.git");
  const cwd = process.cwd();
  process.chdir(repoDir);
  const app = await makeApp();
  try {
    const admin = await setupAdmin(app);
    const { workspace } = (await admin.post("/api/workspaces", { name: "Team" })).json();
    const base = `/api/spaces/${workspace.id}/agents`;
    const { project } = (await admin.post(`${base}/projects`, { name: "App", repositories: ["owner/app", "owner/paper"] })).json();
    const query = `projectId=${project.id}&history=1`;
    const own = (await admin.get(`${base}/chats/new/tree?${query}&repo=owner%2Fapp`)).json();
    expect(own.available).toBe(true);
    expect(own.files).toContain("src/app.ts");
    const missing = (await admin.get(`${base}/chats/new/tree?${query}&repo=owner%2Fpaper`)).json();
    expect(missing).toEqual({ available: false, files: [], truncated: false });
    const missingFiles = (await admin.get(`${base}/chats/new/files?${query}&repo=owner%2Fpaper`)).json();
    expect(missingFiles.available).toBe(false);
    expect(missingFiles.files).toEqual([]);
    expect((await admin.get(`${base}/chats/new/file?${query}&repo=owner%2Fpaper&path=src%2Fapp.ts`)).statusCode).toBe(404);
    expect((await admin.get(`${base}/chats/new/tree?${query}&repo=owner%2Fother`)).statusCode).toBe(400);
    const { task } = (await admin.post(`${base}/tasks`, { title: "Work", acceptanceCriteria: "- ok", projectId: project.id })).json();
    const taskTree = (await admin.get(`${base}/tasks/${task.id}/tree?repo=owner%2Fpaper`)).json();
    expect(taskTree.available).toBe(false);
    expect(taskTree.files).toEqual([]);
    expect((await admin.get(`${base}/tasks/${task.id}/tree?repo=owner%2Fapp`)).json().files).toContain("src/app.ts");
  } finally {
    process.chdir(cwd);
    await app.close();
  }
});

it("never borrows the server checkout for an unbound chat", async () => {
  const opts = { chat: true, spaceId: "s", projectId: "paper" };
  expect(await resolveLocalWorkspace({} as never, opts)).toBeNull();
  expect(await resolveLocalWorkspace({} as never, { ...opts, repository: repoDir })).toBeNull();
});

it("only attributes linked commits to a chat, even with unrelated local edits", async () => {
  const id = git("rev-parse", "HEAD").trim();
  expect((await listWorkspaceChanges(repoDir, { linkedOnly: true })).files).toEqual([]);
  fs.writeFileSync(path.join(repoDir, "other.txt"), "another conversation");
  expect((await listWorkspaceChanges(repoDir, { linkedOnly: true })).files).toEqual([]);
  const linked = await listWorkspaceChanges(repoDir, { linkedOnly: true, fallbackCommits: [{ id, title: "init" }] });
  expect(linked.files.map((f) => f.path)).toEqual(["src/app.ts"]);
  fs.writeFileSync(path.join(repoDir, "own.txt"), "this conversation");
  git("add", "own.txt");
  git("commit", "-m", "Own change", "-m", "Nootion-Chat: chat-one");
  const own = git("rev-parse", "HEAD").trim();
  git("add", "other.txt");
  git("commit", "-m", "Other change", "-m", "Nootion-Chat: chat-two");
  const other = git("rev-parse", "HEAD").trim();
  const scoped = await listWorkspaceChanges(repoDir, { linkedOnly: true, chatId: "chat-one" });
  expect(scoped.files.map((f) => f.path)).toEqual(["own.txt"]);
  expect(scoped.commits.map((c) => c.title)).toEqual(["Own change"]);
  expect((await listWorkspaceChanges(repoDir, { linkedOnly: true, chatId: "chat-one", commit: own })).files).toEqual(scoped.files);
  await expect(listWorkspaceChanges(repoDir, { linkedOnly: true, chatId: "chat-one", commit: other })).rejects.toMatchObject({ code: "commit_not_found" });
});

it("lists only a task's commits, and counts lines of untracked files", async () => {
  const first = git("rev-parse", "--short", "HEAD").trim();
  fs.writeFileSync(path.join(repoDir, "src/app.ts"), "export const a = 3;\nexport const b = 2;\n");
  git("add", ".");
  git("commit", "-m", "second");
  const second = git("rev-parse", "--short", "HEAD").trim();
  fs.writeFileSync(path.join(repoDir, "notes.txt"), "one\ntwo\n");
  const listed = await listWorkspaceChanges(repoDir, {
    taskCommitsOnly: true,
    fallbackCommits: [{ id: first, title: "init" }],
    commit: second,
  });
  expect(listed.commits.map((c) => c.id)).toEqual([first]);
  expect(listed.files.find((f) => f.path === "notes.txt")).toMatchObject({ status: "untracked", additions: 2, deletions: 0 });
  const opened = await listWorkspaceChanges(repoDir, {
    taskCommitsOnly: true,
    fallbackCommits: [
      { id: first, title: "init" },
      { id: second, title: "second" },
    ],
    commit: second,
  });
  expect(opened.commits.map((c) => c.id).sort()).toEqual([first, second].sort());
  expect(opened.diffMode).toBe("commit");
  expect(opened.files.find((f) => f.path === "src/app.ts")).toMatchObject({ additions: 1, deletions: 1 });
});

describe("the server's own checkout, for a chat of its project", () => {
  const cwd = process.cwd();
  afterEach(() => {
    process.chdir(cwd);
    vi.unstubAllEnvs();
  });

  it("is found from a folder inside it, though it belongs to another account", async () => {
    git("remote", "add", "origin", "https://github.com/owner/app.git");
    process.chdir(path.join(repoDir, "src"));
    vi.stubEnv("GIT_TEST_ASSUME_DIFFERENT_OWNER", "1");
    const opts = { chat: true, spaceId: "s", projectId: null, repository: "owner/app" };
    const root = await resolveLocalWorkspace({} as never, opts);
    expect(root).toBe(fs.realpathSync(repoDir));
    expect((await listWorkspaceTree(root)).files).toEqual(["src/app.ts"]);
    expect(await resolveLocalWorkspace({} as never, { ...opts, repository: "owner/paper" })).toBeNull();
  });

  it("is known behind a mirror by a commit of the project's tasks, and never given to another project", async () => {
    git("remote", "add", "origin", "git@mirror:someone/app.git");
    process.chdir(repoDir);
    const app = await makeApp();
    try {
      const admin = await setupAdmin(app);
      const spaceId = (await admin.post("/api/workspaces", { name: "Team" })).json().workspace.id as string;
      const url = `/api/spaces/${spaceId}/agents`;
      const project = async (name: string, repository: string) => (await admin.post(`${url}/projects`, { name, repository })).json().project.id as string;
      const [ours, other] = [await project("App", "owner/app"), await project("Paper", "owner/paper")];
      const find = (projectId: string, repository: string) => resolveLocalWorkspace(app, { chat: true, spaceId, projectId, repository });
      expect(await find(ours, "owner/app")).toBeNull();
      for (const projectId of [ours, other]) {
        const { task } = (await admin.post(`${url}/tasks`, { title: "Work", acceptanceCriteria: "- ok", projectId })).json();
        app.db
          .update(agentTasks)
          .set({ activity: { commits: [{ id: git("rev-parse", "--short", "HEAD").trim(), title: "init" }] } as never })
          .where(eq(agentTasks.id, task.id))
          .run();
      }
      expect(await find(ours, "owner/app")).toBe(fs.realpathSync(repoDir));
      expect(await find(other, "owner/paper")).toBeNull();
    } finally {
      await app.close();
    }
  });
});
