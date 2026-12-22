import { errorMessage } from "@opengeni/contracts/values";
import {
  adoptLegacyModalCheckpointArtifact,
  claimSandboxCheckpointArtifactsForGc,
  listLegacyModalCheckpointSlots,
  pruneDeletedSandboxCheckpointArtifacts,
  settleSandboxCheckpointArtifactGc,
} from "@opengeni/db";
import {
  ModalCheckpointBindingFencedError,
  deleteModalCheckpointSnapshot,
  resolveModalCheckpointProviderBindingForLiveSandbox,
} from "@opengeni/runtime/sandbox";
import { recordSandboxCheckpointArtifactOutcome } from "../../observability-metrics/sandbox-checkpoints";
import type { ControlActivityServices as ActivityServices } from "../types";
import { SANDBOX_MAINTENANCE_ITEM_CONCURRENCY, forEachWithConcurrency } from "./sweep-support";

const CHECKPOINT_GC_LIMIT = 50;

const CHECKPOINT_GC_CLAIM_TTL_MS = 10 * 60_000;

/** The checkpoint artifact GC claim TTL, which the reaper's work check previews. */
export const SANDBOX_CHECKPOINT_GC_CLAIM_TTL_MS = CHECKPOINT_GC_CLAIM_TTL_MS;

const CHECKPOINT_TOMBSTONE_RETENTION_MS = 30 * 24 * 60 * 60_000;

const CHECKPOINT_TOMBSTONE_PRUNE_LIMIT = 500;

/**
 * A deletion the credential fence refused (the checkpoint's Modal binding is
 * not this deployment's) counts apart from other failures: the settle stops
 * retrying it after a few refusals in a row (delete_fenced, migration 1934).
 */
export function checkpointDeleteFailureOutcome(error: unknown): "delete_refused" | "delete_failed" {
  return error instanceof ModalCheckpointBindingFencedError ? "delete_refused" : "delete_failed";
}

export async function gcSandboxCheckpointArtifacts(
  db: ActivityServices["db"],
  settings: ActivityServices["settings"],
  observability: ActivityServices["observability"],
): Promise<{ claimed: number; deleted: number; failed: number }> {
  // Explicit OPENGENI_MODAL_TOKEN_* settings are optional: the SDK also supports
  // an operator-provisioned Modal profile. Durable artifacts must not become
  // immortal merely because credentials arrive through that supported path.
  const adopted = await adoptLegacyModalCheckpointReceipts(db, settings, observability).catch(
    (error) => {
      observability.warn("sandbox reaper: legacy Modal checkpoint discovery failed", {
        error: errorMessage(error),
      });
      return 0;
    },
  );
  if (adopted > 0) {
    recordSandboxCheckpointArtifactOutcome(observability, "legacy_adopted", adopted);
    observability.info("sandbox reaper: adopted legacy Modal checkpoint receipts", { adopted });
  }
  const claimId = crypto.randomUUID();
  const claims = await claimSandboxCheckpointArtifactsForGc(db, {
    claimId,
    limit: CHECKPOINT_GC_LIMIT,
    claimTtlMs: CHECKPOINT_GC_CLAIM_TTL_MS,
  });
  recordSandboxCheckpointArtifactOutcome(observability, "claimed", claims.length);
  let deleted = 0;
  let failed = 0;
  await forEachWithConcurrency(claims, SANDBOX_MAINTENANCE_ITEM_CONCURRENCY, async (claim) => {
    try {
      if (claim.providerBackend !== "modal") {
        throw new Error(`Unsupported checkpoint provider ${claim.providerBackend}`);
      }
      await deleteModalCheckpointSnapshot(settings, claim.providerBindingKey, claim.objectId);
      const settled = await settleSandboxCheckpointArtifactGc(db, {
        artifactId: claim.id,
        claimId,
        deleted: true,
        retryAfterMs: 1_000,
      });
      if (settled) {
        deleted += 1;
        recordSandboxCheckpointArtifactOutcome(observability, "deleted");
      }
    } catch (error) {
      failed += 1;
      const outcome = checkpointDeleteFailureOutcome(error);
      const retryAfterMs = Math.min(
        6 * 60 * 60_000,
        5_000 * 2 ** Math.min(claim.deleteAttempts, 17),
      );
      await settleSandboxCheckpointArtifactGc(db, {
        artifactId: claim.id,
        claimId,
        deleted: false,
        error: errorMessage(error),
        retryAfterMs,
      }).catch(() => false);
      recordSandboxCheckpointArtifactOutcome(observability, outcome);
      observability.warn("sandbox reaper: checkpoint artifact delete failed", {
        artifactId: claim.id,
        providerBackend: claim.providerBackend,
        objectKind: claim.objectKind,
        attempt: claim.deleteAttempts,
        refused: outcome === "delete_refused",
        error: errorMessage(error),
      });
    }
  });
  const pruned = await pruneDeletedSandboxCheckpointArtifacts(
    db,
    CHECKPOINT_TOMBSTONE_RETENTION_MS,
    CHECKPOINT_TOMBSTONE_PRUNE_LIMIT,
  );
  recordSandboxCheckpointArtifactOutcome(observability, "tombstone_pruned", pruned);
  return { claimed: claims.length, deleted, failed };
}

async function adoptLegacyModalCheckpointReceipts(
  db: ActivityServices["db"],
  settings: ActivityServices["settings"],
  observability: ActivityServices["observability"],
): Promise<number> {
  const slots = await listLegacyModalCheckpointSlots(db, 25);
  if (slots.length === 0) return 0;
  const bindings = new Map<
    string,
    Promise<Awaited<ReturnType<typeof resolveModalCheckpointProviderBindingForLiveSandbox>>>
  >();
  let adopted = 0;
  await forEachWithConcurrency(slots, SANDBOX_MAINTENANCE_ITEM_CONCURRENCY, async (slot) => {
    try {
      let binding = bindings.get(slot.instanceId);
      if (!binding) {
        binding = resolveModalCheckpointProviderBindingForLiveSandbox(settings, slot.instanceId);
        bindings.set(slot.instanceId, binding);
      }
      const resolvedBinding = await binding;
      if (
        await adoptLegacyModalCheckpointArtifact(db, {
          accountId: slot.accountId,
          workspaceId: slot.workspaceId,
          sandboxGroupId: slot.sandboxGroupId,
          leaseId: slot.leaseId,
          leaseEpoch: slot.leaseEpoch,
          workspaceGeneration: slot.workspaceGeneration,
          slot: slot.slot,
          archiveBase64: slot.archiveBase64,
          descriptor: slot.descriptor,
          providerBindingKey: resolvedBinding.key,
          providerBinding: resolvedBinding.binding,
        })
      ) {
        adopted += 1;
      }
    } catch (error) {
      observability.warn("sandbox reaper: legacy Modal checkpoint adoption failed", {
        workspaceId: slot.workspaceId,
        sandboxGroupId: slot.sandboxGroupId,
        slot: slot.slot,
        error: errorMessage(error),
      });
    }
  });
  return adopted;
}
