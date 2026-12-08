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
  dismissBillingCreditNotification,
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
  });
  await updateBillingAlertSettings(client.db, {
    accountId: a.accountId,
    lowBalanceThresholdMicros: 5_000_000,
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

test("dismissing a notice clears it and earlier repeats of its kind for that recipient only; later repeats still arrive", async () => {
  if (!client) return;
  const a = await account();
  const other = await account();
  const raise = (accountId: string, kind: "unusual_spend" | "low_balance") =>
    enqueueBillingCreditNotification(client!.db, {
      accountId,
      operationKey: crypto.randomUUID(),
      kind,
      details: { availableBalanceMicros: 5_000_000, lastHourSpendMicros: 10_000_000 },
    });
  const oldest = await raise(a.accountId, "unusual_spend");
  const middle = await raise(a.accountId, "unusual_spend");
  const low = await raise(a.accountId, "low_balance");
  const newest = await raise(a.accountId, "unusual_spend");
  const elsewhere = await raise(other.accountId, "unusual_spend");
  const listed = async (who: typeof a) =>
    (await listBillingCreditNotifications(client!.db, who)).map((notice) => notice.id);
  expect(await listed(a)).toEqual([newest, low, middle, oldest]);

  // A notice of another organization, or another person's id, changes nothing.
  await dismissBillingCreditNotification(client.db, { ...a, notificationId: elsewhere });
  await dismissBillingCreditNotification(client.db, {
    ...other,
    accountId: a.accountId,
    notificationId: newest,
  });
  expect(await listed(a)).toEqual([newest, low, middle, oldest]);
  expect(await listed(other)).toEqual([elsewhere]);

  // The middle repeat takes the oldest with it, never a newer one or another kind.
  await dismissBillingCreditNotification(client.db, { ...a, notificationId: middle });
  expect(await listed(a)).toEqual([newest, low]);
  await dismissBillingCreditNotification(client.db, { ...a, notificationId: newest });
  await dismissBillingCreditNotification(client.db, { ...a, notificationId: newest });
  expect(await listed(a)).toEqual([low]);
  const states = await fixture!.admin<{ notification_id: string; read: boolean }[]>`
    select notification_id,read_at is not null as read from ${fixture!.admin(fixture!.schema)}.billing_credit_notification_deliveries
    where account_id=${a.accountId} and dismissed_at is not null`;
  expect(states.map((row) => row.read)).toEqual([true, true, true]);

  const later = await raise(a.accountId, "unusual_spend");
  expect(await listed(a)).toEqual([later, low]);
});

test("dismissing a notice that resolved a blocking one dismisses what it resolved, never a later blocker", async () => {
  if (!client) return;
  const a = await account();
  const raise = (
    kind: "topup_failed" | "exhausted" | "topup_success" | "low_balance" | "unusual_spend",
  ) =>
    enqueueBillingCreditNotification(client!.db, {
      accountId: a.accountId,
      operationKey: crypto.randomUUID(),
      kind,
      details: { availableBalanceMicros: 5_000_000 },
    });
  const listed = async () =>
    (await listBillingCreditNotifications(client!.db, a)).map((notice) => notice.id);
  const failed = await raise("topup_failed");
  const exhausted = await raise("exhausted");
  const spend = await raise("unusual_spend");
  const low = await raise("low_balance");
  const added = await raise("topup_success");
  const failedAgain = await raise("topup_failed");
  expect(await listed()).toEqual([failedAgain, added, low, spend, exhausted, failed]);

  // A low balance resolves used-up credits, not a failed top-up.
  await dismissBillingCreditNotification(client.db, { ...a, notificationId: low });
  expect(await listed()).toEqual([failedAgain, added, spend, failed]);
  // Credits added resolve the earlier failure, never the failure after them.
  await dismissBillingCreditNotification(client.db, { ...a, notificationId: added });
  expect(await listed()).toEqual([failedAgain, spend]);
});

test("dismissing used-up credits or credits added also dismisses the earlier low balance they ended", async () => {
  if (!client) return;
  const a = await account();
  const raise = (kind: "exhausted" | "topup_success" | "low_balance" | "unusual_spend") =>
    enqueueBillingCreditNotification(client!.db, {
      accountId: a.accountId,
      operationKey: crypto.randomUUID(),
      kind,
      details: { availableBalanceMicros: 5_000_000 },
    });
  const listed = async () =>
    (await listBillingCreditNotifications(client!.db, a)).map((notice) => notice.id);
  const low = await raise("low_balance");
  const exhausted = await raise("exhausted");
  const lowAgain = await raise("low_balance");
  const spend = await raise("unusual_spend");
  const added = await raise("topup_success");
  const lowAfter = await raise("low_balance");
  expect(await listed()).toEqual([lowAfter, added, spend, lowAgain, exhausted, low]);

  // Used-up credits replace the low balance before them, not the one after.
  await dismissBillingCreditNotification(client.db, { ...a, notificationId: exhausted });
  expect(await listed()).toEqual([lowAfter, added, spend, lowAgain]);
  // Credits added end the low balance before them; a spike and a later low balance stay.
  await dismissBillingCreditNotification(client.db, { ...a, notificationId: added });
  expect(await listed()).toEqual([lowAfter, spend]);
});

test("the inbox read leaves out used-up and low credits once over, and a failed top-up after a purchase", async () => {
  if (!client) return;
  const a = await account();
  const raise = (kind: "exhausted" | "low_balance" | "topup_failed" | "unusual_spend") =>
    enqueueBillingCreditNotification(client!.db, {
      accountId: a.accountId,
      operationKey: crypto.randomUUID(),
      kind,
      details: { availableBalanceMicros: 0 },
    });
  const listed = async (currentOnly: boolean) =>
    (await listBillingCreditNotifications(client!.db, { ...a, currentOnly })).map(
      (notice) => notice.id,
    );
  const balance = (low: boolean, exhausted: boolean) =>
    withRlsContext(client!.db, { accountId: a.accountId }, async (tx) => {
      await tx.execute(sql`insert into billing_credit_alert_settings(account_id,low_active,exhausted_active)
        values(${a.accountId}::uuid,${low},${exhausted})
        on conflict(account_id) do update set low_active=excluded.low_active,exhausted_active=excluded.exhausted_active`);
    });
  const failed = await raise("topup_failed");
  const low = await raise("low_balance");
  const exhausted = await raise("exhausted");
  const spend = await raise("unusual_spend");
  // Before any balance check, and while the credits are still used up, they
  // stay; the low balance they ended does not.
  expect(await listed(true)).toEqual([spend, exhausted, failed]);
  await balance(true, true);
  expect(await listed(true)).toEqual([spend, exhausted, failed]);
  // A plan refill or purchase ends "used up"; the earlier low balance stays ended.
  await balance(true, false);
  expect(await listed(true)).toEqual([spend, failed]);
  // Only a credit purchase after the failed top-up ends it.
  await ledger(a.accountId, 10_000_000, "credit_topup", 1);
  expect(await listed(true)).toEqual([spend, failed]);
  await ledger(a.accountId, 10_000_000, "credit_topup");
  expect(await listed(true)).toEqual([spend]);
  // The billing listing still reads every undismissed notice.
  expect(await listed(false)).toEqual([spend, exhausted, low, failed]);
});

test("credits added that leave the balance at zero neither hide nor dismiss used-up credits", async () => {
  if (!client) return;
  const a = await account();
  const raise = (kind: "exhausted" | "topup_success") =>
    enqueueBillingCreditNotification(client!.db, {
      accountId: a.accountId,
      operationKey: crypto.randomUUID(),
      kind,
      details: { availableBalanceMicros: 0, amountMicros: 10_000_000 },
    });
  const current = async () =>
    (await listBillingCreditNotifications(client!.db, { ...a, currentOnly: true })).map(
      (notice) => notice.id,
    );
  await withRlsContext(client.db, { accountId: a.accountId }, async (tx) => {
    await tx.execute(sql`insert into billing_credit_alert_settings(account_id,low_active,exhausted_active)
      values(${a.accountId}::uuid,true,true)
      on conflict(account_id) do update set low_active=true,exhausted_active=true`);
  });
  const exhausted = await raise("exhausted");
  // The charge went to usage debt: still used up.
  const added = await raise("topup_success");
  expect(await current()).toEqual([added, exhausted]);
  await dismissBillingCreditNotification(client.db, { ...a, notificationId: added });
  expect(await current()).toEqual([exhausted]);
});

test("the inbox read shows only the current balance incident as the detector runs", async () => {
  if (!client) return;
  const a = await account();
  const current = async () =>
    (await listBillingCreditNotifications(client!.db, { ...a, currentOnly: true })).map(
      (notice) => notice.id,
    );
  const step = async (amount: number, type = "grant") => {
    await ledger(a.accountId, amount, type);
    await due(a.accountId);
    return evaluateBillingCreditAlerts(client!.db, a.accountId);
  };
  await step(20_000_000);
  // $5 left, below the $10 threshold: low.
  const low = await step(-15_000_000, "model_usage");
  expect(await current()).toEqual(low);
  // A grant back above the threshold ends it, with no notice of its own.
  expect(await step(10_000_000)).toEqual([]);
  expect(await current()).toEqual([]);
  // Used up, refilled part-way (still low), used up again: only the newest shows.
  const first = await step(-15_000_000, "model_usage");
  expect(await current()).toEqual(first);
  expect(await step(3_000_000)).toEqual([]);
  expect(await current()).toEqual([]);
  const second = await step(-3_000_000, "model_usage");
  expect(second).toHaveLength(1);
  expect(await current()).toEqual(second);
  expect((await listBillingCreditNotifications(client.db, a)).map((notice) => notice.kind)).toEqual(
    ["exhausted", "exhausted", "low_balance"],
  );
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

test("spend floors, baseline history, excluded reversals, recovery and rolling-day suppression", async () => {
  expect(
    unusualCreditSpend({
      historyHours: 23.99,
      baselineSpendMicros: 0,
      lastHourSpendMicros: 10_000_000,
    }),
  ).toBe(false);
  expect(
    unusualCreditSpend({
      historyHours: 168,
      baselineSpendMicros: 0,
      lastHourSpendMicros: 9_999_999,
    }),
  ).toBe(false);
  expect(
    unusualCreditSpend({
      historyHours: 24,
      baselineSpendMicros: 48_000_000,
      lastHourSpendMicros: 10_000_000,
    }),
  ).toBe(true);
  if (!client) return;
  const a = await account();
  await ledger(a.accountId, 100_000_000, "grant", 48);
  await ledger(a.accountId, -15_000_000, "credit_refund");
  expect(await evaluateBillingCreditAlerts(client.db, a.accountId)).toEqual([]);
  await ledger(a.accountId, -10_000_000, "model_usage");
  await due(a.accountId);
  expect(await evaluateBillingCreditAlerts(client.db, a.accountId)).toHaveLength(1);
  await due(a.accountId);
  expect(await evaluateBillingCreditAlerts(client.db, a.accountId)).toEqual([]);
  await fixture!
    .admin`update credit_ledger_entries set created_at=now()-interval '2 hours' where account_id=${a.accountId} and type='model_usage'`;
  await due(a.accountId);
  await evaluateBillingCreditAlerts(client.db, a.accountId);
  await ledger(a.accountId, -10_000_000, "model_usage");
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
  await spend(a.accountId, prod, -40_000_000, 3); // outside the one-hour window
  await spend(a.accountId, prod, -20_000_000, 0, "credit_refund"); // not spend
  await spend(a.accountId, dev, -4_000_000, 0);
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
  const context = await claimContext(a.accountId);
  expect(context.organizationName).toBe("Pronta");
  expect(context.spend).toEqual({
    windowHours: 1,
    workspaces: [
      { kind: "workspace", workspaceId: dev, name: "Dev <b>", spendMicros: 9_000_000 },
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
