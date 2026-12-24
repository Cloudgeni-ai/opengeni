import { sql } from "drizzle-orm";
import {
  BrowserSessionNotFoundError,
  BrowserSessionOperationConflictError,
  BrowserSessionStateError,
  clearSuspendedBrowserSessionController,
} from "../browser-sessions";
import { type Database, rawRows, withRlsContext } from "../database";
import {
  type CommandContainmentInspection,
  enrollRetainedCommandContainment,
} from "./command-containment";
import { type IdleInteractionInspection, releaseIdleInteractionHolders } from "./idle-interactions";
import type { ReapDrainable } from "./lease-types";

// §4.6 (global) — the cross-workspace reaper sweep (OD-3). Calls the
// SECURITY-DEFINER opengeni_private.reap_sandbox_leases() fn so the global
// reaper Temporal Schedule (P1.3) sees stale rows across ALL workspaces in ONE
// pass, bypassing per-workspace FORCE RLS. DB-only — returns the drainable rows;
// the provider stop() is the caller's concern. No RLS GUC is set (the DEFINER fn
// is the sanctioned cross-workspace read). Each invocation runs in its own
// transaction and opts into the recovery protocol fence; this also makes the
// legacy fallback safe after PostgreSQL aborts an undefined-function call.
export async function reapStaleLeaseHoldersGlobal(
  db: Database,
  input: {
    viewerHolderTtlMs: number;
    /** Reap DEAD-WORKER turn holders staler than this (the lease TTL; see
     *  reapStaleLeaseHolders). 0/absent = never (legacy). */
    turnHolderTtlMs?: number;
    interactionHolderTtlMs?: number;
    idleGraceMs: number;
    /** Whole-group idle window for legacy retained-command containment.
     * Omitted: only the provider-deadline rule may enroll commands. */
    idleCommandContainmentMs?: number | undefined;
    /** Mandatory pre-deadline save window (sandboxDeadlineMandatoryCaptureLeadMs). */
    deadlineMandatoryCaptureLeadMs?: number | undefined;
    onCommandContainment?: (outcome: CommandContainmentInspection) => void;
    onCommandContainmentError?: (error: unknown) => void;
    /** The general sandbox idle grace. Browsers and desktops unused for this
     * long stop holding their box (`releaseIdleInteractionHolders`). Omitted:
     * interaction holders keep their box until the provider deadline. */
    idleInteractionReleaseMs?: number | undefined;
    /** Whether idle checkpoint-capable browsers are saved before release. */
    idleBrowserCheckpoints?: boolean;
    onIdleInteractionRelease?: (outcome: IdleInteractionInspection) => void;
  },
): Promise<ReapDrainable[]> {
  // Active interaction holders represent durable BrowserSession/ComputerSession
  // ownership, not viewer presence, and therefore never expire by timestamp.
  // A separate lifecycle-aware function settles only stale starting/restoring/
  // suspending/ending transitions. API controller mutations pulse their holder
  // while in flight, so the transition TTL detects an abandoned caller rather
  // than imposing a maximum duration on profile capture or restore. The same
  // lifecycle function is also the hard provider-deadline override: once a
  // requested finite-lifetime Modal lease is due, its controller resources are
  // lost and their holders are released without turning timestamp age into a
  // general active-session expiry policy.
  const rows = await db.transaction(async (txRaw) => {
    const tx = txRaw as unknown as Database;
    await tx.execute(sql`select set_config('opengeni.sandbox_recovery_protocol_v2', '1', true)`);
    if (input.interactionHolderTtlMs && input.interactionHolderTtlMs > 0) {
      await tx.execute(sql`
        select opengeni_private.reap_stale_interaction_transitions(
          ${input.interactionHolderTtlMs}
        )
      `);
    }
    return await rawRows<{
      workspace_id: string;
      sandbox_group_id: string;
      instance_id: string | null;
      lease_epoch: number | string;
    }>(
      tx,
      sql`
        select workspace_id, sandbox_group_id, instance_id, lease_epoch
        from opengeni_private.reap_sandbox_leases(
          ${input.viewerHolderTtlMs},
          ${input.turnHolderTtlMs ?? 0},
          -- The legacy argument is intentionally zero: its timestamp branch
          -- includes healthy active controllers. Transitional expiry ran above.
          ${0},
          ${input.idleGraceMs}
        )
      `,
    );
  });
  const ordinary = rows.map((r) => ({
    workspaceId: r.workspace_id,
    sandboxGroupId: r.sandbox_group_id,
    instanceId: r.instance_id,
    leaseEpoch: Number(r.lease_epoch),
  }));
  const reportContainmentError =
    input.onCommandContainmentError ??
    ((error: unknown) => {
      console.warn("sandbox reaper: retained command containment inspection failed", error);
    });
  const pushDrainable = (drainable: ReapDrainable) => {
    if (
      !ordinary.some(
        (r) =>
          r.workspaceId === drainable.workspaceId && r.sandboxGroupId === drainable.sandboxGroupId,
      )
    )
      ordinary.push(drainable);
  };
  if (input.idleInteractionReleaseMs !== undefined) {
    // Before containment: a box whose idle browsers and desktops are released
    // here may be left with only legacy commands, which containment then sees.
    const idleLeases = await rawRows<{
      account_id: string;
      workspace_id: string;
      sandbox_group_id: string;
    }>(
      db,
      sql`select * from opengeni_private.list_idle_interaction_leases(
        32, ${input.idleInteractionReleaseMs}::bigint)`,
    ).catch((error) => {
      reportContainmentError(error);
      return [];
    });
    for (const candidate of idleLeases) {
      const release = await releaseIdleInteractionHolders(db, {
        accountId: candidate.account_id,
        workspaceId: candidate.workspace_id,
        sandboxGroupId: candidate.sandbox_group_id,
        idleMs: input.idleInteractionReleaseMs,
        browserCheckpoints: input.idleBrowserCheckpoints === true,
      }).catch((error: unknown) => {
        reportContainmentError(error);
        input.onIdleInteractionRelease?.("inspection_failed");
        return undefined;
      });
      if (release === undefined) continue;
      input.onIdleInteractionRelease?.(
        !release ? "not_eligible" : release.checkpoints > 0 ? "checkpointing" : "released",
      );
      if (release?.drainable) pushDrainable(release.drainable);
    }
  }
  {
    // An idle-saved browser whose box went away before its local cleanup ran
    // keeps a durable profile; clear only the stale controller so it resumes.
    // Always on, so browsers saved before idle release was disabled resume.
    const orphaned = await rawRows<{
      account_id: string;
      workspace_id: string;
      browser_session_id: string;
      controller_generation: string;
    }>(db, sql`select * from opengeni_private.list_orphaned_idle_browser_checkpoints(32)`).catch(
      (error) => {
        reportContainmentError(error);
        return [];
      },
    );
    for (const browser of orphaned) {
      await clearSuspendedBrowserSessionController(db, {
        accountId: browser.account_id,
        workspaceId: browser.workspace_id,
        browserSessionId: browser.browser_session_id,
        expectedControllerGeneration: browser.controller_generation,
      }).catch((error: unknown) => {
        // Ended, deleted or already cleared since the inventory: nothing to do.
        if (
          error instanceof BrowserSessionNotFoundError ||
          error instanceof BrowserSessionStateError ||
          error instanceof BrowserSessionOperationConflictError
        )
          return;
        reportContainmentError(error);
      });
    }
  }
  const candidates = await rawRows<{
    account_id: string;
    workspace_id: string;
    sandbox_group_id: string;
  }>(
    db,
    sql`select * from opengeni_private.list_command_containment_candidates(
      32, ${input.idleCommandContainmentMs ?? null}::bigint)`,
  ).catch((error) => {
    reportContainmentError(error);
    return [];
  });
  for (const candidate of candidates) {
    const enrolled = await enrollRetainedCommandContainment(db, {
      accountId: candidate.account_id,
      workspaceId: candidate.workspace_id,
      sandboxGroupId: candidate.sandbox_group_id,
      ...(input.idleCommandContainmentMs === undefined
        ? {}
        : { idleCommandContainmentMs: input.idleCommandContainmentMs }),
      ...(input.deadlineMandatoryCaptureLeadMs === undefined
        ? {}
        : { deadlineMandatoryCaptureLeadMs: input.deadlineMandatoryCaptureLeadMs }),
    }).catch((error: unknown) => {
      reportContainmentError(error);
      input.onCommandContainment?.("inspection_failed");
      return undefined;
    });
    if (enrolled === undefined) continue;
    input.onCommandContainment?.(enrolled ? `${enrolled.mode}_enrolled` : "not_eligible");
    if (enrolled)
      pushDrainable({
        workspaceId: enrolled.workspaceId,
        sandboxGroupId: enrolled.sandboxGroupId,
        instanceId: enrolled.instanceId,
        leaseEpoch: enrolled.leaseEpoch,
      });
  }
  return ordinary;
}

// §2.2 (global) — the warm-meter read for the REAPER tick (P2.1). Returns one row
// per WARM viewer-only group (turn-held boxes are metered by the turn heartbeat,
// so they are EXCLUDED here — no double-meter). Cross-workspace via the
// SECURITY-DEFINER list fn (FORCE RLS would hide other workspaces from the scoped
// connection). DB-only read; the worker accrues per row via accrueWarmSeconds.
export interface MeterableWarmLease {
  accountId: string;
  workspaceId: string;
  sandboxGroupId: string;
  leaseEpoch: number;
  backend: string;
}

export async function listMeterableWarmLeases(db: Database): Promise<MeterableWarmLease[]> {
  const rows = await rawRows<{
    account_id: string;
    workspace_id: string;
    sandbox_group_id: string;
    lease_epoch: number | string;
    backend: string;
  }>(
    db,
    sql`
    select account_id, workspace_id, sandbox_group_id, lease_epoch, backend
    from opengeni_private.list_meterable_warm_leases()
  `,
  );
  return rows.map((r) => ({
    accountId: r.account_id,
    workspaceId: r.workspace_id,
    sandboxGroupId: r.sandbox_group_id,
    leaseEpoch: Number(r.lease_epoch),
    backend: r.backend,
  }));
}

/**
 * Of one workspace's listed warm leases, the groups whose box is asleep with
 * its awake time before the sleep already metered: {@link accrueWarmSeconds}
 * bounds a tick at `compute_asleep_since`, so for these it would lock the row
 * and return nothing. Waking moves the cursor (recordComputeSandboxPower), so
 * a group leaves this set when its box runs again. The 999 ms bound keeps
 * every group that could still have a whole second to meter, including the
 * millisecond its timestamps lose in JavaScript. One read, no row lock.
 */
export async function listAsleepMeteredWarmLeaseGroups(
  db: Database,
  input: { accountId: string; workspaceId: string; sandboxGroupIds: readonly string[] },
): Promise<Set<string>> {
  if (input.sandboxGroupIds.length === 0) return new Set();
  const rows = await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) =>
      await rawRows<{ sandbox_group_id: string }>(
        scopedDb,
        sql`
        select sandbox_group_id
        from sandbox_leases
        where workspace_id = ${input.workspaceId}
          and sandbox_group_id = any(${`{${input.sandboxGroupIds.join(",")}}`}::uuid[])
          and compute_asleep_since is not null
          and last_meter_at > compute_asleep_since - interval '999 milliseconds'
      `,
      ),
  );
  return new Set(rows.map((row) => String(row.sandbox_group_id)));
}

/** Workspaces whose durable viewer-drain admission intent must be reevaluated
 * even after every affected sandbox lease has become cold. */
export async function listSandboxViewerForceDrainWorkspaceIds(db: Database): Promise<string[]> {
  const rows = await rawRows<{ workspace_id: string }>(
    db,
    sql`select workspace_id
        from opengeni_private.list_sandbox_viewer_force_drain_workspaces()`,
  );
  return rows.map((row) => row.workspace_id);
}
