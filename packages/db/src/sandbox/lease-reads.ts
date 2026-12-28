import { sql } from "drizzle-orm";
import {
  type Database,
  rawRows,
  withRlsContext,
  withWorkspaceRls,
  readInWorkspace,
} from "../database";
import { nestedPostgresSqlState } from "../persistence-errors";
import { waitForSandboxTransition } from "./lease-acquisition";
import { mapLeaseRow, readLease, recoveryStateFromLeaseRow } from "./lease-rows";
import type {
  LeaseRow,
  LeaseSnapshot,
  LiveModalSandboxLeaseAttribution,
  SandboxLeaseLiveness,
} from "./lease-types";

export async function countSandboxLeasesByLiveness(
  db: Database,
): Promise<Record<SandboxLeaseLiveness, number>> {
  const counts: Record<SandboxLeaseLiveness, number> = {
    cold: 0,
    warming: 0,
    warm: 0,
    draining: 0,
  };
  const rows = await rawRows<{
    liveness: SandboxLeaseLiveness;
    count: number | string;
  }>(
    db,
    sql`
    select liveness, count
    from opengeni_private.count_sandbox_leases_by_liveness()
  `,
  );
  for (const row of rows) {
    if (row.liveness in counts) {
      counts[row.liveness] = Number(row.count);
    }
  }
  return counts;
}

// Cross-workspace live Modal lease read for the provider-side orphan sweep. The
// SECURITY DEFINER function is the sanctioned RLS bypass; see migration 0036.
export async function listLiveModalSandboxLeaseAttributions(
  db: Database,
): Promise<LiveModalSandboxLeaseAttribution[]> {
  const rows = await rawRows<{
    lease_id: string;
    workspace_id: string;
    sandbox_group_id: string;
    instance_id: string | null;
    liveness: SandboxLeaseLiveness;
  }>(
    db,
    sql`
    select lease_id, workspace_id, sandbox_group_id, instance_id, liveness
    from opengeni_private.list_live_modal_sandbox_leases()
  `,
  );
  return rows.map((r) => ({
    leaseId: r.lease_id,
    workspaceId: r.workspace_id,
    sandboxGroupId: r.sandbox_group_id,
    instanceId: r.instance_id,
    liveness: r.liveness,
  }));
}

/**
 * Run a short box write from outside a turn (background command credentials)
 * while holding the lease row shared. An archive capture claim, a rotation
 * request and a box replacement all update this row, so none can start until
 * `write` returns, and `write` decides on a lease that cannot change under
 * it. It advances no workspace generation. "locked" when the row stays
 * locked longer than `lockTimeoutMs`; the caller tries again later.
 */
export async function withSandboxLeaseWriteFence<T>(
  db: Database,
  input: {
    workspaceId: string;
    sandboxGroupId: string;
    lockTimeoutMs?: number;
    /** PostgreSQL ends the transaction if the caller stops for this long. */
    idleTimeoutMs?: number;
  },
  write: (lease: LeaseSnapshot | null) => Promise<T>,
): Promise<{ status: "held"; value: T } | { status: "locked" }> {
  const lockTimeoutMs = Math.max(1, Math.trunc(input.lockTimeoutMs ?? 5_000));
  const idleTimeoutMs = Math.max(1, Math.trunc(input.idleTimeoutMs ?? 120_000));
  try {
    return await withWorkspaceRls(db, input.workspaceId, async (scopedDb) => {
      await scopedDb.execute(
        sql`select set_config('lock_timeout', ${`${lockTimeoutMs}ms`}, true),
          set_config('idle_in_transaction_session_timeout', ${`${idleTimeoutMs}ms`}, true)`,
      );
      const rows = await scopedDb.execute<LeaseRow>(sql`
        select * from sandbox_leases
        where workspace_id = ${input.workspaceId} and sandbox_group_id = ${input.sandboxGroupId}
        limit 1
        for share
      `);
      return { status: "held" as const, value: await write(rows[0] ? mapLeaseRow(rows[0]) : null) };
    });
  } catch (error) {
    if (nestedPostgresSqlState(error) === "55P03") return { status: "locked" };
    throw error;
  }
}

/** The session's sandbox group's latest save when it deliberately left
 * rebuildable folders out (a drain's reduced save, DC-G3), else null. A later
 * complete save replaces it, so the answer is current on every turn. */
export async function readSandboxReducedSave(
  db: Database,
  workspaceId: string,
  sessionId: string,
): Promise<{ capturedAt: string; omittedPaths: string[] } | null> {
  return await readInWorkspace(db, workspaceId, async (scopedDb) => {
    const rows = await scopedDb.execute<LeaseRow>(sql`
      select lease.* from sandbox_leases lease
      join sessions session
        on session.workspace_id = lease.workspace_id
       and session.sandbox_group_id = lease.sandbox_group_id
      where session.workspace_id = ${workspaceId} and session.id = ${sessionId}
      limit 1
    `);
    const current = rows[0] ? recoveryStateFromLeaseRow(rows[0]).archive.current : null;
    if (current?.version !== 1 || !Array.isArray(current.omittedPaths)) return null;
    const omittedPaths = current.omittedPaths.filter(
      (path): path is string => typeof path === "string" && path.length > 0,
    );
    return omittedPaths.length ? { capturedAt: current.capturedAt, omittedPaths } : null;
  });
}

/**
 * Waits while a sandbox group's lease is warming, the spawner that won
 * cold->warming still bringing its box up, reading it every `pollMs` while most
 * starts finish and every `maxPollMs` after (see {@link leaseWarmingPollDelayMs}). Returns
 * the first read that is no longer warming (warm once the spawner commits,
 * cold or draining if its attempt ended, null if the lease is gone), or the
 * last read, still warming, once `timeoutMs` has passed. An abort of `signal`
 * ends the wait with its reason.
 */
export async function waitWhileLeaseWarming(
  db: Database,
  workspaceId: string,
  sandboxGroupId: string,
  options: {
    timeoutMs: number;
    pollMs: number;
    /** The gap between reads once the quick window has passed; defaults to
     * `pollMs` (no backoff). */
    maxPollMs?: number | undefined;
    signal?: AbortSignal | undefined;
  },
): Promise<LeaseSnapshot | null> {
  const startedAt = Date.now();
  const deadline = startedAt + options.timeoutMs;
  let lease: LeaseSnapshot | null = null;
  do {
    await waitForSandboxTransition(
      Math.max(
        0,
        Math.min(
          leaseWarmingPollDelayMs(
            Date.now() - startedAt,
            options.pollMs,
            options.maxPollMs ?? options.pollMs,
          ),
          deadline - Date.now(),
        ),
      ),
      options.signal,
      "sandbox warming wait cancelled",
    );
    lease = await readLease(db, workspaceId, sandboxGroupId);
    if (lease?.liveness !== "warming") return lease;
  } while (Date.now() < deadline);
  return lease;
}

/** How long a wait on a starting box keeps reading its lease at the quick
 * interval: past the p90 box start, so most starts are seen within one poll. */
export const LEASE_WARMING_QUICK_POLL_WINDOW_MS = 10_000;

/**
 * The wait before the next warming-lease read after waiting `waitedMs`:
 * `pollMs` for the first {@link LEASE_WARMING_QUICK_POLL_WINDOW_MS}, where
 * most starts finish, so a ready box is seen within one quick poll; then
 * `maxPollMs`, so a long start does not read the lease several times a second.
 */
export function leaseWarmingPollDelayMs(
  waitedMs: number,
  pollMs: number,
  maxPollMs: number,
): number {
  return waitedMs < LEASE_WARMING_QUICK_POLL_WINDOW_MS ? pollMs : Math.max(pollMs, maxPollMs);
}

// P4.2 — record the (re-)resolved desktop data-plane URL on an ALREADY-WARM
// lease, EPOCH-FENCED. commitWarmingToWarm records the URL at cold→warming→warm
// (the spawn path); this is the WARM-path counterpart used when a viewer mints
// the URL against a box that some other holder already brought up, and on
// rollover-rotation (re-resolve under the current epoch). The fence is the
// split-brain guard: a stale-epoch writer (a box re-established under a newer
// epoch) updates ZERO rows and the caller backs off. Returns the updated
// snapshot, or null on a fence miss (epoch advanced / lease vanished).
export async function recordLeaseDataPlaneUrl(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sandboxGroupId: string;
    expectedEpoch: number;
    dataPlaneUrl: string | null;
  },
): Promise<LeaseSnapshot | null> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const rows = await scopedDb.execute<LeaseRow>(sql`
        update sandbox_leases set
          data_plane_url = ${input.dataPlaneUrl ?? null},
          updated_at     = now()
        where workspace_id = ${input.workspaceId} and sandbox_group_id = ${input.sandboxGroupId}
          and lease_epoch = ${input.expectedEpoch}
          and liveness in ('warm', 'draining')
        returning *
      `);
      return rows[0] ? mapLeaseRow(rows[0]) : null;
    },
  );
}

// P5.t — record the (re-)resolved ttyd terminal data-plane URL (7681) on an
// ALREADY-WARM lease, EPOCH-FENCED. The exact terminal twin of
// recordLeaseDataPlaneUrl: the REAL PTY rides a SEPARATE provider tunnel from the
// desktop noVNC, so its URL is cached in its own column. mintTerminalStream calls
// this after resolving the 7681 tunnel; the fast-path then re-mints only a fresh
// token against the cached URL. The fence is the split-brain guard (a stale-epoch
// writer updates ZERO rows). Returns the updated snapshot, or null on a fence
// miss (epoch advanced / lease vanished).
export async function recordLeaseTerminalDataPlaneUrl(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sandboxGroupId: string;
    expectedEpoch: number;
    terminalDataPlaneUrl: string | null;
  },
): Promise<LeaseSnapshot | null> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const rows = await scopedDb.execute<LeaseRow>(sql`
        update sandbox_leases set
          terminal_data_plane_url = ${input.terminalDataPlaneUrl ?? null},
          updated_at              = now()
        where workspace_id = ${input.workspaceId} and sandbox_group_id = ${input.sandboxGroupId}
          and lease_epoch = ${input.expectedEpoch}
          and liveness in ('warm', 'draining')
        returning *
      `);
      return rows[0] ? mapLeaseRow(rows[0]) : null;
    },
  );
}

/** Record the browserd controller tunnel for one exact warm provider instance.
 * Unlike desktop/terminal viewer URLs, this endpoint is an internal transport
 * cache: controller bearer tokens still enforce per-resource authority. */
export async function recordLeaseControllerDataPlaneUrl(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sandboxGroupId: string;
    expectedEpoch: number;
    expectedInstanceId: string;
    controllerDataPlaneUrl: string | null;
  },
): Promise<LeaseSnapshot | null> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const rows = await scopedDb.execute<LeaseRow>(sql`
        update sandbox_leases set
          controller_data_plane_url = ${input.controllerDataPlaneUrl ?? null},
          updated_at = now()
        where workspace_id = ${input.workspaceId}
          and sandbox_group_id = ${input.sandboxGroupId}
          and lease_epoch = ${input.expectedEpoch}
          and instance_id = ${input.expectedInstanceId}
          and liveness in ('warm', 'draining')
        returning *
      `);
      return rows[0] ? mapLeaseRow(rows[0]) : null;
    },
  );
}
