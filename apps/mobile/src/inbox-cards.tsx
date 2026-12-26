import type { DecisionStackStore } from "@opengeni/react-native/decision-cards";
import {
  fontStyle,
  Icon,
  nativeInboxAttentionCount,
  nativeInboxHasUpdates,
  nativeInboxUrgentTitle,
  useNativeTimelineTheme,
} from "@opengeni/react-native/timeline";
import type { DecisionCard } from "@opengeni/sdk";
import { router, useIsFocused } from "expo-router";
import { useCallback, useLayoutEffect } from "react";
import { Pressable, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { appSessionPath } from "@/app-links";
import { TabCornerButton } from "@/app-tab-bar";
import { tabBarHeight } from "@/app-tabs";
import { useAskedCard } from "@/asked-card";
import { AppDecisionDeck } from "@/decision-deck";
import { useAppDecisionCards, useAppInbox } from "@/inbox-store";
import { useOverSheet } from "@/over-sheet";

/** The person's stack of decision cards, in place of the inbox's rows. */
export function InboxCards({ store }: { store: DecisionStackStore }) {
  const theme = useNativeTimelineTheme();
  const insets = useSafeAreaInsets();
  const inbox = useAppInbox().data;
  const { stack } = useAppDecisionCards();

  // A sheet starts below the status bar; there it is only to clear the round corners.
  const top = useOverSheet() ? 14 : insets.top;

  const front = useIsFocused();
  useLayoutEffect(() => {
    // One chat's cards may still be open further back, as where a link in one of
    // them was followed. They take the stack again when they are in front.
    if (front) store.leaveChat();
  }, [front, store]);
  useAskedCard(store);

  const onOpenChat = useCallback(
    (card: DecisionCard) =>
      router.push(appSessionPath(card.sessionId, card.workspaceId, card.eventSequence)),
    [],
  );

  return (
    <View style={{ flex: 1, paddingTop: top, backgroundColor: theme.colors.bg }}>
      {/* While one chat's cards are open over that chat, the stack is there and not here too. */}
      {stack?.chat ? null : (
        <AppDecisionDeck
          store={store}
          onOpenChat={onOpenChat}
          leading={<TabCornerButton />}
          above={<MoreInInbox />}
          moreWaiting={nativeInboxAttentionCount(inbox) > 0}
          also={inbox && inbox.items.length > 0 ? ALSO_IN_INBOX : undefined}
          keyboardBottomOffset={tabBarHeight(insets.bottom)}
        />
      )}
    </View>
  );
}

/** The way back to notes that were read and replies: they stay until they are dismissed. */
const ALSO_IN_INBOX = {
  label: "Also in your inbox",
  onPress: () => router.push("/inbox-more"),
};

/** What else waits or is new in the inbox; nothing shows when nothing is. */
function MoreInInbox() {
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const { data } = useAppInbox();
  const waiting = nativeInboxAttentionCount(data);
  if (waiting === 0 && !nativeInboxHasUpdates(data)) return null;
  const urgent = nativeInboxUrgentTitle(data);
  const more =
    waiting === 0
      ? null
      : waiting === 1
        ? "1 more thing needs you"
        : `${waiting} more things need you`;
  const strong = urgent !== null || waiting > 0;
  return (
    <Pressable
      accessibilityRole="button"
      onPress={() => router.push("/inbox-more")}
      style={({ pressed }) => ({
        minHeight: 44,
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        marginBottom: 10,
        paddingHorizontal: 14,
        paddingVertical: 8,
        borderRadius: 14,
        backgroundColor: pressed ? c["surface-3"] : c["surface-2"],
      })}
    >
      <Icon
        name={urgent ? "bell-ring" : "bell"}
        size={16}
        color={urgent ? c["status-waiting"] : strong ? c.fg : c["fg-muted"]}
      />
      <View style={{ flex: 1 }}>
        <Text
          numberOfLines={2}
          style={{
            ...fontStyle(theme, strong ? 500 : 400),
            fontSize: 14,
            lineHeight: 19,
            color: strong ? c.fg : c["fg-muted"],
          }}
        >
          {urgent ?? more ?? "New updates"}
        </Text>
        {urgent && more ? (
          <Text style={{ ...fontStyle(theme), fontSize: 13, lineHeight: 18, color: c["fg-muted"] }}>
            {more}
          </Text>
        ) : null}
      </View>
      <Icon name="chevron-right" size={16} color={c["fg-muted"]} />
    </Pressable>
  );
}
