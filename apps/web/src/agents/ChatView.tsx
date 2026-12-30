import { Fragment, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useQueries, useQuery } from "@tanstack/react-query";
import { useSearchParams } from "react-router-dom";
import { ArrowDown, Brain, ChevronRight, CircleAlert, FileDiff, MessageSquareText, Pencil, Plus, RotateCcw, Trash2 } from "lucide-react";
import { chosenModel, t, type AgentChatActivity, type AgentChatInfo, type AgentInfo, type AgentMessageInfo, type AgentProject, type AgentTaskInfo, type AgentUsage, type WorkspaceChangesResponse } from "@nootion/shared";
import { SkeletonBar, SkeletonLines } from "../components/Skeleton";
import { ErrorText } from "../components/ui";
import { api } from "../lib/api";
import { ask } from "../lib/confirm";
import { useKept } from "../lib/kept";
import { Crossfade } from "../ui/crossfade";
import { Empty } from "../ui/empty";
import { AgentSpaceProvider, presentFirst, agentsOf, spacePath, useAgentAction, useAgentSpace, type AgentSpace } from "./data";
import { FileList, useDraft } from "./Files";
import type { FileLinkTarget } from "./fileLinks";
import { FilePreviewProvider, WorkspaceFilesDrawer } from "./FileViewer";
import { MemoryPanel } from "./Memory";
import { useMentions } from "./Mentions";
import { MessageBox, SendButton } from "./MessageBox";
import { canChooseEffort, canChooseModel, EffortPicker, ModelPicker } from "./ModelPicker";
import { AgentMark, Ago, agentState, Button, cardClass, IconButton, Picker, StatusText } from "./parts";
import { FileTypeIcon, RichText } from "./RichText";
import { ChatProcessLog } from "./ToolLog";
import { UsagePill } from "./Usage";

const HEAD = "flex h-12 shrink-0 items-center gap-1 border-b border-line px-3";
const ROW = "flex h-14 w-full items-center gap-3 rounded-lg px-3 text-left outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset";
/** Not yet begun: it is made with its first message. */
const NEW = "new";
const isReceipt = (m: AgentMessageInfo) => m.id.startsWith("rcpt-");

type Read = { chat: AgentChatInfo; usageBy?: AgentUsage[]; messages: AgentMessageInfo[]; tasks: Record<string, AgentTaskInfo[]>; liveActivity?: AgentChatActivity | null };

/** The conversations about a project, or about all tasks, or those with one agent: which ones there are, and the one that is open. */
export function ChatView({ spaces, project, agentIds }: { spaces: AgentSpace[]; project: AgentProject | null; agentIds?: string[] }) {
  const [params, setParams] = useSearchParams();
  const within = project ? spaces.filter((s) => s.spaceId === project.spaceId) : spaces;
  const lists = useQueries({
    queries: within.map((s) => ({
      queryKey: ["agents", s.spaceId, "chats"],
      queryFn: async () => (await api<{ chats: AgentChatInfo[] }>(spacePath(s.spaceId, "/chats"))).chats,
    })),
  });
  const wanted = params.get("chat");
  const failed = lists.find((q) => q.error && !q.data);
  const loading = !failed && lists.some((q) => !q.data);
  const chats = lists
    .flatMap((q) => q.data ?? [])
    .filter((c) => (!project || c.projectId === project.id) && (!agentIds || c.id === wanted || agentIds.includes(c.agentId ?? "")))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const chat = wanted === NEW ? undefined : (chats.find((c) => c.id === wanted) ?? chats[0]);
  const open = (id: string) =>
    setParams((p) => {
      const next = new URLSearchParams(p);
      next.set("chat", id);
      return next;
    });
  const writable = within.filter((s) => s.canEdit);
  const [chosen, setChosen] = useState<string | null>(null);
  const place = writable.find((s) => s.spaceId === chosen) ?? writable.find((s) => s.agents.some((a) => !agentIds || agentIds.includes(a.id))) ?? writable[0] ?? within[0]!;
  const space = within.find((s) => s.spaceId === chat?.spaceId) ?? place;
  const projectOf = (c: AgentChatInfo) => within.flatMap((s) => s.projects).find((p) => p.id === c.projectId)?.name;
  const agentOf = (c: AgentChatInfo) => within.flatMap((s) => s.allAgents).find((a) => a.id === c.agentId);

  if (failed) {
    return <Empty icon={CircleAlert} title={t("agents.loadFailed")} text={failed.error?.message} action={<Button onClick={() => void failed.refetch()}>{t("connectors.retry")}</Button>} />;
  }
  return (
    <div className="@container h-full min-h-0 flex-1" data-chat-view>
      <Crossfade state={loading ? "loading" : "ready"}>
        <div className="flex h-full min-h-0">
          <aside className="flex w-64 shrink-0 flex-col border-r border-line bg-card @max-3xl:hidden">
            <div className={HEAD}>
              <h2 className="min-w-0 flex-1 truncate px-1 text-sm font-semibold">{t("agents.chats")}</h2>
              <IconButton label={t("agents.chat.new")} onClick={() => open(NEW)} className="size-8 rounded-lg" data-chat-new="">
                <Plus size={16} />
              </IconButton>
            </div>
            <div className="ag-scroll min-h-0 flex-1 space-y-1 overflow-y-auto overscroll-contain p-2">
              {loading ? (
                <SkeletonLines count={4} className="p-2" />
              ) : (
                chats.map((c) => {
                  const who = agentOf(c);
                  return (
                    <button
                      key={c.id}
                      type="button"
                      onClick={() => open(c.id)}
                      aria-current={c.id === chat?.id || undefined}
                      className={`${ROW} ${c.id === chat?.id ? "bg-fill" : "hover:bg-fill"}`}
                      data-chat={c.id}
                    >
                      {who ? <AgentMark kind={who.kind} size={20} agent={who} /> : <MessageSquareText size={16} className="shrink-0 text-dim" />}
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-medium" title={c.title}>
                          {c.title || t("agents.chat.new")}
                        </span>
                        <span className="block truncate text-xs text-dim">
                          {c.waiting ? t("agents.chat.waiting", { name: who?.name ?? "" }) : [who?.name, !project && projectOf(c)].filter(Boolean).join(" · ")}
                        </span>
                      </span>
                      <Ago at={c.updatedAt} className="shrink-0 text-xs text-dim" />
                    </button>
                  );
                })
              )}
              {!loading && !chats.length && <p className="px-3 py-2 text-xs text-dim">{t("agents.chat.none")}</p>}
            </div>
          </aside>
          <AgentSpaceProvider value={space}>
            {loading ? (
              <SkeletonLines count={5} className="flex-1 p-6" />
            ) : (
              <Conversation
                key={chat?.id ?? `${NEW}-${space.spaceId}`}
                chat={chat ?? null}
                projectId={chat ? chat.projectId : (project?.id ?? null)}
                agentIds={agentIds}
                onOpen={open}
                chats={chats}
                place={
                  !chat && !project && writable.length > 1 ? (
                    <Picker
                      pill
                      className="max-w-48"
                      label={t("agents.space")}
                      options={writable.map((s) => ({ value: s.spaceId, label: s.name }))}
                      value={space.spaceId}
                      onChange={([id]) => setChosen(id!)}
                    />
                  ) : null
                }
              />
            )}
          </AgentSpaceProvider>
        </div>
      </Crossfade>
    </div>
  );
}

const NO_TUNE = { agentId: "", model: "", effort: "" };

function Conversation({
  chat,
  projectId,
  agentIds,
  chats,
  place,
  onOpen,
}: {
  chat: AgentChatInfo | null;
  projectId: string | null;
  agentIds?: string[];
  chats: AgentChatInfo[];
  /** Where a new one is held. */
  place: React.ReactNode;
  onOpen: (id: string) => void;
}) {
  const { spaceId, agents, allAgents, canEdit } = useAgentSpace();
  const draftName = `chat:${chat?.id ?? `${projectId ?? spaceId}:${agentIds?.join() ?? ""}`}`;
  const { body, setBody, files, deliver } = useDraft(spaceId, draftName);
  const [begun, setBegun] = useKept(`${draftName}:tune`, NO_TUNE);
  const [memory, setMemory] = useState(false);
  const [filesOpen, setFilesOpen] = useState(false);
  const [fileTarget, setFileTarget] = useState<FileLinkTarget | null>(null);
  const openFilePreview = (target: FileLinkTarget) => {
    setFileTarget(target);
    setFilesOpen(true);
  };
  /** The message said over again, with its words while they are changed. */
  const [editing, setEditing] = useState<string | null>(null);
  const act = useAgentAction<{ chat: AgentChatInfo }>(spaceId);
  const say = useAgentAction<{ message: AgentMessageInfo }>(spaceId);
  const read = useQuery({
    queryKey: ["agents", spaceId, "chat", chat?.id],
    queryFn: () => api<Read>(spacePath(spaceId, `/chats/${chat!.id}`)),
    enabled: !!chat,
    // News come by themselves; this only makes up for a lost one.
    refetchInterval: (q) => {
      const data = q.state.data;
      if (!data) return false;
      if (data.chat.waiting) return 1500;
      return Object.values(data.tasks).some((list) => list.some((x) => !["done", "cancelled"].includes(x.status))) ? 10_000 : false;
    },
  });
  const box = useRef<HTMLTextAreaElement>(null);

  const team = agentsOf([{ agents }])
    // Those with a runner, which answers at any time.
    .filter((a) => !a.agent.parentAgentId && !a.agent.paused && a.agent.scope !== "conversation")
    .sort(presentFirst)
    .map((a) => a.agent);
  const set = chat ?? begun;
  const agent = allAgents.find((a) => a.id === set.agentId && !a.revokedAt) ?? (chat ? undefined : (team.find((a) => agentIds?.includes(a.id)) ?? team[0]));
  const tune = (part: Partial<typeof NO_TUNE>) =>
    chat ? act.mutate({ path: `/chats/${chat.id}`, method: "PATCH", body: part }) : setBegun((now) => ({ ...now, agentId: agent?.id ?? "", ...part }));

  const messages = (read.data?.messages ?? []).filter((m) => m.kind !== "status_update");
  const last = messages.at(-1);
  const lastTalk = [...messages].reverse().find((m) => !isReceipt(m));
  const waiting = lastTalk?.fromType === "human";
  const ready = !!agent && (!!body.trim() || files.ids.length > 0) && !files.pending && !say.isPending && !act.isPending;
  const chatFiles = useQuery({
    queryKey: ["agents", spaceId, "chat-files", chat?.id],
    queryFn: () => api<WorkspaceChangesResponse>(spacePath(spaceId, `/chats/${chat!.id}/files`)),
    enabled: !!chat,
    staleTime: 30_000,
    retry: false,
  });
  const slashCommands = [
    { name: "new", label: t("agents.chat.new"), run: () => onOpen(NEW) },
    ...(chat ? [{ name: "files", label: t("agents.files.changes"), run: () => { setFileTarget(null); setFilesOpen(true); } }] : []),
    { name: "memory", label: t("agents.memory"), run: () => setMemory((v) => !v) },
    { name: "review", label: "Review current changes", run: () => setBody(() => "请审查当前仓库的改动，指出潜在问题并给出修改建议。") },
    { name: "test", label: "Run tests & report", run: () => setBody(() => "请运行相关测试和类型检查，并汇报结果。") },
    { name: "status", label: "Check tasks & status", run: () => setBody(() => "请汇报当前项目进行中任务和仓库的最新状态。") },
  ];
  const mentions = useMentions({
    agents: team,
    files: (chatFiles.data?.files ?? []).map((f) => f.path),
    commands: slashCommands,
    body,
    setBody: (next) => setBody(() => next),
    box,
    above: true,
  });

  const send = () => {
    if (!ready) return;
    void deliver(
      (async () => {
        let id = chat?.id;
        if (!id) id = (await act.mutateAsync({ path: "/chats", body: { projectId, agentId: agent!.id, model: begun.model, effort: begun.effort } })).chat.id;
        await say.mutateAsync({ path: `/chats/${id}/messages`, body: { body: body.trim(), fileIds: files.ids } });
        if (!chat) onOpen(id);
      })(),
    );
  };
  const again = async (m: AgentMessageInfo, text: string) => {
    // Its own answer goes without a word; more than that is asked about.
    if (messages.length - messages.indexOf(m) > 2 && !(await ask(t("agents.chat.confirmReplace")))) return;
    say.mutate(
      { path: `/chats/${chat!.id}/messages`, body: { body: text, fileIds: m.files.map((f) => f.id), replaceId: m.id } },
      { onSuccess: () => setEditing(null) },
    );
  };

  const shown = !!read.data;
  const scroller = useRef<HTMLDivElement>(null);
  const [atBottom, setAtBottom] = useState(true);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && atBottom) el.scrollTop = el.scrollHeight;
  }, [last?.id, waiting, shown, read.data?.liveActivity?.tools.length]);

  const chosen = agent && chosenModel(agent);
  const run = agent && { tuning: agent.tuning, model: set.model || chosen?.model || agent.model, effort: set.effort };
  return (
    <FilePreviewProvider onOpenFile={openFilePreview}>
      <section className="flex min-w-0 flex-1 flex-col" data-conversation={chat?.id ?? NEW}>
        <div className={HEAD}>
          <div className="min-w-0 flex-1 @3xl:hidden">
            <Picker
              bare
              arrow
              className="mx-0 max-w-full"
              label={t("agents.chat.list")}
              options={[{ value: NEW, label: t("agents.chat.new"), icon: <Plus size={16} /> }, ...chats.map((c) => ({ value: c.id, label: c.title || t("agents.chat.new") }))]}
              value={chat?.id ?? NEW}
              onChange={([id]) => onOpen(id!)}
            />
          </div>
          {chat ? (
            <input
              key={chat.title}
              defaultValue={chat.title}
              maxLength={120}
              aria-label={t("agents.chat.name")}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return;
                if (e.key === "Escape") e.currentTarget.value = chat.title;
                if (e.key === "Enter" || e.key === "Escape") e.currentTarget.blur();
              }}
              onBlur={(e) => {
                const title = e.target.value.trim();
                if (title && title !== chat.title) act.mutate({ path: `/chats/${chat.id}`, method: "PATCH", body: { title } });
              }}
              className="h-8 min-w-0 flex-1 truncate rounded-lg bg-transparent px-2 text-sm font-semibold outline-none hover:bg-fill focus:bg-fill focus:ring-2 focus:ring-accent @max-3xl:hidden"
              data-chat-title
            />
          ) : (
            <h2 className="min-w-0 flex-1 truncate px-2 text-sm font-semibold @max-3xl:hidden">{t("agents.chat.new")}</h2>
          )}
          {place}
          {chat && <UsagePill list={read.data && (read.data.usageBy ?? [])} />}
          {chat && (
            <IconButton
              label={t("agents.files.changes")}
              aria-pressed={filesOpen}
              onClick={() => {
                setFileTarget(null);
                setFilesOpen(true);
              }}
              className={`size-8 rounded-lg ${filesOpen ? "bg-fill text-ink" : ""}`}
              data-open-files=""
            >
              <FileDiff size={16} />
            </IconButton>
          )}
          {chat && (
            <IconButton
              label={t("agents.chat.archive")}
              onClick={async () => {
                if (await ask(t("agents.chat.confirmArchive", { title: chat.title }))) act.mutate({ path: `/chats/${chat.id}`, method: "PATCH", body: { archived: true } });
              }}
              className="size-8 rounded-lg"
              data-chat-archive=""
            >
              <Trash2 size={16} />
            </IconButton>
          )}
          <IconButton label={t("agents.memory")} aria-pressed={memory} onClick={() => setMemory(!memory)} className={`size-8 rounded-lg ${memory ? "bg-fill text-ink" : ""}`} data-open-memory="">
            <Brain size={16} />
          </IconButton>
        </div>
        {memory && (
          <div className="min-h-0 flex-1 @5xl:hidden">
            <MemoryPanel projectId={projectId} />
          </div>
        )}
        <div
          ref={scroller}
          onScroll={(e) => {
            const el = e.currentTarget;
            setAtBottom(el.scrollHeight - el.scrollTop - el.clientHeight <= 48);
          }}
          className={`ag-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-5 ${memory ? "@max-5xl:hidden" : ""}`}
        >
          {!chat ? (
            agent ? (
              <Empty icon={MessageSquareText} title={t("agents.chat.new")} text={t("agents.chat.start")} />
            ) : (
              <Empty icon={MessageSquareText} title={t("agents.chat.noAgents")} />
            )
          ) : read.error && !read.data ? (
            <Empty icon={CircleAlert} title={t("agents.loadFailed")} text={read.error.message} action={<Button onClick={() => void read.refetch()}>{t("connectors.retry")}</Button>} />
          ) : !read.data ? (
            <div className="nt-skeleton mx-auto max-w-3xl space-y-6" role="status" aria-label={t("common.loading")}>
              <SkeletonBar className="ml-auto h-10 w-1/2" />
              <SkeletonBar className="h-20 w-3/4" />
            </div>
          ) : (
            <ol className="mx-auto max-w-3xl space-y-4">
              {messages.map((m, i) => {
                const prevTalk = messages.slice(0, i).reverse().find((x) => !isReceipt(x));
                const nextTalk = messages.slice(i + 1).find((x) => !isReceipt(x));
                const forMessageId = isReceipt(m) ? "" : m.fromType === "agent" ? prevTalk?.id : nextTalk?.fromType === "agent" ? "" : m.id;
                return (
                  <Fragment key={m.id}>
                    {read.data.chat.summary && m.seq > read.data.chat.summarizedSeq && (messages[i - 1]?.seq ?? 0) <= read.data.chat.summarizedSeq && (
                      <Summary text={read.data.chat.summary} />
                    )}
                    <Said
                      message={m}
                      // Made for what was asked: shown under the answer, once there is one.
                      tasks={read.data.tasks[forMessageId ?? ""] ?? []}
                      editing={editing === m.id}
                      onEdit={(on) => setEditing(on ? m.id : null)}
                      onAgain={canEdit ? (text) => void again(m, text) : undefined}
                      busy={say.isPending}
                    />
                  </Fragment>
                );
              })}
              {!waiting && chat && (chatFiles.data?.files.length ?? 0) > 0 && lastTalk?.fromType === "agent" && (
                <ChangedFilesSummary
                  files={chatFiles.data!.files}
                  onOpenFile={openFilePreview}
                  onReview={() => {
                    setFileTarget(null);
                    setFilesOpen(true);
                  }}
                />
              )}
              {waiting && agent && (
                <li className="space-y-2" role="status" data-chat-waiting>
                  <div className="flex h-6 items-center gap-2 text-sm text-dim">
                    <AgentMark kind={agent.kind} size={20} agent={agent} />
                    <span className={`truncate ${agent.status === "offline" ? "" : "animate-pulse motion-reduce:animate-none"}`}>
                      {t(agent.status === "offline" ? "agents.chat.away" : "agents.chat.waiting", { name: agent.name })}
                    </span>
                  </div>
                  {read.data?.liveActivity?.tools?.length ? <ChatProcessLog tools={read.data.liveActivity.tools} active /> : null}
                </li>
              )}
            </ol>
          )}
        </div>
        {canEdit && (
          <div className={`relative shrink-0 px-4 pb-4 ${memory ? "@max-5xl:hidden" : ""}`}>
            {!atBottom && chat && (
              <button
                type="button"
                aria-label="Scroll to bottom"
                onClick={() => {
                  const el = scroller.current;
                  if (el) el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
                  setAtBottom(true);
                }}
                className="absolute -top-11 left-1/2 z-10 flex size-8 -translate-x-1/2 items-center justify-center rounded-full border border-line bg-card text-dim shadow-sm transition-colors outline-none hover:bg-fill hover:text-ink focus-visible:ring-2 focus-visible:ring-accent"
              >
                <ArrowDown size={15} />
              </button>
            )}
            <div className="mx-auto max-w-3xl">
              <ErrorText error={say.error ?? act.error} />
              <MessageBox
                box={box}
                body={body}
                mentions={mentions}
                files={files}
                placeholder={agent ? t("agents.chat.placeholder", { name: agent.name }) : t("agents.chat.gone")}
                maxLength={20_000}
                onSend={send}
                tools={
                  <div className="flex min-w-0 items-center gap-0.5">
                    <Picker
                      bare
                      arrow
                      className="mx-0 h-8 min-w-0"
                      label={t("agents.activity.agent")}
                      placeholder={t("agents.task.none")}
                      options={(agent && !team.includes(agent) ? [agent, ...team] : team).map(option)}
                      value={agent?.id ?? ""}
                      // Another one knows other models.
                      onChange={([id]) => id && id !== agent?.id && tune({ agentId: id, model: "", effort: "" })}
                    />
                    {agent && canChooseModel(agent) && (
                      <ModelPicker
                        agent={{ tuning: agent.tuning, model: set.model, effort: set.effort }}
                        usual={chosen?.model}
                        disabled={false}
                        onChange={tune}
                        className="mx-0 h-8 min-w-0"
                      />
                    )}
                    {run && canChooseEffort({ ...run, effort: set.effort || agent.effort }) && (
                      <EffortPicker agent={run} usual={chosen?.effort} disabled={false} onChange={tune} className="mx-0 h-8 shrink-0" />
                    )}
                  </div>
                }
                actions={<SendButton label={t("agents.message.send")} disabled={!ready} onClick={send} data-chat-send="" />}
                data-chat-composer=""
              />
            </div>
          </div>
        )}
      </section>
      {memory && (
        <aside className="w-80 shrink-0 border-l border-line bg-card @max-5xl:hidden">
          <MemoryPanel projectId={projectId} />
        </aside>
      )}
      {chat && (
        <WorkspaceFilesDrawer
          spaceId={spaceId}
          scope={{ kind: "chat", id: chat.id }}
          open={filesOpen}
          target={fileTarget}
          onSelectTarget={setFileTarget}
          onClose={() => setFilesOpen(false)}
        />
      )}
    </FilePreviewProvider>
  );
}

const option = (a: AgentInfo) => ({ value: a.id, label: a.name, icon: <AgentMark kind={a.kind} size={16} agent={a} />, hint: agentState(a) });

/** What was said before, as whoever answers gets it: all of it is still there above. */
function Summary({ text }: { text: string }) {
  return (
    <li data-chat-summary>
      <details className="group border-y border-line py-2 text-sm">
        <summary className="flex h-8 cursor-pointer list-none items-center gap-2 rounded-lg text-xs text-dim outline-none focus-visible:ring-2 focus-visible:ring-accent [&::-webkit-details-marker]:hidden">
          <ChevronRight size={16} className="transition-transform group-open:rotate-90" />
          {t("agents.chat.summary")}
        </summary>
        <RichText text={text} className="py-2 pl-6 text-sm text-dim" />
      </details>
    </li>
  );
}

function Said({
  message: m,
  tasks,
  editing,
  onEdit,
  onAgain,
  busy,
}: {
  message: AgentMessageInfo;
  tasks: AgentTaskInfo[];
  editing: boolean;
  onEdit: (on: boolean) => void;
  /** Says it over again, in these words. */
  onAgain?: (text: string) => void;
  busy: boolean;
}) {
  const { allAgents } = useAgentSpace();
  const [text, setText] = useState(m.body);
  useEffect(() => setText(m.body), [m.body, editing]);
  const agent = allAgents.find((a) => a.id === m.fromAgentId);
  if (m.fromType !== "human") {
    const receipt = isReceipt(m);
    return (
      <li className="space-y-2" data-chat-message={receipt ? "receipt" : "agent"}>
        <div className="flex h-5 items-center gap-2 text-xs text-dim">
          <AgentMark kind={agent?.kind ?? "other"} size={20} agent={agent} />
          <span className="truncate font-medium text-ink">{m.senderName}</span>
          <Ago at={m.createdAt} className="shrink-0" />
        </div>
        {!receipt && m.activity?.length ? <ChatProcessLog tools={m.activity} active={false} /> : null}
        {receipt ? (
          <div className={`${cardClass} px-4 py-3`}>
            <RichText text={m.body} className="text-sm" />
          </div>
        ) : (
          <RichText text={m.body} className="text-sm" />
        )}
        <FileList files={m.files} />
        <Made tasks={tasks} />
      </li>
    );
  }
  return (
    <li className="group flex flex-col items-end gap-1.5" data-chat-message="human">
      <FileList files={m.files} align="end" className="max-w-xl" />
      {editing ? (
        <div className="w-full max-w-xl space-y-2">
          <textarea
            autoFocus
            value={text}
            maxLength={20_000}
            onChange={(e) => setText(e.target.value)}
            aria-label={t("agents.chat.edit")}
            className="block h-32 w-full resize-none overflow-y-auto overscroll-contain rounded-2xl bg-fill px-4 py-3 text-sm outline-none focus:ring-2 focus:ring-accent"
            data-chat-edit
          />
          <div className="flex justify-end gap-2">
            <Button small variant="ghost" onClick={() => onEdit(false)}>
              {t("common.cancel")}
            </Button>
            <Button small disabled={busy || (!text.trim() && !m.files.length)} onClick={() => onAgain?.(text.trim())} data-chat-resend>
              {t("agents.chat.send")}
            </Button>
          </div>
        </div>
      ) : (
        m.body && (
          <div className="max-w-xl rounded-2xl bg-fill px-4 py-3">
            <RichText text={m.body} className="text-sm" />
          </div>
        )
      )}
      {onAgain && !editing && (
        <div className="flex h-8 items-center opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100 touch:opacity-100">
          <IconButton label={t("agents.chat.edit")} onClick={() => onEdit(true)} className="size-8 rounded-lg" data-chat-edit-open="">
            <Pencil size={16} />
          </IconButton>
          <IconButton label={t("agents.chat.retry")} disabled={busy} onClick={() => onAgain(m.body)} className="size-8 rounded-lg" data-chat-retry="">
            <RotateCcw size={16} />
          </IconButton>
        </div>
      )}
      <Made tasks={tasks} />
    </li>
  );
}

/** The tasks an answer made: whose they are, why, and how they stand. */
function Made({ tasks }: { tasks: AgentTaskInfo[] }) {
  const { openTask, allAgents, tasks: liveTasks } = useAgentSpace();
  if (!tasks.length) return null;
  return (
    <ul className={`${cardClass} w-full divide-y divide-line overflow-hidden`} data-chat-tasks={tasks.length}>
      {tasks.map((item) => {
        const x = liveTasks.find((t) => t.id === item.id) ?? item;
        const who = allAgents.find((a) => a.id === (x.assigneeAgentId ?? x.assigneeAgentIds[0]));
        return (
          <li key={x.id}>
            <button
              type="button"
              onClick={() => openTask(x.id)}
              className="flex h-16 w-full items-center gap-3 px-4 text-left outline-none hover:bg-fill focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset"
            >
              {who && <AgentMark kind={who.kind} size={20} agent={who} />}
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm font-medium" title={x.title}>
                  {x.title}
                </span>
                <span className="block truncate text-xs text-dim" title={x.dispatchNote ?? undefined}>
                  {[who?.name, x.dispatchNote].filter(Boolean).join(" · ")}
                </span>
              </span>
              <StatusText status={x.status} className="shrink-0 text-xs" />
            </button>
          </li>
        );
      })}
    </ul>
  );
}

/** Compact changed-files summary card with +/- line counts and quick Review button. */
function ChangedFilesSummary({
  files,
  onOpenFile,
  onReview,
}: {
  files: WorkspaceChangesResponse["files"];
  onOpenFile: (target: FileLinkTarget) => void;
  onReview: () => void;
}) {
  const [open, setOpen] = useState(false);
  const added = files.reduce((n, f) => n + (f.additions ?? 0), 0);
  const deleted = files.reduce((n, f) => n + (f.deletions ?? 0), 0);
  return (
    <li className="overflow-hidden rounded-xl border border-line bg-card" data-chat-changed-files>
      <div className="flex h-11 items-center gap-2 px-3.5">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          className="flex min-w-0 flex-1 items-center gap-2 text-left text-xs text-ink outline-none focus-visible:ring-2 focus-visible:ring-accent"
        >
          <span className="font-medium">已更改 {files.length} 个文件</span>
          {(added > 0 || deleted > 0) && (
            <span className="font-mono tabular-nums">
              {added > 0 && <span className="text-good">+{added}</span>}
              {deleted > 0 && <span className="ml-1 text-bad">-{deleted}</span>}
            </span>
          )}
          <ChevronRight size={14} className={`shrink-0 text-dim transition-transform ${open ? "rotate-90" : ""}`} aria-hidden />
        </button>
        <button
          type="button"
          onClick={onReview}
          className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg border border-line bg-canvas px-2.5 text-xs font-medium text-ink transition-colors outline-none hover:bg-fill focus-visible:ring-2 focus-visible:ring-accent"
        >
          <FileDiff size={13} aria-hidden />
          <span>审查</span>
        </button>
      </div>
      {open && (
        <ul className="divide-y divide-line border-t border-line bg-canvas">
          {files.map((f) => (
            <li key={f.path}>
              <button
                type="button"
                onClick={() => onOpenFile({ path: f.path })}
                className="flex h-9 w-full items-center gap-2 px-3.5 text-left text-xs transition-colors outline-none hover:bg-fill focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset"
              >
                <FileTypeIcon path={f.path} />
                <span className="min-w-0 flex-1 truncate font-mono text-ink" title={f.path}>
                  {f.path}
                </span>
                <span className="shrink-0 font-mono text-[11px] tabular-nums">
                  {(f.additions ?? 0) > 0 && <span className="text-good">+{f.additions}</span>}
                  {(f.deletions ?? 0) > 0 && <span className="ml-1 text-bad">-{f.deletions}</span>}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}
