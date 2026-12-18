import { metadataWithTurnExecutionPolicyV1, type TurnExecutionPolicyV1 } from "@opengeni/contracts";
import { and, eq } from "drizzle-orm";
import type { Database, SessionActivityDatabase } from "./database";
import * as schema from "./schema";
import { capacityWaitNoticeWithdrawal, withoutCapacityWaitNotice } from "./capacity-wait-attention";
import { clearCodexCapacityRecovery } from "./codex-capacity-recovery";
import { withLosslessContentWriteVersion } from "./lossless-json";
import { runnableQueuedTurnExists } from "./machine-owner-wait";
import { cancelTurnInteractionInterventionsInTransaction } from "./browser-auth";
import {
  evaluateSessionControl,
  lockSessionEventWriteRows,
  registerSessionWorkflowWakeInTransaction,
} from "./session-control";
import { closePendingSessionToolCallsInTransaction } from "./session-tool-call-settlement";
import { deleteSubscriptionCoreWaitersForTurns } from "./subscription-core/waiters";

/**
 * Releasing a turn parked on subscription capacity.
 *
 * A capacity wait belongs to its accepted turn, so on its own it outlives both
 * a model switch (which changes only the chat's future turns) and Pause
 * (which holds the wait for Resume). When a person or parent switches the
 * chat's model, or pauses it, they mean the waiting work: a model switch
 * moves the waiting turn onto the new model and it continues now; Pause
 * stops the wait, and Resume (or a later model switch) continues the turn.
 *
 * The released turn becomes `recovering` on the same logical turn, exactly
 * as a capacity resume or a paused running turn does, so nothing the model
 * already saw is replayed differently.
 *
 * A scheduled occurrence's turn is the exception for a model switch: its
 * accepted execution (model, tools, authority) belongs to the schedule's
 * revision and the database refuses to change it. The switch supersedes that
 * turn instead, which settles the occurrence as skipped
 * (`scheduled_turn_superseded`), and the chat carries the work on as its next
 * turn on the new model: an active goal continues by itself, otherwise the
 * next message does. A settled occurrence is never reopened under someone
 * else's authority, as with Retry.
 */
export const CAPACITY_WAIT_RELEASE_KEY = "capacityWaitReleaseV1";

export type CapacityWaitReleaseTrigger = "model_switch" | "session_pause";

/** `continued`: the same turn runs on. `superseded`: a scheduled turn ended. */
export type CapacityWaitReleaseOutcome = "continued" | "superseded";

type SessionRow = typeof schema.sessions.$inferSelect;
type TurnRow = typeof schema.sessionTurns.$inferSelect;

/** A turn Pause released from its capacity wait and that has not run since. */
function pausedCapacityRelease(turn: TurnRow): boolean {
  const marker = (turn.metadata as Record<string, unknown> | null)?.[CAPACITY_WAIT_RELEASE_KEY];
  return (
    !!marker &&
    typeof marker === "object" &&
    (marker as { executionGeneration?: unknown }).executionGeneration === turn.executionGeneration
  );
}

/** Whether this session's active turn is one a release applies to now. */
export function capacityWaitReleasable(
  session: Pick<SessionRow, "status" | "activeTurnId">,
  turn: TurnRow,
  trigger: CapacityWaitReleaseTrigger,
): boolean {
  if (session.activeTurnId !== turn.id || turn.activeAttemptId !== null) return false;
  if (turn.status === "waiting_capacity") return session.status === "waiting_capacity";
  // A model switch also moves a turn Pause already released onto the new model.
  return trigger === "model_switch" && turn.status === "recovering" && pausedCapacityRelease(turn);
}

/**
 * The caller holds the canonical session-event locks for `sessionId` and
 * `turnId` (and, for Pause, has already committed the control change in this
 * transaction). Returns the inserted event ids, or null when the turn is not
 * releasable.
 */
export async function releaseCapacityWaitingTurnInTransaction(
  db: SessionActivityDatabase,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    turnId: string;
    trigger: CapacityWaitReleaseTrigger;
    /** The new model's accepted execution policy (model switch only). */
    executionPolicy?: TurnExecutionPolicyV1;
    /** Who a superseded scheduled turn records as ending it (model switch only). */
    actor?: string;
    now?: Date;
  },
): Promise<{ eventIds: string[]; paused: boolean; outcome: CapacityWaitReleaseOutcome } | null> {
  const now = input.now ?? new Date();
  // Re-read under the caller's locks (already held, so this waits on nothing):
  // the caller may already have appended.
  const locks = await lockSessionEventWriteRows(db as unknown as Database, {
    workspaceId: input.workspaceId,
    controlLock: "already_locked",
    workspaceLock: "already_locked",
    sessionIds: [input.sessionId],
    turnIds: [input.turnId],
  });
  const session = locks.sessions.find((row) => row.id === input.sessionId);
  const turn = locks.turns.find(
    (row) => row.id === input.turnId && row.sessionId === input.sessionId,
  );
  if (!session || !turn || session.accountId !== input.accountId) return null;
  if (!capacityWaitReleasable(session, turn, input.trigger)) return null;
  if (input.trigger === "model_switch" && !input.executionPolicy) {
    throw new Error("A model switch release needs the new execution policy");
  }
  const control = await evaluateSessionControl(
    db as unknown as Database,
    input.workspaceId,
    input.sessionId,
  );
  const paused = control.state !== "active";
  // Pause releases only what it actually pauses (a resumed sub-chat keeps running).
  if (input.trigger === "session_pause" && !paused) return null;

  if (turn.status === "waiting_capacity") {
    await deleteSubscriptionCoreWaitersForTurns(db, null, {
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      turnIds: [turn.id],
    });
  }
  const withdrawal = capacityWaitNoticeWithdrawal(turn.metadata);
  const baseMetadata = withoutCapacityWaitNotice({ ...(turn.metadata ?? {}) });
  delete baseMetadata[CAPACITY_WAIT_RELEASE_KEY];
  const policy = input.executionPolicy;
  if (input.trigger === "model_switch" && turn.scheduledTaskRunId !== null) {
    await cancelTurnInteractionInterventionsInTransaction(db as unknown as Database, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      turnId: turn.id,
    });
    // A capacity wait arms at model-call admission, after the step's tools
    // settled, so this normally closes nothing; any straggler gets the same
    // closure a worker-settled superseded turn gives it.
    const closedTools = await closePendingSessionToolCallsInTransaction(db as unknown as Database, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      turnId: turn.id,
      reason: "turn_superseded",
      sequence: session.lastSequence,
      now,
      turnAssociation: "current",
    });
    // Only the status-side columns change: the fenced accepted execution stays.
    // The terminal-turn trigger settles the occurrence as skipped.
    await db
      .update(schema.sessionTurns)
      .set({
        status: "superseded",
        activeAttemptId: null,
        cancelledBy: input.actor ?? "system:model_switch",
        cancelReason: "model_switch",
        finishedAt: now,
        version: turn.version + 1,
        metadata: baseMetadata,
        updatedAt: now,
      })
      .where(
        and(
          eq(schema.sessionTurns.workspaceId, input.workspaceId),
          eq(schema.sessionTurns.id, turn.id),
        ),
      );
    const waitingPrompt =
      !paused &&
      (await runnableQueuedTurnExists(db as unknown as Database, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
      }));
    const status = waitingPrompt ? "queued" : "idle";
    const base = {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      turnId: turn.id,
      turnGeneration: turn.executionGeneration,
      turnAssociation: "current" as const,
      occurredAt: now,
    };
    const values = [
      {
        ...base,
        type: "turn.superseded",
        payload: {
          reason: "model_switch",
          capacityWaitReleased: true,
          scheduledTaskRunId: turn.scheduledTaskRunId,
          model: policy!.productModelId,
          reasoningEffort: policy!.reasoningEffort,
          latencyMode: policy!.latencyMode,
        },
      },
      {
        ...base,
        type: "session.status.changed",
        payload: { status, reason: "scheduled_capacity_wait_superseded" },
      },
      ...(withdrawal ? [{ ...base, ...withdrawal }] : []),
    ].map((value, index) => ({ ...value, sequence: closedTools.sequence + index + 1 }));
    const events = await db
      .insert(schema.sessionEvents)
      .values(withLosslessContentWriteVersion(values, "payload", "payloadCodecVersion"))
      .returning({ id: schema.sessionEvents.id });
    await db
      .update(schema.sessions)
      .set({
        status,
        activeTurnId: null,
        lastSequence: closedTools.sequence + values.length,
        queueVersion: session.queueVersion + 1,
        updatedAt: now,
      })
      .where(
        and(eq(schema.sessions.workspaceId, input.workspaceId), eq(schema.sessions.id, session.id)),
      );
    // Ends the workflow's capacity sleep; it finds the turn settled and goes on
    // with the chat's next work (a waiting message or its goal), or idles.
    await registerSessionWorkflowWakeInTransaction(db as unknown as Database, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      temporalWorkflowId: session.temporalWorkflowId ?? `session-${input.sessionId}`,
      reason: "capacity_wait_released_model_switch",
      controlRequested: true,
    });
    return {
      eventIds: [
        ...closedTools.events.map((event) => event.id),
        ...events.map((event) => event.id),
      ],
      paused,
      outcome: "superseded",
    };
  }
  const metadata = policy
    ? // A fresh model is a fresh capacity question: its breaker starts over.
      metadataWithTurnExecutionPolicyV1(clearCodexCapacityRecovery(baseMetadata), policy)
    : {
        ...baseMetadata,
        [CAPACITY_WAIT_RELEASE_KEY]: { executionGeneration: turn.executionGeneration },
      };
  await db
    .update(schema.sessionTurns)
    .set({
      status: "recovering",
      activeAttemptId: null,
      finishedAt: null,
      version: turn.version + 1,
      ...(policy
        ? {
            model: policy.productModelId,
            reasoningEffort: policy.reasoningEffort,
            latencyMode: policy.latencyMode,
          }
        : {}),
      metadata,
      updatedAt: now,
    })
    .where(
      and(
        eq(schema.sessionTurns.workspaceId, input.workspaceId),
        eq(schema.sessionTurns.id, turn.id),
      ),
    );

  const status = paused ? "idle" : "recovering";
  const base = {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    turnId: turn.id,
    turnGeneration: turn.executionGeneration,
    turnAssociation: "current" as const,
    occurredAt: now,
  };
  const values = [
    {
      ...base,
      type: "turn.recovery.requested",
      payload: {
        reason: input.trigger,
        capacityWaitReleased: true,
        ...(policy
          ? {
              model: policy.productModelId,
              reasoningEffort: policy.reasoningEffort,
              latencyMode: policy.latencyMode,
            }
          : {}),
      },
    },
    {
      ...base,
      type: "session.status.changed",
      payload: paused
        ? { status, reason: "paused_recovery_settled" }
        : { status, reason: "capacity_wait_released" },
    },
    ...(withdrawal ? [{ ...base, ...withdrawal }] : []),
  ].map((value, index) => ({ ...value, sequence: session.lastSequence + index + 1 }));
  const events = await db
    .insert(schema.sessionEvents)
    .values(withLosslessContentWriteVersion(values, "payload", "payloadCodecVersion"))
    .returning({ id: schema.sessionEvents.id });
  await db
    .update(schema.sessions)
    .set({
      status,
      activeTurnId: turn.id,
      lastSequence: session.lastSequence + values.length,
      queueVersion: session.queueVersion + 1,
      updatedAt: now,
    })
    .where(
      and(eq(schema.sessions.workspaceId, input.workspaceId), eq(schema.sessions.id, session.id)),
    );
  // An interruption-class wake ends the workflow's capacity sleep at once; it
  // then finds no waiter and claims the turn, or idles while paused.
  await registerSessionWorkflowWakeInTransaction(db as unknown as Database, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    temporalWorkflowId: session.temporalWorkflowId ?? `session-${input.sessionId}`,
    reason: `capacity_wait_released_${input.trigger}`,
    controlRequested: true,
  });
  return { eventIds: events.map((event) => event.id), paused, outcome: "continued" };
}
