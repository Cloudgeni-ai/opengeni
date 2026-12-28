import { errorMessage } from "@opengeni/contracts/values";
import { connectedCommandReplayDeadline } from "@opengeni/runtime/sandbox";
import { Context } from "@temporalio/activity";
import { SANDBOX_REAPER_ACTIVITY_HEARTBEAT_INTERVAL_MS } from "../../sandbox-reaper-contract";
import type { ControlActivityServices as ActivityServices } from "../types";
import { CONNECTED_COMMAND_RECONCILIATION_CLAIM_TTL_MS } from "./limits";

export function startSandboxReaperHeartbeat(
  details: Record<string, string | number | null>,
): () => void {
  let context: Context;
  try {
    context = Context.current();
  } catch {
    // Direct unit/embedded harnesses intentionally run without Temporal.
    return () => undefined;
  }
  const heartbeat = (): void => {
    try {
      context.heartbeat({ ...details, heartbeatAt: new Date().toISOString() });
    } catch {
      // Heartbeat can synchronously surface Temporal cancellation. This timer
      // must never turn that into an uncaught process-level exception while an
      // already-issued provider capture/teardown is settling under its durable
      // DB claim. The activity result/cancellation boundary remains Temporal's;
      // claim recovery remains the database's.
    }
  };
  heartbeat();
  const timer = setInterval(heartbeat, SANDBOX_REAPER_ACTIVITY_HEARTBEAT_INTERVAL_MS);
  if ("unref" in timer && typeof timer.unref === "function") timer.unref();
  return () => clearInterval(timer);
}

export const SANDBOX_MAINTENANCE_ITEM_CONCURRENCY = 8;

export async function forEachWithConcurrency<T>(
  values: readonly T[],
  concurrency: number,
  visit: (value: T, index: number) => Promise<void>,
): Promise<void> {
  if (values.length === 0) return;
  const workerCount = Math.min(values.length, Math.max(1, Math.floor(concurrency)));
  let nextIndex = 0;
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < values.length) {
        const index = nextIndex;
        nextIndex += 1;
        await visit(values[index]!, index);
      }
    }),
  );
}

/** When a reaper's terminal output replay stops following its attachment: at
 * most one sweep period, so one slow link cannot hold up the rest of the
 * maintenance pass, and always before its claim can be taken over. */
export function reaperReplayDeadline(
  settings: Pick<ActivityServices["settings"], "sandboxLeaseReaperPeriodMs">,
  claimedAtMs: number,
  controlTimeoutMs: number,
): number {
  return Math.min(
    Date.now() + settings.sandboxLeaseReaperPeriodMs,
    connectedCommandReplayDeadline(
      claimedAtMs,
      CONNECTED_COMMAND_RECONCILIATION_CLAIM_TTL_MS,
      controlTimeoutMs,
    ),
  );
}

/** A failed direct wake falls back to the dispatcher; say so, so a broken
 * signaler does not silently turn every command wake into a 10 s one. */
export function wakeSignalWarning(
  observability: ActivityServices["observability"],
  what: string,
): (error: unknown, wake: { sessionId: string; wakeRevision: number }) => void {
  return (error, wake) =>
    observability.warn(`sandbox reaper: ${what} wake signal failed; the dispatcher delivers it`, {
      sessionId: wake.sessionId,
      wakeRevision: wake.wakeRevision,
      error: errorMessage(error),
    });
}
