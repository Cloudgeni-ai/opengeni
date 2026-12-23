import {
  type HumanInputQuestion,
  type SessionEvent,
  type SessionTurnStatus,
} from "@opengeni/contracts";
import { and, desc, eq, inArray, or, sql } from "drizzle-orm";
import * as schema from "../schema";
import { cancelTurnInteractionInterventionsInTransaction } from "../browser-auth/interventions";
import { settleSessionMaintenanceInTransaction } from "../browser-auth/maintenance-settlement";
import { type Database, rawRows, retrySessionActivityRls } from "../database";
import { runnableQueuedTurnExists } from "../machine-owner-wait";
import { withLosslessContentWriteVersion } from "../lossless-json";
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
import { UPDATE_ADMISSION_REFUSED_REASON } from "../session-meaningful-events";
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
  enqueueChildRequiresActionResolvedOutboxTx,
  enqueueFailedChildOutboxForTurnTx,
  enqueueFailedChildOutboxWithoutTurnTx,
  lockChildLifecycleOutboxWriteRowsTx,
} from "./child-outbox";
import { mapEvent } from "./event-rows";
import {
  type SessionWorkTrigger,
  automationNamesForUpdatesInTransaction,
  internalUpdateEventMember,
  selectQueuedSessionClaimBatch,
} from "./system-update-batches";
import { isPauseResponseTriggerOf, sessionEventPayloadRecord } from "./turn-metadata";
import { isTerminalSessionTurnStatus } from "./turn-settlement";
import type { RefusedSystemUpdate } from "./update-refusal";
import { pendingSystemUpdateWakeClassesTx } from "./work-peek";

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
  /** The one pending update the failed claim was admitting, when it could
   * say. Only that update is dropped; everything else runs as before. */
  refusedUpdate?: RefusedSystemUpdate;
};

export type FailSessionWorkBeforeAttemptClaimResult =
  | { action: "failed"; turnId: string | null; events: SessionEvent[] }
  /** One pending update was dropped; the chat claims its remaining work. */
  | { action: "refused"; turnId: null; events: SessionEvent[] }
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

/**
 * Drop the one pending update whose claim was refused for good, with a visible
 * timeline event. The caller holds the session lock every claim takes, so two
 * settlements of the same refusal, or a claim that already delivered it, find
 * it no longer pending and change nothing (null).
 *
 * `failsSession`: a refused goal continuation with nothing else to run. The
 * workflow would write the same continuation again at the next idle boundary,
 * so the chat fails instead of looping.
 */
async function refusePendingUpdateTx(
  tx: Database,
  session: typeof schema.sessions.$inferSelect & { lastSequence: number },
  input: { refusedUpdate: RefusedSystemUpdate; errorClass?: string },
): Promise<{ event: SessionEvent; failsSession: boolean } | null> {
  const [refused] = await tx
    .update(schema.sessionSystemUpdates)
    .set({ state: "failed" })
    .where(
      and(
        eq(schema.sessionSystemUpdates.workspaceId, session.workspaceId),
        eq(schema.sessionSystemUpdates.sessionId, session.id),
        eq(schema.sessionSystemUpdates.id, input.refusedUpdate.id),
        eq(schema.sessionSystemUpdates.state, "pending"),
      ),
    )
    .returning();
  if (!refused) return null;
  const automationNames = await automationNamesForUpdatesInTransaction(tx, session.workspaceId, [
    refused,
  ]);
  const [event] = await tx
    .insert(schema.sessionEvents)
    .values(
      withLosslessContentWriteVersion(
        withBoundSessionEventPayloads([
          {
            accountId: session.accountId,
            workspaceId: session.workspaceId,
            sessionId: session.id,
            sequence: session.lastSequence + 1,
            type: "system.update.cancelled" as const,
            payload: {
              updateIds: [refused.id],
              count: 1,
              reason: UPDATE_ADMISSION_REFUSED_REASON,
              ...(input.errorClass ? { errorClass: input.errorClass } : {}),
              members: [internalUpdateEventMember(refused, automationNames)],
            },
            occurredAt: new Date(),
          },
        ]),
        "payload",
        "payloadCodecVersion",
      ),
    )
    .returning();
  if (!event) throw new SessionControlInvariantError("Refused update has no timeline event");
  let failsSession = false;
  if (refused.kind === "goal_continuation" && !session.activeTurnId) {
    const queued = await runnableQueuedTurnExists(tx, {
      accountId: session.accountId,
      workspaceId: session.workspaceId,
      sessionId: session.id,
    });
    const remaining = await pendingSystemUpdateWakeClassesTx(tx, session.workspaceId, session.id, {
      hold: await sessionInputHoldTx(tx, session.workspaceId, session.id),
    });
    failsSession = !queued && !remaining.immediate && !remaining.deferred;
  }
  return { event: mapEvent(event), failsSession };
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
        // A failed chat can still be asked to run by the updates it holds, so
        // a named refusal is settled there too; it never fails a chat again.
        const refusalOnFailedSession =
          session.status === "failed" && !!input.refusedUpdate && !retirement;
        if (
          (session.status === "failed" && !refusalOnFailedSession) ||
          session.status === "cancelled"
        ) {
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

        let failedSystemUpdateIds: string[] = [];
        let refusalEvents: SessionEvent[] = [];
        if (input.refusedUpdate && !retirement) {
          const refusal = await refusePendingUpdateTx(tx as unknown as Database, session, {
            refusedUpdate: input.refusedUpdate,
            ...(input.admissionFailure?.errorClass
              ? { errorClass: input.admissionFailure.errorClass }
              : {}),
          });
          if (!refusal) return { action: "stale", turnId: null, events: [] } as const;
          if (!refusal.failsSession || refusalOnFailedSession) {
            return { action: "refused", turnId: null, events: [refusal.event] } as const;
          }
          failedSystemUpdateIds = [input.refusedUpdate.id];
          session.lastSequence = refusal.event.sequence;
          refusalEvents = [refusal.event];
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
          } else if (!session.compactRequested && failedSystemUpdateIds.length === 0) {
            // Mirrors the claim: held input is not runnable work unless
            // something past the hold exists.
            const inputHold = await sessionInputHoldTx(
              tx as unknown as Database,
              workspaceId,
              input.sessionId,
            );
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
        // The claim could not say which update it was admitting, so none is
        // dropped: they stay pending and ride with the next newer input.
        if (retirement) {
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
          events: [...refusalEvents, ...closedToolEvents, ...inserted.map(mapEvent)],
        } as const;
      }),
  );
}
