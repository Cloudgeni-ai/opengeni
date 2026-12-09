import type { SessionEvent } from "@opengeni/sdk";
import { useState } from "react";

/** Only the exact durable prompt can retire its optimistic creation handoff. */
export function creationHandoffReconciled(
  handoff: { session: { id: string; workspaceId: string }; clientEventId: string } | null,
  events: readonly SessionEvent[],
): boolean {
  return (
    !!handoff &&
    events.some(
      (event) =>
        event.type === "user.message" &&
        event.sessionId === handoff.session.id &&
        event.workspaceId === handoff.session.workspaceId &&
        event.clientEventId === handoff.clientEventId,
    )
  );
}

/**
 * The session a creation handoff carried, kept for this chat after the app
 * retires the handoff (its prompt reached the event feed) and until the chat's
 * own detail read answers. Without it the page has no session in between and
 * falls back to loading, so the first message disappears for a moment.
 */
export function useCreationHandoffSeed<S extends { id: string }>(
  sessionId: string,
  handoffSession: S | null | undefined,
  answered = false,
): S | null {
  const [retained, setRetained] = useState<S | null>(null);
  const current = handoffSession?.id === sessionId ? handoffSession : null;
  if (current && retained !== current) setRetained(current);
  // Once the chat's own read has answered, or the page shows another chat,
  // the creation snapshot is spent: coming back must never show it again.
  else if (!current && retained && (answered || retained.id !== sessionId)) setRetained(null);
  return current ?? (retained?.id === sessionId && !answered ? retained : null);
}
