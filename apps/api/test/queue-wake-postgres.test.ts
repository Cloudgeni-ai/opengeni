import { afterAll, beforeAll, expect, test } from "bun:test";
import type { ApiRouteDeps } from "@opengeni/core";
import { createDb, sessionListChangesFor, type DbClient } from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { waitFor } from "@opengeni/testing/process";
import { testSettings } from "@opengeni/testing/settings";
import postgres from "postgres";
import { startSlackInteractionPump } from "../src/integrations/slack-interactions/pump";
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
    ["slack_interactions", "slack_delivery"],
    ["temporal_schedule_cleanup_outbox", "temporal_schedule_cleanup"],
    ["workspace_deletion_cleanup_outbox", "workspace_deletion_cleanup"],
  ]);
});

/** A Slack thread bound to a chat. Fixture rows skip their foreign keys. */
async function slackThread(state: "open" | "completed") {
  const sessionId = crypto.randomUUID();
  const interactionId = crypto.randomUUID();
  await shared!.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`insert into slack_interactions
      (id, account_id, workspace_id, connection_id, slack_team_id, slack_channel_id,
       slack_thread_ts, route_key, triggering_provider_event_id, owning_subject_id,
       visibility, session_reservation_id, session_id, terminal_delivery_state)
      values (${interactionId}, ${accountId}, ${workspaceId}, ${crypto.randomUUID()}, 'T1', 'C1',
       ${`${Date.now()}.000`}, 'route', ${`event-${interactionId}`}, 'subject', 'workspace',
       ${sessionId}, ${sessionId}, ${state})`;
  });
  return {
    attempts: async () => {
      const [row] = await shared!.admin<{ attempts: number }[]>`
        select delivery_attempt_count as attempts from slack_interactions where id = ${interactionId}`;
      return row!.attempts;
    },
    /** The chat answers. Writing its event sends no hint. */
    answer: async () => {
      await shared!.admin.begin(async (tx) => {
        await tx`set local session_replication_role = replica`;
        await tx`insert into session_events (account_id, workspace_id, session_id, sequence, type, payload)
          values (${accountId}, ${workspaceId}, ${sessionId}, 1, 'agent.message.completed',
            ${tx.json({ text: "answer" } as never)})`;
      });
      return Date.now();
    },
    /** Reopened, as for a chat an automation wakes: this hints. */
    reopen: async () => {
      await shared!.admin`update slack_interactions set terminal_delivery_state = 'open'
        where id = ${interactionId}`;
    },
    remove: async () => {
      await shared!.admin`delete from slack_interactions where id = ${interactionId}`;
    },
  };
}

/**
 * Far more than one 300 ms interval on a stalled runner, and less than what is
 * left of an idle wait that has backed off for five seconds or more (at least
 * three seconds): a claim within it came from the interval.
 */
const BEFORE_IDLE_CLAIM_MS = 2_500;

async function claimedWithin(thread: { attempts: () => Promise<number> }): Promise<number> {
  const startedAt = Date.now();
  let claimedAt = 0;
  await waitFor(
    async () => {
      if ((await thread.attempts()) > 0) claimedAt ||= Date.now();
      return claimedAt > 0;
    },
    { timeoutMs: 15_000, intervalMs: 20 },
  );
  return claimedAt - startedAt;
}

async function listening(): Promise<() => void> {
  const source = sessionListChangesFor(client!.db)!;
  let heard = false;
  const release = source.subscribeQueueWakes!((event) => {
    if (event.type !== "wake") heard = event.type === "connected";
  });
  await waitFor(() => heard, { timeoutMs: 10_000 });
  return release;
}

test("an idle Slack pump claims a chat's new answer within one interval", async () => {
  if (!shared || !client) return;
  const release = await listening();
  const thread = await slackThread("open");
  const intervalMs = 300;
  const stop = startSlackInteractionPump(
    { db: client.db, settings: testSettings() } as unknown as ApiRouteDeps,
    { intervalMs },
  );
  try {
    // Idle for a while: nothing to post yet.
    await Bun.sleep(intervalMs * 20);
    expect(await thread.attempts()).toBe(0);
    await thread.answer();
    expect(await claimedWithin(thread)).toBeLessThan(BEFORE_IDLE_CLAIM_MS);
  } finally {
    stop();
    release();
    await thread.remove();
  }
}, 60_000);

test("the answer pump waits while no thread is open", async () => {
  if (!shared || !client) return;
  // The runtime holds the open-thread check as migration 1715 and role
  // provisioning grant it (no longer withheld); nothing here grants it.
  const runtime = postgres(shared.appUrl, { max: 1 });
  try {
    const [row] = await runtime`select current_user as role,
      has_function_privilege(to_regprocedure('opengeni_private.slack_interaction_delivery_open_v1()'), 'EXECUTE') as granted`;
    expect(row).toEqual({ role: "opengeni_app", granted: true });
  } finally {
    await runtime.end();
  }
  const release = await listening();
  const thread = await slackThread("completed");
  let checks = 0;
  const db = client.db;
  const execute = db.execute.bind(db);
  db.execute = ((query: Parameters<typeof db.execute>[0]) => {
    checks += 1;
    return execute(query);
  }) as typeof db.execute;
  const intervalMs = 300;
  const stop = startSlackInteractionPump(
    { db, settings: testSettings() } as unknown as ApiRouteDeps,
    { intervalMs },
  );
  try {
    // No thread open: both pumps back off (fixed: 2 pumps x 21 passes, 4 claims each tick).
    await Bun.sleep(intervalMs * 20);
    expect(checks).toBeLessThanOrEqual(20);

    // A thread reopens (hint), then its chat answers (no hint): claimed at the interval.
    await thread.reopen();
    await Bun.sleep(intervalMs * 17);
    await thread.answer();
    expect(await claimedWithin(thread)).toBeLessThan(BEFORE_IDLE_CLAIM_MS);
  } finally {
    stop();
    release();
    db.execute = execute;
    await thread.remove();
  }
}, 60_000);

test("a reopened thread's answer is claimed by its hint, not by the idle wait", async () => {
  if (!shared || !client) return;
  const release = await listening();
  const thread = await slackThread("completed");
  await thread.answer();
  // Only a hint can start a pass within the minute.
  const stop = startSlackInteractionPump(
    { db: client.db, settings: testSettings() } as unknown as ApiRouteDeps,
    { intervalMs: 60_000 },
  );
  try {
    // Let the passes at the start end.
    await Bun.sleep(1_000);
    expect(await thread.attempts()).toBe(0);
    await thread.reopen();
    await waitFor(async () => (await thread.attempts()) > 0, { timeoutMs: 30_000 });
  } finally {
    stop();
    release();
    await thread.remove();
  }
}, 60_000);

/** Runs the cleanup pump over real hints, counting its claims and recording what it deletes. */
async function withCleanupPump(
  intervalMs: number,
  run: (pump: { claims: () => number; deleted: string[] }) => Promise<void>,
): Promise<void> {
  const db = client!.db;
  const release = await listening();
  let claims = 0;
  const execute = db.execute.bind(db);
  db.execute = ((query: Parameters<typeof db.execute>[0]) => {
    claims += 1;
    return execute(query);
  }) as typeof db.execute;
  const deleted: string[] = [];
  const stop = startTemporalScheduleCleanupPump(
    { db, deleteSchedule: async (id) => void deleted.push(id) },
    { intervalMs },
  );
  try {
    await run({ claims: () => claims, deleted });
  } finally {
    await stop();
    release();
    db.execute = execute;
  }
}

test("an idle pump claims rarely", async () => {
  if (!shared || !client) return;
  const intervalMs = 300;
  await withCleanupPump(intervalMs, async (pump) => {
    const startedAt = Date.now();
    await Bun.sleep(intervalMs * 10);
    // A fixed interval claims once per interval, however long the sleep really took.
    const intervals = (Date.now() - startedAt) / intervalMs;
    expect(pump.claims()).toBeGreaterThan(0);
    expect(pump.claims()).toBeLessThanOrEqual(intervals * 0.6);
  });
}, 60_000);

test("a queued cleanup is started by its hint, not by the idle wait", async () => {
  if (!shared || !client) return;
  // Only a hint can start a pass within the minute.
  await withCleanupPump(60_000, async (pump) => {
    // Let the passes at the start end: one, and one for the connected listener.
    await waitFor(() => pump.claims() > 0, { timeoutMs: 10_000 });
    await Bun.sleep(1_000);
    await shared!.admin`insert into temporal_schedule_cleanup_outbox
      (account_id, workspace_id, temporal_schedule_id)
      values (${accountId}, ${workspaceId}, 'queue-wake-schedule')`;
    await waitFor(() => pump.deleted.length > 0, { timeoutMs: 30_000 });
    expect(pump.deleted).toEqual(["queue-wake-schedule"]);
  });
}, 60_000);
