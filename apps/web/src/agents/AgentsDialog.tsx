import { Fragment, useState } from "react";
import { Check, Pause, Play, Plus, ScrollText, Unplug } from "lucide-react";
import { t, type AgentAccepts, type AgentInfo, type WorkspaceSummary } from "@nootion/shared";
import { ErrorText, Modal } from "../components/ui";
import { ask } from "../lib/confirm";
import { workspaceName } from "../lib/labels";
import { useWorkspaces } from "../lib/queries";
import { agentsOf, common, useAgentBoard, useAgentChanges, type AgentInSpaces } from "./data";
import { AgentMark, agentDoing, agentState, Ago, clock, inputClass, kindName, Picker, Switch } from "./parts";
import { hasOwn, RulesForm } from "./RulesDialog";
import { Pane, PaneBody, Section, Side } from "./Split";
import { usageText } from "./TaskView";

const ALL = "";

/** The rules every agent follows, then each agent: what it does, where, and what it has of its own. */
export function AgentsDialog({ first, onClose, onConnect }: { first: string | null; onClose: () => void; onConnect: () => void }) {
  const board = useAgentBoard();
  const [spaceId, setSpaceId] = useState(board.length === 1 ? board[0]!.spaceId : ALL);
  const spaces = spaceId === ALL ? board : board.filter((s) => s.spaceId === spaceId);
  const mine = agentsOf(spaces);
  const theirs = agentsOf(spaces.map((s) => ({ agents: s.others })));
  const agents = [...mine, ...theirs];
  const [chosen, setChosen] = useState(first);
  const agent = agents.find((a) => a.id === chosen) ?? null;
  const projects = spaces.flatMap((s) => s.projects);
  // One of the others' that was opened stays in sight.
  const shownOthers = board.some((s) => s.showOthers) ? theirs : theirs.filter((a) => a.id === first);
  const conversations = mine.filter((a) => a.agent.scope === "conversation");
  const groups = [
    { title: t("agents.team.global"), agents: mine.filter((a) => a.agent.scope !== "conversation") },
    ...projects.map((p) => ({ title: p.name, agents: conversations.filter((a) => a.agent.projectId === p.id) })),
    { title: t("agents.team.loose"), agents: conversations.filter((a) => !projects.some((p) => p.id === a.agent.projectId)) },
    ...[...new Set(shownOthers.map((a) => a.agent.ownerName))]
      .sort()
      .map((name) => ({ title: name, agents: shownOthers.filter((a) => a.agent.ownerName === name) })),
  ].filter((g) => g.agents.length);
  const look = (active: boolean) =>
    `flex w-full items-center gap-2.5 rounded-lg px-2 py-2 text-left text-sm outline-none focus-visible:ring-2 focus-visible:ring-neutral-400/60 ${
      active ? "bg-white font-medium shadow-xs dark:bg-neutral-800" : "hover:bg-neutral-200/50 dark:hover:bg-neutral-800/50"
    }`;
  return (
    <Modal title={t("agents.team.title")} onClose={onClose} flush>
      <div className="flex min-h-0 flex-1 flex-col max-md:overflow-y-auto md:flex-row" data-agent-rules>
        <Side title={t("agents.team.title")}>
          {board.length > 1 && (
            <Picker
              className="w-full"
              label={t("agents.space")}
              options={[{ value: ALL, label: t("tokens.allSpaces") }, ...board.map((s) => ({ value: s.spaceId, label: s.name }))]}
              value={spaceId}
              onChange={([id]) => setSpaceId(id!)}
            />
          )}
          <div className="min-h-0 flex-1 space-y-0.5 overflow-y-auto">
            <button
              type="button"
              className={look(!agent)}
              data-focus-first={!agent || undefined}
              aria-current={!agent || undefined}
              onClick={() => setChosen(null)}
              data-rules-of="all"
            >
              <ScrollText size={20} strokeWidth={1.75} className="shrink-0 text-neutral-500" />
              {t("agents.rules.title")}
            </button>
            {groups.map(({ title, agents: its }) => (
              <Fragment key={title}>
                <h3 className="truncate px-2 pt-3 pb-1 text-xs font-medium text-neutral-500">{title}</h3>
                {its.map((a) => (
                  <button
                    key={a.id}
                    type="button"
                    className={look(a.id === agent?.id)}
                    data-focus-first={a.id === agent?.id || undefined}
                    aria-current={a.id === agent?.id || undefined}
                    onClick={() => setChosen(a.id)}
                    data-rules-of={a.agent.name}
                  >
                    <AgentMark kind={a.agent.kind} size={20} agent={mostTelling(a)} />
                    <span className="min-w-0 flex-1 truncate">{a.agent.name}</span>
                    {a.members.some(hasOwn) && <span className="size-1.5 shrink-0 rounded-full bg-blue-600" title={t("agents.rules.own")} />}
                  </button>
                ))}
              </Fragment>
            ))}
          </div>
          {board.some((s) => s.canEdit) && (
            <button type="button" className={look(false)} onClick={onConnect}>
              <Plus size={20} strokeWidth={1.75} className="shrink-0 text-neutral-500" /> {t("agents.connect.title")}
            </button>
          )}
        </Side>
        <Pane onClose={onClose}>
          {agent && !mine.includes(agent) ? (
            <PaneBody>
              <Profile key={agent.id} {...agent} />
            </PaneBody>
          ) : (
            <RulesForm key={`${spaceId}:${agent?.id ?? ""}`} spaces={spaces} agent={agent}>
              {agent && <Profile {...agent} />}
            </RulesForm>
          )}
        </Pane>
      </div>
    </Modal>
  );
}

/** Paused somewhere is worth telling before anything else, then working. */
export const mostTelling = ({ agent, members }: AgentInSpaces) => members.find((m) => m.paused) ?? members.find((m) => m.status === "busy") ?? agent;

function Profile({ id, agent, members }: AgentInSpaces) {
  const board = useAgentBoard();
  const act = useAgentChanges();
  const spaceOf = (m: AgentInfo) => board.find((s) => s.spaceId === m.spaceId);
  const own = members.some((m) => spaceOf(m)?.userId === m.ownerUserId);
  // An owner of the space may stop someone else's agent there, and nothing more.
  const editable = members.filter((m) => (own ? spaceOf(m)?.canEdit : spaceOf(m)?.isOwner));
  const canEdit = own && editable.length > 0;
  const update = (body: Record<string, unknown>) => act.mutate(editable.map((m) => ({ spaceId: m.spaceId, path: `/${m.id}`, method: "PATCH", body })));
  const sum = (of: (m: AgentInfo) => number) => members.reduce((n, m) => n + of(m), 0);
  const [tokens, cents] = [sum((m) => m.budget.tokensUsedToday), sum((m) => m.budget.costCentsUsedToday)];
  const shown = mostTelling({ id, agent, members });
  const duty = common(members.map((m) => m.duty));
  const conversation = agent.scope === "conversation";
  const projects = spaceOf(agent)?.projects ?? [];
  const parent = agent.parentAgentId ? board.flatMap((s) => s.allAgents).find((a) => a.id === agent.parentAgentId) : undefined;
  const project = projects.find((p) => p.id === agent.projectId);
  const sort = parent
    ? t("agents.sort.sub", { name: parent.name })
    : t(conversation ? (project ? "agents.sort.chat" : "agents.sort.loose") : "agents.sort.cli");
  const shared = editable.filter((m) => !spaceOf(m)?.personal);
  return (
    <>
      <div className="flex items-center gap-4 pr-8" data-agent-row={agent.name}>
        <AgentMark kind={agent.kind} size={52} agent={shown} />
        <div className="min-w-0 flex-1">
          <AgentName key={agent.name} agent={agent} onRename={canEdit ? (name) => update({ name }) : undefined} />
          <div className="truncate text-sm text-neutral-500">
            {!own && `${agent.ownerName} · `}
            {kindName(agent.kind)} · {agentState(shown)}
            {shown.status === "offline" && shown.lastHeartbeatAt && (
              <>
                {" · "}
                <Ago at={shown.lastHeartbeatAt} />
              </>
            )}
            {(tokens > 0 || cents > 0) && ` · ${t("agents.team.today")} ${usageText(tokens, cents)}`}
          </div>
          {agentDoing(shown) !== agentState(shown) && <div className="truncate text-sm">{agentDoing(shown)}</div>}
          <div className="text-sm text-neutral-500" data-agent-sort={agent.scope}>
            {sort}
          </div>
        </div>
        {editable.length > 0 && (
          <div className="flex shrink-0 gap-2 max-sm:flex-col">
            <SmallButton onClick={() => update({ paused: !shown.paused })}>
              {shown.paused ? <Play size={15} /> : <Pause size={15} />}
              {t(shown.paused ? "agents.team.resume" : "agents.team.pause")}
            </SmallButton>
            <SmallButton
              onClick={async () => {
                const sure = own
                  ? t("agents.team.confirmDisconnect", { name: agent.name })
                  : t("agents.team.confirmRemove", { name: agent.name, owner: agent.ownerName });
                if (!(await ask(sure))) return;
                // Its owner's word ends it everywhere at once; others take it out of each of their spaces.
                const from = own ? editable.slice(0, 1) : editable;
                act.mutate(from.map((m) => ({ spaceId: m.spaceId, path: `/${m.id}/token`, method: "DELETE" })));
              }}
            >
              <Unplug size={15} /> {t(own ? "agents.team.disconnect" : "agents.team.remove")}
            </SmallButton>
          </div>
        )}
      </div>
      <div className={`grid min-w-0 gap-5 ${conversation && !parent && projects.length ? "sm:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]" : ""}`}>
        {(canEdit || duty) && (
          <Section title={t("agents.team.duty")}>
            <Duty key={duty ?? ""} value={duty ?? ""} disabled={!canEdit} onSave={(next) => update({ duty: next })} />
          </Section>
        )}
        {conversation && !parent && projects.length > 0 && (
          <Section title={t("agents.project")}>
            <Picker
              className="w-full"
              disabled={!canEdit}
              label={t("agents.project")}
              options={[{ value: "", label: t("agents.project.none") }, ...projects.map((p) => ({ value: p.id, label: p.name }))]}
              value={agent.projectId ?? ""}
              onChange={([projectId]) => update({ projectId: projectId || null })}
            />
          </Section>
        )}
      </div>
      {!conversation && <AgentSpaces agent={agent} members={members} />}
      {canEdit && !agent.parentAgentId && shared.length > 0 && <Accepts key={id} members={shared} />}
      <ErrorText error={act.error} />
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
    <Section title={t("agents.accepts.title")}>
      <div data-agent-accepts>
        <Switch label={t("agents.accepts.switch")} checked={!!now} onChange={(on) => set(on ? { capabilities: [], tokenBudget: null, until: null } : null)} />
        {now && (
          <div className="mt-3 grid gap-2.5 sm:grid-cols-2">
            <div className="sm:col-span-2">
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
    </Section>
  );
}

/** What an agent is there for, in a line; kept when left. */
function Duty({ value, disabled, onSave }: { value: string; disabled: boolean; onSave: (duty: string) => void }) {
  return (
    <input
      defaultValue={value}
      disabled={disabled}
      maxLength={500}
      aria-label={t("agents.team.duty")}
      onKeyDown={(e) => {
        if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
        e.preventDefault();
        e.currentTarget.blur();
      }}
      onBlur={(e) => e.target.value.trim() !== value && onSave(e.target.value.trim())}
      className={inputClass}
      data-agent-duty
    />
  );
}

const SmallButton = ({ onClick, children }: { onClick: () => void; children: React.ReactNode }) => (
  <button
    type="button"
    onClick={onClick}
    className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-neutral-200 px-3 text-sm outline-none hover:bg-neutral-50 focus-visible:ring-2 focus-visible:ring-neutral-400/60 dark:border-neutral-700 dark:hover:bg-neutral-800"
  >
    {children}
  </button>
);

/** Where a global agent works, chosen by its owner. */
function AgentSpaces({ agent, members }: { agent: AgentInfo; members: AgentInfo[] }) {
  const workspaces = useWorkspaces();
  const act = useAgentChanges();
  const mine = agent.spaceIds.length > 0;
  const list = workspaces.data ?? [];
  const set = (spaceIds: string[], newSpaces: boolean) =>
    act.mutate([{ spaceId: agent.spaceId, path: `/${agent.id}/spaces`, method: "PUT", body: { spaceIds, newSpaces } }]);
  if (!mine) {
    const ids = members.map((m) => m.spaceId);
    return (
      <Section title={t("agents.connect.spaces")}>
        <SpaceChoices spaces={list.filter((w) => ids.includes(w.id))} value={ids} />
      </Section>
    );
  }
  return (
    <Section title={t("agents.connect.spaces")}>
      <div data-agent-spaces>
        <SpaceChoices
          spaces={list.filter((w) => w.role === "owner" || w.role === "editor")}
          value={agent.spaceIds}
          // The last one stays: an agent without any space is a disconnected one.
          onChange={(ids) => ids.length && set(ids, agent.newSpaces)}
        />
        <div className="mt-3">
          <Switch label={t("tokens.newSpaces")} checked={agent.newSpaces} onChange={(on) => set(agent.spaceIds, on)} />
        </div>
        <ErrorText error={act.error} />
      </div>
    </Section>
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
            className={`flex h-9 max-w-full items-center gap-2 rounded-lg border px-3 text-sm outline-none focus-visible:ring-2 focus-visible:ring-neutral-400/60 ${
              on && onChange
                ? "border-blue-600 bg-blue-50 font-medium dark:border-blue-500 dark:bg-blue-950/40"
                : "border-neutral-200 enabled:hover:bg-neutral-50 dark:border-neutral-700 dark:enabled:hover:bg-neutral-800"
            }`}
          >
            <span className="truncate">{workspaceName(w)}</span>
            {on && onChange && <Check size={15} className="shrink-0 text-blue-600 dark:text-blue-400" />}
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
        className="-mx-1.5 block max-w-full truncate rounded-md px-1.5 text-left text-lg font-semibold outline-none enabled:hover:bg-neutral-100 focus-visible:ring-2 focus-visible:ring-neutral-400/60 dark:enabled:hover:bg-neutral-800"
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
          // Only the edit is given up, not the dialog.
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
      className="-mx-1.5 w-full rounded-md bg-neutral-100 px-1.5 text-lg font-semibold outline-none dark:bg-neutral-800"
    />
  );
}
