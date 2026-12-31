import { mentionDraft } from "./mentionDraft";
import { useEffect, useMemo, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { CheckSquare, MessageSquareText, type LucideIcon } from "lucide-react";
import { t, type AgentChatInfo, type AgentInfo, type AgentTaskInfo, type PageSummary } from "@nootion/shared";
import { PageGlyph } from "../lib/icons";
import { pageTitle } from "../lib/tree";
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

/** Structured markdown reference inserted when a project conversation is picked from `@`. */
export function formatChatMention(chat: Pick<AgentChatInfo, "id" | "spaceId" | "projectId" | "title">): string {
  const safe = (chat.title || t("agents.chat.new")).replace(/[[\]\r\n]/g, " ").trim() || chat.id;
  const href = buildAgentsPath({ space: chat.spaceId, project: chat.projectId, task: "chat", chat: chat.id });
  return `[${safe}](${href})`;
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

type Choice =
  | { kind: "agent"; key: string; agent: AgentInfo }
  | { kind: "task"; key: string; task: AgentTaskInfo }
  | { kind: "page"; key: string; page: PageSummary }
  | { kind: "chat"; key: string; chat: AgentChatInfo }
  | { kind: "file"; key: string; path: string }
  | { kind: "command"; key: string; command: SlashCommand };

/** Names agents, tasks, project pages, project conversations, or files as one types "@", and runs slash commands as one types "/". */
export function useMentions({
  agents,
  tasks = NO_TASKS,
  pages = NO_PAGES,
  chats = NO_CHATS,
  files = NO_FILES,
  commands = [],
  body,
  setBody,
  box,
  above,
}: {
  agents: AgentInfo[];
  tasks?: readonly AgentTaskInfo[];
  pages?: PageSummary[];
  chats?: AgentChatInfo[];
  files?: string[];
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
} {
  const draft = useMemo(() => mentionDraft(body, agents), [body, agents]);
  const [caret, setCaret] = useState(0);
  const [active, setActive] = useState(0);
  const [dismissed, setDismissed] = useState(false);
  const beforeCaret = body.slice(0, caret);
  // After anything but a letter of an e-mail address: Chinese puts no space before the "@".
  const atTyped = beforeCaret.match(/(?:^|[^\w.-])@([^\s@]*)$/);
  const slashTyped = !atTyped && commands.length ? beforeCaret.match(/(?:^|\s)\/([^\s/]*)$/) : null;
  const query = atTyped?.[1] ?? slashTyped?.[1];
  const q = (query ?? "").toLocaleLowerCase();

  const naming = !!atTyped;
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
        ]
      : slashTyped
        ? commands
            .filter((c) => c.name.toLocaleLowerCase().includes(q) || c.label.toLocaleLowerCase().includes(q))
            .map((command): Choice => ({ kind: "command", key: `c:${command.name}`, command }))
        : [];
  useEffect(() => setActive(0), [query, !!atTyped, !!slashTyped]);

  const put = (text: string, at: number) => {
    setBody(text);
    setCaret(at);
    setDismissed(false);
    requestAnimationFrame(() => {
      box.current?.focus();
      const pos = mentionDraft(text.slice(0, at)).value.length;
      box.current?.setSelectionRange(pos, pos);
    });
  };
  const choose = (choice: Choice) => {
    if (choice.kind === "command") {
      const start = caret - (query?.length ?? 0) - 1;
      const next = `${body.slice(0, start)}${body.slice(caret)}`.trimStart();
      setBody(next);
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
    if (choice.kind === "chat") {
      const inserted = formatChatMention(choice.chat);
      const start = caret - (query?.length ?? 0) - 1;
      put(`${body.slice(0, start)}${inserted} ${body.slice(caret)}`, start + inserted.length + 1);
      return;
    }
    const inserted = choice.kind === "agent" ? choice.agent.name : choice.path;
    const start = caret - (query?.length ?? 0);
    put(`${body.slice(0, start)}${inserted} ${body.slice(caret)}`, start + inserted.length + 1);
  };

  return {
    draft,
    list: choices.length > 0 && (
      <div
        role="listbox"
        className={`ag-scroll absolute left-0 z-20 h-72 w-96 max-w-full overflow-y-auto overscroll-contain rounded-xl bg-card p-1.5 ring-1 ring-line ${above ? "bottom-full mb-2" : "top-full mt-2"}`}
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
            {...(c.kind === "chat" ? { "data-mention-chat": c.chat.id } : c.kind === "task" ? { "data-mention-task": c.task.id } : {})}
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
              </>
            ) : c.kind === "file" ? (
              <>
                <FileTypeIcon path={c.path} className="w-6" />
                <span className="flex min-w-0 flex-1 items-baseline gap-2" title={c.path}>
                  <span className="max-w-3/4 shrink-0 truncate text-sm">{c.path.split("/").pop()}</span>
                  <span className="min-w-0 truncate text-xs text-dim">{c.path.split("/").slice(0, -1).join("/")}</span>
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
    ),
    field: {
      onChange: (e) => {
        const { text, at } = draft.edit(e.target.value, e.target.selectionStart);
        setBody(text);
        setCaret(at);
        setDismissed(false);
      },
      onSelect: (e) => setCaret(draft.offset(e.currentTarget.selectionStart)),
    },
    onKeyDown: (e) => {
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
  };
}
