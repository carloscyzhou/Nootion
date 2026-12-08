import { z } from "zod";
import { t } from "./i18n/index.js";

/**
 * Progress boards: a space's (personal or shared) boards of cards moving through named stages. Each stage belongs to
 * a category, so that the Home page can line up the cards of every board in three columns.
 */
export const BOARD_CATEGORIES = ["todo", "doing", "done"] as const;
export type BoardCategory = (typeof BOARD_CATEGORIES)[number];

export const boardStageSchema = z.object({
  id: z.string().min(1).max(64),
  name: z.string().trim().min(1).max(100),
  category: z.enum(BOARD_CATEGORIES),
});
export type BoardStage = z.infer<typeof boardStageSchema>;

export interface BoardSummary {
  id: string;
  workspaceId: string;
  title: string;
}

export interface BoardCard {
  id: string;
  boardId: string;
  stageId: string;
  title: string;
  notes: string;
  /** User ids, people of the board's space. */
  assignees: string[];
  /** A day, YYYY-MM-DD. */
  due: string | null;
  position: number;
  createdBy: string | null;
  updatedAt: string;
}

export interface BoardPerson {
  id: string;
  name: string;
  avatarUrl: string | null;
}

export interface BoardData extends BoardSummary {
  stages: BoardStage[];
  cards: BoardCard[];
  /** People of the space, who cards can be assigned to (@). */
  people: BoardPerson[];
  canEdit: boolean;
}

/** A card assigned to the reader, on their Home page, with where it comes from. */
export interface MyBoardCard extends BoardCard {
  boardTitle: string;
  workspaceId: string;
  workspaceName: string;
  stage: BoardStage;
  /** The board's stages, to move the card from one category to another. */
  stages: BoardStage[];
  canEdit: boolean;
  /** People of the card's space, to show who else it is assigned to. */
  people: BoardPerson[];
}

/** Stages a new board starts with. */
export function defaultBoardStages(): BoardStage[] {
  return [
    { id: "todo", name: t("boards.stage.todo"), category: "todo" },
    { id: "doing", name: t("boards.stage.doing"), category: "doing" },
    { id: "done", name: t("boards.stage.done"), category: "done" },
  ];
}

export const createBoardInput = z.object({
  workspaceId: z.string().min(1),
  title: z.string().max(200).default(""),
});

export const updateBoardInput = z.object({
  title: z.string().max(200).optional(),
  stages: z
    .array(boardStageSchema)
    .min(1)
    .max(30)
    .refine((s) => new Set(s.map((x) => x.id)).size === s.length)
    .optional(),
});

const dayString = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .nullable();

export const createCardInput = z.object({
  stageId: z.string().min(1).max(64),
  title: z.string().trim().min(1).max(500),
  assignees: z.array(z.string().min(1)).max(50).default([]),
  due: dayString.default(null),
});

export const updateCardInput = z.object({
  stageId: z.string().min(1).max(64).optional(),
  title: z.string().trim().min(1).max(500).optional(),
  notes: z.string().max(20_000).optional(),
  assignees: z.array(z.string().min(1)).max(50).optional(),
  due: dayString.optional(),
  /** Placed before this card of its stage (null: at the end). */
  before: z.string().min(1).nullable().optional(),
});
