import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { sql } from "drizzle-orm";
import postgres from "postgres";
import {
  createDb,
  ensureManagedAccessForUser,
  withRlsContext,
  upsertOrganizationPlan,
  grantPlanCreditPeriod,
  type DbClient,
} from "../src";
import { rawRows } from "../src/database";
import {
  claimBillingCreditNotification,
  billingCreditWorkspacePath,
  type BillingCreditMessageContext,
  enqueueBillingCreditNotification,
  evaluateBillingCreditAlerts,
  getBillingAlertSettings,
  updateBillingAlertSettings,
  listBillingCreditNotifications,
  markBillingCreditNotificationRead,
  settleBillingCreditNotification,
  withBillingCreditDeliveryAuthority,
  unusualCreditSpend,
} from "../src/billing-credit-notifications";
import { assertRuntimeDatabasePosture } from "../src/runtime-posture";
import { executeMigrationFile, parseBatchedBackfillMigration } from "../src/migrate";
import {
  loadRuntimePostureBaseline,
  readRuntimePostureBaseline,
} from "../../../scripts/runtime-posture-baseline";
import { resolve } from "node:path";

let fixture: RestrictedRuntimeTestDatabase | null = null;
let client: DbClient | null = null;
beforeAll(async () => {
  fixture = await acquireRestrictedRuntimeTestDatabase("credit-alerts", "credit_alerts_data");
  if (!fixture) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") throw new Error("PostgreSQL required");
    return;
  }
  client = createDb(fixture.appUrl, { max: 4, searchPath: fixture.schema });
}, 180_000);
afterAll(async () => {
  await client?.close();
  await fixture?.release();
}, 180_000);

async function account() {
  const userId = crypto.randomUUID();
  await fixture!
    .admin`insert into auth_users(id,name,email,email_verified) values(${userId},'Credit owner',${`${userId}@example.test`},true)`;
  const access = await ensureManagedAccessForUser(client!.db, {
    userId,
    email: `${userId}@example.test`,
    name: "Credit owner",
  });
  return { accountId: access.defaultAccountId!, subjectId: `user:${userId}`, userId };
}
async function ledger(
  accountId: string,
  amount: number,
  type = "grant",
  agoHours = 0,
  scope: string[] | null = null,
) {
  await fixture!
    .admin`insert into credit_ledger_entries(account_id,amount_micros,type,source_type,source_id,idempotency_key,eligible_model_ids,created_at)
    values(${accountId},${amount},${type},'credit-alert-test',${crypto.randomUUID()},${crypto.randomUUID()},${scope},clock_timestamp()-${agoHours}*interval '1 hour')`;
}
async function due(accountId: string) {
  await withRlsContext(client!.db, { accountId }, async (tx) => {
    await tx.execute(
      sql`update billing_credit_alert_settings set checked_at=null where account_id=${accountId}::uuid`,
    );
  });
}
/** The previous sample was `minutes` ago, as when accounts are sampled in turns. */
async function sampledAgo(accountId: string, minutes: number) {
  await withRlsContext(client!.db, { accountId }, async (tx) => {
    await tx.execute(
      sql`update billing_credit_alert_settings set checked_at=clock_timestamp()-${minutes}*interval '1 minute' where account_id=${accountId}::uuid`,
    );
  });
}
/** Usage debits as [hours ago, dollars], in one statement. */
async function usage(accountId: string, entries: [agoHours: number, dollars: number][]) {
  await fixture!
    .admin`insert into credit_ledger_entries(account_id,amount_micros,type,source_type,source_id,idempotency_key,created_at)
    select ${accountId}::uuid,-round(e.dollars*1000000)::bigint,'model_usage_debit','credit-alert-test',gen_random_uuid()::text,
      gen_random_uuid()::text,clock_timestamp()-e.ago*interval '1 hour'
    from unnest(${entries.map(([ago]) => ago)}::float8[],${entries.map(([, dollars]) => dollars)}::float8[]) as e(ago,dollars)`;
}
/** A week of ordinary working-hours use: about $30 a day in bursts of $10 to
 * $15 an hour, idle nights and weekend. Its average hour is about $1.25. */
function workingWeek(): [number, number][] {
  const entries: [number, number][] = [];
  for (let day = 0; day < 7; day++) {
    if (day === 2 || day === 3) continue; // the weekend
    const start = 2 + day * 24; // working hours end two hours ago
    entries.push([start + 0.5, 6], [start + 0.6, 7]); // a $13 hour
    entries.push([start + 3.2, 10]); // a $10 hour
    entries.push([start + 5.1, 9], [start + 5.4, 6]); // the busiest: $15
  }
  return entries;
}
async function unusualNotices(accountId: string) {
  return fixture!.admin<{ details: Record<string, number> }[]>`
    select details from billing_credit_notifications where account_id=${accountId} and kind='unusual_spend'
    order by created_at`;
}
const message = (_kind: unknown, _details: unknown, email: string) => ({
  from: "test@example.test",
  to: email,
  subject: "Credits",
  text: "Credits",
  html: "<p>Credits</p>",
});
const claim = (accountId: string) =>
  claimBillingCreditNotification(client!.db, {
    accountId,
    sender: "test@example.test",
    providerScope: "test-v1",
    retentionSeconds: 86400,
    message,
  });
const enqueue = (accountId: string, operationKey = crypto.randomUUID()) =>
  enqueueBillingCreditNotification(client!.db, {
    accountId,
    operationKey,
    kind: "topup_success",
    details: { availableBalanceMicros: 20_000_000, amountMicros: 10_000_000 },
  });

test("candidate and pinned previous binary accept new tables, invoker trigger and exact runtime grants", async () => {
  if (!client || !fixture) return;
  const options = {
    targetSchema: fixture.schema,
    expectedRole: "opengeni_app",
    rlsStrategy: "force" as const,
  };
  await assertRuntimeDatabasePosture(client.db, options);
  const root = resolve(import.meta.dir, "../../..");
  const pin = await readRuntimePostureBaseline(root);
  const baseline = await loadRuntimePostureBaseline(root, pin.sourceCommit);
  try {
    await baseline.module.assertRuntimeDatabasePosture(client.db, options);
  } finally {
    await baseline.cleanup();
  }
}, 180_000);

test("settings default to $10, validate integer micros and isolate tenants at runtime", async () => {
  if (!client) return;
  const a = await account(),
    b = await account();
  expect(await getBillingAlertSettings(client.db, a.accountId)).toEqual({
    accountId: a.accountId,
    lowBalanceThresholdMicros: 10_000_000,
    unusualSpendAlertsEnabled: true,
  });
  expect(
    await updateBillingAlertSettings(client.db, {
      accountId: a.accountId,
      lowBalanceThresholdMicros: 5_000_000,
    }),
  ).toEqual({
    accountId: a.accountId,
    lowBalanceThresholdMicros: 5_000_000,
    unusualSpendAlertsEnabled: true,
  });
  // Each setting changes alone; a request without the switch (an older
  // client) never turns it back on.
  await updateBillingAlertSettings(client.db, {
    accountId: a.accountId,
    unusualSpendAlertsEnabled: false,
  });
  expect(
    await updateBillingAlertSettings(client.db, {
      accountId: a.accountId,
      lowBalanceThresholdMicros: 7_000_000,
    }),
  ).toEqual({
    accountId: a.accountId,
    lowBalanceThresholdMicros: 7_000_000,
    unusualSpendAlertsEnabled: false,
  });
  expect(await getBillingAlertSettings(client.db, a.accountId)).toEqual({
    accountId: a.accountId,
    lowBalanceThresholdMicros: 7_000_000,
    unusualSpendAlertsEnabled: false,
  });
  // A first write of only the switch keeps the default threshold.
  expect(
    await updateBillingAlertSettings(client.db, {
      accountId: b.accountId,
      unusualSpendAlertsEnabled: false,
    }),
  ).toEqual({
    accountId: b.accountId,
    lowBalanceThresholdMicros: 10_000_000,
    unusualSpendAlertsEnabled: false,
  });
  await expect(
    updateBillingAlertSettings(client.db, {
      accountId: a.accountId,
      lowBalanceThresholdMicros: -1,
    }),
  ).rejects.toThrow();
  await withRlsContext(client.db, { accountId: b.accountId }, async (tx) => {
    expect(
      await rawRows(
        tx,
        sql`select * from billing_credit_alert_settings where account_id=${a.accountId}::uuid`,
      ),
    ).toEqual([]);
  });
  await expect(
    withRlsContext(client.db, { accountId: b.accountId }, async (tx) => {
      await tx.execute(
        sql`insert into billing_credit_alert_settings(account_id) values (${a.accountId}::uuid)`,
      );
    }),
  ).rejects.toThrow();
});

test("runtime cannot forge billing recipients", async () => {
  if (!client) return;
  const a = await account();
  await expect(
    withRlsContext(client.db, { accountId: a.accountId }, async (tx) => {
      await tx.execute(
        sql`delete from billing_credit_notification_recipients where account_id=${a.accountId}::uuid`,
      );
    }),
  ).rejects.toThrow();
});

test("unfunded and scoped-only accounts stay silent; four workers claim one crossing; recovery rearms", async () => {
  if (!client) return;
  const a = await account();
  expect(await evaluateBillingCreditAlerts(client.db, a.accountId)).toEqual([]);
  await ledger(a.accountId, 15_000_000, "grant", 0, ["test/model"]);
  await due(a.accountId);
  expect(await evaluateBillingCreditAlerts(client.db, a.accountId)).toEqual([]);
  await ledger(a.accountId, 20_000_000);
  await due(a.accountId);
  await evaluateBillingCreditAlerts(client.db, a.accountId);
  await ledger(a.accountId, -12_000_000, "model_usage");
  await due(a.accountId);
  const ids = (
    await Promise.all(
      Array.from({ length: 4 }, () => evaluateBillingCreditAlerts(client!.db, a.accountId)),
    )
  ).flat();
  expect(ids).toHaveLength(1);
  expect((await listBillingCreditNotifications(client.db, a))[0]?.kind).toBe("low_balance");
  await due(a.accountId);
  expect(await evaluateBillingCreditAlerts(client.db, a.accountId)).toEqual([]);
  await ledger(a.accountId, -8_000_000, "model_usage");
  await due(a.accountId);
  expect(await evaluateBillingCreditAlerts(client.db, a.accountId)).toHaveLength(1);
  await ledger(a.accountId, 30_000_000);
  await due(a.accountId);
  await evaluateBillingCreditAlerts(client.db, a.accountId);
  await ledger(a.accountId, -25_000_000, "model_usage");
  await due(a.accountId);
  expect(await evaluateBillingCreditAlerts(client.db, a.accountId)).toHaveLength(1);
  expect((await listBillingCreditNotifications(client.db, a)).map((n) => n.kind)).toEqual([
    "low_balance",
    "exhausted",
    "low_balance",
  ]);
});

test("keyed top-up enqueue binds original details and fanout once across workers", async () => {
  if (!client) return;
  const a = await account();
  const key = crypto.randomUUID();
  const ids = await Promise.all(Array.from({ length: 4 }, () => enqueue(a.accountId, key)));
  expect(new Set(ids).size).toBe(1);
  await expect(
    enqueueBillingCreditNotification(client.db, {
      accountId: a.accountId,
      operationKey: key,
      kind: "topup_failed",
      details: { availableBalanceMicros: 0 },
    }),
  ).rejects.toThrow("different details");
  expect(await listBillingCreditNotifications(client.db, a)).toHaveLength(1);
  await markBillingCreditNotificationRead(client.db, { ...a, notificationId: ids[0]! });
  expect((await listBillingCreditNotifications(client.db, a))[0]?.read).toBe(true);
});

test("pending plan expiry is exhausted before maintenance writes an expiry debit", async () => {
  if (!client) return;
  const a = await account();
  const periodStart = new Date(Date.now() - 48 * 3_600_000),
    periodEnd = new Date(Date.now() + 24 * 3_600_000);
  const stripeSubscriptionId = `sub_${crypto.randomUUID()}`;
  await upsertOrganizationPlan(client.db, {
    accountId: a.accountId,
    planKey: "pro",
    status: "active",
    stripeSubscriptionId,
    currentPeriodStart: periodStart,
    currentPeriodEnd: periodEnd,
  });
  await grantPlanCreditPeriod(client.db, {
    accountId: a.accountId,
    planKey: "pro",
    periodStart,
    periodEnd,
    stripeSubscriptionId,
  });
  expect(await evaluateBillingCreditAlerts(client.db, a.accountId)).toEqual([]);
  await fixture!
    .admin`update plan_credit_periods set period_end=now()-interval '1 hour' where account_id=${a.accountId}`;
  await due(a.accountId);
  expect(await evaluateBillingCreditAlerts(client.db, a.accountId)).toHaveLength(1);
  expect((await listBillingCreditNotifications(client.db, a))[0]?.kind).toBe("exhausted");
});

test("concurrent email claims, failed retry and uncertain crash retry retain exact key and payload", async () => {
  if (!client) return;
  const a = await account();
  await enqueue(a.accountId);
  const claims = (await Promise.all(Array.from({ length: 4 }, () => claim(a.accountId)))).filter(
    (c) => c !== null,
  );
  expect(claims).toHaveLength(1);
  const first = claims[0]!;
  await settleBillingCreditNotification(client.db, first, {
    status: "failed",
    errorClass: "refused",
  });
  await fixture!
    .admin`update billing_credit_notification_deliveries set next_attempt_at=now()-interval '1 minute' where id=${first.id}`;
  const second = (await claim(a.accountId))!;
  expect(second.id).toBe(first.id);
  expect(second.message).toEqual(first.message);
  expect(second.claimId).not.toBe(first.claimId);
  await settleBillingCreditNotification(client.db, first, { status: "sent" }); // stale ACK cannot settle the new claim
  await fixture!
    .admin`update billing_credit_notification_deliveries set lease_until=now()-interval '1 minute' where id=${first.id}`;
  const crash = (await claim(a.accountId))!;
  expect(crash.id).toBe(first.id);
  expect(crash.message).toEqual(first.message);
  await settleBillingCreditNotification(client.db, crash, { status: "outcome_unknown" });
  await fixture!
    .admin`update billing_credit_notification_deliveries set next_attempt_at=now()-interval '1 minute',retry_before=now()-interval '1 second' where id=${first.id}`;
  expect(await claim(a.accountId)).toBeNull();
});

test("revocation hides inbox and suppresses I/O even after durable claim", async () => {
  if (!client) return;
  const a = await account();
  await enqueue(a.accountId);
  const pending = (await claim(a.accountId))!;
  await fixture!
    .admin`update organization_memberships set status='suspended' where account_id=${a.accountId} and subject_id=${a.subjectId}`;
  expect(await listBillingCreditNotifications(client.db, a)).toEqual([]);
  let sent = false;
  expect(
    await withBillingCreditDeliveryAuthority(client.db, pending, async () => {
      sent = true;
      return true;
    }),
  ).toBeNull();
  expect(sent).toBe(false);
});

test("retry deadline is rechecked after claim and expired ambiguity survives settlement", async () => {
  if (!client) return;
  const a = await account();
  await enqueue(a.accountId);
  const first = (await claim(a.accountId))!;
  await settleBillingCreditNotification(client.db, first, { status: "outcome_unknown" });
  await fixture!
    .admin`update billing_credit_notification_deliveries set next_attempt_at=now()-interval '1 minute',retry_before=clock_timestamp()+interval '31 seconds' where id=${first.id}`;
  const retry = (await claim(a.accountId))!;
  expect(retry).not.toBeNull();
  // Simulate a delay after claim but within its one-minute lease.
  await fixture!
    .admin`update billing_credit_notification_deliveries set retry_before=clock_timestamp()-interval '1 second' where id=${retry.id}`;
  let sends = 0;
  expect(
    await withBillingCreditDeliveryAuthority(client.db, retry, async () => ++sends),
  ).toBeNull();
  expect(sends).toBe(0);
  await settleBillingCreditNotification(client.db, retry, { status: "suppressed" });
  const [saved] = await fixture!
    .admin`select status,error_class,attempt_count from billing_credit_notification_deliveries where id=${retry.id}`;
  expect(saved).toMatchObject({
    status: "outcome_unknown",
    error_class: "idempotency_window_expired",
    attempt_count: 2,
  });
  expect(await claim(a.accountId)).toBeNull();
});

test("non-idempotent transport can dispatch its initial claim but never a retry", async () => {
  if (!client) return;
  const a = await account();
  await enqueue(a.accountId);
  const initial = (await claimBillingCreditNotification(client.db, {
    accountId: a.accountId,
    sender: "test@example.test",
    providerScope: "no-retention",
    retentionSeconds: 0,
    message,
  }))!;
  expect(initial).not.toBeNull();
  let sends = 0;
  expect(await withBillingCreditDeliveryAuthority(client.db, initial, async () => ++sends)).toBe(1);
  await settleBillingCreditNotification(client.db, initial, { status: "outcome_unknown" });
  await fixture!
    .admin`update billing_credit_notification_deliveries set next_attempt_at=now()-interval '1 minute' where id=${initial.id}`;
  expect(await claim(a.accountId)).toBeNull();
  expect(sends).toBe(1);
});

test("caller transaction rollback removes the notification and its recipient obligations", async () => {
  if (!client) return;
  const a = await account();
  const operationKey = crypto.randomUUID();
  await expect(
    client.db.transaction(async (tx) => {
      await enqueueBillingCreditNotification(tx, {
        accountId: a.accountId,
        operationKey,
        kind: "topup_success",
        details: { availableBalanceMicros: 12_000_000, amountMicros: 12_000_000 },
      });
      throw new Error("rollback-charge-and-notice");
    }),
  ).rejects.toThrow("rollback-charge-and-notice");
  expect(await listBillingCreditNotifications(client.db, a)).toEqual([]);
});

test("bounded backfill projects existing memberships under the restricted migration owner", async () => {
  if (!client || !fixture) return;
  const a = await account();
  const migration = "1242_billing_credit_recipients_backfill.sql";
  const source = await Bun.file(resolve(import.meta.dir, "../drizzle", migration)).text();
  const parsed = parseBatchedBackfillMigration(migration, source)!;
  expect(parsed.batchSize).toBe(500);
  // Recreate a legacy inventory larger than one batch without new-write triggers.
  await fixture.admin.begin(async (tx) => {
    await tx`set local session_replication_role=replica`;
    await tx`with seeded as (
      insert into workspaces(id,account_id,name)
      select gen_random_uuid(),${a.accountId},'Backfill fixture' from generate_series(1,501)
      returning id
    ) insert into organization_memberships(account_id,subject_id,role,status,personal_workspace_id)
      select ${a.accountId},'user:backfill-' || id,'admin','active',id from seeded`;
  });
  await fixture.admin`delete from billing_credit_notification_recipients where account_id=${a.accountId}`;
  const owner = postgres(fixture.ownerUrl, {
    max: 1,
    connection: { search_path: fixture.schema },
  });
  try {
    const [role] =
      await owner`select rolsuper,rolbypassrls from pg_roles where rolname=current_user`;
    expect(role).toMatchObject({ rolsuper: false, rolbypassrls: false });
    expect(await owner.unsafe(parsed.statement)).toHaveLength(0); // FORCE RLS without lifecycle marker
    const firstBatch = await owner.begin(async (tx) => {
      await tx`select set_config('opengeni.organization_tenancy_lifecycle','organization_membership_lifecycle',true)`;
      return tx.unsafe(parsed.statement);
    });
    expect(firstBatch).toHaveLength(500);
    await executeMigrationFile(owner, migration, source);
    await executeMigrationFile(owner, migration, source); // idempotent replay terminates
    const [settings] =
      await owner`select current_setting('opengeni.organization_tenancy_lifecycle',true) as marker,
        current_setting('opengeni.account_id',true) as account_id`;
    expect(settings?.marker ?? "").toBe("");
    expect(settings?.account_id ?? "").toBe("");
  } finally {
    await owner.end();
  }
  const rows =
    await fixture.admin`select subject_id from billing_credit_notification_recipients where account_id=${a.accountId}`;
  expect(rows).toHaveLength(502);
  expect(rows.map((r) => r.subject_id)).toContain(a.subjectId);
});

test("ordinary members receive nothing and a changed email cannot reuse a frozen message", async () => {
  if (!client) return;
  const a = await account();
  await fixture!
    .admin`update organization_memberships set role='member' where account_id=${a.accountId} and subject_id=${a.subjectId}`;
  await enqueue(a.accountId);
  expect(await listBillingCreditNotifications(client.db, a)).toEqual([]);
  await fixture!
    .admin`update organization_memberships set role='admin' where account_id=${a.accountId} and subject_id=${a.subjectId}`;
  await enqueue(a.accountId);
  const first = (await claim(a.accountId))!;
  await settleBillingCreditNotification(client.db, first, { status: "outcome_unknown" });
  await fixture!
    .admin`update auth_users set email=${`new-${a.userId}@example.test`} where id=${a.userId}`;
  await fixture!
    .admin`update billing_credit_notification_deliveries set next_attempt_at=now()-interval '1 minute' where id=${first.id}`;
  expect(await claim(a.accountId)).toBeNull();
});

test("an hour is unusual only at $20 or more and twice the busiest hour, after a day of history", () => {
  const rule = (historyHours: number, busiest: number, lastHour: number) =>
    unusualCreditSpend({
      historyHours,
      busiestHourSpendMicros: busiest,
      lastHourSpendMicros: lastHour,
    });
  expect(rule(23.99, 0, 50_000_000)).toBe(false);
  expect(rule(168, 0, 19_999_999)).toBe(false);
  expect(rule(24, 0, 20_000_000)).toBe(true);
  expect(rule(168, 10_000_000, 20_000_000)).toBe(true);
  expect(rule(168, 10_000_001, 20_000_000)).toBe(false);
  expect(rule(168, 15_000_000, 29_999_999)).toBe(false);
  expect(rule(168, 15_000_000, 30_000_000)).toBe(true);
});

test("ordinary bursty working hours never alert; twice the busiest hour does", async () => {
  if (!client) return;
  const a = await account();
  await ledger(a.accountId, 500_000_000, "grant", 200);
  await usage(a.accountId, workingWeek());
  // Another ordinary hour, even a few dollars over the busiest one, is quiet.
  // The average-hour rule alerted on each of these.
  for (const [ago, dollars] of [
    [0.5, 10.18],
    [0.4, 4.82], // $15 in the hour
    [0.3, 5], // $20
    [0.2, 9.99], // $29.99, just under twice the busiest $15
  ] as const) {
    await usage(a.accountId, [[ago, dollars]]);
    await due(a.accountId);
    expect(await evaluateBillingCreditAlerts(client.db, a.accountId)).toEqual([]);
  }
  // Twice the busiest hour and at least $20.
  await usage(a.accountId, [[0.1, 0.01]]);
  await due(a.accountId);
  expect(await evaluateBillingCreditAlerts(client.db, a.accountId)).toHaveLength(1);
  expect((await unusualNotices(a.accountId)).map((n) => n.details)).toEqual([
    {
      availableBalanceMicros: 280_000_000,
      lastHourSpendMicros: 30_000_000,
      baselineHourlySpendMicros: 15_000_000,
    },
  ]);
});

test("the busiest hour is any 60 minutes of the previous week, not a clock hour", async () => {
  if (!client) return;
  const a = await account();
  await ledger(a.accountId, 500_000_000, "grant", 200);
  // $16 within 48 minutes that no whole hour counted back from now holds, a
  // refund that is not spend, and a large hour just older than seven days.
  await usage(a.accountId, [
    [3.2, 8],
    [2.4, 8],
    [170.5, 100],
  ]);
  await ledger(a.accountId, -90_000_000, "credit_refund", 5);
  await usage(a.accountId, [[0.2, 31]]);
  await due(a.accountId);
  expect(await evaluateBillingCreditAlerts(client.db, a.accountId)).toEqual([]); // $31 < 2 × $16
  await usage(a.accountId, [[0.1, 1]]);
  await due(a.accountId);
  expect(await evaluateBillingCreditAlerts(client.db, a.accountId)).toHaveLength(1);
  expect((await unusualNotices(a.accountId))[0]?.details.baselineHourlySpendMicros).toBe(
    16_000_000,
  );
});

test("with the unusual-spend switch off nothing is sent, and other alerts still are", async () => {
  if (!client) return;
  const a = await account();
  await ledger(a.accountId, 40_000_000, "grant", 48);
  await updateBillingAlertSettings(client.db, {
    accountId: a.accountId,
    unusualSpendAlertsEnabled: false,
  });
  await usage(a.accountId, [[0.2, 35]]); // unusual, and leaves $5: low
  const ids = await evaluateBillingCreditAlerts(client.db, a.accountId);
  expect(ids).toHaveLength(1);
  expect((await listBillingCreditNotifications(client.db, a)).map((n) => n.kind)).toEqual([
    "low_balance",
  ]);
  // Funding, once seen, is remembered: the append-only ledger cannot lose it.
  const [latched] = await fixture!
    .admin`select funded from billing_credit_alert_settings where account_id=${a.accountId}`;
  expect(latched?.funded).toBe(true);
  await due(a.accountId);
  expect(await evaluateBillingCreditAlerts(client.db, a.accountId)).toEqual([]);
  // Turned back on during the same unusual hour, the next sample reports it.
  await updateBillingAlertSettings(client.db, {
    accountId: a.accountId,
    unusualSpendAlertsEnabled: true,
  });
  await due(a.accountId);
  expect(await evaluateBillingCreditAlerts(client.db, a.accountId)).toHaveLength(1);
  expect(await unusualNotices(a.accountId)).toHaveLength(1);
});

test("steady heavy use is never unusual, and a spike over it is", async () => {
  if (!client) return;
  const a = await account();
  await ledger(a.accountId, 5_000_000_000, "grant", 48);
  // $25 about every hour (a little over, so no hour holds two).
  await usage(
    a.accountId,
    Array.from({ length: 40 }, (_, hour) => [1.5 + hour * 1.05, 25] as [number, number]),
  );
  await usage(a.accountId, [[0.5, 45]]); // under twice the $25 hour before it
  expect(await evaluateBillingCreditAlerts(client.db, a.accountId)).toEqual([]);
  await usage(a.accountId, [[0.4, 5]]); // $50: twice every hour of the week
  await due(a.accountId);
  expect(await evaluateBillingCreditAlerts(client.db, a.accountId)).toHaveLength(1);
  expect((await unusualNotices(a.accountId))[0]?.details).toMatchObject({
    lastHourSpendMicros: 50_000_000,
    baselineHourlySpendMicros: 25_000_000,
  });
});

test("a late sample judges every hour that ended since the previous one", async () => {
  if (!client) return;
  // $5 hours for a day and a half, then a runaway of $3 every 7 minutes
  // (about $26 an hour) that began 105 minutes ago.
  const ledgerOf = async (accountId: string) => {
    await ledger(accountId, 5_000_000_000, "grant", 48);
    await usage(
      accountId,
      Array.from({ length: 36 }, (_, hour) => [3.2 + hour * 1.05, 5] as [number, number]),
    );
    await usage(
      accountId,
      Array.from({ length: 15 }, (_, step) => [(105 - step * 7) / 60, 3] as [number, number]),
    );
  };
  // Judged only at this instant the runaway is no longer unusual: the hour
  // ending now ($24) is under twice the hour ending an hour ago ($21).
  const instant = await account();
  await ledgerOf(instant.accountId);
  expect(await evaluateBillingCreditAlerts(client.db, instant.accountId)).toEqual([]);
  // Sampled an hour ago, before it reached $20, and now: the hours that ended
  // in between were unusual, and the latest of them is reported.
  const late = await account();
  await ledgerOf(late.accountId);
  await evaluateBillingCreditAlerts(client.db, late.accountId);
  await sampledAgo(late.accountId, 60);
  expect(await evaluateBillingCreditAlerts(client.db, late.accountId)).toHaveLength(1);
  expect((await unusualNotices(late.accountId))[0]?.details).toMatchObject({
    lastHourSpendMicros: 27_000_000, // the hour ending 21 minutes ago
    baselineHourlySpendMicros: 12_000_000, // the busiest hour before it
  });
  // Ordinary working hours sampled late stay ordinary: a $22 hour between
  // samples is under twice the week's $15 hour.
  const ordinary = await account();
  await ledger(ordinary.accountId, 5_000_000_000, "grant", 200);
  await usage(ordinary.accountId, [...workingWeek(), [0.9, 12], [0.5, 10]]);
  await evaluateBillingCreditAlerts(client.db, ordinary.accountId);
  await sampledAgo(ordinary.accountId, 45);
  expect(await evaluateBillingCreditAlerts(client.db, ordinary.accountId)).toEqual([]);
  expect(await unusualNotices(ordinary.accountId)).toHaveLength(0);
});

test("an hour judged late is compared with its own seven days", async () => {
  if (!client) return;
  // A weekly job: $30 in the hour that ended 48 minutes ago, judged by a sample
  // an hour after the previous one. Its week reaches back to the same hour a
  // week earlier, which held last week's run.
  const weekly = async (lastWeekDollars: number) => {
    const a = await account();
    await ledger(a.accountId, 5_000_000_000, "grant", 200);
    await usage(a.accountId, [
      ...Array.from({ length: 190 }, (_, hour) => [3.5 + hour, 1] as [number, number]),
      ...[1.6, 1.2, 0.8].map((ago) => [168 + ago, lastWeekDollars / 3] as [number, number]),
      ...[1.6, 1.2, 0.8].map((ago) => [ago, 10] as [number, number]),
    ]);
    await evaluateBillingCreditAlerts(client!.db, a.accountId);
    await sampledAgo(a.accountId, 60);
    return [a.accountId, await evaluateBillingCreditAlerts(client!.db, a.accountId)] as const;
  };
  // Last week's run was as big: an ordinary week. Measured from 169 hours
  // before the sample instead, the week would hold only part of it.
  const [, same] = await weekly(30);
  expect(same).toEqual([]);
  // Last week's run was under half: unusual, against last week's whole hour.
  const [smaller, alerts] = await weekly(13.5);
  expect(alerts).toHaveLength(1);
  expect((await unusualNotices(smaller))[0]?.details).toMatchObject({
    lastHourSpendMicros: 30_000_000,
    baselineHourlySpendMicros: 14_500_000, // last week's run and a $1 hour's entry
  });
});

test("excluded reversals, recovery and rolling-day suppression", async () => {
  if (!client) return;
  const a = await account();
  await ledger(a.accountId, 100_000_000, "grant", 48);
  await ledger(a.accountId, -25_000_000, "credit_refund");
  expect(await evaluateBillingCreditAlerts(client.db, a.accountId)).toEqual([]);
  await ledger(a.accountId, -20_000_000, "model_usage");
  await due(a.accountId);
  expect(await evaluateBillingCreditAlerts(client.db, a.accountId)).toHaveLength(1);
  await due(a.accountId);
  expect(await evaluateBillingCreditAlerts(client.db, a.accountId)).toEqual([]);
  await fixture!
    .admin`update credit_ledger_entries set created_at=now()-interval '2 hours' where account_id=${a.accountId} and type='model_usage'`;
  await due(a.accountId);
  await evaluateBillingCreditAlerts(client.db, a.accountId);
  // Twice the $20 hour that is now the busiest, inside the one-day cooldown.
  await ledger(a.accountId, -40_000_000, "model_usage");
  await due(a.accountId);
  expect(await evaluateBillingCreditAlerts(client.db, a.accountId)).toEqual([]);
  await fixture!
    .admin`update billing_credit_alert_settings set last_unusual_at=now()-interval '25 hours',checked_at=null where account_id=${a.accountId}`;
  expect(await evaluateBillingCreditAlerts(client.db, a.accountId)).toHaveLength(1);
});

test("first claim names the organization and its window's top workspaces without changing stored details", async () => {
  if (!client) return;
  const a = await account();
  const dev = crypto.randomUUID();
  const prod = crypto.randomUUID();
  await fixture!.admin`update managed_accounts set name='Pronta' where id=${a.accountId}`;
  await fixture!.admin`insert into workspaces (id, account_id, name)
    values (${dev}, ${a.accountId}, 'Dev <b>'), (${prod}, ${a.accountId}, 'Prod')`;
  const [recipient] = await fixture!.admin`
    select personal_workspace_id from billing_credit_notification_recipients
    where account_id=${a.accountId} and subject_id=${a.subjectId}`;
  const personal = recipient!.personal_workspace_id as string;
  expect(personal).toBeTruthy();
  const spend = async (
    accountId: string,
    workspaceId: string | null,
    amount: number,
    agoHours: number,
    type = "model_usage_debit",
  ) => {
    await fixture!
      .admin`insert into credit_ledger_entries(account_id,workspace_id,amount_micros,type,source_type,source_id,idempotency_key,created_at)
      values(${accountId},${workspaceId},${amount},${type},'credit-alert-test',${crypto.randomUUID()},${crypto.randomUUID()},
        clock_timestamp()-${agoHours}*interval '1 hour')`;
  };
  const claimContext = async (accountId: string) => {
    let context: BillingCreditMessageContext | undefined;
    const claimed = await claimBillingCreditNotification(client!.db, {
      accountId,
      sender: "test@example.test",
      providerScope: "test-v1",
      retentionSeconds: 86400,
      message: (kind, details, email, _path, received) => {
        context = received;
        return message(kind, details, email);
      },
    });
    expect(claimed).not.toBeNull();
    return context!;
  };
  await ledger(a.accountId, 100_000_000, "grant", 48);
  await spend(a.accountId, prod, -4_000_000, 3); // outside the two-hour breakdown window
  await spend(a.accountId, prod, -20_000_000, 0, "credit_refund"); // not spend
  await spend(a.accountId, dev, -14_000_000, 0);
  await spend(a.accountId, dev, -5_000_000, 0);
  await spend(a.accountId, personal, -2_000_000, 0);
  await spend(a.accountId, prod, -1_500_000, 0);
  await spend(a.accountId, null, -500_000, 0);
  const [id] = await evaluateBillingCreditAlerts(client.db, a.accountId);
  const [notice] = await fixture!
    .admin`select n.kind,n.details,n.created_at=s.checked_at as at_cutoff
      from billing_credit_notifications n join billing_credit_alert_settings s on s.account_id=n.account_id
      where n.id=${id!}::uuid`;
  expect(notice!.kind).toBe("unusual_spend");
  // The notice's time is the detector's own cutoff, so its hour matches the count.
  expect(notice!.at_cutoff).toBe(true);
  // Older servers parse stored details strictly; the breakdown never enters them.
  expect(Object.keys(notice!.details).sort()).toEqual([
    "availableBalanceMicros",
    "baselineHourlySpendMicros",
    "lastHourSpendMicros",
  ]);
  expect(notice!.details).toMatchObject({
    lastHourSpendMicros: 23_000_000,
    baselineHourlySpendMicros: 4_000_000,
  });
  const context = await claimContext(a.accountId);
  expect(context.organizationName).toBe("Pronta");
  expect(context.spend).toEqual({
    windowHours: 2,
    workspaces: [
      { kind: "workspace", workspaceId: dev, name: "Dev <b>", spendMicros: 19_000_000 },
      // A member's personal workspace is grouped without its name.
      { kind: "personal", workspaceId: null, name: null, spendMicros: 2_000_000 },
      { kind: "workspace", workspaceId: prod, name: "Prod", spendMicros: 1_500_000 },
    ],
  });
  expect(context.workspacePath(dev)).toBe(
    `/workspaces/${personal}/organization?section=billing&workspace=${dev}`,
  );
  // A spending spike opens the usage view on the instant it was noticed.
  expect(context.usagePath).toMatch(
    new RegExp(
      `^/workspaces/${personal}/organization\\?section=insights&view=credits&at=\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$`,
    ),
  );
  expect(billingCreditWorkspacePath(null, dev)).toBeNull();

  // Balance notices look back a day; usage without a workspace is "other".
  const b = await account();
  await ledger(b.accountId, 10_000_000, "grant", 48);
  await spend(b.accountId, null, -10_000_000, 2);
  const [exhaustedId] = await evaluateBillingCreditAlerts(client.db, b.accountId);
  const [exhausted] = await fixture!
    .admin`select kind from billing_credit_notifications where id=${exhaustedId!}::uuid`;
  expect(exhausted!.kind).toBe("exhausted");
  expect((await claimContext(b.accountId)).spend).toEqual({
    windowHours: 24,
    workspaces: [{ kind: "other", workspaceId: null, name: null, spendMicros: 10_000_000 }],
  });

  // Top-up outcomes show no breakdown.
  const c = await account();
  await enqueue(c.accountId);
  expect((await claimContext(c.accountId)).spend).toBeNull();
});
