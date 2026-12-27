import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AGENT_CLI_KINDS, type AgentKind, type AgentPairInput, type AgentPairResponse } from "@nootion/shared";
import { detectAvailableClis, findCli } from "./adapters.js";
import { say } from "./say.js";

/** The name of the MCP server added to each CLI. Not "nootion": that one may be the person's own access. */
export const MCP_NAME = "nootion-agent";

/** An agent of this computer, kept in ~/.nootion/agents.json, that only its owner can read. */
export interface SavedConnection {
  baseUrl: string;
  /** The spaces it was let in when it was connected. They may have changed since: the server knows. */
  spaces: { id: string; name: string }[];
  kind: AgentKind;
  name: string;
  token: string;
}

/** Connections as they were kept when each space needed its own. */
type FormerConnection = Omit<SavedConnection, "spaces"> & { spaces?: SavedConnection["spaces"]; spaceId?: string; spaceName?: string };

type Run = (binary: string, args: string[]) => void;

const quietly: Run = (binary, args) => void execFileSync(binary, args, { stdio: "ignore", shell: process.platform === "win32" });

const storePath = (home: string) => path.join(home, ".nootion", "agents.json");

/** Writes a file that holds a token: whole or not at all, readable by its owner only. */
function writePrivate(file: string, text: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // A linked file (dotfiles kept elsewhere) is written where it is.
  const target = fs.existsSync(file) ? fs.realpathSync(file) : file;
  const temporary = `${target}.nootion-${process.pid}`;
  fs.writeFileSync(temporary, text, { mode: 0o600 });
  fs.renameSync(temporary, target);
}

export function savedConnections(home = os.homedir()): SavedConnection[] {
  const file = storePath(home);
  if (!fs.existsSync(file)) return [];
  const { connections = [] } = JSON.parse(fs.readFileSync(file, "utf8")) as { connections?: FormerConnection[] };
  return connections.map(({ spaceId, spaceName, ...c }) => ({ ...c, spaces: c.spaces ?? (spaceId ? [{ id: spaceId, name: spaceName ?? "" }] : []) }));
}

export const runnerCommand = () => (process.platform === "win32" ? 'node "$HOME\\.nootion\\runner.mjs"' : "node ~/.nootion/runner.mjs");

/** Codex's config.toml with our server in it: its own tables are replaced, the rest is left as it is. */
export function withCodexServer(toml: string, url: string, token: string): string {
  const ours = new RegExp(`^\\s*\\[\\s*mcp_servers\\s*\\.\\s*"?${MCP_NAME}"?\\s*(\\.[^\\]]*)?\\]`);
  let skipping = false;
  const kept = toml.split(/\r?\n/).filter((line) => {
    if (/^\s*\[/.test(line)) skipping = ours.test(line);
    return !skipping;
  });
  const before = kept.join("\n").trimEnd();
  const table = `[mcp_servers.${MCP_NAME}]\nurl = ${JSON.stringify(url)}\nhttp_headers = { Authorization = ${JSON.stringify(`Bearer ${token}`)} }\n`;
  return before ? `${before}\n\n${table}` : table;
}

/** A settings file in JSON with our server among its `mcpServers`; the rest is left as it is. */
export function withServer(text: string, server: Record<string, unknown>): string {
  const config = (text.trim() ? JSON.parse(text) : {}) as { mcpServers?: Record<string, unknown> };
  config.mcpServers = { ...config.mcpServers, [MCP_NAME]: server };
  return `${JSON.stringify(config, null, 2)}\n`;
}

const codexFolder = (home: string) => process.env.CODEX_HOME || path.join(home, ".codex");

/** Adds Nootion's MCP server to a command line, with its agent's identity. */
function configureTool(c: SavedConnection, home: string, run: Run) {
  const url = `${c.baseUrl}/mcp`;
  const edit = (file: string, change: (text: string) => string) => writePrivate(file, change(fs.existsSync(file) ? fs.readFileSync(file, "utf8") : ""));
  const headers = { Authorization: `Bearer ${c.token}` };
  if (c.kind === "claude-code") {
    const claude = findCli("claude-code", home) ?? "claude";
    try {
      run(claude, ["mcp", "remove", "--scope", "user", MCP_NAME]);
    } catch {
      // Not there yet.
    }
    const server = JSON.stringify({ type: "http", url, headers });
    try {
      run(claude, ["mcp", "add-json", "--scope", "user", MCP_NAME, process.platform === "win32" ? `"${server.replace(/"/g, '\\"')}"` : server]);
    } catch {
      // Never the command itself: it holds the token.
      throw new Error("`claude mcp add-json` failed");
    }
  } else if (c.kind === "codex") {
    edit(path.join(codexFolder(home), "config.toml"), (text) => withCodexServer(text, url, c.token));
  } else if (c.kind === "antigravity") {
    edit(path.join(home, ".gemini", "config", "mcp_config.json"), (text) => withServer(text, { serverUrl: url, headers }));
  }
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

/**
 * Exchanges the code of the command shown in Nootion for one identity per coding tool of this computer, and sets each
 * of them up with its own. Nobody sees or copies a key.
 */
export async function connectComputer(opts: {
  baseUrl: string;
  code: string;
  home?: string;
  machine?: string;
  clis?: AgentKind[];
  /** What to call its agents, in place of the name of the computer. */
  name?: string;
  run?: Run;
  log?: (message: string) => void;
}): Promise<SavedConnection[]> {
  const home = opts.home ?? os.homedir();
  const log = opts.log ?? ((m) => console.log(m));
  const clis = opts.clis ?? detectAvailableClis(home).map((c) => c.kind);
  if (!clis.length) {
    throw new Error(
      say(
        "这台电脑上没有找到 codex、claude 或 agy 命令行，请先安装其中之一。桌面应用不用这条命令：在对话里通过 MCP 接入。",
        "Found none of the codex, claude and agy command lines on this computer: install one first. Desktop apps don't need this command: their conversations join through MCP.",
      ),
    );
  }

  const saved = savedConnections(home);
  const body: AgentPairInput = {
    code: opts.code,
    machine: opts.machine ?? os.hostname(),
    ...(opts.name ? { name: opts.name } : {}),
    agents: clis.map((kind) => ({
      kind,
      previousTokens: saved.filter((c) => c.kind === kind && c.baseUrl === opts.baseUrl).map((c) => c.token),
    })),
  };
  const res = await fetch(`${opts.baseUrl}/api/agents/pair`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const answer = (await res.json().catch(() => ({}))) as AgentPairResponse & { message?: string };
  if (!res.ok) {
    throw new Error(
      res.status === 410
        ? say("这条命令已经用过或已过期，请在 Nootion 里重新获取。", "This command was already used or has expired: get a new one in Nootion.")
        : (answer.message ?? `HTTP ${res.status}`),
    );
  }

  const connected: SavedConnection[] = answer.agents.map(({ token, agent, spaces }) => ({
    baseUrl: answer.baseUrl,
    spaces,
    kind: agent.kind,
    name: agent.name,
    token,
  }));
  // Those of desktop apps, from before, are of no use any more.
  const replaced = (c: SavedConnection) =>
    c.baseUrl === answer.baseUrl && (connected.some((n) => n.kind === c.kind) || !(AGENT_CLI_KINDS as readonly string[]).includes(c.kind));
  // Kept before the CLIs are set up: a CLI that can't be must not lose its identity.
  writePrivate(storePath(home), `${JSON.stringify({ connections: [...saved.filter((c) => !replaced(c)), ...connected] }, null, 2)}\n`);

  forgetApps(home);
  for (const c of connected) {
    try {
      configureTool(c, home, opts.run ?? quietly);
      log(`✓ ${c.name}`);
    } catch (err) {
      log(say(`! ${c.name}：没能写入 MCP 配置（${(err as Error).message}）`, `! ${c.name}: couldn't set up MCP (${(err as Error).message})`));
    }
  }
  const spaces = connected[0]?.spaces.map((s) => s.name).join(say("、", ", "));
  log(say(`可用空间：${spaces}`, `Spaces: ${spaces}`));
  return connected;
}
