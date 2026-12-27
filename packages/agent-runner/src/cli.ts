#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { connectComputer, runnerCommand, savedConnections } from "./connect.js";
import { chooseProject, repositoryFinder } from "./projects.js";
import { say } from "./say.js";
import { installService, runningInBackground, stopService } from "./service.js";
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
    console.log(JSON.stringify({ availableClis: clis }, null, 2));
    return;
  }

  if (args[0] === "connect") {
    const url = readArg(args, "--url");
    const code = readArg(args, "--code");
    if (!url || !code) throw new Error("Missing --url or --code: copy the whole command shown in Nootion.");
    await connectComputer({ baseUrl: url, code });
    // From here on they are there for every project: they work in the background, also after a restart.
    const how = args.includes("--no-service") ? null : installService(os.homedir());
    console.log("");
    if (how) {
      console.log(
        how === "login"
          ? say("已在后台运行，登录后自动启动。", "Running in the background, also after you log in again.")
          : say("已在后台运行，重启电脑后需要再运行一次：", "Running in the background. After a restart of the computer, run:"),
      );
      if (how !== "login") console.log(`  ${runnerCommand()} start`);
      console.log(say(`停止并取消自启：${runnerCommand()} stop`, `To stop it for good: ${runnerCommand()} stop`));
    } else {
      console.log(say("要让它们领取任务，运行：", "To have them pick up tasks, run:"));
      console.log(`  ${runnerCommand()}`);
    }
    return;
  }

  if (args[0] === "stop") {
    stopService(os.homedir());
    console.log(say("已停止。", "Stopped."));
    return;
  }

  if (args[0] === "start") {
    installService(os.homedir());
    console.log(say("已在后台运行。", "Running in the background."));
    return;
  }

  if (args.includes("--help") || args.includes("-h")) {
    console.log(`Usage:
  node ~/.nootion/runner.mjs start | stop   (in the background, with the agents of this computer)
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
    // One runner per computer: two would do the same work.
    const background = args.includes("--background");
    if (!background && runningInBackground(os.homedir())) {
      if (readArg(args, "--repo")) stopService(os.homedir());
      else {
        console.log(say(`已经在后台运行。停止：${runnerCommand()} stop`, `Already running in the background. To stop it: ${runnerCommand()} stop`));
        return;
      }
    }
    // The agents of this computer, connected from Nootion: those with a command line work by themselves.
    const kind = readArg(args, "--kind");
    const home = os.homedir();
    const mine = saved.filter((c) => (!kind || c.kind === kind) && (AGENT_CLI_KINDS as readonly string[]).includes(c.kind) && findCli(c.kind as AgentCliKind));
    if (!mine.length) {
      throw new Error(
        say(
          "没有找到已接入的 codex、claude 或 agy 命令行，请安装后在 Nootion 里重新接入。",
          "None of the codex, claude and agy command lines connected here was found: install one, then connect it again from Nootion.",
        ),
      );
    }
    const wanted = readArg(args, "--space");
    const space = wanted ? mine.flatMap((c) => c.spaces).find((s) => s.id === wanted || s.name === wanted) : undefined;
    if (wanted && !space) throw new Error(say(`没有接入名为「${wanted}」的空间。`, `Not connected to a space named "${wanted}".`));
    const projectOf = chooseProject({ home, repo: readArg(args, "--repo"), space: space?.id });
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

  const runners: AgentRunner[] = [];
  const start = async (config: AgentRunnerConfig) => {
    for (;;) {
      const runner = new AgentRunner(config);
      try {
        await runner.start();
        runners.push(runner);
        return;
      } catch (err) {
        await runner.stop();
        if (!args.includes("--background")) throw err;
        // Disconnected in Nootion: nothing to wait for. Otherwise the network, or Nootion, isn't there yet.
        console.error((err as Error).message);
        if ((err as { status?: number }).status === 401) return;
        await new Promise((r) => setTimeout(r, 30_000));
      }
    }
  };

  const shutdown = async () => {
    await Promise.all(runners.map((r) => r.stop()));
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
  await Promise.all(configs.map(start));
}

main().catch((err) => {
  console.error((err as Error).message);
  process.exit(1);
});
