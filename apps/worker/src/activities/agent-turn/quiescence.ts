import { type SessionAttemptQuiescenceCommit } from "@opengeni/db";
import { type TurnToolCancellationFence } from "@opengeni/runtime";
import { type GitCredentialRenewalController } from "../git-credential-renewal";
import { type RunCredentialRenewalController } from "../run-credential-renewal";
import { type CodemodeTokenRenewalController } from "../codemode-token-renewal";
import type {
  TurnActivityServices as ActivityServices,
  RunAgentTurnResult,
  SessionAttemptQuiescenceProof,
} from "../types";
import { type ResumedTurnSandbox } from "../../sandbox-resume/services";
import { type WarmWorkspaceSnapshotPromise } from "../../sandbox-resume/workspace-snapshot";
import { SANDBOX_ARCHIVE_CAPTURE_MAX_TIMEOUT_MS } from "@opengeni/config";
import { type SessionEvent } from "@opengeni/contracts";
import { sleep } from "./sandbox-provision";
import { errorMessage } from "@opengeni/contracts/values";

type TurnActivityStatus = RunAgentTurnResult["status"] | "unknown";

/**
 * Whether an attempt that ends with a status has settled, so that its turn is
 * done or belongs to a later attempt. Typed over every status, so a new one
 * must be decided here.
 */
const ATTEMPT_SETTLED: Record<TurnActivityStatus, boolean> = {
  idle: true,
  requires_action: true,
  failed: true,
  cancelled: true,
  recovering: true,
  waiting_capacity: true,
  // Never owned a turn.
  unclaimed: false,
  // May still own its turn.
  unknown: false,
};

export function shouldRunTurnEndWorkspacePersistence(input: {
  activityStatus: TurnActivityStatus;
  cancellationRequested: boolean;
  deadlineRotationRequested?: boolean;
}): boolean {
  return (
    input.activityStatus !== "cancelled" &&
    !input.cancellationRequested &&
    input.deadlineRotationRequested !== true
  );
}

/**
 * Periodic workspace snapshots protect work performed during a long-running
 * turn. Before the first provider request reaches the wire there is no
 * mid-turn agent work to protect; snapshotting platform setup at that point can
 * instead make the request wait behind the snapshot's workspace-write fence.
 */
export function shouldStartPeriodicWorkspaceSnapshot(input: {
  firstProviderRequestStarted: boolean;
  snapshotInFlight: boolean;
  turnEndCaptureInProgress: boolean;
  deadlineRotationRequested: boolean;
}): boolean {
  return (
    input.firstProviderRequestStarted &&
    !input.snapshotInFlight &&
    !input.turnEndCaptureInProgress &&
    !input.deadlineRotationRequested
  );
}

/**
 * Temporal cancellation is delivery/transport state, never proof that the
 * dying activity crossed its mandatory sandbox-tool fence. If that fence
 * fails, surface the fence failure instead of retaining a misleading typed
 * cancellation; replacement admission remains closed because no durable
 * quiescence receipt was written.
 */
export function assertPhysicalToolQuiescenceForCancellation(input: {
  acknowledgeQuiescence: boolean;
  physicalToolQuiescenceConfirmed: boolean;
  failure: unknown;
}): void {
  if (!input.acknowledgeQuiescence || input.physicalToolQuiescenceConfirmed) return;
  if (input.failure instanceof Error) throw input.failure;
  throw new Error("Physical sandbox-tool quiescence could not be confirmed", {
    cause: input.failure,
  });
}

/** A physically drained attempt must leave one durable recovery producer. The
 * direct Postgres receipt is preferred; after its bounded retries exhaust, an
 * exact Temporal proof signal is sufficient because the workflow persists it
 * through an independently retrying DB-only control activity. */
export function assertSessionAttemptQuiescenceRecoveryDurable(input: {
  acknowledgeQuiescence: boolean;
  physicalToolQuiescenceConfirmed: boolean;
  receiptOrProofDurable: boolean;
  failure: unknown;
}): void {
  if (
    !input.acknowledgeQuiescence ||
    !input.physicalToolQuiescenceConfirmed ||
    input.receiptOrProofDurable
  ) {
    return;
  }
  if (input.failure instanceof Error) throw input.failure;
  throw new Error("Physical quiescence had no durable receipt or recovery proof", {
    cause: input.failure,
  });
}

export const QUIESCENCE_PROOF_SIGNAL_INITIAL_RETRY_MS = 250;
export const QUIESCENCE_PROOF_SIGNAL_MAX_RETRY_MS = 5_000;
export const TURN_QUIESCENCE_WATCHDOG_MS = 5 * 60_000;
export const TURN_FINALIZER_STEP_TIMEOUT_MS = 30_000;

/** A fenced activity must never heartbeat forever while physical cleanup is
 * stuck. The callback requests host-owned containment, which drains peer turns
 * before applying its final exit policy. A timeout is never quiescence proof. */
export function armTurnQuiescenceWatchdog(input: {
  enabled: boolean;
  timeoutMs?: number;
  snapshotProgress?: () => WarmWorkspaceSnapshotPromise["settled"]["tarProgress"];
  onTimeout?: () => void;
  terminateWorker: () => void;
}): () => void {
  if (!input.enabled) return () => undefined;
  let armed = true;
  const timeoutMs = input.timeoutMs ?? TURN_QUIESCENCE_WATCHDOG_MS;
  const check = () => {
    if (!armed) return;
    // A large streamed tar can take longer than a stage timeout. Only
    // successful spool writes buy time, never a lease renewal or heartbeat.
    // Sample at expiry rather than allocating a timer on every chunk.
    const progress = input.snapshotProgress?.();
    if (progress && progress.lastWriteAt !== null) {
      const remaining =
        Math.min(
          progress.lastWriteAt + timeoutMs,
          progress.startedAt + SANDBOX_ARCHIVE_CAPTURE_MAX_TIMEOUT_MS,
        ) - performance.now();
      if (remaining > 0) {
        timer = setTimeout(check, Math.ceil(remaining));
        timer.unref?.();
        return;
      }
    }
    input.onTimeout?.();
    input.terminateWorker();
  };
  let timer = setTimeout(check, timeoutMs);
  timer.unref?.();
  return () => {
    if (!armed) return;
    armed = false;
    clearTimeout(timer);
  };
}

/** Persist the authoritative receipt or durably hand the exact physical proof
 * to Temporal. This retries signal delivery, not DB eligibility or workflow
 * state. The proof object never changes between attempts. */
export async function persistOrSignalSessionAttemptQuiescence(input: {
  proof: SessionAttemptQuiescenceProof;
  persistReceipt: () => Promise<SessionAttemptQuiescenceCommit>;
  deliverWorkflowWake?: (
    wake: NonNullable<SessionAttemptQuiescenceCommit["workflowWake"]>,
  ) => Promise<unknown>;
  publishEvents: (events: SessionEvent[]) => Promise<unknown>;
  signalProof: ActivityServices["signalSessionAttemptQuiesced"];
  sleep?: (ms: number) => Promise<void>;
  heartbeat?: (attempt: number, delayMs: number) => void;
  onReceiptFailure?: (error: unknown) => void;
  onWakeFailure?: (error: unknown) => void;
  onPublishFailure?: (error: unknown) => void;
  onSignalFailure?: (error: unknown, attempt: number, delayMs: number) => void;
}): Promise<"receipt" | "signal"> {
  let receipt: SessionAttemptQuiescenceCommit;
  try {
    receipt = await input.persistReceipt();
  } catch (receiptError) {
    input.onReceiptFailure?.(receiptError);
    if (!input.signalProof) {
      throw new Error("Session-attempt quiescence proof signaler is unavailable", {
        cause: receiptError,
      });
    }
    const delay = input.sleep ?? sleep;
    let retryMs = QUIESCENCE_PROOF_SIGNAL_INITIAL_RETRY_MS;
    let attempt = 1;
    for (;;) {
      try {
        await input.signalProof(input.proof);
        return "signal";
      } catch (signalError) {
        input.onSignalFailure?.(signalError, attempt, retryMs);
        try {
          input.heartbeat?.(attempt, retryMs);
        } catch {
          // Heartbeat telemetry is not proof delivery and cannot replace or
          // interrupt the exact signal retry loop.
        }
        await delay(retryMs);
        retryMs = Math.min(retryMs * 2, QUIESCENCE_PROOF_SIGNAL_MAX_RETRY_MS);
        attempt += 1;
      }
    }
  }

  if (receipt.workflowWake && input.deliverWorkflowWake) {
    try {
      await input.deliverWorkflowWake(receipt.workflowWake);
    } catch (wakeError) {
      // The exact revision is already durable. Immediate delivery is latency
      // optimization only; the outbox dispatcher remains the repair path.
      input.onWakeFailure?.(wakeError);
    }
  }
  try {
    await input.publishEvents(receipt.events);
  } catch (publishError) {
    // Postgres already committed quiesced_at, the queue event, and the wake.
    // NATS is live fanout only; never misclassify its failure as receipt loss.
    input.onPublishFailure?.(publishError);
  }
  return "receipt";
}

/**
 * Cross the non-detachable physical boundary for one dying attempt. Temporal's
 * cancellation signal is intentionally absent: cancellation is transport, not
 * proof that sandbox tools and attempt-owned credential writers have drained.
 * A replacement may be admitted only after this function resolves and the
 * caller durably persists or signals the exact quiescence receipt.
 */
export async function drainAttemptOwnedSandboxWriters(input: {
  toolCancellationFence: Pick<
    TurnToolCancellationFence,
    "cancel" | "waitForQuiescence" | "handOffRemoteOperations"
  > | null;
  cancellationReason?: unknown;
  /** The attempt ends because its worker is shutting down: hand still-running
   * machine operations to the session's command ledger with a stop request
   * instead of waiting for each machine to answer. The worker's force stop
   * follows within seconds, and a drain still waiting then would leave the
   * attempt unsettled until its heartbeat timeout. */
  handOffRemoteOperations?: boolean;
  gitCredentialRenewals: readonly Pick<GitCredentialRenewalController, "stop">[];
  codemodeTokenRenewal: Pick<CodemodeTokenRenewalController, "stop"> | null;
  runCredentialRenewal: Pick<RunCredentialRenewalController, "stop"> | null;
  onStage?: (stage: "tool_writers" | "credential_renewals") => void;
  /** Runs once the attempt's tools are told to stop, before waiting for them.
   * It must not write to the sandbox. */
  onWritersCancelled?: () => Promise<void>;
  /** Runs once the attempt's own processes have ended, before the renewals
   * stop: a renewal can hold its stop for as long as the sandbox does not
   * answer. It must not write to the sandbox, and must not throw. */
  onToolWritersSettled?: () => Promise<void>;
}): Promise<void> {
  input.onStage?.("tool_writers");
  if (input.toolCancellationFence) {
    if (input.handOffRemoteOperations) input.toolCancellationFence.handOffRemoteOperations?.();
    input.toolCancellationFence.cancel(
      input.cancellationReason ?? new Error("TURN_ATTEMPT_FENCED"),
    );
  }
  await input.onWritersCancelled?.();
  await input.toolCancellationFence?.waitForQuiescence();
  await input.onToolWritersSettled?.();
  input.onStage?.("credential_renewals");
  await Promise.all(input.gitCredentialRenewals.map(async (renewal) => await renewal.stop()));
  await input.codemodeTokenRenewal?.stop();
  await input.runCredentialRenewal?.stop();
}

/** Persist the exact turn's second-stage release only after the caller has
 * crossed the physical writer boundary. This wait is intentionally independent
 * of Temporal cancellation: it is a short idempotent DB transaction that closes
 * the durable archive-capture fence. Bounded retries cover a rollout connection
 * reset without turning ordinary finalizer housekeeping into lifecycle state. */
export async function releaseTurnSandboxAfterWriterDrain(
  sandbox: Pick<ResumedTurnSandbox, "release">,
  options: {
    maxAttempts?: number;
    retryDelayMs?: number;
    wait?: (delayMs: number) => Promise<void>;
    deferredSnapshot?: () => WarmWorkspaceSnapshotPromise;
  } = {},
): Promise<void> {
  const maxAttempts = Math.max(1, options.maxAttempts ?? 3);
  const retryDelayMs = Math.max(0, options.retryDelayMs ?? 50);
  const wait = options.wait ?? sleep;
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      await sandbox.release({ workspaceWritersQuiesced: true });
      return;
    } catch (error) {
      lastError = error;
      if (attempt < maxAttempts) {
        await wait(retryDelayMs * attempt);
      }
    }
  }
  // Only an exhausted handoff needs the checkpoint it skipped. Its ordinary
  // warm claim requires the exact holder, so a lost release acknowledgement
  // cannot authorize a read of a released or replaced box. Join the provider
  // even when the bounded caller wait expires. Preserve the release error.
  if (options.deferredSnapshot) {
    try {
      const capture = options.deferredSnapshot();
      try {
        await capture;
      } finally {
        await capture.settled;
      }
    } catch {
      // Best effort, as for the original turn-end checkpoint.
    }
  }
  throw lastError;
}

/**
 * Await bounded, idempotent finalizer housekeeping only while this Temporal
 * activity still owns its execution window. A completed turn must never keep
 * heartbeating forever because a provider/tool close promise did not settle:
 * that strands every later durable prompt behind an already-terminal attempt.
 * Cancellation or the hard timeout detaches the operation with a rejection
 * handler; the operation may still finish its attempt-scoped cleanup, but it
 * cannot pin activity terminalization.
 */
export async function waitForTurnFinalizerStep<T>(
  operation: Promise<T>,
  signal: AbortSignal | undefined,
  timeoutMs = TURN_FINALIZER_STEP_TIMEOUT_MS,
): Promise<T | undefined> {
  if (signal?.aborted) {
    void operation.catch(() => undefined);
    return undefined;
  }

  let resolveDetached: (() => void) | undefined;
  const detached = new Promise<undefined>((resolve) => {
    resolveDetached = () => resolve(undefined);
  });
  const detach = (): void => {
    void operation.catch(() => undefined);
    resolveDetached?.();
  };
  signal?.addEventListener("abort", detach, { once: true });
  const timeout = setTimeout(detach, Math.max(1, timeoutMs));
  timeout.unref?.();
  try {
    return await Promise.race([operation, detached]);
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", detach);
  }
}

/**
 * Flush provider-facing stream state while the attempt still owns its activity
 * window. On Pause/Steer, both promises are detached with rejection handlers:
 * neither a runtime batcher nor an uncooperative provider completion promise
 * may pin the activity behind cancellation after durable writes are fenced.
 */
export async function waitForTurnStreamCleanup(
  batcherFlush: Promise<unknown>,
  providerCompleted: Promise<unknown>,
  signal: AbortSignal | undefined,
): Promise<void> {
  await waitForTurnFinalizerStep(batcherFlush, signal);
  await waitForTurnFinalizerStep(providerCompleted, signal);
}

export class IncompleteAgentStreamError extends Error {
  readonly name = "IncompleteAgentStreamError";

  constructor(message = "Agent stream ended without a successful terminal output") {
    super(message);
  }
}

/**
 * Prove that SDK completion authority did not report a failure or runtime
 * cancellation. The Agents SDK closes its ReadableStream immediately when its
 * run signal aborts, so iterator EOF is not completion authority: the separate
 * `completed` promise carries the eventual run failure.
 *
 * Only Temporal cancellation detaches cleanup. Internal runtime cancellation
 * such as a provider-deadline sandbox rotation must escape to the turn failure
 * settlement path, which checkpoints and redispatches the same logical turn.
 */
export async function assertSuccessfulAgentStreamCompletion(input: {
  batcherFlush: Promise<unknown>;
  stream: {
    completed: Promise<void>;
    error: unknown;
  };
  temporalCancellationSignal: AbortSignal | undefined;
  runtimeCancellationSignal: AbortSignal;
}): Promise<void> {
  await waitForTurnStreamCleanup(
    input.batcherFlush,
    input.stream.completed,
    input.temporalCancellationSignal,
  );

  if (input.runtimeCancellationSignal.aborted) {
    throw (
      input.runtimeCancellationSignal.reason ??
      new IncompleteAgentStreamError("Agent stream was cancelled without a terminal reason")
    );
  }
  if (input.stream.error !== null && input.stream.error !== undefined) {
    throw input.stream.error;
  }
}

/** Call after any more-specific empty-stream recovery has had priority. */
export function assertAgentStreamNotCancelled(cancelled: boolean): void {
  if (cancelled) {
    throw new IncompleteAgentStreamError("Agent stream was cancelled without a terminal result");
  }
}

/** Interruption streams do not produce a normal final output. Call this only
 * after the interruption branch has settled any required action. A successful
 * runtime-owned input wait is a normal terminal result without assistant text;
 * its authority comes from prepared tools, never the provider's output. */
export function requireAgentStreamFinalOutput(
  finalOutput: unknown | undefined,
  inputWaitYielded = false,
): unknown {
  if (inputWaitYielded) return "";
  if (finalOutput === undefined) {
    throw new IncompleteAgentStreamError();
  }
  return finalOutput;
}

/**
 * Every settlement (terminal, paused for a person, recovering, waiting for
 * capacity) closes the active attempt before turn finalization. The
 * ordinary workspace admission therefore correctly returns `attempt_fenced`
 * for the final attempt-qualified credential deletion. Retry only that exact
 * settled-attempt case directly; every other fence/status and the direct
 * deletion itself remain fail-closed.
 */
export async function clearAttemptCredentialsWithSettledFence(input: {
  activityStatus: TurnActivityStatus;
  runWorkspaceFencedClear: () => Promise<void>;
  clearExactAttempt: () => Promise<void>;
  onSettledAttemptFence: () => void;
}): Promise<void> {
  await runAttemptCredentialWriteWithSettledFence({
    activityStatus: input.activityStatus,
    runWorkspaceFenced: input.runWorkspaceFencedClear,
    runExactAttempt: input.clearExactAttempt,
    onSettledAttemptFence: input.onSettledAttemptFence,
  });
}

/**
 * The same settled-attempt rule for any attempt-qualified run credential
 * write at turn end that is successor-safe on its own (it touches only this
 * attempt's generations and loses to a successor's).
 */
export async function runAttemptCredentialWriteWithSettledFence<T>(input: {
  activityStatus: TurnActivityStatus;
  runWorkspaceFenced: () => Promise<T>;
  runExactAttempt: () => Promise<T>;
  onSettledAttemptFence: () => void;
}): Promise<T> {
  try {
    return await input.runWorkspaceFenced();
  } catch (error) {
    const settledAttemptFence =
      error instanceof Error &&
      error.name === "SandboxWorkspaceMutationFencedError" &&
      (error as Error & { code?: unknown }).code === "attempt_fenced" &&
      ATTEMPT_SETTLED[input.activityStatus];
    if (!settledAttemptFence) throw error;
    input.onSettledAttemptFence();
    return await input.runExactAttempt();
  }
}

export function turnFinalizerCancellationSignal(
  temporalSignal: AbortSignal | undefined,
  activityStatus: TurnActivityStatus,
): AbortSignal | undefined {
  if (activityStatus !== "cancelled" || temporalSignal?.aborted) return temporalSignal;
  const fenced = new AbortController();
  fenced.abort(new Error("TURN_ATTEMPT_FENCED"));
  return fenced.signal;
}

export type MandatoryHistoryPersistenceStage = "history_append" | "sandbox_envelope";

/**
 * Preserve the exact storage failure for the permission-controlled turn event
 * while attaching only a stable, non-secret operation token to public worker
 * diagnostics. Mandatory history failures remain terminal and never inherit a
 * provider-retry classification from coincidental source text or status.
 */
export class MandatoryHistoryPersistenceError extends Error {
  readonly name = "MandatoryHistoryPersistenceError";
  readonly cause: unknown;

  constructor(
    readonly stage: MandatoryHistoryPersistenceStage,
    cause: unknown,
  ) {
    super(errorMessage(cause));
    this.cause = cause;
  }
}

export async function runMandatoryHistoryPersistenceStep<T>(
  stage: MandatoryHistoryPersistenceStage,
  operation: () => Promise<T>,
): Promise<T> {
  try {
    return await operation();
  } catch (cause) {
    throw new MandatoryHistoryPersistenceError(stage, cause);
  }
}

export type OpStreamFinalizer = {
  finalizeOpStreamOps(toolCallIds?: readonly string[]): Promise<void>;
};

/** Release only durably recorded tool results, or the complete durable turn. */
export async function finalizeDurableTurnOpStreams(
  sessions: readonly unknown[],
  fallback: OpStreamFinalizer | null,
  toolCallIds?: readonly string[],
): Promise<void> {
  const candidates = new Set<OpStreamFinalizer>();
  for (const session of sessions) {
    const candidate = session as Partial<OpStreamFinalizer> | null;
    if (typeof candidate?.finalizeOpStreamOps === "function") {
      candidates.add(candidate as OpStreamFinalizer);
    }
  }
  if (candidates.size === 0 && fallback) {
    candidates.add(fallback);
  }
  for (const candidate of candidates) {
    try {
      await candidate.finalizeOpStreamOps(toolCallIds);
    } catch {
      // The runner's retention TTL owns the fallback.
    }
  }
}
