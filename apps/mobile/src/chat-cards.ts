import { decisionCardsInChat } from "@opengeni/react-native/decision-cards";
import type { SessionWaitingCards } from "@opengeni/react-native/timeline";
import { router } from "expo-router";
import { useMemo } from "react";
import { useAppDecisionCards } from "@/inbox-store";

/**
 * What waits for the person in this chat and the chats below it, for the chip
 * above the composer. Counted from the stack the app holds already, so a chat
 * opens without asking for anything. Null where nobody has decision cards.
 */
export function useChatWaitingCards(sessionId: string): SessionWaitingCards | null {
  const { stack } = useAppDecisionCards();
  const count = stack?.enabled ? decisionCardsInChat(stack, sessionId).length : 0;
  return useMemo(
    () =>
      count > 0
        ? { count, onOpen: () => router.push(`/session-cards/${encodeURIComponent(sessionId)}`) }
        : null,
    [count, sessionId],
  );
}
