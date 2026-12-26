import {
  NativeDecisionDeck,
  type NativeDecisionDeckProps,
} from "@opengeni/react-native/decision-cards";
import { renderDecisionCardHtml } from "@opengeni/react-native/decision-cards/html";
import { createWebMarkdownRenderer } from "@opengeni/react-native/timeline/markdown";
import { useOpenGeniText } from "@opengeni/react/messages";
import type { DecisionCard } from "@opengeni/sdk";
import * as Haptics from "expo-haptics";
import { useIsFocused } from "expo-router";
import { useCallback, useMemo } from "react";
import { useAccount } from "@/account";
import { useAiConsent } from "@/ai-consent";
import { aiConsentForCards } from "@/ai-consent-cards";
import { openLinkFromApp } from "@/app-link-registry";
import { copyText } from "@/clipboard";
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

/** The stack as this app shows it, in the inbox and over a chat. */
export function AppDecisionDeck(
  props: Pick<
    NativeDecisionDeckProps,
    | "above"
    | "also"
    | "chat"
    | "keyboardBottomOffset"
    | "leading"
    | "moreWaiting"
    | "onOpenChat"
    | "store"
  >,
) {
  const t = useOpenGeniText();
  const { account, client, workspaceId, workspaces } = useAccount();
  const workspaceName = useCallback(
    (id: string) => workspaces.find((each) => each.id === id)?.name ?? null,
    [workspaces],
  );
  const focused = useIsFocused();
  const consent = useAiConsent();
  const permission = useMemo(() => aiConsentForCards(consent), [consent]);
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
    <NativeDecisionDeck
      {...props}
      client={client}
      subjectId={account?.subjectId ?? ""}
      markdownFor={markdownFor}
      renderHtml={renderDecisionCardHtml}
      workspaceName={workspaceName}
      useVoice={useComposerVoice}
      onCopy={onCopy}
      focused={focused}
      permission={permission}
      onFeedback={(event) => void FEEDBACK[event]().catch(() => undefined)}
    />
  );
}
