import { afterAll, beforeAll, expect, test } from "bun:test";
import type Stripe from "stripe";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import {
  applyCreditLedgerEntryOnce,
  AUTO_TOP_UP_PAUSE_REASONS,
  autoTopUpCreditKey,
  billingAutoTopUpStore,
  createDb,
  ensureManagedAccessForUser,
  getBillingBalance,
  getCreditLedgerEntry,
  dismissBillingCreditNotification,
  enqueueBillingAutoTopUpNotification,
  listBillingCreditNotifications,
  type DbClient,
} from "@opengeni/db";
import type { ApiRouteDeps } from "@opengeni/core";
import { handleStripeWebhookEvent } from "../src/routes/billing";

let database: RestrictedRuntimeTestDatabase | null = null;
let client: DbClient | null = null;
beforeAll(async () => {
  database = await acquireRestrictedRuntimeTestDatabase(
    "auto-top-up-adjustments",
    "adjustment_data",
  );
  if (!database) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") throw new Error("PostgreSQL required");
    return;
  }
  client = createDb(database.appUrl, { max: 2, searchPath: database.schema });
}, 180_000);
afterAll(async () => {
  await client?.close();
  await database?.release();
}, 180_000);

async function fixture() {
  const userId = crypto.randomUUID();
  const accountId = (
    await ensureManagedAccessForUser(client!.db, {
      userId,
      email: `${userId}@example.test`,
      name: "Auto-top-up adjustment",
    })
  ).defaultAccountId!;
  await database!
    .admin`insert into auth_users(id,name,email,email_verified) values(${userId},'Owner',${`${userId}@example.test`},true)`;
  const key = crypto.randomUUID(),
    paymentId = `pi_${key}`;
  const metadata = {
    opengeni_account_id: accountId,
    opengeni_auto_top_up_v1: "1",
    opengeni_auto_top_up_operation: key,
    opengeni_credit_idempotency_key: autoTopUpCreditKey(key),
    opengeni_credit_micros: "25000000",
    opengeni_credit_coupon_v1: "1",
  };
  const deps = {
    db: client!.db,
    settings: testSettings({ billingMode: "stripe" }),
  } as ApiRouteDeps;
  const stripe = {
    paymentIntents: { retrieve: async () => ({ id: paymentId, metadata }) },
  } as unknown as Stripe;
  const grant = () =>
    applyCreditLedgerEntryOnce(client!.db, {
      accountId,
      type: "credit_topup",
      amountMicros: 25_000_000,
      sourceType: "stripe_auto_top_up",
      sourceId: paymentId,
      idempotencyKey: autoTopUpCreditKey(key),
      metadata: { stripeAmountTotalCents: 2750, stripePaymentIntentId: paymentId },
    });
  const event = (type: string, object: unknown) =>
    ({ id: `evt_${crypto.randomUUID()}`, type, livemode: false, data: { object } }) as Stripe.Event;
  const store = billingAutoTopUpStore(client!.db);
  const enable = () =>
    store.locked(accountId, (account) =>
      account.update(`user:${userId}`, {
        accountId,
        enabled: true,
        thresholdMicros: 10_000_000,
        amountMicros: 25_000_000,
        monthlyCapMicros: 100_000_000,
        idempotencyKey: crypto.randomUUID(),
      }),
    );
  const topUp = async () => {
    const settings = await store.locked(accountId, (account) => account.settings());
    return { enabled: settings?.enabled, reason: settings?.failure_reason ?? null };
  };
  const notices = async () =>
    (
      await listBillingCreditNotifications(client!.db, { accountId, subjectId: `user:${userId}` })
    ).filter((notice) => notice.kind === "topup_failed");
  /** Kinds in the inbox, which leaves out notices whose state is over. */
  const inbox = async () =>
    (
      await listBillingCreditNotifications(client!.db, {
        accountId,
        subjectId: `user:${userId}`,
        currentOnly: true,
      })
    ).map((notice) => notice.pauseReason ?? notice.kind);
  const refund = (id: string, status: string, amount = 2750, type = "refund.updated") =>
    handleStripeWebhookEvent(
      deps,
      stripe,
      event(type, { id, status, amount, payment_intent: paymentId, metadata: {} }),
    );
  const general = async () => (await getBillingBalance(client!.db, accountId)).generalBalanceMicros;
  return {
    ...{ accountId, paymentId, metadata, deps, stripe, grant, event },
    ...{ userId, enable, topUp, notices, inbox, refund, general },
  };
}

test("refund arriving before settlement retries, then reverses only the original credit part once", async () => {
  if (!client) return;
  const f = await fixture();
  const refundId = `re_${crypto.randomUUID()}`;
  const event = f.event("refund.created", {
    id: refundId,
    status: "succeeded",
    amount: 1375,
    payment_intent: f.paymentId,
    metadata: {},
  });
  await expect(handleStripeWebhookEvent(f.deps, f.stripe, event)).rejects.toThrow(
    "missing a settled checkout",
  );
  await f.grant();
  await handleStripeWebhookEvent(f.deps, f.stripe, event);
  await handleStripeWebhookEvent(f.deps, f.stripe, event);
  expect(
    (await getCreditLedgerEntry(client.db, f.accountId, `stripe:refund:${refundId}`))?.amountMicros,
  ).toBe(-12_500_000);
}, 180_000);

test("out-of-order won dispute materializes one hold and one release for the paid top-up", async () => {
  if (!client) return;
  const f = await fixture();
  await f.grant();
  const disputeId = `dp_${crypto.randomUUID()}`;
  const dispute = { id: disputeId, status: "won", amount: 2750, metadata: f.metadata };
  await handleStripeWebhookEvent(f.deps, f.stripe, f.event("charge.dispute.closed", dispute));
  await handleStripeWebhookEvent(f.deps, f.stripe, f.event("charge.dispute.created", dispute));
  await handleStripeWebhookEvent(
    f.deps,
    f.stripe,
    f.event("charge.dispute.funds_reinstated", dispute),
  );
  expect(
    (await getCreditLedgerEntry(client.db, f.accountId, `stripe:dispute_hold:${disputeId}`))
      ?.amountMicros,
  ).toBe(-25_000_000);
  expect(
    (await getCreditLedgerEntry(client.db, f.accountId, `stripe:dispute_release:${disputeId}`))
      ?.amountMicros,
  ).toBe(25_000_000);
}, 180_000);

const newRefund = () => `re_${crypto.randomUUID()}`;
const ON = { enabled: true, reason: null };

test.each([
  ["succeeded, then failed", ["succeeded", "failed"]],
  ["failed, then a late succeeded", ["failed", "succeeded"]],
  ["succeeded, then canceled", ["succeeded", "canceled"]],
  ["repeated in any order", ["succeeded", "failed", "succeeded", "failed", "failed", "succeeded"]],
  ["pending, then failed", ["pending", "failed"]],
] as const)(
  "a refund that fails returns its credits once: %s",
  async (_name, statuses) => {
    if (!client) return;
    const f = await fixture();
    await f.grant();
    const id = newRefund();
    for (const status of statuses)
      await f.refund(id, status, 1375, status === "failed" ? "refund.failed" : "refund.updated");
    expect(await f.general()).toBe(25_000_000);
    const [debit, returned] = await Promise.all([
      getCreditLedgerEntry(client.db, f.accountId, `stripe:refund:${id}`),
      getCreditLedgerEntry(client.db, f.accountId, `stripe:refund_return:${id}`),
    ]);
    expect(debit?.amountMicros).toBe(-12_500_000);
    expect(returned?.amountMicros).toBe(12_500_000);
    // Paid credit comes back as paid credit.
    expect(debit?.metadata.paidCreditMicros).toBe(-12_500_000);
    expect(returned?.metadata.paidCreditMicros).toBe(12_500_000);
  },
  180_000,
);

test("concurrent deliveries of a refund's success and failure return its credits once", async () => {
  if (!client) return;
  const f = await fixture();
  await f.grant();
  const id = newRefund();
  await Promise.all(
    ["succeeded", "failed", "failed", "succeeded"].map((status) => f.refund(id, status)),
  );
  expect(await f.general()).toBe(25_000_000);
}, 180_000);

test("only a full refund pauses automatic top-up, and tells the owner once", async () => {
  if (!client) return;
  const f = await fixture();
  await f.grant();
  await f.enable();
  await f.refund(newRefund(), "succeeded", 1000);
  expect(await f.topUp()).toEqual(ON);
  // A refund that failed gave no money back, so it doesn't count.
  const failed = newRefund();
  await f.refund(failed, "succeeded", 1000);
  await f.refund(failed, "failed", 1000);
  expect(await f.topUp()).toEqual(ON);
  await f.refund(newRefund(), "succeeded", 1000);
  expect(await f.topUp()).toEqual(ON);
  const last = newRefund();
  await f.refund(last, "succeeded", 750);
  expect(await f.topUp()).toEqual({ enabled: false, reason: AUTO_TOP_UP_PAUSE_REASONS.refund });
  expect((await f.notices()).map((notice) => notice.pauseReason)).toEqual(["refund"]);
  // A repeated event never undoes the owner's choice.
  await f.enable();
  await f.refund(last, "succeeded", 750);
  expect(await f.topUp()).toEqual(ON);
  expect(await f.notices()).toHaveLength(1);
}, 180_000);

test("a dispute pauses automatic top-up until the owner turns it on, even once won", async () => {
  if (!client) return;
  const f = await fixture();
  await f.grant();
  await f.enable();
  const dispute = { id: `dp_${crypto.randomUUID()}`, amount: 500, metadata: f.metadata };
  const send = (type: string, status: string) =>
    handleStripeWebhookEvent(f.deps, f.stripe, f.event(type, { ...dispute, status }));
  await send("charge.dispute.created", "needs_response");
  const paused = { enabled: false, reason: AUTO_TOP_UP_PAUSE_REASONS.dispute };
  expect(await f.topUp()).toEqual(paused);
  await send("charge.dispute.closed", "won");
  expect(await f.topUp()).toEqual(paused);
  expect((await f.notices()).map((notice) => notice.pauseReason)).toEqual(["dispute"]);
  await f.enable();
  await send("charge.dispute.funds_withdrawn", "needs_response");
  expect(await f.topUp()).toEqual(ON);
}, 180_000);

test("a dispute resolved before it is reported still pauses automatic top-up once", async () => {
  if (!client) return;
  const f = await fixture();
  await f.grant();
  await f.enable();
  const dispute = { id: `dp_${crypto.randomUUID()}`, amount: 2750, metadata: f.metadata };
  const send = (type: string, status: string) =>
    handleStripeWebhookEvent(f.deps, f.stripe, f.event(type, { ...dispute, status }));
  await send("charge.dispute.closed", "won");
  expect((await f.topUp()).reason).toBe(AUTO_TOP_UP_PAUSE_REASONS.dispute);
  expect(await f.general()).toBe(25_000_000);
  await f.enable();
  await send("charge.dispute.created", "needs_response");
  await send("charge.dispute.funds_reinstated", "won");
  expect(await f.topUp()).toEqual(ON);
  expect(await f.notices()).toHaveLength(1);
  expect(await f.general()).toBe(25_000_000);
}, 180_000);

test("a dispute release returns what its hold took, on the organization it was taken from", async () => {
  if (!client) return;
  const f = await fixture();
  const other = await fixture();
  await f.grant();
  await other.grant();
  const id = `dp_${crypto.randomUUID()}`;
  const send = (type: string, status: string, amount: number, metadata = f.metadata) =>
    handleStripeWebhookEvent(f.deps, f.stripe, f.event(type, { id, status, amount, metadata }));
  await send("charge.dispute.created", "needs_response", 550);
  expect(await f.general()).toBe(20_000_000);
  await expect(send("charge.dispute.closed", "won", 550, other.metadata)).rejects.toThrow(
    "dispute hold is missing",
  );
  expect(await other.general()).toBe(25_000_000);
  await send("charge.dispute.closed", "won", 2750);
  expect(await f.general()).toBe(25_000_000);
}, 180_000);

test("a failed refund returns the credits its debit took, whatever amount it reports", async () => {
  if (!client) return;
  const f = await fixture();
  await f.grant();
  const id = newRefund();
  await f.refund(id, "succeeded", 550);
  expect(await f.general()).toBe(20_000_000);
  await f.refund(id, "failed", 2750);
  expect(await f.general()).toBe(25_000_000);
}, 180_000);

test("a payment still in flight at a pause neither replaces its reason nor hides its notice", async () => {
  if (!client) return;
  const f = await fixture();
  await f.grant();
  const store = billingAutoTopUpStore(client.db, enqueueBillingAutoTopUpNotification);
  const reserve = () =>
    store.locked(f.accountId, async (account) => {
      const key = crypto.randomUUID();
      await account.reserve({
        key,
        creditMicros: 25_000_000,
        chargeMicros: 27_500_000,
        intent: {
          provider: "stripe:test",
          customerId: "cus_test",
          paymentMethodId: "pm_test",
          consentSubject: `user:${f.userId}`,
          settingsRevision: crypto.randomUUID(),
          taxCalculationId: "taxcalc_test",
          taxExpiresAt: 0,
          receiptEmail: null,
        },
      });
      await account.bind(key, `pi_${key}`);
      return (await account.operation(key))!;
    });
  const paused = { enabled: false, reason: AUTO_TOP_UP_PAUSE_REASONS.refund };
  const subjectId = `user:${f.userId}`;

  await f.enable();
  await store.locked(f.accountId, async (account) => {
    const key = crypto.randomUUID();
    const card = { provider: "stripe:test", customerId: "cus_test" };
    await account.startSetup(subjectId, key, card.provider, card.customerId);
    await account.finishSetup({
      ...{ ...card, key, subject: subjectId },
      ...{ methodId: "pm_test", brand: "visa", last4: "4242" },
    });
  });
  const stopped = await reserve();
  await f.refund(newRefund(), "succeeded");
  await store.locked(f.accountId, async (account) => {
    await account.failed(stopped, "Automatic top-up stopped before payment.");
    await account.disable("Automatic top-up stopped before payment.");
    await account.deliverOutstanding();
  });
  expect(await f.topUp()).toEqual(paused);
  expect((await f.notices()).map((notice) => notice.pauseReason)).toEqual(["refund"]);

  await f.enable();
  const charged = await reserve();
  await f.refund(newRefund(), "succeeded");
  await store.locked(f.accountId, (account) =>
    account.succeeded(charged, new Date().toISOString()),
  );
  expect(await f.topUp()).toEqual(paused);
  expect(await f.inbox()).toEqual(["topup_success", "refund"]);
  const [added] = await listBillingCreditNotifications(client.db, {
    accountId: f.accountId,
    subjectId,
  });
  await dismissBillingCreditNotification(client.db, {
    accountId: f.accountId,
    subjectId,
    notificationId: added!.id,
  });
  expect(await f.inbox()).toEqual(["refund"]);
  // The owner's own choice ends it.
  await f.enable();
  expect(await f.inbox()).toEqual([]);
}, 180_000);

test("a refund or dispute leaves top-up alone when the owner already had it off", async () => {
  if (!client) return;
  const f = await fixture();
  await f.grant();
  await f.refund(newRefund(), "succeeded");
  expect((await f.topUp()).reason).toBeNull();
  expect(await f.notices()).toHaveLength(0);
}, 180_000);
