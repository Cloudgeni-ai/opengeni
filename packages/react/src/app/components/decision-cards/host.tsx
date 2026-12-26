// What every part of the deck needs from the page around it.
import type { DecisionCard, DecisionCardPriority } from "@opengeni/sdk";
import { createContext, useContext, useMemo } from "react";

import {
  sessionAvatarFallbackHue,
  sessionAvatarInitials,
  useSessionAgentInfo,
} from "../../../session-avatar-model";
import { useAppContext } from "../../app-context";
import { SessionAvatar } from "../session/session-avatar";

export type DecisionDeckHost = {
  /** The signed-in person: what others said about a card carries their name. */
  subjectId: string;
  /** Room for the list beside the cards. */
  wide: boolean;
  /** Cards from several workspaces are mixed, so each says where it is from. */
  mixed: boolean;
  workspaceName: (workspaceId: string) => string | null;
  onPriority: (card: DecisionCard, priority: DecisionCardPriority) => void;
  /** An answer here already gave this card's chat full access. */
  accessGiven: (card: DecisionCard) => boolean;
  /** The stack no longer says what is true; read it again. */
  onStale: () => void;
};

const HostContext = createContext<DecisionDeckHost | null>(null);
export const DecisionDeckHostProvider = HostContext.Provider;

export function useDecisionDeckHost(): DecisionDeckHost {
  const host = useContext(HostContext);
  if (!host) throw new Error("Decision cards need DecisionDeckHostProvider");
  return host;
}

/** Who asks: the chat's agent, or the chat itself when it has none. */
export function useDecisionCardAsker(card: DecisionCard) {
  const { client } = useAppContext();
  const agentRef = useMemo(
    () => (card.agentId ? { id: card.agentId, name: null } : null),
    [card.agentId],
  );
  const agent = useSessionAgentInfo(card.workspaceId, agentRef, () => client);
  const name = agent?.name || null;
  const title = card.sessionTitle?.trim() || null;
  return {
    name,
    chat: title === name ? null : title,
    avatar: agent?.avatar ??
      card.sessionAvatar ?? {
        kind: "letters" as const,
        letters: sessionAvatarInitials(name ?? title ?? card.title),
        hue: sessionAvatarFallbackHue(card.agentId ?? card.sessionId),
      },
  };
}

export function DecisionCardAvatar(props: {
  card: DecisionCard;
  asker: ReturnType<typeof useDecisionCardAsker>;
}) {
  const { asker, card } = props;
  return (
    <SessionAvatar
      avatar={asker.avatar}
      name={asker.name ?? asker.chat ?? card.title}
      seed={card.agentId ?? card.sessionId}
      workspaceId={card.workspaceId}
      size="sm"
    />
  );
}

/** The chat a card was posted in, at the message that posted it. */
export function decisionCardChat(card: DecisionCard) {
  return {
    to: "/workspaces/$workspaceId/sessions/$sessionId",
    params: { workspaceId: card.workspaceId, sessionId: card.sessionId },
    search: card.eventSequence ? { at: card.eventSequence } : {},
  };
}
