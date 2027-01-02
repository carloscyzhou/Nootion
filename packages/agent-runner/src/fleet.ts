import path from "node:path";
import { AGENT_CLI_KINDS, type AgentKind } from "@nootion/shared";
import { accountOf, accountSummary, planUsage } from "./account.js";
import { cliEnvForAccount, listAccounts, reconcileServerAccountAction, syncLocalAccounts, type LocalRunnerAccount } from "./accounts.js";
import { askPlan, planTold } from "./adapters.js";
import { detectAvailableClis, findCli, defaultsOf, tuningOf } from "./clis.js";
import { connectFound, prepareMcp, savedComputers, savedConnections, type SavedConnection } from "./connect.js";
import { claimPersonalRunner, PersonalRunnerControl, readControlConfig } from "./control.js";
import { FairCliQueue } from "./fair-queue.js";
import { acquireInstanceLock, isInstanceLockLive, readInstanceLock, type AcquiredInstanceLock } from "./lock.js";
import { recoverLaunchJob } from "./service.js";
import { runnerLogPath } from "./log.js";
import { cliEnvForProfile, defaultDataDir, writeUserMcpConfig, type RunnerProfile } from "./profile.js";
import { AgentRunner, isQuotaProbeDisabled, type AgentRunnerConfig } from "./runner.js";
import {
  checkAndStageRunnerUpdate,
  installedRunnerPath,
  isRunningInstalledRunner,
  restartAfterCleanup,
  sha256File,
} from "./self-update.js";

/** The agents of a computer for one Nootion user profile, one runner per command line: started as those come, stopped as they go. */
export class Fleet {
  private readonly runners = new Map<string, AgentRunner>();
  private readonly missedJobs = new Set<string>();
  private readonly starting = new Set<string>();
  /** Disconnected in Nootion: left alone until connected again. */
  private readonly refused = new Set<string>();
  /** Asked for already, by the kind and the Nootion: it said no, or yes. */
  private readonly asked = new Set<string>();
  private readonly fairQueues = new Map<string, FairCliQueue>();
  private control: PersonalRunnerControl | null = null;
  private controlClaimRefused = false;
  private ensureControlPromise: Promise<void> | null = null;
  private lock: AcquiredInstanceLock | null = null;
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  private unreachable = "";
  private startedRunnerHash: string | null = null;
  private updatePending = false;
  private checkingUpdate = false;

  constructor(
    private readonly opts: {
      home: string;
      /** Isolated per-Nootion-user data directory (defaults to `~/.nootion`). */
      dataDir?: string;
      /** Optional profile identifier when running in multi-user mode. */
      profileId?: string;
      /** Optional isolated Nootion user profile (for CLI config/env/MCP isolation). */
      profile?: RunnerProfile;
      /** Optional managed runner account for multi-account isolation on the same device. */
      managedAccount?: LocalRunnerAccount;
      /** Replace a live conflicting instance of the same Nootion user instead of exiting. */
      takeover?: boolean;
      /** Enforce single-instance per Nootion user via runner.lock (default true). */
      useLock?: boolean;
      /** Maximum concurrent CLI executions across Nootion users sharing one CLI account (default 3). */
      maxCliConcurrent?: number;
      /** Where each works, and what else its runner is told. */
      configOf: (c: SavedConnection) => Partial<AgentRunnerConfig> & Pick<AgentRunnerConfig, "repoDir">;
      /** Those this runner is for. */
      only?: (c: SavedConnection) => boolean;
      /** Goes on trying when Nootion can't be reached, and connects what is installed later. */
      background: boolean;
      retryMs?: number;
      fetchFn?: typeof fetch;
      machine?: string;
      log?: (message: string) => void;
    },
  ) {}

  private get dataDir(): string {
    return this.opts.dataDir ?? defaultDataDir(this.opts.home);
  }

  get running(): AgentKind[] {
    return savedConnections(this.opts.home, this.dataDir).flatMap((c) => (this.runners.has(c.token) ? [c.kind] : []));
  }

  /** Whether this Fleet currently holds the per-Nootion-user single-instance lock. */
  get locked(): boolean {
    return this.lock !== null;
  }

  private mine(): SavedConnection[] {
    return savedConnections(this.opts.home, this.dataDir).filter((c) => !this.opts.only || this.opts.only(c));
  }

  /** Those that can work here now: the command line is installed. Signed-out ones stay listed so they can be signed in. */
  present(): SavedConnection[] {
    return this.mine().filter((c) => findCli(c.kind, this.opts.home));
  }

  /** Host command lines load only when that CLI already has a signed-in account. Custom CLIs have no account store. */
  private signedIn(kind: AgentKind): boolean {
    if (this.opts.managedAccount) return true;
    if (accountOf(kind, this.opts.home, this.cliEnv)) return true;
    return !(AGENT_CLI_KINDS as readonly string[]).includes(kind);
  }

  private get cliConfigDir(): string | undefined {
    if (this.opts.managedAccount) return this.opts.managedAccount.cliConfigDir;
    if (this.opts.profile?.serviceId) return this.opts.profile.cliConfigDir ?? path.join(this.opts.profile.dataDir, "cli-home");
    return undefined;
  }

  private get cliEnv(): Record<string, string | undefined> {
    if (this.opts.managedAccount) return { ...process.env, ...cliEnvForAccount(this.opts.managedAccount) };
    if (this.opts.profile?.serviceId) return { ...process.env, ...cliEnvForProfile(this.opts.profile) };
    return process.env;
  }

  private queueFor(kind: AgentKind): FairCliQueue {
    const fp = accountOf(kind, this.opts.home, this.cliEnv) ?? "default";
    const key = `${kind}-${fp}`;
    let q = this.fairQueues.get(key);
    if (!q) {
      const envMax = Number(process.env.NOOTION_CLI_MAX_CONCURRENT);
      const maxConcurrent = this.opts.maxCliConcurrent ?? (Number.isInteger(envMax) && envMax > 0 ? envMax : 3);
      q = new FairCliQueue({
        queueDir: path.join(defaultDataDir(this.opts.home), "cli-queue", key),
        maxConcurrent,
      });
      this.fairQueues.set(key, q);
    }
    return q;
  }

  async start(lookEveryMs = 60_000): Promise<{ started: boolean; alreadyRunning?: string }> {
    const conns = this.mine();
    if (this.opts.useLock !== false) {
      const first = conns[0];
      const controlCfg = !this.opts.managedAccount ? readControlConfig(this.opts.home, this.dataDir) : null;
      const userId = first?.ownerUserId || controlCfg?.ownerUserId || this.opts.profileId || "default";
      const result = await acquireInstanceLock({
        dataDir: this.dataDir,
        userId,
        userName: first?.ownerName ?? controlCfg?.ownerName ?? "",
        profileId: this.opts.profileId ?? first?.profileId ?? userId,
        baseUrl: first?.baseUrl ?? controlCfg?.baseUrl ?? "",
        takeover: this.opts.takeover,
      });
      if (!result.acquired) {
        this.say(result.message);
        return { started: false, alreadyRunning: result.message };
      }
      if (result.reclaimedFrom) {
        this.say(`Reclaimed stale runner lock from dead PID ${result.reclaimedFrom.pid} (user ${result.reclaimedFrom.userName || result.reclaimedFrom.userId})`);
      }
      this.lock = result;
    }

    this.say(`Runner log: ${runnerLogPath(this.dataDir, this.opts.home)}`);
    if (this.opts.managedAccount) {
      this.say(
        `Account ${this.opts.managedAccount.accountId} (${this.opts.managedAccount.kind}); this process does not write to ${runnerLogPath(undefined, this.opts.home)}`,
      );
    } else {
      const accounts = listAccounts(this.opts.home);
      if (accounts.length) {
        this.say("Isolated accounts write their own logs; they do not appear in this host runner.log:");
        for (const account of accounts) {
          const lock = readInstanceLock(account.dataDir);
          this.say(
            `  ${account.accountId} (${account.kind}) ${account.enabled ? (lock ? `running pid ${lock.pid}` : "not running") : "disabled"} → ${runnerLogPath(account.dataDir, this.opts.home)}`,
          );
        }
      }
    }

    if (this.opts.background) {
      if (isRunningInstalledRunner(this.opts.home)) {
        this.startedRunnerHash = sha256File(installedRunnerPath(this.opts.home));
      }
      this.timer = setInterval(() => void this.look().catch((err) => this.say((err as Error).message)), lookEveryMs);
      void this.look().catch((err) => this.say((err as Error).message));
    }
    await Promise.all([
      this.ensureControl(),
      ...this.present().map((c) => this.run(c)),
    ]);
    return { started: true };
  }

  /** Ensures the personal runner control plane is started, auto-claiming control.json from agents.json if needed. */
  private async ensureControl(): Promise<void> {
    if (this.opts.managedAccount || this.control || this.stopped) return;
    if (this.ensureControlPromise) return this.ensureControlPromise;
    this.ensureControlPromise = (async () => {
      try {
        let controlCfg = readControlConfig(this.opts.home, this.dataDir);
        if (!controlCfg && !this.controlClaimRefused) {
          const conns = savedConnections(this.opts.home, this.dataDir);
          if (conns.length > 0) {
            const claimed = await claimPersonalRunner({
              home: this.opts.home,
              dataDir: this.dataDir,
              connections: conns,
              ownerUserId: this.opts.profile?.ownerUserId || undefined,
              machine: this.opts.machine,
              fetchFn: this.opts.fetchFn,
            });
            if (claimed.config) {
              controlCfg = claimed.config;
              if (claimed.claimed) {
                this.say(`Auto-claimed personal runner "${controlCfg.name}" for ${controlCfg.ownerName || controlCfg.ownerUserId}.`);
              }
            } else if (claimed.status === 403) {
              this.controlClaimRefused = true;
              this.say(`Personal runner auto-claim refused: ${claimed.error ?? "HTTP 403"}`);
            } else if (claimed.error) {
              this.say(`Personal runner auto-claim deferred: ${claimed.error}`);
            }
          }
        }
        if (!controlCfg || this.stopped || this.control) return;
        this.control = new PersonalRunnerControl({
          home: this.opts.home,
          dataDir: this.dataDir,
          config: controlCfg,
          startedRunnerHash: this.startedRunnerHash,
          fetchFn: this.opts.fetchFn,
          log: (m) => this.say(m),
          onRestart: async () => {
            await restartAfterCleanup(() => this.stop(), (message) => this.say(message));
          },
          onUnbind: async () => {
            await this.stop();
          },
        });
        await this.control.start();
      } catch (err) {
        this.say(`Personal runner control startup failed (existing agents unaffected): ${(err as Error).message}`);
      } finally {
        this.ensureControlPromise = null;
      }
    })();
    return this.ensureControlPromise;
  }

  private say(message: string) {
    (this.opts.log ?? ((m) => console.error(m)))(`${new Date().toISOString()} INFO  ${message}`);
  }

  /** What was installed, removed or connected since. */
  async look(): Promise<void> {
    const { home } = this.opts;
    const dataDir = this.dataDir;
    const found = detectAvailableClis(home);
    for (const baseUrl of Object.keys(savedComputers(home, dataDir))) {
      const has = new Set(savedConnections(home, dataDir).flatMap((c) => (c.baseUrl === baseUrl ? [c.kind] : [])));
      const kinds = found
        .map((f) => f.kind)
        .filter((kind) => !has.has(kind) && !this.asked.has(`${kind} ${baseUrl}`) && this.signedIn(kind));
      if (!kinds.length || this.opts.only) continue;
      let added: SavedConnection[] = [];
      try {
        added = await connectFound({
          baseUrl,
          kinds,
          home,
          dataDir,
          profileId: this.opts.profileId,
          isolated: Boolean(this.opts.profileId),
          log: () => {},
        });
        this.unreachable = "";
      } catch (err) {
        const { message, status } = err as { message: string; status?: number };
        if (message !== this.unreachable) this.say(`Couldn't connect ${kinds.join(", ")}: ${message}`);
        this.unreachable = message;
        // Not reached: tried again. Refused: not until the computer is connected again, which starts this anew.
        if (!status || status >= 500 || status === 429) continue;
      }
      for (const kind of kinds) this.asked.add(`${kind} ${baseUrl}`);
      for (const c of added) this.say(`Found ${c.kind} on this computer: connected as ${c.name}`);
    }
    const present = this.present();
    const here = new Set(present.map((c) => c.token));
    for (const [token, runner] of this.runners) {
      if (here.has(token)) continue;
      this.runners.delete(token);
      this.say("A command line is gone from this computer, or was connected anew: its runner stops");
      await runner.stop();
    }
    for (const c of present) if (!this.refused.has(c.token)) void this.run(c);
    if (!this.opts.managedAccount && !this.opts.profile?.serviceId) {
      if (process.platform === "darwin" && this.opts.background && !this.stopped) {
        for (const account of listAccounts(home)) {
          const sid = account.serviceId;
          if (!account.enabled || !savedConnections(home, account.dataDir).length || isInstanceLockLive(account.dataDir)) {
            this.missedJobs.delete(sid);
            continue;
          }
          const result = recoverLaunchJob(sid, this.missedJobs);
          if (result) this.say(`Inactive account service ${sid}: kickstart ${result}`);
        }
      }
      const byBase = new Map<string, string>();
      for (const c of savedConnections(home, dataDir)) if (!byBase.has(c.baseUrl)) byBase.set(c.baseUrl, c.token);
      for (const [baseUrl, token] of byBase) {
        await syncLocalAccounts(home, { baseUrl, token }).catch(() => {});
      }
    }
    if (!this.opts.managedAccount && !this.control && !this.controlClaimRefused) {
      await this.ensureControl();
    }
    await this.maybeAutoUpdate();
  }

  private async maybeAutoUpdate(): Promise<void> {
    if (!this.opts.background || !this.startedRunnerHash || this.checkingUpdate || this.stopped) return;
    // A host whose agents all run as isolated accounts has no connection of its own, only its control channel.
    const baseUrl =
      savedConnections(this.opts.home, this.dataDir)[0]?.baseUrl ??
      (this.opts.managedAccount ? undefined : readControlConfig(this.opts.home, this.dataDir)?.baseUrl);
    if (!baseUrl) return;
    this.checkingUpdate = true;
    try {
      if (!this.updatePending) {
        const res = await checkAndStageRunnerUpdate({
          baseUrl,
          runnerPath: installedRunnerPath(this.opts.home),
          startedHash: this.startedRunnerHash,
          fetchFn: this.opts.fetchFn,
        }).catch(() => ({ updated: false, downloaded: false }));
        if (res.updated) {
          this.updatePending = true;
          this.say(
            res.downloaded
              ? `Downloaded updated runner.mjs from ${baseUrl}; will restart automatically once idle.`
              : "Detected updated runner.mjs on disk; will restart automatically once idle.",
          );
        }
      }
      if (!this.updatePending) return;
      const busy = [...this.runners.values()].some((r) => r.isBusy) || this.control?.isBusy;
      if (busy) return;
      this.say("All agents idle: restarting runner to apply update.");
      await restartAfterCleanup(() => this.stop(), (message) => this.say(message));
    } finally {
      this.checkingUpdate = false;
    }
  }

  private async run(c: SavedConnection): Promise<void> {
    if (this.runners.has(c.token) || this.starting.has(c.token)) return;
    this.starting.add(c.token);
    const { home, background } = this.opts;
    const dataDir = this.dataDir;
    const mcpConfigPath = writeUserMcpConfig(dataDir, c.kind, c.baseUrl, c.token) ?? undefined;
    let mcpSaid: string | undefined;
    /** Before each start of the command line: also for accounts connected before it was set up for them. */
    const prepare = async () => {
      const problem = await prepareMcp(c, home, this.cliConfigDir);
      if (problem && problem !== mcpSaid) this.say(`${c.name}: Nootion MCP isn't available: ${problem}`);
      mcpSaid = problem;
      return problem;
    };
    void prepare();
    try {
      while (!this.stopped) {
        const runner = new AgentRunner({
          baseUrl: c.baseUrl,
          agentToken: c.token,
          kind: c.kind,
          dataDir,
          managedAccount: this.opts.managedAccount,
          onAccountAction: this.opts.managedAccount
            ? async (action, opts) => {
                const acct = this.opts.managedAccount!;
                reconcileServerAccountAction(home, acct.accountId, action, { clearLocalConfig: opts?.clearLocalConfig });
                if (action === "pause" || action === "delete") {
                  this.say(`Server requested ${action} for account ${acct.accountId}: stopping local runner`);
                  await this.stop();
                }
              }
            : async (action) => {
                if (action === "delete") {
                  this.say(`Server requested delete for host ${c.kind}: stopping runner and removing local connection`);
                  this.refused.add(c.token);
                  const active = this.runners.get(c.token);
                  this.runners.delete(c.token);
                  if (active) await active.stop();
                }
              },
          mcpConfigPath,
          prepareMcp: prepare,
          account: () => accountOf(c.kind, home, this.cliEnv),
          accountSummary: () => accountSummary(c.kind, home, this.cliEnv),
          usage: () => planUsage(c.kind, home, new Date(), this.cliEnv),
          plan: () => planTold(c.kind, home, this.cliEnv),
          askPlan: () => askPlan(c.kind, home, this.cliEnv),
          tuning: () => tuningOf(c.kind, home, this.cliEnv),
          defaults: () => defaultsOf(c.kind, home),
          fairQueue: this.queueFor(c.kind),
          disableQuotaProbe: isQuotaProbeDisabled(home, process.env, dataDir),
          ...this.opts.configOf(c),
        });
        try {
          await runner.start();
          if (this.stopped) await runner.stop();
          else this.runners.set(c.token, runner);
          return;
        } catch (err) {
          await runner.stop();
          if (!background) throw err;
          // Disconnected in Nootion: nothing to wait for. Otherwise the network, or Nootion, isn't there yet.
          this.say((err as Error).message);
          if ((err as { status?: number }).status === 401) return void this.refused.add(c.token);
          await new Promise((r) => setTimeout(r, this.opts.retryMs ?? 30_000));
        }
      }
    } finally {
      this.starting.delete(c.token);
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.control) {
      await this.control.stop();
      this.control = null;
    }
    await Promise.all([...this.runners.values()].map((r) => r.stop()));
    this.runners.clear();
    if (this.lock) {
      await this.lock.release();
      this.lock = null;
    }
  }
}
