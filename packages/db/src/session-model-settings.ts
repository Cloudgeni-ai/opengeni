import { and, eq } from "drizzle-orm";
import {
  LatencyMode,
  ReasoningEffort,
  type SessionModelSettings,
  type SetSessionModelSettingsRequest,
  type TurnExecutionPolicyV1,
} from "@opengeni/contracts";
import type { SessionActivityDatabase } from "./database";
import * as schema from "./schema";
import { releaseCapacityWaitingTurnInTransaction } from "./capacity-wait-release";
import { withLosslessContentWriteVersion } from "./lossless-json";
import { withEffectiveSessionPolicy } from "./session-execution-policy";
import { assertAgentCommandAuthorityInTransaction } from "./session-control/agent-authority";
import {
  canonicalSessionCommandHash,
  reserveSessionCommandReceipt,
  updateSessionCommandReceiptResult,
} from "./session-control/command-receipts";
import { lockSessionEventWriteRows } from "./session-control/write-lock";
import {
  SessionCommandIdempotencyError,
  SessionMissingFromWorkspaceError,
} from "./session-control/errors";
import { type SessionCommandActor } from "./session-control/types";

export class SessionModelSettingsMismatchError extends Error {
  constructor(readonly current: SessionModelSettings) {
    super("The session's model settings changed before this update.");
    this.name = "SessionModelSettingsMismatchError";
  }
}

/**
 * Caller owns the RLS transaction. This never accepts a turn. With
 * `capacityRelease`, the chat's turn that is waiting for subscription
 * capacity moves onto the new model in the same commit and continues.
 */
export async function setSessionModelInTransaction(
  db: SessionActivityDatabase,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    actor: SessionCommandActor;
    operationKey: string;
    model: string;
    /** The REST request identity stays stable even if a catalog alias moves. */
    requestedModel?: string;
    reasoningEffort: ReasoningEffort;
    latencyMode?: LatencyMode;
    expected?: SetSessionModelSettingsRequest["expected"];
    /** Validate the replacement after replay and comparison, while the session is locked. */
    validate?: (settings: SessionModelSettings) => void | Promise<void>;
    /** The chat's capacity-waiting turn and its policy on the new model. */
    capacityRelease?: { turnId: string; executionPolicy: TurnExecutionPolicyV1 };
  },
) {
  const agent = input.actor.type === "agent_attempt" ? input.actor : null;
  const locks = await lockSessionEventWriteRows(db, {
    workspaceId: input.workspaceId,
    controlLock: "share",
    sessionIds: [input.sessionId, ...(agent ? [agent.sessionId] : [])],
    turnIds: [
      ...(agent ? [agent.turnId] : []),
      ...(input.capacityRelease ? [input.capacityRelease.turnId] : []),
    ],
    attemptIds: agent ? [agent.attemptId] : [],
  });
  const session = locks.sessions.find((row) => row.id === input.sessionId);
  if (!session || session.accountId !== input.accountId) {
    if (input.latencyMode !== undefined || input.expected !== undefined) {
      throw new SessionMissingFromWorkspaceError(input.sessionId);
    }
    throw new Error("Session not found");
  }
  if (agent) {
    await assertAgentCommandAuthorityInTransaction(db, {
      workspaceId: input.workspaceId,
      actor: agent,
      targetSessionId: input.sessionId,
      action: "model_settings",
    });
  }
  const canonicalRequestHash = canonicalSessionCommandHash({
    model: input.requestedModel ?? input.model,
    reasoningEffort: input.reasoningEffort,
    // Omitted fields keep receipt hashes from existing MCP calls identical.
    ...(input.latencyMode !== undefined ? { latencyMode: input.latencyMode } : {}),
    ...(input.expected !== undefined ? { expected: input.expected } : {}),
  });
  // A reconnect can replace the caller attempt, not the command's identity.
  // The target lock serializes this lookup with every settings writer. Bind
  // reuse to the original attempt's durable session, never a supplied identity;
  // the current attempt and target authority were independently checked above.
  const [retained] = agent
    ? await db
        .select({ receipt: schema.sessionCommandReceipts })
        .from(schema.sessionCommandReceipts)
        .innerJoin(
          schema.sessionTurnAttempts,
          and(
            eq(schema.sessionTurnAttempts.workspaceId, schema.sessionCommandReceipts.workspaceId),
            eq(schema.sessionTurnAttempts.id, schema.sessionCommandReceipts.actorAttemptId),
          ),
        )
        .where(
          and(
            eq(schema.sessionCommandReceipts.workspaceId, input.workspaceId),
            eq(schema.sessionCommandReceipts.targetSessionId, input.sessionId),
            eq(schema.sessionCommandReceipts.action, "session.model_settings"),
            eq(schema.sessionCommandReceipts.operationKey, input.operationKey),
            eq(schema.sessionTurnAttempts.sessionId, agent.sessionId),
          ),
        )
        .limit(1)
    : [];
  if (retained && retained.receipt.canonicalRequestHash !== canonicalRequestHash) {
    throw new SessionCommandIdempotencyError();
  }
  const reserved = retained
    ? { receipt: retained.receipt, replay: true }
    : await reserveSessionCommandReceipt(db, {
        ...input,
        action: "session.model_settings",
        targetSessionId: input.sessionId,
        targetTurnId: null,
        canonicalRequestHash,
      });
  if (reserved.replay) {
    const result = reserved.receipt.result;
    if (typeof result.model !== "string" || typeof result.eventId !== "string") {
      throw new Error("Session model settings receipt is incomplete");
    }
    return {
      model: result.model,
      reasoningEffort: ReasoningEffort.parse(result.reasoningEffort),
      latencyMode: LatencyMode.parse(result.latencyMode),
      eventId: result.eventId,
      releasedCapacityWaitTurnId:
        typeof result.releasedCapacityWaitTurnId === "string"
          ? result.releasedCapacityWaitTurnId
          : null,
      releaseEventIds: [] as string[],
      receiptId: reserved.receipt.id,
      timestamp: reserved.receipt.createdAt.toISOString(),
      replay: true,
    };
  }
  const [effective] = await withEffectiveSessionPolicy(db, input.workspaceId, [session]);
  const { expected } = input;
  if (
    expected &&
    ((expected.model !== undefined && expected.model !== effective!.model) ||
      (expected.reasoningEffort !== undefined &&
        expected.reasoningEffort !== effective!.reasoningEffort) ||
      (expected.latencyMode !== undefined && expected.latencyMode !== effective!.latencyMode))
  ) {
    throw new SessionModelSettingsMismatchError({
      model: effective!.model,
      reasoningEffort: ReasoningEffort.parse(effective!.reasoningEffort),
      latencyMode: LatencyMode.parse(effective!.latencyMode),
    });
  }
  const settings = {
    model: input.model,
    reasoningEffort: ReasoningEffort.parse(input.reasoningEffort),
    latencyMode: input.latencyMode ?? LatencyMode.parse(effective!.latencyMode),
  };
  await input.validate?.(settings);
  const sequence = session.lastSequence + 1;
  const now = new Date();
  await db
    .update(schema.sessions)
    .set({ ...settings, updatedAt: now })
    .where(
      and(
        eq(schema.sessions.workspaceId, input.workspaceId),
        eq(schema.sessions.id, input.sessionId),
      ),
    );
  const [event] = await db
    .insert(schema.sessionEvents)
    .values(
      withLosslessContentWriteVersion(
        {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          sequence,
          type: "session.model_settings.updated",
          payload: { ...settings, effectiveFrom: "future_turns", receiptId: reserved.receipt.id },
          occurredAt: now,
        },
        "payload",
        "payloadCodecVersion",
      ),
    )
    .returning({ id: schema.sessionEvents.id });
  if (!event) throw new Error("Session model settings event was not persisted");
  const released = input.capacityRelease
    ? await releaseCapacityWaitingTurnInTransaction(db, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        turnId: input.capacityRelease.turnId,
        trigger: "model_switch",
        executionPolicy: input.capacityRelease.executionPolicy,
        actor:
          input.actor.type === "agent_attempt"
            ? `attempt:${input.actor.attemptId}`
            : input.actor.subjectId,
        now,
      })
    : null;
  // A superseded scheduled turn does not continue, so it is not reported as
  // released onto the new model.
  const releasedCapacityWaitTurnId =
    released?.outcome === "continued" ? input.capacityRelease!.turnId : null;
  await updateSessionCommandReceiptResult(db, reserved.receipt.id, {
    result: {
      ...settings,
      eventId: event.id,
      ...(releasedCapacityWaitTurnId ? { releasedCapacityWaitTurnId } : {}),
    },
  });
  return {
    ...settings,
    eventId: event.id,
    releasedCapacityWaitTurnId,
    releaseEventIds: released?.eventIds ?? [],
    receiptId: reserved.receipt.id,
    timestamp: reserved.receipt.createdAt.toISOString(),
    replay: false,
  };
}
