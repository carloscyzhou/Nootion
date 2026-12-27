import { createContext, useContext, type ReactNode } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { t, type AgentInfo, type AgentProject, type AgentTaskInfo, type AgentTaskStatus, type SpaceAgentSettings } from "@nootion/shared";
import { api } from "../lib/api";

/** What every part of the page needs about the space shown. */
export interface AgentSpace {
  spaceId: string;
  name: string;
  /** One's own connected agents. */
  agents: AgentInfo[];
  /** Those of the other people of the space. */
  others: AgentInfo[];
  /** Whether the others' agents and tasks are shown too. */
  showOthers: boolean;
  /** Also the ones disconnected since, named by older tasks. */
  allAgents: AgentInfo[];
  tasks: AgentTaskInfo[];
  projects: AgentProject[];
  settings: SpaceAgentSettings;
  userId: string;
  /** Runs the space: may stop anyone's agent there, and see to anyone's task. */
  isOwner: boolean;
  personal: boolean;
  /** Editors act on tasks; the others read. */
  canEdit: boolean;
  canComment: boolean;
  openTask: (id: string | null) => void;
}

const Context = createContext<AgentSpace | null>(null);

export function AgentSpaceProvider({ value, children }: { value: AgentSpace; children: ReactNode }) {
  return <Context.Provider value={value}>{children}</Context.Provider>;
}

export function useAgentSpace(): AgentSpace {
  const space = useContext(Context);
  if (!space) throw new Error("useAgentSpace outside AgentSpaceProvider");
  return space;
}

/** The spaces the page shows: one, or all of them. */
const Board = createContext<AgentSpace[]>([]);
export const AgentBoardProvider = Board.Provider;
export const useAgentBoard = () => useContext(Board);

/** An agent with what it is in each space shown: the same agent has a role, limits and tasks in each. */
export interface AgentInSpaces {
  id: string;
  /** Any of its memberships, for what is the same in all of them. */
  agent: AgentInfo;
  members: AgentInfo[];
}

/** The agents of several spaces, each one once. */
export function agentsOf(spaces: Pick<AgentSpace, "agents">[]): AgentInSpaces[] {
  const found = new Map<string, AgentInSpaces>();
  for (const agent of spaces.flatMap((s) => s.agents)) {
    const known = found.get(agent.identityId);
    if (known) known.members.push(agent);
    else found.set(agent.identityId, { id: agent.identityId, agent, members: [agent] });
  }
  return [...found.values()];
}

/** The value all of them have, or undefined when they differ. */
export function common<T>(values: T[]): T | undefined {
  return values.every((v) => v === values[0]) ? values[0] : undefined;
}

export const spacePath = (spaceId: string, path = "") => `/spaces/${encodeURIComponent(spaceId)}/agents${path}`;

/** A change to the space's agents, tasks or messages: what is shown follows at once. */
export function useAgentAction<T = unknown>(spaceId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ path, method = "POST", body }: { path: string; method?: string; body?: unknown }) =>
      api<T>(spacePath(spaceId, path), { method, body: body ?? {} }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["agents", spaceId] }),
  });
}

export interface AgentChange {
  spaceId: string;
  path: string;
  method: string;
  body?: unknown;
}

/** The same change in several spaces, one after the other. */
export function useAgentChanges() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (changes: AgentChange[]) => {
      for (const { spaceId, path, method, body } of changes) await api(spacePath(spaceId, path), { method, body: body ?? {} });
    },
    onSettled: () => qc.invalidateQueries({ queryKey: ["agents"] }),
  });
}

/** The lanes of the board, in the order of the work; what waits for a person stands in the middle of it. */
export type Stage = "todo" | "active" | "attention" | "review" | "closed";
export const STAGES: Stage[] = ["todo", "active", "attention", "review", "closed"];

const STAGE_OF: Record<AgentTaskStatus, Stage> = {
  proposed: "attention",
  in_review: "review",
  blocked: "attention",
  failed: "attention",
  claimed: "active",
  in_progress: "active",
  todo: "todo",
  done: "closed",
  cancelled: "closed",
};

type Staged = Pick<AgentTaskInfo, "status"> & Partial<Pick<AgentTaskInfo, "ownerUserId" | "openQuestion" | "invited" | "waitsFor">>;

/** Where a task stands for the one who looks: what waits for somebody else isn't theirs to see to. */
export function stageOf(task: Staged, userId?: string): Stage {
  if (task.invited?.some((i) => i.ownerUserId === userId)) return "attention";
  const stage = STAGE_OF[task.status];
  if (userId && task.ownerUserId && task.ownerUserId !== userId) return stage === "attention" ? "active" : stage;
  // It goes on by itself, or once another agent answers.
  if (task.status === "blocked" && task.waitsFor === "quota") return "active";
  if (stage === "active" && task.openQuestion && forPeople(task.openQuestion)) return "attention";
  return stage;
}

/** Whether a question waits for a person rather than for another agent. */
export const forPeople = ({ question }: NonNullable<AgentTaskInfo["openQuestion"]>) => !question.askedAgentId || question.hung;

/** The question the server asks itself when agents talk on and on. */
export const isRounds = (body: string) => body.startsWith("🛑");

/** Whether one decides about a task: whose it is, or who runs the space. */
export const mayChange = (space: Pick<AgentSpace, "canEdit" | "isOwner" | "userId">, task: Pick<AgentTaskInfo, "ownerUserId">) =>
  space.canEdit && (space.isOwner || !task.ownerUserId || task.ownerUserId === space.userId);

const PRIORITY_RANK = { urgent: 0, high: 1, medium: 2, low: 3 };

/** The tasks of each stage: open ones by priority, closed ones latest first. */
export function groupTasks(tasks: AgentTaskInfo[], userId?: string): Record<Stage, AgentTaskInfo[]> {
  const groups: Record<Stage, AgentTaskInfo[]> = { todo: [], active: [], attention: [], review: [], closed: [] };
  for (const task of tasks) groups[stageOf(task, userId)].push(task);
  const latest = (a: AgentTaskInfo, b: AgentTaskInfo) => b.updatedAt.localeCompare(a.updatedAt);
  for (const stage of STAGES) groups[stage].sort(stage === "closed" ? latest : (a, b) => PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] || latest(a, b));
  return groups;
}

export const STEPS = ["created", "claimed", "working", "review", "done"] as const;
export type StepState = "past" | "current" | "problem" | "next";

/** How far a task is along its way, one state per step. */
export function stepStates(task: Pick<AgentTaskInfo, "status" | "claimedAt" | "resultSummary">): StepState[] {
  const at = {
    proposed: 0,
    todo: 1,
    claimed: 2,
    in_progress: 2,
    in_review: 3,
    done: 5,
    blocked: task.claimedAt ? 2 : 1,
    failed: 3,
    cancelled: task.resultSummary ? 3 : task.claimedAt ? 2 : 1,
  }[task.status];
  return STEPS.map((_, i) => {
    if (i < at) return "past";
    if (i > at || task.status === "cancelled") return "next";
    return task.status === "blocked" || task.status === "failed" ? "problem" : "current";
  });
}

/** Why a task is blocked, in the reader's language: the server writes its own reasons in English, for the agents. */
export function blockedText(reason: string): string {
  let m: RegExpMatchArray | null;
  if (/heartbeat timed out/i.test(reason)) return t("agents.blocked.offline");
  if ((m = reason.match(/^Agent "(.*)" was removed from the space/))) return t("agents.blocked.removed", { name: m[1]! });
  if ((m = reason.match(/^Quota exhausted: (.*)$/))) return t("agents.blocked.quota", { name: m[1]! });
  if ((m = reason.match(/^Signed out: (.*)$/))) return t("agents.blocked.signedOut", { name: m[1]! });
  if ((m = reason.match(/^Invitation declined: (.*)$/))) return t("agents.blocked.declined", { name: m[1]! });
  if ((m = reason.match(/^Awaiting an answer: ([\s\S]*)$/))) return t("agents.blocked.awaiting", { text: m[1]! });
  if (/token was revoked/i.test(reason)) return t("agents.blocked.disconnected");
  if ((m = reason.match(/^Maximum attempts \((\d+)\) reached/))) return t("agents.blocked.attempts", { count: Number(m[1]) });
  if (/budget exceeded/i.test(reason)) return t("agents.blocked.budget");
  if ((m = reason.match(/^Question\/approval timed out after \d+s: ([\s\S]*)$/))) return t("agents.blocked.question", { text: m[1]! });
  if ((m = reason.match(/^Awaiting human approval: ([\s\S]*)$/))) return t("agents.blocked.approval", { text: m[1]! });
  if ((m = reason.match(/^Execution failed: ([\s\S]*)$/))) return t("agents.blocked.error", { text: m[1]! });
  return reason;
}

/** The criteria of a task, one per line, without their list marks. */
export const criteriaOf = (text: string) =>
  text
    .split("\n")
    .map((line) => line.replace(/^\s*(?:[-*+]\s+|\d+(?:[.)]\s+|、\s*))?(?:\[[ xX]\]\s*)?/, "").trim())
    .filter(Boolean);
