import * as schema from "../../schema";
import { and, eq, inArray, sql } from "drizzle-orm";
import { readCodexCapacityRecovery } from "../../codex-capacity-recovery";
import { withLosslessContentWriteVersion } from "../../lossless-json";
import { isPauseResponseEventType } from "../../pause-response-trigger";
import { validateScheduledTargetExecutionAtClaim } from "../../scheduled-tasks/runs";
import { SessionControlInvariantError } from "../../session-control/errors";
import { lockSessionEventWriteRows } from "../../session-control/write-lock";
import {
  WORKER_LOST_STOPPED_ERROR,
  workerLossResumeExpiredFromTurnMetadata,
} from "../../session-work-reconciler";
import { readSubscriptionCoreWaiterInTransaction } from "../../subscriptions/capacity-waits";
import { acknowledgeConsumedChildLifecycleNotices } from "../child-results";
import { goalSnapshotForAcceptedTurnInTransaction } from "../goal-snapshots";
import { failSessionWorkBeforeAttemptClaim } from "../preclaim-failures";
import {
  isPauseResponseTriggerOf,
  metadataWithTurnDispatchAttempt,
  metadataWithoutSandboxLifecycleWait,
  readTurnDispatchMetadata,
  sandboxLifecycleWaitFromTurnMetadata,
  sandboxLifecycleWaitIsPending,
  sandboxSetupOutcomeUnknownFromTurnMetadata,
  sandboxSetupRecoveryExhaustedFromTurnMetadata,
} from "../turn-metadata";
import { mapSessionTurnForExecution } from "../turns";
import type { ClaimScope } from "./scope";
import type { ClaimSessionWorkForAttemptResult } from "./contract";
import {
  type DeliveredInput,
  deliverPendingUpdates,
  persistDeliveredUpdateBatch,
} from "./deliver-updates";
import { registerAttempt, rejectScheduledTurnBeforeNewAttempt } from "./register-attempt";

/** Claims the session's active turn: re-enters a running attempt, resumes after an approval, or recovers a lost worker. */
export async function claimActiveTurn(
  scope: ClaimScope,
  activeTurnId: string,
): Promise<ClaimSessionWorkForAttemptResult> {
  const { tx, workspaceId, input, session } = scope;
  const { sessionId, workflowId } = input;
  const [activeTurnPreview] = await tx
    .select()
    .from(schema.sessionTurns)
    .where(
      and(
        eq(schema.sessionTurns.workspaceId, workspaceId),
        eq(schema.sessionTurns.sessionId, sessionId),
        eq(schema.sessionTurns.id, activeTurnId),
      ),
    )
    .limit(1);
  const activeLocks = await lockSessionEventWriteRows(tx, {
    workspaceId,
    controlLock: "already_locked",
    workspaceLock: "already_locked",
    turnIds: [activeTurnId],
    attemptIds: activeTurnPreview?.activeAttemptId ? [activeTurnPreview.activeAttemptId] : [],
  });
  const activeTurn = activeLocks.turns[0];
  if (
    !activeTurn ||
    activeTurn.sessionId !== sessionId ||
    activeTurn.accountId !== session.accountId ||
    (activeTurn.activeAttemptId !== null &&
      !activeLocks.attempts.some(
        (attempt) =>
          attempt.id === activeTurn.activeAttemptId &&
          attempt.sessionId === sessionId &&
          attempt.turnId === activeTurn.id &&
          attempt.accountId === session.accountId,
      ))
  ) {
    throw new Error(`Session ${sessionId} points to invalid active turn ownership ${activeTurnId}`);
  }
  await goalSnapshotForAcceptedTurnInTransaction(tx, activeTurn);
  const parsedDispatch = readTurnDispatchMetadata(activeTurn?.metadata);
  if (parsedDispatch.kind === "malformed") {
    throw new Error(`Malformed turn dispatch metadata: ${parsedDispatch.reason}`);
  }
  const [pendingInterruption] = activeTurn?.activeAttemptId
    ? await tx
        .select({ id: schema.sessionAttemptInterruptions.id })
        .from(schema.sessionAttemptInterruptions)
        .where(
          and(
            eq(schema.sessionAttemptInterruptions.workspaceId, workspaceId),
            eq(schema.sessionAttemptInterruptions.sessionId, sessionId),
            eq(schema.sessionAttemptInterruptions.attemptId, activeTurn.activeAttemptId),
            inArray(schema.sessionAttemptInterruptions.state, [
              "pending",
              "delivered",
              "acknowledged",
            ]),
          ),
        )
        .limit(1)
    : [];
  if (pendingInterruption) {
    return { action: "unclaimed", reason: "control-pending" };
  }
  if (
    activeTurn?.status === "running" &&
    activeTurn.activeAttemptId === input.attemptId &&
    parsedDispatch.attempt?.id === input.dispatchId
  ) {
    let refusedUpdates: DeliveredInput["refused"] = [];
    if (input.attachPendingUpdatesToRunningAttempt) {
      const now = new Date();
      let pendingEventSequenceBeforeOrAt = parsedDispatch.attempt?.pendingUpdateBoundarySequence;
      if (pendingEventSequenceBeforeOrAt === undefined) {
        // During a rolling deploy, an old worker can claim this resume
        // before dispatch metadata includes the new boundary, then a
        // new worker can retry the same exact running attempt. The
        // durable response event is the conservative compatibility
        // fence: it includes input already pending before the response
        // without consuming input that arrived after the user resumed.
        const [legacyResumeTrigger] = await tx
          .select({
            sequence: schema.sessionEvents.sequence,
            type: schema.sessionEvents.type,
          })
          .from(schema.sessionEvents)
          .where(
            and(
              eq(schema.sessionEvents.workspaceId, workspaceId),
              eq(schema.sessionEvents.sessionId, sessionId),
              eq(schema.sessionEvents.id, parsedDispatch.attempt!.triggerEventId),
            ),
          )
          .limit(1);
        if (!legacyResumeTrigger || !isPauseResponseEventType(legacyResumeTrigger.type)) {
          throw new SessionControlInvariantError(
            `Running turn ${activeTurn.id} has no pending-update attempt boundary`,
          );
        }
        pendingEventSequenceBeforeOrAt = legacyResumeTrigger.sequence;
      }
      const delivered = await deliverPendingUpdates(
        scope,
        session.accountId,
        activeTurn.id,
        activeTurn.executionGeneration,
        session.lastSequence + 1,
        now,
        undefined,
        {
          pendingEventSequenceBeforeOrAt,
          receivingTurn: activeTurn,
        },
      );
      refusedUpdates = delivered.refused;
      await persistDeliveredUpdateBatch(scope, delivered, session.accountId, activeTurn.id);
      await acknowledgeConsumedChildLifecycleNotices(tx, {
        workspaceId,
        sessionId,
        subjectId:
          activeTurn.initiatingHumanSubjectId ??
          (activeTurn.initiatorKind === "subject" ? activeTurn.initiatorSubjectId : null),
        childSessionIds: delivered.childSessionIds,
      });
      if (delivered.events.length > 0) {
        await tx
          .insert(schema.sessionEvents)
          .values(
            withLosslessContentWriteVersion(delivered.events, "payload", "payloadCodecVersion"),
          );
      }
    }
    await registerAttempt(scope, activeTurn);
    return {
      action: "claimed",
      turn: mapSessionTurnForExecution(activeTurn),
      ...(refusedUpdates.length > 0 ? { refusedUpdates } : {}),
    };
  }
  if (activeTurn?.status === "requires_action") {
    if (input.trigger.kind !== "approval") {
      return { action: "unclaimed", reason: "no-work" };
    }
    const advancesApproval = await isPauseResponseTriggerOf(
      tx,
      workspaceId,
      sessionId,
      activeTurn,
      input.trigger.triggerEventId,
    );
    if (!advancesApproval) {
      return { action: "unclaimed", reason: "stale-approval" };
    }
    if (activeTurn.scheduledTaskRunId) {
      const denial = await validateScheduledTargetExecutionAtClaim(tx, {
        accountId: session.accountId,
        workspaceId,
        session,
        runId: activeTurn.scheduledTaskRunId,
      });
      if (denial) return await rejectScheduledTurnBeforeNewAttempt(scope, activeTurn, denial);
    }
    if (parsedDispatch.generation >= Number.MAX_SAFE_INTEGER) {
      throw new Error("Turn dispatch generation exhausted; refusing to wrap or reuse it");
    }
    const now = new Date();
    const dispatchGeneration = parsedDispatch.generation + 1;
    await tx.execute(sql`set local opengeni.session_inference_claim = '1'`);
    const [resumed] = await tx
      .update(schema.sessionTurns)
      .set({
        status: "running",
        triggerEventId: input.trigger.triggerEventId,
        temporalWorkflowId: workflowId,
        executionGeneration: sql`${schema.sessionTurns.executionGeneration} + 1`,
        activeAttemptId: input.attemptId,
        metadata: metadataWithTurnDispatchAttempt(activeTurn.metadata, {
          id: input.dispatchId,
          generation: dispatchGeneration,
          triggerEventId: input.trigger.triggerEventId,
          pendingUpdateBoundarySequence: session.lastSequence,
        }),
        version: sql`${schema.sessionTurns.version} + 1`,
        startedAt: now,
        finishedAt: null,
        updatedAt: now,
      })
      .where(eq(schema.sessionTurns.id, activeTurn.id))
      .returning();
    if (!resumed) throw new Error(`Approval turn not found: ${activeTurn.id}`);
    await tx
      .update(schema.sessions)
      .set({ status: "running", updatedAt: now })
      .where(eq(schema.sessions.id, sessionId));
    await registerAttempt(scope, resumed);
    return {
      action: "claimed",
      // The previous attempt ended cleanly at the pause; nothing was cut off.
      turn: { ...mapSessionTurnForExecution(resumed), resumedFromPause: true },
    };
  }
  if (activeTurn?.status === "recovering" || activeTurn?.status === "waiting_capacity") {
    if (input.trigger.kind !== "next") {
      return { action: "unclaimed", reason: "stale-approval" };
    }
    if (activeTurn.status === "recovering") {
      // Unknown dispatch cannot replay an unwound helper. Positive
      // non-dispatch also cannot replenish its exhausted budget.
      // Control reconciliation clears uncertainty only after exact
      // physical completion. Wakes or loss cannot reset exhaustion.
      if (
        sandboxSetupOutcomeUnknownFromTurnMetadata(activeTurn.metadata) ||
        sandboxSetupRecoveryExhaustedFromTurnMetadata(activeTurn.metadata)
      ) {
        return { action: "unclaimed", reason: "no-work" };
      }
      const lifecycleWait = sandboxLifecycleWaitFromTurnMetadata(activeTurn.metadata);
      if (lifecycleWait) {
        const [lease] = await tx
          .select({
            leaseEpoch: schema.sandboxLeases.leaseEpoch,
            liveness: schema.sandboxLeases.liveness,
            rotationRequestedAt: schema.sandboxLeases.rotationRequestedAt,
          })
          .from(schema.sandboxLeases)
          .where(
            and(
              eq(schema.sandboxLeases.workspaceId, workspaceId),
              eq(schema.sandboxLeases.sandboxGroupId, lifecycleWait.sandboxGroupId),
            ),
          )
          .limit(1);
        if (sandboxLifecycleWaitIsPending(lifecycleWait, lease)) {
          return { action: "unclaimed", reason: "no-work" };
        }
      }
    }
    if (activeTurn.status === "waiting_capacity") {
      // A shared-core waiter of any provider (the only kind written after its cutover).
      const coreWaiter = await readSubscriptionCoreWaiterInTransaction(tx, {
        workspaceId,
        sessionId,
      });

      if (coreWaiter) {
        return { action: "unclaimed", reason: "no-work" };
      }
    }
    if (activeTurn.scheduledTaskRunId) {
      const denial = await validateScheduledTargetExecutionAtClaim(tx, {
        accountId: session.accountId,
        workspaceId,
        session,
        runId: activeTurn.scheduledTaskRunId,
      });
      if (denial) return await rejectScheduledTurnBeforeNewAttempt(scope, activeTurn, denial);
    }
    if (
      activeTurn.status === "recovering" &&
      workerLossResumeExpiredFromTurnMetadata(activeTurn.metadata) ===
        activeTurn.executionGeneration
    ) {
      // The stranded-chat repair found this worker loss unresumed past
      // its window and woke it only so the reconciliation could
      // settle the dead worker's requests. It is not run again: it
      // settles as stopped, and the person continues by sending a
      // message. Pause and blocker waits never set this marker.
      const settled = await failSessionWorkBeforeAttemptClaim(tx, workspaceId, {
        accountId: session.accountId,
        sessionId,
        workflowId,
        trigger: input.trigger,
        error: WORKER_LOST_STOPPED_ERROR,
        failureCode: "worker_lost",
      });
      if (settled.action === "stale") {
        throw new SessionControlInvariantError(
          `Stale worker loss for turn ${activeTurn.id} lost its pre-attempt settlement`,
        );
      }
      return { action: "unclaimed", reason: "no-work" };
    }
    if (parsedDispatch.generation >= Number.MAX_SAFE_INTEGER) {
      throw new Error("Turn dispatch generation exhausted; refusing to wrap or reuse it");
    }
    const now = new Date();
    const dispatchGeneration = parsedDispatch.generation + 1;
    await tx.execute(sql`set local opengeni.session_inference_claim = '1'`);
    if (readCodexCapacityRecovery(activeTurn.metadata).apiKeyRecheck) {
      await tx.execute(sql`set local opengeni.api_key_capacity_claim_v1 = '1'`);
    }
    const [resumed] = await tx
      .update(schema.sessionTurns)
      .set({
        status: "running",
        temporalWorkflowId: workflowId,
        executionGeneration: sql`${schema.sessionTurns.executionGeneration} + 1`,
        activeAttemptId: input.attemptId,
        metadata: metadataWithTurnDispatchAttempt(
          metadataWithoutSandboxLifecycleWait(activeTurn.metadata),
          {
            id: input.dispatchId,
            generation: dispatchGeneration,
            triggerEventId: activeTurn.triggerEventId,
            pendingUpdateBoundarySequence: session.lastSequence,
          },
        ),
        version: sql`${schema.sessionTurns.version} + 1`,
        startedAt: now,
        finishedAt: null,
        updatedAt: now,
      })
      .where(eq(schema.sessionTurns.id, activeTurn.id))
      .returning();
    if (!resumed) throw new Error(`Recovering turn not found: ${activeTurn.id}`);
    await tx
      .update(schema.sessions)
      .set({
        status: "running",
        updatedAt: now,
      })
      .where(eq(schema.sessions.id, sessionId));
    await registerAttempt(scope, resumed);
    return {
      action: "claimed",
      turn: mapSessionTurnForExecution(resumed),
    };
  }
  if (activeTurn?.status === "running") {
    return { action: "unclaimed", reason: "no-work" };
  }
  throw new Error(
    `Session ${sessionId} has non-runnable active turn ${activeTurnId} (${activeTurn?.status ?? "missing"})`,
  );
}
