import { useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { AlertTriangle, Check, CheckCircle2, ChevronRight, Circle, Clock, ExternalLink, FileText, HelpCircle, UserPlus, type LucideIcon } from "lucide-react";
import { t, type AgentTaskInfo } from "@nootion/shared";
import { ErrorText } from "../components/ui";
import { ask } from "../lib/confirm";
import { useWorkspacePages } from "../lib/queries";
import { pageTitle } from "../lib/tree";
import {
  blockedText,
  criteriaOf,
  failure,
  forPeople,
  holdersOf,
  isRounds,
  mayChange,
  resultText,
  STEPS,
  stepStates,
  testText,
  useAgentAction,
  useAgentSpace,
} from "./data";
import { AttachButton, ChosenFiles, FileList, useFiles, type Files } from "./Files";
import { PageTree } from "./PageTree";
import { Ago, areaClass, Button, cardClass, Clamp, clock, headingClass, inputClass, Segments, StatusText, titleClass } from "./parts";
import { AgentPicker, AgentsPicker, PriorityPicker, ProjectPicker, TasksPicker } from "./pickers";
import { RichText } from "./RichText";
import { Section } from "./Split";
import { Timeline } from "./Timeline";

export function TaskView({ task }: { task: AgentTaskInfo }) {
  const space = useAgentSpace();
  const { spaceId, openTask, tasks } = space;
  const canEdit = mayChange(space, task);
  const [editing, setEditing] = useState(false);
  const [mobileTab, setMobileTab] = useState<"details" | "activity">("details");
  const patch = useAgentAction(spaceId);
  const update = (body: Record<string, unknown>) => patch.mutate({ path: `/tasks/${task.id}`, method: "PATCH", body });
  const parent = task.parentTaskId ? tasks.find((x) => x.id === task.parentTaskId) : undefined;
  const criteria = criteriaOf(task.acceptanceCriteria);
  const asked = task.status === "done" || task.status === "cancelled" ? null : task.openQuestion;
  // What was asked says it better.
  const stopped = task.blockedReason && (task.status === "blocked" || task.status === "failed") && !(asked && task.waitsFor === "answer");
  const [result, tests] = [resultText(task.resultSummary), testText(task.testResult)];

  const detailsBody = (
    <div className="space-y-6">
      <div className={`${cardClass} border border-line/80`}>
        <Track task={task} />
        <Properties task={task} canEdit={canEdit} update={update} />
      </div>
      <div className="space-y-3 empty:hidden">
        <Invitations task={task} />
        {asked && <QuestionCard key={asked.id} task={task} asked={asked} />}
        {stopped && <Stopped task={task} />}
      </div>
      {editing ? (
        <div className={`${cardClass} border border-line/80 p-5`}>
          <EditTask task={task} onClose={() => setEditing(false)} />
        </div>
      ) : (
        <>
          {(result || tests || task.resultFiles.length > 0) && (
            <Part title={t("agents.task.result")} data="result">
              <Clamp max={420}>
                <div className="space-y-3">
                  {result && <RichText text={result} />}
                  {tests && <RichText text={`${t("agents.task.testResult")}: ${tests}`} className="text-dim" />}
                  <FileList files={task.resultFiles} />
                </div>
              </Clamp>
            </Part>
          )}
          {(task.description || task.files.length > 0) && (
            <Part title={t("agents.task.description")} data="description">
              <Clamp max={300}>
                <div className="space-y-3">
                  {task.description && <RichText text={task.description} />}
                  <FileList files={task.files} />
                </div>
              </Clamp>
            </Part>
          )}
          {criteria.length > 0 && (
            <Part title={t("agents.task.acceptance")} data="criteria">
              <ul className="space-y-2.5">
                {criteria.map((line, i) => (
                  <li key={i} className="flex gap-3">
                    {task.status === "done" ? (
                      <CheckCircle2 size={18} className="mt-[3px] shrink-0 text-good" />
                    ) : (
                      <Circle size={18} strokeWidth={1.75} className="mt-[3px] shrink-0 text-dim/60" />
                    )}
                    <RichText text={line} className="min-w-0 flex-1" />
                  </li>
                ))}
              </ul>
            </Part>
          )}
          <TaskLinks task={task} />
        </>
      )}
    </div>
  );

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden" data-agent-task-view={task.id}>
      {/* Fixed Task Header Bar */}
      <div className="shrink-0 border-b border-line bg-card/65 px-4 py-3.5 @3xl:px-6">
        <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
          <div className="min-w-0 flex-1">
            <div className="mb-1 flex min-w-0 items-center gap-2 text-[13px]">
              <StatusText status={task.status} />
              {parent && (
                <>
                  <span className="text-dim/50">·</span>
                  <button type="button" onClick={() => openTask(parent.id)} className="min-w-0 truncate text-dim hover:text-link">
                    {parent.title}
                  </button>
                </>
              )}
            </div>
            {!editing && <h1 className="text-[20px] leading-snug font-semibold tracking-[-0.015em] [overflow-wrap:anywhere] @3xl:text-[24px]">{task.title}</h1>}
          </div>
          {canEdit && !editing && <TaskActions task={task} onEdit={() => setEditing(true)} />}
        </div>
        <ErrorText error={patch.error} />
        {/* Mobile tab switcher (< @4xl) */}
        <div className="mt-3 @4xl:hidden">
          <Segments
            className="w-full"
            label={task.title}
            options={[
              { value: "details", label: t("agents.view.details") },
              { value: "activity", label: t("agents.activity") },
            ]}
            value={mobileTab}
            onChange={setMobileTab}
          />
        </div>
      </div>

      {/* Desktop split panes (@4xl+): independently scrollable details and activity */}
      <div className="hidden min-h-0 flex-1 overflow-hidden @4xl:grid @4xl:grid-cols-[minmax(0,1fr)_24rem] @6xl:grid-cols-[minmax(0,1fr)_27rem]">
        <div className="min-h-0 overflow-y-auto overscroll-contain px-5 py-5 @6xl:px-7">{detailsBody}</div>
        <section className="flex min-h-0 flex-col overflow-hidden border-l border-line bg-card/40 px-4 pt-4" aria-label={t("agents.activity")}>
          <h2 className="mb-3 shrink-0 text-[15px] font-semibold tracking-tight text-ink">{t("agents.activity")}</h2>
          <Timeline key={task.id} taskId={task.id} />
        </section>
      </div>

      {/* Mobile single active pane (< @4xl) */}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden @4xl:hidden">
        {mobileTab === "details" ? (
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3.5 py-4">{detailsBody}</div>
        ) : (
          <section className="flex min-h-0 flex-1 flex-col overflow-hidden px-3.5 pt-3.5" aria-label={t("agents.activity")}>
            <Timeline key={task.id} taskId={task.id} />
          </section>
        )}
      </div>
    </div>
  );
}

const Part = ({ title, data, children }: { title: string; data: string; children: ReactNode }) => (
  <section data-part={data}>
    <h2 className={`mb-2.5 ${headingClass}`}>{title}</h2>
    <div className={`${cardClass} border border-line/80 p-4 @3xl:p-5`}>{children}</div>
  </section>
);

/** Who has the task, and what is set about it, side by side. */
function Properties({ task, canEdit, update }: { task: AgentTaskInfo; canEdit: boolean; update: (body: Record<string, unknown>) => void }) {
  const { projects } = useAgentSpace();
  const fixed = !canEdit || task.status === "done" || task.status === "cancelled";
  const projectId = task.project?.id ?? null;
  return (
    <dl className="grid grid-cols-2 gap-x-5 gap-y-3.5 border-t border-line px-5 py-4 @2xl:flex @2xl:flex-wrap @2xl:gap-x-10" data-properties>
      <Property wide label={t("agents.task.assignees")}>
        {/* Once someone works on it, only they are shown: whoever is chosen instead takes it over. */}
        <AgentsPicker
          bare
          className="max-w-[calc(100%+1rem)]"
          disabled={fixed}
          projectId={projectId}
          one={!!task.claimedAt && !!task.assigneeAgentId}
          value={[...holdersOf(task), ...(task.assigneeAgentId ? [] : task.invited.map((i) => i.agentId))]}
          onChange={(assigneeAgentIds) => update({ assigneeAgentIds })}
        />
      </Property>
      <Property label={t("agents.task.reviewer")}>
        <AgentPicker
          bare
          className="max-w-[calc(100%+1rem)]"
          disabled={fixed}
          label={t("agents.task.reviewer")}
          none={t("agents.task.anyReviewer")}
          projectId={projectId}
          value={task.reviewerAgentId}
          onChange={(id) => update({ reviewerAgentId: id })}
        />
      </Property>
      <Property label={t("agents.task.priority")}>
        <PriorityPicker bare className="max-w-[calc(100%+1rem)]" disabled={fixed} value={task.priority} onChange={(priority) => update({ priority })} />
      </Property>
      {projects.length > 0 && (
        <Property label={t("agents.project")}>
          <ProjectPicker bare className="max-w-[calc(100%+1rem)]" disabled={fixed} value={projectId} onChange={(id) => update({ projectId: id })} />
        </Property>
      )}
      {task.attemptCount > 0 && (
        <Property label={t("agents.task.attempts")}>
          {task.attemptCount} / {task.maxAttempts}
        </Property>
      )}
      {(task.tokensUsed > 0 || task.costCentsUsed > 0) && <Property label={t("agents.task.usage")}>{usageText(task.tokensUsed, task.costCentsUsed)}</Property>}
      {task.branch && (
        <Property label={t("agents.task.branch")}>
          <span className="block truncate font-mono text-[13px] leading-6" title={task.branch}>
            {task.branch.replace(/^agent\//, "")}
          </span>
        </Property>
      )}
      {task.prUrl && /^https?:/.test(task.prUrl) && (
        <Property label={t("agents.task.prUrl")}>
          <a href={task.prUrl} target="_blank" rel="noopener noreferrer" className="inline-flex max-w-full items-center gap-1 text-link hover:underline">
            <span className="truncate">{task.prUrl.replace(/^https?:\/\/(www\.)?(github\.com\/)?/, "")}</span>
            <ExternalLink size={14} className="shrink-0" />
          </a>
        </Property>
      )}
      {task.requiredCapabilities.length > 0 && <Property label={t("agents.task.capabilities")}>{task.requiredCapabilities.join(", ")}</Property>}
      {task.pendingHandoffToName && <Property label={t("agents.task.handoffNote")}>→ {task.pendingHandoffToName}</Property>}
    </dl>
  );
}

const Property = ({ label, wide, children }: { label: string; wide?: boolean; children: ReactNode }) => (
  <div className={`max-w-full min-w-0 ${wide ? "@max-lg:col-span-2" : ""}`}>
    <dt className="text-[12px] text-dim">{label}</dt>
    <dd className="mt-0.5 min-h-8 min-w-0 py-1 text-[14px] has-[[data-picker]]:py-0">{children}</dd>
  </div>
);

const TONES = { red: "text-bad", amber: "text-warn", blue: "text-link" } as const;

function Notice({ tone, icon: Icon, data, children }: { tone: keyof typeof TONES; icon: LucideIcon; data?: Record<string, string>; children: ReactNode }) {
  return (
    <div className={`${cardClass} flex gap-3.5 border border-line/80 p-4 @3xl:p-5`} {...data}>
      <Icon size={20} strokeWidth={2} className={`mt-0.5 shrink-0 ${TONES[tone]}`} />
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  );
}

/** Why the task stands still; what the computer said about it is there for those who want it. */
function Stopped({ task }: { task: AgentTaskInfo }) {
  const waiting = task.status === "blocked" && task.waitsFor === "quota";
  const reason = task.blockedReason!;
  const failed = failure(reason);
  return (
    <Notice tone={waiting ? "amber" : "red"} icon={waiting ? Clock : AlertTriangle} data={{ "data-blocked-reason": "" }}>
      {failed ? (
        <p className="text-[16px] font-semibold">{failed.said}</p>
      ) : (
        <RichText
          className="font-medium"
          text={[blockedText(reason), waiting && task.resumesAt && t("agents.quota.until", { time: clock(task.resumesAt) })].filter(Boolean).join(" · ")}
        />
      )}
      {failed?.detail && (
        <details className="group mt-1.5 text-[14px]" data-blocked-detail>
          <summary className="inline-flex cursor-pointer list-none items-center gap-1 rounded text-link outline-none focus-visible:ring-2 focus-visible:ring-accent [&::-webkit-details-marker]:hidden">
            {t("agents.blocked.detail")}
            <ChevronRight size={14} className="transition-transform group-open:rotate-90" />
          </summary>
          <pre className="mt-2 max-h-72 overflow-auto rounded-xl bg-fill px-4 py-3 text-[13px] leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]">
            {failed.detail}
          </pre>
        </details>
      )}
    </Notice>
  );
}

/** Agents of other people offered this task: one's own to answer for, and those still waited for. */
function Invitations({ task }: { task: AgentTaskInfo }) {
  const { spaceId, userId } = useAgentSpace();
  const act = useAgentAction(spaceId);
  return task.invited.map((i) =>
    i.ownerUserId === userId ? (
      <Notice key={i.agentId} tone="blue" icon={UserPlus} data={{ "data-invitation": i.name }}>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-[15px]">
          <span className="min-w-40 flex-1">{t("agents.invite.yours", { owner: task.ownerName ?? "", agent: i.name })}</span>
          <span className="flex gap-2">
            {[false, true].map((accept) => (
              <Button
                key={String(accept)}
                variant={accept ? "primary" : "plain"}
                small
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
        <span className="text-[15px]">{t("agents.invite.waiting", { owner: i.ownerName, agent: i.name })}</span>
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
      <div className="flex flex-wrap items-baseline gap-x-2 text-[15px]">
        <span className="text-[16px] font-semibold tracking-tight">
          {people ? t("agents.question.yours") : t("agents.question.asked", { name: q.askedName ?? "" })}
        </span>
        {!rounds && <span className="text-dim">{asked.byName}</span>}
        <Ago at={asked.askedAt} className="text-[13px] text-dim" />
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
                  className="flex min-h-9 max-w-full items-center gap-2 rounded-xl bg-accent/10 px-4 py-1.5 text-left text-[14px] font-medium text-link outline-none enabled:hover:bg-accent/20 focus-visible:ring-2 focus-visible:ring-accent"
                  data-question-option
                >
                  <span className="[overflow-wrap:anywhere]">{option}</span>
                  {option === q.recommended && <span className="shrink-0 text-[12px] font-normal opacity-80">{t("agents.question.recommended")}</span>}
                </button>
              ))}
            </div>
          )}
          <form
            {...files.target}
            className={`mt-3 space-y-2.5 rounded-xl ${files.over ? "ring-2 ring-accent" : ""}`}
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
                className={`${inputClass} min-w-0`}
                data-question-answer
              />
              <AttachButton files={files} />
              <Button type="submit" small className="h-10 px-4 text-[14px]" disabled={(!text.trim() && !files.ids.length) || files.pending || send.isPending}>
                {t("agents.message.send")}
              </Button>
            </div>
          </form>
        </>
      )}
      {!q.hung && (
        <p className="mt-2.5 text-[13px] text-dim">
          {q.defaultAction ? t("agents.question.default", { time, action: q.defaultAction }) : t("agents.question.waits", { time })}
        </p>
      )}
      <ErrorText error={send.error} />
    </Notice>
  );
}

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
  const linkClass =
    "flex w-full items-center gap-3 px-4 py-3 text-left text-[14px] outline-none hover:bg-fill/60 focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset";
  const group = (title: string, items: ReactNode[]) =>
    items.length > 0 && (
      <section>
        <h2 className={`mb-2.5 ${headingClass}`}>{title}</h2>
        <div className={`${cardClass} divide-y divide-line overflow-hidden border border-line/80`}>{items}</div>
      </section>
    );
  const list = (items: AgentTaskInfo[]) =>
    items.map((x) => (
      <button key={x.id} type="button" onClick={() => openTask(x.id)} className={linkClass}>
        <span className="min-w-0 flex-1 truncate">{x.title}</span>
        <StatusText status={x.status} className="text-[13px]" />
        <ChevronRight size={16} className="shrink-0 text-dim/70" />
      </button>
    ));
  return (
    <>
      {group(t("agents.task.subtasks"), list(under))}
      {group(t("agents.task.dependsOn"), list(before))}
      {group(
        t("agents.task.relatedPages"),
        linked.map((p) => (
          <Link key={p.id} to={`/page/${p.id}`} className={linkClass}>
            <FileText size={16} className="shrink-0 text-dim" />
            <span className="min-w-0 flex-1 truncate">{pageTitle(p.title)}</span>
            <ChevronRight size={16} className="shrink-0 text-dim/70" />
          </Link>
        )),
      )}
    </>
  );
}

const DOT = {
  past: "bg-accent text-white",
  current: "bg-accent text-white ring-4 ring-accent/20",
  problem: "bg-bad text-white ring-4 ring-bad/20",
  next: "bg-fill",
};

/** The way of the task from its creation to its end, with who did each step. */
function Track({ task }: { task: AgentTaskInfo }) {
  const states = stepStates(task);
  const who = [task.createdByName, task.assigneeName, null, task.reviewerName, null];
  const when = [task.createdAt, task.claimedAt, null, null, task.finishedAt];
  const status = t(`agents.status.${task.status}`);
  return (
    <ol aria-label={status} className="grid grid-cols-[repeat(4,minmax(0,1fr))_auto] px-5 pt-5 pb-4">
      {STEPS.map((step, i) => {
        const state = states[i]!;
        const here = state === "current" || state === "problem";
        // The end of the way says how it ended.
        const label = (here && task.status !== "claimed") || (step === "done" && task.status === "cancelled") ? status : t(`agents.step.${step}`);
        const by = state === "next" ? null : who[i];
        return (
          <li key={step} className="relative min-w-0 pr-2.5" aria-current={here ? "step" : undefined} data-step={state}>
            {i < STEPS.length - 1 && <span className={`absolute top-[9px] right-1 left-7 h-0.5 rounded-full ${state === "past" ? "bg-accent" : "bg-fill"}`} />}
            <span className={`relative flex size-5 items-center justify-center rounded-full text-[11px] font-bold ${DOT[state]}`}>
              {state === "past" ? (
                <Check size={11} strokeWidth={3.5} />
              ) : state === "problem" ? (
                "!"
              ) : state === "current" ? (
                <span className="size-1.5 rounded-full bg-white" />
              ) : null}
            </span>
            <span
              className={`mt-2 block text-[13px] leading-snug @3xl:text-[14px] ${here ? "font-semibold" : state === "next" ? "text-dim" : "font-medium"}`}
            >
              {label}
            </span>
            <span className="block text-[12px] text-dim @max-xl:hidden">
              {by && <span className="block truncate">{by}</span>}
              {state !== "next" && when[i] && <Ago at={when[i]!} />}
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
            small
            variant="danger"
            onClick={async () => {
              if (await ask(t("agents.task.confirmCancel", { title: task.title }))) setStatus("cancelled");
            }}
            data-task-cancel
          >
            {t(task.status === "proposed" ? "agents.task.reject" : "agents.task.cancel")}
          </Button>
        )}
        <Button small variant="plain" onClick={onEdit} data-task-edit>
          {t("agents.task.edit")}
        </Button>
        {task.status === "proposed" && (
          <Button small onClick={() => setStatus("todo")} disabled={act.isPending} data-task-approve>
            {t("agents.task.approve")}
          </Button>
        )}
        {task.status === "in_review" && changes === null && (
          <>
            <Button small variant="plain" onClick={() => setChanges("")} data-task-send-back>
              {t("agents.task.requestChanges")}
            </Button>
            <Button small onClick={() => review("approve", t("agents.task.accept"))} disabled={act.isPending} data-task-accept>
              {t("agents.task.accept")}
            </Button>
          </>
        )}
        {task.status === "blocked" && (
          <Button small onClick={() => act.mutate({ path: `/tasks/${task.id}/unblock` })} disabled={act.isPending} data-task-unblock>
            {t("agents.task.unblock")}
          </Button>
        )}
        {task.status === "failed" && (
          <Button small onClick={() => setStatus("todo")} disabled={act.isPending} data-task-retry>
            {t("agents.task.retry")}
          </Button>
        )}
        {closed && (
          <Button small variant="plain" onClick={() => setStatus("todo")} disabled={act.isPending} data-task-reopen>
            {t("agents.task.reopen")}
          </Button>
        )}
      </div>
      {changes !== null && task.status === "in_review" && (
        <form
          {...files.target}
          className={`flex w-full flex-col gap-3 rounded-2xl border border-line bg-card p-4 sm:w-md ${files.over ? "ring-2 ring-accent" : ""}`}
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
            className={areaClass}
          />
          <ChosenFiles files={files} />
          <div className="flex justify-end gap-2">
            <AttachButton files={files} className="mr-auto" />
            <Button type="button" small variant="ghost" onClick={() => setChanges(null)}>
              {t("common.cancel")}
            </Button>
            <Button type="submit" small disabled={!changes.trim() || files.pending || act.isPending}>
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
              className="max-w-[calc(100%+1rem)]"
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
      <div className="mb-2 text-[14px] font-semibold">{label}</div>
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
          className={`field-sizing-content w-full resize-none bg-transparent text-[15px] leading-relaxed outline-none placeholder:text-dim ${files.items.length ? "min-h-16" : "min-h-36"}`}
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
