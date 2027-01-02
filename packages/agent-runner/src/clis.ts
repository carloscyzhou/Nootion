import { execFile, spawn, spawnSync } from "node:child_process";
import { createInterface } from "node:readline";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AGENT_CLI_KINDS, CLAUDE_CODE_MODELS, agentKindOf, isBuiltInCli, type AgentCliKind, type AgentKind, type AgentModel, type AgentTuning } from "@nootion/shared";
import { effectiveContextWindow } from "./activity.js";
import { DEFAULT_ALLOWED_COMMANDS } from "./security.js";

export interface CliInvocationSpec {
  binary: string;
  args: string[];
  env: Record<string, string>;
}

/** The model a command line is started with, and how hard it thinks; empty: as set there. */
export interface CliTune {
  model?: string;
  effort?: string;
}

/** How a command line is run without anyone in front of it: for a task, in its worktree, and to answer, changing nothing. */
interface Cli {
  binary: string;
  /** Where its own installer puts it, from the home folder. */
  dirs?: string[];
  work: (prompt: string, dir: string) => { args: string[]; env?: Record<string, string> };
  /** Continue an existing CLI session on the same task, when the CLI supports it. */
  resume?: (prompt: string, dir: string, sessionId: string) => { args: string[]; env?: Record<string, string> };
  answer: (prompt: string, dir: string) => { args: string[]; env?: Record<string, string> };
  /** What makes an answer go on in an earlier session, beside its other options; none: each begins anew. */
  resumeAnswer?: (sessionId: string) => string[];
  /** Its options for them, after its subcommand when it has one. */
  tune: { model?: (model: string) => string[]; effort?: (effort: string) => string[]; after?: number };
  /** From the least to the most. */
  efforts: string[];
  /** Its models: those it lists when asked, or names that always stand for its latest ones. */
  models: AgentModel[] | { args: string[]; read: (out: string) => AgentModel[] };
}

const upTo = (...efforts: string[]) => efforts;
const LEVELS = upTo("low", "medium", "high", "xhigh", "max");
const flag = (name: string) => (value: string) => [name, value];

/** The models of a list made for people: the first word of each line, when it looks like the name of one. */
export const modelsListed = (out: string): AgentModel[] =>
  [
    ...new Set(
      out.split("\n").flatMap((line) => /^\s*(?:[*•❯>-]\s+)?([a-z0-9][\w.:/@]*[-/][\w.:/@-]*)(?=\s|$|,)/.exec(line.replace(/\u001b\[[\d;]*m/g, ""))?.[1] ?? []),
    ),
  ].map((id) => ({ id }));

/** Antigravity's models by the name it shows: "Gemini Neon (High)", all its log says of the one it takes. */
const antigravityIds = new Map<string, string>();
let antigravityUsual: string | undefined;
/** The model a command line last said it takes when none is named. */
const cliUsual = new Map<AgentKind, string>();

/** Remembers the default model named in a CLI's own model list. */
export function noteCliUsual(kind: AgentKind, out: string): void {
  const named =
    /(?:Default model|default model)\s*:\s*([A-Za-z0-9][\w.:/@+[\]-]{0,119})/i.exec(out)?.[1] ??
    /^\s*[*•]\s+([A-Za-z0-9][\w.:/@+[\]-]{0,119})\s+\(default\)/im.exec(out)?.[1];
  if (named) cliUsual.set(kind, named);
}
const antigravityModels = (out: string): AgentModel[] => {
  for (const [, id, name] of out.matchAll(/^([\w.:/@-]+)\t(.+?)\s*$/gm)) antigravityIds.set(name!, id!);
  return modelsListed(out);
};

/**
 * Antigravity has no command for the model it takes by itself, but writes it in the log of each start: here of the first
 * one since then, which is the one that was asked for its plan, without a model being named.
 */
export function noteAntigravityUsual(home: string, since: Date): void {
  const two = (n: number) => String(n).padStart(2, "0");
  const day = `${since.getFullYear()}${two(since.getMonth() + 1)}${two(since.getDate())}`;
  const from = `cli-${day}_${two(since.getHours())}${two(since.getMinutes())}${two(since.getSeconds())}.log`;
  const dir = path.join(home, ".gemini", "antigravity-cli", "log");
  try {
    const log = fs.readdirSync(dir).filter((f) => /^cli-\d{8}_\d{6}\.log$/.test(f) && f >= from).sort()[0];
    const label = log && /selected model.*?label="([^"]+)"/.exec(fs.readFileSync(path.join(dir, log), "utf8"))?.[1];
    if (label) antigravityUsual = label;
  } catch {
    // Another version, that keeps no such log: nothing is said of it.
  }
}

/** Codex tells its models as data, each with how hard it can think and its effective context window. */
export function codexModels(out: string): AgentModel[] {
  const { models } = JSON.parse(out) as {
    models: {
      slug: string;
      visibility?: string;
      supported_reasoning_levels?: { effort: string }[];
      context_window?: number;
      effective_context_window_percent?: number;
    }[];
  };
  return models
    .filter((m) => m.visibility !== "hide")
    .map((m) => {
      const cw = effectiveContextWindow(m.context_window, m.effective_context_window_percent);
      return {
        id: m.slug,
        efforts: (m.supported_reasoning_levels ?? []).map((l) => l.effort),
        ...(cw ? { contextWindow: cw } : {}),
      };
    });
}

/**
 * Reads a Codex model's real effective context window from trusted local Codex files
 * (`config.toml` explicit `model_context_window` override or `models_cache.json`).
 * Returns `null` when absent — never guesses.
 */
export function readLocalCodexModelContextLimit(
  model: string | null | undefined,
  home = os.homedir(),
  env: Record<string, string | undefined> = process.env,
): number | null {
  const codexDir = env.CODEX_HOME || path.join(env.NOOTION_CLI_CONFIG_DIR || home, ".codex");
  // Explicit user-configured model_context_window in top-level config.toml takes priority.
  try {
    const top = fs.readFileSync(path.join(codexDir, "config.toml"), "utf8").split(/^\s*\[/m)[0] ?? "";
    const raw = /^\s*model_context_window\s*=\s*(\d+)/m.exec(top)?.[1];
    const parsed = raw ? Number.parseInt(raw, 10) : 0;
    if (Number.isFinite(parsed) && parsed >= 1000) return parsed;
  } catch {
    // No config.toml.
  }
  const wanted = model?.trim().toLowerCase();
  if (!wanted) return null;
  try {
    const cache = JSON.parse(fs.readFileSync(path.join(codexDir, "models_cache.json"), "utf8")) as {
      models?: { slug?: string; context_window?: number; effective_context_window_percent?: number }[];
    };
    const match = (cache.models ?? []).find((m) => typeof m.slug === "string" && m.slug.trim().toLowerCase() === wanted);
    const cw = match ? effectiveContextWindow(match.context_window, match.effective_context_window_percent) : undefined;
    if (cw) return cw;
  } catch {
    // No models_cache.json.
  }
  return null;
}

/** The tools of Nootion that change nothing, which an answer may use. */
const READING = [
  "read_page",
  "search",
  "list_pages",
  "task_list",
  "context_pack",
  "agent_list",
  "agent_events",
  "message_thread",
  "project_list",
  "skill_list",
  "skill_get",
];
const SERVER = "nootion-agent";
const commands = (rule: (command: string) => string) => DEFAULT_ALLOWED_COMMANDS.map(rule);
const each = (flag: string, values: string[]) => values.map((v) => `${flag}=${v}`);
const CLAUDE_DISALLOWED = ["Bash(git push --force*)", "Bash(git push -f*)", "Bash(git reset --hard*)", "Bash(rm -rf /*)", "Bash(rm -rf ~*)", "Bash(sudo *)"];
const CLAUDE_ALLOWED = ["Read", "Edit", "Write", "Glob", "Grep", "Bash", "WebFetch", "WebSearch", "Agent", "Task", "Skill", `mcp__${SERVER}`];

/** Each is allowed to edit its worktree, to run the usual commands of development and to use Nootion's tools, as far as it can be told so. */
const CLIS: Record<AgentCliKind, Cli> = {
  codex: {
    binary: "codex",
    // Older versions know no option of its own for it.
    tune: { model: flag("--model"), effort: (effort) => ["-c", `model_reasoning_effort="${effort}"`], after: 1 },
    efforts: LEVELS,
    models: { args: ["debug", "models"], read: codexModels },
    // Full access: agents must commit and push, and workspace-write makes .git read-only and cuts the network. See docs/SANDBOX.md.
    work: (prompt, dir) => ({ args: ["exec", "--cd", dir, "--json", "--sandbox", "danger-full-access", prompt] }),
    resume: (prompt, dir, sessionId) => ({ args: ["exec", "--cd", dir, "--sandbox", "danger-full-access", "resume", "--json", sessionId, prompt] }),
    answer: (prompt, dir) => ({ args: ["exec", "--cd", dir, "--json", "--skip-git-repo-check", "--sandbox", "read-only", prompt] }),
  },
  "claude-code": {
    binary: "claude",
    tune: { model: flag("--model"), effort: flag("--effort") },
    efforts: LEVELS,
    models: CLAUDE_CODE_MODELS.map((id) => ({ id })),
    dirs: [".claude/local"],
    work: (prompt) => ({
      args: [
        "-p",
        prompt,
        // With all that happens, as it happens: what it does is shown meanwhile, and how much of the plan is used is told on the way.
        "--output-format",
        "stream-json",
        "--verbose",
        "--permission-mode",
        "acceptEdits",
        "--disallowedTools",
        CLAUDE_DISALLOWED.join(","),
        "--allowedTools",
        CLAUDE_ALLOWED.join(","),
      ],
    }),
    resume: (prompt, _dir, sessionId) => ({
      args: [
        "-p",
        prompt,
        "--resume",
        sessionId,
        "--output-format",
        "stream-json",
        "--verbose",
        "--permission-mode",
        "acceptEdits",
        "--disallowedTools",
        CLAUDE_DISALLOWED.join(","),
        "--allowedTools",
        CLAUDE_ALLOWED.join(","),
      ],
    }),
    answer: (prompt) => ({
      args: [
        "-p",
        prompt,
        "--output-format",
        "stream-json",
        "--verbose",
        "--allowedTools",
        ["Read", "Glob", "Grep", ...READING.map((t) => `mcp__${SERVER}__${t}`)].join(","),
      ],
    }),
    resumeAnswer: flag("--resume"),
  },
  antigravity: {
    binary: "agy",
    tune: { model: flag("--model"), effort: flag("--effort") },
    efforts: LEVELS,
    models: { args: ["models"], read: antigravityModels },
    // Knows no option for the folder: it works in the one it is started in.
    // Without anyone to ask it refuses every tool that needs a yes, Nootion's too, and has no option to allow only some.
    work: (prompt) => ({ args: ["-p", prompt, "--dangerously-skip-permissions", "--output-format", "stream-json"] }),
    answer: (prompt) => ({ args: ["-p", prompt, "--output-format", "stream-json"] }),
    resumeAnswer: flag("--conversation"),
  },
  "gemini-cli": {
    binary: "gemini",
    tune: { model: flag("--model") },
    efforts: [],
    models: { args: ["--list-models"], read: modelsListed },
    work: (prompt) => ({
      args: [
        "-p",
        prompt,
        "--output-format",
        "stream-json",
        "--skip-trust",
        "--approval-mode",
        "auto_edit",
        "--allowed-tools",
        commands((c) => `run_shell_command(${c})`).join(","),
      ],
    }),
    answer: (prompt) => ({ args: ["-p", prompt, "--output-format", "stream-json", "--skip-trust", "--approval-mode", "plan"] }),
  },
  "grok-build": {
    binary: "grok",
    resumeAnswer: flag("--resume"),
    tune: { model: flag("--model"), effort: flag("--reasoning-effort") },
    efforts: LEVELS,
    models: { args: ["models"], read: modelsListed },
    dirs: [".grok/bin"],
    work: (prompt) => ({
      args: [
        // Grok's acceptEdits still asks for every unlisted shell command, and a headless
        // `-p` run has no one to approve, so the whole turn is cancelled. Unattended runs
        // use --always-approve (Grok's documented mode for scripts/CI); --deny still applies.
        ...["-p", prompt, "--output-format", "stream-json", "--include-partial-messages", "--no-auto-update", "--always-approve"],
        ...each("--deny", ["Bash(git push --force*)", "Bash(git push -f*)"]),
      ],
    }),
    answer: (prompt) => ({
      args: [
        "-p",
        prompt,
        "--output-format",
        "stream-json",
        "--include-partial-messages",
        "--no-auto-update",
        "--permission-mode",
        "plan",
        ...each(
          "--allow",
          READING.map((tool) => `mcp__${SERVER}__${tool}`),
        ),
      ],
    }),
  },
  copilot: {
    binary: "copilot",
    tune: { model: flag("--model"), effort: flag("--reasoning-effort") },
    efforts: LEVELS,
    models: [],
    work: (prompt) => ({
      args: [
        "-p",
        prompt,
        "--silent",
        "--no-ask-user",
        ...each("--allow-tool", ["write", SERVER, ...commands((c) => `shell(${c}:*)`)]),
        ...each("--deny-tool", ["shell(git push --force)"]),
      ],
    }),
    answer: (prompt) => ({
      args: [
        "-p",
        prompt,
        "--silent",
        "--no-ask-user",
        ...each(
          "--allow-tool",
          READING.map((t) => `${SERVER}(${t})`),
        ),
        ...each("--deny-tool", ["write", "shell"]),
      ],
    }),
  },
  "qwen-code": {
    binary: "qwen",
    tune: { model: flag("--model") },
    efforts: [],
    models: [],
    work: (prompt) => ({
      args: ["-p", prompt, "--output-format", "json", "--approval-mode", "auto-edit", "--allowed-tools", commands((c) => `run_shell_command(${c})`).join(",")],
    }),
    answer: (prompt) => ({ args: ["-p", prompt, "--output-format", "json", "--approval-mode", "plan"] }),
  },
  opencode: {
    binary: "opencode",
    tune: { model: flag("--model"), effort: flag("--variant"), after: 1 },
    efforts: upTo("minimal", "low", "medium", "high", "max"),
    models: { args: ["models"], read: modelsListed },
    dirs: [".opencode/bin"],
    work: (prompt) => ({
      args: ["run", prompt],
      env: {
        OPENCODE_PERMISSION: JSON.stringify({
          edit: "allow",
          external_directory: "deny",
          bash: {
            "*": "deny",
            ...Object.fromEntries(commands((c) => `${c} *`).map((c) => [c, "allow"])),
            ls: "allow",
            "git push --force*": "deny",
            "git push -f*": "deny",
          },
        }),
      },
    }),
    answer: (prompt) => ({ args: ["run", prompt], env: { OPENCODE_PERMISSION: JSON.stringify({ edit: "deny", bash: "deny", external_directory: "deny" }) } }),
  },
};

// --- Command lines this runner doesn't know, described on the computer itself: Nootion can't add or change one ---

/** One of ~/.nootion/clis.json, by its kind. In the arguments, {prompt}, {dir}, {model} and {effort} are replaced. */
export interface OwnCli {
  command: string;
  args: string[];
  /** How it answers a message without changing anything; it answers none when this isn't told. */
  answer?: string[];
  /** Its options for a model and for how hard it thinks, put before the others: ["--model", "{model}"]. */
  model?: string[];
  effort?: string[];
  /** The models and the levels to choose from. */
  models?: string[];
  efforts?: string[];
}

const ownPath = (home: string) => path.join(home, ".nootion", "clis.json");

export function ownClis(home = os.homedir()): Record<string, OwnCli> {
  let read: unknown;
  try {
    read = JSON.parse(fs.readFileSync(ownPath(home), "utf8"));
  } catch {
    return {};
  }
  const words = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");
  return Object.fromEntries(
    Object.entries((read ?? {}) as Record<string, Partial<OwnCli>>).filter(
      ([kind, c]) =>
        agentKindOf(kind) === kind &&
        !isBuiltInCli(kind) &&
        !!c &&
        typeof c.command === "string" &&
        words(c.args) &&
        [c.answer, c.model, c.effort, c.models, c.efforts].every((v) => v === undefined || words(v)),
    ),
  ) as Record<string, OwnCli>;
}

export function saveOwnCli(kind: AgentKind, cli: OwnCli, home = os.homedir()) {
  fs.mkdirSync(path.dirname(ownPath(home)), { recursive: true });
  fs.writeFileSync(ownPath(home), `${JSON.stringify({ ...ownClis(home), [kind]: cli }, null, 2)}\n`, { mode: 0o600 });
}

const fill = (args: string[], prompt: string, dir: string) => args.map((a) => a.replaceAll("{dir}", () => dir).replaceAll("{prompt}", () => prompt));

function cliOf(kind: AgentKind, home: string): Cli | null {
  if (isBuiltInCli(kind)) return CLIS[kind];
  const own = ownClis(home)[kind];
  if (!own) return null;
  return {
    binary: own.command,
    work: (prompt, dir) => ({ args: fill(own.args, prompt, dir) }),
    answer: (prompt, dir) => {
      if (!own.answer) throw new Error(`No command answers for "${kind}".`);
      return { args: fill(own.answer, prompt, dir) };
    },
    tune: {
      ...(own.model ? { model: (model) => own.model!.map((a) => a.replaceAll("{model}", () => model)) } : {}),
      ...(own.effort ? { effort: (effort) => own.effort!.map((a) => a.replaceAll("{effort}", () => effort)) } : {}),
    },
    efforts: own.effort ? (own.efforts ?? LEVELS) : [],
    models: (own.models ?? []).map((id) => ({ id })),
  };
}

export const canAnswer = (kind: AgentKind, home = os.homedir()) => isBuiltInCli(kind) || !!ownClis(home)[kind]?.answer;
export const canResumeAnswer = (kind: AgentKind, home = os.homedir()) => !!cliOf(kind, home)?.resumeAnswer;
export const canResume = (kind: AgentKind, home = os.homedir()) => !!cliOf(kind, home)?.resume;

/** The command for a task, or for an answer. */
export function invocation(
  kind: AgentKind,
  what: "work" | "answer",
  prompt: string,
  dir: string,
  home = os.homedir(),
  tune: CliTune = {},
  sessionId?: string,
): CliInvocationSpec {
  const cli = cliOf(kind, home);
  if (!cli) throw new Error(`Nothing is known of a command line "${kind}": describe it in ~/.nootion/clis.json.`);
  const built = what === "work" && sessionId && cli.resume ? cli.resume(prompt, dir, sessionId) : cli[what](prompt, dir);
  if (sessionId && cli.resumeAnswer && (what === "answer" || (what === "work" && !cli.resume))) built.args.push(...cli.resumeAnswer(sessionId));
  const spec = { binary: cli.binary, env: {}, ...built };
  const options = [...((tune.model && cli.tune.model?.(tune.model)) || []), ...((tune.effort && cli.tune.effort?.(tune.effort)) || [])];
  const at = cli.tune.after ?? 0;
  return { ...spec, args: [...spec.args.slice(0, at), ...options, ...spec.args.slice(at)] };
}

// The debug catalog has no default marker. Ask this account's CLI without starting a turn.
async function codexDefault(file: string, home: string, env: NodeJS.ProcessEnv): Promise<AgentTuning["defaults"]> {
  const child = spawn(file, ["app-server"], { cwd: home, env, timeout: 15_000, stdio: ["pipe", "pipe", "ignore"] });
  const lines = createInterface({ input: child.stdout });
  child.on("error", () => lines.close());
  child.stdin.on("error", () => lines.close());
  const send = (id: number | undefined, method: string, params: object) =>
    child.stdin.write(JSON.stringify({ id, method, params }) + "\n");
  try {
    send(1, "initialize", { clientInfo: { name: "nootion", version: "1" } });
    for await (const line of lines) {
      const response = JSON.parse(line);
      if (response.error) break;
      if (response.id === 1) {
        send(undefined, "initialized", {});
        send(2, "model/list", {});
      } else if (response.id === 2) {
        const item = response.result?.data?.find((m: { isDefault?: boolean }) => m.isDefault === true);
        if (typeof item?.id === "string" && /^[A-Za-z0-9][\w.:/@+[\]-]{0,119}$/.test(item.id)) {
          const effort = item.defaultReasoningEffort;
          return { model: item.id, ...(typeof effort === "string" && /^[a-z]{1,20}$/.test(effort) ? { effort } : {}) };
        }
        break;
      }
    }
  } finally {
    lines.close();
    child.stdin.end();
    child.kill();
  }
  return undefined;
}

/** Official provider roots; a different Base URL means the account talks to a gateway. */
const OFFICIAL_API_BASE: Partial<Record<AgentKind, string>> = {
  codex: "https://api.openai.com/v1",
  "claude-code": "https://api.anthropic.com",
  "gemini-cli": "https://generativelanguage.googleapis.com",
};

/**
 * Custom gateway Base URL for this CLI, or null when the official provider is used.
 * @param kind CLI whose environment holds the Base URL.
 * @param env Isolated spawn environment.
 */
export function customGatewayBase(kind: AgentKind, env: NodeJS.ProcessEnv): string | null {
  const official = OFFICIAL_API_BASE[kind];
  if (!official) return null;
  const raw =
    kind === "codex" ? env.OPENAI_BASE_URL : kind === "claude-code" ? env.ANTHROPIC_BASE_URL : kind === "gemini-cli" ? env.GOOGLE_GEMINI_BASE_URL : undefined;
  const base = raw?.replace(/\/+$/, "") ?? "";
  return base && base !== official ? base : null;
}

/**
 * Reads model ids from a provider `/models` payload. Keys are never logged.
 * @param kind CLI that will run the chosen model.
 * @param body Parsed JSON from the gateway.
 */
export function modelsFromProviderList(kind: AgentKind, body: unknown): AgentModel[] {
  const rows = Array.isArray((body as { data?: unknown })?.data)
    ? ((body as { data: unknown[] }).data)
    : Array.isArray((body as { models?: unknown })?.models)
      ? ((body as { models: unknown[] }).models)
      : [];
  const ids = rows.flatMap((row) => {
    if (!row || typeof row !== "object") return [];
    const item = row as { id?: unknown; slug?: unknown; name?: unknown };
    const raw = typeof item.id === "string" ? item.id : typeof item.slug === "string" ? item.slug : typeof item.name === "string" ? item.name : "";
    const id = raw.replace(/^models\//, "").trim();
    return id ? [id] : [];
  });
  return [...new Set(ids)].map((id) => (kind === "codex" ? { id, efforts: ["low", "medium", "high", "xhigh", "max"] } : { id }));
}

/**
 * Asks the current Base URL for its model list. Used for gateway logins, whose CLI catalog is the official one.
 * @param kind CLI being listed.
 * @param env Isolated spawn environment with the key and Base URL.
 */
export async function gatewayModelsOf(kind: AgentKind, env: NodeJS.ProcessEnv): Promise<AgentModel[] | null> {
  const base = customGatewayBase(kind, env);
  if (!base) return null;
  const key =
    kind === "codex"
      ? env.OPENAI_API_KEY
      : kind === "claude-code"
        ? env.ANTHROPIC_API_KEY
        : kind === "gemini-cli"
          ? env.GEMINI_API_KEY
          : undefined;
  if (!key) return [];
  const modelsUrl = kind === "claude-code" ? `${base.replace(/\/v1$/, "")}/v1/models` : kind === "gemini-cli" ? `${base}/v1beta/models` : `${base}/models`;
  const headers: Record<string, string> =
    kind === "claude-code"
      ? { "x-api-key": key, "anthropic-version": "2023-06-01" }
      : kind === "gemini-cli"
        ? { "x-goog-api-key": key }
        : { Authorization: `Bearer ${key}` };
  try {
    const res = await fetch(modelsUrl, { headers, redirect: "error", signal: AbortSignal.timeout(15000) });
    if (!res.ok) return [];
    return modelsFromProviderList(kind, await res.json());
  } catch {
    return [];
  }
}

/** What can be chosen for a command line of this computer; its models are asked for, for half a minute at most. */
export async function tuningOf(kind: AgentKind, home = os.homedir(), env: NodeJS.ProcessEnv = process.env): Promise<AgentTuning | null> {
  const cli = cliOf(kind, home);
  const file = findCli(kind, home);
  if (!cli || !file) return null;
  const spawnEnv = isolatedCliSpawnEnv(kind, home, cliEnv(home, {}, env));
  let models: AgentModel[] = [];
  const fromGateway = await gatewayModelsOf(kind, spawnEnv);
  if (fromGateway) models = fromGateway;
  else if (Array.isArray(cli.models)) models = cli.models;
  else {
    const { args, read } = cli.models;
    const spawnArgs = kind === "antigravity" ? antigravityIsolationArgs(args, spawnEnv) : args;
    try {
      const out = await new Promise<string>((resolve, reject) => {
        const child = execFile(file, spawnArgs, { cwd: home, env: spawnEnv, timeout: 30_000, maxBuffer: 32 * 1024 * 1024 }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
        child.stdin?.end();
      });
      models = read(out);
      noteCliUsual(kind, out);
    } catch {
      // Not signed in, or an older version: a model can still be named by hand.
    }
  }
  const known = models.filter((m) => m.id.length <= 120 && /^[A-Za-z0-9][\w.:/@+[\]-]*$/.test(m.id)).slice(0, 300);
  const rawDefaults = kind === "codex" && !defaultsOf(kind, home).model
    ? await codexDefault(file, home, spawnEnv).catch(() => undefined)
    : defaultsOf(kind, home);
  const defaults =
    rawDefaults?.model && known.length && !known.some((m) => m.id === rawDefaults.model || m.aliases?.includes(rawDefaults.model!))
      ? { ...rawDefaults, model: undefined }
      : rawDefaults;
  return { ...(defaults && (defaults.model || defaults.effort) ? { defaults } : {}), model: !!cli.tune.model, models: known, efforts: cli.tune.effort ? cli.efforts : [] };
}

/** What a command line takes when nothing is named, as set in its own settings; empty where it doesn't say. */
export function defaultsOf(kind: AgentKind, home = os.homedir()): NonNullable<AgentTuning["defaults"]> {
  const read = (file: string) => {
    try {
      return fs.readFileSync(file, "utf8");
    } catch {
      return "";
    }
  };
  const named = (v: unknown) => (typeof v === "string" && /^[A-Za-z0-9][\w.:/@+[\]-]{0,119}$/.test(v) ? v : undefined);
  const told = (model: unknown, effort: unknown) => ({ ...(named(model) ? { model: named(model) } : {}), ...(named(effort) ? { effort: named(effort)!.toLowerCase() } : {}) });
  if (kind === "claude-code") {
    try {
      const set = JSON.parse(read(path.join(process.env.CLAUDE_CONFIG_DIR || path.join(home, ".claude"), "settings.json"))) as { model?: unknown; effortLevel?: unknown };
      return told(set.model, set.effortLevel);
    } catch {
      return {};
    }
  }
  if (kind === "codex") {
    // Only what is said before the first table: a profile's own model isn't the usual one.
    const top = read(path.join(process.env.CODEX_HOME || path.join(home, ".codex"), "config.toml")).split(/^\s*\[/m)[0]!;
    const value = (key: string) => new RegExp(`^\\s*${key}\\s*=\\s*["']([^"']+)["']`, "m").exec(top)?.[1];
    return told(value("model"), value("model_reasoning_effort"));
  }
  if (kind === "antigravity") return told(antigravityUsual && antigravityIds.get(antigravityUsual), undefined);
  if (cliUsual.get(kind)) return told(cliUsual.get(kind), undefined);
  if (kind === "gemini-cli") {
    try {
      const set = JSON.parse(read(path.join(home, ".gemini", "settings.json"))) as { model?: unknown };
      const model = typeof set.model === "string" ? set.model : (set.model as { name?: unknown } | undefined)?.name;
      return told(model ?? process.env.GEMINI_MODEL, undefined);
    } catch {
      return told(process.env.GEMINI_MODEL, undefined);
    }
  }
  return {};
}

// --- Finding them ---

/** Where command lines are when they aren't in the PATH, which is the one of when the computer was connected. */
const elsewhere = (binary: string, dirs: string[], home: string): string[] =>
  process.platform === "win32"
    ? [
        path.join(home, ".local", "bin"),
        ...dirs.map((dir) => path.join(home, dir)),
        ...(binary === "agy" ? [path.join(process.env.LOCALAPPDATA || path.join(home, "AppData", "Local"), "agy", "bin")] : []),
        path.join(home, "AppData", "Roaming", "npm"),
        path.dirname(process.execPath),
      ]
    : [
        ...[".local/bin", ...dirs, ".npm-global/bin", ".bun/bin", ".volta/bin", ".cargo/bin", ".deno/bin", "Library/pnpm", ".local/share/pnpm"].map((dir) =>
          path.join(home, dir),
        ),
        "/opt/homebrew/bin",
        "/usr/local/bin",
        // Beside this very Node.js: where its npm installs.
        path.dirname(process.execPath),
        ...(binary === "codex" ? ["/Applications/Codex.app/Contents/Resources", path.join(home, "Applications/Codex.app/Contents/Resources")] : []),
      ];

function runnable(file: string): boolean {
  try {
    if (!fs.statSync(file).isFile()) return false;
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Child process environment that inherits the user's login session variables (HOME, USER, LOGNAME, SHELL, TMPDIR, PATH) so CLIs can access Keychain and config dirs. */
export function cliEnv(home = os.homedir(), extra: Record<string, string> = {}, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  let user = base.USER || base.LOGNAME || "";
  let shell = base.SHELL || "";
  try {
    const info = os.userInfo();
    if (!user) user = info.username;
    if (!shell && info.shell) shell = info.shell;
  } catch {
    // Fallback when userInfo is unavailable.
  }
  return {
    ...base,
    HOME: base.HOME || home,
    ...(user ? { USER: base.USER || user, LOGNAME: base.LOGNAME || user } : {}),
    ...(shell ? { SHELL: shell } : {}),
    TMPDIR: base.TMPDIR || os.tmpdir(),
    PATH: enrichedPath(base.PATH, home),
    ...extra,
  };
}

/**
 * Initializes an isolated macOS login keychain inside `cliDir/Library/Keychains/login.keychain-db`
 * so `agy` running with `HOME=cliDir` never triggers the macOS "Keychain Not Found" modal dialog
 * and never collides with the user's real login keychain.
 */
function ensureIsolatedMacKeychain(cliDir: string, spawnEnv: NodeJS.ProcessEnv): void {
  if (process.platform !== "darwin") return;
  const kcDir = path.join(cliDir, "Library", "Keychains");
  const prefDir = path.join(cliDir, "Library", "Preferences");
  const kcPath = path.join(kcDir, "login.keychain-db");
  if (fs.existsSync(kcPath)) return;
  try {
    fs.mkdirSync(kcDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(prefDir, { recursive: true, mode: 0o700 });
    const opts = { env: spawnEnv, stdio: "ignore" as const, timeout: 5000 };
    spawnSync("security", ["create-keychain", "-p", "nootion-isolated", kcPath], opts);
    spawnSync("security", ["set-keychain-settings", kcPath], opts);
    spawnSync("security", ["list-keychains", "-d", "user", "-s", kcPath], opts);
    spawnSync("security", ["default-keychain", "-d", "user", "-s", kcPath], opts);
  } catch {
    // Best-effort; agy still falls back to file-based token storage.
  }
}

const HOME_ISOLATED_KINDS = new Set<AgentKind>(["antigravity", "copilot", "grok-build", "qwen-code"]);

/**
 * Returns child-process env with per-account isolation for managed runner accounts:
 * - Pre-creates all CLI-specific config directories (`CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `COPILOT_HOME`, `XDG_*`, `GEMINI_CLI_HOME/.gemini`, etc.)
 *   so no CLI fails on startup with "path does not exist".
 * - Isolates `HOME` (preserving `.ssh` and `GIT_CONFIG_GLOBAL`) for CLIs that store credentials directly under `$HOME`
 *   (`antigravity`, `copilot`, `grok-build`, `qwen-code`), plus an isolated macOS keychain for `antigravity`.
 */
export function isolatedCliSpawnEnv(
  kind: AgentKind,
  realHome = os.homedir(),
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const cliDir = env.NOOTION_CLI_CONFIG_DIR;
  if (!cliDir) return env;
  try {
    fs.mkdirSync(cliDir, { recursive: true, mode: 0o700 });
    for (const key of ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "COPILOT_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "GEMINI_CLI_HOME"] as const) {
      const dir = env[key];
      if (dir) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    if (kind === "gemini-cli" || kind === "antigravity") {
      fs.mkdirSync(path.join(cliDir, ".gemini"), { recursive: true, mode: 0o700 });
    } else if (kind === "grok-build") {
      fs.mkdirSync(path.join(cliDir, ".grok"), { recursive: true, mode: 0o700 });
    } else if (kind === "qwen-code") {
      fs.mkdirSync(path.join(cliDir, ".qwen"), { recursive: true, mode: 0o700 });
    }
  } catch {
    // Best-effort setup; CLI can still run.
  }
  Object.assign(env, sharedPackageStoreEnv(realHome, env));
  if (!HOME_ISOLATED_KINDS.has(kind)) return env;
  try {
    const realSsh = path.join(realHome, ".ssh");
    const isoSsh = path.join(cliDir, ".ssh");
    if (fs.existsSync(realSsh) && !fs.existsSync(isoSsh)) {
      fs.symlinkSync(realSsh, isoSsh, "dir");
    }
  } catch {
    // Best-effort setup; CLI can still run.
  }
  const gitConfig = path.join(realHome, ".gitconfig");
  const ghConfig = path.join(realHome, ".config", "gh");
  const nextEnv: NodeJS.ProcessEnv = {
    ...env,
    HOME: cliDir,
    ...(process.platform === "win32" ? { USERPROFILE: cliDir } : {}),
    ...(!env.GIT_CONFIG_GLOBAL && fs.existsSync(gitConfig) ? { GIT_CONFIG_GLOBAL: gitConfig } : {}),
    ...(!env.GH_CONFIG_DIR && fs.existsSync(ghConfig) ? { GH_CONFIG_DIR: ghConfig } : {}),
  };
  if (kind === "antigravity") ensureIsolatedMacKeychain(cliDir, nextEnv);
  Object.assign(nextEnv, sharedPackageStoreEnv(realHome, nextEnv));
  return nextEnv;
}

/** Points package managers, language caches, and browser binaries at the host machine's shared stores so isolated CLI homes do not duplicate gigabytes of caches. */
export function sharedPackageStoreEnv(realHome: string, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const isMac = process.platform === "darwin";
  const cacheRoot = isMac ? path.join(realHome, "Library", "Caches") : path.join(realHome, ".cache");
  const store =
    env.PNPM_STORE_DIR?.trim() ||
    env.npm_config_store_dir?.trim() ||
    (isMac ? path.join(realHome, "Library", "pnpm", "store") : path.join(realHome, ".local", "share", "pnpm", "store"));
  const cache = env.npm_config_cache?.trim() || path.join(realHome, ".npm");
  return {
    PNPM_STORE_DIR: store,
    npm_config_store_dir: store,
    npm_config_cache: cache,
    PNPM_HOME: env.PNPM_HOME?.trim() || (isMac ? path.join(realHome, "Library", "pnpm") : path.join(realHome, ".local", "share", "pnpm")),
    YARN_CACHE_FOLDER: env.YARN_CACHE_FOLDER?.trim() || path.join(cacheRoot, "Yarn"),
    BUN_INSTALL_CACHE_DIR: env.BUN_INSTALL_CACHE_DIR?.trim() || path.join(realHome, ".bun", "install", "cache"),
    COREPACK_HOME: env.COREPACK_HOME?.trim() || path.join(cacheRoot, "node", "corepack"),
    PIP_CACHE_DIR: env.PIP_CACHE_DIR?.trim() || path.join(cacheRoot, "pip"),
    UV_CACHE_DIR: env.UV_CACHE_DIR?.trim() || path.join(cacheRoot, "uv"),
    PLAYWRIGHT_BROWSERS_PATH: env.PLAYWRIGHT_BROWSERS_PATH?.trim() || path.join(cacheRoot, "ms-playwright"),
    PUPPETEER_CACHE_DIR: env.PUPPETEER_CACHE_DIR?.trim() || path.join(cacheRoot, "puppeteer"),
    CYPRESS_CACHE_FOLDER: env.CYPRESS_CACHE_FOLDER?.trim() || path.join(cacheRoot, "Cypress"),
    ELECTRON_CACHE: env.ELECTRON_CACHE?.trim() || path.join(cacheRoot, "electron"),
    GOMODCACHE: env.GOMODCACHE?.trim() || path.join(realHome, "go", "pkg", "mod"),
    GOCACHE: env.GOCACHE?.trim() || path.join(cacheRoot, "go-build"),
    CARGO_HOME: env.CARGO_HOME?.trim() || path.join(realHome, ".cargo"),
    TURBO_CACHE_DIR: env.TURBO_CACHE_DIR?.trim() || path.join(cacheRoot, "turbo"),
  };
}

/** Prepends `--no-server` for isolated Antigravity accounts so they never attach to the global shared `agy server`. */
export function antigravityIsolationArgs(args: string[], env: NodeJS.ProcessEnv = process.env): string[] {
  if (!env.NOOTION_CLI_CONFIG_DIR || args.includes("--no-server")) return args;
  return ["--no-server", ...args];
}

/** PATH extended with common installer locations (Homebrew, ~/.local/bin, Node's bin) so background runners find gh, node, etc. */
export function enrichedPath(current = process.env.PATH ?? "", home = os.homedir()): string {
  const dirs = [...current.split(path.delimiter), ...elsewhere("", [], home)].filter(Boolean);
  return [...new Set(dirs)].join(path.delimiter);
}

/** The command of a CLI, or null when it isn't on this computer. */
export function findCli(kind: AgentKind, home = os.homedir()): string | null {
  const cli = cliOf(kind, home);
  if (!cli) return null;
  if (path.isAbsolute(cli.binary)) return runnable(cli.binary) ? cli.binary : null;
  const names = process.platform === "win32" ? [`${cli.binary}.exe`, `${cli.binary}.cmd`, `${cli.binary}.bat`] : [cli.binary];
  for (const dir of [...(process.env.PATH ?? "").split(path.delimiter), ...elsewhere(cli.binary, cli.dirs ?? [], home)]) {
    if (!dir) continue;
    const file = names.map((name) => path.join(dir, name)).find(runnable);
    if (file) return file;
  }
  return null;
}

/** The coding agents' command lines on this computer (§2): those known here, and those described in ~/.nootion/clis.json. */
export function detectAvailableClis(home = os.homedir()): { kind: AgentKind; binary: string }[] {
  return [...AGENT_CLI_KINDS, ...Object.keys(ownClis(home))].flatMap((kind) => {
    const binary = findCli(kind, home);
    return binary ? [{ kind, binary }] : [];
  });
}
