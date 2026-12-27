import { useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { AlertTriangle, ArrowLeft, Check, CheckCircle2, Circle, ExternalLink, FileText } from "lucide-react";
import { t, type AgentTaskInfo } from "@nootion/shared";
import { Button, ErrorText } from "../components/ui";
import { ask } from "../lib/confirm";
import { useWorkspacePages } from "../lib/queries";
import { pageTitle } from "../lib/tree";
import { blockedText, criteriaOf, STEPS, stepStates, useAgentAction, useAgentSpace } from "./data";
import { Ago, inputClass, RichText, StatusText } from "./parts";
import { AgentPicker, PagesPicker, PriorityPicker, TasksPicker } from "./pickers";
import { Timeline } from "./Timeline";

const heading = "mb-1.5 text-sm font-semibold";

export function TaskView({ task }: { task: AgentTaskInfo }) {
  const { spaceId, canEdit, openTask, tasks } = useAgentSpace();
  const [editing, setEditing] = useState(false);
  const patch = useAgentAction(spaceId);
  const update = (body: Record<string, unknown>) => patch.mutate({ path: `/tasks/${task.id}`, method: "PATCH", body });
  const parent = task.parentTaskId ? tasks.find((x) => x.id === task.parentTaskId) : undefined;
  const criteria = criteriaOf(task.acceptanceCriteria);
  const closed = task.status === "done" || task.status === "cancelled";

  return (
    <div className="flex min-h-full flex-col" data-agent-task-view={task.id}>
      <div className="border-b border-neutral-200 px-4 pt-4 pb-5 md:px-6 dark:border-neutral-800">
        <button type="button" onClick={() => openTask(null)} className="mb-2 inline-flex items-center gap-1.5 text-sm text-neutral-500 md:hidden">
          <ArrowLeft size={15} /> {t("agents.back")}
        </button>
        {parent && (
          <button type="button" onClick={() => openTask(parent.id)} className="mb-1 block max-w-full truncate text-sm text-neutral-500 hover:underline">
            {parent.title}
          </button>
        )}
        <div className="flex flex-wrap items-start gap-x-4 gap-y-2">
          <h2 className="min-w-60 flex-1 text-xl font-semibold text-balance [overflow-wrap:anywhere]">{task.title}</h2>
          {canEdit && !editing && <TaskActions task={task} onEdit={() => setEditing(true)} />}
        </div>
        <Track task={task} />
        <ErrorText error={patch.error} />
        {task.blockedReason && (task.status === "blocked" || task.status === "failed") && (
          <div className="mt-4 flex items-start gap-2 rounded-md bg-red-50 px-3 py-2 text-red-800 dark:bg-red-950/50 dark:text-red-200" data-blocked-reason>
            <AlertTriangle size={16} className="mt-0.5 shrink-0" />
            <RichText text={blockedText(task.blockedReason)} className="min-w-0 flex-1" />
          </div>
        )}
      </div>

      <div className="flex flex-1 flex-col lg:flex-row">
        <div className="min-w-0 flex-1 space-y-6 px-4 pt-5 md:px-6">
          {editing ? (
            <EditTask task={task} onClose={() => setEditing(false)} />
          ) : (
            <>
              {task.description && <RichText text={task.description} />}
              {criteria.length > 0 && (
                <section>
                  <h3 className={heading}>{t("agents.task.acceptance")}</h3>
                  <ul className="space-y-1.5">
                    {criteria.map((line, i) => (
                      <li key={i} className="flex gap-2">
                        {task.status === "done" ? (
                          <CheckCircle2 size={16} className="mt-0.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                        ) : (
                          <Circle size={16} className="mt-0.5 shrink-0 text-neutral-400" />
                        )}
                        <RichText text={line} className="min-w-0 flex-1" />
                      </li>
                    ))}
                  </ul>
                </section>
              )}
              {(task.resultSummary || task.testResult) && (
                <section>
                  <h3 className={heading}>{t("agents.task.result")}</h3>
                  {task.resultSummary && <RichText text={task.resultSummary} />}
                  {task.testResult && (
                    <RichText text={`${t("agents.task.testResult")}: ${task.testResult}`} className="mt-1 text-neutral-600 dark:text-neutral-400" />
                  )}
                </section>
              )}
            </>
          )}
          <section className="border-t border-neutral-200 pt-5 dark:border-neutral-800">
            <Timeline key={task.id} taskId={task.id} />
          </section>
        </div>
        <aside className="shrink-0 border-neutral-200 px-4 py-5 max-lg:order-first max-lg:border-b md:px-6 lg:w-72 lg:border-l xl:w-80 dark:border-neutral-800">
          <dl className="grid grid-cols-[5.5rem_minmax(0,1fr)] items-start gap-x-2 gap-y-1.5 text-sm">
            <Row label={t("agents.task.assignee")}>
              <AgentPicker
                bare
                className="w-full"
                disabled={!canEdit || closed}
                label={t("agents.task.assignee")}
                none={t("agents.task.unassigned")}
                value={task.assigneeAgentId}
                onChange={(id) => update({ assigneeAgentId: id })}
              />
            </Row>
            <Row label={t("agents.task.reviewer")}>
              <AgentPicker
                bare
                className="w-full"
                disabled={!canEdit || closed}
                label={t("agents.task.reviewer")}
                none={t("agents.task.anyReviewer")}
                value={task.reviewerAgentId}
                onChange={(id) => update({ reviewerAgentId: id })}
              />
            </Row>
            <Row label={t("agents.task.priority")}>
              <PriorityPicker bare className="w-full" disabled={!canEdit || closed} value={task.priority} onChange={(priority) => update({ priority })} />
            </Row>
            <Row label={t("agents.task.attempts")}>
              <Value>
                {task.attemptCount} / {task.maxAttempts}
              </Value>
            </Row>
            {(task.tokensUsed > 0 || task.costCentsUsed > 0) && (
              <Row label={t("agents.task.usage")}>
                <Value>{usageText(task.tokensUsed, task.costCentsUsed)}</Value>
              </Row>
            )}
            {task.branch && (
              <Row label={t("agents.task.branch")}>
                <Value>
                  <code className="text-[13px] break-all">{task.branch}</code>
                </Value>
              </Row>
            )}
            {task.prUrl && /^https?:/.test(task.prUrl) && (
              <Row label={t("agents.task.prUrl")}>
                <Value>
                  <a
                    href={task.prUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex max-w-full items-center gap-1 text-blue-600 hover:underline dark:text-blue-400"
                  >
                    <span className="truncate">{task.prUrl.replace(/^https?:\/\/(www\.)?(github\.com\/)?/, "")}</span>
                    <ExternalLink size={13} className="shrink-0" />
                  </a>
                </Value>
              </Row>
            )}
            {task.requiredCapabilities.length > 0 && (
              <Row label={t("agents.task.capabilities")}>
                <Value>{task.requiredCapabilities.join(", ")}</Value>
              </Row>
            )}
            {task.pendingHandoffToName && (
              <Row label={t("agents.task.handoffNote")}>
                <Value>→ {task.pendingHandoffToName}</Value>
              </Row>
            )}
          </dl>
          <TaskLinks task={task} />
        </aside>
      </div>
    </div>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="py-1 text-neutral-500">{label}</dt>
      <dd className="min-w-0">{children}</dd>
    </>
  );
}

const Value = ({ children }: { children: ReactNode }) => <span className="block py-1">{children}</span>;

export const usageText = (tokens: number, cents: number) =>
  [`${tokens.toLocaleString()} tokens`, cents > 0 ? `$${(cents / 100).toFixed(2)}` : ""].filter(Boolean).join(" · ");

/** The tasks before and under this one, and the pages it is about. */
function TaskLinks({ task }: { task: AgentTaskInfo }) {
  const { spaceId, tasks, openTask } = useAgentSpace();
  const pages = useWorkspacePages(spaceId);
  const before = tasks.filter((x) => task.dependsOn.includes(x.id));
  const under = tasks.filter((x) => x.parentTaskId === task.id);
  const linked = (pages.data ?? []).filter((p) => task.relatedPageIds.includes(p.id));
  const list = (title: string, items: AgentTaskInfo[]) =>
    items.length > 0 && (
      <section className="mt-5">
        <h3 className="mb-1 text-sm text-neutral-500">{title}</h3>
        {items.map((x) => (
          <button
            key={x.id}
            type="button"
            onClick={() => openTask(x.id)}
            className="-mx-2 flex w-[calc(100%+1rem)] items-center gap-2 rounded-md px-2 py-1 text-left text-sm hover:bg-neutral-100 dark:hover:bg-neutral-800"
          >
            <span className="min-w-0 flex-1 truncate">{x.title}</span>
            <StatusText status={x.status} className="text-xs" />
          </button>
        ))}
      </section>
    );
  return (
    <>
      {list(t("agents.task.dependsOn"), before)}
      {list(t("agents.task.subtasks"), under)}
      {linked.length > 0 && (
        <section className="mt-5">
          <h3 className="mb-1 text-sm text-neutral-500">{t("agents.task.relatedPages")}</h3>
          {linked.map((p) => (
            <Link
              key={p.id}
              to={`/page/${p.id}`}
              className="-mx-2 flex items-center gap-2 rounded-md px-2 py-1 text-sm hover:bg-neutral-100 dark:hover:bg-neutral-800"
            >
              <FileText size={14} className="shrink-0 text-neutral-400" />
              <span className="truncate">{pageTitle(p.title)}</span>
            </Link>
          ))}
        </section>
      )}
    </>
  );
}

const DOT = {
  past: "bg-emerald-500 text-white",
  current: "bg-blue-600 text-white",
  problem: "bg-red-600 text-white",
  next: "border border-neutral-300 bg-white text-neutral-400 dark:border-neutral-600 dark:bg-neutral-900",
};

/** The way of the task from its creation to its end, with who did each step. */
function Track({ task }: { task: AgentTaskInfo }) {
  const states = stepStates(task);
  const who = [
    task.createdByName,
    task.assigneeName,
    task.status === "in_progress" && task.progressPercent !== null ? `${task.progressPercent}%` : null,
    task.reviewerName,
    null,
  ];
  const when = [task.createdAt, task.claimedAt, null, null, task.finishedAt];
  const status = t(`agents.status.${task.status}`);
  return (
    <ol className="mt-5 flex" aria-label={status}>
      {STEPS.map((step, i) => {
        const state = states[i]!;
        const here = state === "current" || state === "problem";
        // The end of the way says how it ended.
        const label = here || (step === "done" && task.status === "cancelled") ? status : t(`agents.step.${step}`);
        return (
          <li key={step} className="min-w-0 flex-1 last:flex-none last:pr-2" aria-current={here ? "step" : undefined} data-step={state}>
            <div className="flex items-center">
              <span className={`flex size-6 shrink-0 items-center justify-center rounded-full text-xs font-semibold ${DOT[state]}`}>
                {state === "past" ? <Check size={14} strokeWidth={3} /> : state === "problem" ? "!" : i + 1}
              </span>
              {i < STEPS.length - 1 && (
                <span className={`mx-2 h-0.5 flex-1 rounded-full ${state === "past" ? "bg-emerald-500" : "bg-neutral-200 dark:bg-neutral-700"}`} />
              )}
            </div>
            <div className="mt-1.5 pr-2 text-sm">
              <div className={`truncate ${here ? "font-semibold" : state === "next" ? "text-neutral-500" : ""}`}>{label}</div>
              <div className="truncate text-xs text-neutral-500 max-sm:hidden">
                {state !== "next" && who[i]}
                {state !== "next" && who[i] && when[i] && " · "}
                {state !== "next" && when[i] && <Ago at={when[i]!} />}
              </div>
            </div>
          </li>
        );
      })}
    </ol>
  );
}

/** What can be done with a task where it stands: the next step first. */
function TaskActions({ task, onEdit }: { task: AgentTaskInfo; onEdit: () => void }) {
  const { spaceId } = useAgentSpace();
  const act = useAgentAction(spaceId);
  const [changes, setChanges] = useState<string | null>(null);
  const setStatus = (status: string) => act.mutate({ path: `/tasks/${task.id}`, method: "PATCH", body: { status } });
  const review = (verdict: "approve" | "request_changes", comment: string) =>
    act.mutate({ path: `/tasks/${task.id}/review`, body: { verdict, comment } }, { onSuccess: () => setChanges(null) });
  const closed = task.status === "done" || task.status === "cancelled";

  return (
    <div className="flex flex-col gap-2 max-sm:w-full" data-task-actions>
      <div className="flex flex-wrap items-center gap-2 sm:justify-end">
        {!closed && (
          <Button
            variant="ghost"
            className="text-neutral-500"
            onClick={async () => {
              if (await ask(t("agents.task.confirmCancel", { title: task.title }))) setStatus("cancelled");
            }}
            data-task-cancel
          >
            {t(task.status === "proposed" ? "agents.task.reject" : "agents.task.cancel")}
          </Button>
        )}
        <Button variant="ghost" onClick={onEdit} data-task-edit>
          {t("agents.task.edit")}
        </Button>
        {task.status === "proposed" && (
          <Button onClick={() => setStatus("todo")} disabled={act.isPending} data-task-approve>
            {t("agents.task.approve")}
          </Button>
        )}
        {task.status === "in_review" && changes === null && (
          <>
            <Button variant="ghost" className="bg-neutral-100 dark:bg-neutral-800" onClick={() => setChanges("")} data-task-send-back>
              {t("agents.task.requestChanges")}
            </Button>
            <Button onClick={() => review("approve", t("agents.task.accept"))} disabled={act.isPending} data-task-accept>
              {t("agents.task.accept")}
            </Button>
          </>
        )}
        {task.status === "blocked" && (
          <Button onClick={() => act.mutate({ path: `/tasks/${task.id}/unblock` })} disabled={act.isPending} data-task-unblock>
            {t("agents.task.unblock")}
          </Button>
        )}
        {task.status === "failed" && (
          <Button onClick={() => setStatus("todo")} disabled={act.isPending} data-task-retry>
            {t("agents.task.retry")}
          </Button>
        )}
        {closed && (
          <Button variant="ghost" onClick={() => setStatus("todo")} disabled={act.isPending} data-task-reopen>
            {t("agents.task.reopen")}
          </Button>
        )}
      </div>
      {changes !== null && task.status === "in_review" && (
        <form
          className="flex w-full flex-col gap-2 sm:w-96"
          onSubmit={(e) => {
            e.preventDefault();
            if (changes.trim()) review("request_changes", changes.trim());
          }}
        >
          <textarea
            autoFocus
            rows={3}
            value={changes}
            onChange={(e) => setChanges(e.target.value)}
            placeholder={t("agents.task.changesNeeded")}
            aria-label={t("agents.task.changesNeeded")}
            className={inputClass}
          />
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" onClick={() => setChanges(null)}>
              {t("common.cancel")}
            </Button>
            <Button type="submit" disabled={!changes.trim() || act.isPending}>
              {t("agents.task.requestChanges")}
            </Button>
          </div>
        </form>
      )}
      <ErrorText error={act.error} />
    </div>
  );
}

function EditTask({ task, onClose }: { task: AgentTaskInfo; onClose: () => void }) {
  const { spaceId } = useAgentSpace();
  const save = useAgentAction(spaceId);
  const [draft, setDraft] = useState({
    title: task.title,
    description: task.description,
    acceptanceCriteria: task.acceptanceCriteria,
    dependsOn: task.dependsOn,
    relatedPageIds: task.relatedPageIds,
  });
  const set = (part: Partial<typeof draft>) => setDraft((d) => ({ ...d, ...part }));
  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate({ path: `/tasks/${task.id}`, method: "PATCH", body: draft }, { onSuccess: onClose });
      }}
      data-task-edit-form
    >
      <TaskFields draft={draft} set={set} />
      <div className="grid gap-4 sm:grid-cols-2">
        <Labelled label={t("agents.task.dependsOn")}>
          <TasksPicker
            label={t("agents.task.dependsOn")}
            except={task.id}
            className="w-full"
            value={draft.dependsOn}
            onChange={(dependsOn) => set({ dependsOn })}
          />
        </Labelled>
        <Labelled label={t("agents.task.relatedPages")}>
          <PagesPicker className="w-full" value={draft.relatedPageIds} onChange={(relatedPageIds) => set({ relatedPageIds })} />
        </Labelled>
      </div>
      <ErrorText error={save.error} />
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" onClick={onClose}>
          {t("common.cancel")}
        </Button>
        <Button type="submit" disabled={!draft.title.trim() || !draft.acceptanceCriteria.trim() || save.isPending}>
          {t("common.save")}
        </Button>
      </div>
    </form>
  );
}

export function Labelled({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <div className="mb-1 text-sm font-medium text-neutral-700 dark:text-neutral-300">{label}</div>
      {children}
    </div>
  );
}

interface TaskDraft {
  title: string;
  description: string;
  acceptanceCriteria: string;
}

/** The text of a task: what to do, and how one will know that it is done. */
export function TaskFields({ draft, set }: { draft: TaskDraft; set: (part: Partial<TaskDraft>) => void }) {
  return (
    <>
      <Labelled label={t("agents.task.title")}>
        <input
          value={draft.title}
          maxLength={300}
          onChange={(e) => set({ title: e.target.value })}
          aria-label={t("agents.task.title")}
          className={inputClass}
          data-task-title
        />
      </Labelled>
      <Labelled label={t("agents.task.description")}>
        <textarea
          rows={4}
          value={draft.description}
          onChange={(e) => set({ description: e.target.value })}
          aria-label={t("agents.task.description")}
          className={inputClass}
          data-task-description
        />
      </Labelled>
      <Labelled label={t("agents.task.acceptance")}>
        <textarea
          rows={3}
          value={draft.acceptanceCriteria}
          onChange={(e) => set({ acceptanceCriteria: e.target.value })}
          placeholder={t("agents.task.acceptance.hint")}
          aria-label={t("agents.task.acceptance")}
          className={inputClass}
          data-task-acceptance
        />
      </Labelled>
    </>
  );
}
