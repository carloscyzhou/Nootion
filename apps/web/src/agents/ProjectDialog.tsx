import { useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Folder, FolderGit2, GitBranch, Lock, RefreshCw, UserPlus } from "lucide-react";
import { AGENT_MAX_BODY_CHARS, repositoryKey, t, type AgentProject } from "@nootion/shared";
import { githubReposKey } from "../components/GithubRepos";
import { ErrorText, Modal } from "../components/ui";
import { api } from "../lib/api";
import { ask } from "../lib/confirm";
import { AgentSpaceProvider, useAgentAction, useAgentBoard, useAgentSpace } from "./data";
import { projectColor } from "./Board";
import { PageTree } from "./PageTree";
import { AgentMark, areaClass, Button, Picker, Switch } from "./parts";
import { Pane, PaneFoot, Section } from "./Split";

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
    <Modal title={project ? project.name : t("agents.project.new")} onClose={onClose} flush="wide" closeRef={close}>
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
              pill
              className="max-w-full"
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
  const { spaceId, canEdit, allAgents, projects, openAgent } = useAgentSpace();
  const qc = useQueryClient();
  const githubRepos = useQuery({
    queryKey: githubReposKey,
    queryFn: () =>
      api<{ token: boolean; repos: { name: string; description: string | null; private: boolean; url: string }[] }>("/github/repos"),
    retry: false,
  });
  const [refreshingRepos, setRefreshingRepos] = useState(false);
  const refreshGithubRepos = async () => {
    setRefreshingRepos(true);
    try {
      const data = await api<{ token: boolean; repos: { name: string; description: string | null; private: boolean; url: string }[] }>(
        "/github/repos?fresh=1",
      );
      qc.setQueryData(githubReposKey, data);
    } catch {
      // Keep previous list on transient refresh failure.
    } finally {
      setRefreshingRepos(false);
    }
  };
  const liveProject = project ? (projects.find((p) => p.id === project.id) ?? project) : undefined;
  const save = useAgentAction<{ project: AgentProject }>(spaceId);
  const remove = useAgentAction(spaceId);
  const memberAct = useAgentAction<{ project: AgentProject }>(spaceId);
  const [draft, setDraft] = useState({
    color: project?.color ?? null,
    pageIds: project?.pageIds ?? [],
    rules: project?.rules ?? "",
    repository: project?.repository ?? "",
    skipReview: project?.skipReview ?? true,
  });
  const [badRepository, setBadRepository] = useState(false);
  const set = (part: Partial<typeof draft>) => setDraft((d) => ({ ...d, ...part }));
  const removedMembers = liveProject ? allAgents.filter((a) => !a.revokedAt && liveProject.removedAgentIds?.includes(a.id)) : [];
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        const known = !draft.repository.trim() || repositoryKey(draft.repository) !== null;
        setBadRepository(!known);
        if (!known) return;
        save.mutate(
          {
            path: project ? `/projects/${project.id}` : "/projects",
            method: project ? "PATCH" : "POST",
            body: { ...draft, name, ...(project ? { assigneeAgentIds: [], reviewerAgentId: null } : {}) },
          },
          { onSuccess: ({ project: saved }) => onSaved(saved) },
        );
      }}
      className="flex min-h-0 flex-1 flex-col"
      data-project-form
    >
      <Pane onClose={onClose}>
        <div className="flex min-h-0 flex-1 flex-col gap-5 px-5 pt-7 pb-5 max-md:overflow-y-auto md:gap-7 md:px-9 md:pt-9">
          <fieldset disabled={!canEdit} className="flex min-w-0 shrink-0 items-center gap-3 pr-9">
            <label className="relative flex size-9 shrink-0 items-center justify-center rounded-lg hover:bg-fill focus-within:ring-2 focus-within:ring-accent" title={t("button.color")}>
              <Folder size={28} style={{ color: projectColor(project?.id ?? "", draft.color) }} fill="currentColor" fillOpacity={0.15} />
              <input type="color" aria-label={t("button.color")} className="absolute inset-0 size-full cursor-pointer opacity-0"
                value={projectColor(project?.id ?? "", draft.color)} onChange={(e) => set({ color: e.target.value })} />
            </label>
            <input
              data-focus-first
              value={name}
              maxLength={120}
              onChange={(e) => setName(e.target.value)}
              placeholder={t("agents.connect.name")}
              aria-label={t("agents.connect.name")}
              className="w-full min-w-0 flex-1 bg-transparent text-3xl font-semibold tracking-tight outline-none placeholder:text-dim/50"
              data-project-name
            />
            {draft.color && <Button type="button" small variant="plain" onClick={() => set({ color: null })}>{t("button.color.default")}</Button>}
          </fieldset>
          <fieldset disabled={!canEdit} className="grid min-w-0 grid-cols-1 gap-5 md:min-h-0 md:flex-1 md:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)] md:grid-rows-[minmax(0,1fr)] md:gap-7">
            <PageTree className="max-md:h-64" value={draft.pageIds} onChange={(pageIds) => set({ pageIds })} />
            {/* Scrolls by itself: nothing in it gives way to what stands beside it. */}
            <div
              className="ag-scroll -m-1 flex min-w-0 flex-col gap-5 p-1 *:shrink-0 md:min-h-0 md:overflow-y-auto md:overscroll-contain"
              data-project-settings
            >
              <Section title={t("agents.project.repository")}>
                <div className="flex min-w-0 items-center gap-2">
                  <label className="flex min-w-0 flex-1 items-center gap-2.5 rounded-xl bg-fill px-3.5 focus-within:ring-2 focus-within:ring-accent">
                    <GitBranch size={15} className="shrink-0 text-dim" />
                    <input
                      value={draft.repository}
                      maxLength={500}
                      onChange={(e) => {
                        setBadRepository(false);
                        set({ repository: e.target.value });
                      }}
                      placeholder="owner/name or https://github.com/owner/name"
                      aria-label={t("agents.project.repository")}
                      aria-invalid={badRepository || undefined}
                      className="w-full min-w-0 bg-transparent py-2.5 text-sm outline-none placeholder:text-dim"
                      data-project-repository
                    />
                  </label>
                  {githubRepos.data?.token && githubRepos.data.repos.length > 0 && (
                    <>
                      <Picker
                        pill
                        search
                        disabled={!canEdit}
                        className="max-w-44 shrink-0"
                        label={t("github.mine")}
                        placeholder={t("github.mine")}
                        options={githubRepos.data.repos.map((r) => ({
                          value: r.name,
                          label: r.name,
                          icon: r.private ? (
                            <Lock size={13} className="shrink-0 text-dim" aria-hidden />
                          ) : (
                            <FolderGit2 size={14} className="shrink-0 text-dim" aria-hidden />
                          ),
                          hint: r.description ?? undefined,
                          keywords: `${r.name} ${r.url} ${r.description ?? ""}`,
                        }))}
                        value={draft.repository}
                        onChange={([picked]) => {
                          if (!picked) return;
                          setBadRepository(false);
                          set({ repository: picked });
                        }}
                      />
                      <button
                        type="button"
                        disabled={!canEdit || refreshingRepos}
                        onClick={() => void refreshGithubRepos()}
                        aria-label={t("github.reload")}
                        title={t("github.reload")}
                        className="flex size-9 shrink-0 items-center justify-center rounded-full bg-fill text-dim transition-colors outline-none hover:bg-fill-hover hover:text-ink focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50"
                      >
                        <RefreshCw size={14} className={refreshingRepos ? "animate-spin motion-reduce:animate-none" : ""} aria-hidden />
                      </button>
                    </>
                  )}
                </div>
                {badRepository && (
                  <p role="alert" className="mt-1.5 text-sm text-bad">
                    {t("agents.project.badRepository")}
                  </p>
                )}
              </Section>
              <label className="flex flex-col">
                <span className="mb-2.5 text-sm font-semibold">{t("agents.project.rules")}</span>
                <textarea
                  value={draft.rules}
                  maxLength={AGENT_MAX_BODY_CHARS}
                  onChange={(e) => set({ rules: e.target.value })}
                  placeholder={t("agents.rules.placeholder")}
                  className={`${areaClass} h-64 overflow-y-auto overscroll-contain`}
                  data-project-rules
                />
              </label>
              <div className="flex h-11 items-center" title={t("agents.task.noReviewOn")} data-project-skip-review>
                <Switch checked={draft.skipReview} onChange={(skipReview) => set({ skipReview })} label={t("agents.task.noReview")} disabled={!canEdit} />
              </div>
              {liveProject && removedMembers.length > 0 && (
                <div className="space-y-1">
                  <p className="text-xs text-dim">{t("agents.project.removedMembers")}</p>
                  <ul className="divide-y divide-line overflow-hidden rounded-xl border border-line bg-canvas">
                    {removedMembers.map((a) => (
                      <li key={a.id} className="flex h-11 items-center gap-2.5 px-3 text-sm">
                        <AgentMark kind={a.kind} size={18} agent={a} />
                        <button
                          type="button"
                          onClick={() => {
                            onClose();
                            openAgent(a.identityId, liveProject.id);
                          }}
                          className="min-w-0 flex-1 truncate text-left text-dim hover:text-link"
                          title={a.name}
                        >
                          {a.name}
                        </button>
                        {canEdit && (
                          <Button
                            type="button"
                            small
                            variant="plain"
                            disabled={memberAct.isPending}
                            onClick={() => memberAct.mutate({ path: `/projects/${liveProject.id}/members/${a.id}`, method: "PUT" })}
                            data-readd-member={a.name}
                          >
                            <UserPlus size={14} />
                            {t("agents.project.readdMember")}
                          </Button>
                        )}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          </fieldset>
          <ErrorText error={save.error ?? remove.error ?? memberAct.error} />
        </div>
        <PaneFoot>
          {children}
          <span className="flex-1" />
          {project && canEdit && (
            <>
              <Button
                type="button"
                variant="plain"
                disabled={save.isPending}
                onClick={() =>
                  save.mutate(
                    { path: `/projects/${project.id}`, method: "PATCH", body: { archived: !project.archivedAt } },
                    { onSuccess: ({ project: saved }) => onSaved(saved) },
                  )
                }
                data-project-archive
              >
                {t(project.archivedAt ? "agents.project.unarchive" : "agents.project.archive")}
              </Button>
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
            </>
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
