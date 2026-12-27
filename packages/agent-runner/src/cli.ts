#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { bridge } from "./bridge.js";
import { connectComputer, detectTools, savedConnections } from "./connect.js";
import { chooseProject, repositoryFinder } from "./projects.js";
import { say } from "./say.js";
import { AGENT_CLI_KINDS, AGENT_KINDS, AGENT_ROLES, type AgentCliKind, type AgentKind, type AgentRole } from "@nootion/shared";
import { detectAvailableClis, findCli } from "./adapters.js";
import { AgentRunner, type AgentRunnerConfig } from "./runner.js";

interface RunnerConfigFile {
  baseUrl?: string;
  repoDir?: string;
  worktreesRoot?: string;
  agents: {
    token: string;
    name?: string;
    kind: AgentKind;
    role?: AgentRole;
    capabilities?: string[];
    repoDir?: string;
    autoReview?: boolean;
  }[];
}

function readArg(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  return idx !== -1 && idx + 1 < args.length ? args[idx + 1] : undefined;
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--detect")) {
    const clis = detectAvailableClis();
    console.log(JSON.stringify({ availableClis: clis, tools: detectTools() }, null, 2));
    return;
  }

  if (args[0] === "connect") {
    const url = readArg(args, "--url");
    const code = readArg(args, "--code");
    if (!url || !code) throw new Error("Missing --url or --code: copy the whole command shown in Nootion.");
    await connectComputer({ baseUrl: url, code });
    return;
  }

  if (args[0] === "mcp") {
    await bridge((readArg(args, "--kind") ?? "claude-desktop") as AgentKind, os.homedir());
    return;
  }

  if (args.includes("--help") || args.includes("-h")) {
    console.log(`Usage:
  node ~/.nootion/runner.mjs [--repo </path/to/repo> [--space <name>]] [--kind <codex|claude-code|antigravity>]   (agents connected with the command shown in Nootion)
  nootion-runner --url <https://nootion.example.com> --token <nta_...> --kind <codex|claude-code|antigravity> --repo </path/to/repo> [--name <name>] [--role <worker|reviewer|lead>] [--capabilities <a,b>]
  nootion-runner --config <runner.json>
  nootion-runner --detect`);
    return;
  }

  const configPath = readArg(args, "--config");
  const configs: AgentRunnerConfig[] = [];

  const saved = configPath || readArg(args, "--token") || process.env.NOOTION_AGENT_TOKEN ? [] : savedConnections();

  if (saved.length) {
    // The agents of this computer, connected from Nootion: those with a command line work by themselves.
    const kind = readArg(args, "--kind");
    const home = os.homedir();
    const mine = saved.filter((c) => (!kind || c.kind === kind) && (AGENT_CLI_KINDS as readonly string[]).includes(c.kind) && findCli(c.kind as AgentCliKind));
    if (!mine.length) {
      throw new Error(
        say(
          "已接入的都是桌面应用，直接在应用里让它们处理任务；要自动领取，需要安装 codex、claude 或 agy 命令行。",
          "What is connected here are apps: ask them in the app to work on the tasks. To pick up tasks by itself takes the codex, claude or agy command line.",
        ),
      );
    }
    const wanted = readArg(args, "--space");
    const space = wanted ? mine.flatMap((c) => c.spaces).find((s) => s.id === wanted || s.name === wanted) : undefined;
    if (wanted && !space) throw new Error(say(`没有接入名为「${wanted}」的空间。`, `Not connected to a space named "${wanted}".`));
    const projectOf = await chooseProject({ home, cwd: process.cwd(), repo: readArg(args, "--repo"), space: space?.id, interactive: !!process.stdin.isTTY });
    console.log(say(`在 ${projectOf("")} 里干活（换项目：加 --repo <路径>）`, `Working in ${projectOf("")} (another project: --repo <path>)`));
    const findRepository = repositoryFinder(home, [projectOf("")]);
    for (const c of mine) configs.push({ baseUrl: c.baseUrl, agentToken: c.token, kind: c.kind, repoDir: projectOf(""), repoOf: projectOf, findRepository });
  } else if (configPath) {
    const parsed = JSON.parse(fs.readFileSync(path.resolve(configPath), "utf8")) as RunnerConfigFile;
    const defaultUrl = parsed.baseUrl ?? process.env.NOOTION_URL;
    if (!defaultUrl) throw new Error("baseUrl is required in config file or NOOTION_URL.");
    for (const entry of parsed.agents) {
      configs.push({
        baseUrl: defaultUrl,
        agentToken: entry.token,
        name: entry.name,
        kind: entry.kind,
        role: entry.role,
        capabilities: entry.capabilities,
        repoDir: path.resolve(entry.repoDir ?? parsed.repoDir ?? process.cwd()),
        worktreesRoot: parsed.worktreesRoot ? path.resolve(parsed.worktreesRoot) : undefined,
        autoReview: entry.autoReview,
      });
    }
  } else {
    const baseUrl = readArg(args, "--url") ?? process.env.NOOTION_URL;
    const agentToken = readArg(args, "--token") ?? process.env.NOOTION_AGENT_TOKEN;
    const kindRaw = (readArg(args, "--kind") ?? process.env.NOOTION_AGENT_KIND ?? "claude-code") as AgentKind;
    const roleRaw = readArg(args, "--role") as AgentRole | undefined;
    const name = readArg(args, "--name");
    const repoDir = path.resolve(readArg(args, "--repo") ?? process.cwd());
    const worktreesRoot = readArg(args, "--worktrees-dir");
    const caps = readArg(args, "--capabilities")
      ?.split(",")
      .map((s) => s.trim())
      .filter(Boolean);

    if (!baseUrl || !agentToken) {
      throw new Error("Missing --url (or NOOTION_URL) and --token (or NOOTION_AGENT_TOKEN). Pass --help for usage.");
    }
    if (!(AGENT_KINDS as readonly string[]).includes(kindRaw)) {
      throw new Error(`Invalid --kind "${kindRaw}". Expected one of: ${AGENT_KINDS.join(", ")}`);
    }
    if (roleRaw && !(AGENT_ROLES as readonly string[]).includes(roleRaw)) {
      throw new Error(`Invalid --role "${roleRaw}". Expected one of: ${AGENT_ROLES.join(", ")}`);
    }

    configs.push({
      baseUrl,
      agentToken,
      name,
      kind: kindRaw,
      role: roleRaw,
      capabilities: caps,
      repoDir,
      worktreesRoot: worktreesRoot ? path.resolve(worktreesRoot) : undefined,
    });
  }

  const runners = configs.map((c) => new AgentRunner(c));
  await Promise.all(runners.map((r) => r.start()));

  const shutdown = async () => {
    await Promise.all(runners.map((r) => r.stop()));
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

main().catch((err) => {
  console.error((err as Error).message);
  process.exit(1);
});
