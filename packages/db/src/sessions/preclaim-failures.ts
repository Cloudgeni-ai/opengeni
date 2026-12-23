import {
  type HumanInputQuestion,
  type SessionEvent,
  type SessionTurnStatus,
  isChildLifecycleSystemUpdateKind,
  stableJson,
} from "@opengeni/contracts";
import { and, desc, eq, inArray, or, sql } from "drizzle-orm";
import { createHash } from "node:crypto";
import * as schema from "../schema";
import { cancelTurnInteractionInterventionsInTransaction } from "../browser-auth/interventions";
import { settleSessionMaintenanceInTransaction } from "../browser-auth/maintenance-settlement";
import { UUID_PATTERN } from "../column-values";
import { type Database, rawRows, retrySessionActivityRls } from "../database";
import { fromPostgresLosslessJson, withLosslessContentWriteVersion } from "../lossless-json";
import { markScheduledTaskRunAuthorityRejectedInTransaction } from "../scheduled-tasks/runs";
import {
  sessionAttemptPendingWritersSql,
  sessionPendingWriterAttemptIdsSql,
} from "../session-attempt-writers";
import { SessionControlInvariantError } from "../session-control/errors";
import { evaluateSessionControl } from "../session-control/effective-control";
import { lockSessionEventWriteRows } from "../session-control/write-lock";
import { withBoundSessionEventPayloads } from "../session-event-write-bounds";
import { sessionInputHoldTx, systemUpdatePastHoldSql } from "../session-input-hold";
import { projectSessionRealtimeDelegationTerminalInTransaction } from "../session-realtime-ledger";
import {
  mirrorSessionRealtimeContextInTransaction,
  renderRealtimeHumanInputResponseContext,
} from "../session-realtime-mirror";
import { closePendingSessionToolCallsInTransaction } from "../session-tool-call-settlement";
import {
  type ExpiredWorkerLoss,
  type StrandedBeforeCutover,
  WORKER_LOSS_RESUME_EXPIRED_METADATA_KEY,
  strandedBeforeCutoverSql,
} from "../session-work-reconciler";
import { readSubscriptionCoreWaiterInTransaction } from "../subscriptions/capacity-waits";
import {
  backgroundCommandCausalAuthorityTx,
  sameSessionCausalAuthorityTx,
} from "./background-command-settlement";
import {
  enqueueChildRequiresActionResolvedOutboxTx,
  enqueueFailedChildOutboxForTurnTx,
  enqueueFailedChildOutboxWithoutTurnTx,
  lockChildLifecycleOutboxWriteRowsTx,
} from "./child-outbox";
import { mapEvent } from "./event-rows";
import {
  type SessionWorkTrigger,
  selectQueuedSessionClaimBatch,
  systemUpdateCausalHumanTurnId,
} from "./system-update-batches";
import { isPauseResponseTriggerOf, sessionEventPayloadRecord } from "./turn-metadata";
import { isTerminalSessionTurnStatus } from "./turn-settlement";
import { enqueueSessionWorkflowWakeInTransaction } from "./workflow-wakes";

export type FailSessionWorkBeforeAttemptClaimInput = {
  accountId: string;
  sessionId: string;
  workflowId: string;
  trigger: SessionWorkTrigger;
  error: string;
  /** Recorded instead of `pre_claim_failure` when the failure has its own
   * person-facing text, such as a turn stopped after its worker was lost. */
  failureCode?: "worker_lost";
  /** Already-classified admission facts from the failed worker activity. */
  admissionFailure?: {
    disposition: "retryable" | "permanent";
    code:
      | "db_deadlock"
      | "db_serialization_failure"
      | "db_failure"
      | "claim_invariant"
      | "contract_skew";
    /** Class name of the underlying error, never its message. */
    errorClass?: string;
  };
};

export type FailSessionWorkBeforeAttemptClaimResult =
  | { action: "failed"; turnId: string | null; events: SessionEvent[] }
  | { action: "terminal"; turnId: null; events: [] }
  | { action: "stale"; turnId: null; events: [] };

/** Maintenance-only authorization, supplied by the migration operator's exact
 * manifest, never inferred from idle status, Pause, or elapsed time. */
export type InterruptedTurnRetirementProof = {
  turnId: string;
  expectedVersion: number;
  expectedLastSequence: number;
  operationId: string;
};

export type RecoverSessionWorkFailedBeforeAttemptClaimInput = {
  accountId: string;
  sessionId: string;
  workflowId: string;
  operationId: string;
  expectedFailureEventSequence: number;
  expectedLastSequence: number;
  failedUpdateIds: string[];
};

export type RecoverSessionWorkFailedBeforeAttemptClaimResult =
  | {
      action: "recovered";
      event: SessionEvent;
      workflowWakeRevision: number;
      restoredUpdateIds: string[];
    }
  | { action: "already_recovered"; event: SessionEvent }
  | { action: "stale"; event: null };

/**
 * Terminally settle a permanent admission failure that happened before an
 * attempt row existed. The workflow supplies the exact trigger recorded in
 * Temporal history; this transaction re-evaluates it under the canonical
 * control -> workspace -> session -> turn lock order and refuses stale,
 * paused, capacity-blocked, or concurrently claimed work. No attempt row is
 * fabricated because provider/tool execution never started.
 */
export async function failSessionWorkBeforeAttemptClaim(
  db: Database,
  workspaceId: string,
  input: FailSessionWorkBeforeAttemptClaimInput,
): Promise<FailSessionWorkBeforeAttemptClaimResult> {
  return await settleSessionWorkBeforeAttemptClaim(db, workspaceId, input);
}

/** Explicit operator maintenance, not normal admission and never a reaper
 * age heuristic. Exact manifest fences and physical quiescence are mandatory. */
export async function retireInterruptedSessionTurn(
  db: Database,
  workspaceId: string,
  input: {
    accountId: string;
    sessionId: string;
    workflowId: string;
  } & InterruptedTurnRetirementProof,
): Promise<FailSessionWorkBeforeAttemptClaimResult> {
  return await settleSessionWorkBeforeAttemptClaim(
    db,
    workspaceId,
    {
      accountId: input.accountId,
      sessionId: input.sessionId,
      workflowId: input.workflowId,
      trigger: { kind: "next" },
      error: "Interrupted work was terminally retired by the operator without replay.",
    },
    input,
  );
}

/** Operator retirement is a terminal historical receipt, not fresh execution
 * intent for the parent. Called only after all manifest fences have passed,
 * in the same transaction as their retirement. Normal child delivery is not
 * changed, and neither existing model history nor parent control is touched. */
export async function recordRetiredChildNotice(
  db: Database,
  workspaceId: string,
  input: { accountId: string; sessionId: string } & InterruptedTurnRetirementProof,
): Promise<SessionEvent | null> {
  return await retrySessionActivityRls(
    db,
    workspaceId,
    {
      stage: "session_lifecycle_outbox.retirement_notice",
      eventTypes: ["system.update.settled"],
      maxAttempts: 3,
    },
    async (scoped) =>
      await scoped.transaction(async (tx) => {
        const locks = await lockChildLifecycleOutboxWriteRowsTx(
          tx as unknown as Database,
          workspaceId,
          {
            sessionId: input.sessionId,
            turnId: input.turnId,
          },
        );
        const child = locks.session;
        if (!locks.workspace || child.accountId !== input.accountId || child.status !== "failed")
          throw new Error("Retired child notice scope or terminal state changed");
        if (!child.parentSessionId) return null;
        const parent = locks.sessions.find((row) => row.id === child.parentSessionId);
        const turn = locks.turns.find((row) => row.id === input.turnId);
        if (!parent || !turn || turn.status !== "failed" || turn.sessionId !== child.id)
          throw new Error("Retired child notice lost its canonical parent or turn");
        const [terminal] = await tx
          .select({
            id: schema.sessionEvents.id,
            payload: schema.sessionEvents.payload,
            payloadCodecVersion: schema.sessionEvents.payloadCodecVersion,
          })
          .from(schema.sessionEvents)
          .where(
            and(
              eq(schema.sessionEvents.workspaceId, workspaceId),
              eq(schema.sessionEvents.sessionId, child.id),
              eq(schema.sessionEvents.turnId, turn.id),
              eq(schema.sessionEvents.type, "turn.failed"),
              sql`${schema.sessionEvents.payload}->>'code' = 'interrupted_turn_retired'`,
              sql`${schema.sessionEvents.payload}->>'retirementOperationId' = ${input.operationId}`,
              sql`${schema.sessionEvents.payload}->>'retiredVersion' = ${String(input.expectedVersion)}`,
              sql`${schema.sessionEvents.payload}->>'retiredLastSequence' = ${String(input.expectedLastSequence)}`,
            ),
          )
          .limit(1);
        if (
          !terminal ||
          sessionEventPayloadRecord(terminal.payload, terminal.payloadCodecVersion)
            .parentNotificationMode !== "timeline_only"
        )
          throw new Error("Retired child notice requires the notification-only retirement receipt");
        const [existing] = await tx
          .select()
          .from(schema.sessionEvents)
          .where(
            and(
              eq(schema.sessionEvents.workspaceId, workspaceId),
              eq(schema.sessionEvents.sessionId, parent.id),
              eq(schema.sessionEvents.type, "system.update.settled"),
              sql`${schema.sessionEvents.payload}->>'retirementOperationId' = ${input.operationId}`,
              sql`${schema.sessionEvents.payload}->>'childTerminalEventId' = ${terminal.id}`,
            ),
          )
          .limit(1);
        if (existing) return mapEvent(existing);

        // A terminal historical retirement also supersedes this child's obsolete
        // nonterminal notices. Preserve earlier terminal answers and all unrelated
        // senders. Captured outbox retries lose atomically at their source callback.
        const nonterminalKinds = [
          "child_requires_action",
          "child_requires_action_resolved",
          "child_paused",
          "child_waiting_capacity",
          "child_progress",
        ];
        const obsoleteInput = or(
          inArray(schema.sessionSystemUpdates.kind, nonterminalKinds),
          and(
            eq(schema.sessionSystemUpdates.kind, "child_terminal_result"),
            sql`${schema.sessionSystemUpdates.payload}->>'turnId' = ${turn.id}`,
          ),
        );
        const obsoleteOutbox = or(
          inArray(schema.sessionSystemUpdateOutbox.kind, nonterminalKinds),
          and(
            eq(schema.sessionSystemUpdateOutbox.kind, "child_terminal_result"),
            sql`${schema.sessionSystemUpdateOutbox.payload}->>'turnId' = ${turn.id}`,
          ),
        );
        const supersededInputs = await tx
          .update(schema.sessionSystemUpdates)
          .set({ state: "superseded" })
          .where(
            and(
              eq(schema.sessionSystemUpdates.workspaceId, workspaceId),
              eq(schema.sessionSystemUpdates.sessionId, parent.id),
              eq(schema.sessionSystemUpdates.sourceId, child.id),
              eq(schema.sessionSystemUpdates.state, "pending"),
              obsoleteInput,
            ),
          )
          .returning({ id: schema.sessionSystemUpdates.id });
        const supersededOutbox = await tx
          .update(schema.sessionSystemUpdateOutbox)
          .set({
            status: "failed",
            lastError: "Superseded by operator retirement; see the parent timeline receipt.",
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(schema.sessionSystemUpdateOutbox.workspaceId, workspaceId),
              eq(schema.sessionSystemUpdateOutbox.sourceSessionId, child.id),
              eq(schema.sessionSystemUpdateOutbox.targetSessionId, parent.id),
              eq(schema.sessionSystemUpdateOutbox.status, "pending"),
              obsoleteOutbox,
            ),
          )
          .returning({ id: schema.sessionSystemUpdateOutbox.id });
        const now = new Date();
        const [event] = await tx
          .insert(schema.sessionEvents)
          .values(
            withLosslessContentWriteVersion(
              {
                accountId: parent.accountId,
                workspaceId,
                sessionId: parent.id,
                sequence: parent.lastSequence + 1,
                type: "system.update.settled",
                payload: {
                  notificationOnly: true,
                  reason: "operator_retirement",
                  retirementOperationId: input.operationId,
                  childSessionId: child.id,
                  childTurnId: turn.id,
                  childTerminalEventId: terminal.id,
                  supersededUpdateIds: supersededInputs.map((row) => row.id).sort(),
                  supersededOutboxIds: supersededOutbox.map((row) => row.id).sort(),
                  members: [
                    {
                      id: terminal.id,
                      kind: "child_terminal_result",
                      classification: "failure",
                      sourceId: child.id,
                      summary: "Child work was interrupted and retired without replay.",
                    },
                  ],
                },
                occurredAt: now,
              },
              "payload",
              "payloadCodecVersion",
            ),
          )
          .returning();
        if (!event) throw new Error("Retired child notice was not recorded");
        return mapEvent(event);
      }),
  );
}

export async function settleSessionWorkBeforeAttemptClaim(
  db: Database,
  workspaceId: string,
  input: FailSessionWorkBeforeAttemptClaimInput,
  retirement?: InterruptedTurnRetirementProof,
  expiredWorkerLoss?: ExpiredWorkerLoss,
  strandedBeforeCutover?: StrandedBeforeCutover,
): Promise<FailSessionWorkBeforeAttemptClaimResult> {
  return await retrySessionActivityRls(
    db,
    workspaceId,
    {
      stage: "session_lifecycle_outbox.fail_before_attempt_claim",
      eventTypes: [
        "child_terminal_result",
        "session.status.changed",
        "turn.failed",
        "user.humanInputResponse",
      ],
      maxAttempts: 3,
    },
    async (scopedDb) =>
      await scopedDb.transaction(async (tx) => {
        const baseLocks = await lockChildLifecycleOutboxWriteRowsTx(
          tx as unknown as Database,
          workspaceId,
          { sessionId: input.sessionId },
        );
        const session = baseLocks.session;
        if (session.accountId !== input.accountId) {
          throw new SessionControlInvariantError(
            `Session ${input.sessionId} does not belong to account ${input.accountId}`,
          );
        }
        if (session.status === "failed" || session.status === "cancelled") {
          if (retirement && session.status === "failed") {
            const [prior] = await tx
              .select({ id: schema.sessionEvents.id })
              .from(schema.sessionEvents)
              .where(
                and(
                  eq(schema.sessionEvents.workspaceId, workspaceId),
                  eq(schema.sessionEvents.sessionId, session.id),
                  eq(schema.sessionEvents.turnId, retirement.turnId),
                  eq(schema.sessionEvents.type, "turn.failed"),
                  sql`${schema.sessionEvents.payload}->>'code' = 'interrupted_turn_retired'`,
                  sql`${schema.sessionEvents.payload}->>'retirementOperationId' = ${retirement.operationId}`,
                  sql`${schema.sessionEvents.payload}->>'retiredVersion' = ${String(retirement.expectedVersion)}`,
                  sql`${schema.sessionEvents.payload}->>'retiredLastSequence' = ${String(retirement.expectedLastSequence)}`,
                ),
              )
              .limit(1);
            if (prior) return { action: "failed", turnId: retirement.turnId, events: [] } as const;
          }
          return { action: "terminal", turnId: null, events: [] } as const;
        }
        if (
          session.temporalWorkflowId !== null &&
          session.temporalWorkflowId !== input.workflowId
        ) {
          return { action: "stale", turnId: null, events: [] } as const;
        }
        const effectiveControl = await evaluateSessionControl(
          tx as unknown as Database,
          workspaceId,
          input.sessionId,
          { workspaceControl: baseLocks.control ?? undefined },
        );
        if (!baseLocks.workspace || (!retirement && effectiveControl.state !== "active")) {
          return { action: "stale", turnId: null, events: [] } as const;
        }
        if (
          retirement &&
          (session.activeTurnId !== retirement.turnId ||
            session.lastSequence !== retirement.expectedLastSequence)
        ) {
          return { action: "stale", turnId: null, events: [] } as const;
        }

        // The session lock serializes this check with claim. If another worker
        // committed ownership while the activity response was ambiguous, its
        // attempt is authoritative and this terminal path must no-op.
        const [liveAttempt] = await tx
          .select({ id: schema.sessionTurnAttempts.id })
          .from(schema.sessionTurnAttempts)
          .where(
            and(
              eq(schema.sessionTurnAttempts.workspaceId, workspaceId),
              eq(schema.sessionTurnAttempts.sessionId, input.sessionId),
              inArray(schema.sessionTurnAttempts.state, ["claimed", "running"]),
            ),
          )
          .limit(1);
        if (liveAttempt) {
          return { action: "stale", turnId: null, events: [] } as const;
        }

        let turn: typeof schema.sessionTurns.$inferSelect | null = null;
        if (session.activeTurnId) {
          const exactLocks = await lockSessionEventWriteRows(tx as unknown as Database, {
            workspaceId,
            controlLock: "already_locked",
            workspaceLock: "already_locked",
            turnIds: [session.activeTurnId],
          });
          turn = exactLocks.turns[0] ?? null;
          if (!turn || turn.accountId !== session.accountId || turn.sessionId !== input.sessionId) {
            // The claim failed on this same locked corrupt pointer. There is no
            // safe turn identity to settle, but retrying can never repair it;
            // fail the owning session and its session-level obligations below.
            turn = null;
          }
          if (turn && isTerminalSessionTurnStatus(turn.status as SessionTurnStatus)) {
            // Repair the corrupt session pointer without writing a second
            // terminal event onto an already-terminal logical turn.
            turn = null;
          } else if (turn && input.trigger.kind === "approval") {
            if (
              turn.status !== "requires_action" ||
              !(await isPauseResponseTriggerOf(
                tx as unknown as Database,
                workspaceId,
                input.sessionId,
                turn,
                input.trigger.triggerEventId,
              ))
            ) {
              return { action: "stale", turnId: null, events: [] } as const;
            }
          } else if (turn) {
            // An answered approval stranded before the cutover is stopped,
            // not run; its proof below rechecks it.
            if (turn.status === "requires_action" && !strandedBeforeCutover) {
              return { action: "stale", turnId: null, events: [] } as const;
            }
            if (turn.status === "waiting_capacity") {
              // A shared-core waiter of any provider (the only kind written after its cutover).
              const coreWaiter = await readSubscriptionCoreWaiterInTransaction(
                tx as unknown as Database,
                {
                  workspaceId,
                  sessionId: input.sessionId,
                },
              );

              if (coreWaiter) {
                return { action: "stale", turnId: null, events: [] } as const;
              }
            }
          }
        } else {
          if (input.trigger.kind === "approval") {
            return { action: "stale", turnId: null, events: [] } as const;
          }
          const [pendingAgentSteer] = await tx
            .select({ id: schema.sessionSystemUpdates.id })
            .from(schema.sessionSystemUpdates)
            .where(
              and(
                eq(schema.sessionSystemUpdates.workspaceId, workspaceId),
                eq(schema.sessionSystemUpdates.sessionId, input.sessionId),
                eq(schema.sessionSystemUpdates.kind, "agent_steer_instruction"),
                eq(schema.sessionSystemUpdates.state, "pending"),
              ),
            )
            .orderBy(
              desc(schema.sessionSystemUpdates.createdAt),
              desc(schema.sessionSystemUpdates.id),
            )
            .limit(1);
          const { batch: queuedBatch } = await selectQueuedSessionClaimBatch(
            tx as unknown as Database,
            session,
            pendingAgentSteer?.id ?? null,
          );
          if (queuedBatch.length > 0) {
            turn = queuedBatch.at(-1) ?? null;
            if (
              !turn ||
              turn.accountId !== session.accountId ||
              turn.sessionId !== input.sessionId ||
              turn.status !== "queued" ||
              turn.activeAttemptId !== null
            ) {
              return { action: "stale", turnId: null, events: [] } as const;
            }
          } else if (!session.compactRequested) {
            // Mirrors the claim: input held by a terminal compaction failure
            // is not runnable work unless an Agent Steer or newer input exists.
            const inputHold = pendingAgentSteer
              ? null
              : await sessionInputHoldTx(tx as unknown as Database, workspaceId, input.sessionId);
            const [pendingUpdate] = await tx
              .select({ id: schema.sessionSystemUpdates.id })
              .from(schema.sessionSystemUpdates)
              .where(
                and(
                  eq(schema.sessionSystemUpdates.workspaceId, workspaceId),
                  eq(schema.sessionSystemUpdates.sessionId, input.sessionId),
                  eq(schema.sessionSystemUpdates.state, "pending"),
                  inputHold === null
                    ? undefined
                    : systemUpdatePastHoldSql(
                        tx as unknown as Database,
                        workspaceId,
                        input.sessionId,
                        inputHold,
                      ),
                ),
              )
              .limit(1)
              .for("update");
            if (!pendingUpdate) {
              return { action: "stale", turnId: null, events: [] } as const;
            }
          }
        }

        if (retirement) {
          if (
            !turn ||
            turn.id !== retirement.turnId ||
            turn.status !== "recovering" ||
            turn.activeAttemptId !== null ||
            turn.version !== retirement.expectedVersion
          )
            return { action: "stale", turnId: null, events: [] } as const;
          const [proof] = await rawRows<{ safe: boolean }>(
            tx as unknown as Database,
            sql`
            select exists (
              select 1 from session_turn_attempts attempt
              where attempt.workspace_id = ${workspaceId}
                and attempt.session_id = ${session.id} and attempt.turn_id = ${turn.id}
                and attempt.state = 'closed' and attempt.outcome = 'interrupted_recoverable'
                and attempt.quiesced_at is not null
                and not exists (
                  select 1 from session_turn_attempts newer
                  where newer.workspace_id = attempt.workspace_id
                    and newer.session_id = attempt.session_id and newer.turn_id = attempt.turn_id
                    and newer.execution_generation > attempt.execution_generation)
            ) and not exists (
              select 1 from session_turn_attempts attempt
              where attempt.workspace_id = ${workspaceId} and attempt.session_id = ${session.id}
                and attempt.state in ('claimed', 'running')
            ) and not exists (
              select 1 from session_turn_attempts attempt
              where attempt.workspace_id = ${workspaceId} and attempt.session_id = ${session.id}
                and attempt.id in ${sessionPendingWriterAttemptIdsSql({ workspaceId, sessionId: session.id })}
                and ${sessionAttemptPendingWritersSql(sql`attempt`)}
            ) and not exists (
              select 1 from session_turns sibling
              where sibling.workspace_id = ${workspaceId} and sibling.session_id = ${session.id}
                and sibling.id <> ${turn.id}
                and sibling.status in ('queued', 'running', 'requires_action', 'recovering', 'waiting_capacity')
            ) as safe`,
          );
          if (!proof?.safe) return { action: "stale", turnId: null, events: [] } as const;
        }
        if (expiredWorkerLoss) {
          if (
            !turn ||
            turn.id !== expiredWorkerLoss.turnId ||
            turn.status !== "recovering" ||
            turn.activeAttemptId !== null ||
            turn.executionGeneration !== expiredWorkerLoss.executionGeneration
          )
            return { action: "stale", turnId: null, events: [] } as const;
          const [proof] = await rawRows<{ safe: boolean }>(
            tx as unknown as Database,
            sql`
            select exists (
              select 1 from session_turn_attempts attempt
              where attempt.workspace_id = ${workspaceId}
                and attempt.session_id = ${session.id} and attempt.turn_id = ${turn.id}
                and attempt.execution_generation = ${turn.executionGeneration}
                and attempt.state = 'closed' and attempt.outcome = 'lease_lost_recoverable'
                and attempt.closed_at < now() - make_interval(
                  secs => ${expiredWorkerLoss.windowMs / 1000}::double precision)
                and not exists (
                  select 1 from session_turn_attempts newer
                  where newer.workspace_id = attempt.workspace_id
                    and newer.session_id = attempt.session_id and newer.turn_id = attempt.turn_id
                    and newer.execution_generation > attempt.execution_generation)
            ) and not exists (
              select 1 from session_turn_attempts attempt
              where attempt.workspace_id = ${workspaceId} and attempt.session_id = ${session.id}
                and attempt.id in ${sessionPendingWriterAttemptIdsSql({ workspaceId, sessionId: session.id })}
                and ${sessionAttemptPendingWritersSql(sql`attempt`)}
            ) as safe`,
          );
          if (!proof?.safe) return { action: "stale", turnId: null, events: [] } as const;
        }
        if (strandedBeforeCutover) {
          if (
            !turn ||
            turn.id !== strandedBeforeCutover.turnId ||
            !["recovering", "waiting_capacity", "requires_action"].includes(turn.status) ||
            turn.activeAttemptId !== null ||
            turn.executionGeneration !== strandedBeforeCutover.executionGeneration
          )
            return { action: "stale", turnId: null, events: [] } as const;
          const cutoverAt = sql`${strandedBeforeCutover.cutoverAt.toISOString()}::timestamptz`;
          const [proof] = await rawRows<{ settle: boolean; writers_open: boolean }>(
            tx as unknown as Database,
            sql`
            select ${strandedBeforeCutoverSql(workspaceId, session.id, cutoverAt)}
            and (${turn.status} <> 'requires_action' or exists (
              -- Answered since its current pause (pauseResponseTrigger's rule):
              -- an answer to an earlier pause of the same turn does not count.
              select 1 from session_events answer
              where answer.workspace_id = ${workspaceId} and answer.session_id = ${session.id}
                and answer.turn_id = ${turn.id}
                and answer.type in ('user.approvalDecision', 'user.humanInputResponse')
                and answer.sequence > (
                  select paused.sequence from session_events paused
                  where paused.workspace_id = ${workspaceId} and paused.session_id = ${session.id}
                    and paused.id = ${turn.triggerEventId})
            )) as settle,
            exists (
              select 1 from session_turn_attempts attempt
              where attempt.workspace_id = ${workspaceId} and attempt.session_id = ${session.id}
                and attempt.id in ${sessionPendingWriterAttemptIdsSql({ workspaceId, sessionId: session.id })}
                and ${sessionAttemptPendingWritersSql(sql`attempt`)}
            ) as writers_open`,
          );
          if (!proof?.settle) return { action: "stale", turnId: null, events: [] } as const;
          if (proof.writers_open) {
            // The attempt still owes a writer, so the turn cannot be stopped
            // yet. Record the worker-loss expiry marker in this transaction
            // instead: it ends the cutover settlement, and every release's
            // claim stops a marked recovering turn rather than run it. A stop
            // that fails or is interrupted writes nothing and is retried.
            await tx.execute(sql`
              update session_turns set
                metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object(
                  ${WORKER_LOSS_RESUME_EXPIRED_METADATA_KEY}::text,
                  jsonb_build_object('executionGeneration', execution_generation)),
                version = version + 1, updated_at = now()
              where workspace_id = ${workspaceId} and session_id = ${session.id}
                and id = ${turn.id} and execution_generation = ${turn.executionGeneration}`);
            return { action: "stale", turnId: null, events: [] } as const;
          }
        }
        const now = new Date();
        let sequence = session.lastSequence;
        let closedToolEvents: SessionEvent[] = [];
        let cancelledHumanInputs: Array<{
          id: string;
          questions: HumanInputQuestion[];
          turnGeneration: number;
        }> = [];
        let failedSystemUpdateIds: string[] = [];
        if (turn) {
          await cancelTurnInteractionInterventionsInTransaction(tx as unknown as Database, {
            accountId: session.accountId,
            workspaceId,
            sessionId: input.sessionId,
            turnId: turn.id,
          });
          const closedTools = await closePendingSessionToolCallsInTransaction(
            tx as unknown as Database,
            {
              accountId: session.accountId,
              workspaceId,
              sessionId: input.sessionId,
              turnId: turn.id,
              reason: "turn_failed",
              sequence,
              now,
            },
          );
          sequence = closedTools.sequence;
          closedToolEvents = closedTools.events;
          cancelledHumanInputs = await tx
            .update(schema.sessionHumanInputRequests)
            .set({
              status: "cancelled",
              response: { outcome: "cancelled" },
              respondedBy: "system:turn_failed",
              respondedAt: now,
              updatedAt: now,
            })
            .where(
              and(
                eq(schema.sessionHumanInputRequests.workspaceId, workspaceId),
                eq(schema.sessionHumanInputRequests.sessionId, input.sessionId),
                eq(schema.sessionHumanInputRequests.turnId, turn.id),
                eq(schema.sessionHumanInputRequests.status, "pending"),
                eq(schema.sessionHumanInputRequests.origin, "tool_call"),
              ),
            )
            .returning({
              id: schema.sessionHumanInputRequests.id,
              questions: schema.sessionHumanInputRequests.questions,
              turnGeneration: schema.sessionHumanInputRequests.turnGeneration,
            });
          // Normal failure resolves each request for the parent. Historical
          // retirement supersedes obsolete notices in its later passive phase;
          // never create a fresh resolution input that could wake old work.
          for (const request of retirement ? [] : cancelledHumanInputs) {
            await enqueueChildRequiresActionResolvedOutboxTx(
              tx as unknown as Database,
              workspaceId,
              session,
              {
                turnId: turn.id,
                turnGeneration: request.turnGeneration,
                requestId: request.id,
                approvalId: null,
                outcome: "cancelled",
                respondedByKind: "system",
              },
            );
          }
        }
        await settleSessionMaintenanceInTransaction(tx as unknown as Database, {
          accountId: session.accountId,
          workspaceId,
          sessionId: input.sessionId,
        });
        if (!turn || retirement) {
          const failedUpdates = await tx
            .update(schema.sessionSystemUpdates)
            .set({ state: "failed" })
            .where(
              and(
                eq(schema.sessionSystemUpdates.workspaceId, workspaceId),
                eq(schema.sessionSystemUpdates.sessionId, input.sessionId),
                eq(schema.sessionSystemUpdates.state, "pending"),
              ),
            )
            .returning({
              id: schema.sessionSystemUpdates.id,
              scheduledTaskRunId: schema.sessionSystemUpdates.scheduledTaskRunId,
            });
          failedSystemUpdateIds = failedUpdates.map((update) => update.id).sort();
          if (retirement) {
            // Settle only the exact occurrences whose pending inputs were
            // retired. Dispatched is accepted source truth, not a running
            // agent status; use its canonical lifecycle capability, never a
            // broad session-wide update of dispatch history.
            const runIds = [
              ...new Set(failedUpdates.flatMap((update) => update.scheduledTaskRunId ?? [])),
            ].sort();
            for (const runId of runIds)
              await markScheduledTaskRunAuthorityRejectedInTransaction(tx as unknown as Database, {
                workspaceId,
                sessionId: session.id,
                runId,
                error: input.error,
              });
          }
        }
        if (retirement && turn) {
          await tx
            .update(schema.sessionGoals)
            .set({
              continuationSuppressedTurnId: turn.id,
              continuationObservedRevision: sql`${schema.sessionGoals.continuationWakeRevision}`,
              updatedAt: now,
            })
            .where(
              and(
                eq(schema.sessionGoals.workspaceId, workspaceId),
                eq(schema.sessionGoals.sessionId, session.id),
              ),
            );
        }
        const values = [
          ...(turn
            ? cancelledHumanInputs.map((request) => ({
                accountId: session.accountId,
                workspaceId,
                sessionId: input.sessionId,
                sequence: ++sequence,
                type: "user.humanInputResponse" as const,
                payload: {
                  requestId: request.id,
                  response: { outcome: "cancelled" as const },
                },
                turnId: turn.id,
                turnGeneration: request.turnGeneration,
                turnAttemptId: null,
                turnAssociation: "current" as const,
                occurredAt: now,
              }))
            : []),
          ...(turn
            ? [
                {
                  accountId: session.accountId,
                  workspaceId,
                  sessionId: input.sessionId,
                  sequence: ++sequence,
                  type: "turn.failed" as const,
                  payload: {
                    triggerEventId: turn.triggerEventId,
                    code: retirement
                      ? "interrupted_turn_retired"
                      : (input.failureCode ?? "pre_claim_failure"),
                    error: input.error,
                    ...(retirement
                      ? {
                          retirementOperationId: retirement.operationId,
                          retiredVersion: retirement.expectedVersion,
                          retiredLastSequence: retirement.expectedLastSequence,
                          parentNotificationMode: "timeline_only",
                          failedSystemUpdateIds,
                        }
                      : {}),
                  },
                  turnId: turn.id,
                  turnGeneration: turn.executionGeneration,
                  turnAttemptId: null,
                  turnAssociation: "current" as const,
                  occurredAt: now,
                },
              ]
            : []),
          {
            accountId: session.accountId,
            workspaceId,
            sessionId: input.sessionId,
            sequence: ++sequence,
            type: "session.status.changed" as const,
            payload: {
              status: "failed",
              code: retirement
                ? "interrupted_turn_retired"
                : (input.failureCode ?? "pre_claim_failure"),
              error: input.error,
              ...(retirement
                ? {
                    retirementOperationId: retirement.operationId,
                    retiredVersion: retirement.expectedVersion,
                    retiredLastSequence: retirement.expectedLastSequence,
                    failedSystemUpdateIds,
                  }
                : {}),
              ...(input.admissionFailure ? { admissionFailure: input.admissionFailure } : {}),
              ...(!turn ? { failedSystemUpdateIds } : {}),
            },
            turnId: turn?.id ?? null,
            turnGeneration: turn?.executionGeneration ?? null,
            turnAttemptId: null,
            turnAssociation: turn ? ("current" as const) : null,
            occurredAt: now,
          },
        ];
        const inserted = await tx
          .insert(schema.sessionEvents)
          .values(
            withLosslessContentWriteVersion(
              withBoundSessionEventPayloads(values),
              "payload",
              "payloadCodecVersion",
            ),
          )
          .returning();
        const cancelledHumanInputById = new Map(
          cancelledHumanInputs.map((request) => [request.id, request]),
        );
        for (const event of inserted) {
          if (event.type !== "user.humanInputResponse") continue;
          const payload = sessionEventPayloadRecord(event.payload, event.payloadCodecVersion);
          const requestId = typeof payload.requestId === "string" ? payload.requestId : null;
          const request = requestId ? cancelledHumanInputById.get(requestId) : null;
          if (!request || !turn) continue;
          await mirrorSessionRealtimeContextInTransaction(tx as unknown as Database, {
            accountId: session.accountId,
            workspaceId,
            sessionId: input.sessionId,
            sourceKind: "human_input_response",
            sourceId: event.id,
            turnId: turn.id,
            channel: null,
            text: renderRealtimeHumanInputResponseContext({
              requestId: request.id,
              questions: request.questions,
              response: { outcome: "cancelled" },
            }),
            payload: {
              requestId: request.id,
              outcome: "cancelled",
              sourceEventId: event.id,
            },
            now,
          });
        }
        if (turn) {
          const failedEvent = inserted.find((event) => event.type === "turn.failed");
          if (!failedEvent) {
            throw new SessionControlInvariantError(
              `Pre-claim failure for turn ${turn.id} has no terminal event`,
            );
          }
          await projectSessionRealtimeDelegationTerminalInTransaction(tx as unknown as Database, {
            accountId: session.accountId,
            workspaceId,
            sessionId: input.sessionId,
            turnId: turn.id,
            turnStatus: "failed",
            terminalEvent: {
              id: failedEvent.id,
              type: "turn.failed",
              // Operator fences and retirement reasons are human audit, not
              // new model-facing error text. Maintenance uses the existing
              // generic failure projection without rewriting prior context.
              payload: retirement
                ? { status: "failed" }
                : sessionEventPayloadRecord(failedEvent.payload, failedEvent.payloadCodecVersion),
            },
            now,
          });
          await tx
            .update(schema.sessionTurns)
            .set({
              status: "failed",
              activeAttemptId: null,
              version: turn.version + 1,
              finishedAt: now,
              updatedAt: now,
            })
            .where(
              and(
                eq(schema.sessionTurns.workspaceId, workspaceId),
                eq(schema.sessionTurns.sessionId, input.sessionId),
                eq(schema.sessionTurns.id, turn.id),
              ),
            );
          if (!retirement)
            await enqueueFailedChildOutboxForTurnTx(
              tx as unknown as Database,
              workspaceId,
              session,
              turn,
            );
        } else {
          await enqueueFailedChildOutboxWithoutTurnTx(
            tx as unknown as Database,
            workspaceId,
            session,
            sequence,
          );
        }
        await tx
          .update(schema.sessions)
          .set({
            status: "failed",
            activeTurnId: null,
            compactRequested: false,
            compactRequestTrigger: null,
            ...(retirement
              ? {
                  inputWaitTurnId: null,
                  inputWaitUntil: null,
                  inputWaitReason: null,
                  inputWaitSetAt: null,
                }
              : {}),
            queueVersion: session.queueVersion + 1,
            updatedAt: now,
          })
          .where(
            and(
              eq(schema.sessions.workspaceId, workspaceId),
              eq(schema.sessions.id, input.sessionId),
            ),
          );
        return {
          action: "failed",
          turnId: turn?.id ?? null,
          events: [...closedToolEvents, ...inserted.map(mapEvent)],
        } as const;
      }),
  );
}

/**
 * Repair the exact terminal shape written by an older worker after a
 * session-level pre-claim database failure. This is deliberately narrower than
 * Resume: it accepts only a failed session with no live turn/attempt, an exact
 * root-session `pre_claim_failure` status event with no turn association, and
 * the caller-named complete set of undelivered failed child updates durably
 * tied to that failure epoch whose frozen parent turns still carry human
 * authority. The restored updates, audit event, runnable session state, and
 * signal-with-start wake commit atomically.
 */
export async function recoverSessionWorkFailedBeforeAttemptClaim(
  db: Database,
  workspaceId: string,
  input: RecoverSessionWorkFailedBeforeAttemptClaimInput,
): Promise<RecoverSessionWorkFailedBeforeAttemptClaimResult> {
  const operationId = input.operationId.trim();
  if (!operationId || operationId.length > 200) {
    throw new Error("A bounded recovery operation id is required");
  }
  if (
    !Number.isSafeInteger(input.expectedFailureEventSequence) ||
    input.expectedFailureEventSequence <= 0 ||
    !Number.isSafeInteger(input.expectedLastSequence) ||
    input.expectedLastSequence < input.expectedFailureEventSequence
  ) {
    throw new Error("Recovery event sequence fences are invalid");
  }
  const expectedUpdateIds = [...input.failedUpdateIds].sort();
  if (
    expectedUpdateIds.length === 0 ||
    new Set(expectedUpdateIds).size !== expectedUpdateIds.length
  ) {
    throw new Error("Recovery requires a non-empty unique failed-update set");
  }
  const expectedUpdateIdsSha256 = createHash("sha256")
    .update(stableJson(expectedUpdateIds), "utf8")
    .digest("hex");

  return await retrySessionActivityRls(
    db,
    workspaceId,
    {
      stage: "session_lifecycle_outbox.recover_failed_before_attempt_claim",
      eventTypes: ["session.status.changed", "system.update.pending"],
      maxAttempts: 3,
    },
    async (scopedDb) =>
      await scopedDb.transaction(async (tx) => {
        const locks = await lockChildLifecycleOutboxWriteRowsTx(
          tx as unknown as Database,
          workspaceId,
          { sessionId: input.sessionId },
        );
        const session = locks.session;
        if (session.accountId !== input.accountId) {
          throw new SessionControlInvariantError(
            `Session ${input.sessionId} does not belong to account ${input.accountId}`,
          );
        }
        if (
          session.temporalWorkflowId !== null &&
          session.temporalWorkflowId !== input.workflowId
        ) {
          return { action: "stale", event: null } as const;
        }

        const [priorRecovery] = await rawRows<{
          id: string;
          sequence: number;
          payload: unknown;
          payload_codec_version: number | null;
          occurred_at: Date | string;
        }>(
          tx as unknown as Database,
          sql`select id, sequence, payload, payload_codec_version, occurred_at
              from session_events
              where workspace_id = ${workspaceId}
                and session_id = ${input.sessionId}
                and type = 'session.status.changed'
                and payload->>'code' = 'pre_claim_failure_recovered'
                and payload->>'recoveryOperationId' = ${operationId}
              order by sequence desc
              limit 1`,
        );
        if (priorRecovery) {
          const priorRecoveryPayload = sessionEventPayloadRecord(
            priorRecovery.payload,
            priorRecovery.payload_codec_version,
          );
          if (
            priorRecoveryPayload?.recoveredFailureEventSequence !==
              input.expectedFailureEventSequence ||
            priorRecoveryPayload.recoveredLastSequence !== input.expectedLastSequence ||
            priorRecoveryPayload.restoredUpdateCount !== expectedUpdateIds.length ||
            priorRecoveryPayload.restoredUpdateIdsSha256 !== expectedUpdateIdsSha256
          ) {
            return { action: "stale", event: null } as const;
          }
          return {
            action: "already_recovered",
            event: {
              id: priorRecovery.id,
              workspaceId,
              sessionId: input.sessionId,
              sequence: priorRecovery.sequence,
              type: "session.status.changed",
              payload: fromPostgresLosslessJson(
                priorRecovery.payload,
                priorRecovery.payload_codec_version,
              ),
              occurredAt:
                priorRecovery.occurred_at instanceof Date
                  ? priorRecovery.occurred_at.toISOString()
                  : new Date(priorRecovery.occurred_at).toISOString(),
              clientEventId: null,
              turnId: null,
              turnGeneration: null,
              turnAttemptId: null,
              turnAssociation: null,
              duplicateOfEventId: null,
              duplicateReason: null,
            },
          } as const;
        }
        if (
          session.status !== "failed" ||
          session.activeTurnId !== null ||
          session.parentSessionId !== null ||
          session.lastSequence !== input.expectedLastSequence ||
          !session.temporalWorkflowId
        ) {
          return { action: "stale", event: null } as const;
        }
        const effectiveControl = await evaluateSessionControl(
          tx as unknown as Database,
          workspaceId,
          input.sessionId,
          { workspaceControl: locks.control ?? undefined },
        );
        if (!locks.workspace || effectiveControl.state !== "active") {
          return { action: "stale", event: null } as const;
        }

        const [failureEvent] = await tx
          .select({
            sequence: schema.sessionEvents.sequence,
            payload: schema.sessionEvents.payload,
            payloadCodecVersion: schema.sessionEvents.payloadCodecVersion,
            turnId: schema.sessionEvents.turnId,
          })
          .from(schema.sessionEvents)
          .where(
            and(
              eq(schema.sessionEvents.workspaceId, workspaceId),
              eq(schema.sessionEvents.sessionId, input.sessionId),
              eq(schema.sessionEvents.type, "session.status.changed"),
            ),
          )
          .orderBy(desc(schema.sessionEvents.sequence))
          .limit(1);
        const failurePayload = failureEvent
          ? sessionEventPayloadRecord(failureEvent.payload, failureEvent.payloadCodecVersion)
          : null;
        if (
          failureEvent?.sequence !== input.expectedFailureEventSequence ||
          failurePayload?.status !== "failed" ||
          failurePayload.code !== "pre_claim_failure" ||
          failureEvent.turnId !== null
        ) {
          return { action: "stale", event: null } as const;
        }

        const [liveAttempt] = await tx
          .select({ id: schema.sessionTurnAttempts.id })
          .from(schema.sessionTurnAttempts)
          .where(
            and(
              eq(schema.sessionTurnAttempts.workspaceId, workspaceId),
              eq(schema.sessionTurnAttempts.sessionId, input.sessionId),
              inArray(schema.sessionTurnAttempts.state, ["claimed", "running"]),
            ),
          )
          .limit(1);
        const [liveTurn] = await tx
          .select({ id: schema.sessionTurns.id })
          .from(schema.sessionTurns)
          .where(
            and(
              eq(schema.sessionTurns.workspaceId, workspaceId),
              eq(schema.sessionTurns.sessionId, input.sessionId),
              inArray(schema.sessionTurns.status, [
                "queued",
                "running",
                "recovering",
                "requires_action",
                "waiting_capacity",
              ]),
            ),
          )
          .limit(1);
        if (liveAttempt || liveTurn) {
          return { action: "stale", event: null } as const;
        }

        const failedUpdates = await tx
          .select({
            id: schema.sessionSystemUpdates.id,
            kind: schema.sessionSystemUpdates.kind,
            sourceId: schema.sessionSystemUpdates.sourceId,
            dedupeKey: schema.sessionSystemUpdates.dedupeKey,
            lineage: schema.sessionSystemUpdates.lineage,
            deliveredTurnId: schema.sessionSystemUpdates.deliveredTurnId,
            deliveredHistoryItemId: schema.sessionSystemUpdates.deliveredHistoryItemId,
            deliveredAt: schema.sessionSystemUpdates.deliveredAt,
          })
          .from(schema.sessionSystemUpdates)
          .where(
            and(
              eq(schema.sessionSystemUpdates.workspaceId, workspaceId),
              eq(schema.sessionSystemUpdates.sessionId, input.sessionId),
              eq(schema.sessionSystemUpdates.state, "failed"),
            ),
          )
          .orderBy(schema.sessionSystemUpdates.id)
          .for("update");
        const actualFailedUpdateIds = failedUpdates.map((update) => update.id).sort();
        if (
          actualFailedUpdateIds.length !== expectedUpdateIds.length ||
          actualFailedUpdateIds.some((updateId, index) => updateId !== expectedUpdateIds[index])
        ) {
          return { action: "stale", event: null } as const;
        }

        const failurePayloadUpdateIdsValue = failurePayload.failedSystemUpdateIds;
        if (failurePayloadUpdateIdsValue !== undefined) {
          if (
            !Array.isArray(failurePayloadUpdateIdsValue) ||
            failurePayloadUpdateIdsValue.some((updateId) => typeof updateId !== "string")
          ) {
            return { action: "stale", event: null } as const;
          }
          const failurePayloadUpdateIds = [...failurePayloadUpdateIdsValue].sort();
          if (
            failurePayloadUpdateIds.length !== expectedUpdateIds.length ||
            failurePayloadUpdateIds.some((updateId, index) => updateId !== expectedUpdateIds[index])
          ) {
            return { action: "stale", event: null } as const;
          }
        } else {
          // Older workers did not persist the exact failed set on the status
          // event. Recover only when durable event history still proves that
          // every named row entered the pending queue after the previous
          // pre-claim failure and has no independent lifecycle settlement.
          const [previousFailure] = await rawRows<{ sequence: number }>(
            tx as unknown as Database,
            sql`select sequence
                from session_events
                where workspace_id = ${workspaceId}
                  and session_id = ${input.sessionId}
                  and type = 'session.status.changed'
                  and payload->>'code' = 'pre_claim_failure'
                  and sequence < ${input.expectedFailureEventSequence}
                order by sequence desc
                limit 1`,
          );
          const expectedUpdateValues = sql.join(
            expectedUpdateIds.map((updateId) => sql`(${updateId}::text)`),
            sql`, `,
          );
          const legacyProof = await rawRows<{
            update_id: string;
            pending_count: number;
            terminal_count: number;
          }>(
            tx as unknown as Database,
            sql`with expected(update_id) as (values ${expectedUpdateValues})
                select
                  expected.update_id,
                  count(*) filter (
                    where event.type = 'system.update.pending'
                      and event.sequence > ${previousFailure?.sequence ?? 0}
                      and event.sequence < ${input.expectedFailureEventSequence}
                      and event.payload->>'updateId' = expected.update_id
                  )::int as pending_count,
                  count(*) filter (
                    where event.type in (
                      'system.update.delivered',
                      'system.update.cancelled',
                      'system.update.superseded',
                      'system.update.settled'
                    )
                      and (
                        event.payload->>'updateId' = expected.update_id
                        or event.payload @> jsonb_build_object(
                          'updateIds', jsonb_build_array(expected.update_id)
                        )
                      )
                  )::int as terminal_count
                from expected
                left join session_events event
                  on event.workspace_id = ${workspaceId}
                 and event.session_id = ${input.sessionId}
                 and event.sequence <= ${input.expectedLastSequence}
                group by expected.update_id`,
          );
          if (
            legacyProof.length !== expectedUpdateIds.length ||
            legacyProof.some((proof) => proof.pending_count !== 1 || proof.terminal_count !== 0)
          ) {
            return { action: "stale", event: null } as const;
          }
        }

        const causalTurnIds = new Set<string>();
        const repairedAuthorities = new Map<
          string,
          NonNullable<Awaited<ReturnType<typeof sameSessionCausalAuthorityTx>>>
        >();
        for (const update of failedUpdates) {
          let causalTurnId = systemUpdateCausalHumanTurnId(update);
          const lineage =
            update.lineage && typeof update.lineage === "object" && !Array.isArray(update.lineage)
              ? (update.lineage as Record<string, unknown>)
              : null;
          if (
            update.deliveredTurnId !== null ||
            update.deliveredHistoryItemId !== null ||
            update.deliveredAt !== null
          )
            return { action: "stale", event: null } as const;
          if (isChildLifecycleSystemUpdateKind(update.kind)) {
            if (!causalTurnId || lineage?.parentSessionId !== input.sessionId) {
              return { action: "stale", event: null } as const;
            }
          } else if (update.kind === "background_command_result") {
            if (
              !update.sourceId ||
              !UUID_PATTERN.test(update.sourceId) ||
              update.dedupeKey !== `background-command-result:${update.sourceId}`
            ) {
              return { action: "stale", event: null } as const;
            }
            const authority = await backgroundCommandCausalAuthorityTx(tx as unknown as Database, {
              accountId: session.accountId,
              workspaceId,
              sessionId: input.sessionId,
              commandId: update.sourceId,
            });
            if (!authority) return { action: "stale", event: null } as const;
            repairedAuthorities.set(update.id, authority);
            causalTurnId = authority.lineage.causalTurnId;
          } else if (update.kind === "session_wait_timeout") {
            if (
              !update.sourceId ||
              !UUID_PATTERN.test(update.sourceId) ||
              update.dedupeKey !== `session-input-wait-timeout:${update.sourceId}`
            ) {
              return { action: "stale", event: null } as const;
            }
            const [timeoutProof] = await tx.execute(sql`
              select id from session_events
              where workspace_id = ${workspaceId} and session_id = ${input.sessionId}
                and type = 'session.wait.finished'
                and payload ->> 'waitTurnId' = ${update.sourceId}
                and payload ->> 'outcome' = 'timeout'
                and sequence < ${input.expectedFailureEventSequence}
              limit 1`);
            if (!timeoutProof) return { action: "stale", event: null } as const;
            const authority = await sameSessionCausalAuthorityTx(tx as unknown as Database, {
              accountId: session.accountId,
              workspaceId,
              sessionId: input.sessionId,
              turnId: update.sourceId,
            });
            if (!authority) return { action: "stale", event: null } as const;
            repairedAuthorities.set(update.id, authority);
            causalTurnId = authority.lineage.causalTurnId;
          } else return { action: "stale", event: null } as const;
          if (!causalTurnId) return { action: "stale", event: null } as const;
          causalTurnIds.add(causalTurnId);
        }
        const causalTurns = await tx
          .select({
            id: schema.sessionTurns.id,
            status: schema.sessionTurns.status,
            initiatingHumanSubjectId: schema.sessionTurns.initiatingHumanSubjectId,
          })
          .from(schema.sessionTurns)
          .where(
            and(
              eq(schema.sessionTurns.workspaceId, workspaceId),
              eq(schema.sessionTurns.sessionId, input.sessionId),
              inArray(schema.sessionTurns.id, [...causalTurnIds]),
            ),
          );
        if (
          causalTurns.length !== causalTurnIds.size ||
          causalTurns.some(
            (turn) =>
              turn.status !== "completed" ||
              !turn.initiatingHumanSubjectId ||
              !causalTurnIds.has(turn.id),
          )
        ) {
          return { action: "stale", event: null } as const;
        }

        // Only after every exact failed member and causal receipt passes do
        // we repair typed authority; message/event content is never rewritten.
        for (const update of failedUpdates) {
          const authority = repairedAuthorities.get(update.id);
          if (!authority) continue;
          await tx
            .update(schema.sessionSystemUpdates)
            .set({
              personalConnectionDelegations: authority.personalConnectionDelegations,
              mcpAccountBindings: authority.mcpAccountBindings,
              xaiProviderAccountAuthoritySnapshot: authority.xaiProviderAccountAuthoritySnapshot,
              claudeProviderAccountAuthoritySnapshot:
                authority.claudeProviderAccountAuthoritySnapshot,
              lineage: { ...update.lineage, ...authority.lineage },
            })
            .where(
              and(
                eq(schema.sessionSystemUpdates.id, update.id),
                eq(schema.sessionSystemUpdates.workspaceId, workspaceId),
                eq(schema.sessionSystemUpdates.sessionId, input.sessionId),
                eq(schema.sessionSystemUpdates.state, "failed"),
              ),
            );
        }
        const restored = await tx
          .update(schema.sessionSystemUpdates)
          .set({ state: "pending" })
          .where(
            and(
              eq(schema.sessionSystemUpdates.workspaceId, workspaceId),
              eq(schema.sessionSystemUpdates.sessionId, input.sessionId),
              eq(schema.sessionSystemUpdates.state, "failed"),
              inArray(schema.sessionSystemUpdates.id, expectedUpdateIds),
            ),
          )
          .returning({ id: schema.sessionSystemUpdates.id });
        if (restored.length !== expectedUpdateIds.length) {
          throw new SessionControlInvariantError(
            `Failed to restore the exact pre-claim update set for session ${input.sessionId}`,
          );
        }

        const now = new Date();
        const [event] = await tx
          .insert(schema.sessionEvents)
          .values(
            withLosslessContentWriteVersion(
              {
                accountId: session.accountId,
                workspaceId,
                sessionId: input.sessionId,
                sequence: session.lastSequence + 1,
                type: "session.status.changed" as const,
                payload: {
                  status: "queued",
                  code: "pre_claim_failure_recovered",
                  recoveryOperationId: operationId,
                  recoveredFailureEventSequence: input.expectedFailureEventSequence,
                  recoveredLastSequence: input.expectedLastSequence,
                  restoredUpdateCount: restored.length,
                  restoredUpdateIdsSha256: expectedUpdateIdsSha256,
                },
                occurredAt: now,
              },
              "payload",
              "payloadCodecVersion",
            ),
          )
          .returning();
        if (!event) {
          throw new SessionControlInvariantError(
            `Failed to append pre-claim recovery event for session ${input.sessionId}`,
          );
        }
        const [updatedSession] = await tx
          .update(schema.sessions)
          .set({
            status: "queued",
            queueVersion: session.queueVersion + 1,
            updatedAt: now,
          })
          .where(
            and(
              eq(schema.sessions.workspaceId, workspaceId),
              eq(schema.sessions.id, input.sessionId),
              eq(schema.sessions.status, "failed"),
              // No sessions.last_sequence predicate: that wide column is a
              // compatibility projection event appends will stop writing. The
              // session row is locked above, and the event insert just made
              // was sequenced against the event cursor, the sequence authority.
            ),
          )
          .returning({ id: schema.sessions.id });
        if (!updatedSession) {
          throw new SessionControlInvariantError(
            `Pre-claim recovery lost the session fence for ${input.sessionId}`,
          );
        }
        const workflowWakeRevision = await enqueueSessionWorkflowWakeInTransaction(
          tx as unknown as Database,
          {
            accountId: session.accountId,
            workspaceId,
            sessionId: input.sessionId,
            temporalWorkflowId: session.temporalWorkflowId,
            reason: "pre_claim_failure_recovered",
          },
        );
        return {
          action: "recovered",
          event: mapEvent(event),
          workflowWakeRevision,
          restoredUpdateIds: restored.map((update) => update.id).sort(),
        } as const;
      }),
  );
}
