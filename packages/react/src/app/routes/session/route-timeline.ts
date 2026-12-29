import { useCallback, useEffect, useMemo, useState } from "react";
import {
  creditExhaustedFromEvents,
  creditRefusalFromEvents,
  projectPendingApprovals,
} from "../../../session";
import { userErrorText } from "../../../ui/api-error";
import type { AppContextValue } from "../../app-context";
import { requestSessionArchive } from "../../lib/archive-session";
import { useBackgroundAttentionTitle } from "../../lib/background-attention-title";
import { projectSessionTimeline, summarizeSessionFailure } from "../../lib/events";
import { notifySessionListChanged } from "../../lib/session-list-invalidation";
import { sessionViewReady, useSessionOpening } from "../../lib/session-opening";
import { useSessionUiFeature } from "../../lib/session-ui-features";
import { sessionDisplayTitle } from "../../lib/session-rename";
import { toast } from "../../lib/toast";
import type { RouteSession } from "./route-session";

/** What the timeline shows, and restoring an archived chat. */
export function useRouteTimeline({
  openSession,
  workspaceId,
  sessionId,
  showPurchasePrompts,
  context,
}: {
  openSession: RouteSession;
  workspaceId: string;
  sessionId: string;
  showPurchasePrompts: boolean;
  context: AppContextValue;
}) {
  const {
    events,
    eventTimeline,
    initialLoading,
    initialHistoryReady,
    refreshSession,
    pendingCreationHandoff,
    session,
  } = openSession;

  const nameProviderBlocks = useSessionUiFeature("refusalAdvice");

  // Background-tab cue: mark the title when this open session settles for the user.
  useBackgroundAttentionTitle(sessionId, session?.status ?? null);
  // Dispatch retries update their durable ledger without timeline events. Read
  // that evidence only while this visible session is queued, with no overlapping
  // requests, so a moving retry schedule cannot masquerade as active execution.
  const waitingForDispatch =
    session?.status === "queued" &&
    session.activeTurnId === null &&
    session.effectiveControl.state === "active";
  useEffect(() => {
    if (!waitingForDispatch) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      try {
        if (document.visibilityState === "visible") await refreshSession();
      } finally {
        if (!stopped) timer = setTimeout(() => void refresh(), 15_000);
      }
    };
    timer = setTimeout(() => void refresh(), 15_000);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [waitingForDispatch, sessionId, refreshSession]);
  // A restored chat's content comes back in the background: read it again
  // until it is live (no event announces that).
  const restoringArchive = session?.retention?.archive?.restoring === true;
  useEffect(() => {
    if (!restoringArchive) return;
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") void refreshSession();
    }, 3_000);
    return () => clearInterval(timer);
  }, [restoringArchive, sessionId, refreshSession]);
  const restoreArchived = useCallback(async () => {
    if (!session) return false;
    try {
      const updated = await requestSessionArchive(
        context,
        session,
        false,
        sessionDisplayTitle(session),
      );
      if (!updated) return false;
      notifySessionListChanged({ workspaceId, sessionId: session.id, archived: updated.archived });
      await refreshSession();
      return true;
    } catch (error) {
      toast.error("Couldn't restore the chat.", { description: userErrorText(error) });
      return false;
    }
  }, [context, refreshSession, session, workspaceId]);
  // /clear-view: a LOCAL, this-device-only collapse of the transcript. It hides
  // every event at or before the sequence seen when the operator ran it; the
  // server log is untouched and newer events (higher sequence) keep streaming
  // in. Reset when the session identity changes so a new session starts clean.
  // null = never cleared (distinct from "cleared at sequence 0"): clearing an
  // empty stream still latches, so the initial-message fallback is suppressed
  // and any later events stay hidden up to the cleared sequence.
  const [viewClearedAfter, setViewClearedAfter] = useState<number | null>(null);
  useEffect(() => {
    setViewClearedAfter(null);
  }, [sessionId]);
  const clearView = useCallback(() => {
    const latestSequence = events.reduce((max, event) => Math.max(max, event.sequence), 0);
    setViewClearedAfter(latestSequence);
  }, [events]);
  const visibleEvents = useMemo(
    () =>
      viewClearedAfter !== null
        ? events.filter((event) => event.sequence > viewClearedAfter)
        : events,
    [events, viewClearedAfter],
  );
  const { opened, hasObservedHistory } = useSessionOpening(
    `${workspaceId}:${sessionId}`,
    sessionViewReady({
      hasSession: Boolean(session),
      initialHistoryReady,
      pendingCreationHandoff: Boolean(pendingCreationHandoff),
      initialLoading,
      eventCount: events.length,
    }),
    events.length > 0,
  );
  const timeline = useMemo(() => {
    if (!session) {
      return [];
    }
    // While the tail window is still being fetched, render nothing rather than
    // projectSessionTimeline's initial-message fallback — on a large session
    // that fallback painted the GENESIS message at the top for the whole fetch
    // (user-reported). The fallback is only for genuinely-empty NEW sessions,
    // i.e. after the load settles with no events. Once real history was seen,
    // clearing the window for a reload (including failure) is never genesis.
    if (
      (!opened || initialLoading || hasObservedHistory) &&
      visibleEvents.length === 0 &&
      !pendingCreationHandoff
    ) {
      return [];
    }
    const projected = projectSessionTimeline(
      session,
      visibleEvents,
      pendingCreationHandoff?.clientEventId,
      viewClearedAfter === null ? eventTimeline : undefined,
      showPurchasePrompts,
      nameProviderBlocks,
    );
    // projectSessionTimeline falls back to the session's initial message when
    // the projection is empty; after a clear-view that fallback would resurrect
    // the very first message, so suppress it once the view has been cleared.
    return viewClearedAfter !== null && visibleEvents.length === 0 ? [] : projected;
  }, [
    pendingCreationHandoff,
    showPurchasePrompts,
    nameProviderBlocks,
    session,
    visibleEvents,
    viewClearedAfter,
    opened,
    initialLoading,
    hasObservedHistory,
    eventTimeline,
  ]);
  // Only approvals still awaiting a decision: the durable log replays every
  // historical `session.requiresAction`, so subtract decisions and finished
  // turns instead of rendering decided approvals as live buttons forever.
  const approvals = useMemo(() => projectPendingApprovals(events), [events]);
  // Credit death is sneaky: the engine can end the turn as a NOMINALLY
  // completed one (segmentLimit budget_exhausted), leaving the session idle and
  // healthy-looking. Track the terminal credit state from the last turn-end so
  // the banner shows for idle-but-broke sessions too, not only failed ones.
  const creditExhausted = useMemo(() => creditExhaustedFromEvents(events), [events]);
  // The one fix (own-key fee or API use) that stop names, from the same turn end.
  const creditRefusal = useMemo(() => creditRefusalFromEvents(events), [events]);
  const failure = useMemo(
    () =>
      session && (session.status === "failed" || creditExhausted)
        ? summarizeSessionFailure(
            events,
            session.status,
            session.failureDiagnostics,
            session.lastSequence,
          )
        : null,
    [events, session, creditExhausted],
  );

  return {
    restoreArchived,
    clearView,
    opened,
    hasObservedHistory,
    timeline,
    approvals,
    creditExhausted,
    creditRefusal,
    failure,
  };
}
