import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AGENT_CLI_KINDS, agentKindOf, isBuiltInCli, type AgentCliKind, type AgentKind } from "@nootion/shared";
import { DEFAULT_ALLOWED_COMMANDS } from "./security.js";

export interface CliInvocationSpec {
  binary: string;
  args: string[];
  env: Record<string, string>;
}

/** How a command line is run without anyone in front of it: for a task, in its worktree, and to answer, changing nothing. */
interface Cli {
  binary: string;
  /** Where its own installer puts it, from the home folder. */
  dirs?: string[];
  work: (prompt: string, dir: string) => { args: string[]; env?: Record<string, string> };
  answer: (prompt: string, dir: string) => { args: string[]; env?: Record<string, string> };
}

/** The tools of Nootion that change nothing, which an answer may use. */
const READING = ["read_page", "search", "list_pages", "task_list", "context_pack", "agent_list", "agent_events", "message_thread", "project_list"];
const SERVER = "nootion-agent";
const commands = (rule: (command: string) => string) => DEFAULT_ALLOWED_COMMANDS.map(rule);
const each = (flag: string, values: string[]) => values.map((v) => `${flag}=${v}`);

/** Each is allowed to edit its worktree, to run the usual commands of development and to use Nootion's tools, as far as it can be told so. */
const CLIS: Record<AgentCliKind, Cli> = {
  codex: {
    binary: "codex",
    work: (prompt, dir) => ({ args: ["exec", "--cd", dir, "--sandbox", "workspace-write", prompt] }),
    answer: (prompt, dir) => ({ args: ["exec", "--cd", dir, "--skip-git-repo-check", "--sandbox", "read-only", prompt] }),
  },
  "claude-code": {
    binary: "claude",
    dirs: [".claude/local"],
    work: (prompt) => ({
      args: [
        "-p",
        prompt,
        // With all that happened, not the answer only: how much of the plan is used is told on the way.
        "--output-format",
        "json",
        "--verbose",
        "--allowedTools",
        ["Read", "Edit", "Write", "Glob", "Grep", `mcp__${SERVER}`, ...commands((c) => `Bash(${c}:*)`)].join(","),
      ],
    }),
    answer: (prompt) => ({
      args: ["-p", prompt, "--output-format", "json", "--verbose", "--allowedTools", ["Read", "Glob", "Grep", ...READING.map((t) => `mcp__${SERVER}__${t}`)].join(",")],
    }),
  },
  antigravity: {
    binary: "agy",
    // Knows no option for the folder: it works in the one it is started in.
    // Without anyone to ask it refuses every tool that needs a yes, Nootion's too, and has no option to allow only some.
    work: (prompt) => ({ args: ["-p", prompt, "--dangerously-skip-permissions"] }),
    answer: (prompt) => ({ args: ["-p", prompt] }),
  },
  "gemini-cli": {
    binary: "gemini",
    work: (prompt) => ({
      args: [
        "-p",
        prompt,
        "--output-format",
        "json",
        "--skip-trust",
        "--approval-mode",
        "auto_edit",
        "--allowed-tools",
        commands((c) => `run_shell_command(${c})`).join(","),
      ],
    }),
    answer: (prompt) => ({ args: ["-p", prompt, "--output-format", "json", "--skip-trust", "--approval-mode", "plan"] }),
  },
  "grok-build": {
    binary: "grok",
    dirs: [".grok/bin"],
    work: (prompt) => ({
      args: [
        ...["-p", prompt, "--output-format", "json", "--no-auto-update", "--permission-mode", "acceptEdits"],
        ...each(
          "--allow",
          commands((c) => `Bash(${c}:*)`),
        ),
        ...each("--deny", ["Bash(git push --force*)", "Bash(git push -f*)"]),
      ],
    }),
    answer: (prompt) => ({ args: ["-p", prompt, "--output-format", "json", "--no-auto-update", "--permission-mode", "plan"] }),
  },
  copilot: {
    binary: "copilot",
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
    work: (prompt) => ({
      args: ["-p", prompt, "--output-format", "json", "--approval-mode", "auto-edit", "--allowed-tools", commands((c) => `run_shell_command(${c})`).join(",")],
    }),
    answer: (prompt) => ({ args: ["-p", prompt, "--output-format", "json", "--approval-mode", "plan"] }),
  },
  opencode: {
    binary: "opencode",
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

/** One of ~/.nootion/clis.json, by its kind. In the arguments, {prompt} and {dir} are replaced. */
export interface OwnCli {
  command: string;
  args: string[];
  /** How it answers a message without changing anything; it answers none when this isn't told. */
  answer?: string[];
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
        (c.answer === undefined || words(c.answer)),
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
  };
}

export const canAnswer = (kind: AgentKind, home = os.homedir()) => isBuiltInCli(kind) || !!ownClis(home)[kind]?.answer;

/** The command for a task, or for an answer. */
export function invocation(kind: AgentKind, what: "work" | "answer", prompt: string, dir: string, home = os.homedir()): CliInvocationSpec {
  const cli = cliOf(kind, home);
  if (!cli) throw new Error(`Nothing is known of a command line "${kind}": describe it in ~/.nootion/clis.json.`);
  return { binary: cli.binary, env: {}, ...cli[what](prompt, dir) };
}

// --- Finding them ---

/** Where command lines are when they aren't in the PATH, which is the one of when the computer was connected. */
const elsewhere = (binary: string, dirs: string[], home: string): string[] =>
  process.platform === "win32"
    ? [path.join(home, ".local", "bin"), path.join(home, "AppData", "Roaming", "npm"), path.dirname(process.execPath)]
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
