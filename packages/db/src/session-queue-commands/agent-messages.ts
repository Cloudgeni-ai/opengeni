import type { SessionSystemUpdatePayload } from "@opengeni/contracts";
import { and, eq } from "drizzle-orm";
import * as schema from "../schema";
import {
  receiverSubscriptionAuthorityInTransaction,
  receiverSubscriptionAuthorityV2InTransaction,
} from "../accepted-subscription-authority";
import { ArchivedSessionImportError } from "../archived-session-imports";
import type { Database, SessionActivityDatabase } from "../database";
import { withLosslessContentWriteVersion } from "../lossless-json";
import { sessionMachineOwnerSubject } from "../machine-owner-wait";
import { SessionArchivedError } from "../session-archive-errors";
import {
  AgentCommandAuthorityError,
  assertAgentCommandAuthorityInTransaction,
} from "../session-control/agent-authority";
import { type SessionCommandActor, type SessionCommandReceiptRow } from "../session-control/types";
import { SessionControlInvariantError } from "../session-control/errors";
import { autoResumeSessionBranchInTransaction } from "../session-control/session-mutation";
import {
  canonicalSessionCommandHash,
  reserveSessionCommandReceipt,
  updateSessionCommandReceiptResult,
} from "../session-control/command-receipts";
import { evaluateSessionControl } from "../session-control/effective-control";
import { lockSessionEventWriteRows, type SequencedSessionRow } from "../session-control/write-lock";
import { lockWorkspaceInferenceControl } from "../session-control/workspace-lock";
import { lockWorkspaceInferenceControlForAdmission } from "../session-control/admission-lock";
import {
  registerInternalUpdateWakeInTransaction,
  registerSessionWorkflowWakeInTransaction,
} from "../session-control/wakes";
import { withBoundSessionEventPayloads } from "../session-event-write-bounds";
import { autoResumeGoalPausedByCapInTransaction } from "../session-goal-pacing";
import { sessionRealtimeIsActiveInTransaction } from "../session-realtime-state";
import { copySubscriptionAuthorityCompatInTransaction } from "../subscription-core-acceptance-authority";
import { contextWithLimitedCredential, frozenInitiatorForCommandActor } from "../turn-initiator";
import {
  personalConnectionDelegationsForAgentActor,
  subscriptionCausalHumanForAgentActor,
} from "./actor-delegations";
import { QueueCommandConflictError } from "./errors";
import {
  lockSession,
  steerDeferralFacts,
  steerSupersessionIsDeferred,
  supersedeSessionCurrentDirectionInTransaction,
} from "./steer-supersession";
import { causalHuman } from "./submit-prompt";
import type { SessionEventInsertWithPayload } from "./types";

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

export type AgentMessageAuthority = Pick<
  typeof schema.sessionSystemUpdates.$inferInsert,
  | "lineage"
  | "personalConnectionDelegations"
  | "mcpAccountBindings"
  | "xaiProviderAccountAuthoritySnapshot"
  | "claudeProviderAccountAuthoritySnapshot"
  | "subscriptionAuthority"
>;

/**
 * Whom a message to this chat runs for, and with which accounts: those of the
 * turn that wrote it. Without an actor it speaks for nobody. Call it with the
 * receiving chat locked.
 */
export async function agentMessageAuthorityInTransaction(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    targetSessionId: string;
    actor: Extract<SessionCommandActor, { type: "agent_attempt" }> | null;
  },
): Promise<AgentMessageAuthority> {
  const { actor, workspaceId } = input;
  const connections = actor
    ? await personalConnectionDelegationsForAgentActor(db, workspaceId, actor)
    : null;
  const human = actor ? await subscriptionCausalHumanForAgentActor(db, workspaceId, actor) : null;
  const initiator = actor ? await frozenInitiatorForCommandActor(db, workspaceId, actor) : null;
  // The pool belongs to the receiving session's accepted work, not the sender.
  const receiver = { workspaceId, sessionId: input.targetSessionId, causalHumanSubjectId: human };
  const pools = await receiverSubscriptionAuthorityInTransaction(db, receiver);
  return {
    lineage: {
      ...(actor
        ? {
            callerSessionId: actor.sessionId,
            callerTurnId: actor.turnId,
            callerAttemptId: actor.attemptId,
            callerExecutionGeneration: actor.executionGeneration,
          }
        : {}),
      ...(initiator?.context.credentialRestriction === "developer_setup"
        ? { credentialRestriction: "developer_setup" }
        : {}),
      ...contextWithLimitedCredential({}, [initiator?.context]),
      ...(connections?.connectionAuthoritySubjectId
        ? { connectionAuthoritySubjectId: connections.connectionAuthoritySubjectId }
        : {}),
      ...(human ? { xaiAuthoritySubjectId: human, claudeAuthoritySubjectId: human } : {}),
    },
    personalConnectionDelegations: connections?.delegations ?? [],
    mcpAccountBindings: connections?.mcpAccountBindings ?? null,
    xaiProviderAccountAuthoritySnapshot: pools.xai.snapshot,
    claudeProviderAccountAuthoritySnapshot: pools.claude.snapshot,
    // Codex v2 (M3 PR 3b): the same receiving source, copied (EP-T14).
    subscriptionAuthority: await receiverSubscriptionAuthorityV2InTransaction(db, {
      accountId: input.accountId,
      ...receiver,
    }),
  };
}

/**
 * Writes one pending message for a chat. The caller announces it. The database
 * stores it as `cancelled` when a private chat may not take it in.
 */
export async function insertAgentMessageInTransaction(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    targetSessionId: string;
    sourceId: string;
    dedupeKey: string;
    summary: string;
    payload: Extract<SessionSystemUpdatePayload, { type: "agent_message" }>;
    authority: AgentMessageAuthority;
  },
): Promise<{ id: string; state: string }> {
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
            sourceId: input.sourceId,
            dedupeKey: input.dedupeKey,
            summary: input.summary,
            payload: input.payload,
            ...input.authority,
            state: "pending",
          },
          "summary",
          "summaryCodecVersion",
        ),
        "payload",
        "payloadCodecVersion",
      ),
    )
    .returning({
      id: schema.sessionSystemUpdates.id,
      state: schema.sessionSystemUpdates.state,
    });
  if (!update) throw new SessionControlInvariantError("Agent message was not inserted");
  await copySubscriptionAuthorityCompatInTransaction(db, [
    { kind: "session_system_update", workspaceId: input.workspaceId, id: update.id },
  ]);
  return update;
}

/** Tells a locked chat of new pending messages, and wakes it if it can start a turn now. */
export async function announceAgentMessagesInTransaction(
  db: SessionActivityDatabase,
  input: {
    session: SequencedSessionRow;
    updates: [{ id: string; sourceId: string }, ...{ id: string; sourceId: string }[]];
    /** Neither the chat nor anything above it is paused. */
    active: boolean;
  },
): Promise<{
  eventIds: string[];
  wake: { wakeRevision: number } | null;
  workflowId: string;
}> {
  const { session, updates } = input;
  const { accountId, workspaceId } = session;
  const scope = { accountId, workspaceId, sessionId: session.id };
  const realtimeActive = await sessionRealtimeIsActiveInTransaction(db, workspaceId, session.id);
  const now = new Date();
  // An Agent message is external input for the target's goal. A goal paused
  // only by its continuation ceiling (`max_auto_continuations`, pacing rather
  // than intent) resumes in this same commit; any other pause stays. Goal row
  // FOR UPDATE follows the session lock above, the goal tools' order.
  const goalAutoResumed = await autoResumeGoalPausedByCapInTransaction(db, {
    workspaceId,
    sessionId: session.id,
    cause: { kind: "agent_message", updateId: updates[0].id },
    now,
  });
  const eventValues: SessionEventInsertWithPayload[] = [
    ...updates.map(({ id, sourceId }, index) => ({
      ...scope,
      sequence: session.lastSequence + 1 + index,
      type: "system.update.pending" as const,
      payload: { updateId: id, kind: "agent_message", sourceSessionId: sourceId },
      occurredAt: now,
    })),
    ...(goalAutoResumed
      ? [
          {
            ...scope,
            sequence: session.lastSequence + 1 + updates.length,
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
  const workflowId = session.temporalWorkflowId ?? `session-${session.id}`;
  const runnable =
    !session.admissionBlock && !realtimeActive && session.activeTurnId === null && input.active;
  const wake = runnable
    ? await registerInternalUpdateWakeInTransaction(db, {
        ...scope,
        temporalWorkflowId: workflowId,
      })
    : null;
  await db
    .update(schema.sessions)
    .set({ ...(runnable ? { status: "queued" as const } : {}), updatedAt: now })
    .where(eq(schema.sessions.id, session.id));
  return { eventIds: insertedEvents.map((event) => event.id), wake, workflowId };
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
  const authority = await agentMessageAuthorityInTransaction(db, input);
  const effective = await evaluateSessionControl(db, input.workspaceId, input.targetSessionId, {
    workspaceControl,
  });
  const { id: updateId } = await insertAgentMessageInTransaction(db, {
    ...input,
    sourceId: input.actor.sessionId,
    dedupeKey: `agent-message:${reserved.receipt.id}`,
    summary: input.text,
    payload: { type: "agent_message", text: input.text, operationId: reserved.receipt.id },
    authority,
  });
  const { eventIds, wake, workflowId } = await announceAgentMessagesInTransaction(db, {
    session,
    updates: [{ id: updateId, sourceId: input.actor.sessionId }],
    active: effective.state === "active",
  });
  // Queue: an idle target wakes for this message; a busy one reads it with
  // the next turn it claims, never inside the turn already running.
  const readAt: AgentMessageReadAt = wake
    ? "starts_next_turn"
    : effective.state === "paused"
      ? "after_resume"
      : session.activeTurnId !== null && session.status !== "waiting_capacity"
        ? "after_current_turn"
        : "when_next_turn_starts";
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
      updateId,
      eventIds,
      wakeRevision: wake?.wakeRevision ?? null,
      workflowId,
      effectiveState: effective.state,
      readAt,
    },
  });
  return {
    receipt,
    updateId,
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
              ...contextWithLimitedCredential({}, [sourceInitiator.context]),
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
