import type { ChatClient } from "@opengeni/sdk";
import { startTransition, useCallback } from "react";
import type { EmbeddedSessionClientLike } from "../../client";
import { normalizeError } from "../../lib/error-message";
import type { OpenGeniText } from "../../messages/runtime";
import { type OlderHistoryLoadReceipt, createOlderHistoryLoadReceipt } from "../../older-history";
import type { LatestQuestionOptions } from "../latest-question";
import {
  EMPTY_EVENT_WINDOW,
  SESSION_EVENT_BROWSER_MAX_BYTES,
  appendBrowserSessionEventWindow,
  boundBrowserSessionEventWindow,
} from "./browser-window";
import type { EventFields } from "./fields";
import {
  FILTERED_PAGE_CAP,
  NEWER_FETCH_CAP,
  NEWER_GROUP_TARGET,
  OLDER_FETCH_CAP,
  OLDER_GROUP_TARGET,
  OLDEST_FETCH_CAP,
  OLDEST_GROUP_TARGET,
  SESSION_HISTORY_PAGE_SIZE,
} from "./limits";
import {
  assertAppendOrder,
  assertPrependOrder,
  isLogStart,
  maxResumeSequence,
  maxResumeSequenceOrNull,
} from "./sequences";
import { observeSessionStatus } from "./startup-turns";
import type { HistoryFilter } from "./step-stores";
import { activeConversationTurn, conversationTurnBounds, windowTurns } from "./turn-bounds";
import type { TurnSteps } from "./turn-steps";
import {
  loadEventWindow,
  loadForwardEventWindow,
  loadNextPage,
  loadPreviousPage,
} from "./window-loading";

/** Loading earlier and later history, and jumping to one event. */
export function useEventPaging({
  fields,
  stepIndex,
  sessionId,
  t,
  client,
  workspaceId,
  after,
  streamKey,
}: {
  fields: EventFields;
  stepIndex: TurnSteps;
  sessionId: string | null | undefined;
  t: OpenGeniText;
  client: EmbeddedSessionClientLike<ChatClient>;
  workspaceId: string;
  after: number;
  streamKey: string;
}) {
  const {
    ownsNavigation,
    setEventWindow,
    setQuestionEvidence,
    setError,
    setNewerError,
    setHasOlder,
    setHasNewer,
    setSessionStatusProjection,
    setInitialLoading,
    setInitialHistoryReady,
    setLoadingOlder,
    setLoadingNewer,
    setLoadingOldest,
    setLoadingLatest,
    setLoadingTarget,
    loadingTargetRef,
    setStreamEpoch,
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
    streamAbortRef,
    generationRef,
    navigationGenerationRef,
    eventWindowRef,
    sessionStatusRef,
    historyFilter,
    rejoinPendingRef,
  } = fields;
  const { pruneStepStores, loadTurnStepsRef } = stepIndex;

  const navigationBusy = useCallback(
    (): boolean =>
      loadingTargetRef.current ||
      loadingOlderRef.current ||
      loadingNewerRef.current ||
      loadingOldestRef.current ||
      loadingLatestRef.current,
    [loadingTargetRef, loadingOlderRef, loadingNewerRef, loadingOldestRef, loadingLatestRef],
  );

  const loadOlder = useCallback(
    (): OlderHistoryLoadReceipt =>
      createOlderHistoryLoadReceipt(async (markCommitted, preserveTail, markTailPreserved) => {
        if (!ownsNavigation() || !sessionId || navigationBusy() || !hasOlderRef.current) {
          return false;
        }
        const before = oldestSequenceRef.current;
        if (before === null) {
          oldestSequenceRef.current = null;
          hasOlderRef.current = false;
          setHasOlder(false);
          return false;
        }
        const generation = navigationGenerationRef.current;
        const isCurrent = () => ownsNavigation() && navigationGenerationRef.current === generation;
        loadingOlderRef.current = true;
        setLoadingOlder(true);
        let published = false;
        try {
          const window = await loadEventWindow(t, client, workspaceId, sessionId, {
            before,
            pageSize: SESSION_HISTORY_PAGE_SIZE,
            targetGroups: OLDER_GROUP_TARGET,
            maxFetches: OLDER_FETCH_CAP,
            filteredPageCap: FILTERED_PAGE_CAP,
            isCurrent,
            filter: historyFilter,
          });
          if (!isCurrent()) {
            return false;
          }
          if (window.events.length === 0) {
            if (window.hasOlder && window.scanCursor < before) {
              // Every row read was dropped (a fallback read): continue below them.
              oldestSequenceRef.current = window.scanCursor;
              return true;
            }
            oldestSequenceRef.current = null;
            hasOlderRef.current = false;
            setHasOlder(false);
            return false;
          }
          const current = eventWindowRef.current;
          assertPrependOrder(current.events, window.events);
          const next = boundBrowserSessionEventWindow([...window.events, ...current.events], {
            direction: "oldest",
          });
          if (preserveTail && maxResumeSequence(next.events) < maxResumeSequence(current.events)) {
            // Automatic viewport filling must not navigate away from the
            // reader's retained tail. Explicit history navigation may do so.
            markTailPreserved();
            return false;
          }
          const status = observeSessionStatus(window.events, sessionStatusRef);
          const retained = {
            ...next,
            truncated: current.truncated || next.truncated,
          };
          const retainedOldest = retained.events[0]?.sequence ?? null;
          if (retainedOldest === null || retainedOldest >= before) {
            throw new Error("@opengeni/react: loadOlder made no durable sequence progress");
          }
          const retainedNewest = maxResumeSequenceOrNull(retained.events);
          const previousNewest = maxResumeSequenceOrNull(current.events);
          const evictedLiveTail =
            previousNewest !== null && retainedNewest !== null && retainedNewest < previousNewest;
          if (evictedLiveTail && viewModeRef.current === "live") {
            // The prepend leaves the live tip. Freeze the iterator before the
            // window is replaced so a late flush cannot append live rows onto
            // (and newest-bound away) the history the reader just requested.
            streamAbortRef.current?.abort();
          }
          eventWindowRef.current = retained;
          // Leaving the live tip ends live steps: working turns' steps go.
          if (evictedLiveTail) {
            skippedStepsThroughRef.current = null;
            pruneStepStores(retained.events, current.events);
          } else {
            const skippedThrough = skippedStepsThroughRef.current;
            if (skippedThrough !== null && windowTurns(window.events).size > 0) {
              // The first turn rows below the skipped range: when they reveal a
              // working turn that began below it, read that turn's newest steps
              // up to there, as rejoining a working turn does. Rows that arrived
              // live since (of any turn or none) do not change that.
              skippedStepsThroughRef.current = null;
              const working = activeConversationTurn(retained.events);
              const bounds = working
                ? conversationTurnBounds(retained.events).get(working)
                : undefined;
              if (working && bounds && bounds.first <= skippedThrough) {
                loadTurnStepsRef.current(working, skippedThrough + 1);
              }
            }
          }
          markCommitted();
          oldestSequenceRef.current = retainedOldest;
          newestSequenceRef.current = retainedNewest;
          if (evictedLiveTail) {
            streamResumeSequenceRef.current = maxResumeSequence(retained.events);
          }
          // Oldest-directed eviction can discard newer in-memory rows. That fact
          // keeps windowTruncated true, but it does not imply older durable rows
          // exist; only the backward DB page can answer hasOlder truthfully.
          const olderStillAvailable = window.hasOlder;
          hasOlderRef.current = olderStillAvailable;
          let newer: boolean | null = null;
          let enterHistory = false;
          if (viewModeRef.current === "history" || evictedLiveTail) {
            const highWater = lastSequenceRef.current;
            newer = retainedNewest !== null && (retainedNewest < highWater || retained.truncated);
            hasNewerRef.current = newer;
            if (evictedLiveTail) {
              // A full oldest-directed browser window cannot also retain the
              // live suffix. Keep the newly loaded history and page forward;
              // reconnecting SSE here immediately newest-bounds the window and
              // evicts every row the reader just requested.
              viewModeRef.current = "history";
              enterHistory = true;
            }
          }
          // Otherwise the merge is still one contiguous live suffix and the open
          // SSE iterator keeps appending to it: every flush reads
          // eventWindowRef, so rows delivered during or after this fetch land
          // once, in order, on the prepended window. Reopening the stream here
          // would flash a connecting state and re-run session reconciliation on
          // every scroll-up for no data benefit.
          loadingOlderRef.current = false;
          startTransition(() => {
            if (status !== undefined) {
              setSessionStatusProjection(status);
            }
            setEventWindow(retained);
            setHasOlder(olderStillAvailable);
            if (newer !== null) {
              setHasNewer(newer);
            }
            if (enterHistory) {
              setViewMode("history");
            }
            setLoadingOlder(false);
          });
          published = true;
          return olderStillAvailable;
        } catch (reason) {
          if (!isCurrent()) return false;
          throw reason;
        } finally {
          if (!published && isCurrent()) {
            loadingOlderRef.current = false;
            setLoadingOlder(false);
          }
        }
      }),
    [
      navigationBusy,
      client,
      workspaceId,
      sessionId,
      ownsNavigation,
      t,
      historyFilter,
      pruneStepStores,
      hasOlderRef,
      oldestSequenceRef,
      setHasOlder,
      navigationGenerationRef,
      loadingOlderRef,
      setLoadingOlder,
      eventWindowRef,
      sessionStatusRef,
      viewModeRef,
      streamAbortRef,
      skippedStepsThroughRef,
      loadTurnStepsRef,
      newestSequenceRef,
      streamResumeSequenceRef,
      lastSequenceRef,
      hasNewerRef,
      setSessionStatusProjection,
      setEventWindow,
      setHasNewer,
      setViewMode,
    ],
  );

  const loadOldest = useCallback(async (): Promise<boolean> => {
    if (
      !ownsNavigation() ||
      !sessionId ||
      loadingTargetRef.current ||
      loadingOldestRef.current ||
      loadingLatestRef.current ||
      !hasOlderRef.current
    ) {
      return false;
    }
    // Explicit window replacement supersedes unresolved question destinations
    // and adjacent-page requests: scrolling up to reach "Jump to start" is what
    // starts an older page, and the click must not be dropped because of it.
    const generation = ++navigationGenerationRef.current;
    const isCurrent = () => ownsNavigation() && navigationGenerationRef.current === generation;
    setQuestionEvidence(null);
    loadingOlderRef.current = loadingNewerRef.current = false;
    setLoadingOlder(false);
    setLoadingNewer(false);
    loadingOldestRef.current = true;
    setLoadingOldest(true);
    let published = false;
    try {
      const window = await loadForwardEventWindow(t, client, workspaceId, sessionId, {
        after: 0,
        pageSize: SESSION_HISTORY_PAGE_SIZE,
        targetGroups: OLDEST_GROUP_TARGET,
        maxFetches: OLDEST_FETCH_CAP,
        isCurrent,
        filter: historyFilter,
      });
      if (!isCurrent()) {
        return false;
      }
      if (window.events.length === 0) {
        hasOlderRef.current = false;
        setHasOlder(false);
        return false;
      }
      streamAbortRef.current?.abort();
      const status = observeSessionStatus(window.events, sessionStatusRef);
      // Keep the oldest prefix — never the middle or tip.
      const retained = boundBrowserSessionEventWindow(window.events, { direction: "oldest" });
      const retainedOldest = retained.events[0]?.sequence ?? null;
      const retainedNewest = maxResumeSequenceOrNull(retained.events);
      const previous = eventWindowRef.current.events;
      eventWindowRef.current = retained;
      // The start of history replaces the window; paging forward reads the rest.
      skippedStepsThroughRef.current = null;
      pruneStepStores(retained.events, previous);
      oldestSequenceRef.current = retainedOldest;
      newestSequenceRef.current = retainedNewest;
      hasOlderRef.current = false;
      const highWater = Math.max(lastSequenceRef.current, retainedNewest ?? 0);
      lastSequenceRef.current = highWater;
      const newer =
        window.hasNewer ||
        retained.truncated ||
        (retainedNewest !== null && retainedNewest < highWater);
      hasNewerRef.current = newer;
      initialWindowLoadedRef.current = true;
      setInitialHistoryReady(true);
      setError(null);
      viewModeRef.current = "history";
      loadingOldestRef.current = false;
      setNewerError(null);
      startTransition(() => {
        if (status !== undefined) {
          setSessionStatusProjection(status);
        }
        setEventWindow(retained);
        setHasOlder(false);
        setHasNewer(newer);
        setViewMode("history");
        setLoadingOldest(false);
      });
      published = true;
      return newer;
    } catch (reason) {
      if (!isCurrent()) return false;
      throw reason;
    } finally {
      if (!published && isCurrent()) {
        loadingOldestRef.current = false;
        setLoadingOldest(false);
      }
    }
  }, [
    client,
    workspaceId,
    sessionId,
    ownsNavigation,
    t,
    historyFilter,
    pruneStepStores,
    hasOlderRef,
    navigationGenerationRef,
    setQuestionEvidence,
    loadingTargetRef,
    loadingOlderRef,
    loadingNewerRef,
    loadingOldestRef,
    loadingLatestRef,
    setLoadingOlder,
    setLoadingNewer,
    setLoadingOldest,
    setHasOlder,
    streamAbortRef,
    sessionStatusRef,
    eventWindowRef,
    skippedStepsThroughRef,
    oldestSequenceRef,
    newestSequenceRef,
    lastSequenceRef,
    hasNewerRef,
    initialWindowLoadedRef,
    setInitialHistoryReady,
    setError,
    viewModeRef,
    setNewerError,
    setSessionStatusProjection,
    setEventWindow,
    setHasNewer,
    setViewMode,
  ]);

  const loadNewer = useCallback(async (): Promise<boolean> => {
    if (!ownsNavigation() || !sessionId || navigationBusy() || !hasNewerRef.current) {
      return false;
    }
    const afterSequence = newestSequenceRef.current;
    if (afterSequence === null) {
      hasNewerRef.current = false;
      setHasNewer(false);
      return false;
    }
    const generation = navigationGenerationRef.current;
    const isCurrent = () => ownsNavigation() && navigationGenerationRef.current === generation;
    loadingNewerRef.current = true;
    setLoadingNewer(true);
    let published = false;
    try {
      const window = await loadForwardEventWindow(t, client, workspaceId, sessionId, {
        after: afterSequence,
        pageSize: SESSION_HISTORY_PAGE_SIZE,
        targetGroups: NEWER_GROUP_TARGET,
        maxFetches: NEWER_FETCH_CAP,
        filteredPageCap: FILTERED_PAGE_CAP,
        isCurrent,
        filter: historyFilter,
      });
      if (!isCurrent()) {
        return false;
      }
      if (window.events.length === 0) {
        if (window.hasNewer && window.scanCursor > afterSequence) {
          // Every row read was dropped (a fallback read): continue above them.
          newestSequenceRef.current = window.scanCursor;
          return true;
        }
        setNewerError(null);
        hasNewerRef.current = false;
        setHasNewer(false);
        // Caught up with durable history — resume the live tip stream.
        streamResumeSequenceRef.current = afterSequence;
        rejoinPendingRef.current = true;
        viewModeRef.current = "live";
        setViewMode("live");
        setStreamEpoch((epoch) => epoch + 1);
        return false;
      }
      const current = eventWindowRef.current;
      assertAppendOrder(current.events, window.events);
      const status = observeSessionStatus(window.events, sessionStatusRef);
      const previousOldest = current.events[0]?.sequence ?? null;
      // Moving forward through history: keep the newest suffix of the merge.
      const next = appendBrowserSessionEventWindow(current, window.events);
      const retained = {
        ...next,
        truncated: current.truncated || next.truncated || window.hasNewer,
      };
      const retainedOldest = retained.events[0]?.sequence ?? null;
      const retainedNewest = maxResumeSequenceOrNull(retained.events);
      if (retainedNewest === null || retainedNewest <= afterSequence) {
        throw new Error("@opengeni/react: loadNewer made no durable sequence progress");
      }
      eventWindowRef.current = retained;
      pruneStepStores(retained.events, null);
      oldestSequenceRef.current = retainedOldest;
      newestSequenceRef.current = retainedNewest;
      // Evicting the start while paging forward re-arms hasOlder.
      if (
        retainedOldest !== null &&
        (previousOldest === null ||
          retainedOldest > previousOldest ||
          (retained.truncated &&
            retained.events[0]?.type !== "session.created" &&
            retainedOldest > 1))
      ) {
        hasOlderRef.current = true;
      }
      const rearmedOlder = hasOlderRef.current;
      const highWater = Math.max(lastSequenceRef.current, retainedNewest);
      lastSequenceRef.current = highWater;
      const newer = window.hasNewer || retainedNewest < highWater;
      hasNewerRef.current = newer;
      let resumeLive = false;
      if (!newer) {
        streamResumeSequenceRef.current = retainedNewest;
        rejoinPendingRef.current = true;
        viewModeRef.current = "live";
        resumeLive = true;
      }
      loadingNewerRef.current = false;
      setNewerError(null);
      startTransition(() => {
        if (status !== undefined) {
          setSessionStatusProjection(status);
        }
        setEventWindow(retained);
        setHasOlder(rearmedOlder);
        setHasNewer(newer);
        if (resumeLive) {
          setViewMode("live");
          setStreamEpoch((epoch) => epoch + 1);
        }
        setLoadingNewer(false);
      });
      published = true;
      return newer;
    } catch (reason) {
      // A settled request from an old navigation lifetime is not a failure of
      // the current session. Preserve current loading/error state as well.
      if (!isCurrent()) {
        return false;
      }
      setNewerError(normalizeError(reason));
      // Keep authorization and integrity failures actionable for callers;
      // timeline-owned invocations attach their own explicit recovery UI.
      throw reason;
    } finally {
      if (!published && isCurrent()) {
        loadingNewerRef.current = false;
        setLoadingNewer(false);
      }
    }
  }, [
    navigationBusy,
    client,
    workspaceId,
    sessionId,
    ownsNavigation,
    t,
    historyFilter,
    pruneStepStores,
    hasNewerRef,
    newestSequenceRef,
    setHasNewer,
    navigationGenerationRef,
    loadingNewerRef,
    setLoadingNewer,
    setNewerError,
    streamResumeSequenceRef,
    rejoinPendingRef,
    viewModeRef,
    setViewMode,
    setStreamEpoch,
    eventWindowRef,
    sessionStatusRef,
    oldestSequenceRef,
    hasOlderRef,
    lastSequenceRef,
    setSessionStatusProjection,
    setEventWindow,
    setHasOlder,
  ]);

  const jumpToSequence = useCallback(
    async (sequence: number, navigationOptions?: { signal?: AbortSignal }): Promise<boolean> => {
      const signal = navigationOptions?.signal;
      if (!ownsNavigation() || !sessionId || !Number.isSafeInteger(sequence) || sequence < 1)
        return false;
      // A navigation that was already cancelled (for example Find closed before
      // the caller could react) must not disturb any current view state.
      if (signal?.aborted) return false;
      // Explicit targets supersede both other targets and adjacent-page requests.
      const generation = ++navigationGenerationRef.current;
      setQuestionEvidence(null);
      const current = () => generation === navigationGenerationRef.current && ownsNavigation();
      const previousMode = viewModeRef.current;
      streamAbortRef.current?.abort();
      generationRef.current += 1;
      viewModeRef.current = "history";
      setViewMode("history");
      loadingOlderRef.current = loadingNewerRef.current = loadingOldestRef.current = false;
      setLoadingOlder(false);
      setLoadingNewer(false);
      setLoadingOldest(false);
      loadingTargetRef.current = true;
      setLoadingTarget(true);
      let published = false;
      // A cancelled jump lets go at once, also of a request that never
      // answers, and the view it left goes on.
      const cancelled = new Promise<never>((_, reject) =>
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true }),
      );
      try {
        const around = (filter: HistoryFilter | undefined) =>
          Promise.race([
            cancelled,
            Promise.all([
              loadPreviousPage(client, workspaceId, sessionId, sequence + 1, {
                pageSize: 128,
                filter,
              }),
              loadNextPage(client, workspaceId, sessionId, sequence, { pageSize: 128, filter }),
            ]),
          ]);
        let [before, following] = await around(historyFilter);
        // A step target (for example a Find match in a tool output) is read
        // with its neighbouring steps, as before conversation-first history.
        if (historyFilter && current() && !before.some((event) => event.sequence === sequence)) {
          [before, following] = await around(undefined);
        }
        // Close-during-fetch fence: a pending jump must not replace the window
        // after its owner (for example ConversationFind) has gone away. The
        // finally block still settles loadingTarget for this generation.
        if (signal?.aborted) return false;
        if (!current()) return false;
        if (!before.some((event) => event.sequence === sequence)) return false;
        // Bound each side, keeping the target even if its message alone exceeds
        // the ordinary byte budget. Never evict the very event being navigated to.
        const prefix = boundBrowserSessionEventWindow(before, {
          direction: "newest",
          maxBytes: SESSION_EVENT_BROWSER_MAX_BYTES / 2,
        });
        const retained = boundBrowserSessionEventWindow([...prefix.events, ...following], {
          direction: "oldest",
        });
        if (!retained.events.some((event) => event.sequence === sequence)) return false;
        streamAbortRef.current?.abort();
        generationRef.current += 1;
        const status = observeSessionStatus(retained.events, sessionStatusRef);
        const previous = eventWindowRef.current.events;
        eventWindowRef.current = retained;
        pruneStepStores(retained.events, previous);
        oldestSequenceRef.current = retained.events[0]!.sequence;
        newestSequenceRef.current = maxResumeSequenceOrNull(retained.events);
        lastSequenceRef.current = Math.max(lastSequenceRef.current, newestSequenceRef.current ?? 0);
        hasOlderRef.current = !isLogStart(retained.events[0]!);
        // Compact/byte-bounded pages may be short despite more durable history.
        // Only an empty forward page proves the end (same rule as loadNewer).
        hasNewerRef.current =
          following.length > 0 ||
          retained.truncated ||
          (newestSequenceRef.current ?? 0) < lastSequenceRef.current;
        initialWindowLoadedRef.current = true;
        setInitialHistoryReady(true);
        setError(null);
        viewModeRef.current = "history";
        setEventWindow(retained);
        setHasOlder(hasOlderRef.current);
        setHasNewer(hasNewerRef.current);
        setInitialLoading(false);
        setViewMode("history");
        setNewerError(null);
        if (status !== undefined) setSessionStatusProjection(status);
        published = true;
        return true;
      } catch (reason) {
        if (!current() || signal?.aborted) return false;
        throw reason;
      } finally {
        if (current()) {
          loadingTargetRef.current = false;
          setLoadingTarget(false);
          if (!published && previousMode === "live") {
            viewModeRef.current = "live";
            setViewMode("live");
            setStreamEpoch((epoch) => epoch + 1);
          }
        }
      }
    },
    [
      client,
      workspaceId,
      sessionId,
      ownsNavigation,
      historyFilter,
      pruneStepStores,
      navigationGenerationRef,
      setQuestionEvidence,
      viewModeRef,
      streamAbortRef,
      generationRef,
      setViewMode,
      loadingOlderRef,
      loadingNewerRef,
      loadingOldestRef,
      setLoadingOlder,
      setLoadingNewer,
      setLoadingOldest,
      loadingTargetRef,
      setLoadingTarget,
      sessionStatusRef,
      eventWindowRef,
      oldestSequenceRef,
      newestSequenceRef,
      lastSequenceRef,
      hasOlderRef,
      hasNewerRef,
      initialWindowLoadedRef,
      setInitialHistoryReady,
      setError,
      setEventWindow,
      setHasOlder,
      setHasNewer,
      setInitialLoading,
      setNewerError,
      setSessionStatusProjection,
      setStreamEpoch,
    ],
  );

  const jumpToLatestQuestion = useCallback(
    async (questionOptions?: LatestQuestionOptions): Promise<number | null> => {
      if (!sessionId || !ownsNavigation()) return null;
      let generation = navigationGenerationRef.current;
      const current = () => ownsNavigation() && generation === navigationGenerationRef.current;
      try {
        // Optional action code stays off the session-open path. Capture identity
        // before the import and fence its completion just like network reads.
        const { resolveLatestQuestion } = await import("../latest-question");
        if (!current()) return null;
        const destination = await resolveLatestQuestion(t, {
          client,
          workspaceId,
          sessionId,
          isCurrent: current,
          resumeSequence: maxResumeSequence,
          options: questionOptions,
        });
        if (!destination || !current()) return null;
        if (!eventWindowRef.current.events.some((event) => event.sequence === destination.anchor)) {
          const navigation = jumpToSequence(destination.anchor);
          generation = navigationGenerationRef.current;
          if (!(await navigation) || !current()) return null;
        }
        setQuestionEvidence({
          client,
          streamKey,
          anchor: destination.anchor,
          events: destination.events,
        });
        return destination.questionSequence;
      } catch (reason) {
        if (!current()) return null;
        throw reason;
      }
    },
    [
      client,
      workspaceId,
      sessionId,
      streamKey,
      ownsNavigation,
      jumpToSequence,
      t,
      navigationGenerationRef,
      eventWindowRef,
      setQuestionEvidence,
    ],
  );

  const jumpToLatest = useCallback(async (): Promise<void> => {
    // An old host retry closure must not clear a replacement session's error
    // or abort its live feed before the passive effect cleanup has run.
    if (!ownsNavigation()) return;
    if (!sessionId || loadingLatestRef.current) {
      return;
    }
    // Returning to the end supersedes any other move through history: scrolling
    // on starts a page by itself, and the press must not be dropped because of it.
    navigationGenerationRef.current += 1;
    setQuestionEvidence(null);
    loadingTargetRef.current = loadingOldestRef.current = false;
    loadingOlderRef.current = loadingNewerRef.current = false;
    setLoadingTarget(false);
    setLoadingOldest(false);
    setLoadingOlder(false);
    setLoadingNewer(false);
    loadingLatestRef.current = true;
    setLoadingLatest(true);
    setNewerError(null);
    setError(null);
    let published = false;
    try {
      streamAbortRef.current?.abort();
      hasNewerRef.current = false;
      hasOlderRef.current = false;
      newestSequenceRef.current = null;
      oldestSequenceRef.current = null;
      eventWindowRef.current = EMPTY_EVENT_WINDOW;
      initialWindowLoadedRef.current = false;
      streamResumeSequenceRef.current = after;
      viewModeRef.current = "live";
      loadingLatestRef.current = false;
      startTransition(() => {
        setHasNewer(false);
        setHasOlder(false);
        setEventWindow(EMPTY_EVENT_WINDOW);
        setInitialLoading(true);
        setViewMode("live");
        setStreamEpoch((epoch) => epoch + 1);
        setLoadingLatest(false);
      });
      published = true;
      // Effect reloads the tip. The tip fetch itself is owned by the effect.
      await Promise.resolve();
    } finally {
      if (!published) {
        loadingLatestRef.current = false;
        setLoadingLatest(false);
      }
    }
  }, [
    after,
    sessionId,
    ownsNavigation,
    loadingTargetRef,
    loadingOldestRef,
    loadingOlderRef,
    loadingNewerRef,
    navigationGenerationRef,
    setLoadingTarget,
    setLoadingOldest,
    setLoadingOlder,
    setLoadingNewer,
    setQuestionEvidence,
    loadingLatestRef,
    setLoadingLatest,
    setNewerError,
    setError,
    streamAbortRef,
    hasNewerRef,
    hasOlderRef,
    newestSequenceRef,
    oldestSequenceRef,
    eventWindowRef,
    initialWindowLoadedRef,
    streamResumeSequenceRef,
    viewModeRef,
    setHasNewer,
    setHasOlder,
    setEventWindow,
    setInitialLoading,
    setViewMode,
    setStreamEpoch,
  ]);

  return { loadOlder, loadOldest, loadNewer, jumpToSequence, jumpToLatestQuestion, jumpToLatest };
}
