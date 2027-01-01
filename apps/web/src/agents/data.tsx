import { createContext, useContext, type ReactNode } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  modelName,
  TASK_STALLED_MS,
  t,
  type AgentInfo,
  type AgentProject,
  type AgentTaskInfo,
  type AgentTaskStatus,
  type SpaceAgentSettings,
} from "@nootion/shared";
import { api } from "../lib/api";
import { refreshAgents } from "../lib/live";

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
  canEditRules?: boolean;
  canEdit: boolean;
  canComment: boolean;
  openTask: (id: string | null) => void;
  openAgent: (identityId: string, projectId?: string | null) => void;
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
    const key = agent.peer ? agent.id : agent.identityId;
    const known = found.get(key);
    if (known) known.members.push(agent);
    else found.set(key, { id: key, agent, members: [agent] });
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
    onSuccess: () => refreshAgents(qc, spaceId),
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
  handoff_pending: "active",
  // It goes on by a person's word only.
  paused: "attention",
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

/** What holds up the work of a project: the tasks that are stuck, and those that wait for a person's answer. */
export function heldUp(tasks: AgentTaskInfo[]): { blocked: number; asking: number } {
  const open = tasks.filter((x) => stageOf(x) !== "closed");
  const asking = open.filter((x) => x.openQuestion && forPeople(x.openQuestion));
  return { asking: asking.length, blocked: open.filter((x) => ["blocked", "failed"].includes(x.status) && !asking.includes(x)).length };
}

/** The question the server asks itself when agents talk on and on. */
export const isRounds = (body: string) => body.startsWith("🛑");

/** Whether one decides about a task: whose it is, or who runs the space. */
export const mayChange = (space: Pick<AgentSpace, "canEdit" | "isOwner" | "userId">, task: Pick<AgentTaskInfo, "ownerUserId"> & Partial<Pick<AgentTaskInfo, "project">>) =>
  space.canEdit && ((space.isOwner && !task.project) || !task.ownerUserId || task.ownerUserId === space.userId);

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
    paused: task.claimedAt ? 2 : 1,
    handoff_pending: 2,
  }[task.status];
  return STEPS.map((_, i) => {
    if (i < at) return "past";
    if (i > at || task.status === "cancelled") return "next";
    return task.status === "blocked" || task.status === "failed" ? "problem" : "current";
  });
}

/** What older runners wrote about themselves rather than about the work. */
const MACHINERY = /^(Prepared worktree on branch|Running \S+ in isolated worktree)/;
/** How far the work is, in the agent's words; empty when only its runner spoke. */
export const progressText = (note: string | null | undefined) =>
  // Its runner names the model as the command line takes it.
  note && !MACHINERY.test(note) ? note.replace(/^((?:已开始|Started) · )([a-z][\w.-]*)/, (_, start: string, model: string) => start + modelName(model)) : "";

/** What came out of a task, without the frame older runners put around it. */
export function resultText(summary: string | null): string {
  if (!summary?.startsWith("### What was done\n")) return summary ?? "";
  const said = summary
    .slice("### What was done\n".length)
    .replace(/\n+### Files changed\n[\s\S]*$/, "")
    .trim();
  const files = /\n### Files changed\n([\s\S]*?)(?:\n+### Test results|$)/.exec(summary)?.[1]?.trim() ?? "";
  return [/^Completed execution via /.test(said) ? "" : said, /^- `/.test(files) ? `**${t("agents.task.files")}**\n${files}` : ""].filter(Boolean).join("\n\n");
}
export const testText = (result: string | null) => (result && !/^CLI headless run exited with code/.test(result) ? result : "");

/** What went wrong while its command line ran: in a line for people, and as the computer said it. */
export function failure(reason: string): { said: string; detail: string } | null {
  const text = /^Execution failed: ([\s\S]*)$/.exec(reason)?.[1]?.trim();
  if (text === undefined) return null;
  if (/auto-denied|permission[s]? .*(denied|cannot prompt)/i.test(text)) return { said: t("agents.blocked.tools"), detail: text };
  // Said for people already.
  if (/[\u4e00-\u9fff]/.test(text) && text.length < 120) return { said: text, detail: "" };
  return { said: t("agents.blocked.failed"), detail: text };
}

/** Where the work of an agent stands: what it does, what waits for it, what waits for others, and what is behind it. */
export interface Workload {
  running: AgentTaskInfo[];
  queued: AgentTaskInfo[];
  /** Those of others who asked it something. */
  asked: AgentTaskInfo[];
  stopped: AgentTaskInfo[];
  /** Its own, waiting for someone's verdict, and those of others that wait for its own. */
  review: AgentTaskInfo[];
  finished: AgentTaskInfo[];
}

export function workloadOf(members: Pick<AgentInfo, "id">[], tasks: AgentTaskInfo[]): Workload {
  const ids = new Set(members.map((m) => m.id));
  const load: Workload = { running: [], queued: [], asked: [], stopped: [], review: [], finished: [] };
  for (const task of tasks) {
    const on = ids.has(task.assigneeAgentId ?? "");
    if (on && ["claimed", "in_progress"].includes(task.status)) load.running.push(task);
    else if (ids.has(task.openQuestion?.question?.askedAgentId ?? "") && !["done", "cancelled"].includes(task.status)) load.asked.push(task);
    else if (task.status !== "paused" && ids.has(task.pendingHandoffToAgentId ?? "")) load.queued.push(task);
    else if (task.status === "todo" && (on || (!task.assigneeAgentId && task.assigneeAgentIds.some((id) => ids.has(id))))) load.queued.push(task);
    else if (on && ["blocked", "failed", "proposed", "paused"].includes(task.status)) load.stopped.push(task);
    else if (task.status === "in_review" && (on || ids.has(task.reviewerAgentId ?? ""))) load.review.push(task);
    else if (
      (task.status === "done" || task.status === "cancelled") &&
      (on || ids.has(task.lastSubmittedByAgentId ?? "") || ids.has(task.reviewerAgentId ?? "") || task.assigneeAgentIds.some((id) => ids.has(id)))
    ) {
      load.finished.push(task);
    }
  }
  const latest = (a: AgentTaskInfo, b: AgentTaskInfo) => b.updatedAt.localeCompare(a.updatedAt);
  // In the order they will be taken.
  load.queued.sort((a, b) => PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] || a.createdAt.localeCompare(b.createdAt));
  for (const list of [load.running, load.asked, load.stopped, load.review, load.finished]) list.sort(latest);
  return load;
}

/** Total historical and active tasks an agent participated in among a task set (including done and cancelled). */
export function agentTaskCount(members: Pick<AgentInfo, "id">[], tasks: AgentTaskInfo[]): number {
  const ids = new Set(members.map((m) => m.id));
  return tasks.filter(
    (task) =>
      ids.has(task.assigneeAgentId ?? "") ||
      task.assigneeAgentIds.some((id) => ids.has(id)) ||
      ids.has(task.lastSubmittedByAgentId ?? "") ||
      ids.has(task.reviewerAgentId ?? "") ||
      ids.has(task.pendingHandoffToAgentId ?? ""),
  ).length;
}

/** Blocked tasks currently assigned to an agent among a task set. */
export function agentBlockedCount(members: Pick<AgentInfo, "id">[], tasks: AgentTaskInfo[]): number {
  const ids = new Set(members.map((m) => m.id));
  return tasks.filter(
    (task) =>
      task.status === "blocked" &&
      (ids.has(task.assigneeAgentId ?? "") || (!task.assigneeAgentId && task.assigneeAgentIds.some((id) => ids.has(id)))),
  ).length;
}

/** The agents there now before the others. */
export const presentFirst = (a: AgentInSpaces, b: AgentInSpaces) => {
  const rank = ({ members }: AgentInSpaces) => (members.every((m) => m.status === "offline") ? 1 : 0);
  return rank(a) - rank(b) || a.agent.name.localeCompare(b.agent.name);
};

/** Who is on a project: persistent project members (conversations, defaults, and anyone who joined or worked on it) until explicitly removed. */
export const inProject = (
  project: Pick<AgentProject, "id" | "spaceId" | "assigneeAgentIds"> & Partial<Pick<AgentProject, "memberAgentIds" | "removedAgentIds">>,
  team: AgentInSpaces[],
  tasks: Pick<AgentTaskInfo, "id" | "status" | "assigneeAgentId" | "assigneeAgentIds" | "lastSubmittedByAgentId">[],
): AgentInSpaces[] => {
  const removed = new Set(project.removedAgentIds ?? []);
  const persistent = new Set(project.memberAgentIds ?? []);
  return team
    .flatMap((a) => {
      const member = a.members.find((m) => m.spaceId === project.spaceId);
      if (!member || removed.has(member.id)) return [];
      const here =
        persistent.has(member.id) ||
        member.projectId === project.id ||
        project.assigneeAgentIds.includes(member.id) ||
        tasks.some((x) => member.runningTaskIds.includes(x.id) || holdersOf(x).includes(member.id) || x.lastSubmittedByAgentId === member.id);
      return here ? [{ ...a, agent: member }] : [];
    })
    .sort(presentFirst);
};

/**
 * When a task last gave a sign of itself: a word of its agent, a tool update, or a CLI heartbeat.
 * @param updatedAt Task row update time.
 * @param activity Latest task activity, including heartbeat-only pings.
 */
export const lastSign = ({ updatedAt, activity }: Pick<AgentTaskInfo, "updatedAt" | "activity">) => {
  const beat = activity?.heartbeatAt && activity.heartbeatAt > updatedAt ? activity.heartbeatAt : updatedAt;
  return activity && activity.at > beat ? activity.at : beat;
};
export const isStalled = (
  task: Pick<AgentTaskInfo, "updatedAt" | "activity"> & Partial<Pick<AgentTaskInfo, "status">>,
  now = Date.now(),
) => (!task.status || task.status === "claimed" || task.status === "in_progress") && now - new Date(lastSign(task)).getTime() > TASK_STALLED_MS;

/** Whether a reviewer agent is actively running automated review on this `in_review` task right now. */
export const isReviewing = (task: Pick<AgentTaskInfo, "id" | "status" | "reviewerAgentId">, agents: readonly AgentInfo[]) =>
  task.status === "in_review" &&
  agents.some((a) => a.runningTaskIds.includes(task.id) && (!task.reviewerAgentId || a.id === task.reviewerAgentId));

/** Whom a task is with: the one it goes on with, the one working on it, or while nobody is, those it was given to. */
export const holdersOf = (task: Pick<AgentTaskInfo, "assigneeAgentId" | "assigneeAgentIds"> & Partial<Pick<AgentTaskInfo, "pendingHandoffToAgentId">>) =>
  task.pendingHandoffToAgentId ? [task.pendingHandoffToAgentId] : task.assigneeAgentId ? [task.assigneeAgentId] : task.assigneeAgentIds;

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
  const failed = failure(reason);
  if (failed) return failed.said;
  return reason;
}

/** The criteria of a task, one per line, without their list marks. */
export const criteriaOf = (text: string) =>
  text
    .split("\n")
    .map((line) => line.replace(/^\s*(?:[-*+]\s+|\d+(?:[.)]\s+|、\s*))?(?:\[[ xX]\]\s*)?/, "").trim())
    .filter(Boolean);
