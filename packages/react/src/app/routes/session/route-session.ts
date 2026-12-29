import type { ChatSession } from "@opengeni/sdk";
import { useCallback, useEffect, useMemo, useRef } from "react";
import { useLiveSessionEvents } from "../../../hooks/use-live-session-events";
import {
  useGoal,
  useHumanInputRequests,
  useSession,
  useSessionEvents,
  useTurnQueue,
} from "../../../session";
import type { AppContextValue } from "../../app-context";
import { observeSessionTurnEvents } from "../../lib/analytics-observer";
import { useSessionUiFeature } from "../../lib/session-ui-features";
import { useReportSessionState } from "../../lib/app-host";
import { useSessionRouteMemory } from "../../lib/last-session-memory";
import { type NavigateFunction, useRouterState } from "../../lib/navigation";
import { activeTurnAfterEvents } from "../../lib/session-active-turn";
import {
  creationHandoffReconciled,
  useCreationHandoffSeed,
} from "../../lib/session-creation-handoff";
import { keepSessionOpenReads } from "../../lib/session-open-prefetch";
import { sessionRouteCreationHandoff } from "../../lib/session-route-placement";
import type { SessionEvent } from "../../types";

/** The open session: its events, its queue and its newest state. */
export function useRouteSession({
  workspaceId,
  sessionId,
  onEvent,
  givenCreationHandoff,
  context,
  routed,
  navigate,
}: {
  workspaceId: string;
  sessionId: string;
  onEvent: ((event: SessionEvent) => void) | undefined;
  givenCreationHandoff:
    | Readonly<{ session: ChatSession; clientEventId: string }>
    | null
    | undefined;
  context: AppContextValue;
  routed: boolean;
  navigate: NavigateFunction;
}) {
  const nameProviderBlocks = useSessionUiFeature("refusalAdvice");
  // Session record + live event log via @opengeni/react. Fresh opens load a
  // bounded tail, then stream live events with resume-by-sequence.
  const {
    events,
    timeline: eventTimeline,
    sessionStatus,
    sessionStatusSequence,
    connectionState,
    initialLoading,
    initialHistoryReady,
    hasOlder,
    loadingOlder,
    loadOlder,
    hasNewer,
    loadingNewer,
    loadNewer,
    loadingOldest,
    loadOldest,
    jumpToLatest,
    jumpToSequence,
    error: streamError,
    serviceUpdating: streamServiceUpdating,
  } = useSessionEvents(sessionId, { nameProviderBlocks });
  // Consented funnel telemetry: a session this page started reached its first
  // completed turn. Only event types are inspected.
  useEffect(() => observeSessionTurnEvents(sessionId, events), [events, sessionId]);
  useLiveSessionEvents(sessionId, events, initialHistoryReady, onEvent);
  // The dock's own reads (links, artifacts) wait for the history, or for its
  // read to fail, so a chat whose history can't load still shows them.
  const dockHistoryReady = initialHistoryReady || Boolean(streamError && !initialLoading);
  // The embedding host follows the open chat from this stream.
  // A chat in a panel beside another view isn't the page's open chat.
  useReportSessionState({ sessionId, status: sessionStatus, events, initialLoading }, routed);
  const sessionDetailReadOwner = useRef<object>({});
  const beginSessionDetailRead = useCallback(
    (startedAt?: number) =>
      context.sessionChannelProjectionAuthority.beginDetailRead(
        sessionDetailReadOwner.current,
        { id: sessionId, workspaceId },
        startedAt,
      ),
    [context.sessionChannelProjectionAuthority, sessionId, workspaceId],
  );
  const {
    session: fetchedSession,
    error: loadError,
    readRevision: sessionReadRevision,
    ownReadRevision: sessionOwnReadRevision,
    readGeneration: sessionReadGeneration,
    refresh: refreshSession,
  } = useSession(sessionId, {
    events,
    beginRead: beginSessionDetailRead,
  });
  // "Back to sessions" from Settings reopens this session (see last-session-memory).
  const restoredSessionId = useRouterState({
    select: (state) => state.location.state.restoredSessionId,
  });
  const leaveRestoredSession = useCallback(() => {
    void navigate({
      to: "/workspaces/$workspaceId/sessions",
      params: { workspaceId },
      replace: true,
    });
  }, [navigate, workspaceId]);
  const leavingRestoredSession = useSessionRouteMemory({
    subjectId: context.accessContext.subjectId,
    workspaceId,
    sessionId,
    openedSessionId: fetchedSession?.id ?? null,
    loadError,
    restoredSessionId,
    leave: leaveRestoredSession,
    enabled: routed,
  });
  useEffect(
    () => () =>
      context.sessionChannelProjectionAuthority.finishDetailReads(sessionDetailReadOwner.current),
    [context.sessionChannelProjectionAuthority, sessionId, workspaceId],
  );
  useEffect(() => {
    if (loadError) {
      context.sessionChannelProjectionAuthority.finishDetailReads(sessionDetailReadOwner.current);
    }
  }, [context.sessionChannelProjectionAuthority, loadError]);
  const creationHandoff = sessionRouteCreationHandoff({
    sessionId,
    given: givenCreationHandoff,
    app: context.sessionCreationHandoff,
    appSession: context.session,
    routed,
  });
  const pendingCreationHandoff = creationHandoffReconciled(creationHandoff, events)
    ? null
    : creationHandoff;
  // Queue + goal share the timeline's event stream — one SSE connection total.
  const queue = useTurnQueue(sessionId, { events });
  const goal = useGoal(sessionId, { events });
  const humanInput = useHumanInputRequests(sessionId, { events });
  // The handoff's session stays the seed until the detail read answers, also
  // after the app retires the handoff, unless that read failed.
  const handoffSeed = useCreationHandoffSeed(
    sessionId,
    creationHandoff?.session,
    fetchedSession?.id === sessionId,
  );
  // This chat's reads ahead are the page's now; resting on another link
  // must not cancel them.
  useEffect(() => keepSessionOpenReads(workspaceId, sessionId), [workspaceId, sessionId]);
  const sessionSeed =
    fetchedSession ?? creationHandoff?.session ?? (loadError ? null : handoffSeed);
  // The read's active turn ends with its own newer event, as the status does,
  // so Pause never stays beside "Done". A value of its own, so the session
  // below changes only when the turn does, not with every timeline update.
  const activeTurnId = useMemo(
    () =>
      sessionSeed
        ? activeTurnAfterEvents(sessionSeed.activeTurnId, sessionSeed.lastSequence, events)
        : null,
    [events, sessionSeed],
  );
  const session = useMemo(
    (): typeof sessionSeed =>
      sessionSeed
        ? {
            ...sessionSeed,
            // Old idle events must not overwrite a fresh queued/claimed detail read.
            status:
              (sessionStatusSequence ?? 0) > sessionSeed.lastSequence
                ? (sessionStatus ?? sessionSeed.status)
                : sessionSeed.status,
            activeTurnId,
            effectiveControl: queue.effectiveControl ?? sessionSeed.effectiveControl,
          }
        : null,
    [activeTurnId, queue.effectiveControl, sessionSeed, sessionStatus, sessionStatusSequence],
  );

  return {
    events,
    eventTimeline,
    connectionState,
    initialLoading,
    initialHistoryReady,
    hasOlder,
    loadingOlder,
    loadOlder,
    hasNewer,
    loadingNewer,
    loadNewer,
    loadingOldest,
    loadOldest,
    jumpToLatest,
    jumpToSequence,
    streamError,
    streamServiceUpdating,
    dockHistoryReady,
    fetchedSession,
    loadError,
    sessionReadRevision,
    sessionOwnReadRevision,
    sessionReadGeneration,
    refreshSession,
    leavingRestoredSession,
    pendingCreationHandoff,
    queue,
    goal,
    humanInput,
    sessionSeed,
    session,
    restoredSessionId,
  };
}

export type RouteSession = ReturnType<typeof useRouteSession>;

/** The embedding page's and the host view's per-message context, as a send extra. */
export function withHostMessageContext(
  ...sources: ReadonlyArray<(() => string | undefined) | undefined>
): {
  modelContext?: string;
} {
  const value = sources
    .map((source) => source?.())
    .filter((part): part is string => Boolean(part))
    .join("\n\n");
  return value ? { modelContext: value } : {};
}

/** Events that can change which artifacts a chat has published. */
export function isArtifactRefreshEvent(event: SessionEvent): boolean {
  return (
    event.type === "agent.toolCall.output" ||
    event.type === "turn.completed" ||
    event.type === "turn.failed" ||
    event.type === "turn.cancelled"
  );
}

/** The latest agent-settings change, and whether a turn has started since. */
export function lastAgentChange(
  events: readonly SessionEvent[],
): { at: string; pending: boolean } | null {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!;
    if (event.type !== "session.agent.updated") continue;
    const pending = !events.slice(index + 1).some((later) => later.type === "turn.started");
    return { at: event.occurredAt, pending };
  }
  return null;
}
