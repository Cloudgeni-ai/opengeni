import { withdrawReplacedRunWaitNotice } from "@opengeni/db";
import { publishDurableSessionEvents } from "@opengeni/events";
import type { ActivityServices, RunAgentTurnResult } from "../types";

/**
 * A scheduled run that replaced an older waiting one also takes over its
 * "waiting for capacity" notice, so the owner is alerted once and not again on
 * every occurrence. The notice is withdrawn here, once, when this run has its
 * capacity or ends. A run that waits itself leaves it: its own notice takes
 * the older one's place. Best effort: the turn never fails on it.
 */
export function createReplacedRunWaitNotice(
  services: Pick<ActivityServices, "db" | "bus" | "observability"> & { workspaceId: string },
) {
  const { db, bus, observability, workspaceId } = services;
  const notice = {
    /** The claimed turn's scheduled run, when it has one. */
    runId: null as string | null,
    clear: async (): Promise<void> => {
      const runId = notice.runId;
      if (!runId) return;
      notice.runId = null;
      try {
        const withdrawn = await withdrawReplacedRunWaitNotice(db, { workspaceId, runId });
        if (withdrawn) {
          await publishDurableSessionEvents(
            bus,
            workspaceId,
            withdrawn.sessionId,
            withdrawn.events,
          );
        }
      } catch (error) {
        observability.warn("Withdrawing a replaced scheduled run's wait notice failed", {
          workspaceId,
          runId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },
    settle: async (result: RunAgentTurnResult): Promise<RunAgentTurnResult> => {
      if (result.status !== "waiting_capacity" && result.status !== "recovering") {
        await notice.clear();
      }
      return result;
    },
  };
  return notice;
}
