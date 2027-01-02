import path from "node:path";
import type { LatexPdfPlace, LatexProblem } from "@nootion/shared";

/** What TeX and its companions write, read back: the log of a compilation, and SyncTeX's map between source and PDF. */

const MAX_PROBLEMS = 200;

/** A name TeX printed, as a path of the project; null for a file of the TeX distribution. */
export function projectFile(name: string, workDirs: string[] = []): string | null {
  let p = name.replace(/\\/g, "/").replace(/^"|"$/g, "");
  for (const dir of workDirs) if (p.startsWith(`${dir}/`)) p = p.slice(dir.length + 1);
  p = path.posix.normalize(p);
  return p.startsWith("/") || p.startsWith("../") || /^[a-z]:/i.test(p) ? null : p;
}

/**
 * The errors and warnings of a log made with -file-line-error and long lines (max_print_line). Warnings don't name
 * their file: it is the innermost one open there, followed through the parentheses TeX prints around each file.
 */
export function parseLatexLog(log: string, workDirs: string[] = []): { errors: LatexProblem[]; warnings: LatexProblem[] } {
  const errors: LatexProblem[] = [];
  const warnings: LatexProblem[] = [];
  const seen = new Set<string>();
  const add = (list: LatexProblem[], file: string | null, line: number | null, message: string) => {
    const problem = { file, line, message: message.replace(/\s+/g, " ").trim().slice(0, 1000) };
    const key = JSON.stringify([list === errors, problem]);
    if (!problem.message || seen.has(key) || list.length >= MAX_PROBLEMS) return;
    seen.add(key);
    list.push(problem);
  };
  // Open parentheses: a file, or null for any other.
  const open: (string | null)[] = [];
  const current = () => projectFile(open.filter((f) => f !== null).pop() ?? "/", workDirs);
  const lines = log.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const located = /^(.+?\.[A-Za-z]{2,4}):(\d+): (.+)$/.exec(line);
    if (located) {
      let message = located[3]!;
      // "Undefined control sequence." alone doesn't say which: the line TeX stopped at ends with it.
      const at = lines.slice(i + 1, i + 12).find((l) => /^l\.\d+ /.test(l));
      const command = /^Undefined control sequence/.test(message) ? /(\\[A-Za-z@]+|\\.)\s*$/.exec(at ?? "")?.[1] : undefined;
      if (command) message = `Undefined control sequence: ${command}`;
      add(errors, projectFile(located[1]!, workDirs), Number(located[2]), message);
      continue;
    }
    if (line.startsWith("! ")) {
      const at = lines.slice(i + 1, i + 12).find((l) => /^l\.\d+/.test(l));
      add(errors, current(), at ? Number(/^l\.(\d+)/.exec(at)![1]) : null, line.slice(2));
      continue;
    }
    const warning = /^(?:LaTeX|Package|Class|pdfTeX|LuaTeX|XeTeX)\b.*?\bwarning\b.*?: ?(.*)$/i.exec(line);
    if (warning) {
      const name = /^(?:Package|Class) (\S+)/.exec(line)?.[1];
      let message = warning[1]!;
      // Goes on over lines that start with "(package)", or with spaces for LaTeX's own.
      while (i + 1 < lines.length && (name ? lines[i + 1]!.startsWith(`(${name})`) : /^\s{5,}\S/.test(lines[i + 1]!))) {
        message += ` ${lines[++i]!.replace(/^\(\S+\)/, "").trim()}`;
      }
      const at = /on input line (\d+)/.exec(message);
      add(warnings, current(), at ? Number(at[1]) : null, name ? `${name}: ${message}` : message);
      continue;
    }
    const box = /^((?:Over|Under)full \\[hv]box .*?)(?: (?:in paragraph|in alignment|detected) at lines? (\d+)(?:--\d+)?|$)/.exec(line);
    if (box) {
      add(warnings, current(), box[2] ? Number(box[2]) : null, box[1]!);
      // The text that doesn't fit follows, whose parentheses aren't files.
      while (i + 1 < lines.length && lines[i + 1]!.trim()) i++;
      continue;
    }
    for (const m of line.matchAll(/\(("[^"]+"|(?:\.{0,2}\/|[A-Za-z]:[\\/])[^\s()]+|[^\s()]+\.[A-Za-z]{2,4}(?=[\s()]|$))?|\)/g)) {
      if (m[0] === ")") open.pop();
      else open.push(m[1] ?? null);
    }
  }
  return { errors, warnings };
}

/** What BibTeX says in its own log (.blg); biber's has other words for the same. */
export function parseBibLog(log: string): { errors: LatexProblem[]; warnings: LatexProblem[] } {
  const errors: LatexProblem[] = [];
  const warnings: LatexProblem[] = [];
  for (const line of log.split(/\r?\n/)) {
    const warning = /^Warning--(.+)$/.exec(line) ?? /\bWARN - (.+)$/.exec(line);
    const located = /^(.+)---line (\d+) of file (.+)$/.exec(line);
    const error = /\bERROR - (.+)$/.exec(line) ?? /^(I couldn't open (?:database|style) file .+)$/.exec(line);
    if (warning && warnings.length < MAX_PROBLEMS) warnings.push({ file: null, line: null, message: warning[1]! });
    else if (located && errors.length < MAX_PROBLEMS) errors.push({ file: projectFile(located[3]!), line: Number(located[2]), message: located[1]! });
    else if (error && errors.length < MAX_PROBLEMS) errors.push({ file: null, line: null, message: error[1]! });
  }
  return { errors, warnings };
}

// --- SyncTeX ---

interface SyncBox extends LatexPdfPlace {
  /** What is in the box: where each bit of it comes from, by its place along the line. */
  marks: { file: string; line: number; x: number }[];
}
export interface Synctex {
  /** The lines of text, in the order of the pages. */
  boxes: SyncBox[];
}

/** Scaled points of TeX in a point of PDF (1/72 in). */
const SP = 65781.76;

/** The places of the project's files in a .synctex file (uncompressed). See synctex(5) for its format. */
export function parseSynctex(source: string, workDirs: string[] = []): Synctex {
  const files = new Map<string, string>();
  const boxes: SyncBox[] = [];
  let scale = 1 / SP;
  let unit = 1;
  let magnification = 1000;
  let offsetX = 0;
  let offsetY = 0;
  let page = 0;
  let lastV = 0;
  // Boxes open at this point: a line of text, or null for a vertical box.
  let stack: (SyncBox | null)[] = [];
  const number = (raw: string) => (raw === "=" ? lastV : Number(raw));
  for (const line of source.split("\n")) {
    const input = /^Input:(\d+):(.+)$/.exec(line);
    if (input) {
      const file = projectFile(input[2]!, workDirs);
      if (file) files.set(input[1]!, file);
      continue;
    }
    const setting = /^(Magnification|Unit|X Offset|Y Offset):(-?[\d.]+)/.exec(line);
    if (setting) {
      const value = Number(setting[2]);
      if (setting[1] === "Magnification") magnification = value || 1000;
      else if (setting[1] === "Unit") unit = value || 1;
      else if (setting[1] === "X Offset") offsetX = value / SP;
      else offsetY = value / SP;
      scale = (unit * magnification) / 1000 / SP;
      continue;
    }
    const kind = line[0];
    if (kind === "{") {
      page = Number(line.slice(1));
      stack = [];
      continue;
    }
    if (kind === "}") {
      page = 0;
      continue;
    }
    if (!page) continue;
    if (kind === "]" || kind === ")") {
      const box = stack.pop();
      if (box?.marks.length) boxes.push(box);
      continue;
    }
    const record = /^[[(hvxkgr$](\d+),(\d+)(?:,-?\d+)?:(-?\d+),(-?\d+|=)(?::(-?\d+)(?:,(-?\d+),(-?\d+))?)?/.exec(line);
    if (!record) continue;
    const h = Number(record[3]);
    const v = (lastV = number(record[4]!));
    const x = h * scale + offsetX;
    if (kind === "[") {
      stack.push(null);
      continue;
    }
    if (kind === "(") {
      const [width, height, depth] = [Number(record[5] ?? 0), Number(record[6] ?? 0), Number(record[7] ?? 0)].map((n) => n * scale) as [number, number, number];
      stack.push({ page, x, y: v * scale + offsetY - height, width, height: height + depth, marks: [] });
    }
    const file = files.get(record[1]!);
    const box = stack.filter((b) => b !== null).pop();
    // The line of an hbox is where its paragraph ended: what is inside tells better, when there is something.
    if (file && box && kind !== "(") box.marks.push({ file, line: Number(record[2]), x });
  }
  return { boxes };
}

/** Where a line of a source is in the PDF: on the first page that has it. A line that prints nothing: the nearest that does. */
export function synctexForward(sync: Synctex, file: string, line: number): LatexPdfPlace[] {
  let nearest: number | null = null;
  for (const b of sync.boxes) {
    for (const m of b.marks) {
      if (m.file === file && (nearest === null || Math.abs(m.line - line) < Math.abs(nearest - line))) nearest = m.line;
    }
  }
  if (nearest === null) return [];
  const found = sync.boxes.filter((b) => b.marks.some((m) => m.file === file && m.line === nearest));
  const page = Math.min(...found.map((b) => b.page));
  return found
    .filter((b) => b.page === page)
    .slice(0, 50)
    .map(({ marks: _, ...place }) => place);
}

/** The source of a place in the PDF: of the smallest line of text there, or the nearest one of the page. */
export function synctexReverse(sync: Synctex, page: number, x: number, y: number): { file: string; line: number } | null {
  let best: { box: SyncBox; distance: number; area: number } | null = null;
  for (const box of sync.boxes) {
    if (box.page !== page) continue;
    const dx = Math.max(box.x - x, 0, x - box.x - box.width);
    const dy = Math.max(box.y - y, 0, y - box.y - box.height);
    const distance = dx * dx + dy * dy;
    const area = box.width * box.height;
    if (!best || distance < best.distance || (distance === best.distance && area < best.area)) best = { box, distance, area };
  }
  if (!best) return null;
  const mark = best.box.marks.reduce((a, b) => (Math.abs(b.x - x) < Math.abs(a.x - x) ? b : a));
  return { file: mark.file, line: mark.line };
}
