import { useEffect, useRef, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowUp, AtSign, ChevronRight, CircleAlert, FileText, MessageSquareText, Trash2, X } from "lucide-react";
import { t, type AgentProject, type AgentTaskInfo, type AgentTaskPriority, type TaskPlan, type TaskPlanItem } from "@nootion/shared";
import { SkeletonBar } from "../components/Skeleton";
import { ErrorText, Modal } from "../components/ui";
import { api, ApiError } from "../lib/api";
import { useKept } from "../lib/kept";
import { useWorkspacePages } from "../lib/queries";
import { pageTitle } from "../lib/tree";
import { Badge } from "../ui/badge";
import { Empty } from "../ui/empty";
import { AgentSpaceProvider, spacePath, useAgentAction, useAgentBoard, useAgentSpace } from "./data";
import { AttachButton, ChosenFiles, useDraft } from "./Files";
import { mentionedAgents, useMentions } from "./Mentions";
import { AgentMark, Button, IconButton, Picker } from "./parts";
import { AgentPicker, AgentsPicker, PriorityPicker, ProjectPicker, TasksPicker } from "./pickers";

/** Work told in one's own words: an agent cuts it into tasks, which are made once one agrees. */
export function NewTaskDialog({
  project,
  onClose,
  onCreated,
}: {
  /** The one being worked in: the tasks are put there. */
  project: AgentProject | null;
  onClose: () => void;
  onCreated: (task: AgentTaskInfo) => void;
}) {
  const spaces = useAgentBoard().filter((s) => s.canEdit);
  // Where agents already work, rather than a space without any.
  const [spaceId, setSpaceId] = useState(() => project?.spaceId ?? (spaces.find((s) => s.agents.length) ?? spaces[0])?.spaceId);
  const space = spaces.find((s) => s.spaceId === spaceId) ?? spaces[0];
  const close = useRef<(() => void) | null>(null);
  if (!space) return null;
  return (
    <Modal title={t("agents.newTask")} onClose={onClose} flush="form" closeRef={close}>
      <AgentSpaceProvider value={space}>
        <NewTask
          // Agents, tasks and pages are a space's own.
          key={space.spaceId}
          project={space.projects.find((p) => p.id === project?.id) ?? null}
          onClose={() => close.current?.()}
          onCreated={(task) => {
            onCreated(task);
            close.current?.();
          }}
        >
          {spaces.length > 1 && (
            <Picker
              pill
              label={t("agents.space")}
              options={spaces.map((s) => ({ value: s.spaceId, label: s.name }))}
              value={space.spaceId}
              onChange={([id]) => setSpaceId(id!)}
            />
          )}
        </NewTask>
      </AgentSpaceProvider>
    </Modal>
  );
}

/** What was sent, and what came of it: still there when the dialog is closed meanwhile. */
interface Talk {
  text: string;
  planId: string | null;
  agentIds: string[];
  fileIds: string[];
  /** The tasks as one changed them; null until there are any. */
  items: TaskPlanItem[] | null;
  /** Why they are not an agent's. */
  note: string;
}
interface Choices {
  /** Undefined: that of the page one is on. */
  projectId?: string | null;
  priority: AgentTaskPriority;
  /** Undefined: that of the project. */
  reviewerAgentId?: string | null;
  waitsFor: string[];
  relatedPageIds: string[];
}
const NO_TALK = null as Talk | null;
const NO_CHOICES: Choices = { priority: "medium", waitsFor: [], relatedPageIds: [] };

/** The words as one task, for when nobody cuts them. */
export function asOne(text: string, agentIds: string[]): TaskPlanItem {
  const first = text
    .trim()
    .split(/\n|(?<=[。！？])|(?<=[.!?])\s/)[0]!
    .trim();
  return {
    title: first.length > 80 ? `${first.slice(0, 79)}…` : first,
    description: text.trim(),
    acceptanceCriteria: `- [ ] ${t("agents.split.asWritten")}`,
    assigneeAgentIds: agentIds,
    dependsOn: [],
    relatedPageIds: [],
  };
}

/** Without one of them: those that waited for it don't any more, the others keep whom they wait for. */
export const withoutItem = (items: TaskPlanItem[], at: number): TaskPlanItem[] =>
  items.filter((_, i) => i !== at).map((x) => ({ ...x, dependsOn: x.dependsOn.filter((n) => n !== at).map((n) => (n > at ? n - 1 : n)) }));

function NewTask({
  project,
  onClose,
  onCreated,
  children,
}: {
  project: AgentProject | null;
  onClose: () => void;
  onCreated: (task: AgentTaskInfo) => void;
  children: ReactNode;
}) {
  const { spaceId, agents, projects } = useAgentSpace();
  const name = `new-task:${spaceId}`;
  const draft = useDraft(spaceId, name);
  const [talk, setTalk] = useKept(`${name}:talk`, NO_TALK);
  const [choices, setChoices] = useKept(`${name}:choices`, NO_CHOICES);
  const set = (part: Partial<Choices>) => setChoices((c) => ({ ...c, ...part }));
  const start = useAgentAction<{ plan: TaskPlan }>(spaceId);
  const create = useAgentAction<{ tasks: AgentTaskInfo[] }>(spaceId);
  const projectId = choices.projectId === undefined ? (project?.id ?? null) : choices.projectId;
  const reviewerAgentId = choices.reviewerAgentId === undefined ? (projects.find((p) => p.id === projectId)?.reviewerAgentId ?? null) : choices.reviewerAgentId;

  const plan = useQuery({
    queryKey: ["agents", spaceId, "plan", talk?.planId],
    queryFn: async () => (await api<{ plan: TaskPlan }>(spacePath(spaceId, `/plans/${talk!.planId}`))).plan,
    enabled: !!talk?.planId && !talk.items,
    refetchInterval: 2000,
  });

  const make = (of: Pick<Talk, "planId" | "fileIds">, items: TaskPlanItem[]) =>
    create.mutate(
      {
        path: "/tasks/planned",
        body: {
          key: of.planId ?? undefined,
          tasks: items.map((x) => ({
            ...x,
            // Nobody named: those who do the project's tasks, or whoever is free.
            assigneeAgentIds: x.assigneeAgentIds.length ? x.assigneeAgentIds : undefined,
            relatedPageIds: [...new Set([...choices.relatedPageIds, ...x.relatedPageIds])],
            fileIds: of.fileIds,
            projectId,
            priority: choices.priority,
            reviewerAgentId,
            waitsFor: choices.waitsFor,
          })),
        },
      },
      {
        onSuccess: ({ tasks }) => {
          setTalk(() => null);
          setChoices(() => NO_CHOICES);
          onCreated(tasks[0]!);
        },
      },
    );

  // The answer has come: several tasks to look at, one that is made at once, or words that are none.
  const came = plan.data;
  useEffect(() => {
    if (!talk || talk.items || !came || came.id !== talk.planId || came.state === "waiting") return;
    const ready = came.state === "ready";
    const items = ready
      ? came.tasks.map((x) => ({ ...x, acceptanceCriteria: x.acceptanceCriteria || `- [ ] ${t("agents.split.asWritten")}` }))
      : [asOne(talk.text, talk.agentIds)];
    setTalk((now) => now && { ...now, items, note: ready ? "" : t("agents.split.unreadable", { name: came.coordinator }) });
    if (ready && items.length === 1) make(talk, items);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [came, talk]);

  const send = (split: boolean) => {
    const text = draft.body.trim();
    const agentIds = mentionedAgents(text, agents);
    const said: Talk = { text, planId: null, agentIds, fileIds: draft.files.ids, items: null, note: "" };
    if (!split) {
      setTalk(() => ({ ...said, items: [asOne(text, agentIds)] }));
      void draft.deliver(Promise.resolve());
      return;
    }
    setTalk(() => said);
    void draft.deliver(
      start.mutateAsync({ path: "/plans", body: { text, projectId, agentIds, relatedPageIds: choices.relatedPageIds, fileIds: said.fileIds } }).then(
        ({ plan }) => setTalk((now) => now && { ...now, planId: plan.id }),
        (err: unknown) => {
          // Nobody there to cut it: one looks at it as one task instead.
          if (err instanceof ApiError && err.code === "no_coordinator")
            return setTalk(() => ({ ...said, items: [asOne(text, agentIds)], note: t("agents.split.nobody") }));
          setTalk(() => null);
          throw err;
        },
      ),
    );
  };
  const again = () => {
    draft.setBody((now) => [talk?.text, now].filter(Boolean).join("\n"));
    create.reset();
    setTalk(() => null);
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-card text-ink" data-new-task>
      <header className="flex shrink-0 flex-wrap items-center gap-2 border-b border-line px-4 py-2 md:px-6">
        <h2 className="h-9 min-w-0 flex-1 truncate text-xl leading-9 font-semibold tracking-tight">{t("agents.newTask")}</h2>
        {/* On a phone in a row of their own. */}
        <div className="flex min-w-0 gap-2 max-md:order-last max-md:w-full">
          {children}
          {projects.length > 0 && (
            <ProjectPicker pill className="max-w-56" value={projectId} onChange={(id) => set({ projectId: id, reviewerAgentId: undefined })} />
          )}
        </div>
        <IconButton onClick={onClose} label={t("common.close")}>
          <X size={16} />
        </IconButton>
      </header>
      <div className="ag-scroll min-h-60 flex-1 overflow-y-auto overscroll-contain">
        {talk ? (
          <div className="space-y-4 px-4 py-5 md:px-6">
            <p
              className="ml-auto line-clamp-6 w-fit max-w-xl rounded-2xl bg-fill px-4 py-3 text-sm whitespace-pre-wrap [overflow-wrap:anywhere]"
              data-plan-asked
            >
              {talk.text}
            </p>
            {talk.items ? (
              <>
                {talk.note && (
                  <p className="flex items-center gap-2 text-sm text-warn" data-plan-note>
                    <CircleAlert size={16} className="shrink-0" />
                    {talk.note}
                  </p>
                )}
                <PlanItems projectId={projectId} items={talk.items} onChange={(items) => setTalk((now) => now && { ...now, items })} />
              </>
            ) : (
              <Splitting plan={came} />
            )}
            <ErrorText error={create.error ?? plan.error} />
          </div>
        ) : (
          <Empty icon={MessageSquareText} title={t("agents.split.title")} text={t("agents.split.hint")} />
        )}
      </div>
      <footer className="shrink-0 border-t border-line px-4 py-4 md:px-6">
        {talk ? (
          <div className="flex h-9 items-center justify-end gap-2">
            <Button variant="plain" onClick={again} disabled={create.isPending} className="mr-auto" data-plan-again>
              {t("agents.split.again")}
            </Button>
            {talk.items ? (
              <Button
                onClick={() => make(talk, talk.items!)}
                disabled={create.isPending || !talk.items.length || talk.items.some((x) => !x.title.trim() || !x.acceptanceCriteria.trim())}
                data-plan-create
              >
                {t("agents.split.create", { count: talk.items.length })}
              </Button>
            ) : (
              // Also the way out when it takes long.
              <Button variant="plain" onClick={() => setTalk((now) => now && { ...now, items: [asOne(now.text, now.agentIds)] })} data-plan-direct>
                {t("agents.split.direct")}
              </Button>
            )}
          </div>
        ) : (
          <>
            <ErrorText error={start.error} />
            <Composer draft={draft} pageIds={choices.relatedPageIds} setPageIds={(relatedPageIds) => set({ relatedPageIds })} onSend={() => send(true)} />
            <Advanced
              aside={
                <Button small variant="ghost" disabled={!draft.body.trim() || draft.files.pending} onClick={() => send(false)} data-plan-direct>
                  {t("agents.split.direct")}
                </Button>
              }
            >
              <PriorityPicker pill value={choices.priority} onChange={(priority) => set({ priority })} />
              {agents.length > 0 && (
                <AgentPicker
                  pill
                  label={t("agents.task.reviewer")}
                  none={t("agents.task.youReview")}
                  projectId={projectId}
                  value={reviewerAgentId}
                  onChange={(id) => set({ reviewerAgentId: id })}
                />
              )}
              <TasksPicker pill className="max-w-64" label={t("agents.task.dependsOn")} value={choices.waitsFor} onChange={(waitsFor) => set({ waitsFor })} />
            </Advanced>
          </>
        )}
      </footer>
    </div>
  );
}

function Composer({
  draft: { body, setBody, files },
  pageIds,
  setPageIds,
  onSend,
}: {
  draft: ReturnType<typeof useDraft>;
  pageIds: string[];
  setPageIds: (ids: string[]) => void;
  onSend: () => void;
}) {
  const { spaceId, agents } = useAgentSpace();
  const box = useRef<HTMLTextAreaElement>(null);
  const pages = useWorkspacePages(spaceId).data ?? [];
  const mentions = useMentions({ agents: agents.filter((a) => !a.parentAgentId), body, setBody: (next) => setBody(() => next), box, above: true });
  const ready = !!body.trim() && !files.pending;
  return (
    <form
      {...files.target}
      onSubmit={(e) => {
        e.preventDefault();
        if (ready) onSend();
      }}
      className={`relative rounded-2xl bg-canvas ring-1 focus-within:ring-2 focus-within:ring-accent ${files.over ? "ring-2 ring-accent" : "ring-line"}`}
      data-plan-composer
    >
      {mentions.list}
      <ChosenFiles files={files} className="px-4 pt-4" />
      <textarea
        ref={box}
        data-focus-first
        rows={3}
        maxLength={8000}
        value={body}
        {...mentions.field}
        onKeyDown={(e) => {
          // The Enter that accepts a word of an input method (Chinese, Japanese…) sends nothing.
          if (e.nativeEvent.isComposing || mentions.onKeyDown(e)) return;
          if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            if (ready) onSend();
          }
        }}
        placeholder={t("agents.split.placeholder")}
        aria-label={t("agents.split.placeholder")}
        className="block max-h-48 min-h-20 w-full resize-none bg-transparent px-4 pt-3 text-sm field-sizing-content outline-none placeholder:text-dim"
      />
      <div className="flex h-13 items-center gap-1 px-2">
        <IconButton label={t("agents.split.mention")} onClick={mentions.open}>
          <AtSign size={16} />
        </IconButton>
        <AttachButton files={files} />
        <Picker
          pill
          multiple
          search
          className="max-w-56 min-w-0"
          label={t("agents.task.relatedPages")}
          placeholder={t("agents.task.none")}
          options={pages.map((p) => ({
            value: p.id,
            label: pageTitle(p.title),
            icon: <FileText size={16} />,
            hint: pages.find((x) => x.id === p.parentId)?.title,
          }))}
          value={pageIds}
          onChange={setPageIds}
        />
        <span className="flex-1" />
        <button
          type="submit"
          disabled={!ready}
          aria-label={t("agents.message.send")}
          className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-accent text-white outline-none hover:bg-accent-hover focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-canvas disabled:pointer-events-none disabled:opacity-40"
          data-plan-send
        >
          <ArrowUp size={16} strokeWidth={2.5} />
        </button>
      </div>
    </form>
  );
}

/** What is arranged by itself unless one says otherwise. */
function Advanced({ aside, children }: { aside: ReactNode; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="mt-2">
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => setOpen(!open)}
          aria-expanded={open}
          className="flex h-8 min-w-0 items-center gap-2 rounded-lg text-xs whitespace-nowrap text-dim outline-none hover:text-ink focus-visible:ring-2 focus-visible:ring-accent"
          data-plan-advanced
        >
          <ChevronRight size={16} className={`shrink-0 transition-transform ${open ? "rotate-90" : ""}`} />
          {t("agents.split.advanced")}
          {!open && <span className="truncate">· {t("agents.split.auto")}</span>}
        </button>
        {aside}
      </div>
      {open && <div className="flex flex-wrap gap-2 pt-1">{children}</div>}
    </div>
  );
}

const ITEM = "min-h-32 p-4";
const ITEMS = "divide-y divide-line overflow-hidden rounded-2xl ring-1 ring-line";

function Splitting({ plan }: { plan: TaskPlan | undefined }) {
  const { agents } = useAgentSpace();
  const who = agents.find((a) => a.name === plan?.coordinator);
  return (
    <div className="space-y-3" role="status" data-plan-waiting>
      <p className="flex h-5 items-center gap-2 text-sm text-dim">
        {who && <AgentMark kind={who.kind} size={20} agent={who} />}
        <span className="truncate">{plan ? t("agents.split.splitting", { name: plan.coordinator }) : t("common.loading")}</span>
      </p>
      <p className="h-5 truncate text-xs text-dim" title={plan?.note}>
        {plan?.note || t("agents.split.takes")}
      </p>
      <div className={`${ITEMS} nt-skeleton`}>
        {["w-1/3", "w-1/2"].map((width) => (
          <div key={width} className={ITEM}>
            <SkeletonBar className={`h-4 ${width}`} />
            <SkeletonBar className="mt-4 h-3 w-full" />
            <SkeletonBar className="mt-2 h-3 w-2/3" />
            <SkeletonBar className="mt-4 h-5 w-40" />
          </div>
        ))}
      </div>
    </div>
  );
}

const FIELD = "w-full rounded-lg bg-fill px-3 py-2 text-sm outline-none placeholder:text-dim focus:ring-2 focus:ring-accent";

function PlanItems({ projectId, items, onChange }: { projectId: string | null; items: TaskPlanItem[]; onChange: (items: TaskPlanItem[]) => void }) {
  const [open, setOpen] = useState<number | null>(items.length === 1 ? 0 : null);
  return (
    <ol className={ITEMS} data-plan-items={items.length}>
      {items.map((item, i) => {
        const set = (part: Partial<TaskPlanItem>) => onChange(items.map((x, n) => (n === i ? { ...x, ...part } : x)));
        const checks = item.acceptanceCriteria.split("\n").filter((line) => line.trim()).length;
        return (
          <li key={i} className={ITEM} data-plan-item={i + 1}>
            <div className="flex h-8 items-center gap-2">
              <Badge>{i + 1}</Badge>
              <input
                value={item.title}
                maxLength={300}
                onChange={(e) => set({ title: e.target.value })}
                aria-label={t("agents.task.title")}
                placeholder={t("agents.task.title")}
                className="h-8 min-w-0 flex-1 truncate rounded-lg bg-transparent px-2 text-sm font-semibold outline-none hover:bg-fill focus:bg-fill focus:ring-2 focus:ring-accent"
              />
              <IconButton
                label={t(open === i ? "agents.less" : "agents.task.edit")}
                aria-expanded={open === i}
                onClick={() => setOpen(open === i ? null : i)}
                className="size-8"
              >
                <ChevronRight size={16} className={`transition-transform ${open === i ? "rotate-90" : ""}`} />
              </IconButton>
              {items.length > 1 && (
                <IconButton
                  label={`${t("common.remove")} ${item.title}`}
                  onClick={() => {
                    setOpen(null);
                    onChange(withoutItem(items, i));
                  }}
                  className="size-8"
                >
                  <Trash2 size={16} />
                </IconButton>
              )}
            </div>
            {open === i ? (
              <div className="mt-2 space-y-3">
                <label className="block space-y-1">
                  <span className="text-xs text-dim">{t("agents.task.description")}</span>
                  <textarea
                    rows={4}
                    value={item.description}
                    onChange={(e) => set({ description: e.target.value })}
                    className={`${FIELD} max-h-60 resize-none field-sizing-content`}
                  />
                </label>
                <label className="block space-y-1">
                  <span className="text-xs text-dim">{t("agents.task.acceptance")}</span>
                  <textarea
                    rows={3}
                    value={item.acceptanceCriteria}
                    onChange={(e) => set({ acceptanceCriteria: e.target.value })}
                    className={`${FIELD} max-h-60 resize-none field-sizing-content`}
                  />
                </label>
              </div>
            ) : (
              <p className="mt-1 line-clamp-2 h-10 text-sm text-pretty text-dim [overflow-wrap:anywhere]">{item.description}</p>
            )}
            <div className="mt-2 flex min-h-8 flex-wrap items-center gap-2">
              <AgentsPicker
                pill
                className="max-w-56"
                projectId={projectId}
                value={item.assigneeAgentIds}
                onChange={(assigneeAgentIds) => set({ assigneeAgentIds })}
              />
              {i > 0 && (
                <Picker
                  pill
                  multiple
                  className="max-w-56"
                  label={t("agents.task.dependsOn")}
                  placeholder={t("agents.task.none")}
                  options={items.slice(0, i).map((x, n) => ({ value: String(n), label: `${n + 1}. ${x.title}` }))}
                  value={item.dependsOn.map(String)}
                  onChange={(ns) => set({ dependsOn: ns.map(Number) })}
                />
              )}
              <span className="ml-auto text-xs text-dim tabular-nums">{t("agents.split.checks", { count: checks })}</span>
            </div>
          </li>
        );
      })}
    </ol>
  );
}
