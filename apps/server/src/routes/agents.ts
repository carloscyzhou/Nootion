import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import type { FastifyInstance, FastifyPluginAsync, FastifyRequest } from "fastify";
import {
  taskToolsForRound,
  AGENT_EVENT_TYPES,
  AGENT_TASK_STATUSES,
  agentChatActionsInput,
  agentChatActivityInput,
  agentChatBranchSwitchInput,
  agentChatIdsInput,
  agentChatInput,
  agentChatMessageInput,
  agentChatMessagesQueryInput,
  agentChatQueryInput,
  agentChatQueueInput,
  agentChatRecallInput,
  agentChatSummaryInput,
  agentChatUpdateInput,
  agentHeartbeatInput,
  agentJoinInput,
  agentFoundInput,
  agentPairInput,
  agentProfileInput,
  agentProjectInput,
  agentProjectUpdate,
  agentPairingInput,
  agentPairingUpdate,
  agentRegisterInput,
  agentRulesHistoryQuery,
  agentRulesReadQuery,
  agentRulesRestoreInput,
  agentRulesUpdateInput,
  agentScheduleCreateInput,
  agentScheduleListQuery,
  agentScheduleResumeInput,
  agentScheduleRunsQuery,
  agentScheduleUpdateInput,
  agentSpacesInput,
  agentSpawnInput,
  agentWaitInput,
  atLeast,
  createAgentTokenInput,
  memoryListQuery,
  messageSendInput,
  runnerAccountActionInput,
  runnerAccountSyncInput,
  runnerAccountProxyUpdateInput,
  runnerAccountThresholdInput,
  spaceAgentSettingsInput,
  taskAcceptHandoffInput,
  taskBlockInput,
  taskClaimInput,
  taskContinueInput,
  taskPlanInput,
  plannedTasksInput,
  taskCreateInput,
  taskRelationCreateInput,
  taskReworkInput,
  taskSteerInput,
  taskHandoffInput,
  taskInvitationInput,
  taskProposeInput,
  taskReviewInput,
  taskSubmitInput,
  taskUnblockInput,
  taskUpdateByHumanInput,
  taskActivityInput,
  taskUpdateProgressInput,
  updateAgentByHumanInput,
  WORKSPACE_ROLE_TO_PAGE_ROLE,
  RUNNER_HEADER,
  projectRepositories,
  repositoryKey,
  type AgentTaskStatus,
} from "@nootion/shared";
import { createAgentPlans } from "../agent-plans.js";
import { readAgentInsights } from "../agent-insights.js";
import { AGENT_INSIGHT_RANGES, type AgentInsightRange } from "@nootion/shared";
import { listWorkspaceChanges, listWorkspaceTree, resolveLocalWorkspace } from "../agent-workspace.js";
import { chatAgentId, openWorkspaceOrRemoteFile } from "../workspace-open.js";
import { agentCallerIn, briefTask, conversationScope, kindOfClient, MCP_CLIENT_HEADER, onOthersTask, resolveSpaceCaller, WAIT_HEADER, waits, type AgentCaller } from "../agents.js";
import { ackCliSessionCleanup } from "../cli-session-cleanups.js";
import { connectScript, PAIRING_CODE, runnerSource } from "../agent-pairing.js";
import { findTokenUser } from "../api-tokens.js";
import { sendAttachment } from "../attachments.js";
import { exportChatArchive, importChatArchive, resolveChatBackupLimits } from "../chat-backup.js";
import { attachmentHeader } from "./databases.js";
import { HttpError, notFound, parseBody, requireUser } from "../http.js";
import { getWorkspaceRole, memberWorkspaceIds } from "../permissions.js";

const PING = "event: ping\ndata: {}\n\n";

/** Ensures the request is made directly by a signed-in human in the web UI (never via any API or agent token, §6). */
function requireAgentMember(app: FastifyInstance, req: FastifyRequest, spaceId: string, settings = false) {
  if (req.tokenScope) {
    throw new HttpError(403, "token_not_allowed", "Managing agent tokens, or the space's settings, is restricted to humans.");
  }
  const user = requireUser(req);
  const role = getWorkspaceRole(app.db, user.id, spaceId);
  if (!role) throw notFound();
  if (settings && !atLeast(WORKSPACE_ROLE_TO_PAGE_ROLE[role], "editor")) {
    throw new HttpError(403, "forbidden", "Editor or owner role in this space is required.");
  }
  return user;
}

/** The values of a list in a query ("a,b"), refused when one is unknown rather than left out. */
function oneOf(known: readonly string[], what: string, list?: string): string[] | undefined {
  const wanted = (list ?? "").split(",").flatMap((v) => v.trim() || []);
  const wrong = wanted.filter((v) => !known.includes(v));
  if (wrong.length) throw new HttpError(400, "invalid_input", `Unknown ${what}: ${wrong.join(", ")}. One or more of: ${known.join(", ")}.`);
  return wanted.length ? wanted : undefined;
}

/** `?others=1`: also what is other people's, asked for on purpose. */
const others = (query: { others?: string }) => query.others === "1";

/**
 * Commits this task recorded, without duplicates.
 * @param task Task whose activity, rounds and handoff may name commits.
 */
function taskLinkedCommits(task: {
  activity?: { commits?: { id: string; title: string }[] } | null;
  rounds?: { commits: { id: string; title: string }[] }[] | null;
  handoff?: { commits?: { id: string; title: string }[] } | null;
}) {
  const linked = [...(task.activity?.commits ?? []), ...(task.rounds ?? []).flatMap((round) => round.commits), ...(task.handoff?.commits ?? [])];
  return linked.filter((commit, i) => linked.findIndex((other) => other.id === commit.id || other.id.startsWith(commit.id) || commit.id.startsWith(other.id)) === i);
}

/** Every space asked for is one the person can edit. */
function requireMemberSpaces(app: FastifyInstance, userId: string, spaceIds: string[]) {
  for (const id of spaceIds)
    if (!getWorkspaceRole(app.db, userId, id)) throw new HttpError(403, "forbidden", "Membership in each space is required.");
  return [...new Set(spaceIds)];
}

/** Who calls an endpoint that names no space (`/api/agents/*`): an agent in one of its spaces, the one asked for or the first where it isn't paused. */
function resolveDirectAgentCaller(app: FastifyInstance, req: FastifyRequest, querySpaceId?: string): { caller: AgentCaller; spaceId: string } {
  requireUser(req);
  const conversation = conversationScope(app, req);
  if (conversation) {
    const spaceId = querySpaceId ?? conversation.spaceId;
    return { spaceId, caller: resolveSpaceCaller(app, req, spaceId) };
  }
  if (req.tokenScope?.agentId) {
    const spaces = app.agentCollab.spacesOf(req.tokenScope.agentId);
    const spaceId = querySpaceId ?? (spaces.find((s) => !s.agent.paused) ?? spaces[0])?.spaceId;
    if (!spaceId) throw new HttpError(401, "bad_token", "This agent is in no space any more.");
    return { spaceId, caller: resolveSpaceCaller(app, req, spaceId) };
  }
  const spaceId = querySpaceId ?? req.tokenScope?.workspaceIds[0];
  if (!spaceId) {
    throw new HttpError(400, "space_required", "Specify `spaceId` when calling without an agent token.");
  }
  return { spaceId, caller: resolveSpaceCaller(app, req, spaceId) };
}

/** What a stream listens to: the space asked for, or all those of the agent. */
function streamTargets(app: FastifyInstance, req: FastifyRequest, querySpaceId?: string): { spaceId: string; agentId: string | null; userId?: string }[] {
  if (req.tokenScope?.agentId && !querySpaceId) {
    const targets = app.agentCollab.spacesOf(req.tokenScope.agentId).map((s) => ({ spaceId: s.spaceId, agentId: s.agent.id }));
    if (targets.length) return targets;
  }
  const { caller, spaceId } = resolveDirectAgentCaller(app, req, querySpaceId);
  return [{ spaceId, userId: caller.userId, agentId: caller.type === "agent" ? caller.agentId : null }];
}

/** The runner that speaks for an agent, by its identity. Told anew with each of its calls, so kept nowhere. */
interface ActiveRunner {
  id: string;
  seen: number;
}
/** One that says nothing for this long is gone: another may take its place. */
const RUNNER_GONE_MS = 90_000;

export const agentRoutes: FastifyPluginAsync = async (app) => {
  // Two runners of one agent would both do its tasks: the one started last goes on, the others wait.
  const runners = new Map<string, ActiveRunner>();
  app.addHook("preHandler", async (req) => {
    const agentId = req.tokenScope?.agentId;
    // What a command line does through MCP, its runner has started.
    if (!agentId || req.headers[MCP_CLIENT_HEADER]) return;
    const id = String(req.headers[RUNNER_HEADER] ?? "");
    const active = runners.get(agentId);
    const now = Date.now();
    const starts = req.method === "POST" && req.routeOptions.url?.endsWith("/agents/register");
    if (active && active.id !== id && now - active.seen < RUNNER_GONE_MS && !(id && starts)) {
      throw new HttpError(409, "other_runner", "Another runner works for this agent, started later: this one waits until it is gone.");
    }
    if (id) runners.set(agentId, { id, seen: now });
  });

  // --- Connecting the agents of a computer (agent-pairing.ts) ---

  app.post<{ Params: { spaceId: string } }>("/spaces/:spaceId/agents/pairings", async (req) => {
    const user = requireAgentMember(app, req, req.params.spaceId);
    const input = parseBody(agentPairingInput, req.body ?? {});
    const spaceIds = requireMemberSpaces(app, user.id, input.spaceIds ?? [req.params.spaceId]);
    return { pairing: app.agentPairing.create(req.params.spaceId, user.id, Date.now(), { ...input, spaceIds }) };
  });

  app.put<{ Params: { spaceId: string; pairingId: string } }>("/spaces/:spaceId/agents/pairings/:pairingId", async (req) => {
    const user = requireAgentMember(app, req, req.params.spaceId);
    const { spaceIds: wanted, ...input } = parseBody(agentPairingUpdate, req.body);
    const spaceIds = requireMemberSpaces(app, user.id, wanted);
    return { pairing: app.agentPairing.choose(req.params.spaceId, user.id, req.params.pairingId, { spaceIds, ...input }) };
  });

  app.get<{ Params: { spaceId: string; pairingId: string } }>("/spaces/:spaceId/agents/pairings/:pairingId", async (req) => {
    const user = requireAgentMember(app, req, req.params.spaceId);
    return { pairing: app.agentPairing.get(req.params.spaceId, user.id, req.params.pairingId) };
  });

  // The next three are called from a terminal, by someone who isn't signed in there: the code is what lets them in.
  app.get<{ Params: { file: string } }>("/agents/connect/:file", async (req, reply) => {
    const windows = req.params.file.endsWith(".ps1");
    const code = windows ? req.params.file.slice(0, -4) : req.params.file;
    if (!PAIRING_CODE.test(code)) throw notFound();
    return reply
      .type("text/plain; charset=utf-8")
      .header("cache-control", "no-store")
      .send(connectScript(app.config.appUrl, code, windows ? "ps1" : "sh"));
  });

  app.get("/agents/runner.mjs", async (req, reply) => {
    const source = await runnerSource();
    const sha256 = createHash("sha256").update(source, "utf8").digest("hex");
    const etag = `"${sha256}"`;
    const ifNoneMatch = req.headers["if-none-match"];
    reply
      .header("etag", etag)
      .header("x-runner-sha256", sha256)
      .header("cache-control", "no-cache");
    if (typeof ifNoneMatch === "string" && ifNoneMatch.replace(/^W\//, "").trim() === etag) {
      return reply.code(304).send();
    }
    return reply.type("text/javascript; charset=utf-8").send(source);
  });

  app.post("/agents/pair", { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } }, async (req, reply) => {
    reply.header("cache-control", "no-store");
    return app.agentPairing.redeem(parseBody(agentPairInput, req.body));
  });

  // Called by the runner, with the token of its computer.
  app.post("/agents/pair/found", { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } }, async (req, reply) => {
    reply.header("cache-control", "no-store");
    return app.agentPairing.addFound(parseBody(agentFoundInput, req.body));
  });

  // --- Direct Agent Endpoints (/api/agents/*) ---

  app.post("/agents/register", async (req) => {
    const input = parseBody(agentRegisterInput, req.body ?? {});
    const { caller } = resolveDirectAgentCaller(app, req);
    return app.agentCollab.registerAgent(caller, input);
  });

  app.post("/agents/heartbeat", async (req) => {
    const input = parseBody(agentHeartbeatInput, req.body ?? {});
    const { caller } = resolveDirectAgentCaller(app, req);
    return app.agentCollab.heartbeatAgent(caller, input);
  });

  app.post<{ Params: { cleanupId: string } }>("/agents/cli-session-cleanups/:cleanupId/ack", async (req) => {
    const { caller } = resolveDirectAgentCaller(app, req);
    if (caller.type !== "agent") throw new HttpError(403, "agent_token_required", "CLI session cleanup ack requires an agent token.");
    return ackCliSessionCleanup(app, req.params.cleanupId, { agentIds: [caller.agentId] });
  });

  app.post("/agents/runner-accounts/sync", async (req) => {
    const input = parseBody(runnerAccountSyncInput, req.body ?? {});
    const { caller } = resolveDirectAgentCaller(app, req);
    return app.agentCollab.syncRunnerAccount(caller, input);
  });

  // --- Conversations: agents that join through MCP, one per conversation ---

  app.post("/agents/join", async (req) => {
    const user = requireUser(req);
    const scope = req.tokenScope;
    if (!scope) throw new HttpError(400, "token_required", "Conversations join with the token of their app.");
    const input = parseBody(agentJoinInput, req.body);
    const kind = kindOfClient(req.headers[MCP_CLIENT_HEADER]);
    return app.agentCollab.joinConversation({ tokenId: scope.tokenId, userId: user.id, workspaceIds: scope.workspaceIds, kind }, input);
  });

  // The conversation itself, or a sub-agent of whoever calls.
  app.post<{ Body: { agentId?: string } | null }>("/agents/leave", async (req) => {
    const { caller } = resolveDirectAgentCaller(app, req);
    const agentId = req.body?.agentId;
    if (typeof agentId === "string" && !(caller.type === "agent" && agentId === caller.agentId)) app.agentCollab.endSubAgent(caller, agentId);
    else app.agentCollab.leaveConversation(caller);
    return { ok: true };
  });

  // The conversations the person had, to go on as one of them.
  app.get("/agents/conversations", async (req) => {
    const user = requireUser(req);
    const reached = req.tokenScope?.workspaceIds ?? memberWorkspaceIds(app.db, user.id);
    return {
      conversations: app.agentCollab.listConversations(
        user.id,
        reached.filter((id) => getWorkspaceRole(app.db, user.id, id)),
      ),
    };
  });

  // An agent makes one of its own, for a part of its work.
  app.post("/agents/spawn", async (req) => {
    const { caller } = resolveDirectAgentCaller(app, req);
    return { agent: app.agentCollab.spawnAgent(caller, parseBody(agentSpawnInput, req.body)) };
  });

  app.post("/agents/wait", async (req, reply) => {
    const user = requireUser(req);
    const { timeoutSec } = parseBody(agentWaitInput, req.body ?? {});
    const conversation = conversationScope(app, req);
    const caller = conversation
      ? agentCallerIn(app, conversation, user.id, conversation.spaceId, { waiting: true })
      : resolveDirectAgentCaller(app, req).caller;
    // Given up on: what it would have been told is kept for the next time.
    const gone = new AbortController();
    reply.raw.on("close", () => !reply.raw.writableEnded && gone.abort());
    const from = req.headers[WAIT_HEADER];
    const signal = (typeof from === "string" && waits.get(from)) || gone.signal;
    return app.agentCollab.waitForWork(caller, timeoutSec, signal);
  });

  app.get<{ Querystring: { spaceId?: string } }>("/agents/whoami", async (req) => {
    const { caller, spaceId } = resolveDirectAgentCaller(app, req, req.query.spaceId);
    return app.agentCollab.whoami(caller, spaceId);
  });

  // SSE Push Stream with cursor catch-up (§7.1).
  app.get<{ Querystring: { cursor?: string; spaceId?: string } }>("/agents/stream", (req, reply) => {
    const targets = streamTargets(app, req, req.query.spaceId);
    const lastEventHeader = typeof req.headers["last-event-id"] === "string" ? req.headers["last-event-id"] : undefined;
    const cursor = req.query.cursor ?? lastEventHeader ?? null;
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    res.write(`retry: 3000\n${PING}`);
    const disconnect = app.agentCollab.connectSse({
      targets,
      cursor,
      res,
    });
    const ping = setInterval(() => res.write(PING), 20_000);
    ping.unref?.();
    const cleanup = () => {
      clearInterval(ping);
      disconnect();
    };
    req.raw.on("close", cleanup);
    res.on("close", cleanup);
  });

  // WebSocket Push Stream with cursor catch-up (§7.1).
  app.get<{ Querystring: { cursor?: string; spaceId?: string; token?: string } }>("/agents/ws", { websocket: true }, (socket, req) => {
    let targets: { spaceId: string; agentId: string | null }[];
    try {
      if (!req.user && req.query.token) {
        const found = findTokenUser(app.db, req.query.token);
        if (!found) {
          socket.close(4401, "Unauthorized");
          return;
        }
        req.user = found.user;
        req.tokenScope = found.scope;
      }
      targets = streamTargets(app, req, req.query.spaceId);
    } catch {
      socket.close(4401, "Unauthorized");
      return;
    }

    const disconnect = app.agentCollab.subscribeAll(targets, {
      cursor: req.query.cursor ?? null,
      send: (ev) => {
        if (socket.readyState === 1) socket.send(JSON.stringify(ev));
      },
      close: () => {
        try {
          socket.close(1000, "Closed");
        } catch {
          // Ignore.
        }
      },
    });
    socket.on("close", () => disconnect());
  });

  // --- Space-Scoped Endpoints (/api/spaces/:spaceId/agents/*) ---

  app.get<{ Params: { spaceId: string }; Querystring: { includeRevoked?: string; others?: string } }>("/spaces/:spaceId/agents", async (req) => {
    const caller = resolveSpaceCaller(app, req, req.params.spaceId);
    const includeRevoked = req.query.includeRevoked === "1" && caller.type === "human";
    return {
      agents: app.agentCollab.listAgents(req.params.spaceId, { includeRevoked, viewer: app.agentCollab.viewerOf(caller, others(req.query)) }),
      // How many there are of other people, listed with ?others=1.
      others: app.agentCollab.othersCount(req.params.spaceId, caller.userId),
      settings: app.agentCollab.getSettings(req.params.spaceId, caller.userId),
    };
  });

  app.post<{ Params: { spaceId: string } }>("/spaces/:spaceId/agents/tokens", async (req) => {
    const user = requireAgentMember(app, req, req.params.spaceId);
    const input = parseBody(createAgentTokenInput, req.body);
    return app.agentCollab.createAgentToken(req.params.spaceId, user.id, input);
  });

  // An agent's own profile, or another's changed by a conversation.
  app.post<{ Params: { spaceId: string; agentId: string } }>("/spaces/:spaceId/agents/:agentId/profile", async (req) => {
    const caller = resolveSpaceCaller(app, req, req.params.spaceId);
    return { agent: app.agentCollab.updateMember(caller, req.params.spaceId, req.params.agentId, parseBody(agentProfileInput, req.body)) };
  });

  app.get<{ Params: { spaceId: string; agentId: string }; Querystring: { range?: string } }>("/spaces/:spaceId/agents/:agentId/insights", async (req) => {
    const caller = resolveSpaceCaller(app, req, req.params.spaceId);
    const range = (req.query.range ?? "7d") as AgentInsightRange;
    if (!AGENT_INSIGHT_RANGES.includes(range)) throw new HttpError(400, "invalid_input", "range must be 24h, 7d or 30d.");
    return readAgentInsights(app.db, caller, req.params.spaceId, req.params.agentId, range);
  });

  app.patch<{ Params: { spaceId: string; agentId: string } }>("/spaces/:spaceId/agents/:agentId", async (req) => {
    const user = requireAgentMember(app, req, req.params.spaceId);
    const input = parseBody(updateAgentByHumanInput, req.body);
    return { agent: app.agentCollab.updateAgentByHuman(req.params.spaceId, user.id, req.params.agentId, input) };
  });

  // The spaces an agent works in, by its owner.
  app.put<{ Params: { spaceId: string; agentId: string } }>("/spaces/:spaceId/agents/:agentId/spaces", async (req) => {
    const user = requireAgentMember(app, req, req.params.spaceId);
    const input = parseBody(agentSpacesInput, req.body);
    const spaceIds = requireMemberSpaces(app, user.id, input.spaceIds);
    return { agents: app.agentCollab.setAgentSpaces(req.params.spaceId, user.id, req.params.agentId, spaceIds, input.newSpaces) };
  });

  app.delete<{ Params: { spaceId: string; agentId: string } }>("/spaces/:spaceId/agents/:agentId/token", async (req) => {
    const user = requireAgentMember(app, req, req.params.spaceId);
    return { agent: app.agentCollab.revokeAgentToken(req.params.spaceId, user.id, req.params.agentId) };
  });

  app.get<{ Params: { spaceId: string } }>("/spaces/:spaceId/agents/runner-accounts", async (req) => {
    const caller = resolveSpaceCaller(app, req, req.params.spaceId);
    return { accounts: app.agentCollab.listRunnerAccounts(caller.userId) };
  });

  app.post<{ Params: { spaceId: string; accountRowId: string } }>("/spaces/:spaceId/agents/runner-accounts/:accountRowId/action", async (req) => {
    const caller = resolveSpaceCaller(app, req, req.params.spaceId);
    if (caller.type !== "human") throw new HttpError(403, "human_only", "Only a person may manage runner accounts.");
    const input = parseBody(runnerAccountActionInput, req.body ?? {});
    return app.agentCollab.actOnRunnerAccount(req.params.spaceId, caller.userId, req.params.accountRowId, input);
  });

  app.put<{ Params: { spaceId: string; accountRowId: string } }>("/spaces/:spaceId/agents/runner-accounts/:accountRowId/threshold", async (req) => {
    const caller = resolveSpaceCaller(app, req, req.params.spaceId);
    if (caller.type !== "human") throw new HttpError(403, "human_only", "Only a person may manage runner accounts.");
    const input = parseBody(runnerAccountThresholdInput, req.body ?? {});
    return app.agentCollab.setRunnerAccountThreshold(req.params.spaceId, caller.userId, req.params.accountRowId, input);
  });

  app.put<{ Params: { spaceId: string; accountRowId: string } }>("/spaces/:spaceId/agents/runner-accounts/:accountRowId/proxy", async (req) => {
    const caller = resolveSpaceCaller(app, req, req.params.spaceId);
    if (caller.type !== "human") throw new HttpError(403, "human_only", "Only a person may manage runner accounts.");
    const input = parseBody(runnerAccountProxyUpdateInput, req.body ?? {});
    return app.agentCollab.setRunnerAccountProxy(req.params.spaceId, caller.userId, req.params.accountRowId, input);
  });

  app.get<{ Params: { spaceId: string } }>("/spaces/:spaceId/agents/settings", async (req) => {
    const caller = resolveSpaceCaller(app, req, req.params.spaceId);
    return { settings: app.agentCollab.getSettings(req.params.spaceId, caller.userId) };
  });

  app.put<{ Params: { spaceId: string } }>("/spaces/:spaceId/agents/settings", async (req) => {
    const user = requireAgentMember(app, req, req.params.spaceId, true);
    const input = parseBody(spaceAgentSettingsInput, req.body);
    return { settings: app.agentCollab.updateSettings(req.params.spaceId, user.id, input) };
  });

  // --- Projects ---

  app.get<{ Params: { spaceId: string } }>("/spaces/:spaceId/agents/people", async (req) => {
    resolveSpaceCaller(app, req, req.params.spaceId);
    return { people: app.agentCollab.projectPeople(req.params.spaceId) };
  });

  app.get<{ Params: { spaceId: string } }>("/spaces/:spaceId/agents/projects", async (req) => {
    const caller = resolveSpaceCaller(app, req, req.params.spaceId);
    return { projects: app.agentCollab.listProjects(req.params.spaceId, caller.userId) };
  });

  app.get<{ Params: { spaceId: string; projectId: string } }>("/spaces/:spaceId/agents/projects/:projectId/memory", async (req) => {
    const { spaceId, projectId } = req.params;
    const caller = resolveSpaceCaller(app, req, spaceId);
    const project = app.agentCollab.listProjects(spaceId, caller.userId).find((p) => p.id === projectId);
    if (!project) throw new HttpError(404, "unknown_project", "There is no such project in this space.");
    const query = parseBody(memoryListQuery, req.query);
    const who = {
      userId: caller.userId,
      agentId: conversationScope(app, req)?.agentId ?? req.tokenScope?.agentId ?? null,
      onOthersTask: onOthersTask(app, req, caller.userId),
    };
    const progress = app.memory.list(who, { scope: "project", space: spaceId, project: projectId, kind: "progress", status: "active", limit: 10, offset: 0 });
    const list = app.memory.list(who, { ...query, scope: "project", space: spaceId, project: projectId });
    return {
      project: { id: project.id, spaceId: project.spaceId, name: project.name, repository: project.repository, archived: !!project.archivedAt },
      progressCard: progress.entries[0] ?? null,
      progressCards: progress.entries,
      memory: list.entries,
      total: list.total,
      nextOffset: list.nextOffset,
    };
  });

  app.post<{ Params: { spaceId: string } }>("/spaces/:spaceId/agents/projects", async (req) => {
    if (req.tokenScope) {
      // Someone's app, or a conversation, may start one.
      const caller = resolveSpaceCaller(app, req, req.params.spaceId);
      if (caller.type === "agent" ? !app.agentCollab.mayGiveWork(caller.agentId) : req.tokenScope.readOnly) {
        throw new HttpError(
          403,
          "busy_agent",
          "A global agent at work on a task can't make a project: a conversation, or a person who can edit the space, can.",
        );
      }
      const { name, pageIds, rules, repository, repositories, assigneeAgentIds, reviewerAgentId } = parseBody(agentProjectInput, req.body);
      // How its tasks are done: said by the person, or by a conversation at their word.
      const told =
        caller.type === "human" || app.agentCollab.isConversation(caller.agentId)
          ? {
              ...(rules ? { rules } : {}),
              ...(repository ? { repository } : {}),
              ...(repositories !== undefined ? { repositories } : {}),
              ...(assigneeAgentIds ? { assigneeAgentIds } : {}),
              ...(reviewerAgentId !== undefined ? { reviewerAgentId } : {}),
            }
          : {};
      return {
        project: app.agentCollab.createProject(req.params.spaceId, caller.userId, { name, ...(pageIds ? { pageIds } : {}), ...told }, new Date(), caller.type === "agent" ? caller.agentId : undefined),
      };
    }
    const user = requireAgentMember(app, req, req.params.spaceId);
    return { project: app.agentCollab.createProject(req.params.spaceId, user.id, parseBody(agentProjectInput, req.body)) };
  });

  app.patch<{ Params: { spaceId: string; projectId: string } }>("/spaces/:spaceId/agents/projects/:projectId", async (req) => {
    if (req.tokenScope) {
      const caller = resolveSpaceCaller(app, req, req.params.spaceId);
      const { name, pageIds, rules, repository, repositories, assigneeAgentIds, reviewerAgentId, archived } = parseBody(agentProjectUpdate, req.body);
      const input = Object.fromEntries(
        Object.entries({ name, pageIds, rules, repository, repositories, assigneeAgentIds, reviewerAgentId, archived }).filter(([, v]) => v !== undefined),
      );
      return { project: app.agentCollab.updateProjectAs(caller, req.params.spaceId, req.params.projectId, input) };
    }
    const user = requireAgentMember(app, req, req.params.spaceId);
    return { project: app.agentCollab.updateProject(req.params.spaceId, user.id, req.params.projectId, parseBody(agentProjectUpdate, req.body)) };
  });

  app.delete<{ Params: { spaceId: string; projectId: string } }>("/spaces/:spaceId/agents/projects/:projectId", async (req) => {
    const user = requireAgentMember(app, req, req.params.spaceId);
    app.agentCollab.deleteProject(req.params.spaceId, user.id, req.params.projectId);
    return { ok: true };
  });

  /** Who works on a project is for its people to say: an agent is let in again, or taken out. */
  for (const method of ["PUT", "DELETE"] as const) {
    app.route<{ Params: { spaceId: string; projectId: string; agentId: string } }>({
      method,
      url: "/spaces/:spaceId/agents/projects/:projectId/members/:agentId",
      handler: async (req) => {
        const { spaceId, projectId, agentId } = req.params;
        const user = requireAgentMember(app, req, spaceId);
        return { project: app.agentCollab.setProjectMember(spaceId, user.id, projectId, agentId, method === "PUT") };
      },
    });
  }

  // --- Pictures and files of messages and tasks ---

  /** With the files it names as whoever sends it may give them. */
  const withFiles = async <T extends { fileIds?: string[] }>(caller: AgentCaller, spaceId: string, input: T): Promise<T> =>
    input.fileIds ? { ...input, fileIds: await app.agentFiles.take(caller, spaceId, input.fileIds) } : input;

  app.post<{ Params: { spaceId: string } }>("/spaces/:spaceId/agents/files", async (req) => {
    const caller = resolveSpaceCaller(app, req, req.params.spaceId);
    return { file: await app.agentFiles.add(caller, req.params.spaceId, await req.file()) };
  });

  // For a command line: it sends the file there by itself, without a token.
  app.post<{ Params: { spaceId: string } }>("/spaces/:spaceId/agents/files/link", async (req) =>
    app.agentFiles.uploadLink(resolveSpaceCaller(app, req, req.params.spaceId), req.params.spaceId),
  );
  const perMinute = { config: { rateLimit: { max: 120, timeWindow: "1 minute" } } };
  app.post<{ Params: { token: string } }>("/agents/files/:token", perMinute, async (req) => ({
    file: await app.agentFiles.upload(req.params.token, () => req.file()),
  }));
  app.get<{ Params: { token: string } }>("/agents/files/:token", perMinute, async (req, reply) =>
    sendAttachment(reply, app.config.dataDir, app.agentFiles.download(req.params.token), true, req.headers.range),
  );

  // --- Tasks ---

  app.get<{
    Params: { spaceId: string };
    Querystring: { status?: string; assignee?: string; capability?: string; project?: string; before?: string; limit?: string; others?: string; brief?: string };
  }>("/spaces/:spaceId/agents/tasks", async (req) => {
    const caller = resolveSpaceCaller(app, req, req.params.spaceId);
    const statuses = oneOf(AGENT_TASK_STATUSES, "status", req.query.status) as AgentTaskStatus[] | undefined;
    const tasks = app.agentCollab.listTasks(req.params.spaceId, {
        status: statuses?.length ? statuses : undefined,
        assigneeAgentId: req.query.assignee || undefined,
        capability: req.query.capability || undefined,
        projectId: req.query.project || undefined,
        viewer: app.agentCollab.viewerOf(caller, others(req.query)),
        before: req.query.before,
        limit: req.query.limit ? Math.min(Math.max(Math.trunc(Number(req.query.limit)) || 50, 1), 201) : undefined,
      });
    return {
      tasks: req.query.brief === "1" ? tasks.map(briefTask) : tasks,
      others: app.agentCollab.othersTasks(req.params.spaceId, caller.userId),
    };
  });

  app.post<{ Params: { spaceId: string } }>("/spaces/:spaceId/agents/tasks", async (req) => {
    const caller = resolveSpaceCaller(app, req, req.params.spaceId);
    const input = parseBody(taskCreateInput, req.body);
    return { task: app.agentCollab.createTask(caller, req.params.spaceId, await withFiles(caller, req.params.spaceId, input)) };
  });

  // Work told in a few sentences: one of the person's agents proposes tasks, the person makes them.
  const plans = createAgentPlans(app);
  app.post<{ Params: { spaceId: string } }>("/spaces/:spaceId/agents/plans", async (req) => {
    requireAgentMember(app, req, req.params.spaceId);
    const caller = resolveSpaceCaller(app, req, req.params.spaceId);
    const input = parseBody(taskPlanInput, req.body);
    return { plan: plans.start(caller, req.params.spaceId, await withFiles(caller, req.params.spaceId, input)) };
  });

  app.get<{ Params: { spaceId: string; planId: string } }>("/spaces/:spaceId/agents/plans/:planId", async (req) => {
    requireAgentMember(app, req, req.params.spaceId);
    return { plan: plans.get(resolveSpaceCaller(app, req, req.params.spaceId), req.params.spaceId, req.params.planId) };
  });

  app.post<{ Params: { spaceId: string } }>("/spaces/:spaceId/agents/tasks/planned", async (req) => {
    requireAgentMember(app, req, req.params.spaceId);
    const caller = resolveSpaceCaller(app, req, req.params.spaceId);
    const input = parseBody(plannedTasksInput, req.body);
    const tasks = await Promise.all(input.tasks.map((task) => withFiles(caller, req.params.spaceId, task)));
    return { tasks: plans.create(caller, req.params.spaceId, { ...input, tasks }) };
  });

  app.post<{ Params: { spaceId: string } }>("/spaces/:spaceId/agents/tasks/propose", async (req) => {
    const caller = resolveSpaceCaller(app, req, req.params.spaceId);
    const input = parseBody(taskProposeInput, req.body);
    return { task: app.agentCollab.proposeTask(caller, req.params.spaceId, await withFiles(caller, req.params.spaceId, input)) };
  });

  app.get<{ Params: { spaceId: string; taskId: string } }>("/spaces/:spaceId/agents/tasks/:taskId", async (req) => {
    const caller = resolveSpaceCaller(app, req, req.params.spaceId);
    return { task: app.agentCollab.getTask(req.params.spaceId, req.params.taskId, caller) };
  });

  // The owner of an agent someone else's task is offered to: a person, never an agent for them, as it is their plan that is used.
  app.post<{ Params: { spaceId: string; taskId: string } }>("/spaces/:spaceId/agents/tasks/:taskId/invitation", async (req) => {
    const user = requireAgentMember(app, req, req.params.spaceId);
    const { agentId, accept } = parseBody(taskInvitationInput, req.body);
    return { task: app.agentCollab.answerInvitation(user.id, req.params.spaceId, req.params.taskId, agentId, accept) };
  });

  app.patch<{ Params: { spaceId: string; taskId: string } }>("/spaces/:spaceId/agents/tasks/:taskId", async (req) => {
    const caller = resolveSpaceCaller(app, req, req.params.spaceId);
    const input = parseBody(taskUpdateByHumanInput, req.body);
    return { task: app.agentCollab.updateTask(caller, req.params.spaceId, req.params.taskId, await withFiles(caller, req.params.spaceId, input)) };
  });

  app.post<{ Params: { spaceId: string; taskId: string } }>("/spaces/:spaceId/agents/tasks/:taskId/steer", async (req) => {
    const caller = resolveSpaceCaller(app, req, req.params.spaceId);
    const input = parseBody(taskSteerInput, req.body);
    return { task: app.agentCollab.steerTask(caller, req.params.spaceId, req.params.taskId, input) };
  });

  app.post<{ Params: { spaceId: string; taskId: string } }>("/spaces/:spaceId/agents/tasks/:taskId/rework", async (req) => {
    const caller = resolveSpaceCaller(app, req, req.params.spaceId);
    const input = parseBody(taskReworkInput, req.body);
    return { task: app.agentCollab.reworkTask(caller, req.params.spaceId, req.params.taskId, input) };
  });

  app.post<{ Params: { spaceId: string; taskId: string } }>("/spaces/:spaceId/agents/tasks/:taskId/continue", async (req) => {
    const caller = resolveSpaceCaller(app, req, req.params.spaceId);
    const input = parseBody(taskContinueInput, req.body);
    return { task: app.agentCollab.continueTask(caller, req.params.spaceId, req.params.taskId, input) };
  });

  app.get<{ Params: { spaceId: string; taskId: string } }>("/spaces/:spaceId/agents/tasks/:taskId/relations", async (req) => {
    const caller = resolveSpaceCaller(app, req, req.params.spaceId);
    return { relations: app.agentCollab.listTaskRelations(caller, req.params.spaceId, req.params.taskId) };
  });

  app.post<{ Params: { spaceId: string; taskId: string } }>("/spaces/:spaceId/agents/tasks/:taskId/relations", async (req) => {
    const caller = resolveSpaceCaller(app, req, req.params.spaceId);
    const input = parseBody(taskRelationCreateInput, req.body);
    return { relation: app.agentCollab.addTaskRelation(caller, req.params.spaceId, req.params.taskId, input) };
  });

  app.delete<{ Params: { spaceId: string; taskId: string; relationId: string } }>("/spaces/:spaceId/agents/tasks/:taskId/relations/:relationId", async (req) => {
    const caller = resolveSpaceCaller(app, req, req.params.spaceId);
    return app.agentCollab.removeTaskRelation(caller, req.params.spaceId, req.params.taskId, req.params.relationId);
  });

  app.post<{ Params: { spaceId: string; taskId: string } }>("/spaces/:spaceId/agents/tasks/:taskId/claim", async (req) => {
    const caller = resolveSpaceCaller(app, req, req.params.spaceId);
    const input = parseBody(taskClaimInput, req.body ?? {});
    return { task: app.agentCollab.claimTask(caller, req.params.spaceId, req.params.taskId, input) };
  });

  app.post<{ Params: { spaceId: string; taskId: string } }>("/spaces/:spaceId/agents/tasks/:taskId/progress", async (req) => {
    const caller = resolveSpaceCaller(app, req, req.params.spaceId);
    const input = parseBody(taskUpdateProgressInput, req.body);
    return { task: app.agentCollab.updateTaskProgress(caller, req.params.spaceId, req.params.taskId, input) };
  });

  app.get<{ Params: { spaceId: string; taskId: string }; Querystring: { id?: string; round?: string } }>("/spaces/:spaceId/agents/tasks/:taskId/tools", async (req) => {
    const { spaceId, taskId } = req.params;
    const caller = resolveSpaceCaller(app, req, spaceId);
    const tools = app.agentCollab.listTools(caller, spaceId, taskId, req.query.id);
    if (req.query.round === undefined) return { tools };
    const rounds = app.agentCollab.getTask(spaceId, taskId, caller).rounds ?? [];
    const round = rounds.find((item) => String(item.round) === req.query.round);
    return { tools: round ? taskToolsForRound(tools, round, rounds) : [] };
  });

  /**
   * The repository a workspace request asked for, or the default one of the task or chat.
   * @param caller Who is asking.
   * @param spaceId Space of the project.
   * @param projectId Project whose repositories may be opened.
   * @param fallback Repository used when the request names none.
   * @param query Optional `repo` (or `repository`) from the request.
   */
  const askedWorkspaceRepo = (
    caller: AgentCaller,
    spaceId: string,
    projectId: string | null,
    fallback: string | null,
    query: { repo?: string; repository?: string },
  ) => {
    const asked = query.repo?.trim() || query.repository?.trim() || "";
    if (!asked) return fallback;
    if (fallback && (asked === fallback || repositoryKey(asked) === repositoryKey(fallback))) return fallback;
    const project = projectId ? app.agentCollab.listProjects(spaceId, caller.userId).find((item) => item.id === projectId) : undefined;
    const allowed = projectRepositories(project);
    const key = repositoryKey(asked);
    const match = allowed.find((item) => item === asked || (!!key && repositoryKey(item) === key));
    if (!match) throw new HttpError(400, "unknown_repository", "Choose a repository configured in the project.");
    return match;
  };
  const sameRepo = (a?: string | null, b?: string | null) => !!a && !!b && (a === b || repositoryKey(a) === repositoryKey(b));

  app.get<{ Params: { spaceId: string; taskId: string }; Querystring: { commit?: string; repo?: string; repository?: string } }>("/spaces/:spaceId/agents/tasks/:taskId/files", async (req) => {
    const caller = resolveSpaceCaller(app, req, req.params.spaceId);
    const task = app.agentCollab.getTask(req.params.spaceId, req.params.taskId, caller);
    const repository = askedWorkspaceRepo(caller, req.params.spaceId, task.project?.id ?? null, task.project?.repository ?? null, req.query);
    const own = sameRepo(repository, task.project?.repository);
    const rootDir = await resolveLocalWorkspace(app, {
      viewerId: requireUser(req).id,
      spaceId: req.params.spaceId,
      projectId: task.project?.id ?? null,
      worktree: own ? task.worktree : null,
      handoffWorktree: own ? task.handoff?.worktree ?? null : null,
      repository,
    });
    return listWorkspaceChanges(rootDir, {
      commit: req.query.commit,
      fallbackFiles: own ? task.activity?.files ?? task.handoff?.files ?? [] : [],
      fallbackCommits: own ? taskLinkedCommits(task) : [],
      fallbackBranch: own ? task.branch ?? task.handoff?.branch ?? null : null,
      preferFallbackCommit: own,
      taskCommitsOnly: own,
    });
  });

  app.get<{ Params: { spaceId: string; taskId: string }; Querystring: { repo?: string; repository?: string } }>("/spaces/:spaceId/agents/tasks/:taskId/tree", async (req) => {
    const caller = resolveSpaceCaller(app, req, req.params.spaceId);
    const task = app.agentCollab.getTask(req.params.spaceId, req.params.taskId, caller);
    const repository = askedWorkspaceRepo(caller, req.params.spaceId, task.project?.id ?? null, task.project?.repository ?? null, req.query);
    const own = sameRepo(repository, task.project?.repository);
    return listWorkspaceTree(
      await resolveLocalWorkspace(app, {
      viewerId: requireUser(req).id,
        spaceId: req.params.spaceId,
        projectId: task.project?.id ?? null,
        worktree: own ? task.worktree : null,
        handoffWorktree: own ? task.handoff?.worktree ?? null : null,
        repository,
      }),
    );
  });

  app.get<{ Params: { spaceId: string; taskId: string }; Querystring: { path?: string; commit?: string; repo?: string; repository?: string } }>(
    "/spaces/:spaceId/agents/tasks/:taskId/file",
    async (req) => {
      const caller = resolveSpaceCaller(app, req, req.params.spaceId);
      const task = app.agentCollab.getTask(req.params.spaceId, req.params.taskId, caller);
      const filePath = req.query.path?.trim();
      if (!filePath) throw new HttpError(400, "path_required", "Query parameter `path` is required.");
      const repository = askedWorkspaceRepo(caller, req.params.spaceId, task.project?.id ?? null, task.project?.repository ?? null, req.query);
      const own = sameRepo(repository, task.project?.repository);
      const rootDir = await resolveLocalWorkspace(app, {
      viewerId: requireUser(req).id,
        spaceId: req.params.spaceId,
        projectId: task.project?.id ?? null,
        worktree: own ? task.worktree : null,
        handoffWorktree: own ? task.handoff?.worktree ?? null : null,
        repository,
      });
      const linked = taskLinkedCommits(task);
      const asked = req.query.commit?.trim();
      const commit = own && asked && linked.some((item) => item.id === asked || item.id.startsWith(asked) || asked.startsWith(item.id)) ? asked : undefined;
      return {
        file: await openWorkspaceOrRemoteFile(app, {
          viewerId: requireUser(req).id,
          rootDir,
          filePath,
          commit,
          agentId: task.assigneeAgentId ?? null,
          repo: repository,
        }),
      };
    },
  );

  app.post<{ Params: { spaceId: string; taskId: string } }>("/spaces/:spaceId/agents/tasks/:taskId/activity", async (req) => {
    const caller = resolveSpaceCaller(app, req, req.params.spaceId);
    return app.agentCollab.reportActivity(caller, req.params.spaceId, req.params.taskId, parseBody(taskActivityInput, req.body));
  });

  app.post<{ Params: { spaceId: string; taskId: string } }>("/spaces/:spaceId/agents/tasks/:taskId/submit", async (req) => {
    const caller = resolveSpaceCaller(app, req, req.params.spaceId);
    const input = parseBody(taskSubmitInput, req.body);
    return { task: app.agentCollab.submitTask(caller, req.params.spaceId, req.params.taskId, await withFiles(caller, req.params.spaceId, input)) };
  });

  app.post<{ Params: { spaceId: string; taskId: string } }>("/spaces/:spaceId/agents/tasks/:taskId/review", async (req) => {
    const caller = resolveSpaceCaller(app, req, req.params.spaceId);
    const input = parseBody(taskReviewInput, req.body);
    return { task: app.agentCollab.reviewTask(caller, req.params.spaceId, req.params.taskId, await withFiles(caller, req.params.spaceId, input)) };
  });

  app.post<{ Params: { spaceId: string; taskId: string } }>("/spaces/:spaceId/agents/tasks/:taskId/block", async (req) => {
    const caller = resolveSpaceCaller(app, req, req.params.spaceId);
    const input = parseBody(taskBlockInput, req.body);
    return { task: app.agentCollab.blockTask(caller, req.params.spaceId, req.params.taskId, input) };
  });

  app.post<{ Params: { spaceId: string; taskId: string } }>("/spaces/:spaceId/agents/tasks/:taskId/unblock", async (req) => {
    const caller = resolveSpaceCaller(app, req, req.params.spaceId);
    const input = parseBody(taskUnblockInput, req.body ?? {});
    return { task: app.agentCollab.unblockTask(caller, req.params.spaceId, req.params.taskId, input) };
  });

  app.post<{ Params: { spaceId: string; taskId: string } }>("/spaces/:spaceId/agents/tasks/:taskId/handoff", async (req) => {
    const caller = resolveSpaceCaller(app, req, req.params.spaceId);
    const input = parseBody(taskHandoffInput, req.body);
    return { task: app.agentCollab.handoffTask(caller, req.params.spaceId, req.params.taskId, input) };
  });

  for (const [path, change] of [
    ["pause", app.agentCollab.pauseTask],
    ["resume", app.agentCollab.resumeTask],
  ] as const) {
    app.post<{ Params: { spaceId: string; taskId: string } }>(`/spaces/:spaceId/agents/tasks/:taskId/${path}`, async (req) => ({
      task: change(resolveSpaceCaller(app, req, req.params.spaceId), req.params.spaceId, req.params.taskId),
    }));
  }

  app.post<{ Params: { spaceId: string } }>("/spaces/:spaceId/agents/refresh-plans", async (req) =>
    app.agentCollab.refreshPlans(requireAgentMember(app, req, req.params.spaceId).id, req.params.spaceId),
  );

  // --- Conversations of a person with their agents (agent-chats.ts) ---

  const chats = app.agentChats;
  type InChat = { Params: { spaceId: string; chatId: string } };
  /** A person's conversations are theirs to open and to talk in: signed in, not through a token. */
  const inPerson = (req: FastifyRequest, spaceId: string) => {
    requireAgentMember(app, req, spaceId);
    return resolveSpaceCaller(app, req, spaceId);
  };
  app.get<{ Params: { spaceId: string } }>("/spaces/:spaceId/agents/chats", async (req) => ({ chats: chats.list(inPerson(req, req.params.spaceId), req.params.spaceId) }));
  app.get<{ Params: { spaceId: string } }>("/spaces/:spaceId/agents/chats/archived", async (req) => ({
    chats: chats.archived(resolveSpaceCaller(app, req, req.params.spaceId), req.params.spaceId),
  }));
  /** Person-only batch restore: archive state is per user, so one member never unarchives another. */
  const personCaller = (req: FastifyRequest, spaceId: string) => {
    const caller = resolveSpaceCaller(app, req, spaceId);
    if (caller.type !== "human") throw new HttpError(403, "human_only", "Only a person may restore or delete conversations.");
    return caller;
  };
  app.post<{ Params: { spaceId: string } }>("/spaces/:spaceId/agents/chats/archived/unarchive", async (req) =>
    chats.unarchiveMany(personCaller(req, req.params.spaceId), req.params.spaceId, parseBody(agentChatIdsInput, req.body).ids),
  );
  app.post<{ Params: { spaceId: string } }>("/spaces/:spaceId/agents/chats/archived/delete", async (req) =>
    chats.removeMany(personCaller(req, req.params.spaceId), req.params.spaceId, parseBody(agentChatIdsInput, req.body).ids),
  );
  // Read-only conversation search & paginated history accessible to both humans and MCP/agent tokens (same space & project visibility rules).
  app.get<{ Params: { spaceId: string } }>("/spaces/:spaceId/agents/chats/query", async (req) => {
    const caller = resolveSpaceCaller(app, req, req.params.spaceId);
    return chats.query(caller, req.params.spaceId, parseBody(agentChatQueryInput, req.query), { onOthersTask: onOthersTask(app, req, caller.userId) });
  });
  app.get<InChat>("/spaces/:spaceId/agents/chats/:chatId/messages", async (req) => {
    const caller = resolveSpaceCaller(app, req, req.params.spaceId);
    return chats.readMessages(caller, req.params.spaceId, req.params.chatId, parseBody(agentChatMessagesQueryInput, req.query), {
      onOthersTask: onOthersTask(app, req, caller.userId),
    });
  });
  app.post<{ Params: { spaceId: string } }>("/spaces/:spaceId/agents/chats", async (req) => ({
    chat: chats.create(inPerson(req, req.params.spaceId), req.params.spaceId, parseBody(agentChatInput, req.body)),
  }));
  app.post<{ Params: { spaceId: string } }>("/spaces/:spaceId/agents/chats/import", async (req) => {
    const caller = inPerson(req, req.params.spaceId);
    if (!req.isMultipart()) throw new HttpError(400, "no_file", "Upload a chat backup .zip file.");
    const { maxZipBytes } = resolveChatBackupLimits(app.config);
    const workDir = path.join(app.config.dataDir, "tmp", `chat-upload-${randomUUID()}`);
    fs.mkdirSync(workDir, { recursive: true });
    let zipPath: string | null = null;
    let projectId: string | null = null;
    let agentId: string | null = null;
    let title: string | null = null;
    try {
      for await (const part of req.parts({ limits: { fileSize: maxZipBytes, files: 1, parts: 10 } })) {
        if (part.type === "field") {
          const val = String(part.value ?? "").trim();
          if (part.fieldname === "projectId" && val) projectId = val;
          else if (part.fieldname === "agentId" && val) agentId = val;
          else if (part.fieldname === "title" && val) title = val;
          continue;
        }
        const disk = path.join(workDir, "upload.zip");
        await pipeline(part.file, fs.createWriteStream(disk));
        const size = fs.statSync(disk).size;
        if (part.file.truncated || size > maxZipBytes) {
          throw new HttpError(413, "too_large", `Archive exceeds the maximum upload size (${Math.round(maxZipBytes / 1024 / 1024)} MB).`);
        }
        zipPath = disk;
      }
      if (!zipPath) throw new HttpError(400, "no_file", "Upload a chat backup .zip file.");
      return await importChatArchive(app, caller, req.params.spaceId, zipPath, { projectId, agentId, title });
    } finally {
      await fs.promises.rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
  });
  app.get<InChat>("/spaces/:spaceId/agents/chats/:chatId/export", async (req, reply) => {
    const caller = inPerson(req, req.params.spaceId);
    const bundle = await exportChatArchive(app, caller, req.params.spaceId, req.params.chatId);
    return reply
      .header("content-type", "application/zip")
      .header("content-disposition", attachmentHeader(bundle.filename))
      .header("cache-control", "no-store")
      .header("x-chat-export-files", String(bundle.manifest.files.length))
      .header("x-chat-export-missing", String(bundle.manifest.missingFiles.length))
      .send(bundle.zip);
  });
  app.get<InChat & { Querystring: { limit?: string; beforeSeq?: string; afterSeq?: string; known?: string; live?: string } }>("/spaces/:spaceId/agents/chats/:chatId", async (req) => {
    const parseIntOpt = (v?: string) => {
      if (v === undefined || v === "") return undefined;
      const n = Number(v);
      return Number.isInteger(n) && n >= 0 ? n : undefined;
    };
    return chats.read(inPerson(req, req.params.spaceId), req.params.spaceId, req.params.chatId, {
      limit: parseIntOpt(req.query.limit),
      beforeSeq: parseIntOpt(req.query.beforeSeq),
      afterSeq: parseIntOpt(req.query.afterSeq),
      known: req.query.known,
      live: req.query.live,
    });
  });
  app.patch<InChat>("/spaces/:spaceId/agents/chats/:chatId", async (req) => {
    const { spaceId, chatId } = req.params;
    // The agent that answers in it finds a name for it, and changes nothing else.
    if (req.tokenScope?.agentId) return { chat: chats.name(resolveSpaceCaller(app, req, spaceId), spaceId, chatId, parseBody(agentChatUpdateInput.pick({ title: true }).required(), req.body).title) };
    return { chat: chats.update(inPerson(req, spaceId), spaceId, chatId, parseBody(agentChatUpdateInput, req.body)) };
  });
  app.delete<InChat>("/spaces/:spaceId/agents/chats/:chatId", async (req) => {
    chats.remove(inPerson(req, req.params.spaceId), req.params.spaceId, req.params.chatId);
    return { ok: true };
  });
  app.post<InChat>("/spaces/:spaceId/agents/chats/:chatId/messages", async (req) => {
    const caller = inPerson(req, req.params.spaceId);
    const input = await withFiles(caller, req.params.spaceId, parseBody(agentChatMessageInput, req.body));
    return { message: chats.send(caller, req.params.spaceId, req.params.chatId, input) };
  });
  app.post<InChat>("/spaces/:spaceId/agents/chats/:chatId/pause", async (req) =>
    chats.pause(inPerson(req, req.params.spaceId), req.params.spaceId, req.params.chatId),
  );
  app.post<InChat>("/spaces/:spaceId/agents/chats/:chatId/queue", async (req) =>
    chats.manageQueue(inPerson(req, req.params.spaceId), req.params.spaceId, req.params.chatId, parseBody(agentChatQueueInput, req.body)),
  );
  app.post<InChat>("/spaces/:spaceId/agents/chats/:chatId/recall", async (req) =>
    chats.recall(inPerson(req, req.params.spaceId), req.params.spaceId, req.params.chatId, parseBody(agentChatRecallInput, req.body)),
  );
  app.post<InChat>("/spaces/:spaceId/agents/chats/:chatId/branches/switch", async (req) =>
    chats.switchBranch(inPerson(req, req.params.spaceId), req.params.spaceId, req.params.chatId, parseBody(agentChatBranchSwitchInput, req.body)),
  );
  // For the agent that answers.
  app.get<InChat>("/spaces/:spaceId/agents/chats/:chatId/context", async (req) => ({
    context: chats.context(resolveSpaceCaller(app, req, req.params.spaceId), req.params.spaceId, req.params.chatId),
  }));
  app.post<InChat>("/spaces/:spaceId/agents/chats/:chatId/summary", async (req) => ({
    chat: chats.summarize(resolveSpaceCaller(app, req, req.params.spaceId), req.params.spaceId, req.params.chatId, parseBody(agentChatSummaryInput, req.body)),
  }));
  app.post<InChat>("/spaces/:spaceId/agents/chats/:chatId/actions", async (req) =>
    chats.act(resolveSpaceCaller(app, req, req.params.spaceId), req.params.spaceId, req.params.chatId, parseBody(agentChatActionsInput, req.body)),
  );
  app.post<InChat>("/spaces/:spaceId/agents/chats/:chatId/quota-handoff", async (req) =>
    chats.quotaHandoff(resolveSpaceCaller(app, req, req.params.spaceId), req.params.spaceId, req.params.chatId, parseBody(agentChatRecallInput, req.body).messageId),
  );
  app.post<InChat>("/spaces/:spaceId/agents/chats/:chatId/activity", async (req) => {
    /**
     * Older runners still post a nameless completion after a plan tool. Drop those rows so the
     * rest of the live trace keeps updating until the runner itself is replaced.
     * @param body Raw activity payload from the runner.
     * @returns The same payload without tools whose name is empty.
     */
    const withoutNamelessTools = (body: unknown) => {
      if (!body || typeof body !== "object" || !Array.isArray((body as { tools?: unknown }).tools)) return body;
      const raw = body as { tools: unknown[] };
      return { ...raw, tools: raw.tools.filter((tool) => tool && typeof tool === "object" && typeof (tool as { name?: unknown }).name === "string" && (tool as { name: string }).name.trim()) };
    };
    return chats.reportActivity(resolveSpaceCaller(app, req, req.params.spaceId), req.params.spaceId, req.params.chatId, parseBody(agentChatActivityInput, withoutNamelessTools(req.body)));
  });
  /** Where the code a conversation is about is on this computer; "new" is one that isn't begun yet. */
  const chatWorkspace = (req: FastifyRequest<InChat & { Querystring: { projectId?: string; repository?: string; repo?: string; path?: string; commit?: string } }>) => {
    const { spaceId, chatId } = req.params;
    const caller = inPerson(req, spaceId);
    const asked = req.query.repo?.trim() || req.query.repository?.trim() || "";
    const bound = chatId === "new" ? null : chats.workspaceOf(caller, spaceId, chatId);
    const projectId = chatId === "new" ? (req.query.projectId ?? null) : bound!.projectId;
    const project = projectId ? app.agentCollab.listProjects(spaceId, caller.userId).find((p) => p.id === projectId) : undefined;
    const fallback = (bound?.repository ?? project?.repository) || null;
    const chosen = asked ? askedWorkspaceRepo(caller, spaceId, projectId, chatId === "new" ? null : fallback, { repo: asked }) : fallback;
    return { caller, projectId, repository: chosen, defaultRepository: project?.repository ?? null, ownRepository: fallback };
  };
  const chatRoot = (req: Parameters<typeof chatWorkspace>[0]) => {
    const { caller, projectId, repository } = chatWorkspace(req);
    return resolveLocalWorkspace(app, { viewerId: caller.userId, chat: true, spaceId: req.params.spaceId, projectId, repository });
  };
  app.get<InChat & { Querystring: { projectId?: string; repository?: string; repo?: string } }>("/spaces/:spaceId/agents/chats/:chatId/tree", async (req) => listWorkspaceTree(await chatRoot(req)));
  app.get<InChat & { Querystring: { projectId?: string; repository?: string; repo?: string; commit?: string; summary?: string; history?: string; historyOffset?: string } }>("/spaces/:spaceId/agents/chats/:chatId/files", async (req) => {
    const { spaceId, chatId } = req.params;
    const { caller, projectId, repository, defaultRepository, ownRepository } = chatWorkspace(req);
    const root = await resolveLocalWorkspace(app, { viewerId: caller.userId, chat: true, spaceId, projectId, repository });
    const own = sameRepo(repository, ownRepository);
    if (chatId === "new" && req.query.history === "1" && projectId) {
      const historyOffset = Number(req.query.historyOffset ?? 0);
      if (!Number.isSafeInteger(historyOffset) || historyOffset < 0) {
        throw new HttpError(400, "invalid_history_offset", "Choose a valid project history offset.");
      }
      if (historyOffset > 0 && root && !req.query.commit) {
        return listWorkspaceChanges(root, { projectHistory: true, historyOffset });
      }
      const tasks = app.agentCollab.listTasks(spaceId, {
        projectId,
        viewer: app.agentCollab.viewerOf(caller, false),
      }).filter((task) => sameRepo(task.project?.repository, repository) || (!task.project?.repository && !repository));
      const chatCommits = chats.list(caller, spaceId)
        .filter((chat) => !chat.readOnly && chat.projectId === projectId && sameRepo(chat.repository ?? defaultRepository, repository))
        .flatMap((chat) => chats.commitsOf(caller, spaceId, chat.id));
      const commits = new Map([...tasks.flatMap(taskLinkedCommits), ...chatCommits].map((commit) => [commit.id, commit]));
      const files = tasks.flatMap((task) => [
        ...(task.activity?.files ?? []),
        ...(task.handoff?.files ?? []),
        ...(task.rounds ?? []).flatMap((round) => round.filesChanged),
      ]);
      return listWorkspaceChanges(root, {
        commit: req.query.commit, projectHistory: true, historyOffset, fallbackCommits: [...commits.values()], fallbackFiles: [...new Set(files)],
      });
    }
    if (chatId !== "new" && !own) return listWorkspaceChanges(root, { commit: req.query.commit });
    const fallbackCommits = chatId === "new" ? [] : chats.commitsOf(caller, spaceId, chatId);
    return listWorkspaceChanges(root, { commit: req.query.commit, fallbackCommits, linkedOnly: true, chatId: chatId === "new" ? undefined : chatId });
  });
  app.get<InChat & { Querystring: { projectId?: string; repository?: string; repo?: string; path?: string; commit?: string } }>("/spaces/:spaceId/agents/chats/:chatId/file", async (req) => {
    const root = await chatRoot(req);
    const filePath = req.query.path?.trim();
    if (!filePath) throw new HttpError(400, "path_required", "Query parameter `path` is required.");
    const { chatId, spaceId } = req.params;
    const caller = inPerson(req, spaceId);
    const { repository, ownRepository } = chatWorkspace(req);
    let commit = req.query.commit;
    // "new" has no commits of its own: it browses the history of the project's repository.
    if (commit && chatId !== "new" && sameRepo(repository, ownRepository)) {
      const changes = await listWorkspaceChanges(root, { commit, fallbackCommits: chats.commitsOf(caller, spaceId, chatId), linkedOnly: true, chatId });
      if (!changes.resolvedCommit) throw new HttpError(404, "commit_not_found", "This commit is not linked to the conversation.");
      commit = changes.resolvedCommit.id;
    }
    return {
      file: await openWorkspaceOrRemoteFile(app, {
        viewerId: caller.userId,
        rootDir: root,
        filePath,
        commit,
        agentId: chatAgentId(app, req.params.chatId),
        repo: repository,
      }),
    };
  });

  app.post<{ Params: { spaceId: string; taskId: string } }>("/spaces/:spaceId/agents/tasks/:taskId/accept-handoff", async (req) => {
    const caller = resolveSpaceCaller(app, req, req.params.spaceId);
    const input = parseBody(taskAcceptHandoffInput, req.body ?? {});
    return { task: app.agentCollab.acceptHandoff(caller, req.params.spaceId, req.params.taskId, input) };
  });

  app.get<{
    Params: { spaceId: string; taskId: string };
    Querystring: { recentMessages?: string; maxChars?: string; knownHashes?: string; sinceSeq?: string; compact?: string };
  }>("/spaces/:spaceId/agents/tasks/:taskId/context", async (req) => {
    const caller = resolveSpaceCaller(app, req, req.params.spaceId);
    app.agentCollab.getTask(req.params.spaceId, req.params.taskId, caller);
    const recent = req.query.recentMessages ? Number(req.query.recentMessages) : undefined;
    const maxChars = req.query.maxChars ? Number(req.query.maxChars) : undefined;
    const sinceSeq = req.query.sinceSeq ? Number(req.query.sinceSeq) : undefined;
    const rawHashes = req.query.knownHashes || (typeof req.headers["x-context-hashes"] === "string" ? req.headers["x-context-hashes"] : undefined);
    let knownHashes: Record<string, unknown> | undefined;
    if (rawHashes) {
      try {
        const parsed = JSON.parse(rawHashes) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) knownHashes = parsed as Record<string, unknown>;
      } catch {
        // Ignore malformed cache hash hints.
      }
    }
    return {
      contextPack: app.agentCollab.buildContextPack(
        req.params.spaceId,
        req.params.taskId,
        recent !== undefined && Number.isFinite(recent) ? recent : undefined,
        caller.type === "agent" ? caller.agentId : undefined,
        caller.userId,
        {
          ...(maxChars !== undefined && Number.isFinite(maxChars) ? { maxChars } : {}),
          ...(sinceSeq !== undefined && Number.isFinite(sinceSeq) ? { sinceSeq } : {}),
          ...(knownHashes ? { knownHashes } : {}),
          ...(req.query.compact === "0" ? { compact: false } : {}),
        },
      ),
    };
  });

  // --- Messages & Audit Log ---

  app.post<{ Params: { spaceId: string } }>("/spaces/:spaceId/agents/messages", async (req) => {
    const caller = resolveSpaceCaller(app, req, req.params.spaceId);
    const input = parseBody(messageSendInput, req.body);
    return { message: app.agentCollab.sendMessage(caller, req.params.spaceId, await withFiles(caller, req.params.spaceId, input)) };
  });

  app.get<{ Params: { spaceId: string }; Querystring: { since?: string; limit?: string; markRead?: string; recoverChats?: string; others?: string } }>(
    "/spaces/:spaceId/agents/messages/inbox",
    async (req) => {
      const caller = resolveSpaceCaller(app, req, req.params.spaceId);
      app.agentCollab.requireOwnView(caller, req.params.spaceId, { all: others(req.query) }, "message_inbox");
      const limit = req.query.limit ? Number(req.query.limit) : 50;
      return app.agentCollab.getInbox(caller, req.params.spaceId, {
        since: req.query.since || undefined,
        limit: Number.isFinite(limit) ? limit : 50,
        markRead: req.query.markRead !== "0",
        recoverChats: req.query.recoverChats === "1",
        all: others(req.query),
      });
    },
  );

  app.get<{
    Params: { spaceId: string };
    Querystring: { taskId?: string; threadId?: string; project?: string; withTasks?: string; limit?: string; since?: string; excludeNoise?: string; others?: string };
  }>("/spaces/:spaceId/agents/messages/thread", async (req) => {
    const caller = resolveSpaceCaller(app, req, req.params.spaceId);
    app.agentCollab.requireOwnView(caller, req.params.spaceId, { taskId: req.query.taskId || undefined, all: others(req.query) }, "message_thread");
    const limit = req.query.limit ? Number(req.query.limit) : 30;
    return app.agentCollab.getThread(req.params.spaceId, {
      taskId: req.query.taskId || undefined,
      threadId: req.query.threadId || undefined,
      projectId: req.query.project || undefined,
      withTasks: req.query.withTasks === "1",
      recentLimit: Number.isFinite(limit) ? limit : 30,
      since: req.query.since || undefined,
      excludeNoise: req.query.excludeNoise === "1",
      viewer: app.agentCollab.viewerOf(caller, others(req.query)),
    });
  });

  app.get<{ Params: { spaceId: string }; Querystring: { project?: string; limit?: string; others?: string } }>("/spaces/:spaceId/agents/messages/talks", async (req) => {
    const caller = resolveSpaceCaller(app, req, req.params.spaceId);
    app.agentCollab.requireOwnView(caller, req.params.spaceId, { all: others(req.query) }, "message_thread");
    const limit = Number(req.query.limit || 50);
    return app.agentCollab.listTalks(req.params.spaceId, {
      projectId: req.query.project || undefined,
      limit: Number.isFinite(limit) ? limit : 50,
      viewer: app.agentCollab.viewerOf(caller, others(req.query)),
    });
  });

  app.get<{
    Params: { spaceId: string };
    Querystring: { taskId?: string; agentId?: string; project?: string; types?: string; cursor?: string; limit?: string; others?: string };
  }>("/spaces/:spaceId/agents/events", async (req) => {
    const caller = resolveSpaceCaller(app, req, req.params.spaceId);
    app.agentCollab.requireOwnView(
      caller,
      req.params.spaceId,
      { taskId: req.query.taskId || undefined, agentId: req.query.agentId || undefined, all: others(req.query) },
      "agent_events",
    );
    const limit = req.query.limit ? Number(req.query.limit) : 100;
    return app.agentCollab.listEvents(req.params.spaceId, {
      taskId: req.query.taskId || undefined,
      agentId: req.query.agentId || undefined,
      projectId: req.query.project || undefined,
      types: oneOf(AGENT_EVENT_TYPES, "types", req.query.types),
      before: req.query.cursor || undefined,
      viewer: app.agentCollab.viewerOf(caller, others(req.query)),
      limit: Number.isFinite(limit) ? limit : 100,
    });
  });

  // --- Scheduled Wakeups (agent-schedules.ts) ---

  app.get<{ Params: { spaceId: string } }>("/spaces/:spaceId/agents/schedules", async (req) => {
    const caller = resolveSpaceCaller(app, req, req.params.spaceId);
    const query = parseBody(agentScheduleListQuery, req.query ?? {});
    return app.agentSchedules.list(caller, req.params.spaceId, query);
  });

  app.post<{ Params: { spaceId: string } }>("/spaces/:spaceId/agents/schedules", async (req) => {
    const caller = resolveSpaceCaller(app, req, req.params.spaceId);
    const input = parseBody(agentScheduleCreateInput, req.body);
    return { schedule: app.agentSchedules.create(caller, req.params.spaceId, input) };
  });

  app.get<{ Params: { spaceId: string; scheduleId: string } }>("/spaces/:spaceId/agents/schedules/:scheduleId", async (req) => {
    const caller = resolveSpaceCaller(app, req, req.params.spaceId);
    return app.agentSchedules.get(caller, req.params.spaceId, req.params.scheduleId);
  });

  app.patch<{ Params: { spaceId: string; scheduleId: string } }>("/spaces/:spaceId/agents/schedules/:scheduleId", async (req) => {
    const caller = resolveSpaceCaller(app, req, req.params.spaceId);
    const input = parseBody(agentScheduleUpdateInput, req.body);
    return { schedule: app.agentSchedules.update(caller, req.params.spaceId, req.params.scheduleId, input) };
  });

  app.post<{ Params: { spaceId: string; scheduleId: string } }>("/spaces/:spaceId/agents/schedules/:scheduleId/pause", async (req) => {
    const caller = resolveSpaceCaller(app, req, req.params.spaceId);
    return { schedule: app.agentSchedules.pause(caller, req.params.spaceId, req.params.scheduleId) };
  });

  app.post<{ Params: { spaceId: string; scheduleId: string } }>("/spaces/:spaceId/agents/schedules/:scheduleId/resume", async (req) => {
    const caller = resolveSpaceCaller(app, req, req.params.spaceId);
    const input = parseBody(agentScheduleResumeInput, req.body ?? {});
    return { schedule: app.agentSchedules.resume(caller, req.params.spaceId, req.params.scheduleId, input) };
  });

  app.post<{ Params: { spaceId: string; scheduleId: string } }>("/spaces/:spaceId/agents/schedules/:scheduleId/cancel", async (req) => {
    const caller = resolveSpaceCaller(app, req, req.params.spaceId);
    return { schedule: app.agentSchedules.cancel(caller, req.params.spaceId, req.params.scheduleId) };
  });

  app.delete<{ Params: { spaceId: string; scheduleId: string } }>("/spaces/:spaceId/agents/schedules/:scheduleId", async (req) => {
    const caller = resolveSpaceCaller(app, req, req.params.spaceId);
    return app.agentSchedules.remove(caller, req.params.spaceId, req.params.scheduleId);
  });

  app.get<{ Params: { spaceId: string; scheduleId: string } }>("/spaces/:spaceId/agents/schedules/:scheduleId/runs", async (req) => {
    const caller = resolveSpaceCaller(app, req, req.params.spaceId);
    const query = parseBody(agentScheduleRunsQuery, req.query ?? {});
    return app.agentSchedules.listRuns(caller, req.params.spaceId, req.params.scheduleId, query);
  });

  // --- Global & Project Rules (Read / Authorized Edit / Version History & Rollback) ---

  app.get<{ Params: { spaceId: string } }>("/spaces/:spaceId/agents/rules", async (req) => {
    const caller = resolveSpaceCaller(app, req, req.params.spaceId);
    const query = parseBody(agentRulesReadQuery, req.query ?? {});
    return app.agentRules.read(caller, req.params.spaceId, query, onOthersTask(app, req, caller.userId));
  });

  app.post<{ Params: { spaceId: string } }>("/spaces/:spaceId/agents/rules", async (req) => {
    const caller = resolveSpaceCaller(app, req, req.params.spaceId);
    const input = parseBody(agentRulesUpdateInput, req.body);
    return app.agentRules.update(caller, req.params.spaceId, input, {
      req,
      viaMcp: Boolean(req.headers[MCP_CLIENT_HEADER]),
      onOthersTask: onOthersTask(app, req, caller.userId),
    });
  });

  app.get<{ Params: { spaceId: string } }>("/spaces/:spaceId/agents/rules/history", async (req) => {
    const caller = resolveSpaceCaller(app, req, req.params.spaceId);
    const query = parseBody(agentRulesHistoryQuery, req.query ?? {});
    return app.agentRules.listHistory(caller, req.params.spaceId, query);
  });

  app.post<{ Params: { spaceId: string } }>("/spaces/:spaceId/agents/rules/restore", async (req) => {
    const caller = resolveSpaceCaller(app, req, req.params.spaceId);
    const input = parseBody(agentRulesRestoreInput, req.body);
    return app.agentRules.restore(caller, req.params.spaceId, input, {
      req,
      viaMcp: Boolean(req.headers[MCP_CLIENT_HEADER]),
      onOthersTask: onOthersTask(app, req, caller.userId),
    });
  });
};
