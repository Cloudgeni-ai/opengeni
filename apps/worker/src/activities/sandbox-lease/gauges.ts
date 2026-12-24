import { errorMessage } from "@opengeni/contracts/values";
import {
  type MeterableWarmLease,
  checkCreditLedgerAccountTotals,
  checkSessionTurnCreditTotals,
  countActiveRetainedProcessesByOwnerState,
  countActiveUsers,
  countExpiredDrainingSandboxLeases,
  countInteractionOnlyWarmLeasesByIdle,
  countQueuedTurns,
  countSandboxCheckpointArtifactsByState,
  countSandboxLeasesByLiveness,
  listCreditBalancesByAccount,
  listMeterableWarmLeases,
  readCreditGrantTotals,
  readManagedAuthNewSignupsSwitch,
  readRecentSandboxRecoveryObservations,
  readSandboxCheckpointStaleness,
  readSandboxRotationBacklog,
  readVerifiedSignupTrialSwitch,
  summarizeAutomationInventory,
  summarizeTurnHolds,
} from "@opengeni/db";
import {
  type SandboxInventoryProjectionDomain,
  recordInteractionOnlyLeaseGauges,
  recordSandboxInventoryProjectionFailure,
  recordSandboxInventoryProjectionSuccess,
  recordSandboxLeaseGauges,
  recordSandboxRecoveryObservationGauges,
  recordSandboxRotationBacklogGauges,
} from "../../observability-metrics/sandbox-fleet";
import {
  recordActiveUserGauges,
  recordCreditBalanceGauges,
  recordCreditGrantGauges,
  recordCreditLedgerTotalsCheck,
  recordManagedAuthNewSignupsSwitchGauge,
  recordSessionTurnCreditTotalsCheck,
  recordVerifiedSignupTrialDeploymentFlagGauge,
  recordVerifiedSignupTrialSwitchGauge,
  sampleAccountIds,
} from "../../observability-metrics/accounts";
import {
  recordAutomationInventoryGauges,
  recordCapacityWaitingTurnGauges,
  recordQueuedTurnHoldGauges,
  recordTurnsQueuedGauge,
} from "../../observability-metrics/turn-queue";
import { recordExpiredDrainingSandboxLeaseGauges } from "../../observability-metrics/sandbox-drains";
import { recordRetainedProcessInventoryGauges } from "../../observability-metrics/retained-processes";
import {
  recordSandboxCheckpointArtifactGauges,
  recordSandboxCheckpointStalenessGauges,
} from "../../observability-metrics/sandbox-checkpoints";
import type { ControlActivityServices as ActivityServices } from "../types";

export async function refreshQueueLeaseAndCreditGauges(
  db: ActivityServices["db"],
  settings: ActivityServices["settings"],
  observability: ActivityServices["observability"],
  /** The complete warm-lease list when the caller already read it. */
  warmLeases?: readonly MeterableWarmLease[],
): Promise<void> {
  await Promise.all([
    (async () => {
      try {
        recordTurnsQueuedGauge(observability, await countQueuedTurns(db));
      } catch (error) {
        observability.warn("sandbox reaper: queued-turn gauge refresh failed", {
          error: errorMessage(error),
        });
      }
    })(),
    (async () => {
      try {
        // One summary: the queued-turn hold split and the turns parked
        // waiting for subscription capacity (1485).
        const holds = await summarizeTurnHolds(db);
        recordQueuedTurnHoldGauges(observability, holds.queued);
        recordCapacityWaitingTurnGauges(observability, holds.capacityWaiting);
      } catch (error) {
        observability.warn("sandbox reaper: queued-turn hold gauge refresh failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    })(),
    (async () => {
      try {
        // Null until the summary's runtime grant lands (1746): no gauge yet.
        const automations = await summarizeAutomationInventory(db);
        if (automations) recordAutomationInventoryGauges(observability, automations);
      } catch (error) {
        observability.warn("sandbox reaper: automation inventory gauge refresh failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    })(),
    refreshSandboxInventoryGauge(observability, "leases", "sandbox-lease", async () => {
      recordSandboxLeaseGauges(observability, await countSandboxLeasesByLiveness(db));
    }),
    refreshSandboxInventoryGauge(
      observability,
      "checkpoint_artifacts",
      "checkpoint-artifact",
      async () => {
        recordSandboxCheckpointArtifactGauges(
          observability,
          await countSandboxCheckpointArtifactsByState(db),
        );
      },
    ),
    refreshSandboxInventoryGauge(
      observability,
      "recovery_observations",
      "recovery-observations",
      async () => {
        recordSandboxRecoveryObservationGauges(
          observability,
          await readRecentSandboxRecoveryObservations(db),
        );
      },
    ),
    refreshSandboxInventoryGauge(
      observability,
      "rotation_backlog",
      "rotation-backlog",
      async () => {
        recordSandboxRotationBacklogGauges(observability, await readSandboxRotationBacklog(db));
      },
    ),
    refreshSandboxInventoryGauge(
      observability,
      "checkpoint_staleness",
      "checkpoint-staleness",
      async () => {
        recordSandboxCheckpointStalenessGauges(
          observability,
          await readSandboxCheckpointStaleness(db),
        );
      },
    ),
    refreshSandboxInventoryGauge(
      observability,
      "retained_processes",
      "retained-process",
      async () => {
        recordRetainedProcessInventoryGauges(
          observability,
          await countActiveRetainedProcessesByOwnerState(db),
        );
      },
    ),
    refreshSandboxInventoryGauge(
      observability,
      "interaction_idle",
      "interaction-only-lease",
      async () => {
        recordInteractionOnlyLeaseGauges(
          observability,
          await countInteractionOnlyWarmLeasesByIdle(
            db,
            warmLeases ?? (await listMeterableWarmLeases(db)),
          ),
        );
      },
    ),
    refreshSandboxInventoryGauge(observability, "expired_drains", "expired-draining", async () => {
      recordExpiredDrainingSandboxLeaseGauges(
        observability,
        await countExpiredDrainingSandboxLeases(db),
      );
    }),
    (async () => {
      let accountIds: string[] = [];
      try {
        const balances = await listCreditBalancesByAccount(db);
        recordCreditBalanceGauges(observability, balances);
        accountIds = balances.map((balance) => balance.accountId);
      } catch (error) {
        observability.warn("sandbox reaper: credit-balance gauge refresh failed", {
          error: errorMessage(error),
        });
      }
      if (accountIds.length === 0) return;
      try {
        // A few random accounts per refresh: their kept ledger totals against
        // a recount, so drift shows up without reading the whole ledger.
        recordCreditLedgerTotalsCheck(
          observability,
          await checkCreditLedgerAccountTotals(db, sampleAccountIds(accountIds, 8)),
        );
      } catch (error) {
        observability.warn("sandbox reaper: credit ledger totals check failed", {
          error: errorMessage(error),
        });
      }
      try {
        // Likewise one bounded turn of a few random accounts: its kept turn
        // credit totals against the terminal trigger's full sum.
        recordSessionTurnCreditTotalsCheck(
          observability,
          await checkSessionTurnCreditTotals(db, sampleAccountIds(accountIds, 4)),
        );
      } catch (error) {
        recordSessionTurnCreditTotalsCheck(observability, null);
        observability.warn("sandbox reaper: session turn credit totals check failed", {
          error: errorMessage(error),
        });
      }
    })(),
    (async () => {
      try {
        recordActiveUserGauges(observability, await countActiveUsers(db));
      } catch (error) {
        observability.warn("sandbox reaper: active-user gauge refresh failed", {
          error: errorMessage(error),
        });
      }
    })(),
    (async () => {
      try {
        recordCreditGrantGauges(observability, await readCreditGrantTotals(db));
      } catch (error) {
        observability.warn("sandbox reaper: credit-grant gauge refresh failed", {
          error: errorMessage(error),
        });
      }
    })(),
    (async () => {
      recordVerifiedSignupTrialDeploymentFlagGauge(
        observability,
        settings.verifiedSignupTrialCreditsEnabled,
      );
      try {
        const trialSwitch = await readVerifiedSignupTrialSwitch(db);
        recordVerifiedSignupTrialSwitchGauge(observability, trialSwitch?.grantsEnabled === true);
      } catch (error) {
        observability.warn("sandbox reaper: trial-credit switch gauge refresh failed", {
          error: errorMessage(error),
        });
      }
    })(),
    (async () => {
      try {
        const signupsSwitch = await readManagedAuthNewSignupsSwitch(db);
        recordManagedAuthNewSignupsSwitchGauge(
          observability,
          signupsSwitch?.signupsEnabled !== false,
        );
      } catch (error) {
        observability.warn("sandbox reaper: new-signups switch gauge refresh failed", {
          error: errorMessage(error),
        });
      }
    })(),
  ]);
}

async function refreshSandboxInventoryGauge(
  observability: ActivityServices["observability"],
  domain: SandboxInventoryProjectionDomain,
  diagnosticName: string,
  refresh: () => Promise<void>,
): Promise<void> {
  try {
    await refresh();
    recordSandboxInventoryProjectionSuccess(observability, domain);
  } catch (error) {
    recordSandboxInventoryProjectionFailure(observability, domain);
    observability.warn(`sandbox reaper: ${diagnosticName} gauge refresh failed`, {
      error: errorMessage(error),
    });
  }
}
