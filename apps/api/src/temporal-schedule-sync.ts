import type { ScheduledTask } from "@opengeni/contracts";
import { ScheduledTaskScheduleUnavailableError, ScheduledTaskSyncError } from "@opengeni/core";
import {
  acknowledgeScheduledTaskScheduleReconciliation,
  getScheduledTaskForTemporalSync,
  markScheduledTaskTemporalSpecSynced,
  nestedErrorRecords,
  type Database,
} from "@opengeni/db";
import { isGrpcServiceError } from "@temporalio/client";
import { sql } from "drizzle-orm";

const LOCK_TIMEOUT = "5s";
const WRITE_TIMEOUT_MS = 5_000;

// gRPC statuses that say Temporal did not (or could not) handle the request
// right now, rather than that it refused it: unreachable frontend, request
// deadline, server overload, and aborted transactions.
const UNAVAILABLE_GRPC_STATUS_CODES = new Set([
  4, // DEADLINE_EXCEEDED
  8, // RESOURCE_EXHAUSTED
  10, // ABORTED
  14, // UNAVAILABLE
]);

/**
 * True when a Temporal call failed because the service was unreachable or did
 * not answer in time. The SDK wraps such statuses in a ServiceError whose
 * message names only the RPC (for example "Failed to describe schedule"), so
 * the gRPC status is read from the cause chain.
 */
export function isTemporalUnavailableError(error: unknown): boolean {
  for (const record of nestedErrorRecords(error)) {
    if (isGrpcServiceError(record)) return UNAVAILABLE_GRPC_STATUS_CODES.has(record.code);
  }
  return false;
}

type TemporalScheduleSyncDependencies = {
  db: Database;
  withDeadline<T>(deadline: number, work: () => Promise<T>): Promise<T>;
  upsert(task: ScheduledTask, clockRevision: number): Promise<void>;
  /** Idempotent: an absent Temporal schedule is already removed. */
  remove(temporalScheduleId: string): Promise<void>;
};

/**
 * Serialize external writes across API replicas, independently of task edits.
 * A queued sync rereads the newest committed row after acquiring this lock;
 * input snapshots never become desired state. Cleanup uses the same key, so
 * an in-flight upsert finishes before its tombstone's external deletion.
 * Failure compensation commits before releasing the lock, so a queued writer
 * cannot read the row being restored and then publish that failed edit.
 *
 * Deadlines bound both lock admission and network occupancy. A thrown network
 * error retains its unknown-outcome semantics. The save's outbox receipt
 * survives a crash, an uncertain commit or a lost Temporal acknowledgement.
 * An unreachable Temporal is reported as ScheduledTaskScheduleUnavailableError
 * so callers can keep their saved write and queue reconciliation instead.
 */
export function createTemporalScheduleSynchronizer(deps: TemporalScheduleSyncDependencies) {
  const write = async <T>(
    temporalScheduleId: string,
    work: (tx: Database) => Promise<T>,
  ): Promise<T> =>
    deps.db.transaction(async (tx) => {
      await tx.execute(sql`select set_config('lock_timeout', ${LOCK_TIMEOUT}, true)`);
      await tx.execute(sql`select pg_advisory_xact_lock(
        hashtextextended(${`scheduled-task-temporal:${temporalScheduleId}`}, 0)
      )`);
      return await work(tx);
    });

  return {
    async sync(
      task: Pick<ScheduledTask, "id" | "workspaceId" | "temporalScheduleId">,
      onFailure?: (tx: Database, error: unknown) => Promise<Error | null>,
    ) {
      const result = await write(task.temporalScheduleId, async (tx) => {
        let receiptId: string | null = null;
        let rejected: Error | null = null;
        try {
          await deps.withDeadline(Date.now() + WRITE_TIMEOUT_MS, async () => {
            const current = await getScheduledTaskForTemporalSync(tx, task.workspaceId, task.id);
            if (current && current.task.temporalScheduleId !== task.temporalScheduleId)
              throw new Error("Scheduled task Temporal identity changed");
            receiptId = current?.receiptId ?? null;
            if (!current || current.deleted || current.task.schedule.type === "manual") {
              await deps.remove(task.temporalScheduleId);
              return;
            }
            const latest = current.task;
            await deps.upsert(latest, current.clockRevision);
            // Fires of this task read when its spec was written: a spec from
            // a release without spring-forward fires, or a year old, is
            // written again (docs/scheduled-task-access.md). Temporal already
            // has the spec, so failing to record it only means a later fire
            // asks for it again; it never undoes the write (own savepoint).
            await markScheduledTaskTemporalSpecSynced(tx, {
              workspaceId: latest.workspaceId,
              taskId: latest.id,
              clockRevision: current.clockRevision,
            }).catch(() => undefined);
          });
        } catch (error) {
          const failure = isTemporalUnavailableError(error)
            ? new ScheduledTaskScheduleUnavailableError(error)
            : error;
          if (!onFailure) return { error: failure };
          rejected = await onFailure(tx, failure);
          // A compensated create has a deletion receipt instead. Restoring
          // an edit writes its own receipt, which this delete cannot match.
          if (!(rejected instanceof ScheduledTaskSyncError && rejected.persistenceRestored))
            return { error: rejected };
        }
        // Outside the RPC catch: an acknowledgement failure cannot undo a
        // successful external write. The pending receipt survives rollback.
        if (receiptId) {
          await acknowledgeScheduledTaskScheduleReconciliation(tx, task.workspaceId, receiptId);
        }
        return { error: rejected };
      });
      // Throw after commit: throwing inside the transaction would also undo a
      // successful compensation. A failed commit cannot claim that receipt.
      // A null receipt means the failure was settled durably and the write stands.
      if (result.error !== null) throw result.error;
    },
    async remove(temporalScheduleId: string) {
      await write(temporalScheduleId, async () =>
        deps.withDeadline(Date.now() + WRITE_TIMEOUT_MS, () => deps.remove(temporalScheduleId)),
      );
    },
  };
}
