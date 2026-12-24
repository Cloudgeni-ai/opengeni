import {
  type FirstPartyMcpToolName,
  type McpServerConnectionRef,
  type Permission,
  type ResolvedAgentConfig,
  type ResourceRef,
  SESSION_EVENT_RAW_DELTA_TYPES,
  type Session,
  type SessionEvent,
  type SessionEventType,
  type SessionMcpApprovalPolicy,
  type SessionRemovedRepository,
  type SessionSkill,
  type SessionStatus,
  type SessionToolPolicy,
  type SessionTurn,
  type ToolRef,
  secretUseApprovalHumanInput,
  secretUseApprovalQuestionId,
} from "@opengeni/contracts";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import * as schema from "../schema";
import { canonicalSecretPermissions } from "../canonical-secret-permissions";
import {
  CODEX_CAPACITY_RECOVERY_KEY,
  clearCodexCapacityRecovery,
} from "../codex-capacity-recovery";
import {
  type Database,
  isTransactionHandle,
  retrySessionActivityRls,
  retryWorkspacePersistence,
  withWorkspaceRls,
  withWorkspaceSessionActivityRls,
} from "../database";
import { proveTenant, throwTenantRefusal } from "../database/tenant-proof";
import { withLosslessContentWriteVersion } from "../lossless-json";
import {
  type IdempotentPersistenceTransactionOptions,
  isRetryablePersistenceSqlState,
  isSchemaChangePersistenceSqlState,
  nestedPostgresSqlState,
  runIdempotentPersistenceTransaction,
} from "../persistence-errors";
import { PROVIDER_RECOVERY_SUSPENDED_AT } from "../provider-recovery-clock";
import type { SessionEventProjection } from "../scheduled-tasks/authority";
import { type SecretUseApprovalRow, secretUseApprovalView } from "../secret-use-approvals";
import {
  type TurnAttemptEventFenceResult,
  type TurnAttemptFenceResult,
  type SentTurnAttemptWriteFence,
  lockTurnAttemptWriteFenceTx,
  sendTurnAttemptWriteFence,
} from "../session-attempt-fence";
import { type LaterAnswers, sent } from "../sent-together";
import { lockSessionEventWriteRows } from "../session-control/write-lock";
import { withBoundSessionEventPayloads } from "../session-event-write-bounds";
import {
  projectSessionRealtimeDelegationProgressInTransaction,
  sessionRealtimeProgressAudience,
} from "../session-realtime-ledger/outbound";
import { collectSessionSkillSets, storeSessionSkills } from "../session-skill-sets";
import { withoutRepeatedTurnFinalAnswersTx } from "../session-turn-final-answer";
import { mapSessionTurn } from "../session-turn-mapping";
import { timeOrderedUuid } from "../time-ordered-uuid";
import { advanceChildIdleEpisodeTx } from "./child-outbox";
import { mapEvent } from "./event-rows";
import {
  SessionToolPolicyVersionConflictError,
  type UpdateSessionMcpApprovalPolicyResult,
  type UpdateSessionMcpServerCredentialsInput,
  type UpdateSessionMcpServerCredentialsResult,
  updateSessionMcpApprovalPolicyInTransaction,
  updateSessionMcpServerCredentialsInTransaction,
} from "./mcp-servers";
import type { SessionRowWithSkills } from "./row-types";
import {
  mapSessionWithControl,
  readSessionSkills,
  sessionActivityFromEventCursor,
} from "./session-rows";
import {
  hasCompletedCurrentModelRequest,
  metadataWithoutProviderRecoveryCount,
  providerRecoveryCountFromTurnMetadata,
} from "./turn-metadata";
import {
  type CanonicalTurnStartupMilestoneReceipt,
  type StartupEvent,
  canonicalTurnStartupMilestonesForInsertedEvents,
} from "./turn-startup-milestones";

/** What PostgreSQL answers every statement behind the one that failed. */
const IN_FAILED_TRANSACTION = "25P02";

export type SessionEventMutation<Projection extends "full" | "event" = "full"> = {
  (
    tx: Database,
    fence: Projection extends "event" ? TurnAttemptEventFenceResult : TurnAttemptFenceResult,
    /** For answers the mutation need not wait for itself. */
    later: LaterAnswers,
  ): Promise<boolean>;
  /**
   * Sends the locks and reads the mutation starts with right behind the fence,
   * so that all of them are one wait. It is called anew for every try of the
   * transaction, and not at all where nothing can leave early. It reads what
   * was there before any mutation of this append: a call and its own result
   * never share one.
   */
  sendFirst?: ((opening: Database) => void) | undefined;
};

/** Several mutations as one: in this order, up to the first that does not apply. */
export function sessionEventMutationsInOrder<Projection extends "full" | "event">(
  mutations: ReadonlyArray<SessionEventMutation<Projection>>,
): SessionEventMutation<Projection> {
  const inOrder: SessionEventMutation<Projection> = async (tx, fence, later) => {
    for (const mutate of mutations) {
      if (!(await mutate(tx, fence, later))) return false;
    }
    return true;
  };
  inOrder.sendFirst = (opening) => {
    for (const mutate of mutations) mutate.sendFirst?.(opening);
  };
  return inOrder;
}

/** Plain callbacks retain full rows; checkpoints may explicitly request only fence fields. */
export type SessionEventMutationInput =
  | SessionEventMutation
  | {
      rowProjection: "event";
      mutate: SessionEventMutation<"event">;
      project?: SessionEventProjection;
    };

export type AppendEventInput = {
  type: SessionEventType;
  payload?: unknown;
  /**
   * Server-created retained-output evidence for canonical audit truncation.
   * Producer payload fields are never trusted as evidence.
   */
  retainedOutputEvidence?: unknown;
  clientEventId?: string;
  turnId?: string | null;
  turnGeneration?: number | null;
  turnAttemptId?: string | null;
  turnAssociation?: "current" | "late_rejected" | "duplicate" | null;
  duplicateOfEventId?: string | null;
  duplicateReason?: string | null;
  producerId?: string;
  producerSeq?: number;
  occurredAt?: Date;
};

const SESSION_EVENT_RAW_DELTA_TYPE_SET: ReadonlySet<string> = new Set(
  SESSION_EVENT_RAW_DELTA_TYPES,
);

export function sessionEventRawLaneEnabled(
  value = process.env.OPENGENI_SESSION_EVENT_RAW_LANE_ENABLED,
): boolean {
  return !["0", "false", "off", "disabled"].includes(value?.trim().toLowerCase() ?? "");
}

/** Raw streaming fragments advance the durable sequence, not monitoring activity. */
function sessionEventTypesAdvanceActivity(inputs: ReadonlyArray<{ type: string }>): boolean {
  return inputs.some((input) => !SESSION_EVENT_RAW_DELTA_TYPE_SET.has(input.type));
}

function sessionMutationAdvancesActivity(update: {
  resources?: ResourceRef[];
  removedRepositories?: SessionRemovedRepository[];
  tools?: ToolRef[];
  firstPartyMcpTools?: FirstPartyMcpToolName[];
  agentConfig?: ResolvedAgentConfig | null;
  instructions?: string | null;
  skills?: SessionSkill[];
  toolPolicy?: SessionToolPolicy;
  toolPolicyVersion?: number;
  expectedToolPolicyVersion?: number;
  model?: string;
  metadata?: Record<string, unknown>;
  status?: SessionStatus;
  activeTurnId?: string | null;
}): boolean {
  return Object.values(update).some((value) => value !== undefined);
}

export async function withWorkspaceSessionEventActivityRls<T>(
  db: Database,
  workspaceId: string,
  advancesActivity: boolean,
  fn: (db: Database) => Promise<T>,
): Promise<T> {
  return advancesActivity
    ? await withWorkspaceSessionActivityRls(db, workspaceId, fn)
    : await withWorkspaceRls(db, workspaceId, fn);
}

export async function retryWorkspaceSessionEventActivityPersistence<T>(
  db: Database,
  workspaceId: string,
  advancesActivity: boolean,
  options: IdempotentPersistenceTransactionOptions,
  fn: (db: Database) => Promise<T>,
): Promise<T> {
  return advancesActivity
    ? await retrySessionActivityRls(db, workspaceId, options, fn)
    : await retryWorkspacePersistence(db, workspaceId, options, fn);
}

/**
 * A raw attempt event can become semantic only after its attempt fence is
 * locked (for example, a late delta is retained as rejected audit evidence).
 * Abort that no-activity transaction before any event write and repeat it at
 * the outer session-activity boundary. The mutation callback is deliberately
 * transaction-local and idempotent, so the rollback cannot leak an effect.
 */
class SessionSemanticWriteEscalation extends Error {
  readonly name = "SessionSemanticWriteEscalation";
}

export async function appendSessionEvents(
  db: Database,
  workspaceId: string,
  sessionId: string,
  inputs: AppendEventInput[],
  options: {
    /** Checked under the chat's event lock; false appends nothing. */
    onlyIf?: ((tx: Database) => Promise<boolean>) | undefined;
  } = {},
): Promise<SessionEvent[]> {
  if (inputs.length === 0) {
    return [];
  }
  const persistence = {
    stage: "session_events.append_generic",
    eventTypes: inputs.map((input) => input.type),
    maxAttempts: 3,
  };
  return await retryWorkspaceSessionEventActivityPersistence(
    db,
    workspaceId,
    sessionEventTypesAdvanceActivity(inputs),
    persistence,
    async (scopedDb) => {
      return await scopedDb.transaction(async (tx) => {
        const turnIds = inputs
          .map((input) => input.turnId)
          .filter((id): id is string => typeof id === "string");
        const attemptIds = inputs
          .map((input) => input.turnAttemptId)
          .filter((id): id is string => typeof id === "string");
        const locks = await lockSessionEventWriteRows(tx as unknown as Database, {
          rowProjection: "event",
          workspaceId,
          controlLock: "none",
          sessionIds: [sessionId],
          turnIds,
          attemptIds,
        });
        const row = locks.sessions[0];
        if (!row) {
          throw new Error(`Session not found: ${sessionId}`);
        }
        if (options.onlyIf && !(await options.onlyIf(tx as unknown as Database))) return [];
        let sequence = row.lastSequence;
        const values = inputs.map((input) => ({
          accountId: row.accountId,
          workspaceId: row.workspaceId,
          sessionId,
          sequence: ++sequence,
          type: input.type,
          payload: input.payload ?? {},
          clientEventId: input.clientEventId ?? null,
          turnId: input.turnId ?? null,
          turnGeneration: input.turnGeneration ?? null,
          turnAttemptId: input.turnAttemptId ?? null,
          turnAssociation: input.turnAssociation ?? (input.turnId ? "current" : null),
          duplicateOfEventId: input.duplicateOfEventId ?? null,
          duplicateReason: input.duplicateReason ?? null,
          producerId: input.producerId ?? null,
          producerSeq: input.producerSeq ?? null,
          occurredAt: input.occurredAt ?? new Date(),
        }));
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
        return inserted.map(mapEvent);
      });
    },
  );
}

/**
 * Durable attempt fence for activity-produced events. A cancelled or replaced
 * attempt may still flush SDK callbacks after Temporal cancellation; those late
 * events remain associated with their producer in logs but are not admitted to
 * the current durable timeline once the turn row moved generation or terminal.
 */
export async function appendSessionEventsForTurnAttempt(
  db: Database,
  workspaceId: string,
  sessionId: string,
  turnId: string,
  executionGeneration: number,
  attemptId: string,
  inputs: AppendEventInput[],
  observer?: SessionEventAppendObserver,
  mutate?: SessionEventMutationInput,
): Promise<{
  events: SessionEvent[];
  accepted: boolean;
  canonicalStartupMilestones: CanonicalTurnStartupMilestoneReceipt[];
}> {
  if (inputs.length === 0) {
    return { events: [], accepted: true, canonicalStartupMilestones: [] };
  }
  const result = await mutateAndAppendSessionEventsForTurnAttempt(
    db,
    workspaceId,
    sessionId,
    turnId,
    executionGeneration,
    attemptId,
    inputs,
    mutate,
    observer,
  );
  return {
    events: result.events,
    accepted: result.accepted,
    canonicalStartupMilestones: result.canonicalStartupMilestones,
  };
}

export type SessionEventAppendClass = "raw" | "semantic" | "mixed";

/**
 * Post Opengeni's own approval card for a blocked secret use, in the chat of
 * the exact attempt that was blocked. The card is a `secret_use_approval`
 * human-input request: its `session.humanInput.requested` event shows it in
 * the chat and Slack thread and opens the person's inbox item and phone
 * notification, and it stays answerable after the turn. A request that
 * already has a pending card is not posted again, so an identical blocked
 * use never notifies twice. Returns whether the person has been asked; false
 * only when this attempt no longer owns the chat or the request was decided.
 */
export async function postSecretUseApprovalCard(
  db: Database,
  input: {
    workspaceId: string;
    sessionId: string;
    turnId: string;
    attemptId: string;
    executionGeneration: number;
    approval: SecretUseApprovalRow;
  },
): Promise<{ asked: boolean; requestId: string | null; events: SessionEvent[] }> {
  const card = secretUseApprovalHumanInput(secretUseApprovalView(input.approval));
  const toolCallId = secretUseApprovalQuestionId(input.approval.id);
  const requestId = crypto.randomUUID();
  let existingId: string | null = null;
  const result = await mutateAndAppendSessionEventsForTurnAttempt(
    db,
    input.workspaceId,
    input.sessionId,
    input.turnId,
    input.executionGeneration,
    input.attemptId,
    [
      {
        type: "session.humanInput.requested",
        payload: {
          request: {
            id: requestId,
            questions: card.questions,
            allowSkip: false,
            expiresAt: null,
            origin: "secret_use_approval",
          },
        },
      },
    ],
    {
      rowProjection: "event",
      // The attempt fence holds the session row, which also serializes the
      // answer path: the request's state read here is current.
      mutate: async (tx, fence) => {
        existingId = null;
        const [existing] = await tx
          .select({ id: schema.sessionHumanInputRequests.id })
          .from(schema.sessionHumanInputRequests)
          .where(
            and(
              eq(schema.sessionHumanInputRequests.workspaceId, input.workspaceId),
              eq(schema.sessionHumanInputRequests.sessionId, input.sessionId),
              eq(schema.sessionHumanInputRequests.toolCallId, toolCallId),
              eq(schema.sessionHumanInputRequests.origin, "secret_use_approval"),
              eq(schema.sessionHumanInputRequests.status, "pending"),
            ),
          )
          .limit(1);
        if (existing) {
          existingId = existing.id;
          return false;
        }
        if (!fence.allowed || !fence.session) return false;
        const [approval] = await tx
          .select({ status: schema.secretUseApprovals.status })
          .from(schema.secretUseApprovals)
          .where(
            and(
              eq(schema.secretUseApprovals.workspaceId, input.workspaceId),
              eq(schema.secretUseApprovals.id, input.approval.id),
            ),
          )
          .limit(1);
        if (approval?.status !== "pending") return false;
        const inserted = await tx
          .insert(schema.sessionHumanInputRequests)
          .values({
            id: requestId,
            accountId: fence.session.accountId,
            workspaceId: input.workspaceId,
            sessionId: input.sessionId,
            turnId: input.turnId,
            turnGeneration: input.executionGeneration,
            creationAttemptId: input.attemptId,
            toolCallId,
            origin: "secret_use_approval",
            questions: card.questions,
            allowSkip: false,
            expiresAt: null,
          })
          .onConflictDoNothing()
          .returning({ id: schema.sessionHumanInputRequests.id });
        return inserted.length > 0;
      },
    },
  );
  if (result.mutationApplied) return { asked: true, requestId, events: result.events };
  return { asked: existingId !== null, requestId: existingId, events: [] };
}

function modelUsageSourceKey(input: { type: string; payload?: unknown }): string | null {
  if (input.type !== "agent.model.usage" || !input.payload || typeof input.payload !== "object") {
    return null;
  }
  const value = (input.payload as Record<string, unknown>).sourceKey;
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** The turn's stored usage events with one of these source keys. */
function currentUsageEvents(
  db: Database,
  scope: { workspaceId: string; sessionId: string; turnId: string },
  sourceKeys: string[],
) {
  return db
    .select({ id: schema.sessionEvents.id, payload: schema.sessionEvents.payload })
    .from(schema.sessionEvents)
    .where(
      and(
        eq(schema.sessionEvents.workspaceId, scope.workspaceId),
        eq(schema.sessionEvents.turnId, scope.turnId),
        // session_events_usage_source_key_idx: a plain
        // column stays indexable under row-level security.
        inArray(schema.sessionEvents.usageSourceKey, sourceKeys),
        eq(schema.sessionEvents.sessionId, scope.sessionId),
        eq(schema.sessionEvents.type, "agent.model.usage"),
        eq(schema.sessionEvents.turnAssociation, "current"),
      ),
    );
}

export type SessionEventAppendPhase =
  | "transaction"
  | "mutation"
  | "turn_attempt_fence"
  | "idempotency"
  | "event_insert"
  | "projection";

export type SessionEventAppendPhaseOutcome =
  | "ok"
  | "rejected"
  | "mutation_skipped"
  | "escalated"
  | "error";

export type SessionEventAppendPhaseObservation = {
  phase: SessionEventAppendPhase;
  eventClass: SessionEventAppendClass;
  eventCount: number;
  outcome: SessionEventAppendPhaseOutcome;
  durationSeconds: number;
};

export type SessionEventAppendObserver = {
  onPhase?: (observation: SessionEventAppendPhaseObservation) => void;
};

export function sessionEventAppendClass(
  inputs: ReadonlyArray<{ type: string }>,
): SessionEventAppendClass {
  const rawCount = inputs.filter((input) =>
    SESSION_EVENT_RAW_DELTA_TYPE_SET.has(input.type),
  ).length;
  if (rawCount === inputs.length) return "raw";
  if (rawCount === 0) return "semantic";
  return "mixed";
}

export function observeSessionEventAppendPhase(
  observer: SessionEventAppendObserver | undefined,
  observation: SessionEventAppendPhaseObservation,
): void {
  try {
    observer?.onPhase?.(observation);
  } catch {
    // Telemetry must never affect durable event admission or ordering.
  }
}

async function runSessionEventAppendPhase<T>(
  observer: SessionEventAppendObserver | undefined,
  input: Omit<SessionEventAppendPhaseObservation, "durationSeconds" | "outcome">,
  operation: () => Promise<T>,
  outcome: (value: T) => SessionEventAppendPhaseOutcome = () => "ok",
): Promise<T> {
  const startedAt = performance.now();
  try {
    const value = await operation();
    observeSessionEventAppendPhase(observer, {
      ...input,
      outcome: outcome(value),
      durationSeconds: Math.max(0, (performance.now() - startedAt) / 1_000),
    });
    return value;
  } catch (error) {
    observeSessionEventAppendPhase(observer, {
      ...input,
      outcome: error instanceof SessionSemanticWriteEscalation ? "escalated" : "error",
      durationSeconds: Math.max(0, (performance.now() - startedAt) / 1_000),
    });
    throw error;
  }
}

/** The first of these statements that PostgreSQL refused for its own sake. */
async function firstRefusal(
  answers: ReadonlyArray<{ answer: Promise<unknown>; assumed: boolean }>,
): Promise<{ failure: unknown; assumed: boolean } | undefined> {
  for (const { answer, assumed } of answers) {
    try {
      await answer;
    } catch (failure) {
      if (nestedPostgresSqlState(failure) !== IN_FAILED_TRANSACTION) return { failure, assumed };
    }
  }
  return undefined;
}

/**
 * PostgreSQL answered with a refusal that the same transaction would meet
 * again. A lost connection (class 08, which a pooler may report too) is no
 * answer: the transaction may have been committed.
 */
function refusedForGood(failure: unknown): boolean {
  const sqlState = nestedPostgresSqlState(failure);
  return (
    sqlState !== null &&
    !sqlState.startsWith("08") &&
    !isRetryablePersistenceSqlState(sqlState) &&
    !isSchemaChangePersistenceSqlState(sqlState)
  );
}

type AttemptAppendResult = {
  events: SessionEvent[];
  accepted: boolean;
  mutationApplied: boolean;
  canonicalStartupMilestones: CanonicalTurnStartupMilestoneReceipt[];
};

/**
 * Commit one exact-attempt mutation and its timeline projection together. The
 * canonical lock prefix runs before the mutation. Callers receive its result:
 * owned-state mutations must require an allowed fence, while already-incurred
 * facts may remain durable after ownership loss. A callback returning false
 * must leave state unchanged; throwing rolls back both mutation and projection.
 *
 * The fence leaves together with BEGIN, and the events together with COMMIT, so
 * an append waits on the database twice; whether they were stored is read
 * afterwards, before this resolves. A mutation keeps it at two waits if it
 * assumes the usual case (`LaterAnswers.assumed`). In any other case PostgreSQL
 * refuses, and the transaction runs once more, asking before it writes.
 */
export async function mutateAndAppendSessionEventsForTurnAttempt(
  db: Database,
  workspaceId: string,
  sessionId: string,
  turnId: string,
  executionGeneration: number,
  attemptId: string,
  inputs: AppendEventInput[],
  mutate: SessionEventMutationInput | undefined,
  observer?: SessionEventAppendObserver,
): Promise<AttemptAppendResult> {
  if (inputs.length === 0) {
    throw new Error("Atomic attempt mutation requires a timeline projection event");
  }
  const eventTypes = [...new Set(inputs.map((input) => input.type))].sort();
  const phaseInput = {
    eventClass: sessionEventAppendClass(inputs),
    eventCount: inputs.length,
  };
  const initiallyAdvancesActivity = sessionEventTypesAdvanceActivity(inputs);
  const rawLaneEnabled = sessionEventRawLaneEnabled();
  const scope = { workspaceId, sessionId, turnId };
  const usageKeys = [
    ...new Set(inputs.map(modelUsageSourceKey).filter((value): value is string => value !== null)),
  ];
  const hasMessage = inputs.some((input) => input.type === "agent.message.completed");
  const mutation = typeof mutate === "function" ? mutate : mutate?.mutate;
  const project = typeof mutate === "function" ? undefined : mutate?.project;
  const persistence = {
    stage: "session_events.append_for_turn_attempt",
    eventTypes,
    maxAttempts: 3,
    correlationId: crypto.randomUUID(),
  };
  let mayAssume = true;
  const persist = async (semanticActivity: boolean) => {
    const startedAt = performance.now();
    const fenceInput = {
      workspaceId,
      sessionId,
      turnId,
      executionGeneration,
      attemptId,
      sessionLock:
        semanticActivity || !rawLaneEnabled ? ("no_key_update" as const) : ("key_share" as const),
      // Preserve plain callbacks' full-row contract. Explicit checkpoints use
      // the same fence without copying frozen configuration and authority
      // catalogs across the wire.
      rowProjection: typeof mutate === "function" ? ("full" as const) : ("event" as const),
    };
    try {
      const appendOnce = async (): Promise<AttemptAppendResult> => {
        let sentFence: SentTurnAttemptWriteFence | undefined;
        let asked:
          | {
              usage: ReturnType<typeof readUsage> | undefined;
              audience: Promise<boolean> | undefined;
            }
          | undefined;
        const readUsage = (from: Database) => sent(currentUsageEvents(from, scope, usageKeys));
        // Every answer the transaction does not wait for, in the order sent.
        let answers: Array<{ answer: Promise<unknown>; assumed: boolean }> = [];
        const later: LaterAnswers = {
          unchecked: (answer) => void answers.push({ answer: sent(answer), assumed: false }),
          ...(mayAssume && {
            assumed: (answer) => void answers.push({ answer: sent(answer), assumed: true }),
          }),
        };
        let storing: Promise<AttemptAppendResult> | undefined;
        let proving: Promise<void> | undefined;
        let accountId: string | undefined;
        const appendTogether = async (
          tx: Database,
        ): Promise<() => Promise<AttemptAppendResult>> => {
          // Canonical prefix BEFORE the caller's mutation. The mutation
          // locks a session-owned row (the Codemode journal row on
          // terminal settlement); taking it first and the session prefix
          // second inverted the order of every prefix holder that then
          // locks the same row (a Codemode re-submit or claim), which
          // deadlocked POST /codemode/calls in production (40P01).
          const admission = await runSessionEventAppendPhase(
            observer,
            { ...phaseInput, phase: "turn_attempt_fence" },
            async () => {
              if (typeof mutate === "function") {
                const fence = await lockTurnAttemptWriteFenceTx(
                  tx,
                  { ...fenceInput, rowProjection: "full" },
                  sentFence,
                );
                return { fence, applyMutation: () => mutate(tx, fence, later) };
              }
              const fence = await lockTurnAttemptWriteFenceTx(
                tx,
                { ...fenceInput, rowProjection: "event" },
                sentFence,
              );
              return {
                fence,
                applyMutation: () =>
                  mutation
                    ? (mutation as SessionEventMutation<"event">)(tx, fence, later)
                    : Promise.resolve(true),
              };
            },
            ({ fence }) => (fence.allowed ? "ok" : "rejected"),
          );
          const fence = admission.fence;
          const session = fence.session;
          if (!session) throw new Error(`Session not found: ${sessionId}`);
          accountId = session.accountId;
          if (!semanticActivity && !fence.allowed) {
            throw new SessionSemanticWriteEscalation();
          }
          const mutationApplied = await runSessionEventAppendPhase(
            observer,
            { ...phaseInput, phase: "mutation" },
            admission.applyMutation,
            (applied) => (applied ? "ok" : "mutation_skipped"),
          );
          if (!mutationApplied) {
            return async () => ({
              events: [],
              accepted: false,
              mutationApplied: false,
              canonicalStartupMilestones: [],
            });
          }
          // A turn's answer is written once: a write retried after its
          // commit acknowledgement was lost (a database restart) or a
          // recovered attempt's repeat of the committed answer is dropped
          // here, under the session lock every timeline append takes.
          const appendInputs = fence.allowed
            ? await withoutRepeatedTurnFinalAnswersTx(
                tx as unknown as Database,
                { workspaceId, sessionId, turnId },
                inputs,
              )
            : inputs;
          if (appendInputs.length === 0) {
            await project?.(tx, fence, [], later);
            return async () => ({
              events: [],
              accepted: true,
              mutationApplied: true,
              canonicalStartupMilestones: [],
            });
          }
          let sequence = session.lastSequence;
          const now = new Date();
          const existingUsageRows = await runSessionEventAppendPhase(
            observer,
            { ...phaseInput, phase: "idempotency" },
            async () =>
              fence.allowed && usageKeys.length > 0
                ? await (asked?.usage ??
                    currentUsageEvents(tx, { workspaceId, sessionId, turnId }, usageKeys))
                : [],
          );
          const canonicalUsageIds = new Map<string, string>();
          for (const row of existingUsageRows) {
            const value =
              row.payload && typeof row.payload === "object"
                ? (row.payload as Record<string, unknown>).sourceKey
                : null;
            if (typeof value === "string" && value.length > 0) {
              canonicalUsageIds.set(value, row.id);
            }
          }
          const values = appendInputs.map((input) => {
            const id = timeOrderedUuid();
            if (!fence.allowed) {
              return {
                id,
                accountId: session.accountId,
                workspaceId,
                sessionId,
                sequence: ++sequence,
                type: "turn.event.rejected_late",
                payload: {
                  rejectedType: input.type,
                  rejectedPayload: input.payload ?? {},
                  reason: fence.reason,
                  expectedExecutionGeneration: executionGeneration,
                  rejectedAttemptId: attemptId,
                  currentExecutionGeneration: fence.turn?.executionGeneration ?? null,
                  currentAttemptId: fence.turn?.activeAttemptId ?? null,
                  currentTurnStatus: fence.turn?.status ?? null,
                  currentActiveTurnId: session.activeTurnId,
                },
                clientEventId: input.clientEventId ?? null,
                turnId,
                turnGeneration: executionGeneration,
                turnAttemptId: attemptId,
                turnAssociation: "late_rejected" as const,
                duplicateOfEventId: null,
                duplicateReason: null,
                producerId: input.producerId ?? null,
                producerSeq: input.producerSeq ?? null,
                occurredAt: input.occurredAt ?? now,
              };
            }
            const sourceKey = modelUsageSourceKey(input);
            const duplicateOfEventId = sourceKey
              ? (canonicalUsageIds.get(sourceKey) ?? null)
              : null;
            if (sourceKey && !duplicateOfEventId) {
              canonicalUsageIds.set(sourceKey, id);
            }
            return {
              id,
              accountId: session.accountId,
              workspaceId,
              sessionId,
              sequence: ++sequence,
              type: input.type,
              payload: input.payload ?? {},
              clientEventId: input.clientEventId ?? null,
              turnId,
              turnGeneration: executionGeneration,
              turnAttemptId: attemptId,
              turnAssociation: duplicateOfEventId ? ("duplicate" as const) : ("current" as const),
              duplicateOfEventId,
              duplicateReason: duplicateOfEventId ? "duplicate_provider_response_usage" : null,
              producerId: input.producerId ?? null,
              producerSeq: input.producerSeq ?? null,
              occurredAt: input.occurredAt ?? now,
            };
          });
          const advancesActivity = sessionEventTypesAdvanceActivity(values);
          const rawLaneIsolated = !advancesActivity && rawLaneEnabled;
          let settingRange: Promise<unknown> | undefined;
          if (rawLaneIsolated) {
            // Migration 0379 keeps legacy SQL writers fail-closed while
            // allowing this exact cursor-owned raw range to avoid a
            // per-row compatibility lookup. The AFTER statement trigger
            // still validates and advances the range atomically.
            settingRange = sent(
              tx.execute(
                sql`select set_config(
                    'opengeni.session_event_raw_cursor_range_v1',
                    ${JSON.stringify({
                      accountId: session.accountId,
                      workspaceId,
                      sessionId,
                      firstSequence: session.lastSequence + 1,
                      lastSequence: sequence,
                    })},
                    true
                  )`,
              ),
            );
          }
          const rows = withBoundSessionEventPayloads(values);
          // Built here: events that cannot be written must end the
          // transaction, not only the statement that leaves with COMMIT.
          const insert = tx
            .insert(schema.sessionEvents)
            .values(withLosslessContentWriteVersion(rows, "payload", "payloadCodecVersion"))
            .returning()
            .prepare("append_session_events");
          const inserting = sent(
            runSessionEventAppendPhase(
              observer,
              { ...phaseInput, phase: "event_insert" },
              async () => {
                const answer = sent(insert.execute());
                await settingRange;
                return await answer;
              },
            ),
          );
          later.unchecked(inserting);
          // As they will be stored, read without the storage encoding.
          const written = rows.map((row) => ({ ...row, payloadCodecVersion: null }));
          await project?.(tx, fence, written.map(mapEvent), later);
          const claimMilestones = (events: StartupEvent[]) =>
            canonicalTurnStartupMilestonesForInsertedEvents(tx as unknown as Database, {
              accountId: session.accountId,
              workspaceId,
              sessionId,
              turnId,
              turnCreatedAt: fence.turn!.createdAt,
              inserted: events,
              terminalTurnFailed: false,
            });
          const completesRequest = (requireMeaningfulOutput?: boolean) =>
            fence.allowed && hasCompletedCurrentModelRequest(written, requireMeaningfulOutput);
          const resetProviderRecovery =
            completesRequest() &&
            (providerRecoveryCountFromTurnMetadata(fence.turn!.metadata) > 0 ||
              fence.turn!.metadata?.[PROVIDER_RECOVERY_SUSPENDED_AT] !== undefined);
          const resetCapacityRecovery =
            completesRequest(true) &&
            fence.turn!.metadata?.[CODEX_CAPACITY_RECOVERY_KEY] !== undefined;
          const hasAudience =
            fence.allowed &&
            hasMessage &&
            (await (asked?.audience ?? sessionRealtimeProgressAudience(tx, scope)));
          if (
            fence.allowed &&
            !resetProviderRecovery &&
            !resetCapacityRecovery &&
            !hasAudience &&
            // The turn's queue milestone is settled before the ones after
            // it (turn-startup-milestones.ts).
            !rows.some((row) => row.type === "turn.started")
          ) {
            const claiming = sent(
              runSessionEventAppendPhase(
                observer,
                { ...phaseInput, phase: "projection" },
                async () => await claimMilestones(written),
              ),
            );
            return async () => ({
              events: (await inserting).map(mapEvent),
              accepted: true,
              mutationApplied: true,
              canonicalStartupMilestones: await claiming,
            });
          }
          const inserted = await inserting;
          if (
            session.parentSessionId &&
            !fence.allowed &&
            appendInputs.length === 1 &&
            appendInputs[0]?.type === "sandbox.box.snapshot"
          ) {
            await advanceChildIdleEpisodeTx(tx as unknown as Database, session, sequence);
          }
          const canonicalStartupMilestones = await runSessionEventAppendPhase(
            observer,
            { ...phaseInput, phase: "projection" },
            async () => {
              const milestones = fence.allowed ? await claimMilestones(inserted) : [];
              if (fence.allowed) {
                await projectSessionRealtimeDelegationProgressInTransaction(
                  tx as unknown as Database,
                  {
                    accountId: session.accountId,
                    workspaceId,
                    sessionId,
                    turnId,
                    events: inserted.map((event) => ({
                      id: event.id,
                      sequence: event.sequence,
                      type: event.type,
                      payload: event.payload,
                    })),
                    now,
                  },
                );
                if (resetProviderRecovery || resetCapacityRecovery) {
                  let metadata = fence.turn!.metadata ?? {};
                  if (resetProviderRecovery)
                    metadata = metadataWithoutProviderRecoveryCount(metadata);
                  if (resetCapacityRecovery) metadata = clearCodexCapacityRecovery(metadata);
                  const [resetTurn] = await tx
                    .update(schema.sessionTurns)
                    .set({
                      metadata,
                      version: fence.turn!.version + 1,
                      updatedAt: now,
                    })
                    .where(
                      and(
                        eq(schema.sessionTurns.workspaceId, workspaceId),
                        eq(schema.sessionTurns.sessionId, sessionId),
                        eq(schema.sessionTurns.id, turnId),
                        eq(schema.sessionTurns.status, "running"),
                        eq(schema.sessionTurns.executionGeneration, executionGeneration),
                        eq(schema.sessionTurns.activeAttemptId, attemptId),
                      ),
                    )
                    .returning({ id: schema.sessionTurns.id });
                  if (!resetTurn) {
                    throw new Error(
                      `Completed provider request lost its active turn fence: ${turnId}`,
                    );
                  }
                }
              }
              return milestones;
            },
          );
          return async () => ({
            events: inserted.map(mapEvent),
            accepted: fence.allowed,
            mutationApplied: true,
            canonicalStartupMilestones,
          });
        };
        try {
          await withWorkspaceRls(
            db,
            workspaceId,
            async (tx) => {
              const read = await appendTogether(tx);
              // A mutation ran here: prove after it that it left the tenant alone.
              proving =
                mutation && semanticActivity
                  ? proveTenant(tx, { accountId: accountId!, workspaceId })
                  : undefined;
              const unread = answers;
              const proof = proving;
              storing = sent(
                (async () => {
                  for (const { answer } of unread) await answer;
                  const stored = await read();
                  await proof;
                  return stored;
                })(),
              );
              // A savepoint has no COMMIT to send along, and its scope is restored next.
              if (isTransactionHandle(db)) await storing;
            },
            {
              sendFirst: (opening) => {
                // The pool repeats a transaction whose prepared statement
                // became stale: nothing of the first run may be read again.
                answers = [];
                storing = undefined;
                proving = undefined;
                sentFence = sendTurnAttemptWriteFence(opening, fenceInput);
                if (!sentFence) return;
                mutation?.sendFirst?.(opening);
                asked = {
                  usage: usageKeys.length > 0 ? readUsage(opening) : undefined,
                  audience: hasMessage
                    ? sent(sessionRealtimeProgressAudience(opening, scope))
                    : undefined,
                };
              },
            },
          );
          return await storing!;
        } catch (error) {
          await throwTenantRefusal(proving);
          // A statement nobody waited for is what a later one failed for.
          const cause = await firstRefusal(answers);
          if (cause?.assumed && refusedForGood(cause.failure)) {
            // Not the usual case, and nothing is stored.
            mayAssume = false;
            return await appendOnce();
          }
          if (cause && nestedPostgresSqlState(error) === IN_FAILED_TRANSACTION) throw cause.failure;
          throw error;
        }
      };
      const result = await runIdempotentPersistenceTransaction(persistence, (attempt) => {
        // The last try asks first, so that a part which may fail alone (the
        // history of a tool's result) no longer takes the rest with it.
        if (attempt === persistence.maxAttempts) mayAssume = false;
        return appendOnce();
      });
      observeSessionEventAppendPhase(observer, {
        ...phaseInput,
        phase: "transaction",
        outcome: !result.mutationApplied ? "mutation_skipped" : result.accepted ? "ok" : "rejected",
        durationSeconds: Math.max(0, (performance.now() - startedAt) / 1_000),
      });
      return result;
    } catch (error) {
      observeSessionEventAppendPhase(observer, {
        ...phaseInput,
        phase: "transaction",
        outcome: error instanceof SessionSemanticWriteEscalation ? "escalated" : "error",
        durationSeconds: Math.max(0, (performance.now() - startedAt) / 1_000),
      });
      throw error;
    }
  };
  try {
    return await persist(initiallyAdvancesActivity);
  } catch (error) {
    if (initiallyAdvancesActivity || !(error instanceof SessionSemanticWriteEscalation)) {
      throw error;
    }
    return await persist(true);
  }
}

export async function appendSessionEventToSandboxGroup(
  db: Database,
  workspaceId: string,
  sandboxGroupId: string,
  input: AppendEventInput,
): Promise<SessionEvent[]> {
  return await withWorkspaceSessionEventActivityRls(
    db,
    workspaceId,
    sessionEventTypesAdvanceActivity([input]),
    async (scopedDb) =>
      await scopedDb.transaction(async (tx) => {
        await lockSessionEventWriteRows(tx as unknown as Database, {
          rowProjection: "event",
          workspaceId,
          controlLock: "none",
        });
        const sessionIds = await tx
          .select({ id: schema.sessions.id })
          .from(schema.sessions)
          .where(
            and(
              eq(schema.sessions.workspaceId, workspaceId),
              eq(schema.sessions.sandboxGroupId, sandboxGroupId),
            ),
          )
          .orderBy(asc(schema.sessions.id));
        const locks = await lockSessionEventWriteRows(tx as unknown as Database, {
          workspaceId,
          controlLock: "already_locked",
          workspaceLock: "already_locked",
          sessionIds: sessionIds.map((row) => row.id),
          turnIds: input.turnId ? [input.turnId] : [],
          attemptIds: input.turnAttemptId ? [input.turnAttemptId] : [],
        });
        const rows = locks.sessions
          .filter((row) => row.sandboxGroupId === sandboxGroupId)
          .sort((left, right) => left.createdAt.getTime() - right.createdAt.getTime());
        if (rows.length === 0) {
          return [];
        }
        const occurredAt = input.occurredAt ?? new Date();
        const values = rows.map((row) => ({
          accountId: row.accountId,
          workspaceId: row.workspaceId,
          sessionId: row.id,
          sequence: row.lastSequence + 1,
          type: input.type,
          payload: input.payload ?? {},
          clientEventId: input.clientEventId ?? null,
          turnId: input.turnId ?? null,
          turnGeneration: input.turnGeneration ?? null,
          producerId: input.producerId ?? null,
          producerSeq: input.producerSeq ?? null,
          occurredAt,
        }));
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
        return inserted.map(mapEvent);
      }),
  );
}

export async function appendSessionEventsAndUpdateSession(
  db: Database,
  workspaceId: string,
  sessionId: string,
  inputs: AppendEventInput[],
  update: {
    resources?: ResourceRef[];
    tools?: ToolRef[];
    model?: string;
    metadata?: Record<string, unknown>;
    status?: SessionStatus;
    activeTurnId?: string | null;
  },
): Promise<SessionEvent[]> {
  if (inputs.length === 0) {
    return [];
  }
  return await withWorkspaceSessionEventActivityRls(
    db,
    workspaceId,
    sessionMutationAdvancesActivity(update) || sessionEventTypesAdvanceActivity(inputs),
    async (scopedDb) =>
      await scopedDb.transaction(async (tx) => {
        const turnIds = inputs
          .map((input) => input.turnId)
          .filter((id): id is string => typeof id === "string");
        const attemptIds = inputs
          .map((input) => input.turnAttemptId)
          .filter((id): id is string => typeof id === "string");
        const locks = await lockSessionEventWriteRows(tx as unknown as Database, {
          rowProjection: "event",
          workspaceId,
          controlLock: "none",
          sessionIds: [sessionId],
          turnIds,
          attemptIds,
        });
        const row = locks.sessions[0];
        if (!row) {
          throw new Error(`Session not found: ${sessionId}`);
        }
        let sequence = row.lastSequence;
        const now = new Date();
        const values = inputs.map((input) => ({
          accountId: row.accountId,
          workspaceId: row.workspaceId,
          sessionId,
          sequence: ++sequence,
          type: input.type,
          payload: input.payload ?? {},
          clientEventId: input.clientEventId ?? null,
          turnId: input.turnId ?? null,
          turnGeneration: input.turnGeneration ?? null,
          producerId: input.producerId ?? null,
          producerSeq: input.producerSeq ?? null,
          occurredAt: input.occurredAt ?? now,
        }));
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
        const advancesActivity =
          sessionMutationAdvancesActivity(update) || sessionEventTypesAdvanceActivity(values);
        const sessionChange = {
          ...(update.resources !== undefined ? { resources: update.resources } : {}),
          ...(update.tools !== undefined ? { tools: update.tools } : {}),
          ...(update.model !== undefined ? { model: update.model } : {}),
          ...(update.metadata !== undefined ? { metadata: update.metadata } : {}),
          ...(update.status !== undefined ? { status: update.status } : {}),
          ...(update.activeTurnId !== undefined ? { activeTurnId: update.activeTurnId } : {}),
          ...(advancesActivity ? { updatedAt: now } : {}),
        };
        // Raw events with no session change leave the session row alone: the
        // event cursor already carries their sequence.
        if (Object.keys(sessionChange).length > 0) {
          await tx
            .update(schema.sessions)
            .set(sessionChange)
            .where(
              and(eq(schema.sessions.workspaceId, workspaceId), eq(schema.sessions.id, sessionId)),
            );
        }
        return inserted.map(mapEvent);
      }),
  );
}

type LockedSessionUpdateContext = {
  updateSessionMcpServerCredentials: (
    updates: UpdateSessionMcpServerCredentialsInput[],
  ) => Promise<UpdateSessionMcpServerCredentialsResult>;
  updateSessionMcpApprovalPolicy: (
    serverId: string,
    requireApproval: SessionMcpApprovalPolicy,
  ) => Promise<UpdateSessionMcpApprovalPolicyResult>;
  listPendingSessionTurns: () => Promise<SessionTurn[]>;
  getLockedSession: (sessionId: string) => Promise<Session | null>;
  /** The locked chat's organization agent binding, or null. */
  orgAgentState: {
    agentId: string;
    version: number;
    promptVersion: number | null;
    overrides: Record<string, { agent: unknown; chat: unknown }> | null;
  } | null;
  /** The locked chat's MCP server rows, with their encrypted per-chat headers. */
  listSessionMcpServerRows: () => Promise<OrgAgentMoveSessionMcpServerRow[]>;
  /** Remove and write MCP server rows for a publish move (per-chat headers kept as given). */
  replaceSessionMcpServersForOrgAgentMove: (input: {
    removeIds: readonly string[];
    upsert: readonly OrgAgentMoveSessionMcpServerRow[];
  }) => Promise<void>;
};

/** A session MCP server row as a publish move reads and writes it. */
export type OrgAgentMoveSessionMcpServerRow = {
  id: string;
  name: string | null;
  url: string;
  allowedTools: string[] | null;
  timeoutMs: number | null;
  cacheToolsList: boolean;
  requireApproval: boolean | string[] | null;
  connectionRef: McpServerConnectionRef | null;
  headersEncrypted: Record<string, string>;
};

type LockedSessionUpdateResult = {
  events: AppendEventInput[];
  update?: {
    resources?: ResourceRef[];
    /** Repository removal records (migration 1140), written with `resources`. */
    removedRepositories?: SessionRemovedRepository[];
    tools?: ToolRef[];
    firstPartyMcpTools?: FirstPartyMcpToolName[];
    /** Trusted host normalization; never accepted directly from a public update body. */
    firstPartyMcpPermissions?: Permission[];
    sandboxBackend?: "none";
    /** Agent configuration (migration 0559); written with the tool-policy CAS. */
    agentConfig?: ResolvedAgentConfig | null;
    /** Session instructions (the `agent.instructions` alias). */
    instructions?: string | null;
    /** The Skills the session carries itself; written with the tool-policy CAS. */
    skills?: SessionSkill[];
    toolPolicy?: SessionToolPolicy;
    toolPolicyVersion?: number;
    expectedToolPolicyVersion?: number;
    model?: string;
    metadata?: Record<string, unknown>;
    status?: SessionStatus;
    activeTurnId?: string | null;
    /**
     * A publish move: the version the chat runs and what it changed, written
     * only while the chat still runs `expectedVersion`. Never the prompt
     * version; the next turn delivers newer Instructions.
     */
    orgAgent?: {
      expectedVersion: number;
      version: number;
      overrides: Record<string, { agent: unknown; chat: unknown }> | null;
    };
  };
};

/**
 * Serialize a callback with the session/event lock prefix and append its result.
 * Callers must declare whether the callback can produce semantic activity. A
 * raw-only declaration skips the commit gate and is verified before any event
 * or session-row write; conditional semantic callbacks may legitimately no-op.
 */
export async function appendSessionEventsWithLockedSessionUpdate(
  db: Database,
  workspaceId: string,
  sessionId: string,
  build: (
    session: Session,
    context: LockedSessionUpdateContext,
  ) => LockedSessionUpdateResult | Promise<LockedSessionUpdateResult>,
  options: {
    activity: "raw-only" | "semantic";
    lockParentSession?: boolean;
  },
): Promise<SessionEvent[]> {
  return await withWorkspaceSessionEventActivityRls(
    db,
    workspaceId,
    options.activity === "semantic",
    async (scopedDb) =>
      await scopedDb.transaction(async (tx) => {
        const firstLocks = await lockSessionEventWriteRows(tx as unknown as Database, {
          workspaceId,
          controlLock: "share",
          sessionIds: [sessionId],
        });
        const firstSessionRow = firstLocks.sessions.find((row) => row.id === sessionId);
        if (!firstSessionRow) {
          throw new Error(`Session not found: ${sessionId}`);
        }
        // Child-policy updates must serialize with a concurrent parent-policy
        // update. The target lock establishes the parent id, then the second
        // call acquires the complete UUID-ordered set under the already-held
        // workspace/control prefix.
        const lockSessionIds = options.lockParentSession
          ? [sessionId, firstSessionRow.parentSessionId].filter((id): id is string => Boolean(id))
          : [sessionId];
        const locks =
          lockSessionIds.length === 1
            ? firstLocks
            : await lockSessionEventWriteRows(tx as unknown as Database, {
                workspaceId,
                controlLock: "already_locked",
                workspaceLock: "already_locked",
                sessionIds: lockSessionIds,
              });
        const sessionRow = locks.sessions.find((row) => row.id === sessionId);
        if (!sessionRow) {
          throw new Error(`Session not found: ${sessionId}`);
        }
        // The callback receives complete Sessions; the rows are locked, so
        // their Skill folders read here are the ones this update replaces.
        const lockedSkills = await readSessionSkills(
          tx as unknown as Database,
          workspaceId,
          locks.sessions.map((row) => row.id),
        );
        const withLockedSkills = (row: (typeof locks.sessions)[number]): SessionRowWithSkills => {
          const skills = lockedSkills.get(row.id);
          if (!skills) throw new Error(`Session not found: ${row.id}`);
          const cursor = locks.cursors.find((candidate) => candidate.sessionId === row.id);
          return { ...row, ...(cursor ? sessionActivityFromEventCursor(cursor, row) : {}), skills };
        };
        const mappedSession = await mapSessionWithControl(
          tx as unknown as Database,
          withLockedSkills(sessionRow),
          [],
          undefined,
          undefined,
          undefined,
          locks.control ?? undefined,
        );
        const built = await build(mappedSession, {
          updateSessionMcpServerCredentials: async (updates) =>
            await updateSessionMcpServerCredentialsInTransaction(tx, {
              workspaceId,
              sessionId,
              updates,
            }),
          updateSessionMcpApprovalPolicy: async (serverId, requireApproval) =>
            await updateSessionMcpApprovalPolicyInTransaction(tx as unknown as Database, {
              workspaceId,
              sessionId,
              serverId,
              requireApproval,
            }),
          listPendingSessionTurns: async () => {
            const rows = await tx
              .select()
              .from(schema.sessionTurns)
              .where(
                and(
                  eq(schema.sessionTurns.workspaceId, workspaceId),
                  eq(schema.sessionTurns.sessionId, sessionId),
                  inArray(schema.sessionTurns.status, ["queued", "running", "requires_action"]),
                ),
              )
              .orderBy(asc(schema.sessionTurns.position), asc(schema.sessionTurns.createdAt));
            return rows.map(mapSessionTurn);
          },
          orgAgentState:
            sessionRow.agentId && sessionRow.agentVersion != null
              ? {
                  agentId: sessionRow.agentId,
                  version: Number(sessionRow.agentVersion),
                  promptVersion:
                    sessionRow.agentPromptVersion == null
                      ? null
                      : Number(sessionRow.agentPromptVersion),
                  overrides:
                    sessionRow.agentOverrides && typeof sessionRow.agentOverrides === "object"
                      ? sessionRow.agentOverrides
                      : null,
                }
              : null,
          listSessionMcpServerRows: async () =>
            (
              await tx
                .select()
                .from(schema.sessionMcpServers)
                .where(
                  and(
                    eq(schema.sessionMcpServers.workspaceId, workspaceId),
                    eq(schema.sessionMcpServers.sessionId, sessionId),
                  ),
                )
                .orderBy(
                  asc(schema.sessionMcpServers.createdAt),
                  asc(schema.sessionMcpServers.serverId),
                )
            ).map((row) => ({
              id: row.serverId,
              name: row.name ?? null,
              url: row.url,
              allowedTools: row.allowedTools ?? null,
              timeoutMs: row.timeoutMs ?? null,
              cacheToolsList: row.cacheToolsList,
              requireApproval: row.requireApproval ?? null,
              connectionRef: row.connectionRef ?? null,
              headersEncrypted: row.headersEncrypted ?? {},
            })),
          replaceSessionMcpServersForOrgAgentMove: async ({ removeIds, upsert }) => {
            if (removeIds.length > 0) {
              await tx
                .delete(schema.sessionMcpServers)
                .where(
                  and(
                    eq(schema.sessionMcpServers.workspaceId, workspaceId),
                    eq(schema.sessionMcpServers.sessionId, sessionId),
                    inArray(schema.sessionMcpServers.serverId, [...removeIds]),
                  ),
                );
            }
            const now = new Date();
            for (const server of upsert) {
              const values = {
                name: server.name,
                url: server.url,
                allowedTools: server.allowedTools,
                timeoutMs: server.timeoutMs,
                cacheToolsList: server.cacheToolsList,
                requireApproval: server.requireApproval,
                connectionRef: server.connectionRef,
                headersEncrypted: server.headersEncrypted,
                updatedAt: now,
              };
              const [updated] = await tx
                .update(schema.sessionMcpServers)
                .set({
                  ...values,
                  credentialVersion: sql`${schema.sessionMcpServers.credentialVersion} + 1`,
                })
                .where(
                  and(
                    eq(schema.sessionMcpServers.workspaceId, workspaceId),
                    eq(schema.sessionMcpServers.sessionId, sessionId),
                    eq(schema.sessionMcpServers.serverId, server.id),
                  ),
                )
                .returning({ id: schema.sessionMcpServers.id });
              if (!updated) {
                await tx.insert(schema.sessionMcpServers).values({
                  accountId: sessionRow.accountId,
                  workspaceId,
                  sessionId,
                  serverId: server.id,
                  ...values,
                });
              }
            }
          },
          getLockedSession: async (lockedSessionId) => {
            const row = locks.sessions.find((candidate) => candidate.id === lockedSessionId);
            return row
              ? await mapSessionWithControl(
                  tx as unknown as Database,
                  withLockedSkills(row),
                  [],
                  undefined,
                  undefined,
                  undefined,
                  locks.control ?? undefined,
                )
              : null;
          },
        });
        const update = built.update ?? {};
        const advancesActivity =
          sessionMutationAdvancesActivity(update) || sessionEventTypesAdvanceActivity(built.events);
        if (options.activity === "raw-only" && advancesActivity) {
          throw new Error(
            "Raw-only locked session event append cannot contain semantic events or session updates",
          );
        }
        if (built.events.length === 0) {
          return [];
        }
        await lockSessionEventWriteRows(tx as unknown as Database, {
          rowProjection: "event",
          workspaceId,
          controlLock: "already_locked",
          workspaceLock: "already_locked",
          turnIds: built.events
            .map((input) => input.turnId)
            .filter((id): id is string => typeof id === "string"),
          attemptIds: built.events
            .map((input) => input.turnAttemptId)
            .filter((id): id is string => typeof id === "string"),
        });
        let sequence = sessionRow.lastSequence;
        const now = new Date();
        const values = built.events.map((input) => ({
          accountId: sessionRow.accountId,
          workspaceId: sessionRow.workspaceId,
          sessionId,
          sequence: ++sequence,
          type: input.type,
          payload: input.payload ?? {},
          clientEventId: input.clientEventId ?? null,
          turnId: input.turnId ?? null,
          turnGeneration: input.turnGeneration ?? null,
          producerId: input.producerId ?? null,
          producerSeq: input.producerSeq ?? null,
          occurredAt: input.occurredAt ?? now,
        }));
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
        const sessionChange = {
          ...(update.resources !== undefined ? { resources: update.resources } : {}),
          ...(update.removedRepositories !== undefined
            ? { removedRepositories: update.removedRepositories }
            : {}),
          ...(update.tools !== undefined ? { tools: update.tools } : {}),
          ...(update.firstPartyMcpTools !== undefined
            ? { firstPartyMcpTools: update.firstPartyMcpTools }
            : {}),
          ...(update.firstPartyMcpPermissions !== undefined
            ? {
                firstPartyMcpPermissions: canonicalSecretPermissions(
                  update.firstPartyMcpPermissions,
                ),
              }
            : {}),
          ...(update.sandboxBackend !== undefined ? { sandboxBackend: update.sandboxBackend } : {}),
          ...(update.agentConfig !== undefined ? { agentConfig: update.agentConfig } : {}),
          ...(update.instructions !== undefined ? { instructions: update.instructions } : {}),
          ...(update.toolPolicy !== undefined ? { toolPolicy: update.toolPolicy } : {}),
          ...(update.toolPolicyVersion !== undefined
            ? { toolPolicyVersion: update.toolPolicyVersion }
            : {}),
          ...(update.model !== undefined ? { model: update.model } : {}),
          ...(update.metadata !== undefined ? { metadata: update.metadata } : {}),
          ...(update.status !== undefined ? { status: update.status } : {}),
          ...(update.activeTurnId !== undefined ? { activeTurnId: update.activeTurnId } : {}),
          ...(update.orgAgent !== undefined
            ? {
                agentVersion: update.orgAgent.version,
                agentOverrides: update.orgAgent.overrides,
              }
            : {}),
          ...(advancesActivity ? { updatedAt: now } : {}),
        };
        const sessionMatch = and(
          eq(schema.sessions.workspaceId, workspaceId),
          eq(schema.sessions.id, sessionId),
          ...(update.expectedToolPolicyVersion !== undefined
            ? [eq(schema.sessions.toolPolicyVersion, update.expectedToolPolicyVersion)]
            : []),
          ...(update.orgAgent !== undefined
            ? [eq(schema.sessions.agentVersion, update.orgAgent.expectedVersion)]
            : []),
        );
        // Raw events with no session change leave the session row alone (the
        // event cursor carries their sequence); a version guard is still
        // checked under the row lock.
        const updated =
          Object.keys(sessionChange).length > 0
            ? await tx
                .update(schema.sessions)
                .set(sessionChange)
                .where(sessionMatch)
                .returning({ id: schema.sessions.id })
            : await tx.select({ id: schema.sessions.id }).from(schema.sessions).where(sessionMatch);
        if (updated.length === 0) {
          const [current] = await tx
            .select({ toolPolicyVersion: schema.sessions.toolPolicyVersion })
            .from(schema.sessions)
            .where(
              and(eq(schema.sessions.workspaceId, workspaceId), eq(schema.sessions.id, sessionId)),
            )
            .limit(1);
          throw new SessionToolPolicyVersionConflictError(
            Number(current?.toolPolicyVersion ?? update.expectedToolPolicyVersion ?? 1),
          );
        }
        if (update.skills !== undefined) {
          // Written with the tool-policy CAS above, under the same row lock.
          // The set the session no longer names leaves if nothing else does.
          const stored = await storeSessionSkills(tx as unknown as Database, {
            accountId: sessionRow.accountId,
            workspaceId,
            sessionId,
            skills: update.skills,
          });
          if (stored.previousDigest !== stored.digest) {
            await collectSessionSkillSets(tx as unknown as Database, workspaceId, [
              stored.previousDigest,
            ]);
          }
        }
        return inserted.map(mapEvent);
      }),
  );
}
