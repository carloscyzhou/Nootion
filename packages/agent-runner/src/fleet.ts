import type { AgentKind } from "@nootion/shared";
import { accountOf, planUsage } from "./account.js";
import { askPlan, planTold } from "./adapters.js";
import { detectAvailableClis, findCli, tuningOf } from "./clis.js";
import { connectFound, savedComputers, savedConnections, type SavedConnection } from "./connect.js";
import { AgentRunner, isQuotaProbeDisabled, type AgentRunnerConfig } from "./runner.js";

/** The agents of a computer, one runner for each command line: started as those come, and stopped as they go. */
export class Fleet {
  private readonly runners = new Map<string, AgentRunner>();
  private readonly starting = new Set<string>();
  /** Disconnected in Nootion: left alone until connected again. */
  private readonly refused = new Set<string>();
  /** Asked for already, by the kind and the Nootion: it said no, or yes. */
  private readonly asked = new Set<string>();
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  private unreachable = "";

  constructor(
    private readonly opts: {
      home: string;
      /** Where each works, and what else its runner is told. */
      configOf: (c: SavedConnection) => Partial<AgentRunnerConfig> & Pick<AgentRunnerConfig, "repoDir">;
      /** Those this runner is for. */
      only?: (c: SavedConnection) => boolean;
      /** Goes on trying when Nootion can't be reached, and connects what is installed later. */
      background: boolean;
      retryMs?: number;
      log?: (message: string) => void;
    },
  ) {}

  get running(): AgentKind[] {
    return savedConnections(this.opts.home).flatMap((c) => (this.runners.has(c.token) ? [c.kind] : []));
  }

  private mine(): SavedConnection[] {
    return savedConnections(this.opts.home).filter((c) => !this.opts.only || this.opts.only(c));
  }

  /** Those that can work here now. */
  present(): SavedConnection[] {
    return this.mine().filter((c) => findCli(c.kind, this.opts.home));
  }

  async start(lookEveryMs = 60_000): Promise<void> {
    if (this.opts.background) {
      this.timer = setInterval(() => void this.look().catch((err) => this.say((err as Error).message)), lookEveryMs);
      void this.look().catch((err) => this.say((err as Error).message));
    }
    await Promise.all(this.present().map((c) => this.run(c)));
  }

  private say(message: string) {
    (this.opts.log ?? ((m) => console.error(m)))(`${new Date().toISOString()} INFO  ${message}`);
  }

  /** What was installed, removed or connected since. */
  async look(): Promise<void> {
    const { home } = this.opts;
    const found = detectAvailableClis(home);
    for (const baseUrl of Object.keys(savedComputers(home))) {
      const has = new Set(savedConnections(home).flatMap((c) => (c.baseUrl === baseUrl ? [c.kind] : [])));
      const kinds = found.map((f) => f.kind).filter((kind) => !has.has(kind) && !this.asked.has(`${kind} ${baseUrl}`));
      if (!kinds.length || this.opts.only) continue;
      let added: SavedConnection[] = [];
      try {
        added = await connectFound({ baseUrl, kinds, home, log: () => {} });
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
  }

  private async run(c: SavedConnection): Promise<void> {
    if (this.runners.has(c.token) || this.starting.has(c.token)) return;
    this.starting.add(c.token);
    const { home, background } = this.opts;
    try {
      while (!this.stopped) {
        const runner = new AgentRunner({
          baseUrl: c.baseUrl,
          agentToken: c.token,
          kind: c.kind,
          account: () => accountOf(c.kind, home),
          usage: () => planUsage(c.kind, home),
          plan: () => planTold(c.kind, home),
          askPlan: () => askPlan(c.kind, home),
          tuning: () => tuningOf(c.kind, home),
          disableQuotaProbe: isQuotaProbeDisabled(home),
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
    await Promise.all([...this.runners.values()].map((r) => r.stop()));
    this.runners.clear();
  }
}
