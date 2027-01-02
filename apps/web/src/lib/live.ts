import { useEffect } from "react";
import { useQueryClient, type Query, type QueryClient } from "@tanstack/react-query";
import { keepLive } from "./liveStream";
import { keys } from "./queries";

type LiveEvent =
  | { type: "pages"; workspaceId: string }
  | { type: "access" }
  | { type: "page"; pageId: string | null }
  | { type: "agents"; workspaceId: string; chatIds?: string[] };

/** What the server reads out of a repository with git, slowly. */
const FROM_GIT = ["chat-files", "workspace-tree", "workspace-files", "workspace-file"];
const GIT_EVERY_MS = 15_000;
/** The lists show of a running answer only how many steps it took. */
const CHATS_EVERY_MS = 5_000;

const agentQueries = (spaceId: string, chatIds?: string[]) => ({
  queryKey: ["agents", spaceId],
  predicate: ({ queryKey, state }: Query) => {
    const age = Date.now() - state.dataUpdatedAt;
    if (queryKey.some((k) => FROM_GIT.includes(k as string))) return age > GIT_EVERY_MS;
    if (!chatIds) return true;
    if (queryKey[2] === "chat") return chatIds.includes(queryKey[3] as string);
    return queryKey[2] === "chats" && age > CHATS_EVERY_MS;
  },
});

/** Something changed among a space's agents, as it does every second while one works: files are looked at again only now and then. */
export const refreshAgents = (qc: QueryClient, spaceId: string) => qc.invalidateQueries(agentQueries(spaceId));

/** Being asked for already when the news came: asked once more after that answer. */
const askAgain = new WeakSet<Query>();

/**
 * The same, for news from the server. They can come faster than it answers: asking anew each time would drop every
 * answer on its way, and nothing new would show until the agents rest. With `chatIds`, only the running answers of
 * these conversations went on.
 */
export function followAgents(qc: QueryClient, spaceId: string, chatIds?: string[]) {
  for (const query of qc.getQueryCache().findAll(agentQueries(spaceId, chatIds))) {
    const ask = () => qc.invalidateQueries({ queryKey: query.queryKey, exact: true }, { cancelRefetch: false });
    if (query.state.fetchStatus !== "fetching") void ask();
    else if (!askAgain.has(query)) {
      askAgain.add(query);
      void ask().finally(() => {
        askAgain.delete(query);
        void ask();
      });
    }
  }
}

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
        else if (event.type === "agents") followAgents(qc, event.workspaceId, event.chatIds);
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
