import {
  ClaudeProviderAccountAuthoritySnapshotV1,
  MESSAGE_TIME_ZONE_METADATA_KEY,
  WORKSPACE_CLAUDE_PROVIDER_ACCOUNT_AUTHORITY_SNAPSHOT_V1,
} from "@opengeni/contracts";
import {
  receiverSubscriptionAuthorityV2InTransaction,
  receiverSubscriptionAuthorityInTransaction,
  sharedPoolSubscriptionAuthoritySnapshotsInTransaction,
} from "./accepted-subscription-authority";
import { acceptSessionFileAttachments } from "./session-file-attachments";
import { admitRequestedRepositories } from "./session-resource-removal";
import { ArchivedSessionImportError } from "./archived-session-imports";
import { SessionArchivedError } from "./session-archive-errors";
import {
  effectiveSessionPolicyQuery,
  withEffectiveSessionPolicy,
} from "./session-execution-policy";
import {
  parseAcceptedMcpAccountBindings,
  parseConnectionAccountIntent,
} from "./mcp-account-bindings";
import { withoutLapsedWorkspaceAccountBindings } from "./lapsed-workspace-account-bindings";
import {
  WORKSPACE_XAI_PROVIDER_ACCOUNT_AUTHORITY_SNAPSHOT_V1,
  XaiProviderAccountAuthoritySnapshotV1,
  DraftTimelineAnnotations,
  McpPersonalConnectionDelegations,
  PersonalResourceAttachmentSummary,
  TimelineAnnotations,
  metadataWithTurnExecutionPolicyV1,
  mergeResourceRefs,
  parseSessionRemovedRepositories,
  renderTimelineAnnotationsForModel,
  ResourceRef,
  resourceMountPath,
  stableJson,
  sessionTurnSurfaceOrNull,
  turnExecutionPolicyAuditMetadata,
  type SessionTurnSurface,
  type BillingOrigin,
  type McpPersonalConnectionDelegation,
  type McpConnectionAccountBinding,
  type ConnectionAccountIntent,
  type DraftTimelineAnnotation,
  type LatencyMode,
  type ReasoningEffort,
  type SandboxBackend,
  type SandboxOs,
  type SessionEvent,
  type SessionEventType,
  type SessionPromptRouting,
  type SessionTurn,
  type SessionTurnSource,
  type SessionTurnStatus,
  type ToolRef,
  type TurnExecutionPolicyV1,
  type TimelineAnnotation,
  type PersonalResourceAttachmentIntent,
} from "@opengeni/contracts";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import {
  withSessionRlsActorContext,
  withWorkspaceSessionActivityRls,
  setSubjectRlsContext,
  type Database,
  type SessionActivityDatabase,
} from "./database";
import {
  fromPostgresLosslessJson,
  fromPostgresLosslessText,
  withLosslessContentWriteVersion,
} from "./lossless-json";
import { withBoundSessionEventPayloads } from "./session-event-write-bounds";
import {
  runnableQueuedTurnExists,
  sessionMachineOwnerSubject,
  waitsForMachineOwnerSql,
} from "./machine-owner-wait";
import { closePendingSessionToolCallsInTransaction } from "./session-tool-call-settlement";
import { deleteSubscriptionCoreWaitersForTurns } from "./subscription-core/waiters";
import { cancelTurnInteractionInterventionsInTransaction } from "./browser-auth";
import {
  AgentCommandAuthorityError,
  assertAgentCommandAuthorityInTransaction,
  autoResumeSessionBranchInTransaction,
  canonicalSessionCommandHash,
  evaluateSessionControl,
  lockSessionEventWriteRows,
  lockSessionPromptCommandOperation,
  lockWorkspaceInferenceControl,
  lockWorkspaceInferenceControlForAdmission,
  getCompletedSessionPromptCommandReceipt,
  registerInternalUpdateWakeInTransaction,
  reserveSessionCommandReceipt,
  reserveSessionPromptCommandReceipt,
  registerSessionWorkflowWakeInTransaction,
  type SessionCommandActor,
  type SessionCommandReceiptRow,
  SessionControlConflictError,
  SessionControlInvariantError,
  updateSessionCommandReceiptResult,
} from "./session-control";
import { sessionRealtimeIsActiveInTransaction } from "./session-realtime-state";
import { lockSiteRuntimeAdmission } from "./site-runtime-admission";
import { notifyActorDraftChanged } from "./session-list-notifications";
import { autoResumeGoalPausedByCapInTransaction } from "./session-goal-pacing";
import {
  mirrorSessionRealtimeContextInTransaction,
  renderRealtimeHumanInputContext,
  renderRealtimeHumanInputResponseContext,
} from "./session-realtime-mirror";
import * as schema from "./schema";
import {
  frozenInitiatorForCommandActor,
  initiatorColumns,
  initiatorFromStorage,
  sameTurnSender,
  type FrozenTurnInitiator,
} from "./turn-initiator";
import {
  copySubscriptionAuthorityCompatInTransaction,
  coreSubscriptionAuthorityV2ForAcceptanceInTransaction,
  subscriptionAuthorityV2OrEmpty,
} from "./subscription-core-acceptance-authority";
import { insertSessionTurn } from "./session-turn-creation";
import { assertActiveManagedHumanOrganizationMembership } from "./organization-membership-lifecycle";
import { acceptTurnPersonalResourceAttachmentInTransaction } from "./user-resource-authority";
import {
  TURN_ADDITION_DELIVERY,
  TURN_ADDITION_TARGET_METADATA_KEY,
  turnAdditionTargetInTransaction,
} from "./turn-additions";

type SessionEventInsertWithPayload = typeof schema.sessionEvents.$inferInsert & {
  payload: unknown;
};

export type QueueCommandConflictCode =
  | "QUEUE_VERSION_CHANGED"
  | "QUEUE_PROMPT_STARTED"
  | "QUEUE_ANCHOR_CHANGED"
  | "PROMPT_CHANGED"
  | "DRAFT_CHANGED"
  | "DRAFT_NOT_EMPTY"
  | "EDIT_SOURCE_CHANGED"
  | "ONCE_ATTACHMENT_IMMUTABLE"
  | "WAITING_FOR_MACHINE_OWNER";

export class QueueCommandConflictError extends Error {
  readonly name = "QueueCommandConflictError";

  constructor(
    readonly code: QueueCommandConflictCode,
    message: string,
    readonly current: {
      queueVersion: number;
      turnVersion?: number;
      draftRevision?: number;
    },
  ) {
    super(message);
  }
}

/**
 * A session that keeps personal memory (a private session or a user-scoped
 * memory session) can only run work caused by a verified human: its owner for
 * a private session. Every turn resolves that owner before the model runs, so
 * admitting a prompt without one only produces a turn that fails on start.
 * Refuse it at admission with a reason the caller can act on.
 */
export class PersonalSessionInitiatorRequiredError extends Error {
  readonly name = "PersonalSessionInitiatorRequiredError";
  readonly code = "PERSONAL_SESSION_OWNER_REQUIRED";

  constructor() {
    super(
      "This session keeps personal memory, so it only accepts messages sent by its owner. Send it as that person, or use a shared session.",
    );
  }
}

/**
 * Mirrors the personal-destination guard every agent attempt applies on start
 * (`knowledge_resolve_actor` / `knowledge_learning_for_turn`, migration 0868).
 * A personal workspace alone is not personal memory without a human: work
 * there with no initiating human (a published Site's visitor, other service
 * work) starts in the Workspace destination with learning off, so its
 * follow-up prompts are admitted like its first one.
 */
function assertPersonalSessionInitiator(input: {
  session: { visibility: string; memoryScope: string; ownerSubjectId: string | null };
  initiatingHumanSubjectId: string | null;
}): void {
  const subject = input.initiatingHumanSubjectId;
  const ownerMismatch =
    input.session.visibility === "user_private" && input.session.ownerSubjectId !== subject;
  if (subject && !ownerMismatch) return;
  const personal =
    input.session.visibility === "user_private" || input.session.memoryScope === "user";
  if (personal) throw new PersonalSessionInitiatorRequiredError();
}

export type ComposerDraftRow = typeof schema.composerDrafts.$inferSelect;
export type QueuedTurnRow = typeof schema.sessionTurns.$inferSelect;

export type QueueCommandResult = {
  receipt: SessionCommandReceiptRow;
  queueVersion: number;
  items: QueuedTurnRow[];
  eventIds: string[];
  replay: boolean;
};

export type EditQueueCommandResult = QueueCommandResult & {
  draft: ComposerDraftRow;
};

export type SteerQueueCommandResult = QueueCommandResult & {
  interruptionCount: number;
  workspaceControlEventId: string | null;
  workflowId: string;
  wakeRevision: number;
};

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

function mapSubmittedPromptEvent(row: typeof schema.sessionEvents.$inferSelect): SessionEvent {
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

function mapSubmittedPromptTurn(row: typeof schema.sessionTurns.$inferSelect): SessionTurn {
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

async function loadSubmittedHumanPromptReplay(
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

/**
 * When the target reads an Agent message, as known when it was accepted. A
 * message is Queue: `starts_next_turn` (the target was idle, so it wakes now),
 * `after_current_turn` (mid-turn: read once that turn ends), `after_resume`
 * (paused) or `when_next_turn_starts` (it cannot start a turn right now).
 */
export type AgentMessageReadAt =
  | "starts_next_turn"
  | "after_current_turn"
  | "after_resume"
  | "when_next_turn_starts";

/**
 * When the target reads an Agent Steer: at its `next_step`, `after_compaction`
 * when a context compaction is in flight, `replaces_waiting_turn` when its turn
 * had no live attempt (waiting for an approval, an answer or capacity) and the
 * steer superseded it now, cancelling its open questions and approvals, or
 * `starts_next_turn` when it had no turn at all.
 */
export type AgentSteerReadAt =
  | "starts_next_turn"
  | "next_step"
  | "after_compaction"
  | "replaces_waiting_turn";

function storedReadAt<ReadAt extends string>(
  value: unknown,
  allowed: readonly ReadAt[],
): ReadAt | null {
  return typeof value === "string" && (allowed as readonly string[]).includes(value)
    ? (value as ReadAt)
    : null;
}

export type AgentInternalUpdateCommandResult<
  ReadAt extends AgentMessageReadAt | AgentSteerReadAt = AgentMessageReadAt | AgentSteerReadAt,
> = {
  receipt: SessionCommandReceiptRow;
  updateId: string;
  readAt: ReadAt;
  eventIds: string[];
  wakeRevision: number | null;
  shouldSignal: boolean;
  workflowId: string;
  effectiveState: "active" | "paused";
  interruptionCount: number;
  workspaceControlEventId: string | null;
  replay: boolean;
};

async function personalConnectionDelegationsForAgentActor(
  db: Database,
  workspaceId: string,
  actor: Extract<SessionCommandActor, { type: "agent_attempt" }>,
): Promise<{
  delegations: McpPersonalConnectionDelegation[];
  mcpAccountBindings: McpConnectionAccountBinding[] | null;
  connectionAuthoritySubjectId: string | null;
}> {
  const [row] = await db
    .select({
      delegations: schema.sessionTurns.personalConnectionDelegations,
      mcpAccountBindings: schema.sessionTurns.mcpAccountBindings,
      initiatingHumanSubjectId: schema.sessionTurns.initiatingHumanSubjectId,
    })
    .from(schema.sessionTurns)
    .where(
      and(
        eq(schema.sessionTurns.workspaceId, workspaceId),
        eq(schema.sessionTurns.sessionId, actor.sessionId),
        eq(schema.sessionTurns.id, actor.turnId),
      ),
    )
    .limit(1);
  if (!row) {
    throw new SessionControlInvariantError(
      `Agent authority turn not found: ${actor.sessionId}/${actor.turnId}`,
    );
  }
  const parsed = McpPersonalConnectionDelegations.safeParse(row.delegations);
  if (!parsed.success) {
    throw new SessionControlInvariantError(
      `Agent authority turn has malformed personal MCP delegation state: ${actor.sessionId}/${actor.turnId}`,
    );
  }
  // New agent work inherits the exact originating turn's sender and accounts.
  const delegations = parsed.data.map((delegation) => ({ ...delegation }));
  const mcpAccountBindings = parseAcceptedMcpAccountBindings(row.mcpAccountBindings);
  if (delegations.length === 0) {
    return { delegations, mcpAccountBindings, connectionAuthoritySubjectId: null };
  }
  const connectionAuthoritySubjectId = row.initiatingHumanSubjectId;
  if (!connectionAuthoritySubjectId) {
    throw new SessionControlInvariantError(
      `Agent authority turn lost its causal human: ${actor.sessionId}/${actor.turnId}`,
    );
  }
  for (const delegation of delegations) {
    if (delegation.ownerSubjectId !== connectionAuthoritySubjectId) {
      throw new SessionControlInvariantError(
        `Agent authority turn causal human does not own retained connection authority: ${actor.sessionId}/${actor.turnId}`,
      );
    }
  }
  return { delegations, mcpAccountBindings, connectionAuthoritySubjectId };
}

/**
 * The sender's exact causal human. Agent-originated work keeps this human for
 * permissions and provenance, but never the sender's subscription pool: the
 * receiving session's own accepted work owns that (see
 * `receiverSubscriptionAuthorityInTransaction`).
 */
async function subscriptionCausalHumanForAgentActor(
  db: Database,
  workspaceId: string,
  actor: Extract<SessionCommandActor, { type: "agent_attempt" }>,
): Promise<string | null> {
  const [row] = await db
    .select({
      initiatingHumanSubjectId: schema.sessionTurns.initiatingHumanSubjectId,
      initiatorKind: schema.sessionTurns.initiatorKind,
      initiatorSubjectId: schema.sessionTurns.initiatorSubjectId,
    })
    .from(schema.sessionTurns)
    .where(
      and(
        eq(schema.sessionTurns.workspaceId, workspaceId),
        eq(schema.sessionTurns.sessionId, actor.sessionId),
        eq(schema.sessionTurns.id, actor.turnId),
      ),
    )
    .limit(1);
  if (!row) {
    throw new SessionControlInvariantError(
      `Agent subscription authority turn not found: ${actor.sessionId}/${actor.turnId}`,
    );
  }
  return (
    row.initiatingHumanSubjectId ??
    (row.initiatorKind === "subject" ? row.initiatorSubjectId : null)
  );
}

async function lockSession(
  db: Database,
  workspaceId: string,
  sessionId: string,
): Promise<typeof schema.sessions.$inferSelect> {
  const locks = await lockSessionEventWriteRows(db, {
    workspaceId,
    controlLock: "already_locked",
    workspaceLock: "already_locked",
    sessionIds: [sessionId],
  });
  const session = locks.sessions[0];
  if (!session) throw new Error(`Session not found: ${sessionId}`);
  return session;
}

type SteerSupersessionResult = {
  interruptionCount: number;
  steerTargetTurn: typeof schema.sessionTurns.$inferSelect | null;
  replacedTurn: typeof schema.sessionTurns.$inferSelect | null;
  liveCurrentTurnId: string | null;
  deferredUntilCompaction: boolean;
  /**
   * The live attempt keeps running and hands over at its next model-step
   * boundary: after the current step's tool calls finish, before the next
   * model request. Nothing in flight is interrupted.
   */
  deferredUntilModelStep: boolean;
  lastSequence: number;
};

/** True when the Steer leaves the live attempt running until a safe boundary. */
export function steerSupersessionIsDeferred(
  supersession: Pick<SteerSupersessionResult, "deferredUntilCompaction" | "deferredUntilModelStep">,
): boolean {
  return supersession.deferredUntilCompaction || supersession.deferredUntilModelStep;
}

/** Durable display facts for a deferred Steer, shared by metadata and events. */
function steerDeferralFacts(
  supersession: Pick<SteerSupersessionResult, "deferredUntilCompaction" | "deferredUntilModelStep">,
): { deferredUntilCompaction?: true; deferredUntilModelStep?: true } {
  return {
    ...(supersession.deferredUntilCompaction ? { deferredUntilCompaction: true as const } : {}),
    ...(supersession.deferredUntilModelStep ? { deferredUntilModelStep: true as const } : {}),
  };
}

async function turnAttemptIsCompacting(
  db: Database,
  input: {
    workspaceId: string;
    sessionId: string;
    turn: typeof schema.sessionTurns.$inferSelect;
  },
): Promise<boolean> {
  // A standalone operator compaction is maintenance rather than replaceable
  // direction. Once claimed, let it finish even before its provider-visible
  // started landmark is appended.
  if (input.turn.source === "compaction") return true;
  if (!input.turn.activeAttemptId) return false;

  // Automatic/proactive/overflow compaction happens inside an ordinary turn.
  // The latest exact-attempt landmark is durable state: `started` means the
  // checkpoint provider call is still in flight, while compacted/skipped opens
  // ordinary Steer interruption again. Multiple compactions in one attempt are
  // therefore handled by the newest lifecycle event rather than a historical
  // existence test.
  const [latest] = await db
    .select({ type: schema.sessionEvents.type })
    .from(schema.sessionEvents)
    .where(
      and(
        eq(schema.sessionEvents.workspaceId, input.workspaceId),
        eq(schema.sessionEvents.sessionId, input.sessionId),
        eq(schema.sessionEvents.turnId, input.turn.id),
        eq(schema.sessionEvents.turnGeneration, input.turn.executionGeneration),
        eq(schema.sessionEvents.turnAttemptId, input.turn.activeAttemptId),
        inArray(schema.sessionEvents.type, [
          "session.context.compaction.started",
          "session.context.compacted",
          "session.context.compaction.skipped",
        ]),
      ),
    )
    .orderBy(desc(schema.sessionEvents.sequence), desc(schema.sessionEvents.id))
    .limit(1);
  return latest?.type === "session.context.compaction.started";
}

/**
 * One canonical replacement transition shared by human row/new-prompt Steer
 * and Agent Steer. A live owner keeps running and hands over at its next
 * model-step boundary (the worker's model-call admission reads the pending
 * Steer, so the current step's tool calls finish and nothing is cut off). With
 * `interrupt`, the live owner is interrupted now and remains current until
 * exact settlement. An ownerless approval/recovery/capacity turn is superseded
 * now either way.
 */
export async function supersedeSessionCurrentDirectionInTransaction(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    activeTurnId: string | null;
    actor: SessionCommandActor;
    operationId: string;
    controlRevision: number;
    lastSequence: number;
    /** Interrupt a live attempt now instead of at its next model step. */
    interrupt?: boolean;
    /** Who the ownerless supersession records, when not the acting command actor. */
    supersededBy?: string;
  },
): Promise<SteerSupersessionResult> {
  if (!input.activeTurnId) {
    return {
      interruptionCount: 0,
      steerTargetTurn: null,
      replacedTurn: null,
      liveCurrentTurnId: null,
      deferredUntilCompaction: false,
      deferredUntilModelStep: false,
      lastSequence: input.lastSequence,
    };
  }
  const [preview] = await db
    .select()
    .from(schema.sessionTurns)
    .where(
      and(
        eq(schema.sessionTurns.workspaceId, input.workspaceId),
        eq(schema.sessionTurns.sessionId, input.sessionId),
        eq(schema.sessionTurns.id, input.activeTurnId),
      ),
    )
    .limit(1);
  const locks = await lockSessionEventWriteRows(db, {
    workspaceId: input.workspaceId,
    controlLock: "already_locked",
    workspaceLock: "already_locked",
    sessionIds: [input.sessionId],
    turnIds: [input.activeTurnId],
    attemptIds: preview?.activeAttemptId ? [preview.activeAttemptId] : [],
  });
  const current = locks.turns[0];
  if (!current) {
    throw new SessionControlInvariantError(
      `Session ${input.sessionId} points to missing active turn ${input.activeTurnId}`,
    );
  }
  if (!["running", "requires_action", "recovering", "waiting_capacity"].includes(current.status)) {
    throw new SessionControlInvariantError(
      `Active turn ${current.id} cannot be Steered from ${current.status}`,
    );
  }
  if (current.status === "running" && !current.activeAttemptId) {
    throw new SessionControlInvariantError(
      `Running turn ${current.id} has no first-class attempt owner`,
    );
  }
  if (
    current.activeAttemptId &&
    (await turnAttemptIsCompacting(db, {
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      turn: current,
    }))
  ) {
    return {
      interruptionCount: 0,
      steerTargetTurn: current,
      // An ordinary turn is superseded cooperatively as soon as its checkpoint
      // settles. Standalone maintenance completes normally, then the Steer is
      // already first in line.
      replacedTurn: current.source === "compaction" ? null : current,
      liveCurrentTurnId: current.id,
      deferredUntilCompaction: true,
      deferredUntilModelStep: false,
      lastSequence: input.lastSequence,
    };
  }
  if (current.activeAttemptId) {
    if (current.status !== "running") {
      throw new SessionControlInvariantError(
        `Live attempt ${current.activeAttemptId} owns non-running turn ${current.id}`,
      );
    }
    if (input.interrupt !== true) {
      // No interruption row: the attempt stays authoritative and its next
      // model-call admission hands over (see `hasPendingSteerForTurn`).
      return {
        interruptionCount: 0,
        steerTargetTurn: current,
        replacedTurn: current,
        liveCurrentTurnId: current.id,
        deferredUntilCompaction: false,
        deferredUntilModelStep: true,
        lastSequence: input.lastSequence,
      };
    }
    const [interruption] = await db
      .insert(schema.sessionAttemptInterruptions)
      .values({
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        operationId: input.operationId,
        attemptId: current.activeAttemptId,
        kind: "steer",
        controlRevision: input.controlRevision,
      })
      .onConflictDoNothing()
      .returning({ id: schema.sessionAttemptInterruptions.id });
    return {
      interruptionCount: interruption ? 1 : 0,
      steerTargetTurn: current,
      replacedTurn: current,
      liveCurrentTurnId: current.id,
      deferredUntilCompaction: false,
      deferredUntilModelStep: false,
      lastSequence: input.lastSequence,
    };
  }

  const now = new Date();
  await cancelTurnInteractionInterventionsInTransaction(db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    turnId: current.id,
  });
  const closedTools = await closePendingSessionToolCallsInTransaction(db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    turnId: current.id,
    reason: "steer",
    sequence: input.lastSequence,
    now,
  });
  const cancelledHumanInputs = await db
    .update(schema.sessionHumanInputRequests)
    .set({
      status: "cancelled",
      response: { outcome: "cancelled" },
      respondedBy:
        input.supersededBy ??
        (input.actor.type === "agent_attempt"
          ? `attempt:${input.actor.attemptId}`
          : input.actor.subjectId),
      respondedAt: now,
      updatedAt: now,
    })
    .where(
      and(
        eq(schema.sessionHumanInputRequests.workspaceId, input.workspaceId),
        eq(schema.sessionHumanInputRequests.sessionId, input.sessionId),
        eq(schema.sessionHumanInputRequests.turnId, current.id),
        eq(schema.sessionHumanInputRequests.status, "pending"),
        eq(schema.sessionHumanInputRequests.origin, "tool_call"),
      ),
    )
    .returning({
      id: schema.sessionHumanInputRequests.id,
      questions: schema.sessionHumanInputRequests.questions,
    });
  let lastSequence = closedTools.sequence;
  if (cancelledHumanInputs.length > 0) {
    const cancelledHumanInputEvents = await db
      .insert(schema.sessionEvents)
      .values(
        withLosslessContentWriteVersion(
          cancelledHumanInputs.map((request) => ({
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            sessionId: input.sessionId,
            sequence: ++lastSequence,
            type: "user.humanInputResponse",
            turnId: current.id,
            turnGeneration: current.executionGeneration,
            turnAssociation: "current",
            payload: {
              requestId: request.id,
              response: { outcome: "cancelled" },
            },
            occurredAt: now,
          })),
          "payload",
          "payloadCodecVersion",
        ),
      )
      .returning();
    const requestsById = new Map(cancelledHumanInputs.map((request) => [request.id, request]));
    for (const event of cancelledHumanInputEvents) {
      const payload = event.payload as { requestId?: unknown };
      const request =
        typeof payload.requestId === "string" ? requestsById.get(payload.requestId) : null;
      if (!request) continue;
      await mirrorSessionRealtimeContextInTransaction(db, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        sourceKind: "human_input_response",
        sourceId: event.id,
        turnId: current.id,
        channel: null,
        text: renderRealtimeHumanInputResponseContext({
          requestId: request.id,
          questions: request.questions,
          response: { outcome: "cancelled" },
        }),
        payload: {
          requestId: request.id,
          outcome: "cancelled",
          sourceEventId: event.id,
        },
        now,
      });
    }
  }
  await db
    .update(schema.sessionTurns)
    .set({
      status: "superseded",
      cancelledBy:
        input.supersededBy ??
        (input.actor.type === "agent_attempt"
          ? `attempt:${input.actor.attemptId}`
          : input.actor.subjectId),
      cancelReason: "steer",
      version: current.version + 1,
      finishedAt: now,
      updatedAt: now,
    })
    .where(eq(schema.sessionTurns.id, current.id));
  if (current.status === "waiting_capacity") {
    // SuperGrok's and Claude's legacy waiters are read-only after their
    // cutover receipts, which this binary requires: none can be waiting (each
    // cutover moved or superseded every one). The shared subscription core's
    // waiter (of whichever provider) exists
    // only while its turn waits; the Steer ends that wait, so the row goes
    // with it (its pending wake deliveries cascade).
    await deleteSubscriptionCoreWaitersForTurns(db, null, {
      workspaceId: input.workspaceId,
      turnIds: [current.id],
    });
  }
  return {
    interruptionCount: 0,
    steerTargetTurn: current,
    replacedTurn: current,
    liveCurrentTurnId: null,
    deferredUntilCompaction: false,
    deferredUntilModelStep: false,
    lastSequence,
  };
}

export type WaitingSteerResolution = {
  wakeRevision: number;
  workflowId: string;
  /** Committed events to fan out live (closed calls, supersession, status). */
  eventIds: string[];
};

/**
 * A Steer accepted while the current turn was running waits for that turn's
 * next model step. If the turn stops in an ownerless wait first (an approval,
 * a structured question or a capacity wait), there is no next model step to
 * hand over at, so the waiting Steer replaces the wait now, exactly as a Steer
 * accepted after the wait began would: unexecuted approvals and questions are
 * closed and the Steer runs next. The worker calls this right after it
 * settles such a wait. Returns null when no Steer is waiting, the turn moved
 * on, or the session is paused (the Steer then stays first in line).
 */
export async function resolveWaitingSteerInTransaction(
  db: SessionActivityDatabase,
  input: { accountId: string; workspaceId: string; sessionId: string; turnId: string },
): Promise<WaitingSteerResolution | null> {
  const admission = await lockWorkspaceInferenceControlForAdmission(db, {
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    resumePausedBranch: false,
  });
  // Canonical event-write prefix after admission: workspace, session, then the
  // ownerless turn this Steer replaces (the supersession re-reads it locked).
  const locks = await lockSessionEventWriteRows(db, {
    workspaceId: input.workspaceId,
    controlLock: "already_locked",
    sessionIds: [input.sessionId],
    turnIds: [input.turnId],
  });
  const session = locks.sessions[0];
  if (!session) throw new Error(`Session not found: ${input.sessionId}`);
  if (session.activeTurnId !== input.turnId) return null;
  const control = await evaluateSessionControl(db, input.workspaceId, input.sessionId, {
    workspaceControl: admission.control,
  });
  if (control.state !== "active") return null;
  const [current] = await db
    .select({
      status: schema.sessionTurns.status,
      activeAttemptId: schema.sessionTurns.activeAttemptId,
    })
    .from(schema.sessionTurns)
    .where(
      and(
        eq(schema.sessionTurns.workspaceId, input.workspaceId),
        eq(schema.sessionTurns.sessionId, input.sessionId),
        eq(schema.sessionTurns.id, input.turnId),
      ),
    )
    .limit(1);
  if (
    !current ||
    current.activeAttemptId ||
    !["requires_action", "waiting_capacity"].includes(current.status)
  ) {
    return null;
  }
  const rows = await loadQueuedTurns(db, input.workspaceId, input.sessionId, true);
  const waiting = rows.find((row) => {
    const metadata = row.metadata as Record<string, unknown> | null;
    return (
      metadata?.delivery === "steer" &&
      (metadata.deferredUntilModelStep === true || metadata.deferredUntilCompaction === true)
    );
  });
  const [agentSteer] = waiting
    ? []
    : await db
        .select({ id: schema.sessionSystemUpdates.id })
        .from(schema.sessionSystemUpdates)
        .where(
          and(
            eq(schema.sessionSystemUpdates.workspaceId, input.workspaceId),
            eq(schema.sessionSystemUpdates.sessionId, input.sessionId),
            eq(schema.sessionSystemUpdates.kind, "agent_steer_instruction"),
            eq(schema.sessionSystemUpdates.state, "pending"),
          ),
        )
        .limit(1);
  if (!waiting && !agentSteer) return null;
  const steeredBy = waiting
    ? (waiting.initiatingHumanSubjectId ?? waiting.initiatorSubjectId ?? "steer")
    : "agent_steer";
  const operationId = crypto.randomUUID();
  const supersession = await supersedeSessionCurrentDirectionInTransaction(db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    activeTurnId: input.turnId,
    actor: { type: "operator", subjectId: steeredBy },
    supersededBy: steeredBy,
    operationId,
    controlRevision: 0,
    lastSequence: session.lastSequence,
  });
  if (supersession.liveCurrentTurnId !== null) {
    throw new SessionControlInvariantError(
      `Ownerless turn ${input.turnId} stayed current after a waiting Steer replaced it`,
    );
  }
  const now = new Date();
  let sequence = supersession.lastSequence;
  const eventValues: SessionEventInsertWithPayload[] = [
    {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      sequence: ++sequence,
      type: "turn.superseded",
      turnId: input.turnId,
      payload: waiting
        ? { reason: "steer", targetTurnId: waiting.id }
        : { reason: "agent_steer", targetUpdateId: agentSteer!.id },
      occurredAt: now,
    },
    {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      sequence: ++sequence,
      type: "session.status.changed",
      payload: { status: "queued" },
      occurredAt: now,
    },
  ];
  let queueVersion = session.queueVersion;
  if (waiting) {
    // The Steer no longer waits for a model step: clear its deferral facts so
    // clients stop showing it as waiting.
    const {
      deferredUntilCompaction: _compactionDeferral,
      deferredUntilModelStep: _modelStepDeferral,
      ...metadata
    } = waiting.metadata as Record<string, unknown>;
    await db
      .update(schema.sessionTurns)
      .set({ version: waiting.version + 1, metadata, updatedAt: now })
      .where(eq(schema.sessionTurns.id, waiting.id));
    queueVersion += 1;
  }
  const eventRows = await db
    .insert(schema.sessionEvents)
    .values(
      withLosslessContentWriteVersion(
        withBoundSessionEventPayloads(eventValues),
        "payload",
        "payloadCodecVersion",
      ),
    )
    .returning({ id: schema.sessionEvents.id });
  await db
    .update(schema.sessions)
    .set({
      activeTurnId: null,
      status: "queued",
      queueVersion,
      lastSequence: sequence,
      updatedAt: now,
    })
    .where(eq(schema.sessions.id, input.sessionId));
  const workflowId = session.temporalWorkflowId ?? `session-${input.sessionId}`;
  const wakeRevision = await registerSessionWorkflowWakeInTransaction(db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    temporalWorkflowId: workflowId,
    reason: "waiting_steer",
  });
  return { wakeRevision, workflowId, eventIds: eventRows.map((row) => row.id) };
}

/** {@link resolveWaitingSteerInTransaction} in its own session-activity transaction. */
export async function resolveWaitingSteer(
  db: Database,
  input: { accountId: string; workspaceId: string; sessionId: string; turnId: string },
): Promise<WaitingSteerResolution | null> {
  return await withWorkspaceSessionActivityRls(db, input.workspaceId, (scoped) =>
    // The scope already runs in its own transaction.
    resolveWaitingSteerInTransaction(scoped, input),
  );
}

async function loadQueuedTurns(
  db: Database,
  workspaceId: string,
  sessionId: string,
  lock = false,
): Promise<QueuedTurnRow[]> {
  const query = db
    .select()
    .from(schema.sessionTurns)
    .where(
      and(
        eq(schema.sessionTurns.workspaceId, workspaceId),
        eq(schema.sessionTurns.sessionId, sessionId),
        eq(schema.sessionTurns.status, "queued"),
        inArray(schema.sessionTurns.source, ["user", "api"]),
      ),
    )
    .orderBy(
      asc(schema.sessionTurns.position),
      asc(schema.sessionTurns.createdAt),
      asc(schema.sessionTurns.id),
    );
  const rows = await query;
  if (!lock || rows.length === 0) return rows;
  const locks = await lockSessionEventWriteRows(db, {
    workspaceId,
    controlLock: "already_locked",
    workspaceLock: "already_locked",
    turnIds: rows.map((row) => row.id),
  });
  const byId = new Map(locks.turns.map((row) => [row.id, row]));
  return rows.map((row) => byId.get(row.id)).filter((row): row is QueuedTurnRow => Boolean(row));
}

/**
 * Queue order for newly Steered rows (one, or several Steered together, kept
 * in their queue order). Steers waiting for the live turn's next boundary are
 * read in the order they were sent, so later waiting Steers join the end of
 * that leading run; an interrupting Steer (and any Steer with nothing live to
 * wait for) goes first. Queued Sends always stay behind every Steer.
 */
function steerQueueOrder(
  target: QueuedTurnRow | readonly QueuedTurnRow[],
  others: QueuedTurnRow[],
  supersession: Pick<
    SteerSupersessionResult,
    "liveCurrentTurnId" | "deferredUntilCompaction" | "deferredUntilModelStep"
  >,
): QueuedTurnRow[] {
  const steered: QueuedTurnRow[] = Array.isArray(target) ? [...target] : [target as QueuedTurnRow];
  if (!supersession.liveCurrentTurnId || !steerSupersessionIsDeferred(supersession)) {
    return [...steered, ...others];
  }
  let waiting = 0;
  while (waiting < others.length) {
    const metadata = others[waiting]!.metadata as Record<string, unknown> | null;
    const waitingSteer =
      metadata?.delivery === "steer" &&
      (metadata.deferredUntilModelStep === true || metadata.deferredUntilCompaction === true);
    if (!waitingSteer) break;
    waiting += 1;
  }
  return [...others.slice(0, waiting), ...steered, ...others.slice(waiting)];
}

/**
 * Queue order for a `steer_or_send` message that steers a turn about to start
 * (accepted, not yet claimed). It goes right behind that turn and the Steers
 * already waiting for it, in the order they were sent, and ahead of later
 * Sends. The starting turn claims first and, finding this Steer pending,
 * hands over to it before its first model request, so the agent reads both
 * messages together; a leading Steer is claimed together with it.
 */
function steerStartingTurnOrder(
  target: QueuedTurnRow,
  others: QueuedTurnRow[],
  machineOwner: string | null,
): QueuedTurnRow[] {
  // Messages waiting for a personal machine's owner never start by themselves
  // (`machine-owner-wait.ts`), so the starting turn is the first other row.
  const waits = (row: QueuedTurnRow): boolean => {
    if (machineOwner === null || row.startedAt !== null) return false;
    const causal =
      row.initiatingHumanSubjectId?.trim() ||
      (row.initiatorKind === "subject" ? row.initiatorSubjectId?.trim() : "") ||
      null;
    return causal !== machineOwner;
  };
  const starting = others.findIndex((row) => !waits(row));
  let behind = starting < 0 ? others.length : starting + 1;
  while (behind < others.length) {
    const row = others[behind]!;
    const metadata = row.metadata as Record<string, unknown> | null;
    if (metadata?.delivery !== "steer" || waits(row)) break;
    behind += 1;
  }
  return [...others.slice(0, behind), target, ...others.slice(behind)];
}

async function normalizeQueuePositions(
  db: SessionActivityDatabase,
  workspaceId: string,
  sessionId: string,
  orderedIds: string[],
): Promise<void> {
  if (orderedIds.length > 0) {
    const orderedValues = sql.join(
      orderedIds.map((id, index) => sql`(${id}::uuid, ${index + 1}::bigint)`),
      sql`, `,
    );
    await db.execute(sql`
      with ordered(id, position) as (values ${orderedValues})
      update ${schema.sessionTurns} turn
      set position = ordered.position, updated_at = now()
      from ordered
      where turn.workspace_id = ${workspaceId}
        and turn.session_id = ${sessionId}
        and turn.id = ordered.id
        and turn.status = 'queued'
    `);
  }
  await db
    .update(schema.sessions)
    .set({
      queueHeadPosition: 0,
      queueTailPosition: orderedIds.length,
      updatedAt: new Date(),
    })
    .where(and(eq(schema.sessions.workspaceId, workspaceId), eq(schema.sessions.id, sessionId)));
}

function draftIsNonEmpty(draft: ComposerDraftRow): boolean {
  return (
    draft.text.length > 0 ||
    DraftTimelineAnnotations.parse(draft.annotations).length > 0 ||
    draft.resources.length > 0 ||
    draft.sourceTurnId !== null
  );
}

function draftAnnotationsFromTurn(value: unknown): DraftTimelineAnnotation[] {
  return TimelineAnnotations.parse(value).map(({ ordinal: _ordinal, ...annotation }) => ({
    ...annotation,
    source: { ...annotation.source },
  }));
}

/**
 * Put a person's own queued prompts back in their composer for this chat, as
 * a Stop does: each prompt's text follows what the composer already holds,
 * separated by a blank line, with its annotations and resources. An empty
 * composer that receives one prompt keeps the settings it was sent with,
 * exactly like queue Edit. The caller holds the canonical session and turn
 * locks, runs inside the person's own RLS subject (drafts are per person),
 * withdraws the turns and records the queue events.
 */
export async function restoreQueuedPromptsToDraftInTransaction(
  db: SessionActivityDatabase,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    subjectId: string;
    /** In queue order. */
    turns: Array<
      Pick<
        QueuedTurnRow,
        "prompt" | "annotations" | "resources" | "model" | "reasoningEffort" | "latencyMode"
      >
    >;
  },
): Promise<ComposerDraftRow | null> {
  if (input.turns.length === 0) return null;
  const existing = await getComposerDraftInTransaction(db as unknown as Database, {
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    subjectId: input.subjectId,
    lock: true,
  });
  const existingAnnotations = existing ? DraftTimelineAnnotations.parse(existing.annotations) : [];
  const text = [existing?.text ?? "", ...input.turns.map((turn) => turn.prompt)]
    .filter((part) => part.trim().length > 0)
    .join("\n\n");
  const annotations = [
    ...existingAnnotations,
    ...input.turns.flatMap((turn) => draftAnnotationsFromTurn(turn.annotations)),
  ];
  const resources = withCanonicalResourceMountPaths([
    ...(existing?.resources ?? []),
    ...input.turns.flatMap((turn) => turn.resources),
  ]);
  const [first] = input.turns;
  const takesPromptSettings = input.turns.length === 1 && (!existing || !draftIsNonEmpty(existing));
  const settings =
    existing && !takesPromptSettings
      ? {}
      : {
          model: first!.model,
          reasoningEffort: first!.reasoningEffort,
          latencyMode: first!.latencyMode,
          // One prompt keeps the settings it was sent with; several follow the chat.
          policyFollowsSession: !takesPromptSettings,
        };
  const now = new Date();
  const [draft] = existing
    ? await db
        .update(schema.composerDrafts)
        .set({
          revision: existing.revision + 1,
          text,
          annotations,
          resources,
          ...settings,
          updatedAt: now,
        })
        .where(eq(schema.composerDrafts.id, existing.id))
        .returning()
    : await db
        .insert(schema.composerDrafts)
        .values({
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          subjectId: input.subjectId,
          revision: 1,
          text,
          annotations,
          resources,
          tools: [],
          toolsProvided: false,
          model: first!.model,
          reasoningEffort: first!.reasoningEffort,
          latencyMode: first!.latencyMode,
          policyFollowsSession: !takesPromptSettings,
          updatedAt: now,
        })
        .returning();
  if (!draft) throw new Error("Stop did not persist the composer draft");
  await notifyActorDraftChanged(db as unknown as Database, {
    workspaceId: input.workspaceId,
    subjectId: input.subjectId,
    sessionId: input.sessionId,
  });
  return draft;
}

function withCanonicalResourceMountPaths(resources: readonly unknown[]): unknown[] {
  const seen = new Set<string>();
  const canonical: unknown[] = [];
  for (const value of resources) {
    const parsed = ResourceRef.safeParse(value);
    if (!parsed.success) {
      canonical.push(value);
      continue;
    }
    const normalized = {
      ...(value as Record<string, unknown>),
      mountPath: resourceMountPath(parsed.data),
    };
    const key = stableJson(normalized);
    if (seen.has(key)) continue;
    seen.add(key);
    canonical.push(normalized);
  }
  return canonical;
}

export async function getComposerDraftInTransaction(
  db: Database,
  input: {
    workspaceId: string;
    sessionId: string;
    subjectId: string;
    lock?: boolean;
  },
): Promise<ComposerDraftRow | null> {
  const query = db
    .select()
    .from(schema.composerDrafts)
    .where(
      and(
        eq(schema.composerDrafts.workspaceId, input.workspaceId),
        eq(schema.composerDrafts.sessionId, input.sessionId),
        eq(schema.composerDrafts.subjectId, input.subjectId),
      ),
    )
    .limit(1);
  const rows = input.lock ? await query.for("update") : await query;
  return rows[0] ?? null;
}

/**
 * A draft that follows the chat's settings reads as the chat's current
 * effective model, reasoning effort and speed (the same projection a Send
 * without a model uses), so a change made outside the composer is what the
 * person sees and sends. A draft with the person's own pick is returned as
 * stored. Call inside the caller's workspace/subject RLS boundary.
 */
export async function withEffectiveComposerDraftPolicy(
  db: Database,
  draft: ComposerDraftRow | null,
): Promise<ComposerDraftRow | null> {
  if (!draft?.policyFollowsSession) return draft;
  const [policy] = await effectiveSessionPolicyQuery(db, draft.workspaceId, [draft.sessionId]);
  if (!policy) return draft;
  return {
    ...draft,
    model: policy.model,
    reasoningEffort: policy.reasoningEffort,
    latencyMode: policy.latencyMode,
  };
}

export async function saveComposerDraftInTransaction(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    subjectId: string;
    expectedRevision: number;
    text: string;
    annotations?: DraftTimelineAnnotation[];
    resources: ResourceRef[];
    /**
     * The person's pick in the composer. Omit all three to keep the draft on
     * the chat's own settings, so it follows later changes to them.
     */
    model?: string | undefined;
    reasoningEffort?: ReasoningEffort | undefined;
    latencyMode?: LatencyMode | undefined;
    /**
     * Bound the workspace control prefix wait (request-scoped API callers pass
     * `workspaceControlRequestLockTimeoutMs()`); omit for lifecycle callers.
     */
    controlLockTimeoutMs?: number;
  },
): Promise<ComposerDraftRow> {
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
  await lockSession(db, input.workspaceId, input.sessionId);
  const current = await getComposerDraftInTransaction(db, {
    ...input,
    lock: true,
  });
  const currentRevision = current?.revision ?? 0;
  if (currentRevision !== input.expectedRevision) {
    throw new QueueCommandConflictError("DRAFT_CHANGED", "Composer draft changed", {
      queueVersion: 0,
      draftRevision: currentRevision,
    });
  }
  const revision = currentRevision + 1;
  const picked =
    input.model !== undefined ||
    input.reasoningEffort !== undefined ||
    input.latencyMode !== undefined;
  const [sessionPolicy] = await effectiveSessionPolicyQuery(db, input.workspaceId, [
    input.sessionId,
  ]);
  if (!sessionPolicy) throw new Error(`Session not found: ${input.sessionId}`);
  const values = {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    subjectId: input.subjectId,
    revision,
    text: input.text,
    annotations: DraftTimelineAnnotations.parse(input.annotations ?? []),
    resources: withCanonicalResourceMountPaths(input.resources),
    tools: [],
    toolsProvided: false,
    model: input.model ?? sessionPolicy.model,
    reasoningEffort: input.reasoningEffort ?? sessionPolicy.reasoningEffort,
    latencyMode: input.latencyMode ?? sessionPolicy.latencyMode,
    policyFollowsSession: !picked,
    // A queue edit is still the same accepted work item. Preserve its frozen
    // initiator through arbitrary draft saves; only a genuinely new compose or
    // Steer captures the submitting actor.
    sourceTurnId: current?.sourceTurnId ?? null,
    sourceTurnVersion: current?.sourceTurnVersion ?? null,
    updatedAt: new Date(),
  };
  const [saved] = current
    ? await db
        .update(schema.composerDrafts)
        .set(values)
        .where(eq(schema.composerDrafts.id, current.id))
        .returning()
    : await db.insert(schema.composerDrafts).values(values).returning();
  if (!saved) throw new Error("Composer draft did not save");
  await notifyActorDraftChanged(db, {
    workspaceId: input.workspaceId,
    subjectId: input.subjectId,
    sessionId: input.sessionId,
  });
  return saved;
}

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
        lastSequence: session.lastSequence + 1,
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
      lastSequence: session.lastSequence + 1,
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
      lastSequence: session.lastSequence + 1,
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

export async function steerQueuedTurnInTransaction(
  db: SessionActivityDatabase,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    turnId: string;
    expectedTurnVersion: number;
    controlEtag?: string | null;
    actor: SessionCommandActor;
    operationKey: string;
    /** Request-scoped callers bound the control prefix wait; lifecycle callers omit it. */
    controlLockTimeoutMs?: number;
    /**
     * Interrupt the running attempt now, cutting off its in-flight step,
     * instead of handing over at its next model step. Also turns an
     * already-deferred Steer into an immediate one ("Send now").
     */
    interrupt?: boolean;
    /**
     * Other waiting prompts Steered in the same command. With this prompt they
     * keep their queue order and reach the agent together. Prompts that already
     * left the queue (this one included) or wait for the personal machine's
     * owner are skipped; a changed one refuses the command.
     */
    together?: ReadonlyArray<{ turnId: string; expectedTurnVersion: number }>;
  },
): Promise<SteerQueueCommandResult> {
  const together = [
    ...new Map(
      (input.together ?? [])
        .filter((member) => member.turnId !== input.turnId)
        .map((member) => [member.turnId, member] as const),
    ).values(),
  ];
  const togetherIds = new Set(together.map((member) => member.turnId));
  const admission = await lockWorkspaceInferenceControlForAdmission(db, {
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    resumePausedBranch: true,
    ...(input.controlLockTimeoutMs !== undefined
      ? { lockTimeoutMs: input.controlLockTimeoutMs }
      : {}),
  });
  const workspaceControl = admission.control;
  await lockSessionEventWriteRows(db, {
    rowProjection: "event",
    workspaceId: input.workspaceId,
    controlLock: "already_locked",
    sessionIds:
      input.actor.type === "agent_attempt"
        ? [input.actor.sessionId, input.sessionId]
        : [input.sessionId],
    turnIds:
      input.actor.type === "agent_attempt" ? [input.actor.turnId, input.turnId] : [input.turnId],
    attemptIds: input.actor.type === "agent_attempt" ? [input.actor.attemptId] : [],
  });
  const requestHash = canonicalSessionCommandHash({
    expectedTurnVersion: input.expectedTurnVersion,
    controlEtag: input.controlEtag ?? null,
    // Omitted when false so earlier receipts keep their exact replay hash.
    ...(input.interrupt === true ? { interrupt: true } : {}),
    ...(together.length > 0 ? { together } : {}),
  });
  const reserved = await reserveSessionCommandReceipt(db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    actor: input.actor,
    action: "queue.steer",
    targetSessionId: input.sessionId,
    targetTurnId: input.turnId,
    operationKey: input.operationKey,
    canonicalRequestHash: requestHash,
  });
  if (reserved.replay && reserved.receipt.appliedQueueVersion !== null) {
    const replaySession = await lockSession(db, input.workspaceId, input.sessionId);
    const wakeRevision = Number(reserved.receipt.result.wakeRevision ?? 0);
    if (wakeRevision < 1) {
      throw new SessionControlInvariantError("Replayed queue Steer receipt has no wake revision");
    }
    return {
      receipt: reserved.receipt,
      queueVersion: replaySession.queueVersion,
      items: await loadQueuedTurns(db, input.workspaceId, input.sessionId),
      eventIds: [],
      interruptionCount: Number(reserved.receipt.result.interruptionCount ?? 0),
      workspaceControlEventId:
        typeof reserved.receipt.result.workspaceControlEventId === "string"
          ? reserved.receipt.result.workspaceControlEventId
          : null,
      workflowId: replaySession.temporalWorkflowId ?? `session-${input.sessionId}`,
      wakeRevision,
      replay: true,
    };
  }
  const lockedSession = await lockSession(db, input.workspaceId, input.sessionId);
  if (input.actor.type === "agent_attempt") {
    await assertAgentCommandAuthorityInTransaction(db, {
      workspaceId: input.workspaceId,
      actor: input.actor,
      targetSessionId: input.sessionId,
      action: "steer",
    });
  }
  // A message waiting for the personal machine's owner cannot run there, so
  // it must not interrupt or replace the owner's work either.
  const machineOwner = await sessionMachineOwnerSubject(db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
  });
  const waitingForOwner = new Set<string>();
  if (machineOwner !== null) {
    const waiting = await db
      .select({ id: schema.sessionTurns.id })
      .from(schema.sessionTurns)
      .where(
        and(
          eq(schema.sessionTurns.workspaceId, input.workspaceId),
          eq(schema.sessionTurns.sessionId, input.sessionId),
          inArray(schema.sessionTurns.id, [input.turnId, ...togetherIds]),
          waitsForMachineOwnerSql(machineOwner),
        ),
      );
    for (const row of waiting) waitingForOwner.add(row.id);
    if (together.length === 0 && waitingForOwner.has(input.turnId)) {
      throw new QueueCommandConflictError(
        "WAITING_FOR_MACHINE_OWNER",
        "This message waits for the owner of the personal machine the chat runs on, so it cannot be sent now",
        { queueVersion: lockedSession.queueVersion },
      );
    }
  }
  const before = await evaluateSessionControl(db, input.workspaceId, input.sessionId, {
    workspaceControl,
  });
  if (input.controlEtag && input.controlEtag !== before.controlEtag) {
    throw new SessionControlConflictError();
  }
  const resumed = await autoResumeSessionBranchInTransaction(db, {
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    actor:
      input.actor.type === "agent_attempt"
        ? `attempt:${input.actor.attemptId}`
        : input.actor.subjectId,
    reason: "human_steer",
    observedControlEtag: input.controlEtag ?? null,
    admission,
  });
  const session = await lockSession(db, input.workspaceId, input.sessionId);
  const rows = await loadQueuedTurns(db, input.workspaceId, input.sessionId, true);
  const target = rows.find((row) => row.id === input.turnId);
  if (!target && together.length === 0) {
    throw new QueueCommandConflictError("QUEUE_PROMPT_STARTED", "Prompt is no longer waiting", {
      queueVersion: session.queueVersion,
    });
  }
  if (target && target.version !== input.expectedTurnVersion) {
    throw new QueueCommandConflictError("PROMPT_CHANGED", "Prompt changed", {
      queueVersion: session.queueVersion,
      turnVersion: target.version,
    });
  }
  for (const member of together) {
    const row = rows.find((candidate) => candidate.id === member.turnId);
    // Already started or withdrawn: nothing of it is left to Steer. One that
    // waits for the machine's owner is skipped below whatever its version.
    if (row && !waitingForOwner.has(row.id) && row.version !== member.expectedTurnVersion) {
      throw new QueueCommandConflictError("PROMPT_CHANGED", "Prompt changed", {
        queueVersion: session.queueVersion,
        turnVersion: row.version,
      });
    }
  }
  // Prompts that already started reached the agent on their own; ones waiting
  // for the machine's owner cannot run here.
  const steered = rows.filter(
    (row) => (row.id === input.turnId || togetherIds.has(row.id)) && !waitingForOwner.has(row.id),
  );
  if (steered.length === 0) {
    throw waitingForOwner.size > 0
      ? new QueueCommandConflictError(
          "WAITING_FOR_MACHINE_OWNER",
          "These messages wait for the owner of the personal machine the chat runs on, so they cannot be sent now",
          { queueVersion: session.queueVersion },
        )
      : new QueueCommandConflictError("QUEUE_PROMPT_STARTED", "Prompts are no longer waiting", {
          queueVersion: session.queueVersion,
        });
  }
  const steeredIds = new Set(steered.map((row) => row.id));

  const supersession = await supersedeSessionCurrentDirectionInTransaction(db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    activeTurnId: session.activeTurnId,
    actor: input.actor,
    operationId: reserved.receipt.id,
    controlRevision: resumed.revision,
    lastSequence: session.lastSequence,
    ...(input.interrupt === true ? { interrupt: true } : {}),
  });
  const interruptionCount = supersession.interruptionCount;
  const steerTargetTurn = supersession.steerTargetTurn;
  const supersededTurnId = supersession.replacedTurn?.id ?? null;
  const supersededAttemptId = supersession.replacedTurn?.activeAttemptId ?? null;
  const liveCurrentTurnId = supersession.liveCurrentTurnId;
  const deferredUntilCompaction = supersession.deferredUntilCompaction;
  const deferredUntilModelStep = supersession.deferredUntilModelStep;

  const withoutSteered = rows.filter((row) => !steeredIds.has(row.id));
  const ordered = steerQueueOrder(steered, withoutSteered, supersession);
  await normalizeQueuePositions(
    db,
    input.workspaceId,
    input.sessionId,
    ordered.map((row) => row.id),
  );
  const now = new Date();
  const queueVersion = session.queueVersion + 1;
  for (const row of steered) {
    // A repeated Steer (for example "Send now" on a deferred one) replaces the
    // earlier deferral facts instead of accumulating them.
    // A message marked to be added to a running turn becomes a real Steer:
    // it no longer belongs to that turn.
    const {
      deferredUntilCompaction: _previousCompactionDeferral,
      deferredUntilModelStep: _previousModelStepDeferral,
      [TURN_ADDITION_TARGET_METADATA_KEY]: _previousAdditionTarget,
      ...rowMetadata
    } = row.metadata;
    await db
      .update(schema.sessionTurns)
      .set({
        version: row.version + 1,
        metadata: {
          ...rowMetadata,
          delivery: "steer",
          replacedTurnId: supersededTurnId,
          replacedAttemptId: supersededAttemptId,
          interruptionCount,
          ...steerDeferralFacts(supersession),
        },
        updatedAt: now,
      })
      .where(eq(schema.sessionTurns.id, row.id));
  }
  let sequence = supersession.lastSequence;
  const actor =
    input.actor.type === "agent_attempt"
      ? `attempt:${input.actor.attemptId}`
      : input.actor.subjectId;
  const eventValues: SessionEventInsertWithPayload[] = [];
  if (supersededTurnId && !liveCurrentTurnId) {
    eventValues.push({
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      sequence: ++sequence,
      type: "turn.superseded",
      turnId: supersededTurnId,
      payload: { reason: "steer", targetTurnId: steered[0]!.id },
      occurredAt: now,
    });
  }
  // One fact per Steered prompt, in delivery order, so each moves into chat
  // where it was Steered.
  for (const row of steered) {
    eventValues.push({
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      sequence: ++sequence,
      type: "session.control.steer_requested",
      turnId: steerTargetTurn?.id ?? row.id,
      turnGeneration: steerTargetTurn?.executionGeneration ?? null,
      turnAttemptId: steerTargetTurn?.activeAttemptId ?? null,
      turnAssociation: steerTargetTurn ? "current" : null,
      payload: {
        operationId: reserved.receipt.id,
        targetTurnId: row.id,
        replacedTurnId: supersededTurnId,
        stopping: liveCurrentTurnId !== null && !steerSupersessionIsDeferred(supersession),
        ...steerDeferralFacts(supersession),
      },
      occurredAt: now,
    });
  }
  const eventRows = await db
    .insert(schema.sessionEvents)
    .values(
      withLosslessContentWriteVersion(
        withBoundSessionEventPayloads(eventValues),
        "payload",
        "payloadCodecVersion",
      ),
    )
    .returning({
      id: schema.sessionEvents.id,
    });
  await db
    .update(schema.sessions)
    .set({
      activeTurnId: liveCurrentTurnId,
      status: liveCurrentTurnId
        ? (session.admissionBlock?.previousStatus ?? session.status)
        : "queued",
      // Queue-row Steer is the same explicit admission recheck as a fresh
      // Send/Steer or Resume. Keeping the old block would let delivery ACK
      // the wake while peek and claim permanently refuse this direction.
      // Receipt replay returns above, so it cannot clear a later rejection.
      admissionBlock: null,
      queueVersion,
      queueHeadPosition: 0,
      queueTailPosition: ordered.length,
      lastSequence: sequence,
      updatedAt: now,
    })
    .where(eq(schema.sessions.id, input.sessionId));
  await db.insert(schema.auditEvents).values(
    steered.map((row) =>
      withLosslessContentWriteVersion(
        {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          subjectId: actor,
          action: "session.queue.steer",
          targetType: "session_turn",
          targetId: row.id,
          metadata: {
            operationId: reserved.receipt.id,
            replacedTurnId: supersededTurnId,
            interruptionCount,
            deferredUntilCompaction,
            deferredUntilModelStep,
          },
        },
        "metadata",
        "metadataCodecVersion",
      ),
    ),
  );
  const wakeRevision = await registerSessionWorkflowWakeInTransaction(db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    temporalWorkflowId: session.temporalWorkflowId ?? `session-${input.sessionId}`,
    reason: "queue_steer",
    controlRequested: true,
  });
  const receipt = await updateSessionCommandReceiptResult(db, reserved.receipt.id, {
    controlRevision: resumed.revision,
    queueVersion,
    turnVersion: target ? target.version + 1 : null,
    result: {
      interruptionCount,
      supersededTurnId,
      deferredUntilCompaction,
      deferredUntilModelStep,
      wakeRevision,
      workspaceControlEventId: resumed.workspaceControlEventId,
    },
  });
  return {
    receipt,
    queueVersion,
    items: await loadQueuedTurns(db, input.workspaceId, input.sessionId),
    eventIds: eventRows.map((event) => event.id),
    interruptionCount,
    workspaceControlEventId: resumed.workspaceControlEventId,
    workflowId: session.temporalWorkflowId ?? `session-${input.sessionId}`,
    wakeRevision,
    replay: false,
  };
}

/**
 * The sender's time zone is presentation context, not part of a prompt's
 * request identity: a retry that names another zone (or none) replays the
 * original turn instead of conflicting with it. Connector accounts left out
 * at admission are an outcome of the moment, not part of the request either.
 */
function turnMetadataRequestIdentity(
  turnMetadata: Record<string, unknown> | undefined,
): Record<string, unknown> {
  if (
    !turnMetadata ||
    !(MESSAGE_TIME_ZONE_METADATA_KEY in turnMetadata || "connectionAccountGaps" in turnMetadata)
  )
    return turnMetadata ?? {};
  const {
    [MESSAGE_TIME_ZONE_METADATA_KEY]: _timeZone,
    connectionAccountGaps: _gaps,
    ...identity
  } = turnMetadata;
  return identity;
}

/** A turn's causal person, read the way the attempt admission trigger reads it. */
function causalHuman(
  initiatingHumanSubjectId: string | null | undefined,
  initiatorKind: string | null | undefined,
  initiatorSubjectId: string | null | undefined,
): string | null {
  return (
    initiatingHumanSubjectId?.trim() ||
    (initiatorKind === "subject" ? initiatorSubjectId?.trim() : undefined) ||
    null
  );
}

/**
 * Whose message a prompt is, before any Steer or Resume decision: the edited
 * queued message's sender for a queue edit, otherwise the command's actor.
 */
async function promptCausalHuman(
  db: SessionActivityDatabase,
  input: {
    workspaceId: string;
    sessionId: string;
    sourceTurnId: string | null;
    actorInitiator: FrozenTurnInitiator | null;
  },
): Promise<string | null> {
  if (input.sourceTurnId) {
    const [source] = await db
      .select({
        initiatingHumanSubjectId: schema.sessionTurns.initiatingHumanSubjectId,
        initiatorKind: schema.sessionTurns.initiatorKind,
        initiatorSubjectId: schema.sessionTurns.initiatorSubjectId,
      })
      .from(schema.sessionTurns)
      .where(
        and(
          eq(schema.sessionTurns.workspaceId, input.workspaceId),
          eq(schema.sessionTurns.sessionId, input.sessionId),
          eq(schema.sessionTurns.id, input.sourceTurnId),
        ),
      )
      .limit(1);
    return source
      ? causalHuman(
          source.initiatingHumanSubjectId,
          source.initiatorKind,
          source.initiatorSubjectId,
        )
      : null;
  }
  const actor = input.actorInitiator;
  if (!actor) return null;
  return causalHuman(
    actor.initiatingHumanSubjectId,
    actor.initiator.kind,
    actor.initiator.kind === "subject" ? actor.initiator.subjectId : null,
  );
}

/**
 * Whether the queued message a queue edit resubmits was sent by its editor.
 * Only then does the edit keep the message's accepted authority.
 */
async function queueEditSourceSentBy(
  db: SessionActivityDatabase,
  input: {
    workspaceId: string;
    sessionId: string;
    sourceTurnId: string;
    editor: FrozenTurnInitiator;
  },
): Promise<boolean> {
  const [source] = await db
    .select({
      initiatingHumanSubjectId: schema.sessionTurns.initiatingHumanSubjectId,
      initiatorKind: schema.sessionTurns.initiatorKind,
      initiatorSubjectId: schema.sessionTurns.initiatorSubjectId,
      initiatorContext: schema.sessionTurns.initiatorContext,
    })
    .from(schema.sessionTurns)
    .where(
      and(
        eq(schema.sessionTurns.workspaceId, input.workspaceId),
        eq(schema.sessionTurns.sessionId, input.sessionId),
        eq(schema.sessionTurns.id, input.sourceTurnId),
      ),
    )
    .limit(1);
  if (!source) return false;
  return sameTurnSender(
    {
      initiator: initiatorFromStorage(
        source.initiatorKind,
        source.initiatorSubjectId,
        source.initiatorContext ?? {},
      ),
      initiatingHumanSubjectId: source.initiatingHumanSubjectId,
    },
    input.editor,
  );
}

/**
 * Session statuses whose active turn waits with no live attempt and that an
 * ordinary human Send takes over (Steer semantics) instead of queueing behind:
 * a pending decision, or a turn parked on provider capacity such as a used-up
 * subscription. See `submitHumanPromptInTransaction`.
 */
export function sendTakesOverActiveWait(status: string): boolean {
  return status === "requires_action" || status === "waiting_capacity";
}

export async function submitHumanPromptInTransaction(
  db: SessionActivityDatabase,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    subjectId: string;
    subjectLabel?: string;
    actor: SessionCommandActor;
    operationKey: string;
    /** Stable parsed boundary-request identity used before mutable enrichment. */
    boundaryRequestHash?: string;
    delivery: HumanPromptDelivery;
    controlEtag?: string | null;
    expectedDraftRevision?: number | null;
    text: string;
    annotations?: TimelineAnnotation[];
    modelContext?: string | null;
    resources: ResourceRef[];
    /** Actor-owned resources used only for the exact durable-draft fence. */
    composerDraftResources?: ResourceRef[];
    model?: string | null;
    reasoningEffort?: ReasoningEffort | null;
    latencyMode?: LatencyMode | null;
    reasoningEffortFallback: ReasoningEffort;
    /** Trusted API/core admission snapshot. Omitted only by legacy low-level callers. */
    turnExecutionPolicy?: TurnExecutionPolicyV1;
    /** Trusted core-only metadata attached to the admitted turn. */
    turnMetadata?: Record<string, unknown>;
    /** Trusted display projection; the durable turn still receives `text`. */
    messagePresentation?: {
      kind: "realtime_voice" | "realtime_voice_handoff";
      text: string;
      context: string;
    };
    /** False when the human input originated inside the active realtime provider session. */
    mirrorToRealtime?: boolean;
    source: "user" | "api";
    /** Content-free product surface the request entered through. */
    surface?: SessionTurnSurface | null;
    /**
     * Funding origin of whoever sent this message, frozen on its turn. An
     * edit is billed to its sender too; null inherits the session's latest.
     */
    billingOrigin?: BillingOrigin | null;
    /** Record the admitted run's durable usage fact in this transaction. */
    recordAgentRunUsage?: boolean;
    personalConnectionDelegations?: McpPersonalConnectionDelegation[];
    mcpAccountBindings?: McpConnectionAccountBinding[] | null;
    /** The sender's account intent: their principal and explicit picks. */
    connectionAccountIntent?: ConnectionAccountIntent | null;
    personalResourceAttachment?: PersonalResourceAttachmentIntent;
    mcpCredentialUpdates?: Array<{
      id: string;
      headersEncrypted: Record<string, string>;
    }>;
    /** Trusted database-only admission seam. It runs only after a completed
     * operation replay has been ruled out; throwing rolls the prompt back. */
    beforeFreshPromptCommit?: (
      tx: Database,
      authority: {
        claudeProviderAccountAuthoritySnapshot: ClaudeProviderAccountAuthoritySnapshotV1;
        /**
         * The accepted source the snapshot was copied from (an edit's source
         * turn, or the receiving session of agent-submitted work); absent
         * when the prompt resolved the current source.
         */
        claudeAcceptedSource?:
          | { kind: "session_turn"; turnId: string }
          | { kind: "receiving_session"; sessionId: string };
      },
    ) => Promise<void>;
    /** Backend-only authority capture, atomic with the newly accepted turn. */
    captureTurnAuthority?: (tx: Database, turnId: string) => Promise<void>;

    /** Request-scoped callers bound the control prefix wait; lifecycle callers omit it. */
    controlLockTimeoutMs?: number;
  },
): Promise<SubmitHumanPromptResult> {
  const annotations = TimelineAnnotations.parse(input.annotations ?? []);
  // Send is inert queue admission while paused; Steer deliberately resumes.
  // `steer_or_send` never resumes: it steers only an active branch. Tell the
  // lock helper which path may need the exclusive control prefix.
  const admission = await lockWorkspaceInferenceControlForAdmission(db, {
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    resumePausedBranch: input.delivery === "steer",
    ...(input.controlLockTimeoutMs !== undefined
      ? { lockTimeoutMs: input.controlLockTimeoutMs }
      : {}),
  });
  const workspaceControl = admission.control;
  if (input.actor.type === "human") {
    await setSubjectRlsContext(db, input.actor.subjectId);
    await assertActiveManagedHumanOrganizationMembership(db, {
      accountId: input.accountId,
      subjectId: input.actor.subjectId,
    });
  }
  const promptLocks = await lockSessionEventWriteRows(db, {
    workspaceId: input.workspaceId,
    controlLock: "already_locked",
    sessionIds:
      input.actor.type === "agent_attempt"
        ? [input.actor.sessionId, input.sessionId]
        : [input.sessionId],
    turnIds: input.actor.type === "agent_attempt" ? [input.actor.turnId] : [],
    attemptIds: input.actor.type === "agent_attempt" ? [input.actor.attemptId] : [],
  });
  const promptTarget = promptLocks.sessions.find((session) => session.id === input.sessionId);
  if (promptTarget?.importedArchiveImportId) {
    throw new ArchivedSessionImportError("SESSION_IMPORTED_READ_ONLY");
  }
  // Archived chats are read-only, including during the undo window.
  if (promptTarget?.contentArchiveState || promptTarget?.archivedAt)
    throw new SessionArchivedError();
  const requestHash = canonicalSessionCommandHash({
    delivery: input.delivery,
    controlEtag: input.controlEtag ?? null,
    expectedDraftRevision: input.expectedDraftRevision ?? null,
    text: input.text,
    annotations,
    modelContext: input.modelContext ?? null,
    resources: withCanonicalResourceMountPaths(input.resources),
    ...(input.composerDraftResources
      ? {
          composerDraftResources: withCanonicalResourceMountPaths(input.composerDraftResources),
        }
      : {}),
    model: input.model ?? null,
    reasoningEffort: input.reasoningEffort ?? null,
    latencyMode: input.latencyMode ?? null,
    source: input.source,
    turnMetadata: turnMetadataRequestIdentity(input.turnMetadata),
    messagePresentation: input.messagePresentation ?? null,
    mirrorToRealtime: input.mirrorToRealtime ?? true,
    mcpCredentialUpdates: input.mcpCredentialUpdates ?? [],
    personalConnectionDelegations: input.personalConnectionDelegations ?? [],
    mcpAccountBindings: input.mcpAccountBindings ?? null,
    personalResourceAttachment: input.personalResourceAttachment ?? null,

    ...(input.actor.type === "service"
      ? {
          serviceInitiator: {
            subjectId: input.actor.subjectId,
            subjectLabel: input.actor.subjectLabel ?? null,
            context: input.actor.context ?? {},
          },
        }
      : {}),
  });
  const action = humanPromptCommandAction(input.delivery);
  const reserved = input.boundaryRequestHash
    ? await reserveSessionPromptCommandReceipt(db, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        actor: input.actor,
        action,
        targetSessionId: input.sessionId,
        operationKey: input.operationKey,
        canonicalRequestHash: requestHash,
        boundaryRequestHash: input.boundaryRequestHash,
      })
    : await reserveSessionCommandReceipt(db, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        actor: input.actor,
        action,
        targetSessionId: input.sessionId,
        targetTurnId: null,
        operationKey: input.operationKey,
        canonicalRequestHash: requestHash,
      });
  if (reserved.replay && reserved.receipt.appliedQueueVersion !== null) {
    return await loadSubmittedHumanPromptReplay(db, {
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      subjectId: input.subjectId,
      delivery: input.delivery,
      ...(input.expectedDraftRevision !== undefined
        ? { expectedDraftRevision: input.expectedDraftRevision }
        : {}),
      receipt: reserved.receipt,
    });
  }
  // Checked against the locked session row, so a removal committed while
  // this request was on its way still applies: an agent cannot attach a
  // repository a person removed, and a person attaching one ends its record.
  const repositoryAdmission = admitRequestedRepositories({
    removedRepositories: parseSessionRemovedRepositories(promptTarget?.removedRepositories),
    requested: input.resources,
    requester: input.actor.type === "agent_attempt" ? "agent" : "person",
  });
  const before = await evaluateSessionControl(db, input.workspaceId, input.sessionId, {
    workspaceControl,
  });
  if (input.controlEtag && input.controlEtag !== before.controlEtag) {
    throw new SessionControlConflictError();
  }

  // The canonical prefix already holds the session semantic lock and its
  // event cursor through this transaction. Receipt reservation and control
  // projection above do not mutate either row. Keep the late Site and RLS
  // visibility checks, but reuse the validated row instead of fetching its
  // full payload and locking the same event cursor again.
  await lockSiteRuntimeAdmission(db, input.workspaceId, [input.sessionId]);
  const [visibleSession] = await db
    .select({ id: schema.sessions.id })
    .from(schema.sessions)
    .where(
      and(
        eq(schema.sessions.workspaceId, input.workspaceId),
        eq(schema.sessions.id, input.sessionId),
      ),
    )
    .for("no key update");
  if (!visibleSession || !promptTarget) {
    throw new Error(`Session not found: ${input.sessionId}`);
  }
  const storedSession = promptTarget;
  const [session] = await withEffectiveSessionPolicy(db, input.workspaceId, [storedSession]);
  if (!session) throw new Error("Session disappeared during prompt admission");
  if (session.status === "cancelled") {
    throw new QueueCommandConflictError(
      "QUEUE_PROMPT_STARTED",
      "Cancelled session subtree cannot accept work",
      { queueVersion: session.queueVersion },
    );
  }

  // Send carries its own content and is never refused because of the draft.
  // The draft only decides what happens to itself afterwards (see
  // `draftHoldsSent`) and, at the revision the sender last saw, which queued
  // message a resubmitted edit replaces.
  const storedDraft =
    input.expectedDraftRevision === null || input.expectedDraftRevision === undefined
      ? null
      : await getComposerDraftInTransaction(db, {
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          subjectId: input.subjectId,
          lock: true,
        });
  // The draft as the sender last saw it. A newer draft from another device is
  // not what this Send was composed in, so it never turns this Send into an
  // edit of a message that device withdrew.
  const draft = storedDraft?.revision === input.expectedDraftRevision ? storedDraft : null;
  const isQueueEditSubmission = draft?.sourceTurnId !== null && draft?.sourceTurnId !== undefined;

  // Only its owner can start work on a personal machine. Another person's
  // message there waits for the owner (`machine-owner-wait.ts`): it is queued
  // as a plain Send that never steers, interrupts or resumes anything, and the
  // owner's next own message takes it in.
  const actorInitiator = await frozenInitiatorForCommandActor(
    db,
    input.workspaceId,
    input.actor,
    input.subjectLabel,
  );
  // A queue edit stays its sender's message only when they resubmit it. When
  // someone else edits it, it becomes their own new message, run with their
  // own accounts and allowance, never the original sender's.
  const editKeepsSourceSender = draft?.sourceTurnId
    ? await queueEditSourceSentBy(db, {
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        sourceTurnId: draft.sourceTurnId,
        editor: actorInitiator,
      })
    : false;
  const machineOwner = await sessionMachineOwnerSubject(db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
  });
  const waitsForMachineOwner =
    machineOwner !== null &&
    (await promptCausalHuman(db, {
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      sourceTurnId: editKeepsSourceSender ? (draft?.sourceTurnId ?? null) : null,
      actorInitiator,
    })) !== machineOwner;

  // A normal Send received while the active branch is waiting in
  // `requires_action` is the human choosing to continue conversationally
  // instead of through the pending decision surface. A turn parked in
  // `waiting_capacity` (a usage limit, an account that needs reconnecting)
  // has no live attempt either: the person already saw it stop, and their new
  // message, often on another model, must not sit behind a wait that can last
  // until a quota resets. Promote only those ownerless active waits to Steer
  // semantics so the wait is cancelled (a capacity waiter goes with its
  // superseded turn) and the new prompt runs next on its own accepted model.
  // A queue-edit submission preserves the identity and placement of already
  // accepted queued work, so it must never cancel an unrelated active wait. An
  // explicitly paused branch remains inert until Resume or an explicit Steer;
  // running and recovering work, and agent or machine input, retain ordinary
  // queue semantics.
  //
  // `steer_or_send` is decided here, under the same locks as the turn state it
  // reads, so a sender's stale view of the session never changes where the
  // message goes. It steers whenever an active branch has a current turn
  // (running, recovering, or one of the ownerless waits above) or accepted
  // work about to start, and otherwise is an ordinary Send: an idle chat
  // starts a turn, and a paused chat, a chat held by used-up allowance, a
  // queue edit, and a message waiting for the machine's owner keep their
  // ordinary queueing.
  const steerOrSendCanSteer =
    input.delivery === "steer_or_send" &&
    !waitsForMachineOwner &&
    !isQueueEditSubmission &&
    before.state === "active" &&
    !session.admissionBlock;
  // A turn accepted but not yet claimed (or the next one, between turns) is
  // about to start. The message steers it as soon as it does.
  const steersStartingTurn =
    steerOrSendCanSteer &&
    session.activeTurnId === null &&
    (await runnableQueuedTurnExists(db, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      sources: ["user", "api"],
    }));
  // `add_or_send` is a Send that never takes over a wait: the running turn
  // keeps its approvals and questions, and reads the message at its next
  // model step when it may (marked below), or the message runs after it.
  const effectiveDelivery: "send" | "steer" =
    waitsForMachineOwner || input.delivery === "add_or_send"
      ? "send"
      : input.delivery === "steer_or_send"
        ? steerOrSendCanSteer && (session.activeTurnId !== null || steersStartingTurn)
          ? "steer"
          : "send"
        : input.delivery === "send" &&
            (input.actor.type === "human" || input.actor.type === "operator") &&
            !isQueueEditSubmission &&
            before.state === "active" &&
            sendTakesOverActiveWait(session.status) &&
            !session.admissionBlock &&
            session.activeTurnId !== null
          ? "steer"
          : input.delivery;
  const resumed =
    effectiveDelivery === "send"
      ? {
          revision: before.controlVersion,
          control: before,
          changed: false,
          workspaceControlEventId: null,
        }
      : await autoResumeSessionBranchInTransaction(db, {
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          actor:
            input.actor.type === "agent_attempt"
              ? `attempt:${input.actor.attemptId}`
              : input.actor.subjectId,
          reason: input.actor.type === "service" ? "service_steer" : "human_steer",
          observedControlEtag: input.controlEtag ?? null,
          admission,
        });
  // After this Send is accepted, clear the draft only while it still holds
  // what was sent: it is still at the revision the sender saw, or it holds
  // exactly the sent content (and no other withdrawn message). Otherwise
  // another device saved something newer, and that stays as the draft.
  const draftHoldsSent =
    storedDraft !== null &&
    (draft !== null ||
      (storedDraft.sourceTurnId === null &&
        canonicalSessionCommandHash({
          text: storedDraft.text,
          annotations: DraftTimelineAnnotations.parse(storedDraft.annotations),
          resources: withCanonicalResourceMountPaths(storedDraft.resources),
          // A draft that follows the chat's settings holds the chat's current
          // effective policy, which is what a Send without a model runs with.
          ...(storedDraft.policyFollowsSession
            ? {
                model: session.model,
                reasoningEffort: session.reasoningEffort,
                latencyMode: session.latencyMode,
              }
            : {
                model: storedDraft.model,
                reasoningEffort: storedDraft.reasoningEffort,
                latencyMode: storedDraft.latencyMode,
              }),
        }) ===
          canonicalSessionCommandHash({
            text: input.text,
            annotations: annotations.map(({ ordinal: _ordinal, ...annotation }) => annotation),
            resources: withCanonicalResourceMountPaths(
              input.composerDraftResources ?? input.resources,
            ),
            model: input.turnExecutionPolicy?.productModelId ?? input.model ?? session.model,
            reasoningEffort:
              input.turnExecutionPolicy?.reasoningEffort ??
              input.reasoningEffort ??
              (session.reasoningEffort as ReasoningEffort),
            latencyMode:
              input.turnExecutionPolicy?.latencyMode ??
              input.latencyMode ??
              (session.latencyMode as LatencyMode),
          })));

  let editedSourceTurn: QueuedTurnRow | undefined;
  let editedSourceModelContext: string | null | undefined;
  if (draft?.sourceTurnId) {
    const sourceLocks = await lockSessionEventWriteRows(db, {
      workspaceId: input.workspaceId,
      controlLock: "already_locked",
      workspaceLock: "already_locked",
      turnIds: [draft.sourceTurnId],
    });
    const sourceTurn = sourceLocks.turns[0];
    const sourceTurnVersion = draft.sourceTurnVersion;
    const sourceMetadata = sourceTurn?.metadata ?? {};
    const sourceIsExactWithdrawnRevision =
      sourceTurn !== undefined &&
      sourceTurn.accountId === input.accountId &&
      sourceTurn.workspaceId === input.workspaceId &&
      sourceTurn.sessionId === input.sessionId &&
      (sourceTurn.source === "user" || sourceTurn.source === "api") &&
      sourceTurn.status === "withdrawn_for_edit" &&
      sourceTurnVersion !== null &&
      sourceTurn.version === sourceTurnVersion + 1 &&
      sourceTurn.cancelledBy === input.subjectId &&
      sourceTurn.cancelReason === "withdrawn_for_edit" &&
      sourceTurn.activeAttemptId === null &&
      sourceMetadata.delivery !== "steer";
    if (!sourceIsExactWithdrawnRevision) {
      throw new QueueCommandConflictError(
        "EDIT_SOURCE_CHANGED",
        "Edited prompt source changed or is no longer withdrawn for edit",
        {
          queueVersion: session.queueVersion,
          draftRevision: draft.revision,
          ...(sourceTurn ? { turnVersion: sourceTurn.version } : {}),
        },
      );
    }
    // Preserve the non-rendered message segment when editing only the visible
    // draft. Source identity is fenced by the exact withdrawn row version; a
    // replacement request cannot accidentally detach or replace its context.
    editedSourceTurn = sourceTurn;
    editedSourceModelContext = sourceTurn.modelContext ?? null;
  }
  // The withdrawn message whose accepted authority this prompt keeps: only
  // its own sender's resubmission. See `editKeepsSourceSender`.
  const inheritedSourceTurn = editKeepsSourceSender ? editedSourceTurn : undefined;

  for (const update of input.mcpCredentialUpdates ?? []) {
    const [server] = await db
      .update(schema.sessionMcpServers)
      .set({
        headersEncrypted: update.headersEncrypted,
        credentialVersion: sql`${schema.sessionMcpServers.credentialVersion} + 1`,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(schema.sessionMcpServers.workspaceId, input.workspaceId),
          eq(schema.sessionMcpServers.sessionId, input.sessionId),
          eq(schema.sessionMcpServers.serverId, update.id),
        ),
      )
      .returning({ id: schema.sessionMcpServers.serverId });
    if (!server) throw new Error(`Unknown session MCP server: ${update.id}`);
  }

  const now = new Date();
  let frozenInitiator: FrozenTurnInitiator;
  if (input.delivery === "send" && draft?.sourceTurnId && editKeepsSourceSender) {
    const sourceTurn = inheritedSourceTurn;
    if (!sourceTurn) {
      throw new SessionControlInvariantError("Edited prompt source turn is missing");
    }
    frozenInitiator = {
      initiator: initiatorFromStorage(
        sourceTurn.initiatorKind,
        sourceTurn.initiatorSubjectId,
        sourceTurn.initiatorContext ?? {},
      ),
      context: sourceTurn.initiatorContext ?? {},
    };
  } else {
    frozenInitiator =
      actorInitiator ??
      (await frozenInitiatorForCommandActor(
        db,
        input.workspaceId,
        input.actor,
        input.subjectLabel,
      ));
  }
  const acceptedInitiatingHumanSubjectId = inheritedSourceTurn
    ? (inheritedSourceTurn.initiatingHumanSubjectId ??
      (inheritedSourceTurn.initiatorKind === "subject"
        ? inheritedSourceTurn.initiatorSubjectId
        : null))
    : (frozenInitiator.initiatingHumanSubjectId ??
      (frozenInitiator.initiator.kind === "subject" ? frozenInitiator.initiator.subjectId : null));
  if (
    waitsForMachineOwner !==
    (machineOwner !== null && (acceptedInitiatingHumanSubjectId?.trim() || null) !== machineOwner)
  ) {
    throw new SessionControlInvariantError("Prompt sender changed during admission");
  }
  assertPersonalSessionInitiator({
    session: storedSession,
    initiatingHumanSubjectId: acceptedInitiatingHumanSubjectId,
  });
  if (
    (input.personalConnectionDelegations ?? []).length > 0 ||
    input.personalResourceAttachment !== undefined
  ) {
    if (!acceptedInitiatingHumanSubjectId) {
      throw new SessionControlInvariantError("Personal authority requires an exact causal human");
    }
    await db.execute(
      sql`select set_config(
        'opengeni.initiating_human_subject_id',
        ${acceptedInitiatingHumanSubjectId},
        true
      )`,
    );
  }
  // Edits copy their source turn. A human resolves their own current pool.
  // Agent-submitted work takes the receiving session's pool (never the
  // sender's). Service/operator actors, organization API keys and bridges have
  // no exact accepting human, so they resolve the organization or workspace
  // pool and can never select a personal pool.
  const nonHumanAuthority =
    inheritedSourceTurn || input.actor.type === "human"
      ? null
      : input.actor.type === "agent_attempt"
        ? await receiverSubscriptionAuthorityInTransaction(db, {
            workspaceId: input.workspaceId,
            sessionId: input.sessionId,
            causalHumanSubjectId: acceptedInitiatingHumanSubjectId,
          }).then((authority) => ({
            xai: authority.xai.snapshot,
            claude: authority.claude.snapshot,
          }))
        : await sharedPoolSubscriptionAuthoritySnapshotsInTransaction(db, input.workspaceId);
  const xaiProviderAccountAuthoritySnapshot = inheritedSourceTurn
    ? XaiProviderAccountAuthoritySnapshotV1.parse(
        inheritedSourceTurn.xaiProviderAccountAuthoritySnapshot,
      )
    : // SuperGrok's v1 value is never computed from live state after its
      // cutover: a human's new work writes the column default (design 5.3,
      // "v1 columns after a provider's cutover").
      (nonHumanAuthority?.xai ?? WORKSPACE_XAI_PROVIDER_ACCOUNT_AUTHORITY_SNAPSHOT_V1);
  const claudeProviderAccountAuthoritySnapshot = inheritedSourceTurn
    ? ClaudeProviderAccountAuthoritySnapshotV1.parse(
        inheritedSourceTurn.claudeProviderAccountAuthoritySnapshot,
      )
    : (nonHumanAuthority?.claude ?? WORKSPACE_CLAUDE_PROVIDER_ACCOUNT_AUTHORITY_SNAPSHOT_V1);
  // Codex v2 accepted authority (M3 PR 2a, 3b): an edit keeps its source
  // turn's frozen value; a human prompt, whether sent or steered, resolves
  // that human's own owner-caused authority; agent-submitted work copies the
  // receiving session's value exactly as its v1 pools do (EP-T14); every
  // other actor (service, operator, API key) freezes none. NULL until the
  // account's Codex cutover is enabled. Reads the cutover row on every
  // non-edit prompt (one indexed lookup).
  // A source accepted before v2 authority existed, like any acceptance that
  // froze none, carries the empty value (shared capacity only).
  const subscriptionAuthority = subscriptionAuthorityV2OrEmpty(
    inheritedSourceTurn
      ? inheritedSourceTurn.subscriptionAuthority
      : input.actor.type === "agent_attempt"
        ? await receiverSubscriptionAuthorityV2InTransaction(db, {
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            sessionId: input.sessionId,
            causalHumanSubjectId: acceptedInitiatingHumanSubjectId,
          })
        : await coreSubscriptionAuthorityV2ForAcceptanceInTransaction(db, {
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            sessionId: input.sessionId,
            acceptingSubjectId:
              input.actor.type === "human" ? acceptedInitiatingHumanSubjectId : null,
          }),
  );
  await input.beforeFreshPromptCommit?.(db, {
    claudeProviderAccountAuthoritySnapshot,
    ...(inheritedSourceTurn
      ? { claudeAcceptedSource: { kind: "session_turn" as const, turnId: inheritedSourceTurn.id } }
      : input.actor.type === "agent_attempt"
        ? {
            claudeAcceptedSource: {
              kind: "receiving_session" as const,
              sessionId: input.sessionId,
            },
          }
        : {}),
  });
  const acceptedEventId = crypto.randomUUID();
  const turnId = crypto.randomUUID();
  const workflowId = session.temporalWorkflowId ?? `session-${session.id}`;
  // An edit copies its source turn's accounts and a voice session hands off
  // with the accounts frozen when voice started. Either may name a shared
  // account disconnected or reconnected since; the prompt runs without it
  // instead of the turn fence refusing the whole prompt.
  const acceptedAccounts = await withoutLapsedWorkspaceAccountBindings(
    db as unknown as Database,
    input.workspaceId,
    inheritedSourceTurn
      ? inheritedSourceTurn.mcpAccountBindings
      : parseAcceptedMcpAccountBindings(input.mcpAccountBindings),
  );
  const acceptedTurnMetadata =
    acceptedAccounts.gaps.length > 0
      ? {
          ...input.turnMetadata,
          // Keep gaps admission already recorded (picks that stopped working).
          connectionAccountGaps: [
            ...(Array.isArray(input.turnMetadata?.connectionAccountGaps)
              ? input.turnMetadata.connectionAccountGaps
              : []),
            ...acceptedAccounts.gaps,
          ].slice(0, 32),
        }
      : input.turnMetadata;
  const effectiveModelContext =
    editedSourceModelContext !== undefined
      ? editedSourceModelContext
      : (input.modelContext ?? null);
  const existingQueued = await loadQueuedTurns(db, input.workspaceId, input.sessionId, true);
  // Messages waiting for the machine's owner are not ahead of anyone: the
  // owner's message runs next and takes them in.
  const queuedAhead =
    machineOwner === null || existingQueued.length === 0
      ? existingQueued.length > 0
      : await runnableQueuedTurnExists(db, {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          sources: ["user", "api"],
        });
  const routing: SessionPromptRouting =
    effectiveDelivery === "steer"
      ? "accepted_for_steering"
      : waitsForMachineOwner || before.state === "paused" || session.activeTurnId || queuedAhead
        ? "queued_for_execution"
        : "accepted_for_execution";
  let sequence = session.lastSequence;
  const eventValues: SessionEventInsertWithPayload[] = [
    {
      id: acceptedEventId,
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      sequence: ++sequence,
      type: "user.message",
      clientEventId: input.operationKey,
      payload: {
        text: input.messagePresentation?.text ?? input.text,
        ...(annotations.length > 0 ? { annotations } : {}),
        ...(input.messagePresentation
          ? {
              presentation: {
                kind: input.messagePresentation.kind,
                context: input.messagePresentation.context,
              },
            }
          : {}),
        ...(input.resources.length ? { resources: input.resources } : {}),
        ...(effectiveModelContext ? { modelContext: effectiveModelContext } : {}),
        ...(input.model ? { model: input.model } : {}),
        ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
        ...(input.latencyMode ? { latencyMode: input.latencyMode } : {}),
        delivery: effectiveDelivery,
        routing,
        initiator: frozenInitiator.initiator,
      },
      occurredAt: now,
    },
  ];
  // A human/API prompt is directed input for the goal. A goal paused by its
  // continuation ceiling (`max_auto_continuations`) or by a failed
  // continuation (`continuation_failed`, `continuation_failure_limit`, see
  // `autoResumeGoalPausedByCapInTransaction`) resumes in this same commit; a
  // user/API/agent/limits pause is never touched here. It resumes before the
  // turn insert so the insert trigger freezes the turn's goal snapshot as
  // active, not paused; its `goal.resumed` fact is appended below at its usual
  // place. A message waiting for the machine's owner is not input the goal can
  // act on yet.
  //
  // Lock order: session row and event cursor, edited withdrawn turn, queued
  // turns, goal row, then the new and current turns (Steer supersession).
  // Locking the goal before the current turn is safe because every writer that
  // locks a goal row takes this session's row or event cursor first, so none
  // can hold the current turn while waiting on the goal row this transaction
  // holds.
  const goalAutoResumed = waitsForMachineOwner
    ? null
    : await autoResumeGoalPausedByCapInTransaction(db, {
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        cause: { kind: "human_prompt", turnId },
        now,
      });
  const turn = await insertSessionTurn(db, {
    turn: {
      id: turnId,
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      triggerEventId: acceptedEventId,
      temporalWorkflowId: workflowId,
      status: "queued",
      promptRouting: routing,
      position: effectiveDelivery === "steer" ? 0 : existingQueued.length + 1,
      prompt: input.text,
      annotations,
      modelContext: effectiveModelContext,
      resources: input.resources,
      tools: [],
      toolsProvided: false,
      model: input.turnExecutionPolicy?.productModelId ?? input.model ?? session.model,
      reasoningEffort:
        input.turnExecutionPolicy?.reasoningEffort ??
        input.reasoningEffort ??
        (session.reasoningEffort as ReasoningEffort),
      latencyMode:
        input.turnExecutionPolicy?.latencyMode ??
        input.latencyMode ??
        (session.latencyMode as LatencyMode),
      sandboxBackend: session.sandboxBackend,
      metadata: input.turnExecutionPolicy
        ? metadataWithTurnExecutionPolicyV1(acceptedTurnMetadata ?? {}, input.turnExecutionPolicy)
        : (acceptedTurnMetadata ?? {}),
      // An edit names the exact withdrawn turn it copies, so the database
      // resolves the same source for accepted authority (0716).
      lineage: inheritedSourceTurn
        ? { actor: input.actor.type, editedFromTurnId: inheritedSourceTurn.id }
        : { actor: input.actor.type },
      createdAt: now,
      updatedAt: now,
    },
    origin: {
      source: input.source,
      // An edit resubmits the same logical message: keep where it entered.
      surface: sessionTurnSurfaceOrNull(editedSourceTurn?.surface) ?? input.surface ?? null,
      billingOrigin: input.billingOrigin ?? null,
    },
    authority: {
      initiator: frozenInitiator,
      initiatingHumanSubjectId: acceptedInitiatingHumanSubjectId,
      personalConnectionDelegations: inheritedSourceTurn
        ? inheritedSourceTurn.personalConnectionDelegations
        : (input.personalConnectionDelegations ?? []),
      mcpAccountBindings: acceptedAccounts.bindings,
      connectionAccountIntent: inheritedSourceTurn
        ? parseConnectionAccountIntent(inheritedSourceTurn.connectionAccountIntent)
        : parseConnectionAccountIntent(input.connectionAccountIntent),
      xaiProviderAccountAuthoritySnapshot,
      claudeProviderAccountAuthoritySnapshot,
      subscriptionAuthority,
      executionContextTurnId: null,
      scheduledTaskRunId: null,
    },
  });
  await input.captureTurnAuthority?.(db, turn.id);
  let committedTurn = turn;
  const personalResourceExpectedAuthorityEpoch =
    input.personalResourceAttachment?.expectedAuthorityEpoch;
  let acceptedPersonalResources: Awaited<
    ReturnType<typeof acceptTurnPersonalResourceAttachmentInTransaction>
  > | null = null;
  if (input.personalResourceAttachment) {
    if (personalResourceExpectedAuthorityEpoch === undefined) {
      throw new SessionControlInvariantError(
        "Personal-resource attachment requires an expected authority epoch",
      );
    }
    acceptedPersonalResources = await acceptTurnPersonalResourceAttachmentInTransaction(db, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      turnId,
      subjectId: acceptedInitiatingHumanSubjectId!,
      intent: {
        ...input.personalResourceAttachment,
        expectedAuthorityEpoch: personalResourceExpectedAuthorityEpoch,
      },
    });
  }
  if (acceptedPersonalResources) {
    committedTurn = {
      ...turn,
      personalResourceAttachmentSummary: acceptedPersonalResources.summary,
      personalResourceProtocolVersion: 1,
    };
    eventValues.push({
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      turnId,
      sequence: ++sequence,
      type: "session.personal_resources.attached",
      payload: {
        turnId,
        ...acceptedPersonalResources.summary,
      },
      occurredAt: now,
    });
  }
  // `add_or_send`: mark the carrier for the running turn when that turn may
  // read it as its own sender's input. Decided under the session lock, after
  // the carrier's own authority was captured, so it is compared with exactly
  // what the running turn runs with. Unmarked, it is a plain queued Send.
  const addToTurnId =
    input.delivery === "add_or_send" &&
    effectiveDelivery === "send" &&
    routing === "queued_for_execution" &&
    !waitsForMachineOwner &&
    !isQueueEditSubmission &&
    before.state === "active" &&
    !session.admissionBlock &&
    session.activeTurnId !== null
      ? await turnAdditionTargetInTransaction(db as unknown as Database, {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          activeTurnId: session.activeTurnId,
          carrierId: turnId,
          carriesCredentialUpdates:
            (input.mcpCredentialUpdates?.length ?? 0) > 0 ||
            input.personalResourceAttachment !== undefined,
        })
      : null;
  if (addToTurnId) {
    const [markedTurn] = await db
      .update(schema.sessionTurns)
      .set({
        metadata: {
          ...committedTurn.metadata,
          delivery: TURN_ADDITION_DELIVERY,
          [TURN_ADDITION_TARGET_METADATA_KEY]: addToTurnId,
        },
        updatedAt: now,
      })
      .where(
        and(
          eq(schema.sessionTurns.workspaceId, input.workspaceId),
          eq(schema.sessionTurns.sessionId, input.sessionId),
          eq(schema.sessionTurns.id, turnId),
        ),
      )
      .returning();
    if (!markedTurn) {
      throw new SessionControlInvariantError("Added prompt turn metadata was not updated");
    }
    committedTurn = markedTurn;
  }
  eventValues.push({
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    sequence: ++sequence,
    type: "turn.queued",
    turnId,
    payload: {
      turnId,
      triggerEventId: acceptedEventId,
      source: input.source,
      routing,
      initiator: frozenInitiator.initiator,
    },
    occurredAt: now,
  });

  // Sending the exact saved composer chooses the chat's future policy, not
  // just this turn's. Keep the write in prompt admission so a failed Send or
  // replay cannot change defaults. Non-composer API/automated inputs retain
  // their existing per-turn semantics. The boundary also prevents an older
  // accepted turn that starts later from restoring the previous policy.
  // A draft that follows the chat's settings made no choice, so its Send
  // leaves them as they are (for example as the agent last set them). So does
  // a Send that names no settings: it runs on the chat's current ones.
  // (`turnExecutionPolicy` is always resolved for the turn, so it says nothing
  // about whether the person picked a setting.)
  const sendNamesPolicy =
    (input.model ?? null) !== null ||
    (input.reasoningEffort ?? null) !== null ||
    (input.latencyMode ?? null) !== null;
  const composerPolicy =
    storedDraft &&
    draftHoldsSent &&
    sendNamesPolicy &&
    !storedDraft.policyFollowsSession &&
    (input.actor.type === "human" || input.actor.type === "operator")
      ? {
          model: turn.model,
          reasoningEffort: turn.reasoningEffort,
          latencyMode: turn.latencyMode,
        }
      : null;
  if (composerPolicy) {
    eventValues.push({
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      sequence: ++sequence,
      type: "session.model_settings.updated",
      payload: {
        ...composerPolicy,
        effectiveFrom: "future_turns",
        receiptId: reserved.receipt.id,
      },
      occurredAt: now,
    });
  }

  const supersession =
    effectiveDelivery === "steer"
      ? await supersedeSessionCurrentDirectionInTransaction(db, {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          activeTurnId: session.activeTurnId,
          actor: input.actor,
          operationId: reserved.receipt.id,
          controlRevision: resumed.revision,
          lastSequence: session.lastSequence,
        })
      : {
          interruptionCount: 0,
          steerTargetTurn: null,
          replacedTurn: null,
          liveCurrentTurnId: null,
          deferredUntilCompaction: false,
          deferredUntilModelStep: false,
          lastSequence: session.lastSequence,
        };
  // Ownerless Steer settlement may have appended interrupted tool results.
  // Rebase the not-yet-inserted foreground events after those canonical rows.
  sequence = supersession.lastSequence;
  for (const event of eventValues) event.sequence = ++sequence;
  const interruptionCount = supersession.interruptionCount;
  const steerTargetTurn = supersession.steerTargetTurn;
  const replacedTurnId = supersession.replacedTurn?.id ?? null;
  const replacedAttemptId = supersession.replacedTurn?.activeAttemptId ?? null;
  const liveCurrentTurnId = supersession.liveCurrentTurnId;
  const deferredUntilCompaction = supersession.deferredUntilCompaction;
  const deferredUntilModelStep = supersession.deferredUntilModelStep;
  // Durable provenance for the queue projection. Until the superseded attempt
  // loses inference, user-visible output, and workspace-persistence authority,
  // its exact first-class attempt has no quiescence receipt. Pairing that
  // attempt with the replacement lets every client render "Stopping previous
  // attempt…" truthfully across refresh/reconnect, even though logical
  // settlement has already cleared sessions.active_turn_id. Do not infer this
  // state from a local request spinner or queue position.
  if (effectiveDelivery === "steer") {
    const [updatedTurn] = await db
      .update(schema.sessionTurns)
      .set({
        metadata: {
          ...turn.metadata,
          delivery: "steer",
          replacedTurnId,
          replacedAttemptId,
          interruptionCount,
          ...steerDeferralFacts(supersession),
        },
        updatedAt: now,
      })
      .where(
        and(
          eq(schema.sessionTurns.workspaceId, input.workspaceId),
          eq(schema.sessionTurns.sessionId, input.sessionId),
          eq(schema.sessionTurns.id, turnId),
        ),
      )
      .returning();
    if (!updatedTurn) {
      throw new SessionControlInvariantError("Steer prompt turn metadata was not updated");
    }
    committedTurn = updatedTurn;
  }
  if (steerTargetTurn) {
    const current = steerTargetTurn;
    if (!liveCurrentTurnId) {
      eventValues.push({
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        sequence: ++sequence,
        type: "turn.superseded",
        turnId: current.id,
        payload: { reason: "steer", targetTurnId: turnId },
        occurredAt: now,
      });
    }
    eventValues.push({
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      sequence: ++sequence,
      type: "session.control.steer_requested",
      turnId: current.id,
      turnGeneration: current.executionGeneration,
      turnAttemptId: current.activeAttemptId,
      turnAssociation: "current",
      payload: {
        operationId: reserved.receipt.id,
        targetTurnId: turnId,
        replacedTurnId,
        stopping: liveCurrentTurnId !== null && !steerSupersessionIsDeferred(supersession),
        ...steerDeferralFacts(supersession),
      },
      occurredAt: now,
    });
  }

  if (goalAutoResumed) {
    eventValues.push({
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      sequence: ++sequence,
      type: "goal.resumed",
      payload: goalAutoResumed.payload,
      occurredAt: now,
    });
  }

  const ordered =
    effectiveDelivery !== "steer"
      ? [...existingQueued, turn]
      : steersStartingTurn
        ? steerStartingTurnOrder(turn, existingQueued, machineOwner)
        : steerQueueOrder(turn, existingQueued, supersession);
  await normalizeQueuePositions(
    db,
    input.workspaceId,
    input.sessionId,
    ordered.map((row) => row.id),
  );
  const noCurrentAfter =
    effectiveDelivery === "steer" ? liveCurrentTurnId === null : !session.activeTurnId;
  // A waiting message is not work the chat can start, so it leaves the
  // status alone.
  const nextStatus =
    noCurrentAfter && !waitsForMachineOwner
      ? "queued"
      : (session.admissionBlock?.previousStatus ?? session.status);
  if (nextStatus !== session.status) {
    eventValues.push({
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      sequence: ++sequence,
      type: "session.status.changed",
      payload: { status: nextStatus },
      occurredAt: now,
    });
  }
  const eventRows = await db
    .insert(schema.sessionEvents)
    .values(
      withLosslessContentWriteVersion(
        withBoundSessionEventPayloads(eventValues),
        "payload",
        "payloadCodecVersion",
      ),
    )
    .returning();
  // Shared acceptance boundary covers ordinary Send/Steer and realtime. Only the
  // verified human command can share original uploads; inherited agent identity
  // is deliberately insufficient. Events must exist before grant provenance is checked.
  if (input.actor.type === "human" && input.actor.subjectId === input.subjectId) {
    await withSessionRlsActorContext(
      { subjectId: input.subjectId, privateFileOwnerSubjectId: input.subjectId },
      () =>
        acceptSessionFileAttachments(db, {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          turnId: turn.id,
          subjectId: input.subjectId,
          resources: [...ResourceRef.array().parse(session.resources), ...input.resources],
        }),
    );
  }

  if (input.actor.type === "human" && input.mirrorToRealtime !== false) {
    await mirrorSessionRealtimeContextInTransaction(db, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      sourceKind: "human_input",
      sourceId: acceptedEventId,
      turnId,
      channel: null,
      text: renderRealtimeHumanInputContext({
        delivery: effectiveDelivery,
        routing,
        text: renderTimelineAnnotationsForModel(input.text, annotations),
      }),
      payload: {
        delivery: effectiveDelivery,
        routing,
        acceptedEventId,
        instruction: "Opengeni accepted and routed this user input; do not delegate it again.",
      },
      now,
    });
  }
  const queueVersion = session.queueVersion + 1;
  await db
    .update(schema.sessions)
    .set({
      ...composerPolicy,
      resources: mergeResourceRefs(session.resources as ResourceRef[], input.resources),
      ...(repositoryAdmission.changed
        ? { removedRepositories: repositoryAdmission.removedRepositories }
        : {}),
      tools: session.tools,
      activeTurnId: effectiveDelivery === "steer" ? liveCurrentTurnId : session.activeTurnId,
      status: nextStatus,
      admissionBlock: null,
      queueVersion,
      queueHeadPosition: 0,
      queueTailPosition: ordered.length,
      lastSequence: sequence,
      updatedAt: now,
    })
    .where(eq(schema.sessions.id, input.sessionId));
  const clearedDraft = {
    text: "",
    annotations: [],
    resources: [],
    tools: [],
    toolsProvided: false,
    // The next message follows the chat's settings again. Store the
    // ones this Send ran with, which are now the chat's current ones.
    model: turn.model,
    reasoningEffort: turn.reasoningEffort,
    latencyMode: turn.latencyMode,
    policyFollowsSession: true,
    sourceTurnId: null,
    sourceTurnVersion: null,
    updatedAt: now,
  };
  // An accepted Send always moves the draft past the revision it went ahead
  // from, also when nothing was ever saved (revision 0): a later write that
  // names that revision (a client keeping a send that got no answer as the
  // draft) is then refused, so the sent text never comes back as a draft.
  const [nextDraft] = draftHoldsSent
    ? await db
        .update(schema.composerDrafts)
        .set({ ...clearedDraft, revision: storedDraft.revision + 1 })
        .where(eq(schema.composerDrafts.id, storedDraft.id))
        .returning()
    : storedDraft === null && input.expectedDraftRevision === 0
      ? await db
          .insert(schema.composerDrafts)
          .values({
            ...clearedDraft,
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            sessionId: input.sessionId,
            subjectId: input.subjectId,
            revision: 1,
          })
          .onConflictDoNothing({
            target: [
              schema.composerDrafts.workspaceId,
              schema.composerDrafts.sessionId,
              schema.composerDrafts.subjectId,
            ],
          })
          .returning()
      : [undefined];
  if (draftHoldsSent && !nextDraft) {
    throw new SessionControlInvariantError("Accepted composer draft did not rotate");
  }
  if (nextDraft) {
    await notifyActorDraftChanged(db, {
      workspaceId: input.workspaceId,
      subjectId: input.subjectId,
      sessionId: input.sessionId,
    });
  }
  const wakeRevision = await registerSessionWorkflowWakeInTransaction(db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    temporalWorkflowId: workflowId,
    reason: effectiveDelivery === "steer" ? "prompt_steer" : "prompt_send",
    controlRequested: effectiveDelivery === "steer",
  });
  await db.insert(schema.auditEvents).values(
    withLosslessContentWriteVersion(
      {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        subjectId:
          input.actor.type === "agent_attempt"
            ? `attempt:${input.actor.attemptId}`
            : input.actor.subjectId,
        action: effectiveDelivery === "steer" ? "session.prompt.steer" : "session.prompt.send",
        targetType: "session_turn",
        targetId: turnId,
        metadata: {
          operationId: reserved.receipt.id,
          replacedTurnId,
          interruptionCount,
          deferredUntilCompaction,
          deferredUntilModelStep,
          ...(input.turnExecutionPolicy
            ? turnExecutionPolicyAuditMetadata(input.turnExecutionPolicy, turnId)
            : {}),
        },
      },
      "metadata",
      "metadataCodecVersion",
    ),
  );
  if (input.recordAgentRunUsage) {
    await db
      .insert(schema.usageEvents)
      .values({
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        subjectId: input.subjectId,
        eventType: "agent_run.created",
        quantity: 1,
        unit: "run",
        sourceResourceType: "session_turn",
        sourceResourceId: turnId,
        sessionId: input.sessionId,
        turnId,
        ...initiatorColumns(frozenInitiator),
        origin: input.source,
        idempotencyKey: `agent_run.created:${input.workspaceId}:${turnId}`,
        occurredAt: now,
      })
      .onConflictDoNothing({ target: schema.usageEvents.idempotencyKey });
  }
  const eventIds = eventRows.map((event) => event.id);
  const receipt = await updateSessionCommandReceiptResult(db, reserved.receipt.id, {
    controlRevision: resumed.revision,
    queueVersion,
    turnVersion: turn.version,
    ...(nextDraft ? { draftRevision: nextDraft.revision } : {}),
    result: {
      ...(input.boundaryRequestHash ? { boundaryRequestHash: input.boundaryRequestHash } : {}),
      turnId,
      acceptedEventId,
      eventIds,
      wakeRevision,
      interruptionCount,
      replacedTurnId,
      deferredUntilCompaction,
      deferredUntilModelStep,
      workspaceControlEventId: resumed.workspaceControlEventId,
      routing,
      ...(waitsForMachineOwner ? { waitsForMachineOwner: true } : {}),
      ...(input.turnExecutionPolicy
        ? {
            executionPolicy: turnExecutionPolicyAuditMetadata(input.turnExecutionPolicy, turnId),
          }
        : {}),
    },
  });
  const events = eventRows.map(mapSubmittedPromptEvent);
  const accepted = events.find((event) => event.id === acceptedEventId);
  if (!accepted) {
    throw new SessionControlInvariantError("Inserted user.message event is missing");
  }
  return {
    receipt,
    routing,
    queueVersion,
    accepted,
    events,
    turn: mapSubmittedPromptTurn(committedTurn),
    // The cleared draft, or the newer one another device saved, which stays
    // (shown with the chat's current settings, as a read shows it).
    draft: nextDraft ?? (await withEffectiveComposerDraftPolicy(db, storedDraft ?? null)),
    acceptedEventId,
    eventIds,
    turnId,
    wakeRevision,
    interruptionCount,
    workspaceControlEventId: resumed.workspaceControlEventId,
    waitsForMachineOwner,
    replay: false,
  };
}

export async function sendAgentMessageInTransaction(
  db: SessionActivityDatabase,
  input: {
    accountId: string;
    workspaceId: string;
    targetSessionId: string;
    actor: Extract<SessionCommandActor, { type: "agent_attempt" }>;
    operationKey: string;
    text: string;
    /** Fresh admission only, after receipt replay and exact caller authority. */
    assertFreshAdmission?: (tx: SessionActivityDatabase) => Promise<void>;
    /**
     * Bound the workspace control prefix wait (request-scoped API callers pass
     * `workspaceControlRequestLockTimeoutMs()`); omit for lifecycle callers.
     */
    controlLockTimeoutMs?: number;
  },
): Promise<AgentInternalUpdateCommandResult<AgentMessageReadAt>> {
  const workspaceControl = await lockWorkspaceInferenceControl(db, input.workspaceId, "share", {
    ...(input.controlLockTimeoutMs !== undefined
      ? { lockTimeoutMs: input.controlLockTimeoutMs }
      : {}),
  });
  await lockSessionEventWriteRows(db, {
    rowProjection: "event",
    workspaceId: input.workspaceId,
    controlLock: "already_locked",
    sessionIds: [input.actor.sessionId, input.targetSessionId],
    turnIds: [input.actor.turnId],
    attemptIds: [input.actor.attemptId],
  });
  const requestHash = canonicalSessionCommandHash({ text: input.text });
  const reserved = await reserveSessionCommandReceipt(db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    actor: input.actor,
    action: "agent.message",
    targetSessionId: input.targetSessionId,
    targetTurnId: null,
    operationKey: input.operationKey,
    canonicalRequestHash: requestHash,
  });
  if (reserved.replay) {
    const updateId = String(reserved.receipt.result.updateId ?? "");
    const workflowId = String(reserved.receipt.result.workflowId ?? "");
    if (!updateId || !workflowId) {
      throw new SessionControlInvariantError("Replayed Agent message receipt is incomplete");
    }
    const wakeRevision =
      typeof reserved.receipt.result.wakeRevision === "number"
        ? reserved.receipt.result.wakeRevision
        : null;
    const effectiveState =
      reserved.receipt.result.effectiveState === "paused" ? "paused" : "active";
    return {
      receipt: reserved.receipt,
      updateId,
      // Receipts written before `readAt` was stored: a wake means the target
      // was idle; otherwise it was paused or busy.
      readAt:
        storedReadAt<AgentMessageReadAt>(reserved.receipt.result.readAt, [
          "starts_next_turn",
          "after_current_turn",
          "after_resume",
          "when_next_turn_starts",
        ]) ??
        (wakeRevision !== null
          ? "starts_next_turn"
          : effectiveState === "paused"
            ? "after_resume"
            : "after_current_turn"),
      eventIds: Array.isArray(reserved.receipt.result.eventIds)
        ? reserved.receipt.result.eventIds.filter((id): id is string => typeof id === "string")
        : [],
      wakeRevision,
      shouldSignal: false,
      workflowId,
      effectiveState,
      interruptionCount: 0,
      workspaceControlEventId: null,
      replay: true,
    };
  }
  await assertAgentCommandAuthorityInTransaction(db, {
    workspaceId: input.workspaceId,
    actor: input.actor,
    targetSessionId: input.targetSessionId,
    action: "message",
  });
  await input.assertFreshAdmission?.(db);
  const inheritedConnectionAuthority = await personalConnectionDelegationsForAgentActor(
    db,
    input.workspaceId,
    input.actor,
  );
  const personalConnectionDelegations = inheritedConnectionAuthority.delegations;
  const subscriptionCausalHuman = await subscriptionCausalHumanForAgentActor(
    db,
    input.workspaceId,
    input.actor,
  );
  const sourceInitiator = await frozenInitiatorForCommandActor(
    db as Database,
    input.workspaceId,
    input.actor,
  );
  const session = await lockSession(db, input.workspaceId, input.targetSessionId);
  if (session.importedArchiveImportId)
    throw new ArchivedSessionImportError("SESSION_IMPORTED_READ_ONLY");
  if (session.contentArchiveState || session.archivedAt) throw new SessionArchivedError();
  if (session.status === "cancelled") {
    throw new QueueCommandConflictError(
      "QUEUE_PROMPT_STARTED",
      "Cancelled session cannot accept an Agent message",
      { queueVersion: session.queueVersion },
    );
  }
  // The pool belongs to the receiving session's accepted work, not the sender.
  const receiverAuthority = await receiverSubscriptionAuthorityInTransaction(db, {
    workspaceId: input.workspaceId,
    sessionId: input.targetSessionId,
    causalHumanSubjectId: subscriptionCausalHuman,
  });
  // Codex v2 (M3 PR 3b): the same receiving source, copied (EP-T14).
  const receiverAuthorityV2 = await receiverSubscriptionAuthorityV2InTransaction(db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sessionId: input.targetSessionId,
    causalHumanSubjectId: subscriptionCausalHuman,
  });
  const effective = await evaluateSessionControl(db, input.workspaceId, input.targetSessionId, {
    workspaceControl,
  });
  const realtimeActive = await sessionRealtimeIsActiveInTransaction(
    db,
    input.workspaceId,
    input.targetSessionId,
  );
  const now = new Date();
  const [update] = await db
    .insert(schema.sessionSystemUpdates)
    .values(
      withLosslessContentWriteVersion(
        withLosslessContentWriteVersion(
          {
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            sessionId: input.targetSessionId,
            kind: "agent_message",
            classification: "info",
            sourceId: input.actor.sessionId,
            dedupeKey: `agent-message:${reserved.receipt.id}`,
            summary: input.text,
            payload: {
              type: "agent_message",
              text: input.text,
              operationId: reserved.receipt.id,
            },
            lineage: {
              callerSessionId: input.actor.sessionId,
              callerTurnId: input.actor.turnId,
              callerAttemptId: input.actor.attemptId,
              callerExecutionGeneration: input.actor.executionGeneration,
              ...(sourceInitiator.context.credentialRestriction === "developer_setup"
                ? { credentialRestriction: "developer_setup" }
                : {}),
              ...(inheritedConnectionAuthority.connectionAuthoritySubjectId
                ? {
                    connectionAuthoritySubjectId:
                      inheritedConnectionAuthority.connectionAuthoritySubjectId,
                  }
                : {}),
              ...(subscriptionCausalHuman
                ? {
                    xaiAuthoritySubjectId: subscriptionCausalHuman,
                    claudeAuthoritySubjectId: subscriptionCausalHuman,
                  }
                : {}),
            },
            personalConnectionDelegations,
            mcpAccountBindings: inheritedConnectionAuthority.mcpAccountBindings,
            xaiProviderAccountAuthoritySnapshot: receiverAuthority.xai.snapshot,
            claudeProviderAccountAuthoritySnapshot: receiverAuthority.claude.snapshot,
            subscriptionAuthority: receiverAuthorityV2,
            state: "pending",
          },
          "summary",
          "summaryCodecVersion",
        ),
        "payload",
        "payloadCodecVersion",
      ),
    )
    .returning({ id: schema.sessionSystemUpdates.id });
  if (!update) throw new SessionControlInvariantError("Agent message was not inserted");
  await copySubscriptionAuthorityCompatInTransaction(db, [
    { kind: "session_system_update", workspaceId: input.workspaceId, id: update.id },
  ]);
  // An Agent message is external input for the target's goal. A goal paused
  // only by its continuation ceiling (`max_auto_continuations`, pacing rather
  // than intent) resumes in this same commit; any other pause stays. Goal row
  // FOR UPDATE follows the session lock above, the goal tools' order.
  const goalAutoResumed = await autoResumeGoalPausedByCapInTransaction(db, {
    workspaceId: input.workspaceId,
    sessionId: input.targetSessionId,
    cause: { kind: "agent_message", updateId: update.id },
    now,
  });
  const eventValues: SessionEventInsertWithPayload[] = [
    {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.targetSessionId,
      sequence: session.lastSequence + 1,
      type: "system.update.pending",
      payload: {
        updateId: update.id,
        kind: "agent_message",
        sourceSessionId: input.actor.sessionId,
      },
      occurredAt: now,
    },
    ...(goalAutoResumed
      ? [
          {
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            sessionId: input.targetSessionId,
            sequence: session.lastSequence + 2,
            type: "goal.resumed" as const,
            payload: goalAutoResumed.payload,
            occurredAt: now,
          },
        ]
      : []),
  ];
  const insertedEvents = await db
    .insert(schema.sessionEvents)
    .values(
      withLosslessContentWriteVersion(
        withBoundSessionEventPayloads(eventValues),
        "payload",
        "payloadCodecVersion",
      ),
    )
    .returning({ id: schema.sessionEvents.id });
  if (insertedEvents.length !== eventValues.length) {
    throw new SessionControlInvariantError("Agent message event was not inserted");
  }
  const eventIds = insertedEvents.map((event) => event.id);
  const workflowId = session.temporalWorkflowId ?? `session-${session.id}`;
  const runnable =
    !session.admissionBlock &&
    !realtimeActive &&
    session.activeTurnId === null &&
    effective.state === "active";
  // Queue: an idle target wakes for this message; a busy one reads it with
  // the next turn it claims, never inside the turn already running.
  const readAt: AgentMessageReadAt = runnable
    ? "starts_next_turn"
    : effective.state === "paused"
      ? "after_resume"
      : session.activeTurnId !== null && session.status !== "waiting_capacity"
        ? "after_current_turn"
        : "when_next_turn_starts";
  const wake = runnable
    ? await registerInternalUpdateWakeInTransaction(db, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: input.targetSessionId,
        temporalWorkflowId: workflowId,
      })
    : null;
  await db
    .update(schema.sessions)
    .set({
      lastSequence: session.lastSequence + eventValues.length,
      ...(runnable ? { status: "queued" as const } : {}),
      updatedAt: now,
    })
    .where(eq(schema.sessions.id, input.targetSessionId));
  await db.insert(schema.auditEvents).values(
    withLosslessContentWriteVersion(
      {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        subjectId: `attempt:${input.actor.attemptId}`,
        action: "session.agent_message",
        targetType: "session",
        targetId: input.targetSessionId,
        metadata: {
          operationId: reserved.receipt.id,
          callerSessionId: input.actor.sessionId,
          callerTurnId: input.actor.turnId,
          callerAttemptId: input.actor.attemptId,
          callerExecutionGeneration: input.actor.executionGeneration,
        },
      },
      "metadata",
      "metadataCodecVersion",
    ),
  );
  const receipt = await updateSessionCommandReceiptResult(db, reserved.receipt.id, {
    result: {
      updateId: update.id,
      eventIds,
      wakeRevision: wake?.wakeRevision ?? null,
      workflowId,
      effectiveState: effective.state,
      readAt,
    },
  });
  return {
    receipt,
    updateId: update.id,
    readAt,
    eventIds,
    wakeRevision: wake?.wakeRevision ?? null,
    shouldSignal: wake !== null,
    workflowId,
    effectiveState: effective.state,
    interruptionCount: 0,
    workspaceControlEventId: null,
    replay: false,
  };
}

export async function steerAgentSessionInTransaction(
  db: SessionActivityDatabase,
  input: {
    accountId: string;
    workspaceId: string;
    targetSessionId: string;
    actor: Extract<SessionCommandActor, { type: "agent_attempt" }>;
    operationKey: string;
    instruction: string;
    /** Runs before resume, supersession or interruption; never on receipt replay. */
    assertFreshAdmission?: (tx: SessionActivityDatabase) => Promise<void>;
    /** Request-scoped callers bound the control prefix wait; lifecycle callers omit it. */
    controlLockTimeoutMs?: number;
  },
): Promise<AgentInternalUpdateCommandResult<AgentSteerReadAt>> {
  const admission = await lockWorkspaceInferenceControlForAdmission(db, {
    workspaceId: input.workspaceId,
    sessionId: input.targetSessionId,
    resumePausedBranch: true,
    ...(input.controlLockTimeoutMs !== undefined
      ? { lockTimeoutMs: input.controlLockTimeoutMs }
      : {}),
  });
  await lockSessionEventWriteRows(db, {
    rowProjection: "event",
    workspaceId: input.workspaceId,
    controlLock: "already_locked",
    sessionIds: [input.actor.sessionId, input.targetSessionId],
    turnIds: [input.actor.turnId],
    attemptIds: [input.actor.attemptId],
  });
  const reserved = await reserveSessionCommandReceipt(db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    actor: input.actor,
    action: "agent.steer",
    targetSessionId: input.targetSessionId,
    targetTurnId: null,
    operationKey: input.operationKey,
    canonicalRequestHash: canonicalSessionCommandHash({
      instruction: input.instruction,
    }),
  });
  if (reserved.replay) {
    const updateId = String(reserved.receipt.result.updateId ?? "");
    const workflowId = String(reserved.receipt.result.workflowId ?? "");
    const wakeRevision = Number(reserved.receipt.result.wakeRevision ?? 0);
    if (!updateId || !workflowId || wakeRevision < 1) {
      throw new SessionControlInvariantError("Replayed Agent Steer receipt is incomplete");
    }
    return {
      receipt: reserved.receipt,
      updateId,
      readAt:
        storedReadAt<AgentSteerReadAt>(reserved.receipt.result.readAt, [
          "starts_next_turn",
          "next_step",
          "after_compaction",
          "replaces_waiting_turn",
        ]) ?? "next_step",
      eventIds: Array.isArray(reserved.receipt.result.eventIds)
        ? reserved.receipt.result.eventIds.filter((id): id is string => typeof id === "string")
        : [],
      wakeRevision,
      shouldSignal: false,
      workflowId,
      effectiveState: "active",
      interruptionCount: Number(reserved.receipt.result.interruptionCount ?? 0),
      workspaceControlEventId:
        typeof reserved.receipt.result.workspaceControlEventId === "string"
          ? reserved.receipt.result.workspaceControlEventId
          : null,
      replay: true,
    };
  }
  await lockSession(db, input.workspaceId, input.targetSessionId);
  await assertAgentCommandAuthorityInTransaction(db, {
    workspaceId: input.workspaceId,
    actor: input.actor,
    targetSessionId: input.targetSessionId,
    action: "steer",
  });
  await input.assertFreshAdmission?.(db);
  const inheritedConnectionAuthority = await personalConnectionDelegationsForAgentActor(
    db,
    input.workspaceId,
    input.actor,
  );
  const personalConnectionDelegations = inheritedConnectionAuthority.delegations;
  const subscriptionCausalHuman = await subscriptionCausalHumanForAgentActor(
    db,
    input.workspaceId,
    input.actor,
  );
  const sourceInitiator = await frozenInitiatorForCommandActor(
    db as Database,
    input.workspaceId,
    input.actor,
  );
  // Only its owner can start work on a personal machine, so a Steer from
  // anyone else's work could only stop the owner's turn and then never run.
  // Refuse it before anything changes; a message waits for the owner instead.
  const machineOwner = await sessionMachineOwnerSubject(db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sessionId: input.targetSessionId,
  });
  if (
    machineOwner !== null &&
    causalHuman(
      sourceInitiator.initiatingHumanSubjectId,
      sourceInitiator.initiator.kind,
      sourceInitiator.initiator.kind === "subject" ? sourceInitiator.initiator.subjectId : null,
    ) !== machineOwner
  ) {
    throw new AgentCommandAuthorityError(
      "PERSONAL_MACHINE_OWNER_REQUIRED",
      "The target session runs on another person's personal machine; only its owner can steer it",
    );
  }
  const resumed = await autoResumeSessionBranchInTransaction(db, {
    workspaceId: input.workspaceId,
    sessionId: input.targetSessionId,
    actor: `attempt:${input.actor.attemptId}`,
    reason: "agent_steer",
    admission,
  });
  const session = await lockSession(db, input.workspaceId, input.targetSessionId);
  if (session.importedArchiveImportId)
    throw new ArchivedSessionImportError("SESSION_IMPORTED_READ_ONLY");
  if (session.contentArchiveState || session.archivedAt) throw new SessionArchivedError();
  if (session.status === "cancelled") {
    throw new QueueCommandConflictError(
      "QUEUE_PROMPT_STARTED",
      "Cancelled session cannot be Steered",
      { queueVersion: session.queueVersion },
    );
  }
  // The pool belongs to the receiving session's accepted work, not the sender.
  const receiverAuthority = await receiverSubscriptionAuthorityInTransaction(db, {
    workspaceId: input.workspaceId,
    sessionId: input.targetSessionId,
    causalHumanSubjectId: subscriptionCausalHuman,
  });
  // Codex v2 (M3 PR 3b): the same receiving source, copied (EP-T14).
  const receiverAuthorityV2 = await receiverSubscriptionAuthorityV2InTransaction(db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sessionId: input.targetSessionId,
    causalHumanSubjectId: subscriptionCausalHuman,
  });
  const now = new Date();
  const updateId = crypto.randomUUID();
  // An Agent Steer is external input for the target's goal. A goal paused only
  // by its continuation ceiling (`max_auto_continuations`, pacing rather than
  // intent) resumes here, before the supersession, so the Steer starts a fresh
  // continuation epoch; any other pause stays. Goal row FOR UPDATE follows the
  // session lock above; the `goal.resumed` fact is appended below at the next
  // sequence of this same commit.
  const goalAutoResumed = await autoResumeGoalPausedByCapInTransaction(db, {
    workspaceId: input.workspaceId,
    sessionId: input.targetSessionId,
    cause: { kind: "agent_steer_instruction", updateId },
    now,
  });
  const supersession = await supersedeSessionCurrentDirectionInTransaction(db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sessionId: input.targetSessionId,
    activeTurnId: session.activeTurnId,
    actor: input.actor,
    operationId: reserved.receipt.id,
    controlRevision: resumed.revision,
    lastSequence: session.lastSequence,
  });
  const supersededUpdates = await db
    .update(schema.sessionSystemUpdates)
    .set({ state: "superseded" })
    .where(
      and(
        eq(schema.sessionSystemUpdates.workspaceId, input.workspaceId),
        eq(schema.sessionSystemUpdates.sessionId, input.targetSessionId),
        eq(schema.sessionSystemUpdates.kind, "agent_steer_instruction"),
        eq(schema.sessionSystemUpdates.state, "pending"),
      ),
    )
    .returning({ id: schema.sessionSystemUpdates.id });
  const [update] = await db
    .insert(schema.sessionSystemUpdates)
    .values(
      withLosslessContentWriteVersion(
        withLosslessContentWriteVersion(
          {
            id: updateId,
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            sessionId: input.targetSessionId,
            kind: "agent_steer_instruction",
            classification: "action_required",
            sourceId: input.actor.sessionId,
            dedupeKey: `agent-steer:${reserved.receipt.id}`,
            summary: input.instruction,
            payload: {
              type: "agent_steer_instruction",
              instruction: input.instruction,
              operationId: reserved.receipt.id,
            },
            lineage: {
              callerSessionId: input.actor.sessionId,
              callerTurnId: input.actor.turnId,
              callerAttemptId: input.actor.attemptId,
              callerExecutionGeneration: input.actor.executionGeneration,
              ...(sourceInitiator.context.credentialRestriction === "developer_setup"
                ? { credentialRestriction: "developer_setup" }
                : {}),
              ...(inheritedConnectionAuthority.connectionAuthoritySubjectId
                ? {
                    connectionAuthoritySubjectId:
                      inheritedConnectionAuthority.connectionAuthoritySubjectId,
                  }
                : {}),
              ...(subscriptionCausalHuman
                ? {
                    xaiAuthoritySubjectId: subscriptionCausalHuman,
                    claudeAuthoritySubjectId: subscriptionCausalHuman,
                  }
                : {}),
            },
            personalConnectionDelegations,
            mcpAccountBindings: inheritedConnectionAuthority.mcpAccountBindings,
            xaiProviderAccountAuthoritySnapshot: receiverAuthority.xai.snapshot,
            claudeProviderAccountAuthoritySnapshot: receiverAuthority.claude.snapshot,
            subscriptionAuthority: receiverAuthorityV2,
            state: "pending",
          },
          "summary",
          "summaryCodecVersion",
        ),
        "payload",
        "payloadCodecVersion",
      ),
    )
    .returning({ id: schema.sessionSystemUpdates.id });
  if (!update) throw new SessionControlInvariantError("Agent Steer instruction was not inserted");
  await copySubscriptionAuthorityCompatInTransaction(db, [
    { kind: "session_system_update", workspaceId: input.workspaceId, id: update.id },
  ]);
  let sequence = supersession.lastSequence;
  const events: SessionEventInsertWithPayload[] = [];
  if (supersession.replacedTurn && !supersession.liveCurrentTurnId) {
    events.push({
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.targetSessionId,
      sequence: ++sequence,
      type: "turn.superseded",
      turnId: supersession.replacedTurn.id,
      payload: { reason: "agent_steer", targetUpdateId: update.id },
      occurredAt: now,
    });
  }
  events.push(
    {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.targetSessionId,
      sequence: ++sequence,
      type: "session.control.steer_requested",
      turnId: supersession.steerTargetTurn?.id ?? null,
      turnGeneration: supersession.steerTargetTurn?.executionGeneration ?? null,
      turnAttemptId: supersession.steerTargetTurn?.activeAttemptId ?? null,
      turnAssociation: supersession.steerTargetTurn ? "current" : null,
      payload: {
        operationId: reserved.receipt.id,
        targetUpdateId: update.id,
        replacedTurnId: supersession.replacedTurn?.id ?? null,
        actorSessionId: input.actor.sessionId,
        stopping:
          supersession.liveCurrentTurnId !== null && !steerSupersessionIsDeferred(supersession),
        ...steerDeferralFacts(supersession),
      },
      occurredAt: now,
    },
    ...(supersededUpdates.length > 0
      ? [
          {
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            sessionId: input.targetSessionId,
            sequence: ++sequence,
            type: "system.update.superseded" as const,
            payload: {
              updateIds: supersededUpdates.map((entry) => entry.id),
              count: supersededUpdates.length,
              replacementUpdateId: update.id,
              reason: "newer_agent_steer",
            },
            occurredAt: now,
          },
        ]
      : []),
    {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.targetSessionId,
      sequence: ++sequence,
      type: "system.update.pending",
      payload: {
        updateId: update.id,
        kind: "agent_steer_instruction",
        sourceSessionId: input.actor.sessionId,
      },
      occurredAt: now,
    },
  );
  if (goalAutoResumed) {
    events.push({
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.targetSessionId,
      sequence: ++sequence,
      type: "goal.resumed",
      payload: goalAutoResumed.payload,
      occurredAt: now,
    });
  }
  const insertedEvents = await db
    .insert(schema.sessionEvents)
    .values(
      withLosslessContentWriteVersion(
        withBoundSessionEventPayloads(events),
        "payload",
        "payloadCodecVersion",
      ),
    )
    .returning({
      id: schema.sessionEvents.id,
    });
  const workflowId = session.temporalWorkflowId ?? `session-${session.id}`;
  const wakeRevision = await registerSessionWorkflowWakeInTransaction(db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sessionId: input.targetSessionId,
    temporalWorkflowId: workflowId,
    reason: "agent_steer",
    controlRequested: true,
  });
  await db
    .update(schema.sessions)
    .set({
      activeTurnId: supersession.liveCurrentTurnId,
      status: supersession.liveCurrentTurnId
        ? (session.admissionBlock?.previousStatus ?? session.status)
        : "queued",
      admissionBlock: null,
      lastSequence: sequence,
      updatedAt: now,
    })
    .where(eq(schema.sessions.id, input.targetSessionId));
  await db.insert(schema.auditEvents).values(
    withLosslessContentWriteVersion(
      {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        subjectId: `attempt:${input.actor.attemptId}`,
        action: "session.agent_steer",
        targetType: "session",
        targetId: input.targetSessionId,
        metadata: {
          operationId: reserved.receipt.id,
          callerSessionId: input.actor.sessionId,
          callerTurnId: input.actor.turnId,
          callerAttemptId: input.actor.attemptId,
          callerExecutionGeneration: input.actor.executionGeneration,
          controlRevision: resumed.revision,
          interruptionCount: supersession.interruptionCount,
          deferredUntilCompaction: supersession.deferredUntilCompaction,
          deferredUntilModelStep: supersession.deferredUntilModelStep,
          workspaceControlEventId: resumed.workspaceControlEventId,
        },
      },
      "metadata",
      "metadataCodecVersion",
    ),
  );
  const eventIds = insertedEvents.map((event) => event.id);
  // Steer: a live turn reads it at its next model step (after a compaction in
  // flight). A turn with no live attempt was superseded just now, its open
  // questions and approvals cancelled; with no turn at all it starts the next.
  const readAt: AgentSteerReadAt = supersession.deferredUntilCompaction
    ? "after_compaction"
    : supersession.liveCurrentTurnId !== null
      ? "next_step"
      : supersession.replacedTurn !== null
        ? "replaces_waiting_turn"
        : "starts_next_turn";
  const receipt = await updateSessionCommandReceiptResult(db, reserved.receipt.id, {
    controlRevision: resumed.revision,
    result: {
      updateId: update.id,
      eventIds,
      wakeRevision,
      workflowId,
      interruptionCount: supersession.interruptionCount,
      deferredUntilCompaction: supersession.deferredUntilCompaction,
      deferredUntilModelStep: supersession.deferredUntilModelStep,
      readAt,
    },
  });
  return {
    receipt,
    updateId: update.id,
    readAt,
    eventIds,
    wakeRevision,
    shouldSignal: true,
    workflowId,
    effectiveState: "active",
    interruptionCount: supersession.interruptionCount,
    workspaceControlEventId: resumed.workspaceControlEventId,
    replay: false,
  };
}
