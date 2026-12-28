import { and, eq, inArray, ne } from "drizzle-orm";
import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { createSkillSchema, importSkillSchema, updateSkillSchema, type SkillResponse, type SkillsResponse } from "@nootion/shared";
import { conversationScope } from "../agents.js";
import { agents, agentTasks } from "../db/schema.js";
import { HttpError, parseBody, requireUser } from "../http.js";

/** Reusable skills of a person: agents can list, read, add, and import skills for their owner (never while working on someone else's task). */
export const skillRoutes: FastifyPluginAsync = async (app) => {
  type Id = { Params: { id: string } };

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
    if (theirs) throw new HttpError(403, "others_task", "You are working on someone else's task: your person's skills cannot be modified here.");
  }

  app.get("/skills", async (req): Promise<SkillsResponse> => {
    const list = app.skills.list(requireUser(req).id);
    return { skills: req.tokenScope ? list.filter((s) => s.enabled) : list };
  });

  app.post("/skills", async (req): Promise<SkillResponse> => {
    const user = requireUser(req);
    refuseForOthers(req, user.id);
    return app.skills.create(user.id, parseBody(createSkillSchema, req.body));
  });

  app.post("/skills/import", async (req): Promise<SkillResponse> => {
    const user = requireUser(req);
    refuseForOthers(req, user.id);
    return app.skills.importFromUrl(user.id, parseBody(importSkillSchema, req.body));
  });

  app.patch<Id>("/skills/:id", async (req): Promise<SkillResponse> => {
    const user = requireUser(req);
    refuseForOthers(req, user.id);
    return app.skills.update(user.id, req.params.id, parseBody(updateSkillSchema, req.body));
  });

  app.delete<Id>("/skills/:id", async (req) => {
    app.skills.remove(requireUser(req).id, req.params.id);
    return { ok: true };
  });
};
