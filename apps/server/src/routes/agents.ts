import type { FastifyInstance, FastifyPluginAsync, FastifyRequest } from "fastify";
import { and, eq, isNull } from "drizzle-orm";
import {
  AGENT_TASK_STATUSES,
  agentHeartbeatInput,
  agentPairInput,
  agentRegisterInput,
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
import { resolveSpaceCaller, type AgentCaller } from "../agents.js";
import { connectScript, PAIRING_CODE, runnerSource } from "../agent-pairing.js";
import { findTokenUser } from "../api-tokens.js";
import { agents } from "../db/schema.js";
import { HttpError, notFound, parseBody, requireUser } from "../http.js";
import { getWorkspaceRole } from "../permissions.js";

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

/** Resolves an agent caller from a dedicated `nta_…` token on non-space-prefixed endpoints (`/api/agents/*`). */
function resolveDirectAgentCaller(app: FastifyInstance, req: FastifyRequest, querySpaceId?: string): { caller: AgentCaller; spaceId: string } {
  const user = requireUser(req);
  if (req.tokenScope?.agentId) {
    const row = app.db.select().from(agents).where(and(eq(agents.id, req.tokenScope.agentId), isNull(agents.revokedAt))).get();
    if (!row) throw new HttpError(401, "bad_token", "Agent token is revoked.");
    return {
      spaceId: row.spaceId,
      caller: {
        type: "agent",
        agentId: row.id,
        userId: user.id,
        spaceId: row.spaceId,
        role: row.role,
        name: row.name,
      },
    };
  }
  const spaceId = querySpaceId ?? req.tokenScope?.workspaceIds[0];
  if (!spaceId) {
    throw new HttpError(400, "space_required", "Specify `spaceId` when calling without a single-space agent token.");
  }
  return { spaceId, caller: resolveSpaceCaller(app, req, spaceId) };
}

export const agentRoutes: FastifyPluginAsync = async (app) => {
  // --- Connecting the agents of a computer (agent-pairing.ts) ---

  app.post<{ Params: { spaceId: string } }>("/spaces/:spaceId/agents/pairings", async (req) => {
    const user = requireHumanSessionEditor(app, req, req.params.spaceId);
    return { pairing: app.agentPairing.create(req.params.spaceId, user.id) };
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
    const { caller, spaceId } = resolveDirectAgentCaller(app, req, req.query.spaceId);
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
      spaceId,
      agentId: caller.type === "agent" ? caller.agentId : null,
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
      let spaceId: string;
      let agentId: string | null = null;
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
        const resolved = resolveDirectAgentCaller(app, req, req.query.spaceId);
        spaceId = resolved.spaceId;
        agentId = resolved.caller.type === "agent" ? resolved.caller.agentId : null;
      } catch {
        socket.close(4401, "Unauthorized");
        return;
      }

      const disconnect = app.agentCollab.subscribeStream({
        spaceId,
        agentId,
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
        agents: app.agentCollab.listAgents(req.params.spaceId, { includeRevoked }),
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

  // --- Tasks ---

  app.get<{
    Params: { spaceId: string };
    Querystring: { status?: string; assignee?: string; capability?: string };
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
      resolveSpaceCaller(app, req, req.params.spaceId);
      const recent = req.query.recentMessages ? Number(req.query.recentMessages) : 10;
      return {
        contextPack: app.agentCollab.buildContextPack(
          req.params.spaceId,
          req.params.taskId,
          Number.isFinite(recent) ? recent : 10,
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

  app.get<{ Params: { spaceId: string }; Querystring: { taskId?: string; threadId?: string; limit?: string } }>(
    "/spaces/:spaceId/agents/messages/thread",
    async (req) => {
      resolveSpaceCaller(app, req, req.params.spaceId);
      const limit = req.query.limit ? Number(req.query.limit) : 30;
      return app.agentCollab.getThread(req.params.spaceId, {
        taskId: req.query.taskId || undefined,
        threadId: req.query.threadId || undefined,
        recentLimit: Number.isFinite(limit) ? limit : 30,
      });
    },
  );

  app.get<{ Params: { spaceId: string }; Querystring: { taskId?: string; agentId?: string; limit?: string } }>(
    "/spaces/:spaceId/agents/events",
    async (req) => {
      resolveSpaceCaller(app, req, req.params.spaceId);
      const limit = req.query.limit ? Number(req.query.limit) : 100;
      return {
        events: app.agentCollab.listEvents(req.params.spaceId, {
          taskId: req.query.taskId || undefined,
          agentId: req.query.agentId || undefined,
          limit: Number.isFinite(limit) ? limit : 100,
        }),
      };
    },
  );
};
