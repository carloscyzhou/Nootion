export type OutlineCommand = "part" | "chapter" | "section" | "subsection" | "subsubsection" | "paragraph";

export interface OutlineItem {
  id: string;
  command: OutlineCommand;
  level: number;
  title: string;
  line: number;
}

export interface OutlineNode extends OutlineItem {
  children: OutlineNode[];
}

const COMMAND_LEVEL: Record<OutlineCommand, number> = {
  part: 0,
  chapter: 1,
  section: 2,
  subsection: 3,
  subsubsection: 4,
  paragraph: 5,
};

const HEADING_RE = /\\(part|chapter|section|subsection|subsubsection|paragraph)\s*(\*)?\s*/g;

/** Strip unescaped `%` comments from a single line. */
function stripLineComment(line: string): string {
  for (let i = 0; i < line.length; i++) {
    if (line[i] === "%") {
      let backslashes = 0;
      for (let j = i - 1; j >= 0 && line[j] === "\\"; j--) backslashes++;
      if (backslashes % 2 === 0) return line.slice(0, i);
    }
  }
  return line;
}

/** Read a balanced bracketed group `[...]` or `{...}` starting at `startIdx`, returning content and end index. */
function readBalancedGroup(text: string, startIdx: number, open: string, close: string): { content: string; end: number } | null {
  if (text[startIdx] !== open) return null;
  let depth = 0;
  for (let i = startIdx; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === open) depth++;
    else if (ch === close) {
      depth--;
      if (depth === 0) {
        return { content: text.slice(startIdx + 1, i), end: i + 1 };
      }
    }
  }
  return null;
}

/** Clean simple inline LaTeX commands from a heading title for readable outline display. */
export function cleanOutlineTitle(raw: string): string {
  let text = raw.replace(/\s+/g, " ").trim();
  // Unwrap simple formatting commands iteratively (supports shallow nesting).
  const unwrapRe = /\\(?:textbf|textit|emph|texttt|textrm|textsf|textsc|underline|mbox|mathrm|mathbf|mathit|text)\s*\{([^{}]*)\}/g;
  for (let i = 0; i < 4; i++) {
    const next = text.replace(unwrapRe, "$1");
    if (next === text) break;
    text = next;
  }
  text = text
    .replace(/\\texorpdfstring\s*\{([^{}]*)\}\s*\{([^{}]*)\}/g, "$1")
    .replace(/\\label\s*\{[^{}]*\}/g, "")
    .replace(/\\~/g, " ")
    .replace(/~/g, " ")
    .replace(/\\([&%$#_{}])/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  return text || raw.trim();
}

/**
 * Parses a `.tex` document into a flat list of sectioning headings with 1-based line numbers.
 */
export function parseLatexOutline(source: string): OutlineItem[] {
  if (!source) return [];
  const lines = source.split("\n");
  const items: OutlineItem[] = [];

  for (let idx = 0; idx < lines.length; idx++) {
    const clean = stripLineComment(lines[idx]!);
    if (!clean.includes("\\")) continue;

    HEADING_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = HEADING_RE.exec(clean)) !== null) {
      const cmd = match[1] as OutlineCommand;
      let cursor = match.index + match[0].length;
      while (cursor < clean.length && /\s/.test(clean[cursor]!)) cursor++;

      // Skip optional short title `[...]`
      if (clean[cursor] === "[") {
        const opt = readBalancedGroup(clean, cursor, "[", "]");
        if (opt) {
          cursor = opt.end;
          while (cursor < clean.length && /\s/.test(clean[cursor]!)) cursor++;
        }
      }

      // Extract `{title}` (may span across lines if unclosed on this line)
      let titleRaw: string | null = null;
      if (clean[cursor] === "{") {
        const grp = readBalancedGroup(clean, cursor, "{", "}");
        if (grp) {
          titleRaw = grp.content;
          HEADING_RE.lastIndex = grp.end;
        } else {
          // Multi-line heading title: join up to 4 following lines
          const joined = [clean.slice(cursor), ...lines.slice(idx + 1, idx + 5).map(stripLineComment)].join(" ");
          const multi = readBalancedGroup(joined, 0, "{", "}");
          if (multi) titleRaw = multi.content;
        }
      }

      if (titleRaw !== null) {
        const title = cleanOutlineTitle(titleRaw);
        if (title) {
          items.push({
            id: `${idx + 1}-${match.index}-${cmd}`,
            command: cmd,
            level: COMMAND_LEVEL[cmd],
            title,
            line: idx + 1,
          });
        }
      }
    }
  }

  return items;
}

/** Builds a nested hierarchy tree from flat outline items. */
export function buildOutlineTree(items: OutlineItem[]): OutlineNode[] {
  const roots: OutlineNode[] = [];
  const stack: OutlineNode[] = [];

  for (const item of items) {
    const node: OutlineNode = { ...item, children: [] };
    while (stack.length > 0 && stack[stack.length - 1]!.level >= node.level) {
      stack.pop();
    }
    if (stack.length === 0) {
      roots.push(node);
    } else {
      stack[stack.length - 1]!.children.push(node);
    }
    stack.push(node);
  }

  return roots;
}

/** Finds the outline item id active for a given 1-based cursor line. */
export function findActiveOutlineId(items: OutlineItem[], cursorLine: number): string | null {
  if (!items.length || cursorLine < 1) return null;
  let active: OutlineItem | null = null;
  for (const item of items) {
    if (item.line <= cursorLine) active = item;
    else break;
  }
  return active?.id ?? null;
}
