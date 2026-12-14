// Queue membership is shared by the session-only controller and both views.
import type { SessionTurn } from "@opengeni/sdk";

export function isSteeringTurn(turn: SessionTurn): boolean {
  return turn.metadata.delivery === "steer";
}

/** A queued turn that is really waiting: not already a steer in flight. */
export function isAuthoritativeQueuedTurn(
  turn: SessionTurn,
  mutationFor: (turnId: string) => string | null,
): boolean {
  return !isSteeringTurn(turn) && mutationFor(turn.id) !== "steer";
}

export function countAuthoritativeQueuedTurns(
  turns: readonly SessionTurn[],
  mutationFor: (turnId: string) => string | null,
): number {
  return turns.filter((turn) => isAuthoritativeQueuedTurn(turn, mutationFor)).length;
}
