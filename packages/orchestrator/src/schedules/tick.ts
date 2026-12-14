import {
  advanceScheduledTaskFires,
  SCHEDULED_TASK_FIRE_WORKFLOW_TYPE,
  type ScheduledFireJobs,
} from "./fires";
import type { Database } from "@opengeni/db";
import { orchestratorLogMessage } from "../metrics";
import type { OrchestratorJobs } from "../sql/jobs";
import { describeOrchestratorError } from "../sql/sessions";
import {
  claimDueScheduledTaskFiresWithNextDue,
  deleteScheduledTaskOrchestration,
  lockScheduledTaskFire,
  saveScheduledTaskOrchestration,
  withScheduledTaskScope,
  type ScheduledTaskRef,
} from "../sql/schedules";

/**
 * The Postgres orchestrator's user-schedule tick (docs/postgres-orchestrator.md
 * §2.4). Control workers running the Postgres engine call it on an interval:
 * it claims due Postgres-owned tasks across workspaces, then per task, in
 * the task's workspace scope, locks the row, re-checks it is still due and
 * Postgres-owned, runs one Temporal-scheduler pass over the applied schedule
 * and enqueues the fires in the same transaction that records them.
 *
 * Between ticks it sleeps until the earliest known fire that is not due yet,
 * at most `intervalMs`, so a fire starts close to its nominal time while the
 * interval stays the correctness path (rows written by other processes are
 * seen at the next tick). After a task's fires commit it wakes this process's
 * fire lane, so the fire job starts without waiting for the lane's idle poll.
 */

export type ScheduledTaskTickLogger = Pick<Console, "info" | "warn" | "error">;

export type ScheduledTaskTickInput = {
  db: Database;
  /** With nudgeWorkflow (a worker's jobs), committed fires wake the local fire lane. */
  jobs: ScheduledFireJobs & Partial<Pick<OrchestratorJobs, "nudgeWorkflow">>;
  /** Tasks claimed per tick. */
  limit?: number;
  /** How long a claim keeps other ticks away from a task. */
  leaseSeconds?: number;
  /** Due times one task visits per tick; the rest stays due for the next tick. */
  maxEntriesPerTask?: number;
  /** Claimed tasks advanced at the same time (each in its own transaction). */
  concurrency?: number;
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
  /**
   * Milliseconds from the end of this tick until the earliest known fire that
   * is not due yet (null when none is known): the earliest unclaimed row at
   * the claim, or a claimed task's next check.
   */
  nextDueInMs: number | null;
};

const SCHEDULED_TASK_TICK_DEFAULTS = {
  limit: 100,
  leaseSeconds: 60,
  maxEntriesPerTask: 100,
  concurrency: 4,
  intervalMs: 1_000,
  /** Shortest sleep between ticks that found nothing due. */
  minSleepMs: 10,
  /** Wake this long after the earliest fire, so the claim sees it as due. */
  wakeSlackMs: 5,
  /** Longest wait between ticks while they keep failing (doubling from intervalMs). */
  maxFailureBackoffMs: 30_000,
} as const;

/** One tick. Never throws for a single task; a failing claim throws. */
export async function runScheduledTaskTick(
  input: ScheduledTaskTickInput,
): Promise<ScheduledTaskTickResult> {
  const logger = input.logger ?? console;
  const claimedAtMs = Date.now();
  const { claimed, nextDueInMs } = await claimDueScheduledTaskFiresWithNextDue(input.db, {
    limit: input.limit ?? SCHEDULED_TASK_TICK_DEFAULTS.limit,
    leaseSeconds: input.leaseSeconds ?? SCHEDULED_TASK_TICK_DEFAULTS.leaseSeconds,
  });
  // Process-clock time of the earliest known fire; database-relative offsets
  // keep it independent of clock skew between this process and the database.
  let nextDueAtMs = nextDueInMs === null ? null : claimedAtMs + nextDueInMs;
  const result: ScheduledTaskTickResult = {
    claimed: claimed.length,
    advanced: 0,
    started: [],
    removed: 0,
    failed: 0,
    nextDueInMs: null,
  };
  const queue = [...claimed];
  const advanceNext = async () => {
    for (let ref = queue.shift(); ref !== undefined; ref = queue.shift()) {
      try {
        const outcome = await advanceClaimedTask(input, ref);
        if (outcome.kind === "advanced") {
          result.advanced += 1;
          result.started.push(...outcome.started);
          // Committed: the fire jobs are visible to this process's lane now.
          if (outcome.started.length > 0) {
            input.jobs.nudgeWorkflow?.(SCHEDULED_TASK_FIRE_WORKFLOW_TYPE);
          }
          if (outcome.nextDueInMs !== null) {
            const dueAtMs = Date.now() + outcome.nextDueInMs;
            nextDueAtMs = nextDueAtMs === null ? dueAtMs : Math.min(nextDueAtMs, dueAtMs);
          }
        } else if (outcome.kind === "removed") {
          result.removed += 1;
        }
      } catch (error) {
        result.failed += 1;
        logger.error(
          orchestratorLogMessage("Scheduled task tick failed for a task; a later tick retries it", {
            accountId: ref.accountId,
            workspaceId: ref.workspaceId,
            taskId: ref.taskId,
            error: describeOrchestratorError(error),
          }),
        );
      }
    }
  };
  const workers = Math.max(
    1,
    Math.min(input.concurrency ?? SCHEDULED_TASK_TICK_DEFAULTS.concurrency, claimed.length),
  );
  await Promise.all(Array.from({ length: workers }, advanceNext));
  result.nextDueInMs = nextDueAtMs === null ? null : nextDueAtMs - Date.now();
  return result;
}

type TaskOutcome =
  | { kind: "advanced"; started: string[]; nextDueInMs: number | null }
  | { kind: "removed" }
  | { kind: "skipped" };

async function advanceClaimedTask(
  input: ScheduledTaskTickInput,
  ref: ScheduledTaskRef,
): Promise<TaskOutcome> {
  return await withScheduledTaskScope(input.db, ref, async (tx) => {
    // The row (locked, waiting at most 5 s), the clock and the task's state in one statement.
    const locked = await lockScheduledTaskFire(tx, ref.taskId);
    if (!locked) return { kind: "skipped" };
    const { row, task } = locked;
    const nowMs = input.nowMs ?? locked.nowMs;
    // Another tick, the synchronizer or a handover may have moved the row
    // between the claim and this lock.
    if (row.backend !== "postgres" || row.nextFireAtMs === null || row.nextFireAtMs > nowMs) {
      if (row.claimUntilMs !== null)
        await saveScheduledTaskOrchestration(tx, { ...row, claimUntilMs: null });
      return { kind: "skipped" };
    }
    // A tombstoned or now-manual task is the synchronizer's to remove; doing it
    // here too keeps a missed sync from firing a deleted task. A task this
    // scope cannot see still fires, as its Temporal Schedule would.
    if (task.visible && (task.deleted || task.manual)) {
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
      (input.logger ?? console).warn(
        orchestratorLogMessage("Scheduled task fires were missed", {
          taskId: ref.taskId,
          missedCatchupWindow: result.missedCatchupWindow,
          bufferOverruns: result.bufferOverruns,
        }),
      );
    }
    return {
      kind: "advanced",
      started: advance.started,
      nextDueInMs: advance.row.nextFireAtMs === null ? null : advance.row.nextFireAtMs - nowMs,
    };
  });
}

export type ScheduledTaskTickHandle = {
  /** Tick again now (for example when a fire ended and a buffered fire may start). */
  wake(): void;
  close(): Promise<void>;
};

/**
 * Run the tick until closed: again at once while claims come back full,
 * otherwise after `intervalMs` or at the earliest known fire, whichever is
 * sooner. While ticks fail (a database outage, a missing table) it waits
 * twice as long after each failure, up to 30 s, and logs the first failure as
 * an error, then a warning with the running count at each retry, and one
 * info line when a tick succeeds again.
 */
export function startScheduledTaskTick(
  input: ScheduledTaskTickInput & { intervalMs?: number },
): ScheduledTaskTickHandle {
  const logger = input.logger ?? console;
  const intervalMs = input.intervalMs ?? SCHEDULED_TASK_TICK_DEFAULTS.intervalMs;
  const state = { closed: false };
  let timer: ReturnType<typeof setTimeout> | null = null;
  let wake: (() => void) | null = null;
  let woken = false;
  let failures = 0;
  const loop = (async () => {
    while (!state.closed) {
      let sleepMs: number = intervalMs;
      woken = false;
      try {
        const tick = await runScheduledTaskTick(input);
        if (failures > 0) {
          logger.info(orchestratorLogMessage("Scheduled task tick succeeds again", { failures }));
          failures = 0;
        }
        // A full claim means more is due: go again at once.
        if (tick.claimed >= (input.limit ?? SCHEDULED_TASK_TICK_DEFAULTS.limit)) continue;
        if (tick.nextDueInMs !== null) {
          sleepMs = Math.min(
            intervalMs,
            Math.max(
              SCHEDULED_TASK_TICK_DEFAULTS.minSleepMs,
              Math.ceil(tick.nextDueInMs) + SCHEDULED_TASK_TICK_DEFAULTS.wakeSlackMs,
            ),
          );
        }
      } catch (error) {
        failures += 1;
        sleepMs = Math.min(
          intervalMs * 2 ** Math.min(failures - 1, 16),
          Math.max(intervalMs, SCHEDULED_TASK_TICK_DEFAULTS.maxFailureBackoffMs),
        );
        const line = orchestratorLogMessage("Scheduled task tick failed", {
          failures,
          retryInMs: sleepMs,
          error: describeOrchestratorError(error),
        });
        if (failures === 1) logger.error(line);
        else logger.warn(line);
      }
      if (state.closed) break;
      // A wake (a fire ended) skips the wait, but not the backoff after a failure.
      if (woken && failures === 0) continue;
      await new Promise<void>((resolve) => {
        wake = resolve;
        timer = setTimeout(resolve, sleepMs);
      });
      if (timer) clearTimeout(timer);
      wake = null;
    }
  })();
  return {
    wake() {
      woken = true;
      if (failures === 0) (wake as (() => void) | null)?.();
    },
    async close() {
      state.closed = true;
      if (timer) clearTimeout(timer);
      (wake as (() => void) | null)?.();
      await loop;
    },
  };
}
