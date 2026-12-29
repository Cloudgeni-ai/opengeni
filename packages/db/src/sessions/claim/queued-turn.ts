import * as schema from "../../schema";
import { refreshAgentTaskNews } from "../../agent-tasks/deliver";
import { SessionGoalSnapshot } from "@opengeni/contracts";
import { and, eq, sql } from "drizzle-orm";
import { withLosslessContentWriteVersion } from "../../lossless-json";
import { isSessionRealtimeDelegationTurnMetadata } from "../../session-realtime-ledger/delegation";
import { acknowledgeConsumedChildLifecycleNotices } from "../child-results";
import {
  earlierPromptHistory,
  insertPromptHistory,
  retireEarlierMessages,
} from "../earlier-messages";
import { metadataWithTurnDispatchAttempt, readTurnDispatchMetadata } from "../turn-metadata";
import { mapSessionTurnForExecution } from "../turns";
import type { QueuedSessionClaim } from "../system-update-batches";
import type { ClaimScope } from "./scope";
import type { ClaimSessionWorkForAttemptResult } from "./contract";
import { deliverPendingUpdates, persistDeliveredUpdateBatch } from "./deliver-updates";
import { registerAttempt } from "./register-attempt";

/** Claims the next queued message, with the messages it carries along. */
export async function claimQueuedTurn(
  scope: ClaimScope,
  queued: {
    queuedTurn: { id: string; trigger_event_id: string; metadata: Record<string, unknown> | null };
    queuedBatch: QueuedSessionClaim["batch"];
    earlierMessages: QueuedSessionClaim["before"];
    withdrawnMessages: QueuedSessionClaim["withdrawn"];
  },
): Promise<ClaimSessionWorkForAttemptResult> {
  const { tx, workspaceId, input, session } = scope;
  const { sessionId, workflowId } = input;
  const { queuedTurn, queuedBatch, earlierMessages, withdrawnMessages } = queued;
  const id = queuedTurn.id;
  // The database guard makes this function the only supported
  // queued-to-running transition. Raw or stale claimers cannot bypass the
  // generation/active-pointer transaction.
  const now = new Date();
  const queuedDispatch = readTurnDispatchMetadata(queuedTurn?.metadata);
  if (queuedDispatch.kind === "malformed") {
    throw new Error(`Malformed turn dispatch metadata: ${queuedDispatch.reason}`);
  }
  if (queuedDispatch.generation >= Number.MAX_SAFE_INTEGER) {
    throw new Error("Turn dispatch generation exhausted; refusing to wrap or reuse it");
  }
  const dispatchGeneration = queuedDispatch.generation + 1;
  await tx.execute(sql`set local opengeni.session_inference_claim = '1'`);
  const [row] = await tx
    .update(schema.sessionTurns)
    .set({
      status: "running",
      temporalWorkflowId: workflowId,
      executionGeneration: sql`${schema.sessionTurns.executionGeneration} + 1`,
      activeAttemptId: input.attemptId,
      metadata: metadataWithTurnDispatchAttempt(queuedTurn?.metadata, {
        id: input.dispatchId,
        generation: dispatchGeneration,
        triggerEventId: queuedTurn!.trigger_event_id,
      }),
      version: sql`${schema.sessionTurns.version} + 1`,
      startedAt: now,
      updatedAt: now,
    })
    .where(and(eq(schema.sessionTurns.workspaceId, workspaceId), eq(schema.sessionTurns.id, id)))
    .returning();
  if (!row) {
    throw new Error(`Session turn not found: ${id}`);
  }
  await registerAttempt(scope, row);
  await insertPromptHistory(tx, session, [
    ...(await earlierPromptHistory(tx, earlierMessages)),
    ...[...queuedBatch.slice(0, -1), row].map((turn) => ({
      turn,
      modelContext: turn.modelContext,
      goalSnapshot: SessionGoalSnapshot.parse(turn.goalSnapshot),
    })),
  ]);
  // Both the earlier messages and the batch's earlier members are
  // delivered with this turn and never run on their own.
  const consumedEvents = await retireEarlierMessages(tx, session, {
    read: [...earlierMessages.map(({ turn }) => turn), ...queuedBatch.slice(0, -1)],
    withdrawn: withdrawnMessages,
    targetTurnId: row.id,
    firstSequence: session.lastSequence + 1,
    now,
  });
  const providerDelegatedTurn = isSessionRealtimeDelegationTurnMetadata(row.metadata);
  // Cross-session updates are already projected through
  // delegation.context.append. Keep them pending instead of consuming
  // them as hidden context on the provider-delegated ordinary turn. The
  // exact human delegation still supersedes a pending goal continuation,
  // just like any other accepted human turn.
  let nextSequence = session.lastSequence + consumedEvents.length + 1;
  const taskNews = providerDelegatedTurn
    ? null
    : await refreshAgentTaskNews(tx, session, row.id, nextSequence);
  nextSequence += taskNews?.events ?? 0;
  const delivered = providerDelegatedTurn
    ? await deliverPendingUpdates(
        scope,
        session.accountId,
        row.id,
        row.executionGeneration,
        nextSequence,
        now,
        undefined,
        { supersedeGoalContinuations: true, deliverUpdates: false },
      )
    : await deliverPendingUpdates(
        scope,
        session.accountId,
        row.id,
        row.executionGeneration,
        nextSequence,
        now,
        undefined,
        {
          supersedeGoalContinuations: true,
          receivingTurn: row,
          // Older news for another person would keep the tasks it lost from it.
          ...(taskNews ? { taskNews: taskNews.news, firstUpdateId: taskNews.loss } : {}),
        },
      );
  await persistDeliveredUpdateBatch(scope, delivered, session.accountId, row.id);
  // Same fence advance for a queued human/API turn that coalesced child
  // lifecycle notices into its own inference.
  await acknowledgeConsumedChildLifecycleNotices(tx, {
    workspaceId,
    sessionId,
    subjectId:
      row.initiatingHumanSubjectId ??
      (row.initiatorKind === "subject" ? row.initiatorSubjectId : null),
    childSessionIds: delivered.childSessionIds,
  });
  if (consumedEvents.length + delivered.events.length > 0) {
    await tx
      .insert(schema.sessionEvents)
      .values(
        withLosslessContentWriteVersion(
          [...consumedEvents, ...delivered.events],
          "payload",
          "payloadCodecVersion",
        ),
      );
  }
  await tx
    .update(schema.sessions)
    .set({
      status: "running",
      activeTurnId: row.id,
      queueVersion: session.queueVersion + 1,
      updatedAt: now,
    })
    .where(and(eq(schema.sessions.workspaceId, workspaceId), eq(schema.sessions.id, sessionId)));
  return { action: "claimed", turn: mapSessionTurnForExecution(row) };
}
