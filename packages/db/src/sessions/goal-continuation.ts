import {
  CODEX_CREDENTIAL_POLICY_SNAPSHOT_METADATA_KEY,
  ClaudeProviderAccountAuthoritySnapshotV1,
  type GoalAdmissionPausedReason,
  LIMITED_CREDENTIAL_CONTEXT_KEY,
  type LatencyMode,
  type ReasoningEffort,
  type SandboxBackend,
  type SessionEvent,
  type SessionGoal,
  type SessionSystemUpdate,
  type ToolRef,
  type TurnExecutionPolicyV1,
  XaiProviderAccountAuthoritySnapshotV1,
  readCodexCredentialPolicySnapshotV1,
  turnFailureResetsAt,
} from "@opengeni/contracts";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import * as schema from "../schema";
import { endAgentTasksGoal, isAgentTasksGoal } from "../agent-tasks/goal";
import { sharedPoolSubscriptionAuthoritySnapshotsInTransaction } from "../accepted-subscription-authority";
import {
  type Database,
  withSessionActivityRlsContext,
  withSessionActivitySavepoint,
  withWorkspaceRls,
} from "../database";
import { LOSSLESS_CONTENT_CODEC_VERSION, withLosslessContentWriteVersion } from "../lossless-json";
import { notWaitingForMachineOwnerSql, sessionMachineOwnerSubject } from "../machine-owner-wait";
import { parseAcceptedMcpAccountBindings } from "../mcp-account-bindings";
import {
  GOAL_IDLE_BACKOFF_WAKE_REASON,
  registerInternalUpdateWakeInTransaction,
} from "../session-control/wakes";
import { evaluateSessionControl } from "../session-control/effective-control";
import { lockSessionEventWriteRows } from "../session-control/write-lock";
import { SESSION_GOAL_CAP_PAUSED_REASON } from "../session-goal-pacing";
import { sessionInputHoldTx } from "../session-input-hold";
import { parsedPersonalConnectionDelegations } from "../session-turn-mapping";
import { copySubscriptionAuthorityCompatInTransaction } from "../subscription-core-acceptance-authority";
import { readSubscriptionCoreWaiterInTransaction } from "../subscriptions/capacity-waits";
import { transactionNow } from "../transaction-clock";
import { sentWithLimitedCredentialContext } from "../turn-initiator";
import { keepResultReportedTx } from "./child-outbox";
import { mapEvent } from "./event-rows";
import { mapSessionGoal } from "./goals";
import { MAX_INTERNAL_UPDATE_BYTES, internalUpdateEventMember } from "./system-update-batches";
import { mapSessionSystemUpdate } from "./system-updates";
import { pendingSystemUpdateWakeClassesTx } from "./work-peek";
import { enqueueSessionWorkflowWakeInTransaction } from "./workflow-wakes";

export type GoalContinuationDecision =
  | { decision: "none" }
  | { decision: "queue" }
  | {
      decision: "paused";
      reason: "max_auto_continuations" | "limits" | GoalAdmissionPausedReason;
      goal: SessionGoal;
    }
  | {
      decision: "continue";
      goal: SessionGoal;
      autoContinuation: number;
      cap: number | null;
    };

async function turnHasFailureCodeTx(
  tx: Database,
  workspaceId: string,
  sessionId: string,
  turnId: string,
  code: string,
): Promise<boolean> {
  const [failure] = await tx
    .select({ id: schema.sessionEvents.id })
    .from(schema.sessionEvents)
    .where(
      and(
        eq(schema.sessionEvents.workspaceId, workspaceId),
        eq(schema.sessionEvents.sessionId, sessionId),
        eq(schema.sessionEvents.turnId, turnId),
        eq(schema.sessionEvents.type, "turn.failed"),
        sql`${schema.sessionEvents.payload} ->> 'code' = ${code}`,
      ),
    )
    .limit(1);
  return Boolean(failure);
}

/** Longest a failed continuation's `resetsAt` may defer the goal's next wake. */
const GOAL_FAILURE_RESET_MAX_DEFER_MS = 8 * 24 * 60 * 60 * 1_000;

/**
 * The reset time a failed goal continuation reported (`turn.failed`
 * `resetsAt`), bounded to `GOAL_FAILURE_RESET_MAX_DEFER_MS` after it
 * finished. Null when it reported none or an unreadable one.
 */
async function goalContinuationFailureResetsAtTx(
  tx: Database,
  workspaceId: string,
  sessionId: string,
  turnId: string,
  finishedAt: Date,
): Promise<Date | null> {
  const [failure] = await tx
    .select({ resetsAt: sql<string | null>`${schema.sessionEvents.payload} ->> 'resetsAt'` })
    .from(schema.sessionEvents)
    .where(
      and(
        eq(schema.sessionEvents.workspaceId, workspaceId),
        eq(schema.sessionEvents.sessionId, sessionId),
        eq(schema.sessionEvents.turnId, turnId),
        eq(schema.sessionEvents.type, "turn.failed"),
      ),
    )
    .orderBy(desc(schema.sessionEvents.sequence))
    .limit(1);
  const resetsAt = turnFailureResetsAt({ resetsAt: failure?.resetsAt });
  if (!resetsAt) return null;
  return new Date(
    Math.min(resetsAt.getTime(), finishedAt.getTime() + GOAL_FAILURE_RESET_MAX_DEFER_MS),
  );
}

/**
 * Core continuation decision, taken in one transaction with the goal row
 * locked. Queued work always wins; any non-terminal turn (queued, running, or
 * requires_action awaiting a human approval) blocks auto-continuation. The
 * optional max-continuation guard mutates its counter here only, so a replaying
 * workflow re-reads recorded activity results and never recomputes it.
 */
export async function evaluateGoalContinuation(
  db: Database,
  input: {
    workspaceId: string;
    sessionId: string;
    // Optional: when absent (the default posture) goals are uncapped and length
    // is governed by explicit completion/pause and budget guards.
    defaultMaxAutoContinuations?: number | null;
    // Caller-computed billing/limits block reason. Applied inside the locked
    // decision (before the counter bump) so a budget pause never consumes
    // continuation budget.
    budgetBlocked?: string | null;
    budgetPausedReason?: "limits" | GoalAdmissionPausedReason | undefined;
  },
): Promise<GoalContinuationDecision> {
  return await withWorkspaceRls(
    db,
    input.workspaceId,
    async (scopedDb) =>
      await scopedDb.transaction(async (tx) => {
        const effectiveControl = await evaluateSessionControl(
          tx as unknown as Database,
          input.workspaceId,
          input.sessionId,
          { lock: "share" },
        );
        const [session] = await tx
          .select({
            id: schema.sessions.id,
          })
          .from(schema.sessions)
          .where(
            and(
              eq(schema.sessions.workspaceId, input.workspaceId),
              eq(schema.sessions.id, input.sessionId),
            ),
          )
          .for("no key update")
          .limit(1);
        const [row] = await tx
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
        if (!session || effectiveControl.state !== "active") {
          return { decision: "none" } as const;
        }
        if (!row || row.status !== "active") {
          return { decision: "none" } as const;
        }
        // A message waiting for the personal machine's owner is not queued
        // work: the owner's goal keeps going beside it.
        const machineOwner = await sessionMachineOwnerSubject(tx, {
          accountId: null,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
        });
        const [pendingTurn] = await tx
          .select({
            id: schema.sessionTurns.id,
            status: schema.sessionTurns.status,
          })
          .from(schema.sessionTurns)
          .where(
            and(
              eq(schema.sessionTurns.workspaceId, input.workspaceId),
              eq(schema.sessionTurns.sessionId, input.sessionId),
              inArray(schema.sessionTurns.status, ["queued", "running", "requires_action"]),
              notWaitingForMachineOwnerSql(machineOwner),
            ),
          )
          .limit(1);
        if (pendingTurn) {
          // "queue" tells the workflow to claim immediately; running/requires_action
          // turns (e.g. a pending approval on a restarted workflow) must not be
          // bypassed by a continuation, so they decline instead.
          return pendingTurn.status === "queued"
            ? ({ decision: "queue" } as const)
            : ({ decision: "none" } as const);
        }
        // Newest finished truth by finish time. Queue position alone is not
        // enough: a human prompt queued after internal turns takes a low
        // normalized position, yet it is the newer external input that must
        // restart the no-input streak.
        const [latestFinished] = await tx
          .select({ id: schema.sessionTurns.id })
          .from(schema.sessionTurns)
          .where(
            and(
              eq(schema.sessionTurns.workspaceId, input.workspaceId),
              eq(schema.sessionTurns.sessionId, input.sessionId),
              sql`${schema.sessionTurns.finishedAt} is not null`,
            ),
          )
          .orderBy(
            desc(schema.sessionTurns.finishedAt),
            desc(schema.sessionTurns.position),
            desc(schema.sessionTurns.createdAt),
            desc(schema.sessionTurns.id),
          )
          .limit(1);
        const contextCompactionFailure = latestFinished
          ? await turnHasFailureCodeTx(
              tx as unknown as Database,
              input.workspaceId,
              input.sessionId,
              latestFinished.id,
              "context_compaction_failed",
            )
          : false;
        const codexFailoverExhausted =
          row.continuationSuppressedTurnId !== null &&
          row.continuationSuppressedTurnId === latestFinished?.id;
        // Some terminal failures make unchanged autonomous input unsafe:
        // checkpoint failure would repeat the same inference without durable
        // state, while bounded Codex failover exhaustion would create a fresh
        // turn and reset the per-turn account budget. Keep the active goal
        // intact but inert until newer human/API/machine work creates truth.
        // This never creates queue work or consumes continuation counters.
        if (contextCompactionFailure || codexFailoverExhausted) {
          return { decision: "none" } as const;
        }
        // `autoContinuations` counts only CONSECUTIVE synthesized continuations
        // that consumed no external input. The claim transaction already resets
        // it when a goal-owned turn's batch coalesced any other machine input,
        // and a Steer supersession resets it too; this branch covers a
        // human/API/scheduled turn that finished after the last continuation.
        let autoContinuations = row.autoContinuations;
        // A 429-failover continuation (the last continuation turn carried the `rotated`
        // marker) is a multi-account rotate, not another unit of goal work. It must not burn
        // the auto-continuation budget while walking accounts, matching the budget-pause rule.
        let rotatedFailover = false;
        if (row.lastContinuationTurnId) {
          const lastFinished = latestFinished;
          if (lastFinished && lastFinished.id !== row.lastContinuationTurnId) {
            // A user/scheduled turn ran since the last continuation: that
            // external input starts a fresh no-input streak.
            autoContinuations = 0;
          } else if (lastFinished) {
            const [{ rotatedFailures } = { rotatedFailures: 0 }] = await tx
              .select({
                rotatedFailures: sql<number>`count(*)::int`,
              })
              .from(schema.sessionEvents)
              .where(
                and(
                  eq(schema.sessionEvents.workspaceId, input.workspaceId),
                  eq(schema.sessionEvents.turnId, row.lastContinuationTurnId),
                  eq(schema.sessionEvents.type, "turn.failed"),
                  sql`${schema.sessionEvents.payload} ->> 'rotated' = 'true'`,
                ),
              );
            rotatedFailover = Number(rotatedFailures) > 0;
          }
        }
        // No configured default means uncapped. When a default is configured it
        // is a hard ceiling; per-goal overrides can only lower it. The ceiling
        // bounds consecutive no-input continuations only: any later external
        // input (machine input, human/API prompt, Steer) resumes this pause
        // automatically through `autoResumeGoalPausedByCapInTransaction`.
        const capCandidates = [row.maxAutoContinuations, input.defaultMaxAutoContinuations].filter(
          (value): value is number => typeof value === "number",
        );
        const cap = capCandidates.length > 0 ? Math.min(...capCandidates) : null;
        if (cap !== null && autoContinuations >= cap) {
          const [paused] = await tx
            .update(schema.sessionGoals)
            .set({
              status: "paused",
              pausedReason: SESSION_GOAL_CAP_PAUSED_REASON,
              autoContinuations,
              noProgressStreak: 0,
              version: row.version + 1,
              updatedAt: new Date(),
            })
            .where(eq(schema.sessionGoals.id, row.id))
            .returning();
          return {
            decision: "paused",
            reason: "max_auto_continuations",
            goal: mapSessionGoal(paused!),
          } as const;
        }
        if (input.budgetBlocked) {
          // Budget exhaustion pauses the goal visibly without bumping the
          // continuation counter — no turn is synthesized for this pass.
          const [paused] = await tx
            .update(schema.sessionGoals)
            .set({
              status: "paused",
              pausedReason: input.budgetPausedReason ?? "limits",
              rationale: input.budgetBlocked,
              autoContinuations,
              noProgressStreak: 0,
              version: row.version + 1,
              updatedAt: new Date(),
            })
            .where(eq(schema.sessionGoals.id, row.id))
            .returning();
          return {
            decision: "paused",
            reason: input.budgetPausedReason ?? "limits",
            goal: mapSessionGoal(paused!),
          } as const;
        }
        // Freeze the counter on a rotation failover (invariant: a rotation walk never
        // consumes continuation budget); a normal continuation increments as before.
        const nextAutoContinuations = autoContinuations + (rotatedFailover ? 0 : 1);
        const [updated] = await tx
          .update(schema.sessionGoals)
          .set({
            autoContinuations: nextAutoContinuations,
            noProgressStreak: 0,
            versionAtLastContinuation: row.version,
            updatedAt: new Date(),
          })
          .where(eq(schema.sessionGoals.id, row.id))
          .returning();
        return {
          decision: "continue",
          goal: mapSessionGoal(updated!),
          autoContinuation: nextAutoContinuations,
          cap,
        } as const;
      }),
  );
}

/**
 * Pacing between consecutive no-input goal continuations. `scheduleMs[n - 1]`
 * (last entry repeats) is the delay before the n-th consecutive continuation,
 * measured from when the previous continuation turn finished; `maxMs` bounds
 * every delay. Omitted/null means no backoff (the legacy immediate behavior).
 */
export type GoalIdleBackoffPolicy = {
  scheduleMs: readonly number[];
  maxMs: number;
};

export type MaterializeGoalContinuationResult =
  | { action: "none" | "queue"; events: [] }
  // Idle backoff: the previous continuation consumed no external input and
  // finished less than its pacing delay ago. Nothing was materialized, the
  // wake/observed ledger is untouched, and a delayed workflow wake is armed at
  // `notBefore`; any new input pulls that wake to now.
  | { action: "deferred"; events: []; notBefore: Date }
  | { action: "paused"; events: SessionEvent[] }
  | {
      action: "continue";
      events: SessionEvent[];
      update: SessionSystemUpdate;
      goalWakeRevision: number;
      workflowWakeRevision: number;
    };

/**
 * Consume one durable goal-wake revision into one continuation obligation.
 *
 * This is deliberately one outer PostgreSQL transaction. The existing locked
 * evaluator runs as a nested savepoint, so its counter mutation is
 * rolled back if prompt construction, update/event insertion, metering, or the
 * workflow-wake outbox write fails. Retrying after a lost COMMIT response sees
 * the same stable goal revision and the already-pending update; it never spends
 * another continuation count or creates another usage row.
 */
export async function materializeGoalContinuation(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    workflowId: string;
    defaultMaxAutoContinuations?: number | null;
    budgetBlocked?: string | null;
    budgetPausedReason?: "limits" | GoalAdmissionPausedReason | undefined;
    /** Trusted worker admission, evaluated under the same session/goal locks
     * as lineage materialization. Never substitutes a mutable latest human. */
    admission?: (
      tx: Database,
      causalTurn: { id: string; initiatingHumanSubjectId: string | null } | null,
    ) => Promise<{
      budgetBlocked: string | null;
      budgetPausedReason?: "limits" | GoalAdmissionPausedReason;
    }>;
    idleBackoff?: GoalIdleBackoffPolicy | null;
    policy: {
      model: string;
      reasoningEffort: ReasoningEffort;
      latencyMode: LatencyMode;
      turnExecutionPolicy?: TurnExecutionPolicyV1;
      tools: ToolRef[];
      sandboxBackend: SandboxBackend;
    };
    prompt: (goal: SessionGoal, autoContinuation: number, cap: number | null) => string;
  },
): Promise<MaterializeGoalContinuationResult> {
  return await withSessionActivityRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) =>
      await withSessionActivitySavepoint(scopedDb, async (tx) => {
        // Ending the server's own goal may write to the parent's outbox, so the
        // parent is locked together with the chat. Any other goal needs only the chat.
        const [preview] = await tx
          .select({
            metadata: schema.sessionGoals.metadata,
            parentSessionId: schema.sessions.parentSessionId,
          })
          .from(schema.sessionGoals)
          .innerJoin(
            schema.sessions,
            and(
              eq(schema.sessions.workspaceId, schema.sessionGoals.workspaceId),
              eq(schema.sessions.id, schema.sessionGoals.sessionId),
            ),
          )
          .where(
            and(
              eq(schema.sessionGoals.workspaceId, input.workspaceId),
              eq(schema.sessionGoals.sessionId, input.sessionId),
            ),
          )
          .limit(1);
        const lockedParentId =
          preview && isAgentTasksGoal(preview) ? preview.parentSessionId : null;
        const locks = await lockSessionEventWriteRows(tx, {
          workspaceId: input.workspaceId,
          controlLock: "share",
          sessionIds: [input.sessionId, ...(lockedParentId ? [lockedParentId] : [])],
        });
        const session = locks.sessions.find((row) => row.id === input.sessionId);
        if (!locks.control || !locks.workspace || !session) {
          throw new Error(`Session not found: ${input.sessionId}`);
        }
        const effectiveControl = await evaluateSessionControl(
          tx,
          input.workspaceId,
          input.sessionId,
          { workspaceControl: locks.control },
        );
        const [goalRead] = await tx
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
        if (
          !goalRead ||
          goalRead.status !== "active" ||
          session.status === "failed" ||
          session.status === "cancelled" ||
          effectiveControl.state !== "active"
        ) {
          return { action: "none", events: [] } as const;
        }

        // A migrated goal continuation can retain a malformed version even
        // though its discriminator is intact. Quarantine it before any mapper
        // can parse the payload, then let this same transaction materialize a
        // valid successor. The rewritten payload remains contract-parseable
        // and carries visible evidence for audit/reconciliation.
        const malformedGoalVersionEvidence = sql`
          jsonb_build_object(
            'reason', 'malformed_goal_version',
            'rawGoalVersion', ${schema.sessionSystemUpdates.payload} ->> 'goalVersion',
            'expectedGoalVersion', ${goalRead.version}::bigint
          )
        `;
        await tx
          .update(schema.sessionSystemUpdates)
          .set({
            state: "failed",
            classification: "failure",
            deliveredTurnId: null,
            deliveredAt: null,
            summary: "Malformed goal continuation quarantined: malformed_goal_version",
            summaryCodecVersion: LOSSLESS_CONTENT_CODEC_VERSION,
            payload: sql`
              (
                case
                  when jsonb_typeof(${schema.sessionSystemUpdates.payload}) = 'object'
                    then ${schema.sessionSystemUpdates.payload}
                  else '{}'::jsonb
                end
                || jsonb_build_object(
                  'type', 'goal_continuation',
                  'goalId', ${goalRead.id}::text,
                  'goalVersion', ${goalRead.version}::bigint,
                  'prompt', coalesce(
                    nullif(btrim(${schema.sessionSystemUpdates.payload} ->> 'prompt'), ''),
                    'Quarantined malformed goal continuation'
                  ),
                  'quarantine', ${malformedGoalVersionEvidence}
                )
              )
            `,
            lineage: sql`
              (
                case
                  when jsonb_typeof(${schema.sessionSystemUpdates.lineage}) = 'object'
                    then ${schema.sessionSystemUpdates.lineage}
                  else '{}'::jsonb
                end
                || jsonb_build_object('quarantine', ${malformedGoalVersionEvidence})
              )
            `,
            // This is a partial SQL mutation of the stored JSON value, not a
            // full decode/re-encode replacement. Preserve the row's existing
            // payload codec truth: legacy NULL-version marker-shaped strings
            // remain literal, while an already-versioned payload stays
            // versioned because its untouched content is already encoded.
          })
          .where(
            and(
              eq(schema.sessionSystemUpdates.workspaceId, input.workspaceId),
              eq(schema.sessionSystemUpdates.sessionId, input.sessionId),
              eq(schema.sessionSystemUpdates.kind, "goal_continuation"),
              eq(schema.sessionSystemUpdates.state, "pending"),
              sql`${schema.sessionSystemUpdates.payload} ->> 'goalId' = ${goalRead.id}`,
              sql`(
                jsonb_typeof(${schema.sessionSystemUpdates.payload} -> 'goalVersion') = 'number'
                and ${schema.sessionSystemUpdates.payload} ->> 'goalVersion' ~ '^[1-9][0-9]*$'
                and ${schema.sessionSystemUpdates.payload} ->> 'goalVersion' = ${goalRead.version.toString()}
              ) is not true`,
            ),
          );

        const machineOwner = await sessionMachineOwnerSubject(tx, {
          accountId: null,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
        });
        const [pendingTurn] = await tx
          .select({
            id: schema.sessionTurns.id,
            status: schema.sessionTurns.status,
            source: schema.sessionTurns.source,
          })
          .from(schema.sessionTurns)
          .where(
            and(
              eq(schema.sessionTurns.workspaceId, input.workspaceId),
              eq(schema.sessionTurns.sessionId, input.sessionId),
              inArray(schema.sessionTurns.status, [
                "queued",
                "running",
                "requires_action",
                "recovering",
                "waiting_capacity",
              ]),
              // Waiting messages never hold back the owner's goal.
              notWaitingForMachineOwnerSql(machineOwner),
            ),
          )
          .orderBy(asc(schema.sessionTurns.position), asc(schema.sessionTurns.createdAt))
          .limit(1);
        if (pendingTurn) {
          return pendingTurn.status === "queued"
            ? ({ action: "queue", events: [] } as const)
            : ({ action: "none", events: [] } as const);
        }

        // A human/operator Steer is the authoritative next direction. Never
        // synthesize a goal notice beside it; its own turn settlement will arm
        // the coalesced goal revision afterward if the goal remains active.
        const [pendingSteer] = await tx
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
        if (pendingSteer) {
          return { action: "queue", events: [] } as const;
        }

        const [existingContinuation] = await tx
          .select()
          .from(schema.sessionSystemUpdates)
          .where(
            and(
              eq(schema.sessionSystemUpdates.workspaceId, input.workspaceId),
              eq(schema.sessionSystemUpdates.sessionId, input.sessionId),
              eq(schema.sessionSystemUpdates.kind, "goal_continuation"),
              eq(schema.sessionSystemUpdates.state, "pending"),
              sql`${schema.sessionSystemUpdates.payload} ->> 'goalId' = ${goalRead.id}`,
              sql`(
                jsonb_typeof(${schema.sessionSystemUpdates.payload} -> 'goalVersion') = 'number'
                and ${schema.sessionSystemUpdates.payload} ->> 'goalVersion' ~ '^[1-9][0-9]*$'
                and ${schema.sessionSystemUpdates.payload} ->> 'goalVersion' = ${goalRead.version.toString()}
              )`,
            ),
          )
          .orderBy(desc(schema.sessionSystemUpdates.createdAt))
          .limit(1);
        if (existingContinuation) {
          return {
            action: "continue",
            events: [],
            update: mapSessionSystemUpdate(existingContinuation),
            goalWakeRevision: goalRead.continuationObservedRevision,
            workflowWakeRevision: 0,
          } as const;
        }

        // A shared-core waiter of any provider (the only kind written after its cutover).
        const coreCapacityWait = await readSubscriptionCoreWaiterInTransaction(
          tx as unknown as Database,
          {
            workspaceId: input.workspaceId,
            sessionId: input.sessionId,
          },
        );

        if (coreCapacityWait) {
          return { action: "none", events: [] } as const;
        }

        // Pending machine input is real model input that the next claim
        // delivers. The workflow evaluates a session-level wait before calling
        // this goal materializer, so any pending update reaching this locked
        // boundary wins over a synthesized continuation. While an input hold
        // applies only input past it is new truth; the held backlog alone
        // leaves the goal inert below instead of retrying unchanged state.
        const inputHold = await sessionInputHoldTx(tx, input.workspaceId, input.sessionId);
        const pendingMachineInput = await pendingSystemUpdateWakeClassesTx(
          tx,
          input.workspaceId,
          input.sessionId,
          { hold: inputHold },
        );
        if (pendingMachineInput.immediate || pendingMachineInput.deferred) {
          return { action: "queue", events: [] } as const;
        }

        // A bounded Codex rotation walk is terminal for this exact accepted
        // input. Do not let the invariant-repair path below manufacture a new
        // goal wake from equal revisions: that synthesized turn would reset
        // the per-turn failover budget. New pending input already won above,
        // and a later externally driven turn becomes the newest finished truth.
        if (goalRead.continuationSuppressedTurnId) {
          const [latestFinished] = await tx
            .select({ id: schema.sessionTurns.id })
            .from(schema.sessionTurns)
            .where(
              and(
                eq(schema.sessionTurns.workspaceId, input.workspaceId),
                eq(schema.sessionTurns.sessionId, input.sessionId),
                sql`${schema.sessionTurns.finishedAt} is not null`,
              ),
            )
            .orderBy(
              desc(schema.sessionTurns.finishedAt),
              desc(schema.sessionTurns.position),
              desc(schema.sessionTurns.createdAt),
            )
            .limit(1);
          if (latestFinished?.id === goalRead.continuationSuppressedTurnId) {
            return { action: "none", events: [] } as const;
          }
        }

        // Its row says when the server made it for tasks. Then it ends with them.
        const ended =
          isAgentTasksGoal(goalRead) && session.parentSessionId === lockedParentId
            ? await keepResultReportedTx(tx, session, () =>
                endAgentTasksGoal(tx, session, goalRead, session.lastSequence + 1),
              )
            : null;
        if (ended) return { action: "paused", events: [ended] } as const;

        // Idle backoff between CONSECUTIVE no-input continuations. This is
        // pacing, not a cap, and it is decided here, before the ledger/cap
        // evaluation, so a deferred pass consumes nothing. The streak is
        // `auto_continuations` (claim resets it whenever a goal turn's batch
        // carried other machine input); the previous continuation's finish time
        // is `session_turns.finished_at` of `last_continuation_turn_id`; the
        // deadline lives only in the workflow-wake outbox. Pending machine
        // input, a human prompt, or Steer never reaches this branch (they win
        // above), and they pull the delayed outbox wake to now.
        // A continuation that failed with a known reset time (`resetsAt`, for
        // example a usage limit) waits until then instead: the failure would
        // repeat at every earlier wake.
        if (goalRead.autoContinuations >= 1 && goalRead.lastContinuationTurnId) {
          const [latestFinishedTurn] = await tx
            .select({
              id: schema.sessionTurns.id,
              source: schema.sessionTurns.source,
              status: schema.sessionTurns.status,
              finishedAt: schema.sessionTurns.finishedAt,
            })
            .from(schema.sessionTurns)
            .where(
              and(
                eq(schema.sessionTurns.workspaceId, input.workspaceId),
                eq(schema.sessionTurns.sessionId, input.sessionId),
                sql`${schema.sessionTurns.finishedAt} is not null`,
              ),
            )
            // Newest finished truth by finish time (see evaluateGoalContinuation):
            // a human turn queued after internal turns has a low position but
            // is the newer input that ends the no-input streak.
            .orderBy(
              desc(schema.sessionTurns.finishedAt),
              desc(schema.sessionTurns.position),
              desc(schema.sessionTurns.createdAt),
            )
            .limit(1);
          if (
            latestFinishedTurn?.finishedAt &&
            latestFinishedTurn.source === "goal" &&
            latestFinishedTurn.id === goalRead.lastContinuationTurnId
          ) {
            const schedule = input.idleBackoff?.scheduleMs ?? [];
            const delayMs = input.idleBackoff
              ? Math.min(
                  schedule[Math.min(goalRead.autoContinuations - 1, schedule.length - 1)] ?? 0,
                  input.idleBackoff.maxMs,
                )
              : 0;
            const resetsAt =
              latestFinishedTurn.status === "failed"
                ? await goalContinuationFailureResetsAtTx(
                    tx,
                    input.workspaceId,
                    input.sessionId,
                    latestFinishedTurn.id,
                    latestFinishedTurn.finishedAt,
                  )
                : null;
            const dueAt = new Date(
              Math.max(latestFinishedTurn.finishedAt.getTime() + delayMs, resetsAt?.getTime() ?? 0),
            );
            // Database clock, like the hold deadline: the wake-outbox
            // dispatcher fires on DB `now()`.
            const dbNow = await transactionNow(tx);
            // Defer only for a real delay (a backoff step or a later reset),
            // so app/database clock skew never defers an undelayed wake.
            if (
              dueAt.getTime() > latestFinishedTurn.finishedAt.getTime() &&
              dbNow.getTime() < dueAt.getTime()
            ) {
              // Re-arm on every idle evaluation for the same reason the hold
              // does: an earlier immediate wake delivered in between advances
              // the outbox's delivered revision and would otherwise drop the
              // deadline row; an undelivered earlier wake coalesces with
              // `least(next_attempt_at, notBefore)`.
              await enqueueSessionWorkflowWakeInTransaction(tx, {
                accountId: session.accountId,
                workspaceId: input.workspaceId,
                sessionId: session.id,
                temporalWorkflowId: session.temporalWorkflowId ?? input.workflowId,
                reason: GOAL_IDLE_BACKOFF_WAKE_REASON,
                notBefore: dueAt,
              });
              return {
                action: "deferred",
                events: [],
                notBefore: dueAt,
              } as const;
            }
          }
        }

        // Freeze one exact latest-finished causal row while holding the
        // canonical session lock. Admission and queued lineage reuse it.
        const [causalTurn] = await tx
          .select({
            id: schema.sessionTurns.id,
            personalConnectionDelegations: schema.sessionTurns.personalConnectionDelegations,
            mcpAccountBindings: schema.sessionTurns.mcpAccountBindings,
            initiatingHumanSubjectId: schema.sessionTurns.initiatingHumanSubjectId,
            initiatorKind: schema.sessionTurns.initiatorKind,
            initiatorSubjectId: schema.sessionTurns.initiatorSubjectId,
            xaiProviderAccountAuthoritySnapshot:
              schema.sessionTurns.xaiProviderAccountAuthoritySnapshot,
            claudeProviderAccountAuthoritySnapshot:
              schema.sessionTurns.claudeProviderAccountAuthoritySnapshot,
            metadata: schema.sessionTurns.metadata,
          })
          .from(schema.sessionTurns)
          .where(
            and(
              eq(schema.sessionTurns.workspaceId, input.workspaceId),
              eq(schema.sessionTurns.sessionId, input.sessionId),
              sql`${schema.sessionTurns.finishedAt} is not null`,
            ),
          )
          .orderBy(
            desc(schema.sessionTurns.finishedAt),
            desc(schema.sessionTurns.position),
            desc(schema.sessionTurns.createdAt),
            desc(schema.sessionTurns.id),
          )
          .limit(1);
        const admission = await input.admission?.(tx, causalTurn ?? null);

        let goalWakeRevision = goalRead.continuationWakeRevision;
        if (goalWakeRevision <= goalRead.continuationObservedRevision) {
          // This is an invariant-repair path, not a polling loop: a workflow
          // reached an admitted idle goal without the terminal-settlement arm.
          // Persist one new monotonic obligation before evaluating it.
          const [repaired] = await tx
            .update(schema.sessionGoals)
            .set({
              continuationWakeRevision: sql`${schema.sessionGoals.continuationWakeRevision} + 1`,
              updatedAt: new Date(),
            })
            .where(eq(schema.sessionGoals.id, goalRead.id))
            .returning({
              revision: schema.sessionGoals.continuationWakeRevision,
            });
          if (!repaired) throw new Error(`Session goal not found: ${input.sessionId}`);
          goalWakeRevision = repaired.revision;
        }

        const decision = await evaluateGoalContinuation(tx, {
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          defaultMaxAutoContinuations: input.defaultMaxAutoContinuations ?? null,
          budgetBlocked: admission ? admission.budgetBlocked : (input.budgetBlocked ?? null),
          budgetPausedReason: admission ? admission.budgetPausedReason : input.budgetPausedReason,
        });
        if (decision.decision === "none" || decision.decision === "queue") {
          return { action: decision.decision, events: [] } as const;
        }

        const now = new Date();
        if (decision.decision === "paused") {
          const [event] = await tx
            .insert(schema.sessionEvents)
            .values(
              withLosslessContentWriteVersion(
                {
                  accountId: session.accountId,
                  workspaceId: input.workspaceId,
                  sessionId: input.sessionId,
                  sequence: session.lastSequence + 1,
                  type: "goal.paused",
                  payload: {
                    goalId: decision.goal.id,
                    actor: "system",
                    reason: decision.reason,
                    ...(decision.goal.rationale ? { rationale: decision.goal.rationale } : {}),
                    autoContinuations: decision.goal.autoContinuations,
                    noProgressStreak: decision.goal.noProgressStreak,
                  },
                  occurredAt: now,
                },
                "payload",
                "payloadCodecVersion",
              ),
            )
            .returning();
          if (!event) throw new Error("Failed to append goal.paused event");
          await tx
            .update(schema.sessionGoals)
            .set({
              continuationObservedRevision: goalWakeRevision,
              updatedAt: now,
            })
            .where(eq(schema.sessionGoals.id, decision.goal.id));
          return { action: "paused", events: [mapEvent(event)] } as const;
        }

        const personalConnectionDelegations = causalTurn
          ? parsedPersonalConnectionDelegations(
              causalTurn.personalConnectionDelegations,
              `session_turns:${input.workspaceId}:${input.sessionId}:${causalTurn.id}`,
            )
          : [];
        // Without a finished causal turn there is no accepted pool or human to
        // carry, so resolve the organization or workspace pool (never personal).
        const sharedGoalPool = causalTurn
          ? null
          : await sharedPoolSubscriptionAuthoritySnapshotsInTransaction(tx, input.workspaceId);
        const xaiProviderAccountAuthoritySnapshot = causalTurn
          ? XaiProviderAccountAuthoritySnapshotV1.parse(
              causalTurn.xaiProviderAccountAuthoritySnapshot,
            )
          : sharedGoalPool!.xai;
        const claudeProviderAccountAuthoritySnapshot = causalTurn
          ? ClaudeProviderAccountAuthoritySnapshotV1.parse(
              causalTurn.claudeProviderAccountAuthoritySnapshot,
            )
          : sharedGoalPool!.claude;
        const causalCodexPolicy = causalTurn
          ? readCodexCredentialPolicySnapshotV1(causalTurn.metadata)
          : { kind: "absent" as const };
        const xaiAuthoritySubjectId =
          causalTurn && xaiProviderAccountAuthoritySnapshot.scope === "user"
            ? (causalTurn.initiatingHumanSubjectId ??
              (causalTurn.initiatorKind === "subject" ? causalTurn.initiatorSubjectId : null))
            : null;
        const claudeAuthoritySubjectId =
          causalTurn && claudeProviderAccountAuthoritySnapshot.scope === "user"
            ? (causalTurn.initiatingHumanSubjectId ??
              (causalTurn.initiatorKind === "subject" ? causalTurn.initiatorSubjectId : null))
            : null;
        if (xaiProviderAccountAuthoritySnapshot.scope === "user" && !xaiAuthoritySubjectId) {
          throw new Error("Goal continuation lost its user-scoped xAI causal subject");
        }
        if (claudeProviderAccountAuthoritySnapshot.scope === "user" && !claudeAuthoritySubjectId) {
          throw new Error("Goal continuation lost its user-scoped Claude causal subject");
        }

        const prompt = input.prompt(decision.goal, decision.autoContinuation, decision.cap);
        const payload = {
          type: "goal_continuation" as const,
          goalId: decision.goal.id,
          goalVersion: decision.goal.version,
          goalWakeRevision,
          autoContinuation: decision.autoContinuation,
          maxAutoContinuations: decision.cap,
          prompt,
          policy: input.policy,
        };
        if (Buffer.byteLength(JSON.stringify(payload)) > MAX_INTERNAL_UPDATE_BYTES) {
          throw new Error(`Internal update payload exceeds ${MAX_INTERNAL_UPDATE_BYTES} bytes`);
        }
        if (Buffer.byteLength(prompt) > MAX_INTERNAL_UPDATE_BYTES) {
          throw new Error(`Goal continuation prompt exceeds ${MAX_INTERNAL_UPDATE_BYTES} bytes`);
        }
        const [update] = await tx
          .insert(schema.sessionSystemUpdates)
          .values(
            withLosslessContentWriteVersion(
              withLosslessContentWriteVersion(
                {
                  accountId: input.accountId,
                  workspaceId: input.workspaceId,
                  sessionId: input.sessionId,
                  kind: "goal_continuation",
                  classification: "info",
                  sourceId: decision.goal.id,
                  dedupeKey: `goal-continuation:${decision.goal.id}:wake:${goalWakeRevision}`,
                  summary: "Continue active session goal",
                  payload,
                  lineage: {
                    goalId: decision.goal.id,
                    goalWakeRevision,
                    ...(sentWithLimitedCredentialContext(decision.goal.metadata)
                      ? { [LIMITED_CREDENTIAL_CONTEXT_KEY]: true }
                      : {}),
                    ...(causalTurn ? { causalTurnId: causalTurn.id } : {}),
                    ...(causalTurn?.initiatingHumanSubjectId &&
                    personalConnectionDelegations.length > 0
                      ? {
                          connectionAuthoritySubjectId: causalTurn.initiatingHumanSubjectId,
                        }
                      : {}),
                    ...(xaiAuthoritySubjectId ? { xaiAuthoritySubjectId } : {}),
                    ...(claudeAuthoritySubjectId ? { claudeAuthoritySubjectId } : {}),
                    ...(causalCodexPolicy.kind === "valid"
                      ? {
                          [CODEX_CREDENTIAL_POLICY_SNAPSHOT_METADATA_KEY]: causalCodexPolicy.policy,
                        }
                      : {}),
                  },
                  personalConnectionDelegations,
                  mcpAccountBindings: parseAcceptedMcpAccountBindings(
                    causalTurn?.mcpAccountBindings,
                  ),
                  xaiProviderAccountAuthoritySnapshot,
                  claudeProviderAccountAuthoritySnapshot,
                  state: "pending",
                },
                "summary",
                "summaryCodecVersion",
              ),
              "payload",
              "payloadCodecVersion",
            ),
          )
          .returning();
        if (!update) throw new Error("Failed to create goal continuation update");
        await copySubscriptionAuthorityCompatInTransaction(tx as unknown as Database, [
          { kind: "session_system_update", workspaceId: input.workspaceId, id: update.id },
        ]);

        await tx
          .insert(schema.usageEvents)
          .values({
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            eventType: "agent_run.created",
            quantity: 1,
            unit: "run",
            sourceResourceType: "session_system_update",
            sourceResourceId: update.id,
            idempotencyKey: `agent_run.created:goal:${input.workspaceId}:${decision.goal.id}:${goalWakeRevision}`,
            occurredAt: now,
          })
          .onConflictDoNothing({ target: schema.usageEvents.idempotencyKey });

        const eventPreview = internalUpdateEventMember(update);
        const insertedEvents = await tx
          .insert(schema.sessionEvents)
          .values(
            withLosslessContentWriteVersion(
              [
                {
                  accountId: session.accountId,
                  workspaceId: input.workspaceId,
                  sessionId: input.sessionId,
                  sequence: session.lastSequence + 1,
                  type: "system.update.pending",
                  payload: {
                    updateId: eventPreview.id,
                    kind: eventPreview.kind,
                    classification: eventPreview.classification,
                    sourceId: eventPreview.sourceId,
                    sourceIdTruncated: eventPreview.sourceIdTruncated,
                    summary: eventPreview.summary,
                    summaryTruncated: eventPreview.summaryTruncated,
                  },
                  occurredAt: now,
                },
                {
                  accountId: session.accountId,
                  workspaceId: input.workspaceId,
                  sessionId: input.sessionId,
                  sequence: session.lastSequence + 2,
                  type: "goal.continuation",
                  payload: {
                    goalId: decision.goal.id,
                    text: decision.goal.text,
                    version: decision.goal.version,
                    goalWakeRevision,
                    autoContinuation: decision.autoContinuation,
                  },
                  occurredAt: now,
                },
              ],
              "payload",
              "payloadCodecVersion",
            ),
          )
          .returning();
        if (insertedEvents.length !== 2) {
          throw new Error("Failed to append goal continuation events");
        }
        await tx
          .update(schema.sessionGoals)
          .set({
            continuationObservedRevision: goalWakeRevision,
            updatedAt: now,
          })
          .where(eq(schema.sessionGoals.id, decision.goal.id));
        const wake = await registerInternalUpdateWakeInTransaction(tx, {
          accountId: session.accountId,
          workspaceId: input.workspaceId,
          sessionId: session.id,
          temporalWorkflowId: session.temporalWorkflowId ?? input.workflowId,
        });
        await tx
          .update(schema.sessions)
          .set({
            status: "queued",
            updatedAt: now,
          })
          .where(eq(schema.sessions.id, session.id));
        return {
          action: "continue",
          events: insertedEvents.map(mapEvent),
          update: mapSessionSystemUpdate(update),
          goalWakeRevision,
          workflowWakeRevision: wake.wakeRevision,
        } as const;
      }),
  );
}
