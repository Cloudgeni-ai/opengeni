import { sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, withRlsContext } from "../database";
import { withLosslessContentWriteVersion } from "../lossless-json";
import { lockWorkspaceInferenceControl } from "../session-control/workspace-lock";
import { recoveryStateFromLeaseRow } from "./lease-rows";
import type { LeaseRow } from "./lease-types";
import { portableSelectionId } from "./portable-selection";
import {
  authorizedHistoricalArchiveGeneration,
  hasSandboxGroupAttemptActivityTx,
} from "./recovery-state";

/** Operator-only authorization for an exact historical checkpoint. Direct
 * database access is the authority boundary; subjectId records attribution.
 * This never resumes a turn or changes the archive/workspace generations. */
export async function authorizeHistoricalSandboxCheckpointRecovery(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sandboxGroupId: string;
    expectedEpoch: number;
    expectedWorkspaceGeneration: number;
    expectedArchiveGeneration: number;
    selectedRevision: string;
    operationId: string;
    subjectId: string;
    reason: string;
    acceptHistoricalCheckpoint: true;
  },
): Promise<{ authorized: boolean }> {
  if (
    input.acceptHistoricalCheckpoint !== true ||
    !input.subjectId.trim() ||
    !input.reason.trim()
  ) {
    throw new Error(
      "Historical checkpoint recovery requires an identified operator and explicit reason",
    );
  }
  return await withRlsContext(db, input, async (tx) => {
    await lockWorkspaceInferenceControl(tx, input.workspaceId, "update");
    const rows = await tx.execute<LeaseRow>(sql`select * from sandbox_leases
      where workspace_id = ${input.workspaceId} and sandbox_group_id = ${input.sandboxGroupId} for update`);
    const row = rows[0];
    if (
      !row ||
      row.backend !== "modal" ||
      row.liveness !== "cold" ||
      portableSelectionId(row) !== null ||
      row.instance_id !== null ||
      Number(row.lease_epoch) !== input.expectedEpoch ||
      Number(row.refcount) !== 0 ||
      Number(row.workspace_generation) !== input.expectedWorkspaceGeneration ||
      row.archive_generation === null ||
      Number(row.archive_generation) !== input.expectedArchiveGeneration ||
      input.expectedArchiveGeneration >= input.expectedWorkspaceGeneration ||
      recoveryStateFromLeaseRow(row).archive.current?.revision !== input.selectedRevision
    )
      return { authorized: false };
    if (await hasSandboxGroupAttemptActivityTx(tx, { ...input, idleGraceMs: 0 }))
      return { authorized: false };
    const blockers = await tx.execute<{ present: boolean }>(sql`select
      exists(select 1 from sandbox_lease_holders where lease_id = ${row.id})
      or exists(select 1 from sandbox_workspace_mutation_admissions where lease_id = ${row.id} and settled_at is null)
      or exists(select 1 from sandbox_retained_processes where lease_id = ${row.id} and state = 'active') as present`);
    if (blockers[0]?.present) return { authorized: false };
    if (
      row.resume_state?.opengeniHistoricalArchiveRecoveryId === input.operationId &&
      (await authorizedHistoricalArchiveGeneration(tx, row)) === input.expectedArchiveGeneration
    )
      return { authorized: true };
    const publicRecovery = row.public_recovery as Record<string, unknown> | null;
    // Only a completed public restore may be superseded by this new, exact
    // operator authorization. Never steal an accepted selection or silently
    // retry a failed public operation. Keep its full projection in the new
    // audit receipt; permanent public command receipts remain untouched.
    if (publicRecovery && publicRecovery.status !== "verified") return { authorized: false };
    const metadata = {
      version: 1,
      leaseId: row.id,
      leaseEpoch: input.expectedEpoch,
      workspaceGeneration: input.expectedWorkspaceGeneration,
      archiveGeneration: input.expectedArchiveGeneration,
      selectedRevision: input.selectedRevision,
      reason: input.reason,
      acceptedHistoricalCheckpoint: true,
      ...(publicRecovery ? { supersededPublicRecovery: publicRecovery } : {}),
    };
    await tx.insert(schema.auditEvents).values(
      withLosslessContentWriteVersion(
        {
          id: input.operationId,
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          subjectId: input.subjectId,
          action: "sandbox.historical_checkpoint_recovery.authorized",
          targetType: "sandbox_group",
          targetId: input.sandboxGroupId,
          metadata,
        },
        "metadata",
        "metadataCodecVersion",
      ),
    );
    await tx.execute(sql`update sandbox_leases set public_recovery = null,
      resume_state = jsonb_set(coalesce(resume_state, '{}'::jsonb),
      '{opengeniHistoricalArchiveRecoveryId}', ${JSON.stringify(input.operationId)}::jsonb), updated_at = now()
      where id = ${row.id}`);
    return { authorized: true };
  });
}
