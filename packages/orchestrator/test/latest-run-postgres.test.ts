import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { createDb, orchestratorJobsSchema, type Database, type DbClient } from "@opengeni/db";
import { ORCHESTRATOR_JOB_QUEUE_NAMES, orchestratorLatestRun } from "../src/sql/jobs";

// orchestratorLatestRun runs on every REJECT_DUPLICATE start and every routed
// describe once a deployment has used the Postgres engine. A workflow id that
// ran many times (a long-lived session's workflow) must cost one index probe
// per queue, not a read of all its retained runs (migration 2014's
// opengeni_job_singleton_latest serves it).

let shared: RestrictedRuntimeTestDatabase | null = null;
let operator: DbClient | null = null;
let jobs = "";

beforeAll(async () => {
  shared = await acquireRestrictedRuntimeTestDatabase("orchestrator-latest-run", "og_latest_run");
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") throw new Error("PostgreSQL required");
    return;
  }
  operator = createDb(shared.adminUrl, { max: 1, searchPath: shared.schema });
  jobs = orchestratorJobsSchema(shared.schema);
}, 300_000);

afterAll(async () => {
  await operator?.close();
  await shared?.release();
}, 120_000);

/** `runs` retained runs of `workflowId`, spread over every queue, newest last. */
async function retainRuns(workflowId: string, runs: number, newestState: string) {
  const queues = `array[${ORCHESTRATOR_JOB_QUEUE_NAMES.map((name) => `'${name}'`).join(",")}]`;
  await shared!.admin.unsafe(
    `insert into ${jobs}.job_common (id, name, data, state, singleton_key, policy, created_on)
     select gen_random_uuid(), (${queues})[1 + (g % ${ORCHESTRATOR_JOB_QUEUE_NAMES.length})],
       '{}'::jsonb, case when g = $2 then $3::${jobs}.job_state else 'completed' end, $1,
       'exclusive', now() - (($2 - g) || ' seconds')::interval
     from generate_series(1, $2::int) g`,
    [workflowId, runs, newestState],
  );
  await shared!.admin.unsafe(`analyze ${jobs}.job_common`);
}

describe("orchestratorLatestRun", () => {
  test("reads the newest run of a workflow id with many retained runs", async () => {
    if (!shared || !operator) return;
    const workflowId = `session-${crypto.randomUUID()}`;
    await retainRuns(workflowId, 4_000, "active");
    await retainRuns(`other-${crypto.randomUUID()}`, 2_000, "completed");
    expect(await orchestratorLatestRun(operator.db, jobs, workflowId)).toBe("RUNNING");
    expect(await orchestratorLatestRun(operator.db, jobs, `absent-${crypto.randomUUID()}`)).toBe(
      null,
    );
  });

  test("costs one row per queue, however many runs the workflow id retains", async () => {
    if (!shared || !operator) return;
    const workflowId = `session-${crypto.randomUUID()}`;
    await retainRuns(workflowId, 4_000, "completed");
    const fetched = await operator.db.transaction(async (tx) => {
      const before = await tuplesFetched(tx as unknown as Database);
      expect(await orchestratorLatestRun(tx as unknown as Database, jobs, workflowId)).toBe(
        "COMPLETED",
      );
      return (await tuplesFetched(tx as unknown as Database)) - before;
    });
    expect(fetched).toBeGreaterThan(0);
    expect(fetched).toBeLessThanOrEqual(ORCHESTRATOR_JOB_QUEUE_NAMES.length);
  });
});

/** Rows of job_common this transaction read: by sequential scan or index. */
async function tuplesFetched(db: Database): Promise<number> {
  const rows = await db.execute<{ fetched: string | number }>(
    sql`select pg_stat_get_xact_tuples_returned(${`${jobs}.job_common`}::regclass)
      + coalesce((select sum(pg_stat_get_xact_tuples_returned(indexrelid)) from pg_index
        where indrelid = ${`${jobs}.job_common`}::regclass), 0) as fetched`,
  );
  return Number(rows[0]?.fetched ?? 0);
}
