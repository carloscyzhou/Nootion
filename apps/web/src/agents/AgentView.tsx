import { useState, type ReactNode } from "react";
import { Check, ChevronRight, Pause, Play, Unplug } from "lucide-react";
import { AGENT_MAX_BODY_CHARS, effortsOf, t, type AgentAccepts, type AgentInfo, type AgentTaskInfo, type WorkspaceSummary } from "@nootion/shared";
import { ErrorText } from "../components/ui";
import { ask } from "../lib/confirm";
import { workspaceName } from "../lib/labels";
import { useWorkspaces } from "../lib/queries";
import { Progress, standing } from "./Board";
import { common, holdersOf, progressText, useAgentBoard, useAgentChanges, workloadOf, type AgentInSpaces } from "./data";
import { AgentMark, agentDoing, agentState, Ago, areaClass, Button, cardClass, clock, headingClass, inputClass, kindName, Picker, Switch } from "./parts";
import { useDraft } from "./RulesDialog";
import { usageText } from "./TaskView";

/** Paused somewhere is worth telling before anything else, then working. */
export const mostTelling = ({ agent, members }: AgentInSpaces) => members.find((m) => m.paused) ?? members.find((m) => m.status === "busy") ?? agent;

const FINISHED_SHOWN = 8;

/** An agent: what it does now, what waits for it, and what it is there for. */
export function AgentView({ id, agent, members, onLeave, onConnect }: AgentInSpaces & { onLeave: () => void; onConnect: () => void }) {
  const board = useAgentBoard();
  const act = useAgentChanges();
  const [all, setAll] = useState(false);
  const spaceOf = (m: AgentInfo) => board.find((s) => s.spaceId === m.spaceId);
  const own = members.some((m) => spaceOf(m)?.userId === m.ownerUserId);
  // An owner of the space may stop someone else's agent there, and nothing more.
  const editable = members.filter((m) => (own ? spaceOf(m)?.canEdit : spaceOf(m)?.isOwner));
  const canEdit = own && editable.length > 0;
  const update = (body: Record<string, unknown>) => act.mutate(editable.map((m) => ({ spaceId: m.spaceId, path: `/${m.id}`, method: "PATCH", body })));
  const sum = (of: (m: AgentInfo) => number) => members.reduce((n, m) => n + of(m), 0);
  const [tokens, cents] = [sum((m) => m.budget.tokensUsedToday), sum((m) => m.budget.costCentsUsedToday)];
  const shown = mostTelling({ id, agent, members });
  const everyone = board.flatMap((s) => s.allAgents);
  const parent = agent.parentAgentId ? everyone.find((a) => a.id === agent.parentAgentId) : undefined;
  const subs = everyone.filter((a) => !a.revokedAt && members.some((m) => m.id === a.parentAgentId));
  const work = workloadOf(
    members,
    board.flatMap((s) => s.tasks),
  );
  const doing = agentDoing(shown);
  return (
    <div data-agent-view={agent.name}>
      <div className="mt-4 mb-8 flex flex-wrap items-center gap-x-5 gap-y-4" data-agent-row={agent.name}>
        <AgentMark kind={agent.kind} size={76} agent={shown} />
        <div className="min-w-56 flex-1">
          <AgentName key={agent.name} agent={agent} onRename={canEdit ? (name) => update({ name }) : undefined} />
          <p className="mt-1 text-[17px] text-dim [overflow-wrap:anywhere]">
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
          {doing !== agentState(shown) && doing !== work.running[0]?.title && <p className="mt-0.5 text-[15px] [overflow-wrap:anywhere]">{doing}</p>}
        </div>
        {editable.length > 0 && (
          <div className="flex shrink-0 gap-2">
            <Button variant="plain" onClick={() => update({ paused: !shown.paused })} data-agent-pause>
              {shown.paused ? <Play size={16} /> : <Pause size={16} />}
              {t(shown.paused ? "agents.team.resume" : "agents.team.pause")}
            </Button>
            <Button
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
              <Unplug size={16} /> {t(own ? "agents.team.disconnect" : "agents.team.remove")}
            </Button>
          </div>
        )}
      </div>
      <ErrorText error={act.error} />

      <div className="grid items-start gap-8 @4xl:grid-cols-[minmax(0,1fr)_22rem]">
        <div className="min-w-0 space-y-9">
          <dl className={`${cardClass} grid grid-cols-3 divide-x divide-line py-5`} data-agent-counts>
            {(
              [
                ["running", work.running.length],
                ["queued", work.queued.length],
                ["finished", work.finished.length],
              ] as const
            ).map(([key, n]) => (
              <div key={key} className="flex flex-col-reverse px-5">
                <dt className="mt-0.5 truncate text-[13px] text-dim">{t(`agents.work.${key}`)}</dt>
                <dd className="text-[34px] leading-none font-semibold tracking-tight tabular-nums">{n}</dd>
              </div>
            ))}
          </dl>
          {work.running.length > 0 && (
            <Work title={t("agents.work.running")} data="running">
              <div className="space-y-3">
                {work.running.map((task) => (
                  <Running key={task.id} task={task} />
                ))}
              </div>
            </Work>
          )}
          <Tasks title={t("agents.work.asked")} data="asked" tasks={work.asked} />
          <Tasks title={t("agents.work.stopped")} data="stopped" tasks={work.stopped} />
          <Tasks title={t("agents.work.queued")} data="queued" tasks={work.queued} numbered />
          <Tasks title={t("agents.group.review")} data="review" tasks={work.review} />
          <Tasks
            title={t("agents.work.finished")}
            data="finished"
            tasks={all ? work.finished : work.finished.slice(0, FINISHED_SHOWN)}
            more={!all && work.finished.length > FINISHED_SHOWN ? () => setAll(true) : undefined}
          />
          {subs.length > 0 && (
            <Work title={t("agents.work.subs")} data="subs">
              <ul className={`${cardClass} divide-y divide-line overflow-hidden`}>
                {subs.map((a) => (
                  <li key={a.id}>
                    <LinkRow onClick={() => spaceOf(a)?.openAgent(a.identityId)}>
                      <AgentMark kind={a.kind} size={24} agent={a} />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate font-medium">{a.name}</span>
                        <span className="block truncate text-[14px] text-dim">{agentDoing(a)}</span>
                      </span>
                    </LinkRow>
                  </li>
                ))}
              </ul>
            </Work>
          )}
        </div>
        <div className="min-w-0 space-y-7">
          <Settings {...{ agent, members, canEdit, update, onConnect, parent: !!parent }} />
          {(tokens > 0 || cents > 0) && (
            <Group title={t("agents.team.today")}>
              <p className="px-4 py-3">{usageText(tokens, cents)}</p>
            </Group>
          )}
        </div>
      </div>
    </div>
  );
}

const Work = ({ title, data, children }: { title: string; data: string; children: ReactNode }) => (
  <section data-work={data}>
    <h2 className={`mb-3 ${headingClass}`}>{title}</h2>
    {children}
  </section>
);

function LinkRow({ onClick, children, ...data }: { onClick: () => void; children: ReactNode; [data: `data-${string}`]: string }) {
  return (
    <button
      type="button"
      onClick={onClick}
      {...data}
      className="flex w-full items-center gap-3.5 px-5 py-3.5 text-left outline-none hover:bg-fill/60 focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset"
    >
      {children}
      <ChevronRight size={16} className="shrink-0 text-dim/70" />
    </button>
  );
}

/** What it works on, with how far it is. */
function Running({ task }: { task: AgentTaskInfo }) {
  const space = useAgentBoard().find((s) => s.spaceId === task.spaceId)!;
  const note = progressText(task.progressNote);
  return (
    <button
      type="button"
      onClick={() => space.openTask(task.id)}
      className={`${cardClass} block w-full p-5 text-left transition-shadow outline-none hover:shadow-[0_6px_24px_rgb(0_0_0/0.09)] focus-visible:ring-2 focus-visible:ring-accent`}
      data-work-task={task.id}
    >
      <span className="block text-[13px] text-dim">{task.project?.name ?? space.name}</span>
      <span className="mt-1 block text-[21px] leading-snug font-semibold tracking-tight [overflow-wrap:anywhere]">{task.title}</span>
      {note && <span className="mt-1.5 line-clamp-3 text-[15px] text-dim [overflow-wrap:anywhere]">{note.replace(/`|\*\*/g, "")}</span>}
      <span className="mt-4 flex items-center gap-4 text-[13px] text-dim">
        <span className="flex-1">{task.progressPercent !== null && <Progress percent={task.progressPercent} />}</span>
        {task.progressPercent !== null && <span className="tabular-nums">{task.progressPercent}%</span>}
        <Ago at={task.claimedAt ?? task.updatedAt} />
      </span>
    </button>
  );
}

function Tasks({ title, data, tasks, numbered, more }: { title: string; data: string; tasks: AgentTaskInfo[]; numbered?: boolean; more?: () => void }) {
  const board = useAgentBoard();
  if (!tasks.length) return null;
  return (
    <Work title={title} data={data}>
      <ul className={`${cardClass} divide-y divide-line overflow-hidden`}>
        {tasks.map((task, i) => {
          const space = board.find((s) => s.spaceId === task.spaceId)!;
          const { says, color } = standing(task, space);
          // Given to several, it is for whoever comes first.
          const others = space.allAgents.filter((a) => holdersOf(task).includes(a.id));
          return (
            <li key={task.id}>
              <LinkRow onClick={() => space.openTask(task.id)} data-work-task={task.id}>
                {numbered && <span className="w-5 shrink-0 text-center text-dim tabular-nums">{i + 1}</span>}
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium">{task.title}</span>
                  <span className="block truncate text-[14px] text-dim">
                    {task.project?.name ?? space.name}
                    {task.status !== "done" && task.status !== "todo" && <span className={color}> · {says}</span>}
                    {numbered && others.length > 1 && ` · ${others.map((a) => a.name).join(" / ")}`}
                  </span>
                </span>
                <Ago at={task.finishedAt ?? task.updatedAt} className="shrink-0 text-[13px] text-dim" />
              </LinkRow>
            </li>
          );
        })}
      </ul>
      {more && (
        <Button variant="ghost" small className="mt-2" onClick={more}>
          {t("agents.more")}
        </Button>
      )}
    </Work>
  );
}

/** Settings that belong together, on a card of their own. */
const Group = ({ title, children }: { title?: string; children: ReactNode }) => (
  <section>
    {title && <h2 className="mb-2 px-4 text-[13px] font-semibold text-dim">{title}</h2>}
    <div className={`${cardClass} divide-y divide-line`}>{children}</div>
  </section>
);

const Line = ({ label, children, ...data }: { label: string; children: ReactNode; [data: `data-${string}`]: string }) => (
  <div className="flex min-h-12 items-center gap-4 px-4 py-1.5" {...data}>
    <span className="shrink-0">{label}</span>
    <span className="flex min-w-0 flex-1 justify-end">{children}</span>
  </div>
);

const EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"] as const;
/** How hard it thinks, by the names the command lines give it. */
const effortName = (effort: string) => {
  const known = EFFORTS.find((e) => e === effort);
  return known ? t(`agents.effort.${known}`) : effort;
};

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
  const effortsFor = (model: string) => (tuning ? effortsOf(tuning, model) : []);
  const efforts = effortsFor(agent.model);
  const usual = t("agents.model.default");
  const named = (value: string, known: string[]) => [...new Set([...known, ...(value ? [value] : [])])];
  return (
    <>
      {!conversation && !parent && (canEdit || agent.model || agent.effort) && (tuning ? tuning.model || efforts.length > 0 : true) && (
        <Group>
          {tuning || agent.model || agent.effort ? (
            <>
              {(tuning?.model ?? true) && (
                <Line label={t("agents.model")} data-agent-model="">
                  <Picker
                    bare
                    arrow
                    disabled={!canEdit}
                    className="mx-0"
                    label={t("agents.model")}
                    options={[{ value: "", label: usual }, ...named(agent.model, tuning?.models.map((m) => m.id) ?? []).map((m) => ({ value: m, label: m }))]}
                    value={agent.model}
                    onChange={([model = ""]) => update({ model, ...(agent.effort && !effortsFor(model).includes(agent.effort) ? { effort: "" } : {}) })}
                    onCustom={(model) => update({ model })}
                  />
                </Line>
              )}
              {(efforts.length > 0 || agent.effort) && (
                <Line label={t("agents.effort")} data-agent-effort="">
                  <Picker
                    bare
                    arrow
                    disabled={!canEdit}
                    className="mx-0"
                    label={t("agents.effort")}
                    options={[{ value: "", label: usual }, ...named(agent.effort, efforts).map((e) => ({ value: e, label: effortName(e) }))]}
                    value={agent.effort}
                    onChange={([effort = ""]) => update({ effort })}
                  />
                </Line>
              )}
            </>
          ) : (
            <div className="px-4 py-3.5" data-agent-old-runner>
              <p className="text-[15px]">{t("agents.model.reconnect")}</p>
              <Button variant="ghost" small className="mt-1 -ml-3.5" onClick={onConnect}>
                {t("agents.model.command")}
              </Button>
            </div>
          )}
        </Group>
      )}
      {(canEdit || duty) && (
        <Group title={t("agents.team.duty")}>
          <Kept
            rows={2}
            placeholder={t("agents.team.duty.hint")}
            maxLength={500}
            label={t("agents.team.duty")}
            value={duty ?? ""}
            disabled={!canEdit}
            changes={(text) => members.map((m) => ({ spaceId: m.spaceId, path: `/${m.id}`, method: "PATCH", body: { duty: text.trim() } }))}
            data-agent-duty=""
          />
        </Group>
      )}
      {conversation && !parent && projects.length > 0 && (
        <Group>
          <Line label={t("agents.project")}>
            <Picker
              bare
              arrow
              className="mx-0"
              disabled={!canEdit}
              label={t("agents.project")}
              options={[{ value: "", label: t("agents.project.any") }, ...projects.map((p) => ({ value: p.id, label: p.name }))]}
              value={agent.projectId ?? ""}
              onChange={([projectId]) => update({ projectId: projectId || null })}
            />
          </Line>
        </Group>
      )}
      {!conversation && <AgentSpaces agent={agent} members={members} />}
      {canEdit && !agent.parentAgentId && shared.length > 0 && <Accepts members={shared} />}
      {canEdit && (
        <Group title={t("agents.rules.ownLabel", { name: agent.name })}>
          <Kept
            rows={4}
            placeholder={t("agents.rules.hint")}
            maxLength={AGENT_MAX_BODY_CHARS}
            label={t("agents.rules.ownLabel", { name: agent.name })}
            value={common(members.map((m) => m.overrides.rules ?? ""))}
            changes={(text) =>
              members.map((m) => ({ spaceId: m.spaceId, path: `/${m.id}`, method: "PATCH", body: { overrides: { rules: text.trim() || null } } }))
            }
            data-rules-text=""
          />
        </Group>
      )}
    </>
  );
}

/** A text on its card, saved by the button that comes with a change. */
function Kept({
  value,
  label,
  rows,
  maxLength,
  placeholder,
  disabled,
  changes,
  ...data
}: {
  value: string | undefined;
  label: string;
  rows: number;
  maxLength: number;
  placeholder: string;
  disabled?: boolean;
  changes: Parameters<typeof useDraft>[1];
  [data: `data-${string}`]: string;
}) {
  const draft = useDraft(value, changes);
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        draft.submit();
      }}
      className="p-2"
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
        className={`${areaClass} field-sizing-content max-h-80 bg-transparent`}
        {...data}
      />
      {draft.dirty && (
        <div className="flex justify-end px-1 pb-1">
          <Button type="submit" small disabled={draft.pending}>
            {t("common.save")}
          </Button>
        </div>
      )}
      <ErrorText error={draft.error} />
    </form>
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
      <div className="px-4 py-3">
        <div data-agent-accepts>
          <Switch label={t("agents.accepts.switch")} checked={!!now} onChange={(on) => set(on ? { capabilities: [], tokenBudget: null, until: null } : null)} />
          {now && (
            <div className="mt-3 grid gap-2.5">
              <div className="">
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
              </div>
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
  return (
    <Group title={t("agents.connect.spaces")}>
      <div className="px-4 py-3.5" {...(mine ? { "data-agent-spaces": "" } : {})}>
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
        <div className="px-4 py-2">
          <Switch label={t("tokens.newSpaces")} checked={agent.newSpaces} onChange={(on) => set(agent.spaceIds, on)} />
        </div>
      )}
    </Group>
  );
}

/** Spaces to pick, all in sight; without `onChange`, only told. */
export function SpaceChoices({ spaces, value, onChange }: { spaces: WorkspaceSummary[]; value: string[]; onChange?: (ids: string[]) => void }) {
  return (
    <div className="flex flex-wrap gap-2">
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
            className={`flex h-9 max-w-full items-center gap-1.5 rounded-full px-4 text-[14px] outline-none focus-visible:ring-2 focus-visible:ring-accent ${
              on && onChange ? "bg-accent font-medium text-white" : "bg-fill enabled:hover:bg-ink/10"
            }`}
          >
            <span className="truncate">{workspaceName(w)}</span>
            {on && onChange && <Check size={15} className="shrink-0" />}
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
        className="-mx-2 block max-w-full truncate rounded-xl px-2 text-left text-[28px] leading-tight font-semibold tracking-[-0.02em] outline-none enabled:hover:bg-fill focus-visible:ring-2 focus-visible:ring-accent @3xl:text-[36px]"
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
      className="-mx-2 w-full rounded-xl bg-fill px-2 text-[28px] leading-tight font-semibold tracking-[-0.02em] outline-none @3xl:text-[36px]"
    />
  );
}
