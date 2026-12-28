import type { ChatSession } from "@opengeni/sdk";
import {
  type Dispatch,
  type SetStateAction,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  type AppContextValue,
  type SessionEventFeedStore,
  createSessionEventFeedStore,
} from "../../app-context";
import {
  applySessionAttentionProjection,
  notifySessionAttentionChanged,
  sessionAttentionReadThroughSequence,
  sessionReadProjectionKey,
  shouldAcknowledgeActiveSession,
  shouldProjectActiveSessionRead,
} from "../../lib/session-attention";
import { useSessionFailureToasts } from "../../lib/session-failure-toasts";
import {
  mergeSessionContextProjection,
  mergeSessionDetailReadProjection,
} from "../../lib/session-pins";
import {
  type SessionRoutePlacement,
  sessionRouteAppState,
} from "../../lib/session-route-placement";
import { useStreamHealthTelemetry } from "../../lib/stream-health";
import type { RouteSession } from "./route-session";

/** Telling the server and the rail which messages the person has seen. */
export function useRouteAttention({
  openSession,
  workspaceId,
  sessionId,
  placement,
  onSessionChange,
  eventFeed,
  context,
}: {
  openSession: RouteSession;
  workspaceId: string;
  sessionId: string;
  placement: SessionRoutePlacement;
  onSessionChange: Dispatch<SetStateAction<ChatSession | null>> | undefined;
  eventFeed: SessionEventFeedStore | undefined;
  context: AppContextValue;
}) {
  const {
    events,
    connectionState,
    streamError,
    fetchedSession,
    loadError,
    sessionReadRevision,
    sessionReadGeneration,
    session,
  } = openSession;

  // Keep the workspace header (title, status badge, connection pill) in sync.
  // A chat in a panel beside another view (the Site view) isn't the page's
  // open chat: the header, the sidebar's projections and the command menu
  // keep following the page, so it keeps its state to itself.
  const [ownPanelEventFeed] = useState(createSessionEventFeedStore);
  const panelEventFeed = eventFeed ?? ownPanelEventFeed;
  const { client, captureWorkspaceInvocation, ownsWorkspaceInvocation } = context;
  const {
    setSession: setContextSession,
    setConnectionState: setContextConnectionState,
    sessionEventFeedStore,
  } = sessionRouteAppState(placement, context, panelEventFeed, onSessionChange);
  const acknowledgedProjectionRef = useRef<string | null>(null);
  const confirmedProjectionRef = useRef<string | null>(null);
  const retriedProjectionRef = useRef<string | null>(null);
  const [foreground, setForeground] = useState(() => ({
    documentVisible: document.visibilityState === "visible",
    windowFocused: document.hasFocus(),
  }));
  const [attentionRetryRevision, setAttentionRetryRevision] = useState(0);
  const reconciledSessionRead = useRef<{
    sessionId: string;
    revision: number;
  } | null>(null);
  useEffect(() => {
    if (!fetchedSession || sessionReadRevision === 0) return;
    if (
      reconciledSessionRead.current?.sessionId === sessionId &&
      reconciledSessionRead.current.revision === sessionReadRevision
    ) {
      return;
    }
    reconciledSessionRead.current = {
      sessionId,
      revision: sessionReadRevision,
    };
    const accepted = context.sessionChannelProjectionAuthority.recordRead(
      fetchedSession,
      sessionReadGeneration,
    );
    setContextSession((current) =>
      mergeSessionDetailReadProjection(
        current,
        fetchedSession,
        context.sessionChannelProjectionAuthority,
        sessionReadGeneration,
        accepted,
      ),
    );
  }, [
    context.sessionChannelProjectionAuthority,
    fetchedSession,
    sessionId,
    sessionReadGeneration,
    sessionReadRevision,
    setContextSession,
  ]);
  useEffect(() => {
    setContextSession((current) =>
      mergeSessionContextProjection(
        current,
        session,
        context.sessionChannelProjectionAuthority,
        "live",
      ),
    );
  }, [context.sessionChannelProjectionAuthority, session, setContextSession]);
  useEffect(() => {
    const reconcileForeground = () => {
      setForeground({
        documentVisible: document.visibilityState === "visible",
        windowFocused: document.hasFocus(),
      });
    };
    window.addEventListener("focus", reconcileForeground);
    window.addEventListener("blur", reconcileForeground);
    document.addEventListener("visibilitychange", reconcileForeground);
    return () => {
      window.removeEventListener("focus", reconcileForeground);
      window.removeEventListener("blur", reconcileForeground);
      document.removeEventListener("visibilitychange", reconcileForeground);
    };
  }, []);
  const projectSessionAttention = useCallback(
    (projection: Parameters<typeof notifySessionAttentionChanged>[0]) => {
      notifySessionAttentionChanged(projection);
      setContextSession((current) =>
        current?.id === projection.id
          ? applySessionAttentionProjection(current, projection)
          : current,
      );
    },
    [setContextSession],
  );
  // Raw token/progress batches do not create unread attention. Acknowledge
  // completed output or an actionable boundary, rather than every stream flush.
  const attentionThroughSequence = useMemo(
    () => sessionAttentionReadThroughSequence(events),
    [events],
  );
  const readThroughSequence = Math.max(session?.lastSequence ?? 0, attentionThroughSequence);
  const activeReadProjectionKey = session
    ? sessionReadProjectionKey(session.id, readThroughSequence)
    : null;
  const routeUnreadProjection = useMemo(
    () =>
      session
        ? {
            ...session,
            unread: session.unread || readThroughSequence > session.lastSequence,
          }
        : null,
    [readThroughSequence, session],
  );
  useLayoutEffect(() => {
    if (!session || !activeReadProjectionKey) return;
    if (
      confirmedProjectionRef.current === activeReadProjectionKey ||
      !shouldProjectActiveSessionRead({
        activeSessionId: sessionId,
        workspaceId,
        session: routeUnreadProjection,
        ...foreground,
      })
    ) {
      return;
    }

    const optimisticProjection = {
      id: session.id,
      workspaceId: session.workspaceId,
      unread: false,
      ...(session.attentionVersion !== undefined
        ? { attentionVersion: session.attentionVersion }
        : {}),
      lastSequence: readThroughSequence,
    };
    projectSessionAttention(optimisticProjection);
  }, [
    activeReadProjectionKey,
    foreground,
    projectSessionAttention,
    readThroughSequence,
    routeUnreadProjection,
    session,
    sessionId,
    workspaceId,
  ]);
  const acknowledgementSessionId = session?.id ?? null;
  const acknowledgementEligible = shouldAcknowledgeActiveSession({
    activeSessionId: sessionId,
    workspaceId,
    session: routeUnreadProjection,
    ...foreground,
  });
  // Same-value list/focus projections must not invalidate an in-flight retry.
  useEffect(() => {
    const projectionKey = activeReadProjectionKey;
    if (
      !acknowledgementSessionId ||
      !projectionKey ||
      acknowledgedProjectionRef.current === projectionKey ||
      !acknowledgementEligible
    ) {
      return;
    }
    let active = true;
    const acceptedTransition = captureWorkspaceInvocation(workspaceId);
    if (!acceptedTransition) return;
    acknowledgedProjectionRef.current = projectionKey;
    void client
      .updateSessionAttention(workspaceId, acknowledgementSessionId, {
        unread: false,
        acknowledgedThroughSequence: readThroughSequence,
      })
      .then((updated) => {
        if (!ownsWorkspaceInvocation(workspaceId, acceptedTransition)) return;
        confirmedProjectionRef.current = projectionKey;
        // The rail owns separately polled page objects. Keep this exact
        // frontier result there so a stale list poll cannot resurrect or
        // prematurely clear the unread dot.
        projectSessionAttention(updated);
      })
      .catch(() => {
        // Retry one transient failure for this exact frontier. Keeping the
        // receipt after the second failure prevents a permanent 4xx/5xx from
        // becoming an unbounded request and log loop.
        if (
          active &&
          ownsWorkspaceInvocation(workspaceId, acceptedTransition) &&
          acknowledgedProjectionRef.current === projectionKey &&
          retriedProjectionRef.current !== projectionKey
        ) {
          retriedProjectionRef.current = projectionKey;
          acknowledgedProjectionRef.current = null;
          setAttentionRetryRevision((revision) => revision + 1);
          return;
        }
        // A transient failure must never resurrect a dot the user already
        // cleared. Release the attempt receipt so a later focus/navigation
        // can retry this exact frontier; a reload still reads durable truth
        // if both attempts failed.
        if (acknowledgedProjectionRef.current === projectionKey) {
          acknowledgedProjectionRef.current = null;
        }
      });
    return () => {
      active = false;
    };
  }, [
    acknowledgementEligible,
    acknowledgementSessionId,
    attentionRetryRevision,
    activeReadProjectionKey,
    captureWorkspaceInvocation,
    client,
    ownsWorkspaceInvocation,
    projectSessionAttention,
    readThroughSequence,
    workspaceId,
  ]);
  useEffect(() => {
    setContextConnectionState(connectionState);
  }, [connectionState, setContextConnectionState]);
  // Content-free operational signal; see lib/stream-health.ts.
  useStreamHealthTelemetry("session", connectionState);
  useEffect(() => {
    sessionEventFeedStore.set({ sessionId, events });
  }, [events, sessionId, sessionEventFeedStore]);
  useEffect(
    () => () => {
      setContextSession(null);
      setContextConnectionState("idle");
      if (sessionEventFeedStore.getSnapshot()?.sessionId === sessionId) {
        sessionEventFeedStore.set(null);
      }
    },
    [sessionId, sessionEventFeedStore, setContextConnectionState, setContextSession],
  );
  useSessionFailureToasts(loadError, streamError);
  // A reconnect OAuth round-trip lands back here (the reconnect card set
  // returnPath to this session). The connection is refreshed server-side, but
  // the original tool call was settled as an error and is never replayed. Strip
  // the params and tell the user to start a new turn.
  const oauthReturnHandled = useRef(false);

  return { oauthReturnHandled };
}

export type RouteAttention = ReturnType<typeof useRouteAttention>;
