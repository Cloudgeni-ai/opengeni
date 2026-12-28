import { and, eq, inArray } from "drizzle-orm";
import * as schema from "../schema";
import type { SessionActivityDatabase } from "../database";
import { withLosslessContentWriteVersion } from "../lossless-json";
import { sessionMachineOwnerSubject, waitsForMachineOwnerSql } from "../machine-owner-wait";
import { type SessionCommandActor } from "../session-control/types";
import {
  SessionControlConflictError,
  SessionControlInvariantError,
} from "../session-control/errors";
import { assertAgentCommandAuthorityInTransaction } from "../session-control/agent-authority";
import { autoResumeSessionBranchInTransaction } from "../session-control/session-mutation";
import {
  canonicalSessionCommandHash,
  reserveSessionCommandReceipt,
  updateSessionCommandReceiptResult,
} from "../session-control/command-receipts";
import { evaluateSessionControl } from "../session-control/effective-control";
import { lockSessionEventWriteRows } from "../session-control/write-lock";
import { lockWorkspaceInferenceControlForAdmission } from "../session-control/admission-lock";
import { registerSessionWorkflowWakeInTransaction } from "../session-control/wakes";
import { withBoundSessionEventPayloads } from "../session-event-write-bounds";
import { CLAIM_REFUSAL_METADATA_KEY } from "../steer-order";
import { TURN_ADDITION_TARGET_METADATA_KEY } from "../turn-additions";
import { QueueCommandConflictError } from "./errors";
import { loadQueuedTurns, normalizeQueuePositions } from "./queue-order";
import {
  lockSession,
  steerDeferralFacts,
  steerQueueOrder,
  steerSupersessionIsDeferred,
  supersedeSessionCurrentDirectionInTransaction,
} from "./steer-supersession";
import type { QueueCommandResult, SessionEventInsertWithPayload } from "./types";

export type SteerQueueCommandResult = QueueCommandResult & {
  interruptionCount: number;
  workspaceControlEventId: string | null;
  workflowId: string;
  wakeRevision: number;
};

export async function steerQueuedTurnInTransaction(
  db: SessionActivityDatabase,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    turnId: string;
    expectedTurnVersion: number;
    controlEtag?: string | null;
    actor: SessionCommandActor;
    operationKey: string;
    /** Request-scoped callers bound the control prefix wait; lifecycle callers omit it. */
    controlLockTimeoutMs?: number;
    /**
     * Interrupt the running attempt now, cutting off its in-flight step,
     * instead of handing over at its next model step. Also turns an
     * already-deferred Steer into an immediate one ("Send now").
     */
    interrupt?: boolean;
    /**
     * Other waiting prompts Steered in the same command. With this prompt they
     * keep their queue order and reach the agent together. Prompts that already
     * left the queue (this one included) or wait for the personal machine's
     * owner are skipped; a changed one refuses the command.
     */
    together?: ReadonlyArray<{ turnId: string; expectedTurnVersion: number }>;
  },
): Promise<SteerQueueCommandResult> {
  const together = [
    ...new Map(
      (input.together ?? [])
        .filter((member) => member.turnId !== input.turnId)
        .map((member) => [member.turnId, member] as const),
    ).values(),
  ];
  const togetherIds = new Set(together.map((member) => member.turnId));
  const admission = await lockWorkspaceInferenceControlForAdmission(db, {
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    resumePausedBranch: true,
    ...(input.controlLockTimeoutMs !== undefined
      ? { lockTimeoutMs: input.controlLockTimeoutMs }
      : {}),
  });
  const workspaceControl = admission.control;
  await lockSessionEventWriteRows(db, {
    rowProjection: "event",
    workspaceId: input.workspaceId,
    controlLock: "already_locked",
    sessionIds:
      input.actor.type === "agent_attempt"
        ? [input.actor.sessionId, input.sessionId]
        : [input.sessionId],
    turnIds:
      input.actor.type === "agent_attempt" ? [input.actor.turnId, input.turnId] : [input.turnId],
    attemptIds: input.actor.type === "agent_attempt" ? [input.actor.attemptId] : [],
  });
  const requestHash = canonicalSessionCommandHash({
    expectedTurnVersion: input.expectedTurnVersion,
    controlEtag: input.controlEtag ?? null,
    // Omitted when false so earlier receipts keep their exact replay hash.
    ...(input.interrupt === true ? { interrupt: true } : {}),
    ...(together.length > 0 ? { together } : {}),
  });
  const reserved = await reserveSessionCommandReceipt(db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    actor: input.actor,
    action: "queue.steer",
    targetSessionId: input.sessionId,
    targetTurnId: input.turnId,
    operationKey: input.operationKey,
    canonicalRequestHash: requestHash,
  });
  if (reserved.replay && reserved.receipt.appliedQueueVersion !== null) {
    const replaySession = await lockSession(db, input.workspaceId, input.sessionId);
    const wakeRevision = Number(reserved.receipt.result.wakeRevision ?? 0);
    if (wakeRevision < 1) {
      throw new SessionControlInvariantError("Replayed queue Steer receipt has no wake revision");
    }
    return {
      receipt: reserved.receipt,
      queueVersion: replaySession.queueVersion,
      items: await loadQueuedTurns(db, input.workspaceId, input.sessionId),
      eventIds: [],
      interruptionCount: Number(reserved.receipt.result.interruptionCount ?? 0),
      workspaceControlEventId:
        typeof reserved.receipt.result.workspaceControlEventId === "string"
          ? reserved.receipt.result.workspaceControlEventId
          : null,
      workflowId: replaySession.temporalWorkflowId ?? `session-${input.sessionId}`,
      wakeRevision,
      replay: true,
    };
  }
  const lockedSession = await lockSession(db, input.workspaceId, input.sessionId);
  if (input.actor.type === "agent_attempt") {
    await assertAgentCommandAuthorityInTransaction(db, {
      workspaceId: input.workspaceId,
      actor: input.actor,
      targetSessionId: input.sessionId,
      action: "steer",
    });
  }
  // A message waiting for the personal machine's owner cannot run there, so
  // it must not interrupt or replace the owner's work either.
  const machineOwner = await sessionMachineOwnerSubject(db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
  });
  const waitingForOwner = new Set<string>();
  if (machineOwner !== null) {
    const waiting = await db
      .select({ id: schema.sessionTurns.id })
      .from(schema.sessionTurns)
      .where(
        and(
          eq(schema.sessionTurns.workspaceId, input.workspaceId),
          eq(schema.sessionTurns.sessionId, input.sessionId),
          inArray(schema.sessionTurns.id, [input.turnId, ...togetherIds]),
          waitsForMachineOwnerSql(machineOwner),
        ),
      );
    for (const row of waiting) waitingForOwner.add(row.id);
    if (together.length === 0 && waitingForOwner.has(input.turnId)) {
      throw new QueueCommandConflictError(
        "WAITING_FOR_MACHINE_OWNER",
        "This message waits for the owner of the personal machine the chat runs on, so it cannot be sent now",
        { queueVersion: lockedSession.queueVersion },
      );
    }
  }
  const before = await evaluateSessionControl(db, input.workspaceId, input.sessionId, {
    workspaceControl,
  });
  if (input.controlEtag && input.controlEtag !== before.controlEtag) {
    throw new SessionControlConflictError();
  }
  const resumed = await autoResumeSessionBranchInTransaction(db, {
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    actor:
      input.actor.type === "agent_attempt"
        ? `attempt:${input.actor.attemptId}`
        : input.actor.subjectId,
    reason: "human_steer",
    observedControlEtag: input.controlEtag ?? null,
    admission,
  });
  const session = await lockSession(db, input.workspaceId, input.sessionId);
  const rows = await loadQueuedTurns(db, input.workspaceId, input.sessionId, true);
  const target = rows.find((row) => row.id === input.turnId);
  if (!target && together.length === 0) {
    throw new QueueCommandConflictError("QUEUE_PROMPT_STARTED", "Prompt is no longer waiting", {
      queueVersion: session.queueVersion,
    });
  }
  if (target && target.version !== input.expectedTurnVersion) {
    throw new QueueCommandConflictError("PROMPT_CHANGED", "Prompt changed", {
      queueVersion: session.queueVersion,
      turnVersion: target.version,
    });
  }
  for (const member of together) {
    const row = rows.find((candidate) => candidate.id === member.turnId);
    // Already started or withdrawn: nothing of it is left to Steer. One that
    // waits for the machine's owner is skipped below whatever its version.
    if (row && !waitingForOwner.has(row.id) && row.version !== member.expectedTurnVersion) {
      throw new QueueCommandConflictError("PROMPT_CHANGED", "Prompt changed", {
        queueVersion: session.queueVersion,
        turnVersion: row.version,
      });
    }
  }
  // Prompts that already started reached the agent on their own; ones waiting
  // for the machine's owner cannot run here.
  const steered = rows.filter(
    (row) => (row.id === input.turnId || togetherIds.has(row.id)) && !waitingForOwner.has(row.id),
  );
  if (steered.length === 0) {
    throw waitingForOwner.size > 0
      ? new QueueCommandConflictError(
          "WAITING_FOR_MACHINE_OWNER",
          "These messages wait for the owner of the personal machine the chat runs on, so they cannot be sent now",
          { queueVersion: session.queueVersion },
        )
      : new QueueCommandConflictError("QUEUE_PROMPT_STARTED", "Prompts are no longer waiting", {
          queueVersion: session.queueVersion,
        });
  }
  const steeredIds = new Set(steered.map((row) => row.id));

  const supersession = await supersedeSessionCurrentDirectionInTransaction(db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    activeTurnId: session.activeTurnId,
    actor: input.actor,
    operationId: reserved.receipt.id,
    controlRevision: resumed.revision,
    lastSequence: session.lastSequence,
    ...(input.interrupt === true ? { interrupt: true } : {}),
  });
  const interruptionCount = supersession.interruptionCount;
  const steerTargetTurn = supersession.steerTargetTurn;
  const supersededTurnId = supersession.replacedTurn?.id ?? null;
  const supersededAttemptId = supersession.replacedTurn?.activeAttemptId ?? null;
  const liveCurrentTurnId = supersession.liveCurrentTurnId;
  const deferredUntilCompaction = supersession.deferredUntilCompaction;
  const deferredUntilModelStep = supersession.deferredUntilModelStep;

  const withoutSteered = rows.filter((row) => !steeredIds.has(row.id));
  const ordered = steerQueueOrder(steered, withoutSteered, supersession);
  await normalizeQueuePositions(
    db,
    input.workspaceId,
    input.sessionId,
    ordered.map((row) => row.id),
  );
  const now = new Date();
  const queueVersion = session.queueVersion + 1;
  for (const row of steered) {
    // A repeated Steer (for example "Send now" on a deferred one) replaces the
    // earlier deferral facts instead of accumulating them.
    // A message marked to be added to a running turn becomes a real Steer:
    // it no longer belongs to that turn.
    const {
      deferredUntilCompaction: _previousCompactionDeferral,
      deferredUntilModelStep: _previousModelStepDeferral,
      [TURN_ADDITION_TARGET_METADATA_KEY]: _previousAdditionTarget,
      [CLAIM_REFUSAL_METADATA_KEY]: _previousClaimRefusal,
      ...rowMetadata
    } = row.metadata;
    await db
      .update(schema.sessionTurns)
      .set({
        version: row.version + 1,
        metadata: {
          ...rowMetadata,
          delivery: "steer",
          replacedTurnId: supersededTurnId,
          replacedAttemptId: supersededAttemptId,
          interruptionCount,
          ...steerDeferralFacts(supersession),
        },
        updatedAt: now,
      })
      .where(eq(schema.sessionTurns.id, row.id));
  }
  let sequence = supersession.lastSequence;
  const actor =
    input.actor.type === "agent_attempt"
      ? `attempt:${input.actor.attemptId}`
      : input.actor.subjectId;
  const eventValues: SessionEventInsertWithPayload[] = [];
  if (supersededTurnId && !liveCurrentTurnId) {
    eventValues.push({
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      sequence: ++sequence,
      type: "turn.superseded",
      turnId: supersededTurnId,
      payload: { reason: "steer", targetTurnId: steered[0]!.id },
      occurredAt: now,
    });
  }
  // One fact per Steered prompt, in delivery order, so each moves into chat
  // where it was Steered.
  for (const row of steered) {
    eventValues.push({
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      sequence: ++sequence,
      type: "session.control.steer_requested",
      turnId: steerTargetTurn?.id ?? row.id,
      turnGeneration: steerTargetTurn?.executionGeneration ?? null,
      turnAttemptId: steerTargetTurn?.activeAttemptId ?? null,
      turnAssociation: steerTargetTurn ? "current" : null,
      payload: {
        operationId: reserved.receipt.id,
        targetTurnId: row.id,
        replacedTurnId: supersededTurnId,
        stopping: liveCurrentTurnId !== null && !steerSupersessionIsDeferred(supersession),
        ...steerDeferralFacts(supersession),
      },
      occurredAt: now,
    });
  }
  const eventRows = await db
    .insert(schema.sessionEvents)
    .values(
      withLosslessContentWriteVersion(
        withBoundSessionEventPayloads(eventValues),
        "payload",
        "payloadCodecVersion",
      ),
    )
    .returning({
      id: schema.sessionEvents.id,
    });
  await db
    .update(schema.sessions)
    .set({
      activeTurnId: liveCurrentTurnId,
      status: liveCurrentTurnId
        ? (session.admissionBlock?.previousStatus ?? session.status)
        : "queued",
      // Queue-row Steer is the same explicit admission recheck as a fresh
      // Send/Steer or Resume. Keeping the old block would let delivery ACK
      // the wake while peek and claim permanently refuse this direction.
      // Receipt replay returns above, so it cannot clear a later rejection.
      admissionBlock: null,
      queueVersion,
      queueHeadPosition: 0,
      queueTailPosition: ordered.length,
      updatedAt: now,
    })
    .where(eq(schema.sessions.id, input.sessionId));
  await db.insert(schema.auditEvents).values(
    steered.map((row) =>
      withLosslessContentWriteVersion(
        {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          subjectId: actor,
          action: "session.queue.steer",
          targetType: "session_turn",
          targetId: row.id,
          metadata: {
            operationId: reserved.receipt.id,
            replacedTurnId: supersededTurnId,
            interruptionCount,
            deferredUntilCompaction,
            deferredUntilModelStep,
          },
        },
        "metadata",
        "metadataCodecVersion",
      ),
    ),
  );
  const wakeRevision = await registerSessionWorkflowWakeInTransaction(db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    temporalWorkflowId: session.temporalWorkflowId ?? `session-${input.sessionId}`,
    reason: "queue_steer",
    controlRequested: true,
  });
  const receipt = await updateSessionCommandReceiptResult(db, reserved.receipt.id, {
    controlRevision: resumed.revision,
    queueVersion,
    turnVersion: target ? target.version + 1 : null,
    result: {
      interruptionCount,
      supersededTurnId,
      deferredUntilCompaction,
      deferredUntilModelStep,
      wakeRevision,
      workspaceControlEventId: resumed.workspaceControlEventId,
    },
  });
  return {
    receipt,
    queueVersion,
    items: await loadQueuedTurns(db, input.workspaceId, input.sessionId),
    eventIds: eventRows.map((event) => event.id),
    interruptionCount,
    workspaceControlEventId: resumed.workspaceControlEventId,
    workflowId: session.temporalWorkflowId ?? `session-${input.sessionId}`,
    wakeRevision,
    replay: false,
  };
}
