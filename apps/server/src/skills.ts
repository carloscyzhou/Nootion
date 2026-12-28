import { randomUUID } from "node:crypto";
import { and, asc, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { MAX_SKILLS, t, type CreateSkillInput, type SkillInfo, type SkillResponse, type UpdateSkillInput } from "@nootion/shared";
import { agentSkills } from "./db/schema.js";
import { HttpError } from "./http.js";

export interface Skills {
  list(userId: string): SkillInfo[];
  create(userId: string, input: CreateSkillInput): SkillResponse;
  update(userId: string, id: string, input: UpdateSkillInput): SkillResponse;
  remove(userId: string, id: string): void;
}

const toInfo = (row: typeof agentSkills.$inferSelect): SkillInfo => ({
  id: row.id,
  name: row.name,
  description: row.description,
  instructions: row.instructions,
  tags: Array.isArray(row.tags) ? row.tags : [],
  enabled: row.enabled,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
});

export function createSkills(app: FastifyInstance): Skills {
  const { db } = app;

  const list = (userId: string): SkillInfo[] =>
    db
      .select()
      .from(agentSkills)
      .where(eq(agentSkills.ownerUserId, userId))
      .orderBy(asc(agentSkills.createdAt))
      .all()
      .map(toInfo);

  const create = (userId: string, input: CreateSkillInput): SkillResponse => {
    const existing = list(userId);
    if (existing.length >= MAX_SKILLS) {
      throw new HttpError(400, "too_many_skills", t("skills.error.many", { max: MAX_SKILLS }));
    }
    const now = new Date();
    const row = db
      .insert(agentSkills)
      .values({
        id: randomUUID(),
        ownerUserId: userId,
        name: input.name.trim(),
        description: (input.description ?? "").trim(),
        instructions: input.instructions.trim(),
        tags: [...new Set((input.tags ?? []).map((x) => x.trim()).filter(Boolean))],
        enabled: input.enabled ?? true,
        createdAt: now,
        updatedAt: now,
      })
      .returning()
      .get();
    return { skill: toInfo(row) };
  };

  const update = (userId: string, id: string, input: UpdateSkillInput): SkillResponse => {
    const found = db
      .select()
      .from(agentSkills)
      .where(and(eq(agentSkills.id, id), eq(agentSkills.ownerUserId, userId)))
      .get();
    if (!found) throw new HttpError(404, "not_found", "Skill not found.");
    const row = db
      .update(agentSkills)
      .set({
        ...(input.name !== undefined ? { name: input.name.trim() } : {}),
        ...(input.description !== undefined ? { description: input.description.trim() } : {}),
        ...(input.instructions !== undefined ? { instructions: input.instructions.trim() } : {}),
        ...(input.tags !== undefined ? { tags: [...new Set(input.tags.map((x) => x.trim()).filter(Boolean))] } : {}),
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
        updatedAt: new Date(),
      })
      .where(eq(agentSkills.id, id))
      .returning()
      .get();
    return { skill: toInfo(row) };
  };

  const remove = (userId: string, id: string): void => {
    const res = db
      .delete(agentSkills)
      .where(and(eq(agentSkills.id, id), eq(agentSkills.ownerUserId, userId)))
      .run();
    if (!res.changes) throw new HttpError(404, "not_found", "Skill not found.");
  };

  return { list, create, update, remove };
}
