import { and, asc, eq, inArray, sql } from "drizzle-orm";
import * as schema from "../schema";
import { cancelTurnInteractionInterventionsInTransaction } from "../browser-auth/interventions";
import { type Database, withWorkspaceSessionActivityRls } from "../database";
import { withLosslessContentWriteVersion } from "../lossless-json";
import { type SessionTurnAttemptOutcome } from "../session-control/command-receipts";
import { closeSessionTurnAttemptInTransaction } from "../session-control/attempts";
import { evaluateSessionControl } from "../session-control/effective-control";
import { lockSessionEventWriteRows } from "../session-control/write-lock";
import { withBoundSessionEventPayloads } from "../session-event-write-bounds";
import { SESSION_STOPPED_REASON } from "../session-input-hold";
import { sessionStopReceiptForInterruptionsTx } from "../session-stop";
import { closePendingSessionToolCallsInTransaction } from "../session-tool-call-settlement";
import type { SessionAttemptInterruptionSettlement } from "./attempt-quiescence";
import { mapEvent } from "./event-rows";
import type { SessionEventInsertWithPayload } from "./row-types";
import { metadataWithoutTurnDispatchAttempt } from "./turn-metadata";
import { enqueueSessionWorkflowWakeInTransaction } from "./workflow-wakes";

/**
 * The decision an interruption settlement already applied for this exact
 * attempt (its interruption rows are `settled`; only a settlement sets that),
 * when no interruption for it is still live: `paused` or `continue` as the
 * settlement answers, else null. Read-only. A Postgres session loop that
 * re-attaches to a still-running turn after the loop that settled its
 * interruption stopped before cancelling the turn reads this when its own
 * settlement answers `stale`, and still cancels, as a Temporal run replays the
 * settlement's result from history.
 */
export async function appliedSessionAttemptInterruptionDecision(
  db: Database,
  workspaceId: string,
  sessionId: string,
  attemptId: string,
): Promise<"paused" | "continue" | null> {
  return await withWorkspaceSessionActivityRls(db, workspaceId, async (scopedDb) =>
    scopedDb.transaction(async (tx) => {
      const rows = await tx
        .select({ state: schema.sessionAttemptInterruptions.state })
        .from(schema.sessionAttemptInterruptions)
        .where(
          and(
            eq(schema.sessionAttemptInterruptions.workspaceId, workspaceId),
            eq(schema.sessionAttemptInterruptions.sessionId, sessionId),
            eq(schema.sessionAttemptInterruptions.attemptId, attemptId),
            inArray(schema.sessionAttemptInterruptions.state, [
              "pending",
              "delivered",
              "acknowledged",
              "settled",
            ]),
          ),
        );
      if (!rows.some((row) => row.state === "settled")) return null;
      // A live interruption is the settlement's to apply, not a replay.
      if (rows.some((row) => row.state !== "settled")) return null;
      const effectiveControl = await evaluateSessionControl(
        tx as unknown as Database,
        workspaceId,
        sessionId,
      );
      return effectiveControl.state === "paused" ? "paused" : "continue";
    }),
  );
}

/**
 * Settle every durable interruption cause for one exact first-class attempt.
 * Steer wins the logical-turn fate when causes coexist; effective control after
 * settlement independently decides whether the workflow holds or continues.
 * The attempt remains the sole write owner until this transaction closes it.
 */
export async function settleSessionAttemptInterruptions(
  db: Database,
  workspaceId: string,
  sessionId: string,
  attemptId: string,
): Promise<SessionAttemptInterruptionSettlement> {
  return await withWorkspaceSessionActivityRls(db, workspaceId, async (scopedDb) =>
    scopedDb.transaction(async (tx) => {
      const prefix = await lockSessionEventWriteRows(tx as unknown as Database, {
        workspaceId,
        controlLock: "share",
        sessionIds: [sessionId],
      });
      const session = prefix.sessions[0];
      if (!session) throw new Error(`Session not found: ${sessionId}`);
      const effectiveControl = await evaluateSessionControl(
        tx as unknown as Database,
        workspaceId,
        sessionId,
        { workspaceControl: prefix.control ?? undefined },
      );
      const interruptionPreview = await tx
        .select({ id: schema.sessionAttemptInterruptions.id })
        .from(schema.sessionAttemptInterruptions)
        .where(
          and(
            eq(schema.sessionAttemptInterruptions.workspaceId, workspaceId),
            eq(schema.sessionAttemptInterruptions.sessionId, sessionId),
            eq(schema.sessionAttemptInterruptions.attemptId, attemptId),
            inArray(schema.sessionAttemptInterruptions.state, [
              "pending",
              "delivered",
              "acknowledged",
            ]),
          ),
        )
        .limit(1);
      if (interruptionPreview.length === 0) {
        return {
          action: "stale",
          events: [],
          attemptId,
          turnId: null,
          outcome: null,
        };
      }
      const [attemptPreview] = await tx
        .select()
        .from(schema.sessionTurnAttempts)
        .where(
          and(
            eq(schema.sessionTurnAttempts.workspaceId, workspaceId),
            eq(schema.sessionTurnAttempts.id, attemptId),
          ),
        )
        .limit(1);
      if (!attemptPreview) {
        throw new Error(`Interruption points to missing attempt: ${attemptId}`);
      }
      const exact = await lockSessionEventWriteRows(tx as unknown as Database, {
        workspaceId,
        controlLock: "already_locked",
        workspaceLock: "already_locked",
        turnIds: [attemptPreview.turnId],
        attemptIds: [attemptId],
      });
      const attempt = exact.attempts[0];
      const turn = exact.turns[0];
      if (!attempt) throw new Error(`Interruption points to missing attempt: ${attemptId}`);
      const interruptions = await tx
        .select()
        .from(schema.sessionAttemptInterruptions)
        .where(
          and(
            eq(schema.sessionAttemptInterruptions.workspaceId, workspaceId),
            eq(schema.sessionAttemptInterruptions.sessionId, sessionId),
            eq(schema.sessionAttemptInterruptions.attemptId, attemptId),
            inArray(schema.sessionAttemptInterruptions.state, [
              "pending",
              "delivered",
              "acknowledged",
            ]),
          ),
        )
        .orderBy(
          asc(schema.sessionAttemptInterruptions.requestedAt),
          asc(schema.sessionAttemptInterruptions.id),
        )
        .for("update");
      if (interruptions.length === 0) {
        return {
          action: "stale",
          events: [],
          attemptId,
          turnId: null,
          outcome: null,
        };
      }
      const now = new Date();
      if (attempt.state === "closed") {
        await tx
          .update(schema.sessionAttemptInterruptions)
          .set({ state: "rejected_stale", settledAt: now })
          .where(
            inArray(
              schema.sessionAttemptInterruptions.id,
              interruptions.map((interruption) => interruption.id),
            ),
          );
        await enqueueSessionWorkflowWakeInTransaction(tx as unknown as Database, {
          accountId: session.accountId,
          workspaceId,
          sessionId,
          temporalWorkflowId: session.temporalWorkflowId ?? `session-${sessionId}`,
          reason: "attempt_interruption_rejected_stale",
          controlRequested: true,
        });
        return {
          action: effectiveControl.state === "paused" ? "paused" : "continue",
          events: [],
          attemptId,
          turnId: attempt.turnId,
          outcome: null,
        };
      }

      if (
        !turn ||
        attempt.accountId !== session.accountId ||
        attempt.sessionId !== sessionId ||
        attempt.turnId !== turn.id ||
        turn.accountId !== session.accountId ||
        turn.sessionId !== sessionId ||
        attempt.executionGeneration !== turn.executionGeneration ||
        turn.activeAttemptId !== attemptId
      ) {
        throw new Error(`Live interrupted attempt ${attemptId} lost its exact turn ownership`);
      }

      const terminalCancel = session.status === "cancelled";
      // Revoked membership, an owner's "make private anyway" stop and a machine
      // that became someone else's Only me machine (0765) all end the turn:
      // the authority it was accepted under no longer applies.
      const membershipAuthorityRevoked = interruptions.some(
        (interruption) =>
          interruption.kind === "organization_membership_revoked" ||
          interruption.kind === "authority_change",
      );
      const terminalTurnCancel = terminalCancel || membershipAuthorityRevoked;
      // A person's Stop (`stopSessionWorkstreamInTransaction`) also ends the
      // turn through `authority_change`, so binaries without Stop cancel it
      // too. Its receipt names the person; the turn reads as stopped.
      const stopReceipt = membershipAuthorityRevoked
        ? await sessionStopReceiptForInterruptionsTx(
            tx as unknown as Database,
            workspaceId,
            interruptions,
          )
        : null;
      const steer =
        !terminalTurnCancel && interruptions.some((interruption) => interruption.kind === "steer");
      const outcome: SessionTurnAttemptOutcome = terminalTurnCancel
        ? "cancelled"
        : steer
          ? "superseded"
          : "interrupted_recoverable";
      // Logical interruption and physical quiescence can commit in either
      // order. If quiescence won, park the paused public session projection in
      // this transaction so both lock orders converge on the same durable state.
      const pausedRecoveryAlreadyQuiesced =
        outcome === "interrupted_recoverable" &&
        effectiveControl.state === "paused" &&
        attempt.quiescedAt !== null;
      const reason = terminalCancel
        ? "session_cancelled"
        : membershipAuthorityRevoked
          ? stopReceipt
            ? SESSION_STOPPED_REASON
            : "authority_changed"
          : steer
            ? "steer"
            : interruptions.some((interruption) => interruption.kind === "workspace_pause")
              ? "workspace_pause"
              : interruptions.some((interruption) => interruption.kind === "maintenance")
                ? "maintenance"
                : "session_pause";
      if (terminalTurnCancel || steer) {
        await cancelTurnInteractionInterventionsInTransaction(tx as unknown as Database, {
          accountId: session.accountId,
          workspaceId,
          sessionId,
          turnId: turn.id,
        });
      }
      let sequence = session.lastSequence;
      const closedTools = await closePendingSessionToolCallsInTransaction(
        tx as unknown as Database,
        {
          accountId: session.accountId,
          workspaceId,
          sessionId,
          turnId: turn.id,
          reason,
          sequence,
          now,
          preserveInterruptionRows: outcome === "interrupted_recoverable",
        },
      );
      sequence = closedTools.sequence;
      await closeSessionTurnAttemptInTransaction(tx as unknown as Database, {
        id: attemptId,
        accountId: session.accountId,
        workspaceId,
        sessionId,
        turnId: turn.id,
        executionGeneration: turn.executionGeneration,
        outcome,
        closedAt: now,
      });
      // A stopped chat says it is idle (or that a message sent since the Stop
      // is next) in the same commit that ends the turn.
      const stoppedStatus =
        stopReceipt && !terminalCancel
          ? (
              await tx
                .select({ id: schema.sessionTurns.id })
                .from(schema.sessionTurns)
                .where(
                  and(
                    eq(schema.sessionTurns.workspaceId, workspaceId),
                    eq(schema.sessionTurns.sessionId, sessionId),
                    eq(schema.sessionTurns.status, "queued"),
                  ),
                )
                .limit(1)
            ).length > 0
            ? ("queued" as const)
            : ("idle" as const)
          : null;
      const eventValues: SessionEventInsertWithPayload[] = terminalTurnCancel
        ? [
            {
              accountId: session.accountId,
              workspaceId,
              sessionId,
              sequence: ++sequence,
              type: "turn.cancelled",
              turnId: turn.id,
              turnGeneration: turn.executionGeneration,
              turnAttemptId: attemptId,
              turnAssociation: "current",
              payload: { reason },
              occurredAt: now,
            },
            ...(stoppedStatus
              ? [
                  {
                    accountId: session.accountId,
                    workspaceId,
                    sessionId,
                    sequence: ++sequence,
                    type: "session.status.changed" as const,
                    payload: { status: stoppedStatus, reason },
                    occurredAt: now,
                  },
                ]
              : []),
          ]
        : steer
          ? [
              {
                accountId: session.accountId,
                workspaceId,
                sessionId,
                sequence: ++sequence,
                type: "turn.superseded",
                turnId: turn.id,
                turnGeneration: turn.executionGeneration,
                turnAttemptId: attemptId,
                turnAssociation: "current",
                payload: { reason: "steer" },
                occurredAt: now,
              },
              {
                accountId: session.accountId,
                workspaceId,
                sessionId,
                sequence: ++sequence,
                type: "session.status.changed",
                payload: { status: "queued" },
                occurredAt: now,
              },
            ]
          : [
              {
                accountId: session.accountId,
                workspaceId,
                sessionId,
                sequence: ++sequence,
                type: "turn.recovery.requested",
                turnId: turn.id,
                turnGeneration: turn.executionGeneration,
                turnAttemptId: attemptId,
                turnAssociation: "current",
                payload: { reason },
                occurredAt: now,
              },
              {
                accountId: session.accountId,
                workspaceId,
                sessionId,
                sequence: ++sequence,
                type: "session.status.changed",
                turnId: turn.id,
                turnGeneration: turn.executionGeneration,
                turnAttemptId: attemptId,
                turnAssociation: "current",
                payload: { status: "recovering" },
                occurredAt: now,
              },
              ...(pausedRecoveryAlreadyQuiesced
                ? [
                    {
                      accountId: session.accountId,
                      workspaceId,
                      sessionId,
                      sequence: ++sequence,
                      type: "session.status.changed" as const,
                      turnId: turn.id,
                      turnGeneration: turn.executionGeneration,
                      turnAttemptId: attemptId,
                      turnAssociation: null,
                      payload: {
                        status: "idle",
                        reason: "paused_recovery_settled",
                      },
                      clientEventId: `opengeni:paused-recovery-settled:${attemptId}`,
                      occurredAt: now,
                    },
                  ]
                : []),
            ];
      const eventRows = await tx
        .insert(schema.sessionEvents)
        .values(
          withLosslessContentWriteVersion(
            withBoundSessionEventPayloads(eventValues),
            "payload",
            "payloadCodecVersion",
          ),
        )
        .returning();
      await tx
        .update(schema.sessionTurns)
        .set(
          terminalTurnCancel
            ? {
                status: "cancelled",
                activeAttemptId: null,
                metadata: metadataWithoutTurnDispatchAttempt(turn.metadata),
                cancelledBy: terminalCancel
                  ? "system:session_cancelled"
                  : stopReceipt
                    ? stopReceipt.actorSubjectId
                    : "system:authority_changed",
                cancelReason: reason,
                version: turn.version + 1,
                finishedAt: turn.finishedAt ?? now,
                updatedAt: now,
              }
            : steer
              ? {
                  status: "superseded",
                  activeAttemptId: null,
                  metadata: metadataWithoutTurnDispatchAttempt(turn.metadata),
                  version: turn.version + 1,
                  finishedAt: turn.finishedAt ?? now,
                  updatedAt: now,
                }
              : {
                  status: "recovering",
                  activeAttemptId: null,
                  metadata: metadataWithoutTurnDispatchAttempt(turn.metadata),
                  cancelledBy: null,
                  cancelReason: null,
                  version: turn.version + 1,
                  finishedAt: null,
                  updatedAt: now,
                },
        )
        .where(eq(schema.sessionTurns.id, turn.id));
      if (membershipAuthorityRevoked && !terminalCancel) {
        await tx.execute(sql`
          update sessions session_row
          set status = case
                when exists (
                  select 1 from session_turns queued_turn
                  where queued_turn.account_id = session_row.account_id
                    and queued_turn.workspace_id = session_row.workspace_id
                    and queued_turn.session_id = session_row.id
                    and queued_turn.status = 'queued'
                ) then 'queued'
                else 'idle'
              end,
              active_turn_id = null,
              queue_head_position = coalesce((
                select min(queued_turn.position)
                from session_turns queued_turn
                where queued_turn.account_id = session_row.account_id
                  and queued_turn.workspace_id = session_row.workspace_id
                  and queued_turn.session_id = session_row.id
                  and queued_turn.status = 'queued'
              ), 0),
              queue_tail_position = coalesce((
                select max(queued_turn.position)
                from session_turns queued_turn
                where queued_turn.account_id = session_row.account_id
                  and queued_turn.workspace_id = session_row.workspace_id
                  and queued_turn.session_id = session_row.id
                  and queued_turn.status = 'queued'
              ), 0),
              queue_version = session_row.queue_version + 1,
              updated_at = clock_timestamp()
          where session_row.account_id = ${session.accountId}
            and session_row.workspace_id = ${workspaceId}
            and session_row.id = ${sessionId}
        `);
      } else {
        await tx
          .update(schema.sessions)
          .set({
            status: terminalCancel
              ? "cancelled"
              : steer
                ? "queued"
                : pausedRecoveryAlreadyQuiesced
                  ? "idle"
                  : "recovering",
            activeTurnId: terminalCancel || steer ? null : turn.id,
            updatedAt: now,
          })
          .where(eq(schema.sessions.id, sessionId));
      }
      await tx
        .update(schema.sessionAttemptInterruptions)
        .set({
          state: "settled",
          deliveredAt: now,
          acknowledgedAt: now,
          settledAt: now,
        })
        .where(
          inArray(
            schema.sessionAttemptInterruptions.id,
            interruptions.map((interruption) => interruption.id),
          ),
        );
      await enqueueSessionWorkflowWakeInTransaction(tx as unknown as Database, {
        accountId: session.accountId,
        workspaceId,
        sessionId,
        temporalWorkflowId: session.temporalWorkflowId ?? `session-${sessionId}`,
        reason: "attempt_interruption_settled",
        controlRequested: true,
      });
      return {
        action: effectiveControl.state === "paused" ? "paused" : "continue",
        events: [...closedTools.events, ...eventRows.map(mapEvent)],
        attemptId,
        turnId: turn.id,
        outcome,
      };
    }),
  );
}
