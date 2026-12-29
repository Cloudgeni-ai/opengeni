import { and, eq, gt, ne, or, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, withRlsContext } from "../database";
import { type AgentUpdateStatus, type EnrollmentRecord, mapEnrollment } from "./enrollment-rows";

/** Refresh the exact running agent build/capabilities from an authoritative
 * process Hello. An update becomes succeeded only when the successor reports
 * BOTH the requested version and the artifact digest its managed-update receipt
 * recorded for that version. Merely reaching `restarting` never counts as
 * success.
 *
 * The updater is process-global: one agent process serves every enrollment it
 * is linked to, so only one of them owns the operation that installs a build,
 * and the others are refused or postponed while it runs. The receipt therefore
 * proves the target for every enrollment of that process, whichever operation
 * installed it, and settles a pending, postponed or failed update whose target
 * is now running. */
export async function setEnrollmentAgentRuntime(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    enrollmentId: string;
    connectionInstanceId: string;
    agentVersion: string | null;
    binarySha256: string | null;
    updateChannel: "stable" | "beta" | null;
    capabilities: Record<string, boolean>;
    /** Omitted when an older or malformed Hello did not report a usable root. */
    workspaceRoot?: string;
    completedUpdate: {
      operationId: string;
      targetVersion: string;
      binarySha256: string;
    } | null;
  },
): Promise<{ updated: boolean; updateCompleted: boolean }> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const now = new Date();
      const completedTargetVersion = input.completedUpdate?.targetVersion ?? null;
      const completedBinarySha256 = input.completedUpdate?.binarySha256 ?? null;
      const activeUpdate = sql`${schema.enrollments.agentUpdateStatus} in (
        'requested', 'accepted', 'waiting_for_idle', 'downloading', 'verifying',
        'applying', 'restarting'
      )`;
      // No receipt (manual install or ordinary restart) is false, not SQL NULL:
      // the negation below must still settle the replaced process's operation.
      const successorProvesCompletion = sql`coalesce((
        (${activeUpdate} or ${schema.enrollments.agentUpdateStatus} = 'failed')
        and ${schema.enrollments.agentUpdateTargetVersion} = ${completedTargetVersion}
        and ${schema.enrollments.agentUpdateTargetVersion} = ${input.agentVersion}
        and ${completedBinarySha256} = ${input.binarySha256}
      ), false)`;
      const acceptingProcessWasReplaced = sql`(
        ${activeUpdate}
        and ${schema.enrollments.agentUpdateConnectionInstanceId}
          is distinct from ${input.connectionInstanceId}
        and not ${successorProvesCompletion}
      )`;
      const rows = await scopedDb
        .update(schema.enrollments)
        .set({
          agentVersion: input.agentVersion,
          agentBinarySha256: input.binarySha256,
          agentUpdateChannel: input.updateChannel,
          agentCapabilities: input.capabilities,
          ...(input.workspaceRoot !== undefined ? { workspaceRoot: input.workspaceRoot } : {}),
          // Success is derived atomically from the successor's durable updater
          // receipt + exact running build. If another process replaced the
          // accepting one without that proof, fail retryably instead of leaving
          // the dashboard stuck forever.
          agentUpdateStatus: sql`case
            when ${successorProvesCompletion} then 'succeeded'
            when ${acceptingProcessWasReplaced} then 'failed'
            else ${schema.enrollments.agentUpdateStatus}
          end`,
          agentUpdateExpectedBinarySha256: sql`case
            when ${successorProvesCompletion} then ${completedBinarySha256}
            else ${schema.enrollments.agentUpdateExpectedBinarySha256}
          end`,
          agentUpdateErrorCode: sql`case
            when ${successorProvesCompletion} then null
            when ${acceptingProcessWasReplaced} then 'accepting_process_replaced'
            else ${schema.enrollments.agentUpdateErrorCode}
          end`,
          agentUpdateBlockers: sql`case
            when ${successorProvesCompletion} or ${acceptingProcessWasReplaced} then '[]'::jsonb
            else ${schema.enrollments.agentUpdateBlockers}
          end`,
          agentUpdateRetryable: sql`case
            when ${successorProvesCompletion} then false
            when ${acceptingProcessWasReplaced} then true
            else ${schema.enrollments.agentUpdateRetryable}
          end`,
          agentUpdateRolledBack: sql`case
            when ${successorProvesCompletion} then false
            else ${schema.enrollments.agentUpdateRolledBack}
          end`,
          agentUpdateCompletedAt: sql`case
            when ${successorProvesCompletion} or ${acceptingProcessWasReplaced}
              then ${now.toISOString()}::timestamptz
            else ${schema.enrollments.agentUpdateCompletedAt}
          end`,
          agentUpdateUpdatedAt: sql`case
            when ${successorProvesCompletion} or ${acceptingProcessWasReplaced}
              then ${now.toISOString()}::timestamptz
            else ${schema.enrollments.agentUpdateUpdatedAt}
          end`,
          updatedAt: now,
        })
        .where(
          and(
            eq(schema.enrollments.workspaceId, input.workspaceId),
            eq(schema.enrollments.id, input.enrollmentId),
            eq(schema.enrollments.status, "active"),
            eq(schema.enrollments.connectionInstanceId, input.connectionInstanceId),
            gt(schema.enrollments.connectionLeaseExpiresAt, sql`clock_timestamp()`),
            or(
              sql`${schema.enrollments.agentVersion} is distinct from ${input.agentVersion}`,
              sql`${schema.enrollments.agentBinarySha256} is distinct from ${input.binarySha256}`,
              sql`${schema.enrollments.agentUpdateChannel} is distinct from ${input.updateChannel}`,
              sql`${schema.enrollments.agentCapabilities} is distinct from ${JSON.stringify(input.capabilities)}::jsonb`,
              ...(input.workspaceRoot !== undefined
                ? [sql`${schema.enrollments.workspaceRoot} is distinct from ${input.workspaceRoot}`]
                : []),
              successorProvesCompletion,
              acceptingProcessWasReplaced,
            ),
          ),
        )
        .returning({
          id: schema.enrollments.id,
          updateStatus: schema.enrollments.agentUpdateStatus,
          completedAt: schema.enrollments.agentUpdateCompletedAt,
        });
      return {
        updated: rows.length > 0,
        updateCompleted: rows[0]?.updateStatus === "succeeded" && rows[0].completedAt !== null,
      };
    },
  );
}

/** Atomically reserve the one process-global update slot on an exact live
 * runner generation. An in-flight operation is never overwritten. */
export async function beginEnrollmentAgentUpdate(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    enrollmentId: string;
    connectionInstanceId: string;
    connectionGeneration: number;
    operationId: string;
    targetVersion: string;
    /** Announce that this update closes the machine's managed browsers at
     * this time, or clear an announcement (null). Otherwise an announced time
     * is kept while the run continues. */
    browsersCloseAt?: Date | null;
    /** For a postponement for browsers in use: `start` keeps the run's wait
     * or begins it now, `restart` begins it again now. Otherwise the wait is
     * kept while the run continues. */
    browsersWait?: "start" | "restart";
    /** The target is newer than the one the latest attempt was for, so the
     * run's failed attempts no longer count. */
    newerTarget?: boolean;
    /** Reserve only while the machine's latest operation is still this one
     * (null: none), so a decision made from an older read of the machine
     * never replaces a newer record. */
    expectedOperationId?: string | null;
    /** Also replace an unfinished operation whose last progress is at or
     * before this time: its runner was asked and has not been heard from
     * since, so it is treated as lost. A fresh progress event moves the
     * operation past this time and keeps it. */
    replaceUnfinishedBefore?: Date;
  },
): Promise<EnrollmentRecord | null> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const now = new Date();
      // A run of unsuccessful attempts continues while the latest one failed
      // retryably or was postponed (`update_busy_*`); a success, a
      // non-retryable failure or a first attempt starts a new one.
      const previousFailureWasBusy = sql`starts_with(coalesce(${schema.enrollments.agentUpdateErrorCode}, ''), 'update_busy')`;
      const continuesRun = sql`(${schema.enrollments.agentUpdateStatus} = 'failed'
        and (${schema.enrollments.agentUpdateRetryable} or ${previousFailureWasBusy}))`;
      const nowSql = sql`${now.toISOString()}::timestamptz`;
      const rows = await scopedDb
        .update(schema.enrollments)
        .set({
          agentUpdateOperationId: input.operationId,
          agentUpdateStatus: "requested",
          agentUpdateTargetVersion: input.targetVersion,
          agentUpdateExpectedBinarySha256: null,
          agentUpdateErrorCode: null,
          agentUpdateBlockers: [],
          agentUpdateRetryable: false,
          agentUpdateRolledBack: false,
          agentUpdateConnectionInstanceId: input.connectionInstanceId,
          agentUpdateConnectionGeneration: input.connectionGeneration,
          agentUpdateRequestedAt: now,
          agentUpdateUpdatedAt: now,
          agentUpdateCompletedAt: null,
          agentUpdateBrowsersWaitSince:
            input.browsersWait === "restart"
              ? now
              : input.browsersWait === "start"
                ? sql`case
                    when ${continuesRun}
                      then coalesce(${schema.enrollments.agentUpdateBrowsersWaitSince}, ${nowSql})
                    else ${nowSql}
                  end`
                : sql`case
                    when ${continuesRun} then ${schema.enrollments.agentUpdateBrowsersWaitSince}
                    else null
                  end`,
          agentUpdateFailedAttempts:
            input.newerTarget === true
              ? 0
              : sql`case
                  when ${continuesRun} and not ${previousFailureWasBusy}
                    then ${schema.enrollments.agentUpdateFailedAttempts} + 1
                  when ${continuesRun}
                    then ${schema.enrollments.agentUpdateFailedAttempts}
                  else 0
                end`,
          agentUpdateBrowsersCloseAt:
            input.browsersCloseAt !== undefined
              ? input.browsersCloseAt
              : sql`case
                  when ${continuesRun} then ${schema.enrollments.agentUpdateBrowsersCloseAt}
                  else null
                end`,
          updatedAt: now,
        })
        .where(
          and(
            eq(schema.enrollments.workspaceId, input.workspaceId),
            eq(schema.enrollments.id, input.enrollmentId),
            eq(schema.enrollments.status, "active"),
            eq(schema.enrollments.connectionInstanceId, input.connectionInstanceId),
            eq(schema.enrollments.connectionGeneration, input.connectionGeneration),
            gt(schema.enrollments.connectionLeaseExpiresAt, sql`clock_timestamp()`),
            or(
              sql`${schema.enrollments.agentUpdateStatus} is null`,
              eq(schema.enrollments.agentUpdateStatus, "succeeded"),
              eq(schema.enrollments.agentUpdateStatus, "failed"),
              input.replaceUnfinishedBefore === undefined
                ? undefined
                : sql`${schema.enrollments.agentUpdateUpdatedAt} <= ${input.replaceUnfinishedBefore.toISOString()}::timestamptz`,
            ),
            input.expectedOperationId === undefined
              ? undefined
              : sql`${schema.enrollments.agentUpdateOperationId} is not distinct from ${input.expectedOperationId}::uuid`,
          ),
        )
        .returning();
      return rows[0] ? mapEnrollment(rows[0]) : null;
    },
  );
}

const AGENT_UPDATE_PROGRESS_RANK: Record<
  Exclude<AgentUpdateStatus, "requested" | "succeeded">,
  number
> = {
  accepted: 1,
  waiting_for_idle: 2,
  downloading: 3,
  verifying: 4,
  applying: 5,
  restarting: 6,
  failed: 99,
};

/** Fold one progress event/dispatch failure into the reserved update. Exact
 * operation + process authority coordinates fence stale events; monotonic rank
 * prevents reordered NATS delivery from regressing the UI. */
export async function advanceEnrollmentAgentUpdate(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    enrollmentId: string;
    connectionInstanceId: string;
    connectionGeneration: number;
    operationId: string;
    status: Exclude<AgentUpdateStatus, "requested" | "succeeded">;
    expectedBinarySha256?: string | null;
    errorCode?: string | null;
    blockers?: Array<{ kind: string; count: number }>;
    retryable?: boolean;
    rolledBack?: boolean;
  },
): Promise<{ updated: boolean }> {
  const nextRank = AGENT_UPDATE_PROGRESS_RANK[input.status];
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const now = new Date();
      const currentRank = sql<number>`case ${schema.enrollments.agentUpdateStatus}
        when 'requested' then 0
        when 'accepted' then 1
        when 'waiting_for_idle' then 2
        when 'downloading' then 3
        when 'verifying' then 4
        when 'applying' then 5
        when 'restarting' then 6
        else 100
      end`;
      const rows = await scopedDb
        .update(schema.enrollments)
        .set({
          agentUpdateStatus: input.status,
          ...(input.expectedBinarySha256 !== undefined && input.expectedBinarySha256
            ? { agentUpdateExpectedBinarySha256: input.expectedBinarySha256 }
            : {}),
          agentUpdateErrorCode: input.errorCode ?? null,
          agentUpdateBlockers: input.status === "waiting_for_idle" ? (input.blockers ?? []) : [],
          agentUpdateRetryable: input.retryable ?? false,
          agentUpdateRolledBack: input.rolledBack ?? false,
          agentUpdateUpdatedAt: now,
          ...(input.status === "failed" ? { agentUpdateCompletedAt: now } : {}),
          updatedAt: now,
        })
        .where(
          and(
            eq(schema.enrollments.workspaceId, input.workspaceId),
            eq(schema.enrollments.id, input.enrollmentId),
            eq(schema.enrollments.status, "active"),
            eq(schema.enrollments.connectionInstanceId, input.connectionInstanceId),
            eq(schema.enrollments.connectionGeneration, input.connectionGeneration),
            gt(schema.enrollments.connectionLeaseExpiresAt, sql`clock_timestamp()`),
            eq(schema.enrollments.agentUpdateOperationId, input.operationId),
            eq(schema.enrollments.agentUpdateConnectionInstanceId, input.connectionInstanceId),
            eq(schema.enrollments.agentUpdateConnectionGeneration, input.connectionGeneration),
            sql`${schema.enrollments.agentUpdateStatus} not in ('succeeded', 'failed')`,
            input.status === "failed" ? sql`true` : sql`${currentRank} <= ${nextRank}`,
          ),
        )
        .returning({ id: schema.enrollments.id });
      return { updated: rows.length > 0 };
    },
  );
}

/** Take back an operation the runner still carries after it was given up.
 *
 * The server replaces an accepted operation it has not heard from for a while
 * (see `lostAgentUpdateCutoff` in the API). An agent from before replacement
 * was possible refuses the new one as busy updating, recorded as a failed
 * `postponedErrorCode` attempt, and keeps waiting with the earlier operation,
 * whose progress the operation fence in `advanceEnrollmentAgentUpdate` then
 * discards for good. Progress for an unfinished operation from the exact
 * process and generation behind that refusal makes it the machine's update
 * again, so the dashboard shows what it is really waiting for. Fenced on the
 * refused operation, so it never displaces any other state. */
export async function adoptEnrollmentAgentUpdate(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    enrollmentId: string;
    connectionInstanceId: string;
    connectionGeneration: number;
    /** The refused operation the record holds now. */
    expectedOperationId: string;
    /** The error code recorded for the refusal. */
    postponedErrorCode: string;
    operationId: string;
    targetVersion: string;
    status: Exclude<AgentUpdateStatus, "requested" | "succeeded" | "failed">;
    errorCode?: string | null;
    blockers?: Array<{ kind: string; count: number }>;
    retryable?: boolean;
  },
): Promise<{ adopted: boolean }> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const now = new Date();
      const rows = await scopedDb
        .update(schema.enrollments)
        .set({
          agentUpdateOperationId: input.operationId,
          agentUpdateStatus: input.status,
          agentUpdateTargetVersion: input.targetVersion,
          agentUpdateExpectedBinarySha256: null,
          agentUpdateErrorCode: input.errorCode ?? null,
          agentUpdateBlockers: input.status === "waiting_for_idle" ? (input.blockers ?? []) : [],
          agentUpdateRetryable: input.retryable ?? false,
          agentUpdateRolledBack: false,
          agentUpdateUpdatedAt: now,
          agentUpdateCompletedAt: null,
          updatedAt: now,
        })
        .where(
          and(
            eq(schema.enrollments.workspaceId, input.workspaceId),
            eq(schema.enrollments.id, input.enrollmentId),
            eq(schema.enrollments.status, "active"),
            eq(schema.enrollments.connectionInstanceId, input.connectionInstanceId),
            eq(schema.enrollments.connectionGeneration, input.connectionGeneration),
            gt(schema.enrollments.connectionLeaseExpiresAt, sql`clock_timestamp()`),
            eq(schema.enrollments.agentUpdateOperationId, input.expectedOperationId),
            ne(schema.enrollments.agentUpdateOperationId, input.operationId),
            eq(schema.enrollments.agentUpdateConnectionInstanceId, input.connectionInstanceId),
            eq(schema.enrollments.agentUpdateConnectionGeneration, input.connectionGeneration),
            eq(schema.enrollments.agentUpdateStatus, "failed"),
            eq(schema.enrollments.agentUpdateErrorCode, input.postponedErrorCode),
          ),
        )
        .returning({ id: schema.enrollments.id });
      return { adopted: rows.length > 0 };
    },
  );
}
