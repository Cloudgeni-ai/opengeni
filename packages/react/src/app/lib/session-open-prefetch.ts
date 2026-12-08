import type { ChatClient } from "@opengeni/sdk";
import { useMemo } from "react";
import type { PointerEvent } from "react";
import type { EmbeddedSessionClientLike } from "../../client";
import { prefetchSessionDetail } from "../../lib/session-detail-read";
import { useOpenGeniText, type OpenGeniText } from "../../messages/runtime";

type SessionEventsModule = typeof import("../../hooks/use-session-events");
// Kept once loaded, so a press reads ahead synchronously, before its click
// opens the chat (an import() resolves only after the click's render).
let sessionEventsModule: SessionEventsModule | null = null;

/**
 * Opening a chat reads its detail and its newest conversation window before
 * anything shows. When a mouse rests on a chat's link (or a finger or button
 * goes down on it), both reads start right away, so the chat usually has its
 * content by the time the click lands. The chat takes each read once, within
 * a few seconds, instead of starting it again (see session-detail-read and
 * use-session-events); nothing is kept longer, and a read that failed is read
 * again by the open as usual.
 */
export function prefetchSessionOpen(
  t: OpenGeniText,
  client: EmbeddedSessionClientLike<ChatClient>,
  workspaceId: string,
  sessionId: string,
): void {
  prefetchSessionDetail(client, workspaceId, sessionId);
  if (sessionEventsModule) {
    sessionEventsModule.prefetchLatestSessionWindow(t, client, workspaceId, sessionId);
    return;
  }
  // The conversation hooks load with the chat page; this also warms them.
  void import("../../hooks/use-session-events")
    .then((module) => {
      sessionEventsModule = module;
      module.prefetchLatestSessionWindow(t, client, workspaceId, sessionId);
    })
    .catch(() => {});
}

/** How long a mouse rests on a link before its chat is read ahead. */
export const SESSION_OPEN_HOVER_INTENT_MS = 60;

let pendingHover: { key: string; timer: ReturnType<typeof setTimeout> } | null = null;

function cancelPendingHover(key?: string): void {
  if (!pendingHover || (key !== undefined && pendingHover.key !== key)) return;
  clearTimeout(pendingHover.timer);
  pendingHover = null;
}

type SessionOpenPrefetchProps = {
  onPointerEnter?: (event: PointerEvent<HTMLElement>) => void;
  onPointerLeave?: () => void;
  onPointerDown?: (event: PointerEvent<HTMLElement>) => void;
  onPointerUp?: (event: PointerEvent<HTMLElement>) => void;
};

/**
 * Pointer handlers for a link that opens `sessionId`. A mouse passing over the
 * list reads nothing; one that rests on a link for SESSION_OPEN_HOVER_INTENT_MS
 * starts the reads, and a press starts them at once. A finger starts them when
 * it lifts on the link, so scrolling the list reads nothing (a scroll cancels
 * the pointer before it lifts). Off when `enabled` is false (the chat is
 * already open, or the link opens something else).
 */
export function useSessionOpenPrefetch(
  client: EmbeddedSessionClientLike<ChatClient>,
  workspaceId: string,
  sessionId: string,
  enabled: boolean,
): SessionOpenPrefetchProps {
  const t = useOpenGeniText();
  return useMemo(() => {
    if (!enabled) return {};
    const key = `${workspaceId}\u0000${sessionId}`;
    const start = () => prefetchSessionOpen(t, client, workspaceId, sessionId);
    return {
      onPointerEnter: (event) => {
        if (event.pointerType !== "mouse") return;
        cancelPendingHover();
        const timer = setTimeout(() => {
          if (pendingHover?.timer === timer) pendingHover = null;
          start();
        }, SESSION_OPEN_HOVER_INTENT_MS);
        pendingHover = { key, timer };
      },
      onPointerLeave: () => cancelPendingHover(key),
      onPointerDown: (event) => {
        cancelPendingHover(key);
        if (event.pointerType !== "touch") start();
      },
      onPointerUp: (event) => {
        if (event.pointerType === "touch") start();
      },
    };
  }, [client, enabled, sessionId, t, workspaceId]);
}
