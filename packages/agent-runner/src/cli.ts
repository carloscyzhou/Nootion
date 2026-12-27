#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { AGENT_KINDS, AGENT_ROLES, type AgentKind, type AgentRole } from "@nootion/shared";
import { detectAvailableClis } from "./adapters.js";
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
    console.log(JSON.stringify({ availableClis: clis }, null, 2));
    return;
  }

  if (args.includes("--help") || args.includes("-h")) {
    console.log(`Usage:
  nootion-runner --url <https://nootion.example.com> --token <nta_...> --kind <codex|claude-code|antigravity> --repo </path/to/repo> [--name <name>] [--role <worker|reviewer|lead>] [--capabilities <a,b>]
  nootion-runner --config <runner.json>
  nootion-runner --detect`);
    return;
  }

  const configPath = readArg(args, "--config");
  const configs: AgentRunnerConfig[] = [];

  if (configPath) {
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
