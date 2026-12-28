import { useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { AlertTriangle, Check, CheckCircle2, ChevronDown, Circle, Clock, ExternalLink, FileText, HelpCircle, UserPlus, type LucideIcon } from "lucide-react";
import { t, type AgentTaskInfo } from "@nootion/shared";
import { Button, ErrorText } from "../components/ui";
import { ask } from "../lib/confirm";
import { useWorkspacePages } from "../lib/queries";
import { pageTitle } from "../lib/tree";
import { blockedText, criteriaOf, forPeople, isRounds, mayChange, STEPS, stepStates, useAgentAction, useAgentSpace } from "./data";
import { AttachButton, ChosenFiles, FileList, useFiles, type Files } from "./Files";
import { PageTree } from "./PageTree";
import { Ago, areaClass, clock, inputClass, RichText, StatusText, titleClass } from "./parts";
import { AgentPicker, AgentsPicker, PriorityPicker, ProjectPicker, TasksPicker } from "./pickers";
import { Section } from "./Split";
import { Timeline } from "./Timeline";

export function TaskView({ task }: { task: AgentTaskInfo }) {
  const space = useAgentSpace();
  const { spaceId, openTask, tasks, projects } = space;
  const canEdit = mayChange(space, task);
  const [editing, setEditing] = useState(false);
  // On a narrow screen the task's details fold away above its text.
  const [allShown, setAllShown] = useState(false);
  const patch = useAgentAction(spaceId);
  const update = (body: Record<string, unknown>) => patch.mutate({ path: `/tasks/${task.id}`, method: "PATCH", body });
  const parent = task.parentTaskId ? tasks.find((x) => x.id === task.parentTaskId) : undefined;
  const criteria = criteriaOf(task.acceptanceCriteria);
  const closed = task.status === "done" || task.status === "cancelled";
  const asked = closed ? null : task.openQuestion;
  // What was asked says it better.
  const waiting = task.status === "blocked" && task.waitsFor === "quota";
  const stopped = task.blockedReason && (task.status === "blocked" || task.status === "failed") && !(asked && task.waitsFor === "answer");

  return (
    <div className="flex min-h-full flex-col lg:h-full lg:min-h-0 lg:flex-row" data-agent-task-view={task.id}>
      <div className="flex min-w-0 flex-1 flex-col lg:overflow-y-auto" data-agents-scroll>
        <div className="flex-1 space-y-6 px-4 pt-6 md:px-8">
          <div>
            {parent && (
              <button type="button" onClick={() => openTask(parent.id)} className="mb-1 block max-w-full truncate text-sm text-neutral-500 hover:underline">
                {parent.title}
              </button>
            )}
            <div className="flex flex-wrap items-start gap-x-6 gap-y-3">
              {!editing && <h2 className="min-w-60 flex-1 text-2xl font-semibold text-balance [overflow-wrap:anywhere]">{task.title}</h2>}
              {canEdit && !editing && <TaskActions task={task} onEdit={() => setEditing(true)} />}
            </div>
            <ErrorText error={patch.error} />
          </div>
          <Invitations task={task} />
          {asked && <QuestionCard key={asked.id} task={task} asked={asked} />}
          {stopped && (
            <Notice tone={waiting ? "amber" : "red"} icon={waiting ? Clock : AlertTriangle} data={{ "data-blocked-reason": "" }}>
              <RichText
                text={[blockedText(task.blockedReason!), waiting && task.resumesAt && t("agents.quota.until", { time: clock(task.resumesAt) })]
                  .filter(Boolean)
                  .join(" · ")}
              />
            </Notice>
          )}
          {editing ? (
            <EditTask task={task} onClose={() => setEditing(false)} />
          ) : (
            <>
              {(task.description || task.files.length > 0) && (
                <div className="space-y-3">
                  {task.description && <RichText text={task.description} />}
                  <FileList files={task.files} />
                </div>
              )}
              {criteria.length > 0 && (
                <Section title={t("agents.task.acceptance")}>
                  <ul className="divide-y divide-neutral-200 rounded-xl border border-neutral-200 dark:divide-neutral-800 dark:border-neutral-800">
                    {criteria.map((line, i) => (
                      <li key={i} className="flex gap-3 px-4 py-2.5">
                        {task.status === "done" ? (
                          <CheckCircle2 size={17} className="mt-0.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                        ) : (
                          <Circle size={17} className="mt-0.5 shrink-0 text-neutral-300 dark:text-neutral-600" />
                        )}
                        <RichText text={line} className="min-w-0 flex-1" />
                      </li>
                    ))}
                  </ul>
                </Section>
              )}
              {(task.resultSummary || task.testResult || task.resultFiles.length > 0) && (
                <Section title={t("agents.task.result")}>
                  <div className="rounded-xl border border-neutral-200 px-4 py-3 dark:border-neutral-800">
                    {task.resultSummary && <RichText text={task.resultSummary} />}
                    {task.testResult && (
                      <RichText text={`${t("agents.task.testResult")}: ${task.testResult}`} className="mt-1 text-neutral-600 dark:text-neutral-400" />
                    )}
                    <FileList files={task.resultFiles} className={task.resultSummary || task.testResult ? "mt-3" : ""} />
                  </div>
                </Section>
              )}
            </>
          )}
          <Section title={t("agents.activity")}>
            <Timeline key={task.id} taskId={task.id} />
          </Section>
        </div>
      </div>
      <aside className="flex shrink-0 flex-col gap-6 border-neutral-200 bg-neutral-50/70 px-4 py-6 max-lg:order-first max-lg:border-b max-lg:py-3 md:px-6 lg:w-80 lg:overflow-y-auto lg:border-l xl:w-96 dark:border-neutral-800 dark:bg-neutral-950/30">
        <button
          type="button"
          onClick={() => setAllShown((x) => !x)}
          aria-expanded={allShown}
          className="flex w-full items-center gap-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-neutral-400/60 lg:hidden"
          data-task-details
        >
          <StatusText status={task.status} />
          <ChevronDown size={16} className={`ml-auto text-neutral-500 transition-transform ${allShown ? "rotate-180" : ""}`} />
        </button>
        <div className={allShown ? "" : "max-lg:hidden"}>
          <Track task={task} />
        </div>
        <div className={`border-t border-neutral-200 pt-5 dark:border-neutral-800 ${allShown ? "" : "max-lg:hidden"}`}>
          <dl className="grid grid-cols-[5.5rem_minmax(0,1fr)] items-start gap-x-2 gap-y-1.5 text-sm">
            {projects.length > 0 && (
              <Row label={t("agents.project")}>
                <ProjectPicker
                  bare
                  className="w-full"
                  disabled={!canEdit || closed}
                  value={task.project?.id ?? null}
                  onChange={(projectId) => update({ projectId })}
                />
              </Row>
            )}
            <Row label={t("agents.task.assignees")}>
              <AgentsPicker
                bare
                className="w-full"
                disabled={!canEdit || closed}
                projectId={task.project?.id ?? null}
                value={[...task.assigneeAgentIds, ...task.invited.map((i) => i.agentId)]}
                onChange={(assigneeAgentIds) => update({ assigneeAgentIds })}
              />
            </Row>
            <Row label={t("agents.task.reviewer")}>
              <AgentPicker
                bare
                className="w-full"
                disabled={!canEdit || closed}
                label={t("agents.task.reviewer")}
                none={t("agents.task.anyReviewer")}
                projectId={task.project?.id ?? null}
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
        </div>
      </aside>
    </div>
  );
}

const TONES = {
  red: ["border-red-200 bg-red-50 text-red-900 dark:border-red-900 dark:bg-red-950/40 dark:text-red-100", "text-red-600 dark:text-red-400"],
  amber: ["border-amber-200 bg-amber-50 text-amber-950 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-100", "text-amber-600 dark:text-amber-400"],
  blue: ["border-blue-200 bg-blue-50 text-blue-950 dark:border-blue-900 dark:bg-blue-950/40 dark:text-blue-100", "text-blue-600 dark:text-blue-400"],
} as const;

function Notice({
  tone,
  icon: Icon,
  center,
  data,
  children,
}: {
  tone: keyof typeof TONES;
  icon: LucideIcon;
  center?: boolean;
  data?: Record<string, string>;
  children: ReactNode;
}) {
  return (
    <div className={`flex gap-3 rounded-xl border px-4 py-3 ${center ? "items-center" : "items-start"} ${TONES[tone][0]}`} {...data}>
      <Icon size={18} className={`shrink-0 ${center ? "" : "mt-0.5"} ${TONES[tone][1]}`} />
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  );
}

/** Agents of other people offered this task: one's own to answer for, and those still waited for. */
function Invitations({ task }: { task: AgentTaskInfo }) {
  const { spaceId, userId } = useAgentSpace();
  const act = useAgentAction(spaceId);
  return task.invited.map((i) =>
    i.ownerUserId === userId ? (
      <Notice key={i.agentId} tone="blue" icon={UserPlus} center data={{ "data-invitation": i.name }}>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
          <span className="min-w-40 flex-1">{t("agents.invite.yours", { owner: task.ownerName ?? "", agent: i.name })}</span>
          <span className="flex gap-2">
            {[false, true].map((accept) => (
              <Button
                key={String(accept)}
                variant={accept ? "primary" : "ghost"}
                disabled={act.isPending}
                onClick={() => act.mutate({ path: `/tasks/${task.id}/invitation`, body: { agentId: i.agentId, accept } })}
                data-invitation-answer={accept ? "accept" : "decline"}
              >
                {t(accept ? "agents.invite.accept" : "agents.invite.decline")}
              </Button>
            ))}
          </span>
        </div>
        <ErrorText error={act.error} />
      </Notice>
    ) : (
      <Notice key={i.agentId} tone="amber" icon={UserPlus}>
        <span className="text-sm">{t("agents.invite.waiting", { owner: i.ownerName, agent: i.name })}</span>
      </Notice>
    ),
  );
}

/** What whoever works on the task asked, with its answers a click away. */
function QuestionCard({ task, asked }: { task: AgentTaskInfo; asked: NonNullable<AgentTaskInfo["openQuestion"]> }) {
  const { spaceId, canComment } = useAgentSpace();
  const send = useAgentAction(spaceId);
  const [text, setText] = useState("");
  const files = useFiles(spaceId);
  const { question: q } = asked;
  const people = forPeople(asked);
  const rounds = isRounds(asked.body);
  const answer = (body: string) =>
    (body.trim() || files.ids.length > 0) &&
    !files.pending &&
    send.mutate({ path: "/messages", body: { taskId: task.id, replyToId: asked.id, body: body.trim(), fileIds: files.ids } });
  const time = clock(q.deadline);
  return (
    <Notice tone={people ? "amber" : "blue"} icon={HelpCircle} data={{ "data-question": asked.id }}>
      <div className="flex flex-wrap items-baseline gap-x-2 text-sm">
        <span className="font-semibold">{people ? t("agents.question.yours") : t("agents.question.asked", { name: q.askedName ?? "" })}</span>
        {!rounds && <span className="opacity-70">{asked.byName}</span>}
        <Ago at={asked.askedAt} className="text-xs opacity-60" />
      </div>
      <RichText text={rounds ? t("agents.question.rounds") : asked.body} className="mt-1" />
      {canComment && (
        <>
          {(q.options.length > 0 || rounds) && (
            <div className="mt-3 flex flex-wrap gap-2">
              {(rounds ? [t("agents.question.goOn")] : q.options).map((option) => (
                <button
                  key={option}
                  type="button"
                  disabled={send.isPending}
                  onClick={() => answer(option)}
                  className="flex min-h-9 max-w-full items-center gap-2 rounded-lg border border-neutral-300 bg-white px-3.5 py-1.5 text-left text-sm font-medium text-neutral-900 outline-none enabled:hover:border-blue-500 enabled:hover:bg-blue-50 focus-visible:ring-2 focus-visible:ring-blue-500/60 dark:border-neutral-600 dark:bg-neutral-800 dark:text-neutral-100 dark:enabled:hover:bg-neutral-700"
                  data-question-option
                >
                  <span className="[overflow-wrap:anywhere]">{option}</span>
                  {option === q.recommended && (
                    <span className="shrink-0 text-xs font-normal text-blue-600 dark:text-blue-400">{t("agents.question.recommended")}</span>
                  )}
                </button>
              ))}
            </div>
          )}
          <form
            {...files.target}
            className={`mt-3 space-y-2.5 rounded-md ${files.over ? "ring-2 ring-blue-500/60" : ""}`}
            onSubmit={(e) => {
              e.preventDefault();
              answer(text);
            }}
          >
            <ChosenFiles files={files} />
            <div className="flex items-center gap-2">
              <input
                value={text}
                onChange={(e) => setText(e.target.value)}
                placeholder={t("agents.question.answer")}
                aria-label={t("agents.question.answer")}
                className={`${inputClass} min-w-0 text-neutral-900 dark:text-neutral-100`}
                data-question-answer
              />
              <AttachButton files={files} />
              <Button type="submit" disabled={(!text.trim() && !files.ids.length) || files.pending || send.isPending}>
                {t("agents.message.send")}
              </Button>
            </div>
          </form>
        </>
      )}
      {!q.hung && (
        <p className="mt-2 text-xs opacity-70">
          {q.defaultAction ? t("agents.question.default", { time, action: q.defaultAction }) : t("agents.question.waits", { time })}
        </p>
      )}
      <ErrorText error={send.error} />
    </Notice>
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
  const { spaceId, tasks, projects, openTask } = useAgentSpace();
  const pages = useWorkspacePages(spaceId);
  const before = tasks.filter((x) => task.dependsOn.includes(x.id));
  const under = tasks.filter((x) => x.parentTaskId === task.id);
  const ofProject = projects.find((p) => p.id === task.project?.id)?.pageIds ?? [];
  const linked = (pages.data ?? []).filter((p) => task.relatedPageIds.includes(p.id) || ofProject.includes(p.id));
  const list = (title: string, items: AgentTaskInfo[]) =>
    items.length > 0 && (
      <section className="mt-5">
        <h3 className="mb-1 text-xs font-medium text-neutral-500">{title}</h3>
        {items.map((x) => (
          <button
            key={x.id}
            type="button"
            onClick={() => openTask(x.id)}
            className="-mx-2 flex w-[calc(100%+1rem)] items-center gap-2 rounded-md px-2 py-1 text-left text-sm hover:bg-neutral-200/50 dark:hover:bg-neutral-800"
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
          <h3 className="mb-1 text-xs font-medium text-neutral-500">{t("agents.task.relatedPages")}</h3>
          {linked.map((p) => (
            <Link
              key={p.id}
              to={`/page/${p.id}`}
              className="-mx-2 flex items-center gap-2 rounded-md px-2 py-1 text-sm hover:bg-neutral-200/50 dark:hover:bg-neutral-800"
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
  next: "border-2 border-neutral-200 dark:border-neutral-700",
};

/** The way of the task from its creation to its end, with who did each step. */
function Track({ task }: { task: AgentTaskInfo }) {
  const states = stepStates(task);
  const who = [task.createdByName, task.assigneeName, null, task.reviewerName, null];
  const when = [task.createdAt, task.claimedAt, null, null, task.finishedAt];
  const status = t(`agents.status.${task.status}`);
  return (
    <ol aria-label={status}>
      {STEPS.map((step, i) => {
        const state = states[i]!;
        const here = state === "current" || state === "problem";
        // The end of the way says how it ended.
        const label = here || (step === "done" && task.status === "cancelled") ? status : t(`agents.step.${step}`);
        const by = state === "next" ? null : who[i];
        return (
          <li key={step} className="relative flex gap-3 pb-4 last:pb-0" aria-current={here ? "step" : undefined} data-step={state}>
            {i < STEPS.length - 1 && (
              <span className={`absolute top-5 bottom-0 left-[9px] w-0.5 ${state === "past" ? "bg-emerald-500" : "bg-neutral-200 dark:bg-neutral-700"}`} />
            )}
            <span className={`relative flex size-5 shrink-0 items-center justify-center rounded-full text-xs font-bold ${DOT[state]}`}>
              {state === "past" ? (
                <Check size={12} strokeWidth={3.5} />
              ) : state === "problem" ? (
                "!"
              ) : state === "current" ? (
                <span className="size-1.5 rounded-full bg-white" />
              ) : null}
            </span>
            <span className={`flex min-w-0 flex-1 items-baseline gap-2 text-sm ${state === "next" ? "text-neutral-400" : ""}`}>
              <span className={`shrink-0 ${here ? "font-semibold" : ""}`}>{label}</span>
              {by && <span className="min-w-0 truncate text-neutral-500">{by}</span>}
              {state !== "next" && when[i] && <Ago at={when[i]!} className="ml-auto text-xs text-neutral-400" />}
            </span>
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
  const files = useFiles(spaceId);
  const setStatus = (status: string) => act.mutate({ path: `/tasks/${task.id}`, method: "PATCH", body: { status } });
  const review = (verdict: "approve" | "request_changes", comment: string) =>
    act.mutate(
      { path: `/tasks/${task.id}/review`, body: { verdict, comment, ...(verdict === "approve" ? {} : { fileIds: files.ids }) } },
      { onSuccess: () => setChanges(null) },
    );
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
          {...files.target}
          className={`flex w-full flex-col gap-2 rounded-md sm:w-96 ${files.over ? "ring-2 ring-blue-500/60" : ""}`}
          onSubmit={(e) => {
            e.preventDefault();
            if (changes.trim() && !files.pending) review("request_changes", changes.trim());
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
          <ChosenFiles files={files} />
          <div className="flex justify-end gap-2">
            <AttachButton files={files} className="mr-auto" />
            <Button type="button" variant="ghost" onClick={() => setChanges(null)}>
              {t("common.cancel")}
            </Button>
            <Button type="submit" disabled={!changes.trim() || files.pending || act.isPending}>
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
  const { spaceId, projects } = useAgentSpace();
  const save = useAgentAction(spaceId);
  const [draft, setDraft] = useState({
    title: task.title,
    description: task.description,
    acceptanceCriteria: task.acceptanceCriteria,
    dependsOn: task.dependsOn,
    relatedPageIds: task.relatedPageIds,
  });
  const set = (part: Partial<typeof draft>) => setDraft((d) => ({ ...d, ...part }));
  const files = useFiles(spaceId, task.files);
  return (
    <form
      {...files.target}
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate({ path: `/tasks/${task.id}`, method: "PATCH", body: { ...draft, fileIds: files.ids } }, { onSuccess: onClose });
      }}
      data-task-edit-form
    >
      <div className="grid gap-x-6 gap-y-4 xl:grid-cols-[17rem_minmax(0,1fr)]">
        <PageTree
          className="h-80 max-xl:order-last xl:h-auto"
          fixed={projects.find((p) => p.id === task.project?.id)?.pageIds}
          value={draft.relatedPageIds}
          onChange={(relatedPageIds) => set({ relatedPageIds })}
        />
        <div className="space-y-4">
          <TaskFields draft={draft} set={set} files={files} />
          <Labelled label={t("agents.task.dependsOn")}>
            <TasksPicker
              label={t("agents.task.dependsOn")}
              except={task.id}
              className="w-full"
              value={draft.dependsOn}
              onChange={(dependsOn) => set({ dependsOn })}
            />
          </Labelled>
        </div>
      </div>
      <ErrorText error={save.error} />
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" onClick={onClose}>
          {t("common.cancel")}
        </Button>
        <Button type="submit" disabled={!draft.title.trim() || !draft.acceptanceCriteria.trim() || files.pending || save.isPending}>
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
export function TaskFields({ draft, set, files }: { draft: TaskDraft; set: (part: Partial<TaskDraft>) => void; files: Files }) {
  return (
    <>
      <div className="space-y-3">
        <input
          data-focus-first
          value={draft.title}
          maxLength={300}
          onChange={(e) => set({ title: e.target.value })}
          placeholder={t("agents.task.title")}
          aria-label={t("agents.task.title")}
          className={titleClass}
          data-task-title
        />
        <textarea
          rows={files.items.length ? 3 : 7}
          value={draft.description}
          onChange={(e) => set({ description: e.target.value })}
          placeholder={t("agents.task.description")}
          aria-label={t("agents.task.description")}
          className={`field-sizing-content w-full resize-none bg-transparent text-sm leading-relaxed outline-none placeholder:text-neutral-400 ${files.items.length ? "min-h-16" : "min-h-36"}`}
          data-task-description
        />
        <ChosenFiles files={files} />
        <AttachButton files={files} label className="-ml-2" />
      </div>
      <Section title={t("agents.task.acceptance")}>
        <textarea
          rows={4}
          value={draft.acceptanceCriteria}
          onChange={(e) => set({ acceptanceCriteria: e.target.value })}
          placeholder={t("agents.task.acceptance.hint")}
          aria-label={t("agents.task.acceptance")}
          className={areaClass}
          data-task-acceptance
        />
      </Section>
    </>
  );
}
