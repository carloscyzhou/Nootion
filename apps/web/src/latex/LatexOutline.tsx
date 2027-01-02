import { useMemo, useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { t } from "@nootion/shared";
import { buildOutlineTree, findActiveOutlineId, parseLatexOutline, type OutlineNode } from "./outline";

interface LatexOutlineProps {
  content: string | null;
  isTex: boolean;
  cursorLine: number;
  collapsed: boolean;
  onToggleCollapse: () => void;
  onSelectLine: (line: number) => void;
}

export function LatexOutline({
  content,
  isTex,
  cursorLine,
  collapsed,
  onToggleCollapse,
  onSelectLine,
}: LatexOutlineProps) {
  const items = useMemo(() => (isTex && content ? parseLatexOutline(content) : []), [isTex, content]);
  const tree = useMemo(() => buildOutlineTree(items), [items]);
  const activeId = useMemo(() => findActiveOutlineId(items, cursorLine), [items, cursorLine]);
  const [collapsedNodes, setCollapsedNodes] = useState<Set<string>>(() => new Set());

  const toggleNode = (id: string) => {
    setCollapsedNodes((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  };

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col bg-card" data-latex-outline>
      <button
        type="button"
        onClick={onToggleCollapse}
        aria-expanded={!collapsed}
        data-latex-outline-toggle
        className="flex h-9 w-full shrink-0 items-center justify-between gap-1.5 border-b border-line px-2 text-left transition-colors hover:bg-fill"
      >
        <span className="flex min-w-0 items-center gap-1.5">
          {collapsed ? (
            <ChevronRight className="size-3.5 shrink-0 text-dim" />
          ) : (
            <ChevronDown className="size-3.5 shrink-0 text-dim" />
          )}
          <span className="truncate text-xs font-medium text-ink">{t("latex.outline")}</span>
        </span>
        {items.length > 0 && (
          <span className="shrink-0 text-xs text-dim tabular-nums">{items.length}</span>
        )}
      </button>

      {!collapsed && (
        <div className="ag-scroll min-h-0 flex-1 overflow-y-auto p-1.5" data-latex-outline-list>
          {!isTex || tree.length === 0 ? (
            <p className="px-2 py-4 text-center text-xs text-dim">{t("latex.outlineEmpty")}</p>
          ) : (
            <ul className="space-y-0.5" role="tree" aria-label={t("latex.outline")}>
              {tree.map((node) => (
                <OutlineTreeRow
                  key={node.id}
                  node={node}
                  depth={0}
                  activeId={activeId}
                  collapsedNodes={collapsedNodes}
                  onToggle={toggleNode}
                  onSelectLine={onSelectLine}
                />
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

function OutlineTreeRow({
  node,
  depth,
  activeId,
  collapsedNodes,
  onToggle,
  onSelectLine,
}: {
  node: OutlineNode;
  depth: number;
  activeId: string | null;
  collapsedNodes: ReadonlySet<string>;
  onToggle: (id: string) => void;
  onSelectLine: (line: number) => void;
}) {
  const hasChildren = node.children.length > 0;
  const isCollapsed = collapsedNodes.has(node.id);
  const isActive = activeId === node.id;

  return (
    <li role="treeitem" aria-expanded={hasChildren ? !isCollapsed : undefined} aria-selected={isActive}>
      <div
        className={`flex h-7 items-center gap-0.5 rounded-md pr-1.5 transition-colors ${
          isActive
            ? "bg-accent/15 font-medium text-accent"
            : "text-ink hover:bg-fill"
        }`}
        style={{ paddingLeft: `${depth * 12 + 4}px` }}
        data-latex-outline-item={node.line}
        data-active={isActive ? "true" : undefined}
      >
        {hasChildren ? (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onToggle(node.id);
            }}
            className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-dim hover:bg-fill-hover hover:text-ink"
            aria-label={isCollapsed ? t("tree.expand") : t("tree.collapse")}
          >
            <ChevronRight className={`size-3 transition-transform ${isCollapsed ? "" : "rotate-90"}`} />
          </button>
        ) : (
          <span className="w-5 shrink-0" aria-hidden />
        )}

        <button
          type="button"
          onClick={() => onSelectLine(node.line)}
          title={`${node.title} (L${node.line})`}
          className="min-w-0 flex-1 truncate text-left text-xs"
        >
          {node.title}
        </button>
      </div>

      {hasChildren && !isCollapsed && (
        <ul
          className="relative mt-0.5 space-y-0.5"
          role="group"
        >
          <span
            aria-hidden
            className="pointer-events-none absolute top-0 bottom-0 w-px bg-line"
            style={{ left: `${depth * 12 + 13}px` }}
          />
          {node.children.map((child) => (
            <OutlineTreeRow
              key={child.id}
              node={child}
              depth={depth + 1}
              activeId={activeId}
              collapsedNodes={collapsedNodes}
              onToggle={onToggle}
              onSelectLine={onSelectLine}
            />
          ))}
        </ul>
      )}
    </li>
  );
}
