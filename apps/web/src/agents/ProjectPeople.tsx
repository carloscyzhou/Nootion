import { useQuery } from "@tanstack/react-query";
import { t, type AgentTaskInfo } from "@nootion/shared";
import { SkeletonBar } from "../components/Skeleton";
import { ErrorText } from "../components/ui";
import { api } from "../lib/api";
import { spacePath, useAgentAction, useAgentSpace } from "./data";
import { Button } from "./parts";

const control = "h-8 min-w-0 truncate rounded-lg bg-fill px-2 text-sm focus-visible:ring-2 focus-visible:ring-accent";

export function ProjectPeople({ task }: { task: AgentTaskInfo }) {
  const { spaceId, agents, userId } = useAgentSpace();
  const action = useAgentAction(spaceId);
  const people = useQuery({
    queryKey: ["agents", spaceId, "people"],
    queryFn: async () => (await api<{ people: { id: string; name: string; avatar: string | null }[] }>(spacePath(spaceId, "/people"))).people,
  });
  if (!people.data)
    return (
      <div className="flex h-10 min-w-0 items-center gap-2">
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
