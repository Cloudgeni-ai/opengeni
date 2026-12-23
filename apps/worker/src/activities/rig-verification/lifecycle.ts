import type { AccessGrant, Rig } from "@opengeni/contracts";
import type { Context } from "@temporalio/activity";
import { currentActivityContext } from "../activity-context";

const RIG_VERIFICATION_CLEANUP_RESERVE_MAX_MS = 2 * 60_000;

const RIG_VERIFICATION_CLEANUP_OPERATION_MAX_MS = 60_000;

const RIG_VERIFICATION_HEARTBEAT_MAX_INTERVAL_MS = 10_000;

const RIG_VERIFICATION_HEARTBEAT_MIN_INTERVAL_MS = 250;

// The Temporal activity has a 15-minute start-to-close timeout. Keep ownership
// through that complete contract plus five minutes for cancellation delivery
// and finally cleanup; a dead process then becomes sweep-eligible without any
// lease-holder fiction or manual recovery.
export const RIG_VERIFICATION_OWNER_TTL_MS = 20 * 60_000;

export const RIG_VERIFICATION_OWNERS_DISABLED_MESSAGE =
  "Sandbox Environment verification lease ownership is disabled; refusing to create an unowned verifier sandbox";

export const RIG_VERIFICATION_HOLDER_TOUCH_INTERVAL_MS = 10_000;

export const RIG_VERIFICATION_RELEASE_GRACE_MS = 1;

export class RigVerificationActivityDeadlineError extends Error {
  readonly name = "RigVerificationActivityDeadlineError";

  constructor(
    readonly startToCloseTimeoutMs: number,
    readonly cleanupReserveMs: number,
  ) {
    super(
      `Sandbox Environment verification activity-local deadline reached with ${cleanupReserveMs}ms reserved for cleanup before the ${startToCloseTimeoutMs}ms Temporal start-to-close timeout`,
    );
  }
}

export type RigVerificationActivityLifecycle = {
  signal: AbortSignal;
  /** Absolute wall-clock boundary before which immediate cleanup may wait. */
  cleanupDeadlineAtMs: number | null;
  dispose(): void;
};

function computeCleanupReserveMs(startToCloseTimeoutMs: number): number {
  return Math.min(
    RIG_VERIFICATION_CLEANUP_RESERVE_MAX_MS,
    Math.max(100, Math.floor(startToCloseTimeoutMs / 4)),
    Math.max(1, startToCloseTimeoutMs - 1),
  );
}

/**
 * Start the verifier's real Temporal liveness/cancellation contract.
 *
 * The activity-local deadline is deliberately earlier than start-to-close. In
 * production a 15-minute server deadline becomes a 13-minute work deadline,
 * retaining two minutes for command quiescence, exact deactivation, and
 * provider termination. Short integration-test deadlines use the same bounded
 * one-quarter rule instead of a production-only magic value.
 */
export function createRigVerificationActivityLifecycle(
  context: Context | null = currentActivityContext(),
): RigVerificationActivityLifecycle {
  const controller = new AbortController();
  const temporalSignal = context?.cancellationSignal;
  const forwardTemporalCancellation = (): void => {
    if (!controller.signal.aborted) {
      controller.abort(
        temporalSignal?.reason ?? new Error("Sandbox Environment verification cancelled"),
      );
    }
  };
  if (temporalSignal?.aborted) {
    forwardTemporalCancellation();
  } else {
    temporalSignal?.addEventListener("abort", forwardTemporalCancellation, { once: true });
  }

  const startedAtMs = Date.now();
  const startToCloseTimeoutMs = context?.info.startToCloseTimeoutMs;
  const reserveMs =
    typeof startToCloseTimeoutMs === "number" && startToCloseTimeoutMs > 0
      ? computeCleanupReserveMs(startToCloseTimeoutMs)
      : null;
  const serverDeadlineAtMs =
    reserveMs === null || startToCloseTimeoutMs === undefined
      ? null
      : startedAtMs + startToCloseTimeoutMs;
  // Keep an additional margin after our bounded cleanup waits. If a DB or
  // provider promise remains unresolved, the activity must still report its
  // local deadline before Temporal imposes the hard timeout.
  const serverReportingMarginMs =
    reserveMs === null ? 0 : Math.min(30_000, Math.max(1, Math.floor(reserveMs / 4)));
  const cleanupDeadlineAtMs =
    serverDeadlineAtMs === null ? null : serverDeadlineAtMs - serverReportingMarginMs;

  let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
  if (reserveMs !== null && startToCloseTimeoutMs !== undefined && !controller.signal.aborted) {
    deadlineTimer = setTimeout(
      () => {
        if (!controller.signal.aborted) {
          controller.abort(
            new RigVerificationActivityDeadlineError(startToCloseTimeoutMs, reserveMs),
          );
        }
      },
      Math.max(1, startToCloseTimeoutMs - reserveMs),
    );
  }

  const heartbeat = (): void => {
    if (!context) return;
    try {
      context.heartbeat({
        activity: "rig_verification",
        at: new Date().toISOString(),
        cleanup: controller.signal.aborted,
        cleanupDeadlineAt: cleanupDeadlineAtMs ? new Date(cleanupDeadlineAtMs).toISOString() : null,
      });
    } catch (error) {
      // Context.heartbeat reports delivered cancellation synchronously on some
      // SDK paths. Feed that failure into the same cooperative abort fence, but
      // keep the interval alive through bounded cleanup: the abort signal stops
      // verifier work, not the activity's liveness reporting.
      if (!controller.signal.aborted) controller.abort(error);
    }
  };
  heartbeat();
  const heartbeatTimeoutMs = context?.info.heartbeatTimeoutMs;
  const heartbeatIntervalMs =
    typeof heartbeatTimeoutMs === "number" && heartbeatTimeoutMs > 0
      ? Math.min(
          RIG_VERIFICATION_HEARTBEAT_MAX_INTERVAL_MS,
          Math.max(RIG_VERIFICATION_HEARTBEAT_MIN_INTERVAL_MS, Math.floor(heartbeatTimeoutMs / 3)),
        )
      : RIG_VERIFICATION_HEARTBEAT_MAX_INTERVAL_MS;
  const heartbeatTimer = context ? setInterval(heartbeat, heartbeatIntervalMs) : null;
  if (heartbeatTimer && "unref" in heartbeatTimer && typeof heartbeatTimer.unref === "function") {
    heartbeatTimer.unref();
  }

  return {
    signal: controller.signal,
    cleanupDeadlineAtMs,
    dispose: () => {
      temporalSignal?.removeEventListener("abort", forwardTemporalCancellation);
      if (deadlineTimer) clearTimeout(deadlineTimer);
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      deadlineTimer = null;
    },
  };
}

export function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new Error("Sandbox Environment verification cancelled");
}

export function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw abortReason(signal);
}

export async function waitForAbortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  throwIfAborted(signal);
  let removeAbortListener = (): void => undefined;
  const cancellation = new Promise<never>((_resolve, reject) => {
    const onAbort = (): void => reject(abortReason(signal));
    removeAbortListener = () => signal.removeEventListener("abort", onAbort);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([promise, cancellation]);
  } finally {
    removeAbortListener();
  }
}

type BoundedSettlement<T> = { status: "completed"; value: T } | { status: "timed_out" };

export async function settleWithin<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<BoundedSettlement<T>> {
  if (timeoutMs <= 0) return { status: "timed_out" };
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise.then((value) => ({ status: "completed" as const, value })),
      new Promise<{ status: "timed_out" }>((resolve) => {
        timer = setTimeout(() => resolve({ status: "timed_out" }), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function cleanupWaitMs(lifecycle: RigVerificationActivityLifecycle | undefined): number {
  if (lifecycle?.cleanupDeadlineAtMs == null) {
    return RIG_VERIFICATION_CLEANUP_OPERATION_MAX_MS;
  }
  return Math.max(
    0,
    Math.min(RIG_VERIFICATION_CLEANUP_OPERATION_MAX_MS, lifecycle.cleanupDeadlineAtMs - Date.now()),
  );
}

export function systemGrant(rig: Rig): AccessGrant {
  return {
    accountId: rig.accountId,
    workspaceId: rig.workspaceId,
    subjectId: "system:rig-verification",
    permissions: ["rigs:use", "rigs:manage"],
  };
}
