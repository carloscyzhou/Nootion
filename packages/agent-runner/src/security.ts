import path from "node:path";

/** Commands and patterns that are strictly forbidden in headless agent execution (§6, §7.5, §7.7). */
const DANGEROUS_PATTERNS: { pattern: RegExp; reason: string }[] = [
  { pattern: /\brm\s+-[a-zA-Z]*r[a-zA-Z]*f?\s+\/($|\s|\*)/i, reason: "Recursive root deletion is forbidden." },
  { pattern: /\b(mkfs|fdisk|parted|shutdown|reboot|poweroff)\b/i, reason: "System disk/power commands are forbidden." },
  { pattern: /\bdd\s+if=/i, reason: "Raw block device writes (dd) are forbidden." },
  { pattern: /\bDROP\s+(DATABASE|TABLE|SCHEMA)\b/i, reason: "Destructive SQL DROP commands are forbidden." },
  { pattern: /\bTRUNCATE\s+TABLE\b/i, reason: "Destructive SQL TRUNCATE commands are forbidden." },
  { pattern: /\bgit\s+push\b[^\n]*(\s--force\b|\s-f\b|--force-with-lease\b)/i, reason: "Force pushing is forbidden (§7.7)." },
  {
    pattern: /\bgit\s+push\s+\S+\s+(HEAD:)?(refs\/heads\/)?(main|master|develop)\b/i,
    reason: "Direct push to protected branches (main/master/develop) is forbidden; use a feature branch & PR (§7.5).",
  },
  { pattern: /\bgit\s+reset\s+--hard\b/i, reason: "Hard reset outside isolated setup is blocked by default." },
  { pattern: /\bchmod\s+(-R\s+)?777\s+\//i, reason: "System-wide permission changes are forbidden." },
  { pattern: /(?:^|\s)\/etc\/(passwd|shadow|sudoers|systemd|ssh)/i, reason: "Modifying system configuration files is forbidden." },
];

/** Default allowlist of command prefixes permitted in headless worktree mode (§7.7). */
export const DEFAULT_ALLOWED_COMMANDS = [
  "git",
  "node",
  "npm",
  "pnpm",
  "yarn",
  "npx",
  "tsx",
  "tsc",
  "vitest",
  "jest",
  "pytest",
  "python",
  "python3",
  "cargo",
  "go",
  "ls",
  "cat",
  "rg",
  "grep",
  "find",
  "sed",
  "awk",
  "head",
  "tail",
  "wc",
  "mkdir",
  "cp",
  "mv",
  "touch",
  "echo",
  "gh",
] as const;

export interface CommandCheckResult {
  allowed: boolean;
  needsHumanApproval: boolean;
  reason?: string;
}

/** Validates a shell command against dangerous patterns, protected branches, and the runner's allowlist (§7.7). */
export function validateCommandPolicy(
  command: string,
  opts: {
    allowedPrefixes?: readonly string[];
    requireApprovalPatterns?: RegExp[];
  } = {},
): CommandCheckResult {
  const trimmed = command.trim();
  if (!trimmed) return { allowed: false, needsHumanApproval: false, reason: "Empty command." };

  for (const rule of DANGEROUS_PATTERNS) {
    if (rule.pattern.test(trimmed)) {
      return { allowed: false, needsHumanApproval: false, reason: rule.reason };
    }
  }

  for (const approvalRe of opts.requireApprovalPatterns ?? []) {
    if (approvalRe.test(trimmed)) {
      return {
        allowed: false,
        needsHumanApproval: true,
        reason: `Command "${trimmed.slice(0, 120)}" requires explicit human approval.`,
      };
    }
  }

  const allow = opts.allowedPrefixes ?? DEFAULT_ALLOWED_COMMANDS;
  const binary = path.basename(trimmed.split(/\s+/)[0] ?? "");
  if (!allow.includes(binary)) {
    return {
      allowed: false,
      needsHumanApproval: true,
      reason: `Executable "${binary}" is not in the headless command allowlist.`,
    };
  }

  return { allowed: true, needsHumanApproval: false };
}

/** Ensures a target path stays strictly inside the assigned git worktree directory (§7.7). */
export function isPathInsideWorktree(worktreeDir: string, candidatePath: string): boolean {
  const root = path.resolve(worktreeDir);
  const resolved = path.resolve(root, candidatePath);
  return resolved === root || resolved.startsWith(root + path.sep);
}

/** Formats a structured, bounded result_summary template without raw log bloat (§7.8). */
export function formatStructuredResultSummary(input: {
  whatWasDone: string;
  changedFiles: string[];
  testSummary: string;
  remainingIssues?: string;
}): string {
  const filesList =
    input.changedFiles.length === 0
      ? "- (no tracked file changes)"
      : input.changedFiles
          .slice(0, 40)
          .map((f) => `- \`${f}\``)
          .join("\n") + (input.changedFiles.length > 40 ? `\n- …and ${input.changedFiles.length - 40} more file(s)` : "");

  return [
    "### What was done",
    input.whatWasDone.trim().slice(0, 6000),
    "",
    "### Files changed",
    filesList,
    "",
    "### Test results",
    input.testSummary.trim().slice(0, 3000) || "Not run",
    "",
    "### Remaining notes / issues",
    (input.remainingIssues?.trim() || "None").slice(0, 2000),
  ].join("\n");
}
