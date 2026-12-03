import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { OPENGENI_DELIVERY_ID_HEADER } from "@opengeni/contracts";
import {
  createDb,
  encryptEnvironmentValue,
  QUEUE_DUE_WAKE_TRIGGERS,
  QUEUE_EARLIEST_DUE_QUEUES,
  queueEarliestDue,
  queueWakeTriggersInstalled,
  sessionListChangesFor,
  type DbClient,
} from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { waitFor } from "@opengeni/testing/process";
import { testSettings } from "@opengeni/testing/settings";
import postgres from "postgres";
import {
  drainWorkspaceWebhookDeliveries,
  startWorkspaceWebhookDispatchPump,
  type WorkspaceWebhookDispatchDeps,
} from "../src/workspace-webhook-dispatch";

// The webhook, automation event, app sync, event subscription, account
// deletion and scheduled-task lifecycle pumps polled every 2 to 30 s on every
// replica. Each write that makes their work due now hints with its due time
// (migration 1714): an idle pump sleeps, and a webhook delivery is still sent
// no later than the old 2 s poll would have sent it.

let shared: SharedTestDatabase | null = null;
let client: DbClient | null = null;
const accountId = crypto.randomUUID();
const workspaceId = crypto.randomUUID();
const webhookId = crypto.randomUUID();
const organizationWebhookId = crypto.randomUUID();
const keyBytes = randomBytes(32);
const settings = testSettings({ environmentsEncryptionKey: keyBytes.toString("base64") });
/** The old pump's poll interval: a delivery waited up to this long after it was due. */
const OLD_POLL_MS = 2_000;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("idle-pump-wakes");
  if (!shared && process.env.OPENGENI_REQUIRE_REAL_DB === "1") {
    throw new Error("Idle pump wake tests require real PostgreSQL");
  }
  if (!shared) return;
  client = createDb(shared.appUrl, { notificationDatabaseUrl: shared.appUrl });
  const secret = encryptEnvironmentValue(keyBytes, "whsec_test");
  await shared.admin`insert into managed_accounts(id,name) values(${accountId},'Idle pumps')`;
  await shared.admin`insert into workspaces(id,account_id,name) values(${workspaceId},${accountId},'Idle pumps')`;
  await shared.admin`insert into workspace_webhooks(id,account_id,workspace_id,url,secret_encrypted,event_types)
    values(${webhookId},${accountId},${workspaceId},'https://hooks.example/workspace',${secret},'{turn.completed}')`;
  await shared.admin`insert into organization_webhooks(id,account_id,url,secret_encrypted,event_types)
    values(${organizationWebhookId},${accountId},'https://hooks.example/organization',${secret},'{turn.completed}')`;
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
});

/** A webhook receiver that records when each delivery arrives and can fail it. */
function receiver() {
  const arrivals = new Map<string, number[]>();
  const failOnce = new Set<string>();
  const fetch = (async (_url: string, init: RequestInit) => {
    const deliveryId = new Headers(init.headers).get(OPENGENI_DELIVERY_ID_HEADER)!;
    arrivals.set(deliveryId, [...(arrivals.get(deliveryId) ?? []), Date.now()]);
    if (failOnce.delete(deliveryId)) return new Response("busy", { status: 503 });
    return new Response(null, { status: 204 });
  }) as unknown as WorkspaceWebhookDispatchDeps["fetch"];
  return {
    fetch,
    failOnce: (deliveryId: string) => failOnce.add(deliveryId),
    arrivals: (deliveryId: string) => arrivals.get(deliveryId) ?? [],
    async arrived(deliveryId: string, count = 1): Promise<number> {
      await waitFor(() => (arrivals.get(deliveryId)?.length ?? 0) >= count, {
        timeoutMs: 20_000,
        intervalMs: 5,
      });
      return arrivals.get(deliveryId)![count - 1]!;
    },
  };
}

async function queueDelivery(lane: "workspace" | "organization"): Promise<string> {
  const id = crypto.randomUUID();
  const table =
    lane === "workspace" ? "workspace_webhook_deliveries" : "organization_webhook_deliveries";
  const hook = lane === "workspace" ? webhookId : organizationWebhookId;
  await shared!.admin`insert into ${shared!.admin(table)}
    (id, account_id, workspace_id, webhook_id, event_id, event_type, payload)
    values (${id}, ${accountId}, ${workspaceId}, ${hook}, ${crypto.randomUUID()}, 'turn.completed',
      ${shared!.admin.json({ type: "turn.completed" } as never)})`;
  return id;
}

async function listening(db: DbClient): Promise<void> {
  const source = sessionListChangesFor(db.db)!;
  let heard = false;
  const release = source.subscribeQueueWakes!((event) => {
    if (event.type !== "wake") heard = event.type === "connected";
  });
  await waitFor(() => heard, { timeoutMs: 10_000 });
  release();
}

test("every hint trigger of migration 1714 is installed and the runtime role sees it", async () => {
  if (!shared || !client) return;
  for (const triggers of Object.values(QUEUE_DUE_WAKE_TRIGGERS)) {
    expect(await queueWakeTriggersInstalled(client.db, triggers)).toBe(true);
  }
  expect(await queueWakeTriggersInstalled(client.db, ["no_such_trigger_v1"])).toBe(false);
  const rows = await shared.admin<{ queue: string }[]>`
    select distinct split_part(encode(t.tgargs, 'escape'), '\\000', 1) as queue
    from pg_trigger t
    where t.tgfoid = 'opengeni_private.notify_queue_due_v1()'::regprocedure
    order by 1`;
  expect(rows.map((row) => row.queue)).toEqual([
    "account_deletion",
    "app_sync",
    "event_subscription",
    "event_trigger",
    "scheduled_task_lifecycle",
    "usage_maintenance",
    "workspace_webhook",
  ]);
});

/**
 * Each write that makes a pump's work due, with the hint it must send. Fixture
 * rows skip foreign keys (their user triggers stay on) so each write is the
 * smallest that exercises its trigger.
 */
test("each write that makes work due hints its queue with when it is due", async () => {
  if (!shared) return;
  const tables = [
    "app_sync_queue",
    "mcp_event_subscriptions",
    "event_source_feeds",
    "account_deletion_requests",
    "scheduled_task_schedule_outbox",
    "scheduled_task_runs",
    "scheduled_tasks",
    "scheduled_task_event_settings",
    "scheduled_task_blocker_reviews",
    "opengeni_private.usage_maintenance_due",
  ];
  const listener = postgres(shared.adminUrl, { max: 1 });
  const heard: Array<{ queue: string; in?: number; schema?: string }> = [];
  await listener.listen("opengeni_queue_wakes", (payload) => heard.push(JSON.parse(payload)));
  const expectHint = async (queue: string, write: () => Promise<unknown>, dueInMs?: number) => {
    heard.length = 0;
    await write();
    await waitFor(() => heard.some((hint) => hint.queue === queue), { timeoutMs: 5_000 });
    const hint = heard.find((entry) => entry.queue === queue)!;
    if (dueInMs === undefined) expect(hint.in).toBeUndefined();
    else {
      expect(hint.in).toBeGreaterThan(dueInMs - 1_000);
      expect(hint.in).toBeLessThanOrEqual(dueInMs);
    }
    return hint;
  };
  const expectQuiet = async (write: () => Promise<unknown>) => {
    heard.length = 0;
    await write();
    await Bun.sleep(300);
    expect(heard).toEqual([]);
  };
  const sql = shared.admin;
  try {
    // Only the hint triggers run: rows here skip their foreign keys and admission checks.
    for (const table of tables) {
      await sql.unsafe(`alter table ${table} disable trigger all`);
      const hints = await sql<{ name: string }[]>`
        select t.tgname as name from pg_catalog.pg_trigger t
        join pg_catalog.pg_proc p on p.oid = t.tgfoid
        where t.tgrelid = ${table}::regclass and p.proname = 'notify_queue_due_v1'`;
      for (const { name } of hints) await sql.unsafe(`alter table ${table} enable trigger ${name}`);
    }
    const taskId = crypto.randomUUID();
    const runId = crypto.randomUUID();

    // App sync: a queued run is due at once; taking its lease never hints.
    await expectHint(
      "app_sync",
      () =>
        sql`insert into app_sync_queue (run_id, account_id, workspace_id, task_id)
        values (${runId}, ${accountId}, ${workspaceId}, ${taskId})`,
    );
    await expectQuiet(
      () =>
        sql`update app_sync_queue set lease_until = now() + interval '1 minute' where run_id = ${runId}`,
    );
    await expectHint(
      "app_sync",
      () => sql`update app_sync_queue set lease_until = null where run_id = ${runId}`,
    );

    // MCP subscriptions and source feeds: released with their next action time.
    const subscriptionId = crypto.randomUUID();
    await expectHint(
      "event_subscription",
      () =>
        sql`insert into mcp_event_subscriptions (id, account_id, workspace_id, source_id, stream_key, event_name)
        values (${subscriptionId}, ${accountId}, ${workspaceId}, ${crypto.randomUUID()},
          ${"a".repeat(64)}, 'created')`,
    );
    await expectQuiet(
      () =>
        sql`update mcp_event_subscriptions set lease_until = now() + interval '1 minute'
        where id = ${subscriptionId}`,
    );
    await expectHint(
      "event_subscription",
      () =>
        sql`update mcp_event_subscriptions set lease_until = null,
          next_action_at = now() + interval '30 seconds' where id = ${subscriptionId}`,
      30_000,
    );
    const feedId = crypto.randomUUID();
    await expectHint(
      "event_subscription",
      () =>
        sql`insert into event_source_feeds (source_id, account_id, workspace_id, next_action_at)
        values (${feedId}, ${accountId}, ${workspaceId}, now() + interval '15 seconds')`,
      15_000,
    );
    // A feed's claim sets its lease and next action together: quiet.
    await expectQuiet(
      () =>
        sql`update event_source_feeds set lease_until = now() + interval '1 minute',
        next_action_at = now() + interval '1 minute' where source_id = ${feedId}`,
    );

    // Account deletion: each dispatch check time.
    const requestId = crypto.randomUUID();
    await expectHint(
      "account_deletion",
      () =>
        sql`insert into account_deletion_requests (id, auth_user_id, identity_id, subject_id, operation_id, plan)
        values (${requestId}, 'user', ${crypto.randomUUID()}, 'user:user', ${crypto.randomUUID()}, '[]')`,
    );
    await expectHint(
      "account_deletion",
      () =>
        sql`update account_deletion_requests
          set next_dispatch_check_at = clock_timestamp() + interval '2 minutes' where id = ${requestId}`,
      120_000,
    );
    await expectQuiet(
      () =>
        sql`update account_deletion_requests set workflow_finished_at = now(),
        next_dispatch_check_at = now() where id = ${requestId}`,
    );

    // Automation events: only the due time is read.
    await expectHint(
      "event_trigger",
      () =>
        sql`insert into scheduled_task_event_settings (task_id, account_id, workspace_id, dispatch_due_at)
        values (${taskId}, ${accountId}, ${workspaceId}, now() + interval '3 seconds')`,
      3_000,
    );
    // Matching again while already due changes nothing: quiet.
    await expectQuiet(
      () =>
        sql`update scheduled_task_event_settings
        set dispatch_due_at = coalesce(dispatch_due_at, now()) where task_id = ${taskId}`,
    );
    // The dispatcher clearing it is quiet; a start retry's time hints.
    await expectQuiet(
      () =>
        sql`update scheduled_task_event_settings set dispatch_due_at = null where task_id = ${taskId}`,
    );
    await expectHint(
      "event_trigger",
      () =>
        sql`update scheduled_task_event_settings set dispatch_due_at = now() + interval '10 seconds'
          where task_id = ${taskId}`,
      10_000,
    );
    await expectHint(
      "scheduled_task_lifecycle",
      () =>
        sql`update scheduled_task_event_settings set completed_at = now(), once = true
        where task_id = ${taskId}`,
    );

    // Scheduled-task lifecycle.
    await expectHint(
      "scheduled_task_lifecycle",
      () =>
        sql`insert into scheduled_task_schedule_outbox (task_id, account_id, workspace_id, temporal_schedule_id, next_attempt_at)
        values (${taskId}, ${accountId}, ${workspaceId}, 'schedule', now() + interval '20 seconds')`,
      20_000,
    );
    const scheduledTaskId = crypto.randomUUID();
    await expectQuiet(
      () =>
        sql`insert into scheduled_tasks (id, account_id, workspace_id, name, schedule, temporal_schedule_id,
          agent_config, execution_digest)
        values (${scheduledTaskId}, ${accountId}, ${workspaceId}, 'Nightly', '{"type":"manual"}',
          'schedule-nightly', '{}', ${"0".repeat(64)})`,
    );
    // A run that ends (inserted already ended, or updated to it) may exhaust its task.
    const scheduledRunId = crypto.randomUUID();
    await expectQuiet(
      () =>
        sql`insert into scheduled_task_runs (id, task_id, trigger_type, account_id, workspace_id, action_kind)
        values (${scheduledRunId}, ${scheduledTaskId}, 'scheduled', ${accountId}, ${workspaceId}, 'app_sync')`,
    );
    await expectHint(
      "scheduled_task_lifecycle",
      () => sql`update scheduled_task_runs set status = 'succeeded' where id = ${scheduledRunId}`,
    );
    await expectHint(
      "scheduled_task_lifecycle",
      () =>
        sql`insert into scheduled_task_runs (task_id, trigger_type, account_id, workspace_id, status)
        values (${scheduledTaskId}, 'event', ${accountId}, ${workspaceId}, 'skipped')`,
    );
    await expectQuiet(
      () =>
        sql`insert into scheduled_task_runs (task_id, trigger_type, account_id, workspace_id, status)
        values (${scheduledTaskId}, 'manual', ${accountId}, ${workspaceId}, 'failed')`,
    );
    // A blocker review with a pending notice.
    await expectHint(
      "scheduled_task_lifecycle",
      () =>
        sql`insert into scheduled_task_blocker_reviews (task_id, account_id, workspace_id, notice_pending,
          notice_session_id, notice_key)
        values (${scheduledTaskId}, ${accountId}, ${workspaceId}, 'withdraw', ${crypto.randomUUID()}, 'notice-1')`,
    );
    // Usage maintenance: an allowance's due time hints with its data schema
    // (read from the row, like the due time, without converting the row);
    // session receipts, which change every turn, don't.
    const allowance = await expectHint(
      "usage_maintenance",
      () =>
        sql`insert into opengeni_private.usage_maintenance_due
          (data_schema, kind, workspace_id, source_id, due_at, account_id)
        values ('public', 'allowance', ${workspaceId}, 'allowance-1', now() + interval '40 seconds', ${accountId})`,
      40_000,
    );
    expect(allowance.schema).toBe("public");
    await expectQuiet(
      () =>
        sql`insert into opengeni_private.usage_maintenance_due
          (data_schema, kind, workspace_id, source_id, due_at, account_id)
        values ('public', 'session_receipt', ${workspaceId}, 'receipt-1', now() + interval '1 minute', ${accountId})`,
    );
    await expectQuiet(
      () =>
        sql`update opengeni_private.usage_maintenance_due set due_at = now() + interval '2 minutes'
        where source_id = 'receipt-1'`,
    );

    // Pausing or deleting the task.
    await expectHint(
      "scheduled_task_lifecycle",
      () => sql`update scheduled_tasks set status = 'paused' where id = ${scheduledTaskId}`,
    );
    await expectHint(
      "scheduled_task_lifecycle",
      () => sql`update scheduled_tasks set deleted_at = now() where id = ${scheduledTaskId}`,
    );
  } finally {
    for (const table of tables) await sql.unsafe(`alter table ${table} enable trigger all`);
    await listener.end();
  }
}, 30_000);

test("an idle webhook pump sends each newly due delivery no later than the old 2 s poll", async () => {
  if (!shared || !client) return;
  await listening(client);
  const hooks = receiver();
  let passes = 0;
  const stop = startWorkspaceWebhookDispatchPump(
    { db: client.db, settings, fetch: hooks.fetch },
    {
      drain: async (deps) => {
        passes += 1;
        return await drainWorkspaceWebhookDeliveries(deps);
      },
    },
  );
  const latencies: Record<string, number> = {};
  try {
    // Idle: it backs off (2, 4, 8, 16 s ...) instead of claiming every 2 s.
    await Bun.sleep(15_000);
    expect(passes).toBeLessThanOrEqual(5);

    // A new delivery (event webhooks, usage notices) is sent at once.
    let queuedAt = Date.now();
    const fresh = await queueDelivery("workspace");
    latencies["new workspace delivery"] = (await hooks.arrived(fresh)) - queuedAt;
    await Bun.sleep(5_000);
    queuedAt = Date.now();
    const organization = await queueDelivery("organization");
    latencies["new organization delivery"] = (await hooks.arrived(organization)) - queuedAt;

    // A failed attempt is retried when its backoff (5 s) ends.
    await Bun.sleep(5_000);
    const failing = crypto.randomUUID();
    hooks.failOnce(failing);
    await shared.admin`insert into workspace_webhook_deliveries
      (id, account_id, workspace_id, webhook_id, event_id, event_type, payload)
      values (${failing}, ${accountId}, ${workspaceId}, ${webhookId}, ${crypto.randomUUID()},
        'turn.completed', ${shared.admin.json({} as never)})`;
    const failedAt = await hooks.arrived(failing);
    // Its retry time, once the failed attempt is settled.
    let due = new Date(0);
    await waitFor(
      async () => {
        const [row] = await shared!.admin<{ due: Date; error: string | null }[]>`
          select next_attempt_at as due, last_error as error
          from workspace_webhook_deliveries where id = ${failing}`;
        due = row!.due;
        return row!.error !== null;
      },
      { timeoutMs: 5_000, intervalMs: 20 },
    );
    const retriedAt = await hooks.arrived(failing, 2);
    latencies["retry after its due time"] = retriedAt - due.getTime();
    expect(retriedAt - failedAt).toBeGreaterThanOrEqual(4_900);

    // A redelivery reopens a settled delivery.
    await Bun.sleep(5_000);
    queuedAt = Date.now();
    await shared.admin`update workspace_webhook_deliveries
      set delivered_at = null, failed_at = null, attempts = 0, claim_id = null, claim_until = null,
        next_attempt_at = now()
      where id = ${fresh}`;
    latencies["redelivery"] = (await hooks.arrived(fresh, 2)) - queuedAt;

    // A delivery that waited while its webhook was off goes out when it is on.
    await shared.admin`update workspace_webhooks set enabled = false where id = ${webhookId}`;
    const held = await queueDelivery("workspace");
    await Bun.sleep(5_000);
    expect(hooks.arrivals(held)).toEqual([]);
    queuedAt = Date.now();
    await shared.admin`update workspace_webhooks set enabled = true where id = ${webhookId}`;
    latencies["webhook enabled again"] = (await hooks.arrived(held)) - queuedAt;
  } finally {
    await stop();
  }
  console.info("Webhook time to dispatch (ms):", latencies);
  for (const [kind, latency] of Object.entries(latencies)) {
    // At once (a hint-driven pass, ≤ 200 ms after the last) or, for a retry,
    // within the clock-skew slack of its due time; the old poll took up to 2 s.
    expect({ kind, ok: latency < OLD_POLL_MS / 2 }).toEqual({ kind, ok: true });
  }
}, 120_000);

const earliestDueReader = "opengeni_private.queue_earliest_due_v1(text)";

test("each pump reads when its work next comes due, once the reader is granted", async () => {
  if (!shared || !client) return;
  // Withheld for one release: the runtime reads nothing, and the pump's idle cap covers it.
  for (const queue of QUEUE_EARLIEST_DUE_QUEUES) {
    expect(await queueEarliestDue(client.db, queue)).toBeNull();
  }
  await shared.admin.unsafe(`grant execute on function ${earliestDueReader} to opengeni_app`);
  const sql = shared.admin;
  const ids = { org: crypto.randomUUID(), task: crypto.randomUUID(), feed: crypto.randomUUID() };
  try {
    for (const queue of QUEUE_EARLIEST_DUE_QUEUES) {
      // Every branch runs as the runtime (nothing may be due later yet).
      const due = await queueEarliestDue(client.db, queue);
      if (due !== null) expect(due.getTime()).toBeGreaterThan(Date.now() - 1_000);
    }
    await sql`insert into organization_webhook_deliveries
      (id, account_id, workspace_id, webhook_id, event_id, event_type, payload, next_attempt_at)
      values (${ids.org}, ${accountId}, ${workspaceId}, ${organizationWebhookId}, ${crypto.randomUUID()},
        'turn.completed', ${sql.json({} as never)}, now() + interval '7 days')`;
    // A session receipt never makes the webhook pump due; an allowance does.
    await sql`insert into opengeni_private.usage_maintenance_due
        (data_schema, kind, workspace_id, source_id, due_at, account_id)
      values (current_schema(), 'session_receipt', ${workspaceId}, 'receipt-due', now() + interval '1 day', ${accountId}),
        (current_schema(), 'allowance', ${workspaceId}, 'allowance-due', now() + interval '3 days', ${accountId})`;
    const webhook = await queueEarliestDue(client.db, "workspace_webhook");
    expect(Math.round((webhook!.getTime() - Date.now()) / 86_400_000)).toBe(3);
    await sql.unsafe(`alter table scheduled_task_event_settings disable trigger all`);
    await sql.unsafe(`alter table event_source_feeds disable trigger all`);
    try {
      await sql`insert into scheduled_task_event_settings (task_id, account_id, workspace_id, dispatch_due_at)
        values (${ids.task}, ${accountId}, ${workspaceId}, now() + interval '2 hours')`;
      await sql`insert into event_source_feeds (source_id, account_id, workspace_id, next_action_at)
        values (${ids.feed}, ${accountId}, ${workspaceId}, now() + interval '5 hours')`;
    } finally {
      await sql.unsafe(`alter table scheduled_task_event_settings enable trigger all`);
      await sql.unsafe(`alter table event_source_feeds enable trigger all`);
    }
    const automation = await queueEarliestDue(client.db, "event_trigger");
    expect(Math.round((automation!.getTime() - Date.now()) / 3_600_000)).toBe(2);
    // Earlier tests left subscriptions due sooner: the earliest is no later than this feed.
    const subscription = await queueEarliestDue(client.db, "event_subscription");
    expect(subscription!.getTime()).toBeGreaterThan(Date.now());
    expect(subscription!.getTime()).toBeLessThanOrEqual(Date.now() + 5 * 3_600_000);
  } finally {
    await sql`delete from organization_webhook_deliveries where id = ${ids.org}`;
    await sql`delete from opengeni_private.usage_maintenance_due where source_id in ('receipt-due', 'allowance-due')`;
    await sql`delete from scheduled_task_event_settings where task_id = ${ids.task}`;
    await sql`delete from event_source_feeds where source_id = ${ids.feed}`;
    await sql.unsafe(`revoke execute on function ${earliestDueReader} from opengeni_app`);
  }
});

test("a pump that starts after a retry was hinted still sends it when it is due", async () => {
  if (!shared || !client) return;
  await shared.admin.unsafe(`grant execute on function ${earliestDueReader} to opengeni_app`);
  const hooks = receiver();
  // A retry due in 9 s, hinted while no pump listened (a deploy, a
  // reconnect). Backing off (4, then 8 s) the pump would next look at 12 s.
  const id = crypto.randomUUID();
  await shared.admin`insert into workspace_webhook_deliveries
    (id, account_id, workspace_id, webhook_id, event_id, event_type, payload, next_attempt_at)
    values (${id}, ${accountId}, ${workspaceId}, ${webhookId}, ${crypto.randomUUID()},
      'turn.completed', ${shared.admin.json({} as never)}, now() + interval '9 seconds')`;
  const [{ due }] = await shared.admin<{ due: Date }[]>`
    select next_attempt_at as due from workspace_webhook_deliveries where id = ${id}`;
  const stop = startWorkspaceWebhookDispatchPump({ db: client.db, settings, fetch: hooks.fetch });
  try {
    const latency = (await hooks.arrived(id)) - due!.getTime();
    console.info(
      "Webhook retry hinted before the pump started, sent after its due time (ms):",
      latency,
    );
    expect(latency).toBeLessThan(OLD_POLL_MS / 2);
  } finally {
    await stop();
    await shared.admin.unsafe(`revoke execute on function ${earliestDueReader} from opengeni_app`);
  }
}, 60_000);

test("without its hint triggers the pump keeps the 2 s poll", async () => {
  if (!shared) return;
  // A binary that starts before migration 1714 has run.
  await shared.admin`drop trigger workspace_webhook_deliveries_due_insert_v1 on workspace_webhook_deliveries`;
  // Its own connection: hint readiness is remembered per database client.
  const fresh = createDb(shared.appUrl, { notificationDatabaseUrl: shared.appUrl });
  const hooks = receiver();
  let passes = 0;
  const stop = startWorkspaceWebhookDispatchPump(
    { db: fresh.db, settings, fetch: hooks.fetch },
    {
      drain: async (deps) => {
        passes += 1;
        return await drainWorkspaceWebhookDeliveries(deps);
      },
    },
  );
  try {
    await listening(fresh);
    await Bun.sleep(12_000);
    expect(passes).toBeGreaterThanOrEqual(5);
    const queuedAt = Date.now();
    const delivery = await queueDelivery("workspace");
    expect((await hooks.arrived(delivery)) - queuedAt).toBeLessThan(OLD_POLL_MS + 500);
  } finally {
    await stop();
    await fresh.close();
  }
}, 60_000);
