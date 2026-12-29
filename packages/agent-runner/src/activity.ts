import path from "node:path";
import type { AgentToolUse } from "@nootion/shared";

/** What a command line does, as it happens: a tool it uses, or null for any other sign of life. */
export type OnActivity = (tool: Pick<AgentToolUse, "name" | "what"> | null) => void;

type Event = Record<string, unknown>;
const record = (v: unknown): Event => (v && typeof v === "object" ? (v as Event) : {});

const parse = (line: string): Event | null => {
  if (!line.trimStart().startsWith("{")) return null;
  try {
    return JSON.parse(line) as Event;
  } catch {
    return null;
  }
};

/** What a tool is used for, in a few words. Never a command or a text as it is: there may be a password in it. */
function purpose(input: Event, cwd: string): string {
  const file = [input.file_path, input.notebook_path, input.Path, input.path].find((v) => typeof v === "string") as string | undefined;
  if (file) {
    const relative = path.relative(cwd, path.resolve(cwd, file));
    return (relative.startsWith("..") ? path.basename(file) : relative).slice(0, 120);
  }
  if (typeof input.description === "string") return input.description.replace(/\s+/g, " ").slice(0, 120);
  const command = [input.command, input.CommandLine].find((v) => typeof v === "string") as string | undefined;
  const program = command?.trim().split(/\s/)[0] ?? "";
  return /^[\w./-]{1,60}$/.test(program) ? path.basename(program) : "";
}

/** The tools an event of Claude Code or Antigravity (`stream-json`) begins to use. */
export function toolsIn(event: Event, cwd: string): Pick<AgentToolUse, "name" | "what">[] {
  const use = (name: unknown, input: unknown) => ({ name: String(name).replace(/^mcp__(.+?)__/, "$1 ").slice(0, 80), what: purpose(record(input), cwd) });
  if (event.type === "assistant") {
    const content = record(event.message).content;
    return Array.isArray(content) ? content.map(record).filter((c) => c.type === "tool_use" && c.name).map((c) => use(c.name, c.input)) : [];
  }
  const step = record(event.step_update);
  if (event.event !== "step_update" || step.step_type !== "tool" || step.state !== "ACTIVE" || !step.tool_name) return [];
  return [use(step.tool_name, record(step.tool_info).parameters)];
}

/** Reads what is printed as it comes, and tells of each line. */
export function lineReader(onLine: (line: string) => void) {
  // Bytes, not text: a character may come in two parts.
  let rest = Buffer.alloc(0);
  return (chunk: Buffer) => {
    rest = Buffer.concat([rest, chunk]);
    for (let end = rest.indexOf(10); end >= 0; end = rest.indexOf(10)) {
      onLine(rest.subarray(0, end).toString("utf8"));
      rest = rest.subarray(end + 1);
    }
  };
}

export const watchStream = (cwd: string, onActivity: OnActivity) =>
  lineReader((line) => {
    const event = parse(line);
    for (const tool of event ? toolsIn(event, cwd) : []) onActivity(tool);
  });

/** A stream of events as the one list the rest of the runner reads, Antigravity's answer told as Claude Code's is. */
export function asOneAnswer(stdout: string): string {
  const events = stdout
    .split("\n")
    .map(parse)
    .filter((e) => e !== null);
  if (!events.length) return stdout;
  return JSON.stringify(
    events.map((e) => {
      if (e.event !== "result") return e;
      const r = record(e.result);
      const failed = r.status !== "SUCCESS";
      return { type: "result", is_error: failed, result: failed ? String(r.error || r.response || r.status) : r.response, usage: r.usage, session_id: r.conversation_id };
    }),
  );
}
