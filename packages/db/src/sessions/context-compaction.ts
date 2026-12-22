import { omitOutputOnlyHistoryItemFields } from "@opengeni/codex";
import { MODEL_ATTACHMENT_REFS_FIELD, type SessionEvent } from "@opengeni/contracts";
import { and, eq, inArray, sql } from "drizzle-orm";
import * as schema from "../schema";
import {
  type Database,
  rawRows,
  withRlsContext,
  withSessionActivityRlsContext,
  withoutSessionRlsActor,
} from "../database";
import { withLosslessContentWriteVersion } from "../lossless-json";
import { withOrgAgentsVisible } from "../organization-agent-runtime";
import { nestedPostgresSqlState } from "../persistence-errors";
import { PROVIDER_RECOVERY_SUSPENDED_AT } from "../provider-recovery-clock";
import {
  type TurnAttemptFenceRejectReason,
  lockTurnAttemptWriteFenceTx,
} from "../session-attempt-fence";
import { liveSessionHistoryItem } from "../session-history-live";
import type { PasteProjection } from "../session-paste-projection";
import { readBoundAgentRows } from "./context-snapshots";
import { mapEvent } from "./event-rows";
import {
  metadataWithoutProviderRecoveryCount,
  providerRecoveryCountFromTurnMetadata,
} from "./turn-metadata";

/** A resolver offered a compaction turn a personal account its person may not lend. */
export class CompactionConnectionAccountRefusal extends Error {
  constructor() {
    super("Personal connection owner does not match the compacted turn's person");
    this.name = "CompactionConnectionAccountRefusal";
  }
}

/**
 * Why a compaction turn runs without connection accounts, for the worker to
 * report. Only the error's class and SQLSTATE are kept, never its message.
 */
export function unresolvedConnectionAccountsRecord(
  error: unknown,
  failure: "resolution_failed" | "acceptance_refused" = "resolution_failed",
): {
  reason: "owner_mismatch" | "resolution_failed" | "acceptance_refused";
  errorName?: string;
  sqlState?: string;
} {
  if (error instanceof CompactionConnectionAccountRefusal) return { reason: "owner_mismatch" };
  const errorName =
    error instanceof Error && /^[A-Za-z0-9_$]{1,64}$/.test(error.name) ? error.name : undefined;
  const sqlState = nestedPostgresSqlState(error) ?? undefined;
  return {
    reason: failure,
    ...(errorName ? { errorName } : {}),
    ...(sqlState ? { sqlState } : {}),
  };
}

/**
 * Result-item types and the CALL type that settles each. Kept byte-for-byte in
 * sync with the runtime sanitizer's RESULT_TYPE_BY_CALL_TYPE and the repair
 * migration (0014). The repair, the read-path sanitizer, and this spec all share
 * one definition of a tool-call pair.
 */
const REPAIR_CALL_TYPE_BY_RESULT_TYPE: Record<string, string> = {
  function_call_result: "function_call",
  computer_call_result: "computer_call",
  shell_call_output: "shell_call",
  apply_patch_call_output: "apply_patch_call",
};

function repairCallIdOf(item: unknown): string | undefined {
  if (!item || typeof item !== "object") {
    return undefined;
  }
  const record = item as { callId?: unknown; call_id?: unknown };
  if (typeof record.callId === "string") {
    return record.callId;
  }
  if (typeof record.call_id === "string") {
    return record.call_id;
  }
  return undefined;
}

function repairItemType(item: unknown): string | undefined {
  if (!item || typeof item !== "object") {
    return undefined;
  }
  const type = (item as { type?: unknown }).type;
  return typeof type === "string" ? type : undefined;
}

/**
 * Pure TypeScript SPEC for the one-time orphan repair (migration 0014),
 * mirroring its SQL WHERE clause so the deletion rule is unit-testable without a
 * database. Given the ACTIVE history rows of a single session in position order,
 * returns the indices of the orphaned tool-call RESULT rows the repair deletes.
 *
 * An orphan is a result-type row (function_call_result / computer_call_result /
 * shell_call_output / apply_patch_call_output) with no matching CALL of the
 * paired type, same correlation id (camelCase `callId` OR snake_case `call_id`),
 * at a STRICTLY EARLIER position in the same session. This is exactly the
 * session-bricking row the Responses API 400s on ("No tool call found for
 * function call output").
 *
 * DANGLING CALLS (a call with no result yet) are intentionally NOT returned: a
 * call awaiting a not-yet-settled result is valid, not corruption. Only unpaired
 * results are removed.
 *
 * EXISTENCE, not consumption: like the migration's `NOT EXISTS (... earlier
 * call ...)`, a result is kept whenever ANY earlier matching call exists. A
 * second result that re-uses a call_id already settled earlier is therefore NOT
 * flagged here (a matching call still exists before it) — this conservative
 * choice matches the SQL exactly and never deletes a row whose call is present;
 * the read-path sanitizer (which consumes calls one-for-one) still drops such a
 * rare duplicate in-memory, so the model request stays valid regardless.
 *
 * Callers pass rows already ordered by position. The earlier-position test is
 * by array order (the SQL orders by the numeric position column, which the read
 * path also orders by), so identical inputs yield identical decisions.
 */
export function orphanedResultRowIndicesForRepair(
  activeRowsInPositionOrder: ReadonlyArray<{ item: Record<string, unknown> }>,
): number[] {
  // call_ids of CALLs seen so far, per matching result type. A result is an
  // orphan unless a call of its paired type with the same id appeared earlier.
  const seenCallIdsByResultType = new Map<string, Set<string>>();
  // Pre-index every call type to the result type(s) it can settle.
  const resultTypeByCallType: Record<string, string> = {};
  for (const [resultType, callType] of Object.entries(REPAIR_CALL_TYPE_BY_RESULT_TYPE)) {
    resultTypeByCallType[callType] = resultType;
  }
  const orphanIndices: number[] = [];
  activeRowsInPositionOrder.forEach((row, index) => {
    const type = repairItemType(row.item);
    const callId = repairCallIdOf(row.item);
    if (!type || !callId) {
      return;
    }
    const settlesResultType = resultTypeByCallType[type];
    if (settlesResultType) {
      // This row is a CALL: record its id so a later matching result is paired.
      const seen = seenCallIdsByResultType.get(settlesResultType) ?? new Set<string>();
      seen.add(callId);
      seenCallIdsByResultType.set(settlesResultType, seen);
      return;
    }
    if (REPAIR_CALL_TYPE_BY_RESULT_TYPE[type]) {
      // This row is a RESULT: orphan unless an earlier matching call was seen.
      const seen = seenCallIdsByResultType.get(type);
      if (!seen || !seen.has(callId)) {
        orphanIndices.push(index);
      }
    }
  });
  return orphanIndices;
}

export type ApplyContextCompactionResult =
  | {
      applied: true;
      supersededFrom: number;
      summaryPosition: number;
      events: SessionEvent[];
    }
  | { applied: false; reason: TurnAttemptFenceRejectReason };

const RETAINED_ROW_TURN_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function retainedRowTurnId(
  turnId: string | null | undefined,
  sessionTurnIds: ReadonlySet<string>,
): string | null {
  return typeof turnId === "string" && sessionTurnIds.has(turnId) ? turnId : null;
}

/** Whether the chat runs an organization agent that has this version. */
async function sessionHasOrgAgentVersion(
  db: Database,
  input: { accountId: string; workspaceId: string; sessionId: string },
  version: number,
): Promise<boolean> {
  return await withoutSessionRlsActor(() =>
    withRlsContext(
      db,
      { accountId: input.accountId, workspaceId: input.workspaceId },
      async (scopedDb) =>
        withOrgAgentsVisible(scopedDb, async () => {
          const [row] = await rawRows<{ found: number }>(
            scopedDb,
            sql`select 1 as found
              from sessions s
              join agent_revisions r
                on r.account_id = s.account_id
                and r.workspace_id is null
                and r.agent_id = s.agent_id
                and r.revision = ${version}::integer
              where s.workspace_id = ${input.workspaceId}::uuid
                and s.id = ${input.sessionId}::uuid
                and s.agent_version is not null`,
          );
          return Boolean(row);
        }),
    ),
  );
}

/**
 * Atomically install the Codex-style replacement history for one exact turn
 * attempt. The old active rows remain as inactive audit evidence; the retained
 * user messages and summary receive fresh whole-number positions after every
 * existing row. A paused, replaced, recovered, or terminal attempt cannot
 * mutate conversation truth.
 *
 * `replacementTurnIds`, aligned with `replacementItems`, keeps the turn each
 * retained message came from, so a later compaction can still pair a request
 * with its own turn's answer. (Retained reply copies are passed as null and
 * record their turn in the item, so turn-keyed readers such as message forks
 * never see two rows of one reply.) An id that is not a turn of
 * this session is stored as null, like rows written without one.
 */
export async function applyContextCompaction(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    turnId: string;
    expectedExecutionGeneration: number;
    expectedAttemptId: string;
    replacementItems: Array<Record<string, unknown>>;
    replacementTurnIds?: ReadonlyArray<string | null | undefined>;
    /** Measured paste choices by the retained attachment references array. */
    attachmentSources?: ReadonlyMap<unknown, { projection: PasteProjection | null }>;
    summaryItem: Record<string, unknown>;
    trailingItems?: Array<Record<string, unknown>>;
    clearRequestedCompaction?: boolean;
    /**
     * The replacement is a portable rebuild of a Codex remote_v2 session for
     * another model: switch the session to portable compaction with it.
     */
    switchToPortableCompaction?: boolean;
    /**
     * Agent chats: the newest agent revision the summarized history showed.
     * It becomes the revision baked into the system prompt from the next turn
     * on (`sessions.agent_prompt_revision`), in the same transaction as the
     * replacement, because the edit items that carried it are not retained.
     */
    agentPromptRevision?: number;
    eventPayload?: Record<string, unknown>;
  },
): Promise<ApplyContextCompactionResult> {
  if (
    input.replacementTurnIds !== undefined &&
    input.replacementTurnIds.length !== input.replacementItems.length
  ) {
    throw new Error("Compaction replacement turn ids must align with replacement items");
  }
  let agentPromptRevision = input.agentPromptRevision;
  // Organization agent chats: the version folded into `agent_prompt_version`.
  let orgAgentPromptVersion: number | undefined;
  if (agentPromptRevision !== undefined) {
    if (!Number.isSafeInteger(agentPromptRevision) || agentPromptRevision < 1)
      throw new Error("Invalid agent prompt revision");
    // Fold only a revision of the chat's own agent. Revisions are immutable
    // and go only with their agent, so the check cannot go stale before the
    // update below in any way that matters.
    const ownRevision = await readBoundAgentRows<{ found: number }>(
      db,
      input,
      sql`select 1 as found
        from sessions s
        join agent_revisions r
          on r.workspace_id = s.workspace_id
          and r.agent_id = s.agent_id
          and r.revision = ${agentPromptRevision}::integer
        where s.workspace_id = ${input.workspaceId}::uuid and s.id = ${input.sessionId}::uuid`,
    );
    if (!ownRevision) agentPromptRevision = undefined;
    if (!ownRevision && (await sessionHasOrgAgentVersion(db, input, input.agentPromptRevision!))) {
      orgAgentPromptVersion = input.agentPromptRevision;
    }
  }
  return await withSessionActivityRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      return await scopedDb.transaction(async (tx) => {
        const fence = await lockTurnAttemptWriteFenceTx(tx, {
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          turnId: input.turnId,
          executionGeneration: input.expectedExecutionGeneration,
          attemptId: input.expectedAttemptId,
        });
        if (!fence.allowed) {
          return { applied: false as const, reason: fence.reason };
        }
        const [{ maxPosition } = { maxPosition: -1 }] = await tx
          .select({
            maxPosition: sql<number>`coalesce(max(${schema.sessionHistoryItems.position}), -1)`,
          })
          .from(schema.sessionHistoryItems)
          .where(
            and(
              eq(schema.sessionHistoryItems.workspaceId, input.workspaceId),
              eq(schema.sessionHistoryItems.sessionId, input.sessionId),
            ),
          );
        const supersededFrom = Math.floor(Number(maxPosition)) + 1;
        // Installing a successful summary is model progress, including a
        // maintenance turn that never enters the ordinary response stream.
        // Clear only provider recovery under the same locked attempt fence.
        if (
          providerRecoveryCountFromTurnMetadata(fence.turn!.metadata) > 0 ||
          fence.turn!.metadata?.[PROVIDER_RECOVERY_SUSPENDED_AT] !== undefined
        ) {
          await tx
            .update(schema.sessionTurns)
            .set({
              metadata: metadataWithoutProviderRecoveryCount(fence.turn!.metadata),
              version: fence.turn!.version + 1,
              updatedAt: new Date(),
            })
            .where(eq(schema.sessionTurns.id, input.turnId));
        }
        await tx
          .update(schema.sessionHistoryItems)
          .set({ active: false })
          .where(
            and(
              eq(schema.sessionHistoryItems.workspaceId, input.workspaceId),
              eq(schema.sessionHistoryItems.sessionId, input.sessionId),
              liveSessionHistoryItem(),
            ),
          );
        const requestedTurnIds = [
          ...new Set(
            (input.replacementTurnIds ?? []).filter(
              (turnId): turnId is string =>
                typeof turnId === "string" && RETAINED_ROW_TURN_ID_PATTERN.test(turnId),
            ),
          ),
        ];
        const sessionTurnIds = new Set(
          requestedTurnIds.length === 0
            ? []
            : (
                await tx
                  .select({ id: schema.sessionTurns.id })
                  .from(schema.sessionTurns)
                  .where(
                    and(
                      eq(schema.sessionTurns.workspaceId, input.workspaceId),
                      eq(schema.sessionTurns.sessionId, input.sessionId),
                      inArray(schema.sessionTurns.id, requestedTurnIds),
                    ),
                  )
              ).map((row) => row.id),
        );
        const retainedPaste = (item: Record<string, unknown>) =>
          input.attachmentSources?.get(item[MODEL_ATTACHMENT_REFS_FIELD])?.projection ?? null;
        if (input.replacementItems.length > 0) {
          await tx.insert(schema.sessionHistoryItems).values(
            withLosslessContentWriteVersion(
              input.replacementItems.map((item, index) => ({
                accountId: input.accountId,
                workspaceId: input.workspaceId,
                sessionId: input.sessionId,
                turnId: retainedRowTurnId(input.replacementTurnIds?.[index], sessionTurnIds),
                position: supersededFrom + index,
                pastedTextProjection: retainedPaste(item),
                item: omitOutputOnlyHistoryItemFields(item),
                active: true,
              })),
              "item",
              "itemCodecVersion",
            ),
          );
        }
        const summaryPosition = supersededFrom + input.replacementItems.length;
        await tx.insert(schema.sessionHistoryItems).values(
          withLosslessContentWriteVersion(
            {
              accountId: input.accountId,
              workspaceId: input.workspaceId,
              sessionId: input.sessionId,
              turnId: input.turnId,
              position: summaryPosition,
              item: omitOutputOnlyHistoryItemFields(input.summaryItem),
              active: true,
            },
            "item",
            "itemCodecVersion",
          ),
        );
        if (input.trailingItems?.length) {
          await tx.insert(schema.sessionHistoryItems).values(
            withLosslessContentWriteVersion(
              input.trailingItems.map((item, index) => ({
                accountId: input.accountId,
                workspaceId: input.workspaceId,
                sessionId: input.sessionId,
                turnId: null,
                position: summaryPosition + 1 + index,
                pastedTextProjection: retainedPaste(item),
                item: omitOutputOnlyHistoryItemFields(item),
                active: true,
              })),
              "item",
              "itemCodecVersion",
            ),
          );
        }
        const insertedEvents = input.eventPayload
          ? await tx
              .insert(schema.sessionEvents)
              .values(
                withLosslessContentWriteVersion(
                  {
                    accountId: input.accountId,
                    workspaceId: input.workspaceId,
                    sessionId: input.sessionId,
                    turnId: input.turnId,
                    turnGeneration: input.expectedExecutionGeneration,
                    turnAttemptId: input.expectedAttemptId,
                    turnAssociation: "current",
                    sequence: fence.session.lastSequence + 1,
                    type: "session.context.compacted",
                    payload: {
                      ...input.eventPayload,
                      summaryPosition,
                      // Where this compaction's live segment begins: a message
                      // fork reconstructs the history live at an earlier message.
                      replacementFromPosition: supersededFrom,
                    },
                    occurredAt: new Date(),
                  },
                  "payload",
                  "payloadCodecVersion",
                ),
              )
              .returning()
          : [];
        await tx
          .update(schema.sessions)
          .set({
            // The active model input changed without an ordinary provider call.
            // Keep this field provider-only and let the first successful
            // post-compaction response install the next authoritative count.
            lastInputTokens: null,
            ...(input.clearRequestedCompaction
              ? { compactRequested: false, compactRequestTrigger: null }
              : {}),
            ...(input.switchToPortableCompaction ? { codexCompactionMode: "portable" } : {}),
            ...(insertedEvents.length > 0
              ? {
                  lastSequence: fence.session.lastSequence + insertedEvents.length,
                }
              : {}),
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(schema.sessions.workspaceId, input.workspaceId),
              eq(schema.sessions.id, input.sessionId),
            ),
          );
        if (agentPromptRevision !== undefined) {
          // Only a chat already bound to an agent revision is folded, and only
          // forward: a plain chat never becomes an agent chat here, and a
          // retried attempt's compaction never moves the prompt back.
          await tx.execute(sql`
            update sessions set agent_prompt_revision = ${agentPromptRevision}::integer
            where workspace_id = ${input.workspaceId}::uuid
              and id = ${input.sessionId}::uuid
              and agent_id is not null
              and agent_prompt_revision < ${agentPromptRevision}::integer
          `);
        }
        if (orgAgentPromptVersion !== undefined) {
          // An organization agent chat whose prompt has an agent layer folds
          // the version its history showed; never past the version it runs.
          // A rollback publish moves to a lower version, so "forward" is
          // toward agent_version, not toward a higher number.
          await tx.execute(sql`
            update sessions set agent_prompt_version = ${orgAgentPromptVersion}::integer
            where workspace_id = ${input.workspaceId}::uuid
              and id = ${input.sessionId}::uuid
              and agent_id is not null
              and agent_version = ${orgAgentPromptVersion}::integer
              and agent_prompt_version is not null
              and agent_prompt_version <> ${orgAgentPromptVersion}::integer
          `);
        }
        return {
          applied: true as const,
          supersededFrom,
          summaryPosition,
          events: insertedEvents.map(mapEvent),
        };
      });
    },
  );
}

/**
 * Attempt-fenced visible start of a compaction provider call. Emitted before
 * the summarizer / remote-v2 request so the timeline can show progress while
 * the opaque checkpoint is being built. A fenced attempt writes nothing.
 */
export async function recordStartedContextCompaction(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    turnId: string;
    expectedExecutionGeneration: number;
    expectedAttemptId: string;
    trigger: "auto" | "operator" | "proactive" | "overflow";
    implementation?: string;
    estimatedTokensBefore?: number;
    /** One request-byte recovery per logical turn, including recovered attempts. */
    requestSizeRecovery?: Record<string, number>;
  },
): Promise<
  | { recorded: true; events: SessionEvent[] }
  | { recorded: false; reason: TurnAttemptFenceRejectReason | "request_size_recovery_exhausted" }
> {
  return await withSessionActivityRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) =>
      await scopedDb.transaction(async (tx) => {
        const fence = await lockTurnAttemptWriteFenceTx(tx, {
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          turnId: input.turnId,
          executionGeneration: input.expectedExecutionGeneration,
          attemptId: input.expectedAttemptId,
        });
        if (!fence.allowed) return { recorded: false as const, reason: fence.reason };
        if (input.requestSizeRecovery) {
          if (fence.turn!.metadata.claudeRequestSizeRecoveryUsed === true)
            return { recorded: false as const, reason: "request_size_recovery_exhausted" as const };
          await tx
            .update(schema.sessionTurns)
            .set({
              metadata: { ...fence.turn!.metadata, claudeRequestSizeRecoveryUsed: true },
              version: fence.turn!.version + 1,
              updatedAt: new Date(),
            })
            .where(eq(schema.sessionTurns.id, input.turnId));
        }
        const inserted = await tx
          .insert(schema.sessionEvents)
          .values(
            withLosslessContentWriteVersion(
              {
                accountId: input.accountId,
                workspaceId: input.workspaceId,
                sessionId: input.sessionId,
                turnId: input.turnId,
                turnGeneration: input.expectedExecutionGeneration,
                turnAttemptId: input.expectedAttemptId,
                turnAssociation: "current",
                sequence: fence.session.lastSequence + 1,
                type: "session.context.compaction.started",
                payload: {
                  trigger: input.trigger,
                  ...(input.requestSizeRecovery ? { requestSize: input.requestSizeRecovery } : {}),
                  ...(input.implementation ? { implementation: input.implementation } : {}),
                  ...(typeof input.estimatedTokensBefore === "number"
                    ? { estimatedTokensBefore: input.estimatedTokensBefore }
                    : {}),
                },
                occurredAt: new Date(),
              },
              "payload",
              "payloadCodecVersion",
            ),
          )
          .returning();
        await tx
          .update(schema.sessions)
          .set({
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(schema.sessions.workspaceId, input.workspaceId),
              eq(schema.sessions.id, input.sessionId),
            ),
          );
        return { recorded: true as const, events: inserted.map(mapEvent) };
      }),
  );
}

/**
 * Atomically record that an operator compaction request needed no replacement
 * and consume it. The exact running attempt owns both the visible event and
 * the clear, just like a successful replacement; a paused, recovered, or
 * superseded attempt can do neither and leaves the request pending.
 */
export async function recordSkippedContextCompaction(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    turnId: string;
    expectedExecutionGeneration: number;
    expectedAttemptId: string;
    reason:
      | "no_history"
      | "replacement_not_smaller"
      | "replacement_exceeds_model_budget"
      | "replacement_unchanged"
      | "summarization_failed"
      /**
       * An automatic (token-threshold) checkpoint request found too little
       * history since the newest checkpoint for a checkpoint to shrink the
       * request, so history was left as it is.
       */
      | "too_little_new_history"
      /**
       * The attempt was cancelled (worker shutdown or another activity
       * cancellation) while the checkpoint request was in flight. Not a
       * provider or summarizer failure; the recovered attempt re-evaluates.
       */
      | "interrupted";
    /**
     * When false, record the visible skip even if no operator `/compact` is
     * pending (auto/overflow paths that already emitted `compaction.started`).
     * Defaults to true so idle-operator consumption stays request-gated.
     */
    requirePendingRequest?: boolean;
    /** When false, leave `compactRequested` untouched. Defaults to true. */
    clearRequestedCompaction?: boolean;
    /**
     * Closed, content-free identifiers of a definitive provider rejection
     * (`summarization_failed` only): HTTP status, error type/code, rejected
     * parameter path, provider request id. Never a provider message.
     */
    providerRejection?: {
      httpStatus: number;
      type: string | null;
      code: string | null;
      param: string | null;
      requestId: string | null;
    };
    /**
     * The provider's own error message (`summarization_failed` only), bounded
     * by the caller. Session events are the conversation's own data, readable
     * by the same people as the conversation.
     */
    providerMessage?: string;
  },
): Promise<
  | { recorded: true; events: SessionEvent[] }
  | {
      recorded: false;
      reason: TurnAttemptFenceRejectReason | "request_not_pending";
    }
> {
  const requirePendingRequest = input.requirePendingRequest !== false;
  const clearRequestedCompaction = input.clearRequestedCompaction !== false;
  return await withSessionActivityRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) =>
      await scopedDb.transaction(async (tx) => {
        const fence = await lockTurnAttemptWriteFenceTx(tx, {
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          turnId: input.turnId,
          executionGeneration: input.expectedExecutionGeneration,
          attemptId: input.expectedAttemptId,
        });
        if (!fence.allowed) return { recorded: false as const, reason: fence.reason };
        if (requirePendingRequest && !fence.session.compactRequested) {
          return {
            recorded: false as const,
            reason: "request_not_pending" as const,
          };
        }
        const inserted = await tx
          .insert(schema.sessionEvents)
          .values(
            withLosslessContentWriteVersion(
              {
                accountId: input.accountId,
                workspaceId: input.workspaceId,
                sessionId: input.sessionId,
                turnId: input.turnId,
                turnGeneration: input.expectedExecutionGeneration,
                turnAttemptId: input.expectedAttemptId,
                turnAssociation: "current",
                sequence: fence.session.lastSequence + 1,
                type: "session.context.compaction.skipped",
                payload: {
                  reason: input.reason,
                  ...(input.providerRejection && input.reason === "summarization_failed"
                    ? { providerRejection: input.providerRejection }
                    : {}),
                  ...(input.providerMessage && input.reason === "summarization_failed"
                    ? { providerMessage: input.providerMessage }
                    : {}),
                },
                occurredAt: new Date(),
              },
              "payload",
              "payloadCodecVersion",
            ),
          )
          .returning();
        await tx
          .update(schema.sessions)
          .set({
            ...(clearRequestedCompaction
              ? { compactRequested: false, compactRequestTrigger: null }
              : {}),
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(schema.sessions.workspaceId, input.workspaceId),
              eq(schema.sessions.id, input.sessionId),
              ...(clearRequestedCompaction ? [eq(schema.sessions.compactRequested, true)] : []),
            ),
          );
        return { recorded: true as const, events: inserted.map(mapEvent) };
      }),
  );
}

/** The neutral boundary left as the sole active history row after a clear. */
export function clearedContextMarkerItem(): Record<string, unknown> {
  return { type: "message", role: "user", content: "[context cleared]" };
}

export type ClearSessionContextResult = {
  /** Active history rows superseded (active=true -> false). */
  supersededItems: number;
  /** Position of the inserted neutral boundary marker. */
  markerPosition: number;
};

export class SessionContextBusyError extends Error {
  constructor(public readonly status: string) {
    super(`session is ${status}; Pause must settle before context can be cleared`);
    this.name = "SessionContextBusyError";
  }
}

/**
 * Clear a session's conversation context in ONE transaction, audit-preserving
 * and idempotent:
 *
 *  (a) supersede every active session_history_items row (active=true -> false).
 *      Nothing is deleted — the full transcript stays as an audit trail, same
 *      pattern as applyContextCompaction.
 *  (b) insert ONE active neutral boundary marker at max(position)+1. Ordinary
 *      inference reads only this canonical history store; SDK RunState remains
 *      reserved for an approval that paused mid-turn, and the API forbids a
 *      clear while such an approval or active turn exists.
 *
 * Also clears last_input_tokens because no provider has observed the new
 * context yet.
 *
 * Idempotent: a re-run supersedes the (now sole, already-marker) active row,
 * inserts another marker at the next position. The post-condition (one active
 * marker row) holds.
 */
export async function clearSessionContext(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
  },
): Promise<ClearSessionContextResult> {
  return await withSessionActivityRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      return await scopedDb.transaction(async (tx) => {
        const [workspace] = await tx
          .select({ id: schema.workspaces.id })
          .from(schema.workspaces)
          .where(eq(schema.workspaces.id, input.workspaceId))
          .for("update")
          .limit(1);
        if (!workspace) throw new Error(`Workspace not found: ${input.workspaceId}`);
        const [session] = await tx
          .select({
            status: schema.sessions.status,
            activeTurnId: schema.sessions.activeTurnId,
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
        if (!session) throw new Error(`Session not found: ${input.sessionId}`);
        if (
          session.activeTurnId !== null ||
          !["idle", "failed", "cancelled"].includes(session.status)
        ) {
          throw new SessionContextBusyError(session.status);
        }
        const supersededRows = await tx
          .update(schema.sessionHistoryItems)
          .set({ active: false })
          .where(
            and(
              eq(schema.sessionHistoryItems.workspaceId, input.workspaceId),
              eq(schema.sessionHistoryItems.sessionId, input.sessionId),
              liveSessionHistoryItem(),
            ),
          )
          .returning({ id: schema.sessionHistoryItems.id });

        const [{ maxPosition } = { maxPosition: -1 }] = await tx
          .select({
            maxPosition: sql<number>`coalesce(max(${schema.sessionHistoryItems.position}), -1)`,
          })
          .from(schema.sessionHistoryItems)
          .where(
            and(
              eq(schema.sessionHistoryItems.workspaceId, input.workspaceId),
              eq(schema.sessionHistoryItems.sessionId, input.sessionId),
            ),
          );
        const markerPosition = Number(maxPosition) + 1;
        await tx
          .insert(schema.sessionHistoryItems)
          .values(
            withLosslessContentWriteVersion(
              {
                accountId: input.accountId,
                workspaceId: input.workspaceId,
                sessionId: input.sessionId,
                turnId: null,
                position: markerPosition,
                item: clearedContextMarkerItem(),
                active: true,
              },
              "item",
              "itemCodecVersion",
            ),
          )
          .onConflictDoNothing({
            target: [
              schema.sessionHistoryItems.workspaceId,
              schema.sessionHistoryItems.sessionId,
              schema.sessionHistoryItems.position,
            ],
          });

        await tx
          .update(schema.sessions)
          .set({ lastInputTokens: null, updatedAt: new Date() })
          .where(
            and(
              eq(schema.sessions.workspaceId, input.workspaceId),
              eq(schema.sessions.id, input.sessionId),
            ),
          );

        return { supersededItems: supersededRows.length, markerPosition };
      });
    },
  );
}
