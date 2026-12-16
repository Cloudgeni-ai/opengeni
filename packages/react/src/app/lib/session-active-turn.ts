// A chat's detail read names the turn that was active when it was taken. The
// event stream reports that turn's end before the next read answers, and the
// header already reads the newer status; the composer must agree, or Pause
// and the queued Send stay beside "Done" until the read catches up.

const TURN_ENDED_TYPES = new Set(["turn.completed", "turn.failed", "turn.cancelled"]);

type TurnEventLike = { type: string; sequence: number; turnId?: string | null | undefined };

/**
 * The read's active turn, or null once an event newer than the read
 * (`readSequence`) says that turn ended.
 */
export function activeTurnAfterEvents(
  activeTurnId: string | null,
  readSequence: number,
  events: readonly TurnEventLike[],
): string | null {
  if (activeTurnId === null) return null;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!;
    if (
      event.sequence > readSequence &&
      event.turnId === activeTurnId &&
      TURN_ENDED_TYPES.has(event.type)
    ) {
      return null;
    }
  }
  return activeTurnId;
}

/** The sequence of the newest event that ended a turn, or null when none has. */
export function latestTurnEndSequence(events: readonly TurnEventLike[]): number | null {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!;
    if (TURN_ENDED_TYPES.has(event.type)) return event.sequence;
  }
  return null;
}
