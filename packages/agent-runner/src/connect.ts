import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentKind, AgentPairInput, AgentPairResponse } from "@nootion/shared";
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

/** Where Claude's desktop app keeps its settings. */
export function claudeDesktopFolder(home: string): string {
  if (process.platform === "darwin") return path.join(home, "Library", "Application Support", "Claude");
  if (process.platform === "win32") return path.join(process.env.APPDATA || path.join(home, "AppData", "Roaming"), "Claude");
  return path.join(home, ".config", "Claude");
}

const codexFolder = (home: string) => process.env.CODEX_HOME || path.join(home, ".codex");

/** The coding tools of this computer: command lines, and apps, which share their settings with them. */
export function detectTools(home = os.homedir()): AgentKind[] {
  const there = (...paths: string[]) => paths.some((p) => fs.existsSync(p));
  const app = (name: string) => [`/Applications/${name}.app`, path.join(home, "Applications", `${name}.app`)];
  const clis = new Set<AgentKind>(detectAvailableClis(home).map((c) => c.kind));
  const tools: [AgentKind, boolean][] = [
    ["codex", clis.has("codex") || there(codexFolder(home), ...app("Codex"))],
    ["claude-code", clis.has("claude-code") || there(path.join(home, ".claude.json"))],
    ["antigravity", clis.has("antigravity") || there(path.join(home, ".gemini", "antigravity"), path.join(home, ".antigravity"), ...app("Antigravity"))],
    ["claude-desktop", there(claudeDesktopFolder(home), ...app("Claude"))],
    ["cursor", there(path.join(home, ".cursor"), ...app("Cursor"))],
  ];
  return tools.flatMap(([kind, found]) => (found ? [kind] : []));
}

/** Adds Nootion's MCP server to a tool, with its agent's identity. */
function configureTool(c: SavedConnection, home: string, run: Run) {
  const url = `${c.baseUrl}/mcp`;
  const edit = (file: string, change: (text: string) => string) => writePrivate(file, change(fs.existsSync(file) ? fs.readFileSync(file, "utf8") : ""));
  const headers = { Authorization: `Bearer ${c.token}` };
  const claude = c.kind === "claude-code" ? (findCli("claude-code", home) ?? (run === quietly ? null : "claude")) : null;
  if (c.kind === "claude-code" && !claude) {
    // Only its app: it keeps its servers here.
    edit(path.join(home, ".claude.json"), (text) => withServer(text, { type: "http", url, headers }));
  } else if (claude) {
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
  } else if (c.kind === "cursor") {
    edit(path.join(home, ".cursor", "mcp.json"), (text) => withServer(text, { url, headers }));
  } else if (c.kind === "claude-desktop") {
    // It only starts servers of its own: the runner passes on what it says, and its settings hold no key.
    const command = { command: process.execPath, args: [path.join(home, ".nootion", "runner.mjs"), "mcp", "--kind", c.kind] };
    edit(path.join(claudeDesktopFolder(home), "claude_desktop_config.json"), (text) => withServer(text, command));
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
  run?: Run;
  log?: (message: string) => void;
}): Promise<SavedConnection[]> {
  const home = opts.home ?? os.homedir();
  const log = opts.log ?? ((m) => console.log(m));
  const clis = opts.clis ?? detectTools(home);
  if (!clis.length) {
    throw new Error(
      say(
        "这台电脑上没有找到 Codex、Claude、Antigravity 或 Cursor，请先安装其中之一。",
        "Found none of Codex, Claude, Antigravity or Cursor on this computer: install one first.",
      ),
    );
  }

  const saved = savedConnections(home);
  const body: AgentPairInput = {
    code: opts.code,
    machine: opts.machine ?? os.hostname(),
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
  const replaced = (c: SavedConnection) => connected.some((n) => n.baseUrl === c.baseUrl && n.kind === c.kind);
  // Kept before the CLIs are set up: a CLI that can't be must not lose its identity.
  writePrivate(storePath(home), `${JSON.stringify({ connections: [...saved.filter((c) => !replaced(c)), ...connected] }, null, 2)}\n`);

  const clisHere = new Set<AgentKind>(opts.clis ?? detectAvailableClis(home).map((c) => c.kind));
  for (const c of connected) {
    try {
      configureTool(c, home, opts.run ?? quietly);
      const inApp = !clisHere.has(c.kind);
      log(`✓ ${c.name}${inApp ? say("（重启应用后，在应用里直接用）", " (restart the app, then use it there)") : ""}`);
    } catch (err) {
      log(say(`! ${c.name}：没能写入 MCP 配置（${(err as Error).message}）`, `! ${c.name}: couldn't set up MCP (${(err as Error).message})`));
    }
  }
  const spaces = connected[0]?.spaces.map((s) => s.name).join(say("、", ", "));
  log("");
  log(say(`已接入，可用空间：${spaces}`, `Connected, in: ${spaces}`));
  if (connected.some((c) => clisHere.has(c.kind))) {
    log(say("要让它们自动领取任务，运行：", "To have them pick up tasks by themselves, run:"));
    log(`  ${runnerCommand()}`);
  }
  return connected;
}
