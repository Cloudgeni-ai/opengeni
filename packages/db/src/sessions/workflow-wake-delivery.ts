import {
  SESSION_SYSTEM_UPDATE_WAKE_CLASS,
  type SessionSystemUpdateKind,
  isChildLifecycleSystemUpdateKind,
} from "@opengeni/contracts";
import { and, eq, gte, isNull, lt, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, rawRows, withRlsContext } from "../database";
import { runnableQueuedTurnExists } from "../machine-owner-wait";
import { hasPendingSessionAttemptQuiescenceTx } from "../sandbox/workspace-mutation-authority";
import { GOAL_IDLE_BACKOFF_WAKE_REASON } from "../session-control/wakes";
import { evaluateSessionWriteAdmissionControl } from "../session-control/write-admission";
import { lockSessionEventWriteRows } from "../session-control/write-lock";
import { sessionInputHoldTx, systemUpdatePastHoldSql } from "../session-input-hold";
import { sessionRealtimeIsActiveInTransaction } from "../session-realtime";
import { sessionInputWaitStateTx } from "./input-wait-state";
import {
  armedGoalContinuationIsWorkTx,
  passiveCommandNoticeSql,
  peekSessionWork,
} from "./work-peek";
import type { SessionWorkflowWake } from "./workflow-wakes";

/** Claim only explicit, undelivered wake revisions; never infer work by scan. */
export async function claimPendingSessionWorkflowWakes(
  db: Database,
  limit = 100,
): Promise<SessionWorkflowWake[]> {
  const rows = await rawRows<{
    account_id: string;
    workspace_id: string;
    session_id: string;
    temporal_workflow_id: string;
    wake_revision: number | string;
    interruption_requested: boolean;
  }>(db, sql`select * from opengeni_private.claim_session_workflow_wakes(${limit})`);
  return rows.map((row) => ({
    accountId: row.account_id,
    workspaceId: row.workspace_id,
    sessionId: row.session_id,
    temporalWorkflowId: row.temporal_workflow_id,
    wakeRevision: Number(row.wake_revision),
    interruptionRequested: row.interruption_requested,
  }));
}

/**
 * Acknowledge an immediate post-commit signal only after it cannot strand an
 * accepted direction or an interrupted attempt awaiting writer-set proof.
 * Temporal accepting a signal is transport evidence, not proof that a closing
 * workflow observed Postgres. While active control still has an actionable
 * Agent Steer, a current wake owns a queued human/API turn, eligible machine
 * input, or a due idle input-wait obligation, or an attempt awaits quiescence, retain the revision so the bounded outbox
 * dispatcher retries signalWithStart. The attempt-fenced claim consumes each
 * direction once; a real Pause is the typed blocker and may acknowledge this
 * revision because Resume commits a new one.
 *
 * An older sender may advance only its own revision; it cannot clear a claim or
 * failure state belonging to a newer revision. Therefore queued prompt work
 * blocks acknowledgement only for the current coalesced revision: a stale
 * acknowledgement still leaves the newer revision outstanding. The control ->
 * workspace -> session lock prefix serializes this decision with Send, Steer,
 * Pause/Resume, and claim without weakening physical-quiescence admission.
 */
export type SessionWorkflowWakeDeliveryResult =
  | { action: "acknowledged" }
  | {
      action: "pending_admission";
      blocker:
        | "pending_agent_steer"
        | "pending_approval_response"
        | "pending_compaction"
        | "pending_goal_continuation"
        | "pending_prompt_turn"
        | "pending_quiescence"
        | "pending_machine_input"
        | "pending_input_wait"
        | "session_unavailable";
    };

export async function markSessionWorkflowWakeDelivered(
  db: Database,
  input: Omit<SessionWorkflowWake, "interruptionRequested">,
): Promise<SessionWorkflowWakeDeliveryResult> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) =>
      await scopedDb.transaction(async (tx) => {
        const locks = await lockSessionEventWriteRows(tx as unknown as Database, {
          workspaceId: input.workspaceId,
          controlLock: "share",
          sessionIds: [input.sessionId],
        });
        const session = locks.sessions[0];
        if (!session)
          return { action: "pending_admission", blocker: "session_unavailable" } as const;
        const effectiveControl = await evaluateSessionWriteAdmissionControl(
          tx as unknown as Database,
          input.workspaceId,
          input.sessionId,
          { workspaceControl: locks.control ?? undefined, lockedSession: session },
        );
        if (effectiveControl.state === "active" && !session.admissionBlock) {
          const [pendingAgentSteer] = await tx
            .select({ id: schema.sessionSystemUpdates.id })
            .from(schema.sessionSystemUpdates)
            .where(
              and(
                eq(schema.sessionSystemUpdates.workspaceId, input.workspaceId),
                eq(schema.sessionSystemUpdates.sessionId, input.sessionId),
                eq(schema.sessionSystemUpdates.kind, "agent_steer_instruction"),
                eq(schema.sessionSystemUpdates.state, "pending"),
              ),
            )
            .limit(1);
          // An Agent Steer lifts every hold except the one it was already
          // pending under when admission failed. A Steer that hold covers
          // starts nothing, so it must not keep the wake pending.
          if (
            pendingAgentSteer &&
            (await sessionInputHoldTx(
              tx as unknown as Database,
              input.workspaceId,
              input.sessionId,
            )) === null
          ) {
            return {
              action: "pending_admission",
              blocker: "pending_agent_steer",
            } as const;
          }
          if (
            await hasPendingSessionAttemptQuiescenceTx(tx as unknown as Database, {
              workspaceId: input.workspaceId,
              sessionId: input.sessionId,
            })
          ) {
            return {
              action: "pending_admission",
              blocker: "pending_quiescence",
            } as const;
          }
          const [currentWake] = await tx
            .select({
              wakeRevision: schema.sessionWorkflowWakeOutbox.wakeRevision,
              reason: schema.sessionWorkflowWakeOutbox.reason,
            })
            .from(schema.sessionWorkflowWakeOutbox)
            .where(
              and(
                eq(schema.sessionWorkflowWakeOutbox.workspaceId, input.workspaceId),
                eq(schema.sessionWorkflowWakeOutbox.sessionId, input.sessionId),
              ),
            )
            .limit(1);
          if (currentWake?.wakeRevision === input.wakeRevision) {
            if (session.activeTurnId !== null) {
              const [activeTurn] = await tx
                .select({ status: schema.sessionTurns.status })
                .from(schema.sessionTurns)
                .where(
                  and(
                    eq(schema.sessionTurns.workspaceId, input.workspaceId),
                    eq(schema.sessionTurns.sessionId, input.sessionId),
                    eq(schema.sessionTurns.id, session.activeTurnId),
                    isNull(schema.sessionTurns.activeAttemptId),
                  ),
                )
                .limit(1);
              // The receipt proves the previous writer is gone, not that a
              // closing workflow consumed the recovery. Keep transport debt
              // until the exact logical turn is reclaimed. Use the ordinary
              // peek so setup/capacity/lifecycle blockers remain authoritative.
              // An answer recorded for a turn requiring action is likewise
              // consumed only when its resume is claimed.
              if (activeTurn?.status === "recovering" || activeTurn?.status === "requires_action") {
                const work = await peekSessionWork(
                  tx as unknown as Database,
                  input.workspaceId,
                  input.sessionId,
                );
                if (work.kind === "runnable") {
                  return { action: "pending_admission", blocker: "pending_prompt_turn" } as const;
                }
                if (work.kind === "approval-pending") {
                  return {
                    action: "pending_admission",
                    blocker: "pending_approval_response",
                  } as const;
                }
              }
            }
            // A transport ACK is not consumption. The workflow may have already
            // taken its closing snapshot when a timeout or child result arrives.
            // Keep the current revision retryable until claim consumes the input.
            if (
              session.activeTurnId === null &&
              session.status !== "failed" &&
              session.status !== "cancelled" &&
              session.status !== "requires_action" &&
              !(await sessionRealtimeIsActiveInTransaction(
                tx as unknown as Database,
                input.workspaceId,
                input.sessionId,
              ))
            ) {
              const wait = await sessionInputWaitStateTx(
                tx as unknown as Database,
                input.workspaceId,
                input.sessionId,
                session,
              );
              // Held input is not admissible until newer truth arrives (see `peekSessionWork`); keeping the
              // wake open for it would only re-signal a workflow that has
              // nothing to claim, forever.
              const inputHold = await sessionInputHoldTx(
                tx as unknown as Database,
                input.workspaceId,
                input.sessionId,
              );
              // A requested compaction is consumed only by its claim.
              if (session.compactRequested) {
                return { action: "pending_admission", blocker: "pending_compaction" } as const;
              }
              const pending = await tx
                .selectDistinct({
                  kind: schema.sessionSystemUpdates.kind,
                  passive: passiveCommandNoticeSql(),
                })
                .from(schema.sessionSystemUpdates)
                .where(
                  and(
                    eq(schema.sessionSystemUpdates.workspaceId, input.workspaceId),
                    eq(schema.sessionSystemUpdates.sessionId, input.sessionId),
                    eq(schema.sessionSystemUpdates.state, "pending"),
                    inputHold === null
                      ? undefined
                      : systemUpdatePastHoldSql(
                          tx as unknown as Database,
                          input.workspaceId,
                          input.sessionId,
                          inputHold,
                        ),
                  ),
                );
              const [goal] = await tx
                .select({ status: schema.sessionGoals.status })
                .from(schema.sessionGoals)
                .where(
                  and(
                    eq(schema.sessionGoals.workspaceId, input.workspaceId),
                    eq(schema.sessionGoals.sessionId, input.sessionId),
                  ),
                )
                .limit(1);
              if (
                pending.some(
                  ({ kind, passive }) =>
                    !passive &&
                    SESSION_SYSTEM_UPDATE_WAKE_CLASS[kind as SessionSystemUpdateKind] ===
                      "immediate" &&
                    (kind !== "background_command_result" || wait.disposition === "held") &&
                    (!isChildLifecycleSystemUpdateKind(kind as SessionSystemUpdateKind) ||
                      goal?.status === "active" ||
                      wait.disposition === "held" ||
                      session.status === "queued"),
                )
              )
                return { action: "pending_admission", blocker: "pending_machine_input" } as const;
              // An armed goal continuation is consumed only when the workflow
              // observes it. A paced one's delayed wake is not kept at now
              // while the workflow re-arms its future deadline.
              if (
                currentWake.reason !== GOAL_IDLE_BACKOFF_WAKE_REASON &&
                (await armedGoalContinuationIsWorkTx(
                  tx as unknown as Database,
                  input.workspaceId,
                  input.sessionId,
                ))
              ) {
                return {
                  action: "pending_admission",
                  blocker: "pending_goal_continuation",
                } as const;
              }
              // A future hold is explicitly re-armed by settlement. Retaining its
              // early transport revision would coalesce every rearm back to now.
              // A superseded wait still needs its durable settlement.
              if (wait.disposition === "timeout" || wait.disposition === "superseded") {
                return { action: "pending_admission", blocker: "pending_input_wait" } as const;
              }
            }
            // A message waiting for the personal machine's owner is not
            // undelivered work, so it must not keep the wake pending.
            const pendingPromptTurn = await runnableQueuedTurnExists(tx as unknown as Database, {
              accountId: null,
              workspaceId: input.workspaceId,
              sessionId: input.sessionId,
              sources: ["user", "api"],
            });
            if (pendingPromptTurn) {
              return {
                action: "pending_admission",
                blocker: "pending_prompt_turn",
              } as const;
            }
          }
        }
        const [row] = await tx
          .update(schema.sessionWorkflowWakeOutbox)
          .set({
            deliveredRevision: sql`greatest(${schema.sessionWorkflowWakeOutbox.deliveredRevision}, ${input.wakeRevision})`,
            attempts: sql`case when ${schema.sessionWorkflowWakeOutbox.wakeRevision} = ${input.wakeRevision} then 0 else ${schema.sessionWorkflowWakeOutbox.attempts} end`,
            lastError: sql`case when ${schema.sessionWorkflowWakeOutbox.wakeRevision} = ${input.wakeRevision} then null else ${schema.sessionWorkflowWakeOutbox.lastError} end`,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(schema.sessionWorkflowWakeOutbox.workspaceId, input.workspaceId),
              eq(schema.sessionWorkflowWakeOutbox.sessionId, input.sessionId),
              gte(schema.sessionWorkflowWakeOutbox.wakeRevision, input.wakeRevision),
            ),
          )
          .returning({ sessionId: schema.sessionWorkflowWakeOutbox.sessionId });
        if (!row) {
          throw new Error(
            `Workflow wake revision ${input.wakeRevision} is not current for session ${input.sessionId}`,
          );
        }
        return { action: "acknowledged" } as const;
      }),
  );
}

/** Record delivery failure; the claim already scheduled the bounded retry. */
export async function markSessionWorkflowWakeFailed(
  db: Database,
  input: SessionWorkflowWake,
  error: string,
): Promise<boolean> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      // 0560's archive guard locks the session during the outbox UPDATE.
      // Own the canonical prefix first, like delivery ACK and wake enqueue,
      // so a failed transport cannot deadlock the turn committing that wake.
      const locks = await lockSessionEventWriteRows(scopedDb, {
        workspaceId: input.workspaceId,
        controlLock: "share",
        sessionIds: [input.sessionId],
      });
      if (!locks.sessions[0]) return false;
      const [row] = await scopedDb
        .update(schema.sessionWorkflowWakeOutbox)
        .set({
          lastError: error.slice(0, 500),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(schema.sessionWorkflowWakeOutbox.sessionId, input.sessionId),
            eq(schema.sessionWorkflowWakeOutbox.workspaceId, input.workspaceId),
            eq(schema.sessionWorkflowWakeOutbox.wakeRevision, input.wakeRevision),
            lt(schema.sessionWorkflowWakeOutbox.deliveredRevision, input.wakeRevision),
          ),
        )
        .returning({ sessionId: schema.sessionWorkflowWakeOutbox.sessionId });
      return row !== undefined;
    },
  );
}
