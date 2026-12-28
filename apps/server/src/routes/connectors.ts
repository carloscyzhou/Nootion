import { and, eq, inArray, ne } from "drizzle-orm";
import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import {
  t,
  connectorCallbackSchema,
  connectorCallSchema,
  createConnectorSchema,
  parseConnectorCallbackUrl,
  updateConnectorSchema,
  type ConnectorCallResponse,
  type ConnectorResponse,
  type ConnectorsResponse,
} from "@nootion/shared";
import { conversationScope } from "../agents.js";
import { agents, agentTasks } from "../db/schema.js";
import { HttpError, parseBody, requireUser } from "../http.js";

/** The MCP servers of a person (connectors.ts). Tokens and agents list and use them; only the person changes them. */
export const connectorRoutes: FastifyPluginAsync = async (app) => {
  type Id = { Params: { id: string } };

  app.get("/connectors", async (req): Promise<ConnectorsResponse> => {
    const list = app.connectors.list(requireUser(req).id);
    // An address may hold a key.
    return { connectors: req.tokenScope ? list.map((c) => ({ ...c, url: null })) : list };
  });

  app.post("/connectors", async (req): Promise<ConnectorResponse> => {
    const user = requireUser(req);
    refuseForOthers(req, user.id);
    return app.connectors.create(user.id, parseBody(createConnectorSchema, req.body));
  });

  app.post("/connectors/callback", async (req): Promise<ConnectorResponse> => {
    const user = app.config.desktop ? req.user : requireUser(req);
    const body = parseBody(connectorCallbackSchema, req.body);
    let { state, code, error } = body;
    if (body.callbackUrl) {
      const parsed = parseConnectorCallbackUrl(body.callbackUrl);
      if (!parsed?.state || (!parsed.code && !parsed.error)) {
        throw new HttpError(400, "invalid_callback_url", t("connectors.error.invalidCallbackUrl"));
      }
      state = parsed.state;
      code = parsed.code;
      error = parsed.error;
    }
    if (!state) throw new HttpError(400, "invalid_callback_url", t("connectors.error.invalidCallbackUrl"));
    if (!code) throw new HttpError(400, "login_failed", error || t("connectors.state.failed"));
    return app.connectors.signedIn(user?.id ?? null, state, code, body.connectorId);
  });

  app.patch<Id>("/connectors/:id", async (req): Promise<ConnectorResponse> =>
    app.connectors.update(requireUser(req).id, req.params.id, parseBody(updateConnectorSchema, req.body)),
  );

  app.delete<Id>("/connectors/:id", async (req) => {
    await app.connectors.remove(requireUser(req).id, req.params.id);
    return { ok: true };
  });

  app.post<Id>("/connectors/:id/check", async (req): Promise<ConnectorResponse> => app.connectors.check(requireUser(req).id, req.params.id));

  app.post<Id>("/connectors/:id/call", async (req): Promise<ConnectorCallResponse> => {
    const user = requireUser(req);
    const input = parseBody(connectorCallSchema, req.body);
    refuseForOthers(req, user.id);
    return app.connectors.call(user.id, req.params.id, input.tool, input.arguments ?? {});
  });

  /** An agent at work for someone else doesn't take them to its owner's accounts. */
  function refuseForOthers(req: FastifyRequest, userId: string) {
    const conversation = conversationScope(app, req);
    const identityId = req.tokenScope?.agentId;
    if (!conversation && !identityId) return;
    const ids = conversation
      ? [conversation.agentId]
      : app.db
          .select({ id: agents.id })
          .from(agents)
          .where(eq(agents.identityId, identityId!))
          .all()
          .map((a) => a.id);
    const theirs =
      ids.length &&
      app.db
        .select({ id: agentTasks.id })
        .from(agentTasks)
        .where(
          and(
            inArray(agentTasks.assigneeAgentId, ids),
            inArray(agentTasks.status, ["claimed", "in_progress"]),
            ne(agentTasks.ownerUserId, userId),
            ne(agentTasks.ownerUserId, ""),
          ),
        )
        .get();
    if (theirs) throw new HttpError(403, "others_task", "You are working on someone else's task: your person's connectors are for their own.");
  }
};
