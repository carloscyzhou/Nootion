import { useEffect, useMemo, useRef, useState } from "react";
import { keepPreviousData, useQueries, useQueryClient } from "@tanstack/react-query";
import { Archive, ArchiveRestore, ChevronRight, Trash2 } from "lucide-react";
import { t, type ArchivedChatInfo } from "@nootion/shared";
import { SkeletonBar } from "../components/Skeleton";
import { api } from "../lib/api";
import { ask } from "../lib/confirm";
import { refreshAgents } from "../lib/live";
import { Button } from "../ui/button";
import { Crossfade } from "../ui/crossfade";
import { Empty } from "../ui/empty";
import { ChatOwnerAvatar } from "./ChatView";
import { spacePath, type AgentSpace } from "./data";
import { LazyScroll } from "./LazyScroll";
import { IconButton, inputClass } from "./parts";

/** One project (or the chats without a project) and the archived conversations in it. */
export interface ArchivedChatGroup {
  key: string;
  spaceId: string;
  projectId: string | null;
  name: string;
  chats: ArchivedChatInfo[];
}

/** A visible tree row: a project header, or one conversation under it. */
export type ArchivedChatRow =
  | { kind: "group"; group: ArchivedChatGroup }
  | { kind: "chat"; group: ArchivedChatGroup; chat: ArchivedChatInfo };

const ROW = "flex h-10 w-full min-w-0 items-center gap-2 px-3";

/**
 * Groups archived conversations by project. Chats without a project go last.
 * @param chats Archived conversations, already filtered.
 * @param spaceNameOf Space title, used when more than one space is shown.
 * @param manySpaces Whether to prefix the space name.
 */
export function groupArchivedChats(
  chats: ArchivedChatInfo[],
  spaceNameOf: (spaceId: string) => string,
  manySpaces: boolean,
): ArchivedChatGroup[] {
  const groups = new Map<string, ArchivedChatGroup>();
  for (const chat of chats) {
    const key = `${chat.spaceId}:${chat.projectId ?? ""}`;
    let group = groups.get(key);
    if (!group) {
      const project = chat.projectName?.trim() || "";
      const base = chat.projectId ? project || chat.projectId : t("agents.chat.archivedNoProject");
      group = {
        key,
        spaceId: chat.spaceId,
        projectId: chat.projectId,
        name: manySpaces ? `${spaceNameOf(chat.spaceId)} / ${base}` : base,
        chats: [],
      };
      groups.set(key, group);
    }
    group.chats.push(chat);
  }
  return [...groups.values()].sort((a, b) => {
    if (!a.projectId !== !b.projectId) return a.projectId ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

/**
 * Keeps conversations whose title or project name contains every search word.
 * @param chats Archived conversations.
 * @param query Raw search text.
 */
export function filterArchivedChats(chats: ArchivedChatInfo[], query: string): ArchivedChatInfo[] {
  const words = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (!words.length) return chats;
  return chats.filter((chat) => {
    const hay = `${chat.title} ${chat.projectName ?? ""} ${chat.projectId ? "" : t("agents.chat.archivedNoProject")}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}

/**
 * How many of the given ids are selected: none, some, or all.
 * @param ids Conversation ids in the group.
 * @param selected Currently selected ids.
 */
export function groupCheckState(ids: string[], selected: ReadonlySet<string>): "none" | "some" | "all" {
  const n = ids.filter((id) => selected.has(id)).length;
  if (!n) return "none";
  return n === ids.length ? "all" : "some";
}

/**
 * Flattens open groups into rows for the scrolling list.
 * @param groups Project groups.
 * @param opened Group keys that are expanded.
 */
export function flattenArchivedRows(groups: ArchivedChatGroup[], opened: ReadonlySet<string>): ArchivedChatRow[] {
  const rows: ArchivedChatRow[] = [];
  for (const group of groups) {
    rows.push({ kind: "group", group });
    if (opened.has(group.key)) for (const chat of group.chats) rows.push({ kind: "chat", group, chat });
  }
  return rows;
}

/**
 * Independent page for archived conversations: tree by project, search, multi-select, restore and delete.
 */
export function ArchivedChatsPage({
  spaces,
  onOpen,
}: {
  spaces: AgentSpace[];
  onOpen: (chat: ArchivedChatInfo) => void;
}) {
  const qc = useQueryClient();
  const queries = useQueries({
    queries: spaces.map((s) => ({
      queryKey: ["agents", s.spaceId, "archivedChats"],
      queryFn: async () => (await api<{ chats: ArchivedChatInfo[] }>(spacePath(s.spaceId, "/chats/archived"))).chats,
      placeholderData: keepPreviousData,
    })),
  });
  const loading = queries.some((q) => q.isLoading && !q.data);
  const failed = queries.find((q) => q.error && !q.data);
  const chats = useMemo(() => queries.flatMap((q) => q.data ?? []), [queries]);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [opened, setOpened] = useState<Set<string>>(() => new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const visible = useMemo(() => filterArchivedChats(chats, query), [chats, query]);
  const groups = useMemo(
    () => groupArchivedChats(visible, (id) => spaces.find((s) => s.spaceId === id)?.name ?? id, false),
    [visible, spaces],
  );
  const groupKeys = groups.map((g) => g.key).join("\n");
  const chatIds = chats.map((c) => c.id).join("\n");

  useEffect(() => {
    const validGroups = new Set(groupKeys ? groupKeys.split("\n") : []);
    setOpened((was) => {
      if (was.size === 0) return was;
      const next = new Set([...was].filter((key) => validGroups.has(key)));
      return next.size === was.size ? was : next;
    });
    const live = new Set(chatIds ? chatIds.split("\n") : []);
    setSelected((was) => {
      if (was.size === 0) return was;
      const next = new Set([...was].filter((id) => live.has(id)));
      return next.size === was.size ? was : next;
    });
  }, [groupKeys, chatIds]);


  const rows = flattenArchivedRows(groups, opened);
  const selectedChats = chats.filter((c) => selected.has(c.id));
  const hiddenSelected = selectedChats.filter((c) => !visible.some((v) => v.id === c.id)).length;
  const canDelete = selectedChats.length > 0 && selectedChats.every((c) => !c.readOnly);

  const patchLocal = (ids: string[]) => {
    const gone = new Set(ids);
    for (const s of spaces) {
      qc.setQueryData<ArchivedChatInfo[]>(["agents", s.spaceId, "archivedChats"], (old) => old?.filter((c) => !gone.has(c.id)));
    }
    setSelected((was) => new Set([...was].filter((id) => !gone.has(id))));
  };

  const run = async (ids: ArchivedChatInfo[], path: "/chats/archived/unarchive" | "/chats/archived/delete") => {
    if (!ids.length) return;
    setBusy(true);
    setError(null);
    const bySpace = new Map<string, string[]>();
    for (const chat of ids) bySpace.set(chat.spaceId, [...(bySpace.get(chat.spaceId) ?? []), chat.id]);
    const snapshot = spaces.map((s) => [s.spaceId, qc.getQueryData<ArchivedChatInfo[]>(["agents", s.spaceId, "archivedChats"])] as const);
    patchLocal(ids.map((c) => c.id));
    try {
      for (const [spaceId, spaceIds] of bySpace) {
        await api(spacePath(spaceId, path), { method: "POST", body: { ids: spaceIds } });
        refreshAgents(qc, spaceId);
      }
    } catch (err) {
      for (const [spaceId, data] of snapshot) qc.setQueryData(["agents", spaceId, "archivedChats"], data);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const restore = (ids: ArchivedChatInfo[]) => void run(ids, "/chats/archived/unarchive");
  const remove = async (ids: ArchivedChatInfo[]) => {
    if (!ids.length || ids.some((c) => c.readOnly)) return;
    const title = ids.length === 1 ? ids[0]!.title || t("agents.chat.new") : t("agents.chat.archivedSelected", { n: ids.length });
    if (!(await ask(ids.length === 1 ? t("agents.chat.confirmDelete", { title }) : t("agents.chat.confirmDeleteMany", { n: ids.length })))) return;
    await run(ids, "/chats/archived/delete");
  };

  const toggle = (id: string) =>
    setSelected((was) => {
      const next = new Set(was);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const toggleGroup = (group: ArchivedChatGroup) => {
    const ids = group.chats.map((c) => c.id);
    const state = groupCheckState(ids, selected);
    setSelected((was) => {
      const next = new Set(was);
      for (const id of ids) {
        if (state === "all") next.delete(id);
        else next.add(id);
      }
      return next;
    });
  };

  const state = loading ? "loading" : failed ? "error" : chats.length === 0 ? "empty" : "ready";

  return (
    <div className="relative flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-canvas" data-archived-chats-page="">
      <div className="flex h-12 shrink-0 items-center gap-2 border-b border-line px-3 @3xl:px-4">
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t("agents.chat.archivedSearch")}
          aria-label={t("agents.chat.archivedSearch")}
          className={`${inputClass} h-9 min-w-0 flex-1`}
          data-archived-search=""
        />
      </div>
      <div className="flex h-10 shrink-0 items-center gap-1 overflow-hidden border-b border-line px-3 @3xl:gap-2 @3xl:px-4">
        <span className="min-w-0 flex-1 truncate text-sm text-dim tabular-nums" data-archived-selected="">
          {selected.size
            ? hiddenSelected
              ? t("agents.chat.archivedHiddenSelected", { n: selected.size, hidden: hiddenSelected })
              : t("agents.chat.archivedSelected", { n: selected.size })
            : t("agents.chat.archivedCount", { n: chats.length })}
        </span>
        {selected.size > 0 && (
          <div className="flex shrink-0 items-center gap-1">
            <Button size="sm" variant="plain" disabled={busy} className="max-md:px-2" aria-label={t("agents.project.unarchive")} onClick={() => restore(selectedChats)} data-archived-unarchive="">
              <ArchiveRestore size={16} className="md:hidden" />
              <span className="max-md:hidden">{t("agents.project.unarchive")}</span>
            </Button>
            <Button size="sm" variant="danger" disabled={busy || !canDelete} className="max-md:px-2" aria-label={t("common.delete")} onClick={() => void remove(selectedChats)} data-archived-delete="">
              <Trash2 size={16} className="md:hidden" />
              <span className="max-md:hidden">{t("common.delete")}</span>
            </Button>
            <Button size="sm" variant="ghost" disabled={busy} className="max-md:px-2" onClick={() => setSelected(new Set())} data-archived-clear="">
              {t("agents.chat.clearSelection")}
            </Button>
          </div>
        )}
      </div>
      {error && (
        <p role="alert" className="pointer-events-none absolute inset-x-0 top-24 z-10 mx-auto w-fit max-w-sm truncate rounded-lg border border-line bg-card px-3 py-1.5 text-xs text-bad">
          {error}
        </p>
      )}
      <div className="min-h-0 flex-1">
        <Crossfade state={state}>
          {state === "loading" ? (
            <div className="h-full overflow-hidden" role="status" aria-label={t("common.loading")}>
              {Array.from({ length: 8 }, (_, i) => (
                <div key={i} className={ROW}>
                  <SkeletonBar className="size-4 shrink-0" />
                  <SkeletonBar className="h-4 min-w-0 flex-1" />
                </div>
              ))}
            </div>
          ) : state === "error" ? (
            <Empty
              icon={Archive}
              title={failed?.error instanceof Error ? failed.error.message : t("agents.chat.archivedError")}
              action={
                <Button variant="plain" onClick={() => queries.forEach((q) => void q.refetch())}>
                  {t("connectors.retry")}
                </Button>
              }
            />
          ) : state === "empty" ? (
            <Empty icon={Archive} title={t("agents.chat.archivedNone")} text={t("agents.chat.archivedEmpty")} />
          ) : visible.length === 0 ? (
            <Empty
              icon={Archive}
              title={t("agents.chat.archivedNoMatch")}
              action={
                <Button variant="plain" onClick={() => setQuery("")}>
                  {t("plugins.clearSearch")}
                </Button>
              }
            />
          ) : (
            <LazyScroll name="archived-chats" total={rows.length} className="h-full">
              {(shown) => (
                <div>
                  {rows.slice(0, shown).map((row) =>
                    row.kind === "group" ? (
                      <GroupRow
                        key={row.group.key}
                        group={row.group}
                        open={opened.has(row.group.key)}
                        check={groupCheckState(
                          row.group.chats.map((c) => c.id),
                          selected,
                        )}
                        onToggle={() =>
                          setOpened((was) => {
                            const next = new Set(was);
                            if (next.has(row.group.key)) next.delete(row.group.key);
                            else next.add(row.group.key);
                            return next;
                          })
                        }
                        onCheck={() => toggleGroup(row.group)}
                      />
                    ) : (
                      <ChatRow
                        key={row.chat.id}
                        chat={row.chat}
                        checked={selected.has(row.chat.id)}
                        busy={busy}
                        onCheck={() => toggle(row.chat.id)}
                        onOpen={() => onOpen(row.chat)}
                        onRestore={() => restore([row.chat])}
                        onDelete={() => void remove([row.chat])}
                      />
                    ),
                  )}
                </div>
              )}
            </LazyScroll>
          )}
        </Crossfade>
      </div>
    </div>
  );
}

/** Project header: expand, count, and select all / some / none. */
function GroupRow({
  group,
  open,
  check,
  onToggle,
  onCheck,
}: {
  group: ArchivedChatGroup;
  open: boolean;
  check: "none" | "some" | "all";
  onToggle: () => void;
  onCheck: () => void;
}) {
  const box = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (box.current) box.current.indeterminate = check === "some";
  }, [check]);
  return (
    <div className={`${ROW} bg-card`} data-archived-group={group.key}>
      <input
        ref={box}
        type="checkbox"
        className="size-4 shrink-0 accent-accent"
        checked={check === "all"}
        onChange={onCheck}
        aria-label={group.name}
        data-archived-group-check=""
      />
      <button type="button" onClick={onToggle} className="flex min-w-0 flex-1 items-center gap-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-accent" aria-expanded={open}>
        <ChevronRight size={16} className={`shrink-0 text-dim ${open ? "rotate-90" : ""}`} />
        <span className="min-w-0 flex-1 truncate text-sm font-medium" title={group.name}>
          {group.name}
        </span>
        <span className="shrink-0 text-xs text-dim tabular-nums">{group.chats.length}</span>
      </button>
    </div>
  );
}

/** One archived conversation: select, open, restore, or delete. */
function ChatRow({
  chat,
  checked,
  busy,
  onCheck,
  onOpen,
  onRestore,
  onDelete,
}: {
  chat: ArchivedChatInfo;
  checked: boolean;
  busy: boolean;
  onCheck: () => void;
  onOpen: () => void;
  onRestore: () => void;
  onDelete: () => void;
}) {
  const title = chat.title || t("agents.chat.new");
  return (
    <div className={`${ROW} pl-8`} data-archived-chat={chat.id}>
      <input type="checkbox" className="size-4 shrink-0 accent-accent" checked={checked} onChange={onCheck} aria-label={title} data-archived-chat-check="" />
      <button type="button" onClick={onOpen} className="flex min-w-0 flex-1 items-center gap-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-accent">
        <ChatOwnerAvatar chat={chat} size={16} />
        <span className="min-w-0 flex-1 truncate text-sm" title={title}>
          {title}
        </span>
      </button>
      <IconButton label={t("agents.project.unarchive")} disabled={busy} className="size-8 shrink-0 rounded-lg" data-chat-unarchive="" onClick={onRestore}>
        <ArchiveRestore size={16} />
      </IconButton>
      {!chat.readOnly && (
        <IconButton label={t("common.delete")} disabled={busy} className="size-8 shrink-0 rounded-lg" data-chat-delete="" onClick={onDelete}>
          <Trash2 size={16} />
        </IconButton>
      )}
    </div>
  );
}
