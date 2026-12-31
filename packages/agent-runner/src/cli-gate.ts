import { AGENT_CLI_KINDS, type AgentCliKind } from "@nootion/shared";
import { invocation } from "./clis.js";

/** One failed or warned requirement of a CLI's unattended launch. */
export interface CliGateIssue {
  kind: AgentCliKind;
  level: "error" | "warn";
  message: string;
}

const joined = (args: string[]) => args.join(" ");

/**
 * Checks that a built-in CLI can work with nobody at the keyboard:
 * no unanswered approval prompt, streamed steps where the runner can parse them,
 * and a deny rule for force-push.
 * @param home Home used only to fill `{dir}` in custom CLIs; built-ins ignore it.
 */
export function checkCliGate(home: string): CliGateIssue[] {
  const issues: CliGateIssue[] = [];
  for (const kind of AGENT_CLI_KINDS) {
    const work = invocation(kind, "work", "ping", home, home);
    const answer = invocation(kind, "answer", "ping", home, home);
    const workText = joined(work.args);
    const answerText = joined(answer.args);

    if (kind === "grok-build") {
      if (!work.args.includes("--always-approve")) {
        issues.push({ kind, level: "error", message: "work mode must pass --always-approve; acceptEdits still asks for shell approval" });
      }
      if (work.args.includes("acceptEdits") || answer.args.includes("--always-approve")) {
        issues.push({ kind, level: "error", message: "answer mode must stay read-only; work mode must not use acceptEdits" });
      }
    }

    const streams =
      work.args.includes("stream-json") ||
      (kind === "codex" && work.args.includes("--json")) ||
      kind === "copilot" ||
      kind === "opencode";
    if (!streams) {
      issues.push({
        kind,
        level: kind === "qwen-code" ? "warn" : "error",
        message: "work mode does not stream steps; thinking and tool calls will not show until the turn ends",
      });
    }

    if (kind !== "codex" && kind !== "antigravity" && kind !== "opencode" && !/git push --force|git push -f/.test(workText)) {
      issues.push({ kind, level: "warn", message: "work mode has no explicit deny for git push --force" });
    }

    if (kind === "claude-code" && !workText.includes("Bash") && !work.args.includes("acceptEdits")) {
      issues.push({ kind, level: "error", message: "Claude work mode must allow Bash or it will wait for approval" });
    }
    if (kind === "copilot" && !work.args.includes("--no-ask-user")) {
      issues.push({ kind, level: "error", message: "Copilot work mode must pass --no-ask-user" });
    }
    if (kind === "antigravity" && !work.args.includes("--dangerously-skip-permissions")) {
      issues.push({ kind, level: "error", message: "Antigravity work mode must skip permission prompts" });
    }
    if (!answer.args.length) {
      issues.push({ kind, level: "error", message: "answer mode has no arguments" });
    }
    void answerText;
  }
  return issues;
}
