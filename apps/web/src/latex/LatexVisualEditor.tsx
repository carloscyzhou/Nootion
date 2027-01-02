import { createContext, useContext, useEffect, useImperativeHandle, useMemo, useRef, useState, type Ref } from "react";
import { ChevronDown, ChevronRight, Code2 } from "lucide-react";
import { t } from "@nootion/shared";
import { renderMath, renderedNow, type Rendered } from "../editor/math";
import {
  extractLatexMacros,
  parseInlineLatex,
  parseLatexVisualBlocks,
  sanitizeMathForKatex,
  serializeBlockEdit,
  serializeListItemEdit,
  type InlineToken,
  type ListBlock,
  type VisualBlock,
} from "./visual";

const MathMacrosContext = createContext<Record<string, string>>({});

export interface LatexVisualEditorHandle {
  getVisibleLine: () => number;
}

interface LatexVisualEditorProps {
  ref?: Ref<LatexVisualEditorHandle>;
  content: string;
  readOnly: boolean;
  jumpLine?: { line: number; seq: number } | null;
  onCursorLineChange?: (line: number) => void;
  onApplyEdit: (from: number, to: number, insert: string) => void;
}

export function LatexVisualEditor({
  ref,
  content,
  readOnly,
  jumpLine,
  onCursorLineChange,
  onApplyEdit,
}: LatexVisualEditorProps) {
  const blocks = useMemo(() => parseLatexVisualBlocks(content), [content]);
  const macros = useMemo(() => extractLatexMacros(content), [content]);
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [draftValue, setDraftValue] = useState("");
  const [preambleExpanded, setPreambleExpanded] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const lastJumpSeqRef = useRef<number | null>(null);

  useImperativeHandle(
    ref,
    () => ({
      getVisibleLine() {
        const root = containerRef.current;
        if (!root || !blocks.length) return 1;
        const rootRect = root.getBoundingClientRect();
        const anchorY = rootRect.top + rootRect.height * 0.35;
        const nodes = root.querySelectorAll<HTMLElement>("[data-visual-block]");
        let bestId: string | null = null;
        let bestDist = Infinity;
        nodes.forEach((node) => {
          const r = node.getBoundingClientRect();
          if (anchorY >= r.top && anchorY <= r.bottom) {
            bestId = node.dataset.visualBlock ?? null;
            bestDist = 0;
          } else {
            const dist = Math.min(Math.abs(anchorY - r.top), Math.abs(anchorY - r.bottom));
            if (dist < bestDist) {
              bestDist = dist;
              bestId = node.dataset.visualBlock ?? null;
            }
          }
        });
        const match = bestId ? blocks.find((b) => b.id === bestId) : null;
        return match?.startLine ?? 1;
      },
    }),
    [blocks],
  );

  // Scroll to target line only once per distinct jump seq (never re-snap on clicks or edits).
  useEffect(() => {
    if (!jumpLine || !containerRef.current) return;
    if (lastJumpSeqRef.current === jumpLine.seq) return;
    lastJumpSeqRef.current = jumpLine.seq;
    const match = blocks.find((b) => jumpLine.line >= b.startLine && jumpLine.line <= b.endLine)
      ?? blocks.find((b) => b.startLine >= jumpLine.line);
    if (!match) return;
    const el = containerRef.current.querySelector<HTMLElement>(`[data-visual-block="${CSS.escape(match.id)}"]`);
    el?.scrollIntoView({ behavior: "smooth", block: "center" });
  }, [jumpLine, blocks]);

  const startEditing = (key: string, initialValue: string, line: number) => {
    if (readOnly) return;
    onCursorLineChange?.(line);
    setEditingKey(key);
    setDraftValue(initialValue);
  };

  const commitBlock = (block: VisualBlock) => {
    setEditingKey(null);
    const nextRaw = serializeBlockEdit(block, draftValue);
    if (nextRaw !== block.raw) {
      onApplyEdit(block.start, block.end, nextRaw);
    }
  };

  const commitListItem = (block: ListBlock, itemIndex: number) => {
    setEditingKey(null);
    const nextRaw = serializeListItemEdit(block, itemIndex, draftValue);
    if (nextRaw !== block.raw) {
      onApplyEdit(block.start, block.end, nextRaw);
    }
  };

  return (
    <MathMacrosContext.Provider value={macros}>
    <div
      ref={containerRef}
      className="ag-scroll min-h-0 flex-1 overflow-y-auto bg-card px-6 py-6 sm:px-10"
      data-latex-visual-editor
    >
      <div className="mx-auto max-w-2xl space-y-4">
        {blocks.map((block) => {
          // Skip pure-whitespace raw separator blocks visually (they are preserved in source offsets).
          if (block.kind === "raw" && block.raw.trim() === "") return null;

          if (block.kind === "preamble") {
            const isEditing = editingKey === block.id;
            return (
              <div
                key={block.id}
                data-visual-block={block.id}
                data-visual-kind="preamble"
                className="rounded-lg border border-line bg-canvas"
              >
                <button
                  type="button"
                  onClick={() => {
                    onCursorLineChange?.(block.startLine);
                    setPreambleExpanded((v) => !v);
                  }}
                  className="flex h-8 w-full items-center justify-between gap-2 px-2.5 text-left text-xs text-dim hover:text-ink"
                >
                  <span className="flex items-center gap-1.5">
                    {preambleExpanded ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
                    <Code2 className="size-3.5" />
                    <span>{t("latex.visualPreamble")}</span>
                  </span>
                  <span className="tabular-nums">
                    L{block.startLine}–{block.endLine}
                  </span>
                </button>
                {preambleExpanded && (
                  <div className="border-t border-line p-2">
                    {isEditing ? (
                      <AutoTextarea
                        value={draftValue}
                        onChange={setDraftValue}
                        onCommit={() => commitBlock(block)}
                        onCancel={() => setEditingKey(null)}
                        mono
                      />
                    ) : (
                      <CodeBlockPreview
                        text={block.raw}
                        startLine={block.startLine}
                        editable={!readOnly}
                        onClick={() => startEditing(block.id, block.raw, block.startLine)}
                      />
                    )}
                  </div>
                )}
              </div>
            );
          }

          if (block.kind === "title") {
            const isEditing = editingKey === block.id;
            return (
              <div
                key={block.id}
                data-visual-block={block.id}
                data-visual-kind="title"
                className="pt-2 text-center"
                onClick={() => !isEditing && startEditing(block.id, block.body, block.startLine)}
              >
                {isEditing ? (
                  <AutoTextarea
                    value={draftValue}
                    onChange={setDraftValue}
                    onCommit={() => commitBlock(block)}
                    onCancel={() => setEditingKey(null)}
                    className="text-center font-serif text-xl font-semibold"
                  />
                ) : (
                  <h1 className="cursor-text rounded-md px-2 py-1 font-serif text-2xl leading-snug font-semibold text-ink transition-colors hover:bg-fill">
                    <InlineLatex text={block.body} />
                  </h1>
                )}
              </div>
            );
          }

          if (block.kind === "author") {
            const isEditing = editingKey === block.id;
            return (
              <div
                key={block.id}
                data-visual-block={block.id}
                data-visual-kind="author"
                className="pb-2 text-center"
                onClick={() => !isEditing && startEditing(block.id, block.body, block.startLine)}
              >
                {isEditing ? (
                  <AutoTextarea
                    value={draftValue}
                    onChange={setDraftValue}
                    onCommit={() => commitBlock(block)}
                    onCancel={() => setEditingKey(null)}
                    className="text-center text-sm"
                  />
                ) : (
                  <p className="cursor-text rounded-md px-2 py-1 font-serif text-sm text-dim transition-colors hover:bg-fill">
                    <InlineLatex text={block.body} />
                  </p>
                )}
              </div>
            );
          }

          if (block.kind === "abstract") {
            const isEditing = editingKey === block.id;
            return (
              <div
                key={block.id}
                data-visual-block={block.id}
                data-visual-kind="abstract"
                className="rounded-lg border border-line bg-canvas/50 px-5 py-4"
                onClick={() => !isEditing && startEditing(block.id, block.body.trim(), block.startLine)}
              >
                <div className="mb-2 text-center font-serif text-sm font-semibold text-ink">
                  {t("latex.visualAbstract")}
                </div>
                {isEditing ? (
                  <AutoTextarea
                    value={draftValue}
                    onChange={setDraftValue}
                    onCommit={() => {
                      const next = `\n${draftValue}\n`;
                      setEditingKey(null);
                      const nextRaw = serializeBlockEdit(block, next);
                      if (nextRaw !== block.raw) onApplyEdit(block.start, block.end, nextRaw);
                    }}
                    onCancel={() => setEditingKey(null)}
                  />
                ) : (
                  <p className="cursor-text font-serif text-sm leading-relaxed text-ink">
                    <InlineLatex text={block.body.trim()} />
                  </p>
                )}
              </div>
            );
          }

          if (block.kind === "heading") {
            const isEditing = editingKey === block.id;
            const sizeClass =
              block.level <= 1
                ? "text-xl font-semibold"
                : block.level === 2
                  ? "text-lg font-semibold"
                  : block.level === 3
                    ? "text-base font-semibold"
                    : "text-sm font-semibold";
            return (
              <div
                key={block.id}
                data-visual-block={block.id}
                data-visual-kind="heading"
                className="pt-2"
                onClick={() => !isEditing && startEditing(block.id, block.body, block.startLine)}
              >
                {isEditing ? (
                  <AutoTextarea
                    value={draftValue}
                    onChange={setDraftValue}
                    onCommit={() => commitBlock(block)}
                    onCancel={() => setEditingKey(null)}
                    className={sizeClass}
                  />
                ) : (
                  <div
                    className={`cursor-text rounded-md px-1.5 py-0.5 font-serif text-ink transition-colors hover:bg-fill ${sizeClass}`}
                  >
                    <InlineLatex text={block.body} />
                  </div>
                )}
              </div>
            );
          }

          if (block.kind === "math") {
            const isEditing = editingKey === block.id;
            return (
              <div
                key={block.id}
                data-visual-block={block.id}
                data-visual-kind="math"
                className="rounded-lg border border-transparent px-3 py-2 transition-colors hover:border-line hover:bg-canvas/60"
                onClick={() => !isEditing && startEditing(block.id, block.body.trim(), block.startLine)}
              >
                {isEditing ? (
                  <div className="space-y-2">
                    <AutoTextarea
                      value={draftValue}
                      onChange={setDraftValue}
                      onCommit={() => {
                        setEditingKey(null);
                        const wrapped = block.body.startsWith("\n") ? `\n${draftValue}\n` : draftValue;
                        const nextRaw = serializeBlockEdit(block, wrapped);
                        if (nextRaw !== block.raw) onApplyEdit(block.start, block.end, nextRaw);
                      }}
                      onCancel={() => setEditingKey(null)}
                      mono
                    />
                    <div className="rounded-md border border-line bg-canvas p-2 text-center">
                      <MathView latex={draftValue} display />
                    </div>
                  </div>
                ) : (
                  <div className="cursor-text overflow-x-auto py-1 text-center">
                    <MathView latex={block.body.trim()} display />
                  </div>
                )}
              </div>
            );
          }

          if (block.kind === "list") {
            const ListTag = block.ordered ? "ol" : "ul";
            return (
              <ListTag
                key={block.id}
                data-visual-block={block.id}
                data-visual-kind="list"
                className={`space-y-1.5 pl-6 font-serif text-sm leading-relaxed text-ink ${
                  block.ordered ? "list-decimal" : "list-disc"
                }`}
              >
                {block.items.map((item, idx) => {
                  const key = `${block.id}-item-${idx}`;
                  const isEditing = editingKey === key;
                  return (
                    <li
                      key={key}
                      onClick={() => !isEditing && startEditing(key, item.body, block.startLine)}
                      className="rounded px-1 py-0.5 transition-colors hover:bg-fill"
                    >
                      {isEditing ? (
                        <AutoTextarea
                          value={draftValue}
                          onChange={setDraftValue}
                          onCommit={() => commitListItem(block, idx)}
                          onCancel={() => setEditingKey(null)}
                        />
                      ) : (
                        <span className="cursor-text">
                          <InlineLatex text={item.body} />
                        </span>
                      )}
                    </li>
                  );
                })}
              </ListTag>
            );
          }

          if (block.kind === "paragraph") {
            const isEditing = editingKey === block.id;
            return (
              <div
                key={block.id}
                data-visual-block={block.id}
                data-visual-kind="paragraph"
                onClick={() => !isEditing && startEditing(block.id, block.body, block.startLine)}
              >
                {isEditing ? (
                  <AutoTextarea
                    value={draftValue}
                    onChange={setDraftValue}
                    onCommit={() => commitBlock(block)}
                    onCancel={() => setEditingKey(null)}
                  />
                ) : (
                  <p className="cursor-text rounded-md px-1.5 py-1 font-serif text-sm leading-relaxed text-ink transition-colors hover:bg-fill">
                    <InlineLatex text={block.body} />
                  </p>
                )}
              </div>
            );
          }

          // Raw LaTeX command/environment block
          const isEditing = editingKey === block.id;
          return (
            <div
              key={block.id}
              data-visual-block={block.id}
              data-visual-kind="raw"
              className="rounded-lg border border-line bg-canvas p-2"
            >
              {isEditing ? (
                <AutoTextarea
                  value={draftValue}
                  onChange={setDraftValue}
                  onCommit={() => commitBlock(block)}
                  onCancel={() => setEditingKey(null)}
                  mono
                />
              ) : (
                <CodeBlockPreview
                  text={block.raw}
                  startLine={block.startLine}
                  editable={!readOnly}
                  onClick={() => startEditing(block.id, block.raw, block.startLine)}
                />
              )}
            </div>
          );
        })}
      </div>
    </div>
    </MathMacrosContext.Provider>
  );
}

function CodeBlockPreview({
  text,
  startLine,
  editable,
  onClick,
}: {
  text: string;
  startLine: number;
  editable: boolean;
  onClick: () => void;
}) {
  const lines = text.replace(/\n$/, "").split("\n");
  return (
    <div
      onClick={editable ? onClick : undefined}
      className={`overflow-x-auto font-mono text-xs leading-5 text-dim ${editable ? "cursor-text" : ""}`}
    >
      {lines.map((line, i) => (
        <div key={i} className="flex gap-3">
          <span className="w-8 shrink-0 select-none text-right text-dim/60 tabular-nums">{startLine + i}</span>
          <span className="min-w-0 flex-1 whitespace-pre-wrap [overflow-wrap:anywhere]">{line || " "}</span>
        </div>
      ))}
    </div>
  );
}

function AutoTextarea({
  value,
  onChange,
  onCommit,
  onCancel,
  mono = false,
  className = "",
}: {
  value: string;
  onChange: (next: string) => void;
  onCommit: () => void;
  onCancel: () => void;
  mono?: boolean;
  className?: string;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.max(36, el.scrollHeight)}px`;
  }, [value]);

  return (
    <textarea
      ref={ref}
      autoFocus
      value={value}
      onChange={(e) => onChange(e.target.value)}
      onBlur={onCommit}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          onCancel();
        } else if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
          e.preventDefault();
          onCommit();
        }
      }}
      className={`w-full resize-none rounded-md border border-accent bg-card px-2.5 py-1.5 text-ink outline-none ${
        mono ? "font-mono text-xs leading-5" : "font-serif text-sm leading-relaxed"
      } ${className}`}
      data-latex-visual-input
    />
  );
}

function InlineLatex({ text }: { text: string }) {
  const tokens = useMemo(() => parseInlineLatex(text), [text]);
  return <InlineTokens tokens={tokens} />;
}

function InlineTokens({ tokens }: { tokens: InlineToken[] }) {
  return (
    <>
      {tokens.map((tok, i) => {
        switch (tok.kind) {
          case "text":
            return <span key={i}>{tok.value}</span>;
          case "bold":
            return (
              <strong key={i} className="font-semibold">
                <InlineTokens tokens={tok.children} />
              </strong>
            );
          case "italic":
            return (
              <em key={i} className="italic">
                <InlineTokens tokens={tok.children} />
              </em>
            );
          case "underline":
            return (
              <span key={i} className="underline">
                <InlineTokens tokens={tok.children} />
              </span>
            );
          case "code":
            return (
              <code key={i} className="rounded bg-fill px-1 py-0.5 font-mono text-xs text-ink">
                {tok.value}
              </code>
            );
          case "math":
            return <MathView key={i} latex={tok.value} display={false} />;
          case "cite":
            return (
              <span key={i} className="mx-0.5 inline-block rounded bg-fill px-1 font-mono text-xs text-accent">
                [{tok.value}]
              </span>
            );
          case "ref":
            return (
              <span key={i} className="mx-0.5 inline-block rounded bg-fill px-1 font-mono text-xs text-link">
                {tok.value}
              </span>
            );
        }
      })}
    </>
  );
}

function MathView({ latex, display }: { latex: string; display: boolean }) {
  const macros = useContext(MathMacrosContext);
  const cleanLatex = useMemo(() => sanitizeMathForKatex(latex), [latex]);
  const [rendered, setRendered] = useState<Rendered | null>(() => renderedNow(cleanLatex, display, macros));

  useEffect(() => {
    let live = true;
    const now = renderedNow(cleanLatex, display, macros);
    if (now) {
      setRendered(now);
      return;
    }
    void renderMath(cleanLatex, display, macros).then((res) => {
      if (live) setRendered(res);
    });
    return () => {
      live = false;
    };
  }, [cleanLatex, display, macros]);

  if (!rendered) {
    return (
      <code className="font-mono text-xs text-dim">
        {display ? `$$${latex}$$` : `$${latex}$`}
      </code>
    );
  }
  if ("error" in rendered) {
    return (
      <code className="rounded bg-fill px-1 py-0.5 font-mono text-xs text-bad" title={rendered.error}>
        {display ? `$$${latex}$$` : `$${latex}$`}
      </code>
    );
  }
  return display ? (
    <div className="math-block overflow-x-auto" dangerouslySetInnerHTML={{ __html: rendered.html }} />
  ) : (
    <span className="inline-block align-baseline" dangerouslySetInnerHTML={{ __html: rendered.html }} />
  );
}
