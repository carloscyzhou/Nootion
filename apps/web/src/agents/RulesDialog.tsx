import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CircleAlert, History, RotateCcw, ScrollText } from "lucide-react";
import {
  AGENT_MAX_BODY_CHARS,
  t,
  type AgentRuleScope,
  type AgentRuleVersionInfo,
  type AgentRulesSnapshot,
} from "@nootion/shared";
import { SkeletonLines } from "../components/Skeleton";
import { ErrorText, Modal } from "../components/ui";
import { api } from "../lib/api";
import { ask } from "../lib/confirm";
import { Badge } from "../ui/badge";
import { Crossfade } from "../ui/crossfade";
import { Empty } from "../ui/empty";
import { spacePath, useAgentBoard, useAgentChanges, type AgentChange } from "./data";
import { areaClass, Button, Picker, Segments } from "./parts";
import { Pane, PaneFoot } from "./Split";

/** A text kept by hand: the button that saves it is there once it was changed. */
export function useDraft(value: string | undefined, changesOf: (text: string) => AgentChange[]) {
  const save = useAgentChanges();
  const [changed, setChanged] = useState<string | null>(null);
  return {
    text: changed ?? value ?? "",
    dirty: changed !== null && changed !== (value ?? ""),
    pending: save.isPending,
    saved: save.isSuccess && changed === null,
    error: save.error,
    set: (text: string) => {
      setChanged(text);
      save.reset();
    },
    submit: () => changed !== null && save.mutate(changesOf(changed), { onSuccess: () => setChanged(null) }),
  };
}

function formatDateTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return new Intl.DateTimeFormat(undefined, { dateStyle: "short", timeStyle: "short" }).format(d);
}

/** Version history & rollback list shared by global rules and project rules. */
export function RulesHistoryView({
  spaceId,
  scope,
  projectId,
  canEdit,
  onRestored,
}: {
  spaceId: string;
  scope: AgentRuleScope;
  projectId?: string | null;
  canEdit: boolean;
  onRestored?: (snapshot: AgentRulesSnapshot) => void;
}) {
  const qc = useQueryClient();
  const [expanded, setExpanded] = useState<string | null>(null);
  const qs = new URLSearchParams({ scope, limit: "30" });
  if (scope === "project" && projectId) qs.set("projectId", projectId);

  const history = useQuery({
    queryKey: ["agents", spaceId, "rules-history", scope, projectId ?? ""],
    queryFn: () => api<{ versions: AgentRuleVersionInfo[]; total: number }>(spacePath(spaceId, `/rules/history?${qs.toString()}`)),
  });

  const restore = useMutation({
    mutationFn: (targetVersion: number) =>
      api<{ snapshot: AgentRulesSnapshot; change: AgentRuleVersionInfo }>(spacePath(spaceId, "/rules/restore"), {
        method: "POST",
        body: {
          scope,
          ...(scope === "project" && projectId ? { projectId } : {}),
          targetVersion,
          source: { kind: "web" },
          userConfirmed: true,
        },
      }),
    onSuccess: (res) => {
      void qc.invalidateQueries({ queryKey: ["agents"] });
      void history.refetch();
      onRestored?.(res.snapshot);
    },
  });

  const versions = history.data?.versions ?? [];

  if (history.isPending) {
    return (
      <Crossfade state="loading">
        <SkeletonLines count={4} className="p-4" />
      </Crossfade>
    );
  }
  if (history.isError) {
    return (
      <Crossfade state="error">
        <Empty
          icon={CircleAlert}
          title={t("agents.loadFailed")}
          text={history.error?.message}
          action={<Button onClick={() => void history.refetch()}>{t("connectors.retry")}</Button>}
        />
      </Crossfade>
    );
  }
  if (!versions.length) {
    return (
      <Crossfade state="empty">
        <Empty icon={History} title={t("agents.rules.historyEmpty")} />
      </Crossfade>
    );
  }

  return (
    <Crossfade state="ready">
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto overscroll-contain p-1">
        <ErrorText error={restore.error} />
        <ul className="divide-y divide-line overflow-hidden rounded-2xl border border-line bg-card">
          {versions.map((v) => {
            const open = expanded === v.id;
            const modeLabel = t(`agents.rules.mode.${v.mode}` as Parameters<typeof t>[0]);
            const sourceLabel = t(`agents.rules.source.${v.sourceKind}` as Parameters<typeof t>[0]);
            return (
              <li key={v.id} className="flex flex-col gap-2 px-4 py-3 text-sm" data-rule-version={v.version}>
                <div className="flex min-w-0 items-center gap-2">
                  <span className="shrink-0 font-semibold text-ink tabular-nums">v{v.version}</span>
                  <Badge variant={v.mode === "restore" ? "warn" : "neutral"}>{modeLabel}</Badge>
                  <Badge variant="neutral">{sourceLabel}</Badge>
                  <span className="min-w-0 flex-1 truncate text-xs text-dim" title={v.actorName}>
                    {v.actorName}
                  </span>
                  <span className="shrink-0 text-xs text-dim tabular-nums">{formatDateTime(v.createdAt)}</span>
                </div>
                {v.reason && (
                  <p className="line-clamp-2 text-xs text-dim [overflow-wrap:anywhere]" title={v.reason}>
                    {v.reason}
                  </p>
                )}
                <div className="flex flex-wrap items-center gap-2">
                  <Button type="button" small variant="plain" onClick={() => setExpanded(open ? null : v.id)}>
                    {open ? t("agents.rules.hideDiff") : t("agents.rules.showDiff")}
                  </Button>
                  {canEdit && (
                    <Button
                      type="button"
                      small
                      variant="plain"
                      disabled={restore.isPending}
                      onClick={async () => {
                        if (!(await ask(t("agents.rules.restoreConfirm", { version: String(v.version) })))) return;
                        restore.mutate(v.version);
                      }}
                      data-rule-restore={v.version}
                    >
                      <RotateCcw size={14} className="shrink-0" />
                      {t("agents.rules.restore")}
                    </Button>
                  )}
                </div>
                {open && (
                  <div className="grid grid-cols-1 gap-2 pt-1 sm:grid-cols-2">
                    <div className="min-w-0 rounded-xl border border-line bg-canvas p-3">
                      <div className="mb-1 h-4 text-xs font-medium text-dim tabular-nums">
                        {t("agents.rules.before")} {v.previousVersion ? `(v${v.previousVersion})` : ""}
                      </div>
                      <pre className="max-h-40 overflow-y-auto whitespace-pre-wrap font-sans text-xs text-dim [overflow-wrap:anywhere]">
                        {v.previousContent || "–"}
                      </pre>
                    </div>
                    <div className="min-w-0 rounded-xl border border-line bg-canvas p-3">
                      <div className="mb-1 h-4 text-xs font-medium text-ink tabular-nums">
                        {t("agents.rules.after")} (v{v.version})
                      </div>
                      <pre className="max-h-40 overflow-y-auto whitespace-pre-wrap font-sans text-xs text-ink [overflow-wrap:anywhere]">
                        {v.content || "–"}
                      </pre>
                    </div>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      </div>
    </Crossfade>
  );
}

/** Reads and edits this person's global rules and a project's rules from Nootion. */
export function RulesDialog({ onClose }: { onClose: () => void }) {
  const board = useAgentBoard();
  return (
    <Modal title={t("agents.rules.title")} onClose={onClose} flush="form">
      <Pane onClose={onClose}>
        <RulesForm spaces={board} />
      </Pane>
    </Modal>
  );
}

function RulesForm({ spaces }: { spaces: ReturnType<typeof useAgentBoard> }) {
  const qc = useQueryClient();
  const [tab, setTab] = useState<"edit" | "history">("edit");
  const [scope, setScope] = useState<AgentRuleScope>("global");
  const projects = spaces.flatMap((s) => s.projects.filter((p) => !p.archivedAt).map((p) => ({ ...p, spaceName: s.name })));
  const [projectKey, setProjectKey] = useState(() => (projects[0] ? `${projects[0].spaceId}:${projects[0].id}` : ""));
  const project = projects.find((p) => `${p.spaceId}:${p.id}` === projectKey) ?? projects[0];
  const primarySpace = spaces.find((s) => s.canEditRules) ?? spaces[0];
  const spaceId = scope === "project" ? (project?.spaceId ?? primarySpace?.spaceId) : primarySpace?.spaceId;
  const projectId = scope === "project" ? project?.id : undefined;
  const canQuery = Boolean(spaceId && (scope === "global" || projectId));

  const snapshot = useQuery({
    queryKey: ["agents", spaceId ?? "", "rules", scope, projectId ?? ""],
    queryFn: () => {
      const qs = new URLSearchParams({ scope });
      if (scope === "project" && projectId) qs.set("projectId", projectId);
      return api<AgentRulesSnapshot>(spacePath(spaceId!, `/rules?${qs.toString()}`));
    },
    enabled: canQuery,
  });

  const [changed, setChanged] = useState<string | null>(null);
  // The version the text was written on: news from elsewhere must not be overwritten unseen.
  const [base, setBase] = useState<number | undefined>();
  const save = useMutation({
    mutationFn: (text: string) =>
      api<{ snapshot: AgentRulesSnapshot }>(spacePath(spaceId!, "/rules"), {
        method: "POST",
        body: {
          scope,
          ...(scope === "project" && projectId ? { projectId } : {}),
          mode: "replace",
          content: text,
          expectedVersion: base ?? snapshot.data?.version,
          source: { kind: "web" },
        },
      }),
    onSuccess: () => {
      setChanged(null);
      void qc.invalidateQueries({ queryKey: ["agents"] });
      void snapshot.refetch();
    },
    // Told once that it changed meanwhile; saving again then goes over the newest.
    onError: async () => setBase((await snapshot.refetch()).data?.version),
  });

  const text = changed ?? snapshot.data?.rules ?? "";
  const dirty = changed !== null && changed !== (snapshot.data?.rules ?? "");
  const canEdit = Boolean(snapshot.data?.canEdit);
  const version = snapshot.data?.version ?? 1;

  const switchScope = async (next: AgentRuleScope) => {
    if (dirty && !(await ask(t("agents.rules.discard")))) return;
    setChanged(null);
    save.reset();
    setScope(next);
    setTab("edit");
  };

  return (
    <form
      className="flex min-h-0 flex-1 flex-col"
      onSubmit={(e) => {
        e.preventDefault();
        if (tab === "edit" && dirty && canEdit) save.mutate(text);
      }}
      data-agent-rules
    >
      <div className="flex min-h-0 flex-1 flex-col gap-4 px-4 pt-6 pb-4 md:gap-5 md:px-6 md:pt-6 md:pb-5">
        <div className="flex flex-wrap items-center justify-between gap-3 pr-10">
          <div className="flex min-w-0 items-center gap-2">
            <ScrollText size={16} className="shrink-0 text-dim" />
            <h2 className="min-w-0 truncate text-xl leading-tight font-semibold tracking-tight">{t("agents.rules.title")}</h2>
            <Badge variant="neutral">v{version}</Badge>
          </div>
          {spaceId && (
            <Segments
              label={t("agents.rules.title")}
              value={tab}
              onChange={(next) => setTab(next as "edit" | "history")}
              options={[
                { value: "edit", label: t("agents.rules.editTab"), data: "rules-edit" },
                { value: "history", label: t("agents.rules.history"), data: "rules-history" },
              ]}
            />
          )}
        </div>

        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Segments
            label={t("agents.rules.title")}
            value={scope}
            onChange={(next) => void switchScope(next as AgentRuleScope)}
            options={[
              { value: "global", label: t("agents.rules.scope.global"), data: "rules-scope-global" },
              { value: "project", label: t("agents.rules.scope.project"), data: "rules-scope-project" },
            ]}
          />
          {scope === "project" &&
            (projects.length ? (
              <div className="min-w-0 flex-1">
                <Picker
                  label={t("agents.rules.pickProject")}
                  value={project ? `${project.spaceId}:${project.id}` : ""}
                  onChange={async ([id]) => {
                    if (!id || id === projectKey) return;
                    if (dirty && !(await ask(t("agents.rules.discard")))) return;
                    setChanged(null);
                    save.reset();
                    setProjectKey(id);
                  }}
                  options={projects.map((p) => ({
                    value: `${p.spaceId}:${p.id}`,
                    label: spaces.length > 1 ? `${p.spaceName} / ${p.name}` : p.name,
                  }))}
                />
              </div>
            ) : (
              <span className="truncate text-sm text-dim">{t("agents.rules.noProjects")}</span>
            ))}
        </div>

        {tab === "edit" ? (
          snapshot.isPending && canQuery ? (
            <Crossfade state="loading">
              <SkeletonLines count={6} className="p-1" />
            </Crossfade>
          ) : snapshot.isError ? (
            <Crossfade state="error">
              <Empty
                icon={CircleAlert}
                title={t("agents.loadFailed")}
                text={snapshot.error?.message}
                action={<Button onClick={() => void snapshot.refetch()}>{t("connectors.retry")}</Button>}
              />
            </Crossfade>
          ) : scope === "project" && !project ? (
            <Crossfade state="empty">
              <Empty icon={ScrollText} title={t("agents.rules.noProjects")} />
            </Crossfade>
          ) : (
            <div className="flex min-h-0 flex-1 flex-col gap-2 p-1">
              <textarea
                data-focus-first
                value={text}
                disabled={!canEdit}
                maxLength={AGENT_MAX_BODY_CHARS}
                onChange={(e) => {
                  if (!dirty) setBase(snapshot.data?.version);
                  setChanged(e.target.value);
                  save.reset();
                }}
                onKeyDown={(e) => e.key === "Enter" && (e.metaKey || e.ctrlKey) && dirty && canEdit && save.mutate(text)}
                placeholder={t("agents.rules.placeholder")}
                aria-label={scope === "project" ? t("agents.project.rules") : t("agents.rules.label")}
                className={`${areaClass} min-h-40 flex-1 text-sm leading-relaxed md:min-h-72`}
                data-rules-text
              />
              <ErrorText error={save.error} />
            </div>
          )
        ) : spaceId && (scope === "global" || projectId) ? (
          <RulesHistoryView
            spaceId={spaceId}
            scope={scope}
            projectId={projectId}
            canEdit={canEdit}
            onRestored={() => {
              setChanged(null);
              void snapshot.refetch();
              setTab("edit");
            }}
          />
        ) : null}
      </div>

      <PaneFoot>
        <span className="text-xs text-dim tabular-nums">
          {text.length.toLocaleString()} / {AGENT_MAX_BODY_CHARS.toLocaleString()}
        </span>
        <span className="flex-1" />
        {tab === "edit" && save.isSuccess && !dirty && (
          <span className="mr-2 text-sm text-good" role="status">
            {t("agents.rules.saved")}
          </span>
        )}
        {tab === "edit" && canEdit && (
          <Button type="submit" disabled={save.isPending || !dirty}>
            {t("common.save")}
          </Button>
        )}
      </PaneFoot>
    </form>
  );
}
