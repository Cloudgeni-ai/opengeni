import { type SessionEvent, type SessionStatus, isSessionModelResponsePhase } from "@opengeni/sdk";
import { sessionStatusFromEvents } from "../../timeline/projection/session-status";

export function observeSessionStatus(
  events: readonly SessionEvent[],
  ref: { current: { sequence: number; status: SessionStatus | null } },
): SessionStatus | undefined {
  let latest: { sequence: number; status: SessionStatus } | null = null;
  for (const event of events) {
    const status = sessionStatusFromEvents([event]);
    if (status && (!latest || event.sequence >= latest.sequence)) {
      latest = { sequence: event.sequence, status };
    }
  }
  if (!latest || latest.sequence < ref.current.sequence) return undefined;
  ref.current = latest;
  return latest.status;
}

export type StartupTurns = {
  /** The window last read into this state. */
  window: readonly SessionEvent[] | null;
  /** Turns started and still waiting for their model's first response. */
  open: Set<string>;
  responded: Set<string>;
};

export function emptyStartupTurns(): StartupTurns {
  return { window: null, open: new Set(), responded: new Set() };
}

export function noteStartupTurns(events: readonly SessionEvent[], state: StartupTurns): void {
  for (const event of events) {
    const turnId = event.turnId;
    if (!turnId) continue;
    if (event.type === "turn.started") {
      if (!state.responded.has(turnId)) state.open.add(turnId);
    } else if (
      event.type === "agent.model.request" &&
      isSessionModelResponsePhase((event.payload as Record<string, unknown> | null)?.phase)
    ) {
      state.open.delete(turnId);
      state.responded.add(turnId);
    }
  }
}
