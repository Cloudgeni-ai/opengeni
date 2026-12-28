import { afterAll, beforeAll, expect, test } from "bun:test";
import type postgres from "postgres";
import {
  AgentEvent,
  Arch,
  AttachedBrowserConnectionEndReason,
  Heartbeat,
  Os,
} from "@opengeni/agent-proto";
import {
  claimEnrollmentConnection,
  createDb,
  createEnrollment,
  recordQuietMachineReport,
  type Database,
  type DbClient,
} from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { handleAgentEventPayload } from "../src/sandbox/metrics-ingestion";

// What a machine's regular heartbeat stores: connection, browser inventory and
// metrics. The usual one takes a single transaction; everything else must end
// up exactly as with a write for each part.

let shared: SharedTestDatabase | null = null;
let admin: postgres.Sql;
let client: DbClient;
let db: Database;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("quiet-heartbeat");
  if (!shared) {
    console.warn("[quiet-heartbeat] docker unavailable, skipping");
    return;
  }
  admin = shared.admin;
  client = createDb(shared.appUrl);
  db = client.db;
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 180_000);

type HeartbeatInput = Parameters<typeof Heartbeat.fromPartial>[0];

type Machine = {
  accountId: string;
  workspaceId: string;
  enrollmentId: string;
  instance: string;
};

async function machine(): Promise<Machine> {
  const [account] = await admin<{ id: string }[]>`
    insert into managed_accounts (name) values ('acct') returning id`;
  const accountId = account!.id;
  const [workspace] = await admin<{ id: string }[]>`
    insert into workspaces (account_id, name) values (${accountId}, 'ws') returning id`;
  const workspaceId = workspace!.id;
  await admin`insert into workspace_inference_controls (workspace_id, account_id)
    values (${workspaceId}, ${accountId})`;
  const enrollment = await createEnrollment(db, {
    accountId,
    workspaceId,
    pubkey: `ed25519:${crypto.randomUUID()}`,
  });
  const instance = crypto.randomUUID();
  await claimEnrollmentConnection(db, {
    workspaceId,
    enrollmentId: enrollment.id,
    credentialGeneration: enrollment.credentialGeneration,
    connectionInstanceId: instance,
    leaseMs: 60_000,
  });
  return { accountId, workspaceId, enrollmentId: enrollment.id, instance };
}

const START = Date.UTC(2026, 0, 1);
const metrics = (cpuPercent: number, afterMs: number) => ({
  cpuPercent,
  load1: 0.25,
  memUsedBytes: "9007199254740991",
  gpus: [{ utilPercent: 12.5, memUsedBytes: "7", memTotalBytes: "8" }],
  sampledAtMs: String(START + afterMs),
});
const emptyInventory = (revision = "1", bridgeGeneration = "bridge-a") => ({
  bridgeGeneration,
  revision,
  devices: [],
});
const chrome = (id: string) => ({
  id,
  name: "Chrome",
  profileLabel: "Work",
  browserName: "Chrome",
  browserVersion: "1",
  extensionVersion: "1",
  platform: Os.OS_LINUX,
  arch: Arch.ARCH_X86_64,
  connectionGeneration: "connection-1",
  inventoryRevision: "1",
  tabCount: 1,
  capabilities: {
    tabInventory: true,
    debuggerAttachment: true,
    semanticObservation: true,
    screenshots: true,
    liveFrames: true,
    humanInput: true,
    diagnostics: true,
    rawCdp: false,
    linkedComputer: true,
  },
});

async function beat(
  on: Machine,
  heartbeat: HeartbeatInput,
  instance = on.instance,
): Promise<string[]> {
  const warnings: string[] = [];
  await handleAgentEventPayload(
    db,
    { warn: (message: string) => warnings.push(message) } as never,
    AgentEvent.encode(
      AgentEvent.fromPartial({
        agentId: on.enrollmentId,
        event: { $case: "heartbeat", heartbeat },
      }),
    ).finish(),
    `agent.${on.workspaceId}.${on.enrollmentId}.connection.${instance}.events`,
  );
  return warnings;
}

type Stored = {
  enrollmentTx: string;
  lastSeen: number | null;
  lease: number;
  inventoryTx: string | null;
  observed: number | null;
  inventoryUpdated: number | null;
  bridge: string | null;
  revision: number | null;
  metricsTx: string | null;
  cpu: number | null;
  gpu: number | null;
  mem: string | null;
  series: number;
  connected: number;
};

async function stored(on: Machine): Promise<Stored> {
  const [row] = await admin<Stored[]>`
    select e.xmin::text as "enrollmentTx", extract(epoch from e.last_seen_at)::float8 as "lastSeen",
      extract(epoch from e.connection_lease_expires_at)::float8 as lease,
      i.xmin::text as "inventoryTx", extract(epoch from i.observed_at)::float8 as observed,
      extract(epoch from i.updated_at)::float8 as "inventoryUpdated",
      i.bridge_generation as bridge, i.revision::int as revision,
      m.xmin::text as "metricsTx", m.cpu_percent::float8 as cpu, m.gpu_util_percent::float8 as gpu,
      m.mem_used_bytes::text as mem,
      (select count(*)::int from machine_metrics_series s where s.enrollment_id = e.id) as series,
      (select count(*)::int from attached_browser_devices d
        where d.enrollment_id = e.id and d.disconnected_at is null) as connected
    from enrollments e
    left join attached_browser_inventories i on i.enrollment_id = e.id
    left join machine_metrics_latest m on m.enrollment_id = e.id
    where e.id = ${on.enrollmentId}`;
  return row!;
}

test("the regular heartbeat stores connection, inventory and metrics in one transaction", async () => {
  if (!shared) return;
  const on = await machine();
  // The first inventory is new, so it is reconciled by itself.
  expect(
    await beat(on, { attachedBrowserInventory: emptyInventory(), metrics: metrics(10, 0) }),
  ).toEqual([]);
  const first = await stored(on);
  expect(first).toMatchObject({ bridge: "bridge-a", revision: 1, cpu: 10, series: 1 });

  expect(
    await beat(on, { attachedBrowserInventory: emptyInventory(), metrics: metrics(20, 5_000) }),
  ).toEqual([]);
  const second = await stored(on);
  expect(second.inventoryTx).toBe(second.enrollmentTx);
  expect(second.metricsTx).toBe(second.enrollmentTx);
  expect(second.enrollmentTx).not.toBe(first.enrollmentTx);
  expect(second).toMatchObject({ cpu: 20, gpu: 12.5, mem: "9007199254740991", series: 1 });
  expect(second.lastSeen!).toBeGreaterThan(first.lastSeen!);
  expect(second.lease).toBeGreaterThan(first.lease);
  expect(second.observed!).toBeGreaterThan(first.observed!);
  // Seeing the same inventory again is not a change to it.
  expect(second.inventoryUpdated).toBe(first.inventoryUpdated);

  // The history keeps a sample a minute.
  await beat(on, { attachedBrowserInventory: emptyInventory(), metrics: metrics(30, 59_999) });
  expect((await stored(on)).series).toBe(1);
  await beat(on, { attachedBrowserInventory: emptyInventory(), metrics: metrics(40, 60_000) });
  expect(await stored(on)).toMatchObject({ series: 2, cpu: 40 });
});

test("a changed, older or replaced inventory is still reconciled", async () => {
  if (!shared) return;
  const on = await machine();
  await beat(on, { attachedBrowserInventory: emptyInventory("5") });
  await beat(on, { attachedBrowserInventory: emptyInventory("6"), metrics: metrics(1, 0) });
  expect(await stored(on)).toMatchObject({ revision: 6, cpu: 1 });
  // An older snapshot of the same bridge changes nothing and does not count as seen.
  const before = await stored(on);
  await beat(on, { attachedBrowserInventory: emptyInventory("5") });
  expect(await stored(on)).toMatchObject({ revision: 6, observed: before.observed });
  // A new bridge counts its revisions from the start, so it may repeat one.
  await beat(on, { attachedBrowserInventory: emptyInventory("6", "bridge-b") });
  expect(await stored(on)).toMatchObject({ bridge: "bridge-b", revision: 6 });
  await beat(on, { attachedBrowserInventory: emptyInventory("0", "bridge-c") });
  expect(await stored(on)).toMatchObject({ bridge: "bridge-c", revision: 0 });
});

test("profiles attach, stay and leave as before", async () => {
  if (!shared) return;
  const on = await machine();
  const profile = crypto.randomUUID();
  const attached = { bridgeGeneration: "bridge-a", revision: "1", devices: [chrome(profile)] };
  await beat(on, { attachedBrowserInventory: attached, metrics: metrics(1, 0) });
  expect(await stored(on)).toMatchObject({ connected: 1, cpu: 1 });
  const before = await stored(on);
  await beat(on, { attachedBrowserInventory: attached, metrics: metrics(2, 1_000) });
  const again = await stored(on);
  expect(again).toMatchObject({ connected: 1, cpu: 2 });
  expect(again.observed!).toBeGreaterThan(before.observed!);
  // An empty inventory under the stored revision still disconnects the profile.
  await beat(on, { attachedBrowserInventory: emptyInventory("1") });
  expect((await stored(on)).connected).toBe(0);
  // Why the connection ended is still kept when it comes with nothing else new.
  const ended = async () => {
    const [row] = await admin<{ reasons: string[] }[]>`
      select array(select entry->>'reason' from jsonb_array_elements(connection_history) entry)
        as reasons from attached_browser_devices where id = ${profile}`;
    return row!.reasons;
  };
  expect(await ended()).toEqual(["unreported"]);
  await beat(on, {
    attachedBrowserInventory: {
      ...emptyInventory("1"),
      connectionEnds: [
        {
          deviceId: profile,
          connectionGeneration: "connection-1",
          reason:
            AttachedBrowserConnectionEndReason.ATTACHED_BROWSER_CONNECTION_END_REASON_NATIVE_HOST_LOST,
          endedAtUnixMs: String(START),
          connectedMs: "1000",
        },
      ],
    },
  });
  expect(await ended()).toEqual(["native_host_lost"]);
});

test("a process that was replaced stores nothing", async () => {
  if (!shared) return;
  const on = await machine();
  await beat(on, { attachedBrowserInventory: emptyInventory(), metrics: metrics(10, 0) });
  const before = await stored(on);
  await beat(
    on,
    { attachedBrowserInventory: emptyInventory(), metrics: metrics(99, 120_000) },
    crypto.randomUUID(),
  );
  expect(await stored(on)).toEqual(before);

  const other = await machine();
  expect(
    await recordQuietMachineReport(db, {
      workspaceId: other.workspaceId,
      enrollmentId: on.enrollmentId,
      connectionInstanceId: on.instance,
      leaseMs: 60_000,
      emptyInventory: { bridgeGeneration: "bridge-a", revision: 1 },
      sample: { cpuPercent: 99, sampledAt: new Date(START + 240_000) },
    }),
  ).toEqual({ renewed: false, enrollment: null, inventoryCurrent: false, metricsStored: false });
  expect(await stored(on)).toEqual(before);
});

test("metrics the database refuses cost neither the connection nor the inventory", async () => {
  if (!shared) return;
  const on = await machine();
  await beat(on, { attachedBrowserInventory: emptyInventory(), metrics: metrics(10, 0) });
  const before = await stored(on);
  const warnings = await beat(on, {
    attachedBrowserInventory: emptyInventory(),
    metrics: { ...metrics(20, 5_000), memUsedBytes: "18446744073709551615" },
  });
  expect(warnings).toEqual([
    "Failed to store a machine heartbeat at once; storing its parts",
    "Failed to ingest a machine metrics heartbeat",
  ]);
  const after = await stored(on);
  expect(after.lease).toBeGreaterThan(before.lease);
  expect(after.observed!).toBeGreaterThan(before.observed!);
  expect(after.cpu).toBe(10);
});
