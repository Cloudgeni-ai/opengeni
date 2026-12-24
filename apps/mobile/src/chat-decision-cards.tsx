import { DecisionCardLinkProvider } from "@opengeni/react/timeline-model";
import { router } from "expo-router";
import type { ReactNode } from "react";
import { useAppDecisionCards } from "./inbox-store";

/** The inbox with this card on screen. */
const openCard = (cardId: string) => router.push(`/inbox?card=${encodeURIComponent(cardId)}`);

/** Lets a chat's line about a decision card open it while it waits for the person. */
export function ChatDecisionCardLinks({ children }: { children: ReactNode }) {
  const { stack } = useAppDecisionCards();
  return (
    <DecisionCardLinkProvider waiting={stack?.everywhere} onOpen={openCard}>
      {children}
    </DecisionCardLinkProvider>
  );
}
