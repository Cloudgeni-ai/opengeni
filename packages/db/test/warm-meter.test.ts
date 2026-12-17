import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  acquireSharedTestDatabase,
  foldUsageAllowances,
  type SharedTestDatabase,
} from "@opengeni/testing/shared-pg";
import postgres from "postgres";
import { DEFAULT_SANDBOX_PLAN_LIMITS } from "@opengeni/config";
import {
  accrueWarmSeconds,
  acquireLease as acquireLeaseUnscoped,
  withCreditDebitAttribution,
  commitWarmingToWarm,
  confirmDrainCold,
  createDb,
  forceDrainOverLimitViewerOnlyBoxes,
  listMeterableWarmLeases,
  markWarmBillingStopCutoff,
  listSandboxViewerForceDrainWorkspaceIds,
  reArmDrainingLease,
  releaseLeaseHolder,
  SandboxViewerAdmissionBlockedError,
  SandboxViewerBoxLimitError,
  SandboxOrganizationBoxLimitError,
  SandboxPaidComputeAdmissionError,
  resolveSandboxPlanTier,
  warmBillingForSandboxSize,
  claimSandboxSizeFallbackNote,
  organizationBoxSecondsSince,
  withRlsContext,
  heartbeatLeaseHolderStatus,
  type Database,
  type DbClient,
  type CreditDebitAttribution,
} from "../src/index";

// These fixtures use synthetic holders rather than real turn-attempt receipts.
// Give them explicit trusted service attribution; never infer from holder text.
const acquireLease: typeof acquireLeaseUnscoped = (db, input) =>
  withCreditDebitAttribution({ kind: "service" }, () => acquireLeaseUnscoped(db, input));

// P2.1 warm-time metering driven through the REAL packages/db query fns
// (accrueWarmSeconds / forceDrainOverLimitViewerOnlyBoxes / listMeterableWarmLeases)
// against a THROWAWAY postgres. We prove the Critical meter key:
//
//   (1) a warm box accrues sandbox.warm_seconds from the warm transition,
//       including its FIRST tick and the final draining tick.
//   (2) IDEMPOTENCY — re-running a tick at the SAME (group, epoch, tick) does NOT
//       double-charge (the meter cursor + the usage insert are atomic, so a
//       re-fire at the same epoch with no elapsed seconds is a no-op; a forced
//       same-tick re-insert collapses on the idempotency key).
//   (3) SHARED-ONCE — a shared box (2 viewer sessions, one group) produces EXACTLY
//       ONE warm-seconds stream (N sessions != N x bill) — the group meter key.
//   (4) EPOCH FENCE — a stale-epoch tick is a no-op (no accrual, cursor untouched).
//   (5) the cursor advances (last_meter_tick increments per accrual).
//   (6) FORCE-DRAIN — a 0-balance / over-cap workspace force-drains its VIEWER-ONLY
//       box while a TURN-HELD box in the SAME workspace SURVIVES (turn_holders=0
//       guard). Only credits mode debits warm cost.
//
// pgvector/pgvector:pg16 (the migration baseline does CREATE EXTENSION vector). The package
// fns connect as opengeni_app (a NON-superuser so FORCE RLS applies; the warm-lease
// read rides the SECURITY-DEFINER list_meterable_warm_leases fn). Container torn
// down in afterAll regardless of outcome.

let available = true;
let shared: SharedTestDatabase | null = null;
let admin: postgres.Sql;
let client: DbClient;
let db: Database;

async function workspaceOf(accountId: string): Promise<{ accountId: string; workspaceId: string }> {
  const [w] = await admin<{ id: string }[]>`
    insert into workspaces (account_id, name) values (${accountId}, 'ws') returning id`;
  await admin`insert into workspace_inference_controls (workspace_id, account_id) values (${w!.id}, ${accountId})`;
  return { accountId, workspaceId: w!.id };
}

// The restricted tier applies only while promotion enforcement is on.
async function setPromotionEnforcement(enabled: boolean): Promise<void> {
  await admin`insert into promotion_enforcement (singleton, enabled) values (true, ${enabled})
    on conflict (singleton) do update set enabled = excluded.enabled`;
}

// Migration 1475 created the definer withheld and 1479 grants it; granting it
// again here is harmless and keeps these tests independent of that order.
async function grantOrganizationCounts(): Promise<void> {
  await admin.unsafe(
    "grant execute on function opengeni_private.organization_warm_sandbox_counts_v1(uuid, text, uuid) to opengeni_app",
  );
}

async function freshWorkspace(): Promise<{
  accountId: string;
  workspaceId: string;
  groupId: string;
}> {
  const [a] = await admin<{ id: string }[]>`
    insert into managed_accounts (name) values ('acct') returning id`;
  const [w] = await admin<{ id: string }[]>`
    insert into workspaces (account_id, name) values (${a!.id}, 'ws') returning id`;
  await admin`insert into workspace_inference_controls (workspace_id, account_id) values (${w!.id}, ${a!.id})`;
  return { accountId: a!.id, workspaceId: w!.id, groupId: crypto.randomUUID() };
}

// Bring a fresh group to WARM at epoch 1 with one turn holder (so it is alive),
// then return the epoch. Backdates last_meter_at so the next accrue tick sees
// elapsed seconds without a real sleep.
async function warmGroup(
  ids: { accountId: string; workspaceId: string; groupId: string },
  holders: { kind: "turn" | "viewer" | "direct" | "interaction"; holderId: string }[],
  warmBilling?: { mode: "usage_only" | "shadow" | "credits"; rateMicrosPerSecond: number },
  attribution: CreditDebitAttribution = { kind: "service" },
  sandboxSize?: { size: "standard" | "large"; warmRateFactor: number },
): Promise<number> {
  for (const h of holders) {
    await withCreditDebitAttribution(attribution, () =>
      acquireLeaseUnscoped(db, {
        computePolicy: "unbounded_test_fixture",
        accountId: ids.accountId,
        workspaceId: ids.workspaceId,
        sandboxGroupId: ids.groupId,
        kind: h.kind,
        holderId: h.holderId,
        backend: "modal",
        ...(warmBilling ? { warmBilling } : {}),
        leaseTtlMs: 90_000,
      }),
    );
  }
  const committed = await commitWarmingToWarm(db, {
    accountId: ids.accountId,
    workspaceId: ids.workspaceId,
    sandboxGroupId: ids.groupId,
    expectedEpoch: 0,
    instanceId: "box",
    ...(sandboxSize ? { sandboxSize } : {}),
    leaseTtlMs: 90_000,
  });
  return committed.lease!.leaseEpoch;
}

// Force the meter cursor back by `secondsAgo` so the next accrue sees elapsed time.
async function backdateMeterCursor(
  workspaceId: string,
  groupId: string,
  secondsAgo: number,
): Promise<void> {
  await admin`
    update sandbox_leases set
      last_meter_at = now() - (${String(secondsAgo)} || ' seconds')::interval,
      resume_state = jsonb_set(resume_state, '{opengeniRecovery,restore,completedAt}',
        to_jsonb((now() - (${String(secondsAgo)} || ' seconds')::interval)::text))
    where workspace_id = ${workspaceId} and sandbox_group_id = ${groupId}`;
}

async function backdateWarmStart(workspaceId: string, groupId: string, secondsAgo: number) {
  await admin`
    update sandbox_leases set resume_state = jsonb_set(
      resume_state, '{opengeniRecovery,restore,completedAt}',
      to_jsonb((now() - (${String(secondsAgo)} || ' seconds')::interval)::text))
    where workspace_id = ${workspaceId} and sandbox_group_id = ${groupId}`;
}

async function readMeterRow(workspaceId: string, groupId: string) {
  const [r] = await admin`
    select last_meter_tick, last_meter_at from sandbox_leases
    where workspace_id = ${workspaceId} and sandbox_group_id = ${groupId}`;
  return r as { last_meter_tick: number; last_meter_at: Date | null } | undefined;
}

async function readViewerForceDrain(workspaceId: string) {
  const [row] = await admin<
    {
      reason: "balance" | "warm_cap" | null;
      requested_at: Date | null;
    }[]
  >`
    select
      sandbox_viewer_force_drain_reason as reason,
      sandbox_viewer_force_drain_requested_at as requested_at
    from workspaces
    where id = ${workspaceId}`;
  return row;
}

async function warmSecondsEvents(
  workspaceId: string,
  groupId: string,
): Promise<{ quantity: number; idempotency_key: string }[]> {
  const rows = await admin<{ quantity: number; idempotency_key: string }[]>`
    select quantity, idempotency_key from usage_events
    where workspace_id = ${workspaceId}
      and event_type = 'sandbox.warm_seconds'
      and source_resource_id like ${groupId + ":%"}
    order by idempotency_key`;
  return rows.map((r) => ({ quantity: Number(r.quantity), idempotency_key: r.idempotency_key }));
}

async function eventCount(workspaceId: string, eventType: string): Promise<number> {
  const [r] = await admin<{ n: number }[]>`
    select count(*)::int as n from usage_events
    where workspace_id = ${workspaceId} and event_type = ${eventType}`;
  return r!.n;
}

async function readLiveness(workspaceId: string, groupId: string): Promise<string | undefined> {
  const [r] = await admin<{ liveness: string }[]>`
    select liveness from sandbox_leases where workspace_id = ${workspaceId} and sandbox_group_id = ${groupId}`;
  return r?.liveness;
}

// Seed a credit ledger so getBillingBalance returns a known balance for the account.
async function seedBalance(accountId: string, micros: number): Promise<void> {
  await admin`
    insert into credit_ledger_entries (account_id, type, amount_micros, idempotency_key)
    values (${accountId}, 'grant', ${micros}, ${"seed:" + crypto.randomUUID()})`;
}

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("warm-meter-db");
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1")
      throw new Error("Warm-meter verification requires PostgreSQL");
    available = false;
    // eslint-disable-next-line no-console
    console.warn("[warm-meter-db] docker unavailable, skipping");
    return;
  }
  admin = shared.admin;
  client = createDb(shared.appUrl);
  db = client.db;
}, 180_000);

afterAll(async () => {
  try {
    await client?.close();
  } catch {
    /* noop */
  }
  await shared?.release();
}, 180_000);

describe("P2.1 warm-time metering (real packages/db + RLS)", () => {
  test("warm settlement uses frozen admission human, not later observers or cleanup services", async () => {
    if (!available) return;
    const ws = await freshWorkspace();
    await seedBalance(ws.accountId, 10_000);
    const epoch = await warmGroup(
      ws,
      [{ kind: "viewer", holderId: "initiating-viewer" }],
      {
        mode: "credits",
        rateMicrosPerSecond: 100,
      },
      { kind: "human", initiatingHumanSubjectId: "human:initiator" },
    );
    await backdateWarmStart(ws.workspaceId, ws.groupId, 3);
    const result = await withCreditDebitAttribution(
      { kind: "human", initiatingHumanSubjectId: "human:later-observer" },
      () =>
        accrueWarmSeconds(db, {
          accountId: ws.accountId,
          workspaceId: ws.workspaceId,
          sandboxGroupId: ws.groupId,
          expectedEpoch: epoch,
          subjectId: "another-session-disclosure-label",
          billingMode: "credits",
          warmRateMicrosPerSecond: 900,
        }),
    );
    expect(result.accrued).toBe(true);
    const [debit] = await admin`
      SELECT metadata FROM credit_ledger_entries
      WHERE idempotency_key=${`debit:sandbox.warm_cost:${ws.groupId}:${epoch}:1`}`;
    expect(debit?.metadata).toEqual({ initiatingHumanSubjectId: "human:initiator" });
    await foldUsageAllowances(admin, ws.workspaceId);
    const [memberUsage] = await admin`
      SELECT coalesce(sum(used),0)::bigint AS used FROM opengeni_private.workspace_allowance_counters
      WHERE workspace_id=${ws.workspaceId} AND subject_id='human:initiator'`;
    expect(Number(memberUsage?.used)).toBe(result.costMicros);
    const [observerUsage] = await admin`
      SELECT coalesce(sum(used),0)::bigint AS used FROM opengeni_private.workspace_allowance_counters
      WHERE workspace_id=${ws.workspaceId} AND subject_id='human:later-observer'`;
    expect(Number(observerUsage?.used)).toBe(0);
    await expect(
      admin`UPDATE sandbox_leases SET
        resume_state=resume_state #- '{opengeniWarmBilling,attribution}'
        WHERE workspace_id=${ws.workspaceId} AND sandbox_group_id=${ws.groupId}`.then(
        (rows) => rows,
      ),
    ).rejects.toMatchObject({ code: "23514" });
  }, 60_000);
  test("paid admissions fence zero balance before cold create, warm join and draining re-arm; unpriced modes remain usable", async () => {
    if (!available) return;
    const ws = await freshWorkspace();
    const paid = { mode: "credits" as const, rateMicrosPerSecond: 100 };
    const acquire = (
      kind: "turn" | "viewer" | "direct" | "interaction",
      holderId: string,
      warmBilling: {
        mode: "usage_only" | "shadow" | "credits";
        rateMicrosPerSecond: number;
      } = paid,
    ) =>
      acquireLease(db, {
        computePolicy: "unbounded_test_fixture",
        ...ws,
        sandboxGroupId: ws.groupId,
        kind,
        holderId,
        backend: "modal",
        leaseTtlMs: 90_000,
        warmBilling,
      });
    for (const kind of ["turn", "viewer", "direct", "interaction"] as const) {
      await expect(acquire(kind, `unfunded-${kind}`)).rejects.toBeInstanceOf(
        SandboxPaidComputeAdmissionError,
      );
    }
    // The rejected cold admission rolls back the lease insert with its holder.
    expect(await readLiveness(ws.workspaceId, ws.groupId)).toBeUndefined();
    expect(
      (await acquire("viewer", "free", { mode: "credits", rateMicrosPerSecond: 0 })).role,
    ).toBe("spawner");
    const committed = await commitWarmingToWarm(db, {
      ...ws,
      sandboxGroupId: ws.groupId,
      expectedEpoch: 0,
      instanceId: "box",
      leaseTtlMs: 90_000,
    });
    expect(committed.committed).toBe(true);
    // Enabling a paid rate cannot turn an already-running free box into a
    // paid box: every holder type can still join it at zero balance.
    for (const kind of ["turn", "viewer", "direct", "interaction"] as const) {
      expect((await acquire(kind, `free-${kind}`)).role).toBe("attached");
    }
    expect(await readLiveness(ws.workspaceId, ws.groupId)).toBe("warm");

    const paidWs = await freshWorkspace();
    await seedBalance(paidWs.accountId, 500);
    await warmGroup(paidWs, [{ kind: "viewer", holderId: "paid-viewer" }], paid);
    // A Modal drain may only be re-armed when its provider is resumable.
    await admin`
      update sandbox_leases set resume_state = jsonb_set(resume_state,
        '{opengeniProviderInstanceId}', '"box"'::jsonb)
      where workspace_id = ${paidWs.workspaceId} and sandbox_group_id = ${paidWs.groupId}`;
    await seedBalance(paidWs.accountId, -500);
    const paidAcquire = (kind: "turn" | "viewer" | "direct" | "interaction", holderId: string) =>
      acquireLease(db, {
        computePolicy: "unbounded_test_fixture",
        ...paidWs,
        sandboxGroupId: paidWs.groupId,
        kind,
        holderId,
        backend: "modal",
        leaseTtlMs: 90_000,
        warmBilling: paid,
      });
    for (const kind of ["turn", "viewer", "direct", "interaction"] as const) {
      await expect(paidAcquire(kind, `zero-${kind}`)).rejects.toBeInstanceOf(
        SandboxPaidComputeAdmissionError,
      );
      await expect(
        acquireLease(db, {
          computePolicy: "unbounded_test_fixture",
          ...paidWs,
          sandboxGroupId: paidWs.groupId,
          kind,
          holderId: `zero-rate-${kind}`,
          backend: "modal",
          leaseTtlMs: 90_000,
          warmBilling: { mode: "credits", rateMicrosPerSecond: 0 },
        }),
      ).rejects.toBeInstanceOf(SandboxPaidComputeAdmissionError);
    }
    // Once its last holder releases, the paid lease may drain; standalone
    // re-arm still checks credits before prolonging it.
    await releaseLeaseHolder(db, {
      ...paidWs,
      sandboxGroupId: paidWs.groupId,
      kind: "viewer",
      holderId: "paid-viewer",
      idleGraceMs: 0,
    });
    expect(await readLiveness(paidWs.workspaceId, paidWs.groupId)).toBe("draining");
    await expect(
      reArmDrainingLease(db, {
        ...paidWs,
        sandboxGroupId: paidWs.groupId,
        leaseTtlMs: 90_000,
        warmBilling: paid,
      }),
    ).rejects.toBeInstanceOf(SandboxPaidComputeAdmissionError);
    await expect(paidAcquire("direct", "zero-rearm")).rejects.toBeInstanceOf(
      SandboxPaidComputeAdmissionError,
    );
    // A new top-up reopens paid admission without depending on the reaper.
    await seedBalance(paidWs.accountId, 500);
    expect((await paidAcquire("turn", "funded-rearm")).role).toBe("rearmed");
  }, 60_000);

  test("paid first and fractional final intervals retain the admitted payer and rate while paid mode remains enabled", async () => {
    if (!available) return;
    const ws = await freshWorkspace();
    await seedBalance(ws.accountId, 2_000);
    const epoch = await warmGroup(ws, [{ kind: "turn", holderId: "t1" }], {
      mode: "credits",
      rateMicrosPerSecond: 400,
    });
    await backdateWarmStart(ws.workspaceId, ws.groupId, 3);
    const first = await accrueWarmSeconds(db, {
      ...ws,
      sandboxGroupId: ws.groupId,
      expectedEpoch: epoch,
      billingMode: "credits",
      warmRateMicrosPerSecond: 900,
    });
    expect(first.seconds).toBeGreaterThanOrEqual(3);
    expect(first.costMicros).toBe(first.seconds * 400);
    // A later configured rate cannot rewrite the running box's admitted price.
    await releaseLeaseHolder(db, {
      ...ws,
      sandboxGroupId: ws.groupId,
      kind: "turn",
      holderId: "t1",
      idleGraceMs: 0,
    });
    await admin`update sandbox_leases set last_meter_at = now() - interval '600 milliseconds'
      where workspace_id = ${ws.workspaceId} and sandbox_group_id = ${ws.groupId}`;
    const cutoff = await markWarmBillingStopCutoff(db, {
      ...ws,
      sandboxGroupId: ws.groupId,
      expectedEpoch: epoch,
    });
    expect(cutoff).toBeInstanceOf(Date);
    const final = await accrueWarmSeconds(db, {
      ...ws,
      sandboxGroupId: ws.groupId,
      expectedEpoch: epoch,
      billingMode: "credits",
      warmRateMicrosPerSecond: 90_000,
      finalDrain: true,
    });
    expect(final.accrued).toBe(true);
    expect(final.seconds).toBe(0);
    expect(final.costMicros).toBeGreaterThan(0);
    expect(final.costMicros).toBeLessThan(400);
    expect(await eventCount(ws.workspaceId, "sandbox.warm_cost")).toBe(2);
    // A delayed settlement retry cannot advance beyond the durable stop time.
    expect(
      (
        await accrueWarmSeconds(db, {
          ...ws,
          sandboxGroupId: ws.groupId,
          expectedEpoch: epoch,
          warmRateMicrosPerSecond: 99,
          billingMode: "credits",
          finalDrain: true,
        })
      ).accrued,
    ).toBe(false);
  }, 60_000);

  test("a large box is metered and charged as its factor of standard boxes; a standard box is unchanged", async () => {
    if (!available) return;
    const paid = { mode: "credits" as const, rateMicrosPerSecond: 400 };
    const large = await freshWorkspace();
    await seedBalance(large.accountId, 100_000);
    const largeEpoch = await warmGroup(large, [{ kind: "turn", holderId: "t1" }], paid, undefined, {
      size: "large",
      warmRateFactor: 2,
    });
    // A large box needs no fallback note.
    expect(
      await claimSandboxSizeFallbackNote(db, { ...large, sandboxGroupId: large.groupId }),
    ).toBe(false);
    await backdateWarmStart(large.workspaceId, large.groupId, 3);
    const since = new Date(Date.now() - 3_600_000);
    const largeTick = await accrueWarmSeconds(db, {
      ...large,
      sandboxGroupId: large.groupId,
      expectedEpoch: largeEpoch,
      billingMode: "credits",
      warmRateMicrosPerSecond: 400,
    });
    expect(largeTick.seconds).toBeGreaterThanOrEqual(3);
    expect(largeTick.costMicros).toBe(largeTick.seconds * 800);
    const [seconds] = await admin<
      { quantity: string; initiator_context: Record<string, unknown> }[]
    >`
      select quantity, initiator_context from usage_events
      where workspace_id = ${large.workspaceId} and event_type = 'sandbox.warm_seconds'`;
    // Metered as standard-box seconds, so box-time limits and reports weigh it.
    expect(Number(seconds!.quantity)).toBe(largeTick.seconds * 2);
    expect(seconds!.initiator_context).toEqual({
      sandboxSize: "large",
      boxFactor: 2,
      wallSeconds: largeTick.seconds,
    });
    expect(await organizationBoxSecondsSince(db, large.accountId, since)).toBe(
      largeTick.seconds * 2,
    );

    // A large request that fell back to the standard size pays and counts as
    // standard, as does every box whose spawner reports no size.
    for (const sandboxSize of [{ size: "standard" as const, warmRateFactor: 1 }, undefined]) {
      const standard = await freshWorkspace();
      await seedBalance(standard.accountId, 100_000);
      const epoch = await warmGroup(
        standard,
        [{ kind: "turn", holderId: "t1" }],
        paid,
        undefined,
        sandboxSize,
      );
      const note = () =>
        claimSandboxSizeFallbackNote(db, { ...standard, sandboxGroupId: standard.groupId });
      // The fallback note is told once per box, and never for a box an older
      // worker established without recording its size.
      expect(await note()).toBe(sandboxSize !== undefined);
      expect(await note()).toBe(false);
      await backdateWarmStart(standard.workspaceId, standard.groupId, 3);
      const tick = await accrueWarmSeconds(db, {
        ...standard,
        sandboxGroupId: standard.groupId,
        expectedEpoch: epoch,
        billingMode: "credits",
        warmRateMicrosPerSecond: 400,
      });
      expect(tick.costMicros).toBe(tick.seconds * 400);
      const [event] = await admin<
        { quantity: string; initiator_context: Record<string, unknown> }[]
      >`
        select quantity, initiator_context from usage_events
        where workspace_id = ${standard.workspaceId} and event_type = 'sandbox.warm_seconds'`;
      expect(Number(event!.quantity)).toBe(tick.seconds);
      expect(event!.initiator_context).toEqual({});
    }
    // A group with no warm box is never told.
    const cold = await freshWorkspace();
    expect(await claimSandboxSizeFallbackNote(db, { ...cold, sandboxGroupId: cold.groupId })).toBe(
      false,
    );
  }, 60_000);

  test("a large box is admitted only below its organization's cap, counted across workspaces from the moment it starts", async () => {
    if (!available) return;
    await grantOrganizationCounts();
    const first = await freshWorkspace();
    const second = await workspaceOf(first.accountId);
    const usage = { mode: "usage_only" as const, rateMicrosPerSecond: 0 };
    const acquire = (
      ids: { accountId: string; workspaceId: string },
      sandboxGroupId: string,
      maxPerOrganization = 2,
      backend = "compute",
      kind: "turn" | "viewer" | "direct" = "turn",
    ) =>
      acquireLease(db, {
        computePolicy: "unbounded_test_fixture",
        ...ids,
        sandboxGroupId,
        kind,
        holderId: crypto.randomUUID(),
        backend,
        warmBilling: usage,
        leaseTtlMs: 90_000,
        sandboxSize: { size: "large", maxPerOrganization },
      });
    const sizeOf = (result: Awaited<ReturnType<typeof acquire>>) =>
      result.role === "spawner" ? (result.sandboxSize ?? "standard") : result.role;
    const commit = (
      ids: { accountId: string; workspaceId: string },
      sandboxGroupId: string,
      size: "standard" | "large",
    ) =>
      commitWarmingToWarm(db, {
        ...ids,
        sandboxGroupId,
        expectedEpoch: 0,
        instanceId: `box-${sandboxGroupId}`,
        sandboxSize: { size, warmRateFactor: size === "large" ? 2 : 1 },
        leaseTtlMs: 90_000,
      });

    // Two boxes still starting, in two workspaces, fill a cap of two: the
    // third is admitted standard, not refused.
    const groupA = crypto.randomUUID();
    const groupB = crypto.randomUUID();
    expect(sizeOf(await acquire(first, groupA))).toBe("large");
    expect(sizeOf(await acquire(second, groupB))).toBe("large");
    const [admitted] = await admin<{ size: string | null }[]>`
      select resume_state #>> '{opengeniWarmBilling,sizeAdmitted}' as size from sandbox_leases
      where workspace_id = ${first.workspaceId} and sandbox_group_id = ${groupA}`;
    expect(admitted!.size).toBe("large");
    // Viewer and terminal admissions go through the same cap.
    expect(sizeOf(await acquire(first, crypto.randomUUID(), 2, "compute", "viewer"))).toBe(
      "standard",
    );
    expect(sizeOf(await acquire(first, crypto.randomUUID(), 2, "compute", "direct"))).toBe(
      "standard",
    );

    // A box established standard (the control could not place the large one)
    // stops counting; one established large keeps counting.
    await commit(first, groupA, "standard");
    await commit(second, groupB, "large");
    expect(sizeOf(await acquire(first, crypto.randomUUID()))).toBe("large");
    expect(sizeOf(await acquire(first, crypto.randomUUID()))).toBe("standard");

    // A cap of 0, and another backend, never admit a large box; another
    // organization has its own count.
    expect(sizeOf(await acquire(first, crypto.randomUUID(), 0))).toBe("standard");
    expect(sizeOf(await acquire(first, crypto.randomUUID(), 9, "modal"))).toBe("standard");
    const other = await freshWorkspace();
    expect(sizeOf(await acquire(other, other.groupId))).toBe("large");
  }, 60_000);

  test("sleeping large boxes hold no large slot, and waking them at the cap is never refused or resized", async () => {
    if (!available) return;
    const org = await freshWorkspace();
    const usage = { mode: "usage_only" as const, rateMicrosPerSecond: 0 };
    const acquire = (sandboxGroupId: string, holderId: string) =>
      acquireLease(db, {
        computePolicy: "unbounded_test_fixture",
        accountId: org.accountId,
        workspaceId: org.workspaceId,
        sandboxGroupId,
        kind: "turn",
        holderId,
        backend: "compute",
        warmBilling: usage,
        leaseTtlMs: 90_000,
        sandboxSize: { size: "large", maxPerOrganization: 3 },
      });
    const sizeOf = (result: Awaited<ReturnType<typeof acquire>>) =>
      result.role === "spawner" ? (result.sandboxSize ?? "standard") : result.role;
    const startLarge = async (group: string) => {
      expect(sizeOf(await acquire(group, `t-${group}`))).toBe("large");
      await commitWarmingToWarm(db, {
        accountId: org.accountId,
        workspaceId: org.workspaceId,
        sandboxGroupId: group,
        expectedEpoch: 0,
        instanceId: `box-${group}`,
        sandboxSize: { size: "large", warmRateFactor: 2 },
        leaseTtlMs: 90_000,
      });
    };
    const sleeping = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
    for (const group of sleeping) await startLarge(group);
    // All three go idle and sleep: no turn holds them.
    await admin`delete from sandbox_lease_holders where workspace_id = ${org.workspaceId}`;
    await admin`update sandbox_leases set refcount = 0, turn_holders = 0, viewer_holders = 0,
      compute_asleep_since = now() where workspace_id = ${org.workspaceId}`;
    // Sleeping boxes don't hold the organization's large slots: three new
    // large requests are admitted large.
    for (let i = 0; i < 3; i += 1) await startLarge(crypto.randomUUID());
    // At the cap, waking the three sleeping large boxes is admitted, never
    // parked or refused, and each keeps its own large size.
    for (const group of sleeping) {
      expect((await acquire(group, `wake-${group}`)).role).toBe("attached");
    }
    const sizes = await admin<{ size: string | null }[]>`
      select resume_state #>> '{opengeniWarmBilling,sandboxSize}' as size from sandbox_leases
      where workspace_id = ${org.workspaceId} and sandbox_group_id in ${admin(sleeping)}`;
    expect(sizes.map((row) => row.size)).toEqual(["large", "large", "large"]);
    // Woken, they count again (a turn holds them): six running large boxes
    // against a cap of 3 admit the next large request standard.
    expect(sizeOf(await acquire(crypto.randomUUID(), "t7"))).toBe("standard");
  }, 60_000);

  test("concurrent large creates across an organization's workspaces get exactly its cap", async () => {
    if (!available) return;
    const first = await freshWorkspace();
    const second = await workspaceOf(first.accountId);
    const usage = { mode: "usage_only" as const, rateMicrosPerSecond: 0 };
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, index) =>
        acquireLease(db, {
          computePolicy: "unbounded_test_fixture",
          ...(index % 2 === 0 ? first : second),
          sandboxGroupId: crypto.randomUUID(),
          kind: "turn",
          holderId: crypto.randomUUID(),
          backend: "compute",
          warmBilling: usage,
          leaseTtlMs: 90_000,
          sandboxSize: { size: "large", maxPerOrganization: 3 },
        }),
      ),
    );
    // Every create is admitted; the organization lock serializes the counts,
    // so exactly three are large and the rest standard.
    expect(results.every((result) => result.role === "spawner")).toBe(true);
    const large = results.filter(
      (result) => result.role === "spawner" && result.sandboxSize === "large",
    );
    expect(large.length).toBe(3);
  }, 60_000);

  test("a large box counts as its factor in the organization's running-box limit; standard boxes are unaffected", async () => {
    if (!available) return;
    await grantOrganizationCounts();
    const first = await freshWorkspace();
    const second = await workspaceOf(first.accountId);
    await admin`insert into organization_plans (account_id, plan_key, status)
      values (${first.accountId}, 'pro', 'active')`;
    const usage = { mode: "usage_only" as const, rateMicrosPerSecond: 0 };
    const policy = (runningBoxesPerOrganization: number) => ({
      planLimits: { pro: { runningBoxesPerOrganization } },
      subscriptionPlansEnabled: true,
      fleetLimits: {},
      largeBoxFactor: 2,
    });
    const acquire = (
      ids: { accountId: string; workspaceId: string },
      sandboxGroupId: string,
      options: { kind?: "turn" | "viewer"; size?: "large"; limit?: number } = {},
    ) =>
      acquireLease(db, {
        computePolicy: policy(options.limit ?? 5),
        ...ids,
        sandboxGroupId,
        kind: options.kind ?? "turn",
        holderId: crypto.randomUUID(),
        backend: "compute",
        warmBilling: usage,
        leaseTtlMs: 90_000,
        ...(options.size ? { sandboxSize: { size: "large" as const, maxPerOrganization: 9 } } : {}),
      });
    const sizeOf = (result: Awaited<ReturnType<typeof acquire>>) =>
      result.role === "spawner" ? (result.sandboxSize ?? "standard") : result.role;
    const start = async (
      ids: { accountId: string; workspaceId: string },
      expected: "standard" | "large",
    ) => {
      const group = crypto.randomUUID();
      const acquired = await acquire(ids, group, { size: "large" });
      expect(sizeOf(acquired)).toBe(expected);
      await commitWarmingToWarm(db, {
        ...ids,
        sandboxGroupId: group,
        expectedEpoch: 0,
        instanceId: `box-${group}`,
        sandboxSize: { size: expected, warmRateFactor: expected === "large" ? 2 : 1 },
        leaseTtlMs: 90_000,
      });
      return group;
    };

    // Two large boxes, in two workspaces, go idle and sleep.
    const sleepingA = await start(first, "large");
    const sleepingB = await start(second, "large");
    await admin`delete from sandbox_lease_holders where lease_id in (select id from sandbox_leases
      where sandbox_group_id in ${admin([sleepingA, sleepingB])})`;
    await admin`update sandbox_leases set refcount = 0, turn_holders = 0, viewer_holders = 0,
      compute_asleep_since = now() where sandbox_group_id in ${admin([sleepingA, sleepingB])}`;
    // Two new large boxes run: 4 of the limit of 5 standard boxes.
    await start(first, "large");
    await start(second, "large");
    // Waking a sleeping large box would make 6: the turn parks and other
    // holders are refused, exactly as at the running-box limit.
    expect(await acquire(first, sleepingA)).toMatchObject({
      role: "fenced",
      reason: "organization_sandbox_capacity",
      organizationBoxLimit: 5,
    });
    let refused: unknown;
    try {
      await acquire(second, sleepingB, { kind: "viewer" });
    } catch (error) {
      refused = error;
    }
    expect(refused).toBeInstanceOf(SandboxOrganizationBoxLimitError);
    expect((refused as SandboxOrganizationBoxLimitError).limit).toBe(5);
    // A new large request fits only as a standard box: admitted standard.
    await start(first, "standard");
    // With a higher limit the sleeping box wakes (at its own size).
    expect((await acquire(first, sleepingA, { limit: 7 })).role).toBe("attached");

    // An organization with only standard boxes counts each as one, as before.
    const plain = await freshWorkspace();
    await admin`insert into organization_plans (account_id, plan_key, status)
      values (${plain.accountId}, 'pro', 'active')`;
    for (let i = 0; i < 2; i += 1) {
      expect(sizeOf(await acquire(plain, crypto.randomUUID(), { limit: 2 }))).toBe("standard");
    }
    expect(await acquire(plain, crypto.randomUUID(), { limit: 2 })).toMatchObject({
      role: "fenced",
      reason: "organization_sandbox_capacity",
    });
  }, 60_000);

  test("the running-box limit reads the large count only near the limit, and once", async () => {
    if (!available) return;
    await grantOrganizationCounts();
    const usage = { mode: "usage_only" as const, rateMicrosPerSecond: 0 };
    const fallbacks: string[] = [];
    const acquire = (
      ids: { accountId: string; workspaceId: string },
      limit: number,
      large = false,
    ) =>
      acquireLease(db, {
        computePolicy: {
          planLimits: { pro: { runningBoxesPerOrganization: limit } },
          subscriptionPlansEnabled: true,
          fleetLimits: {},
          largeBoxFactor: 2,
        },
        ...ids,
        sandboxGroupId: crypto.randomUUID(),
        kind: "turn",
        holderId: crypto.randomUUID(),
        backend: "compute",
        warmBilling: usage,
        leaseTtlMs: 90_000,
        ...(large ? { sandboxSize: { size: "large" as const, maxPerOrganization: 9 } } : {}),
        onComputeStandingFallback: (_error, part) => fallbacks.push(part),
      });
    const sizeOf = (result: Awaited<ReturnType<typeof acquire>>) =>
      result.role === "spawner" ? (result.sandboxSize ?? "standard") : result.role;
    const proOrganization = async () => {
      const ids = await freshWorkspace();
      await admin`insert into organization_plans (account_id, plan_key, status)
        values (${ids.accountId}, 'pro', 'active')`;
      return ids;
    };
    const routine = "opengeni_private.organization_large_compute_boxes_v1(uuid, uuid)";
    // Every large count fails, so each one that runs is reported.
    await admin.unsafe(
      `alter function ${routine} rename to organization_large_compute_boxes_saved`,
    );
    try {
      await admin.unsafe(`create function opengeni_private.organization_large_compute_boxes_v1(
        p_account uuid, p_exclude_lease uuid) returns integer language plpgsql as $$
        begin raise exception 'count unavailable'; end $$`);
      await admin.unsafe(`grant execute on function ${routine} to opengeni_app`);

      // Far from its limit (four boxes of ten, even were all large), a
      // standard-only organization reads no large count.
      const far = await proOrganization();
      for (let i = 0; i < 4; i += 1) expect(sizeOf(await acquire(far, 10))).toBe("standard");
      expect(fallbacks).toEqual([]);

      // Near it, the count is read once; failing, the boxes count one each
      // and the large request is made standard, reported once.
      const near = await proOrganization();
      for (let i = 0; i < 2; i += 1) expect(sizeOf(await acquire(near, 4))).toBe("standard");
      expect(fallbacks).toEqual([]);
      const fellBack = await acquire(near, 4, true);
      expect(fellBack.role).toBe("spawner");
      expect(sizeOf(fellBack)).toBe("standard");
      expect(fallbacks).toEqual(["organization"]);
    } finally {
      await admin.unsafe(`drop function if exists ${routine}`);
      await admin.unsafe(
        "alter function opengeni_private.organization_large_compute_boxes_saved(uuid, uuid) rename to organization_large_compute_boxes_v1",
      );
    }
  }, 60_000);

  test("the large count is the organization-wide definer 1996 grants, and a count that fails admits standard", async () => {
    if (!available) return;
    const first = await freshWorkspace();
    const second = await workspaceOf(first.accountId);
    const usage = { mode: "usage_only" as const, rateMicrosPerSecond: 0 };
    const fallbacks: string[] = [];
    const acquire = (ids: { accountId: string; workspaceId: string }) =>
      acquireLease(db, {
        computePolicy: "unbounded_test_fixture",
        ...ids,
        sandboxGroupId: crypto.randomUUID(),
        kind: "turn",
        holderId: crypto.randomUUID(),
        backend: "compute",
        warmBilling: usage,
        leaseTtlMs: 90_000,
        sandboxSize: { size: "large", maxPerOrganization: 2 },
        onComputeStandingFallback: (_error, part) => fallbacks.push(part),
      });
    const sizeOf = (result: Awaited<ReturnType<typeof acquire>>) =>
      result.role === "spawner" ? (result.sandboxSize ?? "standard") : result.role;
    const routine = "opengeni_private.organization_large_compute_boxes_v1(uuid, uuid)";
    // Migration 1982 creates the definer withheld and 1996 grants it, never PUBLIC.
    const [grant] = await admin<{ runtime: boolean; public: boolean }[]>`
      select has_function_privilege('opengeni_app', ${routine}, 'EXECUTE') as runtime,
        has_function_privilege('public', ${routine}, 'EXECUTE') as public`;
    expect(grant).toEqual({ runtime: true, public: false });

    // Boxes in two workspaces fill the cap of two, and a sleeping one frees
    // its slot.
    expect(sizeOf(await acquire(first))).toBe("large");
    expect(sizeOf(await acquire(second))).toBe("large");
    expect(sizeOf(await acquire(first))).toBe("standard");
    await admin`update sandbox_leases set turn_holders = 0, compute_asleep_since = now()
      where workspace_id = ${second.workspaceId}`;
    expect(sizeOf(await acquire(first))).toBe("large");
    expect(fallbacks).toEqual([]);

    await admin.unsafe(
      `alter function ${routine} rename to organization_large_compute_boxes_saved`,
    );
    try {
      // The admission reads the definer: one that reports the cap full makes
      // a request in an organization with no boxes at all standard.
      await admin.unsafe(`create function opengeni_private.organization_large_compute_boxes_v1(
        p_account uuid, p_exclude_lease uuid) returns integer language sql as $$ select 2 $$`);
      await admin.unsafe(`grant execute on function ${routine} to opengeni_app`);
      expect(sizeOf(await acquire(await freshWorkspace()))).toBe("standard");
      expect(fallbacks).toEqual([]);

      // A count that fails admits the standard size and the admission
      // itself goes on.
      await admin.unsafe(`create or replace function opengeni_private.organization_large_compute_boxes_v1(
        p_account uuid, p_exclude_lease uuid) returns integer language plpgsql as $$
        begin raise exception 'count unavailable'; end $$`);
      const failed = await acquire(await freshWorkspace());
      expect(failed.role).toBe("spawner");
      expect(sizeOf(failed)).toBe("standard");
      expect(fallbacks).toEqual(["organization"]);
    } finally {
      await admin.unsafe(`drop function if exists ${routine}`);
      await admin.unsafe(
        "alter function opengeni_private.organization_large_compute_boxes_saved(uuid, uuid) rename to organization_large_compute_boxes_v1",
      );
    }
  }, 60_000);

  test("pricing a warm-billing snapshot for its box size is idempotent and reversible", () => {
    const admitted = {
      mode: "credits",
      rateMicrosPerSecond: 300,
      accountId: "a",
      workspaceId: "w",
    };
    const large = warmBillingForSandboxSize(admitted, { size: "large", warmRateFactor: 2.5 });
    expect(large).toEqual({
      ...admitted,
      rateMicrosPerSecond: 750,
      standardRateMicrosPerSecond: 300,
      warmRateFactor: 2.5,
      sandboxSize: "large",
      sizeRecorded: true,
    });
    // Applying it again never compounds the factor.
    expect(warmBillingForSandboxSize(large, { size: "large", warmRateFactor: 2.5 })).toEqual(large);
    // A standard box (a fallback, or a later box of the same group) restores the admitted rate.
    expect(warmBillingForSandboxSize(large, { size: "standard", warmRateFactor: 1 })).toEqual({
      ...admitted,
      sizeRecorded: true,
    });
    // An older caller that reports no size leaves the snapshot as admitted.
    expect(warmBillingForSandboxSize(admitted, undefined)).toBe(admitted);
    // A bogus factor never lowers the rate.
    expect(
      warmBillingForSandboxSize(admitted, { size: "large", warmRateFactor: 0.5 }),
    ).toMatchObject({ rateMicrosPerSecond: 300 });
  });

  test("usage_only rollback stops an old paid lease's charge and funding fence", async () => {
    if (!available) return;
    const ws = await freshWorkspace();
    await seedBalance(ws.accountId, 100);
    const epoch = await warmGroup(ws, [{ kind: "turn", holderId: "old-turn" }], {
      mode: "credits",
      rateMicrosPerSecond: 10,
    });
    await backdateWarmStart(ws.workspaceId, ws.groupId, 2);
    await seedBalance(ws.accountId, -100);
    const tick = await accrueWarmSeconds(db, {
      ...ws,
      sandboxGroupId: ws.groupId,
      expectedEpoch: epoch,
      billingMode: "usage_only",
      warmRateMicrosPerSecond: 0,
    });
    expect(tick.accrued).toBe(true);
    expect(tick.costMicros).toBe(0);
    expect(await eventCount(ws.workspaceId, "sandbox.warm_cost")).toBe(0);
    expect(
      await heartbeatLeaseHolderStatus(db, {
        ...ws,
        sandboxGroupId: ws.groupId,
        kind: "turn",
        holderId: "old-turn",
        expectedEpoch: epoch,
        leaseTtlMs: 90_000,
        billingMode: "usage_only",
      }),
    ).toMatchObject({ holderAlive: true, leaseExtended: true, fence: null });
    expect(
      (
        await acquireLease(db, {
          computePolicy: "unbounded_test_fixture",
          ...ws,
          sandboxGroupId: ws.groupId,
          kind: "viewer",
          holderId: "new-viewer",
          backend: "modal",
          leaseTtlMs: 90_000,
          warmBilling: { mode: "usage_only", rateMicrosPerSecond: 0 },
        })
      ).role,
    ).toBe("attached");
  }, 60_000);

  test("removing the current rate does not reprice an already admitted paid lease", async () => {
    if (!available) return;
    const ws = await freshWorkspace();
    await seedBalance(ws.accountId, 1_000);
    const epoch = await warmGroup(ws, [{ kind: "turn", holderId: "rate-change" }], {
      mode: "credits",
      rateMicrosPerSecond: 20,
    });
    await backdateWarmStart(ws.workspaceId, ws.groupId, 3);
    const tick = await accrueWarmSeconds(db, {
      ...ws,
      sandboxGroupId: ws.groupId,
      expectedEpoch: epoch,
      billingMode: "credits",
      warmRateMicrosPerSecond: 0,
    });
    expect(tick.accrued).toBe(true);
    expect(tick.costMicros).toBe(tick.seconds * 20);
    expect(await eventCount(ws.workspaceId, "sandbox.warm_cost")).toBe(1);
  }, 60_000);

  test("a provider still running after a failed stop gets a fresh cutoff on re-arm", async () => {
    if (!available) return;
    const ws = await freshWorkspace();
    await seedBalance(ws.accountId, 1_000);
    const epoch = await warmGroup(ws, [{ kind: "viewer", holderId: "first" }], {
      mode: "credits",
      rateMicrosPerSecond: 20,
    });
    await admin`
      update sandbox_leases set resume_state = jsonb_set(resume_state,
        '{opengeniProviderInstanceId}', '"box"'::jsonb)
      where workspace_id = ${ws.workspaceId} and sandbox_group_id = ${ws.groupId}`;
    await releaseLeaseHolder(db, {
      ...ws,
      sandboxGroupId: ws.groupId,
      kind: "viewer",
      holderId: "first",
      idleGraceMs: 0,
    });
    const firstCutoff = await markWarmBillingStopCutoff(db, {
      ...ws,
      sandboxGroupId: ws.groupId,
      expectedEpoch: epoch,
    });
    expect(firstCutoff).toBeInstanceOf(Date);
    expect(
      (
        await acquireLease(db, {
          computePolicy: "unbounded_test_fixture",
          ...ws,
          sandboxGroupId: ws.groupId,
          kind: "viewer",
          holderId: "second",
          backend: "modal",
          warmBilling: { mode: "credits", rateMicrosPerSecond: 20 },
          leaseTtlMs: 90_000,
        })
      ).role,
    ).toBe("rearmed");
    const [rearmed] = await admin<{ state: { opengeniWarmBilling: { stopChargeAt?: string } } }[]>`
      select resume_state as state from sandbox_leases
      where workspace_id = ${ws.workspaceId} and sandbox_group_id = ${ws.groupId}`;
    expect(rearmed?.state.opengeniWarmBilling.stopChargeAt).toBeUndefined();
    await releaseLeaseHolder(db, {
      ...ws,
      sandboxGroupId: ws.groupId,
      kind: "viewer",
      holderId: "second",
      idleGraceMs: 0,
    });
    expect(
      await markWarmBillingStopCutoff(db, {
        ...ws,
        sandboxGroupId: ws.groupId,
        expectedEpoch: epoch,
      }),
    ).toBeInstanceOf(Date);
    expect(
      (await reArmDrainingLease(db, { ...ws, sandboxGroupId: ws.groupId, leaseTtlMs: 90_000 }))
        .rearmed,
    ).toBe(true);
    const [explicit] = await admin<{ state: { opengeniWarmBilling: { stopChargeAt?: string } } }[]>`
      select resume_state as state from sandbox_leases
      where workspace_id = ${ws.workspaceId} and sandbox_group_id = ${ws.groupId}`;
    expect(explicit?.state.opengeniWarmBilling.stopChargeAt).toBeUndefined();
  }, 60_000);

  test("a zero-priced credits lease has a usage cutoff but needs no paid debit to drain cold", async () => {
    if (!available) return;
    const ws = await freshWorkspace();
    const epoch = await warmGroup(ws, [{ kind: "viewer", holderId: "free" }], {
      mode: "credits",
      rateMicrosPerSecond: 0,
    });
    await releaseLeaseHolder(db, {
      ...ws,
      sandboxGroupId: ws.groupId,
      kind: "viewer",
      holderId: "free",
      idleGraceMs: 0,
    });
    expect(
      await markWarmBillingStopCutoff(db, {
        ...ws,
        sandboxGroupId: ws.groupId,
        expectedEpoch: epoch,
      }),
    ).toBeInstanceOf(Date);
    const final = await accrueWarmSeconds(db, {
      ...ws,
      sandboxGroupId: ws.groupId,
      expectedEpoch: epoch,
      billingMode: "credits",
      warmRateMicrosPerSecond: 0,
      finalDrain: true,
    });
    expect(final.costMicros).toBe(0);
    expect(
      (await confirmDrainCold(db, { ...ws, sandboxGroupId: ws.groupId, expectedEpoch: epoch }))
        .wentCold,
    ).toBe(true);
  }, 60_000);

  test("final warm usage stops at provider termination in every non-debit mode", async () => {
    if (!available) return;
    for (const mode of ["usage_only", "shadow", "credits"] as const) {
      const ws = await freshWorkspace();
      const epoch = await warmGroup(ws, [{ kind: "viewer", holderId: mode }], {
        mode,
        rateMicrosPerSecond: mode === "credits" ? 0 : 100,
      });
      await backdateWarmStart(ws.workspaceId, ws.groupId, 10);
      await releaseLeaseHolder(db, {
        ...ws,
        sandboxGroupId: ws.groupId,
        kind: "viewer",
        holderId: mode,
        idleGraceMs: 0,
      });
      expect(
        await markWarmBillingStopCutoff(db, {
          ...ws,
          sandboxGroupId: ws.groupId,
          expectedEpoch: epoch,
        }),
      ).toBeInstanceOf(Date);
      // Simulate a delayed settlement retry after provider stop. Its recorded
      // warm interval must end at the saved cutoff, not the retry's wall clock.
      await admin`
        update sandbox_leases set resume_state = jsonb_set(resume_state,
          '{opengeniWarmBilling,stopChargeAt}', to_jsonb(now() - interval '5 seconds'))
        where workspace_id = ${ws.workspaceId} and sandbox_group_id = ${ws.groupId}`;
      const final = await accrueWarmSeconds(db, {
        ...ws,
        sandboxGroupId: ws.groupId,
        expectedEpoch: epoch,
        warmRateMicrosPerSecond: 100,
        billingMode: mode,
        finalDrain: true,
      });
      expect(final.seconds).toBeGreaterThanOrEqual(4);
      expect(final.seconds).toBeLessThanOrEqual(6);
      expect(await eventCount(ws.workspaceId, "sandbox.warm_cost")).toBe(0);
    }
  }, 60_000);

  test("paid lease extension refuses zero balance without removing its active holder", async () => {
    if (!available) return;
    const ws = await freshWorkspace();
    await seedBalance(ws.accountId, 100);
    const epoch = await warmGroup(ws, [{ kind: "turn", holderId: "t1" }], {
      mode: "credits",
      rateMicrosPerSecond: 10,
    });
    await seedBalance(ws.accountId, -100);
    expect(
      await heartbeatLeaseHolderStatus(db, {
        ...ws,
        sandboxGroupId: ws.groupId,
        kind: "turn",
        holderId: "t1",
        expectedEpoch: epoch - 1,
        leaseTtlMs: 90_000,
        billingMode: "credits",
      }),
    ).toMatchObject({ holderAlive: true, leaseExtended: false, fence: "epoch" });
    expect(
      await heartbeatLeaseHolderStatus(db, {
        ...ws,
        sandboxGroupId: ws.groupId,
        kind: "turn",
        holderId: "t1",
        expectedEpoch: epoch,
        leaseTtlMs: 90_000,
      }),
    ).toMatchObject({ holderAlive: true, leaseExtended: false, fence: "funding" });
    expect(await readLiveness(ws.workspaceId, ws.groupId)).toBe("warm");
    await seedBalance(ws.accountId, 100);
    expect(
      await heartbeatLeaseHolderStatus(db, {
        ...ws,
        sandboxGroupId: ws.groupId,
        kind: "turn",
        holderId: "t1",
        expectedEpoch: epoch,
        leaseTtlMs: 90_000,
      }),
    ).toMatchObject({ holderAlive: true, leaseExtended: true, fence: null });
  }, 60_000);

  test("(1) the FIRST tick includes the interval since warm transition", async () => {
    if (!available) return;
    const ws = await freshWorkspace();
    const epoch = await warmGroup(ws, [{ kind: "turn", holderId: "t1" }]);

    await backdateWarmStart(ws.workspaceId, ws.groupId, 5);
    const first = await accrueWarmSeconds(db, {
      accountId: ws.accountId,
      workspaceId: ws.workspaceId,
      sandboxGroupId: ws.groupId,
      expectedEpoch: epoch,
      warmRateMicrosPerSecond: 0,
    });
    expect(first.accrued).toBe(true);
    expect(first.seconds).toBeGreaterThanOrEqual(5);
    const afterFirst = await readMeterRow(ws.workspaceId, ws.groupId);
    expect(afterFirst?.last_meter_at).not.toBeNull();
    expect(afterFirst?.last_meter_tick).toBe(1);
    expect(await warmSecondsEvents(ws.workspaceId, ws.groupId)).toHaveLength(1);

    // A subsequent tick advances the same stream.
    await backdateMeterCursor(ws.workspaceId, ws.groupId, 5);
    const accrue = await accrueWarmSeconds(db, {
      accountId: ws.accountId,
      workspaceId: ws.workspaceId,
      sandboxGroupId: ws.groupId,
      expectedEpoch: epoch,
      warmRateMicrosPerSecond: 0,
    });
    expect(accrue.accrued).toBe(true);
    expect(accrue.seconds).toBeGreaterThanOrEqual(5);
    expect(accrue.tick).toBe(2);
    const events = await warmSecondsEvents(ws.workspaceId, ws.groupId);
    expect(events).toHaveLength(2);
    const afterAccrue = await readMeterRow(ws.workspaceId, ws.groupId);
    expect(afterAccrue?.last_meter_tick).toBe(2);
  }, 60_000);

  test("(2) IDEMPOTENCY: re-running a tick at the same (group, epoch, tick) does NOT double-charge", async () => {
    if (!available) return;
    const ws = await freshWorkspace();
    const epoch = await warmGroup(ws, [{ kind: "turn", holderId: "t1" }]);
    // Seed + one real accrual at tick 1.
    await accrueWarmSeconds(db, {
      accountId: ws.accountId,
      workspaceId: ws.workspaceId,
      sandboxGroupId: ws.groupId,
      expectedEpoch: epoch,
      warmRateMicrosPerSecond: 0,
    });
    await backdateMeterCursor(ws.workspaceId, ws.groupId, 10);
    const first = await accrueWarmSeconds(db, {
      accountId: ws.accountId,
      workspaceId: ws.workspaceId,
      sandboxGroupId: ws.groupId,
      expectedEpoch: epoch,
      warmRateMicrosPerSecond: 0,
    });
    expect(first.tick).toBe(1);
    const afterFirst = await warmSecondsEvents(ws.workspaceId, ws.groupId);
    expect(afterFirst).toHaveLength(1);

    // Simulate a re-dispatched/overlapping tick that recomputes the SAME tick
    // index (rewind both the cursor AND the tick counter to before the accrual),
    // proving the (group, epoch, tick) idempotency key collapses the re-insert.
    await admin`
      update sandbox_leases set last_meter_tick = 0,
        last_meter_at = now() - interval '10 seconds'
      where workspace_id = ${ws.workspaceId} and sandbox_group_id = ${ws.groupId}`;
    const replay = await accrueWarmSeconds(db, {
      accountId: ws.accountId,
      workspaceId: ws.workspaceId,
      sandboxGroupId: ws.groupId,
      expectedEpoch: epoch,
      warmRateMicrosPerSecond: 0,
    });
    expect(replay.tick).toBe(1); // same tick index as `first`
    const afterReplay = await warmSecondsEvents(ws.workspaceId, ws.groupId);
    // STILL exactly one event for (group, epoch, tick=1) — onConflictDoNothing.
    expect(afterReplay).toHaveLength(1);
    expect(afterReplay[0]!.idempotency_key).toBe(
      `usage:sandbox.warm_seconds:${ws.groupId}:${epoch}:1`,
    );
  }, 60_000);

  test("(3) SHARED-ONCE: 2 viewer sessions on one shared box → EXACTLY ONE warm-seconds stream (not 2x)", async () => {
    if (!available) return;
    const ws = await freshWorkspace();
    // Two distinct sessions (viewer holders) on ONE group — the shared-box case.
    const epoch = await warmGroup(ws, [
      { kind: "viewer", holderId: "session-A" },
      { kind: "viewer", holderId: "session-B" },
    ]);
    // Seed + accrue once at the group key. Even with 2 holders, the meter is keyed
    // on the GROUP, so there is one stream.
    await accrueWarmSeconds(db, {
      accountId: ws.accountId,
      workspaceId: ws.workspaceId,
      sandboxGroupId: ws.groupId,
      expectedEpoch: epoch,
      warmRateMicrosPerSecond: 0,
    });
    await backdateMeterCursor(ws.workspaceId, ws.groupId, 7);
    const accrue = await accrueWarmSeconds(db, {
      accountId: ws.accountId,
      workspaceId: ws.workspaceId,
      sandboxGroupId: ws.groupId,
      expectedEpoch: epoch,
      warmRateMicrosPerSecond: 0,
    });
    expect(accrue.accrued).toBe(true);

    const events = await warmSecondsEvents(ws.workspaceId, ws.groupId);
    expect(events).toHaveLength(1); // ONE stream, not two
    expect(events[0]!.quantity).toBeGreaterThanOrEqual(7);

    // listMeterableWarmLeases returns ONE row for the group (not one per session).
    const meterable = await listMeterableWarmLeases(db);
    const forGroup = meterable.filter((m) => m.sandboxGroupId === ws.groupId);
    expect(forGroup).toHaveLength(1);
  }, 60_000);

  test("(4) EPOCH FENCE: a stale-epoch tick is a no-op (no accrual, cursor untouched)", async () => {
    if (!available) return;
    const ws = await freshWorkspace();
    const epoch = await warmGroup(ws, [{ kind: "turn", holderId: "t1" }]);
    await accrueWarmSeconds(db, {
      accountId: ws.accountId,
      workspaceId: ws.workspaceId,
      sandboxGroupId: ws.groupId,
      expectedEpoch: epoch,
      warmRateMicrosPerSecond: 0,
    });
    await backdateMeterCursor(ws.workspaceId, ws.groupId, 5);
    const before = await readMeterRow(ws.workspaceId, ws.groupId);

    // A tick at a STALE epoch (epoch - 1) must no-op: wrong fence token.
    const stale = await accrueWarmSeconds(db, {
      accountId: ws.accountId,
      workspaceId: ws.workspaceId,
      sandboxGroupId: ws.groupId,
      expectedEpoch: epoch - 1,
      warmRateMicrosPerSecond: 0,
    });
    expect(stale.accrued).toBe(false);
    expect(await warmSecondsEvents(ws.workspaceId, ws.groupId)).toHaveLength(0);
    const after = await readMeterRow(ws.workspaceId, ws.groupId);
    expect(after?.last_meter_tick).toBe(before?.last_meter_tick); // cursor untouched
  }, 60_000);

  test("(4b) a re-warmed box never charges the cold gap since the previous epoch's last tick", async () => {
    if (!available) return;
    // Staging, 2026-09-09..09-23: every re-warm's first tick charged from the
    // previous epoch's meter cursor, i.e. the whole cold interval (hours to
    // days per box, ~1,950 inflated box-hours against Modal's own inventory).
    const ws = await freshWorkspace();
    const firstEpoch = await warmGroup(ws, [{ kind: "viewer", holderId: "v1" }]);
    await backdateWarmStart(ws.workspaceId, ws.groupId, 5);
    const firstTick = await accrueWarmSeconds(db, {
      accountId: ws.accountId,
      workspaceId: ws.workspaceId,
      sandboxGroupId: ws.groupId,
      expectedEpoch: firstEpoch,
      warmRateMicrosPerSecond: 0,
    });
    expect(firstTick.accrued).toBe(true);

    // Drain the box to cold through the real provider-stop path.
    await releaseLeaseHolder(db, {
      ...ws,
      sandboxGroupId: ws.groupId,
      kind: "viewer",
      holderId: "v1",
      idleGraceMs: 0,
    });
    expect(
      await markWarmBillingStopCutoff(db, {
        ...ws,
        sandboxGroupId: ws.groupId,
        expectedEpoch: firstEpoch,
      }),
    ).toBeInstanceOf(Date);
    await accrueWarmSeconds(db, {
      accountId: ws.accountId,
      workspaceId: ws.workspaceId,
      sandboxGroupId: ws.groupId,
      expectedEpoch: firstEpoch,
      warmRateMicrosPerSecond: 0,
      finalDrain: true,
    });
    expect(
      await confirmDrainCold(db, {
        accountId: ws.accountId,
        workspaceId: ws.workspaceId,
        sandboxGroupId: ws.groupId,
        expectedEpoch: firstEpoch,
        providerStopped: true,
      }),
    ).toEqual({ wentCold: true });
    const meteredBeforeGap = (await warmSecondsEvents(ws.workspaceId, ws.groupId)).reduce(
      (sum, event) => sum + event.quantity,
      0,
    );

    // The box then stays cold for six hours: the cursor still names the old
    // epoch's last metered instant.
    const coldGapSeconds = 6 * 3600;
    await admin`
      update sandbox_leases set last_meter_at = last_meter_at - (${String(coldGapSeconds)} || ' seconds')::interval
      where workspace_id = ${ws.workspaceId} and sandbox_group_id = ${ws.groupId}`;

    // Re-warm a new box on the same group through the real cold->warming->warm path.
    await acquireLease(db, {
      computePolicy: "unbounded_test_fixture",
      accountId: ws.accountId,
      workspaceId: ws.workspaceId,
      sandboxGroupId: ws.groupId,
      kind: "turn",
      holderId: "t2",
      backend: "modal",
      leaseTtlMs: 90_000,
    });
    const [{ lease_epoch: warmingEpoch } = { lease_epoch: -1 }] = await admin<
      { lease_epoch: number }[]
    >`select lease_epoch from sandbox_leases
      where workspace_id = ${ws.workspaceId} and sandbox_group_id = ${ws.groupId}`;
    const rewarmed = await commitWarmingToWarm(db, {
      accountId: ws.accountId,
      workspaceId: ws.workspaceId,
      sandboxGroupId: ws.groupId,
      expectedEpoch: Number(warmingEpoch),
      instanceId: "box-2",
      leaseTtlMs: 90_000,
    });
    expect(rewarmed.committed).toBe(true);
    const secondEpoch = rewarmed.lease!.leaseEpoch;
    expect(secondEpoch).toBeGreaterThan(firstEpoch);
    await backdateWarmStart(ws.workspaceId, ws.groupId, 5);

    const rewarmTick = await accrueWarmSeconds(db, {
      accountId: ws.accountId,
      workspaceId: ws.workspaceId,
      sandboxGroupId: ws.groupId,
      expectedEpoch: secondEpoch,
      warmRateMicrosPerSecond: 0,
    });
    expect(rewarmTick.accrued).toBe(true);
    // Only the new box's warm time since its transition, never the cold gap.
    expect(rewarmTick.seconds).toBeGreaterThanOrEqual(5);
    expect(rewarmTick.seconds).toBeLessThan(60);
    const events = await warmSecondsEvents(ws.workspaceId, ws.groupId);
    const meteredTotal = events.reduce((sum, event) => sum + event.quantity, 0);
    expect(meteredTotal - meteredBeforeGap).toBe(rewarmTick.seconds);
  }, 60_000);

  test("(5) the meter cursor advances one tick per accrual (monotonic last_meter_tick)", async () => {
    if (!available) return;
    const ws = await freshWorkspace();
    const epoch = await warmGroup(ws, [{ kind: "turn", holderId: "t1" }]);
    await accrueWarmSeconds(db, {
      accountId: ws.accountId,
      workspaceId: ws.workspaceId,
      sandboxGroupId: ws.groupId,
      expectedEpoch: epoch,
      warmRateMicrosPerSecond: 0,
    });
    for (let i = 1; i <= 3; i++) {
      await backdateMeterCursor(ws.workspaceId, ws.groupId, 3);
      const r = await accrueWarmSeconds(db, {
        accountId: ws.accountId,
        workspaceId: ws.workspaceId,
        sandboxGroupId: ws.groupId,
        expectedEpoch: epoch,
        warmRateMicrosPerSecond: 0,
      });
      expect(r.tick).toBe(i);
    }
    const row = await readMeterRow(ws.workspaceId, ws.groupId);
    expect(row?.last_meter_tick).toBe(3);
    // Three distinct warm-seconds events at ticks 1..3.
    expect(await warmSecondsEvents(ws.workspaceId, ws.groupId)).toHaveLength(3);
  }, 60_000);

  test("(6) zero balance cannot drain any already active holder", async () => {
    if (!available) return;
    const ws = await freshWorkspace();
    // Box V: viewer-only (turn_holders=0) — eligible for force-drain.
    const viewerOnly = { ...ws, groupId: crypto.randomUUID() };
    await warmGroup(viewerOnly, [{ kind: "viewer", holderId: "v1" }]);
    const groups = await Promise.all(
      (["turn", "direct", "interaction"] as const).map(async (kind) => {
        const group = { ...ws, groupId: crypto.randomUUID() };
        await warmGroup(group, [{ kind, holderId: kind }]);
        return group;
      }),
    );

    expect(await readLiveness(ws.workspaceId, viewerOnly.groupId)).toBe("warm");
    for (const group of groups)
      expect(await readLiveness(ws.workspaceId, group.groupId)).toBe("warm");

    // Balance is a NEW paid admission boundary, never a running-holder drain.
    const result = await forceDrainOverLimitViewerOnlyBoxes(db, {
      workspaceId: ws.workspaceId,
      enforceBalance: true,
      maxWarmSecondsPerWorkspace: 0,
      idleGraceMs: 0,
    });
    expect(result).toEqual({ overLimit: false, reason: null, drained: [] });
    expect(await readLiveness(ws.workspaceId, viewerOnly.groupId)).toBe("warm");
    for (const group of groups)
      expect(await readLiveness(ws.workspaceId, group.groupId)).toBe("warm");
  }, 60_000);

  test("(6b) warm cap fences new viewers but preserves an active viewer", async () => {
    if (!available) return;
    const ws = await freshWorkspace();
    const viewerOnly = { ...ws, groupId: crypto.randomUUID() };
    const epoch = await warmGroup(viewerOnly, [{ kind: "viewer", holderId: "v1" }]);
    // Accrue >= 10 warm-seconds so the cap (5) is exceeded.
    await accrueWarmSeconds(db, {
      accountId: ws.accountId,
      workspaceId: ws.workspaceId,
      sandboxGroupId: viewerOnly.groupId,
      expectedEpoch: epoch,
      warmRateMicrosPerSecond: 0,
    });
    await backdateMeterCursor(ws.workspaceId, viewerOnly.groupId, 12);
    await accrueWarmSeconds(db, {
      accountId: ws.accountId,
      workspaceId: ws.workspaceId,
      sandboxGroupId: viewerOnly.groupId,
      expectedEpoch: epoch,
      warmRateMicrosPerSecond: 0,
    });

    // Balance enforcement OFF; cap closes new admission but cannot drop v1.
    const result = await forceDrainOverLimitViewerOnlyBoxes(db, {
      workspaceId: ws.workspaceId,
      enforceBalance: false,
      maxWarmSecondsPerWorkspace: 5,
      idleGraceMs: 0,
    });
    expect(result.overLimit).toBe(true);
    expect(result.reason).toBe("warm_cap");
    expect(result.drained).toHaveLength(0);
    expect(await readLiveness(ws.workspaceId, viewerOnly.groupId)).toBe("warm");
  }, 60_000);

  test("(6c) a durable warm-cap gate blocks new viewers until fresh cap evaluation clears it", async () => {
    if (!available) return;
    const ws = await freshWorkspace();
    await warmGroup(ws, [{ kind: "viewer", holderId: "v1" }]);
    await admin`insert into usage_events (account_id, workspace_id, event_type, quantity, unit, idempotency_key, occurred_at)
      values (${ws.accountId}, ${ws.workspaceId}, 'sandbox.warm_seconds', 10, 'seconds', ${crypto.randomUUID()}, now())`;

    const drained = await forceDrainOverLimitViewerOnlyBoxes(db, {
      workspaceId: ws.workspaceId,
      enforceBalance: false,
      maxWarmSecondsPerWorkspace: 5,
      idleGraceMs: 60_000,
    });
    expect(drained.reason).toBe("warm_cap");
    expect(await readViewerForceDrain(ws.workspaceId)).toMatchObject({
      reason: "warm_cap",
      requested_at: expect.any(Date),
    });
    expect(await listSandboxViewerForceDrainWorkspaceIds(db)).toContain(ws.workspaceId);

    const acquireViewer = (holderId: string) =>
      acquireLease(db, {
        computePolicy: "unbounded_test_fixture",
        accountId: ws.accountId,
        workspaceId: ws.workspaceId,
        sandboxGroupId: ws.groupId,
        kind: "viewer",
        holderId,
        backend: "modal",
        leaseTtlMs: 90_000,
      });

    let drainingError: unknown;
    try {
      await acquireViewer("v2");
    } catch (error) {
      drainingError = error;
    }
    expect(drainingError).toBeInstanceOf(SandboxViewerAdmissionBlockedError);
    expect((drainingError as SandboxViewerAdmissionBlockedError).reason).toBe("warm_cap");
    expect(await readLiveness(ws.workspaceId, ws.groupId)).toBe("warm");

    // The existing holder and its box remain intact.
    // The existing viewer stays protected even while new viewers are fenced.

    // A cap-window reset is evaluated explicitly; no balance top-up is needed.
    await admin`delete from usage_events where workspace_id = ${ws.workspaceId} and event_type = 'sandbox.warm_seconds'`;
    expect(
      await forceDrainOverLimitViewerOnlyBoxes(db, {
        workspaceId: ws.workspaceId,
        enforceBalance: false,
        maxWarmSecondsPerWorkspace: 5,
        idleGraceMs: 60_000,
      }),
    ).toEqual({ overLimit: false, reason: null, drained: [] });
    expect(await readViewerForceDrain(ws.workspaceId)).toMatchObject({
      reason: null,
      requested_at: null,
    });
    expect(await listSandboxViewerForceDrainWorkspaceIds(db)).not.toContain(ws.workspaceId);
    expect((await acquireViewer("v4")).role).toBe("attached");
  }, 60_000);

  test("(6d) viewers alone keep at most the configured number of boxes warm per workspace", async () => {
    if (!available) return;
    const ws = await freshWorkspace();
    const groupA = crypto.randomUUID();
    const groupB = crypto.randomUUID();
    const groupC = crypto.randomUUID();
    const groupT = crypto.randomUUID();
    const viewer = (sandboxGroupId: string, holderId: string) =>
      acquireLease(db, {
        computePolicy: "unbounded_test_fixture",
        accountId: ws.accountId,
        workspaceId: ws.workspaceId,
        sandboxGroupId,
        kind: "viewer",
        holderId,
        backend: "modal",
        leaseTtlMs: 90_000,
        viewerOnlyBoxLimit: 2,
      });
    const refusal = async (attempt: Promise<unknown>) => {
      try {
        await attempt;
      } catch (error) {
        return error;
      }
      return null;
    };

    // Two viewer-only boxes fit; one warming, one warm.
    expect((await viewer(groupA, "a1")).role).toBe("spawner");
    await warmGroup({ ...ws, groupId: groupB }, [{ kind: "viewer", holderId: "b1" }]);

    // A third task-less box is refused before any provider work; the refusal
    // rolls back the whole admission, so not even a cold lease row remains.
    const refused = await refusal(viewer(groupC, "c1"));
    expect(refused).toBeInstanceOf(SandboxViewerBoxLimitError);
    expect((refused as SandboxViewerBoxLimitError).limit).toBe(2);
    expect(await readLiveness(ws.workspaceId, groupC)).toBeUndefined();

    // Joining a box a viewer already keeps warm adds no compute, and an exact
    // holder replay is never refused.
    expect((await viewer(groupB, "b2")).role).toBe("attached");
    expect((await viewer(groupB, "b1")).role).toBe("attached");

    // A box a turn holds never counts and is never refused.
    await warmGroup({ ...ws, groupId: groupT }, [{ kind: "turn", holderId: "t1" }]);
    expect((await viewer(groupT, "tv")).role).toBe("attached");

    // Once a viewer-only box drains, its slot is free again.
    for (const holderId of ["b1", "b2"]) {
      await releaseLeaseHolder(db, {
        accountId: ws.accountId,
        workspaceId: ws.workspaceId,
        sandboxGroupId: groupB,
        kind: "viewer",
        holderId,
        idleGraceMs: 60_000,
      });
    }
    expect(await readLiveness(ws.workspaceId, groupB)).toBe("draining");
    expect((await viewer(groupC, "c1")).role).toBe("spawner");

    // Without a limit, admission is unchanged.
    const unlimited = await acquireLease(db, {
      computePolicy: "unbounded_test_fixture",
      accountId: ws.accountId,
      workspaceId: ws.workspaceId,
      sandboxGroupId: crypto.randomUUID(),
      kind: "viewer",
      holderId: "free",
      backend: "modal",
      leaseTtlMs: 90_000,
    });
    expect(unlimited.role).toBe("spawner");
  }, 60_000);

  test("(6f) plan tiers: paid plans by status, restricted Free and plan-less organizations", async () => {
    if (!available) return;
    const tierOf = async (accountId: string, workspaceId: string) =>
      withRlsContext(db, { accountId, workspaceId }, (scoped) =>
        resolveSandboxPlanTier(scoped, accountId),
      );
    const ws = await freshWorkspace();
    expect(await tierOf(ws.accountId, ws.workspaceId)).toBe("none");
    await admin`insert into promotion_decisions (account_id, decision, revision, actor)
      values (${ws.accountId}, 'held', 1, 'test')`;
    // A held decision restricts only while promotion enforcement is on.
    await setPromotionEnforcement(false);
    expect(await tierOf(ws.accountId, ws.workspaceId)).toBe("none");
    await setPromotionEnforcement(true);
    expect(await tierOf(ws.accountId, ws.workspaceId)).toBe("restricted");
    await admin`insert into organization_plans (account_id, plan_key, status)
      values (${ws.accountId}, 'free', 'active')`;
    expect(await tierOf(ws.accountId, ws.workspaceId)).toBe("restricted");
    await admin`update promotion_decisions set decision = 'eligible' where account_id = ${ws.accountId}`;
    expect(await tierOf(ws.accountId, ws.workspaceId)).toBe("free");
    await admin`update organization_plans set plan_key = 'pro', status = 'past_due' where account_id = ${ws.accountId}`;
    expect(await tierOf(ws.accountId, ws.workspaceId)).toBe("pro");
    await admin`update organization_plans set status = 'canceled' where account_id = ${ws.accountId}`;
    expect(await tierOf(ws.accountId, ws.workspaceId)).toBe("free");
    // A paying organization is never restricted by a promotional-credit decision.
    await admin`update organization_plans set plan_key = 'max', status = 'active' where account_id = ${ws.accountId}`;
    await admin`update promotion_decisions set decision = 'denied' where account_id = ${ws.accountId}`;
    expect(await tierOf(ws.accountId, ws.workspaceId)).toBe("max");
  }, 60_000);

  test("(6g) a restricted organization gets no box of any kind, even before the count definer is granted", async () => {
    if (!available) return;
    const ws = await freshWorkspace();
    await admin`insert into organization_plans (account_id, plan_key, status)
      values (${ws.accountId}, 'free', 'active')`;
    await admin`insert into promotion_decisions (account_id, decision, revision, actor)
      values (${ws.accountId}, 'denied', 1, 'test')`;
    await setPromotionEnforcement(true);
    let refused: unknown;
    try {
      await acquireLease(db, {
        accountId: ws.accountId,
        workspaceId: ws.workspaceId,
        sandboxGroupId: ws.groupId,
        kind: "viewer",
        holderId: "v1",
        viewerSubjectId: "user:denied",
        backend: "modal",
        leaseTtlMs: 90_000,
        computePolicy: {
          planLimits: DEFAULT_SANDBOX_PLAN_LIMITS,
          subscriptionPlansEnabled: true,
          fleetLimits: {},
        },
      });
    } catch (error) {
      refused = error;
    }
    expect(refused).toBeInstanceOf(SandboxOrganizationBoxLimitError);
    expect((refused as SandboxOrganizationBoxLimitError).reason).toBe("closed");
    // Nor does agent work in the same organization start one: the turn fails
    // with the same message instead of waiting for a slot.
    let turnRefused: unknown;
    try {
      await acquireLease(db, {
        accountId: ws.accountId,
        workspaceId: ws.workspaceId,
        sandboxGroupId: ws.groupId,
        kind: "turn",
        holderId: "t1",
        backend: "modal",
        leaseTtlMs: 90_000,
        computePolicy: {
          planLimits: DEFAULT_SANDBOX_PLAN_LIMITS,
          subscriptionPlansEnabled: true,
          fleetLimits: {},
        },
      });
    } catch (error) {
      turnRefused = error;
    }
    expect(turnRefused).toBeInstanceOf(SandboxOrganizationBoxLimitError);
    expect((turnRefused as SandboxOrganizationBoxLimitError).reason).toBe("closed");
  }, 60_000);

  test("(6j) a restricted organization's viewer is refused whatever credential keeps it alive", async () => {
    if (!available) return;
    const ws = await freshWorkspace();
    await admin`insert into organization_plans (account_id, plan_key, status)
      values (${ws.accountId}, 'free', 'active')`;
    await admin`insert into promotion_decisions (account_id, decision, revision, actor)
      values (${ws.accountId}, 'held', 1, 'test')`;
    await setPromotionEnforcement(true);
    // A browser session and a personal API key name the person; a workspace
    // or organization API key names the key, or nobody. The tier belongs to
    // the organization, so each is refused the same way: it allows no box.
    for (const viewerSubjectId of ["user:held", "api_key:held-key", undefined]) {
      let refused: unknown;
      try {
        await acquireLease(db, {
          accountId: ws.accountId,
          workspaceId: ws.workspaceId,
          sandboxGroupId: crypto.randomUUID(),
          kind: "viewer",
          holderId: `v-${viewerSubjectId ?? "none"}`,
          ...(viewerSubjectId ? { viewerSubjectId } : {}),
          backend: "modal",
          leaseTtlMs: 90_000,
          computePolicy: {
            planLimits: DEFAULT_SANDBOX_PLAN_LIMITS,
            subscriptionPlansEnabled: true,
            fleetLimits: {},
          },
        });
      } catch (error) {
        refused = error;
      }
      expect(refused).toBeInstanceOf(SandboxOrganizationBoxLimitError);
    }
  }, 60_000);

  test("(6k) a young Free self-serve organization is on the new tier until it ages out", async () => {
    if (!available) return;
    const tierOf = async (
      accountId: string,
      workspaceId: string,
      limits = DEFAULT_SANDBOX_PLAN_LIMITS,
    ) =>
      withRlsContext(db, { accountId, workspaceId }, (scoped) =>
        resolveSandboxPlanTier(scoped, accountId, limits),
      );
    const ws = await freshWorkspace();
    await admin`insert into organization_plans (account_id, plan_key, status)
      values (${ws.accountId}, 'free', 'active')`;
    expect(await tierOf(ws.accountId, ws.workspaceId)).toBe("new");
    // Without the plan-limit table, or with a `new` tier that sets no age, it is Free.
    expect(
      await withRlsContext(db, ws, (scoped) => resolveSandboxPlanTier(scoped, ws.accountId)),
    ).toBe("free");
    expect(await tierOf(ws.accountId, ws.workspaceId, { free: {}, new: {} })).toBe("free");

    // One viewer-only box, whatever credential keeps it alive.
    const viewer = (holderId: string, viewerSubjectId?: string) =>
      acquireLease(db, {
        accountId: ws.accountId,
        workspaceId: ws.workspaceId,
        sandboxGroupId: crypto.randomUUID(),
        kind: "viewer",
        holderId,
        ...(viewerSubjectId ? { viewerSubjectId } : {}),
        backend: "modal",
        leaseTtlMs: 90_000,
        computePolicy: {
          planLimits: DEFAULT_SANDBOX_PLAN_LIMITS,
          subscriptionPlansEnabled: true,
          fleetLimits: {},
        },
      });
    await grantOrganizationCounts();
    expect((await viewer("first", "user:new-owner")).role).toBe("spawner");
    await expect(viewer("second")).rejects.toBeInstanceOf(SandboxViewerBoxLimitError);

    // A held decision still restricts a young organization.
    await admin`insert into promotion_decisions (account_id, decision, revision, actor)
      values (${ws.accountId}, 'held', 1, 'test')`;
    await setPromotionEnforcement(true);
    expect(await tierOf(ws.accountId, ws.workspaceId)).toBe("restricted");
    await admin`delete from promotion_decisions where account_id = ${ws.accountId}`;

    // Paid and older organizations are not new.
    await admin`update managed_accounts set created_at = now() - interval '4 days'
      where id = ${ws.accountId}`;
    expect(await tierOf(ws.accountId, ws.workspaceId)).toBe("free");
    const paid = await freshWorkspace();
    await admin`insert into organization_plans (account_id, plan_key, status)
      values (${paid.accountId}, 'pro', 'active')`;
    expect(await tierOf(paid.accountId, paid.workspaceId)).toBe("pro");

    // A young organization a host provisioned stays embedded.
    const embedded = await freshWorkspace();
    await admin`update managed_accounts set external_source = 'opengeni-sdk:young'
      where id = ${embedded.accountId}`;
    expect(await tierOf(embedded.accountId, embedded.workspaceId)).toBe("embedded");
  }, 60_000);

  test("(6h) organization and member viewer limits count every workspace of the organization", async () => {
    if (!available) return;
    await grantOrganizationCounts();
    const ws1 = await freshWorkspace();
    const ws2 = await workspaceOf(ws1.accountId);
    await admin`insert into organization_plans (account_id, plan_key, status)
      values (${ws1.accountId}, 'free', 'active')`;
    const limits = { free: { viewerOnlyBoxesPerOrganization: 2, viewerOnlyBoxesPerMember: 1 } };
    const viewer = (
      workspaceId: string,
      sandboxGroupId: string,
      subject: string,
      holderId: string,
    ) =>
      acquireLease(db, {
        accountId: ws1.accountId,
        workspaceId,
        sandboxGroupId,
        kind: "viewer",
        holderId,
        viewerSubjectId: subject,
        backend: "modal",
        leaseTtlMs: 90_000,
        computePolicy: { planLimits: limits, subscriptionPlansEnabled: true, fleetLimits: {} },
      });
    const refusal = async (attempt: Promise<unknown>) => {
      try {
        await attempt;
      } catch (error) {
        return error as SandboxViewerBoxLimitError;
      }
      throw new Error("expected a refusal");
    };
    const groupA = crypto.randomUUID();
    const groupB = crypto.randomUUID();
    const groupC = crypto.randomUUID();

    expect((await viewer(ws1.workspaceId, groupA, "user:one", "a1")).role).toBe("spawner");
    // The same person cannot add a second task-less box in another workspace.
    const member = await refusal(viewer(ws2.workspaceId, groupB, "user:one", "b1"));
    expect(member).toBeInstanceOf(SandboxViewerBoxLimitError);
    expect([member.scope, member.limit]).toEqual(["member", 1]);
    // A colleague can, up to the organization's limit across workspaces.
    expect((await viewer(ws2.workspaceId, groupB, "user:two", "b2")).role).toBe("spawner");
    const organization = await refusal(viewer(ws1.workspaceId, groupC, "user:three", "c3"));
    expect([organization.scope, organization.limit]).toEqual(["organization", 2]);
    // Joining a box someone already keeps warm is always admitted.
    expect((await viewer(ws1.workspaceId, groupA, "user:three", "a3")).role).toBe("attached");
    // Another organization is unaffected.
    const other = await freshWorkspace();
    const otherViewer = await acquireLease(db, {
      accountId: other.accountId,
      workspaceId: other.workspaceId,
      sandboxGroupId: other.groupId,
      kind: "viewer",
      holderId: "o1",
      viewerSubjectId: "user:one",
      backend: "modal",
      leaseTtlMs: 90_000,
      computePolicy: { planLimits: limits, subscriptionPlansEnabled: true, fleetLimits: {} },
    });
    expect(otherViewer.role).toBe("spawner");
  }, 60_000);

  test("(6i) a new box beyond the organization's running-box limit parks a turn and refuses other holders", async () => {
    if (!available) return;
    await grantOrganizationCounts();
    const ws1 = await freshWorkspace();
    const ws2 = await workspaceOf(ws1.accountId);
    await admin`insert into organization_plans (account_id, plan_key, status)
      values (${ws1.accountId}, 'pro', 'active')`;
    const limits = { pro: { runningBoxesPerOrganization: 1 } };
    const acquire = (
      workspaceId: string,
      sandboxGroupId: string,
      kind: "turn" | "viewer" | "direct",
      holderId: string,
      backend = "modal",
    ) =>
      acquireLease(db, {
        accountId: ws1.accountId,
        workspaceId,
        sandboxGroupId,
        kind,
        holderId,
        backend,
        leaseTtlMs: 90_000,
        computePolicy: { planLimits: limits, subscriptionPlansEnabled: true, fleetLimits: {} },
      });

    // The first box (a turn's, in workspace 1) fits.
    const groupA = crypto.randomUUID();
    expect((await acquire(ws1.workspaceId, groupA, "turn", "t1")).role).toBe("spawner");

    // A turn electing a second box in another workspace parks instead of
    // creating one: no holder, no warming transition.
    const groupB = crypto.randomUUID();
    const parked = await acquire(ws2.workspaceId, groupB, "turn", "t2");
    expect(parked).toMatchObject({
      role: "fenced",
      reason: "organization_sandbox_capacity",
      organizationBoxLimit: 1,
    });
    expect(await readLiveness(ws2.workspaceId, groupB)).toBe("cold");

    // Holders that cannot wait are refused outright.
    for (const kind of ["viewer", "direct"] as const) {
      let refused: unknown;
      try {
        await acquire(ws2.workspaceId, groupB, kind, `${kind}-1`);
      } catch (error) {
        refused = error;
      }
      expect(refused).toBeInstanceOf(SandboxOrganizationBoxLimitError);
      expect((refused as SandboxOrganizationBoxLimitError).limit).toBe(1);
    }

    // Joining the box that already runs adds none and is admitted.
    expect((await acquire(ws1.workspaceId, groupA, "viewer", "joins")).role).toBe("attached");
    // A Connected Machine is the user's own computer and never counts.
    expect(
      (await acquire(ws2.workspaceId, crypto.randomUUID(), "turn", "machine", "selfhosted")).role,
    ).toBe("spawner");

    // Once the running box drains cold, the parked turn's retry elects its box.
    await admin`update sandbox_leases set liveness = 'cold', refcount = 0, turn_holders = 0,
      viewer_holders = 0 where workspace_id = ${ws1.workspaceId} and sandbox_group_id = ${groupA}`;
    await admin`delete from sandbox_lease_holders where workspace_id = ${ws1.workspaceId}`;
    expect((await acquire(ws2.workspaceId, groupB, "turn", "t2")).role).toBe("spawner");
  }, 60_000);

  test("(6e) an exhausted warm allowance detaches viewers from task-less boxes, never from a running turn", async () => {
    if (!available) return;
    const ws = await freshWorkspace();
    const viewerOnly = { ...ws, groupId: crypto.randomUUID() };
    const turnHeld = { ...ws, groupId: crypto.randomUUID() };
    const viewerEpoch = await warmGroup(viewerOnly, [{ kind: "viewer", holderId: "v1" }]);
    const turnEpoch = await warmGroup(turnHeld, [
      { kind: "turn", holderId: "t1" },
      { kind: "viewer", holderId: "v2" },
    ]);
    const heartbeat = (groupId: string, holderId: string, expectedEpoch: number) =>
      heartbeatLeaseHolderStatus(db, {
        accountId: ws.accountId,
        workspaceId: ws.workspaceId,
        sandboxGroupId: groupId,
        kind: "viewer",
        holderId,
        leaseTtlMs: 90_000,
        expectedEpoch,
      });

    // Before the allowance is exhausted both viewers renew normally.
    expect((await heartbeat(viewerOnly.groupId, "v1", viewerEpoch)).leaseExtended).toBe(true);

    await admin`insert into usage_events (account_id, workspace_id, event_type, quantity, unit, idempotency_key, occurred_at)
      values (${ws.accountId}, ${ws.workspaceId}, 'sandbox.warm_seconds', 10, 'seconds', ${crypto.randomUUID()}, now())`;
    const gate = await forceDrainOverLimitViewerOnlyBoxes(db, {
      workspaceId: ws.workspaceId,
      enforceBalance: false,
      maxWarmSecondsPerWorkspace: 5,
      idleGraceMs: 60_000,
    });
    expect(gate.reason).toBe("warm_cap");

    expect(await heartbeat(viewerOnly.groupId, "v1", viewerEpoch)).toEqual({
      holderAlive: true,
      leaseExtended: false,
      fence: "viewer_allowance_exhausted",
    });
    expect(await heartbeat(turnHeld.groupId, "v2", turnEpoch)).toEqual({
      holderAlive: true,
      leaseExtended: true,
      fence: null,
      renewed: expect.objectContaining({ liveness: "warm", leaseEpoch: turnEpoch }),
    });
  }, 60_000);

  test("(7) credits settles the full signed warm cost, idempotently, below zero", async () => {
    if (!available) return;
    const ws = await freshWorkspace();
    await seedBalance(ws.accountId, 100);
    const epoch = await warmGroup(ws, [{ kind: "turn", holderId: "t1" }], {
      mode: "credits",
      rateMicrosPerSecond: 100,
    });
    await backdateWarmStart(ws.workspaceId, ws.groupId, 4);
    const accrue = await accrueWarmSeconds(db, {
      accountId: ws.accountId,
      workspaceId: ws.workspaceId,
      sandboxGroupId: ws.groupId,
      expectedEpoch: epoch,
      warmRateMicrosPerSecond: 100,
      billingMode: "credits",
    });
    expect(accrue.accrued).toBe(true);
    expect(accrue.costMicros).toBe(accrue.seconds * 100);
    // Both meters recorded; they are orthogonal event types.
    expect(await eventCount(ws.workspaceId, "sandbox.warm_seconds")).toBe(1);
    expect(await eventCount(ws.workspaceId, "sandbox.warm_cost")).toBe(1);
    // The credit balance is debited by the actual warm-cost.
    const [bal] = await admin<{ b: number }[]>`
      select coalesce(sum(amount_micros), 0)::bigint as b from credit_ledger_entries where account_id = ${ws.accountId}`;
    expect(Number(bal!.b)).toBe(100 - accrue.costMicros);
    expect(Number(bal!.b)).toBeLessThan(0);

    // IDEMPOTENT DEBIT: a re-fire at the same (group, epoch, tick) does NOT
    // double-debit (rewind the cursor + tick to replay the same tick index).
    await admin`
      update sandbox_leases set last_meter_tick = 0, last_meter_at = now() - interval '4 seconds'
      where workspace_id = ${ws.workspaceId} and sandbox_group_id = ${ws.groupId}`;
    const replay = await accrueWarmSeconds(db, {
      accountId: ws.accountId,
      workspaceId: ws.workspaceId,
      sandboxGroupId: ws.groupId,
      expectedEpoch: epoch,
      warmRateMicrosPerSecond: 100,
      billingMode: "credits",
    });
    expect(replay.tick).toBe(1);
    const [bal2] = await admin<{ b: number }[]>`
      select coalesce(sum(amount_micros), 0)::bigint as b from credit_ledger_entries where account_id = ${ws.accountId}`;
    expect(Number(bal2!.b)).toBe(100 - accrue.costMicros); // unchanged — no double-debit
  }, 60_000);

  test("a conflicting debit key rolls back the usage rows and cursor, leaving the tick retryable", async () => {
    if (!available) return;
    const ws = await freshWorkspace();
    await seedBalance(ws.accountId, 1);
    const epoch = await warmGroup(ws, [{ kind: "turn", holderId: "t1" }], {
      mode: "credits",
      rateMicrosPerSecond: 100,
    });
    await backdateWarmStart(ws.workspaceId, ws.groupId, 4);
    const key = `debit:sandbox.warm_cost:${ws.groupId}:${epoch}:1`;
    await admin`
      insert into credit_ledger_entries (account_id, type, amount_micros, idempotency_key)
      values (${ws.accountId}, 'grant', 1, ${key})`;

    const tick = () =>
      accrueWarmSeconds(db, {
        accountId: ws.accountId,
        workspaceId: ws.workspaceId,
        sandboxGroupId: ws.groupId,
        expectedEpoch: epoch,
        warmRateMicrosPerSecond: 100,
        billingMode: "credits",
      });
    await expect(tick()).rejects.toThrow("idempotency key conflicts");
    expect(await warmSecondsEvents(ws.workspaceId, ws.groupId)).toHaveLength(0);
    expect(await eventCount(ws.workspaceId, "sandbox.warm_cost")).toBe(0);
    expect((await readMeterRow(ws.workspaceId, ws.groupId))?.last_meter_tick).toBe(0);
    await admin`delete from credit_ledger_entries where account_id = ${ws.accountId}
                and idempotency_key = ${key}`;
    expect((await tick()).accrued).toBe(true);
    expect(await eventCount(ws.workspaceId, "sandbox.warm_cost")).toBe(1);
  }, 60_000);

  test("usage_only ignores a configured rate; shadow records an estimate but never debits", async () => {
    if (!available) return;
    const ws = await freshWorkspace();
    const epoch = await warmGroup(ws, [{ kind: "turn", holderId: "t1" }]);
    await backdateWarmStart(ws.workspaceId, ws.groupId, 5);
    const usage = await accrueWarmSeconds(db, {
      ...ws,
      sandboxGroupId: ws.groupId,
      expectedEpoch: epoch,
      warmRateMicrosPerSecond: 100,
      billingMode: "usage_only",
    });
    expect(usage.costMicros).toBe(0);
    expect(await eventCount(ws.workspaceId, "sandbox.warm_cost")).toBe(0);
    await backdateMeterCursor(ws.workspaceId, ws.groupId, 4);
    const shadow = await accrueWarmSeconds(db, {
      ...ws,
      sandboxGroupId: ws.groupId,
      expectedEpoch: epoch,
      warmRateMicrosPerSecond: 100,
      billingMode: "shadow",
    });
    expect(shadow.costMicros).toBeGreaterThanOrEqual(400);
    expect(await eventCount(ws.workspaceId, "sandbox.warm_cost")).toBe(0);
    const [seconds] = await admin<{ context: { warmCostShadowMicros: number } }[]>`
      select initiator_context as context from usage_events
      where workspace_id = ${ws.workspaceId} and event_type = 'sandbox.warm_seconds'
      order by occurred_at desc limit 1`;
    expect(seconds?.context.warmCostShadowMicros).toBe(shadow.costMicros);
    const [ledger] = await admin<{ n: number }[]>`
      select count(*)::int as n from credit_ledger_entries where account_id = ${ws.accountId}`;
    expect(ledger!.n).toBe(0);
  }, 60_000);

  test("final drain meters the last interval once and spares a re-armed or cold epoch", async () => {
    if (!available) return;
    const ws = await freshWorkspace();
    await seedBalance(ws.accountId, 1_000);
    const epoch = await warmGroup(ws, [{ kind: "viewer", holderId: "v1" }], {
      mode: "credits",
      rateMicrosPerSecond: 100,
    });
    await backdateWarmStart(ws.workspaceId, ws.groupId, 5);
    await releaseLeaseHolder(db, {
      ...ws,
      sandboxGroupId: ws.groupId,
      kind: "viewer",
      holderId: "v1",
      idleGraceMs: 0,
    });
    expect(
      await markWarmBillingStopCutoff(db, {
        ...ws,
        sandboxGroupId: ws.groupId,
        expectedEpoch: epoch,
      }),
    ).toBeInstanceOf(Date);
    const tick = () =>
      accrueWarmSeconds(db, {
        accountId: ws.accountId,
        workspaceId: ws.workspaceId,
        sandboxGroupId: ws.groupId,
        expectedEpoch: epoch,
        warmRateMicrosPerSecond: 100,
        billingMode: "credits",
        finalDrain: true,
      });
    expect((await tick()).seconds).toBeGreaterThanOrEqual(5);
    expect((await tick()).accrued).toBe(false);
    expect(await eventCount(ws.workspaceId, "sandbox.warm_cost")).toBe(1);
    expect(
      await confirmDrainCold(db, {
        accountId: ws.accountId,
        workspaceId: ws.workspaceId,
        sandboxGroupId: ws.groupId,
        expectedEpoch: epoch,
      }),
    ).toEqual({ wentCold: true });
    expect((await tick()).accrued).toBe(false);
  }, 60_000);

  test("(8) a NON-warm (draining) lease does not meter and is not listed as meterable", async () => {
    if (!available) return;
    const ws = await freshWorkspace();
    const epoch = await warmGroup(ws, [{ kind: "turn", holderId: "t1" }]);
    await admin`update sandbox_leases set liveness='draining'
                where workspace_id=${ws.workspaceId} and sandbox_group_id=${ws.groupId}`;
    const accrue = await accrueWarmSeconds(db, {
      accountId: ws.accountId,
      workspaceId: ws.workspaceId,
      sandboxGroupId: ws.groupId,
      expectedEpoch: epoch,
      warmRateMicrosPerSecond: 0,
    });
    expect(accrue.accrued).toBe(false);
    const meterable = await listMeterableWarmLeases(db);
    expect(meterable.map((m) => m.sandboxGroupId)).not.toContain(ws.groupId);
  }, 60_000);
});
