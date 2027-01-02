#!/usr/bin/env node
/**
 * Tiered test runner:
 * - Maps changed git files (vs origin/develop or HEAD) to targeted package/file test runs.
 * - Uses compact `--reporter=dot` output on pass; writes full logs to `.nootion-files/logs/` and prints tail summary ONLY on failure.
 * - Pass `--all` to run the full workspace suite (intended for pre-merge / nightly CI).
 */
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const runAll = args.includes("--all");
const baseRef = args.find((a) => a.startsWith("--base="))?.slice(7) ?? "HEAD";

function changedFiles() {
  try {
    const staged = execFileSync("git", ["diff", "--name-only", baseRef], { encoding: "utf8" });
    const untracked = execFileSync("git", ["ls-files", "--others", "--exclude-standard"], { encoding: "utf8" });
    return [...new Set([...staged.split("\n"), ...untracked.split("\n")].map((s) => s.trim()).filter(Boolean))];
  } catch {
    return [];
  }
}

function planRuns(files) {
  if (runAll || !files.length) {
    return [{ label: "all workspaces", cmd: "pnpm", args: ["-r", "test"] }];
  }
  const runs = [];
  const sharedChanged = files.some((f) => f.startsWith("packages/shared/"));
  const runnerChanged = files.some((f) => f.startsWith("packages/agent-runner/"));
  const webFiles = files.filter((f) => f.startsWith("apps/web/"));
  const serverFiles = files.filter((f) => f.startsWith("apps/server/"));

  if (runnerChanged || sharedChanged) {
    runs.push({ label: "@nootion/agent-runner", cmd: "pnpm", args: ["--filter", "@nootion/agent-runner", "exec", "vitest", "run", "--reporter=dot"] });
  }
  if (webFiles.length) {
    const targets = new Set();
    // A source file nothing is known about: all tests of its package.
    let whole = false;
    for (const f of webFiles) {
      if (f.includes("agents/") || f.includes("ui/") || f.endsWith("index.css")) {
        targets.add("test/agents.test.ts");
        targets.add("test/design.test.ts");
      } else if (f.endsWith(".test.ts") || f.endsWith(".test.tsx")) {
        targets.add(f.replace(/^apps\/web\//, ""));
      } else if (f.includes("/src/")) whole = true;
    }
    runs.push({
      label: "@nootion/web (related)",
      cmd: "pnpm",
      args: ["--filter", "@nootion/web", "exec", "vitest", "run", "--reporter=dot", ...(whole ? [] : targets)],
    });
  }
  if (serverFiles.length || sharedChanged || runnerChanged) {
    const targets = new Set();
    // A source file nothing is known about: all tests of its package.
    let whole = false;
    for (const f of serverFiles) {
      if (f.includes("mcp.ts")) {
        targets.add("test/mcp.test.ts");
        targets.add("test/agent-efficiency.test.ts");
        targets.add("test/agent-spaces.test.ts");
        targets.add("test/agent-pairing.test.ts");
        targets.add("test/agent-rules-mcp.test.ts");
        targets.add("test/agents.test.ts");
      } else if (f.includes("build.mjs") || f.includes("runner-bundle.mjs") || f.includes("agent-pairing.ts")) {
        targets.add("test/runner-bundle.test.ts");
      } else if (f.endsWith("/agent-chats.ts")) {
        targets.add("test/agent-chat-actions.test.ts");
      } else if (f.endsWith("/agent-plans.ts")) {
        targets.add("test/agent-plans.test.ts");
      } else if (f.includes("agents.ts") || f.includes("routes/agents.ts")) {
        targets.add("test/agent-progress.test.ts");
        targets.add("test/agent-teamwork.test.ts");
        targets.add("test/agent-efficiency.test.ts");
      } else if (f.endsWith(".test.ts")) {
        targets.add(f.replace(/^apps\/server\//, ""));
      } else if (f.includes("/src/")) whole = true;
    }
    if (sharedChanged || runnerChanged) {
      targets.add("test/runner-bundle.test.ts");
    }
    if (sharedChanged && targets.size === 1) {
      targets.add("test/agent-efficiency.test.ts");
      targets.add("test/agent-progress.test.ts");
    }
    const existing = [...targets].filter((t) => fs.existsSync(path.join("apps/server", t)));
    runs.push({
      label: "@nootion/server (related)",
      cmd: "pnpm",
      args: ["--filter", "@nootion/server", "exec", "vitest", "run", "--reporter=dot", ...(whole ? [] : existing)],
    });
  }
  return runs.length
    ? runs
    : [{ label: "agent-runner smoke", cmd: "pnpm", args: ["--filter", "@nootion/agent-runner", "exec", "vitest", "run", "--reporter=dot"] }];
}

const files = changedFiles();
const runs = planRuns(files);
const logDir = path.join(".nootion-files", "logs");
let failed = 0;

console.log(`[test:tiered] changed=${files.length}, plans=${runs.map((r) => r.label).join(", ")}`);
for (const run of runs) {
  const t0 = Date.now();
  const res = spawnSync(run.cmd, run.args, { encoding: "utf8", maxBuffer: 20 * 1024 * 1024 });
  const ms = Date.now() - t0;
  const combined = `${res.stdout ?? ""}\n${res.stderr ?? ""}`.trim();
  const summaryLine = combined
    .split("\n")
    .filter((l) => /Tests\s+\d+|Test Files\s+\d+|passed|failed/i.test(l))
    .slice(-2)
    .join(" | ");
  if (res.status === 0) {
    console.log(`  PASS ${run.label} (${ms}ms) ${summaryLine}`);
  } else {
    failed++;
    fs.mkdirSync(logDir, { recursive: true });
    const logPath = path.join(logDir, `test-fail-${run.label.replace(/[^a-z0-9]+/gi, "-")}-${Date.now()}.log`);
    fs.writeFileSync(logPath, combined, "utf8");
    const tail = combined.slice(-1800);
    console.error(`  FAIL ${run.label} (${ms}ms) — full log: ${logPath}\n${tail}`);
  }
}

process.exit(failed ? 1 : 0);
