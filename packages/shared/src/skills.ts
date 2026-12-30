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
