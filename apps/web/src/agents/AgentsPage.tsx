import { useEffect, useMemo, useState, type FormEvent } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  Bot,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  ExternalLink,
  FileText,
  GitBranch,
  GitPullRequest,
  KeyRound,
  MessageSquare,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Send,
  Settings,
  Shield,
  ShieldAlert,
  Sparkles,
  Trash2,
} from "lucide-react";
import {
  AGENT_KINDS,
  AGENT_MESSAGE_KINDS,
  AGENT_ROLES,
  AGENT_TASK_PRIORITIES,
  AGENT_TASK_STATUSES,
  intlLocale,
  t,
  type AgentEventInfo,
  type AgentInfo,
  type AgentKind,
  type AgentMessageInfo,
  type AgentMessageKind,
  type AgentRole,
  type AgentTaskInfo,
  type AgentTaskPriority,
  type AgentTaskStatus,
  type SpaceAgentSettings,
} from "@nootion/shared";
import { api } from "../lib/api";
import { copyText } from "../lib/browser";
import { ask } from "../lib/confirm";
import { workspaceName } from "../lib/labels";
import { useWorkspacePages, useWorkspaces } from "../lib/queries";
import { pageTitle } from "../lib/tree";
import { Button, CancelButton, ErrorText, Field, Modal, Select } from "../components/ui";

type TabKey = "board" | "discussion" | "team" | "audit" | "settings";

const BOARD_COLUMNS: { key: string; statuses: AgentTaskStatus[]; labelKey: Parameters<typeof t>[0]; accent: string }[] = [
  { key: "proposed", statuses: ["proposed"], labelKey: "agents.status.proposed", accent: "border-purple-300 dark:border-purple-800" },
  { key: "todo", statuses: ["todo"], labelKey: "agents.status.todo", accent: "border-neutral-300 dark:border-neutral-700" },
  { key: "active", statuses: ["claimed", "in_progress"], labelKey: "agents.status.in_progress", accent: "border-blue-400 dark:border-blue-700" },
  { key: "review", statuses: ["in_review"], labelKey: "agents.status.in_review", accent: "border-amber-400 dark:border-amber-700" },
  { key: "blocked", statuses: ["blocked", "failed"], labelKey: "agents.status.blocked", accent: "border-red-400 dark:border-red-800" },
  { key: "done", statuses: ["done"], labelKey: "agents.status.done", accent: "border-emerald-400 dark:border-emerald-800" },
];

function formatTime(iso: string | null): string {
  if (!iso) return "—";
  return new Date(iso).toLocaleString(intlLocale(), {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function statusBadgeClass(status: AgentTaskStatus): string {
  switch (status) {
    case "proposed":
      return "bg-purple-100 text-purple-800 dark:bg-purple-950/70 dark:text-purple-300";
    case "todo":
      return "bg-neutral-100 text-neutral-700 dark:bg-neutral-800 dark:text-neutral-300";
    case "claimed":
    case "in_progress":
      return "bg-blue-100 text-blue-800 dark:bg-blue-950/70 dark:text-blue-300";
    case "in_review":
      return "bg-amber-100 text-amber-800 dark:bg-amber-950/70 dark:text-amber-300";
    case "done":
      return "bg-emerald-100 text-emerald-800 dark:bg-emerald-950/70 dark:text-emerald-300";
    case "blocked":
    case "failed":
      return "bg-red-100 text-red-800 dark:bg-red-950/70 dark:text-red-300";
    case "cancelled":
      return "bg-neutral-200 text-neutral-500 dark:bg-neutral-800 dark:text-neutral-500";
  }
}

function priorityBadgeClass(priority: AgentTaskPriority): string {
  switch (priority) {
    case "urgent":
      return "bg-red-600 text-white";
    case "high":
      return "bg-orange-100 text-orange-800 dark:bg-orange-950/70 dark:text-orange-300";
    case "medium":
      return "bg-blue-50 text-blue-700 dark:bg-blue-950/50 dark:text-blue-300";
    case "low":
      return "bg-neutral-100 text-neutral-600 dark:bg-neutral-800 dark:text-neutral-400";
  }
}

function agentDotClass(agent: Pick<AgentInfo, "status" | "paused" | "revokedAt">): string {
  if (agent.revokedAt) return "bg-neutral-400";
  if (agent.paused) return "bg-red-500";
  if (agent.status === "busy") return "bg-amber-500 animate-pulse";
  if (agent.status === "online") return "bg-emerald-500";
  return "bg-neutral-400";
}

function kindLabel(kind: AgentKind): string {
  return t(`agents.kind.${kind}`);
}

function roleLabel(role: AgentRole): string {
  return t(`agents.role.${role}`);
}

function statusLabel(status: AgentTaskStatus): string {
  return t(`agents.status.${status}`);
}

function priorityLabel(priority: AgentTaskPriority): string {
  return t(`agents.priority.${priority}`);
}

export function AgentsPage() {
  const qc = useQueryClient();
  const workspaces = useWorkspaces();
  const [params, setParams] = useSearchParams();
  const requestedSpace = params.get("space") ?? "";
  const requestedTab = (params.get("tab") as TabKey | null) ?? "board";
  const activeTab: TabKey = ["board", "discussion", "team", "audit", "settings"].includes(requestedTab) ? requestedTab : "board";

  const defaultSpaceId = useMemo(() => {
    const list = workspaces.data ?? [];
    if (requestedSpace && list.some((w) => w.id === requestedSpace)) return requestedSpace;
    return list.find((w) => w.kind === "personal")?.id ?? list[0]?.id ?? "";
  }, [workspaces.data, requestedSpace]);

  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [creatingTask, setCreatingTask] = useState(false);
  const [creatingToken, setCreatingToken] = useState(false);
  const [issuedToken, setIssuedToken] = useState<{ token: string; agent: AgentInfo } | null>(null);

  const setSpaceId = (id: string) => {
    setSelectedTaskId(null);
    setParams((prev) => {
      const next = new URLSearchParams(prev);
      next.set("space", id);
      return next;
    });
  };

  const setTab = (tab: TabKey) => {
    setParams((prev) => {
      const next = new URLSearchParams(prev);
      if (defaultSpaceId) next.set("space", defaultSpaceId);
      next.set("tab", tab);
      return next;
    });
  };

  const agentsQuery = useQuery({
    queryKey: ["agents", defaultSpaceId],
    queryFn: () =>
      api<{ agents: AgentInfo[]; settings: SpaceAgentSettings }>(
        `/spaces/${encodeURIComponent(defaultSpaceId)}/agents?includeRevoked=1`,
      ),
    enabled: !!defaultSpaceId,
  });

  const tasksQuery = useQuery({
    queryKey: ["agents", defaultSpaceId, "tasks"],
    queryFn: () => api<{ tasks: AgentTaskInfo[] }>(`/spaces/${encodeURIComponent(defaultSpaceId)}/agents/tasks`),
    enabled: !!defaultSpaceId,
  });

  const globalThreadQuery = useQuery({
    queryKey: ["agents", defaultSpaceId, "global-thread"],
    queryFn: () =>
      api<{ totalCount: number; maxRound: number; summary: string; messages: AgentMessageInfo[] }>(
        `/spaces/${encodeURIComponent(defaultSpaceId)}/agents/messages/thread?limit=60`,
      ),
    enabled: !!defaultSpaceId && activeTab === "discussion",
  });

  const eventsQuery = useQuery({
    queryKey: ["agents", defaultSpaceId, "events"],
    queryFn: () => api<{ events: AgentEventInfo[] }>(`/spaces/${encodeURIComponent(defaultSpaceId)}/agents/events?limit=150`),
    enabled: !!defaultSpaceId && activeTab === "audit",
  });

  const spacePages = useWorkspacePages(defaultSpaceId);

  const agentsList = useMemo(() => agentsQuery.data?.agents ?? [], [agentsQuery.data]);
  const activeAgents = useMemo(() => agentsList.filter((a) => !a.revokedAt), [agentsList]);
  const settings = agentsQuery.data?.settings;
  const tasks = useMemo(() => tasksQuery.data?.tasks ?? [], [tasksQuery.data]);
  const selectedTask = useMemo(() => tasks.find((tk) => tk.id === selectedTaskId) ?? null, [tasks, selectedTaskId]);

  const invalidateSpace = () => qc.invalidateQueries({ queryKey: ["agents", defaultSpaceId] });

  const visibleColumns = useMemo(() => {
    const hasProposed = tasks.some((tk) => tk.status === "proposed");
    return BOARD_COLUMNS.filter((col) => col.key !== "proposed" || hasProposed);
  }, [tasks]);

  const alertsCount = useMemo(
    () =>
      tasks.filter((tk) => tk.status === "blocked" || tk.status === "failed" || tk.status === "proposed").length +
      activeAgents.filter((a) => a.paused).length,
    [tasks, activeAgents],
  );

  if (workspaces.isLoading) {
    return <div className="p-10 text-sm text-neutral-500">{t("common.loading")}</div>;
  }

  return (
    <div className="mx-auto flex h-full max-w-[1600px] flex-col px-4 py-6 sm:px-7" data-agents-page>
      {/* Top Header */}
      <div className="mb-4 flex flex-wrap items-start justify-between gap-4">
        <div>
          <div className="flex items-center gap-2.5">
            <Bot size={24} className="text-blue-600 dark:text-blue-400" />
            <h1 className="text-2xl font-bold tracking-tight">{t("agents.title")}</h1>
            {alertsCount > 0 && (
              <span className="inline-flex items-center gap-1 rounded-full bg-red-100 px-2.5 py-0.5 text-xs font-semibold text-red-700 dark:bg-red-950/70 dark:text-red-300">
                <AlertTriangle size={12} /> {alertsCount}
              </span>
            )}
          </div>
          <p className="mt-0.5 text-sm text-neutral-500">{t("agents.subtitle")}</p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {(workspaces.data?.length ?? 0) > 1 && (
            <Select
              value={defaultSpaceId}
              onChange={(e) => setSpaceId(e.target.value)}
              aria-label={t("agents.space")}
              data-agents-space-select
            >
              {workspaces.data?.map((w) => (
                <option key={w.id} value={w.id}>
                  {workspaceName(w)}
                </option>
              ))}
            </Select>
          )}
          <Button variant="ghost" onClick={() => void invalidateSpace()} title="Refresh">
            <RefreshCw size={15} />
          </Button>
          <Button variant="ghost" onClick={() => setCreatingToken(true)} data-create-agent-token>
            <KeyRound size={15} /> {t("agents.newAgent")}
          </Button>
          <Button onClick={() => setCreatingTask(true)} data-create-agent-task>
            <Plus size={15} /> {t("agents.newTask")}
          </Button>
        </div>
      </div>

      {/* Live Agent Status Strip */}
      <div className="mb-4 flex flex-wrap items-center gap-2 rounded-xl border border-neutral-200 bg-neutral-50/70 px-3.5 py-2.5 dark:border-neutral-800 dark:bg-neutral-900/60">
        {activeAgents.length === 0 ? (
          <span className="text-xs text-neutral-500">{t("agents.team.empty")}</span>
        ) : (
          activeAgents.map((ag) => (
            <button
              key={ag.id}
              type="button"
              onClick={() => setTab("team")}
              className="inline-flex items-center gap-2 rounded-lg border border-neutral-200 bg-white px-2.5 py-1 text-xs shadow-2xs transition hover:border-blue-400 dark:border-neutral-700 dark:bg-neutral-800"
              data-agent-pill={ag.name}
            >
              <span className={`size-2 rounded-full ${agentDotClass(ag)}`} />
              <span className="font-semibold">{ag.name}</span>
              <span className="rounded bg-neutral-100 px-1.5 py-0.5 text-[11px] text-neutral-600 dark:bg-neutral-700 dark:text-neutral-300">
                {kindLabel(ag.kind)}
              </span>
              <span className="text-[11px] text-blue-600 dark:text-blue-400">{roleLabel(ag.role)}</span>
              {ag.paused && (
                <span className="rounded bg-red-100 px-1.5 py-0.5 text-[10px] font-semibold text-red-700 dark:bg-red-950 dark:text-red-300">
                  {t("agents.paused")}
                </span>
              )}
            </button>
          ))
        )}
      </div>

      {/* Issued Plaintext Token Banner (shown once) */}
      {issuedToken && (
        <IssuedTokenBanner
          token={issuedToken.token}
          agent={issuedToken.agent}
          onDismiss={() => setIssuedToken(null)}
        />
      )}

      {/* Navigation Tabs */}
      <div className="mb-4 flex flex-wrap gap-1 border-b border-neutral-200 pb-2 dark:border-neutral-800" role="tablist">
        {(
          [
            ["board", t("agents.tab.board"), tasks.length],
            ["discussion", t("agents.tab.discussion"), null],
            ["team", t("agents.tab.team"), activeAgents.length],
            ["audit", t("agents.tab.audit"), null],
            ["settings", t("agents.tab.settings"), null],
          ] as const
        ).map(([key, label, count]) => (
          <button
            key={key}
            type="button"
            role="tab"
            aria-selected={activeTab === key}
            onClick={() => setTab(key)}
            data-agents-tab={key}
            className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-medium transition ${
              activeTab === key
                ? "bg-blue-600 text-white"
                : "text-neutral-600 hover:bg-neutral-100 dark:text-neutral-400 dark:hover:bg-neutral-800"
            }`}
          >
            {label}
            {count !== null && (
              <span
                className={`rounded-full px-1.5 text-xs ${
                  activeTab === key ? "bg-blue-500 text-white" : "bg-neutral-200/80 text-neutral-700 dark:bg-neutral-800 dark:text-neutral-300"
                }`}
              >
                {count}
              </span>
            )}
          </button>
        ))}
      </div>

      {/* Tab Content */}
      <div className="min-h-0 flex-1 overflow-y-auto">
        {activeTab === "board" && (
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-5" data-agents-kanban>
            {visibleColumns.map((col) => {
              const colTasks = tasks.filter((tk) => col.statuses.includes(tk.status));
              return (
                <div
                  key={col.key}
                  data-kanban-col={col.key}
                  className={`flex min-h-[340px] flex-col rounded-xl border-t-4 border-x border-b border-neutral-200 bg-neutral-50/60 p-3 dark:border-neutral-800 dark:bg-neutral-900/40 ${col.accent}`}
                >
                  <div className="mb-3 flex items-center justify-between">
                    <h2 className="text-sm font-semibold">{t(col.labelKey)}</h2>
                    <span className="rounded-full bg-neutral-200/80 px-2 py-0.5 text-xs font-medium dark:bg-neutral-800">
                      {colTasks.length}
                    </span>
                  </div>
                  <div className="space-y-2.5">
                    {colTasks.length === 0 ? (
                      <p className="py-8 text-center text-xs text-neutral-400">{t("agents.task.empty")}</p>
                    ) : (
                      colTasks.map((tk) => (
                        <TaskCard
                          key={tk.id}
                          task={tk}
                          spaceId={defaultSpaceId}
                          onOpen={() => setSelectedTaskId(tk.id)}
                          onChanged={invalidateSpace}
                        />
                      ))
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {activeTab === "discussion" && (
          <GlobalDiscussionPanel
            spaceId={defaultSpaceId}
            agents={activeAgents}
            maxRounds={settings?.maxThreadRounds ?? 10}
            messages={globalThreadQuery.data?.messages ?? []}
            summary={globalThreadQuery.data?.summary ?? ""}
            onSent={() => {
              void qc.invalidateQueries({ queryKey: ["agents", defaultSpaceId, "global-thread"] });
              void invalidateSpace();
            }}
          />
        )}

        {activeTab === "team" && (
          <TeamAndTokensPanel
            spaceId={defaultSpaceId}
            agents={agentsList}
            settings={settings}
            onNewToken={() => setCreatingToken(true)}
            onChanged={invalidateSpace}
          />
        )}

        {activeTab === "audit" && <AuditLogPanel events={eventsQuery.data?.events ?? []} onSelectTask={(id) => setSelectedTaskId(id)} />}

        {activeTab === "settings" && settings && (
          <SafetySettingsPanel spaceId={defaultSpaceId} settings={settings} onSaved={invalidateSpace} />
        )}
      </div>

      {/* Create Task Modal */}
      {creatingTask && defaultSpaceId && (
        <CreateTaskModal
          spaceId={defaultSpaceId}
          agents={activeAgents}
          tasks={tasks}
          pages={spacePages.data ?? []}
          onClose={() => setCreatingTask(false)}
          onCreated={() => {
            setCreatingTask(false);
            void invalidateSpace();
          }}
        />
      )}

      {/* Create Agent Token Modal */}
      {creatingToken && defaultSpaceId && (
        <CreateAgentTokenModal
          spaceId={defaultSpaceId}
          onClose={() => setCreatingToken(false)}
          onCreated={(created) => {
            setCreatingToken(false);
            setIssuedToken(created);
            void invalidateSpace();
          }}
        />
      )}

      {/* Task Detail Drawer / Modal */}
      {selectedTask && defaultSpaceId && (
        <TaskDetailModal
          spaceId={defaultSpaceId}
          task={selectedTask}
          allTasks={tasks}
          agents={activeAgents}
          pages={spacePages.data ?? []}
          maxRounds={settings?.maxThreadRounds ?? 10}
          onClose={() => setSelectedTaskId(null)}
          onChanged={invalidateSpace}
        />
      )}
    </div>
  );
}

function IssuedTokenBanner({
  token,
  agent,
  onDismiss,
}: {
  token: string;
  agent: AgentInfo;
  onDismiss: () => void;
}) {
  const [copied, setCopied] = useState<"token" | "mcp" | "runner" | null>(null);
  const origin = typeof window !== "undefined" ? window.location.origin : "http://localhost:3000";
  const mcpCmd = `claude mcp add --transport http nootion ${origin}/mcp --header "Authorization: Bearer ${token}"`;
  const runnerCmd = `pnpm --filter @nootion/agent-runner start -- --url ${origin} --token ${token} --kind ${agent.kind} --repo .`;

  const copy = async (which: "token" | "mcp" | "runner", value: string) => {
    await copyText(value);
    setCopied(which);
    setTimeout(() => setCopied(null), 2000);
  };

  return (
    <div
      className="mb-4 rounded-xl border border-emerald-300 bg-emerald-50/80 p-4 text-sm dark:border-emerald-800 dark:bg-emerald-950/40"
      data-issued-agent-token
    >
      <div className="mb-2 flex items-start justify-between gap-2">
        <div className="font-semibold text-emerald-900 dark:text-emerald-200">
          <Sparkles size={15} className="mr-1.5 inline" />
          {agent.name} ({kindLabel(agent.kind)} · {roleLabel(agent.role)}) — {t("agents.tokenOnce")}
        </div>
        <Button variant="ghost" onClick={onDismiss} className="px-2 py-1 text-xs">
          OK
        </Button>
      </div>
      <div className="space-y-2">
        <div className="flex items-center gap-2">
          <code className="flex-1 overflow-x-auto rounded border border-emerald-200 bg-white px-2.5 py-1.5 font-mono text-xs dark:border-emerald-900 dark:bg-neutral-900">
            {token}
          </code>
          <Button variant="ghost" onClick={() => void copy("token", token)}>
            {copied === "token" ? <Check size={14} /> : <Copy size={14} />}
          </Button>
        </div>
        <div className="text-xs font-medium text-neutral-600 dark:text-neutral-400">{t("agents.mcpCommand")}:</div>
        <div className="flex items-center gap-2">
          <code className="flex-1 overflow-x-auto rounded border border-neutral-200 bg-white px-2.5 py-1 font-mono text-[11px] dark:border-neutral-800 dark:bg-neutral-900">
            {mcpCmd}
          </code>
          <Button variant="ghost" onClick={() => void copy("mcp", mcpCmd)}>
            {copied === "mcp" ? <Check size={14} /> : <Copy size={14} />}
          </Button>
        </div>
        <div className="flex items-center gap-2">
          <code className="flex-1 overflow-x-auto rounded border border-neutral-200 bg-white px-2.5 py-1 font-mono text-[11px] dark:border-neutral-800 dark:bg-neutral-900">
            {runnerCmd}
          </code>
          <Button variant="ghost" onClick={() => void copy("runner", runnerCmd)}>
            {copied === "runner" ? <Check size={14} /> : <Copy size={14} />}
          </Button>
        </div>
      </div>
    </div>
  );
}

function TaskCard({
  task,
  spaceId,
  onOpen,
  onChanged,
}: {
  task: AgentTaskInfo;
  spaceId: string;
  onOpen: () => void;
  onChanged: () => Promise<unknown>;
}) {
  const quickAction = useMutation({
    mutationFn: async (action: "approve_proposal" | "unblock") => {
      if (action === "approve_proposal") {
        return api(`/spaces/${encodeURIComponent(spaceId)}/agents/tasks/${encodeURIComponent(task.id)}`, {
          method: "PATCH",
          body: { status: "todo" },
        });
      }
      return api(`/spaces/${encodeURIComponent(spaceId)}/agents/tasks/${encodeURIComponent(task.id)}/unblock`, {
        method: "POST",
        body: {},
      });
    },
    onSuccess: () => void onChanged(),
  });

  return (
    <div
      onClick={onOpen}
      role="button"
      tabIndex={0}
      onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && onOpen()}
      data-agent-task-card={task.id}
      className="cursor-pointer rounded-lg border border-neutral-200 bg-white p-3 text-left shadow-2xs transition hover:border-blue-400 hover:shadow-xs dark:border-neutral-800 dark:bg-neutral-900"
    >
      <div className="mb-1.5 flex flex-wrap items-center justify-between gap-1.5">
        <span className={`rounded px-1.5 py-0.5 text-[11px] font-medium ${statusBadgeClass(task.status)}`}>
          {statusLabel(task.status)}
        </span>
        <span className={`rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase ${priorityBadgeClass(task.priority)}`}>
          {priorityLabel(task.priority)}
        </span>
      </div>

      <div className="mb-1.5 line-clamp-2 text-sm font-semibold">{task.title}</div>

      {task.progressNote && (
        <div className="mb-2 rounded bg-neutral-50 px-2 py-1 text-xs text-neutral-600 dark:bg-neutral-800/80 dark:text-neutral-300">
          {task.progressPercent !== null && <span className="mr-1 font-semibold text-blue-600 dark:text-blue-400">{task.progressPercent}%</span>}
          {task.progressNote}
        </div>
      )}

      {task.blockedReason && (
        <div className="mb-2 rounded bg-red-50 px-2 py-1 text-xs text-red-700 dark:bg-red-950/50 dark:text-red-300">
          <AlertTriangle size={11} className="mr-1 inline" />
          {task.blockedReason}
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-neutral-500">
        <span className="truncate font-medium text-neutral-700 dark:text-neutral-300">
          {task.assigneeName ? `@${task.assigneeName}` : t("agents.task.unassigned")}
        </span>
        <div className="flex items-center gap-2">
          {task.branch && (
            <span className="inline-flex items-center gap-0.5" title={task.branch}>
              <GitBranch size={12} />
            </span>
          )}
          {task.prUrl && (
            <span className="inline-flex items-center gap-0.5 text-emerald-600 dark:text-emerald-400" title={task.prUrl}>
              <GitPullRequest size={12} />
            </span>
          )}
          {task.messageCount > 0 && (
            <span className="inline-flex items-center gap-0.5">
              <MessageSquare size={12} /> {task.messageCount}
            </span>
          )}
          <span title={t("agents.task.attempts", { used: task.attemptCount, max: task.maxAttempts })}>
            {task.attemptCount}/{task.maxAttempts}
          </span>
        </div>
      </div>

      {(task.status === "proposed" || task.status === "blocked") && (
        <div className="mt-2 border-t border-neutral-100 pt-2 dark:border-neutral-800" onClick={(e) => e.stopPropagation()}>
          {task.status === "proposed" && (
            <Button
              variant="ghost"
              className="w-full py-1 text-xs"
              onClick={() => quickAction.mutate("approve_proposal")}
              disabled={quickAction.isPending}
            >
              <CheckCircle2 size={13} /> {t("agents.task.approveProposal")}
            </Button>
          )}
          {task.status === "blocked" && (
            <Button
              variant="ghost"
              className="w-full py-1 text-xs"
              onClick={() => quickAction.mutate("unblock")}
              disabled={quickAction.isPending}
            >
              <Play size={13} /> {t("agents.task.unblock")}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

function CreateTaskModal({
  spaceId,
  agents,
  tasks,
  pages,
  onClose,
  onCreated,
}: {
  spaceId: string;
  agents: AgentInfo[];
  tasks: AgentTaskInfo[];
  pages: { id: string; title: string }[];
  onClose: () => void;
  onCreated: () => void;
}) {
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [acceptanceCriteria, setAcceptanceCriteria] = useState("- [ ] ");
  const [assigneeAgentId, setAssigneeAgentId] = useState("");
  const [reviewerAgentId, setReviewerAgentId] = useState("");
  const [priority, setPriority] = useState<AgentTaskPriority>("medium");
  const [capabilities, setCapabilities] = useState("");
  const [dependsOn, setDependsOn] = useState<string[]>([]);
  const [relatedPageId, setRelatedPageId] = useState("");

  const create = useMutation({
    mutationFn: () =>
      api(`/spaces/${encodeURIComponent(spaceId)}/agents/tasks`, {
        method: "POST",
        body: {
          title,
          description,
          acceptanceCriteria,
          assigneeAgentId: assigneeAgentId || null,
          reviewerAgentId: reviewerAgentId || null,
          priority,
          dependsOn,
          relatedPageIds: relatedPageId ? [relatedPageId] : [],
          requiredCapabilities: capabilities
            .split(",")
            .map((c) => c.trim())
            .filter(Boolean),
        },
      }),
    onSuccess: onCreated,
  });

  function submit(e: FormEvent) {
    e.preventDefault();
    create.mutate();
  }

  return (
    <Modal title={t("agents.newTask")} onClose={onClose} wide contained>
      <form onSubmit={submit} className="space-y-4">
        <Field label={t("agents.task.title")} value={title} onChange={(e) => setTitle(e.target.value)} required />

        <label className="block">
          <span className="mb-1 block text-sm font-medium text-neutral-700 dark:text-neutral-300">{t("agents.task.description")}</span>
          <textarea
            rows={3}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            className="w-full rounded-md border border-neutral-300 bg-white px-3 py-2 text-sm outline-none focus:border-neutral-500 dark:border-neutral-700 dark:bg-neutral-800"
          />
        </label>

        <label className="block">
          <span className="mb-1 block text-sm font-medium text-neutral-700 dark:text-neutral-300">{t("agents.task.acceptance")}</span>
          <textarea
            rows={4}
            required
            value={acceptanceCriteria}
            onChange={(e) => setAcceptanceCriteria(e.target.value)}
            className="w-full rounded-md border border-neutral-300 bg-white px-3 py-2 font-mono text-xs outline-none focus:border-neutral-500 dark:border-neutral-700 dark:bg-neutral-800"
          />
        </label>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <label className="block">
            <span className="mb-1 block text-sm font-medium text-neutral-700 dark:text-neutral-300">{t("agents.task.assignee")}</span>
            <Select value={assigneeAgentId} onChange={(e) => setAssigneeAgentId(e.target.value)} className="w-full py-2">
              <option value="">{t("agents.task.unassigned")}</option>
              {agents.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name} ({kindLabel(a.kind)} · {roleLabel(a.role)})
                </option>
              ))}
            </Select>
          </label>

          <label className="block">
            <span className="mb-1 block text-sm font-medium text-neutral-700 dark:text-neutral-300">{t("agents.task.reviewer")}</span>
            <Select value={reviewerAgentId} onChange={(e) => setReviewerAgentId(e.target.value)} className="w-full py-2">
              <option value="">Auto</option>
              {agents
                .filter((a) => a.id !== assigneeAgentId && (a.role === "reviewer" || a.role === "lead"))
                .map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name} ({kindLabel(a.kind)})
                  </option>
                ))}
            </Select>
          </label>

          <label className="block">
            <span className="mb-1 block text-sm font-medium text-neutral-700 dark:text-neutral-300">{t("agents.task.priority")}</span>
            <Select value={priority} onChange={(e) => setPriority(e.target.value as AgentTaskPriority)} className="w-full py-2">
              {AGENT_TASK_PRIORITIES.map((p) => (
                <option key={p} value={p}>
                  {priorityLabel(p)}
                </option>
              ))}
            </Select>
          </label>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field
            label={t("agents.task.capabilities")}
            placeholder="frontend, tests, api"
            value={capabilities}
            onChange={(e) => setCapabilities(e.target.value)}
          />
          <label className="block">
            <span className="mb-1 block text-sm font-medium text-neutral-700 dark:text-neutral-300">{t("agents.task.relatedPages")}</span>
            <Select value={relatedPageId} onChange={(e) => setRelatedPageId(e.target.value)} className="w-full py-2">
              <option value="">—</option>
              {pages.map((p) => (
                <option key={p.id} value={p.id}>
                  {pageTitle(p.title)}
                </option>
              ))}
            </Select>
          </label>
        </div>

        {tasks.length > 0 && (
          <div>
            <span className="mb-1 block text-sm font-medium text-neutral-700 dark:text-neutral-300">{t("agents.task.dependsOn")}</span>
            <div className="max-h-28 space-y-1 overflow-y-auto rounded-md border border-neutral-200 p-2 text-xs dark:border-neutral-800">
              {tasks.map((tk) => (
                <label key={tk.id} className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={dependsOn.includes(tk.id)}
                    onChange={(e) =>
                      setDependsOn((prev) => (e.target.checked ? [...prev, tk.id] : prev.filter((x) => x !== tk.id)))
                    }
                  />
                  <span className="truncate">
                    {tk.title} ({statusLabel(tk.status)})
                  </span>
                </label>
              ))}
            </div>
          </div>
        )}

        <ErrorText error={create.error} />

        <div className="flex justify-end gap-2 pt-2">
          <CancelButton onClose={onClose} />
          <Button type="submit" disabled={create.isPending || !title.trim() || !acceptanceCriteria.trim()}>
            {t("common.create")}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

function CreateAgentTokenModal({
  spaceId,
  onClose,
  onCreated,
}: {
  spaceId: string;
  onClose: () => void;
  onCreated: (res: { token: string; agent: AgentInfo }) => void;
}) {
  const [name, setName] = useState("claude-lead");
  const [kind, setKind] = useState<AgentKind>("claude-code");
  const [role, setRole] = useState<AgentRole>("lead");
  const [capabilities, setCapabilities] = useState("planning, review");
  const [dailyTokens, setDailyTokens] = useState("1000000");

  const create = useMutation({
    mutationFn: () =>
      api<{ token: string; agent: AgentInfo }>(`/spaces/${encodeURIComponent(spaceId)}/agents/tokens`, {
        method: "POST",
        body: {
          name,
          kind,
          role,
          capabilities: capabilities
            .split(",")
            .map((c) => c.trim())
            .filter(Boolean),
          dailyTokenLimit: Number(dailyTokens) > 0 ? Number(dailyTokens) : null,
        },
      }),
    onSuccess: onCreated,
  });

  return (
    <Modal title={t("agents.newAgent")} onClose={onClose}>
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          create.mutate();
        }}
      >
        <Field label={t("auth.name")} value={name} onChange={(e) => setName(e.target.value)} placeholder="codex-1, claude-lead, agy-1" required />

        <div className="grid grid-cols-2 gap-3">
          <label className="block">
            <span className="mb-1 block text-sm font-medium text-neutral-700 dark:text-neutral-300">CLI / Vendor</span>
            <Select
              value={kind}
              onChange={(e) => {
                const next = e.target.value as AgentKind;
                setKind(next);
              }}
              className="w-full py-2"
            >
              {AGENT_KINDS.map((k) => (
                <option key={k} value={k}>
                  {kindLabel(k)}
                </option>
              ))}
            </Select>
          </label>

          <label className="block">
            <span className="mb-1 block text-sm font-medium text-neutral-700 dark:text-neutral-300">{t("admin.role")}</span>
            <Select value={role} onChange={(e) => setRole(e.target.value as AgentRole)} className="w-full py-2">
              {AGENT_ROLES.map((r) => (
                <option key={r} value={r}>
                  {roleLabel(r)}
                </option>
              ))}
            </Select>
          </label>
        </div>

        <Field
          label={t("agents.task.capabilities")}
          value={capabilities}
          onChange={(e) => setCapabilities(e.target.value)}
          placeholder="frontend, backend, tests"
        />

        <Field
          label={t("agents.settings.dailyTokens")}
          type="number"
          min={1000}
          value={dailyTokens}
          onChange={(e) => setDailyTokens(e.target.value)}
        />

        <ErrorText error={create.error} />

        <div className="flex justify-end gap-2 pt-2">
          <CancelButton onClose={onClose} />
          <Button type="submit" disabled={create.isPending || !name.trim()}>
            {t("common.create")}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

function TaskDetailModal({
  spaceId,
  task,
  allTasks,
  agents,
  pages,
  maxRounds,
  onClose,
  onChanged,
}: {
  spaceId: string;
  task: AgentTaskInfo;
  allTasks: AgentTaskInfo[];
  agents: AgentInfo[];
  pages: { id: string; title: string }[];
  maxRounds: number;
  onClose: () => void;
  onChanged: () => Promise<unknown>;
}) {
  const qc = useQueryClient();
  const [reviewComment, setReviewComment] = useState("");

  const threadQuery = useQuery({
    queryKey: ["agents", spaceId, "task-thread", task.id],
    queryFn: () =>
      api<{ totalCount: number; maxRound: number; summary: string; messages: AgentMessageInfo[] }>(
        `/spaces/${encodeURIComponent(spaceId)}/agents/messages/thread?taskId=${encodeURIComponent(task.id)}&limit=50`,
      ),
  });

  const taskEventsQuery = useQuery({
    queryKey: ["agents", spaceId, "task-events", task.id],
    queryFn: () =>
      api<{ events: AgentEventInfo[] }>(
        `/spaces/${encodeURIComponent(spaceId)}/agents/events?taskId=${encodeURIComponent(task.id)}&limit=50`,
      ),
  });

  const refreshDetail = async () => {
    await Promise.all([
      onChanged(),
      qc.invalidateQueries({ queryKey: ["agents", spaceId, "task-thread", task.id] }),
      qc.invalidateQueries({ queryKey: ["agents", spaceId, "task-events", task.id] }),
    ]);
  };

  const patchTask = useMutation({
    mutationFn: (body: Record<string, unknown>) =>
      api(`/spaces/${encodeURIComponent(spaceId)}/agents/tasks/${encodeURIComponent(task.id)}`, {
        method: "PATCH",
        body,
      }),
    onSuccess: refreshDetail,
  });

  const reviewMutation = useMutation({
    mutationFn: (verdict: "approve" | "request_changes") =>
      api(`/spaces/${encodeURIComponent(spaceId)}/agents/tasks/${encodeURIComponent(task.id)}/review`, {
        method: "POST",
        body: {
          verdict,
          comment: reviewComment.trim() || (verdict === "approve" ? "Approved by human." : "Changes requested by human."),
        },
      }),
    onSuccess: async () => {
      setReviewComment("");
      await refreshDetail();
    },
  });

  const pageMap = useMemo(() => new Map(pages.map((p) => [p.id, p.title])), [pages]);
  const taskMap = useMemo(() => new Map(allTasks.map((tk) => [tk.id, tk])), [allTasks]);

  return (
    <Modal title={task.title} onClose={onClose} wide contained>
      <div className="space-y-5 text-sm" data-task-detail={task.id}>
        {/* Human Manual Override Controls (§7.11, §9.7) */}
        <div className="grid grid-cols-1 gap-2.5 rounded-lg border border-neutral-200 bg-neutral-50 p-3 sm:grid-cols-3 dark:border-neutral-800 dark:bg-neutral-800/50">
          <label className="block">
            <span className="mb-1 block text-xs font-medium text-neutral-500">{t("type.status")}</span>
            <Select
              value={task.status}
              onChange={(e) => patchTask.mutate({ status: e.target.value as AgentTaskStatus })}
              className="w-full"
              data-task-status-select
            >
              {AGENT_TASK_STATUSES.map((s) => (
                <option key={s} value={s}>
                  {statusLabel(s)}
                </option>
              ))}
            </Select>
          </label>

          <label className="block">
            <span className="mb-1 block text-xs font-medium text-neutral-500">{t("agents.task.assignee")}</span>
            <Select
              value={task.assigneeAgentId ?? ""}
              onChange={(e) => patchTask.mutate({ assigneeAgentId: e.target.value || null })}
              className="w-full"
              data-task-assignee-select
            >
              <option value="">{t("agents.task.unassigned")}</option>
              {agents.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name} ({kindLabel(a.kind)})
                </option>
              ))}
            </Select>
          </label>

          <label className="block">
            <span className="mb-1 block text-xs font-medium text-neutral-500">{t("agents.task.priority")}</span>
            <Select
              value={task.priority}
              onChange={(e) => patchTask.mutate({ priority: e.target.value as AgentTaskPriority })}
              className="w-full"
            >
              {AGENT_TASK_PRIORITIES.map((p) => (
                <option key={p} value={p}>
                  {priorityLabel(p)}
                </option>
              ))}
            </Select>
          </label>
        </div>

        <ErrorText error={patchTask.error ?? reviewMutation.error} />

        {/* Blocked / Handoff Banners */}
        {task.blockedReason && (
          <div className="rounded-lg border border-red-300 bg-red-50 p-3 text-xs text-red-800 dark:border-red-900 dark:bg-red-950/50 dark:text-red-200">
            <strong>{t("agents.status.blocked")}:</strong> {task.blockedReason}
          </div>
        )}

        {task.handoffNote && (
          <div className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200">
            <div className="mb-1 font-semibold">
              {t("agents.task.handoffNote")}
              {task.pendingHandoffToName && ` → @${task.pendingHandoffToName}`}
            </div>
            <pre className="whitespace-pre-wrap font-sans">{task.handoffNote}</pre>
          </div>
        )}

        {/* Human Review Box when In Review */}
        {task.status === "in_review" && (
          <div className="space-y-2 rounded-lg border border-amber-300 bg-amber-50/60 p-3 dark:border-amber-800 dark:bg-amber-950/30">
            <div className="text-xs font-semibold text-amber-900 dark:text-amber-200">
              {t("agents.status.in_review")} {task.reviewerName ? `(Reviewer: @${task.reviewerName})` : ""}
            </div>
            <textarea
              rows={2}
              value={reviewComment}
              onChange={(e) => setReviewComment(e.target.value)}
              placeholder="Review comment or requested fixes…"
              className="w-full rounded border border-amber-300 bg-white px-2.5 py-1.5 text-xs dark:border-amber-800 dark:bg-neutral-900"
            />
            <div className="flex gap-2">
              <Button onClick={() => reviewMutation.mutate("approve")} disabled={reviewMutation.isPending} className="py-1.5 text-xs">
                <CheckCircle2 size={14} /> {t("agents.task.approveReview")}
              </Button>
              <Button
                variant="danger"
                onClick={() => reviewMutation.mutate("request_changes")}
                disabled={reviewMutation.isPending}
                className="py-1.5 text-xs"
              >
                {t("agents.task.requestChanges")}
              </Button>
            </div>
          </div>
        )}

        {/* Description & Acceptance Criteria */}
        {task.description && (
          <div>
            <h3 className="mb-1 text-xs font-semibold uppercase text-neutral-500">{t("agents.task.description")}</h3>
            <pre className="whitespace-pre-wrap rounded-lg border border-neutral-200 bg-neutral-50/50 p-3 font-sans text-xs dark:border-neutral-800 dark:bg-neutral-900">
              {task.description}
            </pre>
          </div>
        )}

        <div>
          <h3 className="mb-1 text-xs font-semibold uppercase text-neutral-500">{t("agents.task.acceptance")}</h3>
          <pre className="whitespace-pre-wrap rounded-lg border border-neutral-200 bg-neutral-50/50 p-3 font-mono text-xs dark:border-neutral-800 dark:bg-neutral-900">
            {task.acceptanceCriteria}
          </pre>
        </div>

        {/* Metadata Grid: Branch, PR, Progress, Dependencies, Linked Pages, Usage */}
        <div className="grid grid-cols-2 gap-2 text-xs text-neutral-600 dark:text-neutral-400">
          {task.branch && (
            <div className="flex items-center gap-1.5">
              <GitBranch size={13} /> <span>{t("agents.task.branch")}:</span> <code className="font-mono">{task.branch}</code>
            </div>
          )}
          {task.prUrl && (
            <div className="flex items-center gap-1.5">
              <GitPullRequest size={13} />
              <a href={task.prUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-blue-600 underline dark:text-blue-400">
                {t("agents.task.prUrl")} <ExternalLink size={11} />
              </a>
            </div>
          )}
          <div>{t("agents.task.attempts", { used: task.attemptCount, max: task.maxAttempts })}</div>
          <div>
            Tokens: {task.tokensUsed.toLocaleString()} {task.costCentsUsed > 0 ? `($${(task.costCentsUsed / 100).toFixed(2)})` : ""}
          </div>
        </div>

        {task.dependsOn.length > 0 && (
          <div>
            <h3 className="mb-1 text-xs font-semibold uppercase text-neutral-500">{t("agents.task.dependsOn")}</h3>
            <div className="flex flex-wrap gap-1.5">
              {task.dependsOn.map((depId) => {
                const dep = taskMap.get(depId);
                return (
                  <span key={depId} className={`rounded px-2 py-0.5 text-xs ${dep ? statusBadgeClass(dep.status) : "bg-neutral-100"}`}>
                    {dep ? `${dep.title} (${statusLabel(dep.status)})` : depId}
                  </span>
                );
              })}
            </div>
          </div>
        )}

        {task.relatedPageIds.length > 0 && (
          <div>
            <h3 className="mb-1 text-xs font-semibold uppercase text-neutral-500">{t("agents.task.relatedPages")}</h3>
            <div className="flex flex-wrap gap-2">
              {task.relatedPageIds.map((pid) => (
                <Link
                  key={pid}
                  to={`/page/${pid}`}
                  onClick={onClose}
                  className="inline-flex items-center gap-1 rounded border border-neutral-200 px-2 py-1 text-xs hover:bg-neutral-100 dark:border-neutral-700 dark:hover:bg-neutral-800"
                >
                  <FileText size={12} /> {pageTitle(pageMap.get(pid) ?? "")}
                </Link>
              ))}
            </div>
          </div>
        )}

        {/* Result Summary & Test Results */}
        {task.resultSummary && (
          <div>
            <h3 className="mb-1 text-xs font-semibold uppercase text-neutral-500">{t("agents.task.resultSummary")}</h3>
            <pre className="whitespace-pre-wrap rounded-lg border border-emerald-200 bg-emerald-50/40 p-3 font-sans text-xs dark:border-emerald-900/60 dark:bg-emerald-950/20">
              {task.resultSummary}
            </pre>
            {task.testResult && (
              <p className="mt-1 text-xs text-neutral-600 dark:text-neutral-400">
                <strong>{t("agents.task.testResult")}:</strong> {task.testResult}
              </p>
            )}
          </div>
        )}

        {/* Discussion Thread */}
        <div>
          <div className="mb-2 flex items-center justify-between">
            <h3 className="text-xs font-semibold uppercase text-neutral-500">{t("agents.tab.discussion")}</h3>
            <span className="text-xs text-neutral-400">
              {t("agents.message.round", { round: threadQuery.data?.maxRound ?? 0, max: maxRounds })}
            </span>
          </div>
          <MessageList messages={threadQuery.data?.messages ?? []} maxRounds={maxRounds} />
          <MessageComposer
            spaceId={spaceId}
            taskId={task.id}
            agents={agents}
            onSent={() => void refreshDetail()}
          />
        </div>

        {/* Task Audit Timeline */}
        <div>
          <h3 className="mb-2 text-xs font-semibold uppercase text-neutral-500">{t("agents.tab.audit")}</h3>
          <ul className="space-y-1.5 border-l-2 border-neutral-200 pl-3 text-xs dark:border-neutral-800">
            {(taskEventsQuery.data?.events ?? []).map((ev) => (
              <li key={ev.id} className="flex flex-wrap items-baseline justify-between gap-2">
                <div>
                  <code className="rounded bg-neutral-100 px-1.5 py-0.5 font-mono text-[11px] dark:bg-neutral-800">
                    {ev.eventType}
                  </code>{" "}
                  <span className="font-medium">{ev.agentName ?? ev.actorUserName ?? "System"}</span>
                </div>
                <span className="text-[11px] text-neutral-400">{formatTime(ev.createdAt)}</span>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </Modal>
  );
}

function MessageList({ messages, maxRounds }: { messages: AgentMessageInfo[]; maxRounds: number }) {
  if (messages.length === 0) {
    return <p className="py-4 text-center text-xs text-neutral-400">{t("agents.message.empty")}</p>;
  }
  return (
    <div className="mb-3 max-h-72 space-y-2 overflow-y-auto rounded-lg border border-neutral-200 bg-neutral-50/50 p-3 dark:border-neutral-800 dark:bg-neutral-900/40">
      {messages.map((m) => (
        <div
          key={m.id}
          data-agent-message={m.id}
          className={`rounded-lg border p-2.5 text-xs ${
            m.fromType === "system"
              ? "border-amber-200 bg-amber-50/60 dark:border-amber-900/60 dark:bg-amber-950/30"
              : m.fromType === "human"
                ? "border-blue-200 bg-blue-50/50 dark:border-blue-900/60 dark:bg-blue-950/30"
                : "border-neutral-200 bg-white dark:border-neutral-800 dark:bg-neutral-900"
          }`}
        >
          <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <span className="font-semibold">{m.senderName}</span>
              {m.recipientName && <span className="text-neutral-400">→ @{m.recipientName}</span>}
              <span className="rounded bg-neutral-100 px-1.5 py-0.5 font-mono text-[10px] text-neutral-600 dark:bg-neutral-800 dark:text-neutral-400">
                {m.kind}
              </span>
              {m.fromType !== "system" && (
                <span className="text-[10px] text-neutral-400">
                  #{m.round}/{maxRounds}
                </span>
              )}
            </div>
            <span className="text-[11px] text-neutral-400">{formatTime(m.createdAt)}</span>
          </div>
          <pre className="whitespace-pre-wrap font-sans text-xs leading-relaxed">{m.body}</pre>
          {m.attachmentUrl && (
            <a
              href={m.attachmentUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="mt-1 inline-flex items-center gap-1 text-[11px] text-blue-600 underline dark:text-blue-400"
            >
              Attachment <ExternalLink size={10} />
            </a>
          )}
        </div>
      ))}
    </div>
  );
}

function MessageComposer({
  spaceId,
  taskId,
  agents,
  onSent,
}: {
  spaceId: string;
  taskId: string | null;
  agents: AgentInfo[];
  onSent: () => void;
}) {
  const [body, setBody] = useState("");
  const [toAgentId, setToAgentId] = useState("");
  const [kind, setKind] = useState<AgentMessageKind>("message");

  const send = useMutation({
    mutationFn: () =>
      api(`/spaces/${encodeURIComponent(spaceId)}/agents/messages`, {
        method: "POST",
        body: {
          taskId,
          toAgentId: toAgentId || null,
          kind,
          body,
        },
      }),
    onSuccess: () => {
      setBody("");
      onSent();
    },
  });

  return (
    <form
      className="space-y-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (body.trim()) send.mutate();
      }}
    >
      <div className="flex flex-wrap gap-2">
        <Select value={toAgentId} onChange={(e) => setToAgentId(e.target.value)} className="text-xs">
          <option value="">Broadcast / Thread</option>
          {agents.map((a) => (
            <option key={a.id} value={a.id}>
              @{a.name} ({roleLabel(a.role)})
            </option>
          ))}
        </Select>
        <Select value={kind} onChange={(e) => setKind(e.target.value as AgentMessageKind)} className="text-xs" aria-label={t("agents.message.kind")}>
          {AGENT_MESSAGE_KINDS.filter((k) => k !== "system").map((k) => (
            <option key={k} value={k}>
              {k}
            </option>
          ))}
        </Select>
      </div>
      <div className="flex gap-2">
        <input
          value={body}
          onChange={(e) => setBody(e.target.value)}
          placeholder={t("agents.message.placeholder")}
          data-agent-message-input
          className="flex-1 rounded-md border border-neutral-300 bg-white px-3 py-2 text-xs outline-none focus:border-neutral-500 dark:border-neutral-700 dark:bg-neutral-800"
        />
        <Button type="submit" disabled={send.isPending || !body.trim()} data-agent-message-send>
          <Send size={14} /> {t("agents.message.send")}
        </Button>
      </div>
      <ErrorText error={send.error} />
    </form>
  );
}

function GlobalDiscussionPanel({
  spaceId,
  agents,
  maxRounds,
  messages,
  summary,
  onSent,
}: {
  spaceId: string;
  agents: AgentInfo[];
  maxRounds: number;
  messages: AgentMessageInfo[];
  summary: string;
  onSent: () => void;
}) {
  return (
    <div className="mx-auto max-w-4xl space-y-4">
      {summary && <p className="text-xs text-neutral-500">{summary}</p>}
      <MessageList messages={messages} maxRounds={maxRounds} />
      <MessageComposer spaceId={spaceId} taskId={null} agents={agents} onSent={onSent} />
    </div>
  );
}

function TeamAndTokensPanel({
  spaceId,
  agents,
  settings,
  onNewToken,
  onChanged,
}: {
  spaceId: string;
  agents: AgentInfo[];
  settings: SpaceAgentSettings | undefined;
  onNewToken: () => void;
  onChanged: () => Promise<unknown>;
}) {
  const updateAgent = useMutation({
    mutationFn: ({ agentId, body }: { agentId: string; body: Record<string, unknown> }) =>
      api(`/spaces/${encodeURIComponent(spaceId)}/agents/${encodeURIComponent(agentId)}`, {
        method: "PATCH",
        body,
      }),
    onSuccess: () => void onChanged(),
  });

  const revokeToken = async (ag: AgentInfo) => {
    if (!(await ask(t("agents.team.confirmRevoke", { name: ag.name })))) return;
    await api(`/spaces/${encodeURIComponent(spaceId)}/agents/${encodeURIComponent(ag.id)}/token`, { method: "DELETE" });
    await onChanged();
  };

  if (agents.length === 0) {
    return (
      <div className="rounded-xl border border-dashed border-neutral-300 p-10 text-center dark:border-neutral-700">
        <p className="mb-4 text-sm text-neutral-500">{t("agents.team.empty")}</p>
        <Button onClick={onNewToken}>
          <KeyRound size={15} /> {t("agents.newAgent")}
        </Button>
      </div>
    );
  }

  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
      {agents.map((ag) => {
        const tokenCap = ag.budget.dailyTokenLimit ?? settings?.defaultDailyTokenBudget ?? 1_000_000;
        const costCap = ag.budget.dailyCostCentsLimit ?? settings?.defaultDailyCostCentsBudget ?? 2000;
        const tokenPct = Math.min(100, Math.round((ag.budget.tokensUsedToday / Math.max(1, tokenCap)) * 100));
        return (
          <div
            key={ag.id}
            data-agent-card={ag.name}
            className={`rounded-xl border p-4 ${
              ag.revokedAt
                ? "border-neutral-200 bg-neutral-50 opacity-60 dark:border-neutral-800 dark:bg-neutral-900/40"
                : "border-neutral-200 bg-white dark:border-neutral-800 dark:bg-neutral-900"
            }`}
          >
            <div className="mb-2 flex items-start justify-between gap-2">
              <div>
                <div className="flex items-center gap-2">
                  <span className={`size-2.5 rounded-full ${agentDotClass(ag)}`} />
                  <h3 className="font-semibold">{ag.name}</h3>
                  <code className="text-xs text-neutral-400">{ag.tokenPrefix}…</code>
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs">
                  <span className="rounded bg-neutral-100 px-2 py-0.5 font-medium dark:bg-neutral-800">{kindLabel(ag.kind)}</span>
                  <span className="rounded bg-blue-50 px-2 py-0.5 font-medium text-blue-700 dark:bg-blue-950/60 dark:text-blue-300">
                    {roleLabel(ag.role)}
                  </span>
                  {ag.revokedAt ? (
                    <span className="rounded bg-neutral-200 px-2 py-0.5 text-neutral-600 dark:bg-neutral-800">{t("agents.revoked")}</span>
                  ) : ag.paused ? (
                    <span className="rounded bg-red-100 px-2 py-0.5 font-semibold text-red-700 dark:bg-red-950 dark:text-red-300">
                      {t("agents.paused")} ({ag.pausedReason})
                    </span>
                  ) : (
                    <span className="text-neutral-500">{t(`agents.${ag.status}`)}</span>
                  )}
                </div>
              </div>

              {!ag.revokedAt && (
                <div className="flex flex-wrap items-center gap-1">
                  {ag.role !== "lead" && (
                    <Button
                      variant="ghost"
                      className="px-2 py-1 text-xs"
                      onClick={() => updateAgent.mutate({ agentId: ag.id, body: { role: "lead" } })}
                    >
                      <Shield size={13} /> {t("agents.team.promoteLead")}
                    </Button>
                  )}
                  <Button
                    variant="ghost"
                    className="px-2 py-1 text-xs"
                    onClick={() =>
                      updateAgent.mutate({
                        agentId: ag.id,
                        body: { paused: !ag.paused, ...(ag.paused ? { resetUsageToday: false } : {}) },
                      })
                    }
                  >
                    {ag.paused ? <Play size={13} /> : <Pause size={13} />}
                    {ag.paused ? t("agents.team.resume") : t("agents.team.pause")}
                  </Button>
                  <Button variant="danger" className="px-2 py-1 text-xs" onClick={() => void revokeToken(ag)}>
                    <Trash2 size={13} /> {t("agents.team.revoke")}
                  </Button>
                </div>
              )}
            </div>

            {ag.capabilities.length > 0 && (
              <div className="mb-2 flex flex-wrap gap-1">
                {ag.capabilities.map((cap) => (
                  <span key={cap} className="rounded-full border border-neutral-200 px-2 py-0.5 text-[11px] text-neutral-600 dark:border-neutral-700 dark:text-neutral-400">
                    {cap}
                  </span>
                ))}
              </div>
            )}

            <div className="mt-3 space-y-1.5 text-xs text-neutral-500">
              <div className="flex justify-between">
                <span>
                  {t("agents.budget.tokensToday", {
                    used: ag.budget.tokensUsedToday,
                    limit: tokenCap,
                  })}
                </span>
                <span>
                  {t("agents.budget.costToday", {
                    used: (ag.budget.costCentsUsedToday / 100).toFixed(2),
                    limit: (costCap / 100).toFixed(2),
                  })}
                </span>
              </div>
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-neutral-100 dark:bg-neutral-800">
                <div
                  className={`h-full transition-all ${tokenPct >= 90 ? "bg-red-500" : "bg-blue-500"}`}
                  style={{ width: `${tokenPct}%` }}
                />
              </div>
              <div className="flex items-center justify-between pt-1 text-[11px]">
                <span className="inline-flex items-center gap-1">
                  <Clock size={11} /> Heartbeat: {formatTime(ag.lastHeartbeatAt)}
                </span>
                {ag.currentTaskTitle && <span className="truncate font-medium text-blue-600 dark:text-blue-400">Task: {ag.currentTaskTitle}</span>}
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}

function AuditLogPanel({ events, onSelectTask }: { events: AgentEventInfo[]; onSelectTask: (taskId: string) => void }) {
  return (
    <div className="mx-auto max-w-5xl space-y-3" data-agents-audit>
      <div className="flex items-center gap-2 rounded-lg border border-neutral-200 bg-neutral-50 px-3 py-2 text-xs text-neutral-600 dark:border-neutral-800 dark:bg-neutral-900 dark:text-neutral-400">
        <ShieldAlert size={14} className="text-blue-600 dark:text-blue-400" />
        {t("agents.audit.immutable")}
      </div>

      {events.length === 0 ? (
        <p className="py-10 text-center text-sm text-neutral-400">{t("agents.audit.empty")}</p>
      ) : (
        <ul className="divide-y divide-neutral-200 rounded-xl border border-neutral-200 bg-white dark:divide-neutral-800 dark:border-neutral-800 dark:bg-neutral-900">
          {events.map((ev) => (
            <li key={ev.id} className="flex flex-wrap items-start justify-between gap-3 px-4 py-3 text-xs">
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <code className="rounded bg-neutral-100 px-2 py-0.5 font-mono font-semibold dark:bg-neutral-800">
                    {ev.eventType}
                  </code>
                  <span className="font-medium">{ev.agentName ? `@${ev.agentName}` : (ev.actorUserName ?? "System")}</span>
                  {ev.taskId && (
                    <button
                      type="button"
                      onClick={() => onSelectTask(ev.taskId!)}
                      className="truncate text-blue-600 hover:underline dark:text-blue-400"
                    >
                      {ev.taskTitle ?? ev.taskId}
                    </button>
                  )}
                </div>
                {Object.keys(ev.payload).length > 0 && (
                  <code className="block truncate font-mono text-[11px] text-neutral-500">{JSON.stringify(ev.payload)}</code>
                )}
              </div>
              <span className="shrink-0 text-neutral-400">{formatTime(ev.createdAt)}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function SafetySettingsPanel({
  spaceId,
  settings,
  onSaved,
}: {
  spaceId: string;
  settings: SpaceAgentSettings;
  onSaved: () => Promise<unknown>;
}) {
  const [form, setForm] = useState(settings);
  const [savedNotice, setSavedNotice] = useState(false);

  useEffect(() => {
    setForm(settings);
  }, [settings]);

  const save = useMutation({
    mutationFn: () =>
      api(`/spaces/${encodeURIComponent(spaceId)}/agents/settings`, {
        method: "PUT",
        body: {
          maxConcurrentTasksPerAgent: Number(form.maxConcurrentTasksPerAgent),
          maxThreadRounds: Number(form.maxThreadRounds),
          maxTaskMessages: Number(form.maxTaskMessages),
          heartbeatTimeoutSec: Number(form.heartbeatTimeoutSec),
          questionTimeoutSec: Number(form.questionTimeoutSec),
          rateLimitPerMinute: Number(form.rateLimitPerMinute),
          defaultDailyTokenBudget: Number(form.defaultDailyTokenBudget),
          defaultDailyCostCentsBudget: Number(form.defaultDailyCostCentsBudget),
          defaultTaskTokenBudget: Number(form.defaultTaskTokenBudget),
          allowWorkerSubtasks: Boolean(form.allowWorkerSubtasks),
        },
      }),
    onSuccess: async () => {
      setSavedNotice(true);
      setTimeout(() => setSavedNotice(false), 2500);
      await onSaved();
    },
  });

  return (
    <form
      className="mx-auto max-w-2xl space-y-4 rounded-xl border border-neutral-200 bg-white p-6 dark:border-neutral-800 dark:bg-neutral-900"
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate();
      }}
      data-agents-settings
    >
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <Field
          label={t("agents.settings.maxConcurrent")}
          type="number"
          min={1}
          max={20}
          value={form.maxConcurrentTasksPerAgent}
          onChange={(e) => setForm({ ...form, maxConcurrentTasksPerAgent: Number(e.target.value) })}
        />
        <Field
          label={t("agents.settings.maxRounds")}
          type="number"
          min={2}
          max={100}
          value={form.maxThreadRounds}
          onChange={(e) => setForm({ ...form, maxThreadRounds: Number(e.target.value) })}
        />
        <Field
          label={t("agents.settings.maxTaskMessages")}
          type="number"
          min={5}
          max={1000}
          value={form.maxTaskMessages}
          onChange={(e) => setForm({ ...form, maxTaskMessages: Number(e.target.value) })}
        />
        <Field
          label={t("agents.settings.rateLimit")}
          type="number"
          min={5}
          max={1000}
          value={form.rateLimitPerMinute}
          onChange={(e) => setForm({ ...form, rateLimitPerMinute: Number(e.target.value) })}
        />
        <Field
          label={t("agents.settings.heartbeatTimeout")}
          type="number"
          min={15}
          max={3600}
          value={form.heartbeatTimeoutSec}
          onChange={(e) => setForm({ ...form, heartbeatTimeoutSec: Number(e.target.value) })}
        />
        <Field
          label={t("agents.settings.questionTimeout")}
          type="number"
          min={30}
          max={86400}
          value={form.questionTimeoutSec}
          onChange={(e) => setForm({ ...form, questionTimeoutSec: Number(e.target.value) })}
        />
        <Field
          label={t("agents.settings.dailyTokens")}
          type="number"
          min={1000}
          value={form.defaultDailyTokenBudget}
          onChange={(e) => setForm({ ...form, defaultDailyTokenBudget: Number(e.target.value) })}
        />
        <Field
          label={t("agents.settings.dailyCostCents")}
          type="number"
          min={10}
          value={form.defaultDailyCostCentsBudget}
          onChange={(e) => setForm({ ...form, defaultDailyCostCentsBudget: Number(e.target.value) })}
        />
        <Field
          label={t("agents.settings.taskTokens")}
          type="number"
          min={1000}
          value={form.defaultTaskTokenBudget}
          onChange={(e) => setForm({ ...form, defaultTaskTokenBudget: Number(e.target.value) })}
        />
      </div>

      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={form.allowWorkerSubtasks}
          onChange={(e) => setForm({ ...form, allowWorkerSubtasks: e.target.checked })}
        />
        <span>{t("agents.settings.allowSubtasks")}</span>
      </label>

      <ErrorText error={save.error} />
      {savedNotice && <p className="text-sm text-emerald-600 dark:text-emerald-400">{t("agents.settings.saved")}</p>}

      <div className="flex justify-end">
        <Button type="submit" disabled={save.isPending}>
          <Settings size={15} /> {t("common.save")}
        </Button>
      </div>
    </form>
  );
}
