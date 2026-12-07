import {
  advanceScheduledTaskFires,
  type ScheduledFireJobs,
} from "@opengeni/core/orchestrator-schedules";
import { getScheduledTaskIncludingDeleted, type Database } from "@opengeni/db";
import {
  claimDueScheduledTaskFires,
  databaseClockMs,
  deleteScheduledTaskOrchestration,
  lockScheduledTaskOrchestration,
  saveScheduledTaskOrchestration,
  SCHEDULED_TASK_ORCHESTRATION_GRANT_CHECK_SQL,
  SCHEDULED_TASK_ORCHESTRATION_GRANT_MISSING,
  SCHEDULED_TASK_ORCHESTRATION_GRANT_RECHECK_MS,
  scheduledTaskOrchestrationGrantProbe,
  type ScheduledTaskOrchestrationGrantProbe,
  withScheduledTaskScope,
  type ScheduledTaskRef,
} from "@opengeni/db/orchestrator-schedules";
import { sql } from "drizzle-orm";

/**
 * The Postgres orchestrator's user-schedule tick (docs/postgres-orchestrator.md
 * §2.4). Control workers running the Postgres engine call it on an interval:
 * it claims due Postgres-owned tasks across workspaces, then per task, in
 * the task's workspace scope, locks the row, re-checks it is still due and
 * Postgres-owned, runs one Temporal-scheduler pass over the applied schedule
 * and enqueues the fires in the same transaction that records them.
 */

export type ScheduledTaskTickLogger = Pick<Console, "info" | "warn" | "error">;

export type ScheduledTaskTickInput = {
  db: Database;
  jobs: ScheduledFireJobs;
  /** Tasks claimed per tick. */
  limit?: number;
  /** How long a claim keeps other ticks away from a task. */
  leaseSeconds?: number;
  /** Due times one task visits per tick; the rest stays due for the next tick. */
  maxEntriesPerTask?: number;
  /** Process as of this time instead of the database clock (tests). */
  nowMs?: number;
  logger?: ScheduledTaskTickLogger;
};

export type ScheduledTaskTickResult = {
  claimed: number;
  /** Tasks advanced (fired or not). */
  advanced: number;
  /** Workflow ids enqueued. */
  started: string[];
  /** Rows removed because their task was deleted or became manual. */
  removed: number;
  /** Tasks that failed this tick; their claim lapses and a later tick retries them. */
  failed: number;
};

export const SCHEDULED_TASK_TICK_DEFAULTS = {
  limit: 100,
  leaseSeconds: 60,
  maxEntriesPerTask: 100,
  intervalMs: 1_000,
} as const;

/** One tick. Never throws for a single task; a failing claim throws. */
export async function runScheduledTaskTick(
  input: ScheduledTaskTickInput,
): Promise<ScheduledTaskTickResult> {
  const logger = input.logger ?? console;
  const claimed = await claimDueScheduledTaskFires(input.db, {
    limit: input.limit ?? SCHEDULED_TASK_TICK_DEFAULTS.limit,
    leaseSeconds: input.leaseSeconds ?? SCHEDULED_TASK_TICK_DEFAULTS.leaseSeconds,
  });
  const result: ScheduledTaskTickResult = {
    claimed: claimed.length,
    advanced: 0,
    started: [],
    removed: 0,
    failed: 0,
  };
  for (const ref of claimed) {
    try {
      const outcome = await advanceClaimedTask(input, ref);
      if (outcome.kind === "advanced") {
        result.advanced += 1;
        result.started.push(...outcome.started);
      } else if (outcome.kind === "removed") {
        result.removed += 1;
      }
    } catch (error) {
      result.failed += 1;
      logger.error("Scheduled task tick failed for a task; a later tick retries it", {
        accountId: ref.accountId,
        workspaceId: ref.workspaceId,
        taskId: ref.taskId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return result;
}

type TaskOutcome =
  | { kind: "advanced"; started: string[] }
  | { kind: "removed" }
  | { kind: "skipped" };

async function advanceClaimedTask(
  input: ScheduledTaskTickInput,
  ref: ScheduledTaskRef,
): Promise<TaskOutcome> {
  return await withScheduledTaskScope(input.db, ref, async (tx) => {
    await tx.execute(sql`select set_config('lock_timeout', '5s', true)`);
    const row = await lockScheduledTaskOrchestration(tx, ref.taskId);
    if (!row) return { kind: "skipped" };
    const nowMs = input.nowMs ?? (await databaseClockMs(tx));
    // Another tick, the synchronizer or a handover may have moved the row
    // between the claim and this lock.
    if (row.backend !== "postgres" || row.nextFireAtMs === null || row.nextFireAtMs > nowMs) {
      if (row.claimUntilMs !== null)
        await saveScheduledTaskOrchestration(tx, { ...row, claimUntilMs: null });
      return { kind: "skipped" };
    }
    const task = await getScheduledTaskIncludingDeleted(tx, ref.workspaceId, ref.taskId);
    // A tombstoned or now-manual task is the synchronizer's to remove; doing it
    // here too keeps a missed sync from firing a deleted task. A task this
    // scope cannot see still fires, as its Temporal Schedule would.
    if (task && (task.deletedAt !== null || task.schedule.type === "manual")) {
      await deleteScheduledTaskOrchestration(tx, ref.taskId);
      return { kind: "removed" };
    }
    const advance = await advanceScheduledTaskFires({
      tx,
      jobs: input.jobs,
      row,
      nowMs,
      maxEntries: input.maxEntriesPerTask ?? SCHEDULED_TASK_TICK_DEFAULTS.maxEntriesPerTask,
    });
    await saveScheduledTaskOrchestration(tx, advance.row);
    const { result } = advance;
    if (result.missedCatchupWindow > 0 || result.bufferOverruns > 0) {
      (input.logger ?? console).warn("Scheduled task fires were missed", {
        taskId: ref.taskId,
        missedCatchupWindow: result.missedCatchupWindow,
        bufferOverruns: result.bufferOverruns,
      });
    }
    return { kind: "advanced", started: advance.started };
  });
}

export type ScheduledTaskTickHandle = {
  /**
   * Whether the tick can claim fires. False while this role may not execute
   * the claim routine (migration 1875 withholds it until the grant migration).
   */
  available(): boolean;
  close(): Promise<void>;
};

/**
 * Run the tick every `intervalMs` until closed. While the cross-workspace
 * claim routine is withheld from this role (migration 1875 creates it
 * withheld; the grant migration of the following release grants it), it
 * fires nothing, checks the grant again every `grantRecheckMs` and logs an
 * error each time; once granted it starts without a restart.
 */
export function startScheduledTaskTick(
  input: ScheduledTaskTickInput & {
    intervalMs?: number;
    grantRecheckMs?: number;
    grants?: ScheduledTaskOrchestrationGrantProbe;
    /**
     * Whether the Temporal engine keeps the schedules while the grant is
     * withheld (transitional mode). Then the withheld grant is a warning;
     * without Temporal no schedule can fire and it is an error.
     */
    temporalKeepsSchedules?: boolean;
    /** Called after every grant check (readiness details and metrics). */
    onAvailability?: (available: boolean) => void;
    /** A persisting withheld grant is logged again at most this often. */
    withheldLogIntervalMs?: number;
  },
): ScheduledTaskTickHandle {
  const logger = input.logger ?? console;
  const intervalMs = input.intervalMs ?? SCHEDULED_TASK_TICK_DEFAULTS.intervalMs;
  const grantRecheckMs = input.grantRecheckMs ?? SCHEDULED_TASK_ORCHESTRATION_GRANT_RECHECK_MS;
  const grants =
    input.grants ?? scheduledTaskOrchestrationGrantProbe(input.db, { recheckMs: grantRecheckMs });
  const state = { closed: false };
  let granted = false;
  let reportedWithheld = false;
  let withheldLoggedAt = Number.NEGATIVE_INFINITY;
  const withheldLogIntervalMs = input.withheldLogIntervalMs ?? 10 * 60_000;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let wake: (() => void) | null = null;
  const loop = (async () => {
    while (!state.closed) {
      try {
        if (!granted) {
          granted = await grants.granted();
          input.onAvailability?.(granted);
          if (!granted) {
            reportedWithheld = true;
            if (Date.now() - withheldLoggedAt >= withheldLogIntervalMs) {
              withheldLoggedAt = Date.now();
              const details = { check: SCHEDULED_TASK_ORCHESTRATION_GRANT_CHECK_SQL };
              if (input.temporalKeepsSchedules) {
                logger.warn(
                  `${SCHEDULED_TASK_ORCHESTRATION_GRANT_MISSING}. Scheduled tasks stay on Temporal until then.`,
                  details,
                );
              } else {
                logger.error(`${SCHEDULED_TASK_ORCHESTRATION_GRANT_MISSING}.`, details);
              }
            }
          } else if (reportedWithheld) {
            logger.info("Postgres scheduled tasks fire again: the scheduled-task grant is present");
          }
        }
        if (granted) {
          const tick = await runScheduledTaskTick(input);
          // A full claim means more is due: go again at once.
          if (tick.claimed >= (input.limit ?? SCHEDULED_TASK_TICK_DEFAULTS.limit)) continue;
        }
      } catch (error) {
        logger.error("Scheduled task tick failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
      if (state.closed) break;
      await new Promise<void>((resolve) => {
        wake = resolve;
        timer = setTimeout(resolve, granted ? intervalMs : Math.max(intervalMs, grantRecheckMs));
      });
      wake = null;
    }
  })();
  return {
    available: () => granted,
    async close() {
      state.closed = true;
      if (timer) clearTimeout(timer);
      (wake as (() => void) | null)?.();
      await loop;
    },
  };
}
