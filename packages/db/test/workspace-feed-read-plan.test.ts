import { afterAll, beforeAll, expect, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { sql } from "drizzle-orm";
import { bootstrapWorkspace, createDb, createEventSource } from "../src";
import {
  listWorkspaceActivityEventsForSource,
  listWorkspaceRecordingEventsForSource,
} from "../src/event-source-feeds";

// A feed read asks of a handful of facts whether its source has stored them.
// That must not read the events every source has stored since it began.

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("workspace-feed-read-plan");
  if (!acquired) throw new Error("PostgreSQL application-role plan fixture unavailable");
  shared = acquired;
  client = createDb(shared.appUrl, { max: 1 });
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

const FACTS = 50;
const STORED = 20;
const STORED_BEFORE = 30_000;

async function scans() {
  const [row] = await shared.admin<{ looked_up: number; read_through: number }[]>`
    select idx_scan::int as looked_up, seq_scan::int as read_through
    from pg_stat_user_tables where relname = 'inbound_events'`;
  return row!;
}

test("a feed read looks its facts up among the stored events", async () => {
  const suffix = crypto.randomUUID();
  const subjectId = `feed-plan-${suffix}`;
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: suffix,
    accountName: "Feed plans",
    workspaceExternalSource: "test",
    workspaceExternalId: suffix,
    workspaceName: "Feed plans",
    subjectId,
  });
  const { accountId } = access.workspaceGrants[0]!;
  const workspaceId = access.workspaceGrants[0]!.workspaceId!;
  const { source } = await createEventSource(client.db, {
    accountId,
    workspaceId,
    createdBySubjectId: subjectId,
    kind: "workspace",
    name: "This workspace",
    ownerSubjectId: subjectId,
    visibility: "private",
  });
  const sourceId = source.id;
  // Written by the harness administrator with writer triggers off: what the
  // source stored long ago, and as many new facts of each kind, of which it has
  // stored some.
  await shared.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`
      insert into workspace_activity_events
        (id, account_id, workspace_id, type, occurred_at, subject_id)
      select gen_random_uuid(), ${accountId}, ${workspaceId}, 'usage.threshold', now(), ${subjectId}
      from generate_series(1, ${FACTS})`;
    await tx`
      insert into recording_events
        (account_id, workspace_id, recording_id, owner_subject_id, visibility, type)
      select ${accountId}, ${workspaceId}, gen_random_uuid(), ${subjectId}, 'user_private',
        'recording.started'
      from generate_series(1, ${FACTS})`;
    await tx`
      insert into inbound_events
        (account_id, workspace_id, source_id, external_id, type, occurred_at, summary)
      select ${accountId}, ${workspaceId}, ${sourceId}, id, 'turn.completed', now(), 'Stored'
      from (
        select gen_random_uuid()::text as id from generate_series(1, ${STORED_BEFORE})
        union all
        (select id::text from workspace_activity_events where workspace_id = ${workspaceId}
          order by id limit ${STORED})
        union all
        (select id::text from recording_events where workspace_id = ${workspaceId}
          order by id limit ${STORED})
      ) stored`;
    // Neither another source's copy nor one of a stream counts as stored.
    await tx`
      insert into inbound_events
        (account_id, workspace_id, source_id, stream_key, external_id, type, occurred_at, summary)
      select ${accountId}, ${workspaceId}, copy.source_id, copy.stream_key, fact.id,
        'turn.completed', now(), 'Stored'
      from (
        select id::text as id from workspace_activity_events where workspace_id = ${workspaceId}
        union all
        select id::text from recording_events where workspace_id = ${workspaceId}
      ) fact
      cross join (values (gen_random_uuid(), ''), (${sourceId}::uuid, 'a stream'))
        copy (source_id, stream_key)`;
  });
  await shared.admin`analyze inbound_events, workspace_activity_events, recording_events`;

  for (const [read, table] of [
    [listWorkspaceActivityEventsForSource, "workspace_activity_events"],
    [listWorkspaceRecordingEventsForSource, "recording_events"],
  ] as const) {
    const facts = await shared.admin<{ id: string }[]>`
      select id from ${shared.admin(table)} where workspace_id = ${workspaceId} order by id`;
    const unstored = facts.slice(STORED).map(({ id }) => id);
    expect(unstored).toHaveLength(FACTS - STORED);
    const before = await scans();
    const { events } = await read(client.db, {
      workspaceId,
      sourceId,
      subjectId,
      position: { since: new Date(Date.now() - 600_000), afterXact: "0", legacySince: null },
      limit: 200,
    });
    expect(events.map(({ id }) => id).sort()).toEqual(unstored);
    // The pool's only connection reports what it scanned with its next statement.
    await client.db.execute(sql`select pg_stat_force_next_flush()`);
    const after = await scans();
    expect([read.name, after.read_through - before.read_through]).toEqual([read.name, 0]);
    expect(after.looked_up - before.looked_up).toBe(FACTS);
  }
}, 180_000);
