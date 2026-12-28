import { and, eq, inArray, sql } from "drizzle-orm";
import * as schema from "../schema";
import { releaseCapacityWaitingTurnInTransaction } from "../capacity-wait-release";
import { childLifecycleNoticesEnabled } from "../child-lifecycle-notices";
import type { Database, SessionActivityDatabase } from "../database";
import { withLosslessContentWriteVersion } from "../lossless-json";
import { requestSessionBackgroundCommandCancellationsInTransaction } from "../session-background-commands/cancellation";
import { visibleBackgroundCommandAs } from "../session-background-commands/commands";
import type { WorkspaceControlAdmissionLock } from "./admission-lock";
import { assertAgentCommandAuthorityInTransaction } from "./agent-authority";
import {
  assertSessionBranchIsNotCancelled,
  cancelSessionSubtreeInTransaction,
  enqueueChildPausedOutboxInTransaction,
  loadCancellationTurnIds,
  loadCapacityWaitingTurns,
  loadSessionSubtreeIds,
} from "./cancellation";
import {
  canonicalSessionCommandHash,
  reserveSessionCommandReceipt,
  updateSessionCommandReceiptResult,
} from "./command-receipts";
import { evaluateSessionControl } from "./effective-control";
import { SessionControlConflictError, SessionControlInvariantError } from "./errors";
import { interruptDescendantAttempts } from "./interruptions";
import {
  type EffectiveSessionControl,
  SESSION_ANCESTRY_LIMIT,
  type SessionCommandActor,
  type SessionCommandReceiptRow,
  type SessionControlWorkflowWake,
  asSafeRevision,
} from "./types";
import {
  advanceWorkspaceRevision,
  continuableWakeRepairNeeded,
  nextRevision,
  pendingSessionControlWorkflowWake,
  registerCancellationWakes,
  registerDescendantWakes,
  registerInterruptionWakes,
  registerSessionWorkflowWakeInTransaction,
} from "./wakes";
import { lockWorkspaceInferenceControl } from "./workspace-lock";
import { insertWorkspaceControlEventInTransaction } from "./workspace-mutation";
import { lockSessionEventWriteRows } from "./write-lock";

export type SessionControlMutationResult = {
  receipt: SessionCommandReceiptRow;
  control: EffectiveSessionControl;
  sessionControlEventId: string | null;
  workspaceControlEventId: string | null;
  interruptionCount: number;
  backgroundCommandCount: number;
  wakeCount: number;
  cancelledSessionCount: number;
  cancelledTurnCount: number;
  affectedSessionEvents: Array<{ sessionId: string; eventIds: string[] }>;
  workflowWake: SessionControlWorkflowWake | null;
  outcome: "changed" | "unchanged" | "replayed";
  replay: boolean;
};

async function sessionPauseEffectsNeeded(
  db: Database,
  input: { workspaceId: string; sessionId: string; directPauseRevision: number },
): Promise<boolean> {
  const rows = await db.execute<{ needed: boolean }>(sql`
    with recursive subtree(id, path, cycle) as (
      select session.id, array[session.id]::uuid[], false
      from ${schema.sessions} session
      where session.workspace_id = ${input.workspaceId}
        and session.id = ${input.sessionId}
      union all
      select child.id, parent.path || child.id, child.id = any(parent.path)
      from subtree parent
      join ${schema.sessions} child
        on child.workspace_id = ${input.workspaceId}
       and child.parent_session_id = parent.id
      where not parent.cycle
        and cardinality(parent.path) <= ${SESSION_ANCESTRY_LIMIT}
    ), scoped_sessions as (
      select session.id, session.subtree_run_override_revision
      from subtree
      join ${schema.sessions} session
        on session.workspace_id = ${input.workspaceId}
       and session.id = subtree.id
      where not subtree.cycle
    )
    select exists (
      select 1
      from scoped_sessions session
      where session.subtree_run_override_revision > ${input.directPauseRevision}
      union all
      select 1
      from ${schema.sessionTurnAttempts} attempt
      join scoped_sessions session on session.id = attempt.session_id
      where attempt.workspace_id = ${input.workspaceId}
        and attempt.state in ('claimed', 'running')
        and not exists (
          select 1
          from ${schema.sessionAttemptInterruptions} interruption
          where interruption.workspace_id = attempt.workspace_id
            and interruption.attempt_id = attempt.id
            and interruption.kind in ('session_pause', 'workspace_pause')
            and interruption.state in ('pending', 'delivered', 'acknowledged')
        )
      union all
      select 1
      from ${schema.sessionBackgroundCommands} command
      join scoped_sessions session on session.id = command.session_id
      where command.workspace_id = ${input.workspaceId}
        and command.state = 'running'
        and ${visibleBackgroundCommandAs("command")}
    ) as needed
  `);
  return rows[0]?.needed ?? false;
}

export async function loadParentSessionId(
  db: Database,
  workspaceId: string,
  sessionId: string,
): Promise<string | null> {
  const [row] = await db
    .select({ parentSessionId: schema.sessions.parentSessionId })
    .from(schema.sessions)
    .where(and(eq(schema.sessions.workspaceId, workspaceId), eq(schema.sessions.id, sessionId)))
    .limit(1);
  return row?.parentSessionId ?? null;
}

/**
 * Whether a chat or anything it started still has work: a turn, a wait for
 * input, an active goal or a running background command. Archive cancels such
 * work when its undo window ends.
 */
export async function sessionWorkstreamHasActiveWork(
  db: Database | SessionActivityDatabase,
  workspaceId: string,
  sessionId: string,
): Promise<boolean> {
  const [activity] = await db.execute<{ active: boolean }>(sql`
    select exists (
      select 1 from ${schema.sessions} session
      where session.workspace_id = ${workspaceId}
        and (session.id = ${sessionId} or session.root_session_id = ${sessionId})
        and (
          session.status in ('queued', 'running', 'requires_action', 'recovering', 'waiting_capacity')
          or session.active_turn_id is not null
          or session.input_wait_turn_id is not null
          or exists (select 1 from ${schema.sessionGoals} goal
            where goal.workspace_id = session.workspace_id and goal.session_id = session.id
              and goal.status = 'active')
          or exists (select 1 from ${schema.sessionBackgroundCommands} command
            where command.workspace_id = session.workspace_id and command.session_id = session.id
              and command.state in ('running', 'stopping')
              and ${visibleBackgroundCommandAs("command")})
        )
    ) as active
  `);
  return activity?.active === true;
}

export async function mutateSessionControlInTransaction(
  db: SessionActivityDatabase,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    actor: SessionCommandActor;
    operationKey: string;
    action: "pause" | "resume" | "cancel";
    reason?: string | null;
    expectedControlEtag?: string | null;
    /** Request-scoped callers bound the control prefix wait; lifecycle callers omit it. */
    controlLockTimeoutMs?: number;
  },
): Promise<SessionControlMutationResult> {
  const workspace = await lockWorkspaceInferenceControl(db, input.workspaceId, "update", {
    ...(input.controlLockTimeoutMs !== undefined
      ? { lockTimeoutMs: input.controlLockTimeoutMs }
      : {}),
  });
  const cancellationSubtree =
    input.action === "cancel"
      ? await loadSessionSubtreeIds(db, input.workspaceId, input.sessionId)
      : { sessionIds: [input.sessionId], rootParentSessionId: null };
  const cancellationSessionIds = cancellationSubtree.sessionIds;
  const cancellationTurnIds =
    input.action === "cancel"
      ? await loadCancellationTurnIds(db, input.workspaceId, cancellationSessionIds)
      : [];
  // Pause stops turns parked on subscription capacity in the paused subtree
  // (a wait has no attempt to interrupt). The workspace control lock taken
  // above keeps any new wait from arming until this commit.
  const capacityWaitingTurns =
    input.action === "pause"
      ? await loadCapacityWaitingTurns(
          db,
          input.workspaceId,
          (await loadSessionSubtreeIds(db, input.workspaceId, input.sessionId)).sessionIds,
        )
      : [];
  // A direct Pause of a child notifies its parent (child_paused) through the
  // outbox in this same commit, so the parent joins the UUID-ordered session
  // lock exactly like Cancel locks the root's surviving parent.
  const pauseParentSessionId =
    input.action === "pause" && childLifecycleNoticesEnabled()
      ? await loadParentSessionId(db, input.workspaceId, input.sessionId)
      : null;
  const lineageParentSessionId = cancellationSubtree.rootParentSessionId ?? pauseParentSessionId;
  const locks = await lockSessionEventWriteRows(db, {
    workspaceId: input.workspaceId,
    controlLock: "already_locked",
    sessionIds:
      input.actor.type === "agent_attempt"
        ? [
            input.actor.sessionId,
            ...cancellationSessionIds,
            ...capacityWaitingTurns.map((row) => row.sessionId),
            ...(lineageParentSessionId ? [lineageParentSessionId] : []),
          ]
        : [
            ...cancellationSessionIds,
            ...capacityWaitingTurns.map((row) => row.sessionId),
            ...(lineageParentSessionId ? [lineageParentSessionId] : []),
          ],
    turnIds:
      input.actor.type === "agent_attempt"
        ? [
            input.actor.turnId,
            ...cancellationTurnIds,
            ...capacityWaitingTurns.map((row) => row.turnId),
          ]
        : [...cancellationTurnIds, ...capacityWaitingTurns.map((row) => row.turnId)],
    attemptIds: input.actor.type === "agent_attempt" ? [input.actor.attemptId] : [],
  });
  if (input.action === "cancel" || pauseParentSessionId !== null) {
    const rootSession = locks.sessions.find((session) => session.id === input.sessionId);
    if (!rootSession || rootSession.parentSessionId !== lineageParentSessionId) {
      throw new SessionControlInvariantError(
        `Session ${input.sessionId} parent changed while establishing ${input.action} locks`,
      );
    }
  }
  const hash = canonicalSessionCommandHash({
    action: input.action,
    reason: input.reason ?? null,
    expectedControlEtag: input.expectedControlEtag ?? null,
  });
  const reserved = await reserveSessionCommandReceipt(db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    actor: input.actor,
    action: `session.${input.action}`,
    targetSessionId: input.sessionId,
    targetTurnId: null,
    operationKey: input.operationKey,
    canonicalRequestHash: hash,
  });
  if (reserved.replay) {
    const storedOutcome = reserved.receipt.result.outcome;
    const unchanged =
      storedOutcome === "unchanged" && reserved.receipt.appliedControlRevision === null;
    if (!unchanged && reserved.receipt.appliedControlRevision === null) {
      throw new SessionControlInvariantError(
        "Replayed session control receipt has no applied control revision",
      );
    }
    const workspaceControlEventId = unchanged
      ? null
      : String(reserved.receipt.result.workspaceControlEventId ?? "");
    if (!unchanged && !workspaceControlEventId) {
      throw new SessionControlInvariantError("Replayed session control receipt has no event");
    }
    const sessionControlEventId = unchanged ? null : String(reserved.receipt.result.eventId ?? "");
    if (!unchanged && !sessionControlEventId) {
      throw new SessionControlInvariantError(
        "Replayed session control receipt has no session event",
      );
    }
    const wakeCount = Number(reserved.receipt.result.wakeCount ?? 0);
    return {
      receipt: reserved.receipt,
      control: await evaluateSessionControl(db, input.workspaceId, input.sessionId, {
        workspaceControl: workspace,
      }),
      sessionControlEventId,
      workspaceControlEventId,
      interruptionCount: Number(reserved.receipt.result.interruptionCount ?? 0),
      backgroundCommandCount: Number(reserved.receipt.result.backgroundCommandCount ?? 0),
      wakeCount,
      cancelledSessionCount: Number(reserved.receipt.result.cancelledSessionCount ?? 0),
      cancelledTurnCount: Number(reserved.receipt.result.cancelledTurnCount ?? 0),
      affectedSessionEvents: Array.isArray(reserved.receipt.result.affectedSessionEvents)
        ? (reserved.receipt.result.affectedSessionEvents as Array<{
            sessionId: string;
            eventIds: string[];
          }>)
        : sessionControlEventId
          ? [{ sessionId: input.sessionId, eventIds: [sessionControlEventId] }]
          : [],
      workflowWake: await pendingSessionControlWorkflowWake(
        db,
        input.workspaceId,
        input.sessionId,
        wakeCount,
      ),
      outcome: "replayed",
      replay: true,
    };
  }
  if (input.actor.type === "agent_attempt") {
    await assertAgentCommandAuthorityInTransaction(db, {
      workspaceId: input.workspaceId,
      actor: input.actor,
      targetSessionId: input.sessionId,
      action: input.action === "cancel" ? "pause" : input.action,
    });
  }
  if (input.action === "resume") {
    await assertSessionBranchIsNotCancelled(db, input.workspaceId, input.sessionId);
  }
  const before = await evaluateSessionControl(db, input.workspaceId, input.sessionId, {
    workspaceControl: workspace,
  });
  if (input.expectedControlEtag && input.expectedControlEtag !== before.controlEtag) {
    throw new SessionControlConflictError();
  }

  if (input.action !== "cancel") {
    const targetSession = locks.sessions.find((session) => session.id === input.sessionId);
    if (!targetSession) {
      throw new SessionControlInvariantError(`Session ${input.sessionId} disappeared`);
    }
    const directPauseRevision = asSafeRevision(
      targetSession.directPauseRevision,
      "direct pause revision",
    );
    const changed =
      input.action === "pause"
        ? targetSession.directControlState !== "paused" ||
          directPauseRevision === null ||
          // Before Pause released waits, a paused chat could keep one.
          capacityWaitingTurns.length > 0 ||
          (await sessionPauseEffectsNeeded(db, {
            workspaceId: input.workspaceId,
            sessionId: input.sessionId,
            directPauseRevision,
          }))
        : targetSession.admissionBlock != null ||
          before.state === "paused" ||
          (await continuableWakeRepairNeeded(db, {
            workspaceId: input.workspaceId,
            rootSessionId: input.sessionId,
          }));
    if (!changed) {
      // Repeating Pause may repair a lost reconciliation wake without changing
      // control authority. The exact closed attempt still needs the existing
      // worker's Temporal and writer-set proof; this is never new turn work.
      const [quiescence] =
        input.action === "pause"
          ? await db.execute<{ needed: boolean }>(sql`
            select exists (
              select 1 from ${schema.sessionTurnAttempts} attempt
              where attempt.workspace_id = ${input.workspaceId}
                and attempt.session_id = ${input.sessionId}
                and attempt.state = 'closed'
                and attempt.quiesced_at is null
                and exists (
                  select 1 from ${schema.sessionAttemptInterruptions} interruption
                  where interruption.workspace_id = attempt.workspace_id
                    and interruption.session_id = attempt.session_id
                    and interruption.attempt_id = attempt.id
                    and interruption.state in ('settled', 'rejected_stale')
                )
            ) as needed
          `)
          : [];
      const wakeCount = quiescence?.needed ? 1 : 0;
      if (wakeCount > 0) {
        await registerSessionWorkflowWakeInTransaction(db, {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          temporalWorkflowId: targetSession.temporalWorkflowId ?? `session-${input.sessionId}`,
          reason: "session_pause_quiescence_reconciliation",
        });
      }
      const receipt = await updateSessionCommandReceiptResult(db, reserved.receipt.id, {
        result: {
          outcome: "unchanged",
          interruptionCount: 0,
          backgroundCommandCount: 0,
          wakeCount,
          cancelledSessionCount: 0,
          cancelledTurnCount: 0,
          affectedSessionEvents: [],
        },
      });
      return {
        receipt,
        control: before,
        sessionControlEventId: null,
        workspaceControlEventId: null,
        interruptionCount: 0,
        backgroundCommandCount: 0,
        wakeCount,
        cancelledSessionCount: 0,
        cancelledTurnCount: 0,
        affectedSessionEvents: [],
        workflowWake: await pendingSessionControlWorkflowWake(
          db,
          input.workspaceId,
          input.sessionId,
          wakeCount,
        ),
        outcome: "unchanged",
        replay: false,
      };
    }
  }

  const targetSession = locks.sessions.find((session) => session.id === input.sessionId);
  if (!targetSession) {
    throw new SessionControlInvariantError(`Session ${input.sessionId} disappeared`);
  }

  const revision = nextRevision(workspace);
  await advanceWorkspaceRevision(db, input.workspaceId, revision);
  const updatedRows = await db
    .update(schema.sessions)
    .set(
      input.action === "pause" || input.action === "cancel"
        ? {
            directControlState: "paused",
            ...(input.action === "cancel" ? { admissionBlock: null } : {}),
            directPauseRevision: revision,
            controlVersion: revision,
            directControlReason: input.reason ?? null,
            directControlChangedBy:
              input.actor.type === "agent_attempt"
                ? `attempt:${input.actor.attemptId}`
                : input.actor.subjectId,
            directControlChangedAt: new Date(),
            updatedAt: new Date(),
          }
        : {
            directControlState: "active",
            ...(targetSession.admissionBlock
              ? {
                  admissionBlock: null,
                  status: targetSession.admissionBlock.previousStatus,
                }
              : {}),
            directPauseRevision: null,
            subtreeRunOverrideRevision: revision,
            controlVersion: revision,
            directControlReason: input.reason ?? null,
            directControlChangedBy:
              input.actor.type === "agent_attempt"
                ? `attempt:${input.actor.attemptId}`
                : input.actor.subjectId,
            directControlChangedAt: new Date(),
            updatedAt: new Date(),
          },
    )
    .where(
      and(
        eq(schema.sessions.workspaceId, input.workspaceId),
        input.action === "cancel"
          ? inArray(schema.sessions.id, cancellationSessionIds)
          : eq(schema.sessions.id, input.sessionId),
      ),
    )
    .returning({ id: schema.sessions.id });
  const updated = updatedRows.find((row) => row.id === input.sessionId);
  if (!updated) throw new SessionControlInvariantError(`Session ${input.sessionId} disappeared`);

  const actor =
    input.actor.type === "agent_attempt"
      ? `attempt:${input.actor.attemptId}`
      : input.actor.subjectId;
  const backgroundCommandCount =
    input.action === "pause" || input.action === "cancel"
      ? await requestSessionBackgroundCommandCancellationsInTransaction(db, {
          workspaceId: input.workspaceId,
          rootSessionIds: [input.sessionId],
          subjectId: actor,
        })
      : 0;
  const workspaceControlEventId = await insertWorkspaceControlEventInTransaction(db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    revision,
    scope: "session",
    rootSessionId: input.sessionId,
    action: input.action === "cancel" ? "pause" : input.action,
    automatic: false,
    reason: input.reason ?? null,
    actor,
  });

  const interruptionCount =
    input.action === "pause" || input.action === "cancel"
      ? await interruptDescendantAttempts(db, {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          operationId: reserved.receipt.id,
          kind: "session_pause",
          controlRevision: revision,
        })
      : 0;
  const wakeCount =
    input.action === "cancel"
      ? await registerCancellationWakes(db, {
          workspaceId: input.workspaceId,
          sessionIds: cancellationSessionIds,
        })
      : input.action === "pause"
        ? await registerInterruptionWakes(db, {
            operationId: reserved.receipt.id,
            reason: "session_pause_interruption",
          })
        : await registerDescendantWakes(db, {
            workspaceId: input.workspaceId,
            sessionId: input.sessionId,
            reason: "session_resume",
          });
  const [controlEvent] = await db
    .insert(schema.sessionEvents)
    .values(
      withLosslessContentWriteVersion(
        {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          sequence: targetSession.lastSequence + 1,
          type:
            input.action === "pause" || input.action === "cancel"
              ? "session.control.paused"
              : "session.control.resumed",
          payload: {
            operationId: reserved.receipt.id,
            revision,
            actor,
            ...(input.reason ? { reason: input.reason } : {}),
            ...(input.action === "cancel" ? { terminal: true } : {}),
            interruptionCount,
          },
          occurredAt: new Date(),
        },
        "payload",
        "payloadCodecVersion",
      ),
    )
    .returning({ id: schema.sessionEvents.id });
  if (!controlEvent)
    throw new SessionControlInvariantError("Session control event was not inserted");
  await db.insert(schema.auditEvents).values(
    withLosslessContentWriteVersion(
      {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        subjectId: actor,
        action: `session.control.${input.action}`,
        targetType: "session",
        targetId: input.sessionId,
        metadata: {
          operationId: reserved.receipt.id,
          revision,
          interruptionCount,
          ...(input.actor.type === "agent_attempt"
            ? {
                callerSessionId: input.actor.sessionId,
                callerTurnId: input.actor.turnId,
                callerAttemptId: input.actor.attemptId,
                callerExecutionGeneration: input.actor.executionGeneration,
              }
            : {}),
        },
      },
      "metadata",
      "metadataCodecVersion",
    ),
  );
  const cancellation =
    input.action === "cancel"
      ? await cancelSessionSubtreeInTransaction(db, {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          rootSessionId: input.sessionId,
          sessionIds: cancellationSessionIds,
          lockedSessions: locks.sessions,
          candidateTurnIds: cancellationTurnIds,
          lockedTurns: locks.turns,
          actor,
          reason: input.reason ?? null,
          operationId: reserved.receipt.id,
          rootControlEventId: controlEvent.id,
        })
      : {
          cancelledSessionCount: 0,
          cancelledTurnCount: 0,
          affectedSessionEvents: [{ sessionId: input.sessionId, eventIds: [controlEvent.id] }],
        };
  for (const waiting of capacityWaitingTurns) {
    const released = await releaseCapacityWaitingTurnInTransaction(db, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: waiting.sessionId,
      turnId: waiting.turnId,
      trigger: "session_pause",
    });
    if (!released) continue;
    const affected = cancellation.affectedSessionEvents.find(
      (entry) => entry.sessionId === waiting.sessionId,
    );
    if (affected) affected.eventIds.push(...released.eventIds);
    else
      cancellation.affectedSessionEvents.push({
        sessionId: waiting.sessionId,
        eventIds: released.eventIds,
      });
  }
  if (input.action === "pause" && pauseParentSessionId !== null) {
    // Direct Pause only (a recursive ancestor pause never reaches this command
    // for the child), and never when the parent's own live attempt issued it:
    // that parent already knows. Human/API pauses are action-required for the
    // parent; an agent pause is informational.
    const pausedSession = locks.sessions.find((session) => session.id === input.sessionId);
    const parentSession = locks.sessions.find((session) => session.id === pauseParentSessionId);
    const issuedByParentAttempt =
      input.actor.type === "agent_attempt" && input.actor.sessionId === pauseParentSessionId;
    if (pausedSession && parentSession && !issuedByParentAttempt) {
      await enqueueChildPausedOutboxInTransaction(db, {
        workspaceId: input.workspaceId,
        childSession: pausedSession,
        parentSession,
        operationId: reserved.receipt.id,
        actorKind:
          input.actor.type === "agent_attempt"
            ? "agent"
            : input.actor.type === "service"
              ? "api"
              : "human",
        reason: input.reason ?? null,
      });
    }
  }
  const receipt = await updateSessionCommandReceiptResult(db, reserved.receipt.id, {
    controlRevision: revision,
    result: {
      outcome: "changed",
      interruptionCount,
      backgroundCommandCount,
      wakeCount,
      eventId: controlEvent.id,
      workspaceControlEventId,
      cancelledSessionCount: cancellation.cancelledSessionCount,
      cancelledTurnCount: cancellation.cancelledTurnCount,
      affectedSessionEvents: cancellation.affectedSessionEvents,
    },
  });
  const control = await evaluateSessionControl(db, input.workspaceId, input.sessionId, {
    lock: "share",
  });
  return {
    receipt,
    control,
    sessionControlEventId: controlEvent.id,
    workspaceControlEventId,
    interruptionCount,
    backgroundCommandCount,
    wakeCount,
    cancelledSessionCount: cancellation.cancelledSessionCount,
    cancelledTurnCount: cancellation.cancelledTurnCount,
    affectedSessionEvents: cancellation.affectedSessionEvents,
    workflowWake: await pendingSessionControlWorkflowWake(
      db,
      input.workspaceId,
      input.sessionId,
      wakeCount,
    ),
    outcome: "changed",
    replay: false,
  };
}

export async function autoResumeSessionBranchInTransaction(
  db: SessionActivityDatabase,
  input: {
    workspaceId: string;
    sessionId: string;
    actor: string;
    reason: "human_steer" | "service_steer" | "agent_steer";
    observedControlEtag?: string | null;
    /**
     * The admission prefix the caller already holds. A `share` admission
     * proves the branch was active under a lock that excludes every control
     * mutation, so it never needs to resume; only an `update` admission may
     * advance the workspace revision here.
     */
    admission?: WorkspaceControlAdmissionLock;
  },
): Promise<{
  revision: number;
  control: EffectiveSessionControl;
  changed: boolean;
  workspaceControlEventId: string | null;
}> {
  const workspace =
    input.admission?.control ??
    (await lockWorkspaceInferenceControl(db, input.workspaceId, "update"));
  await assertSessionBranchIsNotCancelled(db, input.workspaceId, input.sessionId);
  const before = await evaluateSessionControl(db, input.workspaceId, input.sessionId, {
    workspaceControl: workspace,
  });
  if (input.observedControlEtag && input.observedControlEtag !== before.controlEtag) {
    throw new SessionControlConflictError();
  }
  if (before.state === "active") {
    return {
      revision: asSafeRevision(workspace.revision, "workspace control revision")!,
      control: before,
      changed: false,
      workspaceControlEventId: null,
    };
  }
  if (input.admission?.mode === "share") {
    // Impossible by construction: the shared prefix observed an active branch
    // and excludes every control mutation until this transaction ends.
    throw new SessionControlInvariantError(
      `Session ${input.sessionId} became paused under a shared workspace control lock`,
    );
  }
  const revision = nextRevision(workspace);
  await advanceWorkspaceRevision(db, input.workspaceId, revision);
  await db
    .update(schema.sessions)
    .set({
      directControlState: "active",
      directPauseRevision: null,
      subtreeRunOverrideRevision: revision,
      controlVersion: revision,
      directControlReason: input.reason,
      directControlChangedBy: input.actor,
      directControlChangedAt: new Date(),
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(schema.sessions.workspaceId, input.workspaceId),
        eq(schema.sessions.id, input.sessionId),
      ),
    );
  const workspaceControlEventId = await insertWorkspaceControlEventInTransaction(db, {
    accountId: workspace.accountId,
    workspaceId: input.workspaceId,
    revision,
    scope: "session",
    rootSessionId: input.sessionId,
    action: "resume",
    automatic: true,
    reason: input.reason,
    actor: input.actor,
  });
  // The override unblocks the whole branch, exactly like an explicit Resume:
  // descendants whose workflows closed under the Pause (capacity waits, parked
  // recoveries, active goals, pending updates, decided approvals) need the
  // same fresh wake. The steered session's own input carries its wake too.
  await registerDescendantWakes(db, {
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    reason: "session_auto_resume",
  });
  return {
    revision,
    control: await evaluateSessionControl(db, input.workspaceId, input.sessionId, {
      lock: "share",
    }),
    changed: true,
    workspaceControlEventId,
  };
}
