import { createContext, createElement, useContext, useMemo, type ReactNode } from "react";

/* A card in a chat's history leads to the card itself while it waits for the
   person reading. Only the host knows their inbox, so without this the line is
   plain text. No DOM: the React Native timeline shares it. */

type DecisionCardLinks = {
  waiting: readonly { id: string }[];
  onOpen: (cardId: string) => void;
};

const DecisionCardLinkContext = createContext<DecisionCardLinks | undefined>(undefined);

export function DecisionCardLinkProvider({
  waiting,
  onOpen,
  children,
}: {
  /** The cards waiting for the person reading, wherever they were asked. */
  waiting: readonly { id: string }[] | undefined;
  onOpen: ((cardId: string) => void) | undefined;
  children: ReactNode;
}) {
  const value = useMemo(
    () => (waiting && onOpen ? { waiting, onOpen } : undefined),
    [waiting, onOpen],
  );
  return createElement(DecisionCardLinkContext.Provider, { value }, children);
}

/** Opens this card, or undefined when it doesn't wait for the person reading. */
export function useOpenDecisionCard(cardId: string): (() => void) | undefined {
  const links = useContext(DecisionCardLinkContext);
  return links?.waiting.some((card) => card.id === cardId) ? () => links.onOpen(cardId) : undefined;
}

const ANSWER =
  /^This message (?:answers|takes back an answer to) your decision card ("(?:[^"\\]|\\.)*") \(key /;

/**
 * The title of the card a message answered, or took an answer to back, read from
 * what the agent was told with it; null for any other message.
 */
export function answeredDecisionCardTitle(modelContext: unknown): string | null {
  const quoted = typeof modelContext === "string" ? ANSWER.exec(modelContext)?.[1] : undefined;
  if (!quoted) return null;
  try {
    return String(JSON.parse(quoted)) || null;
  } catch {
    return null;
  }
}
