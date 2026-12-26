import { useNativeTimelineTheme } from "@opengeni/react-native/timeline";
import type { DecisionStackStore } from "@opengeni/react-native/decision-cards";
import type { DecisionCard } from "@opengeni/sdk";
import { router, useIsFocused, useLocalSearchParams, useNavigation } from "expo-router";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { appSessionPath } from "@/app-links";
import { AppDecisionDeck } from "@/decision-deck";
import { useAppDecisionCards } from "@/inbox-store";
import { AppThemeProvider } from "@/theme";

/**
 * The cards that wait in one chat and the chats below it, over that chat: the
 * same stack as the Inbox. The chat stays as it was underneath.
 */
export default function SessionCardsScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { store } = useAppDecisionCards();
  return (
    <AppThemeProvider>
      {store && id ? <SessionCards key={id} store={store} sessionId={id} /> : <Closes />}
    </AppThemeProvider>
  );
}

/** Closes this screen and no other, whatever has come on top of it. */
function useCloseThis(): () => void {
  const navigation = useNavigation();
  return useCallback(() => {
    if (!navigation.canGoBack()) return;
    // Without a target it is the screen in front that goes.
    navigation.dispatch((state: { key: string }) => ({ type: "GO_BACK", target: state.key }));
  }, [navigation]);
}

/** There is nothing to show, as after signing out. */
function Closes() {
  const close = useCloseThis();
  useEffect(close, [close]);
  return null;
}

function SessionCards({ sessionId, store }: { sessionId: string; store: DecisionStackStore }) {
  const theme = useNativeTimelineTheme();
  const insets = useSafeAreaInsets();
  const { stack } = useAppDecisionCards();
  const close = useCloseThis();
  const front = useIsFocused();
  // Once: their press and the last answer going out can come together, and a
  // second step back would leave the chat too.
  const left = useRef(false);
  const leave = useCallback((go: () => void) => {
    if (left.current) return;
    left.current = true;
    go();
  }, []);
  useLayoutEffect(() => {
    // Whichever screen is in front has the stack: another chat's cards may have
    // had it in between, or the Inbox.
    if (front) store.enterChat(sessionId);
  }, [front, sessionId, store]);
  useLayoutEffect(() => () => store.leaveChat(sessionId), [sessionId, store]);
  const here = stack?.chat === sessionId;
  const was = useRef(false);
  useEffect(() => {
    // A card from another chat was asked for: it is in the Inbox.
    if (front && was.current && !here) leave(close);
    was.current = front && here;
  }, [close, front, here, leave]);
  const chat = useMemo(() => ({ onClose: () => leave(close) }), [close, leave]);
  const onOpenChat = useCallback(
    (card: DecisionCard) =>
      leave(
        card.sessionId === sessionId
          ? close
          : () =>
              router.replace(appSessionPath(card.sessionId, card.workspaceId, card.eventSequence)),
      ),
    [close, leave, sessionId],
  );
  return (
    <View
      style={{
        flex: 1,
        // Clear of the sheet's round corners.
        paddingTop: 14,
        paddingBottom: insets.bottom,
        backgroundColor: theme.colors.bg,
      }}
    >
      {here ? (
        <AppDecisionDeck
          store={store}
          onOpenChat={onOpenChat}
          chat={chat}
          keyboardBottomOffset={insets.bottom}
        />
      ) : null}
    </View>
  );
}
