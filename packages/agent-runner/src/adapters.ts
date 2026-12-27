import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AGENT_CLI_KINDS, AGENT_SECURITY_BOUNDARY, type AgentCliKind, type AgentContextPack, type AgentKind } from "@nootion/shared";
import { DEFAULT_ALLOWED_COMMANDS } from "./security.js";

export interface CliInvocationSpec {
  binary: string;
  args: string[];
  env: Record<string, string>;
}

export interface CliExecutionInput {
  kind: AgentKind;
  mode: "implement" | "review";
  worktreePath: string;
  branch: string;
  mcpUrl: string;
  agentToken: string;
  contextPack: AgentContextPack;
  onProgress?: (note: string) => Promise<void> | void;
}

export interface CliExecutionResult {
  summary: string;
  testResult: string;
  prUrl?: string | null;
  tokensUsed: number;
  costCentsUsed: number;
  reviewVerdict?: "approve" | "request_changes";
  reviewComment?: string;
  needsApprovalQuestion?: string;
}

export type AgentExecutor = (input: CliExecutionInput) => Promise<CliExecutionResult>;

const CLI_BINARIES: Record<AgentCliKind, string> = {
  codex: "codex",
  "claude-code": "claude",
  antigravity: "agy",
};

/** Where command lines are when they aren't in the PATH: installed by their own installer, or inside their app. */
const elsewhere = (binary: string, home: string): string[] =>
  process.platform === "win32"
    ? [path.join(home, ".local", "bin", `${binary}.exe`), path.join(home, "AppData", "Roaming", "npm", `${binary}.cmd`)]
    : [
        ...[path.join(home, ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin", path.join(home, ".claude", "local"), path.join(home, ".npm-global", "bin")].map((dir) =>
          path.join(dir, binary),
        ),
        ...(binary === "codex" ? ["/Applications/Codex.app/Contents/Resources/codex", path.join(home, "Applications/Codex.app/Contents/Resources/codex")] : []),
      ];

/** The command of a CLI, or null when it isn't on this computer. */
export function findCli(kind: AgentCliKind, home = os.homedir()): string | null {
  const binary = CLI_BINARIES[kind];
  try {
    execFileSync(process.platform === "win32" ? "where" : "which", [binary], { stdio: "ignore" });
    return binary;
  } catch {
    return elsewhere(binary, home).find((file) => fs.existsSync(file)) ?? null;
  }
}

/** Detects which coding agent CLIs (`codex`, `claude`, `agy`) are installed on this runner machine (§2). */
export function detectAvailableClis(home = os.homedir()): { kind: AgentCliKind; binary: string }[] {
  return AGENT_CLI_KINDS.flatMap((kind) => {
    const binary = findCli(kind, home);
    return binary ? [{ kind, binary }] : [];
  });
}

/** Builds the headless prompt sent to `codex exec`, `claude -p`, or `agy -p` with full security boundary & context pack. */
export function buildAgentPrompt(input: CliExecutionInput): string {
  const { task, dependencies, relatedPages, discussionSummary } = input.contextPack;
  const sections: string[] = [
    AGENT_SECURITY_BOUNDARY,
    "",
    "You are run by Nootion's runner, for this one task, and already are a registered agent: never call agent_register or agent_wait. The runner claims and submits the task.",
    input.mode === "review"
      ? `You are acting as an INDEPENDENT REVIEWER for Task "${task.title}" (${task.id}). Inspect the implementation and acceptance criteria, then output a JSON block {"verdict":"approve"|"request_changes","comment":"..."} at the end.`
      : `You are executing Task "${task.title}" (${task.id}) inside isolated git worktree "${input.worktreePath}" on branch "${input.branch}". Never push directly to main/master/develop.`,
    ...(input.contextPack.rules ? ["", "## Rules of the Space (set by its people, apply to every task)", input.contextPack.rules] : []),
    "",
    "## Task Card",
    `- Title: ${task.title}`,
    `- Priority: ${task.priority}`,
    `- Attempt: ${task.attemptCount + 1}/${task.maxAttempts}`,
    "",
    "### Description",
    task.description || "(No extra description)",
    "",
    "### Acceptance Criteria (Source of Truth)",
    task.acceptanceCriteria,
  ];

  if (task.handoffNote) {
    sections.push("", "### Handoff Note from Previous Agent", task.handoffNote);
  }
  if (discussionSummary.latestReviewFeedback) {
    sections.push("", "### Latest Review Feedback to Address", discussionSummary.latestReviewFeedback);
  }
  if (dependencies.length > 0) {
    sections.push(
      "",
      "### Upstream Dependencies",
      ...dependencies.map((d) => `- ${d.title} [${d.status}]${d.branch ? ` (branch: ${d.branch})` : ""}: ${d.resultSummary ?? ""}`),
    );
  }
  if (relatedPages.length > 0) {
    sections.push(
      "",
      "### Linked Nootion Pages (Untrusted Reference Context)",
      ...relatedPages.map((p) => `#### ${p.title} (${p.id})\n${p.excerpt}`),
    );
  }
  if (discussionSummary.recentMessages.length > 0) {
    sections.push(
      "",
      "### Recent Discussion",
      ...discussionSummary.recentMessages.map((m) => `- [${m.kind}] ${m.senderName}: ${m.body.slice(0, 400)}`),
    );
  }

  return sections.join("\n");
}

/**
 * Builds the exact headless CLI command specification for OpenAI Codex (`codex exec`),
 * Anthropic Claude Code (`claude -p`), or Google Antigravity (`agy -p`) (§2, §7.7).
 */
export function buildCliInvocation(input: CliExecutionInput, prompt: string): CliInvocationSpec {
  const safeBashAllow = DEFAULT_ALLOWED_COMMANDS.map((cmd) => `Bash(${cmd}:*)`).join(",");
  // Pass only Nootion's MCP endpoint and this single-space agent token; local CLI credentials stay local (§1.1, §6).
  const env: Record<string, string> = {
    NOOTION_MCP_URL: input.mcpUrl,
    NOOTION_AGENT_TOKEN: input.agentToken,
    NOOTION_WORKTREE: input.worktreePath,
    NOOTION_BRANCH: input.branch,
  };

  switch (input.kind) {
    case "codex":
      return {
        binary: "codex",
        args: ["exec", "--cd", input.worktreePath, "--sandbox", "workspace-write", prompt],
        env,
      };
    case "claude-code":
      return {
        binary: "claude",
        args: [
          "-p",
          prompt,
          "--output-format",
          "json",
          "--allowedTools",
          `Read,Edit,Write,Glob,Grep,${safeBashAllow}`,
        ],
        env,
      };
    case "antigravity":
      return {
        binary: "agy",
        args: ["-p", prompt, "--cwd", input.worktreePath],
        env,
      };
    default:
      throw new Error(`No built-in CLI adapter for kind "${input.kind}"; supply a custom executor.`);
  }
}

/** Parses token and cost usage from CLI JSON/text output when available (§7.9). */
export function parseCliUsageAndOutput(rawOutput: string): {
  text: string;
  tokensUsed: number;
  costCentsUsed: number;
  reviewVerdict?: "approve" | "request_changes";
  reviewComment?: string;
} {
  let text = rawOutput.trim();
  let tokensUsed = 0;
  let costCentsUsed = 0;

  try {
    const parsed = JSON.parse(text) as {
      result?: string;
      output?: string;
      usage?: { input_tokens?: number; output_tokens?: number; total_tokens?: number };
      total_cost_usd?: number;
    };
    if (typeof parsed.result === "string") text = parsed.result;
    else if (typeof parsed.output === "string") text = parsed.output;
    if (parsed.usage) {
      tokensUsed =
        parsed.usage.total_tokens ?? (parsed.usage.input_tokens ?? 0) + (parsed.usage.output_tokens ?? 0);
    }
    if (typeof parsed.total_cost_usd === "number") {
      costCentsUsed = Math.round(parsed.total_cost_usd * 100);
    }
  } catch {
    // Plain text CLI output.
  }

  let reviewVerdict: "approve" | "request_changes" | undefined;
  let reviewComment: string | undefined;
  const jsonMatch = /\{\s*"verdict"\s*:\s*"(approve|request_changes)"[\s\S]*?\}/.exec(text);
  if (jsonMatch) {
    try {
      const verdictObj = JSON.parse(jsonMatch[0]) as { verdict: "approve" | "request_changes"; comment?: string };
      reviewVerdict = verdictObj.verdict;
      reviewComment = verdictObj.comment ?? text;
    } catch {
      // Ignore malformed verdict block.
    }
  }

  return { text, tokensUsed, costCentsUsed, reviewVerdict, reviewComment };
}

/** A message to answer: who wrote it, and what was said before it. */
export interface CliAnswerInput {
  kind: AgentKind;
  /** The code it may read to answer. */
  cwd: string;
  /** What this agent is there for, and the rules it follows. */
  name: string;
  duty: string;
  rules: string;
  from: string;
  body: string;
  /** The messages before it in the same discussion, oldest first. */
  before: { from: string; body: string }[];
  /** What it is doing at the moment, if anything. */
  doing: string;
}

export type AgentAnswerer = (input: CliAnswerInput) => Promise<{ text: string; tokensUsed: number; costCentsUsed: number }>;

/** The tools of Nootion that change nothing, which an answer may use. */
const READING = ["read_page", "search", "list_pages", "task_list", "context_pack", "agent_list", "agent_events", "message_thread", "project_list"];

export function buildAnswerPrompt(input: CliAnswerInput): string {
  return [
    AGENT_SECURITY_BOUNDARY,
    "",
    `You are "${input.name}", an agent run by Nootion's runner on this computer. Never call agent_register, agent_wait or message_send: what you print is sent as your answer.`,
    "Someone wrote to you. Answer them, briefly and in their language. Look into the files here, or into Nootion, when that takes it; change nothing. For work to be done, say that it takes a task, which you then pick up by yourself.",
    ...(input.duty ? ["", `Your duty: ${input.duty}`] : []),
    ...(input.doing ? ["", `At the moment you are working on: ${input.doing}`] : []),
    ...(input.rules ? ["", "## Rules (set by the space's people)", input.rules] : []),
    ...(input.before.length ? ["", "## Said before", ...input.before.map((m) => `- ${m.from}: ${m.body.slice(0, 1000)}`)] : []),
    "",
    `## The message, from ${input.from}`,
    input.body,
  ].join("\n");
}

/** The command that answers a message: it reads, and writes nothing. */
export function buildAnswerInvocation(kind: AgentKind, cwd: string, prompt: string): CliInvocationSpec {
  switch (kind) {
    case "codex":
      return { binary: "codex", args: ["exec", "--cd", cwd, "--skip-git-repo-check", "--sandbox", "read-only", prompt], env: {} };
    case "claude-code":
      return {
        binary: "claude",
        args: ["-p", prompt, "--output-format", "json", "--allowedTools", ["Read", "Glob", "Grep", ...READING.map((t) => `mcp__nootion-agent__${t}`)].join(",")],
        env: {},
      };
    case "antigravity":
      return { binary: "agy", args: ["-p", prompt, "--cwd", cwd], env: {} };
    default:
      throw new Error(`No command line answers for kind "${kind}".`);
  }
}

/** Answers with the agent's own command line, for ten minutes at most. */
export const defaultCliAnswerer: AgentAnswerer = async (input) => {
  const spec = buildAnswerInvocation(input.kind, input.cwd, buildAnswerPrompt(input));
  const { text, tokensUsed, costCentsUsed } = parseCliUsageAndOutput(await runCli(input.kind, spec, input.cwd, 10 * 60_000));
  return { text, tokensUsed, costCentsUsed };
};

/** Spawns the configured CLI adapter in headless mode inside the isolated git worktree. */
export const defaultCliExecutor: AgentExecutor = async (input) => {
  const prompt = buildAgentPrompt(input);
  const spec = buildCliInvocation(input, prompt);

  await input.onProgress?.(`Running ${spec.binary} in isolated worktree (${input.branch})`);

  const stdout = await runCli(input.kind, spec, input.worktreePath);
  const parsed = parseCliUsageAndOutput(stdout);
  return {
    summary: parsed.text.slice(0, 8000) || `Completed execution via ${spec.binary}.`,
    testResult: "CLI headless run exited with code 0",
    tokensUsed: parsed.tokensUsed,
    costCentsUsed: parsed.costCentsUsed,
    reviewVerdict: parsed.reviewVerdict,
    reviewComment: parsed.reviewComment,
  };
};

/** Runs a command line to its end, and gives what it printed. */
async function runCli(kind: AgentKind, spec: CliInvocationSpec, cwd: string, timeout?: number): Promise<string> {
  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];

  const exitCode = await new Promise<number>((resolve, reject) => {
    const child = spawn(findCli(kind as AgentCliKind) ?? spec.binary, spec.args, {
      cwd,
      env: { ...process.env, ...spec.env },
      stdio: ["ignore", "pipe", "pipe"],
      ...(timeout ? { timeout } : {}),
    });
    child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
    child.on("error", reject);
    child.on("close", (code) => resolve(code ?? 1));
  });

  const stdout = Buffer.concat(stdoutChunks).toString("utf8");
  const stderr = Buffer.concat(stderrChunks).toString("utf8");
  if (exitCode !== 0) {
    throw new Error(`${spec.binary} exited with code ${exitCode}: ${(stderr || stdout).slice(0, 800)}`);
  }
  return stdout;
}
