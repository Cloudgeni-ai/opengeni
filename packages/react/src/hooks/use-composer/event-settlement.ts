import type { SessionEvent } from "@opengeni/sdk";
import { promptRoutingFromAcceptedEvent } from "./draft-payload";
import type { OptimisticSendOperation } from "./operation-memory";
import type { ComposerSteeringState } from "./types";

const STEERING_SETTLEMENT_EVENT_TYPES = new Set([
  "turn.started",
  "turn.completed",
  "turn.failed",
  "turn.cancelled",
  "turn.superseded",
]);

export function isSteeringSettlementEvent(event: SessionEvent): boolean {
  return STEERING_SETTLEMENT_EVENT_TYPES.has(event.type);
}

export function steeringAcceptedEvent(
  steering: ComposerSteeringState,
  events: readonly SessionEvent[],
): SessionEvent | undefined {
  return events.find(
    (event) =>
      event.type === "user.message" &&
      steering.clientEventId !== null &&
      event.clientEventId === steering.clientEventId,
  );
}

function promptTurnIdForTrigger(
  triggerEventId: string | null | undefined,
  events: readonly SessionEvent[],
): string | null {
  if (!triggerEventId) return null;
  const queued = events.find((event) => {
    if (event.type !== "turn.queued") return false;
    const payload = event.payload;
    return (
      typeof payload === "object" &&
      payload !== null &&
      "triggerEventId" in payload &&
      payload.triggerEventId === triggerEventId
    );
  });
  if (!queued) return null;
  if (queued.turnId) return queued.turnId;
  const payload = queued.payload;
  return typeof payload === "object" &&
    payload !== null &&
    "turnId" in payload &&
    typeof payload.turnId === "string"
    ? payload.turnId
    : null;
}

export function steeringSettledByEvents(
  steering: ComposerSteeringState,
  events: readonly SessionEvent[],
): boolean {
  const acceptedEventId =
    steering.triggerEventId ?? steeringAcceptedEvent(steering, events)?.id ?? null;
  return events.some((event) => {
    if (steering.turnId && event.turnId === steering.turnId && isSteeringSettlementEvent(event)) {
      return true;
    }
    if (event.type !== "turn.started" || !acceptedEventId) return false;
    const payload = event.payload;
    return (
      typeof payload === "object" &&
      payload !== null &&
      "triggerEventId" in payload &&
      payload.triggerEventId === acceptedEventId
    );
  });
}

/**
 * Why each unsent message waits, in order: the first one held for a
 * connection waits for it; everything behind it, or behind a failed message
 * (or one being edited), waits its turn.
 */
export function optimisticSendWaiting(
  operations: readonly OptimisticSendOperation[],
  holds: ReadonlyMap<string, { offline: boolean }>,
): Map<string, "connection" | "earlier"> {
  const waiting = new Map<string, "connection" | "earlier">();
  let blocked = false;
  for (const operation of operations) {
    if (operation.state === "failed") {
      blocked = true;
      continue;
    }
    if (operation.state !== "sending") continue;
    if (blocked) {
      waiting.set(operation.clientEventId, "earlier");
    } else if (holds.get(operation.clientEventId)?.offline ?? operation.heldOffline === true) {
      blocked = true;
      waiting.set(operation.clientEventId, "connection");
    }
  }
  return waiting;
}

export function reconcileOptimisticSendFromEvents(
  operation: OptimisticSendOperation,
  events: readonly SessionEvent[],
): { operation: OptimisticSendOperation; admitted: boolean; settled: boolean } {
  const accepted = events.find(
    (event) => event.type === "user.message" && event.clientEventId === operation.clientEventId,
  );
  const triggerEventId = operation.triggerEventId ?? accepted?.id ?? null;
  const turnId = operation.turnId ?? promptTurnIdForTrigger(triggerEventId, events);
  const acceptedRouting = promptRoutingFromAcceptedEvent(accepted ?? null);
  const destination =
    acceptedRouting === "queued_for_execution"
      ? "queue"
      : acceptedRouting === "accepted_for_execution" || acceptedRouting === "accepted_for_steering"
        ? "chat"
        : operation.destination;
  const needsAdmissionUpdate =
    accepted !== undefined &&
    (operation.state !== "queued" ||
      operation.destination !== destination ||
      operation.triggerEventId !== triggerEventId ||
      operation.turnId !== turnId ||
      operation.error !== undefined ||
      operation.outcomeUnknown !== false);
  const reconciled: OptimisticSendOperation = needsAdmissionUpdate
    ? {
        ...operation,
        state: "queued",
        destination,
        triggerEventId,
        turnId,
        error: undefined,
        outcomeUnknown: false,
      }
    : operation;
  const withdrawnFromQueue = events.some((event) => {
    if (event.type !== "session.queue.changed" || !turnId) return false;
    const payload = event.payload;
    if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return false;
    const record = payload as Record<string, unknown>;
    return (
      record.turnId === turnId && (record.operation === "edit" || record.operation === "delete")
    );
  });
  return {
    operation: reconciled,
    admitted: accepted !== undefined,
    // Edit/Delete atomically withdraw the queued turn. Keeping its optimistic
    // send alive after that point lets its old `newerShadow` become the newest
    // composer draft again when a later turn settles, duplicating submitted
    // text. The queue mutation is the durable terminal fact for this send.
    settled:
      withdrawnFromQueue ||
      steeringSettledByEvents(
        {
          phase: "accepted",
          text: reconciled.text,
          clientEventId: reconciled.clientEventId,
          triggerEventId: reconciled.triggerEventId ?? null,
          turnId: reconciled.turnId ?? null,
        },
        events,
      ),
  };
}
