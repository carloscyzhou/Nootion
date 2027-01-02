import { useEffect, useRef, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import {
  AlertTriangle,
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronRight,
  Circle,
  CircleAlert,
  Clock,
  ExternalLink,
  FileDiff,
  FileText,
  HelpCircle,
  Loader2,
  Maximize2,
  Pause,
  Play,
  UserPlus,
  type LucideIcon,
} from "lucide-react";
import { chosenModel, leftOrHalf, LOW, projectRepositories, runFor, t, type AgentInfo, type AgentTaskInfo, type AgentTaskRun, type AgentToolUse, type TaskExecutionRound, type TaskRevision } from "@nootion/shared";
import { ErrorText, Modal } from "../components/ui";
import { Badge } from "../ui/badge";
import { Empty } from "../ui/empty";
import { ask } from "../lib/confirm";
import { useWorkspacePages } from "../lib/queries";
import { pageTitle } from "../lib/tree";
import {
  blockedText,
  criteriaOf,
  failure,
  forPeople,
  holdersOf,
  isReviewing,
  isRounds,
  mayChange,
  resultText,
  STEPS,
  stepStates,
  testText,
  spacePath,
  useAgentAction,
  useAgentSpace,
} from "./data";
import { isAtWork } from "./Board";
import { CollaborationView } from "./CollaborationView";
import { AttachButton, ChosenFiles, FileList, moveDraft, useDraft, useFiles, type Files } from "./Files";
import type { FileLinkTarget } from "./fileLinks";
import { FilePreviewProvider, WorkspaceFilesDrawer } from "./FileViewer";
import { AgentCascadeMenu, CASCADE_POPOVER_WIDTH, canChooseEffort, canChooseModel, EffortPicker, ModelPicker, runsWith } from "./ModelPicker";
import { PageTree } from "./PageTree";
import { agentState, Ago, areaClass, Button, cardClass, Clamp, clock, headingClass, IconButton, Picker, Segments, StatusText, titleClass } from "./parts";
import { AgentsPicker, PriorityPicker, ProjectPicker, ReviewMode, TasksPicker } from "./pickers";
import { Popover } from "../database/Popover";
import { ProbeDetails } from "./ProbeDetails";
import { useMobileHeader } from "./mobileHeader";
import { RichText } from "./RichText";
import { Section } from "./Split";
import { TaskCollabPane } from "./TaskCollabPane";
import { ProgressSection, TaskToolSlice, toolsForRound } from "./ToolLog";
import { api, LIVE_TIMEOUT_MS } from "../lib/api";
import { SkeletonLines } from "../components/Skeleton";
import { UsageTable, usageText, withRest } from "./Usage";

/** A task out of the list, with what the list leaves out. What both have is taken from the list: it is refreshed with the rest. */
export function TaskPage({ task }: { task: AgentTaskInfo }) {
  const { spaceId } = useAgentSpace();
  const whole = useQuery({
    queryKey: ["agents", spaceId, "task", task.id],
    queryFn: async () => (await api<{ task: AgentTaskInfo }>(spacePath(spaceId, `/tasks/${task.id}`), { timeoutMs: LIVE_TIMEOUT_MS })).task,
    enabled: !!task.brief,
  });
  if (!task.brief) return <TaskView task={task} />;
  if (!whole.data)
    return whole.error ? (
      <Empty icon={CircleAlert} title={t("agents.loadFailed")} text={whole.error.message} action={<Button onClick={() => void whole.refetch()}>{t("connectors.retry")}</Button>} />
    ) : (
      <SkeletonLines count={6} className="p-6" />
    );
  const { description, acceptanceCriteria, handoff, handoffNote, completionSummary, revisions, rounds } = whole.data;
  return <TaskView task={{ ...task, brief: undefined, description, acceptanceCriteria, handoff, handoffNote, completionSummary, revisions, rounds }} />;
}

export function TaskView({ task }: { task: AgentTaskInfo }) {
  const space = useAgentSpace();
  const mobileHeader = useMobileHeader();
  const { spaceId, openTask, tasks } = space;
  const canEdit = !task.readOnly && mayChange(space, task);
  const [editing, setEditing] = useState(false);
  const [mobileTab, setMobileTab] = useState<"details" | "activity">("details");
  const [filesOpen, setFilesOpen] = useState(false);
  const [fileTarget, setFileTarget] = useState<FileLinkTarget | null>(null);
  const openFilePreview = (target: FileLinkTarget) => {
    setFileTarget(target);
    setFilesOpen(true);
  };
  const changedCount = task.activity?.files?.length ?? task.handoff?.files.length ?? 0;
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

  // As wide as its pane, not as the page.
  const showProgress = task.steps.length > 0 || isAtWork(task) || (task.activity?.toolCalls ?? 0) > 0 || !!task.activity?.tools.length;
  const detailsBody = (
    <div className="@container space-y-5">
      <div className="space-y-3 empty:hidden">
        <HandingOver task={task} asked={patch.isPending ? patch.variables?.body : undefined} />
        <Invitations task={task} />
        {task.status === "paused" && task.paused && (
          <Notice tone="amber" icon={Pause} data={{ "data-paused": "" }}>
            <p className="flex min-h-7 items-center text-sm font-semibold text-ink">
              {t("agents.task.pausedBy", { name: task.paused.byName, time: clock(task.paused.at) })}
            </p>
          </Notice>
        )}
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
          {showProgress && (
            <Part title={t("agents.task.progress")} data="progress">
              <ProgressSection task={task} />
            </Part>
          )}
          {task.rounds && task.rounds.length > 0 && (
            <Part title={t("agents.task.rounds")} data="rounds">
              <ul className="divide-y divide-line" data-task-rounds>
                {task.rounds.map((round) => (
                  <RoundRow key={round.round} task={task} round={round} />
                ))}
              </ul>
            </Part>
          )}
          {task.handoff && <Handoff task={task} />}
          {task.relations && task.relations.length > 0 && (
            <Part title={t("agents.task.relations")} data="relations">
              <ul className="divide-y divide-line">
                {task.relations.map((rel) => {
                  const otherId = rel.fromTaskId === task.id ? rel.toTaskId : rel.fromTaskId;
                  const otherTitle = rel.fromTaskId === task.id ? rel.toTitle : rel.fromTitle;
                  const otherOwner = rel.fromTaskId === task.id ? rel.toOwnerName : rel.fromOwnerName;
                  return (
                    <li key={rel.id} className="flex h-9 items-center justify-between gap-2 text-sm">
                      <button
                        type="button"
                        onClick={() => openTask(otherId)}
                        className="min-w-0 flex-1 truncate text-left text-link hover:underline"
                        title={otherTitle ?? otherId}
                      >
                        {otherTitle ?? otherId}
                      </button>
                      <span className="shrink-0 text-xs text-dim whitespace-nowrap">
                        {t(`agents.task.relation.${rel.relationType}`)}
                        {otherOwner ? ` · ${otherOwner}` : ""}
                      </span>
                    </li>
                  );
                })}
              </ul>
            </Part>
          )}
          {task.revisions && task.revisions.length > 0 && <Revisions revisions={task.revisions} />}
          <CollaborationView task={task} />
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
              <div className="space-y-3">
                {task.description && (
                  <Clamp max={300}>
                    <RichText text={task.description} />
                  </Clamp>
                )}
                <FileList files={task.files} />
              </div>
            </Part>
          )}
          {criteria.length > 0 && (
            <Part title={t("agents.task.acceptance")} data="criteria">
              <ul className="space-y-2.5">
                {criteria.map((line, i) => (
                  <li key={i} className="flex gap-3">
                    {task.status === "done" ? (
                      <CheckCircle2 size={17} className="mt-1 shrink-0 text-good" />
                    ) : (
                      <Circle size={17} strokeWidth={1.75} className="mt-1 shrink-0 text-dim/50" />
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
    <FilePreviewProvider onOpenFile={openFilePreview}>
      <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden" data-agent-task-view={task.id}>
      {/* Compact, refined fixed Task Header Bar */}
      <div className={`shrink-0 border-b border-line bg-card px-3.5 py-3 @3xl:px-6 ${mobileHeader.compact ? "max-md:hidden" : ""}`}>
        <div className="flex flex-col gap-x-6 gap-y-2.5 @3xl:flex-row @3xl:items-start @3xl:justify-between">
          <div className="min-w-0 flex-1">
            <div className="mb-1 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs">
              <StatusBadge task={task} />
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
              <h1 title={task.title} className="h-7 truncate text-xl font-semibold tracking-tight text-ink">{task.title}</h1>
            )}
            {!editing && task.status === "proposed" && (
              <p className="mt-1 text-sm text-dim [overflow-wrap:anywhere]">
                {t("agents.task.proposalReason", { name: task.createdByName || t("agents.someone") })}
              </p>
            )}
            {!editing && task.status === "in_review" && !task.reviewerAgentId && (
              <p className="mt-1 text-sm text-dim">{t("agents.task.manualReason")}</p>
            )}
          </div>
          {!editing && (
            <div className="flex min-w-0 flex-wrap items-center gap-2 @3xl:max-w-2/3">
              <Button
                small
                variant="plain"
                onClick={() => {
                  setFileTarget(null);
                  setFilesOpen(true);
                }}
                data-task-open-files=""
              >
                <FileDiff size={15} />
                <span>{t("agents.files.changes")}</span>
                {changedCount > 0 && <span className="text-xs text-dim tabular-nums">{changedCount}</span>}
              </Button>
              {task.readOnly && (
                <>
                  <Badge>{t("agents.task.readOnly")}</Badge>
                  <Button
                    small
                    variant="plain"
                    onClick={() =>
                      patch.mutate(
                        {
                          path: `/tasks/${task.id}/continue`,
                          method: "POST",
                          body: {
                            title: `${task.title} (${t("agents.task.newFromTask")})`,
                            description: "",
                            acceptanceCriteria: task.acceptanceCriteria || task.title,
                            continuationMode: "new_session_summary",
                            relationType: "reference",
                            splitApproved: true,
                          },
                        },
                        {
                          onSuccess: (res: unknown) => {
                            const created = (res as { task?: AgentTaskInfo })?.task;
                            if (created) openTask(created.id);
                          },
                        },
                      )
                    }
                    disabled={patch.isPending}
                    data-task-new-from
                  >
                    {t("agents.task.newFromTask")}
                  </Button>
                </>
              )}
              {canEdit && (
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
              { value: "activity", label: t("agents.collab.exchanges") },
            ]}
            value={mobileTab}
            onChange={setMobileTab}
          />
        </div>
      </div>

      <div className="grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)] overflow-hidden @4xl:grid-cols-[minmax(0,1fr)_25rem] @6xl:grid-cols-[minmax(0,1fr)_28rem]">
        <div
          className={`ag-scroll min-h-0 overflow-y-auto overscroll-contain px-3.5 py-4 @4xl:block @4xl:px-5 @4xl:py-5 @6xl:px-7 ${mobileTab === "details" ? "" : "hidden"}`}
          onScroll={(e) =>
            mobileHeader.reportScroll(e.currentTarget.scrollTop, {
              scrollHeight: e.currentTarget.scrollHeight,
              clientHeight: e.currentTarget.clientHeight,
            })
          }
        >
          {detailsBody}
        </div>
        <section
          className={`min-h-0 min-w-0 flex-col overflow-hidden pt-3.5 @4xl:flex @4xl:border-l @4xl:border-line @4xl:bg-card/55 @4xl:pt-4 ${mobileTab === "activity" ? "flex" : "hidden"}`}
          aria-label={t("agents.collab.exchanges")}
        >
          <h2 className={`mb-3 hidden shrink-0 px-4 @4xl:block ${headingClass}`}>{t("agents.collab.exchanges")}</h2>
          <TaskCollabPane
            key={task.id}
            task={task}
            sendBack={sendBack}
            onSentBack={() => setSendBack(0)}
            onScrollTop={(top, metrics) => mobileHeader.reportScroll(top, metrics)}
          />
        </section>
      </div>
      {filesOpen && (
        <WorkspaceFilesDrawer
          spaceId={spaceId}
          scope={{ kind: "task", id: task.id, repository: task.project?.repository }}
          repositories={projectRepositories(space.projects.find((p) => p.id === task.project?.id))}
          open={filesOpen}
          target={fileTarget}
          onSelectTarget={setFileTarget}
          onClose={() => setFilesOpen(false)}
        />
      )}
    </div>
    </FilePreviewProvider>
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
  paused: "bg-warn/10 text-warn",
  handoff_pending: "bg-accent/10 text-link",
};

function StatusBadge({ task }: { task: AgentTaskInfo }) {
  const { allAgents } = useAgentSpace();
  const reviewing = isReviewing(task, allAgents);
  return (
    <span className={`inline-flex h-6 shrink-0 items-center whitespace-nowrap rounded-md px-2 text-xs font-semibold ${reviewing ? "bg-accent/10 text-link" : STATUS_PILL[task.status]}`}>
      {reviewing ? t("agents.status.reviewingNow") : t(`agents.status.${task.status}`)}
    </span>
  );
}

/** What was asked for, before and after each change. In the card each is cut to a few lines; enlarged, all of it is there to read. */
function Revisions({ revisions }: { revisions: TaskRevision[] }) {
  const [large, setLarge] = useState(false);
  const title = t("agents.task.revisions");
  const list = (whole: boolean) => (
    <ul className="divide-y divide-line">
      {revisions.map((rev) => {
        const fields = (["title", "description", "acceptanceCriteria", "priority"] as const).filter(
          (k) => rev.before[k] !== undefined || rev.after[k] !== undefined,
        );
        return (
          <li key={rev.version} className="py-2 text-xs">
            <div className="flex items-center justify-between gap-2">
              <span className="min-w-0 truncate font-medium text-ink tabular-nums">
                v{rev.version} · {rev.actorName ?? rev.actorType}
              </span>
              <span className="shrink-0 text-dim">{clock(rev.at)}</span>
            </div>
            {rev.reason && <p className="mt-1 text-dim [overflow-wrap:anywhere]">{rev.reason}</p>}
            {fields.length > 0 && (
              <div className={`mt-1.5 space-y-1.5 rounded-lg bg-fill p-2 ${whole ? "" : "max-h-28 overflow-y-auto"}`}>
                {fields.map((field) => (
                  <div key={field} className="space-y-0.5">
                    <div className="font-medium text-ink">{t(`agents.task.field.${field}`)}</div>
                    {rev.before[field] !== undefined && (
                      <div className="whitespace-pre-wrap text-dim [overflow-wrap:anywhere]">
                        <span className="font-medium">{t("agents.task.revisionBefore")}: </span>
                        {rev.before[field] || "–"}
                      </div>
                    )}
                    {rev.after[field] !== undefined && (
                      <div className="whitespace-pre-wrap text-ink [overflow-wrap:anywhere]">
                        <span className="font-medium">{t("agents.task.revisionAfter")}: </span>
                        {rev.after[field] || "–"}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
  return (
    <Part
      title={title}
      data="revisions"
      action={
        <IconButton label={t("agents.files.open", { name: title })} onClick={() => setLarge(true)} className="size-8" data-revisions-enlarge="">
          <Maximize2 size={16} />
        </IconButton>
      }
    >
      <div className="ag-scroll max-h-96 overflow-y-auto overscroll-contain">{list(false)}</div>
      {large && (
        <Modal title={title} wide="full" contained onClose={() => setLarge(false)}>
          {list(true)}
        </Modal>
      )}
    </Part>
  );
}

/** One execution round. The summary stays on one line until opened. */
function RoundRow({ task, round }: { task: AgentTaskInfo; round: TaskExecutionRound }) {
  const { spaceId } = useAgentSpace();
  const latest = round.round === task.rounds?.at(-1)?.round;
  const active = latest && isAtWork(task);
  // What the one at work does is above, under the progress.
  const [open, setOpen] = useState(latest && !active);
  const toolsQuery = useQuery({
    queryKey: ["agents", spaceId, "task-tools", task.id],
    queryFn: () => api<{ tools: AgentToolUse[] }>(spacePath(spaceId, `/tasks/${task.id}/tools`)),
    enabled: open,
    refetchInterval: open && active ? 5000 : false,
  });
  const knownTools = toolsQuery.data?.tools ?? task.activity?.tools ?? [];
  const tools = toolsForRound(knownTools, round, task.rounds ?? []);
  return (
    <li className="py-1 text-xs">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="flex h-9 w-full min-w-0 items-center gap-2 rounded-lg px-1 text-left outline-none hover:bg-fill focus-visible:ring-2 focus-visible:ring-accent"
        data-task-round={round.round}
      >
        <ChevronRight size={14} className={`shrink-0 text-dim transition-transform ${open ? "rotate-90" : ""}`} aria-hidden />
        <span className="shrink-0 font-medium text-ink tabular-nums">
          #{round.round} · {t(`agents.task.roundKind.${round.kind}`)}
        </span>
        {round.reviewDecision && (
          <span className={`shrink-0 font-medium ${round.reviewDecision === "approve" ? "text-good" : "text-warn"}`}>
            {t(round.reviewDecision === "approve" ? "agents.task.reviewApproved" : "agents.task.reviewChangesRequested")}
          </span>
        )}
        <span className="min-w-0 flex-1 truncate text-dim" title={round.resultSummary ?? undefined}>
          {round.resultSummary || round.agentName || ""}
        </span>
      </button>
      {open && (
        <div className="space-y-1.5 pb-2 pl-6 text-dim" data-task-round-detail={round.round}>
          {round.agentName && <p className="truncate text-ink" title={round.agentName}>{round.agentName}</p>}
          {round.resultSummary && <Clamp max={120}><p className="whitespace-pre-wrap text-ink [overflow-wrap:anywhere]">{round.resultSummary}</p></Clamp>}
          {round.reviewComment && <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{round.reviewComment}</p>}
          {round.testResult && <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{round.testResult}</p>}
          <p className="tabular-nums">
            {t("agents.task.roundCommits", { count: round.commits.length })} · {t("agents.task.roundTokens", { count: round.tokensUsed })}
          </p>
          {round.commits.length > 0 && (
            <ul className="space-y-0.5">
              {round.commits.map((commit) => (
                <li key={commit.id} className="truncate" title={commit.title}>
                  {commit.id.slice(0, 8)} {commit.title}
                </li>
              ))}
            </ul>
          )}
          {toolsQuery.isError ? (
            <button type="button" className="h-8 text-xs text-bad" onClick={() => void toolsQuery.refetch()}>
              {toolsQuery.error.message} {t("agents.chat.retry")}
            </button>
          ) : toolsQuery.isPending && !knownTools.length ? (
            <div className="h-8 animate-pulse text-xs text-dim motion-reduce:animate-none">{t("common.loading")}</div>
          ) : tools.length ? (
            <TaskToolSlice task={task} tools={tools} round={round.round} active={active} />
          ) : (
            <p>{t("agents.tools.empty")}</p>
          )}
        </div>
      )}
    </li>
  );
}

/** Sleek, compact inline step progression instead of a bulky top stepper card. */
function InlineTrack({ task }: { task: AgentTaskInfo }) {
  const states = stepStates(task);
  const who = [task.sourceChatTitle ?? task.createdByName, task.assigneeName, null, task.reviewChatTitle ?? task.sourceChatTitle ?? task.reviewerName, null];
  const when = [task.createdAt, task.claimedAt, null, null, task.finishedAt];
  const status = t(`agents.status.${task.status}`);
  return (
    <ol aria-label={status} className="hidden items-center gap-1 text-xs text-dim sm:inline-flex">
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
                {state === "past" ? <Check size={9} strokeWidth={3} /> : state === "problem" ? <span className="text-xs font-bold">!</span> : null}
              </span>
              <span>{label}</span>
            </span>
          </li>
        );
      })}
    </ol>
  );
}

const Part = ({ title, data, action, children }: { title: string; data: string; action?: ReactNode; children: ReactNode }) => (
  <section data-part={data} className={`${cardClass} p-4 @3xl:p-5`}>
    <div className="mb-3 flex items-center justify-between gap-2">
      <h2 className={headingClass}>{title}</h2>
      {action}
    </div>
    {children}
  </section>
);

/** Fills its cell: the value begins where the label does, and all arrows stand at the end of their column. */
const CELL_PICKER = "h-8 w-[calc(100%+1rem)]";

/** What its command line was really started with; while it runs, whether that isn't what is set now. */
function Ran({ task, ran, agent }: { task: AgentTaskInfo; ran: AgentTaskRun; agent: AgentInfo }) {
  const name = ({ model, effort }: { model: string; effort: string }) => runsWith({ tuning: agent.tuning, model, effort });
  const set = runFor(agent, { ...task, dependsOnCount: task.dependsOn.length, mode: "implement" });
  const other = isAtWork(task) && !ran.saves && !set.saves && name(set) !== name(ran);
  const says = other ? t("agents.task.ran.other", { ran: name(ran), set: name(set) }) : name(ran);
  return (
    <span className={`flex min-w-0 items-center gap-1.5 ${other ? "text-warn" : ""}`} title={says} aria-label={says} data-ran={other ? "other" : "as-set"}>
      {other && <AlertTriangle size={14} className="shrink-0" aria-hidden />}
      <span className="truncate">{name(ran)}</span>
    </span>
  );
}

/** What is set for the task, and what it took so far: one grid, every cell a label over a value of the same height. */
function Properties({ task, canEdit, update }: { task: AgentTaskInfo; canEdit: boolean; update: (body: Record<string, unknown>) => void }) {
  const { projects, agents, allAgents } = useAgentSpace();
  const fixed = !canEdit || task.status === "done" || task.status === "cancelled";
  const projectId = task.project?.id ?? null;
  const holderIds = holdersOf(task);
  const cli = agents.find((a) => holderIds.includes(a.id) && a.scope !== "conversation" && !a.parentAgentId);
  const size = { ...task, dependsOnCount: task.dependsOn.length };
  const usual = cli && chosenModel(cli);
  // As the task says, else as its agent is set.
  const run = cli && { tuning: cli.tuning, presets: cli.presets, plan: cli.plan, model: task.model || cli.model, effort: task.effort };
  const states = allAgents
    .filter((a) => holderIds.includes(a.id) && !a.revokedAt)
    .map((a) => (holderIds.length > 1 ? `${a.name}: ${agentState(a)}` : agentState(a)))
    .join(" · ");
  const used = usageText(task.tokensUsed);
  const limitBy = !task.tokenBudgetBy
    ? task.tokenBudget
      ? t("agents.task.budget.unknown")
      : ""
    : task.tokenBudgetBy.type === "space"
      ? t("agents.task.budget.space")
      : t("agents.task.budget.by", { name: task.tokenBudgetBy.name ?? t("agents.someone") });
  const ranBy = task.ran && allAgents.find((a) => a.id === (task.assigneeAgentId ?? task.lastSubmittedByAgentId));
  const ranName = (run: { model: string; effort: string }) => (ranBy ? runsWith({ tuning: ranBy.tuning, ...run }) : "");
  const ranSet = ranBy ? runFor(ranBy, { ...task, dependsOnCount: task.dependsOn.length, mode: "implement" }) : null;
  const ranDiffers = !!(task.ran && ranBy && ranSet && isAtWork(task) && !task.ran.saves && !ranSet.saves && ranName(ranSet) !== ranName(task.ran));
  const pr = task.prUrl && /^https?:/.test(task.prUrl) ? task.prUrl : null;

  return (
    <div className={`${cardClass} p-4 @3xl:p-5`} data-properties>
      <dl className="grid grid-cols-2 gap-x-4 gap-y-4 @2xl:grid-cols-4 @3xl:gap-x-6">
        <Property label={t("agents.task.assignees")} aside={states}>
          <AgentsPicker
            bare
            arrow
            className={CELL_PICKER}
            disabled={fixed}
            projectId={projectId}
            one={!!task.claimedAt && !!task.assigneeAgentId}
            value={[...holderIds, ...(task.assigneeAgentId ? [] : task.invited.map((i) => i.agentId))]}
            onChange={(assigneeAgentIds) => update({ assigneeAgentIds })}
          />
        </Property>
        {cli && canChooseModel(cli) && (
          <Property label={t("agents.model")}>
            <ModelPicker
              agent={{ tuning: cli.tuning, presets: cli.presets, plan: cli.plan, quota: cli.quota, kind: cli.kind, model: task.model, effort: task.effort }}
              usual={usual?.model}
              task={size}
              disabled={fixed}
              onChange={update}
              className={CELL_PICKER}
            />
          </Property>
        )}
        {cli && run && canChooseEffort({ ...run, effort: task.effort || cli.effort }) && (
          <Property label={t("agents.effort")}>
            <EffortPicker agent={run} usual={usual?.effort} task={size} disabled={fixed} onChange={update} className={CELL_PICKER} />
          </Property>
        )}
        {ranDiffers && task.ran && ranBy && (
          <Property label={t("agents.task.ran")}>
            <Ran task={task} ran={task.ran} agent={ranBy} />
          </Property>
        )}
        <Property label={t("agents.task.reviewMode")}>
          <ReviewMode bare arrow className={CELL_PICKER} disabled={fixed} skip={task.skipReview} onChange={update} />
        </Property>
        <Property label={t("agents.task.priority")}>
          <PriorityPicker bare arrow className={CELL_PICKER} disabled={fixed} value={task.priority} onChange={(priority) => update({ priority })} />
        </Property>
        {projects.length > 0 && (
          <Property label={t("agents.project")}>
            <ProjectPicker bare arrow className={CELL_PICKER} disabled={fixed} value={projectId} onChange={(id) => update({ projectId: id })} />
          </Property>
        )}
        {/* Told by agent and in total below, once there is any. */}
        {!task.tokensUsed && (
          <Property label={t("agents.task.usage")}>
            <span className="truncate tabular-nums">{used}</span>
          </Property>
        )}
        <Property label={t("agents.task.budget")} aside={limitBy}>
          <Picker
            bare
            arrow
            className={CELL_PICKER}
            disabled={fixed}
            label={t("agents.task.budget")}
            options={[
              { value: "", label: t("agents.task.budget.none") },
              ...[50_000, 150_000, 300_000, 500_000, 1_000_000].map((n) => ({
                value: String(n),
                label: n >= 1_000_000 ? `${n / 1_000_000}M` : `${n / 1_000}K`,
              })),
              ...(task.tokenBudget && ![50_000, 150_000, 300_000, 500_000, 1_000_000].includes(task.tokenBudget)
                ? [{ value: String(task.tokenBudget), label: task.tokenBudget.toLocaleString("en") }]
                : []),
            ]}
            value={task.tokenBudget ? String(task.tokenBudget) : ""}
            onChange={([next = ""]) => update({ tokenBudget: next ? Number(next) : null })}
            onCustom={(raw) => {
              const m = raw.trim().toLowerCase().match(/^(\d+(?:\.\d+)?)\s*([km])?$/);
              if (!m) return;
              const mult = m[2] === "m" ? 1_000_000 : m[2] === "k" ? 1_000 : 1;
              const n = Math.round(Number(m[1]) * mult);
              if (n >= 1000) update({ tokenBudget: Math.min(1_000_000_000, n) });
            }}
          />
        </Property>
        <Property label={t("agents.task.attempts")}>
          <span className="tabular-nums">{task.attemptCount}</span>
        </Property>
        {task.branch && (
          <Property label={t("agents.task.branch")}>
            <span className="truncate font-mono text-xs" title={task.branch}>
              {task.branch.replace(/^agent\//, "")}
            </span>
          </Property>
        )}
        {pr && (
          <Property label={t("agents.task.prUrl")}>
            <a href={pr} target="_blank" rel="noopener noreferrer" className="flex min-w-0 items-center gap-1 text-link hover:underline">
              <span className="truncate">{pr.replace(/^https?:\/\/(www\.)?(github\.com\/)?/, "")}</span>
              <ExternalLink size={12} className="shrink-0" />
            </a>
          </Property>
        )}
        {task.requiredCapabilities.length > 0 && (
          <Property label={t("agents.task.capabilities")}>
            <span className="truncate" title={task.requiredCapabilities.join(", ")}>
              {task.requiredCapabilities.join(", ")}
            </span>
          </Property>
        )}
      </dl>
      <UsageBy task={task} />
      {task.dispatchNote && (
        <p className="mt-4 border-t border-line pt-4 text-sm text-pretty [overflow-wrap:anywhere]" data-dispatch-note>
          <span className="text-dim">{t("agents.task.dispatchNote")} </span>
          {task.dispatchNote}
        </p>
      )}
    </div>
  );
}

/** Who used how much of the total, with which model. */
function UsageBy({ task }: { task: AgentTaskInfo }) {
  const list = withRest(task.usageBy, task.tokensUsed);
  if (!list.length) return null;
  return (
    <div className="mt-4 border-t border-line pt-2">
      <UsageTable list={list} />
    </div>
  );
}

const Property = ({ label, aside, children }: { label: string; aside?: string; children: ReactNode }) => (
  <div className="min-w-0">
    <dt className="flex h-4 items-center gap-2 text-xs text-dim">
      <span className="shrink-0">{label}</span>
      {aside && (
        <span className="ml-auto min-w-0 truncate" title={aside} data-assignee-state>
          {aside}
        </span>
      )}
    </dt>
    <dd className="mt-1 flex h-8 min-w-0 items-center text-sm font-medium text-ink">{children}</dd>
  </div>
);

/** Shown from the click until the next agent has taken over. */
function HandingOver({ task, asked }: { task: AgentTaskInfo; asked: unknown }) {
  const { allAgents } = useAgentSpace();
  const to = (asked as { assigneeAgentIds?: string[] } | undefined)?.assigneeAgentIds;
  const chosen = to?.find((id) => id !== task.assigneeAgentId);
  const sending = chosen && task.assigneeAgentId ? allAgents.find((a) => a.id === chosen)?.name : undefined;
  const waiting = task.status === "handoff_pending" ? task.pendingHandoffToName : null;
  if (!sending && !waiting) return null;
  const text = sending ? t("agents.chat.switching", { name: sending }) : t("agents.handoff.waiting", { name: waiting! });
  return (
    <div role="status" className={`${cardClass} flex h-12 min-w-0 items-center gap-2.5 px-4 text-sm font-medium text-ink`} data-handing-over={sending ? "sending" : "waiting"}>
      <Loader2 size={16} className="shrink-0 animate-spin text-accent motion-reduce:animate-none" aria-hidden />
      <span className="min-w-0 truncate" title={text}>{text}</span>
    </div>
  );
}

/** From whom to whom it went, and what went with it: whoever goes on reads this, not all that was before. */
function Handoff({ task }: { task: AgentTaskInfo }) {
  const h = task.handoff!;
  const moved = h.toName && h.toName !== h.fromName;
  const kept = t("agents.handoff.kept", { percent: `${h.percent ?? 0}%`, tokens: usageText(h.tokensUsed) });
  const list = (items: string[]) => (items.length ? items.map((x) => `- ${x}`).join("\n") : "");
  const rows: [string, string][] = [
    [t("agents.handoff.next"), h.next ?? ""],
    [t("agents.handoff.stoppedBy"), h.stoppedBy ? blockedText(h.stoppedBy) : ""],
    [t("agents.task.handoffNote"), h.note ?? ""],
    [t("agents.handoff.done"), list(h.done)],
    [t("agents.handoff.left"), list(h.left)],
    [t("agents.task.branch"), h.branch ? `\`${h.branch}\`` : ""],
    [t("agents.handoff.folder"), h.worktree ? `\`${h.worktree}\`` : ""],
    [t("agents.handoff.commits"), list(h.commits.map((c) => `\`${c.id.slice(0, 7)}\` ${c.title}`))],
    [t("agents.handoff.files"), list(h.files.map((f) => `\`${f}\``))],
    [t("agents.task.testResult"), testText(h.testResult)],
  ];
  return (
    <Part title={t("agents.handoff.title")} data="handoff">
      <div className="flex min-h-5 flex-wrap items-center gap-x-3 gap-y-1 text-sm">
        <span className="min-w-0 truncate font-medium">{[h.fromName, moved && h.toName].filter(Boolean).join(" → ")}</span>
        <Badge>{t(`agents.handoff.why.${h.why}`)}</Badge>
        <Ago at={h.at} className="ml-auto shrink-0 text-xs text-dim" />
      </div>
      <p className="mt-1 text-xs text-dim tabular-nums">
        {[kept, h.acceptedAt ? t("agents.handoff.accepted", { time: clock(h.acceptedAt) }) : moved && t("agents.handoff.waiting", { name: h.toName! })].filter(Boolean).join(" · ")}
      </p>
      <div className="mt-4">
        <Clamp max={200}>
          <dl className="space-y-3">
            {rows
              .filter(([, value]) => value)
              .map(([label, value]) => (
                <div key={label} className="grid gap-x-4 gap-y-1 @3xl:grid-cols-[6rem_minmax(0,1fr)]">
                  <dt className="text-xs leading-6 text-dim">{label}</dt>
                  <dd className="min-w-0">
                    <RichText text={value} className="text-sm" />
                  </dd>
                </div>
              ))}
          </dl>
        </Clamp>
      </div>
    </Part>
  );
}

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
        <p className="text-sm font-semibold text-ink">{failed.said}</p>
      ) : (
        <RichText
          className="text-sm font-medium"
          text={[blockedText(reason), waiting && task.resumesAt && t("agents.quota.until", { time: clock(task.resumesAt) })].filter(Boolean).join(" · ")}
        />
      )}
      {failed?.detail && (
        <details className="group mt-1.5 text-sm" data-blocked-detail>
          <summary className="inline-flex cursor-pointer list-none items-center gap-1 rounded text-link outline-none focus-visible:ring-2 focus-visible:ring-accent [&::-webkit-details-marker]:hidden">
            {t("agents.blocked.detail")}
            <ChevronRight size={14} className="transition-transform group-open:rotate-90" />
          </summary>
          <pre className="mt-2 max-h-72 overflow-auto rounded-xl bg-fill px-4 py-3 text-xs leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]">
            {failed.detail}
          </pre>
        </details>
      )}
      {waiting && <SwitchAgent task={task} />}
      {probe && <ProbeDetails probe={probe} collapsible />}
    </Notice>
  );
}

function SwitchAgent({ task }: { task: AgentTaskInfo }) {
  const space = useAgentSpace();
  const act = useAgentAction(space.spaceId);
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const close = () => {
    setOpen(false);
    trigger.current?.focus({ preventScroll: true });
  };
  if (!mayChange(space, task)) return null;
  const others = space.agents
    .filter((a) => a.id !== task.assigneeAgentId && a.scope !== "conversation" && !a.parentAgentId && !a.paused && a.status !== "offline" && leftOrHalf(a) > LOW)
    .sort((a, b) => leftOrHalf(b) - leftOrHalf(a));
  if (!others.length) return null;
  const goingTo = others.find((a) => a.id === (act.variables?.body as { assigneeAgentIds?: string[] } | undefined)?.assigneeAgentIds?.[0])?.name;
  return (
    <div className="mt-3 flex justify-center" data-switch-agent>
      <button type="button" ref={trigger} aria-haspopup="dialog" aria-expanded={open} disabled={act.isPending}
        className="h-9 max-w-full truncate rounded-lg bg-fill px-3 text-sm font-medium text-ink hover:bg-fill-hover focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50"
        onClick={() => setOpen(!open)}>
        {act.isPending && <Loader2 size={14} className="mr-1.5 inline animate-spin text-accent motion-reduce:animate-none" aria-hidden />}
        {act.isPending && goingTo ? t("agents.chat.switching", { name: goingTo }) : t("agents.handoff.switchTo")}
      </button>
      {open && (
        <Popover anchor={trigger.current} width={CASCADE_POPOVER_WIDTH} onClose={close}>
          <AgentCascadeMenu stepThrough agents={others} selectedAgentId={null} selectedModel="" selectedEffort="" onClose={close}
            onSelect={({ agentId, model, effort }) => {
              if (agentId) act.mutate({ path: `/tasks/${task.id}`, method: "PATCH", body: { assigneeAgentIds: [agentId], model, effort } });
            }}
          />
        </Popover>
      )}
      <ErrorText error={act.error} />
    </div>
  );
}

/** Agents of other people offered this task: one's own to answer for, and those still waited for. */
function Invitations({ task }: { task: AgentTaskInfo }) {
  const { spaceId, userId } = useAgentSpace();
  const act = useAgentAction(spaceId);
  return task.invited.map((i) =>
    i.ownerUserId === userId ? (
      <Notice key={i.agentId} tone="blue" icon={UserPlus} data={{ "data-invitation": i.name }}>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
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
        <span className="text-sm">{t("agents.invite.waiting", { owner: i.ownerName, agent: i.name })}</span>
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
        <span className="text-sm font-semibold tracking-tight text-ink">
          {people ? t("agents.question.yours") : t("agents.question.asked", { name: q.askedName ?? "" })}
        </span>
        {!rounds && <span className="text-xs font-medium text-dim">{asked.byName}</span>}
        <Ago at={asked.askedAt} className="text-xs text-dim/80" />
      </div>

      <RichText text={rounds ? t("agents.question.rounds") : asked.body} className="mt-2 text-sm text-ink/90" />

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
                        ? "border-accent/35 bg-accent/5 hover:border-accent/60 hover:bg-accent/10"
                        : "border-line bg-canvas/55 hover:border-ink/20 hover:bg-card"
                    }`}
                    data-question-option
                  >
                    <span
                      className={`flex size-6 shrink-0 items-center justify-center rounded-lg text-xs font-semibold tabular-nums transition-colors ${
                        isRec ? "bg-accent text-white" : "bg-fill text-dim group-hover:text-ink"
                      }`}
                    >
                      {idx + 1}
                    </span>
                    <span className="min-w-0 flex-1 text-sm leading-snug font-medium text-ink [overflow-wrap:anywhere]">{option}</span>
                    {isRec && (
                      <span className="shrink-0 rounded-md bg-accent/12 px-2 py-0.5 text-xs font-semibold text-link">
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
            className="mt-3.5"
            onSubmit={(e) => {
              e.preventDefault();
              answer(text);
            }}
          >
            <div
              className={`rounded-xl border border-line bg-canvas/70 transition-all focus-within:border-accent focus-within:bg-card focus-within:ring-2 focus-within:ring-accent/15 ${
                files.over ? "ring-2 ring-accent" : ""
              }`}
            >
              <ChosenFiles files={files} className="ag-scroll max-h-32 overflow-y-auto overscroll-contain px-3 pt-2.5 pb-1" />
              <div className="flex items-center gap-1.5 p-1.5 pl-3">
                <input
                  value={text}
                  onChange={(e) => setText(() => e.target.value)}
                  placeholder={t("agents.question.answer")}
                  aria-label={t("agents.question.answer")}
                  className="min-w-0 flex-1 bg-transparent text-sm text-ink outline-none placeholder:text-dim"
                  data-question-answer
                />
                <AttachButton files={files} />
                <Button
                  type="submit"
                  small
                  className="h-8 rounded-lg px-3.5 text-xs"
                  disabled={(!text.trim() && !files.ids.length) || files.pending || send.isPending}
                >
                  {t("agents.message.send")}
                </Button>
              </div>
            </div>
          </form>
        </>
      )}

      {!q.hung && (
        <p className="mt-2.5 text-xs text-dim/80">
          {q.defaultAction ? t("agents.question.default", { time, action: q.defaultAction }) : t("agents.question.waits", { time })}
        </p>
      )}
      <ErrorText error={send.error} />
    </Notice>
  );
}

/** The tasks before and under this one, and the pages it is about. */
function TaskLinks({ task }: { task: AgentTaskInfo }) {
  const { spaceId, tasks, projects, openTask } = useAgentSpace();
  const pages = useWorkspacePages(spaceId);
  const before = tasks.filter((x) => task.dependsOn.includes(x.id));
  const under = tasks.filter((x) => x.parentTaskId === task.id);
  const ofProject = projects.find((p) => p.id === task.project?.id)?.pageIds ?? [];
  const linked = (pages.data ?? []).filter((p) => task.relatedPageIds.includes(p.id) || ofProject.includes(p.id));
  const linkClass =
    "flex w-full items-center gap-3 px-4 py-3 text-left text-sm outline-none hover:bg-fill/60 focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset";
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
        <StatusText status={x.status} className="text-xs" />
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

const PAUSABLE: AgentTaskInfo["status"][] = ["todo", "claimed", "in_progress", "blocked", "handoff_pending", "in_review"];

/** What can be done with a task where it stands: hide redundant Unblock when waiting on an open question. */
export function TaskActions({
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
  const { spaceId, openTask } = useAgentSpace();
  const act = useAgentAction(spaceId);
  const setStatus = (status: string) => act.mutate({ path: `/tasks/${task.id}`, method: "PATCH", body: { status } });
  const accept = () => act.mutate({ path: `/tasks/${task.id}/review`, body: { verdict: "approve", comment: t("agents.task.accept") } });
  const closed = task.status === "done" || task.status === "cancelled";

  return (
    <div className="flex min-w-0 flex-col gap-2" data-task-actions>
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
        {PAUSABLE.includes(task.status) && (
          <Button small variant="plain" onClick={() => act.mutate({ path: `/tasks/${task.id}/pause` })} disabled={act.isPending} data-task-pause>
            <Pause size={16} />
            {t("agents.task.pause")}
          </Button>
        )}
        {task.status === "paused" && (
          <Button small onClick={() => act.mutate({ path: `/tasks/${task.id}/resume` })} disabled={act.isPending} data-task-resume>
            <Play size={16} />
            {t("agents.task.resume")}
          </Button>
        )}
        {task.status === "proposed" && (
          <Button small onClick={() => setStatus("todo")} disabled={act.isPending} data-task-approve>
            {t("agents.task.approve")}
          </Button>
        )}
        {/* Also when an agent is to review it: a person's word is the last one. */}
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
        {closed && task.status === "done" && (
          <>
            <Button
              small
              variant="plain"
              onClick={() =>
                act.mutate({
                  path: `/tasks/${task.id}/rework`,
                  body: { reason: t("agents.task.reworkDefaultReason"), continuationMode: "auto" },
                })
              }
              disabled={act.isPending}
              data-task-rework
            >
              {t("agents.task.rework")}
            </Button>
            <Button
              small
              variant="plain"
              onClick={() =>
                act.mutate(
                  {
                    path: `/tasks/${task.id}/continue`,
                    body: {
                      title: `${task.title} (${t("agents.task.continueNew")})`,
                      description: "",
                      acceptanceCriteria: task.acceptanceCriteria || task.title,
                      continuationMode: "auto",
                      relationType: "continuation",
                      splitApproved: true,
                    },
                  },
                  {
                    onSuccess: (res: unknown) => {
                      const created = (res as { task?: AgentTaskInfo })?.task;
                      if (created) openTask(created.id);
                    },
                  },
                )
              }
              disabled={act.isPending}
              data-task-continue
            >
              {t("agents.task.continueNew")}
            </Button>
          </>
        )}
        {closed && task.status !== "done" && (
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
  const space = useAgentSpace();
  const { spaceId, projects } = space;
  const textOnly = !mayChange(space, task);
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
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate({ path: `/tasks/${task.id}`, method: "PATCH", body: textOnly ? { title: draft.title, description: draft.description, acceptanceCriteria: draft.acceptanceCriteria } : { ...draft, fileIds: files.ids } }, { onSuccess: onClose });
      }}
      data-task-edit-form
    >
      {textOnly ? <TaskFields draft={draft} set={set} /> : (
      <div className="grid gap-x-6 gap-y-4 @4xl:grid-cols-[17rem_minmax(0,1fr)]">
        <PageTree
          className="h-80 @max-4xl:order-last @4xl:h-auto"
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
              className="max-w-full"
              value={draft.dependsOn}
              onChange={(dependsOn) => set({ dependsOn })}
            />
          </Labelled>
        </div>
      </div>
      )}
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
      <div className="mb-2 text-sm font-semibold">{label}</div>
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
export function TaskFields({ draft, set, files }: { draft: TaskDraft; set: (part: Partial<TaskDraft>) => void; files?: Files }) {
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
        {/* The pictures are part of what is described: under the words, in the same box. */}
        <div {...files?.target} className={`rounded-xl bg-fill focus-within:ring-2 focus-within:ring-accent ${files?.over ? "ring-2 ring-accent" : ""}`}>
          <textarea
            value={draft.description}
            onChange={(e) => set({ description: e.target.value })}
            placeholder={t("agents.task.description")}
            aria-label={t("agents.task.description")}
            className="block h-60 w-full resize-none overflow-y-auto overscroll-contain bg-transparent px-4 py-3 text-sm outline-none placeholder:text-dim"
            data-task-description
          />
          {files && <>
          <ChosenFiles files={files} preview className="max-h-40 overflow-y-auto overscroll-contain px-4 *:bg-card" />
          <div className="flex h-12 items-center px-2">
            <AttachButton files={files} label />
          </div>
          </>}
        </div>
      </div>
      <Section title={t("agents.task.acceptance")}>
        <textarea
          value={draft.acceptanceCriteria}
          onChange={(e) => set({ acceptanceCriteria: e.target.value })}
          placeholder={t("agents.task.acceptance.hint")}
          aria-label={t("agents.task.acceptance")}
          className={`${areaClass} block h-40 overflow-y-auto overscroll-contain`}
          data-task-acceptance
        />
      </Section>
    </>
  );
}
