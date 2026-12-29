import path from "node:path";
import { middleCut, readsSecrets, redactSecrets, TOOL_TEXT_MAX, type AgentToolUse } from "@nootion/shared";

/** What a command line does, as it happens: a tool it uses, again once that is over; or null for any other sign of life. */
export type OnActivity = (tool: AgentToolUse | null) => void;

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

/** What a tool was given, to be read: the command or the file by itself, else each value under its name. */
function given(input: Event): string {
  const command = [input.command, input.CommandLine].find((v) => typeof v === "string") as string | undefined;
  const said = command ?? Object.entries(input).map(([k, v]) => `${k}: ${middleCut(typeof v === "string" ? v : JSON.stringify(v), 400)}`).join("\n");
  return middleCut(redactSecrets(said), TOOL_TEXT_MAX);
}

type Started = Pick<AgentToolUse, "name" | "what"> & { id: string; input: string; /** What it answers is not for telling. */ secret: boolean };

/** The tools an event of Claude Code or Antigravity (`stream-json`) begins to use. */
export function toolsIn(event: Event, cwd: string): Started[] {
  const use = (id: string, name: unknown, input: Event): Started => ({
    id,
    name: String(name).replace(/^mcp__(.+?)__/, "$1 ").slice(0, 80),
    what: purpose(input, cwd),
    input: given(input),
    secret: readsSecrets(Object.values(input).filter((v) => typeof v === "string").join("\n")),
  });
  if (event.type === "assistant") {
    const content = record(event.message).content;
    return Array.isArray(content) ? content.map(record).filter((c) => c.type === "tool_use" && c.name).map((c) => use(String(c.id ?? ""), c.name, record(c.input))) : [];
  }
  const step = record(event.step_update);
  if (event.event !== "step_update" || step.step_type !== "tool" || step.state !== "ACTIVE" || !step.tool_name) return [];
  return [use(stepId(step), step.tool_name, record(record(step.tool_info).parameters))];
}

const stepId = (step: Event) => `${String(step.conversation_id ?? "")}:${String(step.step_index ?? "")}`;

/** What the tools answered that an event says are over. `ms`: how long, when it is told. */
export function resultsIn(event: Event): { id: string; output: string; ok: boolean; ms?: number }[] {
  if (event.type === "user") {
    const content = record(event.message).content;
    if (!Array.isArray(content)) return [];
    return content
      .map(record)
      .filter((c) => c.type === "tool_result" && c.tool_use_id)
      .map((c) => ({
        id: String(c.tool_use_id),
        output: typeof c.content === "string" ? c.content : Array.isArray(c.content) ? c.content.map((x) => (typeof record(x).text === "string" ? record(x).text : `[${String(record(x).type)}]`)).join("\n") : "",
        ok: c.is_error !== true,
      }));
  }
  const step = record(event.step_update);
  if (event.event !== "step_update" || step.step_type !== "tool" || !["DONE", "ERROR", "FAILED", "CANCELED", "CANCELLED"].includes(String(step.state))) return [];
  const output = String(record(step.tool_info).output ?? "");
  const code = /^Command exited with code (-?\d+)/.exec(output)?.[1];
  return [{ id: stepId(step), output, ok: step.state === "DONE" && (code ?? "0") === "0", ...(typeof step.duration_seconds === "number" ? { ms: Math.round(step.duration_seconds * 1000) } : {}) }];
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

export const watchStream = (cwd: string, onActivity: OnActivity, now = Date.now) => {
  const running = new Map<string, { began: number; tool: AgentToolUse; secret: boolean }>();
  return lineReader((line) => {
    const event = parse(line);
    if (!event) return;
    for (const { secret, ...use } of toolsIn(event, cwd)) {
      const began = now();
      const { id, ...rest } = use;
      const tool: AgentToolUse = { at: new Date(began).toISOString(), ...rest, ...(id ? { id } : {}) };
      if (id) running.set(id, { began, tool, secret });
      onActivity(tool);
    }
    for (const { id, output, ok, ms } of resultsIn(event)) {
      const was = running.get(id);
      if (!was) continue;
      running.delete(id);
      onActivity({ ...was.tool, ok, ms: ms ?? now() - was.began, output: was.secret && output ? "[REDACTED]" : middleCut(redactSecrets(output).trim(), TOOL_TEXT_MAX) });
    }
  });
};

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
