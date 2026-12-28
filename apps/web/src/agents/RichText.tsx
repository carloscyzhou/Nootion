import { Fragment, type ReactNode } from "react";

const INLINE = /(`[^`\n]+`|\*\*[^*\n]+\*\*|\[[^\]\n]+\]\(https?:\/\/[^\s)]+\)|https?:\/\/[^\s<>()"'`，。；）]+)/g;

const A = ({ href, children }: { href: string; children: string }) => (
  <a href={href} target="_blank" rel="noopener noreferrer" className="text-link underline-offset-2 hover:underline">
    {children}
  </a>
);

function inline(text: string): ReactNode {
  return text.split(INLINE).map((part, i) => {
    if (!(i % 2)) return <Fragment key={i}>{part}</Fragment>;
    if (part.startsWith("`"))
      return (
        <code key={i} className="rounded-md bg-fill px-1.5 py-0.5 text-[0.87em]">
          {part.slice(1, -1)}
        </code>
      );
    if (part.startsWith("**")) return <strong key={i}>{inline(part.slice(2, -2))}</strong>;
    const link = /^\[([^\]]+)\]\((.+)\)$/.exec(part);
    return (
      <A key={i} href={link ? link[2]! : part}>
        {link ? link[1]! : part}
      </A>
    );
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
export function RichText({ text, className = "" }: { text: string; className?: string }) {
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
              {inline(block.text)}
            </h4>
          );
        if (block.type === "list")
          return (
            <ul key={i} className="space-y-1.5">
              {block.items.map((item, j) => (
                <li key={j} className="flex gap-2.5" style={{ paddingLeft: item.depth * 20 }}>
                  <span className="min-w-3 shrink-0 text-dim tabular-nums">{item.mark}</span>
                  <span className="min-w-0 whitespace-pre-wrap">{inline(item.text)}</span>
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
                        {inline(c)}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r, j) => (
                    <tr key={j}>
                      {head!.map((_, k) => (
                        <td key={k} className="border-b border-line py-2 pr-4 align-top">
                          {inline(r[k] ?? "")}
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
            {inline(block.text)}
          </p>
        );
      })}
    </div>
  );
}
