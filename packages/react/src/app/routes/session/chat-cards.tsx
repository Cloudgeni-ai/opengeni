// The person's decision cards in a chat: the chip that says how many wait there
// or in the chats below it, and the stack with those alone, over the chat.
import { LoaderCircleIcon } from "lucide-react";
import {
  lazy,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
  type RefObject,
} from "react";

import { LazyPart } from "../../../components/lazy-part";
import type { SessionChromeWaitingCards } from "../../../components/session-chrome/types";
import type { DecisionStackStore } from "../../../decision-cards-model";
import { useOpenGeniText } from "../../../messages";
import { DecisionCardLinkProvider } from "../../../timeline/decision-card-link";
import { Dialog, DialogContent, DialogTitle } from "../../../ui/dialog";
import { useAppContext } from "../../app-context";
import { useCardsWaitingInChat, useDecisionCards, useFollowedDecisionCards } from "../../lib/inbox";
import { useLocation, useNavigate } from "../../lib/navigation";
import { useSessionUiFeature } from "../../lib/session-ui-features";

const loadDeck = () => import("../../components/decision-cards/deck");
const DecisionDeck = lazy(async () => ({ default: (await loadDeck()).DecisionDeck }));
const nothing = () => undefined;

/** Where the chat says it posted a card, a way to that card while it waits. */
export function WaitingCardLinks(props: { workspaceId: string; children: ReactNode }) {
  const { workspaceId } = props;
  const navigate = useNavigate();
  // This keeps the stack up to date for all of the chat.
  const waiting = useFollowedDecisionCards(useSessionUiFeature("waitingCards")).stack?.everywhere;
  const onOpen = useCallback(
    (card: string) =>
      void navigate({
        to: "/workspaces/$workspaceId/inbox",
        params: { workspaceId },
        search: { card },
      }),
    [navigate, workspaceId],
  );
  return (
    <DecisionCardLinkProvider waiting={waiting} onOpen={onOpen}>
      {props.children}
    </DecisionCardLinkProvider>
  );
}

export type ChatCardsState = {
  /** For the chip; null while nothing waits. */
  waiting: SessionChromeWaitingCards | null;
  /** Whether everything the chat itself asks is among those cards. */
  covers: boolean;
  open: boolean;
  onClose: () => void;
};

export function useChatCards(
  sessionId: string,
  /** The questions or approvals the chat waits on somebody for, by id. */
  asked: readonly string[],
): ChatCardsState {
  const shown = useSessionUiFeature("waitingCards");
  const { count, covers } = useCardsWaitingInChat(shown ? sessionId : null, asked);
  const [openIn, setOpenIn] = useState<string | null>(null);
  const onOpen = useCallback(() => setOpenIn(sessionId), [sessionId]);
  const onClose = useCallback(() => setOpenIn(null), []);
  const some = count > 0;
  useEffect(() => {
    // So that a tap on the chip has the cards at once.
    if (some) void loadDeck().catch(nothing);
  }, [some]);
  const waiting = useMemo(() => (some ? { count, onOpen } : null), [count, onOpen, some]);
  return { waiting, covers, open: openIn === sessionId, onClose };
}

/** That chat's cards, over it. The chat stays as it was underneath. */
export function ChatCards(props: {
  sessionId: string;
  open: boolean;
  onClose: () => void;
  /** Where the keyboard goes when the chip that opened this is gone. */
  composer: RefObject<HTMLElement | null>;
}) {
  const { composer, onClose, open, sessionId } = props;
  const { store } = useDecisionCards();
  const { href } = useLocation();
  // A link in a card was followed, also to a message further up in this chat.
  const openedAt = useRef(href);
  if (!open) openedAt.current = href;
  useEffect(() => {
    if (open && href !== openedAt.current) onClose();
  }, [href, onClose, open]);
  const opener = useRef<HTMLElement | null>(null);
  const followed = (event: MouseEvent) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || !(event.target instanceof Element)) {
      return;
    }
    // To where they are already: nothing else would say that it was followed.
    if (event.target.closest("a")?.href === window.location.href) onClose();
  };

  return (
    <Dialog open={open} onOpenChange={(next) => (next ? undefined : onClose())}>
      <DialogContent
        showCloseButton={false}
        aria-describedby={undefined}
        className="flex flex-col gap-0 overflow-hidden rounded-t-[20px] border-og-border p-0 pb-0 max-sm:h-[calc(100dvh-max(20px,env(safe-area-inset-top)))] max-sm:max-h-none sm:h-[min(780px,calc(100dvh-48px))] sm:max-h-none sm:max-w-[640px] sm:rounded-[20px] sm:p-0 sm:pb-0"
        onClick={followed}
        onOpenAutoFocus={(event) => {
          const { activeElement } = document;
          opener.current = activeElement instanceof HTMLButtonElement ? activeElement : null;
          // The dialog itself, so that the stack's keys work and nothing is ringed.
          event.preventDefault();
          (event.currentTarget as HTMLElement).focus();
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (opener.current?.isConnected) return opener.current.focus({ preventScroll: true });
          // On a touch screen that would bring up the keyboard.
          if (!window.matchMedia?.("(pointer: fine)").matches) return;
          composer.current
            ?.querySelector<HTMLElement>('textarea:not([aria-hidden="true"])')
            ?.focus({ preventScroll: true });
        }}
      >
        {store ? (
          <CardsOfChat store={store} sessionId={sessionId} onClose={onClose} />
        ) : (
          <Loading />
        )}
      </DialogContent>
    </Dialog>
  );
}

function CardsOfChat(props: { store: DecisionStackStore; sessionId: string; onClose: () => void }) {
  const { onClose, sessionId, store } = props;
  const { accessContext } = useAppContext();
  const { stack } = useDecisionCards();
  // As long as the dialog is on screen, also while it closes.
  useLayoutEffect(() => {
    store.enterChat(sessionId);
    return () => store.leaveChat(sessionId);
  }, [sessionId, store]);
  const here = stack?.chat === sessionId;
  const was = useRef(false);
  useEffect(() => {
    // A card from another chat was asked for: it is in the Inbox.
    if (was.current && !here) onClose();
    was.current = here;
  }, [here, onClose]);
  const chat = useMemo(() => ({ onClose }), [onClose]);
  if (!here || !accessContext) return <Loading />;
  return (
    <LazyPart fallback={<Loading />}>
      <DecisionDeck store={store} subjectId={accessContext.subjectId} chat={chat} />
    </LazyPart>
  );
}

function Loading() {
  const t = useOpenGeniText();
  return (
    <div className="grid min-h-0 flex-1 place-items-center" aria-busy="true">
      <DialogTitle className="sr-only">{t("decisionCards.inThisChat")}</DialogTitle>
      <LoaderCircleIcon
        aria-hidden="true"
        className="size-5 text-og-fg-muted motion-safe:animate-og-tw-spin"
      />
    </div>
  );
}
