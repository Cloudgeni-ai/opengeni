import { randomUUID } from "node:crypto";
import {
  claimTemporalScheduleCleanups,
  sessionListChangesFor,
  settleTemporalScheduleCleanup,
  type Database,
  type TemporalScheduleCleanupClaim,
} from "@opengeni/db";
import type { Observability } from "@opengeni/observability";
import { startWakeablePump } from "./queue-wake-pump";

const CLEANUP_BATCH_SIZE = 32;
const CLEANUP_CLAIM_SECONDS = 15;
const CLEANUP_POLL_INTERVAL_MS = 1_000;

type TemporalScheduleCleanupDependencies = {
  db: Database;
  /** `claim` names the deleted task, so its orchestration state can go too. */
  deleteSchedule: (
    temporalScheduleId: string,
    claim?: Pick<TemporalScheduleCleanupClaim, "workspaceId" | "scheduledTaskId">,
  ) => Promise<void>;
  observability?: Pick<Observability, "info" | "warn" | "error">;
};

/** The workflow client's `deleteScheduledTaskSchedule` input for a cleanup claim. */
export function scheduleCleanupDeleteInput(
  temporalScheduleId: string,
  claim?: Pick<TemporalScheduleCleanupClaim, "workspaceId" | "scheduledTaskId">,
): { temporalScheduleId: string; workspaceId?: string; scheduledTaskId?: string | null } {
  return claim
    ? { temporalScheduleId, workspaceId: claim.workspaceId, scheduledTaskId: claim.scheduledTaskId }
    : { temporalScheduleId };
}

/**
 * The deleted task a `deleteScheduledTaskSchedule` input names: its
 * workspace, and its id when the claim carries one (otherwise the schedule
 * id finds it in that workspace).
 */
export function scheduledTaskRemovalOf(input: {
  workspaceId?: string;
  scheduledTaskId?: string | null;
}): { workspaceId: string; taskId: string | null } | undefined {
  return input.workspaceId
    ? { workspaceId: input.workspaceId, taskId: input.scheduledTaskId ?? null }
    : undefined;
}

export type TemporalScheduleCleanupBatchResult = {
  claimed: number;
  deleted: number;
  failed: number;
  stale: number;
};

function cleanupError(error: unknown): string {
  if (error instanceof Error) {
    return `${error.name}: ${error.message}`.slice(0, 2000);
  }
  return String(error).slice(0, 2000);
}

/** When a failed cleanup is due again: the settlement's backoff (1 s doubling, at most 300 s). */
function cleanupRetryMs(attemptCount: number): number {
  return Math.min(300, Math.max(1, 2 ** Math.min(attemptCount - 1, 8))) * 1000;
}

/** Settle exact claims concurrently; every external delete is idempotent. */
export async function processTemporalScheduleCleanupClaims(
  deps: TemporalScheduleCleanupDependencies,
  claims: readonly TemporalScheduleCleanupClaim[],
  onRetryAt?: (at: number) => void,
): Promise<TemporalScheduleCleanupBatchResult> {
  const results = await Promise.all(
    claims.map(async (claim): Promise<"deleted" | "failed" | "stale"> => {
      try {
        await deps.deleteSchedule(claim.temporalScheduleId, claim);
        const settled = await settleTemporalScheduleCleanup(deps.db, {
          id: claim.id,
          claimId: claim.claimId,
        });
        return settled ? "deleted" : "stale";
      } catch (error) {
        const message = cleanupError(error);
        try {
          const settled = await settleTemporalScheduleCleanup(deps.db, {
            id: claim.id,
            claimId: claim.claimId,
            error: message,
          });
          if (!settled) return "stale";
          onRetryAt?.(Date.now() + cleanupRetryMs(claim.attemptCount));
        } catch (settlementError) {
          deps.observability?.error("Temporal schedule cleanup settlement failed", {
            cleanupId: claim.id,
            temporalScheduleId: claim.temporalScheduleId,
            attemptCount: claim.attemptCount,
            error: cleanupError(settlementError),
          });
        }
        deps.observability?.warn("Temporal schedule cleanup will retry", {
          cleanupId: claim.id,
          temporalScheduleId: claim.temporalScheduleId,
          attemptCount: claim.attemptCount,
          error: message,
        });
        return "failed";
      }
    }),
  );

  return {
    claimed: claims.length,
    deleted: results.filter((result) => result === "deleted").length,
    failed: results.filter((result) => result === "failed").length,
    stale: results.filter((result) => result === "stale").length,
  };
}

/** Claim and process one globally bounded batch. */
export async function drainTemporalScheduleCleanupOutbox(
  deps: TemporalScheduleCleanupDependencies,
  onRetryAt?: (at: number) => void,
): Promise<TemporalScheduleCleanupBatchResult> {
  const claims = await claimTemporalScheduleCleanups(deps.db, {
    claimId: randomUUID(),
    limit: CLEANUP_BATCH_SIZE,
    claimSeconds: CLEANUP_CLAIM_SECONDS,
  });
  return await processTemporalScheduleCleanupClaims(deps, claims, onRetryAt);
}

/**
 * Start one non-overlapping reconciliation loop. PostgreSQL claims coordinate
 * replicas; an API crash merely delays the exact row until its short claim
 * expires. When idle it waits for the database's hint that a cleanup was
 * queued (see `startWakeablePump`).
 */
export function startTemporalScheduleCleanupPump(
  deps: TemporalScheduleCleanupDependencies,
  options: { intervalMs?: number; idleMaxMs?: number } = {},
): () => Promise<void> {
  return startWakeablePump({
    queues: ["temporal_schedule_cleanup"],
    source: sessionListChangesFor(deps.db),
    intervalMs: Math.max(100, options.intervalMs ?? CLEANUP_POLL_INTERVAL_MS),
    ...(options.idleMaxMs === undefined ? {} : { idleMaxMs: options.idleMaxMs }),
    pass: async (context) => {
      try {
        const result = await drainTemporalScheduleCleanupOutbox(deps, (at) => context.retryAt(at));
        if (result.claimed > 0) {
          deps.observability?.info("Temporal schedule cleanup batch settled", result);
        }
        return result.claimed > 0;
      } catch (error) {
        deps.observability?.error("Temporal schedule cleanup claim failed", {
          error: cleanupError(error),
        });
        return true;
      }
    },
  });
}
