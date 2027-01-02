import { useMemo, useState } from "react";
import { ChevronRight, Search } from "lucide-react";
import { t, type PageSummary } from "@nootion/shared";
import { PageGlyph } from "../lib/icons";
import { useWorkspacePages } from "../lib/queries";
import { buildTree, pageTitle, type TreeNode } from "../lib/tree";
import { useAgentSpace } from "./data";

/**
 * Pages shown as checked because a parent is checked. Explicit ids stay in `selected`.
 * @param pages Flat pages of the space.
 * @param selected Explicitly checked page ids.
 */
export function inheritedPageIds(pages: Pick<PageSummary, "id" | "parentId">[], selected: Iterable<string>): Set<string> {
  const byId = new Map(pages.map((page) => [page.id, page]));
  const chosen = new Set(selected);
  const inherited = new Set<string>();
  for (const page of pages) {
    for (let parent = page.parentId; parent; parent = byId.get(parent)?.parentId ?? null) {
      if (chosen.has(parent)) {
        inherited.add(page.id);
        break;
      }
    }
  }
  return inherited;
}

/**
 * Adds or removes one explicit page id. Checking a parent does not copy child ids.
 * @param selected Current explicit ids.
 * @param id Page toggled.
 */
export function togglePageId(selected: string[], id: string): string[] {
  return selected.includes(id) ? selected.filter((value) => value !== id) : [...selected, id];
}

/** The pages whose title has the words searched, with the ones above them. */
export function matching(nodes: TreeNode[], needle: string): TreeNode[] {
  return nodes.flatMap((node) => {
    if (pageTitle(node.page.title).toLocaleLowerCase().includes(needle)) return [node];
    const children = matching(node.children, needle);
    return children.length ? [{ ...node, children }] : [];
  });
}

/** The pages of the space as a tree, to check several of them. */
export function PageTree({
  value,
  onChange,
  fixed = [],
  className = "",
}: {
  value: string[];
  onChange: (ids: string[]) => void;
  /** Pages a task has from its project: checked, and changed there. */
  fixed?: string[];
  className?: string;
}) {
  const { spaceId } = useAgentSpace();
  const pages = useWorkspacePages(spaceId);
  const [initial] = useState(value);
  const [query, setQuery] = useState("");
  const tree = useMemo(() => buildTree(pages.data ?? []), [pages.data]);
  const [open, setOpen] = useState<Record<string, boolean>>({});
  // What is checked is in sight from the start.
  const fixedKey = fixed.join();
  const above = useMemo(() => {
    const byId = new Map<string, PageSummary>((pages.data ?? []).map((p) => [p.id, p]));
    const ids = new Set<string>();
    for (const id of [...initial, ...(fixedKey ? fixedKey.split(",") : [])])
      for (let p = byId.get(id)?.parentId; p && !ids.has(p); p = byId.get(p)?.parentId) ids.add(p);
    return ids;
  }, [pages.data, initial, fixedKey]);
  const needle = query.trim().toLocaleLowerCase();
  const shown = needle ? matching(tree, needle) : tree;
  const isOpen = (id: string) => open[id] ?? (!!needle || above.has(id));
  const inherited = useMemo(() => inheritedPageIds(pages.data ?? [], [...value, ...fixed]), [pages.data, value, fixed]);
  const count = new Set([...value, ...fixed, ...inherited]).size;
  const toggle = (id: string) => onChange(togglePageId(value, id));

  const row = ({ page, children }: TreeNode, depth: number) => (
    <li key={page.id}>
      <div className="flex min-w-0 items-center gap-1 rounded-lg pr-2 hover:bg-fill" style={{ paddingLeft: depth * 16 }} data-page-choice={page.id}>
        {children.length ? (
          <button
            type="button"
            aria-label={pageTitle(page.title)}
            aria-expanded={isOpen(page.id)}
            onClick={() => setOpen((o) => ({ ...o, [page.id]: !isOpen(page.id) }))}
            className="rounded p-1 text-dim hover:text-ink"
          >
            <ChevronRight size={14} className={`transition-transform ${isOpen(page.id) ? "rotate-90" : ""}`} />
          </button>
        ) : (
          <span className="w-[22px] shrink-0" />
        )}
        <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 py-2 text-[15px]">
          <input
            type="checkbox"
            checked={value.includes(page.id) || fixed.includes(page.id) || inherited.has(page.id)}
            disabled={fixed.includes(page.id) || inherited.has(page.id)}
            onChange={() => toggle(page.id)}
            title={inherited.has(page.id) ? t("agents.task.pageInherited") : undefined}
            className={`size-4 shrink-0 ${inherited.has(page.id) ? "accent-dim" : "accent-accent"}`}
            data-page-inherited={inherited.has(page.id) ? "" : undefined}
          />
          <span className="flex shrink-0 text-dim">
            <PageGlyph icon={page.icon} kind={page.kind} size={15} />
          </span>
          <span className="truncate">{pageTitle(page.title)}</span>
        </label>
      </div>
      {children.length > 0 && isOpen(page.id) && <ul>{children.map((child) => row(child, depth + 1))}</ul>}
    </li>
  );

  return (
    <div className={`flex min-h-0 min-w-0 flex-col ${className}`} data-page-tree>
      <div className="mb-2.5 flex items-center justify-between gap-2 text-[15px] font-semibold">
        {t("agents.task.relatedPages")}
        {count > 0 && <span className="font-normal text-dim tabular-nums">{count}</span>}
      </div>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <label className="mb-2 flex min-w-0 shrink-0 items-center gap-2 rounded-xl bg-fill px-3.5 focus-within:ring-2 focus-within:ring-accent">
          <Search size={14} className="shrink-0 text-dim" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && e.preventDefault()}
            placeholder={t("agents.task.search")}
            aria-label={t("agents.task.search")}
            className="w-full min-w-0 bg-transparent py-2.5 text-[15px] outline-none placeholder:text-dim"
          />
        </label>
        <ul className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
          {shown.map((node) => row(node, 0))}
          {pages.data && !shown.length && <li className="px-2 py-1.5 text-[15px] text-dim">{t("agents.task.none")}</li>}
        </ul>
      </div>
    </div>
  );
}
