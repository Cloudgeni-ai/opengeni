import type { ScheduledTask } from "@opengeni/contracts";
import { errorMessage } from "@opengeni/contracts/values";
import {
  type AppSyncClearedState,
  type Database,
  type KnowledgeContext,
  type ScheduledTaskEventsUndo,
  ScheduledTaskHeadChangedError,
  type TemporalScheduleCleanupClaim,
  type UpdateScheduledTaskInput,
  acknowledgeScheduledTaskScheduleReconciliation,
  deleteScheduledTask,
  discardScheduledTaskScheduleReconciliation,
  getScheduledTaskForTemporalSync,
  getScheduledTaskIncludingDeletedForUpdate,
  parkScheduledTaskScheduleReconciliation,
  requeueScheduledTaskScheduleReconciliation,
  restoreAppSyncState,
  restoreScheduledTaskEvents,
  saveAgentLearningSettings,
  updateScheduledTask,
  wakeScheduledTaskEventSubscriptions,
  withWorkspaceSubjectRls,
} from "@opengeni/db";
import { HTTPException } from "hono/http-exception";
import { isDeepStrictEqual } from "node:util";
import type { SessionWorkflowClient } from "../../dependencies";
import { eventMatchesTrigger } from "../event-triggers/matching";
import { noteSecretReferencesSaved } from "../vaults/saved-references";

export type ScheduledTaskRestoreState = {
  task: ScheduledTask;
  learning?: {
    context: KnowledgeContext;
    scope: "workspace" | "personal";
    settings: import("@opengeni/contracts").AgentLearningOverridePatch;
    expectedVersion: number;
  };
  /** Set by the edit when it changed the event triggers or armed them again. */
  events?: ScheduledTaskEventsUndo;
  /** Set by an app sync's edit when it cleared people's opt-ins or the sync's keys. */
  appSync?: AppSyncClearedState;
};

/**
 * What an edit can change on the row. The rest of the update input says how to
 * save it; of the two chat fields a run mode uses one.
 */
type ScheduledTaskEditedField = Exclude<
  keyof UpdateScheduledTaskInput,
  | "reusableSessionId"
  | "targetSessionId"
  | "accessRefreshOnly"
  | "refreshPersonalResourceAuthority"
  | "clonePersonalResourceAuthorityFromRevision"
  | "authorityUpdatedBy"
  | "authorityUpdatedByContext"
  | "authorityUpdatedByActor"
  | "beforeUpdateCommit"
  | "captureLinkAuthority"
  | "expectedExecutionDigest"
  | "creatorFirstPartyPolicy"
>;

/**
 * Undo an edit the scheduler refused. Its author reads that nothing was saved,
 * so a field left out here keeps the edit: leaving out who can see the
 * automation would show it to the whole workspace. A new field of the update
 * has to be restored, or named above, before this compiles.
 */
export async function restoreScheduledTask(
  db: Database,
  previous: ScheduledTaskRestoreState,
): Promise<ScheduledTask> {
  const { task, events, appSync } = previous;
  const restored = {
    name: task.name,
    status: task.status,
    visibility: task.visibility === "private" ? "user_private" : "workspace_shared",
    schedule: task.schedule,
    runMode: task.runMode,
    overlapPolicy: task.overlapPolicy,
    action: task.action,
    agentConfig: task.agentConfig,
    ...(task.runMode === "existing_session"
      ? { targetSessionId: task.targetSessionId }
      : { reusableSessionId: task.reusableSessionId }),
    rigId: task.rigId,
    vaultPolicy: task.vaultPolicy,
    metadata: task.metadata,
  } satisfies UpdateScheduledTaskInput & Record<ScheduledTaskEditedField, unknown>;
  // The old payload is saved again, with the references it keeps; an item
  // one of them names may have been created since they were first saved.
  // Best effort: the payload was noted when it was first saved, and this runs
  // while undoing a failed edit, which must not fail over bookkeeping (for
  // example when the owner has left the workspace). The note runs in its own
  // savepoint, so a failure leaves this transaction usable.
  await noteSecretReferencesSaved(db, {
    accountId: task.accountId,
    workspaceId: task.workspaceId,
    subjectId: task.ownerSubjectId ?? task.createdBy.subjectId,
    value: restored,
  }).catch(() => undefined);
  return await updateScheduledTask(db, task.workspaceId, task.id, {
    ...restored,
    clonePersonalResourceAuthorityFromRevision: task.authorityRevision,
    beforeUpdateCommit: async (tx) => {
      if (events) await restoreScheduledTaskEvents(tx, events, eventMatchesTrigger);
      if (appSync) await restoreAppSyncState(tx, appSync);
    },
  });
}

/**
 * Temporal could not be reached, or did not answer in time, while a saved task
 * was being brought in line. The external write's outcome is unknown; a later
 * sync from the saved row converges it either way.
 */
export class ScheduledTaskScheduleUnavailableError extends Error {
  constructor(cause: unknown) {
    super(errorMessage(cause), { cause });
    this.name = "ScheduledTaskScheduleUnavailableError";
  }
}

/**
 * The scheduler answered and refused the write for now (Temporal's
 * RESOURCE_EXHAUSTED: a rate, capacity or count limit). Nothing was applied,
 * so this is a definite rejection, not an unknown outcome: the write is
 * undone and the caller told, since a limit can refuse every later retry too.
 * The same write can succeed once the limit allows it.
 */
export class ScheduledTaskScheduleRefusedError extends Error {
  constructor(cause: unknown) {
    super(errorMessage(cause), { cause });
    this.name = "ScheduledTaskScheduleRefusedError";
  }
}

/**
 * The scheduler rejected this schedule as written: Temporal answered
 * INVALID_ARGUMENT, or the writer couldn't build the schedule (for example a
 * time zone this runtime's zone data doesn't know). Retrying the same write
 * is expected to fail the same way until the schedule changes, so it is
 * retried only rarely (a release may fix a fault on our side).
 */
export class ScheduledTaskScheduleRejectedError extends Error {
  /** The schedule itself can't be built (not Temporal's own refusal of the write). */
  readonly scheduleUnbuildable: boolean;
  constructor(cause: unknown, options: { scheduleUnbuildable?: boolean } = {}) {
    super(errorMessage(cause), { cause });
    this.name = "ScheduledTaskScheduleRejectedError";
    this.scheduleUnbuildable = options.scheduleUnbuildable ?? false;
  }
}

/**
 * Why a scheduled-task write could not be brought in line with Temporal:
 * - `scheduler_unavailable`: Temporal was unreachable and the retry could not
 *   be queued durably either.
 * - `scheduler_refused`: Temporal refused the write for now (a rate or
 *   capacity limit); retrying later can succeed.
 * - `scheduler_error`: Temporal (or the sync itself) answered with an error;
 *   repeating the same write is expected to fail the same way (always so
 *   for ScheduledTaskScheduleRejectedError).
 * - `storage_error`: the writer lock or its transaction commit failed.
 */
export type ScheduledTaskSyncFailureReason =
  | "scheduler_unavailable"
  | "scheduler_refused"
  | "scheduler_error"
  | "storage_error";

export class ScheduledTaskSyncError extends Error {
  readonly persistenceRestored: boolean;
  readonly reason: ScheduledTaskSyncFailureReason;

  constructor(
    cause: unknown,
    persistenceRestored: boolean,
    reason: ScheduledTaskSyncFailureReason = cause instanceof ScheduledTaskScheduleUnavailableError
      ? "scheduler_unavailable"
      : cause instanceof ScheduledTaskScheduleRefusedError
        ? "scheduler_refused"
        : "scheduler_error",
  ) {
    super(errorMessage(cause), { cause });
    this.name = "ScheduledTaskSyncError";
    this.persistenceRestored = persistenceRestored;
    this.reason = reason;
  }
}

/**
 * `synced`: Temporal holds the saved schedule. `pending`: Temporal was
 * unreachable, the saved write stands, and the lifecycle pump installs it from
 * the outbox once Temporal answers again. `failed`: a kept write the
 * scheduler rejected as written; it stands, unregistered, retried at once
 * when its schedule or status changes and otherwise only rarely.
 */
export type ScheduledTaskSyncResult = { schedule: "synced" | "pending" | "failed" };

/**
 * Keep a saved write when Temporal is only unreachable. The task row is the
 * desired state and the outbox pump rereads it, so the write needs no undo;
 * undoing it would turn a short scheduler outage into a lost request. Runs in
 * the synchronizer's locked transaction; a savepoint keeps a failed enqueue
 * from poisoning the compensation that follows it.
 *
 * A write that pauses the task is also kept when the scheduler refused it
 * for a limit (`keepRefused`): undoing it would set the task active again
 * and its schedule would keep firing while the scheduler throttles.
 *
 * Retries only the write's own entry (`registration`): a newer write has its
 * own entry, already due, and one already settled needs nothing more.
 */
async function deferUnavailableScheduleSync(
  db: Database,
  task: Pick<ScheduledTask, "id" | "workspaceId">,
  registration: string | null,
  error: unknown,
  keepRefused = false,
  keepAny = false,
): Promise<boolean> {
  if (!keepAny && !keptOnScheduleFailure(error, keepRefused)) return false;
  if (registration === null) return true;
  try {
    await db.transaction(async (tx) => {
      await requeueScheduledTaskScheduleReconciliation(tx, task.workspaceId, registration);
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * The reconciliation entry of this very save: read with the task in one
 * statement, and only while the task is still exactly as this save left it.
 * Every completion of the save's sync changes only this entry, so a result
 * for this save can never touch a newer write's entry. Null when a newer
 * write (or a delete) already landed, the entry is settled, or the read
 * failed: then this save has nothing of its own left to settle or park.
 */
async function ownScheduleRegistration(db: Database, saved: ScheduledTask): Promise<string | null> {
  const current = await getScheduledTaskForTemporalSync(db, saved.workspaceId, saved.id).catch(
    () => null,
  );
  if (!current || current.deleted || !isDeepStrictEqual(current.task, saved)) return null;
  return current.receiptId ?? null;
}

function keptOnScheduleFailure(error: unknown, keepRefused: boolean): boolean {
  return (
    error instanceof ScheduledTaskScheduleUnavailableError ||
    (keepRefused && error instanceof ScheduledTaskScheduleRefusedError)
  );
}

/**
 * One deletion lifecycle shared by HTTP and first-party MCP adapters. The
 * transaction detaches reclaimable task resources and persists the Temporal
 * cleanup obligation; best-effort processing only accelerates that durable
 * receipt.
 */
export async function deleteScheduledTaskLifecycle(input: {
  db: Database;
  workspaceId: string;
  taskId: string;
  subjectId: string;
  beforeDeleteCommit?: (tx: Database) => Promise<void>;
  processCleanupClaims?: (claims: readonly TemporalScheduleCleanupClaim[]) => Promise<void>;
}): Promise<{
  task: ScheduledTask;
  changed: boolean;
  cleanup: TemporalScheduleCleanupClaim | null;
}> {
  const result = await withWorkspaceSubjectRls(
    input.db,
    input.workspaceId,
    input.subjectId,
    async (tx) => {
      const task = await getScheduledTaskIncludingDeletedForUpdate(
        tx,
        input.workspaceId,
        input.taskId,
      );
      if (!task) throw new HTTPException(404, { message: "Scheduled task not found" });
      await input.beforeDeleteCommit?.(tx);
      const wasLive = task.deletedAt === null;
      const deletion = await deleteScheduledTask(tx, input.workspaceId, task.id);
      if (wasLive) await wakeScheduledTaskEventSubscriptions(tx, input.workspaceId, task.id);
      return { task, deletion };
    },
  );
  const { task, deletion } = result;
  const { cleanup, changed } = deletion;
  if (cleanup && input.processCleanupClaims) {
    await input.processCleanupClaims([cleanup]);
  }
  return { task, changed, cleanup };
}

export async function syncCreatedScheduledTask(input: {
  db: Database;
  workflowClient: SessionWorkflowClient;
  task: ScheduledTask;
  /**
   * Keep the saved task whatever the sync's failure, for the scheduler to
   * register from its registration entry (retried until it is), instead of
   * undoing it. For a task others may already have read (a guided setup's
   * one trigger): a task that was seen never disappears again except when
   * someone removes it. Its pending entry says it isn't registered yet.
   */
  keepOnFailure?: boolean | undefined;
}): Promise<ScheduledTaskSyncResult> {
  let schedule: ScheduledTaskSyncResult["schedule"] = "synced";
  // The registration entry committed with the row, read before the sync, so
  // an entry queued again later (a new id) is never settled or parked here.
  const registration = await ownScheduleRegistration(input.db, input.task);
  try {
    await input.workflowClient.syncScheduledTask({
      task: input.task,
      onFailure: async (db, error) => {
        if (await deferUnavailableScheduleSync(db, input.task, registration, error)) {
          schedule = "pending";
          return null;
        }
        if (input.keepOnFailure) {
          if (error instanceof ScheduledTaskScheduleRejectedError) {
            // Retrying every minute can't help: park the entry saved with the
            // row (retried rarely) so the task reads as failed until it is
            // registered, which a change to its schedule tries at once.
            // Should that fail, the entry stays due and the pump parks it.
            const parked =
              registration !== null &&
              (await db
                .transaction((tx) =>
                  parkScheduledTaskScheduleReconciliation(tx, input.task.workspaceId, registration),
                )
                .catch(() => false));
            schedule = parked ? "failed" : "pending";
            return null;
          }
          // Never undone: its own entry is retried. A null result is never
          // acknowledged by the synchronizer, so the entry saved with the row
          // stays even when this retry can't be queued.
          if (await deferUnavailableScheduleSync(db, input.task, registration, error, true, true)) {
            schedule = "pending";
            return null;
          }
          return new ScheduledTaskSyncError(error, false);
        }
        let persistenceRestored = true;
        try {
          // The synchronizer keeps its lock through compensation and commit.
          // A savepoint also rolls back a failed compensation independently.
          await db.transaction(async (tx) => {
            await requireUnchangedScheduledTaskForCompensation(tx, input.task);
            await deleteScheduledTask(tx, input.task.workspaceId, input.task.id);
            // The deletion's own cleanup removes any external schedule.
            await discardScheduledTaskScheduleReconciliation(
              tx,
              input.task.workspaceId,
              input.task.id,
            );
          });
        } catch {
          persistenceRestored = false;
        }
        return new ScheduledTaskSyncError(error, persistenceRestored);
      },
    });
  } catch (error) {
    if (error instanceof ScheduledTaskSyncError) throw error;
    // Lock admission or transaction commit failed. No committed restoration
    // was acknowledged; never compensate outside the synchronizer's lock.
    // The registration entry stays, so the pump still registers the saved task.
    throw new ScheduledTaskSyncError(error, false, "storage_error");
  }
  // Registered: settle the entry. If this fails, the pump syncs once more.
  if (schedule === "synced" && registration !== null)
    await acknowledgeScheduledTaskScheduleReconciliation(
      input.db,
      input.task.workspaceId,
      registration,
    ).catch(() => undefined);
  return { schedule };
}

async function requireUnchangedScheduledTaskForCompensation(
  db: Database,
  expected: ScheduledTask,
): Promise<void> {
  const current = await getScheduledTaskIncludingDeletedForUpdate(
    db,
    expected.workspaceId,
    expected.id,
  );
  if (!current) throw new ScheduledTaskHeadChangedError();
  const { deletedAt, ...task } = current;
  // The execution digest excludes names and lifecycle state. Compare the full
  // saved row under its write lock so a late sync failure cannot undo a newer
  // edit, pause, materialization or authority revision.
  if (deletedAt !== null || !isDeepStrictEqual(task, expected))
    throw new ScheduledTaskHeadChangedError();
}

export async function syncUpdatedScheduledTask(input: {
  db: Database;
  workflowClient: SessionWorkflowClient;
  previous: ScheduledTaskRestoreState;
  task: ScheduledTask;
}): Promise<ScheduledTaskSyncResult> {
  let schedule: ScheduledTaskSyncResult["schedule"] = "synced";
  // A pause only stops work, and fires check the saved status, so the saved
  // pause already stops runs. Undoing it would resume a schedule its owner,
  // an admin or an agent turned off. Anything that starts or widens runs is
  // still undone on a refusal.
  const pauses = input.previous.task.status !== "paused" && input.task.status === "paused";
  // A change that leaves the schedule and status as they were (a rename, a
  // new prompt) can't have made the saved schedule unbuildable: it already
  // was, so the change stands, and the schedule stays parked as failed until
  // it's fixed. Temporal's own refusal of such a change is still undone.
  const scheduleKept =
    isDeepStrictEqual(input.previous.task.schedule, input.task.schedule) &&
    input.previous.task.status === input.task.status;
  // This save's own entry: every completion below changes only it.
  const registration = await ownScheduleRegistration(input.db, input.task);
  try {
    await input.workflowClient.syncScheduledTask({
      task: input.task,
      onFailure: async (db, error) => {
        if (await deferUnavailableScheduleSync(db, input.task, registration, error, pauses)) {
          schedule = "pending";
          return null;
        }
        if (
          error instanceof ScheduledTaskScheduleRejectedError &&
          (pauses || (scheduleKept && error.scheduleUnbuildable))
        ) {
          // A newer write landed since this save (its own entry is due) or
          // the entry is settled: this change stands, and the newer state
          // is judged on its own.
          if (registration === null) {
            schedule = "pending";
            return null;
          }
          const parked = await db
            .transaction((tx) =>
              parkScheduledTaskScheduleReconciliation(tx, input.task.workspaceId, registration),
            )
            .catch(() => null);
          if (parked !== null) {
            schedule = parked ? "failed" : "pending";
            return null;
          }
        }
        // The retry could not be queued, but the saved pause already stops
        // runs: answer the pause as done, with the scheduler still behind it,
        // rather than as a failure the caller would show as not paused.
        if (
          pauses &&
          (keptOnScheduleFailure(error, true) ||
            error instanceof ScheduledTaskScheduleRejectedError)
        ) {
          schedule = "pending";
          return null;
        }
        let persistenceRestored = true;
        try {
          await db.transaction(async (tx) => {
            const learning = input.previous.learning;
            // Compensate only our exact settings version, while the updated task
            // still names that owner scope. A concurrent edit is never overwritten.
            if (learning)
              await saveAgentLearningSettings(tx, learning.context, {
                scope: learning.scope,
                source: { kind: "scheduled_task", id: input.task.id },
                operationId: crypto.randomUUID(),
                expectedVersion: learning.expectedVersion,
                settings: {
                  knowledge: "inherit",
                  instructions: "inherit",
                  skills: "inherit",
                  ...learning.settings,
                },
              });
            // Keep the learning-owner → task lock order used by ordinary edits.
            // Any learning compensation above rolls back with a stale task head.
            await requireUnchangedScheduledTaskForCompensation(tx, input.task);
            await restoreScheduledTask(tx, input.previous);
          });
        } catch {
          persistenceRestored = false;
        }
        return new ScheduledTaskSyncError(error, persistenceRestored);
      },
    });
  } catch (error) {
    if (error instanceof ScheduledTaskSyncError) throw error;
    throw new ScheduledTaskSyncError(error, false, "storage_error");
  }
  return { schedule };
}

export function scheduledTaskTemporalScheduleId(taskId: string): string {
  return `scheduled-task-${taskId}`;
}
