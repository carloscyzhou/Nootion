import { useLayoutEffect, useState } from "react";
import { ChevronRight, Files, Paperclip } from "lucide-react";
import { t, type AgentMessageInfo, type AgentTaskInfo } from "@nootion/shared";
import { LazyScroll } from "./LazyScroll";
import { PageLinkChip } from "./RichText";

type Output = { href: string; label: string; pageId?: string };

/**
 * Collects this conversation's output pages and images: agent attachments, linked pages, and this chat's task results.
 * @param messages Messages already loaded for this chat.
 * @param tasks Tasks dispatched from this chat.
 * @param chatId Current conversation; tasks from another chat are left out.
 */
export function chatOutputs(
  messages: readonly (Pick<AgentMessageInfo, "fromType" | "kind" | "body" | "files"> & { threadId?: string })[],
  tasks: readonly Pick<AgentTaskInfo, "resultFiles" | "resultSummary" | "sourceChatId">[],
  chatId?: string,
) {
  const items = new Map<string, Output>();
  function add(url: string, label: string) {
    const href = typeof window !== "undefined" && url.startsWith(window.location.origin + "/") ? url.slice(window.location.origin.length) : url;
    const pageId = /^\/page\/([\w-]+)\/?(?:[?#].*)?$/.exec(href)?.[1];
    if (!pageId && !/^\/api\/attachments\/[\w-]+$/.test(href)) return;
    if (pageId === "." || pageId === "..") return;
    const key = pageId ? "/page/" + pageId : href;
    if (!items.has(key)) items.set(key, { href, label: label || key.split("/").pop()!, pageId });
  }
  function collect(body: string, files: AgentMessageInfo["files"]) {
    for (const file of files) add(file.url, file.name);
    let fenced = false;
    for (const line of body.split("\n")) {
      if (/^\s*```/.test(line)) {
        fenced = !fenced;
        continue;
      }
      if (fenced) continue;
      const prose = line.replace(/`[^`]*`/g, "");
      for (const match of prose.matchAll(/\[([^\]]*)\]\(([^)]+)\)/g)) {
        add(match[2]!.trim().replace(/\s+"[^"]*"$/, "").replace(/^<(.*)>$/, "$1"), match[1]!);
      }
    }
  }
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (chatId && m.threadId && m.threadId !== `chat:${chatId}`) continue;
    if (m.fromType === "agent" && m.kind !== "status_update") collect(m.body, m.files);
  }
  for (const task of tasks) {
    if (chatId && task.sourceChatId && task.sourceChatId !== chatId) continue;
    collect(task.resultSummary ?? "", task.resultFiles ?? []);
  }
  return [...items.values()];
}

const row = "flex h-9 min-w-0 items-center gap-2 rounded-lg px-2 text-xs text-ink outline-none hover:bg-fill focus-visible:ring-2 focus-visible:ring-accent";

/** Loads older history when the outputs list is short or scrolled near its end. */
function loadOlderOutputs(chatId: string, more: boolean, loading: boolean, failed: boolean, load: () => void) {
  if (!more || loading || failed) return;
  const el = document.querySelector(`[data-lazy="outputs:${chatId}"]`);
  if (!(el instanceof HTMLElement)) return;
  const short = el.scrollHeight <= el.clientHeight + 24;
  const nearEnd = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  if (short || nearEnd) load();
}

export function ChatOutputs({ chatId, items, more, loading, failed, load }: {
  chatId: string;
  items: Output[];
  more: boolean;
  loading: boolean;
  failed: boolean;
  load: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  useLayoutEffect(() => {
    if (!expanded) return;
    loadOlderOutputs(chatId, more, loading, failed, load);
  }, [expanded, chatId, more, loading, failed, items.length, load]);
  if (!items.length && !more) return null;
  const open = expanded;
  return (
    <section className="flex min-h-10 min-w-0 flex-col overflow-hidden rounded-xl border border-line bg-card" data-chat-outputs="">
      <button type="button" aria-expanded={open} onClick={() => setExpanded(!open)}
        className="flex h-10 shrink-0 items-center gap-2 px-3 text-xs font-medium outline-none hover:bg-fill focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent">
        <Files size={16} className="shrink-0 text-dim" aria-hidden />
        <span className="min-w-0 flex-1 truncate text-left">{t("agents.chat.outputs")}</span>
        {items.length > 0 && <span className="shrink-0 text-dim tabular-nums">{items.length}</span>}
        <ChevronRight size={16} className={`shrink-0 text-dim transition-transform motion-reduce:transition-none ${open ? "rotate-90" : ""}`} aria-hidden />
      </button>
      {open && <LazyScroll
        name={`outputs:${chatId}`}
        total={items.length}
        className="max-h-48 min-h-0 border-t border-line p-1"
        onScrollTop={() => loadOlderOutputs(chatId, more, loading, failed, load)}
      >
        {(shown) => <>
          {items.slice(0, shown).map(({ href, label, pageId }) => pageId
            ? <PageLinkChip key={href} href={href} pageId={pageId} label={label} rowClass={row} />
            : <a key={href} href={href} title={label} target="_blank" rel="noopener noreferrer" className={row}>
                <Paperclip size={16} className="shrink-0 text-dim" aria-hidden />
                <span className="min-w-0 truncate">{label}</span>
              </a>)}
          {more && shown >= items.length && (loading || failed) && (
            failed ? (
              <button type="button" onClick={load} className={`${row} w-full justify-center text-dim`} data-chat-outputs-retry="">
                {t("agents.chat.outputsRetry")}
              </button>
            ) : (
              <p className="flex h-9 items-center justify-center text-xs text-dim" data-chat-outputs-loading="">{t("common.loading")}</p>
            )
          )}
        </>}
      </LazyScroll>}
    </section>
  );
}
