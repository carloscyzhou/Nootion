import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertCircle, CheckCircle2, Folder, FolderGit2, GitBranch, History, Loader2, Lock, Maximize2, Minimize2, RefreshCw, UserMinus, UserPlus } from "lucide-react";
import { AGENT_MAX_BODY_CHARS, projectRepositories, repositoryKey, t, type AgentProject } from "@nootion/shared";
import { githubReposKey } from "../components/GithubRepos";
import { ErrorText, Modal } from "../components/ui";
import { api } from "../lib/api";
import { ask } from "../lib/confirm";
import { useShown } from "../lib/shown";
import { AgentSpaceProvider, useAgentAction, useAgentBoard, useAgentSpace } from "./data";
import { projectColor } from "./Board";
import { PageTree } from "./PageTree";
import { AgentMark, agentState, areaClass, Button, IconButton, Picker, PickerList, Switch } from "./parts";
import { RulesHistoryView } from "./RulesDialog";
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
  const { spaceId, canEdit: canManage, projects, agents, allAgents, openAgent } = useAgentSpace();
  const canEdit = canManage || !!project;
  const qc = useQueryClient();
  const githubRepos = useQuery({
    queryKey: githubReposKey,
    queryFn: () =>
      api<{ token: boolean; repos: { name: string; description: string | null; private: boolean; url: string }[] }>("/github/repos"),
    staleTime: 5 * 60_000,
    retry: false,
  });
  const [refreshingRepos, setRefreshingRepos] = useState(false);
  const [checkingRepo, setCheckingRepo] = useState(false);
  const [repoCheck, setRepoCheck] = useState<
    | { ok: true; name: string; private: boolean; canPush: boolean }
    | { ok: false; code: string; message: string }
    | null
  >(null);
  const [showRepos, setShowRepos] = useState(false);
  const checkId = useRef(0);
  const invalidateCheck = () => {
    checkId.current++;
    setRepoCheck(null);
    setCheckingRepo(false);
  };
  const checkRepositoryAccess = async (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) return;
    const id = ++checkId.current;
    setCheckingRepo(true);
    setRepoCheck(null);
    try {
      const res = await api<
        | { ok: true; name: string; private: boolean; canPush: boolean; url: string; branch: string }
        | { ok: false; code: string; message: string }
      >(`/github/repo-check?url=${encodeURIComponent(trimmed)}`);
      if (id === checkId.current) setRepoCheck(res);
    } catch (e) {
      if (id === checkId.current) setRepoCheck({ ok: false, code: "github_unreachable", message: e instanceof Error ? e.message : String(e) });
    } finally {
      if (id === checkId.current) setCheckingRepo(false);
    }
  };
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
    skipReview: project?.skipReview ?? true,
    repository: projectRepositories(project)[0] ?? "",
    otherRepositories: projectRepositories(project).slice(1).join("\n"),
  });
  const activeMembers = liveProject
    ? allAgents.filter((a) => !a.revokedAt && liveProject.memberAgentIds?.includes(a.id) && !liveProject.removedAgentIds?.includes(a.id))
    : [];
  const removedMembers = liveProject ? allAgents.filter((a) => !a.revokedAt && liveProject.removedAgentIds?.includes(a.id)) : [];
  const addable = liveProject
    ? agents.filter((a) => !a.parentAgentId && !liveProject.memberAgentIds?.includes(a.id))
    : [];
  const [badRepository, setBadRepository] = useState(false);
  const [rulesFullscreen, setRulesFullscreen] = useState(false);
  const [rulesHistoryOpen, setRulesHistoryOpen] = useState(false);
  const set = (part: Partial<typeof draft>) => setDraft((d) => ({ ...d, ...part }));

  const shown = useShown();
  useEffect(() => {
    if (!rulesFullscreen || !shown) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      setRulesFullscreen(false);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [rulesFullscreen, shown]);

  const hasGithubRepos = !!(githubRepos.data?.token && githubRepos.data.repos.length > 0);

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        const { repository, otherRepositories, ...fields } = draft;
        const repositories = [repository, ...otherRepositories.split("\n")].map((value) => value.trim()).filter(Boolean);
        const keys = repositories.map(repositoryKey);
        const known = repositories.length <= 20 && repositories.every((value) => value.length <= 500) && keys.every(Boolean) && new Set(keys).size === keys.length;
        setBadRepository(!known);
        if (!known) return;
        save.mutate(
          {
            path: project ? `/projects/${project.id}` : "/projects",
            method: project ? "PATCH" : "POST",
            body: { ...fields, name, ...(JSON.stringify(projectRepositories(project)) === JSON.stringify(repositories) ? {} : { repositories }) },
          },
          { onSuccess: ({ project: saved }) => onSaved(saved) },
        );
      }}
      className="flex min-h-0 flex-1 flex-col"
      data-project-form
    >
      <Pane onClose={onClose}>
        <div className="shrink-0 border-b border-line py-4 pr-14 pl-4 md:pr-16 md:pl-8">
          <fieldset disabled={!canEdit} className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
            <div className="flex min-w-44 flex-1 items-center gap-3">
              <label
                className="relative flex size-9 shrink-0 items-center justify-center rounded-lg hover:bg-fill focus-within:ring-2 focus-within:ring-accent"
                title={t("button.color")}
              >
                <Folder size={24} style={{ color: projectColor(project?.id ?? "", draft.color) }} fill="currentColor" fillOpacity={0.15} />
                <input
                  type="color"
                  aria-label={t("button.color")}
                  className="absolute inset-0 size-full cursor-pointer opacity-0"
                  value={projectColor(project?.id ?? "", draft.color)}
                  onChange={(e) => set({ color: e.target.value })}
                />
              </label>
              <input
                data-focus-first
                value={name}
                maxLength={120}
                onChange={(e) => setName(e.target.value)}
                placeholder={t("agents.connect.name")}
                aria-label={t("agents.connect.name")}
                className="w-full min-w-0 flex-1 bg-transparent text-xl font-semibold tracking-tight outline-none placeholder:text-dim/50"
                data-project-name
              />
            </div>
            {draft.color && (
              <Button type="button" small variant="plain" onClick={() => set({ color: null })}>
                {t("button.color.default")}
              </Button>
            )}
            {children}
          </fieldset>
        </div>

        <div className="ag-scroll flex min-h-0 min-w-0 flex-1 flex-col gap-4 overflow-y-auto overscroll-contain px-4 py-4 md:px-8 md:py-6">
          <fieldset
            disabled={!canEdit}
            className="flex min-h-0 min-w-0 flex-none flex-col gap-6 md:grid md:flex-1 md:grid-cols-1 md:grid-cols-[minmax(0,1fr)_minmax(0,1.5fr)] md:grid-rows-[minmax(0,1fr)]"
          >
            <PageTree className="max-md:order-last max-md:h-56 max-md:shrink-0" value={draft.pageIds} onChange={(pageIds) => set({ pageIds })} />
            <div
              className="ag-scroll -m-1 flex min-h-0 min-w-0 flex-col gap-5 p-1 max-md:shrink-0 md:overflow-y-auto md:overscroll-contain"
              data-project-settings
            >
              <Section
                title={t("agents.project.repository")}
                aside={
                  hasGithubRepos ? (
                    <div className="flex min-w-0 max-w-full items-center gap-1.5">
                      <button type="button" disabled={!canEdit} aria-expanded={showRepos}
                        className="h-9 truncate rounded-lg bg-fill px-3 text-sm text-ink hover:bg-fill-hover focus-visible:ring-2 focus-visible:ring-accent"
                        onClick={() => setShowRepos(!showRepos)}>{t("github.mine")}</button>
                      <button
                        type="button"
                        disabled={!canEdit || refreshingRepos}
                        onClick={() => void refreshGithubRepos()}
                        aria-label={t("github.reload")}
                        title={t("github.reload")}
                        className="flex size-8 shrink-0 items-center justify-center rounded-lg text-dim transition-colors outline-none hover:bg-fill hover:text-ink focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50"
                      >
                        <RefreshCw size={14} className={refreshingRepos ? "animate-spin motion-reduce:animate-none" : ""} aria-hidden />
                      </button>
                    </div>
                  ) : githubRepos.isLoading ? (
                    <span className="inline-flex h-8 items-center gap-1.5 rounded-full bg-fill px-3 text-xs text-dim">
                      <Loader2 size={12} className="shrink-0 animate-spin motion-reduce:animate-none" aria-hidden />
                      {t("github.mine")}
                    </span>
                  ) : undefined
                }
              >
                {showRepos && hasGithubRepos && (
                  <div className="min-w-0 rounded-xl border border-line p-2" onKeyDown={(e) => {
                    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setShowRepos(false); }
                  }}>
                    <PickerList search label={t("github.mine")} chosen={[draft.repository, ...draft.otherRepositories.split("\n")]}
                        options={githubRepos.data!.repos.map((r) => ({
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
                      onPick={(repository) => {
                        invalidateCheck();
                        setBadRepository(false);
                        if (!draft.repository) set({ repository });
                        else if (repositoryKey(repository) !== repositoryKey(draft.repository) &&
                          !draft.otherRepositories.split("\n").some((value) => repositoryKey(value) === repositoryKey(repository))) {
                          set({ otherRepositories: [draft.otherRepositories, repository].filter(Boolean).join("\n") });
                        }
                        setShowRepos(false);
                      }}
                    />
                  </div>
                )}
                <div className="flex min-w-0 items-center gap-2.5 rounded-xl bg-fill px-3.5 focus-within:ring-2 focus-within:ring-accent">
                  <GitBranch size={15} className="shrink-0 text-dim" />
                  <input
                    value={draft.repository}
                    maxLength={500}
                    onChange={(e) => {
                      setBadRepository(false);
                      invalidateCheck();
                      set({ repository: e.target.value });
                    }}
                    placeholder="owner/name or https://github.com/owner/name"
                    aria-label={t("agents.project.repository")}
                    aria-invalid={badRepository || undefined}
                    className="w-full min-w-0 bg-transparent py-2.5 text-sm outline-none placeholder:text-dim"
                    data-project-repository
                  />
                  {draft.repository.trim() && (
                    <button
                      type="button"
                      disabled={checkingRepo}
                      onClick={(e) => {
                        e.preventDefault();
                        void checkRepositoryAccess(draft.repository);
                      }}
                      className="inline-flex h-7 w-24 shrink-0 items-center justify-center gap-1 rounded-lg bg-card px-2.5 text-xs font-medium text-ink ring-1 ring-line transition-colors outline-none hover:bg-fill-hover focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50"
                      data-repo-check
                    >
                      {checkingRepo && <Loader2 size={12} className="shrink-0 animate-spin motion-reduce:animate-none" aria-hidden />}
                      <span className="truncate">{t(checkingRepo ? "github.checking" : "github.check")}</span>
                    </button>
                  )}
                </div>
                <div className="h-9 min-w-0 overflow-y-auto" role="status">
                  {repoCheck && (
                    <p
                      className={`mt-1.5 flex items-center gap-1.5 text-xs ${repoCheck.ok ? "text-good" : "text-bad"}`}
                      data-repo-check-result={repoCheck.ok ? "ok" : "error"}
                    >
                      {repoCheck.ok ? (
                        <>
                          <CheckCircle2 size={13} className="shrink-0" aria-hidden />
                          <span className="min-w-0 [overflow-wrap:anywhere]">
                            {t("github.reachable", {
                              name: repoCheck.name,
                              visibility: t(repoCheck.private ? "github.private" : "github.public"),
                              access: t(repoCheck.canPush ? "github.canPush" : "github.readOnly"),
                            })}
                          </span>
                        </>
                      ) : (
                        <>
                          <AlertCircle size={13} className="shrink-0" aria-hidden />
                          <span className="min-w-0 [overflow-wrap:anywhere]">
                            {t(`github.error.${repoCheck.code}` as Parameters<typeof t>[0]) !== `github.error.${repoCheck.code}`
                              ? t(`github.error.${repoCheck.code}` as Parameters<typeof t>[0])
                              : repoCheck.message}
                          </span>
                        </>
                      )}
                    </p>
                  )}
                </div>
                <textarea
                  rows={3}
                  value={draft.otherRepositories}
                  aria-label={t("agents.project.otherRepositories")}
                  placeholder={t("agents.project.otherRepositories")}
                  aria-invalid={badRepository || undefined}
                  onChange={(e) => { setBadRepository(false); set({ otherRepositories: e.target.value }); }}
                  className="h-20 w-full min-w-0 resize-none rounded-lg bg-fill px-3 py-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-accent"
                />
                {badRepository && (
                  <p role="alert" className="mt-1.5 text-sm text-bad">
                    {t("agents.project.badRepository")}
                  </p>
                )}
              </Section>

              <div className="flex min-h-0 flex-1 flex-col">
                <div className="mb-2 flex h-9 items-center justify-between gap-2">
                  <label htmlFor="project-rules-input" className="text-sm font-semibold text-ink">
                    {t("agents.project.rules")}
                  </label>
                  <div className="flex items-center gap-1">
                    {liveProject && (
                      <button
                        type="button"
                        onClick={() => setRulesHistoryOpen(true)}
                        className="inline-flex h-9 shrink-0 items-center gap-1 rounded-lg px-2 text-xs font-medium text-dim transition-colors outline-none hover:bg-fill hover:text-ink focus-visible:ring-2 focus-visible:ring-accent"
                        title={t("agents.rules.history")}
                        data-project-rules-history
                      >
                        <History size={13} aria-hidden />
                        <span className="max-md:sr-only">{t("agents.rules.history")}</span>
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => setRulesFullscreen(true)}
                      className="inline-flex h-9 shrink-0 items-center gap-1 rounded-lg px-2 text-xs font-medium text-dim transition-colors outline-none hover:bg-fill hover:text-ink focus-visible:ring-2 focus-visible:ring-accent"
                      title={t("agents.editor.expand")}
                      data-project-rules-expand
                    >
                      <Maximize2 size={13} aria-hidden />
                      <span className="max-md:sr-only">{t("agents.editor.expand")}</span>
                    </button>
                  </div>
                </div>
                <textarea
                  id="project-rules-input"
                  value={draft.rules}
                  maxLength={AGENT_MAX_BODY_CHARS}
                  onChange={(e) => set({ rules: e.target.value })}
                  placeholder={t("agents.rules.placeholder")}
                  className={`${areaClass} h-64 min-h-64 resize-none md:flex-1 overflow-y-auto overscroll-contain`}
                  data-project-rules
                />
              </div>
              <div className="flex h-11 items-center" title={t("agents.task.noReviewOn")} data-project-skip-review>
                <Switch checked={draft.skipReview} onChange={(skipReview) => set({ skipReview })} label={t("agents.task.noReview")} disabled={!canEdit} />
              </div>
              {liveProject && (
                <Section
                  title={t("agents.project.members")}
                  aside={
                    canEdit ? (
                      <Picker
                        pill
                        disabled={!addable.length || memberAct.isPending}
                        label={t("agents.project.addMember")}
                        placeholder={t("agents.project.addMember")}
                        options={addable.map((a) => ({
                          value: a.id,
                          label: a.name,
                          icon: <AgentMark kind={a.kind} size={16} agent={a} />,
                          hint: agentState(a),
                        }))}
                        value=""
                        onChange={([id]) => id && memberAct.mutate({ path: `/projects/${liveProject.id}/members/${id}`, method: "PUT" })}
                      />
                    ) : undefined
                  }
                >
                  <div className="space-y-2" data-project-members>
                    {activeMembers.length > 0 && (
                      <ul className="divide-y divide-line overflow-hidden rounded-xl border border-line bg-canvas">
                        {activeMembers.map((a) => (
                          <li key={a.id} className="flex h-14 items-center gap-3 px-3 text-sm">
                            <AgentMark kind={a.kind} size={18} agent={a} />
                            <button
                              type="button"
                              onClick={() => {
                                onClose();
                                openAgent(a.identityId, liveProject.id);
                              }}
                              className="min-w-0 flex-1 rounded-lg text-left outline-none hover:text-link focus-visible:ring-2 focus-visible:ring-accent"
                              title={a.name}
                            >
                              <span className="block truncate font-medium">{a.name}</span>
                              <span className="block truncate text-xs text-dim" title={agentState(a)}>
                                {agentState(a)}
                              </span>
                            </button>
                            {canEdit && (
                              <IconButton
                                label={t("agents.project.removeMember")}
                                className="size-8 shrink-0 rounded-lg"
                                disabled={memberAct.isPending}
                                onClick={async () => {
                                  if (!(await ask(t("agents.project.confirmRemoveMember", { name: a.name, project: liveProject.name })))) return;
                                  memberAct.mutate({ path: `/projects/${liveProject.id}/members/${a.id}`, method: "DELETE" });
                                }}
                                data-remove-member={a.name}
                              >
                                <UserMinus size={16} />
                              </IconButton>
                            )}
                          </li>
                        ))}
                      </ul>
                    )}
                    {removedMembers.length > 0 && (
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
                </Section>
              )}
            </div>
          </fieldset>
          {project && canManage && (
            <div className="flex shrink-0 items-center justify-center gap-2 border-t border-line pt-3">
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
            </div>
          )}
          <ErrorText error={save.error ?? remove.error ?? memberAct.error} />
        </div>

        <PaneFoot>
          <span className="flex-1" />
          <div className="flex items-center gap-2">
            <Button type="button" variant="plain" onClick={onClose}>
              {t("common.cancel")}
            </Button>
            {canEdit && (
              <Button type="submit" disabled={!name.trim() || save.isPending}>
                {project ? t("common.save") : t("common.create")}
              </Button>
            )}
          </div>
        </PaneFoot>

        {rulesHistoryOpen && liveProject && (
          <div
            className="fixed inset-0 z-50 flex flex-col bg-card"
            role="dialog"
            aria-modal="true"
            aria-label={t("agents.rules.history")}
            data-project-rules-history-panel
          >
            <div className="flex h-14 shrink-0 items-center justify-between gap-3 border-b border-line px-4 md:px-6">
              <div className="flex min-w-0 items-center gap-2">
                <History size={16} className="shrink-0 text-dim" aria-hidden />
                <span className="truncate text-base font-semibold text-ink">{t("agents.rules.history")}</span>
                {name.trim() && <span className="truncate text-xs text-dim">{name}</span>}
              </div>
              <Button type="button" small variant="plain" onClick={() => setRulesHistoryOpen(false)}>
                <Minimize2 size={14} aria-hidden />
                <span>{t("agents.less")}</span>
              </Button>
            </div>
            <div className="flex min-h-0 flex-1 flex-col p-4 md:p-6">
              <RulesHistoryView
                spaceId={spaceId}
                scope="project"
                projectId={liveProject.id}
                canEdit={canEdit}
                onRestored={(snap) => {
                  set({ rules: snap.rules });
                  setRulesHistoryOpen(false);
                }}
              />
            </div>
          </div>
        )}

        {rulesFullscreen && (
          <div
            className="fixed inset-0 z-50 flex flex-col bg-card"
            role="dialog"
            aria-modal="true"
            aria-label={t("agents.project.rules")}
            data-project-rules-fullscreen
          >
            <div className="flex h-14 shrink-0 items-center justify-between gap-3 border-b border-line px-4 md:px-6">
              <div className="flex min-w-0 items-center gap-2">
                <span className="truncate text-base font-semibold text-ink">{t("agents.project.rules")}</span>
                {name.trim() && <span className="truncate text-xs text-dim">{name}</span>}
              </div>
              <Button type="button" small variant="plain" onClick={() => setRulesFullscreen(false)} data-project-rules-collapse>
                <Minimize2 size={14} aria-hidden />
                <span>{t("agents.less")}</span>
              </Button>
            </div>
            <div className="flex min-h-0 flex-1 flex-col p-4 md:p-6">
              <textarea
                autoFocus
                disabled={!canEdit}
                value={draft.rules}
                maxLength={AGENT_MAX_BODY_CHARS}
                onChange={(e) => set({ rules: e.target.value })}
                placeholder={t("agents.rules.placeholder")}
                aria-label={t("agents.project.rules")}
                className={`${areaClass} min-h-0 flex-1 resize-none overflow-y-auto overscroll-contain leading-relaxed`}
                data-project-rules-fullscreen-input
              />
            </div>
          </div>
        )}
      </Pane>
    </form>
  );
}
