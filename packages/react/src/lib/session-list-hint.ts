import type { WorkspaceSessionListEvent } from "@opengeni/sdk";

/**
 * `next`, also naming the chats of `pending`, a hint nobody has acted on yet.
 * A change either of them couldn't name stays one that can't be named.
 */
export function withPendingSessionListHint(
  pending: WorkspaceSessionListEvent | null,
  next: WorkspaceSessionListEvent,
): WorkspaceSessionListEvent {
  if (!pending || !next.available || pending.workspaceId !== next.workspaceId) return next;
  const siteSessionIds = [
    ...new Set([...(pending.siteSessionIds ?? []), ...(next.siteSessionIds ?? [])]),
  ];
  return {
    ...next,
    sessionIds:
      pending.sessionIds && next.sessionIds
        ? [...new Set([...pending.sessionIds, ...next.sessionIds])]
        : null,
    ...(siteSessionIds.length > 0 ? { siteSessionIds } : {}),
  };
}
