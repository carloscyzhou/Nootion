import { useState, type ReactNode } from "react";
import { Archive, ArchiveRestore, Check, ChevronRight, Folder, Layers, Maximize2, Pause, Play, Unplug, UserMinus, UserPlus } from "lucide-react";
import { AGENT_MAX_BODY_CHARS, TASKS_AT_ONCE, t, type AgentAccepts, type AgentInfo, type AgentProject, type AgentTaskInfo, type WorkspaceSummary } from "@nootion/shared";
import { ErrorText, Modal } from "../components/ui";
import { Badge } from "../ui/badge";
import { ask } from "../lib/confirm";
import { useKept } from "../lib/kept";
import { usePaneSearchParams } from "../lib/shown";
import { workspaceName } from "../lib/labels";
import { useWorkspaces } from "../lib/queries";
import { isAtWork, projectColor, standing, TaskProgress } from "./Board";
import { ChatView } from "./ChatView";
import { AgentSpaceProvider, common, holdersOf, progressText, useAgentBoard, useAgentChanges, workloadOf, type AgentInSpaces } from "./data";
import { LazyScroll } from "./LazyScroll";
import { canChooseEffort, canChooseModel, EffortPicker, ModelPicker } from "./ModelPicker";
import { AgentMark, agentDoing, agentState, Ago, areaClass, Button, cardClass, clock, headingClass, inputClass, kindName, LastSign, Picker, Segments, Switch } from "./parts";
import { ProbeDetails } from "./ProbeDetails";
import { useDraft } from "./RulesDialog";
import { Pane, PaneFoot } from "./Split";
import { UsageTable, usageToday, withRest } from "./Usage";
import { Timeline } from "./Timeline";
import { AgentInsightsPane } from "./AgentInsights";

/** Paused somewhere is worth telling before anything else, then working. */
export const mostTelling = ({ agent, members }: AgentInSpaces) => members.find((m) => m.paused) ?? members.find((m) => m.status === "busy") ?? agent;

/** An agent: fixed top summary bar, independently scrollable workload and configuration panes, and clean mobile tabs. */
export function AgentView({
  id,
  agent,
  members,
  project = null,
  onLeave,
  onConnect,
}: AgentInSpaces & { project?: AgentProject | null; onLeave: () => void; onConnect: () => void }) {
  const board = useAgentBoard();
  const act = useAgentChanges();
  const [scope, setScope] = useKept<"project" | "all">(`agent:${id}:${project?.id ?? ""}:scope`, project ? "project" : "all");
  // An address with a conversation in it leads there.
  const first = usePaneSearchParams()[0].has("chat") ? "chats" : "tasks";
  const [leftTab, setLeftTab] = useState<"tasks" | "chats" | "activity">(first);
  const [mobileTab, setMobileTab] = useState<"tasks" | "chats" | "activity" | "settings">(first);
  const spaceOf = (m: AgentInfo) => board.find((s) => s.spaceId === m.spaceId);
  const projectMember = project ? members.find((m) => m.spaceId === project.spaceId) : undefined;
  const primarySpace = (projectMember ? spaceOf(projectMember) : undefined) ?? spaceOf(agent) ?? board[0];
  const memberIds = members.map((m) => m.id);
  const own = members.some((m) => spaceOf(m)?.userId === m.ownerUserId);
  // An owner of the space may stop someone else's agent there, and nothing more.
  const editable = members.filter((m) => (own ? spaceOf(m)?.canEdit : spaceOf(m)?.isOwner));
  const chats = own && agent.scope !== "conversation" && !agent.parentAgentId;
  const cli = agent.scope !== "conversation";
  const canEdit = own && editable.length > 0;
  const update = (body: Record<string, unknown>) => act.mutate(editable.map((m) => ({ spaceId: m.spaceId, path: `/${m.id}`, method: "PATCH", body })));
  const rename = (name: string) => {
    const first = editable[0];
    if (first) act.mutate([{ spaceId: first.spaceId, path: `/${first.id}`, method: "PATCH", body: { name } }]);
  };
  const tokens = members.reduce((n, m) => n + m.budget.tokensUsedToday, 0);
  const today = withRest(usageToday({ id, agent, members }), tokens);
  const shown = mostTelling({ id, agent, members });
  const everyone = board.flatMap((s) => s.allAgents);
  const parent = agent.parentAgentId ? everyone.find((a) => a.id === agent.parentAgentId) : undefined;
  const subs = everyone.filter((a) => !a.revokedAt && members.some((m) => m.id === a.parentAgentId));
  const activeProject = project && scope === "project" ? project : null;
  const isRemovedFromProject = !!(project && projectMember && project.removedAgentIds?.includes(projectMember.id));
  const isMemberOfProject = !!(project && projectMember && !isRemovedFromProject && (project.memberAgentIds?.includes(projectMember.id) || projectMember.projectId === project.id || project.assigneeAgentIds.includes(projectMember.id)));
  const scopedTasks = board
    .flatMap((s) => s.tasks)
    .filter((task) => !activeProject || task.project?.id === activeProject.id);
  const work = workloadOf(members, scopedTasks);
  const doing = agentDoing(shown);
  const hasAnyWork =
    work.running.length > 0 ||
    work.asked.length > 0 ||
    work.stopped.length > 0 ||
    work.queued.length > 0 ||
    work.review.length > 0 ||
    work.finished.length > 0 ||
    subs.length > 0;

  const activityPane = primarySpace ? (
    <AgentSpaceProvider value={primarySpace}>
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <Timeline key={`${agent.id}-${activeProject?.id ?? "all"}`} taskId={null} projectId={activeProject?.id ?? null} agentIds={memberIds} />
      </div>
    </AgentSpaceProvider>
  ) : null;

  const chatsPane = <ChatView spaces={board.filter((s) => members.some((m) => m.spaceId === s.spaceId))} project={activeProject} agentIds={memberIds} />;

  const tasksPane = (
    <div className="space-y-6">
      <dl className={`${cardClass} grid grid-cols-3 divide-x divide-line py-4`} data-agent-counts>
        {(
          [
            ["running", work.running.length],
            ["queued", work.queued.length],
            ["finished", work.finished.length],
          ] as const
        ).map(([key, n]) => (
          <div key={key} className="flex min-w-0 flex-col-reverse px-3 @sm:px-4">
            <dt className="mt-1 truncate text-xs text-dim">{t(`agents.work.${key}`)}</dt>
            <dd className="truncate text-2xl leading-none font-semibold tracking-tight tabular-nums @sm:text-3xl">{n}</dd>
          </div>
        ))}
      </dl>
      {!hasAnyWork && (
        <div className="flex flex-col items-center justify-center gap-3 rounded-2xl border border-dashed border-line bg-card/40 px-6 py-12 text-center text-sm text-dim">
          <span>{t("agents.work.empty")}</span>
          {primarySpace && (
            <Button
              small
              variant="plain"
              onClick={() => {
                setLeftTab("activity");
                setMobileTab("activity");
              }}
            >
              {t("agents.activity")}
            </Button>
          )}
        </div>
      )}
      {work.running.length > 0 && (
        <Work title={t("agents.work.running")} data="running">
          <div className="space-y-3">
            {work.running.map((task) => (
              <Running key={task.id} task={task} />
            ))}
          </div>
        </Work>
      )}
      <Tasks list={`${id}:${activeProject?.id ?? "all"}`} title={t("agents.work.asked")} data="asked" tasks={work.asked} />
      <Tasks list={`${id}:${activeProject?.id ?? "all"}`} title={t("agents.work.stopped")} data="stopped" tasks={work.stopped} />
      <Tasks list={`${id}:${activeProject?.id ?? "all"}`} title={t("agents.work.queued")} data="queued" tasks={work.queued} numbered />
      <Tasks list={`${id}:${activeProject?.id ?? "all"}`} title={t("agents.group.review")} data="review" tasks={work.review} />
      <Tasks list={`${id}:${activeProject?.id ?? "all"}`} title={t("agents.work.finished")} data="finished" tasks={work.finished} />
      {subs.length > 0 && (
        <Work title={t("agents.work.subs")} data="subs">
          <ul className={`${cardClass} divide-y divide-line overflow-hidden`}>
            {subs.map((a) => (
              <li key={a.id}>
                <LinkRow onClick={() => spaceOf(a)?.openAgent(a.identityId)}>
                  <AgentMark kind={a.kind} size={22} agent={a} />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-medium">{a.name}</span>
                    <span className="block truncate text-sm text-dim">{agentDoing(a)}</span>
                  </span>
                </LinkRow>
              </li>
            ))}
          </ul>
        </Work>
      )}
    </div>
  );

  const settingsPane = (
    <div className="space-y-5">
      {shown.quota?.probe && (
        <Group title={t("agents.quota.probe.title")}>
          <div className="p-4">
            <ProbeDetails probe={shown.quota.probe} />
          </div>
        </Group>
      )}
      <Settings {...{ agent, members, canEdit, update, onConnect, parent: !!parent }} />
      {tokens > 0 && (
        <Group title={t("agents.team.today")}>
          <div className="px-4 py-1">
            <UsageTable list={today} />
          </div>
        </Group>
      )}
    </div>
  );

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden" data-agent-view={agent.name}>
      {/* Fixed top agent header */}
      <div className="shrink-0 border-b border-line bg-card/65 px-3.5 py-3.5 @3xl:px-6" data-agent-row={agent.name}>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
          <AgentMark kind={agent.kind} size={52} agent={shown} />
          <div className="min-w-44 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <AgentName key={agent.id} agent={agent} onRename={canEdit ? rename : undefined} />
              {project && (
                <Badge variant={isRemovedFromProject ? "warn" : "neutral"} data-project-membership>
                  {project.name}
                  {isRemovedFromProject ? ` · ${t("agents.project.removedBadge")}` : ""}
                </Badge>
              )}
            </div>
            <p className="mt-0.5 text-sm text-dim [overflow-wrap:anywhere]">
              {[!own && agent.ownerName, kindName(agent.kind), parent && t("agents.sort.sub", { name: parent.name }), agentState(shown)]
                .filter(Boolean)
                .join(" · ")}
              {shown.status === "offline" && shown.lastHeartbeatAt && (
                <>
                  {" · "}
                  <Ago at={shown.lastHeartbeatAt} />
                </>
              )}
            </p>
            {doing !== agentState(shown) && doing !== work.running[0]?.title && <p className="mt-0.5 text-xs text-dim [overflow-wrap:anywhere]">{doing}</p>}
          </div>
          {project && !cli && (
            <Segments
              label={project.name}
              options={[
                { value: "project", label: t("agents.project.scopeHere"), data: "scope-project" },
                { value: "all", label: t("agents.project.scopeAll"), data: "scope-all" },
              ]}
              value={scope}
              onChange={(next) => setScope(() => next)}
            />
          )}
          {!cli && (
            <div className="hidden @4xl:block">
              <Segments
                label={agent.name}
                options={[
                  { value: "tasks", label: t("agents.view.tasks") },
                  ...(chats ? [{ value: "chats" as const, label: t("agents.chat") }] : []),
                  { value: "activity", label: t("agents.activity") },
                ]}
                value={leftTab}
                onChange={setLeftTab}
              />
            </div>
          )}
          {editable.length > 0 && (
            <div className="flex shrink-0 flex-wrap gap-2">
              {project && projectMember && canEdit && isMemberOfProject && (
                <Button
                  small
                  variant="plain"
                  disabled={act.isPending}
                  data-remove-from-project
                  onClick={async () => {
                    if (!(await ask(t("agents.project.confirmRemoveMember", { name: agent.name, project: project.name })))) return;
                    act.mutate([{ spaceId: project.spaceId, path: `/projects/${project.id}/members/${projectMember.id}`, method: "DELETE" }]);
                  }}
                >
                  <UserMinus size={14} />
                  {t("agents.project.removeMember")}
                </Button>
              )}
              {project && projectMember && canEdit && isRemovedFromProject && (
                <Button
                  small
                  variant="plain"
                  disabled={act.isPending}
                  data-readd-to-project
                  onClick={() => act.mutate([{ spaceId: project.spaceId, path: `/projects/${project.id}/members/${projectMember.id}`, method: "PUT" }])}
                >
                  <UserPlus size={14} />
                  {t("agents.project.readdMember")}
                </Button>
              )}
              {chats && canEdit && (
                <Button small variant="plain" disabled={act.isPending || (!agent.archived && members.some((m) => m.status === "busy" || m.runningTaskIds.length > 0))}
                  onClick={() => {
                    const first = editable[0]!;
                    act.mutate([{ spaceId: first.spaceId, path: `/${first.id}`, method: "PATCH", body: { archived: !agent.archived } }]);
                  }} data-agent-archive>
                  {agent.archived ? <ArchiveRestore size={14} /> : <Archive size={14} />}
                  {t(agent.archived ? "agents.project.unarchive" : "agents.project.archive")}
                </Button>
              )}
              {!agent.archived && <Button small variant="plain" onClick={() => update({ paused: !shown.paused })} data-agent-pause>
                {shown.paused ? <Play size={14} /> : <Pause size={14} />}
                {t(shown.paused ? "agents.team.resume" : "agents.team.pause")}
              </Button>}
              <Button
                small
                variant="danger"
                onClick={async () => {
                  const sure = own
                    ? t("agents.team.confirmDisconnect", { name: agent.name })
                    : t("agents.team.confirmRemove", { name: agent.name, owner: agent.ownerName });
                  if (!(await ask(sure))) return;
                  // Its owner's word ends it everywhere at once; others take it out of each of their spaces.
                  const from = own ? editable.slice(0, 1) : editable;
                  act.mutate(
                    from.map((m) => ({ spaceId: m.spaceId, path: `/${m.id}/token`, method: "DELETE" })),
                    { onSuccess: onLeave },
                  );
                }}
              >
                <Unplug size={14} /> {t(own ? "agents.team.disconnect" : "agents.team.remove")}
              </Button>
            </div>
          )}
        </div>
        <ErrorText error={act.error} />
        {/* Mobile tab switcher (< @4xl) */}
        {!cli && (
          <div className="mt-3 @4xl:hidden">
            <Segments
              className="w-full"
              label={agent.name}
              options={[
                { value: "tasks", label: t("agents.view.tasks") },
                ...(chats ? [{ value: "chats" as const, label: t("agents.chat") }] : []),
                { value: "activity", label: t("agents.activity") },
                { value: "settings", label: t("agents.view.settings") },
              ]}
              value={mobileTab}
              onChange={setMobileTab}
            />
          </div>
        )}
      </div>

      {/* Desktop two-column bounded panes (@4xl+) */}
      <div className="hidden min-h-0 flex-1 overflow-hidden @4xl:grid @4xl:grid-cols-[minmax(0,1fr)_24rem] @6xl:grid-cols-[minmax(0,1fr)_27rem]">
        {cli ? (
          <div className="ag-scroll min-h-0 overflow-y-auto overscroll-contain p-5 @6xl:p-6">
            <AgentInsightsPane spaceId={agent.spaceId} agentId={agent.id} />
          </div>
        ) : leftTab === "tasks" ? (
          <div className="ag-scroll min-h-0 overflow-y-auto overscroll-contain p-5 @6xl:p-6">{tasksPane}</div>
        ) : leftTab === "chats" ? (
          chatsPane
        ) : (
          <div className="flex min-h-0 flex-col overflow-hidden pt-3">{activityPane}</div>
        )}
        <div className="ag-scroll min-h-0 overflow-y-auto overscroll-contain border-l border-line bg-card/35 p-4 @6xl:p-5">{settingsPane}</div>
      </div>

      {/* Mobile single active pane (< @4xl) */}
      {cli ? (
        <div className="ag-scroll min-h-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-contain p-3.5 @4xl:hidden">
          <AgentInsightsPane spaceId={agent.spaceId} agentId={agent.id} />
          <div className="mt-5">{settingsPane}</div>
        </div>
      ) : mobileTab === "activity" ? (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden pt-2 @4xl:hidden">{activityPane}</div>
      ) : mobileTab === "chats" ? (
        <div className="flex min-h-0 flex-1 flex-col @4xl:hidden">{chatsPane}</div>
      ) : (
        <div className="ag-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain p-3.5 @4xl:hidden">
          {mobileTab === "tasks" ? tasksPane : settingsPane}
        </div>
      )}
    </div>
  );
}

const Work = ({ title, data, children }: { title: string; data: string; children: ReactNode }) => (
  <section data-work={data}>
    <h2 className={`mb-2.5 ${headingClass}`}>{title}</h2>
    {children}
  </section>
);

function LinkRow({ onClick, children, ...data }: { onClick: () => void; children: ReactNode; [data: `data-${string}`]: string }) {
  return (
    <button
      type="button"
      onClick={onClick}
      {...data}
      className="flex h-16 w-full items-center gap-3 px-4 text-left text-sm outline-none hover:bg-fill/60 focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset"
    >
      {children}
      <ChevronRight size={15} className="shrink-0 text-dim/70" />
    </button>
  );
}

/** What it works on, with how far it is. */
function Running({ task }: { task: AgentTaskInfo }) {
  const space = useAgentBoard().find((s) => s.spaceId === task.spaceId)!;
  const note = progressText(task.progressNote);
  const { waits } = standing(task, space);
  return (
    <button
      type="button"
      onClick={() => space.openTask(task.id)}
      className={`${cardClass} block w-full p-4 text-left transition-colors outline-none hover:bg-fill focus-visible:ring-2 focus-visible:ring-accent`}
      data-work-task={task.id}
    >
      <span className="block text-xs text-dim">{task.project?.name ?? space.name}</span>
      <span className="mt-1 block text-base leading-snug font-semibold tracking-tight [overflow-wrap:anywhere]">{task.title}</span>
      {note && <span className="mt-1.5 line-clamp-3 text-sm text-dim [overflow-wrap:anywhere]">{note.replace(/`|\*\*/g, "")}</span>}
      <span className="mt-3.5 flex items-center gap-3 text-xs text-dim">
        <TaskProgress task={task} />
      </span>
      <span className="mt-1.5 flex h-4 items-center text-xs text-dim">
        {isAtWork(task) && !waits ? <LastSign task={task} /> : <Ago at={task.updatedAt} />}
      </span>
    </button>
  );
}

function Tasks({ list, title, data, tasks, numbered }: { list: string; title: string; data: string; tasks: AgentTaskInfo[]; numbered?: boolean }) {
  const board = useAgentBoard();
  if (!tasks.length) return null;
  return (
    <Work title={title} data={data}>
      <div className={`${cardClass} overflow-hidden`}>
        <LazyScroll key={list} name={`work:${list}:${data}`} total={tasks.length} className="max-h-96">
          {(shown) => (
            <ul className="divide-y divide-line">
              {tasks.slice(0, shown).map((task, i) => {
                const space = board.find((s) => s.spaceId === task.spaceId)!;
                const { says, color } = standing(task, space);
                // Given to several, it is for whoever comes first.
                const others = space.allAgents.filter((a) => holdersOf(task).includes(a.id));
                return (
                  <li key={task.id}>
                    <LinkRow onClick={() => space.openTask(task.id)} data-work-task={task.id}>
                      {numbered && <span className="w-5 shrink-0 text-center text-dim tabular-nums">{i + 1}</span>}
                      <span className="min-w-0 flex-1">
                        <span className="block truncate font-medium" title={task.title}>
                          {task.title}
                        </span>
                        <span className="block truncate text-xs text-dim">
                          {task.project?.name ?? space.name}
                          {task.status !== "done" && task.status !== "todo" && <span className={color}> · {says}</span>}
                          {numbered && others.length > 1 && ` · ${others.map((a) => a.name).join(" / ")}`}
                        </span>
                      </span>
                      <Ago at={task.finishedAt ?? task.updatedAt} className="shrink-0 text-xs text-dim" />
                    </LinkRow>
                  </li>
                );
              })}
            </ul>
          )}
        </LazyScroll>
      </div>
    </Work>
  );
}

/** Settings that belong together, on a card of their own. */
const Group = ({ title, aside, children }: { title?: string; aside?: ReactNode; children: ReactNode }) => (
  <section>
    {(title || aside) && (
      <div className="mb-1.5 flex items-center justify-between gap-2 px-1">
        {title && <h2 className="text-xs font-semibold tracking-wide text-dim uppercase">{title}</h2>}
        {aside}
      </div>
    )}
    <div className={`${cardClass} divide-y divide-line`}>{children}</div>
  </section>
);

const Line = ({ label, children, ...data }: { label: string; children: ReactNode; [data: `data-${string}`]: string }) => (
  <div className="flex min-h-11 items-center gap-4 px-3.5 py-1.5 text-sm" {...data}>
    <span className="shrink-0">{label}</span>
    <span className="flex min-w-0 flex-1 justify-end">{children}</span>
  </div>
);

function Settings({
  agent,
  members,
  canEdit,
  update,
  onConnect,
  parent,
}: {
  agent: AgentInfo;
  members: AgentInfo[];
  canEdit: boolean;
  update: (body: Record<string, unknown>) => void;
  onConnect: () => void;
  parent: boolean;
}) {
  const board = useAgentBoard();
  const spaceOf = (m: AgentInfo) => board.find((s) => s.spaceId === m.spaceId);
  const conversation = agent.scope === "conversation";
  const duty = common(members.map((m) => m.duty));
  const projects = spaceOf(agent)?.projects ?? [];
  const shared = members.filter((m) => canEdit && spaceOf(m)?.canEdit && !spaceOf(m)?.personal);
  const { tuning } = agent;
  return (
    <>
      {!conversation && !parent && (canEdit || agent.model || agent.effort) && (canChooseModel(agent) || canChooseEffort(agent)) && (
        <Group>
          {tuning || agent.model || agent.effort ? (
            <>
              {canChooseModel(agent) && (
                <Line label={t("agents.model.setting")} data-agent-model="">
                  <ModelPicker setsDefault agent={agent} disabled={!canEdit} onChange={update} className="mx-0" />
                </Line>
              )}
              {canChooseEffort(agent) && (
                <Line label={t("agents.effort")} data-agent-effort="">
                  <EffortPicker agent={agent} disabled={!canEdit} onChange={update} className="mx-0" />
                </Line>
              )}
            </>
          ) : (
            <div className="px-4 py-3.5" data-agent-old-runner>
              <p className="text-sm">{t("agents.model.reconnect")}</p>
              <Button variant="ghost" small className="mt-1 -ml-3.5" onClick={onConnect}>
                {t("agents.model.command")}
              </Button>
            </div>
          )}
        </Group>
      )}
      {!conversation && !parent && tuning && (canChooseModel(agent) || canChooseEffort(agent)) && (
        <Group title={t("agents.presets")}>
          {(
            [
              ["simple", "agents.presets.simple", "agents.presets.simple.hint", { title: "translation" }],
              ["complex", "agents.presets.complex", "agents.presets.complex.hint", { title: "architecture refactor" }],
            ] as const
          ).map(([tier, labelKey, hintKey, sample]) => {
            const preset = agent.presets?.[tier] ?? { model: "", effort: "" };
            const presetAgent = { tuning, plan: agent.plan, quota: agent.quota, kind: agent.kind, model: preset.model, effort: preset.effort };
            const setPreset = (change: { model?: string; effort?: string }) =>
              update({ presets: { [tier]: { model: change.model ?? preset.model, effort: change.effort ?? preset.effort } } });
            return (
              <div key={tier} className="flex min-h-11 flex-wrap items-center gap-x-4 gap-y-1 px-3.5 py-1.5 text-sm" title={t(hintKey)} data-agent-preset={tier}>
                <span className="shrink-0 font-medium text-ink">{t(labelKey)}</span>
                <span className="flex min-w-0 max-w-full flex-1 flex-wrap items-center justify-end gap-x-3 gap-y-1">
                  {canChooseModel(presetAgent) && (
                    <ModelPicker agent={presetAgent} usual={agent.model} task={sample} disabled={!canEdit} onChange={setPreset} className="mx-0" />
                  )}
                  {canChooseEffort(presetAgent) && (
                    <EffortPicker agent={presetAgent} task={sample} disabled={!canEdit} onChange={setPreset} className="mx-0" />
                  )}
                </span>
              </div>
            );
          })}
        </Group>
      )}
      {!conversation && !parent && (
        <section>
          <div className={cardClass} title={t("agents.atOnce.hint")}>
            <Line label={t("agents.atOnce")} data-agent-at-once="">
              <Picker
                bare
                arrow
                disabled={!canEdit}
                className="mx-0"
                label={t("agents.atOnce")}
                options={Array.from({ length: TASKS_AT_ONCE.max }, (_, i) => ({ value: `${i + 1}`, label: i ? `${i + 1}` : t("agents.atOnce.one") }))}
                value={`${agent.tasksAtOnce}`}
                onChange={([n]) => update({ tasksAtOnce: Number(n) })}
              />
            </Line>
          </div>
        </section>
      )}
      {(canEdit || duty) && (
        <KeptSection
          title={t("agents.team.duty")}
          rows={4}
          minHeightClass="min-h-24"
          placeholder={t("agents.team.duty.hint")}
          maxLength={500}
          label={t("agents.team.duty")}
          value={duty ?? ""}
          disabled={!canEdit}
          changes={(text) => members.map((m) => ({ spaceId: m.spaceId, path: `/${m.id}`, method: "PATCH", body: { duty: text.trim() } }))}
          data-agent-duty=""
        />
      )}
      {conversation && !parent && projects.filter((p) => !p.archivedAt || p.id === agent.projectId).length > 0 && (
        <Group title={t("agents.project")}>
          <div className="p-2" data-agent-project>
            <ProjectChoices
              projects={projects.filter((p) => !p.archivedAt || p.id === agent.projectId)}
              value={agent.projectId}
              onChange={canEdit ? (projectId) => update({ projectId }) : undefined}
            />
          </div>
        </Group>
      )}
      {!conversation && <AgentSpaces agent={agent} members={members} />}
      {canEdit && !agent.parentAgentId && shared.length > 0 && <Accepts members={shared} />}
      {canEdit && (
        <KeptSection
          title={t("agents.rules.ownLabel", { name: agent.name })}
          rows={7}
          minHeightClass="min-h-40"
          placeholder={t("agents.rules.hint")}
          maxLength={AGENT_MAX_BODY_CHARS}
          label={t("agents.rules.ownLabel", { name: agent.name })}
          value={common(members.map((m) => m.overrides.rules ?? ""))}
          changes={(text) =>
            members.map((m) => ({ spaceId: m.spaceId, path: `/${m.id}`, method: "PATCH", body: { overrides: { rules: text.trim() || null } } }))
          }
          data-rules-text=""
        />
      )}
    </>
  );
}

/** Spacious editable text section with an "Expand" modal button for comfortable long-form editing of rules and duties. */
function KeptSection({
  title,
  value,
  label,
  rows,
  minHeightClass,
  maxLength,
  placeholder,
  disabled,
  changes,
  ...data
}: {
  title: string;
  value: string | undefined;
  label: string;
  rows: number;
  minHeightClass: string;
  maxLength: number;
  placeholder: string;
  disabled?: boolean;
  changes: Parameters<typeof useDraft>[1];
  [data: `data-${string}`]: string;
}) {
  const draft = useDraft(value, changes);
  const [expanded, setExpanded] = useState(false);

  return (
    <>
      <Group
        title={title}
        aside={
          !disabled && (
            <button
              type="button"
              onClick={() => setExpanded(true)}
              className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-xs font-medium text-link hover:bg-link/10"
              title={t("agents.editor.expand")}
            >
              <Maximize2 size={12} />
              <span>{t("agents.editor.expand")}</span>
            </button>
          )
        }
      >
        <form
          onSubmit={(e) => {
            e.preventDefault();
            draft.submit();
          }}
          className="p-2.5"
        >
          <textarea
            rows={rows}
            value={draft.text}
            disabled={disabled}
            maxLength={maxLength}
            aria-label={label}
            placeholder={value === undefined ? t("agents.rules.differs") : placeholder}
            onChange={(e) => draft.set(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && (e.metaKey || e.ctrlKey) && draft.submit()}
            className={`${areaClass} ${minHeightClass} max-h-96 resize-y bg-transparent text-sm`}
            {...data}
          />
          {(draft.dirty || draft.saved) && (
            <div className="mt-1.5 flex items-center justify-end gap-2 px-1">
              {draft.saved && !draft.dirty && <span className="text-xs text-good">{t("agents.rules.saved")}</span>}
              {draft.dirty && (
                <Button type="submit" small disabled={draft.pending}>
                  {t("common.save")}
                </Button>
              )}
            </div>
          )}
          <ErrorText error={draft.error} />
        </form>
      </Group>

      {expanded && (
        <Modal title={title} onClose={() => setExpanded(false)} flush="form">
          <Pane onClose={() => setExpanded(false)}>
            <form
              className="flex min-h-0 flex-1 flex-col"
              onSubmit={(e) => {
                e.preventDefault();
                draft.submit();
              }}
            >
              <div className="flex min-h-0 flex-1 flex-col gap-4 px-5 pt-7 pb-4 md:px-8 md:pt-8">
                <h2 className="pr-10 text-xl leading-tight font-semibold tracking-tight">{title}</h2>
                <textarea
                  autoFocus
                  value={draft.text}
                  disabled={disabled}
                  maxLength={maxLength}
                  aria-label={label}
                  placeholder={value === undefined ? t("agents.rules.differs") : placeholder}
                  onChange={(e) => draft.set(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && (e.metaKey || e.ctrlKey) && draft.submit()}
                  className={`${areaClass} min-h-40 flex-1 text-sm leading-relaxed md:min-h-72`}
                />
                <ErrorText error={draft.error} />
              </div>
              <PaneFoot>
                <span className="text-xs text-dim tabular-nums">
                  {draft.text.length.toLocaleString()} / {maxLength.toLocaleString()}
                </span>
                <span className="flex-1" />
                {draft.saved && !draft.dirty && <span className="mr-2 text-sm text-good">{t("agents.rules.saved")}</span>}
                <Button type="button" variant="plain" onClick={() => setExpanded(false)}>
                  {t("agents.editor.done")}
                </Button>
                {draft.dirty && (
                  <Button type="submit" disabled={draft.pending}>
                    {t("common.save")}
                  </Button>
                )}
              </PaneFoot>
            </form>
          </Pane>
        </Modal>
      )}
    </>
  );
}

const DAY = 86_400_000;

/** Whether the other people of its spaces may give it work without its owner being asked each time, and which. */
function Accepts({ members }: { members: AgentInfo[] }) {
  const act = useAgentChanges();
  const now = common(members.map((m) => JSON.stringify(m.accepts))) !== undefined ? members[0]!.accepts : (members.find((m) => m.accepts)?.accepts ?? null);
  const set = (accepts: AgentAccepts | null) => act.mutate(members.map((m) => ({ spaceId: m.spaceId, path: `/${m.id}`, method: "PATCH", body: { accepts } })));
  const field = (label: string, value: string, save: (text: string) => void) => (
    <input
      key={value}
      defaultValue={value}
      placeholder={label}
      aria-label={label}
      title={label}
      onKeyDown={(e) => {
        if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
        e.preventDefault();
        e.currentTarget.blur();
      }}
      onBlur={(e) => e.target.value.trim() !== value && save(e.target.value.trim())}
      className={inputClass}
    />
  );
  return (
    <Group title={t("agents.accepts.title")}>
      <div className="px-3.5 py-3">
        <div data-agent-accepts>
          <Switch label={t("agents.accepts.switch")} checked={!!now} onChange={(on) => set(on ? { capabilities: [], tokenBudget: null, until: null } : null)} />
          {now && (
            <div className="mt-3 grid gap-2">
              {field(t("agents.accepts.capabilities"), now.capabilities.join(", "), (text) =>
                set({
                  ...now,
                  capabilities: [
                    ...new Set(
                      text
                        .split(/[,，、]/)
                        .map((c) => c.trim())
                        .filter(Boolean),
                    ),
                  ],
                }),
              )}
              {field(t("agents.accepts.budget"), now.tokenBudget?.toLocaleString("en") ?? "", (text) => {
                const most = Number(text.replace(/[^\d]/g, ""));
                set({ ...now, tokenBudget: most ? Math.max(1000, most) : null });
              })}
              <Picker
                label={t("agents.accepts.until")}
                options={[
                  { value: "", label: t("agents.accepts.forever") },
                  ...(now.until ? [{ value: "set", label: `${t("agents.accepts.until")} ${clock(now.until)}` }] : []),
                  ...[1, 7, 30].map((n) => ({ value: String(n), label: t("agents.accepts.days", { count: n }) })),
                ]}
                value={now.until ? "set" : ""}
                onChange={([v]) => v !== "set" && set({ ...now, until: v ? new Date(Date.now() + Number(v) * DAY).toISOString() : null })}
              />
            </div>
          )}
          <ErrorText error={act.error} />
        </div>
      </div>
    </Group>
  );
}

/** Where a global agent works, chosen by its owner. */
function AgentSpaces({ agent, members }: { agent: AgentInfo; members: AgentInfo[] }) {
  const workspaces = useWorkspaces();
  const act = useAgentChanges();
  const mine = agent.spaceIds.length > 0;
  const list = workspaces.data ?? [];
  const set = (spaceIds: string[], newSpaces: boolean) =>
    act.mutate([{ spaceId: agent.spaceId, path: `/${agent.id}/spaces`, method: "PUT", body: { spaceIds, newSpaces } }]);
  const ids = members.map((m) => m.spaceId);
  const chosenCount = mine ? agent.spaceIds.length : ids.length;
  return (
    <Group
      title={t("agents.connect.spaces")}
      aside={<span className="text-xs text-dim tabular-nums">{t("agents.spaces.selected", { count: chosenCount })}</span>}
    >
      <div className="p-2" {...(mine ? { "data-agent-spaces": "" } : {})}>
        {mine ? (
          <SpaceChoices
            spaces={list.filter((w) => w.role === "owner" || w.role === "editor")}
            value={agent.spaceIds}
            // The last one stays: an agent without any space is a disconnected one.
            onChange={(chosen) => chosen.length && set(chosen, agent.newSpaces)}
          />
        ) : (
          <SpaceChoices spaces={list.filter((w) => ids.includes(w.id))} value={ids} />
        )}
        <ErrorText error={act.error} />
      </div>
      {mine && (
        <div className="px-3.5 py-2">
          <Switch label={t("tokens.newSpaces")} checked={agent.newSpaces} onChange={(on) => set(agent.spaceIds, on)} />
        </div>
      )}
    </Group>
  );
}

/** Clean vertical checklist of spaces (replaces clunky wrapping blue pills). */
export function SpaceChoices({ spaces, value, onChange }: { spaces: WorkspaceSummary[]; value: string[]; onChange?: (ids: string[]) => void }) {
  return (
    <div className="max-h-56 divide-y divide-line/60 overflow-y-auto rounded-xl border border-line/70 bg-canvas/50">
      {spaces.map((w) => {
        const on = value.includes(w.id);
        return (
          <button
            key={w.id}
            type="button"
            role="checkbox"
            aria-checked={on}
            disabled={!onChange}
            onClick={() => onChange?.(on ? value.filter((id) => id !== w.id) : [...value, w.id])}
            className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-sm outline-none enabled:hover:bg-fill/80 focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset disabled:cursor-default"
          >
            <Layers size={15} className={`shrink-0 ${on ? "text-link" : "text-dim/60"}`} />
            <span className={`min-w-0 flex-1 truncate ${on ? "font-medium text-ink" : "text-dim"}`} title={workspaceName(w)}>
              {workspaceName(w)}
            </span>
            {onChange && (
              <span
                className={`flex size-4.5 shrink-0 items-center justify-center rounded-lg border transition-colors ${
                  on ? "border-accent bg-accent text-white" : "border-dim/40 bg-card"
                }`}
              >
                {on && <Check size={12} strokeWidth={3} />}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}

/** Clean vertical checkable list of projects (matching SpaceChoices). */
function ProjectChoices({ projects, value, onChange }: { projects: AgentProject[]; value: string | null; onChange?: (id: string | null) => void }) {
  return (
    <div className="max-h-56 divide-y divide-line/60 overflow-y-auto rounded-xl border border-line/70 bg-canvas/50">
      <button
        type="button"
        role="checkbox"
        aria-checked={!value}
        disabled={!onChange}
        onClick={() => onChange?.(null)}
        className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-sm outline-none enabled:hover:bg-fill/80 focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset disabled:cursor-default"
      >
        <Layers size={15} className={`shrink-0 ${!value ? "text-link" : "text-dim/60"}`} />
        <span className={`min-w-0 flex-1 truncate ${!value ? "font-medium text-ink" : "text-dim"}`}>{t("agents.project.any")}</span>
        {onChange && (
          <span
            className={`flex size-4.5 shrink-0 items-center justify-center rounded-lg border transition-colors ${
              !value ? "border-accent bg-accent text-white" : "border-dim/40 bg-card"
            }`}
          >
            {!value && <Check size={12} strokeWidth={3} />}
          </span>
        )}
      </button>
      {projects.map((p) => {
        const on = value === p.id;
        return (
          <button
            key={p.id}
            type="button"
            role="checkbox"
            aria-checked={on}
            disabled={!onChange}
            onClick={() => onChange?.(on ? null : p.id)}
            className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-sm outline-none enabled:hover:bg-fill/80 focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset disabled:cursor-default"
          >
            <Folder size={15} className="shrink-0" style={{ color: on ? projectColor(p.id, p.color) : undefined }} fill="currentColor" fillOpacity={on ? 0.2 : 0.08} />
            <span className={`min-w-0 flex-1 truncate ${on ? "font-medium text-ink" : "text-dim"}`} title={p.name}>
              {p.name}
            </span>
            {onChange && (
              <span
                className={`flex size-4.5 shrink-0 items-center justify-center rounded-lg border transition-colors ${
                  on ? "border-accent bg-accent text-white" : "border-dim/40 bg-card"
                }`}
              >
                {on && <Check size={12} strokeWidth={3} />}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}

function AgentName({ agent, onRename }: { agent: AgentInfo; onRename?: (name: string) => void }) {
  const [editing, setEditing] = useState(false);
  if (!editing)
    return (
      <button
        type="button"
        disabled={!onRename}
        onClick={() => setEditing(true)}
        className="-mx-1.5 block max-w-full truncate rounded-lg px-1.5 text-left text-xl leading-tight font-semibold tracking-[-0.015em] outline-none enabled:hover:bg-fill focus-visible:ring-2 focus-visible:ring-accent @3xl:text-xl"
      >
        {agent.name}
      </button>
    );
  return (
    <input
      autoFocus
      defaultValue={agent.name}
      maxLength={80}
      aria-label={t("agents.connect.name")}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) return;
        if (e.key === "Enter") e.currentTarget.blur();
        if (e.key === "Escape") {
          // Only the edit is given up.
          e.preventDefault();
          e.currentTarget.value = agent.name;
          e.currentTarget.blur();
        }
      }}
      onBlur={(e) => {
        const name = e.target.value.trim();
        if (name && name !== agent.name) onRename?.(name);
        setEditing(false);
      }}
      className="-mx-1.5 w-full rounded-lg bg-fill px-1.5 text-xl leading-tight font-semibold tracking-[-0.015em] outline-none @3xl:text-xl"
    />
  );
}
