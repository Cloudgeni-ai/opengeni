import type { SessionEvent } from "@opengeni/contracts";
import { and, eq } from "drizzle-orm";
import { createHash } from "node:crypto";
import * as schema from "../schema";
import { type Database, withRlsContext } from "../database";
import {
  SCHEDULED_HUMAN_WAIT_TIMEOUT_CLIENT_EVENT_PREFIX,
  scheduledRunHumanWaitsInRlsContext,
} from "../scheduled-human-wait";
import { acceptSessionApprovalDecision } from "./approvals";
import { acceptSessionHumanInputResponse } from "./human-input";
import { scheduledHumanWaitTargetInRlsContext } from "./scheduled-human-wait";

export type ExpireSessionInteractionInterventionResult = {
  action: "expired" | "stale" | "not_found";
  events: SessionEvent[];
  /** Content-free facts for telemetry on the expired transition only. */
  intervention?: { kind: string; createdAt: Date };
};

export type ExpireScheduledRunHumanWaitResult = {
  action: "expired" | "stale" | "not_found";
  events: SessionEvent[];
};

/**
 * The scheduler's approval timeout for one scheduled run's turn: when the
 * task's frozen `approvalTimeoutSeconds` elapsed with no person answering,
 * reject the first pending approval (or skip the first pending structured
 * question) through the exact same acceptance boundary a person uses, as a
 * clearly labelled system decision with a deterministic client event id. It
 * re-derives the deadline from durable facts and never acts early; a race with
 * a person's answer settles as `stale`. Remaining approvals surface as a new
 * wait whose deadline has already passed, so they are rejected in turn.
 */
export async function expireScheduledRunHumanWait(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    turnId: string;
    runId: string;
  },
): Promise<ExpireScheduledRunHumanWaitResult> {
  const snapshot = await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const [turn] = await scopedDb
        .select({
          id: schema.sessionTurns.id,
          sessionId: schema.sessionTurns.sessionId,
          executionGeneration: schema.sessionTurns.executionGeneration,
          scheduledTaskRunId: schema.sessionTurns.scheduledTaskRunId,
        })
        .from(schema.sessionTurns)
        .where(
          and(
            eq(schema.sessionTurns.workspaceId, input.workspaceId),
            eq(schema.sessionTurns.id, input.turnId),
          ),
        )
        .limit(1);
      if (!turn || turn.sessionId !== input.sessionId || turn.scheduledTaskRunId !== input.runId) {
        return null;
      }
      const [wait] = await scheduledRunHumanWaitsInRlsContext(scopedDb, input.workspaceId, {
        turnId: turn.id,
      });
      if (!wait?.expiresAt) return null;
      const target = await scheduledHumanWaitTargetInRlsContext(scopedDb, input.workspaceId, turn);
      return target ? { turn, wait, target } : null;
    },
  );
  if (!snapshot) return { action: "not_found", events: [] };
  if (Date.parse(snapshot.wait.expiresAt!) > Date.now()) return { action: "stale", events: [] };
  const { turn, wait, target } = snapshot;
  const minutes = Math.max(1, Math.round((wait.timeoutSeconds ?? 0) / 60));
  const clientEventId = `${SCHEDULED_HUMAN_WAIT_TIMEOUT_CLIENT_EVENT_PREFIX}${createHash("sha256")
    .update(
      `${turn.id}\0${turn.executionGeneration}\0${target.kind}\0${
        target.kind === "approval" ? target.approvalId : target.requestId
      }${
        target.kind === "approval" && target.elicitationRound !== undefined
          ? `\0${target.elicitationRound}`
          : ""
      }`,
      "utf8",
    )
    .digest("hex")
    .slice(0, 32)}`;
  if (target.kind === "approval") {
    const result = await acceptSessionApprovalDecision(db, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      subjectId: "system:scheduled-approval-timeout",
      respondedByKind: "system",
      payload: {
        approvalId: target.approvalId,
        decision: "reject",
        message: `Rejected automatically by the scheduler: no person decided within this scheduled task's approval timeout (${minutes} min).`,
      },
      clientEventId,
    });
    return result.action === "accepted"
      ? { action: "expired", events: result.events }
      : { action: "stale", events: [] };
  }
  const result = await acceptSessionHumanInputResponse(db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    requestId: target.requestId,
    response: target.denyQuestionIds
      ? {
          outcome: "answered",
          answers: target.denyQuestionIds.map((questionId) => ({
            questionId,
            values: ["deny"],
          })),
        }
      : { outcome: "skipped" },
    respondedBy: "system:scheduled-approval-timeout",
    respondedByKind: "system",
    clientEventId,
  });
  return result.action === "accepted"
    ? { action: "expired", events: result.events }
    : { action: "stale", events: [] };
}

function deterministicSystemUuid(seed: string): string {
  const bytes = createHash("sha256").update(seed, "utf8").digest().subarray(0, 16);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * Expire one model-owned intervention through the same exact approval boundary
 * as a human rejection. The resource settlement and rejection event commit
 * together inside acceptSessionApprovalDecision; a race with a human response
 * becomes an event-free stale result.
 */
export async function expireSessionInteractionIntervention(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    interventionId: string;
  },
): Promise<ExpireSessionInteractionInterventionResult> {
  const intervention = await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const [row] = await scopedDb
        .select({
          id: schema.interactionInterventions.id,
          kind: schema.interactionInterventions.kind,
          createdAt: schema.interactionInterventions.createdAt,
          status: schema.interactionInterventions.status,
          version: schema.interactionInterventions.version,
          expiresAt: schema.interactionInterventions.expiresAt,
          originatingSessionId: schema.interactionInterventions.originatingSessionId,
          originatingToolCallId: schema.interactionInterventions.originatingToolCallId,
        })
        .from(schema.interactionInterventions)
        .where(
          and(
            eq(schema.interactionInterventions.workspaceId, input.workspaceId),
            eq(schema.interactionInterventions.id, input.interventionId),
          ),
        )
        .limit(1);
      return row ?? null;
    },
  );
  if (
    !intervention ||
    intervention.originatingSessionId !== input.sessionId ||
    !intervention.originatingToolCallId
  ) {
    return { action: "not_found", events: [] };
  }
  if (intervention.status !== "open" || intervention.expiresAt.getTime() > Date.now()) {
    return { action: "stale", events: [] };
  }
  const result = await acceptSessionApprovalDecision(db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    subjectId: "system:expired",
    respondedByKind: "system",
    payload: {
      approvalId: intervention.originatingToolCallId,
      decision: "reject",
    },
    clientEventId: `system:interaction-intervention-expired:${intervention.id}`,
    interactionIntervention: {
      interventionId: intervention.id,
      operationId: deterministicSystemUuid(
        `opengeni:interaction-intervention-expire:${intervention.id}`,
      ),
      expectedVersion: intervention.version,
      outcome: "dismissed",
    },
  });
  return result.action === "accepted"
    ? {
        action: "expired",
        events: result.events,
        intervention: { kind: intervention.kind, createdAt: intervention.createdAt },
      }
    : { action: "stale", events: [] };
}
