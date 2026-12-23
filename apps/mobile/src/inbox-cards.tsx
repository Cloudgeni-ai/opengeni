import {
  NativeDecisionDeck,
  type DecisionStackSnapshot,
  type DecisionStackStore,
} from "@opengeni/react-native/decision-cards";
import {
  fontStyle,
  Icon,
  nativeInboxAttentionCount,
  nativeInboxHasUpdates,
  useNativeTimelineTheme,
} from "@opengeni/react-native/timeline";
import { createWebMarkdownRenderer } from "@opengeni/react-native/timeline/markdown";
import { useOpenGeniText } from "@opengeni/react/messages";
import type { DecisionCard } from "@opengeni/sdk";
import * as Haptics from "expo-haptics";
import { router, useIsFocused, useLocalSearchParams } from "expo-router";
import { useCallback, useEffect, useMemo, useRef } from "react";
import { Pressable, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useAccount } from "@/account";
import { openLinkFromApp } from "@/app-link-registry";
import { appSessionPath } from "@/app-links";
import { ChatsMenuButton } from "@/app-tab-bar";
import { tabBarHeight } from "@/app-tabs";
import { copyText } from "@/clipboard";
import { useAppInbox } from "@/inbox-store";
import { openChatLink } from "@/open-chat-link";
import { useComposerVoice } from "@/voice";

type MarkdownRenderer = ReturnType<typeof createWebMarkdownRenderer>;

const FEEDBACK = {
  ready: () => Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light),
  answered: () => Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium),
  undone: () => Haptics.selectionAsync(),
  picked: () => Haptics.selectionAsync(),
};

/** The person's stack of decision cards, in place of the inbox's rows. */
export function InboxCards(props: { store: DecisionStackStore; stack: DecisionStackSnapshot }) {
  const { store, stack } = props;
  const t = useOpenGeniText();
  const theme = useNativeTimelineTheme();
  const insets = useSafeAreaInsets();
  const { account, client, workspaceId } = useAccount();
  const focused = useIsFocused();

  // A tapped notification names its card: bring it on screen once it is read.
  const { card: asked } = useLocalSearchParams<{ card?: string }>();
  const shownFor = useRef<string | null>(null);
  useEffect(() => {
    if (!asked || shownFor.current === asked) return;
    if (!stack.waiting.some((card) => card.id === asked)) return;
    shownFor.current = asked;
    store.show(asked);
  }, [asked, stack.waiting, store]);

  const onOpenChat = useCallback(
    (card: DecisionCard) =>
      router.push(appSessionPath(card.sessionId, card.workspaceId, card.eventSequence)),
    [],
  );
  const moreWaiting = nativeInboxAttentionCount(useAppInbox().data) > 0;
  const webBaseUrl = account?.baseUrl ?? null;
  // One renderer per chat, so a card's text is not laid out again as it moves.
  const markdownFor = useMemo(() => {
    const renderers = new Map<string, MarkdownRenderer>();
    return (card: DecisionCard) => {
      const known = renderers.get(card.sessionId);
      if (known) return known;
      const renderer = createWebMarkdownRenderer({
        onLinkPress: (url) => {
          openLinkFromApp(url);
          return false;
        },
        onCopy: (text) => void copyText(text),
        onOpenGeniLink: (target) =>
          openChatLink(target, {
            client,
            workspaceId: card.workspaceId,
            sessionId: card.sessionId,
            appWorkspaceId: workspaceId,
            webBaseUrl,
            failedTitle: t("markdown.openArtifact"),
          }),
      });
      renderers.set(card.sessionId, renderer);
      return renderer;
    };
  }, [client, t, webBaseUrl, workspaceId]);

  return (
    <View style={{ flex: 1, paddingTop: insets.top, backgroundColor: theme.colors.bg }}>
      <NativeDecisionDeck
        store={store}
        client={client}
        subjectId={account?.subjectId ?? ""}
        markdownFor={markdownFor}
        onOpenChat={onOpenChat}
        useVoice={useComposerVoice}
        leading={<ChatsMenuButton />}
        above={<MoreInInbox />}
        moreWaiting={moreWaiting}
        keyboardBottomOffset={tabBarHeight(insets.bottom)}
        focused={focused}
        onFeedback={(event) => void FEEDBACK[event]().catch(() => undefined)}
      />
    </View>
  );
}

/** Approvals, questions and notes that are not cards; nothing shows when there are none. */
function MoreInInbox() {
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const { data } = useAppInbox();
  const waiting = nativeInboxAttentionCount(data);
  if (waiting === 0 && !nativeInboxHasUpdates(data)) return null;
  const label =
    waiting === 0
      ? "New updates"
      : waiting === 1
        ? "1 approval or question is waiting"
        : `${waiting} approvals and questions are waiting`;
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
        name={waiting > 0 ? "shield-check" : "bell"}
        size={16}
        color={waiting > 0 ? c.fg : c["fg-muted"]}
      />
      <Text
        style={{
          ...fontStyle(theme, waiting > 0 ? 500 : 400),
          flex: 1,
          fontSize: 14,
          lineHeight: 19,
          color: waiting > 0 ? c.fg : c["fg-muted"],
        }}
      >
        {label}
      </Text>
      <Icon name="chevron-right" size={16} color={c["fg-muted"]} />
    </Pressable>
  );
}
