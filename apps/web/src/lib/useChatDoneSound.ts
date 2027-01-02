import { useEffect, useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { PublicUser } from "@nootion/shared";
import { playChatDoneSound } from "./chatDoneSound";

/**
 * Plays the user's chat-done sound when the open conversation leaves the working turn.
 * Switching chats does not count as a finished turn.
 */
export function useChatDoneSound(waiting: boolean, chatId: string | undefined): void {
  const qc = useQueryClient();
  const prev = useRef<{ id?: string; waiting: boolean }>({ waiting: false });
  useEffect(() => {
    const last = prev.current;
    prev.current = { id: chatId, waiting };
    if (!chatId || last.id !== chatId) return;
    if (last.waiting && !waiting) void playChatDoneSound(qc.getQueryData<PublicUser>(["me"]));
  }, [waiting, chatId, qc]);
}
