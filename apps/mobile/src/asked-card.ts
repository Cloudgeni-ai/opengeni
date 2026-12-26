import type { DecisionStackStore } from "@opengeni/react-native/decision-cards";
import { router, useLocalSearchParams } from "expo-router";
import { useEffect } from "react";

/**
 * A tapped notification or a line in a chat names its card in the Inbox's
 * address. Taken off once it is asked for, so the next tap on the same one
 * counts again.
 */
export function useAskedCard(store: Pick<DecisionStackStore, "leaveChat" | "open">): void {
  const { card } = useLocalSearchParams<{ card?: string }>();
  useEffect(() => {
    if (!card) return;
    // It is shown here, also when it is among the cards open over a chat.
    store.leaveChat();
    store.open(card);
    router.setParams({ card: undefined });
  }, [card, store]);
}
