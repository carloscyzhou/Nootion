import { useEffect, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import type { AgentInfo } from "@nootion/shared";
import { AgentMark, agentState } from "./parts";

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

/** Names agents in a text box as one types "@": the list to choose from, with how each one is, and the keys that work it. */
export function useMentions({
  agents,
  body,
  setBody,
  box,
  above,
}: {
  agents: AgentInfo[];
  body: string;
  setBody: (body: string) => void;
  box: RefObject<HTMLTextAreaElement | null>;
  /** The list opens over the box, not under it. */
  above?: boolean;
}): {
  list: ReactNode;
  field: { onChange: (e: { target: HTMLTextAreaElement }) => void; onSelect: (e: { currentTarget: HTMLTextAreaElement }) => void };
  onKeyDown: (e: KeyboardEvent) => boolean;
  open: () => void;
} {
  const [caret, setCaret] = useState(0);
  const [active, setActive] = useState(0);
  const [dismissed, setDismissed] = useState(false);
  // After anything but a letter of an e-mail address: Chinese puts no space before the "@".
  const typed = body.slice(0, caret).match(/(?:^|[^\w.-])@([^\s@]*)$/);
  const query = typed?.[1];
  const choices = typed && !dismissed ? agents.filter((a) => a.name.toLocaleLowerCase().includes(query!.toLocaleLowerCase())) : [];
  useEffect(() => setActive(0), [query]);

  const put = (text: string, at: number) => {
    setBody(text);
    setCaret(at);
    setDismissed(false);
    requestAnimationFrame(() => {
      box.current?.focus();
      box.current?.setSelectionRange(at, at);
    });
  };
  const choose = (agent: AgentInfo) => {
    const start = caret - (query?.length ?? 0);
    put(`${body.slice(0, start)}${agent.name} ${body.slice(caret)}`, start + agent.name.length + 1);
  };

  return {
    list: choices.length > 0 && (
      <div
        role="listbox"
        className={`absolute left-0 z-10 max-h-72 w-72 max-w-full overflow-y-auto rounded-xl bg-card p-2 ring-1 ring-line ${above ? "bottom-full mb-2" : "top-full mt-2"}`}
        data-mention-list
      >
        {choices.map((a, i) => (
          <div
            key={a.id}
            role="option"
            aria-selected={i === active}
            onMouseEnter={() => setActive(i)}
            onMouseDown={(e) => {
              e.preventDefault();
              choose(a);
            }}
            className={`flex h-12 cursor-pointer items-center gap-3 rounded-lg px-2 ${i === active ? "bg-fill" : ""}`}
          >
            <AgentMark kind={a.kind} size={20} agent={a} />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm">{a.name}</span>
              <span className="block truncate text-xs text-dim">{agentState(a)}</span>
            </span>
          </div>
        ))}
      </div>
    ),
    field: {
      onChange: (e) => {
        setBody(e.target.value);
        setCaret(e.target.selectionStart);
        setDismissed(false);
      },
      onSelect: (e) => setCaret(e.currentTarget.selectionStart),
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
