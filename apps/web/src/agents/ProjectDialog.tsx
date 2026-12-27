import { useRef, useState } from "react";
import { GitBranch } from "lucide-react";
import { AGENT_MAX_BODY_CHARS, repositoryKey, t, type AgentProject } from "@nootion/shared";
import { Button, ErrorText, Modal } from "../components/ui";
import { ask } from "../lib/confirm";
import { AgentSpaceProvider, useAgentAction, useAgentBoard, useAgentSpace } from "./data";
import { AgentChoices } from "./NewTask";
import { PageTree } from "./PageTree";
import { areaClass, Picker, titleClass } from "./parts";
import { AgentPicker } from "./pickers";
import { Pane, PaneBody, PaneFoot, Section, Side } from "./Split";

/** A project made, or changed: what all its tasks will have without being told again. */
export function ProjectDialog({
  project,
  onClose,
  onSaved,
  onDeleted,
}: {
  project?: AgentProject;
  onClose: () => void;
  onSaved: (project: AgentProject) => void;
  onDeleted?: () => void;
}) {
  const spaces = useAgentBoard().filter((s) => (project ? s.spaceId === project.spaceId : s.canEdit));
  const [spaceId, setSpaceId] = useState(() => (spaces.find((s) => s.agents.length) ?? spaces[0])?.spaceId);
  const [name, setName] = useState(project?.name ?? "");
  const space = spaces.find((s) => s.spaceId === spaceId) ?? spaces[0];
  const close = useRef<(() => void) | null>(null);
  if (!space) return null;
  return (
    <Modal title={project ? project.name : t("agents.project.new")} onClose={onClose} flush closeRef={close}>
      <AgentSpaceProvider value={space}>
        <ProjectForm
          key={space.spaceId}
          project={project}
          name={name}
          setName={setName}
          onClose={onClose}
          onSaved={(saved) => {
            onSaved(saved);
            close.current?.();
          }}
          onDeleted={() => {
            onDeleted?.();
            close.current?.();
          }}
        >
          {spaces.length > 1 && (
            <Picker
              className="w-full"
              label={t("agents.space")}
              options={spaces.map((s) => ({ value: s.spaceId, label: s.name }))}
              value={space.spaceId}
              onChange={([id]) => setSpaceId(id!)}
            />
          )}
        </ProjectForm>
      </AgentSpaceProvider>
    </Modal>
  );
}

function ProjectForm({
  project,
  name,
  setName,
  onClose,
  onSaved,
  onDeleted,
  children,
}: {
  project?: AgentProject;
  name: string;
  setName: (name: string) => void;
  onClose: () => void;
  onSaved: (project: AgentProject) => void;
  onDeleted: () => void;
  children: React.ReactNode;
}) {
  const { spaceId, agents, canEdit } = useAgentSpace();
  const save = useAgentAction<{ project: AgentProject }>(spaceId);
  const remove = useAgentAction(spaceId);
  const [draft, setDraft] = useState({
    pageIds: project?.pageIds ?? [],
    rules: project?.rules ?? "",
    repository: project?.repository ?? "",
    // One disconnected since is no longer among those to choose.
    assigneeAgentIds: (project?.assigneeAgentIds ?? []).filter((id) => agents.some((a) => a.id === id)),
    reviewerAgentId: agents.some((a) => a.id === project?.reviewerAgentId) ? project!.reviewerAgentId : null,
  });
  const [badRepository, setBadRepository] = useState(false);
  const set = (part: Partial<typeof draft>) => setDraft((d) => ({ ...d, ...part }));
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        const known = !draft.repository.trim() || repositoryKey(draft.repository) !== null;
        setBadRepository(!known);
        if (!known) return;
        save.mutate(
          { path: project ? `/projects/${project.id}` : "/projects", method: project ? "PATCH" : "POST", body: { ...draft, name } },
          { onSuccess: ({ project: saved }) => onSaved(saved) },
        );
      }}
      className="flex min-h-0 flex-1 flex-col max-md:overflow-y-auto md:flex-row"
      data-project-form
    >
      <Side title={project ? t("agents.project.settings") : t("agents.project.new")}>
        {children}
        <fieldset disabled={!canEdit} className="flex min-h-0 flex-1 flex-col">
          <PageTree className="flex-1 max-md:max-h-56" value={draft.pageIds} onChange={(pageIds) => set({ pageIds })} />
        </fieldset>
      </Side>
      <Pane onClose={onClose}>
        <PaneBody>
          <fieldset disabled={!canEdit} className="space-y-6">
            <input
              data-focus-first
              value={name}
              maxLength={120}
              onChange={(e) => setName(e.target.value)}
              placeholder={t("agents.connect.name")}
              aria-label={t("agents.connect.name")}
              className={titleClass}
              data-project-name
            />
            <Section title={t("agents.project.repository")}>
              <label className="flex items-center gap-2.5 rounded-lg border border-neutral-200 px-3 focus-within:border-neutral-400 dark:border-neutral-700">
                <GitBranch size={16} className="shrink-0 text-neutral-400" />
                <input
                  value={draft.repository}
                  maxLength={500}
                  onChange={(e) => {
                    setBadRepository(false);
                    set({ repository: e.target.value });
                  }}
                  placeholder="owner/name"
                  aria-label={t("agents.project.repository")}
                  aria-invalid={badRepository || undefined}
                  className="w-full bg-transparent py-2.5 text-sm outline-none placeholder:text-neutral-400"
                  data-project-repository
                />
              </label>
              {badRepository && (
                <p role="alert" className="mt-1.5 text-sm text-red-600 dark:text-red-400">
                  {t("agents.project.badRepository")}
                </p>
              )}
            </Section>
            {agents.length > 0 && (
              <Section title={t("agents.task.assignees")}>
                <AgentChoices value={draft.assigneeAgentIds} onChange={(assigneeAgentIds) => set({ assigneeAgentIds })} />
              </Section>
            )}
            <Section title={t("agents.project.rules")}>
              <textarea
                rows={8}
                value={draft.rules}
                maxLength={AGENT_MAX_BODY_CHARS}
                onChange={(e) => set({ rules: e.target.value })}
                placeholder={t("agents.rules.placeholder")}
                aria-label={t("agents.project.rules")}
                className={areaClass}
                data-project-rules
              />
            </Section>
          </fieldset>
          <ErrorText error={save.error ?? remove.error} />
        </PaneBody>
        <PaneFoot>
          {agents.length > 0 && (
            <AgentPicker
              pill
              disabled={!canEdit}
              label={t("agents.task.reviewer")}
              none={t("agents.task.anyReviewer")}
              value={draft.reviewerAgentId}
              onChange={(reviewerAgentId) => set({ reviewerAgentId })}
            />
          )}
          <span className="flex-1" />
          {project && canEdit && (
            <Button
              type="button"
              variant="danger"
              onClick={async () => {
                if (await ask(t("agents.project.confirmDelete", { name: project.name })))
                  remove.mutate({ path: `/projects/${project.id}`, method: "DELETE" }, { onSuccess: onDeleted });
              }}
              data-project-delete
            >
              {t("common.delete")}
            </Button>
          )}
          {canEdit && (
            <Button type="submit" disabled={!name.trim() || save.isPending}>
              {project ? t("common.save") : t("common.create")}
            </Button>
          )}
        </PaneFoot>
      </Pane>
    </form>
  );
}
