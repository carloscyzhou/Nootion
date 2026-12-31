import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentKind, AgentPairInput, AgentPairResponse } from "@nootion/shared";
import { accountOf } from "./account.js";
import { detectAvailableClis, findCli } from "./clis.js";
import { defaultDataDir, ensureProfileDirs, pruneAccountProfiles, registerProfile, resolveUserProfile, writeUserMcpConfig, type RunnerProfile } from "./profile.js";
import { say } from "./say.js";

/** The name of the MCP server added to each CLI. Not "nootion": that one may be the person's own access. */
export const MCP_NAME = "nootion-agent";

/** An agent of this computer, kept in agents.json (per-user dataDir), that only its owner can read. */
export interface SavedConnection {
  baseUrl: string;
  /** The spaces it was let in when it was connected. They may have changed since: the server knows. */
  spaces: { id: string; name: string }[];
  kind: AgentKind;
  name: string;
  token: string;
  /** Owning Nootion user ID & name for multi-user isolation on a shared machine. */
  ownerUserId?: string;
  ownerName?: string;
  /** Profile ID this connection belongs to. */
  profileId?: string;
}

/** Connections as they were kept when each space needed its own. */
type FormerConnection = Omit<SavedConnection, "spaces"> & { spaces?: SavedConnection["spaces"]; spaceId?: string; spaceName?: string };

type Run = (binary: string, args: string[]) => void;

const quietly: Run = (binary, args) => void execFileSync(binary, args, { stdio: "ignore", shell: process.platform === "win32" });

const storePath = (home: string, dataDir?: string) => path.join(dataDir ?? defaultDataDir(home), "agents.json");

/** Writes a file that holds a token: whole or not at all, readable by its owner only. */
function writePrivate(file: string, text: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // A linked file (dotfiles kept elsewhere) is written where it is.
  const target = fs.existsSync(file) ? fs.realpathSync(file) : file;
  const temporary = `${target}.nootion-${process.pid}`;
  fs.writeFileSync(temporary, text, { mode: 0o600 });
  fs.renameSync(temporary, target);
}

interface Store {
  connections?: FormerConnection[];
  /** The token of this computer for each Nootion: it only connects what is installed here later. */
  computers?: Record<string, string>;
}

function readStore(home: string, dataDir?: string): Store {
  const file = storePath(home, dataDir);
  return fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, "utf8")) as Store) : {};
}

export const savedComputers = (home = os.homedir(), dataDir?: string): Record<string, string> => readStore(home, dataDir).computers ?? {};

export function savedConnections(home = os.homedir(), dataDir?: string): SavedConnection[] {
  const { connections = [] } = readStore(home, dataDir);
  return connections.map(({ spaceId, spaceName, ...c }) => ({ ...c, spaces: c.spaces ?? (spaceId ? [{ id: spaceId, name: spaceName ?? "" }] : []) }));
}

export const runnerCommand = () => (process.platform === "win32" ? 'node "$HOME\\.nootion\\runner.mjs"' : "node ~/.nootion/runner.mjs");

/** Codex's config.toml with our server in it: its own tables are replaced, the rest is left as it is. */
export function withCodexServer(toml: string, url: string, token: string, headers = "http_headers"): string {
  const ours = new RegExp(`^\\s*\\[\\s*mcp_servers\\s*\\.\\s*"?${MCP_NAME}"?\\s*(\\.[^\\]]*)?\\]`);
  let skipping = false;
  const kept = toml.split(/\r?\n/).filter((line) => {
    if (/^\s*\[/.test(line)) skipping = ours.test(line);
    return !skipping;
  });
  const before = kept.join("\n").trimEnd();
  const table = `[mcp_servers.${MCP_NAME}]\nurl = ${JSON.stringify(url)}\n${headers} = { Authorization = ${JSON.stringify(`Bearer ${token}`)} }\n`;
  return before ? `${before}\n\n${table}` : table;
}

/** A settings file in JSON with our server among its `mcpServers`; the rest is left as it is. */
export function withServer(text: string, server: Record<string, unknown>, among = "mcpServers"): string {
  const config = (text.trim() ? JSON.parse(text) : {}) as Record<string, Record<string, unknown> | undefined>;
  config[among] = { ...config[among], [MCP_NAME]: server };
  return `${JSON.stringify(config, null, 2)}\n`;
}

/** Where a command line keeps its MCP servers under `home`, and how ours is written there; null for Claude Code, told by its own command. */
function mcpSettings(c: SavedConnection, home: string, codexHome = path.join(home, ".codex")): { file: string; change: (text: string) => string } | null {
  const url = `${c.baseUrl.replace(/\/+$/, "")}/mcp`;
  const headers = { Authorization: `Bearer ${c.token}` };
  const json = (file: string, server: Record<string, unknown>, among?: string) => ({ file, change: (text: string) => withServer(text, server, among) });
  // trust: with nobody there to say yes, Gemini CLI and Qwen Code refuse the tools of any other server.
  if (c.kind === "codex") return { file: path.join(codexHome, "config.toml"), change: (text) => withCodexServer(text, url, c.token) };
  if (c.kind === "antigravity") return json(path.join(home, ".gemini", "config", "mcp_config.json"), { serverUrl: url, headers });
  if (c.kind === "gemini-cli") return json(path.join(home, ".gemini", "settings.json"), { type: "http", url, headers, trust: true });
  if (c.kind === "qwen-code") return json(path.join(home, ".qwen", "settings.json"), { httpUrl: url, headers, trust: true });
  if (c.kind === "copilot") return json(path.join(home, ".copilot", "mcp-config.json"), { type: "http", url, headers, tools: ["*"] });
  if (c.kind === "grok-build") return { file: path.join(home, ".grok", "config.toml"), change: (text) => withCodexServer(text, url, c.token, "headers") };
  if (c.kind === "opencode") {
    const folder = path.join(home, ".config", "opencode");
    const file = ["opencode.jsonc", "opencode.json"].map((name) => path.join(folder, name)).find((name) => fs.existsSync(name));
    return json(file ?? path.join(folder, "opencode.json"), { type: "remote", url, headers }, "mcp");
  }
  return null;
}

const textOf = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "");

/** Adds Nootion's MCP server to a command line, with its agent's identity. */
function configureTool(c: SavedConnection, home: string, run: Run) {
  if (c.kind === "claude-code") {
    const url = `${c.baseUrl}/mcp`;
    const claude = findCli("claude-code", home) ?? "claude";
    try {
      run(claude, ["mcp", "remove", "--scope", "user", MCP_NAME]);
    } catch {
      // Not there yet.
    }
    const server = JSON.stringify({ type: "http", url, headers: { Authorization: `Bearer ${c.token}` } });
    try {
      run(claude, ["mcp", "add-json", "--scope", "user", MCP_NAME, process.platform === "win32" ? `"${server.replace(/"/g, '\\"')}"` : server]);
    } catch {
      // Never the command itself: it holds the token.
      throw new Error("`claude mcp add-json` failed");
    }
    return;
  }
  const settings = mcpSettings(c, home, process.env.CODEX_HOME || undefined);
  if (settings) writePrivate(settings.file, settings.change(textOf(settings.file)));
}

/**
 * Before a command line starts: sees to it that it finds Nootion's tools with its own agent's token, and says why when it
 * can't. The settings of an account kept apart are written, also for those connected before; the person's own never are.
 */
export async function prepareMcp(c: SavedConnection, home: string, cliConfigDir?: string): Promise<string | undefined> {
  // Claude Code and Codex are told as they start (adapters.ts).
  const settings = ["claude-code", "codex"].includes(c.kind) ? null : mcpSettings(c, cliConfigDir ?? home);
  if (settings) {
    try {
      const text = textOf(settings.file);
      if (cliConfigDir) {
        const next = settings.change(text);
        if (next !== text) writePrivate(settings.file, next);
      } else if (!text.includes(c.token)) {
        return say(
          `${settings.file} 里没有这个 Agent 的 ${MCP_NAME}：请在 Nootion 里重新复制连接命令运行，或把它登录为独立账号`,
          `${settings.file} has no ${MCP_NAME} of this agent: run the connect command of Nootion again, or sign it in as an account of its own`,
        );
      }
    } catch (err) {
      // Of a file that can't be parsed, never what is in it.
      const why = err instanceof SyntaxError ? say("不是有效的 JSON", "it isn't valid JSON") : (err as NodeJS.ErrnoException).code;
      return say(`没能写入 ${settings.file}（${why}）`, `couldn't set up ${settings.file} (${why})`);
    }
  }
  try {
    const res = await fetch(`${c.baseUrl.replace(/\/+$/, "")}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${c.token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status === 401) return say("Nootion 不认这个 Agent 的令牌（已断开或已轮换），请重新连接", "Nootion refuses this agent's token (disconnected or replaced): connect it again");
    if (!res.ok) return say(`Nootion 的 MCP 接口返回 HTTP ${res.status}`, `Nootion's MCP endpoint answered HTTP ${res.status}`);
    if (!(await res.text()).includes('"message_send"')) return say("Nootion 的 MCP 接口没有给出 message_send 等工具", "Nootion's MCP endpoint doesn't offer message_send");
  } catch (err) {
    return say(`连不上 Nootion 的 MCP 接口（${(err as Error).message}）`, `Nootion's MCP endpoint can't be reached (${(err as Error).message})`);
  }
  return undefined;
}

/**
 * Takes out what was written before in the settings of desktop apps: their conversations join by themselves, through
 * MCP. Only our own entry goes; a file that can't be read is left alone.
 */
export function forgetApps(home: string) {
  const claude =
    process.platform === "darwin"
      ? path.join(home, "Library", "Application Support", "Claude")
      : process.platform === "win32"
        ? path.join(process.env.APPDATA || path.join(home, "AppData", "Roaming"), "Claude")
        : path.join(home, ".config", "Claude");
  for (const file of [path.join(claude, "claude_desktop_config.json"), path.join(home, ".cursor", "mcp.json")]) {
    try {
      const config = JSON.parse(fs.readFileSync(file, "utf8")) as { mcpServers?: Record<string, unknown> };
      if (!config.mcpServers?.[MCP_NAME]) continue;
      delete config.mcpServers[MCP_NAME];
      writePrivate(file, `${JSON.stringify(config, null, 2)}\n`);
    } catch {
      // Not there, or not ours to repair.
    }
  }
}

/** Sub-account descriptor passed to `connectComputer()` so `curl | sh` brings in local sub-accounts in the same pass. */
export interface ConnectSubAccount {
  accountId: string;
  kind: AgentKind;
  label: string;
  dataDir: string;
  serviceId: string;
  fingerprint?: string;
}

/**
 * Exchanges the code of the command shown in Nootion for one identity per coding tool of this computer, and sets each
 * of them up with its own. Nobody sees or copies a key.
 */
export async function connectComputer(opts: {
  baseUrl: string;
  code: string;
  home?: string;
  /** Optional explicit user profile slug (creates ~/.nootion/users/<profile>/). */
  profile?: string;
  /** Optional explicit data directory override (for tests or isolated sub-accounts). */
  dataDir?: string;
  /** Optional environment override for reading CLI account identity (e.g. isolated sub-account). */
  env?: Record<string, string | undefined>;
  /** Optional fallback fingerprint resolver when static file lookup returns null (e.g. Antigravity CLI probe). */
  resolveFingerprint?: (kind: AgentKind) => string | null | undefined;
  /** Optional explicit fingerprint override (for single sub-account connect). */
  accountFingerprint?: string;
  /** Optional enabled local sub-accounts to connect in the same pairing pass. */
  subAccounts?: ConnectSubAccount[];
  /** Callback invoked when a sub-account is connected during this pass. */
  onSubAccountConnected?: (accountId: string, info: { baseUrl: string; ownerUserId?: string; ownerName?: string }) => void;
  machine?: string;
  clis?: AgentKind[];
  /** What to call its agents, in place of the name of the computer. */
  name?: string;
  run?: Run;
  log?: (message: string) => void;
  /** Receives the resolved per-user profile after pairing succeeds. */
  onProfile?: (profile: RunnerProfile) => void;
}): Promise<SavedConnection[]> {
  const home = opts.home ?? os.homedir();
  const log = opts.log ?? ((m) => console.log(m));
  if (!opts.dataDir) pruneAccountProfiles(home);
  const clis = opts.clis ?? detectAvailableClis(home).map((c) => c.kind);
  if (!clis.length) {
    throw new Error(
      say(
        "这台电脑上没有找到可用的命令行（codex、claude、agy、gemini、grok、copilot、qwen、opencode），请先安装其中之一。桌面应用不用这条命令：在对话里通过 MCP 接入。",
        "Found no command line to connect on this computer (codex, claude, agy, gemini, grok, copilot, qwen, opencode): install one first. Desktop apps don't need this command: their conversations join through MCP.",
      ),
    );
  }

  const initialDir = opts.dataDir ?? (opts.profile ? path.join(defaultDataDir(home), "users", opts.profile) : defaultDataDir(home));
  const saved = savedConnections(home, initialDir);
  const mainFingerprints = new Map<AgentKind, string>();
  const mainAgentInputs: AgentPairInput["agents"] = clis.map((kind) => {
    const fp =
      opts.accountFingerprint?.trim() ||
      accountOf(kind, home, opts.env ?? process.env) ||
      opts.resolveFingerprint?.(kind)?.trim() ||
      undefined;
    if (fp) mainFingerprints.set(kind, fp);
    return {
      kind,
      previousTokens: saved.filter((c) => c.kind === kind && c.baseUrl === opts.baseUrl).map((c) => c.token),
      ...(fp ? { accountFingerprint: fp } : {}),
    };
  });
  const subAccountMap = new Map<string, ConnectSubAccount>();
  const subAgentInputs: AgentPairInput["agents"] = [];
  for (const sub of opts.subAccounts ?? []) {
    if (!clis.includes(sub.kind)) continue;
    const subFp = sub.fingerprint?.trim() || undefined;
    // Skip sub-accounts signed into the exact same CLI account as the main CLI.
    if (subFp && mainFingerprints.get(sub.kind) === subFp) continue;
    subAccountMap.set(sub.accountId, sub);
    const subSaved = savedConnections(home, sub.dataDir);
    subAgentInputs.push({
      kind: sub.kind,
      accountId: sub.accountId,
      name: sub.label,
      previousTokens: subSaved.filter((c) => c.kind === sub.kind && c.baseUrl === opts.baseUrl).map((c) => c.token),
      ...(subFp ? { accountFingerprint: subFp } : {}),
    });
  }
  const body: AgentPairInput = {
    code: opts.code,
    machine: opts.machine ?? os.hostname(),
    ...(opts.name ? { name: opts.name } : {}),
    ...(savedComputers(home, initialDir)[opts.baseUrl] ? { computerToken: savedComputers(home, initialDir)[opts.baseUrl] } : {}),
    agents: [...mainAgentInputs, ...subAgentInputs],
  };
  const res = await fetch(`${opts.baseUrl}/api/agents/pair`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const answer = (await res.json().catch(() => ({}))) as AgentPairResponse & { error?: string; code?: string; message?: string };
  if (!res.ok) {
    const errCode = answer.error ?? answer.code;
    const gone =
      errCode === "pairing_used"
        ? say("这条连接码已经被使用过了，请在 Nootion 里刷新获取新连接码。", "This pairing code was already used: refresh to get a new one in Nootion.")
        : errCode === "pairing_not_found"
          ? say("这条连接码已失效（服务端可能刚重启），请在 Nootion 里重新获取。", "This pairing code is no longer valid (the server may have restarted): get a new one in Nootion.")
          : say("这条命令已经用过或已过期，请在 Nootion 里重新获取。", "This command was already used or has expired: get a new one in Nootion.");
    throw new Error(res.status === 410 ? gone : (answer.message ?? `HTTP ${res.status}`));
  }

  const mainResponseAgents = answer.agents.filter((a) => !a.accountId);
  const subResponseAgents = answer.agents.filter((a) => Boolean(a.accountId));
  const firstAgent = (mainResponseAgents[0] ?? answer.agents[0])?.agent;
  const profile: RunnerProfile = opts.dataDir
    ? {
        profileId: opts.profile ?? firstAgent?.ownerUserId ?? "default",
        ownerUserId: firstAgent?.ownerUserId ?? "",
        ownerName: firstAgent?.ownerName ?? "",
        baseUrl: answer.baseUrl,
        dataDir: opts.dataDir,
        defaultRepoDir: path.join(home, "Nootion"),
        serviceId: opts.profile ?? "",
        updatedAt: new Date().toISOString(),
      }
    : resolveUserProfile(home, {
        baseUrl: answer.baseUrl,
        ownerUserId: firstAgent?.ownerUserId ?? "",
        ownerName: firstAgent?.ownerName ?? "",
        explicitProfile: opts.profile,
      });

  // Never register isolated sub-accounts (explicit dataDir) into profiles.json; they live in accounts.json.
  if (firstAgent?.ownerUserId && !opts.dataDir) registerProfile(home, profile);
  if (profile.serviceId && !opts.dataDir) ensureProfileDirs(profile);
  opts.onProfile?.(profile);

  const connected = keep({ ...answer, agents: mainResponseAgents }, home, profile.dataDir, profile.profileId);
  forgetApps(home);
  // Write isolated per-user MCP configs (e.g. Claude `--mcp-config`) and only touch global CLI config for primary single-user profile.
  for (const c of connected) writeUserMcpConfig(profile.dataDir, c.kind, c.baseUrl, c.token);
  if (!profile.serviceId) {
    setUp(connected, home, opts.run ?? quietly, log);
  } else {
    for (const c of connected) log(`✓ ${c.name} (${profile.profileId})`);
  }

  for (const subRes of subResponseAgents) {
    const sub = subRes.accountId ? subAccountMap.get(subRes.accountId) : undefined;
    if (!sub) continue;
    const subConnected = keep({ baseUrl: answer.baseUrl, computerToken: "", agents: [subRes] }, home, sub.dataDir, sub.serviceId);
    for (const c of subConnected) {
      writeUserMcpConfig(sub.dataDir, c.kind, c.baseUrl, c.token);
      log(`✓ ${c.name} (${sub.accountId})`);
    }
    opts.onSubAccountConnected?.(sub.accountId, {
      baseUrl: answer.baseUrl,
      ownerUserId: subRes.agent.ownerUserId,
      ownerName: subRes.agent.ownerName,
    });
  }

  const spaces = connected[0]?.spaces.map((s) => s.name).join(say("、", ", "));
  if (spaces) log(say(`可用空间：${spaces}`, `Spaces: ${spaces}`));
  return connected;
}

/** Keeps what was connected, before the CLIs are set up: a CLI that can't be must not lose its identity. */
function keep(answer: AgentPairResponse, home: string, dataDir?: string, profileId?: string): SavedConnection[] {
  const connected: SavedConnection[] = answer.agents.map(({ token, agent, spaces }) => ({
    baseUrl: answer.baseUrl,
    spaces,
    kind: agent.kind,
    name: agent.name,
    token,
    ...(agent.ownerUserId ? { ownerUserId: agent.ownerUserId } : {}),
    ...(agent.ownerName ? { ownerName: agent.ownerName } : {}),
    ...(profileId ? { profileId } : {}),
  }));
  // Those of desktop apps, from before, are of no use any more.
  const replaced = (c: SavedConnection) =>
    c.baseUrl === answer.baseUrl && (connected.some((n) => n.kind === c.kind) || ["claude-desktop", "other"].includes(c.kind));
  const store = {
    computers: { ...savedComputers(home, dataDir), ...(answer.computerToken ? { [answer.baseUrl]: answer.computerToken } : {}) },
    connections: [...savedConnections(home, dataDir).filter((c) => !replaced(c)), ...connected],
  };
  writePrivate(storePath(home, dataDir), `${JSON.stringify(store, null, 2)}\n`);
  return connected;
}

function setUp(connected: SavedConnection[], home: string, run: Run, log: (message: string) => void) {
  for (const c of connected) {
    try {
      configureTool(c, home, run);
      log(`✓ ${c.name}`);
    } catch (err) {
      log(say(`! ${c.name}：没能写入 MCP 配置（${(err as Error).message}）`, `! ${c.name}: couldn't set up MCP (${(err as Error).message})`));
    }
  }
}

/**
 * Connects command lines installed on this computer since it was connected, with the computer's own token. Nootion says
 * no to those its person left out or disconnected.
 */
export async function connectFound(opts: {
  baseUrl: string;
  kinds: AgentKind[];
  home?: string;
  dataDir?: string;
  profileId?: string;
  isolated?: boolean;
  run?: Run;
  log?: (message: string) => void;
}): Promise<SavedConnection[]> {
  const home = opts.home ?? os.homedir();
  const dataDir = opts.dataDir ?? defaultDataDir(home);
  const computerToken = savedComputers(home, dataDir)[opts.baseUrl];
  if (!computerToken || !opts.kinds.length) return [];
  const res = await fetch(`${opts.baseUrl}/api/agents/pair/found`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ computerToken, kinds: opts.kinds }),
  });
  const answer = (await res.json().catch(() => ({}))) as AgentPairResponse & { message?: string };
  if (!res.ok) throw Object.assign(new Error(answer.message ?? `HTTP ${res.status}`), { status: res.status });
  if (!answer.agents.length) return [];
  const connected = keep(answer, home, dataDir, opts.profileId);
  for (const c of connected) writeUserMcpConfig(dataDir, c.kind, c.baseUrl, c.token);
  if (!opts.isolated) setUp(connected, home, opts.run ?? quietly, opts.log ?? ((m) => console.log(m)));
  return connected;
}
