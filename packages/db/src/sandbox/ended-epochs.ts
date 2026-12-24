import { sql } from "drizzle-orm";
import { type Database, rawRows, withSessionActivityRlsContext } from "../database";
import type { TerminatedSandboxSetupBox } from "../sessions/turn-metadata";
import {
  type LostProviderBlockerScope,
  assertLostProviderCommandSessionsLockedTx,
  lockExactLostProviderWorkspaceBlockersTx,
  lockLostProviderCommandSessionsTx,
  settleExactLostProviderWorkspaceBlockersTx,
  withLostProviderCommandSessionRetry,
} from "./lost-provider-blockers";
import type { LostProviderWorkspaceSettlement } from "./warming";

export type EndedEpochBlockerTuple = {
  accountId: string;
  workspaceId: string;
  leaseId: string;
  sandboxGroupId: string;
  lostEpoch: number;
  lostBackend: string;
  lostInstanceId: string;
};

/**
 * Exact provider tuples (lease, epoch, Modal box) that still hold an open
 * request although the lease has moved to a later epoch and another box. (An
 * open PTY always belongs to an active process on its tuple.) Lease succession alone does not prove the old box is gone: the caller
 * inspects it and settles only on a terminal observation
 * (`settleEndedEpochWorkspaceBlockers`). Tuples with an active retained
 * process are left to retained-process reconciliation.
 */
export async function listEndedEpochWorkspaceBlockers(
  db: Database,
  input: { limit: number },
): Promise<EndedEpochBlockerTuple[]> {
  if (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 500) {
    throw new Error("Ended-epoch blocker batch is invalid");
  }
  const rows = await rawRows<{
    account_id: string;
    workspace_id: string;
    lease_id: string;
    sandbox_group_id: string;
    lease_epoch: number | string;
    provider_backend: string;
    provider_instance_id: string;
  }>(
    db,
    sql`select * from opengeni_private.list_sandbox_ended_epoch_blockers(${input.limit}::integer)`,
  );
  return rows.map((row) => ({
    accountId: row.account_id,
    workspaceId: row.workspace_id,
    leaseId: row.lease_id,
    sandboxGroupId: row.sandbox_group_id,
    lostEpoch: Number(row.lease_epoch),
    lostBackend: row.provider_backend,
    lostInstanceId: row.provider_instance_id,
  }));
}

export type EndedEpochSandboxSetupUncertainty = {
  accountId: string;
  workspaceId: string;
  sessionId: string;
  turnId: string;
  attemptId: string;
  sandboxGroupId: string;
  box: TerminatedSandboxSetupBox;
};

/**
 * Recovering turns whose sandbox setup start outcome is unknown and whose
 * every setup request ran on one exact Modal box the lease has since moved
 * past. Lease succession is not proof the box is gone: the caller inspects the
 * exact historical sandbox and passes it to `reconcileCompletedSandboxSetup`
 * only on a terminated observation. Directly paused sessions are not listed.
 */
export async function listEndedEpochSandboxSetupUncertainties(
  db: Database,
  input: { limit: number },
): Promise<EndedEpochSandboxSetupUncertainty[]> {
  if (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 500) {
    throw new Error("Ended-epoch setup batch is invalid");
  }
  const rows = await rawRows<{
    account_id: string;
    workspace_id: string;
    session_id: string;
    turn_id: string;
    attempt_id: string;
    lease_id: string;
    sandbox_group_id: string;
    lease_epoch: number | string;
    provider_backend: string;
    provider_instance_id: string;
  }>(
    db,
    sql`select * from opengeni_private.list_sandbox_ended_epoch_setup_uncertainties(${input.limit}::integer)`,
  );
  return rows
    .filter((row) => row.provider_backend === "modal")
    .map((row) => ({
      accountId: row.account_id,
      workspaceId: row.workspace_id,
      sessionId: row.session_id,
      turnId: row.turn_id,
      attemptId: row.attempt_id,
      sandboxGroupId: row.sandbox_group_id,
      box: {
        leaseId: row.lease_id,
        leaseEpoch: Number(row.lease_epoch),
        providerBackend: "modal" as const,
        providerInstanceId: row.provider_instance_id,
      },
    }));
}

/**
 * Settle the open requests and PTYs of one listed tuple after the caller
 * observed its exact Modal box terminated. Requests are rejected (never
 * replayed), PTYs closed and closed unquiesced owners woken, through the same
 * full-identity settlement as provider loss, in the canonical
 * session -> blocker -> lease lock order. The lease must still be past the
 * tuple's epoch on another box, and no active retained process may remain on
 * the tuple (its own reconciliation owns it). Returns null when that no longer
 * holds.
 */
export async function settleEndedEpochWorkspaceBlockers(
  db: Database,
  tuple: EndedEpochBlockerTuple,
): Promise<LostProviderWorkspaceSettlement | null> {
  const scope: LostProviderBlockerScope = { ...tuple };
  return await withLostProviderCommandSessionRetry(async () => {
    return await withSessionActivityRlsContext(
      db,
      { accountId: scope.accountId, workspaceId: scope.workspaceId },
      async (tx) => {
        const lockedCommandSessions = await lockLostProviderCommandSessionsTx(tx, scope);
        await lockExactLostProviderWorkspaceBlockersTx(tx, scope);
        const [lease] = await rawRows<{ ended: boolean }>(
          tx,
          sql`
            select (
              lease.backend = 'modal'
              and ${scope.lostBackend} = 'modal'
              and lease.lease_epoch > ${scope.lostEpoch}
              and lease.instance_id is distinct from ${scope.lostInstanceId}
              and not exists (
                select 1 from sandbox_retained_processes process
                where process.lease_id = lease.id
                  and process.lease_epoch = ${scope.lostEpoch}
                  and process.provider_backend = ${scope.lostBackend}
                  and process.provider_instance_id = ${scope.lostInstanceId}
                  and process.state = 'active'
              )
            ) as ended
            from sandbox_leases lease
            where lease.id = ${scope.leaseId}
              and lease.account_id = ${scope.accountId}
              and lease.workspace_id = ${scope.workspaceId}
              and lease.sandbox_group_id = ${scope.sandboxGroupId}
            for update of lease
          `,
        );
        if (lease?.ended !== true) return null;
        await assertLostProviderCommandSessionsLockedTx(tx, scope, lockedCommandSessions);
        return await settleExactLostProviderWorkspaceBlockersTx(tx, scope);
      },
    );
  });
}
