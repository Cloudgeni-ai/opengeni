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
 * - repeated provider failures of the calls it admits (every call through the
 *   request's routed session; Browser and Computer controller calls on the
 *   raw placement session are bounded by the deadline only): after a failed
 *   call, the next one backs off exponentially, and once {@link DIRECT_OPERATION_MAX_CONSECUTIVE_PROVIDER_FAILURES}
 *   consecutive failures span at least the failure window (by default
 *   {@link DIRECT_OPERATION_DEFAULT_FAILURE_WINDOW_MS}, as long as a terminal
 *   command may wait out a transient provider outage) the operation is
 *   abandoned;
 * - a hard deadline from the moment the operation starts its provider work
 *   ({@link DirectSandboxOperationBudget.startDeadline}). Until then a
 *   provisional deadline covers bringing the sandbox up as well. A step with
 *   its own longer bound (a large file transfer) extends the deadline to cover
 *   that bound with {@link DirectSandboxOperationBudget.extendDeadline}, so the
 *   deadline stays finite without cutting off bounded work.
 *
 * Once abandoned, every further provider call through the request's routed
 * session is refused before it reaches the provider, and {@link signal} is
 * aborted with a {@link SandboxDirectOperationAbandonedError} so retry loops
 * that swallow provider errors stop too. Abandonment is not exit proof for a
 * yielded process: the caller releases its direct holder and the retained
 * process reconciler settles the process from durable state. A provider call
 * (or workspace write) that was already running when the operation was
 * abandoned is not stopped by refusing new ones, so the caller must not
 * release its holder until {@link DirectSandboxOperationBudget.unsettledOperation}
 * settles.
 */

/** Consecutive failed provider calls after which a direct operation stops. */
export const DIRECT_OPERATION_MAX_CONSECUTIVE_PROVIDER_FAILURES = 10;
/** Used when a deployment gives no valid deadline (the configured default). */
export const DIRECT_OPERATION_DEFAULT_DEADLINE_MS = 1_800_000;
/** How long a run of consecutive failures must last before it abandons the
 * operation: a provider outage shorter than this (which a terminal command's
 * own observation loop is built to wait out) never stops it. */
export const DIRECT_OPERATION_DEFAULT_FAILURE_WINDOW_MS = 120_000;
/** setTimeout fires at once above this; longer deadlines are clamped to it. */
const MAX_TIMER_MS = 2_147_483_647;
/** How long a refused call waits before it throws, so a caller loop that
 * ignores errors cannot spin. Shorter than the unwind grace. */
export const DIRECT_OPERATION_REFUSAL_DELAY_MS = 1_000;
/** Backoff after the first failure; it doubles per further consecutive failure. */
export const DIRECT_OPERATION_FAILURE_BACKOFF_BASE_MS = 100;
export const DIRECT_OPERATION_FAILURE_BACKOFF_MAX_MS = 5_000;
/** How long an abandoned operation's own work may take to unwind before the
 * request answers anyway. Its provider calls are refused by then, so this only
 * covers a call that was already in flight. */
export const DIRECT_OPERATION_ABANDON_SETTLE_GRACE_MS = 5_000;
/** How long a caller keeps its hold for an abandoned operation that has still
 * not unwound after it answered. After that the hold is left to expire as if
 * its process had crashed, without settling anything still in flight. */
export const DIRECT_OPERATION_ABANDONED_SETTLE_CAP_MS = 600_000;

export type DirectOperationAbandonReason = "provider_failures" | "deadline";

/** `not_dispatched`: admitted, then stopped before it reached the provider;
 * it neither counts as a failure nor resets the count. */
export type DirectOperationProviderOutcome =
  | "ok"
  | "not_found"
  | "rejected"
  | "failed"
  | "not_dispatched";

/** Settles one admitted provider call with its outcome. `start` marks the
 * moment an early-admitted call actually starts, so its failure is counted
 * against the failures that happened before it started, not before its
 * admission. It throws the abandonment if the operation was abandoned in
 * between: the call must not reach the provider then. `signal` aborts when
 * the operation is abandoned, so a call still waiting to be dispatched stops. */
export type DirectOperationProviderCallSettle = ((
  outcome: DirectOperationProviderOutcome,
) => void) & { start?: () => void; signal?: AbortSignal };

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
  /** The hard deadline, counted from {@link DirectSandboxOperationBudget.startDeadline}
   * when `establishmentAllowanceMs` is given, otherwise from construction. */
  deadlineMs: number;
  /** Defer the deadline's start until {@link DirectSandboxOperationBudget.startDeadline}.
   * Until then a provisional deadline of this allowance plus `deadlineMs`
   * bounds the operation, so it ends even if it never starts. */
  establishmentAllowanceMs?: number;
  maxConsecutiveFailures?: number;
  /** How long consecutive failures must span before they abandon it. */
  failureWindowMs?: number;
  backoffBaseMs?: number;
  refusalDelayMs?: number;
  backoffMaxMs?: number;
  settleGraceMs?: number;
  /** Called once, synchronously, when the operation is abandoned. */
  onAbandon?: (error: SandboxDirectOperationAbandonedError) => void;
};

export class DirectSandboxOperationBudget {
  private readonly controller = new AbortController();
  /** When the deadline started counting, on the performance.now() clock. */
  private deadlineStartedAt = performance.now();
  private readonly deadlineMs: number;
  private deadlineStarted: boolean;
  /** When the deadline fires, on the performance.now() clock. */
  private deadlineAt: number;
  private readonly maxConsecutiveFailures: number;
  private readonly failureWindowMs: number;
  /** When the current run of consecutive failures started. */
  private failureStreakStartedAt = 0;
  private readonly backoffBaseMs: number;
  private readonly refusalDelayMs: number;
  private readonly backoffMaxMs: number;
  private readonly settleGraceMs: number;
  private readonly onAbandon: DirectOperationBudgetOptions["onAbandon"];
  private deadlineTimer: ReturnType<typeof setTimeout>;
  private consecutiveFailures = 0;
  /** Advances with every counted outcome. A failure counts only when its call
   * started at the current generation: calls that ran concurrently with an
   * already counted outcome (one fan-out, such as a batch read) count once,
   * while a sequential retry loop counts every attempt. */
  private generation = 0;
  /** Admitted provider calls that have not settled. */
  private inFlightCalls = 0;
  /** Workspace-mutating dispatches (admission, provider call, settlement)
   * that have not finished. */
  private inFlightMutations = 0;
  private idleWaiters: (() => void)[] = [];
  private unsettled: Promise<void> | null = null;

  constructor(options: DirectOperationBudgetOptions) {
    // Never throws: the caller creates it while already holding the sandbox.
    this.deadlineMs =
      Number.isFinite(options.deadlineMs) && options.deadlineMs > 0
        ? options.deadlineMs
        : DIRECT_OPERATION_DEFAULT_DEADLINE_MS;
    const allowanceMs = options.establishmentAllowanceMs;
    this.deadlineStarted = allowanceMs === undefined;
    const provisionalMs =
      this.deadlineMs +
      (allowanceMs !== undefined && Number.isFinite(allowanceMs) && allowanceMs > 0
        ? allowanceMs
        : 0);
    this.deadlineAt = this.deadlineStartedAt + provisionalMs;
    this.maxConsecutiveFailures = Math.max(
      1,
      options.maxConsecutiveFailures ?? DIRECT_OPERATION_MAX_CONSECUTIVE_PROVIDER_FAILURES,
    );
    this.failureWindowMs = Math.max(
      0,
      options.failureWindowMs ?? DIRECT_OPERATION_DEFAULT_FAILURE_WINDOW_MS,
    );
    this.backoffBaseMs = options.backoffBaseMs ?? DIRECT_OPERATION_FAILURE_BACKOFF_BASE_MS;
    this.refusalDelayMs = options.refusalDelayMs ?? DIRECT_OPERATION_REFUSAL_DELAY_MS;
    this.backoffMaxMs = options.backoffMaxMs ?? DIRECT_OPERATION_FAILURE_BACKOFF_MAX_MS;
    this.settleGraceMs = options.settleGraceMs ?? DIRECT_OPERATION_ABANDON_SETTLE_GRACE_MS;
    this.onAbandon = options.onAbandon;
    this.deadlineTimer = this.armDeadline(provisionalMs);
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
   * Set once {@link run} has answered while a provider call or workspace write
   * the operation admitted is still in flight (for an abandoned operation,
   * after the grace; also one the operation started without waiting for it).
   * It settles when nothing it admitted is in flight any more; once abandoned,
   * every later call is refused before its admission. Until then the caller
   * keeps its hold on the sandbox and must not record that work as rejected.
   */
  get unsettledOperation(): Promise<void> | null {
    return this.unsettled;
  }

  /**
   * Start the hard deadline now, when the operation starts its provider work.
   * Replaces the provisional deadline. Only the first call has an effect, and
   * none once the operation is abandoned.
   */
  startDeadline = (): void => {
    if (this.deadlineStarted || this.controller.signal.aborted) return;
    this.deadlineStarted = true;
    clearTimeout(this.deadlineTimer);
    this.deadlineStartedAt = performance.now();
    this.deadlineAt = this.deadlineStartedAt + this.deadlineMs;
    this.deadlineTimer = this.armDeadline(this.deadlineMs);
  };

  /**
   * Make sure at least `minimumRemainingMs` remain before the deadline. A step
   * whose own bound is longer than the time left (a large file transfer with a
   * transfer time limit) calls this before it starts. It never shortens the
   * deadline and has no effect once the operation is abandoned.
   */
  extendDeadline = (minimumRemainingMs: number): void => {
    if (this.controller.signal.aborted || !Number.isFinite(minimumRemainingMs)) return;
    const deadlineAt = performance.now() + minimumRemainingMs;
    if (deadlineAt <= this.deadlineAt) return;
    clearTimeout(this.deadlineTimer);
    this.deadlineAt = deadlineAt;
    this.deadlineTimer = this.armDeadline(minimumRemainingMs);
  };

  /**
   * Admit one physical provider call. Refuses it once the operation is
   * abandoned, and waits out the backoff after a failure. A refusal arrives
   * only after a short delay, so a caller loop that ignores errors and does
   * not wait cannot spin. The returned callback records the call's outcome.
   * `backoff: false` skips the wait (not the refusal) for a call made while a
   * durable mutation admission is open, so no wait holds that row open.
   */
  admitProviderCall = async (
    op: string,
    options?: { backoff?: boolean },
  ): Promise<DirectOperationProviderCallSettle> => {
    await this.refuseIfAbandoned();
    if (this.consecutiveFailures > 0 && options?.backoff !== false) {
      const backoffMs = Math.min(
        this.backoffMaxMs,
        this.backoffBaseMs * 2 ** Math.min(this.consecutiveFailures - 1, 20),
      );
      await abortableDelay(backoffMs, this.controller.signal);
    }
    let startedGeneration = this.generation;
    this.inFlightCalls += 1;
    let settled = false;
    const settle: DirectOperationProviderCallSettle = (outcome) => {
      if (settled) return;
      settled = true;
      this.inFlightCalls -= 1;
      this.recordOutcome(op, outcome, startedGeneration);
      this.notifyIfIdle();
    };
    settle.start = () => {
      if (settled) return;
      this.throwIfAbandoned();
      startedGeneration = this.generation;
    };
    // A call still queued (behind a capture) when the operation is abandoned
    // stops waiting: it never reached the provider, so it holds nothing.
    settle.signal = this.controller.signal;
    return settle;
  };

  /** Track one workspace-mutating dispatch from its durable admission to its
   * settlement, so the caller knows when no admitted write is in flight. */
  trackWorkspaceMutation = async <T>(work: () => Promise<T>): Promise<T> => {
    this.inFlightMutations += 1;
    try {
      return await work();
    } finally {
      this.inFlightMutations -= 1;
      this.notifyIfIdle();
    }
  };

  /** Track one request to a Browser or Computer controller (which does not go
   * through the routed provider session): refused once the operation is
   * abandoned, and counted as in flight until it returns, so the caller keeps
   * its hold on the sandbox while the controller may still be acting. The
   * request calls `checkpoint` before each physical dispatch it makes (a
   * controller start, an endpoint retry), which throws once abandoned. */
  trackControllerRequest = async <T>(
    request: (checkpoint: () => void) => Promise<T>,
  ): Promise<T> => {
    await this.refuseIfAbandoned();
    this.inFlightCalls += 1;
    try {
      return await request(this.checkpoint);
    } finally {
      this.inFlightCalls -= 1;
      this.notifyIfIdle();
    }
  };

  /** Track establishing the sandbox for this operation (creating, restoring
   * or resuming it): refused once the operation is abandoned, so a request
   * that already answered never starts one, and counted as in flight until it
   * settles, so the caller keeps its hold on the sandbox while it runs. */
  trackEstablishment = async <T>(establish: () => Promise<T>): Promise<T> => {
    this.throwIfAbandoned();
    this.inFlightMutations += 1;
    try {
      return await establish();
    } finally {
      this.inFlightMutations -= 1;
      this.notifyIfIdle();
    }
  };

  /** Throws the abandonment once the operation is abandoned. */
  private readonly checkpoint = (): void => this.throwIfAbandoned();

  /** A refusal arrives only after a short delay, so a caller loop that
   * ignores errors and does not wait cannot spin. */
  private async refuseIfAbandoned(): Promise<void> {
    const refused = this.abandoned;
    if (!refused) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, this.refusalDelayMs);
      (timer as { unref?: () => void }).unref?.();
    });
    throw refused;
  }

  /**
   * Run the operation until it settles or the budget abandons it. After
   * abandonment, the operation gets a short grace to unwind (its provider calls
   * are refused by then); the abandonment error is thrown either way, so the
   * caller can answer. On every exit, admitted work still in flight is
   * tracked by {@link unsettledOperation}.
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
    if (outcome.kind === "settled") {
      this.holdWhileBusy();
      return outcome.value;
    }
    if (outcome.kind === "failed") {
      this.holdWhileBusy();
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
    // Whether or not the operation unwound, a write it started may still be
    // running (cleanup helpers start one without waiting for it).
    this.holdWhileBusy();
    throw this.abandoned!;
  }

  private holdWhileBusy(): void {
    if (this.busy) this.unsettled = this.whenIdle();
  }

  /** Stop the deadline timer. The budget stays usable for reads of its state. */
  dispose(): void {
    clearTimeout(this.deadlineTimer);
  }

  private throwIfAbandoned(): void {
    const abandoned = this.abandoned;
    if (abandoned) throw abandoned;
  }

  private get busy(): boolean {
    return this.inFlightCalls > 0 || this.inFlightMutations > 0;
  }

  private whenIdle(): Promise<void> {
    if (!this.busy) return Promise.resolve();
    return new Promise<void>((resolve) => this.idleWaiters.push(resolve));
  }

  private notifyIfIdle(): void {
    if (this.busy || this.idleWaiters.length === 0) return;
    const waiters = this.idleWaiters;
    this.idleWaiters = [];
    for (const resolve of waiters) resolve();
  }

  private armDeadline(milliseconds: number): ReturnType<typeof setTimeout> {
    const timer = setTimeout(
      () => this.abandon("deadline", null),
      Math.min(Math.max(0, milliseconds), MAX_TIMER_MS),
    );
    (timer as { unref?: () => void }).unref?.();
    return timer;
  }

  private recordOutcome(
    op: string,
    outcome: DirectOperationProviderOutcome,
    startedGeneration: number,
  ): void {
    if (outcome === "not_dispatched") return;
    if (outcome !== "failed") {
      this.consecutiveFailures = 0;
      this.generation += 1;
      return;
    }
    if (startedGeneration !== this.generation) return;
    if (this.consecutiveFailures === 0) this.failureStreakStartedAt = performance.now();
    this.consecutiveFailures += 1;
    this.generation += 1;
    if (
      this.consecutiveFailures >= this.maxConsecutiveFailures &&
      performance.now() - this.failureStreakStartedAt >= this.failureWindowMs
    ) {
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
      elapsedMs: Math.round(performance.now() - this.deadlineStartedAt),
      deadlineMs: Math.round(this.deadlineAt - this.deadlineStartedAt),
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
