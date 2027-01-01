import { z } from "zod";

/** Reusable skills a person defines once in Nootion, for all of their agents to discover and follow. */

export const MAX_SKILLS = 50;
export const MAX_SKILL_INSTRUCTIONS_CHARS = 64_000;
export const SKILL_BUNDLE_MAX_FILES = 50;
export const SKILL_BUNDLE_MAX_FILE_BYTES = 2 * 1024 * 1024;
export const SKILL_BUNDLE_MAX_TOTAL_BYTES = 10 * 1024 * 1024;

/** Validates a relative path inside a skill bundle (no traversal, absolute path, or ignored metadata dirs). */
export function isSafeBundlePath(relPath: string): boolean {
  if (!relPath || relPath.length > 300 || relPath.includes("\0") || relPath.includes("\\")) return false;
  if (relPath.startsWith("/") || /^[a-zA-Z]:/.test(relPath)) return false;
  const parts = relPath.split("/");
  return parts.every((seg) => seg.length > 0 && seg !== "." && seg !== ".." && seg !== ".git" && seg !== "node_modules" && !/[\r\n]/.test(seg));
}

/** Deterministic versioned cache directory name (`<slug>-<idPrefix>@v<version>`) shared by server hints and runner cache. */
export function skillCacheDirName(skill: Pick<SkillInfo, "id" | "name" | "version">): string {
  const slug =
    skill.name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 32) || "skill";
  const idPrefix = skill.id.replace(/[^a-zA-Z0-9]/g, "").slice(0, 8) || "00000000";
  return `${slug}-${idPrefix}@v${skill.version}`;
}

export interface SkillBundleFile {
  path: string;
  size: number;
  sha256: string;
  executable?: boolean;
}

export interface SkillBundleEntry extends SkillBundleFile {
  contentBase64: string;
}

export interface SkillBundlePayload {
  skillId: string;
  version: number;
  hash: string;
  totalSize: number;
  files: SkillBundleEntry[];
}

/** The files next to a SKILL.md that its instructions name: Nootion keeps the text only when no bundle is stored. */
export const skillFilesIn = (instructions: string): string[] => [
  ...new Set([...instructions.matchAll(/(?<![\w/.-])(?:\.\/)?((?:references|reference|scripts|templates|assets|examples)\/[\w./-]*\w)/g)].map((m) => m[1]!)),
];

export interface SkillInfo {
  id: string;
  name: string;
  description: string;
  instructions: string;
  tags: string[];
  enabled: boolean;
  /** Goes up with each change. */
  version: number;
  bundleFiles: SkillBundleFile[];
  bundleHash: string | null;
  bundleSize: number;
  createdAt: string;
  updatedAt: string;
}

export interface SkillsResponse {
  skills: SkillInfo[];
}

export interface SkillResponse {
  skill: SkillInfo;
}

const name = z.string().trim().min(1).max(80);
const description = z.string().trim().max(300).default("");
const instructions = z.string().trim().min(1).max(MAX_SKILL_INSTRUCTIONS_CHARS);
const tags = z.array(z.string().trim().min(1).max(40)).max(12).default([]);

export const createSkillSchema = z.object({
  name,
  description: description.optional(),
  instructions,
  tags: tags.optional(),
  enabled: z.boolean().optional(),
});

export const updateSkillSchema = z.object({
  name: name.optional(),
  description: z.string().trim().max(300).optional(),
  instructions: instructions.optional(),
  tags: z.array(z.string().trim().min(1).max(40)).max(12).optional(),
  enabled: z.boolean().optional(),
});

const skillUrl = z
  .string()
  .trim()
  .max(2000)
  .refine((v) => {
    try {
      const u = new URL(v);
      return /^https?:$/.test(u.protocol) && !u.username && !u.password;
    } catch {
      return false;
    }
  }, "http(s)://…");

export const importSkillSchema = z.object({
  url: skillUrl,
  name: name.optional(),
  description: z.string().trim().max(300).optional(),
  tags: z.array(z.string().trim().min(1).max(40)).max(12).optional(),
  enabled: z.boolean().optional(),
  /** Over the skill of the same name, if there is one. */
  replace: z.boolean().optional(),
});

export type CreateSkillInput = z.infer<typeof createSkillSchema>;
export type UpdateSkillInput = z.infer<typeof updateSkillSchema>;
export type ImportSkillInput = z.infer<typeof importSkillSchema>;

/** How many `@` skills one turn may hand to the agent, and how much of each skill's text is inlined. */
export const REQUESTED_SKILL_MAX = 5;
export const REQUESTED_SKILL_CHARS = 8_000;

const SKILL_MENTION_LINK_RE = /(?<!!)\[[^[\]\r\n]+\]\((\/skills\/[\w-]+)\)/g;

/** A skill the person named with `@` for this turn, with the instructions the agent should follow. */
export interface RequestedSkill {
  id: string;
  name: string;
  description: string;
  instructions: string;
  truncated?: boolean;
}

/**
 * Reads a skill id from an internal `/skills/<id>` mention href.
 * @param href Link target written by the `@` picker.
 */
export function parseSkillMentionHref(href: string): string | null {
  const clean = (href.split("#")[0] ?? "").split("?")[0] ?? "";
  const match = /^\/skills\/([\w-]+)\/?$/.exec(clean);
  return match?.[1] ?? null;
}

/**
 * Skill ids named as `[name](/skills/id)` in message text, first mention first.
 * @param text Message or task text that may contain skill mentions.
 */
export function extractReferencedSkillIds(text: string): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(SKILL_MENTION_LINK_RE)) {
    const id = parseSkillMentionHref(match[1]!);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

/**
 * Markdown mention inserted when a skill is picked from `@`.
 * @param skill Skill id and display name.
 */
export function formatSkillMention(skill: Pick<SkillInfo, "id" | "name">): string {
  const safe = skill.name.replace(/[[\]\r\n]/g, " ").trim() || skill.id;
  return `[${safe}](/skills/${skill.id})`;
}

/**
 * Whether a skill matches a search of its name, description or tags.
 * @param skill Skill fields shown in the list and `@` picker.
 * @param query Typed search; empty matches every skill.
 */
export function skillMatchesQuery(
  skill: Pick<SkillInfo, "name" | "description" | "tags">,
  query: string,
): boolean {
  const q = query.trim().toLocaleLowerCase();
  if (!q) return true;
  return (
    skill.name.toLocaleLowerCase().includes(q) ||
    skill.description.toLocaleLowerCase().includes(q) ||
    skill.tags.some((tag) => tag.toLocaleLowerCase().includes(q))
  );
}

/**
 * Caps skill instructions so a turn prompt stays bounded.
 * @param text Full skill instructions.
 * @param max Character budget for this skill.
 */
export function clipSkillInstructions(text: string, max = REQUESTED_SKILL_CHARS): { instructions: string; truncated: boolean } {
  if (text.length <= max) return { instructions: text, truncated: false };
  return { instructions: `${text.slice(0, max).trimEnd()}…`, truncated: true };
}

/**
 * Prompt lines that hand `@` skills to the agent for this turn.
 * @param skills Skills resolved from the current message or task.
 */
export function formatRequestedSkills(skills: readonly RequestedSkill[] | undefined): string[] {
  if (!skills?.length) return [];
  return [
    "## Skills named for this turn",
    "The person selected these skills for this turn. Follow them. If a skill is truncated, call skill_get with its name.",
    ...skills.flatMap((skill) => [
      "",
      `### ${skill.name}`,
      ...(skill.description ? [skill.description] : []),
      skill.instructions,
      ...(skill.truncated ? ["(truncated; call skill_get)"] : []),
    ]),
  ];
}
