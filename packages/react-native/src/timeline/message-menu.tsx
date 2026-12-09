import { useOpenGeniText } from "@opengeni/react/messages";
import { createContext, useContext, useId, type ReactNode } from "react";
import * as ReactNative from "react-native";
import { hasMessageMenu, MessageMenuSurface, type MessageMenuAction } from "./message-menu-surface";
import { useNativeTimelineMessages } from "./messages";

const SelectableText = createContext(true);

export function useMessageTextSelectable(): boolean {
  return useContext(SelectableText);
}

export function MessageMenu({
  text,
  onCopy,
  children,
}: {
  text: string;
  onCopy?: ((text: string) => void) | undefined;
  children: ReactNode;
}) {
  const id = useId();
  const t = useOpenGeniText();
  const messages = useNativeTimelineMessages();
  if (!text.trim() || !hasMessageMenu()) return <>{children}</>;
  function onAction(action: MessageMenuAction) {
    if (action === "copy") onCopy?.(text);
    if (action === "share") void ReactNative.Share.share({ message: text }).catch(() => undefined);
    // Select is handled by the platform, against the paragraph that was pressed.
  }
  return (
    <MessageMenuSurface
      targetId={`og-message-menu:${id}`}
      labels={{
        copy: messages.copyMessage,
        select: t("native.timeline.messages.selectMessageText"),
        share: t("native.timeline.messages.shareMessage"),
      }}
      onAction={onAction}
    >
      <SelectableText.Provider value={false}>{children}</SelectableText.Provider>
    </MessageMenuSurface>
  );
}
