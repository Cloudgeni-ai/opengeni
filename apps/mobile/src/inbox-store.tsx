import {
  decisionCardsNeedingYou,
  entriesBesideCards,
  useDecisionStack,
  useNativeDecisionStackStore,
  type DecisionStackSnapshot,
  type DecisionStackStore,
} from "@opengeni/react-native/decision-cards";
import { nativeInboxAttentionCount, useNativeInbox } from "@opengeni/react-native/timeline";
import type { InboxEntry } from "@opengeni/sdk";
import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { useAccount } from "@/account";
import { useAiConsent } from "@/ai-consent";
import { aiConsentCardsClient } from "@/ai-consent-cards";
import { noteDecisionCards, syncInboxBadge } from "@/notifications";

/*
 * One inbox for the whole app: the bar's Inbox badge and the Inbox screen read
 * the same list, so answering or dismissing a row updates the count at once,
 * and only one poller runs however many screens show the bar. The app-icon
 * badge follows the same list, whichever screen is open. The person's stack of
 * decision cards is read at the same moments and counts in both badges. A
 * question or an approval that is a card there is listed and counted once.
 */

type AppInbox = ReturnType<typeof useNativeInbox>;

const InboxContext = createContext<AppInbox | null>(null);
const CardsContext = createContext<DecisionStackStore | null>(null);

export function AppInboxProvider({ children }: { children: ReactNode }) {
  const { account, client, status, workspaceId } = useAccount();
  const subjectId = account?.subjectId ?? null;
  const consent = useAiConsent();
  const cardsClient = useMemo(() => aiConsentCardsClient(client, consent), [client, consent]);
  const cards = useNativeDecisionStackStore({
    client: cardsClient,
    subjectId: status === "ready" ? subjectId : null,
  });
  const stack = useDecisionStack(cards);
  // Only a signed-in account reads its inbox; its workspace's live stream
  // says when it changed.
  const inbox = useNativeInbox(client, {
    enabled: status === "ready",
    liveWorkspaceId: workspaceId,
    onRead: cards
      ? (hinted) => {
          const read = hinted ? cards.refresh() : cards.poll();
          // With cards on, the stack goes first: a new question is a card there,
          // and would otherwise be listed here too until the stack has it.
          return cards.getSnapshot().enabled ? read : undefined;
        }
      : undefined,
  });
  // Every read moves the app-icon badge and clears this account's delivered
  // notifications that are no longer open: on mount, coming to the
  // foreground, polls and reads a live hint triggers.
  const data = inbox.data;
  const waiting = stack?.loaded ? stack.everywhere : null;
  const requests = stack?.enabled ? stack.requestIds : null;
  const count = decisionCardsNeedingYou(stack);
  useEffect(() => {
    noteDecisionCards(
      waiting && {
        count,
        waiting: new Set(waiting.map((card) => card.id)),
        requests: requests ?? new Set(),
      },
    );
    if (status === "ready" && data) void syncInboxBadge(data, subjectId);
    // The requests come from the same read as the cards that wait.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [count, data, status, subjectId, waiting]);
  const items = data?.items;
  const besideItems = useMemo(
    () =>
      items &&
      entriesBesideCards<InboxEntry>(items, requests && { enabled: true, requestIds: requests }),
    [items, requests],
  );
  const beside = useMemo<AppInbox>(
    () =>
      !data || !besideItems || besideItems === data.items
        ? inbox
        : { ...inbox, data: { ...data, items: [...besideItems] } },
    [besideItems, data, inbox],
  );
  return (
    <CardsContext.Provider value={cards}>
      <InboxContext.Provider value={beside}>{children}</InboxContext.Provider>
    </CardsContext.Provider>
  );
}

/** The inbox, without what is a card in the person's stack. */
export function useAppInbox(): AppInbox {
  const inbox = useContext(InboxContext);
  if (!inbox) throw new Error("useAppInbox needs AppInboxProvider");
  return inbox;
}

/** Whether the Inbox is the person's stack of cards; changes only when that does. */
export function useDecisionCardsOn(): boolean {
  const store = useContext(CardsContext);
  return useSyncExternalStore(
    store?.subscribe ?? never,
    () => store?.getSnapshot().enabled ?? false,
  );
}

const never = () => () => undefined;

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
