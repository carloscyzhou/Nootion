import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { filesTouched } from "../src/worktree.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nootion-commits-"));
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

it("lists the task's own commits, not those a merge or a fast-forward of develop brought in", () => {
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", ...args], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const commit = (name: string) => {
    fs.writeFileSync(path.join(dir, name), name);
    git("add", ".");
    git("commit", "-q", "-m", name);
  };
  git("init", "-q", "-b", "develop");
  commit("base");
  const base = git("rev-parse", "HEAD");
  git("checkout", "-q", "-b", "task");
  git("checkout", "-q", "develop");
  commit("other-1");
  git("checkout", "-q", "task");
  git("merge", "develop");
  commit("mine-1");
  git("checkout", "-q", "develop");
  commit("other-2");
  git("checkout", "-q", "task");
  git("merge", "--no-edit", "develop");
  commit("mine-2");
  expect(filesTouched(dir, base)!.commits.map((c) => c.title)).toEqual(["mine-2", "mine-1"]);
});
