import {
  type LatencyMode,
  McpPersonalConnectionDelegations,
  PersonalResourceAttachmentSummary,
  type ReasoningEffort,
  type ResourceRef,
  type SandboxBackend,
  type SandboxOs,
  type SessionEvent,
  type SessionEventType,
  type SessionPromptRouting,
  type SessionTurn,
  type SessionTurnSource,
  type SessionTurnStatus,
  TimelineAnnotations,
  type ToolRef,
} from "@opengeni/contracts";
import { and, asc, eq, inArray } from "drizzle-orm";
import * as schema from "../schema";
import type { Database } from "../database";
import { fromPostgresLosslessJson, fromPostgresLosslessText } from "../lossless-json";
import { type SessionCommandActor, type SessionCommandReceiptRow } from "../session-control/types";
import { SessionControlInvariantError } from "../session-control/errors";
import {
  getCompletedSessionPromptCommandReceipt,
  lockSessionPromptCommandOperation,
} from "../session-control/command-receipts";
import { initiatorFromStorage } from "../turn-initiator";
import { getComposerDraftInTransaction, withEffectiveComposerDraftPolicy } from "./composer-draft";
import type { ComposerDraftRow } from "./types";

/**
 * How a person's prompt asks to be delivered. `steer_or_send` is resolved to
 * `steer` or `send` inside the prompt transaction (see
 * `submitHumanPromptInTransaction`); only the resolved one is recorded.
 * `add_or_send` is always a Send, marked for the running turn when that turn
 * may read it (`turn-additions.ts`).
 */
export type HumanPromptDelivery = "send" | "steer" | "steer_or_send" | "add_or_send";

/**
 * The receipt action of a prompt. `steer_or_send` may steer, so it shares the
 * Steer action; its request hash keeps it distinct from a plain Steer.
 * `add_or_send` never steers: it is a Send.
 */
export function humanPromptCommandAction(
  delivery: HumanPromptDelivery,
): "prompt.send" | "prompt.steer" {
  return delivery === "send" || delivery === "add_or_send" ? "prompt.send" : "prompt.steer";
}

export type SubmitHumanPromptResult = {
  receipt: SessionCommandReceiptRow;
  routing: SessionPromptRouting;
  queueVersion: number;
  accepted: SessionEvent;
  events: SessionEvent[];
  turn: SessionTurn;
  /** Current actor/session composer after an exact draft-bound submission. */
  draft: ComposerDraftRow | null;
  /** Backward-compatible row identities for lower-level callers. */
  acceptedEventId: string;
  eventIds: string[];
  turnId: string;
  wakeRevision: number;
  interruptionCount: number;
  workspaceControlEventId: string | null;
  /**
   * The chat runs on another person's personal machine, so this message waits
   * for its owner instead of running (`machine-owner-wait.ts`). As decided at
   * acceptance.
   */
  waitsForMachineOwner: boolean;
  replay: boolean;
};

export function mapSubmittedPromptEvent(
  row: typeof schema.sessionEvents.$inferSelect,
): SessionEvent {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    sessionId: row.sessionId,
    sequence: row.sequence,
    type: row.type as SessionEventType,
    payload: fromPostgresLosslessJson(row.payload, row.payloadCodecVersion),
    occurredAt: row.occurredAt.toISOString(),
    clientEventId: row.clientEventId,
    turnId: row.turnId,
    turnGeneration: row.turnGeneration,
    turnAttemptId: row.turnAttemptId,
    turnAssociation: row.turnAssociation as SessionEvent["turnAssociation"],
    duplicateOfEventId: row.duplicateOfEventId,
    duplicateReason: row.duplicateReason,
  };
}

export function mapSubmittedPromptTurn(row: typeof schema.sessionTurns.$inferSelect): SessionTurn {
  const personalConnections = McpPersonalConnectionDelegations.parse(
    row.personalConnectionDelegations,
  ).map(({ serverId, providerDomain }) => ({ serverId, providerDomain }));
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    sessionId: row.sessionId,
    triggerEventId: row.triggerEventId,
    temporalWorkflowId: row.temporalWorkflowId,
    status: row.status as SessionTurnStatus,
    source: row.source as SessionTurnSource,
    position: row.position,
    prompt: fromPostgresLosslessText(row.prompt, row.promptCodecVersion),
    annotations: TimelineAnnotations.parse(row.annotations),
    resources: row.resources as ResourceRef[],
    tools: row.tools as ToolRef[],
    toolsProvided: row.toolsProvided,
    model: row.model,
    reasoningEffort: row.reasoningEffort as ReasoningEffort,
    latencyMode: row.latencyMode as LatencyMode,
    sandboxBackend: row.sandboxBackend as SandboxBackend,
    sandboxOs: (row.sandboxOs as SandboxOs | null) ?? null,
    metadata: row.metadata,
    version: row.version,
    executionGeneration: row.executionGeneration,
    activeAttemptId: row.activeAttemptId,
    lineage: row.lineage,
    initiator: initiatorFromStorage(
      row.initiatorKind,
      row.initiatorSubjectId,
      row.initiatorContext ?? {},
    ),
    initiatorContext: row.initiatorContext ?? {},
    personalConnections,
    personalResources: row.personalResourceAttachmentSummary
      ? PersonalResourceAttachmentSummary.parse(row.personalResourceAttachmentSummary)
      : null,
    cancelledBy: row.cancelledBy,
    cancelReason: row.cancelReason,
    startedAt: row.startedAt ? row.startedAt.toISOString() : null,
    finishedAt: row.finishedAt ? row.finishedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function loadSubmittedHumanPromptReplay(
  db: Database,
  input: {
    workspaceId: string;
    sessionId: string;
    subjectId: string;
    delivery: HumanPromptDelivery;
    expectedDraftRevision?: number | null;
    receipt: SessionCommandReceiptRow;
  },
): Promise<SubmitHumanPromptResult> {
  const turnId = String(input.receipt.result.turnId ?? "");
  const acceptedEventId = String(input.receipt.result.acceptedEventId ?? "");
  const eventIds = Array.isArray(input.receipt.result.eventIds)
    ? input.receipt.result.eventIds.filter((id): id is string => typeof id === "string")
    : [];
  const wakeRevision = Number(input.receipt.result.wakeRevision ?? 0);
  if (!turnId || !acceptedEventId || wakeRevision < 1) {
    throw new SessionControlInvariantError("Replayed prompt receipt is incomplete");
  }
  const replayEvents = await db
    .select()
    .from(schema.sessionEvents)
    .where(
      and(
        eq(schema.sessionEvents.workspaceId, input.workspaceId),
        eq(schema.sessionEvents.sessionId, input.sessionId),
        inArray(schema.sessionEvents.id, eventIds),
      ),
    )
    .orderBy(asc(schema.sessionEvents.sequence));
  const [replayTurn] = await db
    .select()
    .from(schema.sessionTurns)
    .where(
      and(
        eq(schema.sessionTurns.workspaceId, input.workspaceId),
        eq(schema.sessionTurns.sessionId, input.sessionId),
        eq(schema.sessionTurns.id, turnId),
      ),
    )
    .limit(1);
  const events = replayEvents.map(mapSubmittedPromptEvent);
  const accepted = events.find((event) => event.id === acceptedEventId);
  if (!accepted || !replayTurn || events.length !== eventIds.length) {
    throw new SessionControlInvariantError("Replayed prompt rows are incomplete");
  }
  const replayDraft =
    input.expectedDraftRevision === null || input.expectedDraftRevision === undefined
      ? null
      : await withEffectiveComposerDraftPolicy(
          db,
          await getComposerDraftInTransaction(db, {
            workspaceId: input.workspaceId,
            sessionId: input.sessionId,
            subjectId: input.subjectId,
          }),
        );
  return {
    receipt: input.receipt,
    routing:
      input.receipt.result.routing === "accepted_for_execution" ||
      input.receipt.result.routing === "queued_for_execution" ||
      input.receipt.result.routing === "accepted_for_steering"
        ? input.receipt.result.routing
        : input.delivery === "steer" || input.delivery === "steer_or_send"
          ? "accepted_for_steering"
          : // Pre-routing receipts cannot reconstruct admission-time activity
            // or Pause truth. Queue is the only conservative placement; a
            // later turn.started event moves it into chat without duplication.
            "queued_for_execution",
    queueVersion: Number(input.receipt.appliedQueueVersion),
    accepted,
    events,
    turn: mapSubmittedPromptTurn(replayTurn),
    draft: replayDraft,
    acceptedEventId,
    eventIds,
    turnId,
    wakeRevision,
    interruptionCount: Number(input.receipt.result.interruptionCount ?? 0),
    workspaceControlEventId:
      typeof input.receipt.result.workspaceControlEventId === "string"
        ? input.receipt.result.workspaceControlEventId
        : null,
    waitsForMachineOwner: input.receipt.result.waitsForMachineOwner === true,
    replay: true,
  };
}

export async function replaySubmittedHumanPromptFromBoundaryReceipt(
  db: Database,
  input: {
    workspaceId: string;
    sessionId: string;
    subjectId: string;
    actor: SessionCommandActor;
    operationKey: string;
    delivery: HumanPromptDelivery;
    boundaryRequestHash: string;
    expectedDraftRevision?: number | null;
    /** Wait for an overlapping same-key transaction before checking committed replay truth. */
    serializeOperation?: boolean;
  },
): Promise<SubmitHumanPromptResult | null> {
  if (input.serializeOperation) {
    await lockSessionPromptCommandOperation(db, input);
  }
  const receipt = await getCompletedSessionPromptCommandReceipt(db, {
    workspaceId: input.workspaceId,
    actor: input.actor,
    action: humanPromptCommandAction(input.delivery),
    targetSessionId: input.sessionId,
    operationKey: input.operationKey,
    boundaryRequestHash: input.boundaryRequestHash,
  });
  if (!receipt) return null;
  return await loadSubmittedHumanPromptReplay(db, { ...input, receipt });
}
