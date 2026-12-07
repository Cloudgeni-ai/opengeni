import { randomUUID } from "node:crypto";
import { isCancellation } from "@temporalio/workflow";
import type { OrchestratorQuiescenceProof, OrchestratorSessionCounters } from "@opengeni/db";
import type * as activities from "../activities";
import type { PeekSessionWorkInput } from "../activities/types";

type PeekSessionWorkResult = Awaited<ReturnType<typeof activities.peekSessionWork>>;
import {
  boundPreClaimContractSkew,
  cancelledAttemptRecoveryMayContinue,
  capacityWakeJitterMs,
  continuationHoldMs,
  deferredResultMayContinue,
  escapedMcpTimeoutRecoveryDetail,
  HUMAN_INPUT_EXPIRY_STALE_RETRY_MS,
  humanInputDeadlineWaitMs,
  isSessionAttemptQuiescenceProof,
  isSessionReadOnlyFailure,
  isTurnActivityFenceCancellation,
  postClaimDatabaseRecoveryDetail,
  preClaimFailureDetail,
  recoveryBackoffWaitMs,
  ROTATION_IDLE_FLOOR_MS,
  unclaimedAttemptRetryDelayMs,
  unclaimedAttemptWakeChanged,
  workerDeathFailure,
  type SessionWakeCounters,
} from "../workflows/session";
import { workflowFailureMessage } from "../workflows/activities";

/**
 * The Postgres session coordinator: a port of `sessionWorkflow`
 * (apps/worker/src/workflows/session.ts) that takes the post-patch branch of
 * every `patched()` gate and calls the same activities. Comments that explain
 * the workflow's decisions live there; this file notes only where the two
 * engines differ.
 *
 * - Signal counters are read from `orchestrator_sessions` (the host refreshes
 *   them on NOTIFY and on every lease renewal), not counted in memory.
 * - Every Temporal timer is a `host.wait`. A long wait whose deadline the
 *   database already knows may park the loop: the lease is released with
 *   `next_wake_at` at the deadline, and the next claim starts again from the
 *   top, where the peek re-derives the same wait (the role continue-as-new
 *   plays for a Temporal run, which is why this loop never continues as new).
 * - Each "return" of the workflow is `close()`: a compare-and-set release of
 *   the lease against the counters the loop last saw. A signal that landed
 *   meanwhile fails it and the loop goes on, as a Temporal workflow sees the
 *   signal before it completes.
 * - A turn is a row in `orchestrator_turn_dispatches`. A loop that restarts
 *   while a turn it dispatched is in flight, or finished but not yet
 *   processed, re-attaches to it instead of dispatching again.
 */

export type SessionLoopInput = {
  accountId: string;
  workspaceId: string;
  sessionId: string;
  capacityWakeJitterMaxMs?: number;
};

export type TurnDispatchStart = {
  attemptId: string;
  turn: activities.RunAgentTurnInput;
  admissionFence?: activities.FailSessionAttemptInput["admissionFence"];
  admissionWakeRevision?: number;
  /**
   * The loop's signal counters when it dispatched. A coordinator that
   * re-attaches judges signals that landed while the turn ran against these,
   * as a Temporal run replays them from history. Absent on rows written before
   * this field existed; those fall back to the counters at re-attach.
   */
  baseline?: SessionWakeCounters;
};

export type TurnOutcome =
  | { kind: "result"; result: activities.RunAgentTurnResult }
  | { kind: "failure"; error: unknown };

export type AttachedTurn = TurnDispatchStart & { dispatchId: string };

export type WaitOptions = {
  /**
   * The deadline is durable (re-derived by the next peek, or recorded as
   * the hold): the host may park the loop instead of waiting in memory.
   */
  park?: { holdUntilMs?: number };
  /**
   * The loop only waits for this turn's outcome (or a control signal): the
   * host may park the loop while the turn runs, releasing its lease and
   * slot. The turn's settlement or a signal wakes the session, and the next
   * claim re-attaches to the turn.
   */
  parkTurn?: { dispatchId: string };
  signal?: AbortSignal;
};

export type SessionLoopHost = {
  input: SessionLoopInput;
  workflowId: string;
  /** `pg:` run id of this claim. */
  runId: string;
  counters(): OrchestratorSessionCounters;
  pendingProofs(): OrchestratorQuiescenceProof[];
  /** Resolve true when `predicate` holds, false at the timeout. */
  wait(
    predicate: () => boolean,
    timeoutMs: number | undefined,
    options?: WaitOptions,
  ): Promise<boolean>;
  control<T>(name: ControlActivityName, input: unknown): Promise<T>;
  /** Fenced peek: `{ kind: "deleted" }` once this loop no longer owns the session. */
  peek(input: PeekSessionWorkInput): Promise<PeekSessionWorkResult>;
  maybeContinueGoal(input: unknown): Promise<activities.MaybeContinueGoalResult>;
  turn: {
    dispatch(start: TurnDispatchStart): Promise<string>;
    outcome(dispatchId: string): Promise<TurnOutcome>;
    cancel(dispatchId: string): Promise<void>;
    processed(dispatchId: string): Promise<void>;
  };
  /** Compare-and-set close; false when a signal landed and the loop must go on. */
  close(options?: { remove?: boolean }): Promise<boolean>;
  /** True when the last peek's `deleted` came from the ownership fence. */
  fenced(): boolean;
  removeProof(key: string): Promise<void>;
  /**
   * The decision a settlement already applied for this exact attempt, read
   * when this loop's settlement answers `stale` (see
   * appliedSessionAttemptInterruptionDecision): the loop that settled it may
   * have stopped before it cancelled the turn.
   */
  appliedSettlement?(attemptId: string): Promise<"paused" | "continue" | null>;
  /** A turn this session dispatched whose outcome no loop processed yet. */
  attached?: AttachedTurn;
  /** A recorded post-turn hold still running at claim time. */
  holdUntilMs?: number | null;
  /**
   * This claim was made due by the row's durable timer (no signal since it
   * was set): the deadline it fired at. A parked capacity wait resumed by it
   * spreads the wake as a timer, as the Temporal timer branch does.
   */
  resumedByTimerAtMs?: number;
  now(): number;
  random(): number;
  warn(message: string, fields?: Record<string, unknown>): void;
};

export type ControlActivityName =
  | "enqueueGoalRetryWake"
  | "expireSessionHumanInput"
  | "expireSessionInteractionIntervention"
  | "expireScheduledRunHumanWait"
  | "failSessionAttempt"
  | "getCodexCapacityWait"
  | "markSessionIdle"
  | "persistSessionAttemptQuiescence"
  | "reconcileSessionAttemptQuiescence"
  | "reconcileSettledSessionAttempt"
  | "reconcileCodexCapacityWait"
  | "recoverDispatch"
  | "recoverEscapedMcpTimeout"
  | "settleSessionInterruptions"
  | "settleSessionInputWait";

const SECOND = 1_000;

function proofKey(proof: OrchestratorQuiescenceProof): string {
  return `${proof.attemptId}:${proof.workflowRunId}:${proof.activityId}`;
}

export async function runSessionLoop(host: SessionLoopHost): Promise<void> {
  const input = host.input;
  const activity = <T>(name: ControlActivityName, value: unknown) => host.control<T>(name, value);
  // Signal counters as the workflow names them, read from the row.
  const c = () => host.counters();
  const wakeups = () => c().wake;
  const interruptionWakeups = () => c().interruption;
  const approvalWakeups = () => c().approval;
  const capacityWakeups = () => c().capacity;
  const signalVersion = () => {
    const v = c();
    return v.wake + v.interruption + v.approval + v.capacity + v.proof;
  };
  const nonControlSignalVersion = () => {
    const v = c();
    return v.wake + v.approval + v.capacity;
  };
  const persistedQuiescenceProofs = new Set<string>();
  // The handler's scope check, applied when the loop reads the durable proof.
  const validProofs = () =>
    host.pendingProofs().filter((proof) => {
      const key = proofKey(proof);
      return !persistedQuiescenceProofs.has(key);
    });
  const pendingProofCount = () => validProofs().length;
  let unclaimedAttemptFailures = 0;
  // Set when this claim resumed a parked loop at its durable deadline.
  let timerResumeAtMs = host.resumedByTimerAtMs;
  let preClaimContractSkewSince: number | undefined;

  async function persistPendingQuiescenceProofs(): Promise<void> {
    for (;;) {
      const proof = validProofs()[0];
      if (!proof) return;
      const key = proofKey(proof);
      if (
        isSessionAttemptQuiescenceProof(proof) &&
        proof.accountId === input.accountId &&
        proof.workspaceId === input.workspaceId &&
        proof.sessionId === input.sessionId &&
        proof.workflowId === host.workflowId
      ) {
        try {
          await activity("persistSessionAttemptQuiescence", proof);
        } catch (error) {
          if (!isSessionReadOnlyFailure(error)) throw error;
          host.warn("Session attempt quiescence proof dropped: session is read-only");
        }
      }
      persistedQuiescenceProofs.add(key);
      await host.removeProof(key);
    }
  }

  async function waitForProviderCapacity(
    initial: activities.CodexCapacityWaitRef,
    entryBaseline?: { wakeups: number; capacityWakeups: number; interruptionWakeups?: number },
  ): Promise<void> {
    let current = initial;
    let firstEntryBaseline = entryBaseline;
    for (;;) {
      const seenWakeups = firstEntryBaseline?.wakeups ?? wakeups();
      const seenCapacityWakeups = firstEntryBaseline?.capacityWakeups ?? capacityWakeups();
      const seenInterruptionWakeups =
        firstEntryBaseline?.interruptionWakeups ?? interruptionWakeups();
      firstEntryBaseline = undefined;
      if (interruptionWakeups() !== seenInterruptionWakeups) return;
      const parsedDeadline = Date.parse(current.nextCheckAt);
      // Only the first entry after the claim can be the park's own timer.
      const resumedByTimerAtMs = Number.isFinite(parsedDeadline) ? timerResumeAtMs : undefined;
      timerResumeAtMs = undefined;
      const timerJitter = async (): Promise<boolean> => {
        const timerJitterMs = capacityWakeJitterMs(
          "timer",
          host.random(),
          input.capacityWakeJitterMaxMs,
        );
        if (timerJitterMs > 0) {
          await host.wait(() => interruptionWakeups() !== seenInterruptionWakeups, timerJitterMs);
          if (interruptionWakeups() !== seenInterruptionWakeups) return false;
        }
        return true;
      };
      const timerMs = Number.isFinite(parsedDeadline)
        ? Math.max(0, parsedDeadline - host.now())
        : 0;
      const observedCause = (): activities.ReconcileCodexCapacityWaitInput["cause"] =>
        wakeups() !== seenWakeups
          ? "queue"
          : capacityWakeups() !== seenCapacityWakeups
            ? "signal"
            : "timer";
      let cause: activities.ReconcileCodexCapacityWaitInput["cause"] = "timer";
      let spread = false;
      if (wakeups() !== seenWakeups) {
        cause = "queue";
      } else if (capacityWakeups() !== seenCapacityWakeups) {
        cause = "signal";
      } else if (timerMs > 0) {
        // CAPACITY_WAIT_FRESH_RUN_PATCH: a Temporal run continues as new
        // here. A long wait parks this loop instead (the waiter is durable),
        // and the next claim starts from the top.
        await host.wait(
          () =>
            interruptionWakeups() !== seenInterruptionWakeups ||
            wakeups() !== seenWakeups ||
            capacityWakeups() !== seenCapacityWakeups,
          timerMs,
          { park: {} },
        );
        if (interruptionWakeups() !== seenInterruptionWakeups) return;
        cause = observedCause();
        if (cause === "timer") {
          spread = true;
          if (!(await timerJitter())) return;
          cause = observedCause();
        }
      } else if (resumedByTimerAtMs !== undefined && resumedByTimerAtMs >= parsedDeadline - 1) {
        // This claim is the parked wait's own timer firing at the deadline
        // (the Temporal timer branch above, split across the park): spread it
        // as a timer wake, not as a signal.
        spread = true;
        if (!(await timerJitter())) return;
        cause = observedCause();
      }
      if (!spread) {
        const wakeJitterMs = capacityWakeJitterMs(
          "wake",
          host.random(),
          input.capacityWakeJitterMaxMs,
        );
        if (wakeJitterMs > 0) {
          await host.wait(() => interruptionWakeups() !== seenInterruptionWakeups, wakeJitterMs);
          if (interruptionWakeups() !== seenInterruptionWakeups) return;
        }
      }
      const result = await activity<
        Awaited<ReturnType<typeof activities.reconcileCodexCapacityWait>>
      >("reconcileCodexCapacityWait", {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        waiterId: current.waiterId,
        generation: current.generation,
        cause,
        ...(current.provider ? { provider: current.provider } : {}),
      });
      if (result.action !== "waiting") return;
      current = result;
    }
  }

  // A recorded post-turn hold (see runTurn) outlived the previous claim:
  // finish it before anything else, interruptible by the same wakes.
  if (host.holdUntilMs && host.holdUntilMs > host.now()) {
    const seenWakeups = wakeups();
    const seenInterruptionWakeups = interruptionWakeups();
    await host.wait(
      () => interruptionWakeups() !== seenInterruptionWakeups || wakeups() !== seenWakeups,
      host.holdUntilMs - host.now(),
      { park: { holdUntilMs: host.holdUntilMs } },
    );
  }

  let attached = host.attached;
  // `return` of the workflow: close by compare-and-set, or go on.
  const close = async (options?: { remove?: boolean }): Promise<boolean> =>
    await host.close(options);

  for (;;) {
    // Capture as the workflow does at the top of its loop.
    const closeSignalVersion = signalVersion();
    const closeNonControlSignalVersion = nonControlSignalVersion();
    if (attached) {
      // Re-attach to the turn a previous claim dispatched (resumable outcome
      // processing): same processing as the dispatching run, never a second
      // dispatch.
      const turn = attached;
      attached = undefined;
      // The dispatching run captured its close version before the peek that
      // started this turn; signals since then (counted in the dispatch-time
      // baseline) must make the loop peek again rather than close.
      const baseline = turn.baseline;
      const attachCloseVersion = baseline
        ? baseline.wakeups +
          baseline.interruptionWakeups +
          baseline.approvalWakeups +
          baseline.capacityWakeups +
          c().proof
        : closeSignalVersion;
      if (
        !(await runTurn(turn.turn.trigger, turn.admissionFence, turn.admissionWakeRevision, turn))
      ) {
        if (signalVersion() !== attachCloseVersion || pendingProofCount() > 0) continue;
        if (await close()) return;
      }
      continue;
    }
    await persistPendingQuiescenceProofs();
    const prePeekWakes = {
      approvalWakeups: approvalWakeups(),
      wakeups: wakeups(),
      interruptionWakeups: interruptionWakeups(),
      capacityWakeups: capacityWakeups(),
    };
    const workflowId = host.workflowId;
    const peek = await host.peek({
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      includeAdmissionFence: true,
      observerAccountId: input.accountId,
      includeDeletion: true,
    });
    if (peek.kind === "deleted") {
      // A fenced loop no longer owns the row: end without touching it.
      if (host.fenced()) return;
      if (await close({ remove: true })) return;
      continue;
    }
    if (peek.kind === "read-only") {
      if (await close()) return;
      continue;
    }
    if (peek.kind === "unavailable" || peek.kind === "attempt-owned") {
      if (
        peek.kind === "attempt-owned" &&
        "ownerActivityState" in peek &&
        peek.ownerActivityState === "settled"
      ) {
        const reconciliation = await activity<{ action: string }>(
          "reconcileSettledSessionAttempt",
          {
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            sessionId: input.sessionId,
            turnId: peek.turnId,
            attemptId: peek.attemptId,
            executionGeneration: peek.executionGeneration,
            workflowId: peek.activityRef.workflowId,
            workflowRunId: peek.activityRef.workflowRunId,
            activityId: peek.activityRef.activityId,
          },
        );
        if (reconciliation.action === "recovering") continue;
        if (reconciliation.action === "exceeded") {
          if (await close()) return;
          continue;
        }
      }
      await host.wait(() => signalVersion() !== closeSignalVersion, 30 * SECOND);
      continue;
    }
    if (peek.kind === "admission-blocked") {
      const recoveryRetry =
        peek.reason === "recovery_backoff" && peek.ref && "notBefore" in peek.ref ? peek.ref : null;
      if (recoveryRetry) {
        // RECOVERY_BACKOFF_PRE_PEEK_BASELINE_PATCH: the pre-peek baseline.
        const seenWakeups = prePeekWakes.wakeups;
        const seenInterruptionWakeups = prePeekWakes.interruptionWakeups;
        await host.wait(
          () =>
            interruptionWakeups() !== seenInterruptionWakeups ||
            wakeups() !== seenWakeups ||
            pendingProofCount() > 0,
          recoveryBackoffWaitMs(recoveryRetry.notBefore, host.now()),
          { park: {} },
        );
        continue;
      }
      if (signalVersion() !== closeSignalVersion || pendingProofCount() > 0) continue;
      if (await close()) return;
      continue;
    }
    if (peek.kind === "interruption-pending") {
      const settlement = await activity<{ action: string }>("settleSessionInterruptions", {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        attemptId: peek.attemptId,
        workflowId,
      });
      if (settlement.action === "paused") {
        if (pendingProofCount() > 0) continue;
        if (nonControlSignalVersion() !== closeNonControlSignalVersion) continue;
        if (await close()) return;
        continue;
      }
      continue;
    }
    if (peek.kind === "cancellation-wait") {
      const beforeReconciliationSignalVersion = signalVersion();
      let reconciliation: { action: string };
      try {
        reconciliation = await activity("reconcileSessionAttemptQuiescence", {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          attemptId: peek.attemptId,
          workflowId,
        });
      } catch (error) {
        if (!isSessionReadOnlyFailure(error)) throw error;
        if (await close()) return;
        continue;
      }
      if (reconciliation.action === "quiesced") continue;
      const woke = await host.wait(
        () => signalVersion() !== beforeReconciliationSignalVersion,
        5 * SECOND,
      );
      if (woke) continue;
      if (signalVersion() !== beforeReconciliationSignalVersion || pendingProofCount() > 0)
        continue;
      if (await close()) return;
      continue;
    }
    if (peek.kind === "capacity-wait") {
      // CAPACITY_WAIT_PRE_PEEK_BASELINE_PATCH.
      await waitForProviderCapacity(peek.ref, prePeekWakes);
      continue;
    }
    if (peek.kind === "sandbox-lifecycle-wait") {
      const seenSignalVersion = signalVersion();
      const woke = await host.wait(() => signalVersion() !== seenSignalVersion, 5 * SECOND);
      if (woke) continue;
      const finalPeek = await host.peek({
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
      if (signalVersion() !== closeSignalVersion) continue;
      if (await close()) return;
      continue;
    }
    if (peek.kind === "approval-wait") {
      // APPROVAL_WAIT_PRE_PEEK_BASELINE_PATCH.
      const seenApprovalWakeups = prePeekWakes.approvalWakeups;
      const seenWakeups = prePeekWakes.wakeups;
      const seenInterruptionWakeups = prePeekWakes.interruptionWakeups;
      // SCHEDULED_HUMAN_WAIT_TIMEOUT_PATCH.
      const scheduledRunTimeout =
        peek.scheduledRunTimeout && peek.expiresAt ? peek.scheduledRunTimeout : undefined;
      const timeoutMs =
        (peek.humanInputRequestId || peek.interactionInterventionId || scheduledRunTimeout) &&
        peek.expiresAt
          ? humanInputDeadlineWaitMs(peek.expiresAt, host.now())
          : undefined;
      const wakeCondition = () =>
        interruptionWakeups() !== seenInterruptionWakeups ||
        approvalWakeups() !== seenApprovalWakeups ||
        wakeups() !== seenWakeups;
      const woke = await host.wait(wakeCondition, timeoutMs, { park: {} });
      if (!woke && peek.humanInputRequestId) {
        const expiry = await activity<{ action: string }>("expireSessionHumanInput", {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          requestId: peek.humanInputRequestId,
        });
        if (expiry.action === "stale") {
          await host.wait(wakeCondition, HUMAN_INPUT_EXPIRY_STALE_RETRY_MS);
        }
      } else if (!woke && peek.interactionInterventionId) {
        const expiry = await activity<{ action: string }>("expireSessionInteractionIntervention", {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          interventionId: peek.interactionInterventionId,
        });
        if (expiry.action === "stale") {
          await host.wait(wakeCondition, HUMAN_INPUT_EXPIRY_STALE_RETRY_MS);
        }
      } else if (!woke && scheduledRunTimeout) {
        const expiry = await activity<{ action: string }>("expireScheduledRunHumanWait", {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          turnId: scheduledRunTimeout.turnId,
          runId: scheduledRunTimeout.runId,
        });
        if (expiry.action === "stale") {
          await host.wait(wakeCondition, HUMAN_INPUT_EXPIRY_STALE_RETRY_MS);
        }
      }
      continue;
    }
    if (peek.kind === "input-wait") {
      const settlement = await activity<{ action: string }>("settleSessionInputWait", {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        waitTurnId: peek.waitTurnId,
        disposition: peek.disposition,
      });
      if (settlement.action !== "held") continue;
      const seenWakeups = wakeups();
      const seenApprovalWakeups = approvalWakeups();
      const seenInterruptionWakeups = interruptionWakeups();
      const woke = await host.wait(
        () =>
          interruptionWakeups() !== seenInterruptionWakeups ||
          wakeups() !== seenWakeups ||
          approvalWakeups() !== seenApprovalWakeups,
        5 * SECOND,
      );
      if (woke) continue;
      const finalPeek = await host.peek({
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
      await activity("markSessionIdle", {
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
      });
      if (signalVersion() !== closeSignalVersion) continue;
      if (await close()) return;
      continue;
    }
    if (peek.kind === "idle") {
      let continuation: activities.MaybeContinueGoalResult = { action: "none" };
      try {
        continuation = await host.maybeContinueGoal({
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          workflowId,
        });
      } catch (error) {
        if (isCancellation(error)) throw error;
        await activity("enqueueGoalRetryWake", {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          workflowId,
        });
      }
      if (continuation.action === "continue" || continuation.action === "queue") continue;
      const finalPeek = await host.peek({
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        observerAccountId: input.accountId,
      });
      if (finalPeek.kind !== "idle") continue;
      await activity("markSessionIdle", {
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
      });
      if (signalVersion() !== closeSignalVersion) continue;
      if (await close()) return;
      continue;
    }
    const trigger =
      peek.kind === "approval-pending"
        ? ({ kind: "approval", triggerEventId: peek.triggerEventId } as const)
        : ({ kind: "next" } as const);
    if (
      !(await runTurn(
        trigger,
        "admissionFence" in peek ? peek.admissionFence : undefined,
        "admissionWakeRevision" in peek ? peek.admissionWakeRevision : undefined,
      ))
    ) {
      if (signalVersion() !== closeSignalVersion) continue;
      if (await close()) return;
      continue;
    }
  }

  async function runTurn(
    trigger: activities.RunAgentTurnInput["trigger"],
    admissionFence?: activities.FailSessionAttemptInput["admissionFence"],
    admissionWakeRevision?: number,
    reattach?: AttachedTurn,
  ): Promise<boolean> {
    const { accountId, workspaceId, sessionId } = input;
    const preDispatchRetryWakeBaseline: SessionWakeCounters = reattach?.baseline ?? {
      wakeups: wakeups(),
      interruptionWakeups: interruptionWakeups(),
      approvalWakeups: approvalWakeups(),
      capacityWakeups: capacityWakeups(),
    };
    const capacityWaitEntryBaseline = {
      wakeups: preDispatchRetryWakeBaseline.wakeups,
      capacityWakeups: preDispatchRetryWakeBaseline.capacityWakeups,
    };
    const attemptId = reattach?.attemptId ?? randomUUID();
    let interruptionBaseline = preDispatchRetryWakeBaseline.interruptionWakeups;
    const workflowId = host.workflowId;
    const dispatchId =
      reattach?.dispatchId ??
      (await host.turn.dispatch({
        attemptId,
        turn: {
          accountId,
          workspaceId,
          sessionId,
          workflowId,
          workflowRunId: host.runId,
          attemptId,
          trigger,
        },
        ...(admissionFence ? { admissionFence } : {}),
        ...(admissionWakeRevision !== undefined ? { admissionWakeRevision } : {}),
        baseline: preDispatchRetryWakeBaseline,
      }));
    let processed = false;
    // The outcome has been acted on: a later claim must not process it again.
    const settled = async () => {
      if (processed) return;
      processed = true;
      await host.turn.processed(dispatchId);
    };
    const turnOutcome = host.turn.outcome(dispatchId);
    let outcome: TurnOutcome;
    for (;;) {
      const stopControlWait = new AbortController();
      const racedOutcome: TurnOutcome | { kind: "control" } = await Promise.race([
        turnOutcome,
        host
          .wait(() => interruptionWakeups() !== interruptionBaseline, undefined, {
            signal: stopControlWait.signal,
            parkTurn: { dispatchId },
          })
          .then(() => ({ kind: "control" as const })),
      ]).finally(() => stopControlWait.abort());
      if (
        racedOutcome.kind === "failure" &&
        isTurnActivityFenceCancellation(racedOutcome.error) &&
        interruptionWakeups() === interruptionBaseline
      ) {
        await host.wait(() => interruptionWakeups() !== interruptionBaseline, 250);
      }
      const observedOutcome =
        interruptionWakeups() !== interruptionBaseline
          ? ({ kind: "control" } as const)
          : racedOutcome;
      if (observedOutcome.kind !== "control") {
        outcome = observedOutcome;
        break;
      }
      const observedInterruptionWakeups = interruptionWakeups();
      const settlement = await activity<{ action: string }>("settleSessionInterruptions", {
        accountId,
        workspaceId,
        sessionId,
        attemptId,
        workflowId,
      });
      // A loop that settled this attempt may have stopped after the
      // settlement committed and before it asked the turn to stop: then this
      // settlement is `stale`, and the applied decision still cancels the
      // turn, as a Temporal run replays the settlement's result from history.
      const action =
        settlement.action === "stale"
          ? ((await host.appliedSettlement?.(attemptId)) ?? "stale")
          : settlement.action;
      if (action === "stale") {
        interruptionBaseline = observedInterruptionWakeups;
        continue;
      }
      // TRY_CANCEL: ask the turn to stop and stop observing it (marks the
      // dispatch processed).
      processed = true;
      await host.turn.cancel(dispatchId);
      return action !== "paused";
    }

    if (outcome.kind === "failure") {
      {
        const capacityWait = await activity<activities.CodexCapacityWaitRef | null>(
          "getCodexCapacityWait",
          { workspaceId, sessionId },
        );
        if (capacityWait) {
          await settled();
          await waitForProviderCapacity(capacityWait, capacityWaitEntryBaseline);
          return true;
        }
      }
      const escapedMcpTimeout = escapedMcpTimeoutRecoveryDetail(outcome.error);
      if (escapedMcpTimeout) {
        const recovery = await activity<{ action: string }>("recoverEscapedMcpTimeout", {
          accountId,
          workspaceId,
          sessionId,
          attemptId,
          ...escapedMcpTimeout,
        });
        if (recovery.action !== "ineligible") {
          await settled();
          const seenWakeups = wakeups();
          const seenInterruptionWakeups = interruptionWakeups();
          await host.wait(
            () => interruptionWakeups() !== seenInterruptionWakeups || wakeups() !== seenWakeups,
            escapedMcpTimeout.continueDelayMs,
            { park: {} },
          );
          return true;
        }
      }
      const workerDeath = workerDeathFailure(outcome.error);
      if (workerDeath) {
        const recovery = await activity<{ action: string }>("recoverDispatch", {
          accountId,
          workspaceId,
          sessionId,
          attemptId,
          timeoutType: workerDeath.timeoutType,
        });
        await settled();
        return recovery.action !== "exceeded";
      }
      const retryDelayMs = unclaimedAttemptRetryDelayMs(unclaimedAttemptFailures + 1);
      const classifiedAdmissionFailure = preClaimFailureDetail(outcome.error);
      if (classifiedAdmissionFailure?.code === "contract_skew") {
        preClaimContractSkewSince ??= host.now();
      } else {
        preClaimContractSkewSince = undefined;
      }
      const admissionFailure = boundPreClaimContractSkew(
        classifiedAdmissionFailure,
        preClaimContractSkewSince ?? host.now(),
        host.now(),
      );
      const admissionFailureDisposition = admissionFailure?.disposition;
      const postClaimDatabaseRecovery = postClaimDatabaseRecoveryDetail(outcome.error);
      const failure = await activity<{ action: string; continueDelayMs?: number }>(
        "failSessionAttempt",
        {
          accountId,
          workspaceId,
          sessionId,
          attemptId,
          workflowId,
          retryDelayMs,
          ...(admissionFailureDisposition
            ? { preClaimFailureDisposition: admissionFailureDisposition }
            : {}),
          ...(admissionFailure ? { preClaimFailure: admissionFailure } : {}),
          ...(admissionFence ? { admissionFence } : {}),
          ...(admissionFence && admissionWakeRevision !== undefined
            ? { admissionWakeRevision }
            : {}),
          ...(postClaimDatabaseRecovery ? { postClaimDatabaseRecovery } : {}),
          trigger,
          error: workflowFailureMessage(outcome.error),
        },
      );
      await settled();
      if (failure.action === "unclaimed" || failure.action === "recovering") {
        unclaimedAttemptFailures += 1;
        await host.wait(
          () =>
            unclaimedAttemptWakeChanged(preDispatchRetryWakeBaseline, {
              wakeups: wakeups(),
              interruptionWakeups: interruptionWakeups(),
              approvalWakeups: approvalWakeups(),
              capacityWakeups: capacityWakeups(),
            }),
          failure.action === "recovering"
            ? (failure.continueDelayMs ?? retryDelayMs)
            : retryDelayMs,
          { park: {} },
        );
        return true;
      }
      unclaimedAttemptFailures = 0;
      preClaimContractSkewSince = undefined;
      return failure.action !== "failed" && failure.action !== "terminal";
    }

    unclaimedAttemptFailures = 0;
    preClaimContractSkewSince = undefined;
    const result = outcome.result;
    if (result.status === "unclaimed") {
      await settled();
      return true;
    }
    if (result.status === "failed") {
      await settled();
      return false;
    }
    if (result.status === "cancelled") {
      const recovery = await activity<{ action: activities.RecoverDispatchResult["action"] }>(
        "recoverDispatch",
        {
          accountId,
          workspaceId,
          sessionId,
          attemptId: result.attemptId,
          timeoutType: "HEARTBEAT",
        },
      );
      await settled();
      return cancelledAttemptRecoveryMayContinue(recovery.action);
    }
    await settled();
    if (result.capacityWait) {
      await waitForProviderCapacity(result.capacityWait, capacityWaitEntryBaseline);
      return true;
    }
    if (result.deferredUntilWake) {
      return deferredResultMayContinue(capacityWaitEntryBaseline.wakeups, wakeups());
    }
    if (result.status === "requires_action") return true;
    const holdMs = continuationHoldMs(result, ROTATION_IDLE_FLOOR_MS);
    if (holdMs > 0) {
      const seenWakeups = wakeups();
      const seenInterruptionWakeups = interruptionWakeups();
      const holdUntilMs = host.now() + holdMs;
      await host.wait(
        () => interruptionWakeups() !== seenInterruptionWakeups || wakeups() !== seenWakeups,
        holdMs,
        { park: { holdUntilMs } },
      );
    }
    return true;
  }
}
