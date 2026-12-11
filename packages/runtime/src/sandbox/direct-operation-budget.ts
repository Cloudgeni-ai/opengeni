/**
 * Bounds one API-direct sandbox operation (a Files, Git, Terminal, Browser or
 * Computer request) so it always ends.
 *
 * A direct request holds its sandbox through a heartbeated lease holder for as
 * long as it runs, and the background reconciler leaves the request's yielded
 * processes alone until that holder is gone. A request that never returns
 * therefore holds the sandbox and its processes forever. The budget ends it in
 * two ways:
 *
 * - repeated provider failures: after a failed provider call, the next one
 *   backs off exponentially, and after {@link DIRECT_OPERATION_MAX_CONSECUTIVE_PROVIDER_FAILURES}
 *   consecutive failures the operation is abandoned;
 * - a hard deadline from the moment the request holds the sandbox.
 *
 * Once abandoned, every further provider call through the request's routed
 * session is refused before it reaches the provider, and {@link signal} is
 * aborted with a {@link SandboxDirectOperationAbandonedError} so retry loops
 * that swallow provider errors stop too. Abandonment is not exit proof for a
 * yielded process: the caller releases its direct holder and the retained
 * process reconciler settles the process from durable state.
 */

/** Consecutive failed provider calls after which a direct operation stops. */
export const DIRECT_OPERATION_MAX_CONSECUTIVE_PROVIDER_FAILURES = 10;
/** Used when a deployment gives no valid deadline (the configured default). */
export const DIRECT_OPERATION_DEFAULT_DEADLINE_MS = 900_000;
/** Backoff after the first failure; it doubles per further consecutive failure. */
export const DIRECT_OPERATION_FAILURE_BACKOFF_BASE_MS = 100;
export const DIRECT_OPERATION_FAILURE_BACKOFF_MAX_MS = 5_000;
/** How long an abandoned operation's own work may take to unwind before the
 * request answers anyway. Its provider calls are refused by then, so this only
 * covers a call that was already in flight. */
export const DIRECT_OPERATION_ABANDON_SETTLE_GRACE_MS = 5_000;

export type DirectOperationAbandonReason = "provider_failures" | "deadline";

export type DirectOperationProviderOutcome = "ok" | "not_found" | "rejected" | "failed";

/** Settles one admitted provider call with its outcome. */
export type DirectOperationProviderCallSettle = (outcome: DirectOperationProviderOutcome) => void;

export class SandboxDirectOperationAbandonedError extends Error {
  readonly reason: DirectOperationAbandonReason;
  /** The provider operation whose failure exhausted the budget, if any. */
  readonly lastFailedOperation: string | null;
  readonly consecutiveFailures: number;
  readonly elapsedMs: number;
  readonly deadlineMs: number;

  constructor(input: {
    reason: DirectOperationAbandonReason;
    lastFailedOperation: string | null;
    consecutiveFailures: number;
    elapsedMs: number;
    deadlineMs: number;
  }) {
    super(
      input.reason === "deadline"
        ? `sandbox operation stopped after its ${Math.round(input.deadlineMs / 1_000)}s limit`
        : `sandbox operation stopped after ${input.consecutiveFailures} consecutive sandbox provider failures`,
    );
    this.name = "SandboxDirectOperationAbandonedError";
    this.reason = input.reason;
    this.lastFailedOperation = input.lastFailedOperation;
    this.consecutiveFailures = input.consecutiveFailures;
    this.elapsedMs = input.elapsedMs;
    this.deadlineMs = input.deadlineMs;
  }
}

export type DirectOperationBudgetOptions = {
  deadlineMs: number;
  maxConsecutiveFailures?: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  settleGraceMs?: number;
  /** Called once, synchronously, when the operation is abandoned. */
  onAbandon?: (error: SandboxDirectOperationAbandonedError) => void;
};

export class DirectSandboxOperationBudget {
  private readonly controller = new AbortController();
  private readonly startedAt = performance.now();
  private readonly deadlineMs: number;
  private readonly maxConsecutiveFailures: number;
  private readonly backoffBaseMs: number;
  private readonly backoffMaxMs: number;
  private readonly settleGraceMs: number;
  private readonly onAbandon: DirectOperationBudgetOptions["onAbandon"];
  private readonly deadlineTimer: ReturnType<typeof setTimeout>;
  private consecutiveFailures = 0;
  /** Advances with every counted outcome. A failure counts only when its call
   * started at the current generation: calls that ran concurrently with an
   * already counted outcome (one fan-out, such as a batch read) count once,
   * while a sequential retry loop counts every attempt. */
  private generation = 0;

  constructor(options: DirectOperationBudgetOptions) {
    // Never throws: the caller creates it while already holding the sandbox.
    this.deadlineMs =
      Number.isFinite(options.deadlineMs) && options.deadlineMs > 0
        ? options.deadlineMs
        : DIRECT_OPERATION_DEFAULT_DEADLINE_MS;
    this.maxConsecutiveFailures = Math.max(
      1,
      options.maxConsecutiveFailures ?? DIRECT_OPERATION_MAX_CONSECUTIVE_PROVIDER_FAILURES,
    );
    this.backoffBaseMs = options.backoffBaseMs ?? DIRECT_OPERATION_FAILURE_BACKOFF_BASE_MS;
    this.backoffMaxMs = options.backoffMaxMs ?? DIRECT_OPERATION_FAILURE_BACKOFF_MAX_MS;
    this.settleGraceMs = options.settleGraceMs ?? DIRECT_OPERATION_ABANDON_SETTLE_GRACE_MS;
    this.onAbandon = options.onAbandon;
    this.deadlineTimer = setTimeout(() => this.abandon("deadline", null), this.deadlineMs);
    (this.deadlineTimer as { unref?: () => void }).unref?.();
  }

  /** Aborted, with a {@link SandboxDirectOperationAbandonedError}, once the
   * operation is abandoned. */
  get signal(): AbortSignal {
    return this.controller.signal;
  }

  get abandoned(): SandboxDirectOperationAbandonedError | null {
    return this.controller.signal.aborted
      ? (this.controller.signal.reason as SandboxDirectOperationAbandonedError)
      : null;
  }

  /**
   * Admit one physical provider call. Refuses it once the operation is
   * abandoned, and waits out the backoff after a failure. A refusal arrives
   * only after the longest backoff, so a caller loop that ignores errors and
   * does not wait cannot spin. The returned callback records the call's
   * outcome.
   */
  admitProviderCall = async (op: string): Promise<DirectOperationProviderCallSettle> => {
    const refused = this.abandoned;
    if (refused) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, this.backoffMaxMs);
        (timer as { unref?: () => void }).unref?.();
      });
      throw refused;
    }
    if (this.consecutiveFailures > 0) {
      const backoffMs = Math.min(
        this.backoffMaxMs,
        this.backoffBaseMs * 2 ** Math.min(this.consecutiveFailures - 1, 20),
      );
      await abortableDelay(backoffMs, this.controller.signal);
    }
    const startedGeneration = this.generation;
    let settled = false;
    return (outcome) => {
      if (settled) return;
      settled = true;
      this.recordOutcome(op, outcome, startedGeneration);
    };
  };

  /**
   * Run the operation until it settles or the budget abandons it. After
   * abandonment, the operation gets a short grace to unwind (its provider calls
   * are refused by then); the abandonment error is thrown either way, so the
   * caller can release its hold on the sandbox.
   */
  async run<T>(operation: () => Promise<T>): Promise<T> {
    this.throwIfAbandoned();
    const pending = operation();
    const outcome = await new Promise<
      { kind: "settled"; value: T } | { kind: "failed"; error: unknown } | { kind: "abandoned" }
    >((resolve) => {
      const onAbandon = (): void => resolve({ kind: "abandoned" });
      this.controller.signal.addEventListener("abort", onAbandon, {
        once: true,
      });
      pending.then(
        (value) => {
          this.controller.signal.removeEventListener("abort", onAbandon);
          resolve({ kind: "settled", value });
        },
        (error: unknown) => {
          this.controller.signal.removeEventListener("abort", onAbandon);
          resolve({ kind: "failed", error });
        },
      );
    });
    if (outcome.kind === "settled") return outcome.value;
    if (outcome.kind === "failed") {
      // An operation that failed because it was abandoned reports the
      // abandonment, not the refusal of its next provider call.
      throw this.abandoned ?? outcome.error;
    }
    await Promise.race([
      pending.then(
        () => undefined,
        () => undefined,
      ),
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, this.settleGraceMs);
        (timer as { unref?: () => void }).unref?.();
      }),
    ]);
    throw this.abandoned!;
  }

  /** Stop the deadline timer. The budget stays usable for reads of its state. */
  dispose(): void {
    clearTimeout(this.deadlineTimer);
  }

  private throwIfAbandoned(): void {
    const abandoned = this.abandoned;
    if (abandoned) throw abandoned;
  }

  private recordOutcome(
    op: string,
    outcome: DirectOperationProviderOutcome,
    startedGeneration: number,
  ): void {
    if (outcome !== "failed") {
      this.consecutiveFailures = 0;
      this.generation += 1;
      return;
    }
    if (startedGeneration !== this.generation) return;
    this.consecutiveFailures += 1;
    this.generation += 1;
    if (this.consecutiveFailures >= this.maxConsecutiveFailures) {
      this.abandon("provider_failures", op);
    }
  }

  private abandon(reason: DirectOperationAbandonReason, lastFailedOperation: string | null): void {
    if (this.controller.signal.aborted) return;
    clearTimeout(this.deadlineTimer);
    const error = new SandboxDirectOperationAbandonedError({
      reason,
      lastFailedOperation,
      consecutiveFailures: this.consecutiveFailures,
      elapsedMs: Math.round(performance.now() - this.startedAt),
      deadlineMs: this.deadlineMs,
    });
    this.controller.abort(error);
    try {
      this.onAbandon?.(error);
    } catch {
      // Reporting never changes whether the operation stops.
    }
  }
}

/** Wait `milliseconds`, rejecting with the signal's reason once it aborts. */
export async function abortableDelay(milliseconds: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, milliseconds);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
