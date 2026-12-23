import { lockTurnAttemptAdmissionFenceTx } from "./session-attempt-fence";
import {
  AttemptToolCall,
  AttemptToolResult,
  CODEMODE_ARGUMENTS_MAX_BYTES,
  CODEMODE_CLAIM_LEASE_MS,
  CODEMODE_RESULT_MAX_BYTES,
  CODEMODE_OPERATION_VERSION,
  CodemodeOperation,
  type AttemptToolCall as AttemptToolCallValue,
  type AttemptToolResult as AttemptToolResultValue,
  type CodemodeOperation as CodemodeOperationValue,
} from "@opengeni/contracts";
import { digestCodemodeOperationRequest } from "@opengeni/codemode";
import { and, eq, sql } from "drizzle-orm";
import { loadVerifiedAttemptToolCatalogTx } from "./attempt-tool-catalogs";
import type { Database } from "./database";
import { withRlsContext } from "./database";
import {
  fromPostgresLosslessJson,
  fromPostgresLosslessText,
  hasPostgresIncompatibleJsonStrings,
  isPostgresSafeString,
  LOSSLESS_CONTENT_CODEC_VERSION,
  toPostgresLosslessJson,
  toPostgresLosslessText,
} from "./lossless-json";
import { runIdempotentPersistenceTransaction } from "./persistence-errors";
import * as schema from "./schema";
import { sent } from "./sent-together";

const MAX_ACTIVE_CODEMODE_CALLS = 128;

export class CodemodeOperationConflictError extends Error {
  readonly code = "codemode_operation_conflict";

  constructor() {
    super("Codemode operation id is already bound to a different request");
    this.name = "CodemodeOperationConflictError";
  }
}

export class CodemodeOperationNotExecutableError extends Error {
  readonly code = "codemode_attempt_not_executable";

  constructor() {
    super("Codemode operation does not belong to the active running execution attempt");
    this.name = "CodemodeOperationNotExecutableError";
  }
}

export class CodemodeToolNotInCatalogError extends Error {
  readonly code = "codemode_tool_not_in_catalog";

  constructor() {
    super("Tool is not present in the exact execution attempt catalog");
    this.name = "CodemodeToolNotInCatalogError";
  }
}

export class CodemodeToolApprovalRequiredError extends Error {
  readonly code = "codemode_client_upgrade_required";

  constructor() {
    super(
      "This tool needs review. Upgrade the Codemode client to support durable approval handles.",
    );
    this.name = "CodemodeToolApprovalRequiredError";
  }
}

export class CodemodePayloadTooLargeError extends Error {
  readonly code = "codemode_payload_too_large";

  constructor(kind: "arguments" | "result") {
    super(`Codemode ${kind} exceed the maximum serialized size`);
    this.name = "CodemodePayloadTooLargeError";
  }
}

export class CodemodeOperationLimitError extends Error {
  readonly code = "codemode_operation_limit";
  constructor() {
    super(
      "This turn already has 128 unfinished programmatic operations. Finish or decline existing work before submitting more.",
    );
    this.name = "CodemodeOperationLimitError";
  }
}

export type SubmitCodemodeOperationInput = {
  accountId: string;
  workspaceId: string;
  sessionId: string;
  turnId: string;
  attemptId: string;
  executionGeneration: number;
  call: AttemptToolCallValue;
  durableApproval?: boolean;
  /** The machine the calling code runs on, when it is not the session's active
   *  sandbox: the signed `executionSandboxId` of a `run_on` exec's token. */
  executionSandboxId?: string | null | undefined;
};

/**
 * Bind one caller-provided operation id to one exact catalog call. Duplicate
 * submission of identical bytes is free and returns the same row; repurposing
 * the id fails. Admission reads the turn and attempt under the shared
 * admission fence, so it never queues behind other admissions on the session
 * row. A new operation consumes the turn's active-operation budget, so its
 * admission serializes per turn on the budget mutex, which it takes before any
 * row lock: a submit waiting for the mutex holds no session, turn or attempt
 * lock, and an event append of the session waits for at most the one
 * admission that holds the mutex, never for the queue behind it.
 */
export async function submitCodemodeOperation(
  db: Database,
  input: SubmitCodemodeOperationInput,
): Promise<{ operation: CodemodeOperationValue; created: boolean }> {
  const call = AttemptToolCall.parse(input.call);
  if (call.caller.kind !== "codemode") throw new CodemodeOperationNotExecutableError();
  assertJsonBytes(call.arguments, CODEMODE_ARGUMENTS_MAX_BYTES, "arguments");
  const requestDigest = digestCodemodeOperationRequest(call);
  // The whole admission is one idempotent transaction keyed by the
  // caller-owned operation id (identical bytes replay the same row), so a
  // deadlock/serialization victim rolls back completely and is retried here
  // instead of surfacing as an HTTP failure. No external effect runs inside.
  return await runIdempotentPersistenceTransaction(
    { stage: "codemode.operation.submit", maxAttempts: 3 },
    async () =>
      await withRlsContext(
        db,
        { accountId: input.accountId, workspaceId: input.workspaceId },
        async (tx) => {
          // Serialize the caller-owned id before testing for an existing row.
          // Without this fence, two first submissions can both observe absence
          // and the later insert fails its unique constraint instead of replaying.
          const lockingOperation = sent(
            tx.execute(sql`
          select pg_advisory_xact_lock(
            hashtextextended(${`codemode-operation:${input.workspaceId}:${call.operationId}`}, 0)
          )
        `),
          );
          // A replay of an existing id consumes no budget: it takes the
          // admission fence without the per-turn mutex. The operation lock
          // above keeps the id's absence stable until this transaction ends.
          const readingKnown = sent(
            tx
              .select({ operationId: schema.sessionAttemptCodemodeCalls.operationId })
              .from(schema.sessionAttemptCodemodeCalls)
              .where(eq(schema.sessionAttemptCodemodeCalls.operationId, call.operationId))
              .limit(1),
          );
          await lockingOperation;
          const [known] = await readingKnown;
          // A stored catalog never changes, so it is read and verified before
          // the turn's mutex rather than while other calls wait for it.
          const catalog = known
            ? null
            : await loadVerifiedAttemptToolCatalogTx(tx, {
                workspaceId: input.workspaceId,
                attemptId: input.attemptId,
                digest: call.catalogDigest,
              });
          // The per-turn budget mutex comes before every row lock. Taken
          // after the shared admission fence, each submit queued on it kept
          // the session, turn and attempt share-locked while it waited, so
          // a burst of parallel calls held off the session's event appends
          // (which lock those rows for update) until the whole queue had
          // drained. It covers the count and insert below until commit, and
          // everything up to the insert is sent behind it at once.
          const lockingBudget = known
            ? null
            : sent(
                tx.execute(sql`
          select pg_advisory_xact_lock(
            hashtextextended(${`codemode-turn-budget:${input.workspaceId}:${input.turnId}`}, 0)
          )
        `),
              );
          let readingExisting!: ReturnType<typeof lockCodemodeCall>;
          let readingActive!: ReturnType<typeof readActiveCodemodeCalls>;
          const fencing = sent(
            lockTurnAttemptAdmissionFenceTx(tx, {
              ...input,
              behindLocks: () => {
                readingExisting = lockCodemodeCall(tx, call.operationId);
                // Under the budget mutex; completed receipts never consume it.
                readingActive = readActiveCodemodeCalls(tx, input);
              },
            }),
          );
          await lockingBudget;
          const fence = await fencing;
          if (
            !fence.allowed ||
            fence.turn.accountId !== input.accountId ||
            fence.turn.status !== "running"
          )
            throw new CodemodeOperationNotExecutableError();
          const [existing] = await readingExisting;
          if (existing) {
            assertExistingRequest(existing, input, requestDigest);
            return { operation: mapCodemodeOperation(existing), created: false };
          }
          if (known) {
            // Removed after the first read (its turn's cascade). Nothing to
            // replay; the next attempt re-reads and takes the budget mutex.
            throw new CodemodeOperationNotExecutableError();
          }

          if (!catalog) throw new CodemodeOperationNotExecutableError();
          if (
            catalog.accountId !== input.accountId ||
            catalog.workspaceId !== input.workspaceId ||
            catalog.sessionId !== input.sessionId ||
            catalog.turnId !== input.turnId ||
            catalog.attemptId !== input.attemptId ||
            catalog.executionGeneration !== input.executionGeneration
          ) {
            throw new CodemodeOperationNotExecutableError();
          }
          const catalogEntry = catalog.entries.find(
            (entry) =>
              entry.identity.serverId === call.identity.serverId &&
              entry.identity.toolName === call.identity.toolName,
          );
          if (!catalogEntry) {
            throw new CodemodeToolNotInCatalogError();
          }
          if (catalogEntry.approval === "human" && input.durableApproval !== true) {
            throw new CodemodeToolApprovalRequiredError();
          }

          const active = await readingActive;
          if (active.length >= MAX_ACTIVE_CODEMODE_CALLS) throw new CodemodeOperationLimitError();

          const [created] = await tx
            .insert(schema.sessionAttemptCodemodeCalls)
            .values({
              operationId: call.operationId,
              accountId: input.accountId,
              workspaceId: input.workspaceId,
              sessionId: input.sessionId,
              turnId: input.turnId,
              attemptId: input.attemptId,
              executionGeneration: input.executionGeneration,
              catalogDigest: call.catalogDigest,
              requestDigest,
              durableApproval: input.durableApproval === true,
              serverId: call.identity.serverId,
              toolName: call.identity.toolName,
              arguments: call.arguments,
              callerSubjectId: call.caller.subjectId,
              ...(input.executionSandboxId
                ? { callerExecutionSandboxId: input.executionSandboxId }
                : {}),
            })
            .returning();
          if (!created) throw new Error("Failed to create Codemode operation");
          return { operation: mapCodemodeOperation(created), created: true };
        },
      ),
  );
}

export async function getCodemodeOperation(
  db: Database,
  input: { accountId: string; workspaceId: string; attemptId: string; operationId: string },
): Promise<CodemodeOperationValue | null> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const [row] = await scopedDb
        .select()
        .from(schema.sessionAttemptCodemodeCalls)
        .where(
          and(
            eq(schema.sessionAttemptCodemodeCalls.operationId, input.operationId),
            sql`coalesce(${schema.sessionAttemptCodemodeCalls.executionAttemptId}, ${schema.sessionAttemptCodemodeCalls.attemptId}) = ${input.attemptId}`,
          ),
        )
        .limit(1);
      return row ? mapCodemodeOperation(row) : null;
    },
  );
}

/**
 * The machine a session's Codemode call came from, when its code ran on an
 * enrolled machine other than the session's active sandbox (a `run_on` exec).
 * Null for every other call, including model calls whose ids name no row.
 */
export async function getCodemodeCallExecutionSandboxId(
  db: Database,
  input: { accountId: string; workspaceId: string; sessionId: string; operationId: string },
): Promise<string | null> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const [row] = await scopedDb
        .select({
          executionSandboxId: schema.sessionAttemptCodemodeCalls.callerExecutionSandboxId,
        })
        .from(schema.sessionAttemptCodemodeCalls)
        .where(
          and(
            eq(schema.sessionAttemptCodemodeCalls.operationId, input.operationId),
            eq(schema.sessionAttemptCodemodeCalls.workspaceId, input.workspaceId),
            eq(schema.sessionAttemptCodemodeCalls.sessionId, input.sessionId),
          ),
        )
        .limit(1);
      return row?.executionSandboxId ?? null;
    },
  );
}

export type ClaimCodemodeOperationResult =
  | {
      status: "claimed";
      operation: CodemodeOperationValue;
      claimId: string;
      reclaimed: boolean;
    }
  | { status: "execution_owner_lost"; operation: CodemodeOperationValue; claimId: string }
  | { status: "already_running" | "terminal"; operation: CodemodeOperationValue }
  | { status: "rejected"; operation: CodemodeOperationValue | null };

/** Exactly one worker may cross the side-effect boundary for an operation. */
export async function claimCodemodeOperation(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    turnId: string;
    attemptId: string;
    executionGeneration: number;
    catalogDigest: string;
    operationId: string;
    claimId: string;
    now?: Date;
    claimLeaseMs?: number;
  },
): Promise<ClaimCodemodeOperationResult> {
  // Pure database transaction keyed by the caller's claim id; a rolled-back
  // deadlock victim committed nothing and is safe to repeat.
  return await runIdempotentPersistenceTransaction(
    { stage: "codemode.operation.claim", maxAttempts: 3 },
    async () =>
      await withRlsContext(
        db,
        { accountId: input.accountId, workspaceId: input.workspaceId },
        async (tx) => {
          let readingRow!: ReturnType<typeof lockCodemodeCall>;
          const fence = await lockTurnAttemptAdmissionFenceTx(tx, {
            ...input,
            behindLocks: () => {
              readingRow = lockCodemodeCall(tx, input.operationId);
            },
          });
          if (
            !fence.allowed ||
            fence.turn.accountId !== input.accountId ||
            fence.turn.status !== "running"
          )
            return { status: "rejected", operation: null };
          let [row] = await readingRow;
          if (!row || !operationMatchesAuthority(row, input)) {
            return { status: "rejected", operation: row ? mapCodemodeOperation(row) : null };
          }
          const now = input.now ?? new Date();
          const claimExpiresAt = new Date(now.getTime() + boundedClaimLeaseMs(input.claimLeaseMs));
          let reclaimed = false;
          if (row.state === "running") {
            if (!row.claimExpiresAt || row.claimExpiresAt.getTime() > now.getTime()) {
              return { status: "already_running", operation: mapCodemodeOperation(row) };
            }
            if (row.executionStartedAt) {
              if (!row.claimId) {
                throw new Error("Codemode running operation is missing its claim id");
              }
              return {
                status: "execution_owner_lost",
                operation: mapCodemodeOperation(row),
                claimId: row.claimId,
              };
            }
            const [requeued] = await tx
              .update(schema.sessionAttemptCodemodeCalls)
              .set({
                state: "queued",
                claimId: null,
                claimedAt: null,
                claimExpiresAt: null,
                updatedAt: now,
              })
              .where(
                and(
                  eq(schema.sessionAttemptCodemodeCalls.operationId, input.operationId),
                  eq(schema.sessionAttemptCodemodeCalls.state, "running"),
                  eq(schema.sessionAttemptCodemodeCalls.claimId, row.claimId!),
                ),
              )
              .returning();
            if (!requeued) throw new Error("Codemode expired claim recovery lost its row lock");
            row = requeued;
            reclaimed = true;
          }
          if (row.state === "waiting_for_approval")
            return { status: "terminal", operation: mapCodemodeOperation(row) };
          if (isTerminalState(row.state))
            return { status: "terminal", operation: mapCodemodeOperation(row) };

          const [claimed] = await tx
            .update(schema.sessionAttemptCodemodeCalls)
            .set({
              state: "running",
              claimId: input.claimId,
              claimedAt: now,
              claimExpiresAt,
              updatedAt: now,
            })
            .where(
              and(
                eq(schema.sessionAttemptCodemodeCalls.operationId, input.operationId),
                eq(schema.sessionAttemptCodemodeCalls.state, "queued"),
              ),
            )
            .returning();
          if (!claimed) throw new Error("Codemode operation claim lost its row lock");
          return {
            status: "claimed",
            operation: mapCodemodeOperation(claimed),
            claimId: input.claimId,
            reclaimed,
          };
        },
      ),
  );
}

/** Durable side-effect boundary. A stale claim before this marker may be retried. */
export async function markCodemodeOperationExecutionStarted(
  db: Database,
  input: CodemodeCompletionAuthority & { now?: Date; claimLeaseMs?: number },
): Promise<boolean> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (tx) => {
      const [operation] = await tx
        .select()
        .from(schema.sessionAttemptCodemodeCalls)
        .where(eq(schema.sessionAttemptCodemodeCalls.operationId, input.operationId))
        .limit(1);
      if (
        !operation ||
        operation.accountId !== input.accountId ||
        (operation.executionAttemptId ?? operation.attemptId) !== input.attemptId
      )
        return false;
      const fence = await lockTurnAttemptAdmissionFenceTx(tx, {
        workspaceId: input.workspaceId,
        sessionId: operation.sessionId,
        turnId: operation.turnId,
        attemptId: input.attemptId,
        executionGeneration: operation.executionAttemptGeneration ?? operation.executionGeneration,
      });
      if (!fence.allowed || fence.turn.status !== "running") return false;
      const now = input.now ?? new Date();
      const rows = await tx
        .update(schema.sessionAttemptCodemodeCalls)
        .set({
          executionStartedAt: sql`coalesce(${schema.sessionAttemptCodemodeCalls.executionStartedAt}, now())`,
          claimExpiresAt: new Date(now.getTime() + boundedClaimLeaseMs(input.claimLeaseMs)),
          updatedAt: now,
        })
        .where(
          and(
            eq(schema.sessionAttemptCodemodeCalls.operationId, input.operationId),
            sql`coalesce(${schema.sessionAttemptCodemodeCalls.executionAttemptId}, ${schema.sessionAttemptCodemodeCalls.attemptId}) = ${input.attemptId}`,
            eq(schema.sessionAttemptCodemodeCalls.state, "running"),
            eq(schema.sessionAttemptCodemodeCalls.claimId, input.claimId),
          ),
        )
        .returning({ id: schema.sessionAttemptCodemodeCalls.operationId });
      return rows.length === 1;
    },
  );
}

export async function renewCodemodeOperationClaim(
  db: Database,
  input: CodemodeCompletionAuthority & { now?: Date; claimLeaseMs?: number },
): Promise<boolean> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const now = input.now ?? new Date();
      const rows = await scopedDb
        .update(schema.sessionAttemptCodemodeCalls)
        .set({
          claimExpiresAt: new Date(now.getTime() + boundedClaimLeaseMs(input.claimLeaseMs)),
          updatedAt: now,
        })
        .where(
          and(
            eq(schema.sessionAttemptCodemodeCalls.operationId, input.operationId),
            sql`coalesce(${schema.sessionAttemptCodemodeCalls.executionAttemptId}, ${schema.sessionAttemptCodemodeCalls.attemptId}) = ${input.attemptId}`,
            eq(schema.sessionAttemptCodemodeCalls.state, "running"),
            eq(schema.sessionAttemptCodemodeCalls.claimId, input.claimId),
          ),
        )
        .returning({ id: schema.sessionAttemptCodemodeCalls.operationId });
      return rows.length === 1;
    },
  );
}

export async function completeCodemodeOperation(
  db: Database,
  input: CodemodeCompletionAuthority & { result: AttemptToolResultValue },
): Promise<boolean> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => await completeCodemodeOperationInTransaction(scopedDb, input),
  );
}

/** Internal transaction primitive used when the terminal timeline event must commit atomically. */
export async function completeCodemodeOperationInTransaction(
  tx: Database,
  input: CodemodeCompletionAuthority & { result: AttemptToolResultValue },
): Promise<boolean> {
  const result = AttemptToolResult.parse(input.result);
  assertJsonBytes(result, CODEMODE_RESULT_MAX_BYTES, "result");
  return await settleClaimedCodemodeOperationInTransaction(tx, input, {
    state: "completed",
    result,
    errorCode: null,
    errorMessage: null,
  });
}

export async function failCodemodeOperation(
  db: Database,
  input: CodemodeCompletionAuthority & {
    state: "failed" | "outcome_unknown";
    errorCode: string;
    errorMessage: string;
  },
): Promise<boolean> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => await failCodemodeOperationInTransaction(scopedDb, input),
  );
}

/** Internal transaction primitive used when the terminal timeline event must commit atomically. */
export async function failCodemodeOperationInTransaction(
  tx: Database,
  input: CodemodeCompletionAuthority & {
    state: "failed" | "outcome_unknown";
    errorCode: string;
    errorMessage: string;
  },
): Promise<boolean> {
  return await settleClaimedCodemodeOperationInTransaction(tx, input, {
    state: input.state,
    result: null,
    errorCode: boundedText(input.errorCode, 128),
    errorMessage: boundedText(input.errorMessage, 4_096),
  });
}

export async function cancelQueuedCodemodeOperationsForAttempt(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    attemptId: string;
    reason: string;
  },
): Promise<number> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const now = new Date();
      const rows = await scopedDb
        .update(schema.sessionAttemptCodemodeCalls)
        .set({
          state: "cancelled",
          ...encodeCodemodeOutcome({
            result: null,
            errorCode: "attempt_ended",
            errorMessage: boundedText(input.reason, 4_096),
          }),
          completedAt: now,
          updatedAt: now,
        })
        .where(
          and(
            sql`coalesce(${schema.sessionAttemptCodemodeCalls.executionAttemptId}, ${schema.sessionAttemptCodemodeCalls.attemptId}) = ${input.attemptId}`,
            eq(schema.sessionAttemptCodemodeCalls.state, "queued"),
          ),
        )
        .returning({ id: schema.sessionAttemptCodemodeCalls.operationId });
      return rows.length;
    },
  );
}

type CodemodeCompletionAuthority = {
  accountId: string;
  workspaceId: string;
  attemptId: string;
  operationId: string;
  claimId: string;
};

type CodemodeOutcome = {
  result: AttemptToolResultValue | null;
  errorCode: string | null;
  errorMessage: string | null;
};

/** Keep all previously representable values literal for rolling readers. */
function encodeCodemodeOutcome(outcome: CodemodeOutcome) {
  const { result, errorCode, errorMessage } = outcome;
  if (
    !hasPostgresIncompatibleJsonStrings(result) &&
    (errorCode === null || isPostgresSafeString(errorCode)) &&
    (errorMessage === null || isPostgresSafeString(errorMessage))
  ) {
    return { ...outcome, outcomeCodecVersion: null };
  }
  return {
    result: toPostgresLosslessJson(result) as AttemptToolResultValue | null,
    errorCode: errorCode === null ? null : toPostgresLosslessText(errorCode),
    errorMessage: errorMessage === null ? null : toPostgresLosslessText(errorMessage),
    outcomeCodecVersion: LOSSLESS_CONTENT_CODEC_VERSION,
  };
}

async function settleClaimedCodemodeOperationInTransaction(
  tx: Database,
  input: CodemodeCompletionAuthority,
  settlement: CodemodeOutcome & { state: "completed" | "failed" | "outcome_unknown" },
): Promise<boolean> {
  const now = new Date();
  const rows = await tx
    .update(schema.sessionAttemptCodemodeCalls)
    .set({
      state: settlement.state,
      ...encodeCodemodeOutcome(settlement),
      completedAt: now,
      updatedAt: now,
    })
    .where(
      and(
        eq(schema.sessionAttemptCodemodeCalls.operationId, input.operationId),
        sql`coalesce(${schema.sessionAttemptCodemodeCalls.executionAttemptId}, ${schema.sessionAttemptCodemodeCalls.attemptId}) = ${input.attemptId}`,
        eq(schema.sessionAttemptCodemodeCalls.state, "running"),
        eq(schema.sessionAttemptCodemodeCalls.claimId, input.claimId),
      ),
    )
    .returning({ id: schema.sessionAttemptCodemodeCalls.operationId });
  return rows.length === 1;
}

function assertExistingRequest(
  row: typeof schema.sessionAttemptCodemodeCalls.$inferSelect,
  input: SubmitCodemodeOperationInput,
  requestDigest: string,
): void {
  if (
    row.accountId !== input.accountId ||
    row.workspaceId !== input.workspaceId ||
    row.sessionId !== input.sessionId ||
    row.turnId !== input.turnId ||
    row.attemptId !== input.attemptId ||
    row.executionGeneration !== input.executionGeneration ||
    row.catalogDigest !== input.call.catalogDigest ||
    row.requestDigest !== requestDigest ||
    row.durableApproval !== (input.durableApproval === true)
  ) {
    throw new CodemodeOperationConflictError();
  }
}

/** Locks one call's row, sent at once. */
function lockCodemodeCall(tx: Database, operationId: string) {
  return sent(
    tx
      .select()
      .from(schema.sessionAttemptCodemodeCalls)
      .where(eq(schema.sessionAttemptCodemodeCalls.operationId, operationId))
      .for("update")
      .limit(1),
  );
}

/** The turn's unfinished calls, up to its budget, sent at once. */
function readActiveCodemodeCalls(tx: Database, input: { workspaceId: string; turnId: string }) {
  return sent(
    tx
      .select({ operationId: schema.sessionAttemptCodemodeCalls.operationId })
      .from(schema.sessionAttemptCodemodeCalls)
      .where(
        and(
          eq(schema.sessionAttemptCodemodeCalls.workspaceId, input.workspaceId),
          eq(schema.sessionAttemptCodemodeCalls.turnId, input.turnId),
          sql`${schema.sessionAttemptCodemodeCalls.state} in ('queued', 'running', 'waiting_for_approval')`,
        ),
      )
      .limit(MAX_ACTIVE_CODEMODE_CALLS),
  );
}

function operationMatchesAuthority(
  row: typeof schema.sessionAttemptCodemodeCalls.$inferSelect,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    turnId: string;
    attemptId: string;
    executionGeneration: number;
    catalogDigest: string;
  },
): boolean {
  return (
    row.accountId === input.accountId &&
    row.workspaceId === input.workspaceId &&
    row.sessionId === input.sessionId &&
    row.turnId === input.turnId &&
    (row.executionAttemptId ?? row.attemptId) === input.attemptId &&
    (row.executionAttemptGeneration ?? row.executionGeneration) === input.executionGeneration &&
    (row.executionCatalogDigest ?? row.catalogDigest) === input.catalogDigest
  );
}

export function mapCodemodeOperation(
  row: typeof schema.sessionAttemptCodemodeCalls.$inferSelect,
): CodemodeOperationValue {
  return CodemodeOperation.parse({
    version: CODEMODE_OPERATION_VERSION,
    operationId: row.operationId,
    accountId: row.accountId,
    workspaceId: row.workspaceId,
    sessionId: row.sessionId,
    turnId: row.turnId,
    attemptId: row.attemptId,
    executionGeneration: row.executionGeneration,
    catalogDigest: row.catalogDigest,
    requestDigest: row.requestDigest,
    identity: { serverId: row.serverId, toolName: row.toolName },
    arguments: row.arguments,
    caller: { kind: "codemode", subjectId: row.callerSubjectId },
    state: row.state,
    ...(row.durableApproval ? { durableApproval: true } : {}),
    ...(row.approvalRequestId ? { approvalRequestId: row.approvalRequestId } : {}),
    result: fromPostgresLosslessJson(row.result, row.outcomeCodecVersion),
    errorCode:
      row.errorCode === null
        ? null
        : fromPostgresLosslessText(row.errorCode, row.outcomeCodecVersion),
    errorMessage:
      row.errorMessage === null
        ? null
        : fromPostgresLosslessText(row.errorMessage, row.outcomeCodecVersion),
    createdAt: row.createdAt.toISOString(),
    claimedAt: row.claimedAt?.toISOString() ?? null,
    executionStartedAt: row.executionStartedAt?.toISOString() ?? null,
    completedAt: row.completedAt?.toISOString() ?? null,
    updatedAt: row.updatedAt.toISOString(),
  });
}

function isTerminalState(state: string): boolean {
  return ["completed", "failed", "outcome_unknown", "cancelled"].includes(state);
}

function assertJsonBytes(value: unknown, maximum: number, kind: "arguments" | "result"): void {
  if (new TextEncoder().encode(JSON.stringify(value)).byteLength > maximum) {
    throw new CodemodePayloadTooLargeError(kind);
  }
}

function boundedText(value: string, maximum: number): string {
  const normalized = value.trim() || "Codemode operation failed";
  return normalized.length <= maximum ? normalized : normalized.slice(0, maximum);
}

function boundedClaimLeaseMs(value: number | undefined): number {
  const candidate = value ?? CODEMODE_CLAIM_LEASE_MS;
  if (!Number.isSafeInteger(candidate) || candidate < 1_000 || candidate > 10 * 60_000) {
    throw new Error("Codemode claim lease must be between 1 second and 10 minutes");
  }
  return candidate;
}
