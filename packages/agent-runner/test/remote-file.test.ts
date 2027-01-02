import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readRemoteFile } from "../src/remote-file.js";
import { execFileSync } from "node:child_process";
import { checkCliGate } from "../src/cli-gate.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("remote file read", () => {
  it("reads an isolated account runner.log and refuses credentials", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "nootion-remote-"));
    dirs.push(home);
    const log = path.join(home, ".nootion", "accounts", "grok-build", "runner.log");
    fs.mkdirSync(path.dirname(log), { recursive: true });
    fs.writeFileSync(log, "cancelled\n");
    fs.writeFileSync(path.join(home, ".nootion", "accounts", "grok-build", "agents.json"), "{\"token\":\"secret\"}");
    expect(readRemoteFile(log, home).content).toBe("cancelled\n");
    expect(() => readRemoteFile(path.join(home, ".nootion", "accounts", "grok-build", "agents.json"), home)).toThrow(/outside/);
  });

  it("re-anchors a path from another checkout onto this computer's repo", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "nootion-remote-"));
    dirs.push(home);
    const repo = path.join(home, ".nootion", "accounts", "grok-build", "repos", "Nootion");
    fs.mkdirSync(path.join(repo, "packages", "agent-runner", "src"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".git"), "gitdir: .\n");
    fs.writeFileSync(path.join(repo, "packages", "agent-runner", "src", "clis.ts"), "export {};\n");
    fs.mkdirSync(path.join(home, ".nootion", "accounts", "grok-build"), { recursive: true });
    fs.writeFileSync(
      path.join(home, ".nootion", "accounts", "grok-build", "projects.json"),
      JSON.stringify({ "*": repo }),
    );
    // listAccounts reads accounts.json; without it the repos folder scan still finds the checkout.
    fs.writeFileSync(
      path.join(home, ".nootion", "accounts.json"),
      JSON.stringify({
        version: 1,
        accounts: {
          "grok-build": {
            accountId: "grok-build",
            dataDir: path.join(home, ".nootion", "accounts", "grok-build"),
            defaultRepoDir: repo,
          },
        },
      }),
    );
    const remote = "/Users/other/.nootion/accounts/codex/repos/Nootion/packages/agent-runner/src/clis.ts";
    expect(readRemoteFile(remote, home).content).toBe("export {};\n");
    fs.rmSync(path.join(repo, ".git"));
    execFileSync("git", ["init"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["remote", "add", "origin", "https://github.com/owner/app.git"], { cwd: repo, stdio: "ignore" });
    expect(readRemoteFile(remote, home, "owner/missing").exists).toBe(false);
    expect(readRemoteFile(remote, home, "owner/app").content).toBe("export {};\n");
  });
});

describe("cli gate", () => {
  it("requires Grok work to approve unattended and stream steps", () => {
    const issues = checkCliGate(os.tmpdir()).filter((issue) => issue.kind === "grok-build" && issue.level === "error");
    expect(issues).toEqual([]);
  });
});
