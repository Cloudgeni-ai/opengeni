// P2.1 — warm-time metering ON THE REAPER TICK. Drives the REAL reapSandboxLeases
// activity (createSandboxLeaseActivities) against a THROWAWAY postgres with real
// leases. The provider terminate is spied (no live provider). We prove the reaper
// is the warm-meter tick for VIEWER-ONLY boxes between turns, and the sole
// cost-stop driver:
//
//   (1) a reaper sweep accrues sandbox.warm_seconds for a WARM viewer-only box;
//       a TURN-HELD box is NOT metered on the reaper (it meters on the turn
//       heartbeat — the list fn excludes turn_holders>0, so no double-meter).
//   (2) the reaper sweep is idempotent — re-running it does not double-charge the
//       same (group, epoch, tick).
//   (3) a 0-balance workspace never force-drains a viewer or turn holder;
//       only new priced compute is refused at lease admission.
//
// pgvector/pgvector:pg16 (the migration baseline does CREATE EXTENSION vector). The package
// fns connect as opengeni_app (non-superuser → FORCE RLS applies; the warm-lease
// read rides the SECURITY-DEFINER list fn). Container torn down in afterAll.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import postgres from "postgres";
import { type Settings } from "@opengeni/config";
import {
  acquireLease,
  commitWarmingToWarm,
  createDb,
  type Database,
  type DbClient,
} from "@opengeni/db";
import { createObservability } from "@opengeni/observability";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import { createSandboxLeaseActivities } from "../src/activities/sandbox-lease";
import { type TerminateBoxFn } from "../src/activities/sandbox-lease/types";
import type { ActivityServices } from "../src/activities/types";

let available = true;
let shared: SharedTestDatabase | null = null;
let admin: postgres.Sql;
let client: DbClient;
let db: Database;

function reaperServices(settings: Settings): () => Promise<ActivityServices> {
  const observability = createObservability(settings, { component: "worker-test" });
  return async () => ({
    settings,
    db,
    bus: null as never,
    runtime: null as never,
    objectStorage: null,
    documentServices: null as never,
    observability,
    wakeSessionWorkflow: null,
  });
}

function archiveDescriptor(archive: string, capturedAtMs: number) {
  const bytes = Buffer.from(archive, "base64");
  const archiveSha256 = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
  return {
    version: 1 as const,
    revision: `wa1:${capturedAtMs}:${archiveSha256}`,
    archiveSha256,
    archiveBytes: bytes.length,
    capturedAt: new Date(capturedAtMs).toISOString(),
    workspace: {
      algorithm: "sha256" as const,
      sha256: archiveSha256,
      entryCount: 1,
      fileCount: 1,
      totalFileBytes: bytes.length,
    },
  };
}

function makeTerminateSpy(): { fn: TerminateBoxFn; calls: { group: string; epoch: number }[] } {
  const calls: { group: string; epoch: number }[] = [];
  const fn: TerminateBoxFn = async (_settings, lease, _observability, persistArchive) => {
    calls.push({ group: lease.sandboxGroupId, epoch: lease.leaseEpoch });
    // Mirror the production seam: persist the /workspace archive onto the lease
    // (epoch-fenced) BEFORE terminating; a CAS miss (re-armed) returns false and
    // the box is left running. Return wrote so the caller colds only on success.
    const archive = Buffer.from("WARM_METER_SPY_ARCHIVE").toString("base64");
    const { wrote } = await persistArchive(archive, archiveDescriptor(archive, 1_900_000_000_000));
    return wrote;
  };
  return { fn, calls };
}

async function freshWorkspace(): Promise<{ accountId: string; workspaceId: string }> {
  const [a] = await admin<{ id: string }[]>`
    insert into managed_accounts (name) values ('acct') returning id`;
  const [w] = await admin<{ id: string }[]>`
    insert into workspaces (account_id, name) values (${a!.id}, 'ws') returning id`;
  await admin`insert into workspace_inference_controls (workspace_id, account_id) values (${w!.id}, ${a!.id})`;
  return { accountId: a!.id, workspaceId: w!.id };
}

// Bring a fresh group to WARM at epoch 1 with the given holders.
async function warmGroup(
  ids: { accountId: string; workspaceId: string },
  groupId: string,
  holders: { kind: "turn" | "viewer"; holderId: string }[],
): Promise<void> {
  for (const h of holders) {
    await acquireLease(db, {
      computePolicy: "unbounded_test_fixture",
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      sandboxGroupId: groupId,
      kind: h.kind,
      holderId: h.holderId,
      backend: "modal",
      leaseTtlMs: 90_000,
    });
  }
  await commitWarmingToWarm(db, {
    accountId: ids.accountId,
    workspaceId: ids.workspaceId,
    sandboxGroupId: groupId,
    expectedEpoch: 0,
    instanceId: "box",
    resumeBackendId: "modal",
    resumeState: { sandboxId: "box" },
    leaseTtlMs: 90_000,
  });
}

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

async function warmSecondsCount(workspaceId: string, groupId: string): Promise<number> {
  const [r] = await admin<{ n: number }[]>`
    select count(*)::int as n from usage_events
    where workspace_id = ${workspaceId} and event_type = 'sandbox.warm_seconds'
      and source_resource_id like ${groupId + ":%"}`;
  return r!.n;
}

async function replayWarmMeterTick(workspaceId: string, groupId: string): Promise<void> {
  await admin`
    update sandbox_leases set last_meter_tick = 0,
      last_meter_at = now() - interval '8 seconds'
    where workspace_id = ${workspaceId} and sandbox_group_id = ${groupId}`;
}

async function readLiveness(workspaceId: string, groupId: string): Promise<string | undefined> {
  const [r] = await admin<{ liveness: string }[]>`
    select liveness from sandbox_leases where workspace_id = ${workspaceId} and sandbox_group_id = ${groupId}`;
  return r?.liveness;
}

async function seedBalance(accountId: string, micros: number): Promise<void> {
  await admin`
    insert into credit_ledger_entries (account_id, type, amount_micros, idempotency_key)
    values (${accountId}, 'grant', ${micros}, ${"seed:" + crypto.randomUUID()})`;
}

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("warm-meter-worker");
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1")
      throw new Error("Worker warm-meter verification requires PostgreSQL");
    available = false;
    // eslint-disable-next-line no-console
    console.warn("[warm-meter-worker] docker unavailable, skipping");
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

describe("P2.1 reaper-tick warm metering + force-drain (real lease + RLS, spied provider stop)", () => {
  test("(1) the reaper sweep meters a WARM viewer-only box but NOT a turn-held box", async () => {
    if (!available) return;
    const settings = testSettings({
      sandboxBackend: "local",
      sandboxOwnershipEnabled: true,
      webSearchEnabled: false,
    });
    const spy = makeTerminateSpy();
    const { reapSandboxLeases } = createSandboxLeaseActivities(reaperServices(settings), {
      terminateBox: spy.fn,
    });

    const ws = await freshWorkspace();
    const viewerOnly = crypto.randomUUID();
    const turnHeld = crypto.randomUUID();
    await warmGroup(ws, viewerOnly, [{ kind: "viewer", holderId: "v1" }]);
    await warmGroup(ws, turnHeld, [{ kind: "turn", holderId: "t1" }]);

    // First sweep seeds the cursors (no accrual yet); backdate both, sweep again.
    await reapSandboxLeases();
    await backdateMeterCursor(ws.workspaceId, viewerOnly, 6);
    await backdateMeterCursor(ws.workspaceId, turnHeld, 6);
    const result = await reapSandboxLeases();

    // The viewer-only box metered; the turn-held box did NOT (it meters on the
    // turn heartbeat — list_meterable_warm_leases excludes turn_holders>0).
    expect(result.metered).toBe(1);
    expect(await warmSecondsCount(ws.workspaceId, viewerOnly)).toBe(1);
    expect(await warmSecondsCount(ws.workspaceId, turnHeld)).toBe(0);
    // Neither was drained/terminated (both still have a holder).
    expect(spy.calls).toHaveLength(0);
    expect(await readLiveness(ws.workspaceId, viewerOnly)).toBe("warm");
    expect(await readLiveness(ws.workspaceId, turnHeld)).toBe("warm");
  }, 90_000);

  test("(2) re-running the reaper sweep does not double-charge the same (group, epoch, tick)", async () => {
    if (!available) return;
    const settings = testSettings({
      sandboxBackend: "local",
      sandboxOwnershipEnabled: true,
      webSearchEnabled: false,
    });
    const spy = makeTerminateSpy();
    const { reapSandboxLeases } = createSandboxLeaseActivities(reaperServices(settings), {
      terminateBox: spy.fn,
    });

    const ws = await freshWorkspace();
    const group = crypto.randomUUID();
    await warmGroup(ws, group, [{ kind: "viewer", holderId: "v1" }]);
    await reapSandboxLeases(); // seed
    await backdateMeterCursor(ws.workspaceId, group, 8);
    await reapSandboxLeases(); // accrue tick 1
    expect(await warmSecondsCount(ws.workspaceId, group)).toBe(1);

    // Replay the same tick index; the idempotency key must prevent a duplicate
    // usage row even if a re-fired sweep observes elapsed wall-clock time.
    await replayWarmMeterTick(ws.workspaceId, group);
    await reapSandboxLeases();
    expect(await warmSecondsCount(ws.workspaceId, group)).toBe(1);
  }, 90_000);

  test("(3) a 0-balance workspace keeps its active viewer and turn boxes warm", async () => {
    if (!available) return;
    const settings = testSettings({
      sandboxBackend: "local",
      sandboxOwnershipEnabled: true,
      webSearchEnabled: false,
      billingMode: "stripe", // stripe alone must NOT enforce warm credit balance
      sandboxWarmBillingMode: "credits", // explicit warm-cost balance enforcement
      sandboxIdleGraceMs: 0, // drain grace already elapsed once the next inventory runs
    });
    const spy = makeTerminateSpy();
    const { reapSandboxLeases } = createSandboxLeaseActivities(reaperServices(settings), {
      terminateBox: spy.fn,
    });

    const ws = await freshWorkspace();
    await seedBalance(ws.accountId, 0); // 0 balance
    const viewerOnly = crypto.randomUUID();
    const turnHeld = crypto.randomUUID();
    await warmGroup(ws, viewerOnly, [{ kind: "viewer", holderId: "v1" }]);
    await warmGroup(ws, turnHeld, [{ kind: "turn", holderId: "t1" }]);

    const result = await reapSandboxLeases();

    expect(result.forceDrained).toBe(0);
    expect(await readLiveness(ws.workspaceId, viewerOnly)).toBe("warm");
    expect(spy.calls.map((c) => c.group)).not.toContain(turnHeld);
    expect(spy.calls.map((c) => c.group)).not.toContain(viewerOnly);
    expect(await readLiveness(ws.workspaceId, turnHeld)).toBe("warm");
  }, 90_000);

  test("stripe billing with usage_only leaves an unpriced, zero-balance viewer box warm", async () => {
    if (!available) return;
    const settings = testSettings({
      sandboxBackend: "local",
      sandboxOwnershipEnabled: true,
      webSearchEnabled: false,
      billingMode: "stripe",
      sandboxWarmBillingMode: "usage_only",
    });
    const spy = makeTerminateSpy();
    const { reapSandboxLeases } = createSandboxLeaseActivities(reaperServices(settings), {
      terminateBox: spy.fn,
    });
    const ws = await freshWorkspace();
    const group = crypto.randomUUID();
    await warmGroup(ws, group, [{ kind: "viewer", holderId: "v1" }]);
    await reapSandboxLeases();
    expect(await readLiveness(ws.workspaceId, group)).toBe("warm");
    expect(spy.calls).toHaveLength(0);
  }, 90_000);

  test("a sleeping box already metered is not locked, and meters again once it wakes", async () => {
    if (!available) return;
    const settings = testSettings({
      sandboxBackend: "local",
      sandboxOwnershipEnabled: true,
      webSearchEnabled: false,
    });
    const spy = makeTerminateSpy();
    const { reapSandboxLeases } = createSandboxLeaseActivities(reaperServices(settings), {
      terminateBox: spy.fn,
    });
    const ws = await freshWorkspace();
    const sleeping = Array.from({ length: 12 }, () => crypto.randomUUID());
    const sleptUnmetered = crypto.randomUUID();
    const awake = crypto.randomUUID();
    for (const group of [...sleeping, sleptUnmetered, awake])
      await warmGroup(ws, group, [{ kind: "viewer", holderId: "v1" }]);
    for (const group of [...sleeping, sleptUnmetered, awake])
      await backdateMeterCursor(ws.workspaceId, group, 20);
    // Metered up to half a second before it fell asleep: nothing left to bill.
    await admin`
      update sandbox_leases set compute_asleep_since = last_meter_at + interval '500 milliseconds'
      where workspace_id = ${ws.workspaceId} and sandbox_group_id = any(${sleeping}::uuid[])`;
    // Fell asleep five awake seconds after its last tick: those still bill.
    await admin`
      update sandbox_leases set compute_asleep_since = last_meter_at + interval '5 seconds'
      where workspace_id = ${ws.workspaceId} and sandbox_group_id = ${sleptUnmetered}`;

    const driver = (db as unknown as { $client: postgres.Sql }).$client;
    const locked: string[] = [];
    driver.options.debug = (_connection, query, parameters) => {
      if (
        /from sandbox_leases\s+where workspace_id = \$1 and sandbox_group_id = \$2\s+for update/.test(
          query,
        )
      )
        locked.push(String(parameters[1]));
    };
    try {
      await reapSandboxLeases();
    } finally {
      driver.options.debug = false;
    }

    // The old pass locked every sleeping row to accrue nothing.
    expect(locked.filter((group) => sleeping.includes(group))).toEqual([]);
    expect(locked).toContain(sleptUnmetered);
    expect(locked).toContain(awake);
    for (const group of sleeping) expect(await warmSecondsCount(ws.workspaceId, group)).toBe(0);
    expect(await warmSecondsCount(ws.workspaceId, sleptUnmetered)).toBe(1);
    expect(await warmSecondsCount(ws.workspaceId, awake)).toBe(1);
    const [unmetered] = await admin<{ quantity: number }[]>`
      select quantity::float8 as quantity from usage_events
      where workspace_id = ${ws.workspaceId} and event_type = 'sandbox.warm_seconds'
        and source_resource_id like ${sleptUnmetered + ":%"}`;
    expect(unmetered!.quantity).toBe(5);

    // Waking shifts the cursor past the sleep (recordComputeSandboxPower): the
    // next pass meters the box again.
    const woken = sleeping[0]!;
    await admin`
      update sandbox_leases set compute_asleep_since = null,
        last_meter_at = now() - interval '7 seconds'
      where workspace_id = ${ws.workspaceId} and sandbox_group_id = ${woken}`;
    await reapSandboxLeases();
    expect(await warmSecondsCount(ws.workspaceId, woken)).toBe(1);
    for (const group of sleeping.slice(1))
      expect(await warmSecondsCount(ws.workspaceId, group)).toBe(0);
    expect(spy.calls).toHaveLength(0);
  }, 90_000);
});
