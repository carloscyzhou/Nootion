import { useMemo } from "react";
import { useQueries } from "@tanstack/react-query";
import {
  t,
  type AgentChatInfo,
  type AgentInfo,
  type AgentProject,
  type AgentTaskInfo,
  type SpaceAgentSettings,
  type WorkspaceSummary,
} from "@nootion/shared";
import { api } from "../lib/api";
import { workspaceName } from "../lib/labels";
import { useWorkspaces } from "../lib/queries";
import { projectColor } from "./Board";
import { spacePath } from "./data";
import { isAgentsRoute } from "./pane";

const VIEW_KINDS = new Set(["board", "chat", "activity", "closed", "quota", "archived"]);

export type AgentsTabIcon = "agents" | "project" | "chat" | "task" | "agent" | "quota" | "activity" | "closed" | "archived";

export interface AgentsTabPlace {
  title: string;
  tooltip: string;
  icon: AgentsTabIcon;
  projectColor?: string;
}

export interface AgentsTabMeta {
  workspaces: WorkspaceSummary[];
  projects: Map<string, AgentProject>;
  tasks: Map<string, AgentTaskInfo>;
  chats: Map<string, AgentChatInfo>;
  agents: Map<string, AgentInfo>;
}

const pathnameOf = (path: string) => (path.split("#")[0] ?? "").split("?")[0] || "/";
const searchOf = (path: string) => {
  const clean = path.split("#")[0] ?? "";
  const idx = clean.indexOf("?");
  return idx >= 0 ? clean.slice(idx + 1) : "";
};

const isTaskId = (task: string | null): task is string => !!task && !VIEW_KINDS.has(task);

/** Resolves a readable title, tooltip, and icon kind for any `/agents` tab URL. */
export function resolveAgentsTab(path: string, meta: AgentsTabMeta): AgentsTabPlace {
  const params = new URLSearchParams(searchOf(path));
  const spaceId = params.get("space");
  const projectId = params.get("project");
  const taskParam = params.get("task");
  const chatId = params.get("chat");
  const agentId = params.get("agent");

  const project = projectId ? meta.projects.get(projectId) : undefined;
  const projectLabel = project?.name;

  if (agentId) {
    const agent = meta.agents.get(agentId);
    const title = agent?.name ?? t("agents.title");
    const tooltip = projectLabel ? `${projectLabel} / ${title}` : title;
    return { title, tooltip, icon: "agent" };
  }

  if (isTaskId(taskParam)) {
    const task = meta.tasks.get(taskParam);
    const taskProject = task?.project?.name ?? projectLabel;
    const title = task?.title ?? taskProject ?? t("agents.title");
    const tooltip = task?.title && taskProject ? `${taskProject} / ${task.title}` : title;
    return { title, tooltip, icon: "task" };
  }

  if (taskParam === "quota") {
    const title = t("agents.quota.panel.title");
    return { title, tooltip: title, icon: "quota" };
  }

  if (taskParam === "archived") {
    const title = t("agents.chat.archived");
    return { title, tooltip: title, icon: "archived" };
  }

  if (taskParam === "activity") {
    const base = t("agents.activity");
    const title = projectLabel ? `${projectLabel} / ${base}` : base;
    return { title, tooltip: title, icon: "activity" };
  }

  if (taskParam === "closed") {
    const base = t("agents.group.closed");
    const title = projectLabel ? `${projectLabel} / ${base}` : base;
    return { title, tooltip: title, icon: "closed" };
  }

  if (taskParam === "chat" || chatId) {
    if (chatId === "new") {
      const base = t("agents.chat.new");
      const title = projectLabel ? `${projectLabel} / ${base}` : base;
      return { title, tooltip: title, icon: "chat" };
    }
    if (chatId) {
      const chat = meta.chats.get(chatId);
      const chatProject = chat?.projectId ? meta.projects.get(chat.projectId)?.name ?? projectLabel : projectLabel;
      const chatTitle = chat?.title?.trim();
      const title = chatTitle || (chatProject ? `${chatProject} / ${t("agents.chat.new")}` : t("agents.chat.new"));
      const tooltip = chatTitle && chatProject ? `${chatProject} / ${chatTitle}` : title;
      return { title, tooltip, icon: "chat" };
    }
    const base = projectLabel ? `${projectLabel} / ${t("agents.chat")}` : t("agents.chats");
    return { title: base, tooltip: base, icon: "chat" };
  }

  if (projectId) {
    const title = projectLabel ?? t("agents.title");
    return {
      title,
      tooltip: title,
      icon: "project",
      projectColor: project ? projectColor(project.id, project.color) : undefined,
    };
  }

  if (spaceId && meta.workspaces.length > 1) {
    const ws = meta.workspaces.find((w) => w.id === spaceId);
    if (ws) {
      const title = `${t("agents.title")} / ${workspaceName(ws)}`;
      return { title, tooltip: title, icon: "agents" };
    }
  }

  const title = t("agents.title");
  return { title, tooltip: title, icon: "agents" };
}

/**
 * Loads only the agent metadata referenced by currently open `/agents` tabs, sharing React Query keys with
 * `AgentsPage` so no duplicate requests are made and zero queries run when no `/agents` tab is open.
 */
export function useAgentsTabMeta(paths: string[]): AgentsTabMeta {
  const workspaces = useWorkspaces().data ?? [];
  const needs = useMemo(() => {
    let projects = false;
    let tasks = false;
    let chats = false;
    let agents = false;
    const chatIds = new Set<string>();
    for (const path of paths) {
      if (!isAgentsRoute(pathnameOf(path))) continue;
      const p = new URLSearchParams(searchOf(path));
      if (p.get("project")) projects = true;
      const task = p.get("task");
      if (isTaskId(task)) {
        tasks = true;
        projects = true;
      }
      const chat = p.get("chat");
      if (chat && chat !== "new") {
        chats = true;
        projects = true;
        chatIds.add(chat);
      }
      if (p.get("agent")) agents = true;
    }
    return { projects, tasks, chats, agents, chatIds };
  }, [paths]);

  const projectQueries = useQueries({
    queries: workspaces.map((w) => ({
      queryKey: ["agents", w.id, "projects"],
      queryFn: async () => (await api<{ projects: AgentProject[] }>(spacePath(w.id, "/projects"))).projects,
      enabled: needs.projects,
    })),
  });
  const taskQueries = useQueries({
    queries: workspaces.map((w) => ({
      queryKey: ["agents", w.id, "tasks"],
      queryFn: async () => (await api<{ tasks: AgentTaskInfo[] }>(spacePath(w.id, "/tasks?brief=1"))).tasks,
      enabled: needs.tasks,
    })),
  });
  const chatQueries = useQueries({
    queries: workspaces.map((w) => ({
      queryKey: ["agents", w.id, "chats"],
      queryFn: async () => (await api<{ chats: AgentChatInfo[] }>(spacePath(w.id, "/chats"))).chats,
      enabled: needs.chats,
    })),
  });
  const activeChatsLoaded = needs.chats && chatQueries.length > 0 && chatQueries.every((q) => q.data !== undefined);
  const needsArchived = useMemo(() => {
    if (!activeChatsLoaded || needs.chatIds.size === 0) return false;
    const live = new Set(chatQueries.flatMap((q) => (q.data ?? []).map((c) => c.id)));
    for (const id of needs.chatIds) if (!live.has(id)) return true;
    return false;
  }, [activeChatsLoaded, needs.chatIds, chatQueries]);
  const archivedChatQueries = useQueries({
    queries: workspaces.map((w) => ({
      queryKey: ["agents", w.id, "archivedChats"],
      queryFn: async () => (await api<{ chats: AgentChatInfo[] }>(spacePath(w.id, "/chats/archived"))).chats,
      enabled: needsArchived,
    })),
  });
  const agentQueries = useQueries({
    queries: workspaces.map((w) => ({
      queryKey: ["agents", w.id],
      queryFn: () => api<{ agents: AgentInfo[]; settings: SpaceAgentSettings }>(spacePath(w.id, "?includeRevoked=1&others=1")),
      enabled: needs.agents,
    })),
  });

  const projectVersion = projectQueries.map((q) => q.dataUpdatedAt).join();
  const taskVersion = taskQueries.map((q) => q.dataUpdatedAt).join();
  const chatVersion = `${chatQueries.map((q) => q.dataUpdatedAt).join()}|${archivedChatQueries.map((q) => q.dataUpdatedAt).join()}`;
  const agentVersion = agentQueries.map((q) => q.dataUpdatedAt).join();

  return useMemo(() => {
    const projects = new Map<string, AgentProject>();
    for (const q of projectQueries) for (const p of q.data ?? []) projects.set(p.id, p);
    const tasks = new Map<string, AgentTaskInfo>();
    for (const q of taskQueries) for (const item of q.data ?? []) tasks.set(item.id, item);
    const chats = new Map<string, AgentChatInfo>();
    for (const q of [...chatQueries, ...archivedChatQueries]) for (const c of q.data ?? []) chats.set(c.id, c);
    const agents = new Map<string, AgentInfo>();
    for (const q of agentQueries) for (const a of q.data?.agents ?? []) agents.set(a.id, a);
    return { workspaces, projects, tasks, chats, agents };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspaces, projectVersion, taskVersion, chatVersion, agentVersion]);
}
