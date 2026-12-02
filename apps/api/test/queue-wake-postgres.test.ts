import { afterAll, beforeAll, expect, test } from "bun:test";
import { createDb, sessionListChangesFor, type DbClient } from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { waitFor } from "@opengeni/testing/process";
import { startTemporalScheduleCleanupPump } from "../src/temporal-schedule-cleanup";

// The API's delivery pumps claimed every second on every replica, mostly
// finding nothing. Inserts into their queues now hint on the LISTEN
// connection, so an idle pump claims rarely and still starts new work at once.

let shared: SharedTestDatabase | null = null;
let client: DbClient | null = null;
const accountId = crypto.randomUUID();
const workspaceId = crypto.randomUUID();

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("queue-wake");
  if (!shared && process.env.OPENGENI_REQUIRE_REAL_DB === "1") {
    throw new Error("Queue wake tests require real PostgreSQL");
  }
  if (!shared) return;
  client = createDb(shared.appUrl, { notificationDatabaseUrl: shared.appUrl });
  await shared.admin`insert into managed_accounts(id,name) values(${accountId},'Queue wakes')`;
  await shared.admin`insert into workspaces(id,account_id,name) values(${workspaceId},${accountId},'Queue wakes')`;
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
});

test("every API delivery queue hints when work is inserted", async () => {
  if (!shared) return;
  const rows = await shared.admin<{ table: string; queue: string }[]>`
    select c.relname as table, split_part(encode(t.tgargs, 'escape'), '\\000', 1) as queue
    from pg_trigger t join pg_class c on c.oid = t.tgrelid
    where t.tgfoid = 'opengeni_private.notify_queue_wake_v1()'::regprocedure
    order by c.relname`;
  expect(rows.map((row) => [row.table, row.queue])).toEqual([
    ["memory_slack_publications", "memory_slack"],
    ["native_push_deliveries", "native_push"],
    ["slack_app_home_refreshes", "slack_app_home"],
    ["slack_interaction_inbox", "slack_interaction"],
    ["temporal_schedule_cleanup_outbox", "temporal_schedule_cleanup"],
  ]);
});

test("an idle pump claims rarely, and a queued cleanup still starts at once", async () => {
  if (!shared || !client) return;
  const db = client.db;
  const source = sessionListChangesFor(db)!;
  let heard = false;
  const release = source.subscribeQueueWakes!((event) => {
    if (event.type !== "wake") heard = event.type === "connected";
  });
  await waitFor(() => heard, { timeoutMs: 10_000 });

  // Count the pump's claims.
  let claims = 0;
  const execute = db.execute.bind(db);
  db.execute = ((query: Parameters<typeof db.execute>[0]) => {
    claims += 1;
    return execute(query);
  }) as typeof db.execute;

  const deleted: { id: string; at: number }[] = [];
  const intervalMs = 300;
  const stop = startTemporalScheduleCleanupPump(
    {
      db,
      deleteSchedule: async (id) => {
        deleted.push({ id, at: Date.now() });
      },
    },
    { intervalMs },
  );
  try {
    // Idle for ten intervals: a fixed interval claims 11 times.
    await Bun.sleep(intervalMs * 10);
    expect(claims).toBeGreaterThan(0);
    expect(claims).toBeLessThanOrEqual(6);

    // Backed off to its idle wait, the pump still claims as soon as a cleanup
    // is queued, sooner than the old one-interval wait.
    const queuedAt = Date.now();
    await shared.admin`insert into temporal_schedule_cleanup_outbox
      (account_id, workspace_id, temporal_schedule_id)
      values (${accountId}, ${workspaceId}, 'queue-wake-schedule')`;
    await waitFor(() => deleted.length > 0, { timeoutMs: 5_000 });
    expect(deleted[0]!.id).toBe("queue-wake-schedule");
    expect(deleted[0]!.at - queuedAt).toBeLessThan(intervalMs);
  } finally {
    await stop();
    release();
    db.execute = execute;
  }
});
