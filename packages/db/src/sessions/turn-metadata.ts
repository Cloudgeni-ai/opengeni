import type { SessionEvent } from "@opengeni/contracts";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import * as schema from "../schema";
import {
  SANDBOX_CAPACITY_WAIT_METADATA_KEY,
  capacityReleaseHoldMs,
  readCapacityReleaseAdmission,
  sandboxCapacityLine,
  sandboxCapacityWaitFromMetadata,
} from "../capacity-release-line";
import { type Database, withWorkspaceSessionActivityRls } from "../database";
import { fromPostgresLosslessJson, withLosslessContentWriteVersion } from "../lossless-json";
import { pauseResponseTrigger } from "../pause-response-trigger";
import { PROVIDER_RECOVERY_SUSPENDED_AT } from "../provider-recovery-clock";
import type { SandboxLeaseLiveness } from "../sandbox/lease-types";
import { evaluateSessionControl } from "../session-control/effective-control";
import { lockSessionEventWriteRows } from "../session-control/write-lock";
import { transactionNow } from "../transaction-clock";
import { mapEvent } from "./event-rows";
import { enqueueSessionWorkflowWakeInTransaction } from "./workflow-wakes";

/**
 * Turn metadata key recording each direct child answer (`turn.completed`
 * sequence) that one exact attempt of the turn returned whole to its model
 * from a read tool, with the model's call id for that read when known. It is
 * bounded, append-only per turn, and only ever suppresses a duplicate: a lost
 * or unproven record delivers the child's result normally.
 */
export const CONSUMED_CHILD_ANSWERS_METADATA_KEY = "consumedChildAnswers";

/**
 * Turn metadata key recording each direct child answer that a Codemode client
 * of one exact attempt (for example `ogtool call` in a shell command) received
 * whole. The read alone proves nothing, since a script may keep the output to
 * itself: such a record counts only once a tool result in the same turn's
 * durable history holds that answer as a whole JSON string value, which is the
 * model's own view of the output. Kept apart from
 * `CONSUMED_CHILD_ANSWERS_METADATA_KEY` so readers that predate it never take
 * it for a model read.
 */
export const CODEMODE_CHILD_ANSWER_READS_METADATA_KEY = "codemodeChildAnswerReads";

const TURN_DISPATCH_ATTEMPT_METADATA_KEY = "dispatchAttempt";

const TURN_DISPATCH_GENERATION_METADATA_KEY = "dispatchGeneration";

type TurnDispatchAttempt = {
  id: string;
  generation: number;
  triggerEventId: string;
  pendingUpdateBoundarySequence?: number;
};

type TurnDispatchMetadata =
  | { kind: "absent"; generation: 0; attempt: null }
  | { kind: "valid"; generation: number; attempt: TurnDispatchAttempt | null }
  | { kind: "malformed"; reason: string };

export function readTurnDispatchMetadata(metadata: unknown): TurnDispatchMetadata {
  if (metadata === null || metadata === undefined) {
    return { kind: "absent", generation: 0, attempt: null };
  }
  if (typeof metadata !== "object" || Array.isArray(metadata)) {
    return { kind: "malformed", reason: "turn metadata is not an object" };
  }
  const record = metadata as Record<string, unknown>;
  const hasAttempt = Object.prototype.hasOwnProperty.call(
    record,
    TURN_DISPATCH_ATTEMPT_METADATA_KEY,
  );
  const hasGeneration = Object.prototype.hasOwnProperty.call(
    record,
    TURN_DISPATCH_GENERATION_METADATA_KEY,
  );
  if (!hasAttempt && !hasGeneration) {
    return { kind: "absent", generation: 0, attempt: null };
  }

  const rawGeneration = record[TURN_DISPATCH_GENERATION_METADATA_KEY];
  if (
    hasGeneration &&
    (typeof rawGeneration !== "number" || !Number.isSafeInteger(rawGeneration) || rawGeneration < 0)
  ) {
    return {
      kind: "malformed",
      reason: "dispatchGeneration is not a safe non-negative integer",
    };
  }
  const generation = hasGeneration ? (rawGeneration as number) : null;

  if (!hasAttempt) {
    return {
      kind: "valid",
      generation: generation ?? 0,
      attempt: null,
    };
  }
  const value = record[TURN_DISPATCH_ATTEMPT_METADATA_KEY];
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { kind: "malformed", reason: "dispatchAttempt is not an object" };
  }
  const attempt = value as Record<string, unknown>;
  const pendingUpdateBoundarySequence = attempt.pendingUpdateBoundarySequence;
  if (
    typeof attempt.id !== "string" ||
    attempt.id.length === 0 ||
    typeof attempt.generation !== "number" ||
    !Number.isSafeInteger(attempt.generation) ||
    attempt.generation < 1 ||
    typeof attempt.triggerEventId !== "string" ||
    attempt.triggerEventId.length === 0 ||
    (pendingUpdateBoundarySequence !== undefined &&
      (typeof pendingUpdateBoundarySequence !== "number" ||
        !Number.isSafeInteger(pendingUpdateBoundarySequence) ||
        pendingUpdateBoundarySequence < 0))
  ) {
    return {
      kind: "malformed",
      reason: "dispatchAttempt has an invalid shape",
    };
  }
  if (generation === null || generation !== attempt.generation) {
    return {
      kind: "malformed",
      reason: "dispatchGeneration does not match dispatchAttempt",
    };
  }
  return {
    kind: "valid",
    generation: attempt.generation,
    attempt: {
      id: attempt.id,
      generation: attempt.generation,
      triggerEventId: attempt.triggerEventId,
      ...(pendingUpdateBoundarySequence === undefined ? {} : { pendingUpdateBoundarySequence }),
    },
  };
}

export function metadataWithTurnDispatchAttempt(
  metadata: Record<string, unknown> | null | undefined,
  attempt: TurnDispatchAttempt,
): Record<string, unknown> {
  return {
    ...(metadata ?? {}),
    [TURN_DISPATCH_GENERATION_METADATA_KEY]: attempt.generation,
    [TURN_DISPATCH_ATTEMPT_METADATA_KEY]: attempt,
  };
}

export function metadataWithoutTurnDispatchAttempt(
  metadata: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  const next = { ...(metadata ?? {}) };
  delete next[TURN_DISPATCH_ATTEMPT_METADATA_KEY];
  return next;
}

export async function wakeSandboxLifecycleWaitersTx(
  tx: Database,
  input: { workspaceId: string; sandboxGroupId: string; expectedEpoch: number },
): Promise<void> {
  const lifecycleWaitJson = JSON.stringify({
    [SANDBOX_LIFECYCLE_WAIT_METADATA_KEY]: {
      version: 1,
      sandboxGroupId: input.sandboxGroupId,
      leaseEpoch: input.expectedEpoch,
      reason: "rotation_in_progress",
    } satisfies SandboxLifecycleWait,
  });
  const waiters = await tx
    .select({
      accountId: schema.sessions.accountId,
      sessionId: schema.sessions.id,
      temporalWorkflowId: schema.sessions.temporalWorkflowId,
    })
    .from(schema.sessions)
    .innerJoin(
      schema.sessionTurns,
      and(
        eq(schema.sessionTurns.workspaceId, schema.sessions.workspaceId),
        eq(schema.sessionTurns.sessionId, schema.sessions.id),
        eq(schema.sessionTurns.id, schema.sessions.activeTurnId),
      ),
    )
    .where(
      and(
        eq(schema.sessions.workspaceId, input.workspaceId),
        eq(schema.sessions.sandboxGroupId, input.sandboxGroupId),
        eq(schema.sessions.status, "recovering"),
        eq(schema.sessionTurns.status, "recovering"),
        // A read-only (archived or imported) chat refuses wakes.
        isNull(schema.sessions.contentArchiveState),
        isNull(schema.sessions.importedArchiveImportId),
        sql`${schema.sessionTurns.metadata} @> ${lifecycleWaitJson}::jsonb`,
      ),
    )
    .orderBy(asc(schema.sessions.id));
  for (const waiter of waiters) {
    await enqueueSessionWorkflowWakeInTransaction(tx, {
      accountId: waiter.accountId,
      workspaceId: input.workspaceId,
      sessionId: waiter.sessionId,
      temporalWorkflowId: waiter.temporalWorkflowId ?? `session-${waiter.sessionId}`,
      reason: "sandbox_lifecycle_advanced",
    });
  }
}

export const SANDBOX_LIFECYCLE_WAIT_METADATA_KEY = "sandboxLifecycleWait";

export const SANDBOX_SETUP_OUTCOME_UNKNOWN_METADATA_KEY = "sandboxSetupOutcomeUnknown";

export const SANDBOX_SETUP_RECOVERY_EXHAUSTED_METADATA_KEY = "sandboxSetupRecoveryExhausted";

/** Version-one pre-dispatch setup recovery has exactly five automatic retries. */
export const SANDBOX_SETUP_RECOVERY_LIMIT = 5;

/** Proven not started, but its finite automatic recovery budget is exhausted.
 * Wakes, time, and lease changes cannot replenish this accepted turn's budget. */
export type SandboxSetupRecoveryExhausted = {
  version: 1;
  turnId: string;
  attemptId: string;
  reason: "sandbox_command_start_recovery_exhausted";
  setupOutcome: "not_started";
  providerRecoveryCount: typeof SANDBOX_SETUP_RECOVERY_LIMIT;
};

export function sandboxSetupRecoveryExhaustedFromTurnMetadata(
  metadata: Record<string, unknown> | null | undefined,
): SandboxSetupRecoveryExhausted | null {
  const value = metadata?.[SANDBOX_SETUP_RECOVERY_EXHAUSTED_METADATA_KEY];
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const marker = value as Partial<SandboxSetupRecoveryExhausted>;
  if (
    marker.version !== 1 ||
    typeof marker.turnId !== "string" ||
    marker.turnId.length === 0 ||
    typeof marker.attemptId !== "string" ||
    marker.attemptId.length === 0 ||
    marker.reason !== "sandbox_command_start_recovery_exhausted" ||
    marker.setupOutcome !== "not_started" ||
    marker.providerRecoveryCount !== SANDBOX_SETUP_RECOVERY_LIMIT
  ) {
    return null;
  }
  return marker as SandboxSetupRecoveryExhausted;
}

/** Setup may be retried after every invocation of its exact unwound attempt
 * has positively settled. Time or missing provider state is never exit proof. */
export type SandboxSetupOutcomeUnknown = {
  version: 1;
  turnId: string;
  attemptId: string;
  reason: "sandbox_command_start_outcome_unknown";
};

export function sandboxSetupOutcomeUnknownFromTurnMetadata(
  metadata: Record<string, unknown> | null | undefined,
): SandboxSetupOutcomeUnknown | null {
  const value = metadata?.[SANDBOX_SETUP_OUTCOME_UNKNOWN_METADATA_KEY];
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const marker = value as Partial<SandboxSetupOutcomeUnknown>;
  if (
    marker.version !== 1 ||
    typeof marker.turnId !== "string" ||
    marker.turnId.length === 0 ||
    typeof marker.attemptId !== "string" ||
    marker.attemptId.length === 0 ||
    marker.reason !== "sandbox_command_start_outcome_unknown"
  ) {
    return null;
  }
  return marker as SandboxSetupOutcomeUnknown;
}

/** Completion may arrive after the attempt quiesced. Both a process exit and
 * its last child admission must wake the exact setup waiter. */
export async function hasWaitingSandboxSetupForWriterTx(
  tx: Database,
  workspaceId: string,
  sessionId: string,
  actorKind: string,
  actorId: string,
): Promise<boolean> {
  const [row] = await tx.execute<{ waiting: boolean }>(sql`
    select exists (
      select 1 from sessions s join session_turns t
        on t.workspace_id=s.workspace_id and t.session_id=s.id and t.id=s.active_turn_id
      left join sandbox_retained_processes p on p.workspace_id=s.workspace_id
        and p.session_id=s.id and p.id=${actorId}::uuid
      where s.workspace_id=${workspaceId} and s.id=${sessionId}
        and s.status='recovering' and t.status='recovering'
        and t.metadata->'sandboxSetupOutcomeUnknown' @> jsonb_build_object(
          'version',1,'turnId',t.id::text,'reason','sandbox_command_start_outcome_unknown',
          'attemptId',${actorKind === "process" ? sql`p.owner_attempt_id::text` : sql`${actorId}::text`})
    ) as waiting
  `);
  return row?.waiting === true;
}

/** The exact provider box every setup request of an uncertain attempt ran on,
 * observed terminated by the provider after its lease moved to a later epoch. */
export type TerminatedSandboxSetupBox = {
  leaseId: string;
  leaseEpoch: number;
  providerBackend: "modal";
  providerInstanceId: string;
};

/** Retire an uncertainty marker after physical completion, not after a timeout.
 * Setup reruns its idempotent preparation; this does not declare setup successful
 * or replay an uncertain provider command. Peek itself remains read-only.
 *
 * Physical completion is either the exit of the setup's retained process, or a
 * caller's terminated observation of the exact box every setup request of the
 * attempt ran on (`terminatedBox`): nothing can still run on a terminated box,
 * including a start whose process was never recorded. Missing provider state,
 * NotFound, lease succession or time alone is never proof. */
export async function reconcileCompletedSandboxSetup(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    turnId: string;
    attemptId: string;
    terminatedBox?: TerminatedSandboxSetupBox;
  },
): Promise<{ reconciled: boolean; events: SessionEvent[] }> {
  const box = input.terminatedBox ?? null;
  if (
    box &&
    (box.providerBackend !== "modal" ||
      !Number.isSafeInteger(box.leaseEpoch) ||
      box.leaseEpoch < 0 ||
      box.providerInstanceId.length === 0)
  ) {
    throw new Error("Terminated sandbox setup box is invalid");
  }
  return withWorkspaceSessionActivityRls(db, input.workspaceId, async (scopedDb) =>
    scopedDb.transaction(async (tx) => {
      const locks = await lockSessionEventWriteRows(tx as unknown as Database, {
        workspaceId: input.workspaceId,
        controlLock: "share",
        sessionIds: [input.sessionId],
        turnIds: [input.turnId],
        attemptIds: [input.attemptId],
      });
      const session = locks.sessions[0],
        turn = locks.turns[0],
        attempt = locks.attempts[0];
      const marker = sandboxSetupOutcomeUnknownFromTurnMetadata(turn?.metadata);
      if (
        !session ||
        !turn ||
        !attempt ||
        session.accountId !== input.accountId ||
        session.activeTurnId !== turn.id ||
        turn.sessionId !== session.id ||
        turn.status !== "recovering" ||
        turn.activeAttemptId !== null ||
        marker?.turnId !== turn.id ||
        marker.attemptId !== attempt.id ||
        attempt.sessionId !== session.id ||
        attempt.turnId !== turn.id ||
        attempt.executionGeneration !== turn.executionGeneration ||
        attempt.state !== "closed" ||
        !attempt.quiescedAt ||
        sandboxSetupRecoveryExhaustedFromTurnMetadata(turn.metadata)
      )
        return { reconciled: false, events: [] };
      const control = await evaluateSessionControl(
        tx as unknown as Database,
        input.workspaceId,
        input.sessionId,
        { workspaceControl: locks.control ?? undefined },
      );
      if (control.state !== "active") return { reconciled: false, events: [] };
      // Closed attempt + canonical session/attempt locks prevent new admissions.
      // Terminal rows cannot revert to active, so no provider or lease I/O is needed.
      // A terminated box is the caller's provider observation; the lease row
      // only confirms the box is no longer current (epochs never go back).
      const setupAdmission = sql`
        a.account_id = ${input.accountId} and a.workspace_id = ${input.workspaceId}
        and a.session_id = ${input.sessionId} and a.attempt_id = ${attempt.id}
        and a.turn_id = ${turn.id} and a.execution_generation = ${turn.executionGeneration}
        and a.actor_kind = 'turn' and a.actor_id = ${attempt.id}
        and a.operation in ('lazyOwnedSandboxSetup', 'eagerOwnedSandboxSetup')
        and a.route_kind = 'home' and a.route_target_id is null`;
      const onTerminatedBox = (alias: "a" | "p") =>
        box
          ? sql`${sql.raw(alias)}.lease_id = ${box.leaseId}
              and ${sql.raw(alias)}.lease_epoch = ${box.leaseEpoch}
              and ${sql.raw(alias)}.provider_backend = ${box.providerBackend}
              and ${sql.raw(alias)}.provider_instance_id = ${box.providerInstanceId}`
          : sql`false`;
      const setupPhysicallyEnded = box
        ? sql`(
            exists (
              select 1 from sandbox_workspace_mutation_admissions a
              where ${setupAdmission} and ${onTerminatedBox("a")}
            ) and not exists (
              select 1 from sandbox_workspace_mutation_admissions a
              where ${setupAdmission} and not (${onTerminatedBox("a")})
            ) and exists (
              select 1 from sandbox_leases l
              where l.id = ${box.leaseId} and l.workspace_id = ${input.workspaceId}
                and l.backend = ${box.providerBackend}
                and l.lease_epoch > ${box.leaseEpoch}
                and l.instance_id is distinct from ${box.providerInstanceId}
            )
          )`
        : sql`false`;
      const [proof] = await tx.execute<{ completed: boolean }>(sql`
        select (exists (
          select 1 from sandbox_workspace_mutation_admissions a
          where ${setupAdmission}
            and exists (
              select 1 from sandbox_retained_processes p
              where p.parent_admission_id = a.id and p.owner_attempt_id = ${attempt.id}
                and p.session_id = a.session_id and p.lease_id = a.lease_id
                and p.lease_epoch = a.lease_epoch and p.provider_instance_id = a.provider_instance_id
                and p.state = 'exited' and p.exit_code is not null
            )
        ) or ${setupPhysicallyEnded}) and not exists (
          select 1 from sandbox_workspace_mutation_admissions a
          where a.workspace_id = ${input.workspaceId} and a.session_id = ${input.sessionId}
            and (a.attempt_id = ${attempt.id} or (a.actor_kind = 'process' and exists (
              select 1 from sandbox_retained_processes p where p.id = a.actor_id
                and p.owner_attempt_id = ${attempt.id}
            ))) and (a.settled_at is null or a.provider_outcome is null
              or a.provider_outcome not in ('resolved', 'rejected'))
        ) and not exists (
          select 1 from sandbox_retained_processes p
          where p.workspace_id = ${input.workspaceId} and p.session_id = ${input.sessionId}
            and p.owner_attempt_id = ${attempt.id}
            and (p.state <> 'exited' or p.exit_code is null)
            -- A process recorded as lost on the terminated box cannot run.
            and not (p.state = 'lost' and ${onTerminatedBox("p")})
        ) as completed
      `);
      if (!proof?.completed) return { reconciled: false, events: [] };
      const metadata = { ...(turn.metadata ?? {}) };
      delete metadata[SANDBOX_SETUP_OUTCOME_UNKNOWN_METADATA_KEY];
      const now = new Date();
      await tx
        .update(schema.sessionTurns)
        .set({ metadata, version: turn.version + 1, updatedAt: now })
        .where(eq(schema.sessionTurns.id, turn.id));
      const inserted = await tx
        .insert(schema.sessionEvents)
        .values(
          withLosslessContentWriteVersion(
            [
              {
                accountId: input.accountId,
                workspaceId: input.workspaceId,
                sessionId: input.sessionId,
                sequence: session.lastSequence + 1,
                type: "turn.recovery.requested" as const,
                payload: {
                  reason: "sandbox_setup_physically_settled",
                  retryable: true,
                },
                turnId: turn.id,
                turnGeneration: turn.executionGeneration,
                turnAttemptId: attempt.id,
                turnAssociation: "current" as const,
                occurredAt: now,
              },
            ],
            "payload",
            "payloadCodecVersion",
          ),
        )
        .returning();
      await enqueueSessionWorkflowWakeInTransaction(tx as unknown as Database, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: session.id,
        temporalWorkflowId: session.temporalWorkflowId ?? `session-${session.id}`,
        reason: "sandbox_setup_physically_settled",
      });
      return { reconciled: true, events: inserted.map(mapEvent) };
    }),
  );
}

export type SandboxLifecycleWait = {
  version: 1;
  sandboxGroupId: string;
  leaseEpoch: number;
  reason: "rotation_in_progress";
};

export function sandboxLifecycleWaitFromTurnMetadata(
  metadata: Record<string, unknown> | null | undefined,
): SandboxLifecycleWait | null {
  const value = metadata?.[SANDBOX_LIFECYCLE_WAIT_METADATA_KEY];
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const wait = value as Partial<SandboxLifecycleWait>;
  if (
    wait.version !== 1 ||
    typeof wait.sandboxGroupId !== "string" ||
    wait.sandboxGroupId.length === 0 ||
    !Number.isSafeInteger(wait.leaseEpoch) ||
    (wait.leaseEpoch ?? -1) < 0 ||
    wait.reason !== "rotation_in_progress"
  ) {
    return null;
  }
  return wait as SandboxLifecycleWait;
}

export function sandboxLifecycleWaitIsPending(
  wait: SandboxLifecycleWait,
  lease:
    | {
        leaseEpoch: number;
        liveness: SandboxLeaseLiveness;
        rotationRequestedAt: Date | null;
      }
    | undefined,
): boolean {
  return Boolean(
    lease &&
    Number(lease.leaseEpoch) === wait.leaseEpoch &&
    lease.liveness !== "cold" &&
    lease.rotationRequestedAt !== null,
  );
}

export function metadataWithoutSandboxLifecycleWait(
  metadata: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  const next = { ...(metadata ?? {}) };
  delete next[SANDBOX_LIFECYCLE_WAIT_METADATA_KEY];
  return next;
}

export function recoveryTurnMetadata(
  metadata: Record<string, unknown> | null | undefined,
  lifecycleWait: SandboxLifecycleWait | undefined,
): Record<string, unknown> {
  const next = metadataWithoutSandboxLifecycleWait(metadataWithoutTurnDispatchAttempt(metadata));
  delete next[RECOVERY_RETRY_METADATA_KEY];
  delete next[SANDBOX_CAPACITY_WAIT_METADATA_KEY];
  if (lifecycleWait) {
    next[SANDBOX_LIFECYCLE_WAIT_METADATA_KEY] = lifecycleWait;
  }
  return next;
}

/**
 * The earliest moment a recovering turn may dispatch its replacement attempt.
 * Durable on the turn so that every wake (the session's own receipts and
 * outbox retries included) re-reads the same deadline instead of cutting the
 * backoff short. Only new user input after `afterSequence` ends it early.
 */
export const RECOVERY_RETRY_METADATA_KEY = "recoveryRetry";

export type SessionTurnRecoveryRetry = {
  version: 1;
  notBefore: string;
  afterSequence: number;
};

export function sessionTurnRecoveryRetryFromMetadata(
  metadata: Record<string, unknown> | null | undefined,
): SessionTurnRecoveryRetry | null {
  const value = metadata?.[RECOVERY_RETRY_METADATA_KEY];
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const retry = value as Record<string, unknown>;
  if (
    retry.version !== 1 ||
    typeof retry.notBefore !== "string" ||
    !Number.isFinite(Date.parse(retry.notBefore)) ||
    !Number.isSafeInteger(retry.afterSequence)
  ) {
    return null;
  }
  return {
    version: 1,
    notBefore: retry.notBefore,
    afterSequence: retry.afterSequence as number,
  };
}

/** Longest backoff a recovery may request; anything longer is a caller bug. */
export const SESSION_TURN_RECOVERY_RETRY_MAX_MS = 15 * 60_000;

/**
 * Until when a recovering turn is still held, or null once it may run: its
 * backoff deadline first, then, for a turn parked in a sandbox capacity line
 * since its last claim, the moment the line admits it. The wait reuses the
 * backoff's wire shape, so every workflow release already waits on it.
 */
export async function recoveryHoldUntil(
  db: Database,
  retry: SessionTurnRecoveryRetry,
  turn: { metadata: Record<string, unknown> | null | undefined; executionGeneration: number },
): Promise<string | null> {
  const nowMs = (await transactionNow(db)).getTime();
  if (nowMs < Date.parse(retry.notBefore)) return retry.notBefore;
  const wait = sandboxCapacityWaitFromMetadata(turn.metadata);
  if (!wait || wait.executionGeneration !== turn.executionGeneration) return null;
  // The line only paces: a line that cannot be read holds nobody, and its
  // failure (in a savepoint) never fails the admission peek around it.
  const admission = await db
    .transaction(
      async (savepoint) =>
        await readCapacityReleaseAdmission(savepoint, {
          line: sandboxCapacityLine(wait.backend, wait.size),
          ticket: wait.ticket,
        }),
    )
    .catch(() => null);
  if (!admission || admission.admitted) return null;
  return new Date(
    admission.nowMs + capacityReleaseHoldMs(admission.admitAtMs, admission.nowMs),
  ).toISOString();
}

export function providerRecoveryCountFromTurnMetadata(
  metadata: Record<string, unknown> | null | undefined,
): number {
  const value = metadata?.providerRecoveryCount;
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

export function metadataWithoutProviderRecoveryCount(
  metadata: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  const next = { ...(metadata ?? {}) };
  delete next.providerRecoveryCount;
  delete next.providerRecoveryStartedAt;
  delete next.providerRecoveryReason;
  delete next[PROVIDER_RECOVERY_SUSPENDED_AT];
  return next;
}

export function hasCompletedCurrentModelRequest(
  events: ReadonlyArray<
    Pick<
      typeof schema.sessionEvents.$inferSelect,
      "type" | "payload" | "payloadCodecVersion" | "turnAssociation"
    >
  >,
  requireMeaningfulOutput = false,
): boolean {
  return events.some(
    (event) =>
      event.turnAssociation === "current" &&
      event.type === "agent.model.request" &&
      sessionEventPayloadRecord(event.payload, event.payloadCodecVersion).phase === "completed" &&
      (!requireMeaningfulOutput ||
        sessionEventPayloadRecord(event.payload, event.payloadCodecVersion).meaningfulOutput ===
          true),
  );
}

type WorkerDeathRedispatchMetadata =
  | { kind: "valid"; count: number }
  | { kind: "malformed"; reason: string };

export function readWorkerDeathRedispatchMetadata(
  metadata: unknown,
): WorkerDeathRedispatchMetadata {
  if (metadata === null || metadata === undefined) {
    return { kind: "valid", count: 0 };
  }
  if (typeof metadata !== "object" || Array.isArray(metadata)) {
    return { kind: "malformed", reason: "turn metadata is not an object" };
  }
  const raw = (metadata as Record<string, unknown>).workerDeathRedispatches;
  if (raw === undefined) {
    return { kind: "valid", count: 0 };
  }
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 0) {
    return {
      kind: "malformed",
      reason: "workerDeathRedispatches is not a safe non-negative integer",
    };
  }
  return { kind: "valid", count: raw };
}

/** Consecutive attempts of a turn whose activity returned without settling it. */
export const RETURNED_ATTEMPTS_METADATA_KEY = "returnedAttempts";

/**
 * How many attempts right before `executionGeneration` returned without
 * settling the turn. A record of any older generation is another episode.
 */
export function consecutiveReturnedAttempts(
  metadata: Record<string, unknown> | null | undefined,
  executionGeneration: number,
): number {
  const value = metadata?.[RETURNED_ATTEMPTS_METADATA_KEY];
  if (!value || typeof value !== "object") return 0;
  const recorded = value as { count?: unknown; executionGeneration?: unknown };
  return recorded.executionGeneration === executionGeneration - 1 &&
    typeof recorded.count === "number" &&
    Number.isSafeInteger(recorded.count) &&
    recorded.count > 0
    ? recorded.count
    : 0;
}

/**
 * The claim's half of the pause-response rule: the candidate resumes the
 * paused turn only if it is an answer recorded for that turn after its
 * current trigger. The peek picks candidates with the same rule.
 */
export async function isPauseResponseTriggerOf(
  tx: Database,
  workspaceId: string,
  sessionId: string,
  turn: { id: string; triggerEventId: string },
  candidateTriggerEventId: string,
): Promise<boolean> {
  return (
    (await pauseResponseTrigger(tx, {
      workspaceId,
      sessionId,
      turnId: turn.id,
      triggerEventId: turn.triggerEventId,
      candidateEventId: candidateTriggerEventId,
    })) === candidateTriggerEventId
  );
}

export function sessionEventPayloadRecord(
  payload: unknown,
  payloadCodecVersion: number | null,
): Record<string, unknown> {
  const logicalPayload = fromPostgresLosslessJson(payload, payloadCodecVersion);
  return logicalPayload && typeof logicalPayload === "object" && !Array.isArray(logicalPayload)
    ? (logicalPayload as Record<string, unknown>)
    : {};
}
