import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { createSkillSchema, importSkillSchema, updateSkillSchema, type SkillBundlePayload, type SkillResponse, type SkillsResponse } from "@nootion/shared";
import { onOthersTask } from "../agents.js";
import { HttpError, parseBody, requireUser } from "../http.js";

/** Reusable skills of a person: agents can list, read, add, and import skills for their owner (never while working on someone else's task). */
export const skillRoutes: FastifyPluginAsync = async (app) => {
  type Id = { Params: { id: string } };

  function refuseForOthers(req: FastifyRequest, userId: string) {
    if (onOthersTask(app, req, userId)) throw new HttpError(403, "others_task", "You are working on someone else's task: your person's skills cannot be modified here.");
  }

  app.get<{ Querystring: { all?: string } }>("/skills", async (req): Promise<SkillsResponse> => {
    const list = app.skills.list(requireUser(req).id);
    return { skills: req.tokenScope && !req.query.all ? list.filter((s) => s.enabled) : list };
  });

  app.get<Id>("/skills/:id/bundle", async (req): Promise<SkillBundlePayload> => {
    const user = requireUser(req);
    return app.skills.getBundle(user.id, req.params.id, Boolean(req.tokenScope));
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
    const user = requireUser(req);
    refuseForOthers(req, user.id);
    app.skills.remove(user.id, req.params.id);
    return { ok: true };
  });
};
