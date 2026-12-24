import { afterAll, beforeAll, expect, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { sql } from "drizzle-orm";
import type postgres from "postgres";
import {
  bootstrapWorkspace,
  countInteractionOnlyWarmLeasesByIdle,
  createDb,
  createEventSource,
  listWorkspaceActivityEventsForSource,
  listWorkspaceRecordingEventsForSource,
  withWorkspaceSubjectRls,
} from "../src";
import { sqlParameterLiteral } from "./helpers/sql-literal";

/** Rows the lookups must not read: far more than any of them needs. */
const HISTORY = 6_000;

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;
let statements: { query: string; parameters: unknown[] }[] = [];

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("row-security-join-keys");
  if (!acquired) throw new Error("Join key tests require PostgreSQL");
  shared = acquired;
  // The application's own role: row security, and with it the bad plan, does
  // not apply to an administrator.
  client = createDb(shared.appUrl, { max: 1 });
  const driver = (client.db as unknown as { $client: postgres.Sql }).$client;
  driver.options.debug = (_id, query, parameters) => {
    statements.push({ query, parameters });
  };
}, 180_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

async function workspace() {
  const identity = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: identity,
    accountName: "Join keys",
    workspaceExternalSource: "test",
    workspaceExternalId: identity,
    workspaceName: "Join keys",
    subjectId: `join-keys-${identity}`,
  });
  return access.workspaceGrants[0]!;
}
type Grant = Awaited<ReturnType<typeof workspace>>;

/** Fixture rows past the triggers and foreign keys of their writers. */
async function force(write: (tx: postgres.TransactionSql) => Promise<unknown>) {
  await shared.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await write(tx);
  });
}

type PlanNode = Record<string, unknown> & { Plans?: PlanNode[] };
function nodes(root: PlanNode): PlanNode[] {
  return [root, ...(root.Plans ?? []).flatMap(nodes)];
}

/**
 * Run the one statement `read` sent that contains `marker` again, with the plan
 * PostgreSQL caches and with one for the actual values, and return how many
 * rows of `table` each plan read, matching or not.
 */
async function rowsRead(
  grant: Grant,
  marker: string,
  table: string,
  read: () => Promise<unknown>,
): Promise<Record<"generic" | "custom", number>> {
  statements = [];
  await read();
  const found = statements.filter((statement) => statement.query.includes(marker));
  expect(found).toHaveLength(1);
  const { query, parameters } = found[0]!;
  const result = { generic: 0, custom: 0 };
  for (const mode of ["generic", "custom"] as const) {
    await withWorkspaceSubjectRls(client.db, grant.workspaceId, grant.subjectId, async (db) => {
      await db.execute(sql.raw(`set local plan_cache_mode = force_${mode}_plan`));
      await db.execute(sql.raw(`prepare join_key_read as ${query}`));
      try {
        const explained = await db.execute(
          sql.raw(`explain (analyze, buffers, format json)
            execute join_key_read(${parameters.map(sqlParameterLiteral).join(", ")})`),
        );
        const root = (explained[0]!["QUERY PLAN"] as { Plan: PlanNode }[])[0]!.Plan;
        const reads = nodes(root).filter((node) => node["Relation Name"] === table);
        expect(reads.length).toBeGreaterThan(0);
        for (const node of reads) {
          result[mode] +=
            Number(node["Actual Loops"]) *
            (Number(node["Actual Rows"]) +
              Number(node["Rows Removed by Filter"] ?? 0) +
              Number(node["Rows Removed by Join Filter"] ?? 0));
        }
      } finally {
        await db.execute(sql.raw("deallocate join_key_read"));
      }
    });
  }
  return result;
}

const SINCE_START = { afterXact: "0", legacySince: null };

/** A source that has already stored HISTORY events. */
async function busySource(grant: Grant) {
  const { source } = await createEventSource(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    createdBySubjectId: grant.subjectId,
    kind: "workspace",
    name: "Busy source",
    ownerSubjectId: grant.subjectId,
    visibility: "private",
  });
  await force(
    (tx) => tx`insert into inbound_events
        (account_id, workspace_id, source_id, external_id, type, occurred_at, summary)
      select ${grant.accountId}, ${grant.workspaceId}, ${source.id}, gen_random_uuid()::text,
        'turn.completed', now() - interval '1 day', 'An earlier event'
      from generate_series(1, ${HISTORY})`,
  );
  return source;
}

async function markStored(grant: Grant, sourceId: string, externalId: string) {
  await force(
    (tx) => tx`insert into inbound_events
        (account_id, workspace_id, source_id, external_id, type, occurred_at, summary)
      values (${grant.accountId}, ${grant.workspaceId}, ${sourceId}, ${externalId},
        'turn.completed', now(), 'Already stored')`,
  );
}

test("new workspace facts are looked up among the stored events by index", async () => {
  const grant = await workspace();
  const source = await busySource(grant);
  const [fresh, stored] = [crypto.randomUUID(), crypto.randomUUID()];
  await force(
    (tx) => tx`insert into workspace_activity_events
        (workspace_id, id, account_id, type, occurred_at, subject_id)
      select ${grant.workspaceId}, id, ${grant.accountId}, 'usage.threshold.reached', now(),
        ${grant.subjectId}
      from unnest(${[fresh, stored]}::uuid[]) id`,
  );
  await markStored(grant, source.id, stored);
  await shared.admin`analyze inbound_events`;
  await shared.admin`analyze workspace_activity_events`;
  const read = () =>
    listWorkspaceActivityEventsForSource(client.db, {
      workspaceId: grant.workspaceId,
      sourceId: source.id,
      subjectId: grant.subjectId,
      position: { since: new Date(Date.now() - 600_000), ...SINCE_START },
      limit: 500,
    });
  expect((await read()).events.map((event) => event.id)).toEqual([fresh]);
  const rows = await rowsRead(grant, "from workspace_activity_events fact", "inbound_events", read);
  expect(rows.generic).toBeLessThanOrEqual(2);
  expect(rows.custom).toBeLessThanOrEqual(2);
}, 180_000);

test("new recording events are looked up among the stored events by index", async () => {
  const grant = await workspace();
  const source = await busySource(grant);
  const [fresh, stored] = [crypto.randomUUID(), crypto.randomUUID()];
  await force(
    (tx) => tx`insert into recording_events
        (id, account_id, workspace_id, recording_id, owner_subject_id, visibility, type)
      select id, ${grant.accountId}, ${grant.workspaceId}, gen_random_uuid(), ${grant.subjectId},
        'user_private', 'recording.finished'
      from unnest(${[fresh, stored]}::uuid[]) id`,
  );
  await markStored(grant, source.id, stored);
  await shared.admin`analyze inbound_events`;
  await shared.admin`analyze recording_events`;
  const read = () =>
    listWorkspaceRecordingEventsForSource(client.db, {
      workspaceId: grant.workspaceId,
      sourceId: source.id,
      subjectId: grant.subjectId,
      position: { since: new Date(Date.now() - 600_000), ...SINCE_START },
      limit: 500,
    });
  expect((await read()).events.map((event) => event.id)).toEqual([fresh]);
  const rows = await rowsRead(grant, "from recording_events event", "inbound_events", read);
  expect(rows.generic).toBeLessThanOrEqual(2);
  expect(rows.custom).toBeLessThanOrEqual(2);
}, 180_000);

test("the browser and computer sessions that keep a sandbox warm are looked up by ID", async () => {
  const grant = await workspace();
  const [leaseId, groupId] = [crypto.randomUUID(), crypto.randomUUID()];
  const owner = { account_id: grant.accountId, workspace_id: grant.workspaceId };
  await force(async (tx) => {
    await tx`insert into sandbox_leases ${tx({
      ...owner,
      id: leaseId,
      sandbox_group_id: groupId,
      backend: "modal",
      liveness: "warm",
      instance_id: "sb-join-keys",
      expires_at: new Date(Date.now() + 600_000),
    })}`;
    const long = tx`now() - interval '3 hours'`;
    const browsers = await tx<{ id: string }[]>`insert into browser_sessions
        (id, account_id, workspace_id, name, placement_kind, sandbox_group_id,
          controller_host_sandbox_group_id, driver_id, engine, headless, capabilities,
          create_operation_id, created_by_subject_id, last_used_at)
      select gen_random_uuid(), ${grant.accountId}, ${grant.workspaceId}, 'Browser',
        'sandbox_group', ${groupId}, ${groupId}, 'driver', 'chromium', true, '{}'::jsonb,
        gen_random_uuid(), ${grant.subjectId}, ${long}
      from generate_series(1, ${HISTORY}) returning id`;
    const computers = await tx<{ id: string }[]>`insert into computer_sessions
        (id, account_id, workspace_id, name, placement_kind, sandbox_group_id,
          create_operation_id, created_by_subject_id, last_used_at)
      select gen_random_uuid(), ${grant.accountId}, ${grant.workspaceId}, 'Computer',
        'sandbox_group', ${groupId}, gen_random_uuid(), ${grant.subjectId}, ${long}
      from generate_series(1, ${HISTORY}) returning id`;
    const holders = [
      ...browsers.slice(0, 5).map(({ id }) => `browser-session:${id}`),
      ...computers.slice(0, 5).map(({ id }) => `computer-session:${id}`),
      // A holder that names no session must neither fail nor match one.
      "browser-session:not-an-id",
    ];
    await tx`insert into sandbox_lease_holders
        (account_id, workspace_id, lease_id, kind, holder_id, last_heartbeat_at)
      select ${grant.accountId}, ${grant.workspaceId}, ${leaseId}, 'interaction', holder, ${long}
      from unnest(${holders}::text[]) holder`;
    // Only these say when the sandbox was last used: one of each kind.
    await tx`update browser_sessions set last_used_at = now() - interval '45 minutes'
      where id = ${browsers[0]!.id}`;
  });
  for (const table of ["browser_sessions", "computer_sessions", "sandbox_lease_holders"]) {
    await shared.admin`analyze ${shared.admin(table)}`;
  }
  const read = () =>
    countInteractionOnlyWarmLeasesByIdle(client.db, [
      { accountId: grant.accountId, workspaceId: grant.workspaceId, sandboxGroupId: groupId },
    ]);
  // The newest use of any held session decides, whichever kind it is.
  expect(await read()).toEqual({ lt_30m: 0, "30m_2h": 1, "2h_6h": 0, gte_6h: 0 });
  await shared.admin`update computer_sessions set last_used_at = now() - interval '5 minutes'
    where id = (select substr(holder_id, 18)::uuid from sandbox_lease_holders
      where lease_id = ${leaseId} and holder_id like 'computer-session:%' limit 1)`;
  expect(await read()).toEqual({ lt_30m: 1, "30m_2h": 0, "2h_6h": 0, gte_6h: 0 });
  for (const table of ["browser_sessions", "computer_sessions"]) {
    const rows = await rowsRead(grant, "from sandbox_leases lease", table, read);
    expect(rows.generic).toBeLessThanOrEqual(5);
    expect(rows.custom).toBeLessThanOrEqual(5);
  }
}, 180_000);
