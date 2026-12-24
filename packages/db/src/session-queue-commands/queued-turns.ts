import { eq } from "drizzle-orm";
import * as schema from "../schema";
import type { Database, SessionActivityDatabase } from "../database";
import { reopenDecisionCardForRemovedTurn } from "../decision-cards/write";
import { withLosslessContentWriteVersion } from "../lossless-json";
import { type SessionCommandActor } from "../session-control/types";
import {
  canonicalSessionCommandHash,
  reserveSessionCommandReceipt,
  updateSessionCommandReceiptResult,
} from "../session-control/command-receipts";
import { lockSessionEventWriteRows } from "../session-control/write-lock";
import { lockWorkspaceInferenceControl } from "../session-control/workspace-lock";
import { notifyActorDraftChanged } from "../session-list-notifications";
import {
  draftAnnotationsFromTurn,
  draftIsNonEmpty,
  getComposerDraftInTransaction,
  withCanonicalResourceMountPaths,
} from "./composer-draft";
import { QueueCommandConflictError } from "./errors";
import { loadQueuedTurns, normalizeQueuePositions } from "./queue-order";
import { lockSession } from "./steer-supersession";
import type { ComposerDraftRow, QueueCommandResult } from "./types";

export type EditQueueCommandResult = QueueCommandResult & {
  draft: ComposerDraftRow;
};

export async function moveQueuedTurnInTransaction(
  db: SessionActivityDatabase,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    turnId: string;
    beforeTurnId: string | null;
    expectedQueueVersion: number;
    actor: SessionCommandActor;
    operationKey: string;
    /**
     * Bound the workspace control prefix wait (request-scoped API callers pass
     * `workspaceControlRequestLockTimeoutMs()`); omit for lifecycle callers.
     */
    controlLockTimeoutMs?: number;
  },
): Promise<QueueCommandResult> {
  await lockWorkspaceInferenceControl(db, input.workspaceId, "share", {
    ...(input.controlLockTimeoutMs !== undefined
      ? { lockTimeoutMs: input.controlLockTimeoutMs }
      : {}),
  });
  await lockSessionEventWriteRows(db, {
    rowProjection: "event",
    workspaceId: input.workspaceId,
    controlLock: "already_locked",
  });
  let session = await lockSession(db, input.workspaceId, input.sessionId);
  const requestHash = canonicalSessionCommandHash({
    beforeTurnId: input.beforeTurnId,
    expectedQueueVersion: input.expectedQueueVersion,
  });
  const reserved = await reserveSessionCommandReceipt(db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    actor: input.actor,
    action: "queue.move",
    targetSessionId: input.sessionId,
    targetTurnId: input.turnId,
    operationKey: input.operationKey,
    canonicalRequestHash: requestHash,
  });
  if (reserved.replay && reserved.receipt.appliedQueueVersion !== null) {
    return {
      receipt: reserved.receipt,
      queueVersion: session.queueVersion,
      items: await loadQueuedTurns(db, input.workspaceId, input.sessionId),
      eventIds: [],
      replay: true,
    };
  }
  if (session.queueVersion !== input.expectedQueueVersion) {
    throw new QueueCommandConflictError("QUEUE_VERSION_CHANGED", "Queue order changed", {
      queueVersion: session.queueVersion,
    });
  }
  const rows = await loadQueuedTurns(db, input.workspaceId, input.sessionId, true);
  const target = rows.find((row) => row.id === input.turnId);
  if (!target) {
    throw new QueueCommandConflictError("QUEUE_PROMPT_STARTED", "Prompt is no longer waiting", {
      queueVersion: session.queueVersion,
    });
  }
  if (input.beforeTurnId === input.turnId) {
    throw new QueueCommandConflictError(
      "QUEUE_ANCHOR_CHANGED",
      "Prompt cannot move before itself",
      {
        queueVersion: session.queueVersion,
        turnVersion: target.version,
      },
    );
  }
  const withoutTarget = rows.filter((row) => row.id !== input.turnId);
  const anchorIndex =
    input.beforeTurnId === null
      ? withoutTarget.length
      : withoutTarget.findIndex((row) => row.id === input.beforeTurnId);
  if (anchorIndex < 0) {
    throw new QueueCommandConflictError("QUEUE_ANCHOR_CHANGED", "Queue anchor changed", {
      queueVersion: session.queueVersion,
      turnVersion: target.version,
    });
  }
  const ordered = [...withoutTarget];
  ordered.splice(anchorIndex, 0, target);
  const changed = ordered.some((row, index) => row.id !== rows[index]?.id);
  const queueVersion = changed ? session.queueVersion + 1 : session.queueVersion;
  const eventIds: string[] = [];
  if (changed) {
    await normalizeQueuePositions(
      db,
      input.workspaceId,
      input.sessionId,
      ordered.map((row) => row.id),
    );
    const [event] = await db
      .insert(schema.sessionEvents)
      .values(
        withLosslessContentWriteVersion(
          {
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            sessionId: input.sessionId,
            sequence: session.lastSequence + 1,
            type: "session.queue.changed",
            turnId: target.id,
            payload: {
              operation: "move",
              queueVersion,
              turnId: target.id,
              beforeTurnId: input.beforeTurnId,
            },
            occurredAt: new Date(),
          },
          "payload",
          "payloadCodecVersion",
        ),
      )
      .returning({ id: schema.sessionEvents.id });
    if (!event) throw new Error("Queue move event was not inserted");
    eventIds.push(event.id);
    await db
      .update(schema.sessions)
      .set({
        queueVersion,
        updatedAt: new Date(),
      })
      .where(eq(schema.sessions.id, input.sessionId));
  }
  const receipt = await updateSessionCommandReceiptResult(db, reserved.receipt.id, {
    queueVersion,
    turnVersion: target.version,
    result: { changed, beforeTurnId: input.beforeTurnId },
  });
  return {
    receipt,
    queueVersion,
    items: await loadQueuedTurns(db, input.workspaceId, input.sessionId),
    eventIds,
    replay: false,
  };
}

export async function deleteSessionQueueItemInTransaction(
  db: SessionActivityDatabase,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    turnId: string;
    expectedTurnVersion: number;
    actor: SessionCommandActor;
    operationKey: string;
    reason?: string | null;
    /**
     * Bound the workspace control prefix wait (request-scoped API callers pass
     * `workspaceControlRequestLockTimeoutMs()`); omit for lifecycle callers.
     */
    controlLockTimeoutMs?: number;
  },
): Promise<QueueCommandResult> {
  await lockWorkspaceInferenceControl(db, input.workspaceId, "share", {
    ...(input.controlLockTimeoutMs !== undefined
      ? { lockTimeoutMs: input.controlLockTimeoutMs }
      : {}),
  });
  await lockSessionEventWriteRows(db, {
    rowProjection: "event",
    workspaceId: input.workspaceId,
    controlLock: "already_locked",
  });
  let session = await lockSession(db, input.workspaceId, input.sessionId);
  const requestHash = canonicalSessionCommandHash({
    expectedTurnVersion: input.expectedTurnVersion,
    reason: input.reason ?? null,
  });
  const reserved = await reserveSessionCommandReceipt(db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    actor: input.actor,
    action: "queue.delete",
    targetSessionId: input.sessionId,
    targetTurnId: input.turnId,
    operationKey: input.operationKey,
    canonicalRequestHash: requestHash,
  });
  if (reserved.replay && reserved.receipt.appliedQueueVersion !== null) {
    return {
      receipt: reserved.receipt,
      queueVersion: session.queueVersion,
      items: await loadQueuedTurns(db, input.workspaceId, input.sessionId),
      eventIds: [],
      replay: true,
    };
  }
  const turn = (
    await lockSessionEventWriteRows(db, {
      workspaceId: input.workspaceId,
      controlLock: "already_locked",
      workspaceLock: "already_locked",
      turnIds: [input.turnId],
    })
  ).turns[0];
  if (!turn || turn.status !== "queued" || !["user", "api"].includes(turn.source)) {
    throw new QueueCommandConflictError("QUEUE_PROMPT_STARTED", "Prompt is no longer waiting", {
      queueVersion: session.queueVersion,
      ...(turn ? { turnVersion: turn.version } : {}),
    });
  }
  if (turn.version !== input.expectedTurnVersion) {
    throw new QueueCommandConflictError("PROMPT_CHANGED", "Prompt changed", {
      queueVersion: session.queueVersion,
      turnVersion: turn.version,
    });
  }
  const now = new Date();
  const queueVersion = session.queueVersion + 1;
  await db
    .update(schema.sessionTurns)
    .set({
      status: "cancelled",
      cancelledBy:
        input.actor.type === "agent_attempt"
          ? `attempt:${input.actor.attemptId}`
          : input.actor.subjectId,
      cancelReason: input.reason ?? "human_delete",
      version: turn.version + 1,
      finishedAt: now,
      updatedAt: now,
    })
    .where(eq(schema.sessionTurns.id, turn.id));
  await reopenDecisionCardForRemovedTurn(db as unknown as Database, {
    workspaceId: input.workspaceId,
    accountId: input.accountId,
    turnId: turn.id,
    now,
  });
  const remaining = await loadQueuedTurns(db, input.workspaceId, input.sessionId, true);
  await normalizeQueuePositions(
    db,
    input.workspaceId,
    input.sessionId,
    remaining.map((row) => row.id),
  );
  const [event] = await db
    .insert(schema.sessionEvents)
    .values(
      withLosslessContentWriteVersion(
        {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          sequence: session.lastSequence + 1,
          type: "session.queue.changed",
          turnId: turn.id,
          payload: {
            operation: "delete",
            queueVersion,
            turnId: turn.id,
          },
          occurredAt: now,
        },
        "payload",
        "payloadCodecVersion",
      ),
    )
    .returning({ id: schema.sessionEvents.id });
  if (!event) throw new Error("Queue delete event was not inserted");
  await db
    .update(schema.sessions)
    .set({
      queueVersion,
      updatedAt: now,
    })
    .where(eq(schema.sessions.id, input.sessionId));
  const receipt = await updateSessionCommandReceiptResult(db, reserved.receipt.id, {
    queueVersion,
    turnVersion: turn.version + 1,
    result: { reason: input.reason ?? "human_delete" },
  });
  return {
    receipt,
    queueVersion,
    items: remaining,
    eventIds: [event.id],
    replay: false,
  };
}

export async function editQueuedTurnInTransaction(
  db: SessionActivityDatabase,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    turnId: string;
    subjectId: string;
    expectedTurnVersion: number;
    expectedDraftRevision: number;
    replaceDraft: boolean;
    actor: SessionCommandActor;
    operationKey: string;
    /**
     * Bound the workspace control prefix wait (request-scoped API callers pass
     * `workspaceControlRequestLockTimeoutMs()`); omit for lifecycle callers.
     */
    controlLockTimeoutMs?: number;
  },
): Promise<EditQueueCommandResult> {
  await lockWorkspaceInferenceControl(db, input.workspaceId, "share", {
    ...(input.controlLockTimeoutMs !== undefined
      ? { lockTimeoutMs: input.controlLockTimeoutMs }
      : {}),
  });
  await lockSessionEventWriteRows(db, {
    rowProjection: "event",
    workspaceId: input.workspaceId,
    controlLock: "already_locked",
  });
  let session = await lockSession(db, input.workspaceId, input.sessionId);
  const requestHash = canonicalSessionCommandHash({
    expectedTurnVersion: input.expectedTurnVersion,
    expectedDraftRevision: input.expectedDraftRevision,
    replaceDraft: input.replaceDraft,
  });
  const reserved = await reserveSessionCommandReceipt(db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    actor: input.actor,
    action: "queue.edit",
    targetSessionId: input.sessionId,
    targetTurnId: input.turnId,
    operationKey: input.operationKey,
    canonicalRequestHash: requestHash,
  });
  const existingDraft = await getComposerDraftInTransaction(db, {
    ...input,
    lock: true,
  });
  if (reserved.replay && reserved.receipt.appliedQueueVersion !== null) {
    if (!existingDraft) throw new Error("Replayed queue Edit has no durable draft");
    return {
      receipt: reserved.receipt,
      queueVersion: session.queueVersion,
      items: await loadQueuedTurns(db, input.workspaceId, input.sessionId),
      draft: existingDraft,
      eventIds: [],
      replay: true,
    };
  }
  const draftRevision = existingDraft?.revision ?? 0;
  if (draftRevision !== input.expectedDraftRevision) {
    throw new QueueCommandConflictError("DRAFT_CHANGED", "Composer draft changed", {
      queueVersion: session.queueVersion,
      draftRevision,
    });
  }
  if (existingDraft && draftIsNonEmpty(existingDraft) && !input.replaceDraft) {
    throw new QueueCommandConflictError("DRAFT_NOT_EMPTY", "Composer draft is not empty", {
      queueVersion: session.queueVersion,
      draftRevision,
    });
  }
  const turn = (
    await lockSessionEventWriteRows(db, {
      workspaceId: input.workspaceId,
      controlLock: "already_locked",
      workspaceLock: "already_locked",
      turnIds: [input.turnId],
    })
  ).turns[0];
  if (!turn || turn.status !== "queued" || !["user", "api"].includes(turn.source)) {
    throw new QueueCommandConflictError("QUEUE_PROMPT_STARTED", "Prompt is no longer waiting", {
      queueVersion: session.queueVersion,
      draftRevision,
      ...(turn ? { turnVersion: turn.version } : {}),
    });
  }
  if (turn.version !== input.expectedTurnVersion) {
    throw new QueueCommandConflictError("PROMPT_CHANGED", "Prompt changed", {
      queueVersion: session.queueVersion,
      turnVersion: turn.version,
      draftRevision,
    });
  }
  if (turn.personalResourceAttachmentSummary?.mode === "once") {
    throw new QueueCommandConflictError(
      "ONCE_ATTACHMENT_IMMUTABLE",
      "A queued prompt with a once personal-resource attachment cannot be edited into new work",
      {
        queueVersion: session.queueVersion,
        turnVersion: turn.version,
        draftRevision,
      },
    );
  }
  const nextDraftRevision = draftRevision + 1;
  const draftValues = {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    subjectId: input.subjectId,
    revision: nextDraftRevision,
    text: turn.prompt,
    annotations: draftAnnotationsFromTurn(turn.annotations),
    resources: withCanonicalResourceMountPaths(turn.resources),
    tools: [],
    toolsProvided: false,
    model: turn.model,
    reasoningEffort: turn.reasoningEffort,
    latencyMode: turn.latencyMode,
    // Editing a queued message keeps the settings it was sent with.
    policyFollowsSession: false,
    sourceTurnId: turn.id,
    sourceTurnVersion: turn.version,
    updatedAt: new Date(),
  };
  const [draft] = existingDraft
    ? await db
        .update(schema.composerDrafts)
        .set(draftValues)
        .where(eq(schema.composerDrafts.id, existingDraft.id))
        .returning()
    : await db.insert(schema.composerDrafts).values(draftValues).returning();
  if (!draft) throw new Error("Queue Edit did not persist its draft");
  await notifyActorDraftChanged(db as unknown as Database, {
    workspaceId: input.workspaceId,
    subjectId: input.subjectId,
    sessionId: input.sessionId,
  });
  const now = new Date();
  const queueVersion = session.queueVersion + 1;
  await db
    .update(schema.sessionTurns)
    .set({
      status: "withdrawn_for_edit",
      cancelledBy: input.subjectId,
      cancelReason: "withdrawn_for_edit",
      version: turn.version + 1,
      finishedAt: now,
      updatedAt: now,
    })
    .where(eq(schema.sessionTurns.id, turn.id));
  await reopenDecisionCardForRemovedTurn(db as unknown as Database, {
    workspaceId: input.workspaceId,
    accountId: input.accountId,
    turnId: turn.id,
    now,
  });
  const remaining = await loadQueuedTurns(db, input.workspaceId, input.sessionId, true);
  await normalizeQueuePositions(
    db,
    input.workspaceId,
    input.sessionId,
    remaining.map((row) => row.id),
  );
  const [event] = await db
    .insert(schema.sessionEvents)
    .values(
      withLosslessContentWriteVersion(
        {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          sequence: session.lastSequence + 1,
          type: "session.queue.changed",
          turnId: turn.id,
          payload: {
            operation: "edit",
            queueVersion,
            turnId: turn.id,
            draftRevision: nextDraftRevision,
          },
          occurredAt: now,
        },
        "payload",
        "payloadCodecVersion",
      ),
    )
    .returning({ id: schema.sessionEvents.id });
  if (!event) throw new Error("Queue edit event was not inserted");
  await db
    .update(schema.sessions)
    .set({
      queueVersion,
      updatedAt: now,
    })
    .where(eq(schema.sessions.id, input.sessionId));
  const receipt = await updateSessionCommandReceiptResult(db, reserved.receipt.id, {
    queueVersion,
    turnVersion: turn.version + 1,
    draftRevision: nextDraftRevision,
    result: { sourceTurnId: turn.id },
  });
  return {
    receipt,
    queueVersion,
    items: remaining,
    draft,
    eventIds: [event.id],
    replay: false,
  };
}
