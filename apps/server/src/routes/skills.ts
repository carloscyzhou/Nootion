import type { FastifyPluginAsync } from "fastify";
import { createSkillSchema, updateSkillSchema, type SkillResponse, type SkillsResponse } from "@nootion/shared";
import { parseBody, requireUser } from "../http.js";

/** Reusable skills of a person: agents list and read them; only the person creates or edits them. */
export const skillRoutes: FastifyPluginAsync = async (app) => {
  type Id = { Params: { id: string } };

  app.get("/skills", async (req): Promise<SkillsResponse> => {
    const list = app.skills.list(requireUser(req).id);
    return { skills: req.tokenScope ? list.filter((s) => s.enabled) : list };
  });

  app.post("/skills", async (req): Promise<SkillResponse> => app.skills.create(requireUser(req).id, parseBody(createSkillSchema, req.body)));

  app.patch<Id>("/skills/:id", async (req): Promise<SkillResponse> =>
    app.skills.update(requireUser(req).id, req.params.id, parseBody(updateSkillSchema, req.body)),
  );

  app.delete<Id>("/skills/:id", async (req) => {
    app.skills.remove(requireUser(req).id, req.params.id);
    return { ok: true };
  });
};
