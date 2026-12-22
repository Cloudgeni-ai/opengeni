import * as schema from "../../schema";
import { omitOutputOnlyHistoryItemFields } from "@opengeni/codex";
import {
  type ResourceRef,
  SessionGoalSnapshot,
  TimelineAnnotations,
  messageTimeZoneFromTurnMetadata,
} from "@opengeni/contracts";
import { and, eq, inArray, sql } from "drizzle-orm";
import { fromPostgresLosslessText, withLosslessContentWriteVersion } from "../../lossless-json";
import { WAITED_FOR_MACHINE_OWNER_MODEL_CONTEXT } from "../../machine-owner-wait";
import { isSessionRealtimeDelegationTurnMetadata } from "../../session-realtime-ledger/delegation";
import { humanTurnSenderLabel } from "../../turn-initiator";
import { acknowledgeConsumedChildLifecycleNotices } from "../child-results";
import { durableUserHistoryItem } from "../history";
import type { SessionEventInsertWithPayload } from "../row-types";
import { selectQueuedSessionClaimBatch } from "../system-update-batches";
import { metadataWithTurnDispatchAttempt, readTurnDispatchMetadata } from "../turn-metadata";
import { mapSessionTurnForExecution } from "../turns";
import type { ClaimScope } from "./scope";
import type { ClaimSessionWorkForAttemptResult } from "./contract";
import { deliverPendingUpdates, persistDeliveredUpdateBatch } from "./deliver-updates";
import { registerAttempt } from "./register-attempt";

type QueuedBatch = Awaited<ReturnType<typeof selectQueuedSessionClaimBatch>>;

/** Claims the next queued message, with the messages it carries along. */
export async function claimQueuedTurn(
  scope: ClaimScope,
  queued: {
    queuedTurn: { id: string; trigger_event_id: string; metadata: Record<string, unknown> | null };
    queuedBatch: QueuedBatch["batch"];
    waitingMessages: QueuedBatch["waiting"];
  },
): Promise<ClaimSessionWorkForAttemptResult> {
  const { tx, workspaceId, input, session } = scope;
  const { sessionId, workflowId } = input;
  const { queuedTurn, queuedBatch, waitingMessages } = queued;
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
  const [{ historyPosition } = { historyPosition: 0 }] = await tx
    .select({
      historyPosition: sql<number>`coalesce(max(${schema.sessionHistoryItems.position}), -1) + 1`,
    })
    .from(schema.sessionHistoryItems)
    .where(
      and(
        eq(schema.sessionHistoryItems.workspaceId, workspaceId),
        eq(schema.sessionHistoryItems.sessionId, sessionId),
      ),
    );
  // Messages that waited for this machine's owner come first, in the
  // order they were sent, marked as such; then the claimed batch.
  const waitingHistory = waitingMessages.map((waitingTurn) => ({
    historyTurn: waitingTurn,
    modelContext: [WAITED_FOR_MACHINE_OWNER_MODEL_CONTEXT, waitingTurn.modelContext?.trim()]
      .filter(Boolean)
      .join("\n\n"),
    goalSnapshot: undefined,
  }));
  const historyTurns = [
    ...waitingHistory,
    ...[...queuedBatch.slice(0, -1), row].map((historyTurn) => ({
      historyTurn,
      modelContext: historyTurn.modelContext,
      goalSnapshot: SessionGoalSnapshot.parse(historyTurn.goalSnapshot),
    })),
  ];
  await tx.insert(schema.sessionHistoryItems).values(
    historyTurns.map(({ historyTurn, modelContext, goalSnapshot }, index) =>
      withLosslessContentWriteVersion(
        {
          accountId: session.accountId,
          workspaceId,
          sessionId,
          turnId: historyTurn.id,
          position: Number(historyPosition) + index,
          // Distinguish new attachment rows from the pre-pin history a
          // rolling upgrade has to replay once, without these new rows.
          pastedTextProjection:
            Array.isArray(historyTurn.resources) && historyTurn.resources.length > 0 ? {} : null,
          item: omitOutputOnlyHistoryItemFields(
            durableUserHistoryItem(
              fromPostgresLosslessText(historyTurn.prompt, historyTurn.promptCodecVersion),
              Array.isArray(historyTurn.resources) ? (historyTurn.resources as ResourceRef[]) : [],
              TimelineAnnotations.parse(historyTurn.annotations),
              modelContext,
              goalSnapshot,
              // Acceptance time, not claim time: a queued message keeps the
              // moment the user sent it.
              historyTurn.createdAt,
              humanTurnSenderLabel(historyTurn),
              // The sender's zone frozen in the turn at acceptance.
              messageTimeZoneFromTurnMetadata(historyTurn.metadata),
            ),
          ),
        },
        "item",
        "itemCodecVersion",
      ),
    ),
  );
  // Both the waiting messages and the batch's earlier members are
  // delivered with this turn and never run on their own.
  const consumed = [...waitingMessages, ...queuedBatch.slice(0, -1)];
  const consumedEvents: SessionEventInsertWithPayload[] = consumed.map((member, index) => ({
    accountId: session.accountId,
    workspaceId,
    sessionId,
    turnId: member.id,
    sequence: session.lastSequence + index + 1,
    type: "turn.superseded",
    payload: { reason: "steer", targetTurnId: row.id, beforeAttempt: true },
    occurredAt: now,
  }));
  if (consumed.length > 0) {
    await tx
      .update(schema.sessionTurns)
      .set({
        status: "superseded",
        version: sql`${schema.sessionTurns.version} + 1`,
        finishedAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(schema.sessionTurns.workspaceId, workspaceId),
          inArray(
            schema.sessionTurns.id,
            consumed.map((member) => member.id),
          ),
        ),
      );
  }
  const providerDelegatedTurn = isSessionRealtimeDelegationTurnMetadata(row.metadata);
  // Cross-session updates are already projected through
  // delegation.context.append. Keep them pending instead of consuming
  // them as hidden context on the provider-delegated ordinary turn. The
  // exact human delegation still supersedes a pending goal continuation,
  // just like any other accepted human turn.
  const delivered = providerDelegatedTurn
    ? await deliverPendingUpdates(
        scope,
        session.accountId,
        row.id,
        row.executionGeneration,
        session.lastSequence + consumed.length + 1,
        now,
        undefined,
        { supersedeGoalContinuations: true, deliverUpdates: false },
      )
    : await deliverPendingUpdates(
        scope,
        session.accountId,
        row.id,
        row.executionGeneration,
        session.lastSequence + consumed.length + 1,
        now,
        undefined,
        {
          supersedeGoalContinuations: true,
          receivingTurn: row,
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
