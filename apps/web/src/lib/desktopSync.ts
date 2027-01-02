import { useQuery } from "@tanstack/react-query";
import { t } from "@nootion/shared";
import { api } from "./api";
import { useIsDesktopLocal } from "../components/UpdateNotice";

/** A space of the desktop app kept in sync with a Nootion server (server: desktop-sync.ts). */
export interface SyncLink {
  workspaceId: string;
  name: string;
  serverUrl: string;
  lastSyncAt: string | null;
  lastError: string | null;
  pending: number;
  syncing: boolean;
}

export const SYNC_KEY = ["desktop-sync"];

/** The spaces in sync, or undefined outside the desktop app's local mode (the routes don't exist there). */
export function useDesktopSync(poll = false) {
  const desktop = useIsDesktopLocal();
  return useQuery({
    queryKey: SYNC_KEY,
    enabled: desktop,
    queryFn: async () => (await api<{ links: SyncLink[] }>("/desktop/sync")).links,
    retry: false,
    staleTime: poll ? 0 : 60_000,
    refetchInterval: (q) => (q.state.status === "error" ? false : poll ? 3_000 : 30_000),
  });
}

export const SYNC_ERROR_CODES = ["invalid_url", "unreachable", "not_nootion", "link_expired", "server_refused", "no_space", "access_denied", "cancelled"] as const;

/** A sync error code from the server, in words. Unexpected errors keep their message. */
export function syncErrorText(code: string): string {
  return (SYNC_ERROR_CODES as readonly string[]).includes(code)
    ? t(`sync.error.${code as (typeof SYNC_ERROR_CODES)[number]}`)
    : t("sync.error.failed", { message: code });
}
