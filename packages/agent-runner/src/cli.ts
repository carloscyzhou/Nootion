#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { connectComputer, runnerCommand, savedConnections } from "./connect.js";
import { chooseProject, repositoryFinder } from "./projects.js";
import { say } from "./say.js";
import { installService, runningInBackground, startProcess, stopService, trimLog, watch, type Kept } from "./service.js";
import { AGENT_CLI_KINDS, agentKindOf, isBuiltInCli, type AgentKind } from "@nootion/shared";
import { detectAvailableClis, findCli, ownClis, saveOwnCli } from "./clis.js";
import { Fleet } from "./fleet.js";
import { AgentRunner, type AgentRunnerConfig } from "./runner.js";

interface RunnerConfigFile {
  baseUrl?: string;
  repoDir?: string;
  worktreesRoot?: string;
  agents: {
    token: string;
    name?: string;
    kind: AgentKind;
    capabilities?: string[];
    repoDir?: string;
    autoReview?: boolean;
  }[];
}

function readArg(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  return idx !== -1 && idx + 1 < args.length ? args[idx + 1] : undefined;
}

/** What the terminal is told about what starts the runner again. */
const keptText = (how: Kept) =>
  how === "boot"
    ? say("已在后台运行，开机自动启动，意外退出会自动拉起。", "Running in the background, also after a restart of the computer or a crash.")
    : how === "login"
      ? say("已在后台运行，登录后自动启动，意外退出会自动拉起。", "Running in the background, also after you log in again or after a crash.")
      : `${say("已在后台运行，意外退出会自动拉起；这台电脑没有可用的自启方式，重启后需要再运行一次：", "Running in the background, also after a crash. This computer offers nothing to start it by itself: after a restart, run:")}\n  ${runnerCommand()} start`;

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
    const kinds = readArg(args, "--kind")
      ?.split(",")
      .map((k) => k.trim());
    const known = [...AGENT_CLI_KINDS, ...Object.keys(ownClis())];
    const wrong = kinds?.filter((k) => !known.includes(k));
    if (wrong?.length) throw new Error(`Invalid --kind "${wrong.join(", ")}". Expected one or more of: ${known.join(", ")}`);
    const clis =
      kinds &&
      detectAvailableClis()
        .map((c) => c.kind)
        .filter((k) => kinds.includes(k));
    await connectComputer({ baseUrl: url, code, clis, name: readArg(args, "--name") });
    // From here on they are there for every project: they work in the background, also after a restart.
    const how = args.includes("--no-service") ? null : installService(os.homedir());
    console.log("");
    if (how) {
      console.log(keptText(how));
      console.log(say(`运行记录：${path.join(os.homedir(), ".nootion", "runner.log")}`, `Log: ${path.join(os.homedir(), ".nootion", "runner.log")}`));
      console.log(say(`停止并取消自启：${runnerCommand()} stop`, `To stop it for good: ${runnerCommand()} stop`));
    } else {
      console.log(say("要让它们领取任务，运行：", "To have them pick up tasks, run:"));
      console.log(`  ${runnerCommand()}`);
    }
    return;
  }

  // A command line this runner doesn't know: what to run is told here, on the computer itself.
  if (args[0] === "add") {
    const [, name = "", command, ...rest] = args;
    const kind = agentKindOf(name);
    if (!kind || !command || !rest.some((a) => a.includes("{prompt}"))) {
      throw new Error(
        `Usage: ${runnerCommand()} add <name> <command> <arguments, with {prompt} where the task goes>\n  e.g. ${runnerCommand()} add aider aider --yes-always --message {prompt}`,
      );
    }
    if (isBuiltInCli(kind)) throw new Error(say(`${name} 已内置，不用添加。`, `${name} is known already: nothing to add.`));
    saveOwnCli(kind, { command, args: rest });
    console.log(
      findCli(kind)
        ? say(
            "已添加：后台运行的 runner 一分钟内会接入它。它按你写的参数运行，能做什么由这些参数决定。",
            "Added: the runner in the background connects it within a minute. It runs with the arguments you gave, which decide what it may do.",
          )
        : say(`已保存，但这台电脑上没有找到 ${command}。`, `Saved, but ${command} wasn't found on this computer.`),
    );
    return;
  }

  if (args[0] === "stop") {
    stopService(os.homedir());
    console.log(say("已停止。", "Stopped."));
    return;
  }

  if (args[0] === "start") {
    console.log(keptText(installService(os.homedir())));
    return;
  }

  // What cron and Windows call: it runs, whatever happened to it.
  if (args[0] === "ensure") {
    trimLog(os.homedir());
    startProcess(os.homedir());
    return;
  }

  if (args[0] === "status") {
    const log = path.join(os.homedir(), ".nootion", "runner.log");
    console.log(runningInBackground(os.homedir()) ? say("正在后台运行。", "Running in the background.") : say("没有在运行。", "Not running."));
    if (fs.existsSync(log)) console.log(`${log}\n${fs.readFileSync(log, "utf8").trimEnd().split("\n").slice(-20).join("\n")}`);
    return;
  }

  if (args.includes("--watch")) {
    watch(os.homedir());
    return;
  }

  if (args.includes("--help") || args.includes("-h")) {
    console.log(`Usage:
  node ~/.nootion/runner.mjs start | stop | status   (in the background, with the agents of this computer)
  node ~/.nootion/runner.mjs add <name> <command> <arguments with {prompt}>   (a command line not listed below)
  node ~/.nootion/runner.mjs [--repo </path/to/repo> [--space <name>]] [--kind <kind>]   (agents connected with the command shown in Nootion)
  nootion-runner --url <https://nootion.example.com> --token <nta_...> --kind <${AGENT_CLI_KINDS.join("|")}> --repo </path/to/repo> [--name <name>] [--capabilities <a,b>]
  nootion-runner --config <runner.json>
  nootion-runner --detect`);
    return;
  }

  const configPath = readArg(args, "--config");
  const configs: AgentRunnerConfig[] = [];
  let fleet: Fleet | null = null;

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
    // The agents of this computer, connected from Nootion.
    const kind = readArg(args, "--kind");
    const home = os.homedir();
    const wanted = readArg(args, "--space");
    const space = wanted ? saved.flatMap((c) => c.spaces).find((s) => s.id === wanted || s.name === wanted) : undefined;
    if (wanted && !space) throw new Error(say(`没有接入名为「${wanted}」的空间。`, `Not connected to a space named "${wanted}".`));
    const projectOf = chooseProject({ home, repo: readArg(args, "--repo"), space: space?.id });
    const findRepository = repositoryFinder(home, [projectOf("")]);
    fleet = new Fleet({
      home,
      background,
      ...(kind ? { only: (c) => c.kind === kind } : {}),
      configOf: () => ({ repoDir: projectOf(""), repoOf: projectOf, findRepository }),
    });
    // In the background, one may still be installed.
    if (!background && !fleet.present().length) {
      throw new Error(
        say(
          "没有找到已接入的命令行，请安装后在 Nootion 里重新接入。",
          "None of the command lines connected here was found: install one, then connect it again from Nootion.",
        ),
      );
    }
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
    configs.push({
      baseUrl,
      agentToken,
      name,
      kind: kindRaw,
      capabilities: caps,
      repoDir,
      worktreesRoot: worktreesRoot ? path.resolve(worktreesRoot) : undefined,
    });
  }

  const runners = configs.map((config) => new AgentRunner(config));
  const shutdown = async () => {
    await Promise.all([fleet?.stop(), ...runners.map((r) => r.stop())]);
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
  await Promise.all([fleet?.start(), ...runners.map((r) => r.start())]);
}

main().catch((err) => {
  console.error((err as Error).message);
  process.exit(1);
});
