import fs from "node:fs";
import path from "node:path";
import {
  AGENT_TOOL_USE_LIMITS,
  PLAN_TOOL_ID,
  sanitizeAgentText,
  sanitizeSensitiveText,
  type AgentPlanStep,
  type AgentToolOutputState,
  type AgentToolUse,
  type AgentToolUseStatus,
} from "@nootion/shared";

/**
 * What a command line does, as it happens:
 * - A tool event (start with status="running", or completion update with status="success"|"error"|"timeout"|"interrupted", output, exitCode, durationMs)
 * - Or null for any other sign of life (stdout/stderr activity).
 */
export type ToolActivityUpdate = Pick<AgentToolUse, "name" | "what"> &
  Partial<
    Pick<
      AgentToolUse,
      "id" | "status" | "statusReason" | "exitCode" | "outputState" | "input" | "output" | "truncated" | "logFile" | "startedAt" | "finishedAt" | "durationMs" | "steps"
    >
  >;

export type OnActivity = (tool: ToolActivityUpdate | null) => void;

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

const normalizeName = (name: unknown) => String(name).replace(/^mcp__(.+?)__/, "$1 ").slice(0, 80);

const isShellTool = (name: string) => /^(?:bash|run_command|shell|sh|zsh|terminal|exec)$/i.test(name.trim());
const isTimeoutText = (text: string) => /\b(?:timed?\s*out|etimedout|timeout)\b/i.test(text);

/** Extracts an integer exit code from structured tool result fields or standard CLI output text. */
export function extractExitCode(raw: unknown, text = ""): number | null {
  const fromObj = (v: unknown): number | null => {
    if (!v || typeof v !== "object") return null;
    const r = record(v);
    for (const k of ["exit_code", "exitCode", "return_code", "returnCode", "code"]) {
      const n = r[k];
      if (typeof n === "number" && Number.isInteger(n) && n >= -1000 && n <= 1000) return n;
    }
    return null;
  };
  const direct = fromObj(raw);
  if (direct !== null) return direct;
  if (raw && typeof raw === "object") {
    const r = record(raw);
    const nested = fromObj(r.result) ?? fromObj(r.response) ?? fromObj(r.output);
    if (nested !== null) return nested;
  }
  const m =
    text.match(/Command exited with code (-?\d+)/i) ??
    text.match(/\bExit code:?\s*(-?\d+)/i) ??
    text.match(/\bexited with (?:status|code)\s+(-?\d+)/i);
  if (m) {
    const parsed = Number.parseInt(m[1]!, 10);
    if (Number.isInteger(parsed) && parsed >= -1000 && parsed <= 1000) return parsed;
  }
  return null;
}

const planUpdate = (steps: AgentPlanStep[]): ToolActivityUpdate => {
  const now = steps.find((s) => s.status === "running") ?? steps.find((s) => s.status === "pending");
  return { id: PLAN_TOOL_ID, name: "Plan", what: (now ?? steps.at(-1))?.title.slice(0, 120) ?? "", status: now ? "running" : "success", steps };
};

/** The plan a tool was given: `update_steps` of Antigravity, `TodoWrite` of Claude Code, `update_plan` of others. */
function planFromTool(name: unknown, input: unknown): ToolActivityUpdate | null {
  if (!/^(?:update_steps|todo_?write|update_plan|write_todos)$/i.test(String(name))) return null;
  const given = record(input);
  const list = [given.steps, given.todos, given.plan].find(Array.isArray) as unknown[] | undefined;
  const steps = (list ?? []).map(record).flatMap((s): AgentPlanStep[] => {
    const title = [s.title, s.content, s.step, s.description, s.text].find((v) => typeof v === "string" && v.trim()) as string | undefined;
    if (!title) return [];
    const status = String(s.status ?? "").toLowerCase();
    return [{ title: sanitizeSensitiveText(title.trim(), 200), status: /^(?:done|completed?|cancelled)$/.test(status) ? "done" : /progress|active|running/.test(status) ? "running" : "pending" }];
  });
  return steps.length ? planUpdate(steps.slice(0, 30)) : null;
}

/** The plan in what an agent writes, for one without a tool for it: a checklist, whose first open step is the one it is at. */
export function planFromText(text: string): ToolActivityUpdate | null {
  const found = [...text.matchAll(/^\s*[-*] \[([ xX])\] +(.+)$/gm)];
  if (found.length < 2) return null;
  const steps = found.slice(0, 30).map((m): AgentPlanStep => ({ title: sanitizeSensitiveText(m[2]!.replace(/\*\*|`/g, "").trim(), 200), status: m[1] === " " ? "pending" : "done" }));
  const next = steps.find((s) => s.status === "pending");
  if (next) next.status = "running";
  return planUpdate(steps);
}

/** What a tool is used for, in a few words. Never leaks raw secrets/tokens/passwords. */
function purpose(input: Event, cwd: string): string {
  const file = [input.file_path, input.notebook_path, input.Path, input.path].find((v) => typeof v === "string") as string | undefined;
  if (file) {
    const relative = path.relative(cwd, path.resolve(cwd, file));
    return sanitizeSensitiveText(relative.startsWith("..") ? path.basename(file) : relative, 120);
  }
  if (typeof input.description === "string") return sanitizeSensitiveText(input.description.replace(/\s+/g, " "), 120);
  const hint = [input.pattern, input.query, input.glob, input.toolName, input.name].find((v) => typeof v === "string" && v.trim()) as string | undefined;
  if (hint) return sanitizeSensitiveText(hint.replace(/\s+/g, " "), 120);
  const command = [input.command, input.CommandLine].find((v) => typeof v === "string") as string | undefined;
  // Codex wraps commands in a login shell. Show only the program, never its arguments.
  const inner = command?.trim().replace(/^(?:[\w./-]+\/)?(?:zsh|bash|sh)\s+-l?c\s+['"]?/, "");
  const program = inner?.split(/[\s;'"]/, 1)[0] ?? "";
  return /^[\w./-]{1,60}$/.test(program) ? path.basename(program) : "";
}

/** Formats tool parameters/command into a sanitized, bounded summary for expandable tool inspection. */
export function summarizeToolInput(input: unknown, cwd: string): { text: string; truncated: boolean } {
  const obj = record(input);
  const keys = Object.keys(obj);
  if (!keys.length) return { text: "", truncated: false };
  const parts: string[] = [];
  const command = [obj.command, obj.CommandLine].find((v) => typeof v === "string") as string | undefined;
  if (command) parts.push(`$ ${command.trim()}`);
  const file = [obj.file_path, obj.notebook_path, obj.Path, obj.path].find((v) => typeof v === "string") as string | undefined;
  if (file) {
    const relative = path.relative(cwd, path.resolve(cwd, file));
    parts.push(`file: ${relative.startsWith("..") ? file : relative}`);
  }
  for (const key of ["pattern", "query", "url", "description", "task_id", "space_id", "progress_note"]) {
    const val = obj[key];
    if (typeof val === "string" && val.trim()) parts.push(`${key}: ${val.trim()}`);
  }
  if (!parts.length) {
    const compact: Record<string, unknown> = {};
    for (const k of keys.slice(0, 12)) {
      const v = obj[k];
      if (typeof v === "string") compact[k] = v.length > 240 ? `${v.slice(0, 239)}…` : v;
      else if (typeof v === "number" || typeof v === "boolean" || v === null) compact[k] = v;
      else if (Array.isArray(v)) compact[k] = `[${v.length} items]`;
      else if (v && typeof v === "object") compact[k] = "{…}";
    }
    try {
      parts.push(JSON.stringify(compact));
    } catch {
      // Ignore unserializable objects.
    }
  }
  return sanitizeAgentText(parts.join("\n"), AGENT_TOOL_USE_LIMITS.maxInputChars);
}

/** Extracts and sanitizes a tool result / output payload keeping its end; optionally writes full sanitized log to `logDir`. */
export function summarizeToolOutput(
  raw: unknown,
  opts?: { logDir?: string; callId?: string; cwd?: string },
): { text: string; truncated: boolean; logFile?: string } {
  if (raw === undefined || raw === null) return { text: "", truncated: false };
  let text = "";
  if (typeof raw === "string") {
    text = raw;
  } else if (Array.isArray(raw)) {
    text = raw
      .map((item) => {
        if (typeof item === "string") return item;
        const r = record(item);
        if (typeof r.text === "string") return r.text;
        if (typeof r.content === "string") return r.content;
        try {
          return JSON.stringify(r);
        } catch {
          return "";
        }
      })
      .filter(Boolean)
      .join("\n");
  } else if (typeof raw === "object") {
    const r = record(raw);
    const preferred = [r.output, r.stdout, r.result, r.text, r.error, r.stderr, r.message].find((v) => typeof v === "string") as string | undefined;
    if (preferred) {
      const errExtra = typeof r.stderr === "string" && r.stderr !== preferred ? `\n${r.stderr}` : "";
      text = `${preferred}${errExtra}`;
    } else {
      try {
        text = JSON.stringify(r);
      } catch {
        text = "";
      }
    }
  } else {
    text = String(raw);
  }
  // The end of it, as it was printed: what went wrong is said there.
  const clean = sanitizeAgentText(text).text;
  const truncated = clean.length > AGENT_TOOL_USE_LIMITS.maxOutputChars;
  let logFile: string | undefined;
  if (truncated && opts?.logDir) {
    try {
      fs.mkdirSync(opts.logDir, { recursive: true });
      const safeId = (opts.callId || `tool-${Date.now()}`).replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64);
      const fullPath = path.join(opts.logDir, `${safeId}.log`);
      fs.writeFileSync(fullPath, clean, { encoding: "utf8", mode: 0o600 });
      logFile = opts.cwd ? path.relative(opts.cwd, fullPath) : fullPath;
    } catch {
      // Best-effort full log persistence; never block tool tracking.
    }
  }
  return {
    text: clean.slice(-AGENT_TOOL_USE_LIMITS.maxOutputChars),
    truncated,
    ...(logFile ? { logFile } : {}),
  };
}

/** The tools an event of Claude Code or Antigravity (`stream-json`) begins to use (compact shape). */
export function toolsIn(event: Event, cwd: string): Pick<AgentToolUse, "name" | "what">[] {
  const use = (name: unknown, input: unknown) => ({ name: normalizeName(name), what: purpose(record(input), cwd) });
  if (event.type === "assistant") {
    const content = record(event.message).content;
    return Array.isArray(content) ? content.map(record).filter((c) => c.type === "tool_use" && c.name).map((c) => use(c.name, c.input)) : [];
  }
  const step = record(event.step_update);
  if (event.event !== "step_update" || step.step_type !== "tool" || step.state !== "ACTIVE" || !step.tool_name) return [];
  return [use(step.tool_name, record(step.tool_info).parameters)];
}

/**
 * Rich tool lifecycle events parsed from Claude Code and Antigravity `stream-json`:
 * - Start events emit `{ id, name, what, status: "running", input, truncated }`.
 * - Completion events emit `{ id, name, what, status: "success" | "error", output, truncated }`.
 * Same `id` allows runner and server to update the record in-place without duplicate entries.
 */
export function toolEventsIn(event: Event, cwd: string, logDir?: string): ToolActivityUpdate[] {
  // Grok Build emits OpenAI-shaped stream-json deltas.
  const choices = Array.isArray(event.choices) ? event.choices.map(record) : [];
  const delta = record(record(choices[0]).delta);
  const grokThought = choices.length ? ([delta.thought, delta.reasoning, delta.thinking].find((v) => typeof v === "string") as string | undefined) : undefined;
  if (grokThought) {
    const id = String(event.id ?? delta.id ?? "grok-thinking").slice(0, 128);
    const clean = summarizeToolOutput(grokThought, { logDir, callId: id, cwd });
    const firstLine = clean.text.split("\n").map((l) => l.trim()).find(Boolean) ?? "";
    return [{ id, name: "Thinking", what: firstLine.slice(0, 120), status: "running", outputState: "captured", output: clean.text, ...(clean.truncated ? { truncated: true } : {}) }];
  }
  if (delta.tool_call) {
    const raw = record(delta.tool_call);
    const id = [raw.id, raw.tool_call_id, event.id].find((v) => typeof v === "string" && v) as string | undefined;
    const name = [raw.name, raw.tool_name, raw.toolName].find((v) => typeof v === "string" && v) as string | undefined;
    if (name) {
      const inp = summarizeToolInput(raw.input ?? raw.arguments ?? raw.parameters ?? raw.args, cwd);
      return [{ ...(id ? { id: id.slice(0, 128) } : {}), name: normalizeName(name), what: purpose(raw, cwd), status: "running", ...(inp.text ? { input: inp.text } : {}), ...(inp.truncated ? { truncated: true } : {}) }];
    }
  }
  if (Array.isArray(delta.plan)) {
    const steps = delta.plan.map(record).flatMap((s): AgentPlanStep[] => {
      const title = [s.content, s.title, s.text].find((v) => typeof v === "string" && v.trim()) as string | undefined;
      return title ? [{ title: sanitizeSensitiveText(title.trim(), 200), status: /done|complete/i.test(String(s.status ?? "")) ? "done" : /active|progress|running/i.test(String(s.status ?? "")) ? "running" : "pending" }] : [];
    });
    if (steps.length) return [planUpdate(steps.slice(0, 30))];
  }
  // Gemini streams standalone tool events. Reuse the same sanitization and lifecycle.
  if (event.type === "tool_use" && event.tool_id && event.tool_name) {
    const block = { type: "tool_use", id: event.tool_id, name: event.tool_name, input: event.parameters };
    return toolEventsIn({ type: "assistant", message: { content: [block] } }, cwd, logDir);
  }
  if (event.type === "tool_result" && event.tool_id) {
    const block = { type: "tool_result", tool_use_id: event.tool_id, is_error: event.status === "error", content: event.output ?? record(event.error).message };
    return toolEventsIn({ type: "user", message: { content: [block] } }, cwd, logDir);
  }
  // 1. Claude Code: assistant thinking + tool_use (start)
  if (event.type === "assistant") {
    const msg = record(event.message);
    const content = msg.content;
    if (!Array.isArray(content)) return [];
    const msgId = typeof msg.id === "string" && msg.id ? msg.id.slice(0, 64) : undefined;
    const out: ToolActivityUpdate[] = [];
    for (let i = 0; i < content.length; i++) {
      const c = record(content[i]);
      if (c.type === "thinking") {
        const rawThinking = [c.thinking, c.text].find((v) => typeof v === "string" && v.trim()) as string | undefined;
        if (!rawThinking) continue;
        const clean = summarizeToolOutput(rawThinking, { logDir, callId: msgId ? `think-${msgId}-${i}` : undefined, cwd });
        const firstLine = clean.text.split("\n").map((l) => l.trim()).find(Boolean) ?? "";
        out.push({
          id: msgId ? `think-${msgId}-${i}` : `think-${i}-${firstLine.slice(0, 24)}`,
          name: "Thinking",
          what: firstLine.slice(0, 120),
          status: "success",
          outputState: "captured",
          output: clean.text,
          ...(clean.truncated ? { truncated: true } : {}),
        });
      } else if (c.type === "tool_use" && c.name) {
        const plan = planFromTool(c.name, c.input);
        if (plan) {
          out.push(plan);
          continue;
        }
        const inp = summarizeToolInput(c.input, cwd);
        out.push({
          ...(typeof c.id === "string" && c.id ? { id: c.id.slice(0, 128) } : {}),
          name: normalizeName(c.name),
          what: purpose(record(c.input), cwd),
          status: "running" as AgentToolUseStatus,
          ...(inp.text ? { input: inp.text } : {}),
          ...(inp.truncated ? { truncated: true } : {}),
        });
      }
    }
    return out;
  }

  // 2. Claude Code: user tool_result (completion)
  if (event.type === "user") {
    const content = record(event.message).content;
    if (!Array.isArray(content)) return [];
    const extraResult = event.tool_use_result;
    const extraRec = record(extraResult);
    return content
      .map(record)
      .filter((c) => c.type === "tool_result" && typeof c.tool_use_id === "string" && c.tool_use_id)
      .map((c) => {
        const callId = String(c.tool_use_id).slice(0, 128);
        const primaryOut = summarizeToolOutput(c.content, { logDir, callId, cwd });
        const out = !primaryOut.text && extraResult !== undefined ? summarizeToolOutput(extraResult, { logDir, callId, cwd }) : primaryOut;
        const interrupted = extraRec.interrupted === true;
        const timedOut = c.is_error === true && isTimeoutText(out.text);
        const status: AgentToolUseStatus = interrupted ? "interrupted" : timedOut ? "timeout" : c.is_error === true ? "error" : "success";
        const statusReason = interrupted ? "session_interrupted" : timedOut ? "timeout" : null;
        const exitCode = extractExitCode(extraResult ?? c, out.text);
        const outputState: AgentToolOutputState = out.text
          ? "captured"
          : c.content !== undefined || extraResult !== undefined
            ? "empty"
            : "uncollected";
        return {
          id: callId,
          name: "",
          what: "",
          status,
          ...(statusReason ? { statusReason } : {}),
          ...(exitCode !== null ? { exitCode } : {}),
          outputState,
          ...(out.text ? { output: out.text } : {}),
          ...(out.truncated ? { truncated: true } : {}),
          ...(out.logFile ? { logFile: out.logFile } : {}),
        };
      });
  }

  // 3. Antigravity: step_update (thinking/thought/reasoning/planner + tool steps) & top-level thinking events
  const topKind = String(event.event ?? event.type ?? "").toLowerCase();
  if (["thought", "thinking", "reasoning"].includes(topKind)) {
    const thoughtText = [event.thinking, event.thought, event.reasoning, event.text, event.content].find((v) => typeof v === "string" && v.trim()) as string | undefined;
    if (thoughtText) {
      const rawId = event.id ?? event.step_id ?? (event.step_index !== undefined ? `think-step-${event.step_index}` : undefined);
      const id = rawId !== undefined ? String(rawId).slice(0, 128) : "think-event";
      const state = String(event.state ?? event.status ?? "").toUpperCase();
      const isRunning = state === "ACTIVE" || state === "RUNNING" || state === "PENDING";
      const clean = summarizeToolOutput(thoughtText, { logDir, callId: id, cwd });
      const firstLine = clean.text.split("\n").map((l) => l.trim()).find(Boolean) ?? "";
      return [
        {
          id,
          name: "Thinking",
          what: firstLine.slice(0, 120),
          status: isRunning ? "running" : "success",
          outputState: "captured",
          output: clean.text,
          ...(clean.truncated ? { truncated: true } : {}),
        },
      ];
    }
  }
  const step = record(event.step_update);
  if (event.event === "step_update") {
    const stepType = String(step.step_type ?? "").toLowerCase();
    const planner = record(step.planner_response);
    const agentResp = record(step.agent_response);
    const isThoughtType = ["thought", "thinking", "reasoning", "planner_thought", "agent_thought", "model_thought"].includes(stepType);
    const thoughtText = [
      step.thought,
      step.thinking,
      step.reasoning,
      step.thought_summary,
      step.thinking_summary,
      planner.thought,
      planner.thinking,
      planner.reasoning,
      agentResp.thought,
      agentResp.thinking,
      agentResp.reasoning,
      isThoughtType ? (step.text ?? step.content) : undefined,
    ].find((v) => typeof v === "string" && v.trim()) as string | undefined;
    if (thoughtText && stepType !== "tool") {
      const rawId = step.step_id ?? step.id ?? (step.step_index !== undefined ? `think-step-${step.step_index}` : undefined);
      const id = rawId !== undefined ? String(rawId).slice(0, 128) : undefined;
      const state = String(step.state ?? "").toUpperCase();
      const isRunning = state === "ACTIVE" || state === "RUNNING" || state === "PENDING";
      const clean = summarizeToolOutput(thoughtText, { logDir, callId: id, cwd });
      const firstLine = clean.text.split("\n").map((l) => l.trim()).find(Boolean) ?? "";
      return [
        {
          ...(id ? { id } : {}),
          name: "Thinking",
          what: firstLine.slice(0, 120),
          status: isRunning ? "running" : "success",
          outputState: "captured",
          output: clean.text,
          ...(clean.truncated ? { truncated: true } : {}),
        },
      ];
    }
  }
  const toolStepType = String(step.step_type ?? "").toLowerCase();
  const rawToolName = step.tool_name ?? record(step.tool_info).name;
  if (event.event === "step_update" && (toolStepType === "tool" || toolStepType === "tool_call") && rawToolName) {
    const info = record(step.tool_info);
    const plan = planFromTool(rawToolName, info.parameters);
    if (plan) return [plan];
    const rawId = step.step_id ?? step.id ?? info.call_id ?? (step.step_index !== undefined ? `step-${step.step_index}` : undefined);
    const id = rawId !== undefined ? String(rawId).slice(0, 128) : undefined;
    const state = String(step.state ?? "").toUpperCase();
    const name = normalizeName(rawToolName);
    const what = purpose(record(info.parameters), cwd);

    if (state === "ACTIVE" || state === "RUNNING" || state === "PENDING") {
      const inp = summarizeToolInput(info.parameters, cwd);
      return [
        {
          ...(id ? { id } : {}),
          name,
          what,
          status: "running",
          ...(inp.text ? { input: inp.text } : {}),
          ...(inp.truncated ? { truncated: true } : {}),
        },
      ];
    }

    if (["DONE", "COMPLETED", "SUCCESS", "ERROR", "FAILED", "CANCELLED", "ABORTED", "INTERRUPTED", "TIMEOUT", "TIMED_OUT"].includes(state)) {
      const rawOut = info.result ?? info.output ?? info.response ?? info.error ?? step.output ?? step.error;
      const out = summarizeToolOutput(rawOut, { logDir, callId: id, cwd });
      const inp = summarizeToolInput(info.parameters, cwd);
      const isCancelled = ["CANCELLED", "ABORTED", "INTERRUPTED"].includes(state);
      const isTimedOut = ["TIMEOUT", "TIMED_OUT"].includes(state) || (["ERROR", "FAILED"].includes(state) && isTimeoutText(out.text));
      const isErr = ["ERROR", "FAILED"].includes(state) || Boolean(info.error ?? step.error);
      const status: AgentToolUseStatus = isCancelled ? "interrupted" : isTimedOut ? "timeout" : isErr ? "error" : "success";
      const statusReason = isCancelled ? "session_interrupted" : isTimedOut ? "timeout" : null;
      let exitCode = extractExitCode(info, out.text);
      if (exitCode === null && status === "success" && isShellTool(name)) exitCode = 0;
      const hasRawOutField =
        info.result !== undefined ||
        info.output !== undefined ||
        info.response !== undefined ||
        info.error !== undefined ||
        step.output !== undefined ||
        step.error !== undefined;
      const outputState: AgentToolOutputState = out.text ? "captured" : hasRawOutField ? "empty" : "uncollected";
      return [
        {
          ...(id ? { id } : {}),
          name,
          what,
          status,
          ...(statusReason ? { statusReason } : {}),
          ...(exitCode !== null ? { exitCode } : {}),
          outputState,
          ...(inp.text ? { input: inp.text } : {}),
          ...(out.text ? { output: out.text } : {}),
          ...(inp.truncated || out.truncated ? { truncated: true } : {}),
          ...(out.logFile ? { logFile: out.logFile } : {}),
        },
      ];
    }
  }

  // 4. Codex: --json JSONL item lifecycle events (reasoning, command_execution, mcp_tool_call, file_change, web_search, todo_list)
  if (event.type === "item.started" || event.type === "item.updated" || event.type === "item.completed") {
    const item = record(event.item);
    const itemType = String(item.type ?? "");
    const rawId = item.id;
    const id = typeof rawId === "string" && rawId ? rawId.slice(0, 128) : undefined;
    const done = event.type === "item.completed";

    if (itemType === "reasoning") {
      const text = [item.text, item.summary, item.content].find((v) => typeof v === "string" && v.trim()) as string | undefined;
      if (!text) return [];
      const clean = summarizeToolOutput(text, { logDir, callId: id, cwd });
      const firstLine = clean.text.split("\n").map((l) => l.trim()).find(Boolean) ?? "";
      return [
        {
          ...(id ? { id: id.startsWith("think-") ? id : `think-${id}`.slice(0, 128) } : {}),
          name: "Thinking",
          what: firstLine.slice(0, 120),
          status: done ? "success" : "running",
          outputState: "captured",
          output: clean.text,
          ...(clean.truncated ? { truncated: true } : {}),
        },
      ];
    }

    if (itemType === "todo_list" && Array.isArray(item.items)) {
      const steps = item.items.map(record).flatMap((s): AgentPlanStep[] => {
        const title = typeof s.text === "string" ? s.text.trim() : "";
        return title ? [{ title: sanitizeSensitiveText(title, 200), status: s.completed === true ? "done" : "pending" }] : [];
      });
      if (!steps.length) return [];
      const next = steps.find((s) => s.status === "pending");
      if (next && !done) next.status = "running";
      return [planUpdate(steps.slice(0, 30))];
    }

    if (itemType === "command_execution") {
      const command = typeof item.command === "string" ? item.command : "";
      const inp = summarizeToolInput({ command }, cwd);
      const what = purpose({ command }, cwd);
      if (!done) {
        return [{ ...(id ? { id } : {}), name: "Bash", what, status: "running", ...(inp.text ? { input: inp.text } : {}) }];
      }
      const out = summarizeToolOutput(item.aggregated_output ?? item.output, { logDir, callId: id, cwd });
      const exitCode = extractExitCode(item, out.text);
      const failed = String(item.status ?? "") === "failed" || (exitCode !== null && exitCode !== 0);
      const timedOut = failed && isTimeoutText(out.text);
      const status: AgentToolUseStatus = timedOut ? "timeout" : failed ? "error" : "success";
      return [
        {
          ...(id ? { id } : {}),
          name: "Bash",
          what,
          status,
          ...(timedOut ? { statusReason: "timeout" } : {}),
          ...(exitCode !== null ? { exitCode } : {}),
          outputState: out.text ? "captured" : "empty",
          ...(inp.text ? { input: inp.text } : {}),
          ...(out.text ? { output: out.text } : {}),
          ...(out.truncated ? { truncated: true } : {}),
          ...(out.logFile ? { logFile: out.logFile } : {}),
        },
      ];
    }

    if (itemType === "mcp_tool_call") {
      const name = normalizeName([item.server, item.tool].filter((v) => typeof v === "string" && v).join(" ") || "mcp");
      const inp = summarizeToolInput(item.arguments, cwd);
      const what = purpose(record(item.arguments), cwd);
      if (!done) {
        return [{ ...(id ? { id } : {}), name, what, status: "running", ...(inp.text ? { input: inp.text } : {}) }];
      }
      const rawOut = item.error ?? item.result;
      const out = summarizeToolOutput(rawOut, { logDir, callId: id, cwd });
      const failed = String(item.status ?? "") === "failed" || Boolean(item.error);
      return [
        {
          ...(id ? { id } : {}),
          name,
          what,
          status: failed ? "error" : "success",
          outputState: out.text ? "captured" : rawOut !== undefined ? "empty" : "uncollected",
          ...(inp.text ? { input: inp.text } : {}),
          ...(out.text ? { output: out.text } : {}),
          ...(out.truncated ? { truncated: true } : {}),
          ...(out.logFile ? { logFile: out.logFile } : {}),
        },
      ];
    }

    if (itemType === "file_change") {
      const changes = Array.isArray(item.changes) ? item.changes.map(record) : [];
      const paths = changes.map((c) => (typeof c.path === "string" ? purpose({ path: c.path }, cwd) : "")).filter(Boolean);
      const what = paths.slice(0, 3).join(", ").slice(0, 120);
      const status: AgentToolUseStatus = !done ? "running" : String(item.status ?? "") === "failed" ? "error" : "success";
      return [{ ...(id ? { id } : {}), name: "Edit", what, status, ...(paths.length ? { input: paths.join("\n") } : {}) }];
    }

    if (itemType === "web_search") {
      const query = typeof item.query === "string" ? sanitizeSensitiveText(item.query, 120) : "";
      return [{ ...(id ? { id } : {}), name: "WebSearch", what: query, status: done ? "success" : "running", ...(query ? { input: `query: ${query}` } : {}) }];
    }
  }

  return [];
}

/** Reads what is printed as it comes, and tells of each line. Call `.flush()` on stream end for trailing lines without `\n`. */
export function lineReader(onLine: (line: string) => void): ((chunk: Buffer) => void) & { flush: () => void } {
  // Bytes, not text: a character may come in two parts.
  let rest = Buffer.alloc(0);
  const feed = (chunk: Buffer) => {
    rest = Buffer.concat([rest, chunk]);
    for (let end = rest.indexOf(10); end >= 0; end = rest.indexOf(10)) {
      onLine(rest.subarray(0, end).toString("utf8"));
      rest = rest.subarray(end + 1);
    }
  };
  feed.flush = () => {
    if (rest.length) {
      onLine(rest.toString("utf8"));
      rest = Buffer.alloc(0);
    }
  };
  return feed;
}

/** Legacy compact stream watcher (emits start events as `{ name, what }`). */
export const watchStream = (cwd: string, onActivity: OnActivity) =>
  lineReader((line) => {
    const event = parse(line);
    for (const tool of event ? toolsIn(event, cwd) : []) onActivity(tool);
  });

/** What an agent writes in an event, by the message it is part of: Claude Code tells a text whole, Antigravity in pieces. */
function textIn(event: Event): { id: string; text: string } | null {
  if (event.type === "item.completed") {
    const item = record(event.item);
    if (item.type === "agent_message" && typeof item.text === "string" && item.phase !== "final_answer") {
      return { id: String(item.id ?? ""), text: item.text };
    }
  }
  if (event.type === "assistant") {
    const message = record(event.message);
    const text = (Array.isArray(message.content) ? message.content : [])
      .map(record)
      .filter((c) => c.type === "text" && typeof c.text === "string")
      .map((c) => c.text)
      .join("\n");
    return text ? { id: String(message.id ?? ""), text } : null;
  }
  const step = record(event.step_update);
  if (event.event !== "step_update" || step.step_type !== "agent_response" || typeof step.text_delta !== "string") return null;
  return { id: `step-${step.step_index}`, text: step.text_delta };
}

/** Streaming thought delta from Antigravity `step_update` or Claude Code `stream_event` (`thinking_delta`). */
function thinkingDeltaIn(event: Event): { id: string; delta: string; done?: boolean } | null {
  if (event.type === "stream_event") {
    const inner = record(event.event);
    const index = typeof inner.index === "number" ? inner.index : 0;
    if (inner.type === "content_block_delta") {
      const delta = record(inner.delta);
      if (delta.type === "thinking_delta") {
        const text = [delta.thinking, delta.text].find((v) => typeof v === "string") as string | undefined;
        if (text) return { id: `think-stream-${index}`, delta: text };
      }
    }
    if (inner.type === "content_block_stop") {
      return { id: `think-stream-${index}`, delta: "", done: true };
    }
    return null;
  }
  const topKind = String(event.event ?? event.type ?? "").toLowerCase();
  if (["thought", "thinking", "reasoning"].includes(topKind)) {
    const delta = [event.delta, event.thought_delta, event.thinking_delta, event.reasoning_delta, event.text_delta].find((v) => typeof v === "string") as string | undefined;
    const rawId = event.id ?? event.step_id ?? (event.step_index !== undefined ? `think-step-${event.step_index}` : undefined);
    const id = rawId !== undefined ? String(rawId).slice(0, 128) : "think-event";
    const state = String(event.state ?? event.status ?? "").toUpperCase();
    const done = ["DONE", "COMPLETED", "SUCCESS"].includes(state);
    if (delta) return { id, delta, done };
    if (done) return { id, delta: "", done: true };
    return null;
  }
  const step = record(event.step_update);
  if (event.event !== "step_update") return null;
  const stepType = String(step.step_type ?? "").toLowerCase();
  if (stepType === "tool") return null;
  const planner = record(step.planner_response);
  const agentResp = record(step.agent_response);
  const isThoughtType = ["thought", "thinking", "reasoning", "planner_thought", "agent_thought", "model_thought"].includes(stepType);
  const delta = [
    step.thought_delta,
    step.thinking_delta,
    step.reasoning_delta,
    planner.thought_delta,
    planner.thinking_delta,
    planner.reasoning_delta,
    agentResp.thought_delta,
    agentResp.thinking_delta,
    agentResp.reasoning_delta,
    isThoughtType ? step.text_delta : undefined,
  ].find((v) => typeof v === "string") as string | undefined;
  const rawId = step.step_id ?? step.id ?? (step.step_index !== undefined ? `think-step-${step.step_index}` : undefined);
  const id = rawId !== undefined ? String(rawId).slice(0, 128) : "think-step";
  const state = String(step.state ?? "").toUpperCase();
  const done = ["DONE", "COMPLETED", "SUCCESS"].includes(state);
  if (delta) return { id, delta, done };
  if (isThoughtType && done) return { id, delta: "", done: true };
  return null;
}

const SAFE_CONV_ID = /^[A-Za-z0-9_-]{8,128}$/;

/**
 * Watches Antigravity's per-conversation transcript (`<home>/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/transcript_full.jsonl`; the plain `transcript.jsonl` cuts long thoughts)
 * to capture model `thinking` / `thought` / `reasoning` entries that `agy --output-format stream-json` omits from stdout.
 * Only emits steps belonging to the current turn (never replays prior turns on resumed conversations) and deduplicates against stream-emitted IDs.
 */
export function createAntigravityTranscriptWatcher(opts: {
  home: string;
  cwd: string;
  onActivity: OnActivity;
  logDir?: string;
  resumeConversationId?: string;
  seenStreamIds?: Set<string>;
}): { observeEvent: (event: Event) => void; poll: () => void; flush: () => void } {
  let conversationId: string | null = opts.resumeConversationId && SAFE_CONV_ID.test(opts.resumeConversationId) ? opts.resumeConversationId : null;
  let minStepIndex: number | null = null;
  let partial = Buffer.alloc(0);
  let fallbackSeq = 0;
  const emitted = new Map<string, string>();

  const transcriptPath = (convId: string) =>
    path.join(opts.home, ".gemini", "antigravity-cli", "brain", convId, ".system_generated", "logs", "transcript_full.jsonl");

  // When resuming an existing conversation, start from the current end of the transcript so prior turns are never replayed.
  let offset = 0;
  if (conversationId) {
    try {
      offset = fs.statSync(transcriptPath(conversationId)).size;
    } catch {
      offset = 0;
    }
  }

  const processLine = (line: string) => {
    const entry = parse(line);
    if (!entry) return;
    const stepIndex = typeof entry.step_index === "number" ? entry.step_index : null;
    if (minStepIndex !== null && stepIndex !== null && stepIndex <= minStepIndex) return;
    const thoughtText = [entry.thinking, entry.thought, entry.reasoning].find((v) => typeof v === "string" && v.trim()) as string | undefined;
    if (!thoughtText) return;
    const id = stepIndex !== null ? `think-step-${stepIndex}` : `think-transcript-${++fallbackSeq}`;
    if (opts.seenStreamIds?.has(id)) return;
    const clean = summarizeToolOutput(thoughtText, { logDir: opts.logDir, callId: id, cwd: opts.cwd });
    if (!clean.text.trim() || emitted.get(id) === clean.text) return;
    emitted.set(id, clean.text);
    const firstLine = clean.text.split("\n").map((l) => l.trim()).find(Boolean) ?? "";
    const statusStr = String(entry.status ?? "").toUpperCase();
    const status: AgentToolUseStatus = statusStr === "ACTIVE" || statusStr === "RUNNING" || statusStr === "PENDING" ? "running" : "success";
    opts.onActivity({
      id,
      name: "Thinking",
      what: firstLine.slice(0, 120),
      status,
      outputState: "captured",
      output: clean.text,
      ...(clean.truncated ? { truncated: true } : {}),
    });
  };

  const poll = () => {
    if (!conversationId) return;
    const filePath = transcriptPath(conversationId);
    let fd: number | null = null;
    try {
      const stat = fs.statSync(filePath);
      if (stat.size < offset) {
        offset = 0;
        partial = Buffer.alloc(0);
      }
      if (stat.size === offset) return;
      const toRead = stat.size - offset;
      fd = fs.openSync(filePath, "r");
      const chunk = Buffer.alloc(toRead);
      const bytesRead = fs.readSync(fd, chunk, 0, toRead, offset);
      offset += bytesRead;
      if (bytesRead <= 0) return;
      partial = Buffer.concat([partial, chunk.subarray(0, bytesRead)]);
      for (let end = partial.indexOf(10); end >= 0; end = partial.indexOf(10)) {
        processLine(partial.subarray(0, end).toString("utf8"));
        partial = partial.subarray(end + 1);
      }
    } catch {
      // Transcript not created yet or unreadable; ignore until next poll.
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // Ignore close errors.
        }
      }
    }
  };

  const flush = () => {
    poll();
    if (partial.length) {
      processLine(partial.toString("utf8"));
      partial = Buffer.alloc(0);
    }
  };

  const observeEvent = (event: Event) => {
    const step = record(event.step_update);
    const init = record(event.init);
    const res = record(event.result);
    const foundId = [event.conversation_id, init.conversation_id, step.conversation_id, res.conversation_id, event.session_id].find(
      (v): v is string => typeof v === "string" && SAFE_CONV_ID.test(v),
    );
    if (foundId && !conversationId) {
      conversationId = foundId;
      offset = 0;
    }
    if (event.event === "init") {
      poll();
    } else if (event.event === "step_update") {
      const stepType = String(step.step_type ?? "").toLowerCase();
      if (stepType === "user_input" && typeof step.step_index === "number") {
        minStepIndex = step.step_index;
      }
      const state = String(step.state ?? "").toUpperCase();
      if (["ACTIVE", "RUNNING", "PENDING", "DONE", "COMPLETED", "SUCCESS", "ERROR", "FAILED", "CANCELLED", "ABORTED", "INTERRUPTED", "TIMEOUT", "TIMED_OUT"].includes(state)) {
        poll();
      }
    } else if (event.event === "result") {
      poll();
    }
  };

  return { observeEvent, poll, flush };
}

/**
 * Rich stream watcher emitting full tool lifecycle updates (running -> success/error, sanitized tail+summary output,
 * optional full log file). What the agent says between two tools is told as a thought, once the next tool begins: what it
 * says last is its answer.
 */
export const watchToolStream = (
  cwd: string,
  onActivity: OnActivity,
  logDir?: string,
  opts?: { onEvent?: (event: Event) => void; onThinkingId?: (id: string) => void },
) => {
  let geminiTurn = 0;
  let said = { id: "", text: "" };
  function publishProgress(aside: string) {
    const { text: clean } = sanitizeAgentText(aside, AGENT_TOOL_USE_LIMITS.maxOutputChars);
    onActivity({ id: `said-${said.id}`.slice(0, 128), name: "Thinking", what: clean.split("\n").find((l) => l.trim())?.trim().slice(0, 120) ?? "", status: "success", outputState: "captured", output: clean });
    said = { id: "", text: "" };
  }
  const thoughts = new Map<string, string>();
  return lineReader((line) => {
    const event = grokEvent(parse(line));
    if (!event) return;
    // What sub-agents say and plan is theirs.
    const own = !event.parent_tool_use_id;
    let emittedThoughtId: string | null = null;
    const thought = own ? thinkingDeltaIn(event) : null;
    if (thought) {
      const next = (thoughts.get(thought.id) ?? "") + thought.delta;
      if (next.trim()) {
        thoughts.set(thought.id, next);
        const clean = summarizeToolOutput(next, { logDir, callId: thought.id, cwd });
        const firstLine = clean.text.split("\n").map((l) => l.trim()).find(Boolean) ?? "";
        emittedThoughtId = thought.id;
        opts?.onThinkingId?.(thought.id);
        onActivity({
          id: thought.id,
          name: "Thinking",
          what: firstLine.slice(0, 120),
          status: thought.done ? "success" : "running",
          outputState: "captured",
          output: clean.text,
          ...(clean.truncated ? { truncated: true } : {}),
        });
      }
      if (thought.done) thoughts.delete(thought.id);
    } else if (own && event.event === "step_update") {
      // Finalize any previously streamed reasoning/thought delta on non-thought step_types (e.g. agent_response) when the step completes without a trailing delta.
      const step = record(event.step_update);
      const state = String(step.state ?? "").toUpperCase();
      if (["DONE", "COMPLETED", "SUCCESS", "ERROR", "FAILED"].includes(state)) {
        const rawId = step.step_id ?? step.id ?? (step.step_index !== undefined ? `think-step-${step.step_index}` : undefined);
        const id = rawId !== undefined ? String(rawId).slice(0, 128) : "think-step";
        const buffered = thoughts.get(id);
        if (buffered?.trim()) {
          thoughts.delete(id);
          const clean = summarizeToolOutput(buffered, { logDir, callId: id, cwd });
          const firstLine = clean.text.split("\n").map((l) => l.trim()).find(Boolean) ?? "";
          emittedThoughtId = id;
          opts?.onThinkingId?.(id);
          onActivity({
            id,
            name: "Thinking",
            what: firstLine.slice(0, 120),
            status: "success",
            outputState: "captured",
            output: clean.text,
            ...(clean.truncated ? { truncated: true } : {}),
          });
        }
      }
    }
    if (event.type === "tool_use") geminiTurn++;
    const text = !own ? null : event.type === "message" && event.role === "assistant" && typeof event.content === "string"
      ? { id: `gemini-${geminiTurn}`, text: event.content }
      : textIn(event);
    if (text) {
      said = text.id && text.id === said.id ? { id: said.id, text: said.text + text.text } : text;
      const plan = planFromText(said.text);
      if (plan) {
        onActivity(plan);
        // The sentence before a checklist is complete even when the list is streaming.
        const start = said.text.search(/^[-*] \[[ xX]\] /m);
        if (start > 0 && said.text.slice(0, start).trim()) {
          const remaining = { ...said, text: said.text.slice(start) };
          publishProgress(said.text.slice(0, start).trim());
          said = remaining;
        }
      }
      // Explicit public commentary can be shown immediately, even without another tool.
      if ((event.type === "item.completed" && record(event.item).phase === "commentary") ||
          (event.type === "assistant" && record(event.message).stop_reason === "tool_use")) {
        const prose = said.text.replace(/^\s*[-*] \[[ xX]\] .*$/gm, "").trim();
        if (prose) publishProgress(prose);
      }
    }
    const tools = toolEventsIn(event, cwd, logDir);
    for (const tool of tools) {
      if (tool.name === "Thinking" && tool.id) opts?.onThinkingId?.(tool.id);
    }
    opts?.onEvent?.(event);
    for (const tool of tools) {
      if (tool.id === PLAN_TOOL_ID && !own) continue;
      if (tool.name === "Thinking" && tool.id && tool.id === emittedThoughtId) continue;
      const aside = tool.status === "running" && tool.id !== PLAN_TOOL_ID && tool.name !== "Thinking" && own ? said.text.replace(/^\s*[-*] \[[ xX]\] .*$/gm, "").trim() : "";
      if (aside) publishProgress(aside);
      onActivity(tool);
    }
  });
};

const count = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.round(v) : 0);

/**
 * Reads a Grok `function` call's arguments, which arrive as a JSON string or as an object.
 * @param raw Arguments from the stream.
 * @returns Argument object the rest of the watcher already understands.
 */
function grokFunctionArgs(raw: unknown): Event {
  if (raw && typeof raw === "object") return raw as Event;
  if (typeof raw !== "string" || !raw.trim()) return {};
  try {
    return record(JSON.parse(raw));
  } catch {
    return { arguments: raw };
  }
}

/**
 * Picks the tool Grok named on a `tool_call` line.
 * Read and shell use `readToolCall` / `shellToolCall`; every other tool uses `function` with its own `name`.
 * @param call The `tool_call` object from the stream.
 * @returns Display name, arguments, and result body.
 */
function grokToolBody(call: Event): { name: string; args: unknown; result: Event } {
  const key = Object.keys(call).find((k) => k.endsWith("ToolCall") || k === "function") ?? "";
  const body = record(call[key]);
  if (key === "function") {
    const named = typeof body.name === "string" && body.name.trim() ? body.name.trim() : "function";
    return { name: normalizeName(named), args: grokFunctionArgs(body.arguments ?? body.args), result: record(body.result) };
  }
  const raw = key.replace(/ToolCall$/, "") || "tool";
  const name = raw === "mcp" ? String(record(body.args).toolName ?? record(body.args).name ?? "mcp") : raw.charAt(0).toUpperCase() + raw.slice(1);
  return { name, args: body.args, result: record(body.result) };
}

/**
 * Turns a Grok tool result into text. Missing output is not a failure: only an explicit error, failure, or rejection is.
 * @param result Result object from a completed `tool_call`.
 * @returns Whether the call failed, and the text to show.
 */
function grokToolOutcome(result: Event): { ok: boolean; content: string } {
  const failed = "error" in result || "failure" in result || "spawnError" in result || "rejected" in result;
  const raw = failed ? (result.error ?? result.failure ?? result.spawnError ?? result.rejected) : result.success;
  if (typeof raw === "string") return { ok: !failed, content: raw };
  if (raw == null && !failed) return { ok: true, content: "" };
  const detail = record(raw ?? result);
  const content =
    [detail.stdout, detail.stderr, detail.content, detail.output, detail.message, detail.errorMessage, detail.error]
      .filter((v) => typeof v === "string" && v)
      .join("\n") || (Object.keys(detail).length ? JSON.stringify(detail) : "");
  return { ok: !failed, content };
}

/**
 * Grok Build (`--output-format stream-json`) streams private `thinking` deltas and `tool_call` started/completed events.
 * Thinking stays out of the live log: the chat already shows the public sentences the agent writes between tools.
 * Tool calls are told as the Claude Code shapes the watcher already knows, so they show live.
 */
export function grokEvent(event: Event | null): Event | null {
  if (!event) return event;
  if (event.type === "thinking") return null;
  if (event.type === "tool_call" && typeof event.call_id === "string") {
    const { name, args, result } = grokToolBody(record(event.tool_call));
    const id = event.call_id.replace(/\s+/g, "_").slice(0, 128);
    if (event.subtype === "started") {
      return { type: "assistant", message: { content: [{ type: "tool_use", id, name, input: args }] } };
    }
    if (event.subtype === "completed") {
      const { ok, content } = grokToolOutcome(result);
      return { type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, is_error: !ok, content }] } };
    }
  }
  return event;
}

/** Computes effective context window size (tokens), applying `effective_context_window_percent` when present. */
export function effectiveContextWindow(windowTokens: unknown, effectivePercent?: unknown): number | undefined {
  const base = count(windowTokens);
  if (base < 1000) return undefined;
  const pct = typeof effectivePercent === "number" && Number.isFinite(effectivePercent) ? effectivePercent : 100;
  if (pct > 0 && pct < 100) return Math.floor((base * pct) / 100);
  return base;
}

/** What a command line says it used, without what its cache spared it. What it thought counts as output; without a split, both sides are 0. */
export function readUsage(raw: unknown): { tokens: number; inputTokens: number; outputTokens: number } {
  const usage = record(raw);
  // Codex counts what came from its cache as input too.
  const cached = count(usage.cached_input_tokens) || count(record(usage.input_tokens_details).cached_tokens);
  const inputTokens = Math.max(0, (count(usage.input_tokens) || count(usage.inputTokens)) - cached);
  // Grok Build says it in camelCase.
  const said = count(usage.output_tokens) || count(usage.outputTokens);
  const total = Math.max(0, (count(usage.total_tokens) || count(usage.totalTokens)) - cached);
  const outputTokens = inputTokens || said ? Math.max(said, total - inputTokens) : 0;
  return { tokens: Math.max(total, inputTokens + outputTokens), inputTokens, outputTokens };
}

function readSingleTurnContextTokens(usage: Event): number {
  const explicit = count(usage.context_tokens) || count(usage.contextTokens);
  if (explicit > 0) return explicit;
  const input = count(usage.input_tokens) || count(usage.inputTokens) || count(usage.prompt_tokens) || count(usage.prompt) || count(usage.promptTokenCount);
  const cacheRead = count(usage.cache_read_input_tokens) || count(usage.cacheReadInputTokens) || count(usage.cacheReadTokens);
  const cacheCreate = count(usage.cache_creation_input_tokens) || count(usage.cacheCreationInputTokens) || count(usage.cacheWriteTokens);
  if (cacheRead > 0 || cacheCreate > 0) return input + cacheRead + cacheCreate;
  const cached =
    count(usage.cached_input_tokens) ||
    count(usage.cached) ||
    count(usage.cachedContentTokenCount) ||
    count(record(usage.input_tokens_details).cached_tokens);
  if (cached > 0) {
    const output = count(usage.output_tokens) || count(usage.candidates) + count(usage.thoughts) || count(usage.candidatesTokenCount);
    const total = count(usage.total_tokens) || count(usage.total) || count(usage.totalTokenCount);
    // If total equals input + cached + output while input excludes cached, sum both; otherwise input already includes cached.
    if (total > 0 && input > 0 && input + cached + output === total) return input + cached;
    return Math.max(input, cached);
  }
  return input;
}

/**
 * Real single-turn context window occupancy (tokens) from a CLI usage object or nested token_count event:
 * - Codex `token_count` / `event_msg`: prioritizes `last_token_usage` and NEVER treats `total_token_usage` as context occupancy.
 * - Claude / Anthropic-style: `input_tokens + cache_read_input_tokens + cache_creation_input_tokens`
 * - Codex / Gemini-style: `input_tokens` / `prompt_tokens` / `prompt` (already includes cached tokens unless `total_tokens` proves otherwise)
 */
export function readContextTokens(raw: unknown): number {
  const obj = record(raw);
  // Check nested Codex token_count / event_msg containers first so last_token_usage always wins over total_token_usage.
  const nestedLast =
    obj.last_token_usage ??
    obj.lastTokenUsage ??
    record(obj.info).last_token_usage ??
    record(obj.info).lastTokenUsage ??
    record(obj.token_usage).last_token_usage ??
    record(obj.token_usage).lastTokenUsage ??
    record(obj.tokenUsage).last_token_usage ??
    record(obj.tokenUsage).lastTokenUsage ??
    record(obj.payload).last_token_usage ??
    record(record(obj.payload).info).last_token_usage ??
    record(record(obj.payload).info).lastTokenUsage;
  if (nestedLast && typeof nestedLast === "object") {
    return readSingleTurnContextTokens(record(nestedLast));
  }
  // If this container only holds cumulative total_token_usage without last_token_usage or direct input_tokens, never impersonate cumulative usage.
  if (
    obj.total_token_usage ||
    obj.totalTokenUsage ||
    record(obj.info).total_token_usage ||
    record(record(obj.payload).info).total_token_usage
  ) {
    const direct = readSingleTurnContextTokens(obj);
    return direct > 0 ? direct : 0;
  }
  return readSingleTurnContextTokens(obj);
}

function readDirectContextLimit(obj: Event): number | undefined {
  const effective =
    count(obj.effective_context_window) ||
    count(obj.effectiveContextWindow) ||
    count(obj.model_context_window) ||
    count(obj.modelContextWindow);
  if (effective >= 1000) return effective;
  const pct = obj.effective_context_window_percent ?? obj.effectiveContextWindowPercent;
  const baseWindow = count(obj.contextWindow) || count(obj.context_window);
  if (baseWindow >= 1000) return effectiveContextWindow(baseWindow, pct);
  const fallback =
    count(obj.max_context_tokens) ||
    count(obj.maxContextTokens) ||
    count(obj.contextLimit) ||
    count(obj.context_limit);
  return fallback >= 1000 ? fallback : undefined;
}

/** Extracts an explicit positive context window limit (tokens) reported by a CLI event, nested Codex payload/info, or usage block. */
export function readContextLimit(raw: unknown): number | undefined {
  const obj = record(raw);
  const direct = readDirectContextLimit(obj);
  if (direct) return direct;
  const payload = record(obj.payload);
  for (const candidate of [
    obj.info,
    obj.token_usage,
    obj.tokenUsage,
    obj.usage,
    obj.turn_context,
    obj.metadata,
    payload,
    payload.info,
    payload.token_usage,
    payload.tokenUsage,
    payload.usage,
  ]) {
    if (candidate && typeof candidate === "object") {
      const found = readDirectContextLimit(record(candidate));
      if (found) return found;
    }
  }
  return undefined;
}

/** True when a Codex `item.*` event represents a tool/command call (implying multiple model calls inside one turn). */
const isCodexToolItem = (item: Event): boolean => {
  const kind = String(item.type ?? "").toLowerCase();
  return [
    "command_execution",
    "mcp_tool_call",
    "file_change",
    "web_search",
    "function_call",
    "tool_call",
    "custom_tool_call",
  ].includes(kind);
};

/** True when an event is a Codex token_count / token_usage update (top-level or nested inside `event_msg`). */
const isCodexTokenEvent = (event: Event): boolean => {
  const topType = String(event.type ?? "");
  if (topType === "token_count" || topType === "thread.token_usage.updated") return true;
  if (topType === "event_msg") {
    const pType = String(record(event.payload).type ?? "");
    return pType === "token_count" || pType === "token_usage";
  }
  return false;
};

/** Extracts a model identifier from Codex `turn_context`, `session_meta`, `thread.started`, or `turn.completed` events. */
const codexEventModel = (event: Event): string | undefined => {
  const payload = record(event.payload);
  const collab = record(payload.collaboration_mode);
  const settings = record(collab.settings);
  const found = [event.model, payload.model, settings.model].find((v) => typeof v === "string" && v.trim());
  return typeof found === "string" ? found.trim() : undefined;
};

/** What is known of a run while it goes on: kept when it is ended before it could answer. */
export interface RunProgress {
  /** Used so far, as its answer would count it. */
  tokens?: number;
  inputTokens?: number;
  outputTokens?: number;
  /** Latest turn's real context window occupancy (tokens). */
  contextTokens?: number;
  /** Explicit model context window limit reported by the CLI, if any. */
  contextLimit?: number;
  sessionId?: string;
  /** The model it took. */
  model?: string;
}

/** Reads from the events of Claude Code, Codex, Gemini CLI, and Antigravity, as they come, what a run has used, its session and its model. */
export function watchRun(onProgress: (p: RunProgress) => void) {
  // A message is told once for each of its parts, each time with what all of it used.
  const used = new Map<string, ReturnType<typeof readUsage>>();
  let codexSawTokenCount = false;
  let codexSawToolItem = false;
  let lastKnownLimit: number | undefined;
  return lineReader((line) => {
    const event = parse(line);
    if (!event) return;
    if (event.type === "system" && event.subtype === "init") {
      const limit = readContextLimit(event);
      if (limit) lastKnownLimit = limit;
      onProgress({
        ...(typeof event.session_id === "string" ? { sessionId: event.session_id } : {}),
        ...(typeof event.model === "string" ? { model: event.model } : {}),
        ...(limit ? { contextLimit: limit } : {}),
      });
    }
    if (event.type === "init" && typeof event.session_id === "string") {
      const limit = readContextLimit(event);
      if (limit) lastKnownLimit = limit;
      onProgress({
        sessionId: event.session_id,
        ...(typeof event.model === "string" ? { model: event.model } : {}),
        ...(limit ? { contextLimit: limit } : {}),
      });
    }
    if (event.type === "thread.started" && typeof event.thread_id === "string") {
      const limit = readContextLimit(event);
      if (limit) lastKnownLimit = limit;
      const model = codexEventModel(event);
      onProgress({
        sessionId: event.thread_id,
        ...(model ? { model } : {}),
        ...(limit ? { contextLimit: limit } : {}),
      });
    }
    if (event.type === "turn_context" || event.type === "session_meta") {
      const limit = readContextLimit(event);
      if (limit) lastKnownLimit = limit;
      const model = codexEventModel(event);
      if (model || limit) {
        onProgress({ ...(model ? { model } : {}), ...(limit ? { contextLimit: limit } : {}) });
      }
    }
    if ((event.type === "item.started" || event.type === "item.completed") && isCodexToolItem(record(event.item))) {
      codexSawToolItem = true;
    }
    if (isCodexTokenEvent(event)) {
      const ctx = readContextTokens(event);
      const limit = readContextLimit(event);
      if (limit) lastKnownLimit = limit;
      if (ctx > 0) codexSawTokenCount = true;
      if (ctx > 0 || limit) {
        onProgress({
          ...(ctx > 0 ? { contextTokens: ctx } : {}),
          ...(limit ? { contextLimit: limit } : {}),
        });
      }
      return;
    }
    if (event.type === "turn.completed" && event.usage) {
      const u = readUsage(event.usage);
      const limit = readContextLimit(event) ?? readContextLimit(event.usage);
      if (limit) lastKnownLimit = limit;
      const model = codexEventModel(event);
      // Prefer explicit last_token_usage; only fall back to turn.completed.usage when no tool calls made it cumulative.
      const explicitLast =
        record(event).last_token_usage ??
        record(event.usage).last_token_usage ??
        record(event.info).last_token_usage;
      let ctx = explicitLast ? readContextTokens(explicitLast) : 0;
      if (!ctx && !codexSawTokenCount && !codexSawToolItem) {
        const candidate = readContextTokens(event.usage);
        if (candidate > 0 && (!lastKnownLimit || candidate <= lastKnownLimit)) ctx = candidate;
      }
      onProgress({
        tokens: u.tokens,
        inputTokens: u.inputTokens,
        outputTokens: u.outputTokens,
        ...(model ? { model } : {}),
        ...(ctx > 0 ? { contextTokens: ctx } : {}),
        ...(limit ? { contextLimit: limit } : {}),
      });
    }
    if (event.usage && typeof event.usage === "object") {
      const u = readUsage(event.usage);
      const ctx = readContextTokens(event.usage);
      const limit = readContextLimit(event) ?? readContextLimit(event.usage);
      if (u.tokens || ctx || limit) onProgress({ ...(u.tokens ? { tokens: u.tokens, inputTokens: u.inputTokens, outputTokens: u.outputTokens } : {}), ...(ctx ? { contextTokens: ctx } : {}), ...(limit ? { contextLimit: limit } : {}) });
    }
    if (event.event === "init") {
      const init = record(event.init);
      const { model } = init;
      const limit = readContextLimit(init) ?? readContextLimit(event);
      if (limit) lastKnownLimit = limit;
      onProgress({
        ...(typeof event.conversation_id === "string" ? { sessionId: event.conversation_id } : {}),
        ...(typeof model === "string" ? { model } : {}),
        ...(limit ? { contextLimit: limit } : {}),
      });
    }
    if (event.type === "result") {
      const modelUsage = record(event.modelUsage);
      const limits = Object.values(modelUsage)
        .map((m) => readContextLimit(m))
        .filter((n): n is number => !!n);
      const limit = limits[0] ?? readContextLimit(event) ?? readContextLimit(event.usage);
      if (limit) {
        lastKnownLimit = limit;
        onProgress({ contextLimit: limit });
      }
    }
    const step = record(event.event === "step_update" ? event.step_update : null);
    const message = record(event.type === "assistant" ? event.message : null);
    const usage = record(message.usage ?? step.usage);
    const id = message.id ?? step.step_index;
    const isOwnAssistant = event.type === "assistant" && !event.parent_tool_use_id;
    const ctx = isOwnAssistant || event.event === "step_update" ? readContextTokens(usage) : 0;
    const limit = readContextLimit(usage) ?? readContextLimit(step);
    if (limit) lastKnownLimit = limit;
    if (id === undefined || typeof usage.output_tokens !== "number") {
      if (ctx > 0 || limit) {
        onProgress({ ...(ctx > 0 ? { contextTokens: ctx } : {}), ...(limit ? { contextLimit: limit } : {}) });
      }
      return;
    }
    used.set(String(id), readUsage(usage));
    const sum = (key: "tokens" | "inputTokens" | "outputTokens") => [...used.values()].reduce((n, u) => n + u[key], 0);
    onProgress({
      tokens: sum("tokens"),
      inputTokens: sum("inputTokens"),
      outputTokens: sum("outputTokens"),
      ...(ctx > 0 ? { contextTokens: ctx } : {}),
      ...(limit ? { contextLimit: limit } : {}),
    });
  });
}

/** A stream of events as the one list the rest of the runner reads, the answers of Antigravity, Gemini CLI, and Codex told as Claude Code's is. */
export function asOneAnswer(stdout: string): string {
  const events = stdout
    .split("\n")
    .map(parse)
    .filter((e) => e !== null);
  if (!events.length) return stdout;
  if (events.some((e) => Array.isArray(e.choices))) {
    const end = [...events].reverse().find((e) => e.type === "result");
    const usage = record(end?.usage ?? end?.token_usage ?? end?.tokenUsage);
    const resultText = [end?.result, end?.text, end?.content].find((v) => typeof v === "string") as string | undefined;
    const answer = events.map((e) => {
      const choices = Array.isArray(e.choices) ? e.choices.map(record) : [];
      const delta = record(record(choices[0]).delta);
      return typeof delta.content === "string" ? delta.content : "";
    }).join("");
    return JSON.stringify([{ type: "result", result: resultText ?? answer, usage }]);
  }
  const init = events.find((e) => e.type === "init" && e.session_id);
  if (init) {
    const end = events.filter((e) => e.type === "result").at(-1);
    const stats = record(end?.stats);
    const failed = end?.status !== "success";
    const answer = events
      .slice(events.map((e) => e.type).lastIndexOf("tool_use") + 1)
      .filter((e) => e.type === "message" && e.role === "assistant")
      .map((e) => e.content)
      .join("");
    const result = failed ? String(record(end?.error).message ?? "Gemini stream ended without a successful result") : answer;
    const contextWindow = readContextLimit(end) ?? readContextLimit(stats) ?? readContextLimit(init);
    // Prefer per-message usage on assistant events if emitted; stats is cumulative across tool_calls.
    const lastMsgUsage = [...events]
      .reverse()
      .find((e) => e.type === "message" && e.role === "assistant" && (e.usage || e.usageMetadata));
    const perTurnCtx = lastMsgUsage ? readContextTokens(lastMsgUsage.usage ?? lastMsgUsage.usageMetadata) : 0;
    const hadToolCalls = count(stats.tool_calls) > 0 || events.some((e) => e.type === "tool_use");
    return JSON.stringify([
      {
        type: "result",
        is_error: failed,
        result,
        session_id: init.session_id,
        ...(typeof init.model === "string" && init.model ? { model: init.model } : {}),
        ...(contextWindow ? { contextWindow } : {}),
        ...(perTurnCtx > 0 ? { contextTokens: perTurnCtx } : hadToolCalls ? { cumulativeUsageOnly: true } : {}),
        usage: { ...stats, cached_input_tokens: stats.cached },
      },
    ]);
  }
  const thread = events.find((e) => e.type === "thread.started");
  const hasCodexTokenOrTurn = events.some((e) => isCodexTokenEvent(e) || e.type === "turn.completed" || e.type === "turn.failed");
  if (thread || hasCodexTokenOrTurn) {
    const said = events.map((e) => record(e.type === "item.completed" ? e.item : null)).filter((i) => i.type === "agent_message");
    const end = events.filter((e) => e.type === "turn.completed" || e.type === "turn.failed").at(-1);
    const failed = end?.type === "turn.failed";
    const result = failed ? String(record(end!.error).message ?? "turn failed") : String(said.at(-1)?.text ?? "");
    const lastTokenEvent = [...events].reverse().find((e) => isCodexTokenEvent(e) && (readContextTokens(e) > 0 || readContextLimit(e)));
    const contextWindow =
      [...events]
        .reverse()
        .map((e) => readContextLimit(e))
        .find((n): n is number => !!n);
    const model = [...events]
      .reverse()
      .map((e) => codexEventModel(e))
      .find((m): m is string => !!m);
    const explicitLastCtx =
      (lastTokenEvent ? readContextTokens(lastTokenEvent) : 0) ||
      (end ? readContextTokens(record(end).last_token_usage ?? record(end.usage).last_token_usage ?? record(end.info).last_token_usage) : 0);
    const hadToolCalls = events.some((e) => (e.type === "item.started" || e.type === "item.completed") && isCodexToolItem(record(e.item)));
    return JSON.stringify([
      {
        type: "result",
        is_error: failed,
        result,
        usage: end?.usage,
        ...(thread?.thread_id ? { session_id: thread.thread_id } : {}),
        ...(model ? { model } : {}),
        ...(contextWindow ? { contextWindow } : {}),
        ...(explicitLastCtx > 0 ? { contextTokens: explicitLastCtx } : hadToolCalls ? { cumulativeUsageOnly: true } : {}),
      },
    ]);
  }
  // Grok `stream-json` puts every assistant message into `result`, joined with nothing.
  // Claude, Codex, Gemini and Antigravity keep only the last answer. Do the same here:
  // the last whole assistant message is the reply; earlier sentences already went to the process log.
  if (events.some((e) => e.type === "thinking" || (e.type === "tool_call" && typeof e.call_id === "string"))) {
    const end = [...events].reverse().find((e) => e.type === "result");
    const assistants = events.filter((e) => e.type === "assistant" && !e.parent_tool_use_id);
    const textOf = (event: Event) => {
      const content = record(event.message).content;
      if (!Array.isArray(content)) return "";
      return content
        .map(record)
        .filter((part) => part.type === "text" && typeof part.text === "string")
        .map((part) => part.text)
        .join("");
    };
    // Partial chunks and messages written before a tool carry `timestamp_ms`. The run's last message has none.
    const last = [...assistants].reverse().find((e) => e.timestamp_ms == null) ?? assistants.at(-1);
    const answer = last ? textOf(last).trim() : "";
    if (end && answer) {
      return JSON.stringify(events.map((e) => (e === end ? { ...e, result: answer } : e)));
    }
  }
  return JSON.stringify(
    events.map((e) => {
      if (e.event !== "result") return e;
      const r = record(e.result);
      const failed = r.status !== "SUCCESS";
      const contextWindow = readContextLimit(r) ?? readContextLimit(r.usage);
      return {
        type: "result",
        is_error: failed,
        result: failed ? String(r.error || r.response || r.status) : r.response,
        usage: r.usage,
        session_id: r.conversation_id,
        ...(typeof r.model === "string" && r.model ? { model: r.model } : {}),
        ...(contextWindow ? { contextWindow } : {}),
      };
    }),
  );
}
