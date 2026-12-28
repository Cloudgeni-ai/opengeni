import {
  ActivityFailure,
  ApplicationFailure,
  CancellationScope,
  condition,
  continueAsNew,
  defineSignal,
  deprecatePatch,
  isCancellation,
  log,
  patched,
  setHandler,
  TimeoutFailure,
  uuid4,
  workflowInfo,
} from "@temporalio/workflow";
import type * as activities from "../activities";
import { validProviderOverloadRecoveryDelay } from "../activities/agent-turn/provider-recovery-policy";
import {
  ESCAPED_MCP_TIMEOUT_RECOVERY_FAILURE_MESSAGE,
  ESCAPED_MCP_TIMEOUT_RECOVERY_FAILURE_TYPE,
  SESSION_READ_ONLY_FAILURE_TYPE,
  POST_CLAIM_DATABASE_RECOVERY_FAILURE_MESSAGE,
  POST_CLAIM_DATABASE_RECOVERY_FAILURE_TYPE,
  PRE_CLAIM_CONTRACT_SKEW_RETRY_WINDOW_MS,
  PRE_CLAIM_FAILURE_MESSAGE,
  PRE_CLAIM_FAILURE_TYPE,
  type EscapedMcpTimeoutRecoveryDetail,
  type PostClaimDatabaseRecoveryDetail,
  type PreClaimFailureDetail,
  type PreClaimFailureDisposition,
} from "../activities/types";
import {
  activity,
  goalActivity,
  sessionPeekActivity,
  turnActivityForTaskQueue,
  workflowTurnFailure,
} from "./activities";

/**
 * Deterministic backstop for continueAsNew. A session workflow is long-lived
 * by design (weeks-long manager goals), so its Temporal EVENT HISTORY grows
 * without bound — every signal, activity schedule/complete and timer adds
 * events, and the server force-terminates a run at its hard history limit
 * (~51,200 events / 50MB), killing the session. The server's
 * `continueAsNewSuggested` flag is the primary trigger (it fires well before
 * the hard cap), but a turn-counter backstop guarantees a continueAsNew even
 * if the suggestion never arrives (e.g. a deployment that never raises it).
 * Conservatively low relative to the event budget: a single turn schedules a
 * handful of history events, so a few thousand turns stays far under the cap
 * while keeping continueAsNew rare enough that it is not a per-turn cost.
 */
const TURNS_PER_RUN_BACKSTOP = 2_000;
/**
 * Backstop for runs that recorded neither capacity-wait run patch: those keep
 * checking in place and continue as new only after this many checks. Patched
 * runs continue as new long before it (CAPACITY_WAIT_RUN_HISTORY_EVENTS).
 */
const CODEX_CAPACITY_CHECKS_PER_RUN_BACKSTOP = 512;
export const HUMAN_INPUT_EXPIRY_STALE_RETRY_MS = 1_000;

/**
 * The minimum hold for a rotation all-capped idle (`idleUntilReset`). A MANDATORY
 * floor so that even a 0/elapsed continueDelayMs (a stale/unknown reset) can never
 * collapse the hold into a tight re-dispatch loop that hammers CPU/DB and never runs
 * the model (invariant 4: NO THRASH). Retains the historical cooldown; kept
 * local so the deterministic workflow bundle does not import the activities module.
 */
export const ROTATION_IDLE_FLOOR_MS = 60_000; // 60s

/**
 * Provider capacity waits are shared: every waiter of one exhausted pool learns
 * the same authoritative reset time, and one capacity mutation (for example the
 * bounded refresh that verifies a quota reset) wakes every waiter at once, both
 * as the typed capacity signal and as the generic durable workflow wake. Without
 * spread, a reset resumes the whole backlog in the same few seconds and its
 * turns stampede sandbox creation and the provider. Each workflow therefore
 * delays its reconciliation by a bounded, replay-deterministic (Temporal-seeded
 * `Math.random`) jitter: up to one minute past a scheduled reset timer and up to
 * 30 seconds after a capacity or queue wake or an already-due waiter. A wake
 * that lands inside a waiter's timer spread does not shorten it. The Postgres
 * waiter stays authoritative; jitter only delays the same reconciliation
 * activity and never creates queue rows, input, or inference. Interruptions are
 * never delayed. Its patch is deprecated: every open run takes the jitter.
 */
export const CAPACITY_WAKE_JITTER_PATCH = "session-capacity-wake-jitter-v1";
/**
 * A parked capacity waiter sleeps in a fresh, short workflow run. Before it
 * arms the timer for its next check, a run that has already dispatched a turn
 * or completed a capacity check continues as new; the fresh run reads the
 * durable waiter and arms the same timer.
 *
 * Why: a waiter can stay parked for days and every check adds history to its
 * run. Many waiters of one pool wake together (the shared reset deadline and
 * one capacity change wake every waiter), far more than the control worker's
 * sticky cache holds, so each wake replays the waiter's whole run before it
 * can apply one timer or signal. Hundreds of waiters with long runs then
 * occupy the single workflow thread for minutes and every other workflow task
 * on the queue waits. In a fresh run each wake replays only the few events
 * since the run started.
 *
 * Nothing is lost at the boundary: the attempt is already closed and the
 * waiter, its wake revision and every interruption are durable in PostgreSQL
 * (the same ownerless-attempt boundary the checks backstop uses). A wake that
 * is already pending is still reconciled in place first. Histories recorded
 * without the marker keep sleeping in place. Superseded for new decisions by
 * CAPACITY_WAIT_BOUNDED_RUN_PATCH; a run that recorded this marker still
 * continues as new right after it.
 */
export const CAPACITY_WAIT_FRESH_RUN_PATCH = "session-capacity-wait-fresh-run-v1";
/**
 * A parked capacity waiter keeps checking in the same short run until that
 * run's history reaches CAPACITY_WAIT_RUN_HISTORY_EVENTS, and only then
 * continues as new, right after that check. A run that dispatched a turn still
 * continues as new before its first sleep, as under the fresh-run patch.
 *
 * Staying in the run, a wake or interruption that lands while a check is in
 * flight must still count: the check may have read the waiter before that
 * commit. So the next sleep compares against the wake counters as they stood
 * just before the check, and such a signal triggers another check at once.
 * (Under the fresh-run patch the continue-as-new and the next run's durable
 * peek covered this.)
 *
 * Why: continuing as new before every sleep (the fresh-run patch) made every
 * check its own workflow execution, so a waiter that rechecks every minute
 * cost a new execution (and its visibility and history writes) every minute
 * for as long as it waited. What made long runs costly is replay of a long
 * history when many waiters wake together, and that is bounded by history
 * size, not by the number of runs: this bound keeps each wake's replay to a
 * few hundred events while a run spans many checks. The bound counts
 * events, so signals and timers count as well as checks.
 */
export const CAPACITY_WAIT_BOUNDED_RUN_PATCH = "session-capacity-wait-bounded-run-v1";
export const CAPACITY_WAIT_RUN_HISTORY_EVENTS = 250;
/**
 * A scheduled run's approval timeout sleeps on a durable Temporal timer
 * (deprecated patch: every open run arms it).
 */
export const SCHEDULED_HUMAN_WAIT_TIMEOUT_PATCH = "session-scheduled-human-wait-timeout-v1";
/** Workflows wait out a recovering turn's durable backoff instead of closing (deprecated patch). */
export const RECOVERY_BACKOFF_WAIT_PATCH = "session-recovery-backoff-wait-v1";
/**
 * An approval or human-input wait compares its wake counters against values
 * taken before the peek that chose the wait, not after it. A decision can
 * commit after the peek read PostgreSQL but before the workflow handles the
 * peek result; its signal is then already counted when the peek returns, and
 * a baseline taken afterwards would wait forever on a decision the workflow
 * has already received (the wait has no timer when nothing expires). Replay
 * of a history recorded without the marker keeps the old baseline. As with
 * every patch, rolling the worker image back past this change fails the tasks
 * of a workflow that recorded the marker until a patched worker returns.
 */
export const APPROVAL_WAIT_PRE_PEEK_BASELINE_PATCH = "session-approval-wait-pre-peek-baseline-v1";
/**
 * The same pre-peek baseline for the two other peek-chosen waits whose
 * deadline can be far away: a capacity waiter (until the provider's reset)
 * and a recovering turn's durable backoff. A Pause, Steer, Send or capacity
 * signal that lands while their peek is in flight then ends the wait at once
 * instead of at the deadline. Each command keeps its own marker so old
 * histories replay with their recorded baseline.
 */
export const CAPACITY_WAIT_PRE_PEEK_BASELINE_PATCH = "session-capacity-wait-pre-peek-baseline-v1";
export const RECOVERY_BACKOFF_PRE_PEEK_BASELINE_PATCH =
  "session-recovery-backoff-pre-peek-baseline-v1";
const RECOVERY_BACKOFF_MIN_WAIT_MS = 1_000;

/**
 * How long to wait for a recovering turn's durable backoff deadline. The
 * floor keeps clock skew between the workflow and the database (which owns
 * the deadline) from turning into a tight peek loop.
 */
export function recoveryBackoffWaitMs(notBefore: string, nowMs = Date.now()): number {
  return Math.max(RECOVERY_BACKOFF_MIN_WAIT_MS, humanInputDeadlineWaitMs(notBefore, nowMs));
}
export const CAPACITY_TIMER_WAKE_JITTER_MAX_MS = 60_000;
export const CAPACITY_WAKE_JITTER_MAX_MS = 30_000;

/**
 * Pure + exported so the bound is unit-testable without a workflow environment.
 * `overrideMaxMs` is the test-only SessionWorkflowInput ceiling; it can only
 * narrow the production bound.
 */
export function capacityWakeJitterMs(
  kind: "timer" | "wake",
  sample: number,
  overrideMaxMs?: number,
): number {
  const productionMax =
    kind === "timer" ? CAPACITY_TIMER_WAKE_JITTER_MAX_MS : CAPACITY_WAKE_JITTER_MAX_MS;
  const max =
    overrideMaxMs !== undefined && Number.isFinite(overrideMaxMs)
      ? Math.min(productionMax, Math.max(0, Math.trunc(overrideMaxMs)))
      : productionMax;
  const unit = Number.isFinite(sample) ? Math.min(Math.max(sample, 0), 1 - Number.EPSILON) : 0;
  return Math.floor(unit * max);
}

/**
 * How long the continuation loop must hold before re-admitting the next turn. 0 ⇒ no
 * hold (re-dispatch immediately — a rotation candidate is ready, or no idle delay was
 * requested). A rotation all-capped idle (`idleUntilReset`) ALWAYS holds at least
 * `floorMs`, so a 0/elapsed continueDelayMs can never skip the hold (invariant 4).
 * Pure + exported so the boundedness contract is unit-testable without a workflow env.
 */
export function continuationHoldMs(
  result: {
    status: string;
    continueDelayMs?: number;
    idleUntilReset?: boolean;
  },
  floorMs: number,
): number {
  if (result.status !== "idle" && result.status !== "recovering") {
    return 0;
  }
  const delay = result.continueDelayMs ?? 0;
  if (result.idleUntilReset) {
    return Math.max(delay, floorMs);
  }
  return Math.max(delay, 0);
}

/**
 * A deferred activity result is terminal for this workflow run unless a new
 * non-control wake committed while the activity was in flight. Keeping this
 * predicate pure makes the compaction-convergence fence directly testable:
 * repeated identical failures cannot synthesize more work from an unchanged
 * durable state. Pause/Steer remain authoritative through the independent
 * signal-version and interruption paths in `sessionWorkflow`.
 */
export function deferredResultMayContinue(entryWakeups: number, currentWakeups: number): boolean {
  return currentWakeups !== entryWakeups;
}

/** A typed activity cancellation is recoverable unless its exact-attempt
 * redispatch budget was atomically exhausted. */
export function cancelledAttemptRecoveryMayContinue(
  action: activities.RecoverDispatchResult["action"],
): boolean {
  return action !== "exceeded";
}

/**
 * Bound repeated failures that happen before an attempt row exists. The
 * activity mirrors this deterministic delay into the durable wake outbox, so
 * a live workflow and a replacement workflow observe the same retry floor.
 */
export function unclaimedAttemptRetryDelayMs(consecutiveFailures: number): number {
  if (!Number.isFinite(consecutiveFailures) || consecutiveFailures <= 0) return 1_000;
  const exponent = Math.min(6, Math.max(0, Math.trunc(consecutiveFailures) - 1));
  return Math.min(60_000, 1_000 * 2 ** exponent);
}

export type SessionWakeCounters = {
  wakeups: number;
  interruptionWakeups: number;
  approvalWakeups: number;
  capacityWakeups: number;
};

/** Any signal that can make the failed admission runnable interrupts backoff. */
export function unclaimedAttemptWakeChanged(
  baseline: SessionWakeCounters,
  current: SessionWakeCounters,
): boolean {
  return (
    current.wakeups !== baseline.wakeups ||
    current.interruptionWakeups !== baseline.interruptionWakeups ||
    current.approvalWakeups !== baseline.approvalWakeups ||
    current.capacityWakeups !== baseline.capacityWakeups
  );
}

/** Deterministic Temporal timer delay for a persisted structured-input deadline. */
export function humanInputDeadlineWaitMs(expiresAt: string, nowMs = Date.now()): number {
  const deadline = Date.parse(expiresAt);
  return Number.isFinite(deadline) ? Math.max(0, deadline - nowMs) : 0;
}

/**
 * True when an agent-turn activity failure means "the worker hosting the
 * turn died or vanished" rather than "the turn itself failed": the server
 * closed the activity with a HEARTBEAT timeout (the worker was killed before
 * the graceful recovery checkpoint could run — SIGKILL, OOM, node loss, or a
 * rollout whose grace period expired) or a SCHEDULE_TO_START timeout (no
 * worker ever picked the task up). Detection uses the SDK's typed failure
 * classes, not message-string matching: the failure converter rehydrates
 * ActivityFailure/TimeoutFailure instances deterministically from recorded
 * history on replay, so instanceof + timeoutType checks are replay-safe and
 * do not depend on server-controlled message text. START_TO_CLOSE /
 * SCHEDULE_TO_CLOSE timeouts are deliberately excluded: with the 30-day
 * startToClose they mean the turn truly overran, which stays a real failure.
 */
export function workerDeathFailure(
  error: unknown,
): { timeoutType: "HEARTBEAT" | "SCHEDULE_TO_START" } | null {
  if (!(error instanceof ActivityFailure)) {
    return null;
  }
  const cause = error.cause;
  if (
    !(cause instanceof TimeoutFailure) ||
    (cause.timeoutType !== "HEARTBEAT" && cause.timeoutType !== "SCHEDULE_TO_START")
  ) {
    return null;
  }
  return { timeoutType: cause.timeoutType };
}

/**
 * The control activity proved the session read-only (archived, being
 * archived, or imported): the database refuses its write on every retry, so
 * the activity failed non-retryably instead of retrying forever.
 */
export function isSessionReadOnlyFailure(error: unknown): boolean {
  return (
    error instanceof ActivityFailure &&
    error.cause instanceof ApplicationFailure &&
    error.cause.type === SESSION_READ_ONLY_FAILURE_TYPE
  );
}

/**
 * Parse only the explicit activity wire contract emitted when a recovered
 * turn's MCP setup timeout could not finish its DB checkpoint. Numeric -32001
 * and generic MCP messages remain deliberately insufficient: the activity
 * writes this non-retryable ApplicationFailure only before any model request,
 * with immutable turn identity in payload-converted details.
 */
export function escapedMcpTimeoutRecoveryDetail(
  error: unknown,
): EscapedMcpTimeoutRecoveryDetail | null {
  if (!(error instanceof ActivityFailure) || error.activityType !== "runAgentTurn") {
    return null;
  }
  const cause = error.cause;
  if (
    !(cause instanceof ApplicationFailure) ||
    cause.type !== ESCAPED_MCP_TIMEOUT_RECOVERY_FAILURE_TYPE ||
    cause.message !== ESCAPED_MCP_TIMEOUT_RECOVERY_FAILURE_MESSAGE
  ) {
    return null;
  }
  const detail = cause.details?.[0] as Partial<EscapedMcpTimeoutRecoveryDetail> | undefined;
  if (
    !detail ||
    typeof detail.turnId !== "string" ||
    detail.turnId.length === 0 ||
    typeof detail.triggerEventId !== "string" ||
    detail.triggerEventId.length === 0 ||
    !Number.isSafeInteger(detail.executionGeneration) ||
    (detail.executionGeneration ?? 0) <= 1 ||
    !Number.isSafeInteger(detail.providerRecoveryCount) ||
    (detail.providerRecoveryCount ?? 0) <= 0 ||
    !Number.isSafeInteger(detail.continueDelayMs) ||
    (detail.continueDelayMs ?? 0) <= 0
  ) {
    return null;
  }
  return {
    turnId: detail.turnId,
    triggerEventId: detail.triggerEventId,
    executionGeneration: detail.executionGeneration!,
    providerRecoveryCount: detail.providerRecoveryCount!,
    continueDelayMs: detail.continueDelayMs!,
  };
}

/** Read only the upgraded turn worker's explicit pre-claim wire contract. */
export function preClaimFailureDetail(error: unknown): PreClaimFailureDetail | undefined {
  if (!(error instanceof ActivityFailure) || error.activityType !== "runAgentTurn") {
    return undefined;
  }
  const cause = error.cause;
  if (
    !(cause instanceof ApplicationFailure) ||
    cause.type !== PRE_CLAIM_FAILURE_TYPE ||
    cause.message !== PRE_CLAIM_FAILURE_MESSAGE
  ) {
    return undefined;
  }
  const detail = cause.details?.[0] as
    | {
        disposition?: unknown;
        code?: unknown;
        sqlState?: unknown;
        reason?: unknown;
        retryPolicy?: unknown;
        errorClass?: unknown;
        turnIds?: unknown;
        refusedUpdate?: unknown;
      }
    | undefined;
  if (
    detail?.code !== "db_deadlock" &&
    detail?.code !== "db_serialization_failure" &&
    detail?.code !== "db_failure" &&
    detail?.code !== "claim_invariant" &&
    detail?.code !== "contract_skew"
  ) {
    return undefined;
  }
  const disposition = detail.disposition;
  if (disposition === "blocked") {
    if (
      detail.code !== "db_failure" ||
      detail.retryPolicy !== "explicit_recheck" ||
      (detail.reason !== "database_claim_rejected" &&
        detail.reason !== "initiator_membership_required" &&
        detail.reason !== "personal_resource_grant_required") ||
      !(
        detail.sqlState === null ||
        (typeof detail.sqlState === "string" && /^[0-9A-Z]{5}$/.test(detail.sqlState))
      )
    )
      return undefined;
    return {
      disposition,
      code: detail.code,
      reason: detail.reason,
      sqlState: detail.sqlState,
      retryPolicy: "explicit_recheck",
      ...(Array.isArray(detail.turnIds) && detail.turnIds.every((id) => typeof id === "string")
        ? { turnIds: detail.turnIds }
        : {}),
    };
  }
  if (disposition !== "retryable" && disposition !== "permanent") return undefined;
  if (
    (detail.code === "db_deadlock" || detail.code === "db_serialization_failure") &&
    disposition !== "retryable"
  ) {
    return undefined;
  }
  if (detail.code === "claim_invariant" && disposition !== "permanent") return undefined;
  if (detail.code === "contract_skew" && disposition !== "retryable") return undefined;
  const errorClass =
    (detail.code === "claim_invariant" || detail.code === "contract_skew") &&
    typeof detail.errorClass === "string" &&
    /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(detail.errorClass)
      ? detail.errorClass
      : undefined;
  const refusedUpdate =
    detail.code === "claim_invariant" || detail.code === "contract_skew"
      ? preClaimRefusedUpdate(detail.refusedUpdate)
      : undefined;
  return {
    disposition,
    code: detail.code,
    ...(errorClass ? { errorClass } : {}),
    ...(refusedUpdate ? { refusedUpdate } : {}),
  };
}

/** A malformed name is no name: the settlement never guesses. */
function preClaimRefusedUpdate(value: unknown): PreClaimFailureDetail["refusedUpdate"] {
  if (!value || typeof value !== "object") return undefined;
  const { id, kind } = value as { id?: unknown; kind?: unknown };
  return typeof id === "string" &&
    /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id) &&
    typeof kind === "string" &&
    /^[a-z][a-z0-9_]{0,63}$/.test(kind)
    ? { id, kind }
    : undefined;
}

/**
 * Admission that fails only because this worker cannot read data a newer
 * release wrote is retried while a rolling deploy can still replace the worker.
 * `skewSince` is the workflow time of the first such failure in the current
 * run of consecutive failures; past the window the same failure is permanent,
 * keeping its `contract_skew` code and error class.
 */
export function boundPreClaimContractSkew(
  detail: PreClaimFailureDetail | undefined,
  skewSince: number,
  now: number,
): PreClaimFailureDetail | undefined {
  if (detail?.code !== "contract_skew") return detail;
  if (now - skewSince < PRE_CLAIM_CONTRACT_SKEW_RETRY_WINDOW_MS) return detail;
  return { ...detail, disposition: "permanent" };
}

export function preClaimFailureDisposition(error: unknown): PreClaimFailureDisposition | undefined {
  return preClaimFailureDetail(error)?.disposition;
}

/** Read only the upgraded turn worker's exact post-claim DB recovery wire. */
export function postClaimDatabaseRecoveryDetail(
  error: unknown,
): PostClaimDatabaseRecoveryDetail | null {
  if (!(error instanceof ActivityFailure) || error.activityType !== "runAgentTurn") {
    return null;
  }
  const cause = error.cause;
  if (
    !(cause instanceof ApplicationFailure) ||
    cause.type !== POST_CLAIM_DATABASE_RECOVERY_FAILURE_TYPE ||
    cause.message !== POST_CLAIM_DATABASE_RECOVERY_FAILURE_MESSAGE
  ) {
    return null;
  }
  const detail = cause.details?.[0] as Partial<PostClaimDatabaseRecoveryDetail> | undefined;
  if (
    typeof detail?.turnId !== "string" ||
    detail.turnId.length === 0 ||
    typeof detail.triggerEventId !== "string" ||
    detail.triggerEventId.length === 0 ||
    !Number.isSafeInteger(detail.executionGeneration) ||
    (detail.executionGeneration ?? 0) < 1 ||
    (detail.code !== "db_deadlock" &&
      detail.code !== "db_serialization_failure" &&
      detail.code !== "db_failure")
  ) {
    return null;
  }
  const hasProviderRecoveryCount = detail.providerRecoveryCount !== undefined;
  const hasProviderFailureCode = detail.providerFailureCode !== undefined;
  if (
    (detail.sandboxSetupOutcomeUnknown !== undefined &&
      detail.sandboxSetupOutcomeUnknown !== true) ||
    (detail.sandboxSetupRecoveryExhausted !== undefined &&
      detail.sandboxSetupRecoveryExhausted !== true) ||
    (detail.sandboxSetupOutcomeUnknown === true && detail.sandboxSetupRecoveryExhausted === true) ||
    ((detail.sandboxSetupOutcomeUnknown === true ||
      detail.sandboxSetupRecoveryExhausted === true) &&
      hasProviderRecoveryCount) ||
    hasProviderRecoveryCount !== hasProviderFailureCode ||
    !validProviderOverloadRecoveryDelay(
      detail.providerFailureCode,
      detail.providerRecoveryContinueDelayMs,
    ) ||
    (hasProviderRecoveryCount &&
      (!Number.isSafeInteger(detail.providerRecoveryCount) ||
        (detail.providerRecoveryCount ?? 0) <= 0 ||
        typeof detail.providerFailureCode !== "string" ||
        !/^[a-z][a-z0-9_]{0,63}$/.test(detail.providerFailureCode)))
  ) {
    return null;
  }
  if (
    detail.sessionUsageReceipts !== undefined &&
    !validPostClaimSessionUsageReceipts(detail.sessionUsageReceipts)
  ) {
    return null;
  }
  return detail as PostClaimDatabaseRecoveryDetail;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Bounded, content-free task usage receipts carried by a recovery detail. */
function validPostClaimSessionUsageReceipts(value: unknown): boolean {
  if (!Array.isArray(value) || value.length === 0 || value.length > 64) return false;
  return value.every((receipt) => {
    if (!receipt || typeof receipt !== "object") return false;
    const r = receipt as Record<string, unknown>;
    const keys = Object.keys(r);
    return (
      keys.every((key) =>
        ["sessionId", "sourceId", "turnId", "amountMicros", "pricingSource", "model"].includes(key),
      ) &&
      typeof r.sessionId === "string" &&
      UUID_PATTERN.test(r.sessionId) &&
      typeof r.sourceId === "string" &&
      r.sourceId.length >= 1 &&
      r.sourceId.length <= 1024 &&
      (r.turnId === null || (typeof r.turnId === "string" && UUID_PATTERN.test(r.turnId))) &&
      (r.amountMicros === null ||
        (typeof r.amountMicros === "number" &&
          Number.isSafeInteger(r.amountMicros) &&
          r.amountMicros >= 0)) &&
      (r.pricingSource === null ||
        r.pricingSource === "configured_list_price" ||
        r.pricingSource === "gateway_reported") &&
      (r.model === null || (typeof r.model === "string" && r.model.length <= 512))
    );
  });
}

/**
 * Classify only the exact turn-fence cancellation protocol used to arbitrate a
 * database control commit that reaches the activity just before its Temporal
 * signal reaches this workflow. This shape is never physical-quiescence proof:
 * only the activity's durable post-tool-fence receipt can open replacement
 * admission. @temporalio/worker 1.20 serializes the pre-request
 * CancelledFailure as an ApplicationFailure with the stable `CancelledFailure`
 * type, so accept that exact wire shape in addition to normal cancellation.
 */
export function isTurnActivityFenceCancellation(error: unknown): boolean {
  if (isCancellation(error)) return true;
  if (!(error instanceof ActivityFailure)) return false;
  if (error.cause !== undefined && isCancellation(error.cause)) return true;
  return (
    error.activityType === "runAgentTurn" &&
    error.cause instanceof ApplicationFailure &&
    error.cause.type === "CancelledFailure" &&
    error.cause.message === "TURN_ATTEMPT_FENCED"
  );
}

export const userMessage = defineSignal<[string]>("userMessage");
export const queueChanged = defineSignal("queueChanged");
export const approvalDecision = defineSignal<[string]>("approvalDecision");
export const sessionControl = defineSignal("sessionControl");
export const codexCapacityChanged = defineSignal<[number]>("codexCapacityChanged");
export const sessionAttemptQuiesced =
  defineSignal<[activities.SessionAttemptQuiescenceProof]>("sessionAttemptQuiesced");

export type SessionWorkflowInput = {
  accountId: string;
  workspaceId: string;
  sessionId: string;
  initialEventId?: string;
  // Per-run continueAsNew backstop, propagated across continueAsNew. Production
  // omits it (defaults to TURNS_PER_RUN_BACKSTOP); tests set it low to exercise
  // the boundary without simulating thousands of turns. Never gates correctness
  // — continueAsNewSuggested is the real-world trigger.
  maxTurnsPerRun?: number;
  // Test-only override for the durable capacity-wait continue-as-new
  // backstop of unpatched runs. Production uses
  // CODEX_CAPACITY_CHECKS_PER_RUN_BACKSTOP; patched runs are bounded by
  // CAPACITY_WAIT_RUN_HISTORY_EVENTS.
  maxCapacityChecksPerRun?: number;
  // Test-only ceiling for capacity-wake jitter (0 disables it) so real-server
  // workflow tests stay fast. Production omits it and uses the bounds above.
  capacityWakeJitterMaxMs?: number;
};

export async function sessionWorkflow(input: SessionWorkflowInput): Promise<void> {
  // Deprecated patches: every open run recorded them (or started after they
  // shipped), so only their new branches remain. Remove these calls once no
  // open run carries their non-deprecated markers.
  deprecatePatch("session-attempt-quiescence-v2");
  deprecatePatch("session-attempt-writer-set-quiescence-v1");
  deprecatePatch("session-quiescence-reconciliation-wake-v1");
  deprecatePatch("session-control-stale-wake-v1");
  deprecatePatch("session-unclaimed-attempt-recovery-v1");
  deprecatePatch("session-cancelled-attempt-recovery-v1");
  const turnActivity = turnActivityForTaskQueue(workflowInfo().taskQueue);
  let approvalWakeups = 0;
  let interruptionWakeups = 0;
  let wakeups = 0;
  let capacityWakeups = 0;
  let signalVersion = 0;
  let nonControlSignalVersion = 0;
  const pendingQuiescenceProofs = new Map<string, activities.SessionAttemptQuiescenceProof>();
  const persistedQuiescenceProofs = new Set<string>();
  // Turns dispatched on THIS run (reset to 0 by continueAsNew). The backstop
  // for the history-overflow guard below; bounded growth is what makes a
  // weeks-long session survivable.
  let turnsThisRun = 0;
  let capacityChecksThisRun = 0;
  let unclaimedAttemptFailures = 0;
  // Workflow time of the first consecutive contract-skew admission failure.
  let preClaimContractSkewSince: number | undefined;

  setHandler(userMessage, () => {
    signalVersion += 1;
    nonControlSignalVersion += 1;
    wakeups += 1;
  });
  setHandler(queueChanged, () => {
    signalVersion += 1;
    nonControlSignalVersion += 1;
    wakeups += 1;
  });
  setHandler(approvalDecision, () => {
    signalVersion += 1;
    nonControlSignalVersion += 1;
    approvalWakeups += 1;
  });
  setHandler(sessionControl, () => {
    signalVersion += 1;
    interruptionWakeups += 1;
  });
  setHandler(codexCapacityChanged, () => {
    signalVersion += 1;
    nonControlSignalVersion += 1;
    capacityWakeups += 1;
  });
  setHandler(sessionAttemptQuiesced, (proof) => {
    // Temporal signals are untrusted transport payloads. Accept only the exact
    // workflow/session scope; the DB control activity additionally validates
    // the persisted attempt's account, run id, and activity id under lock.
    if (
      !isSessionAttemptQuiescenceProof(proof) ||
      proof.accountId !== input.accountId ||
      proof.workspaceId !== input.workspaceId ||
      proof.sessionId !== input.sessionId ||
      proof.workflowId !== workflowInfo().workflowId
    ) {
      return;
    }
    const key = sessionAttemptQuiescenceProofKey(proof);
    if (persistedQuiescenceProofs.has(key) || pendingQuiescenceProofs.has(key)) return;
    pendingQuiescenceProofs.set(key, proof);
    signalVersion += 1;
  });

  async function persistPendingQuiescenceProofs(): Promise<void> {
    while (pendingQuiescenceProofs.size > 0) {
      const entry = pendingQuiescenceProofs.entries().next().value;
      if (!entry) return;
      const [key, proof] = entry;
      // This DB-only activity uses an unbounded Temporal retry policy. The
      // workflow cannot peek, close, or continue-as-new until the exact
      // physical proof commits its idempotent receipt and wake transaction.
      // The one exception is a session that became read-only (its content was
      // archived after the turn was cancelled, before this late proof
      // arrived): the receipt can never commit and nothing can be admitted,
      // so the proof is moot and the next peek closes this workflow. If the
      // content is restored, the missing receipt is reconciled through
      // Temporal like any other lost proof.
      try {
        await activity.persistSessionAttemptQuiescence(proof);
      } catch (error) {
        if (!isSessionReadOnlyFailure(error)) throw error;
        log.warn("Session attempt quiescence proof dropped: session is read-only");
      }
      pendingQuiescenceProofs.delete(key);
      persistedQuiescenceProofs.add(key);
    }
  }

  async function waitForProviderCapacity(
    initial: activities.CodexCapacityWaitRef,
    entryBaseline?: { wakeups: number; capacityWakeups: number; interruptionWakeups?: number },
  ): Promise<void> {
    let current = initial;
    let firstEntryBaseline = entryBaseline;
    for (;;) {
      // Signals can land after the waiter commit but before runAgentTurn returns.
      // Compare the first wait against pre-dispatch counters so they cannot be
      // baselined away; later iterations use their normal local snapshot.
      const seenWakeups = firstEntryBaseline?.wakeups ?? wakeups;
      const seenCapacityWakeups = firstEntryBaseline?.capacityWakeups ?? capacityWakeups;
      // Only a wait chosen by a peek passes an interruption baseline: a
      // Pause/Steer accepted while that peek was in flight wins at once.
      const seenInterruptionWakeups =
        firstEntryBaseline?.interruptionWakeups ?? interruptionWakeups;
      firstEntryBaseline = undefined;
      if (interruptionWakeups !== seenInterruptionWakeups) return;
      const parsedDeadline = Date.parse(current.nextCheckAt);
      const timerMs = Number.isFinite(parsedDeadline)
        ? Math.max(0, parsedDeadline - Date.now())
        : 0;
      const observedCause = (): activities.ReconcileCodexCapacityWaitInput["cause"] =>
        wakeups !== seenWakeups
          ? "queue"
          : capacityWakeups !== seenCapacityWakeups
            ? "signal"
            : "timer";
      let cause: activities.ReconcileCodexCapacityWaitInput["cause"] = "timer";
      let spread = false;
      if (wakeups !== seenWakeups) {
        cause = "queue";
      } else if (capacityWakeups !== seenCapacityWakeups) {
        cause = "signal";
      } else if (timerMs > 0) {
        if (turnsThisRun > 0 || capacityChecksThisRun > 0) {
          if (patched(CAPACITY_WAIT_BOUNDED_RUN_PATCH)) {
            // A run that dispatched a turn carries that turn's history; start
            // the wait in a fresh run. Check-only runs continue as new by
            // history size, after their check below.
            if (turnsThisRun > 0) await continueAsNewFromCapacityWait();
          } else if (patched(CAPACITY_WAIT_FRESH_RUN_PATCH)) {
            await continueAsNewFromCapacityWait();
          }
        }
        await condition(
          () =>
            interruptionWakeups !== seenInterruptionWakeups ||
            wakeups !== seenWakeups ||
            capacityWakeups !== seenCapacityWakeups,
          timerMs,
        );
        if (interruptionWakeups !== seenInterruptionWakeups) {
          return;
        }
        cause = observedCause();
        if (cause === "timer") {
          deprecatePatch(CAPACITY_WAKE_JITTER_PATCH);
          // The shared reset deadline itself fired. The first waiter to
          // reconcile usually refreshes usage and wakes every other waiter; a
          // waiter already inside its own spread keeps it instead of starting a
          // second, shorter one, so the backlog resumes across the whole window.
          spread = true;
          const timerJitterMs = capacityWakeJitterMs(
            "timer",
            Math.random(),
            input.capacityWakeJitterMaxMs,
          );
          if (timerJitterMs > 0) {
            await condition(() => interruptionWakeups !== seenInterruptionWakeups, timerJitterMs);
            if (interruptionWakeups !== seenInterruptionWakeups) {
              return;
            }
          }
          cause = observedCause();
        }
      }
      if (!spread) {
        deprecatePatch(CAPACITY_WAKE_JITTER_PATCH);
        // One capacity mutation wakes every waiter of the pool at once (the typed
        // capacity signal and the generic durable wake), and a fresh run after
        // continue-as-new, restart, or Resume sees every unobserved wake as an
        // already-due waiter. Spread those reconciliations too. A later wake
        // does not cut the pause short (that would re-synchronize the herd); a
        // queued prompt stays behind the blocked turn either way, so only an
        // interruption (Pause/Steer/Cancel, including a person's Send, which
        // admission turns into a Steer of the parked turn) wins immediately.
        const wakeJitterMs = capacityWakeJitterMs(
          "wake",
          Math.random(),
          input.capacityWakeJitterMaxMs,
        );
        if (wakeJitterMs > 0) {
          await condition(() => interruptionWakeups !== seenInterruptionWakeups, wakeJitterMs);
          if (interruptionWakeups !== seenInterruptionWakeups) {
            return;
          }
        }
      }
      const reconcileInput = {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        waiterId: current.waiterId,
        generation: current.generation,
        cause,
      };
      // Wake counters before this check reads durable state: a signal counted
      // after this point may describe a commit the check did not see.
      const preCheckWakes = { wakeups, capacityWakeups, interruptionWakeups };
      const result = await activity.reconcileCodexCapacityWait({
        ...reconcileInput,
        ...(current.provider ? { provider: current.provider } : {}),
      });
      if (result.action !== "waiting") {
        return;
      }
      capacityChecksThisRun += 1;
      const boundedRun = patched(CAPACITY_WAIT_BOUNDED_RUN_PATCH);
      const capacityCheckBackstop =
        input.maxCapacityChecksPerRun ?? CODEX_CAPACITY_CHECKS_PER_RUN_BACKSTOP;
      if (
        workflowInfo().continueAsNewSuggested ||
        capacityChecksThisRun >= capacityCheckBackstop ||
        (boundedRun && workflowInfo().historyLength >= CAPACITY_WAIT_RUN_HISTORY_EVENTS)
      ) {
        await continueAsNewFromCapacityWait();
      }
      if (boundedRun) firstEntryBaseline = preCheckWakes;
      current = result;
    }
  }

  async function continueAsNewFromCapacityWait(): Promise<never> {
    // The waiter and exact nonterminal turn are durable in Postgres, and
    // the old attempt is already closed. A fresh workflow run reads the
    // waiter before goal continuation, reconstructs its timer, and turns
    // any unobserved wake revision into an immediate evaluation. This is
    // an ownerless-attempt boundary, not a settled-turn boundary.
    // A quiescence proof is the one signal that is not merely a replaceable
    // wake hint. It may have arrived while the reconciliation activity was
    // running, so commit it before crossing this nested continue-as-new
    // boundary.
    await persistPendingQuiescenceProofs();
    return await continueAsNew<typeof sessionWorkflow>({
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      ...(input.maxTurnsPerRun !== undefined ? { maxTurnsPerRun: input.maxTurnsPerRun } : {}),
      ...(input.maxCapacityChecksPerRun !== undefined
        ? { maxCapacityChecksPerRun: input.maxCapacityChecksPerRun }
        : {}),
      ...(input.capacityWakeJitterMaxMs !== undefined
        ? { capacityWakeJitterMaxMs: input.capacityWakeJitterMaxMs }
        : {}),
    });
  }

  while (true) {
    // A proof signal can signalWithStart a fresh run or arrive at any prior
    // close/continue-as-new boundary. Persist it before every ordinary workflow
    // decision so no accepted physical fact can be dropped with run history.
    await persistPendingQuiescenceProofs();
    // History-overflow guard. The top of the loop is the only safe
    // continueAsNew boundary: no activity attempt owns a turn. A same logical
    // turn may still be nonterminal (`recovering` or `waiting_capacity`), but
    // its dispatch attempt has closed and all recovery/wait truth is durable
    // in Postgres. Every interruption is already durable there too, so ordinary
    // Temporal signals are replaceable wake hints and none must be carried into
    // the next workflow run. A
    // buffered userMessage/queueChanged signal only
    // bumps `wakeups`, and its turn was written to Postgres BEFORE the signal
    // was sent, so the fresh run observes it on its first durable work peek
    // — losing the counter strands nothing. The queue living in Postgres is the
    // safety net: continueAsNew carries only the self-contained
    // SessionWorkflowInput (no initialEventId — the new run claims from the
    // queue, it does not replay a seed event). Quiescence-proof signals are the
    // exception: persistPendingQuiescenceProofs() immediately above commits
    // every accepted proof before this boundary.
    //
    // Approval signals are wakeups, never conversation truth. A genuinely
    // accepted decision is already persisted on the turn and is rediscovered
    // by the next durable peek, including after continue-as-new. Stale or
    // duplicate signals therefore cannot block this boundary or manufacture a
    // second approval dispatch.
    {
      const info = workflowInfo();
      const maxTurnsPerRun = input.maxTurnsPerRun ?? TURNS_PER_RUN_BACKSTOP;
      const shouldContinue = info.continueAsNewSuggested || turnsThisRun >= maxTurnsPerRun;
      if (shouldContinue) {
        await continueAsNew<typeof sessionWorkflow>({
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          ...(input.maxTurnsPerRun !== undefined ? { maxTurnsPerRun: input.maxTurnsPerRun } : {}),
          ...(input.maxCapacityChecksPerRun !== undefined
            ? { maxCapacityChecksPerRun: input.maxCapacityChecksPerRun }
            : {}),
          ...(input.capacityWakeJitterMaxMs !== undefined
            ? { capacityWakeJitterMaxMs: input.capacityWakeJitterMaxMs }
            : {}),
        });
      }
    }
    // Capture before the final activity chain of this cycle. Temporal may
    // accept a signal while an activity completion and workflow completion
    // race; every terminal return below must observe that arrival and loop.
    const closeSignalVersion = signalVersion;
    const closeNonControlSignalVersion = nonControlSignalVersion;
    // Wake counters as they stood before the peek below read durable state.
    // A signal counted after this point may describe a commit the peek did
    // not see, so a wait chosen by that peek must not baseline it away.
    const prePeekWakes = { approvalWakeups, wakeups, interruptionWakeups, capacityWakeups };
    const workflowId = workflowInfo().workflowId;
    deprecatePatch("session-durable-admission-block-v1");
    deprecatePatch("session-safe-control-observation-v1");
    deprecatePatch("session-close-deleted-v1");
    const peek = await sessionPeekActivity.peekSessionWork({
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      includeAdmissionFence: true,
      observerAccountId: input.accountId,
      includeDeletion: true,
    });
    if (peek.kind === "deleted") {
      // Also the answer while the Postgres engine owns the session. A signal
      // accepted since then may be the start it is owed for moving back here;
      // that start is not sent again, so this run has to look once more.
      if (signalVersion !== closeSignalVersion) continue;
      return;
    }
    // Archived or imported: the database admits no work and accepts no
    // receipt for this session, so there is nothing for this workflow to do.
    if (peek.kind === "read-only") {
      if (signalVersion !== closeSignalVersion) continue;
      return;
    }
    if (peek.kind === "unavailable" || peek.kind === "attempt-owned") {
      if (
        peek.kind === "attempt-owned" &&
        "ownerActivityState" in peek &&
        peek.ownerActivityState === "settled"
      ) {
        deprecatePatch("session-settled-owner-recovery-v1");
        const reconciliation = await activity.reconcileSettledSessionAttempt({
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          turnId: peek.turnId,
          attemptId: peek.attemptId,
          executionGeneration: peek.executionGeneration,
          // Continue-as-new observers carry no owner authority. Always use
          // the DB-stored original run/activity, not this observer's run.
          workflowId: peek.activityRef.workflowId,
          workflowRunId: peek.activityRef.workflowRunId,
          activityId: peek.activityRef.activityId,
        });
        if (reconciliation.action === "recovering") continue;
        if (reconciliation.action === "exceeded") {
          if (signalVersion !== closeSignalVersion) continue;
          return;
        }
      }
      // No terminal/idle projection and no successor dispatch. Restoration
      // need not produce a wake, so retain the observer with a bounded timer
      // instead of closing and stranding durable work. Signals interrupt the
      // wait; continue-as-new above bounds history, never business execution.
      await condition(() => signalVersion !== closeSignalVersion, "30s");
      continue;
    }
    if (peek.kind === "admission-blocked") {
      const recoveryRetry =
        peek.reason === "recovery_backoff" && peek.ref && "notBefore" in peek.ref ? peek.ref : null;
      if (recoveryRetry) {
        deprecatePatch(RECOVERY_BACKOFF_WAIT_PATCH);
        // The recovering turn's durable backoff deadline is authoritative.
        // Wait for it here; any wake (a new message, Pause/Steer, or the
        // session's own receipts) re-peeks, and the database decides whether
        // the backoff still holds. The floor keeps clock skew between the
        // workflow and the database from turning into a tight peek loop.
        const backoffBaseline = patched(RECOVERY_BACKOFF_PRE_PEEK_BASELINE_PATCH)
          ? prePeekWakes
          : { wakeups, interruptionWakeups };
        const seenWakeups = backoffBaseline.wakeups;
        const seenInterruptionWakeups = backoffBaseline.interruptionWakeups;
        await condition(
          () =>
            interruptionWakeups !== seenInterruptionWakeups ||
            wakeups !== seenWakeups ||
            pendingQuiescenceProofs.size > 0,
          recoveryBackoffWaitMs(recoveryRetry.notBefore),
        );
        continue;
      }
      if (signalVersion !== closeSignalVersion || pendingQuiescenceProofs.size > 0) continue;
      return;
    }
    if (peek.kind === "interruption-pending") {
      const settlement = await activity.settleSessionInterruptions({
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        attemptId: peek.attemptId,
        workflowId,
      });
      if (settlement.action === "paused") {
        if (pendingQuiescenceProofs.size > 0) {
          continue;
        }
        if (nonControlSignalVersion !== closeNonControlSignalVersion) {
          continue;
        }
        return;
      }
      continue;
    }
    if (peek.kind === "cancellation-wait") {
      // The receipt wake can arrive while reconciliation returns an older pending result.
      const beforeReconciliationSignalVersion = signalVersion;
      let reconciliation: Awaited<ReturnType<typeof activity.reconcileSessionAttemptQuiescence>>;
      try {
        reconciliation = await activity.reconcileSessionAttemptQuiescence({
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          attemptId: peek.attemptId,
          workflowId,
        });
      } catch (error) {
        // Archived between the peek and this receipt write: see the peek's
        // read-only close above.
        if (!isSessionReadOnlyFailure(error)) throw error;
        if (signalVersion !== closeSignalVersion) continue;
        return;
      }
      if (reconciliation.action === "quiesced") continue;
      // Logical settlement is complete, but the exact predecessor activity has
      // not yet durably proved sandbox/tool quiescence. Wait only briefly for
      // its transactional queueChanged wake. If provider/tool cancellation is
      // genuinely slow, close this workflow run rather than consuming a turn
      // slot or churning control activities; the outbox uses signalWithStart to
      // restart this exact workflow after the receipt commits.
      const woke = await condition(() => signalVersion !== beforeReconciliationSignalVersion, "5s");
      if (woke) continue;
      // Close only against the same signal snapshot. A proof signal accepted
      // at the timer/completion boundary must loop through the DB-only receipt
      // activity rather than disappearing with this workflow run.
      if (signalVersion !== beforeReconciliationSignalVersion || pendingQuiescenceProofs.size > 0)
        continue;
      return;
    }
    if (peek.kind === "capacity-wait") {
      if (patched(CAPACITY_WAIT_PRE_PEEK_BASELINE_PATCH)) {
        await waitForProviderCapacity(peek.ref, prePeekWakes);
      } else {
        await waitForProviderCapacity(peek.ref);
      }
      continue;
    }
    if (peek.kind === "sandbox-lifecycle-wait") {
      // The recovering turn carries an exact group/epoch marker. Do not reserve
      // another turn-worker slot while the same draining lease still owns that
      // transition. The draining->cold commit enqueues a durable workflow wake
      // for this exact marker; keep only the standard five-second close-race
      // window so a signal or an already-completed transition is not lost.
      const seenSignalVersion = signalVersion;
      const woke = await condition(() => signalVersion !== seenSignalVersion, "5s");
      if (woke) continue;
      const finalPeek = await sessionPeekActivity.peekSessionWork({
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        observerAccountId: input.accountId,
      });
      if (
        finalPeek.kind !== "sandbox-lifecycle-wait" ||
        finalPeek.ref.sandboxGroupId !== peek.ref.sandboxGroupId ||
        finalPeek.ref.leaseEpoch !== peek.ref.leaseEpoch
      ) {
        continue;
      }
      if (signalVersion !== closeSignalVersion) continue;
      return;
    }
    if (peek.kind === "approval-wait") {
      // A decision accepted while the peek was in flight has already bumped a
      // counter; baselining after the peek would swallow its only wake.
      const baseline = patched(APPROVAL_WAIT_PRE_PEEK_BASELINE_PATCH)
        ? prePeekWakes
        : { approvalWakeups, wakeups, interruptionWakeups };
      const seenApprovalWakeups = baseline.approvalWakeups;
      const seenWakeups = baseline.wakeups;
      const seenInterruptionWakeups = baseline.interruptionWakeups;
      let scheduledRunTimeout: typeof peek.scheduledRunTimeout;
      if (peek.scheduledRunTimeout && peek.expiresAt) {
        deprecatePatch(SCHEDULED_HUMAN_WAIT_TIMEOUT_PATCH);
        scheduledRunTimeout = peek.scheduledRunTimeout;
      }
      const timeoutMs =
        (peek.humanInputRequestId || peek.interactionInterventionId || scheduledRunTimeout) &&
        peek.expiresAt
          ? humanInputDeadlineWaitMs(peek.expiresAt)
          : undefined;
      const wakeCondition = () =>
        interruptionWakeups !== seenInterruptionWakeups ||
        approvalWakeups !== seenApprovalWakeups ||
        wakeups !== seenWakeups;
      const woke =
        timeoutMs === undefined
          ? await condition(wakeCondition)
          : await condition(wakeCondition, timeoutMs);
      if (!woke && peek.humanInputRequestId) {
        const expiry = await activity.expireSessionHumanInput({
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          requestId: peek.humanInputRequestId,
        });
        // Temporal and PostgreSQL may observe slightly different wall clocks.
        // If the workflow timer fired first, the DB settler truthfully leaves
        // the request pending. Bound that skew with one interruptible timer
        // instead of spinning peek + activity at zero delay.
        if (expiry.action === "stale") {
          await condition(wakeCondition, HUMAN_INPUT_EXPIRY_STALE_RETRY_MS);
        }
      } else if (!woke && peek.interactionInterventionId) {
        const expiry = await activity.expireSessionInteractionIntervention({
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          interventionId: peek.interactionInterventionId,
        });
        if (expiry.action === "stale") {
          await condition(wakeCondition, HUMAN_INPUT_EXPIRY_STALE_RETRY_MS);
        }
      } else if (!woke && scheduledRunTimeout) {
        // The scheduler answers for the unanswered person through the same
        // acceptance boundary (a labelled system rejection/skip); the loop
        // then re-peeks and resumes the turn like any decision.
        const expiry = await activity.expireScheduledRunHumanWait({
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          turnId: scheduledRunTimeout.turnId,
          runId: scheduledRunTimeout.runId,
        });
        if (expiry.action === "stale") {
          await condition(wakeCondition, HUMAN_INPUT_EXPIRY_STALE_RETRY_MS);
        }
      }
      continue;
    }
    if (peek.kind === "input-wait") {
      const settlement = await activity.settleSessionInputWait({
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        waitTurnId: peek.waitTurnId,
        disposition: peek.disposition,
      });
      if (settlement.action !== "held") continue;

      // The durable outbox owns the long deadline. Keep this workflow run open
      // for its bounded close-race window; unlike ordinary idle, this held-wait
      // path is unchanged. Any signal is a hint to re-peek PostgreSQL truth.
      const seenWakeups = wakeups;
      const seenApprovalWakeups = approvalWakeups;
      const seenInterruptionWakeups = interruptionWakeups;
      const woke = await condition(
        () =>
          interruptionWakeups !== seenInterruptionWakeups ||
          wakeups !== seenWakeups ||
          approvalWakeups !== seenApprovalWakeups,
        "5s",
      );
      if (woke) continue;
      const finalPeek = await sessionPeekActivity.peekSessionWork({
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        observerAccountId: input.accountId,
      });
      if (
        finalPeek.kind !== "input-wait" ||
        finalPeek.disposition !== "held" ||
        finalPeek.waitTurnId !== peek.waitTurnId
      ) {
        continue;
      }
      await activity.markSessionIdle({
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
      });
      if (signalVersion !== closeSignalVersion) continue;
      return;
    }
    if (peek.kind === "idle") {
      let continuation: activities.MaybeContinueGoalResult = { action: "none" };
      try {
        continuation = await goalActivity.maybeContinueGoal({
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          workflowId,
        });
      } catch (error) {
        if (isCancellation(error)) throw error;
        await activity.enqueueGoalRetryWake({
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          workflowId,
        });
      }
      if (continuation.action === "continue" || continuation.action === "queue") continue;
      // `none`, `paused`, and `deferred` all close this run below. A deferred
      // idle-backoff goal keeps its durable obligation armed; the delayed
      // wake-outbox row at the pacing deadline or any producer signal restarts
      // the workflow. No Temporal timer is used for pacing.
      deprecatePatch("session-normal-idle-no-grace-v1");
      // Keep both the durable recheck and the transactional idle/parent-outbox
      // fence. A signal accepted during this activity chain makes us loop;
      // later work restarts the same session via durable signalWithStart.
      const finalPeek = await sessionPeekActivity.peekSessionWork({
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        observerAccountId: input.accountId,
      });
      if (finalPeek.kind !== "idle") continue;
      await activity.markSessionIdle({
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
      });
      if (signalVersion !== closeSignalVersion) {
        continue;
      }
      return;
    }
    turnsThisRun += 1;
    const trigger =
      peek.kind === "approval-pending"
        ? ({ kind: "approval", triggerEventId: peek.triggerEventId } as const)
        : ({ kind: "next" } as const);
    if (
      !(await runTurn(
        input.accountId,
        input.workspaceId,
        input.sessionId,
        trigger,
        "admissionFence" in peek ? peek.admissionFence : undefined,
        "admissionWakeRevision" in peek ? peek.admissionWakeRevision : undefined,
      ))
    ) {
      if (signalVersion !== closeSignalVersion) continue;
      return;
    }
  }

  async function runTurn(
    accountId: string,
    workspaceId: string,
    sessionId: string,
    trigger: activities.RunAgentTurnInput["trigger"],
    admissionFence?: activities.FailSessionAttemptInput["admissionFence"],
    admissionWakeRevision?: number,
  ): Promise<boolean> {
    const capacityWaitEntryBaseline = { wakeups, capacityWakeups };
    // Capture every admission-relevant signal before activity dispatch. A
    // signal may arrive while runAgentTurn is still failing before claim, or
    // while the failure-control activity settles. Either must interrupt the
    // bounded recovery timer instead of being erased by a later baseline.
    const preDispatchRetryWakeBaseline: SessionWakeCounters = {
      wakeups,
      interruptionWakeups,
      approvalWakeups,
      capacityWakeups,
    };
    const attemptId = uuid4();
    let interruptionBaseline = interruptionWakeups;

    const scope = new CancellationScope();
    const workflowExecution = workflowInfo();
    const workflowId = workflowExecution.workflowId;
    // The stateless resume-by-id model (lease acquire + non-owned injection +
    // release) lives entirely in the runAgentTurn activity.
    const turn: Promise<activities.RunAgentTurnResult> = scope.run(() =>
      turnActivity.runAgentTurn({
        accountId,
        workspaceId,
        sessionId,
        workflowId,
        workflowRunId: workflowExecution.runId,
        attemptId,
        trigger,
      }),
    );
    const turnOutcome: Promise<
      | { kind: "result"; result: activities.RunAgentTurnResult }
      | { kind: "failure"; error: unknown }
    > = turn.then(
      (result: activities.RunAgentTurnResult) => ({
        kind: "result" as const,
        result,
      }),
      (error: unknown) => ({ kind: "failure" as const, error }),
    );
    let outcome:
      | { kind: "result"; result: activities.RunAgentTurnResult }
      | { kind: "failure"; error: unknown };
    while (true) {
      const racedOutcome:
        | { kind: "result"; result: activities.RunAgentTurnResult }
        | { kind: "control" }
        | { kind: "failure"; error: unknown } = await Promise.race([
        turnOutcome,
        condition(() => interruptionWakeups !== interruptionBaseline).then(() => ({
          kind: "control" as const,
        })),
      ]);
      // A Steer/Pause transaction fences the active attempt before its Temporal
      // signal is necessarily handled. That fence can make the activity's typed
      // cancellation win Promise.race by one workflow activation. Give only that
      // confirmed cancellation shape a short deterministic arbitration window;
      // the durable control signal is authoritative once observed. Ordinary
      // failures and timeouts never wait here, and a cancellation with no session
      // control still follows the failure/cancellation path below.
      if (
        racedOutcome.kind === "failure" &&
        isTurnActivityFenceCancellation(racedOutcome.error) &&
        interruptionWakeups === interruptionBaseline
      ) {
        await condition(() => interruptionWakeups !== interruptionBaseline, "250ms");
      }
      const observedOutcome =
        interruptionWakeups !== interruptionBaseline
          ? ({ kind: "control" } as const)
          : racedOutcome;

      if (observedOutcome.kind !== "control") {
        outcome = observedOutcome;
        break;
      }
      const observedInterruptionWakeups = interruptionWakeups;
      const settlement = await activity.settleSessionInterruptions({
        accountId,
        workspaceId,
        sessionId,
        attemptId,
        workflowId: workflowInfo().workflowId,
      });
      if (settlement.action === "stale") {
        // sessionControl is replaceable transport, not authority. Keep
        // observing the same activity when no durable interruption exists.
        // Preserve signals received while settlement was in flight so a real
        // concurrent Pause/Steer is evaluated on the next loop iteration.
        interruptionBaseline = observedInterruptionWakeups;
        continue;
      }
      // The transaction above is the authority fence: every late model/tool/UI
      // write is rejected from this point onward. Request cancellation only
      // after it commits, then stop observing the Temporal activity promise.
      // TRY_CANCEL allows this workflow to move to cancellation-wait without
      // confusing Temporal completion/cancellation with local process safety.
      scope.cancel();
      return settlement.action !== "paused";
    }

    if (outcome.kind === "failure") {
      // A capacity wait may have committed just before the activity
      // transport/worker failed. Recover that durable same-turn boundary
      // before generic failSession can overwrite the nonterminal turn.
      {
        const capacityWait = await activity.getCodexCapacityWait({
          workspaceId,
          sessionId,
        });
        if (capacityWait) {
          await waitForProviderCapacity(capacityWait, capacityWaitEntryBaseline);
          return true;
        }
      }
      // The turn activity already classified a precise MCP request timeout,
      // but its DB checkpoint/fanout path itself failed before any model
      // request. Finish that exact generation-2+ recovery through the bounded
      // control-activity lane instead of terminalizing the turn and arming a
      // fresh goal continuation from unchanged history.
      const escapedMcpTimeout = escapedMcpTimeoutRecoveryDetail(outcome.error);
      if (escapedMcpTimeout) {
        const recovery = await activity.recoverEscapedMcpTimeout({
          accountId,
          workspaceId,
          sessionId,
          attemptId,
          ...escapedMcpTimeout,
        });
        if (recovery.action !== "ineligible") {
          const seenWakeups = wakeups;
          const seenInterruptionWakeups = interruptionWakeups;
          await condition(
            () => interruptionWakeups !== seenInterruptionWakeups || wakeups !== seenWakeups,
            escapedMcpTimeout.continueDelayMs,
          );
          return true;
        }
      }
      // An ungraceful worker death never reaches the activity's graceful
      // recovery path — it surfaces here as a heartbeat-timeout failure.
      // Conversation truth was still dual-written during the turn, so the
      // same turn is marked recovering and the loop re-claims it on a healthy worker —
      // bounded by a per-turn redispatch counter persisted on the turn row.
      const workerDeath = workerDeathFailure(outcome.error);
      if (workerDeath) {
        const recovery = await activity.recoverDispatch({
          accountId,
          workspaceId,
          sessionId,
          attemptId,
          timeoutType: workerDeath.timeoutType,
        });
        if (recovery.action !== "exceeded") {
          // "recovering": the next claim creates a new attempt for this same
          // current inference. "stale": the
          // timed-out attempt actually settled the turn (a zombie finished
          // after the server gave up on its heartbeats); nothing to redo.
          return true;
        }
        // The worker-death activity atomically committed failed turn/session
        // truth when the bounded redispatch ceiling was exceeded.
        return false;
      }
      const retryDelayMs = unclaimedAttemptRetryDelayMs(unclaimedAttemptFailures + 1);
      const classifiedAdmissionFailure = preClaimFailureDetail(outcome.error);
      if (classifiedAdmissionFailure?.code === "contract_skew") {
        preClaimContractSkewSince ??= Date.now();
      } else {
        preClaimContractSkewSince = undefined;
      }
      const admissionFailure = boundPreClaimContractSkew(
        classifiedAdmissionFailure,
        preClaimContractSkewSince ?? Date.now(),
        Date.now(),
      );
      const admissionFailureDisposition = admissionFailure?.disposition;
      deprecatePatch("session-postclaim-database-recovery-v1");
      const postClaimDatabaseRecovery = postClaimDatabaseRecoveryDetail(outcome.error);
      // Keep this marker immediately adjacent to the changed command.
      deprecatePatch("session-preclaim-failure-classification-v1");
      const failure = await activity.failSessionAttempt({
        accountId,
        workspaceId,
        sessionId,
        attemptId,
        workflowId: workflowInfo().workflowId,
        retryDelayMs,
        ...(admissionFailureDisposition
          ? { preClaimFailureDisposition: admissionFailureDisposition }
          : {}),
        ...(admissionFailure ? { preClaimFailure: admissionFailure } : {}),
        ...(admissionFence ? { admissionFence } : {}),
        ...(admissionFence && admissionWakeRevision !== undefined ? { admissionWakeRevision } : {}),
        ...(postClaimDatabaseRecovery ? { postClaimDatabaseRecovery } : {}),
        trigger,
        ...workflowTurnFailure(outcome.error),
      });
      // An unclaimed or recovering attempt leaves recoverable work: wait, then
      // re-read durable state. Neither path replays model or tool side effects
      // speculatively.
      if (failure.action === "unclaimed" || failure.action === "recovering") {
        unclaimedAttemptFailures += 1;
        await condition(
          () =>
            unclaimedAttemptWakeChanged(preDispatchRetryWakeBaseline, {
              wakeups,
              interruptionWakeups,
              approvalWakeups,
              capacityWakeups,
            }),
          failure.action === "recovering"
            ? (failure.continueDelayMs ?? retryDelayMs)
            : retryDelayMs,
        );
        return true;
      }
      unclaimedAttemptFailures = 0;
      preClaimContractSkewSince = undefined;
      return failure.action !== "failed" && failure.action !== "terminal";
    }

    unclaimedAttemptFailures = 0;
    preClaimContractSkewSince = undefined;
    if (outcome.result.status === "unclaimed") {
      return true;
    }

    if (outcome.result.status === "failed") {
      return false;
    }

    if (outcome.result.status === "cancelled") {
      // A typed cancellation is normally observed through the control-signal
      // branch above, after Pause/Steer has durably fenced the attempt. A
      // worker can nevertheless return the same shape without closing its
      // attempt row, for example after losing a settlement race. Blindly
      // re-peeking then retries forever against `turn.status = running` and
      // strands every later prompt. Close the exact attempt through the
      // generation-fenced redispatch transaction and try the turn again.
      // `returned` says that no worker died: such ends have their own bound
      // and a growing pause between attempts. If the attempt actually settled
      // meanwhile, the transaction is a stale no-op and the next peek
      // observes truth.
      const recovery = await activity.recoverDispatch({
        accountId,
        workspaceId,
        sessionId,
        attemptId: outcome.result.attemptId,
        timeoutType: "HEARTBEAT",
        returned: { exitReason: outcome.result.exitReason ?? "unspecified" },
      });
      return cancelledAttemptRecoveryMayContinue(recovery.action);
    }

    if (outcome.result.capacityWait) {
      await waitForProviderCapacity(outcome.result.capacityWait, capacityWaitEntryBaseline);
      return true;
    }

    if (outcome.result.deferredUntilWake) {
      return deferredResultMayContinue(capacityWaitEntryBaseline.wakeups, wakeups);
    }

    if (outcome.result.status === "requires_action") return true;

    const holdMs = continuationHoldMs(outcome.result, ROTATION_IDLE_FLOOR_MS);
    if (holdMs > 0) {
      // Provider recovery / rotation all-capped idle: hold the loop so the same
      // turn or an active goal does not immediately re-enter the same rate-limit window.
      // A rotation all-capped idle is a MANDATORY hold (idleUntilReset) — a 0/elapsed
      // delay can never skip it (invariant 4: NO THRASH). A control or user signal
      // ends the wait early and is handled by the main loop.
      const seenWakeups = wakeups;
      const seenInterruptionWakeups = interruptionWakeups;
      await condition(
        () => interruptionWakeups !== seenInterruptionWakeups || wakeups !== seenWakeups,
        holdMs,
      );
    }
    return true;
  }
}

export function isSessionAttemptQuiescenceProof(
  value: unknown,
): value is activities.SessionAttemptQuiescenceProof {
  if (!value || typeof value !== "object") return false;
  const proof = value as Record<string, unknown>;
  return [
    "accountId",
    "workspaceId",
    "sessionId",
    "attemptId",
    "workflowId",
    "workflowRunId",
    "activityId",
  ].every((field) => typeof proof[field] === "string" && proof[field].length > 0);
}

function sessionAttemptQuiescenceProofKey(proof: activities.SessionAttemptQuiescenceProof): string {
  return `${proof.attemptId}:${proof.workflowRunId}:${proof.activityId}`;
}
