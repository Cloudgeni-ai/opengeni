import type { ScheduledTask } from "@opengeni/contracts";
import {
  ScheduledTaskScheduleRefusedError,
  ScheduledTaskScheduleRejectedError,
  ScheduledTaskScheduleUnavailableError,
  ScheduledTaskSyncError,
} from "@opengeni/core";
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
// deadline and aborted transactions. Their outcome is unknown or transient,
// so the saved write stands and is reconciled.
const UNAVAILABLE_GRPC_STATUS_CODES = new Set([
  4, // DEADLINE_EXCEEDED
  10, // ABORTED
  14, // UNAVAILABLE
]);

// RESOURCE_EXHAUSTED: Temporal answered and applied nothing (a rate,
// capacity or schedule-count limit). A limit can refuse every retry, so this
// is a definite rejection the caller is told about, never a silent retry.
const REFUSED_GRPC_STATUS_CODE = 8;

// INVALID_ARGUMENT: Temporal answered that it can never accept the request
// as written. Retrying the same write fails the same way.
const REJECTED_GRPC_STATUS_CODE = 3;

function temporalGrpcStatus(error: unknown): number | null {
  for (const record of nestedErrorRecords(error)) {
    if (isGrpcServiceError(record)) return record.code;
  }
  return null;
}

/**
 * True when a Temporal call failed because the service was unreachable or did
 * not answer in time. The SDK wraps such statuses in a ServiceError whose
 * message names only the RPC (for example "Failed to describe schedule"), so
 * the gRPC status is read from the cause chain.
 */
export function isTemporalUnavailableError(error: unknown): boolean {
  const code = temporalGrpcStatus(error);
  return code !== null && UNAVAILABLE_GRPC_STATUS_CODES.has(code);
}

/** True when Temporal refused the call for a limit (RESOURCE_EXHAUSTED). */
export function isTemporalRefusedError(error: unknown): boolean {
  return temporalGrpcStatus(error) === REFUSED_GRPC_STATUS_CODE;
}

/**
 * True when the schedule can't be written as it is: Temporal answered
 * INVALID_ARGUMENT, or the writer already found it couldn't build the
 * schedule (ScheduledTaskScheduleRejectedError). Other errors, including a
 * RangeError from transport or storage code, are not read as this.
 */
export function isTemporalScheduleRejectedError(error: unknown): boolean {
  if (temporalGrpcStatus(error) === REJECTED_GRPC_STATUS_CODE) return true;
  for (const record of nestedErrorRecords(error)) {
    if (record instanceof ScheduledTaskScheduleRejectedError) return true;
  }
  return false;
}

/**
 * The schedule-write failure callers act on: unavailable (keep the saved
 * write and reconcile), refused (undo and tell the caller), rejected (can
 * never be written as it is), or the error as is.
 */
export function temporalScheduleWriteFailure(error: unknown): unknown {
  if (error instanceof ScheduledTaskScheduleRejectedError) return error;
  if (isTemporalUnavailableError(error)) return new ScheduledTaskScheduleUnavailableError(error);
  if (isTemporalRefusedError(error)) return new ScheduledTaskScheduleRefusedError(error);
  if (isTemporalScheduleRejectedError(error)) return new ScheduledTaskScheduleRejectedError(error);
  return error;
}

// The years Temporal's server takes in a calendar spec.
const TEMPORAL_CALENDAR_YEARS = { first: 2000, last: 2100 };

/**
 * What a failed Temporal write of `schedule` means. The client reports the
 * server's "invalid schedule spec" as a bare TypeError, without its gRPC
 * status. For a one-time run in a year Temporal can't take, that is the
 * schedule's own fault (ScheduledTaskScheduleRejectedError). Any other error,
 * including an unreachable Temporal for the same schedule, is returned as is.
 */
export function temporalScheduleSpecFailure(
  error: unknown,
  schedule: ScheduledTask["schedule"],
): unknown {
  if (!(error instanceof TypeError) || schedule.type !== "once") return error;
  const year = new Date(schedule.runAt).getUTCFullYear();
  return year < TEMPORAL_CALENDAR_YEARS.first || year > TEMPORAL_CALENDAR_YEARS.last
    ? new ScheduledTaskScheduleRejectedError(error, { runYearOutOfRange: true })
    : error;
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
 * A limit refusal is reported as ScheduledTaskScheduleRefusedError.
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
          const failure = temporalScheduleWriteFailure(error);
          if (!onFailure) return { error: failure };
          rejected = await onFailure(tx, failure);
          // A compensated create has a deletion receipt instead. Restoring
          // an edit writes its own receipt, which this delete cannot match.
          // Invariant: a failure the caller kept (null, or an unrestored
          // error) is never acknowledged here. Callers retry or park only
          // their own entry by id and rely on it staying for the pump.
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
