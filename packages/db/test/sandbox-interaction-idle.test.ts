import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  acquireOwnerMigratedTestDatabase,
  acquireRestrictedRuntimeTestDatabase,
  type OwnerMigratedTestDatabase,
} from "@opengeni/testing/shared-pg";
import { sql } from "drizzle-orm";
import { countInteractionOnlyWarmLeasesByIdle, createDb, interactionOnlyIdleBucket } from "../src";
import { rawRows } from "../src/database";
import { migrate } from "../src/migrate";
import { seedBrowserDeadlineCheckpoint } from "../../../test/fixtures/browser-deadline-checkpoint";

let owned: OwnerMigratedTestDatabase;
let client: ReturnType<typeof createDb>;
beforeAll(async () => {
  const database = await acquireOwnerMigratedTestDatabase("sandbox-interaction-idle");
  if (!database) throw new Error("real database required for interaction idle inventory");
  owned = database;
  await migrate(owned.ownerUrl);
  client = createDb(owned.ownerUrl, { max: 3 });
}, 900_000);
afterAll(async () => {
  await client?.close();
  await owned?.release();
}, 120_000);

async function ageInteraction(
  target: Awaited<ReturnType<typeof seedBrowserDeadlineCheckpoint>>,
  minutes: number,
) {
  const at = new Date(Date.now() - minutes * 60_000);
  await owned.admin`update browser_sessions
    set controller_heartbeat_at = ${at}, last_used_at = ${at}
    where id = ${target.browserSessionId}`;
  await owned.admin`update sandbox_lease_holders set last_heartbeat_at = ${at}
    where lease_id = ${target.leaseId}`;
}

test("idle buckets are monotone in idle time", () => {
  expect(interactionOnlyIdleBucket(0)).toBe("lt_30m");
  expect(interactionOnlyIdleBucket(45 * 60_000)).toBe("30m_2h");
  expect(interactionOnlyIdleBucket(3 * 3_600_000)).toBe("2h_6h");
  expect(interactionOnlyIdleBucket(Infinity)).toBe("gte_6h");
});

test("counts warm leases held only by interaction sessions, by newest interaction activity", async () => {
  const idle = await seedBrowserDeadlineCheckpoint(owned);
  await ageInteraction(idle, 3 * 60);
  const fresh = await seedBrowserDeadlineCheckpoint(owned);
  await ageInteraction(fresh, 5);
  // A box that also has another holder kind is not interaction-only.
  const shared = await seedBrowserDeadlineCheckpoint(owned);
  await ageInteraction(shared, 8 * 60);
  await owned.admin`insert into sandbox_lease_holders (
      account_id, workspace_id, lease_id, kind, holder_id, last_heartbeat_at
    ) values (${shared.accountId}, ${shared.workspaceId}, ${shared.leaseId}, 'viewer',
      'viewer:fixture', now())`;
  // A draining lease is already on the normal idle path.
  const draining = await seedBrowserDeadlineCheckpoint(owned);
  await ageInteraction(draining, 8 * 60);
  await owned.admin`update sandbox_leases set liveness = 'draining' where id = ${draining.leaseId}`;

  // Candidates normally come from the sanctioned cross-workspace warm-lease
  // list; a stale candidate (lease no longer warm) must contribute nothing.
  const counts = await countInteractionOnlyWarmLeasesByIdle(
    client.db,
    [idle, fresh, shared, draining].map(({ accountId, workspaceId, sandboxGroupId }) => ({
      accountId,
      workspaceId,
      sandboxGroupId,
    })),
  );
  expect(counts).toEqual({ lt_30m: 1, "30m_2h": 0, "2h_6h": 1, gte_6h: 0 });
}, 180_000);

test("a workspace with more warm leases than one statement can bind is read in bounded pages", async () => {
  // Staging held ~4,700 warm leases in one workspace. Grouping copied the
  // workspace's whole list once per lease (quadratic garbage, ~87 MB at that
  // size) and the read bound every id as its own parameter, which cannot pass
  // PostgreSQL's 65,535-parameter limit at all.
  const real = await seedBrowserDeadlineCheckpoint(owned);
  await ageInteraction(real, 45);
  const candidates = Array.from({ length: 70_000 }, () => ({
    accountId: real.accountId,
    workspaceId: real.workspaceId,
    sandboxGroupId: crypto.randomUUID(),
  }));
  // Last, so it is only counted if every page is read.
  candidates.push({
    accountId: real.accountId,
    workspaceId: real.workspaceId,
    sandboxGroupId: real.sandboxGroupId,
  });
  const startedAt = performance.now();
  const counts = await countInteractionOnlyWarmLeasesByIdle(client.db, candidates);
  expect(counts).toEqual({ lt_30m: 0, "30m_2h": 1, "2h_6h": 0, gte_6h: 0 });
  expect(performance.now() - startedAt).toBeLessThan(30_000);
}, 60_000);

test("the app role looks up the held session, however many the workspace has", async () => {
  const runtime = await acquireRestrictedRuntimeTestDatabase("sandbox-interaction-idle-app");
  if (!runtime) throw new Error("real database required for interaction idle inventory");
  const appClient = createDb(runtime.appUrl, { max: 1, searchPath: runtime.schema });
  try {
    const target = await seedBrowserDeadlineCheckpoint(runtime);
    const at = new Date(Date.now() - 45 * 60_000);
    await runtime.admin`update browser_sessions
      set controller_heartbeat_at = ${at}, last_used_at = ${at}`;
    await runtime.admin`update sandbox_lease_holders set last_heartbeat_at = ${at}`;
    // The workspace's ended sessions, which stay in the table.
    await runtime.admin`
      with operation as (
        insert into interaction_operations (
          operation_id, account_id, workspace_id, resource_kind, resource_id, kind,
          request_digest, state, controller_generation, actor_subject_id, dispatched_at, settled_at
        ) select gen_random_uuid(), account_id, workspace_id, resource_kind, gen_random_uuid(), kind,
          request_digest, state, controller_generation, actor_subject_id, dispatched_at, settled_at
        from interaction_operations, generate_series(1, 3000)
        returning operation_id, resource_id
      )
      insert into browser_sessions (
        id, account_id, workspace_id, name, lifecycle, placement_kind, sandbox_group_id,
        driver_id, engine, headless, capabilities, create_operation_id, created_by_subject_id
      ) select resource_id, account_id, workspace_id, name, 'ended', placement_kind,
        sandbox_group_id, driver_id, engine, headless, capabilities, operation_id,
        created_by_subject_id
      from browser_sessions, operation`;
    await runtime.admin`vacuum (analyze) browser_sessions`;
    const { counts, read } = await appClient.db.transaction(async (tx) => {
      const rowsRead = async () => {
        const [row] = await rawRows<{ rows: string }>(
          tx as never,
          sql`select pg_stat_get_xact_tuples_returned('browser_sessions'::regclass) as rows`,
        );
        return Number(row!.rows);
      };
      const before = await rowsRead();
      const found = await countInteractionOnlyWarmLeasesByIdle(tx as never, [target]);
      return { counts: found, read: (await rowsRead()) - before };
    });
    expect(counts).toEqual({ lt_30m: 0, "30m_2h": 1, "2h_6h": 0, gte_6h: 0 });
    // Reading the workspace's sessions through would be 3,000.
    expect(read).toBeLessThan(100);
  } finally {
    await appClient.close();
    await runtime.release();
  }
}, 900_000);
