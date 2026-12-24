import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isAuthoritativeQueuedTurn } from "../queued-turns";
import type { ComposerOptimisticMessage } from "./use-composer/operation-memory";
import type { UseTurnQueueResult } from "./use-turn-queue";

/** Another change that takes a queued message out of Steer-all; a move does not. */
function actedOn(kind: ReturnType<UseTurnQueueResult["mutationFor"]>): boolean {
  return kind !== null && kind !== "move";
}

/**
 * Shared queue chip for web and native. Take the messages waiting at the
 * click, not the ones that happen to be there when a send or move settles.
 * The controller issues one command in queue order. Row actions remain single.
 */
export function useSteerAllQueued(
  queue: UseTurnQueueResult,
  messages: readonly ComposerOptimisticMessage[] | undefined,
  enabled: boolean,
) {
  const { queue: turns, mutationFor, snapshot, mutating, steerTurn, steerTurns } = queue;
  const queuedTurns = useMemo(
    () => turns.filter((turn) => isAuthoritativeQueuedTurn(turn, mutationFor)),
    [mutationFor, turns],
  );
  const queuedTurnIds = useMemo(() => new Set(queuedTurns.map((turn) => turn.id)), [queuedTurns]);
  const optimisticQueued = useMemo(
    () =>
      (messages ?? []).filter(
        (message) =>
          message.delivery === "send" &&
          message.destination === "queue" &&
          (!message.turnId || !queuedTurnIds.has(message.turnId)) &&
          !(
            message.turnId &&
            message.appliedQueueVersion != null &&
            snapshot &&
            snapshot.version >= message.appliedQueueVersion
          ),
      ),
    [messages, snapshot, queuedTurnIds],
  );
  const steerableTurnIds = queuedTurns
    .filter((turn) => !actedOn(mutationFor(turn.id)))
    .map((turn) => turn.id);
  const placingMessages = optimisticQueued.filter((message) => message.state !== "failed");
  const total = steerableTurnIds.length + placingMessages.length;
  // Hosts without the bulk command retain the one-message action.
  const count = steerTurns ? total : Math.min(1, total);

  // Confirmed turns, then just-sent clientEventId -> turn id once known.
  const [request, setRequest] = useState<{
    turnIds: readonly string[];
    pending: ReadonlyMap<string, string | null>;
  } | null>(null);
  const steerRef = useRef({ steerTurn, steerTurns });
  steerRef.current = { steerTurn, steerTurns };
  const fire = useCallback((turnIds: readonly string[]) => {
    if (turnIds.length === 0) return;
    const { steerTurn: one, steerTurns: many } = steerRef.current;
    if (turnIds.length === 1 || !many) void one(turnIds[turnIds.length - 1]!);
    else void many(turnIds);
  }, []);
  useEffect(() => {
    if (!request) return;
    if (!enabled) {
      setRequest(null);
      return;
    }
    const next = new Map<string, string | null>();
    const landed: string[] = [];
    let placing = false;
    // An edit, Up recall, delete or Steer already acting on one of them wins
    // for it; a move is waited for below so the order stays as sent.
    const turnIds = request.turnIds.filter((turnId) => !actedOn(mutationFor(turnId)));
    for (const [clientEventId, knownTurnId] of request.pending) {
      const message = (messages ?? []).find(
        (candidate) => candidate.clientEventId === clientEventId,
      );
      // Gone means the turn started or was withdrawn; failed means nothing waits.
      if (!message || message.state === "failed") continue;
      const turnId = message.turnId ?? knownTurnId;
      if (turnId && queuedTurnIds.has(turnId)) {
        if (actedOn(mutationFor(turnId))) continue;
        landed.push(turnId);
        next.set(clientEventId, turnId);
        continue;
      }
      const stillPlacing = optimisticQueued.some(
        (candidate) => candidate.clientEventId === clientEventId,
      );
      // The queue read caught up without it waiting there: already started.
      if (!stillPlacing) continue;
      placing = true;
      next.set(clientEventId, turnId);
    }
    if (placing || mutating) {
      const changed =
        turnIds.length !== request.turnIds.length ||
        next.size !== request.pending.size ||
        [...next].some(([clientEventId, turnId]) => request.pending.get(clientEventId) !== turnId);
      if (changed) setRequest({ turnIds, pending: next });
      return;
    }
    setRequest(null);
    fire([...new Set([...turnIds, ...landed])].filter((turnId) => queuedTurnIds.has(turnId)));
  }, [enabled, fire, messages, mutating, mutationFor, optimisticQueued, queuedTurnIds, request]);

  const pending = request !== null || turns.some((turn) => mutationFor(turn.id) === "steer");
  const disabled = !enabled || pending || count === 0;
  function steer() {
    if (disabled) return;
    if (placingMessages.length === 0 && !mutating) {
      fire(steerableTurnIds);
      return;
    }
    setRequest(
      (current) =>
        current ?? {
          turnIds: steerableTurnIds,
          pending: new Map(
            placingMessages.map(({ clientEventId }) => [clientEventId, null] as const),
          ),
        },
    );
  }
  return { queuedTurns, optimisticQueued, placingMessages, count, pending, disabled, steer };
}
