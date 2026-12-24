import {
  RUNNING_TURN_CHECK_INTERVAL_MS,
  TURN_ACTIVITY_CANCELLATION_HEARTBEAT_INTERVAL_MS,
  TURN_ACTIVITY_HEARTBEAT_INTERVAL_MS,
} from "@opengeni/core";
import type { SessionEvent } from "@opengeni/contracts";
import type { Context } from "@temporalio/activity";
import type { SessionLiveEvents } from "./session-live-events";
import type { RunningTurn, RunningTurnCheck, RunningTurnChecks } from "./running-turn-checks";

/** The events that commit with a decision to cancel a running attempt. */
const INTERRUPTION_EVENT_TYPES: ReadonlySet<string> = new Set([
  "turn.cancelled",
  "turn.superseded",
  "turn.recovery.requested",
]);
/** How long a committed interruption keeps the fast rate while the engine's cancel follows it. */
const CANCELLATION_EXPECTED_MS = 30_000;
/** The fast rate after live events start or recover: covers a decision published just before. */
const CATCH_UP_MS = 5_000;

/**
 * The one heartbeat of a running turn activity.
 *
 * Temporal answers a heartbeat with a requested cancellation, so the beat rate
 * decides how soon a Stop or Steer reaches the turn. Every beat is also a
 * request to Temporal and a write to its database. The session's live events
 * announce an interruption as it commits, and one read shared by all the turns
 * of this worker finds one whose announcement was lost unnoticed. So the turn
 * beats slowly, only to show it is alive, until either says so, and then at
 * once and fast until the cancellation is delivered. It beats fast whenever an
 * announcement could be missed: before live events are connected, while they
 * are down, and just after they recover. While the shared read is not up to
 * date, it beats as often as that read should run. The attempt's writes are
 * fenced from the commit either way. A worker shutdown reaches the turn as a
 * local signal and needs no beat.
 */
export type TurnHeartbeat = {
  /** Beat with these details from now on; the object is read at every beat. */
  run(details: Record<string, unknown>): void;
  /** Stop beating, for a deadline or a release. `run` starts it again. */
  stop(): void;
  /** A cancellation is on its way: beat now, then fast until it arrives. */
  expectCancellation(): void;
  /** Take interruptions from the session's live events. */
  listen(events: SessionLiveEvents, attemptId: string): Promise<void>;
  /** Take interruptions from the read shared by this worker's turns. */
  checkWith(checks: RunningTurnChecks, turn: RunningTurn): void;
  /** End of the activity: nothing beats or listens after this. */
  close(): void;
};

export function createTurnHeartbeat(
  context: Context | null,
  options: { now?: () => number } = {},
): TurnHeartbeat {
  const now = options.now ?? (() => performance.now());
  // A shorter timeout than usual still sees three beats before it runs out.
  const timeoutMs = context?.info?.heartbeatTimeoutMs;
  const intervalMs = () =>
    Math.min(
      check?.current() ? TURN_ACTIVITY_HEARTBEAT_INTERVAL_MS : RUNNING_TURN_CHECK_INTERVAL_MS,
      timeoutMs ? timeoutMs / 3 : Number.POSITIVE_INFINITY,
    );
  let details: Record<string, unknown> | null = null;
  let timer: ReturnType<typeof setInterval> | undefined;
  let lastBeatAt = Number.NEGATIVE_INFINITY;
  let hurryUntil = Number.NEGATIVE_INFINITY;
  let listening = false;
  let connected: () => boolean = () => false;
  let unsubscribe: (() => void) | undefined;
  let check: RunningTurnCheck | undefined;
  let closed = false;

  const beat = () => {
    if (!context || !details) return;
    lastBeatAt = now();
    context.heartbeat({ ...details, at: new Date().toISOString() });
  };
  const hurry = (durationMs: number) => {
    hurryUntil = Math.max(hurryUntil, now() + durationMs);
    beat();
  };
  // Once the cancellation arrived, beats only keep the activity alive.
  const awaitsAnswer = () =>
    context?.cancellationSignal.aborted !== true &&
    (!listening || !connected() || now() < hurryUntil);
  const tick = () => {
    // One tick early beats on time; a late tick must not add a whole tick.
    const due = lastBeatAt + intervalMs() - TURN_ACTIVITY_CANCELLATION_HEARTBEAT_INTERVAL_MS / 2;
    if (now() >= due || awaitsAnswer()) beat();
  };
  const stop = () => {
    clearInterval(timer);
    timer = undefined;
    details = null;
  };

  return {
    run: (next) => {
      if (closed || !context) return;
      details = next;
      if (timer) return;
      timer = setInterval(tick, TURN_ACTIVITY_CANCELLATION_HEARTBEAT_INTERVAL_MS);
      timer.unref?.();
    },
    stop,
    expectCancellation: () => hurry(CANCELLATION_EXPECTED_MS),
    listen: async (events, attemptId) => {
      if (closed || !context) return;
      let ended = false;
      const release = await events.subscribe(
        (batch) => {
          if (batch.some((event) => interruptsAttempt(event, attemptId))) {
            hurry(CANCELLATION_EXPECTED_MS);
          }
        },
        {
          onTerminated: () => {
            ended = true;
            listening = false;
          },
          onRecovery: () => hurry(CATCH_UP_MS),
        },
      );
      if (closed) {
        release();
        return;
      }
      unsubscribe = release;
      connected = events.connected;
      listening = !ended;
      hurry(CATCH_UP_MS);
    },
    checkWith: (checks, turn) => {
      if (closed || !context) return;
      check?.close();
      check = checks.watch(turn, { onEnded: () => hurry(CANCELLATION_EXPECTED_MS) });
    },
    close: () => {
      closed = true;
      stop();
      unsubscribe?.();
      unsubscribe = undefined;
      check?.close();
      check = undefined;
    },
  };
}

function interruptsAttempt(event: SessionEvent, attemptId: string): boolean {
  if (!INTERRUPTION_EVENT_TYPES.has(event.type)) return false;
  // An event without its attempt may still be about this one.
  return !event.turnAttemptId || event.turnAttemptId === attemptId;
}
