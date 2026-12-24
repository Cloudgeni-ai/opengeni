import { Context } from "@temporalio/activity";
import { errorMessage } from "@opengeni/contracts/values";
import { recordRigAuditEvent, rigChangeVerificationWorkflowId } from "@opengeni/core";
import {
  getRig,
  getRigChange,
  listVerifyingRigChanges,
  settleEndedRigChangeVerification,
  verifyingRigChangesAvailable,
} from "@opengeni/db";
import type { ControlActivityServices } from "../types";
import { systemGrant } from "./lifecycle";

const PAGE_SIZE = 200;
/** A start is recorded shortly after its change turns `verifying`. */
const MINIMUM_AGE_MS = 5 * 60_000;
/** Below the activity's own five minutes, so a pass always ends by itself. */
const PASS_BUDGET_MS = 3 * 60_000;

export const RIG_VERIFICATION_ENDED_ERROR =
  "The verification stopped before it finished. Verify again.";

export type SettleEndedRigVerificationsResult = {
  skipped: boolean;
  listed: number;
  settled: number;
  failed: number;
};

function heartbeat(): void {
  try {
    Context.current().heartbeat();
  } catch {
    // Called outside a Temporal activity (tests, embedded calls).
  }
}

/**
 * Marks changes `failed` whose verification run ended without a result (its
 * worker died, it timed out, or its start was never delivered), so they can be
 * verified again. Only the workflow engine's word that the run ended counts: a
 * slow run that is still open is left alone however long it takes.
 */
export function createRigVerificationSettlementActivities(
  services: () => Promise<ControlActivityServices>,
) {
  return {
    async settleEndedRigVerifications(): Promise<SettleEndedRigVerificationsResult> {
      const { db, observability, inspectRigVerificationRun } = await services();
      const result = { skipped: true, listed: 0, settled: 0, failed: 0 };
      if (!inspectRigVerificationRun) return result;
      const settle = async (workspaceId: string, changeId: string): Promise<boolean> => {
        // Read before the run is looked up: a restart after this read moves
        // `updatedAt`, and the settlement below then does nothing.
        const change = await getRigChange(db, workspaceId, changeId);
        const attempt = change?.verification?.attempt;
        if (
          change?.status !== "verifying" ||
          typeof attempt !== "number" ||
          Date.now() - Date.parse(change.updatedAt) < MINIMUM_AGE_MS
        ) {
          return false;
        }
        // During a rollout a run on the previous release can raise the attempt
        // it was started for by one, so the run before counts too.
        for (const candidate of attempt > 1 ? [attempt, attempt - 1] : [attempt]) {
          const runId = rigChangeVerificationWorkflowId(changeId, candidate);
          if ((await inspectRigVerificationRun(runId)) !== "ended") return false;
        }
        const settled = await settleEndedRigChangeVerification(db, workspaceId, changeId, {
          updatedAt: change.updatedAt,
          finishedAt: new Date().toISOString(),
          error: RIG_VERIFICATION_ENDED_ERROR,
        });
        if (!settled) return false;
        const rig = await getRig(db, workspaceId, settled.rigId);
        if (rig) {
          await recordRigAuditEvent(db, {
            grant: systemGrant(rig),
            action: "rig.change.failed",
            rigId: rig.id,
            metadata: { changeId },
          });
        }
        return true;
      };
      try {
        if (!(await verifyingRigChangesAvailable(db))) return result;
        result.skipped = false;
        const deadline = Date.now() + PASS_BUDGET_MS;
        let afterId: string | null = null;
        while (Date.now() < deadline) {
          const page = await listVerifyingRigChanges(db, { afterId, limit: PAGE_SIZE });
          for (const { workspaceId, changeId } of page) {
            if (Date.now() >= deadline) break;
            heartbeat();
            result.listed += 1;
            try {
              if (await settle(workspaceId, changeId)) result.settled += 1;
            } catch (error) {
              // The engine or the database was unreachable: the next pass retries.
              result.failed += 1;
              observability.warn("sandbox environment verification could not be checked", {
                workspaceId,
                changeId,
                error: errorMessage(error),
              });
            }
          }
          if (page.length < PAGE_SIZE) break;
          afterId = page.at(-1)!.changeId;
        }
      } catch (error) {
        observability.warn("sandbox environment verification sweep failed", {
          error: errorMessage(error),
        });
      }
      if (result.settled > 0) {
        observability.info("ended sandbox environment verifications settled", { ...result });
      }
      return result;
    },
  };
}
