import type { ScheduledTask } from "@opengeni/contracts";
import type { ScheduleOverlap } from "@opengeni/core";
import {
  ScheduleNotFoundError,
  ScheduleOverlapPolicy,
  type ScheduleClient,
} from "@temporalio/client";

/** The Temporal Schedule facts a handover reads (describe). */
export type TemporalScheduleSnapshot = {
  paused: boolean;
  note: string | null;
  /** Null is unlimited. */
  remainingActions: number | null;
  /** Actions the schedule started that still run. */
  runningActions: number;
  /** The latest nominal time among the schedule's recent actions. */
  lastActionScheduledMs: number | null;
  /** The first upcoming nominal time. */
  nextActionMs: number | null;
  createdAtMs: number;
  /** Null until the schedule's first full update. */
  lastUpdatedAtMs: number | null;
};

/**
 * The Temporal Schedule operations a Postgres-orchestrator handover needs.
 * `upsert` and `remove` are the ones the Temporal schedule synchronizer
 * already uses; every call is bounded by `withDeadline`.
 */
export type ScheduledTaskTemporalPort = {
  withDeadline<T>(deadline: number, work: () => Promise<T>): Promise<T>;
  upsert(task: ScheduledTask): Promise<void>;
  /** Idempotent: an absent schedule is already removed. */
  remove(temporalScheduleId: string): Promise<void>;
  /** Null when the schedule does not exist. */
  describe(temporalScheduleId: string): Promise<TemporalScheduleSnapshot | null>;
  pause(temporalScheduleId: string, note: string): Promise<void>;
  /** Start every nominal time from `startMs` through `endMs` (both included). */
  backfill(
    temporalScheduleId: string,
    range: { startMs: number; endMs: number; overlap: ScheduleOverlap },
  ): Promise<void>;
};

const CALL_TIMEOUT_MS = 5_000;

const OVERLAP: Record<ScheduleOverlap, ScheduleOverlapPolicy> = {
  skip: ScheduleOverlapPolicy.SKIP,
  buffer_one: ScheduleOverlapPolicy.BUFFER_ONE,
  allow_all: ScheduleOverlapPolicy.ALLOW_ALL,
};

/**
 * The port over a Temporal client. `upsert` and `remove` are the API
 * workflow client's existing Temporal schedule writers (they need the
 * task queue and schedule options that live with them).
 */
export function createTemporalSchedulePort(input: {
  schedule: Pick<ScheduleClient, "getHandle">;
  withDeadline<T>(deadline: number, work: () => Promise<T>): Promise<T>;
  upsert(task: ScheduledTask): Promise<void>;
  remove(temporalScheduleId: string): Promise<void>;
}): ScheduledTaskTemporalPort {
  const bounded = <T>(work: () => Promise<T>) =>
    input.withDeadline(Date.now() + CALL_TIMEOUT_MS, work);
  return {
    withDeadline: (deadline, work) => input.withDeadline(deadline, work),
    upsert: (task) => bounded(() => input.upsert(task)),
    remove: (temporalScheduleId) => bounded(() => input.remove(temporalScheduleId)),
    async describe(temporalScheduleId) {
      try {
        const description = await bounded(() =>
          input.schedule.getHandle(temporalScheduleId).describe(),
        );
        const scheduled = description.info.recentActions.map((action) =>
          action.scheduledAt.getTime(),
        );
        const next = description.info.nextActionTimes[0];
        return {
          paused: description.state.paused,
          note: description.state.note ?? null,
          remainingActions: description.state.remainingActions ?? null,
          runningActions: description.info.runningActions.length,
          lastActionScheduledMs: scheduled.length === 0 ? null : Math.max(...scheduled),
          nextActionMs: next ? next.getTime() : null,
          createdAtMs: description.info.createdAt.getTime(),
          lastUpdatedAtMs: description.info.lastUpdatedAt?.getTime() ?? null,
        };
      } catch (error) {
        if (error instanceof ScheduleNotFoundError) return null;
        throw error;
      }
    },
    async pause(temporalScheduleId, note) {
      await bounded(() => input.schedule.getHandle(temporalScheduleId).pause(note));
    },
    async backfill(temporalScheduleId, range) {
      await bounded(() =>
        input.schedule.getHandle(temporalScheduleId).backfill({
          start: new Date(range.startMs),
          end: new Date(range.endMs),
          overlap: OVERLAP[range.overlap],
        }),
      );
    },
  };
}
