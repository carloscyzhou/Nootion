import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { t, type AgentTaskInfo } from "@nootion/shared";
import { Avatar } from "../components/Avatar";
import { SkeletonBar } from "../components/Skeleton";
import { ErrorText } from "../components/ui";
import { api } from "../lib/api";
import { spacePath, useAgentAction, useAgentSpace } from "./data";
import { Button } from "./parts";

const control = "h-8 min-w-0 truncate rounded-lg bg-fill px-2 text-sm focus-visible:ring-2 focus-visible:ring-accent";

export function ProjectPeople({ projectId, task }: { projectId: string; task?: AgentTaskInfo }) {
  const { spaceId, tasks, agents, allAgents, userId, openTask } = useAgentSpace();
  const [filter, setFilter] = useState("");
  const action = useAgentAction(spaceId);
  const people = useQuery({
    queryKey: ["agents", spaceId, "people"],
    queryFn: async () => (await api<{ people: { id: string; name: string; avatar: string | null }[] }>(spacePath(spaceId, "/people"))).people,
  });
  const height = task ? "h-10" : "h-36";
  if (!people.data)
    return (
      <div className={`${height} flex min-w-0 items-center gap-2`}>
        {people.error ? (
          <>
            <ErrorText error={people.error} />
            <Button type="button" small variant="plain" onClick={() => void people.refetch()}>
              {t("agents.task.retry")}
            </Button>
          </>
        ) : (
          <SkeletonBar className="h-8 w-full" />
        )}
      </div>
    );
  const members = people.data;
  if (task) {
    const patch = (body: object) => action.mutate({ path: "/tasks/" + task.id, method: "PATCH", body });
    return (
      <div className="relative flex h-10 min-w-0 items-center gap-2">
        <select
          className={`${control} flex-1`}
          aria-label={t("agents.project.members")}
          value={task.assignedUserId ?? ""}
          disabled={action.isPending}
          onChange={(e) => patch({ assignedUserId: e.target.value || null })}
        >
          <option value="">{t("agents.task.unassigned")}</option>
          {members.map((m) => (
            <option key={m.id} value={m.id}>
              {m.name}
            </option>
          ))}
        </select>
        {task.assignedUserId === userId && (
          <select
            className={`${control} flex-1`}
            aria-label={t("agents.task.assignees")}
            value=""
            disabled={action.isPending}
            onChange={(e) => patch({ assigneeAgentIds: [e.target.value] })}
          >
            <option value="" disabled>
              {t("agents.task.assignees")}
            </option>
            {agents
              .filter((a) => a.ownerUserId === userId && !a.archived && !a.revokedAt && !a.parentAgentId)
              .map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
          </select>
        )}
        {action.error && (
          <div className="absolute inset-x-0 top-full z-10 bg-card">
            <ErrorText error={action.error} />
          </div>
        )}
      </div>
    );
  }
  const local = tasks.filter((x) => x.project?.id === projectId);
  const owners = new Map(allAgents.map((a) => [a.id, a.ownerUserId]));
  const by = (id: string) =>
    local.filter(
      (x) => x.assignedUserId === id || x.ownerUserId === id || owners.get(x.assigneeAgentId ?? "") === id || owners.get(x.lastSubmittedByAgentId ?? "") === id,
    );
  const selected = by(filter);
  return (
    <section className="h-36 min-w-0 shrink-0">
      <div className="flex h-10 items-center gap-2">
        <span className="shrink-0 text-sm font-medium">{t("agents.project.members")}</span>
        <select className={`${control} flex-1`} value={filter} aria-label={t("agents.project.members")} onChange={(e) => setFilter(e.target.value)}>
          <option value="">{t("agents.back")}</option>
          {members.map((m) => (
            <option key={m.id} value={m.id}>
              {m.name}
            </option>
          ))}
        </select>
      </div>
      <div className="ag-scroll h-24 min-w-0 overflow-y-auto p-1 text-sm">
        {filter ? (
          selected.length ? (
            selected.map((x) => (
              <button
                type="button"
                key={x.id}
                title={x.title}
                onClick={() => openTask(x.id)}
                className="block h-9 w-full truncate rounded-lg px-2 text-left hover:bg-fill focus-visible:ring-2 focus-visible:ring-accent"
              >
                {x.title}
              </button>
            ))
          ) : (
            <span className="text-dim">{t("agents.board.empty")}</span>
          )
        ) : (
          members.map((m) => {
            const list = by(m.id);
            return (
              <button
                type="button"
                key={m.id}
                onClick={() => setFilter(m.id)}
                className="flex h-9 w-full min-w-0 items-center gap-2 rounded-lg px-2 hover:bg-fill focus-visible:ring-2 focus-visible:ring-accent"
              >
                <Avatar name={m.name} url={m.avatar} size={20} />
                <span className="min-w-0 flex-1 truncate text-left" title={m.name}>
                  {m.name}
                </span>
                <span className="shrink-0 whitespace-nowrap text-xs text-dim tabular-nums">
                  {t("agents.status.done")} {list.filter((x) => x.status === "done").length}/{list.length}
                </span>
              </button>
            );
          })
        )}
      </div>
    </section>
  );
}
