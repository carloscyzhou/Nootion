import { useMemo, useState } from "react";
import { ChevronRight, Search } from "lucide-react";
import { t, type PageSummary } from "@nootion/shared";
import { PageGlyph } from "../lib/icons";
import { useWorkspacePages } from "../lib/queries";
import { buildTree, pageTitle, type TreeNode } from "../lib/tree";
import { useAgentSpace } from "./data";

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
  const count = new Set([...value, ...fixed]).size;
  const toggle = (id: string) => onChange(value.includes(id) ? value.filter((v) => v !== id) : [...value, id]);

  const row = ({ page, children }: TreeNode, depth: number) => (
    <li key={page.id}>
      <div
        className="flex min-w-0 items-center gap-1 rounded-md pr-2 hover:bg-neutral-200/50 dark:hover:bg-neutral-800"
        style={{ paddingLeft: depth * 16 }}
        data-page-choice={page.id}
      >
        {children.length ? (
          <button
            type="button"
            aria-label={pageTitle(page.title)}
            aria-expanded={isOpen(page.id)}
            onClick={() => setOpen((o) => ({ ...o, [page.id]: !isOpen(page.id) }))}
            className="rounded p-1 text-neutral-400 hover:text-neutral-700 dark:hover:text-neutral-200"
          >
            <ChevronRight size={14} className={`transition-transform ${isOpen(page.id) ? "rotate-90" : ""}`} />
          </button>
        ) : (
          <span className="w-[22px] shrink-0" />
        )}
        <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 py-1.5 text-sm">
          <input
            type="checkbox"
            checked={value.includes(page.id) || fixed.includes(page.id)}
            disabled={fixed.includes(page.id)}
            onChange={() => toggle(page.id)}
            className="size-4 shrink-0 accent-blue-600"
          />
          <span className="flex shrink-0 text-neutral-500">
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
      <div className="mb-2 flex items-center justify-between gap-2 px-1 text-xs font-medium text-neutral-500">
        {t("agents.task.relatedPages")}
        {count > 0 && <span className="tabular-nums">{count}</span>}
      </div>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <label className="mb-1 flex min-w-0 shrink-0 items-center gap-2 rounded-md border border-neutral-200 bg-white px-2.5 focus-within:border-neutral-400 dark:border-neutral-700 dark:bg-neutral-900">
          <Search size={14} className="shrink-0 text-neutral-400" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && e.preventDefault()}
            placeholder={t("agents.task.search")}
            aria-label={t("agents.task.search")}
            className="w-full min-w-0 bg-transparent py-1.5 text-sm outline-none placeholder:text-neutral-400"
          />
        </label>
        <ul className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
          {shown.map((node) => row(node, 0))}
          {pages.data && !shown.length && <li className="px-2 py-1.5 text-sm text-neutral-500">{t("agents.task.none")}</li>}
        </ul>
      </div>
    </div>
  );
}
