import { z } from "zod";

/** What the agents of a person, or of a space, write down for each other: habits, decisions, progress. */

/** user: of one person, for their own agents. space, project: for everyone who works there. */
export const MEMORY_SCOPES = ["user", "space", "project"] as const;
export type MemoryScope = (typeof MEMORY_SCOPES)[number];
export const MEMORY_KINDS = ["habit", "preference", "progress", "decision", "fact", "correction"] as const;
export type MemoryKind = (typeof MEMORY_KINDS)[number];
export const MEMORY_STATUSES = ["active", "superseded", "archived"] as const;
export type MemoryStatus = (typeof MEMORY_STATUSES)[number];
/** confirmed: a person said it, or it was checked. inferred: an agent concluded it. */
export const MEMORY_CONFIDENCES = ["confirmed", "inferred"] as const;
export type MemoryConfidence = (typeof MEMORY_CONFIDENCES)[number];

export const MAX_MEMORY_BODY_CHARS = 8000;

export interface MemoryEntry {
  id: string;
  scope: MemoryScope;
  spaceId: string | null;
  projectId: string | null;
  kind: MemoryKind;
  title: string;
  body: string;
  tags: string[];
  /** The agent that wrote it (its identity, the same in all its spaces); null: a person. */
  sourceAgentId: string | null;
  sourceName: string;
  sourceTaskId: string | null;
  confidence: MemoryConfidence;
  status: MemoryStatus;
  /** The entry it took the place of. */
  supersedesId: string | null;
  createdAt: string;
  updatedAt: string;
  lastVerifiedAt: string | null;
}

/** An entry as a context pack brings it: the start of a long one. */
export type MemoryNote = Pick<MemoryEntry, "id" | "scope" | "kind" | "title" | "body" | "confidence" | "sourceName" | "updatedAt"> & { truncated: boolean };

export interface MemoryListResponse {
  entries: MemoryEntry[];
  total: number;
  /** Where the next page starts; null at the end. */
  nextOffset: number | null;
}
export interface MemoryResponse {
  entry: MemoryEntry;
}
/** An entry with all those before and after it, the latest first. */
export interface MemoryHistoryResponse extends MemoryResponse {
  history: MemoryEntry[];
}

const id = z.string().trim().min(1).max(64);
const fields = {
  kind: z.enum(MEMORY_KINDS),
  title: z.string().trim().min(1).max(200),
  body: z.string().trim().max(MAX_MEMORY_BODY_CHARS),
  tags: z.array(z.string().trim().min(1).max(40)).max(12),
  confidence: z.enum(MEMORY_CONFIDENCES),
};

export const memoryCreateInput = z.object({
  ...fields,
  body: fields.body.default(""),
  tags: fields.tags.default([]),
  confidence: fields.confidence.default("inferred"),
  scope: z.enum(MEMORY_SCOPES),
  spaceId: id.optional(),
  projectId: id.optional(),
  sourceTaskId: id.optional(),
  /** Written even though something much like it is there. */
  force: z.boolean().default(false),
});
export type MemoryCreateInput = z.infer<typeof memoryCreateInput>;

export const memoryUpdateInput = z.object(fields).partial();
export type MemoryUpdateInput = z.infer<typeof memoryUpdateInput>;

/** What takes the place of an entry: where it belongs, and what isn't said, stay as they were. */
export const memorySupersedeInput = z.object({
  ...fields,
  kind: fields.kind.optional(),
  tags: fields.tags.optional(),
  confidence: fields.confidence.default("inferred"),
  sourceTaskId: id.optional(),
  reason: z.string().trim().min(1).max(500),
});
export type MemorySupersedeInput = z.infer<typeof memorySupersedeInput>;

export const memoryListQuery = z.object({
  q: z.string().trim().max(200).optional(),
  scope: z.enum(MEMORY_SCOPES).optional(),
  space: id.optional(),
  project: id.optional(),
  kind: z.enum(MEMORY_KINDS).optional(),
  status: z.enum([...MEMORY_STATUSES, "all"]).default("active"),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).default(0),
});
export type MemoryListQuery = z.infer<typeof memoryListQuery>;
