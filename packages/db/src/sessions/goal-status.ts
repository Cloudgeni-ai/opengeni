import {
  GOAL_SESSION_FAILED_RATIONALE,
  SESSION_GOAL_RATIONALE_MAX_BYTES,
  type Session,
  type SessionEvent,
  type SessionEventType,
  type SessionGoal,
  type SessionGoalReportDelivery,
  type SessionGoalStatus,
  goalStoppedWithFailedChat,
} from "@opengeni/contracts";
import { and, desc, eq, or, sql } from "drizzle-orm";
import * as schema from "../schema";
import { agentTaskDuties, isAgentTasksGoal } from "../agent-tasks/goal";
import {
  type Database,
  withSessionActivitySavepoint,
  withWorkspaceRls,
  withWorkspaceSessionActivityRls,
} from "../database";
import { withLosslessContentWriteVersion } from "../lossless-json";
import { SessionControlConflictError } from "../session-control/errors";
import { type SessionCommandActor } from "../session-control/types";
import { assertAgentCommandAuthorityInTransaction } from "../session-control/agent-authority";
import { evaluateSessionControl } from "../session-control/effective-control";
import { lockSessionEventWriteRows } from "../session-control/write-lock";
import { withEffectiveSessionPolicy } from "../session-execution-policy";
import {
  SESSION_GOAL_CONTINUATION_EPOCH_RESET,
  SESSION_GOAL_SUPPRESSION_CLEARED,
} from "../session-goal-pacing";
import { type ReportArtifactActor, verifyGoalReportDeliveries } from "../session-goal-reports";
import { goalMetadataForCaller } from "../turn-initiator";
import { mapEvent } from "./event-rows";
import { assertSessionGoalFieldBytes } from "./goal-snapshots";
import { mapSessionGoal } from "./goals";
import { enqueueSessionWorkflowWakeInTransaction } from "./workflow-wakes";

/** Read-only admission at a locked paused-to-active transition. */
export type SessionGoalResumeValidation = (
  tx: Database,
  session: Pick<
    Session,
    "id" | "accountId" | "workspaceId" | "model" | "codexCompactionMode" | "latencyMode"
  >,
  causalTurn: { id: string; initiatingHumanSubjectId: string | null } | null,
) => Promise<void>;

/**
 * A Resume refused because a failure stopped the goal's chat: only a message
 * (or Retry) revives the chat. Checked under the session lock.
 */
export class GoalStoppedWithFailedChatError extends Error {
  readonly code = "GOAL_SESSION_FAILED";

  constructor() {
    super(GOAL_SESSION_FAILED_RATIONALE);
    this.name = "GoalStoppedWithFailedChatError";
  }
}

/**
 * Status transition helper. Idempotent: requesting the current status returns
 * `changed: false` so callers can skip emitting a duplicate event. `completed`
 * is terminal for transitions; only `upsertSessionGoal` can replace a
 * completed goal. Resuming to `active` clears the pause fields and resets the
 * continuation counters.
 */
export async function setSessionGoalStatus(
  db: Database,
  workspaceId: string,
  sessionId: string,
  input: {
    status: SessionGoalStatus;
    evidence?: string;
    rationale?: string;
    pausedReason?: string;
    reportDeliveries?: SessionGoalReportDelivery[];
    reportArtifactActor?: ReportArtifactActor;
    commandActor?: Extract<SessionCommandActor, { type: "agent_attempt" }>;
    /** Runs under the canonical control/session/goal locks, before a paused goal changes. */
    beforeResume?: SessionGoalResumeValidation;
    /** On resume, whether the caller's credential is limited to selected workspaces; undefined keeps the goal's. */
    limitedCredential?: boolean | undefined;
  },
): Promise<{
  goal: SessionGoal;
  changed: boolean;
  workflowWakeRevision: number | null;
}> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const effectiveControl = await evaluateSessionControl(scopedDb, workspaceId, sessionId, {
      lock: "share",
    });
    const [session] = await scopedDb
      .select()
      .from(schema.sessions)
      .where(and(eq(schema.sessions.workspaceId, workspaceId), eq(schema.sessions.id, sessionId)))
      .for("no key update")
      .limit(1);
    if (!session) throw new Error(`Session not found: ${sessionId}`);
    if (input.commandActor) {
      await assertAgentCommandAuthorityInTransaction(scopedDb, {
        workspaceId,
        actor: input.commandActor,
        targetSessionId: sessionId,
        action: "goal",
      });
    }
    const [existing] = await scopedDb
      .select()
      .from(schema.sessionGoals)
      .where(
        and(
          eq(schema.sessionGoals.workspaceId, workspaceId),
          eq(schema.sessionGoals.sessionId, sessionId),
        ),
      )
      .for("update")
      .limit(1);
    if (!existing) {
      throw new Error(`Session goal not found: ${sessionId}`);
    }
    if (existing.status === input.status) {
      return {
        goal: mapSessionGoal(existing),
        changed: false,
        workflowWakeRevision: null,
      };
    }
    if (existing.status === "completed") {
      throw new Error("session goal is completed; set a new goal to continue");
    }
    if (input.status === "active" && input.beforeResume) {
      if (goalStoppedWithFailedChat(existing, session.status)) {
        throw new GoalStoppedWithFailedChatError();
      }
      const [effectiveSession] = await withEffectiveSessionPolicy(scopedDb, workspaceId, [session]);
      // An accepted running turn owns the work the goal will continue after it
      // settles. An idle Resume uses the exact latest-finished causal row.
      const causalTurnFilter = session.activeTurnId
        ? or(
            eq(schema.sessionTurns.id, session.activeTurnId),
            sql`${schema.sessionTurns.finishedAt} is not null`,
          )
        : sql`${schema.sessionTurns.finishedAt} is not null`;
      const [causalTurn] = await scopedDb
        .select({
          id: schema.sessionTurns.id,
          initiatingHumanSubjectId: schema.sessionTurns.initiatingHumanSubjectId,
        })
        .from(schema.sessionTurns)
        .where(
          and(
            eq(schema.sessionTurns.workspaceId, workspaceId),
            eq(schema.sessionTurns.sessionId, sessionId),
            causalTurnFilter,
          ),
        )
        .orderBy(
          ...(session.activeTurnId
            ? [desc(sql`${schema.sessionTurns.id} = ${session.activeTurnId}`)]
            : []),
          desc(schema.sessionTurns.finishedAt),
          desc(schema.sessionTurns.position),
          desc(schema.sessionTurns.createdAt),
          desc(schema.sessionTurns.id),
        )
        .limit(1);
      await input.beforeResume(
        scopedDb,
        {
          id: sessionId,
          accountId: session.accountId,
          workspaceId,
          model: effectiveSession!.model,
          latencyMode: effectiveSession!.latencyMode as Session["latencyMode"],
          codexCompactionMode: session.codexCompactionMode as Session["codexCompactionMode"],
        },
        causalTurn ?? null,
      );
    }
    if (
      input.status === "completed" &&
      input.commandActor &&
      isAgentTasksGoal(existing) &&
      (await agentTaskDuties(scopedDb, session)).ready
    ) {
      throw new SessionControlConflictError(
        "You own tasks that aren't settled, and this goal ends with them. Settle them with task_set, or say with goal_pause why you can't go on",
      );
    }
    if (input.status === "completed") {
      await verifyGoalReportDeliveries(scopedDb, {
        accountId: session.accountId,
        workspaceId,
        sessionId,
        metadata: existing.metadata,
        deliveries: input.reportDeliveries,
        ...(input.reportArtifactActor ? { actor: input.reportArtifactActor } : {}),
      });
    }
    const [row] = await scopedDb
      .update(schema.sessionGoals)
      .set({
        status: input.status,
        version: existing.version + 1,
        updatedAt: new Date(),
        ...SESSION_GOAL_SUPPRESSION_CLEARED,
        ...(input.status === "completed"
          ? {
              evidence: input.evidence ?? null,
              metadata: { ...existing.metadata, reportDeliveriesV1: input.reportDeliveries ?? [] },
              pausedReason: null,
              continuationObservedRevision: existing.continuationWakeRevision,
            }
          : {}),
        ...(input.status === "paused"
          ? {
              rationale: input.rationale ?? null,
              pausedReason: input.pausedReason ?? null,
              continuationObservedRevision: existing.continuationWakeRevision,
            }
          : {}),
        ...(input.status === "active"
          ? {
              rationale: null,
              pausedReason: null,
              metadata: goalMetadataForCaller(existing.metadata, input.limitedCredential),
              // A re-armed goal starts a fresh continuation epoch; stale pointers to
              // a pre-pause continuation turn must not affect later lineage.
              ...SESSION_GOAL_CONTINUATION_EPOCH_RESET,
              continuationWakeRevision: existing.continuationWakeRevision + 1,
            }
          : {}),
      })
      .where(eq(schema.sessionGoals.id, existing.id))
      .returning();
    if (!row) {
      throw new Error(`Session goal not found: ${sessionId}`);
    }
    let workflowWakeRevision: number | null = null;
    if (
      input.status === "active" &&
      session.status !== "cancelled" &&
      session.activeTurnId === null &&
      effectiveControl.state === "active"
    ) {
      workflowWakeRevision = await enqueueSessionWorkflowWakeInTransaction(scopedDb, {
        accountId: session.accountId,
        workspaceId,
        sessionId,
        temporalWorkflowId: session.temporalWorkflowId ?? `session-${sessionId}`,
        reason: "goal_resumed",
      });
    }
    return { goal: mapSessionGoal(row), changed: true, workflowWakeRevision };
  });
}

export type SetSessionGoalStatusEvent =
  | { type: "goal.completed"; evidence: string }
  | {
      type: "goal.paused";
      actor: "agent" | "api";
      reason: string;
      rationale?: string;
    }
  // Operator PATCH or agent tool resume. A system resume of a `max_auto_continuations`
  // pause is a separate path (`autoResumeGoalPausedByCapInTransaction`) that
  // commits with the external input that caused it.
  | { type: "goal.resumed"; actor: "api" | "agent" };

/** Status mutation and its timeline fact share the same session-first commit. */
export async function setSessionGoalStatusWithEvent(
  db: Database,
  workspaceId: string,
  sessionId: string,
  input: {
    status: SessionGoalStatus;
    evidence?: string;
    rationale?: string;
    pausedReason?: string;
    reportDeliveries?: SessionGoalReportDelivery[];
    reportArtifactActor?: ReportArtifactActor;
    commandActor?: Extract<SessionCommandActor, { type: "agent_attempt" }>;
    beforeResume?: SessionGoalResumeValidation;
    limitedCredential?: boolean | undefined;
    event: SetSessionGoalStatusEvent;
  },
): Promise<{
  goal: SessionGoal;
  changed: boolean;
  workflowWakeRevision: number | null;
  events: SessionEvent[];
}> {
  if (input.rationale) {
    assertSessionGoalFieldBytes(
      input.rationale,
      SESSION_GOAL_RATIONALE_MAX_BYTES,
      "goal rationale",
    );
  }
  return await withWorkspaceSessionActivityRls(db, workspaceId, async (scopedDb) =>
    withSessionActivitySavepoint(scopedDb, async (tx) => {
      const locks = await lockSessionEventWriteRows(tx, {
        workspaceId,
        controlLock: "share",
        sessionIds: [sessionId],
      });
      const session = locks.sessions[0];
      if (!locks.control || !locks.workspace || !session) {
        throw new Error(`Session not found: ${sessionId}`);
      }
      const result = await setSessionGoalStatus(tx, workspaceId, sessionId, {
        status: input.status,
        ...(input.reportDeliveries !== undefined
          ? { reportDeliveries: input.reportDeliveries }
          : {}),
        ...(input.reportArtifactActor ? { reportArtifactActor: input.reportArtifactActor } : {}),
        ...(input.commandActor ? { commandActor: input.commandActor } : {}),
        ...(input.beforeResume ? { beforeResume: input.beforeResume } : {}),
        limitedCredential: input.limitedCredential,
        ...(input.evidence !== undefined ? { evidence: input.evidence } : {}),
        ...(input.rationale !== undefined ? { rationale: input.rationale } : {}),
        ...(input.pausedReason !== undefined ? { pausedReason: input.pausedReason } : {}),
      });
      if (!result.changed) return { ...result, events: [] };
      const payload =
        input.event.type === "goal.completed"
          ? {
              goalId: result.goal.id,
              evidence: input.event.evidence,
              reportDeliveries: result.goal.metadata.reportDeliveriesV1 ?? [],
              version: result.goal.version,
            }
          : input.event.type === "goal.paused"
            ? {
                goalId: result.goal.id,
                actor: input.event.actor,
                reason: input.event.reason,
                ...(input.event.rationale ? { rationale: input.event.rationale } : {}),
                autoContinuations: result.goal.autoContinuations,
                noProgressStreak: result.goal.noProgressStreak,
              }
            : {
                goalId: result.goal.id,
                text: result.goal.text,
                ...(result.goal.successCriteria
                  ? { successCriteria: result.goal.successCriteria }
                  : {}),
                version: result.goal.version,
                objectiveRevision: result.goal.objectiveRevision,
                mutationPolicy: result.goal.mutationPolicy,
                actor: input.event.actor,
                reason: "api",
              };
      const now = new Date();
      // A finished goal waits on nothing: withdraw the connection cards its
      // chat still has open (a card the agent worked around mid-turn), so the
      // chat and its parent stop showing it as needing the person.
      const [open] =
        input.event.type === "goal.completed"
          ? await tx
              .select({ keys: schema.sessions.awaitingConnectionKeys })
              .from(schema.sessions)
              .where(
                and(
                  eq(schema.sessions.workspaceId, workspaceId),
                  eq(schema.sessions.id, sessionId),
                ),
              )
          : [];
      const rows: Array<{ type: SessionEventType; payload: Record<string, unknown> }> = [
        { type: input.event.type, payload },
        ...[...new Set(open?.keys ?? [])].map((key) => ({
          type: "session.notification.withdrawn" as const,
          payload: { key },
        })),
      ];
      const appended = await tx
        .insert(schema.sessionEvents)
        .values(
          rows.map((row, index) =>
            withLosslessContentWriteVersion(
              {
                accountId: session.accountId,
                workspaceId,
                sessionId,
                sequence: session.lastSequence + 1 + index,
                type: row.type,
                payload: row.payload,
                ...(input.commandActor
                  ? {
                      turnId: input.commandActor.turnId,
                      turnGeneration: input.commandActor.executionGeneration,
                      turnAttemptId: input.commandActor.attemptId,
                      turnAssociation: "current" as const,
                    }
                  : {}),
                occurredAt: now,
              },
              "payload",
              "payloadCodecVersion",
            ),
          ),
        )
        .returning();
      if (appended.length !== rows.length)
        throw new Error(`Failed to append ${input.event.type} event`);
      appended.sort((left, right) => left.sequence - right.sequence);
      return { ...result, events: appended.map(mapEvent) };
    }),
  );
}
