import type { ChatClient, SessionEvent, SessionStatus } from "@opengeni/sdk";
import { useCallback, useEffect, useRef, useState } from "react";
import type { EmbeddedSessionClientLike } from "../../client";
import type { TurnStepsItem } from "../../timeline/types";
import { type BrowserSessionEventWindow, EMPTY_EVENT_WINDOW } from "./browser-window";
import { CONVERSATION_FILTER } from "./conversation-read";
import { type StartupTurns, emptyStartupTurns } from "./startup-turns";
import {
  EMPTY_STEP_STORES,
  EMPTY_TURNLESS_STEPS,
  type TurnStepStores,
  type TurnlessSteps,
} from "./step-stores";
import { EMPTY_PRESENTED_OUTPUTS, type PresentedRequest } from "./turn-bounds";
import type { SessionEventsConnectionState } from "./types";

/** The loaded window of events, and where the stream and each page of history got to. */
export function useEventFields({
  client,
  enabled,
  after,
  fullReplay,
  streamKey,
}: {
  client: EmbeddedSessionClientLike<ChatClient>;
  enabled: boolean;
  after: number;
  fullReplay: boolean;
  streamKey: string;
}) {
  // Bind callbacks to this read lifetime, including a return to a previous
  // identity. Publish during render so old callbacks are fenced before passive
  // cleanup can advance the navigation generation.
  const navigationIdentityRef = useRef({ client, streamKey, enabled });
  if (
    navigationIdentityRef.current.client !== client ||
    navigationIdentityRef.current.streamKey !== streamKey ||
    navigationIdentityRef.current.enabled !== enabled
  ) {
    navigationIdentityRef.current = { client, streamKey, enabled };
  }
  const navigationIdentity = navigationIdentityRef.current;
  const ownsNavigation = useCallback(
    () => navigationIdentityRef.current === navigationIdentity,
    [navigationIdentity],
  );

  const [eventWindow, setEventWindow] = useState<BrowserSessionEventWindow>(EMPTY_EVENT_WINDOW);
  // One navigation witness, not a second history cache. Raw events stay contiguous.
  const [questionEvidence, setQuestionEvidence] = useState<{
    client: EmbeddedSessionClientLike<ChatClient>;
    streamKey: string;
    anchor: number;
    events: SessionEvent[];
  } | null>(null);
  const [connectionState, setConnectionState] = useState<SessionEventsConnectionState>("idle");
  // The last failed try of the stream was the maintenance marker.
  const [streamMaintenance, setStreamMaintenance] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [newerError, setNewerError] = useState<Error | null>(null);
  const [hasOlder, setHasOlder] = useState(false);
  const [hasNewer, setHasNewer] = useState(false);
  const [sessionStatusProjection, setSessionStatusProjection] = useState<SessionStatus | null>(
    null,
  );
  const [initialLoading, setInitialLoading] = useState(true);
  const [initialHistoryReady, setInitialHistoryReady] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [loadingNewer, setLoadingNewer] = useState(false);
  const [loadingOldest, setLoadingOldest] = useState(false);
  const [loadingLatest, setLoadingLatest] = useState(false);
  const [loadingTarget, setLoadingTarget] = useState(false);
  const loadingTargetRef = useRef(false);
  const [streamEpoch, setStreamEpoch] = useState(0);
  // "history" = reading a non-tip window; live SSE must not fill the gap.
  const [viewMode, setViewMode] = useState<"live" | "history">("live");
  const lastSequenceRef = useRef(after);
  const streamResumeSequenceRef = useRef(after);
  /**
   * The newest row a first window read but kept none of: the live stream
   * resumed above it, so a working turn older history reveals below it has
   * steps up to there that neither the window nor the stream holds.
   */
  const skippedStepsThroughRef = useRef<number | null>(null);
  const oldestSequenceRef = useRef<number | null>(null);
  const newestSequenceRef = useRef<number | null>(null);
  const hasOlderRef = useRef(false);
  const hasNewerRef = useRef(false);
  const loadingOlderRef = useRef(false);
  const loadingNewerRef = useRef(false);
  const loadingOldestRef = useRef(false);
  const loadingLatestRef = useRef(false);
  const viewModeRef = useRef<"live" | "history">("live");
  const initialWindowLoadedRef = useRef(false);
  // The stream key whose live stream has opened at least once in this mount.
  const openedStreamKeyRef = useRef<string | null>(null);
  const reconcileAfterPageResumeRef = useRef(false);
  const streamAbortRef = useRef<AbortController | null>(null);
  const streamKeyRef = useRef<string | null>(null);
  const generationRef = useRef(0);
  const navigationGenerationRef = useRef(0);
  const eventWindowRef = useRef<BrowserSessionEventWindow>(EMPTY_EVENT_WINDOW);
  const sessionStatusRef = useRef<{
    sequence: number;
    status: SessionStatus | null;
  }>({
    sequence: after,
    status: null,
  });
  // Effects reset state after commit. Tag the state so the first render for a
  // new stream identity cannot expose the previous session's event log.
  const [stateStreamKey, setStateStreamKey] = useState(streamKey);

  const historyFilter = fullReplay ? undefined : CONVERSATION_FILTER;
  // Conversation-first history: a turn's steps live here, per turn, apart
  // from the contiguous conversation window (see `isConversationHistoryEvent`).
  const [stepStores, setStepStores] = useState<TurnStepStores>(EMPTY_STEP_STORES);
  const stepStoresRef = useRef<TurnStepStores>(EMPTY_STEP_STORES);
  // Live step rows without a turn (PTY and background command output): a
  // short tail outside the window. The sandbox dock reads their history itself.
  const [turnlessSteps, setTurnlessSteps] = useState<TurnlessSteps>(EMPTY_TURNLESS_STEPS);
  const turnlessStepsRef = useRef<TurnlessSteps>(EMPTY_TURNLESS_STEPS);
  // How many live turnless rows the last committed render had seen, and
  // whether a gap was already marked for rows appended since.
  const renderedTurnlessRef = useRef({ appended: 0, marked: false });
  useEffect(() => {
    renderedTurnlessRef.current = { appended: turnlessSteps.appended, marked: false };
  }, [turnlessSteps]);
  // Through which sequence the live stream delivered every row. A stream that
  // starts past it (the conversation side moved the cursor) skipped terminal
  // output nobody read.
  const liveThroughRef = useRef(0);
  // Retires step reads issued for a previous stream identity.
  const stepGenerationRef = useRef(0);
  // Each step read's id; a store answers only its newest read.
  const stepRequestRef = useRef(0);
  // Turns a reader has open: their steps are never trimmed or evicted.
  const retainedTurnsRef = useRef(new Map<string, number>());
  const turnStepHandlesRef = useRef(new Map<string, Pick<TurnStepsItem, "load" | "retain">>());
  // Presented tools (images, published files, Skill and learning writes) stay
  // in the conversation window with their results.
  const presentedCallIdsRef = useRef(new Set<string>());
  const presentedScanRef = useRef<readonly SessionEvent[] | null>(null);
  // Turns whose model has not responded yet: their model request rows still
  // draw the startup rail, so live ones stay in the conversation window.
  const startupRef = useRef<StartupTurns>(emptyStartupTurns());
  const [presentedOutputs, setPresentedOutputs] =
    useState<ReadonlyMap<string, SessionEvent>>(EMPTY_PRESENTED_OUTPUTS);
  const presentedRequestedRef = useRef(new Map<string, PresentedRequest>());
  // Failed reads per call: each retries after a growing pause, a few times.
  const presentedFailuresRef = useRef(new Map<string, number>());
  // Bumped when a presented-result read settles, so the next pass runs.
  const [presentedPass, setPresentedPass] = useState(0);
  // A return to the live tip from history: catch up without replaying steps.
  const rejoinPendingRef = useRef(false);
  // Consecutive transient failures to open this stream (a deploy or network
  // blip): they restart it quietly before an error is shown.
  const streamTransientStreakRef = useRef<{
    since: number;
    attempts: number;
    surfaced: boolean;
  } | null>(null);

  return {
    navigationIdentityRef,
    ownsNavigation,
    eventWindow,
    setEventWindow,
    questionEvidence,
    setQuestionEvidence,
    connectionState,
    setConnectionState,
    streamMaintenance,
    setStreamMaintenance,
    error,
    setError,
    newerError,
    setNewerError,
    hasOlder,
    setHasOlder,
    hasNewer,
    setHasNewer,
    sessionStatusProjection,
    setSessionStatusProjection,
    initialLoading,
    setInitialLoading,
    initialHistoryReady,
    setInitialHistoryReady,
    loadingOlder,
    setLoadingOlder,
    loadingNewer,
    setLoadingNewer,
    loadingOldest,
    setLoadingOldest,
    loadingLatest,
    setLoadingLatest,
    loadingTarget,
    setLoadingTarget,
    loadingTargetRef,
    streamEpoch,
    setStreamEpoch,
    viewMode,
    setViewMode,
    lastSequenceRef,
    streamResumeSequenceRef,
    skippedStepsThroughRef,
    oldestSequenceRef,
    newestSequenceRef,
    hasOlderRef,
    hasNewerRef,
    loadingOlderRef,
    loadingNewerRef,
    loadingOldestRef,
    loadingLatestRef,
    viewModeRef,
    initialWindowLoadedRef,
    openedStreamKeyRef,
    reconcileAfterPageResumeRef,
    streamAbortRef,
    streamKeyRef,
    generationRef,
    navigationGenerationRef,
    eventWindowRef,
    sessionStatusRef,
    stateStreamKey,
    setStateStreamKey,
    historyFilter,
    stepStores,
    setStepStores,
    stepStoresRef,
    turnlessSteps,
    setTurnlessSteps,
    turnlessStepsRef,
    renderedTurnlessRef,
    liveThroughRef,
    stepGenerationRef,
    stepRequestRef,
    retainedTurnsRef,
    turnStepHandlesRef,
    presentedCallIdsRef,
    presentedScanRef,
    startupRef,
    presentedOutputs,
    setPresentedOutputs,
    presentedRequestedRef,
    presentedFailuresRef,
    presentedPass,
    setPresentedPass,
    rejoinPendingRef,
    streamTransientStreakRef,
  };
}

export type EventFields = ReturnType<typeof useEventFields>;
