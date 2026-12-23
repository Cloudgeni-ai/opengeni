import { errorMessage } from "@opengeni/contracts/values";
import {
  claimModalProviderCreateRecovery,
  listLiveModalSandboxLeaseAttributions,
  listPendingModalProviderCreates,
  modalProviderCreateOutlivedProvider,
  recordRecoveredModalProviderCreate,
  rlsContextForWorkspace,
  settleExpiredModalProviderCreate,
} from "@opengeni/db";
import {
  type ModalOrphanSweepTermination,
  findModalProviderCreateReceipt,
  modalAppHasRunningSandboxes,
  sweepModalOrphanSandboxes,
} from "@opengeni/runtime/sandbox";
import { recordModalProviderCreateRecovery } from "../../observability-metrics/sandbox-drains";
import {
  recordModalSandboxInventoryGauges,
  recordSandboxInventoryProjectionFailure,
  recordSandboxInventoryProjectionSuccess,
} from "../../observability-metrics/sandbox-fleet";
import type { ControlActivityServices as ActivityServices } from "../types";
import { forEachWithConcurrency } from "./sweep-support";

/**
 * Whether the Modal orphan sweep could act: the deployment uses Modal and its
 * app has an unfinished sandbox. Called only once the database checks found no
 * warm lease, so an empty listing is the sweep's complete, empty inventory and
 * is projected exactly as the sweep would project it.
 */
export async function modalOrphanSweepMayHaveWork(input: {
  settings: ActivityServices["settings"];
  observability: ActivityServices["observability"];
  hasRunningSandboxes?: (settings: ActivityServices["settings"]) => Promise<boolean>;
}): Promise<boolean> {
  const { settings, observability } = input;
  if (!modalOrphanSweepConfigured(settings)) return false;
  if (await (input.hasRunningSandboxes ?? modalAppHasRunningSandboxes)(settings)) return true;
  recordModalSandboxInventoryGauges(observability, {
    running: 0,
    unleased: 0,
    liveLeaseInstancesMissing: 0,
  });
  recordSandboxInventoryProjectionSuccess(observability, "modal_provider");
  return false;
}

function modalOrphanSweepConfigured(settings: ActivityServices["settings"]): boolean {
  return (
    settings.sandboxBackend === "modal" || !!settings.modalTokenId || !!settings.modalTokenSecret
  );
}

export async function reconcileModalProviderCreates(
  db: ActivityServices["db"],
  settings: ActivityServices["settings"],
  observability: ActivityServices["observability"],
  discover: typeof findModalProviderCreateReceipt = findModalProviderCreateReceipt,
): Promise<void> {
  if (settings.sandboxBackend !== "modal" && !settings.modalTokenId && !settings.modalTokenSecret)
    return;
  const candidates = await listPendingModalProviderCreates(db);
  await forEachWithConcurrency(candidates, 2, async (candidate) => {
    try {
      const { accountId } = await rlsContextForWorkspace(db, candidate.workspaceId);
      const identity = { ...candidate, accountId };
      const attempt = await claimModalProviderCreateRecovery(db, identity);
      if (!attempt) return;
      // Past the provider's maximum sandbox lifetime nothing from this create
      // can be running, so there is nothing left to discover.
      if (modalProviderCreateOutlivedProvider(attempt)) {
        const settled = await settleExpiredModalProviderCreate(db, { ...identity, attempt });
        if (settled) {
          recordModalProviderCreateRecovery(observability, "settled_expired");
          observability.warn(
            "sandbox reaper: settled a Modal create whose outcome stayed unknown past the provider's maximum sandbox lifetime",
            { ...candidate, operationId: attempt.operationId, startedAt: attempt.startedAt },
          );
        }
        return;
      }
      const instanceId = await discover(settings, attempt);
      if (!instanceId) {
        // Absence never settles an unknown dispatch; only the lifetime above does.
        recordModalProviderCreateRecovery(observability, "unresolved");
        return;
      }
      if (await recordRecoveredModalProviderCreate(db, { ...identity, attempt, instanceId })) {
        recordModalProviderCreateRecovery(observability, "recovered");
        observability.info("sandbox reaper: recovered Modal create receipt", {
          ...candidate,
          operationId: attempt.operationId,
          instanceId,
        });
      }
    } catch (error) {
      recordModalProviderCreateRecovery(observability, "unresolved");
      observability.warn("sandbox reaper: Modal create remains fenced pending discovery", {
        ...candidate,
        error: errorMessage(error),
      });
    }
  });
}

export function modalOrphanTerminationStillEligible(
  latest: Awaited<ReturnType<typeof listLiveModalSandboxLeaseAttributions>>,
  candidate: ModalOrphanSweepTermination,
): boolean {
  // The provider may have accepted a create whose reply has not arrived.
  // Before attribution, neither its ID nor its separately-applied tags are
  // available here. Postpone orphan deletion while any such owner exists;
  // age/absence cannot distinguish its provider from an abandoned one.
  if (latest.some((lease) => lease.liveness === "warming" && lease.instanceId === null)) {
    return false;
  }
  return modalOrphanCandidateStillUnowned(latest, candidate);
}

/** Live leases still WARM on an instance the complete listing did not show.
 * A draining lease legitimately loses its box mid-drain (capture, terminate,
 * then cold), and warming has not published a box yet, so only a warm lease
 * whose exact box is gone is a zombie. */
export function countWarmModalLeasesMissingInstance(
  latest: Awaited<ReturnType<typeof listLiveModalSandboxLeaseAttributions>>,
  missingInstanceIds: string[],
): number {
  return missingInstanceIds.filter((instanceId) =>
    latest.some((lease) => lease.liveness === "warm" && lease.instanceId === instanceId),
  ).length;
}

/** Whether no live lease owns the candidate box by exact instance or by its
 * attribution tags. Unlike termination eligibility this ignores the pending
 * create postponement: a postponed orphan is still running without a lease. */
export function modalOrphanCandidateStillUnowned(
  latest: Awaited<ReturnType<typeof listLiveModalSandboxLeaseAttributions>>,
  candidate: ModalOrphanSweepTermination,
): boolean {
  if (latest.some((lease) => lease.instanceId === candidate.sandboxId)) {
    return false;
  }

  const leaseId = candidate.tags.opengeni_lease_id;
  const workspaceId = candidate.tags.opengeni_workspace_id;
  const sandboxGroupId = candidate.tags.opengeni_sandbox_group_id;
  if (!leaseId || !workspaceId || !sandboxGroupId) {
    return true;
  }
  const activeAttribution = latest.find(
    (lease) =>
      lease.leaseId === leaseId &&
      lease.workspaceId === workspaceId &&
      lease.sandboxGroupId === sandboxGroupId,
  );
  return Boolean(
    !activeAttribution ||
    (activeAttribution.instanceId !== null && activeAttribution.instanceId !== candidate.sandboxId),
  );
}

export async function sweepModalOrphansForConfiguredBackend(
  settings: ActivityServices["settings"],
  db: ActivityServices["db"],
  observability: ActivityServices["observability"],
): Promise<number> {
  // Keep the provider-side sweep tightly scoped to deployments that have a Modal
  // app path configured. Local/docker-only workers should not attempt Modal API
  // calls just because modalAppName has a default.
  if (!modalOrphanSweepConfigured(settings)) {
    return 0;
  }
  let liveLeases: Awaited<ReturnType<typeof listLiveModalSandboxLeaseAttributions>>;
  try {
    liveLeases = await listLiveModalSandboxLeaseAttributions(db);
  } catch (error) {
    observability.warn("sandbox reaper: live Modal lease attribution read failed", {
      error: errorMessage(error),
    });
    return 0;
  }

  const result = await sweepModalOrphanSandboxes(settings, liveLeases, {
    revalidateTermination: async (candidate) => {
      const latest = await listLiveModalSandboxLeaseAttributions(db);
      return modalOrphanTerminationStillEligible(latest, candidate);
    },
  });
  // Only a complete listing is an inventory; a pass cut short by the
  // termination budget leaves the previous projection to age out as stale.
  // Re-read durable ownership after the listing so a lease that started or
  // finished while the app was being listed is not reported as a leak.
  if (result.inventory.complete) {
    try {
      const latest = await listLiveModalSandboxLeaseAttributions(db);
      recordModalSandboxInventoryGauges(observability, {
        running: result.inventory.running,
        unleased: result.inventory.unterminated.filter((candidate) =>
          modalOrphanCandidateStillUnowned(latest, candidate),
        ).length,
        liveLeaseInstancesMissing: countWarmModalLeasesMissingInstance(
          latest,
          result.inventory.missingLiveLeaseInstanceIds,
        ),
      });
      recordSandboxInventoryProjectionSuccess(observability, "modal_provider");
    } catch (error) {
      recordSandboxInventoryProjectionFailure(observability, "modal_provider");
      observability.warn("sandbox reaper: Modal inventory ownership re-read failed", {
        error: errorMessage(error),
      });
    }
  }
  for (const terminated of result.terminated) {
    observability.warn("sandbox reaper: terminated Modal orphan sandbox", {
      sandboxId: terminated.sandboxId,
      reason: terminated.reason,
      tags: JSON.stringify(terminated.tags),
    });
  }
  if (result.examined > 0) {
    observability.info("sandbox reaper: Modal orphan sweep completed", {
      examined: result.examined,
      terminated: result.terminated.length,
      skipped: result.skipped,
      appName: settings.modalAppName,
    });
  }
  return result.terminated.length;
}
