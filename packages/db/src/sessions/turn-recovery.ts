import type { SessionEvent, SessionTurnStatus } from "@opengeni/contracts";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import * as schema from "../schema";
import {
  SANDBOX_CAPACITY_WAIT_METADATA_KEY,
  sandboxCapacityWaitFromMetadata,
} from "../capacity-release-line";
import {
  type Database,
  retrySessionActivityRls,
  withRlsContext,
  withSessionActivitySavepoint,
  withWorkspaceSessionActivityRls,
} from "../database";
import { fromPostgresLosslessJson, withLosslessContentWriteVersion } from "../lossless-json";
import { recoverProviderClockAfterDependencyWait } from "../provider-recovery-clock";
import { lockTurnAttemptWriteFenceTx } from "../session-attempt-fence";
import { sessionAttemptPendingWritersSql } from "../session-attempt-writers";
import { SessionControlInvariantError } from "../session-control/errors";
import { closeSessionTurnAttemptInTransaction } from "../session-control/attempts";
import {
  evaluateSessionControl,
  sessionHasOwnOpenInterruption,
} from "../session-control/effective-control";
import { lockSessionEventWriteRows } from "../session-control/write-lock";
import { liveSessionHistoryItem } from "../session-history-live";
import { projectSessionRealtimeDelegationTerminalInTransaction } from "../session-realtime-ledger";
import { closePendingSessionToolCallsInTransaction } from "../session-tool-call-settlement";
import { stageSubscriptionCorePendingServingPolicyTx } from "../subscription-core/serving-policy";
import { assertSubscriptionServingRecoverySettledTx } from "../subscription-core/serving-runtime";
import { transactionNow } from "../transaction-clock";
import { recordSessionAttemptQuiescenceInTransaction } from "./attempt-quiescence";
import {
  enqueueFailedChildOutboxForTurnTx,
  lockChildLifecycleOutboxWriteRowsTx,
} from "./child-outbox";
import { mapEvent } from "./event-rows";
import {
  RECOVERY_RETRY_METADATA_KEY,
  SANDBOX_LIFECYCLE_WAIT_METADATA_KEY,
  SANDBOX_SETUP_OUTCOME_UNKNOWN_METADATA_KEY,
  SANDBOX_SETUP_RECOVERY_EXHAUSTED_METADATA_KEY,
  SANDBOX_SETUP_RECOVERY_LIMIT,
  SESSION_TURN_RECOVERY_RETRY_MAX_MS,
  type SandboxLifecycleWait,
  type SandboxSetupOutcomeUnknown,
  type SandboxSetupRecoveryExhausted,
  type SessionTurnRecoveryRetry,
  RETURNED_ATTEMPTS_METADATA_KEY,
  consecutiveReturnedAttempts,
  metadataWithoutTurnDispatchAttempt,
  providerRecoveryCountFromTurnMetadata,
  readTurnDispatchMetadata,
  readWorkerDeathRedispatchMetadata,
  recoveryTurnMetadata,
  sandboxLifecycleWaitFromTurnMetadata,
  sandboxSetupOutcomeUnknownFromTurnMetadata,
  sessionEventPayloadRecord,
} from "./turn-metadata";
import { enqueueSessionWorkflowWakeInTransaction } from "./workflow-wakes";

export type RequestSessionTurnRecoveryInput = {
  /** Route selection only: keep this logical turn on HTTP after socket refusal/exhaustion. */
  persistentModelTransportHttpOnly?: true;
  /** C2 only: proposal is persisted atomically with recovery, never placement. */
  subscriptionServingTarget?: {
    crossProviderFailoverEnabled: true;
    executionGeneration: number;
    policy: import("@opengeni/contracts").TurnServingPolicyV1["policy"];
    connectionId: string;
    reason: import("@opengeni/contracts").TurnServingPolicyV1["reason"];
  };
  sessionId: string;
  turnId: string;
  triggerEventId: string;
  attemptId: string;
  reason: string;
  detail?: Record<string, unknown>;
  sandboxLifecycleWait?: SandboxLifecycleWait;
  /** Park incomplete setup; this never authorizes a replacement setup attempt. */
  sandboxSetupOutcomeUnknown?: true;
  /** Park proven non-dispatch after the existing five-recovery budget. */
  sandboxSetupRecoveryExhausted?: true;
  providerRecoveryCount?: number;
  /**
   * Backoff before the replacement attempt may dispatch, measured on the
   * database clock. Stored on the turn and armed as a delayed workflow wake,
   * so the session's own wakes cannot shorten it; new user input can.
   */
  retryAfterMs?: number;
  /** In-flight calls with call-scoped proof that their command never started. */
  notStartedToolCallIds?: readonly string[];
  /**
   * The turn waits in its sandbox backend's capacity line (its large-size
   * line for a large box) with this ticket (capacity-release-line.ts), and
   * `slowedAt` and `slows`, when and how often this wait's refusals slowed
   * the line. The admission
   * peek holds the parked turn until the line admits it, after `retryAfterMs`.
   */
  sandboxCapacityWait?: {
    backend: string;
    size?: "large";
    ticket: number;
    slowedAt?: number;
    slows?: number;
  };
  /**
   * The consecutive shared-core lease-busy chain this recovery continues: when
   * it started and the execution generation that recorded it. The worker
   * bounds the chain; the database only stores it on the turn.
   */
  subscriptionLeaseBusy?: { startedAt: string; executionGeneration: number };
  fromStatuses?: SessionTurnStatus[];
  providerArtifactInvalidation?: {
    historyItemIds: string[];
    runStateId?: string;
    reason: "encrypted_content_rejected";
  };
};

export type RequestSessionTurnRecoveryResult =
  | {
      action: "recovering";
      events: SessionEvent[];
      providerArtifactsInvalidated?: number;
    }
  | {
      action: "not_recoverable";
      events: [];
      providerArtifactsInvalidated: 0;
    }
  | {
      action: "stale";
      events: [];
      turnStatus: SessionTurnStatus | null;
      activeTurnId: string | null;
    };

export async function requestSessionTurnRecovery(
  db: Database,
  workspaceId: string,
  input: RequestSessionTurnRecoveryInput,
): Promise<RequestSessionTurnRecoveryResult> {
  if (
    input.subscriptionLeaseBusy &&
    (!Number.isFinite(Date.parse(input.subscriptionLeaseBusy.startedAt)) ||
      !Number.isSafeInteger(input.subscriptionLeaseBusy.executionGeneration) ||
      input.subscriptionLeaseBusy.executionGeneration < 1)
  )
    throw new Error("Invalid subscription lease-busy recovery chain");
  const fromStatuses = input.fromStatuses ?? ["running", "requires_action"];
  return await withWorkspaceSessionActivityRls(db, workspaceId, async (scopedDb) => {
    return await scopedDb.transaction(async (tx) => {
      const locks = await lockSessionEventWriteRows(tx as unknown as Database, {
        workspaceId,
        controlLock: "share",
        sessionIds: [input.sessionId],
        turnIds: [input.turnId],
        attemptIds: [input.attemptId],
      });
      const session = locks.sessions[0];
      const turn = locks.turns[0];
      const attempt = locks.attempts[0];
      if (!session) {
        throw new Error(`Session not found: ${input.sessionId}`);
      }
      const effectiveControl = await evaluateSessionControl(
        tx as unknown as Database,
        workspaceId,
        input.sessionId,
        { workspaceControl: locks.control ?? undefined },
      );
      const turnStatus = (turn?.status as SessionTurnStatus | undefined) ?? null;
      const [pendingInterruption] = attempt
        ? await tx
            .select({ id: schema.sessionAttemptInterruptions.id })
            .from(schema.sessionAttemptInterruptions)
            .where(
              and(
                eq(schema.sessionAttemptInterruptions.workspaceId, workspaceId),
                eq(schema.sessionAttemptInterruptions.sessionId, input.sessionId),
                eq(schema.sessionAttemptInterruptions.attemptId, input.attemptId),
                inArray(schema.sessionAttemptInterruptions.state, [
                  "pending",
                  "delivered",
                  "acknowledged",
                ]),
              ),
            )
            .limit(1)
            .for("update")
        : [];
      if (
        !locks.workspace ||
        !turn ||
        !attempt ||
        turn.accountId !== session.accountId ||
        turn.sessionId !== input.sessionId ||
        attempt.accountId !== session.accountId ||
        attempt.sessionId !== input.sessionId ||
        attempt.turnId !== input.turnId ||
        attempt.executionGeneration !== turn.executionGeneration ||
        effectiveControl.state !== "active" ||
        session.activeTurnId !== input.turnId ||
        !fromStatuses.includes(turnStatus as SessionTurnStatus) ||
        turn.activeAttemptId !== input.attemptId ||
        pendingInterruption !== undefined
      ) {
        return {
          action: "stale" as const,
          events: [] as [],
          turnStatus,
          activeTurnId: session.activeTurnId,
        };
      }

      const now = new Date();
      if (
        input.sandboxSetupRecoveryExhausted &&
        (input.sandboxSetupOutcomeUnknown ||
          input.providerRecoveryCount !== undefined ||
          input.sandboxLifecycleWait ||
          input.providerArtifactInvalidation ||
          input.triggerEventId !== turn.triggerEventId ||
          turn.metadata?.providerRecoveryCount !== SANDBOX_SETUP_RECOVERY_LIMIT ||
          sandboxSetupOutcomeUnknownFromTurnMetadata(turn.metadata))
      ) {
        throw new Error(
          "sandbox setup exhaustion requires the unchanged exhausted recovery budget",
        );
      }
      if (
        input.providerRecoveryCount !== undefined &&
        (!Number.isSafeInteger(input.providerRecoveryCount) || input.providerRecoveryCount <= 0)
      ) {
        throw new Error("providerRecoveryCount must be a positive safe integer");
      }
      if (
        input.retryAfterMs !== undefined &&
        (!Number.isFinite(input.retryAfterMs) || input.retryAfterMs < 0)
      ) {
        throw new Error("retryAfterMs must be a non-negative number of milliseconds");
      }
      // Database clock, like every other wake deadline: the outbox dispatcher
      // and the admission peek both compare against DB `now()`. The bound
      // keeps a miscomputed delay from parking a turn indefinitely.
      const retryAfterMs = Math.min(
        Math.ceil(input.retryAfterMs ?? 0),
        SESSION_TURN_RECOVERY_RETRY_MAX_MS,
      );
      const retryNotBefore =
        retryAfterMs > 0
          ? new Date((await transactionNow(tx as unknown as Database)).getTime() + retryAfterMs)
          : null;
      // A place in line only holds behind a backoff the peek reads; an
      // invalid one is dropped and the backoff alone paces the turn.
      const sandboxCapacityWait =
        retryNotBefore && input.sandboxCapacityWait
          ? sandboxCapacityWaitFromMetadata({
              [SANDBOX_CAPACITY_WAIT_METADATA_KEY]: {
                version: 1,
                backend: input.sandboxCapacityWait.backend,
                ...(input.sandboxCapacityWait.size === "large" ? { size: "large" } : {}),
                ticket: input.sandboxCapacityWait.ticket,
                executionGeneration: turn.executionGeneration,
                ...(input.sandboxCapacityWait.slowedAt !== undefined
                  ? { slowedAt: input.sandboxCapacityWait.slowedAt }
                  : {}),
                ...(input.sandboxCapacityWait.slows !== undefined
                  ? { slows: input.sandboxCapacityWait.slows }
                  : {}),
              },
            })
          : null;
      if (
        input.sandboxLifecycleWait &&
        (!sandboxLifecycleWaitFromTurnMetadata({
          [SANDBOX_LIFECYCLE_WAIT_METADATA_KEY]: input.sandboxLifecycleWait,
        }) ||
          input.sandboxLifecycleWait.sandboxGroupId !== session.sandboxGroupId)
      ) {
        throw new Error("sandboxLifecycleWait is invalid for this session");
      }
      let providerArtifactsInvalidated = 0;
      if (input.providerArtifactInvalidation) {
        const historyItemIds = [...new Set(input.providerArtifactInvalidation.historyItemIds)];
        const invalidatedHistory =
          historyItemIds.length > 0
            ? await tx
                .update(schema.sessionHistoryItems)
                .set({
                  providerArtifactInvalidatedAt: now,
                  providerArtifactInvalidationReason: input.providerArtifactInvalidation.reason,
                  providerArtifactInvalidatedByAttemptId: input.attemptId,
                })
                .where(
                  and(
                    eq(schema.sessionHistoryItems.accountId, session.accountId),
                    eq(schema.sessionHistoryItems.workspaceId, workspaceId),
                    eq(schema.sessionHistoryItems.sessionId, input.sessionId),
                    liveSessionHistoryItem(),
                    inArray(schema.sessionHistoryItems.id, historyItemIds),
                    isNull(schema.sessionHistoryItems.providerArtifactInvalidatedAt),
                    sql`${schema.sessionHistoryItems.item} ->> 'type' in ('reasoning', 'compaction')`,
                    sql`(
                      nullif(${schema.sessionHistoryItems.item} ->> 'encrypted_content', '') is not null
                      or nullif(${schema.sessionHistoryItems.item} ->> 'encryptedContent', '') is not null
                      or nullif(${schema.sessionHistoryItems.item} -> 'providerData' ->> 'encrypted_content', '') is not null
                      or nullif(${schema.sessionHistoryItems.item} -> 'providerData' ->> 'encryptedContent', '') is not null
                    )`,
                  ),
                )
                .returning({ id: schema.sessionHistoryItems.id })
            : [];
        const invalidatedRunState = input.providerArtifactInvalidation.runStateId
          ? await tx
              .update(schema.agentRunStates)
              .set({
                providerArtifactInvalidatedAt: now,
                providerArtifactInvalidationReason: input.providerArtifactInvalidation.reason,
                providerArtifactInvalidatedByAttemptId: input.attemptId,
              })
              .where(
                and(
                  eq(schema.agentRunStates.accountId, session.accountId),
                  eq(schema.agentRunStates.workspaceId, workspaceId),
                  eq(schema.agentRunStates.sessionId, input.sessionId),
                  eq(schema.agentRunStates.turnId, input.turnId),
                  eq(schema.agentRunStates.id, input.providerArtifactInvalidation.runStateId),
                  isNull(schema.agentRunStates.providerArtifactInvalidatedAt),
                  sql`${schema.agentRunStates.stateVersion} = (
                    select max(latest.state_version)
                    from agent_run_states latest
                    where latest.account_id = ${session.accountId}
                      and latest.workspace_id = ${workspaceId}
                      and latest.session_id = ${input.sessionId}
                      and latest.turn_id = ${input.turnId}
                  )`,
                ),
              )
              .returning({ id: schema.agentRunStates.id })
          : [];
        providerArtifactsInvalidated = invalidatedHistory.length + invalidatedRunState.length;
        // A precise provider-artifact rejection is recoverable only when this
        // attempt durably removed at least one opaque artifact from the next
        // model input. Otherwise retrying would send an equivalent request and
        // create a recovery loop.
        if (providerArtifactsInvalidated === 0) {
          return {
            action: "not_recoverable" as const,
            events: [] as [],
            providerArtifactsInvalidated: 0 as const,
          };
        }
      }
      let servingTarget: import("@opengeni/contracts").TurnPendingServingPolicyV1 | null = null;
      if (input.subscriptionServingTarget) {
        const target = input.subscriptionServingTarget;
        if (
          target.crossProviderFailoverEnabled !== true ||
          session.codexCompactionMode !== "portable"
        )
          throw new Error("Serving recovery requires enabled failover and portable history");
        const scope = {
          accountId: session.accountId,
          workspaceId,
          sessionId: input.sessionId,
          turnId: input.turnId,
        };
        const fence = await lockTurnAttemptWriteFenceTx(tx as unknown as Database, {
          ...scope,
          attemptId: input.attemptId,
          executionGeneration: target.executionGeneration,
        });
        if (!fence.allowed) throw new Error(`Serving recovery fenced: ${fence.reason}`);
        await assertSubscriptionServingRecoverySettledTx(tx as unknown as Database, scope);
        servingTarget = await stageSubscriptionCorePendingServingPolicyTx(
          tx as unknown as Database,
          { ...scope, ...target, attemptId: input.attemptId },
          fence,
        );
      }
      await closeSessionTurnAttemptInTransaction(tx as unknown as Database, {
        id: input.attemptId,
        accountId: session.accountId,
        workspaceId,
        sessionId: input.sessionId,
        turnId: input.turnId,
        executionGeneration: turn.executionGeneration,
        outcome: "interrupted_recoverable",
        closedAt: now,
      });
      let sequence = session.lastSequence;
      const closedTools = await closePendingSessionToolCallsInTransaction(
        tx as unknown as Database,
        {
          accountId: session.accountId,
          workspaceId,
          sessionId: input.sessionId,
          turnId: input.turnId,
          reason: input.reason,
          sequence,
          now,
          preserveInterruptionRows: true,
          ...(input.notStartedToolCallIds?.length
            ? { notStartedCallIds: input.notStartedToolCallIds }
            : {}),
        },
      );
      sequence = closedTools.sequence;
      const inserted = await tx
        .insert(schema.sessionEvents)
        .values(
          withLosslessContentWriteVersion(
            [
              {
                accountId: session.accountId,
                workspaceId,
                sessionId: input.sessionId,
                sequence: ++sequence,
                type: "turn.recovery.requested",
                turnId: input.turnId,
                turnGeneration: turn.executionGeneration,
                turnAttemptId: turn.activeAttemptId,
                turnAssociation: "current",
                payload: {
                  ...(input.detail ?? {}),
                  triggerEventId: input.triggerEventId,
                  reason: input.reason,
                  // Durable fact for the tool-progress recovery bound: this
                  // budgeted recovery interrupted an in-flight tool call.
                  ...(input.providerRecoveryCount !== undefined && closedTools.interrupted > 0
                    ? { toolCallInterrupted: true }
                    : {}),
                  ...(providerArtifactsInvalidated > 0 ? { providerArtifactsInvalidated } : {}),
                },
                occurredAt: now,
              },
              {
                accountId: session.accountId,
                workspaceId,
                sessionId: input.sessionId,
                sequence: ++sequence,
                type: "session.status.changed",
                turnId: input.turnId,
                turnGeneration: turn.executionGeneration,
                turnAttemptId: turn.activeAttemptId,
                turnAssociation: "current",
                payload: { status: "recovering" },
                occurredAt: now,
              },
            ],
            "payload",
            "payloadCodecVersion",
          ),
        )
        .returning();
      const recoveryMetadata = recoverProviderClockAfterDependencyWait(
        recoveryTurnMetadata(turn.metadata, input.sandboxLifecycleWait),
        input.reason,
        now,
      );
      const [updatedTurn] = await tx
        .update(schema.sessionTurns)
        .set({
          status: "recovering",
          triggerEventId: turn.triggerEventId,
          finishedAt: null,
          activeAttemptId: null,
          cancelledBy: null,
          cancelReason: null,
          version: turn.version + 1,
          metadata: {
            ...recoveryMetadata,
            ...(input.persistentModelTransportHttpOnly
              ? { persistentModelTransportHttpOnly: true }
              : {}),
            ...(retryNotBefore
              ? {
                  [RECOVERY_RETRY_METADATA_KEY]: {
                    version: 1,
                    notBefore: retryNotBefore.toISOString(),
                    afterSequence: sequence,
                  } satisfies SessionTurnRecoveryRetry,
                }
              : {}),
            ...(servingTarget ? { turnPendingServingPolicyV1: servingTarget } : {}),
            ...(sandboxCapacityWait
              ? { [SANDBOX_CAPACITY_WAIT_METADATA_KEY]: sandboxCapacityWait }
              : {}),
            ...(input.subscriptionLeaseBusy
              ? {
                  subscriptionLeaseBusy: {
                    startedAt: input.subscriptionLeaseBusy.startedAt,
                    executionGeneration: input.subscriptionLeaseBusy.executionGeneration,
                  },
                }
              : {}),
            ...(input.sandboxSetupOutcomeUnknown
              ? {
                  [SANDBOX_SETUP_OUTCOME_UNKNOWN_METADATA_KEY]: {
                    version: 1,
                    turnId: input.turnId,
                    attemptId: input.attemptId,
                    reason: "sandbox_command_start_outcome_unknown",
                  } satisfies SandboxSetupOutcomeUnknown,
                }
              : {}),
            ...(input.sandboxSetupRecoveryExhausted
              ? {
                  [SANDBOX_SETUP_RECOVERY_EXHAUSTED_METADATA_KEY]: {
                    version: 1,
                    turnId: input.turnId,
                    attemptId: input.attemptId,
                    reason: "sandbox_command_start_recovery_exhausted",
                    setupOutcome: "not_started",
                    providerRecoveryCount: SANDBOX_SETUP_RECOVERY_LIMIT,
                  } satisfies SandboxSetupRecoveryExhausted,
                }
              : {}),
            ...(input.providerRecoveryCount !== undefined
              ? {
                  providerRecoveryCount: input.providerRecoveryCount,
                  providerRecoveryStartedAt:
                    providerRecoveryCountFromTurnMetadata(turn.metadata) > 0 &&
                    typeof recoveryMetadata.providerRecoveryStartedAt === "string"
                      ? recoveryMetadata.providerRecoveryStartedAt
                      : now.toISOString(),
                  providerRecoveryReason: input.reason,
                }
              : {}),
          },
          updatedAt: now,
        })
        .where(
          and(
            eq(schema.sessionTurns.workspaceId, workspaceId),
            eq(schema.sessionTurns.sessionId, input.sessionId),
            eq(schema.sessionTurns.id, input.turnId),
            inArray(schema.sessionTurns.status, fromStatuses),
          ),
        )
        .returning({ id: schema.sessionTurns.id });
      if (!updatedTurn) {
        // The row is locked, so this is an invariant failure rather than a
        // legitimate race. Throwing rolls the events back too.
        throw new Error(`Recoverable session turn changed while locked: ${input.turnId}`);
      }

      const [updatedSession] = await tx
        .update(schema.sessions)
        .set({
          status: "recovering",
          activeTurnId: input.turnId,
          updatedAt: now,
        })
        .where(
          and(
            eq(schema.sessions.workspaceId, workspaceId),
            eq(schema.sessions.id, input.sessionId),
            eq(schema.sessions.activeTurnId, input.turnId),
          ),
        )
        .returning({ id: schema.sessions.id });
      if (!updatedSession) {
        throw new Error(`Active session turn changed while locked: ${input.turnId}`);
      }
      await enqueueSessionWorkflowWakeInTransaction(tx as unknown as Database, {
        accountId: session.accountId,
        workspaceId,
        sessionId: input.sessionId,
        temporalWorkflowId: session.temporalWorkflowId ?? `session-${input.sessionId}`,
        reason: "turn_recovery_requested",
        // The backstop wake fires when the backoff ends, not immediately: an
        // immediate wake would end the workflow's backoff hold seconds after
        // it began and spend the whole recovery budget within a minute.
        ...(retryNotBefore ? { notBefore: retryNotBefore } : {}),
      });
      return {
        action: "recovering" as const,
        events: [...closedTools.events, ...inserted.map(mapEvent)],
        ...(input.providerArtifactInvalidation ? { providerArtifactsInvalidated } : {}),
      };
    });
  });
}

export type RecoverSessionDispatchInput = {
  sessionId: string;
  attemptId: string;
  timeoutType: "HEARTBEAT" | "SCHEDULE_TO_START";
  maxRedispatches: number;
  /**
   * The attempt's activity returned without settling its turn, and says where
   * it ended. No worker died: the turn is tried again after a pause that grows
   * with every such end in a row, within its own bound.
   */
  returned?: { exitReason: string };
};

/** Attempts in a row that may return without settling their turn before it fails. */
export const RETURNED_ATTEMPT_LIMIT = 10;
const RETURNED_ATTEMPT_RETRY_MAX_MS = 60_000;

/** The pause after the nth such end in a row: 1 s, doubling to a minute. */
export function returnedAttemptRetryMs(consecutive: number): number {
  return Math.min(RETURNED_ATTEMPT_RETRY_MAX_MS, 1_000 * 2 ** Math.min(6, consecutive - 1));
}

export type ReconcileSettledSessionAttemptInput = {
  accountId: string;
  workspaceId: string;
  sessionId: string;
  turnId: string;
  attemptId: string;
  executionGeneration: number;
  temporalWorkflowId: string;
  temporalWorkflowRunId: string;
  temporalActivityId: string;
  /** Server-authenticated inspection of this exact stored dispatch, not age. */
  activitySettled: boolean;
  maxRedispatches: number;
};

function sessionDispatchExpiryProducer(attemptId: string): string {
  return `opengeni:dispatch-retired:${attemptId}`;
}

type SessionDispatchExpiryIdentity = {
  accountId: string;
  workspaceId: string;
  sessionId: string;
  attemptId: string;
};

const SessionDispatchExpiryPayload = z.strictObject({
  attemptId: z.string().uuid(),
  timeoutType: z.enum(["HEARTBEAT", "SCHEDULE_TO_START"]),
});

export async function findSessionDispatchExpiryReceiptTx(
  tx: Database,
  identity: SessionDispatchExpiryIdentity,
) {
  const [receipt] = await tx
    .select()
    .from(schema.sessionEvents)
    .where(
      and(
        eq(schema.sessionEvents.accountId, identity.accountId),
        eq(schema.sessionEvents.workspaceId, identity.workspaceId),
        eq(schema.sessionEvents.sessionId, identity.sessionId),
        eq(schema.sessionEvents.producerId, sessionDispatchExpiryProducer(identity.attemptId)),
        eq(schema.sessionEvents.producerSeq, 1),
      ),
    )
    .limit(1);
  return receipt;
}

export function isSessionDispatchExpiryReceipt(
  receipt: typeof schema.sessionEvents.$inferSelect | undefined,
  identity: SessionDispatchExpiryIdentity,
): boolean {
  if (
    !receipt ||
    receipt.accountId !== identity.accountId ||
    receipt.workspaceId !== identity.workspaceId ||
    receipt.sessionId !== identity.sessionId ||
    receipt.type !== "turn.dispatch.expired" ||
    receipt.producerId !== sessionDispatchExpiryProducer(identity.attemptId) ||
    receipt.producerSeq !== 1 ||
    receipt.clientEventId !== null ||
    receipt.turnId !== null ||
    receipt.turnGeneration !== null ||
    receipt.turnAttemptId !== null ||
    receipt.turnAssociation !== null ||
    receipt.duplicateOfEventId !== null ||
    receipt.duplicateReason !== null
  ) {
    return false;
  }
  const payload = SessionDispatchExpiryPayload.safeParse(
    fromPostgresLosslessJson(receipt.payload, receipt.payloadCodecVersion),
  );
  return payload.success && payload.data.attemptId === identity.attemptId;
}

export type RecoverSessionDispatchResult =
  | { action: "unclaimed"; events: [] }
  | {
      action: "recovering";
      turnId: string;
      redispatches: number;
      events: SessionEvent[];
    }
  | {
      action: "exceeded";
      turnId: string;
      redispatches: number;
      events: SessionEvent[];
    }
  | {
      action: "stale";
      events: [];
      turnStatus: SessionTurnStatus | null;
      activeTurnId: string | null;
    };

export type ReconcileSettledSessionAttemptResult =
  | Exclude<RecoverSessionDispatchResult, { action: "unclaimed" }>
  | { action: "pending"; events: [] };

/** Separate proof-bearing live-owner close; the generic observer never writes. */
export async function reconcileSettledSessionAttempt(
  db: Database,
  input: ReconcileSettledSessionAttemptInput,
): Promise<ReconcileSettledSessionAttemptResult> {
  const scopedSession = await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const [visible] = await scopedDb
        .select({ activeTurnId: schema.sessions.activeTurnId })
        .from(schema.sessions)
        .where(
          and(
            eq(schema.sessions.accountId, input.accountId),
            eq(schema.sessions.workspaceId, input.workspaceId),
            eq(schema.sessions.id, input.sessionId),
          ),
        )
        .limit(1);
      return visible;
    },
  );
  if (!scopedSession) return { action: "stale", events: [], turnStatus: null, activeTurnId: null };
  // The activity commit gate must own the outer transaction, not a savepoint
  // in the read-only scope check. Recovery revalidates scope and every proof
  // and current-owner edge under its own canonical locks.
  const result = await recoverSessionOwner(db, input.workspaceId, input);
  if (result.action === "unclaimed")
    throw new SessionControlInvariantError(
      "Settled owner recovery cannot expire an unclaimed dispatch",
    );
  return result;
}

/**
 * Atomically recover the exact attempt that owned a running turn. If timeout
 * wins before its claim, persist an expiry receipt so a delayed activity cannot
 * create an owner afterward. This does not consume the crash-loop budget.
 */
export async function recoverSessionDispatch(
  db: Database,
  workspaceId: string,
  input: RecoverSessionDispatchInput,
): Promise<RecoverSessionDispatchResult> {
  const result = await recoverSessionOwner(db, workspaceId, input);
  if (result.action === "pending")
    throw new SessionControlInvariantError("Timeout recovery cannot use settled-owner proof");
  return result;
}

async function recoverSessionOwner(
  db: Database,
  workspaceId: string,
  input: RecoverSessionDispatchInput | ReconcileSettledSessionAttemptInput,
): Promise<RecoverSessionDispatchResult | { action: "pending"; events: [] }> {
  const proof = "activitySettled" in input ? input : null;
  const timeoutType = "timeoutType" in input ? input.timeoutType : null;
  const returned = "returned" in input ? (input.returned ?? null) : null;
  const persistence = {
    stage: "session_lifecycle_outbox.recover_dispatch",
    eventTypes: [
      "child_terminal_result",
      "session.status.changed",
      "turn.failed",
      "turn.recovery.requested",
      "turn.dispatch.expired",
      "session.queue.changed",
    ],
    maxAttempts: 3,
  };
  return await retrySessionActivityRls(db, workspaceId, persistence, async (scopedDb) => {
    return await withSessionActivitySavepoint(scopedDb, async (tx) => {
      const locks = await lockChildLifecycleOutboxWriteRowsTx(
        tx as unknown as Database,
        workspaceId,
        { sessionId: input.sessionId, attemptId: input.attemptId },
      );
      const session = locks.session;
      const effectiveControl = await evaluateSessionControl(
        tx as unknown as Database,
        workspaceId,
        input.sessionId,
        { workspaceControl: locks.control ?? undefined },
      );
      const attempt = locks.attempts.find((row) => row.id === input.attemptId);
      if (!attempt) {
        if (proof)
          return {
            action: "stale",
            events: [],
            turnStatus: null,
            activeTurnId: session.activeTurnId,
          };
        const expiryIdentity = {
          accountId: session.accountId,
          workspaceId,
          sessionId: input.sessionId,
          attemptId: input.attemptId,
        };
        const existing = await findSessionDispatchExpiryReceiptTx(
          tx as unknown as Database,
          expiryIdentity,
        );
        if (existing && !isSessionDispatchExpiryReceipt(existing, expiryIdentity)) {
          throw new SessionControlInvariantError("Conflicting session dispatch expiry receipt");
        }
        if (!existing) {
          const now = new Date();
          const [inserted] = await tx
            .insert(schema.sessionEvents)
            .values(
              withLosslessContentWriteVersion(
                {
                  accountId: session.accountId,
                  workspaceId,
                  sessionId: input.sessionId,
                  sequence: session.lastSequence + 1,
                  type: "turn.dispatch.expired",
                  payload: { attemptId: input.attemptId, timeoutType },
                  clientEventId: null,
                  producerId: sessionDispatchExpiryProducer(input.attemptId),
                  producerSeq: 1,
                  occurredAt: now,
                },
                "payload",
                "payloadCodecVersion",
              ),
            )
            .onConflictDoNothing({
              target: [
                schema.sessionEvents.workspaceId,
                schema.sessionEvents.sessionId,
                schema.sessionEvents.producerId,
                schema.sessionEvents.producerSeq,
              ],
              where: sql`${schema.sessionEvents.producerId} is not null and ${schema.sessionEvents.producerSeq} is not null`,
            })
            .returning();
          if (!inserted) {
            const duplicate = await findSessionDispatchExpiryReceiptTx(
              tx as unknown as Database,
              expiryIdentity,
            );
            if (!isSessionDispatchExpiryReceipt(duplicate, expiryIdentity)) {
              throw new SessionControlInvariantError("Conflicting session dispatch expiry receipt");
            }
          }
        }
        return timeoutType === "SCHEDULE_TO_START"
          ? { action: "unclaimed", events: [] }
          : {
              action: "stale",
              events: [],
              turnStatus: null,
              activeTurnId: session.activeTurnId,
            };
      }
      const turn = locks.turns.find((row) => row.id === attempt.turnId);
      const turnStatus = (turn?.status as SessionTurnStatus | undefined) ?? null;
      const parsedMetadata = readTurnDispatchMetadata(turn?.metadata);
      if (
        !locks.workspace ||
        !turn ||
        turn.accountId !== session.accountId ||
        turn.sessionId !== input.sessionId ||
        attempt.accountId !== session.accountId ||
        attempt.sessionId !== input.sessionId ||
        attempt.turnId !== turn.id ||
        attempt.executionGeneration !== turn.executionGeneration ||
        parsedMetadata.kind === "malformed" ||
        parsedMetadata.attempt === null ||
        effectiveControl.state !== "active" ||
        session.activeTurnId !== turn.id ||
        turnStatus !== "running" ||
        turn.activeAttemptId !== input.attemptId
      ) {
        return {
          action: "stale" as const,
          events: [] as [],
          turnStatus,
          activeTurnId: session.activeTurnId,
        };
      }

      if (proof) {
        if (
          session.accountId !== proof.accountId ||
          locks.workspace.accountId !== proof.accountId ||
          turn.workspaceId !== proof.workspaceId ||
          attempt.workspaceId !== proof.workspaceId ||
          turn.id !== proof.turnId ||
          attempt.executionGeneration !== proof.executionGeneration ||
          attempt.temporalWorkflowId !== proof.temporalWorkflowId ||
          attempt.temporalWorkflowRunId !== proof.temporalWorkflowRunId ||
          attempt.temporalActivityId !== proof.temporalActivityId ||
          (attempt.state !== "claimed" && attempt.state !== "running") ||
          session.admissionBlock !== null ||
          turn.metadata?.[SANDBOX_SETUP_OUTCOME_UNKNOWN_METADATA_KEY] !== undefined ||
          turn.metadata?.[SANDBOX_SETUP_RECOVERY_EXHAUSTED_METADATA_KEY] !== undefined ||
          turn.metadata?.[SANDBOX_LIFECYCLE_WAIT_METADATA_KEY] !== undefined ||
          // This session's own interruptions only: a descendant that is still
          // stopping must not keep this turn from being recovered.
          (await sessionHasOwnOpenInterruption(
            tx as unknown as Database,
            workspaceId,
            input.sessionId,
          ))
        )
          return { action: "stale", events: [], turnStatus, activeTurnId: session.activeTurnId };
        if (!proof.activitySettled) return { action: "pending", events: [] };
        // The same prefix/exact owner locks serialize all writer admissions
        // and lifecycle/control changes. Recheck BOTH canonical predicates
        // while the owner is still live; never use a closed-owner inference
        // exception as physical proof or synthesize an exit/unknown outcome.
        const [writers] = await tx.execute<{
          physical: boolean;
          inference: boolean;
          interrupted: boolean;
        }>(sql`
          select ${sessionAttemptPendingWritersSql(sql`attempt`, "physical")} as physical,
            ${sessionAttemptPendingWritersSql(sql`attempt`, "inference")} as inference,
            exists (select 1 from session_attempt_interruptions interruption
              where interruption.workspace_id = attempt.workspace_id
                and interruption.session_id = attempt.session_id
                and interruption.attempt_id = attempt.id
                and interruption.state in ('pending', 'delivered', 'acknowledged')) as interrupted
          from session_turn_attempts attempt
          where attempt.account_id = ${proof.accountId} and attempt.workspace_id = ${proof.workspaceId}
            and attempt.session_id = ${proof.sessionId} and attempt.id = ${proof.attemptId}
            and attempt.turn_id = ${proof.turnId} and attempt.execution_generation = ${proof.executionGeneration}
        `);
        if (!writers || writers.physical || writers.inference || writers.interrupted)
          return { action: "pending", events: [] };
      }

      const redispatchMetadata = readWorkerDeathRedispatchMetadata(turn.metadata);
      if (redispatchMetadata.kind === "malformed") {
        return {
          action: "stale" as const,
          events: [] as [],
          turnStatus,
          activeTurnId: session.activeTurnId,
        };
      }
      if (redispatchMetadata.count >= Number.MAX_SAFE_INTEGER) {
        return {
          action: "stale" as const,
          events: [] as [],
          turnStatus,
          activeTurnId: session.activeTurnId,
        };
      }
      const metadata = { ...(turn.metadata ?? {}) } as Record<string, unknown>;
      // A worker death counts over the turn's life. An attempt that returned
      // counts only in a row: any other attempt in between starts it again.
      const redispatches = returned
        ? consecutiveReturnedAttempts(turn.metadata, turn.executionGeneration) + 1
        : redispatchMetadata.count + 1;
      const maxRedispatches = returned ? RETURNED_ATTEMPT_LIMIT - 1 : input.maxRedispatches;
      if (returned && redispatches > maxRedispatches) {
        // A person's "Try again" starts with the whole bound.
        delete metadata[RETURNED_ATTEMPTS_METADATA_KEY];
      } else if (returned) {
        metadata[RETURNED_ATTEMPTS_METADATA_KEY] = {
          count: redispatches,
          executionGeneration: turn.executionGeneration,
        };
      } else {
        metadata.workerDeathRedispatches = redispatches;
      }

      const now = new Date();
      const retryNotBefore =
        returned && redispatches <= maxRedispatches
          ? new Date(
              (await transactionNow(tx as unknown as Database)).getTime() +
                returnedAttemptRetryMs(redispatches),
            )
          : null;
      await closeSessionTurnAttemptInTransaction(tx as unknown as Database, {
        id: input.attemptId,
        accountId: session.accountId,
        workspaceId,
        sessionId: input.sessionId,
        turnId: turn.id,
        executionGeneration: turn.executionGeneration,
        outcome: redispatches > maxRedispatches ? "failed" : "lease_lost_recoverable",
        closedAt: now,
      });
      let sequence = session.lastSequence;
      const closedTools = await closePendingSessionToolCallsInTransaction(
        tx as unknown as Database,
        {
          accountId: session.accountId,
          workspaceId,
          sessionId: input.sessionId,
          turnId: turn.id,
          reason: "worker_death",
          sequence,
          now,
          preserveInterruptionRows: redispatches <= maxRedispatches,
        },
      );
      sequence = closedTools.sequence;
      const quiescenceEvents: SessionEvent[] = [];
      if (proof && !attempt.quiescedAt) {
        const receipt = await recordSessionAttemptQuiescenceInTransaction(
          tx,
          { ...session, lastSequence: sequence },
          attempt,
          now,
        );
        sequence = receipt.sequence;
        quiescenceEvents.push(receipt);
      }
      if (redispatches > maxRedispatches) {
        const inserted = await tx
          .insert(schema.sessionEvents)
          .values(
            withLosslessContentWriteVersion(
              [
                {
                  accountId: session.accountId,
                  workspaceId,
                  sessionId: input.sessionId,
                  sequence: ++sequence,
                  type: "turn.failed",
                  turnId: turn.id,
                  turnGeneration: turn.executionGeneration,
                  turnAttemptId: input.attemptId,
                  turnAssociation: "current",
                  payload: {
                    triggerEventId: turn.triggerEventId,
                    ...(returned
                      ? {
                          code: "attempt_returned_exhausted",
                          error: `${redispatches} attempts in a row ended without finishing this turn (last exit: ${returned.exitReason}); giving up.`,
                          exitReason: returned.exitReason,
                        }
                      : {
                          code: "worker_death_redispatch_exhausted",
                          error: `Worker ownership was lost ${redispatches} times while running this turn (${proof ? "settled activity" : "heartbeat timeout"}); giving up after ${maxRedispatches} re-dispatches.`,
                        }),
                    redispatches: maxRedispatches,
                  },
                  occurredAt: now,
                },
                {
                  accountId: session.accountId,
                  workspaceId,
                  sessionId: input.sessionId,
                  sequence: ++sequence,
                  type: "session.status.changed",
                  turnId: turn.id,
                  turnGeneration: turn.executionGeneration,
                  turnAttemptId: input.attemptId,
                  turnAssociation: "current",
                  payload: { status: "failed" },
                  occurredAt: now,
                },
              ],
              "payload",
              "payloadCodecVersion",
            ),
          )
          .returning();
        const failedEvent = inserted.find((event) => event.type === "turn.failed");
        if (!failedEvent) {
          throw new Error("Worker-death exhaustion did not persist its terminal event");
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
            payload: sessionEventPayloadRecord(
              failedEvent.payload,
              failedEvent.payloadCodecVersion,
            ),
          },
          now,
        });
        await tx
          .update(schema.sessionTurns)
          .set({
            status: "failed",
            activeAttemptId: null,
            metadata,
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
        await enqueueFailedChildOutboxForTurnTx(
          tx as unknown as Database,
          workspaceId,
          session,
          turn,
        );
        await tx
          .update(schema.sessions)
          .set({
            status: "failed",
            activeTurnId: null,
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
          action: "exceeded" as const,
          turnId: turn.id,
          redispatches: maxRedispatches,
          events: [...closedTools.events, ...quiescenceEvents, ...inserted.map(mapEvent)],
        };
      }

      const inserted = await tx
        .insert(schema.sessionEvents)
        .values(
          withLosslessContentWriteVersion(
            [
              {
                accountId: session.accountId,
                workspaceId,
                sessionId: input.sessionId,
                sequence: ++sequence,
                type: "turn.recovery.requested",
                turnId: turn.id,
                turnGeneration: turn.executionGeneration,
                turnAttemptId: input.attemptId,
                turnAssociation: "current",
                payload: {
                  triggerEventId: turn.triggerEventId,
                  reason: proof
                    ? "settled_activity"
                    : returned
                      ? "attempt_returned"
                      : "worker_death",
                  redispatches,
                  ...(returned && retryNotBefore
                    ? {
                        exitReason: returned.exitReason,
                        retryNotBefore: retryNotBefore.toISOString(),
                      }
                    : {}),
                },
                occurredAt: now,
              },
              {
                accountId: session.accountId,
                workspaceId,
                sessionId: input.sessionId,
                sequence: ++sequence,
                type: "session.status.changed",
                turnId: turn.id,
                turnGeneration: turn.executionGeneration,
                turnAttemptId: input.attemptId,
                turnAssociation: "current",
                payload: { status: "recovering" },
                occurredAt: now,
              },
            ],
            "payload",
            "payloadCodecVersion",
          ),
        )
        .returning();
      const requeuedMetadata = {
        ...metadataWithoutTurnDispatchAttempt(metadata),
        ...(retryNotBefore
          ? {
              [RECOVERY_RETRY_METADATA_KEY]: {
                version: 1,
                notBefore: retryNotBefore.toISOString(),
                afterSequence: sequence,
              } satisfies SessionTurnRecoveryRetry,
            }
          : {}),
      };
      await tx
        .update(schema.sessionTurns)
        .set({
          status: "recovering",
          triggerEventId: turn.triggerEventId,
          metadata: requeuedMetadata,
          activeAttemptId: null,
          cancelledBy: null,
          cancelReason: null,
          version: turn.version + 1,
          finishedAt: null,
          updatedAt: now,
        })
        .where(
          and(
            eq(schema.sessionTurns.workspaceId, workspaceId),
            eq(schema.sessionTurns.sessionId, input.sessionId),
            eq(schema.sessionTurns.id, turn.id),
          ),
        );
      await tx
        .update(schema.sessions)
        .set({
          status: "recovering",
          activeTurnId: turn.id,
          updatedAt: now,
        })
        .where(
          and(
            eq(schema.sessions.workspaceId, workspaceId),
            eq(schema.sessions.id, input.sessionId),
          ),
        );
      // Recovery must survive an observer crash/continue-as-new or lost ACK.
      // The outbox coalesces any prior debt without acknowledging it here.
      await enqueueSessionWorkflowWakeInTransaction(tx as unknown as Database, {
        accountId: session.accountId,
        workspaceId,
        sessionId: input.sessionId,
        temporalWorkflowId: attempt.temporalWorkflowId,
        reason: "turn_recovery_requested",
        ...(retryNotBefore ? { notBefore: retryNotBefore } : {}),
      });
      return {
        action: "recovering" as const,
        turnId: turn.id,
        redispatches,
        events: [...closedTools.events, ...quiescenceEvents, ...inserted.map(mapEvent)],
      };
    });
  });
}
