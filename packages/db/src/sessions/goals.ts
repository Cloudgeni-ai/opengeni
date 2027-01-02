import {
  GOAL_CONTINUATION_FAILURE_LIMIT,
  SESSION_GOAL_PROGRESS_MAX_BYTES,
  SESSION_GOAL_RATIONALE_MAX_BYTES,
  SESSION_GOAL_SUCCESS_CRITERIA_MAX_BYTES,
  SESSION_GOAL_TEXT_MAX_BYTES,
  ScheduledTaskRunAcceptedExecution,
  type SessionEvent,
  type SessionGoal,
  SessionGoal as SessionGoalContract,
  type SessionGoalChangeKind,
  type SessionGoalCreatedBy,
  type SessionGoalMutationPolicy,
  type SessionGoalReportRequirement,
  projectGoalStoppedBySessionFailure,
  stableJson,
} from "@opengeni/contracts";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { createHash } from "node:crypto";
import * as schema from "../schema";
import { agentTaskDuties, startAgentTasksGoal, withoutAgentTasksMark } from "../agent-tasks/goal";
import {
  type Database,
  rlsContextForWorkspace,
  withRlsContext,
  withSessionActivityRlsContext,
  withSessionActivitySavepoint,
  withWorkspaceRls,
  withWorkspaceSessionActivityRls,
} from "../database";
import { withLosslessContentWriteVersion } from "../lossless-json";
import { GOAL_IDLE_BACKOFF_WAKE_REASON } from "../session-control/wakes";
import { type SessionCommandActor } from "../session-control/types";
import {
  SessionControlConflictError,
  SessionControlInvariantError,
} from "../session-control/errors";
import { assertAgentCommandAuthorityInTransaction } from "../session-control/agent-authority";
import {
  canonicalSessionCommandHash,
  reserveSessionCommandReceipt,
  updateSessionCommandReceiptResult,
} from "../session-control/command-receipts";
import { evaluateSessionControl } from "../session-control/effective-control";
import { lockSessionEventWriteRows } from "../session-control/write-lock";
import { SESSION_GOAL_SUPPRESSION_CLEARED } from "../session-goal-pacing";
import {
  GOAL_REPORT_REQUIREMENTS_KEY,
  appendGoalReportRequirements,
  goalReportRequirements,
} from "../session-goal-reports";
import { readSubscriptionCoreWaiterInTransaction } from "../subscriptions/capacity-waits";
import {
  goalMetadataForCaller,
  scheduledRunHasLimitedCredential,
  turnHasLimitedCredential,
} from "../turn-initiator";
import { enqueueChildProgressOutboxTx, lockChildLifecycleOutboxWriteRowsTx } from "./child-outbox";
import { mapEvent } from "./event-rows";
import {
  assertSessionGoalFieldBytes,
  normalizeAndAssertSessionGoalRootConstraints,
} from "./goal-snapshots";
import { sessionInputWaitStateTx } from "./input-wait-state";
import { sessionHeldByCompactionFailureTx } from "./work-peek";
import { enqueueSessionWorkflowWakeInTransaction } from "./workflow-wakes";

export type CreateSessionGoalInput = {
  accountId: string;
  workspaceId: string;
  sessionId: string;
  text: string;
  successCriteria?: string | null;
  rootConstraints?: string[];
  reportRequirements?: SessionGoalReportRequirement[];
  maxAutoContinuations?: number | null;
  mutationPolicy?: SessionGoalMutationPolicy;
  expectedObjectiveRevision?: number;
  expectedGoalId?: string;
  changeKind?: SessionGoalChangeKind;
  changeRationale?: string;
  sourceProposalId?: string;
  rollbackOfRevisionId?: string;
  createdBy: SessionGoalCreatedBy;
  /** Whether the caller's credential is limited to selected workspaces; undefined keeps the goal's. */
  limitedCredential?: boolean | undefined;
};

export async function createSessionGoal(
  db: Database,
  input: CreateSessionGoalInput,
): Promise<SessionGoal> {
  const rootConstraints = normalizeAndAssertSessionGoalRootConstraints(input.rootConstraints ?? []);
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const [row] = await scopedDb
        .insert(schema.sessionGoals)
        .values({
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          text: input.text,
          successCriteria: input.successCriteria ?? null,
          rootConstraints,
          metadata: goalMetadataForCaller(
            appendGoalReportRequirements({}, input.reportRequirements),
            input.limitedCredential,
          ),
          maxAutoContinuations: input.maxAutoContinuations ?? null,
          mutationPolicy: input.mutationPolicy ?? "preserve_intent",
          createdBy: input.createdBy,
        })
        .returning();
      if (!row) {
        throw new Error("Failed to create session goal");
      }
      return mapSessionGoal(row);
    },
  );
}

export async function getSessionGoal(
  db: Database,
  workspaceId: string,
  sessionId: string,
): Promise<SessionGoal | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select()
      .from(schema.sessionGoals)
      .where(
        and(
          eq(schema.sessionGoals.workspaceId, workspaceId),
          eq(schema.sessionGoals.sessionId, sessionId),
        ),
      )
      .limit(1);
    return row ? mapSessionGoal(row) : null;
  });
}

export type SessionGoalContinuationProjection = {
  state: "inactive" | "scheduled" | "running" | "blocked" | "invariant_broken";
  reason:
    | "goal_inactive"
    | "wake_pending"
    | "continuation_pending"
    | "human_work_pending"
    | "goal_turn_running"
    | "human_turn_running"
    | "workstream_paused"
    | "approval_required"
    | "provider_backpressure"
    | "session_cancelled"
    | "system_work_pending"
    | "held_for_input"
    | "backoff_pending"
    | "compaction_failed"
    | "missing_obligation";
  wakeRevision: number;
  observedRevision: number;
  nextAttemptAt: string | null;
  lastError: string | null;
  /** The agent's stated `wait_for_input` reason while held; null otherwise. */
  holdReason: string | null;
};

/**
 * Read the goal and its autonomy state from one repeatable Postgres snapshot.
 * The projection never infers liveness from the public session status alone:
 * goal revisions, typed internal updates/turns, capacity waiters, admission
 * control, and the workflow-wake delivery ledger each remain distinct truth.
 */
export async function getSessionGoalWithContinuation(
  db: Database,
  workspaceId: string,
  sessionId: string,
): Promise<(SessionGoal & { continuation: SessionGoalContinuationProjection }) | null> {
  const context = await rlsContextForWorkspace(db, workspaceId);
  return await withRlsContext(
    db,
    context,
    async (tx) => {
      const effectiveControl = await evaluateSessionControl(tx, workspaceId, sessionId, {
        lock: "none",
      });
      const [session] = await tx
        .select()
        .from(schema.sessions)
        .where(and(eq(schema.sessions.workspaceId, workspaceId), eq(schema.sessions.id, sessionId)))
        .limit(1);
      const [goal] = await tx
        .select()
        .from(schema.sessionGoals)
        .where(
          and(
            eq(schema.sessionGoals.workspaceId, workspaceId),
            eq(schema.sessionGoals.sessionId, sessionId),
          ),
        )
        .limit(1);
      if (!session || !goal) return null;

      const [turn] = await tx
        .select({
          id: schema.sessionTurns.id,
          status: schema.sessionTurns.status,
          source: schema.sessionTurns.source,
        })
        .from(schema.sessionTurns)
        .where(
          and(
            eq(schema.sessionTurns.workspaceId, workspaceId),
            eq(schema.sessionTurns.sessionId, sessionId),
            inArray(schema.sessionTurns.status, [
              "queued",
              "running",
              "requires_action",
              "recovering",
              "waiting_capacity",
            ]),
          ),
        )
        .orderBy(
          // The active pointer is the authoritative current execution. A Send
          // accepted while a goal turn is running can have a lower normalized
          // queue position; that future human turn must not hide the live goal
          // attempt in this projection.
          sql`case when ${schema.sessionTurns.id} = ${session.activeTurnId} then 0 else 1 end`,
          asc(schema.sessionTurns.position),
          asc(schema.sessionTurns.createdAt),
        )
        .limit(1);
      const [continuationUpdate] = await tx
        .select({ id: schema.sessionSystemUpdates.id })
        .from(schema.sessionSystemUpdates)
        .where(
          and(
            eq(schema.sessionSystemUpdates.workspaceId, workspaceId),
            eq(schema.sessionSystemUpdates.sessionId, sessionId),
            eq(schema.sessionSystemUpdates.kind, "goal_continuation"),
            eq(schema.sessionSystemUpdates.state, "pending"),
            sql`${schema.sessionSystemUpdates.payload} ->> 'goalId' = ${goal.id}`,
            sql`(
              jsonb_typeof(${schema.sessionSystemUpdates.payload} -> 'goalVersion') = 'number'
              and ${schema.sessionSystemUpdates.payload} ->> 'goalVersion' ~ '^[1-9][0-9]*$'
              and ${schema.sessionSystemUpdates.payload} ->> 'goalVersion' = ${goal.version.toString()}
            )`,
          ),
        )
        .limit(1);

      // A shared-core waiter (any provider) for the same goal fence: the
      // only kind written after that provider's cutover.
      const coreCapacityWait = await readSubscriptionCoreWaiterInTransaction(
        tx as unknown as Database,
        {
          workspaceId,
          sessionId,
        },
      );
      const capacityWait =
        coreCapacityWait &&
        coreCapacityWait.goalId === goal.id &&
        coreCapacityWait.goalVersion === goal.version
          ? { nextCheckAt: coreCapacityWait.nextCheckAt }
          : undefined;

      const [wake] = await tx
        .select({
          wakeRevision: schema.sessionWorkflowWakeOutbox.wakeRevision,
          deliveredRevision: schema.sessionWorkflowWakeOutbox.deliveredRevision,
          reason: schema.sessionWorkflowWakeOutbox.reason,
          nextAttemptAt: schema.sessionWorkflowWakeOutbox.nextAttemptAt,
          lastError: schema.sessionWorkflowWakeOutbox.lastError,
        })
        .from(schema.sessionWorkflowWakeOutbox)
        .where(
          and(
            eq(schema.sessionWorkflowWakeOutbox.workspaceId, workspaceId),
            eq(schema.sessionWorkflowWakeOutbox.sessionId, sessionId),
          ),
        )
        .limit(1);

      // The goal pill may project the session-level wait when this session also
      // has an active goal. The wait itself remains independent of goal state.
      const sessionWait = await sessionInputWaitStateTx(tx, workspaceId, sessionId, session);
      const currentWaitUntil = sessionWait.disposition === "held" ? session.inputWaitUntil : null;
      // With no turn in flight, a terminal checkpoint failure holds the input
      // that was already pending (including this goal's own continuation) until
      // something newer arrives. Say so rather than "continuing automatically".
      const heldByCompactionFailure =
        goal.status === "active" && !turn
          ? await sessionHeldByCompactionFailureTx(
              tx as unknown as Database,
              workspaceId,
              sessionId,
            )
          : false;

      const pendingWorkflowWake =
        wake !== undefined && wake.wakeRevision > wake.deliveredRevision ? wake : null;
      const base = {
        wakeRevision: goal.continuationWakeRevision,
        observedRevision: goal.continuationObservedRevision,
        nextAttemptAt:
          capacityWait?.nextCheckAt.toISOString() ??
          pendingWorkflowWake?.nextAttemptAt.toISOString() ??
          null,
        // Delivery errors belong to one still-undelivered workflow-wake
        // revision. A late duplicate failure must not make already-accepted
        // Temporal work look blocked or broken.
        lastError: pendingWorkflowWake?.lastError ?? null,
        holdReason: null,
      };
      // A chat a failure stopped shows its active goal as paused: it cannot
      // continue until someone sends a message.
      const projected = projectGoalStoppedBySessionFailure(mapSessionGoal(goal), session.status);
      let continuation: SessionGoalContinuationProjection;
      if (projected.status !== "active") {
        continuation = { state: "inactive", reason: "goal_inactive", ...base };
      } else if (effectiveControl.state !== "active") {
        continuation = {
          state: "blocked",
          reason: "workstream_paused",
          ...base,
        };
      } else if (session.status === "cancelled") {
        continuation = {
          state: "blocked",
          reason: "session_cancelled",
          ...base,
        };
      } else if (capacityWait || turn?.status === "waiting_capacity") {
        continuation = {
          state: "blocked",
          reason: "provider_backpressure",
          ...base,
        };
      } else if (turn?.status === "requires_action") {
        continuation = {
          state: "blocked",
          reason: "approval_required",
          ...base,
        };
      } else if (turn && ["user", "api"].includes(turn.source)) {
        // Human/API work is authoritative, but it is not an autonomous goal
        // continuation. A live human turn blocks continuation; queued or
        // recovering human work is scheduled. Reserve `running` exclusively
        // for a live goal-owned attempt so clients never paint false pursuit.
        continuation =
          turn.status === "running"
            ? { state: "blocked", reason: "human_turn_running", ...base }
            : { state: "scheduled", reason: "human_work_pending", ...base };
      } else if (turn?.source === "goal") {
        continuation =
          turn.status === "running"
            ? { state: "running", reason: "goal_turn_running", ...base }
            : { state: "scheduled", reason: "continuation_pending", ...base };
      } else if (turn) {
        continuation = {
          state: turn.status === "running" ? "blocked" : "scheduled",
          reason: "system_work_pending",
          ...base,
        };
      } else if (heldByCompactionFailure) {
        continuation = {
          state: "blocked",
          reason: "compaction_failed",
          ...base,
        };
      } else if (continuationUpdate) {
        continuation = {
          state: "scheduled",
          reason: "continuation_pending",
          ...base,
        };
      } else if (currentWaitUntil) {
        // The agent asked to wait for child results / external input. The
        // obligation stays armed (wake > observed) and the delayed workflow
        // wake fires at the deadline; this is a truthful blocked state, never
        // a broken invariant.
        continuation = {
          state: "blocked",
          reason: "held_for_input",
          ...base,
          nextAttemptAt: currentWaitUntil.toISOString(),
          holdReason: session.inputWaitReason ?? null,
        };
      } else if (
        goal.continuationWakeRevision > goal.continuationObservedRevision &&
        pendingWorkflowWake?.reason === GOAL_IDLE_BACKOFF_WAKE_REASON
      ) {
        // Consecutive no-input continuations are paced: the obligation stays
        // armed (wake > observed) and the delayed workflow wake fires at
        // `nextAttemptAt`. Any new input pulls that wake to now.
        continuation = {
          state: "scheduled",
          reason: "backoff_pending",
          ...base,
          nextAttemptAt: pendingWorkflowWake.nextAttemptAt.toISOString(),
        };
      } else if (goal.continuationWakeRevision > goal.continuationObservedRevision) {
        continuation = { state: "scheduled", reason: "wake_pending", ...base };
      } else if (session.status === "queued") {
        continuation = {
          state: "scheduled",
          reason: "system_work_pending",
          ...base,
        };
      } else {
        continuation = {
          state: "invariant_broken",
          reason: "missing_obligation",
          ...base,
        };
      }
      return { ...projected, continuation };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

export async function clearSessionGoal(
  db: Database,
  workspaceId: string,
  sessionId: string,
  options: { actor: "api" | "agent" } = { actor: "api" },
): Promise<{
  cleared: boolean;
  goal: SessionGoal | null;
  events: SessionEvent[];
}> {
  return await withWorkspaceSessionActivityRls(
    db,
    workspaceId,
    async (scopedDb) =>
      await scopedDb.transaction(async (tx) => {
        const locks = await lockSessionEventWriteRows(tx as unknown as Database, {
          workspaceId,
          controlLock: "share",
          sessionIds: [sessionId],
        });
        const session = locks.sessions[0];
        if (!locks.control || !locks.workspace || !session) {
          throw new Error(`Session not found: ${sessionId}`);
        }
        const [existing] = await tx
          .select()
          .from(schema.sessionGoals)
          .where(
            and(
              eq(schema.sessionGoals.workspaceId, workspaceId),
              eq(schema.sessionGoals.sessionId, sessionId),
            ),
          )
          .for("update")
          .limit(1);
        if (!existing) {
          return { cleared: false, goal: null, events: [] };
        }
        if (
          existing.status !== "completed" &&
          goalReportRequirements(existing.metadata).length > 0
        ) {
          if (options.actor === "agent") {
            throw new SessionControlConflictError(
              "An agent cannot clear pending report requirements",
            );
          }
          // Exact trusted API cancellation capability; never accepted from
          // caller JSON. Rolling writers cannot silently delete new reports.
          await tx.execute(
            sql`select set_config('opengeni.goal_report_clear_id', ${existing.id}, true)`,
          );
        }
        await tx.delete(schema.sessionGoals).where(eq(schema.sessionGoals.id, existing.id));
        const sequence = session.lastSequence + 1;
        const [event] = await tx
          .insert(schema.sessionEvents)
          .values(
            withLosslessContentWriteVersion(
              {
                accountId: session.accountId,
                workspaceId: session.workspaceId,
                sessionId,
                sequence,
                type: "goal.cleared",
                payload: {
                  goalId: existing.id,
                  text: existing.text,
                  version: existing.version,
                },
              },
              "payload",
              "payloadCodecVersion",
            ),
          )
          .returning();
        if (!event) {
          throw new Error("Failed to append goal.cleared event");
        }
        // An idle chat with a task left to work on goes on with it. Pausing stops it,
        // and clearing a paused goal doesn't start it.
        const inTx = tx as unknown as Database;
        const goesOn =
          session.status === "idle" &&
          session.activeTurnId === null &&
          (await agentTaskDuties(inTx, session)).ready
            ? await startAgentTasksGoal(inTx, session, sequence + 1, {
                answered: false,
                ...(existing.status === "paused" ? { paused: existing } : {}),
              })
            : null;
        return {
          cleared: true,
          goal: mapSessionGoal(existing),
          events: [mapEvent(event), ...(goesOn ? [goesOn] : [])],
        };
      }),
  );
}

/**
 * goal_set semantics: insert, or replace the existing goal in place. A replace
 * re-activates the goal (even when paused or completed), bumps the version,
 * and resets the continuation counters — re-stating the objective re-arms the
 * auto-continuation budget.
 */
export async function upsertSessionGoal(
  db: Database,
  input: CreateSessionGoalInput,
): Promise<{ goal: SessionGoal; replaced: boolean }> {
  const suppliedRootConstraints =
    input.rootConstraints === undefined
      ? null
      : normalizeAndAssertSessionGoalRootConstraints(input.rootConstraints);
  assertSessionGoalFieldBytes(input.text, SESSION_GOAL_TEXT_MAX_BYTES, "goal text");
  if (input.successCriteria !== null && input.successCriteria !== undefined) {
    assertSessionGoalFieldBytes(
      input.successCriteria,
      SESSION_GOAL_SUCCESS_CRITERIA_MAX_BYTES,
      "goal success criteria",
    );
  }
  if (input.changeRationale) {
    assertSessionGoalFieldBytes(
      input.changeRationale,
      SESSION_GOAL_RATIONALE_MAX_BYTES,
      "goal rationale",
    );
  }
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const [existing] = await scopedDb
        .select()
        .from(schema.sessionGoals)
        .where(
          and(
            eq(schema.sessionGoals.workspaceId, input.workspaceId),
            eq(schema.sessionGoals.sessionId, input.sessionId),
          ),
        )
        .for("update")
        .limit(1);
      if (!existing) {
        const [row] = await scopedDb
          .insert(schema.sessionGoals)
          .values({
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            sessionId: input.sessionId,
            text: input.text,
            successCriteria: input.successCriteria ?? null,
            rootConstraints: suppliedRootConstraints ?? [],
            metadata: goalMetadataForCaller(
              appendGoalReportRequirements({}, input.reportRequirements),
              input.limitedCredential,
            ),
            maxAutoContinuations: input.maxAutoContinuations ?? null,
            mutationPolicy: input.mutationPolicy ?? "preserve_intent",
            createdBy: input.createdBy,
          })
          .returning();
        if (!row) {
          throw new Error("Failed to upsert session goal");
        }
        return { goal: mapSessionGoal(row), replaced: false };
      }
      if (
        input.expectedObjectiveRevision !== undefined &&
        existing.objectiveRevision !== input.expectedObjectiveRevision
      ) {
        throw new SessionControlConflictError(
          `goal objective revision changed: expected ${input.expectedObjectiveRevision}, current ${existing.objectiveRevision}`,
        );
      }
      if (input.expectedGoalId !== undefined && existing.id !== input.expectedGoalId) {
        throw new SessionControlConflictError(
          `goal identity changed: expected ${input.expectedGoalId}, current ${existing.id}`,
        );
      }
      const rootConstraints = suppliedRootConstraints ?? existing.rootConstraints;
      if (input.sourceProposalId) {
        const [proposal] = await scopedDb
          .select()
          .from(schema.sessionGoalRevisions)
          .where(
            and(
              eq(schema.sessionGoalRevisions.workspaceId, input.workspaceId),
              eq(schema.sessionGoalRevisions.sessionId, input.sessionId),
              eq(schema.sessionGoalRevisions.id, input.sourceProposalId),
            ),
          )
          .limit(1);
        if (!proposal || proposal.disposition !== "proposed" || proposal.goalId !== existing.id) {
          throw new SessionControlConflictError("goal rewrite proposal is not applicable");
        }
        const [decision] = await scopedDb
          .select({ id: schema.sessionGoalRevisions.id })
          .from(schema.sessionGoalRevisions)
          .where(
            and(
              eq(schema.sessionGoalRevisions.workspaceId, input.workspaceId),
              eq(schema.sessionGoalRevisions.proposalId, proposal.id),
              inArray(schema.sessionGoalRevisions.disposition, ["applied", "rejected"]),
            ),
          )
          .limit(1);
        if (decision) {
          throw new SessionControlConflictError("goal rewrite proposal was already decided");
        }
        if (
          proposal.baseObjectiveRevision !== existing.objectiveRevision ||
          proposal.baseObjectiveRevision !== input.expectedObjectiveRevision
        ) {
          throw new SessionControlConflictError(
            `goal rewrite proposal is stale: based on ${proposal.baseObjectiveRevision}, current ${existing.objectiveRevision}`,
          );
        }
        if (
          proposal.text !== input.text ||
          proposal.successCriteria !== (input.successCriteria ?? null) ||
          proposal.mutationPolicy !== (input.mutationPolicy ?? existing.mutationPolicy) ||
          JSON.stringify(proposal.rootConstraints) !== JSON.stringify(rootConstraints)
        ) {
          throw new SessionControlConflictError(
            "goal rewrite proposal content changed before apply",
          );
        }
      }
      if (input.rollbackOfRevisionId) {
        const [target] = await scopedDb
          .select()
          .from(schema.sessionGoalRevisions)
          .where(
            and(
              eq(schema.sessionGoalRevisions.workspaceId, input.workspaceId),
              eq(schema.sessionGoalRevisions.sessionId, input.sessionId),
              eq(schema.sessionGoalRevisions.id, input.rollbackOfRevisionId),
              eq(schema.sessionGoalRevisions.goalId, existing.id),
              eq(schema.sessionGoalRevisions.disposition, "applied"),
            ),
          )
          .limit(1);
        if (!target) {
          throw new SessionControlConflictError("goal revision is not an applied rollback target");
        }
        if (target.resultObjectiveRevision === existing.objectiveRevision) {
          throw new SessionControlConflictError("goal revision is already current");
        }
        if (
          target.text === existing.text &&
          target.successCriteria === existing.successCriteria &&
          target.mutationPolicy === existing.mutationPolicy &&
          JSON.stringify(target.rootConstraints) === JSON.stringify(existing.rootConstraints)
        ) {
          throw new SessionControlConflictError(
            "goal rollback target matches the current objective",
          );
        }
        if (
          target.text !== input.text ||
          target.successCriteria !== (input.successCriteria ?? null) ||
          target.mutationPolicy !== (input.mutationPolicy ?? existing.mutationPolicy) ||
          JSON.stringify(target.rootConstraints) !== JSON.stringify(rootConstraints)
        ) {
          throw new SessionControlConflictError("goal rollback target content changed");
        }
      }
      if (input.changeKind) {
        await scopedDb.execute(
          sql`select set_config('opengeni.goal_change_kind', ${input.changeKind}, true)`,
        );
      }
      if (input.changeRationale) {
        await scopedDb.execute(
          sql`select set_config('opengeni.goal_change_rationale', ${input.changeRationale}, true)`,
        );
      }
      if (input.sourceProposalId) {
        await scopedDb.execute(
          sql`select set_config('opengeni.goal_change_proposal_id', ${input.sourceProposalId}, true)`,
        );
      }
      if (input.rollbackOfRevisionId) {
        await scopedDb.execute(
          sql`select set_config('opengeni.goal_change_rollback_of_revision_id', ${input.rollbackOfRevisionId}, true)`,
        );
      }
      await scopedDb.execute(
        sql`select set_config('opengeni.goal_change_actor', ${input.createdBy === "scheduled_task" ? "scheduled_task" : input.createdBy === "agent" ? "agent" : "api"}, true)`,
      );
      const [row] = await scopedDb
        .update(schema.sessionGoals)
        .set({
          status: "active",
          text: input.text,
          successCriteria: input.successCriteria ?? null,
          rootConstraints,
          metadata: goalMetadataForCaller(
            appendGoalReportRequirements(
              existing.status === "completed"
                ? {
                    ...withoutAgentTasksMark(existing.metadata),
                    [GOAL_REPORT_REQUIREMENTS_KEY]: [],
                    reportDeliveriesV1: [],
                  }
                : withoutAgentTasksMark(existing.metadata),
              input.reportRequirements,
            ),
            input.limitedCredential,
          ),
          maxAutoContinuations: input.maxAutoContinuations ?? null,
          mutationPolicy: input.mutationPolicy ?? existing.mutationPolicy,
          evidence: null,
          rationale: null,
          pausedReason: null,
          createdBy: input.createdBy,
          version: existing.version + 1,
          autoContinuations: 0,
          noProgressStreak: 0,
          lastContinuationTurnId: null,
          versionAtLastContinuation: null,
          continuationWakeRevision: existing.continuationWakeRevision + 1,
          ...SESSION_GOAL_SUPPRESSION_CLEARED,
          updatedAt: new Date(),
        })
        .where(eq(schema.sessionGoals.id, existing.id))
        .returning();
      if (!row) {
        throw new Error("Failed to upsert session goal");
      }
      return { goal: mapSessionGoal(row), replaced: true };
    },
  );
}

/**
 * Re-arm one reusable scheduled goal exactly once per admitted run. The receipt,
 * goal mutation, and timeline fact share the canonical session lock transaction,
 * so crash recovery cannot reset counters or append goal.set twice.
 */
export async function upsertScheduledSessionGoalForRun(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    runId: string;
    text: string;
    successCriteria?: string | null;
    maxAutoContinuations?: number | null;
    mutationPolicy?: SessionGoalMutationPolicy;
  },
): Promise<SessionEvent[]> {
  return await withSessionActivityRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) =>
      await withSessionActivitySavepoint(scopedDb, async (tx) => {
        const locks = await lockSessionEventWriteRows(tx, {
          workspaceId: input.workspaceId,
          controlLock: "share",
          sessionIds: [input.sessionId],
        });
        const session = locks.sessions[0];
        if (!locks.control || !locks.workspace || !session) {
          throw new Error(`Session not found: ${input.sessionId}`);
        }
        const [run] = await tx
          .select({
            sessionId: schema.scheduledTaskRuns.sessionId,
            status: schema.scheduledTaskRuns.status,
            acceptedExecutionSnapshot: schema.scheduledTaskRuns.acceptedExecutionSnapshot,
          })
          .from(schema.scheduledTaskRuns)
          .where(
            and(
              eq(schema.scheduledTaskRuns.workspaceId, input.workspaceId),
              eq(schema.scheduledTaskRuns.id, input.runId),
            ),
          )
          .for("update")
          .limit(1);
        if (!run || run.sessionId !== input.sessionId || run.status !== "queued") {
          throw new Error("scheduled reusable goal run binding changed");
        }
        const accepted = ScheduledTaskRunAcceptedExecution.parse(run.acceptedExecutionSnapshot);
        const acceptedGoal = accepted.task.agentConfig.goal ?? null;
        if (
          accepted.task.runMode !== "reusable_session" ||
          !acceptedGoal ||
          stableJson({
            text: input.text,
            successCriteria: input.successCriteria ?? null,
            maxAutoContinuations: input.maxAutoContinuations ?? null,
            mutationPolicy: input.mutationPolicy ?? null,
          }) !==
            stableJson({
              text: acceptedGoal.text,
              successCriteria: acceptedGoal.successCriteria ?? null,
              maxAutoContinuations: acceptedGoal.maxAutoContinuations ?? null,
              mutationPolicy: acceptedGoal.mutationPolicy ?? null,
            })
        ) {
          throw new Error("scheduled reusable goal differs from accepted execution");
        }
        const requestHash = createHash("sha256")
          .update(
            stableJson({
              runId: input.runId,
              sessionId: input.sessionId,
              goal: acceptedGoal,
            }),
          )
          .digest("hex");
        const inserted = await tx
          .insert(schema.sessionCommandReceipts)
          .values({
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            actorType: "service",
            actorSubjectId: "scheduler",
            action: "scheduled.goal.reset",
            targetSessionId: input.sessionId,
            operationKey: input.runId,
            canonicalRequestHash: requestHash,
            result: { runId: input.runId },
          })
          .onConflictDoNothing()
          .returning({ id: schema.sessionCommandReceipts.id });
        if (inserted.length === 0) return [];
        const result = await upsertSessionGoal(tx, {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          text: input.text,
          successCriteria: input.successCriteria ?? null,
          maxAutoContinuations: input.maxAutoContinuations ?? null,
          ...(input.mutationPolicy ? { mutationPolicy: input.mutationPolicy } : {}),
          ...(acceptedGoal.reportRequirements
            ? { reportRequirements: acceptedGoal.reportRequirements }
            : {}),
          createdBy: "scheduled_task",
          limitedCredential: scheduledRunHasLimitedCredential(accepted),
        });
        const now = new Date();
        const [event] = await tx
          .insert(schema.sessionEvents)
          .values(
            withLosslessContentWriteVersion(
              {
                accountId: input.accountId,
                workspaceId: input.workspaceId,
                sessionId: input.sessionId,
                sequence: session.lastSequence + 1,
                type: "goal.set",
                payload: {
                  goalId: result.goal.id,
                  text: result.goal.text,
                  ...(result.goal.successCriteria
                    ? { successCriteria: result.goal.successCriteria }
                    : {}),
                  version: result.goal.version,
                  actor: "scheduled_task",
                  replaced: result.replaced,
                },
                occurredAt: now,
              },
              "payload",
              "payloadCodecVersion",
            ),
          )
          .returning();
        if (!event) throw new Error("Failed to append scheduled goal.set event");
        return [mapEvent(event)];
      }),
  );
}

/**
 * Agent/API goal_set: session sequence ownership, the create-or-replace
 * mutation, and goal.set timeline fact commit together. The session-first lock
 * order matches active-turn event writes; goal_set must never hold a goal row
 * while waiting for the session sequence owner.
 */
export async function upsertSessionGoalWithEvent(
  db: Database,
  input: CreateSessionGoalInput & {
    actor: "agent" | "api";
    commandActor?: Extract<SessionCommandActor, { type: "agent_attempt" }>;
  },
): Promise<{
  goal: SessionGoal;
  replaced: boolean;
  workflowWakeRevision: number | null;
  events: SessionEvent[];
}> {
  assertSessionGoalFieldBytes(input.text, SESSION_GOAL_TEXT_MAX_BYTES, "goal text");
  if (input.successCriteria !== null && input.successCriteria !== undefined) {
    assertSessionGoalFieldBytes(
      input.successCriteria,
      SESSION_GOAL_SUCCESS_CRITERIA_MAX_BYTES,
      "goal success criteria",
    );
  }
  if (input.changeRationale) {
    assertSessionGoalFieldBytes(
      input.changeRationale,
      SESSION_GOAL_RATIONALE_MAX_BYTES,
      "goal rationale",
    );
  }
  return await withSessionActivityRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) =>
      await withSessionActivitySavepoint(scopedDb, async (tx) => {
        const locks = await lockSessionEventWriteRows(tx, {
          workspaceId: input.workspaceId,
          controlLock: "share",
          sessionIds: [input.sessionId],
        });
        const session = locks.sessions[0];
        if (!locks.control || !locks.workspace || !session) {
          throw new Error(`Session not found: ${input.sessionId}`);
        }
        if (input.actor === "agent") {
          if (input.commandActor) {
            await assertAgentCommandAuthorityInTransaction(tx, {
              workspaceId: input.workspaceId,
              actor: input.commandActor,
              targetSessionId: input.sessionId,
              action: "goal",
            });
          }
          const [existing] = await tx
            .select({
              objectiveRevision: schema.sessionGoals.objectiveRevision,
              status: schema.sessionGoals.status,
              rootConstraints: schema.sessionGoals.rootConstraints,
            })
            .from(schema.sessionGoals)
            .where(
              and(
                eq(schema.sessionGoals.workspaceId, input.workspaceId),
                eq(schema.sessionGoals.sessionId, input.sessionId),
              ),
            )
            .for("update")
            .limit(1);
          const requestedRootConstraints =
            input.rootConstraints === undefined
              ? null
              : normalizeAndAssertSessionGoalRootConstraints(input.rootConstraints);
          if (
            requestedRootConstraints !== null &&
            JSON.stringify(requestedRootConstraints) !==
              JSON.stringify(existing?.rootConstraints ?? [])
          ) {
            throw new SessionControlConflictError(
              "agent goal mutations cannot change root constraints",
            );
          }
          if (existing && existing.status !== "completed") {
            throw new SessionControlConflictError(
              `agent goal_set cannot replace a goal while it is ${existing.status} at objective revision ${existing.objectiveRevision}; use goal_update to revise it`,
            );
          }
        }
        const result = await upsertSessionGoal(tx, {
          ...input,
          ...(input.commandActor
            ? {
                limitedCredential: await turnHasLimitedCredential(
                  tx,
                  input.workspaceId,
                  input.commandActor.turnId,
                ),
              }
            : {}),
        });
        const now = new Date();
        const [event] = await tx
          .insert(schema.sessionEvents)
          .values(
            withLosslessContentWriteVersion(
              {
                accountId: session.accountId,
                workspaceId: input.workspaceId,
                sessionId: input.sessionId,
                sequence: session.lastSequence + 1,
                type: "goal.set",
                payload: {
                  goalId: result.goal.id,
                  text: result.goal.text,
                  ...(result.goal.successCriteria
                    ? { successCriteria: result.goal.successCriteria }
                    : {}),
                  rootConstraints: result.goal.rootConstraints,
                  reportRequirements: result.goal.reportRequirements,
                  version: result.goal.version,
                  objectiveRevision: result.goal.objectiveRevision,
                  mutationPolicy: result.goal.mutationPolicy,
                  actor: input.actor,
                  replaced: result.replaced,
                },
                occurredAt: now,
              },
              "payload",
              "payloadCodecVersion",
            ),
          )
          .returning();
        if (!event) throw new Error("Failed to append goal.set event");
        const effectiveControl = await evaluateSessionControl(
          tx,
          input.workspaceId,
          input.sessionId,
          { lock: "none" },
        );
        const workflowWakeRevision =
          input.actor === "api" &&
          session.status !== "cancelled" &&
          session.activeTurnId === null &&
          effectiveControl.state === "active"
            ? await enqueueSessionWorkflowWakeInTransaction(tx, {
                accountId: session.accountId,
                workspaceId: input.workspaceId,
                sessionId: input.sessionId,
                temporalWorkflowId: session.temporalWorkflowId ?? `session-${input.sessionId}`,
                reason: result.replaced ? "goal_redirected" : "goal_set",
              })
            : null;
        return { ...result, workflowWakeRevision, events: [mapEvent(event)] };
      }),
  );
}

/**
 * Agent goal_update: session sequence ownership, goal mutation, and its audit
 * event commit together. Locking the session before the goal also matches an
 * active turn's event-write order and avoids the workspace->session inversion
 * that previously self-locked root goal mutations.
 */
export async function updateSessionGoalWithEvent(
  db: Database,
  workspaceId: string,
  sessionId: string,
  input: {
    text?: string;
    successCriteria?: string | null;
    mutationPolicy?: SessionGoalMutationPolicy;
    /** @deprecated A semantic rewrite never counts as progress; use goal_progress. */
    progressNote?: string;
    changeKind?: SessionGoalChangeKind;
    rationale?: string;
    expectedObjectiveRevision?: number;
    actor: "agent" | "api";
    command?: {
      accountId: string;
      actor: Extract<SessionCommandActor, { type: "agent_attempt" }>;
      operationKey: string;
    };
  },
): Promise<{
  goal: SessionGoal;
  events: SessionEvent[];
  operationId: string | null;
  replay: boolean;
  /** `unchanged`: the requested content already is the goal; nothing was written. */
  outcome: "applied" | "proposed" | "unchanged";
  proposalId: string | null;
}> {
  if (input.text !== undefined) {
    assertSessionGoalFieldBytes(input.text, SESSION_GOAL_TEXT_MAX_BYTES, "goal text");
  }
  if (input.successCriteria !== null && input.successCriteria !== undefined) {
    assertSessionGoalFieldBytes(
      input.successCriteria,
      SESSION_GOAL_SUCCESS_CRITERIA_MAX_BYTES,
      "goal success criteria",
    );
  }
  if (input.rationale) {
    assertSessionGoalFieldBytes(
      input.rationale,
      SESSION_GOAL_RATIONALE_MAX_BYTES,
      "goal rationale",
    );
  }
  if (input.progressNote) {
    assertSessionGoalFieldBytes(
      input.progressNote,
      SESSION_GOAL_PROGRESS_MAX_BYTES,
      "goal progress note",
    );
  }
  return await withWorkspaceSessionActivityRls(db, workspaceId, async (scopedDb) =>
    withSessionActivitySavepoint(scopedDb, async (tx) => {
      const locks = await lockSessionEventWriteRows(tx, {
        workspaceId,
        controlLock: "share",
        sessionIds: [sessionId],
      });
      const session = locks.sessions[0];
      if (!locks.control || !locks.workspace || !session) {
        throw new Error(`Session not found: ${sessionId}`);
      }

      const reserved = input.command
        ? await reserveSessionCommandReceipt(tx, {
            accountId: input.command.accountId,
            workspaceId,
            actor: input.command.actor,
            action: "goal.update",
            targetSessionId: sessionId,
            targetTurnId: null,
            operationKey: input.command.operationKey,
            canonicalRequestHash: canonicalSessionCommandHash({
              text: input.text ?? null,
              successCriteria: input.successCriteria ?? null,
              mutationPolicy: input.mutationPolicy ?? null,
              progressNote: input.progressNote ?? null,
              changeKind: input.changeKind ?? null,
              rationale: input.rationale ?? null,
              expectedObjectiveRevision: input.expectedObjectiveRevision ?? null,
            }),
            identityScope: "target_operation",
          })
        : null;
      if (reserved?.replay) {
        const parsed = SessionGoalContract.safeParse(reserved.receipt.result.goal);
        const goalVersion = reserved.receipt.result.goalVersion;
        const eventId = reserved.receipt.result.eventId;
        const outcome = reserved.receipt.result.outcome;
        // An unchanged update wrote no event, so its receipt holds none.
        if (
          !parsed.success ||
          !Number.isSafeInteger(goalVersion) ||
          parsed.data.version !== goalVersion ||
          (outcome === "unchanged" ? eventId !== null : typeof eventId !== "string")
        ) {
          throw new SessionControlInvariantError(
            `Goal update receipt ${reserved.receipt.id} has no valid committed result`,
          );
        }
        return {
          goal: parsed.data,
          events: [],
          operationId: reserved.receipt.id,
          replay: true,
          outcome: outcome === "proposed" || outcome === "unchanged" ? outcome : "applied",
          proposalId:
            typeof reserved.receipt.result.proposalId === "string"
              ? reserved.receipt.result.proposalId
              : null,
        };
      }

      if (input.command) {
        await assertAgentCommandAuthorityInTransaction(tx, {
          workspaceId,
          actor: input.command.actor,
          targetSessionId: sessionId,
          action: "goal",
        });
      }
      const [existing] = await tx
        .select()
        .from(schema.sessionGoals)
        .where(
          and(
            eq(schema.sessionGoals.workspaceId, workspaceId),
            eq(schema.sessionGoals.sessionId, sessionId),
          ),
        )
        .for("update")
        .limit(1);
      if (!existing) {
        throw new Error("this session has no goal; use goal_set first");
      }
      if (existing.status === "completed") {
        throw new Error("session goal is completed; use goal_set to start a new goal");
      }
      const contentSupplied =
        input.text !== undefined ||
        input.successCriteria !== undefined ||
        input.mutationPolicy !== undefined;
      if (
        input.actor === "agent" &&
        contentSupplied &&
        (!input.changeKind ||
          !input.rationale?.trim() ||
          input.expectedObjectiveRevision === undefined)
      ) {
        throw new Error(
          "agent goal_update requires changeKind, rationale, and expectedObjectiveRevision for every semantic rewrite",
        );
      }
      const changeKind = input.changeKind ?? "replacement";
      const rationale = input.rationale?.trim() || "Direct goal revision";
      const expectedObjectiveRevision =
        input.expectedObjectiveRevision ?? existing.objectiveRevision;
      if (existing.objectiveRevision !== expectedObjectiveRevision) {
        throw new SessionControlConflictError(
          `goal objective revision changed: expected ${expectedObjectiveRevision}, current ${existing.objectiveRevision}`,
        );
      }
      const nextText = input.text ?? existing.text;
      const nextSuccessCriteria =
        input.successCriteria !== undefined ? input.successCriteria : existing.successCriteria;
      const nextMutationPolicy = input.mutationPolicy ?? existing.mutationPolicy;
      // The objective revision counts semantic changes, and the revision
      // trigger refuses to advance it for content that did not change. Content
      // equal to the current goal is therefore not a rewrite at all.
      const semanticChange =
        nextText !== existing.text ||
        nextSuccessCriteria !== existing.successCriteria ||
        nextMutationPolicy !== existing.mutationPolicy;
      if (!semanticChange && contentSupplied && !input.progressNote) {
        const goal = mapSessionGoal(existing);
        if (reserved) {
          await updateSessionCommandReceiptResult(tx, reserved.receipt.id, {
            result: { goal, goalVersion: goal.version, eventId: null, outcome: "unchanged" },
          });
        }
        return {
          goal,
          events: [],
          operationId: reserved?.receipt.id ?? null,
          replay: false,
          outcome: "unchanged",
          proposalId: null,
        };
      }
      if (!semanticChange) {
        if (!input.progressNote) {
          throw new Error("goal_update requires semantic content or a progress note");
        }
        const goal = mapSessionGoal(existing);
        const now = new Date();
        const [event] = await tx
          .insert(schema.sessionEvents)
          .values(
            withLosslessContentWriteVersion(
              {
                accountId: session.accountId,
                workspaceId,
                sessionId,
                turnId: input.command?.actor.turnId ?? null,
                turnGeneration: input.command?.actor.executionGeneration ?? null,
                turnAttemptId: input.command?.actor.attemptId ?? null,
                turnAssociation: input.command ? "current" : null,
                sequence: session.lastSequence + 1,
                type: "goal.progress",
                payload: {
                  goalId: goal.id,
                  objectiveRevision: goal.objectiveRevision,
                  progressNote: input.progressNote,
                  actor: input.actor,
                  compatibilitySource: "goal.update",
                },
                occurredAt: now,
              },
              "payload",
              "payloadCodecVersion",
            ),
          )
          .returning();
        if (!event) throw new Error("Failed to append compatibility goal.progress event");
        if (reserved) {
          await updateSessionCommandReceiptResult(tx, reserved.receipt.id, {
            result: {
              goal,
              goalVersion: goal.version,
              eventId: event.id,
              outcome: "applied",
            },
          });
        }
        return {
          goal,
          events: [mapEvent(event)],
          operationId: reserved?.receipt.id ?? null,
          replay: false,
          outcome: "applied",
          proposalId: null,
        };
      }
      const shouldApply = input.actor === "api" || existing.mutationPolicy !== "review_changes";
      if (!shouldApply) {
        const [proposal] = await tx
          .insert(schema.sessionGoalRevisions)
          .values({
            accountId: session.accountId,
            workspaceId,
            sessionId,
            goalId: existing.id,
            disposition: "proposed",
            changeKind,
            baseObjectiveRevision: existing.objectiveRevision,
            resultObjectiveRevision: null,
            text: nextText,
            successCriteria: nextSuccessCriteria,
            rootConstraints: existing.rootConstraints,
            mutationPolicy: nextMutationPolicy,
            rationale,
            actor: input.actor,
            actorTurnId: input.command?.actor.turnId ?? null,
            actorAttemptId: input.command?.actor.attemptId ?? null,
          })
          .returning({ id: schema.sessionGoalRevisions.id });
        if (!proposal) throw new Error("Failed to persist goal rewrite proposal");
        const now = new Date();
        const [event] = await tx
          .insert(schema.sessionEvents)
          .values(
            withLosslessContentWriteVersion(
              {
                accountId: session.accountId,
                workspaceId,
                sessionId,
                turnId: input.command?.actor.turnId ?? null,
                turnGeneration: input.command?.actor.executionGeneration ?? null,
                turnAttemptId: input.command?.actor.attemptId ?? null,
                turnAssociation: input.command ? "current" : null,
                sequence: session.lastSequence + 1,
                type: "goal.rewrite.proposed",
                payload: {
                  goalId: existing.id,
                  proposalId: proposal.id,
                  baseObjectiveRevision: existing.objectiveRevision,
                  changeKind,
                  rationale,
                  actor: input.actor,
                },
                occurredAt: now,
              },
              "payload",
              "payloadCodecVersion",
            ),
          )
          .returning();
        if (!event) throw new Error("Failed to append goal.rewrite.proposed event");
        const goal = mapSessionGoal(existing);
        if (reserved) {
          await updateSessionCommandReceiptResult(tx, reserved.receipt.id, {
            result: {
              goal,
              goalVersion: goal.version,
              eventId: event.id,
              outcome: "proposed",
              proposalId: proposal.id,
            },
          });
        }
        return {
          goal,
          events: [mapEvent(event)],
          operationId: reserved?.receipt.id ?? null,
          replay: false,
          outcome: "proposed",
          proposalId: proposal.id,
        };
      }

      await tx.execute(sql`select set_config('opengeni.goal_change_kind', ${changeKind}, true)`);
      await tx.execute(
        sql`select set_config('opengeni.goal_change_rationale', ${rationale}, true)`,
      );
      await tx.execute(sql`select set_config('opengeni.goal_change_actor', ${input.actor}, true)`);
      if (input.command) {
        await tx.execute(
          sql`select set_config('opengeni.goal_change_turn_id', ${input.command.actor.turnId}, true)`,
        );
        await tx.execute(
          sql`select set_config('opengeni.goal_change_attempt_id', ${input.command.actor.attemptId}, true)`,
        );
      }
      const limitedCaller =
        input.command !== undefined &&
        (await turnHasLimitedCredential(tx, workspaceId, input.command.actor.turnId));
      const [updated] = await tx
        .update(schema.sessionGoals)
        .set({
          ...(input.text !== undefined ? { text: input.text } : {}),
          ...(input.successCriteria !== undefined
            ? { successCriteria: input.successCriteria }
            : {}),
          ...(input.mutationPolicy !== undefined ? { mutationPolicy: input.mutationPolicy } : {}),
          metadata: goalMetadataForCaller(
            withoutAgentTasksMark(existing.metadata),
            limitedCaller || undefined,
          ),
          version: existing.version + 1,
          objectiveRevision: existing.objectiveRevision + 1,
          ...SESSION_GOAL_SUPPRESSION_CLEARED,
          updatedAt: new Date(),
        })
        .where(eq(schema.sessionGoals.id, existing.id))
        .returning();
      if (!updated) throw new Error(`Session goal not found: ${sessionId}`);
      const goal = mapSessionGoal(updated);
      const now = new Date();
      const [event] = await tx
        .insert(schema.sessionEvents)
        .values(
          withLosslessContentWriteVersion(
            {
              accountId: session.accountId,
              workspaceId,
              sessionId,
              turnId: input.command?.actor.turnId ?? null,
              turnGeneration: input.command?.actor.executionGeneration ?? null,
              turnAttemptId: input.command?.actor.attemptId ?? null,
              turnAssociation: input.command ? "current" : null,
              sequence: session.lastSequence + 1,
              type: "goal.updated",
              payload: {
                goalId: goal.id,
                text: goal.text,
                ...(goal.successCriteria ? { successCriteria: goal.successCriteria } : {}),
                rootConstraints: goal.rootConstraints,
                ...(input.progressNote ? { progressNote: input.progressNote } : {}),
                version: goal.version,
                objectiveRevision: goal.objectiveRevision,
                changeKind,
                rationale,
                actor: input.actor,
              },
              occurredAt: now,
            },
            "payload",
            "payloadCodecVersion",
          ),
        )
        .returning();
      if (!event) throw new Error("Failed to append goal.updated event");
      if (reserved) {
        await updateSessionCommandReceiptResult(tx, reserved.receipt.id, {
          result: {
            goal,
            goalVersion: goal.version,
            eventId: event.id,
            outcome: "applied",
          },
        });
      }
      return {
        goal,
        events: [mapEvent(event)],
        operationId: reserved?.receipt.id ?? null,
        replay: false,
        outcome: "applied",
        proposalId: null,
      };
    }),
  );
}

/**
 * Record execution progress without changing goal semantics or either goal
 * revision. The attempt-fenced operation receipt makes a recovered tool call
 * converge on the original event instead of manufacturing progress twice.
 */
export async function recordSessionGoalProgressWithEvent(
  db: Database,
  workspaceId: string,
  sessionId: string,
  input: {
    progressNote: string;
    reportRequirements?: SessionGoalReportRequirement[];
    command: {
      accountId: string;
      actor: Extract<SessionCommandActor, { type: "agent_attempt" }>;
      operationKey: string;
    };
  },
): Promise<{
  goal: SessionGoal;
  events: SessionEvent[];
  operationId: string;
  replay: boolean;
}> {
  assertSessionGoalFieldBytes(
    input.progressNote,
    SESSION_GOAL_PROGRESS_MAX_BYTES,
    "goal progress note",
  );
  return await withWorkspaceSessionActivityRls(db, workspaceId, async (scopedDb) =>
    withSessionActivitySavepoint(scopedDb, async (tx) => {
      // Child-lifecycle prefix: the parent session is held with the child so
      // the child_progress notice can be enqueued in this same commit.
      const locks = await lockChildLifecycleOutboxWriteRowsTx(tx, workspaceId, {
        sessionId,
        parentLock: "identity",
      });
      const session = locks.session;
      if (!locks.control || !locks.workspace || !session) {
        throw new Error(`Session not found: ${sessionId}`);
      }
      const reserved = await reserveSessionCommandReceipt(tx, {
        accountId: input.command.accountId,
        workspaceId,
        actor: input.command.actor,
        action: "goal.progress",
        targetSessionId: sessionId,
        targetTurnId: null,
        operationKey: input.command.operationKey,
        canonicalRequestHash: canonicalSessionCommandHash({
          progressNote: input.progressNote,
          ...(input.reportRequirements !== undefined
            ? { reportRequirements: input.reportRequirements }
            : {}),
        }),
        identityScope: "target_operation",
      });
      if (reserved.replay) {
        const parsed = SessionGoalContract.safeParse(reserved.receipt.result.goal);
        if (!parsed.success) {
          throw new SessionControlInvariantError(
            `Goal progress receipt ${reserved.receipt.id} has no valid committed result`,
          );
        }
        return {
          goal: parsed.data,
          events: [],
          operationId: reserved.receipt.id,
          replay: true,
        };
      }
      await assertAgentCommandAuthorityInTransaction(tx, {
        workspaceId,
        actor: input.command.actor,
        targetSessionId: sessionId,
        action: "goal",
      });
      const [existing] = await tx
        .select()
        .from(schema.sessionGoals)
        .where(
          and(
            eq(schema.sessionGoals.workspaceId, workspaceId),
            eq(schema.sessionGoals.sessionId, sessionId),
          ),
        )
        .for("update")
        .limit(1);
      if (!existing) throw new Error("this session has no goal; use goal_set first");
      if (existing.status !== "active") {
        throw new Error("session goal is not active; progress cannot be recorded");
      }
      const metadata = appendGoalReportRequirements(existing.metadata, input.reportRequirements);
      if (input.reportRequirements !== undefined) {
        await tx
          .update(schema.sessionGoals)
          .set({ metadata })
          .where(eq(schema.sessionGoals.id, existing.id));
      }
      const goal = mapSessionGoal({ ...existing, metadata });
      const now = new Date();
      const [event] = await tx
        .insert(schema.sessionEvents)
        .values(
          withLosslessContentWriteVersion(
            {
              accountId: session.accountId,
              workspaceId,
              sessionId,
              turnId: input.command.actor.turnId,
              turnGeneration: input.command.actor.executionGeneration,
              turnAttemptId: input.command.actor.attemptId,
              turnAssociation: "current",
              sequence: session.lastSequence + 1,
              type: "goal.progress",
              payload: {
                goalId: goal.id,
                objectiveRevision: goal.objectiveRevision,
                progressNote: input.progressNote,
                ...(input.reportRequirements !== undefined
                  ? { reportRequirements: input.reportRequirements }
                  : {}),
                actor: "agent",
              },
              occurredAt: now,
            },
            "payload",
            "payloadCodecVersion",
          ),
        )
        .returning();
      if (!event) throw new Error("Failed to append goal.progress event");
      await enqueueChildProgressOutboxTx(tx, workspaceId, session, {
        goalId: goal.id,
        objectiveRevision: goal.objectiveRevision,
        operationId: reserved.receipt.id,
        progressNote: input.progressNote,
      });
      await updateSessionCommandReceiptResult(tx, reserved.receipt.id, {
        result: { goal, eventId: event.id },
      });
      return {
        goal,
        events: [mapEvent(event)],
        operationId: reserved.receipt.id,
        replay: false,
      };
    }),
  );
}

/**
 * Finished turns the failure backstop reads back to find the run, so a few
 * interleaved `wait` turns (capacity, a lease) do not hide it.
 */
export const GOAL_CONTINUATION_FAILURE_LOOKBACK = 4 * GOAL_CONTINUATION_FAILURE_LIMIT;

export function mapSessionGoal(row: typeof schema.sessionGoals.$inferSelect): SessionGoal {
  return {
    id: row.id,
    accountId: row.accountId,
    workspaceId: row.workspaceId,
    sessionId: row.sessionId,
    status: row.status as SessionGoal["status"],
    text: row.text,
    successCriteria: row.successCriteria,
    rootConstraints: row.rootConstraints,
    reportRequirements: goalReportRequirements(row.metadata),
    evidence: row.evidence,
    rationale: row.rationale,
    pausedReason: row.pausedReason,
    createdBy: row.createdBy as SessionGoal["createdBy"],
    version: row.version,
    objectiveRevision: row.objectiveRevision,
    mutationPolicy: row.mutationPolicy,
    autoContinuations: row.autoContinuations,
    noProgressStreak: row.noProgressStreak,
    maxAutoContinuations: row.maxAutoContinuations,
    metadata: row.metadata,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}
