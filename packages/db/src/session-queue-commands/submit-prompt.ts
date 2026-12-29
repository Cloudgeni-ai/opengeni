import {
  type BillingOrigin,
  ClaudeProviderAccountAuthoritySnapshotV1,
  type ConnectionAccountIntent,
  DraftTimelineAnnotations,
  type LatencyMode,
  MESSAGE_TIME_ZONE_METADATA_KEY,
  type McpConnectionAccountBinding,
  type McpPersonalConnectionDelegation,
  type PersonalResourceAttachmentIntent,
  type ReasoningEffort,
  ResourceRef,
  type SessionPromptRouting,
  type SessionTurnSurface,
  type TimelineAnnotation,
  TimelineAnnotations,
  type TurnExecutionPolicyV1,
  WORKSPACE_CLAUDE_PROVIDER_ACCOUNT_AUTHORITY_SNAPSHOT_V1,
  WORKSPACE_XAI_PROVIDER_ACCOUNT_AUTHORITY_SNAPSHOT_V1,
  XaiProviderAccountAuthoritySnapshotV1,
  mergeResourceRefs,
  metadataWithTurnExecutionPolicyV1,
  parseSessionRemovedRepositories,
  renderTimelineAnnotationsForModel,
  sessionTurnSurfaceOrNull,
  turnExecutionPolicyAuditMetadata,
} from "@opengeni/contracts";
import { and, eq, sql } from "drizzle-orm";
import * as schema from "../schema";
import {
  receiverSubscriptionAuthorityInTransaction,
  receiverSubscriptionAuthorityV2InTransaction,
  sharedPoolSubscriptionAuthoritySnapshotsInTransaction,
} from "../accepted-subscription-authority";
import { ArchivedSessionImportError } from "../archived-session-imports";
import {
  type Database,
  type SessionActivityDatabase,
  setSubjectRlsContext,
  withSessionRlsActorContext,
} from "../database";
import { withoutLapsedWorkspaceAccountBindings } from "../lapsed-workspace-account-bindings";
import { withLosslessContentWriteVersion } from "../lossless-json";
import { runnableQueuedTurnExists, sessionMachineOwnerSubject } from "../machine-owner-wait";
import {
  parseAcceptedMcpAccountBindings,
  parseConnectionAccountIntent,
} from "../mcp-account-bindings";
import { assertActiveManagedHumanOrganizationMembership } from "../organization-membership-lifecycle";
import { SessionArchivedError } from "../session-archive-errors";
import { type SessionCommandActor } from "../session-control/types";
import {
  SessionControlConflictError,
  SessionControlInvariantError,
} from "../session-control/errors";
import { autoResumeSessionBranchInTransaction } from "../session-control/session-mutation";
import {
  canonicalSessionCommandHash,
  reserveSessionCommandReceipt,
  reserveSessionPromptCommandReceipt,
  updateSessionCommandReceiptResult,
} from "../session-control/command-receipts";
import { evaluateSessionControl } from "../session-control/effective-control";
import { lockSessionEventWriteRows } from "../session-control/write-lock";
import { lockWorkspaceInferenceControlForAdmission } from "../session-control/admission-lock";
import { registerSessionWorkflowWakeInTransaction } from "../session-control/wakes";
import { withBoundSessionEventPayloads } from "../session-event-write-bounds";
import { withEffectiveSessionPolicy } from "../session-execution-policy";
import { acceptSessionFileAttachments } from "../session-file-attachments";
import { autoResumeGoalPausedByCapInTransaction } from "../session-goal-pacing";
import { notifyActorDraftChanged } from "../session-list-notifications";
import {
  mirrorSessionRealtimeContextInTransaction,
  renderRealtimeHumanInputContext,
} from "../session-realtime-mirror";
import { admitRequestedRepositories } from "../session-resource-removal";
import { insertSessionTurn } from "../session-turn-creation";
import { lockSiteRuntimeAdmission } from "../site-runtime-admission";
import {
  coreSubscriptionAuthorityV2ForAcceptanceInTransaction,
  subscriptionAuthorityV2OrEmpty,
} from "../subscription-core-acceptance-authority";
import {
  TURN_ADDITION_DELIVERY,
  TURN_ADDITION_TARGET_METADATA_KEY,
  turnAdditionTargetInTransaction,
} from "../turn-additions";
import {
  type FrozenTurnInitiator,
  contextForResubmission,
  frozenInitiatorForCommandActor,
  initiatorFromStorage,
  sameTurnSender,
  usageInitiatorColumns,
} from "../turn-initiator";
import { acceptTurnPersonalResourceAttachmentInTransaction } from "../user-resource-authority";
import {
  getComposerDraftInTransaction,
  withCanonicalResourceMountPaths,
  withEffectiveComposerDraftPolicy,
} from "./composer-draft";
import { QueueCommandConflictError, assertPersonalSessionInitiator } from "./errors";
import { loadQueuedTurns, normalizeQueuePositions, steerStartingTurnOrder } from "./queue-order";
import {
  steerDeferralFacts,
  steerQueueOrder,
  steerSupersessionIsDeferred,
  supersedeSessionCurrentDirectionInTransaction,
} from "./steer-supersession";
import {
  type HumanPromptDelivery,
  type SubmitHumanPromptResult,
  humanPromptCommandAction,
  loadSubmittedHumanPromptReplay,
  mapSubmittedPromptEvent,
  mapSubmittedPromptTurn,
} from "./submitted-prompt";
import type { QueuedTurnRow, SessionEventInsertWithPayload } from "./types";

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
export function causalHuman(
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
      context: contextForResubmission(sourceTurn.initiatorContext ?? {}, input.actor),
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
        ...usageInitiatorColumns(frozenInitiator),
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
