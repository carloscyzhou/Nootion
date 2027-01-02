import type { OutlineCommand } from "./outline";

export type VisualBlockKind =
  | "preamble"
  | "title"
  | "author"
  | "abstract"
  | "heading"
  | "math"
  | "list"
  | "paragraph"
  | "raw";

interface VisualBlockBase {
  id: string;
  kind: VisualBlockKind;
  start: number;
  end: number;
  startLine: number;
  endLine: number;
  raw: string;
}

export interface PreambleBlock extends VisualBlockBase {
  kind: "preamble";
}

export interface TitleBlock extends VisualBlockBase {
  kind: "title";
  prefix: string;
  body: string;
  suffix: string;
}

export interface AuthorBlock extends VisualBlockBase {
  kind: "author";
  prefix: string;
  body: string;
  suffix: string;
}

export interface AbstractBlock extends VisualBlockBase {
  kind: "abstract";
  prefix: string;
  body: string;
  suffix: string;
}

export interface HeadingBlock extends VisualBlockBase {
  kind: "heading";
  command: OutlineCommand;
  level: number;
  prefix: string;
  body: string;
  suffix: string;
}

export interface MathBlock extends VisualBlockBase {
  kind: "math";
  prefix: string;
  body: string;
  suffix: string;
}

export interface ListItemSlice {
  prefix: string;
  body: string;
  suffix: string;
}

export interface ListBlock extends VisualBlockBase {
  kind: "list";
  ordered: boolean;
  prefix: string;
  items: ListItemSlice[];
  suffix: string;
}

export interface ParagraphBlock extends VisualBlockBase {
  kind: "paragraph";
  leadingWs: string;
  body: string;
  trailingWs: string;
}

export interface RawBlock extends VisualBlockBase {
  kind: "raw";
}

export type VisualBlock =
  | PreambleBlock
  | TitleBlock
  | AuthorBlock
  | AbstractBlock
  | HeadingBlock
  | MathBlock
  | ListBlock
  | ParagraphBlock
  | RawBlock;

export type InlineToken =
  | { kind: "text"; value: string }
  | { kind: "bold"; children: InlineToken[] }
  | { kind: "italic"; children: InlineToken[] }
  | { kind: "code"; value: string }
  | { kind: "underline"; children: InlineToken[] }
  | { kind: "math"; value: string }
  | { kind: "cite"; value: string }
  | { kind: "ref"; value: string };

const HEADING_LEVEL: Record<OutlineCommand, number> = {
  part: 0,
  chapter: 1,
  section: 2,
  subsection: 3,
  subsubsection: 4,
  paragraph: 5,
};

const MATH_ENVS = new Set(["equation", "equation*", "align", "align*", "gather", "gather*", "multline", "multline*", "displaymath"]);

/** Read balanced `{...}` or `[...]` starting at `idx`. */
function findBalanced(source: string, idx: number, open: string, close: string): number {
  if (source[idx] !== open) return -1;
  let depth = 0;
  for (let i = idx; i < source.length; i++) {
    const ch = source[i];
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === open) depth++;
    else if (ch === close) {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

/** Precompute line start offsets for fast 1-based line lookup. */
function buildLineStarts(source: string): number[] {
  const starts = [0];
  for (let i = 0; i < source.length; i++) {
    if (source[i] === "\n") starts.push(i + 1);
  }
  return starts;
}

function lineAtOffset(lineStarts: number[], offset: number): number {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid]! <= offset) lo = mid + 1;
    else hi = mid - 1;
  }
  return Math.max(1, hi + 1);
}

/** Advance past trailing horizontal spaces and at most one newline (or blank lines). */
function consumeTrailingNewlines(source: string, pos: number): number {
  let i = pos;
  while (i < source.length && (source[i] === " " || source[i] === "\t")) i++;
  if (source[i] === "\r") i++;
  if (source[i] === "\n") i++;
  return i;
}

/** Check if a line starts a standalone raw LaTeX command or comment (not prose). */
function isRawCommandLine(trimmed: string): boolean {
  if (!trimmed) return false;
  if (trimmed.startsWith("%")) return true;
  // Inline formatting commands at the start of a paragraph should stay prose!
  if (/^\\(?:textbf|textit|emph|texttt|underline|textrm|textsf|textsc|cite[pt]?|ref|eqref|footnote|url|href)\b/.test(trimmed)) {
    return false;
  }
  return /^\\[a-zA-Z@]+/.test(trimmed);
}

function parseListItems(inner: string): ListItemSlice[] {
  const items: ListItemSlice[] = [];
  const itemRe = /\\item(?:\s*\[[^\]]*\])?\s*/g;
  const matches: { index: number; len: number }[] = [];
  let m: RegExpExecArray | null;
  while ((m = itemRe.exec(inner)) !== null) {
    matches.push({ index: m.index, len: m[0].length });
  }
  if (!matches.length) return [];
  for (let i = 0; i < matches.length; i++) {
    const cur = matches[i]!;
    const nextStart = i + 1 < matches.length ? matches[i + 1]!.index : inner.length;
    const prefix = inner.slice(i === 0 ? 0 : cur.index, cur.index + cur.len);
    const chunk = inner.slice(cur.index + cur.len, nextStart);
    const trailingMatch = chunk.match(/(\s*)$/);
    const suffix = trailingMatch ? trailingMatch[1]! : "";
    const body = chunk.slice(0, chunk.length - suffix.length);
    items.push({ prefix, body, suffix });
  }
  return items;
}

/**
 * Lossless parser: splits a `.tex` document into ordered `VisualBlock`s such that
 * `blocks.map(b => b.raw).join("") === source` is ALWAYS true.
 */
export function parseLatexVisualBlocks(source: string): VisualBlock[] {
  if (!source) return [];
  const lineStarts = buildLineStarts(source);
  const blocks: VisualBlock[] = [];
  let idx = 0;

  const pushBlock = <T extends Omit<VisualBlock, "id" | "startLine" | "endLine" | "raw">>(
    spec: T,
  ) => {
    const start = spec.start;
    const end = spec.end;
    if (end <= start) return;
    const raw = source.slice(start, end);
    const startLine = lineAtOffset(lineStarts, start);
    const endLine = lineAtOffset(lineStarts, Math.max(start, end - 1));
    blocks.push({
      ...spec,
      id: `${spec.kind}-${start}-${end}`,
      startLine,
      endLine,
      raw,
    } as VisualBlock);
  };

  // Detect preamble up to `\begin{document}` (if present), while extracting `\title{...}` and `\author{...}` as editable blocks.
  const beginDocMatch = /^[^%\n]*\\begin\{document\}/m.exec(source);
  const preambleEnd = beginDocMatch
    ? consumeTrailingNewlines(source, beginDocMatch.index + beginDocMatch[0].length)
    : 0;

  if (preambleEnd > 0) {
    let pPos = 0;
    const titleAuthorRe = /^([ \t]*)\\(title|author)(?:\s*\[[^\]]*\])?\s*\{/gm;
    titleAuthorRe.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = titleAuthorRe.exec(source)) !== null) {
      if (m.index >= preambleEnd) break;
      const openBrace = m.index + m[0].length - 1;
      const closeAfter = findBalanced(source, openBrace, "{", "}");
      if (closeAfter < 0 || closeAfter > preambleEnd) continue;
      const blockEnd = consumeTrailingNewlines(source, closeAfter);
      if (m.index > pPos) {
        pushBlock({ kind: "preamble", start: pPos, end: m.index });
      }
      const kind = m[2] as "title" | "author";
      pushBlock({
        kind,
        start: m.index,
        end: blockEnd,
        prefix: source.slice(m.index, openBrace + 1),
        body: source.slice(openBrace + 1, closeAfter - 1),
        suffix: source.slice(closeAfter - 1, blockEnd),
      });
      pPos = blockEnd;
      titleAuthorRe.lastIndex = pPos;
    }
    if (pPos < preambleEnd) {
      pushBlock({ kind: "preamble", start: pPos, end: preambleEnd });
    }
    idx = preambleEnd;
  }

  // Parse body blocks from `idx` to `source.length`.
  const pushRawOrMerge = (start: number, end: number) => {
    if (end <= start) return;
    const prev = blocks[blocks.length - 1];
    if (prev && prev.kind === "raw" && prev.end === start) {
      prev.end = end;
      prev.raw = source.slice(prev.start, end);
      prev.endLine = lineAtOffset(lineStarts, Math.max(prev.start, end - 1));
      prev.id = `raw-${prev.start}-${end}`;
      return;
    }
    pushBlock({ kind: "raw", start, end });
  };

  while (idx < source.length) {
    // 1. Blank lines -> attach to previous block or start raw whitespace if at beginning
    const wsMatch = source.slice(idx).match(/^[ \t]*(?:\r?\n[ \t]*)+/);
    if (wsMatch && wsMatch[0].length > 0 && wsMatch[0].includes("\n") && source.slice(idx, idx + wsMatch[0].length).trim() === "") {
      const nextIdx = idx + wsMatch[0].length;
      const prev = blocks[blocks.length - 1];
      if (prev && prev.kind === "raw") {
        pushRawOrMerge(idx, nextIdx);
      } else {
        pushBlock({ kind: "raw", start: idx, end: nextIdx });
      }
      idx = nextIdx;
      continue;
    }

    const rest = source.slice(idx);

    // 2. Title or Author inside body
    const titleAuthor = rest.match(/^([ \t]*)\\(title|author)(?:\s*\[[^\]]*\])?\s*\{/);
    if (titleAuthor) {
      const openBrace = idx + titleAuthor[0].length - 1;
      const closeAfter = findBalanced(source, openBrace, "{", "}");
      if (closeAfter > 0) {
        const end = consumeTrailingNewlines(source, closeAfter);
        pushBlock({
          kind: titleAuthor[2] as "title" | "author",
          start: idx,
          end,
          prefix: source.slice(idx, openBrace + 1),
          body: source.slice(openBrace + 1, closeAfter - 1),
          suffix: source.slice(closeAfter - 1, end),
        });
        idx = end;
        continue;
      }
    }

    // 3. Section headings
    const heading = rest.match(/^([ \t]*)\\(part|chapter|section|subsection|subsubsection|paragraph)\s*(\*)?\s*(?:\[[^\]]*\]\s*)?\{/);
    if (heading) {
      const openBrace = idx + heading[0].length - 1;
      const closeAfter = findBalanced(source, openBrace, "{", "}");
      if (closeAfter > 0) {
        const end = consumeTrailingNewlines(source, closeAfter);
        const cmd = heading[2] as OutlineCommand;
        pushBlock({
          kind: "heading",
          command: cmd,
          level: HEADING_LEVEL[cmd],
          start: idx,
          end,
          prefix: source.slice(idx, openBrace + 1),
          body: source.slice(openBrace + 1, closeAfter - 1),
          suffix: source.slice(closeAfter - 1, end),
        });
        idx = end;
        continue;
      }
    }

    // 4. Display math: $$...$$ or \[...\]
    const ddMath = rest.match(/^([ \t]*)\$\$/);
    if (ddMath) {
      const bodyStart = idx + ddMath[0].length;
      const closeIdx = source.indexOf("$$", bodyStart);
      if (closeIdx > bodyStart) {
        const end = consumeTrailingNewlines(source, closeIdx + 2);
        pushBlock({
          kind: "math",
          start: idx,
          end,
          prefix: source.slice(idx, bodyStart),
          body: source.slice(bodyStart, closeIdx),
          suffix: source.slice(closeIdx, end),
        });
        idx = end;
        continue;
      }
    }
    const bracketMath = rest.match(/^([ \t]*)\\\[/);
    if (bracketMath) {
      const bodyStart = idx + bracketMath[0].length;
      const closeIdx = source.indexOf("\\]", bodyStart);
      if (closeIdx > bodyStart) {
        const end = consumeTrailingNewlines(source, closeIdx + 2);
        pushBlock({
          kind: "math",
          start: idx,
          end,
          prefix: source.slice(idx, bodyStart),
          body: source.slice(bodyStart, closeIdx),
          suffix: source.slice(closeIdx, end),
        });
        idx = end;
        continue;
      }
    }

    // 5. Environments: abstract, math envs, itemize, enumerate, or other raw environments
    const envMatch = rest.match(/^([ \t]*)\\begin\{([a-zA-Z*]+)\}/);
    if (envMatch) {
      const envName = envMatch[2]!;
      const openEnd = idx + envMatch[0].length;
      const endTag = `\\end{${envName}}`;
      const closeIdx = source.indexOf(endTag, openEnd);
      if (closeIdx >= openEnd) {
        const end = consumeTrailingNewlines(source, closeIdx + endTag.length);
        if (envName === "abstract") {
          pushBlock({
            kind: "abstract",
            start: idx,
            end,
            prefix: source.slice(idx, openEnd),
            body: source.slice(openEnd, closeIdx),
            suffix: source.slice(closeIdx, end),
          });
          idx = end;
          continue;
        }
        if (MATH_ENVS.has(envName)) {
          pushBlock({
            kind: "math",
            start: idx,
            end,
            prefix: source.slice(idx, openEnd),
            body: source.slice(openEnd, closeIdx),
            suffix: source.slice(closeIdx, end),
          });
          idx = end;
          continue;
        }
        if (envName === "itemize" || envName === "enumerate") {
          const inner = source.slice(openEnd, closeIdx);
          const items = parseListItems(inner);
          if (items.length > 0) {
            pushBlock({
              kind: "list",
              ordered: envName === "enumerate",
              start: idx,
              end,
              prefix: source.slice(idx, openEnd),
              items,
              suffix: source.slice(closeIdx, end),
            });
            idx = end;
            continue;
          }
        }
        // Unrecognized environment (figure, table, tikzpicture, etc.) -> raw code block
        pushRawOrMerge(idx, end);
        idx = end;
        continue;
      }
    }

    // 6. Single raw command / comment line
    const lineEndIdx = source.indexOf("\n", idx);
    const nextLineStart = lineEndIdx < 0 ? source.length : lineEndIdx + 1;
    const currentLine = source.slice(idx, nextLineStart);
    const trimmed = currentLine.trim();

    if (isRawCommandLine(trimmed)) {
      pushRawOrMerge(idx, nextLineStart);
      idx = nextLineStart;
      continue;
    }

    // 7. Prose paragraph: collect consecutive non-blank, non-command lines
    let pEnd = nextLineStart;
    while (pEnd < source.length) {
      const nl = source.indexOf("\n", pEnd);
      const lineStop = nl < 0 ? source.length : nl + 1;
      const line = source.slice(pEnd, lineStop);
      const tLine = line.trim();
      if (!tLine) break;
      if (isRawCommandLine(tLine)) break;
      if (/^(?:\$\$|\\\[|\\begin\{)/.test(tLine)) break;
      pEnd = lineStop;
    }
    const rawSlice = source.slice(idx, pEnd);
    const leadMatch = rawSlice.match(/^([ \t]*)/);
    const trailMatch = rawSlice.match(/(\s*)$/);
    const leadingWs = leadMatch ? leadMatch[1]! : "";
    const trailingWs = trailMatch ? trailMatch[1]! : "";
    const bodyEnd = Math.max(leadingWs.length, rawSlice.length - trailingWs.length);
    const body = rawSlice.slice(leadingWs.length, bodyEnd);
    pushBlock({
      kind: "paragraph",
      start: idx,
      end: pEnd,
      leadingWs,
      body,
      trailingWs,
    });
    idx = pEnd;
  }

  return blocks;
}

/** Reconstruct a block's raw LaTeX after editing its body text. */
export function serializeBlockEdit(block: VisualBlock, nextBody: string): string {
  switch (block.kind) {
    case "title":
    case "author":
    case "heading":
    case "abstract":
    case "math":
      return `${block.prefix}${nextBody}${block.suffix}`;
    case "paragraph":
      return `${block.leadingWs}${nextBody}${block.trailingWs}`;
    case "preamble":
    case "raw":
      return nextBody;
    case "list":
      return `${block.prefix}${nextBody}${block.suffix}`;
  }
}

/** Reconstruct a list block after updating one item's body text. */
export function serializeListItemEdit(block: ListBlock, itemIndex: number, nextBody: string): string {
  const rebuilt = block.items
    .map((it, i) => `${it.prefix}${i === itemIndex ? nextBody : it.body}${it.suffix}`)
    .join("");
  return `${block.prefix}${rebuilt}${block.suffix}`;
}

/** Parse inline LaTeX prose into renderable tokens (bold, italic, code, math, cite, ref). */
export function parseInlineLatex(text: string): InlineToken[] {
  const tokens: InlineToken[] = [];
  let i = 0;
  let buf = "";

  const flushText = () => {
    if (!buf) return;
    const cleaned = buf
      .replace(/\\([%&_$#{}])/g, "$1")
      .replace(/~/g, "\u00A0");
    tokens.push({ kind: "text", value: cleaned });
    buf = "";
  };

  while (i < text.length) {
    // Inline math $...$
    if (text[i] === "$" && text[i + 1] !== "$") {
      let close = i + 1;
      while (close < text.length) {
        if (text[close] === "\\") {
          close += 2;
          continue;
        }
        if (text[close] === "$") break;
        close++;
      }
      if (close < text.length && text[close] === "$") {
        flushText();
        tokens.push({ kind: "math", value: text.slice(i + 1, close) });
        i = close + 1;
        continue;
      }
    }

    // Inline math \(...\)
    if (text[i] === "\\" && text[i + 1] === "(") {
      const close = text.indexOf("\\)", i + 2);
      if (close > i + 2) {
        flushText();
        tokens.push({ kind: "math", value: text.slice(i + 2, close) });
        i = close + 2;
        continue;
      }
    }

    // Formatting commands \cmd{...}
    if (text[i] === "\\") {
      const rest = text.slice(i);
      const cmdMatch = rest.match(/^\\(textbf|textit|emph|texttt|underline|cite[pt]?|ref|eqref)\s*(?:\[[^\]]*\]\s*)?\{/);
      if (cmdMatch) {
        const openBrace = i + cmdMatch[0].length - 1;
        const closeAfter = findBalanced(text, openBrace, "{", "}");
        if (closeAfter > openBrace) {
          flushText();
          const inner = text.slice(openBrace + 1, closeAfter - 1);
          const cmd = cmdMatch[1]!;
          if (cmd === "textbf") tokens.push({ kind: "bold", children: parseInlineLatex(inner) });
          else if (cmd === "textit" || cmd === "emph") tokens.push({ kind: "italic", children: parseInlineLatex(inner) });
          else if (cmd === "underline") tokens.push({ kind: "underline", children: parseInlineLatex(inner) });
          else if (cmd === "texttt") tokens.push({ kind: "code", value: inner });
          else if (cmd.startsWith("cite")) tokens.push({ kind: "cite", value: inner });
          else tokens.push({ kind: "ref", value: inner });
          i = closeAfter;
          continue;
        }
      }
    }

    buf += text[i];
    i++;
  }
  flushText();
  return tokens;
}

/** Strips non-rendering LaTeX tags (\label, \nonumber, \notag) so KaTeX can render equation blocks cleanly. */
export function sanitizeMathForKatex(latex: string): string {
  return latex
    .replace(/\\label\{[^{}]*\}/g, "")
    .replace(/\\(?:nonumber|notag)\b/g, "")
    .trim();
}

/** Extracts \newcommand / \renewcommand / \providecommand / \DeclareMathOperator from the preamble for KaTeX. */
export function extractLatexMacros(source: string): Record<string, string> {
  const macros: Record<string, string> = {};
  const docIdx = source.indexOf("\\begin{document}");
  const preamble = docIdx >= 0 ? source.slice(0, docIdx) : source;
  const cleaned = preamble.replace(/(^|[^\\])%[^\n]*/g, "$1");

  const readBraced = (text: string, start: number): { value: string; end: number } | null => {
    let i = start;
    while (i < text.length && /\s/.test(text[i]!)) i++;
    if (text[i] !== "{") return null;
    let depth = 0;
    const bodyStart = i + 1;
    for (; i < text.length; i++) {
      if (text[i] === "\\" && i + 1 < text.length) {
        i++;
        continue;
      }
      if (text[i] === "{") depth++;
      else if (text[i] === "}") {
        depth--;
        if (depth === 0) return { value: text.slice(bodyStart, i), end: i + 1 };
      }
    }
    return null;
  };

  const cmdRe = /\\(?:re|provide)?newcommand\*?\s*\{?(\\[a-zA-Z]+)\}?\s*(?:\[\d+\])?\s*(?:\[[^\]]*\])?/g;
  let m: RegExpExecArray | null;
  while ((m = cmdRe.exec(cleaned)) !== null) {
    const name = m[1]!;
    const body = readBraced(cleaned, cmdRe.lastIndex);
    if (body) {
      macros[name] = body.value;
      cmdRe.lastIndex = body.end;
    }
  }

  const opRe = /\\DeclareMathOperator(\*?)\s*\{?(\\[a-zA-Z]+)\}?\s*/g;
  while ((m = opRe.exec(cleaned)) !== null) {
    const star = m[1] === "*";
    const name = m[2]!;
    const body = readBraced(cleaned, opRe.lastIndex);
    if (body) {
      macros[name] = star ? `\\operatorname*{${body.value}}` : `\\operatorname{${body.value}}`;
      opRe.lastIndex = body.end;
    }
  }

  return macros;
}
