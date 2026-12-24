import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  acquireOwnerMigratedTestDatabase,
  type OwnerMigratedTestDatabase,
} from "@opengeni/testing/shared-pg";
import postgres from "postgres";
import {
  BENCHMARK_ORGANIZATION_NAME,
  checkTopicsFit,
  countSeededVectors,
  deleteBenchmarkOrganization,
} from "./bench-knowledge-scale-seed";
import type { TierShape } from "./bench-knowledge-scale-shape";

/** The shape `indexing --jobs 3 --entry notes` seeds: three one-chunk notes. */
const threeNotes: TierShape = {
  targetChunks: 3,
  documents: 0,
  notes: 3,
  entries: 3,
  documentChunks: { min: 40, max: 40 },
};

describe("topics against entries", () => {
  test("indexing --jobs 3 --entry notes seeds with its 16 unused topics", () => {
    expect(() => checkTopicsFit({ shape: threeNotes, topics: 16, queueOnly: true })).not.toThrow();
  });

  test("a search tier with more topics than entries is refused", () => {
    expect(() => checkTopicsFit({ shape: threeNotes, topics: 16 })).toThrow(
      /--topics 16 is more than the 3 entries/,
    );
    expect(() => checkTopicsFit({ shape: threeNotes, topics: 3 })).not.toThrow();
  });
});

// A database owned by a role without BYPASSRLS, as a staging table owner is,
// with the Knowledge tables' tenant policy forced on their owner, and the
// product's session-tenancy fence check (session_tenancy_fence_guard in the
// baseline) on a table under each workspace. Skipped without the shared test
// cluster.
let database: OwnerMigratedTestDatabase | null = null;
let owner: postgres.Sql | null = null;
const benchmark = crypto.randomUUID();
const other = crypto.randomUUID();
const unfenced = crypto.randomUUID();
const customer = crypto.randomUUID();

beforeAll(async () => {
  database = await acquireOwnerMigratedTestDatabase("bench_seed_rls");
  if (!database) return;
  owner = postgres(database.ownerUrl, { max: 2, onnotice: () => undefined });
  // RESTRICT, not CASCADE: the organization's delete fails unless the batches
  // removed its entries and jobs first.
  await owner.unsafe(`
    CREATE TABLE managed_accounts (id uuid PRIMARY KEY, name text NOT NULL);
    CREATE TABLE workspaces (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      account_id uuid NOT NULL REFERENCES managed_accounts ON DELETE CASCADE);
    CREATE TABLE sessions (
      workspace_id uuid NOT NULL REFERENCES workspaces ON DELETE CASCADE);
    CREATE FUNCTION require_session_tenancy_fence() RETURNS trigger LANGUAGE plpgsql AS $fence$
    DECLARE lock_key bigint := hashtextextended('session-tenancy:' || OLD.workspace_id::text, 0);
    BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM pg_locks held
        WHERE held.locktype = 'advisory' AND held.pid = pg_backend_pid() AND held.granted
          AND held.classid = (((lock_key >> 32) & 4294967295)::bigint)::oid
          AND held.objid = ((lock_key & 4294967295)::bigint)::oid
          AND held.objsubid = 1 AND held.mode IN ('ShareLock', 'ExclusiveLock')
      ) THEN
        RAISE EXCEPTION 'session tenancy mutation requires the workspace fence' USING ERRCODE = '55000';
      END IF;
      RETURN OLD;
    END $fence$;
    CREATE TRIGGER sessions_tenancy_fence BEFORE DELETE ON sessions
      FOR EACH ROW EXECUTE FUNCTION require_session_tenancy_fence();
    CREATE TABLE knowledge_entries (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      account_id uuid NOT NULL REFERENCES managed_accounts ON DELETE RESTRICT);
    CREATE TABLE knowledge_entry_vectors (
      account_id uuid NOT NULL,
      entry_id uuid NOT NULL REFERENCES knowledge_entries ON DELETE CASCADE);
    CREATE TABLE knowledge_index_jobs (
      account_id uuid NOT NULL REFERENCES managed_accounts ON DELETE RESTRICT,
      entry_id uuid NOT NULL REFERENCES knowledge_entries ON DELETE RESTRICT);
  `);
  for (const table of ["knowledge_entries", "knowledge_entry_vectors", "knowledge_index_jobs"])
    await owner.unsafe(`
      ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;
      ALTER TABLE ${table} FORCE ROW LEVEL SECURITY;
      CREATE POLICY knowledge_tenant ON ${table} USING
        (account_id = (NULLIF(current_setting('opengeni.account_id', true), ''))::uuid);`);
  for (const [accountId, entries, name] of [
    [benchmark, 650, BENCHMARK_ORGANIZATION_NAME],
    [other, 5, BENCHMARK_ORGANIZATION_NAME],
    [unfenced, 0, BENCHMARK_ORGANIZATION_NAME],
    [customer, 3, "A customer"],
  ] as const) {
    await owner`INSERT INTO managed_accounts VALUES (${accountId}, ${name})`;
    // Five workspaces, as the search tiers' layout has, each with a session.
    await owner`INSERT INTO workspaces(account_id) SELECT ${accountId}::uuid FROM generate_series(1, 5)`;
    await owner`INSERT INTO sessions SELECT id FROM workspaces WHERE account_id=${accountId}`;
    await owner.begin(async (tx) => {
      await tx`SELECT set_config('opengeni.account_id', ${accountId}, true)`;
      await tx`INSERT INTO knowledge_entries(account_id)
        SELECT ${accountId}::uuid FROM generate_series(1, ${entries}::int)`;
      await tx`INSERT INTO knowledge_entry_vectors(account_id, entry_id)
        SELECT account_id, id FROM knowledge_entries, generate_series(1, 2)`;
      await tx`INSERT INTO knowledge_index_jobs(account_id, entry_id)
        SELECT account_id, id FROM knowledge_entries`;
    });
  }
}, 180_000);

afterAll(async () => {
  await owner?.end();
  await database?.release();
  // Dropping the database can take longer than the 5 s default under load.
}, 60_000);

describe("a seed role without BYPASSRLS", () => {
  test("sees none of its rows outside the organization's setting", async () => {
    if (!owner) return;
    const [row] = await owner<{ count: number }[]>`
      SELECT count(*)::int AS count FROM knowledge_entry_vectors WHERE account_id=${benchmark}`;
    expect(row?.count).toBe(0);
  });

  test("counts the seeded vectors", async () => {
    if (!owner) return;
    expect(await countSeededVectors(owner, benchmark)).toBe(1_300);
  });

  test("cannot delete an organization's workspaces without their tenancy fences", async () => {
    if (!owner) return;
    const sql = owner;
    // A postgres.js query runs only once awaited, so it is awaited inside a function.
    await expect(
      (async () => await sql`DELETE FROM managed_accounts WHERE id=${unfenced}`)(),
    ).rejects.toThrow(/requires the workspace fence/);
  });

  test("deletes the organization in batches and leaves the other one alone", async () => {
    if (!owner || !database) return;
    await deleteBenchmarkOrganization(owner, benchmark, BENCHMARK_ORGANIZATION_NAME);
    const [left] = await database.admin<
      { accounts: number; workspaces: number; entries: number; vectors: number; jobs: number }[]
    >`SELECT (SELECT count(*)::int FROM managed_accounts WHERE id=${benchmark}) AS accounts,
        (SELECT count(*)::int FROM workspaces WHERE account_id=${benchmark}) AS workspaces,
        (SELECT count(*)::int FROM knowledge_entries WHERE account_id=${benchmark}) AS entries,
        (SELECT count(*)::int FROM knowledge_entry_vectors WHERE account_id=${benchmark}) AS vectors,
        (SELECT count(*)::int FROM knowledge_index_jobs WHERE account_id=${benchmark}) AS jobs`;
    expect(left).toEqual({ accounts: 0, workspaces: 0, entries: 0, vectors: 0, jobs: 0 });
    expect(await countSeededVectors(owner, other)).toBe(10);
  });

  test("deletes nothing of an organization with another name", async () => {
    if (!owner || !database) return;
    await expect(
      deleteBenchmarkOrganization(owner, customer, BENCHMARK_ORGANIZATION_NAME),
    ).rejects.toThrow(/is not a benchmark organization, so nothing was deleted/);
    const [left] = await database.admin<{ accounts: number; entries: number; jobs: number }[]>`
      SELECT (SELECT count(*)::int FROM managed_accounts WHERE id=${customer}) AS accounts,
        (SELECT count(*)::int FROM knowledge_entries WHERE account_id=${customer}) AS entries,
        (SELECT count(*)::int FROM knowledge_index_jobs WHERE account_id=${customer}) AS jobs`;
    expect(left).toEqual({ accounts: 1, entries: 3, jobs: 3 });
  });

  test("an organization that was never created is already gone", async () => {
    if (!owner) return;
    await deleteBenchmarkOrganization(owner, crypto.randomUUID(), BENCHMARK_ORGANIZATION_NAME);
  });
});
