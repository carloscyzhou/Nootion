import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentKind, AgentPairInput, AgentPairResponse } from "@nootion/shared";
import { detectAvailableClis } from "./adapters.js";

/** The name of the MCP server added to each CLI. Not "nootion": that one may be the person's own access. */
export const MCP_NAME = "nootion-agent";

/** An agent of this computer, kept in ~/.nootion/agents.json, that only its owner can read. */
export interface SavedConnection {
  baseUrl: string;
  spaceId: string;
  spaceName: string;
  kind: AgentKind;
  name: string;
  token: string;
}

type Run = (binary: string, args: string[]) => void;

const quietly: Run = (binary, args) => void execFileSync(binary, args, { stdio: "ignore", shell: process.platform === "win32" });

const chinese = () => /^zh/i.test(process.env.LC_ALL || process.env.LANG || Intl.DateTimeFormat().resolvedOptions().locale);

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
  return (JSON.parse(fs.readFileSync(file, "utf8")) as { connections?: SavedConnection[] }).connections ?? [];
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

/** Antigravity's mcp_config.json with our server in it. */
export function withAntigravityServer(text: string, url: string, token: string): string {
  const config = (text.trim() ? JSON.parse(text) : {}) as { mcpServers?: Record<string, unknown> };
  config.mcpServers = { ...config.mcpServers, [MCP_NAME]: { serverUrl: url, headers: { Authorization: `Bearer ${token}` } } };
  return `${JSON.stringify(config, null, 2)}\n`;
}

/** Adds Nootion's MCP server to a CLI, with its agent's identity. */
function configureCli(c: SavedConnection, home: string, run: Run) {
  const url = `${c.baseUrl}/mcp`;
  const edit = (file: string, change: (text: string) => string) => writePrivate(file, change(fs.existsSync(file) ? fs.readFileSync(file, "utf8") : ""));
  if (c.kind === "claude-code") {
    try {
      run("claude", ["mcp", "remove", "--scope", "user", MCP_NAME]);
    } catch {
      // Not there yet.
    }
    const server = JSON.stringify({ type: "http", url, headers: { Authorization: `Bearer ${c.token}` } });
    try {
      run("claude", ["mcp", "add-json", "--scope", "user", MCP_NAME, process.platform === "win32" ? `"${server.replace(/"/g, '\\"')}"` : server]);
    } catch {
      // Never the command itself: it holds the token.
      throw new Error("`claude mcp add-json` failed");
    }
  } else if (c.kind === "codex") {
    edit(path.join(process.env.CODEX_HOME || path.join(home, ".codex"), "config.toml"), (text) => withCodexServer(text, url, c.token));
  } else if (c.kind === "antigravity") {
    edit(path.join(home, ".gemini", "config", "mcp_config.json"), (text) => withAntigravityServer(text, url, c.token));
  }
}

/**
 * Exchanges the code of the command shown in Nootion for one identity per coding CLI of this computer, and sets each
 * CLI up with its own. Nobody sees or copies a key.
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
  const say = (zh: string, en: string) => (chinese() ? zh : en);
  const clis = opts.clis ?? detectAvailableClis().map((c) => c.kind);
  if (!clis.length) {
    throw new Error(
      say("这台电脑上没有找到 claude、codex 或 agy，请先安装其中之一。", "Found none of claude, codex or agy on this computer: install one first."),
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

  const connected: SavedConnection[] = answer.agents.map(({ token, agent }) => ({
    baseUrl: answer.baseUrl,
    spaceId: answer.spaceId,
    spaceName: answer.spaceName,
    kind: agent.kind,
    name: agent.name,
    token,
  }));
  const replaced = (c: SavedConnection) => connected.some((n) => n.baseUrl === c.baseUrl && n.spaceId === c.spaceId && n.kind === c.kind);
  // Kept before the CLIs are set up: a CLI that can't be must not lose its identity.
  writePrivate(storePath(home), `${JSON.stringify({ connections: [...saved.filter((c) => !replaced(c)), ...connected] }, null, 2)}\n`);

  for (const c of connected) {
    try {
      configureCli(c, home, opts.run ?? quietly);
      log(`✓ ${c.name}`);
    } catch (err) {
      log(say(`! ${c.name}：没能写入 MCP 配置（${(err as Error).message}）`, `! ${c.name}: couldn't set up MCP (${(err as Error).message})`));
    }
  }
  log("");
  log(say("已接入。要让它们自动领取任务，在项目目录里运行：", "Connected. To have them pick up tasks by themselves, run this in your project:"));
  log(`  ${runnerCommand()}`);
  return connected;
}
