import { Fragment, type ReactNode } from "react";
import { FileCode2 } from "lucide-react";
import { t } from "@nootion/shared";
import { parseFileLink, type FileLinkTarget } from "./fileLinks";
import { useFilePreview } from "./FileViewer";

/** Compact language/type badge shown before file names (matches IDE-style inline file chips). */
export function FileTypeIcon({ path }: { path: string }) {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  if (ext === "tsx" || ext === "jsx") {
    return (
      <span className="inline-flex shrink-0 items-center text-[11px] leading-none font-semibold text-sky-500" aria-hidden>
        ⚛
      </span>
    );
  }
  if (ext === "ts" || ext === "mts" || ext === "cts") {
    return (
      <span className="inline-flex shrink-0 items-center font-mono text-[10px] leading-none font-bold tracking-tight text-blue-500" aria-hidden>
        TS
      </span>
    );
  }
  if (ext === "js" || ext === "mjs" || ext === "cjs") {
    return (
      <span className="inline-flex shrink-0 items-center font-mono text-[10px] leading-none font-bold tracking-tight text-amber-500" aria-hidden>
        JS
      </span>
    );
  }
  if (ext === "json") {
    return (
      <span className="inline-flex shrink-0 items-center font-mono text-[10px] leading-none font-bold text-amber-600 dark:text-amber-400" aria-hidden>
        {"{}"}
      </span>
    );
  }
  if (ext === "sql") {
    return (
      <span className="inline-flex shrink-0 items-center font-mono text-[9px] leading-none font-bold text-violet-500" aria-hidden>
        SQL
      </span>
    );
  }
  if (ext === "md" || ext === "mdx") {
    return (
      <span className="inline-flex shrink-0 items-center font-mono text-[9px] leading-none font-bold text-slate-500" aria-hidden>
        MD
      </span>
    );
  }
  if (ext === "css" || ext === "scss") {
    return (
      <span className="inline-flex shrink-0 items-center font-mono text-[10px] leading-none font-bold text-indigo-500" aria-hidden>
        #
      </span>
    );
  }
  return <FileCode2 size={12} className="inline-block shrink-0 text-dim" aria-hidden />;
}

const INLINE =
  /(`[^`\n]+`|\*\*[^*\n]+\*\*|\[[^\]\n]+\]\((?:https?|file):\/\/[^\s)]+\)|(?:https?|file):\/\/[^\s<>()"'`，。；）]+|(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]+\.[A-Za-z0-9]+(?::\d+(?:-\d+)?|#L\d+(?:-L?\d+)?)?)/g;

const A = ({ href, children }: { href: string; children: string }) => (
  <a href={href} target="_blank" rel="noopener noreferrer" className="text-link underline-offset-2 hover:underline">
    {children}
  </a>
);

function FileLinkButton({
  target,
  label,
  code,
  onOpen,
}: {
  target: FileLinkTarget;
  label: string;
  code?: boolean;
  onOpen: (target: FileLinkTarget) => void;
}) {
  const full = `${target.path}${target.line ? `:${target.line}${target.endLine && target.endLine > target.line ? `-${target.endLine}` : ""}` : ""}`;
  return (
    <button
      type="button"
      onClick={() => onOpen(target)}
      title={t("agents.files.openFile", { path: full })}
      data-file-link={full}
      className={
        code
          ? "inline-flex items-baseline gap-1 rounded-md bg-fill px-1.5 py-0.5 font-mono text-[0.87em] text-link underline-offset-2 hover:underline focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
          : "inline-flex items-baseline gap-1 text-link underline-offset-2 hover:underline focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
      }
    >
      <FileTypeIcon path={target.path} />
      <span>{label}</span>
    </button>
  );
}

function inline(text: string, onOpenFile: ((target: FileLinkTarget) => void) | null): ReactNode {
  return text.split(INLINE).map((part, i) => {
    if (!(i % 2)) return <Fragment key={i}>{part}</Fragment>;
    if (part.startsWith("`")) {
      const inner = part.slice(1, -1);
      const fileTarget = onOpenFile ? parseFileLink(inner) : null;
      if (fileTarget && onOpenFile) {
        return <FileLinkButton key={i} target={fileTarget} label={inner} code onOpen={onOpenFile} />;
      }
      return (
        <code key={i} className="rounded-md bg-fill px-1.5 py-0.5 text-[0.87em]">
          {inner}
        </code>
      );
    }
    if (part.startsWith("**")) return <strong key={i}>{inline(part.slice(2, -2), onOpenFile)}</strong>;
    const link = /^\[([^\]]+)\]\((.+)\)$/.exec(part);
    if (link) {
      const href = link[2]!;
      const label = link[1]!;
      if (/^file:\/\//i.test(href) && onOpenFile) {
        const parsed = parseFileLink(href);
        if (parsed) return <FileLinkButton key={i} target={parsed} label={label} onOpen={onOpenFile} />;
      }
      if (/^https?:\/\//i.test(href)) {
        return (
          <A key={i} href={href}>
            {label}
          </A>
        );
      }
      return <Fragment key={i}>{label}</Fragment>;
    }
    if (/^https?:\/\//i.test(part)) {
      return (
        <A key={i} href={part}>
          {part}
        </A>
      );
    }
    if (onOpenFile) {
      const fileTarget = parseFileLink(part);
      if (fileTarget) return <FileLinkButton key={i} target={fileTarget} label={part} onOpen={onOpenFile} />;
    }
    return <Fragment key={i}>{part}</Fragment>;
  });
}

export type Block =
  | { type: "code" | "text" | "heading"; text: string }
  | { type: "list"; items: { text: string; depth: number; mark: string }[] }
  | { type: "table"; rows: string[][] };

const ITEM = /^(\s*)(?:([-*•])|(\d+)[.)、])\s+(?:\[([ xX])\]\s+)?(.*)$/;
const cells = (line: string) =>
  line
    .trim()
    .replace(/^\||\|$/g, "")
    .split(/(?<!\\)\|/)
    .map((c) => c.trim());

/** The parts of what agents write: the Markdown they use most, and nothing that could be anything else. */
export function blocksOf(text: string): Block[] {
  const blocks: Block[] = [];
  const lines = text.replace(/\r/g, "").split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const last = blocks[blocks.length - 1];
    if (/^\s*```/.test(line)) {
      const from = ++i;
      while (i < lines.length && !/^\s*```/.test(lines[i]!)) i++;
      blocks.push({ type: "code", text: lines.slice(from, i).join("\n") });
      continue;
    }
    if (!line.trim()) {
      // Ends a paragraph; a list goes on after it.
      if (last?.type === "text") blocks.push({ type: "text", text: "" });
      continue;
    }
    const heading = /^#{1,6}\s+(.*)$/.exec(line);
    if (heading) {
      blocks.push({ type: "heading", text: heading[1]!.replace(/^\*\*(.*)\*\*$/, "$1") });
      continue;
    }
    if (line.includes("|") && /^[\s|:-]*-[\s|:-]*$/.test(lines[i + 1] ?? "") && lines[i + 1]!.includes("|")) {
      const rows = [cells(line)];
      for (i += 2; i < lines.length && lines[i]!.includes("|"); i++) rows.push(cells(lines[i]!));
      i--;
      blocks.push({ type: "table", rows });
      continue;
    }
    const item = ITEM.exec(line);
    if (item) {
      const done = item[4];
      const made = {
        text: item[5]!,
        depth: Math.min(3, Math.floor(item[1]!.length / 2)),
        mark: done === undefined ? (item[3] ? `${item[3]}.` : "•") : done === " " ? "○" : "✓",
      };
      if (last?.type === "list") last.items.push(made);
      else blocks.push({ type: "list", items: [made] });
      continue;
    }
    // A line of its own under an item belongs to it.
    if (last?.type === "list" && /^\s{2,}\S/.test(line)) last.items[last.items.length - 1]!.text += `\n${line.trim()}`;
    else if (last?.type === "text") last.text += `${last.text ? "\n" : ""}${line}`;
    else blocks.push({ type: "text", text: line });
  }
  return blocks.filter((b) => b.type !== "text" || b.text);
}

/** What agents write, drawn: headings, lists, tables, code, links; anything else stays plain text. */
export function RichText({
  text,
  className = "",
  onOpenFile: propOpenFile,
}: {
  text: string;
  className?: string;
  onOpenFile?: (target: FileLinkTarget) => void;
}) {
  const ctxOpenFile = useFilePreview();
  const onOpenFile = propOpenFile ?? ctxOpenFile;
  return (
    <div className={`space-y-2.5 text-[15px] leading-[1.6] [overflow-wrap:anywhere] ${className}`}>
      {blocksOf(text).map((block, i) => {
        if (block.type === "code")
          return (
            <pre key={i} className="overflow-x-auto rounded-xl bg-fill px-4 py-3 text-[13px] leading-relaxed">
              {block.text}
            </pre>
          );
        if (block.type === "heading")
          return (
            <h4 key={i} className="pt-2 text-[17px] font-semibold tracking-tight first:pt-0">
              {inline(block.text, onOpenFile)}
            </h4>
          );
        if (block.type === "list")
          return (
            <ul key={i} className="space-y-1.5">
              {block.items.map((item, j) => (
                <li key={j} className="flex gap-2.5" style={{ paddingLeft: item.depth * 20 }}>
                  <span className="min-w-3 shrink-0 text-dim tabular-nums">{item.mark}</span>
                  <span className="min-w-0 whitespace-pre-wrap">{inline(item.text, onOpenFile)}</span>
                </li>
              ))}
            </ul>
          );
        if (block.type === "table") {
          const [head, ...rows] = block.rows;
          return (
            <div key={i} className="overflow-x-auto">
              <table className="w-full min-w-md border-collapse text-[14px]">
                <thead>
                  <tr>
                    {head!.map((c, j) => (
                      <th key={j} className="border-b border-line py-2 pr-4 text-left font-medium text-dim">
                        {inline(c, onOpenFile)}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r, j) => (
                    <tr key={j}>
                      {head!.map((_, k) => (
                        <td key={k} className="border-b border-line py-2 pr-4 align-top">
                          {inline(r[k] ?? "", onOpenFile)}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          );
        }
        return (
          <p key={i} className="whitespace-pre-wrap">
            {inline(block.text, onOpenFile)}
          </p>
        );
      })}
    </div>
  );
}
