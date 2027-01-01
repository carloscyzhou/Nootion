import type { WorkspaceSummary } from "@nootion/shared";

/** The spaces whose page tree is folded away, across reloads (localStorage). */
const SPACES_FOLDED = "nootion.foldedSpaces";

export const foldedSpaces = (): string[] => {
  try {
    return JSON.parse(localStorage.getItem(SPACES_FOLDED) ?? "[]") as string[];
  } catch {
    return [];
  }
};

export const keepSpaceFolded = (id: string, folded: boolean) => {
  const ids = foldedSpaces().filter((x) => x !== id);
  localStorage.setItem(SPACES_FOLDED, JSON.stringify(folded ? [...ids, id] : ids));
};

/** The spaces the sidebar lists. Putting a shared space away is only this person's view of it: it is hidden here, and everyone else still sees it. */
export const visibleWorkspaces = (list: WorkspaceSummary[] | undefined): WorkspaceSummary[] =>
  (list ?? []).filter((ws) => !ws.archivedByMe);
