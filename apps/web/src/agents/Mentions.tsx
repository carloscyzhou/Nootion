import { useEffect, useMemo, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import type { LucideIcon } from "lucide-react";
import type { AgentInfo } from "@nootion/shared";
import { matchFiles } from "./fileLinks";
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

type Choice =
  | { kind: "agent"; key: string; agent: AgentInfo }
  | { kind: "file"; key: string; path: string }
  | { kind: "command"; key: string; command: SlashCommand };

/** Names agents or files as one types "@", and runs slash commands as one types "/". */
export function useMentions({
  agents,
  files = NO_FILES,
  commands = [],
  body,
  setBody,
  box,
  above,
}: {
  agents: AgentInfo[];
  files?: string[];
  commands?: SlashCommand[];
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
  const beforeCaret = body.slice(0, caret);
  // After anything but a letter of an e-mail address: Chinese puts no space before the "@".
  const atTyped = beforeCaret.match(/(?:^|[^\w.-])@([^\s@]*)$/);
  const slashTyped = !atTyped && commands.length ? beforeCaret.match(/(?:^|\s)\/([^\s/]*)$/) : null;
  const query = atTyped?.[1] ?? slashTyped?.[1];
  const q = (query ?? "").toLocaleLowerCase();

  const naming = !!atTyped;
  const found = useMemo(() => (naming ? matchFiles(files, q, 20) : NO_FILES), [files, q, naming]);

  const choices: Choice[] = dismissed
    ? []
    : atTyped
      ? [
          ...agents
            .filter((a) => a.name.toLocaleLowerCase().includes(q))
            .map((agent): Choice => ({ kind: "agent", key: `a:${agent.id}`, agent })),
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
      box.current?.setSelectionRange(at, at);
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
    const inserted = choice.kind === "agent" ? choice.agent.name : choice.path;
    const start = caret - (query?.length ?? 0);
    put(`${body.slice(0, start)}${inserted} ${body.slice(caret)}`, start + inserted.length + 1);
  };

  return {
    list: choices.length > 0 && (
      <div
        role="listbox"
        className={`absolute left-0 z-10 max-h-72 w-96 max-w-full overflow-y-auto rounded-xl bg-card p-1.5 ring-1 ring-line ${above ? "bottom-full mb-2" : "top-full mt-2"}`}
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
            className={`flex h-10 cursor-pointer items-center gap-2.5 rounded-lg px-2.5 ${i === active ? "bg-fill" : ""}`}
          >
            {c.kind === "agent" ? (
              <>
                <AgentMark kind={c.agent.kind} size={18} agent={c.agent} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm">{c.agent.name}</span>
                  <span className="block truncate text-xs text-dim">{agentState(c.agent)}</span>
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
