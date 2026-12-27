import { useState } from "react";
import { Pause, Play, Plus, Unplug } from "lucide-react";
import { t, type AgentInfo } from "@nootion/shared";
import { Button, CancelButton, ErrorText, Modal } from "../components/ui";
import { ask } from "../lib/confirm";
import { useAgentAction, useAgentSpace } from "./data";
import { AgentMark, agentState, Ago } from "./parts";
import { RolePicker } from "./pickers";
import { usageText } from "./TaskView";

export function AgentsDialog({ onClose, onConnect }: { onClose: () => void; onConnect: () => void }) {
  const { agents, canEdit } = useAgentSpace();
  return (
    <Modal title={t("agents.team.title")} onClose={onClose} wide contained>
      <ul className="divide-y divide-neutral-200 dark:divide-neutral-800">
        {agents.map((agent) => (
          <AgentRow key={agent.id} agent={agent} />
        ))}
      </ul>
      <div className="mt-4 flex justify-end gap-2">
        <CancelButton onClose={onClose} label={t("common.close")} />
        {canEdit && (
          <Button onClick={onConnect}>
            <Plus size={15} /> {t("agents.connect.title")}
          </Button>
        )}
      </div>
    </Modal>
  );
}

function AgentRow({ agent }: { agent: AgentInfo }) {
  const { spaceId, canEdit, openTask } = useAgentSpace();
  const act = useAgentAction(spaceId);
  const update = (body: Record<string, unknown>) => act.mutate({ path: `/${agent.id}`, method: "PATCH", body });
  const { budget } = agent;
  // One paused for going over its budget starts the day again.
  const resume = () => update({ paused: false, ...(agent.pausedReason === "budget_exceeded" ? { resetUsageToday: true } : {}) });
  return (
    <li className="py-3" data-agent-row={agent.name}>
      <div className="flex items-center gap-3">
        <AgentMark kind={agent.kind} size={32} agent={agent} />
        <div className="min-w-0 flex-1">
          <AgentName agent={agent} onRename={canEdit ? (name) => update({ name }) : undefined} />
          <div className="truncate text-xs text-neutral-500">
            {agentState(agent)}
            {agent.status === "offline" && agent.lastHeartbeatAt && (
              <>
                {" · "}
                <Ago at={agent.lastHeartbeatAt} />
              </>
            )}
            {(budget.tokensUsedToday > 0 || budget.costCentsUsedToday > 0) &&
              ` · ${t("agents.team.today")} ${usageText(budget.tokensUsedToday, budget.costCentsUsedToday)}`}
          </div>
        </div>
        <RolePicker value={agent.role} disabled={!canEdit} onChange={(role) => update({ role })} className="w-28 shrink-0" />
        {canEdit && (
          <div className="flex shrink-0">
            <IconButton
              label={t(agent.paused ? "agents.team.resume" : "agents.team.pause")}
              onClick={() => (agent.paused ? resume() : update({ paused: true }))}
            >
              {agent.paused ? <Play size={16} /> : <Pause size={16} />}
            </IconButton>
            <IconButton
              label={t("agents.team.disconnect")}
              onClick={async () => {
                if (await ask(t("agents.team.confirmDisconnect", { name: agent.name }))) act.mutate({ path: `/${agent.id}/token`, method: "DELETE" });
              }}
            >
              <Unplug size={16} />
            </IconButton>
          </div>
        )}
      </div>
      {agent.currentTaskId && agent.currentTaskTitle && (
        <button
          type="button"
          onClick={() => openTask(agent.currentTaskId)}
          className="mt-1 ml-11 block max-w-[calc(100%-2.75rem)] truncate text-sm text-blue-600 hover:underline dark:text-blue-400"
        >
          {agent.currentTaskTitle}
        </button>
      )}
      <ErrorText error={act.error} />
    </li>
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
        className="-mx-1.5 block max-w-full truncate rounded-md px-1.5 text-left text-sm font-medium outline-none enabled:hover:bg-neutral-100 focus-visible:ring-2 focus-visible:ring-neutral-400/60 dark:enabled:hover:bg-neutral-800"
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
      className="-mx-1.5 w-full rounded-md bg-neutral-100 px-1.5 text-sm font-medium outline-none dark:bg-neutral-800"
    />
  );
}

function IconButton({ label, onClick, children }: { label: string; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      title={label}
      className="rounded-md p-2 text-neutral-500 outline-none hover:bg-neutral-100 hover:text-neutral-800 focus-visible:ring-2 focus-visible:ring-neutral-400/60 dark:hover:bg-neutral-800 dark:hover:text-neutral-200"
    >
      {children}
    </button>
  );
}
