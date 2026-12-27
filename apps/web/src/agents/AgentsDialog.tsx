import { useState } from "react";
import { Check, KeyRound, Pause, Play, Plus, ScrollText, Unplug } from "lucide-react";
import { AGENT_ROLES, t, type AgentInfo, type WorkspaceSummary } from "@nootion/shared";
import { ErrorText, Modal } from "../components/ui";
import { ask } from "../lib/confirm";
import { workspaceName } from "../lib/labels";
import { useWorkspaces } from "../lib/queries";
import { agentsOf, common, useAgentBoard, useAgentChanges, type AgentInSpaces } from "./data";
import { AgentMark, agentState, Ago, Picker, Switch } from "./parts";
import { hasOwn, RulesForm } from "./RulesDialog";
import { Pane, Section, Side } from "./Split";
import { usageText } from "./TaskView";

const ALL = "";

/** The rules every agent follows, then each agent: what it does, where, and what it has of its own. */
export function AgentsDialog({ first, onClose, onConnect }: { first: string | null; onClose: () => void; onConnect: () => void }) {
  const board = useAgentBoard();
  const [spaceId, setSpaceId] = useState(board.length === 1 ? board[0]!.spaceId : ALL);
  const spaces = spaceId === ALL ? board : board.filter((s) => s.spaceId === spaceId);
  const agents = agentsOf(spaces);
  const [chosen, setChosen] = useState(first);
  const agent = agents.find((a) => a.id === chosen) ?? null;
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
            <button type="button" className={look(!agent)} aria-current={!agent || undefined} onClick={() => setChosen(null)} data-rules-of="all">
              <ScrollText size={20} strokeWidth={1.75} className="shrink-0 text-neutral-500" />
              {t("agents.rules.title")}
            </button>
            {agents.map((a) => (
              <button
                key={a.id}
                type="button"
                className={look(a.id === agent?.id)}
                aria-current={a.id === agent?.id || undefined}
                onClick={() => setChosen(a.id)}
                data-rules-of={a.agent.name}
              >
                <AgentMark kind={a.agent.kind} size={20} agent={mostTelling(a)} />
                <span className="min-w-0 flex-1 truncate">{a.agent.name}</span>
                {a.members.some(hasOwn) && <span className="size-1.5 shrink-0 rounded-full bg-blue-600" title={t("agents.rules.own")} />}
              </button>
            ))}
          </div>
          {board.some((s) => s.canEdit) && (
            <button type="button" className={look(false)} onClick={onConnect}>
              <Plus size={20} strokeWidth={1.75} className="shrink-0 text-neutral-500" /> {t("agents.connect.title")}
            </button>
          )}
        </Side>
        <Pane onClose={onClose}>
          <RulesForm key={`${spaceId}:${agent?.id ?? ""}`} spaces={spaces} agent={agent}>
            {agent && <Profile {...agent} />}
          </RulesForm>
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
  const editable = members.filter((m) => board.find((s) => s.spaceId === m.spaceId)?.canEdit);
  const canEdit = editable.length > 0;
  const update = (body: Record<string, unknown>) => act.mutate(editable.map((m) => ({ spaceId: m.spaceId, path: `/${m.id}`, method: "PATCH", body })));
  const sum = (of: (m: AgentInfo) => number) => members.reduce((n, m) => n + of(m), 0);
  const [tokens, cents] = [sum((m) => m.budget.tokensUsedToday), sum((m) => m.budget.costCentsUsedToday)];
  const shown = mostTelling({ id, agent, members });
  // One paused for going over its budget starts the day again.
  const resume = () => update({ paused: false, ...(members.some((m) => m.pausedReason === "budget_exceeded") ? { resetUsageToday: true } : {}) });
  const role = common(members.map((m) => m.role));
  return (
    <>
      <div className="flex items-center gap-4 pr-8" data-agent-row={agent.name}>
        <AgentMark kind={agent.kind} size={52} agent={shown} />
        <div className="min-w-0 flex-1">
          <AgentName key={agent.name} agent={agent} onRename={canEdit ? (name) => update({ name }) : undefined} />
          <div className="truncate text-sm text-neutral-500">
            {t(`agents.kind.${agent.kind}`)} · {agentState(shown)}
            {shown.status === "offline" && shown.lastHeartbeatAt && (
              <>
                {" · "}
                <Ago at={shown.lastHeartbeatAt} />
              </>
            )}
            {(tokens > 0 || cents > 0) && ` · ${t("agents.team.today")} ${usageText(tokens, cents)}`}
          </div>
        </div>
        {canEdit && (
          <div className="flex shrink-0 gap-2">
            <SmallButton onClick={() => (shown.paused ? resume() : update({ paused: true }))}>
              {shown.paused ? <Play size={15} /> : <Pause size={15} />}
              {t(shown.paused ? "agents.team.resume" : "agents.team.pause")}
            </SmallButton>
            <SmallButton
              onClick={async () => {
                if (!(await ask(t("agents.team.confirmDisconnect", { name: agent.name })))) return;
                // Its owner's word ends it everywhere at once; others take it out of each of their spaces.
                const from = agent.spaceIds.length ? editable.slice(0, 1) : editable;
                act.mutate(from.map((m) => ({ spaceId: m.spaceId, path: `/${m.id}/token`, method: "DELETE" })));
              }}
            >
              <Unplug size={15} /> {t("agents.team.disconnect")}
            </SmallButton>
          </div>
        )}
      </div>
      <div className="grid gap-2 sm:grid-cols-3" role="radiogroup" aria-label={t("agents.team.title")}>
        {AGENT_ROLES.map((r) => (
          <button
            key={r}
            type="button"
            role="radio"
            aria-checked={r === role}
            disabled={!canEdit}
            onClick={() => r !== role && update({ role: r })}
            className={`rounded-xl border px-4 py-3 text-left outline-none focus-visible:ring-2 focus-visible:ring-neutral-400/60 ${
              r === role
                ? "border-blue-600 bg-blue-50 dark:border-blue-500 dark:bg-blue-950/40"
                : "border-neutral-200 enabled:hover:bg-neutral-50 dark:border-neutral-700 dark:enabled:hover:bg-neutral-800"
            }`}
          >
            <span className="block text-sm font-medium">{t(`agents.role.${r}`)}</span>
            <span className="mt-0.5 block text-xs text-neutral-500">{t(`agents.role.${r}.hint`)}</span>
          </button>
        ))}
      </div>
      <AgentSpaces agent={agent} members={members} />
      <ErrorText error={act.error} />
    </>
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

/** Where an agent works: chosen by its owner, or by the access of the app when it came with a personal token. */
function AgentSpaces({ agent, members }: { agent: AgentInfo; members: AgentInfo[] }) {
  const workspaces = useWorkspaces();
  const act = useAgentChanges();
  const mine = agent.spaceIds.length > 0;
  const list = workspaces.data ?? [];
  const set = (spaceIds: string[], newSpaces: boolean) =>
    act.mutate([{ spaceId: agent.spaceId, path: `/${agent.id}/spaces`, method: "PUT", body: { spaceIds, newSpaces } }]);
  if (!mine || agent.viaToken) {
    const ids = mine ? agent.spaceIds : members.map((m) => m.spaceId);
    return (
      <Section
        title={t("agents.connect.spaces")}
        aside={
          agent.viaToken && (
            <span className="flex items-center gap-1.5 text-xs text-neutral-500">
              <KeyRound size={13} /> {t("agents.team.viaToken")}
            </span>
          )
        }
      >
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
function SpaceChoices({ spaces, value, onChange }: { spaces: WorkspaceSummary[]; value: string[]; onChange?: (ids: string[]) => void }) {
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
