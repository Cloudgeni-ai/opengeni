import type { ChatClient, SessionEvent } from "@opengeni/sdk";
import { useCallback, useEffect, useRef } from "react";
import type { EmbeddedSessionClientLike } from "../../client";
import { markTurnlessOutputGap } from "../turnless-output-gaps";
import { readEventPage } from "./event-page";
import type { EventFields } from "./fields";
import { notePresentedCalls } from "./presented-outputs";
import { type StartupTurns, emptyStartupTurns, noteStartupTurns } from "./startup-turns";
import {
  SESSION_TURN_STEP_PAGE_SIZE,
  type TurnStepStore,
  type TurnStepStores,
  appendStepEvents,
  appendTurnlessSteps,
  boundStepStores,
  groupByTurn,
  stepStoreHasOlder,
  trimLiveStepTail,
  turnHasHiddenSequences,
  turnStepLowerBound,
  withTurnlessSteps,
} from "./step-stores";
import {
  TURN_STEP_READ_TYPES,
  conversationTurnBounds,
  settledTurns,
  windowTurns,
} from "./turn-bounds";

/** The steps inside a turn: following live ones and loading finished ones when they are opened. */
export function useTurnSteps({
  fields,
  sessionId,
  client,
  workspaceId,
  enabled,
  after,
  fullReplay,
}: {
  fields: EventFields;
  sessionId: string | null | undefined;
  client: EmbeddedSessionClientLike<ChatClient>;
  workspaceId: string;
  enabled: boolean;
  after: number;
  fullReplay: boolean;
}) {
  const {
    ownsNavigation,
    setQuestionEvidence,
    setNewerError,
    setLoadingOlder,
    setLoadingNewer,
    setLoadingOldest,
    setLoadingTarget,
    loadingTargetRef,
    loadingOlderRef,
    loadingNewerRef,
    loadingOldestRef,
    navigationGenerationRef,
    eventWindowRef,
    setStepStores,
    stepStoresRef,
    setTurnlessSteps,
    turnlessStepsRef,
    renderedTurnlessRef,
    stepGenerationRef,
    stepRequestRef,
    retainedTurnsRef,
    turnStepHandlesRef,
    presentedCallIdsRef,
    presentedScanRef,
    startupRef,
    setPresentedOutputs,
    presentedRequestedRef,
  } = fields;

  const commitStepStores = useCallback(
    (next: TurnStepStores) => {
      stepStoresRef.current = next;
      setStepStores(next);
    },
    [stepStoresRef, setStepStores],
  );

  /**
   * Keep the steps that are still whole for a new `window`: only turns in it,
   * and, when live continuity broke, only turns already settled in the window
   * before the break (`sealedBy`). A turn still working then may have written
   * steps this browser never saw; it reloads them when opened. `rereading` is
   * a working turn whose tail is read again right after: its steps stay on
   * screen until that read replaces them. Presented results of turns that
   * left the window go too.
   */
  const pruneStepStores = useCallback(
    (
      window: readonly SessionEvent[],
      sealedBy: readonly SessionEvent[] | null,
      rereading: string | null = null,
    ) => {
      const present = windowTurns(window);
      const settled = sealedBy ? settledTurns(sealedBy) : null;
      const next = new Map<string, TurnStepStore>();
      for (const [turnId, store] of stepStoresRef.current) {
        // A dropped store also retires its read in flight (see requestId).
        if (present.has(turnId) && (!settled || settled.has(turnId) || turnId === rereading)) {
          next.set(turnId, store);
        }
      }
      if (next.size !== stepStoresRef.current.size) commitStepStores(next);
      // After a break, results still missing are read again; otherwise only
      // reads for turns that left the window are forgotten (reads in flight
      // for the rest carry on).
      if (sealedBy) {
        presentedRequestedRef.current = new Map();
      } else {
        for (const [callId, request] of presentedRequestedRef.current) {
          if (request.turnId && !present.has(request.turnId)) {
            presentedRequestedRef.current.delete(callId);
          }
        }
      }
      setPresentedOutputs((current) => {
        let kept: Map<string, SessionEvent> | null = null;
        for (const [callId, output] of current) {
          if (output.turnId && present.has(output.turnId)) continue;
          kept ??= new Map(current);
          kept.delete(callId);
        }
        return kept ?? current;
      });
    },
    [commitStepStores, stepStoresRef, presentedRequestedRef, setPresentedOutputs],
  );

  const presentedCallIds = useCallback(
    (event: SessionEvent): ReadonlySet<string> => {
      const ids = presentedCallIdsRef.current;
      if (event.type === "agent.toolCall.created") {
        notePresentedCalls([event], ids);
      } else if (event.type === "agent.toolCall.output") {
        const payload = event.payload as Record<string, unknown> | null;
        const windowEvents = eventWindowRef.current.events;
        if (
          typeof payload?.id === "string" &&
          !ids.has(payload.id) &&
          presentedScanRef.current !== windowEvents
        ) {
          // Presented calls loaded with history: scan once per window.
          presentedScanRef.current = windowEvents;
          notePresentedCalls(windowEvents, ids);
        }
      }
      return ids;
    },
    [presentedCallIdsRef, eventWindowRef, presentedScanRef],
  );

  /** The turns whose live model request rows are still conversation. */
  const startupTurns = useCallback((): StartupTurns => {
    const windowEvents = eventWindowRef.current.events;
    if (startupRef.current.window !== windowEvents) {
      // History replaced or trimmed the window: read it again once.
      const state = emptyStartupTurns();
      noteStartupTurns(windowEvents, state);
      state.window = windowEvents;
      startupRef.current = state;
    }
    return startupRef.current;
  }, [eventWindowRef, startupRef]);

  const appendLiveSteps = useCallback(
    (steps: readonly SessionEvent[]) => {
      if (steps.some((event) => !event.turnId)) {
        const incoming = steps.filter((event) => !event.turnId);
        const turnless = appendTurnlessSteps(turnlessStepsRef.current, incoming);
        // A burst larger than the tail dropped rows no render showed: the
        // terminal re-reads them.
        const rendered = renderedTurnlessRef.current;
        if (!rendered.marked && turnless.appended - rendered.appended > turnless.events.length) {
          rendered.marked = true;
          if (sessionId) markTurnlessOutputGap(workspaceId, sessionId);
        }
        turnlessStepsRef.current = turnless;
        setTurnlessSteps(turnless);
      }
      const windowEvents = withTurnlessSteps(
        eventWindowRef.current.events,
        turnlessStepsRef.current,
      );
      const next = new Map(stepStoresRef.current);
      const now = Date.now();
      for (const [turnId, events] of groupByTurn(steps)) {
        const existing = next.get(turnId);
        const store: TurnStepStore = existing ?? {
          events: [],
          bytes: 2,
          // Earlier steps exist when the window skips sequences between the
          // turn's start and this first live step.
          hasOlder: turnHasHiddenSequences(windowEvents, turnId, events[0]!.sequence),
          cursor: null,
          floor: null,
          pinned: null,
          loading: false,
          error: false,
          touched: now,
          requestId: 0,
        };
        let updated: TurnStepStore = { ...store, ...appendStepEvents(store, events), touched: now };
        if (!retainedTurnsRef.current.get(turnId)) updated = trimLiveStepTail(updated);
        next.set(turnId, updated);
      }
      commitStepStores(boundStepStores(next, retainedTurnsRef.current));
    },
    [
      commitStepStores,
      workspaceId,
      sessionId,
      turnlessStepsRef,
      renderedTurnlessRef,
      setTurnlessSteps,
      eventWindowRef,
      stepStoresRef,
      retainedTurnsRef,
    ],
  );

  /**
   * Read a turn's newest unloaded steps: the latest page when none are
   * loaded, else the page before the oldest loaded step. `before` pins the
   * read's upper bound (the durable head when rejoining a working turn) and
   * replaces whatever was loaded or loading.
   */
  const loadTurnSteps = useCallback(
    (turnId: string, before?: number) => {
      if (!ownsNavigation() || !sessionId || fullReplay) return;
      const current = stepStoresRef.current.get(turnId);
      // Retrying a failed pinned read reads the same tail again: continuing
      // below the loaded steps would leave the gap above them unread.
      const pinnedUpper =
        before ?? (current?.error && current.pinned !== null ? current.pinned : undefined);
      const pinned = pinnedUpper !== undefined;
      if (!pinned && current?.loading) return;
      const bounds = conversationTurnBounds(eventWindowRef.current.events).get(turnId);
      if (!bounds) return;
      if (!pinned && current && !stepStoreHasOlder(current, bounds) && !current.error) return;
      const upper =
        pinnedUpper ??
        current?.cursor ??
        current?.events[0]?.sequence ??
        (bounds.terminal !== null ? bounds.terminal + 1 : Number.MAX_SAFE_INTEGER);
      // Without the turn's start in the window (it begins mid-turn), the read
      // reaches back to the previous turn and stops at another turn's steps.
      const exactStart = bounds.started !== null;
      const lower = turnStepLowerBound(bounds);
      const generation = stepGenerationRef.current;
      const requestId = ++stepRequestRef.current;
      const isCurrent = () =>
        ownsNavigation() &&
        generation === stepGenerationRef.current &&
        stepStoresRef.current.get(turnId)?.requestId === requestId;
      // A pinned read (rejoining the tip) keeps the loaded steps on screen
      // while it runs, then replaces them (see below).
      const base: TurnStepStore = current ?? {
        events: [],
        bytes: 2,
        hasOlder: true,
        cursor: null,
        floor: null,
        pinned: null,
        loading: false,
        error: false,
        touched: 0,
        requestId,
      };
      commitStepStores(
        new Map(stepStoresRef.current).set(turnId, {
          ...base,
          pinned: pinned ? upper : null,
          loading: true,
          error: false,
          touched: Date.now(),
          requestId,
        }),
      );
      void readEventPage(client, workspaceId, sessionId, {
        // Bookkeeping too, whichever read built this window: rows it already
        // holds (a fallback read keeps them) merge once by id.
        includeTypes: [...TURN_STEP_READ_TYPES],
        after: Math.max(0, lower),
        before: upper,
        direction: "before",
        limit: SESSION_TURN_STEP_PAGE_SIZE,
        compact: true,
        payloadMode: "full",
        // Large tool outputs arrive as bounded previews; a row reads its
        // exact output when the reader needs it (see useToolOutputReads).
        toolOutputs: "preview",
      }).then(
        (page) => {
          if (!isCurrent()) return;
          const own = page.events.filter((event) => event.turnId === turnId);
          const latest = stepStoresRef.current.get(turnId)!;
          // A pinned page replaces what was loaded (merging a newest page into
          // older loaded steps could hide the steps between them); live steps
          // that arrived during the read stay.
          const merged = pinned
            ? appendStepEvents(
                { events: [], bytes: 2 },
                [...own, ...latest.events.filter((event) => event.sequence >= upper)].sort(
                  (left, right) => left.sequence - right.sequence,
                ),
              )
            : appendStepEvents(latest, own);
          const oldestOwn = merged.events[0]?.sequence ?? upper;
          // Turnless rows (queue changes, PTY output) say nothing about where
          // this turn starts.
          const passedStart =
            !exactStart &&
            page.events.some(
              (event) => !!event.turnId && event.turnId !== turnId && event.sequence < oldestOwn,
            );
          const moreBelow = !passedStart && (page.hasMore ?? page.events.length > 0);
          // Reaching the bottom of a guessed range (no start in the window) is
          // not final: remember where the read stopped.
          const reachedFloor = !moreBelow && !passedStart && !exactStart;
          const next = new Map(stepStoresRef.current).set(turnId, {
            ...merged,
            // A page read without a continuation fact (a client without
            // listEventPage) offers one more page until a read comes back empty.
            hasOlder: moreBelow,
            // The next page continues below this page's oldest row, even when
            // the page held only other turns' rows, or below the floor.
            cursor: reachedFloor
              ? lower + 1
              : page.events.reduce((oldest, event) => Math.min(oldest, event.sequence), upper),
            floor: reachedFloor ? lower : null,
            pinned: null,
            loading: false,
            error: false,
            touched: Date.now(),
            requestId,
          });
          commitStepStores(boundStepStores(next, retainedTurnsRef.current));
        },
        () => {
          if (!isCurrent()) return;
          const latest = stepStoresRef.current.get(turnId)!;
          commitStepStores(
            new Map(stepStoresRef.current).set(turnId, { ...latest, loading: false, error: true }),
          );
        },
      );
    },
    [
      client,
      workspaceId,
      sessionId,
      fullReplay,
      ownsNavigation,
      commitStepStores,
      stepStoresRef,
      eventWindowRef,
      stepGenerationRef,
      stepRequestRef,
      retainedTurnsRef,
    ],
  );
  const loadTurnStepsRef = useRef(loadTurnSteps);
  useEffect(() => {
    loadTurnStepsRef.current = loadTurnSteps;
  }, [loadTurnSteps]);

  /** Stable per-turn handles, so an open turn's loader effects run once. */
  const turnStepHandle = useCallback(
    (turnId: string) => {
      let handle = turnStepHandlesRef.current.get(turnId);
      if (!handle) {
        const retained = retainedTurnsRef.current;
        handle = {
          load: () => loadTurnStepsRef.current(turnId),
          retain: () => {
            retained.set(turnId, (retained.get(turnId) ?? 0) + 1);
            let released = false;
            return () => {
              if (released) return;
              released = true;
              const count = (retained.get(turnId) ?? 1) - 1;
              if (count > 0) retained.set(turnId, count);
              else retained.delete(turnId);
            };
          },
        };
        turnStepHandlesRef.current.set(turnId, handle);
      }
      return handle;
    },
    [turnStepHandlesRef, retainedTurnsRef],
  );

  // Navigation belongs to the session/client lifetime, not the transport: an
  // SSE reconnect must never cancel an in-flight history page.
  useEffect(() => {
    navigationGenerationRef.current += 1;
    setNewerError(null);
    loadingOlderRef.current = false;
    loadingNewerRef.current = false;
    loadingOldestRef.current = false;
    loadingTargetRef.current = false;
    setQuestionEvidence(null);
    setLoadingTarget(false);
    setLoadingOlder(false);
    setLoadingNewer(false);
    setLoadingOldest(false);
    return () => {
      navigationGenerationRef.current += 1;
    };
  }, [
    client,
    workspaceId,
    sessionId,
    after,
    enabled,
    fullReplay,
    navigationGenerationRef,
    setNewerError,
    loadingOlderRef,
    loadingNewerRef,
    loadingOldestRef,
    loadingTargetRef,
    setQuestionEvidence,
    setLoadingTarget,
    setLoadingOlder,
    setLoadingNewer,
    setLoadingOldest,
  ]);

  return {
    pruneStepStores,
    presentedCallIds,
    startupTurns,
    appendLiveSteps,
    loadTurnStepsRef,
    turnStepHandle,
  };
}

export type TurnSteps = ReturnType<typeof useTurnSteps>;
