import { useRef, useState } from "react";
import { ChevronRight } from "lucide-react";
import { t, type AgentTaskInfo, type AgentTaskPriority } from "@nootion/shared";
import { Button, CancelButton, ErrorText, Modal } from "../components/ui";
import { useAgentAction, useAgentSpace } from "./data";
import { AgentPicker, PagesPicker, PriorityPicker, TasksPicker } from "./pickers";
import { Labelled, TaskFields } from "./TaskView";

export function NewTaskDialog({ onClose }: { onClose: () => void }) {
  const { spaceId, openTask } = useAgentSpace();
  const create = useAgentAction<{ task: AgentTaskInfo }>(spaceId);
  const close = useRef<(() => void) | null>(null);
  const [more, setMore] = useState(false);
  const [draft, setDraft] = useState({
    title: "",
    description: "",
    acceptanceCriteria: "",
    assigneeAgentId: null as string | null,
    reviewerAgentId: null as string | null,
    priority: "medium" as AgentTaskPriority,
    dependsOn: [] as string[],
    relatedPageIds: [] as string[],
  });
  const set = (part: Partial<typeof draft>) => setDraft((d) => ({ ...d, ...part }));
  return (
    <Modal title={t("agents.newTask")} onClose={onClose} wide closeRef={close}>
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          create.mutate(
            { path: "/tasks", body: draft },
            {
              onSuccess: ({ task }) => {
                openTask(task.id);
                close.current?.();
              },
            },
          );
        }}
        data-new-task
      >
        <TaskFields draft={draft} set={set} />
        <div className="grid gap-4 sm:grid-cols-2">
          <Labelled label={t("agents.task.assignee")}>
            <AgentPicker
              className="w-full"
              label={t("agents.task.assignee")}
              none={t("agents.task.unassigned")}
              value={draft.assigneeAgentId}
              onChange={(assigneeAgentId) => set({ assigneeAgentId })}
            />
          </Labelled>
          <Labelled label={t("agents.task.priority")}>
            <PriorityPicker className="w-full" value={draft.priority} onChange={(priority) => set({ priority })} />
          </Labelled>
          {more && (
            <>
              <Labelled label={t("agents.task.reviewer")}>
                <AgentPicker
                  className="w-full"
                  label={t("agents.task.reviewer")}
                  none={t("agents.task.anyReviewer")}
                  value={draft.reviewerAgentId}
                  onChange={(reviewerAgentId) => set({ reviewerAgentId })}
                />
              </Labelled>
              <Labelled label={t("agents.task.dependsOn")}>
                <TasksPicker label={t("agents.task.dependsOn")} className="w-full" value={draft.dependsOn} onChange={(dependsOn) => set({ dependsOn })} />
              </Labelled>
              <Labelled label={t("agents.task.relatedPages")}>
                <PagesPicker className="w-full" value={draft.relatedPageIds} onChange={(relatedPageIds) => set({ relatedPageIds })} />
              </Labelled>
            </>
          )}
        </div>
        <ErrorText error={create.error} />
        <div className="flex items-center gap-2">
          {!more && (
            <button
              type="button"
              onClick={() => setMore(true)}
              className="inline-flex items-center gap-1 text-sm text-neutral-500 hover:text-neutral-800 dark:hover:text-neutral-200"
            >
              <ChevronRight size={14} /> {t("agents.task.more")}
            </button>
          )}
          <span className="flex-1" />
          <CancelButton onClose={onClose} />
          <Button type="submit" disabled={!draft.title.trim() || !draft.acceptanceCriteria.trim() || create.isPending}>
            {t("common.create")}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
