import { sql } from "drizzle-orm";
import { attributionBillingOrigin } from "../billing/credit-debits";
import { getSpendableCreditBalance } from "../credit-balances";
import { type Database, rawRows, withRlsContext, withWorkspaceRls } from "../database";
import { wakeSandboxLifecycleWaitersTx } from "../sessions/turn-metadata";
import { computeLeaseStaysWarmWhenIdle } from "./compute-groups";
import { recomputeAndStampLease, upsertLeaseHolder } from "./lease-acquisition";
import type { SandboxViewerForceDrainReason } from "./lease-errors";
import {
  LIVE_CANONICAL_TURN_HOLDER_PREDICATE,
  mapLeaseRow,
  normalizeViewerInteractionAgeMs,
  warmingResetResumeState,
} from "./lease-rows";
import type {
  LeaseHolderKind,
  LeaseRow,
  LeaseSnapshot,
  ReapDrainable,
  SandboxLeaseLiveness,
} from "./lease-types";
import { warmBillingSnapshot } from "./warm-billing";

/** The SQL twin of {@link computeLeaseStaysWarmWhenIdle} over alias `L`. */
const COMPUTE_IDLE_DRAINABLE_SQL = sql.raw(
  "(L.backend <> 'compute' or L.rotation_requested_at is not null or L.archive_capture_id is not null)",
);

// §4.4 — idempotent delete-my-row (+ opportunistic warm->draining guarded
// refcount=0 AND turn_holders=0, so a paying turn is never drained).
export async function releaseLeaseHolder(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sandboxGroupId: string;
    kind: LeaseHolderKind;
    holderId: string;
    idleGraceMs: number;
    /** The caller has crossed the non-detachable physical boundary for this
     * exact turn holder: every admitted attempt-owned workspace writer has
     * resolved, rejected, or been physically quiesced. A cancellation listener
     * that merely prevents a holder leak must leave this false. */
    workspaceWritersQuiesced?: boolean;
    /** Keep the holder-set clock when the box stays warm: an idle save's
     * cleanup is not use, so it must not restart retained-command
     * containment's idle window. */
    preserveHoldersChangedAt?: boolean;
  },
): Promise<{ liveness: SandboxLeaseLiveness; refcount: number } | null> {
  if (input.kind === "process") {
    throw new Error("Process lease holders require exact retained-process settlement");
  }
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) =>
      await scopedDb.transaction(async (txRaw) => {
        const tx = txRaw as unknown as Database;
        // A direct request reaches this release seam only after its provider
        // operation has resolved, rejected, or been physically quiesced by the
        // Channel-A cancellation fence. A turn may use the same repair only
        // after its caller explicitly proves the stronger attempt-writer drain;
        // the eager cancellation listener drops the holder before that boundary
        // and therefore must not settle an admission.
        //
        // If the ordinary settlement callback failed after the physical
        // boundary (for example, later finalizer housekeeping threw), leaving a
        // null-outcome admission here would block archive capture forever after
        // the request holder leaves.
        //
        // Lock admission -> lease, the same suffix used by mutation settlement
        // and retained-process promotion. Taking the lease first recreates the
        // admission/lease deadlock this fallback exists to recover. A promoted
        // process has provider_outcome='retained' and is deliberately untouched;
        // its non-TTL process holder remains the only settlement authority.
        const settleAbandonedAdmissions =
          input.kind === "direct" ||
          (input.kind === "turn" && input.workspaceWritersQuiesced === true);
        if (settleAbandonedAdmissions) {
          await tx.execute(sql`
            select id
            from sandbox_workspace_mutation_admissions
            where account_id = ${input.accountId}
              and workspace_id = ${input.workspaceId}
              and sandbox_group_id = ${input.sandboxGroupId}
              and actor_kind = ${input.kind}
              and holder_kind = ${input.kind}
              and holder_id = ${input.holderId}
              and provider_outcome is null
              and settled_at is null
            order by id
            for update
          `);
          await tx.execute(sql`
            update sandbox_workspace_mutation_admissions
            set provider_outcome = 'rejected', settled_at = now()
            where account_id = ${input.accountId}
              and workspace_id = ${input.workspaceId}
              and sandbox_group_id = ${input.sandboxGroupId}
              and actor_kind = ${input.kind}
              and holder_kind = ${input.kind}
              and holder_id = ${input.holderId}
              and provider_outcome is null
              and settled_at is null
          `);
        }
        const rows = await tx.execute<LeaseRow>(sql`
        select * from sandbox_leases
        where workspace_id = ${input.workspaceId} and sandbox_group_id = ${input.sandboxGroupId}
        for update
      `);
        const row = rows[0];
        if (!row) return null; // already cold-and-reaped; release is an idempotent no-op
        const priorHoldersChangedAt = input.preserveHoldersChangedAt
          ? (
              await rawRows<{ at: string }>(
                tx,
                sql`select holders_changed_at::text as at from sandbox_leases where id = ${row.id}`,
              )
            )[0]!.at
          : null;

        // Cancellation can delete the holder before the shared rig coordinator
        // catches its abort. That coordinator must then fail closed because its
        // ordinary settlement requires the holder to remain present. Once the
        // later proof-bearing release confirms every attempt-owned sandbox
        // writer is physically quiesced, close the abandoned single-flight too.
        // Matching the canonical holder to the durable owner attempt keeps this
        // idempotent and prevents an eager, proof-free release from admitting a
        // replacement while the old rig command may still be running.
        if (input.kind === "turn" && input.workspaceWritersQuiesced === true) {
          await tx.execute(sql`
            update sandbox_leases
            set shared_preparation_status = 'failed',
                shared_preparation_revision = shared_preparation_revision + 1,
                shared_preparation_settled_at = now(),
                updated_at = now()
            where id = ${row.id}
              and shared_preparation_status = 'running'
              and lower(${input.holderId}) =
                'turn-attempt:' || shared_preparation_owner_attempt_id::text
          `);
        }

        // Idempotent: deleting an already-gone holder affects 0 rows, fine.
        await tx.execute(sql`
        delete from sandbox_lease_holders
        where lease_id = ${row.id} and kind = ${input.kind} and holder_id = ${input.holderId}
      `);

        const counts = await tx.execute<{
          total: number;
          turns: number;
          viewers: number;
        }>(sql`
        select count(*)::int as total,
               count(*) filter (where kind = 'turn')::int   as turns,
               count(*) filter (where kind = 'viewer')::int as viewers
        from sandbox_lease_holders where lease_id = ${row.id}
      `);
        const c = counts[0]!;

        // warm + dropped to 0 (AND no turn holders) -> draining, stamp grace deadline.
        // Release during warming decrements only, NEVER touches liveness (the
        // spawner owns warming->warm and re-checks refcount after committing).
        const enterDraining =
          row.liveness === "warm" &&
          c.total === 0 &&
          c.turns === 0 &&
          !computeLeaseStaysWarmWhenIdle(row);
        // A capture claim is already the durable teardown fence. Once its final
        // holder leaves, waiting through the ordinary idle grace only creates an
        // avoidable availability outage; dispatch recovery on the next sweep.
        const drainGraceMs =
          row.rotation_requested_at || row.archive_capture_id ? 0 : input.idleGraceMs;
        const updated = await tx.execute<LeaseRow>(sql`
        update sandbox_leases set
          refcount = ${c.total}, turn_holders = ${c.turns}, viewer_holders = ${c.viewers},
          ${
            enterDraining
              ? sql`liveness = 'draining', expires_at = now() + (${String(drainGraceMs)} || ' milliseconds')::interval,`
              : sql``
          }
          updated_at = now()
        where id = ${row.id}
        returning *
      `);
        if (input.preserveHoldersChangedAt && !enterDraining) {
          // A separate statement: the counter trigger re-stamps the clock.
          await tx.execute(sql`
            update sandbox_leases set holders_changed_at = ${priorHoldersChangedAt}::timestamptz
            where id = ${row.id}
          `);
        }
        return { liveness: updated[0]!.liveness, refcount: Number(c.total) };
      }),
  );
}

async function touchLiveLeaseHolder(
  tx: Database,
  input: {
    workspaceId: string;
    sandboxGroupId: string;
    kind: LeaseHolderKind;
    holderId: string;
    /** Viewer holders only: how long ago the viewer last saw real user
     * interaction. Moves `last_interaction_at` forward, never back. */
    interactionAgeMs?: number | null | undefined;
  },
): Promise<boolean> {
  const interactionAgeMs =
    input.kind === "viewer" ? normalizeViewerInteractionAgeMs(input.interactionAgeMs) : null;
  const updated = await tx.execute<{ id: string }>(sql`
    update sandbox_lease_holders as holder set last_heartbeat_at = now()
      ${
        interactionAgeMs === null
          ? sql``
          : sql`, last_interaction_at = greatest(
              holder.last_interaction_at,
              now() - (${String(interactionAgeMs)} || ' milliseconds')::interval
            )`
      }
    where holder.lease_id = (
      select id from sandbox_leases
      where workspace_id = ${input.workspaceId}
        and sandbox_group_id = ${input.sandboxGroupId}
    )
      and holder.kind = ${input.kind}
      and holder.holder_id = ${input.holderId}
      and ${LIVE_CANONICAL_TURN_HOLDER_PREDICATE}
    returning holder.id
  `);
  return updated.length > 0;
}

// §4.5 — heartbeat. EPOCH-FENCED (the C1b fix — the real split-brain bug, on the
// HEARTBEAT path): a stale (superseded) owner's lease refresh is rejected so it
// self-evicts. Also liveness-guarded to warm/warming (C2) so a heartbeat can't
// wedge a draining lease forever by pushing its grace deadline.
//
// CONTRACT (two independent signals, one transaction):
//   - `holderAlive`: this exact holder row still exists and (for a canonical
//     `turn-attempt:<uuid>` holder) its attempt is still the active writer. The
//     row's `last_heartbeat_at` was refreshed, so the dead-worker reap cannot
//     remove it. This is the ONLY signal that licenses a caller to drop its
//     in-memory ownership (stop timers, release the holder).
//   - `leaseExtended`: the lease TTL was refreshed. It is false while the lease is
//     rotation-fenced, draining, or at another epoch even though the holder is
//     alive. A false here means "finish orderly work (rotation checkpoint) and
//     then release"; it never means "the holder is gone". Releasing a live holder
//     on this signal alone drops the lease to draining under a running turn and
//     lets the reaper terminate the box it is using.
// `heartbeatLeaseHolder` keeps its historical boolean (= `leaseExtended`) for
// callers that only need lease authority; liveness loops must use the status form.
export type LeaseHolderHeartbeatFence =
  | "unsupported_kind"
  | "lease_missing"
  | "holder_gone"
  | "epoch"
  | "liveness"
  | "rotation_requested";

export type LeaseHolderHeartbeatStatus =
  | {
      holderAlive: false;
      leaseExtended: false;
      fence: "unsupported_kind" | "lease_missing" | "holder_gone";
    }
  | {
      holderAlive: true;
      leaseExtended: true;
      fence: null;
      /** The renewed lease as the extending write left it, so a caller that
       * renews provider time needs no second read. */
      renewed?: LeaseHolderHeartbeatRenewal;
    }
  | {
      holderAlive: true;
      leaseExtended: false;
      fence:
        | "epoch"
        | "liveness"
        | "rotation_requested"
        | "funding"
        // Viewer holders only: the workspace's monthly warm allowance is
        // exhausted and no turn holds this box. The viewer must detach so the
        // box drains; the warm-cap admission gate refuses its re-attach.
        | "viewer_allowance_exhausted";
    };

/** The lease fields a renewed heartbeat reports back (see `renewed`). */
export type LeaseHolderHeartbeatRenewal = {
  liveness: SandboxLeaseLiveness;
  leaseEpoch: number;
  instanceId: string | null;
  backend: string;
};

type LeaseHolderHeartbeatInput = {
  accountId: string;
  workspaceId: string;
  sandboxGroupId: string;
  kind: LeaseHolderKind;
  holderId: string;
  leaseTtlMs: number;
  expectedEpoch: number;
  billingMode?: "usage_only" | "shadow" | "credits";
  /** Viewer holders only: how long ago the viewer last saw real user
   * interaction (see normalizeViewerInteractionAgeMs). */
  interactionAgeMs?: number | null | undefined;
};

export async function heartbeatLeaseHolderStatus(
  db: Database,
  input: LeaseHolderHeartbeatInput,
): Promise<LeaseHolderHeartbeatStatus> {
  if (input.kind === "process") {
    return {
      holderAlive: false,
      leaseExtended: false,
      fence: "unsupported_kind",
    };
  }
  // The RLS scope is already one transaction; the heartbeat runs in it directly.
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => await heartbeatLeaseHolderInScope(scopedDb, input),
  );
}

/**
 * The viewer heartbeat for a session's viewer holder in ONE transaction: it
 * resolves the session's sandbox group under the same workspace RLS scope and
 * runs exactly the {@link heartbeatLeaseHolderStatus} heartbeat on it. Null
 * when the session is not visible in the workspace (the caller's 404).
 */
export async function heartbeatSessionViewerHolderStatus(
  db: Database,
  input: Omit<LeaseHolderHeartbeatInput, "sandboxGroupId" | "kind"> & { sessionId: string },
): Promise<{ sandboxGroupId: string; status: LeaseHolderHeartbeatStatus } | null> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const sessions = await scopedDb.execute<{ sandbox_group_id: string }>(sql`
        select sandbox_group_id from sessions
        where workspace_id = ${input.workspaceId} and id = ${input.sessionId}
        limit 1
      `);
      const sandboxGroupId = sessions[0]?.sandbox_group_id;
      if (!sandboxGroupId) return null;
      const { sessionId: _sessionId, ...heartbeat } = input;
      return {
        sandboxGroupId,
        status: await heartbeatLeaseHolderInScope(scopedDb, {
          ...heartbeat,
          sandboxGroupId,
          kind: "viewer",
        }),
      };
    },
  );
}

async function heartbeatLeaseHolderInScope(
  tx: Database,
  input: LeaseHolderHeartbeatInput,
): Promise<LeaseHolderHeartbeatStatus> {
  // Canonical lock order is lease -> holder. The global reaper uses the
  // same order, so a heartbeat reviving a stale holder can never deadlock
  // against stale-holder deletion.
  const leases = await tx.execute<{
    id: string;
    account_id: string;
    workspace_id: string;
    resume_state: Record<string, unknown> | null;
    lease_epoch: number | string;
    liveness: SandboxLeaseLiveness;
    rotation_requested_at: Date | string | null;
    turn_holders: number | string;
  }>(sql`
          select id, account_id, workspace_id, resume_state, lease_epoch, liveness, rotation_requested_at,
            turn_holders
          from sandbox_leases
          where workspace_id = ${input.workspaceId}
            and sandbox_group_id = ${input.sandboxGroupId}
          for update
        `);
  const lease = leases[0];
  if (!lease)
    return {
      holderAlive: false,
      leaseExtended: false,
      fence: "lease_missing",
    };

  // Holder liveness and lease authority are separate signals. Even after
  // rotation fences lease extension, the still-running owner can spend
  // minutes checkpointing before it aborts. Keep its holder alive so the
  // dead-worker reaper cannot race that checkpoint and terminate the box.
  // The guarded lease UPDATE below still returns no row, which tells the
  // owner to complete orderly rotation and release its holder.
  const holderAlive = await touchLiveLeaseHolder(tx, {
    workspaceId: input.workspaceId,
    sandboxGroupId: input.sandboxGroupId,
    kind: input.kind,
    holderId: input.holderId,
    interactionAgeMs: input.interactionAgeMs,
  });
  if (!holderAlive) {
    // reaped or no longer the exact active attempt
    return {
      holderAlive: false,
      leaseExtended: false,
      fence: "holder_gone",
    };
  }
  const snapshot = warmBillingSnapshot(lease);
  if (lease.resume_state?.opengeniWarmBilling && !snapshot) {
    throw new Error("sandbox warm billing snapshot is invalid");
  }
  // An exhausted balance must not mask an older epoch or a drain/rotation
  // that requires the client to detach and negotiate a new viewer.
  if (Number(lease.lease_epoch) !== input.expectedEpoch)
    return { holderAlive: true, leaseExtended: false, fence: "epoch" };
  if (lease.liveness !== "warm" && lease.liveness !== "warming")
    return { holderAlive: true, leaseExtended: false, fence: "liveness" };
  if (lease.rotation_requested_at !== null)
    return { holderAlive: true, leaseExtended: false, fence: "rotation_requested" };
  // The warm-cap gate refuses new viewers, but a viewer that attached
  // before the cap closed would otherwise keep a task-less box warm for
  // as long as it heartbeats. End that viewer-only hold here. A box a
  // turn holds keeps running, exactly like the reaper's force drain.
  if (input.kind === "viewer" && Number(lease.turn_holders) === 0) {
    const gates = await tx.execute<{
      sandbox_viewer_force_drain_reason: SandboxViewerForceDrainReason | null;
    }>(sql`
            select sandbox_viewer_force_drain_reason from workspaces
            where id = ${input.workspaceId}
          `);
    if (gates[0]?.sandbox_viewer_force_drain_reason === "warm_cap") {
      return {
        holderAlive: true,
        leaseExtended: false,
        fence: "viewer_allowance_exhausted",
      };
    }
  }
  if (
    (input.billingMode ?? snapshot?.mode) === "credits" &&
    snapshot?.mode === "credits" &&
    snapshot.rateMicrosPerSecond > 0 &&
    (
      await getSpendableCreditBalance(
        tx,
        input.accountId,
        undefined,
        undefined,
        undefined,
        await attributionBillingOrigin(tx, {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          attribution: snapshot.attribution,
        }),
      )
    ).balanceMicros <= 0
  ) {
    // Touching the holder above is essential: the running writer remains
    // protected while it winds down. The provider/lease TTL is not renewed.
    return { holderAlive: true, leaseExtended: false, fence: "funding" };
  }
  // Recheck the same fence in the write even though its row lock is held,
  // keeping the mutation independently auditable and future-proof.
  const leaseRows = await tx.execute<{
    id: string;
    liveness: SandboxLeaseLiveness;
    lease_epoch: number | string;
    instance_id: string | null;
    backend: string;
  }>(sql`
        update sandbox_leases set
          expires_at = now() + (${String(input.leaseTtlMs)} || ' milliseconds')::interval,
          updated_at = now()
        where id = ${lease.id}
          and lease_epoch = ${input.expectedEpoch}
          and liveness in ('warm','warming')
          and rotation_requested_at is null
        returning id, liveness, lease_epoch, instance_id, backend
      `);
  const renewed = leaseRows[0];
  if (renewed)
    return {
      holderAlive: true,
      leaseExtended: true,
      fence: null,
      renewed: {
        liveness: renewed.liveness,
        leaseEpoch: Number(renewed.lease_epoch),
        instanceId: renewed.instance_id,
        backend: renewed.backend,
      },
    };
  if (Number(lease.lease_epoch) !== input.expectedEpoch) {
    return { holderAlive: true, leaseExtended: false, fence: "epoch" };
  }
  if (lease.liveness !== "warm" && lease.liveness !== "warming") {
    return {
      holderAlive: true,
      leaseExtended: false,
      fence: "liveness",
    };
  }
  return {
    holderAlive: true,
    leaseExtended: false,
    fence: "rotation_requested",
  };
}

export async function heartbeatLeaseHolder(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sandboxGroupId: string;
    kind: LeaseHolderKind;
    holderId: string;
    leaseTtlMs: number;
    expectedEpoch: number;
    billingMode?: "usage_only" | "shadow" | "credits";
  },
): Promise<boolean> {
  return (await heartbeatLeaseHolderStatus(db, input)).leaseExtended;
}

export type ReinstateTurnLeaseHolderResult =
  | { status: "present" | "reinstated"; lease: LeaseSnapshot }
  | {
      status:
        | "lease_missing"
        | "lease_fenced"
        | "capture_in_progress"
        | "reaper_held"
        | "attempt_fenced";
    };

/**
 * Defense in depth for the orderly provider-deadline rotation checkpoint: put the
 * exact canonical turn holder back onto the lease it is still physically using.
 * The warm capture claim requires exactly this holder, so a holder lost while
 * the attempt is still the active writer (a stale release, a reap race) would
 * otherwise silently disable the rotation checkpoint and let the reaper
 * terminate the box under the running turn.
 *
 * Fenced hard: the lease must still be the established epoch and provider
 * instance, carry no capture/teardown claim and no active reaper hold, and the
 * attempt must still be the turn's active `claimed`/`running` writer on a
 * session of this group. A draining lease that passes those fences re-arms to
 * warm exactly like a late arrival in `acquireLease`; a cold or superseded lease
 * is never touched. Idempotent: an existing holder is reported `present`.
 */
export async function reinstateTurnLeaseHolder(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sandboxGroupId: string;
    sessionId: string;
    attemptId: string;
    expectedEpoch: number;
    expectedInstanceId: string;
    leaseTtlMs: number;
  },
): Promise<ReinstateTurnLeaseHolderResult> {
  const holderId = `turn-attempt:${input.attemptId}`;
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) =>
      await scopedDb.transaction(async (txRaw): Promise<ReinstateTurnLeaseHolderResult> => {
        const tx = txRaw as unknown as Database;
        const rows = await tx.execute<LeaseRow & { reaper_hold_active: boolean }>(sql`
          select lease.*,
            (lease.reaper_hold_id is not null and lease.reaper_hold_until > now())
              as reaper_hold_active
          from sandbox_leases lease
          where lease.workspace_id = ${input.workspaceId}
            and lease.sandbox_group_id = ${input.sandboxGroupId}
          for update
        `);
        const row = rows[0];
        if (!row) return { status: "lease_missing" };
        if (
          Number(row.lease_epoch) !== input.expectedEpoch ||
          row.instance_id !== input.expectedInstanceId ||
          (row.liveness !== "warm" && row.liveness !== "draining")
        ) {
          return { status: "lease_fenced" };
        }
        if (row.archive_capture_id !== null || row.rotation_reason === "teardown_claim") {
          return { status: "capture_in_progress" };
        }
        if (row.reaper_hold_active) return { status: "reaper_held" };
        const live = await tx.execute<{ id: string }>(sql`
          select attempt.id
          from session_turn_attempts attempt
          join session_turns turn
            on turn.account_id = attempt.account_id
           and turn.workspace_id = attempt.workspace_id
           and turn.session_id = attempt.session_id
           and turn.id = attempt.turn_id
           and turn.execution_generation = attempt.execution_generation
           and turn.active_attempt_id = attempt.id
          join sessions session
            on session.workspace_id = attempt.workspace_id
           and session.id = attempt.session_id
          where attempt.id = ${input.attemptId}
            and attempt.account_id = ${input.accountId}
            and attempt.workspace_id = ${input.workspaceId}
            and attempt.session_id = ${input.sessionId}
            and attempt.state in ('claimed', 'running')
            and session.sandbox_group_id = ${input.sandboxGroupId}
          limit 1
        `);
        if (live.length === 0) return { status: "attempt_fenced" };
        const present = await tx.execute<{ id: string }>(sql`
          select id from sandbox_lease_holders
          where lease_id = ${row.id} and kind = 'turn' and holder_id = ${holderId}
        `);
        if (present.length > 0) return { status: "present", lease: mapLeaseRow(row) };
        await upsertLeaseHolder(
          tx,
          row.id,
          input.accountId,
          input.workspaceId,
          "turn",
          holderId,
          input.sessionId,
        );
        const updated = await recomputeAndStampLease(
          tx,
          row.id,
          input.leaseTtlMs,
          row.liveness === "draining" ? "warm" : null,
        );
        return { status: "reinstated", lease: mapLeaseRow(updated) };
      }),
  );
}

/**
 * HOLDER-LIVENESS touch: refresh ONLY this holder's last_heartbeat_at. The
 * warmup phase of a turn (acquire -> waitForWarm -> establish/cold-restore ->
 * display stack) can legitimately run for many minutes BEFORE the full turn
 * heartbeat (heartbeatLeaseHolder) starts, and the dead-worker turn-holder
 * reap judges liveness by this timestamp. Touching our own holder row needs no
 * lease-epoch fence — supersession is handled by the fenced
 * acquire/establish paths. Canonical turn holders are still attempt-fenced;
 * a closed/superseded attempt or a reaped/released row returns false.
 */
export async function touchLeaseHolder(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sandboxGroupId: string;
    kind: LeaseHolderKind;
    holderId: string;
  },
): Promise<boolean> {
  if (input.kind === "process") return false;
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      return await touchLiveLeaseHolder(scopedDb, {
        workspaceId: input.workspaceId,
        sandboxGroupId: input.sandboxGroupId,
        kind: input.kind,
        holderId: input.holderId,
      });
    },
  );
}

export async function reapStaleLeaseHolders(
  db: Database,
  input: {
    workspaceId: string;
    viewerHolderTtlMs: number; // delete viewer rows older than this
    /** Delete TURN rows whose heartbeat is older than this (the lease TTL: >> the
     *  10s turn heartbeat, so only a DEAD worker's holder ever crosses it). 0/absent
     *  = legacy never-reap. */
    turnHolderTtlMs?: number;
    /** Delete placement-controller holders after their BrowserSession or
     *  ComputerSession heartbeat dies. Active controllers refresh both the
     *  resource and holder in one API heartbeat; zero disables only for tests. */
    interactionHolderTtlMs?: number;
    idleGraceMs: number; // drain-grace horizon (matches releaseLeaseHolder)
  },
): Promise<{
  reapedViewers: number;
  reapedDirect: number;
  reapedTurns: number;
  reapedInteractions: number;
  warmingReset: number;
  drained: ReapDrainable[];
}> {
  return await withWorkspaceRls(
    db,
    input.workspaceId,
    async (scopedDb) =>
      await scopedDb.transaction(async (txRaw) => {
        const tx = txRaw as unknown as Database;
        // Take every workspace lease before touching holders. Each following
        // statement receives a fresh READ COMMITTED snapshot after any active
        // acquire finishes, so refcounts can never be published from pre-wait
        // holder state.
        await tx.execute(sql`
          select id from sandbox_leases
          where workspace_id = ${input.workspaceId}
          order by id
          for update
        `);

        // (a) Reap stale short-lived VIEWER and DIRECT request holders. Process
        // holders are deliberately absent: they have no TTL and leave only by
        // exact retained-process exit/loss settlement. Lock victims with SKIP
        // LOCKED so a legacy heartbeat holding one holder row during a rolling
        // rollout cannot invert the lease -> holder order.
        const reaped = await tx.execute<{ lease_id: string; kind: string }>(sql`
        delete from sandbox_lease_holders
        where id in (
          select id from sandbox_lease_holders
          where workspace_id = ${input.workspaceId} and kind in ('viewer', 'direct')
            and last_heartbeat_at < now() - (${String(input.viewerHolderTtlMs)} || ' milliseconds')::interval
          for update skip locked
        )
        returning lease_id, kind
      `);
        const reapedViewers = reaped.filter(
          (row: { lease_id: string; kind: string }) => row.kind === "viewer",
        ).length;
        const reapedDirect = reaped.filter(
          (row: { lease_id: string; kind: string }) => row.kind === "direct",
        ).length;
        // Interaction resources own their placement until their durable
        // lifecycle ends. A browser/computer controller is not a web page: it
        // must survive a hidden tab, a closed laptop, a long login/MFA pause,
        // and agent-only use. The previous timestamp branch treated the React
        // viewer's heartbeat as controller liveness and falsely destroyed
        // healthy browserd sessions after a few minutes of UI inactivity.
        // Provider loss and workspace force-drain have their own authoritative
        // settlement paths; this sweep only removes orphaned holders.
        const staleInteractionRows =
          input.interactionHolderTtlMs && input.interactionHolderTtlMs > 0
            ? await rawRows<{ id: string; workspace_id: string }>(
                tx,
                sql`
                select holder.id, holder.workspace_id
                from sandbox_lease_holders holder
                where holder.workspace_id = ${input.workspaceId}
                  and holder.kind = 'interaction'
                  and not (
                      exists (
                        select 1 from browser_sessions browser
                        join sandbox_leases lease on lease.id = holder.lease_id
                        where holder.holder_id = ('browser-session:' || browser.id::text)
                          and browser.account_id = holder.account_id
                          and browser.workspace_id = holder.workspace_id
                          and browser.sandbox_group_id = lease.sandbox_group_id
                          and browser.lifecycle in (
                            'starting', 'active', 'suspending', 'restoring', 'ending'
                          )
                      )
                      or exists (
                        select 1 from computer_sessions computer
                        join sandbox_leases lease on lease.id = holder.lease_id
                        where holder.holder_id = ('computer-session:' || computer.id::text)
                          and computer.account_id = holder.account_id
                          and computer.workspace_id = holder.workspace_id
                          and computer.sandbox_group_id = lease.sandbox_group_id
                          and computer.lifecycle in (
                            'starting', 'active', 'suspending', 'restoring', 'ending'
                          )
                      )
                  )
                for update of holder skip locked
              `,
              )
            : [];
        const staleInteractionIds = staleInteractionRows.map(
          (row: { id: string; workspace_id: string }) => row.id,
        );
        let reapedInteractions = 0;
        if (staleInteractionIds.length > 0) {
          const changedBrowsers = await rawRows<{ workspace_id: string }>(
            tx,
            sql`
            update browser_sessions browser set
              lifecycle = 'lost',
              controller_id = null,
              controller_generation = null,
              placement_instance_id = null,
              controller_heartbeat_at = null,
              failure_code = 'controller_heartbeat_expired',
              updated_at = now()
            from sandbox_lease_holders holder
            where holder.id in ${sql`(${sql.join(
              staleInteractionIds.map((id) => sql`${id}`),
              sql`, `,
            )})`}
              and holder.holder_id = ('browser-session:' || browser.id::text)
              and holder.account_id = browser.account_id
              and holder.workspace_id = browser.workspace_id
              and browser.lifecycle in (
                'starting', 'active', 'suspending', 'restoring', 'ending'
              )
            returning browser.workspace_id
          `,
          );
          const changedComputers = await rawRows<{ workspace_id: string }>(
            tx,
            sql`
            update computer_sessions computer set
              lifecycle = 'lost',
              controller_id = null,
              controller_generation = null,
              placement_instance_id = null,
              controller_heartbeat_at = null,
              failure_code = 'controller_heartbeat_expired',
              updated_at = now()
            from sandbox_lease_holders holder
            where holder.id in ${sql`(${sql.join(
              staleInteractionIds.map((id) => sql`${id}`),
              sql`, `,
            )})`}
              and holder.holder_id = ('computer-session:' || computer.id::text)
              and holder.account_id = computer.account_id
              and holder.workspace_id = computer.workspace_id
              and computer.lifecycle in (
                'starting', 'active', 'suspending', 'restoring', 'ending'
              )
            returning computer.workspace_id
          `,
          );
          const changedWorkspaceIds = [
            ...new Set(
              [...changedBrowsers, ...changedComputers].map(
                (row: { workspace_id: string }) => row.workspace_id,
              ),
            ),
          ];
          if (changedWorkspaceIds.length > 0) {
            await tx.execute(sql`
              update workspace_interaction_revisions set
                revision = revision + 1,
                updated_at = now()
              where workspace_id in ${sql`(${sql.join(
                changedWorkspaceIds.map((id) => sql`${id}`),
                sql`, `,
              )})`}
            `);
          }
          const deleted = await rawRows<{ id: string }>(
            tx,
            sql`
            delete from sandbox_lease_holders
            where id in ${sql`(${sql.join(
              staleInteractionIds.map((id) => sql`${id}`),
              sql`, `,
            )})`}
            returning id
          `,
          );
          reapedInteractions = deleted.length;
        }
        // (a2) Reap DEAD-WORKER turn holders. A live holder is touched every 10s
        // from registration (the resumeBoxForTurn holder-liveness loop covers the
        // warmup; the turn heartbeat covers the run — legit multi-day turns
        // included), so the caller's horizon is generous defense-in-depth, never
        // a bound a live path can reach. A holder staler than it belongs to a
        // worker that died without cleanup (SIGKILL/OOM/deploy churn); left in
        // place it pins refcount >= 1 FOREVER, so the lease never drains, the
        // reaper never persists /workspace, and the box rides the provider
        // hard-timeout to an UNPERSISTED death (the 2026-07-06 staging deploy
        // churn left holders frozen for hours). The redispatched turn re-acquires
        // under a NEW holder id, so deleting the corpse never touches a live
        // execution.
        const reapedTurnRows =
          input.turnHolderTtlMs && input.turnHolderTtlMs > 0
            ? await tx.execute<{ lease_id: string }>(sql`
          delete from sandbox_lease_holders as holder
          where id in (
            select holder.id from sandbox_lease_holders as holder
            where holder.workspace_id = ${input.workspaceId} and holder.kind = 'turn'
              -- Logical turn closure is not physical capture settlement. A
              -- warm claim was admitted with this turn as its sole holder;
              -- retain it through the ORIGINAL bounded capture window so the
              -- reaper cannot steal a live finalizer and escalate its budget.
              -- This affects reclamation only, never execution authority or
              -- holder heartbeats. Expired claims still enter normal recovery.
              and not exists (
                select 1 from sandbox_leases capture_lease
                where capture_lease.id = holder.lease_id
                  and capture_lease.liveness = 'warm'
                  and capture_lease.archive_capture_id is not null
                  and capture_lease.archive_capture_published_at is null
                  and capture_lease.archive_capture_deadline_at > now()
              )
              and (
                holder.last_heartbeat_at < now() - (${String(input.turnHolderTtlMs)} || ' milliseconds')::interval
                or not ${LIVE_CANONICAL_TURN_HOLDER_PREDICATE}
              )
            for update of holder skip locked
          )
          returning lease_id
        `)
            : [];

        // (b) Recompute refcounts for every lease in the workspace; warm leases
        // that hit 0 (AND turn_holders=0) enter draining with a fresh grace
        // deadline (idleGraceMs — the SAME horizon releaseLeaseHolder stamps).
        await tx.execute(sql`
        update sandbox_leases L set
          refcount       = c.total,
          turn_holders   = c.turns,
          viewer_holders = c.viewers,
          liveness = case when L.liveness = 'warm' and c.total = 0 and c.turns = 0
                            and (L.reaper_hold_id is null or L.reaper_hold_until <= now())
                            and ${COMPUTE_IDLE_DRAINABLE_SQL}
                          then 'draining' else L.liveness end,
          expires_at = case when L.liveness = 'warm' and c.total = 0 and c.turns = 0
                            and (L.reaper_hold_id is null or L.reaper_hold_until <= now())
                            and ${COMPUTE_IDLE_DRAINABLE_SQL}
                          then case when L.rotation_requested_at is not null
                              or L.archive_capture_id is not null
                            then now() - interval '1 millisecond'
                            else now() + (${String(input.idleGraceMs)} || ' milliseconds')::interval
                          end
                          else L.expires_at end,
          updated_at = now()
        from (
          select L2.id,
                 (select count(*) from sandbox_lease_holders h where h.lease_id = L2.id)::int                       as total,
                 (select count(*) from sandbox_lease_holders h where h.lease_id = L2.id and h.kind = 'turn')::int   as turns,
                 (select count(*) from sandbox_lease_holders h where h.lease_id = L2.id and h.kind = 'viewer')::int as viewers
          from sandbox_leases L2 where L2.workspace_id = ${input.workspaceId}
        ) c
        where L.id = c.id and L.workspace_id = ${input.workspaceId}
      `);

        // (c1) WARMING-death before provider create returned: no instance_id was
        // ever persisted, so there is no provider box to stop. Preserve the
        // selected durable archive as a pending, archive-only cold envelope and
        // advance the epoch before re-election. The bump fences a late create()
        // callback from attributing its provider id to the successor attempt.
        const expiredWarming = await tx.execute<LeaseRow>(sql`
        select * from sandbox_leases
        where workspace_id = ${input.workspaceId}
          and liveness = 'warming' and expires_at < now() and instance_id is null
          and (reaper_hold_id is null or reaper_hold_until <= now())
        for update
      `);
        let warmingReset = 0;
        for (const row of expiredWarming) {
          // A lost reply can still name a live provider. Keep the same epoch
          // available for late attribution; expiry alone is not termination
          // proof. Only the provider's maximum sandbox lifetime is, and
          // settleExpiredModalProviderCreate clears the attempt once it passes.
          if (row.provider_create_attempt?.instanceId === null) continue;
          const resetResumeState = warmingResetResumeState(row, new Date().toISOString());
          const reset = await tx.execute<{ id: string }>(sql`
          update sandbox_leases set
            liveness = 'cold', instance_id = null,
            lease_epoch = lease_epoch + 1,
            reaper_hold_id = null, reaper_hold_until = null, reaper_hold_reason = null,
            resume_backend_id = case when ${resetResumeState !== null} then coalesce(resume_backend_id, backend) else null end,
            resume_state = ${resetResumeState ? JSON.stringify(resetResumeState) : null}::jsonb,
            data_plane_url = null, terminal_data_plane_url = null,
            controller_data_plane_url = null,
            provider_created_at = null, provider_deadline_at = null,
            rotation_requested_at = null, group_end_requested_at = null, compute_asleep_since = null, compute_handing_off_since = null, rotation_reason = null,
            archive_capture_id = null, archive_capture_operation_id = null,
            archive_capture_provider_request_id = null,
            archive_capture_provider_replay_safe = false,
            archive_capture_takeover_safe = false,
            archive_capture_attempt = null, archive_capture_generation = null,
            archive_capture_started_at = null, archive_capture_deadline_at = null,
            archive_capture_published_at = null,
            updated_at = now()
          where id = ${row.id}
            and liveness = 'warming'
            and lease_epoch = ${Number(row.lease_epoch)}
            and instance_id is null
            and (reaper_hold_id is null or reaper_hold_until <= now())
          returning id
        `);
          if (reset.length > 0 && row.rotation_requested_at !== null) {
            await wakeSandboxLifecycleWaitersTx(tx, {
              workspaceId: input.workspaceId,
              sandboxGroupId: row.sandbox_group_id,
              expectedEpoch: Number(row.lease_epoch),
            });
          }
          warmingReset += reset.length;
        }

        // (c2) WARMING-death after provider create returned: instance_id is known,
        // so do NOT drop it. Bump the epoch and convert to immediately-drainable
        // so the caller's provider terminate path stops the box before the lease
        // goes cold, while late creator callbacks are fenced.
        const warmingDrain = await tx.execute<{
          id: string;
          sandbox_group_id: string;
          lease_epoch: number;
          rotation_requested_at: Date | null;
        }>(sql`
        update sandbox_leases set
          liveness = 'draining',
          refcount = 0,
          turn_holders = 0,
          viewer_holders = 0,
          data_plane_url = null,
          terminal_data_plane_url = null,
          controller_data_plane_url = null,
          lease_epoch = lease_epoch + 1,
          reaper_hold_id = null,
          reaper_hold_until = null,
          reaper_hold_reason = null,
          expires_at = now() - interval '1 millisecond',
          updated_at = now()
        where workspace_id = ${input.workspaceId}
          and liveness = 'warming' and expires_at < now() and instance_id is not null
          and (reaper_hold_id is null or reaper_hold_until <= now())
        returning id, sandbox_group_id, lease_epoch, rotation_requested_at
      `);

        for (const lease of warmingDrain) {
          if (lease.rotation_requested_at !== null) {
            await wakeSandboxLifecycleWaitersTx(tx, {
              workspaceId: input.workspaceId,
              sandboxGroupId: lease.sandbox_group_id,
              expectedEpoch: Number(lease.lease_epoch) - 1,
            });
          }
        }

        // (d) DRAINING-grace elapsed: surface leases whose grace is up AND still
        // idle, with instance_id + epoch, so the caller can issue the provider
        // stop() then confirmDrainCold. DB-only: no provider call here.
        const drainable = await rawRows<{
          sandbox_group_id: string;
          instance_id: string | null;
          lease_epoch: number | string;
        }>(
          tx,
          sql`
        select sandbox_group_id, instance_id, lease_epoch from sandbox_leases
        where workspace_id = ${input.workspaceId}
          and liveness = 'draining' and expires_at < now() and refcount = 0
          and (reaper_hold_id is null or reaper_hold_until <= now())
      `,
        );

        return {
          reapedViewers,
          reapedDirect,
          reapedTurns: reapedTurnRows.length,
          reapedInteractions,
          warmingReset: warmingReset + warmingDrain.length,
          drained: drainable.map((r) => ({
            workspaceId: input.workspaceId,
            sandboxGroupId: r.sandbox_group_id,
            instanceId: r.instance_id,
            leaseEpoch: Number(r.lease_epoch),
          })),
        };
      }),
  );
}
