import type { SessionEvent, SessionStatus } from "@opengeni/sdk";
import { asRecord } from "./values";

export function lastTurnEndPayload(events: SessionEvent[]): Record<string, unknown> | null {
  const ordered = [...events].sort((a, b) => a.sequence - b.sequence);
  for (let index = ordered.length - 1; index >= 0; index -= 1) {
    const event = ordered[index];
    if (
      event?.type !== "turn.completed" &&
      event?.type !== "turn.failed" &&
      event?.type !== "turn.cancelled"
    ) {
      continue;
    }
    return asRecord(event.payload);
  }
  return null;
}

/** The latest session status carried in the event log, if any. */
export function sessionStatusFromEvents(events: SessionEvent[]): SessionStatus | null {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event?.type !== "session.status.changed") {
      continue;
    }
    const status = asRecord(event.payload).status;
    if (isSessionStatus(status)) {
      return status;
    }
  }
  return null;
}

const SESSION_STATUSES: readonly SessionStatus[] = [
  "queued",
  "running",
  "idle",
  "requires_action",
  "recovering",
  "waiting_capacity",
  "failed",
  "cancelled",
];

/** Statuses that demand the reader's attention and so earn a timeline divider. */
export const ATTENTION_STATUSES: ReadonlySet<SessionStatus> = new Set([
  "requires_action",
  "failed",
  "cancelled",
]);

export function isSessionStatus(value: unknown): value is SessionStatus {
  return typeof value === "string" && (SESSION_STATUSES as readonly string[]).includes(value);
}

/** Lifecycle evidence that a capacity wait is over. */
export function endsCapacityWait(event: SessionEvent, payload: Record<string, unknown>): boolean {
  if (event.duplicateOfEventId || (event.turnAssociation && event.turnAssociation !== "current"))
    return false;
  switch (event.type) {
    case "codex.capacity.resumed":
    case "codex.capacity.superseded":
    case "turn.completed":
    case "turn.failed":
    case "turn.cancelled":
    case "turn.superseded":
      return true;
    case "session.status.changed":
      return isSessionStatus(payload.status) && payload.status !== "waiting_capacity";
    default:
      return false;
  }
}
