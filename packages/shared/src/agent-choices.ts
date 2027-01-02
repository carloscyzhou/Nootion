import { z } from "zod";

/** Most questions one card may ask. */
export const AGENT_CHOICE_MAX_QUESTIONS = 8;
/** Most options one question may offer. */
export const AGENT_CHOICE_MAX_OPTIONS = 8;

/** One answer a person can pick. */
export interface AgentChoiceOption {
  label: string;
  description?: string;
  recommended?: boolean;
}

/** One question on the card above the composer. */
export interface AgentChoiceQuestion {
  id: string;
  question: string;
  options: AgentChoiceOption[];
  multiSelect?: boolean;
  allowCustom?: boolean;
}

/** What the person picked, or wrote, for one question. */
export interface AgentChoiceAnswer {
  selected: string[];
  custom: string;
}

const optionInput = z.union([
  z.string().trim().min(1).max(300),
  z.object({
    label: z.string().trim().min(1).max(300),
    description: z.string().trim().max(500).optional(),
    recommended: z.boolean().optional(),
  }),
]);

const questionInput = z.object({
  id: z.string().trim().min(1).max(64).optional(),
  question: z.string().trim().min(1).max(2000),
  options: z.array(optionInput).max(AGENT_CHOICE_MAX_OPTIONS).default([]),
  multiSelect: z.boolean().optional(),
  allowCustom: z.boolean().optional(),
});

/** Questions posted with a message, or read from the JSON an agent ends with. */
export const agentChoicesInput = z.array(questionInput).min(1).max(AGENT_CHOICE_MAX_QUESTIONS);
export type AgentChoicesInput = z.infer<typeof agentChoicesInput>;

/**
 * Turns posted or parsed questions into the stored card shape.
 * @param raw Questions from a message or a trailing JSON block.
 */
export function normalizeChoices(raw: unknown): AgentChoiceQuestion[] | null {
  const list = Array.isArray(raw) ? raw : raw && typeof raw === "object" && Array.isArray((raw as { questions?: unknown }).questions) ? (raw as { questions: unknown[] }).questions : null;
  if (!list) return null;
  const parsed = agentChoicesInput.safeParse(list);
  if (!parsed.success) return null;
  return parsed.data.map((item, index) => ({
    id: item.id?.trim() || `q${index + 1}`,
    question: item.question,
    options: item.options.map((option) => (typeof option === "string" ? { label: option } : { label: option.label, ...(option.description ? { description: option.description } : {}), ...(option.recommended ? { recommended: true } : {}) })),
    ...(item.multiSelect ? { multiSelect: true } : {}),
    allowCustom: item.allowCustom !== false,
  }));
}

/**
 * The last JSON object in the text, with or without a json fence, and where it starts.
 * @param text Agent reply or message body.
 */
export function trailingJsonBlock(text: string): { value: unknown; start: number } | null {
  const trimmed = text.replace(/\s+$/, "");
  const fence = /```(?:json)?\s*([\s\S]*?)\s*```$/.exec(trimmed);
  const slice = fence ? fence[1]! : trimmed;
  const from = slice.indexOf("{");
  if (from < 0) return null;
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = from; i < slice.length; i++) {
    const ch = slice[i]!;
    if (inString) {
      if (escape) escape = false;
      else if (ch === "\\") escape = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) {
        try {
          return { value: JSON.parse(slice.slice(from, i + 1)), start: fence ? fence.index : from };
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

/** What a trailing question block asked, and the text without it. */
export interface ParsedAgentChoices {
  text: string;
  questions: AgentChoiceQuestion[];
  recommended?: string;
  defaultAction?: string;
}

/**
 * Reads a multi-question block, or the older single `question` block, from the end of a reply.
 * @param text Agent reply.
 */
export function readAgentChoices(text: string): ParsedAgentChoices | null {
  const block = trailingJsonBlock(text);
  if (!block || !block.value || typeof block.value !== "object" || Array.isArray(block.value)) return null;
  const raw = block.value as { questions?: unknown; question?: unknown; options?: unknown; recommended?: unknown; default_action?: unknown };
  const said = (v: unknown, max: number) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : undefined);
  let questions = normalizeChoices(raw.questions ?? raw);
  if (!questions && typeof raw.question === "string" && raw.question.trim()) {
    const recommended = said(raw.recommended, 300);
    const options = Array.isArray(raw.options) ? raw.options : [];
    questions = normalizeChoices([
      {
        id: "q1",
        question: raw.question.trim().slice(0, 2000),
        options: options.map((option) => {
          if (typeof option === "string") return recommended && option.trim() === recommended ? { label: option, recommended: true } : option;
          if (option && typeof option === "object" && "label" in option) {
            const label = String((option as { label: unknown }).label);
            return recommended && label.trim() === recommended ? { ...(option as object), recommended: true } : option;
          }
          return option;
        }),
        allowCustom: true,
      },
    ]);
  }
  if (!questions?.length) return null;
  if (said(raw.recommended, 300) && questions.length === 1) {
    const recommended = said(raw.recommended, 300)!;
    questions = questions.map((question) => ({
      ...question,
      options: question.options.map((option) => (option.label === recommended ? { ...option, recommended: true } : option)),
    }));
  }
  return {
    text: text.slice(0, block.start).trim(),
    questions,
    recommended: said(raw.recommended, 300),
    defaultAction: said(raw.default_action, 500),
  };
}

/**
 * The body shown in the thread: stored text, without a leftover question JSON block.
 * @param body Message body.
 */
export function visibleChoiceBody(body: string): string {
  return readAgentChoices(body)?.text ?? body;
}

/**
 * Questions already on a message, or those still only in its body or its old single-question fields.
 * @param message Message that may carry a card.
 */
export function choicesOf(message: {
  body: string;
  kind?: string;
  choices?: AgentChoiceQuestion[] | null;
  question?: { options: string[]; recommended: string | null } | null;
}): AgentChoiceQuestion[] | null {
  if (message.choices?.length) return message.choices;
  const parsed = readAgentChoices(message.body);
  if (parsed) return parsed.questions;
  if (message.kind === "question" && message.question) {
    return normalizeChoices([
      {
        id: "q1",
        question: visibleChoiceBody(message.body) || message.body,
        options: message.question.options.map((label) => (label === message.question!.recommended ? { label, recommended: true } : { label })),
        allowCustom: true,
      },
    ]);
  }
  return null;
}

/**
 * The latest unanswered agent card in a thread, if the person has not written after it.
 * @param messages Thread messages, oldest first.
 */
export function pendingChoices<T extends { id: string; fromType: string; kind?: string; body: string; answeredAt?: string | null; choices?: AgentChoiceQuestion[] | null; question?: { options: string[]; recommended: string | null } | null }>(
  messages: T[],
): { message: T; questions: AgentChoiceQuestion[] } | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (message.kind === "status_update") continue;
    if (message.fromType === "human") return null;
    if (message.fromType !== "agent") continue;
    if (message.kind === "question" && message.answeredAt) return null;
    const questions = choicesOf(message);
    return questions?.length ? { message, questions } : null;
  }
  return null;
}

/**
 * A readable reply that lists each question and what was chosen or written.
 * @param questions Questions on the card.
 * @param answers Answers keyed by question id.
 */
export function formatChoiceAnswers(questions: AgentChoiceQuestion[], answers: Record<string, AgentChoiceAnswer>): string {
  return questions
    .map((question, index) => {
      const answer = answers[question.id] ?? { selected: [], custom: "" };
      const picked = answer.selected.join(", ");
      const extra = answer.custom.trim();
      const line = [picked, extra].filter(Boolean).join(" — ");
      return `${index + 1}. ${question.question}\n${line}`;
    })
    .join("\n\n");
}

/**
 * Whether every question has a pick or a written answer.
 * @param questions Questions on the card.
 * @param answers Answers keyed by question id.
 */
export function choicesComplete(questions: AgentChoiceQuestion[], answers: Record<string, AgentChoiceAnswer>): boolean {
  return questions.every((question) => {
    const answer = answers[question.id];
    return !!answer && (answer.selected.length > 0 || !!answer.custom.trim());
  });
}

/**
 * Short labels of the first question, for the older single-question protocol.
 * @param questions Normalized questions.
 */
export function choiceOptionLabels(questions: AgentChoiceQuestion[]): string[] {
  return questions[0]?.options.map((option) => option.label).slice(0, AGENT_CHOICE_MAX_OPTIONS) ?? [];
}
