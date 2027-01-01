import { visibleCliKinds, visibleCli } from "../src/agents/cliOrder";
import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { RunnerGuide, buildRunnerCommand, pairingCodeFromCommand, predictedAccountId, type BuildRunnerCommandInput } from "../src/agents/RunnerGuide";

const base: BuildRunnerCommandInput = {
  mode: "login",
  windows: false,
  kind: "claude-code",
  connectNow: true,
  autoStart: true,
  origin: "https://nootion.example.com",
  pairingCode: "ABCDEFGHJKLMNPQRSTUV",
  manageAction: "list",
  targetAccount: "claude-code-work",
  clearConfig: false,
  runnerAction: "status",
  repoPath: "",
};

describe("RunnerGuide command builder", () => {
  it("offers Claude Code in the accounts and terminal guide", () => {
    expect(visibleCliKinds).toEqual(["codex", "claude-code", "grok-build", "antigravity"]);
    expect(visibleCli("claude-code")).toBe(true);
    expect(visibleCli("gemini-cli")).toBe(false);
    expect(renderToStaticMarkup(createElement(RunnerGuide, { windows: false }))).toContain('data-guide-cli="claude-code"');
  });
  it("extracts pairing code from connect command", () => {
    expect(pairingCodeFromCommand("curl -fsSL https://nootion.example.com/api/agents/connect/ABCDEFGHJKLMNPQRSTUV | sh")).toBe("ABCDEFGHJKLMNPQRSTUV");
    expect(pairingCodeFromCommand("curl -fsSL https://example.com | sh")).toBeNull();
  });

  it("builds guided login command with pairing + auto-start on Unix and Windows", () => {
    const unix = buildRunnerCommand(base);
    expect(unix).toBe(
      "node ~/.nootion/runner.mjs accounts login --kind claude-code --url https://nootion.example.com --code ABCDEFGHJKLMNPQRSTUV --start",
    );

    const win = buildRunnerCommand({ ...base, windows: true, label: "my team" });
    expect(win).toBe(
      `node "$HOME\\.nootion\\runner.mjs" accounts login --kind claude-code --label 'my team' --url https://nootion.example.com --code ABCDEFGHJKLMNPQRSTUV --start`,
    );
  });

  it("respects custom account ID and toggles", () => {
    const cmd = buildRunnerCommand({
      ...base,
      kind: "antigravity",
      label: "personal",
      customId: "agy-main",
      connectNow: false,
      autoStart: false,
    });
    expect(cmd).toBe("node ~/.nootion/runner.mjs accounts login --kind antigravity --label personal --id agy-main");
    expect(predictedAccountId("antigravity", "personal", "agy-main")).toBe("antigravity-agy-main");
  });

  it("builds account management and runner control commands", () => {
    expect(buildRunnerCommand({ ...base, mode: "manage", manageAction: "list" })).toBe("node ~/.nootion/runner.mjs accounts list");
    expect(buildRunnerCommand({ ...base, mode: "manage", manageAction: "connect" })).toBe(
      "node ~/.nootion/runner.mjs accounts connect claude-code-work --url https://nootion.example.com --code ABCDEFGHJKLMNPQRSTUV && node ~/.nootion/runner.mjs accounts start claude-code-work",
    );
    expect(buildRunnerCommand({ ...base, mode: "manage", manageAction: "start" })).toBe("node ~/.nootion/runner.mjs accounts start claude-code-work");
    expect(buildRunnerCommand({ ...base, mode: "manage", manageAction: "stop" })).toBe("node ~/.nootion/runner.mjs accounts stop claude-code-work");
    expect(buildRunnerCommand({ ...base, mode: "manage", manageAction: "delete", clearConfig: true })).toBe(
      "node ~/.nootion/runner.mjs accounts delete claude-code-work --clear-config",
    );
    expect(buildRunnerCommand({ ...base, mode: "manage", manageAction: "restore" })).toBe("node ~/.nootion/runner.mjs accounts restore");
    expect(buildRunnerCommand({ ...base, mode: "runner", runnerAction: "status" })).toBe("node ~/.nootion/runner.mjs status");
    expect(buildRunnerCommand({ ...base, mode: "runner", runnerAction: "stopAll" })).toBe("node ~/.nootion/runner.mjs stop --all");
    expect(buildRunnerCommand({ ...base, mode: "runner", runnerAction: "repo", repoPath: "/Users/carlos/My Project" })).toBe(
      "node ~/.nootion/runner.mjs --repo '/Users/carlos/My Project'",
    );
  });
});
