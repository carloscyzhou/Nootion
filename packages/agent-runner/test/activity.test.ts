import { describe, expect, it } from "vitest";
import { redactSecrets, type AgentToolUse } from "@nootion/shared";
import { asOneAnswer, lineReader, toolsIn as startedIn, watchStream } from "../src/activity.js";
import { invocation, parseCliUsageAndOutput } from "../src/index.js";

const claude = (name: string, input: object) => ({ type: "assistant", message: { content: [{ type: "text", text: "x" }, { type: "tool_use", name, input }] } });
const agy = (state: string, tool_name: string, parameters: object) => ({ event: "step_update", step_update: { step_type: "tool", state, tool_name, tool_info: { name: tool_name, parameters } } });

const toolsIn = (event: object, cwd: string) => startedIn(event as Record<string, unknown>, cwd).map(({ name, what }) => ({ name, what }));

describe("what a command line does", () => {
  it("is read from its events, without what may be secret", () => {
    expect(toolsIn(claude("Edit", { file_path: "/w/src/a.ts", old_string: "secret" }), "/w")).toEqual([{ name: "Edit", what: "src/a.ts" }]);
    expect(toolsIn(claude("Read", { file_path: "/home/me/.env" }), "/w")).toEqual([{ name: "Read", what: ".env" }]);
    expect(toolsIn(claude("Bash", { command: "curl -H 'token: abc'", description: "Ask the API" }), "/w")).toEqual([{ name: "Bash", what: "Ask the API" }]);
    expect(toolsIn(claude("Bash", { command: "TOKEN=abc curl x" }), "/w")).toEqual([{ name: "Bash", what: "" }]);
    expect(toolsIn(claude("mcp__nootion-agent__task_list", {}), "/w")).toEqual([{ name: "nootion-agent task_list", what: "" }]);
    expect(toolsIn(agy("ACTIVE", "run_command", { CommandLine: "pnpm test --token abc" }), "/w")).toEqual([{ name: "run_command", what: "pnpm" }]);
    // Once per use, not again when it is over.
    expect(toolsIn(agy("DONE", "run_command", { CommandLine: "ls" }), "/w")).toEqual([]);
  });

  it("is read line by line, wherever what is printed is cut", () => {
    const lines: string[] = [];
    const read = lineReader((l) => lines.push(l));
    const bytes = Buffer.from("进度\nb\nrest");
    for (const byte of bytes) read(Buffer.from([byte]));
    expect(lines).toEqual(["进度", "b"]);
    const seen: unknown[] = [];
    watchStream("/w", (tool) => seen.push(tool))(Buffer.from(`Warning: x\n${JSON.stringify(claude("Glob", {}))}\n{broken\n`));
    expect(seen).toMatchObject([{ name: "Glob", what: "", input: "" }]);
  });

  it("is told again once it is over: what came out, whether it went well, and how long it took", () => {
    const seen: AgentToolUse[] = [];
    let now = 1000;
    const see = watchStream("/w", (tool) => tool && seen.push(tool), () => (now += 500));
    const tell = (event: object) => see(Buffer.from(`${JSON.stringify(event)}\n`));
    const use = (id: string, name: string, input: object) => tell({ type: "assistant", message: { content: [{ type: "tool_use", id, name, input }] } });
    const answer = (id: string, content: unknown, is_error?: boolean) => tell({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content, is_error }] } });
    use("1", "Bash", { command: "curl -H 'Authorization: Bearer abcdef123' https://x.test" });
    answer("1", [{ type: "text", text: "API_KEY=hunter22 ok" }, { type: "image" }]);
    expect(seen[0]).toEqual({ id: "1", at: "1970-01-01T00:00:01.500Z", name: "Bash", what: "curl", input: "curl -H 'Authorization: Bearer [REDACTED]' https://x.test" });
    expect(seen[1]).toEqual({ ...seen[0], ok: true, ms: 500, output: "API_KEY=[REDACTED] ok\n[image]" });
    // A file of secrets isn't told at all, and of a long answer how it begins and ends.
    use("2", "Read", { file_path: "/w/.env" });
    answer("2", "anything");
    expect(seen[3]).toMatchObject({ input: "file_path: /w/.env", output: "[REDACTED]" });
    use("3", "Bash", { command: "x" });
    answer("3", `first${" word".repeat(2000)} last`, true);
    expect(seen[5]).toMatchObject({ ok: false, output: expect.stringMatching(/^first[^]*\n…\n[^]*last$/) });
    expect(seen[5]!.output!.length).toBeLessThanOrEqual(2000);
    // Antigravity says how long, and tells a failed command in words.
    const step = (state: string, more: object = {}) => ({ event: "step_update", step_update: { conversation_id: "c", step_index: 4, state, step_type: "tool", tool_name: "run_command", ...more } });
    tell(step("ACTIVE", { tool_info: { parameters: { CommandLine: "false" } } }));
    tell(step("DONE", { duration_seconds: 0.0536, tool_info: { output: "Command exited with code 1.\n\nNo output from the command." } }));
    expect(seen[7]).toMatchObject({ id: "c:4", input: "false", ok: false, ms: 54 });
    // One that was never begun with is nobody's.
    answer("9", "x");
    expect(seen).toHaveLength(8);
  });

  it("holds nothing that lets someone in", () => {
    const secrets = [
      "Authorization: Bearer S3CRETvalue",
      '{"access_token":"S3CRETvalue","x":1}',
      '{\\"password\\": \\"S3CRET value\\"}',
      "export DB_PASSWORD='S3CRET value'",
      "mysql --password S3CRETvalue -h x",
      "curl -u me:S3CRETvalue https://x.test",
      "postgres://me:S3CRETvalue@db/x",
      "https://claude.ai/oauth/authorize?code=S3CRETvalue",
      "https://x.test/invite/S3CRETvalue",
      "https://x.test/cb?a=1&code=S3CRETvalue",
      "ghp_S3CRETvalue0123",
      "nta_S3CRETvalue",
      "eyJhbGciOiJI.S3CRETvalue.x",
      "-----BEGIN OPENSSH PRIVATE KEY-----\nS3CRETvalue\n-----END OPENSSH PRIVATE KEY-----",
      "Set-Cookie: S3CRETvalue",
      "Your verification code: S3C-RET",
    ];
    for (const s of secrets) expect(redactSecrets(s), s).not.toMatch(/S3C|value/);
    for (const s of ["pnpm --filter @nootion/web test", "src/agents/Timeline.tsx:12 const a = 1;", "https://github.com/a/b/pull/3", "Tests  42 passed (42)"]) expect(redactSecrets(s)).toBe(s);
    const began = performance.now();
    redactSecrets("a-token_".repeat(30_000));
    expect(performance.now() - began).toBeLessThan(1500);
  });

  it("ends in the same answer as before", () => {
    const lines = (...events: object[]) => events.map((e) => JSON.stringify(e)).join("\n");
    expect(parseCliUsageAndOutput(asOneAnswer(lines(claude("Read", {}), { type: "result", result: "ok", usage: { input_tokens: 1, output_tokens: 2 }, total_cost_usd: 0.05 })))).toMatchObject({
      text: "ok",
      tokensUsed: 3,
      costCentsUsed: 5,
    });
    const answered = asOneAnswer(lines(agy("ACTIVE", "x", {}), { event: "result", result: { status: "SUCCESS", response: "fertig", usage: { total_tokens: 7 }, conversation_id: "c-12345678" } }));
    expect(parseCliUsageAndOutput(answered)).toMatchObject({ text: "fertig", tokensUsed: 7 });
    expect(JSON.parse(asOneAnswer(lines({ event: "result", result: { status: "ERROR", error: "Quota" } })))).toMatchObject([{ is_error: true, result: "Quota" }]);
    expect(asOneAnswer("plain words")).toBe("plain words");
  });

  it("is asked for of those that tell it", () => {
    for (const kind of ["claude-code", "antigravity"] as const) expect(invocation(kind, "work", "x", "/w").args).toContain("stream-json");
    expect(invocation("codex", "work", "x", "/w").args).not.toContain("stream-json");
  });
});
