import { Fragment, memo, useEffect, useMemo, useState, type ReactNode } from "react";
import { Link, useInRouterContext } from "react-router-dom";
import { Braces, Check, ChevronDown, Copy, Database, FileCode2, FileImage, FileText, Hash, ListTodo, Lock, MessageSquareText, Settings2, Sparkles, SquareTerminal, Table2, type LucideIcon } from "lucide-react";
import { parseChatMentionRef, parseSkillMentionHref, parseTaskMentionHref, t, type ChatMentionRef } from "@nootion/shared";
import { highlightLines, isLoaded, loadLanguage, MERMAID, PLAIN_TEXT, resolveLanguage } from "../editor/codeLanguages";
import { renderedNow, renderMath, type Rendered } from "../editor/math";
import { open, updateTabs } from "../lib/tabs";
import { api } from "../lib/api";
import { copyText } from "../lib/browser";
import { openImageViewer } from "../lib/imageViewer";
import { parseFileLink, type FileLinkTarget } from "./fileLinks";
import { attachmentThumbnailUrl, LazyThumb } from "./Files";
import { useFilePreview } from "./FileViewer";

const LETTERS: Record<string, string> = {
  ...{
    ts: "TS",
    mts: "TS",
    cts: "TS",
    tsx: "TSX",
    js: "JS",
    mjs: "JS",
    cjs: "JS",
    jsx: "JSX",
    py: "PY",
    go: "GO",
    rs: "RS",
    rb: "RB",
    java: "JV",
    kt: "KT",
    swift: "SW",
  },
  ...{ c: "C", h: "H", cc: "C+", cpp: "C+", hpp: "H+", cs: "C#", php: "PHP", vue: "VUE", md: "MD", mdx: "MD", html: "<>", xml: "<>", tex: "TEX" },
};
const ICONS: Record<string, LucideIcon> = {
  ...{ json: Braces, jsonc: Braces, css: Hash, scss: Hash, less: Hash, sql: Database, prisma: Database, csv: Table2, xlsx: Table2 },
  ...{
    sh: SquareTerminal,
    bash: SquareTerminal,
    zsh: SquareTerminal,
    ps1: SquareTerminal,
    yml: Settings2,
    yaml: Settings2,
    toml: Settings2,
    ini: Settings2,
    env: Settings2,
    lock: Lock,
  },
  ...{
    png: FileImage,
    jpg: FileImage,
    jpeg: FileImage,
    gif: FileImage,
    webp: FileImage,
    avif: FileImage,
    svg: FileImage,
    ico: FileImage,
    txt: FileText,
    log: FileText,
    pdf: FileText,
  },
};

/** What a file is, by its name: the letters of its language, or a picture. */
export function FileTypeIcon({ path, className = "" }: { path: string; className?: string }) {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  const Icon = ICONS[ext] ?? FileCode2;
  return (
    <span className={`inline-flex shrink-0 items-center justify-center font-mono text-xs leading-none font-semibold text-dim ${className}`} aria-hidden>
      {LETTERS[ext] ?? <Icon size={14} />}
    </span>
  );
}

const INLINE =
  /(`[^`\n]+`|\$\$[^$\n]+\$\$|\$(?!\s)(?:\\.|[^$\\\n])+(?<!\s)\$|\*\*[^*\n]+\*\*|~~[^~\n]+~~|!?\[(?:[^[\]\n]|\[[^[\]\n]*\])*\]\((?:<[^>\n]+>|(?:[^()\n]|\([^()\n]*\))+)\)|(?:https?|file):\/\/[^\s<>()"'`，。；）]+|(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]+\.[A-Za-z0-9]+(?::\d+(?:-\d+)?|#L\d+(?:-L?\d+)?)?)/g;

const A = ({ href, children }: { href: string; children: string }) => (
  <a href={href} target="_blank" rel="noopener noreferrer" className="text-link underline-offset-2 hover:underline">
    {children}
  </a>
);

/** A picture or file sent to Nootion. */
const UPLOADED = /^\/api\/attachments\/[\w-]+$/;
/** An internal Nootion page link inserted via `@` mention. */
const NOOTION_PAGE = /^\/page\/([\w-]+)\/?(?:[?#].*)?$/;

export function PageLinkChip({ href, pageId, label, rowClass }: { href: string; pageId: string; label: string; rowClass?: string }) {
  const inRouter = useInRouterContext();
  const cls = rowClass ??
    "inline-flex items-baseline gap-1 rounded-md bg-fill px-1.5 py-0.5 text-xs font-medium text-link underline-offset-2 hover:underline focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none";
  const content = (
    <>
      <FileText size={rowClass ? 16 : 12} className="shrink-0 self-center text-dim" aria-hidden />
      <span className={rowClass ? "min-w-0 truncate" : undefined} title={label}>{label}</span>
    </>
  );
  return inRouter ? (
    <Link
      to={href}
      className={cls}
      data-page-link={pageId}
      onClick={(event) => {
        if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        updateTabs((state) => state.enabled ? open(state, href, { current: location.pathname + location.search }) : state);
      }}
    >
      {content}
    </Link>
  ) : (
    <a href={href} className={cls} data-page-link={pageId}>
      {content}
    </a>
  );
}

function ChatLinkChip({ href, chatRef, label }: { href: string; chatRef: ChatMentionRef; label: string }) {
  const inRouter = useInRouterContext();
  const cls =
    "inline-flex items-baseline gap-1 rounded-md bg-fill px-1.5 py-0.5 text-xs font-medium text-link underline-offset-2 hover:underline focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none";
  const content = (
    <>
      <MessageSquareText size={12} className="shrink-0 self-center text-dim" aria-hidden />
      <span>{label}</span>
    </>
  );
  return inRouter ? (
    <Link
      to={href}
      className={cls}
      data-chat-link={chatRef.chatId}
      data-chat-ref-mode={chatRef.mode}
      onClick={(event) => {
        if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        updateTabs((state) => (state.enabled ? open(state, href, { current: location.pathname + location.search }) : state));
      }}
    >
      {content}
    </Link>
  ) : (
    <a href={href} className={cls} data-chat-link={chatRef.chatId} data-chat-ref-mode={chatRef.mode}>
      {content}
    </a>
  );
}

/** Chip for a skill named with `@`, kept as `[name](/skills/id)` in the stored message. */
function SkillLinkChip({ skillId, label }: { skillId: string; label: string }) {
  return (
    <span
      className="inline-flex items-baseline gap-1 rounded-md bg-fill px-1.5 py-0.5 text-xs font-medium text-ink"
      data-skill-link={skillId}
      title={label}
    >
      <Sparkles size={12} className="shrink-0 self-center text-dim" aria-hidden />
      <span>{label}</span>
    </span>
  );
}

function TaskLinkChip({ href, taskId, label }: { href: string; taskId: string; label: string }) {
  const inRouter = useInRouterContext();
  const cls =
    "inline-flex items-baseline gap-1 rounded-md bg-fill px-1.5 py-0.5 text-xs font-medium text-link underline-offset-2 hover:underline focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none";
  const content = (
    <>
      <ListTodo size={12} className="shrink-0 self-center text-dim" aria-hidden />
      <span>{label}</span>
    </>
  );
  return inRouter ? (
    <Link
      to={href}
      className={cls}
      data-task-link={taskId}
      onClick={(event) => {
        if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        updateTabs((state) => (state.enabled ? open(state, href, { current: location.pathname + location.search }) : state));
      }}
    >
      {content}
    </Link>
  ) : (
    <a href={href} className={cls} data-task-link={taskId}>
      {content}
    </a>
  );
}

/** Keeps the picture's own ratio, within a fixed maximum, so nothing is letterboxed. */
const Picture = ({ src, alt }: { src: string; alt: string }) => {
  const thumb = attachmentThumbnailUrl(src);
  return (
    <button
      type="button"
      title={alt}
      aria-label={t("agents.files.open", { name: alt })}
      onClick={() => openImageViewer([{ src, alt }])}
      className="my-1 inline-flex max-h-72 max-w-full overflow-hidden rounded-xl border border-line bg-card outline-none hover:brightness-95 focus-visible:ring-2 focus-visible:ring-accent"
      data-inline-picture
    >
      {thumb ? (
        <LazyThumb thumbSrc={thumb} alt={alt} fit="natural" className="block max-h-72 max-w-full object-contain" />
      ) : (
        <img src={src} alt={alt} loading="lazy" className="block max-h-72 max-w-full object-contain" />
      )}
    </button>
  );
};

function FileLinkButton({ target, label, code, onOpen }: { target: FileLinkTarget; label: string; code?: boolean; onOpen: (target: FileLinkTarget) => void }) {
  const full = `${target.path}${target.line ? `:${target.line}${target.endLine && target.endLine > target.line ? `-${target.endLine}` : ""}` : ""}`;
  return (
    <button
      type="button"
      onClick={() => onOpen(target)}
      title={t("agents.files.openFile", { path: full })}
      data-file-link={full}
      className={
        code
          ? "inline-flex items-baseline gap-1 rounded-md bg-fill px-1.5 py-0.5 font-mono text-xs text-link underline-offset-2 hover:underline focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
          : "inline-flex items-baseline gap-1 text-link underline-offset-2 hover:underline focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
      }
    >
      <FileTypeIcon path={target.path} />
      <span>{label}</span>
    </button>
  );
}

export const inlineImage = (mime: string) => /^image\/(png|jpeg|gif|webp|avif)$/.test(mime);

// Older replies may link an existing upload without attaching it to the message.
function AttachmentLink({ src, label }: { src: string; label: string }) {
  const [picture, setPicture] = useState(false);
  useEffect(() => {
    let active = true;
    void api<{ attachment: { mimeType: string } }>(src.slice(4) + "/info")
      .then(({ attachment }) => {
        if (active) setPicture(inlineImage(attachment.mimeType));
      })
      .catch(() => {}); // Keep the original link if metadata is unavailable.
    return () => { active = false; };
  }, [src]);
  return picture ? <Picture src={src} alt={label} /> : <A href={src}>{label}</A>;
}

const MathView = memo(function MathView({ latex, display }: { latex: string; display: boolean }) {
  const [rendered, setRendered] = useState<Rendered | null>(() => renderedNow(latex, display));
  useEffect(() => {
    const cached = renderedNow(latex, display);
    if (cached) {
      setRendered(cached);
      return;
    }
    let active = true;
    void renderMath(latex, display).then((res) => {
      if (active) setRendered(res);
    });
    return () => {
      active = false;
    };
  }, [latex, display]);

  if (rendered && "html" in rendered) {
    if (display) {
      return (
        <div
          className="math-block overflow-x-auto py-1"
          data-math-block=""
          dangerouslySetInnerHTML={{ __html: rendered.html }}
        />
      );
    }
    return <span className="math-inline" data-math-inline="" dangerouslySetInnerHTML={{ __html: rendered.html }} />;
  }
  return display ? (
    <pre className="overflow-x-auto rounded-xl bg-fill px-4 py-3 font-mono text-xs text-dim">{`$$\n${latex}\n$$`}</pre>
  ) : (
    <span className="font-mono text-xs text-dim">{`$${latex}$`}</span>
  );
});

type LinkedFiles = readonly { url: string; mimeType: string }[];
const NO_LINKED_FILES: LinkedFiles = [];

function inline(text: string, onOpenFile: ((target: FileLinkTarget) => void) | null, files: LinkedFiles): ReactNode {
  return text.split(INLINE).map((part, i) => {
    if (!(i % 2)) return <Fragment key={i}>{part}</Fragment>;
    if (part.startsWith("`")) {
      const inner = part.slice(1, -1);
      const fileTarget = onOpenFile ? parseFileLink(inner) : null;
      if (fileTarget && onOpenFile) {
        return <FileLinkButton key={i} target={fileTarget} label={inner} code onOpen={onOpenFile} />;
      }
      return (
        <code key={i} className="rounded-md bg-fill px-1.5 py-0.5 text-xs">
          {inner}
        </code>
      );
    }
    if (part.startsWith("$$") && part.endsWith("$$") && part.length > 4) {
      return <MathView key={i} latex={part.slice(2, -2).trim()} display={false} />;
    }
    if (part.startsWith("$") && part.endsWith("$") && part.length > 2) {
      return <MathView key={i} latex={part.slice(1, -1)} display={false} />;
    }
    if (part.startsWith("**")) return <strong key={i}>{inline(part.slice(2, -2), onOpenFile, files)}</strong>;
    if (part.startsWith("~~")) return <del key={i} className="text-dim">{inline(part.slice(2, -2), onOpenFile, files)}</del>;
    const link = /^(!?)\[((?:[^[\]]|\[[^[\]]*\])*)\]\((.+)\)$/.exec(part);
    if (link) {
      const href = link[3]!
        .trim()
        .replace(/^<(.*)>$/, "$1")
        .replace(/\s+"[^"]*"$/, "");
      const label = link[2] || href.split("/").pop() || href;
      // Only what Nootion holds itself is loaded: a picture elsewhere would tell its server who reads this.
      const src = typeof window !== "undefined" && href.startsWith(window.location.origin + "/")
        ? href.slice(window.location.origin.length)
        : href;
      if (UPLOADED.test(src)) {
        const attachment = files.find((file) => file.url === src);
        if (!attachment && !link[1]) return <AttachmentLink key={i + src} src={src} label={label} />;
        const picture = !attachment || inlineImage(attachment.mimeType);
        return picture ? (
          <Picture key={i} src={src} alt={label} />
        ) : (
          <A key={i} href={href}>
            {label}
          </A>
        );
      }
      const pageMatch = !link[1] ? NOOTION_PAGE.exec(src) : null;
      if (pageMatch) {
        return <PageLinkChip key={i} href={src} pageId={pageMatch[1]!} label={label} />;
      }
      const chatRef = !link[1] ? parseChatMentionRef(src) : null;
      if (chatRef) {
        return <ChatLinkChip key={i} href={src} chatRef={chatRef} label={label} />;
      }
      const taskId = !link[1] ? parseTaskMentionHref(src) : null;
      if (taskId) {
        return <TaskLinkChip key={i} href={src} taskId={taskId} label={label} />;
      }
      const skillId = !link[1] ? parseSkillMentionHref(src) : null;
      if (skillId) {
        return <SkillLinkChip key={i} skillId={skillId} label={label} />;
      }
      if (/^https?:\/\//i.test(href)) {
        const own = typeof window !== "undefined" && (href === window.location.origin || href === `${window.location.origin}/`);
        if (own) return <Fragment key={i}>{label}</Fragment>;
        return (
          <A key={i} href={href}>
            {label}
          </A>
        );
      }
      const parsed = parseFileLink(href) ?? (/^(?:\/|[A-Za-z]:\\)/.test(href) && !/\s/.test(href) ? parseFileLink(`file://${href}`) : null);
      if (parsed && onOpenFile) return <FileLinkButton key={i} target={parsed} label={label} onOpen={onOpenFile} />;
      // Brackets that are no link of ours stay as written.
      return link[1] || parsed ? (
        <span key={i} title={href}>
          {label}
        </span>
      ) : (
        <Fragment key={i}>{part}</Fragment>
      );
    }
    if (/^https?:\/\//i.test(part)) {
      const src = typeof window !== "undefined" && part.startsWith(window.location.origin + "/") ? part.slice(window.location.origin.length) : part;
      const page = NOOTION_PAGE.exec(src);
      if (page) return <PageLinkChip key={i} href={src} pageId={page[1]!} label={part} />;
      const chatRef = parseChatMentionRef(src);
      if (chatRef) return <ChatLinkChip key={i} href={src} chatRef={chatRef} label={part} />;
      const taskId = parseTaskMentionHref(src);
      if (taskId) return <TaskLinkChip key={i} href={src} taskId={taskId} label={part} />;
      const skillId = parseSkillMentionHref(src);
      if (skillId) return <SkillLinkChip key={i} skillId={skillId} label={part} />;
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
  | { type: "code"; text: string; lang?: string }
  | { type: "math"; text: string }
  | { type: "text" | "quote"; text: string }
  | { type: "heading"; text: string; level?: number }
  | { type: "hr" }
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
    const fence = /^\s*```(\S*)/.exec(line);
    if (fence) {
      const from = ++i;
      while (i < lines.length && !/^\s*```/.test(lines[i]!)) i++;
      blocks.push({ type: "code", text: lines.slice(from, i).join("\n"), lang: fence[1] || undefined });
      continue;
    }
    const singleMath = /^\s*\$\$(.+?)\$\$\s*$/.exec(line);
    if (singleMath) {
      blocks.push({ type: "math", text: singleMath[1]!.trim() });
      continue;
    }
    if (/^\s*\$\$\s*$/.test(line)) {
      const from = ++i;
      while (i < lines.length && !/^\s*\$\$\s*$/.test(lines[i]!)) i++;
      blocks.push({ type: "math", text: lines.slice(from, i).join("\n").trim() });
      continue;
    }
    if (!line.trim()) {
      // Ends a paragraph; a list goes on after it.
      if (last?.type === "text") blocks.push({ type: "text", text: "" });
      continue;
    }
    if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      blocks.push({ type: "hr" });
      continue;
    }
    // A line that is all bold heads what follows, as agents write it.
    const atx = /^(#{1,6})\s+(.*)$/.exec(line);
    if (atx) {
      blocks.push({ type: "heading", text: atx[2]!, level: atx[1]!.length });
      continue;
    }
    const boldHeading = last?.type === "text" && last.text ? null : /^(\*\*[^*]+\*\*)\s*$/.exec(line);
    if (boldHeading) {
      blocks.push({ type: "heading", text: boldHeading[1]!.replace(/^\*\*(.*)\*\*$/, "$1"), level: 4 });
      continue;
    }
    if (line.includes("|") && /^[\s|:-]*-[\s|:-]*$/.test(lines[i + 1] ?? "") && lines[i + 1]!.includes("|")) {
      const rows = [cells(line)];
      for (i += 2; i < lines.length && lines[i]!.includes("|"); i++) rows.push(cells(lines[i]!));
      i--;
      blocks.push({ type: "table", rows });
      continue;
    }
    const quote = /^>\s?(.*)$/.exec(line);
    if (quote) {
      if (last?.type === "quote") last.text += `\n${quote[1]!}`;
      else blocks.push({ type: "quote", text: quote[1]! });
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

const HighlightedPre = memo(function HighlightedPre({ text, lang }: { text: string; lang?: string }) {
  const resolved = resolveLanguage(lang);
  const id = resolved && resolved !== PLAIN_TEXT && resolved !== MERMAID ? resolved : null;
  const [loaded, setLoaded] = useState<string | null>(() => (id && isLoaded(id) ? id : null));
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1500);
    return () => window.clearTimeout(timer);
  }, [copied]);

  useEffect(() => {
    if (!id) {
      setLoaded(null);
      return;
    }
    if (isLoaded(id)) {
      setLoaded(id);
      return;
    }
    let cancelled = false;
    void loadLanguage(id).then(() => {
      if (!cancelled && isLoaded(id)) setLoaded(id);
    });
    return () => {
      cancelled = true;
    };
  }, [id]);

  const lines = useMemo(() => (loaded === id ? highlightLines(text, id) : null), [text, id, loaded]);

  return (
    <div className="relative">
      <button
        type="button"
        onClick={() => void copyText(text).then(setCopied)}
        aria-label={copied ? t("common.copied") : t("common.copy")}
        title={copied ? t("common.copied") : t("common.copy")}
        data-code-copy=""
        className="absolute top-2 right-2 z-10 flex size-7 items-center justify-center rounded-lg border border-line bg-card text-dim transition-colors outline-none hover:bg-fill-hover hover:text-ink focus-visible:ring-2 focus-visible:ring-accent"
      >
        {copied ? <Check size={14} className="text-good" aria-hidden /> : <Copy size={14} aria-hidden />}
      </button>
      <pre className="ag-code overflow-x-auto rounded-xl bg-fill py-3 pr-12 pl-4 font-mono text-xs leading-relaxed">
        {lines
          ? lines.map((tokens, i) => (
              <Fragment key={i}>
                {i > 0 && "\n"}
                {tokens.map((tok, j) =>
                  tok.className ? (
                    <span key={j} className={tok.className}>
                      {tok.text}
                    </span>
                  ) : (
                    <Fragment key={j}>{tok.text}</Fragment>
                  ),
                )}
              </Fragment>
            ))
          : text}
      </pre>
    </div>
  );
});

/**
 * A quoted block stays one line until asked for: long quotes open on click instead of pushing the message down.
 * @param text Quote body, which may span several lines.
 * @param onOpenFile Opens a linked file when the expanded quote contains one.
 * @param files Files the quote may link to.
 */
function QuoteBlock({ text, onOpenFile, files }: { text: string; onOpenFile: ((target: FileLinkTarget) => void) | null; files: LinkedFiles }) {
  const long = text.includes("\n") || text.length > 100;
  const [open, setOpen] = useState(false);
  if (!long || open)
    return (
      <blockquote className="border-l-2 border-line pl-3 whitespace-pre-wrap text-dim">
        {inline(text, onOpenFile, files)}
      </blockquote>
    );
  const first = text.split("\n")[0] ?? "";
  return (
    <button
      type="button"
      onClick={() => setOpen(true)}
      aria-expanded={false}
      aria-label={t("toggle.expand")}
      title={t("toggle.expand")}
      data-quote-toggle=""
      className="flex h-6 w-full items-center gap-1.5 border-l-2 border-line pl-3 text-left text-dim outline-none focus-visible:ring-2 focus-visible:ring-accent"
    >
      <span className="min-w-0 flex-1 truncate">{first}</span>
      <ChevronDown size={16} className="shrink-0" aria-hidden />
    </button>
  );
}

/** What agents write, drawn: headings, lists, tables, code, links; anything else stays plain text. Not anew with each key typed below it. */
export const RichText = memo(function RichText({
  text,
  className = "",
  files = NO_LINKED_FILES,
  onOpenFile: propOpenFile,
}: {
  text: string;
  files?: LinkedFiles;
  className?: string;
  onOpenFile?: (target: FileLinkTarget) => void;
}) {
  const ctxOpenFile = useFilePreview();
  const onOpenFile = propOpenFile ?? ctxOpenFile;
  const blocks = useMemo(() => blocksOf(text), [text]);
  return (
    <div className={`space-y-3 text-sm leading-relaxed [overflow-wrap:anywhere] ${className}`}>
      {blocks.map((block, i) => {
        if (block.type === "code") return <HighlightedPre key={i} text={block.text} lang={block.lang} />;
        if (block.type === "math") return <MathView key={i} latex={block.text} display />;
        if (block.type === "hr") return <hr key={i} className="border-line" />;
        if (block.type === "heading") {
          if (block.level === 1)
            return (
              <h1 key={i} className="border-b border-line pb-2 pt-3 text-xl font-semibold tracking-tight text-ink first:pt-0">
                {inline(block.text, onOpenFile, files)}
              </h1>
            );
          if (block.level === 2)
            return (
              <h2 key={i} className="pt-3 text-base font-semibold tracking-tight text-ink first:pt-0">
                {inline(block.text, onOpenFile, files)}
              </h2>
            );
          if (block.level === 3)
            return (
              <h3 key={i} className="pt-2 text-sm font-semibold tracking-tight text-ink first:pt-0">
                {inline(block.text, onOpenFile, files)}
              </h3>
            );
          return (
            <h4 key={i} className="pt-2 text-base font-semibold tracking-tight first:pt-0">
              {inline(block.text, onOpenFile, files)}
            </h4>
          );
        }
        if (block.type === "quote")
          return <QuoteBlock key={i} text={block.text} onOpenFile={onOpenFile} files={files} />;
        if (block.type === "list")
          return (
            <ul key={i} className="space-y-1">
              {block.items.map((item, j) => (
                <li key={j} className="flex gap-1" style={{ paddingLeft: item.depth * 20 }}>
                  <span className="min-w-4 shrink-0 text-dim tabular-nums">{item.mark}</span>
                  <span className="min-w-0 flex-1 whitespace-pre-wrap">{inline(item.text, onOpenFile, files)}</span>
                </li>
              ))}
            </ul>
          );
        if (block.type === "table") {
          const [head, ...rows] = block.rows;
          return (
            <div key={i} className="overflow-x-auto">
              <table className="w-full min-w-md border-collapse text-sm">
                <thead>
                  <tr>
                    {head!.map((c, j) => (
                      <th key={j} className="border-b border-line py-2 pr-4 text-left font-medium text-dim">
                        {inline(c, onOpenFile, files)}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r, j) => (
                    <tr key={j}>
                      {head!.map((_, k) => (
                        <td key={k} className="border-b border-line py-2 pr-4 align-top">
                          {inline(r[k] ?? "", onOpenFile, files)}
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
            {inline(block.text, onOpenFile, files)}
          </p>
        );
      })}
    </div>
  );
});
