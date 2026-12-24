import {
  readScheduledTaskScheduleSpec,
  reserveScheduledTaskStartSlot,
  scheduledTaskStartDelayCapMs,
} from "@opengeni/db";
import type { ControlActivityServices } from "../types";

/**
 * Paces an organization's scheduled starts (docs/scheduled-task-access.md,
 * "Start pacing"): schedules due at the same instant start a couple of
 * seconds apart instead of all opening connections and planning their
 * first statements together. Best effort: a failure returns 0 so pacing
 * never blocks a run.
 */
export async function paceScheduledTaskStart(
  services: () => Promise<Pick<ControlActivityServices, "db" | "settings">>,
  input: { accountId: string; workspaceId: string; taskId: string },
): Promise<{ delayMs: number }> {
  try {
    const { db, settings } = await services();
    let delayMs = await reserveScheduledTaskStartSlot(db, {
      accountId: input.accountId,
      spacingMs: settings.scheduledTaskStartSpacingMs ?? 2_000,
      maxDelayMs: settings.scheduledTaskStartMaxDelayMs ?? 60_000,
    });
    if (delayMs > 0) {
      // Only a delayed start reads its schedule: an interval schedule is
      // never held back for half its period or more.
      const schedule = await readScheduledTaskScheduleSpec(db, input);
      delayMs = Math.min(delayMs, scheduledTaskStartDelayCapMs(schedule));
      console.info("scheduled task start paced", {
        workspaceId: input.workspaceId,
        taskId: input.taskId,
        delayMs,
      });
    }
    return { delayMs };
  } catch (error) {
    console.warn("scheduled task start pacing failed; starting now", {
      workspaceId: input.workspaceId,
      taskId: input.taskId,
      error: error instanceof Error ? error.message : String(error),
    });
    return { delayMs: 0 };
  }
}
