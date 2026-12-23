import {
  decisionCardsNeedingYou,
  useDecisionStack,
  useNativeDecisionStackStore,
  type DecisionStackSnapshot,
  type DecisionStackStore,
} from "@opengeni/react-native/decision-cards";
import { nativeInboxAttentionCount, useNativeInbox } from "@opengeni/react-native/timeline";
import { createContext, useContext, useEffect, type ReactNode } from "react";
import { useAccount } from "@/account";
import { noteDecisionCards, syncInboxBadge } from "@/notifications";

/*
 * One inbox for the whole app: the bar's Inbox badge and the Inbox screen read
 * the same list, so answering or dismissing a row updates the count at once,
 * and only one poller runs however many screens show the bar. The app-icon
 * badge follows the same list, whichever screen is open. The person's stack of
 * decision cards is read at the same moments and counts in both badges.
 */

type AppInbox = ReturnType<typeof useNativeInbox>;

const InboxContext = createContext<AppInbox | null>(null);
const CardsContext = createContext<DecisionStackStore | null>(null);

export function AppInboxProvider({ children }: { children: ReactNode }) {
  const { account, client, status, workspaceId } = useAccount();
  const subjectId = account?.subjectId ?? null;
  const cards = useNativeDecisionStackStore({
    client,
    subjectId: status === "ready" ? subjectId : null,
  });
  const stack = useDecisionStack(cards);
  // Only a signed-in account reads its inbox; its workspace's live stream
  // says when it changed.
  const inbox = useNativeInbox(client, {
    enabled: status === "ready",
    liveWorkspaceId: workspaceId,
    onRead: cards ? (hinted) => void (hinted ? cards.refresh() : cards.poll()) : undefined,
  });
  // Every read moves the app-icon badge and clears this account's delivered
  // notifications that are no longer open: on mount, coming to the
  // foreground, polls and reads a live hint triggers.
  const data = inbox.data;
  const waiting = stack?.loaded ? stack.waiting : null;
  const count = decisionCardsNeedingYou(stack);
  useEffect(() => {
    noteDecisionCards(waiting && { count, waiting: new Set(waiting.map((card) => card.id)) });
    if (status === "ready" && data) void syncInboxBadge(data, subjectId);
  }, [count, data, status, subjectId, waiting]);
  return (
    <CardsContext.Provider value={cards}>
      <InboxContext.Provider value={inbox}>{children}</InboxContext.Provider>
    </CardsContext.Provider>
  );
}

export function useAppInbox(): AppInbox {
  const inbox = useContext(InboxContext);
  if (!inbox) throw new Error("useAppInbox needs AppInboxProvider");
  return inbox;
}

/** The person's stack of decision cards; null while nobody is signed in. */
export function useAppDecisionCards(): {
  store: DecisionStackStore | null;
  stack: DecisionStackSnapshot | null;
} {
  const store = useContext(CardsContext);
  return { store, stack: useDecisionStack(store) };
}

/** What waits on the person, in the inbox and in their stack of cards. */
export function useInboxAttention(): number {
  const { stack } = useAppDecisionCards();
  return nativeInboxAttentionCount(useAppInbox().data) + decisionCardsNeedingYou(stack);
}
