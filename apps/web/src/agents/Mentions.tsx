import { createDraftHistory, pushDraftHistory, redoDraftHistory, undoDraftHistory, type DraftHistory } from "./draftHistory";
import { mentionDraft } from "./mentionDraft";
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { ArrowLeft, Check, CheckSquare, ChevronRight, FileText, History, ListChecks, MessageSquareText, RotateCw, Sparkles, type LucideIcon } from "lucide-react";
import {
  CHAT_MENTION_DEFAULT_TURNS,
  CHAT_MENTION_MAX_MESSAGES,
  CHAT_MENTION_MAX_TURNS,
  formatSkillMention,
  parseChatMentionRef,
  skillMatchesQuery,
  t,
  type AgentChatInfo,
  type AgentChatMessagesResponse,
  type AgentInfo,
  type AgentMessageInfo,
  type AgentTaskInfo,
  type PageSummary,
  type SkillInfo,
} from "@nootion/shared";
import { SkeletonBar } from "../components/Skeleton";
import { api } from "../lib/api";
import { PageGlyph } from "../lib/icons";
import { pageTitle } from "../lib/tree";
import { spacePath } from "./data";
import { matchFiles } from "./fileLinks";
import { buildAgentsPath } from "./pane";
import { AgentMark, agentState } from "./parts";
import { FileTypeIcon } from "./RichText";

export interface SlashCommand {
  name: string;
  label: string;
  icon: LucideIcon;
  run: () => void;
}

/** The agents named in a text by "@name", longest names first: "@codex-2" is not "@codex". */
export function mentionedAgents(body: string, agents: Pick<AgentInfo, "id" | "name">[]): string[] {
  let rest = body;
  const found: { id: string; at: number }[] = [];
  for (const a of [...agents].sort((x, y) => y.name.length - x.name.length)) {
    const at = rest.indexOf(`@${a.name}`);
    if (at < 0) continue;
    found.push({ id: a.id, at });
    // Blanked, not removed: the places of the others stay true.
    rest = rest.split(`@${a.name}`).join(" ".repeat(a.name.length + 1));
  }
  return found.sort((x, y) => x.at - y.at).map((f) => f.id);
}

const NO_FILES: string[] = [];
const NO_PAGES: PageSummary[] = [];
const NO_CHATS: AgentChatInfo[] = [];
const NO_TASKS: AgentTaskInfo[] = [];
const NO_SKILLS: SkillInfo[] = [];

/** Historical conversations inside a project (active and archived, own and read-only shared), excluding the current chat. */
export function projectChats(
  active: readonly AgentChatInfo[],
  archived: readonly AgentChatInfo[],
  projectId: string | null | undefined,
  currentChatId?: string | null,
): AgentChatInfo[] {
  if (!projectId) return NO_CHATS;
  const seen = new Set<string>();
  const out: AgentChatInfo[] = [];
  for (const list of [active, archived]) {
    for (const c of list) {
      if (c.projectId !== projectId || c.id === currentChatId || seen.has(c.id)) continue;
      seen.add(c.id);
      out.push(c);
    }
  }
  return out.sort((a, b) => Number(!!a.archived) - Number(!!b.archived) || b.updatedAt.localeCompare(a.updatedAt));
}

export type ChatMentionScope =
  | { mode: "summary" }
  | { mode: "recent"; turns?: number }
  | { mode: "messages"; messageIds: string[] };

/** Structured markdown reference inserted when a conversation is picked from `@` or quoted by message. */
export function formatChatMention(
  chat: Pick<AgentChatInfo, "id" | "spaceId" | "projectId" | "title">,
  scope?: ChatMentionScope,
): string {
  const safe = (chat.title || t("agents.chat.new")).replace(/[[\]\r\n]/g, " ").trim() || chat.id;
  const baseHref = buildAgentsPath({ space: chat.spaceId, project: chat.projectId, task: "chat", chat: chat.id });
  if (!scope) return `[${safe}](${baseHref})`;
  const params = new URLSearchParams();
  let suffix = "";
  if (scope.mode === "summary") {
    params.set("ref", "summary");
    suffix = t("agents.chat.ref.summary");
  } else if (scope.mode === "messages") {
    const ids = [...new Set(scope.messageIds.filter((id) => /^[\w-]+$/.test(id)))].slice(0, CHAT_MENTION_MAX_MESSAGES);
    if (!ids.length) return `[${safe}](${baseHref})`;
    params.set("ref", "messages");
    params.set("msgs", ids.join(","));
    suffix = t("agents.chat.ref.messagesCount", { count: ids.length });
  } else {
    const turns = Math.min(CHAT_MENTION_MAX_TURNS, Math.max(1, scope.turns ?? CHAT_MENTION_DEFAULT_TURNS));
    params.set("ref", "recent");
    params.set("turns", String(turns));
    suffix = t("agents.chat.ref.recentShort", { count: turns });
  }
  const sep = baseHref.includes("?") ? "&" : "?";
  return `[${safe} · ${suffix}](${baseHref}${sep}${params.toString()})`;
}

/** Appends or merges a single-message reference from `chat` into a target conversation draft without duplicating links. */
export function mergeChatMessageMentionIntoDraft(
  draft: string,
  chat: Pick<AgentChatInfo, "id" | "spaceId" | "projectId" | "title">,
  messageId: string | readonly string[],
): string {
  const incoming = (Array.isArray(messageId) ? messageId : [messageId]).filter((id) => /^[\w-]+$/.test(id));
  if (!incoming.length) return draft;
  let merged = false;
  const next = draft.replace(/(?<!!)\[([^[\]\r\n]+)\]\((\/agents\?[^()\r\n\s]+)\)/g, (full, _label, href: string) => {
    if (merged) return full;
    const parsed = parseChatMentionRef(href);
    if (!parsed || parsed.chatId !== chat.id || parsed.mode !== "messages") return full;
    merged = true;
    const ids = [...new Set([...(parsed.messageIds ?? []), ...incoming])].slice(0, CHAT_MENTION_MAX_MESSAGES);
    return formatChatMention(chat, { mode: "messages", messageIds: ids });
  });
  if (merged) return next;
  const mention = formatChatMention(chat, { mode: "messages", messageIds: incoming.slice(0, CHAT_MENTION_MAX_MESSAGES) });
  return draft.trim() ? `${draft.trimEnd()}\n${mention} ` : `${mention} `;
}

/** Pages linked to a project, including all nested descendants. */
export function projectPages(allPages: PageSummary[], rootPageIds: string[]): PageSummary[] {
  if (!rootPageIds.length || !allPages.length) return NO_PAGES;
  const roots = new Set(rootPageIds);
  const byId = new Map(allPages.map((p) => [p.id, p]));
  const inProject = (page: PageSummary): boolean => {
    const seen = new Set<string>();
    let cur: PageSummary | undefined = page;
    while (cur && !seen.has(cur.id)) {
      if (roots.has(cur.id)) return true;
      seen.add(cur.id);
      cur = cur.parentId ? byId.get(cur.parentId) : undefined;
    }
    return false;
  };
  return allPages.filter(inProject);
}

/** Structured markdown reference inserted when a task (own or shared) is picked from `@`. */
export function formatTaskMention(task: Pick<AgentTaskInfo, "id" | "spaceId" | "project" | "title">): string {
  const safe = (task.title || task.id).replace(/[[\]\r\n]/g, " ").trim() || task.id;
  const href = buildAgentsPath({ space: task.spaceId, project: task.project?.id ?? null, task: task.id });
  return `[${safe}](${href})`;
}

/** Structured markdown reference inserted when a Nootion page is picked from `@`. */
export function formatPageMention(page: Pick<PageSummary, "id" | "title">): string {
  const safe = pageTitle(page.title).replace(/[[\]\r\n]/g, " ").trim() || page.id;
  return `[${safe}](/page/${page.id})`;
}

export { formatSkillMention };

type Choice =
  | { kind: "agent"; key: string; agent: AgentInfo }
  | { kind: "task"; key: string; task: AgentTaskInfo }
  | { kind: "page"; key: string; page: PageSummary }
  | { kind: "chat"; key: string; chat: AgentChatInfo }
  | { kind: "file"; key: string; path: string }
  | { kind: "skill"; key: string; skill: SkillInfo }
  | { kind: "command"; key: string; command: SlashCommand };

const RECENT_TURN_PRESETS = [2, 3, 5] as const;

/** Names agents, tasks, project pages, project conversations, or files as one types "@", and runs slash commands as one types "/". */
export function useMentions({
  spaceId,
  agents,
  tasks = NO_TASKS,
  pages = NO_PAGES,
  chats = NO_CHATS,
  files = NO_FILES,
  skills = NO_SKILLS,
  commands = [],
  body,
  setBody,
  box,
  above,
}: {
  spaceId?: string;
  agents: AgentInfo[];
  tasks?: readonly AgentTaskInfo[];
  pages?: PageSummary[];
  chats?: AgentChatInfo[];
  files?: string[];
  skills?: readonly SkillInfo[];
  commands?: SlashCommand[];
  body: string;
  setBody: (body: string) => void;
  box: RefObject<HTMLTextAreaElement | null>;
  /** The list opens over the box, not under it. */
  above?: boolean;
}): {
  draft: ReturnType<typeof mentionDraft>;
  list: ReactNode;
  field: { onChange: (e: { target: HTMLTextAreaElement }) => void; onSelect: (e: { currentTarget: HTMLTextAreaElement }) => void };
  onKeyDown: (e: KeyboardEvent) => boolean;
  open: () => void;
  /** Restores the previous draft after typing or an @ insertion. */
  undo: () => boolean;
  /** Reapplies a draft that undo took back. */
  redo: () => boolean;
} {
  const draft = useMemo(() => mentionDraft(body, agents), [body, agents]);
  const [caret, setCaret] = useState(0);
  const historyRef = useRef<DraftHistory>(createDraftHistory(body));
  const applyingHistory = useRef(false);
  const [active, setActive] = useState(0);
  const [dismissed, setDismissed] = useState(false);
  const [pickingChat, setPickingChat] = useState<AgentChatInfo | null>(null);
  const [pickingStep, setPickingStep] = useState<"scope" | "messages">("scope");
  const [scopeIndex, setScopeIndex] = useState(0);
  const [recentTurns, setRecentTurns] = useState<number>(CHAT_MENTION_DEFAULT_TURNS);
  const [selectedMsgIds, setSelectedMsgIds] = useState<string[]>([]);
  const [msgLoad, setMsgLoad] = useState<{ chatId: string; loading: boolean; error: boolean; items: AgentMessageInfo[] }>({
    chatId: "",
    loading: false,
    error: false,
    items: [],
  });
  const beforeCaret = body.slice(0, caret);
  // After anything but a letter of an e-mail address: Chinese puts no space before the "@".
  const atTyped = beforeCaret.match(/(?:^|[^\w.-])@([^\s@]*)$/);
  const slashTyped = !atTyped && commands.length ? beforeCaret.match(/(?:^|\s)\/([^\s/]*)$/) : null;
  const query = atTyped?.[1] ?? slashTyped?.[1];
  const q = (query ?? "").toLocaleLowerCase();

  const naming = !!atTyped;
  const slashing = !!slashTyped;
  const found = useMemo(() => (naming ? matchFiles(files, q, 20) : NO_FILES), [files, q, naming]);
  const foundPages = useMemo(
    () => (naming ? pages.filter((p) => pageTitle(p.title).toLocaleLowerCase().includes(q)).slice(0, 20) : NO_PAGES),
    [pages, q, naming],
  );
  const foundChats = useMemo(
    () =>
      naming
        ? chats
            .filter((c) => {
              const title = (c.title || t("agents.chat.new")).toLocaleLowerCase();
              return title.includes(q) || (c.summary ?? "").toLocaleLowerCase().includes(q);
            })
            .slice(0, 20)
        : NO_CHATS,
    [chats, q, naming],
  );
  const foundTasks = useMemo(
    () =>
      naming
        ? tasks
            .filter((tk) => tk.title.toLocaleLowerCase().includes(q) || (tk.ownerName ?? "").toLocaleLowerCase().includes(q) || tk.id.toLocaleLowerCase().includes(q))
            .slice(0, 20)
        : NO_TASKS,
    [tasks, q, naming],
  );
  const foundSkills = useMemo(
    () => (naming ? skills.filter((s) => s.enabled && skillMatchesQuery(s, q)).slice(0, 20) : NO_SKILLS),
    [skills, q, naming],
  );
  const agentNames = useMemo(() => new Map(agents.map((a) => [a.id, a.name])), [agents]);

  const choices: Choice[] = dismissed
    ? []
    : atTyped
      ? [
          ...agents
            .filter((a) => a.name.toLocaleLowerCase().includes(q))
            .map((agent): Choice => ({ kind: "agent", key: `a:${agent.id}`, agent })),
          ...foundTasks.map((task): Choice => ({ kind: "task", key: `t:${task.id}`, task })),
          ...foundPages.map((page): Choice => ({ kind: "page", key: `p:${page.id}`, page })),
          ...foundChats.map((chat): Choice => ({ kind: "chat", key: `h:${chat.id}`, chat })),
          ...found.map((p): Choice => ({ kind: "file", key: `f:${p}`, path: p })),
          ...foundSkills.map((skill): Choice => ({ kind: "skill", key: `s:${skill.id}`, skill })),
        ]
      : slashTyped
        ? commands
            .filter((c) => c.name.toLocaleLowerCase().includes(q) || c.label.toLocaleLowerCase().includes(q))
            .map((command): Choice => ({ kind: "command", key: `c:${command.name}`, command }))
        : [];
  useEffect(() => setActive(0), [query, naming, slashing]);
  useEffect(() => {
    if (!naming || dismissed) {
      setPickingChat(null);
      setPickingStep("scope");
      setSelectedMsgIds([]);
    }
  }, [naming, dismissed]);

  const loadChatMessages = useCallback(
    (chat: AgentChatInfo) => {
      const targetSpace = spaceId || chat.spaceId;
      if (!targetSpace) {
        setMsgLoad({ chatId: chat.id, loading: false, error: true, items: [] });
        return;
      }
      setMsgLoad({ chatId: chat.id, loading: true, error: false, items: [] });
      void api<AgentChatMessagesResponse>(spacePath(targetSpace, `/chats/${encodeURIComponent(chat.id)}/messages?limit=40&excludeNoise=true`))
        .then((res) => {
          setMsgLoad((cur) => (cur.chatId === chat.id ? { chatId: chat.id, loading: false, error: false, items: res.messages } : cur));
        })
        .catch(() => {
          setMsgLoad((cur) => (cur.chatId === chat.id ? { chatId: chat.id, loading: false, error: true, items: [] } : cur));
        });
    },
    [spaceId],
  );

  /** Writes a draft and records it so Ctrl+Z can restore the previous text. */
  const writeBody = (text: string, at: number) => {
    historyRef.current = pushDraftHistory(historyRef.current, text, at);
    if (text !== body) applyingHistory.current = true;
    setBody(text);
    setCaret(at);
  };
  useEffect(() => {
    if (applyingHistory.current) {
      applyingHistory.current = false;
      return;
    }
    if (historyRef.current.stack[historyRef.current.index]?.body !== body) {
      historyRef.current = createDraftHistory(body, caret);
    }
  }, [body, caret]);
  /** Moves the field caret to a stored-body offset after undo, redo or insert. */
  const placeCaret = (text: string, at: number) => {
    requestAnimationFrame(() => {
      box.current?.focus();
      const pos = mentionDraft(text, agents).displayAt(at);
      box.current?.setSelectionRange(pos, pos);
    });
  };
  const restoreSnap = (dir: "undo" | "redo") => {
    const next = dir === "undo" ? undoDraftHistory(historyRef.current) : redoDraftHistory(historyRef.current);
    if (!next) return false;
    historyRef.current = next.history;
    applyingHistory.current = true;
    setBody(next.snap.body);
    setCaret(next.snap.caret);
    setDismissed(true);
    setPickingChat(null);
    placeCaret(next.snap.body, next.snap.caret);
    return true;
  };
  const put = (text: string, at: number) => {
    writeBody(text, at);
    setDismissed(false);
    setPickingChat(null);
    setPickingStep("scope");
    setSelectedMsgIds([]);
    placeCaret(text, at);
  };
  const insertChatWithScope = (chat: AgentChatInfo, scope?: ChatMentionScope) => {
    const inserted = formatChatMention(chat, scope);
    const start = caret - (query?.length ?? 0) - 1;
    put(`${body.slice(0, start)}${inserted} ${body.slice(caret)}`, start + inserted.length + 1);
  };
  const openMessagesPicker = (chat: AgentChatInfo) => {
    setPickingStep("messages");
    setSelectedMsgIds([]);
    loadChatMessages(chat);
  };
  const choose = (choice: Choice) => {
    if (choice.kind === "command") {
      const start = caret - (query?.length ?? 0) - 1;
      const next = `${body.slice(0, start)}${body.slice(caret)}`.trimStart();
      writeBody(next, Math.min(start, next.length));
      setCaret(Math.min(start, next.length));
      setDismissed(true);
      choice.command.run();
      return;
    }
    if (choice.kind === "task") {
      const inserted = formatTaskMention(choice.task);
      const start = caret - (query?.length ?? 0) - 1;
      put(`${body.slice(0, start)}${inserted} ${body.slice(caret)}`, start + inserted.length + 1);
      return;
    }
    if (choice.kind === "page") {
      const inserted = formatPageMention(choice.page);
      const start = caret - (query?.length ?? 0) - 1;
      put(`${body.slice(0, start)}${inserted} ${body.slice(caret)}`, start + inserted.length + 1);
      return;
    }
    if (choice.kind === "skill") {
      const inserted = formatSkillMention(choice.skill);
      const start = caret - (query?.length ?? 0) - 1;
      put(`${body.slice(0, start)}${inserted} ${body.slice(caret)}`, start + inserted.length + 1);
      return;
    }
    if (choice.kind === "chat") {
      setPickingChat(choice.chat);
      setPickingStep("scope");
      setScopeIndex(0);
      setRecentTurns(CHAT_MENTION_DEFAULT_TURNS);
      setSelectedMsgIds([]);
      return;
    }
    const inserted = choice.kind === "agent" ? choice.agent.name : choice.path;
    const start = caret - (query?.length ?? 0);
    put(`${body.slice(0, start)}${inserted} ${body.slice(caret)}`, start + inserted.length + 1);
  };

  const toggleMsgId = (id: string) => {
    setSelectedMsgIds((prev) => {
      if (prev.includes(id)) return prev.filter((x) => x !== id);
      if (prev.length >= CHAT_MENTION_MAX_MESSAGES) return prev;
      return [...prev, id];
    });
  };
  const confirmPickedMessages = () => {
    if (!pickingChat || !selectedMsgIds.length) return;
    // Preserve chronological order of the selected messages.
    const ordered = msgLoad.items.filter((m) => selectedMsgIds.includes(m.id)).map((m) => m.id);
    insertChatWithScope(pickingChat, { mode: "messages", messageIds: ordered.length ? ordered : selectedMsgIds });
  };

  const popoverClass = `absolute left-0 z-20 flex h-72 w-96 max-w-full flex-col rounded-xl border border-line bg-card ${above ? "bottom-full mb-2" : "top-full mt-2"}`;
  const pickingTitle = pickingChat ? pickingChat.title || t("agents.chat.new") : "";
  const newestFirstMsgs = useMemo(() => [...msgLoad.items].reverse(), [msgLoad.items]);

  const listNode = pickingChat ? (
    <div className={popoverClass} data-mention-chat-scope={pickingChat.id}>
      <div className="flex h-9 shrink-0 items-center gap-1.5 border-b border-line px-2">
        <button
          type="button"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => {
            if (pickingStep === "messages") {
              setPickingStep("scope");
              setSelectedMsgIds([]);
            } else {
              setPickingChat(null);
            }
          }}
          aria-label={t("common.back")}
          className="flex size-6 shrink-0 items-center justify-center rounded-md text-dim transition-colors outline-none hover:bg-fill hover:text-ink focus-visible:ring-2 focus-visible:ring-accent"
          data-mention-scope-back=""
        >
          <ArrowLeft size={14} aria-hidden />
        </button>
        <MessageSquareText size={14} className="shrink-0 text-dim" aria-hidden />
        <span className="min-w-0 flex-1 truncate text-xs font-medium text-ink" title={pickingTitle}>
          {pickingTitle}
        </span>
      </div>
      {pickingStep === "scope" ? (
        <div role="listbox" className="min-h-0 flex-1 space-y-1 overflow-y-auto p-1.5">
          <div
            role="option"
            aria-selected={scopeIndex === 0}
            onMouseEnter={() => setScopeIndex(0)}
            onMouseDown={(e) => {
              e.preventDefault();
              insertChatWithScope(pickingChat, { mode: "summary" });
            }}
            className={`flex h-12 cursor-pointer items-center gap-2.5 rounded-lg px-2.5 ${scopeIndex === 0 ? "bg-fill" : ""}`}
            data-mention-scope="summary"
          >
            <FileText size={15} className="shrink-0 text-dim" aria-hidden />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm font-medium text-ink">{t("agents.chat.ref.summary")}</span>
              <span className="block truncate text-xs text-dim" title={pickingChat.summary || t("agents.chat.ref.noSummary")}>
                {pickingChat.summary ? pickingChat.summary.replace(/\s+/g, " ") : t("agents.chat.ref.noSummary")}
              </span>
            </span>
          </div>
          <div
            role="option"
            aria-selected={scopeIndex === 1}
            onMouseEnter={() => setScopeIndex(1)}
            onMouseDown={(e) => {
              e.preventDefault();
              insertChatWithScope(pickingChat, { mode: "recent", turns: recentTurns });
            }}
            className={`flex h-12 cursor-pointer items-center gap-2.5 rounded-lg px-2.5 ${scopeIndex === 1 ? "bg-fill" : ""}`}
            data-mention-scope="recent"
          >
            <History size={15} className="shrink-0 text-dim" aria-hidden />
            <span className="min-w-0 flex-1 truncate text-sm font-medium text-ink">
              {t("agents.chat.ref.recent", { count: recentTurns })}
            </span>
            <span className="flex shrink-0 items-center gap-1" onMouseDown={(e) => e.stopPropagation()}>
              {RECENT_TURN_PRESETS.map((n) => (
                <button
                  key={n}
                  type="button"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={(e) => {
                    e.stopPropagation();
                    setRecentTurns(n);
                  }}
                  aria-pressed={recentTurns === n}
                  className={`flex h-6 min-w-6 items-center justify-center rounded-md px-1.5 text-xs font-medium tabular-nums transition-colors outline-none focus-visible:ring-2 focus-visible:ring-accent ${recentTurns === n ? "bg-accent text-white" : "bg-canvas text-dim hover:bg-fill-hover hover:text-ink"}`}
                  data-mention-turns={n}
                >
                  {n}
                </button>
              ))}
            </span>
          </div>
          <div
            role="option"
            aria-selected={scopeIndex === 2}
            onMouseEnter={() => setScopeIndex(2)}
            onMouseDown={(e) => {
              e.preventDefault();
              openMessagesPicker(pickingChat);
            }}
            className={`flex h-12 cursor-pointer items-center gap-2.5 rounded-lg px-2.5 ${scopeIndex === 2 ? "bg-fill" : ""}`}
            data-mention-scope="messages"
          >
            <ListChecks size={15} className="shrink-0 text-dim" aria-hidden />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm font-medium text-ink">{t("agents.chat.ref.pickMessages")}</span>
              <span className="block truncate text-xs text-dim">{t("agents.chat.ref.pickMessagesHint")}</span>
            </span>
            <ChevronRight size={14} className="shrink-0 text-dim" aria-hidden />
          </div>
        </div>
      ) : (
        <>
          <div className="ag-scroll min-h-0 flex-1 space-y-1 overflow-y-auto overscroll-contain p-1.5" data-mention-messages-list="">
            {msgLoad.loading ? (
              <>
                <SkeletonBar className="h-12 w-full rounded-lg" />
                <SkeletonBar className="h-12 w-full rounded-lg" />
                <SkeletonBar className="h-12 w-full rounded-lg" />
              </>
            ) : msgLoad.error ? (
              <div className="flex h-full flex-col items-center justify-center gap-2 px-3 text-center">
                <span className="text-xs text-dim">{t("agents.chat.ref.loadFailed")}</span>
                <button
                  type="button"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => loadChatMessages(pickingChat)}
                  className="inline-flex h-7 items-center gap-1 rounded-lg bg-fill px-2.5 text-xs font-medium text-ink hover:bg-fill-hover focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
                >
                  <RotateCw size={12} aria-hidden />
                  {t("agents.chat.retry")}
                </button>
              </div>
            ) : newestFirstMsgs.length === 0 ? (
              <div className="flex h-full items-center justify-center px-3 text-xs text-dim">{t("agents.chat.ref.emptyMessages")}</div>
            ) : (
              newestFirstMsgs.map((m) => {
                const checked = selectedMsgIds.includes(m.id);
                const preview = m.body.replace(/\s+/g, " ").trim();
                return (
                  <button
                    key={m.id}
                    type="button"
                    role="checkbox"
                    aria-checked={checked}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => toggleMsgId(m.id)}
                    className={`flex h-12 w-full items-center gap-2 rounded-lg px-2 text-left transition-colors outline-none hover:bg-fill focus-visible:ring-2 focus-visible:ring-accent ${checked ? "bg-fill" : ""}`}
                    data-mention-msg={m.id}
                  >
                    <span
                      className={`flex size-4 shrink-0 items-center justify-center rounded border transition-colors ${checked ? "border-accent bg-accent text-white" : "border-line bg-canvas"}`}
                      aria-hidden
                    >
                      {checked && <Check size={11} strokeWidth={2.5} />}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="flex h-4 items-center gap-1.5 text-xs">
                        <span className="truncate font-medium text-ink">{m.senderName || (m.fromType === "human" ? t("agents.chat.ref.person") : t("agents.chat"))}</span>
                        <span className="ml-auto shrink-0 text-dim tabular-nums">#{m.seq}</span>
                      </span>
                      <span className="block truncate text-xs text-dim" title={preview}>
                        {preview || "…"}
                      </span>
                    </span>
                  </button>
                );
              })
            )}
          </div>
          <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-t border-line px-2.5">
            <span className="truncate text-xs text-dim tabular-nums">
              {t("agents.chat.ref.selectedCount", { count: selectedMsgIds.length })}
            </span>
            <button
              type="button"
              disabled={selectedMsgIds.length === 0}
              onMouseDown={(e) => e.preventDefault()}
              onClick={confirmPickedMessages}
              className="flex h-7 shrink-0 items-center justify-center rounded-lg bg-accent px-2.5 text-xs font-medium text-white transition-colors outline-none enabled:hover:bg-accent-hover focus-visible:ring-2 focus-visible:ring-accent disabled:bg-fill disabled:text-dim"
              data-mention-messages-confirm=""
            >
              {t("agents.chat.ref.insert")}
            </button>
          </div>
        </>
      )}
    </div>
  ) : choices.length > 0 ? (
    <div
      role="listbox"
      className={`ag-scroll ${popoverClass} overflow-y-auto overscroll-contain p-1.5`}
      data-mention-list
    >
      {choices.map((c, i) => (
        <div
          key={c.key}
          role="option"
          aria-selected={i === active}
          ref={i === active ? (el) => el?.scrollIntoView({ block: "nearest" }) : undefined}
          onMouseEnter={() => setActive(i)}
          onMouseDown={(e) => {
            e.preventDefault();
            choose(c);
          }}
          className={`flex h-10 shrink-0 cursor-pointer items-center gap-2.5 rounded-lg px-2.5 ${i === active ? "bg-fill" : ""}`}
          {...(c.kind === "chat" ? { "data-mention-chat": c.chat.id } : c.kind === "task" ? { "data-mention-task": c.task.id } : c.kind === "skill" ? { "data-mention-skill": c.skill.id } : {})}
        >
          {c.kind === "agent" ? (
            <>
              <AgentMark kind={c.agent.kind} size={18} agent={c.agent} />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm">{c.agent.name}</span>
                <span className="block truncate text-xs text-dim">{agentState(c.agent)}</span>
              </span>
            </>
          ) : c.kind === "task" ? (
            <>
              <CheckSquare className="size-4 shrink-0 text-dim" />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm">{c.task.title}</span>
                <span className="block truncate text-xs text-dim">
                  {c.task.ownerName ?? c.task.status}
                  {c.task.readOnly ? ` · ${t("agents.task.readOnly")}` : ""}
                </span>
              </span>
            </>
          ) : c.kind === "page" ? (
            <>
              <span className="flex w-6 shrink-0 items-center justify-center text-dim">
                <PageGlyph icon={c.page.icon} kind={c.page.kind} size={15} />
              </span>
              <span className="min-w-0 flex-1 truncate text-sm" title={pageTitle(c.page.title)}>
                {pageTitle(c.page.title)}
              </span>
            </>
          ) : c.kind === "chat" ? (
            <>
              <span className="flex w-6 shrink-0 items-center justify-center text-dim">
                <MessageSquareText size={15} aria-hidden />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm" title={c.chat.title || t("agents.chat.new")}>
                  {c.chat.title || t("agents.chat.new")}
                </span>
                <span className="flex h-4 min-w-0 items-center gap-2 text-xs text-dim">
                  <span className="truncate">
                    {(c.chat.agentId ? agentNames.get(c.chat.agentId) : undefined) ?? t("agents.chat")}
                  </span>
                  {c.chat.archived && <span className="shrink-0">{t("agents.project.archived")}</span>}
                  {c.chat.readOnly && <span className="shrink-0">{t("tokens.readOnly")}</span>}
                </span>
              </span>
              <ChevronRight size={14} className="shrink-0 text-dim" aria-hidden />
            </>
          ) : c.kind === "file" ? (
            <>
              <FileTypeIcon path={c.path} className="w-6" />
              <span className="flex min-w-0 flex-1 items-baseline gap-2" title={c.path}>
                <span className="max-w-3/4 shrink-0 truncate text-sm">{c.path.split("/").pop()}</span>
                <span className="min-w-0 truncate text-xs text-dim">{c.path.split("/").slice(0, -1).join("/")}</span>
              </span>
            </>
          ) : c.kind === "skill" ? (
            <>
              <Sparkles size={16} className="shrink-0 text-dim" aria-hidden />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm">{c.skill.name}</span>
                <span className="block truncate text-xs text-dim">{c.skill.description || c.skill.tags.join(", ") || t("skills.title")}</span>
              </span>
            </>
          ) : (
            <>
              <c.command.icon size={16} className="shrink-0 text-dim" aria-hidden />
              <span className="w-20 shrink-0 text-sm">/{c.command.name}</span>
              <span className="min-w-0 flex-1 truncate text-xs text-dim">{c.command.label}</span>
            </>
          )}
        </div>
      ))}
    </div>
  ) : null;

  return {
    draft,
    list: listNode,
    field: {
      onChange: (e) => {
        const { text, at } = draft.edit(e.target.value, e.target.selectionStart);
        writeBody(text, at);
        setDismissed(false);
        setPickingChat(null);
      },
      onSelect: (e) => setCaret(draft.offset(e.currentTarget.selectionStart)),
    },
    onKeyDown: (e) => {
      const key = e.key.toLowerCase();
      if ((e.metaKey || e.ctrlKey) && !e.altKey && key === "z") {
        if (!restoreSnap(e.shiftKey ? "redo" : "undo")) return false;
        e.preventDefault();
        return true;
      }
      if (e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && key === "y") {
        if (!restoreSnap("redo")) return false;
        e.preventDefault();
        return true;
      }
      if (pickingChat) {
        if (e.key === "Escape") {
          if (pickingStep === "messages") {
            setPickingStep("scope");
            setSelectedMsgIds([]);
          } else {
            setPickingChat(null);
          }
          e.preventDefault();
          return true;
        }
        if (pickingStep === "scope") {
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            setScopeIndex((i) => (i + (e.key === "ArrowDown" ? 1 : -1) + 3) % 3);
            e.preventDefault();
            return true;
          }
          if (e.key === "Enter" || e.key === "Tab") {
            if (scopeIndex === 0) insertChatWithScope(pickingChat, { mode: "summary" });
            else if (scopeIndex === 1) insertChatWithScope(pickingChat, { mode: "recent", turns: recentTurns });
            else openMessagesPicker(pickingChat);
            e.preventDefault();
            return true;
          }
        } else if (e.key === "Enter" && selectedMsgIds.length > 0) {
          confirmPickedMessages();
          e.preventDefault();
          return true;
        }
        return false;
      }
      if (!choices.length) return false;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") setActive((i) => (i + (e.key === "ArrowDown" ? 1 : -1) + choices.length) % choices.length);
      else if (e.key === "Enter" || e.key === "Tab") choose(choices[Math.min(active, choices.length - 1)]!);
      else if (e.key === "Escape") setDismissed(true);
      else return false;
      e.preventDefault();
      return true;
    },
    /** As if "@" was typed where the caret is. */
    open: () => {
      const before = body.slice(0, caret);
      const at = /[\w.-]$/.test(before) ? " @" : "@";
      put(before + at + body.slice(caret), caret + at.length);
    },
    undo: () => restoreSnap("undo"),
    redo: () => restoreSnap("redo"),
  };
}
