import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  connectComputer,
  connectFound,
  defaultCliAnswerer,
  Fleet,
  isolatedCliSpawnEnv,
  prepareMcp,
  runningInBackground,
  savedComputers,
  saveOwnCli,
  savedConnections,
  stopService,
  withServer,
  withCodexServer,
} from "@nootion/agent-runner";
import type { AgentInfo, AgentTaskInfo, NewAgentPairing } from "@nootion/shared";
import { Client, makeApp, setupAdmin } from "./helpers.js";

let app: FastifyInstance;
let admin: Client;
let space: string;
let base: string;
let home: string;

beforeEach(async () => {
  app = await makeApp();
  admin = await setupAdmin(app);
  space = await admin.personalWorkspace();
  base = await app.listen({ port: 0, host: "127.0.0.1" });
  app.config.appUrl = base;
  home = fs.mkdtempSync(path.join(os.tmpdir(), "nootion-home-"));
  vi.stubEnv("CODEX_HOME", path.join(home, ".codex"));
  for (const key of ["NOOTION_ACCOUNT_ID", "NOOTION_AGENT_TOKEN", "NOOTION_CLI_CONFIG_DIR", "NOOTION_CREDENTIAL_URL", "NOOTION_DATA_DIR", "NOOTION_MCP_URL", "NOOTION_SKILLS_DIR", "NOOTION_WORKTREE"]) {
    vi.stubEnv(key, undefined);
  }
});
afterEach(async () => {
  vi.unstubAllEnvs();
  app.server.closeAllConnections();
  await app.close();
  fs.rmSync(home, { recursive: true, force: true });
});

const pairing = async () => (await admin.post(`/api/spaces/${space}/agents/pairings`, {})).json().pairing as NewAgentPairing;
const codeOf = (p: NewAgentPairing) => /connect\/([A-Z2-9]+)/.exec(p.command)![1]!;
const roster = async () => (await admin.get(`/api/spaces/${space}/agents`)).json().agents as AgentInfo[];
const mcp = async (token: string) => {
  const client = new McpClient({ name: "test", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  return {
    client,
    call: async (name: string, args = {}) => {
      const res = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
      return { error: res.isError ?? false, text: res.content[0]!.text };
    },
  };
};

describe("connecting agents without a key", () => {
  it("reuses an authorized Claude Code account after restart, goes online, and runs an assigned task", async () => {
    const bin = path.join(home, "bin");
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, "claude"), `#!/bin/sh
for flag do
  if [ "$flag" = "-p" ]; then
    echo '{"type":"result","result":"Claude verification complete","is_error":false}'
    exit 0
  fi
done
`, { mode: 0o755 });
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
    vi.stubEnv("CLAUDE_CONFIG_DIR", undefined);
    fs.writeFileSync(path.join(home, ".claude.json"), JSON.stringify({
      oauthAccount: { accountUuid: "test-account", organizationUuid: "test-org", emailAddress: "example@example.com" },
    }));
    const repo = path.join(home, "repo");
    fs.mkdirSync(repo);
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-qm", "Init"], { cwd: repo });
    const p = await pairing();
    await admin.put(`/api/spaces/${space}/agents/pairings/${p.id}`, { spaceIds: [space], kinds: ["claude-code"] });
    const connections = await connectComputer({
      baseUrl: base, code: codeOf(p), home, clis: ["claude-code"], run: () => {}, log: () => {},
    });
    const fleet = () => new Fleet({
      home, background: false, useLock: false, log: () => {},
      configOf: () => ({
        repoDir: repo, isolateWorktree: false, disableQuotaProbe: true, heartbeatIntervalMs: 250, fallbackPollIntervalMs: 250,
      }),
    });
    const first = fleet();
    let agent: AgentInfo | undefined;
    try {
      await first.start();
      await expect.poll(async () => {
        [agent] = await roster();
        return agent;
      }).toMatchObject({ kind: "claude-code", status: "online", sharedAccount: { label: "claude-code · ex***e@example.com" } });
    } finally {
      await first.stop();
    }
    const restarted = fleet();
    try {
      await restarted.start();
      await expect.poll(async () => (await roster())[0]).toMatchObject({
        id: agent!.id, status: "online", sharedAccount: { fingerprint: agent!.sharedAccount!.fingerprint },
      });
      expect(savedConnections(home)).toEqual(connections);
      const tasks = `/api/spaces/${space}/agents/tasks`;
      const task = (await admin.post(tasks, {
        title: "Verify Claude Code", acceptanceCriteria: "Return a verification receipt", assigneeAgentIds: [agent!.id], skipReview: true,
      })).json().task as AgentTaskInfo;
      await expect.poll(async () => (await admin.get(`${tasks}/${task.id}`)).json().task as AgentTaskInfo, { timeout: 8000 })
        .toMatchObject({ status: "done", resultSummary: "Claude verification complete" });
    } finally {
      await restarted.stop();
    }
  }, 15_000);

  it("gives each CLI of a computer its own identity, once, and keeps it when connected again", async () => {
    const p = await pairing();
    expect(p.status).toBe("waiting");
    const runs: string[][] = [];
    const connect = (code: string) =>
      connectComputer({
        baseUrl: base,
        code,
        home,
        machine: "Carlos-MBP.local",
        clis: ["claude-code", "codex", "antigravity"],
        run: (_b, args) => void runs.push(args),
        log: () => {},
      });
    const first = await connect(codeOf(p));
    expect(first.map((c) => c.name)).toEqual(["claude-carlos-mbp", "codex-carlos-mbp", "agy-carlos-mbp"]);

    // Each CLI is set up with its own token, in files only their owner reads.
    expect(runs.at(-1)!.join(" ")).toContain(first[0]!.token);
    const codex = path.join(home, ".codex", "config.toml");
    expect(fs.readFileSync(codex, "utf8")).toContain(first[1]!.token);
    expect(fs.statSync(codex).mode & 0o077).toBe(0);
    expect(fs.readFileSync(path.join(home, ".gemini", "config", "mcp_config.json"), "utf8")).toContain(first[2]!.token);
    expect((await (await mcp(first[1]!.token)).call("agent_whoami")).text).toContain("codex-carlos-mbp");

    // The page learns who came, never their tokens.
    const seen = (await admin.get(`/api/spaces/${space}/agents/pairings/${p.id}`)).body;
    expect(JSON.parse(seen).pairing).toMatchObject({ status: "connected", agents: [{ kind: "claude-code" }, { kind: "codex" }, { kind: "antigravity" }] });
    expect(seen).not.toContain("nta_");

    // The code works once.
    await expect(connect(codeOf(p))).rejects.toThrow();

    // Connected again: same agents and duties, new tokens, the old ones refused.
    const claude = (await roster()).find((a) => a.kind === "claude-code")!;
    await admin.patch(`/api/spaces/${space}/agents/${claude.id}`, { duty: "Reviews" });
    const again = await connect(codeOf(await pairing()));
    expect(await roster()).toHaveLength(3);
    expect((await roster()).find((a) => a.id === claude.id)!.duty).toBe("Reviews");
    expect(savedConnections(home)).toEqual(again);
    expect(app.agentCollab && again[0]!.token).not.toBe(first[0]!.token);
    await expect(mcp(first[0]!.token)).rejects.toThrow();

    // Another computer of the same name gets agents of its own.
    const other = await connectComputer({
      baseUrl: base,
      code: codeOf(await pairing()),
      home: path.join(home, "other"),
      machine: "carlos-mbp",
      clis: ["codex"],
      log: () => {},
    });
    expect(other[0]!.name).toBe("codex-carlos-mbp-2");
  });

  it("calls them what the person says, and connects only the command lines chosen", async () => {
    const connect = (code: string, more = {}) =>
      connectComputer({ baseUrl: base, code, home, machine: "htch-runtime", clis: ["claude-code", "codex"], run: () => {}, log: () => {}, ...more });
    const p = await pairing();
    const choose = (body: object) => admin.put(`/api/spaces/${space}/agents/pairings/${p.id}`, { spaceIds: [space], ...body });
    await choose({ kinds: ["antigravity"] });
    await expect(connect(codeOf(p))).rejects.toThrow(/antigravity/);
    // The command still works once something else is chosen.
    await choose({ kinds: ["codex"], machine: "Muse" });
    expect((await connect(codeOf(p))).map((c) => c.name)).toEqual(["Muse"]);
    // Said in the command, for an agent that is there already.
    const again = await connect(codeOf(await pairing()), { name: "Studio" });
    expect(again.map((c) => c.name)).toEqual(["Studio-claude", "Studio-codex"]);
    expect((await roster()).map((a) => a.name).sort()).toEqual(["Studio-claude", "Studio-codex"]);
    // Nothing said: they keep the names they have.
    await connect(codeOf(await pairing()));
    expect((await roster()).map((a) => a.name).sort()).toEqual(["Studio-claude", "Studio-codex"]);
  });

  it("refuses wrong and expired codes, other people's pairings and agents asking for one", async () => {
    const pair = (code: string) => app.inject({ method: "POST", url: "/api/agents/pair", payload: { code, machine: "x", agents: [{ kind: "codex" }] } });
    const missing = await pair("AAAAAAAAAAAAAAAAAAAA");
    expect(missing.statusCode).toBe(410);
    expect(missing.json().error).toBe("pairing_not_found");
    const old = app.agentPairing.create(space, (await admin.get("/api/auth/me")).json().user.id, Date.now() - 16 * 60_000);
    const expired = await pair(codeOf(old));
    expect(expired.statusCode).toBe(410);
    expect(expired.json().error).toBe("pairing_expired");
    expect((await app.inject({ method: "GET", url: `/api/agents/connect/${encodeURIComponent('A"; rm -rf /')}` })).statusCode).toBe(404);
    expect((await app.inject({ method: "POST", url: `/api/spaces/${space}/agents/pairings`, payload: {} })).statusCode).toBe(401);
    const p = await pairing();
    const token = (await pair(codeOf(p))).json().agents[0].token as string;
    const used = await pair(codeOf(p));
    expect(used.statusCode).toBe(410);
    expect(used.json().error).toBe("pairing_used");
    const asAgent = await app.inject({
      method: "POST",
      url: `/api/spaces/${space}/agents/pairings`,
      headers: { authorization: `Bearer ${token}` },
      payload: {},
    });
    expect(asAgent.statusCode).toBe(403);
  });

  it("allows multiUse account pairings to connect multiple accounts within TTL", async () => {
    const p = (await admin.post(`/api/spaces/${space}/agents/pairings`, { multiUse: true })).json().pairing as NewAgentPairing;
    const code = codeOf(p);
    const first = await app.inject({
      method: "POST",
      url: "/api/agents/pair",
      payload: { code, machine: "mac-mini", name: "claude-work", agents: [{ kind: "claude-code" }] },
    });
    expect(first.statusCode).toBe(200);
    // Still waiting for more accounts within the 15-minute window.
    const mid = (await admin.get(`/api/spaces/${space}/agents/pairings/${p.id}`)).json().pairing;
    expect(mid.status).toBe("waiting");
    const second = await app.inject({
      method: "POST",
      url: "/api/agents/pair",
      payload: { code, machine: "mac-mini", name: "agy-work", agents: [{ kind: "antigravity" }] },
    });
    expect(second.statusCode).toBe(200);
    expect(second.json().agents[0].agent.name).toBe("agy-work");
  });

  it("enforces 1 CLI account = 1 agent by accountFingerprint and connects sub-accounts in one pass", async () => {
    const p1 = await pairing();
    const first = await app.inject({
      method: "POST",
      url: "/api/agents/pair",
      payload: {
        code: codeOf(p1),
        machine: "mac-mini",
        agents: [{ kind: "antigravity", accountFingerprint: "fp-main-agy" }],
      },
    });
    expect(first.statusCode).toBe(200);
    const mainAgentId = first.json().agents[0].agent.id as string;

    // Reconnecting the exact same accountFingerprint WITHOUT previousTokens reuses the same agent instead of creating a duplicate.
    const p2 = await pairing();
    const subDir = path.join(home, ".nootion", "accounts", "antigravity-work");
    const dupSubDir = path.join(home, ".nootion", "accounts", "antigravity-dup");
    const connected = await connectComputer({
      baseUrl: base,
      code: codeOf(p2),
      home,
      machine: "mac-mini",
      clis: ["antigravity"],
      resolveFingerprint: () => "fp-main-agy",
      subAccounts: [
        { accountId: "antigravity-dup", kind: "antigravity", label: "dup", dataDir: dupSubDir, serviceId: "acct-antigravity-dup", fingerprint: "fp-main-agy" },
        { accountId: "antigravity-work", kind: "antigravity", label: "work", dataDir: subDir, serviceId: "acct-antigravity-work", fingerprint: "fp-work-agy" },
      ],
      run: () => {},
      log: () => {},
    });
    expect(connected).toHaveLength(1);
    expect(connected[0]!.name).toBe("agy-mac-mini");
    // The distinct sub-account was connected into its own dataDir/agents.json; the duplicate-fingerprint sub-account was skipped.
    const subSaved = savedConnections(home, subDir);
    expect(subSaved).toHaveLength(1);
    expect(subSaved[0]!.name).toBe("work");
    expect(savedConnections(home, dupSubDir)).toHaveLength(0);
    // Total agents in the space: exactly 2 (main + distinct work sub-account), with main keeping its original ID.
    const all = await roster();
    expect(all).toHaveLength(2);
    expect(all.some((a) => a.id === mainAgentId)).toBe(true);
    // profiles.json must never contain acct-* sub-accounts.
    const profilesRaw = fs.readFileSync(path.join(home, ".nootion", "profiles.json"), "utf8");
    expect(profilesRaw).not.toContain("acct-antigravity-work");
  });

  it("gives each account kept apart Nootion's tools with its own token, also when connected before, and says why when it can't", async () => {
    const dirs = ["a", "b"].map((id) => path.join(home, ".nootion", "accounts", id));
    await connectComputer({
      baseUrl: base,
      code: codeOf(await pairing()),
      home,
      clis: ["antigravity"],
      subAccounts: dirs.map((dataDir, i) => ({ accountId: `acc-${i}`, kind: "antigravity", label: `acc-${i}`, dataDir, serviceId: `acct-${i}`, fingerprint: `fp-${i}` })),
      log: () => {},
    });
    const own = path.join(home, ".gemini", "config", "mcp_config.json");
    const before = fs.readFileSync(own, "utf8");
    const [main] = savedConnections(home);
    const accounts = dirs.map((dataDir) => ({ c: savedConnections(home, dataDir)[0]!, cli: path.join(dataDir, "cli-home") }));
    expect(new Set([main!, ...accounts.map((a) => a.c)].map((c) => c.token)).size).toBe(3);

    // As they were left by earlier versions: signed in and connected, without the server; what else is there stays.
    const fileOf = (cli: string) => path.join(isolatedCliSpawnEnv("antigravity", home, { NOOTION_CLI_CONFIG_DIR: cli }).HOME!, ".gemini", "config", "mcp_config.json");
    fs.mkdirSync(path.dirname(fileOf(accounts[0]!.cli)), { recursive: true });
    fs.writeFileSync(fileOf(accounts[0]!.cli), '{"mcpServers":{"mine":{"command":"x"}}}');
    for (const { c, cli } of accounts) {
      expect(await prepareMcp(c, home, cli)).toBeUndefined();
      const text = fs.readFileSync(fileOf(cli), "utf8");
      const server = JSON.parse(text).mcpServers["nootion-agent"] as { serverUrl: string; headers: { Authorization: string } };
      expect(server).toEqual({ serverUrl: `${base}/mcp`, headers: { Authorization: `Bearer ${c.token}` } });
      for (const other of [main!, ...accounts.map((a) => a.c)]) if (other !== c) expect(text).not.toContain(other.token);
      expect(fs.statSync(fileOf(cli)).mode & 0o777).toBe(0o600);
      // With what is written there: the tools are found, and used as this agent.
      const { client, call } = await mcp(server.headers.Authorization.slice("Bearer ".length));
      expect((await client.listTools()).tools.map((t) => t.name)).toEqual(expect.arrayContaining(["message_send", "agent_list", "message_thread"]));
      expect((await call("agent_list")).text).toContain(c.name);
      expect(await call("message_send", { body: `Hello from ${c.name}`, space_id: space })).toMatchObject({ error: false });
      expect((await call("message_thread", { space_id: space })).text).toContain(`Hello from ${c.name}`);
    }
    expect(JSON.parse(fs.readFileSync(fileOf(accounts[0]!.cli), "utf8")).mcpServers.mine).toEqual({ command: "x" });

    // The person's own settings are read, never written.
    expect(await prepareMcp(main!, home)).toBeUndefined();
    fs.writeFileSync(own, "{}");
    expect(await prepareMcp(main!, home)).toContain(own);
    expect(fs.readFileSync(own, "utf8")).toBe("{}");
    fs.writeFileSync(own, before);

    // Why it can't, without a word of a token.
    const [{ c, cli }] = accounts as [(typeof accounts)[0]];
    const reasons = [await prepareMcp({ ...c, baseUrl: "http://127.0.0.1:1" }, home, path.join(home, "elsewhere"))];
    fs.writeFileSync(fileOf(cli), `{"broken ${c.token}`);
    reasons.push(await prepareMcp(c, home, cli));
    expect(fs.readFileSync(fileOf(cli), "utf8")).toContain("broken");
    fs.rmSync(fileOf(cli));
    await admin.delete(`/api/spaces/${space}/agents/${(await roster()).find((a) => a.name === c.name)!.id}/token`);
    reasons.push(await prepareMcp(c, home, cli));
    expect(reasons).toEqual([expect.stringMatching(/reached|连不上/), expect.stringMatching(/JSON/), expect.stringMatching(/refuses|不认/)]);
    expect(reasons.join()).not.toContain("nta_");
  });

  it("tells a command line why it has none of Nootion's tools, whether its session is new or goes on", async () => {
    const bin = path.join(home, "bin");
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, "agy"), `#!/bin/sh\nprintf '%s' "$*" > "${home}/said"\necho ok\n`, { mode: 0o755 });
    const { PATH } = process.env;
    process.env.PATH = `${bin}:/usr/bin:/bin`;
    try {
      const input = { kind: "antigravity", cwd: home, name: "a", duty: "", rules: "", from: "c", body: "hi", before: [], doing: "", prompt: "Hi", fullAccess: true };
      for (const sessionId of [undefined, "session-1"]) {
        await defaultCliAnswerer({ ...input, sessionId, mcpProblem: "HTTP 502" });
        expect(fs.readFileSync(path.join(home, "said"), "utf8")).toContain("Reason: HTTP 502");
      }
      await defaultCliAnswerer(input);
      expect(fs.readFileSync(path.join(home, "said"), "utf8")).not.toContain("not available");
    } finally {
      process.env.PATH = PATH;
    }
  });

  it("works from the command itself, with the runner the server gives", async () => {
    const bin = path.join(home, "bin");
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, "codex"), "#!/bin/sh\n", { mode: 0o755 });
    fs.symlinkSync(process.execPath, path.join(bin, "node"));
    const p = await pairing();
    // Nor the token of the runner these tests may be run by: it would be used in place of the saved connections.
    const { NO_PROXY: _, NOOTION_AGENT_TOKEN: _token, ...env } = process.env;
    const { stdout } = await promisify(execFile)("sh", ["-c", p.command], {
      env: { ...env, HOME: home, CODEX_HOME: "", PATH: `${bin}:/usr/bin:/bin`, NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1", LANG: "en_US.UTF-8", LC_ALL: "" },
    });
    expect(stdout).toContain("✓ codex-");
    expect(stdout).not.toContain("nta_");
    expect(savedConnections(home).some((c) => c.kind === "codex")).toBe(true);
    // It is there for work at once, with nothing else to run or to choose.
    try {
      expect(stdout).toContain("in the background");
      await expect.poll(async () => (await roster())[0]?.status, { timeout: 20_000 }).toBe("online");
      expect(runningInBackground(home)).toBe(true);
    } finally {
      stopService(home);
    }
    expect(runningInBackground(home)).toBe(false);
  });

  it("connects what is installed later by itself, and never what its person left out or took away", async () => {
    const bin = path.join(home, ".local", "bin");
    fs.mkdirSync(bin, { recursive: true });
    const install = (name: string) => fs.writeFileSync(path.join(bin, name), "#!/bin/sh\n", { mode: 0o755 });
    const saved = { PATH: process.env.PATH, CODEX_HOME: process.env.CODEX_HOME };
    // Only what is in this home; the runner finds nothing of this machine's own.
    process.env.PATH = bin;
    process.env.CODEX_HOME = "";
    const p = await pairing();
    await admin.put(`/api/spaces/${space}/agents/pairings/${p.id}`, { spaceIds: [space], kinds: ["codex", "gemini-cli", "copilot"] });
    install("codex");
    await connectComputer({ baseUrl: base, code: codeOf(p), home, machine: "mbp", clis: ["codex"], log: () => {} });
    expect(Object.keys(savedComputers(home))).toEqual([base]);
    const log: string[] = [];
    const fleet = new Fleet({
      home,
      background: true,
      log: (m) => log.push(m),
      configOf: () => ({ repoDir: home, log: () => {}, account: () => null, usage: () => null }),
    });
    try {
      await fleet.start(3_600_000);
      const names = async () =>
        (await roster())
          .filter((a) => a.status !== "offline")
          .map((a) => a.name)
          .sort();
      await expect.poll(names, { timeout: 5000 }).toEqual(["codex-mbp"]);

      // A CLI known here, and one described by hand; "opencode" was left out in Nootion.
      install("gemini");
      install("opencode");
      install("aider");
      saveOwnCli("aider", { command: "aider", args: ["--message", "{prompt}"] }, home);
      await fleet.look();
      await expect.poll(names, { timeout: 5000 }).toEqual(["aider-mbp", "codex-mbp"]);
      fs.mkdirSync(path.join(home, ".gemini"), { recursive: true });
      fs.writeFileSync(path.join(home, ".gemini", "google_accounts.json"), JSON.stringify({ active: "dev@example.com" }));
      await fleet.look();
      await expect.poll(names, { timeout: 5000 }).toEqual(["aider-mbp", "codex-mbp", "gemini-mbp"]);
      expect(JSON.parse(fs.readFileSync(path.join(home, ".gemini", "settings.json"), "utf8")).mcpServers["nootion-agent"].headers.Authorization).toContain(
        "nta_",
      );
      expect(log.join("\n")).not.toMatch(/nta_|ntc_/);

      // Disconnected in Nootion, it stays so, also when the runner starts anew; uninstalled, it stops.
      const gemini = (await roster()).find((a) => a.kind === "gemini-cli")!;
      expect((await admin.delete(`/api/spaces/${space}/agents/${gemini.id}/token`)).statusCode).toBeLessThan(300);
      expect(await connectFound({ baseUrl: base, kinds: ["gemini-cli", "opencode"], home, log: () => {} })).toEqual([]);
      fs.rmSync(path.join(bin, "aider"));
      await fleet.look();
      expect(fleet.running).not.toContain("aider");
    } finally {
      await fleet.stop();
      for (const [k, v] of Object.entries(saved))
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
    }

    // Its token is good for nothing else, and for nothing once all its agents are gone.
    const token = savedComputers(home)[base]!;
    expect((await app.inject({ method: "GET", url: "/api/agents/whoami", headers: { authorization: `Bearer ${token}` } })).statusCode).toBe(401);
    for (const a of await roster()) await admin.delete(`/api/spaces/${space}/agents/${a.id}/token`);
    await expect(connectFound({ baseUrl: base, kinds: ["copilot"], home, log: () => {} })).rejects.toThrow(/disconnected/);
  }, 20_000);

  it("leaves the rest of the CLIs' settings as they are", () => {
    const toml = 'model = "o"\n\n[mcp_servers.nootion-agent]\nurl = "old"\n\n[mcp_servers.nootion-agent.env]\nA = "1"\n\n[mcp_servers.other]\nurl = "kept"\n';
    const next = withCodexServer(toml, "https://n/mcp", "nta_x");
    expect(next).toContain('model = "o"');
    expect(next).toContain('url = "kept"');
    expect(next).not.toContain('"old"');
    expect(next).not.toContain('A = "1"');
    expect(withCodexServer(next, "https://n/mcp", "nta_x")).toBe(next);
    expect(JSON.parse(withServer('{"mcpServers":{"a":{"command":"x"}},"b":1}', { serverUrl: "u" }))).toMatchObject({
      b: 1,
      mcpServers: { a: { command: "x" }, "nootion-agent": { serverUrl: "u" } },
    });
  });
});

describe("rules, review and audit", () => {
  const agent = async (name: string) =>
    (await admin.post(`/api/spaces/${space}/agents/tokens`, { name, kind: "codex" })).json() as { token: string; agent: AgentInfo };

  it("writes the settings down at first use, and gives the space's rules to every agent", async () => {
    const { settings } = (await admin.get(`/api/spaces/${space}/agents`)).json();
    expect(Date.now() - new Date(settings.updatedAt).getTime()).toBeLessThan(60_000);
    await admin.put(`/api/spaces/${space}/agents/settings`, { rules: "Always answer in Chinese." });
    const { token } = await agent("w");
    const w = await mcp(token);
    expect(w.client.getInstructions()).toContain("Always answer in Chinese.");
    expect((await w.call("agent_whoami")).text).toContain("Always answer in Chinese.");
    const task = (await admin.post(`/api/spaces/${space}/agents/tasks`, { title: "T", acceptanceCriteria: "- ok" })).json().task;
    expect(JSON.parse((await w.call("context_pack", { task_id: task.id })).text).contextPack.rules).toBe("Always answer in Chinese.");
    // Agents can't change them; the log names the change, not the text.
    expect(
      (await app.inject({ method: "PUT", url: `/api/spaces/${space}/agents/settings`, headers: { authorization: `Bearer ${token}` }, payload: { rules: "" } }))
        .statusCode,
    ).toBe(403);
    expect((await w.call("agent_events")).text).toContain("settings_updated");
    expect((await w.call("agent_events")).text).not.toContain("in Chinese");
  });

  it("lets no agent go round the review, and lets inboxes be read without marking them", async () => {
    const lead = await mcp((await agent("lead")).token);
    const others = (await admin.post(`/api/spaces/${space}/agents/tasks`, { title: "T", acceptanceCriteria: "- ok" })).json().task;
    // A global agent decides about what it gave, nothing else.
    expect((await lead.call("task_update", { task_id: others.id, status: "cancelled" })).text).toContain("[not_yours]");
    const task = JSON.parse((await lead.call("task_create", { independent_delivery: "A separately testable fixture", split_benefit: "Independently review the fixture", title: "T", acceptance_criteria: "- ok" })).text).task;
    for (const status of ["done", "in_review"]) expect((await lead.call("task_update", { task_id: task.id, status })).text).toContain("reviewer");
    expect((await lead.call("task_update", { task_id: task.id, status: "cancelled" })).error).toBe(false);
    const done = (await admin.patch(`/api/spaces/${space}/agents/tasks/${task.id}`, { status: "done" })).json().task;
    expect(done.finishedAt).not.toBeNull();

    await admin.post(`/api/spaces/${space}/agents/messages`, { body: "hello" });
    const inbox = async (args = {}) => JSON.parse((await lead.call("message_inbox", args)).text).messages.length;
    expect(await inbox({ mark_read: false })).toBe(1);
    expect(await inbox()).toBe(1);
    expect(await inbox()).toBe(0);
    // The person's own message isn't unread to them; who has read it shows on it.
    const mine = async () => (await admin.get(`/api/spaces/${space}/agents/messages/inbox`)).json().messages.map((m: { body: string }) => m.body);
    expect(await mine()).not.toContain("hello");
    const thread = (await admin.get(`/api/spaces/${space}/agents/messages/thread?limit=50`)).json().messages;
    expect(thread.find((m: { body: string }) => m.body === "hello").readBy).toHaveLength(2);
  });

  it("renames a multi-space agent cleanly without self-colliding into -2", async () => {
    const space2 = (await admin.post("/api/workspaces", { name: "Second Space" })).json().workspace.id as string;
    const p = await pairing();
    await admin.put(`/api/spaces/${space}/agents/pairings/${p.id}`, { spaceIds: [space, space2], kinds: ["claude-code"] });
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "nootion-rename-"));
    try {
      await connectComputer({ baseUrl: base, code: codeOf(p), home, machine: "macmini", clis: ["claude-code"], log: () => {} });
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }

    const list1 = (await admin.get(`/api/spaces/${space}/agents`)).json().agents as AgentInfo[];
    const list2 = (await admin.get(`/api/spaces/${space2}/agents`)).json().agents as AgentInfo[];
    expect(list1[0]!.name).toBe("claude-macmini");
    expect(list2[0]!.name).toBe("claude-macmini");

    // Rename from space 1, then repeat from space 2 (simulating multi-space PATCH): neither space may get a -2 suffix.
    expect((await admin.patch(`/api/spaces/${space}/agents/${list1[0]!.id}`, { name: "claude-macmini-carlos" })).statusCode).toBe(200);
    expect((await admin.patch(`/api/spaces/${space2}/agents/${list2[0]!.id}`, { name: "claude-macmini-carlos" })).statusCode).toBe(200);

    const after1 = (await admin.get(`/api/spaces/${space}/agents`)).json().agents as AgentInfo[];
    const after2 = (await admin.get(`/api/spaces/${space2}/agents`)).json().agents as AgentInfo[];
    expect(after1[0]!.name).toBe("claude-macmini-carlos");
    expect(after2[0]!.name).toBe("claude-macmini-carlos");
  });
});
