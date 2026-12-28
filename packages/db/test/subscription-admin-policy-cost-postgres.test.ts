import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";

import { sql } from "drizzle-orm";
import type { ReservedSql } from "postgres";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { createDb, ensureManagedAccessForUser, type DbClient } from "../src";
import { rawRows, withWorkspaceSubjectRls } from "../src/database";
import { encryptEnvironmentValue } from "../src/environment-crypto";

// Migration 0807: organization-admin subscription policies ask the admin
// helper once per statement instead of once per row, with the same answers,
// and turn-scoped runtime capability rows no longer accumulate.
// Migration 0838: rows left by backends that have exited are reclaimed too.
// Migration 0847: admin authorization reads no longer mint capabilities.
// Migration 2204: about one grant in 256 reclaims the rows of all finished
// transactions, and the other grants read none of them.

setDefaultTimeout(180_000);
const realDb = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
let shared: SharedTestDatabase | null = null;
let client: DbClient | null = null;
const key = Buffer.alloc(32, 61);

beforeAll(async () => {
  if (!realDb) return;
  shared = await acquireSharedTestDatabase("subscription-admin-policy-cost-v1");
  if (!shared) throw new Error("Real PostgreSQL is required");
  client = createDb(shared.appUrl, { max: 4 });
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 180_000);

/** One grant in 256 reclaims, by chance: none among so many happens once in millions of runs. */
const grantsThatReclaim = 4_000;

/** Grants capabilities in one statement; the trigger runs for each of them. */
async function grant(on: ReservedSql, accountId: string, count = grantsThatReclaim) {
  await on`insert into opengeni_private.subscription_runtime_capabilities
      (backend_pid, transaction_id, capability_kind, account_id, connection_id)
    select pg_backend_pid(), pg_current_xact_id(), 'lifecycle', ${accountId}::uuid, gen_random_uuid()
    from generate_series(1, ${count})`;
}

type Org = { accountId: string; ownerSubjectId: string; workspaceIds: string[] };

async function workspace(accountId: string, subjectId: string, name: string): Promise<string> {
  const [row] = await shared!.admin<{ id: string }[]>`
    insert into workspaces (account_id, name)
    values (${accountId}::uuid, ${name}) returning id::text as id`;
  await shared!.admin`
    insert into workspace_memberships (account_id, workspace_id, subject_id, role)
    values (${accountId}::uuid, ${row!.id}::uuid, ${subjectId}, 'owner')`;
  await shared!.admin`
    insert into workspace_inference_controls (workspace_id, account_id)
    values (${row!.id}::uuid, ${accountId}::uuid)`;
  return row!.id;
}

async function organization(): Promise<Org> {
  const userId = `admin-policy-cost-${crypto.randomUUID()}`;
  const access = await ensureManagedAccessForUser(client!.db, {
    userId,
    email: `${userId}@example.test`,
    name: "Admin policy cost fixture",
  });
  const accountId = access.workspaceGrants[0]!.accountId;
  const ownerSubjectId = `user:${userId}`;
  const workspaceIds = [
    await workspace(accountId, ownerSubjectId, "Shared A"),
    await workspace(accountId, ownerSubjectId, "Shared B"),
  ];
  // Several connections, each assigned to both workspaces, so a per-row
  // helper would run many times for one listing.
  for (let index = 0; index < 4; index += 1) {
    const label = `admin-policy-${index}-${crypto.randomUUID()}`;
    const [row] = await shared!.admin<{ id: string }[]>`
      insert into subscription_connections (
        account_id, provider, kind, credential_encrypted, ownership, scope_kind,
        allow_personal_workspaces, provider_account_id, plan_type, provider_state, expires_at, label
      ) values (
        ${accountId}::uuid, 'codex', 'subscription',
        ${encryptEnvironmentValue(key, JSON.stringify({ access_token: label, refresh_token: label }))},
        'shared', 'workspaces', false, ${`chatgpt-${label}`}, 'pro',
        ${shared!.admin.json({ isFedramp: false })}::jsonb,
        ${new Date(Date.now() + 86_400_000).toISOString()}::timestamptz, ${label}
      ) returning id::text as id`;
    for (const workspaceId of workspaceIds) {
      await shared!.admin`insert into subscription_connection_workspaces
        (account_id, connection_id, workspace_id)
        values (${accountId}::uuid, ${row!.id}::uuid, ${workspaceId}::uuid)`;
    }
  }
  return { accountId, ownerSubjectId, workspaceIds };
}

describe.skipIf(!realDb)("subscription admin policies", () => {
  test("an administrator sees every assignment without capability writes", async () => {
    const org = await organization();
    const result = await withWorkspaceSubjectRls(
      client!.db,
      org.workspaceIds[0]!,
      org.ownerSubjectId,
      async (tx) => {
        const [visible] = await rawRows<{ count: number }>(
          tx,
          sql`select count(*)::int as count from subscription_connection_workspaces
            where account_id = ${org.accountId}::uuid`,
        );
        // Authorization now reads membership directly. Listing assignments
        // must not restore the former lifecycle-capability write.
        const [writes] = await rawRows<{ inserted: number }>(
          tx,
          sql`select coalesce(sum(n_tup_ins), 0)::int as inserted from pg_stat_xact_all_tables
            where relid = 'opengeni_private.subscription_runtime_capabilities'::regclass`,
        );
        return { visible: visible!.count, inserted: writes!.inserted };
      },
    );
    expect(result.visible).toBe(8);
    expect(result.inserted).toBe(0);
  });

  test("a non-administrator still sees only the current workspace's assignments", async () => {
    const org = await organization();
    const outsider = `user:admin-policy-outsider-${crypto.randomUUID()}`;
    const visible = await withWorkspaceSubjectRls(
      client!.db,
      org.workspaceIds[0]!,
      outsider,
      async (tx) =>
        await rawRows<{ workspace_id: string }>(
          tx,
          sql`select workspace_id::text as workspace_id from subscription_connection_workspaces
            where account_id = ${org.accountId}::uuid`,
        ),
    );
    expect(visible).toHaveLength(4);
    expect([...new Set(visible.map((row) => row.workspace_id))]).toEqual([org.workspaceIds[0]!]);
  });

  test("write checks still admit administrators and refuse everyone else", async () => {
    const org = await organization();
    const [connection] = await shared!.admin<{ id: string }[]>`
      select connection_id::text as id from subscription_connection_workspaces
      where account_id = ${org.accountId}::uuid limit 1`;
    const third = await workspace(org.accountId, org.ownerSubjectId, "Shared C");
    await withWorkspaceSubjectRls(
      client!.db,
      org.workspaceIds[0]!,
      org.ownerSubjectId,
      async (tx) => {
        await tx.execute(sql`insert into subscription_connection_workspaces
        (account_id, connection_id, workspace_id)
        values (${org.accountId}::uuid, ${connection!.id}::uuid, ${third}::uuid)`);
      },
    );
    const outsider = `user:admin-policy-outsider-${crypto.randomUUID()}`;
    const fourth = await workspace(org.accountId, org.ownerSubjectId, "Shared D");
    await expect(
      withWorkspaceSubjectRls(client!.db, org.workspaceIds[0]!, outsider, async (tx) => {
        await tx.execute(sql`insert into subscription_connection_workspaces
          (account_id, connection_id, workspace_id)
          values (${org.accountId}::uuid, ${connection!.id}::uuid, ${fourth}::uuid)`);
      }),
    ).rejects.toThrow();
    const [count] = await shared!.admin<{ count: number }[]>`
      select count(*)::int as count from subscription_connection_workspaces
      where account_id = ${org.accountId}::uuid and workspace_id = ${fourth}::uuid`;
    expect(count!.count).toBe(0);
  });

  test("a backend reclaims its capability rows from finished transactions", async () => {
    const accountId = crypto.randomUUID();
    // Far above any real transaction ID, so no snapshot treats it as ended.
    const unfinished = "9000000000000000000";
    const reserved = await shared!.admin.reserve();
    try {
      const [backend] = await reserved<{ pid: number }[]>`select pg_backend_pid() as pid`;
      // A row left by an earlier transaction of this backend, and one of
      // another backend's unfinished transaction that must be left alone.
      await reserved`insert into opengeni_private.subscription_runtime_capabilities
        (backend_pid, transaction_id, capability_kind, account_id)
        values (${backend!.pid}, '3'::xid8, 'lifecycle', ${accountId}::uuid),
          (${backend!.pid + 1_000_000}, ${unfinished}::xid8, 'lifecycle', ${accountId}::uuid)`;
      // A later transaction of the same backend grants new capabilities.
      await reserved`begin isolation level read committed`;
      await grant(reserved, accountId);
      const rows = await reserved<{ transaction: string; count: number }[]>`
        select transaction_id::text as transaction, count(*)::int as count
        from opengeni_private.subscription_runtime_capabilities
        where account_id = ${accountId}::uuid group by 1 order by 2`;
      const [granted] = await reserved<{ transaction: string }[]>`
        select pg_current_xact_id()::text as transaction`;
      await reserved`commit`;
      expect([...rows]).toEqual([
        { transaction: unfinished, count: 1 },
        { transaction: granted!.transaction, count: grantsThatReclaim },
      ]);
    } finally {
      await reserved`rollback`.catch(() => undefined);
      await shared!.admin`delete from opengeni_private.subscription_runtime_capabilities
        where account_id = ${accountId}::uuid`;
      reserved.release();
    }
  });

  test("a grant reclaims rows of exited backends but never a running transaction's grant", async () => {
    const accountId = crypto.randomUUID();
    const exitedPid = 1; // No backend ever has it.
    const holder = await shared!.admin.reserve();
    const granter = await shared!.admin.reserve();
    try {
      // A transaction that holds its grant and is still running.
      await holder`begin`;
      const [held] = await holder<{ pid: number; transaction: string }[]>`
        insert into opengeni_private.subscription_runtime_capabilities
          (backend_pid, transaction_id, capability_kind, account_id)
        values (pg_backend_pid(), pg_current_xact_id(), 'lifecycle', ${accountId}::uuid)
        returning backend_pid as pid, transaction_id::text as transaction`;
      // The last grant of a backend that has since disconnected.
      await shared!.admin`insert into opengeni_private.subscription_runtime_capabilities
        (backend_pid, transaction_id, capability_kind, account_id)
        values (${exitedPid}, '3'::xid8, 'lifecycle', ${accountId}::uuid)`;

      // A grant in another backend's READ COMMITTED transaction.
      await granter`begin isolation level read committed`;
      await grant(granter, accountId);
      await granter`commit`;

      // Read from the running transaction, the only one that sees its grant.
      const remaining = await holder<{ pid: number }[]>`
        select backend_pid as pid from opengeni_private.subscription_runtime_capabilities
        where account_id = ${accountId}::uuid and backend_pid in (${exitedPid}, ${held!.pid})
        order by backend_pid`;
      expect(remaining.map((row) => row.pid)).toEqual([held!.pid]);
      await holder`commit`;
    } finally {
      await holder`rollback`.catch(() => undefined);
      await granter`rollback`.catch(() => undefined);
      await shared!.admin`delete from opengeni_private.subscription_runtime_capabilities
        where account_id = ${accountId}::uuid`;
      holder.release();
      granter.release();
    }
  });

  // Rows are held back while any transaction stays open (a dump, a long write),
  // so the table grows until it ends. What it left must go faster than new
  // grants add to it.
  test("grants catch up on what a long transaction held back", async () => {
    const accountId = crypto.randomUUID();
    const granter = await shared!.admin.reserve();
    try {
      // Under REPEATABLE READ, so the seeding reclaims nothing.
      await granter`begin isolation level repeatable read`;
      await granter`insert into opengeni_private.subscription_runtime_capabilities
          (backend_pid, transaction_id, capability_kind, account_id, connection_id)
        select 1, '3'::xid8, 'lifecycle', ${accountId}::uuid, gen_random_uuid()
        from generate_series(1, 2000)`;
      await granter`commit`;
      await granter`begin isolation level read committed`;
      await grant(granter, accountId);
      await granter`commit`;
      const [left] = await granter<{ count: number }[]>`
        select count(*)::int as count from opengeni_private.subscription_runtime_capabilities
        where account_id = ${accountId}::uuid and transaction_id = '3'::xid8`;
      expect(left!.count).toBe(0);
    } finally {
      await granter`rollback`.catch(() => undefined);
      await shared!.admin`delete from opengeni_private.subscription_runtime_capabilities
        where account_id = ${accountId}::uuid`;
      granter.release();
    }
  });

  test("a transaction keeps its own grants however many more it makes", async () => {
    const accountId = crypto.randomUUID();
    const granter = await shared!.admin.reserve();
    try {
      // Its own grants are at the edge of what a sweep removes only while no
      // older transaction runs on the server, so wait for such a moment.
      let first: { connection: string; oldest: boolean } | undefined;
      for (let attempt = 0; attempt < 100 && !first?.oldest; attempt += 1) {
        if (first) {
          await granter`rollback`;
          await Bun.sleep(100);
        }
        await granter`begin isolation level read committed`;
        [first] = await granter<{ connection: string; oldest: boolean }[]>`
          insert into opengeni_private.subscription_runtime_capabilities
            (backend_pid, transaction_id, capability_kind, account_id, connection_id)
          values (pg_backend_pid(), pg_current_xact_id(), 'lifecycle', ${accountId}::uuid,
            gen_random_uuid())
          returning connection_id::text as connection,
            pg_snapshot_xmin(pg_current_snapshot()) = pg_current_xact_id() as oldest`;
      }
      await grant(granter, accountId);
      const kept = await granter`
        select 1 from opengeni_private.subscription_runtime_capabilities
        where account_id = ${accountId}::uuid and connection_id = ${first!.connection}::uuid`;
      expect(kept).toHaveLength(1);
    } finally {
      await granter`rollback`.catch(() => undefined);
      granter.release();
    }
  });

  test("a grant under REPEATABLE READ leaves finished rows to later grants", async () => {
    const accountId = crypto.randomUUID();
    const exitedPid = 2_000_000_001;
    const granter = await shared!.admin.reserve();
    try {
      const [backend] = await granter<{ pid: number }[]>`select pg_backend_pid() as pid`;
      // Seeded under REPEATABLE READ too, so the seeding reclaims nothing.
      await granter`begin isolation level repeatable read`;
      await granter`insert into opengeni_private.subscription_runtime_capabilities
        (backend_pid, transaction_id, capability_kind, account_id)
        values (${exitedPid}, '3'::xid8, 'lifecycle', ${accountId}::uuid),
          (${backend!.pid}, '4'::xid8, 'lifecycle', ${accountId}::uuid)`;
      await granter`commit`;
      // Removing a row another grant removed concurrently would raise a
      // serialization failure here, so such a transaction reclaims nothing.
      await granter`begin isolation level repeatable read`;
      await grant(granter, accountId);
      const [left] = await granter<{ count: number }[]>`
        select count(*)::int as count from opengeni_private.subscription_runtime_capabilities
        where account_id = ${accountId}::uuid and transaction_id in ('3'::xid8, '4'::xid8)`;
      await granter`commit`;
      expect(left!.count).toBe(2);
    } finally {
      await granter`rollback`.catch(() => undefined);
      await shared!.admin`delete from opengeni_private.subscription_runtime_capabilities
        where account_id = ${accountId}::uuid`;
      granter.release();
    }
  });

  test("a grant never waits for, or fails on, a row another grant is reclaiming", async () => {
    const accountId = crypto.randomUUID();
    const owner = await shared!.admin.reserve();
    const sweeper = await shared!.admin.reserve();
    try {
      const [backend] = await owner<{ pid: number }[]>`select pg_backend_pid() as pid`;
      // The owner's grant from an earlier, finished transaction.
      await shared!.admin`insert into opengeni_private.subscription_runtime_capabilities
        (backend_pid, transaction_id, capability_kind, account_id)
        values (${backend!.pid}, '3'::xid8, 'lifecycle', ${accountId}::uuid)`;
      // Another backend's grant reclaims it and keeps its transaction open.
      await sweeper`begin isolation level read committed`;
      await grant(sweeper, accountId);
      const [claimed] = await shared!.admin<{ locked: boolean }[]>`
        select exists (
          select 1 from opengeni_private.subscription_runtime_capabilities
          where account_id = ${accountId}::uuid and transaction_id = '3'::xid8
          for update skip locked
        ) = false as locked`;
      expect(claimed!.locked).toBe(true);

      // The owner's next grants finish at once under either isolation level.
      await owner`set statement_timeout = '30s'`;
      for (const isolation of ["read committed", "repeatable read"] as const) {
        await owner.unsafe(`begin isolation level ${isolation}`);
        await grant(owner, accountId);
        await owner`commit`;
      }
      await sweeper`commit`;
    } finally {
      await owner`rollback`.catch(() => undefined);
      await sweeper`rollback`.catch(() => undefined);
      await owner`reset statement_timeout`.catch(() => undefined);
      await shared!.admin`delete from opengeni_private.subscription_runtime_capabilities
        where account_id = ${accountId}::uuid`;
      owner.release();
      sweeper.release();
    }
  });

  test("a grant reads no dead rows while an open transaction keeps them", async () => {
    const accountId = crypto.randomUUID();
    const holder = await shared!.admin.reserve();
    const granter = await shared!.admin.reserve();
    try {
      // As a dump does: a snapshot that no row removed from now on may leave.
      await holder`begin isolation level repeatable read`;
      await holder`select 1 from pg_class limit 1`;
      await grant(granter, accountId, 5_000);
      await granter`delete from opengeni_private.subscription_runtime_capabilities
        where account_id = ${accountId}::uuid`;

      const blocks: number[] = [];
      for (let index = 0; index < 21; index += 1) {
        const [row] = await granter<{ "QUERY PLAN": [{ Plan: Record<string, number> }] }[]>`
          explain (analyze, buffers, format json)
          insert into opengeni_private.subscription_runtime_capabilities
            (backend_pid, transaction_id, capability_kind, account_id)
          values (pg_backend_pid(), pg_current_xact_id(), 'lifecycle', ${accountId}::uuid)`;
        blocks.push(row!["QUERY PLAN"][0].Plan["Shared Hit Blocks"]!);
      }
      // The median, since any one of them may be the one that reclaims.
      expect(blocks.sort((a, b) => a - b)[10]).toBeLessThan(40);
    } finally {
      await holder`rollback`.catch(() => undefined);
      await shared!.admin`delete from opengeni_private.subscription_runtime_capabilities
        where account_id = ${accountId}::uuid`;
      holder.release();
      granter.release();
    }
  });
});
