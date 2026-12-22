import { errorMessage } from "@opengeni/contracts/values";
import {
  type ChatClient,
  type SessionEvent,
  isMaintenanceError,
  isRetryableStreamError,
  isTransientRequestError,
} from "@opengeni/sdk";
import { useEffect } from "react";
import type { EmbeddedSessionClientLike } from "../../client";
import { normalizeError } from "../../lib/error-message";
import { joinSessionDetailRead, sessionDetailReadMark } from "../../lib/session-detail-read";
import type { OpenGeniText } from "../../messages/runtime";
import { DEFAULT_TRANSIENT_READ_RETRY, transientReadRetryStep } from "../internal";
import { subscribePageWake } from "../page-wake";
import { markTurnlessOutputGap } from "../turnless-output-gaps";
import {
  EMPTY_EVENT_WINDOW,
  SESSION_EVENT_BROWSER_PENDING_MAX_BYTES,
  SESSION_EVENT_BROWSER_PENDING_MAX_COUNT,
  appendBrowserSessionEventWindow,
  boundBrowserSessionEventWindow,
  browserJsonBytes,
} from "./browser-window";
import type { EventFields } from "./fields";
import {
  DIRECT_REPLAY_MAX_SEQUENCES,
  FOREGROUND_REJOIN_RETRY_MAX_MS,
  FOREGROUND_REJOIN_RETRY_MS,
  REJOIN_STALL_TIMEOUT_MS,
  STRICT_REJOIN_ATTEMPTS,
} from "./limits";
import { takePrefetchedLatestWindow } from "./prefetch";
import {
  type RejoinOutcome,
  type RejoinScope,
  abortError,
  abortableDelay,
  eventResumeSequence,
  maxResumeSequenceOrNull,
} from "./sequences";
import { emptyStartupTurns, noteStartupTurns, observeSessionStatus } from "./startup-turns";
import { EMPTY_STEP_STORES, EMPTY_TURNLESS_STEPS, isConversationHistoryEvent } from "./step-stores";
import {
  EMPTY_PRESENTED_OUTPUTS,
  activeConversationTurn,
  conversationTurnBounds,
} from "./turn-bounds";
import type { TurnSteps } from "./turn-steps";
import { LATEST_WINDOW_OPTIONS, loadConversationCatchup, loadEventWindow } from "./window-loading";

/** Opening the live stream, catching up and reconnecting. */
export function useEventStream({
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
}: {
  fields: EventFields;
  stepIndex: TurnSteps;
  sessionId: string | null | undefined;
  t: OpenGeniText;
  client: EmbeddedSessionClientLike<ChatClient>;
  workspaceId: string;
  reconcileSession: (
    sessionId: string,
    options?: { initialOpen?: boolean | undefined } | undefined,
  ) => Promise<void>;
  enabled: boolean;
  pageLive: boolean;
  streamEnabled: boolean;
  after: number;
  fullReplay: boolean;
  streamKey: string;
}) {
  const {
    navigationIdentityRef,
    setEventWindow,
    setConnectionState,
    setStreamMaintenance,
    setError,
    setHasOlder,
    setHasNewer,
    setSessionStatusProjection,
    setInitialLoading,
    setInitialHistoryReady,
    setLoadingOlder,
    setLoadingNewer,
    setLoadingOldest,
    setLoadingLatest,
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
    setStateStreamKey,
    setStepStores,
    stepStoresRef,
    setTurnlessSteps,
    turnlessStepsRef,
    liveThroughRef,
    stepGenerationRef,
    turnStepHandlesRef,
    presentedCallIdsRef,
    presentedScanRef,
    startupRef,
    setPresentedOutputs,
    presentedRequestedRef,
    presentedFailuresRef,
    rejoinPendingRef,
    streamTransientStreakRef,
  } = fields;
  const { pruneStepStores, presentedCallIds, startupTurns, appendLiveSteps, loadTurnStepsRef } =
    stepIndex;

  useEffect(() => {
    // Reset the accumulated log only when the stream identity changes —
    // pausing via `enabled: false` keeps the timeline visible.
    if (streamKeyRef.current !== streamKey) {
      streamKeyRef.current = streamKey;
      setStateStreamKey(streamKey);
      eventWindowRef.current = EMPTY_EVENT_WINDOW;
      setEventWindow(EMPTY_EVENT_WINDOW);
      setError(null);
      setHasOlder(false);
      setHasNewer(false);
      sessionStatusRef.current = { sequence: after, status: null };
      setSessionStatusProjection(null);
      setLoadingOlder(false);
      setLoadingNewer(false);
      setLoadingOldest(false);
      setLoadingLatest(false);
      setInitialLoading(true);
      setInitialHistoryReady(false);
      lastSequenceRef.current = after;
      streamResumeSequenceRef.current = after;
      liveThroughRef.current = after;
      skippedStepsThroughRef.current = null;
      oldestSequenceRef.current = null;
      newestSequenceRef.current = null;
      hasOlderRef.current = false;
      hasNewerRef.current = false;
      loadingOlderRef.current = false;
      loadingNewerRef.current = false;
      loadingOldestRef.current = false;
      loadingLatestRef.current = false;
      viewModeRef.current = "live";
      setViewMode("live");
      initialWindowLoadedRef.current = false;
      reconcileAfterPageResumeRef.current = false;
      rejoinPendingRef.current = false;
      streamTransientStreakRef.current = null;
      stepGenerationRef.current += 1;
      stepStoresRef.current = EMPTY_STEP_STORES;
      setStepStores(EMPTY_STEP_STORES);
      turnlessStepsRef.current = EMPTY_TURNLESS_STEPS;
      setTurnlessSteps(EMPTY_TURNLESS_STEPS);
      turnStepHandlesRef.current = new Map();
      presentedCallIdsRef.current = new Set();
      presentedScanRef.current = null;
      startupRef.current = emptyStartupTurns();
      presentedRequestedRef.current = new Map();
      presentedFailuresRef.current = new Map();
      setPresentedOutputs(EMPTY_PRESENTED_OUTPUTS);
    }
    // AbortController is advisory: custom SDK clients and async iterators may
    // ignore it and resolve/yield after cleanup. Fence every effect instance so
    // only the newest dependency generation can mutate refs or React state.
    const generation = generationRef.current + 1;
    generationRef.current = generation;
    if (!sessionId || !streamEnabled) {
      // A suspended stream starts a fresh transient streak when it resumes: a
      // failure right after a wake must not count the hidden time.
      streamTransientStreakRef.current = null;
      // A page that stayed hidden beyond the live-activity grace deliberately
      // closed its SSE connection. Replaying from the old cursor on return can
      // drip a large background backlog through React in many fast batches and
      // leave the pinned camera catching up long after the user is foregrounded.
      // Remember that suspension so the next live effect replaces the browser
      // window with one compact durable tail instead.
      if (
        sessionId &&
        enabled &&
        !pageLive &&
        !fullReplay &&
        viewModeRef.current === "live" &&
        initialWindowLoadedRef.current
      ) {
        reconcileAfterPageResumeRef.current = true;
      }
      setConnectionState("idle");
      return;
    }
    // History view owns a non-tip window; do not open SSE (it would replay the
    // entire gap into the browser). jumpToLatest / catching loadNewer resume live.
    if (viewMode === "history") {
      reconcileAfterPageResumeRef.current = false;
      setConnectionState("idle");
      setInitialLoading(false);
      return;
    }
    const reconcileForegroundResume = reconcileAfterPageResumeRef.current && !fullReplay;
    reconcileAfterPageResumeRef.current = false;
    const controller = new AbortController();
    // A head read joins a fresh detail read (useSession's) started from here on.
    const detailReadMark = sessionDetailReadMark();
    const isCurrent = () =>
      generationRef.current === generation &&
      !controller.signal.aborted &&
      navigationIdentityRef.current.client === client &&
      navigationIdentityRef.current.streamKey === streamKey &&
      navigationIdentityRef.current.enabled === enabled;
    streamAbortRef.current = controller;
    // A quiet restart or reconciliation retry scheduled by this effect instance.
    let transientRetryTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleTransientRetry = (delayMs: number, retry: () => void) => {
      if (transientRetryTimer !== null) clearTimeout(transientRetryTimer);
      transientRetryTimer = setTimeout(() => {
        transientRetryTimer = null;
        if (isCurrent()) retry();
      }, delayMs);
    };
    // Batch yielded events into one React update per flush window so a long
    // replay (thousands of events) does not render per event. Project every
    // event before retaining it here and synchronously flush at independent
    // count+byte high-water marks: a synchronously yielding async iterator can
    // otherwise starve the 16 ms timer and grow this pre-React buffer without
    // bound even though the final browser window is bounded.
    let pending: SessionEvent[] = [];
    let pendingBytes = 2; // []
    let flushTimer: ReturnType<typeof setTimeout> | null = null;
    const flush = () => {
      // A synchronous count/byte high-water flush can run before the scheduled
      // callback gets a macrotask. Cancel that callback before clearing its
      // handle so a long synchronously yielding replay retains at most one
      // timer rather than one stale callback per flushed batch.
      if (flushTimer !== null) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      if (!isCurrent()) {
        pending = [];
        pendingBytes = 2;
        return;
      }
      if (pending.length === 0) {
        return;
      }
      const batch = pending;
      pending = [];
      pendingBytes = 2;
      // The resume cursor only advances with delivered batches: events still
      // sitting in `pending` when the stream is torn down are re-fetched on
      // the next connect instead of being skipped.
      const lastInBatch = batch[batch.length - 1];
      if (lastInBatch) {
        const batchResumeSequence = Math.max(...batch.map(eventResumeSequence));
        lastSequenceRef.current = Math.max(lastSequenceRef.current, batchResumeSequence);
        streamResumeSequenceRef.current = Math.max(
          streamResumeSequenceRef.current,
          batchResumeSequence,
        );
        liveThroughRef.current = Math.max(liveThroughRef.current, batchResumeSequence);
      }
      const status = observeSessionStatus(batch, sessionStatusRef);
      if (status !== undefined) {
        setSessionStatusProjection(status);
      }
      // Live steps go to their turn's step store; the window stays the
      // conversation so it is never crowded out by one long turn's steps.
      let conversation: SessionEvent[] = batch;
      const steps: SessionEvent[] = [];
      if (!fullReplay) {
        const windowNewest = newestSequenceRef.current ?? 0;
        const startup = startupTurns();
        conversation = [];
        for (const event of batch) {
          if (!isConversationHistoryEvent(event, presentedCallIds(event), startup.open)) {
            steps.push(event);
          }
          // Rejoining at a durable head never re-applies a windowed event.
          else if (event.sequence > windowNewest) conversation.push(event);
          noteStartupTurns([event], startup);
        }
      }
      if (conversation.length > 0) {
        const current = eventWindowRef.current;
        const next = appendBrowserSessionEventWindow(current, conversation);
        const retained = {
          ...next,
          truncated: current.truncated || next.truncated,
        };
        eventWindowRef.current = retained;
        setEventWindow(retained);
        // This batch is already noted: no rescan for its own append.
        if (!fullReplay) startupRef.current.window = retained.events;
        oldestSequenceRef.current = retained.events[0]?.sequence ?? null;
        newestSequenceRef.current = maxResumeSequenceOrNull(retained.events);
        if (retained.truncated) {
          hasOlderRef.current = true;
          setHasOlder(true);
        }
      }
      // After the batch's conversation, so a turn started in this batch is
      // known to the window when its first steps arrive.
      if (steps.length > 0) appendLiveSteps(steps);
    };
    const scheduleFlush = () => {
      if (!isCurrent()) return;
      flushTimer ??= setTimeout(flush, 16);
    };
    const installCatchup = (events: SessionEvent[], head: number) => {
      const current = eventWindowRef.current;
      const windowNewest = newestSequenceRef.current ?? 0;
      const fresh = events.filter((event) => event.sequence > windowNewest);
      const status = observeSessionStatus(fresh, sessionStatusRef);
      const next = appendBrowserSessionEventWindow(current, fresh);
      const retained = { ...next, truncated: current.truncated || next.truncated };
      eventWindowRef.current = retained;
      // A window that still kept nothing keeps its raw cursors.
      oldestSequenceRef.current = retained.events[0]?.sequence ?? oldestSequenceRef.current;
      newestSequenceRef.current =
        maxResumeSequenceOrNull(retained.events) ?? newestSequenceRef.current;
      lastSequenceRef.current = Math.max(lastSequenceRef.current, head);
      streamResumeSequenceRef.current = Math.max(streamResumeSequenceRef.current, head);
      // Steps skipped below an empty first window now reach the catch-up head.
      if (skippedStepsThroughRef.current !== null) {
        skippedStepsThroughRef.current = Math.max(skippedStepsThroughRef.current, head);
      }
      if (status !== undefined) setSessionStatusProjection(status);
      if (fresh.length > 0) setEventWindow(retained);
      if (retained.truncated) {
        hasOlderRef.current = true;
        setHasOlder(true);
      }
    };
    /**
     * Join the live tip without replaying the steps written since the
     * window's newest conversation event. Small gaps replay over SSE; larger
     * ones catch up the conversation and read the working turn's latest
     * steps. Resolves "reload" when the missed conversation is too long to
     * append (the caller then loads the latest window).
     */
    // The durable head: the conversation's fresh detail read when one started
    // since `mark` (the session view's own), else a new one.
    const effectScope: RejoinScope = { signal: controller.signal, isCurrent };
    const readSessionHead = async (mark: number, scope: RejoinScope) => {
      const joined = joinSessionDetailRead(client, workspaceId, sessionId, mark);
      if (joined) {
        try {
          return await joined;
        } catch (cause) {
          if (scope.signal.aborted) throw cause;
        }
      }
      return await client.getSession(workspaceId, sessionId, {
        fresh: true,
        signal: scope.signal,
      });
    };
    // `strict` (a stream reconnect) fails on a transient read failure, so the
    // stream backs off and retries the whole check instead of replaying a
    // backlog it could not size; any other failed read replays the gap.
    const rejoinLive = async (
      force: boolean,
      {
        strict = false,
        mark = detailReadMark,
        scope = effectScope,
      }: { strict?: boolean; mark?: number; scope?: RejoinScope } = {},
    ): Promise<RejoinOutcome> => {
      const activeTurn = activeConversationTurn(eventWindowRef.current.events);
      if (!force && !activeTurn) return "joined";
      const cursor = streamResumeSequenceRef.current;
      let head: number;
      let sessionActiveTurn: string | null = null;
      try {
        const session = await readSessionHead(mark, scope);
        scope.progress?.();
        head = session.lastSequence;
        sessionActiveTurn = session.activeTurnId;
      } catch (cause) {
        if (!scope.isCurrent() || (strict && isRetryableStreamError(cause))) throw cause;
        // An optimization read: replay from the exact cursor instead.
        return "joined";
      }
      if (!scope.isCurrent()) throw abortError();
      // A head the client does not report is unknown: replay from the cursor.
      if (!Number.isSafeInteger(head) || head - cursor <= DIRECT_REPLAY_MAX_SEQUENCES) {
        return "joined";
      }
      let catchup: SessionEvent[] | null;
      try {
        catchup = await loadConversationCatchup(
          client,
          workspaceId,
          sessionId,
          cursor,
          head,
          scope,
        );
      } catch (cause) {
        if (!scope.isCurrent() || (strict && isRetryableStreamError(cause))) throw cause;
        return "joined";
      }
      if (!scope.isCurrent()) throw abortError();
      if (catchup === null) return "reload";
      // Continuity broke: steps of turns still working before the catch-up
      // may be missing, so those stores go (the working one is re-read).
      const previous = eventWindowRef.current.events;
      installCatchup(catchup, head);
      const working = sessionActiveTurn ?? activeConversationTurn(eventWindowRef.current.events);
      pruneStepStores(eventWindowRef.current.events, previous, working);
      if (working) loadTurnStepsRef.current(working, head + 1);
      // A working turn the window now shows had its steps read just now; one
      // still below the window is read once older history reveals it.
      if (working && conversationTurnBounds(eventWindowRef.current.events).has(working)) {
        skippedStepsThroughRef.current = null;
      }
      return "joined";
    };

    // Only this effect's first window may take one read ahead of the open.
    let firstWindow = true;
    // Replace the browser window with the newest conversation window. The
    // previous window stays on screen until the replacement is installed.
    const loadLatestWindow = async (scope: RejoinScope = effectScope): Promise<boolean> => {
      // First paint is ONE compact fetch of the conversation — the newest
      // window, revealed at the bottom in a few hundred ms. Deeper history
      // loads only when the reader scrolls up (the sentinel drives
      // loadOlder); a turn's steps load when the reader opens it.
      // A window read ahead of this open (a pointer resting on the chat's
      // link) is taken once instead; the live stream then replays anything
      // written since it was read, from its newest sequence.
      const ahead = firstWindow ? takePrefetchedLatestWindow(client, workspaceId, sessionId) : null;
      firstWindow = false;
      const window =
        (ahead ? await ahead.catch(() => null) : null) ??
        (await loadEventWindow(t, client, workspaceId, sessionId, {
          ...LATEST_WINDOW_OPTIONS,
          signal: scope.signal,
          ...(scope.progress ? { progress: scope.progress } : {}),
        }));
      if (!scope.isCurrent()) {
        return false;
      }
      const status = observeSessionStatus(window.events, sessionStatusRef);
      const retained = boundBrowserSessionEventWindow(window.events);
      // A replacement tail retires requests against the discarded window.
      // Ordinary SSE reconnects preserve navigation, but splicing an old
      // page into this new tail could leave an inaccessible history gap.
      navigationGenerationRef.current += 1;
      loadingOlderRef.current = false;
      loadingNewerRef.current = false;
      loadingOldestRef.current = false;
      setLoadingOlder(false);
      setLoadingNewer(false);
      setLoadingOldest(false);
      const previous = eventWindowRef.current.events;
      eventWindowRef.current = retained;
      pruneStepStores(retained.events, previous);
      oldestSequenceRef.current =
        retained.events[0]?.sequence ?? window.oldestSequence ?? window.scanCursor;
      newestSequenceRef.current = maxResumeSequenceOrNull(retained.events) ?? window.newestSequence;
      hasOlderRef.current = window.hasOlder || retained.truncated;
      hasNewerRef.current = false;
      lastSequenceRef.current = Math.max(lastSequenceRef.current, window.newestSequence);
      streamResumeSequenceRef.current = window.newestSequence;
      skippedStepsThroughRef.current =
        retained.events.length === 0 && window.newestSequence > 0 ? window.newestSequence : null;
      initialWindowLoadedRef.current = true;
      streamTransientStreakRef.current = null;
      setInitialHistoryReady(true);
      setError(null);
      if (status !== undefined) {
        setSessionStatusProjection(status);
      }
      setEventWindow(retained);
      setHasOlder(window.hasOlder || retained.truncated);
      setHasNewer(false);
      setInitialLoading(false);
      return true;
    };

    // The stream starts past what it last delivered: a window load,
    // catch-up, page or jump moved the cursor with conversation reads, which
    // carry no terminal output, so the sandbox terminal reads it again.
    const noteStreamResume = () => {
      if (!fullReplay && streamResumeSequenceRef.current > liveThroughRef.current) {
        markTurnlessOutputGap(workspaceId, sessionId);
      }
      liveThroughRef.current = Math.max(liveThroughRef.current, streamResumeSequenceRef.current);
    };

    // Reconciliation after an open re-reads the API contract and projections.
    // A transient failure (a reconnect during an API rollout often lands on a
    // pod that is still starting) retries quietly; the error is shown only
    // when it is definitive or outlasts the quiet window.
    const reconcileAfterOpen = (
      initialOpen: boolean,
      streak: { since: number; attempts: number; surfaced: boolean } | null = null,
    ) => {
      void Promise.resolve()
        .then(() => reconcileSession(sessionId, { initialOpen }))
        .catch((cause) => {
          if (!isCurrent()) return;
          if (isTransientRequestError(cause)) {
            const now = Date.now();
            const current = streak ?? { since: now, attempts: 0, surfaced: false };
            const step = transientReadRetryStep(current, now, DEFAULT_TRANSIENT_READ_RETRY, cause);
            if (step.quiet) {
              scheduleTransientRetry(step.delayMs, () => reconcileAfterOpen(initialOpen, current));
              return;
            }
          }
          setError(normalizeError(cause));
        });
    };

    // One bounded rejoin attempt: it is abandoned once no read completes for
    // REJOIN_STALL_TIMEOUT_MS, and a late result is fenced out of the view
    // (reads without a signal can only be outwaited). A `strict` attempt
    // that failed transiently or stalled resolves the cause so the caller
    // retries; a lenient one that stalled resolves "joined", which replays
    // exactly from where the view stands. Read failures are translated where
    // they happen, so anything else is a bug applying the result: it throws
    // rather than passing for a rejoin.
    const boundedRejoin = async (
      strict: boolean,
      join: (scope: RejoinScope) => Promise<RejoinOutcome>,
    ): Promise<RejoinOutcome | { retry: unknown }> => {
      if (!isCurrent()) throw abortError();
      const attempt = new AbortController();
      let timedOut = false;
      const abortAttempt = () => attempt.abort();
      controller.signal.addEventListener("abort", abortAttempt, { once: true });
      const stalled = () => {
        timedOut = true;
        attempt.abort();
      };
      let timer = setTimeout(stalled, REJOIN_STALL_TIMEOUT_MS);
      let stopWaiting: (() => void) | undefined;
      const stopped = new Promise<never>((_resolve, reject) => {
        stopWaiting = () => reject(abortError());
        attempt.signal.addEventListener("abort", stopWaiting, { once: true });
      });
      const scope: RejoinScope = {
        signal: attempt.signal,
        isCurrent: () => isCurrent() && !attempt.signal.aborted,
        progress: () => {
          if (attempt.signal.aborted) return;
          clearTimeout(timer);
          timer = setTimeout(stalled, REJOIN_STALL_TIMEOUT_MS);
        },
      };
      try {
        return await Promise.race([join(scope), stopped]);
      } catch (cause) {
        if (!isCurrent()) throw cause;
        if (timedOut) {
          return strict
            ? {
                retry: new TypeError(
                  `rejoining the live session stalled for ${REJOIN_STALL_TIMEOUT_MS}ms`,
                ),
              }
            : "joined";
        }
        if (strict && isRetryableStreamError(cause)) return { retry: cause };
        throw cause;
      } finally {
        clearTimeout(timer);
        controller.signal.removeEventListener("abort", abortAttempt);
        if (stopWaiting) attempt.signal.removeEventListener("abort", stopWaiting);
      }
    };
    // A bounded rejoin whose failure replays exactly (the first open after
    // a window load, or a return from history: their gaps are short).
    const leniently = async (
      join: (scope: RejoinScope) => Promise<RejoinOutcome>,
    ): Promise<RejoinOutcome> => {
      const result = await boundedRejoin(false, join);
      return typeof result === "string" ? result : "joined";
    };

    // Every reconnect after the stream first opened (a dropped connection, a
    // heartbeat timeout, a sleep) joins the tip like a hidden-tab return: a
    // short gap replays over SSE, a long one is caught up or reloaded instead
    // of being poured through the live stream. A transient failure makes the
    // SDK back off and call this again, at most STRICT_REJOIN_ATTEMPTS times
    // in a row (until a connection opens); after that the reconnect replays
    // exactly rather than staying stuck.
    let strictFailures = 0;
    const beforeReconnect = async (cursor: number): Promise<number> => {
      // Deliver what the broken connection already yielded first.
      flush();
      if (!isCurrent()) throw abortError();
      const strict = strictFailures < STRICT_REJOIN_ATTEMPTS;
      const mark = sessionDetailReadMark();
      let result: RejoinOutcome | { retry: unknown };
      try {
        result = await boundedRejoin(strict, async (scope) => {
          if ((await rejoinLive(true, { strict, mark, scope })) === "joined") return "joined";
          let loaded: boolean;
          try {
            loaded = await loadLatestWindow(scope);
          } catch (cause) {
            if (!scope.isCurrent() || (strict && isRetryableStreamError(cause))) throw cause;
            // A window that cannot be read: replay exactly instead.
            return "joined";
          }
          if (!loaded) throw abortError();
          // The fresh window's own gap is short: join its head the same way.
          if ((await rejoinLive(true, { strict, mark, scope })) === "reload" && strict) {
            throw new TypeError("the session outran a fresh window while rejoining it");
          }
          return "joined";
        });
      } catch (cause) {
        if (!isCurrent()) throw abortError();
        // Not a read failure: end the stream visibly instead of letting the
        // SDK retry it forever.
        if (!isRetryableStreamError(cause)) throw cause;
        throw new Error(`rejoining the live session failed: ${errorMessage(cause)}`, { cause });
      }
      if (!isCurrent()) throw abortError();
      if (typeof result === "object") {
        strictFailures += 1;
        throw result.retry;
      }
      noteStreamResume();
      return Math.max(cursor, streamResumeSequenceRef.current);
    };

    void (async () => {
      try {
        if (reconcileForegroundResume) {
          setConnectionState("connecting");
          // A short gap replays over SSE into the loaded steps; a longer one
          // drops the steps of turns that were working and re-reads the tail.
          // A transient failure (the network often returns just after a wake)
          // retries with backoff instead of replaying the backlog it could
          // not size; only after that does the stream replay exactly.
          let outcome: RejoinOutcome;
          for (let attempt = 0; ; attempt += 1) {
            const strict = attempt < STRICT_REJOIN_ATTEMPTS;
            const result = await boundedRejoin(strict, (scope) =>
              rejoinLive(true, { strict, scope }),
            );
            if (typeof result === "string") {
              outcome = result;
              break;
            }
            await abortableDelay(
              Math.min(FOREGROUND_REJOIN_RETRY_MS * 2 ** attempt, FOREGROUND_REJOIN_RETRY_MAX_MS),
              controller.signal,
            );
          }
          if (outcome === "reload") {
            // Keep the last known window visible until the bounded latest
            // replacement is ready, then install that replacement below.
            initialWindowLoadedRef.current = false;
            setError(null);
          }
        } else if (!fullReplay && initialWindowLoadedRef.current && rejoinPendingRef.current) {
          rejoinPendingRef.current = false;
          if ((await leniently((scope) => rejoinLive(false, { scope }))) === "reload") {
            initialWindowLoadedRef.current = false;
          }
        }
        rejoinPendingRef.current = false;
        // A second pass only when the catch-up after the first window was too
        // long to append; the second window is fresh, so its gap is short.
        const windowPasses = fullReplay ? 0 : 2;
        for (
          let attempt = 0;
          attempt < windowPasses && !initialWindowLoadedRef.current;
          attempt += 1
        ) {
          setConnectionState("connecting");
          if (!(await loadLatestWindow())) {
            return;
          }
          // Join at the durable head rather than replaying every row since the
          // window's last conversation event: a working turn's steps (its
          // latest are read), or terminal output written after the last turn,
          // which only the sandbox dock reads.
          if (
            (await leniently((scope) => rejoinLive(true, { scope }))) === "reload" &&
            attempt === 0
          ) {
            initialWindowLoadedRef.current = false;
          }
        }
        if (fullReplay) {
          setInitialLoading(false);
        }
        noteStreamResume();
        const stream = client.streamEvents(workspaceId, sessionId, {
          after: streamResumeSequenceRef.current,
          signal: controller.signal,
          // Full replay keeps the SDK's exactly-once reconnects.
          ...(fullReplay ? {} : { beforeReconnect }),
          onOpen: () => {
            // The first open after this mount's initial tail: every read hook
            // read its projection alongside that tail, and the shared feed
            // re-reads one only for a later event. Later opens (reconnects,
            // foreground resumes) repair every projection.
            const initialOpen = openedStreamKeyRef.current !== streamKey;
            openedStreamKeyRef.current = streamKey;
            strictFailures = 0;
            // The outage is over: drop an error a long transient streak surfaced.
            if (streamTransientStreakRef.current?.surfaced) setError(null);
            streamTransientStreakRef.current = null;
            // Reconciliation repairs projections, but it must not block reading
            // the already-open SSE body. Otherwise live events accumulate in the
            // browser and appear as one delayed burst after every reconciler ends.
            reconcileAfterOpen(initialOpen);
          },
          onStateChange: (state) => {
            if (isCurrent()) {
              setConnectionState(state);
              if (state === "live") setStreamMaintenance(false);
            }
          },
          onReconnectError: (failure) => {
            if (isCurrent()) setStreamMaintenance(isMaintenanceError(failure));
          },
        });
        for await (const event of stream) {
          if (!isCurrent()) break;
          const boundedEvent = event;
          const boundedEventBytes = browserJsonBytes(boundedEvent);
          const separatorBytes = pending.length === 0 ? 0 : 1;
          if (
            pending.length > 0 &&
            (pending.length >= SESSION_EVENT_BROWSER_PENDING_MAX_COUNT ||
              pendingBytes + separatorBytes + boundedEventBytes >
                SESSION_EVENT_BROWSER_PENDING_MAX_BYTES)
          ) {
            flush();
          }
          pending.push(boundedEvent);
          pendingBytes += (pending.length === 1 ? 0 : 1) + boundedEventBytes;
          if (
            pending.length >= SESSION_EVENT_BROWSER_PENDING_MAX_COUNT ||
            pendingBytes >= SESSION_EVENT_BROWSER_PENDING_MAX_BYTES
          ) {
            flush();
          } else {
            scheduleFlush();
          }
        }
        if (isCurrent()) {
          flush();
          setConnectionState("ended");
        }
      } catch (cause) {
        if (isCurrent()) {
          flush();
          let announce = true;
          if (isTransientRequestError(cause)) {
            setStreamMaintenance(isMaintenanceError(cause));
            // The tail read or the stream failed transiently (an API rollout
            // or a network blip). Restart quietly, keeping the loading state
            // or the current view, and show the error only if it outlasts the
            // quiet window. Afterwards keep retrying in the background.
            const now = Date.now();
            const streak = (streamTransientStreakRef.current ??= {
              since: now,
              attempts: 0,
              surfaced: false,
            });
            const step = transientReadRetryStep(streak, now, DEFAULT_TRANSIENT_READ_RETRY, cause);
            scheduleTransientRetry(step.delayMs, () => setStreamEpoch((epoch) => epoch + 1));
            if (step.quiet) {
              setConnectionState("connecting");
              return;
            }
            // One stable error per streak: background retries that fail the
            // same way must not re-announce it.
            announce = !streak.surfaced;
            streak.surfaced = true;
          } else {
            streamTransientStreakRef.current = null;
          }
          if (announce) setError(normalizeError(cause));
          setConnectionState("error");
          // A failed first compact-tail request has no later success path in
          // this effect instance. End the loading gate so hosts can render the
          // retryable error instead of an infinite initial spinner.
          setInitialLoading(false);
        }
      }
    })();

    return () => {
      controller.abort();
      if (transientRetryTimer !== null) clearTimeout(transientRetryTimer);
      if (generationRef.current === generation) {
        generationRef.current = generation + 1;
      }
      if (streamAbortRef.current === controller) {
        streamAbortRef.current = null;
      }
      if (flushTimer !== null) {
        clearTimeout(flushTimer);
      }
    };
  }, [
    client,
    workspaceId,
    sessionId,
    after,
    enabled,
    pageLive,
    streamEnabled,
    fullReplay,
    streamKey,
    streamEpoch,
    viewMode,
    reconcileSession,
    t,
    pruneStepStores,
    appendLiveSteps,
    presentedCallIds,
    startupTurns,
    streamKeyRef,
    setStateStreamKey,
    eventWindowRef,
    setEventWindow,
    setError,
    setHasOlder,
    setHasNewer,
    sessionStatusRef,
    setSessionStatusProjection,
    setLoadingOlder,
    setLoadingNewer,
    setLoadingOldest,
    setLoadingLatest,
    setInitialLoading,
    setInitialHistoryReady,
    lastSequenceRef,
    streamResumeSequenceRef,
    liveThroughRef,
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
    setViewMode,
    initialWindowLoadedRef,
    reconcileAfterPageResumeRef,
    rejoinPendingRef,
    streamTransientStreakRef,
    stepGenerationRef,
    stepStoresRef,
    setStepStores,
    turnlessStepsRef,
    setTurnlessSteps,
    turnStepHandlesRef,
    presentedCallIdsRef,
    presentedScanRef,
    startupRef,
    presentedRequestedRef,
    presentedFailuresRef,
    setPresentedOutputs,
    generationRef,
    setConnectionState,
    navigationIdentityRef,
    streamAbortRef,
    loadTurnStepsRef,
    navigationGenerationRef,
    openedStreamKeyRef,
    setStreamMaintenance,
    setStreamEpoch,
  ]);

  // A sleep, frozen tab or lost network usually killed the stream without the
  // page ever going hidden. Rejoin at once, like a hidden-tab return, instead
  // of waiting for the heartbeat timeout and then replaying the backlog.
  useEffect(() => {
    if (!sessionId || !streamEnabled) return;
    return subscribePageWake(() => {
      const stream = streamAbortRef.current;
      // History views and paused streams have no live connection to restore.
      if (!stream || stream.signal.aborted || viewModeRef.current !== "live") return;
      if (!fullReplay && initialWindowLoadedRef.current) {
        reconcileAfterPageResumeRef.current = true;
      }
      setStreamEpoch((epoch) => epoch + 1);
    });
  }, [
    sessionId,
    streamEnabled,
    fullReplay,
    streamAbortRef,
    viewModeRef,
    initialWindowLoadedRef,
    reconcileAfterPageResumeRef,
    setStreamEpoch,
  ]);
}
