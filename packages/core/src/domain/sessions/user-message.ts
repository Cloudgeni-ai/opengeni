import type { Settings } from "@opengeni/config";
import {
  type BillingOrigin,
  type ComposerDraft,
  type ConnectionAccountIntent,
  DraftTimelineAnnotations,
  MESSAGE_DICTATIONS_METADATA_KEY,
  MESSAGE_TIME_ZONE_METADATA_KEY,
  type McpConnectionAccountBinding,
  type McpPersonalConnectionDelegation,
  type PersonalResourceAttachmentIntent,
  type ReasoningEffort,
  type ResourceRef,
  type SessionCommandReceipt,
  type SessionEvent,
  type SessionPromptRouting,
  type SessionTurn,
  type SessionTurnSurface,
  type TimelineAnnotation,
  type TurnExecutionPolicyV1,
  messageDictationIds,
  normalizeMessageTimeZone,
} from "@opengeni/contracts";
import {
  type Database,
  PersonalResourceAttachmentAcceptanceError,
  QueueCommandConflictError,
  type SessionCommandActor,
  SessionControlConflictError,
  SessionRepositoryRemovedError,
  type UpdateSessionMcpServerCredentialsInput,
  WorkspaceControlBusyError,
  getSessionModelGate,
  getSessionTurn,
  getWorkspaceControlEvent,
  runIdempotentPersistenceTransaction,
  submitHumanPromptInTransaction,
  withWorkspaceSubjectSessionActivityRls,
  workspaceControlRequestLockTimeoutMs,
} from "@opengeni/db";
import {
  type EventBus,
  publishDurableSessionEvents,
  publishDurableWorkspaceControlEvent,
} from "@opengeni/events";
import { HTTPException } from "hono/http-exception";
import type { SessionWorkflowClient } from "../../dependencies";
import {
  isWorkspaceCustomModelId,
  lockActiveCustomModelForAdmission,
  workspaceCustomModelReference,
} from "../../model-catalog";
import { SITE_ORIGIN_METADATA_KEY, currentSiteSessionOrigin } from "../../site-session-origin";
import type { ConnectionAccountGap } from "./connector-picks";
import {
  assertConfiguredModel,
  assertWorkspaceModelPolicyAllows,
  canonicalConfiguredModel,
  modelUnavailableHttpException,
} from "./model-policy";
import { type MessageDelivery, repositoryRemovedHttpError } from "./request-values";

export async function requireQueuedTurnForApi(
  db: Database,
  workspaceId: string,
  sessionId: string,
  turnId: string,
): Promise<SessionTurn> {
  const turn = await getSessionTurn(db, workspaceId, turnId);
  if (!turn || turn.sessionId !== sessionId) {
    throw new HTTPException(404, { message: "session turn not found" });
  }
  if (turn.status !== "queued") {
    throw new HTTPException(409, {
      message: `turn is ${turn.status}; only queued turns can be changed`,
    });
  }
  return turn;
}

/**
 * Appends a `user.message` to an existing session and enqueues the resulting
 * turn, merging requested resources/tools into the session and waking the
 * workflow. Shared by the public events route and the first-party MCP
 * `session_queue_message` tool so the two surfaces cannot drift. Callers own
 * resource/tool validation and the per-message usage limit before calling.
 */
type PostUserMessageTurnResult = {
  accepted: SessionEvent;
  turn: SessionTurn;
  draft: ComposerDraft | null;
  receipt: SessionCommandReceipt;
  routing: SessionPromptRouting;
  interruptionCount: number;
  /** It waits for the owner of the personal machine the chat runs on. */
  waitsForMachineOwner: boolean;
  replay: boolean;
};

type PostUserMessageTurnInput = {
  db: Database;
  bus: EventBus;
  workflowClient: Pick<SessionWorkflowClient, "wakeSessionWorkflow">;
  settings: Settings;
  accountId: string;
  workspaceId: string;
  sessionId: string;
  text: string;
  annotations?: TimelineAnnotation[];
  modelContext?: string | null;
  /** The sender's IANA zone, frozen in the accepted turn's metadata. */
  timeZone?: string | null;
  /** The dictations this message was spoken as, frozen in the accepted turn's metadata. */
  dictationRecordingIds?: readonly string[] | null;
  resources: ResourceRef[];
  /** Actor-owned resources used only for the exact durable-draft fence. */
  composerDraftResources?: ResourceRef[];
  model?: string | null;
  reasoningEffort?: Settings["openaiReasoningEffort"] | null;
  latencyMode?: "standard" | "priority" | "fast" | "ultrafast" | null;
  clientEventId?: string;
  mcpCredentialUpdates?: UpdateSessionMcpServerCredentialsInput[];
  personalConnectionDelegations?: McpPersonalConnectionDelegation[];
  mcpAccountBindings?: McpConnectionAccountBinding[] | null;
  /** The sender's account intent, carried by work that continues this turn. */
  connectionAccountIntent?: ConnectionAccountIntent | null;
  /** Picked accounts the message runs without because they stopped working. */
  connectionAccountGaps?: ConnectionAccountGap[];

  captureTurnAuthority?: (tx: Database, turnId: string) => Promise<void>;
  /**
   * How the prompt transaction holds the organization-membership fence,
   * ahead of the tenancy fence and the canonical prefix. Membership lifecycle
   * writers hold it exclusively, so either mode orders the message against
   * every membership change. "shared" requires every taker inside the
   * transaction (captureTurnAuthority included) to take it shared too.
   * Defaults to exclusive when captureTurnAuthority is set, none otherwise.
   */
  organizationMembershipFence?: "shared" | "exclusive";
  personalResourceAttachment?: PersonalResourceAttachmentIntent;
  delivery?: MessageDelivery;
  origin?: "human" | "operator";
  /** Content-free product surface the request entered through. */
  surface?: SessionTurnSurface | null;
  /** Funding origin of the sender, frozen on the turn (`BillingOrigin`). */
  billingOrigin?: BillingOrigin | null;
  actor?: string;
  actorLabel?: string;
  commandActor?: SessionCommandActor;
  controlEtag?: string | null;
  expectedDraftRevision?: number | null;
  boundaryRequestHash?: string;
  reasoningEffortFallback?: Settings["openaiReasoningEffort"];
  turnExecutionPolicy: TurnExecutionPolicyV1;
  recordAgentRunUsage?: boolean;
  schedulePostCommit?: (task: () => Promise<void>) => void;
};

export function finalizePostUserMessageTurn(
  input: Pick<
    PostUserMessageTurnInput,
    | "db"
    | "bus"
    | "workflowClient"
    | "accountId"
    | "workspaceId"
    | "sessionId"
    | "delivery"
    | "schedulePostCommit"
  >,
  result: Awaited<ReturnType<typeof submitHumanPromptInTransaction>>,
): PostUserMessageTurnResult {
  const { db, bus, workflowClient, accountId, workspaceId, sessionId } = input;
  const postCommitTask = async () => {
    await Promise.all([
      (async () => {
        try {
          await publishDurableSessionEvents(bus, workspaceId, sessionId, result.events);
          if (result.workspaceControlEventId) {
            const controlEvent = await getWorkspaceControlEvent(
              db,
              workspaceId,
              result.workspaceControlEventId,
            );
            if (!controlEvent) {
              throw new Error(
                `Committed workspace control event disappeared: ${result.workspaceControlEventId}`,
              );
            }
            await publishDurableWorkspaceControlEvent(bus, workspaceId, controlEvent);
          }
        } catch {
          console.warn("[sessions] prompt event fanout failed; durable rows remain replayable", {
            errorClass: "PromptEventFanoutOperationError",
            errorCode: "session_prompt_event_fanout_failed",
            origin: "core",
          });
        }
      })(),
      (async () => {
        try {
          await workflowClient.wakeSessionWorkflow({
            accountId,
            workspaceId,
            sessionId,
            workflowId: result.turn.temporalWorkflowId,
            wakeRevision: result.wakeRevision,
            // `steer_or_send` asks for the interruption only when the server
            // resolved it to a Steer.
            ...((input.delivery ?? "send") === "steer" ||
            (input.delivery === "steer_or_send" && result.routing === "accepted_for_steering") ||
            result.interruptionCount > 0
              ? { interruptionRequested: true }
              : {}),
          });
        } catch {
          console.warn("[sessions] workflow wake failed; durable outbox will retry", {
            errorClass: "WorkflowWakeOperationError",
            errorCode: "session_workflow_wake_failed",
            origin: "core",
          });
        }
      })(),
    ]);
  };
  const schedulePostCommit =
    input.schedulePostCommit ??
    ((task: () => Promise<void>) => {
      void task();
    });
  try {
    schedulePostCommit(postCommitTask);
  } catch {
    console.warn("[sessions] prompt post-commit scheduling failed; durable recovery remains", {
      errorClass: "PromptPostCommitScheduleError",
      errorCode: "session_prompt_post_commit_schedule_failed",
      origin: "core",
    });
  }
  return {
    accepted: result.accepted,
    turn: result.turn,
    receipt: {
      id: result.receipt.id,
      action: result.receipt.action,
      operationKey: result.receipt.operationKey,
      targetSessionId: result.receipt.targetSessionId,
      targetTurnId: result.receipt.targetTurnId,
      appliedControlRevision: result.receipt.appliedControlRevision,
      appliedQueueVersion: result.receipt.appliedQueueVersion,
      appliedTurnVersion: result.receipt.appliedTurnVersion,
      appliedDraftRevision: result.receipt.appliedDraftRevision,
      createdAt: result.receipt.createdAt.toISOString(),
    },
    routing: result.routing,
    draft: result.draft
      ? {
          revision: result.draft.revision,
          text: result.draft.text,
          annotations: DraftTimelineAnnotations.parse(result.draft.annotations),
          resources: result.draft.resources as ResourceRef[],
          model: result.draft.model,
          reasoningEffort: result.draft.reasoningEffort as ReasoningEffort,
          latencyMode: result.draft.latencyMode as ComposerDraft["latencyMode"],
          policyFollowsSession: result.draft.policyFollowsSession,
          sourceTurnId: result.draft.sourceTurnId,
          sourceTurnVersion: result.draft.sourceTurnVersion,
          updatedAt: result.draft.updatedAt.toISOString(),
        }
      : null,
    interruptionCount: result.interruptionCount,
    waitsForMachineOwner: result.waitsForMachineOwner,
    replay: result.replay,
  };
}

export async function postUserMessageTurn(
  input: PostUserMessageTurnInput,
): Promise<PostUserMessageTurnResult> {
  const { db, settings, accountId, workspaceId, sessionId } = input;
  const requestedModel = canonicalConfiguredModel(settings, input.model ?? null) ?? null;
  const requestedReasoningEffort = input.reasoningEffort ?? null;
  // A message sent from a Site page records which Site (and version) on its turn.
  const siteOrigin = currentSiteSessionOrigin();
  // The sender's zone is frozen with the turn so claim renders its local time
  // once, from durable data, and history replays it byte for byte.
  const timeZone = normalizeMessageTimeZone(input.timeZone);
  const dictationRecordingIds = messageDictationIds({
    [MESSAGE_DICTATIONS_METADATA_KEY]: input.dictationRecordingIds ?? [],
  });
  const turnMetadata = {
    ...(siteOrigin ? { [SITE_ORIGIN_METADATA_KEY]: siteOrigin } : {}),
    ...(timeZone ? { [MESSAGE_TIME_ZONE_METADATA_KEY]: timeZone } : {}),
    ...(dictationRecordingIds.length > 0
      ? { [MESSAGE_DICTATIONS_METADATA_KEY]: dictationRecordingIds }
      : {}),
    ...(input.connectionAccountGaps?.length
      ? { connectionAccountGaps: input.connectionAccountGaps.slice(0, 32) }
      : {}),
  };
  // Reject an explicit per-message model the host does not expose; an omitted
  // model inherits the session's model downstream (always a configured id).
  assertConfiguredModel(settings, requestedModel);
  const sessionForModelGate = await getSessionModelGate(db, workspaceId, sessionId);
  if (!sessionForModelGate) throw new Error(`Session not found: ${sessionId}`);
  // Acceptance already froze this policy before resource/credential validation.
  // A different turn starting meanwhile must not change the model we gate here.
  const effectiveModelForGate =
    input.turnExecutionPolicy?.productModelId ?? requestedModel ?? sessionForModelGate.model;
  const freshWorkspaceCustomModel =
    requestedModel !== null &&
    isWorkspaceCustomModelId(settings, requestedModel) &&
    requestedModel !== sessionForModelGate.model
      ? requestedModel
      : null;
  await assertWorkspaceModelPolicyAllows(db, settings, workspaceId, effectiveModelForGate);
  const operationKey = input.clientEventId ?? crypto.randomUUID();
  let result;
  try {
    result = await runIdempotentPersistenceTransaction(
      {
        stage: "session.prompt.submit",
        eventTypes: ["user.message", "turn.queued", "session.status.changed"],
        maxAttempts: 3,
      },
      async () =>
        await withWorkspaceSubjectSessionActivityRls(
          db,
          workspaceId,
          input.actor ?? accountId,
          (scoped) =>
            submitHumanPromptInTransaction(scoped, {
              accountId,
              workspaceId,
              sessionId,
              subjectId: input.actor ?? accountId,
              ...(input.actorLabel ? { subjectLabel: input.actorLabel } : {}),
              actor: input.commandActor ?? {
                type: "human",
                subjectId: input.actor ?? accountId,
              },
              operationKey,
              ...(input.boundaryRequestHash
                ? { boundaryRequestHash: input.boundaryRequestHash }
                : {}),
              delivery: input.delivery ?? "send",
              controlEtag: input.controlEtag ?? null,
              expectedDraftRevision: input.expectedDraftRevision ?? null,
              text: input.text,
              annotations: input.annotations ?? [],
              modelContext: input.modelContext ?? null,
              resources: input.resources,
              ...(input.composerDraftResources
                ? { composerDraftResources: input.composerDraftResources }
                : {}),
              model: requestedModel,
              reasoningEffort: requestedReasoningEffort,
              latencyMode: input.latencyMode ?? null,
              reasoningEffortFallback:
                input.reasoningEffortFallback ?? settings.openaiReasoningEffort,
              turnExecutionPolicy: input.turnExecutionPolicy,
              source: input.origin === "operator" ? "api" : "user",
              surface: input.surface ?? null,
              billingOrigin: input.billingOrigin ?? null,
              ...(input.recordAgentRunUsage !== undefined
                ? { recordAgentRunUsage: input.recordAgentRunUsage }
                : {}),
              personalConnectionDelegations: input.personalConnectionDelegations ?? [],
              mcpAccountBindings: input.mcpAccountBindings ?? null,
              connectionAccountIntent: input.connectionAccountIntent ?? null,
              ...(Object.keys(turnMetadata).length > 0 ? { turnMetadata } : {}),

              ...(input.captureTurnAuthority
                ? { captureTurnAuthority: input.captureTurnAuthority }
                : {}),
              ...(input.personalResourceAttachment
                ? {
                    personalResourceAttachment: input.personalResourceAttachment,
                  }
                : {}),
              mcpCredentialUpdates: input.mcpCredentialUpdates ?? [],
              ...(freshWorkspaceCustomModel
                ? {
                    beforeFreshPromptCommit: async (
                      tx: Database,
                      { claudeProviderAccountAuthoritySnapshot, claudeAcceptedSource },
                    ): Promise<void> => {
                      const reference = workspaceCustomModelReference(
                        settings,
                        freshWorkspaceCustomModel,
                      );
                      if (!reference) {
                        throw new Error("workspace custom model reference disappeared");
                      }
                      const active = await lockActiveCustomModelForAdmission(tx, {
                        accountId,
                        workspaceId,
                        reference,
                        claudeAuthority: {
                          authoritySnapshot: claudeProviderAccountAuthoritySnapshot,
                          ...(claudeAcceptedSource ? { acceptedSource: claudeAcceptedSource } : {}),
                        },
                      });
                      if (!active) {
                        throw modelUnavailableHttpException(freshWorkspaceCustomModel);
                      }
                    },
                  }
                : {}),
              controlLockTimeoutMs: workspaceControlRequestLockTimeoutMs(),
            }),
          undefined,
          "shared",
          // Linked-actor capture reauthorizes under the organization-membership
          // lock; take it before the tenancy fence and the canonical prefix.
          input.organizationMembershipFence ?? (input.captureTurnAuthority ? "exclusive" : false),
        ),
    );
  } catch (error) {
    if (error instanceof WorkspaceControlBusyError) {
      // Bounded control-prefix wait expired before any write; the request may
      // be retried. The API layer renders the retryable 503 envelope.
      throw error;
    }
    if (error instanceof PersonalResourceAttachmentAcceptanceError) {
      throw new HTTPException(
        error.kind === "invalid" ? 422 : error.kind === "forbidden" ? 403 : 409,
        { message: error.message, cause: error },
      );
    }
    if (error instanceof SessionRepositoryRemovedError) throw repositoryRemovedHttpError(error);
    if (
      error instanceof QueueCommandConflictError ||
      error instanceof SessionControlConflictError
    ) {
      throw new HTTPException(409, { message: error.message });
    }
    if (error instanceof Error && error.message.includes("cancelled")) {
      throw new HTTPException(409, { message: error.message });
    }
    if (error instanceof Error && error.message.startsWith("Unknown session MCP server")) {
      throw new HTTPException(422, { message: error.message });
    }
    throw error;
  }
  return finalizePostUserMessageTurn(input, result);
}
