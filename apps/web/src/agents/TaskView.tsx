import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import {
  AlertTriangle,
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronRight,
  Circle,
  Clock,
  ExternalLink,
  FileText,
  HelpCircle,
  UserPlus,
  type LucideIcon,
} from "lucide-react";
import { CLAUDE_CODE_MODELS, effortsOf, t, type AgentInfo, type AgentTaskInfo } from "@nootion/shared";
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
  useAgentBoard,
  useAgentChanges,
  useAgentSpace,
} from "./data";
import { isAtWork, TaskProgress } from "./Board";
import { AttachButton, ChosenFiles, FileList, moveDraft, useDraft, useFiles, type Files } from "./Files";
import { PageTree } from "./PageTree";
import { Ago, areaClass, Button, cardClass, Clamp, clock, headingClass, LastSign, Picker, Segments, StatusText, titleClass } from "./parts";
import { AgentPicker, AgentsPicker, PriorityPicker, ProjectPicker, TasksPicker } from "./pickers";
import { ProbeDetails } from "./ProbeDetails";
import { RichText } from "./RichText";
import { Section } from "./Split";
import { Timeline } from "./Timeline";

const EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"] as const;
const effortName = (effort: string) => {
  const known = EFFORTS.find((e) => e === effort);
  return known ? t(`agents.effort.${known}`) : effort;
};

export function TaskView({ task }: { task: AgentTaskInfo }) {
  const space = useAgentSpace();
  const { spaceId, openTask, tasks } = space;
  const canEdit = mayChange(space, task);
  const [editing, setEditing] = useState(false);
  const [mobileTab, setMobileTab] = useState<"details" | "activity">("details");
  // Counts the clicks on "request changes", each of which leads to the message box; 0 while it only takes messages.
  const [sendBack, setSendBack] = useState(0);
  if (sendBack && task.status !== "in_review") setSendBack(0);
  const patch = useAgentAction(spaceId);
  const update = (body: Record<string, unknown>) => patch.mutate({ path: `/tasks/${task.id}`, method: "PATCH", body });
  const parent = task.parentTaskId ? tasks.find((x) => x.id === task.parentTaskId) : undefined;
  const criteria = criteriaOf(task.acceptanceCriteria);
  const asked = task.status === "done" || task.status === "cancelled" ? null : task.openQuestion;
  // What was asked says it better.
  const waitingForAnswer = Boolean(asked && task.waitsFor === "answer");
  // An answer half written when its question goes is still there, in the message box.
  const askedId = asked?.id;
  const askedBefore = useRef(askedId);
  useEffect(() => {
    if (askedBefore.current && askedBefore.current !== askedId) moveDraft(askedBefore.current, task.id);
    askedBefore.current = askedId;
  }, [askedId, task.id]);
  const stopped = task.blockedReason && (task.status === "blocked" || task.status === "failed") && !waitingForAnswer;
  const [result, tests] = [resultText(task.resultSummary), testText(task.testResult)];

  const detailsBody = (
    <div className="space-y-5">
      <div className="space-y-3 empty:hidden">
        <Invitations task={task} />
        {asked && <QuestionCard key={asked.id} task={task} asked={asked} />}
        {stopped && <Stopped task={task} />}
      </div>

      <Properties task={task} canEdit={canEdit} update={update} />

      {editing ? (
        <div className={`${cardClass} p-5`}>
          <EditTask task={task} onClose={() => setEditing(false)} />
        </div>
      ) : (
        <>
          {(task.steps.length > 0 || isAtWork(task)) && (
            <Part title={t("agents.task.progress")} data="progress">
              <div className="space-y-3">
                <TaskProgress task={task} />
                {task.steps.length > 0 && (
                  <ul className="space-y-2 text-sm">
                    {task.steps.map((step, i) => (
                      <li key={i} className="flex items-start gap-2">
                        {step.done ? <CheckCircle2 size={16} className="mt-0.5 shrink-0 text-good" /> : <Circle size={16} className="mt-0.5 shrink-0 text-dim/50" />}
                        <span className={`min-w-0 [overflow-wrap:anywhere] ${step.done ? "text-dim" : "text-ink"}`}>{step.title}</span>
                      </li>
                    ))}
                  </ul>
                )}
                {isAtWork(task) && <LastSign task={task} />}
                {isAtWork(task) && !!task.activity?.tools.length && (
                  <ul className="space-y-1 text-xs text-dim" aria-label={t("agents.activity.latest", { count: task.activity.tools.length })} data-live-tools>
                    {[...task.activity.tools].reverse().map((use, i) => (
                      <li key={`${use.at}-${i}`} className="flex h-4 items-center gap-2">
                        <span className="min-w-0 flex-1 truncate" title={use.what || use.name}>
                          <span className="font-medium text-ink">{use.name}</span> {use.what}
                        </span>
                        <Ago at={use.at} className="shrink-0" />
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </Part>
          )}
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
                      <CheckCircle2 size={17} className="mt-[3px] shrink-0 text-good" />
                    ) : (
                      <Circle size={17} strokeWidth={1.75} className="mt-[3px] shrink-0 text-dim/50" />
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
      {/* Compact, refined fixed Task Header Bar */}
      <div className="shrink-0 border-b border-line bg-card/85 px-4 py-3.5 backdrop-blur-md @3xl:px-6">
        <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-2.5">
          <div className="min-w-0 flex-1">
            <div className="mb-1 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[12.5px]">
              <StatusBadge status={task.status} />
              <InlineTrack task={task} />
              {parent && (
                <>
                  <span className="text-dim/40">·</span>
                  <button type="button" onClick={() => openTask(parent.id)} className="min-w-0 truncate text-dim hover:text-link">
                    {parent.title}
                  </button>
                </>
              )}
            </div>
            {!editing && (
              <h1 className="text-[19px] leading-snug font-semibold tracking-[-0.015em] text-ink [overflow-wrap:anywhere] @3xl:text-[22px]">{task.title}</h1>
            )}
          </div>
          {canEdit && !editing && (
            <TaskActions
              task={task}
              waitingForAnswer={waitingForAnswer}
              onEdit={() => setEditing(true)}
              onSendBack={() => {
                setMobileTab("activity");
                setSendBack((n) => n + 1);
              }}
            />
          )}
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
      <div className="hidden min-h-0 flex-1 overflow-hidden @4xl:grid @4xl:grid-cols-[minmax(0,1fr)_25rem] @6xl:grid-cols-[minmax(0,1fr)_28rem]">
        <div className="ag-scroll min-h-0 overflow-y-auto overscroll-contain px-5 py-5 @6xl:px-7">{detailsBody}</div>
        <section className="flex min-h-0 flex-col overflow-hidden border-l border-line bg-card/55 pt-4" aria-label={t("agents.activity")}>
          <h2 className="mb-3 shrink-0 px-4 text-[13.5px] font-semibold tracking-tight text-ink">{t("agents.activity")}</h2>
          <Timeline key={task.id} taskId={task.id} sendBack={sendBack} onSentBack={() => setSendBack(0)} />
        </section>
      </div>

      {/* Mobile single active pane (< @4xl) */}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden @4xl:hidden">
        {mobileTab === "details" ? (
          <div className="ag-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain px-3.5 py-4">{detailsBody}</div>
        ) : (
          <section className="flex min-h-0 flex-1 flex-col overflow-hidden pt-3.5" aria-label={t("agents.activity")}>
            <Timeline key={task.id} taskId={task.id} sendBack={sendBack} onSentBack={() => setSendBack(0)} />
          </section>
        )}
      </div>
    </div>
  );
}

const STATUS_PILL: Record<AgentTaskInfo["status"], string> = {
  proposed: "bg-bad/10 text-bad",
  todo: "bg-fill text-dim",
  claimed: "bg-accent/10 text-link",
  in_progress: "bg-accent/10 text-link",
  in_review: "bg-warn/12 text-warn",
  done: "bg-good/12 text-good",
  blocked: "bg-bad/10 text-bad",
  failed: "bg-bad/10 text-bad",
  cancelled: "bg-fill text-dim",
};

function StatusBadge({ status }: { status: AgentTaskInfo["status"] }) {
  return (
    <span className={`inline-flex items-center rounded-md px-2 py-0.5 text-[12px] font-semibold ${STATUS_PILL[status]}`}>{t(`agents.status.${status}`)}</span>
  );
}

/** Sleek, compact inline step progression instead of a bulky top stepper card. */
function InlineTrack({ task }: { task: AgentTaskInfo }) {
  const states = stepStates(task);
  const who = [task.createdByName, task.assigneeName, null, task.reviewerName, null];
  const when = [task.createdAt, task.claimedAt, null, null, task.finishedAt];
  const status = t(`agents.status.${task.status}`);
  return (
    <ol aria-label={status} className="hidden items-center gap-1 text-[12px] text-dim sm:inline-flex">
      {STEPS.map((step, i) => {
        const state = states[i]!;
        const here = state === "current" || state === "problem";
        const label = (here && task.status !== "claimed") || (step === "done" && task.status === "cancelled") ? status : t(`agents.step.${step}`);
        const tip = [who[i], when[i] ? clock(when[i]!) : null].filter(Boolean).join(" · ");
        return (
          <li key={step} className="inline-flex items-center gap-1" aria-current={here ? "step" : undefined} data-step={state} title={tip || undefined}>
            {i > 0 && <ChevronRight size={12} className="text-dim/40" aria-hidden />}
            <span
              className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 ${
                state === "problem" ? "font-medium text-bad" : state === "current" ? "font-medium text-ink" : state === "past" ? "text-dim" : "text-dim/50"
              }`}
            >
              <span
                className={`inline-flex size-3.5 items-center justify-center rounded-full ${
                  state === "past"
                    ? "bg-accent/15 text-link"
                    : state === "problem"
                      ? "bg-bad text-white"
                      : state === "current"
                        ? "bg-accent text-white"
                        : "bg-fill"
                }`}
              >
                {state === "past" ? <Check size={9} strokeWidth={3} /> : state === "problem" ? <span className="text-[9px] font-bold">!</span> : null}
              </span>
              <span>{label}</span>
            </span>
          </li>
        );
      })}
    </ol>
  );
}

const Part = ({ title, data, children }: { title: string; data: string; children: ReactNode }) => (
  <section data-part={data}>
    <h2 className={`mb-2 px-0.5 ${headingClass}`}>{title}</h2>
    <div className={`${cardClass} p-4 @3xl:p-5`}>{children}</div>
  </section>
);

/** Structured task metadata grid: assignee, model, thinking effort, reviewer, priority, project, and runtime info. */
function Properties({ task, canEdit, update }: { task: AgentTaskInfo; canEdit: boolean; update: (body: Record<string, unknown>) => void }) {
  const { projects, agents } = useAgentSpace();
  const board = useAgentBoard();
  const actAgent = useAgentChanges();
  const fixed = !canEdit || task.status === "done" || task.status === "cancelled";
  const projectId = task.project?.id ?? null;

  // Resolve the active/assigned CLI agent owned by the user so model & thinking effort can be tuned directly inside the task.
  const holderIds = holdersOf(task);
  const cliAgent: AgentInfo | undefined =
    agents.find((a) => a.id === task.assigneeAgentId && a.scope !== "conversation" && !a.parentAgentId) ??
    agents.find((a) => holderIds.includes(a.id) && a.scope !== "conversation" && !a.parentAgentId);
  const cliMembers = cliAgent ? board.flatMap((s) => s.agents.filter((m) => m.identityId === cliAgent.identityId && s.canEdit)) : [];
  const canTune = !fixed && !!cliAgent && cliMembers.length > 0;
  const updateAgent = (body: Record<string, unknown>) =>
    cliMembers.length > 0 && actAgent.mutate(cliMembers.map((m) => ({ spaceId: m.spaceId, path: `/${m.id}`, method: "PATCH", body })));

  const tuning = cliAgent?.tuning;
  const effortsFor = (model: string) => (tuning ? effortsOf(tuning, model) : []);
  const efforts = cliAgent ? effortsFor(cliAgent.model) : [];
  const usual = t("agents.model.default");
  const named = (value: string, known: string[]) => [...new Set([...known, ...(value ? [value] : [])])];
  const showModel = !!cliAgent && (tuning ? tuning.model : true);
  const showEffort = !!cliAgent && (efforts.length > 0 || !!cliAgent.effort);

  const hasMeta =
    projects.length > 0 ||
    task.attemptCount > 0 ||
    task.tokensUsed > 0 ||
    task.costCentsUsed > 0 ||
    !!task.branch ||
    (!!task.prUrl && /^https?:/.test(task.prUrl)) ||
    task.requiredCapabilities.length > 0 ||
    !!task.pendingHandoffToName;

  return (
    <div className={`${cardClass} divide-y divide-line overflow-hidden`} data-properties>
      {/* Row 1: Execution configuration (Assignee, Model, Effort, Reviewer) */}
      <dl className="grid grid-cols-2 gap-x-5 gap-y-3.5 px-5 py-4 @6xl:grid-cols-[minmax(0,1.35fr)_minmax(0,1.05fr)_minmax(0,0.75fr)_minmax(0,1.25fr)]">
        <Property wide label={t("agents.task.assignees")}>
          <AgentsPicker
            bare
            className="mx-0 w-full px-0"
            disabled={fixed}
            projectId={projectId}
            one={!!task.claimedAt && !!task.assigneeAgentId}
            value={[...holderIds, ...(task.assigneeAgentId ? [] : task.invited.map((i) => i.agentId))]}
            onChange={(assigneeAgentIds) => update({ assigneeAgentIds })}
          />
        </Property>

        {showModel && cliAgent && (
          <Property label={t("agents.model")}>
            <Picker
              bare
              arrow
              disabled={!canTune}
              className="mx-0 w-full px-0"
              label={t("agents.model")}
              options={[
                { value: "", label: usual },
                ...named(cliAgent.model, [...(cliAgent.kind === "claude-code" ? CLAUDE_CODE_MODELS : []), ...(tuning?.models.map((m) => m.id) ?? [])]).map(
                  (m) => ({ value: m, label: m }),
                ),
              ]}
              value={cliAgent.model}
              onChange={([model = ""]) => updateAgent({ model, ...(cliAgent.effort && !effortsFor(model).includes(cliAgent.effort) ? { effort: "" } : {}) })}
              onCustom={(model) => updateAgent({ model })}
            />
          </Property>
        )}

        {showEffort && cliAgent && (
          <Property label={t("agents.effort")}>
            <Picker
              bare
              arrow
              disabled={!canTune}
              className="mx-0 w-full px-0"
              label={t("agents.effort")}
              options={[{ value: "", label: usual }, ...named(cliAgent.effort, efforts).map((e) => ({ value: e, label: effortName(e) }))]}
              value={cliAgent.effort}
              onChange={([effort = ""]) => updateAgent({ effort })}
            />
          </Property>
        )}

        <Property label={t("agents.task.reviewer")}>
          <AgentPicker
            bare
            className="mx-0 w-full px-0"
            disabled={fixed}
            label={t("agents.task.reviewer")}
            none={
              // Named by hand, the way back is to the one that gave it; else whoever it is for now.
              ((name) => (name === task.createdByName ? t("agents.task.giverReviews", { name: name ?? "" }) : (name ?? "")))(
                task.reviewerAgentId ? task.createdByName : task.reviewerName,
              )
            }
            projectId={projectId}
            value={task.reviewerAgentId}
            onChange={(id) => update({ reviewerAgentId: id })}
          />
        </Property>
      </dl>

      {/* Row 2: Compact aligned metadata strip */}
      <dl className="flex flex-wrap items-center gap-x-6 gap-y-2.5 bg-canvas/45 px-5 py-3 text-[13px]">
        <MetaItem label={t("agents.task.priority")}>
          <PriorityPicker bare className="mx-0 py-0.5" disabled={fixed} value={task.priority} onChange={(priority) => update({ priority })} />
        </MetaItem>

        {projects.length > 0 && (
          <MetaItem label={t("agents.project")}>
            <ProjectPicker bare className="mx-0 py-0.5" disabled={fixed} value={projectId} onChange={(id) => update({ projectId: id })} />
          </MetaItem>
        )}

        {task.attemptCount > 0 && (
          <MetaItem label={t("agents.task.attempts")}>
            <span className="font-medium text-ink tabular-nums">
              {task.attemptCount}
            </span>
          </MetaItem>
        )}

        {(task.tokensUsed > 0 || task.costCentsUsed > 0) && (
          <MetaItem label={t("agents.task.usage")}>
            <span className="font-medium text-ink tabular-nums">{usageText(task.tokensUsed, task.costCentsUsed)}</span>
          </MetaItem>
        )}

        {task.branch && (
          <MetaItem label={t("agents.task.branch")}>
            <span className="max-w-56 truncate rounded bg-fill px-1.5 py-0.5 font-mono text-[12px] text-ink/90" title={task.branch}>
              {task.branch.replace(/^agent\//, "")}
            </span>
          </MetaItem>
        )}

        {task.prUrl && /^https?:/.test(task.prUrl) && (
          <MetaItem label={t("agents.task.prUrl")}>
            <a
              href={task.prUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex max-w-56 items-center gap-1 font-medium text-link hover:underline"
            >
              <span className="truncate">{task.prUrl.replace(/^https?:\/\/(www\.)?(github\.com\/)?/, "")}</span>
              <ExternalLink size={12} className="shrink-0" />
            </a>
          </MetaItem>
        )}

        {task.requiredCapabilities.length > 0 && (
          <MetaItem label={t("agents.task.capabilities")}>
            <span className="font-medium text-ink">{task.requiredCapabilities.join(", ")}</span>
          </MetaItem>
        )}

        {task.pendingHandoffToName && (
          <MetaItem label={t("agents.task.handoffNote")}>
            <span className="font-medium text-ink">→ {task.pendingHandoffToName}</span>
          </MetaItem>
        )}

        {!hasMeta && <span className="sr-only" />}
      </dl>

      {actAgent.error && (
        <div className="px-5 py-2">
          <ErrorText error={actAgent.error} />
        </div>
      )}
    </div>
  );
}

const Property = ({ label, wide, children }: { label: string; wide?: boolean; children: ReactNode }) => (
  <div className={`max-w-full min-w-0 ${wide ? "max-sm:col-span-2" : ""}`}>
    <dt className="mb-1 text-[11.5px] font-medium text-dim">{label}</dt>
    <dd className="min-h-7 min-w-0 text-[13.5px] font-medium text-ink">{children}</dd>
  </div>
);

const MetaItem = ({ label, children }: { label: string; children: ReactNode }) => (
  <div className="inline-flex max-w-full min-w-0 items-center gap-2">
    <dt className="shrink-0 text-[12px] text-dim">{label}</dt>
    <dd className="min-w-0">{children}</dd>
  </div>
);

const TONES = {
  red: { icon: "text-bad", ring: "border-bad/25", badge: "bg-bad/10 text-bad" },
  amber: { icon: "text-warn", ring: "border-warn/25", badge: "bg-warn/12 text-warn" },
  blue: { icon: "text-link", ring: "border-accent/25", badge: "bg-accent/10 text-link" },
} as const;

function Notice({ tone, icon: Icon, data, children }: { tone: keyof typeof TONES; icon: LucideIcon; data?: Record<string, string>; children: ReactNode }) {
  return (
    <div className={`${cardClass} flex gap-3.5 border ${TONES[tone].ring} p-4 @3xl:p-5`} {...data}>
      <span className={`mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg ${TONES[tone].badge}`}>
        <Icon size={16} strokeWidth={2} />
      </span>
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  );
}

/** Why the task stands still; what the computer said about it is there for those who want it. */
function Stopped({ task }: { task: AgentTaskInfo }) {
  const { allAgents } = useAgentSpace();
  const waiting = task.status === "blocked" && task.waitsFor === "quota";
  const reason = task.blockedReason!;
  const failed = failure(reason);
  const assignee = task.assigneeAgentId ? allAgents.find((a) => a.id === task.assigneeAgentId) : undefined;
  const probe = task.blockedProbe ?? (waiting || /^(Signed out|Quota exhausted):/i.test(reason) ? assignee?.quota?.probe : null) ?? null;
  return (
    <Notice tone={waiting ? "amber" : "red"} icon={waiting ? Clock : AlertTriangle} data={{ "data-blocked-reason": "" }}>
      {failed ? (
        <p className="text-[15px] font-semibold text-ink">{failed.said}</p>
      ) : (
        <RichText
          className="text-[14.5px] font-medium"
          text={[blockedText(reason), waiting && task.resumesAt && t("agents.quota.until", { time: clock(task.resumesAt) })].filter(Boolean).join(" · ")}
        />
      )}
      {failed?.detail && (
        <details className="group mt-1.5 text-[13.5px]" data-blocked-detail>
          <summary className="inline-flex cursor-pointer list-none items-center gap-1 rounded text-link outline-none focus-visible:ring-2 focus-visible:ring-accent [&::-webkit-details-marker]:hidden">
            {t("agents.blocked.detail")}
            <ChevronRight size={14} className="transition-transform group-open:rotate-90" />
          </summary>
          <pre className="mt-2 max-h-72 overflow-auto rounded-xl bg-fill px-4 py-3 text-[12.5px] leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]">
            {failed.detail}
          </pre>
        </details>
      )}
      {probe && <ProbeDetails probe={probe} collapsible defaultOpen />}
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
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-[14.5px]">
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
        <span className="text-[14.5px]">{t("agents.invite.waiting", { owner: i.ownerName, agent: i.name })}</span>
      </Notice>
    ),
  );
}

/** Refined QuestionCard with structured selectable option rows instead of clunky pill blobs. */
function QuestionCard({ task, asked }: { task: AgentTaskInfo; asked: NonNullable<AgentTaskInfo["openQuestion"]> }) {
  const { spaceId, canComment } = useAgentSpace();
  const send = useAgentAction(spaceId);
  const { body: text, setBody: setText, files, deliver } = useDraft(spaceId, asked.id);
  const { question: q } = asked;
  const people = forPeople(asked);
  const rounds = isRounds(asked.body);
  const answer = (body: string) =>
    (body.trim() || files.ids.length > 0) &&
    !files.pending &&
    void deliver(send.mutateAsync({ path: "/messages", body: { taskId: task.id, replyToId: asked.id, body: body.trim(), fileIds: files.ids } }));
  const time = clock(q.deadline);
  const choices = rounds ? [t("agents.question.goOn")] : q.options;

  return (
    <Notice tone={people ? "amber" : "blue"} icon={HelpCircle} data={{ "data-question": asked.id }}>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
        <span className="text-[15px] font-semibold tracking-tight text-ink">
          {people ? t("agents.question.yours") : t("agents.question.asked", { name: q.askedName ?? "" })}
        </span>
        {!rounds && <span className="text-[13px] font-medium text-dim">{asked.byName}</span>}
        <Ago at={asked.askedAt} className="text-[12px] text-dim/80" />
      </div>

      <RichText text={rounds ? t("agents.question.rounds") : asked.body} className="mt-2 text-[14.5px] leading-[1.65] text-ink/90" />

      {canComment && (
        <>
          {choices.length > 0 && (
            <div className="mt-3.5 grid gap-2">
              {choices.map((option, idx) => {
                const isRec = option === q.recommended;
                return (
                  <button
                    key={option}
                    type="button"
                    disabled={send.isPending}
                    onClick={() => answer(option)}
                    className={`group flex w-full items-center gap-3 rounded-xl border px-3.5 py-2.5 text-left transition-all outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50 ${
                      isRec
                        ? "border-accent/35 bg-accent/[0.04] hover:border-accent/60 hover:bg-accent/[0.08]"
                        : "border-line bg-canvas/55 hover:border-ink/20 hover:bg-card hover:shadow-[0_2px_8px_rgb(15_23_42/0.05)]"
                    }`}
                    data-question-option
                  >
                    <span
                      className={`flex size-6 shrink-0 items-center justify-center rounded-lg text-[12px] font-semibold tabular-nums transition-colors ${
                        isRec ? "bg-accent text-white" : "bg-card text-dim shadow-[0_1px_1px_rgb(15_23_42/0.06),0_0_0_1px_var(--ag-line)] group-hover:text-ink"
                      }`}
                    >
                      {idx + 1}
                    </span>
                    <span className="min-w-0 flex-1 text-[14px] leading-snug font-medium text-ink [overflow-wrap:anywhere]">{option}</span>
                    {isRec && (
                      <span className="shrink-0 rounded-md bg-accent/12 px-2 py-0.5 text-[11.5px] font-semibold text-link">
                        {t("agents.question.recommended")}
                      </span>
                    )}
                    <ArrowRight size={14} className="shrink-0 text-dim/40 transition-transform group-hover:translate-x-0.5 group-hover:text-ink" aria-hidden />
                  </button>
                );
              })}
            </div>
          )}

          <form
            {...files.target}
            className="mt-3.5 space-y-2"
            onSubmit={(e) => {
              e.preventDefault();
              answer(text);
            }}
          >
            <ChosenFiles files={files} />
            <div
              className={`flex items-center gap-1.5 rounded-xl border border-line bg-canvas/70 p-1.5 pl-3 transition-all focus-within:border-accent focus-within:bg-card focus-within:ring-2 focus-within:ring-accent/15 ${
                files.over ? "ring-2 ring-accent" : ""
              }`}
            >
              <input
                value={text}
                onChange={(e) => setText(() => e.target.value)}
                placeholder={t("agents.question.answer")}
                aria-label={t("agents.question.answer")}
                className="min-w-0 flex-1 bg-transparent text-[14px] text-ink outline-none placeholder:text-dim"
                data-question-answer
              />
              <AttachButton files={files} />
              <Button
                type="submit"
                small
                className="h-8 rounded-lg px-3.5 text-[13px]"
                disabled={(!text.trim() && !files.ids.length) || files.pending || send.isPending}
              >
                {t("agents.message.send")}
              </Button>
            </div>
          </form>
        </>
      )}

      {!q.hung && (
        <p className="mt-2.5 text-[12px] text-dim/80">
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
        <h2 className={`mb-2 px-0.5 ${headingClass}`}>{title}</h2>
        <div className={`${cardClass} divide-y divide-line overflow-hidden`}>{items}</div>
      </section>
    );
  const list = (items: AgentTaskInfo[]) =>
    items.map((x) => (
      <button key={x.id} type="button" onClick={() => openTask(x.id)} className={linkClass}>
        <span className="min-w-0 flex-1 truncate font-medium">{x.title}</span>
        <StatusText status={x.status} className="text-[12.5px]" />
        <ChevronRight size={15} className="shrink-0 text-dim/70" />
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
            <ChevronRight size={15} className="shrink-0 text-dim/70" />
          </Link>
        )),
      )}
    </>
  );
}

/** What can be done with a task where it stands: hide redundant Unblock when waiting on an open question. */
function TaskActions({
  task,
  waitingForAnswer,
  onEdit,
  onSendBack,
}: {
  task: AgentTaskInfo;
  waitingForAnswer: boolean;
  onEdit: () => void;
  onSendBack: () => void;
}) {
  const { spaceId } = useAgentSpace();
  const act = useAgentAction(spaceId);
  const setStatus = (status: string) => act.mutate({ path: `/tasks/${task.id}`, method: "PATCH", body: { status } });
  const accept = () => act.mutate({ path: `/tasks/${task.id}/review`, body: { verdict: "approve", comment: t("agents.task.accept") } });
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
        {task.status === "in_review" && (
          <>
            <Button small variant="plain" onClick={onSendBack} data-task-send-back>
              {t("agents.task.requestChanges")}
            </Button>
            <Button small onClick={accept} disabled={act.isPending} data-task-accept>
              {t("agents.task.accept")}
            </Button>
          </>
        )}
        {task.status === "blocked" && !waitingForAnswer && (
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
