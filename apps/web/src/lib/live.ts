import { useEffect } from "react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { keepLive } from "./liveStream";
import { keys } from "./queries";

type LiveEvent =
  | { type: "pages"; workspaceId: string }
  | { type: "access" }
  | { type: "page"; pageId: string | null }
  | { type: "agents"; workspaceId: string };

/** What the server reads out of a repository with git, slowly. */
const FROM_GIT = ["chat-files", "workspace-tree", "workspace-files", "workspace-file"];
const GIT_EVERY_MS = 15_000;

/** Something changed among a space's agents, as it does every second while one works: files are looked at again only now and then. */
export const refreshAgents = (qc: QueryClient, spaceId: string) =>
  qc.invalidateQueries({
    queryKey: ["agents", spaceId],
    predicate: ({ queryKey, state }) => !queryKey.some((k) => FROM_GIT.includes(k as string)) || Date.now() - state.dataUpdatedAt > GIT_EVERY_MS,
  });

/**
 * Listens to the server for changes made elsewhere (a page added by someone or by an agent, a new title, a new
 * share…) and refetches what they change, so the sidebar and the page open are up to date without reloading.
 */
export function useLiveEvents(signedIn: boolean) {
  const qc = useQueryClient();
  useEffect(() => {
    if (!signedIn || typeof EventSource === "undefined") return;
    const refresh = (...queryKeys: (readonly unknown[])[]) => Promise.all(queryKeys.map((queryKey) => qc.invalidateQueries({ queryKey })));
    const refreshTree = (workspaceId?: string) =>
      refresh(workspaceId ? keys.pages(workspaceId) : ["pages"], keys.shared, keys.favorites, ["trash"], ["library"], ["graph"]);
    return keepLive("/api/events", {
      onEvent(data) {
        const event = JSON.parse(data) as LiveEvent;
        if (event.type === "pages") void refreshTree(event.workspaceId);
        else if (event.type === "agents") void refreshAgents(qc, event.workspaceId);
        // Its title, icon, cover, cells or lock changed: seen at once where it is open. Null: many pages at a time.
        else if (event.type === "page")
          void (event.pageId
            ? refresh(keys.page(event.pageId), ["database", event.pageId], ["database-row", event.pageId])
            : refresh(["page"], ["database"], ["database-row"]));
        else void Promise.all([refresh(keys.workspaces), refreshTree()]);
      },
      onCatchUp: () =>
        void Promise.all([
          refreshTree(),
          refresh(keys.workspaces, ["page"], ["database"], ["database-row"], ["databases"], ["home"], ["recent"], ["backlinks"], ["journal"], ["agents"]),
        ]),
      reachable: () =>
        fetch("/api/health", { cache: "no-store" }).then(
          (r) => r.ok,
          () => false,
        ),
    });
  }, [signedIn, qc]);
}
