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
import { common, spacePath, useAgentBoard, useAgentChanges, type AgentChange } from "./data";
import { areaClass, Button, Segments } from "./parts";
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

/** Single global ruleset shared across all spaces (project-specific rules live in each project's settings). */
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
  const [tab, setTab] = useState<"edit" | "history">("edit");
  const canEdit = spaces.some((s) => s.canEditRules);
  const primarySpace = spaces.find((s) => s.canEditRules) ?? spaces[0];
  const rules = common(spaces.map((s) => s.settings.rules)) ?? spaces.find((s) => s.settings.rules.trim())?.settings.rules ?? "";
  const version = primarySpace?.settings.rulesVersion ?? 1;
  const draft = useDraft(rules, (text) =>
    spaces.filter((s) => s.canEditRules).map((s) => ({ spaceId: s.spaceId, path: "/settings", method: "PUT", body: { rules: text } })),
  );

  return (
    <form
      className="flex min-h-0 flex-1 flex-col"
      onSubmit={(e) => {
        e.preventDefault();
        if (tab === "edit") draft.submit();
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
          {primarySpace && (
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

        {tab === "edit" ? (
          <div className="flex min-h-0 flex-1 flex-col gap-2 p-1">
            <textarea
              data-focus-first
              value={draft.text}
              disabled={!canEdit}
              maxLength={AGENT_MAX_BODY_CHARS}
              onChange={(e) => draft.set(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && (e.metaKey || e.ctrlKey) && draft.submit()}
              placeholder={t("agents.rules.placeholder")}
              aria-label={t("agents.rules.label")}
              className={`${areaClass} min-h-40 flex-1 text-sm leading-relaxed md:min-h-72`}
              data-rules-text
            />
            <ErrorText error={draft.error} />
          </div>
        ) : primarySpace ? (
          <RulesHistoryView
            spaceId={primarySpace.spaceId}
            scope="global"
            canEdit={canEdit}
            onRestored={() => setTab("edit")}
          />
        ) : null}
      </div>

      <PaneFoot>
        <span className="text-xs text-dim tabular-nums">
          {draft.text.length.toLocaleString()} / {AGENT_MAX_BODY_CHARS.toLocaleString()}
        </span>
        <span className="flex-1" />
        {tab === "edit" && draft.saved && (
          <span className="mr-2 text-sm text-good" role="status">
            {t("agents.rules.saved")}
          </span>
        )}
        {tab === "edit" && canEdit && (
          <Button type="submit" disabled={draft.pending || !draft.dirty}>
            {t("common.save")}
          </Button>
        )}
      </PaneFoot>
    </form>
  );
}
