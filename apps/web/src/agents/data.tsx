import { createContext, useContext, type ReactNode } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { t, type AgentInfo, type AgentTaskInfo, type AgentTaskStatus, type SpaceAgentSettings } from "@nootion/shared";
import { api } from "../lib/api";

/** What every part of the page needs about the space shown. */
export interface AgentSpace {
  spaceId: string;
  /** Connected agents. */
  agents: AgentInfo[];
  /** Also the ones disconnected since, named by older tasks. */
  allAgents: AgentInfo[];
  tasks: AgentTaskInfo[];
  settings: SpaceAgentSettings;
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

export type Stage = "attention" | "active" | "todo" | "closed";
export const STAGES: Stage[] = ["attention", "active", "todo", "closed"];

const STAGE_OF: Record<AgentTaskStatus, Stage> = {
  proposed: "attention",
  in_review: "attention",
  blocked: "attention",
  failed: "attention",
  claimed: "active",
  in_progress: "active",
  todo: "todo",
  done: "closed",
  cancelled: "closed",
};
export const stageOf = (task: Pick<AgentTaskInfo, "status">): Stage => STAGE_OF[task.status];

const PRIORITY_RANK = { urgent: 0, high: 1, medium: 2, low: 3 };

/** The tasks of each stage: open ones by priority, closed ones latest first. */
export function groupTasks(tasks: AgentTaskInfo[]): Record<Stage, AgentTaskInfo[]> {
  const groups: Record<Stage, AgentTaskInfo[]> = { attention: [], active: [], todo: [], closed: [] };
  for (const task of tasks) groups[stageOf(task)].push(task);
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
