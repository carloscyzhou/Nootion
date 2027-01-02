#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { connectComputer, runnerCommand, savedConnections } from "./connect.js";
import { bindPersonalRunner, claimPersonalRunner, readControlConfig } from "./control.js";
import { chooseProject, currentWorkDir, explicitSpaceProject, repositoryFinder, savedReposDir, saveReposDir } from "./projects.js";
import { say } from "./say.js";
import { installService, runningInBackground, startProcess, stopService, trimLog, watch, type Kept, type ServiceProfile } from "./service.js";
import { AGENT_CLI_KINDS, agentKindOf, isBuiltInCli, type AgentKind } from "@nootion/shared";
import {
  cliEnvForAccount,
  cleanupDuplicateLocalAccounts,
  deleteAccount,
  getAccount,
  listAccounts,
  loginAccount,
  probeAntigravityAccount,
  replayLoopbackCallback,
  restoreEnabledAccounts,
  serviceProfileForAccount,
  startAccount,
  stopAccount,
  syncLocalAccounts,
  updateAccount,
  type LocalRunnerAccount,
} from "./accounts.js";
import { accountOf } from "./account.js";
import { detectAvailableClis, findCli, isolatedCliSpawnEnv, ownClis, saveOwnCli } from "./clis.js";
import { Fleet } from "./fleet.js";
import { acquireInstanceLock, formatLockConflictMessage, isInstanceLockLive, readInstanceLock } from "./lock.js";
import { checkCliGate } from "./cli-gate.js";
import { enableImmediateLogs, runnerLogPath } from "./log.js";
import { defaultDataDir, ensureProfileDirs, findProfile, listProfiles, pruneAccountProfiles, serviceProfileForUser, type RunnerProfile } from "./profile.js";
import { AgentRunner, type AgentRunnerConfig } from "./runner.js";
import { checkAndStageRunnerUpdate, installedRunnerPath, sha256File } from "./self-update.js";
import { detectGuiSession } from "./session.js";
import { codexArchiveFiles, sessionUsage } from "./session-archives.js";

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
const keptText = (how: Kept, serviceId?: string) => {
  const suffix = serviceId ? ` --profile ${serviceId}` : "";
  return how === "boot"
    ? say("已在后台运行，开机自动启动，意外退出会自动拉起。", "Running in the background, also after a restart of the computer or a crash.")
    : how === "login"
      ? say("已在后台运行，登录后自动启动，意外退出会自动拉起。", "Running in the background, also after you log in again or after a crash.")
      : `${say("已在后台运行，意外退出会自动拉起；这台电脑没有可用的自启方式，重启后需要再运行一次：", "Running in the background, also after a crash. This computer offers nothing to start it by itself: after a restart, run:")}\n  ${runnerCommand()} start${suffix}`;
};

function warnIfNotGuiSession(home: string) {
  const session = detectGuiSession({ home });
  if (session.guiAvailable) return;
  console.warn(
    say(
      `⚠️ ${session.hint}（${session.reason}）\n   登录/额度探测将自动降级为 unknown，不会阻塞任务；但若 CLI 凭据存于钥匙串，请在远程桌面/本地 GUI 终端重新执行 start。`,
      `⚠️ ${session.hint} (${session.reason})\n   Login/quota probes will report unknown without blocking tasks; if CLI credentials live in Keychain, restart from Remote Desktop / local GUI Terminal.`,
    ),
  );
}

function resolveTargetProfile(
  home: string,
  profileArg?: string,
  accountArg?: string,
): {
  dataDir: string;
  defaultRepoDir: string;
  service?: ServiceProfile;
  profileId?: string;
  profile?: RunnerProfile;
  managedAccount?: LocalRunnerAccount;
} {
  if (accountArg) {
    const acct = getAccount(home, accountArg);
    if (!acct) throw new Error(say(`未找到本地账号「${accountArg}」。`, `Local runner account "${accountArg}" not found.`));
    return {
      dataDir: acct.dataDir,
      defaultRepoDir: acct.defaultRepoDir,
      profileId: acct.serviceId,
      service: serviceProfileForAccount(acct),
      managedAccount: acct,
    };
  }
  if (!profileArg) return { dataDir: defaultDataDir(home), defaultRepoDir: path.join(home, "Nootion") };
  const found = findProfile(home, profileArg);
  if (found) {
    const normalized: RunnerProfile = found.serviceId && !found.cliConfigDir ? { ...found, cliConfigDir: path.join(found.dataDir, "cli-home") } : found;
    return {
      dataDir: normalized.dataDir,
      defaultRepoDir: normalized.defaultRepoDir,
      profileId: normalized.profileId,
      profile: normalized,
      service: serviceProfileForUser(normalized),
    };
  }
  const dataDir = path.join(defaultDataDir(home), "users", profileArg);
  const fallbackProfile: RunnerProfile = {
    profileId: profileArg,
    ownerUserId: "",
    ownerName: "",
    baseUrl: "",
    dataDir,
    cliConfigDir: path.join(dataDir, "cli-home"),
    defaultRepoDir: path.join(home, "Nootion", "users", profileArg),
    serviceId: profileArg,
    updatedAt: new Date().toISOString(),
  };
  return {
    dataDir,
    defaultRepoDir: fallbackProfile.defaultRepoDir,
    profileId: profileArg,
    profile: fallbackProfile,
    service: serviceProfileForUser(fallbackProfile),
  };
}

async function main() {
  enableImmediateLogs();
  const args = process.argv.slice(2);
  const home = os.homedir();
  const profileArg = readArg(args, "--profile") ?? readArg(args, "--user") ?? process.env.NOOTION_PROFILE;
  const accountArg = readArg(args, "--account") ?? process.env.NOOTION_ACCOUNT_ID;
  const takeover = args.includes("--takeover") || args.includes("--replace");

  if (args.includes("--detect")) {
    const clis = detectAvailableClis(home);
    const session = detectGuiSession({ home });
    console.log(JSON.stringify({ availableClis: clis, session }, null, 2));
    return;
  }

  if (args[0] === "sessions" && !args.includes("--help")) {
    const target = resolveTargetProfile(home, profileArg, accountArg);
    const account = target.managedAccount;
    const cliHome = account?.environment === "host" ? undefined : account?.cliConfigDir ?? target.profile?.cliConfigDir;
    const codex = cliHome ? path.join(cliHome, ".codex") : (process.env.CODEX_HOME || path.join(home, ".codex"));
    const claude = cliHome ? path.join(cliHome, ".claude") : (process.env.CLAUDE_CONFIG_DIR || path.join(home, ".claude"));
    const archive = path.join(codex, "archived_sessions");
    if (args[1] === "inspect") {
      const usage = {
        codex: { sessions: sessionUsage(path.join(codex, "sessions")), archive: sessionUsage(archive) },
        claude: { projects: sessionUsage(path.join(claude, "projects")) },
      };
      console.log(JSON.stringify(usage, null, 2));
      if (account?.kind === "codex" && account.environment !== "host") {
        console.table(codexArchiveFiles(archive).map(({ name, bytes }) => ({ name, bytes })));
      }
      return;
    }
    if (args[1] !== "clean") throw new Error(say("请使用 sessions inspect 或 sessions clean。", "Use sessions inspect or sessions clean."));
    if (account?.kind !== "codex" || account.environment === "host") {
      throw new Error(say("清理需指定隔离的 Codex 本地账号。", "Choose an isolated local Codex account for cleanup."));
    }
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      throw new Error(say("请在终端中确认清理。", "Run cleanup from an interactive terminal to confirm."));
    }
    if (fs.realpathSync(archive) !== path.join(fs.realpathSync(account.cliConfigDir), ".codex", "archived_sessions")) {
      throw new Error(say("无法确认存档目录属于该账号。", "Cannot verify that the archive belongs to this account."));
    }
    const selected = codexArchiveFiles(archive).find(({ name }) => name === args[2]);
    if (!selected) throw new Error(say("请从 sessions inspect 选择一份可清理的存档。", "Choose an eligible file from sessions inspect."));
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    try {
      const confirmed = await prompt.question(say(
        `将永久删除 ${selected.name}（${selected.bytes} 字节）。输入完整文件名确认：`,
        `Permanently delete ${selected.name} (${selected.bytes} bytes). Enter the full filename to confirm: `,
      ));
      if (confirmed !== selected.name) return;
    } finally {
      prompt.close();
    }
    const lock = await acquireInstanceLock({ dataDir: account.dataDir, userId: account.accountId });
    if (!lock.acquired) throw new Error(say("账号仍在运行，请先停止。", "Stop the account before cleaning its archive."));
    try {
      const commands = execFileSync("ps", ["-A", "-o", "comm="], { encoding: "utf8" });
      if (commands.split("\n").some((command) => /(?:^|[/\s])codex(?:[-.][^/\s]+)?$/i.test(command.trim()))) {
        throw new Error(say("检测到 Codex 进程。退出后再清理。", "A Codex process is active. Close it before cleanup."));
      }
      const current = codexArchiveFiles(archive).find(({ name }) => name === selected.name);
      if (!current || current.inode !== selected.inode || current.device !== selected.device || current.updatedAt !== selected.updatedAt
          || fs.realpathSync(archive) !== path.join(fs.realpathSync(account.cliConfigDir), ".codex", "archived_sessions")) {
        throw new Error(say("存档在确认后发生变化。", "The archive changed after confirmation."));
      }
      fs.unlinkSync(path.join(archive, selected.name));
      console.log(say(`已删除 ${selected.name}`, `Deleted ${selected.name}`));
    } finally {
      await lock.release();
    }
    return;
  }

  if (args[0] === "bind") {
    const url = readArg(args, "--url");
    const code = readArg(args, "--code");
    if (!url || !code) throw new Error("Missing --url or --code: copy the bind command shown in Nootion.");
    warnIfNotGuiSession(home);
    const { config, profile } = await bindPersonalRunner({
      baseUrl: url,
      code,
      home,
      profile: profileArg,
      name: readArg(args, "--name"),
    });
    const serviceProfile = serviceProfileForUser(profile);
    const logPath = path.join(profile.dataDir, "runner.log");
    const suffix = profile.serviceId ? ` --profile ${profile.serviceId}` : "";
    const how = args.includes("--no-service") ? null : installService(home, serviceProfile);
    console.log(
      say(
        `✓ 已将个人 Runner「${config.name}」绑定到账号 ${config.ownerName || config.ownerUserId}（严格个人私有，绝不共享）。`,
        `✓ Bound personal runner "${config.name}" to ${config.ownerName || config.ownerUserId} (strictly private).`,
      ),
    );
    if (how) {
      console.log(keptText(how, profile.serviceId));
      console.log(say(`运行记录：${logPath}`, `Log: ${logPath}`));
      console.log(say(`停止并取消自启：${runnerCommand()} stop${suffix}`, `To stop it for good: ${runnerCommand()} stop${suffix}`));
    } else {
      console.log(say("在前台运行守护进程：", "To run in the foreground:"));
      console.log(`  ${runnerCommand()}${suffix}`);
    }
    return;
  }

  if (args[0] === "connect") {
    const url = readArg(args, "--url");
    const code = readArg(args, "--code");
    if (!url || !code) throw new Error("Missing --url or --code: copy the whole command shown in Nootion.");
    warnIfNotGuiSession(home);
    const kinds = readArg(args, "--kind")
      ?.split(",")
      .map((k) => k.trim());
    const known = [...AGENT_CLI_KINDS, ...Object.keys(ownClis(home))];
    const wrong = kinds?.filter((k) => !known.includes(k));
    if (wrong?.length) throw new Error(`Invalid --kind "${wrong.join(", ")}". Expected one or more of: ${known.join(", ")}`);
    const clis =
      kinds &&
      detectAvailableClis(home)
        .map((c) => c.kind)
        .filter((k) => kinds.includes(k));
    pruneAccountProfiles(home);
    const localSubAccounts = profileArg
      ? []
      : listAccounts(home)
          .filter((a) => a.enabled)
          .map((a) => {
            const env = cliEnvForAccount(a);
            let fp = a.fingerprint || accountOf(a.kind, home, env) || undefined;
            if (!fp && a.kind === "antigravity") {
              const probed = probeAntigravityAccount(home, a.cliConfigDir, isolatedCliSpawnEnv("antigravity", home, { ...process.env, ...env }));
              if (probed?.fingerprint) {
                fp = probed.fingerprint;
                updateAccount(home, a.accountId, { fingerprint: probed.fingerprint, maskedHandle: probed.label });
              }
            }
            // Only include sub-accounts that have a real local login or an existing connection.
            const hasLogin = Boolean(fp || savedConnections(home, a.dataDir).length > 0);
            return hasLogin
              ? { accountId: a.accountId, kind: a.kind, label: a.label, dataDir: a.dataDir, serviceId: a.serviceId, fingerprint: fp }
              : null;
          })
          .filter((x): x is NonNullable<typeof x> => Boolean(x));
    let resolvedProfile: RunnerProfile | null = null;
    const connected = await connectComputer({
      baseUrl: url,
      code,
      home,
      profile: profileArg,
      clis,
      name: readArg(args, "--name"),
      resolveFingerprint: (kind) =>
        kind === "antigravity" ? probeAntigravityAccount(home, home, process.env)?.fingerprint ?? null : null,
      subAccounts: localSubAccounts,
      onSubAccountConnected: (accountId, info) => {
        updateAccount(home, accountId, {
          baseUrl: info.baseUrl,
          ...(info.ownerUserId ? { ownerUserId: info.ownerUserId } : {}),
          ...(info.ownerName ? { ownerName: info.ownerName } : {}),
        });
      },
      onProfile: (p) => (resolvedProfile = p),
    });
    const prof = resolvedProfile as RunnerProfile | null;
    if (connected.length > 0) {
      const claimDir = prof?.dataDir ?? defaultDataDir(home);
      if (!readControlConfig(home, claimDir)) {
        await claimPersonalRunner({
          home,
          dataDir: claimDir,
          connections: connected,
          ownerUserId: prof?.ownerUserId || undefined,
          name: readArg(args, "--name"),
        }).catch(() => {});
      }
    }
    if (connected[0] && !prof?.serviceId) {
      const imported = await syncLocalAccounts(home, {
        baseUrl: connected[0].baseUrl,
        token: connected[0].token,
        reconcile: false,
      });
      if (imported.removedDuplicates.length > 0) {
        console.log(say(`已自动清理 ${imported.removedDuplicates.length} 个重复本地账号（${imported.removedDuplicates.join("、")}）。`, `Cleaned up ${imported.removedDuplicates.length} duplicate local account(s) (${imported.removedDuplicates.join(", ")}).`));
      }
      if (imported.synced > 0) {
        console.log(say(`已自动同步 ${imported.synced} 个本地账号到 Nootion。`, `Synced ${imported.synced} local account(s) to Nootion.`));
      }
    }
    const serviceProfile = prof ? serviceProfileForUser(prof) : undefined;
    const logPath = path.join(prof?.dataDir ?? defaultDataDir(home), "runner.log");
    const suffix = prof?.serviceId ? ` --profile ${prof.serviceId}` : "";
    // From here on they are there for every project: they work in the background, also after a restart.
    const how = args.includes("--no-service") ? null : installService(home, serviceProfile);
    if (!args.includes("--no-service") && !prof?.serviceId) {
      const restored = restoreEnabledAccounts(home, {
        isRunning: (h, p, a) => savedConnections(h, a.dataDir).length === 0 || runningInBackground(h, p),
      });
      if (restored.restored.length > 0) {
        console.log(say(`已恢复 ${restored.restored.length} 个已接入本地账号的后台运行。`, `Restored ${restored.restored.length} connected local account(s).`));
      }
    }
    console.log("");
    if (prof?.serviceId) {
      console.log(say(`已为 Nootion 用户「${prof.ownerName || prof.ownerUserId}」创建独立隔离配置：${prof.dataDir}`, `Created isolated profile for Nootion user "${prof.ownerName || prof.ownerUserId}": ${prof.dataDir}`));
    }
    if (how) {
      console.log(keptText(how, prof?.serviceId));
      console.log(say(`运行记录：${logPath}`, `Log: ${logPath}`));
      console.log(say(`停止并取消自启：${runnerCommand()} stop${suffix}`, `To stop it for good: ${runnerCommand()} stop${suffix}`));
    } else {
      console.log(say("要让它们领取任务，运行：", "To have them pick up tasks, run:"));
      console.log(`  ${runnerCommand()}${suffix}`);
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
    saveOwnCli(kind, { command, args: rest }, home);
    console.log(
      findCli(kind, home)
        ? say(
            "已添加：后台运行的 runner 一分钟内会接入它。它按你写的参数运行，能做什么由这些参数决定。",
            "Added: the runner in the background connects it within a minute. It runs with the arguments you gave, which decide what it may do.",
          )
        : say(`已保存，但这台电脑上没有找到 ${command}。`, `Saved, but ${command} wasn't found on this computer.`),
    );
    return;
  }

  if (args[0] === "accounts") {
    const sub = args[1] ?? "list";
    if (sub === "list") {
      const accounts = listAccounts(home);
      if (!accounts.length) {
        console.log(say("尚未添加多账号配置。用 `accounts login --kind <cli> --label <名称>` 登录新账号。", "No managed accounts yet. Use `accounts login --kind <cli> --label <name>` to add one."));
        return;
      }
      for (const a of accounts) {
        const lock = readInstanceLock(a.dataDir);
        const running = runningInBackground(home, serviceProfileForAccount(a));
        console.log(
          `${a.accountId}\tkind=${a.kind}\tlabel=${a.label}\tenabled=${a.enabled}\t${running ? "running" : "stopped"}${lock ? `\tpid=${lock.pid}` : ""}${a.maskedHandle ? `\thandle=${a.maskedHandle}` : ""}\tdir=${a.dataDir}`,
        );
      }
      return;
    }
    if (sub === "login") {
      const kindRaw = readArg(args, "--kind");
      if (!kindRaw) throw new Error("Missing --kind <cli> (e.g. claude-code, antigravity, gemini-cli).");
      const kind = agentKindOf(kindRaw);
      if (!kind) throw new Error(`Invalid --kind "${kindRaw}".`);
      warnIfNotGuiSession(home);
      const id = readArg(args, "--id");
      const label = readArg(args, "--label");
      const res = await loginAccount(home, { kind, accountId: id, label });
      if (!res.loginOk) {
        throw new Error(say(`CLI 官方登录未完成（退出码 ${res.status ?? "unknown"}）${res.error ? `：${res.error}` : ""}`, `Official CLI login did not succeed (exit ${res.status ?? "unknown"})${res.error ? `: ${res.error}` : ""}`));
      }
      const url = readArg(args, "--url");
      const code = readArg(args, "--code");
      const autoStart = args.includes("--start");
      if (url && code) {
        try {
          const connected = await connectComputer({
            baseUrl: url,
            code,
            home,
            dataDir: res.account.dataDir,
            profile: res.account.serviceId,
            env: cliEnvForAccount(res.account),
            accountFingerprint: res.account.fingerprint,
            clis: [kind],
            name: readArg(args, "--name") ?? res.account.label,
          });
          const first = connected[0];
          if (first) {
            updateAccount(home, res.account.accountId, {
              baseUrl: first.baseUrl,
              ownerUserId: first.ownerUserId,
              ownerName: first.ownerName,
            });
          }
        } catch (err) {
          console.error(
            say(
              `本地账号「${res.account.accountId}」已登录成功，但接入 Nootion 失败：${(err as Error).message}\n无需重新登录，在 Nootion 获取新连接码后运行：\n  ${runnerCommand()} accounts connect ${res.account.accountId} --url ${url} --code <新连接码> && ${runnerCommand()} accounts start ${res.account.accountId}`,
              `Local account "${res.account.accountId}" signed in, but connecting to Nootion failed: ${(err as Error).message}\nNo need to sign in again — get a fresh code in Nootion and run:\n  ${runnerCommand()} accounts connect ${res.account.accountId} --url ${url} --code <NEW_CODE> && ${runnerCommand()} accounts start ${res.account.accountId}`,
            ),
          );
          process.exit(1);
        }
      }
      console.log(
        res.deduplicated
          ? say(
              `检测到同一账号已存在，已复用并更新账号「${res.account.accountId}」（${res.account.kind}，隔离目录 ${res.account.dataDir}）。`,
              `Same account already exists; reused and updated "${res.account.accountId}" (${res.account.kind}, isolated dir ${res.account.dataDir}).`,
            )
          : say(
              `已登录账号「${res.account.accountId}」（${res.account.kind}，隔离目录 ${res.account.dataDir}）。`,
              `Logged in account "${res.account.accountId}" (${res.account.kind}, isolated dir ${res.account.dataDir}).`,
            ),
      );
      if (autoStart) {
        const { account, kept } = startAccount(home, res.account.accountId, { requireConnected: true });
        console.log(say(`已启动账号「${account.accountId}」。`, `Started account "${account.accountId}".`));
        console.log(keptText(kept, account.serviceId));
      }
      return;
    }
    if (sub === "connect") {
      const id = args[2];
      const url = readArg(args, "--url");
      const code = readArg(args, "--code");
      if (!id || !url || !code) throw new Error("Usage: accounts connect <accountId> --url <url> --code <code> [--name <name>]");
      const account = getAccount(home, id);
      if (!account) throw new Error(say(`未找到本地账号「${id}」。`, `Local runner account "${id}" not found.`));
      const connected = await connectComputer({
        baseUrl: url,
        code,
        home,
        dataDir: account.dataDir,
        profile: account.serviceId,
        env: cliEnvForAccount(account),
        accountFingerprint: account.fingerprint,
        clis: [account.kind],
        name: readArg(args, "--name") ?? account.label,
      });
      const first = connected[0];
      if (first) {
        updateAccount(home, account.accountId, {
          baseUrl: first.baseUrl,
          ownerUserId: first.ownerUserId,
          ownerName: first.ownerName,
        });
      }
      console.log(say(`已将账号「${account.accountId}」接入 Nootion。`, `Connected account "${account.accountId}" to Nootion.`));
      return;
    }
    if (sub === "start") {
      const id = args[2];
      if (!id) throw new Error("Usage: accounts start <accountId>");
      warnIfNotGuiSession(home);
      const { account, kept } = startAccount(home, id, { requireConnected: true });
      console.log(say(`已启动账号「${account.accountId}」。`, `Started account "${account.accountId}".`));
      console.log(keptText(kept, account.serviceId));
      return;
    }
    if (sub === "stop") {
      const id = args[2];
      if (!id) throw new Error("Usage: accounts stop <accountId>");
      const account = stopAccount(home, id);
      console.log(say(`已停止账号「${account.accountId}」（其他账号不受影响）。`, `Stopped account "${account.accountId}" (other accounts unaffected).`));
      return;
    }
    if (sub === "delete") {
      const id = args[2];
      if (!id) throw new Error("Usage: accounts delete <accountId> [--clear-config]");
      const clearLocalConfig = args.includes("--clear-config");
      const res = deleteAccount(home, id, { clearLocalConfig });
      console.log(
        say(
          `已停止并删除账号「${res.account.accountId}」（本地配置：${res.clearedLocalConfig ? "已清理" : "已保留"}；工作区文件：已保留）。`,
          `Stopped and deleted account "${res.account.accountId}" (local config: ${res.clearedLocalConfig ? "cleared" : "kept"}; workspace files: kept).`,
        ),
      );
      return;
    }
    if (sub === "restore") {
      warnIfNotGuiSession(home);
      const cleaned = cleanupDuplicateLocalAccounts(home);
      const res = restoreEnabledAccounts(home, { requireConnected: true });
      if (cleaned.removed.length) {
        console.log(say(`已自动清理重复账号：${cleaned.removed.join("、")}`, `Cleaned up duplicate account(s): ${cleaned.removed.join(", ")}`));
      }
      console.log(
        say(
          `已恢复 ${res.restored.length} 个账号，跳过已在运行 ${res.skippedRunning.length} 个，未接入 Nootion ${res.skippedUnconnected.length} 个，已停用 ${res.skippedDisabled.length} 个。`,
          `Restored ${res.restored.length} account(s), skipped ${res.skippedRunning.length} already running, ${res.skippedUnconnected.length} unconnected, ${res.skippedDisabled.length} disabled.`,
        ),
      );
      if (res.skippedUnconnected.length) {
        console.log(
          say(
            `未接入账号请先在 Nootion「接入 Agent → 账号与指令」复制登录/接入命令执行：${res.skippedUnconnected.join("、")}`,
            `Connect unconnected account(s) first from Nootion "Connect agents → Accounts & CLI": ${res.skippedUnconnected.join(", ")}`,
          ),
        );
      }
      return;
    }
    if (sub === "callback") {
      const rawUrl = args.slice(2).join(" ").trim();
      if (!rawUrl) throw new Error("Usage: accounts callback '<http://localhost:<port>/...>'");
      const r = await replayLoopbackCallback(rawUrl);
      if (!r.ok) {
        throw new Error(say(`本机回调转发失败：${r.error}`, `Failed to replay local callback: ${r.error}`));
      }
      console.log(say(`已将回调转发到本机登录服务（HTTP ${r.status}）。`, `Replayed OAuth callback to local listener (HTTP ${r.status}).`));
      return;
    }
    throw new Error(`Unknown accounts subcommand "${sub}". Expected: list | login | connect | start | stop | delete | restore | callback`);
  }

  if (args[0] === "profiles") {
    const profiles = listProfiles(home);
    if (!profiles.length) {
      console.log(say("当前为单用户默认目录（~/.nootion）。", "Using default single-user directory (~/.nootion)."));
      return;
    }
    for (const p of profiles) {
      const lock = readInstanceLock(p.dataDir);
      const running = runningInBackground(home, p.serviceId ? { dataDir: p.dataDir, serviceId: p.serviceId } : undefined);
      console.log(
        `${p.profileId}\tuser=${p.ownerName || p.ownerUserId}\t${running ? "running" : "stopped"}${lock ? `\tpid=${lock.pid}` : ""}\tdir=${p.dataDir}`,
      );
    }
    return;
  }

  if (args[0] === "stop") {
    if (args.includes("--all")) {
      stopService(home);
      for (const p of listProfiles(home)) if (p.serviceId) stopService(home, { dataDir: p.dataDir, serviceId: p.serviceId });
      for (const a of listAccounts(home)) stopService(home, serviceProfileForAccount(a));
      console.log(say("已停止所有用户与账号 runner。", "Stopped all user and account runners."));
      return;
    }
    const target = resolveTargetProfile(home, profileArg, accountArg);
    stopService(home, target.service);
    console.log(say("已停止。", "Stopped."));
    return;
  }

  if (args[0] === "start" || (args[0] === "service" && args[1] === "install")) {
    warnIfNotGuiSession(home);
    if (args.includes("--all-accounts")) {
      const res = restoreEnabledAccounts(home);
      console.log(say(`已恢复 ${res.restored.length} 个已启用账号。`, `Restored ${res.restored.length} enabled account(s).`));
      return;
    }
    const target = resolveTargetProfile(home, profileArg, accountArg);
    if (target.profile?.serviceId) ensureProfileDirs(target.profile);
    const liveLock = isInstanceLockLive(target.dataDir);
    const bgRunning = runningInBackground(home, target.service);
    if ((liveLock || bgRunning) && !takeover) {
      const flag = target.managedAccount
        ? `--account ${target.managedAccount.accountId}`
        : target.service?.serviceId
          ? `--profile ${target.service.serviceId}`
          : "";
      if (liveLock) {
        console.log(formatLockConflictMessage(liveLock, flag));
      } else {
        const suffix = flag ? ` ${flag}` : "";
        console.log(say(`已经在后台运行。停止：${runnerCommand()} stop${suffix}（或加 --takeover 接管）`, `Already running in the background. Stop: ${runnerCommand()} stop${suffix} (or pass --takeover)`));
      }
      return;
    }
    if (liveLock && takeover && liveLock.pid !== process.pid) {
      try {
        process.kill(liveLock.pid, "SIGTERM");
      } catch {
        // Already exited.
      }
    }
    console.log(keptText(installService(home, target.service), target.service?.serviceId));
    return;
  }

  // What cron and Windows call: it runs, whatever happened to it.
  if (args[0] === "ensure") {
    const target = resolveTargetProfile(home, profileArg, accountArg);
    trimLog(home, undefined, target.service);
    startProcess(home, target.service);
    return;
  }

  if (args[0] === "update") {
    const target = resolveTargetProfile(home, profileArg, accountArg);
    const baseUrl = readArg(args, "--url") ?? savedConnections(home, target.dataDir)[0]?.baseUrl ?? savedConnections(home)[0]?.baseUrl;
    if (!baseUrl) {
      throw new Error(say("未找到已连接的 Nootion 服务器地址，请加 --url <地址>。", "No connected Nootion server URL found. Pass --url <url>."));
    }
    const runnerPath = installedRunnerPath(home);
    const currentHash = sha256File(runnerPath) ?? "";
    const res = await checkAndStageRunnerUpdate({ baseUrl, runnerPath, startedHash: currentHash });
    console.log(
      res.updated
        ? say(`runner.mjs 已更新至最新版本（${res.nextHash?.slice(0, 8)}），后台服务将在空闲时自动重启生效。`, `Updated runner.mjs (${res.nextHash?.slice(0, 8)}); background services will restart automatically when idle.`)
        : say("runner.mjs 已是最新版本。", "runner.mjs is already up to date."),
    );
    return;
  }

  if (args[0] === "diagnose") {
    const target = resolveTargetProfile(home, profileArg, accountArg);
    const log = runnerLogPath(target.dataDir, home);
    console.log(say(`日志：${log}`, `Log: ${log}`));
    const issues = checkCliGate(home);
    if (!issues.length) console.log(say("各 CLI 的无人值守启动参数通过检查。", "Every built-in CLI passed the unattended launch check."));
    for (const issue of issues) console.log(`${issue.level}\t${issue.kind}\t${issue.message}`);
    if (fs.existsSync(log)) {
      const tail = fs.readFileSync(log, "utf8").trimEnd().split("\n").slice(-12);
      console.log(say("最近日志：", "Recent log:"));
      for (const line of tail) console.log(line.length > 240 ? `${line.slice(0, 240)}…` : line);
    } else {
      console.log(say(`还没有日志文件：${log}`, `No log file yet: ${log}`));
    }
    if (!accountArg && !profileArg) {
      for (const account of listAccounts(home)) {
        console.log(`${account.accountId}\t${runnerLogPath(account.dataDir, home)}`);
      }
    }
    if (issues.some((issue) => issue.level === "error")) process.exitCode = 1;
    return;
  }

  if (args[0] === "status") {
    warnIfNotGuiSession(home);
    const target = resolveTargetProfile(home, profileArg, accountArg);
    const log = runnerLogPath(target.dataDir, home);
    const lock = readInstanceLock(target.dataDir);
    console.log(
      runningInBackground(home, target.service)
        ? say(`正在后台运行${lock ? `（PID ${lock.pid}${lock.port ? `，端口 ${lock.port}` : ""}）` : ""}。`, `Running in the background${lock ? ` (PID ${lock.pid}${lock.port ? `, port ${lock.port}` : ""})` : ""}.`)
        : say("没有在运行。", "Not running."),
    );
    if (fs.existsSync(log)) console.log(`${log}\n${fs.readFileSync(log, "utf8").trimEnd().split("\n").slice(-20).join("\n")}`);
    else console.log(say(`还没有日志文件：${log}`, `No log file yet: ${log}`));
    // Isolated accounts each have their own process and log; the host file never contains Grok or other account lines.
    if (!accountArg && !profileArg) {
      const accounts = listAccounts(home);
      if (accounts.length) {
        console.log("");
        console.log(say("隔离账号各自写自己的日志（主 runner.log 里不会出现它们）：", "Isolated accounts write their own logs (they never appear in the host runner.log):"));
        for (const account of accounts) {
          const accountLog = runnerLogPath(account.dataDir, home);
          const accountLock = readInstanceLock(account.dataDir);
          const running = runningInBackground(home, serviceProfileForAccount(account));
          console.log(
            `${account.accountId}\t${account.kind}\t${running ? "running" : "stopped"}${accountLock ? `\tpid=${accountLock.pid}` : ""}\t${accountLog}`,
          );
        }
      }
    }
    return;
  }

  if (args.includes("--watch")) {
    const target = resolveTargetProfile(home, profileArg, accountArg);
    watch(home, target.service);
    return;
  }

  if (args[0] === "git-credential") {
    if (args[1] !== "get") return;
    const credUrl = process.env.NOOTION_CREDENTIAL_URL?.trim();
    const agentToken = process.env.NOOTION_AGENT_TOKEN?.trim();
    if (!credUrl || !agentToken) return;
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    const fields = new Map<string, string>();
    for (const line of Buffer.concat(chunks).toString("utf8").split(/\r?\n/)) {
      const idx = line.indexOf("=");
      if (idx > 0) fields.set(line.slice(0, idx), line.slice(idx + 1));
    }
    if (fields.get("host") !== "github.com") return;
    const repoPath = fields.get("path")?.replace(/^\/+/, "");
    if (!repoPath) return;
    try {
      const res = await fetch(`${credUrl}?url=${encodeURIComponent(`https://github.com/${repoPath}`)}`, {
        headers: { Authorization: `Bearer ${agentToken}` },
      });
      if (!res.ok) return;
      const data = (await res.json()) as { token?: string | null };
      if (data.token) {
        process.stdout.write(`username=x-access-token\npassword=${data.token}\n`);
      }
    } catch {
      // Fall back to other git credential helpers silently.
    }
    return;
  }

  if (args[0] === "repos-dir") {
    const target = resolveTargetProfile(home, profileArg, accountArg);
    const scopedDataDir = target.service?.serviceId ? target.dataDir : undefined;
    if (args.includes("--clear")) {
      saveReposDir(home, null, scopedDataDir);
      console.log(say("已清除 GitHub 仓库根目录设置，恢复为默认目录。", "Cleared GitHub repositories directory."));
      return;
    }
    const dirArg = args[1] && !args[1].startsWith("-") ? args[1] : undefined;
    if (!dirArg) {
      const current = savedReposDir(home, scopedDataDir);
      console.log(
        current
          ? say(`当前 GitHub 仓库根目录：${current}`, `Current GitHub repositories directory: ${current}`)
          : say(
              "尚未设置 GitHub 仓库根目录。设置方法：node ~/.nootion/runner.mjs repos-dir /你的/目录",
              "No GitHub repositories directory set. Set with: node ~/.nootion/runner.mjs repos-dir /path/to/dir",
            ),
      );
      return;
    }
    const savedDir = saveReposDir(home, dirArg, scopedDataDir)!;
    console.log(
      say(
        `已设置 GitHub 仓库根目录：${savedDir}`,
        `Saved GitHub repositories directory: ${savedDir}`,
      ),
    );
    return;
  }

  if (args.includes("--help") || args.includes("-h")) {
    console.log(`Usage:
  node ~/.nootion/runner.mjs start | stop | status | diagnose [--profile <id> | --account <id>] [--all] [--all-accounts]
  node ~/.nootion/runner.mjs accounts list | login --kind <cli> [--id <id>] [--label <name>] [--start] | connect <id> --url <url> --code <code> | start <id> | stop <id> | delete <id> [--clear-config] | restore
  node ~/.nootion/runner.mjs repos-dir [<path> | --clear]   (set the shared GitHub repositories folder for all agents on this computer)
  node ~/.nootion/runner.mjs profiles   (list isolated Nootion user profiles on this computer)
  node ~/.nootion/runner.mjs sessions inspect [--profile <id> | --account <id>]
  node ~/.nootion/runner.mjs sessions clean <archive filename> --account <isolated Codex account>
  node ~/.nootion/runner.mjs add <name> <command> <arguments with {prompt}>   (a command line not listed below)
  node ~/.nootion/runner.mjs [--profile <id> | --account <id>] [--takeover] [--repo </path/to/repo> [--space <name>]] [--kind <kind>]
  nootion-runner --url <https://nootion.example.com> --token <nta_...> --kind <${AGENT_CLI_KINDS.join("|")}> --repo </path/to/repo> [--name <name>] [--capabilities <a,b>]
  nootion-runner --config <runner.json>
  nootion-runner --detect`);
    return;
  }

  const configPath = readArg(args, "--config");
  const configs: AgentRunnerConfig[] = [];
  let fleet: Fleet | null = null;
  const target = resolveTargetProfile(home, profileArg, accountArg);

  const saved = configPath || readArg(args, "--token") || process.env.NOOTION_AGENT_TOKEN ? [] : savedConnections(home, target.dataDir);
  const controlConfig =
    configPath || readArg(args, "--token") || process.env.NOOTION_AGENT_TOKEN || target.managedAccount
      ? null
      : readControlConfig(home, target.dataDir);

  if (saved.length || controlConfig) {
    const background = args.includes("--background");
    if (!background) warnIfNotGuiSession(home);
    // One runner per Nootion user profile on this computer: two would do the same work.
    if (!background && runningInBackground(home, target.service)) {
      if (readArg(args, "--repo") || takeover) stopService(home, target.service);
      else {
        const suffix = target.service?.serviceId ? ` --profile ${target.service.serviceId}` : "";
        console.log(say(`已经在后台运行。停止：${runnerCommand()} stop${suffix}（或加 --takeover 接管）`, `Already running in the background. Stop: ${runnerCommand()} stop${suffix} (or pass --takeover)`));
        return;
      }
    }
    if (target.profile?.serviceId) ensureProfileDirs(target.profile);
    if (target.service?.env) {
      for (const [k, v] of Object.entries(target.service.env)) {
        if (v) process.env[k] = v;
      }
    }
    // The agents of this Nootion user on this computer, connected from Nootion.
    const kind = readArg(args, "--kind");
    const wanted = readArg(args, "--space");
    const space = wanted ? saved.flatMap((c) => c.spaces).find((s) => s.id === wanted || s.name === wanted) : undefined;
    if (wanted && !space) throw new Error(say(`没有接入名为「${wanted}」的空间。`, `Not connected to a space named "${wanted}".`));
    const projectOf = chooseProject({ home, dataDir: target.dataDir, defaultRepoDir: target.defaultRepoDir, repo: readArg(args, "--repo"), space: space?.id });
    const explicitWorkDir = (spaceId: string) =>
      explicitSpaceProject(home, spaceId, target.dataDir, target.managedAccount ? defaultDataDir(home) : undefined);
    const isolatedDataDir = target.service?.serviceId ? target.dataDir : target.managedAccount ? defaultDataDir(home) : undefined;
    const findRepository = repositoryFinder(home, [projectOf("")], isolatedDataDir);
    const worktreesRoot = path.join(currentWorkDir(home, isolatedDataDir ?? target.dataDir), ".worktrees");
    fleet = new Fleet({
      home,
      dataDir: target.dataDir,
      profileId: target.profileId,
      profile: target.profile,
      managedAccount: target.managedAccount,
      takeover,
      background,
      ...(kind ? { only: (c) => c.kind === kind } : target.managedAccount ? { only: (c) => c.kind === target.managedAccount!.kind } : {}),
      configOf: () => ({ repoDir: projectOf(""), repoOf: projectOf, explicitWorkDir, findRepository, ...(worktreesRoot ? { worktreesRoot } : {}) }),
    });
    // In the background, or when bound to personal runner control, CLIs may be installed remotely later.
    if (!background && !controlConfig && !fleet.present().length) {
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
  const fleetRes = fleet ? await fleet.start() : null;
  if (fleet && fleetRes && !fleetRes.started) {
    process.exit(0);
  }
  await Promise.all(runners.map((r) => r.start()));
}

main().catch((err) => {
  console.error((err as Error).message);
  process.exit(1);
});
