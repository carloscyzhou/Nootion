import { randomUUID } from "node:crypto";
import { and, asc, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import {
  MAX_SKILL_INSTRUCTIONS_CHARS,
  MAX_SKILLS,
  skillFilesIn,
  t,
  type CreateSkillInput,
  type ImportSkillInput,
  type SkillInfo,
  type SkillResponse,
  type UpdateSkillInput,
} from "@nootion/shared";
import { agentSkills } from "./db/schema.js";
import { HttpError } from "./http.js";
import { outboundRequest, PrivateAddressError } from "./net.js";
import { savedProxyAgent } from "./routes/github.js";
import { getInstanceSettings } from "./settings.js";

export interface Skills {
  list(userId: string): SkillInfo[];
  create(userId: string, input: CreateSkillInput): SkillResponse;
  importFromUrl(userId: string, input: ImportSkillInput): Promise<SkillResponse>;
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
  version: row.version,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
});

/** Normalize GitHub blob/tree URLs to raw file URLs so agents/users can paste normal GitHub links directly. */
function normalizeSkillUrl(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    if (u.hostname === "github.com") {
      const blob = u.pathname.match(/^\/([^/]+)\/([^/]+)\/blob\/(.+)$/);
      if (blob) return `https://raw.githubusercontent.com/${blob[1]}/${blob[2]}/${blob[3]}`;
      const tree = u.pathname.match(/^\/([^/]+)\/([^/]+)\/tree\/(.+?)\/?$/);
      if (tree) return `https://raw.githubusercontent.com/${tree[1]}/${tree[2]}/${tree[3]}/SKILL.md`;
    }
  } catch {
    // Keep original URL.
  }
  return rawUrl;
}

/** Parse optional YAML frontmatter (`name`, `description`, `tags`) and Markdown body from a fetched skill document. */
function parseSkillDocument(url: string, raw: string): { name: string; description: string; tags: string[]; instructions: string } {
  const pathPart = new URL(url).pathname.split("/").filter(Boolean).pop() ?? "Skill";
  const fallbackName = pathPart.replace(/\.(md|markdown|txt)$/i, "").replace(/[-_]+/g, " ").trim() || "Skill";
  const fm = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (fm) {
    const header = fm[1]!;
    const body = fm[2]!.trim();
    const name = header.match(/^name:\s*(.+)$/m)?.[1]?.trim().replace(/^['"]|['"]$/g, "") || fallbackName;
    const description = header.match(/^description:\s*(.+)$/m)?.[1]?.trim().replace(/^['"]|['"]$/g, "") || "";
    const tagMatch = header.match(/^tags:\s*\[([^\]]*)\]/m)?.[1];
    const tags = tagMatch
      ? tagMatch
          .split(",")
          .map((x) => x.trim().replace(/^['"]|['"]$/g, ""))
          .filter(Boolean)
      : [];
    return { name, description, tags, instructions: body || raw.trim() };
  }
  const heading = raw.match(/^#\s+(.+)$/m)?.[1]?.trim();
  return {
    name: heading || fallbackName,
    description: "",
    tags: [],
    instructions: raw.trim(),
  };
}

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

  const sameName = (userId: string, name: string) => list(userId).find((s) => s.name.toLowerCase() === name.trim().toLowerCase());
  /** Agents call a skill by its name: two of one name, and one is never read. */
  const requireFree = (userId: string, name: string, id?: string) => {
    const other = sameName(userId, name);
    if (other && other.id !== id) throw new HttpError(409, "skill_exists", t("skills.error.exists", { name: other.name }));
  };

  const create = (userId: string, input: CreateSkillInput): SkillResponse => {
    requireFree(userId, input.name);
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

  const importFromUrl = async (userId: string, input: ImportSkillInput): Promise<SkillResponse> => {
    const targetUrl = normalizeSkillUrl(input.url);
    let res;
    try {
      res = await outboundRequest(targetUrl, {
        method: "GET",
        headers: { "user-agent": "Nootion/1.0", accept: "text/markdown, text/plain, */*" },
        timeoutMs: 20_000,
        maxRedirects: 5,
        // More than fits, whatever its characters: too long is said, never cut.
        maxBytes: MAX_SKILL_INSTRUCTIONS_CHARS * 4 + 4,
        agent: savedProxyAgent(app.config.dataDir, app.config.appSecret),
        allowPrivate: getInstanceSettings(app.db).webhookPrivateNetworks || !!app.config.desktop,
      });
    } catch (err) {
      if (err instanceof PrivateAddressError) {
        throw new HttpError(403, "private_address", "Private network addresses are not allowed.");
      }
      throw new HttpError(502, "skill_fetch_failed", `Failed to fetch skill from URL: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!res.ok) {
      throw new HttpError(502, "skill_fetch_failed", `Skill URL returned HTTP ${res.status}.`);
    }
    const raw = res.body.toString("utf8").trim();
    if (!raw) {
      throw new HttpError(400, "empty_skill", "The fetched skill document is empty.");
    }
    const parsed = parseSkillDocument(targetUrl, raw);
    const beside = skillFilesIn(parsed.instructions);
    const instructions = beside.length
      ? `Files named below without a full address (${beside[0]}${beside.length > 1 ? ", …" : ""}) are read from ${new URL(".", targetUrl).href}\n\n${parsed.instructions}`
      : parsed.instructions;
    if (instructions.length > MAX_SKILL_INSTRUCTIONS_CHARS) {
      throw new HttpError(400, "skill_too_long", t("skills.error.long", { length: instructions.length, max: MAX_SKILL_INSTRUCTIONS_CHARS }));
    }
    const name = (input.name ?? parsed.name).slice(0, 80);
    const old = input.replace ? sameName(userId, name) : undefined;
    // What the person wrote about it stays, unless something else is said now.
    if (old) return update(userId, old.id, { instructions, description: input.description, tags: input.tags, enabled: input.enabled });
    return create(userId, {
      name,
      description: (input.description ?? parsed.description).slice(0, 300),
      tags: input.tags?.length ? input.tags : parsed.tags,
      instructions,
      enabled: input.enabled ?? true,
    });
  };

  const update = (userId: string, id: string, input: UpdateSkillInput): SkillResponse => {
    const found = db
      .select()
      .from(agentSkills)
      .where(and(eq(agentSkills.id, id), eq(agentSkills.ownerUserId, userId)))
      .get();
    if (!found) throw new HttpError(404, "not_found", "Skill not found.");
    if (input.name !== undefined) requireFree(userId, input.name, id);
    const row = db
      .update(agentSkills)
      .set({
        ...(input.name !== undefined ? { name: input.name.trim() } : {}),
        ...(input.description !== undefined ? { description: input.description.trim() } : {}),
        ...(input.instructions !== undefined ? { instructions: input.instructions.trim() } : {}),
        ...(input.tags !== undefined ? { tags: [...new Set(input.tags.map((x) => x.trim()).filter(Boolean))] } : {}),
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
        version: found.version + 1,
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

  return { list, create, importFromUrl, update, remove };
}
