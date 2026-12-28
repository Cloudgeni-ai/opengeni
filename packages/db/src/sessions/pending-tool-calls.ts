import { boundSessionEventPayloadForWrite } from "@opengeni/contracts";
import { and, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import * as schema from "../schema";
import { connectorActionNeverBeganInTransaction } from "../connections/connector-actions";
import { type Database, retryRlsPersistence, withRlsContext, withWorkspaceRls } from "../database";
import { fromPostgresLosslessJson, withLosslessContentWriteVersion } from "../lossless-json";
import {
  SessionEventPersistenceError,
  isRetryableDatabaseTransportFailure,
  runIdempotentPersistenceTransaction,
  safeDatabaseErrorFacts,
} from "../persistence-errors";
import {
  type TurnAttemptEventFenceResult,
  lockTurnAttemptWriteFenceTx,
} from "../session-attempt-fence";
import { readSessionHistoryToolIdentities } from "../session-history-tool-identities";
import {
  TOOL_RESULT_TYPE_BY_CALL_TYPE,
  historyCallId,
  historyItemType,
  pendingToolCallModelOrder,
} from "../session-tool-call-settlement";
import {
  cancelUnacceptedVideoGenerationsForToolCallsInTransaction,
  markVideoGenerationAcceptedInTransaction,
} from "../video-generation";

export type PendingSessionToolCallInput = {
  accountId: string;
  workspaceId: string;
  sessionId: string;
  turnId: string;
  executionGeneration: number;
  attemptId: string;
  callId: string;
  callType: string;
  callItem: Record<string, unknown>;
  modelToolOutputTruncationTokens?: number;
};

function assertPendingToolOutputPolicyMatches(
  stored: number | null,
  supplied: number | undefined,
  callId: string,
): void {
  if (stored !== null && supplied !== undefined && stored !== supplied) {
    throw new Error(
      `SDK tool call ${callId} changed model tool-output policy from ${stored} to ${supplied}`,
    );
  }
}

// Receipt inputs have already passed the strict JSON storage boundary. Compare
// exact keys structurally: locale collation can equate distinct Unicode keys.
function pendingToolCallItemsEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (left === null || right === null || typeof left !== "object" || typeof right !== "object")
    return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((value, index) => pendingToolCallItemsEqual(value, right[index]))
    );
  }
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every(
      (key) =>
        Object.hasOwn(right, key) &&
        pendingToolCallItemsEqual(
          (left as Record<string, unknown>)[key],
          (right as Record<string, unknown>)[key],
        ),
    )
  );
}

/**
 * Durably capture the raw SDK call item at the exact attempt boundary. This is
 * model-facing truth, deliberately separate from the session-event timeline.
 * The receipt belongs to the logical turn so an approval resume can
 * settle it from a newer attempt. Duplicate SDK delivery converges on the
 * unique (turn, call) identity.
 * The caller owns the transaction and has already acquired the exact attempt
 * fence. This lets the receipt share its timeline event's atomic checkpoint.
 */
export async function registerPendingSessionToolCallInTransaction(
  tx: Database,
  input: PendingSessionToolCallInput,
  fence: Extract<TurnAttemptEventFenceResult, { allowed: true }>,
): Promise<{ accepted: boolean; registered: boolean }> {
  assertPendingToolCallCheckpointScope(input, fence);
  const inserted = await tx
    .insert(schema.sessionPendingToolCalls)
    .values(
      withLosslessContentWriteVersion(
        {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          turnId: input.turnId,
          executionGeneration: input.executionGeneration,
          attemptId: input.attemptId,
          callId: input.callId,
          callType: input.callType,
          callItem: input.callItem,
          modelToolOutputTruncationTokens: input.modelToolOutputTruncationTokens ?? null,
        },
        "callItem",
        "callItemCodecVersion",
      ),
    )
    .onConflictDoNothing({
      target: [
        schema.sessionPendingToolCalls.workspaceId,
        schema.sessionPendingToolCalls.turnId,
        schema.sessionPendingToolCalls.callId,
      ],
    })
    .returning({ id: schema.sessionPendingToolCalls.id });
  if (inserted.length === 0) {
    const [pending] = await tx
      .select({
        id: schema.sessionPendingToolCalls.id,
        accountId: schema.sessionPendingToolCalls.accountId,
        callType: schema.sessionPendingToolCalls.callType,
        callItem: schema.sessionPendingToolCalls.callItem,
        callItemCodecVersion: schema.sessionPendingToolCalls.callItemCodecVersion,
        modelToolOutputTruncationTokens:
          schema.sessionPendingToolCalls.modelToolOutputTruncationTokens,
      })
      .from(schema.sessionPendingToolCalls)
      .where(
        and(
          eq(schema.sessionPendingToolCalls.workspaceId, input.workspaceId),
          eq(schema.sessionPendingToolCalls.sessionId, input.sessionId),
          eq(schema.sessionPendingToolCalls.turnId, input.turnId),
          eq(schema.sessionPendingToolCalls.callId, input.callId),
        ),
      )
      .for("update")
      .limit(1);
    if (
      !pending ||
      pending.accountId !== input.accountId ||
      pending.callType !== input.callType ||
      !pendingToolCallItemsEqual(
        fromPostgresLosslessJson(pending.callItem, pending.callItemCodecVersion),
        input.callItem,
      )
    ) {
      // A duplicate acknowledges only this exact call. It neither
      // replaces the originating attempt nor authorizes effect replay.
      throw new Error("Pending tool receipt conflicts with the registered call");
    }
    assertPendingToolOutputPolicyMatches(
      pending.modelToolOutputTruncationTokens,
      input.modelToolOutputTruncationTokens,
      input.callId,
    );
    if (
      pending.modelToolOutputTruncationTokens === null &&
      input.modelToolOutputTruncationTokens !== undefined
    ) {
      await tx
        .update(schema.sessionPendingToolCalls)
        .set({
          modelToolOutputTruncationTokens: input.modelToolOutputTruncationTokens,
        })
        .where(eq(schema.sessionPendingToolCalls.id, pending.id));
    }
  }
  return { accepted: true, registered: inserted.length === 1 };
}

export function assertPendingToolCallCheckpointScope(
  input: Omit<PendingSessionToolCallInput, "callId" | "callType" | "callItem">,
  fence: Extract<TurnAttemptEventFenceResult, { allowed: true }>,
): void {
  if (
    fence.workspace.id !== input.workspaceId ||
    fence.session.accountId !== input.accountId ||
    fence.session.id !== input.sessionId ||
    fence.turn.id !== input.turnId ||
    fence.turn.executionGeneration !== input.executionGeneration ||
    fence.attempt.id !== input.attemptId
  )
    throw new Error("Pending tool checkpoint does not match its locked attempt");
}

/** Root-handle entry point: each rollback retry starts a fresh fenced transaction. */
export async function registerPendingSessionToolCall(
  db: Database,
  input: PendingSessionToolCallInput,
): Promise<{ accepted: boolean; registered: boolean }> {
  const correlationId = crypto.randomUUID();
  const registerOnce = async (attempt: number) => {
    try {
      return await withRlsContext(
        db,
        { accountId: input.accountId, workspaceId: input.workspaceId },
        async (tx) => {
          const fence = await lockTurnAttemptWriteFenceTx(tx, { ...input, rowProjection: "event" });
          if (!fence.allowed) return { accepted: false, registered: false };
          return await registerPendingSessionToolCallInTransaction(tx, input, fence);
        },
      );
    } catch (error) {
      if (!isRetryableDatabaseTransportFailure(error)) throw error;
      // Stop before the shared SQLSTATE traversal can prefer an older nested
      // rollback over a transport/commit-ack failure. This private outcome is
      // converted to a sanitized error outside the retry helper, never success.
      return { transportFailure: error, attempt };
    }
  };
  // Only PostgreSQL-confirmed rollback can replay this transaction callback.
  // withRlsContext separately retries pool admission before callback entry,
  // where no receipt or external effect could exist yet. Re-enter RLS and
  // acquire the complete attempt fence each time; never include inference or tools.
  const result = await runIdempotentPersistenceTransaction(
    {
      stage: "pending_tool_registration",
      correlationId,
      maxAttempts: 3,
      onRetry: async ({ attempt }) => {
        await new Promise((resolve) => setTimeout(resolve, 25 * attempt));
      },
    },
    registerOnce,
  );
  if ("transportFailure" in result) {
    throw new SessionEventPersistenceError(
      {
        code: "db_failure",
        sqlState: null,
        stage: "pending_tool_registration",
        eventTypes: [],
        correlationId,
        attempts: result.attempt,
        retryOutcome: "not_retryable",
        database: safeDatabaseErrorFacts(result.transportFailure),
      },
      result.transportFailure,
    );
  }
  return result;
}

/** Record the raw SDK result without dropping the call receipt. */
export async function recordPendingSessionToolCallResultInTransaction(
  tx: Database,
  input: Omit<PendingSessionToolCallInput, "callType" | "callItem"> & {
    resultItem: Record<string, unknown>;
    /** Exact agent.toolCall.output value, separate from model-facing history. */
    eventOutput?: unknown;
    /** Commit a durable async-video acceptance fence with this exact result. */
    videoGenerationAcceptance?: {
      operationId: string;
      requestDigest: string;
    };
  },
  fence: Extract<TurnAttemptEventFenceResult, { allowed: true }>,
): Promise<{ accepted: boolean; recorded: boolean }> {
  assertPendingToolCallCheckpointScope(input, fence);
  const [pending] = await tx
    .select()
    .from(schema.sessionPendingToolCalls)
    .where(
      and(
        eq(schema.sessionPendingToolCalls.workspaceId, input.workspaceId),
        eq(schema.sessionPendingToolCalls.sessionId, input.sessionId),
        eq(schema.sessionPendingToolCalls.turnId, input.turnId),
        eq(schema.sessionPendingToolCalls.callId, input.callId),
      ),
    )
    .for("update")
    .limit(1);
  if (!pending) return { accepted: true, recorded: false };
  assertPendingToolOutputPolicyMatches(
    pending.modelToolOutputTruncationTokens,
    input.modelToolOutputTruncationTokens,
    input.callId,
  );
  if (
    pending.modelToolOutputTruncationTokens === null &&
    input.modelToolOutputTruncationTokens !== undefined
  ) {
    await tx
      .update(schema.sessionPendingToolCalls)
      .set({
        modelToolOutputTruncationTokens: input.modelToolOutputTruncationTokens,
      })
      .where(eq(schema.sessionPendingToolCalls.id, pending.id));
  }
  const resultType = TOOL_RESULT_TYPE_BY_CALL_TYPE[pending.callType];
  if (
    !resultType ||
    historyItemType(input.resultItem) !== resultType ||
    historyCallId(input.resultItem) !== input.callId
  ) {
    throw new Error(`SDK tool result does not settle ${pending.callType}:${input.callId}`);
  }
  const resultUpdate = withLosslessContentWriteVersion(
    {
      resultItem: input.resultItem,
      resultRecordedAt: new Date(),
    },
    "resultItem",
    "resultItemCodecVersion",
  );
  const update = Object.hasOwn(input, "eventOutput")
    ? withLosslessContentWriteVersion(
        {
          ...resultUpdate,
          // Kept only to replay the result's agent.toolCall.output event, which
          // is bounded on write anyway; store it within the same bound. A tool
          // can return far more than an event (or a single jsonb string, at
          // most 256 MiB) can hold, and that must not fail the turn. Bounding
          // the `{ value }` envelope keeps the value's own shape and records
          // any omission in a sibling `truncation` that replay carries over.
          eventOutput: boundSessionEventPayloadForWrite<schema.PendingToolCallEventOutput>(
            "agent.toolCall.output",
            { value: input.eventOutput },
          ),
        },
        "eventOutput",
        "eventOutputCodecVersion",
      )
    : resultUpdate;
  const recorded = await tx
    .update(schema.sessionPendingToolCalls)
    .set(update)
    .where(
      and(
        eq(schema.sessionPendingToolCalls.id, pending.id),
        sql`${schema.sessionPendingToolCalls.resultItem} is null`,
      ),
    )
    .returning({ id: schema.sessionPendingToolCalls.id });
  if (input.videoGenerationAcceptance) {
    const [operation] = await tx
      .select()
      .from(schema.videoGenerationOperations)
      .where(
        and(
          eq(schema.videoGenerationOperations.workspaceId, input.workspaceId),
          eq(schema.videoGenerationOperations.id, input.videoGenerationAcceptance.operationId),
          eq(
            schema.videoGenerationOperations.requestDigest,
            input.videoGenerationAcceptance.requestDigest,
          ),
        ),
      )
      .for("update")
      .limit(1);
    if (!operation) throw new Error("Video generation acceptance operation disappeared");
    await markVideoGenerationAcceptedInTransaction(tx as unknown as Database, {
      workspaceId: input.workspaceId,
      operation,
      toolCallId: input.callId,
    });
  } else {
    // Admission and its accepted tool result are one causal boundary. If
    // reference preparation (or any other pre-submit work) failed, settle
    // the still-unaccepted operation in this same result transaction so
    // quota and managed credits cannot remain reserved.
    await cancelUnacceptedVideoGenerationsForToolCallsInTransaction(tx as unknown as Database, {
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      turnId: input.turnId,
      toolCallIds: [input.callId],
      reason: "Video generation failed before it was accepted.",
      now: new Date(),
    });
  }
  return {
    accepted: true,
    recorded: recorded.length === 1,
  };
}

/** Standalone recovery/test callers retain a fresh, exact-attempt transaction. */
export async function recordPendingSessionToolCallResult(
  db: Database,
  input: Parameters<typeof recordPendingSessionToolCallResultInTransaction>[1],
): Promise<{ accepted: boolean; recorded: boolean }> {
  return await retryRlsPersistence(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    { stage: "session_pending_tool_call_result", correlationId: input.callId },
    async (tx) => {
      const fence = await lockTurnAttemptWriteFenceTx(tx, { ...input, rowProjection: "event" });
      if (!fence.allowed) return { accepted: false, recorded: false };
      return await recordPendingSessionToolCallResultInTransaction(tx, input, fence);
    },
  );
}

export type OpenSuffixInterruptionKind = "human_input" | "approval" | "interaction_intervention";

export type OpenSuffixPendingToolCall = {
  callId: string;
  callType: string;
  callItem: Record<string, unknown>;
  interruptionKind: OpenSuffixInterruptionKind;
  tiedReasoningItems: Array<Record<string, unknown>>;
  resultItem: Record<string, unknown> | null;
  modelToolOutputTruncationTokens: number | null;
  /** Private state of the MCP server question that paused this call, if any. */
  mcpInputRequest?: Record<string, unknown> | null;
  /** A resume recorded this call's start (`startPausedToolCall`). */
  startRecorded?: boolean;
};

function asOpenSuffixInterruptionKind(value: string | null): OpenSuffixInterruptionKind | null {
  if (value === null) {
    return null;
  }
  if (value === "human_input" || value === "approval" || value === "interaction_intervention") {
    return value;
  }
  throw new Error(`Unknown pending-tool interruption kind: ${value}`);
}

/**
 * Bind unpaired interruption calls and their tied reasoning onto existing
 * pending receipts. Fail closed when any interruption call is missing.
 */
export async function attachOpenSuffixToPendingToolCalls(
  db: Database,
  input: Omit<PendingSessionToolCallInput, "callId" | "callType" | "callItem"> & {
    members: Array<{
      callId: string;
      interruptionKind: OpenSuffixInterruptionKind;
      reasoningItems: Array<Record<string, unknown>>;
      /** The MCP server question that paused this call, kept outside events. */
      mcpInputRequest?: Record<string, unknown>;
    }>;
  },
): Promise<{ accepted: boolean; attached: number }> {
  if (input.members.length === 0) {
    return { accepted: true, attached: 0 };
  }
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) =>
      await scopedDb.transaction(async (tx) => {
        const fence = await lockTurnAttemptWriteFenceTx(tx, {
          rowProjection: "event",
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          turnId: input.turnId,
          executionGeneration: input.executionGeneration,
          attemptId: input.attemptId,
        });
        if (!fence.allowed) return { accepted: false, attached: 0 };
        const ordered = [...input.members].sort((left, right) =>
          left.callId.localeCompare(right.callId),
        );
        let attached = 0;
        for (const member of ordered) {
          const [pending] = await tx
            .select()
            .from(schema.sessionPendingToolCalls)
            .where(
              and(
                eq(schema.sessionPendingToolCalls.workspaceId, input.workspaceId),
                eq(schema.sessionPendingToolCalls.sessionId, input.sessionId),
                eq(schema.sessionPendingToolCalls.turnId, input.turnId),
                eq(schema.sessionPendingToolCalls.callId, member.callId),
              ),
            )
            .for("update")
            .limit(1);
          if (!pending) {
            throw new Error(
              `Open suffix interruption ${member.callId} has no pending tool-call receipt`,
            );
          }
          if (pending.resultItem) {
            throw new Error(
              `Open suffix interruption ${member.callId} already has a recorded result`,
            );
          }
          const existingKind = asOpenSuffixInterruptionKind(pending.interruptionKind);
          if (existingKind && existingKind !== member.interruptionKind) {
            throw new Error(
              `Open suffix interruption ${member.callId} changed kind from ${existingKind} to ${member.interruptionKind}`,
            );
          }
          const updated = await tx
            .update(schema.sessionPendingToolCalls)
            .set(
              withLosslessContentWriteVersion(
                {
                  interruptionKind: member.interruptionKind,
                  tiedReasoningItems: member.reasoningItems,
                  ...(member.mcpInputRequest ? { mcpInputRequest: member.mcpInputRequest } : {}),
                },
                "tiedReasoningItems",
                "tiedReasoningItemsCodecVersion",
              ),
            )
            .where(eq(schema.sessionPendingToolCalls.id, pending.id))
            .returning({ id: schema.sessionPendingToolCalls.id });
          if (updated.length === 1) {
            attached += 1;
          }
        }
        return { accepted: true, attached };
      }),
  );
}

/** Turn-scoped interruption suffix rows in the model's call order, including settled members. */
export async function listTurnOpenSuffixToolCalls(
  db: Database,
  workspaceId: string,
  sessionId: string,
  turnId: string,
): Promise<OpenSuffixPendingToolCall[]> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const rows = await scopedDb
      .select()
      .from(schema.sessionPendingToolCalls)
      .where(
        and(
          eq(schema.sessionPendingToolCalls.workspaceId, workspaceId),
          eq(schema.sessionPendingToolCalls.sessionId, sessionId),
          eq(schema.sessionPendingToolCalls.turnId, turnId),
          isNotNull(schema.sessionPendingToolCalls.interruptionKind),
        ),
      )
      .orderBy(...pendingToolCallModelOrder());
    return rows.map((row) => {
      const interruptionKind = asOpenSuffixInterruptionKind(row.interruptionKind);
      if (!interruptionKind) {
        throw new Error(`Pending tool call ${row.callId} is missing interruption kind`);
      }
      return {
        callId: row.callId,
        callType: row.callType,
        callItem: row.callItem,
        interruptionKind,
        tiedReasoningItems: Array.isArray(row.tiedReasoningItems) ? row.tiedReasoningItems : [],
        resultItem: row.resultItem ?? null,
        modelToolOutputTruncationTokens: row.modelToolOutputTruncationTokens,
        mcpInputRequest: row.mcpInputRequest ?? null,
        startRecorded: row.resumeStartedAt != null,
      };
    });
  });
}

/**
 * Whether any tool-call receipt of the turn remains, interrupted or not. None
 * means every call the turn made is settled in durable history (an open
 * call's item lives only in its receipt until it is paired with a result), so
 * there is nothing left for an approval or human-input resume to settle.
 */
export async function turnHasPendingToolCalls(
  db: Database,
  workspaceId: string,
  sessionId: string,
  turnId: string,
): Promise<boolean> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select({ id: schema.sessionPendingToolCalls.id })
      .from(schema.sessionPendingToolCalls)
      .where(
        and(
          eq(schema.sessionPendingToolCalls.workspaceId, workspaceId),
          eq(schema.sessionPendingToolCalls.sessionId, sessionId),
          eq(schema.sessionPendingToolCalls.turnId, turnId),
        ),
      )
      .limit(1);
    return row !== undefined;
  });
}

/**
 * The interaction_request_human calls of a turn that hold an intervention: a
 * request recorded at a pause, or a wait attached to one. Any status counts;
 * a call not listed was refused (or never reached a pause).
 */
export async function listRecordedInteractionToolCallIds(
  db: Database,
  input: { workspaceId: string; sessionId: string; turnId: string; toolCallIds: string[] },
): Promise<Set<string>> {
  if (input.toolCallIds.length === 0) return new Set();
  return await withWorkspaceRls(db, input.workspaceId, async (scopedDb) => {
    const rows = await scopedDb
      .select({ toolCallId: schema.interactionInterventions.originatingToolCallId })
      .from(schema.interactionInterventions)
      .where(
        and(
          eq(schema.interactionInterventions.workspaceId, input.workspaceId),
          eq(schema.interactionInterventions.originatingSessionId, input.sessionId),
          eq(schema.interactionInterventions.originatingTurnId, input.turnId),
          inArray(schema.interactionInterventions.originatingToolCallId, input.toolCallIds),
        ),
      );
    return new Set(rows.flatMap((row) => (row.toolCallId ? [row.toolCallId] : [])));
  });
}

/**
 * Record that a resume starts a paused call, before the call runs. `started`
 * is false when an earlier attempt recorded it and left no result: that call
 * may have taken effect, so it must not run again, unless its connector action
 * record proves that the provider was never reached. One transaction without
 * retries: a retry could not tell its own lost commit from an earlier start.
 */
export async function startPausedToolCall(
  db: Database,
  input: Omit<PendingSessionToolCallInput, "callType" | "callItem">,
): Promise<{ accepted: boolean; started: boolean }> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) =>
      await scopedDb.transaction(async (tx) => {
        const fence = await lockTurnAttemptWriteFenceTx(tx, { ...input, rowProjection: "event" });
        if (!fence.allowed) return { accepted: false, started: false };
        const pending = schema.sessionPendingToolCalls;
        const openCall = and(
          eq(pending.workspaceId, input.workspaceId),
          eq(pending.sessionId, input.sessionId),
          eq(pending.turnId, input.turnId),
          eq(pending.callId, input.callId),
          isNull(pending.resultItem),
        );
        const updated = await tx
          .update(pending)
          .set({ resumeStartedAt: new Date() })
          .where(and(openCall, isNull(pending.resumeStartedAt)))
          .returning({ id: pending.id });
        if (updated.length === 1) return { accepted: true, started: true };
        const [startedEarlier] = await tx.select({ id: pending.id }).from(pending).where(openCall);
        if (!startedEarlier) throw new Error(`Paused call ${input.callId} is no longer open`);
        const neverBegan = await connectorActionNeverBeganInTransaction(tx as unknown as Database, {
          ...input,
          approvalId: input.callId,
        });
        return { accepted: true, started: neverBegan };
      }),
  );
}

/**
 * The MCP server answered a resumed call with another question: replace the
 * paused call's stored question so the next approval answers the new one. The
 * call stays open; only the attempt that resumed it may write.
 */
export async function replacePendingToolCallMcpInputRequest(
  db: Database,
  input: Omit<PendingSessionToolCallInput, "callId" | "callType" | "callItem"> & {
    callId: string;
    mcpInputRequest: Record<string, unknown>;
  },
): Promise<{ accepted: boolean }> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) =>
      await scopedDb.transaction(async (tx) => {
        const fence = await lockTurnAttemptWriteFenceTx(tx, {
          rowProjection: "event",
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          turnId: input.turnId,
          executionGeneration: input.executionGeneration,
          attemptId: input.attemptId,
        });
        if (!fence.allowed) return { accepted: false };
        const updated = await tx
          .update(schema.sessionPendingToolCalls)
          // Answering the new question is a call of its own, which hasn't started.
          .set({ mcpInputRequest: input.mcpInputRequest, resumeStartedAt: null })
          .where(
            and(
              eq(schema.sessionPendingToolCalls.workspaceId, input.workspaceId),
              eq(schema.sessionPendingToolCalls.sessionId, input.sessionId),
              eq(schema.sessionPendingToolCalls.turnId, input.turnId),
              eq(schema.sessionPendingToolCalls.callId, input.callId),
              isNull(schema.sessionPendingToolCalls.resultItem),
            ),
          )
          .returning({ id: schema.sessionPendingToolCalls.id });
        if (updated.length !== 1) {
          throw new Error(`Paused call ${input.callId} is no longer open`);
        }
        return { accepted: true };
      }),
  );
}

/**
 * Remove completed receipts only after the full SDK call/result batch is
 * durable. Until then every raw result remains available to an attempt-ending
 * transaction, including reverse-completing parallel calls.
 */
export async function clearDurablePendingSessionToolCallsInTransaction(
  tx: Database,
  input: Omit<PendingSessionToolCallInput, "callId" | "callType" | "callItem"> & {
    callIds: string[];
  },
  fence: Extract<TurnAttemptEventFenceResult, { allowed: true }>,
): Promise<{ accepted: boolean; cleared: number }> {
  assertPendingToolCallCheckpointScope(input, fence);
  if (input.callIds.length === 0) return { accepted: true, cleared: 0 };
  const pending = await tx
    .select()
    .from(schema.sessionPendingToolCalls)
    .where(
      and(
        eq(schema.sessionPendingToolCalls.workspaceId, input.workspaceId),
        eq(schema.sessionPendingToolCalls.sessionId, input.sessionId),
        eq(schema.sessionPendingToolCalls.turnId, input.turnId),
        inArray(schema.sessionPendingToolCalls.callId, input.callIds),
        sql`${schema.sessionPendingToolCalls.resultItem} is not null`,
      ),
    )
    .for("update");
  if (pending.length === 0) return { accepted: true, cleared: 0 };
  const durableIds = await durableToolCallPairIdsTx(tx, input, pending);
  if (durableIds.length > 0) {
    await tx
      .delete(schema.sessionPendingToolCalls)
      .where(inArray(schema.sessionPendingToolCalls.id, durableIds));
  }
  return { accepted: true, cleared: durableIds.length };
}

export async function clearDurablePendingSessionToolCalls(
  db: Database,
  input: Parameters<typeof clearDurablePendingSessionToolCallsInTransaction>[1],
): Promise<{ accepted: boolean; cleared: number }> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (tx) => {
      const fence = await lockTurnAttemptWriteFenceTx(tx, { ...input, rowProjection: "event" });
      if (!fence.allowed) return { accepted: false, cleared: 0 };
      return await clearDurablePendingSessionToolCallsInTransaction(tx, input, fence);
    },
  );
}

/**
 * A pending call is durable once its call item and a later result item are in
 * the turn's history. This runs under the session's append fence, so it reads
 * only the turn's rows whose derived tool_call_id names a pending call, through
 * that column's index: the cost follows the calls, never the turn's length, and
 * a call whose pair is not written yet (a native tool search completes before
 * the SDK history holds its pair) costs one empty index probe. Its receipt
 * stays until a later history write carries both items and its ID again; the
 * turn history sink keeps such IDs until then. Rows written before migration
 * 1979 have no tool_call_id, so a call whose items are only there stays pending
 * as well, for its turn's settlement, which pairs every receipt with history.
 * A result after any matching call item is a result after the earliest one, so
 * the newest-first walk is the same predicate as a whole-turn scan.
 */
async function durableToolCallPairIdsTx(
  tx: Pick<Database, "execute">,
  scope: { workspaceId: string; sessionId: string; turnId: string },
  pending: Array<{ id: string; callId: string; callType: string }>,
): Promise<string[]> {
  const unproven = new Map<string, { id: string; callType: string; resultType: string }>();
  for (const call of pending) {
    const resultType = TOOL_RESULT_TYPE_BY_CALL_TYPE[call.callType];
    if (resultType) unproven.set(call.callId, { id: call.id, callType: call.callType, resultType });
  }
  if (unproven.size === 0) return [];
  // Pending calls whose result item was already seen at a later position.
  const resultSeen = new Set<string>();
  const durable: string[] = [];
  const rows = await readSessionHistoryToolIdentities(tx, scope, [...unproven.keys()]);
  // Positions are unique per session, so each row is strictly older than
  // every row already seen.
  for (const row of rows) {
    const { callId, type } = row;
    if (callId === null || type === null) continue;
    const call = unproven.get(callId);
    if (!call) continue;
    if (type === call.callType && resultSeen.has(callId)) {
      durable.push(call.id);
      unproven.delete(callId);
    } else if (type === call.resultType) {
      resultSeen.add(callId);
    }
  }
  return durable;
}
