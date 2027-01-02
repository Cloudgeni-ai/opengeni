import {
  type ChildRequiresActionRespondedByKind,
  McpElicitationApprovalRequest,
  McpElicitationContent,
  type SessionEvent,
  type SessionStatus,
  type SessionTurnStatus,
  type ToolReviewEdits,
  approvalIdentifier,
  resolveMcpElicitationContent,
} from "@opengeni/contracts";
import { and, desc, eq, sql } from "drizzle-orm";
import * as schema from "../schema";
import { InteractionResourceStateError } from "../browser-auth/operations";
import { resolveInteractionInterventionInTransaction } from "../browser-auth/interventions";
import { UUID_PATTERN } from "../column-values";
import {
  boundedConnectorActionText,
  insertConnectorActionAudit,
} from "../connections/connector-actions";
import {
  approvalEditsDigest,
  approvedActionEditsInTransaction,
} from "../connections/connector-action-edits";
import { type Database, withSessionActivityRlsContext } from "../database";
import { workspaceHasDecisionCardsTx } from "../decision-cards/read";
import { isGitHubGatewayApprovalId } from "../github-gateway";
import { fromPostgresLosslessJson, withLosslessContentWriteVersion } from "../lossless-json";
import {
  SessionApprovalForbiddenError,
  pendingApprovalAccountOwner,
} from "../personal-connection-approval";
import {
  grantSessionWorkspaceAccessInTransaction,
  lockSessionAccessAllowance,
} from "../session-admin-access";
import { lockSessionEventWriteRows } from "../session-control/write-lock";
import {
  mirrorSessionRealtimeContextInTransaction,
  renderRealtimeToolApprovalResponseContext,
} from "../session-realtime-mirror";
import { markTurnLimitedInTransaction } from "../turn-initiator";
import {
  approvalDecisionRound,
  latestApprovalDecisionForRound,
  pendingApprovalRound,
} from "./approval-decisions";
import { enqueueChildRequiresActionResolvedOutboxTx, sessionIdsWithParentTx } from "./child-outbox";
import { decideConnectorActionWait } from "./connector-action-waits";
import { mapEvent } from "./event-rows";
import {
  type UpdateSessionMcpServerCredentialsInput,
  applySessionResponseMcpCredentialUpdatesInTransaction,
} from "./mcp-servers";
import { sessionEventPayloadRecord } from "./turn-metadata";
import { isTerminalSessionTurnStatus } from "./turn-settlement";
import { enqueueSessionWorkflowWakeInTransaction } from "./workflow-wakes";

export type AcceptSessionApprovalDecisionResult =
  | {
      action: "accepted";
      event: SessionEvent;
      events: SessionEvent[];
      workflowWakeRevision: number;
    }
  | {
      action: "conflict";
      sessionStatus: SessionStatus;
      reason: SessionApprovalConflictReason;
      /** What the person reads: why this decision cannot be taken. */
      message: string;
    };

/**
 * Why a decision was refused. A decision for an approval that is still
 * undecided is never refused merely because the session is resuming from a
 * sibling decision of the same pause.
 */
export type SessionApprovalConflictReason =
  | "already_decided"
  | "already_finished"
  | "turn_ended"
  | "not_pending";

function approvalConflict(
  sessionStatus: SessionStatus,
  reason: SessionApprovalConflictReason,
  decided?: unknown,
): Extract<AcceptSessionApprovalDecisionResult, { action: "conflict" }> {
  const message =
    reason === "already_decided"
      ? decided === "reject"
        ? "This action was already declined."
        : "This action was already approved."
      : reason === "already_finished"
        ? "This action already finished."
        : reason === "turn_ended"
          ? "This approval closed: the agent's turn ended before it was decided."
          : "This approval is no longer waiting for a decision.";
  return { action: "conflict", sessionStatus, reason, message };
}

/** The answer to an approval's MCP server questions does not fit their forms. */
export class SessionApprovalAnswerError extends Error {
  override readonly name = "SessionApprovalAnswerError";
}

/** Full access in the workspace would not have let this action run, so it isn't given with it. */
export class SessionApprovalAccessError extends Error {
  override readonly name = "SessionApprovalAccessError";
}

/** Whether the worker marked this action as one that full access in the workspace covers. */
function coveredByWorkspaceAccess(pending: unknown): boolean {
  return (
    pending !== null &&
    typeof pending === "object" &&
    (pending as { coveredByWorkspaceAccess?: unknown }).coveredByWorkspaceAccess === true
  );
}

/**
 * The decision payload to record for one pending approval. An approval with
 * MCP server questions records the complete answer (the forms' defaults plus
 * what the person entered), checked against each form; a rejection carries no
 * answer. Approving must name the question's round: the server can ask again
 * under the same approval id, so an approval sent for an earlier question, or
 * from a surface that never showed this one, must not answer it. A rejection
 * needs no round; declining is always safe to deliver. `content` or a round
 * for an approval without questions is refused.
 */
function approvalDecisionPayloadWithAnswer(
  pending: unknown,
  payload: Record<string, unknown>,
): Record<string, unknown> {
  const elicitation =
    pending && typeof pending === "object"
      ? (pending as { elicitation?: unknown }).elicitation
      : undefined;
  const { content, elicitationRound, ...withoutAnswer } = payload;
  if (elicitation === undefined) {
    if (content !== undefined || elicitationRound !== undefined) {
      throw new SessionApprovalAnswerError("This approval has no questions to answer");
    }
    return payload;
  }
  const request = McpElicitationApprovalRequest.parse(elicitation);
  // A rejection needs no round from the client, but records the round it
  // declined so a later question under the same call id is never taken as
  // already declined.
  if (payload.decision !== "approve") return { ...withoutAnswer, elicitationRound: request.round };
  if (elicitationRound !== request.round) {
    throw new SessionApprovalAnswerError(
      elicitationRound === undefined
        ? `${request.server} asked a question about this call; answer it with elicitationRound ${request.round}`
        : `${request.server} has asked a newer question about this call; answer that one`,
    );
  }
  const given = content === undefined ? undefined : McpElicitationContent.safeParse(content);
  if (given && !given.success) {
    throw new SessionApprovalAnswerError("The answer is not a set of form values");
  }
  const resolution = resolveMcpElicitationContent(request, given?.data);
  if (!resolution.ok) throw new SessionApprovalAnswerError(resolution.problem);
  return { ...withoutAnswer, elicitationRound: request.round, content: resolution.content };
}

/**
 * Accept one decision for an approval still open in the live turn's latest
 * pause, whether the session waits or is resuming from a sibling decision.
 * The same decision again is idempotent; a different one is refused as
 * already decided. The session and active turn are locked with the append so
 * concurrent Pause, Steer, and duplicate decisions stay serialized with the
 * worker's settlement.
 */
export async function acceptSessionApprovalDecision(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    subjectId: string;
    payload: Record<string, unknown>;
    /**
     * The person's own version of the action. Stored with the action in this
     * transaction; the decision event keeps only its digest.
     */
    edits?: ToolReviewEdits;
    /** Validated/encrypted by the API; never copied into the decision event. */
    mcpCredentialUpdates?: UpdateSessionMcpServerCredentialsInput[];
    /** Bounded decider kind for the parent's resolution notice; `human` when omitted. */
    respondedByKind?: ChildRequiresActionRespondedByKind;
    /** The decision was sent with a limited credential, so the rest of the turn keeps its limit. */
    limitedCredential?: boolean;
    /**
     * The decider is signed in where an app-action change may be confirmed:
     * the app itself, or an embed the deployment opted in; never a key, chat
     * integration or other token carrying their identity. Only such a
     * decision confirms an app-action change.
     */
    decidedBySignedInPerson?: boolean;
    /**
     * The words in the decision are the person's own. Never for a personal
     * key or connected agent, also where it may decide for them.
     */
    saidBySignedInPerson?: boolean;
    /**
     * Give the session full access in its workspace with this yes, as
     * `subjectId`: both are recorded, or neither. When it can't be given, this
     * throws what giving it throws. The same `clientEventId` again only returns
     * what was recorded, so access turned off since stays off.
     */
    givesWorkspaceAccess?: boolean;
    clientEventId?: string | null;
    interactionIntervention?: {
      interventionId: string;
      operationId: string;
      expectedVersion: number;
      outcome: "completed" | "dismissed";
    };
  },
): Promise<AcceptSessionApprovalDecisionResult> {
  // Defense in depth for internal callers: this field is ingress-only even
  // when a caller accidentally passes the complete public request payload.
  const {
    mcpCredentialUpdates: _writeOnlyCredentials,
    edits: _storedWithTheAction,
    editsDigest: _derivedHere,
    messageBy: _saidByTheServer,
    ...requestedPayload
  } = input.payload;
  const edits = input.edits;
  const editsDigest = edits ? approvalEditsDigest(edits) : undefined;
  let payload: Record<string, unknown> = {
    ...requestedPayload,
    ...(editsDigest ? { editsDigest } : {}),
  };
  // An email that waits without its turn is decided on its own.
  const { approvalId: waitingId, decision } = requestedPayload;
  if (typeof waitingId === "string" && (decision === "approve" || decision === "reject")) {
    const detached = await decideConnectorActionWait(db, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      approvalId: waitingId,
      subjectId: input.subjectId,
      decision,
      ...(typeof requestedPayload.message === "string"
        ? { message: requestedPayload.message }
        : {}),
      ...(requestedPayload.shownFacts !== undefined
        ? { shownFacts: requestedPayload.shownFacts }
        : {}),
      ...(edits ? { edits } : {}),
      ...(input.respondedByKind ? { respondedByKind: input.respondedByKind } : {}),
      ...(input.decidedBySignedInPerson !== undefined
        ? { decidedBySignedInPerson: input.decidedBySignedInPerson }
        : {}),
      ...(input.saidBySignedInPerson !== undefined
        ? { saidBySignedInPerson: input.saidBySignedInPerson }
        : {}),
      clientEventId: input.clientEventId ?? null,
      ...(input.limitedCredential ? { limitedCredential: true } : {}),
      refuse: () => {
        if (edits && decision !== "approve") {
          throw new SessionApprovalAnswerError("Only an approval can change the action");
        }
        if (
          requestedPayload.content !== undefined ||
          requestedPayload.elicitationRound !== undefined
        ) {
          throw new SessionApprovalAnswerError("This approval has no questions to answer");
        }
        if (input.givesWorkspaceAccess) {
          throw new SessionApprovalAccessError(
            "Full access in this workspace doesn't cover this action",
          );
        }
      },
    });
    if (detached?.action === "accepted") return detached;
    if (detached) {
      return approvalConflict(detached.sessionStatus, detached.reason, detached.decided);
    }
  }
  return await withSessionActivityRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) =>
      await scopedDb.transaction(async (tx) => {
        if (input.givesWorkspaceAccess) {
          await lockSessionAccessAllowance(tx as unknown as Database, input.accountId);
        }
        const giveWorkspaceAccess = async (pending: unknown) => {
          if (!input.givesWorkspaceAccess) return;
          // Undefined once the approved action has left the pause: nothing to check it against.
          if (
            payload.decision !== "approve" ||
            (pending !== undefined && !coveredByWorkspaceAccess(pending))
          ) {
            throw new SessionApprovalAccessError(
              "Full access in this workspace doesn't cover this action",
            );
          }
          await grantSessionWorkspaceAccessInTransaction(tx as unknown as Database, {
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            sessionId: input.sessionId,
            actorSubjectId: input.subjectId,
          });
        };
        const sessionIds = await sessionIdsWithParentTx(
          tx as unknown as Database,
          input.workspaceId,
          input.sessionId,
        );
        const locks = await lockSessionEventWriteRows(tx as unknown as Database, {
          workspaceId: input.workspaceId,
          controlLock: "none",
          sessionIds,
        });
        const session = locks.sessions.find((row) => row.id === input.sessionId);
        if (!session) throw new Error(`Session not found: ${input.sessionId}`);
        if (input.clientEventId) {
          const [existing] = await tx
            .select()
            .from(schema.sessionEvents)
            .where(
              and(
                eq(schema.sessionEvents.workspaceId, input.workspaceId),
                eq(schema.sessionEvents.sessionId, input.sessionId),
                eq(schema.sessionEvents.clientEventId, input.clientEventId),
              ),
            )
            .limit(1);
          if (existing) {
            const existingPayload = sessionEventPayloadRecord(
              existing.payload,
              existing.payloadCodecVersion,
            );
            if (
              existing.type !== "user.approvalDecision" ||
              existingPayload.approvalId !== payload.approvalId ||
              existingPayload.decision !== payload.decision ||
              existingPayload.editsDigest !== editsDigest
            ) {
              throw new Error("clientEventId belongs to a different approval decision");
            }
            const workflowWakeRevision = await enqueueSessionWorkflowWakeInTransaction(
              tx as unknown as Database,
              {
                accountId: session.accountId,
                workspaceId: input.workspaceId,
                sessionId: session.id,
                temporalWorkflowId: session.temporalWorkflowId ?? `session-${session.id}`,
                reason: "approval_decision",
              },
            );
            return {
              action: "accepted",
              event: mapEvent(existing),
              events: [],
              workflowWakeRevision,
            } as const;
          }
        }
        const [turnPreview] = session.activeTurnId
          ? await tx
              .select()
              .from(schema.sessionTurns)
              .where(
                and(
                  eq(schema.sessionTurns.workspaceId, input.workspaceId),
                  eq(schema.sessionTurns.sessionId, input.sessionId),
                  eq(schema.sessionTurns.id, session.activeTurnId),
                ),
              )
              .limit(1)
          : [];
        const turn = turnPreview
          ? (
              await lockSessionEventWriteRows(tx as unknown as Database, {
                workspaceId: input.workspaceId,
                controlLock: "already_locked",
                workspaceLock: "already_locked",
                turnIds: [turnPreview.id],
              })
            ).turns[0]
          : undefined;
        if (turnPreview && !turn) {
          throw new Error(`Active turn disappeared: ${turnPreview.id}`);
        }
        const sessionStatus = session.status as SessionStatus;
        const approvalId = payload.approvalId;
        if (typeof approvalId !== "string") {
          return approvalConflict(sessionStatus, "not_pending");
        }
        // Every approval of the turn's latest pause stays decidable until its
        // call settles, also while the turn resumes from a sibling decision:
        // a pause's decisions are applied together, and one recorded while
        // the turn resumes is applied by the next resume.
        const liveTurn =
          turn &&
          session.activeTurnId === turn.id &&
          !isTerminalSessionTurnStatus(turn.status as SessionTurnStatus)
            ? turn
            : undefined;
        const [runState] = liveTurn
          ? await tx
              .select({
                turnId: schema.agentRunStates.turnId,
                pendingApprovals: schema.agentRunStates.pendingApprovals,
                pendingApprovalsCodecVersion: schema.agentRunStates.pendingApprovalsCodecVersion,
              })
              .from(schema.agentRunStates)
              .where(
                and(
                  eq(schema.agentRunStates.workspaceId, input.workspaceId),
                  eq(schema.agentRunStates.sessionId, input.sessionId),
                  eq(schema.agentRunStates.turnId, liveTurn.id),
                ),
              )
              .orderBy(desc(schema.agentRunStates.stateVersion))
              .limit(1)
          : [];
        const pendingApproval = runState
          ? fromPostgresLosslessJson(
              runState.pendingApprovals,
              runState.pendingApprovalsCodecVersion,
            ).find((pending) => approvalIdentifier(pending) === approvalId)
          : undefined;
        const [pendingCall] =
          liveTurn && pendingApproval !== undefined
            ? await tx
                .select({
                  interruptionKind: schema.sessionPendingToolCalls.interruptionKind,
                  hasResult: sql<boolean>`${schema.sessionPendingToolCalls.resultItem} is not null`,
                })
                .from(schema.sessionPendingToolCalls)
                .where(
                  and(
                    eq(schema.sessionPendingToolCalls.workspaceId, input.workspaceId),
                    eq(schema.sessionPendingToolCalls.turnId, liveTurn.id),
                    eq(schema.sessionPendingToolCalls.callId, approvalId),
                  ),
                )
                .limit(1)
            : [];
        const callSettled = pendingCall?.hasResult === true;
        const waiting =
          sessionStatus === "requires_action" && liveTurn?.status === "requires_action";
        // The same decision again (a double click, a retry after a lost
        // response) is the decision already recorded: accepted, nothing new.
        const round =
          pendingApproval !== undefined
            ? pendingApprovalRound(pendingApproval)
            : approvalDecisionRound(payload);
        const prior = await latestApprovalDecisionForRound(tx as unknown as Database, {
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          approvalId,
          round,
          ...(liveTurn ? { turnId: liveTurn.id } : {}),
        });
        if (prior) {
          // A decision the waiting pause should already have applied, for a
          // call that is still open, was lost (a worker from before this
          // change resumed only its own trigger): take the new one instead.
          const [trigger] =
            waiting && liveTurn && pendingCall && !callSettled
              ? await tx
                  .select({ sequence: schema.sessionEvents.sequence })
                  .from(schema.sessionEvents)
                  .where(
                    and(
                      eq(schema.sessionEvents.workspaceId, input.workspaceId),
                      eq(schema.sessionEvents.sessionId, input.sessionId),
                      eq(schema.sessionEvents.id, liveTurn.triggerEventId),
                    ),
                  )
                  .limit(1)
              : [];
          const lost = trigger !== undefined && prior.event.sequence <= trigger.sequence;
          if (!lost) {
            // A repeat that carries credentials to store is a different
            // response: the recorded one already decided, so refuse it
            // rather than report its credentials as stored.
            if (
              prior.payload.decision !== payload.decision ||
              // Another version than the approved one is not what will run.
              prior.payload.editsDigest !== editsDigest ||
              (input.mcpCredentialUpdates?.length ?? 0) > 0
            ) {
              return approvalConflict(sessionStatus, "already_decided", prior.payload.decision);
            }
            const workflowWakeRevision = await enqueueSessionWorkflowWakeInTransaction(
              tx as unknown as Database,
              {
                accountId: session.accountId,
                workspaceId: input.workspaceId,
                sessionId: session.id,
                temporalWorkflowId: session.temporalWorkflowId ?? `session-${session.id}`,
                reason: "approval_decision",
              },
            );
            await giveWorkspaceAccess(pendingApproval);
            return {
              action: "accepted",
              event: mapEvent(prior.event),
              events: [],
              workflowWakeRevision,
            } as const;
          }
        }
        if (!liveTurn) return approvalConflict(sessionStatus, "turn_ended");
        if (pendingApproval === undefined) return approvalConflict(sessionStatus, "not_pending");
        if (callSettled) return approvalConflict(sessionStatus, "already_finished");
        if (!waiting) {
          // Resuming: only a call the next resume can still apply. A model
          // tool's open call, or a programmatic call still waiting on review.
          const resumable =
            pendingCall !== undefined
              ? pendingCall.interruptionKind === "approval" ||
                pendingCall.interruptionKind === "interaction_intervention"
              : isGitHubGatewayApprovalId(approvalId)
                ? // A gh request held by the GitHub gateway: still undecided.
                  (
                    await tx
                      .select({ id: schema.connectorActionRequests.id })
                      .from(schema.connectorActionRequests)
                      .where(
                        and(
                          eq(schema.connectorActionRequests.workspaceId, input.workspaceId),
                          eq(schema.connectorActionRequests.sessionId, input.sessionId),
                          eq(schema.connectorActionRequests.turnId, liveTurn.id),
                          eq(schema.connectorActionRequests.approvalId, approvalId),
                          eq(schema.connectorActionRequests.status, "pending"),
                        ),
                      )
                      .limit(1)
                  ).length > 0
                : // Programmatic approval ids are operation UUIDs.
                  UUID_PATTERN.test(approvalId) &&
                  (
                    await tx
                      .select({ operationId: schema.sessionAttemptCodemodeCalls.operationId })
                      .from(schema.sessionAttemptCodemodeCalls)
                      .where(
                        and(
                          eq(schema.sessionAttemptCodemodeCalls.workspaceId, input.workspaceId),
                          eq(schema.sessionAttemptCodemodeCalls.sessionId, input.sessionId),
                          eq(schema.sessionAttemptCodemodeCalls.turnId, liveTurn.id),
                          eq(schema.sessionAttemptCodemodeCalls.operationId, approvalId),
                          eq(schema.sessionAttemptCodemodeCalls.state, "waiting_for_approval"),
                        ),
                      )
                      .limit(1)
                  ).length > 0;
          if (!resumable) return approvalConflict(sessionStatus, "not_pending");
        }
        // The call runs on the turn's frozen accounts, never the approver's:
        // approving one that runs on someone's own account is theirs alone.
        // Checked before the answer, so a non-owner always learns who decides.
        if (payload.decision === "approve") {
          const owner = await pendingApprovalAccountOwner(tx as unknown as Database, {
            workspaceId: input.workspaceId,
            sessionId: input.sessionId,
            turnId: liveTurn.id,
            approvalId,
          });
          if (owner !== null && owner.subjectId !== input.subjectId) {
            throw new SessionApprovalForbiddenError(owner);
          }
        }
        payload = approvalDecisionPayloadWithAnswer(pendingApproval, payload);
        if (edits && payload.decision !== "approve") {
          throw new SessionApprovalAnswerError("Only an approval can change the action");
        }
        const byPerson =
          input.decidedBySignedInPerson === true && (input.respondedByKind ?? "human") === "human";
        // With decision cards a person can write why not, or what to change:
        // the agent and the chat are told that the words are theirs.
        if (
          byPerson &&
          input.saidBySignedInPerson === true &&
          payload.decision === "reject" &&
          typeof payload.message === "string" &&
          payload.message.trim() &&
          (await workspaceHasDecisionCardsTx(tx as unknown as Database, input.workspaceId))
        ) {
          payload = { ...payload, messageBy: "person" };
        }
        const approvedEdits = edits
          ? await approvedActionEditsInTransaction(tx as unknown as Database, {
              workspaceId: input.workspaceId,
              sessionId: input.sessionId,
              turnId: liveTurn.id,
              approvalId,
              edits,
              byPerson,
            })
          : null;
        if (input.interactionIntervention) {
          const expectedInteractionDecision =
            input.interactionIntervention.outcome === "completed" ? "approve" : "reject";
          if (payload.decision !== expectedInteractionDecision) {
            throw new Error("Interaction outcome does not match its approval decision");
          }
          const [intervention] = await tx
            .select({
              originatingSessionId: schema.interactionInterventions.originatingSessionId,
              originatingToolCallId: schema.interactionInterventions.originatingToolCallId,
            })
            .from(schema.interactionInterventions)
            .where(
              and(
                eq(schema.interactionInterventions.workspaceId, input.workspaceId),
                eq(
                  schema.interactionInterventions.id,
                  input.interactionIntervention.interventionId,
                ),
              ),
            )
            .limit(1);
          if (
            !intervention ||
            intervention.originatingSessionId !== input.sessionId ||
            intervention.originatingToolCallId !== approvalId
          ) {
            throw new Error("Interaction intervention does not belong to this approval");
          }
          const resolved = await resolveInteractionInterventionInTransaction(
            tx as unknown as Database,
            {
              accountId: input.accountId,
              workspaceId: input.workspaceId,
              actorSubjectId: input.subjectId,
              interventionId: input.interactionIntervention.interventionId,
              operationId: input.interactionIntervention.operationId,
              expectedVersion: input.interactionIntervention.expectedVersion,
              outcome: input.interactionIntervention.outcome,
            },
          );
          if (
            (payload.decision === "approve" && resolved.intervention.status !== "completed") ||
            (payload.decision === "reject" && resolved.intervention.status === "completed")
          ) {
            // A response exactly on the deadline can discover expiration only
            // while holding the row lock. Roll the whole transaction back so
            // the session never approves a tool whose intervention expired.
            throw new InteractionResourceStateError(
              "Interaction intervention expired before this response",
            );
          }
        }
        await applySessionResponseMcpCredentialUpdatesInTransaction(
          tx as unknown as Database,
          input,
        );
        if (input.limitedCredential) {
          await markTurnLimitedInTransaction(tx as unknown as Database, liveTurn);
        }
        const [event] = await tx
          .insert(schema.sessionEvents)
          .values(
            withLosslessContentWriteVersion(
              {
                accountId: session.accountId,
                workspaceId: input.workspaceId,
                sessionId: input.sessionId,
                turnId: liveTurn.id,
                turnGeneration: liveTurn.executionGeneration,
                turnAssociation: "current",
                sequence: session.lastSequence + 1,
                type: "user.approvalDecision",
                payload,
                clientEventId: input.clientEventId ?? null,
              },
              "payload",
              "payloadCodecVersion",
            ),
          )
          .returning();
        if (!event) throw new Error("Failed to append approval decision");
        const approvalDecision = payload.decision;
        if (approvalDecision === "approve" || approvalDecision === "reject") {
          const outcome = approvalDecision === "approve" ? "approved" : "declined";
          await mirrorSessionRealtimeContextInTransaction(tx as unknown as Database, {
            accountId: session.accountId,
            workspaceId: input.workspaceId,
            sessionId: input.sessionId,
            sourceKind: "tool_approval_response",
            sourceId: event.id,
            turnId: liveTurn.id,
            channel: "speakable",
            text: renderRealtimeToolApprovalResponseContext({ approvalId, outcome }),
            payload: { approvalId, outcome, sourceEventId: event.id },
          });
          await enqueueChildRequiresActionResolvedOutboxTx(
            tx as unknown as Database,
            input.workspaceId,
            session,
            {
              turnId: liveTurn.id,
              turnGeneration: liveTurn.executionGeneration,
              requestId: null,
              approvalId,
              outcome: approvalDecision === "approve" ? "approved" : "rejected",
              respondedByKind: input.respondedByKind ?? "human",
            },
          );
        }
        if (approvalDecision === "approve" || approvalDecision === "reject") {
          const [connectorRequest] = await tx
            .update(schema.connectorActionRequests)
            .set({
              status: approvalDecision === "approve" ? "approved" : "rejected",
              ...(approvedEdits ?? {}),
              decision: approvalDecision,
              decisionBySubjectId: boundedConnectorActionText(
                input.subjectId,
                "approval actor",
                1024,
              ),
              decisionByKind: input.respondedByKind ?? "human",
              decisionBySignedInPerson: input.decidedBySignedInPerson === true,
              decisionEventId: event.id,
              decidedAt: event.occurredAt,
              updatedAt: new Date(),
            })
            .where(
              and(
                eq(schema.connectorActionRequests.workspaceId, input.workspaceId),
                eq(schema.connectorActionRequests.sessionId, input.sessionId),
                eq(schema.connectorActionRequests.turnId, liveTurn.id),
                eq(schema.connectorActionRequests.approvalId, approvalId),
                eq(schema.connectorActionRequests.status, "pending"),
              ),
            )
            .returning();
          if (connectorRequest) {
            await insertConnectorActionAudit(tx as unknown as Database, {
              row: connectorRequest,
              action: "connector.action.approval_decided",
              subjectId: input.subjectId,
              extra: {
                decision: approvalDecision,
                ...(approvedEdits
                  ? { editedFields: Object.keys(approvedEdits.approvedEdits).sort() }
                  : {}),
                ...(connectorRequest.inputRound > 0
                  ? { inputRound: connectorRequest.inputRound }
                  : {}),
              },
            });
          }
        }
        await tx
          .update(schema.sessions)
          .set({
            updatedAt: new Date(),
          })
          .where(eq(schema.sessions.id, session.id));
        const workflowWakeRevision = await enqueueSessionWorkflowWakeInTransaction(
          tx as unknown as Database,
          {
            accountId: session.accountId,
            workspaceId: input.workspaceId,
            sessionId: session.id,
            temporalWorkflowId: session.temporalWorkflowId ?? `session-${session.id}`,
            reason: "approval_decision",
          },
        );
        await giveWorkspaceAccess(pendingApproval);
        const mapped = mapEvent(event);
        return {
          action: "accepted",
          event: mapped,
          events: [mapped],
          workflowWakeRevision,
        } as const;
      }),
  );
}
