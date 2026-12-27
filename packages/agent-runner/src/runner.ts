import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  AgentContextPack,
  AgentInfo,
  AgentKind,
  AgentMessageInfo,
  AgentRole,
  AgentStreamPushEvent,
  AgentTaskInfo,
  AgentWhoamiResponse,
} from "@nootion/shared";
import { defaultCliExecutor, type AgentExecutor } from "./adapters.js";
import { formatStructuredResultSummary } from "./security.js";
import { inspectWorktreeChanges, prepareTaskWorktree } from "./worktree.js";

export interface AgentRunnerConfig {
  /** Base URL of Nootion (e.g. "https://nootion.wulianxx.com" or "http://127.0.0.1:3000"). */
  baseUrl: string;
  /** The agent's token (`nta_…`): it works in every space it was let in. */
  agentToken: string;
  /** Optional display name update on register. */
  name?: string;
  /** CLI vendor kind (`codex`, `claude-code`, `antigravity`, `other`). */
  kind: AgentKind;
  /** Role within the token's authorized bound. */
  role?: AgentRole;
  /** Capability tags advertised on register. */
  capabilities?: string[];
  /** Path to the local git repository to create isolated worktrees from. */
  repoDir: string;
  /** The repository for the tasks of a space, when spaces have their own. */
  repoOf?: (spaceId: string) => string;
  /** Where the repository of a project is on this computer; null when it isn't there, and its tasks are left to others. */
  findRepository?: (address: string) => string | null;
  /** Directory under which per-task git worktrees are created. */
  worktreesRoot?: string;
  /** Heartbeat interval in milliseconds (default 30_000 per §4.1). */
  heartbeatIntervalMs?: number;
  /** Fallback inbox/task polling interval in milliseconds (default 30_000 per §7.1). */
  fallbackPollIntervalMs?: number;
  /** Automatically review `in_review` tasks when this agent's role is `reviewer` (default true). */
  autoReview?: boolean;
  /** Custom executor (defaults to headless CLI adapter for codex / claude-code / antigravity). */
  executor?: AgentExecutor;
  /** Optional callback invoked when messages arrive for this agent. */
  onMessage?: (msg: AgentMessageInfo) => Promise<void> | void;
  /** Optional logger. */
  log?: (level: "info" | "warn" | "error", message: string) => void;
}

class HttpStatusError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

export class AgentRunner {
  private readonly baseUrl: string;
  private readonly executor: AgentExecutor;
  private readonly log: (level: "info" | "warn" | "error", message: string) => void;
  private agentId: string | null = null;
  private spaceIds: string[] = [];
  private missing = new Set<string>();
  private agentInfo: AgentInfo | null = null;
  private currentTaskId: string | null = null;
  private cursor: string | null = null;
  private readonly seenSeqs = new Set<number>();
  private readonly reviewedTaskVersions = new Set<string>();
  private readonly processedTaskVersions = new Set<string>();
  private running = false;
  private working = false;
  private wakePending = false;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private streamAbort: AbortController | null = null;

  constructor(private readonly config: AgentRunnerConfig) {
    this.baseUrl = config.baseUrl.replace(/\/+$/, "");
    this.executor = config.executor ?? defaultCliExecutor;
    this.log =
      config.log ??
      ((level, msg) => {
        const prefix = `[runner:${this.agentInfo?.name ?? this.config.name ?? this.config.kind}]`;
        if (level === "error") console.error(prefix, msg);
        else if (level === "warn") console.warn(prefix, msg);
        else console.log(prefix, msg);
      });
  }

  get id(): string | null {
    return this.agentId;
  }

  get lastCursor(): string | null {
    return this.cursor;
  }

  private async api<T>(method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE", apiPath: string, body?: unknown): Promise<T> {
    const res = await fetch(`${this.baseUrl}/api${apiPath}`, {
      method,
      headers: {
        authorization: `Bearer ${this.config.agentToken}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let json: Record<string, unknown> = {};
    if (text) {
      try {
        json = JSON.parse(text) as Record<string, unknown>;
      } catch {
        json = { message: text };
      }
    }
    if (!res.ok) {
      throw new HttpStatusError(
        res.status,
        String(json.error ?? "http_error"),
        String(json.message ?? json.error ?? `HTTP ${res.status}`),
      );
    }
    return json as T;
  }

  /** Registers online, starts heartbeat + SSE push stream + fallback polling, and reconciles state. */
  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;

    const reg = await this.api<{
      agentId: string;
      agent: AgentInfo;
      spaces: AgentWhoamiResponse["spaces"];
    }>("POST", "/agents/register", {
      ...(this.config.name ? { name: this.config.name } : {}),
      kind: this.config.kind,
      ...(this.config.role ? { role: this.config.role } : {}),
      ...(this.config.capabilities ? { capabilities: this.config.capabilities } : {}),
      idempotencyKey: `register-${randomUUID()}`,
    });

    this.agentId = reg.agentId;
    this.spaceIds = reg.spaces.map((s) => s.spaceId);
    this.agentInfo = reg.agent;
    this.log("info", `Registered online as ${reg.agent.name} (${reg.agent.kind}/${reg.agent.role}) in ${reg.spaces.map((s) => s.name || s.spaceId).join(", ")}`);

    const hbMs = this.config.heartbeatIntervalMs ?? 30_000;
    this.heartbeatTimer = setInterval(() => {
      void this.sendHeartbeat().catch((err) => this.log("warn", `Heartbeat failed: ${(err as Error).message}`));
    }, hbMs);
    this.heartbeatTimer.unref?.();

    const pollMs = this.config.fallbackPollIntervalMs ?? 30_000;
    this.pollTimer = setInterval(() => {
      void this.pollFallback().catch((err) => this.log("warn", `Fallback poll failed: ${(err as Error).message}`));
    }, pollMs);
    this.pollTimer.unref?.();

    void this.maintainSseStream();
    await this.reconcileAndWork();
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    this.streamAbort?.abort();
    this.streamAbort = null;
  }

  async sendHeartbeat(tokensDelta = 0, costCentsDelta = 0): Promise<void> {
    if (!this.running) return;
    const res = await this.api<{ agent: AgentInfo }>("POST", "/agents/heartbeat", {
      status: this.currentTaskId ? "busy" : "idle",
      currentTaskId: this.currentTaskId,
      ...(tokensDelta > 0 ? { tokensDelta } : {}),
      ...(costCentsDelta > 0 ? { costCentsDelta } : {}),
    });
    this.agentInfo = res.agent;
  }

  /**
   * Maintains the SSE push connection (`GET /api/agents/stream?cursor=...`) and automatically reconnects
   * with the latest cursor to catch up missed events without duplicates (§7.1, §7.2).
   */
  private async maintainSseStream(): Promise<void> {
    let backoffMs = 500;
    while (this.running) {
      const controller = new AbortController();
      this.streamAbort = controller;
      try {
        const qs = this.cursor ? `?cursor=${encodeURIComponent(this.cursor)}` : "";
        const res = await fetch(`${this.baseUrl}/api/agents/stream${qs}`, {
          headers: {
            authorization: `Bearer ${this.config.agentToken}`,
            ...(this.cursor ? { "last-event-id": this.cursor } : {}),
          },
          signal: controller.signal,
        });
        if (!res.ok || !res.body) {
          throw new Error(`SSE stream returned HTTP ${res.status}`);
        }
        backoffMs = 500;
        // Upon (re)connect, verify identity and tasks on server before acting (§7.2).
        void this.reconcileAndWork();

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        while (this.running) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let boundary: number;
          while ((boundary = buffer.indexOf("\n\n")) !== -1) {
            const rawFrame = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary + 2);
            this.handleSseFrame(rawFrame);
          }
        }
      } catch (err) {
        if (!this.running || controller.signal.aborted) break;
        this.log("warn", `Push stream disconnected (${(err as Error).message}); reconnecting in ${backoffMs}ms…`);
        await new Promise((r) => setTimeout(r, backoffMs));
        backoffMs = Math.min(backoffMs * 2, 10_000);
      }
    }
  }

  private handleSseFrame(frame: string): void {
    let eventName = "message";
    let dataLine = "";
    for (const line of frame.split("\n")) {
      if (line.startsWith("event:")) eventName = line.slice(6).trim();
      else if (line.startsWith("data:")) dataLine += line.slice(5).trim();
      else if (line.startsWith("id:")) this.cursor = line.slice(3).trim();
    }
    if (eventName === "ping" || !dataLine) return;
    try {
      const ev = JSON.parse(dataLine) as AgentStreamPushEvent;
      if (this.seenSeqs.has(ev.seq)) return; // Deduplicate at-least-once delivery (§7.1).
      this.seenSeqs.add(ev.seq);
      if (this.seenSeqs.size > 5000) {
        const oldest = this.seenSeqs.values().next().value;
        if (oldest !== undefined) this.seenSeqs.delete(oldest);
      }
      this.cursor = ev.cursor;
      if (ev.message && this.config.onMessage) {
        void Promise.resolve(this.config.onMessage(ev.message)).catch((e) =>
          this.log("warn", `onMessage handler error: ${(e as Error).message}`),
        );
      }
      void this.reconcileAndWork();
    } catch {
      // Ignore malformed frame.
    }
  }

  /** Polling fallback for missed messages and tasks (§7.1). */
  async pollFallback(): Promise<void> {
    if (!this.running) return;
    const qs = this.cursor ? `?since=${encodeURIComponent(this.cursor)}&limit=50` : "?limit=50";
    for (const spaceId of this.spaceIds) {
      const inbox = await this.api<{ messages: AgentMessageInfo[]; nextCursor: string | null }>(
        "GET",
        `/spaces/${encodeURIComponent(spaceId)}/agents/messages/inbox${qs}`,
      );
      for (const msg of inbox.messages) {
        if (this.seenSeqs.has(msg.seq)) continue;
        this.seenSeqs.add(msg.seq);
        if (msg.seq > Number(this.cursor?.replace("seq:", "") ?? 0)) this.cursor = msg.cursor;
        if (this.config.onMessage) await this.config.onMessage(msg);
      }
      if (inbox.nextCursor && !this.cursor) this.cursor = inbox.nextCursor;
    }
    await this.reconcileAndWork();
  }

  /**
   * Re-checks `agent_whoami` and `task_list` from Nootion (§7.2: never rely on local memory after reconnect)
   * and executes available work or reviews sequentially within concurrency bounds.
   */
  async reconcileAndWork(): Promise<void> {
    if (!this.running) return;
    if (this.working) {
      this.wakePending = true;
      return;
    }
    this.working = true;
    try {
      do {
        this.wakePending = false;
        await this.runSingleCycle();
      } while (this.running && this.wakePending);
    } catch (err) {
      this.log("warn", `Work cycle error: ${(err as Error).message}`);
    } finally {
      this.working = false;
    }
  }

  private async runSingleCycle(): Promise<void> {
    const who = await this.api<AgentWhoamiResponse>("GET", "/agents/whoami");
    this.spaceIds = who.spaces.map((s) => s.spaceId);
    // One thing at a time, whatever the space: the first one with something to do.
    for (const { spaceId, agent } of who.spaces) {
      if (agent.paused) continue;
      this.agentInfo = agent;
      if (await this.workIn(spaceId, agent)) return;
    }
  }

  /** Where the code of a task is on this computer: its project's repository, or the one of its space. */
  private repoFor(task: Pick<AgentTaskInfo, "spaceId" | "project">): string | null {
    const address = task.project?.repository;
    if (!address) return this.config.repoOf?.(task.spaceId) ?? this.config.repoDir;
    const found = this.config.findRepository?.(address) ?? null;
    if (!found && !this.missing.has(address)) {
      this.missing.add(address);
      this.log("warn", `${address} isn't on this computer: the tasks of ${task.project!.name} are left to other computers.`);
    }
    return found;
  }

  /** Does what a space has for this agent, if anything: a review, its own task, one handed over, or an open one. */
  private async workIn(spaceId: string, me: AgentInfo): Promise<boolean> {
    const { tasks: all } = await this.api<{ tasks: AgentTaskInfo[] }>(
      "GET",
      `/spaces/${encodeURIComponent(spaceId)}/agents/tasks`,
    );
    const taskById = new Map(all.map((t) => [t.id, t]));
    // Not in another project's code: a task whose repository isn't on this computer is for another one.
    const tasks = all.filter((t) => t.status !== "done" && t.status !== "cancelled" && this.repoFor(t) !== null);

    // 1. If we are a reviewer (and autoReview !== false), check for `in_review` tasks we didn't author (§4.2, §9.3).
    //    A worker reviews only what names it.
    if (this.config.autoReview !== false) {
      const reviewCandidates = tasks.filter(
        (t) =>
          t.status === "in_review" &&
          t.assigneeAgentId !== me.id &&
          t.lastSubmittedByAgentId !== me.id &&
          (t.reviewerAgentId === me.id || (!t.reviewerAgentId && (me.role === "reviewer" || (this.config.autoReview === true && me.role === "lead")))) &&
          !this.reviewedTaskVersions.has(`${t.id}:v${t.version}`),
      );
      if (reviewCandidates.length > 0) {
        const target = reviewCandidates[0]!;
        this.reviewedTaskVersions.add(`${target.id}:v${target.version}`);
        await this.executeReview(spaceId, target);
        return true;
      }
    }

    /** Whether a task is this agent's to take: given to it by name, alone or with others. */
    const given = (t: AgentTaskInfo) => t.assigneeAgentId === me.id || (t.assigneeAgentId === null && t.assigneeAgentIds.includes(me.id));

    // 2. Check for tasks already claimed/in_progress by us (including tasks sent back via `request_changes`!),
    //    pending handoffs addressed to us, or claimable `todo` tasks.
    if (me.role === "reviewer" && !tasks.some((t) => given(t) || t.pendingHandoffToAgentId === me.id)) {
      // Dedicated reviewers don't steal unassigned worker tasks unless assigned to them.
      return false;
    }

    const activeMine = tasks.find(
      (t) =>
        t.assigneeAgentId === me.id &&
        (t.status === "claimed" || t.status === "in_progress") &&
        !this.processedTaskVersions.has(`${t.id}:v${t.version}`),
    );
    if (activeMine) {
      await this.executeImplementation(spaceId, activeMine, false);
      return true;
    }

    const pendingHandoff = tasks.find((t) => t.pendingHandoffToAgentId === me.id);
    if (pendingHandoff) {
      await this.executeImplementation(spaceId, pendingHandoff, true);
      return true;
    }

    const depsDone = (t: AgentTaskInfo) =>
      t.dependsOn.every((depId) => taskById.get(depId)?.status === "done");

    const matchesCaps = (t: AgentTaskInfo) =>
      t.requiredCapabilities.length === 0 ||
      t.requiredCapabilities.some((reqCap) => me.capabilities.some((c) => c.toLowerCase() === reqCap.toLowerCase()));

    const claimable = tasks.filter(
      (t) =>
        t.status === "todo" &&
        t.attemptCount < t.maxAttempts &&
        depsDone(t) &&
        (given(t) || (!t.waitsForLead && t.assigneeAgentId === null && t.assigneeAgentIds.length === 0 && me.role !== "lead" && matchesCaps(t))),
    );

    for (const candidate of claimable) {
      const claimed = await this.executeImplementation(spaceId, candidate, true);
      if (claimed) return true;
    }
    return false;
  }

  private async executeImplementation(spaceId: string, task: AgentTaskInfo, needsClaim: boolean): Promise<boolean> {
    const me = this.agentInfo!;
    const repoDir = this.repoFor(task) ?? this.config.repoDir;
    const wt = fs.existsSync(path.join(repoDir, ".git"))
      ? prepareTaskWorktree({
          repoDir,
          worktreesRoot: this.config.worktreesRoot,
          agentName: me.name,
          taskId: task.id,
          existingBranch: task.branch,
        })
      : {
          branch: task.branch ?? `agent/${me.name.toLowerCase()}/task-${task.id.slice(0, 8)}`,
          worktreePath: fs.mkdtempSync(path.join(os.tmpdir(), "nootion-agent-wt-")),
          baseCommit: "",
        };

    let activeTask = task;
    if (needsClaim) {
      try {
        const res = await this.api<{ task: AgentTaskInfo }>(
          "POST",
          `/spaces/${encodeURIComponent(spaceId)}/agents/tasks/${encodeURIComponent(task.id)}/claim`,
          {
            branch: wt.branch,
            worktree: wt.worktreePath,
            idempotencyKey: `claim-${me.id}-${task.id}-v${task.version}`,
          },
        );
        activeTask = res.task;
      } catch (err) {
        if (err instanceof HttpStatusError && err.status === 409) {
          // Lost claim race or dependency not ready; try another task (§7.3).
          this.log("info", `Skipped task "${task.title}" (${err.code}): ${err.message}`);
          return false;
        }
        throw err;
      }
    }

    this.currentTaskId = activeTask.id;
    this.processedTaskVersions.add(`${activeTask.id}:v${activeTask.version}`);

    try {
      // Fetch structured context_pack before starting execution (§4.4, §5).
      const { contextPack } = await this.api<{ contextPack: AgentContextPack }>(
        "GET",
        `/spaces/${encodeURIComponent(spaceId)}/agents/tasks/${encodeURIComponent(activeTask.id)}/context`,
      );

      await this.api(
        "POST",
        `/spaces/${encodeURIComponent(spaceId)}/agents/tasks/${encodeURIComponent(activeTask.id)}/progress`,
        {
          progressNote: `Prepared worktree on branch ${wt.branch} and loaded context_pack`,
          percent: 15,
          branch: wt.branch,
          worktree: wt.worktreePath,
        },
      );

      const execRes = await this.executor({
        kind: me.kind,
        mode: "implement",
        worktreePath: wt.worktreePath,
        branch: wt.branch,
        mcpUrl: `${this.baseUrl}/mcp`,
        agentToken: this.config.agentToken,
        contextPack,
        onProgress: async (note) => {
          await this.api(
            "POST",
            `/spaces/${encodeURIComponent(spaceId)}/agents/tasks/${encodeURIComponent(activeTask.id)}/progress`,
            { progressNote: note.slice(0, 900), percent: 60 },
          );
        },
      });

      // If execution requires human permission approval (§7.7), send a `question` and block instead of hanging!
      if (execRes.needsApprovalQuestion) {
        await this.api("POST", `/spaces/${encodeURIComponent(spaceId)}/agents/messages`, {
          taskId: activeTask.id,
          kind: "question",
          body: execRes.needsApprovalQuestion,
        });
        await this.api(
          "POST",
          `/spaces/${encodeURIComponent(spaceId)}/agents/tasks/${encodeURIComponent(activeTask.id)}/block`,
          { reason: `Awaiting human approval: ${execRes.needsApprovalQuestion.slice(0, 300)}` },
        );
        return true;
      }

      const changedFiles = wt.baseCommit
        ? inspectWorktreeChanges(wt.worktreePath, wt.baseCommit).changedFiles
        : [];

      const structuredSummary = formatStructuredResultSummary({
        whatWasDone: execRes.summary,
        changedFiles,
        testSummary: execRes.testResult,
      });

      await this.api(
        "POST",
        `/spaces/${encodeURIComponent(spaceId)}/agents/tasks/${encodeURIComponent(activeTask.id)}/submit`,
        {
          resultSummary: structuredSummary,
          branch: wt.branch,
          worktree: wt.worktreePath,
          prUrl: execRes.prUrl ?? null,
          testResult: execRes.testResult,
          tokensDelta: execRes.tokensUsed,
          costCentsDelta: execRes.costCentsUsed,
          idempotencyKey: `submit-${me.id}-${activeTask.id}-attempt${activeTask.attemptCount}`,
        },
      );
      this.log("info", `Submitted task "${activeTask.title}" on branch ${wt.branch}`);
      return true;
    } catch (err) {
      // The task is handed back with the reason, rather than left "in progress" with nobody on it.
      const reason = (err as Error).message.slice(0, 1500);
      this.log("error", `Task "${activeTask.title}" failed: ${reason}`);
      await this.api("POST", `/spaces/${encodeURIComponent(spaceId)}/agents/tasks/${encodeURIComponent(activeTask.id)}/block`, {
        reason: `Execution failed: ${reason}`,
      }).catch((e) => this.log("warn", `Couldn't report the failure: ${(e as Error).message}`));
      return true;
    } finally {
      this.currentTaskId = null;
    }
  }

  private async executeReview(spaceId: string, task: AgentTaskInfo): Promise<void> {
    const me = this.agentInfo!;
    const { contextPack } = await this.api<{ contextPack: AgentContextPack }>(
      "GET",
      `/spaces/${encodeURIComponent(spaceId)}/agents/tasks/${encodeURIComponent(task.id)}/context`,
    );

    const worktreePath = task.worktree && fs.existsSync(task.worktree) ? task.worktree : (this.repoFor(task) ?? this.config.repoDir);
    const execRes = await this.executor({
      kind: me.kind,
      mode: "review",
      worktreePath,
      branch: task.branch ?? "HEAD",
      mcpUrl: `${this.baseUrl}/mcp`,
      agentToken: this.config.agentToken,
      contextPack,
    });

    if (execRes.tokensUsed > 0 || execRes.costCentsUsed > 0) {
      await this.sendHeartbeat(execRes.tokensUsed, execRes.costCentsUsed);
    }

    // A review that doesn't conclude is never an approval: the task waits for someone's decision.
    const verdict = execRes.reviewVerdict;
    const comment = execRes.reviewComment ?? execRes.summary;
    if (!verdict) {
      await this.api("POST", `/spaces/${encodeURIComponent(spaceId)}/agents/messages`, {
        taskId: task.id,
        kind: "question",
        body: `The review gave no clear verdict; a human or another reviewer must decide.\n\n${comment}`.slice(0, 8000),
      });
      this.log("warn", `Review of "${task.title}" gave no verdict: left for a human`);
      return;
    }

    await this.api("POST", `/spaces/${encodeURIComponent(spaceId)}/agents/tasks/${encodeURIComponent(task.id)}/review`, {
      verdict,
      comment,
      idempotencyKey: `review-${me.id}-${task.id}-v${task.version}`,
    });
    this.log("info", `Reviewed task "${task.title}": ${verdict}`);
  }
}
