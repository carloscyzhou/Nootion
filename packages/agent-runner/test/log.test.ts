import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { cliExitHint, formatFailureCard, runnerLogPath, writeFdLine } from "../src/log.js";

describe("runner logs", () => {
  it("points isolated accounts at their own runner.log", () => {
    expect(runnerLogPath("/Users/carlos/.nootion/accounts/grok-build", "/Users/carlos")).toBe(
      "/Users/carlos/.nootion/accounts/grok-build/runner.log",
    );
    expect(runnerLogPath(undefined, "/Users/carlos")).toBe("/Users/carlos/.nootion/runner.log");
  });

  it("writes a log line to disk immediately", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nootion-log-"));
    const file = path.join(dir, "runner.log");
    const fd = fs.openSync(file, "a");
    try {
      writeFdLine(fd, "hello log");
      expect(fs.readFileSync(file, "utf8")).toBe("hello log\n");
    } finally {
      fs.closeSync(fd);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("explains cancelled turns and SIGTERM exits", () => {
    expect(cliExitHint("grok", null, "CLI reported failure (cancelled). Partial output: checking")).toContain("nobody could approve");
    expect(cliExitHint("grok", null, "CLI reported failure (cancelled). Partial output: checking")).toContain("checking. The headless");
    expect(cliExitHint("grok", 143, "")).toContain("SIGTERM, exit 143");
    expect(cliExitHint("grok", 1, "boom")).toBe("boom");
  });

  it("reports the HTTP status without publishing a gateway error page", () => {
    const card = formatFailureCard({
      kind: "codex",
      detail: 'CLI error: <!DOCTYPE html><html><head><title>502 - Web error</title><style>body{}</style></head>',
      logFile: "/tmp/runner.log",
    });
    expect(card).toContain("HTTP 502");
    expect(card).not.toMatch(/DOCTYPE|<style>/);
    expect(card).toContain("](/tmp/runner.log)");
  });

  it("puts the isolated log path on the failure card as a file link", () => {
    const card = formatFailureCard({
      kind: "grok-build",
      detail: "CLI reported failure (cancelled).",
      logFile: "/Users/carlos/.nootion/accounts/grok-build/runner.log",
      lastTool: "Shell ps",
    });
    expect(card).toContain("grok-build");
    expect(card).toContain("[/Users/carlos/.nootion/accounts/grok-build/runner.log](/Users/carlos/.nootion/accounts/grok-build/runner.log)");
    expect(card).toContain("Shell ps");
  });
});
