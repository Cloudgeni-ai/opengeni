// The first message of a new chat, shown the moment the person presses Send
// and drawn the way the chat page will draw it: the message at the top of the
// conversation and the composer at the bottom. The new-chat page shows this
// while the chat is being created, then opens the chat. A refused create
// brings the new-chat form back with the message still in it.
//
// The new-chat page loads this module lazily, so keep its imports to the
// timeline: anything else here joins that page's bundle graph.
import type { ReactNode } from "react";
import type { ResourceRef } from "@opengeni/sdk";

import { MessageTimeline } from "../../../session-ui";
import type { TimelineItem } from "../../../timeline";
import { PENDING_FIRST_MESSAGE_ID } from "../../../timeline/own-send";

/**
 * What the chat's composer says before its first reply: the chat page's
 * `chatComposerPlaceholder` for a running chat (a test keeps the two equal).
 */
export const PENDING_FIRST_MESSAGE_PLACEHOLDER = "Send a follow-up…";

export type PendingFirstMessage = {
  text: string;
  resources: ResourceRef[];
  sentAt: string;
};

/** The one timeline row a pending first message shows. */
export function pendingFirstMessageItems(message: PendingFirstMessage): TimelineItem[] {
  return [
    {
      kind: "user-message",
      id: PENDING_FIRST_MESSAGE_ID,
      text: message.text,
      resources: message.resources,
      tools: [],
      occurredAt: message.sentAt,
    },
  ];
}

export function PendingFirstMessageView({
  message,
  renderComposer,
}: {
  message: PendingFirstMessage;
  /** The chat's composer, inert until the chat opens, with the chat's placeholder. */
  renderComposer: (placeholder: string) => ReactNode;
}) {
  return (
    <div
      data-og-pending-first-message=""
      aria-busy="true"
      className="flex min-h-0 w-full min-w-0 flex-1 flex-col overflow-hidden"
    >
      <div data-testid="session-timeline" className="min-h-0 min-w-0 flex-1">
        <MessageTimeline className="h-full" items={pendingFirstMessageItems(message)} />
      </div>
      <div className="shrink-0 px-4 pb-4 sm:px-6">
        <div className="mx-auto w-full max-w-3xl">
          {renderComposer(PENDING_FIRST_MESSAGE_PLACEHOLDER)}
        </div>
      </div>
    </div>
  );
}
