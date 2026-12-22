import type { SessionBackgroundCommand } from "@opengeni/contracts";
import { and, eq, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, withRlsContext } from "../database";
import { mapCommand, visibleBackgroundCommand, visibleBackgroundCommandAs } from "./commands";

/** The frozen physical locator of an adopted command on a machine runner (a
 * Connected Machine or a compute sandbox). Cancellation goes only here. */
export type ConnectedCommandStopTarget = {
  controlWorkspaceId: string;
  enrollmentId: string;
  connectionInstanceId: string;
  opId: string;
};

/**
 * Move one running command to `stopping`. The reconciler owns delivery and
 * settlement; `stopTarget` lets the caller deliver the cancellation at once,
 * best effort, so a stop does not wait for the next reconciliation pass.
 */
export async function requestSessionBackgroundCommandCancellation(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    commandId: string;
    subjectId: string;
  },
): Promise<{
  command: SessionBackgroundCommand | null;
  accepted: boolean;
  stopTarget?: ConnectedCommandStopTarget;
}> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) =>
      await scopedDb.transaction(async (tx) => {
        const [current] = await tx
          .select()
          .from(schema.sessionBackgroundCommands)
          .where(
            and(
              eq(schema.sessionBackgroundCommands.workspaceId, input.workspaceId),
              eq(schema.sessionBackgroundCommands.sessionId, input.sessionId),
              eq(schema.sessionBackgroundCommands.id, input.commandId),
              visibleBackgroundCommand,
            ),
          )
          .for("update")
          .limit(1);
        if (!current) return { command: null, accepted: false };
        if (current.state !== "running") {
          return { command: mapCommand(current), accepted: false };
        }
        const [updated] = await tx
          .update(schema.sessionBackgroundCommands)
          .set({
            state: "stopping",
            cancelRequestedAt: new Date(),
            cancelRequestedBy: input.subjectId.slice(0, 1024),
            reconcileAfter: new Date(),
            reconcileClaimId: null,
            reconcileClaimedAt: null,
            updatedAt: new Date(),
          })
          .where(eq(schema.sessionBackgroundCommands.id, current.id))
          .returning();
        if (current.retainedProcessId) {
          await tx
            .update(schema.sandboxRetainedProcesses)
            .set({ reconcileAfter: new Date(), lastReconcileOutcome: "cancel_requested" })
            .where(
              and(
                eq(schema.sandboxRetainedProcesses.id, current.retainedProcessId),
                eq(schema.sandboxRetainedProcesses.state, "active"),
                sql`${schema.sandboxRetainedProcesses.reconcileClaimId} is null`,
              ),
            );
        }
        const stopTarget =
          updated!.provider === "connected_machine" &&
          updated!.controlWorkspaceId &&
          updated!.enrollmentId &&
          updated!.connectionInstanceId &&
          updated!.opId
            ? {
                controlWorkspaceId: updated!.controlWorkspaceId,
                enrollmentId: updated!.enrollmentId,
                connectionInstanceId: updated!.connectionInstanceId,
                opId: updated!.opId,
              }
            : undefined;
        return {
          command: mapCommand(updated!),
          accepted: true,
          ...(stopTarget ? { stopTarget } : {}),
        };
      }),
  );
}

/**
 * Transfer every active command in one or more session subtrees to the
 * provider-neutral stopping state inside the caller's existing control
 * transaction. The workspace-control mutation already excludes concurrent
 * session-tree changes, so the recursive walk and state transition are one
 * atomic Pause/Cancel effect. Steer deliberately never calls this seam.
 */
export async function requestSessionBackgroundCommandCancellationsInTransaction(
  db: Database,
  input: {
    workspaceId: string;
    rootSessionIds: string[];
    subjectId: string;
  },
): Promise<number> {
  const rootSessionIds = [...new Set(input.rootSessionIds)];
  if (rootSessionIds.length === 0) return 0;
  const rows = await db.execute<{ commandCount: number | string }>(sql`
    with recursive roots(id) as (
      values ${sql.join(
        rootSessionIds.map((sessionId) => sql`(${sessionId}::uuid)`),
        sql`, `,
      )}
    ), subtree(id, path, cycle) as (
      select session.id, array[session.id]::uuid[], false
      from roots root
      join ${schema.sessions} session
        on session.workspace_id = ${input.workspaceId}
       and session.id = root.id
      union all
      select child.id, parent.path || child.id, child.id = any(parent.path)
      from subtree parent
      join ${schema.sessions} child
        on child.workspace_id = ${input.workspaceId}
       and child.parent_session_id = parent.id
      where not parent.cycle
    ), stopped as (
      update ${schema.sessionBackgroundCommands} command set
        state = 'stopping',
        cancel_requested_at = clock_timestamp(),
        cancel_requested_by = left(${input.subjectId}, 1024),
        reconcile_after = clock_timestamp(),
        reconcile_claim_id = null,
        reconcile_claimed_at = null,
        updated_at = clock_timestamp()
      where command.workspace_id = ${input.workspaceId}
        and command.session_id in (select id from subtree where not cycle)
        and command.state = 'running'
        and ${visibleBackgroundCommandAs("command")}
      returning command.retained_process_id
    ), nudged as (
      update ${schema.sandboxRetainedProcesses} process set
        reconcile_after = clock_timestamp(),
        reconcile_claim_id = null,
        reconcile_claimed_at = null,
        last_reconcile_outcome = 'cancel_requested'
      where process.id in (
        select stopped.retained_process_id
        from stopped
        where stopped.retained_process_id is not null
      )
        and process.state = 'active'
      returning process.id
    )
    select count(*)::integer as "commandCount" from stopped
  `);
  return Number(rows[0]?.commandCount ?? 0);
}

/** Workspace Pause owns every active command in that workspace. */
export async function requestWorkspaceBackgroundCommandCancellationsInTransaction(
  db: Database,
  input: { workspaceId: string; subjectId: string },
): Promise<number> {
  const rows = await db.execute<{ commandCount: number | string }>(sql`
    with stopped as (
      update ${schema.sessionBackgroundCommands} command set
        state = 'stopping',
        cancel_requested_at = clock_timestamp(),
        cancel_requested_by = left(${input.subjectId}, 1024),
        reconcile_after = clock_timestamp(),
        reconcile_claim_id = null,
        reconcile_claimed_at = null,
        updated_at = clock_timestamp()
      where command.workspace_id = ${input.workspaceId}
        and command.state = 'running'
        and ${visibleBackgroundCommandAs("command")}
      returning command.retained_process_id
    ), nudged as (
      update ${schema.sandboxRetainedProcesses} process set
        reconcile_after = clock_timestamp(),
        reconcile_claim_id = null,
        reconcile_claimed_at = null,
        last_reconcile_outcome = 'cancel_requested'
      where process.id in (
        select stopped.retained_process_id
        from stopped
        where stopped.retained_process_id is not null
      )
        and process.state = 'active'
      returning process.id
    )
    select count(*)::integer as "commandCount" from stopped
  `);
  return Number(rows[0]?.commandCount ?? 0);
}
