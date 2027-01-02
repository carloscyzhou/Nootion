import { execFile, spawn } from "node:child_process";
import os from "node:os";
import {
  AGENT_SECURITY_BOUNDARY,
  DESIGN_RULES,
  EFFICIENCY_RULES,
  expandMcpToolGroups,
  extractReferencedChatIds,
  knownModelContextLimit,
  MCP_TOOL_GROUPS,
  MEMORY_RULES,
  SKILL_RULES,
  PROGRESS_RULES,
  choiceOptionLabels,
  formatRequestedSkills,
  readAgentChoices,
  type AgentChoiceQuestion,
  type AgentContextPack,
  type AgentKind,
  type AgentPlan,
  type AgentQuotaProbe,
  type TaskHandoff,
} from "@nootion/shared";
import { accountHasBoundApiKey, planUsage, readCodexSessionContext } from "./account.js";
import { asOneAnswer, lineReader, readContextLimit, readContextTokens, readUsage, watchRun, watchToolStream, type OnActivity, type RunProgress } from "./activity.js";
import { antigravityIsolationArgs, cliEnv, findCli, invocation, isolatedCliSpawnEnv, canResume, canResumeAnswer, noteAntigravityUsual, readLocalCodexModelContextLimit, type CliInvocationSpec, type CliTune } from "./clis.js";
import { listed, type LocalFile } from "./files.js";
import { formatCachedSkillsLines, type CachedSkill } from "./skills.js";
import { cliExitHint } from "./log.js";
import { antigravityPlan, classifyCliFailure, formatProbeCommand, nearlyUsedUp, planIn, ProbeUnknownError, QuotaError, sanitizeProbeOutput, usageJsonPlan } from "./quota.js";
import { detectGuiSession, guiSessionUnknownProbe, type GuiSessionCheck } from "./session.js";
import { buildTaskRequirementsHeader, LATER_WINS, movedSection } from "./session-continuation.js";
import type { BranchMoved } from "./worktree.js";

export interface CliExecutionInput {
  kind: AgentKind;
  mode: "implement" | "review";
  worktreePath: string;
  branch: string;
  /** The folder is a git worktree of this task's own: other tasks run beside it. */
  isolated?: boolean;
  mcpUrl: string;
  agentToken: string;
  contextPack: AgentContextPack;
  /** The pictures and files that came with the task, on this computer. */
  files?: LocalFile[];
  /** A folder whose files go with what it submits, asks or reviews. */
  sendDir?: string;
  /** Optional isolated per-user MCP config file (e.g. for Claude Code `--mcp-config`) when multiple Nootion users share one machine. */
  mcpConfigPath?: string;
  /** Why it has none of Nootion's MCP tools, when it hasn't. */
  mcpProblem?: string;
  /** Optional directory where truncated tool outputs save full sanitized logs. */
  logDir?: string;
  /** Local root directory where skill bundles are cached (`NOOTION_SKILLS_DIR`). */
  skillsDir?: string;
  /** Locally cached skill bundles available on disk without re-downloading. */
  cachedSkills?: CachedSkill[];
  tune?: CliTune;
  /** Existing CLI session ID for this task, to continue in-place instead of starting a new session. */
  sessionId?: string;
  /** Focused follow-up prompt (e.g. new human instructions or review feedback) used when resuming an existing session. */
  followUpPrompt?: string;
  /** What the branch the task goes into got since it was last worked on. */
  moved?: BranchMoved;
  /** Told of what the command line does, while it does it. */
  onActivity?: OnActivity;
  /** Told what it has used, and its session, while it runs. */
  onProgress?: (progress: RunProgress) => void;
  /** Ends it: the task was given to someone else, or called off. */
  signal?: AbortSignal;
}

export interface CliExecutionResult {
  /** Empty when the command line printed nothing. */
  summary: string;
  /** What it said beside its answer: why, when there is none. */
  stderr?: string;
  testResult?: string;
  prUrl?: string | null;
  tokensUsed: number;
  /** Of these; 0 or left out: it told the sum only. */
  inputTokens?: number;
  outputTokens?: number;
  /** Latest turn's real context window occupancy in tokens (input + cache). */
  contextTokens?: number;
  /** True when the command line only reported the sum of several model calls, not the current window. */
  cumulativeUsageOnly?: boolean;
  /** Model context window limit in tokens (CLI contextWindow or known model table; omitted when unknown). */
  contextLimit?: number;
  /** The model that ran, when the command line said so. */
  model?: string;
  costCentsUsed: number;
  reviewVerdict?: "approve" | "request_changes";
  reviewComment?: string;
  needsApprovalQuestion?: string;
  /** What it must know to go on: the task waits for the answer. */
  question?: CliQuestion;
  /** What the command line said of its plan, when it is nearly used up. */
  quotaLow?: string | null;
  /** CLI session ID captured from this run so subsequent runs on the same task can resume it. */
  sessionId?: string;
}

export interface CliQuestion {
  body: string;
  options?: string[];
  recommended?: string;
  defaultAction?: string;
  questions?: AgentChoiceQuestion[];
}

export type AgentExecutor = (input: CliExecutionInput) => Promise<CliExecutionResult>;

/** What the runner does itself, and a command line it starts never should. */
const RUNNERS_OWN = new Set<string>(["agent_register", "agent_wait", "agent_heartbeat", "task_claim", "task_submit"]);

/** The tools every task uses, and those it names. What is left out is one `tool_call` away, so that a wrong guess stops nothing. */
export function selectTaskToolGroups(contextPack: AgentContextPack, mode: "implement" | "review"): string[] {
  const { task, effectiveSpec, relatedPages, skills, connectors } = contextPack;
  const text = [task.title, task.description, task.acceptanceCriteria, effectiveSpec].join("\n");
  const words = new Set(text.match(/[a-z]+(?:_[a-z]+)+/g));
  const hasChatRef = extractReferencedChatIds(text).length > 0;
  const always = [
    mode === "review" ? "review" : "task",
    "memory",
    ...(mode === "review" ? ["rules_read", "rules_history", "schedule_list", "schedule_get", "schedule_runs"] : ["rules", "schedules"]),
    ...(skills?.length || contextPack.requestedSkills?.length ? ["skills"] : []),
    ...(connectors?.length ? ["connectors"] : []),
  ];
  const listed = expandMcpToolGroups(always)!;
  const named = Object.values(MCP_TOOL_GROUPS)
    .flat()
    .filter(
      (tool) =>
        !listed.has(tool) &&
        !RUNNERS_OWN.has(tool) &&
        (words.has(tool) || (tool === "read_page" && relatedPages.length > 0) || (hasChatRef && (tool === "chat_list" || tool === "chat_read"))),
    );
  return [...always, ...new Set(named)];
}

/** What another agent did on the task, or this one before it was stopped: read in place of the files and pages it had read. */
export function handoffSection(pack: TaskHandoff, sameAgent: boolean): string[] {
  const list = (title: string, items: string[]) => (items.length ? [`${title}:`, ...items.map((x) => `- ${x}`)] : []);
  return [
    "",
    `### Where It Stands (handoff ${pack.number}${pack.fromName && !sameAgent ? `, from ${pack.fromName}` : ""})`,
    "The work goes on, it doesn't start anew. Don't do again what is done, and don't read again what was read for it: begin with the next step. Look only at the files named here, at `git log` and `git diff` where you need them, and at what was said since. Send the steps with those done kept (`task_update_progress`).",
    `- Progress: ${pack.percent ?? 0}%${pack.lastNote ? `; last said: ${pack.lastNote}` : ""}`,
    ...list("- Done", pack.done),
    ...list("- Left", pack.left),
    ...(pack.next ? [`- Next step: ${pack.next}`] : []),
    ...(pack.branch ? [`- Branch: ${pack.branch}`] : []),
    ...list("- Commits", pack.commits.map((c) => `${c.id} ${c.title}`)),
    ...(pack.files.length ? [`- Files changed: ${pack.files.join(", ")}`] : []),
    ...(pack.testResult ? [`- Tests: ${pack.testResult}`] : []),
    ...(pack.stoppedBy ? [`- It had stopped at: ${pack.stoppedBy}`] : []),
    ...(pack.note ? [`- Note: ${pack.note}`] : []),
  ];
}
/** A task in the hands of whoever took it over: not what a finished handoff said when it was reviewed since. */
const goesOn = ({ handoff, lastSubmittedByAgentId }: AgentContextPack["task"]) => (handoff?.acceptedAt && !lastSubmittedByAgentId ? handoff : null);

/** Builds the headless prompt sent to `codex exec`, `claude -p`, or `agy -p` with full security boundary & context pack. */
export function buildAgentPrompt(input: CliExecutionInput): string {
  const { task, dependencies, relatedPages, discussionSummary, skills, requestedSkills, connectors, memory, effectiveSpec, cachedSections } = input.contextPack;
  const sections: string[] = [
    AGENT_SECURITY_BOUNDARY,
    "",
    "You are run by Nootion's runner, for this one task, and already are a registered agent: never call agent_register or agent_wait. The runner claims and submits the task.",
    input.mode === "review"
      ? `You are acting as an INDEPENDENT REVIEWER for Task "${task.title}" (${task.id}). Inspect the implementation and acceptance criteria, then output a JSON block {"verdict":"approve"|"request_changes","comment":"..."} at the end.`
      : `You are executing Task "${task.title}" (${task.id}) in repository "${input.worktreePath}"${input.branch ? ` on branch "${input.branch}"` : ""}. Work directly on the current branch — do NOT create new branches unless the user explicitly asks you to.${input.isolated ? " It is a git worktree of this task's own, as other tasks run beside it: commit your work here, stay out of other folders of the repository, and don't merge or push: that is done once the task is accepted." : ""}\nBefore starting work, publish a short 2–8 step plan in the task's language using your plan/to-do tool (\`update_steps\` / \`TodoWrite\` / \`update_plan\`) or \`task_update_progress\`, and update it right away as you finish each step.\nWhen only someone else can say how to go on (a decision, an approval, something missing from the card), don't guess: stop, and end with a JSON block. One question: {"question":"...","options":["..."],"recommended":"...","default_action":"what you do if nobody answers"}. Several: {"questions":[{"id":"q1","question":"...","options":[{"label":"...","description":"...","recommended":true}],"multiSelect":false,"allowCustom":true}],"default_action":"..."}. Leave default_action out for anything dangerous or that can't be undone. You are run again with the answer.\nYour last message goes to the person as the result: in the language of the task card, plainly and shortly, say what is done now, how you checked it, and what is left, if anything. No log of your steps.`,
    DESIGN_RULES,
    ...(input.mode === "implement" ? [PROGRESS_RULES, EFFICIENCY_RULES] : []),
    ...(input.contextPack.rules ? ["", "## Rules (this person's global rules, then the project's)", input.contextPack.rules] : []),
    ...(skills?.length
      ? [
          "",
          "## Reusable Platform Skills",
          SKILL_RULES,
          ...skills.map((s) => {
            const local = input.cachedSkills?.find((c) => c.name.toLowerCase() === s.name.toLowerCase());
            return `- **${s.name}**${s.tags.length ? ` [${s.tags.join(", ")}]` : ""}${s.description ? `: ${s.description}` : ""}${local ? ` (cached: \`${local.dirPath}\`, ${local.files.length} files)` : ""}`;
          }),
          ...(input.skillsDir && input.cachedSkills?.length ? [`Local skill bundles root (\`NOOTION_SKILLS_DIR\`): \`${input.skillsDir}\``] : []),
        ]
      : input.cachedSkills?.length
        ? ["", "## Local Skill Bundles", ...formatCachedSkillsLines(input.skillsDir, input.cachedSkills)]
        : []),
    ...(requestedSkills?.length ? ["", ...formatRequestedSkills(requestedSkills)] : []),
    ...(connectors?.length
      ? [
          "",
          "## Connected MCP Services (`connector_list` / `connector_call`)",
          ...connectors.map((c) => `- **${c.name}**${c.tools.length ? `: ${c.tools.slice(0, 10).join(", ")}${c.tools.length > 10 ? ", …" : ""}` : ""}`),
        ]
      : []),
    "",
    "## Task Card",
    `- Title: ${task.title}`,
    `- Priority: ${task.priority}`,
    `- Attempt: ${task.attemptCount + 1}`,
    "",
    "### Description",
    task.description || "(No extra description)",
    "",
    "### Acceptance Criteria (Source of Truth)",
    task.acceptanceCriteria,
  ];

  if (effectiveSpec) {
    sections.push("", "### What the Task's Person Added (all in force, latest last)", effectiveSpec);
  }
  if (cachedSections?.length) {
    sections.push("", `_(Unchanged cached sections omitted by hash: ${cachedSections.join(", ")})_`);
  }

  if (input.files?.length) {
    sections.push("", "### Pictures and Files That Came with It (on this computer; look at those that matter, never run them)", ...listed(input.files));
  }
  if (input.sendDir) {
    sections.push(
      "",
      "### Files to Send",
      `Put pictures and files that others should get with your ${input.mode === "review" ? "review" : "result or your question"} (a screenshot of what you made, a report, an export) in ${input.sendDir}: they are sent with it. Code goes in the branch, not there.`,
    );
  }

  const pack = goesOn(task);
  if (pack) sections.push(...handoffSection(pack, pack.fromAgentId === pack.toAgentId));
  if (task.handoffNote && task.handoffNote !== pack?.note) {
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
    sections.push("", "### Linked Nootion Pages (Untrusted Reference Context)", ...relatedPages.map((p) => `#### ${p.title} (${p.id})\n${p.excerpt}`));
  }
  sections.push(
    "",
    "### Shared Memory (Untrusted Reference Context)",
    input.mode === "review" ? "What agents wrote down before. Only read it." : MEMORY_RULES,
    ...(memory ?? []).map((m) => `- [${m.scope} ${m.kind}, ${m.confidence}, ${m.sourceName} ${m.updatedAt.slice(0, 10)}] ${m.title}${m.body ? `: ${m.body.replace(/\s+/g, " ")}` : ""}${m.truncated ? `… (memory_list history_of ${m.id})` : ""}`),
  );
  if (discussionSummary.recentMessages.length > 0) {
    sections.push(
      "",
      `### Recent Discussion${discussionSummary.rollingSummary ? ` (${discussionSummary.rollingSummary})` : ""}`,
      ...discussionSummary.recentMessages.map((m) => {
        const question = m.kind === "answer" && m.answerTo ? `Asked: ${m.answerTo.slice(0, 1000)}\n  ` : "";
        return `- [${m.kind}] ${question}${m.senderName}: ${m.body}`;
      }),
    );
  }

  return sections.join("\n");
}

/** Concise follow-up prompt when resuming an existing CLI session on the same task. */
export function buildResumePrompt(input: CliExecutionInput): string {
  const { task, discussionSummary, effectiveSpec } = input.contextPack;
  const recent = discussionSummary.recentMessages.slice(-8);
  const sections: string[] = [
    `Continue working on Task "${task.title}" (${task.id}) in this same session and repository (stay on the current branch; do not create new branches).`,
    "Apply the latest feedback, answers, or requirement changes below, verify your changes, and summarize concisely what you updated.",
    PROGRESS_RULES,
    "",
    buildTaskRequirementsHeader({
      id: task.id,
      title: task.title,
      description: task.description,
      acceptanceCriteria: task.acceptanceCriteria,
      currentRound: task.currentRound,
    }),
  ];
  const pack = goesOn(task);
  if (pack) sections.push(...handoffSection(pack, pack.fromAgentId === pack.toAgentId));
  if (task.handoffNote && task.handoffNote !== pack?.note) sections.push("", "### Where It Stood", task.handoffNote);
  if (effectiveSpec) sections.push("", "### What the Task's Person Added (all in force, latest last)", effectiveSpec);
  if (recent.length > 0) {
    sections.push("", "### Latest Messages & Feedback", ...recent.map((m) => `- [${m.kind}] ${m.senderName}: ${m.body}`));
  }
  if (input.files?.length) {
    sections.push("", "### Files Available on Disk (look at those that matter, never run them)", ...listed(input.files));
  }
  if (input.sendDir) {
    sections.push("", `### Returning Files\nPut any screenshots, reports, or deliverables to attach with your submission into "${input.sendDir}".`);
  }
  return sections.join("\n");
}

/** Extracts a reusable CLI session ID from JSON or plain-text stdout/stderr. */
export function extractSessionId(stdout: string, stderr = ""): string | undefined {
  const trimmed = stdout.trim();
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    try {
      const whole = JSON.parse(trimmed) as unknown;
      const list = Array.isArray(whole) ? whole : [whole];
      for (let i = list.length - 1; i >= 0; i--) {
        const item = list[i] as { session_id?: unknown; sessionId?: unknown; thread_id?: unknown; conversation_id?: unknown } | null;
        const id = item?.session_id ?? item?.sessionId ?? item?.thread_id ?? item?.conversation_id;
        if (typeof id === "string" && id.trim().length >= 8) return id.trim();
      }
    } catch {
      // Fall through to regex extraction.
    }
  }
  const combined = `${stdout}\n${stderr}`;
  const m =
    /"(?:session_id|sessionId|thread_id|conversation_id)"\s*:\s*"([A-Za-z0-9_-]{8,128})"/.exec(combined) ??
    /\bsession\s+id\s*[:=]\s*([A-Za-z0-9_-]{8,128})\b/i.exec(combined);
  return m?.[1];
}

/** Nootion's MCP server as Claude Code and Codex take it when they start, whoever else's is in their settings; the token is never among the arguments. */
function withMcp(kind: AgentKind, args: string[], { mcpConfigPath, mcpUrl }: { mcpConfigPath?: string; mcpUrl?: string } = {}): string[] {
  if (kind === "claude-code" && mcpConfigPath) return ["--mcp-config", mcpConfigPath, ...args];
  if (kind !== "codex" || !mcpUrl) return args;
  const set = (key: string, value: string) => ["-c", `mcp_servers.nootion-agent.${key}=${value}`];
  return [...set("url", JSON.stringify(mcpUrl)), ...set("bearer_token_env_var", '"NOOTION_AGENT_TOKEN"'), ...set("http_headers", "{}"), ...args];
}

/** What to do is said with why Nootion's tools aren't there, so that the person is told the reason. */
const withMcpNote = (prompt: string, problem?: string) =>
  problem
    ? `${prompt}\n\n## Nootion's MCP tools are not available in this run\nReason: ${problem}\nDo what can be done without them. Where they are needed, say in your answer that they are missing, and this reason; never claim that you used them.`
    : prompt;

/** The command that does a task (§2, §7.7): with Nootion's address and this agent's token; the CLI's own sign-in stays its own (§1.1, §6). */
export function buildCliInvocation(input: CliExecutionInput, prompt: string, sessionId?: string): CliInvocationSpec {
  const spec = invocation(input.kind, "work", withMcpNote(prompt, input.mcpProblem), input.worktreePath, undefined, input.tune, sessionId);
  const args = withMcp(input.kind, spec.args, input);
  return {
    ...spec,
    args,
    env: {
      NOOTION_MCP_URL: input.mcpUrl,
      NOOTION_AGENT_TOKEN: input.agentToken,
      NOOTION_WORKTREE: input.worktreePath,
      NOOTION_BRANCH: input.branch,
      ...(input.skillsDir ? { NOOTION_SKILLS_DIR: input.skillsDir } : {}),
      ...spec.env,
    },
  };
}

/** The line of a report that says which tests ran, and which didn't. */
export const testsIn = (text: string): string | undefined => /^[\s>*#_-]*(?:tests|测试)[*_]*\s*[:：][*_]*\s*(.+)$/im.exec(text)?.[1]?.trim().slice(0, 2000);

/** The question a command line ended with, when it can't go on. */
export function parseQuestion(text: string): CliQuestion | undefined {
  const parsed = readAgentChoices(text);
  if (!parsed) return undefined;
  const first = parsed.questions[0]!;
  const options = choiceOptionLabels(parsed.questions);
  return {
    body: (parsed.questions.length === 1 ? first.question : parsed.questions.map((question, index) => `${index + 1}. ${question.question}`).join("\n")).slice(0, 8000),
    ...(options.length ? { options } : {}),
    recommended: parsed.recommended ?? first.options.find((option) => option.recommended)?.label,
    defaultAction: parsed.defaultAction,
    questions: parsed.questions,
  };
}

/** Parses token, context window, and cost usage from CLI JSON/text output when available (§7.9). */
export function parseCliUsageAndOutput(
  rawOutput: string,
  /** The window of a model when the command line doesn't say it. */
  limitOf: (model?: string) => number | null = knownModelContextLimit,
): {
  text: string;
  tokensUsed: number;
  inputTokens: number;
  outputTokens: number;
  contextTokens?: number;
  /** True when usage is the sum of several model calls and must not be stored as window occupancy. */
  cumulativeUsageOnly?: boolean;
  contextLimit?: number;
  model?: string;
  costCentsUsed: number;
  reviewVerdict?: "approve" | "request_changes";
  reviewComment?: string;
} {
  let text = rawOutput.trim();
  let used = readUsage(null);
  let contextTokens: number | undefined;
  /** True when the result only summed several model calls and gave no last-call occupancy. */
  let cumulativeUsageOnly = false;
  let contextLimit: number | undefined;
  let model: string | undefined;
  let costCentsUsed = 0;

  try {
    const whole = JSON.parse(text) as unknown;
    const events = (Array.isArray(whole) ? whole : [whole]) as {
      type?: string;
      event?: string;
      model?: unknown;
      parent_tool_use_id?: unknown;
      init?: { model?: unknown; contextWindow?: unknown; context_window?: unknown; model_context_window?: unknown };
      message?: { model?: unknown; usage?: unknown };
      step_update?: { usage?: unknown; contextWindow?: unknown; context_window?: unknown; model_context_window?: unknown };
      payload?: { type?: unknown; model?: unknown; info?: unknown; model_context_window?: unknown; collaboration_mode?: { settings?: { model?: unknown } } };
      info?: unknown;
      usage?: unknown;
      last_token_usage?: unknown;
      modelUsage?: Record<string, { contextWindow?: unknown; context_window?: unknown; model_context_window?: unknown; inputTokens?: number; cacheReadInputTokens?: number; outputTokens?: number }>;
    }[];
    // Some print everything that happened, with what they found last.
    const parsed = (Array.isArray(whole) ? (events.filter((e) => e?.type === "result").at(-1) ?? {}) : whole) as {
      result?: string;
      output?: string;
      response?: string;
      text?: string;
      num_turns?: number;
      contextTokens?: number;
      cumulativeUsageOnly?: boolean;
      last_token_usage?: unknown;
      stats?: { models?: Record<string, { api?: { totalRequests?: number }; tokens?: { total?: number; prompt?: number; cached?: number; candidates?: number; thoughts?: number } }> };
      usage?: unknown;
      modelUsage?: Record<string, { contextWindow?: unknown; context_window?: unknown; model_context_window?: unknown; inputTokens?: number; cacheReadInputTokens?: number; outputTokens?: number }>;
      model?: unknown;
      total_cost_usd?: number;
    };
    text = [parsed.result, parsed.output, parsed.response, parsed.text].find((v) => typeof v === "string") ?? text;
    if (parsed.usage) used = readUsage(parsed.usage);
    else {
      // Gemini CLI: by model, the one that did most is the one that ran.
      const models = Object.entries(parsed.stats?.models ?? {}).sort(([, a], [, b]) => (b.tokens?.total ?? 0) - (a.tokens?.total ?? 0));
      for (const [, { tokens = {} }] of models) {
        const inputTokens = Math.max(0, (tokens.prompt ?? 0) - (tokens.cached ?? 0));
        const outputTokens = (tokens.candidates ?? 0) + (tokens.thoughts ?? 0);
        used = {
          tokens: used.tokens + (inputTokens + outputTokens || (tokens.total ?? 0)),
          inputTokens: used.inputTokens + inputTokens,
          outputTokens: used.outputTokens + outputTokens,
        };
      }
      model = models[0]?.[0];
      const primary = models[0]?.[1];
      const multiRequest = (primary?.api?.totalRequests ?? 1) > 1;
      if (primary?.tokens && !multiRequest) {
        const ctx = readContextTokens(primary.tokens);
        if (ctx > 0) contextTokens = ctx;
      }
    }
    const named =
      events
        .map((e) =>
          e?.type === "system"
            ? e.model
            : e?.event === "init"
              ? e.init?.model
              : e?.type === "assistant" && !e.parent_tool_use_id
                ? e.message?.model
                : e?.type === "turn_context" || e?.type === "session_meta"
                  ? (e.payload?.model ?? e.payload?.collaboration_mode?.settings?.model)
                  : undefined,
        )
        .find((m) => typeof m === "string" && m) ?? parsed.model;
    if (typeof named === "string" && named) model = named;

    // Latest turn's real context window occupancy: prefer explicit per-turn telemetry (Codex token_count/last_token_usage,
    // Claude last top-level assistant, Antigravity last step_update) over cumulative result.usage.
    const explicitLastTokenEvent = [...events]
      .reverse()
      .find(
        (e) =>
          (e?.type === "token_count" ||
            e?.type === "thread.token_usage.updated" ||
            (e?.type === "event_msg" && e?.payload?.type === "token_count")) &&
          readContextTokens(e) > 0,
      );
    const lastAssistantUsage = [...events].reverse().find((e) => e?.type === "assistant" && !e.parent_tool_use_id && e.message?.usage)?.message?.usage;
    const lastStepUsage = [...events].reverse().find((e) => e?.event === "step_update" && e.step_update?.usage)?.step_update?.usage;

    if (typeof parsed.contextTokens === "number" && parsed.contextTokens > 0) {
      contextTokens = Math.round(parsed.contextTokens);
    } else if (explicitLastTokenEvent) {
      contextTokens = readContextTokens(explicitLastTokenEvent);
    } else if (parsed.last_token_usage) {
      const ctx = readContextTokens(parsed.last_token_usage);
      if (ctx > 0) contextTokens = ctx;
    } else if (lastAssistantUsage) {
      const ctx = readContextTokens(lastAssistantUsage);
      if (ctx > 0) contextTokens = ctx;
    } else if (lastStepUsage) {
      const ctx = readContextTokens(lastStepUsage);
      if (ctx > 0) contextTokens = ctx;
    } else if (parsed.usage && !parsed.cumulativeUsageOnly && !(typeof parsed.num_turns === "number" && parsed.num_turns > 1)) {
      const ctx = readContextTokens(parsed.usage);
      if (ctx > 0) contextTokens = ctx;
    }

    // Model context limit: prioritize CLI-reported effective window (Claude result.modelUsage[model].contextWindow,
    // Codex model_context_window, etc.), falling back to shared known model table (null for unknown models — never guess).
    const modelUsage = parsed.modelUsage;
    if (modelUsage && typeof modelUsage === "object") {
      const entries = Object.entries(modelUsage);
      const matched = model ? modelUsage[model] : undefined;
      const top =
        matched ??
        entries.sort(
          ([, a], [, b]) =>
            ((b?.inputTokens ?? 0) + (b?.cacheReadInputTokens ?? 0) + (b?.outputTokens ?? 0)) -
            ((a?.inputTokens ?? 0) + (a?.cacheReadInputTokens ?? 0) + (a?.outputTokens ?? 0)),
        )[0]?.[1];
      contextLimit = readContextLimit(top);
    }
    contextLimit ??=
      readContextLimit(parsed) ??
      readContextLimit(parsed.usage) ??
      [...events]
        .reverse()
        .map((e) => readContextLimit(e) ?? readContextLimit(e?.init) ?? readContextLimit(e?.step_update) ?? readContextLimit(e?.step_update?.usage))
        .find((n) => !!n) ??
      limitOf(model) ??
      undefined;

    /** A summed turn is not the window. Keep an explicit last-call count when the command line gave one. */
    if (parsed.cumulativeUsageOnly && !(typeof parsed.contextTokens === "number" && parsed.contextTokens > 0)) {
      cumulativeUsageOnly = true;
      contextTokens = undefined;
    }

    // Never pass off usage that cannot fit in the model window as single-turn context occupancy.
    if (contextTokens !== undefined && contextLimit !== undefined && contextTokens > contextLimit) {
      contextTokens = undefined;
    }

    if (typeof parsed.total_cost_usd === "number") {
      costCentsUsed = Math.round(parsed.total_cost_usd * 100);
    }
  } catch {
    // Plain text CLI output.
  }

  let reviewVerdict: "approve" | "request_changes" | undefined;
  let reviewComment: string | undefined;
  const verdictAt = text.search(/\{\s*"verdict"\s*:\s*"(?:approve|request_changes)"/);
  // The comment may hold braces of its own: the block ends at the first "}" that makes it valid JSON.
  for (let end = verdictAt < 0 ? -1 : text.indexOf("}", verdictAt); end >= 0; end = text.indexOf("}", end + 1)) {
    try {
      const verdictObj = JSON.parse(text.slice(verdictAt, end + 1)) as { verdict: "approve" | "request_changes"; comment?: string };
      reviewVerdict = verdictObj.verdict;
      reviewComment = verdictObj.comment ?? text;
      break;
    } catch {
      // Not the end of the block yet, or a malformed one.
    }
  }

  return {
    text,
    tokensUsed: used.tokens,
    inputTokens: used.inputTokens,
    outputTokens: used.outputTokens,
    ...(contextTokens ? { contextTokens } : {}),
    ...(cumulativeUsageOnly ? { cumulativeUsageOnly: true } : {}),
    ...(contextLimit ? { contextLimit } : {}),
    ...(model ? { model } : {}),
    costCentsUsed,
    reviewVerdict,
    reviewComment,
  };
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
  /** The pictures and files that came with it, or before it, on this computer. */
  files?: LocalFile[];
  /** The messages before it in the same discussion, oldest first. */
  before: { from: string; body: string }[];
  /** What it is doing at the moment, if anything. */
  doing: string;
  /** Said to the command line as it is, instead of all this (chat.ts). */
  prompt?: string;
  /** The session to go on in, which has read what came before. */
  sessionId?: string;
  /** When true (e.g. project conversation), launch with full CLI edit/command permissions instead of read-only answer mode. */
  fullAccess?: boolean;
  /** Optional isolated per-user MCP config file for full CLI chat mode. */
  mcpConfigPath?: string;
  /** Why it has none of Nootion's MCP tools, when it hasn't. */
  mcpProblem?: string;
  /** Optional Nootion MCP endpoint for full CLI chat mode. */
  mcpUrl?: string;
  /** Optional Nootion agent token for full CLI chat mode. */
  agentToken?: string;
  /** Told what it has used while it runs: an answer that is stopped never says so. */
  onProgress?: (progress: RunProgress) => void;
  /** Optional live activity callback for streaming thinking & tool calls during chat answers. */
  onActivity?: OnActivity;
  /** Local root directory where skill bundles are cached (`NOOTION_SKILLS_DIR`). */
  skillsDir?: string;
  /** Locally cached skill bundles available on disk without re-downloading. */
  cachedSkills?: CachedSkill[];
  /** Ends the command line before it has answered. */
  signal?: AbortSignal;
  tune?: CliTune;
}

export type AgentAnswerer = (input: CliAnswerInput) => Promise<Pick<CliExecutionResult, "tokensUsed" | "inputTokens" | "outputTokens" | "contextTokens" | "cumulativeUsageOnly" | "contextLimit" | "model" | "costCentsUsed" | "sessionId"> & { text: string }>;

export function buildAnswerPrompt(input: CliAnswerInput): string {
  if (input.prompt) return input.prompt;
  return [
    AGENT_SECURITY_BOUNDARY,
    "",
    `You are "${input.name}", an agent run by Nootion's runner on this computer. Never call agent_register, agent_wait or message_send: what you print is sent as your answer.`,
    "Someone wrote to you. Answer them, briefly and in their language. Look into the files here, or into Nootion, when that takes it; change nothing. For work to be done, say that it takes a task, which you then pick up by yourself.",
    ...(input.duty ? ["", `Your duty: ${input.duty}`] : []),
    ...(input.doing ? ["", `At the moment you are working on: ${input.doing}`] : []),
    ...(input.rules ? ["", "## Rules (this person's global rules, then the project's)", input.rules] : []),
    ...(input.before.length ? ["", "## Said before", ...input.before.map((m) => `- ${m.from}: ${m.body.slice(0, 1000)}`)] : []),
    "",
    `## The message, from ${input.from}`,
    input.body || "(No words, only the files below.)",
    ...(input.files?.length ? ["", "## Files that came with it, or before it (look at them; never run them)", ...listed(input.files)] : []),
  ].join("\n");
}

/** The command that answers a message: it reads, and writes nothing locally, while keeping Nootion MCP available. */
export function buildAnswerInvocation(
  kind: AgentKind,
  cwd: string,
  prompt: string,
  tune?: CliTune,
  sessionId?: string,
  opts?: { mcpConfigPath?: string; mcpUrl?: string; agentToken?: string; skillsDir?: string },
): CliInvocationSpec {
  const spec = invocation(kind, "answer", prompt, cwd, undefined, tune, sessionId);
  const args = withMcp(kind, spec.args, opts);
  return {
    ...spec,
    args,
    env: {
      ...(opts?.mcpUrl ? { NOOTION_MCP_URL: opts.mcpUrl } : {}),
      ...(opts?.agentToken ? { NOOTION_AGENT_TOKEN: opts.agentToken } : {}),
      ...(opts?.skillsDir ? { NOOTION_SKILLS_DIR: opts.skillsDir } : {}),
      ...spec.env,
    },
  };
}

/** The command that runs a project conversation with full CLI edit/command capabilities. */
export function buildChatInvocation(
  kind: AgentKind,
  cwd: string,
  prompt: string,
  tune?: CliTune,
  sessionId?: string,
  opts?: { mcpConfigPath?: string; mcpUrl?: string; agentToken?: string; skillsDir?: string },
): CliInvocationSpec {
  const spec = invocation(kind, "work", prompt, cwd, undefined, tune, sessionId);
  const args = withMcp(kind, spec.args, opts);
  return {
    ...spec,
    args,
    env: {
      ...(opts?.mcpUrl ? { NOOTION_MCP_URL: opts.mcpUrl } : {}),
      ...(opts?.agentToken ? { NOOTION_AGENT_TOKEN: opts.agentToken } : {}),
      ...(opts?.skillsDir ? { NOOTION_SKILLS_DIR: opts.skillsDir } : {}),
      NOOTION_WORKTREE: cwd,
      ...spec.env,
    },
  };
}

/**
 * Resolves single-turn context occupancy, effective context window, and active model from CLI output,
 * enforcing strict priority: CLI explicit window > trusted local metadata > static table.
 */
export function resolveCliContext(
  kind: AgentKind,
  stdout: string,
  opts?: {
    sessionId?: string;
    fallbackModel?: string;
    home?: string;
    env?: Record<string, string | undefined>;
  },
): ReturnType<typeof parseCliUsageAndOutput> {
  const home = opts?.home ?? os.homedir();
  const env = opts?.env ?? process.env;
  const rollout = kind === "codex" && opts?.sessionId ? readCodexSessionContext(opts.sessionId, home, env) : null;
  const limitOf = (said?: string) => {
    const model = said ?? rollout?.model ?? opts?.fallbackModel;
    return rollout?.contextLimit ?? (kind === "codex" ? readLocalCodexModelContextLimit(model, home, env) : null) ?? knownModelContextLimit(model);
  };
  const parsed = parseCliUsageAndOutput(stdout, limitOf);
  const contextTokens = rollout?.contextTokens ?? parsed.contextTokens;
  const contextLimit = parsed.contextLimit ?? limitOf(parsed.model);
  const model = parsed.model ?? rollout?.model;
  /** A local session file can still give the last call. Without it, a summed turn stays unmeasured. */
  const cumulativeUsageOnly = Boolean(parsed.cumulativeUsageOnly) && rollout?.contextTokens == null;
  const { contextTokens: _parsedTokens, cumulativeUsageOnly: _parsedCumulative, ...rest } = parsed;
  return {
    ...rest,
    ...(contextTokens && !cumulativeUsageOnly ? { contextTokens } : {}),
    ...(cumulativeUsageOnly ? { cumulativeUsageOnly: true } : {}),
    ...(contextLimit ? { contextLimit } : {}),
    ...(model ? { model } : {}),
  };
}

/** Answers with the agent's own command line, for ten minutes at most. */
export const defaultCliAnswerer: AgentAnswerer = async (input) => {
  const prompt = withMcpNote(buildAnswerPrompt(input), input.mcpProblem);
  const mcpOpts = {
    mcpConfigPath: input.mcpConfigPath,
    mcpUrl: input.mcpUrl,
    agentToken: input.agentToken,
    skillsDir: input.skillsDir,
  };
  const spec = input.fullAccess
    ? buildChatInvocation(input.kind, input.cwd, prompt, input.tune, input.sessionId, mcpOpts)
    : buildAnswerInvocation(input.kind, input.cwd, prompt, input.tune, input.sessionId, mcpOpts);
  const { stdout, stderr } = await runCli(input.kind, spec, input.cwd, {
    // Project chats with full CLI access do real work (edit, test, push): ten minutes killed them mid-run.
    timeout: (input.fullAccess ? 60 : 10) * 60_000,
    onActivity: input.onActivity,
    onProgress: input.onProgress,
    signal: input.signal,
    gitCredential: { mcpUrl: input.mcpUrl, agentToken: input.agentToken },
  });
  const resumable = input.fullAccess ? canResume(input.kind) || canResumeAnswer(input.kind) : canResumeAnswer(input.kind);
  const rawSessionId = extractSessionId(stdout, stderr);
  const sessionId = resumable ? rawSessionId ?? input.sessionId : undefined;
  const resolved = resolveCliContext(input.kind, stdout, {
    sessionId: rawSessionId ?? input.sessionId,
    fallbackModel: input.tune?.model,
    env: { ...process.env, ...spec.env },
  });
  return {
    text: resolved.text,
    tokensUsed: resolved.tokensUsed,
    inputTokens: resolved.inputTokens,
    outputTokens: resolved.outputTokens,
    ...(resolved.contextTokens ? { contextTokens: resolved.contextTokens } : {}),
    ...(resolved.cumulativeUsageOnly ? { cumulativeUsageOnly: true } : {}),
    ...(resolved.contextLimit ? { contextLimit: resolved.contextLimit } : {}),
    model: resolved.model,
    costCentsUsed: resolved.costCentsUsed,
    ...(sessionId ? { sessionId } : {}),
  };
};

/** Asks a command line for a word, to see whether its plan is there again. Throws QuotaError only on explicit auth/quota errors; throws ProbeUnknownError otherwise (always unknown in SSH/non-GUI sessions). */
export async function defaultCliProbe(kind: AgentKind, cwd: string, tune?: CliTune, sessionCheck?: GuiSessionCheck): Promise<AgentQuotaProbe> {
  const session = sessionCheck ?? detectGuiSession();
  if (!session.guiAvailable) {
    throw new ProbeUnknownError(guiSessionUnknownProbe(session));
  }
  const spec = buildAnswerInvocation(kind, cwd, "Reply with: ok", tune);
  const { stdout } = await runCli(kind, spec, cwd, { timeout: 3 * 60_000, probe: true });
  return {
    outcome: "ok",
    command: formatProbeCommand(findCli(kind) ?? spec.binary, spec.args),
    exitCode: 0,
    output: sanitizeProbeOutput(stdout, 400),
    basis: "Probe succeeded (exit 0)",
    at: new Date().toISOString(),
    source: "probe",
  };
}

/** Spawns the configured CLI adapter in headless mode inside the isolated git worktree, reusing the task's CLI session when available. */
export const defaultCliExecutor: AgentExecutor = async (input) => {
  const tryResume = input.mode === "implement" && !!input.sessionId && canResume(input.kind);
  let stdout = "";
  let stderr = "";
  let resumed = false;
  let specEnv: Record<string, string> = {};

  if (tryResume) {
    const resumePrompt = [input.followUpPrompt || buildResumePrompt(input), input.moved ? movedSection(input.moved) : LATER_WINS].join("\n\n");
    const resumeSpec = buildCliInvocation(input, resumePrompt, input.sessionId);
    try {
      const out = await runCli(input.kind, resumeSpec, input.worktreePath, {
        signal: input.signal,
        onActivity: input.onActivity,
        onProgress: input.onProgress,
        logDir: input.logDir,
        gitCredential: { mcpUrl: input.mcpUrl, agentToken: input.agentToken },
      });
      stdout = out.stdout;
      stderr = out.stderr;
      specEnv = resumeSpec.env;
      resumed = true;
    } catch (err) {
      if (input.signal?.aborted || err instanceof QuotaError) throw err;
      // Session expired or unavailable on this machine: seamlessly fall back to a fresh session with full context.
    }
  }

  if (!resumed) {
    const freshPrompt = [buildAgentPrompt(input), input.followUpPrompt && `### New Instructions from User\n${input.followUpPrompt}`, input.moved && movedSection(input.moved)].filter(Boolean).join("\n\n");
    const spec = buildCliInvocation(input, freshPrompt);
    const out = await runCli(input.kind, spec, input.worktreePath, {
      signal: input.signal,
      onActivity: input.onActivity,
      onProgress: input.onProgress,
      logDir: input.logDir,
      gitCredential: { mcpUrl: input.mcpUrl, agentToken: input.agentToken },
    });
    stdout = out.stdout;
    stderr = out.stderr;
    specEnv = spec.env;
  }

  const sessionId = extractSessionId(stdout, stderr) ?? (resumed ? input.sessionId : undefined);
  const resolved = resolveCliContext(input.kind, stdout, {
    sessionId,
    fallbackModel: input.tune?.model,
    env: { ...process.env, ...specEnv },
  });
  return {
    summary: resolved.text.slice(0, 8000),
    stderr: stderr.trim().slice(-800),
    tokensUsed: resolved.tokensUsed,
    inputTokens: resolved.inputTokens,
    outputTokens: resolved.outputTokens,
    ...(resolved.contextTokens ? { contextTokens: resolved.contextTokens } : {}),
    ...(resolved.contextLimit ? { contextLimit: resolved.contextLimit } : {}),
    model: resolved.model,
    costCentsUsed: resolved.costCentsUsed,
    reviewVerdict: resolved.reviewVerdict,
    reviewComment: resolved.reviewComment,
    question: input.mode === "implement" ? parseQuestion(resolved.text) : undefined,
    testResult: testsIn(resolved.text),
    quotaLow: nearlyUsedUp(stderr),
    ...(sessionId ? { sessionId } : {}),
  };
};

/** What each command line said of its plan, the last time it was run. */
const plansSaid = new Map<AgentKind, AgentPlan>();

/** How much of its plan was used when that was last told: written down by Codex/Claude Code, or said by Claude Code as it works. */
export function planTold(kind: AgentKind, home: string, env: Record<string, string | undefined> = process.env): AgentPlan | null {
  // API-key and gateway logins have no ChatGPT / Claude subscription windows.
  if (accountHasBoundApiKey(home, env)) return null;
  const written = kind === "codex" || kind === "claude-code" ? planUsage(kind, home, new Date(), env) : null;
  const fromDisk = written?.windows?.length ? { at: written.at.toISOString(), windows: written.windows } : null;
  const fromRun = plansSaid.get(kind) ?? null;
  if (fromDisk && fromRun) return new Date(fromDisk.at) >= new Date(fromRun.at) ? fromDisk : fromRun;
  return fromDisk ?? fromRun;
}

/** Command lines that can be asked for their plan without starting a turn. */
const PLAN_ASK: Partial<Record<string, string[]>> = {
  "grok-build": ["usage", "--json"],
  "gemini-cli": ["usage", "--json"],
  copilot: ["usage", "--json"],
  "qwen-code": ["usage", "--json"],
  opencode: ["usage", "--json"],
};

/** Asks a command line for its plan, where it has a command for that: no model is called, nothing of the plan is used. Failures never block tasks. */
export async function askPlan(kind: AgentKind, home: string, env: Record<string, string | undefined> = process.env): Promise<void> {
  if (accountHasBoundApiKey(home, env)) return;
  const file = findCli(kind, home);
  if (!file) return;
  const spawnEnv = isolatedCliSpawnEnv(kind, home, cliEnv(home, {}, env));
  const ask = (args: string[]) =>
    new Promise<string>((resolve, reject) => {
      const spawnArgs = kind === "antigravity" ? antigravityIsolationArgs(args, spawnEnv) : args;
      const child = execFile(file, spawnArgs, { cwd: home, env: spawnEnv, timeout: 30_000 }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
      child.stdin?.end();
    });
  if (kind === "antigravity") {
    const [major = 0, minor = 0, patch = 0] = (/\d+\.\d+\.\d+/.exec(await ask(["--version"]))?.[0] ?? "").split(".").map(Number);
    // `agy usage` came with 1.5.22.
    const hasUsage = major > 1 || (major === 1 && (minor > 5 || (minor === 5 && patch >= 22)));
    const since = new Date();
    const plan = antigravityPlan(await ask(hasUsage ? ["usage", "--json"] : ["-p", "/usage", "--output-format", "json"]));
    if (plan) plansSaid.set(kind, plan);
    noteAntigravityUsual(spawnEnv.HOME || home, since);
    return;
  }
  const args = PLAN_ASK[kind];
  if (!args) return;
  try {
    const plan = usageJsonPlan(await ask(args));
    if (plan) plansSaid.set(kind, plan);
  } catch {
    // This command line has no usage JSON, or the ask failed: keep the last known plan.
  }
}

/** Runs a command line to its end, and gives what it printed. */
async function runCli(
  kind: AgentKind,
  spec: CliInvocationSpec,
  cwd: string,
  {
    onActivity,
    onProgress,
    probe,
    logDir,
    gitCredential,
    timeout,
    ...opts
  }: {
    timeout?: number;
    signal?: AbortSignal;
    onActivity?: OnActivity;
    onProgress?: (p: RunProgress) => void;
    probe?: boolean;
    logDir?: string;
    gitCredential?: { mcpUrl?: string; agentToken?: string };
  } = {},
): Promise<{ stdout: string; stderr: string }> {
  const streams = spec.args.includes("stream-json") || (kind === "codex" && spec.args.includes("--json"));
  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  const binary = findCli(kind) ?? spec.binary;
  const spawnEnv: NodeJS.ProcessEnv = {
    GIT_TERMINAL_PROMPT: "0",
    GCM_INTERACTIVE: "never",
    ...isolatedCliSpawnEnv(kind, os.homedir(), cliEnv(os.homedir(), spec.env)),
  };
  if (gitCredential?.mcpUrl && gitCredential?.agentToken && process.argv[1]) {
    try {
      const u = new URL(gitCredential.mcpUrl);
      const basePath = u.pathname.replace(/\/mcp\/?$/, "");
      spawnEnv.NOOTION_CREDENTIAL_URL = `${u.origin}${basePath}/api/github/clone-credential`;
      spawnEnv.NOOTION_AGENT_TOKEN = gitCredential.agentToken;
      const baseCount = Number.parseInt(spawnEnv.GIT_CONFIG_COUNT ?? "0", 10) || 0;
      spawnEnv[`GIT_CONFIG_KEY_${baseCount}`] = "credential.https://github.com.useHttpPath";
      spawnEnv[`GIT_CONFIG_VALUE_${baseCount}`] = "true";
      spawnEnv[`GIT_CONFIG_KEY_${baseCount + 1}`] = "credential.https://github.com.helper";
      // Clear inherited GitHub helpers before installing this user's helper.
      spawnEnv[`GIT_CONFIG_VALUE_${baseCount + 1}`] = "";
      spawnEnv[`GIT_CONFIG_KEY_${baseCount + 2}`] = "credential.https://github.com.helper";
      spawnEnv[`GIT_CONFIG_VALUE_${baseCount + 2}`] = `!${JSON.stringify(process.execPath)} ${JSON.stringify(process.argv[1])} git-credential`;
      spawnEnv.GIT_CONFIG_COUNT = String(baseCount + 3);
    } catch {
      // Ignore malformed mcpUrl.
    }
  }
  const spawnArgs = kind === "antigravity" ? antigravityIsolationArgs(spec.args, spawnEnv) : spec.args;
  const command = formatProbeCommand(binary, spawnArgs);
  const source = probe ? "probe" : "execution";

  if (opts.signal?.aborted) {
    throw new Error(typeof opts.signal.reason === "string" && opts.signal.reason ? opts.signal.reason : "aborted");
  }
  let exitCode: number | null;
  let timedOut = false;
  try {
    exitCode = await new Promise<number | null>((resolve, reject) => {
      let forceKillTimer: ReturnType<typeof setTimeout> | null = null;
      let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
      let toolWatcher: ReturnType<typeof watchToolStream> | null = null;
      let runWatcher: ReturnType<typeof watchRun> | null = null;
      // Told on the way: a long run, or one stopped before its end, says how much of the plan is used all the same.
      const limits: string[] = [];
      const planWatcher = streams
        ? lineReader((line) => {
            if (!line.includes('"rate_limit_event"')) return;
            const plan = planIn(`[${[...limits, line].join(",")}]`);
            if (!plan) return;
            limits.push(line);
            plansSaid.set(kind, plan);
          })
        : null;
      const finishWatchers = () => {
        planWatcher?.flush();
        if (forceKillTimer) clearTimeout(forceKillTimer);
        if (timeoutTimer) clearTimeout(timeoutTimer);
        toolWatcher?.flush();
        runWatcher?.flush();
      };
      const child = spawn(binary, spawnArgs, {
        cwd,
        env: spawnEnv,
        stdio: ["ignore", "pipe", "pipe"],
        ...opts,
      });
      const onSignalAbort = () => {
        if (forceKillTimer) return;
        forceKillTimer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // Already exited.
          }
        }, 1500);
        forceKillTimer.unref?.();
      };
      opts.signal?.addEventListener("abort", onSignalAbort, { once: true });
      if (timeout) {
        timeoutTimer = setTimeout(() => {
          timedOut = true;
          try {
            child.kill("SIGTERM");
          } catch {
            // Already exited.
          }
          onSignalAbort();
        }, timeout);
        timeoutTimer.unref?.();
      }
      child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
      if (planWatcher) child.stdout.on("data", planWatcher);
      child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
      if (onProgress && streams) {
        runWatcher = watchRun(onProgress);
        child.stdout.on("data", runWatcher);
      }
      if (onActivity) {
        if (streams) {
          toolWatcher = watchToolStream(cwd, onActivity, logDir);
          child.stdout.on("data", toolWatcher);
          child.stdout.on("end", () => {
            toolWatcher?.flush();
            runWatcher?.flush();
          });
        }
        for (const out of [child.stdout, child.stderr]) out.on("data", () => onActivity(null));
      }
      child.on("error", (err) => {
        opts.signal?.removeEventListener("abort", onSignalAbort);
        finishWatchers();
        reject(err);
      });
      child.on("close", (code, sig) => {
        opts.signal?.removeEventListener("abort", onSignalAbort);
        finishWatchers();
        resolve(sig ? null : (code ?? 1));
      });
    });
  } catch (err) {
    if (probe) {
      throw new ProbeUnknownError({
        outcome: "unknown",
        command,
        exitCode: null,
        output: sanitizeProbeOutput((err as Error).message, 400),
        basis: "Probe process error/timeout — treated as unknown (non-blocking)",
        at: new Date().toISOString(),
        source: "probe",
      });
    }
    throw err;
  }
  if (timedOut && probe) {
    throw new ProbeUnknownError({ outcome: "unknown", command, exitCode, output: "timeout", basis: "Probe process error/timeout — treated as unknown (non-blocking)", at: new Date().toISOString(), source: "probe" });
  }
  if (timedOut) {
    // Said plainly: a bare "exited with code 143" hid that the runner itself stopped it.
    throw new Error(
      `${spec.binary} was stopped by the runner after ${Math.round((timeout ?? 0) / 60_000)} minutes without finishing (timeout, exit ${exitCode ?? "signal"}). ${sanitizeProbeOutput(stderr0(stderrChunks, stdoutChunks), 400)}`.trim(),
    );
  }
  if (opts.signal?.aborted) {
    throw new Error(typeof opts.signal.reason === "string" && opts.signal.reason ? opts.signal.reason : "aborted");
  }

  const printed = Buffer.concat(stdoutChunks).toString("utf8");
  const stdout = streams || (kind === "codex" && spec.args.includes("--json")) ? asOneAnswer(printed) : printed;
  const stderr = Buffer.concat(stderrChunks).toString("utf8");
  const plan = streams ? null : planIn(stdout);
  if (plan) plansSaid.set(kind, plan);
  // Some say with exit code 0 that they couldn't.
  const failed = exitCode === 0 ? errorIn(stdout) : null;
  if (exitCode !== 0 || failed) {
    const classified = classifyCliFailure({
      command,
      exitCode,
      stdout: errorIn(stdout) ?? stdout,
      stderr,
      parsedError: failed,
      source,
    });
    if (classified.error) throw classified.error;
    if (probe) throw new ProbeUnknownError(classified.probe);
  }
  if (failed) throw new Error(`${spec.binary}: ${sanitizeProbeOutput(failed, 800)}`);
  if (exitCode !== 0) {
    const detail = sanitizeProbeOutput(stderr || stdout, 800);
    const permission = spawnArgs.filter((a) => /always-approve|permission-mode|acceptEdits|dangerously-skip-permissions|no-ask-user|sandbox/.test(a)).join(" ");
    throw new Error(
      `${cliExitHint(spec.binary, exitCode, detail || `${spec.binary} exited with code ${exitCode ?? "signal"}`)}${permission ? ` [${permission}]` : ""}`,
    );
  }
  return { stdout, stderr };
}

function stderr0(err: Buffer[], out: Buffer[]): string {
  return Buffer.concat(err).toString("utf8") || Buffer.concat(out).toString("utf8");
}

/** What a JSON answer says went wrong. */
function errorIn(stdout: string): string | null {
  try {
    const whole = JSON.parse(stdout) as unknown;
    // Of all that happened, the answer: something may be told after it.
    const parsed = (Array.isArray(whole) ? ((whole as { type?: string }[]).filter((e) => e?.type === "result").at(-1) ?? whole.at(-1)) : whole) as {
      is_error?: boolean;
      type?: string;
      subtype?: string;
      stopReason?: string;
      stop_reason?: string;
      message?: unknown;
      errors?: unknown[];
      result?: unknown;
      error?: string | { message?: unknown };
    };
    if (!parsed || (!parsed.is_error && !parsed.error && parsed.type !== "error")) return null;
    // `result` may only be the assistant's unfinished commentary, not the failure.
    if (typeof parsed.error === "string" && parsed.error) return parsed.error;
    if (typeof parsed.error === "object" && typeof parsed.error?.message === "string") return parsed.error.message;
    const errors = parsed.errors?.filter((e): e is string => typeof e === "string" && Boolean(e));
    if (errors?.length) return errors.join("\n");
    if (typeof parsed.message === "string" && parsed.message) return parsed.message;
    const reason = parsed.stopReason ?? parsed.stop_reason ?? parsed.subtype;
    if (reason) {
      const partial = typeof parsed.result === "string" && parsed.result ? ` Partial output: ${parsed.result}` : "";
      return cliExitHint("CLI", null, `CLI reported failure (${reason}).${partial}`);
    }
    return typeof parsed.result === "string" ? parsed.result : "CLI reported an error without a message";
  } catch {
    return null;
  }
}
