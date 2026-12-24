import { sandboxWarmRateMicrosPerSecond } from "@opengeni/config";
import { errorMessage } from "@opengeni/contracts/values";
import {
  type MeterableWarmLease,
  accrueWarmSeconds,
  listAsleepMeteredWarmLeaseGroups,
  listMeterableWarmLeases,
} from "@opengeni/db";
import { recordCreditMicros } from "../../observability-metrics/model-usage";
import type { ControlActivityServices as ActivityServices } from "../types";
import { refreshQueueLeaseAndCreditGauges } from "./gauges";
import { SANDBOX_MAINTENANCE_ITEM_CONCURRENCY, forEachWithConcurrency } from "./sweep-support";

/**
 * The reaper-tick warm-meter pass (P2.1). Accrues warm-seconds for every WARM
 * viewer-only lease cross-workspace (the list fn excludes turn-held boxes — those
 * meter on the turn heartbeat). Returns the count accrued + the distinct
 * workspaces touched (so the force-drain pass only checks workspaces that have a
 * live warm box, not the whole fleet). Per-row best-effort: one row's metering
 * error must not abort the sweep.
 */
export async function accrueWarmTick(
  db: ActivityServices["db"],
  settings: ActivityServices["settings"],
  observability: ActivityServices["observability"],
): Promise<{
  accrued: number;
  workspaceIds: Set<string>;
  leases: MeterableWarmLease[];
  /** Whether `leases` is the complete warm-lease list (its read succeeded). */
  leasesRead: boolean;
}> {
  const workspaceIds = new Set<string>();
  let accrued = 0;
  let leases: MeterableWarmLease[] = [];
  try {
    leases = await listMeterableWarmLeases(db);
  } catch (error) {
    observability.warn("sandbox reaper: warm-lease read failed", {
      error: errorMessage(error),
    });
    return { accrued, workspaceIds, leases, leasesRead: false };
  }
  for (const lease of leases) {
    workspaceIds.add(lease.workspaceId);
  }
  // A sleeping box has nothing to meter until it wakes, yet each accrual
  // locks its lease row and commits. Staging held thousands of sleeping
  // boxes, so this pass committed hundreds of empty transactions a second.
  // One read per workspace finds them; a failed read meters as before.
  const asleep = await asleepMeteredWarmLeases(db, observability, leases);
  const due = leases.filter((lease) => !asleep.has(`${lease.workspaceId}:${lease.sandboxGroupId}`));
  await forEachWithConcurrency(due, SANDBOX_MAINTENANCE_ITEM_CONCURRENCY, async (lease) => {
    try {
      const rate =
        settings.sandboxWarmBillingMode === "usage_only"
          ? 0
          : sandboxWarmRateMicrosPerSecond(settings, lease.backend);
      const result = await accrueWarmSeconds(db, {
        accountId: lease.accountId,
        workspaceId: lease.workspaceId,
        sandboxGroupId: lease.sandboxGroupId,
        expectedEpoch: lease.leaseEpoch,
        warmRateMicrosPerSecond: rate,
        billingMode: settings.sandboxWarmBillingMode,
        subjectId: lease.sandboxGroupId,
      });
      if (result.accrued) {
        accrued += 1;
      }
      if (result.costMicros > 0 && settings.sandboxWarmBillingMode === "credits") {
        recordCreditMicros(observability, "usage", result.costMicros);
      }
    } catch (error) {
      observability.warn("sandbox reaper: warm-seconds accrual failed for lease", {
        workspaceId: lease.workspaceId,
        sandboxGroupId: lease.sandboxGroupId,
        error: errorMessage(error),
      });
    }
  });
  return { accrued, workspaceIds, leases, leasesRead: true };
}

/** `workspaceId:sandboxGroupId` of listed leases whose box sleeps, already metered. */
async function asleepMeteredWarmLeases(
  db: ActivityServices["db"],
  observability: ActivityServices["observability"],
  leases: readonly MeterableWarmLease[],
): Promise<Set<string>> {
  const byWorkspace = new Map<string, { accountId: string; sandboxGroupIds: string[] }>();
  for (const lease of leases) {
    const entry = byWorkspace.get(lease.workspaceId) ?? {
      accountId: lease.accountId,
      sandboxGroupIds: [],
    };
    entry.sandboxGroupIds.push(lease.sandboxGroupId);
    byWorkspace.set(lease.workspaceId, entry);
  }
  const asleep = new Set<string>();
  await forEachWithConcurrency(
    [...byWorkspace],
    SANDBOX_MAINTENANCE_ITEM_CONCURRENCY,
    async ([workspaceId, entry]) => {
      try {
        const groups = await listAsleepMeteredWarmLeaseGroups(db, {
          accountId: entry.accountId,
          workspaceId,
          sandboxGroupIds: entry.sandboxGroupIds,
        });
        for (const group of groups) asleep.add(`${workspaceId}:${group}`);
      } catch (error) {
        observability.warn("sandbox reaper: asleep warm-lease read failed", {
          workspaceId,
          error: errorMessage(error),
        });
      }
    },
  );
  return asleep;
}

/**
 * The reaper maintenance pass's read-only projections, for a reaper tick that
 * started no workflow because there was no work. Same gauges, same process:
 * the control worker both runs the cadence and polls the lifecycle queue.
 */
export async function refreshIdleSandboxReaperProjections(input: {
  db: ActivityServices["db"];
  settings: ActivityServices["settings"];
  observability: ActivityServices["observability"];
}): Promise<void> {
  await refreshQueueLeaseAndCreditGauges(input.db, input.settings, input.observability);
}
