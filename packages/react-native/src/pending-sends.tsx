import type { ChatClient } from "@opengeni/sdk";
import {
  listPendingComposerSendTargets,
  subscribeComposerSends,
  useComposer,
  type PendingComposerSendTarget,
} from "@opengeni/react/session";
import { useEffect, useLayoutEffect, useState } from "react";
import { nativeEnvironmentInstalledFor, useOpenGeniReactNativeEnvironment } from "./environment";

/* ----------------------------------------------------------------------------
   Messages written without a connection wait on the device (the composer's
   `offlineSendQueue`) and go out, once and in order, when it is back. An open
   chat's own composer sends them; `OpenGeniNativePendingSends` sends those of
   every other chat, also after the app restarts, through the same composer
   with no screen.
   -------------------------------------------------------------------------- */

const openChats = new Map<string, number>();
const openChatListeners = new Set<() => void>();

function chatKey(workspaceId: string, sessionId: string): string {
  return `${workspaceId}\u0000${sessionId}`;
}

function notifyOpenChats(): void {
  for (const listener of [...openChatListeners]) listener();
}

/**
 * Mark a chat as open on screen while the calling component is mounted: its
 * own composer sends its unsent messages, so the background sender leaves it.
 */
export function useNativeOpenChat(workspaceId: string, sessionId: string | null | undefined): void {
  // Before the screen's composer starts sending, so the two never overlap
  // for long.
  useLayoutEffect(() => {
    if (!sessionId) return;
    const key = chatKey(workspaceId, sessionId);
    openChats.set(key, (openChats.get(key) ?? 0) + 1);
    notifyOpenChats();
    return () => {
      const left = (openChats.get(key) ?? 1) - 1;
      if (left > 0) openChats.set(key, left);
      else openChats.delete(key);
      notifyOpenChats();
    };
  }, [sessionId, workspaceId]);
}

function backgroundTargets(): PendingComposerSendTarget[] {
  return listPendingComposerSendTargets().filter(
    (target) => !openChats.has(chatKey(target.workspaceId, target.sessionId)),
  );
}

function sameTargets(
  left: readonly PendingComposerSendTarget[],
  right: readonly PendingComposerSendTarget[],
): boolean {
  return (
    left.length === right.length &&
    left.every(
      (target, index) =>
        target.workspaceId === right[index]?.workspaceId &&
        target.sessionId === right[index]?.sessionId,
    )
  );
}

export type OpenGeniNativePendingSendsProps = {
  /** The signed-in account's client; the unsent messages are this account's. */
  client: ChatClient;
  /**
   * A message sent here, with its chat closed, was refused: it and the ones
   * behind it wait in that chat for Retry or Remove. Tell the person, for
   * example with a local notification that opens the chat.
   */
  onSendFailed?: ((target: PendingComposerSendTarget) => void) | undefined;
};

/**
 * Sends the messages kept on this device for chats that no screen has open.
 * Mount it once per signed-in account inside `OpenGeniReactNativeProvider`,
 * keyed by the account, so it reads that account's storage. Renders nothing.
 */
export function OpenGeniNativePendingSends({
  client,
  onSendFailed,
}: OpenGeniNativePendingSendsProps) {
  const { adapters } = useOpenGeniReactNativeEnvironment();
  const [targets, setTargets] = useState<PendingComposerSendTarget[]>([]);
  // Read after the provider has installed this account's storage, and never
  // from another account's.
  useEffect(() => {
    const read = () => {
      const next = nativeEnvironmentInstalledFor(adapters) ? backgroundTargets() : [];
      setTargets((current) => (sameTargets(current, next) ? current : next));
    };
    read();
    const stopSends = subscribeComposerSends(read);
    openChatListeners.add(read);
    return () => {
      stopSends();
      openChatListeners.delete(read);
    };
  }, [adapters]);
  return (
    <>
      {targets.map((target) => (
        <PendingChatSender
          key={chatKey(target.workspaceId, target.sessionId)}
          client={client}
          workspaceId={target.workspaceId}
          sessionId={target.sessionId}
          onSendFailed={onSendFailed}
        />
      ))}
    </>
  );
}

function PendingChatSender({
  client,
  workspaceId,
  sessionId,
  onSendFailed,
}: {
  client: ChatClient;
  workspaceId: string;
  sessionId: string;
  onSendFailed: ((target: PendingComposerSendTarget) => void) | undefined;
}) {
  useComposer(sessionId, {
    client,
    workspaceId,
    offlineSendQueue: true,
    onDeliveryError: (_error, _input, delivery) => {
      if (delivery === "send") onSendFailed?.({ workspaceId, sessionId });
    },
  });
  return null;
}
