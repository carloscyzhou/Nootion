import type { FastifyInstance, FastifyPluginAsync, FastifyRequest } from "fastify";
import {
  AGENT_TASK_STATUSES,
  agentHeartbeatInput,
  agentPairInput,
  agentProjectInput,
  agentProjectUpdate,
  agentPairingInput,
  agentRegisterInput,
  agentSpacesInput,
  atLeast,
  createAgentTokenInput,
  messageSendInput,
  spaceAgentSettingsInput,
  taskAcceptHandoffInput,
  taskBlockInput,
  taskClaimInput,
  taskCreateInput,
  taskHandoffInput,
  taskProposeInput,
  taskReviewInput,
  taskSubmitInput,
  taskUnblockInput,
  taskUpdateByHumanInput,
  taskUpdateProgressInput,
  updateAgentByHumanInput,
  WORKSPACE_ROLE_TO_PAGE_ROLE,
  type AgentTaskStatus,
} from "@nootion/shared";
import { agentCallerIn, agentScopeOf, resolveSpaceCaller, type AgentCaller } from "../agents.js";
import { connectScript, PAIRING_CODE, runnerSource } from "../agent-pairing.js";
import { findTokenUser } from "../api-tokens.js";
import { HttpError, notFound, parseBody, requireUser } from "../http.js";
import { canEditSpace, getWorkspaceRole } from "../permissions.js";

const PING = "event: ping\ndata: {}\n\n";

/** Ensures the request is made directly by a signed-in human in the web UI (never via any API or agent token, §6). */
function requireHumanSessionEditor(app: FastifyInstance, req: FastifyRequest, spaceId: string) {
  if (req.tokenScope) {
    throw new HttpError(403, "token_not_allowed", "Managing agent tokens, roles, or space safety settings is restricted to humans.");
  }
  const user = requireUser(req);
  const role = getWorkspaceRole(app.db, user.id, spaceId);
  if (!role) throw notFound();
  if (!atLeast(WORKSPACE_ROLE_TO_PAGE_ROLE[role], "editor")) {
    throw new HttpError(403, "forbidden", "Editor or owner role in this space is required.");
  }
  return user;
}

/** Every space asked for is one the person can edit. */
function requireEditableSpaces(app: FastifyInstance, userId: string, spaceIds: string[]) {
  for (const id of spaceIds) if (!canEditSpace(app.db, userId, id)) throw new HttpError(403, "forbidden", "Editor or owner role in each of these spaces is required.");
  return [...new Set(spaceIds)];
}

/** Who calls an endpoint that names no space (`/api/agents/*`): an agent in one of its spaces, the one asked for or the first where it isn't paused. */
function resolveDirectAgentCaller(app: FastifyInstance, req: FastifyRequest, querySpaceId?: string): { caller: AgentCaller; spaceId: string } {
  const user = requireUser(req);
  const agent = req.tokenScope?.agentId ? { agentId: req.tokenScope.agentId, workspaceIds: req.tokenScope.workspaceIds } : agentScopeOf(app, req);
  if (agent) {
    const spaces = app.agentCollab.spacesOf(agent.agentId);
    const spaceId = querySpaceId ?? (spaces.find((s) => !s.agent.paused) ?? spaces[0])?.spaceId;
    if (!spaceId) throw new HttpError(401, "bad_token", "This agent is in no space any more.");
    return { spaceId, caller: agentCallerIn(app, agent, user.id, spaceId) };
  }
  const spaceId = querySpaceId ?? req.tokenScope?.workspaceIds[0];
  if (!spaceId) {
    throw new HttpError(400, "space_required", "Specify `spaceId` when calling without an agent token.");
  }
  return { spaceId, caller: resolveSpaceCaller(app, req, spaceId) };
}

/** What a stream listens to: the space asked for, or all those of the agent. */
function streamTargets(app: FastifyInstance, req: FastifyRequest, querySpaceId?: string): { spaceId: string; agentId: string | null }[] {
  if (req.tokenScope?.agentId && !querySpaceId) {
    const targets = app.agentCollab.spacesOf(req.tokenScope.agentId).map((s) => ({ spaceId: s.spaceId, agentId: s.agent.id }));
    if (targets.length) return targets;
  }
  const { caller, spaceId } = resolveDirectAgentCaller(app, req, querySpaceId);
  return [{ spaceId, agentId: caller.type === "agent" ? caller.agentId : null }];
}

export const agentRoutes: FastifyPluginAsync = async (app) => {
  // --- Connecting the agents of a computer (agent-pairing.ts) ---

  app.post<{ Params: { spaceId: string } }>("/spaces/:spaceId/agents/pairings", async (req) => {
    const user = requireHumanSessionEditor(app, req, req.params.spaceId);
    const input = parseBody(agentPairingInput, req.body ?? {});
    const spaceIds = requireEditableSpaces(app, user.id, input.spaceIds ?? [req.params.spaceId]);
    return { pairing: app.agentPairing.create(req.params.spaceId, user.id, Date.now(), { spaceIds, newSpaces: input.newSpaces }) };
  });

  app.put<{ Params: { spaceId: string; pairingId: string } }>("/spaces/:spaceId/agents/pairings/:pairingId", async (req) => {
    const user = requireHumanSessionEditor(app, req, req.params.spaceId);
    const input = parseBody(agentSpacesInput, req.body);
    const spaceIds = requireEditableSpaces(app, user.id, input.spaceIds);
    return { pairing: app.agentPairing.choose(req.params.spaceId, user.id, req.params.pairingId, { spaceIds, newSpaces: input.newSpaces }) };
  });

  app.get<{ Params: { spaceId: string; pairingId: string } }>("/spaces/:spaceId/agents/pairings/:pairingId", async (req) => {
    const user = requireHumanSessionEditor(app, req, req.params.spaceId);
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

  app.get("/agents/runner.mjs", async (_req, reply) =>
    reply
      .type("text/javascript; charset=utf-8")
      .header("cache-control", "no-cache")
      .send(await runnerSource()),
  );

  app.post("/agents/pair", { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } }, async (req, reply) => {
    reply.header("cache-control", "no-store");
    return app.agentPairing.redeem(parseBody(agentPairInput, req.body));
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
    req.raw.on("close", () => {
      clearInterval(ping);
      disconnect();
    });
  });

  // WebSocket Push Stream with cursor catch-up (§7.1).
  app.get<{ Querystring: { cursor?: string; spaceId?: string; token?: string } }>(
    "/agents/ws",
    { websocket: true },
    (socket, req) => {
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
    },
  );

  // --- Space-Scoped Endpoints (/api/spaces/:spaceId/agents/*) ---

  app.get<{ Params: { spaceId: string }; Querystring: { includeRevoked?: string } }>(
    "/spaces/:spaceId/agents",
    async (req) => {
      const caller = resolveSpaceCaller(app, req, req.params.spaceId);
      const includeRevoked = req.query.includeRevoked === "1" && caller.type === "human";
      return {
        agents: app.agentCollab.listAgents(req.params.spaceId, { includeRevoked, viewerUserId: req.user?.id }),
        settings: app.agentCollab.getSettings(req.params.spaceId),
      };
    },
  );

  app.post<{ Params: { spaceId: string } }>("/spaces/:spaceId/agents/tokens", async (req) => {
    const user = requireHumanSessionEditor(app, req, req.params.spaceId);
    const input = parseBody(createAgentTokenInput, req.body);
    return app.agentCollab.createAgentToken(req.params.spaceId, user.id, input);
  });

  app.patch<{ Params: { spaceId: string; agentId: string } }>("/spaces/:spaceId/agents/:agentId", async (req) => {
    const user = requireHumanSessionEditor(app, req, req.params.spaceId);
    const input = parseBody(updateAgentByHumanInput, req.body);
    return { agent: app.agentCollab.updateAgentByHuman(req.params.spaceId, user.id, req.params.agentId, input) };
  });

  // The spaces an agent works in, by its owner.
  app.put<{ Params: { spaceId: string; agentId: string } }>("/spaces/:spaceId/agents/:agentId/spaces", async (req) => {
    const user = requireHumanSessionEditor(app, req, req.params.spaceId);
    const input = parseBody(agentSpacesInput, req.body);
    const spaceIds = requireEditableSpaces(app, user.id, input.spaceIds);
    return { agents: app.agentCollab.setAgentSpaces(req.params.spaceId, user.id, req.params.agentId, spaceIds, input.newSpaces) };
  });

  app.delete<{ Params: { spaceId: string; agentId: string } }>("/spaces/:spaceId/agents/:agentId/token", async (req) => {
    const user = requireHumanSessionEditor(app, req, req.params.spaceId);
    return { agent: app.agentCollab.revokeAgentToken(req.params.spaceId, user.id, req.params.agentId) };
  });

  app.get<{ Params: { spaceId: string } }>("/spaces/:spaceId/agents/settings", async (req) => {
    resolveSpaceCaller(app, req, req.params.spaceId);
    return { settings: app.agentCollab.getSettings(req.params.spaceId) };
  });

  app.put<{ Params: { spaceId: string } }>("/spaces/:spaceId/agents/settings", async (req) => {
    const user = requireHumanSessionEditor(app, req, req.params.spaceId);
    const input = parseBody(spaceAgentSettingsInput, req.body);
    return { settings: app.agentCollab.updateSettings(req.params.spaceId, user.id, input) };
  });

  // --- Projects ---

  app.get<{ Params: { spaceId: string } }>("/spaces/:spaceId/agents/projects", async (req) => {
    resolveSpaceCaller(app, req, req.params.spaceId);
    return { projects: app.agentCollab.listProjects(req.params.spaceId) };
  });

  // Its rules and its repository say how agents work: people's to set, as the space's settings.
  app.post<{ Params: { spaceId: string } }>("/spaces/:spaceId/agents/projects", async (req) => {
    const user = requireHumanSessionEditor(app, req, req.params.spaceId);
    return { project: app.agentCollab.createProject(req.params.spaceId, user.id, parseBody(agentProjectInput, req.body)) };
  });

  app.patch<{ Params: { spaceId: string; projectId: string } }>("/spaces/:spaceId/agents/projects/:projectId", async (req) => {
    const user = requireHumanSessionEditor(app, req, req.params.spaceId);
    return { project: app.agentCollab.updateProject(req.params.spaceId, user.id, req.params.projectId, parseBody(agentProjectUpdate, req.body)) };
  });

  app.delete<{ Params: { spaceId: string; projectId: string } }>("/spaces/:spaceId/agents/projects/:projectId", async (req) => {
    const user = requireHumanSessionEditor(app, req, req.params.spaceId);
    app.agentCollab.deleteProject(req.params.spaceId, user.id, req.params.projectId);
    return { ok: true };
  });

  // --- Tasks ---

  app.get<{
    Params: { spaceId: string };
    Querystring: { status?: string; assignee?: string; capability?: string; project?: string };
  }>("/spaces/:spaceId/agents/tasks", async (req) => {
    resolveSpaceCaller(app, req, req.params.spaceId);
    const statuses = req.query.status
      ? req.query.status
          .split(",")
          .map((s) => s.trim())
          .filter((s): s is AgentTaskStatus => (AGENT_TASK_STATUSES as readonly string[]).includes(s))
      : undefined;
    return {
      tasks: app.agentCollab.listTasks(req.params.spaceId, {
        status: statuses?.length ? statuses : undefined,
        assigneeAgentId: req.query.assignee || undefined,
        capability: req.query.capability || undefined,
        projectId: req.query.project || undefined,
      }),
    };
  });

  app.post<{ Params: { spaceId: string } }>("/spaces/:spaceId/agents/tasks", async (req) => {
    const caller = resolveSpaceCaller(app, req, req.params.spaceId);
    const input = parseBody(taskCreateInput, req.body);
    return { task: app.agentCollab.createTask(caller, req.params.spaceId, input) };
  });

  app.post<{ Params: { spaceId: string } }>("/spaces/:spaceId/agents/tasks/propose", async (req) => {
    const caller = resolveSpaceCaller(app, req, req.params.spaceId);
    const input = parseBody(taskProposeInput, req.body);
    return { task: app.agentCollab.proposeTask(caller, req.params.spaceId, input) };
  });

  app.get<{ Params: { spaceId: string; taskId: string } }>("/spaces/:spaceId/agents/tasks/:taskId", async (req) => {
    resolveSpaceCaller(app, req, req.params.spaceId);
    return { task: app.agentCollab.getTask(req.params.spaceId, req.params.taskId) };
  });

  app.patch<{ Params: { spaceId: string; taskId: string } }>("/spaces/:spaceId/agents/tasks/:taskId", async (req) => {
    const caller = resolveSpaceCaller(app, req, req.params.spaceId);
    const input = parseBody(taskUpdateByHumanInput, req.body);
    return { task: app.agentCollab.updateTaskByHumanOrLead(caller, req.params.spaceId, req.params.taskId, input) };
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

  app.post<{ Params: { spaceId: string; taskId: string } }>("/spaces/:spaceId/agents/tasks/:taskId/submit", async (req) => {
    const caller = resolveSpaceCaller(app, req, req.params.spaceId);
    const input = parseBody(taskSubmitInput, req.body);
    return { task: app.agentCollab.submitTask(caller, req.params.spaceId, req.params.taskId, input) };
  });

  app.post<{ Params: { spaceId: string; taskId: string } }>("/spaces/:spaceId/agents/tasks/:taskId/review", async (req) => {
    const caller = resolveSpaceCaller(app, req, req.params.spaceId);
    const input = parseBody(taskReviewInput, req.body);
    return { task: app.agentCollab.reviewTask(caller, req.params.spaceId, req.params.taskId, input) };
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

  app.post<{ Params: { spaceId: string; taskId: string } }>(
    "/spaces/:spaceId/agents/tasks/:taskId/accept-handoff",
    async (req) => {
      const caller = resolveSpaceCaller(app, req, req.params.spaceId);
      const input = parseBody(taskAcceptHandoffInput, req.body ?? {});
      return { task: app.agentCollab.acceptHandoff(caller, req.params.spaceId, req.params.taskId, input) };
    },
  );

  app.get<{ Params: { spaceId: string; taskId: string }; Querystring: { recentMessages?: string } }>(
    "/spaces/:spaceId/agents/tasks/:taskId/context",
    async (req) => {
      const caller = resolveSpaceCaller(app, req, req.params.spaceId);
      const recent = req.query.recentMessages ? Number(req.query.recentMessages) : 10;
      return {
        contextPack: app.agentCollab.buildContextPack(
          req.params.spaceId,
          req.params.taskId,
          Number.isFinite(recent) ? recent : 10,
          caller.type === "agent" ? caller.agentId : undefined,
        ),
      };
    },
  );

  // --- Messages & Audit Log ---

  app.post<{ Params: { spaceId: string } }>("/spaces/:spaceId/agents/messages", async (req) => {
    const caller = resolveSpaceCaller(app, req, req.params.spaceId);
    const input = parseBody(messageSendInput, req.body);
    return { message: app.agentCollab.sendMessage(caller, req.params.spaceId, input) };
  });

  app.get<{ Params: { spaceId: string }; Querystring: { since?: string; limit?: string; markRead?: string } }>(
    "/spaces/:spaceId/agents/messages/inbox",
    async (req) => {
      const caller = resolveSpaceCaller(app, req, req.params.spaceId);
      const limit = req.query.limit ? Number(req.query.limit) : 50;
      return app.agentCollab.getInbox(caller, req.params.spaceId, {
        since: req.query.since || undefined,
        limit: Number.isFinite(limit) ? limit : 50,
        markRead: req.query.markRead !== "0",
      });
    },
  );

  app.get<{ Params: { spaceId: string }; Querystring: { taskId?: string; threadId?: string; project?: string; limit?: string } }>(
    "/spaces/:spaceId/agents/messages/thread",
    async (req) => {
      resolveSpaceCaller(app, req, req.params.spaceId);
      const limit = req.query.limit ? Number(req.query.limit) : 30;
      return app.agentCollab.getThread(req.params.spaceId, {
        taskId: req.query.taskId || undefined,
        threadId: req.query.threadId || undefined,
        projectId: req.query.project || undefined,
        recentLimit: Number.isFinite(limit) ? limit : 30,
      });
    },
  );

  app.get<{ Params: { spaceId: string }; Querystring: { taskId?: string; agentId?: string; project?: string; limit?: string } }>(
    "/spaces/:spaceId/agents/events",
    async (req) => {
      resolveSpaceCaller(app, req, req.params.spaceId);
      const limit = req.query.limit ? Number(req.query.limit) : 100;
      return {
        events: app.agentCollab.listEvents(req.params.spaceId, {
          taskId: req.query.taskId || undefined,
          agentId: req.query.agentId || undefined,
          projectId: req.query.project || undefined,
          limit: Number.isFinite(limit) ? limit : 100,
        }),
      };
    },
  );
};
