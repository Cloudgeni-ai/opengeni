import { afterEach, beforeEach, expect, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { createDb, knowledgeSearchWindowPruneAvailable, pruneKnowledgeSearchWindows } from "../src";

// The control worker's Knowledge search window sweep ships before the window
// table and its prune routine exist. As the runtime role it must stay
// unavailable until the routine is there and granted, sweep in full batches
// once it is, and go dormant again when a rollback revokes it. The routine
// here stands in for the later migration's (same signature and contract).
// Each test gets its own database, so either can run alone.
let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;

beforeEach(async () => {
  const acquired = await acquireSharedTestDatabase("knowledge-search-windows");
  if (!acquired) throw new Error("Knowledge search window sweep verification requires PostgreSQL");
  shared = acquired;
  client = createDb(shared.appUrl, { max: 2 });
}, 900_000);
afterEach(async () => {
  await client?.close();
  await shared?.release();
}, 180_000);

/** The window table and the prune routine, created but not granted to the runtime role. */
async function createWindowStorage() {
  await shared.admin.unsafe(`
    CREATE TABLE opengeni_private.knowledge_search_windows (
      handle uuid PRIMARY KEY, expires_at timestamptz NOT NULL);
    REVOKE ALL ON opengeni_private.knowledge_search_windows FROM PUBLIC;
    CREATE FUNCTION opengeni_private.prune_knowledge_search_windows_v1(p_limit integer)
    RETURNS integer LANGUAGE sql SECURITY DEFINER
    SET search_path = pg_catalog, pg_temp AS $f$
      WITH expired AS (
        SELECT handle FROM opengeni_private.knowledge_search_windows
         WHERE expires_at < now() ORDER BY expires_at
         LIMIT least(greatest(p_limit, 1), 10000) FOR UPDATE SKIP LOCKED),
      removed AS (
        DELETE FROM opengeni_private.knowledge_search_windows w
         USING expired WHERE w.handle = expired.handle RETURNING 1)
      SELECT count(*)::integer FROM removed
    $f$;
    REVOKE ALL ON FUNCTION opengeni_private.prune_knowledge_search_windows_v1(integer) FROM PUBLIC;
  `);
}

test("the sweep stays dormant until the prune routine is granted, then prunes in full batches", async () => {
  // Today: neither the table nor the routine exists.
  expect(await knowledgeSearchWindowPruneAvailable(client.db)).toBe(false);

  await createWindowStorage();
  await shared.admin.unsafe(`
    INSERT INTO opengeni_private.knowledge_search_windows
      SELECT gen_random_uuid(), now() - interval '1 hour' FROM generate_series(1, 25);
    INSERT INTO opengeni_private.knowledge_search_windows
      SELECT gen_random_uuid(), now() + interval '1 hour' FROM generate_series(1, 5);
  `);
  // Created but withheld, as the deferred list keeps it on a provisioned role.
  expect(await knowledgeSearchWindowPruneAvailable(client.db)).toBe(false);

  await shared.admin.unsafe(
    "GRANT EXECUTE ON FUNCTION opengeni_private.prune_knowledge_search_windows_v1(integer) TO opengeni_app",
  );
  expect(await knowledgeSearchWindowPruneAvailable(client.db)).toBe(true);
  // 10 + 10 + 5: a full batch is followed at once, a short one ends the sweep.
  expect(await pruneKnowledgeSearchWindows(client.db, { limit: 10 })).toEqual({
    calls: 3,
    deleted: 25,
  });
  expect(await pruneKnowledgeSearchWindows(client.db)).toEqual({ calls: 1, deleted: 0 });
  const [left] = await shared.admin`
    SELECT count(*)::integer AS live FROM opengeni_private.knowledge_search_windows`;
  expect(left!.live).toBe(5);

  // A rollback's role provisioning revokes it again.
  await shared.admin.unsafe(
    "REVOKE EXECUTE ON FUNCTION opengeni_private.prune_knowledge_search_windows_v1(integer) FROM opengeni_app",
  );
  expect(await knowledgeSearchWindowPruneAvailable(client.db)).toBe(false);
}, 120_000);

test("one sweep stops after its call budget", async () => {
  await createWindowStorage();
  await shared.admin.unsafe(`
    GRANT EXECUTE ON FUNCTION opengeni_private.prune_knowledge_search_windows_v1(integer) TO opengeni_app;
    INSERT INTO opengeni_private.knowledge_search_windows
      SELECT gen_random_uuid(), now() - interval '1 hour' FROM generate_series(1, 7);
  `);
  expect(await pruneKnowledgeSearchWindows(client.db, { limit: 2, maxCalls: 2 })).toEqual({
    calls: 2,
    deleted: 4,
  });
  expect(await pruneKnowledgeSearchWindows(client.db, { limit: 2 })).toEqual({
    calls: 2,
    deleted: 3,
  });
}, 120_000);
