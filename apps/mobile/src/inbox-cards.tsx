import { NativeDecisionDeck, type DecisionStackStore } from "@opengeni/react-native/decision-cards";
import { renderDecisionCardHtml } from "@opengeni/react-native/decision-cards/html";
import {
  fontStyle,
  Icon,
  nativeInboxAttentionCount,
  nativeInboxHasUpdates,
  nativeInboxUrgentTitle,
  useNativeTimelineTheme,
} from "@opengeni/react-native/timeline";
import { createWebMarkdownRenderer } from "@opengeni/react-native/timeline/markdown";
import { useOpenGeniText } from "@opengeni/react/messages";
import type { DecisionCard } from "@opengeni/sdk";
import * as Haptics from "expo-haptics";
import { router, useIsFocused } from "expo-router";
import { useCallback, useMemo } from "react";
import { Pressable, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useAccount } from "@/account";
import { useAiConsent } from "@/ai-consent";
import { aiConsentForCards } from "@/ai-consent-cards";
import { openLinkFromApp } from "@/app-link-registry";
import { appSessionPath } from "@/app-links";
import { ChatsMenuButton } from "@/app-tab-bar";
import { tabBarHeight } from "@/app-tabs";
import { useAskedCard } from "@/asked-card";
import { copyText } from "@/clipboard";
import { useAppInbox } from "@/inbox-store";
import { openChatLink } from "@/open-chat-link";
import { useComposerVoice } from "@/voice";

const onCopy = (text: string) => void copyText(text);

type MarkdownRenderer = ReturnType<typeof createWebMarkdownRenderer>;

const FEEDBACK = {
  ready: () => Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light),
  answered: () => Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium),
  undone: () => Haptics.selectionAsync(),
  picked: () => Haptics.selectionAsync(),
};

/** The person's stack of decision cards, in place of the inbox's rows. */
export function InboxCards({ store }: { store: DecisionStackStore }) {
  const t = useOpenGeniText();
  const theme = useNativeTimelineTheme();
  const insets = useSafeAreaInsets();
  const { account, client, workspaceId, workspaces } = useAccount();
  const workspaceName = useCallback(
    (id: string) => workspaces.find((each) => each.id === id)?.name ?? null,
    [workspaces],
  );
  const focused = useIsFocused();
  const consent = useAiConsent();
  const permission = useMemo(() => aiConsentForCards(consent), [consent]);

  useAskedCard(store);

  const onOpenChat = useCallback(
    (card: DecisionCard) =>
      router.push(appSessionPath(card.sessionId, card.workspaceId, card.eventSequence)),
    [],
  );
  const inbox = useAppInbox().data;
  const moreWaiting = nativeInboxAttentionCount(inbox) > 0;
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
        renderHtml={renderDecisionCardHtml}
        workspaceName={workspaceName}
        onOpenChat={onOpenChat}
        useVoice={useComposerVoice}
        onCopy={onCopy}
        leading={<ChatsMenuButton />}
        above={<MoreInInbox />}
        moreWaiting={moreWaiting}
        also={inbox && inbox.items.length > 0 ? ALSO_IN_INBOX : undefined}
        keyboardBottomOffset={tabBarHeight(insets.bottom)}
        focused={focused}
        permission={permission}
        onFeedback={(event) => void FEEDBACK[event]().catch(() => undefined)}
      />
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
