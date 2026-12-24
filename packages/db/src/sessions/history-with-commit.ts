import { sql } from "drizzle-orm";
import type { ActiveSessionHistoryFootprint } from "../active-session-history";
import type { Database } from "../database";
import { toPostgresLosslessJson } from "../lossless-json";
import type { TurnAttemptEventFenceResult } from "../session-attempt-fence";
import { TOOL_RESULT_TYPE_BY_CALL_TYPE } from "../session-tool-call-settlement";
import { type LaterAnswers, sent } from "../sent-together";
import {
  assertHistoryItemsStored,
  insertedHistoryFootprint,
  insertedHistoryItem,
  insertHistoryItems,
} from "./history-rows";
import { appendSessionHistoryItemsInTransaction } from "./history";
import { assertPendingToolCallCheckpointScope } from "./pending-tool-calls";

type HistoryAppend = Parameters<typeof appendSessionHistoryItemsInTransaction>[1];

/**
 * Store a turn's conversation items in the transaction that keeps the result or
 * the usage they belong to. Those were paid for, so they stay stored when the
 * history can't be.
 *
 * `added` is what the items add to the active footprint, or why they could not
 * be stored. Await it once the transaction committed.
 */
export async function keepSessionHistoryItemsInTransaction(
  tx: Database,
  input: HistoryAppend,
  fence: Extract<TurnAttemptEventFenceResult, { allowed: true }>,
  later: LaterAnswers,
): Promise<{ added: Promise<ActiveSessionHistoryFootprint> }> {
  const sending = sendSessionHistoryItems(tx, input, fence, later);
  if (sending) return { added: sending };
  const added = sent(
    tx.transaction((historyTx) => appendSessionHistoryItemsInTransaction(historyTx, input, fence)),
  );
  // Its savepoint must be gone before the transaction goes on.
  await added.catch(() => undefined);
  return { added };
}

/**
 * `appendSessionHistoryItemsInTransaction` for the usual case, where no
 * position is taken yet: nothing waits, so the items and the receipts they
 * retire leave together with COMMIT. A position that is taken refuses the
 * transaction, which then runs again and compares what is stored.
 *
 * Returns undefined, with nothing sent, when it can't assume that.
 */
function sendSessionHistoryItems(
  tx: Database,
  input: HistoryAppend,
  fence: Extract<TurnAttemptEventFenceResult, { allowed: true }>,
  later: LaterAnswers,
): Promise<ActiveSessionHistoryFootprint> | undefined {
  const callIds = input.completedToolCallIds ?? [];
  if (!later.assumed || !callIds.every(isStoredAsWritten)) return undefined;
  try {
    assertPendingToolCallCheckpointScope(
      {
        ...input,
        executionGeneration: input.expectedExecutionGeneration,
        attemptId: input.expectedAttemptId,
      },
      fence,
    );
  } catch (error) {
    return sent(Promise.reject(error));
  }
  const inserting =
    input.items.length > 0
      ? sent(insertHistoryItems(tx, input).returning(insertedHistoryItem))
      : undefined;
  if (inserting) later.assumed(inserting);
  // Sent behind the insert, so it sees its rows.
  if (callIds.length > 0) later.assumed(sent(clearDurableReceipts(tx, { ...input, callIds })));
  return sent(
    (async () => {
      const inserted = (await inserting) ?? [];
      assertHistoryItemsStored(input, inserted);
      return insertedHistoryFootprint(inserted);
    })(),
  );
}

/** The codec keeps such a call ID as it is, so SQL can compare it with the receipt's. */
function isStoredAsWritten(callId: string): boolean {
  return toPostgresLosslessJson(callId) === callId;
}

/**
 * Remove the receipts whose call and a later result are both in the turn's
 * history: `clearDurablePendingSessionToolCallsInTransaction` as one statement.
 * `tool_call_id` is the item's call ID with the full-history reader's
 * precedence (migration 1979), and an index leads to it.
 */
function clearDurableReceipts(
  tx: Database,
  scope: { workspaceId: string; sessionId: string; turnId: string; callIds: string[] },
) {
  const resultTypes = sql.join(
    Object.entries(TOOL_RESULT_TYPE_BY_CALL_TYPE).map(
      ([callType, resultType]) => sql`when ${callType}::text then ${resultType}::text`,
    ),
    sql` `,
  );
  return tx.execute(sql`
    delete from session_pending_tool_calls receipt
    where receipt.workspace_id = ${scope.workspaceId}::uuid
      and receipt.session_id = ${scope.sessionId}::uuid
      and receipt.turn_id = ${scope.turnId}::uuid
      and receipt.call_id = any(${sql.param(scope.callIds)}::text[])
      and receipt.result_item is not null
      and exists (
        select 1
        from session_history_items call
        join session_history_items result
          on result.workspace_id = call.workspace_id
          and result.session_id = call.session_id
          and result.turn_id = call.turn_id
          and result.tool_call_id = call.tool_call_id
          and result.position > call.position
        where call.workspace_id = ${scope.workspaceId}::uuid
          and call.session_id = ${scope.sessionId}::uuid
          and call.turn_id = ${scope.turnId}::uuid
          and call.tool_call_id = receipt.call_id
          and call.item ->> 'type' = receipt.call_type
          and result.item ->> 'type' = case receipt.call_type ${resultTypes} end
      )
  `);
}
