import { heapStats } from "bun:jsc";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { sql } from "drizzle-orm";

import {
  createDb,
  defaultDatabasePreparedStatements,
  rawRows,
  withWorkspaceRls,
  type Database,
} from "../src/database";
import { bootstrapWorkspace } from "../src/index";

// Direct connections now use named prepared statements. The server then plans a
// statement once and, after five executions, may switch to one generic plan that
// every later execution reuses. Row-level security must still filter by the
// scope set for each transaction, never by the scope of the first execution.

describe("prepared statement default", () => {
  test.each([
    ["postgres://app:secret@db.internal:5432/opengeni", true],
    ["postgres://app:secret@db.internal/opengeni", true],
    ["postgresql://db.internal:5433/opengeni?sslmode=require", true],
    ["postgres://app:secret@pool.example.com:6432/opengeni", false],
    ["postgresql://app@pool.example.com:6432/opengeni?sslmode=require", false],
    ["postgres://app@a.internal:5432,b.internal:6432/opengeni", false],
    ["postgres://app:p%3A6432@db.internal:5432/opengeni", true],
    ["postgres://app@db.internal:5432/db6432", true],
  ])("%s → %p", (url, expected) => {
    expect(defaultDatabasePreparedStatements(url)).toBe(expected);
  });
});

let shared: SharedTestDatabase;
let prepared: ReturnType<typeof createDb>;
let unprepared: ReturnType<typeof createDb>;
type Tenant = { accountId: string; workspaceId: string };
let tenantA: Tenant;
let tenantB: Tenant;

async function tenant(db: Database, label: string): Promise<Tenant> {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(db, {
    accountExternalSource: "test",
    accountExternalId: `account-${label}-${suffix}`,
    accountName: label,
    workspaceExternalSource: "test",
    workspaceExternalId: `workspace-${label}-${suffix}`,
    workspaceName: label,
    subjectId: `subject-${label}-${suffix}`,
  });
  const grant = access.workspaceGrants[0]!;
  return { accountId: grant.accountId, workspaceId: grant.workspaceId! };
}

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("prepared-statements");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  // One connection each, so the session-local prepared-statement catalog below
  // belongs to the connection that ran the scoped reads.
  prepared = createDb(shared.appUrl, { max: 1 });
  unprepared = createDb(shared.appUrl, { max: 1, preparedStatements: false });
  tenantA = await tenant(prepared.db, "a");
  tenantB = await tenant(prepared.db, "b");
  await shared.admin`
    create table prepared_rls_probe (workspace_id text not null, account_id text not null)`;
  await shared.admin`alter table prepared_rls_probe enable row level security`;
  await shared.admin`alter table prepared_rls_probe force row level security`;
  await shared.admin`
    create policy tenant_scope on prepared_rls_probe for select using (
      account_id = nullif(current_setting('opengeni.account_id', true), '')
      and workspace_id = nullif(current_setting('opengeni.workspace_id', true), '')
    )`;
  await shared.admin`grant select on prepared_rls_probe to opengeni_app`;
  for (const seeded of [tenantA, tenantB]) {
    await shared.admin`
      insert into prepared_rls_probe values (${seeded.workspaceId}, ${seeded.accountId})`;
  }
}, 180_000);

afterAll(async () => {
  if (shared) await shared.admin`drop table if exists prepared_rls_probe`;
  await prepared?.close();
  await unprepared?.close();
  await shared?.release();
}, 60_000);

function visibleWorkspaces(scoped: Database, marker: string) {
  return rawRows<{ id: string }>(
    scoped,
    sql`select workspace_id as id from prepared_rls_probe where workspace_id <> ${marker}`,
  );
}

async function probeStatement(db: Database) {
  const rows = await rawRows<{ prepared: number; generic: number }>(
    db,
    sql`select count(*)::int as prepared, coalesce(sum(generic_plans), 0)::int as generic
      from pg_prepared_statements where statement like '%from prepared_rls_probe%'`,
  );
  return rows[0]!;
}

describe("prepared statements under row-level security", () => {
  test("a prepared pool reuses a generic plan under the server's default plan cache mode", async () => {
    for (const pool of [prepared, unprepared]) {
      const [mode] = await rawRows<{ mode: string }>(
        pool.db,
        sql`select current_setting('plan_cache_mode') as mode`,
      );
      expect(mode?.mode).toBe("auto");
    }
    // Planning under row-level security is the expensive part of a short
    // statement; after its first custom plans Postgres reuses one generic plan.
    for (let round = 0; round < 8; round += 1) {
      for (const current of [tenantA, tenantB]) {
        const rows = await withWorkspaceRls(prepared.db, current.workspaceId, (scoped) =>
          visibleWorkspaces(scoped, "probe"),
        );
        expect(rows.map((row) => row.id)).toEqual([current.workspaceId]);
      }
    }
    const statement = await probeStatement(prepared.db);
    expect(statement.prepared).toBe(1);
    expect(statement.generic).toBeGreaterThan(0);
  });

  test("a reused generic plan still filters by each transaction's own scope", async () => {
    // Make the risky case certain: every execution reuses the one generic plan.
    await prepared.db.execute(sql`set plan_cache_mode = force_generic_plan`);
    for (let round = 0; round < 12; round += 1) {
      for (const current of [tenantA, tenantB]) {
        const rows = await withWorkspaceRls(prepared.db, current.workspaceId, (scoped) =>
          visibleWorkspaces(scoped, "probe"),
        );
        expect(rows.map((row) => row.id)).toEqual([current.workspaceId]);
      }
    }
    const statement = await probeStatement(prepared.db);
    expect(statement.prepared).toBe(1);
    expect(statement.generic).toBeGreaterThan(0);
  });

  test("an explicitly unprepared pool leaves nothing on the backend", async () => {
    for (const current of [tenantA, tenantB, tenantA]) {
      const rows = await withWorkspaceRls(unprepared.db, current.workspaceId, (scoped) =>
        visibleWorkspaces(scoped, "probe"),
      );
      expect(rows.map((row) => row.id)).toEqual([current.workspaceId]);
    }
    expect(await probeStatement(unprepared.db)).toEqual({ prepared: 0, generic: 0 });
  });
});

describe("connection reuse", () => {
  // Each backend keeps its own catalog cache and prepared plans, so work spread
  // over every pooled connection pays that warmup once per connection. After a
  // burst opened the whole pool, sequential work must stay on the connection
  // that was idle most recently, leaving the rest idle until idle_timeout.
  test("sequential work after a burst stays on the most recently idle connection", async () => {
    const pool = createDb(shared.appUrl, { max: 4 });
    try {
      const burst = await Promise.all(
        Array.from({ length: 4 }, () =>
          rawRows<{ pid: number }>(pool.db, sql`select pg_backend_pid() as pid from pg_sleep(0.2)`),
        ),
      );
      expect(new Set(burst.map(([row]) => row!.pid)).size).toBe(4);

      const sequential = new Set<number>();
      for (let round = 0; round < 12; round += 1) {
        const [row] = await rawRows<{ pid: number }>(pool.db, sql`select pg_backend_pid() as pid`);
        sequential.add(row!.pid);
      }
      expect(sequential.size).toBe(1);

      const transactional = new Set<number>();
      for (let round = 0; round < 4; round += 1) {
        await withWorkspaceRls(pool.db, tenantA.workspaceId, async (scoped) => {
          const [row] = await rawRows<{ pid: number }>(scoped, sql`select pg_backend_pid() as pid`);
          transactional.add(row!.pid);
        });
      }
      expect(transactional).toEqual(sequential);
    } finally {
      await pool.close();
    }
  });
});

describe("statement texts", () => {
  test("connections that prepared one long statement share its text", async () => {
    // A row insert builds its text from thousands of pieces. Every connection
    // kept those pieces for as long as it kept the statement prepared.
    const cells = 4_000;
    const strings = () => {
      Bun.gc(true);
      return heapStats().objectTypeCounts.string ?? 0;
    };
    const pool = createDb(shared.appUrl, { max: 6 });
    try {
      const run = () =>
        Promise.all(
          Array.from({ length: 6 }, () =>
            rawRows<{ total: number }>(
              pool.db,
              sql`select pg_sleep(0.2), ${sql.join(
                Array.from({ length: cells }, (_, index) => sql`${index}::int`),
                sql` + `,
              )} as total`,
            ),
          ),
        );
      await pool.db.execute(sql`select 1`);
      const before = strings();
      const expected = (cells * (cells - 1)) / 2;
      // The second round runs what each connection prepared in the first.
      for (let round = 0; round < 2; round += 1) {
        for (const [row] of await run()) expect(row!.total).toBe(expected);
      }
      await Bun.sleep(10);
      expect(strings() - before).toBeLessThan(cells);
    } finally {
      await pool.close();
    }
  }, 60_000);
});
