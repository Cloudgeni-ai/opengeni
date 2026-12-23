import { boundWorkspaceControlEvent } from "@opengeni/contracts";
import { and, eq, sql } from "drizzle-orm";
import * as schema from "../schema";
import { releaseCapacityWaitingTurnInTransaction } from "../capacity-wait-release";
import type { Database, SessionActivityDatabase } from "../database";
import { requestWorkspaceBackgroundCommandCancellationsInTransaction } from "../session-background-commands/cancellation";
import { visibleBackgroundCommandAs } from "../session-background-commands/commands";
import { loadCapacityWaitingTurns } from "./cancellation";
import {
  canonicalSessionCommandHash,
  reserveSessionCommandReceipt,
  updateSessionCommandReceiptResult,
} from "./command-receipts";
import { SessionControlConflictError, SessionControlInvariantError } from "./errors";
import { interruptWorkspaceAttempts } from "./interruptions";
import {
  type EffectiveControlState,
  type SessionCommandActor,
  type SessionCommandReceiptRow,
  asSafeRevision,
} from "./types";
import {
  continuableWakeRepairNeeded,
  nextRevision,
  registerInterruptionWakes,
  registerWorkspaceWakes,
} from "./wakes";
import { lockWorkspaceInferenceControl } from "./workspace-lock";
import { lockSessionEventWriteRows } from "./write-lock";
import { utf8ByteLength } from "@opengeni/contracts/values";

async function workspacePauseEffectsNeeded(
  db: Database,
  input: { workspaceId: string; workspacePauseRevision: number },
): Promise<boolean> {
  const rows = await db.execute<{ needed: boolean }>(sql`
    select exists (
      select 1
      from ${schema.sessions} session
      where session.workspace_id = ${input.workspaceId}
        and session.subtree_run_override_revision > ${input.workspacePauseRevision}
      union all
      select 1
      from ${schema.sessionTurnAttempts} attempt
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
      where command.workspace_id = ${input.workspaceId}
        and command.state = 'running'
        and ${visibleBackgroundCommandAs("command")}
    ) as needed
  `);
  return rows[0]?.needed ?? false;
}

export type WorkspaceControlMutationResult = {
  receipt: SessionCommandReceiptRow;
  revision: number;
  workspaceControlEventId: string | null;
  workspaceState: EffectiveControlState;
  interruptionCount: number;
  backgroundCommandCount: number;
  wakeCount: number;
  /** Session events the mutation appended (Pause releasing capacity waits), for live fanout. */
  affectedSessionEvents: Array<{ sessionId: string; eventIds: string[] }>;
  outcome: "changed" | "unchanged" | "replayed";
  replay: boolean;
};

export async function mutateWorkspaceControlInTransaction(
  db: SessionActivityDatabase,
  input: {
    accountId: string;
    workspaceId: string;
    actor: SessionCommandActor;
    operationKey: string;
    action: "pause" | "resume";
    reason?: string | null;
    /** Internal timer executor retains/replaces its own timer atomically. */
    timerExecution?: boolean;
    expectedRevision?: number | null;
    /** Request-scoped callers bound the control prefix wait; lifecycle callers omit it. */
    controlLockTimeoutMs?: number;
  },
): Promise<WorkspaceControlMutationResult> {
  const workspace = await lockWorkspaceInferenceControl(db, input.workspaceId, "update", {
    ...(input.controlLockTimeoutMs !== undefined
      ? { lockTimeoutMs: input.controlLockTimeoutMs }
      : {}),
  });
  const currentRevision = asSafeRevision(workspace.revision, "workspace control revision")!;
  const hash = canonicalSessionCommandHash({
    action: input.action,
    reason: input.reason ?? null,
    expectedRevision: input.expectedRevision ?? null,
  });
  const reserved = await reserveSessionCommandReceipt(db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    actor: input.actor,
    action: `workspace.${input.action}`,
    targetSessionId: null,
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
        "Replayed workspace control receipt has no applied control revision",
      );
    }
    const workspaceControlEventId = unchanged
      ? null
      : String(reserved.receipt.result.workspaceControlEventId ?? "");
    if (!unchanged && !workspaceControlEventId) {
      throw new SessionControlInvariantError("Replayed workspace control receipt has no event");
    }
    return {
      receipt: reserved.receipt,
      revision:
        reserved.receipt.appliedControlRevision === null
          ? currentRevision
          : Number(reserved.receipt.appliedControlRevision),
      workspaceControlEventId: workspaceControlEventId || null,
      workspaceState: workspace.workspaceState === "paused" ? "paused" : "active",
      interruptionCount: Number(reserved.receipt.result.interruptionCount ?? 0),
      backgroundCommandCount: Number(reserved.receipt.result.backgroundCommandCount ?? 0),
      wakeCount: Number(reserved.receipt.result.wakeCount ?? 0),
      affectedSessionEvents: Array.isArray(reserved.receipt.result.affectedSessionEvents)
        ? (reserved.receipt.result.affectedSessionEvents as Array<{
            sessionId: string;
            eventIds: string[];
          }>)
        : [],
      outcome: "replayed",
      replay: true,
    };
  }
  if (input.expectedRevision !== null && input.expectedRevision !== undefined) {
    if (input.expectedRevision !== currentRevision) throw new SessionControlConflictError();
  }

  // The workspace control lock held above keeps any new wait from arming
  // until this commit.
  const capacityWaitingTurns =
    input.action === "pause" ? await loadCapacityWaitingTurns(db, input.workspaceId, null) : [];
  const workspacePauseRevision = asSafeRevision(
    workspace.workspacePauseRevision,
    "workspace pause revision",
  );
  const changed =
    (!input.timerExecution && workspace.timerId != null) ||
    (input.action === "pause"
      ? workspace.workspaceState !== "paused" ||
        workspacePauseRevision === null ||
        // Before Pause released waits, a paused workspace could keep them.
        capacityWaitingTurns.length > 0 ||
        (await workspacePauseEffectsNeeded(db, {
          workspaceId: input.workspaceId,
          workspacePauseRevision,
        }))
      : workspace.workspaceState !== "active" ||
        (await continuableWakeRepairNeeded(db, {
          workspaceId: input.workspaceId,
          rootSessionId: null,
        })));
  if (!changed) {
    const receipt = await updateSessionCommandReceiptResult(db, reserved.receipt.id, {
      result: {
        outcome: "unchanged",
        interruptionCount: 0,
        backgroundCommandCount: 0,
        wakeCount: 0,
      },
    });
    return {
      receipt,
      revision: currentRevision,
      workspaceControlEventId: null,
      workspaceState: workspace.workspaceState === "paused" ? "paused" : "active",
      interruptionCount: 0,
      backgroundCommandCount: 0,
      wakeCount: 0,
      affectedSessionEvents: [],
      outcome: "unchanged",
      replay: false,
    };
  }

  const revision = nextRevision(workspace);
  const actor =
    input.actor.type === "agent_attempt"
      ? `attempt:${input.actor.attemptId}`
      : input.actor.subjectId;
  const backgroundCommandCount =
    input.action === "pause"
      ? await requestWorkspaceBackgroundCommandCancellationsInTransaction(db, {
          workspaceId: input.workspaceId,
          subjectId: actor,
        })
      : 0;
  const [updated] = await db
    .update(schema.workspaceInferenceControls)
    .set({
      ...(!input.timerExecution ? clearWorkspaceTimerFields : {}),
      revision,
      workspaceState: input.action === "pause" ? "paused" : "active",
      workspacePauseRevision: input.action === "pause" ? revision : null,
      reason: input.reason ?? null,
      changedBy: actor,
      changedAt: new Date(),
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(schema.workspaceInferenceControls.workspaceId, input.workspaceId),
        eq(schema.workspaceInferenceControls.revision, currentRevision),
      ),
    )
    .returning({ workspaceId: schema.workspaceInferenceControls.workspaceId });
  if (!updated) {
    throw new SessionControlInvariantError("Workspace control did not mutate exactly once");
  }
  const workspaceControlEventId = await insertWorkspaceControlEventInTransaction(db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    revision,
    scope: "workspace",
    rootSessionId: null,
    action: input.action,
    automatic: input.timerExecution === true,
    reason: input.reason ?? null,
    actor,
  });
  const interruptionCount =
    input.action === "pause"
      ? await interruptWorkspaceAttempts(db, {
          workspaceId: input.workspaceId,
          operationId: reserved.receipt.id,
          controlRevision: revision,
        })
      : 0;
  // Pause stops the capacity waits it pauses, exactly as a chat's Pause does
  // (a wait has no attempt to interrupt): each waiting turn is released, its
  // person's "continues by itself" notice withdrawn, and Resume continues it.
  const affectedSessionEvents: Array<{ sessionId: string; eventIds: string[] }> = [];
  if (capacityWaitingTurns.length > 0) {
    await lockSessionEventWriteRows(db, {
      rowProjection: "event",
      workspaceId: input.workspaceId,
      controlLock: "already_locked",
      sessionIds: capacityWaitingTurns.map((row) => row.sessionId),
      turnIds: capacityWaitingTurns.map((row) => row.turnId),
    });
  }
  for (const waiting of capacityWaitingTurns) {
    const released = await releaseCapacityWaitingTurnInTransaction(db, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: waiting.sessionId,
      turnId: waiting.turnId,
      trigger: "session_pause",
    });
    if (released)
      affectedSessionEvents.push({ sessionId: waiting.sessionId, eventIds: released.eventIds });
  }
  const wakeCount =
    // Each release registered its own workflow wake.
    affectedSessionEvents.length +
    (input.action === "pause"
      ? await registerInterruptionWakes(db, {
          operationId: reserved.receipt.id,
          reason: "workspace_pause_interruption",
        })
      : await registerWorkspaceWakes(db, {
          workspaceId: input.workspaceId,
          reason: "workspace_resume",
        }));
  const receipt = await updateSessionCommandReceiptResult(db, reserved.receipt.id, {
    controlRevision: revision,
    result: {
      outcome: "changed",
      interruptionCount,
      backgroundCommandCount,
      wakeCount,
      workspaceControlEventId,
      affectedSessionEvents,
    },
  });
  return {
    receipt,
    revision,
    workspaceControlEventId,
    workspaceState: input.action === "pause" ? "paused" : "active",
    interruptionCount,
    backgroundCommandCount,
    wakeCount,
    affectedSessionEvents,
    outcome: "changed",
    replay: false,
  };
}

export async function insertWorkspaceControlEventInTransaction(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    revision: number;
    scope: "workspace" | "session";
    rootSessionId: string | null;
    action: "pause" | "resume" | "timer_set" | "timer_cancelled";
    automatic: boolean;
    reason: string | null;
    actor: string;
  },
): Promise<string> {
  const projected = boundWorkspaceControlEvent(
    {
      id: crypto.randomUUID(),
      workspaceId: input.workspaceId,
      sequence: input.revision,
      revision: input.revision,
      type: "workspace.control.changed",
      scope: input.scope,
      rootSessionId: input.rootSessionId,
      action: input.action,
      automatic: input.automatic,
      reason: input.reason,
      actor: input.actor,
      occurredAt: new Date(0).toISOString(),
    },
    { surface: "durable_control" },
  );
  const field = (name: "reason" | "actor") =>
    projected.truncation?.fields.find((candidate) => candidate.field === name);
  const [event] = await db
    .insert(schema.workspaceControlEvents)
    .values({
      ...input,
      reason: projected.reason,
      reasonOriginalBytes:
        input.reason === null
          ? null
          : (field("reason")?.originalBytes ?? utf8ByteLength(projected.reason!)),
      actor: projected.actor,
      actorOriginalBytes: field("actor")?.originalBytes ?? utf8ByteLength(projected.actor),
    })
    .returning({ id: schema.workspaceControlEvents.id });
  if (!event) {
    throw new SessionControlInvariantError("Workspace control event was not inserted");
  }
  return event.id;
}

export const clearWorkspaceTimerFields = {
  timerId: null,
  timerAction: null,
  timerDueAt: null,
  timerPauseForSeconds: null,
  timerPauseRevision: null,
};
