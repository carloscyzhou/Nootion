import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createSourceUpdater } from "../src/self-update.js";

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

/** A remote, the server's clone of it, and another clone that pushes a new commit. */
function repos() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nootion-self-update-"));
  const origin = path.join(dir, "origin.git");
  execFileSync("git", ["init", "--bare", "-b", "develop", origin]);
  const other = path.join(dir, "other");
  execFileSync("git", ["clone", "-q", origin, other]);
  for (const [k, v] of [
    ["user.email", "t@example.com"],
    ["user.name", "T"],
  ])
    git(other, "config", k, v);
  git(other, "checkout", "-q", "-b", "develop");
  fs.writeFileSync(path.join(other, "a.txt"), "1");
  git(other, "add", ".");
  git(other, "commit", "-q", "-m", "First");
  git(other, "push", "-q", "origin", "develop");
  const server = path.join(dir, "server");
  execFileSync("git", ["clone", "-q", "-b", "develop", origin, server]);
  const push = (msg: string) => {
    fs.writeFileSync(path.join(other, "a.txt"), msg);
    git(other, "commit", "-qam", msg);
    git(other, "push", "-q", "origin", "develop");
  };
  return { server, push };
}

const until = async (check: () => Promise<boolean>) => {
  for (let i = 0; i < 100 && !(await check()); i++) await new Promise((r) => setTimeout(r, 50));
};

const ok: [string, string[]] = ["node", ["-e", ""]];
// Fails on the new commit only, so that the previous one builds again.
const broken: [string, string[]] = ["node", ["-e", "process.exit(require('fs').readFileSync('a.txt','utf8')==='Second'?3:0)"]];

describe("updating from a git checkout", () => {
  it("is not offered outside one", async () => {
    expect(await createSourceUpdater({ root: null }).status()).toBeNull();
  });

  it("pulls, builds and stops; a failed build puts the previous commit back", async () => {
    const { server, push } = repos();
    const first = git(server, "rev-parse", "HEAD");
    push("Second");

    const failing = createSourceUpdater({ root: server, install: ok, build: broken, exit: () => {} });
    const s = await failing.status(true);
    expect(s).toMatchObject({ branch: "develop", behind: 1, dirty: false, state: "idle", fetchError: null });
    expect(s!.commits.map((c) => c.subject)).toEqual(["Second"]);
    expect(await failing.start()).toBe(true);
    await until(async () => (await failing.status())!.state === "failed");
    const failed = (await failing.status())!;
    expect(failed.error).toContain("exit code 3");
    expect(git(server, "rev-parse", "HEAD")).toBe(first);
    expect(failed.log.join("\n")).toContain("Back to the previous version.");

    let exited = false;
    const working = createSourceUpdater({ root: server, install: ok, build: ok, exit: () => (exited = true) });
    expect(await working.start()).toBe(true);
    await until(async () => exited);
    expect(exited).toBe(true);
    expect((await working.status())!.state).toBe("restarting");
    expect(fs.readFileSync(path.join(server, "a.txt"), "utf8")).toBe("Second");
    // Nothing more to pull.
    expect(await createSourceUpdater({ root: server, install: ok, build: ok }).start()).toBe(false);
  });

  it("leaves a checkout changed by hand alone", async () => {
    const { server, push } = repos();
    push("Second");
    fs.writeFileSync(path.join(server, "a.txt"), "edited");
    const u = createSourceUpdater({ root: server, install: ok, build: ok, exit: () => {} });
    expect(await u.status(true)).toMatchObject({ dirty: true, behind: 1 });
    expect(await u.start()).toBe(false);
  });

  it("puts changes made by hand aside when asked, and gives them back if the update fails", async () => {
    const { server, push } = repos();
    push("Second");
    fs.writeFileSync(path.join(server, "a.txt"), "edited");
    const failing = createSourceUpdater({ root: server, install: ok, build: broken, exit: () => {} });
    expect((await failing.status(true))!.changed).toEqual(["a.txt"]);
    expect(await failing.start({ stash: true })).toBe(true);
    await until(async () => (await failing.status())!.state === "failed");
    expect(fs.readFileSync(path.join(server, "a.txt"), "utf8")).toBe("edited");

    let exited = false;
    const working = createSourceUpdater({ root: server, install: ok, build: ok, exit: () => (exited = true) });
    expect(await working.start({ stash: true })).toBe(true);
    await until(async () => exited);
    expect(fs.readFileSync(path.join(server, "a.txt"), "utf8")).toBe("Second");
    expect(git(server, "stash", "list")).toContain("Before Nootion's update");
  });

  it("builds with what production leaves out, on a commit checked out by itself", async () => {
    const { server, push } = repos();
    push("Second");
    git(server, "checkout", "-q", "--detach");
    const saved = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      const strict: [string, string[]] = ["node", ["-e", "process.exit(process.env.NODE_ENV || process.env.CI !== 'true' ? 4 : 0)"]];
      const u = createSourceUpdater({ root: server, install: strict, build: ok, exit: () => {} });
      expect(await u.status(true)).toMatchObject({ branch: "develop", behind: 1 });
      expect(await u.start()).toBe(true);
      await until(async () => (await u.status())!.state !== "running");
      expect((await u.status())!).toMatchObject({ state: "restarting", behind: 0 });
    } finally {
      process.env.NODE_ENV = saved;
    }
  });
});
