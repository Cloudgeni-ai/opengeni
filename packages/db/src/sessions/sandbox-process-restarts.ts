import { sql } from "drizzle-orm";
import {
  type Database,
  rawRows,
  withRlsContext,
  withWorkspaceSessionActivityRls,
} from "../database";
import { lockSessionEventWriteRows } from "../session-control/write-lock";
import { SANDBOX_LIFECYCLE_WAIT_METADATA_KEY, type SandboxLifecycleWait } from "./turn-metadata";
import { enqueueSessionWorkflowWakeInTransaction } from "./workflow-wakes";

export type SessionTurnToolProgressRecoveryState = {
  /** The turn has a model tool call whose execution has no recorded result. */
  toolCallInFlight: boolean;
  /**
   * Budgeted recoveries that interrupted a tool call since the turn's last
   * tool progress (a recorded tool result) or explicit human Retry.
   */
  toolInterruptedRecoveries: number;
};

/**
 * Evidence for bounding recoveries that interrupt tool execution. Those
 * recoveries are followed by a successful model response before the tool runs
 * again, so the model-response reset alone would never exhaust their budget.
 */
export async function readSessionTurnToolProgressRecoveryState(
  db: Database,
  workspaceId: string,
  input: { sessionId: string; turnId: string },
): Promise<SessionTurnToolProgressRecoveryState> {
  return await withWorkspaceSessionActivityRls(db, workspaceId, async (scopedDb) => {
    const [row] = await rawRows<{ in_flight: boolean; recoveries: number | string }>(
      scopedDb as unknown as Database,
      sql`select
        exists (
          select 1 from session_pending_tool_calls pending
          where pending.workspace_id = ${workspaceId}
            and pending.session_id = ${input.sessionId}
            and pending.turn_id = ${input.turnId}
            and pending.result_item_ordered is null
            and pending.interruption_kind is null
        ) as in_flight,
        (
          select count(*) from session_events recovery
          where recovery.workspace_id = ${workspaceId}
            and recovery.session_id = ${input.sessionId}
            and recovery.turn_id = ${input.turnId}
            and recovery.type = 'turn.recovery.requested'
            and recovery.payload->>'toolCallInterrupted' = 'true'
            and recovery.sequence > coalesce((
              select max(progress.sequence) from session_events progress
              where progress.workspace_id = ${workspaceId}
                and progress.session_id = ${input.sessionId}
                and progress.turn_id = ${input.turnId}
                and (
                  (progress.type = 'agent.toolCall.output'
                    and coalesce(progress.payload->'recovery'->>'outcome', 'durable_result_found')
                      = 'durable_result_found')
                  or (progress.type = 'turn.recovery.requested'
                    and progress.payload->>'reason' = 'human_retry')
                )
            ), 0)
        ) as recoveries`,
    );
    return {
      toolCallInFlight: row?.in_flight === true,
      toolInterruptedRecoveries: Number(row?.recoveries ?? 0),
    };
  });
}

/** The `sandbox.operation.*` name a worker records when it restarts a turn's
 * sandbox because the sandbox could no longer start programs. */
export const SANDBOX_PROCESS_START_RESTART_OPERATION = "sandbox.process_start_restart";

/**
 * How many times this turn already restarted its sandbox because it could not
 * start programs, since the person last asked to retry it: restarts begun
 * (recorded before the restart call, so a crash still counts) and restarts
 * that completed. One refused because the sandbox is being moved (`refused`
 * on its failure) restarted nothing and does not count. The worker begins at
 * most one per turn, so a box that stays broken fails the turn instead of
 * restarting in a loop; a human Retry is a new request and may restart again.
 */
export async function countSessionTurnSandboxProcessStartRestarts(
  db: Database,
  workspaceId: string,
  input: { sessionId: string; turnId: string },
): Promise<{ started: number; completed: number }> {
  return await withWorkspaceSessionActivityRls(db, workspaceId, async (scopedDb) => {
    const [row] = await rawRows<{ started: number | string; completed: number | string }>(
      scopedDb as unknown as Database,
      sql`select
          count(*) filter (where restart.type = 'sandbox.operation.started')
            - count(*) filter (where restart.type = 'sandbox.operation.failed'
              and restart.payload->>'refused' = 'true') as started,
          count(*) filter (where restart.type = 'sandbox.operation.completed') as completed
        from session_events restart
        where restart.workspace_id = ${workspaceId}
          and restart.session_id = ${input.sessionId}
          and restart.turn_id = ${input.turnId}
          and restart.type in ('sandbox.operation.started', 'sandbox.operation.completed',
            'sandbox.operation.failed')
          and restart.payload->>'name' = ${SANDBOX_PROCESS_START_RESTART_OPERATION}
          and restart.sequence > coalesce((
            select max(retry.sequence) from session_events retry
            where retry.workspace_id = ${workspaceId}
              and retry.session_id = ${input.sessionId}
              and retry.turn_id = ${input.turnId}
              and retry.type = 'turn.recovery.requested'
              and retry.payload->>'reason' = 'human_retry'
          ), 0)`,
    );
    return { started: Number(row?.started ?? 0), completed: Number(row?.completed ?? 0) };
  });
}

/**
 * Ask the lease to replace one exact live box whose programs cannot start
 * (Modal: its /bin/sh is gone). The same operator rotation an image conflict
 * requests: new arrivals are fenced instead of reusing the box, the drain
 * grace is zero once its last holder leaves, and the reaper saves /workspace
 * with the provider's own snapshot before ending the box, so the next acquire
 * restores a fresh one. A box whose save fails stays draining under the
 * existing capture policy, and arrivals keep waiting instead of reusing it.
 * Null when the lease no longer names this box (another epoch or instance, or
 * not live): nothing is changed.
 */
export async function requestSandboxProcessStartReplacement(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sandboxGroupId: string;
    leaseEpoch: number;
    instanceId: string;
  },
): Promise<{
  sandboxGroupId: string;
  leaseEpoch: number;
  instanceId: string;
  liveness: "warm" | "draining";
} | null> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const rows = await rawRows<{
        lease_epoch: number | string;
        instance_id: string;
        liveness: "warm" | "draining";
      }>(
        scopedDb as unknown as Database,
        sql`update sandbox_leases set
            rotation_requested_at = coalesce(rotation_requested_at, now()),
            rotation_reason = coalesce(rotation_reason, 'operator'),
            expires_at = least(expires_at, now()),
            updated_at = now()
          where account_id = ${input.accountId}
            and workspace_id = ${input.workspaceId}
            and sandbox_group_id = ${input.sandboxGroupId}
            and lease_epoch = ${input.leaseEpoch}
            and instance_id = ${input.instanceId}
            and liveness in ('warm', 'draining')
          returning lease_epoch, instance_id, liveness`,
      );
      const row = rows[0];
      return row
        ? {
            sandboxGroupId: input.sandboxGroupId,
            leaseEpoch: Number(row.lease_epoch),
            instanceId: row.instance_id,
            liveness: row.liveness,
          }
        : null;
    },
  );
}

/** The box a turn asked to replace because it could not start programs. */
export type SandboxProcessStartReplacementTarget = {
  sandboxGroupId: string;
  leaseEpoch: number;
};

/** Turn metadata naming a box that could not start programs and whose save
 * failed while the turn waited on its replacement. */
export const SANDBOX_BOX_NOT_SAVED_METADATA_KEY = "sandboxBoxNotSaved";

/**
 * The box a drain could not save while this turn waited on its replacement
 * (it could not start programs), as recorded by
 * {@link releaseSandboxProcessStartReplacementWaiters}. It holds across a
 * person's retry: a retry fenced by the same unsaved box stops at once. Null
 * when no such save failed while the turn waited.
 */
export async function readSessionTurnSandboxBoxNotSaved(
  db: Database,
  workspaceId: string,
  input: { sessionId: string; turnId: string },
): Promise<SandboxProcessStartReplacementTarget | null> {
  return await withWorkspaceSessionActivityRls(db, workspaceId, async (scopedDb) => {
    const [row] = await rawRows<{ sandbox_group_id: string | null; lease_epoch: string | null }>(
      scopedDb as unknown as Database,
      sql`select turn.metadata->${SANDBOX_BOX_NOT_SAVED_METADATA_KEY}->>'sandboxGroupId' as sandbox_group_id,
          turn.metadata->${SANDBOX_BOX_NOT_SAVED_METADATA_KEY}->>'leaseEpoch' as lease_epoch
        from session_turns turn
        where turn.workspace_id = ${workspaceId}
          and turn.session_id = ${input.sessionId}
          and turn.id = ${input.turnId}
        limit 1`,
    );
    const leaseEpoch = Number(row?.lease_epoch);
    return row?.sandbox_group_id && Number.isSafeInteger(leaseEpoch) && leaseEpoch >= 0
      ? { sandboxGroupId: row.sandbox_group_id, leaseEpoch }
      : null;
  });
}

/**
 * A drain could not save a box that a turn asked to replace because it could
 * not start programs. No turn should wait, possibly until the provider's
 * lifetime limit, on a save that keeps failing: every turn waiting on that
 * box's rotation has its wait cleared, is marked with the unsaved box, and is
 * woken, so its next attempt stops with clear copy (failure settlement). The
 * box stays fenced and its drain keeps retrying under the existing policy.
 * Only a rotation some turn requested for this exact box (its process-start
 * restart event names the group and epoch) releases anyone. Returns how many
 * turns were released. The waiting sessions and turns are locked in the
 * canonical event-write order (sessions, then turns, each in id order) before
 * the waits are cleared, and the waiters are woken in session-id order. The
 * turn update's archive guard locks the parent session, so locking a turn first
 * would invert that order and could deadlock with any ordinary writer.
 */
export async function releaseSandboxProcessStartReplacementWaiters(
  db: Database,
  input: { workspaceId: string; sandboxGroupId: string; leaseEpoch: number },
): Promise<number> {
  const waitJson = JSON.stringify({
    [SANDBOX_LIFECYCLE_WAIT_METADATA_KEY]: {
      version: 1,
      sandboxGroupId: input.sandboxGroupId,
      leaseEpoch: input.leaseEpoch,
      reason: "rotation_in_progress",
    } satisfies SandboxLifecycleWait,
  });
  const notSavedJson = JSON.stringify({
    [SANDBOX_BOX_NOT_SAVED_METADATA_KEY]: {
      version: 1,
      sandboxGroupId: input.sandboxGroupId,
      leaseEpoch: input.leaseEpoch,
    },
  });
  const waitingOnThisBox = sql`session.workspace_id = ${input.workspaceId}
    and session.sandbox_group_id = ${input.sandboxGroupId}
    and session.status = 'recovering'
    and turn.workspace_id = session.workspace_id
    and turn.session_id = session.id
    and turn.id = session.active_turn_id
    and turn.status = 'recovering'
    and turn.metadata @> ${waitJson}::jsonb`;
  return await withWorkspaceSessionActivityRls(db, input.workspaceId, async (scopedDb) =>
    scopedDb.transaction(async (txRaw) => {
      const tx = txRaw as unknown as Database;
      // Find the waiters without locking anything.
      const candidates = await rawRows<{ session_id: string; turn_id: string }>(
        tx,
        sql`select session.id as session_id, turn.id as turn_id
          from sessions session, session_turns turn
          where ${waitingOnThisBox}
            and exists (
              select 1 from sessions requester
              join session_events restart
                on restart.workspace_id = requester.workspace_id
                and restart.session_id = requester.id
              where requester.workspace_id = ${input.workspaceId}
                and requester.sandbox_group_id = ${input.sandboxGroupId}
                and restart.type = 'sandbox.operation.started'
                and restart.payload->>'name' = ${SANDBOX_PROCESS_START_RESTART_OPERATION}
                and restart.payload->>'sandboxGroupId' = ${input.sandboxGroupId}
                and restart.payload->>'leaseEpoch' = ${String(input.leaseEpoch)}
            )`,
      );
      if (candidates.length === 0) return 0;
      const turnIds = [...new Set(candidates.map((row) => row.turn_id))].sort();
      await lockSessionEventWriteRows(tx, {
        workspaceId: input.workspaceId,
        controlLock: "share",
        rowProjection: "event",
        sessionIds: candidates.map((row) => row.session_id),
        turnIds,
      });
      // Re-check under the locks: a waiter may have moved on meanwhile.
      const released = await rawRows<{
        account_id: string;
        session_id: string;
        temporal_workflow_id: string | null;
      }>(
        tx,
        sql`update session_turns turn
          set metadata = (turn.metadata - ${SANDBOX_LIFECYCLE_WAIT_METADATA_KEY})
              || ${notSavedJson}::jsonb,
            version = turn.version + 1,
            updated_at = now()
          from sessions session
          where ${waitingOnThisBox}
            and turn.id = any(${`{${turnIds.join(",")}}`}::uuid[])
          returning session.account_id, session.id as session_id,
            session.temporal_workflow_id`,
      );
      released.sort((left, right) => (left.session_id < right.session_id ? -1 : 1));
      for (const waiter of released) {
        await enqueueSessionWorkflowWakeInTransaction(tx, {
          accountId: waiter.account_id,
          workspaceId: input.workspaceId,
          sessionId: waiter.session_id,
          temporalWorkflowId: waiter.temporal_workflow_id ?? `session-${waiter.session_id}`,
          reason: "sandbox_lifecycle_advanced",
        });
      }
      return released.length;
    }),
  );
}
