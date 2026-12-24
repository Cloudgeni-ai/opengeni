import { and, eq, gt, sql } from "drizzle-orm";
import * as schema from "../schema";
import { applyCreditDebitAfterUse } from "../billing/credit-debits";
import { creditDebitAttributionMetadata } from "../credit-debit-attribution";
import { type Database, rawRows, withRlsContext, withWorkspaceUsageLock } from "../database";
import type { SandboxViewerForceDrainReason } from "./lease-errors";
import type { LeaseRow } from "./lease-types";
import { warmBillingSnapshot, warmSecondsQuantity } from "./warm-billing";

// ============================================================================
// Warm-time metering (P2.1) — the COST hole the lease design opens.
//
// A box held warm by a viewer with no agent turn running emits ZERO model usage
// today; the provider bills by wall-clock and Opengeni meters nothing. Warm-time
// accrues on TWO stateless ticks: (a) the turn's existing activity heartbeat
// (while a turn runs); (b) the reaper sweep (for viewer-only boxes between turns).
//
// The meter is GROUP-KEYED + epoch-keyed + tick-keyed:
//   idempotencyKey = usage:sandbox.warm_seconds:<group>:<epoch>:<tick>
// so a SHARED box (N sessions on one group) is metered EXACTLY ONCE per tick
// (N sessions != N x bill — a session-keyed meter would N x-over-bill), and a
// re-dispatched/overlapping tick at the same (group,epoch,tick) can never
// double-charge (recordUsageEvent is onConflictDoNothing on idempotencyKey).
//
// Cursor advance + usage insert + paid settlement are ATOMIC: all run inside ONE FOR UPDATE txn on
// the lease row (the M3 cross-statement-atomicity fix). The insert uses ON
// CONFLICT DO NOTHING on idempotency_key (matching recordUsageEvent), and the
// cursor (last_meter_at/last_meter_tick) is advanced in the SAME txn — so the tick
// index and the metered seconds can never desync, and a partial-failure rollback
// leaves BOTH the cursor and the event untouched.
// ============================================================================

export interface AccrueWarmSecondsResult {
  /** false when nothing was accrued (epoch fenced / not warm / no elapsed / the
   *  first tick that only seeds the cursor). */
  accrued: boolean;
  /** Whole seconds metered this tick (0 when accrued:false). */
  seconds: number;
  /** The monotonic tick index this accrual was recorded under. */
  tick: number;
  /** Internal usd_micros estimate for this tick (0 in usage_only mode). */
  costMicros: number;
}

/**
 * Accrue warm-seconds for the elapsed wall-clock since the lease's last meter
 * cursor, idempotent on (sandbox_group_id, lease_epoch, tick). EPOCH-FENCED +
 * liveness-guarded (warm, or draining for a final provider-stop tick). The first
 * interval begins at the warm transition's recovery timestamp. A draining tick
 * is only allowed by the provider-stop path, never by the periodic reaper list.
 * In credits mode the signed full-cost ledger debit, both usage rows and cursor
 * commit together; a settlement failure rolls back the tick for retry.
 */
export async function accrueWarmSeconds(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sandboxGroupId: string;
    /** The epoch the tick observed; the fence — a stale writer no-ops. */
    expectedEpoch: number;
    /** usd_micros per warm-second for this box's backend (0 = meter only, no cost). */
    warmRateMicrosPerSecond: number;
    /** Optional attribution: the founding/observing session (visibility only — the
     *  group meter key makes the workspace charge correct regardless). */
    subjectId?: string | null;
    billingMode?: "usage_only" | "shadow" | "credits";
    /** Final provider-stop tick, after provider termination and before cold CAS. */
    finalDrain?: boolean;
  },
): Promise<AccrueWarmSecondsResult> {
  const none: AccrueWarmSecondsResult = {
    accrued: false,
    seconds: 0,
    tick: 0,
    costMicros: 0,
  };
  const result = await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) =>
      await scopedDb.transaction(async (txRaw) => {
        const tx = txRaw as unknown as Database;
        // Lock the group's lease row so the cursor advance + the usage insert are
        // one atomic step (no other tick can interleave between the diff and the
        // cursor write).
        const rows = await tx.execute<LeaseRow>(sql`
        select *
        from sandbox_leases
        where workspace_id = ${input.workspaceId} and sandbox_group_id = ${input.sandboxGroupId}
        for update
      `);
        const row = rows[0];
        if (!row) return none;

        // An ordinary heartbeat must never charge a box already draining.
        if (
          Number(row.lease_epoch) !== input.expectedEpoch ||
          (row.liveness !== "warm" && !(input.finalDrain && row.liveness === "draining"))
        ) {
          return none;
        }

        // commitWarmingToWarm stores this timestamp in the recovery envelope
        // before changing the lease to warm. The legacy cursor is nullable and
        // survives a new epoch: never start a new epoch at the previous box's
        // cursor. Refuse an invalid/missing transition timestamp instead of
        // charging an arbitrary cold/warming interval.
        const recovery = row.resume_state?.opengeniRecovery as
          | { restore?: { completedAt?: unknown } }
          | undefined;
        const warmStartedAt = recovery?.restore?.completedAt;
        const warmStartMs = typeof warmStartedAt === "string" ? Date.parse(warmStartedAt) : NaN;
        const snapshot = warmBillingSnapshot(row);
        if (row.resume_state?.opengeniWarmBilling && !snapshot) {
          throw new Error("sandbox warm billing snapshot is invalid");
        }
        // A current usage_only/shadow policy is a rollback switch for a paid
        // lease. In credits mode, only a box explicitly snapshotted as paid may
        // debit; pre-activation legacy boxes cannot acquire surprise charges.
        const mode =
          input.billingMode === "credits"
            ? (snapshot?.mode ?? "usage_only")
            : (input.billingMode ?? snapshot?.mode ?? "usage_only");
        const rate = snapshot?.rateMicrosPerSecond ?? input.warmRateMicrosPerSecond;
        if (!Number.isFinite(warmStartMs) && mode === "credits" && rate > 0) {
          throw new Error("paid warm lease has no valid warm-transition timestamp");
        }
        if (!Number.isFinite(warmStartMs) && row.last_meter_at == null) {
          // Legacy unpriced leases cannot prove their first warm instant. Seed
          // only these rows; new warm transitions carry an exact recovery clock.
          await tx.execute(sql`
            update sandbox_leases set last_meter_at = now(), updated_at = now()
            where id = ${row.id}
          `);
          return none;
        }
        const cursorMs = row.last_meter_at ? new Date(row.last_meter_at).getTime() : 0;
        const startMs = Number.isFinite(warmStartMs) ? Math.max(cursorMs, warmStartMs) : cursorMs;
        if (input.finalDrain && !snapshot?.stopChargeAt) {
          throw new Error("sandbox final tick has no durable stop cutoff");
        }
        const chargeUntil =
          snapshot?.stopChargeAt && input.finalDrain
            ? sql`${snapshot.stopChargeAt}::timestamptz`
            : sql`clock_timestamp()`;
        // A sleeping compute sandbox runs no VM: nothing accrues past the moment
        // it fell asleep (recordComputeSandboxPower moves the cursor on waking).
        const asleepSince = row.compute_asleep_since
          ? new Date(row.compute_asleep_since).toISOString()
          : null;
        const upperBound = asleepSince
          ? sql`least(${chargeUntil}, ${asleepSince}::timestamptz)`
          : chargeUntil;
        const elapsedRows = await tx.execute<{ elapsed_ms: number | string }>(sql`
          select greatest(0, floor(extract(epoch from (${upperBound} -
            ${new Date(startMs).toISOString()}::timestamptz)) * 1000))::bigint as elapsed_ms
        `);
        const elapsedMs = Number(elapsedRows[0]?.elapsed_ms ?? 0);
        const elapsedS = Math.floor(elapsedMs / 1000);

        if (elapsedS <= 0 && !(input.finalDrain && elapsedMs > 0)) {
          // No whole second elapsed yet — leave the cursor untouched so the
          // remainder accrues on the next tick (no silent seconds loss).
          return none;
        }

        const tick = Number(row.last_meter_tick) + 1;
        const costMicros =
          mode === "usage_only"
            ? 0
            : Math.round((input.finalDrain ? elapsedMs / 1000 : elapsedS) * rate);
        if (!Number.isSafeInteger(costMicros) || costMicros < 0) {
          throw new Error("warm-cost estimate exceeds safe integer micros");
        }

        // (1) The warm-seconds meter — GROUP+epoch+tick keyed, ON CONFLICT DO
        // NOTHING (the idempotency that makes a shared box one stream + a re-fire a
        // no-op). sourceResourceId is keyed on (group, epoch). A large box's
        // seconds are metered as its factor of standard-box seconds, so the
        // box-time limits, the workspace warm cap and Insights weigh it.
        const metered = warmSecondsQuantity(elapsedS, snapshot);
        await tx.execute(sql`
        insert into usage_events
          (account_id, workspace_id, subject_id, event_type, quantity, unit,
           source_resource_type, source_resource_id, idempotency_key, initiator_context, occurred_at)
        values
          (${input.accountId}, ${input.workspaceId}, ${input.subjectId ?? null},
           'sandbox.warm_seconds', ${metered.quantity}, 'seconds',
           'sandbox_lease', ${`${input.sandboxGroupId}:${input.expectedEpoch}`},
           ${`usage:sandbox.warm_seconds:${input.sandboxGroupId}:${input.expectedEpoch}:${tick}`},
           ${JSON.stringify({
             ...(mode === "shadow" ? { warmCostShadowMicros: costMicros } : {}),
             // A large box's seconds are told apart from standard ones, with
             // the wall-clock seconds its quantity was weighted from.
             ...(snapshot?.sandboxSize === "large"
               ? { sandboxSize: "large", boxFactor: metered.factor, wallSeconds: elapsedS }
               : {}),
           })}::jsonb, now())
        on conflict (idempotency_key) do nothing
      `);

        // (2) Only credits mode publishes actual warm spend. Shadow's internal
        // estimate rides the seconds event, never a public spend event.
        let settledCostMicros = costMicros;
        if (costMicros > 0 && mode === "credits") {
          const costKey = `usage:sandbox.warm_cost:${input.sandboxGroupId}:${input.expectedEpoch}:${tick}`;
          const inserted = await tx.execute<{ quantity: number | string }>(sql`
          insert into usage_events
            (account_id, workspace_id, subject_id, event_type, quantity, unit,
             source_resource_type, source_resource_id, idempotency_key, occurred_at)
          values
            (${input.accountId}, ${input.workspaceId}, ${input.subjectId ?? null},
             'sandbox.warm_cost', ${costMicros}, 'usd_micros',
             'sandbox_lease', ${`${input.sandboxGroupId}:${input.expectedEpoch}`},
             ${costKey},
             now())
          on conflict (idempotency_key) do nothing
          returning quantity
        `);
          // Replayed historical cursor writes must settle the originally
          // recorded tick, not today's recalculated interval or new tariff.
          const previous = inserted[0]
            ? null
            : await tx.execute<{ quantity: number | string }>(sql`
                select quantity from usage_events
                where idempotency_key = ${costKey}
                  and account_id = ${input.accountId}
                  and workspace_id = ${input.workspaceId}
                  and event_type = 'sandbox.warm_cost'
              `);
          settledCostMicros = Number((inserted[0] ?? previous?.[0])?.quantity ?? 0);
          if (!Number.isSafeInteger(settledCostMicros) || settledCostMicros <= 0) {
            throw new Error("warm-cost tick idempotency key conflicts with another usage event");
          }
        }

        if (costMicros > 0 && mode === "credits") {
          await applyCreditDebitAfterUse(tx, {
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            type: "sandbox.warm_cost",
            amountMicros: settledCostMicros,
            sourceType: "sandbox_lease",
            sourceId: `${input.sandboxGroupId}:${input.expectedEpoch}`,
            idempotencyKey: `debit:sandbox.warm_cost:${input.sandboxGroupId}:${input.expectedEpoch}:${tick}`,
            metadata: creditDebitAttributionMetadata(snapshot?.attribution ?? { kind: "unknown" }),
          });
        }

        // (3) Advance the cursor IN THE SAME TXN — the atomicity that makes the tick
        // index and the metered seconds inseparable.
        await tx.execute(sql`
        update sandbox_leases set
          last_meter_at = ${new Date(startMs).toISOString()}::timestamptz + (${String(input.finalDrain ? elapsedMs : elapsedS * 1000)} || ' milliseconds')::interval,
          last_meter_tick = ${tick}, updated_at = now()
        where id = ${row.id}
      `);

        return { accrued: true, seconds: elapsedS, tick, costMicros: settledCostMicros };
      }),
  );

  return result;
}

// §2.2/2.3 — independent optional warm quota. Exhausted credits are enforced
// at paid admission; they never cancel an already active holder. The cap can
// close new viewer admission but only idle, holderless boxes may drain.
export interface ForceDrainResult {
  /** Whether the workspace exceeded its optional warm cap. */
  overLimit: boolean;
  /** The reason, for observability. */
  reason: SandboxViewerForceDrainReason | null;
  /** The (workspaceId, sandboxGroupId) holderless boxes CASed warm->draining. */
  drained: { workspaceId: string; sandboxGroupId: string }[];
}

// Start of the current UTC month (the default warm-cap window). Local helper so
// packages/db has no dependency on a worker/api date util; callers may override
// via capWindowStart to keep the fn time-source-agnostic for tests.
function startOfUtcMonthDefault(date = new Date()): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1, 0, 0, 0, 0));
}

export async function forceDrainOverLimitViewerOnlyBoxes(
  db: Database,
  input: {
    workspaceId: string;
    /** Legacy caller option; balance belongs to paid admission, not draining. */
    enforceBalance: boolean;
    /** warm-second cap (cumulative this UTC month). 0 = unbounded (no cap gate). */
    maxWarmSecondsPerWorkspace: number;
    /** start of the cap window (caller passes startOfUtcMonth() so the fn stays
     *  time-source-agnostic for tests). */
    capWindowStart?: Date;
    /** drain-grace horizon stamped on the newly-draining rows (matches the reaper). */
    idleGraceMs: number;
  },
): Promise<ForceDrainResult> {
  return await withWorkspaceUsageLock(db, input.workspaceId, async (scopedDb) => {
    // Determine over-limit under the lock (so the cap read + the drain are one
    // serialized critical section per workspace).
    let reason: SandboxViewerForceDrainReason | null = null;
    if (input.maxWarmSecondsPerWorkspace > 0) {
      const since = input.capWindowStart ?? startOfUtcMonthDefault();
      const [{ total } = { total: 0 }] = await scopedDb
        .select({
          total: sql<number>`coalesce(sum(${schema.usageEvents.quantity}), 0)`,
        })
        .from(schema.usageEvents)
        .where(
          and(
            eq(schema.usageEvents.workspaceId, input.workspaceId),
            eq(schema.usageEvents.eventType, "sandbox.warm_seconds"),
            gt(schema.usageEvents.occurredAt, since),
          ),
        );
      if (Number(total) >= input.maxWarmSecondsPerWorkspace) {
        reason = "warm_cap";
      }
    }

    if (!reason) {
      // A top-up, a monthly-cap rollover, or a deployment policy change clears
      // the durable admission gate only after this fresh serialized evaluation.
      await scopedDb.execute(sql`
        update workspaces set
          sandbox_viewer_force_drain_reason = null,
          sandbox_viewer_force_drain_requested_at = null,
          updated_at = now()
        where id = ${input.workspaceId}
          and sandbox_viewer_force_drain_reason is not null
      `);
      return { overLimit: false, reason: null, drained: [] };
    }

    // Publish a cap-only gate; no paid-balance gate survives a top-up or mode
    // change. An already active holder keeps the provider alive.
    await scopedDb.execute(sql`
      update workspaces set
        sandbox_viewer_force_drain_reason = ${reason},
        sandbox_viewer_force_drain_requested_at =
          case
            when sandbox_viewer_force_drain_reason is distinct from ${reason}
              then now()
            else coalesce(sandbox_viewer_force_drain_requested_at, now())
          end,
        updated_at = now()
      where id = ${input.workspaceId}
        and (
          sandbox_viewer_force_drain_reason is distinct from ${reason}
          or sandbox_viewer_force_drain_requested_at is null
        )
    `);

    // Lock only holderless candidates. Neither the cap nor a zero balance may
    // mark an active Browser/ComputerSession, viewer, direct op or process lost.
    await scopedDb.execute(sql`
      select lease.id from sandbox_leases lease
      where lease.workspace_id = ${input.workspaceId}
        and lease.liveness = 'warm' and lease.refcount = 0
        and lease.backend <> 'compute'
        and not exists (select 1 from sandbox_lease_holders h where h.lease_id = lease.id)
      order by id
      for update
    `);
    // Normal release/reaper already drains holderless boxes. This CAS is a
    // bounded accelerator only; it cannot delete an active holder.
    const drained = await rawRows<{ sandbox_group_id: string }>(
      scopedDb,
      sql`
      update sandbox_leases lease set
        liveness = 'draining',
        refcount = 0, turn_holders = 0, viewer_holders = 0,
        expires_at = now() + (${String(input.idleGraceMs)} || ' milliseconds')::interval,
        updated_at = now()
      where lease.workspace_id = ${input.workspaceId}
        and lease.liveness = 'warm' and lease.refcount = 0
        and lease.backend <> 'compute'
        and not exists (select 1 from sandbox_lease_holders h where h.lease_id = lease.id)
      returning lease.sandbox_group_id
    `,
    );

    return {
      overLimit: true,
      reason,
      drained: drained.map((r) => ({
        workspaceId: input.workspaceId,
        sandboxGroupId: r.sandbox_group_id,
      })),
    };
  });
}
