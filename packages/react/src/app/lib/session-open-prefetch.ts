import type { ChatClient } from "@opengeni/sdk";
import { useMemo } from "react";
import type { PointerEvent } from "react";
import type { EmbeddedSessionClientLike } from "../../client";
import { prefetchSessionDetail } from "../../lib/session-detail-read";
import { useOpenGeniText, type OpenGeniText } from "../../messages/runtime";

// The window read lives with the chat page's conversation hooks. It loads
// through the chat page's own module, so reading ahead also warms the page and
// adds no code split of its own.
type SessionPageModule = typeof import("../routes/session");
// Kept once loaded, so a press reads ahead synchronously, before its click
// opens the chat (an import() resolves only after the click's render).
let sessionPageModule: SessionPageModule | null = null;

/**
 * Opening a chat reads its detail and its newest conversation window before
 * anything shows. When a mouse rests on a chat's link (or a finger or button
 * goes down on it), both reads start right away, so the chat usually has its
 * content by the time the click lands. The chat takes each read once, within
 * a few seconds, instead of starting it again (see session-detail-read and
 * use-session-events); nothing is kept longer, and a read that failed or was
 * cancelled is read again by the open as usual.
 */
export function prefetchSessionOpen(
  t: OpenGeniText,
  client: EmbeddedSessionClientLike<ChatClient>,
  workspaceId: string,
  sessionId: string,
  signal?: AbortSignal,
): void {
  const options = { signal };
  prefetchSessionDetail(client, workspaceId, sessionId, options);
  if (sessionPageModule) {
    sessionPageModule.prefetchLatestSessionWindow(t, client, workspaceId, sessionId, options);
    return;
  }
  void import("../routes/session")
    .then((module) => {
      sessionPageModule = module;
      module.prefetchLatestSessionWindow(t, client, workspaceId, sessionId, options);
    })
    .catch(() => {});
}

/** How long a mouse rests on a link before its chat is read ahead. */
export const SESSION_OPEN_HOVER_INTENT_MS = 100;

let pendingHover: { key: string; timer: ReturnType<typeof setTimeout> } | null = null;
// The reads the last resting mouse started. Resting on another link cancels
// them, so a slow pass down the list keeps at most one chat's reads going.
let hoverReads: { key: string; controller: AbortController } | null = null;

function cancelPendingHover(key?: string): void {
  if (!pendingHover || (key !== undefined && pendingHover.key !== key)) return;
  clearTimeout(pendingHover.timer);
  pendingHover = null;
}

function startHoverReads(key: string, start: (signal?: AbortSignal) => void): void {
  if (hoverReads?.key === key) return;
  hoverReads?.controller.abort();
  const controller = new AbortController();
  hoverReads = { key, controller };
  start(controller.signal);
}

/** A press keeps the chat's reads: the open is about to take them. */
function keepHoverReads(key: string): void {
  if (hoverReads?.key === key) hoverReads = null;
}

/**
 * The chat page opened this chat: the reads a resting mouse started for it
 * are its own now, so resting on another link must not cancel them. This
 * covers opens that did not press the link (Enter on the row, another link).
 */
export function keepSessionOpenReads(workspaceId: string, sessionId: string): void {
  keepHoverReads(`${workspaceId}\u0000${sessionId}`);
}

/** A plain primary press that will open the link in this page. */
function opensHere(event: PointerEvent<HTMLElement>): boolean {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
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
 * starts the reads, and resting on another link cancels them. A plain primary
 * press starts them at once (a right-click, or a click that opens a new tab,
 * reads nothing). A finger starts them when it lifts on the link, so
 * scrolling the list reads nothing (a scroll cancels the pointer before it
 * lifts). Off when `enabled` is false (the chat is already open, or the link
 * opens something else).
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
    const start = (signal?: AbortSignal) =>
      prefetchSessionOpen(t, client, workspaceId, sessionId, signal);
    return {
      onPointerEnter: (event) => {
        if (event.pointerType !== "mouse") return;
        cancelPendingHover();
        const timer = setTimeout(() => {
          if (pendingHover?.timer === timer) pendingHover = null;
          startHoverReads(key, start);
        }, SESSION_OPEN_HOVER_INTENT_MS);
        pendingHover = { key, timer };
      },
      onPointerLeave: () => cancelPendingHover(key),
      onPointerDown: (event) => {
        cancelPendingHover(key);
        if (event.pointerType === "touch" || !opensHere(event)) return;
        keepHoverReads(key);
        start();
      },
      onPointerUp: (event) => {
        if (event.pointerType !== "touch" || !opensHere(event)) return;
        keepHoverReads(key);
        start();
      },
    };
  }, [client, enabled, sessionId, t, workspaceId]);
}
