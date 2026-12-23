import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { sql, type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import {
  acceptOrganizationInvitation,
  applyCreditDebitAfterUse,
  applyCreditLedgerEntry,
  completeOrganizationUserSetup,
  completeSelfServiceOrganizationSetup,
  createDb,
  createOrganizationInvitation,
  ensureManagedAccessForUser,
  ensureManagedAccessForUserWithOrganizationMemberships,
  expirePlanCreditPeriod,
  freePlanCreditEligible,
  getBillingBalance,
  grantPlanCreditPeriod,
  nestedPostgresSqlState,
  readSubscriptionPlanCatalog,
  replacePlanCreditPeriod,
  upsertOrganizationPlan,
  withRlsContext,
  type DbClient,
  type PlanCreditPeriodInput,
} from "../src";
import { rawRows, type Database } from "../src/database";
import { evaluateRuntimeDatabasePosture } from "../src/runtime-posture/contract";
import { inspectRuntimeDatabasePosture } from "../src/runtime-posture/inspection";
import { ensureOrganizationUserSetupIntent } from "./helpers/workspace-rows";

let shared: RestrictedRuntimeTestDatabase | null = null;
let client: DbClient | null = null;
const M = 1_000_000;
beforeAll(async () => {
  shared = await acquireRestrictedRuntimeTestDatabase("subscription-plans");
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") throw new Error("PostgreSQL required");
    return;
  }
  client = createDb(shared.appUrl, { max: 4, searchPath: shared.schema });
}, 180_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 180_000);

async function account() {
  const userId = crypto.randomUUID();
  const access = await ensureManagedAccessForUser(client!.db, {
    userId,
    email: `${userId}@example.test`,
    name: "Plan owner",
  });
  return { accountId: access.defaultAccountId!, subject: `user:${userId}` };
}
async function activate(accountId: string, planKey = "pro", duration = 3_600_000) {
  const input: PlanCreditPeriodInput = {
    accountId,
    planKey,
    periodStart: new Date(Date.now() - 1000),
    periodEnd: new Date(Date.now() + duration),
    ...(planKey === "free" ? {} : { stripeSubscriptionId: `sub_${crypto.randomUUID()}` }),
  };
  await sync(input);
  return input;
}
async function sync(input: PlanCreditPeriodInput) {
  await upsertOrganizationPlan(client!.db, {
    ...input,
    status: "active",
    currentPeriodStart: input.periodStart,
    currentPeriodEnd: input.periodEnd,
  });
}
const topup = (accountId: string, amountMicros: number) =>
  applyCreditLedgerEntry(client!.db, {
    accountId,
    type: "credit_topup",
    amountMicros,
    idempotencyKey: crypto.randomUUID(),
  });
const debit = (accountId: string, amountMicros: number, type = "future_resource_debit") =>
  applyCreditDebitAfterUse(client!.db, {
    accountId,
    type,
    amountMicros,
    sourceType: "test",
    sourceId: crypto.randomUUID(),
    idempotencyKey: crypto.randomUUID(),
  });
async function expectState(action: () => Promise<unknown>, state: string) {
  let failure: unknown;
  try {
    await action();
  } catch (error) {
    failure = error;
  }
  expect(nestedPostgresSqlState(failure)).toBe(state);
}

test("ships inert defaults and preserves legacy organizations, with least-privilege runtime posture", async () => {
  if (!client || !shared) return;
  const { plans } = await readSubscriptionPlanCatalog(client.db);
  expect(
    plans.map(({ key, monthlyPriceMicros, monthlyCreditMicros, seatLimit }) => [
      key,
      monthlyPriceMicros,
      monthlyCreditMicros,
      seatLimit,
    ]),
  ).toEqual([
    ["free", 0, 10 * M, 5],
    ["pro", 20 * M, 200 * M, 10],
    ["max", 200 * M, 2000 * M, null],
    ["enterprise", null, 0, null],
  ]);
  const { accountId } = await account();
  expect((await topup(accountId, 25 * M)).plan).toBeNull();
  await debit(accountId, 30 * M);
  expect((await getBillingBalance(client.db, accountId)).balanceMicros).toBe(-5 * M);
  const options = {
    expectedRole: "opengeni_app",
    rlsStrategy: "force" as const,
    targetSchema: shared.schema,
  };
  expect(
    evaluateRuntimeDatabasePosture(
      await inspectRuntimeDatabasePosture(client.db, options),
      options,
    ),
  ).toEqual([]);
  await expectState(
    () =>
      withRlsContext(client!.db, { accountId }, (tx) =>
        tx.execute(sql`delete from organization_plans where account_id = ${accountId}::uuid`),
      ),
    "42501",
  );
}, 180_000);

test("grants general plan credit once under concurrent retries, and rejects changed terms", async () => {
  if (!client || !shared) return;
  const { accountId } = await account();
  const input = await activate(accountId);
  const periods = await Promise.all(
    Array.from({ length: 8 }, () => grantPlanCreditPeriod(client!.db, input)),
  );
  expect(new Set(periods.map((p) => p.id)).size).toBe(1);
  const balance = await getBillingBalance(client.db, accountId);
  expect(balance).toMatchObject({
    balanceMicros: 200 * M,
    generalBalanceMicros: 200 * M,
    promotionalCredits: [],
    plan: {
      key: "pro",
      label: "Pro",
      creditGrantedMicros: 200 * M,
      creditRemainingMicros: 200 * M,
      seatLimit: 10,
      seatsUsed: 1,
    },
  });
  const [grant] =
    await shared.admin`select workspace_id, eligible_model_ids, type from credit_ledger_entries where id = ${periods[0]!.grant_entry_id}`;
  expect(grant).toEqual({
    workspace_id: null,
    eligible_model_ids: null,
    type: "plan_credit_grant",
  });
  await expectState(
    () =>
      grantPlanCreditPeriod(client!.db, {
        ...input,
        periodEnd: new Date(input.periodEnd.getTime() + 1000),
      }),
    "23505",
  );
  await expectState(
    () => expirePlanCreditPeriod(client!.db, { accountId, periodId: periods[0]!.id }),
    "55000",
  );
}, 180_000);

test("spends plan before promotional and top-up credit; refunds reduce usage and expiry preserves other funding", async () => {
  if (!client || !shared) return;
  const { accountId } = await account();
  const input = await activate(accountId);
  const period = await grantPlanCreditPeriod(client.db, input);
  await topup(accountId, 50 * M);
  await applyCreditLedgerEntry(client.db, {
    accountId,
    type: "grant",
    amountMicros: 100 * M,
    eligibleModelIds: ["model-a"],
    idempotencyKey: crypto.randomUUID(),
  });
  expect(
    (
      await applyCreditDebitAfterUse(client.db, {
        accountId,
        type: "model_usage_debit",
        amountMicros: 150 * M,
        usage: "model-a",
        sourceType: "model_response",
        sourceId: crypto.randomUUID(),
        idempotencyKey: crypto.randomUUID(),
      })
    ).grantDebitedMicros,
  ).toBe(0);
  expect(
    (await getBillingBalance(client.db, accountId)).promotionalCredits?.[0]?.remainingMicros,
  ).toBe(100 * M);
  const videoSource = crypto.randomUUID();
  await applyCreditDebitAfterUse(client.db, {
    accountId,
    type: "video_generation_debit",
    amountMicros: 40 * M,
    sourceType: "video_generation_operation",
    sourceId: videoSource,
    idempotencyKey: crypto.randomUUID(),
  });
  await applyCreditLedgerEntry(client.db, {
    accountId,
    type: "video_generation_refund",
    amountMicros: 10 * M,
    sourceType: "video_generation_operation",
    sourceId: videoSource,
    idempotencyKey: crypto.randomUUID(),
  });
  expect((await getBillingBalance(client.db, accountId)).plan?.creditRemainingMicros).toBe(20 * M);
  const expired = await expirePlanCreditPeriod(client.db, {
    accountId,
    periodId: period.id,
    force: true,
  });
  expect(expired.usage_at_expiry_micros).toBe(180 * M);
  expect(await getBillingBalance(client.db, accountId)).toMatchObject({
    balanceMicros: 150 * M,
    generalBalanceMicros: 50 * M,
    promotionalCredits: [{ remainingMicros: 100 * M }],
    plan: { creditRemainingMicros: 0 },
  });
  expect(
    await expirePlanCreditPeriod(client.db, { accountId, periodId: period.id, force: true }),
  ).toEqual(expired);
  const [expiry] =
    await shared.admin`select workspace_id, amount_micros from credit_ledger_entries where id = ${expired.expiry_entry_id}`;
  expect(expiry).toEqual({ workspace_id: null, amount_micros: String(-20 * M) });
}, 180_000);

test("a request exhausts the plan mid-charge before using promotional credit, then top-ups", async () => {
  if (!client) return;
  const { accountId } = await account();
  await grantPlanCreditPeriod(client.db, await activate(accountId));
  await topup(accountId, 50 * M);
  await applyCreditLedgerEntry(client.db, {
    accountId,
    type: "grant",
    amountMicros: 100 * M,
    eligibleModelIds: ["model-a"],
    idempotencyKey: crypto.randomUUID(),
  });
  await applyCreditDebitAfterUse(client.db, {
    accountId,
    type: "model_usage_debit",
    amountMicros: 180 * M,
    usage: "model-a",
    sourceType: "test",
    sourceId: crypto.randomUUID(),
    idempotencyKey: crypto.randomUUID(),
  });
  const mixed = await applyCreditDebitAfterUse(client.db, {
    accountId,
    type: "model_usage_debit",
    amountMicros: 80 * M,
    usage: "model-a",
    sourceType: "model_response",
    sourceId: crypto.randomUUID(),
    idempotencyKey: crypto.randomUUID(),
  });
  expect(mixed.grantDebitedMicros).toBe(60 * M);
  expect(mixed.balance).toMatchObject({
    balanceMicros: 90 * M,
    generalBalanceMicros: 50 * M,
    plan: { creditRemainingMicros: 0 },
    promotionalCredits: [{ remainingMicros: 40 * M }],
  });
  await applyCreditDebitAfterUse(client.db, {
    accountId,
    type: "model_usage_debit",
    amountMicros: 60 * M,
    usage: "model-a",
    sourceType: "test",
    sourceId: crypto.randomUUID(),
    idempotencyKey: crypto.randomUUID(),
  });
  expect(await getBillingBalance(client.db, accountId)).toMatchObject({
    balanceMicros: 30 * M,
    generalBalanceMicros: 30 * M,
    promotionalCredits: [],
    plan: { creditRemainingMicros: 0 },
  });
}, 180_000);

test("funding and Stripe adjustments are not usage; unknown usage types and backdated settlements are", async () => {
  if (!client) return;
  const { accountId } = await account();
  const input = await activate(accountId);
  await grantPlanCreditPeriod(client.db, input);
  for (const type of [
    "credit_topup",
    "grant",
    "manual_credit_grant",
    "credit_refund",
    "credit_dispute_hold",
    "credit_dispute_release",
  ]) {
    await applyCreditLedgerEntry(client.db, {
      accountId,
      type,
      amountMicros: type === "credit_refund" || type === "credit_dispute_hold" ? -M : M,
      idempotencyKey: crypto.randomUUID(),
    });
  }
  await applyCreditDebitAfterUse(client.db, {
    accountId,
    amountMicros: 7 * M,
    type: "new_resource",
    sourceType: "test",
    sourceId: "backdated",
    idempotencyKey: crypto.randomUUID(),
    occurredAt: new Date("2000-01-01"),
  });
  expect((await getBillingBalance(client.db, accountId)).plan?.creditRemainingMicros).toBe(193 * M);
}, 180_000);

test("expiry never makes an exhausted or negative balance more negative", async () => {
  if (!client || !shared) return;
  const { accountId } = await account();
  const period = await grantPlanCreditPeriod(client.db, await activate(accountId));
  await debit(accountId, 250 * M);
  await expirePlanCreditPeriod(client.db, { accountId, periodId: period.id, force: true });
  expect((await getBillingBalance(client.db, accountId)).balanceMicros).toBe(-50 * M);
  await topup(accountId, 75 * M);
  expect((await getBillingBalance(client.db, accountId)).balanceMicros).toBe(25 * M);
}, 180_000);

test("opening debt is already consumed plan credit and cannot expire a later purchased top-up", async () => {
  if (!client) return;
  const { accountId } = await account();
  await debit(accountId, 100 * M);
  const period = await grantPlanCreditPeriod(client.db, await activate(accountId));
  expect(period.opening_debt_micros).toBe(100 * M);
  expect((await getBillingBalance(client.db, accountId)).plan?.creditRemainingMicros).toBe(100 * M);
  await topup(accountId, 100 * M);
  await expirePlanCreditPeriod(client.db, { accountId, periodId: period.id, force: true });
  expect((await getBillingBalance(client.db, accountId)).balanceMicros).toBe(100 * M);
}, 180_000);

test("a refund of a pre-plan or prior-period video debit cannot inflate the new plan's expiry", async () => {
  if (!client) return;
  const { accountId } = await account();
  const sourceId = crypto.randomUUID();
  await topup(accountId, 100 * M);
  await applyCreditDebitAfterUse(client.db, {
    accountId,
    type: "video_generation_debit",
    amountMicros: 40 * M,
    sourceType: "video_generation_operation",
    sourceId,
    idempotencyKey: crypto.randomUUID(),
  });
  const period = await grantPlanCreditPeriod(client.db, await activate(accountId));
  await applyCreditLedgerEntry(client.db, {
    accountId,
    type: "video_generation_refund",
    amountMicros: 40 * M,
    sourceType: "video_generation_operation",
    sourceId,
    idempotencyKey: crypto.randomUUID(),
  });
  await debit(accountId, 50 * M);
  expect((await getBillingBalance(client.db, accountId)).plan?.creditRemainingMicros).toBe(150 * M);
  await expirePlanCreditPeriod(client.db, { accountId, periodId: period.id, force: true });
  expect((await getBillingBalance(client.db, accountId)).balanceMicros).toBe(100 * M);
}, 180_000);

test("ended plan credit is unavailable before maintenance and ledger writers expire it before settlement", async () => {
  if (!client || !shared) return;
  const { accountId } = await account();
  const period = await grantPlanCreditPeriod(client.db, await activate(accountId));
  await topup(accountId, 100 * M);
  // The period ends now, after the top-up was bought inside it. A short real
  // period would make this depend on setup speed: if it ended before the
  // top-up, the top-up's own settlement would already have expired it.
  await shared.admin`update plan_credit_periods set period_end=clock_timestamp() where id=${period.id}`;
  await shared.admin`update organization_plans set current_period_end=(select period_end from plan_credit_periods where id=${period.id}) where account_id=${accountId}`;
  expect(await getBillingBalance(client.db, accountId)).toMatchObject({
    balanceMicros: 100 * M,
    generalBalanceMicros: 100 * M,
    plan: { creditRemainingMicros: 0, creditPendingExpiryMicros: 200 * M },
  });
  const [physical] =
    await shared.admin`select expired_at from plan_credit_periods where id=${period.id}`;
  expect(physical!.expired_at).toBeNull();
  await debit(accountId, 150 * M);
  expect(await getBillingBalance(client.db, accountId)).toMatchObject({
    balanceMicros: -50 * M,
    generalBalanceMicros: -50 * M,
    plan: { creditPendingExpiryMicros: 0 },
  });
  await topup(accountId, 75 * M);
  expect((await getBillingBalance(client.db, accountId)).balanceMicros).toBe(25 * M);
}, 180_000);

test("late video refunds preserve purchased funding but never roll expired plan funding into the new period", async () => {
  if (!client) return;
  for (const cost of [40 * M, 250 * M]) {
    const { accountId } = await account();
    const old = await grantPlanCreditPeriod(client.db, await activate(accountId));
    await topup(accountId, 100 * M);
    const sourceId = crypto.randomUUID();
    await applyCreditDebitAfterUse(client.db, {
      accountId,
      type: "video_generation_debit",
      amountMicros: cost,
      sourceType: "video_generation_operation",
      sourceId,
      idempotencyKey: crypto.randomUUID(),
    });
    await expirePlanCreditPeriod(client.db, { accountId, periodId: old.id, force: true });
    await grantPlanCreditPeriod(client.db, await activate(accountId, "max"));
    const refundKey = crypto.randomUUID();
    const refund = {
      accountId,
      type: "video_generation_refund",
      amountMicros: cost,
      sourceType: "video_generation_operation",
      sourceId,
      idempotencyKey: refundKey,
    };
    await applyCreditLedgerEntry(client.db, refund);
    await applyCreditLedgerEntry(client.db, refund);
    expect(await getBillingBalance(client.db, accountId)).toMatchObject({
      balanceMicros: 2100 * M,
      plan: { creditRemainingMicros: 2000 * M },
    });
  }
}, 180_000);

test("a state sync before invoice payment keeps spending the already-granted allowance first", async () => {
  if (!client) return;
  const { accountId } = await account();
  await grantPlanCreditPeriod(client.db, await activate(accountId));
  await applyCreditLedgerEntry(client.db, {
    accountId,
    type: "grant",
    amountMicros: 100 * M,
    eligibleModelIds: ["model-a"],
    idempotencyKey: crypto.randomUUID(),
  });
  const unpaid = await activate(accountId, "max");
  await upsertOrganizationPlan(client.db, {
    ...unpaid,
    status: "past_due",
    currentPeriodStart: unpaid.periodStart,
    currentPeriodEnd: unpaid.periodEnd,
  });
  const charged = await applyCreditDebitAfterUse(client.db, {
    accountId,
    type: "model_usage_debit",
    amountMicros: 50 * M,
    usage: "model-a",
    sourceType: "model_response",
    sourceId: crypto.randomUUID(),
    idempotencyKey: crypto.randomUUID(),
  });
  expect(charged.grantDebitedMicros).toBe(0);
  expect(charged.balance.plan).toMatchObject({
    key: "max",
    status: "past_due",
    creditGrantedMicros: 200 * M,
    creditRemainingMicros: 150 * M,
  });
}, 180_000);

test("renewal expires the prior period without rollover; late ended grants expire immediately", async () => {
  if (!client || !shared) return;
  const { accountId } = await account();
  // The prior period must still be active while it is spent, or the debit is
  // correctly PAYG against the top-up. Keep enough headroom for slow runners,
  // then wait until the period has actually ended before renewing.
  const input = await activate(accountId, "pro", 3_000);
  await grantPlanCreditPeriod(client.db, input);
  await topup(accountId, 30 * M);
  expect(Date.now()).toBeLessThan(input.periodEnd.getTime());
  await debit(accountId, 50 * M);
  await Bun.sleep(Math.max(0, input.periodEnd.getTime() - Date.now()) + 50);
  const next = { ...input, periodStart: new Date(), periodEnd: new Date(Date.now() + 3_600_000) };
  await sync(next);
  await grantPlanCreditPeriod(client.db, next);
  expect(await getBillingBalance(client.db, accountId)).toMatchObject({
    balanceMicros: 230 * M,
    plan: { creditRemainingMicros: 200 * M },
  });
  const other = await account();
  const late = {
    ...input,
    accountId: other.accountId,
    stripeSubscriptionId: `sub_${crypto.randomUUID()}`,
    periodStart: new Date(Date.now() - 7200000),
    periodEnd: new Date(Date.now() - 3600000),
  };
  await sync(late);
  expect((await grantPlanCreditPeriod(client.db, late)).expired_at).not.toBeNull();
  expect((await getBillingBalance(client.db, other.accountId)).balanceMicros).toBe(0);
}, 180_000);

test("upgrade atomically expires old credit and grants the full new allowance; old and new retries are inert", async () => {
  if (!client) return;
  const { accountId } = await account();
  const input = await activate(accountId);
  const old = await grantPlanCreditPeriod(client.db, input);
  await topup(accountId, 30 * M);
  await debit(accountId, 50 * M);
  const upgraded = {
    ...input,
    planKey: "max",
    periodStart: new Date(),
    periodEnd: new Date(Date.now() + 7200000),
  };
  await sync(upgraded);
  await expectState(() => grantPlanCreditPeriod(client!.db, upgraded), "55000");
  const result = await replacePlanCreditPeriod(client.db, upgraded);
  expect(await getBillingBalance(client.db, accountId)).toMatchObject({
    balanceMicros: 2030 * M,
    plan: { key: "max", creditRemainingMicros: 2000 * M },
  });
  expect((await grantPlanCreditPeriod(client.db, input)).id).toBe(old.id);
  expect(await replacePlanCreditPeriod(client.db, upgraded)).toEqual(result);
  expect((await getBillingBalance(client.db, accountId)).balanceMicros).toBe(2030 * M);
  await expect(
    withRlsContext(client.db, { accountId }, async (tx) => {
      const invalid = { ...upgraded, planKey: "missing", periodStart: new Date(Date.now() + 1) };
      await replacePlanCreditPeriod(tx, invalid);
    }),
  ).rejects.toBeDefined();
  expect((await getBillingBalance(client.db, accountId)).plan?.creditRemainingMicros).toBe(
    2000 * M,
  );
}, 180_000);

test("a paid same-second plan transition has a distinct receipt and cannot refill on replay", async () => {
  if (!client) return;
  const { accountId } = await account();
  const input = await activate(accountId);
  input.periodStart = new Date(Math.floor(input.periodStart.getTime() / 1000) * 1000);
  await sync(input);
  const old = await grantPlanCreditPeriod(client.db, input);
  await topup(accountId, 30 * M);
  await debit(accountId, 50 * M);
  const upgraded = { ...input, planKey: "max" };
  await sync(upgraded);
  const [first, replay] = await Promise.all([
    replacePlanCreditPeriod(client.db, upgraded),
    replacePlanCreditPeriod(client.db, upgraded),
  ]);
  expect(first.id).toBe(replay.id);
  expect(first.idempotency_key).not.toBe(old.idempotency_key);
  expect(await getBillingBalance(client.db, accountId)).toMatchObject({
    balanceMicros: 2030 * M,
    plan: { key: "max", creditRemainingMicros: 2000 * M },
  });
  await debit(accountId, 70 * M);
  expect((await replacePlanCreditPeriod(client.db, upgraded)).id).toBe(first.id);
  expect((await replacePlanCreditPeriod(client.db, input)).id).toBe(old.id);
  expect((await getBillingBalance(client.db, accountId)).balanceMicros).toBe(1960 * M);
}, 180_000);

test("a post-use debit queued before expiry cannot slip into the expired period", async () => {
  if (!client || !shared) return;
  const { accountId } = await account();
  const period = await grantPlanCreditPeriod(client.db, await activate(accountId));
  await topup(accountId, 100 * M);
  let queued: Promise<unknown> | undefined;
  await withRlsContext(client.db, { accountId }, async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${accountId}))`);
    queued = debit(accountId, 50 * M);
    // Observe the real advisory wait, not a timer-based guess.
    for (let attempt = 0; attempt < 200; attempt++) {
      const [row] = await rawRows<{ waiting: number }>(
        tx,
        sql`select count(*)::int waiting from pg_locks where locktype='advisory' and not granted and objid::bigint = (hashtext(${accountId})::bigint & 4294967295)`,
      );
      if (row!.waiting > 0) break;
      if (attempt === 199) throw new Error("Debit did not acquire the account lock");
      await Bun.sleep(5);
    }
    expect(
      (await expirePlanCreditPeriod(tx, { accountId, periodId: period.id, force: true }))
        .usage_at_expiry_micros,
    ).toBe(0);
  });
  await queued;
  expect((await getBillingBalance(client.db, accountId)).balanceMicros).toBe(50 * M);
}, 180_000);

test("interleaved video reversals across expiry preserve exactly the purchased funding", async () => {
  if (!client) return;
  const { accountId } = await account();
  const period = await grantPlanCreditPeriod(client.db, await activate(accountId));
  await topup(accountId, 100 * M);
  const video = async (amountMicros: number) => {
    const sourceId = crypto.randomUUID();
    await applyCreditDebitAfterUse(client!.db, {
      accountId,
      type: "video_generation_debit",
      amountMicros,
      sourceType: "video_generation_operation",
      sourceId,
      idempotencyKey: crypto.randomUUID(),
    });
    return () =>
      applyCreditLedgerEntry(client!.db, {
        accountId,
        type: "video_generation_refund",
        amountMicros,
        sourceType: "video_generation_operation",
        sourceId,
        idempotencyKey: `refund:${sourceId}`,
      });
  };
  const first = await video(200 * M);
  const second = await video(100 * M);
  await first();
  await expirePlanCreditPeriod(client.db, { accountId, periodId: period.id, force: true });
  await second();
  await second();
  expect((await getBillingBalance(client.db, accountId)).balanceMicros).toBe(100 * M);
}, 180_000);

test("driver latency across period end uses one post-lock settlement cutoff", async () => {
  if (!client || !shared) return;
  const { accountId } = await account();
  const period = await grantPlanCreditPeriod(client.db, await activate(accountId, "pro", 1500));
  const deadline = new Date(period.period_end).getTime();
  let intercepted = 0;
  const dialect = new PgDialect();
  const wrap = (db: Database): Database =>
    new Proxy(db, {
      get(target, property) {
        if (property === "transaction")
          return (callback: (tx: Database) => Promise<unknown>, config: unknown) =>
            target.transaction((tx) => callback(wrap(tx as unknown as Database)), config as never);
        if (property === "execute")
          return async (query: SQL) => {
            const result = await target.execute(query);
            if (dialect.sqlToQuery(query).sql.includes("begin_plan_credit_settlement")) {
              expect(Date.now()).toBeLessThan(deadline);
              intercepted++;
              await Bun.sleep(Math.max(0, deadline - Date.now()) + 80);
            }
            return result;
          };
        const value = Reflect.get(target, property);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  await applyCreditDebitAfterUse(wrap(client.db), {
    accountId,
    type: "future_resource_debit",
    amountMicros: 300 * M,
    sourceType: "test",
    sourceId: crypto.randomUUID(),
    idempotencyKey: crypto.randomUUID(),
  });
  expect(intercepted).toBe(1);
  const [entry] =
    await shared.admin`select created_at from credit_ledger_entries where account_id=${accountId} and type='future_resource_debit'`;
  expect(new Date(entry!.created_at).getTime()).toBeLessThan(deadline);
  const expired = await expirePlanCreditPeriod(client.db, { accountId, periodId: period.id });
  expect(expired.usage_at_expiry_micros).toBe(300 * M);
  expect((await getBillingBalance(client.db, accountId)).balanceMicros).toBe(-100 * M);
  // A subsequent charge settles after expiry and owes its full amount.
  await debit(accountId, 300 * M);
  expect((await getBillingBalance(client.db, accountId)).balanceMicros).toBe(-400 * M);
}, 180_000);

test("only the organization that actually received the verified signup trial is Free-eligible", async () => {
  if (!client || !shared) return;
  const userId = crypto.randomUUID();
  await shared.admin`insert into auth_users(id,name,email,email_verified) values (${userId},'Free owner',${`${userId}@example.test`},true)`;
  const setup = await completeSelfServiceOrganizationSetup(client.db, {
    authUserId: userId,
    actorSubjectId: `user:${userId}`,
    organizationName: "Free organization",
    operationId: crypto.randomUUID(),
    requestFingerprint: "a".repeat(64),
    trialCreditsEnabled: true,
    trialCreditModelIds: ["model-a"],
  });
  expect(await freePlanCreditEligible(client.db, setup.organizationId)).toBe(true);
  const input = await activate(setup.organizationId, "free");
  const first = await grantPlanCreditPeriod(client.db, input);
  expect(first.granted_micros).toBe(10 * M);
  expect((await grantPlanCreditPeriod(client.db, input)).id).toBe(first.id);
  const other = await account();
  expect(await freePlanCreditEligible(client.db, other.accountId)).toBe(false);
  const ineligible = await activate(other.accountId, "free");
  await expectState(() => grantPlanCreditPeriod(client!.db, ineligible), "42501");
  await expectState(
    () =>
      withRlsContext(client!.db, { accountId: other.accountId }, (tx) =>
        tx.execute(sql`select free_plan_credit_eligible(${setup.organizationId}::uuid)`),
      ),
    "42501",
  );
  // Free allowance never stacks on top of the paid plan on conversion. The
  // separate verified-signup promotion remains untouched (plan-first spending).
  const beforeUpgrade = await getBillingBalance(client.db, setup.organizationId);
  const paid = await activate(setup.organizationId, "pro");
  paid.periodStart = new Date();
  await sync(paid);
  const replacement = await replacePlanCreditPeriod(client.db, paid);
  expect(replacement.granted_micros).toBe(200 * M);
  expect(await getBillingBalance(client.db, setup.organizationId)).toMatchObject({
    balanceMicros: beforeUpgrade.balanceMicros + 190 * M,
    plan: { key: "pro", creditGrantedMicros: 200 * M, creditRemainingMicros: 200 * M },
    promotionalCredits: beforeUpgrade.promotionalCredits?.filter((grant) => !grant.planCredit),
  });
}, 180_000);

test("pre-existing general debt cannot make a prepaid plan spend promotional funds repeatedly", async () => {
  if (!client) return;
  const { accountId } = await account();
  await debit(accountId, 250 * M);
  await grantPlanCreditPeriod(client.db, await activate(accountId));
  await applyCreditLedgerEntry(client.db, {
    accountId,
    type: "grant",
    amountMicros: 100 * M,
    eligibleModelIds: ["model-a"],
    idempotencyKey: crypto.randomUUID(),
  });
  const spend = () =>
    applyCreditDebitAfterUse(client!.db, {
      accountId,
      type: "model_usage_debit",
      amountMicros: 100 * M,
      usage: "model-a",
      sourceType: "model_response",
      sourceId: crypto.randomUUID(),
      idempotencyKey: crypto.randomUUID(),
    });
  expect((await spend()).grantDebitedMicros).toBe(100 * M);
  // The next response is still charged in full, from general credit only.
  expect(await spend()).toMatchObject({ debitedMicros: 100 * M, grantDebitedMicros: 0 });
  const after = await getBillingBalance(client.db, accountId);
  expect(after.generalBalanceMicros).toBe(-150 * M);
  expect(after.promotionalCredits?.filter((grant) => !grant.planCredit)).toEqual([]);
}, 180_000);

const invite = (accountId: string, actorSubjectId: string, targetSubjectId: string | null = null) =>
  createOrganizationInvitation(client!.db, {
    organizationId: accountId,
    actorSubjectId,
    operationId: crypto.randomUUID(),
    targetSubjectId,
    targetEmail: `${crypto.randomUUID()}@example.test`,
    role: "member",
    expiresAt: new Date(Date.now() + 3600000).toISOString(),
  });

test("seat enforcement serializes concurrent invitations and converts a reservation at the cap", async () => {
  if (!client || !shared) return;
  const { accountId, subject } = await account();
  await activate(accountId, "free");
  const target = `user:${crypto.randomUUID()}`;
  const reserved = await invite(accountId, subject, target);
  const results = await Promise.allSettled(
    Array.from({ length: 8 }, () => invite(accountId, subject)),
  );
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(3);
  expect(
    results
      .filter((r) => r.status === "rejected")
      .every((r) => nestedPostgresSqlState((r as PromiseRejectedResult).reason) === "P0S01"),
  ).toBe(true);
  expect((await getBillingBalance(client.db, accountId)).plan?.seatsUsed).toBe(5);
  await acceptOrganizationInvitation(client.db, {
    organizationId: accountId,
    actorSubjectId: target,
    operationId: crypto.randomUUID(),
    invitationId: reserved.id,
    expectedRevision: reserved.revision,
  });
  expect((await getBillingBalance(client.db, accountId)).plan?.seatsUsed).toBe(5);
}, 180_000);

async function provision(accountId: string, subjectId: string, status = "provisioning") {
  return await shared!.admin.begin(async (tx) => {
    await tx`select set_config('opengeni.organization_tenancy_lifecycle','organization_membership_lifecycle',true),set_config('opengeni.account_id',${accountId},true)`;
    await tx`insert into organization_memberships(account_id,subject_id,role,status) values (${accountId},${subjectId},'member',${status})`;
  });
}

test("seat caps cover provisioning/reactivation, exclude external/service identities, and keep over-limit organizations intact", async () => {
  if (!client || !shared) return;
  const { accountId, subject } = await account();
  for (let i = 0; i < 5; i++) await provision(accountId, `user:${crypto.randomUUID()}`);
  await activate(accountId, "free");
  const reservedSubject = `user:${crypto.randomUUID()}`;
  await provision(accountId, reservedSubject, "suspended");
  await provision(accountId, `external_user:${crypto.randomUUID()}`);
  await provision(accountId, `service:${crypto.randomUUID()}`);
  expect((await getBillingBalance(client.db, accountId)).plan?.seatsUsed).toBe(6);
  await expectState(() => invite(accountId, subject), "P0S01");
  await expectState(() => provision(accountId, `user:${crypto.randomUUID()}`), "P0S01");
  await expectState(async () => {
    await shared!.admin.begin(async (tx) => {
      await tx`select set_config('opengeni.organization_tenancy_lifecycle','organization_membership_lifecycle',true),set_config('opengeni.account_id',${accountId},true)`;
      await tx`update organization_memberships set status='provisioning' where account_id=${accountId} and subject_id=${reservedSubject}`;
    });
  }, "P0S01");
  await upsertOrganizationPlan(client.db, { accountId, planKey: "max", status: "active" });
  await invite(accountId, subject);
  expect((await getBillingBalance(client.db, accountId)).plan).toMatchObject({
    seatLimit: null,
    seatsUsed: 7,
  });
}, 180_000);

// The production seat limits (Bendik, 24 November 2026) are catalog data:
// Free 3, Pro 5, Max 10, Enterprise unlimited. Applying them is a catalog
// revision, no deploy; every path that adds a person honours them at once.
test("catalog seat limits Free 3, Pro 5 and Max 10 apply to every way of adding a person; Enterprise stays unlimited", async () => {
  if (!client || !shared) return;
  const initial = await readSubscriptionPlanCatalog(client.db);
  const limits: Record<string, number | null> = { free: 3, pro: 5, max: 10, enterprise: null };
  const production = initial.plans.map((plan) => ({ ...plan, seatLimit: limits[plan.key] }));
  await shared.admin`select set_subscription_plan_catalog(${shared.admin.json(production)}, 'catalog-test', 'Production seat limits Free 3, Pro 5, Max 10')`;
  try {
    for (const [planKey, limit] of [
      ["free", 3],
      ["pro", 5],
      ["max", 10],
    ] as const) {
      const { accountId, subject } = await account();
      const suspended = `user:${crypto.randomUUID()}`;
      await provision(accountId, suspended, "suspended");
      await activate(accountId, planKey);
      for (let seats = 1; seats < limit; seats++) await invite(accountId, subject);
      expect((await getBillingBalance(client.db, accountId)).plan).toMatchObject({
        key: planKey,
        seatLimit: limit,
        seatsUsed: limit,
      });
      // One more is refused: an invitation (organization user setup starts
      // from one), a new member row, and reactivating a suspended person.
      await expectState(() => invite(accountId, subject), "P0S01");
      await expectState(() => provision(accountId, `user:${crypto.randomUUID()}`), "P0S01");
      await expectState(async () => {
        await shared!.admin.begin(async (tx) => {
          await tx`select set_config('opengeni.organization_tenancy_lifecycle','organization_membership_lifecycle',true),set_config('opengeni.account_id',${accountId},true)`;
          await tx`update organization_memberships set status='provisioning' where account_id=${accountId} and subject_id=${suspended}`;
        });
      }, "P0S01");
      expect((await getBillingBalance(client.db, accountId)).plan?.seatsUsed).toBe(limit);
    }
    // A downgrade keeps everyone and blocks new people until under the limit.
    const { accountId, subject } = await account();
    await activate(accountId, "max");
    for (let seats = 1; seats < 7; seats++) await invite(accountId, subject);
    await upsertOrganizationPlan(client.db, { accountId, planKey: "pro", status: "active" });
    expect((await getBillingBalance(client.db, accountId)).plan).toMatchObject({
      seatLimit: 5,
      seatsUsed: 7,
    });
    await expectState(() => invite(accountId, subject), "P0S01");
    await upsertOrganizationPlan(client.db, { accountId, planKey: "enterprise", status: "active" });
    for (let seats = 7; seats < 12; seats++) await invite(accountId, subject);
    expect((await getBillingBalance(client.db, accountId)).plan).toMatchObject({
      seatLimit: null,
      seatsUsed: 12,
    });
  } finally {
    await shared.admin`select set_subscription_plan_catalog(${shared.admin.json(initial.plans)}, 'catalog-test', 'Restore fixture catalog after seat limits')`;
  }
}, 180_000);

// Regression for the 19 October 2026 production lockout. Sign-in binds pending
// email invitations with only the recipient's subject context. The seat
// trigger must evaluate its own row's organization, whatever the writer's
// context and whether or not the routine owner bypasses RLS.
async function asProductionOwnerPosture<T>(fn: () => Promise<T>): Promise<T> {
  // Production's migration owner has BYPASSRLS; the test owner does not. That
  // difference hid the lockout here, so exercise the production posture too.
  const [row] = await shared!.admin<Array<{ owner: string }>>`
    select pg_get_userbyid(proowner)::text as owner from pg_proc
    where oid = 'opengeni_private.enforce_organization_plan_seats()'::regprocedure`;
  const owner = row!.owner;
  await shared!.admin.unsafe(`ALTER ROLE "${owner.replaceAll('"', '""')}" BYPASSRLS`);
  try {
    return await fn();
  } finally {
    await shared!.admin.unsafe(`ALTER ROLE "${owner.replaceAll('"', '""')}" NOBYPASSRLS`);
  }
}

for (const posture of ["production", "restricted"] as const) {
  test(`sign-in binds an email invitation into a full seat-limited organization and keeps existing access (${posture} owner)`, async () => {
    if (!client || !shared) return;
    const run =
      posture === "production" ? asProductionOwnerPosture : <T>(fn: () => Promise<T>) => fn();
    const { accountId, subject } = await account();
    await activate(accountId, "free");
    const userId = crypto.randomUUID();
    const email = `${userId}@example.test`;
    await shared.admin`
      insert into auth_users (id, name, email, email_verified)
      values (${userId}, 'Existing recipient', ${email}, true)`;
    const own = await ensureManagedAccessForUser(client.db, {
      userId,
      email,
      name: "Existing recipient",
    });
    const invitation = await createOrganizationInvitation(client.db, {
      organizationId: accountId,
      actorSubjectId: subject,
      operationId: crypto.randomUUID(),
      targetSubjectId: null,
      targetEmail: email,
      role: "member",
      expiresAt: new Date(Date.now() + 3600000).toISOString(),
    });
    // Fill the organization exactly to its five-seat cap, including this invitation.
    for (let i = 0; i < 3; i++) await invite(accountId, subject);
    expect((await getBillingBalance(client.db, accountId)).plan?.seatsUsed).toBe(5);

    // A fresh connection: binding must not depend on account context left on a pooled one.
    const fresh = createDb(shared.appUrl, { max: 1, searchPath: shared.schema });
    try {
      const signIn = () =>
        ensureManagedAccessForUserWithOrganizationMemberships(fresh.db, {
          userId,
          email,
          name: "Existing recipient",
          emailVerified: true,
        });
      const signedIn = await run(signIn);
      expect(signedIn.organizationMemberships.map((m) => m.organizationId)).toContain(
        own.defaultAccountId!,
      );
      const [bound] = await shared.admin<
        Array<{ target_subject_id: string | null; revision: string }>
      >`
        select target_subject_id, revision::text from organization_membership_invitations where id = ${invitation.id}`;
      expect(bound?.target_subject_id).toBe(`user:${userId}`);
      expect((await getBillingBalance(client.db, accountId)).plan?.seatsUsed).toBe(5);
      // A repeated sign-in is a no-op, and the cap still refuses a new seat.
      await run(signIn);
      await expectState(() => invite(accountId, subject), "P0S01");

      await run(() =>
        acceptOrganizationInvitation(client!.db, {
          organizationId: accountId,
          actorSubjectId: `user:${userId}`,
          operationId: crypto.randomUUID(),
          invitationId: invitation.id,
          expectedRevision: Number(bound!.revision),
        }),
      );
      expect((await getBillingBalance(client.db, accountId)).plan?.seatsUsed).toBe(5);
      expect((await run(signIn)).organizationMemberships.map((m) => m.organizationId)).toEqual(
        expect.arrayContaining([own.defaultAccountId!, accountId]),
      );
    } finally {
      await fresh.close();
    }
  }, 180_000);

  // A lower catalog limit or a downgrade leaves organizations over their cap
  // with invitations they already reserved. Binding one at sign-in takes no new
  // seat, so it must never be refused: a refusal aborts the whole membership
  // lookup and locks the recipient out of every organization.
  test(`sign-in binds a reserved invitation into an over-limit organization and keeps every organization (${posture} owner)`, async () => {
    if (!client || !shared) return;
    const run =
      posture === "production" ? asProductionOwnerPosture : <T>(fn: () => Promise<T>) => fn();
    const { accountId, subject } = await account();
    await activate(accountId, "max");
    const userId = crypto.randomUUID();
    const email = `${userId}@example.test`;
    await shared.admin`
      insert into auth_users (id, name, email, email_verified)
      values (${userId}, 'Over-limit recipient', ${email}, true)`;
    const own = await ensureManagedAccessForUser(client.db, {
      userId,
      email,
      name: "Over-limit recipient",
    });
    const invitation = await createOrganizationInvitation(client.db, {
      organizationId: accountId,
      actorSubjectId: subject,
      operationId: crypto.randomUUID(),
      targetSubjectId: null,
      targetEmail: email,
      role: "member",
      expiresAt: new Date(Date.now() + 3600000).toISOString(),
    });
    for (let i = 0; i < 6; i++) await invite(accountId, subject);
    // Downgrade to the five-seat Free plan with eight seats in use.
    await upsertOrganizationPlan(client.db, { accountId, planKey: "free", status: "active" });
    expect((await getBillingBalance(client.db, accountId)).plan).toMatchObject({
      seatLimit: 5,
      seatsUsed: 8,
    });

    const fresh = createDb(shared.appUrl, { max: 1, searchPath: shared.schema });
    try {
      const signIn = () =>
        ensureManagedAccessForUserWithOrganizationMemberships(fresh.db, {
          userId,
          email,
          name: "Over-limit recipient",
          emailVerified: true,
        });
      const signedIn = await run(signIn);
      expect(signedIn.organizationMemberships.map((m) => m.organizationId)).toContain(
        own.defaultAccountId!,
      );
      const [bound] = await shared.admin<
        Array<{ target_subject_id: string | null; revision: string }>
      >`
        select target_subject_id, revision::text from organization_membership_invitations where id = ${invitation.id}`;
      expect(bound?.target_subject_id).toBe(`user:${userId}`);
      expect((await getBillingBalance(client.db, accountId)).plan?.seatsUsed).toBe(8);
      // The organization stays closed to new people until it upgrades.
      await expectState(() => invite(accountId, subject), "P0S01");

      await run(() =>
        acceptOrganizationInvitation(client!.db, {
          organizationId: accountId,
          actorSubjectId: `user:${userId}`,
          operationId: crypto.randomUUID(),
          invitationId: invitation.id,
          expectedRevision: Number(bound!.revision),
        }),
      );
      expect((await getBillingBalance(client.db, accountId)).plan?.seatsUsed).toBe(8);
      expect((await run(signIn)).organizationMemberships.map((m) => m.organizationId)).toEqual(
        expect.arrayContaining([own.defaultAccountId!, accountId]),
      );
    } finally {
      await fresh.close();
    }
  }, 180_000);

  // Lifecycle seams such as ensure_managed_human_personal_workspace insert the
  // membership anchor with ON CONFLICT DO NOTHING on every call. The BEFORE
  // trigger sees that proposed row even when it only conflicts with the
  // member's existing row, so it must not count it as a new seat.
  test(`an idempotent membership insert for an existing member is not refused at the cap (${posture} owner)`, async () => {
    if (!client || !shared) return;
    const run =
      posture === "production" ? asProductionOwnerPosture : <T>(fn: () => Promise<T>) => fn();
    const { accountId, subject } = await account();
    const existing = `user:${crypto.randomUUID()}`;
    await provision(accountId, existing);
    for (let i = 0; i < 3; i++) await provision(accountId, `user:${crypto.randomUUID()}`);
    await activate(accountId, "free");
    expect((await getBillingBalance(client.db, accountId)).plan?.seatsUsed).toBe(5);
    for (const member of [subject, existing]) {
      await run(() =>
        shared!.admin.begin(async (tx) => {
          await tx`select set_config('opengeni.organization_tenancy_lifecycle','organization_membership_lifecycle',true),set_config('opengeni.account_id',${accountId},true)`;
          await tx`insert into organization_memberships(account_id,subject_id,role,status) values (${accountId},${member},'member','provisioning') on conflict (account_id, subject_id) do nothing`;
        }),
      );
    }
    expect((await getBillingBalance(client.db, accountId)).plan?.seatsUsed).toBe(5);
    // A genuinely new person is still refused.
    await expectState(
      () => run(() => provision(accountId, `user:${crypto.randomUUID()}`)),
      "P0S01",
    );
  }, 180_000);

  // Whatever refuses one organization's binding, sign-in must keep the
  // person's other organizations. The failure is injected so that it covers
  // refusals the seat trigger no longer raises.
  test(`one organization refusing a sign-in binding leaves its invitation pending and keeps the rest (${posture} owner)`, async () => {
    if (!client || !shared) return;
    const run =
      posture === "production" ? asProductionOwnerPosture : <T>(fn: () => Promise<T>) => fn();
    const refusing = await account();
    const accepting = await account();
    const userId = crypto.randomUUID();
    const email = `${userId}@example.test`;
    await shared.admin`
      insert into auth_users (id, name, email, email_verified)
      values (${userId}, 'Isolated recipient', ${email}, true)`;
    const own = await ensureManagedAccessForUser(client.db, {
      userId,
      email,
      name: "Isolated recipient",
    });
    const inviteFrom = (from: { accountId: string; subject: string }) =>
      createOrganizationInvitation(client!.db, {
        organizationId: from.accountId,
        actorSubjectId: from.subject,
        operationId: crypto.randomUUID(),
        targetSubjectId: null,
        targetEmail: email,
        role: "member",
        expiresAt: new Date(Date.now() + 3600000).toISOString(),
      });
    const refused = await inviteFrom(refusing);
    const bound = await inviteFrom(accepting);
    const suffix = crypto.randomUUID().replaceAll("-", "");
    const schema = `"${shared.schema.replaceAll('"', '""')}"`;
    await shared.admin.unsafe(`
      CREATE FUNCTION ${schema}.refuse_binding_${suffix}() RETURNS trigger LANGUAGE plpgsql AS $f$
      BEGIN
        IF NEW.account_id = '${refusing.accountId}' AND NEW.target_subject_id IS NOT NULL THEN
          RAISE EXCEPTION 'injected binding refusal' USING ERRCODE = 'P0S01';
        END IF;
        RETURN NEW;
      END $f$;
      CREATE TRIGGER refuse_binding_${suffix} BEFORE UPDATE ON ${schema}.organization_membership_invitations
        FOR EACH ROW EXECUTE FUNCTION ${schema}.refuse_binding_${suffix}();`);
    const targets = async () =>
      Object.fromEntries(
        (
          await shared!.admin<
            Array<{ id: string; target_subject_id: string | null; status: string }>
          >`
            select id, target_subject_id, status from organization_membership_invitations
            where id in (${refused.id}, ${bound.id})`
        ).map((row) => [row.id, row]),
      );
    const fresh = createDb(shared.appUrl, { max: 1, searchPath: shared.schema });
    const signIn = () =>
      ensureManagedAccessForUserWithOrganizationMemberships(fresh.db, {
        userId,
        email,
        name: "Isolated recipient",
        emailVerified: true,
      });
    try {
      try {
        const signedIn = await run(signIn);
        expect(signedIn.organizationMemberships.map((m) => m.organizationId)).toContain(
          own.defaultAccountId!,
        );
        expect(await targets()).toMatchObject({
          [refused.id]: { target_subject_id: null, status: "pending" },
          [bound.id]: { target_subject_id: `user:${userId}`, status: "pending" },
        });
      } finally {
        await shared.admin.unsafe(`
          DROP TRIGGER refuse_binding_${suffix} ON ${schema}.organization_membership_invitations;
          DROP FUNCTION ${schema}.refuse_binding_${suffix}();`);
      }
      // The next sign-in binds the invitation the organization refused before.
      await run(signIn);
      expect((await targets())[refused.id]).toMatchObject({
        target_subject_id: `user:${userId}`,
      });
    } finally {
      await fresh.close();
    }
  }, 180_000);

  test(`organization user setup joins its organization when another organization refuses the binding (${posture} owner)`, async () => {
    if (!client || !shared) return;
    const run =
      posture === "production" ? asProductionOwnerPosture : <T>(fn: () => Promise<T>) => fn();
    const inviting = await account();
    const refusing = await account();
    const email = `setup-${crypto.randomUUID()}@example.test`;
    const inviteFrom = (from: { accountId: string; subject: string }) =>
      createOrganizationInvitation(client!.db, {
        organizationId: from.accountId,
        actorSubjectId: from.subject,
        operationId: crypto.randomUUID(),
        targetSubjectId: null,
        targetEmail: email,
        role: "member",
        expiresAt: new Date(Date.now() + 3600000).toISOString(),
      });
    const invitation = await inviteFrom(inviting);
    const refused = await inviteFrom(refusing);
    const hex = () => crypto.randomUUID().replaceAll("-", "");
    const tokenDigest = hex() + hex();
    await ensureOrganizationUserSetupIntent(client.db, {
      organizationId: inviting.accountId,
      actorSubjectId: inviting.subject,
      invitationId: invitation.id,
      tokenDigest,
      expiresAt: invitation.expiresAt,
    });
    const suffix = hex();
    const schema = `"${shared.schema.replaceAll('"', '""')}"`;
    await shared.admin.unsafe(`
      CREATE FUNCTION ${schema}.refuse_setup_${suffix}() RETURNS trigger LANGUAGE plpgsql AS $f$
      BEGIN
        IF NEW.account_id = '${refusing.accountId}' AND NEW.target_subject_id IS NOT NULL THEN
          RAISE EXCEPTION 'injected binding refusal' USING ERRCODE = 'P0S01';
        END IF;
        RETURN NEW;
      END $f$;
      CREATE TRIGGER refuse_setup_${suffix} BEFORE UPDATE ON ${schema}.organization_membership_invitations
        FOR EACH ROW EXECUTE FUNCTION ${schema}.refuse_setup_${suffix}();`);
    const authUserId = crypto.randomUUID();
    try {
      const result = await run(() =>
        completeOrganizationUserSetup(client!.db, {
          tokenDigest,
          operationId: crypto.randomUUID(),
          requestFingerprint: hex() + hex(),
          authUserId,
          name: "Setup recipient",
          passwordHash: "x".repeat(64),
        }),
      );
      expect(result).toMatchObject({ status: "complete" });
    } finally {
      await shared.admin.unsafe(`
        DROP TRIGGER refuse_setup_${suffix} ON ${schema}.organization_membership_invitations;
        DROP FUNCTION ${schema}.refuse_setup_${suffix}();`);
    }
    const memberships = await shared.admin<Array<{ account_id: string; status: string }>>`
      select account_id::text, status from organization_memberships
      where subject_id = ${`user:${authUserId}`}`;
    expect([...memberships]).toEqual([{ account_id: inviting.accountId, status: "active" }]);
    const [left] = await shared.admin<
      Array<{ target_subject_id: string | null; status: string }>
    >`select target_subject_id, status from organization_membership_invitations
      where id = ${refused.id}`;
    expect(left).toEqual({ target_subject_id: null, status: "pending" });
  }, 180_000);

  // The seat a binding keeps is only the one its invitation already held.
  test(`invitation writes that would take a new seat are still refused at the cap (${posture} owner)`, async () => {
    if (!client || !shared) return;
    const run =
      posture === "production" ? asProductionOwnerPosture : <T>(fn: () => Promise<T>) => fn();
    const { accountId, subject } = await account();
    const member = `user:${crypto.randomUUID()}`;
    await provision(accountId, member);
    const memberInvitation = await invite(accountId, subject);
    const revoked = await invite(accountId, subject);
    const expired = await invite(accountId, subject);
    // An invitation aimed at an existing member holds no seat of its own.
    await shared.admin`update organization_membership_invitations set target_subject_id = ${member} where id = ${memberInvitation.id}`;
    await shared.admin`update organization_membership_invitations set status = 'revoked' where id = ${revoked.id}`;
    await shared.admin`update organization_membership_invitations set expires_at = clock_timestamp() - interval '1 minute' where id = ${expired.id}`;
    for (let i = 0; i < 3; i++) await invite(accountId, subject);
    await activate(accountId, "free");
    expect((await getBillingBalance(client.db, accountId)).plan?.seatsUsed).toBe(5);
    const write = (statement: string, params: string[]) =>
      run(() =>
        shared!.admin.begin(async (tx) => {
          await tx`select set_config('opengeni.organization_tenancy_lifecycle','organization_membership_lifecycle',true),set_config('opengeni.account_id',${accountId},true)`;
          await tx.unsafe(statement, params);
        }),
      );
    const stranger = `user:${crypto.randomUUID()}`;
    for (const [statement, params] of [
      // Re-aiming a member's invitation at someone new.
      [
        "update organization_membership_invitations set target_subject_id = $1 where id = $2",
        [stranger, memberInvitation.id],
      ],
      // Re-pending a revoked invitation, with or without a new target.
      [
        "update organization_membership_invitations set status = 'pending' where id = $1",
        [revoked.id],
      ],
      [
        "update organization_membership_invitations set status = 'pending', target_subject_id = $1 where id = $2",
        [stranger, revoked.id],
      ],
      // Renewing, or renewing and binding, an invitation that already expired.
      [
        "update organization_membership_invitations set expires_at = clock_timestamp() + interval '1 hour' where id = $1",
        [expired.id],
      ],
      [
        "update organization_membership_invitations set expires_at = clock_timestamp() + interval '1 hour', target_subject_id = $1 where id = $2",
        [stranger, expired.id],
      ],
    ] as Array<[string, string[]]>) {
      await expectState(() => write(statement, params), "P0S01");
    }
    expect((await getBillingBalance(client.db, accountId)).plan?.seatsUsed).toBe(5);
  }, 180_000);
}

test("seat limits apply to lifecycle writers without the organization's account context", async () => {
  if (!client || !shared) return;
  const { accountId, subject } = await account();
  await activate(accountId, "free");
  const lapsed = await invite(accountId, subject);
  await shared.admin`update organization_membership_invitations set expires_at=clock_timestamp()-interval '1 second' where id=${lapsed.id}`;
  const pending: Array<Awaited<ReturnType<typeof invite>>> = [];
  for (let i = 0; i < 4; i++) pending.push(await invite(accountId, subject));
  expect((await getBillingBalance(client.db, accountId)).plan?.seatsUsed).toBe(5);
  // Reviving the lapsed invitation would take a sixth seat. A writer with only
  // a subject context (as during sign-in) must be refused, not silently allowed,
  // and its own context must be restored afterwards.
  await expectState(
    () =>
      shared!.admin.begin(async (tx) => {
        await tx`select set_config('opengeni.subject_id', ${subject}, true)`;
        await tx`update organization_membership_invitations set expires_at=clock_timestamp()+interval '1 hour' where id=${lapsed.id}`;
      }),
    "P0S01",
  );
  const [restored] = await shared.admin.begin(async (tx) => {
    await tx`select set_config('opengeni.subject_id', ${subject}, true)`;
    // Binding a pending invitation passes through the full seat check at the cap.
    await tx`update organization_membership_invitations set target_subject_id=${`user:${crypto.randomUUID()}`} where id=${pending[0]!.id}`;
    return await tx<
      Array<{ account: string | null }>
    >`select nullif(current_setting('opengeni.account_id', true), '') as account`;
  });
  expect(restored?.account ?? null).toBeNull();
}, 180_000);

test("the public seat reader still refuses callers outside the organization", async () => {
  if (!client || !shared) return;
  const { accountId } = await account();
  const other = await account();
  await activate(accountId, "free");
  await expectState(
    () =>
      withRlsContext(client!.db, { accountId: other.accountId }, (tx) =>
        tx.execute(sql`select organization_plan_seats_used(${accountId}::uuid)`),
      ),
    "42501",
  );
}, 180_000);

test("expired invitations do not consume seats and organizations without plans remain uncapped", async () => {
  if (!client || !shared) return;
  const { accountId, subject } = await account();
  const old = await invite(accountId, subject);
  await shared.admin`update organization_membership_invitations set expires_at=clock_timestamp()-interval '1 second' where id=${old.id}`;
  await activate(accountId, "free");
  await Promise.all(Array.from({ length: 4 }, () => invite(accountId, subject)));
  expect((await getBillingBalance(client.db, accountId)).plan?.seatsUsed).toBe(5);
  const other = await account();
  await Promise.all(Array.from({ length: 12 }, () => invite(other.accountId, other.subject)));
  expect((await getBillingBalance(client.db, other.accountId)).plan).toBeNull();
}, 180_000);

test("catalog setter validates legacy price aliases and rejects ambiguous current/historical prices", async () => {
  if (!client || !shared) return;
  const initial = await readSubscriptionPlanCatalog(client.db);
  const catalog = initial.plans.map((plan) =>
    plan.key === "pro"
      ? { ...plan, stripePriceId: "price_pro_new", legacyStripePriceIds: ["price_pro_old"] }
      : plan.key === "max"
        ? { ...plan, stripePriceId: "price_max" }
        : plan,
  );
  try {
    await shared.admin`select set_subscription_plan_catalog(${shared.admin.json(catalog)}, 'catalog-test', 'Allow an old price for existing subscribers')`;
    expect(
      (await readSubscriptionPlanCatalog(client.db)).plans.find((plan) => plan.key === "pro")
        ?.legacyStripePriceIds,
    ).toEqual(["price_pro_old"]);
    for (const aliases of [
      null,
      "price_old",
      [null],
      [2],
      [""],
      [" price_old "],
      ["x".repeat(201)],
      ["price_max"],
      ["price_pro_new"],
      ["price_old", "price_old"],
      Array.from({ length: 101 }, (_, n) => `price_${n}`),
    ]) {
      const invalid = catalog.map((plan) =>
        plan.key === "pro" ? { ...plan, legacyStripePriceIds: aliases } : plan,
      );
      await expectState(async () => {
        await shared!
          .admin`select set_subscription_plan_catalog(${shared!.admin.json(invalid)}, 'catalog-test', 'Reject invalid or ambiguous price aliases')`;
      }, "22023");
    }
    const sharedAlias = catalog.map((plan) =>
      plan.key === "max" ? { ...plan, legacyStripePriceIds: ["price_pro_old"] } : plan,
    );
    await expectState(async () => {
      await shared!
        .admin`select set_subscription_plan_catalog(${shared!.admin.json(sharedAlias)}, 'catalog-test', 'Reject aliases shared between plans')`;
    }, "22023");
  } finally {
    await shared.admin`select set_subscription_plan_catalog(${shared.admin.json(initial.plans)}, 'catalog-test', 'Restore fixture catalog after alias validation')`;
  }
}, 180_000);

test("catalog is owner-only, revisioned and immutable; changing credits only changes future grants", async () => {
  if (!client || !shared) return;
  const { accountId } = await account();
  const input = await activate(accountId);
  const period = await grantPlanCreditPeriod(client.db, input);
  const initial = await readSubscriptionPlanCatalog(client.db);
  const updated = initial.plans.map((p) =>
    p.key === "pro" ? { ...p, monthlyCreditMicros: 300 * M, seatLimit: 11 } : p,
  );
  await expectState(
    () =>
      client!.db.execute(
        sql`select set_subscription_plan_catalog(${JSON.stringify(updated)}::jsonb,'runtime','Forbidden setter')`,
      ),
    "42501",
  );
  await shared.admin`select set_subscription_plan_catalog(${shared.admin.json(updated)}::jsonb,'test operator','Change future grant and current seat terms')`;
  expect((await readSubscriptionPlanCatalog(client.db)).revision).toBeGreaterThan(initial.revision);
  expect((await getBillingBalance(client.db, accountId)).plan).toMatchObject({
    creditGrantedMicros: 200 * M,
    seatLimit: 11,
  });
  expect((await grantPlanCreditPeriod(client.db, input)).id).toBe(period.id);
  await expect(
    (async () =>
      await shared!
        .admin`update opengeni_private.subscription_plan_catalog_revisions set reason='rewrite history'`)(),
  ).rejects.toBeDefined();
  await expect(
    (async () =>
      await shared!
        .admin`select set_subscription_plan_catalog(${shared!.admin.json(updated.filter((p) => p.key !== "pro"))}::jsonb,'operator','Cannot drop an existing plan')`)(),
  ).rejects.toBeDefined();
  await shared.admin`select set_subscription_plan_catalog(${shared.admin.json(initial.plans)}::jsonb,'test operator','Restore default catalog after test')`;
}, 180_000);

test("post-use charges consume covering promotions after a funding reversal removes general funds", async () => {
  if (!client) return;
  const { accountId } = await account();
  await topup(accountId, 100 * M);
  const period = await grantPlanCreditPeriod(client.db, await activate(accountId));
  await applyCreditLedgerEntry(client.db, {
    accountId,
    type: "grant",
    amountMicros: 100 * M,
    eligibleModelIds: ["model-a"],
    idempotencyKey: crypto.randomUUID(),
  });
  await applyCreditLedgerEntry(client.db, {
    accountId,
    type: "credit_dispute_hold",
    amountMicros: -300 * M,
    idempotencyKey: crypto.randomUUID(),
  });
  await applyCreditDebitAfterUse(client.db, {
    accountId,
    type: "model_usage_debit",
    amountMicros: 50 * M,
    usage: "model-a",
    sourceType: "model_response",
    sourceId: crypto.randomUUID(),
    idempotencyKey: crypto.randomUUID(),
  });
  expect(await getBillingBalance(client.db, accountId)).toMatchObject({
    balanceMicros: 50 * M,
    generalBalanceMicros: 0,
    promotionalCredits: [{ remainingMicros: 50 * M }],
  });
  await expirePlanCreditPeriod(client.db, { accountId, periodId: period.id, force: true });
  expect((await getBillingBalance(client.db, accountId)).balanceMicros).toBe(50 * M);
}, 180_000);

test("expiry does not consume scoped promotional funding when general credit already owes debt", async () => {
  if (!client) return;
  const { accountId } = await account();
  await debit(accountId, 250 * M);
  await applyCreditLedgerEntry(client.db, {
    accountId,
    type: "grant",
    amountMicros: 100 * M,
    eligibleModelIds: ["model-a"],
    idempotencyKey: crypto.randomUUID(),
  });
  const period = await grantPlanCreditPeriod(client.db, await activate(accountId));
  await expirePlanCreditPeriod(client.db, { accountId, periodId: period.id, force: true });
  expect(await getBillingBalance(client.db, accountId)).toMatchObject({
    balanceMicros: 50 * M,
    generalBalanceMicros: -50 * M,
    promotionalCredits: [{ remainingMicros: 100 * M }],
  });
}, 180_000);
