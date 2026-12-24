import type { GovernedLearningActivationUndoReceipt } from "@opengeni/contracts";
import {
  enqueueMemorySlackPublication,
  getCurrentMemorySlackPublicationConfiguration,
  type Database,
  type EnqueueMemorySlackPublicationResult,
} from "@opengeni/db";

/**
 * Narrow post-persistence notification port for undone governed-learning
 * activations (migration 0269). The database owns policy, authority, and the
 * immutable receipts; this adapter only projects bounded, content-free facts
 * into the existing Slack publication outbox. It never reads proposal content
 * or destination bodies. New activations no longer happen, so an undo is the
 * only event.
 */
export type GovernedLearningSlackEvent = {
  kind: "undone";
  receipt: GovernedLearningActivationUndoReceipt;
};

export type GovernedLearningSlackPublicationResult =
  | { kind: "policy_quiet"; enqueue: null }
  | { kind: "enqueued"; enqueue: EnqueueMemorySlackPublicationResult };

export type GovernedLearningSlackProjection = {
  summary: string;
  outcome: "undone";
  destination: "instruction_policy" | "preference";
  sourceKind: null;
  destinationRevisionId: string;
  destinationVersion: number;
  activationReceiptId: string;
  undoReceiptId: string;
  occurredAt: string;
};

const DESTINATION_LABEL: Record<"instruction_policy" | "preference", string> = {
  instruction_policy: "workspace instruction policy",
  preference: "workspace preference",
};

const UNDO_IMPORTANCE = "major";

export function governedLearningSlackProjection(
  event: GovernedLearningSlackEvent,
): GovernedLearningSlackProjection {
  const receipt = event.receipt;
  return {
    summary: `Undid an automatic ${DESTINATION_LABEL[receipt.destination]} activation (revision ${receipt.destinationOldVersion} → ${receipt.destinationNewVersion}).`,
    outcome: "undone",
    destination: receipt.destination,
    sourceKind: null,
    destinationRevisionId: receipt.destinationActivatedRevisionId,
    destinationVersion: receipt.destinationNewVersion,
    activationReceiptId: receipt.activationReceiptId,
    undoReceiptId: receipt.id,
    occurredAt: receipt.effectiveAt,
  };
}

export async function publishGovernedLearningEventToSlack(
  db: Database,
  event: GovernedLearningSlackEvent,
  options: {
    configuration?: typeof getCurrentMemorySlackPublicationConfiguration;
    enqueue?: typeof enqueueMemorySlackPublication;
  } = {},
): Promise<GovernedLearningSlackPublicationResult> {
  const workspaceId = event.receipt.workspaceId;
  const configuration = await (
    options.configuration ?? getCurrentMemorySlackPublicationConfiguration
  )(db, workspaceId);
  const deliveryMode = configuration?.autoImportances.includes(UNDO_IMPORTANCE)
    ? "auto"
    : configuration?.reviewImportances.includes(UNDO_IMPORTANCE)
      ? "review"
      : null;
  if (!configuration?.enabled || !deliveryMode) return { kind: "policy_quiet", enqueue: null };

  const projection = governedLearningSlackProjection(event);
  const receipt = event.receipt;
  const enqueue = await (options.enqueue ?? enqueueMemorySlackPublication)(db, {
    accountId: receipt.accountId,
    workspaceId,
    sourceType: "durable_learning",
    sourceId: receipt.id,
    sourceVersion: String(projection.destinationVersion),
    sourceIdempotencyKey: `governed-learning:${event.kind}:${receipt.id}`,
    projection: { ...projection },
    importance: UNDO_IMPORTANCE,
    deliveryMode,
    actor: {
      kind: "service",
      subjectId: receipt.serviceActorSubjectId,
      initiatingHumanSubjectId: receipt.initiatingHumanSubjectId,
      sessionId: null,
      attemptId: null,
    },
  });
  return { kind: "enqueued", enqueue };
}
