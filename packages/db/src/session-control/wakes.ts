import { type SQL, and, eq, sql } from "drizzle-orm";
import * as schema from "../schema";
import type { Database } from "../database";
import { SessionControlInvariantError } from "./errors";
import { type SessionControlWorkflowWake, type WorkspaceControlRow, asSafeRevision } from "./types";

export function nextRevision(workspace: WorkspaceControlRow): number {
  const current = asSafeRevision(workspace.revision, "workspace control revision")!;
  if (current >= Number.MAX_SAFE_INTEGER) {
    throw new SessionControlInvariantError("Workspace control revision is exhausted");
  }
  return current + 1;
}

export async function advanceWorkspaceRevision(
  db: Database,
  workspaceId: string,
  revision: number,
): Promise<void> {
  const rows = await db
    .update(schema.workspaceInferenceControls)
    .set({ revision, updatedAt: new Date() })
    .where(
      and(
        eq(schema.workspaceInferenceControls.workspaceId, workspaceId),
        eq(schema.workspaceInferenceControls.revision, revision - 1),
      ),
    )
    .returning({ workspaceId: schema.workspaceInferenceControls.workspaceId });
  if (rows.length !== 1) {
    throw new SessionControlInvariantError(
      "Workspace control revision did not advance exactly once",
    );
  }
}

// Retained goals and pending updates can outlive execution. Apply the wake
// outbox's read-only boundary after tree traversal, both for repair and write.
function writableContinuableSessionsSql(input: {
  workspaceId: string;
  rootSessionId: string | null;
}): SQL {
  return sql`
    select candidate.*
    from opengeni_private.list_continuable_sessions(
      ${input.workspaceId}::uuid,
      ${input.rootSessionId}::uuid
    ) candidate
    join ${schema.sessions} session
      on session.workspace_id = candidate.workspace_id and session.id = candidate.session_id
    where session.content_archive_state is null and session.imported_archive_import_id is null
  `;
}

async function registerContinuableWakes(
  db: Database,
  input: { workspaceId: string; rootSessionId: string | null; reason: string },
): Promise<number> {
  const rows = await db.execute<{ wakeCount: number | string }>(sql`
    with eligible as (${writableContinuableSessionsSql(input)}), upserted as (
      insert into ${schema.sessionWorkflowWakeOutbox} (
        session_id, account_id, workspace_id, temporal_workflow_id, reason
      )
      select session_id, account_id, workspace_id, temporal_workflow_id, ${input.reason}
      from eligible
      on conflict (session_id) do update set
        wake_revision = ${schema.sessionWorkflowWakeOutbox}.wake_revision + 1,
        temporal_workflow_id = excluded.temporal_workflow_id,
        reason = excluded.reason,
        attempts = 0,
        next_attempt_at = now(),
        last_error = null,
        updated_at = now()
      returning session_id
    )
    select count(*)::bigint as "wakeCount" from upserted
  `);
  return Number(rows[0]?.wakeCount ?? 0);
}

export async function registerDescendantWakes(
  db: Database,
  input: { workspaceId: string; sessionId: string; reason: string },
): Promise<number> {
  return await registerContinuableWakes(db, {
    workspaceId: input.workspaceId,
    rootSessionId: input.sessionId,
    reason: input.reason,
  });
}

export async function registerWorkspaceWakes(
  db: Database,
  input: { workspaceId: string; reason: string },
): Promise<number> {
  return await registerContinuableWakes(db, {
    workspaceId: input.workspaceId,
    rootSessionId: null,
    reason: input.reason,
  });
}

/**
 * Pause never needs to rediscover ordinary continuable work: it closes
 * admission. Only workflows owning an interruption created by this exact
 * command must wake so they can settle their in-flight attempt. The operation
 * receipt is indexed and bounds this to the number of affected attempts rather
 * than the size or depth of the paused tree.
 */
export async function registerInterruptionWakes(
  db: Database,
  input: { operationId: string; reason: string },
): Promise<number> {
  const rows = await db.execute<{ wakeCount: number | string }>(sql`
    with eligible as (
      select distinct
        session.id as session_id,
        session.account_id,
        session.workspace_id,
        coalesce(session.temporal_workflow_id, 'session-' || session.id::text)
          as temporal_workflow_id
      from ${schema.sessionAttemptInterruptions} interruption
      join ${schema.sessions} session
        on session.workspace_id = interruption.workspace_id
       and session.id = interruption.session_id
      where interruption.operation_id = ${input.operationId}::uuid
        and interruption.state in ('pending', 'delivered', 'acknowledged')
    ), upserted as (
      insert into ${schema.sessionWorkflowWakeOutbox} (
        session_id, account_id, workspace_id, temporal_workflow_id, reason
      )
      select session_id, account_id, workspace_id, temporal_workflow_id, ${input.reason}
      from eligible
      on conflict (session_id) do update set
        wake_revision = ${schema.sessionWorkflowWakeOutbox}.wake_revision + 1,
        temporal_workflow_id = excluded.temporal_workflow_id,
        reason = excluded.reason,
        attempts = 0,
        next_attempt_at = now(),
        last_error = null,
        updated_at = now()
      returning session_id
    )
    select count(*)::bigint as "wakeCount" from upserted
  `);
  return Number(rows[0]?.wakeCount ?? 0);
}

/**
 * Terminal cancellation must wake every affected workflow, including sessions
 * parked at an approval, capacity, or other no-active-attempt boundary. Those
 * sessions have no new interruption row, so the ordinary Pause wake selector
 * cannot discover them. Signal-with-start is intentional here: a closed
 * workflow cheaply re-reads the terminal row and exits, while an open workflow
 * is released from an otherwise unbounded durable wait.
 *
 * A sub-chat whose content is already stored (or being stored) has no
 * workflow left to release and refuses new wakes, so it is left out; without
 * that, cancelling an archived chat with a stored sub-chat failed outright.
 */
export async function registerCancellationWakes(
  db: Database,
  input: { workspaceId: string; sessionIds: string[] },
): Promise<number> {
  if (input.sessionIds.length === 0) return 0;
  const sessionIds = sql.join(
    input.sessionIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  );
  const rows = await db.execute<{ wakeCount: number | string }>(sql`
    with eligible as (
      select
        session.id as session_id,
        session.account_id,
        session.workspace_id,
        coalesce(session.temporal_workflow_id, 'session-' || session.id::text)
          as temporal_workflow_id
      from ${schema.sessions} session
      where session.workspace_id = ${input.workspaceId}
        and session.id in (${sessionIds})
        and session.content_archive_state is null
    ), upserted as (
      insert into ${schema.sessionWorkflowWakeOutbox} (
        session_id, account_id, workspace_id, temporal_workflow_id, reason, control_revision
      )
      select session_id, account_id, workspace_id, temporal_workflow_id, 'session_cancelled', 1
      from eligible
      on conflict (session_id) do update set
        wake_revision = ${schema.sessionWorkflowWakeOutbox}.wake_revision + 1,
        control_revision = ${schema.sessionWorkflowWakeOutbox}.wake_revision + 1,
        temporal_workflow_id = excluded.temporal_workflow_id,
        reason = excluded.reason,
        attempts = 0,
        next_attempt_at = now(),
        last_error = null,
        updated_at = now()
      returning session_id
    )
    select count(*)::bigint as "wakeCount" from upserted
  `);
  return Number(rows[0]?.wakeCount ?? 0);
}

/** The workflow wake reason of a goal's paced idle continuation: a delayed
 * wake whose `next_attempt_at` is the continuation's deadline. */
export const GOAL_IDLE_BACKOFF_WAKE_REASON = "goal_idle_backoff";

/** Register one exact post-commit Temporal nudge without encoding eligibility in
 * the transport. The workflow re-reads canonical Postgres state; coalescing is
 * revisioned so a lost or stale delivery cannot hide a later mutation. */
export async function registerSessionWorkflowWakeInTransaction(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    temporalWorkflowId: string;
    reason: string;
    controlRequested?: boolean;
  },
): Promise<number> {
  const [row] = await db
    .insert(schema.sessionWorkflowWakeOutbox)
    .values({
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      temporalWorkflowId: input.temporalWorkflowId,
      controlRevision: input.controlRequested ? 1 : 0,
      reason: input.reason,
    })
    .onConflictDoUpdate({
      target: schema.sessionWorkflowWakeOutbox.sessionId,
      set: {
        temporalWorkflowId: input.temporalWorkflowId,
        wakeRevision: sql`${schema.sessionWorkflowWakeOutbox.wakeRevision} + 1`,
        controlRevision: input.controlRequested
          ? sql`${schema.sessionWorkflowWakeOutbox.wakeRevision} + 1`
          : sql`${schema.sessionWorkflowWakeOutbox.controlRevision}`,
        reason: input.reason,
        attempts: 0,
        nextAttemptAt: new Date(),
        lastError: null,
        updatedAt: new Date(),
      },
    })
    .returning({ wakeRevision: schema.sessionWorkflowWakeOutbox.wakeRevision });
  if (!row) {
    throw new SessionControlInvariantError(`Failed to register wake for ${input.sessionId}`);
  }
  return Number(row.wakeRevision);
}

/**
 * Internal producers share one outstanding session-level receipt. While a wake
 * remains undelivered, another update makes that same batch richer instead of
 * manufacturing another transport revision or sequential model turn.
 *
 * Producers outside the workflow should signal after commit in both cases, so
 * `shouldSignal` is always `true`; the field stays for callers that read it. An
 * undelivered row is often a delayed wake that nothing signals before its time
 * (a `wait_for_input` deadline or goal idle backoff); pulling `next_attempt_at`
 * to now alone leaves the input waiting for the periodic dispatcher. The signal
 * is only a hint: the workflow re-reads PostgreSQL, one claim consumes the
 * whole pending batch, and the admission-aware acknowledgement keeps this
 * revision open until it does. Terminal background-command settlement returns
 * its committed wakes so each settlement caller signals them after commit; the
 * dispatcher delivers any a caller could not signal.
 */
export async function registerInternalUpdateWakeInTransaction(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    temporalWorkflowId: string;
  },
): Promise<{ wakeRevision: number; shouldSignal: true }> {
  const [existing] = await db
    .select()
    .from(schema.sessionWorkflowWakeOutbox)
    .where(
      and(
        eq(schema.sessionWorkflowWakeOutbox.workspaceId, input.workspaceId),
        eq(schema.sessionWorkflowWakeOutbox.sessionId, input.sessionId),
      ),
    )
    .for("update")
    .limit(1);
  if (existing && existing.wakeRevision > existing.deliveredRevision) {
    await db
      .update(schema.sessionWorkflowWakeOutbox)
      .set({
        temporalWorkflowId: input.temporalWorkflowId,
        reason: "internal_update_batch",
        nextAttemptAt: new Date(),
        lastError: null,
        updatedAt: new Date(),
      })
      .where(eq(schema.sessionWorkflowWakeOutbox.sessionId, input.sessionId));
    return { wakeRevision: existing.wakeRevision, shouldSignal: true };
  }
  return {
    wakeRevision: await registerSessionWorkflowWakeInTransaction(db, {
      ...input,
      reason: "internal_update_batch",
    }),
    shouldSignal: true,
  };
}

export async function pendingSessionControlWorkflowWake(
  db: Database,
  workspaceId: string,
  sessionId: string,
  wakeCount: number,
): Promise<SessionControlWorkflowWake | null> {
  if (wakeCount === 0) return null;
  const [wake] = await db
    .select({
      accountId: schema.sessionWorkflowWakeOutbox.accountId,
      workspaceId: schema.sessionWorkflowWakeOutbox.workspaceId,
      sessionId: schema.sessionWorkflowWakeOutbox.sessionId,
      temporalWorkflowId: schema.sessionWorkflowWakeOutbox.temporalWorkflowId,
      wakeRevision: schema.sessionWorkflowWakeOutbox.wakeRevision,
      deliveredRevision: schema.sessionWorkflowWakeOutbox.deliveredRevision,
    })
    .from(schema.sessionWorkflowWakeOutbox)
    .where(
      and(
        eq(schema.sessionWorkflowWakeOutbox.workspaceId, workspaceId),
        eq(schema.sessionWorkflowWakeOutbox.sessionId, sessionId),
      ),
    )
    .limit(1);
  if (!wake || wake.wakeRevision <= wake.deliveredRevision) return null;
  return {
    accountId: wake.accountId,
    workspaceId: wake.workspaceId,
    sessionId: wake.sessionId,
    temporalWorkflowId: wake.temporalWorkflowId,
    wakeRevision: wake.wakeRevision,
  };
}

export async function continuableWakeRepairNeeded(
  db: Database,
  input: { workspaceId: string; rootSessionId: string | null },
): Promise<boolean> {
  const rows = await db.execute<{ needed: boolean }>(sql`
    select exists (
      select 1
      from (${writableContinuableSessionsSql(input)}) eligible
      left join ${schema.sessionWorkflowWakeOutbox} wake
        on wake.workspace_id = eligible.workspace_id
       and wake.session_id = eligible.session_id
      where wake.session_id is null
        or wake.wake_revision <= wake.delivered_revision
    ) as needed
  `);
  return rows[0]?.needed ?? false;
}
