import type { Context } from "@temporalio/activity";
import { currentActivityContext } from "./activity-context";

/**
 * How often a long maintenance activity reports that it is alive: a third of
 * the one-minute heartbeat timeout its workflow gives it, so a slow beat or
 * two still fits.
 */
export const ACTIVITY_LIVENESS_HEARTBEAT_INTERVAL_MS = 20_000;

/** The part of a Temporal activity context a liveness heartbeat uses. */
export type ActivityHeartbeatContext = Pick<Context, "heartbeat">;

export type ActivityLivenessOptions = {
  /** The activity's context; omitted uses the current one, null sends no beats. */
  context?: ActivityHeartbeatContext | null;
  intervalMs?: number;
};

/**
 * Run `work` while heartbeating on a timer, with `progress()` as the details.
 *
 * The beats stop only when the process does. Once the activity's worker is
 * lost (a deploy replacing its pod, a crash), Temporal times the activity out
 * within its heartbeat timeout instead of at its far longer start-to-close
 * timeout, so the workflow ends and the next scheduled run is not skipped as
 * an overlap. A long single step (an upload, a purge statement) keeps beating.
 * A hung step does too; the activity's own time budget and start-to-close
 * timeout bound that.
 */
export async function withActivityLivenessHeartbeat<T>(
  progress: () => Record<string, string | number | boolean>,
  work: () => Promise<T>,
  options: ActivityLivenessOptions = {},
): Promise<T> {
  const context = options.context === undefined ? currentActivityContext() : options.context;
  if (!context) return await work();
  const beat = (): void => {
    try {
      context.heartbeat(progress());
    } catch {
      // A heartbeat can surface Temporal cancellation synchronously. The timer
      // must never turn that into an uncaught exception; the activity's
      // result or cancellation boundary stays Temporal's.
    }
  };
  beat();
  const timer = setInterval(beat, options.intervalMs ?? ACTIVITY_LIVENESS_HEARTBEAT_INTERVAL_MS);
  if ("unref" in timer && typeof timer.unref === "function") timer.unref();
  try {
    return await work();
  } finally {
    clearInterval(timer);
  }
}
