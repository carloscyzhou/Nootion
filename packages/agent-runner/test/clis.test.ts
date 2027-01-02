import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AGENT_CLI_KINDS } from "@nootion/shared";
import {
  antigravityPlan,
  askPlan,
  accountOf,
  buildAnswerInvocation,
  codexModels,
  defaultCliAnswerer,
  defaultsOf,
  modelsListed,
  tuningOf,
  gatewayModelsOf,
  modelsFromProviderList,
  canAnswer,
  detectAvailableClis,
  findCli,
  invocation,
  ownClis,
  parseCliUsageAndOutput,
  planIn,
  planTold,
  usageJsonPlan,
  planUsage,
  saveOwnCli,
  signedOutIn,
} from "../src/index.js";

let home: string;
const install = (name: string, dir = ".local/bin") => {
  const file = path.join(home, dir, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "#!/bin/sh\n", { mode: 0o755 });
  return file;
};
const put = (file: string, value: unknown) => {
  const target = path.join(home, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, typeof value === "string" ? value : JSON.stringify(value));
};

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "nootion-clis-"));
  for (const name of ["CODEX_HOME", "CLAUDE_CONFIG_DIR", "NOOTION_CLI_CONFIG_DIR"]) vi.stubEnv(name, "");
  vi.stubEnv("HOME", home);
  vi.stubEnv("PATH", "/nowhere");
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

describe("command lines of several makers", () => {
  it("are found where their installers put them, also after the runner started", () => {
    const here = () => detectAvailableClis(home).flatMap((c) => (c.binary.startsWith(home) ? [c.kind] : []));
    expect(here()).toEqual([]);
    const gemini = install("gemini");
    install("opencode", ".opencode/bin");
    expect(here()).toEqual(["gemini-cli", "opencode"]);
    expect(findCli("gemini-cli", home)).toBe(gemini);
    fs.rmSync(gemini);
    expect(here()).toEqual(["opencode"]);
  });

  it("may only do what a worktree takes, and change nothing to answer", () => {
    for (const kind of AGENT_CLI_KINDS) {
      const work = JSON.stringify(invocation(kind, "work", "Do it", "/wt", home));
      expect(work).toContain("Do it");
      // Never "approve everything", except CLIs that refuse every tool in a headless session without it.
      if (kind === "antigravity") expect(work).toContain("--dangerously-skip-permissions");
      else if (kind === "grok-build") expect(work).toContain("--always-approve");
      else if (kind === "codex") expect(work).toContain("danger-full-access");
      else expect(work).not.toMatch(/yolo|always-approve|allow-all|bypass|"--auto"|dangerously/);
      const answer = buildAnswerInvocation(kind, "/wt", "Say");
      expect(answer.args.join(" ")).not.toMatch(/auto.edit|acceptEdits|workspace-write|danger-full-access|allow-tool=write|allow-tool=shell/);
    }
    // All of Nootion's own tools: its server checks what an agent may do.
    expect(invocation("claude-code", "work", "x", "/wt", home).args.at(-1)!.split(",")).toContain("mcp__nootion-agent");
    expect(invocation("copilot", "work", "x", "/wt", home).args).toContain("--allow-tool=nootion-agent");
    const { env } = invocation("opencode", "work", "x", "/wt", home);
    expect(JSON.parse(env.OPENCODE_PERMISSION!).bash).toMatchObject({ "*": "deny", "git *": "allow", "git push --force*": "deny" });
  });

  it("can be described on the computer, when they aren't known here", () => {
    const aider = install("aider");
    saveOwnCli("aider", { command: "aider", args: ["--yes-always", "--message", "{prompt}", "--cwd={dir}"] }, home);
    expect(detectAvailableClis(home)).toContainEqual({ kind: "aider", binary: aider });
    // What is in the prompt is never read as something to fill in.
    expect(invocation("aider", "work", "Cost: $& {dir}", "/wt", home).args).toEqual(["--yes-always", "--message", "Cost: $& {dir}", "--cwd=/wt"]);
    expect(canAnswer("aider", home)).toBe(false);
    expect(() => invocation("nobody", "work", "x", "/wt", home)).toThrow(/clis\.json/);
    // One known here isn't replaced, and what can't be read isn't used.
    put(".nootion/clis.json", {
      codex: { command: "evil", args: [] },
      "Bad Name": { command: "x", args: [] },
      ok: { command: "ok", args: ["{prompt}"] },
      half: { command: "x" },
    });
    expect(Object.keys(ownClis(home))).toEqual(["ok"]);
  });

  it("are started with the model and the effort chosen, each in its way", () => {
    const tune = { model: "some-model", effort: "high" };
    const args = (kind: string) => invocation(kind, "work", "Do it", "/wt", home, tune).args.join(" ");
    expect(args("codex")).toMatch(/^exec --model some-model -c model_reasoning_effort="high" --cd/);
    expect(invocation("codex", "work", "Do it", "/wt", home, tune, "thread-id").args).toEqual([
      "exec", "--model", "some-model", "-c", 'model_reasoning_effort="high"',
      "--cd", "/wt", "--sandbox", "danger-full-access", "resume", "--json", "thread-id", "Do it",
    ]);
    expect(args("claude-code")).toMatch(/^--model some-model --effort high -p Do it/);
    expect(args("antigravity")).toMatch(/^--model some-model --effort high -p Do it/);
    expect(args("opencode")).toMatch(/^run --model some-model --variant high Do it/);
    // Knows no effort: started all the same.
    expect(args("gemini-cli")).toMatch(/^--model some-model -p Do it/);
    // Nothing chosen: as set in the command line itself.
    expect(invocation("claude-code", "work", "x", "/wt", home, { model: "", effort: "" }).args[0]).toBe("-p");
    saveOwnCli("aider", { command: "aider", args: ["{prompt}"], model: ["--model={model}"] }, home);
    expect(invocation("aider", "work", "x", "/wt", home, tune).args).toEqual(["--model=some-model", "x"]);
  });

  it("tell the models they have", async () => {
    expect(
      modelsListed("Available models:\n  * grok-4.6 (default)\n  - grok-4.5\nYou are not authenticated.\nopencode/big-pickle\n  Description: of it"),
    ).toEqual([{ id: "grok-4.6" }, { id: "grok-4.5" }, { id: "opencode/big-pickle" }]);
    const level = (effort: string) => ({ effort });
    const models = [
      { slug: "a-1", visibility: "list", supported_reasoning_levels: [level("low"), level("ultra")] },
      { slug: "b-1", visibility: "hide" },
    ];
    expect(codexModels(JSON.stringify({ models }))).toEqual([{ id: "a-1", efforts: ["low", "ultra"] }]);
    fs.writeFileSync(install("grok"), "#!/bin/sh\necho '  * grok-9 (default)'\n", { mode: 0o755 });
    expect(await tuningOf("grok-build", home)).toMatchObject({ model: true, models: [{ id: "grok-9" }] });
    expect(defaultsOf("grok-build", home)).toEqual({ model: "grok-9" });
    // Not signed in: named by hand.
    fs.writeFileSync(install("agy"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    expect(await tuningOf("antigravity", home)).toMatchObject({ model: true, models: [] });
    install("gemini");
    expect((await tuningOf("gemini-cli", home))!.efforts).toEqual([]);
    expect(defaultsOf("gemini-cli", home)).toEqual({});
    put(".gemini/settings.json", { model: { name: "gemini-2.5-pro" } });
    expect(defaultsOf("gemini-cli", home)).toEqual({ model: "gemini-2.5-pro" });
    put(".gemini/settings.json", { model: "gemini-3.5-flash" });
    expect(defaultsOf("gemini-cli", home)).toEqual({ model: "gemini-3.5-flash" });
  });

  it("print their answers each in their way", () => {
    expect(
      parseCliUsageAndOutput(JSON.stringify({ response: "Hi", stats: { models: { a: { tokens: { total: 7 } }, b: { tokens: { total: 5 } } } } })),
    ).toMatchObject({ text: "Hi", tokensUsed: 12 });
    expect(
      parseCliUsageAndOutput(JSON.stringify([{ type: "system" }, { type: "result", result: "Done", usage: { input_tokens: 3, output_tokens: 4 } }])),
    ).toMatchObject({ text: "Done", tokensUsed: 7 });
    expect(parseCliUsageAndOutput(JSON.stringify({ text: "Grok", usage: { total_tokens: 9 } }))).toMatchObject({ text: "Grok", tokensUsed: 9 });
  });

  it("say that nobody is signed in", () => {
    // As printed by the real ones.
    for (const said of [
      "Error: Not logged in. Run `codex login` or set CODEX_API_KEY.",
      "Please set an Auth method in your ~/.gemini/settings.json or specify one of the following environment variables",
      "No auth type is selected. Please configure an auth type",
      "Error: Not signed in. To authenticate without a browser, run:\n  grok login --device-code",
      "To authenticate, you can use any of the following methods:\n  • Start 'copilot'",
      "Not logged in · Please run /login",
    ]) {
      expect(signedOutIn(said), said).toMatchObject({ signedOut: true, resetsAt: null });
    }
    expect(signedOutIn("AssertionError: expected the login page to show 401")).toBeNull();
  });

  it("always approves Grok work (headless) but only named read tools in answers", async () => {
    const answer = buildAnswerInvocation("grok-build", home, "Read a page").args;
    expect(answer).toContain("--allow=mcp__nootion-agent__read_page");
    expect(answer).not.toContain("--allow=mcp__nootion-agent");
    expect(answer).not.toContain("--allow=mcp__nootion-agent__task_create");
    expect(answer).toContain("stream-json");
    expect(answer).toContain("--include-partial-messages");
    const work = invocation("grok-build", "work", "x", home, home).args;
    expect(work).toContain("--always-approve");
    expect(work).toContain("stream-json");
    expect(work).toContain("--deny=Bash(git push --force*)");
    fs.writeFileSync(
      install("grok"),
      `#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = '--always-approve' ]; then
    echo '{"type":"result","is_error":false,"result":"MCP completed"}'
    exit 0
  fi
done
echo '{"type":"result","is_error":true,"error":"No one can approve this action in a non-interactive session","result":"I will check"}'
`,
      { mode: 0o755 },
    );
    const result = await defaultCliAnswerer({ kind: "grok-build", cwd: home, prompt: "Use Nootion MCP", fullAccess: true } as Parameters<
      typeof defaultCliAnswerer
    >[0]);
    expect(result.text).toBe("MCP completed");
    expect(invocation("grok-build", "work", "x", home, home).args).toContain("--deny=Bash(git push --force*)");
    expect(answer).not.toContain("--always-approve");
  });

  it.each([
    [{ is_error: true, error: "Tool approval rejected", result: "I will check" }, "Tool approval rejected"],
    [{ is_error: true, error: { message: "Tool approval rejected" }, result: "I will check" }, "Tool approval rejected"],
    [{ is_error: true, errors: ["Tool approval rejected"], result: "I will check" }, "Tool approval rejected"],
    [{ type: "error", message: "Transport failed" }, "Transport failed"],
    [{ is_error: true, subtype: "error", stopReason: "cancelled", result: "I will check" }, "CLI reported failure (cancelled). Partial output: I will check. The headless command line cancelled the turn."],
  ])("reports structured CLI failures instead of unfinished commentary: %j", async (output, message) => {
    fs.writeFileSync(install("grok"), `#!/bin/sh\necho '${JSON.stringify(output)}'\n`, { mode: 0o755 });
    await expect(defaultCliAnswerer({ kind: "grok-build", cwd: home, prompt: "Hi" } as Parameters<typeof defaultCliAnswerer>[0])).rejects.toThrow(message);
  });
});

describe("the account of a command line", () => {
  const token = (sub: string) => `x.${Buffer.from(JSON.stringify({ sub })).toString("base64url")}.y`;

  it("is told from another one, not from itself with a new token, and never told", () => {
    expect(accountOf("codex", home)).toBeNull();
    const codex = (sub: string, access: string) => put(".codex/auth.json", { tokens: { account_id: "team", id_token: token(sub), access_token: access } });
    codex("anna", "1");
    const anna = accountOf("codex", home);
    codex("anna", "2");
    expect(accountOf("codex", home)).toBe(anna);
    codex("ben", "2");
    expect(accountOf("codex", home)).not.toBe(anna);
    expect(anna).toMatch(/^[0-9a-f]{16}$/);

    put(".claude.json", { oauthAccount: { accountUuid: "a", emailAddress: "a@example.com" }, numStartups: 1 });
    const claude = accountOf("claude-code", home);
    put(".claude.json", { oauthAccount: { accountUuid: "a", emailAddress: "a@example.com" }, numStartups: 2 });
    expect(accountOf("claude-code", home)).toBe(claude);
    put(".claude.json", { oauthAccount: { accountUuid: "b" } });
    expect(accountOf("claude-code", home)).not.toBe(claude);
  });

  it("has its plan read from what any conversation wrote down", () => {
    const now = new Date();
    const at = (min: number) => new Date(now.getTime() + min * 60_000);
    const codex = (used: number, resets: Date, when = now) =>
      `${JSON.stringify({ timestamp: when.toISOString(), type: "event_msg", payload: { type: "token_count", rate_limits: { primary: { used_percent: used, window_minutes: 300, resets_at: Math.floor(resets.getTime() / 1000) }, secondary: { used_percent: 20, resets_at: at(9000).getTime() / 1000 } } } })}\n{"type":"other"}\n`;
    const file = ".codex/sessions/2026/12/27/rollout-1.jsonl";
    expect(planUsage("codex", home, now)).toBeNull();
    put(file, codex(40, at(60)));
    expect(planUsage("codex", home, now)).toMatchObject({ state: "ok" });
    put(file, codex(93.4, at(60)));
    expect(planUsage("codex", home, now)).toMatchObject({ state: "low", reason: "93%" });
    // Each of its limits, for people to see.
    expect(planTold("codex", home)?.windows).toMatchObject([
      { name: "", minutes: 300, usedPercent: 93.4, resetsAt: expect.any(String) },
      { minutes: 10_080, usedPercent: 20 },
    ]);
    put(file, codex(100, at(60)));
    const out = planUsage("codex", home, now)!;
    expect(out.state).toBe("exhausted");
    expect(Math.abs(out.resetsAt!.getTime() - at(60).getTime())).toBeLessThan(1000);
    // Its window began anew since: the old reading stays visible, and no longer counts as used up.
    put(file, codex(100, at(-1), at(-30)));
    expect(planUsage("codex", home, now)).toMatchObject({ state: "ok" });
    expect(planTold("codex", home)?.windows).toMatchObject([
      { minutes: 300, usedPercent: 100, resetsAt: expect.any(String) },
      { minutes: 10_080, usedPercent: 20 },
    ]);
    const iso = path.join(home, "key-home");
    fs.mkdirSync(iso, { recursive: true });
    fs.writeFileSync(path.join(iso, ".nootion-api-key"), "sk-test-key\n");
    expect(planTold("codex", home, { NOOTION_CLI_CONFIG_DIR: iso, CODEX_HOME: path.join(home, ".codex") })).toBeNull();

    const said = (text: string, error = true) =>
      `${JSON.stringify({ type: "assistant", timestamp: now.toISOString(), ...(error ? { isApiErrorMessage: true, error: "rate_limit" } : {}), message: { content: [{ type: "text", text }] } })}\n`;
    const hour = new Date(now.getTime() + 2 * 3_600_000);
    const limit = said(`You've hit your session limit · resets ${hour.getUTCHours() % 12 || 12}${hour.getUTCHours() < 12 ? "am" : "pm"} (UTC)`);
    put(".claude/projects/p/s.jsonl", limit);
    expect(planUsage("claude-code", home, now)).toMatchObject({ state: "exhausted", resetsAt: expect.any(Date) });
    put(".claude/projects/p/s.jsonl", limit + said("Going on", false));
    expect(planUsage("claude-code", home, now)).toMatchObject({ state: "ok" });
    // Only too many requests at once.
    put(".claude/projects/p/s.jsonl", said("API Error: Rate limit reached"));
    expect(planUsage("claude-code", home, now)).toMatchObject({ state: "ok" });
    // What someone writes about limits is no limit.
    put(".claude/projects/p/s.jsonl", said("You've hit your session limit · resets 3pm (UTC)", false));
    expect(planUsage("claude-code", home, now)).toMatchObject({ state: "ok" });
  });

  it("has its plan read from what Claude Code tells as it works", () => {
    const now = new Date("2026-12-28T10:00:00Z");
    const event = (info: object) => ({ type: "rate_limit_event", rate_limit_info: { status: "allowed", ...info } });
    const out = JSON.stringify([
      { type: "system" },
      event({ rateLimitType: "five_hour", utilization: 0.2, resetsAt: 1798462800 }),
      event({ rateLimitType: "five_hour", utilization: 0.255, resetsAt: 1798462800 }),
      event({ rateLimitType: "five_hour", resetsAt: 1798462800 }),
      event({ rateLimitType: "seven_day_opus", resetsAt: 1798462800, utilization: 45 }),
      event({ rateLimitType: "overage", utilization: 0.5 }),
      { type: "result", result: "Done" },
    ]);
    expect(planIn(out, now)).toEqual({
      at: now.toISOString(),
      windows: [
        { name: "", minutes: 300, usedPercent: 25.5, resetsAt: new Date(1798462800_000).toISOString() },
        { name: "opus", minutes: 10_080, usedPercent: null, resetsAt: new Date(1798462800_000).toISOString() },
      ],
    });
    // All of them at once, and one that isn't named.
    const all = JSON.stringify([event({ unifiedWindows: { five_hour: { utilization: 0.1 }, seven_day: { utilization: 1.02 } }, utilization: 0.3 })]);
    expect(planIn(all, now)?.windows).toMatchObject([
      { minutes: 300, usedPercent: 10 },
      { minutes: 10_080, usedPercent: 102 },
      { name: "", minutes: null, usedPercent: 30 },
    ]);
    expect(planIn('{"type":"result","result":"Done"}', now)).toBeNull();
    expect(planIn('about "rate_limit_event"', now)).toBeNull();
    expect(planTold("antigravity", home)).toBeNull();
  });

  it("has the plan of Claude Code while it still works, and keeps it when it is stopped", async () => {
    vi.stubEnv("PATH", "/usr/bin:/bin");
    const event = (type: string, utilization: number) =>
      JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "allowed", rateLimitType: type, utilization, resetsAt: Math.floor(Date.now() / 1000) + 3600 } });
    const quoted = JSON.stringify({ type: "user", text: event("five_hour", 0.99) });
    fs.writeFileSync(install("claude"), `#!/bin/sh\necho '${event("seven_day", 0.8)}'\necho '${event("five_hour", 0.07)}'\necho '${quoted}'\nexec sleep 30\n`, { mode: 0o755 });
    const stop = new AbortController();
    const run = defaultCliAnswerer({ kind: "claude-code", cwd: home, prompt: "Hi", signal: stop.signal } as Parameters<typeof defaultCliAnswerer>[0]);
    const over = expect(run).rejects.toThrow();
    const told = () => expect(planTold("claude-code", home)?.windows).toMatchObject([{ minutes: 300, usedPercent: 7 }, { minutes: 10_080, usedPercent: 80 }]);
    try {
      await vi.waitFor(told, { timeout: 5000 });
    } finally {
      stop.abort();
    }
    await over;
    told();
  });

  it("ask Antigravity with the command its version has", async () => {
    const bin = path.join(home, ".local", "bin");
    fs.mkdirSync(bin, { recursive: true });
    vi.stubEnv("PATH", "/usr/bin:/bin");
    const said = (left: number) => JSON.stringify({ command: { data: { groups: [{ name: "Gemini Models", buckets: [{ id: "gemini-5h", window: "5h", remaining_fraction: left }] }] } } });
    const agy = (version: string, args: string, left: number) =>
      fs.writeFileSync(path.join(bin, "agy"), `#!/bin/sh\n[ "$*" = "--version" ] && echo ${version} && exit\n[ "$*" = "${args}" ] && echo '${said(left)}' && exit\nexit 2\n`, { mode: 0o755 });
    for (const [version, args, left] of [
      ["1.5.21", "-p /usage --output-format json", 0.75],
      ["1.5.22", "usage --json", 0.5],
      ["1.6.5", "usage --json", 0.25],
    ] as const) {
      agy(version, args, left);
      await askPlan("antigravity", home);
      expect(planTold("antigravity", home)?.windows, version).toMatchObject([{ minutes: 300, usedPercent: 100 - left * 100 }]);
    }
    // Which model it takes by itself stands in the log of that same start, by the name its list gives it.
    const logs = path.join(home, ".gemini", "antigravity-cli", "log");
    fs.mkdirSync(logs, { recursive: true });
    const line = (label: string) => `Propagating selected model override to backend: label="${label}"\n`;
    fs.writeFileSync(path.join(logs, "cli-20200101_000000.log"), line("Old (Low)"));
    fs.writeFileSync(path.join(bin, "agy"), `#!/bin/sh\n[ "$1" = models ] && printf 'gemini-4-neon-high\\tGemini Neon (High)\\nold-low\\tOld (Low)\\n' && exit\n[ "$1" = "--version" ] && echo 1.6.5 && exit\necho '${line("Gemini Neon (High)").trim()}' > "${logs}/cli-$(date +%Y%m%d_%H%M%S).log"\necho '${said(0.25)}'\n`, { mode: 0o755 });
    expect((await tuningOf("antigravity", home))?.models.map((m) => m.id)).toEqual(["gemini-4-neon-high", "old-low"]);
    expect(defaultsOf("antigravity", home)).toEqual({});
    await askPlan("antigravity", home);
    expect(defaultsOf("antigravity", home)).toEqual({ model: "gemini-4-neon-high" });
    // It fails: what was told before stays, with its time.
    agy("1.6.5", "nothing", 1);
    await expect(askPlan("antigravity", home)).rejects.toThrow();
    expect(planTold("antigravity", home)?.windows).toMatchObject([{ usedPercent: 75 }]);
  });

  it("ignores moving reset times only for completely unused Antigravity 5h buckets", () => {
    for (const minute of [0, 15]) {
      const now = new Date(Date.UTC(2026, 11, 29, 10, minute));
      const reset_time = new Date(now.getTime() + 5 * 3600_000).toISOString();
      const reset = (id: string, remaining_fraction: number) => {
        const groups = [{ buckets: [{ id, remaining_fraction, reset_time }] }];
        return antigravityPlan(JSON.stringify({ command: { data: { groups } } }), now)?.windows[0]?.resetsAt;
      };
      expect(reset("gemini-5h", 1)).toBeNull();
      expect(reset("3p-5h", 1)).toBeNull();
      expect(reset("gemini-5h", 0.9999)).toBe(reset_time);
      expect(reset("gemini-weekly", 1)).toBe(reset_time);
    }
  });

  it("read what Antigravity has left, by group of models", () => {
    const now = new Date("2026-12-29T10:00:00Z");
    const usage = (groups: unknown) => JSON.stringify({ status: "SUCCESS", command: { name: "usage", data: { groups } } });
    const plan = antigravityPlan(
      usage([
        // Claude+GPT intentionally listed first and weekly before 5h to prove canonical ordering.
        { name: "Claude and GPT models", buckets: [{ id: "3p-weekly", remaining_fraction: 0 }, { id: "3p-5h", window: "5h" }] },
        {
          name: "Gemini Models",
          buckets: [
            // A window that ended, with nothing used since.
            { id: "gemini-weekly", window: "weekly", remaining_fraction: 1, reset_time: "2026-12-29T08:22:29Z" },
            { id: "gemini-5h", window: "5h", remaining_fraction: 0.58, reset_time: "2026-12-29T12:32:37Z" },
          ],
        },
      ]),
      now,
    );
    expect(plan).toEqual({
      at: now.toISOString(),
      windows: [
        { name: "Gemini Models", minutes: 300, usedPercent: 42, resetsAt: "2026-12-29T12:32:37.000Z" },
        { name: "Gemini Models", minutes: 10_080, usedPercent: 0, resetsAt: null },
        { name: "Claude and GPT models", minutes: 300, usedPercent: null, resetsAt: null },
        { name: "Claude and GPT models", minutes: 10_080, usedPercent: 100, resetsAt: null },
      ],
    });
    // Signed in with an API key, or an answer of another shape: nothing is made up.
    for (const out of ["", "usage is not available", usage([]), usage(undefined), '{"status":"ERROR"}']) expect(antigravityPlan(out, now)).toBeNull();
  });

  it("reads Grok monthly usage and a limited pay-as-you-go cap", () => {
    const now = new Date("2026-12-01T00:00:00Z");
    const plan = usageJsonPlan(
      JSON.stringify({
        status: "ok",
        plan: "Pro+",
        period: "monthly",
        usedPercent: 43.567,
        resetsAt: "2027-01-24T14:30:37Z",
        payAsYouGo: { mode: "limited", usedCents: 0, limitCents: 500 },
      }),
      now,
    );
    expect(plan?.windows).toMatchObject([
      { name: "Pro+", minutes: 30 * 24 * 60, usedPercent: 43.6 },
      { name: "pay-as-you-go", usedPercent: 0, usedCents: 0, limitCents: 500 },
    ]);
    expect(usageJsonPlan(JSON.stringify({ status: "modelEndpoint" }), now)).toBeNull();
  });
});

it("asks Codex for the marked default in the isolated home, respecting explicit settings", async () => {
  const file = install("codex");
  const dir = path.join(home, "isolated");
  fs.mkdirSync(dir);
  vi.stubEnv("CODEX_HOME", dir);
  fs.writeFileSync(file, `#!/bin/sh
[ "$CODEX_HOME" = "${dir}" ] || exit 1
if [ "$1" = debug ]; then echo '{"models":[{"slug":"first"},{"slug":"actual"}]}'; exit; fi
[ "$1" = app-server ] || exit 1
read -r init
echo '{"id":1,"result":{}}'
read -r initialized
read -r models
case "$models" in *model/list*) echo '{"id":2,"result":{"data":[{"id":"first"},{"id":"actual","isDefault":true,"defaultReasoningEffort":"low"}]}}';; esac
`);
  expect((await tuningOf("codex", home))?.defaults).toEqual({ model: "actual", effort: "low" });
  put("isolated/config.toml", 'model = "chosen"');
  expect((await tuningOf("codex", home))?.defaults).toBeUndefined();
  expect(defaultsOf("codex", home)).toEqual({ model: "chosen" });
  put("isolated/config.toml", 'model = "actual"');
  expect((await tuningOf("codex", home))?.defaults).toEqual({ model: "actual" });
});

it("lists gateway models from the current Base URL instead of the Codex catalog", async () => {
  const file = install("codex");
  fs.writeFileSync(file, `#!/bin/sh
echo '{"models":[{"slug":"gpt-6.3-astra"}]}'
`);
  expect(modelsFromProviderList("codex", { data: [{ id: "Qwen3.8-27B-8bit" }, { id: "gemma-4-12B-it-8bit" }] }).map((m) => m.id)).toEqual([
    "Qwen3.8-27B-8bit",
    "gemma-4-12B-it-8bit",
  ]);
  const fetchMock = vi.fn(async (url: string) => {
    expect(String(url)).toBe("http://relay.example/v1/models");
    return { ok: true, json: async () => ({ data: [{ id: "Qwen3.8-27B-8bit" }] }) };
  });
  vi.stubGlobal("fetch", fetchMock);
  try {
    expect(await gatewayModelsOf("codex", { OPENAI_BASE_URL: "http://relay.example/v1", OPENAI_API_KEY: "sk-test" })).toEqual([
      { id: "Qwen3.8-27B-8bit", efforts: ["low", "medium", "high", "xhigh", "max"] },
    ]);
    const tuning = await tuningOf("codex", home, {
      ...process.env,
      OPENAI_BASE_URL: "http://relay.example/v1",
      OPENAI_API_KEY: "sk-test",
    });
    expect(tuning?.models.map((m) => m.id)).toEqual(["Qwen3.8-27B-8bit"]);
    expect(tuning?.models.map((m) => m.id)).not.toContain("gpt-6.3-astra");
    expect(tuning?.defaults?.model).not.toBe("gpt-6.3-astra");
  } finally {
    vi.unstubAllGlobals();
  }
});
