import type { Database } from "../database";
import {
  type ExpiredWorkerLoss,
  type SessionWorkReconcileCursor,
  type StrandedBeforeCutover,
  WORKER_LOST_STOPPED_ERROR,
  reconcileSessionWorkWith,
} from "../session-work-reconciler";
import { settleSessionWorkBeforeAttemptClaim } from "./preclaim-failures";
import { sessionHasWork } from "./work-peek";

/** Wake every session that has work (`sessionHasWork`) but no pending or
 * recent wake; see `reconcileSessionWorkWith`. A keyset cursor lets busy
 * candidates coexist with later eligible sessions. It is inventory progress
 * only; every target is rechecked and a restart safely begins another
 * idempotent lap. */
export function reconcileSessionWork(
  db: Database,
  limit = 100,
  after: SessionWorkReconcileCursor | null = null,
  options: {
    /** The turn worker's process-exit deadline, as reconciliation uses it.
     * Without it the reconciler only wakes and never stops an expired worker
     * loss. */
    workerProcessExitDeadlineMs?: number;
  } = {},
) {
  return reconcileSessionWorkWith(
    sessionHasWork,
    db,
    limit,
    after,
    options.workerProcessExitDeadlineMs === undefined
      ? undefined
      : {
          processExitDeadlineMs: options.workerProcessExitDeadlineMs,
          stop: stopExpiredWorkerLoss,
        },
    stopStrandedBeforeCutover,
  );
}

/**
 * Stop a worker loss the session-work reconciler found unresumed past its window,
 * without running it again. Rechecks under the canonical locks that the turn
 * is still that recovering worker loss, closed before the window, with no
 * live attempt and no open writer, and that the session is not paused.
 */
export async function stopExpiredWorkerLoss(
  db: Database,
  input: ExpiredWorkerLoss,
): Promise<boolean> {
  const settled = await settleSessionWorkBeforeAttemptClaim(
    db,
    input.workspaceId,
    {
      accountId: input.accountId,
      sessionId: input.sessionId,
      workflowId: input.workflowId,
      trigger: { kind: "next" },
      error: WORKER_LOST_STOPPED_ERROR,
      failureCode: "worker_lost",
    },
    undefined,
    input,
  );
  return settled.action === "failed";
}

/**
 * Stop a current turn the session-work reconciler found stranded before its
 * cutover (recovering, waiting for capacity, or requiring action with an
 * answer), without running it, with the same outcome as an expired worker
 * loss: the person sees the turn ended and continues it with a new message.
 * Rechecks under the canonical locks that it is still that turn, with no
 * live attempt and no open writer, that the session is still stranded before
 * the cutover, and that it is not paused.
 */
export async function stopStrandedBeforeCutover(
  db: Database,
  input: StrandedBeforeCutover,
): Promise<boolean> {
  const settled = await settleSessionWorkBeforeAttemptClaim(
    db,
    input.workspaceId,
    {
      accountId: input.accountId,
      sessionId: input.sessionId,
      workflowId: input.workflowId,
      trigger: { kind: "next" },
      error: WORKER_LOST_STOPPED_ERROR,
      failureCode: "worker_lost",
    },
    undefined,
    undefined,
    input,
  );
  return settled.action === "failed";
}
