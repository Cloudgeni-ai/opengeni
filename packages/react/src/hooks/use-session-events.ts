import { type SessionEvent, isPresentedSessionToolCall } from "@opengeni/sdk";
import { useCallback, useEffect, useMemo } from "react";
import { useShowPurchasePrompts } from "../lib/purchase-presentation";
import { useOpenGeniText } from "../messages/runtime";
import { useEmbeddedSession } from "../session-context";
import { buildTimeline } from "../timeline/projection";
import type { TurnStepsItem } from "../timeline/types";
import { usePageLiveActivity } from "./internal";
import { deniesRetainedView, useRetainedSessionView } from "./session-view-cache";
import { isToolOutputPreviewEvent, useToolOutputReads } from "./tool-output-reads";
import { SESSION_EVENT_BROWSER_MAX_BYTES } from "./use-session-events/browser-window";
import { CONTENT_STEP_TYPES } from "./use-session-events/conversation-read";
import { readEventPage } from "./use-session-events/event-page";
import { useEventFields } from "./use-session-events/fields";
import { EMPTY_EVENTS } from "./use-session-events/limits";
import { useEventPaging } from "./use-session-events/paging";
import {
  EMPTY_STEP_STORES,
  EMPTY_TURNLESS_STEPS,
  RETAINED_VIEW_STEPS,
  findPresentedOutput,
  mergeLoadedEvents,
  stepStoreHasOlder,
  withTurnlessSteps,
} from "./use-session-events/step-stores";
import { useEventStream } from "./use-session-events/stream";
import {
  EMPTY_PRESENTED_OUTPUTS,
  PRESENTED_OUTPUT_READS_PER_PASS,
  PRESENTED_OUTPUT_RETRIES,
  PRESENTED_OUTPUT_RETRY_MS,
  type PresentedRequest,
  conversationTurnBounds,
} from "./use-session-events/turn-bounds";
import { useTurnSteps } from "./use-session-events/turn-steps";
import type { UseSessionEventsOptions, UseSessionEventsResult } from "./use-session-events/types";

export {
  SESSION_EVENT_BROWSER_MAX_BYTES,
  SESSION_EVENT_BROWSER_MAX_COUNT,
  SESSION_EVENT_BROWSER_PENDING_MAX_BYTES,
  SESSION_EVENT_BROWSER_PENDING_MAX_COUNT,
  type BrowserSessionEventWindow,
  boundBrowserSessionEventWindow,
  appendBrowserSessionEventWindow,
} from "./use-session-events/browser-window";
export { conversationFilterMode } from "./use-session-events/conversation-read";
export { REJOIN_STALL_TIMEOUT_MS } from "./use-session-events/limits";
export { prefetchLatestSessionWindow } from "./use-session-events/prefetch";
export {
  SESSION_TURN_STEP_PAGE_SIZE,
  SESSION_TURN_LIVE_STEP_TAIL,
  isConversationHistoryEvent,
} from "./use-session-events/step-stores";
export {
  SESSION_STEP_BROWSER_MAX_BYTES,
  conversationTurnBounds,
  activeConversationTurn,
} from "./use-session-events/turn-bounds";
export * from "./use-session-events/types";

/**
 * Live-stream a session's event log with replay-by-sequence, reconnect, and
 * batched React updates. Fresh loads default to a bounded tail window; pass
 * `replay: "full"` or a nonzero `after` for the previous full replay path.
 */
export function useSessionEvents(
  sessionId: string | null | undefined,
  options: UseSessionEventsOptions = {},
): UseSessionEventsResult {
  const t = useOpenGeniText();
  const showPurchasePrompts = useShowPurchasePrompts();
  const { client, workspaceId, reconcileSession } = useEmbeddedSession(options);
  const enabled = options.enabled ?? true;
  const pageLive = usePageLiveActivity();
  const streamEnabled = enabled && pageLive;
  const after = options.after ?? 0;
  const replay = options.replay ?? "windowed";
  const fullReplay = replay === "full" || after !== 0;
  const streamKey = `${workspaceId}\u0000${sessionId ?? ""}\u0000${after}\u0000${fullReplay ? "full" : "windowed"}`;
  const fields = useEventFields({ client, enabled, after, fullReplay, streamKey });
  const {
    ownsNavigation,
    eventWindow,
    questionEvidence,
    connectionState,
    streamMaintenance,
    error,
    newerError,
    hasOlder,
    hasNewer,
    sessionStatusProjection,
    initialLoading,
    initialHistoryReady,
    loadingOlder,
    loadingNewer,
    loadingOldest,
    loadingLatest,
    loadingTarget,
    viewMode,
    lastSequenceRef,
    sessionStatusRef,
    stateStreamKey,
    stepStores,
    turnlessSteps,
    presentedOutputs,
    setPresentedOutputs,
    presentedRequestedRef,
    presentedFailuresRef,
    presentedPass,
    setPresentedPass,
  } = fields;
  const stepIndex = useTurnSteps({
    fields,
    sessionId,
    client,
    workspaceId,
    enabled,
    after,
    fullReplay,
  });
  const { turnStepHandle } = stepIndex;
  useEventStream({
    fields,
    stepIndex,
    sessionId,
    t,
    client,
    workspaceId,
    reconcileSession,
    enabled,
    pageLive,
    streamEnabled,
    after,
    fullReplay,
    streamKey,
  });
  const { loadOlder, loadOldest, loadNewer, jumpToSequence, jumpToLatestQuestion, jumpToLatest } =
    useEventPaging({ fields, stepIndex, sessionId, t, client, workspaceId, after, streamKey });

  const identityMatches = stateStreamKey === streamKey;
  const freshTail =
    identityMatches && initialHistoryReady && viewMode === "live" && !fullReplay
      ? {
          events: eventWindow.events,
          hasOlder,
          truncated: eventWindow.truncated,
          bytes: eventWindow.bytes,
          sessionStatus: sessionStatusProjection,
        }
      : null;
  // Reopening a conversation draws the tail it showed when it was left (only
  // when the host retains reads for `client`) until its own fresh tail lands.
  const retainedTail = useRetainedSessionView(client, workspaceId, sessionId, "events", freshTail, {
    enabled: !fullReplay,
    bytes: (tail) => tail.bytes,
    budgetBytes: SESSION_EVENT_BROWSER_MAX_BYTES,
    discard: identityMatches && deniesRetainedView(error),
  });
  const showRetained = retainedTail !== null && !(identityMatches && initialHistoryReady);
  const visibleEvents = showRetained
    ? retainedTail.events
    : identityMatches
      ? eventWindow.events
      : EMPTY_EVENTS;
  const visibleHasOlder = showRetained ? retainedTail.hasOlder : identityMatches && hasOlder;
  const visibleTruncated = showRetained ? retainedTail.truncated : eventWindow.truncated;
  const liveSteps = identityMatches && !showRetained;
  const visibleStepStores = liveSteps ? stepStores : EMPTY_STEP_STORES;
  const visiblePresentedOutputs = liveSteps ? presentedOutputs : EMPTY_PRESENTED_OUTPUTS;
  const visibleTurnless = liveSteps ? turnlessSteps : EMPTY_TURNLESS_STEPS;
  const readToolOutput = useCallback(
    async (sequence: number) =>
      sessionId
        ? (
            await readEventPage(client, workspaceId, sessionId, {
              includeTypes: ["agent.toolCall.output"],
              after: Math.max(0, sequence - 1),
              before: sequence + 1,
              direction: "after",
              limit: 1,
              payloadMode: "full",
            })
          ).events
        : [],
    [client, workspaceId, sessionId],
  );
  const toolOutputs = useToolOutputReads(readToolOutput, stepStores);
  const visibleToolOutputs = liveSteps ? toolOutputs.exact : EMPTY_PRESENTED_OUTPUTS;
  // The conversation plus loaded steps, presented results, exact tool outputs
  // and the live turnless tail, by sequence.
  const loadedEvents = useMemo(
    () =>
      mergeLoadedEvents(
        visibleEvents,
        visibleStepStores,
        visiblePresentedOutputs,
        visibleTurnless.events,
        visibleToolOutputs,
      ),
    [
      visibleEvents,
      visibleStepStores,
      visiblePresentedOutputs,
      visibleTurnless,
      visibleToolOutputs,
    ],
  );
  // Turns whose steps are not all loaded get an expandable, loadable marker.
  const turnSteps = useMemo(() => {
    if (fullReplay) return undefined;
    const markers = new Map<string, Pick<TurnStepsItem, "state" | "load" | "retain">>();
    // Live turnless rows inside a turn are not its hidden steps.
    const bounded = withTurnlessSteps(visibleEvents, visibleTurnless);
    for (const [turnId, bounds] of conversationTurnBounds(bounded)) {
      const store = visibleStepStores.get(turnId);
      // A turn whose only steps are its bookkeeping (a plain answer's model
      // usage) has nothing to open.
      if (store && !store.loading && !store.error && !stepStoreHasOlder(store, bounds)) {
        if (!store.events.some((event) => CONTENT_STEP_TYPES.has(event.type))) continue;
      }
      const state: TurnStepsItem["state"] | null = store
        ? store.loading
          ? "loading"
          : store.error
            ? "error"
            : stepStoreHasOlder(store, bounds)
              ? "partial"
              : "complete"
        : bounds.hidden
          ? "idle"
          : null;
      if (state === null) continue;
      // A retained view is drawn before its session's own window: its
      // markers wait, and load once that window replaces them.
      markers.set(turnId, { state, ...(liveSteps ? turnStepHandle(turnId) : RETAINED_VIEW_STEPS) });
    }
    return markers;
  }, [fullReplay, visibleEvents, visibleTurnless, visibleStepStores, liveSteps, turnStepHandle]);
  const timeline = useMemo(() => {
    const witness =
      questionEvidence?.client === client &&
      questionEvidence.streamKey === streamKey &&
      visibleEvents.some((event) => event.sequence === questionEvidence.anchor)
        ? questionEvidence.events
        : EMPTY_EVENTS;
    const timelineOptions = {
      partialStart: visibleHasOlder || visibleTruncated || after > 0,
      showPurchasePrompts,
      ...(turnSteps ? { turnSteps } : {}),
      ...(liveSteps ? { toolOutputs: toolOutputs.reader } : {}),
    };
    if (witness.length === 0) return buildTimeline(t, loadedEvents, timelineOptions);
    const ids = new Set(loadedEvents.map((event) => event.id));
    return buildTimeline(
      t,
      [...loadedEvents, ...witness.filter((event) => !ids.has(event.id))],
      timelineOptions,
    );
  }, [
    loadedEvents,
    visibleEvents,
    visibleHasOlder,
    visibleTruncated,
    after,
    questionEvidence,
    client,
    streamKey,
    turnSteps,
    liveSteps,
    toolOutputs.reader,
    showPurchasePrompts,
    t,
  ]);

  // Presented results (an image, a published file, a Skill change) are primary
  // output, but their output rows are steps: read each one directly.
  useEffect(() => {
    if (fullReplay || !sessionId || !identityMatches || !initialHistoryReady) return;
    const resolved = new Set<string>(presentedOutputs.keys());
    const collect = (events: readonly SessionEvent[]) => {
      for (const event of events) {
        // A previewed result is not presented: its exact read still runs.
        if (event.type !== "agent.toolCall.output" || isToolOutputPreviewEvent(event)) continue;
        const id = (event.payload as Record<string, unknown> | null)?.id;
        if (typeof id === "string") resolved.add(id);
      }
    };
    collect(eventWindow.events);
    for (const store of stepStores.values()) collect(store.events);
    const requested = presentedRequestedRef.current;
    // At most PRESENTED_OUTPUT_READS_PER_PASS reads run at once.
    let inFlight = 0;
    for (const request of requested.values()) if (request.pending) inFlight += 1;
    const room = PRESENTED_OUTPUT_READS_PER_PASS - inFlight;
    if (room <= 0) return;
    const missing: Array<{ callId: string; sequence: number; turnId: string | null }> = [];
    for (const event of eventWindow.events) {
      if (event.type !== "agent.toolCall.created") continue;
      const payload = event.payload as Record<string, unknown> | null;
      const callId = payload?.id;
      if (
        typeof callId !== "string" ||
        resolved.has(callId) ||
        requested.has(callId) ||
        !isPresentedSessionToolCall(payload)
      ) {
        continue;
      }
      missing.push({ callId, sequence: event.sequence, turnId: event.turnId ?? null });
    }
    if (missing.length === 0) return;
    const bounds = conversationTurnBounds(eventWindow.events);
    for (const { callId, sequence, turnId } of missing.slice(-room)) {
      const request: PresentedRequest = { turnId, pending: true };
      requested.set(callId, request);
      const isCurrent = () =>
        presentedRequestedRef.current === requested && requested.get(callId) === request;
      const terminal = turnId ? (bounds.get(turnId)?.terminal ?? null) : null;
      void findPresentedOutput(client, workspaceId, sessionId, callId, sequence, terminal).then(
        (output) => {
          if (!ownsNavigation() || !isCurrent()) return;
          request.pending = false;
          // Not found: a working tool's result arrives live, and a settled
          // turn's result does not exist. Either way, read the next ones.
          if (output) setPresentedOutputs((current) => new Map(current).set(callId, output));
          setPresentedPass((pass) => pass + 1);
        },
        () => {
          // Retried after a pause; meanwhile the tool row still shows its call.
          if (!isCurrent()) return;
          requested.delete(callId);
          const failures = (presentedFailuresRef.current.get(callId) ?? 0) + 1;
          presentedFailuresRef.current.set(callId, failures);
          if (failures > PRESENTED_OUTPUT_RETRIES) return;
          setTimeout(() => {
            if (ownsNavigation()) setPresentedPass((pass) => pass + 1);
          }, PRESENTED_OUTPUT_RETRY_MS * failures);
        },
      );
    }
  }, [
    fullReplay,
    sessionId,
    identityMatches,
    initialHistoryReady,
    eventWindow,
    stepStores,
    presentedOutputs,
    presentedPass,
    client,
    workspaceId,
    ownsNavigation,
    presentedRequestedRef,
    setPresentedOutputs,
    setPresentedPass,
    presentedFailuresRef,
  ]);

  return {
    events: loadedEvents,
    timeline,
    sessionStatus: showRetained
      ? retainedTail.sessionStatus
      : identityMatches
        ? sessionStatusProjection
        : null,
    sessionStatusSequence: identityMatches ? sessionStatusRef.current.sequence : 0,
    connectionState: identityMatches ? connectionState : "idle",
    serviceUpdating:
      identityMatches &&
      streamMaintenance &&
      (connectionState === "reconnecting" || connectionState === "connecting"),
    lastSequence: identityMatches ? lastSequenceRef.current : after,
    windowBytes: identityMatches ? eventWindow.bytes : 2,
    windowTruncated: identityMatches ? eventWindow.truncated : false,
    initialLoading: fullReplay || showRetained ? false : identityMatches ? initialLoading : true,
    initialHistoryReady: identityMatches && initialHistoryReady,
    hasOlder: visibleHasOlder,
    loadingOlder: !identityMatches ? false : loadingOlder,
    loadOlder,
    hasNewer: !identityMatches ? false : hasNewer,
    loadingNewer: !identityMatches ? false : loadingNewer,
    loadNewer,
    loadingOldest: !identityMatches ? false : loadingOldest,
    loadOldest,
    loadingLatest: !identityMatches ? false : loadingLatest,
    jumpToLatest,
    jumpToLatestQuestion,
    jumpToSequence,
    loadingTarget: identityMatches && loadingTarget,
    error: identityMatches ? (newerError ?? error) : null,
  };
}
