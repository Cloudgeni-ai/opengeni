import { errorMessage } from "@opengeni/contracts/values";
import {
  computeSandboxNamed,
  computeSandboxesInUse,
  endComputeGroupOfArchivedChats,
  listStaleComputeSandboxEnrollments,
  nestedPostgresMessage,
  revokeSandboxEnrollment,
  revokeStaleComputeSandboxEnrollment,
} from "@opengeni/db";
import {
  ComputeControlClient,
  createComputeOrphanSweepProgress,
  reconcileStaleComputeEnrollments,
  sweepComputeOrphans,
} from "@opengeni/runtime/sandbox";
import { Context } from "@temporalio/activity";
import type { ControlActivityServices as ActivityServices } from "../types";

/** How often one worker lists Opengeni compute for orphans. Orphans are
 * rare (a lost create answer, a failed cleanup, a crash), so a few minutes'
 * delay costs little and keeps the control service's listing off every 30 s maintenance tick. */
export const COMPUTE_ORPHAN_SWEEP_INTERVAL_MS = 5 * 60_000;

let lastComputeOrphanSweepAtMs = Number.NEGATIVE_INFINITY;

/** This worker's traversal of the control service's inventory, carried between passes. */
const computeOrphanSweepProgress = createComputeOrphanSweepProgress();

/** This worker's traversal of the stale-enrollment inventory, likewise. */
const staleComputeEnrollmentProgress = createComputeOrphanSweepProgress();

/** The most one compute orphan sweep may take: the stale-enrollment reconcile,
 * the control service's listing, every database check and revoke (lock waits included)
 * and every delete. It shares a five-minute maintenance activity with the
 * other sweeps; what it does not reach is the next sweep's. */
export const COMPUTE_ORPHAN_SWEEP_BUDGET_MS = 60_000;

/** The part of that budget the stale-enrollment reconcile may use, so the
 * listing sweep always keeps the rest. */
export const COMPUTE_STALE_ENROLLMENT_BUDGET_MS = 15_000;

/** The most one candidate's database work may take (lock waits included), so
 * a stuck one fails and sits out instead of holding a slot for the pass. */
export const COMPUTE_SWEEP_ITEM_DB_BUDGET_MS = 5_000;

/** The activity's cancellation, when this runs inside a Temporal activity. */
function activityCancellationSignal(): AbortSignal | undefined {
  try {
    return Context.current().cancellationSignal;
  } catch {
    return undefined;
  }
}

/** Why a query failed, without the query and its parameters the driver's error repeats. */
function databaseFailureReason(error: unknown): string {
  const cause = error instanceof Error ? error.cause : undefined;
  return nestedPostgresMessage(error) ?? errorMessage(cause ?? error);
}

export async function sweepComputeOrphansForConfiguredBackend(
  settings: ActivityServices["settings"],
  db: ActivityServices["db"],
  observability: ActivityServices["observability"],
): Promise<number> {
  const nowMs = Date.now();
  if (nowMs - lastComputeOrphanSweepAtMs < COMPUTE_ORPHAN_SWEEP_INTERVAL_MS) return 0;
  lastComputeOrphanSweepAtMs = nowMs;
  const cancellation = activityCancellationSignal();
  const budget = AbortSignal.timeout(COMPUTE_ORPHAN_SWEEP_BUDGET_MS);
  const signal = cancellation ? AbortSignal.any([budget, cancellation]) : budget;
  const bound = { deadlineAtMs: nowMs + COMPUTE_ORPHAN_SWEEP_BUDGET_MS, signal };
  /** One candidate's database work: its own short deadline inside the pass. */
  const itemBound = (outer: { deadlineAtMs: number; signal: AbortSignal }) => ({
    deadlineAtMs: Math.min(outer.deadlineAtMs, Date.now() + COMPUTE_SWEEP_ITEM_DB_BUDGET_MS),
    signal: outer.signal,
  });
  // Enrollments whose sandbox is already gone are not in any listing from the control service:
  // revoke them from Opengeni's own records, whether or not compute is still
  // configured. This uses only part of the budget, so the listing sweep runs too.
  const staleSignal = AbortSignal.any([
    signal,
    AbortSignal.timeout(COMPUTE_STALE_ENROLLMENT_BUDGET_MS),
  ]);
  const staleBound = {
    deadlineAtMs: Math.min(bound.deadlineAtMs, nowMs + COMPUTE_STALE_ENROLLMENT_BUDGET_MS),
    signal: staleSignal,
  };
  try {
    const stale = await reconcileStaleComputeEnrollments({
      list: async (after) => await listStaleComputeSandboxEnrollments(db, after, staleBound),
      revoke: async (candidate) =>
        await revokeStaleComputeSandboxEnrollment(db, candidate, itemBound(staleBound)),
      nowMs,
      signal: staleSignal,
      progress: staleComputeEnrollmentProgress,
    });
    for (const revoked of stale.revoked) {
      observability.warn("sandbox reaper: revoked stale compute sandbox enrollment", {
        ...revoked,
      });
    }
    if (stale.failed > 0) {
      observability.warn("sandbox reaper: stale compute enrollment revokes failed", {
        failed: stale.failed,
      });
    }
  } catch (error) {
    observability.warn("sandbox reaper: stale compute enrollment inventory failed", {
      error: errorMessage(error),
    });
  }
  if (!settings.computeApiUrl || !settings.computeApiKey || !settings.computeLinkUrl) return 0;
  if (signal.aborted) return 0;
  // A failed batch read only costs time (its sandboxes get the exact checks),
  // so nothing else would show that every pass is paying it.
  let failedReads = 0;
  let firstReadError: string | undefined;
  const result = await sweepComputeOrphans({
    // Short requests that all end with the budget: an unreachable control service or a
    // stalled delete must not hold up the rest of the maintenance pass.
    control: new ComputeControlClient({
      baseUrl: settings.computeApiUrl,
      apiKey: settings.computeApiKey,
      requestTimeoutMs: 20_000,
      maxAttempts: 2,
      signal,
    }),
    gateway: settings.computeLinkUrl,
    // One read per batch passes over the sandboxes plainly in use; the checks
    // below decide the rest, each at the moment it is acted on.
    inUse: async (workspaceId, sandboxes) => {
      try {
        return await computeSandboxesInUse(db, { workspaceId, sandboxes }, itemBound(bound));
      } catch (error) {
        // A stopped sweep did not fail the read.
        if (!signal.aborted) {
          failedReads += 1;
          firstReadError ??= databaseFailureReason(error);
        }
        throw error;
      }
    },
    named: async (identity) => await computeSandboxNamed(db, identity, itemBound(bound)),
    // A sandbox every chat of which is archived has no use left: end its
    // group, and the drain deletes it as it does for a deleted chat.
    endIfUnused: async (identity) =>
      await endComputeGroupOfArchivedChats(db, identity, itemBound(bound)),
    revokeEnrollment: async (input) => {
      await revokeSandboxEnrollment(db, input, itemBound(bound));
    },
    nowMs,
    signal,
    progress: computeOrphanSweepProgress,
  });
  if (failedReads > 0) {
    observability.warn("sandbox reaper: compute sandbox batch reads failed", {
      failed: failedReads,
      error: firstReadError,
    });
  }
  for (const deleted of result.deleted) {
    observability.warn("sandbox reaper: deleted compute orphan sandbox", { ...deleted });
  }
  for (const ended of result.ended) {
    observability.info("sandbox reaper: ending the compute sandbox of archived chats", {
      ...ended,
    });
  }
  if (result.examined > 0) {
    observability.info("sandbox reaper: compute orphan sweep completed", {
      examined: result.examined,
      deleted: result.deleted.length,
      ended: result.ended.length,
      failed: result.failed,
      stoppedEarly: signal.aborted,
    });
  }
  return result.deleted.length;
}
