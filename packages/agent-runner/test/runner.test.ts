import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { AgentRunner } from "../src/runner.js";
import type { AgentContextPack } from "@nootion/shared";
import { chooseProject } from "../src/projects.js";
import { launchAgent, systemdUnit, trimLog, withCron } from "../src/service.js";
import {
  askPlan,
  buildAgentPrompt,
  buildAnswerInvocation,
  buildAnswerPrompt,
  buildCliInvocation,
  classifyCliFailure,
  cliEnv,
  formatProbeCommand,
  speak,
  formatResult,
  inspectWorktreeChanges,
  isPathInsideWorktree,
  isQuotaProbeDisabled,
  markSubmitted,
  mergeSubmitted,
  mergeTarget,
  movedSection,
  nextTry,
  parseCliUsageAndOutput,
  parseQuestion,
  prepareDirectRepo,
  prepareTaskWorktree,
  reuseDependencies,
  quotaIn,
  removeTaskWorktree,
  sanitizeProbeOutput,
  validateCommandPolicy,
  WorkMissingError,
} from "../src/index.js";

const sampleContextPack: AgentContextPack = {
  securityBoundary: "SECURITY BOUNDARY",
  rules: "",
  generatedAt: new Date().toISOString(),
  task: {
    id: "11111111-2222-3333-4444-555555555555",
    spaceId: "space-1",
    ownerUserId: "user-1",
    ownerName: "Anna",
    openQuestion: null,
    invited: [],
    waitsFor: null,
    resumesAt: null,
    project: null,
    title: "Export page to Markdown",
    description: "Implement markdown export endpoint.",
    status: "in_progress",
    assigneeAgentIds: [],
    assigneeAgentId: "agent-1",
    assigneeName: "codex-1",
    reviewerAgentId: null,
    reviewerName: null,
    steps: [],
    activity: null,
    lastSubmittedByAgentId: null,
    pendingHandoffToAgentId: null,
    pendingHandoffToName: null,
    createdByType: "agent",
    createdById: "lead-1",
    createdByName: "claude-lead",
    parentTaskId: null,
    relatedPageIds: [],
    files: [],
    resultFiles: [],
    requiredCapabilities: ["backend"],
    acceptanceCriteria: "- [ ] Exports clean CommonMark\n- [ ] Passes unit tests",
    dependsOn: [],
    branch: "agent/codex-1/task-11111111",
    worktree: "/tmp/wt",
    prUrl: null,
    testResult: null,
    resultSummary: null,
    progressNote: null,
    progressPercent: 20,
    blockedReason: null,
    handoffNote: null,
    priority: "high",
    deadline: null,
    attemptCount: 0,
    maxAttempts: 3,
    tokensUsed: 0,
    costCentsUsed: 0,
    tokenBudget: null,
    usageBy: [],
    tokenBudgetBy: null,
    messageCount: 0,
    version: 1,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    claimedAt: new Date().toISOString(),
    finishedAt: null,
    handoff: null,
    paused: null,
    skipReview: false,
    model: "",
    effort: "",
    ran: null,
    dispatchNote: null,
  },
  dependencies: [],
  relatedPages: [],
  discussionSummary: {
    totalMessages: 0,
    maxRoundsSeen: 0,
    maxThreadRounds: 10,
    latestReviewFeedback: null,
    openQuestions: [],
    recentMessages: [],
  },
};

describe("@nootion/agent-runner security, CLI adapters, and git worktree isolation", () => {
  it("blocks dangerous commands and protected branch pushes, and flags unknown binaries for human approval", () => {
    expect(validateCommandPolicy("rm -rf /")).toMatchObject({ allowed: false, needsHumanApproval: false });
    expect(validateCommandPolicy("git push --force origin feat")).toMatchObject({ allowed: false, needsHumanApproval: false });
    expect(validateCommandPolicy("git push origin main")).toMatchObject({ allowed: false, needsHumanApproval: false });
    expect(validateCommandPolicy("sqlite3 app.db 'DROP TABLE pages'")).toMatchObject({
      allowed: false,
      needsHumanApproval: false,
    });
    expect(validateCommandPolicy("terraform apply")).toMatchObject({
      allowed: false,
      needsHumanApproval: true,
    });
    expect(validateCommandPolicy("pnpm test")).toEqual({ allowed: true, needsHumanApproval: false });
    expect(validateCommandPolicy("git checkout -b agent/codex-1/task-1")).toEqual({ allowed: true, needsHumanApproval: false });
  });

  it("confines file paths strictly inside the assigned git worktree", () => {
    expect(isPathInsideWorktree("/tmp/wt/agent-1", "src/index.ts")).toBe(true);
    expect(isPathInsideWorktree("/tmp/wt/agent-1", "../other-agent/secret.txt")).toBe(false);
    expect(isPathInsideWorktree("/tmp/wt/agent-1", "/etc/passwd")).toBe(false);
  });

  it("builds headless CLI invocations for Codex, Claude Code, and Antigravity (agy) and parses usage", () => {
    const prompt = buildAgentPrompt({
      kind: "codex",
      mode: "implement",
      worktreePath: "/tmp/wt",
      branch: "agent/codex-1/task-1",
      mcpUrl: "http://localhost:3000/mcp",
      agentToken: "nta_secret",
      contextPack: { ...sampleContextPack, discussionSummary: {
        ...sampleContextPack.discussionSummary,
        recentMessages: [{ kind: "answer", senderName: "Carlos", body: "Only send this once", answerTo: "Which option?" }] as never,
      } },
    });
    expect(prompt).toContain("Which option?");
    expect(prompt.split("Only send this once")).toHaveLength(2);
    expect(prompt).toContain("SECURITY BOUNDARY");
    expect(prompt).toContain("Export page to Markdown");

    const codexSpec = buildCliInvocation(
      {
        kind: "codex",
        mode: "implement",
        worktreePath: "/tmp/wt",
        branch: "agent/codex-1/task-1",
        mcpUrl: "http://localhost:3000/mcp",
        agentToken: "nta_secret",
        contextPack: sampleContextPack,
      },
      prompt,
    );
    expect(codexSpec.binary).toBe("codex");
    // Nootion's MCP server with this agent's own token, whatever is in config.toml; the token itself isn't in the arguments.
    expect(codexSpec.args.slice(0, 9)).toEqual([
      ...["-c", 'mcp_servers.nootion-agent.url="http://localhost:3000/mcp"'],
      ...["-c", 'mcp_servers.nootion-agent.bearer_token_env_var="NOOTION_AGENT_TOKEN"'],
      ...["-c", "mcp_servers.nootion-agent.http_headers={}"],
      ...["exec", "--cd", "/tmp/wt"],
    ]);
    expect(codexSpec.args.join(" ")).not.toContain("nta_secret");
    expect(codexSpec.env).toMatchObject({ NOOTION_AGENT_TOKEN: "nta_secret" });
    const without = { kind: "codex", mode: "implement", worktreePath: "/tmp/wt", branch: "b", mcpUrl: "u", agentToken: "t", contextPack: sampleContextPack, mcpProblem: "HTTP 502" } as const;
    for (const session of [undefined, "session-1"]) expect(buildCliInvocation(without, "Go on", session).args.at(-1)).toContain("Reason: HTTP 502");

    const claudeSpec = buildCliInvocation(
      {
        kind: "claude-code",
        mode: "implement",
        worktreePath: "/tmp/wt",
        branch: "agent/claude-1/task-1",
        mcpUrl: "http://localhost:3000/mcp",
        agentToken: "nta_secret",
        contextPack: sampleContextPack,
      },
      prompt,
    );
    expect(claudeSpec.binary).toBe("claude");
    expect(claudeSpec.args[0]).toBe("-p");
    expect(claudeSpec.args).toContain("--allowedTools");

    const agySpec = buildCliInvocation(
      {
        kind: "antigravity",
        mode: "review",
        worktreePath: "/tmp/wt",
        branch: "agent/agy-1/task-1",
        mcpUrl: "http://localhost:3000/mcp",
        agentToken: "nta_secret",
        contextPack: sampleContextPack,
      },
      prompt,
    );
    expect(agySpec.binary).toBe("agy");
    // Refused every tool otherwise; answering a message changes nothing, and stays without it.
    expect(agySpec.args).toEqual(["-p", prompt, "--dangerously-skip-permissions", "--output-format", "stream-json"]);
    expect(buildAnswerInvocation("antigravity", "/tmp/wt", prompt).args).toEqual(["-p", prompt, "--output-format", "stream-json"]);

    const parsed = parseCliUsageAndOutput(
      JSON.stringify({
        result: 'Reviewed diff carefully.\n{"verdict":"approve","comment":"Clean implementation and passing tests."}',
        usage: { input_tokens: 1200, output_tokens: 350 },
        total_cost_usd: 0.04,
      }),
    );
    expect(parsed.tokensUsed).toBe(1550);
    expect(parsed.costCentsUsed).toBe(4);
    expect(parsed.reviewVerdict).toBe("approve");
    expect(parsed.reviewComment).toBe("Clean implementation and passing tests.");

    // Braces inside the comment don't cut the verdict short.
    const comment = "Wildcard `[\\w-]{1,24}` swallows it; use `${name}` instead.";
    const braces = parseCliUsageAndOutput(JSON.stringify({ result: `Not yet.\n\`\`\`json\n${JSON.stringify({ verdict: "request_changes", comment })}\n\`\`\`\nDone {x}.` }));
    expect(braces.reviewVerdict).toBe("request_changes");
    expect(braces.reviewComment).toBe(comment);
    expect(parseCliUsageAndOutput(JSON.stringify({ result: '{"verdict":"approve", oops}' })).reviewVerdict).toBeUndefined();
  });

  it("shares only compatible external dependencies and remaps workspace packages", () => {
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "nootion-deps-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repoDir });
    try {
      git("init", "-b", "main");
      fs.mkdirSync(path.join(repoDir, "pkg"));
      for (const name of ["package.json", "pkg/package.json", "pnpm-lock.yaml"]) fs.writeFileSync(path.join(repoDir, name), "{}");
      fs.writeFileSync(path.join(repoDir, ".gitignore"), "node_modules/\n.nootion-worktrees/\n");
      git("add", ".");
      git("-c", "user.name=test", "-c", "user.email=test@example.org", "commit", "-m", "init");
      const modules = path.join(repoDir, "node_modules");
      fs.mkdirSync(path.join(modules, ".pnpm/ext"), { recursive: true });
      fs.writeFileSync(path.join(modules, ".pnpm/lock.yaml"), "{}");
      fs.symlinkSync(".pnpm/ext", path.join(modules, "ext"), "dir");
      fs.symlinkSync("../pkg", path.join(modules, "local"), "dir");
      const tree = (taskId: string) => prepareTaskWorktree({ repoDir, agentName: "test", taskId }).worktreePath;
      const first = tree("first");
      expect(fs.realpathSync(path.join(first, "node_modules/ext"))).toBe(fs.realpathSync(path.join(modules, "ext")));
      expect(fs.realpathSync(path.join(first, "node_modules/local"))).toBe(fs.realpathSync(path.join(first, "pkg")));
      fs.writeFileSync(path.join(repoDir, "pnpm-lock.yaml"), "changed");
      const next = tree("second");
      expect(fs.existsSync(path.join(next, "node_modules"))).toBe(false);
      fs.writeFileSync(path.join(repoDir, "pnpm-lock.yaml"), "{}");
      fs.mkdirSync(path.join(next, "node_modules"));
      reuseDependencies(repoDir, next);
      expect(fs.existsSync(path.join(next, "node_modules/ext"))).toBe(false);
    } finally {
      fs.rmSync(repoDir, { force: true, recursive: true });
    }
  });

  it("creates isolated git worktrees and branches per task and inspects changed files cleanly", () => {
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "nootion-wt-test-"));
    execFileSync("git", ["init", "-b", "main"], { cwd: repoDir });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, "README.md"), "# Demo\n");
    execFileSync("git", ["add", "."], { cwd: repoDir });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir });

    const direct = prepareDirectRepo(repoDir);
    expect(direct.branch).toBe("main");
    expect(direct.worktreePath).toBe(path.resolve(repoDir));
    expect(direct.baseCommit).toMatch(/^[0-9a-f]{40}$/);
    expect(execFileSync("git", ["branch", "--list"], { cwd: repoDir, encoding: "utf8" }).trim()).toBe("* main");

    expect(() =>
      prepareTaskWorktree({
        repoDir,
        agentName: "codex-1",
        taskId: "task-abc",
        existingBranch: "main",
      }),
    ).toThrow(/protected branch/);

    const wt1 = prepareTaskWorktree({ repoDir, agentName: "codex-1", taskId: "task-11111111" });
    const wt2 = prepareTaskWorktree({ repoDir, agentName: "agy-1", taskId: "task-22222222" });
    expect(wt1.branch).not.toBe(wt2.branch);
    expect(wt1.worktreePath).not.toBe(wt2.worktreePath);

    fs.writeFileSync(path.join(wt1.worktreePath, "export.ts"), "export const md = () => '';\n");
    execFileSync("git", ["add", "export.ts"], { cwd: wt1.worktreePath });
    execFileSync("git", ["commit", "-m", "add export"], { cwd: wt1.worktreePath });

    const info = inspectWorktreeChanges(wt1.worktreePath, wt1.baseCommit);
    expect(info.branch).toBe(wt1.branch);
    expect(info.changedFiles).toEqual(["export.ts"]);

    // What it said, and the files: nothing of the machinery.
    speak("en");
    expect(formatResult({ said: "Added Markdown export helper.", changedFiles: info.changedFiles })).toBe(
      "Added Markdown export helper.\n\n**Files changed**\n- `export.ts`",
    );
    speak("zh");
    expect(formatResult({ said: "", changedFiles: ["a", "b"] })).toMatch(/^改了 2 个文件。/);
    expect(formatResult({ said: "查过了，不用改。", changedFiles: [] })).toBe("查过了，不用改。");
    speak("en");

    removeTaskWorktree(repoDir, wt1.worktreePath);
    removeTaskWorktree(repoDir, wt2.worktreePath);
  });

  it("starts from the branch chosen, and merges into it what was submitted, not what came after, nor over a conflict", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nootion-merge-test-"));
    const repoDir = path.join(root, "repo");
    const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    const commit = (cwd: string, file: string, text: string) => {
      fs.writeFileSync(path.join(cwd, file), text);
      git(cwd, "add", file);
      git(cwd, "commit", "-m", `${file}: ${text}`);
    };
    try {
      git(root, "init", "--bare", "-b", "develop", "origin.git");
      git(root, "init", "-b", "main", "repo");
      git(repoDir, "config", "user.email", "test@example.com");
      git(repoDir, "config", "user.name", "Test");
      commit(repoDir, "a.txt", "one");
      git(repoDir, "remote", "add", "origin", path.join(root, "origin.git"));
      git(repoDir, "push", "origin", "main:develop");
      commit(repoDir, "local.txt", "never pushed");
      expect(mergeTarget(repoDir)).toBeNull();
      git(repoDir, "config", "nootion.mergeInto", "develop");
      expect(mergeTarget(repoDir)).toBe("develop");
      const onDevelop = (file: string) => git(root, "--git-dir=origin.git", "show", `develop:${file}`);

      const one = prepareTaskWorktree({ repoDir, agentName: "a", taskId: "task-1" });
      const two = prepareTaskWorktree({ repoDir, agentName: "a", taskId: "task-2" });
      expect(fs.existsSync(path.join(one.worktreePath, "local.txt"))).toBe(false);
      // Never submitted with the setting on: left alone.
      expect(mergeSubmitted(repoDir, "task-1", "develop")).toBeNull();

      commit(one.worktreePath, "a.txt", "two");
      markSubmitted(one.worktreePath, "task-1");
      commit(one.worktreePath, "a.txt", "after");
      commit(two.worktreePath, "a.txt", "other");
      markSubmitted(two.worktreePath, "task-2");

      expect(mergeSubmitted(repoDir, "task-1", "develop")).toBe(git(root, "--git-dir=origin.git", "rev-parse", "develop"));
      expect(onDevelop("a.txt")).toBe("two");
      expect(mergeSubmitted(repoDir, "task-1", "develop")).toBeNull();

      expect(() => mergeSubmitted(repoDir, "task-2", "develop")).toThrow();
      expect(onDevelop("a.txt")).toBe("two");
      expect(git(repoDir, "worktree", "list").split("\n")).toHaveLength(3);
      // Settled on the branch and submitted again, it goes in.
      git(two.worktreePath, "merge", "-X", "ours", "--no-edit", "origin/develop");
      expect(inspectWorktreeChanges(two.worktreePath, prepareTaskWorktree({ repoDir, agentName: "a", taskId: "task-2" }).baseCommit).changedFiles).toEqual([
        "a.txt",
      ]);
      markSubmitted(two.worktreePath, "task-2");
      expect(mergeSubmitted(repoDir, "task-2", "develop")).not.toBeNull();
      expect(onDevelop("a.txt")).toBe("other");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("brings what was changed meanwhile under work that goes on, so that it isn't put back", () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nootion-moved-test-")));
    const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    const commit = (cwd: string, file: string, text: string, message: string) => {
      fs.writeFileSync(path.join(cwd, file), text);
      git(cwd, "add", file);
      git(cwd, "commit", "-m", message);
    };
    try {
      git(root, "init", "--bare", "-b", "develop", "origin.git");
      git(root, "clone", "-q", "origin.git", "repo");
      const repoDir = path.join(root, "repo");
      git(repoDir, "config", "user.email", "test@example.com");
      git(repoDir, "config", "user.name", "Test");
      git(repoDir, "checkout", "-q", "-B", "develop");
      commit(repoDir, "settings.txt", "members", "base");
      git(repoDir, "push", "-q", "-u", "origin", "develop");
      // No nootion.mergeInto, as most repositories have it.
      const open = (taskId: string, touched?: string[]) => prepareTaskWorktree({ repoDir, agentName: "a", taskId, touched });
      const [merged, own, clash, left] = ["task-merged", "task-own", "task-clash", "task-left"].map((id) => open(id).worktreePath) as [string, string, string, string];
      commit(own, "own.txt", "own", "own work");
      commit(clash, "settings.txt", "members and more", "old idea");
      fs.writeFileSync(path.join(left, "settings.txt"), "half done");
      expect(open("task-own").moved).toBeUndefined();

      // The person took it out, and pushed from elsewhere: the repository here doesn't know yet.
      git(root, "clone", "-q", "origin.git", "person");
      const person = path.join(root, "person");
      git(person, "config", "user.email", "p@example.com");
      git(person, "config", "user.name", "P");
      commit(person, "other.txt", "x", "something else");
      commit(person, "settings.txt", "", "no members here");
      commit(person, "other.txt", "y", "something else again");
      git(person, "push", "-q", "origin", "develop");

      const again = open("task-merged", ["settings.txt"]);
      expect(again.moved).toMatchObject({ target: "develop", state: "merged" });
      expect(again.moved!.commits[0]).toContain("no members here");
      expect(again.moved!.commits).toHaveLength(3);
      expect(fs.readFileSync(path.join(merged, "settings.txt"), "utf8")).toBe("");
      expect(open("task-merged").moved).toBeUndefined();

      const mine = open("task-own");
      expect(mine.moved?.state).toBe("merged");
      expect(fs.readFileSync(path.join(own, "settings.txt"), "utf8")).toBe("");
      expect(inspectWorktreeChanges(own, mine.baseCommit).changedFiles).toEqual(["own.txt"]);

      // Nothing is settled or lost on its own: it is told.
      expect(open("task-clash").moved).toMatchObject({ state: "conflict", files: ["settings.txt"] });
      expect(git(clash, "status", "--porcelain")).toBe("");
      expect(open("task-left").moved?.state).toBe("uncommitted");
      expect(fs.readFileSync(path.join(left, "settings.txt"), "utf8")).toBe("half done");
      expect(movedSection(open("task-clash").moved!)).toMatch(/git merge origin\/develop.*settings\.txt[^]*no members here/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("goes on in another account's clone with all that was done, or says that it can't", () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nootion-handoff-test-")));
    const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    const write = (dir: string, file: string, text: string) => fs.writeFileSync(path.join(dir, file), text);
    const save = (dir: string, message: string) => {
      git(dir, "add", "-A");
      git(dir, "-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-m", message);
    };
    try {
      git(root, "init", "--bare", "-b", "develop", "origin.git");
      git(root, "clone", "-q", "origin.git", "one");
      const [one, two] = [path.join(root, "one"), path.join(root, "two")];
      git(one, "checkout", "-q", "-B", "develop");
      write(one, "a.txt", "1");
      write(one, "gone.txt", "1");
      save(one, "base");
      git(one, "push", "-q", "origin", "develop");
      git(root, "clone", "-q", "origin.git", "two");

      const first = prepareTaskWorktree({ repoDir: one, agentName: "wzx", taskId: "task-1" });
      write(first.worktreePath, "a.txt", "2");
      save(first.worktreePath, "work");
      write(first.worktreePath, "a.txt", "3");
      write(first.worktreePath, "new.txt", "n");
      fs.rmSync(path.join(first.worktreePath, "gone.txt"));
      const left = git(first.worktreePath, "status", "--porcelain");

      const handed = { repoDir: two, agentName: "zxt", taskId: "task-1", existingBranch: first.branch, hasWork: true };
      const check = (dir: string) => {
        expect(git(dir, "log", "--format=%s", "-1")).toBe("work");
        expect(git(dir, "status", "--porcelain")).toBe(left);
        expect(fs.readFileSync(path.join(dir, "a.txt"), "utf8")).toBe("3");
      };
      const next = prepareTaskWorktree({ ...handed, existingWorktree: first.worktreePath });
      expect(next.worktreePath).not.toBe(first.worktreePath);
      check(next.worktreePath);
      check(first.worktreePath);
      // Taken again, after a claim that failed.
      check(prepareTaskWorktree({ ...handed, existingWorktree: first.worktreePath }).worktreePath);

      // Begun anew from the main branch by mistake: put right. With work of its own, never overwritten.
      git(next.worktreePath, "reset", "-q", "--hard", "origin/develop");
      git(next.worktreePath, "clean", "-fdq");
      check(prepareTaskWorktree({ ...handed, existingWorktree: first.worktreePath }).worktreePath);
      git(next.worktreePath, "reset", "-q", "--hard", "origin/develop");
      git(next.worktreePath, "clean", "-fdq");
      write(next.worktreePath, "a.txt", "own");
      save(next.worktreePath, "own");
      expect(() => prepareTaskWorktree({ ...handed, existingWorktree: first.worktreePath })).toThrow(WorkMissingError);
      expect(git(next.worktreePath, "log", "--format=%s", "-1")).toBe("own");

      // Neither here nor pushed: no starting over. Once pushed, it is found.
      git(root, "clone", "-q", "origin.git", "three");
      const elsewhere = { ...handed, repoDir: path.join(root, "three"), existingWorktree: "/nowhere" };
      expect(() => prepareTaskWorktree(elsewhere)).toThrow(WorkMissingError);
      git(first.worktreePath, "push", "-q", "origin", first.branch);
      expect(git(prepareTaskWorktree(elsewhere).worktreePath, "log", "--format=%s", "-1")).toBe("work");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("asks for no folder: the repository chosen, a space's own, else a folder of its own", () => {
    // On macOS the temporary folder is a link, which git resolves.
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nootion-home-")));
    try {
      const own = path.join(home, "GitHub", "Nootion-Tasks");
      expect(chooseProject({ home })("space")).toBe(own);
      expect(fs.existsSync(path.join(home, "GitHub", ".git"))).toBe(false);
      expect(fs.existsSync(path.join(own, ".git"))).toBe(true);
      const code = path.join(home, "code");
      fs.mkdirSync(code);
      expect(() => chooseProject({ home, repo: code })).toThrow();
      execFileSync("git", ["init"], { cwd: code, stdio: "ignore" });
      expect(chooseProject({ home, repo: code, space: "s" })("s")).toBe(code);
      expect(chooseProject({ home })("other")).toBe(own);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("starts at login with paths and a PATH of any characters", () => {
    const plist = launchAgent("/Users/a & b", "/opt/node", "/bin:/x<y", {
      USER: "carlos",
      SHELL: "/bin/zsh",
      TMPDIR: "/tmp",
      NOOTION_DISABLE_QUOTA_PROBE: "1",
    });
    expect(plist).toContain("<string>/Users/a &amp; b/.nootion/runner.mjs</string>");
    expect(plist).toContain("/bin:/x&lt;y");
    expect(plist).toContain("<key>LimitLoadToSessionType</key><string>Aqua</string>");
    expect(plist).toContain("<key>HOME</key><string>/Users/a &amp; b</string>");
    expect(plist).toContain("<key>USER</key><string>carlos</string>");
    expect(plist).toContain("<key>NOOTION_DISABLE_QUOTA_PROBE</key><string>1</string>");
    expect(systemdUnit("/home/a b", "/opt/node", '/bin:/50%"')).toContain('Environment="PATH=/bin:/50%%\\""');
    expect(systemdUnit("/root", "/opt/node", "/bin", true)).toContain("WantedBy=multi-user.target");
  });

  it("strictly classifies CLI failures: unknown by default, signed_out/exhausted only on explicit evidence, and redacts secrets", async () => {
    const now = new Date("2026-12-29T09:00:00Z");

    // Empty output or generic failures never trigger signed_out / exhausted.
    const empty = classifyCliFailure({ command: "claude -p <prompt>", exitCode: 1, stdout: "", stderr: "", source: "probe", now });
    expect(empty.outcome).toBe("unknown");
    expect(empty.error).toBeNull();
    expect(empty.probe.basis).toContain("Empty output");

    const crash = classifyCliFailure({ command: "claude -p <prompt>", exitCode: 137, stdout: "", stderr: "Killed: 9", source: "probe", now });
    expect(crash.outcome).toBe("unknown");
    expect(crash.error).toBeNull();

    const okExit = classifyCliFailure({ command: "claude -p <prompt>", exitCode: 0, stdout: "Not logged in mentioned in docs", stderr: "", source: "probe", now });
    expect(okExit.outcome).toBe("unknown");
    expect(okExit.error).toBeNull();

    // Explicit Claude Code sign-out error.
    const claudeOut = classifyCliFailure({
      command: "claude -p <prompt> --output-format json",
      exitCode: 1,
      stdout: "",
      stderr: "Not logged in · Please run /login",
      source: "execution",
      now,
    });
    expect(claudeOut.outcome).toBe("signed_out");
    expect(claudeOut.error?.signedOut).toBe(true);
    expect(claudeOut.probe).toMatchObject({ outcome: "signed_out", exitCode: 1, command: "claude -p <prompt> --output-format json", at: now.toISOString() });

    // Explicit Antigravity OAuth sign-out error with secrets redacted.
    const agyOut = classifyCliFailure({
      command: "agy -p <prompt>",
      exitCode: 1,
      stdout: "Authentication required. Please visit the URL to log in:\nhttps://accounts.google.com/o/oauth2/auth?code_challenge=SECRET123&state=STATE456",
      stderr: "",
      source: "execution",
      now,
    });
    expect(agyOut.outcome).toBe("signed_out");
    expect(agyOut.error?.signedOut).toBe(true);
    expect(agyOut.probe.output).toContain("https://accounts.google.com/o/oauth2/auth?[REDACTED]");
    expect(agyOut.probe.output).not.toContain("SECRET123");
    expect(agyOut.probe.output).not.toContain("STATE456");

    // Explicit quota exhaustion.
    const quotaOut = classifyCliFailure({
      command: "claude -p <prompt>",
      exitCode: 1,
      stdout: "",
      stderr: "You've hit your usage limit · resets 3pm (UTC)",
      source: "execution",
      now,
    });
    expect(quotaOut.outcome).toBe("exhausted");
    expect(quotaOut.error?.signedOut).toBe(false);
    expect(quotaOut.error?.resetsAt).not.toBeNull();

    // Sanitizer and command formatter never leak tokens or prompts.
    expect(sanitizeProbeOutput("Bearer abc.def nta_secret123 sk-ant-xyz")).toBe("Bearer [REDACTED] nta_[REDACTED] sk-ant-[REDACTED]");
    expect(formatProbeCommand("claude", ["-p", "secret task prompt body", "--output-format", "json"])).toBe("claude -p <prompt> --output-format json");

    // cliEnv populates HOME/USER/SHELL/TMPDIR/PATH even from an empty base env.
    const env = cliEnv("/Users/carlos", { FOO: "1" }, {});
    expect(env.HOME).toBe("/Users/carlos");
    expect(env.TMPDIR).toBeTruthy();
    expect(env.PATH).toContain("/Users/carlos/.local/bin");
    expect(env.FOO).toBe("1");

    // askPlan only runs for antigravity, never for claude-code.
    await expect(askPlan("claude-code", "/nonexistent")).resolves.toBeUndefined();

    // Probe disable switch via env var and ~/.nootion/config.json.
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "nootion-cfg-"));
    try {
      expect(isQuotaProbeDisabled(home, {})).toBe(false);
      expect(isQuotaProbeDisabled(home, { NOOTION_DISABLE_QUOTA_PROBE: "1" })).toBe(true);
      fs.mkdirSync(path.join(home, ".nootion"), { recursive: true });
      fs.writeFileSync(path.join(home, ".nootion", "config.json"), JSON.stringify({ disableQuotaProbe: true }));
      expect(isQuotaProbeDisabled(home, {})).toBe(true);
      expect(isQuotaProbeDisabled(home, { NOOTION_DISABLE_QUOTA_PROBE: "0" })).toBe(false);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("starts with cron where there is no systemd, beside what the crontab has", () => {
    const mine = "MAILTO=me\n0 3 * * * backup\n";
    const next = withCron(mine, "/home/o'b", "/opt/node", "/bin:/50%");
    expect(next.startsWith(mine)).toBe(true);
    expect(next).toContain(`@reboot PATH='/bin:/50\\%' '/opt/node' '/home/o'\\''b/.nootion/runner.mjs' ensure`);
    expect(next.trim().split("\n")).toHaveLength(4);
    expect(withCron(next, "/home/o'b", "/opt/node", "/bin:/50%")).toBe(next);
    expect(withCron(next, "/home/o'b", "", "")).toBe(mine);
  });

  it("keeps the end of a long log", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "nootion-home-"));
    try {
      const log = path.join(home, ".nootion", "runner.log");
      fs.mkdirSync(path.dirname(log));
      fs.writeFileSync(log, `${"x".repeat(2000)}end`);
      trimLog(home, 5000);
      expect(fs.statSync(log).size).toBe(2003);
      trimLog(home, 1000);
      expect(fs.readFileSync(log, "utf8")).toBe(`${"x".repeat(197)}end`);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("answers messages without a way to change anything", () => {
    expect(buildAnswerInvocation("codex", "/c", "p").args).toEqual(expect.arrayContaining(["--sandbox", "read-only"]));
    const claude = buildAnswerInvocation("claude-code", "/c", "p").args.at(-1)!;
    expect(claude).toContain("Read");
    expect(claude).not.toMatch(/Bash|Edit|Write|task_create|update/);
    const prompt = buildAnswerPrompt({
      kind: "codex",
      cwd: "/c",
      name: "w",
      duty: "Tests",
      rules: "Be brief.",
      from: "Carlos",
      body: "Done?",
      before: [],
      doing: "Login",
    });
    for (const said of ["SECURITY BOUNDARY", "Tests", "Be brief.", "from Carlos", "Done?", "Login"]) expect(prompt).toContain(said);
  });

  it("knows a used-up plan from what the command lines print, and when it is there again", () => {
    const now = new Date("2026-12-27T10:30:00Z");
    const at = (said: string) => quotaIn(`Some output\n${said}`, now)?.resetsAt?.toISOString() ?? null;
    expect(at("Claude AI usage limit reached|1798380000")).toBe(new Date(1798380000_000).toISOString());
    expect(at("You've hit your limit · resets 3pm (America/New_York)")).toBe("2026-12-27T20:00:00.000Z");
    expect(at("You've hit your session limit · resets 9:30am (UTC)")).toBe("2026-12-28T09:30:00.000Z");
    expect(at("You've hit your weekly limit · resets Jan 2, 4pm (Asia/Shanghai)")).toBe("2027-01-02T08:00:00.000Z");
    expect(at("You've hit your usage limit. Upgrade to Pro or try again in 2 days 3 hours 5 minutes.")).toBe("2026-12-29T13:35:00.000Z");
    expect(at("You've hit your usage limit. Try again at 2:15 PM (UTC).")).toBe("2026-12-27T14:15:00.000Z");
    // Probing inside the same minute as a minute-rounded reset time (e.g. 10:30:29 vs "try again at 10:30 AM") must retry after the minute boundary, not +24h.
    expect(quotaIn("You've hit your usage limit. Try again at 10:30 AM (UTC).", new Date("2026-12-27T10:30:29Z"))?.resetsAt?.toISOString()).toBe(
      "2026-12-27T10:31:05.000Z",
    );
    expect(at("RESOURCE_EXHAUSTED: You have exhausted your capacity on this model. Your quota will reset after 3h25m10s.")).toBe("2026-12-27T13:55:10.000Z");
    expect(at('{"error":{"code":429,"status":"RESOURCE_EXHAUSTED","details":[{"retryDelay":"34s"}]}}')).toBe("2026-12-27T10:30:34.000Z");
    // Used up, without a word on when.
    expect(quotaIn("Error: insufficient_quota", now)).toMatchObject({ resetsAt: null });
    // Not the plan.
    for (const other of ["error TS2304: Cannot find name 'limit'", "429 tests passed, 1 failed", "command not found: codex"])
      expect(quotaIn(other, now)).toBeNull();
    // Said long before the end, it is about something else.
    expect(quotaIn(`usage limit reached\n${"x".repeat(2000)}`, now)).toBeNull();
  });

  it("tries a used-up plan again when it is said to be there, or less and less often", () => {
    const now = new Date();
    const mid = () => 0.5;
    expect([0, 1, 2, 3, 4, 9].map((n) => nextTry(n, null, now, mid) / 60_000)).toEqual([5, 10, 20, 40, 60, 60]);
    const wait = nextTry(0, new Date(now.getTime() + 3600_000), now);
    expect(wait).toBeGreaterThan(3600_000);
    expect(wait).toBeLessThanOrEqual(3660_000);
    expect(nextTry(0, new Date(now.getTime() + 7 * 86_400_000), now)).toBe(6 * 3600_000);
  });

  it("reads the question a command line ends with", () => {
    expect(parseQuestion('Done so far.\n```json\n{"question":"Use {a} or {b}?","options":["a","b"],"recommended":"a","default_action":"Take a"}\n```')).toEqual(
      {
        body: "Use {a} or {b}?",
        options: ["a", "b"],
        recommended: "a",
        defaultAction: "Take a",
        questions: [{ id: "q1", question: "Use {a} or {b}?", options: [{ label: "a", recommended: true }, { label: "b" }], allowCustom: true }],
      },
    );
    expect(parseQuestion('Need two picks.\n```json\n{"questions":[{"id":"curve","question":"Which curve?","options":[{"label":"Token","recommended":true},"Quota"]},{"id":"heat","question":"Which chart?","options":["Heat","Scatter"],"multiSelect":true}]}\n```')).toMatchObject({
      body: "1. Which curve?\n2. Which chart?",
      options: ["Token", "Quota"],
      recommended: "Token",
      questions: [{ id: "curve" }, { id: "heat", multiSelect: true }],
    });
    expect(parseQuestion("No question here")).toBeUndefined();
  });
});

it("retries a failed review after a minute and suppresses completed versions", async () => {
  const executeReview = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(undefined);
  let run: () => Promise<void>;
  const runner = {
    api: async () => ({ tasks: [{ id: "t", version: 1, status: "in_review", reviewerAgentId: "lead", assigneeAgentId: "worker" }] }),
    config: {}, stopIfGone: vi.fn(), slots: new Map(), reviewedTaskVersions: new Map(), lowNow: true,
    repoFor: () => "/tmp", executeReview,
    occupy: vi.fn((_slot, fn) => { run = fn; }),
  };
  const poll = () => Reflect.get(AgentRunner.prototype, "workIn").call(runner, "space", { id: "lead" });
  const clock = vi.spyOn(Date, "now").mockReturnValue(1000);
  try {
    await poll();
    await expect(run!()).rejects.toThrow("offline");
    await poll();
    expect(runner.occupy).toHaveBeenCalledTimes(1);
    clock.mockReturnValue(61000);
    await poll();
    expect(runner.occupy).toHaveBeenCalledTimes(2);
    await run!();
    await poll();
    expect(runner.occupy).toHaveBeenCalledTimes(2);
  } finally {
    clock.mockRestore();
  }
});
