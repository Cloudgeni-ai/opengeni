// A way for the host's own components drawn inside a conversation (a tool
// renderer, a link card, a custom message part) to start a turn with their own
// text and hidden model context, without touching the person's draft or the
// host's `sendExtras`. Renderer-neutral: the web and React Native screens
// provide the same function from their composer.
import { createContext, createElement, useContext, type ReactNode } from "react";
import type { ComposerSendOptions } from "../hooks/use-composer/types";

/**
 * Send `text` as the person's next message, like the composer's Send.
 * `options.modelContext` goes with this message only and is frozen into it,
 * so a retry sends the same bytes. Resolves `false` when nothing was sent
 * (empty text, or the chat cannot take a message right now).
 */
export type ConversationSend = (text: string, options?: ComposerSendOptions) => Promise<boolean>;

const ConversationSendContext = createContext<ConversationSend | undefined>(undefined);

/**
 * Lets components in this subtree send messages. `SessionConversation` and
 * React Native's `NativeSessionScreen` provide it from their composer; a host
 * with its own `MessageTimeline` passes its composer's `send`. Pass
 * `undefined` while the chat is read-only.
 */
export function ConversationSendProvider({
  send,
  children,
}: {
  send: ConversationSend | undefined;
  children?: ReactNode;
}) {
  return createElement(ConversationSendContext.Provider, { value: send }, children);
}

/**
 * The conversation's send for a host component, or `undefined` outside a
 * conversation or while it cannot take a message (ended, archived, read-only).
 */
export function useConversationSend(): ConversationSend | undefined {
  return useContext(ConversationSendContext);
}
